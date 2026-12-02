/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'crypto';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { EventEmitter } from 'events';
import type { Config } from '../config/config.js';
import { randomUUID } from 'node:crypto';
import { formatFetchErrorForUser } from '../utils/fetch.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { combineAbortSignals } from '../utils/abortController.js';
import { openBrowserSecurely } from '../utils/secure-browser-launcher.js';
import { osc8Hyperlink, supportsHyperlinks } from '../utils/osc8.js';
import { withQwenChatTracking } from './oauth-config.js';
import {
  SharedTokenManager,
  TokenManagerError,
  TokenError,
} from './sharedTokenManager.js';
import { Storage } from '../config/storage.js';

// 【補足】このファイルの役割: Qwen OAuth（chat.qwen.ai アカウントでのログイン）の実装。
// OAuth 2.0 デバイス認可グラント（RFC 8628、「表示されたコードをブラウザで承認する」方式）＋ PKCE（RFC 7636）で
// アクセストークンを取得し、~/.qwen/oauth_creds.json に保存・再利用する。
// 主な構成:
//   - PKCE ヘルパー（generateCodeVerifier など）とレスポンス型・型ガード
//   - QwenOAuth2Client: デバイスコード要求、トークンのポーリング、リフレッシュを行う HTTP クライアント
//   - qwenOAuth2Events: 認証 UI（CLI / VS Code 拡張）へ進行状況を通知するイベントエミッター
//   - getQwenOAuthClient(): キャッシュ済み認証情報の利用 → 無ければデバイスフローでログイン、の入口
//   - 認証情報ファイルの読み書き・削除ヘルパー
// 主な呼び出し元: packages/core/src/core/contentGenerator.ts（AuthType.QWEN_OAUTH で getQwenOAuthClient を動的 import）、
// ./qwenContentGenerator.ts（IQwenOAuth2Client を利用）、packages/cli/src/serve/auth/qwen-device-flow-provider.ts（daemon のデバイスフロー）。
// トークンの有効性確認・更新・複数プロセス間の排他は ./sharedTokenManager.ts の SharedTokenManager が担う。

const debugLogger = createDebugLogger('QWEN_OAUTH');

// OAuth Endpoints
// OAuth のエンドポイント
const QWEN_OAUTH_BASE_URL = 'https://chat.qwen.ai';

const QWEN_OAUTH_DEVICE_CODE_ENDPOINT = `${QWEN_OAUTH_BASE_URL}/api/v1/oauth2/device/code`;
const QWEN_OAUTH_TOKEN_ENDPOINT = `${QWEN_OAUTH_BASE_URL}/api/v1/oauth2/token`;

// OAuth Client Configuration
// OAuth クライアントの設定
// 【補足】scope の model.completion はモデル呼び出し権限。GRANT_TYPE はデバイスコードグラントを表す標準 URN。
// REFRESH_TIMEOUT_MS はトークン更新リクエストのタイムアウト（30 秒）。
const QWEN_OAUTH_CLIENT_ID = 'f0304373b74a44d2b584a3fb70ca9e56';

const QWEN_OAUTH_SCOPE = 'openid profile email model.completion';
const QWEN_OAUTH_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
const QWEN_OAUTH_REFRESH_TIMEOUT_MS = 30_000;

// File System Configuration
// ファイルシステムの設定（認証情報を保存するファイル名。~/.qwen 配下に置かれる）
const QWEN_CREDENTIAL_FILENAME = 'oauth_creds.json';

/**
 * PKCE (Proof Key for Code Exchange) utilities
 * Implements RFC 7636 - Proof Key for Code Exchange by OAuth Public Clients
 *
 * 日本語
 * PKCE（Proof Key for Code Exchange）のユーティリティ。
 * RFC 7636（OAuth 公開クライアント向けのコード交換用証明鍵）を実装する。
 * 【補足】CLI のようにクライアントシークレットを安全に保持できない「公開クライアント」で、
 * 認可要求とトークン要求が同一クライアントから来たことを証明する仕組み。
 * ランダムな verifier を手元に残し、そのハッシュ（challenge）だけを最初に送る。
 */

/**
 * Generate a random code verifier for PKCE
 *
 * 日本語
 * PKCE 用のランダムなコード検証子（code verifier）を生成する。
 * 【補足】32 バイトの暗号学的乱数を base64url 化するので 43 文字になる。
 * @returns A random string of 43-128 characters（43〜128 文字のランダム文字列）
 */
