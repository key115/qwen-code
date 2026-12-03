/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: QoderInferenceApi の実装。Qoder ゲートウェイの /api/v1/responses へ
// OpenAI Responses API 形式のリクエストを POST し、SSE（Server-Sent Events）で返るイベントを 1 つずつ
// JSON にデコードして呼び出し元へ流す。
// 呼び出し元: packages/harness/core/src/provider/qoder/qoderResponsesTransport.ts（client.api.inference.stream()）。
// 本文の整形（ゲートウェイが受け付けないフィールドの削除等）は同じディレクトリの request.ts が担当する。

import { randomUUID } from 'node:crypto';

import { runLogger } from '../../../../../utils/runLogger.js';

import type { ResponseStreamEvent } from 'openai/resources/responses/responses';

import { isSseDone } from '../../../../../protocol/provider/payload-parser.js';
import type {
  CustomInferenceChatCompletionsApi,
  CustomInferenceMessagesApi,
  CustomInferenceResponsesApi,
} from '../../../../../client/api/inference/inference.js';
import type {
  QoderInferenceApi,
  QoderInferenceRequest,
  QoderInferenceStreamOptions,
} from '../../api/inference/inference.js';
import { QoderInferenceError } from '../../api/inference/inference.js';
import type { QoderOutboundPipeline } from '../../pipeline/qoderOutboundPipeline.js';
import { QoderRequestBuilder } from '../../request/qoderRequest.js';
import { QODER_AGENT_ID } from '../../../regions.js';
import { prepareQoderResponsesBody } from './request.js';

const RESPONSES_PATH = '/api/v1/responses';

export interface QoderInferenceApiOptions {
  readonly gatewayBaseUrl: string;
  readonly generateId?: () => string;
}

/**
 * Responses gateway adapter. Protocol conversion stays in the caller; this
 * impl only declares the Qoder request and decodes the SSE frames.
 *
 * 日本語
 * Responses ゲートウェイのアダプター。プロトコル変換は呼び出し側に任せ、この実装は
 * Qoder 向けリクエストを宣言することと SSE フレームをデコードすることだけを行う。
 */
export class QoderInferenceApiImpl implements QoderInferenceApi {
  private readonly generateId: () => string;

  /** Only the Responses wire is served; other public protocols are unsupported. （提供するのは Responses 形式のみ。他の公開プロトコルは未対応。） */
  // 【補足】CustomInferenceApi の形を満たすために chatCompletions / messages も用意しているが、呼ぶと即エラーになる。
  // responses.stream は互換用の入口で、帰属情報なし（body と signal だけ）で下の stream() に委譲する。
  readonly chatCompletions: CustomInferenceChatCompletionsApi = {
    stream: () => this.unsupported('chat completions'),
  };
  readonly messages: CustomInferenceMessagesApi = {
    stream: () => this.unsupported('messages'),
  };
  readonly responses: CustomInferenceResponsesApi = {
    stream: (input, options) =>
      this.stream({ body: input }, { signal: options?.signal }),
  };

  constructor(
    private readonly pipeline: QoderOutboundPipeline,
    private readonly options: QoderInferenceApiOptions,
  ) {
    this.generateId = options.generateId ?? randomUUID;
  }

  // 【補足】戻り値型 `never` は「決して正常に戻らない（必ず例外を投げる）」ことを表す。
  private unsupported(protocol: string): never {
    throw new QoderInferenceError(`Qoder does not support ${protocol}.`);
  }

