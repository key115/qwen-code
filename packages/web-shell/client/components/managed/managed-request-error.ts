/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マネージドエージェント API のエラーが「再試行しても無駄なもの」か
// 「認証失敗」かを判定する小さなヘルパー。use-managed-actions.ts、use-managed-chat-controller.ts、
// use-managed-mcp-management.ts、ManagedSessionsPage.tsx のリトライ判定で使われる。
// エラーオブジェクトは status プロパティ（HTTP ステータス）を持つもの（JavaManagedAgentHttpError 等）を想定する。

/**
 * Whether the service answered a request in a way a retry cannot change.
 *
 * A 4xx other than a timeout (408) or a rate limit (429) is an answer, not a
 * hiccup: a deleted Session or an unknown Action replies the same way however
 * often it is asked, so retrying only burns requests. Timeouts and rate limits
 * are worth another attempt.
 *
 * 日本語
 * サービスが「再試行しても結果が変わらない」形で応答したかどうか。
 *
 * タイムアウト（408）とレート制限（429）以外の 4xx は一時的な不調ではなく「回答」である。
 * 削除済みのセッションや未知のアクションは何度問い合わせても同じ応答を返すので、
 * 再試行はリクエストを浪費するだけだ。タイムアウトとレート制限は再試行する価値がある。
 */
export function isNonRetryableClientError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('status' in error)) {
    return false;
  }
  const status = (error as { status?: unknown }).status;
  return (
    typeof status === 'number' &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
  );
}

/**
 * A 401/403. This client re-derives its credentials on every request, so an
 * expired short-lived token gets a fresh answer on the very next attempt
 * once the host refreshes — never a terminal condition.
 *
 * 日本語
 * 401/403 かどうか。このクライアントはリクエストごとに資格情報を導出し直すため、期限切れの
 * 短命トークンでも、ホストが更新すれば次の試行で新しい応答が得られる。決して終端条件ではない。
 *
 * 【補足】このため use-managed-chat-controller.ts では
 * `isNonRetryableClientError(error) && !isAuthFailure(error)` として、401/403 は再試行対象に残している。
 */
export function isAuthFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('status' in error)) {
    return false;
  }
  const status = (error as { status?: unknown }).status;
  return status === 401 || status === 403;
}
