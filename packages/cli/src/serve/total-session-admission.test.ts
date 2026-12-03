/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: total-session-admission.ts（デーモン全体の新規セッション受け入れ制御。
// run-qwen-serve.ts / server.ts で生成され、各ブリッジの freshSessionAdmission として admit() が呼ばれる）の単体テスト。
// - 稼働中セッション数（全ブリッジの合計）+ 受け入れ処理中の予約数が上限に達したら TotalSessionLimitExceededError
// - 上限の無効値（undefined / 0 / Infinity）、release() の冪等性
// - ワークスペースの排出（drain）中は WorkspaceDrainingError、取り消し/完了で解除
// - 負荷監視（loadAdmission）が過負荷を報告したら SystemOverloadedError（予約は作らない）
// - 判定の優先順位: drain → 過負荷 → 件数上限
// ブリッジは sessionCount だけを持つ素のオブジェクトで代用している（実体は AcpSessionBridge）。

import { describe, expect, it } from 'vitest';
import {
  SystemOverloadedError,
  TotalSessionLimitExceededError,
  WorkspaceDrainingError,
} from './acp-session-bridge.js';
import type { LoadAdmissionSnapshot } from './load-admission.js';
import { createTotalSessionAdmissionController } from './total-session-admission.js';

// 【補足】件数上限・予約・排出に関するテスト。
describe('createTotalSessionAdmissionController', () => {
  // 【補足】ランタイム（ブリッジ）をまたいで「稼働中 1 + 予約中 1 = 2」で上限 2 に達し、3 件目は拒否されること。
  // エラーには操作種別とワークスペースが含まれる。予約を解放すると inFlight が減り、ブリッジ側の稼働数が
  // 増えれば（getBridges が毎回最新の値を読むので）再び上限に達することも確認する。
  it('counts live bridge sessions plus in-flight reservations across runtimes', () => {
    const bridges = [{ sessionCount: 1 }, { sessionCount: 0 }];
    const admission = createTotalSessionAdmissionController({
      maxTotalSessions: 2,
      getBridges: () => bridges,
    });

    const reservation = admission.admit({
      operation: 'spawn',
      workspaceCwd: '/work/a',
    });
    expect(admission.snapshot()).toEqual({ liveCount: 1, inFlight: 1 });

    expect(() =>
      admission.admit({ operation: 'spawn', workspaceCwd: '/work/b' }),
    ).toThrow(TotalSessionLimitExceededError);
    try {
      admission.admit({ operation: 'spawn', workspaceCwd: '/work/b' });
    } catch (err) {
      expect(err).toMatchObject({
        operation: 'spawn',
        workspaceCwd: '/work/b',
      });
    }

    if (!reservation) throw new Error('expected reservation');
    reservation.release();
    expect(admission.snapshot()).toEqual({ liveCount: 1, inFlight: 0 });
    bridges[1]!.sessionCount = 1;
    expect(admission.snapshot()).toEqual({ liveCount: 2, inFlight: 0 });
    expect(() =>
      admission.admit({ operation: 'spawn', workspaceCwd: '/work/c' }),
    ).toThrow(TotalSessionLimitExceededError);
  });

  // 【補足】上限が undefined / 0 / Infinity なら、稼働中 99 件でも受け入れられる（無制限）こと。
  it('treats undefined, zero, and Infinity as unlimited', () => {
    for (const maxTotalSessions of [undefined, 0, Infinity]) {
      const admission = createTotalSessionAdmissionController({
        maxTotalSessions,
        getBridges: () => [{ sessionCount: 99 }],
      });

      const reservation = admission.admit({
        operation: 'spawn',
        workspaceCwd: '/work/a',
      });
      if (!reservation) throw new Error('expected reservation');
      reservation.release();
    }
  });

  // 【補足】release() を 2 回呼んでも inFlight が 2 回減らない（負の値になって上限を超えて受け入れる
  // バグを防ぐ）こと。解放後に 1 件だけ新規予約できることで確認する。
  it('ignores duplicate release calls', () => {
    const admission = createTotalSessionAdmissionController({
      maxTotalSessions: 1,
      getBridges: () => [{ sessionCount: 0 }],
    });

    const reservation = admission.admit({
      operation: 'spawn',
      workspaceCwd: '/work/a',
    });
    if (!reservation) throw new Error('expected reservation');

    expect(() =>
      admission.admit({ operation: 'spawn', workspaceCwd: '/work/b' }),
    ).toThrow(TotalSessionLimitExceededError);

    reservation.release();
    reservation.release();

    const nextReservation = admission.admit({
      operation: 'spawn',
      workspaceCwd: '/work/c',
    });
    if (!nextReservation) throw new Error('expected reservation');
    nextReservation.release();
  });

  // 【補足】ワークスペース単位の予約数を数えられること。排出開始後はそのワークスペースへの受け入れを拒否し、
  // 排出の取り消し（ロールバック）で再び受け入れること。排出完了後も、同じパスの（新しい）ワークスペースへの
  // 受け入れが可能であること。
  it('tracks per-workspace reservations and supports drain rollback', () => {
    const admission = createTotalSessionAdmissionController({
      getBridges: () => [],
    });
    const reservation = admission.admit({
      operation: 'resume',
      workspaceCwd: '/work/a',
    });
    expect(admission.snapshotForWorkspace('/work/a')).toEqual({
      liveCount: 0,
      inFlight: 1,
    });

    admission.beginWorkspaceDrain('/work/a');
    expect(() =>
      admission.admit({ operation: 'spawn', workspaceCwd: '/work/a' }),
    ).toThrow(WorkspaceDrainingError);
    admission.cancelWorkspaceDrain('/work/a');
    const afterRollback = admission.admit({
      operation: 'branch',
      workspaceCwd: '/work/a',
    });
    afterRollback?.release();
    reservation?.release();
    admission.completeWorkspaceDrain('/work/a');
    expect(admission.snapshotForWorkspace('/work/a').inFlight).toBe(0);
    const afterCompletion = admission.admit({
      operation: 'spawn',
      workspaceCwd: '/work/a',
    });
    afterCompletion?.release();
  });

  // 【補足】排出・完了をはさんで同じパスに置き換えランタイムができた場合、旧ランタイム時代の予約を解放しても
  // 置き換え後の予約数（1）を消し去らないこと（ワークスペース別の数を参照カウントで管理しているため）。
  it('does not let an old reservation erase a replacement runtime count', () => {
    const admission = createTotalSessionAdmissionController({
      getBridges: () => [],
    });
    const oldReservation = admission.admit({
      operation: 'resume',
      workspaceCwd: '/work/a',
    });
    admission.beginWorkspaceDrain('/work/a');
    admission.completeWorkspaceDrain('/work/a');
    const replacementReservation = admission.admit({
      operation: 'spawn',
      workspaceCwd: '/work/a',
    });
    if (!oldReservation || !replacementReservation) {
      throw new Error('expected reservations');
    }

    oldReservation.release();
    expect(admission.snapshotForWorkspace('/work/a').inFlight).toBe(1);
    replacementReservation.release();
    expect(admission.snapshotForWorkspace('/work/a').inFlight).toBe(0);
  });
});

