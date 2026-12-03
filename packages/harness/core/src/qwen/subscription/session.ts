/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen 会員ログインの状態を、資格情報ファイル
// （oauth-config.ts の getQwenSubscriptionCredentialsPath()、~/.qwen 相当の配下）に永続化して管理する。
// - サインイン（デバイスコードフロー）、トークンの自動更新（リフレッシュ）、モデル一覧取得、サインアウトを担う。
// - 推論時は provider.ts の QwenSubscriptionProviderConfig.getBearerAsync() → getAccessToken() でトークンを得る。
// - UI からは cli/src/ui/auth/use-subscription.ts、harness/cli/src/ui/auth/AuthDialog.tsx などが signIn()/signOut()/getModels() を呼ぶ。
// 設計上のポイント:
//   1. 複数の CLI プロセスが同じファイルを共有するため、proper-lockfile によるファイルロック（locked()）で読み書きを直列化する。
//   2. 書き込みは一時ファイル＋rename の原子的書き込み（atomicWriteFile）で、途中で落ちても壊れたファイルを残さない。
//   3. ファイル権限は 0600（本人のみ読み書き）、O_NOFOLLOW でシンボリックリンク経由の読み取りを拒否する（セキュリティ）。
//   4. revision（ログインごとの ID）で「途中で別のサインインに置き換わった」ことを検出する。

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  openSync,
  readFileSync,
} from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';

import { lock } from 'proper-lockfile';
import { z } from 'zod';

import { delay } from '../../utils/delay.js';
import { runLogger } from '../../utils/runLogger.js';
import {
  getQwenOAuthConfig,
  getQwenSubscriptionCredentialsPath,
  QWEN_SUBSCRIPTION_BASE_URL,
} from './oauth-config.js';
import {
  QwenSubscriptionOAuthClient,
  QwenSubscriptionOAuthError,
  toSubscriptionOAuthError,
  type QwenSubscriptionDeviceAuthorization,
  type QwenSubscriptionTokens,
  type QwenSubscriptionUserInfo,
} from './oauth-client.js';

// 【補足】資格情報ファイルの形。revision=ログインの識別子、signInAttempt=進行中のサインイン試行 ID、
// baseUrl/clientId=どの OAuth 設定で取得したか（変わったら無効扱い）、models=キャッシュしたモデル一覧、
// tokens=トークンの組（expiresAt は絶対時刻のミリ秒）。サインイン途中は tokens が無い状態もありうる。
const credentialSchema = z.object({
  revision: z.string().min(1),
  signInAttempt: z.string().min(1).optional(),
  baseUrl: z.string(),
  clientId: z.string(),
  models: z.array(z.string().min(1)).optional(),
  tokens: z
    .object({
      access_token: z.string().min(1),
      refresh_token: z.string().min(1),
      token_type: z.literal('Bearer'),
      scope: z.string(),
      expires_in: z.number().positive().finite(),
      expiresAt: z.number().finite(),
    })
    .optional(),
});
type Credentials = z.infer<typeof credentialSchema>;

// 【補足】定数: ファイル権限 0600 / ディレクトリ権限 0700、期限 30 秒前から先行リフレッシュ、
// モデル一覧取得のタイムアウト 5 秒・最大 1MB、ロック取得は 100ms 間隔で最大 350 回（約 35 秒）再試行。
const CREDENTIAL_FILE_MODE = 0o600;
const CREDENTIAL_DIR_MODE = 0o700;
const REFRESH_LEEWAY_MS = 30_000;
const MODELS_TIMEOUT_MS = 5_000;
const MODELS_MAX_BYTES = 1024 * 1024;
const LOCK_RETRIES = 350;
const LOCK_RETRY_DELAY_MS = 100;
export const QWEN_SUBSCRIPTION_SIGNED_OUT_HINT =
  'Your login credentials are no longer valid. Run /auth to sign in again.';

// 【補足】Node.js のシステムエラー（code: 'ENOENT' 等を持つ）かを判定する型ガード。
function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

