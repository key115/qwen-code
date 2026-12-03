/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデル（LLM）ストリームの既定タイムアウト値と、タイムアウト時のエラー生成関数。
// どちらのエラーも NETWORK_FAILURE_CODE 付きの ClientError に phase（'first_payload' / 'stream_idle'）を足したもので、
// networkUtils.ts の readNetworkFailurePhase() 等が phase を読んで再試行可否を判断する。
// 利用例: provider/impl/customModelInference.ts（初回ペイロードタイムアウト）、
// qoder/api/client/pipeline/outboundPipelineFactory.ts（既定値の参照）。
import { ClientError, NETWORK_FAILURE_CODE } from '../clientError.js';

/** Shared model-stream budgets; provider configs may override them. （モデルストリーム共通の予算（初回ペイロード 120 秒・アイドル 300 秒）。プロバイダー設定で上書きできる。） */
export const DEFAULT_MODEL_STREAM_FIRST_PAYLOAD_TIMEOUT_MS = 120_000;
export const DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS = 300_000;

/** First-payload timeout stays replayable: no observable output was committed. （初回ペイロードのタイムアウトは再送可能のまま: 利用者に見える出力はまだ何も確定していないため。） */
export function createModelStreamFirstPayloadTimeoutError(
  operation: string,
  statusCode?: number,
): ClientError {
  // 【補足】Object.assign で生成済みのエラーに phase プロパティを後付けする。`as const` によって型が
  // string ではなくリテラル型 'first_payload' になり、戻り値の型にもその情報が残る。
  return Object.assign(
    new ClientError(`${operation}: first payload timeout`, {
      code: NETWORK_FAILURE_CODE,
      operation,
      ...(statusCode === undefined ? {} : { statusCode }),
    }),
    { phase: 'first_payload' as const },
  );
}

/** Idle timeout after output may resume the stream with settled tools. （出力開始後のアイドルタイムアウトでは、確定済みのツール呼び出しを引き継いでストリームを再開できる場合がある。） */
export function createModelStreamIdleTimeoutError(
  operation: string,
  statusCode?: number,
): ClientError {
  return Object.assign(
    new ClientError(`${operation}: stream idle timeout`, {
      code: NETWORK_FAILURE_CODE,
      operation,
      ...(statusCode === undefined ? {} : { statusCode }),
    }),
    { phase: 'stream_idle' as const },
  );
}
