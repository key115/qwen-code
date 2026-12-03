/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: カスタムプロバイダー向け推論 API のうち 1 プロトコル分のインターフェース。
// 入出力には openai SDK の Chat Completions（/v1/chat/completions）の型をそのまま使い（SDK 本体ではなく型だけを import）、末尾で利用側のために型を再エクスポートする。
// stream() は AsyncIterable（`for await (const ev of api.stream(...))` で順に受け取れる非同期の列）として
// ChatCompletionChunk を 1 つずつ返す。実装は client/impl/inference/ 配下、集約は ../inference.ts の CustomInferenceApi。
import type {
  ChatCompletionChunk,
  ChatCompletionCreateParamsStreaming,
} from 'openai/resources/chat/completions';
import type { CustomInferenceStreamOptions } from '../customInferenceStreamOptions.js';

/** OpenAI Chat Completions streaming API. （OpenAI Chat Completions のストリーミング API） */
export interface CustomInferenceChatCompletionsApi {
  stream(
    input: ChatCompletionCreateParamsStreaming,
    options?: CustomInferenceStreamOptions,
  ): AsyncIterable<ChatCompletionChunk>;
}

export type {
  ChatCompletionChunk,
  ChatCompletionCreateParamsStreaming,
} from 'openai/resources/chat/completions';
