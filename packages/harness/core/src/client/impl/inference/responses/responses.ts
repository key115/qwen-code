/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenAI Responses API（POST {baseUrl}/responses）のストリーミング呼び出し実装。
// 構造は chat-completions/chatCompletions.ts と同じで、送信・SSE 解析は ../inferenceSse.ts に委ねる。
// 呼び出し元: packages/harness/core/src/provider/transport/impl/responsesTransport.ts。
import type {
  ResponseCreateParamsStreaming,
  ResponseStreamEvent,
} from 'openai/resources/responses/responses';
import type { Pipeline } from '../../../pipeline/pipeline.js';
import type { CustomInferenceResponsesApi } from '../../../api/inference/responses/responses.js';
import type { CustomInferenceStreamOptions } from '../../../api/inference/customInferenceStreamOptions.js';
import { streamInferenceSse } from '../inferenceSse.js';

export class CustomInferenceResponsesApiImpl
  implements CustomInferenceResponsesApi
{
  constructor(protected readonly pipeline: Pipeline) {}

  // 【補足】ResponseStreamEvent（response.output_text.delta 等のイベント）を 1 件ずつ返す非同期列。

  stream(
    input: ResponseCreateParamsStreaming,
    options: CustomInferenceStreamOptions = {},
  ): AsyncIterable<ResponseStreamEvent> {
    return streamInferenceSse<ResponseStreamEvent>(this.pipeline, {
      operation: 'inference.responses.stream',
      path: '/responses',
      body: input,
      signal: options.signal,
    });
  }
}
