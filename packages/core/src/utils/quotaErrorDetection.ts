/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { StructuredError } from '../core/turn.js';

// 【補足】このファイルの役割: LLM API から返るエラーのうち「クォータ（利用枠）超過」に当たるものを判定し、
// ユーザー向けのメッセージに整形する。一時的なレート制限（すぐ再試行すれば通る）と、
// 枠を使い切ってリセット時刻まで回復しないエラーを区別し、後者ではリトライせず即座に失敗させる。
// 主な呼び出し元: packages/core/src/utils/retry.ts（リトライ可否の判断）、core/llm-chat.ts、
// utils/errorParsing.ts（parseAndFormatApiError で QUOTA_EXHAUSTED_PREFIX を認識）、
// packages/cli/src/services/mod-model.ts。
// isProQuotaExceededError / isGenericQuotaExceededError は Gemini 由来のもので、現在 core/cli の
// 本番コードからは参照されていない【推測: 上流 gemini-cli からの名残】。

// 【補足】Google API 形式のエラー本体 `{ error: { code, message, status, details } }`。
export interface ApiError {
  error: {
    code: number;
    message: string;
    status: string;
    details: unknown[];
  };
}

// 【補足】戻り値型 `error is ApiError` は型ガード（type predicate）。true を返した if ブロック内では
// error が ApiError 型として扱われる（Java の instanceof 後のキャストを関数化したようなもの）。
export function isApiError(error: unknown): error is ApiError {
  return (
    typeof error === 'object' &&
    error !== null &&
    'error' in error &&
    typeof (error as ApiError).error === 'object' &&
    (error as ApiError).error !== null &&
    'message' in (error as ApiError).error
  );
}

export function isStructuredError(error: unknown): error is StructuredError {
  return (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof (error as StructuredError).message === 'string'
  );
}

export function isProQuotaExceededError(error: unknown): boolean {
  // Check for Pro quota exceeded errors by looking for the specific pattern
  // This will match patterns like:
  // - "Quota exceeded for quota metric 'Gemini 2.5 Pro Requests'"
  // - "Quota exceeded for quota metric 'Gemini 2.5-preview Pro Requests'"
  // We use string methods instead of regex to avoid ReDoS vulnerabilities
  //
  // 日本語
  // 特定のパターンを探して Pro クォータ超過エラーかどうかを確認する。
  // 次のようなパターンに一致する:
  // - "Quota exceeded for quota metric 'Gemini 2.5 Pro Requests'"
  // - "Quota exceeded for quota metric 'Gemini 2.5-preview Pro Requests'"
  // ReDoS（正規表現のバックトラック爆発によるサービス拒否）脆弱性を避けるため、正規表現ではなく文字列メソッドを使う。

  const checkMessage = (message: string): boolean =>
    message.includes("Quota exceeded for quota metric 'Gemini") &&
    message.includes("Pro Requests'");

  if (typeof error === 'string') {
    return checkMessage(error);
  }

  if (isStructuredError(error)) {
    return checkMessage(error.message);
  }

  if (isApiError(error)) {
    return checkMessage(error.error.message);
  }

  // Check if it's a Gaxios error with response data
  // レスポンスデータを持つ Gaxios エラー（Google の HTTP クライアントのエラー）かどうかを確認する。
  if (error && typeof error === 'object' && 'response' in error) {
    const gaxiosError = error as {
      response?: {
        data?: unknown;
      };
    };
    if (gaxiosError.response && gaxiosError.response.data) {
      if (typeof gaxiosError.response.data === 'string') {
        return checkMessage(gaxiosError.response.data);
      }
      if (
        typeof gaxiosError.response.data === 'object' &&
        gaxiosError.response.data !== null &&
        'error' in gaxiosError.response.data
      ) {
        const errorData = gaxiosError.response.data as {
          error?: { message?: string };
        };
        return checkMessage(errorData.error?.message || '');
      }
    }
  }
  return false;
}

// 【補足】モデル種別を問わず "Quota exceeded for quota metric" を含むかで判定する汎用版。
export function isGenericQuotaExceededError(error: unknown): boolean {
  if (typeof error === 'string') {
    return error.includes('Quota exceeded for quota metric');
  }

  if (isStructuredError(error)) {
    return error.message.includes('Quota exceeded for quota metric');
  }

  if (isApiError(error)) {
    return error.error.message.includes('Quota exceeded for quota metric');
  }

  return false;
}

export function isQwenQuotaExceededError(error: unknown): boolean {
  // Match the specific Qwen free-tier quota error to distinguish it from
  // temporary throttling (429 due to concurrency) or paid account quota limits.
  // Qwen 無料枠の特定のクォータエラーに一致させ、一時的なスロットリング（同時実行数による 429）や
  // 有料アカウントのクォータ制限と区別する。
  // 【補足】条件: HTTP 429 かつ code='insufficient_quota' かつメッセージに 'free allocated quota exceeded'。
  // retry.ts では Qwen OAuth 認証時にこれに該当すると、リトライせず即座に失敗させる（fast-fail）。
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const { status, code, message } = error as {
    status?: number;
    code?: string;
    message?: string;
  };
  return (
    status === 429 &&
    code === 'insufficient_quota' &&
    typeof message === 'string' &&
    message.toLowerCase().includes('free allocated quota exceeded')
  );
}

/**
 * Prefix marking a friendly quota-exhausted message produced by
 * {@link formatQuotaExhaustedMessage}. `parseAndFormatApiError` recognizes it
 * so the message is surfaced verbatim instead of being re-wrapped in
 * "[API Error: …]".
 *
 * 日本語
 * {@link formatQuotaExhaustedMessage} が生成する、分かりやすいクォータ枯渇メッセージであることを示す接頭辞。
 * `parseAndFormatApiError` がこれを認識し、"[API Error: …]" で再度包まずにそのまま表示する。
 */