export function generateCodeVerifier(): string {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * Generate a code challenge from a code verifier using SHA-256
 *
 * 日本語
 * コード検証子から SHA-256 でコードチャレンジ（code challenge）を生成する（方式名は S256）。
 * @param codeVerifier The code verifier string（コード検証子の文字列）
 * @returns The code challenge string（コードチャレンジの文字列）
 */
export function generateCodeChallenge(codeVerifier: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(codeVerifier);
  return hash.digest('base64url');
}

/**
 * Generate PKCE code verifier and challenge pair
 *
 * 日本語
 * PKCE のコード検証子とコードチャレンジの組を生成する。
 * @returns Object containing code_verifier and code_challenge（code_verifier と code_challenge を持つオブジェクト）
 */
export function generatePKCEPair(): {
  code_verifier: string;
  code_challenge: string;
} {
  const codeVerifier = generateCodeVerifier();
  const codeChallenge = generateCodeChallenge(codeVerifier);
  return { code_verifier: codeVerifier, code_challenge: codeChallenge };
}

/**
 * Convert object to URL-encoded form data
 *
 * 日本語
 * オブジェクトを URL エンコードされたフォームデータ（application/x-www-form-urlencoded）に変換する。
 * 【補足】OAuth のトークンエンドポイントは JSON ではなくフォーム形式の本文を要求するため。
 * @param data The object to convert（変換するオブジェクト）
 * @returns URL-encoded string（URL エンコード済み文字列）
 */
function objectToUrlEncoded(data: Record<string, string>): string {
  return Object.keys(data)
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(data[key])}`)
    .join('&');
}

// 【補足】トークン更新時のネットワークエラーを、タイムアウトか通常の失敗かを区別したユーザー向けメッセージの Error に包む。
// `{ cause: error }` は ES2022 の Error cause で、元のエラーを保持して原因を追跡できるようにする（Java の例外チェーンに相当）。
function createTokenRefreshNetworkError(
  error: unknown,
  timedOut: boolean,
): Error {
  const prefix = timedOut ? 'Token refresh timeout' : 'Token refresh failed';
  return new Error(
    `${prefix}: ${formatFetchErrorForUser(error, {
      url: QWEN_OAUTH_TOKEN_ENDPOINT,
    })}`,
    { cause: error },
  );
}

/**
 * Standard error response data
 *
 * 日本語
 * 標準的なエラー応答データ（OAuth 2.0 の error / error_description 形式）。
 */
export interface ErrorData {
  error: string;
  error_description: string;
}

/**
 * Custom error class to indicate that credentials should be cleared
 * This is thrown when a 400 error occurs during token refresh, indicating
 * that the refresh token is expired or invalid
 *
 * 日本語
 * 認証情報を消去すべきことを示す独自エラークラス。
 * トークン更新中に 400 エラーが発生した（＝リフレッシュトークンが期限切れまたは無効）場合に投げられる。
 * 【補足】これを受けた SharedTokenManager（performTokenRefresh）はメモリキャッシュを消去し、REFRESH_FAILED の
 * TokenManagerError に変換して投げる。結果として getQwenOAuthClient() はデバイスフローでの再ログインに進む
 * （requireCachedCredentials 指定時は再ログインを促すエラーになる）。
 * 【注意: 実装との差異】説明は「400 エラー」だが、refreshAccessToken() は 400 と 401 の両方でこのエラーを投げる
 * （投げる前に clearQwenCredentials() でファイルも削除済み）。
 * `public originalError?` はコンストラクタ引数に修飾子を付けて同名フィールドを自動定義する TypeScript の省略記法
 * （パラメータプロパティ）。
 */
export class CredentialsClearRequiredError extends Error {
  constructor(
    message: string,
    public originalError?: unknown,
  ) {
    super(message);
    this.name = 'CredentialsClearRequiredError';
  }
}

/**
 * Typed error thrown by `QwenOAuth2Client.pollDeviceToken` for upstream
 * RFC 8628 errors that aren't `authorization_pending` / `slow_down`.
 *
 * Earlier the class threw a plain `Error` with the OAuth code embedded
 * in the message text; downstream callers (notably PR #4255's
 * device-flow registry provider) had to substring-match the message
 * to extract the error code, an implicit cross-file contract that
 * silently degrades to `upstream_error` if the message format ever
 * changes. The structured `oauthError` / `description` / `status`
 * fields make the contract explicit + type-checked.
 *
 * The thrown `message` keeps the same `"Device token poll failed:
 * ${error} - ${description}"` shape so existing log-parsing /
 * substring-matching code continues to work; new code should branch
 * on `instanceof QwenOAuthPollError` + read fields directly.
 *
 * 日本語
 * `QwenOAuth2Client.pollDeviceToken` が、`authorization_pending` / `slow_down` 以外の
 * 上流の RFC 8628 エラーに対して投げる型付きエラー。
 *
 * 以前は OAuth のエラーコードをメッセージ文字列に埋め込んだ素の `Error` を投げていたため、
 * 下流の呼び出し元（特に PR #4255 のデバイスフロー・レジストリのプロバイダー）は
 * メッセージを部分一致で解析してエラーコードを取り出す必要があった。これはファイルをまたいだ暗黙の契約で、
 * メッセージ形式が変わると黙って `upstream_error` に劣化してしまう。
 * 構造化された `oauthError` / `description` / `status` フィールドにより、契約を明示的かつ型チェック可能にする。
 *
 * 投げる `message` は従来と同じ `"Device token poll failed: ${error} - ${description}"` の形を保つため、
 * 既存のログ解析や部分一致のコードもそのまま動く。新しいコードは `instanceof QwenOAuthPollError` で分岐し、
 * フィールドを直接読むこと。
 */
export class QwenOAuthPollError extends Error {
  readonly status?: number;
  readonly oauthError?: string;
  readonly description?: string;
  constructor(opts: {
    oauthError?: string;
    description?: string;
    status?: number;
  }) {
    super(
      `Device token poll failed: ${opts.oauthError ?? 'Unknown error'} - ${
        opts.description ?? '(no description)'
      }`,
    );
    this.name = 'QwenOAuthPollError';
    this.oauthError = opts.oauthError;
    this.description = opts.description;
    this.status = opts.status;
  }
}

/**
 * Qwen OAuth2 credentials interface
 *
 * 日本語
 * Qwen OAuth2 の認証情報インターフェース。
 * 【補足】oauth_creds.json に保存される形。expiry_date はアクセストークンの失効時刻（エポックミリ秒）、
 * resource_url はこのアカウントで使う API ホスト（./qwenContentGenerator.ts がエンドポイントに使う）。
 */
export interface QwenCredentials {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  expiry_date?: number;
  token_type?: string;
  resource_url?: string;
}

/**
 * Device authorization success data
 *
 * 日本語
 * デバイス認可要求の成功データ。
 * 【補足】device_code はトークン取得用の秘密値（漏えい厳禁）、user_code はユーザーがブラウザで確認するコード、
 * verification_uri_complete は user_code 埋め込み済みの認可 URL、expires_in はコードの有効秒数。
 */
export interface DeviceAuthorizationData {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
}

/**
 * Device authorization response interface
 *
 * 日本語
 * デバイス認可要求の応答（成功データかエラーデータのユニオン型）。
 */
export type DeviceAuthorizationResponse = DeviceAuthorizationData | ErrorData;

/**
 * Type guard to check if device authorization was successful
 *
 * 日本語
 * デバイス認可が成功したかを確認する型ガード（device_code プロパティの有無で判定）。
 */
export function isDeviceAuthorizationSuccess(
  response: DeviceAuthorizationResponse,
): response is DeviceAuthorizationData {
  return 'device_code' in response;
}

/**
 * Device token success data
 *
 * 日本語
 * デバイストークン取得の成功データ。
 */
export interface DeviceTokenData {
  access_token: string | null;
  refresh_token?: string | null;
  token_type: string;
  expires_in: number | null;
  scope?: string | null;
  endpoint?: string;
  resource_url?: string;
}

/**
 * Device token pending response
 *
 * 日本語
 * デバイストークン取得の保留中（ユーザーがまだ承認していない）応答。
 * 【補足】サーバーの authorization_pending / slow_down エラーを pollDeviceToken がこの形に変換して返す。
 */
export interface DeviceTokenPendingData {
  status: 'pending';
  slowDown?: boolean; // Indicates if client should increase polling interval （クライアントがポーリング間隔を延ばすべきかを示す）
}

/**
 * Device token response interface
 *
 * 日本語
 * デバイストークン取得の応答（成功・保留中・エラーのユニオン型）。
 */
export type DeviceTokenResponse =
  | DeviceTokenData
  | DeviceTokenPendingData
  | ErrorData;

/**
 * Type guard to check if device token response was successful
 *
 * 日本語
 * デバイストークン応答が成功かを確認する型ガード（空でない文字列の access_token を持つこと）。
 */
export function isDeviceTokenSuccess(
  response: DeviceTokenResponse,
): response is DeviceTokenData {
  return (
    'access_token' in response &&
    response.access_token !== null &&
    response.access_token !== undefined &&
    typeof response.access_token === 'string' &&
    response.access_token.length > 0
  );
}

/**
 * Type guard to check if device token response is pending
 *
 * 日本語
 * デバイストークン応答が保留中かを確認する型ガード。
 */
export function isDeviceTokenPending(
  response: DeviceTokenResponse,
): response is DeviceTokenPendingData {
  return (
    'status' in response &&
    (response as DeviceTokenPendingData).status === 'pending'
  );
}

/**
 * Type guard to check if response is an error
 *
 * 日本語
 * 応答がエラーかを確認する型ガード（error プロパティの有無で判定）。
 */
export function isErrorResponse(
  response:
    | DeviceAuthorizationResponse
    | DeviceTokenResponse
    | TokenRefreshResponse,
): response is ErrorData {
  return 'error' in response;
}

/**
 * Token refresh success data
 *
 * 日本語
 * トークン更新の成功データ。
 */
export interface TokenRefreshData {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token?: string; // Some OAuth servers may return a new refresh token （OAuth サーバーによっては新しいリフレッシュトークンを返す）
  resource_url?: string;
}

/**
 * Token refresh response interface
 *
 * 日本語
 * トークン更新の応答（成功データかエラーデータ）。
 */
export type TokenRefreshResponse = TokenRefreshData | ErrorData;

/**
 * Qwen OAuth2 client interface
 *
 * 日本語
 * Qwen OAuth2 クライアントのインターフェース。
 * 【補足】テストでモックに差し替えられるよう、実装（QwenOAuth2Client）と分離している。
 * fetchOpts.signal（AbortSignal）を渡すと、進行中の HTTP リクエストを中断できる。
 */
export interface IQwenOAuth2Client {
  setCredentials(credentials: QwenCredentials): void;
  getCredentials(): QwenCredentials;
  getAccessToken(): Promise<{ token?: string }>;
  requestDeviceAuthorization(
    options: {
      scope: string;
      code_challenge: string;
      code_challenge_method: string;
    },
    fetchOpts?: { signal?: AbortSignal },
  ): Promise<DeviceAuthorizationResponse>;
  pollDeviceToken(
    options: {
      device_code: string;
      code_verifier: string;
    },
    fetchOpts?: { signal?: AbortSignal },
  ): Promise<DeviceTokenResponse>;
  refreshAccessToken(): Promise<TokenRefreshResponse>;
}

/**
 * Qwen OAuth2 client implementation
 *
 * 日本語
 * Qwen OAuth2 クライアントの実装。
 * 【補足】credentials はこのインスタンスのメモリ上の認証情報。ただし有効なトークンの取得は
 * 常に SharedTokenManager（プロセス内シングルトン＋ファイルロック）を経由させ、状態の不整合を防ぐ。
 */
export class QwenOAuth2Client implements IQwenOAuth2Client {
  private credentials: QwenCredentials = {};
  private sharedManager: SharedTokenManager;

  constructor() {
    this.sharedManager = SharedTokenManager.getInstance();
  }

  setCredentials(credentials: QwenCredentials): void {
    this.credentials = credentials;
  }

  getCredentials(): QwenCredentials {
    return this.credentials;
  }

  async getAccessToken(): Promise<{ token?: string }> {
    try {
      // Always use shared manager for consistency - this prevents race conditions
      // between local credential state and shared state
      //
      // 日本語
      // 一貫性のため常に共有マネージャーを使う。これにより、ローカルの認証情報の状態と
      // 共有状態の間の競合状態（race condition）を防ぐ。
      const credentials = await this.sharedManager.getValidCredentials(this);
      return { token: credentials.access_token };
    } catch (error) {
      debugLogger.warn(
        'Failed to get access token from shared manager:',
        error,
      );

      // Don't use fallback to local credentials to prevent race conditions
      // All token management should go through SharedTokenManager for consistency
      // This ensures single source of truth and prevents cross-session issues
      //
      // 日本語
      // 競合状態を防ぐため、ローカルの認証情報へはフォールバックしない。
      // 一貫性のため、トークン管理はすべて SharedTokenManager を経由させる。
      // これにより信頼できる唯一の情報源（single source of truth）が保たれ、セッションをまたぐ問題を防ぐ。
      return { token: undefined };
    }
  }

  // 【補足】デバイスフローの第 1 段階: デバイスコードエンドポイントへ client_id・scope・PKCE チャレンジを POST し、
  // device_code / user_code / 認可 URL を受け取る。HTTP エラーや OAuth エラー応答の場合は例外を投げる。
  // x-request-id には毎回ランダムな UUID を付け、サーバー側でリクエストを追跡できるようにする。
  async requestDeviceAuthorization(
    options: {
      scope: string;
      code_challenge: string;
      code_challenge_method: string;
    },
    fetchOpts?: { signal?: AbortSignal },
  ): Promise<DeviceAuthorizationResponse> {
    const bodyData = {
      client_id: QWEN_OAUTH_CLIENT_ID,
      scope: options.scope,
      code_challenge: options.code_challenge,
      code_challenge_method: options.code_challenge_method,
    };

    const response = await fetch(QWEN_OAUTH_DEVICE_CODE_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'x-request-id': randomUUID(),
      },
      body: objectToUrlEncoded(bodyData),
      // PR #4255 — daemon device-flow registry passes its
      // `cancelController.signal` so dispose / cancel during a slow
      // device-authorization request actually aborts the in-flight
      // socket immediately. Pre-existing CLI callers omit it; the
      // optional shape preserves backward compatibility.
      //
      // 日本語
      // PR #4255 — daemon のデバイスフロー・レジストリは自身の `cancelController.signal` を渡す。
      // これにより、遅いデバイス認可リクエストの最中に破棄・キャンセルされた場合、
      // 送信中のソケットを即座に中断できる。既存の CLI 呼び出し元は省略しており、
      // 任意引数の形にすることで後方互換性を保っている。
      ...(fetchOpts?.signal ? { signal: fetchOpts.signal } : {}),
    });

    if (!response.ok) {
      const errorData = await response.text();
      throw new Error(
        `Device authorization failed: ${response.status} ${response.statusText}. Response: ${errorData}`,
      );
    }

    const result = (await response.json()) as DeviceAuthorizationResponse;
    // PR #4255 fold-in 9 review thread #12: do NOT log the full
    // result. `device_code` is an RFC 8628 bearer-equivalent
    // credential — anyone holding it within the grant's lifetime
    // can complete the token exchange. The daemon device-flow
    // registry's `BrandedSecret` keeps `device_code` out of HTTP
    // bodies / events / logs, but a debug-mode `console.log(result)`
    // here would write the raw `device_code` to stderr / journald,
    // bypassing the entire redaction layer. Log only the
    // operationally-useful timing fields (size + presence of error
    // envelope + lifetimes); secrets stay in memory.
    //
    // 日本語
    // PR #4255 fold-in 9 のレビュースレッド #12: 結果全体をログに出してはならない。
    // `device_code` は RFC 8628 においてベアラー相当の認証情報であり、グラントの有効期間内であれば
    // それを持つ誰でもトークン交換を完了できてしまう。daemon のデバイスフロー・レジストリの `BrandedSecret` は
    // `device_code` を HTTP 本文・イベント・ログから除外しているが、ここでデバッグ用に `console.log(result)` すると
    // 生の `device_code` が stderr / journald に書かれ、秘匿化の層全体をすり抜けてしまう。
    // 運用上役立つタイミング系の項目（サイズ、エラーの有無、有効期間）だけをログに出し、秘密はメモリ内に留める。
    if (isDeviceAuthorizationSuccess(result)) {
      debugLogger.debug('Device authorization result (sanitized):', {
        ok: true,
        expires_in: result.expires_in,
      });
    } else {
      const errorData = result as ErrorData;
      debugLogger.debug('Device authorization result (sanitized):', {
        ok: false,
        error: errorData?.error,
      });
    }

    // Check if the response indicates success
    // 応答が成功を示しているか確認する
    if (!isDeviceAuthorizationSuccess(result)) {
      const errorData = result as ErrorData;
      throw new Error(
        `Device authorization failed: ${errorData?.error || 'Unknown error'} - ${errorData?.error_description || 'No details provided'}`,
      );
    }

    return result;
  }

  // 【補足】デバイスフローの第 2 段階: トークンエンドポイントへ device_code と PKCE の code_verifier を送り、
  // ユーザーがブラウザで承認したかを問い合わせる（1 回分の問い合わせ。ループは authWithQwenDeviceFlow 側）。
  // 戻り値: 承認済みならトークン、未承認なら { status: 'pending' }（slow_down なら slowDown: true も付く）。
  // それ以外の OAuth エラー（access_denied, expired_token 等）は QwenOAuthPollError を投げる。
  async pollDeviceToken(
    options: {
      device_code: string;
      code_verifier: string;
    },
    fetchOpts?: { signal?: AbortSignal },
  ): Promise<DeviceTokenResponse> {
    const bodyData = {
      grant_type: QWEN_OAUTH_GRANT_TYPE,
      client_id: QWEN_OAUTH_CLIENT_ID,
      device_code: options.device_code,
      code_verifier: options.code_verifier,
    };

    const response = await fetch(QWEN_OAUTH_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: objectToUrlEncoded(bodyData),
      // PR #4255 — daemon device-flow registry passes its per-entry
      // `cancelController.signal` so cancel() / dispose() during a
      // slow IdP response actually aborts the in-flight socket
      // instead of waiting for the upstream timeout.
      //
      // 日本語
      // PR #4255 — daemon のデバイスフロー・レジストリはエントリごとの `cancelController.signal` を渡す。
      // これにより、IdP（認証サーバー）の応答が遅い最中の cancel() / dispose() で、
      // 上流のタイムアウトを待たずに送信中のソケットを実際に中断できる。
      ...(fetchOpts?.signal ? { signal: fetchOpts.signal } : {}),
    });

    if (!response.ok) {
      // Read response body as text first (can only be read once)
      // まず応答本文をテキストとして読む（本文は 1 回しか読めないため）
      const responseText = await response.text();

      // Try to parse as JSON to check for OAuth RFC 8628 standard errors
      // OAuth RFC 8628 の標準エラーを確認するため JSON としてパースを試みる
      let errorData: ErrorData | null = null;
      try {
        errorData = JSON.parse(responseText) as ErrorData;
      } catch (_parseError) {
        // If JSON parsing fails, use text response
        // JSON パースに失敗したら、テキストの応答をそのまま使う
        // 【補足】status を後付けしたエラーにし、呼び出し側が HTTP ステータス（429 等）で分岐できるようにする。
        const error = new Error(
          `Device token poll failed: ${response.status} ${response.statusText}. Response: ${responseText}`,
        );
        (error as Error & { status?: number }).status = response.status;
        throw error;
      }

      // According to OAuth RFC 8628, handle standard polling responses
      // OAuth RFC 8628 に従い、標準的なポーリング応答を処理する
      if (
        response.status === 400 &&
        errorData.error === 'authorization_pending'
      ) {
        // User has not yet approved the authorization request. Continue polling.
        // ユーザーがまだ認可要求を承認していない。ポーリングを続ける。
        return { status: 'pending' } as DeviceTokenPendingData;
      }

      if (response.status === 429 && errorData.error === 'slow_down') {
        // Client is polling too frequently. Return pending with slowDown flag.
        // クライアントのポーリングが頻繁すぎる。slowDown フラグ付きの保留中応答を返す。
        return {
          status: 'pending',
          slowDown: true,
        } as DeviceTokenPendingData;
      }

      // Handle other 400 errors (access_denied, expired_token, etc.) as real errors
      // その他の 400 エラー（access_denied, expired_token など）は本当のエラーとして扱う

      // For other errors, throw a typed `QwenOAuthPollError` so
      // downstream callers (PR #4255 device-flow registry) can branch
      // on `instanceof` + structured fields instead of substring-
      // matching the message text. The message format is preserved
      // for log-readers + any pre-existing substring matchers.
      //
      // 日本語
      // その他のエラーでは型付きの `QwenOAuthPollError` を投げる。これにより下流の呼び出し元
      // （PR #4255 のデバイスフロー・レジストリ）は、メッセージの部分一致ではなく `instanceof` と
      // 構造化フィールドで分岐できる。メッセージ形式はログを読む人や既存の部分一致処理のために維持している。
      throw new QwenOAuthPollError({
        oauthError: errorData.error,
        description: errorData.error_description,
        status: response.status,
      });
    }

    return (await response.json()) as DeviceTokenResponse;
  }

  // 【補足】リフレッシュトークンを使って新しいアクセストークンを取得する（grant_type=refresh_token）。
  // 処理の流れ:
  //   1. combineAbortSignals で 30 秒のタイムアウト付き AbortSignal を作る（cleanup でタイマーを必ず解除）。
  //   2. POST が失敗（通信エラー・タイムアウト）したら、タイムアウトか否かを区別したエラーにする。
  //   3. 400/401 はリフレッシュトークン失効とみなし、認証情報ファイルを削除して CredentialsClearRequiredError を投げる。
  //   4. 成功時は新しいトークンでメモリ上の credentials を更新する（expiry_date = 現在時刻 + expires_in 秒）。
  //      新しいリフレッシュトークンが返らなければ既存のものを引き継ぐ。
  // ファイルへの保存はここでは行わず、呼び出し元の SharedTokenManager が担当する。
  async refreshAccessToken(): Promise<TokenRefreshResponse> {
    if (!this.credentials.refresh_token) {
      throw new Error('No refresh token available');
    }

    const bodyData = {
      grant_type: 'refresh_token',
      refresh_token: this.credentials.refresh_token,
      client_id: QWEN_OAUTH_CLIENT_ID,
    };

    const { signal, cleanup } = combineAbortSignals([], {
      timeoutMs: QWEN_OAUTH_REFRESH_TIMEOUT_MS,
    });
    debugLogger.debug('Refreshing access token...');

    try {
      let response: Response;
      try {
        response = await fetch(QWEN_OAUTH_TOKEN_ENDPOINT, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: objectToUrlEncoded(bodyData),
          signal,
        });
      } catch (error) {
        throw createTokenRefreshNetworkError(error, signal.aborted);
      }

      if (!response.ok) {
        let errorData: string;
        try {
          errorData = await response.text();
        } catch (error) {
          throw createTokenRefreshNetworkError(error, signal.aborted);
        }
        // Handle 400/401 errors which indicate refresh token expiry or invalidity
        // リフレッシュトークンの期限切れまたは無効を示す 400/401 エラーを処理する
        if (response.status === 400 || response.status === 401) {
          await clearQwenCredentials();
          throw new CredentialsClearRequiredError(
            "Refresh token expired or invalid. Please use '/auth' to re-authenticate.",
            { status: response.status, response: errorData },
          );
        }
        throw new Error(
          `Token refresh failed: ${response.status} ${response.statusText}. Response: ${errorData}`,
        );
      }

      let responseText: string;
      try {
        responseText = await response.text();
      } catch (error) {
        throw createTokenRefreshNetworkError(error, signal.aborted);
      }

      let responseData: TokenRefreshResponse;
      try {
        responseData = JSON.parse(responseText) as TokenRefreshResponse;
      } catch {
        throw new Error(
          `Qwen OAuth refresh returned invalid JSON: ${responseText || '(empty response body)'}`,
        );
      }

      // Check if the response indicates success
      // 応答が成功を示しているか確認する
      if (isErrorResponse(responseData)) {
        const errorData = responseData as ErrorData;
        throw new Error(
          `Token refresh failed: ${errorData?.error || 'Unknown error'} - ${errorData?.error_description || 'No details provided'}`,
        );
      }

      // Handle successful response
      // 成功応答を処理する
      const tokenData = responseData as TokenRefreshData;
      const tokens: QwenCredentials = {
        access_token: tokenData.access_token,
        token_type: tokenData.token_type,
        // Use new refresh token if provided, otherwise preserve existing one
        // 新しいリフレッシュトークンがあればそれを使い、無ければ既存のものを保持する
        refresh_token:
          tokenData.refresh_token || this.credentials.refresh_token,
        resource_url: tokenData.resource_url, // Include resource_url if provided （resource_url があれば含める）
        expiry_date: Date.now() + tokenData.expires_in * 1000,
      };

      this.setCredentials(tokens);

      // Note: File caching is now handled by SharedTokenManager
      // to prevent cross-session token invalidation issues
      //
      // 日本語
      // 注意: ファイルへのキャッシュは現在 SharedTokenManager が担当する。
      // セッション間でトークンが無効化される問題を防ぐため。

      return responseData;
    } finally {
      cleanup();
    }
  }
}

