/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import type { AcpChannel } from './channel.js';
import type { BridgeSession } from './bridgeTypes.js';
import { createChannelHarness } from './channel-harness.js';
import * as channelLifecycle from './channel-lifecycle.js';
import { createSessionControlPlane } from './session-control-plane.js';

// 【補足】このファイルの役割: channel-harness.ts の createChannelHarness()（ACP 子プロセスの
// チャネルの生成・再利用・アイドル停止・退役を管理するハーネス）の「所有権（ownership）」を検証する。
// 特に、古いチャネルの終了処理（exit cleanup）が新しい（置き換え後の）チャネルの状態を
// 誤って触らないこと、終了時の後始末の順序、シャットダウン時の強制終了の責任分担を確認する。
// 一部のテストは createSessionControlPlane() に自作のハーネス生成関数を渡し、
// ハーネスを直接操作（ensure / markDying / startIdleTimer）している。

describe('channel harness ownership', () => {
  // 【補足】各テスト後に vi.spyOn の差し替えを元に戻し、フェイクタイマーを実タイマーに戻す。
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // 【補足】子プロセスがクラッシュしたとき、ハーネスの handleChannelExit が 6 つの後始末を
  // 決まった順序で実行することを確認する（channel-harness.ts の handleChannelExit 参照）:
  // 1. 生存監視の停止（liveness.stop） 2. トランスポート利用不可の通知（transportUnavailable）
  // 3. アイドルタイマーの取り消し（cancelIdleTimer） 4. 終了前フック（beforeExit）
  // 5. チャネル表からの削除（remove） 6. セッション側の終了処理（sessionExit）
  // 手法: createChannelLifecycle を spyOn して remove を記録し、clearTimeout を spyOn して
  // アイドルタイマーが消されたかを記録し、各コールバックを包んで呼び出し順を order 配列に残す。
  // リファクタリングで手順が抜けたり順序が変わったりする回帰を防ぐ。
  it('preserves all six exit cleanup steps for the current channel', async () => {
    vi.useFakeTimers();
    const handle = makeChannel();
    const order: string[] = [];
    const createLifecycle = channelLifecycle.createChannelLifecycle;
    vi.spyOn(channelLifecycle, 'createChannelLifecycle').mockImplementation(
      () => {
        const lifecycle = createLifecycle();
        const remove = lifecycle.remove;
        vi.spyOn(lifecycle, 'remove').mockImplementation((info) => {
          order.push('remove');
          remove(info);
        });
        return lifecycle;
      },
    );
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const clearTimer = globalThis.clearTimeout;
    vi.spyOn(globalThis, 'clearTimeout').mockImplementation((timer) => {
      if (idleTimer !== undefined && timer === idleTimer) {
        order.push('cancelIdleTimer');
      }
      clearTimer(timer);
    });
    // 【補足】`let harness!: T` の `!` は「使う前に必ず代入される」と型検査器に約束する
    // 確定代入アサーション。`ReturnType<typeof f>` は関数 f の戻り値型を取り出すユーティリティ型。
    let harness!: ReturnType<typeof createChannelHarness>;
    const bridge = createSessionControlPlane(
      {
        boundWorkspace: WS_A,
        channelFactory: async () => handle.channel,
        channelIdleTimeoutMs: 1000,
      },
      (options) => {
        harness = createChannelHarness({
          ...options,
          constructHarnessChannel(channel, id) {
            const info = options.constructHarnessChannel(channel, id);
            info.channelLiveness = { stop: () => order.push('liveness.stop') };
            return info;
          },
          handleChannelTransportUnavailable(info) {
            order.push('transportUnavailable');
            options.handleChannelTransportUnavailable(info);
          },
          beforeChannelExit(info) {
            order.push('beforeExit');
            options.beforeChannelExit(info);
          },
          handleChannelExit(info, exitInfo) {
            order.push('sessionExit');
            options.handleChannelExit(info, exitInfo);
          },
        });
        return harness;
      },
    );

    // 【補足】チャネルを起動してアイドルタイマーを仕掛け、そのタイマー ID を記録してから
    // order を空にし、クラッシュ（handle.crash）を起こして後始末の順序だけを観測する。
    try {
      const info = await harness.ensure();
      const setTimer = vi.spyOn(globalThis, 'setTimeout');
      const armed = harness.startIdleTimer(info);
      idleTimer = setTimer.mock.results.at(-1)?.value;
      await armed;
      expect(idleTimer).toBeDefined();
      order.length = 0;

      handle.crash();
      await handle.channel.exited;

      expect(order).toEqual([
        'liveness.stop',
        'transportUnavailable',
        'cancelIdleTimer',
        'beforeExit',
        'remove',
        'sessionExit',
      ]);
      expect(harness.current).toBeUndefined();
      expect(harness.has(info)).toBe(false);
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】古いチャネルの決着処理（終了待ち）が進行中に新しいチャネルが事前起動（preheat）されても、
  // 古い側の処理が新しいチャネルを kill しないことを確認する。手順:
  // 1. 1 回目の preheat で old を起動し、isWorkspaceMemoryRememberAvailable（old に拡張メソッドを送り
  //    available: true を得る操作）を開始する。channelIdleTimeoutMs: 0 なので操作後 old は停止に向かう【推測】。
  // 2. old.kill は exit Promise で止めておき（killing で開始を検知）、その間に 2 回目の preheat で fresh を起動。
  // 3. releaseExit() で old の終了を進めても、fresh は kill されず生存し、操作結果は true のまま。
  // 4. ファクトリーは 2 回だけ呼ばれる（余分なチャネル起動が無い）。
  it('does not visit a new preheated channel while an older settlement awaits exit', async () => {
    let releaseExit!: () => void;
    let startedKill!: () => void;
    const exit = new Promise<void>((resolve) => {
      releaseExit = resolve;
    });
    const killing = new Promise<void>((resolve) => {
      startedKill = resolve;
    });
    const old = makeChannel({ extMethodImpl: () => ({ available: true }) });
    const fresh = makeChannel();
    // 【補足】元の kill を退避し、「kill 開始を通知 → exit 解放まで待つ → 本来の kill」に差し替える。
    // `.bind(old.channel)` で this を固定している（JS ではメソッドを変数に取り出すと this が外れるため）。
    const kill = old.channel.kill.bind(old.channel);
    vi.spyOn(old.channel, 'kill').mockImplementation(async () => {
      startedKill();
      await exit;
      await kill();
    });
    // 【補足】チャネルファクトリーのモック: 1 回目は old、2 回目以降は fresh を返す。
    const factory = vi
      .fn<() => Promise<AcpChannel>>()
      .mockResolvedValueOnce(old.channel)
      .mockResolvedValue(fresh.channel);
    const bridge = makeBridge({
      channelFactory: factory,
      channelIdleTimeoutMs: 0,
    });
    let operation: Promise<boolean> | undefined;
    try {
      await bridge.preheat();
      operation = bridge.isWorkspaceMemoryRememberAvailable!();
      await killing;
      await bridge.preheat();
      expect(fresh.killed).toBe(false);
      releaseExit();
      expect(await operation).toBe(true);
      expect(fresh.killed).toBe(false);
      expect(bridge.isChannelLive()).toBe(true);
      expect(factory).toHaveBeenCalledTimes(2);
    } finally {
      releaseExit();
      await operation;
      await bridge.shutdown();
    }
  });

  // 【補足】退役中（markDying）の古いチャネルが、置き換え後のチャネルのアイドルタイマー設定後に
  // 遅れて終了しても、置き換え側のタイマーが取り消されないことを確認する。
  // - old の終了処理後も current は freshInfo のまま、old だけがハーネスから外れる。
  // - clearTimeout が fresh のタイマー ID で呼ばれていない。
  // - フェイクタイマーで 1000ms 進めると、生きていたタイマーにより replacement がアイドル停止される。
  // cancelIdleTimer(info) がチャネル単位で動くこと（全体を消さないこと）の回帰テスト。
  it('keeps the replacement idle timer armed when an old channel exits late', async () => {
    vi.useFakeTimers();
    const old = makeChannel();
    const replacement = makeChannel();
    const factory = vi
      .fn<() => Promise<AcpChannel>>()
      .mockResolvedValueOnce(old.channel)
      .mockResolvedValue(replacement.channel);
    let harness!: ReturnType<typeof createChannelHarness>;
    const bridge = createSessionControlPlane(
      {
        boundWorkspace: WS_A,
        channelFactory: factory,
        channelIdleTimeoutMs: 1000,
      },
      (options) => {
        harness = createChannelHarness(options);
        return harness;
      },
    );

    try {
      const oldInfo = await harness.ensure();
      harness.markDying([oldInfo]);
      const freshInfo = await harness.ensure();
      const setTimer = vi.spyOn(globalThis, 'setTimeout');
      const clearTimer = vi.spyOn(globalThis, 'clearTimeout');
      const armed = harness.startIdleTimer(freshInfo);
      const idleTimer = setTimer.mock.results.at(-1)?.value;
      await armed;
      expect(idleTimer).toBeDefined();
      clearTimer.mockClear();

      old.crash();
      await old.channel.exited;

      expect(harness.current).toBe(freshInfo);
      expect(harness.has(oldInfo)).toBe(false);
      expect(harness.has(freshInfo)).toBe(true);
      expect(clearTimer).not.toHaveBeenCalledWith(idleTimer);
      expect(replacement.killed).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(replacement.killed).toBe(true);
      await replacement.channel.exited;
      expect(harness.current).toBeUndefined();
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】チャネル終了時のセッション削除通知（sessionLifecycle の removed / channel_closed）の
  // コールバック内で新しいセッションを起動しても、終了した物理チャネルが先にチャネル表から
  // 取り除かれているため、死んだ old に再接続せず replacement が新規起動されることを確認する。
  // - sessionScope: 'thread' はスレッド単位でセッションを分ける設定で、同一ワークスペースに複数セッションを作れる。
  // - `replacing ??= ...` は replacing が null/undefined のときだけ代入する論理 null 代入演算子（初回の通知でだけ起動）。
  // - 後続の sibling は同じ replacement チャネル上に多重化され、ファクトリー呼び出しは 2 回のまま。
  it('removes the exited physical channel before a session lifecycle callback starts its replacement', async () => {
    const old = makeChannel({ sessionIdPrefix: 'old' });
    const replacement = makeChannel({ sessionIdPrefix: 'replacement' });
    const factory = vi
      .fn<() => Promise<AcpChannel>>()
      .mockResolvedValueOnce(old.channel)
      .mockResolvedValue(replacement.channel);
    let replacing: Promise<BridgeSession> | undefined;
    const removed: string[] = [];
    const bridge = makeBridge({
      channelFactory: factory,
      sessionScope: 'thread',
      sessionLifecycle(event) {
        if (event.type !== 'removed' || event.reason !== 'channel_closed') {
          return;
        }
        removed.push(event.sessionId);
        replacing ??= bridge.spawnOrAttach({ workspaceCwd: WS_A });
      },
    });

    try {
      const first = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const second = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      old.crash();
      await old.channel.exited;
      expect(replacing).toBeDefined();
      const fresh = await replacing!;
      expect(removed).toEqual([first.sessionId, second.sessionId]);
      expect(factory).toHaveBeenCalledTimes(2);
      expect(bridge.sessionCount).toBe(1);
      expect(bridge.getSessionSummary(fresh.sessionId).sessionId).toBe(
        fresh.sessionId,
      );

      const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(sibling.sessionId).not.toBe(fresh.sessionId);
      expect(factory).toHaveBeenCalledTimes(2);
      expect(replacement.agent.newSessionCalls).toHaveLength(2);
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】shutdown がセッション削除コールバック（daemon_shutdown）を発行している最中に、
  // コールバック内から killAllSync()（同期的な強制終了）が呼ばれても、物理チャネルの強制終了の
  // 責任（ownership）が保たれることを確認する。
  // - shutdown() は冪等で、2 回目の呼び出しは同じ Promise を返す。
  // - shutdown 呼び出し直後（同期部分）にセッション数は 0、killSync はちょうど 1 回。
  // - 呼び出し順は「セッション削除通知 2 件 → 非同期 kill」。
  it('keeps physical force-kill ownership while shutdown publishes session removal callbacks', async () => {
    const handle = makeChannel({ sessionIdPrefix: 'shutdown' });
    const kill = handle.channel.kill;
    const killSync = vi.fn(handle.channel.killSync);
    const order: string[] = [];
    handle.channel = {
      ...handle.channel,
      kill: async () => {
        order.push('kill');
        await kill();
      },
      killSync,
    };
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionScope: 'thread',
      sessionLifecycle(event) {
        if (event.type !== 'removed' || event.reason !== 'daemon_shutdown') {
          return;
        }
        order.push(event.sessionId);
        if (order.length === 1) {
          bridge.killAllSync();
        }
      },
    });

    try {
      const first = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const second = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const shutdown = bridge.shutdown();
      expect(bridge.shutdown()).toBe(shutdown);
      expect(bridge.sessionCount).toBe(0);
      expect(killSync).toHaveBeenCalledOnce();
      expect(order).toEqual([first.sessionId, second.sessionId, 'kill']);
      await shutdown;
    } finally {
      await bridge.shutdown();
    }
  });
});
