/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder（商用版）アカウントのログイン・トークン管理を行うサービス関数群。
// - startQoderDeviceLogin: ブラウザでサインインさせ、完了するまでトークン取得をポーリングする
//   （OAuth のデバイスフロー（device flow）に近い方式）。
// - getQoderAuthStatus: 保存済みトークンの状態（未ログイン / 有効 / 要更新 / 期限切れ）を判定する。
// - ensureQoderAccessToken: 推論 API を呼ぶ前に「使えるアクセストークン」を返す（必要なら自動更新）。
// - refreshQoderAccount: リフレッシュトークンでトークンを更新する（同時実行を 1 回にまとめる）。
// - 主な呼び出し元: qoder/api/client/impl/auth/auth.ts（QoderClient の auth API）。
// - 実際の HTTP 通信は oauth-client.ts、ファイル保存は credential-store.ts が担当する。

import { runLogger } from '../../utils/runLogger.js';
import {
  toQoderAccountSummary,
  type QoderAccountInput,
  type QoderAccountRecord,
  type QoderAccountSummary,
} from './account.js';
import {
  QoderCredentialStore,
  type QoderCredentialStoreOptions,
} from './credential-store.js';
import {
  QoderOAuthClient,
  QoderOAuthError,
  type QoderOAuthRequestOptions,
  type QoderTokenResponse,
  type QoderUserProfile,
} from './oauth-client.js';
import type { QoderAccountRegion } from './regions.js';

// 【補足】ログイン完了を確認するポーリング間隔（1 秒）、ブラウザでのサインイン待ちの上限（5 分）。
// ACCESS_TOKEN_EXPIRY_BUFFER_MS は「期限まで 60 秒を切ったトークンは期限切れ扱い」にする余裕時間で、
// API 呼び出しの途中で期限切れになるのを防ぐ。（`1_000` の `_` は数値の桁区切りで、値は 1000。）
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1_000;
const ACCESS_TOKEN_EXPIRY_BUFFER_MS = 60_000;

// 【補足】認証状態:
// - 'missing'          … アカウント未保存（未ログイン）。
// - 'authenticated'    … アクセストークンがまだ有効。
// - 'refresh_required' … アクセストークンは期限切れ間近/切れだが、リフレッシュトークンで更新できる。
// - 'expired'          … どちらも使えないので再ログインが必要。
export type QoderAuthState =
  | 'missing'
  | 'authenticated'
  | 'refresh_required'
  | 'expired';

export interface QoderAuthStatus {
  readonly region: QoderAccountRegion;
  readonly state: QoderAuthState;
  readonly account?: QoderAccountSummary;
  /** Epoch milliseconds. （UNIX エポックからのミリ秒。アクセストークンの有効期限。） */
  readonly expiresAt?: number;
  /** Whether the stored refresh token can still be used. （保存済みのリフレッシュトークンがまだ使えるかどうか。） */
  readonly canRefresh: boolean;
}

export interface QoderLoginResult {
  readonly region: QoderAccountRegion;
  readonly account: QoderAccountSummary;
}

export interface QoderAccessToken {
  readonly accessToken: string;
  readonly account: QoderAccountSummary;
}

// 【補足】startQoderDeviceLogin() の戻り値。authUrl を UI に表示（またはブラウザで開く）し、
// completion（Promise）を await するとログイン完了を待てる。cancel() で途中中断できる。
export interface QoderDeviceLoginHandle {
  readonly region: QoderAccountRegion;
  readonly authUrl: string;
  /** Epoch milliseconds; the browser sign-in window deadline. （UNIX エポックからのミリ秒。ブラウザでサインインできる期限。） */
  readonly expiresAt: number;
  readonly completion: Promise<QoderLoginResult>;
  cancel(): void;
}

// 【補足】fetchImpl / now / credentialStore などはテストで差し替えるための注入口（依存性注入）。
// 省略時は本物の fetch、Date.now、既定パスの認証情報ファイルが使われる。
export interface QoderAuthServiceOptions {
  readonly credentialStore?: QoderCredentialStore;
  readonly credentialStoreOptions?: QoderCredentialStoreOptions;
  readonly fetchImpl?: typeof fetch;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly clientId?: string;
  readonly requestTimeoutMs?: number;
}

