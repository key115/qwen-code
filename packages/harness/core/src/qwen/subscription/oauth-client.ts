/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen 会員サービスの OAuth 2.0 デバイスコードフロー（Device Authorization Grant, RFC 8628）
// を実装する HTTP クライアント。端末にブラウザ入力欄がない CLI 向けの方式で、次の流れになる:
//   1. requestDeviceAuthorization(): デバイスコードとユーザーコードを発行してもらう。
//   2. ユーザーがブラウザで認可ページ（oauth-config.ts の getQwenSubscriptionAuthorizationUrl）を開き承認する。
//   3. pollForToken(): 承認されるまでトークンエンドポイントを定期的に問い合わせ（ポーリング）、トークンを得る。
//   4. 以後は refreshToken() で更新、ログアウト時は revokeToken() で失効させる。
// 主な利用者は session.ts の QwenSubscriptionSession。
// レスポンスは zod（実行時スキーマ検証ライブラリ）で検証し、想定外の形なら 'invalid_response' として扱う。

import { z } from 'zod';

import { delay } from '../../utils/delay.js';
import { composeAbortSignals } from '../../utils/fetch.js';
import { getQwenOAuthConfig } from './oauth-config.js';

// 【補足】各エンドポイントのレスポンススキーマ。z.object(...) で形を宣言し、safeParse で検証する。
// deviceSchema: device/code の応答（expires_in=有効秒数、interval=ポーリング間隔の秒数）。
const deviceSchema = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.string().url(),
  verification_uri_complete: z.string().url(),
  expires_in: z.number().positive().finite(),
  interval: z.number().positive().finite(),
});
const tokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  token_type: z.literal('Bearer'),
  expires_in: z.number().positive().finite(),
  scope: z.string(),
});
const userInfoSchema = z.object({
  sub: z.string().min(1),
  name: z.string(),
  email: z.string(),
  member_type: z.string().min(1),
});
const errorSchema = z.object({
  error: z.string(),
  error_description: z.string().optional(),
});

// 【補足】z.infer<typeof schema> でスキーマから TypeScript の型を自動生成する（型とバリデーションを二重定義しないため）。
// デバイス認可には、発行時刻から計算した絶対的な期限 expiresAt（ミリ秒）を追加している。
export type QwenSubscriptionDeviceAuthorization = z.infer<
  typeof deviceSchema
> & { readonly expiresAt: number };
export type QwenSubscriptionTokens = z.infer<typeof tokenSchema>;
export type QwenSubscriptionUserInfo = z.infer<typeof userInfoSchema>;
// 【補足】どの段階で失敗したかを表す。UI でのエラーメッセージ出し分けやログに使われる。
export type QwenSubscriptionOAuthStage =
  | 'device'
  | 'exchange'
  | 'credentials'
  | 'userinfo'
  | 'refresh'
  | 'revoke'
  | 'cleanup';

// 【補足】OAuth 関連エラー。code=OAuth のエラーコード（'authorization_pending' 等）、status=HTTP ステータス、
// retryAfterMs=Retry-After ヘッダーから求めた待機時間、stage=失敗段階。
// constructor 引数に readonly を付けると、同名のフィールド宣言と代入を兼ねる（パラメータプロパティ）。
export class QwenSubscriptionOAuthError extends Error {
  constructor(
    readonly code: string,
    readonly status?: number,
    readonly description?: string,
    readonly retryAfterMs?: number,
    readonly stage?: QwenSubscriptionOAuthStage,
  ) {
    super(description ? `${code}: ${description}` : code);
    this.name = 'QwenSubscriptionOAuthError';
  }
}

// 【補足】任意の例外を QwenSubscriptionOAuthError に正規化する。
// - 既に QwenSubscriptionOAuthError なら、stage が未設定のときだけ補って作り直す。
// - それ以外はコードを推定する: 資格情報ファイル系の段階 → 'credentials_error'、
//   AbortSignal.timeout による TimeoutError → 'request_timeout'、fetch の TypeError（接続失敗など）→ 'network_error'、
//   その他 → 'operation_failed'。
export function toSubscriptionOAuthError(
  error: unknown,
  stage: QwenSubscriptionOAuthStage,
): QwenSubscriptionOAuthError {
  if (error instanceof QwenSubscriptionOAuthError) {
    return new QwenSubscriptionOAuthError(
      error.code,
      error.status,
      error.description,
      error.retryAfterMs,
      error.stage ?? stage,
    );
  }
  return new QwenSubscriptionOAuthError(
    stage === 'credentials' || stage === 'cleanup'
      ? 'credentials_error'
      : error instanceof Error && error.name === 'TimeoutError'
        ? 'request_timeout'
        : error instanceof TypeError
          ? 'network_error'
          : 'operation_failed',
    undefined,
    error instanceof Error ? error.message : undefined,
    undefined,
    stage,
  );
}