export const QUOTA_EXHAUSTED_PREFIX = 'Quota exhausted: ';

/** Best-effort extraction of a human-readable message from common error shapes. （よくあるエラー形状から、人が読めるメッセージをベストエフォートで取り出す。） */
function getQuotaMessage(error: unknown): string | null {
  let message: string | null = null;
  if (typeof error === 'string') message = error;
  else if (isStructuredError(error)) message = error.message;
  else if (isApiError(error)) message = error.error.message;
  if (message === null) return null;
  // Unwrap a JSON error body ('{"error":{"code":"429","message":"..."}}')
  // so the nested human-readable message is surfaced instead of raw JSON —
  // the same extraction parseAndFormatApiError performs.
  // JSON のエラー本体（'{"error":{"code":"429","message":"..."}}'）を展開し、生の JSON ではなく
  // ネストされた人が読めるメッセージを表示する — parseAndFormatApiError が行うのと同じ抽出である。
  const start = message.indexOf('{');
  if (start !== -1) {
    try {
      const parsed = JSON.parse(message.substring(start)) as unknown;
      if (isApiError(parsed)) return parsed.error.message;
    } catch {
      /* not a JSON error body */
      // JSON のエラー本体ではない（元のメッセージをそのまま返す）。
    }
  }
  return message;
}

/**
 * Detects permanent quota-exhaustion errors that carry a reset time.
 *
 * Unlike transient rate-limiting (TPM/RPM throttling, which lifts within
 * seconds–minutes), these signal an allocated quota fully spent and only
 * resetting at a specific future time. Retrying cannot succeed until then —
 * the caller should fast-fail and surface the reset time instead of hanging
 * the session through the full retry budget with no output.
 *
 * Matches e.g. the Bailian token-plan error surfaced via the OpenAI SDK:
 *   "429 Your token-plan 1-week quota has been exhausted. The quota will
 *    reset at 07-27 09:25:00 UTC."
 *
 * 日本語
 * リセット時刻を伴う、恒久的なクォータ枯渇エラーを検出する。
 *
 * 一時的なレート制限（TPM/RPM のスロットリングで、数秒〜数分で解除される）と異なり、これらは割り当てられた
 * クォータを使い切り、将来の特定時刻にしかリセットされないことを示す。それまでは再試行しても成功しない —
 * 呼び出し側は、リトライ予算をすべて使い切って何も出力せずにセッションを固まらせるのではなく、
 * 即座に失敗させてリセット時刻を表示すべきである。
 *
 * 例えば OpenAI SDK 経由で表面化する Bailian（阿里雲百煉）の token-plan エラーに一致する:
 *   "429 Your token-plan 1-week quota has been exhausted. The quota will
 *    reset at 07-27 09:25:00 UTC."
 *
 * @param error The error to check (Error, ApiError, or message string).（判定するエラー。Error、ApiError、またはメッセージ文字列）
 * @returns True when the error names a quota that is exhausted/exceeded AND
 *   carries a reset time — the combination that signals a permanent condition.
 *   （エラーが枯渇/超過したクォータに言及し、かつリセット時刻を含む場合に true — この組み合わせが恒久的な状態を示す）
 */
export function isQuotaExhaustedError(error: unknown): boolean {
  const message = getQuotaMessage(error);
  if (!message) return false;
  const lower = message.toLowerCase();
  return (
    lower.includes('quota') &&
    (lower.includes('exhausted') || lower.includes('exceeded')) &&
    (lower.includes('will reset') || lower.includes('reset at'))
  );
}

/**
 * Builds a friendly, self-contained message for a permanent quota-exhaustion
 * error. Preserves the provider's verbatim wording (which names the quota and
 * the reset time) and appends an actionable hint.
 *
 * The result is prefixed with {@link QUOTA_EXHAUSTED_PREFIX} so
 * `parseAndFormatApiError` surfaces it verbatim rather than wrapping it.
 *
 *
 * 日本語
 * 恒久的なクォータ枯渇エラーのための、分かりやすく自己完結したメッセージを組み立てる。
 * プロバイダーの原文（クォータ名とリセット時刻を含む）を保持し、対処方法のヒントを末尾に付ける。
 *
 * 結果には {@link QUOTA_EXHAUSTED_PREFIX} が前置されるので、`parseAndFormatApiError` は
 * それを包まずにそのまま表示する。
 *
 * @param error The error whose message should be surfaced.（メッセージを表示する対象のエラー）
 * @returns A user-facing message starting with `QUOTA_EXHAUSTED_PREFIX`.（`QUOTA_EXHAUSTED_PREFIX` で始まるユーザー向けメッセージ）
 */
export function formatQuotaExhaustedMessage(error: unknown): string {
  const raw = getQuotaMessage(error) ?? '';
  if (raw.startsWith(QUOTA_EXHAUSTED_PREFIX)) return raw;
  // Strip a leading "NNN " HTTP-status prefix the OpenAI SDK prepends
  // (e.g. "429 Your token-plan …") so the surfaced text does not start with
  // a bare status code.
  // OpenAI SDK が先頭に付ける "NNN " 形式の HTTP ステータス接頭辞（例: "429 Your token-plan …"）を除去し、
  // 表示テキストが素のステータスコードで始まらないようにする。
  const stripped =
    raw.replace(/^\d{3}\s+/, '').trim() || 'quota has been exhausted';
  return `${QUOTA_EXHAUSTED_PREFIX}${stripped}\n\nPlease retry after the reset time, or switch to another API key / auth method.`;
}