export interface QoderDeviceLoginOptions extends QoderAuthServiceOptions {
  readonly region: QoderAccountRegion;
  readonly signal?: AbortSignal;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
  /** Persist the account when the flow completes; defaults to true. （フロー完了時にアカウントをファイルへ保存するか。既定は true。） */
  readonly persist?: boolean;
}

export interface QoderAuthRequestOptions
  extends QoderAuthServiceOptions,
    Pick<QoderOAuthRequestOptions, 'signal' | 'timeoutMs' | 'fetchImpl'> {}

// 【補足】実行中のトークン更新を「保存ファイルのパス:リージョン」ごとに 1 つだけ保持するモジュール全体の Map。
// リフレッシュトークンは一度使うと無効化される（ローテーション）ことが多いため、
// 複数の API 呼び出しが同時に更新を始めると 2 回目が invalid_grant で失敗してしまう。それを防ぐ仕組み。
const refreshInFlight = new Map<string, Promise<QoderAccountSummary>>();

/**
 * Starts a Qoder browser sign-in. The authorization URL is produced
 * synchronously so callers can render it before polling begins.
 *
 * 日本語
 * Qoder のブラウザサインインを開始する。認可 URL は同期的に生成されるので、
 * 呼び出し側はポーリングが始まる前にその URL を画面に表示できる。
 *
 * 【補足】処理の流れ:
 *   1. OAuth クライアントを作り、createAuthorization() で認可 URL（authUrl）を生成。
 *   2. 内部用の AbortController を作り、呼び出し側の signal とつなぐ（linkAbortSignal）。
 *      呼び出し側の中断と cancel() のどちらでも止まるようにするため。
 *   3. runDeviceLogin() をバックグラウンドで開始（await しない）。その Promise を completion として返す。
 *   4. 成功・失敗どちらでも終了時に呼び出し側 signal のリスナーを外す（メモリリーク防止）。
 */
export function startQoderDeviceLogin(
  options: QoderDeviceLoginOptions,
): QoderDeviceLoginHandle {
  const { region } = options;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const store = resolveStore(options);
  const client = createOAuthClient(region, options);
  const authorization = client.createAuthorization();
  const expiresAt = now() + timeoutMs;
  const controller = new AbortController();
  const detachCallerSignal = linkAbortSignal(options.signal, controller);

  const completion = runDeviceLogin({
    client,
    region,
    authorization,
    expiresAt,
    pollIntervalMs,
    persist: options.persist ?? true,
    store,
    now,
    signal: controller.signal,
  }).then(
    (result) => {
      detachCallerSignal?.();
      return result;
    },
    (error: unknown) => {
      detachCallerSignal?.();
      throw error;
    },
  );

  return {
    region,
    authUrl: authorization.authUrl,
    expiresAt,
    completion,
    cancel() {
      if (!controller.signal.aborted) {
        controller.abort(cancelledError());
      }
    },
  };
}

/**
 * Read-only login-state check. Callers deciding whether to start a browser
 * flow should check this first; `authenticated` and `refresh_required` do not
 * need a new device flow.
 *
 * 日本語
 * 読み取り専用のログイン状態チェック。ブラウザフローを開始すべきか判断する呼び出し側は、
 * まずこれを確認すること。`authenticated` と `refresh_required` なら新たなデバイスフローは不要。
 *
 * 【補足】判定手順:
 *   1. 保存アカウントが無ければ 'missing'。
 *   2. 旧方式の PAT（個人アクセストークン）アカウントでなく、リフレッシュトークンの期限が未設定または未来なら canRefresh=true。
 *   3. アクセストークンの期限が「現在 + 60 秒」より先なら 'authenticated'。
 *   4. それ以外は canRefresh に応じて 'refresh_required' / 'expired'。
 */
export async function getQoderAuthStatus(
  region: QoderAccountRegion,
  options: QoderAuthServiceOptions = {},
): Promise<QoderAuthStatus> {
  const store = resolveStore(options);
  const now = options.now ?? Date.now;
  const account = await readAccount(store, region);
  if (!account) {
    return { region, state: 'missing', canRefresh: false };
  }

  const summary = toQoderAccountSummary(account);
  const canRefresh =
    !isLegacyPatAccount(account) &&
    (account.refreshTokenExpiresAt === undefined ||
      account.refreshTokenExpiresAt > now());

  if (account.expiresAt > now() + ACCESS_TOKEN_EXPIRY_BUFFER_MS) {
    return {
      region,
      state: 'authenticated',
      account: summary,
      expiresAt: account.expiresAt,
      canRefresh,
    };
  }

  return {
    region,
    state: canRefresh ? 'refresh_required' : 'expired',
    account: summary,
    expiresAt: account.expiresAt,
    canRefresh,
  };
}

