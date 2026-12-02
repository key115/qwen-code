/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';
import { combineAbortSignals } from '../utils/abortController.js';
import { getQwenOAuthConfig } from './oauth-config.js';

// 【補足】このファイルの役割: Qwen Subscription（有料サブスクリプション）用の OAuth 2.0 HTTP クライアント。
// デバイス認可フロー（Device Authorization Grant, RFC 8628）で「デバイスコード発行 → ユーザーがブラウザで承認 →
// トークンをポーリング取得」を行い、加えてトークン更新（refresh）・失効（revoke）・ユーザー情報取得（userinfo）を提供する。
// このクラス自体は状態（トークン保存）を持たず、純粋に HTTP 通信とレスポンス検証だけを担当する。
// 資格情報ファイルへの保存・ロック・自動リフレッシュは packages/core/src/qwen/subscription-session.ts の
// QwenSubscriptionSession が担当し、このクラスを内部で利用する。
// エラー型 SubscriptionOAuthError は CLI 側（packages/cli/src/ui/auth/use-subscription.ts、
// packages/cli/src/ui/components/ModelDialog.tsx など）でも参照され、code/stage に応じて表示を変える。

// 【補足】以下の zod スキーマはサーバーレスポンスの実行時検証に使う。TypeScript の型は実行時に消えるため
// （Java のようにデシリアライズ時の型チェックが無い）、外部 API の JSON は zod で形を確かめてから使う。
// deviceSchema: デバイス認可エンドポイント（device/code）の応答。user_code をユーザーが入力し、
// verification_uri(_complete) をブラウザで開く。interval はポーリング間隔（秒）、expires_in は有効期限（秒）。
const deviceSchema = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.string().url(),
  verification_uri_complete: z.string().url(),
  expires_in: z.number().positive().finite(),
  interval: z.number().positive().finite(),
});
// 【補足】tokenSchema: token エンドポイントの成功応答。token_type は 'Bearer' 固定（z.literal で厳密一致を要求）。
const tokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  token_type: z.literal('Bearer'),
  expires_in: z.number().positive().finite(),
  scope: z.string(),
});
// 【補足】userInfoSchema: userinfo エンドポイントの応答。member_type はサブスクリプションの会員種別。
const userInfoSchema = z.object({
  sub: z.string().min(1),
  name: z.string(),
  email: z.string(),
  member_type: z.string().min(1),
});
// 【補足】errorSchema: OAuth 標準のエラー応答形式（{ error, error_description }）。
const errorSchema = z.object({
  error: z.string(),
  error_description: z.string().optional(),
});

// 【補足】z.infer<typeof schema> はスキーマから TypeScript 型を自動生成する（スキーマと型の二重定義を避ける）。
// `& { expiresAt }` は交差型（intersection type）で、応答の型に「絶対時刻のミリ秒の期限」を追加している。
// SubscriptionOAuthStage は文字列リテラルのユニオン型（Java の enum に近い）で、エラーがどの段階で起きたかを表す。
export type SubscriptionDeviceAuthorization = z.infer<typeof deviceSchema> & {
  expiresAt: number;
};
export type SubscriptionTokens = z.infer<typeof tokenSchema>;
export type SubscriptionUserInfo = z.infer<typeof userInfoSchema>;
export type SubscriptionOAuthStage =
  | 'device'
  | 'exchange'
  | 'credentials'
  | 'userinfo'
  | 'refresh'
  | 'revoke'
  | 'cleanup';

// 【補足】サブスクリプション OAuth 関連の全エラーを表す例外クラス。
// code: OAuth のエラーコード（'authorization_pending' 等）または内部コード（'network_error' 等）。
// status: HTTP ステータス、retryAfterMs: Retry-After ヘッダー由来の待機時間、stage: 失敗した段階。
// コンストラクタ引数の `readonly` は TypeScript の「パラメータプロパティ」で、同名フィールドの宣言と代入を兼ねる。
export class SubscriptionOAuthError extends Error {
  constructor(
    readonly code: string,
    readonly status?: number,
    readonly description?: string,
    readonly retryAfterMs?: number,
    readonly stage?: SubscriptionOAuthStage,
  ) {
    super(description ? `${code}: ${description}` : code);
    this.name = 'SubscriptionOAuthError';
  }
}

