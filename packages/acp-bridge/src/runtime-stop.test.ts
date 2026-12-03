/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { RequestError } from '@agentclientprotocol/sdk';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import type {
  AcpSessionBridge,
  BridgeRuntimeStopRequest,
} from './bridgeTypes.js';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';

// 【補足】このファイルの役割: ブリッジの「ワークスペースランタイムの明示的停止」
// （AcpSessionBridge.stopWorkspaceRuntime。実装は packages/acp-bridge/src/session-control-plane.ts）の
// 統合寄り単体テスト。停止は 2 段階プロトコルで行われる:
// 1. getRuntimeStopSnapshot() でプレビュー（影響セッション一覧・stopToken・runtimeEpoch を取得）
// 2. そのスナップショットを echo した BridgeRuntimeStopRequest で stopWorkspaceRuntime() を確定実行
// 確定時は各セッションに sessionClose 拡張メソッド（フラッシュ＝保存の確認）を送り、全部成功したら子プロセスを kill し、
// プロセスレジストリからの解放（registryReleased）を待って released=true とする。
// HTTP 側の呼び出し元は packages/cli/src/serve/routes/workspace-runtime-stop.ts。
// テストは偽チャネル（makeChannel）2 本を用意し、1 本目を停止対象、2 本目を停止後の再起動（preheat）用に使う。

// 【補足】各テストで作ったブリッジを集め、afterEach で必ず shutdown する（子プロセス/タイマーのリーク防止）。
// splice(0) は配列を空にしつつ全要素を取り出すイディオム。偽タイマーと spyOn のモックもここで元に戻す。
const bridges: AcpSessionBridge[] = [];
afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.shutdown()));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// 【補足】現在のスナップショットから「停止確定要求」を組み立てるヘルパー（プロトコルの手順 2）。
// UI がユーザーに確認を取った後に送る要求を模している。`!` は非 null アサーション
// （任意メソッド getRuntimeStopSnapshot? がこのブリッジでは必ず存在すると断言する）。
function confirmation(bridge: AcpSessionBridge): BridgeRuntimeStopRequest {
  const snapshot = bridge.getRuntimeStopSnapshot!();
  return {
    confirmInterruptions: true,
    expectedChannelId: snapshot.channelId!,
    expectedRuntimeEpoch: snapshot.runtimeEpoch,
    expectedStopToken: snapshot.stopToken,
    expectedSessionIds: snapshot.sessions.map((s) => s.sessionId),
  };
}

// 【補足】テスト共通のセットアップ。
// - close: 偽エージェントが sessionClose 拡張メソッドを受けたときの応答（既定は { closed: true }＝フラッシュ成功）。
//   テストごとに「拒否」「未確認（closed: false）」「永遠に返らない」などを差し替えて停止の失敗経路を再現する。
// - 各チャネルの registryReleased は既定で「プロセス終了（exited）と同時に解放」とする。
// - channelFactory は 1 回目に channels[0]、2 回目に channels[1] を返す（停止後の再起動を観測するため）。
function setup(
  close: (id: string) => Promise<Record<string, unknown>> = async () => ({
    closed: true,
  }),
) {
  const channels = Array.from({ length: 2 }, () => {
    const handle = makeChannel({
      extMethodImpl: async (method, params) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionClose
          ? close(String(params['sessionId']))
          : {},
    });
    handle.channel.registryReleased = handle.channel.exited.then(() => {});
    return handle;
  });
  const factory = vi
    .fn()
    .mockResolvedValueOnce(channels[0].channel)
    .mockResolvedValueOnce(channels[1].channel);
  const bridge = makeBridge({
    channelFactory: factory,
    channelIdleTimeoutMs: 60_000,
    initializeTimeoutMs: 1000,
  });
  bridges.push(bridge);
  return { bridge, channels, factory };
}