/**
 * Return a usable access token for a region, refreshing it when needed.
 * Throws `QoderOAuthError('invalid_grant')` when a new sign-in is required.
 *
 * 日本語
 * 指定リージョンで使えるアクセストークンを返す。必要ならトークンを更新する。
 * 新たなサインインが必要な場合は `QoderOAuthError('invalid_grant')` を投げる。
 *
 * 【補足】推論 API などを呼ぶ直前に毎回呼ばれる想定（qoder/api/client/impl/auth/auth.ts 経由）。
 * 状態判定後にファイルを再度読み直しているのは、判定結果（サマリー）にはトークン本体が含まれないため。
 */
export async function ensureQoderAccessToken(
  region: QoderAccountRegion,
  options: QoderAuthRequestOptions = {},
): Promise<QoderAccessToken> {
  const status = await getQoderAuthStatus(region, options);
  if (status.state === 'authenticated') {
    const store = resolveStore(options);
    const account = await readAccount(store, region);
    if (!account) {
      throw authRequiredError(region);
    }
    return {
      accessToken: account.accessToken,
      account: toQoderAccountSummary(account),
    };
  }

  if (status.state === 'refresh_required') {
    const summary = await refreshQoderAccount(region, options);
    const store = resolveStore(options);
    const account = await readAccount(store, region);
    if (!account) {
      throw authRequiredError(region);
    }
    return { accessToken: account.accessToken, account: summary };
  }

  throw authRequiredError(region);
}

/**
 * Rotate the stored refresh/access tokens for one region. Concurrent callers
 * share one in-flight request so the refresh token is not consumed twice.
 *
 * 日本語
 * 指定リージョンの保存済みリフレッシュ/アクセストークンを更新（ローテーション）する。
 * 同時に呼ばれた場合は実行中の 1 つのリクエストを共有し、リフレッシュトークンが二重に消費されないようにする。
 *
 * 【補足】async 関数ではなく Promise を直接返している点に注意。async にすると呼び出しごとに
 * 別の Promise に包まれるが、ここでは同じ Promise を共有することに意味がある。
 * `.finally()` で成功/失敗に関わらず Map から削除するので、失敗後の再試行は新しいリクエストになる。
 */
export function refreshQoderAccount(
  region: QoderAccountRegion,
  options: QoderAuthRequestOptions = {},
): Promise<QoderAccountSummary> {
  const store = resolveStore(options);
  const key = `${store.path}:${region}`;
  const existing = refreshInFlight.get(key);
  if (existing) {
    return existing;
  }

  const pending = performRefresh(region, store, options).finally(() => {
    refreshInFlight.delete(key);
  });
  refreshInFlight.set(key, pending);
  return pending;
}

export async function listQoderAccounts(
  options: QoderAuthServiceOptions = {},
): Promise<Partial<Record<QoderAccountRegion, QoderAccountSummary>>> {
  return resolveStore(options).listSummaries();
}

// 【補足】テスト間でモジュール共有の refreshInFlight が残らないようにリセットする、テスト専用関数。
/** @internal */
export function resetQoderRefreshInFlightForTests(): void {
  refreshInFlight.clear();
}

interface RunDeviceLoginParams {
  client: QoderOAuthClient;
  region: QoderAccountRegion;
  authorization: ReturnType<QoderOAuthClient['createAuthorization']>;
  expiresAt: number;
  pollIntervalMs: number;
  persist: boolean;
  store: QoderCredentialStore;
  now: () => number;
  signal: AbortSignal;
}