// 【補足】認証 UI に送るイベント名。AuthUri は認可 URL・コードの表示依頼、AuthProgress は進行状況
// （success / error / timeout / rate_limit 等）、AuthCancel は UI 側からのキャンセル要求（逆方向）。
// 受信側の例: packages/cli/src/ui/hooks/useQwenAuth.ts（TUI のログイン状態）、packages/cli/src/acp-integration/acpAgent.ts。
export enum QwenOAuth2Event {
  AuthUri = 'auth-uri',
  AuthProgress = 'auth-progress',
  AuthCancel = 'auth-cancel',
}

/**
 * Authentication result types to distinguish different failure reasons
 *
 * 日本語
 * 失敗理由を区別するための認証結果の型。
 * 【補足】success をキーにした判別可能ユニオン（discriminated union）。`if (!result.success)` の後では
 * TypeScript が reason / message を持つ側の型に自動で絞り込む。
 */
export type AuthResult =
  | { success: true }
  | {
      success: false;
      reason: 'timeout' | 'cancelled' | 'error' | 'rate_limit';
      message?: string; // Detailed error message for better error reporting （より良いエラー報告のための詳細メッセージ）
    };

/**
 * Global event emitter instance for QwenOAuth2 authentication events
 *
 * 日本語
 * QwenOAuth2 の認証イベント用のグローバルなイベントエミッター（EventEmitter）インスタンス。
 * 【補足】Node.js の EventEmitter は Java の Observer / リスナーパターンに相当する。モジュール単位のシングルトン。
 */