describe('explicit workspace runtime stop', () => {
  // 【補足】正常系: セッションを閉じ、子プロセスを kill して解放し、ブリッジ自体は再利用可能なまま残ること。
  // - アクティブなセッションがあるのでアイドル回収候補には出ない（getIdleChannelCandidate が undefined）
  // - 停止後に preheat すると 2 本目のチャネルが起動する（factory 呼び出し 2 回）
  // - 同じ確定要求を再送すると、新チャネルを殺さずに前回の結果を返す（冪等。再送やリトライに安全）
  it('closes a loaded session, releases the child and preserves a reusable bridge', async () => {
    const { bridge, channels, factory } = setup();
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const request = confirmation(bridge);
    expect(bridge.getIdleChannelCandidate!()).toBeUndefined();
    expect(bridge.getRuntimeStopSnapshot!().blockedReasons).toEqual([]);
    const result = await bridge.stopWorkspaceRuntime!(request);
    expect(result).toMatchObject({
      state: 'stopped',
      released: true,
      closedSessionIds: [session.sessionId],
    });
    expect(channels[0].killed).toBe(true);
    expect(bridge.sessionCount).toBe(0);
    await bridge.preheat();
    expect(factory).toHaveBeenCalledTimes(2);
    expect(await bridge.stopWorkspaceRuntime!(request)).toEqual(result);
    expect(channels[1].killed).toBe(false);
  });

  // 【補足】プレビュー後にセッションが増えた（メンバー構成が変わった）場合、確定要求は
  // 'changed' エラーで同期的に拒否され、どのセッションにも close を送らないこと。
  // ユーザーが確認していないセッションを中断してしまう事故を防ぐための安全策。
  it('rejects changed membership before interrupting any session', async () => {
    const close = vi.fn(async () => ({ closed: true }));
    const { bridge, channels } = setup(close);
    await bridge.preheat();
    const request = confirmation(bridge);
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(() => bridge.stopWorkspaceRuntime!(request)).toThrow('changed');
    expect(close).not.toHaveBeenCalled();
    expect(channels[0].killed).toBe(false);
  });

  // 【補足】子プロセス（ルート）が終了しても、プロセスレジストリからの解放（子孫プロセスまで消えたこと）を
  // 待ってから released=true になること。待機中は:
  // - 同じ要求の再呼び出しは同一の Promise を返す（多重実行しない）
  // - ライフサイクル状態は 'stopping'、preheat（再起動）は拒否される
  // 子孫プロセスが残っている間に新しいランタイムを起動して衝突するのを防ぐため。
  it('waits for the selected child registry release after root exit and blocks re-entry', async () => {
    const { bridge, channels } = setup();
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    let release!: () => void;
    channels[0].channel.registryReleased = new Promise<void>((resolve) => {
      release = resolve;
    });
    const request = confirmation(bridge);
    const stop = bridge.stopWorkspaceRuntime!(request);
    expect(bridge.stopWorkspaceRuntime!(request)).toBe(stop);
    await vi.waitFor(() => expect(channels[0].killed).toBe(true));
    expect(bridge.getRuntimeStopSnapshot!().lastStop?.released).toBe(false);
    expect(bridge.getWorkspaceRuntimeLifecycleSnapshot!().state).toBe(
      'stopping',
    );
    await expect(bridge.preheat()).rejects.toThrow();
    release();
    expect((await stop).released).toBe(true);
    await bridge.preheat();
  });

  // 【補足】セッションがフラッシュ（close）を拒否した場合、停止は 'incomplete' で終わり、
  // セッションと子プロセスは生かしたままにすること（データ損失を避けるため強制終了しない）。
  // 古い確定要求の再送は前回結果を返すだけで close を再送しない。新しいスナップショットからの
  // 確定要求なら同じチャネルで再試行でき、成功後は古い要求が 'changed' で拒否される（stopToken が更新されるため）。
  it('keeps refused sessions live and accepts a fresh confirmation on the same channel', async () => {
    let refuse = true;
    const close = vi.fn(async () => {
      if (refuse) throw new RequestError(-32603, 'flush refused');
      return { closed: true };
    });
    const { bridge, channels } = setup(close);
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const old = confirmation(bridge);
    const result = await bridge.stopWorkspaceRuntime!(old);
    expect(result).toMatchObject({
      state: 'incomplete',
      released: false,
      remainingSessionIds: [session.sessionId],
    });
    expect(channels[0].killed).toBe(false);
    expect(await bridge.stopWorkspaceRuntime!(old)).toEqual(result);
    expect(close).toHaveBeenCalledTimes(1);
    refuse = false;
    expect(
      (await bridge.stopWorkspaceRuntime!(confirmation(bridge))).state,
    ).toBe('stopped');
    expect(() => bridge.stopWorkspaceRuntime!(old)).toThrow('changed');
  });

  // 【補足】close の応答が { closed: false }（エラーではないが閉じたと確認できない）の場合も、
  // フラッシュ済みとはみなさず 'incomplete' にすること。明示的な肯定応答だけを成功として扱う。
  it('does not accept an unacknowledged close as flushed', async () => {
    const { bridge, channels } = setup(async () => ({ closed: false }));
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const result = await bridge.stopWorkspaceRuntime!(confirmation(bridge));
    expect(result.state).toBe('incomplete');
    expect(result.closedSessionIds).toEqual([]);
    expect(bridge.sessionCount).toBe(1);
    expect(channels[0].killed).toBe(false);
  });

  // 【補足】registryReleased を持たない（プロセス解放を観測できない）チャネルは停止対象にできないこと。
  // スナップショットに 'release_unavailable' が載り、確定要求は 'pending' エラーで拒否される。
  // 解放を確認できないまま「停止済み」と報告すると、残留プロセスとの衝突を招くため。
  it('refuses channels without owned release observation', async () => {
    const { bridge, channels } = setup();
    delete channels[0].channel.registryReleased;
    await bridge.preheat();
    expect(bridge.getRuntimeStopSnapshot!().blockedReasons).toContain(
      'release_unavailable',
    );
    expect(() => bridge.stopWorkspaceRuntime!(confirmation(bridge))).toThrow(
      'pending',
    );
    expect(channels[0].killed).toBe(false);
  });
  // 【補足】全体の時間予算（第 2 引数 timeoutMs=1000ms）を使い切った場合、閉じ終わったセッション
  // （first）と残ったセッション（second）を分けて 'incomplete' として報告し、子プロセスは kill しないこと。
  // Date.now を spyOn で差し替え、close 1 回ごとに 2000ms 経過したように見せて予算切れを再現している。
  it('reports partial closes without terminating sessions after the total budget expires', async () => {
    let now = Date.now();
    const { bridge, channels } = setup(async () => {
      now += 2000;
      return { closed: true };
    });
    const first = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const second = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
    });
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const result = await bridge.stopWorkspaceRuntime!(
      confirmation(bridge),
      1000,
    );
    expect(result).toMatchObject({
      state: 'incomplete',
      stopped: false,
      released: false,
      closedSessionIds: [first.sessionId],
      remainingSessionIds: [second.sessionId],
    });
    expect(channels[0].killed).toBe(false);
    vi.restoreAllMocks();
  });

  // 【補足】close が永遠に返らない（結果不明）場合の挙動:
  // 1. タイムアウト（50ms、偽タイマーで進める）で応答は 'failed' として返し、子プロセスは kill する
  // 2. ただしレジストリ解放までは隔離（quarantine）を維持し、preheat を拒否する
  // 3. 解放後、getRuntimeStopCompletion() の Promise は最終結果（interruptedSessionIds 付きの 'incomplete'）で決着する
  // HTTP 応答（failed）と後始末の完了（completion）が別々に決着する設計であることを確認している。
  it('bounds an unknown close outcome while retaining isolation until release', async () => {
    const { bridge, channels } = setup(() => new Promise(() => {}));
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    let release!: () => void;
    channels[0].channel.registryReleased = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.useFakeTimers();
    const stopping = bridge.stopWorkspaceRuntime!(confirmation(bridge), 50);
    const completion = bridge.getRuntimeStopCompletion!()!;
    await vi.advanceTimersByTimeAsync(100);
    const failed = await stopping;
    expect(channels[0].killed).toBe(true);
    expect(failed).toMatchObject({
      state: 'failed',
      released: false,
      closedSessionIds: [],
    });
    await expect(bridge.preheat()).rejects.toThrow();
    release();
    expect(await completion).toMatchObject({
      state: 'incomplete',
      stopped: false,
      released: true,
      closedSessionIds: [],
      interruptedSessionIds: [session.sessionId],
    });
    expect(failed).toMatchObject({ state: 'failed', released: false });
    expect(bridge.getRuntimeStopSnapshot!().blockedReasons).not.toContain(
      'stopping',
    );
  });

  // 【補足】close は成功したがレジストリ解放が時間内に来ない場合（kill 自体が例外を投げるケースも含めてパラメータ化）:
  // - 応答は 'failed'（released=false）で先に返り、completion はまだ決着しない
  // - 隔離中は同じ要求の再呼び出しが同一 Promise を返し、preheat・spawnOrAttach は拒否され、
  //   スナップショットに 'stopping' が載る（新しい子プロセスを起動しない）
  // - 解放後に completion が 'stopped' で決着し、getRuntimeStopCompletion() は undefined に戻り、再起動できる
  it.each([false, true])(
    'settles the response but retains quarantine until release (teardown rejects: %s)',
    async (rejectTeardown) => {
      const { bridge, channels, factory } = setup();
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      let release!: () => void;
      channels[0].channel.registryReleased = new Promise<void>((resolve) => {
        release = resolve;
      });
      if (rejectTeardown) {
        const kill = channels[0].channel.kill;
        channels[0].channel.kill = async () => {
          await kill();
          throw new Error('teardown failed');
        };
      }
      vi.useFakeTimers();
      const request = confirmation(bridge);
      const stop = bridge.stopWorkspaceRuntime!(request, 50);
      const completion = bridge.getRuntimeStopCompletion!()!;
      const completed = vi.fn();
      void completion.then(completed);
      await vi.advanceTimersByTimeAsync(50);
      const failed = await stop;
      expect(failed).toMatchObject({
        state: 'failed',
        stopped: false,
        released: false,
        closedSessionIds: [session.sessionId],
      });
      expect(completed).not.toHaveBeenCalled();
      expect(bridge.stopWorkspaceRuntime!(request)).toBe(stop);
      await expect(bridge.stopWorkspaceRuntime!(request)).resolves.toEqual(
        failed,
      );
      await expect(bridge.preheat()).rejects.toThrow();
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toThrow();
      expect(factory).toHaveBeenCalledOnce();
      expect(bridge.getRuntimeStopSnapshot!().blockedReasons).toContain(
        'stopping',
      );
      release();
      expect(await completion).toMatchObject({
        state: 'stopped',
        stopped: true,
        released: true,
      });
      expect(failed).toMatchObject({ state: 'failed', released: false });
      expect(bridge.getRuntimeStopCompletion!()).toBeUndefined();
      await bridge.preheat();
      expect(factory).toHaveBeenCalledTimes(2);
    },
  );
  // 【補足】停止処理がセッションのフラッシュ（close）応答を待っている間に、別経路から killSession が
  // 呼ばれても、フラッシュを飛ばして子プロセスを殺さないこと（killSession は false を返す）。
  // フラッシュ完了前に kill されると、確認済みのはずのセッション保存が失われるため。
  it('does not let a concurrent cleanup kill bypass the confirmed session flush', async () => {
    let acknowledge!: (value: Record<string, unknown>) => void;
    const close = vi.fn(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          acknowledge = resolve;
        }),
    );
    const { bridge, channels } = setup(close);
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const stopping = bridge.stopWorkspaceRuntime!(confirmation(bridge));
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(await bridge.killSession(session.sessionId)).toBe(false);
    expect(channels[0].killed).toBe(false);
    acknowledge({ closed: true });
    expect((await stopping).state).toBe('stopped');
  });
});

