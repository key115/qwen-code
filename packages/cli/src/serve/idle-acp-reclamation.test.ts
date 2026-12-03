/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: idle-acp-reclamation.ts の createIdleAcpReclaimer() のユニットテスト。
// ACP 子プロセス（`qwen --acp`）の同時実行数が上限に達したとき、「使われていないワークスペースの子プロセス」を
// どれか 1 つだけ選んで回収（停止）する、という選定ルールを検証する。
// - 本物の WorkspaceRegistry / ProcessRegistry / ChildHeapPolicy を使い、ブリッジ（ACP 接続）だけをモックする。
// - 回収されたかどうかは各ランタイムの bridge.reclaimIdleChannel（vi.fn）の呼び出し有無で判定する。
// - 本番では server.ts の createServeApp() が回収関数を作り、子プロセス起動前の容量不足時に呼ばれる。
// 誤った相手を止めると、作業中のユーザーのセッションが突然切れるため、「止めてはいけない条件」の検証が多い。
import { describe, expect, it, vi } from 'vitest';
import {
  createChildHeapPolicy,
  type ChildHeapMode,
} from '@qwen-code/acp-bridge/childHeapPolicy';
import { resolveDaemonMemoryBudget } from '@qwen-code/acp-bridge/daemonMemoryBudget';
import { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import { createIdleAcpReclaimer } from './idle-acp-reclamation.js';
import {
  readWorkspaceActivity,
  type WorkspaceRemovalActivity,
} from './workspace-activity.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';

// 【補足】テスト用のワークスペースランタイムを作る。必要なプロパティだけを持つ部分オブジェクトを
// `as unknown as WorkspaceRuntime` で型を強制変換している（Java の無理なキャストに近く、テスト専用の手法）。
// - getIdleChannelCandidate: 「回収可能なアイドルチャネル」を返す。lastUsedAt が小さいほど古い（LRU 候補）。
// - reclaimIdleChannel: 実際の停止処理のモック。true を返す＝回収成功。
// - sessionCount / activePromptCount = 0 で「何も作業していない」状態にしてある。
function makeRuntime(
  id: string,
  lastUsedAt: number,
  primary = false,
): WorkspaceRuntime {
  return {
    workspaceId: id,
    workspaceCwd: `/tmp/${id}`,
    trusted: true,
    primary,
    env: { mode: 'parent-process', overlayKeys: [], envFilePaths: [] },
    bridge: {
      sessionCount: 0,
      activePromptCount: 0,
      getIdleChannelCandidate: vi.fn(() => ({
        channelId: id,
        runtimeEpoch: 1,
        lastUsedAt,
      })),
      reclaimIdleChannel: vi.fn().mockResolvedValue(true),
      getWorkspaceRuntimeLifecycleSnapshot: () => ({
        state: 'idle',
        runtimeLive: true,
        runtimeEpoch: 1,
        activeWork: false,
      }),
    },
  } as unknown as WorkspaceRuntime;
}

// 【補足】共通セットアップ。ワークスペース a（primary, lastUsedAt=10 で最古）、b（20）、c（30）を登録する。
// 1. availableMemoryMb=2048 の予算から子プロセス数の上限を計算したポリシーを作る（mode で挙動を切替）。
// 2. processes.reserve() で子プロセス 1 枠を予約し、「上限に達している」状態を作る（occupied）。
//    【推測】この予算では上限が 1 枠程度になり、予約 1 件で満杯になる。occupied.cancel() で枠を返せる。
// 3. getActivity は本物の readWorkspaceActivity を包んだ vi.fn。テストごとに戻り値を差し替えて
//    「作業中」や「観測不能（undefined）」を再現する。
// 4. ownsBridge は既定で「全ブリッジをこのデーモンが所有」とする。
function setup(mode: ChildHeapMode) {
  const a = makeRuntime('a', 10, true);
  const b = makeRuntime('b', 20);
  const c = makeRuntime('c', 30);
  const runtimes = [a, b, c];
  const registry = createWorkspaceRegistry(runtimes);
  const processes = new ProcessRegistry();
  const policy = createChildHeapPolicy({
    budget: resolveDaemonMemoryBudget({ availableMemoryMb: 2048 }),
    mode,
  });
  const occupied = processes.reserve();
  const getActivity = vi.fn(
    (runtime: WorkspaceRuntime): WorkspaceRemovalActivity | undefined =>
      readWorkspaceActivity(runtime),
  );
  const ownsBridge = vi.fn(() => true);
  const reclaim = createIdleAcpReclaimer({
    registry,
    processes,
    policy,
    ownsBridge,
    getActivity,
  });
  return {
    a,
    b,
    c,
    registry,
    processes,
    occupied,
    reclaim,
    getActivity,
    ownsBridge,
  };
}

// 【補足】describe.each で同じテスト群をポリシーモード 'admit' と 'enforce' の 2 通りで実行する。
// どちらも子プロセスの同時実行数を制限するモードなので、回収が働く前提で検証する。
// `as const` は配列要素をリテラル型（'admit' | 'enforce'）として扱わせ、ChildHeapMode に渡せるようにするため。
describe.each(['admit', 'enforce'] as const)('idle ACP (%s)', (mode) => {
  // 【補足】基本動作: 要求元 a 自身は除外し、残りで最も古い b を 1 回だけ回収する（c は回収しない）。
  // 候補チャネルと中断シグナル（AbortSignal）がそのまま reclaimIdleChannel に渡ることも確認する。
  it('reclaims the oldest eligible workspace once, excluding the requester', async () => {
    const { a, b, c, reclaim } = setup(mode);
    const controller = new AbortController();
    await reclaim('a', controller.signal);
    expect(a.bridge.reclaimIdleChannel).not.toHaveBeenCalled();
    expect(b.bridge.reclaimIdleChannel).toHaveBeenCalledTimes(1);
    expect(b.bridge.reclaimIdleChannel).toHaveBeenCalledWith(
      { channelId: 'b', runtimeEpoch: 1, lastUsedAt: 20 },
      controller.signal,
    );
    expect(c.bridge.reclaimIdleChannel).not.toHaveBeenCalled();
  });

  // 【補足】セキュリティ観点: 信頼されていない（trusted=false）ワークスペースからの要求で、
  // 信頼済みワークスペースの子プロセスを止めさせない。誰も回収されないことを確認する。
  it('does not let an untrusted requester reclaim trusted workspaces', async () => {
    const { a, b, c, reclaim } = setup(mode);
    Object.assign(a, { trusted: false });
    await reclaim('a');
    for (const runtime of [a, b, c])
      expect(runtime.bridge.reclaimIdleChannel).not.toHaveBeenCalled();
  });

  // 【補足】最古の a がアイドルチャネルを持たない（候補 undefined）場合でも走査を止めず、次の b を選ぶ。
  // 要求元 'new' は登録外の ID なので、a〜c すべてが候補になりうる。
  it('continues scanning when an eligible runtime has no idle channel', async () => {
    const { a, b, reclaim } = setup(mode);
    vi.mocked(a.bridge.getIdleChannelCandidate!).mockReturnValue(undefined);
    await reclaim('new');
    expect(a.bridge.reclaimIdleChannel).not.toHaveBeenCalled();
    expect(b.bridge.reclaimIdleChannel).toHaveBeenCalledTimes(1);
  });

  // 【補足】primary（起動時の既定ワークスペース）でも、また removable=false（ワークスペース削除不可）でも、
  // アイドルなら回収対象になる。回収は子プロセスを止めるだけでワークスペース自体は消さないため、
  // 削除可否とは無関係であることを確認する。
  it('allows an idle primary and ignores removal permission', async () => {
    const { a, reclaim } = setup(mode);
    Object.assign(a, { removable: false });
    await reclaim('new');
    expect(a.bridge.reclaimIdleChannel).toHaveBeenCalledTimes(1);
  });

  // 【補足】a と b の lastUsedAt を同じ 20 にしたとき、ワークスペース ID の辞書順で a が選ばれる。
  // 同点時の選択が毎回同じ（決定的）であることを保証する。
  it('uses a stable workspace ID tie break', async () => {
    const { a, b, reclaim } = setup(mode);
    vi.mocked(a.bridge.getIdleChannelCandidate!).mockReturnValue({
      channelId: 'a',
      runtimeEpoch: 1,
      lastUsedAt: 20,
    });
    await reclaim('new');
    expect(a.bridge.reclaimIdleChannel).toHaveBeenCalledTimes(1);
    expect(b.bridge.reclaimIdleChannel).not.toHaveBeenCalled();
  });

  it.each([
    'sessions',
    'activePrompts',
    'pendingSessionStarts',
    'acpConnections',
    'memoryTasks',
    'channelWorkers',
    'voiceSessions',
    'workspaceRuntime',
  ] as const)('preserves a workspace with %s', async (key) => {
    // 【補足】進行中の作業の種類（セッション、実行中プロンプト、起動中セッション、ACP 接続、メモリタスク、
    // チャネルワーカー、音声セッション、ワークスペースランタイム）のどれか 1 つでも a に 1 件あれば、
    // 最古でも a は回収されず b が選ばれる。作業中のユーザーの処理を途中で止めないための検証。
    const { a, b, reclaim, getActivity } = setup(mode);
    getActivity.mockImplementation((runtime) => ({
      ...readWorkspaceActivity(runtime),
      ...(runtime === a ? { [key]: 1 } : {}),
    }));
    await reclaim('new');
    expect(a.bridge.reclaimIdleChannel).not.toHaveBeenCalled();
    expect(b.bridge.reclaimIdleChannel).toHaveBeenCalledTimes(1);
  });

  // 【補足】a は activity が取れない（undefined＝状態不明）ので安全側に倒して除外、
  // b はこのデーモンが所有しないブリッジ（外部注入）なので除外し、結果として c が回収される。
  it('skips missing observations and unowned bridges', async () => {
    const { a, b, c, reclaim, getActivity, ownsBridge } = setup(mode);
    getActivity.mockImplementation((runtime) =>
      runtime === a ? undefined : readWorkspaceActivity(runtime),
    );
    ownsBridge.mockImplementation((...args: unknown[]) => args[0] !== b.bridge);
    await reclaim('new');
    expect(a.bridge.reclaimIdleChannel).not.toHaveBeenCalled();
    expect(b.bridge.reclaimIdleChannel).not.toHaveBeenCalled();
    expect(c.bridge.reclaimIdleChannel).toHaveBeenCalledTimes(1);
  });

  // 【補足】除外条件の組み合わせ: b は削除処理中（beginDrain で draining 状態）、a は未信頼、
  // c は provenance='managed-scratch'（デーモンが管理する一時ワークスペース等の特殊な由来）。
  // 全員が不適格なので誰も回収されない。
  it('skips draining, untrusted and special runtime candidates', async () => {
    const { a, b, c, registry, reclaim } = setup(mode);
    expect(registry.beginDrain(b)).toBe(true);
    Object.assign(a, { trusted: false });
    Object.assign(c, { provenance: 'managed-scratch' });
    await reclaim('new');
    for (const runtime of [a, b, c])
      expect(runtime.bridge.reclaimIdleChannel).not.toHaveBeenCalled();
  });

  // 【補足】最古の a が回収を拒否（false を返す。直前に状態が変わった等）しても、次点の b を代わりに
  // 止めには行かない。1 回の要求で回収を試みるのは 1 つだけ、という方針の確認。
  it('does not choose another victim if the oldest changed or refused', async () => {
    const { a, b, reclaim } = setup(mode);
    vi.mocked(a.bridge.reclaimIdleChannel!).mockResolvedValue(false);
    await reclaim('new');
    expect(a.bridge.reclaimIdleChannel).toHaveBeenCalledTimes(1);
    expect(b.bridge.reclaimIdleChannel).not.toHaveBeenCalled();
  });

  // 【補足】候補選定時（1 回目の読み取り）は a がアイドルだが、回収直前の再確認（2 回目以降）では
  // セッションが 1 件ある、という競合状態（TOCTOU）を再現する。a は回収されず、b にも乗り換えない。
  it('checks current activity again before reclamation', async () => {
    const { a, b, reclaim, getActivity } = setup(mode);
    let reads = 0;
    getActivity.mockImplementation((runtime) => ({
      ...readWorkspaceActivity(runtime),
      sessions: runtime === a && ++reads > 1 ? 1 : 0,
    }));
    await reclaim('new');
    expect(a.bridge.reclaimIdleChannel).not.toHaveBeenCalled();
    expect(b.bridge.reclaimIdleChannel).not.toHaveBeenCalled();
  });

  // 【補足】2 つの早期 return を確認する:
  // 1. 要求元が既に中断（abort）している → 回収しない。
  // 2. occupied.cancel() で予約枠を返し、上限未満になった → 空きがあるので回収不要。
  it('does nothing if capacity was already released or the requester aborted', async () => {
    const { a, occupied, reclaim } = setup(mode);
    const controller = new AbortController();
    controller.abort();
    await reclaim('new', controller.signal);
    occupied.cancel();
    await reclaim('new');
    expect(a.bridge.reclaimIdleChannel).not.toHaveBeenCalled();
  });
});

// 【補足】ポリシーが 'off'（制限なし）や 'observe'（計測のみ）のときは同時実行数を制限しないので、
// 回収機能は一切働かないことを確認する。
it.each(['off', 'observe'] as const)(
  'does not reclaim under %s',
  async (mode) => {
    const { a, b, c, reclaim } = setup(mode);
    await reclaim('new');
    for (const runtime of [a, b, c])
      expect(runtime.bridge.reclaimIdleChannel).not.toHaveBeenCalled();
  },
);
