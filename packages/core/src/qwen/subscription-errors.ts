/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  SubscriptionOAuthError,
  retryAfterMs,
} from './subscription-oauth-client.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  formatSubscriptionQuotaDisplay,
  subscriptionQuotaDisplay,
} from '../utils/subscription-quota.js';

// 【補足】このファイルの役割: Qwen Subscription のゲートウェイ（api.qwen.ai）や OAuth 処理で発生したエラーを
// SubscriptionOAuthError（./subscription-oauth-client.ts）に正規化し、ユーザー向けメッセージへ変換する。
// 主な呼び出し元: ./subscription-content-generator.ts（トークン取得失敗のメッセージ化・応答ログ）、
// ./subscription-session.ts（OAuth/ゲートウェイの HTTP エラー変換）、packages/core/src/core/openaiContentGenerator/errorHandler.ts、
// packages/core/src/tools/web-search-subscription.ts、packages/cli/src/core/auth.ts（再ログイン要否の判定）。

const debugLogger = createDebugLogger('QWEN_SUBSCRIPTION');

export const SUBSCRIPTION_SIGN_IN_REQUIRED_MESSAGE =
  'Your login credentials are no longer valid. Run /auth to sign in again.';

// 【補足】エラーが「ログインし直しが必要なセッション失効」かを判定する型ガード（戻り値型 `error is X` により、
// true の場合は呼び出し側で error が SubscriptionOAuthError として扱える。Java の instanceof＋キャストを 1 つにしたもの）。
// 失効とみなす条件:
//   - code が 'session_changed'（別の場所でログインし直された等）
//   - リフレッシュ段階で 'invalid_grant'（リフレッシュトークンが無効）
//   - ユーザー情報取得段階で 401 または 'invalid_token'
export function isSubscriptionSessionExpired(
  error: unknown,
): error is SubscriptionOAuthError {
  return (
    error instanceof SubscriptionOAuthError &&
    (error.code === 'session_changed' ||
      (error.stage === 'refresh' && error.code === 'invalid_grant') ||
      (error.stage === 'userinfo' &&
        (error.status === 401 || error.code === 'invalid_token')))
  );
}

// 【補足】ゲートウェイ応答のリクエスト ID ヘッダーをデバッグログに出す。障害調査時にサーバー側ログと突き合わせるため。
export function logSubscriptionGatewayResponse(response: Response): void {
  const requestId = response.headers.get('x-request-id');
  const gatewayRequestId = response.headers.get('x-gateway-request-id');
  if (requestId || gatewayRequestId) {
    debugLogger.debug('Gateway response', {
      status: response.status,
      requestId,
      gatewayRequestId,
    });
  }
}

// 【補足】HTTP エラー応答（ステータスとパース済み本文）から SubscriptionOAuthError を作る。手順:
//   1. 本文の `error` オブジェクトから code を取り出す。無ければ 401 → 'invalid_token'、それ以外 → 'request_failed'。
//   2. 402 + insufficient_quota ならクォータ情報（subscriptionQuotaDisplay）を作り、その表示文を説明文に優先採用する。
//      無ければ error.message、さらに無ければ error_description（OAuth 形式）を使う。
//   3. Retry-After ヘッダーをミリ秒に変換して retryAfterMs に入れる（リトライ待ち時間の判断に使われる）。
//   4. クォータ情報があれば Object.assign でエラーオブジェクトに subscriptionQuota プロパティを追加する
//      （UI で残量や購入導線を表示するため）。
export function subscriptionHttpError(
  status: number,
  value: unknown,
  retryAfter?: string | null,
): SubscriptionOAuthError {
  const body =
    value && typeof value === 'object'
      ? (value as Record<string, unknown>)
      : {};
  const detail =
    body['error'] && typeof body['error'] === 'object'
      ? (body['error'] as Record<string, unknown>)
      : {};
  const code =
    typeof detail['code'] === 'string' && detail['code'].trim()
      ? detail['code']
      : status === 401
        ? 'invalid_token'
        : 'request_failed';
  const quota = subscriptionQuotaDisplay(status, detail);
  const description =
    formatSubscriptionQuotaDisplay(quota) ??
    (typeof detail['message'] === 'string' && detail['message'].trim()
      ? detail['message']
      : body['error_description']);
  debugLogger.debug('Gateway request failed', {
    status,
    code,
    requestId:
      typeof detail['request_id'] === 'string'
        ? detail['request_id']
        : undefined,
  });
  return Object.assign(
    new SubscriptionOAuthError(
      code,
      status,
      typeof description === 'string' && description.trim()
        ? description
        : undefined,
      retryAfterMs(retryAfter ?? null),
    ),
    quota ? { subscriptionQuota: quota } : {},
  );
}

// 【補足】SubscriptionOAuthError をユーザー向けの 1 文メッセージに変換する。優先順位:
//   1. 4xx/5xx でサーバーが説明文を返していれば（かつセッション失効でなければ）それをそのまま使う
//   2. セッション失効・401 → 「/auth で再ログインしてください」
//   3. 429 → リクエスト過多（しばらく待って再試行）のメッセージ
//   4. 認証情報ファイルの読み書き失敗（stage が credentials / cleanup） → 権限・ディスク容量の確認を促す
//   5. ネットワークエラー / タイムアウト → リフレッシュ中かどうかで文言を分ける
//   6. それ以外 → 汎用メッセージ（HTTP ステータスがあれば付記）
// 呼び出し元: packages/cli/src/core/auth.ts、packages/cli/src/ui/commands/modelCommand.ts など。
export function subscriptionErrorMessage(
  error: SubscriptionOAuthError,
): string {
  const { description } = error;
  if (
    error.status &&
    error.status >= 400 &&
    description &&
    !isSubscriptionSessionExpired(error)
  )
    return description;
  if (
    error.code === 'session_changed' ||
    (error.stage === 'refresh' && error.code === 'invalid_grant') ||
    error.code === 'invalid_token' ||
    error.status === 401
  )
    return SUBSCRIPTION_SIGN_IN_REQUIRED_MESSAGE;
  if (error.status === 429) return 'Too many requests. Please try again later.';
  if (error.stage === 'credentials' || error.stage === 'cleanup')
    return 'Could not read or save Qwen credentials. Check local file permissions and disk space.';
  if (error.code === 'network_error' || error.code === 'request_timeout')
    return error.stage === 'refresh'
      ? 'Could not refresh your Qwen session. The network request failed or timed out.'
      : 'The network request failed or timed out.';
  return error.stage === 'refresh'
    ? 'Could not refresh your Qwen session. Please try again.'
    : `Qwen request failed${error.status ? ` (HTTP ${error.status})` : ''}.`;
}
