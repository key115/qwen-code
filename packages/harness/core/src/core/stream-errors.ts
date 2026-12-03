/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデル要求（ストリーミング）で起きたエラーの型と分類関数を置く。
//   - InvalidStreamError: ストリーム自体は届いたが内容が不正（終了理由が無い、テキストが無い等）なときの例外
//   - classifyStopFailureError(): 任意のエラーを StopFailureErrorType（レート制限、認証失敗、過負荷など）に分類
// 分類結果はリトライ通知、StopFailure フック、終了理由の集計（core/query-terminal.ts）、
// 要求の観測（model-request/observation.ts）、event-bus/conversation/model-settled.ts などで使われる。
import type { StopFailureErrorType } from '../hooks/types.js';
import { getErrorStatus } from '../utils/httpErrors.js';
import {
  MALFORMED_TOOL_USE_CODE,
  MALFORMED_TOOL_USE_EXHAUSTED_CODE,
} from './malformed-tool-use.js';
import { EMPTY_ASSISTANT_COMPLETION_CODE } from '../model-request/empty-assistant-completion.js';

// 【補足】モデルが応答を拒否（refusal）したことを表すエラーコード。
export const MODEL_REFUSAL_ERROR_CODE = 'MODEL_REFUSAL';

// 【補足】err.code が指定コードと（大文字小文字を無視して）一致するか。`'code' in err` は
// プロパティの存在チェックで、TypeScript はこれを型の絞り込み（型ガード）として扱う。
function hasErrorCode(err: Error, code: string): boolean {
  return (
    'code' in err &&
    typeof err.code === 'string' &&
    err.code.toUpperCase() === code.toUpperCase()
  );
}

// 【補足】エラーオブジェクトからエラーコードらしき値を探して小文字で返す。プロバイダーや SDK ごとに
// 置き場所が違う（code / errorCode / type / providerError.code / qoderApiError.code）ため、
// `??`（左が null/undefined なら右を使う）で順に探す。
function readErrorCode(err: Error): string | undefined {
  const record = err as Error & {
    code?: unknown;
    errorCode?: unknown;
    type?: unknown;
    providerError?: { code?: unknown };
    qoderApiError?: { code?: unknown };
  };
  const candidate =
    record.code ??
    record.errorCode ??
    record.type ??
    record.providerError?.code ??
    record.qoderApiError?.code;
  return typeof candidate === 'string' ? candidate.toLowerCase() : undefined;
}

// 【補足】不正なストリームを表す例外。type の意味:
//   NO_FINISH_REASON: 終了理由が届かなかった / NO_RESPONSE_TEXT: 応答テキストが空
//   MALFORMED_FUNCTION_CALL: 関数（ツール）呼び出しが壊れている / UNEXPECTED_TOOL_CALL: 想定外のツール呼び出し
export class InvalidStreamError extends Error {
  readonly type:
    | 'NO_FINISH_REASON'
    | 'NO_RESPONSE_TEXT'
    | 'MALFORMED_FUNCTION_CALL'
    | 'UNEXPECTED_TOOL_CALL';

  constructor(
    message: string,
    type:
      | 'NO_FINISH_REASON'
      | 'NO_RESPONSE_TEXT'
      | 'MALFORMED_FUNCTION_CALL'
      | 'UNEXPECTED_TOOL_CALL',
  ) {
    super(message);
    this.name = 'InvalidStreamError';
    this.type = type;
  }
}

/**
 * Classify an error into a StopFailureErrorType for retry notifications and
 * the StopFailure hook.
 *
 * 日本語
 * リトライ通知と StopFailure フックのために、エラーを StopFailureErrorType に分類する。
 * 【補足】判定の順序:
 *   1. 既知の内部エラーコード（壊れた tool_use、圧縮後のコンテキスト超過、拒否応答）→ invalid_request
 *   2. 空のアシスタント応答 → empty_response
 *   3. それ以外は「コード」「HTTP ステータス」「メッセージ文字列」の順に照合する:
 *      oauth_org_not_allowed / overloaded(529) / model_not_found(404) / rate_limit(429) /
 *      authentication_failed(401,403) / billing_error(402) / max_output_tokens /
 *      invalid_request(400) / server_error(5xx)、どれにも当たらなければ unknown。
 *   メッセージ文字列での判定は、構造化されたコードやステータスが無いときだけ行う。
 */
export function classifyStopFailureError(err: unknown): StopFailureErrorType {
  if (!(err instanceof Error)) return 'unknown';
  if (
    hasErrorCode(err, MALFORMED_TOOL_USE_CODE) ||
    hasErrorCode(err, MALFORMED_TOOL_USE_EXHAUSTED_CODE) ||
    hasErrorCode(err, 'POST_COMPACT_CONTEXT_LIMIT')
  ) {
    return 'invalid_request';
  }
  if (hasErrorCode(err, MODEL_REFUSAL_ERROR_CODE)) {
    return 'invalid_request';
  }
  if (hasErrorCode(err, EMPTY_ASSISTANT_COMPLETION_CODE)) {
    return 'empty_response';
  }

  const code = readErrorCode(err);
  const status = getErrorStatus(err);
  // 已有结构化错误信息时，不让嵌套响应文本覆盖其分类。
  // 構造化されたエラー情報（コードやステータス）が既にある場合は、入れ子になった応答テキストの内容で
  // その分類を上書きさせない（テキスト中の数字などで誤分類しないよう、メッセージ照合を無効化する）。
  const msg =
    status !== undefined || code !== undefined ? '' : err.message.toLowerCase();
  if (
    code === 'oauth_org_not_allowed' ||
    msg.includes('oauth_org_not_allowed')
  ) {
    return 'oauth_org_not_allowed';
  }
  if (
    code === 'overloaded' ||
    code === 'overloaded_error' ||
    status === 529 ||
    msg.includes('overloaded') ||
    msg.includes('529')
  ) {
    return 'overloaded';
  }
  if (
    err.name === 'ModelNotFoundError' ||
    code === 'model_not_found' ||
    code === 'invalid_model' ||
    status === 404 ||
    msg.includes('model not found') ||
    msg.includes('model_not_found')
  ) {
    return 'model_not_found';
  }
  if (
    code === 'rate_limit' ||
    code === 'rate_limit_error' ||
    status === 429 ||
    msg.includes('rate limit') ||
    msg.includes('429')
  ) {
    return 'rate_limit';
  }
  if (
    code === '105' ||
    code === 'authentication_failed' ||
    code === 'authentication_error' ||
    status === 401 ||
    status === 403 ||
    msg.includes('authentication') ||
    msg.includes('unauthorized') ||
    msg.includes('401')
  ) {
    return 'authentication_failed';
  }
  if (
    code === 'billing_error' ||
    status === 402 ||
    msg.includes('billing') ||
    msg.includes('402')
  ) {
    return 'billing_error';
  }
  if (
    code === 'max_output_tokens' ||
    msg.includes('max_output_tokens') ||
    msg.includes('output token')
  ) {
    return 'max_output_tokens';
  }
  if (
    code === 'invalid_request' ||
    code === 'invalid_request_error' ||
    status === 400 ||
    msg.includes('invalid request') ||
    msg.includes('400')
  ) {
    return 'invalid_request';
  }
  if (
    code === 'server_error' ||
    (status !== undefined && status >= 500) ||
    msg.includes('server error') ||
    /\b50[0-9]\b/.test(msg)
  ) {
    return 'server_error';
  }
  return 'unknown';
}
