/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ideContextStore } from '@qwen-code/qwen-code-core';
import { createDaemonTrustPolicyMonitor } from './daemon-trust-policy-monitor.js';
import type { DaemonTrustPolicySnapshot } from './daemon-trust-policy.js';

// 【補足】このファイルの役割: daemon-trust-policy-monitor.ts の createDaemonTrustPolicyMonitor() の単体テスト。
// このモニターはデーモン（`qwen serve`、packages/cli/src/serve/run-qwen-serve.ts から起動）の
// フォルダー信頼ポリシーを定期的・イベント駆動で読み直し、revision（内容のハッシュ）が変わったときだけ
// onSnapshot に通知する。テストでは readSnapshot をモックにして、読み取り結果の順番を制御する。
// 検証の観点: 変化時のみ通知 / 通知理由の受け渡し / IDE 信頼変化への即時反応 / stop() 後の後始末 / 読み取り失敗からの回復。
// 【補足】テスト用のスナップショットを作るヘルパー。revision 以外は固定値で、revision の一致・不一致だけで挙動を見る。
function snapshot(revision: string): DaemonTrustPolicySnapshot {
  return {
    revision,
    folderTrustEnabled: true,
    ideTrust: undefined,
    trustedFolders: {},
  };
}

// 【補足】ideContextStore はプロセス全体で共有される IDE 状態のストア。テスト間で状態が残らないよう毎回クリアする。
describe('daemon trust policy monitor', () => {
  afterEach(() => {
    vi.useRealTimers();
    ideContextStore.clear();
  });

  // 【補足】読み取り結果が one → one → two の順のとき、通知は初回（one）と変化時（two）の 2 回だけ。
  // `vi.fn<() => Promise<...>>()` はジェネリクスでモック関数の型（シグネチャ）を指定する書き方。
  it('publishes only semantic changes', async () => {
    const readSnapshot = vi
      .fn<() => Promise<DaemonTrustPolicySnapshot>>()
      .mockResolvedValueOnce(snapshot('one'))
      .mockResolvedValueOnce(snapshot('one'))
      .mockResolvedValueOnce(snapshot('two'));
    const onSnapshot = vi.fn();
    const monitor = createDaemonTrustPolicyMonitor({
      readSnapshot,
      onSnapshot,
    });

    await monitor.start();
    await monitor.requestReconcile('poll');
    await monitor.requestReconcile('poll');

    expect(onSnapshot).toHaveBeenCalledTimes(2);
    expect(onSnapshot.mock.calls[1]?.[0]).toMatchObject({ revision: 'two' });
    monitor.stop();
  });

  // 【補足】onSnapshot の第 2 引数（理由の Set）に、その回の要求理由だけが入ることを確認する（初回は 'initial'、次は 'poll'）。
  // pollIntervalMs を 60 秒にしてタイマーによる自動ポーリングがテスト中に割り込まないようにしている。
  it('passes only the requested reasons to onSnapshot', async () => {
    const readSnapshot = vi
      .fn<() => Promise<DaemonTrustPolicySnapshot>>()
      .mockResolvedValueOnce(snapshot('one'))
      .mockResolvedValueOnce(snapshot('two'));
    const onSnapshot = vi.fn();
    const monitor = createDaemonTrustPolicyMonitor({
      readSnapshot,
      onSnapshot,
      pollIntervalMs: 60_000,
    });

    await monitor.start();
    await monitor.requestReconcile('poll');

    expect(onSnapshot).toHaveBeenCalledTimes(2);
    expect(onSnapshot.mock.calls[0]?.[1]).toEqual(new Set(['initial']));
    expect(onSnapshot.mock.calls[1]?.[1]).toEqual(new Set(['poll']));
    monitor.stop();
  });

  // 【補足】revision が同じなら 'poll' では通知しないが、'manual'（明示的な再評価要求）なら変化が無くても通知する。
  it('does not publish for an unchanged revision without a manual reason', async () => {
    const readSnapshot = vi
      .fn<() => Promise<DaemonTrustPolicySnapshot>>()
      .mockResolvedValue(snapshot('one'));
    const onSnapshot = vi.fn();
    const monitor = createDaemonTrustPolicyMonitor({
      readSnapshot,
      onSnapshot,
      pollIntervalMs: 60_000,
    });

    await monitor.start();
    expect(onSnapshot).toHaveBeenCalledTimes(1);

    await monitor.requestReconcile('poll');
    expect(onSnapshot).toHaveBeenCalledTimes(1);

    await monitor.requestReconcile('manual');
    expect(onSnapshot).toHaveBeenCalledTimes(2);
    monitor.stop();
  });

  // 【補足】IDE のワークスペース信頼状態が変わると、ポーリングを待たずに読み直して通知する。
  // stop() 後は IDE の変化があっても読み直さない（購読を解除できている）ことを readSnapshot の呼び出し回数で確認する。
  // vi.waitFor() は条件が満たされるまで繰り返し待つユーティリティ（非同期処理の完了待ち）。
  it('reacts immediately to IDE trust changes and stops cleanly', async () => {
    const readSnapshot = vi
      .fn<() => Promise<DaemonTrustPolicySnapshot>>()
      .mockResolvedValueOnce(snapshot('one'))
      .mockResolvedValueOnce(snapshot('two'));
    const onSnapshot = vi.fn();
    const monitor = createDaemonTrustPolicyMonitor({
      readSnapshot,
      onSnapshot,
      pollIntervalMs: 60_000,
    });

    await monitor.start();
    ideContextStore.set({ workspaceState: { isTrusted: false } });
    await vi.waitFor(() => expect(onSnapshot).toHaveBeenCalledTimes(2));
    monitor.stop();
    ideContextStore.set({ workspaceState: { isTrusted: true } });
    await Promise.resolve();

    expect(readSnapshot).toHaveBeenCalledTimes(2);
  });

  // 【補足】読み取り中（未解決の Promise）に stop() した場合、その後に読み取りが完了しても通知しないことを確認する。
  // `let releaseRead!:` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
  // Promise の resolve 関数を外に取り出し、テスト側から好きなタイミングで完了させている。
  it('does not publish a snapshot that finishes reading after stop', async () => {
    let releaseRead!: (value: DaemonTrustPolicySnapshot) => void;
    const pendingRead = new Promise<DaemonTrustPolicySnapshot>((resolve) => {
      releaseRead = resolve;
    });
    const readSnapshot = vi
      .fn<() => Promise<DaemonTrustPolicySnapshot>>()
      .mockResolvedValueOnce(snapshot('one'))
      .mockReturnValueOnce(pendingRead);
    const onSnapshot = vi.fn();
    const monitor = createDaemonTrustPolicyMonitor({
      readSnapshot,
      onSnapshot,
      pollIntervalMs: 60_000,
    });

    await monitor.start();
    const reconciling = monitor.requestReconcile('manual');
    await vi.waitFor(() => expect(readSnapshot).toHaveBeenCalledTimes(2));
    monitor.stop();
    releaseRead(snapshot('two'));
    await reconciling;

    expect(onSnapshot).toHaveBeenCalledTimes(1);
  });

  // 【補足】読み取り失敗時は onError に通知し、記憶していた revision を無効化する。そのため回復後に
  // 同じ revision（one）が読めた場合でも、改めて通知される（失敗中に利用側が状態を捨てていても復元できる）。
  it('invalidates on a failed read and republishes same-revision recovery', async () => {
    const failure = new Error('unavailable');
    const readSnapshot = vi
      .fn<() => Promise<DaemonTrustPolicySnapshot>>()
      .mockResolvedValueOnce(snapshot('one'))
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(snapshot('one'));
    const onSnapshot = vi.fn();
    const onError = vi.fn();
    const monitor = createDaemonTrustPolicyMonitor({
      readSnapshot,
      onSnapshot,
      onError,
      pollIntervalMs: 60_000,
    });

    await monitor.start();
    await monitor.requestReconcile('poll');
    expect(onError).toHaveBeenCalledWith(failure);
    expect(onSnapshot).toHaveBeenCalledTimes(1);
    await monitor.requestReconcile('poll');
    expect(onSnapshot).toHaveBeenCalledTimes(2);
    expect(onSnapshot.mock.calls[1]?.[0]).toMatchObject({ revision: 'one' });
    monitor.stop();
  });

  // 【補足】初回読み取り中に stop() し、その後で読み取りが失敗しても、停止済みなので onError は呼ばれないことを確認する。
  it('does not invalidate after a pending read fails following stop', async () => {
    let rejectRead!: (reason: unknown) => void;
    const pendingRead = new Promise<DaemonTrustPolicySnapshot>((_, reject) => {
      rejectRead = reject;
    });
    const onError = vi.fn();
    const monitor = createDaemonTrustPolicyMonitor({
      readSnapshot: () => pendingRead,
      onSnapshot: vi.fn(),
      onError,
      pollIntervalMs: 60_000,
    });

    const starting = monitor.start();
    monitor.stop();
    rejectRead(new Error('stopped'));
    await starting;
    expect(onError).not.toHaveBeenCalled();
  });
});
