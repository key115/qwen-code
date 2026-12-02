/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import type { AcpChannel } from './channel.js';

// 【補足】このファイルの役割: channel-lifecycle.ts / channel-harness.ts が担うチャネル
// （ACP 子プロセス 1 つ）のライフサイクルを、ブリッジの公開 API（spawnOrAttach / killSession /
// shutdown 等）経由で検証する。観点は「同時起動要求の合流（1 本の物理起動を共有）」
// 「起動失敗時の全待機者への失敗伝搬と再試行」「古いチャネル終了後も置き換えチャネルが使えること」。
// sessionScope: 'thread' は同じワークスペースでも呼び出しごとに別セッションを作る設定で、
// 複数セッションが 1 本のチャネル上に多重化される状況を作るために使う。

describe('channel lifecycle', () => {
  // 【補足】2 つのセッション生成要求が同時に来ても、物理的な子プロセス起動（channelFactory）は
  // 1 回だけ行われ、両者がその起動結果を共有することを確認する。
  // - 起動 Promise（startup）を release まで保留し、その間の状態が 'starting' であることを確認。
  // - 解放後: initialize は 1 回、newSession は 2 回、別々のセッション ID、どちらも attached=false（新規作成）。
  // 同時要求ごとに子プロセスを起動すると資源を浪費し、チャネルが重複してしまうため。
  it('shares one physical startup between independent thread sessions', async () => {
    const handle = makeChannel({ sessionIdPrefix: 'shared' });
    // 【補足】外から resolve できる Promise を作る Deferred パターン。
    let release!: (channel: AcpChannel) => void;
    const startup = new Promise<AcpChannel>((resolve) => {
      release = resolve;
    });
    const factory = vi.fn(() => startup);
    const bridge = makeBridge({
      channelFactory: factory,
      sessionScope: 'thread',
    });

    try {
      const first = bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const second = bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(factory).toHaveBeenCalledTimes(1);
      expect(bridge.getWorkspaceRuntimeLifecycleSnapshot!().state).toBe(
        'starting',
      );

      release(handle.channel);
      const [a, b] = await Promise.all([first, second]);
      expect(factory).toHaveBeenCalledTimes(1);
      expect(a.sessionId).not.toBe(b.sessionId);
      expect([a.attached, b.attached]).toEqual([false, false]);
      expect(handle.agent.initializeCalls).toHaveLength(1);
      expect(handle.agent.newSessionCalls).toHaveLength(2);
      expect(bridge.sessionCount).toBe(2);
    } finally {
      release(handle.channel);
      await bridge.shutdown();
    }
  });

  // 【補足】共有された起動が失敗すると、待っていた 2 つの要求の両方が同じエラーで失敗し、
  // ランタイム状態が 'cold'（未起動）に戻ってセッションが残らないことを確認する。
  // その後の再試行では新しい起動が 1 回だけ行われ（factory 累計 2 回）、2 セッションとも成功する。
  // 失敗した起動 Promise がキャッシュされ続けると、以後の要求が永遠に失敗してしまうのを防ぐ回帰テスト。
  // `Promise.allSettled` は全 Promise の成否を { status, reason/value } の配列で返す（失敗でも中断しない）。
  it('rejects both startup waiters and allows a fresh shared retry', async () => {
    let reject!: (error: Error) => void;
    const failedStartup = new Promise<AcpChannel>((_resolve, rejectPromise) => {
      reject = rejectPromise;
    });
    const handle = makeChannel({ sessionIdPrefix: 'retry' });
    const factory = vi
      .fn<() => Promise<AcpChannel>>()
      .mockReturnValueOnce(failedStartup)
      .mockResolvedValue(handle.channel);
    const bridge = makeBridge({
      channelFactory: factory,
      sessionScope: 'thread',
    });
    const failure = new Error('startup failed');

    try {
      const failed = Promise.allSettled([
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ]);
      expect(factory).toHaveBeenCalledTimes(1);
      reject(failure);
      expect(await failed).toEqual([
        { status: 'rejected', reason: failure },
        { status: 'rejected', reason: failure },
      ]);
      expect(bridge.getWorkspaceRuntimeLifecycleSnapshot!().state).toBe('cold');
      expect(bridge.sessionCount).toBe(0);

      const [a, b] = await Promise.all([
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ]);
      expect(factory).toHaveBeenCalledTimes(2);
      expect(a.sessionId).not.toBe(b.sessionId);
      expect(handle.agent.newSessionCalls).toHaveLength(2);
    } finally {
      reject(failure);
      await bridge.shutdown();
    }
  });

  // 【補足】唯一のセッションを killSession して古いチャネル（old）の停止が始まった後、
  // その停止完了前に新しいセッションを要求すると置き換えチャネル（replacement）が起動される。
  // その後 old が遅れて終了しても、replacement は生存し続け、
  // - 3 つ目のセッションは replacement 上に作られる（factory は 2 回のまま）
  // - 2 つ目のセッションへのプロンプト送信も正常に完了する
  // ことを確認する。古いチャネルの終了処理が置き換え側の状態を壊さないこと（所有権の分離）の検証。
  // `vi.waitFor` は条件が満たされるまでアサーションを繰り返し試すユーティリティ。
  it('keeps the replacement available after the old channel exits', async () => {
    const old = makeChannel({ sessionIdPrefix: 'old' });
    const replacement = makeChannel({ sessionIdPrefix: 'replacement' });
    let releaseKill!: () => void;
    const killing = new Promise<void>((resolve) => {
      releaseKill = resolve;
    });
    const kill = old.channel.kill;
    const oldKill = vi.fn(async () => {
      await killing;
      await kill();
    });
    old.channel = { ...old.channel, kill: oldKill };
    const factory = vi
      .fn<() => Promise<AcpChannel>>()
      .mockResolvedValueOnce(old.channel)
      .mockResolvedValue(replacement.channel);
    const bridge = makeBridge({
      channelFactory: factory,
      sessionScope: 'thread',
    });

    try {
      const first = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const removing = bridge.killSession(first.sessionId);
      await vi.waitFor(() => expect(oldKill).toHaveBeenCalledTimes(1));

      const second = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(factory).toHaveBeenCalledTimes(2);
      releaseKill();
      await removing;
      await old.channel.exited;

      expect(bridge.isChannelLive()).toBe(true);
      const third = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(factory).toHaveBeenCalledTimes(2);
      expect(third.sessionId).not.toBe(second.sessionId);
      expect(replacement.agent.newSessionCalls).toHaveLength(2);
      await expect(
        bridge.sendPrompt(second.sessionId, {
          sessionId: second.sessionId,
          prompt: [{ type: 'text', text: 'still available' }],
        }),
      ).resolves.toEqual({ stopReason: 'end_turn' });
    } finally {
      releaseKill();
      await bridge.shutdown();
    }
  });
});
