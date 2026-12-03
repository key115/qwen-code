/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 圧縮（要約）リクエストに使うモデルを「必要になったときに一度だけ」選ぶ。
// 選択結果は input.compactModelSelection に Promise としてキャッシュされ、PreCompact フック・
// フォーク要約リクエスト・PTL 再試行などで同じ選択を使い回す（compression-v2/AGENTS.md の方針）。
// 呼び出し元: auto-compact.ts、fork-compact.ts、pipeline.ts（部分圧縮）。
import type { ModelSelection } from '../provider/model/modelSelection.js';
import { createModelRequestGuard } from '../provider/session-model.js';
import { raceWithAbortSignal } from '../utils/abort-race.js';
import type { CompactModelSource, CompressionPipelineInput } from './types.js';

/** Select only when a summary is needed, then keep that decision for retries. （要約が必要になったときだけモデルを選び、その決定を再試行でも使い続ける。） */
// 【補足】`a ??= b` は「a が null/undefined のときだけ b を代入し、a の値を返す」演算子。
// 即時実行の async 関数（IIFE）の Promise 自体をキャッシュするので、並行して呼ばれても選択は 1 回だけ走る。
// 選択方法は 2 通り:
//   (a) ホストが resolveCompactSelection アダプターを渡していればそれを使う（CLI 側のポリシー・404 回復等を含む）
//   (b) 無ければ modelProviderManager.select({ purpose: 'compact', parentSelection, workdirs }) を直接呼ぶ。
//       createModelRequestGuard で、選択中にモデル設定が変わった／中断された場合は assertCurrent() が例外を投げる。
// どちらも raceWithAbortSignal で中断シグナル（AbortSignal）と競争させ、中断されたら即座に reject する。
// 【補足】選択結果で input.modelResolution 等を書き換える副作用がある（以降の処理は圧縮用モデルを前提に動く）。
export function ensureCompactModelSelected(
  input: CompressionPipelineInput,
): Promise<ModelSelection> {
  return (input.compactModelSelection ??= (async () => {
    input.abortSignal?.throwIfAborted();
    const result: {
      selection: ModelSelection;
      policyLabels?: CompressionPipelineInput['policyLabels'];
      source?: CompactModelSource;
    } = input.resolveCompactSelection
      ? await raceWithAbortSignal(
          input.resolveCompactSelection(),
          input.abortSignal,
        )
      : await (async () => {
          const assertCurrent = createModelRequestGuard(
            input.config,
            input.abortSignal,
          );
          const workdirs =
            input.config.getWorkspaceContext?.().getDirectories() ?? [];
          const selection = await raceWithAbortSignal(
            input.modelProviderManager.select({
              purpose: 'compact',
              parentSelection: input.modelResolution,
              ...(workdirs.length > 0 ? { workdirs } : {}),
            }),
            input.abortSignal,
          );
          assertCurrent();
          return { selection };
        })();
    input.abortSignal?.throwIfAborted();
    const selected = result.selection;
    // The manager has already merged and clipped the final configuration.
    // マネージャーが最終的な設定のマージと上限への切り詰め（clip）を済ませている（ここで再マージしない）。
    input.modelResolution = selected;
    input.policyLabels = result.policyLabels ?? input.policyLabels;
    input.compactModelSource = result.source;
    try {
      input.onCompactModelSelected?.(selected, result.source);
    } catch {
      // A selection observer must not affect model selection or execution.
      // 選択の監視者（observer）の例外が、モデル選択や実行に影響してはならない（握りつぶす）。
    }
    return selected;
  })());
}
