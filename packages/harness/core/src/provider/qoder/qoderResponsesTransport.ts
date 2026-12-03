/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { QoderClient } from '../../qoder/api/client/qoderClient.js';
import type { ModelStreamEvent } from '../event/modelStreamEvent.js';
import type { ModelTransport } from '../transport/modelTransport.js';
import { OPENAI_RESPONSES } from '../transport/modelProtocol.js';
import { buildResponsesStreamReq } from '../transport/impl/responses-factory/request/responsesStreamReqFactory.js';
import { buildResponsesStreamEvents } from '../transport/impl/responses-factory/response/responsesStreamRespFactory.js';
import type { QoderModelStreamRequest } from './qoderModelStreamRequest.js';

// 【補足】このファイルの役割: Qoder 公式ゲートウェイへ推論リクエストを送る通信層（ModelTransport 実装）。
// リクエスト本文の生成と応答フレームの解釈は OpenAI Responses API 用の共通部品
// （transport/impl/responses-factory/ 配下）を再利用し、送信だけを QoderClient の inference API に任せる。
// 呼び出し元: qoderProvider.ts（createRetryingCustomInference 経由で stream() が呼ばれる）。

/** Responses codecs are shared; the Qoder API handoff stays service-specific. （Responses 形式の変換部品は共通化し、Qoder API への受け渡し部分だけサービス固有にしている） */
export class QoderResponsesTransport implements ModelTransport {
  readonly protocol = OPENAI_RESPONSES;

  // 【補足】`async *` は非同期ジェネレーター。`yield*` で応答フレームから変換したイベントを 1 つずつ呼び出し元へ流す。
  // taskId は omitTaskId なら送らず、それ以外は taskId → policyTaskId の順で使う。contextLength には
  // 選択済み設定のコンテキストウィンドウを渡し、サーバー側の上限として使わせる【推測】。
  async *stream(
    client: QoderClient,
    request: QoderModelStreamRequest,
  ): AsyncGenerator<ModelStreamEvent> {
    const context = request.qoder;
    const frames = client.api.inference.stream(
      {
        body: buildResponsesStreamReq(request),
        sessionId: context?.identity.sessionId,
        sourceSessionId: context?.identity.sourceSessionId,
        requestSetId: context?.identity.requestSetId,
        requestId: context?.identity.requestId,
        taskId: context?.taskRouting?.omitTaskId
          ? undefined
          : (context?.taskRouting?.taskId ??
            context?.taskRouting?.policyTaskId),
        business: context?.business,
        contextLength: request.resolution.config.context?.contextWindow,
      },
      { signal: request.control?.signal },
    );
    yield* buildResponsesStreamEvents(frames);
  }
}