// 【補足】ログイン完了までのポーリングループ。各周回で:
//   1. 中断されていれば cancelled エラー、期限切れなら timeout エラーを投げて終了。
//   2. pollToken() でトークン取得を試す。ネットワークエラーはログに残して待機後に再試行。
//      QoderOAuthError（サーバーが明確に拒否した等）は再試行せずそのまま投げる。
//   3. 'pending'（ユーザーがまだブラウザで承認していない）なら待機して次の周回へ。
//   4. 成功したら completeLogin() でユーザー情報を取得・保存して結果を返す。
// `for (;;)` は無限ループ（Java の while (true) と同じ）。
async function runDeviceLogin(
  params: RunDeviceLoginParams,
): Promise<QoderLoginResult> {
  const {
    client,
    region,
    authorization,
    expiresAt,
    pollIntervalMs,
    persist,
    store,
    now,
    signal,
  } = params;

  for (;;) {
    throwIfAborted(signal);
    const remainingMs = expiresAt - now();
    if (remainingMs <= 0) {
      throw new QoderOAuthError(
        'timeout',
        `Qoder sign-in timed out for ${region}.`,
      );
    }

    let result;
    try {
      result = await client.pollToken(authorization, { signal });
    } catch (error) {
      if (signal.aborted) {
        throw toCancelledError(signal);
      }
      if (error instanceof QoderOAuthError) {
        throw error;
      }
      runLogger.debug(
        `[qoder-auth] ${region} poll network error; retrying: ${errorMessage(error)}`,
      );
      await sleep(Math.min(pollIntervalMs, remainingMs), signal);
      continue;
    }

    if (result.kind === 'pending') {
      await sleep(Math.min(pollIntervalMs, remainingMs), signal);
      continue;
    }

    const account = await completeLogin({
      client,
      region,
      token: result.token,
      persist,
      store,
      now,
      signal,
    });
    return { region, account };
  }
}

// 【補足】取得したトークンでユーザー情報（userinfo）を取得し、保存用レコードを組み立てる。
// userinfo の取得失敗は致命的ではない（readUserInfo が undefined を返す）ため、トークン応答に
// 含まれる userId / userName で代替する。表示名は nickName → name → token.userName → userId の順で採用。
// persist=false の場合はファイルに保存せずサマリーだけ返す。
async function completeLogin(params: {
  client: QoderOAuthClient;
  region: QoderAccountRegion;
  token: QoderTokenResponse;
  persist: boolean;
  store: QoderCredentialStore;
  now: () => number;
  signal: AbortSignal;
}): Promise<QoderAccountSummary> {
  const { client, region, token, persist, store, now, signal } = params;
  const userInfo = await readUserInfo(client, token.accessToken, signal);
  const userId = userInfo?.uid || token.userId;
  if (!userId) {
    throw new QoderOAuthError(
      'invalid_response',
      'Qoder sign-in did not return a user id.',
    );
  }

  const account: QoderAccountInput = {
    region,
    userId,
    userName: userInfo?.nickName || userInfo?.name || token.userName || userId,
    ...(userInfo?.email ? { email: userInfo.email } : {}),
    ...(userInfo?.organizationId
      ? { organizationId: userInfo.organizationId }
      : {}),
    ...(userInfo?.organizationName
      ? { organizationName: userInfo.organizationName }
      : {}),
    accessToken: token.accessToken,
    refreshToken: token.refreshToken,
    expiresAt: token.expiresAt,
    ...(token.refreshTokenExpiresAt !== undefined
      ? { refreshTokenExpiresAt: token.refreshTokenExpiresAt }
      : {}),
  };

  if (!persist) {
    const timestamp = now();
    return toQoderAccountSummary({
      ...account,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  }

  return toQoderAccountSummary(await store.upsert(account));
}

async function readUserInfo(
  client: QoderOAuthClient,
  accessToken: string,
  signal: AbortSignal,
): Promise<QoderUserProfile | undefined> {
  try {
    return await client.fetchUserInfo(accessToken, { signal });
  } catch (error) {
    if (signal.aborted) {
      throw toCancelledError(signal);
    }
    runLogger.debug(
      `[qoder-auth] userinfo failed; continuing without profile: ${errorMessage(error)}`,
    );
    return undefined;
  }
}

// 【補足】実際のトークン更新処理（refreshQoderAccount から 1 回だけ呼ばれる）。
// ユーザー情報は既存の値を引き継ぎ、トークン類だけ新しい値に差し替えて保存する。
// サーバーが新しいリフレッシュトークン期限を返さなかった場合は、古い期限を引き継ぐ。
async function performRefresh(
  region: QoderAccountRegion,
  store: QoderCredentialStore,
  options: QoderAuthRequestOptions,
): Promise<QoderAccountSummary> {
  const account = await readAccount(store, region);
  if (!account) {
    throw new QoderOAuthError(
      'invalid_grant',
      `No Qoder account is connected for ${region}.`,
    );
  }
  if (isLegacyPatAccount(account)) {
    throw new QoderOAuthError(
      'invalid_grant',
      'Qoder PAT sign-in is no longer supported. Run /auth and sign in with browser.',
    );
  }

  const client = createOAuthClient(region, options);
  const requestOptions = {
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs !== undefined
      ? { timeoutMs: options.timeoutMs }
      : {}),
  };
  const refreshed = await client.refresh(account.refreshToken, requestOptions);

  const updated: QoderAccountInput = {
    region: account.region,
    userId: account.userId,
    userName: account.userName,
    ...(account.email ? { email: account.email } : {}),
    ...(account.organizationId
      ? { organizationId: account.organizationId }
      : {}),
    ...(account.organizationName
      ? { organizationName: account.organizationName }
      : {}),
    accessToken: refreshed.accessToken,
    refreshToken: refreshed.refreshToken,
    expiresAt: refreshed.expiresAt,
    ...(refreshed.refreshTokenExpiresAt !== undefined
      ? { refreshTokenExpiresAt: refreshed.refreshTokenExpiresAt }
      : account.refreshTokenExpiresAt !== undefined
        ? { refreshTokenExpiresAt: account.refreshTokenExpiresAt }
        : {}),
  };
  return toQoderAccountSummary(await store.upsert(updated));
}

async function readAccount(
  store: QoderCredentialStore,
  region: QoderAccountRegion,
): Promise<QoderAccountRecord | undefined> {
  return store.getAccount(region);
}

// 【補足】旧バージョンで保存された PAT（Personal Access Token）方式のアカウントかを判定する。
// 現在の型には refreshKind が無いため、型を一時的に広げて（交差型でキャスト）古いフィールドを読んでいる。
// PAT アカウントは更新できないので、再ログインを促す。
function isLegacyPatAccount(account: QoderAccountRecord): boolean {
  return (
    (account as QoderAccountRecord & { refreshKind?: unknown }).refreshKind ===
    'pat'
  );
}

function resolveStore(options: QoderAuthServiceOptions): QoderCredentialStore {
  if (options.credentialStore) {
    return options.credentialStore;
  }
  return new QoderCredentialStore({
    ...options.credentialStoreOptions,
    ...(options.now ? { now: options.now } : {}),
  });
}

function createOAuthClient(
  region: QoderAccountRegion,
  options: QoderAuthServiceOptions,
): QoderOAuthClient {
  return new QoderOAuthClient({
    region,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.clientId ? { clientId: options.clientId } : {}),
    ...(options.requestTimeoutMs !== undefined
      ? { requestTimeoutMs: options.requestTimeoutMs }
      : {}),
  });
}

