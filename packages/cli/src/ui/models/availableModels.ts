/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AuthType,
  type Config,
  type AvailableModel as CoreAvailableModel,
  QWEN_OAUTH_MODELS,
} from '@qwen-code/qwen-code-core';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: 認証方式（AuthType）ごとに「選択可能なモデル一覧」を CLI 向けの
// AvailableModel 形式で返すヘルパー群。Config がある場合は core のモデルレジストリ
// （Config.getAvailableModelsForAuthType）を使い、無い場合だけ環境変数
// （OPENAI_MODEL / ANTHROPIC_MODEL）や組み込みの Qwen OAuth モデル一覧にフォールバックする。
// 【補足】現時点で packages/cli/src 内の import は ModelDialog.test.tsx（getFilteredQwenModels）のみ
// 確認できた。本番コードの /model 系は Config のメソッドを直接呼んでいる【推測】。

export type AvailableModel = {
  id: string;
  label: string;
  description?: string;
  isVision?: boolean;
};

// 【補足】core の QWEN_OAUTH_MODELS はモジュール読み込み時に 1 回だけ CLI 形式へ変換してキャッシュする。
const CACHED_QWEN_OAUTH_MODELS: AvailableModel[] = QWEN_OAUTH_MODELS.map(
  (model) => ({
    id: model.id,
    label: model.name ?? model.id,
    description: model.description,
    isVision: model.capabilities?.vision ?? false,
  }),
);

function getQwenOAuthModels(): readonly AvailableModel[] {
  return CACHED_QWEN_OAUTH_MODELS;
}

/**
 * Get available Qwen models
 * coder-model now has vision capabilities by default.
 *
 * 日本語
 * 利用可能な Qwen モデルを取得する。
 * coder-model は既定で画像認識（vision）機能を持つようになった。
 * 【補足】名前に「Filtered」とあるが現在は絞り込みをしておらず、キャッシュのコピーを返すだけ
 * （以前は vision 非対応モデルを除外していた名残と【推測】）。
 */
export function getFilteredQwenModels(): AvailableModel[] {
  return [...getQwenOAuthModels()];
}

/**
 * Currently we use the single model of `OPENAI_MODEL` in the env.
 * In the future, after settings.json is updated, we will allow users to configure this themselves.
 *
 * 日本語
 * 現状は環境変数 `OPENAI_MODEL` に指定された単一モデルを使う。
 * 将来 settings.json が更新されたら、ユーザー自身で設定できるようにする予定。
 * 【補足】description を getter にしているのは、t()（i18n 翻訳）を参照時点の言語設定で評価するため。
 */
export function getOpenAIAvailableModelFromEnv(): AvailableModel | null {
  const id = process.env['OPENAI_MODEL']?.trim();
  return id
    ? {
        id,
        label: id,
        get description() {
          return t('Configured via OPENAI_MODEL environment variable');
        },
      }
    : null;
}

export function getAnthropicAvailableModelFromEnv(): AvailableModel | null {
  const id = process.env['ANTHROPIC_MODEL']?.trim();
  return id
    ? {
        id,
        label: id,
        get description() {
          return t('Configured via ANTHROPIC_MODEL environment variable');
        },
      }
    : null;
}

/**
 * Convert core AvailableModel to CLI AvailableModel format
 *
 * 日本語
 * core の AvailableModel を CLI の AvailableModel 形式に変換する。
 * 【補足】isVision は明示フラグ → capabilities.vision → false の順で決める（?? は null/undefined のときだけ右辺を使う）。
 */
function convertCoreModelToCliModel(
  coreModel: CoreAvailableModel,
): AvailableModel {
  return {
    id: coreModel.id,
    label: coreModel.label,
    description: coreModel.description,
    isVision: coreModel.isVision ?? coreModel.capabilities?.vision ?? false,
  };
}

/**
 * Get available models for the given authType.
 *
 * If a Config object is provided, uses config.getAvailableModelsForAuthType().
 * Falls back to environment variables only when no config is provided.
 *
 * 日本語
 * 指定した authType で利用可能なモデルを取得する。
 *
 * Config オブジェクトが渡されれば config.getAvailableModelsForAuthType() を使う。
 * Config が渡されない場合に限り、環境変数にフォールバックする。
 */
export function getAvailableModelsForAuthType(
  authType: AuthType,
  config?: Config,
): AvailableModel[] {
  // Use config's model registry when available
  // Config があればそのモデルレジストリを使う
  // 【補足】imageOnly（画像生成専用など）のモデルはチャット用の選択肢から除外する。
  if (config) {
    try {
      const models = config
        .getAvailableModelsForAuthType(authType)
        .filter((model) => !model.imageOnly);
      if (models.length > 0) {
        return models.map(convertCoreModelToCliModel);
      }
    } catch {
      // If config throws (e.g., not initialized), return empty array
      // Config が例外を投げた場合（例: 未初期化）は空配列を返す
    }
    // When a Config object is provided, we intentionally do NOT fall back to env-based
    // "raw" models. These may reflect the currently effective config but should not be
    // presented as selectable options in /model.
    // Config が渡された場合は、意図的に環境変数ベースの「生の」モデルへフォールバックしない。
    // それらは現在有効な設定を反映している可能性はあるが、/model の選択肢として
    // 提示すべきではない。
    return [];
  }

  // Fall back to environment variables for specific auth types (no config provided)
  // （Config が無い場合）特定の認証方式について環境変数にフォールバックする
  switch (authType) {
    case AuthType.QWEN_OAUTH: {
      return [...getQwenOAuthModels()];
    }
    case AuthType.USE_OPENAI:
    case AuthType.USE_OPENAI_RESPONSES: {
      const openAIModel = getOpenAIAvailableModelFromEnv();
      return openAIModel ? [openAIModel] : [];
    }
    case AuthType.USE_ANTHROPIC: {
      const anthropicModel = getAnthropicAvailableModelFromEnv();
      return anthropicModel ? [anthropicModel] : [];
    }
    default:
      return [];
  }
}
