/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Anthropic Messages API（POST {baseUrl}/v1/messages）のストリーミング呼び出し実装。
// 他プロトコルとの違いは、必須ヘッダー `anthropic-version` を付与する点のみ。
// 送信・SSE 解析は ../inferenceSse.ts の streamInferenceSse() に委ねる。
// 呼び出し元: packages/harness/core/src/provider/transport/impl/messagesTransport.ts。
import type {
  MessageCreateParamsStreaming,
  RawMessageStreamEvent,
} from '@anthropic-ai/sdk/resources/messages/messages';
import type { Pipeline } from '../../../pipeline/pipeline.js';
import type { CustomInferenceMessagesApi } from '../../../api/inference/messages/messages.js';
import type { CustomInferenceStreamOptions } from '../../../api/inference/customInferenceStreamOptions.js';
import { streamInferenceSse } from '../inferenceSse.js';

/** Messages 协议版本标头，与旧链路默认值一致。 （Messages プロトコルのバージョンヘッダー値。旧経路のデフォルト値と同じ。） */
const ANTHROPIC_VERSION = '2023-06-01';

export class CustomInferenceMessagesApiImpl
  implements CustomInferenceMessagesApi
{
  constructor(protected readonly pipeline: Pipeline) {}

  // 【補足】RawMessageStreamEvent（message_start / content_block_delta / message_stop 等）を 1 件ずつ返す。
  // 呼び出し側の headers は call.headers として最後に展開されるため、ここで付けた anthropic-version が
  // inferenceSse.ts の既定ヘッダー（Content-Type 等）に追加される。

  stream(
    input: MessageCreateParamsStreaming,
    options: CustomInferenceStreamOptions = {},
  ): AsyncIterable<RawMessageStreamEvent> {
    return streamInferenceSse<RawMessageStreamEvent>(this.pipeline, {
      operation: 'inference.messages.stream',
      path: '/v1/messages',
      body: input,
      headers: { 'anthropic-version': ANTHROPIC_VERSION },
      signal: options.signal,
    });
  }
}
