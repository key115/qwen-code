/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: subscription-errors.ts（Qwen Subscription のゲートウェイ／OAuth のエラー処理）のテスト。
// - subscriptionHttpError(): HTTP ステータスとレスポンス本文から SubscriptionOAuthError を組み立てる
// - subscriptionErrorMessage(): そのエラーをユーザーに見せる 1 文のメッセージに変換する
// - logSubscriptionGatewayResponse(): 応答のリクエスト ID だけをデバッグログに出す
// サーバーが返す本文の形はいくつもあり得る（OAuth 形式の error 文字列＋error_description、ゲートウェイ形式の
// error オブジェクト、HTML など）ため、「確かな情報だけを使い、推測で意味づけしない」「秘密情報をログや
// メッセージに出さない」ことを重点的に検証する。テスト中の 'private-test-token' は漏れてはいけない値の目印。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SubscriptionOAuthError } from './subscription-oauth-client.js';
import {
  logSubscriptionGatewayResponse,
  subscriptionErrorMessage,
  subscriptionHttpError,
} from './subscription-errors.js';

// 【補足】debugLogger.debug の呼び出しを捕まえるためのモック。本物のモジュールを読み込んだうえで
// createDebugLogger だけを差し替え、ログに何が渡されたか（秘密が含まれていないか）を検査できるようにする。
const log = vi.hoisted(() => vi.fn());
vi.mock('../utils/debugLogger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/debugLogger.js')>()),
  createDebugLogger: () => ({ debug: log }),
}));

beforeEach(() => log.mockClear());

