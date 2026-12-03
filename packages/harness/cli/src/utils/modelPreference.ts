/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type Config,
  type LlmGenerationConfig,
  type Model,
  type ModelConfig,
  type ReasoningEffortLevel,
  generationFromModelConfig,
  isContextWindowSelectionEnabled,
  modelConfigFromGeneration,
  runLogger,
} from '@qwen-code/core';

// 【補足】このファイルの役割: モデルごとの「好みの設定」（推論強度 reasoning effort、thinking の有無、
// コンテキストウィンドウ長、temperature などのサンプリング設定、最大出力トークン数）の読み書きを
// まとめた薄いラッパー。実際の保存・検証は core の ModelProviderManager が行う。
// 主な呼び出し元: ui/commands/modelCommand.ts（/model）、ui/components/ModelSelector.tsx、
// ui/session/localTuiSessionAdapter.ts、ui/hooks/useModelViewState.ts、utils/resumeModel.ts。

/**
 * 模型偏好的读写都经 ModelProviderManager；读取使用调用方已解析的 Model，
 * 目录未就绪时视为未配置。写入可先把会话里的模型 key 解析成 Model。
 */
// （上の中国語の訳）モデル設定の読み書きはすべて ModelProviderManager を経由する。読み取りには呼び出し側で
// 解決済みの Model を使い、モデル一覧（カタログ）がまだ準備できていなければ「未設定」とみなす。
// 書き込み時は、セッションが持つモデルキー（文字列）を先に Model へ解決してもよい。
export function getModelPreference(
  config: Config,
  model: Model | undefined,
): ModelConfig | undefined {
  return model
    ? config.getModelProviderManager().getModelConfig(model)
    : undefined;
}

// 【補足】設定済みの推論強度（例: 'low' / 'medium' / 'high'）を返す。未設定なら undefined。
// `?.` は途中が undefined ならそこで undefined を返すオプショナルチェーン（Java の null チェックの連鎖を短く書ける）。
export function getPreferredReasoningEffort(
  config: Config,
  model: Model | undefined,
): ReasoningEffortLevel | undefined {
  return getModelPreference(config, model)?.reasoning?.effort;
}

/** 功能开关关闭时视为未配置。 */
// （訳）機能フラグ（コンテキストウィンドウ選択機能）が無効な場合は「未設定」とみなす。
export function getPreferredContextWindow(
  config: Config,
  model: Model | undefined,
): number | undefined {
  if (!isContextWindowSelectionEnabled()) return undefined;
  return getModelPreference(config, model)?.context?.contextWindow;
}

/** 偏好中的生成参数（effort / thinking / 采样 / maxTokens）。 */
// （訳）設定に保存された生成パラメータ（effort / thinking / サンプリング / maxTokens）を返す。
export function getPreferredGeneration(
  config: Config,
  model: Model | undefined,
): LlmGenerationConfig | undefined {
  return generationFromModelConfig(getModelPreference(config, model) ?? {});
}

/** 整体替换生成参数；缺失字段显式清除，contextWindow 保持不变。 */
// （訳）生成パラメータをまとめて置き換える。渡されなかった項目は明示的に消去し、contextWindow は変更しない。
// 【補足】各フィールドを undefined のまま patch に含めることで、setModelConfig() 側のマージで
// 「消去」として扱わせている。resume 時にセッションのモデル設定を復元する utils/resumeModel.ts から呼ばれる。
export function setPreferredGeneration(
  config: Config,
  generation: LlmGenerationConfig | undefined,
  options: { persist?: boolean; model?: Model | string } = {},
): Promise<boolean> {
  const next = modelConfigFromGeneration(generation);
  return setModelPreference(
    config,
    {
      reasoning: {
        effort: next.reasoning?.effort,
        thinking: next.reasoning?.thinking,
        preserve: next.reasoning?.preserve,
      },
      context: { maxOutputTokens: next.context?.maxOutputTokens },
      sampling: {
        temperature: next.sampling?.temperature,
        topP: next.sampling?.topP,
        topK: next.sampling?.topK,
      },
    },
    options,
  );
}

/**
 * 合并写入偏好；目标模型不在目录中时告警并返回 false。不支持的 effort /
 * contextWindow 由 manager 校验抛错。
 */
// （上の中国語の訳）設定を部分的にマージして書き込む。対象モデルがカタログに無ければ警告を出して false を返す。
// サポートされない effort や contextWindow の値は manager の検証で例外になる。
// 【補足】options.model 未指定なら現在のモデル、文字列ならモデルキーとして解決する。
// options.persist が true なら settings.json にも保存し、false ならセッション中だけ有効【推測】。
export async function setModelPreference(
  config: Config,
  patch: ModelConfig,
  options: { persist?: boolean; model?: Model | string } = {},
): Promise<boolean> {
  const manager = config.getModelProviderManager();
  const target = options.model ?? config.getModel();
  const model =
    typeof target === 'string' ? await manager.getModel(target) : target;
  if (!model) {
    runLogger.warn(
      `[modelPreference] Skipping preference update: model "${String(target)}" was not found.`,
    );
    return false;
  }
  return manager.setModelConfig(model, patch, options.persist);
}