export const qwenOAuth2Events = new EventEmitter();

// 【補足】Qwen OAuth クライアントを取得する入口。手順:
//   1. SharedTokenManager.getValidCredentials() でキャッシュ（メモリ / oauth_creds.json）から有効な認証情報を得る。
//      期限切れ間近なら内部で自動更新される。成功すればそのクライアントを返す。
//   2. 失敗した場合、原因（リフレッシュトークン無し、更新失敗、ネットワークエラー）をログに出す。
//   3. requireCachedCredentials が true（起動時の初期認証や /model でのモデル切り替えなど、対話的ログインをしてはいけない場面）ならエラー。
//   4. それ以外はデバイスフロー（authWithQwenDeviceFlow）で対話的にログインし、失敗時は理由別のメッセージで例外を投げる。
// 呼び出し元: packages/core/src/core/contentGenerator.ts の createContentGenerator()。
export async function getQwenOAuthClient(
  config: Config,
  options?: { requireCachedCredentials?: boolean },
): Promise<QwenOAuth2Client> {
  const client = new QwenOAuth2Client();

  // Use shared token manager to get valid credentials with cross-session synchronization
  // セッション間で同期された有効な認証情報を得るため、共有トークンマネージャーを使う
  const sharedManager = SharedTokenManager.getInstance();

  try {
    // Try to get valid credentials from shared cache first
    // まず共有キャッシュから有効な認証情報の取得を試みる
    const credentials = await sharedManager.getValidCredentials(client);
    client.setCredentials(credentials);
    return client;
  } catch (error: unknown) {
    // Handle specific token manager errors
    // トークンマネージャー固有のエラーを処理する
    if (error instanceof TokenManagerError) {
      switch (error.type) {
        case TokenError.NO_REFRESH_TOKEN:
          debugLogger.debug(
            'No refresh token available, proceeding with device flow',
          );
          break;
        case TokenError.REFRESH_FAILED:
          debugLogger.debug(
            'Token refresh failed, proceeding with device flow',
          );
          break;
        case TokenError.NETWORK_ERROR:
          debugLogger.warn(
            'Network error during token refresh, trying device flow',
          );
          break;
        default:
          debugLogger.warn('Token manager error:', (error as Error).message);
      }
    }

    if (options?.requireCachedCredentials) {
      throw new Error(
        'Qwen OAuth credentials expired. Please use /auth to re-authenticate with qwen-oauth.',
      );
    }

    // If we couldn't obtain valid credentials via SharedTokenManager, fall back to
    // interactive device authorization (unless explicitly forbidden above).
    //
    // 日本語
    // SharedTokenManager で有効な認証情報を得られなかった場合は、
    // 対話的なデバイス認可にフォールバックする（上で明示的に禁止された場合を除く）。
    const result = await authWithQwenDeviceFlow(client, config);
    if (!result.success) {
      // Only emit timeout event if the failure reason is actually timeout
      // Other error types (401, 429, etc.) have already emitted their specific events
      //
      // 日本語
      // 失敗理由が本当にタイムアウトの場合だけタイムアウトイベントを発行する。
      // その他のエラー種別（401, 429 など）は既にそれぞれ固有のイベントを発行済み。
      if (result.reason === 'timeout') {
        qwenOAuth2Events.emit(
          QwenOAuth2Event.AuthProgress,
          'timeout',
          'Authentication timed out. Please try again or select a different authentication method.',
        );
      }

      // Use detailed error message if available, otherwise use default based on reason
      // 詳細なエラーメッセージがあればそれを使い、無ければ理由に応じた既定のメッセージを使う
      // 【補足】`(() => { ... })()` は即時実行関数（IIFE）。switch の結果を式として使うための書き方。
      const errorMessage =
        result.message ||
        (() => {
          switch (result.reason) {
            case 'timeout':
              return 'Qwen OAuth authentication timed out';
            case 'cancelled':
              return 'Qwen OAuth authentication was cancelled by user';
            case 'rate_limit':
              return 'Too many request for Qwen OAuth authentication, please try again later.';
            case 'error':
            default:
              return 'Qwen OAuth authentication failed';
          }
        })();

      throw new Error(errorMessage);
    }

    return client;
  }
}

