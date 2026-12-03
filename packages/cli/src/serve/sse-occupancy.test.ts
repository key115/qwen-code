/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: sse-occupancy.ts（SSE / ACP WebSocket など長時間接続ストリームの同時接続数を数え、
// 上限超過時に 503 で拒否する受け入れ制御）と、上限値を算出する daemon-status.ts の
// resolveSseAdmissionCaps / sseListenerCapsForStatus の単体テスト。
// - 経路（surface）別・リスナー別・合計の占有数カウントと、解放関数の冪等性
// - デーモン全体の合計上限（daemon スコープ）とリスナー個別上限（listener スコープ）の判定順序
// - 拒否応答の形（503 + Retry-After、エラーコード、WARN ログ / stderr フォールバック）
// - 上限値の導出（既定 256 × 0.8 = 204、ペアリング用リスナーは 64 × 0.8 = 51、無効化の番兵値）
// 占有数はモジュールレベルのシングルトン（プロセス内で共有）なので、各テストは「開始前の値からの差分」で
// 検証し、afterEach で自分が数えた接続をすべて解放する。

import { EventEmitter } from 'node:events';
import type { Server } from 'node:http';
import type { Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resolveSseAdmissionCaps,
  sseListenerCapsForStatus,
  sseMaxConnections,
} from './daemon-status.js';
import { tagListener } from './local-control/listener-identity.js';
import {
  checkSseAdmission,
  countSseStream,
  evaluateSseAdmission,
  getSseOccupancy,
  getSurfaceCount,
  type SseStreamSurface,
} from './sse-occupancy.js';

// 【補足】stderr 出力をモックし、daemonLog が無いときのフォールバックログを検証できるようにする。
const { writeStderrLine } = vi.hoisted(() => ({
  writeStderrLine: vi.fn(),
}));
vi.mock('../utils/stdioHelpers.js', () => ({ writeStderrLine }));

/** Synthetic request whose socket resolves to the tagged listener. （ソケットが指定種別のタグ付きリスナーに解決される合成リクエスト） */
// 【補足】tagListener で空の Server オブジェクトにリスナー種別を付け、req.socket.server から
// listenerIdentityOf() が primary / local-control / remote-access を判別できるようにしている。
function reqOn(kind: 'primary' | 'local-control' | 'remote-access'): Request {
  const server = {} as Server;
  tagListener(server, { kind });
  return { socket: { server } } as unknown as Request;
}

/** Minimal response double recording the refusal and emitting 'close'. （拒否応答を記録し、'close' イベントを発火できる最小限のレスポンスのテストダブル） */
// 【補足】EventEmitter に Express の Response 風メソッド（setHeader/status/json）を Object.assign で
// 足したもの。status() は { json } を返し、`res.status(503).json(...)` のメソッドチェーンを再現する。
function fakeRes() {
  const emitter = new EventEmitter();
  const json = vi.fn();
  const res = Object.assign(emitter, {
    destroyed: false,
    setHeader: vi.fn(),
    status: vi.fn(() => ({ json })),
    json,
  });
  return res as unknown as Response & {
    destroyed: boolean;
    setHeader: ReturnType<typeof vi.fn>;
    status: ReturnType<typeof vi.fn>;
    json: ReturnType<typeof vi.fn>;
    emit: (event: string) => boolean;
  };
}

// 【補足】テスト中に数えた接続の解放関数。afterEach で全部呼んで占有数を元に戻す（シングルトンの後始末）。
const releases: Array<() => void> = [];
afterEach(() => {
  for (const release of releases.splice(0)) release();
  vi.clearAllMocks();
});

// 【補足】指定の経路・リスナー種別で接続を 1 本数え、解放関数を後始末リストに登録して返すヘルパー。
function count(
  surface: SseStreamSurface,
  kind: 'primary' | 'local-control' | 'remote-access' = 'primary',
  res?: Response,
) {
  const release = countSseStream(surface, reqOn(kind), res);
  releases.push(release);
  return release;
}