// 【補足】HTTP の Retry-After ヘッダーをミリ秒に変換する。値は「秒数」（例: "30"）か
// 「HTTP 日付」（例: "Wed, 21 Oct 2026 07:28:00 GMT"）のどちらか。過去の日付なら 0、解釈不能なら undefined。
export function retryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  const parsed = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(value) - Date.now();
  return Number.isFinite(parsed) ? Math.max(0, parsed) : undefined;
}

const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Device-code OAuth client for the Qwen membership service.
 *
 * Mirrors the device flow contract: request a code, poll the token endpoint
 * until the browser approves it, refresh rotating pairs, and revoke on
 * sign-out. Errors keep the OAuth code, HTTP status and Retry-After so the
 * UI can distinguish expiry, denial and rate limiting.
 *
 * 日本語
 * Qwen 会員サービス向けのデバイスコード方式 OAuth クライアント。
 *
 * デバイスフローの取り決めに従う: コードを要求し、ブラウザで承認されるまでトークンエンドポイントを
 * ポーリングし、ローテーションするトークンの組を更新し、サインアウト時に失効させる。
 * エラーには OAuth コード・HTTP ステータス・Retry-After を保持し、UI が期限切れ・拒否・
 * レート制限を区別できるようにする。
 */
export class QwenSubscriptionOAuthClient {
  private readonly config = getQwenOAuthConfig();