// 【補足】任意の例外を SubscriptionOAuthError に正規化する。
// - 既に SubscriptionOAuthError なら内容を保ったまま、stage が未設定のときだけ引数の stage を補う。
// - それ以外は stage と例外の種類から code を決める:
//   credentials/cleanup 段階 → 'credentials_error'（ファイル操作の失敗）、
//   TimeoutError（AbortSignal.timeout 由来）→ 'request_timeout'、
//   TypeError（fetch のネットワーク失敗は TypeError になる）→ 'network_error'、それ以外 → 'operation_failed'。
// subscription-session.ts の各メソッドからも呼ばれる。
export function subscriptionError(
  error: unknown,
  stage: SubscriptionOAuthStage,
): SubscriptionOAuthError {
  if (error instanceof SubscriptionOAuthError) {
    return new SubscriptionOAuthError(
      error.code,
      error.status,
      error.description,
      error.retryAfterMs,
      error.stage ?? stage,
    );
  }
  return new SubscriptionOAuthError(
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

// 【補足】HTTP の Retry-After ヘッダー値をミリ秒に変換する。
// ヘッダーは「秒数」（例: "120"）か「HTTP 日付」（例: "Wed, 21 Oct 2026 07:28:00 GMT"）のどちらか。
// 数値なら秒→ミリ秒、そうでなければ日付として現在時刻との差を取る。負値は 0 に丸め、解析不能なら undefined。
export function retryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  const delay = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(value) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

// 【補足】中断可能なスリープ。ms 経過で resolve、途中で signal が abort されたらタイマーを解除して reject する。
// タイマー完了時には abort リスナーを外し、リスナーのリーク（積み残し）を防いでいる。
function wait(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// 【補足】サブスクリプション OAuth サーバーとの通信クライアント。config（baseUrl, clientId）は
// oauth-config.ts の getQwenOAuthConfig() から取得する（baseUrl は https://auth.qwen.ai、clientId は 'qwen-code-cli'）。
export class QwenSubscriptionOAuthClient {
  private readonly config = getQwenOAuthConfig();

  // 【補足】全エンドポイント共通の HTTP 呼び出し。
  // 1. 呼び出し元の signal と 30 秒タイムアウトを combineAbortSignals で 1 本に合成する。
  // 2. form があれば application/x-www-form-urlencoded の POST、無ければ GET。accessToken があれば Bearer ヘッダーを付ける。
  // 3. schema が null（revoke のように本文不要）かつ成功なら undefined を返す。
  // 4. 失敗ステータスなら OAuth エラー形式を解析して SubscriptionOAuthError を投げる（Retry-After も保持）。
  // 5. 成功なら schema で検証し、不一致なら 'invalid_response'。
  // catch 節では、呼び出し元自身の中断なら元の中断理由をそのまま投げ（signal?.throwIfAborted()）、
  // それ以外は path と grant_type から stage を決めて subscriptionError で正規化する。
  // `schema!` の `!` は非 null アサーション（ここまで来れば schema は null でないとコンパイラに伝える）。
  private async request<T>(
    path: string,
    schema: z.ZodType<T> | null,
    signal?: AbortSignal,
    form?: Record<string, string>,
    accessToken?: string,
  ): Promise<T> {
    const request = combineAbortSignals([signal], { timeoutMs: 30_000 });
    try {
      request.signal.throwIfAborted();
      const response = await fetch(`${this.config.baseUrl}/api/oauth/${path}`, {
        method: form ? 'POST' : 'GET',
        headers: {
          Accept: 'application/json',
          ...(form
            ? { 'Content-Type': 'application/x-www-form-urlencoded' }
            : {}),
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        },
        ...(form ? { body: new URLSearchParams(form).toString() } : {}),
        signal: request.signal,
      });
      if (response.ok && !schema) return undefined as T;
      const data: unknown = await response.json().catch(() => undefined);
      request.signal.throwIfAborted();
      if (!response.ok) {
        const parsed = errorSchema.safeParse(data);
        throw new SubscriptionOAuthError(
          parsed.success ? parsed.data.error : 'invalid_response',
          response.status,
          parsed.success ? parsed.data.error_description : undefined,
          retryAfterMs(response.headers.get('Retry-After')),
        );
      }
      const parsed = schema!.safeParse(data);
      if (!parsed.success) {
        throw new SubscriptionOAuthError('invalid_response', response.status);
      }
      return parsed.data;
    } catch (error) {
      signal?.throwIfAborted();
      throw subscriptionError(
        error,
        path === 'device/code'
          ? 'device'
          : path === 'token'
            ? form?.['grant_type'] === 'refresh_token'
              ? 'refresh'
              : 'exchange'
            : path === 'revoke'
              ? 'revoke'
              : 'userinfo',
      );
    } finally {
      request.cleanup();
    }
  }

  // 【補足】デバイス認可フローの開始。デバイスコードとユーザーコードを取得し、
  // 相対秒の expires_in を、リクエスト発行時刻基準の絶対時刻 expiresAt（ミリ秒）に変換して返す。
  // スコープ 'model:invoke profile:read' はモデル呼び出しとプロフィール参照の権限。
  async requestDeviceAuthorization(
    signal?: AbortSignal,
  ): Promise<SubscriptionDeviceAuthorization> {
    const issuedAt = Date.now();
    const data = await this.request('device/code', deviceSchema, signal, {
      client_id: this.config.clientId,
      scope: 'model:invoke profile:read',
    });
    return { ...data, expiresAt: issuedAt + data.expires_in * 1000 };
  }

  // 【補足】ユーザーがブラウザで承認するまで token エンドポイントをポーリングする（RFC 8628 準拠）。
  // - 期限（expiresAt）までの残り時間をタイムアウトとするシグナルを合成し、期限切れで自動的に中断する。
  // - 'authorization_pending'（未承認）→ 通常間隔で再試行。
  // - 'slow_down'（ポーリングが速すぎる）→ 間隔を 5 秒延ばす（RFC 8628 の規定どおり）。
  // - 429 / 5xx / ネットワークエラー / タイムアウト → 一時障害として指数バックオフ（delay を倍、Retry-After も考慮）。
  // - それ以外（access_denied 等）→ 即座に失敗。
  // 外側の catch: 呼び出し元の中断はそのまま伝え、期限切れによる中断は 'expired_token' に変換する。
  async pollForToken(
    authorization: SubscriptionDeviceAuthorization,
    signal?: AbortSignal,
  ): Promise<SubscriptionTokens> {
    signal?.throwIfAborted();
    if (Date.now() >= authorization.expiresAt) {
      throw new SubscriptionOAuthError(
        'expired_token',
        undefined,
        undefined,
        undefined,
        'exchange',
      );
    }
    const polling = combineAbortSignals([signal], {
      timeoutMs: authorization.expiresAt - Date.now(),
    });
    let interval = authorization.interval * 1000;
    let delay = interval;
    try {
      while (true) {
        await wait(
          Math.min(delay, authorization.expiresAt - Date.now()),
          polling.signal,
        );
        try {
          return await this.request('token', tokenSchema, polling.signal, {
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            client_id: this.config.clientId,
            device_code: authorization.device_code,
          });
        } catch (error) {
          polling.signal.throwIfAborted();
          if (error instanceof SubscriptionOAuthError) {
            if (
              error.status === 400 &&
              error.code === 'authorization_pending'
            ) {
              delay = interval;
              continue;
            }
            if (error.status === 400 && error.code === 'slow_down') {
              interval += 5000;
              delay = interval;
              continue;
            }
            if (
              error.status !== 429 &&
              !(error.status && error.status >= 500) &&
              error.code !== 'network_error' &&
              error.code !== 'request_timeout'
            ) {
              throw error;
            }
            delay = Math.max(interval, delay * 2, error.retryAfterMs ?? 0);
          } else {
            throw error;
          }
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (polling.signal.aborted || Date.now() >= authorization.expiresAt) {
        throw new SubscriptionOAuthError(
          'expired_token',
          undefined,
          undefined,
          undefined,
          'exchange',
        );
      }
      throw error;
    } finally {
      polling.cleanup();
    }
  }

  // 【補足】リフレッシュトークンで新しいアクセストークンを取得する（grant_type=refresh_token）。
  refreshToken(
    refreshToken: string,
    signal?: AbortSignal,
  ): Promise<SubscriptionTokens> {
    return this.request('token', tokenSchema, signal, {
      grant_type: 'refresh_token',
      client_id: this.config.clientId,
      refresh_token: refreshToken,
    });
  }

  // 【補足】トークンを失効させる（サインアウト時）。応答本文は不要なので schema に null を渡す。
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

  // 【補足】アクセストークンでユーザー情報を取得する（GET、Bearer 認証）。
  getUserInfo(
    accessToken: string,
    signal?: AbortSignal,
  ): Promise<SubscriptionUserInfo> {
    return this.request(
      'userinfo',
      userInfoSchema,
      signal,
      undefined,
      accessToken,
    );
  }
}
