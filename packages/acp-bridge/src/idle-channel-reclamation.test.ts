/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: アイドル状態の ACP 子プロセス（チャネル）の回収（reclamation）を検証する
// テスト。対象は session-control-plane.ts の getIdleChannelCandidate()（回収候補の取得）と
// reclaimIdleChannel()（候補が今も同じなら停止する）。
// - 実運用では packages/cli/src/serve/idle-acp-reclamation.ts が、子プロセス数が上限に達したときに
//   全ワークスペースの候補を lastUsedAt（最終使用時刻）で比べ、最も古い 1 つを回収する（LRU 方式）。
// - 候補は { channelId, runtimeEpoch, lastUsedAt } のスナップショットで、回収時にこれが現在値と
//   一致しない（その間に使われた・作り直された）場合は回収せず false を返す。これにより「候補を
//   選んだ後に使われ始めたチャネル」を誤って止める競合を防ぐ。
// - 本ファイルでは `getIdleChannelCandidate!()` のように `!` を付けて呼んでいる。インターフェース上は
//   省略可能メソッド（`?()`）だが、このブリッジでは必ず実装されていると型チェッカーに伝えるため。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import type { AcpSessionBridge } from './bridgeTypes.js';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from './status.js';

// 【補足】各テストで作ったブリッジを記録し、afterEach でまとめて shutdown する。`splice(0)` は配列を
// 空にしつつ中身を取り出す書き方。vi.restoreAllMocks() で Date.now などのスパイも元に戻す。
const bridges: AcpSessionBridge[] = [];
afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.shutdown()));
  vi.restoreAllMocks();
});

// 【補足】偽チャネルを 2 つ用意し、channelFactory（子プロセス生成関数のモック）が 1 回目・2 回目の
// 呼び出しでそれぞれを返すようにする。回収後の再起動（コールドスタート）で 2 つ目が使われることを
// 確認するため。channelIdleTimeoutMs はアイドル自動停止までの時間で、テスト中に発火しないよう長めにしている。
function setup() {
  const channels = [makeChannel(), makeChannel()];
  const factory = vi
    .fn()
    .mockResolvedValueOnce(channels[0].channel)
    .mockResolvedValueOnce(channels[1].channel);
  const bridge = makeBridge({
    channelFactory: factory,
    channelIdleTimeoutMs: 60_000,
  });
  bridges.push(bridge);
  return { bridge, channels, factory };
}