describe('subscription request errors', () => {
  // 【補足】402 + insufficient_quota（利用枠不足）の場合、エラーに subscriptionQuota（会員種別などの表示用情報）が
  // 付き、メッセージにはプランのアップグレード手段（/upgrade コマンド）への案内が含まれること。
  it('retains quota display context alongside readable English', () => {
    const error = subscriptionHttpError(402, {
      error: { code: 'insufficient_quota', quota: { member_type: 'plus' } },
    });
    expect(error).toMatchObject({
      status: 402,
      code: 'insufficient_quota',
      subscriptionQuota: { type: 'subscription_quota', memberType: 'plus' },
    });
    expect(subscriptionErrorMessage(error)).toContain('/upgrade');
  });
  // 【補足】OAuth 形式の本文（error が文字列）では、error の文字列が何であってもそれをエラーコードとして解釈せず、
  // HTTP ステータス（403）を基準に 'request_failed' とする。メッセージには error_description をそのまま使い、
  // Retry-After ヘッダー（'30' 秒）はミリ秒（30_000）に変換される。
  // 例えば error: 'invalid_token' を信じて「再ログインが必要」と案内すると、単なる権限不足を誤って伝えてしまう。
  it.each(['access_denied', 'invalid_token', 'invalid_grant'])(
    'uses HTTP 403 and error_description regardless of the returned error string (%s)',
    (code) => {
      const body = {
        error: code,
        error_description: 'Permission denied by the service.',
      };
      const error = subscriptionHttpError(403, body, '30');
      expect(error).toMatchObject({
        code: 'request_failed',
        status: 403,
        retryAfterMs: 30_000,
      });
      expect(subscriptionErrorMessage(error)).toBe(
        'Permission denied by the service.',
      );
    },
  );

  // 【補足】仕様として確認されていない場所のフィールド（トップレベルの code / message、数値の error.code、
  // オブジェクトの error.message）は読まない。その場合は説明文なしの汎用メッセージ（HTTP ステータス付き）になる。
  // 想定外の形のデータをメッセージに流用すると、内部情報（ここでは private-test-token）が表示されかねないため。
  it.each([
    { code: 'invalid_token', message: 'Unsupported top-level message' },
    { error: { code: 403, message: { private: 'private-test-token' } } },
  ])('does not interpret unconfirmed response fields: %j', (body) => {
    const error = subscriptionHttpError(403, body);
    expect(error).toMatchObject({ code: 'request_failed', status: 403 });
    expect(error.description).toBeUndefined();
    expect(subscriptionErrorMessage(error)).toBe(
      'Qwen request failed (HTTP 403).',
    );
  });

  // 【補足】ゲートウェイ形式の本文（error オブジェクト）の場合:
  // - error.code をエラーコードに、error.message を（前後の空白・改行も含めて加工せず）メッセージに使う
  // - 旧形式の error_description より error.message を優先する
  // - デバッグログにはステータス・コード・request_id だけを出し、error_detail（内部情報）は出さない
  it('preserves the nested gateway public message, code and diagnostic request ID', () => {
    const message = ' 余额不足，请充值后重试。\n ';
    const error = subscriptionHttpError(
      402,
      {
        error: {
          code: 'PROXY_ENTITLEMENT_INSUFFICIENT_CREDITS',
          message,
          request_id: 'body-request',
          error_detail: 'private-test-token',
        },
        error_description: 'Legacy message',
      },
      '30',
    );
    expect(error).toMatchObject({
      code: 'PROXY_ENTITLEMENT_INSUFFICIENT_CREDITS',
      status: 402,
      retryAfterMs: 30_000,
    });
    expect(subscriptionErrorMessage(error)).toBe(message);
    expect(log).toHaveBeenCalledWith('Gateway request failed', {
      status: 402,
      code: 'PROXY_ENTITLEMENT_INSUFFICIENT_CREDITS',
      requestId: 'body-request',
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-test-token');
  });

  // 【補足】本文が null、error が null、コードやメッセージが空白だけ、といった不完全な本文では、
  // ステータスに応じた既定のメッセージ（429 なら「リクエストが多すぎます」）にフォールバックする。
  it.each([null, { error: null }, { error: { code: '', message: ' ' } }])(
    'uses the existing fallback for incomplete error bodies: %j',
    (body) => {
      expect(subscriptionErrorMessage(subscriptionHttpError(429, body))).toBe(
        'Too many requests. Please try again later.',
      );
    },
  );

  // 【補足】401 は本文の内容（ここでは 'access_denied'）にかかわらず「認証情報が無効」と判断し、
  // コードを invalid_token にして再ログイン（/auth）を促すメッセージを出す。
  it('derives rejected credentials from HTTP 401 instead of a response business code', () => {
    const error = subscriptionHttpError(401, { error: 'access_denied' });
    expect(error).toMatchObject({ code: 'invalid_token', status: 401 });
    expect(subscriptionErrorMessage(error)).toContain(
      'credentials are no longer valid',
    );
  });

  // 【補足】401 でゲートウェイ固有のコード（PROXY_TOKEN_INVALID）が付いていても、表示用メッセージが無ければ
  // コードはそのまま保持しつつ、メッセージは再ログインを促す既定の文言にする。
  it('keeps the rejected-credentials fallback when a gateway code has no public message', () => {
    const error = subscriptionHttpError(401, {
      error: { code: 'PROXY_TOKEN_INVALID' },
    });
    expect(error).toMatchObject({ code: 'PROXY_TOKEN_INVALID', status: 401 });
    expect(subscriptionErrorMessage(error)).toContain(
      'credentials are no longer valid',
    );
  });

  // 【補足】本文が JSON ではない（HTML のエラーページなど）場合、本文は一切表示せず HTTP ステータスだけを伝える。
  it('keeps HTTP status when the response has no business error', () => {
    const error = subscriptionHttpError(403, '<html>private-test-token</html>');
    expect(subscriptionErrorMessage(error)).toBe(
      'Qwen request failed (HTTP 403).',
    );
  });

  // 【補足】サーバーが返した説明文（中国語、前後の空白や途中の改行を含む）を trim などで加工せず、そのまま使うこと。
  it('preserves the backend error_description verbatim', () => {
    const description = ' 账号权限不足，请联系管理员。\n请稍后重试。 ';
    const error = subscriptionHttpError(403, {
      error: 'access_denied',
      error_description: description,
    });
    expect(error.description).toBe(description);
    expect(subscriptionErrorMessage(error)).toBe(description);
  });

  // 【補足】HTTP 応答以外で発生したエラー（ローカルでの例外）を、コード・ステータス・段階（stage）から分類して
  // 定型メッセージにすること。例外の生のメッセージ（第 3 引数の 'private-test-token'）は表示に含めない。
  // 表は [コード, HTTP ステータス, 段階, 期待するメッセージの一部]:
  // - リフレッシュ時の invalid_grant → 再ログインが必要
  // - 429 → リクエスト過多
  // - リフレッシュ時のネットワークエラー → 通信失敗
  // - 認証情報ファイルの読み書き失敗 → ファイル権限の確認を促す
  it.each([
    ['invalid_grant', undefined, 'refresh', 'credentials are no longer valid'],
    ['request_failed', 429, undefined, 'Too many requests'],
    ['network_error', undefined, 'refresh', 'network request failed'],
    ['credentials_error', undefined, 'credentials', 'file permissions'],
  ] as const)(
    'classifies %s without exposing local exception text',
    (code, status, stage, message) => {
      const error = new SubscriptionOAuthError(
        code,
        status,
        status ? undefined : 'private-test-token',
        undefined,
        stage,
      );
      expect(subscriptionErrorMessage(error)).toContain(message);
      expect(subscriptionErrorMessage(error)).not.toContain(
        'private-test-token',
      );
    },
  );
});

// 【補足】ゲートウェイ応答の診断ログのテスト。障害調査用にリクエスト ID だけを記録する。
describe('subscription gateway diagnostics', () => {
  // 【補足】x-request-id と x-gateway-request-id の両方をログに出すが、set-cookie など他のヘッダーは出さないこと。
  // また本文を読まない（Response の本文は 1 回しか読めないので、ここで読むと後続の処理が本文を読めなくなる）ことを、
  // 呼び出し後に response.text() で元の本文が取得できることで確認している。
  it('logs both response IDs without reading the body or unrelated headers', async () => {
    const response = new Response('original body', {
      status: 503,
      headers: {
        'x-request-id': 'caller-request',
        'x-gateway-request-id': 'gateway-request',
        'set-cookie': 'private-test-token',
      },
    });
    logSubscriptionGatewayResponse(response);
    expect(log).toHaveBeenCalledWith('Gateway response', {
      status: 503,
      requestId: 'caller-request',
      gatewayRequestId: 'gateway-request',
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-test-token');
    expect(await response.text()).toBe('original body');
  });

  // 【補足】ID ヘッダーが 1 つも無ければログ自体を出さない（空の値を記録しない）。
  it('does not invent diagnostic IDs when the response has none', () => {
    logSubscriptionGatewayResponse(new Response());
    expect(log).not.toHaveBeenCalled();
  });
});
