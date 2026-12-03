/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder ゲートウェイへの推論（LLM 呼び出し）API の型と、推論失敗時の例外クラスを定義する。
// 実装は impl/inference/inference.ts の QoderInferenceApiImpl。
// 呼び出し元は packages/harness/core/src/provider/qoder/qoderResponsesTransport.ts（client.api.inference.stream()）。
// リクエスト本体は OpenAI Responses API 形式（ResponseCreateParamsStreaming）で、応答はストリーミングイベント列として返る。

import type {
  ResponseCreateParamsStreaming,
  ResponseStreamEvent,
} from 'openai/resources/responses/responses';

import {
  ClientError,
  type ClientErrorOptions,
} from '../../../../../client/clientError.js';
import type { CustomInferenceApi } from '../../../../../client/api/inference/inference.js';

/** Per-request billing identity; unrelated to the authenticated account. （リクエスト単位の課金・計上用の識別情報。ログイン中のアカウントとは無関係。） */
// 【補足】フィールド名が snake_case なのは、サーバーへ送る metadata のキー名をそのまま使っているため（impl/inference/request.ts 参照）。
export interface QoderInferenceBusiness {
  readonly id: string;
  readonly type: string;
  /** Existing runtime task label, forwarded as metadata.sub_task. （既存のランタイムタスクのラベル。metadata.sub_task として転送される。） */
  readonly sub_task?: string;
  /** User-selected model at turn creation; forwarded for usage attribution. （ターン作成時にユーザーが選んだモデル。利用量の計上のために転送される。） */
  readonly model_key?: string;
}

// 【補足】1 回の推論呼び出しの入力。body 以外はすべてヘッダーや metadata として付与される「帰属（attribution）」情報。
// sessionId / requestSetId / requestId の関係:
//   sessionId     … ホストのセッション全体で同じ値（X-Session-Id ヘッダー）
//   requestSetId  … ユーザーの 1 ターンで同じ値。ツール呼び出し後の継続リクエストも同じ値を使う（X-Request-Set-Id）
//   requestId     … 論理的なモデル呼び出し単位のローカル相関 ID（再試行ごとの物理 HTTP ID は attributionValve.ts が別途発行）
export interface QoderInferenceRequest {
  /** Responses request body, already converted from the host's model input. （Responses API のリクエスト本体。ホスト側のモデル入力から変換済み。） */
  readonly body: ResponseCreateParamsStreaming;
  /** Logical model call ID for local correlation, not the physical HTTP ID. （ローカルでの相関用の論理的なモデル呼び出し ID。物理的な HTTP リクエスト ID ではない。） */
  readonly requestId?: string;
  readonly business?: QoderInferenceBusiness;
  /** Optional runtime task-routing label; no implicit default. （任意のタスク振り分け用ラベル。暗黙のデフォルト値はない。） */
  readonly taskId?: string;
  /** Selected input context tier, used for attribution only. （選択された入力コンテキスト長の段階。計上目的でのみ使う。） */
  readonly contextLength?: number;
  /** Stable per host session; falls back to a generated value for this call. （ホストのセッションごとに固定。未指定ならこの呼び出し用に生成した値を使う。） */
  readonly sessionId?: string;
  /** Existing source session for derived execution; never substitutes sessionId. （派生実行（サブエージェント等）の元になったセッション。sessionId の代わりには決して使わない。） */
  readonly sourceSessionId?: string;
  /** Stable per user turn; tool continuations must reuse the same value. （ユーザーの 1 ターンごとに固定。ツール実行後の継続リクエストも同じ値を再利用しなければならない。） */
  readonly requestSetId?: string;
}

// 【補足】stream() の第 2 引数。signal で中断でき、sessionId / requestSetId はリクエスト側の値より優先して使われる（impl/inference/inference.ts の stream() で解決）。
export interface QoderInferenceStreamOptions {
  readonly signal?: AbortSignal;
  readonly sessionId?: string;
  readonly requestSetId?: string;
}

export interface QoderInferenceErrorOptions
  extends Pick<ClientErrorOptions, 'requestId' | 'responseBody'> {
  readonly status?: number;
  readonly traceId?: string;
}

// 【補足】推論ゲートウェイがエラー（HTTP 4xx/5xx やストリーム中のエラー）を返したときに投げる例外。
// 共通の ClientError を継承し、operation を 'inference.responses.stream' に固定する。
// status（HTTP ステータス）と traceId（ゲートウェイのトレース ID。sw-trace-id ヘッダー）は障害調査用。
// `Pick<T, K>` は型 T から K のプロパティだけを取り出したユーティリティ型。
export class QoderInferenceError extends ClientError {
  readonly status?: number;
  readonly traceId?: string;

  constructor(
    message: string,
    options?: QoderInferenceErrorOptions,
  ) {
    super(message, {
      operation: 'inference.responses.stream',
      statusCode: options?.status,
      responseBody: options?.responseBody,
      requestId: options?.requestId,
    });
    this.name = 'QoderInferenceError';
    if (options?.status !== undefined) {
      this.status = options.status;
    }
    if (options?.traceId !== undefined) {
      this.traceId = options.traceId;
    }
  }
}

/**
 * Qoder Responses gateway streaming.
 *
 * Extends the generic inference facade so `QoderClient` structurally satisfies
 * `CustomClient`. The compatibility `responses.stream` accepts a prebuilt body;
 * the Qoder provider uses `stream` for explicit per-request attribution.
 *
 * 日本語
 * Qoder の Responses ゲートウェイへのストリーミング呼び出し。
 * 汎用の推論ファサード（CustomInferenceApi）を拡張しているので、`QoderClient` は構造的に
 * `CustomClient` を満たす。互換用の `responses.stream` は組み立て済みの本体を受け取り、
 * Qoder プロバイダーはリクエストごとの帰属情報を明示できる `stream` を使う。
 * 【補足】TypeScript は構造的型付け（structural typing）なので、`implements` を書かなくても
 * 必要なメンバーを持っていれば型が一致する。Java の名前ベースの型付けとの違いに注意。
 * 戻り値の AsyncIterable は `for await (const ev of ...)` で 1 イベントずつ受け取れる非同期イテレーター。
 */
export interface QoderInferenceApi extends CustomInferenceApi {
  stream(
    request: QoderInferenceRequest,
    options?: QoderInferenceStreamOptions,
  ): AsyncIterable<ResponseStreamEvent>;
}