describe('idle channel reclamation', () => {
  // 【補足】preheat（事前起動）の keepAliveMs による「ソフトな」生存維持中でも回収でき、回収後も
  // ブリッジは封印（以降の起動を禁止）されず、再度 preheat すれば新しい子プロセス（runtimeEpoch: 2）
  // が起動することを確認する。また古い候補（epoch 1）で回収を試みても、新しい子プロセスは
  // 止められない（false）ことも確認する。
  it('ends soft keepalive without sealing the bridge and can cold-start again', async () => {
    const { bridge, channels, factory } = setup();
    expect(bridge.getIdleChannelCandidate!()).toBeUndefined();
    await bridge.preheat({ keepAliveMs: 600_000 });
    const candidate = bridge.getIdleChannelCandidate!()!;
    expect(candidate.runtimeEpoch).toBe(1);
    await expect(bridge.reclaimIdleChannel!(candidate)).resolves.toBe(true);
    expect(channels[0].killed).toBe(true);
    await bridge.preheat({ keepAliveMs: 600_000 });
    expect(factory).toHaveBeenCalledTimes(2);
    expect(bridge.getIdleChannelCandidate!()!.runtimeEpoch).toBe(2);
    await expect(bridge.reclaimIdleChannel!(candidate)).resolves.toBe(false);
    expect(channels[1].killed).toBe(false);
  });

  // 【補足】セッションが 1 つでも存在する（byId.size > 0）なら候補にならず、事前に取得した古い候補で
  // 回収を試みても false になり、セッションも子プロセスも残ることを確認する。
  it('preserves a loaded idle session without sending close or kill', async () => {
    const { bridge, channels } = setup();
    await bridge.preheat();
    const candidate = bridge.getIdleChannelCandidate!()!;
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(bridge.getIdleChannelCandidate!()).toBeUndefined();
    await expect(bridge.reclaimIdleChannel!(candidate)).resolves.toBe(false);
    expect(bridge.getSessionSummary(session.sessionId)).toBeDefined();
    expect(channels[0].killed).toBe(false);
  });

  // 【補足】Date.now をモックして時刻を手動で進め、lastUsedAt の更新規則を確認する:
  // - 状態の問い合わせ（queryWorkspaceStatus。UI の定期ポーリングなど）では更新しない。更新すると
  //   画面を開いているだけで「使用中」扱いになり、回収されなくなるため。
  // - ワークスペースコマンド（invokeWorkspaceCommand）と preheat では更新する。
  // 更新後は古い候補での回収が false になることも確認する。
  it('does not refresh LRU on status polls but does on workspace commands and preheat', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { bridge } = setup();
    await bridge.preheat();
    const original = bridge.getIdleChannelCandidate!()!;
    now += 1000;
    await bridge.queryWorkspaceStatus('qwen/status/workspace/test', () => ({}));
    expect(bridge.getIdleChannelCandidate!()).toEqual(original);
    await bridge.invokeWorkspaceCommand('qwen/control/workspace/test');
    expect(bridge.getIdleChannelCandidate!()!.lastUsedAt).toBe(now);
    await expect(bridge.reclaimIdleChannel!(original)).resolves.toBe(false);
    now += 1000;
    await bridge.preheat();
    expect(bridge.getIdleChannelCandidate!()!.lastUsedAt).toBe(now);
  });

  // 【補足】MCP サーバーの探索（discovery）が進行中（in_progress）の間は回収候補にならず、ポーリングで
  // 完了（completed）を観測した時点で 1 回だけ lastUsedAt が更新されることを確認する。その後の
  // ポーリングでは再び更新されない（候補が変わらない）。探索直後に回収されるのを避けるための挙動。
  it('refreshes recency once when polling observes pending MCP discovery finish', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let completed = false;
    const channel = makeChannel({
      extMethodImpl: async (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.workspaceMcpInitialize)
          return { accepted: true };
        return {
          discoveryState: completed ? 'completed' : 'in_progress',
          servers: [],
        };
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => channel.channel,
      channelIdleTimeoutMs: 60_000,
    });
    bridges.push(bridge);
    await bridge.initializeWorkspaceMcp();
    const poll = () =>
      bridge.queryWorkspaceStatus(
        SERVE_STATUS_EXT_METHODS.workspaceMcp,
        () => ({}),
      );
    await poll();
    expect(bridge.getIdleChannelCandidate!()).toBeUndefined();
    completed = true;
    now += 1000;
    await poll();
    const candidate = bridge.getIdleChannelCandidate!()!;
    expect(candidate.lastUsedAt).toBe(now);
    now += 1000;
    await poll();
    expect(bridge.getIdleChannelCandidate!()).toEqual(candidate);
  });

  // 【補足】ワークスペース制御コマンドが実行中（応答待ち）の間は候補が消え、回収できないことを確認する。
  // また、既に中断された AbortSignal を渡した回収は、何もせず false を返すことも確認する。
  // `let release!:` の `!` は「後で必ず代入される」と型チェッカーに伝える確定代入アサーション。
  it('protects workspace control in flight, and does not reclaim after abort', async () => {
    let release!: (value: Record<string, unknown>) => void;
    const pending = new Promise<Record<string, unknown>>((resolve) => {
      release = resolve;
    });
    const channel = makeChannel({ extMethodImpl: async () => pending });
    const bridge = makeBridge({
      channelFactory: async () => channel.channel,
      channelIdleTimeoutMs: 60_000,
    });
    bridges.push(bridge);
    await bridge.preheat();
    const candidate = bridge.getIdleChannelCandidate!()!;
    const control = bridge.invokeWorkspaceCommand(
      'qwen/control/workspace/test',
    );
    await vi.waitFor(() =>
      expect(bridge.getIdleChannelCandidate!()).toBeUndefined(),
    );
    await expect(bridge.reclaimIdleChannel!(candidate)).resolves.toBe(false);
    release({});
    await control;
    const controller = new AbortController();
    controller.abort();
    await expect(
      bridge.reclaimIdleChannel!(
        bridge.getIdleChannelCandidate!()!,
        controller.signal,
      ),
    ).resolves.toBe(false);
    expect(channel.killed).toBe(false);
  });

  // 【補足】kill() を保留させて回収処理を途中で止め、その間は候補が消えること、同じ子プロセスへの
  // 2 本目の回収は false ですぐ戻ること、1 本目は停止処理（teardown）の完了を待ってから true を
  // 返すことを確認する。二重停止を防ぐための検証。
  it('waits for teardown and skips a concurrent reclaim of the same child', async () => {
    const { bridge, channels } = setup();
    await bridge.preheat();
    const candidate = bridge.getIdleChannelCandidate!()!;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const kill = channels[0].channel.kill;
    vi.spyOn(channels[0].channel, 'kill').mockImplementation(async () => {
      await pending;
      await kill();
    });
    let done = false;
    const reclaim = bridge.reclaimIdleChannel!(candidate).then((value) => {
      done = true;
      return value;
    });
    expect(bridge.getIdleChannelCandidate!()).toBeUndefined();
    await expect(bridge.reclaimIdleChannel!(candidate)).resolves.toBe(false);
    expect(done).toBe(false);
    release();
    await expect(reclaim).resolves.toBe(true);
  });
});