// 【補足】以下 2 つは describe の外にあるトップレベルのテスト。停止中に要求された「セッション回収
// （killSession）」の意図が、停止が incomplete で終わった後も失われないことを検証する。
// close は 1 回目だけ保留→拒否し、2 回目以降は成功するように作ってある。
// 同じセッションに owner（起動元）と attacher（後からアタッチしたクライアント）の 2 者が付いている。

// 【補足】requireZeroAttaches: true 付きの kill（起動元の切断時の回収処理）が停止中に延期された場合、
// 最後のアタッチ者が detach した時点でセッションが回収される（sessionCount が 0 になる）こと。
it('cleanup requested during refused stop survives to last detach', async () => {
  let refuse!: (error: Error) => void;
  let pending = true;
  const close = vi.fn(async () => {
    if (pending) {
      pending = false;
      return new Promise<Record<string, unknown>>((_, reject) => {
        refuse = reject;
      });
    }
    return { closed: true };
  });
  const { bridge, channels } = setup(close);
  const owner = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
  const attacher = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
  expect(owner.sessionId).toBe(attacher.sessionId);
  const stop = bridge.stopWorkspaceRuntime!(confirmation(bridge));
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(
    await bridge.killSession(owner.sessionId, { requireZeroAttaches: true }),
  ).toBe(false);
  expect(channels[0].killed).toBe(false);
  refuse(new RequestError(-32603, 'flush refused'));
  expect((await stop).state).toBe('incomplete');
  await bridge.detachClient(attacher.sessionId, attacher.clientId);
  expect(bridge.sessionCount).toBe(0);
});

