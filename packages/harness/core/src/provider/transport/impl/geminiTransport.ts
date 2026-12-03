/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Google Gemini の generateContent（ストリーミング版）API と話す ModelTransport 実装。
// - リクエスト変換は gemini-factory/request、応答変換は gemini-factory/response に分離されている。
// - config/config.ts で ModelTransportManager に登録され、プロトコル 'gemini' のモデルで使われる。

import type { GenerateContentResponse } from '@google/genai';
import type { ModelStreamRequest } from '../../modelStreamRequest.js';
import type { ModelStreamEvent } from '../../event/modelStreamEvent.js';
import type { ModelTransport } from '../modelTransport.js';
import { GOOGLE_GEMINI, type ModelProtocol } from '../modelProtocol.js';
import type { CustomClient } from '../../../client/customClient.js';
import { buildGeminiStreamReq } from './gemini-factory/request/geminiStreamReqFactory.js';
import { buildGeminiStreamEvents } from './gemini-factory/response/geminiStreamRespFactory.js';
import { ModelWireUtils } from '../../utils/modelWireUtils.js';

/** Gemini `generateContent` 协议的 ModelTransport。 （Gemini `generateContent` プロトコル用の ModelTransport。） */
// 【補足】他の 3 Transport との違い:
// - client.api.inference.gemini は省略可能（`gemini?`、client/api/inference/inference.ts）なので、
//   未対応のクライアントなら最初に例外を投げる。
// - Gemini の応答フレームにはモデル ID が含まれないことがあるため、要求側のモデル ID を
//   buildGeminiStreamEvents に渡して完了イベントに埋める。
// - `yield*` は別のジェネレーターが返す値をそのまま全部 yield し直す構文（for await + yield と同等）。
export class GeminiTransport implements ModelTransport {
  readonly protocol: ModelProtocol = GOOGLE_GEMINI;

  async *stream(
    client: CustomClient,
    request: ModelStreamRequest,
  ): AsyncGenerator<ModelStreamEvent> {
    const gemini = client.api.inference.gemini;
    if (!gemini) {
      throw new Error('This client does not support the Gemini protocol.');
    }
    const req = buildGeminiStreamReq(request);
    const frames = gemini.stream(req, {
      signal: request.control?.signal,
    }) as AsyncIterable<GenerateContentResponse>;
    yield* buildGeminiStreamEvents(
      frames,
      ModelWireUtils.modelId(request.resolution.model),
    );
  }
}