  // 【補足】`async *` は非同期ジェネレーター。`yield` した値が呼び出し側の `for await` に 1 つずつ届く。
  // 処理の流れ:
  // 1. 既に中断済みなら即座に例外（throwIfAborted）。
  // 2. sessionId / requestSetId を決める（options → input → 新規生成の順）。
  // 3. ビルダーでリクエストを組み立て（POST、SSE を受け取るため Accept: text/event-stream、本文は request.ts で整形）。
  // 4. パイプラインで送信。失敗時はユーザー中断なら debug、そうでなければ warn でログを出して投げ直す。
  // 5. HTTP エラーなら toInferenceError() で QoderInferenceError に変換して投げる。
  // 6. 成功なら SSE フレームを読み、`[DONE]` で終了、空データは読み飛ばし、それ以外を JSON として yield する。
  async *stream(
    input: QoderInferenceRequest,
    options: QoderInferenceStreamOptions = {},
  ): AsyncIterable<ResponseStreamEvent> {
    options.signal?.throwIfAborted();
    const sessionId =
      (options.sessionId ?? input.sessionId)?.trim() || this.generateId();
    const requestSetId =
      (options.requestSetId ?? input.requestSetId)?.trim() || this.generateId();

    const builder = QoderRequestBuilder.builder()
      .operation('inference.responses.stream')
      .post()
      .path(RESPONSES_PATH)
      .query({ AgentId: QODER_AGENT_ID })
      .origin(this.options.gatewayBaseUrl)
      .requireLogin()
      .session(sessionId)
      .requestSet(requestSetId)
      .signal(options.signal)
      .header('Accept', 'text/event-stream')
      .json(prepareQoderResponsesBody(input.body, input))
      .stream();
    // 【補足】.stream() はストリーミング応答であることを宣言し、resilienceValve.ts がストリーミング用のタイムアウトを選ぶ手がかりになる。
    if (input.requestId) builder.requestId(input.requestId);
    const request = builder.build();

    let response;
    try {
      response = await this.pipeline.execute(request);
    } catch (error) {
      const cancelled =
        options.signal?.aborted === true ||
        (error instanceof Error && error.name === 'AbortError');
      // 【補足】ユーザーによる中断は異常ではないので警告ログにしない。`bind` はメソッドを this 付きで変数に取り出すため。
      const log = cancelled
        ? runLogger.debug.bind(runLogger)
        : runLogger.warn.bind(runLogger);
      log('[qoder-inference] request failed', {
        sessionId,
        requestSetId,
        logicalRequestId: input.requestId,
        requestId: request.headers['X-Request-Id'] ?? input.requestId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    const raw = response.raw;
    const requestId =
      response.requestId || request.headers['X-Request-Id'] || input.requestId;
    runLogger.debug('[qoder-inference] response headers', {
      sessionId,
      requestSetId,
      logicalRequestId: input.requestId,
      requestId,
      traceId: response.traceId,
      status: raw?.status,
    });
    if (!raw) {
      throw new QoderInferenceError(
        `Qoder inference returned no response body (requestId=${requestId ?? 'unknown'}).`,
        requestId ? { requestId } : undefined,
      );
    }
    if (!raw.ok) {
      throw await toInferenceError(raw, {
        requestId,
        traceId: response.traceId,
        sessionId,
        requestSetId,
      });
    }

    // 【補足】SSE の 1 フレームの data が 1 つの ResponseStreamEvent（例: response.output_text.delta）に対応する。
    // JSON として壊れたフレームが来たら、部分的な応答を黙って返さず例外で打ち切る。
    for await (const frame of response.sse()) {
      if (isSseDone(frame.data)) {
        return;
      }
      if (frame.data === '') {
        continue;
      }
      try {
        yield JSON.parse(frame.data) as ResponseStreamEvent;
      } catch {
        throw new QoderInferenceError(
          'Qoder inference returned an invalid SSE event.',
        );
      }
    }
  }
}

interface InferenceFailureContext {
  readonly requestId?: string;
  readonly traceId?: string;
  readonly sessionId: string;
  readonly requestSetId: string;
}

// 【補足】失敗した HTTP 応答から QoderInferenceError を作る。本文は警告ログには出さず（機微情報を含みうるため【推測】）、
// debug ログに先頭 2,000 文字、エラーメッセージに先頭 300 文字、エラーオブジェクトに最大 64,000 文字を載せる。
async function toInferenceError(
  response: Response,
  context: InferenceFailureContext,
): Promise<QoderInferenceError> {
  const responseBody = await response.text().catch(() => '');
  const bodyText = responseBody.trim();
  const detail = bodyText
    ? `: ${bodyText.slice(0, 300)}`
    : ': response body is empty';
  const trace = context.traceId ? ` traceId=${context.traceId}` : '';
  runLogger.warn('[qoder-inference] inference failed', {
    sessionId: context.sessionId,
    requestSetId: context.requestSetId,
    requestId: context.requestId,
    traceId: context.traceId,
    status: response.status,
    url: response.url,
  });
  runLogger.debug('[qoder-inference] inference failure body', {
    requestId: context.requestId,
    traceId: context.traceId,
    status: response.status,
    url: response.url,
    responseBody: responseBody.slice(0, 2_000),
  });
  return new QoderInferenceError(
    `Qoder inference failed with HTTP ${response.status} (${response.url}) requestId=${context.requestId ?? 'unknown'}${trace}${detail}`,
    {
      status: response.status,
      responseBody: responseBody.slice(0, 64_000),
      ...(context.requestId ? { requestId: context.requestId } : {}),
      ...(context.traceId ? { traceId: context.traceId } : {}),
    },
  );
}
