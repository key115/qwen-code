/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Gemini 4 系モデルの「組み込みの推論（thinking）能力定義」を返す。
// reasoning-overrides.ts の validateReasoningCapabilities() が、ユーザー宣言が無いときの既定値として
// getBuiltinGeminiReasoning() を呼ぶ。supportsGeminiXhigh() は
// llm-content-generator/llm-content-generator.ts で xhigh 強度を API に渡せるかの判定に使われる。

import type { ContentGeneratorConfig } from './contentGenerator.js';
import type { ResolvedReasoning } from './reasoning-overrides.js';
import { normalize } from './tokenLimits.js';
import { AuthType } from '../utils/auth-type.js';

// 【補足】xhigh（最上位の思考強度）に対応する Gemini 4 のバリアント名（neon / hydrogen）のパターン。
const GEMINI_4_XHIGH_PATTERN = /^gemini-4-(?:neon|hydrogen)(?:-|$)/;

// 【補足】モデル名が xhigh 対応バリアントかを返す。model が undefined でも `?? ''` で空文字扱いにして安全に判定する。
export function supportsGeminiXhigh(model: string | undefined): boolean {
  return GEMINI_4_XHIGH_PATTERN.test(normalize(model ?? ''));
}

// 【補足】Gemini API / Vertex AI 認証かつ gemini-4 系のときだけ推論能力を返す（それ以外は undefined）。
// 強度は low/medium/high（対応バリアントなら xhigh も）、既定は high。設定で thinkingMandatory が
// true のときは thinking を無効化できない（canDisable: false）ようにする。
// `...(cond ? {...} : {})` は条件付きでプロパティを追加するスプレッド構文のイディオム。
export function getBuiltinGeminiReasoning(
  config: Partial<ContentGeneratorConfig>,
): ResolvedReasoning | undefined {
  if (
    config.authType !== AuthType.USE_GEMINI &&
    config.authType !== AuthType.USE_VERTEX_AI
  ) {
    return undefined;
  }
  const normalized = normalize(config.model ?? '');
  if (!/^gemini-4/.test(normalized)) return undefined;
  return {
    profile: 'gemini',
    thinking: true,
    efforts: GEMINI_4_XHIGH_PATTERN.test(normalized)
      ? ['low', 'medium', 'high', 'xhigh']
      : ['low', 'medium', 'high'],
    defaultEffort: 'high',
    disableField: 'thinking',
    ...(config.thinkingMandatory ? { canDisable: false } : {}),
  };
}