/**
 * Persisted Qwen membership login.
 *
 * Owns the device sign-in flow, rotating token refresh, the account model
 * catalog and sign-out. Inference reads the access token through
 * `getAccessToken()`; a token rejected with HTTP 401 is passed back so a
 * concurrent refresh in another process is not repeated.
 *
 * 日本語
 * 永続化された Qwen 会員ログイン。
 *
 * デバイス方式のサインインフロー、ローテーションするトークンの更新、アカウントのモデルカタログ、
 * サインアウトを受け持つ。推論は `getAccessToken()` でアクセストークンを読む。HTTP 401 で拒否された
 * トークンは引数で渡し返されるので、別プロセスで並行して行われた更新を重ねて実行せずに済む。
 */
export class QwenSubscriptionSession {
  private readonly config = getQwenOAuthConfig();
  private readonly client = new QwenSubscriptionOAuthClient();

  // 【補足】get アクセサ（Java の getter メソッドをプロパティのように this.filePath で呼べる）。
  // 毎回計算するのは、テスト等で設定ディレクトリが変わっても追従するため【推測】。
  private get filePath(): string {
    return getQwenSubscriptionCredentialsPath();
  }

  // 【補足】ネットワークに触れずにローカルファイルだけで判定する（トークン期限切れでも true になりうる）。
  isSignedIn(): boolean {
    return this.getIdentity() !== undefined;
  }

  /** Last successfully loaded catalog, read without touching the network. （最後に取得できたモデルカタログ。ネットワークには触れずに読む） */
  // 【補足】UI 描画中などで同期的に呼べるよう、ロックなし・同期 I/O で読む。失敗時は空配列。
  getCachedModels(): string[] {
    try {
      const credentials = credentialSchema.parse(
        JSON.parse(readCredentialsSync(this.filePath)),
      );
      return credentials.tokens && this.matches(credentials)
        ? [...(credentials.models ?? [])]
        : [];
    } catch {
      return [];
    }
  }

