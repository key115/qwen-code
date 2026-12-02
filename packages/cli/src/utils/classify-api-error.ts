/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { StreamInactivityTimeoutError } from '@qwen-code/qwen-code-core/core/stream-guards.js';
import type { StopFailureErrorType } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: LLM API 呼び出しのエラーを、フックの StopFailure イベント用の
// エラー種別（StopFailureErrorType、core の hooks/types.ts で定義）に分類する。
// 呼び出し元: ui/hooks/use-llm-stream.ts（結果を config.getHookSystem()?.fireStopFailureEvent() に渡す）、
// acp-integration/session/Session.ts、services/mod-model.ts。
// 引数: error = メッセージと HTTP ステータス、cause = 元の例外（省略時は error 自身。`cause: unknown = error` は既定値付き引数）。
// 判定順（上から先に一致したもの）: ストリーム無応答タイムアウト → 'unknown'、429/rate limit → 'rate_limit'、
// 401/unauthorized → 'authentication_failed'、402・403/billing・quota → 'billing_error'、400/invalid → 'invalid_request'、
// 5xx → 'server_error'、max_tokens/token limit → 'max_output_tokens'、それ以外 → 'unknown'。
// 文字列判定は大文字小文字を区別しないよう小文字化してから行う。
export function classifyApiError(
  error: { message: string; status?: number },
  cause: unknown = error,
): StopFailureErrorType {
  // 【補足】ストリーム無応答によるタイムアウトは、文言による判定より先に「不明」に分類する。
  // 【推測】HTTP ステータスが無く、メッセージ内の語句で他の種別に誤分類されるのを避けるため。
  if (cause instanceof StreamInactivityTimeoutError) {
    return 'unknown';
  }

  const status = error.status;
  const message = error.message?.toLowerCase() ?? '';

  if (status === 429 || message.includes('rate limit')) {
    return 'rate_limit';
  }
  if (status === 401 || message.includes('unauthorized')) {
    return 'authentication_failed';
  }
  if (
    status === 402 ||
    status === 403 ||
    message.includes('billing') ||
    message.includes('quota')
  ) {
    return 'billing_error';
  }
  if (status === 400 || message.includes('invalid')) {
    return 'invalid_request';
  }
  if (status !== undefined && status >= 500) {
    return 'server_error';
  }
  if (message.includes('max_tokens') || message.includes('token limit')) {
    return 'max_output_tokens';
  }
  return 'unknown';
}
