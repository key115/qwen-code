/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder の OAuth（デバイスログイン）用 HTTP エンドポイントを直接叩く低レベルクライアント QoderOAuthClient。
// できること: 認可 URL の生成（PKCE 付き）、ログイン完了のポーリング、ユーザー情報の取得、リフレッシュトークンによる更新。
// 保存やログインの全体制御は auth-service.ts、トークンの自動更新は token-manager.ts が担当し、どちらもこのクラスを使う。
// ログインの流れ（概要）:
// 1. createAuthorization() で verifier（秘密の乱数）と challenge（その SHA-256）を作り、ブラウザで開く authUrl を組み立てる。
// 2. ユーザーがブラウザでアカウントを選んで承認する。
// 3. pollToken() を一定間隔で呼び、承認されるまでは pending、承認後は success（トークン）を受け取る。
//    verifier を知っているのはこの CLI だけなので、第三者が nonce だけでトークンを横取りできない（PKCE の目的）。

import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { composeAbortSignals, proxiedFetch } from '../../utils/fetch.js';
import {
  resolveQoderClientId,
  resolveQoderRegionEndpoints,
  type QoderAccountRegion,
} from './regions.js';

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
// 【補足】サーバーが有効期限を返さなかったときに仮定するアクセストークンの寿命（30 日）。
const DEFAULT_ACCESS_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
// 【補足】ポーリング時、まだユーザーが承認していない場合はサーバーが 404 を返す仕様。エラーではなく「待機中」と解釈する。
const POLL_PENDING_STATUS = 404;
/** Identifies the Qwen Code client on the account-selection page. （アカウント選択ページで Qwen Code クライアントであることを示す値。） */
const QODER_OAUTH_SOURCE_TYPE = 'QwenCode';

// 【補足】OAuth 処理のエラー種別。
// cancelled: ユーザー中断 / timeout: 時間切れ / http: 想定外の HTTP エラー /
// invalid_response: 応答の形が不正 / invalid_grant: リフレッシュトークンが拒否された（再ログインが必要）。
// invalid_grant は authValve.ts で 'auth_required' エラーへの変換に使われる。
export type QoderOAuthErrorCode =
  | 'cancelled'
  | 'timeout'
  | 'http'
  | 'invalid_response'
  | 'invalid_grant';

export class QoderOAuthError extends Error {
  readonly code: QoderOAuthErrorCode;
  readonly status?: number;

  constructor(
    code: QoderOAuthErrorCode,
    message: string,
    options?: { status?: number },
  ) {
    super(message);
    this.name = 'QoderOAuthError';
    this.code = code;
    if (options?.status !== undefined) {
      this.status = options.status;
    }
  }
}

export interface QoderUserProfile {
  readonly uid: string;
  readonly name?: string;
  readonly nickName?: string;
  readonly email?: string;
  readonly organizationId?: string;
  readonly organizationName?: string;
}

export interface QoderTokenResponse {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly userId?: string;
  readonly userName?: string;
  /** Epoch milliseconds. （エポックからのミリ秒。） */
  readonly expiresAt: number;
  /** Epoch milliseconds. （エポックからのミリ秒。） */
  readonly refreshTokenExpiresAt?: number;
}

// 【補足】判別可能なユニオン型（discriminated union）。kind の値で 'pending' か 'success' かを判別し、
// success のときだけ token が存在する。Java の sealed interface + record に近い。
export type QoderDevicePollResult =
  | { readonly kind: 'pending' }
  | { readonly kind: 'success'; readonly token: QoderTokenResponse };

// 【補足】1 回のデバイスログインの状態。nonce はこのログイン試行の識別子、verifier は PKCE の秘密値
// （ポーリング時にサーバーへ渡し、authUrl に含めた challenge と照合される）。
export interface QoderDeviceAuthorization {
  readonly region: QoderAccountRegion;
  readonly nonce: string;
  readonly verifier: string;
  readonly authUrl: string;
}

export interface QoderOAuthRequestOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly env?: NodeJS.ProcessEnv;
}

export interface QoderOAuthClientOptions {
  readonly region: QoderAccountRegion;
  readonly fetchImpl?: typeof fetch;
  readonly env?: NodeJS.ProcessEnv;
  readonly clientId?: string;
  readonly requestTimeoutMs?: number;
}

