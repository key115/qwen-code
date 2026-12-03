/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話圧縮（compaction。長くなった履歴を要約してコンテキストを空ける処理）で
// 使うモデルを決める「リゾルバー」を作る。モデル選択はセッションの ModelProvider（selector）に任せ、
// その結果を圧縮パイプライン（compression-v2）が使う CompressionRequestModel 形式に変換する。
// 呼び出し元: packages/harness/core/src/event-bus/llm/request-preparation.ts
// （通常の自動圧縮と、コンテキスト超過エラー後のリアクティブ圧縮の 2 か所）。
import type { CompactModelSource } from '../compression-v2/types.js';
import type { ModelSelection } from '../provider/model/modelSelection.js';
import type { ModelPolicyLabels } from './model-policy.js';
import type { ReasoningEffortLevel } from '../config/model-values.js';
import type { LlmGenerationConfig } from '../config/generation-config.js';
import type { NonNullableUsage } from '../protocol/schemas/common.js';
import type { Config } from '../config/config.js';
import type { CompactModelSelectContext } from '../provider/model/modelSelectContext.js';
import type { ModelPolicySelectContext } from './model-policy.js';
import type { ModelConfig } from '../provider/model/model.js';
import { createModelRequestGuard } from '../provider/session-model.js';
import { raceWithAbortSignal } from '../utils/abort-race.js';
import { generationFromModelConfig } from '../config/generation-config.js';
import { runLogger } from '../utils/runLogger.js';

/** Session-policy result adapted to the Provider-only compression pipeline. （セッションのポリシーで選んだ結果を、Provider 経由のみで動く圧縮パイプライン向けに変換したもの） */
export interface CompressionRequestModel {
  modelResolution: ModelSelection;
  policyLabels?: ModelPolicyLabels;
  model: string;
  /** Selection source, when resolution supplied one. （選択結果が出どころを返した場合の、選択元の種類） */
  source?: CompactModelSource;
  reasoningEffort?: ReasoningEffortLevel;
  generation?: LlmGenerationConfig;
  contextWindow?: number;
}

/**
 * 缓存压缩父准备与最终选模的 Promise，将 Provider 结果适配给压缩管线。
 * 选模顺序、SDK 恢复与本地降级均由会话 selector 处理。
 *
 * 日本語
 * 圧縮用の「親モデルの準備」と「最終的なモデル選択」の Promise をキャッシュし、Provider の結果を
 * 圧縮パイプライン向けに変換する。選択の優先順位、SDK による復旧、ローカルでのフォールバック（降格）は
 * すべてセッションの selector が担当する。
 *
 * 【補足】戻り値は「呼ぶと Promise を返す関数」に prepareParent メソッドを生やしたもの
 * （Object.assign で関数オブジェクトにプロパティを追加。Java にはない JS 特有の書き方）。
 * - resolver() … 圧縮に使う最終モデルを選ぶ（何度呼んでも select() は 1 回だけ）。
 * - resolver.prepareParent() … 先に「親モデル」を確定させる（こちらも 1 回だけ）。
 * `pending ??= select()` は「pending が未設定のときだけ代入」する演算子で、簡易なメモ化（遅延初期化）になる。
 * options.parent は 2 形態を受け付ける:
 *   (a) 既に解決済みの CompressionRequestModel（modelResolution を持つ）→ parent
 *   (b) 生のモデル名＋設定 → rawParent（selector に parentOverride として渡す）
 */