// 【補足】占有数カウンターそのもののテスト。
describe('sse occupancy counters', () => {
  // 【補足】経路別・リスナー別・合計がそれぞれ +1 され、解放関数を 2 回呼んでも 1 回分しか減らないこと（冪等）。
  it('counts per surface, per listener, and in total; release is idempotent', () => {
    const before = getSseOccupancy();
    const releaseRest = count('restEvents');
    count('acpWs', 'local-control');
    count('generation', 'remote-access');
    const during = getSseOccupancy();
    expect(during.total).toBe(before.total + 3);
    expect(during.bySurface.restEvents).toBe(before.bySurface.restEvents + 1);
    expect(during.bySurface.acpWs).toBe(before.bySurface.acpWs + 1);
    expect(during.bySurface.generation).toBe(before.bySurface.generation + 1);
    expect(during.byListener.primary).toBe(before.byListener.primary + 1);
    expect(during.byListener['local-control']).toBe(
      before.byListener['local-control'] + 1,
    );
    expect(during.byListener['remote-access']).toBe(
      before.byListener['remote-access'] + 1,
    );
    expect(getSurfaceCount('restEvents')).toBe(during.bySurface.restEvents);

    releaseRest();
    releaseRest(); // idempotent （冪等: 2 回目は何もしない）
    const after = getSseOccupancy();
    expect(after.total).toBe(before.total + 2);
    expect(after.bySurface.restEvents).toBe(before.bySurface.restEvents);
    expect(after.byListener.primary).toBe(before.byListener.primary);
  });

  // 【補足】res を渡した場合、クライアント切断（'close' イベント）で自動的に解放されること。
  it('releases on response close when a response is provided', () => {
    const before = getSseOccupancy();
    const res = fakeRes();
    count('acpSse', 'primary', res);
    expect(getSseOccupancy().total).toBe(before.total + 1);
    res.emit('close');
    expect(getSseOccupancy().total).toBe(before.total);
    // A late second close must not double-release.
    // 遅れて届いた 2 回目の close で二重に解放してはならない。
    res.emit('close');
    expect(getSseOccupancy().total).toBe(before.total);
  });

  // 【補足】数える時点でレスポンスが既に破棄済み（クライアントが切断済み）なら、'close' は二度と来ないので
  // 即座に解放されること（カウントが漏れて永久に残るのを防ぐ）。
  it('releases immediately when the response is already destroyed', () => {
    const before = getSseOccupancy();
    const res = fakeRes();
    res.destroyed = true;
    count('artifactLibrary', 'primary', res);
    expect(getSseOccupancy().total).toBe(before.total);
  });

  // 【補足】getSseOccupancy() はその時点のコピーを返し、後から数えた接続で値が変わらないこと。
  it('snapshot is a fresh copy, not live state', () => {
    const snapshot = getSseOccupancy();
    count('hostedEvents');
    expect(snapshot.total).toBe(getSseOccupancy().total - 1);
  });
});

// 【補足】上限判定（拒否理由を返すか undefined で受理するか）のテスト。
describe('evaluateSseAdmission', () => {
  // 【補足】上限設定が無ければ常に受理（undefined）。
  it('admits everything when caps are absent', () => {
    count('restEvents');
    expect(evaluateSseAdmission('primary', undefined)).toBeUndefined();
  });

  // 【補足】リスナーをまたいだ合計が上限（2）に達したら、scope: 'daemon' で拒否されること。
  it('refuses at the aggregate cap with daemon scope', () => {
    const caps = resolveSseAdmissionCaps({
      maxConnections: 10,
      maxSseConnections: 2,
    });
    count('restEvents');
    count('acpWs', 'local-control');
    const refusal = evaluateSseAdmission('primary', caps);
    expect(refusal).toEqual({
      listener: 'primary',
      scope: 'daemon',
      active: getSseOccupancy().total,
      limit: 2,
    });
  });

  // 【補足】local-control リスナーが個別上限 51 に達したら scope: 'listener' で拒否されるが、
  // 同じ上限設定でも primary リスナーは受理されること。
  it('refuses at the listener clamp with listener scope', () => {
    // Aggregate high enough not to bind; the pairing clamp (51) binds.
    // 合計上限は十分大きく効かないが、ペアリング用リスナーの上限（51）が効く。
    const caps = resolveSseAdmissionCaps({ maxConnections: 256 });
    expect(caps.byListener['local-control']).toBe(51);
    for (let i = 0; i < 51; i++) count('restEvents', 'local-control');
    const refusal = evaluateSseAdmission('local-control', caps);
    expect(refusal?.scope).toBe('listener');
    expect(refusal?.listener).toBe('local-control');
    expect(refusal?.limit).toBe(51);
    expect(refusal?.active).toBe(51);
    // The primary listener still admits under the same caps.
    // 同じ上限設定のもとでも、主リスナーは引き続き受け入れる。
    expect(evaluateSseAdmission('primary', caps)).toBeUndefined();
  });

  // 【補足】両方の上限に同時に達している場合、合計上限を先に判定して scope: 'daemon' を返すこと。
  // `!` は非 null アサーション（byListener の値は number | undefined だが、ここでは必ず数値）。
  it('checks the aggregate before the listener clamp', () => {
    const caps = resolveSseAdmissionCaps({
      maxConnections: 256,
      maxSseConnections: 1,
    });
    // Fill BOTH caps: the listener clamp (51) on local-control and the
    // aggregate (1). Only aggregate-first reports the daemon-wide budget;
    // a listener-first order would report 'listener' here (review R1-4).
    //
    // 日本語
    // 両方の上限を埋める: local-control のリスナー上限（51）と合計上限（1）。合計を先に判定する順序の場合だけ
    // デーモン全体の予算として報告される。リスナーを先に判定する順序だと、ここでは 'listener' と報告されてしまう
    // （レビュー指摘 R1-4）。
    const listenerClamp = caps.byListener['local-control']!;
    for (let i = 0; i < listenerClamp; i++) {
      count('restEvents', 'local-control');
    }
    expect(getSseOccupancy().byListener['local-control']).toBe(listenerClamp);
    expect(evaluateSseAdmission('local-control', caps)?.scope).toBe('daemon');
  });
});