/**
 * Wire-level client for Qoder OAuth. It only knows the documented HTTP
 * endpoints; persistence and login orchestration live in the auth service.
 *
 * 日本語
 * Qoder OAuth の通信レベルのクライアント。文書化された HTTP エンドポイントだけを知っており、
 * 保存やログインの全体制御は auth service（auth-service.ts）側にある。
 */
export class QoderOAuthClient {
  private readonly region: QoderAccountRegion;
  private readonly fetchImpl: typeof fetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly clientId: string;
  private readonly requestTimeoutMs: number;

  constructor(options: QoderOAuthClientOptions) {
    this.region = options.region;
    this.fetchImpl =
      // 【補足】既定ではプロキシ設定を考慮する proxiedFetch を使う。`as unknown as` は型を強制的に合わせる二段キャスト。
      options.fetchImpl ?? (proxiedFetch as unknown as typeof fetch);
    this.env = options.env ?? process.env;
    this.clientId = options.clientId ?? resolveQoderClientId(this.env);
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  createAuthorization(): QoderDeviceAuthorization {
    const { verifier, challenge } = generatePkce();
    const nonce = randomUUID();
    const authUrl = this.buildAuthUrl(challenge, nonce);
    return { region: this.region, nonce, verifier, authUrl };
  }

  // 【補足】ログイン完了の確認を 1 回行う（繰り返しは呼び出し側 auth-service.ts が担当）。
  // - 404 → pending（未承認）。本文は読まないので cancel して接続を解放する。
  // - その他の非 2xx → http エラー。
  // - 2xx でも token が無ければ pending、refresh_token が無ければ invalid_response。
  // - 有効期限は expires_at（絶対時刻）→ expires_in（秒数）→ 既定 30 日の順で決める。
  async pollToken(
    authorization: Pick<QoderDeviceAuthorization, 'nonce' | 'verifier'>,
    options: QoderOAuthRequestOptions = {},
  ): Promise<QoderDevicePollResult> {
    const endpoints = resolveQoderRegionEndpoints(this.region, this.env);
    const query = new URLSearchParams({
      nonce: authorization.nonce,
      verifier: authorization.verifier,
      challenge_method: 'S256',
    });
    const response = await this.request(
      `${endpoints.openApiBaseUrl}/api/v1/deviceToken/poll?${query.toString()}`,
      { headers: { Accept: 'application/json' } },
      options,
    );

    if (response.status === POLL_PENDING_STATUS) {
      await response.body?.cancel().catch(() => {});
      return { kind: 'pending' };
    }
    if (!response.ok) {
      throw new QoderOAuthError(
        'http',
        `Qoder sign-in failed with HTTP ${response.status} for ${this.region}.`,
        { status: response.status },
      );
    }

    const body = await readJson(response, this.region);
    const accessToken = readString(body, 'token');
    if (!accessToken) {
      return { kind: 'pending' };
    }
    const refreshToken = readString(body, 'refresh_token');
    if (!refreshToken) {
      throw new QoderOAuthError(
        'invalid_response',
        'Qoder sign-in did not return a refresh token.',
      );
    }

    const now = Date.now();
    const userId = readString(body, 'user_id');
    const userName = readString(body, 'user_name');
    const refreshTokenExpiresAt = parseOptionalExpiryMs(
      readString(body, 'refresh_token_expires_at'),
      readNumber(body, 'refresh_token_expires_in'),
      now,
    );

    return {
      kind: 'success',
      token: {
        accessToken,
        refreshToken,
        ...(userId ? { userId } : {}),
        ...(userName ? { userName } : {}),
        expiresAt:
          parseOptionalExpiryMs(
            readString(body, 'expires_at'),
            readNumber(body, 'expires_in'),
            now,
          ) ??
          now + DEFAULT_ACCESS_TOKEN_TTL_MS,
        ...(refreshTokenExpiresAt !== undefined
          ? { refreshTokenExpiresAt }
          : {}),
      },
    };
  }

  // 【補足】アクセストークンでユーザー情報（ID・名前・メール・組織）を取得する。ログイン完了後の表示名などに使う。
  async fetchUserInfo(
    accessToken: string,
    options: QoderOAuthRequestOptions = {},
  ): Promise<QoderUserProfile> {
    const endpoints = resolveQoderRegionEndpoints(this.region, this.env);
    const response = await this.request(
      `${endpoints.openApiBaseUrl}/api/v1/userinfo`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
        },
      },
      options,
    );
    if (!response.ok) {
      throw new QoderOAuthError(
        'http',
        `Qoder userinfo failed with HTTP ${response.status} for ${this.region}.`,
        { status: response.status },
      );
    }
    return mapUserInfo(await readJson(response, this.region));
  }

  // 【補足】リフレッシュトークンで新しいアクセストークンを得る。
  // 400/401 はリフレッシュトークン自体が無効（失効・取り消し）とみなし invalid_grant を投げる（再ログインが必要）。
  // サーバーの実装差に備えて、アクセストークンのキー名は device_token → token → access_token の順に探す。
  // 新しいリフレッシュトークンが返らなければ、手元のものを引き続き使う。
  async refresh(
    refreshToken: string,
    options: QoderOAuthRequestOptions = {},
  ): Promise<QoderTokenResponse> {
    const endpoints = resolveQoderRegionEndpoints(this.region, this.env);
    const response = await this.request(
      `${endpoints.openApiBaseUrl}/api/v1/deviceToken/refresh`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ refresh_token: refreshToken }),
      },
      options,
    );

    if (response.status === 400 || response.status === 401) {
      throw new QoderOAuthError(
        'invalid_grant',
        `Qoder token refresh was rejected for ${this.region}.`,
        { status: response.status },
      );
    }
    if (!response.ok) {
      throw new QoderOAuthError(
        'http',
        `Qoder token refresh failed with HTTP ${response.status} for ${this.region}.`,
        { status: response.status },
      );
    }

    const body = await readJson(response, this.region);
    const accessToken =
      readString(body, 'device_token') ??
      readString(body, 'token') ??
      readString(body, 'access_token');
    if (!accessToken) {
      throw new QoderOAuthError(
        'invalid_response',
        'Qoder token refresh did not return an access token.',
      );
    }

    const now = Date.now();
    const refreshTokenExpiresAt = parseOptionalExpiryMs(
      readString(body, 'refresh_token_expires_at'),
      readNumber(body, 'refresh_token_expires_in'),
      now,
    );
    return {
      accessToken,
      refreshToken: readString(body, 'refresh_token') ?? refreshToken,
      expiresAt:
        parseOptionalExpiryMs(
          readString(body, 'expires_at'),
          readNumber(body, 'expires_in'),
          now,
        ) ??
        now + DEFAULT_ACCESS_TOKEN_TTL_MS,
      ...(refreshTokenExpiresAt !== undefined
        ? { refreshTokenExpiresAt }
        : {}),
    };
  }

  private buildAuthUrl(challenge: string, nonce: string): string {
    const endpoints = resolveQoderRegionEndpoints(this.region, this.env);
    const params = new URLSearchParams({
      sourceType: QODER_OAUTH_SOURCE_TYPE,
      challenge,
      challenge_method: 'S256',
      nonce,
      client_id: this.clientId,
    });
    return `${endpoints.websiteBaseUrl}/device/selectAccounts?${params.toString()}`;
  }

  // 【補足】共通の HTTP 送信。呼び出し元の中断シグナルとタイムアウトを 1 つのシグナルに合成して fetch に渡す。
  // 呼び出し元が中断した場合は、fetch の AbortError ではなく分かりやすい cancelled エラーに置き換える。
  // finally の cleanup() で合成用のイベントリスナー等を解放する。
  private async request(
    url: string,
    init: RequestInit,
    options: QoderOAuthRequestOptions,
  ): Promise<Response> {
    const { signal, cleanup } = composeRequestSignal(
      options.signal,
      options.timeoutMs ?? this.requestTimeoutMs,
    );
    try {
      return await (options.fetchImpl ?? this.fetchImpl)(url, {
        ...init,
        signal,
      });
    } catch (error) {
      if (options.signal?.aborted) {
        throw cancelledError();
      }
      throw error;
    } finally {
      cleanup();
    }
  }
}