export function createCompactRequestResolver(options: {
  config?: Config;
  parent?:
    | CompressionRequestModel
    | {
        model: string;
        config: ModelConfig;
        source?: CompressionRequestModel['source'];
      };
  signal: AbortSignal;
  sessionId: string;
  turnIndex: number;
  logLabel: string;
  isSubagent?: boolean;
  agentId?: string;
  agentType?: string;
  cumulativeUsage?: NonNullableUsage;
}): (() => Promise<CompressionRequestModel>) & {
  /** 先准备合法父模型；仅前置 404 才提前恢复，正常 compact 策略仍由管线延后调用。 （まず有効な親モデルを準備する。事前の 404（モデルが存在しない）時だけ前倒しで復旧し、通常の compact ポリシーはパイプラインが後で呼ぶ） */
  prepareParent: () => Promise<CompressionRequestModel>;
} {
  const rawParent =
    options.parent && !('modelResolution' in options.parent)
      ? options.parent
      : undefined;
  let parent =
    options.parent && 'modelResolution' in options.parent
      ? options.parent
      : undefined;
  const parentSource = options.parent ? options.parent.source : 'current';
  let guard: (() => void) | undefined;
  let requestWorkdirs: readonly string[] | undefined;
  const getWorkdirs = () =>
    (requestWorkdirs ??= options
      .config!.getWorkspaceContext()
      .getDirectories());
  // 【補足】assertCurrent: セッションに ModelProvider があることと、リクエストがまだ有効
  // （中断されていない・モデル設定が途中で変わっていない）ことを確認するガード。
  // 非同期の待ちから戻るたびに呼び、古くなったリクエストのまま処理が進むのを防ぐ。
  const assertCurrent = () => {
    if (!options.config?.hasModelProviderManager()) {
      throw new Error('A session ModelProvider is required for compaction.');
    }
    guard ??= createModelRequestGuard(options.config, options.signal);
    guard();
  };
  // 【補足】wait: Promise と中断シグナル（AbortSignal）を競争させ、中断されたら即座に抜ける。
  // `<T>` はジェネリクス（Java の <T> と同じ考え方）。
  const wait = async <T>(promise: Promise<T>): Promise<T> => {
    const result = await raceWithAbortSignal(promise, options.signal);
    assertCurrent();
    return result;
  };
  const select = async (
    prepareParent?: true,
  ): Promise<CompressionRequestModel> => {
    assertCurrent();
    const workdirs = getWorkdirs();
    const input: CompactModelSelectContext & ModelPolicySelectContext = {
      purpose: 'compact',
      policyPurpose: 'compact',
      parentSelection: parent?.modelResolution,
      ...(rawParent
        ? { parentOverride: { key: rawParent.model, config: rawParent.config } }
        : {}),
      ...(prepareParent ? { prepareParent } : {}),
      overrideSelection:
        parentSource === 'explicit'
          ? parent
            ? { model: parent.modelResolution.model, config: {} }
            : { key: rawParent!.model, config: {} }
          : undefined,
      ...(workdirs.length > 0 ? { workdirs } : {}),
      signal: options.signal,
      request: {
        sessionId: options.sessionId,
        turnIndex: options.turnIndex,
        agentId: options.agentId,
        agentType: options.agentType,
        cumulativeUsage: options.cumulativeUsage,
      },
    };
    // 【補足】selector の結果:
    // - fallbackToParent … 親モデルをそのまま使うべき → 解決済み parent を返す。
    // - preparedParentOnly … 親の準備だけを行った → parent を更新し、最終選択は後で行う。
    // - policy.overridden … SDK のポリシーで上書きされた → source を 'sdk-policy' とする。
    const selected = await wait(
      options.config!.getModelProviderManager().select(input),
    );
    if (selected.fallbackToParent && parent) return parent;
    const resolution: ModelSelection = {
      model: selected.model,
      config: selected.config,
    };
    const request: CompressionRequestModel = {
      modelResolution: resolution,
      model: resolution.model.key,
      source: selected.policy?.overridden
        ? 'sdk-policy'
        : selected.preparedParentOnly || selected.fallbackToParent
          ? parentSource
          : (parentSource ?? 'fixed'),
      reasoningEffort: resolution.config.reasoning?.effort,
      generation: generationFromModelConfig(resolution.config),
      contextWindow: resolution.config.context?.contextWindow,
      policyLabels: selected.policy?.labels ?? parent?.policyLabels,
    };
    if (selected.preparedParentOnly) {
      parent = request;
    } else {
      // 父准备的 404 恢复已经完成最终选模，管线后续直接复用。
      // （親準備中の 404 復旧で最終的なモデル選択まで済んだので、パイプラインは以降それをそのまま再利用する）
      if (prepareParent) pending = Promise.resolve(request);
      runLogger.debug(
        `[CompactModel] ${options.logLabel} returned model="${request.model}"`,
      );
    }
    return request;
  };
  let pending: Promise<CompressionRequestModel> | undefined;
  const resolve = () => (pending ??= select());
  let pendingParent: Promise<CompressionRequestModel> | undefined;
  return Object.assign(resolve, {
    prepareParent: () =>
      (pendingParent ??= (async () => {
        assertCurrent();
        return parent ?? select(true);
      })()),
  });
}
