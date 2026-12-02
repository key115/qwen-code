/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./turn-skill-leases.ts の TurnSkillLeases の単体テスト。
// ターンごとの「スキルスナップショット」のリース（貸し出し権）を
// prepare（予約）→ claim（取得）→ settle（決着）→ collect（回収・dispose）の流れで管理する仕組みを検証する。
// 本体は acpAgent.ts が 1 インスタンス保持し、スキル予約の拡張メソッドとプロンプト実行から使う。
// 主な観点: セッション間でリースが混ざらないこと、バックグラウンド作業が終わる（drained）まで破棄しないこと、
// 遅れて届いた準備結果や二重予約・二重取得を安全に扱うこと。
// vi.useFakeTimers() で setTimeout による回収タイマーを仮想時間で進めて検証している。
import { describe, expect, it, vi } from 'vitest';
import type { TurnSkillSnapshotLease } from '@qwen-code/qwen-code-core';
import { TurnSkillLeases } from './turn-skill-leases.js';

// 【補足】テスト用のリースを作る。dispose をモック関数にして、破棄された回数を検査できるようにする。
function lease(digest: string) {
  return {
    snapshot: { version: 1 as const, id: digest, digest, skills: [] },
    dispose: vi.fn(async () => {}),
  };
}

describe('prepared turn skill reservations', () => {
  // 【補足】2 つのセッション（'old' と 'new'）の予約が独立していることを検証する。
  // - 別セッションのキーは claim できない（横取り防止）
  // - 実行中（running）の予約は releaseQueued では破棄されない
  // - collect は指定セッションの settled なリースだけを破棄する
  it('keeps the queued and running versions separate across two sessions', async () => {
    const leases = new TurnSkillLeases();
    const old = lease('v1');
    const current = lease('v2');
    await leases.prepare('old', 'a', async () => old);
    expect(leases.claim('old', 'a')).toBe(old);
    await leases.prepare('new', 'b', async () => current);
    expect(() => leases.claim('old', 'b')).toThrow();
    expect(leases.claim('new', 'b')).toBe(current);
    await leases.releaseQueued('old', 'a');
    leases.settle('new', 'b');
    await leases.collect('new');
    expect(current.dispose).toHaveBeenCalledTimes(1);
    expect(old.dispose).not.toHaveBeenCalled();
    leases.settle('old', 'a');
    await leases.collect('old');
    expect(old.dispose).toHaveBeenCalledTimes(1);
  });

  // 【補足】古いターンのバックグラウンド作業が終わらない限り、5 分以上経っても、同じセッション ID で
  // 開き直されて collect されても、リースを破棄しないことを検証する（固定のタイムアウトで破棄しない）。
  // drained を true にした後、5 秒間隔の再試行タイマーで初めて dispose される。
  it('holds old work beyond five minutes even if the same session id is reopened', async () => {
    vi.useFakeTimers();
    try {
      const leases = new TurnSkillLeases();
      let drained = false;
      const old = lease('old');
      await leases.prepare('s', 'old', async () => old);
      leases.claim('s', 'old');
      await leases.collect('s', true);
      expect(old.dispose).not.toHaveBeenCalled();
      leases.settle('s', 'old', () => drained);
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      await leases.prepare('s', 'new', async () => lease('new'));
      await leases.collect('s');
      expect(old.dispose).not.toHaveBeenCalled();
      drained = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(old.dispose).toHaveBeenCalledOnce();
      await leases.collect('s', true);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】スナップショット取得（capture）の完了前に予約が解放された場合、後から届いたリースは
  // 即座に dispose され、prepare は 'closed during preparation' で失敗し、claim もできないこと（資源リーク防止）。
  // `let resolveCapture!:` の `!` は確定代入アサーション（後で必ず代入されるとコンパイラに伝える）。
  it('disposes a late preparation reply after close or rejection', async () => {
    const leases = new TurnSkillLeases();
    let resolveCapture!: (snapshot: TurnSkillSnapshotLease) => void;
    const capture = new Promise<TurnSkillSnapshotLease>((resolve) => {
      resolveCapture = resolve;
    });
    const old = lease('old');
    const prepared = leases.prepare('closed', 'a', () => capture);
    await leases.releaseQueued('closed', 'a');
    resolveCapture(old);
    await expect(prepared).rejects.toThrow('closed during preparation');
    expect(old.dispose).toHaveBeenCalledOnce();
    expect(() => leases.claim('closed', 'a')).toThrow();
  });

  // 【補足】settle 後もバックグラウンド作業が残っている（drained() が false）間は破棄せず、
  // true になった後の再試行（5 秒後）で dispose されることを検証する。
  it('reclaims a settled lease only when its background work drains', async () => {
    vi.useFakeTimers();
    try {
      const leases = new TurnSkillLeases();
      const initial = lease('v1');
      let drained = false;
      await leases.prepare('s', 'id', async () => initial);
      leases.claim('s', 'id');
      leases.settle('s', 'id', () => drained);
      await vi.advanceTimersByTimeAsync(5_001);
      expect(initial.dispose).not.toHaveBeenCalled();
      drained = true;
      await vi.advanceTimersByTimeAsync(5_001);
      expect(initial.dispose).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】同じキーでの二重予約は拒否され、同じリースを 2 回 claim することもできない。
  // セッション終了時の collect(s, true) で 1 回だけ dispose される。
  it('rejects duplicate reservations and cannot consume a lease twice', async () => {
    const leases = new TurnSkillLeases();
    const initial = lease('v1');
    await leases.prepare('s', 'id', async () => initial);
    await expect(
      leases.prepare('s', 'id', async () => lease('v2')),
    ).rejects.toThrow();
    leases.claim('s', 'id');
    expect(() => leases.claim('s', 'id')).toThrow();
    leases.settle('s', 'id');
    await leases.collect('s', true);
    expect(initial.dispose).toHaveBeenCalledOnce();
  });
});