/**
 * Displays the OAuth device authorization URL to the user.
 *
 * When the terminal supports OSC 8 hyperlinks the URL is emitted as a single
 * clickable link, which stays one copy/click unit even when it wraps (e.g.
 * over SSH). Otherwise it falls back to a fixed-width ASCII box.
 *
 * Writes to `out` (default `process.stderr`) so the auth URL is always visible
 * to users, especially in non-interactive mode. Using stderr prevents
 * corruption of structured JSON output (which goes to stdout) and follows the
 * standard Unix convention of user-facing messages to stderr. `out` is
 * injectable for testing.
 *
 * 日本語
 * OAuth デバイス認可の URL をユーザーに表示する。
 *
 * 端末が OSC 8 ハイパーリンク（端末上のクリック可能リンクのエスケープシーケンス）に対応していれば、
 * URL を 1 つのクリック可能なリンクとして出力する。これは（SSH 越しなどで）折り返されても
 * 1 つのコピー / クリック単位のまま保たれる。対応していなければ固定幅の ASCII ボックスにフォールバックする。
 *
 * `out`（既定は `process.stderr`）に書き込むので、特に非対話モードでも認証 URL が必ずユーザーに見える。
 * stderr を使うことで（stdout に出る）構造化 JSON 出力を壊さず、ユーザー向けメッセージは stderr に出すという
 * Unix の標準的な慣習にも従う。`out` はテストのために差し替え可能。
 */
export function showFallbackMessage(
  verificationUriComplete: string,
  out: NodeJS.WriteStream = process.stderr,
): void {
  const title = 'Qwen OAuth Device Authorization';
  const url = verificationUriComplete;

  // When the terminal supports OSC 8 hyperlinks, emit the URL as a single
  // clickable link. Unlike the fixed-width ASCII box below, an OSC 8 envelope
  // survives line-wrapping (e.g. over SSH), so the URL stays one copy/click
  // unit instead of being split across lines and reassembled by hand.
  //
  // 日本語
  // 端末が OSC 8 ハイパーリンクに対応していれば、URL を 1 つのクリック可能なリンクとして出力する。
  // 下の固定幅 ASCII ボックスと違い、OSC 8 の囲みは（SSH 越しなどの）折り返しにも耐えるため、
  // URL が複数行に分割されて手で繋ぎ直す必要がなく、1 つのコピー / クリック単位のまま保たれる。
  if (
    supportsHyperlinks(out) &&
    (url.startsWith('https://') || url.startsWith('http://'))
  ) {
    out.write('\n' + title + '\n');
    out.write('Please visit the following URL in your browser to authorize:\n');
    out.write(osc8Hyperlink(url) + '\n');
    out.write('Waiting for authorization to complete...\n\n');
    return;
  }

  const minWidth = 70;
  const maxWidth = 80;
  const boxWidth = Math.min(Math.max(title.length + 4, minWidth), maxWidth);

  // Calculate the width needed for the box (account for padding)
  // ボックスに必要な幅を計算する（余白を考慮）
  const contentWidth = boxWidth - 4; // Subtract 2 spaces and 2 border chars （空白 2 文字と枠線 2 文字を引く）

  // Helper to wrap text to fit within box width
  // ボックス幅に収まるようテキストを折り返すヘルパー
  const wrapText = (text: string, width: number): string[] => {
    // For URLs, break at any character if too long
    // URL は長すぎる場合、任意の文字位置で区切る
    if (text.startsWith('http://') || text.startsWith('https://')) {
      const lines: string[] = [];
      for (let i = 0; i < text.length; i += width) {
        lines.push(text.substring(i, i + width));
      }
      return lines;
    }

    // For regular text, break at word boundaries
    // 通常のテキストは単語の区切りで折り返す
    const words = text.split(' ');
    const lines: string[] = [];
    let currentLine = '';

    for (const word of words) {
      if (currentLine.length + word.length + 1 <= width) {
        currentLine += (currentLine ? ' ' : '') + word;
      } else {
        if (currentLine) {
          lines.push(currentLine);
        }
        currentLine = word.length > width ? word.substring(0, width) : word;
      }
    }
    if (currentLine) {
      lines.push(currentLine);
    }
    return lines;
  };

  // Build the box borders with title centered in top border
  // Format: +--- Title ---+
  //
  // 日本語
  // 上辺の中央にタイトルを置いたボックスの枠線を組み立てる
  // 形式: +--- Title ---+
  const titleWithSpaces = ' ' + title + ' ';
  const totalDashes = boxWidth - 2 - titleWithSpaces.length; // Subtract corners and title （角とタイトルの分を引く）
  const leftDashes = Math.floor(totalDashes / 2);
  const rightDashes = totalDashes - leftDashes;
  const topBorder =
    '+' +
    '-'.repeat(leftDashes) +
    titleWithSpaces +
    '-'.repeat(rightDashes) +
    '+';
  const emptyLine = '|' + ' '.repeat(boxWidth - 2) + '|';
  const bottomBorder = '+' + '-'.repeat(boxWidth - 2) + '+';

  // Build content lines
  // 本文の行を組み立てる
  const instructionLines = wrapText(
    'Please visit the following URL in your browser to authorize:',
    contentWidth,
  );
  const urlLines = wrapText(url, contentWidth);
  const waitingLine = 'Waiting for authorization to complete...';

  // Write the box
  // ボックスを書き出す
  out.write('\n' + topBorder + '\n');
  out.write(emptyLine + '\n');

  // Write instructions
  // 案内文を書き出す
  for (const line of instructionLines) {
    out.write('| ' + line + ' '.repeat(contentWidth - line.length) + ' |\n');
  }

  out.write(emptyLine + '\n');

  // Write URL
  // URL を書き出す
  for (const line of urlLines) {
    out.write('| ' + line + ' '.repeat(contentWidth - line.length) + ' |\n');
  }

  out.write(emptyLine + '\n');

  // Write waiting message
  // 待機メッセージを書き出す
  out.write(
    '| ' + waitingLine + ' '.repeat(contentWidth - waitingLine.length) + ' |\n',
  );

  out.write(emptyLine + '\n');
  out.write(bottomBorder + '\n\n');
}

