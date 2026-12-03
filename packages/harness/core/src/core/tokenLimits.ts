/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルのトークン上限（コンテキストウィンドウと最大出力トークン）を
// 求めるユーティリティ。モデル定義に値が無い・不正な場合は既定値にフォールバックする。
// 主な利用箇所: compression-v2/thresholds.ts（自動圧縮をいつ発動するかの閾値計算）、config/config.ts。
// 【補足】トークン（token）は LLM が文章を数える単位（英語でおよそ 4 文字＝1 トークン程度）。
import type { Model } from '../provider/model/model.js';
import { DEFAULT_MAX_OUTPUT_TOKENS } from '../qoder/models/output-tokens.js';
import { isCustomProviderModel } from '../qoder/models/qoder-model-fields.js';

type TokenCount = number;

// 【補足】既定のコンテキストウィンドウ（1,048,576 = 約 100 万トークン）と既定の最大出力トークン数。
export const DEFAULT_TOKEN_LIMIT = 1_048_576;
export const DEFAULT_OUTPUT_TOKEN_LIMIT = DEFAULT_MAX_OUTPUT_TOKENS;

/**
 * Returns the provider-declared context window size for a given model.
 *
 * Resolution order:
 * 1. The session's listed model `limits.maxContextTokens` (the model's actual upstream limit)
 * 2. Fallback → DEFAULT_TOKEN_LIMIT
 *
 * Note: `capabilities.contextWindows` (the user-selectable tier list) is
 * intentionally NOT consulted here. Picking a larger tier is opt-in via the
 * `context_window_selection` feature gate; consult `Config.getEffectiveContextWindow`
 * when you want the user's selection applied.
 *
 * 日本語
 * 指定モデルについて、プロバイダーが宣言しているコンテキストウィンドウのサイズを返す。
 * 解決順:
 * 1. セッションの一覧にあるモデルの `limits.maxContextTokens`（上流モデルの実際の上限）
 * 2. フォールバック → DEFAULT_TOKEN_LIMIT
 * 注: `capabilities.contextWindows`（ユーザーが選べる段階の一覧）は意図的に参照しない。
 * より大きな段階を選ぶのは `context_window_selection` 機能ゲートによるオプトイン。ユーザーの選択を
 * 反映したい場合は `Config.getEffectiveContextWindow` を使うこと。
 */
export function tokenLimit(model: Model | undefined): TokenCount {
  const limit = model?.limits.maxContextTokens;
  return limit !== undefined && Number.isFinite(limit) && limit > 0
    ? limit
    : DEFAULT_TOKEN_LIMIT;
}

// 【補足】モデルが宣言する出力トークン数を返す。limits.maxOutputTokens が無く、かつカスタム
// プロバイダーのモデルなら defaultModelConfig.context.maxOutputTokens を代わりに使う。どちらも無ければ undefined。
/** Custom provider models declare output tokens as a default config, not a limit. （カスタムプロバイダーのモデルは、出力トークン数を「上限」ではなく既定の設定値として宣言している） */
export function declaredOutputTokens(model: Model): TokenCount | undefined {
  return (
    model.limits.maxOutputTokens ??
    (isCustomProviderModel(model)
      ? model.defaultModelConfig?.context?.maxOutputTokens
      : undefined)
  );
}

// 【補足】最大出力トークン数。宣言値が有効な正の数でなければ DEFAULT_OUTPUT_TOKEN_LIMIT を返す。
export function outputTokenLimit(model: Model | undefined): TokenCount {
  const limit = model ? declaredOutputTokens(model) : undefined;
  return limit !== undefined && Number.isFinite(limit) && limit > 0
    ? limit
    : DEFAULT_OUTPUT_TOKEN_LIMIT;
}
