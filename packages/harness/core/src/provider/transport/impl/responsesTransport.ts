/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenAI Responses 形式（/v1/responses）の API と話す ModelTransport 実装。
// - リクエスト変換は responses-factory/request、応答変換は responses-factory/response に分離されている。
// - config/config.ts で ModelTransportManager に登録され、プロトコル 'openai-responses' のモデルで使われる。
// - Responses API は Chat Completions の後継で、推論（reasoning）項目などを item 単位で扱う。

import type { ModelStreamRequest } from '../../modelStreamRequest.js';
import type { ModelStreamEvent } from '../../event/modelStreamEvent.js';
import type { ModelTransport } from '../modelTransport.js';
import { OPENAI_RESPONSES, type ModelProtocol } from '../modelProtocol.js';
import type { CustomClient } from '../../../client/customClient.js';
import { buildResponsesStreamReq } from './responses-factory/request/responsesStreamReqFactory.js';
import { buildResponsesStreamEvents } from './responses-factory/response/responsesStreamRespFactory.js';

/**
 * OpenAI Responses 协议的 ModelTransport：编码 → 调用 Client API → 解码。
 *
 * stream() 内部固定流水线：buildResponsesStreamReq 编码 SDK 请求体，
 * 经 client.api.inference.responses.stream 发起 SSE 调用（网络由
 * CustomClient 持有的 pipeline 执行），逐帧经 buildResponsesStreamEvents
 * 解码为中立事件流。
 *
 * 日本語
 * OpenAI Responses プロトコル用の ModelTransport: エンコード → Client API 呼び出し → デコード。
 *
 * stream() の内部は固定のパイプライン: buildResponsesStreamReq で SDK リクエスト体を組み立て、
 * client.api.inference.responses.stream で SSE 呼び出しを行い（実際のネットワーク処理は
 * CustomClient が持つ pipeline が実行）、受信フレームを 1 つずつ buildResponsesStreamEvents で
 * 中立的なイベント列へデコードする。
 *
 * 【補足】処理の流れ（3 ステップ）:
 *   1. buildResponsesStreamReq(request) … 中立形式の ModelStreamRequest を Responses の SDK リクエスト体へ変換（エンコード）。
 *   2. client.api.inference.responses.stream(req, { signal }) … SSE（Server-Sent Events）で HTTP ストリーミング呼び出し。
 *      signal は中断シグナル（AbortSignal）で、ユーザーが Esc 等で中断すると通信も止まる。
 *   3. buildResponsesStreamEvents(frames) … 受信フレームを 1 つずつ中立イベント（ModelStreamEvent）へ変換（デコード）して yield。
 * provider/impl/customModelProvider.ts が ModelTransportManager.resolve() でこのクラスを取得して stream() を呼ぶ。
 */
export class ResponsesTransport implements ModelTransport {
  readonly protocol: ModelProtocol = OPENAI_RESPONSES;

  async *stream(
    client: CustomClient,
    request: ModelStreamRequest,
  ): AsyncGenerator<ModelStreamEvent> {
    const req = buildResponsesStreamReq(request);
    const frames = client.api.inference.responses.stream(req, {
      signal: request.control?.signal,
    });
    for await (const event of buildResponsesStreamEvents(frames)) {
      yield event;
    }
  }
}