function authRequiredError(region: QoderAccountRegion): QoderOAuthError {
  return new QoderOAuthError(
    'invalid_grant',
    `Qoder sign-in is required for ${region}.`,
  );
}

function cancelledError(): QoderOAuthError {
  return new QoderOAuthError('cancelled', 'Qoder sign-in was cancelled.');
}

// 【補足】呼び出し側の AbortSignal（parent）が中断されたら内部の controller も中断するようにつなぐ。
// 戻り値はリスナーを外すための関数（後始末用）。parent が既に中断済みなら即座に controller を中断する。
function linkAbortSignal(
  parent: AbortSignal | undefined,
  controller: AbortController,
): (() => void) | undefined {
  if (!parent) {
    return undefined;
  }
  if (parent.aborted) {
    controller.abort(toCancelledError(parent));
    return undefined;
  }
  const onAbort = () => controller.abort(toCancelledError(parent));
  parent.addEventListener('abort', onAbort, { once: true });
  return () => parent.removeEventListener('abort', onAbort);
}

// 【補足】中断理由（signal.reason）が既に cancelled の QoderOAuthError ならそれを使い、
// それ以外（呼び出し側が独自の理由で中断した等）は汎用の cancelled エラーに統一する。
function toCancelledError(signal: AbortSignal): QoderOAuthError {
  return signal.reason instanceof QoderOAuthError &&
    signal.reason.code === 'cancelled'
    ? signal.reason
    : cancelledError();
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw toCancelledError(signal);
  }
}

// 【補足】中断可能な待機。setTimeout で ms 待つが、その間に signal が中断されたら
// タイマーを止めて即座に reject する。正常終了時は abort リスナーを外して後始末する。
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(toCancelledError(signal));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(toCancelledError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