// 【補足】デバイス認可フロー本体（対話的ログイン）。手順:
//   1. AuthCancel イベントを購読し、UI からのキャンセルを isCancelled フラグで受け取る。
//   2. PKCE の verifier / challenge を生成し、requestDeviceAuthorization() で device_code・user_code・認可 URL を得る。
//   3. 認可 URL（トラッキングクエリ付き）を AuthUri イベントで UI に通知。ブラウザ起動が抑止されているか非対話モードなら
//      showFallbackMessage() で stderr に URL を表示し、抑止されていなければブラウザを開く。
//   4. 有効期限（expires_in）内で pollDeviceToken() を繰り返す（既定 2 秒間隔）。
//      - 成功: 認証情報を oauth_creds.json に保存して { success: true }
//      - 保留中: slow_down なら間隔を 1.5 倍（上限 10 秒）にし、100ms ごとにキャンセルを確認しながら待つ
//      - エラー: 401（デバイスコード失効）・429（レート制限）・保存失敗は即終了、その他は待って再試行
//   5. 試行回数を使い切ればタイムアウトを返す。
// 例外は投げず AuthResult（成功 / 失敗理由）で返す。finally でキャンセルのリスナーを必ず解除する。
// 【補足】maxAttempts は初期間隔 2 秒で計算するため、slow_down で間隔が延びると実時間は expires_in を超えうる。
async function authWithQwenDeviceFlow(
  client: QwenOAuth2Client,
  config: Config,
): Promise<AuthResult> {
  let isCancelled = false;

  // Set up cancellation listener
  // キャンセルのリスナーを設定する（once なので 1 回発火したら自動解除）
  const cancelHandler = () => {
    isCancelled = true;
  };
  qwenOAuth2Events.once(QwenOAuth2Event.AuthCancel, cancelHandler);

  // Helper to check cancellation and return appropriate result
  // キャンセルを確認し、適切な結果を返すヘルパー（キャンセルされていなければ null）
  const checkCancellation = (): AuthResult | null => {
    if (!isCancelled) {
      return null;
    }
    const message = 'Authentication cancelled by user.';
    debugLogger.debug('\n' + message);
    qwenOAuth2Events.emit(QwenOAuth2Event.AuthProgress, 'error', message);
    return { success: false, reason: 'cancelled', message };
  };

  // Helper to emit auth progress events
  // 認証の進行状況イベントを発行するヘルパー
  const emitAuthProgress = (
    status: 'polling' | 'success' | 'error' | 'timeout' | 'rate_limit',
    message: string,
  ): void => {
    qwenOAuth2Events.emit(QwenOAuth2Event.AuthProgress, status, message);
  };

  // Helper to handle browser launch with error handling
  // エラー処理付きでブラウザを起動するヘルパー（失敗しても URL を手動で開くよう案内するだけで続行する）
  // 【補足】openBrowserSecurely はコマンドインジェクションを避けて安全にブラウザを開くユーティリティ。
  const launchBrowser = async (url: string): Promise<void> => {
    try {
      await openBrowserSecurely(url);
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      debugLogger.warn(`Failed to open browser automatically: ${errorMessage}`);
      debugLogger.info(`Please open this URL manually: ${url}`);
    }
  };
  try {
    // Generate PKCE code verifier and challenge
    // PKCE のコード検証子とチャレンジを生成する
    const { code_verifier, code_challenge } = generatePKCEPair();

    // Request device authorization
    // デバイス認可を要求する
    const deviceAuth = await client.requestDeviceAuthorization({
      scope: QWEN_OAUTH_SCOPE,
      code_challenge,
      code_challenge_method: 'S256',
    });

    // Ensure we have a successful authorization response
    // 認可応答が成功であることを確認する
    if (!isDeviceAuthorizationSuccess(deviceAuth)) {
      const errorData = deviceAuth as ErrorData;
      throw new Error(
        `Device authorization failed: ${errorData?.error || 'Unknown error'} - ${errorData?.error_description || 'No details provided'}`,
      );
    }

    // Emit device authorization event for UI integration immediately
    // UI 連携のため、デバイス認可イベントを直ちに発行する
    const authorizationUrl = withQwenChatTracking(
      deviceAuth.verification_uri_complete,
      'cli',
    );
    qwenOAuth2Events.emit(QwenOAuth2Event.AuthUri, {
      ...deviceAuth,
      verification_uri: withQwenChatTracking(
        deviceAuth.verification_uri,
        'cli',
      ),
      verification_uri_complete: authorizationUrl,
    });

    if (config.isBrowserLaunchSuppressed() || !config.isInteractive()) {
      showFallbackMessage(authorizationUrl);
    }

    // Try to open browser if not suppressed
    // 抑止されていなければブラウザを開く
    if (!config.isBrowserLaunchSuppressed()) {
      await launchBrowser(authorizationUrl);
    }

    emitAuthProgress('polling', 'Waiting for authorization...');
    debugLogger.debug('Waiting for authorization...\n');

    // Poll for the token
    // トークンをポーリングする
    let pollInterval = 2000; // 2 seconds, can be increased if slow_down is received （2 秒。slow_down を受けたら延ばす）
    const maxAttempts = Math.ceil(
      deviceAuth.expires_in / (pollInterval / 1000),
    );

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      // Check if authentication was cancelled
      // 認証がキャンセルされたか確認する
      const cancellationResult = checkCancellation();
      if (cancellationResult) {
        return cancellationResult;
      }

      try {
        debugLogger.debug('polling for token...');
        const tokenResponse = await client.pollDeviceToken({
          device_code: deviceAuth.device_code,
          code_verifier,
        });

        // Check if the response is successful and contains token data
        // 応答が成功でトークンデータを含むか確認する
        if (isDeviceTokenSuccess(tokenResponse)) {
          const tokenData = tokenResponse as DeviceTokenData;

          // Convert to QwenCredentials format
          // QwenCredentials の形式に変換する
          const credentials: QwenCredentials = {
            access_token: tokenData.access_token!, // Safe to assert as non-null due to isDeviceTokenSuccess check （isDeviceTokenSuccess で確認済みなので非 null と断言してよい）
            refresh_token: tokenData.refresh_token || undefined,
            token_type: tokenData.token_type,
            resource_url: tokenData.resource_url,
            expiry_date: tokenData.expires_in
              ? Date.now() + tokenData.expires_in * 1000
              : undefined,
          };

          client.setCredentials(credentials);

          // Cache the new tokens. `cacheQwenCredentials` itself folds
          // in `SharedTokenManager.clearCache()` (PR #4255 review D1) so
          // we no longer need a paired call here — the previous explicit
          // post-cache clear was a duplicate that fired clearCache twice
          // on the success path.
          //
          // 日本語
          // 新しいトークンをキャッシュする。`cacheQwenCredentials` 自体が
          // `SharedTokenManager.clearCache()` を内包している（PR #4255 レビュー D1）ため、
          // ここで対になる呼び出しはもう不要。以前の明示的なキャッシュ後のクリアは重複で、
          // 成功経路で clearCache が 2 回呼ばれていた。
          await cacheQwenCredentials(credentials);

          emitAuthProgress(
            'success',
            'Authentication successful! Access token obtained.',
          );

          debugLogger.debug(
            'Authentication successful! Access token obtained.',
          );
          return { success: true };
        }

        // Check if the response is pending
        // 応答が保留中か確認する
        if (isDeviceTokenPending(tokenResponse)) {
          const pendingData = tokenResponse as DeviceTokenPendingData;

          // Handle slow_down error by increasing poll interval
          // slow_down エラーにはポーリング間隔を延ばして対応する
          if (pendingData.slowDown) {
            pollInterval = Math.min(pollInterval * 1.5, 10000); // Increase by 50%, max 10 seconds （50% 増やし、上限は 10 秒）
            debugLogger.debug(
              `\nServer requested to slow down, increasing poll interval to ${pollInterval}ms'`,
            );
          } else {
            pollInterval = 2000; // Reset to default interval （既定の間隔に戻す）
          }

          emitAuthProgress(
            'polling',
            `Polling... (attempt ${attempt + 1}/${maxAttempts})`,
          );

          // Wait with cancellation check every 100ms
          // 100ms ごとにキャンセルを確認しながら待つ
          // 【補足】単純な setTimeout で pollInterval 待つと、その間のキャンセルに即応できないため、
          // setInterval で細かく刻んで isCancelled を確認している。
          await new Promise<void>((resolve) => {
            const checkInterval = 100; // Check every 100ms （100ms ごとに確認）
            let elapsedTime = 0;

            const intervalId = setInterval(() => {
              elapsedTime += checkInterval;

              // Check for cancellation during wait
              // 待機中のキャンセルを確認する
              if (isCancelled) {
                clearInterval(intervalId);
                resolve();
                return;
              }

              // Complete wait when interval is reached
              // 間隔に達したら待機を終える
              if (elapsedTime >= pollInterval) {
                clearInterval(intervalId);
                resolve();
                return;
              }
            }, checkInterval);
          });

          // Check for cancellation after waiting
          // 待機後にキャンセルを確認する
          const cancellationResult = checkCancellation();
          if (cancellationResult) {
            return cancellationResult;
          }

          continue;
        }

        // Handle error response
        // エラー応答を処理する
        if (isErrorResponse(tokenResponse)) {
          const errorData = tokenResponse as ErrorData;
          throw new Error(
            `Token polling failed: ${errorData?.error || 'Unknown error'} - ${errorData?.error_description || 'No details provided'}`,
          );
        }
      } catch (error: unknown) {
        // Extract error information
        // エラー情報を取り出す
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        const statusCode =
          error instanceof Error
            ? (error as Error & { status?: number }).status
            : null;

        // Helper function to handle error and stop polling
        // エラーを処理してポーリングを停止するヘルパー関数
        const handleError = (
          reason: 'error' | 'rate_limit',
          message: string,
          eventType: 'error' | 'rate_limit' = 'error',
        ): AuthResult => {
          emitAuthProgress(eventType, message);
          return { success: false, reason, message };
        };

        // Check for cancellation first
        // まずキャンセルを確認する
        const cancellationResult = checkCancellation();
        if (cancellationResult) {
          return cancellationResult;
        }

        // Handle credential caching failures - stop polling immediately
        // 認証情報の保存失敗を処理する — 直ちにポーリングを停止する
        if (errorMessage.includes('Failed to cache credentials')) {
          return handleError('error', errorMessage);
        }

        // Handle 401 Unauthorized - device code expired or invalid
        // 401 Unauthorized を処理する — デバイスコードが期限切れまたは無効
        if (errorMessage.includes('401') || statusCode === 401) {
          return handleError(
            'error',
            'Device code expired or invalid, please restart the authorization process.',
          );
        }

        // Handle 429 Too Many Requests - rate limiting
        // 429 Too Many Requests を処理する — レート制限
        if (errorMessage.includes('429') || statusCode === 429) {
          return handleError(
            'rate_limit',
            'Too many requests. The server is rate limiting our requests. Please select a different authentication method or try again later.',
            'rate_limit',
          );
        }

        const message = `Error polling for token: ${errorMessage}`;
        emitAuthProgress('error', message);

        await new Promise((resolve) => setTimeout(resolve, pollInterval));
      }
    }

    const timeoutMessage = 'Authorization timeout, please restart the process.';
    emitAuthProgress('timeout', timeoutMessage);
    return { success: false, reason: 'timeout', message: timeoutMessage };
  } catch (error: unknown) {
    const fullErrorMessage = formatFetchErrorForUser(error, {
      url: QWEN_OAUTH_BASE_URL,
    });
    const message = `Device authorization flow failed: ${fullErrorMessage}`;

    emitAuthProgress('error', message);
    return { success: false, reason: 'error', message };
  } finally {
    // Clean up event listener
    // イベントリスナーを後始末する（once で未発火のまま残ったリスナーを解除し、リークを防ぐ）
    qwenOAuth2Events.off(QwenOAuth2Event.AuthCancel, cancelHandler);
  }
}

