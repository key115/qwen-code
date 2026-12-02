/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP 子プロセス（エージェント本体を動かす `qwen --acp` の子プロセス）の
// 同時実行数が上限に達したとき、「使われていないワークスペースの子プロセス」を 1 つ選んで回収（停止）し、
// 新しい子プロセスを起動する枠を空ける関数を作る。
// - server.ts の createServeApp() 内で createIdleAcpReclaimer() が呼ばれ、結果が reclaimIdleAcp に入る。
// - 同じ server.ts の defaultBridgeChannels() で createSpawnChannelFactory() に渡す reclaimIdleChild から、
//   子プロセス起動前（容量不足時）に呼ばれる。
// - run-qwen-serve.ts でも app.locals['reclaimIdleAcp'] を idleReclaimerRef に取り出し、
//   ランタイム用 spawn ファクトリの reclaimIdleChild から同様に呼んでいる。
// - 実際の停止処理は acp-bridge 側（session-control-plane.ts の reclaimIdleChannel()）が行う。
import type { BridgeIdleChannelCandidate } from '@qwen-code/acp-bridge/bridgeTypes';
import type { ChildHeapPolicy } from '@qwen-code/acp-bridge/childHeapPolicy';
import type { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';
import type { WorkspaceRemovalActivity } from './workspace-activity.js';

// 【補足】回収関数の型。requesterWorkspaceId は「子プロセスを起動したい側」のワークスペース ID で、
// 自分自身を回収対象から外すために使う。signal（AbortSignal）が中断されたら何もせず戻る。
// Java でいえば関数型インターフェース（BiFunction<String, AbortSignal, CompletableFuture<Void>>）に近い。
export type IdleAcpReclaimer = (
  requesterWorkspaceId: string,
  signal?: AbortSignal,
) => Promise<void>;

// 【補足】回収関数を生成するファクトリ。options の各要素:
// - registry: ワークスペースの登録簿（workspace-registry.ts）。各ワークスペースの状態と現行ランタイムを持つ。
// - processes: 起動済み子プロセスの登録簿。committedProcessCount で現在の確定済み子プロセス数がわかる。
// - policy: 子プロセスのヒープ/同時実行数ポリシー（acp-bridge の child-heap-policy.ts）。
// - ownsBridge: そのブリッジ（ACP 接続）がこのデーモンの管理下か判定する関数。外部注入されたブリッジは回収しない。
// - getActivity: ワークスペースの進行中作業の件数（プロンプト・シェル等）を返す。undefined なら「判定不能」。
export function createIdleAcpReclaimer(options: {
  registry: WorkspaceRegistry;
  processes: ProcessRegistry;
  policy: ChildHeapPolicy;
  ownsBridge: (bridge: WorkspaceRuntime['bridge']) => boolean;
  getActivity: (
    runtime: WorkspaceRuntime,
  ) => WorkspaceRemovalActivity | undefined;
}): IdleAcpReclaimer {
  return async (requesterWorkspaceId, signal) => {
    // 【補足】早期 return の条件（どれか 1 つでも当てはまれば回収しない）:
    // 1. 既に中断されている。
    // 2. 要求元が active だが信頼されていない（trusted でない）ワークスペース — 未信頼の要求で他を止めさせない。
    // 3. ポリシーが同時実行数を制限するモード（'admit' / 'enforce'）ではない。
    // 4. 現在の子プロセス数がまだ上限未満（空きがあるので回収不要）。
    //    `!` は非 null アサーション。admit/enforce では maxConcurrentChildren が必ず設定されている前提。
    const policy = options.policy.snapshot();
    const requester =
      options.registry.getEntryByWorkspaceId(requesterWorkspaceId);
    if (
      signal?.aborted ||
      (requester?.state === 'active' && !requester.current?.runtime.trusted) ||
      (policy.mode !== 'admit' && policy.mode !== 'enforce') ||
      options.processes.committedProcessCount < policy.maxConcurrentChildren!
    ) {
      return;
    }
    // 【補足】回収候補になれるかの判定。以下をすべて満たす必要がある:
    // - registry 上で active かつ、その現行ランタイムが今見ているものと同一で、ガードが閉じていない
    // - 信頼済み、要求元とは別のワークスペース、provenance（由来）が未設定か 'existing'
    // - このデーモンが所有するブリッジで、reclaimIdleChannel を実装している
    // - 進行中の作業がすべて 0 件（activity が取れない場合は安全側に倒して不適格）
    // 後で await の直前にもう一度呼び直し、候補選定後の状態変化（TOCTOU）に備える。
    const eligible = (runtime: WorkspaceRuntime): boolean => {
      const entry = options.registry.getEntryByWorkspaceId(runtime.workspaceId);
      if (
        entry?.state !== 'active' ||
        entry.current?.runtime !== runtime ||
        entry.current.guard.closed ||
        !runtime.trusted ||
        runtime.workspaceId === requesterWorkspaceId ||
        (runtime.provenance !== undefined &&
          runtime.provenance !== 'existing') ||
        !options.ownsBridge(runtime.bridge) ||
        !runtime.bridge.reclaimIdleChannel
      ) {
        return false;
      }
      const activity = options.getActivity(runtime);
      return (
        activity !== undefined &&
        Object.values(activity).every((count) => count === 0)
      );
    };
    const candidates: Array<{
      runtime: WorkspaceRuntime;
      channel: BridgeIdleChannelCandidate;
    }> = [];
    for (const runtime of options.registry.listManaged()) {
      if (!eligible(runtime)) continue;
      const channel = runtime.bridge.getIdleChannelCandidate?.();
      if (channel) candidates.push({ runtime, channel });
    }
    // 【補足】最終使用時刻（lastUsedAt）が最も古いものを優先する LRU 方式。同時刻ならワークスペース ID の
    // 辞書順で決め、選択結果を決定的（毎回同じ）にする。`||` は左が 0（同値）のときだけ右を評価する。
    candidates.sort(
      (a, b) =>
        a.channel.lastUsedAt - b.channel.lastUsedAt ||
        a.runtime.workspaceId.localeCompare(b.runtime.workspaceId),
    );
    // 【補足】回収するのは 1 つだけ（必要最小限の枠を空ける）。`reclaimIdleChannel!` の `!` は
    // eligible() で存在確認済みであることを型チェッカーに伝える非 null アサーション。
    const selected = candidates[0];
    if (!selected || signal?.aborted || !eligible(selected.runtime)) return;
    await selected.runtime.bridge.reclaimIdleChannel!(selected.channel, signal);
  };
}