// 【補足】中断シグナル（AbortSignal）の合成。AbortSignal.timeout(ms) は指定時間後に自動で中断されるシグナル。
// どちらも無ければ中断されることのないダミーのシグナルを返す。
function composeRequestSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup(): void } {
  const signals: AbortSignal[] = [];
  if (signal) signals.push(signal);
  if (timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs));
  if (signals.length === 0) {
    return { signal: new AbortController().signal, cleanup() {} };
  }
  return composeAbortSignals(signals);
}

function cancelledError(): QoderOAuthError {
  return new QoderOAuthError('cancelled', 'Qoder sign-in was cancelled.');
}

// 【補足】PKCE（Proof Key for Code Exchange）の値を作る。verifier は 32 バイトの乱数、
// challenge は verifier の SHA-256 ハッシュ（S256 方式）。どちらも URL セーフな base64url で表す。
function generatePkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function readJson(
  response: Response,
  region: QoderAccountRegion,
): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new QoderOAuthError(
      'invalid_response',
      `Qoder returned an invalid response for ${region}.`,
    );
  }
}

// 【補足】ユーザー情報 JSON を QoderUserProfile に変換する。サーバーやバージョンによってキー名が揺れる
// （name / username / user_name、snake_case / camelCase、組織情報がネストしているか等）ため、候補を順に探す。
function mapUserInfo(value: unknown): QoderUserProfile {
  if (!isRecord(value)) {
    throw new QoderOAuthError(
      'invalid_response',
      'Qoder userinfo returned an invalid response.',
    );
  }
  const organization = isRecord(value['organization'])
    ? value['organization']
    : undefined;
  const name =
    readString(value, 'name') ??
    readString(value, 'username') ??
    readString(value, 'user_name');
  const nickName =
    readString(value, 'nick_name') ?? readString(value, 'nickName');
  const email = readString(value, 'email');
  const organizationId = resolveOrganizationId(value, organization);
  const organizationName = resolveOrganizationName(value, organization);

  return {
    uid:
      readString(value, 'id') ??
      readString(value, 'user_id') ??
      readString(value, 'uid') ??
      '',
    ...(name ? { name } : {}),
    ...(nickName ? { nickName } : {}),
    ...(email ? { email } : {}),
    ...(organizationId ? { organizationId } : {}),
    ...(organizationName ? { organizationName } : {}),
  };
}

