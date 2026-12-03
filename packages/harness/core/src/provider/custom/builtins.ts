/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CUSTOM_PROVIDER_REASONING_EFFORT_LEVELS,
  type CustomProviderAnthropicConfig,
  type CustomProviderModelRuntime,
  type CustomProviderThinkingCapabilities,
} from './types.js';

// 【補足】このファイルの役割: カスタムプロバイダーの既定値（コンテキストウィンドウ長・最大出力トークン・
// 最初の応答までのタイムアウト・Anthropic 互換設定）と、Alibaba（Qwen）向けの組み込みモデル定義を置く。
// 主な利用元は provider/custom/parser.ts（設定に値が無いときの補完、Alibaba 判定時の組み込みモデル追加）。
// 数値の `128_000` の `_` は桁区切り（Java と同じ）で、値は 128000。

export const DEFAULT_CUSTOM_PROVIDER_CONTEXT_WINDOW = 128_000;
/** Conservative catalog capacity for a model with no declared metadata. （メタデータが宣言されていないモデルに使う、控えめなカタログ上の容量） */
export const DEFAULT_IMPLICIT_CUSTOM_PROVIDER_CONTEXT_WINDOW = 128_000;
/** Alibaba-specific capacity for a model with no declared metadata. （メタデータが宣言されていないモデルに使う、Alibaba 専用の容量） */
export const DEFAULT_IMPLICIT_ALIBABA_CONTEXT_WINDOW = 200_000;
export const DEFAULT_CUSTOM_PROVIDER_MAX_OUTPUT_TOKENS = 32_000;
export const DEFAULT_CUSTOM_PROVIDER_FIRST_PAYLOAD_TIMEOUT_MS = 180_000;
// 【補足】↑ ストリーミング応答で「最初のデータが届くまで」待つ上限（180 秒）。推論モデルは考える時間が長いため長め。

// 【補足】Anthropic Messages API 互換プロバイダーの既定設定。version は anthropic-version ヘッダー、
// betas は anthropic-beta ヘッダーに載せる機能名、cache はプロンプトキャッシュ（mode=auto、TTL 5 分）。

export const DEFAULT_CUSTOM_PROVIDER_ANTHROPIC_CONFIG: CustomProviderAnthropicConfig = {
  version: '2023-06-01',
  betas: [],
  queryParams: {},
  cache: { mode: 'auto', ttl: '5m' },
};

/** Returns an independent copy because model capability arrays are mutable at runtime. （モデルの能力配列は実行時に変更されうるので、呼ぶたびに独立したコピーを返す） */
// 【補足】Alibaba モデルの思考（thinking）能力: 有効モードのみ、思考トークン予算の指定は不要、
// effort（推論の手間）は全レベル対応。定数オブジェクトを共有すると、どこかで配列を書き換えたときに
// 他のモデル定義まで変わってしまうため、関数で毎回新しく作る。
export function createAlibabaThinkingCapabilities(): CustomProviderThinkingCapabilities {
  return {
    modes: ['enabled'],
    requiresBudgetForEnabled: false,
    // Alibaba exposes native effort controls across its OpenAI, Responses,
    // and Anthropic-compatible protocols. The transport owns the wire
    // projection; the model capability remains protocol-neutral.
    // （訳）Alibaba は OpenAI 互換・Responses・Anthropic 互換のどのプロトコルでも独自の effort 制御を公開している。
    // ワイヤー上の表現への変換（projection）はトランスポートが担当し、モデルの能力定義はプロトコルに依存しないまま保つ。
    supportedEffortLevels: [...CUSTOM_PROVIDER_REASONING_EFFORT_LEVELS],
    requiredBetasForEffort: [],
  };
}

// 【補足】Alibaba プロバイダーに自動で追加される組み込みモデル一覧。parser.ts が Alibaba のエンドポイントと
// 判定したときに使う。maxTokensField は最大出力トークンを送るときの JSON フィールド名
// （OpenAI 互換 API でも max_tokens と max_completion_tokens の 2 流儀があるため明示する）。
export const BUILTIN_ALIBABA_MODELS: readonly CustomProviderModelRuntime[] = [
  {
    modelId: 'qwen3.8-max',
    displayName: 'Qwen 3.8 Max',
    contextWindow: 1_000_000,
    maxOutputTokens: 32_000,
    capabilities: {
      tools: true,
      vision: true,
      cacheControl: true,
      thinking: createAlibabaThinkingCapabilities(),
    },
    maxTokensField: 'max_completion_tokens',
  },
];
