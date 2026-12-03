/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: カスタムプロバイダー向けの推論 API を、対応するプロトコルごとに束ねるインターフェース。
// - chatCompletions: OpenAI 互換の Chat Completions
// - responses: OpenAI Responses API
// - messages: Anthropic Messages API
// - gemini: Google Gemini（任意。`?` 付きなので実装が無い場合がある）
// 利用側（provider/impl/customModelInference.ts 等）は、設定されたプロトコルに応じてどれか 1 つの stream() を呼ぶ【推測】。
// 末尾の `export *` で各プロトコルの型もまとめて再エクスポートしている。
import type { CustomInferenceChatCompletionsApi } from './chat-completions/chatCompletions.js';
import type { CustomInferenceMessagesApi } from './messages/messages.js';
import type { CustomInferenceGeminiApi } from './gemini/gemini.js';
import type { CustomInferenceResponsesApi } from './responses/responses.js';

/** Streaming inference APIs for supported public model protocols. （サポートする公開モデルプロトコル向けのストリーミング推論 API 群） */
export interface CustomInferenceApi {
  readonly chatCompletions: CustomInferenceChatCompletionsApi;
  readonly responses: CustomInferenceResponsesApi;
  readonly messages: CustomInferenceMessagesApi;
  readonly gemini?: CustomInferenceGeminiApi;
}

export type { CustomInferenceStreamOptions } from './customInferenceStreamOptions.js';
export * from './chat-completions/chatCompletions.js';
export * from './messages/messages.js';
export * from './responses/responses.js';
export * from './gemini/gemini.js';
