/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type OpenAI from 'openai';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import { DefaultOpenAICompatibleProvider } from './default.js';
import { stripReasoningContent } from './utils.js';

// 【補足】このファイルの役割: Mistral の OpenAI 互換 API 向けプロバイダー。
// 送信リクエストから `reasoning_content` を取り除く。../index.ts の determineProvider() で
// isMistralProvider() が true のときに選ばれる（Cerebras/Fireworks より先に判定される）。

const MISTRAL_API_HOST = 'api.mistral.ai';
// 【補足】モデル名にこれらの文字列が含まれれば Mistral 系とみなす（ホスト名判定のフォールバック）。
// `as const` は配列を読み取り専用のリテラル型タプルにする（各要素の型が string ではなく 'mistral' 等になる）。
const MISTRAL_MODEL_MARKERS = [
  'mistral',
  'mixtral',
  'codestral',
  'ministral',
  'pixtral',
  'magistral',
  'devstral',
] as const;

function isMistralHostname(config: ContentGeneratorConfig): boolean {
  const baseUrl = config.baseUrl ?? '';
  if (!baseUrl) return false;

  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase();
    return (
      hostname === MISTRAL_API_HOST || hostname.endsWith(`.${MISTRAL_API_HOST}`)
    );
  } catch {
    return false;
  }
}

// 【補足】ホスト名が api.mistral.ai 系なら true。そうでなくてもモデル名に Mistral 系の
// マーカーが含まれれば true（例: OpenRouter や自前ゲートウェイ経由の mistral-large）。
export function isMistralProvider(config: ContentGeneratorConfig): boolean {
  if (isMistralHostname(config)) return true;

  const model = config.model?.toLowerCase() ?? '';
  return MISTRAL_MODEL_MARKERS.some((marker) => model.includes(marker));
}

/**
 * Mistral's OpenAI-compatible endpoint rejects non-standard
 * `messages[].reasoning_content` fields. Keep shared conversation history
 * intact and remove the field only at the outbound request boundary.
 *
 * 日本語
 * Mistral の OpenAI 互換エンドポイントは非標準の `messages[].reasoning_content` フィールドを拒否する。
 * 共有の会話履歴はそのまま保ち、送信リクエストの境界でだけこのフィールドを除去する。
 */
export class MistralOpenAICompatibleProvider extends DefaultOpenAICompatibleProvider {
  static isMistralProvider = isMistralProvider;

  // 【補足】例外ケース: 公式 Mistral ホストではなく（＝モデル名判定でここに来た）、かつモデルの
  // 推論能力プロファイルが 'deepseek-openai'（reasoning_content の再送を要求する DeepSeek 形式）
  // の場合は、reasoning_content を残したまま返す。ゲートウェイ側がそれを必要とする可能性があるため【推測】。

  override buildRequest(
    request: OpenAI.Chat.ChatCompletionCreateParams,
    userPromptId: string,
  ): OpenAI.Chat.ChatCompletionCreateParams {
    const baseRequest = super.buildRequest(request, userPromptId);
    if (
      !isMistralHostname(this.contentGeneratorConfig) &&
      this.getReasoningCapabilities(request.model)?.profile ===
        'deepseek-openai'
    )
      return baseRequest;

    return {
      ...baseRequest,
      messages: baseRequest.messages.flatMap(stripReasoningContent),
    };
  }
}
