/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type OpenAI from 'openai';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import { DefaultOpenAICompatibleProvider } from './default.js';
import { stripReasoningContent } from './utils.js';

// 【補足】このファイルの役割: Cerebras の OpenAI 互換 API 向けプロバイダー。
// 送信リクエストから `reasoning_content` フィールドを取り除く（utils.ts の stripReasoningContent）。
// ../index.ts の determineProvider() で isCerebrasProvider() が true のときに選ばれる。

const CEREBRAS_API_HOST = 'api.cerebras.ai';

/**
 * Hostname-only detection: Cerebras serves third-party model names
 * (`qwen-3.8-27b`, `gpt-oss-120b`, `llama-*`), so a model-name fallback
 * would misroute other providers' models.
 *
 * 日本語
 * ホスト名のみで判定する。Cerebras は他社のモデル名（`qwen-3.8-27b`, `gpt-oss-120b`,
 * `llama-*`）で提供しているため、モデル名によるフォールバック判定を入れると
 * 他プロバイダーのモデルを誤って Cerebras 扱いしてしまう。
 */
export function isCerebrasProvider(config: ContentGeneratorConfig): boolean {
  const baseUrl = config.baseUrl ?? '';
  if (!baseUrl) return false;

  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase();
    return (
      hostname === CEREBRAS_API_HOST ||
      hostname.endsWith(`.${CEREBRAS_API_HOST}`)
    );
  } catch {
    return false;
  }
}

/**
 * Cerebras' OpenAI-compatible endpoint rejects the non-standard
 * `messages[].reasoning_content` field on input with HTTP 400
 * (`wrong_api_format`), so every multi-turn request that replays a
 * thinking turn fails (issue #11045). Keep shared conversation history
 * intact and remove the field only at the outbound request boundary,
 * matching the Mistral handling.
 *
 * 日本語
 * Cerebras の OpenAI 互換エンドポイントは、入力側の非標準フィールド
 * `messages[].reasoning_content` を HTTP 400（`wrong_api_format`）で拒否する。
 * そのため、思考（thinking）を含むターンを再送する複数ターンのリクエストがすべて失敗する（issue #11045）。
 * 共有の会話履歴はそのまま保ち、送信リクエストの境界でだけこのフィールドを除去する
 * （Mistral の扱いと同じ）。
 */
export class CerebrasOpenAICompatibleProvider extends DefaultOpenAICompatibleProvider {
  // 【補足】モジュール関数を静的プロパティとしても公開し、`Class.isCerebrasProvider(config)` 形式で呼べるようにしている。
  static isCerebrasProvider = isCerebrasProvider;

  // 【補足】親クラスで共通整形した後、各メッセージに stripReasoningContent を適用する。
  // flatMap を使うのは、思考テキストしか持たないアシスタントメッセージを（空メッセージにせず）
  // 丸ごと除外できるようにするため（stripReasoningContent が [] を返す）。
  // `{ ...baseRequest, messages }` はスプレッド構文による浅いコピー＋上書きで、元オブジェクトは変更しない。

  override buildRequest(
    request: OpenAI.Chat.ChatCompletionCreateParams,
    userPromptId: string,
  ): OpenAI.Chat.ChatCompletionCreateParams {
    const baseRequest = super.buildRequest(request, userPromptId);

    return {
      ...baseRequest,
      messages: baseRequest.messages.flatMap(stripReasoningContent),
    };
  }
}