  // 【補足】全エンドポイント共通の HTTP 呼び出し。
  //   - form があれば POST（application/x-www-form-urlencoded）、なければ GET。
  //   - 呼び出し元の中断シグナルと 30 秒タイムアウトを composeAbortSignals で 1 つに合成する。
  //   - schema が null（revoke のように本文不要）なら成功時に undefined を返す。
  //   - 失敗時は OAuth エラー本文（error / error_description）と Retry-After を拾って例外にする。
  //   - catch では、呼び出し元が中断したならその中断例外をそのまま投げ（signal?.throwIfAborted()）、
  //     それ以外はエンドポイントと grant_type から段階（stage）を決めて正規化する。
  //   - finally で合成シグナルのリスナーを解除する（リーク防止）。
  // ジェネリクス <T> はスキーマが返す型。`undefined as T` は schema=null の場合の型合わせ。
  private async request<T>(
    endpoint: string,
    schema: z.ZodType<T> | null,
    signal?: AbortSignal,
    form?: Record<string, string>,
    accessToken?: string,
  ): Promise<T> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const composed = composeAbortSignals(
      signal ? [signal, timeout] : [timeout],
    );
    try {
      composed.signal.throwIfAborted();
      const response = await fetch(
        `${this.config.baseUrl}/api/oauth/${endpoint}`,
        {
          method: form ? 'POST' : 'GET',
          headers: {
            Accept: 'application/json',
            ...(form
              ? { 'Content-Type': 'application/x-www-form-urlencoded' }
              : {}),
            ...(accessToken
              ? { Authorization: `Bearer ${accessToken}` }
              : {}),
          },
          ...(form ? { body: new URLSearchParams(form).toString() } : {}),
          signal: composed.signal,
        },
      );
      if (response.ok && !schema) return undefined as T;
      const data: unknown = await response.json().catch(() => undefined);
      composed.signal.throwIfAborted();
      if (!response.ok) {
        const parsed = errorSchema.safeParse(data);
        throw new QwenSubscriptionOAuthError(
          parsed.success ? parsed.data.error : 'invalid_response',
          response.status,
          parsed.success ? parsed.data.error_description : undefined,
          retryAfterMs(response.headers.get('Retry-After')),
        );
      }
      const parsed = schema!.safeParse(data);
      if (!parsed.success) {
        throw new QwenSubscriptionOAuthError('invalid_response', response.status);
      }
      return parsed.data;
    } catch (error) {
      signal?.throwIfAborted();
      throw toSubscriptionOAuthError(
        error,
        endpoint === 'device/code'
          ? 'device'
          : endpoint === 'token'
            ? form?.['grant_type'] === 'refresh_token'
              ? 'refresh'
              : 'exchange'
            : endpoint === 'revoke'
              ? 'revoke'
              : 'userinfo',
      );
    } finally {
      composed.cleanup();
    }
  }

  // 【補足】手順 1: デバイスコードを発行してもらう。scope はモデル呼び出しとプロフィール読み取り。
  // 発行時刻を先に記録し、expires_in（秒）から絶対的な期限 expiresAt を計算して付与する。
  async requestDeviceAuthorization(
    signal?: AbortSignal,
  ): Promise<QwenSubscriptionDeviceAuthorization> {
    const issuedAt = Date.now();
    const data = await this.request('device/code', deviceSchema, signal, {
      client_id: this.config.clientId,
      scope: 'model:invoke profile:read',
    });
    return { ...data, expiresAt: issuedAt + data.expires_in * 1000 };
  }

  // 【補足】手順 3: ユーザーがブラウザで承認するまでトークンエンドポイントをポーリングする。
  //   - 'authorization_pending'（まだ承認されていない）→ 通常間隔で再試行。
  //   - 'slow_down'（問い合わせが速すぎる）→ RFC 8628 に従い間隔を 5 秒延ばす。
  //   - 429・5xx・通信エラー・タイムアウト → 一時的な失敗として待ち時間を倍々に延ばす（指数バックオフ、
  //     Retry-After があればそれ以上待つ）。
  //   - それ以外（'access_denied' や 'expired_token' 等）→ フローを終了して例外を投げる。
  // 期限 expiresAt を過ぎたら 'expired_token' で終了する。待機は期限を超えないよう min で切り詰める。
  async pollForToken(
    authorization: QwenSubscriptionDeviceAuthorization,
    signal?: AbortSignal,
  ): Promise<QwenSubscriptionTokens> {
    signal?.throwIfAborted();
    if (Date.now() >= authorization.expiresAt) {
      throw new QwenSubscriptionOAuthError(
        'expired_token',
        undefined,
        undefined,
        undefined,
        'exchange',
      );
    }
    let interval = authorization.interval * 1000;
    let waitMs = interval;
    while (true) {
      signal?.throwIfAborted();
      await delay(
        Math.min(waitMs, Math.max(0, authorization.expiresAt - Date.now())),
        signal,
      );
      if (Date.now() >= authorization.expiresAt) {
        throw new QwenSubscriptionOAuthError(
          'expired_token',
          undefined,
          undefined,
          undefined,
          'exchange',
        );
      }
      try {
        return await this.request('token', tokenSchema, signal, {
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          client_id: this.config.clientId,
          device_code: authorization.device_code,
        });
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof QwenSubscriptionOAuthError)) throw error;
        if (error.status === 400 && error.code === 'authorization_pending') {
          waitMs = interval;
          continue;
        }
        if (error.status === 400 && error.code === 'slow_down') {
          interval += 5000;
          waitMs = interval;
          continue;
        }
        // Transient failures back off; contract violations end the flow.
        // （訳）一時的な失敗なら待ち時間を延ばして再試行し、取り決め違反（想定外の応答）ならフローを終了する。
        if (
          error.status !== 429 &&
          !(error.status && error.status >= 500) &&
          error.code !== 'network_error' &&
          error.code !== 'request_timeout'
        ) {
          throw error;
        }
        waitMs = Math.max(interval, waitMs * 2, error.retryAfterMs ?? 0);
      }
    }
  }

  // 【補足】リフレッシュトークンで新しいトークンの組を取得する。サーバーはリフレッシュトークンも
  // ローテーションする（新しいものが返る）ため、呼び出し側（session.ts）は両方を保存し直す必要がある。
  refreshToken(
    refreshToken: string,
    signal?: AbortSignal,
  ): Promise<QwenSubscriptionTokens> {
    return this.request('token', tokenSchema, signal, {
      grant_type: 'refresh_token',
      client_id: this.config.clientId,
      refresh_token: refreshToken,
    });
  }

  // 【補足】サインアウト時にトークンを失効させる。既定ではリフレッシュトークンを失効させる。
  revokeToken(
    token: string,
    tokenTypeHint: 'refresh_token' | 'access_token' = 'refresh_token',
    signal?: AbortSignal,
  ): Promise<void> {
    return this.request<void>('revoke', null, signal, {
      client_id: this.config.clientId,
      token,
      token_type_hint: tokenTypeHint,
    });
  }

  // 【補足】アクセストークンで利用者情報（ID・名前・メール・会員種別 member_type）を取得する。
  getUserInfo(
    accessToken: string,
    signal?: AbortSignal,
  ): Promise<QwenSubscriptionUserInfo> {
    return this.request(
      'userinfo',
      userInfoSchema,
      signal,
      undefined,
      accessToken,
    );
  }
}