// 【補足】オプション無しの kill でも同様に、停止中に延期された回収意図が記録され
// （墓標＝tombstone。session-control-plane.ts の spawnOwnerWantedKill）、後の detach で回収されること。
it('reaps a session whose kill was deferred to a stop that ended incomplete', async () => {
  let refuse!: (error: Error) => void;
  let pending = true;
  const close = vi.fn(async () => {
    if (pending) {
      pending = false;
      return new Promise<Record<string, unknown>>((_, reject) => {
        refuse = reject;
      });
    }
    return { closed: true };
  });
  const { bridge, channels } = setup(close);
  const owner = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
  const attacher = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
  expect(owner.sessionId).toBe(attacher.sessionId);
  const stop = bridge.stopWorkspaceRuntime!(confirmation(bridge));
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  // A no-options kill requested while the stop is in flight is deferred by
  // the runtime-stop bail — record the intent rather than drop it.
  // 停止の実行中に要求されたオプション無しの kill は、ランタイム停止による中止条件（bail）で
  // 延期される — その意図は捨てずに記録しておく。
  expect(await bridge.killSession(owner.sessionId)).toBe(false);
  expect(channels[0].killed).toBe(false);
  refuse(new RequestError(-32603, 'flush refused'));
  expect((await stop).state).toBe('incomplete');
  // The session survived the incomplete stop. The recorded intent reaps it
  // at the first detach that empties the attach ledger; without the
  // tombstone the survivor instead waits for the owner's goodbye.
  //
  // 日本語
  // セッションは incomplete で終わった停止を生き延びた。記録された意図により、アタッチ台帳を
  // 空にする最初の detach の時点で回収される。墓標（tombstone）が無ければ、生き残ったセッションは
  // 代わりに起動元（owner）の切断を待ち続けることになる。
  await bridge.detachClient(attacher.sessionId, attacher.clientId);
  expect(bridge.sessionCount).toBe(0);
});
