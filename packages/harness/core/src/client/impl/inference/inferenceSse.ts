/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 各推論プロトコル実装（chatCompletions / responses / messages / gemini）が共有する
// 「JSON を POST して SSE（Server-Sent Events）ストリームを受け取る」共通処理 streamInferenceSse() を提供する。
// 流れ: CustomRequest を組み立て → 出站パイプライン（Pipeline.execute）で送信 → HTTP ステータス検査 →
// protocol/provider/sse-client.ts の streamSSE() で SSE フレームに分解 → 各フレームを JSON.parse して yield。
// 呼び出し元: impl/inference/*/*.ts の stream() メソッド。client/index.ts からも再エクスポートされる。
import { isSseDone } from '../../../protocol/provider/payload-parser.js';
import { streamSSE } from '../../../protocol/provider/sse-client.js';
import {
  ClientError,
  MALFORMED_RESPONSE_CODE,
  toClientError,
} from '../../clientError.js';
import type { Pipeline } from '../../pipeline/pipeline.js';
import { CustomRequestBuilder } from '../../request/customRequestBuilder.js';
import { getSessionIdFromContext } from '../../../utils/sessionIdContext.js';

/** 错误响应体写入异常消息时的截断长度；完整内容留在 responseBody。 （エラー応答本文を例外メッセージに入れる際の切り詰め長。全文は ClientError.responseBody に保持する。） */
const ERROR_BODY_PREVIEW_CHARS = 2000;

/** 一次流式推理调用：相对路径由端点阀补全为 baseUrl 下的完整 URL。 （1 回のストリーミング推論呼び出しの記述。相対パスは EndpointValve（端点バルブ）が baseUrl 配下の完全な URL に補完する。） */
export interface InferenceSseCall {
  // 【補足】operation はログ・エラーメッセージ用の操作名（例: 'inference.chatCompletions.stream'）。
  readonly operation: string;
  readonly path: string;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

/**
 * 三个开源协议共用的发送流程：JSON 请求体经出站管线发出，非 2xx 抛
 * ClientError，SSE 帧逐个解析为协议事件，遇 [DONE] 结束。发送与读流中的
 * 运行时失败统一收为 ClientError。
 *
 * 日本語
 * 3 つのオープンプロトコルが共用する送信フロー: JSON リクエスト本文を出站パイプラインで送り、
 * 2xx 以外なら ClientError を投げ、SSE フレームを 1 つずつプロトコルイベントへ解析し、
 * [DONE] に出会ったら終了する。送信中・ストリーム読み取り中の実行時エラーはすべて ClientError にまとめる。
 *
 * 【注意: 実装との差異】コメントでは「3 つのプロトコル」とあるが、実際には chatCompletions / responses /
 * messages / gemini の 4 実装から呼ばれている。
 * 【補足】`async function*` は非同期ジェネレーター（async generator）。`yield*` で内側のジェネレーターの値を
 * そのまま中継しつつ、try/catch で内側の送信・読み取り中に発生した例外を toClientError() で正規化する。
 * toClientError() はキャンセル（AbortError / signal.aborted）と既存の ClientError はそのまま通す。
 */
export async function* streamInferenceSse<T>(
  pipeline: Pipeline,
  call: InferenceSseCall,
): AsyncGenerator<T> {
  try {
    yield* streamFrames<T>(pipeline, call);
  } catch (error) {
    throw toClientError(error, {
      operation: call.operation,
      signal: call.signal,
    });
  }
}

// 【補足】実際の送信と SSE 読み取りを行う内部ジェネレーター。T はイベントの型（呼び出し側が指定、実行時検証はしない）。
async function* streamFrames<T>(
  pipeline: Pipeline,
  call: InferenceSseCall,
): AsyncGenerator<T> {
  const { operation, signal } = call;
  // 【補足】送信前に既に中断済みなら即座に AbortError を投げる（無駄なリクエストを避ける）。
  signal?.throwIfAborted();
  // 【補足】AsyncLocalStorage（非同期コンテキスト）からセッション ID を取り出し、あれば session-id ヘッダーに載せる。
  const sessionId = getSessionIdFromContext();
  const request = CustomRequestBuilder.builder()
    .post(call.path)
    .headers({
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      ...(sessionId ? { 'session-id': sessionId } : {}),
      ...call.headers,
    })
    .body(JSON.stringify(call.body))
    .signal(signal)
    .stream()
    .build();
  // 【補足】.stream() でストリーミング応答として宣言すると、ResilienceValve が SSE 用プリセット
  // （再送なし・初回ペイロード待ちタイムアウト）を適用する。execute() の戻り値 CustomResponse から
  // fetch の生 Response（raw）と、結算済みのアイドルタイムアウト（bodyIdleTimeoutMs）を取り出す。
  const { raw, bodyIdleTimeoutMs } = await pipeline.execute(request);
  if (!raw) {
    throw new ClientError(`${operation}: no response`, { operation });
  }
  // 【補足】HTTP エラー（2xx 以外）: 本文を読み取り、先頭だけをメッセージに、全文を responseBody に入れて投げる。
  // statusCode を持つため、RetryValve や EndpointValve はこれを「回線は正常・業務エラー」と判別できる。
  if (!raw.ok) {
    const text = await raw.text().catch(() => '');
    const preview = text.slice(0, ERROR_BODY_PREVIEW_CHARS);
    throw new ClientError(
      `${operation}: HTTP ${raw.status}${preview ? `: ${preview}` : ''}`,
      { operation, statusCode: raw.status, responseBody: text },
    );
  }
  // 首个事件之前的等待归首包预算管，空闲间隔从流开始产出事件后才计。
  // 最初のイベントまでの待ち時間は「初回ペイロード（首包）予算」が管理し、アイドル間隔の計測は
  // ストリームがイベントを出し始めてから開始する。
  // 【補足】isIdleTimeoutActive はクロージャーで receivedEvent を参照するため、下のループで true に
  // なった瞬間から streamSSE() 側のアイドルタイマーが有効になる。
  let receivedEvent = false;
  const frames = streamSSE(raw, signal, {
    idleTimeoutMs: bodyIdleTimeoutMs,
    isIdleTimeoutActive: () => receivedEvent,
  });
  // 【補足】`for await` で SSE フレームを順次処理。data が "[DONE]"（OpenAI 系の終端マーカー）なら正常終了、
  // 空 data（コメント行やハートビート）は読み飛ばす。JSON として壊れたフレームは MALFORMED_RESPONSE_CODE
  // 付きの ClientError として報告する。
  for await (const frame of frames) {
    if (isSseDone(frame.data)) return;
    if (frame.data === '') continue;
    receivedEvent = true;
    let event: T;
    try {
      event = JSON.parse(frame.data) as T;
    } catch (cause) {
      throw new ClientError(`${operation}: invalid SSE event`, {
        code: MALFORMED_RESPONSE_CODE,
        operation,
        statusCode: raw.status,
        cause,
      });
    }
    yield event;
  }
}
