/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Anthropic Messages 形式（/v1/messages）の API と話す ModelTransport 実装。
// - リクエスト変換は messages-factory/request、応答変換は messages-factory/response に分離されている。
// - config/config.ts で ModelTransportManager に登録され、プロトコル 'anthropic-messages' のモデルで使われる。

import type { ModelStreamRequest } from '../../modelStreamRequest.js';
import type { ModelStreamEvent } from '../../event/modelStreamEvent.js';
import type { ModelTransport } from '../modelTransport.js';
import { ANTHROPIC_MESSAGES, type ModelProtocol } from '../modelProtocol.js';
import type { CustomClient } from '../../../client/customClient.js';
import { buildMessagesStreamReq } from './messages-factory/request/messagesStreamReqFactory.js';
import { buildMessagesStreamEvents } from './messages-factory/response/messagesStreamRespFactory.js';

/**
 * Anthropic Messages 协议的 ModelTransport：编码 → 调用 Client API → 解码。
 *
 * stream() 内部固定流水线：buildMessagesStreamReq 编码 SDK 请求体，
 * 经 client.api.inference.messages.stream 发起 SSE 调用（网络由
 * CustomClient 持有的 pipeline 执行），逐帧经 buildMessagesStreamEvents
 * 解码为中立事件流。
 *
 * 日本語
 * Anthropic Messages プロトコル用の ModelTransport: エンコード → Client API 呼び出し → デコード。
 *
 * stream() の内部は固定のパイプライン: buildMessagesStreamReq で SDK リクエスト体を組み立て、
 * client.api.inference.messages.stream で SSE 呼び出しを行い（実際のネットワーク処理は
 * CustomClient が持つ pipeline が実行）、受信フレームを 1 つずつ buildMessagesStreamEvents で
 * 中立的なイベント列へデコードする。
 *
 * 【補足】処理の流れ（3 ステップ）:
 *   1. buildMessagesStreamReq(request) … 中立形式の ModelStreamRequest を Anthropic Messages の SDK リクエスト体へ変換（エンコード）。
 *   2. client.api.inference.messages.stream(req, { signal }) … SSE（Server-Sent Events）で HTTP ストリーミング呼び出し。
 *      signal は中断シグナル（AbortSignal）で、ユーザーが Esc 等で中断すると通信も止まる。
 *   3. buildMessagesStreamEvents(frames) … 受信フレームを 1 つずつ中立イベント（ModelStreamEvent）へ変換（デコード）して yield。
 * provider/impl/customModelProvider.ts が ModelTransportManager.resolve() でこのクラスを取得して stream() を呼ぶ。
 */
export class MessagesTransport implements ModelTransport {
  readonly protocol: ModelProtocol = ANTHROPIC_MESSAGES;

  async *stream(
    client: CustomClient,
    request: ModelStreamRequest,
  ): AsyncGenerator<ModelStreamEvent> {
    const req = buildMessagesStreamReq(request);
    const frames = client.api.inference.messages.stream(req, {
      signal: request.control?.signal,
    });
    for await (const event of buildMessagesStreamEvents(frames)) {
      yield event;
    }
  }
}