// 【補足】負荷に基づく受け入れ制御（load admission）のテスト。LoadAdmissionSnapshot は負荷監視
// （load-admission.ts）が返す測定値で、overloaded が true なら新規セッションを拒否する。
describe('createTotalSessionAdmissionController load admission', () => {
  const overloadedSnapshot: LoadAdmissionSnapshot = {
    enabled: true,
    overloaded: true,
    reason: 'cpu_load',
    loadRatio: 2.5,
    eventLoopLagP99Ms: 120,
    sampledAtMs: 1_000,
  };
  const normalSnapshot: LoadAdmissionSnapshot = {
    ...overloadedSnapshot,
    overloaded: false,
    reason: null,
    loadRatio: 0.3,
  };

  // 【補足】過負荷中は spawn / load / resume / branch（いずれも新しい子プロセスを起こす操作）をすべて拒否し、
  // 拒否時に予約数を増やさない（拒否が予約を漏らさない）こと。
  it('refuses every fresh-child operation while overloaded, without reserving', () => {
    const admission = createTotalSessionAdmissionController({
      getBridges: () => [],
      loadAdmission: { snapshot: () => overloadedSnapshot },
    });
    for (const operation of ['spawn', 'load', 'resume', 'branch'] as const) {
      expect(() =>
        admission.admit({ operation, workspaceCwd: '/work/a' }),
      ).toThrow(SystemOverloadedError);
    }
    expect(admission.snapshot()).toEqual({ liveCount: 0, inFlight: 0 });
  });

  // 【補足】SystemOverloadedError に、監視の理由（cpu_load）・測定値（負荷比率、イベントループ遅延 p99）と、
  // 受け入れ要求の文脈（操作種別・ワークスペース・セッション ID・元セッション ID）が載ること。
  // クライアントや運用者が拒否理由を把握できるようにするため。
  it('carries the monitor reason, readings, and admission context on the error', () => {
    const admission = createTotalSessionAdmissionController({
      getBridges: () => [],
      loadAdmission: { snapshot: () => overloadedSnapshot },
    });
    try {
      admission.admit({
        operation: 'branch',
        workspaceCwd: '/work/a',
        sessionId: 'sess-new',
        sourceSessionId: 'sess-src',
      });
      throw new Error('expected SystemOverloadedError');
    } catch (err) {
      expect(err).toBeInstanceOf(SystemOverloadedError);
      expect(err).toMatchObject({
        reason: 'cpu_load',
        loadRatio: 2.5,
        eventLoopLagP99Ms: 120,
        operation: 'branch',
        workspaceCwd: '/work/a',
        sessionId: 'sess-new',
        sourceSessionId: 'sess-src',
      });
    }
  });

  // 【補足】過負荷でなければ通常どおり受け入れ、予約数が増減すること。
  it('admits normally when the monitor reports no overload', () => {
    const admission = createTotalSessionAdmissionController({
      maxTotalSessions: 1,
      getBridges: () => [],
      loadAdmission: { snapshot: () => normalSnapshot },
    });
    const reservation = admission.admit({
      operation: 'spawn',
      workspaceCwd: '/work/a',
    });
    expect(admission.snapshot().inFlight).toBe(1);
    reservation?.release();
    expect(admission.snapshot().inFlight).toBe(0);
  });

  // 【補足】負荷の測定値は生成時ではなく admit() のたびに読まれること（途中で過負荷になれば拒否に変わる）。
  it('reads the monitor at admission time, not at construction', () => {
    let snapshot = normalSnapshot;
    const admission = createTotalSessionAdmissionController({
      getBridges: () => [],
      loadAdmission: { snapshot: () => snapshot },
    });
    const reservation = admission.admit({
      operation: 'spawn',
      workspaceCwd: '/work/a',
    });
    reservation?.release();
    snapshot = overloadedSnapshot;
    expect(() =>
      admission.admit({ operation: 'spawn', workspaceCwd: '/work/a' }),
    ).toThrow(SystemOverloadedError);
  });

  // 【補足】排出中かつ過負荷なら、排出のエラー（WorkspaceDrainingError）が優先されること。
  it('keeps drain precedence over load refusal', () => {
    const admission = createTotalSessionAdmissionController({
      getBridges: () => [],
      loadAdmission: { snapshot: () => overloadedSnapshot },
    });
    admission.beginWorkspaceDrain('/work/a');
    expect(() =>
      admission.admit({ operation: 'spawn', workspaceCwd: '/work/a' }),
    ).toThrow(WorkspaceDrainingError);
  });

  // 【補足】過負荷と件数上限の両方に該当するなら、過負荷エラーが先に報告されること。
  it('reports overload before the count limit when both trip', () => {
    const admission = createTotalSessionAdmissionController({
      maxTotalSessions: 1,
      getBridges: () => [{ sessionCount: 1 }],
      loadAdmission: { snapshot: () => overloadedSnapshot },
    });
    expect(() =>
      admission.admit({ operation: 'spawn', workspaceCwd: '/work/a' }),
    ).toThrow(SystemOverloadedError);
  });

  // 【補足】負荷監視が接続されていなければ、従来どおり件数上限だけで判定されること（後方互換）。
  it('behaves exactly as before when no monitor is wired', () => {
    const admission = createTotalSessionAdmissionController({
      maxTotalSessions: 1,
      getBridges: () => [{ sessionCount: 0 }],
    });
    const reservation = admission.admit({
      operation: 'spawn',
      workspaceCwd: '/work/a',
    });
    expect(() =>
      admission.admit({ operation: 'spawn', workspaceCwd: '/work/b' }),
    ).toThrow(TotalSessionLimitExceededError);
    reservation?.release();
  });
});