// 【補足】checkSseAdmission() が実際に HTTP レスポンスへ書き込む拒否応答の形を検証する。
describe('checkSseAdmission refusal shape', () => {
  // 【補足】上限超過時は false を返し、Retry-After: 5 ヘッダー、HTTP 503、共通エラーコード
  // sse_connection_limit_exceeded を含む JSON を送り、デーモンロガーに WARN（logContext の sessionId 付き）を
  // 出すこと。ロガーがある場合は stderr には出さない。`as never` は型検査を通すための簡易キャスト。
  it('sends 503 + Retry-After with the shared code and logs a WARN', () => {
    const caps = resolveSseAdmissionCaps({
      maxConnections: 10,
      maxSseConnections: 1,
    });
    count('restEvents');
    const res = fakeRes();
    const daemonLog = { warn: vi.fn() };
    const admitted = checkSseAdmission({
      surface: 'generation',
      req: reqOn('primary'),
      res,
      caps,
      daemonLog: daemonLog as never,
      logContext: { sessionId: 'sess-1' },
    });
    expect(admitted).toBe(false);
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '5');
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({
      error:
        `Daemon SSE connection limit reached (${getSseOccupancy().total}/1). ` +
        `Retry after the Retry-After interval.`,
      code: 'sse_connection_limit_exceeded',
      limit: 1,
      active: getSseOccupancy().total,
      scope: 'daemon',
    });
    expect(daemonLog.warn).toHaveBeenCalledWith(
      'SSE connection limit reached',
      expect.objectContaining({
        surface: 'generation',
        listener: 'primary',
        scope: 'daemon',
        limit: 1,
        sessionId: 'sess-1',
      }),
    );
    expect(writeStderrLine).not.toHaveBeenCalled();
  });

  // 【補足】リスナー個別上限での拒否では、応答に scope: 'listener' とリスナー名が含まれること。
  it('adds listener details on a listener-scoped refusal', () => {
    const caps = resolveSseAdmissionCaps({ maxConnections: 256 });
    for (let i = 0; i < 51; i++) count('restEvents', 'local-control');
    const res = fakeRes();
    expect(
      checkSseAdmission({
        surface: 'restEvents',
        req: reqOn('local-control'),
        res,
        caps,
      }),
    ).toBe(false);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'sse_connection_limit_exceeded',
        scope: 'listener',
        listener: 'local-control',
        limit: 51,
        active: 51,
      }),
    );
  });

  // 【補足】daemonLog が渡されない場合は、決まった書式の 1 行を stderr に出すこと。
  it('falls back to the stderr line without a daemonLog', () => {
    const caps = resolveSseAdmissionCaps({
      maxConnections: 10,
      maxSseConnections: 1,
    });
    count('restEvents');
    const res = fakeRes();
    checkSseAdmission({
      surface: 'acpSse',
      req: reqOn('primary'),
      res,
      caps,
    });
    expect(writeStderrLine).toHaveBeenCalledWith(
      `qwen serve: SSE connection limit reached (active=${getSseOccupancy().total}, limit=1); ` +
        `rejecting new SSE client with 503`,
    );
  });

  // 【補足】上限未満なら true を返し、レスポンスには一切触れない（status を呼ばない）こと。
  it('admits below the cap without touching the response', () => {
    const caps = resolveSseAdmissionCaps({ maxConnections: 256 });
    const res = fakeRes();
    expect(
      checkSseAdmission({
        surface: 'restEvents',
        req: reqOn('primary'),
        res,
        caps,
      }),
    ).toBe(true);
    expect(res.status).not.toHaveBeenCalled();
  });
});

