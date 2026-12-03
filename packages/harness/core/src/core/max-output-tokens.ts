/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルの応答が出力トークン上限（max output tokens）に達して
// 途中で切れたときに、クエリを終了させる終端エラー（terminal error）を定義する。
// stopReason = 'max_tokens' は Anthropic 系 API の停止理由名に合わせた値で、
// 上位（SDK 出力・UI）が「上限で切れた」ことを判別するのに使う。
export const MAX_OUTPUT_TOKENS_ERROR_CODE = 'max_output_tokens';
export const MAX_OUTPUT_TOKENS_MESSAGE =
  'The model reached its output token limit and the response is incomplete. Please try again or break the task into smaller parts.';

/** 输出上限导致的终态错误，保留原始原因和用户主动重试的入口。 （出力上限が原因の終端エラー。元の原因（cause）を保持し、ユーザーが自分で再試行できる余地を残す） */
export class MaxOutputTokensError extends Error {
  readonly code = MAX_OUTPUT_TOKENS_ERROR_CODE;
  readonly error_code = MAX_OUTPUT_TOKENS_ERROR_CODE;
  readonly retryable = false;
  readonly stopReason = 'max_tokens';

  constructor(options?: ErrorOptions) {
    super(MAX_OUTPUT_TOKENS_MESSAGE, options);
    this.name = 'MaxOutputTokensError';
  }
}