  /** Local login revision; undefined when no usable token pair is stored. （ローカルのログイン revision。使えるトークンの組が保存されていなければ undefined） */
  getIdentity(): string | undefined {
    try {
      const credentials = credentialSchema.parse(
        JSON.parse(readCredentialsSync(this.filePath)),
      );
      return credentials.tokens && this.matches(credentials)
        ? credentials.revision
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** Fresh device sign-in; the previous account stays active until exchange. （新規のデバイスサインイン。トークン交換が完了するまで以前のアカウントは有効なまま） */
  // 【補足】処理の流れ:
  //   1. ロック内で signInAttempt（今回の試行 ID）をファイルに記録し、デバイスコードを発行してもらう。
  //      既存ログインがあれば tokens を残したまま signInAttempt だけ追記するので、旧アカウントは使い続けられる。
  //   2. onDevice コールバックで UI にユーザーコード／URL を表示させる（ブラウザを開くのは呼び出し側）。
  //   3. ロック外で pollForToken() し、ブラウザでの承認を待つ（長時間かかるのでロックを握らない）。
  //   4. 再度ロックを取り、signInAttempt が自分のものか確認する。別のサインインに上書きされていたら
  //      'session_changed' で中止（後勝ちの競合を防ぐ）。一致すれば新しいトークンで置き換え、ユーザー情報を返す。
  async signIn(
    onDevice: (device: QwenSubscriptionDeviceAuthorization) => void,
    signal?: AbortSignal,
  ): Promise<QwenSubscriptionUserInfo> {
    const signInAttempt = randomUUID();
    const device = await this.locked(async (assertCanCommit) => {
      const previous = await this.read();
      const credentials: Credentials = {
        ...(previous && this.matches(previous)
          ? previous
          : { ...this.config, revision: signInAttempt }),
        signInAttempt,
      };
      await this.write(credentials, assertCanCommit);
      return this.client.requestDeviceAuthorization(signal);
    }, signal);
    signal?.throwIfAborted();
    onDevice(device);
    const tokens = await this.client
      .pollForToken(device, signal)
      .catch((error: unknown) => {
        throw toSubscriptionOAuthError(error, 'exchange');
      });
    const expiresAt = Date.now() + tokens.expires_in * 1000;
    return this.locked(async (assertCanCommit) => {
      const current = await this.read();
      if (current?.signInAttempt !== signInAttempt) {
        throw new QwenSubscriptionOAuthError('session_changed');
      }
      const credentials: Credentials = {
        ...this.config,
        revision: signInAttempt,
        tokens: { ...tokens, expiresAt },
      };
      await this.write(credentials, assertCanCommit);
      return this.client.getUserInfo(tokens.access_token, signal);
    }, signal);
  }

  // 【補足】ログイン中のユーザー情報を取得する（未ログインなら null）。期限間近なら先に更新し、
  // それでも 401 が返ったら 1 回だけ更新して再試行する。refresh() は credentials.tokens を書き換えるので、
  // 再試行時の credentials.tokens!.access_token は新しいトークンになる。
  // `!`（非 null アサーション）は「ここでは undefined でない」とコンパイラに伝える記法（実行時チェックなし）。
  async getUserInfo(
    signal?: AbortSignal,
  ): Promise<QwenSubscriptionUserInfo | null> {
    return this.locked(async (assertCanCommit) => {
      const credentials = await this.read();
      if (!credentials?.tokens || !this.matches(credentials)) return null;
      let refreshed = false;
      const refresh = async () => {
        await this.refresh(credentials, assertCanCommit, signal);
        refreshed = true;
      };
      if (credentials.tokens.expiresAt <= Date.now() + REFRESH_LEEWAY_MS) {
        await refresh();
      }
      try {
        return await this.client.getUserInfo(
          credentials.tokens!.access_token,
          signal,
        );
      } catch (error) {
        if (
          !(error instanceof QwenSubscriptionOAuthError) ||
          error.status !== 401 ||
          refreshed
        ) {
          throw error;
        }
        await refresh();
        return this.client.getUserInfo(credentials.tokens!.access_token, signal);
      }
    }, signal);
  }

  /**
   * Bearer token for inference. `rejectedToken` is the token the gateway
   * refused, letting a concurrent rotation win without a second refresh.
   *
   * 日本語
   * 推論用のベアラートークン。`rejectedToken` はゲートウェイに拒否されたトークンで、
   * 並行して行われたローテーションを優先し、二重に更新しないようにする。
   * 【補足】例: プロセス A と B が同じトークン T1 で 401 を受けた場合、先にロックを取った A が T2 に更新する。
   * B がロックを取ってファイルを読むとトークンは既に T2（≠ rejectedToken=T1）なので、更新せず T2 を返す。
   * リフレッシュトークンはローテーションされるため、二重更新すると古いリフレッシュトークンを使って
   * 失敗（invalid_grant）し、ログアウト扱いになってしまう。それを防ぐ仕組み。
   * 未ログイン時は再ログインを促すメッセージ付きの 'session_changed' を投げる。
   */
  async getAccessToken(
    signal?: AbortSignal,
    rejectedToken?: string,
  ): Promise<string> {
    return this.locked(async (assertCanCommit) => {
      const credentials = await this.read();
      if (!credentials?.tokens || !this.matches(credentials)) {
        throw new QwenSubscriptionOAuthError(
          'session_changed',
          undefined,
          QWEN_SUBSCRIPTION_SIGNED_OUT_HINT,
        );
      }
      if (
        credentials.tokens.expiresAt <= Date.now() + REFRESH_LEEWAY_MS ||
        credentials.tokens.access_token === rejectedToken
      ) {
        await this.refresh(credentials, assertCanCommit, signal);
      }
      return credentials.tokens!.access_token;
    }, signal);
  }

  /** Account model catalog; falls back to the cached list on transport errors. （アカウントのモデルカタログ。通信エラー時はキャッシュした一覧にフォールバックする） */
  // 【補足】処理の流れ:
  //   1. ロック内でトークンを取得（期限間近なら更新）し、revision・トークン・キャッシュをスナップショットとして控える。
  //   2. ロック外で GET /models（通信中にロックを握り続けない）。
  //   3. 401 なら、再ロックして revision が変わっていないか確認し、トークンがまだ同じなら更新して再試行。
  //   4. 成功したらモデル ID を解析し、再ロックしてファイルの models に保存（cached: false）。
  //   5. 失敗時: OAuth 段階付きのエラーや 4xx はそのまま投げる。5xx や通信エラーでキャッシュがあれば
  //      { cached: true } でキャッシュを返す。
  // readCurrent は「途中でサインアウト／別アカウントに切り替わっていないか」を確認しながら最新の資格情報を読む。
  async getModels(
    signal?: AbortSignal,
  ): Promise<{ models: string[]; cached: boolean }> {
    const snapshot = await this.locked(async (assertCanCommit) => {
      const credentials = await this.read();
      if (!credentials?.tokens || !this.matches(credentials)) {
        throw new QwenSubscriptionOAuthError(
          'session_changed',
          undefined,
          QWEN_SUBSCRIPTION_SIGNED_OUT_HINT,
        );
      }
      if (credentials.tokens.expiresAt <= Date.now() + REFRESH_LEEWAY_MS) {
        await this.refresh(credentials, assertCanCommit, signal);
      }
      return {
        revision: credentials.revision,
        token: credentials.tokens!.access_token,
        cachedModels: credentials.models,
      };
    }, signal);

    const readCurrent = async (): Promise<Credentials> => {
      const credentials = await this.read();
      if (
        !credentials?.tokens ||
        !this.matches(credentials) ||
        credentials.revision !== snapshot.revision
      ) {
        throw new QwenSubscriptionOAuthError(
          'session_changed',
          undefined,
          QWEN_SUBSCRIPTION_SIGNED_OUT_HINT,
        );
      }
      return credentials;
    };

    try {
      let response = await this.requestModels(snapshot.token, signal);
      if (response.status === 401) {
        const token = await this.locked(async (assertCanCommit) => {
          const credentials = await readCurrent();
          if (credentials.tokens!.access_token === snapshot.token) {
            await this.refresh(credentials, assertCanCommit, signal);
          }
          return credentials.tokens!.access_token;
        }, signal);
        response = await this.requestModels(token, signal);
      }
      signal?.throwIfAborted();
      if (response.status !== 200) {
        throw new QwenSubscriptionOAuthError(
          'models_request_failed',
          response.status,
        );
      }
      const models = parseModelIds(await response.text());
      if (models.length === 0) {
        throw new QwenSubscriptionOAuthError('models_unavailable');
      }
      await this.locked(async (assertCanCommit) => {
        const credentials = await readCurrent();
        credentials.models = models;
        await this.write(credentials, assertCanCommit);
      }, signal);
      return { models, cached: false };
    } catch (error) {
      signal?.throwIfAborted();
      if (
        error instanceof QwenSubscriptionOAuthError &&
        (error.stage || !error.status || error.status < 500)
      ) {
        throw error;
      }
      if (snapshot.cachedModels?.length) {
        return { models: [...snapshot.cachedModels], cached: true };
      }
      throw error instanceof QwenSubscriptionOAuthError
        ? error
        : new QwenSubscriptionOAuthError('models_unavailable');
    }
  }

  /** Removes local credentials first, then best-effort remote revocation. （先にローカルの資格情報を削除し、その後ベストエフォートでリモートの失効処理を行う） */
  // 【補足】ローカル削除を先にするのは、ネットワーク障害でもサインアウト自体は確実に成立させるため。
  // 失効（revoke）の失敗は警告ログだけで、例外にはしない。
  async signOut(signal?: AbortSignal): Promise<void> {
    const tokens = await this.locked(async (assertCanCommit) => {
      const credentials = await this.read();
      if (credentials && !this.matches(credentials)) return undefined;
      assertCanCommit();
      await fs
        .rm(this.filePath, { force: true })
        .catch((error: unknown) => {
          throw toSubscriptionOAuthError(error, 'cleanup');
        });
      return credentials?.tokens;
    }, signal);
    if (!tokens) return;
    try {
      await this.client.revokeToken(
        tokens.refresh_token,
        'refresh_token',
        signal,
      );
    } catch (error) {
      runLogger.warn(
        `[qwen-subscription] remote sign-out failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  // 【補足】リフレッシュトークンでトークンを更新し、引数の credentials を書き換えてファイルに保存する。
  // 'invalid_grant'（リフレッシュトークンが無効・失効）の場合は回復不能なので資格情報ファイルを削除し、
  // 以後は未ログイン扱いにする（ユーザーは /auth で再ログインが必要）。
  // 呼び出し前提: locked() の中で呼ぶこと（ファイル更新を直列化するため）。
  private async refresh(
    credentials: Credentials,
    assertCanCommit: () => void,
    signal?: AbortSignal,
  ): Promise<void> {
    let tokens: QwenSubscriptionTokens;
    try {
      tokens = await this.client.refreshToken(
        credentials.tokens!.refresh_token,
        signal,
      );
    } catch (error) {
      if (
        error instanceof QwenSubscriptionOAuthError &&
        error.code === 'invalid_grant'
      ) {
        assertCanCommit();
        await fs.rm(this.filePath, { force: true }).catch(() => undefined);
      }
      throw error;
    }
    credentials.tokens = {
      ...tokens,
      expiresAt: Date.now() + tokens.expires_in * 1000,
    };
    await this.write(credentials, assertCanCommit);
  }

  // 【補足】ゲートウェイの GET /models を呼ぶ。redirect: 'error' でリダイレクト先にトークンを送らないようにしている。
  private requestModels(
    token: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    const timeout = AbortSignal.timeout(MODELS_TIMEOUT_MS);
    const composed = composeSignals(signal, timeout);
    return fetch(`${QWEN_SUBSCRIPTION_BASE_URL}/models`, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      redirect: 'error',
      signal: composed.signal,
    }).finally(composed.cleanup);
  }

  // 【補足】ファイルの資格情報が現在の OAuth 設定（サーバー・クライアント ID）で取得したものか。
  // 設定が変わった古いファイルは「ログインしていない」扱いにする。
  private matches(credentials: Credentials): boolean {
    return (
      credentials.baseUrl === this.config.baseUrl &&
      credentials.clientId === this.config.clientId
    );
  }

  // 【補足】資格情報ファイルを非同期に読み、スキーマ検証して返す。ファイルが無ければ null、
  // JSON 破損やスキーマ不一致は 'credentials_error'。`constants.O_NOFOLLOW ?? 0` は
  // O_NOFOLLOW が無い OS（Windows）では 0 を使うためのフォールバック。
  private async read(): Promise<Credentials | null> {
    let file;
    try {
      file = await fs.open(
        this.filePath,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
      );
      let data: unknown;
      try {
        data = JSON.parse(await file.readFile('utf8'));
      } catch (error) {
        if (error instanceof SyntaxError) {
          throw new QwenSubscriptionOAuthError(
            'credentials_error',
            undefined,
            'Invalid Qwen Subscription credentials.',
            undefined,
            'credentials',
          );
        }
        throw error;
      }
      const parsed = credentialSchema.safeParse(data);
      if (!parsed.success) {
        throw new QwenSubscriptionOAuthError(
          'credentials_error',
          undefined,
          'Invalid Qwen Subscription credentials.',
          undefined,
          'credentials',
        );
      }
      return parsed.data;
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return null;
      throw toSubscriptionOAuthError(error, 'credentials');
    } finally {
      await file?.close();
    }
  }

  private write(
    credentials: Credentials,
    assertCanCommit: () => void,
  ): Promise<void> {
    return atomicWriteFile(
      this.filePath,
      JSON.stringify(credentials),
      assertCanCommit,
    );
  }

  // 【補足】資格情報ファイルのプロセス間ロックを取って run を実行する（Java の synchronized を
  // プロセスをまたいで行うイメージ）。
  //   - proper-lockfile の lock() は retries: 0 で即失敗させ、ELOCKED（他プロセスが保持中）なら自前で 100ms 待って再試行。
  //     自前ループにしているのは、待機中も中断シグナル（AbortSignal）に反応できるようにするため。
  //   - stale: 60_000 は、60 秒更新されないロックを「持ち主が死んだ」とみなして奪えるようにする設定。
  //   - run に渡す assertCanCommit は、書き込み直前に「中断されていないか」を確認する関数。中断後に
  //     ファイルを書き換えてしまうのを防ぐ。
  //   - 中断された場合は中断例外をそのまま、それ以外は 'credentials' 段階のエラーに正規化して投げる。
  private async locked<T>(
    run: (assertCanCommit: () => void) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    try {
      signal?.throwIfAborted();
      const directory = path.dirname(this.filePath);
      await fs.mkdir(directory, {
        recursive: true,
        mode: CREDENTIAL_DIR_MODE,
      });
      let release: () => Promise<void>;
      for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted();
        try {
          release = await lock(this.filePath, {
            realpath: false,
            stale: 60_000,
            retries: 0,
          });
          break;
        } catch (error) {
          if (
            !isNodeError(error) ||
            error.code !== 'ELOCKED' ||
            attempt >= LOCK_RETRIES
          ) {
            throw error;
          }
          await delay(LOCK_RETRY_DELAY_MS, signal);
        }
      }
      const assertCanCommit = () => signal?.throwIfAborted();
      try {
        return await run(assertCanCommit);
      } finally {
        await release().catch(() => undefined);
      }
    } catch (error) {
      signal?.throwIfAborted();
      throw toSubscriptionOAuthError(error, 'credentials');
    }
  }
}

// 【補足】呼び出し元の中断シグナルとタイムアウトシグナルを 1 つに合成する。どちらかが発火すると
// 合成側も中断する。cleanup でリスナーを外す（長寿命の signal にリスナーが溜まるのを防ぐ）。
// utils/fetch.ts の composeAbortSignals とほぼ同じ役割のローカル版。
function composeSignals(
  signal: AbortSignal | undefined,
  timeout: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  if (!signal) return { signal: timeout, cleanup: () => undefined };
  const controller = new AbortController();
  const abort = () => controller.abort(timeout.reason);
  const forward = () => controller.abort(signal.reason);
  if (signal.aborted) {
    controller.abort(signal.reason);
  } else if (timeout.aborted) {
    controller.abort(timeout.reason);
  } else {
    signal.addEventListener('abort', forward, { once: true });
    timeout.addEventListener('abort', abort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      signal.removeEventListener('abort', forward);
      timeout.removeEventListener('abort', abort);
    },
  };
}

// 【補足】OpenAI 互換の /models 応答 { data: [{ id: "qwen3.8-max" }, ...] } からモデル ID を取り出す。
// 1MB 超・JSON 不正・形式不正（要素が 1 つでもおかしい）の場合は空配列を返し、呼び出し側で
// 'models_unavailable' やキャッシュへのフォールバックとして扱われる。
// 注意: MODELS_MAX_BYTES と比較しているのはバイト数ではなく文字数（text.length）。
function parseModelIds(text: string): string[] {
  if (text.length > MODELS_MAX_BYTES) return [];
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return [];
  }
  if (
    typeof body !== 'object' ||
    body === null ||
    !Array.isArray((body as { data?: unknown }).data)
  ) {
    return [];
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of (body as { data: unknown[] }).data) {
    if (typeof item !== 'object' || item === null) return [];
    const id = (item as { id?: unknown }).id;
    if (typeof id !== 'string') return [];
    const trimmed = id.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      ids.push(trimmed);
    }
  }
  return ids;
}

// 【補足】原子的なファイル書き込み:
//   1. 一意な名前の一時ファイルを 'wx'（既存なら失敗）・権限 0600 で作成して書き込み、sync でディスクに確定させる。
//   2. assertCanCommit() で中断されていないことを確認する。
//   3. rename で本来のパスに置き換える（同一ファイルシステム内の rename は原子的なので、読む側は新旧どちらかしか見ない）。
//   4. 途中で失敗したら一時ファイルを削除する。
async function atomicWriteFile(
  filePath: string,
  contents: string,
  assertCanCommit: () => void,
): Promise<void> {
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    const handle = await fs.open(temporaryPath, 'wx', CREDENTIAL_FILE_MODE);
    try {
      await handle.writeFile(contents, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    assertCanCommit();
    await fs.rename(temporaryPath, filePath);
    renamed = true;
  } finally {
    if (!renamed) {
      await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    }
  }
}

// 【補足】同期版の読み込み（getCachedModels / getIdentity 用）。O_NOFOLLOW でシンボリックリンクを拒否する。
function readCredentialsSync(filePath: string): string {
  const fd = openSync(
    filePath,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}