// 【補足】daemon-status.ts 側の上限値算出のテスト。
describe('resolveSseAdmissionCaps', () => {
  // 【補足】何も指定しなければ、既定のリスナー上限 256 の 80% = 204 が合計上限かつ primary の上限、
  // ペアリング用リスナー（local-control / remote-access）は 64 ソケット予算の 80% = 51 になること。
  it('derives the aggregate and pairing clamps from the listener cap', () => {
    const caps = resolveSseAdmissionCaps({});
    expect(caps.aggregate).toBe(sseMaxConnections(undefined, undefined));
    expect(caps.aggregate).toBe(204);
    expect(caps.byListener).toEqual({
      primary: 204,
      'local-control': 51,
      'remote-access': 51,
    });
  });

  // 【補足】明示的な SSE 上限は、小さくする方向（5）にはそのまま使われ、大きくする方向（300）は
  // 204 で頭打ちになる（短いリクエスト用の余裕を消さないため）。
  it('honors an explicit override downward and clamps it upward', () => {
    expect(resolveSseAdmissionCaps({ maxSseConnections: 5 }).aggregate).toBe(5);
    expect(resolveSseAdmissionCaps({ maxSseConnections: 300 }).aggregate).toBe(
      204,
    );
    // The pairing clamp stays derived from the pairing socket budget.
    // ペアリング用リスナーの上限は、引き続きペアリング用ソケット予算から導出される。
    expect(
      resolveSseAdmissionCaps({ maxSseConnections: 300 }).byListener[
        'local-control'
      ],
    ).toBe(51);
  });

  // 【補足】番兵値（sentinel）の SSE 上限 0 / Infinity、またはリスナー上限 0 は「無制限」を意味し、
  // 合計上限もリスナー個別上限もすべて無効（undefined）になること。
  it('disables every clamp on the disabled sentinels', () => {
    for (const opts of [
      { maxSseConnections: 0 },
      { maxSseConnections: Infinity },
      { maxConnections: 0 },
    ]) {
      const caps = resolveSseAdmissionCaps(opts);
      expect(caps.aggregate).toBeUndefined();
      expect(caps.byListener).toEqual({
        primary: undefined,
        'local-control': undefined,
        'remote-access': undefined,
      });
    }
  });

  // 【補足】リスナー上限が無効でも、明示的な SSE 上限（4）は合計上限・primary 上限として適用され、
  // ペアリング用リスナーの上限 51 も有効のままであること。
  it('keeps an explicit cap when the listener cap is disabled', () => {
    const caps = resolveSseAdmissionCaps({
      maxConnections: 0,
      maxSseConnections: 4,
    });
    expect(caps.aggregate).toBe(4);
    expect(caps.byListener.primary).toBe(4);
    expect(caps.byListener['local-control']).toBe(51);
  });

  // 【補足】小数の上限（0.8）は切り捨てても最低 1 本になること（0 になって「無制限」扱いされるのを防ぐ）。
  it('floors fractional caps to at least one stream', () => {
    const caps = resolveSseAdmissionCaps({
      maxConnections: 2,
      maxSseConnections: 0.8,
    });
    expect(caps.aggregate).toBe(1);
  });

  // 【補足】ステータス API 用の表現では、無制限（undefined）が JSON で表せる null に変換されること。
  it('maps to the status payload with null for unlimited', () => {
    expect(sseListenerCapsForStatus(undefined, undefined)).toEqual({
      primary: 204,
      'local-control': 51,
      'remote-access': 51,
    });
    expect(sseListenerCapsForStatus(0, undefined)).toEqual({
      primary: null,
      'local-control': null,
      'remote-access': null,
    });
  });
});