// PR 21 (#4175 Wave 4): exported so the `qwen serve` device-flow registry can
// persist credentials acquired through the daemon's HTTP route. Mode 0o600
// matches opencode's `auth.json` to keep tokens unreadable by other users on
// shared hosts. The constant is exported so tests/auditors can assert intent
// rather than re-deriving it from a raw octal literal.
//
// 日本語
// PR 21（#4175 Wave 4）: `qwen serve` のデバイスフロー・レジストリが、daemon の HTTP ルート経由で
// 取得した認証情報を永続化できるよう export している。モード 0o600（所有者のみ読み書き可）は
// opencode の `auth.json` と同じで、共有ホスト上の他ユーザーがトークンを読めないようにする。
// 定数を export しているのは、テストや監査者が生の 8 進数リテラルから導出し直すのではなく、
// 意図そのものを検証できるようにするため。
export const QWEN_CREDENTIAL_FILE_MODE = 0o600;

// 【補足】認証情報を ~/.qwen/oauth_creds.json に安全に保存する。
// 一時ファイルに 0o600 で書く → chmod で念押し → rename で本来のファイル名に原子的に置き換える、の順で行い、
// 保存後に SharedTokenManager のメモリキャッシュを無効化する。EACCES などのファイルエラーは
// 「Failed to cache credentials: ...」というメッセージの Error に変換する（authWithQwenDeviceFlow はこの文字列で判定する）。
// 呼び出し元: authWithQwenDeviceFlow()、packages/cli/src/serve/auth/qwen-device-flow-provider.ts など。
export async function cacheQwenCredentials(
  credentials: QwenCredentials,
  opts?: { signal?: AbortSignal },
) {
  const filePath = getQwenCachedCredentialPath();
  try {
    await fs.mkdir(path.dirname(filePath), { recursive: true });

    const credString = JSON.stringify(credentials, null, 2);
    // PR #4255 round-11 #2 (gpt-5.5 review): atomic write with
    // permission hardening BEFORE the secret payload becomes
    // accessible at the canonical filename. The earlier shape was
    //   1. fs.writeFile(filePath, creds, {mode: 0o600})  ← creates
    //      with 0o600 OR retains existing broader perms
    //   2. fs.chmod(filePath, 0o600)                     ← post-hoc
    //      tightening
    // which left a window where, if `oauth_creds.json` already
    // existed with broader perms (operator pre-creation, prior
    // version's looser write), the freshly-written tokens were
    // momentarily readable by other principals before the chmod
    // closed the gap. A chmod failure on POSIX previously degraded
    // to a warning while the broadly-readable tokens stayed.
    //
    // New shape: write to a temp file (created with 0o600 atomically
    // via the `mode` flag — which DOES apply on creation since the
    // path didn't exist), verify perms, then `rename` over the
    // canonical filename. `fs.rename` is atomic on POSIX (within a
    // filesystem) and on Windows. The canonical filename never
    // contains the new tokens until they're already at 0o600.
    //
    // PR #4255 fold-in 3 (#10): `signal` threading is preserved —
    // both `writeFile` AND the temp-file path honor the registry's
    // persist-timeout + cancelController.
    //
    // 日本語
    // PR #4255 round-11 #2（gpt-5.5 のレビュー）: 秘密のデータが正規のファイル名で読めるようになる「前に」
    // 権限を強化する原子的書き込み。以前の形は
    //   1. fs.writeFile(filePath, creds, {mode: 0o600})  ← 0o600 で作成、または既存のより広い権限を維持
    //   2. fs.chmod(filePath, 0o600)                     ← 事後的に権限を絞る
    // で、`oauth_creds.json` がより広い権限で既に存在していた場合（運用者による事前作成、旧バージョンの緩い書き込み）、
    // chmod で塞がれるまでの一瞬、書き込んだばかりのトークンが他の主体から読める隙間があった。
    // また POSIX で chmod が失敗しても警告に格下げされ、誰でも読めるトークンが残っていた。
    //
    // 新しい形: 一時ファイルに書き込み（パスが存在しないので `mode` 指定が作成時に確実に適用され、0o600 で原子的に作られる）、
    // 権限を確認してから正規のファイル名へ `rename` する。`fs.rename` は POSIX（同一ファイルシステム内）でも
    // Windows でも原子的。正規のファイル名は、新しいトークンが既に 0o600 になるまでそれを含まない。
    //
    // PR #4255 fold-in 3（#10）: `signal` の受け渡しは維持している —
    // `writeFile` も一時ファイル経路も、レジストリの永続化タイムアウトと cancelController に従う。
    // 【補足】一時ファイル名に pid と UUID を含め、複数プロセスの同時書き込みでも衝突しないようにしている。
    const tempPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
    try {
      await fs.writeFile(tempPath, credString, {
        mode: QWEN_CREDENTIAL_FILE_MODE,
        ...(opts?.signal ? { signal: opts.signal } : {}),
      });
      // Defensive: if the platform ignored `mode` on creation
      // (some Windows FSes), explicit chmod tightens the temp BEFORE
      // it's renamed into place. Failure here is a HARD ERROR — we
      // refuse to publish broadly-readable tokens to the canonical
      // path. A non-cooperative FS that can't tighten a 0o600 file
      // shouldn't be serving credentials anyway.
      //
      // 日本語
      // 防御的措置: プラットフォームが作成時の `mode` を無視した場合（一部の Windows のファイルシステム）に備え、
      // rename で配置する前に明示的な chmod で一時ファイルの権限を絞る。ここでの失敗は致命的エラーとし、
      // 誰でも読めるトークンを正規のパスに公開することを拒否する。0o600 に絞れない非協力的なファイルシステムは
      // そもそも認証情報を扱うべきではない。
      try {
        await fs.chmod(tempPath, QWEN_CREDENTIAL_FILE_MODE);
      } catch (chmodErr) {
        if (process.platform !== 'win32') {
          throw new Error(
            `cacheQwenCredentials: refusing to publish credentials — chmod 0o${QWEN_CREDENTIAL_FILE_MODE.toString(8)} on temp file failed: ${
              chmodErr instanceof Error ? chmodErr.message : String(chmodErr)
            }`,
          );
        }
        // Windows: chmod's a no-op on most NTFS volumes; permissions
        // there go through ACLs which we don't manage from here.
        // Surface a debug breadcrumb for operators on exotic Windows
        // filesystems but allow the rename to proceed.
        //
        // 日本語
        // Windows: 多くの NTFS ボリュームでは chmod は何もしない。権限は ACL で管理され、ここからは扱わない。
        // 特殊な Windows ファイルシステムを使う運用者向けにデバッグ用の手掛かりを残しつつ、rename は続行させる。
        debugLogger.warn(
          `cacheQwenCredentials: chmod 0o${QWEN_CREDENTIAL_FILE_MODE.toString(8)} on Windows temp file ${tempPath} failed; relying on NTFS ACL: ${
            chmodErr instanceof Error ? chmodErr.message : String(chmodErr)
          }`,
        );
      }
      // Atomic rename. Replaces any existing file at `filePath` in
      // a single inode swap; readers either see the old creds or
      // the new creds, never a partial mix.
      //
      // 日本語
      // 原子的な rename。`filePath` の既存ファイルを 1 回の inode の入れ替えで置き換えるため、
      // 読み手は古い認証情報か新しい認証情報のどちらかを見ることになり、中途半端に混ざった状態は見えない。
      await fs.rename(tempPath, filePath);
    } catch (writeErr) {
      // Best-effort cleanup of the temp file — if rename succeeded
      // there's nothing to clean (path no longer points anywhere);
      // if it failed there's a leftover .tmp.<pid>.<uuid> file we
      // shouldn't leave on disk. Swallow ENOENT (already-renamed)
      // and any other unlink errors since they're not user-actionable.
      //
      // 日本語
      // 一時ファイルのベストエフォートな後始末 — rename が成功していれば片付けるものはない（パスはもう何も指さない）。
      // 失敗していれば .tmp.<pid>.<uuid> ファイルが残っており、ディスクに放置すべきではない。
      // ENOENT（既に rename 済み）やその他の unlink エラーは、ユーザーが対処できるものではないので握りつぶす。
      try {
        await fs.unlink(tempPath);
      } catch {
        /* best-effort */
        // ベストエフォート（失敗は無視）
      }
      throw writeErr;
    }
    // SharedTokenManager throttles file checks and serves an in-memory cache;
    // without an explicit invalidation a follow-up `getValidCredentials` in
    // the same process can stay on the previous (often empty) cache and
    // re-trigger device auth despite the just-written file. The original
    // device-flow site (L820+L829) paired write+clear; folding the clear
    // here keeps every caller (#4255 daemon device-flow registry included)
    // correct without re-pairing the call.
    //
    // 日本語
    // SharedTokenManager はファイル確認を間引き（throttle）、メモリキャッシュから応答する。
    // 明示的に無効化しないと、同じプロセス内の直後の `getValidCredentials` が以前の（多くは空の）キャッシュに留まり、
    // ファイルを書いたばかりなのに再びデバイス認可を起動してしまう。元々のデバイスフローの箇所（L820+L829）は
    // 書き込みとクリアを対にしていたが、ここにクリアを取り込むことで、すべての呼び出し元
    // （#4255 の daemon デバイスフロー・レジストリを含む）が対の呼び出しなしで正しく動く。
    try {
      SharedTokenManager.getInstance().clearCache();
    } catch (clearErr) {
      // In production, a failed cache clear means subsequent
      // `getValidCredentials` reads in the same process may serve
      // stale (pre-write) credentials until the SharedTokenManager
      // mtime watcher catches up. That's a recoverable degradation
      // (worst case: device auth re-prompts), but the silent swallow
      // it used to be made the symptom invisible. Warn so logs show
      // it. Unit tests stubbing `SharedTokenManager.getInstance()`
      // with a minimal shape will also flow through here — acceptable
      // noise for the production-visibility win.
      //
      // 日本語
      // 本番環境でキャッシュのクリアに失敗すると、同じプロセス内の以降の `getValidCredentials` は、
      // SharedTokenManager の mtime 監視が追いつくまで古い（書き込み前の）認証情報を返しうる。
      // これは回復可能な劣化（最悪でもデバイス認可の再要求）だが、以前のように黙って握りつぶすと症状が見えなかった。
      // ログに出るよう警告する。`SharedTokenManager.getInstance()` を最小限の形でスタブ化した単体テストも
      // ここを通るが、本番での可視性のためなら許容できるノイズである。
      debugLogger.warn(
        `cacheQwenCredentials: SharedTokenManager.clearCache failed; in-process callers may serve stale credentials until the next mtime poll: ${
          clearErr instanceof Error ? clearErr.message : String(clearErr)
        }`,
      );
    }
  } catch (error: unknown) {
    // Handle file system errors (e.g., EACCES permission denied)
    // ファイルシステムのエラーを処理する（例: EACCES 権限拒否）
    const errorMessage = error instanceof Error ? error.message : String(error);
    const errorCode =
      error instanceof Error && 'code' in error
        ? (error as Error & { code?: string }).code
        : undefined;

    if (errorCode === 'EACCES') {
      throw new Error(
        `Failed to cache credentials: Permission denied (EACCES). Current user has no permission to access \`${filePath}\`. Please check permissions.`,
      );
    }

    // Throw error for other file system failures
    // その他のファイルシステム障害でもエラーを投げる
    throw new Error(
      `Failed to cache credentials: error when creating folder \`${path.dirname(filePath)}\` and writing to \`${filePath}\`. ${errorMessage}. Please check permissions.`,
    );
  }
}

