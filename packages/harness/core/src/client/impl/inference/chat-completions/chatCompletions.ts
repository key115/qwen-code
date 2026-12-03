/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenAI 互換 Chat Completions API（POST {baseUrl}/chat/completions）の
// ストリーミング呼び出し実装。リクエスト本文は OpenAI SDK の型をそのまま JSON 化し、
// 実際の送信・SSE 解析は ../inferenceSse.ts の streamInferenceSse() に委ねる。
// 呼び出し元: packages/harness/core/src/provider/transport/impl/chatCompletionsTransport.ts
// （client.api.inference.chatCompletions.stream(...)）。
import type {
  ChatCompletionChunk,
  ChatCompletionCreateParamsStreaming,
} from 'openai/resources/chat/completions';
import type { Pipeline } from '../../../pipeline/pipeline.js';
import type { CustomInferenceChatCompletionsApi } from '../../../api/inference/chat-completions/chatCompletions.js';
import type { CustomInferenceStreamOptions } from '../../../api/inference/customInferenceStreamOptions.js';
import { streamInferenceSse } from '../inferenceSse.js';

export class CustomInferenceChatCompletionsApiImpl
  implements CustomInferenceChatCompletionsApi
{
  // 【補足】コンストラクター引数に `protected readonly` を付けると、同名フィールドの宣言と代入を同時に行う
  // （TypeScript の parameter property。Java でフィールド宣言 + this.pipeline = pipeline を書くのに相当）。
  constructor(protected readonly pipeline: Pipeline) {}

  // 【補足】戻り値 AsyncIterable は `for await (const chunk of api.stream(...))` で 1 チャンクずつ受け取れる非同期列。
  // options.signal（AbortSignal）で呼び出し側から中断できる。path は相対パスで、EndpointValve が baseUrl を補う。

  stream(
    input: ChatCompletionCreateParamsStreaming,
    options: CustomInferenceStreamOptions = {},
  ): AsyncIterable<ChatCompletionChunk> {
    return streamInferenceSse<ChatCompletionChunk>(this.pipeline, {
      operation: 'inference.chatCompletions.stream',
      path: '/chat/completions',
      body: input,
      signal: options.signal,
    });
  }
}