function resolveOrganizationId(
  value: Record<string, unknown>,
  organization: Record<string, unknown> | undefined,
): string | undefined {
  return (
    readString(value, 'organization_id') ??
    readString(value, 'orgId') ??
    (organization
      ? (readString(organization, 'org_id') ??
        readString(organization, 'orgId'))
      : undefined)
  );
}

function resolveOrganizationName(
  value: Record<string, unknown>,
  organization: Record<string, unknown> | undefined,
): string | undefined {
  return (
    readString(value, 'organization_name') ??
    readString(value, 'orgName') ??
    (organization
      ? (readString(organization, 'org_name') ??
        readString(organization, 'orgName'))
      : undefined)
  );
}

// 【補足】有効期限をエポックミリ秒に正規化する。expiresAt は次のどれでも受け付ける:
//   - ミリ秒の数値文字列（1e12 より大きい）
//   - 秒の数値文字列（1e9 より大きい → 1,000 倍する）
//   - 日付文字列（Date.parse できるもの。例: ISO 8601）
// expiresAt が使えなければ、expiresIn（残り秒数）を現在時刻に足す。どちらも無ければ undefined。
function parseOptionalExpiryMs(
  expiresAt: string | undefined,
  expiresIn: number | undefined,
  now: number,
): number | undefined {
  if (expiresAt) {
    const numeric = Number(expiresAt);
    if (Number.isFinite(numeric)) {
      if (numeric > 1e12) return numeric;
      if (numeric > 1e9) return numeric * 1_000;
    }
    const parsed = Date.parse(expiresAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof expiresIn === 'number' && Number.isFinite(expiresIn)) {
    return now + expiresIn * 1_000;
  }
  return undefined;
}

function readString(source: unknown, key: string): string | undefined {
  if (!isRecord(source)) return undefined;
  const value = source[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function readNumber(source: unknown, key: string): number | undefined {
  if (!isRecord(source)) return undefined;
  const value = source[key];
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