/**
 * Clear cached Qwen credentials from disk
 * This is useful when credentials have expired or need to be reset
 *
 * 日本語
 * ディスク上にキャッシュされた Qwen の認証情報を消去する。
 * 認証情報が期限切れの場合やリセットが必要な場合に役立つ。
 * 【補足】ログアウトや refreshAccessToken() の 400/401 時に呼ばれる。失敗しても例外は投げない。
 */
export async function clearQwenCredentials(): Promise<void> {
  try {
    const filePath = getQwenCachedCredentialPath();
    await fs.unlink(filePath);
    debugLogger.debug('Cached Qwen credentials cleared successfully.');
  } catch (error: unknown) {
    // If file doesn't exist or can't be deleted, we consider it cleared
    // ファイルが存在しないか削除できない場合は、消去済みとみなす
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      // File doesn't exist, already cleared
      // ファイルが存在しない＝既に消去済み
      return;
    }
    // Log other errors but don't throw - clearing credentials should be non-critical
    // その他のエラーはログに出すが投げない — 認証情報の消去は致命的であるべきではない
    debugLogger.warn(
      'Warning: Failed to clear cached Qwen credentials:',
      error,
    );
  } finally {
    // Also clear SharedTokenManager in-memory cache to prevent stale credentials
    // from being reused within the same process after the file is removed.
    //
    // 日本語
    // ファイル削除後に同じプロセス内で古い認証情報が再利用されないよう、
    // SharedTokenManager のメモリキャッシュも消去する。
    try {
      SharedTokenManager.getInstance().clearCache();
    } catch {
      // Best-effort; don't fail credential clearing if SharedTokenManager is mocked.
      // ベストエフォート。SharedTokenManager がモック化されていても認証情報の消去を失敗させない。
    }
  }
}

// 【補足】認証情報ファイルのパス（~/.qwen/oauth_creds.json）。Storage.getGlobalQwenDir() はユーザーのグローバル設定ディレクトリ。
function getQwenCachedCredentialPath(): string {
  return path.join(Storage.getGlobalQwenDir(), QWEN_CREDENTIAL_FILENAME);
}

// 【補足】clearQwenCredentials の別名（既存の呼び出し元との互換のためのエクスポート）。
export const clearCachedCredentialFile = clearQwenCredentials;
