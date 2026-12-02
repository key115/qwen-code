/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Moonshot の Kimi K3 系モデルに対する「組み込みの推論（reasoning/thinking）能力定義」を返す。
// ユーザーが設定で reasoning 能力を宣言していないとき、reasoning-overrides.ts の
// validateReasoningCapabilities() が DeepSeek → Gemini → Kimi の順でこの種の関数を試し、既定値を決める。
// また openaiContentGenerator/pipeline.ts でもリクエスト組み立て時に参照される。

import { AuthType } from '../utils/auth-type.js';
import type { ContentGeneratorConfig } from './contentGenerator.js';
import { isOpenRouterHostname } from './openaiContentGenerator/provider/openrouter.js';
import type { ResolvedReasoning } from './reasoning-overrides.js';
import { normalize } from './tokenLimits.js';

// 【補足】Kimi K3 とみなすモデル名のパターン。例: `k3`, `kimi-k3`, `k3-256k`, `k3.1`, `kimi-k3-1.5-pro`,
// `k3.1-pro-highspeed` などにマッチする（normalize() でプレフィックス等を正規化した後の名前に適用）。
const KIMI_K3_REASONING =
  /^(?:kimi-)?k3(?:$|-256k$|[.-]\d+(?:\.\d+)?(?:-pro(?:-(?:highspeed|high-speed))?)?$)/;

// 【補足】OpenAI 互換 API（AuthType.USE_OPENAI）経由の Kimi K3 にだけ推論能力を返し、それ以外は undefined。
// 引数の `Partial<T>` は「T の全プロパティを省略可能にした型」を作るユーティリティ型。
export function getBuiltinKimiK3Reasoning(
  config: Partial<ContentGeneratorConfig>,
): ResolvedReasoning | undefined {
  const model = normalize(config.model ?? '');
  if (config.authType !== AuthType.USE_OPENAI || !KIMI_K3_REASONING.test(model))
    return undefined;
  // 【補足】OpenRouter 経由なら `reasoning` オブジェクト形式（openai-reasoning）、直接接続なら
  // `reasoning_effort` パラメータ形式（openai-effort）でリクエストする。thinking は常時有効で無効化不可
  // （canDisable: false）、強度は low/high/max の 3 段階、既定は max。
  return {
    profile: isOpenRouterHostname(config)
      ? 'openai-reasoning'
      : 'openai-effort',
    thinking: true,
    efforts: ['low', 'high', 'max'],
    defaultEffort: 'max',
    canDisable: false,
    disableField: 'reasoning_effort',
  };
}
