/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenAI Chat Completions 形式（/v1/chat/completions）の API と話す ModelTransport 実装。
// - リクエスト変換は chat-completions-factory/request、応答変換は chat-completions-factory/response に分離されている。
// - config/config.ts で ModelTransportManager に登録され、プロトコル 'openai-chat-completions' のモデルで使われる。
// - OpenAI 互換 API（Qwen/DashScope、DeepSeek、ローカル LLM 等）の多くがこの形式。

import type { ModelStreamRequest } from '../../modelStreamRequest.js';
import type { ModelStreamEvent } from '../../event/modelStreamEvent.js';
import type { ModelTransport } from '../modelTransport.js';
import {
  OPENAI_CHAT_COMPLETIONS,
  type ModelProtocol,
} from '../modelProtocol.js';
import type { CustomClient } from '../../../client/customClient.js';
import { buildChatCompletionsStreamReq } from './chat-completions-factory/request/chatCompletionsStreamReqFactory.js';
import { buildChatCompletionsStreamEvents } from './chat-completions-factory/response/chatCompletionsStreamRespFactory.js';

/**
 * OpenAI Chat Completions 协议的 ModelTransport：编码 → 调用 Client API → 解码。
 *
 * stream() 内部固定流水线：buildChatCompletionsStreamReq 编码 SDK 请求体，
 * 经 client.api.inference.chatCompletions.stream 发起 SSE 调用（网络由
 * CustomClient 持有的 pipeline 执行），逐帧经 buildChatCompletionsStreamEvents
 * 解码为中立事件流。
 *
 * 日本語
 * OpenAI Chat Completions プロトコル用の ModelTransport: エンコード → Client API 呼び出し → デコード。
 *
 * stream() の内部は固定のパイプライン: buildChatCompletionsStreamReq で SDK リクエスト体を組み立て、
 * client.api.inference.chatCompletions.stream で SSE 呼び出しを行い（実際のネットワーク処理は
 * CustomClient が持つ pipeline が実行）、受信フレームを 1 つずつ buildChatCompletionsStreamEvents で
 * 中立的なイベント列へデコードする。
 *
 * 【補足】処理の流れ（3 ステップ）:
 *   1. buildChatCompletionsStreamReq(request) … 中立形式の ModelStreamRequest を Chat Completions の SDK リクエスト体へ変換（エンコード）。
 *   2. client.api.inference.chatCompletions.stream(req, { signal }) … SSE（Server-Sent Events）で HTTP ストリーミング呼び出し。
 *      signal は中断シグナル（AbortSignal）で、ユーザーが Esc 等で中断すると通信も止まる。
 *   3. buildChatCompletionsStreamEvents(frames) … 受信フレームを 1 つずつ中立イベント（ModelStreamEvent）へ変換（デコード）して yield。
 * provider/impl/customModelProvider.ts が ModelTransportManager.resolve() でこのクラスを取得して stream() を呼ぶ。
 */
export class ChatCompletionsTransport implements ModelTransport {
  readonly protocol: ModelProtocol = OPENAI_CHAT_COMPLETIONS;

  async *stream(
    client: CustomClient,
    request: ModelStreamRequest,
  ): AsyncGenerator<ModelStreamEvent> {
    const req = buildChatCompletionsStreamReq(request);
    const frames = client.api.inference.chatCompletions.stream(req, {
      signal: request.control?.signal,
    });
    for await (const event of buildChatCompletionsStreamEvents(frames)) {
      yield event;
    }
  }
}
