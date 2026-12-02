/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  openSync,
  readFileSync,
  unwatchFile,
  watchFile,
} from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import lockfile from 'proper-lockfile';
import { z } from 'zod';
import { Storage } from '../config/storage.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { isNodeError } from '../utils/errors.js';
import {
  getQwenOAuthConfig,
  QWEN_SUBSCRIPTION_BASE_URL,
} from './oauth-config.js';
import { fetchWithPolicy } from '../utils/fetch.js';
import { subscriptionHttpError } from './subscription-errors.js';
import {
  subscriptionModelIdsSchema,
  subscriptionModelMetadataSchema,
  subscriptionModelsResponseSchema,
  SUBSCRIPTION_MODELS_UNAVAILABLE,
  type SubscriptionModelCatalog,
  type SubscriptionModelMetadata,
} from './subscription-models.js';
import {
  QwenSubscriptionOAuthClient,
  SubscriptionOAuthError,
  subscriptionError,
  type SubscriptionDeviceAuthorization,
  type SubscriptionTokens,
  type SubscriptionUserInfo,
} from './subscription-oauth-client.js';

// 【補足】このファイルの役割: Qwen Subscription のログイン状態（資格情報）を管理するセッションクラス。
// ~/.qwen/subscription_credentials.json にトークン・利用可能モデル一覧・レート制限の待機期限を保存し、
// 複数の CLI プロセスが同時に動いても壊れないよう、ファイルロック（proper-lockfile）と原子的書き込み
// （atomicWriteFile: 一時ファイルに書いて rename）で排他制御する。
// 主な機能: サインイン（デバイス認可フロー）、サインアウト（失効）、アクセストークン取得（期限前の自動リフレッシュ）、
// ユーザー情報取得、モデル一覧取得（失敗時はキャッシュへフォールバック）、資格情報ファイルの変更監視。
// 主な呼び出し元: packages/cli/src/ui/auth/use-subscription.ts、packages/cli/src/ui/auth/activate-subscription.ts、
// packages/cli/src/ui/hooks/use-subscription-command-visibility.ts。HTTP 通信は subscription-oauth-client.ts に委譲する。

// 【補足】資格情報ファイルの形式。
// revision: ログイン世代を表す ID（サインインごとに新しい UUID）。他プロセスで再ログインされたかの検出に使う。
// signInAttempt: 進行中のサインイン試行 ID。ポーリング中に別のサインインが始まったら完了時に検出して破棄する。
// baseUrl/clientId: どの OAuth サーバー設定で取得したか（設定が変わったら無効扱い）。
// models/modelMetadata: 取得済みモデル一覧のキャッシュ。retryAfter: 段階ごとのレート制限解除時刻（ミリ秒）。
const credentialSchema = z.object({
  revision: z.string().min(1),
  signInAttempt: z.string().min(1).optional(),
  baseUrl: z.string(),
  clientId: z.string(),
  models: subscriptionModelIdsSchema.optional(),
  modelMetadata: subscriptionModelMetadataSchema,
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
  retryAfter: z
    .object({
      device: z.number().optional(),
      refresh: z.number().optional(),
      userinfo: z.number().optional(),
    })
    .optional(),
});
type Credentials = z.infer<typeof credentialSchema>;
// 【補足】onChange() でファイル変更をポーリング監視する間隔（ミリ秒）。
const CREDENTIAL_CHECK_INTERVAL_MS = 500;

// 【補足】インスタンスは軽量で状態をほぼ持たず、真の状態は常にファイル側にある（毎回 read() で読み直す）。
// そのため複数インスタンス・複数プロセスから同じログインを共有できる。
export class QwenSubscriptionSession {
  private readonly config = getQwenOAuthConfig();
  private readonly client = new QwenSubscriptionOAuthClient();
  private readonly filePath = path.join(
    Storage.getGlobalQwenDir(),
    'subscription_credentials.json',
  );

  // 【補足】UI 描画中などに同期的に呼べるログイン判定（ロックを取らない軽量版）。
  isSignedIn(): boolean {
    return this.getIdentity() !== undefined;
  }

  // 【補足】ログイン済みなら現在の revision（ログイン世代 ID）を同期的に返す。未ログイン・破損・設定不一致なら undefined。
  // O_NOFOLLOW でシンボリックリンクを辿らない（リンク差し替えによる意図しないファイル読み取りを防ぐセキュリティ対策）。
  // O_NOFOLLOW が無い OS（Windows）では `?? 0` でフラグなしになる。
  getIdentity(): string | undefined {
    let fd: number | undefined;
    try {
      fd = openSync(
        this.filePath,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
      );
      const credentials = credentialSchema.parse(
        JSON.parse(readFileSync(fd, 'utf8')),
      );
      return credentials.tokens && this.matches(credentials)
        ? credentials.revision
        : undefined;
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  // 【補足】資格情報ファイルの変更（他プロセスでのログイン/ログアウト含む）を監視し、listener を呼ぶ。
  // fs.watchFile は stat をポーリングする方式。persistent: false なのでこの監視だけではプロセスを生かし続けない。
  // 戻り値は監視解除関数（React の useEffect のクリーンアップでそのまま返せる形）。
  onChange(listener: () => void): () => void {
    watchFile(
      this.filePath,
      { persistent: false, interval: CREDENTIAL_CHECK_INTERVAL_MS },
      listener,
    );
    return () => unwatchFile(this.filePath, listener);
  }

  // 【補足】資格情報ファイルを非同期で読み、スキーマ検証して返す。ファイルが無ければ null。
  // JSON 破損やスキーマ不一致は 'Invalid Qwen Subscription credentials.' エラーにする（ENOENT 以外は呼び出し元へ伝播）。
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
        if (error instanceof SyntaxError)
          throw new Error('Invalid Qwen Subscription credentials.');
        throw error;
      }
      const parsed = credentialSchema.safeParse(data);
      if (!parsed.success)
        throw new Error('Invalid Qwen Subscription credentials.');
      return parsed.data;
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return null;
      throw error;
    } finally {
      await file?.close();
    }
  }

  // 【補足】保存された資格情報が現在の OAuth 設定（baseUrl, clientId）で取得されたものかを確認する。
  private matches(credentials: Credentials): boolean {
    return (
      credentials.baseUrl === this.config.baseUrl &&
      credentials.clientId === this.config.clientId
    );
  }

  // 【補足】資格情報ファイルのプロセス間ロックを取得して run を実行する（Java の synchronized をプロセス間に拡張したイメージ）。
  // 手順:
  // 1. 親ディレクトリを 0o700（所有者のみ）で作成し、realpath で実パスを得てロック対象パスを決める。
  // 2. lockfile.lock を retries: 0 で試み、ELOCKED（他プロセスが保持中）なら 100ms 待って再試行（最大約 35 秒）。
  //    stale: 60 秒更新されないロックはクラッシュしたプロセスのものとみなして奪える。
  // 3. onCompromised: ロックが奪われた等で無効化されたら記録し、assertCanCommit() で書き込み前に検出する。
  // 4. run には assertCanCommit を渡し、ファイル書き込み直前に「中断されていない・ロックが有効」を確認させる。
  // 5. finally でロック解放。例外は中断ならそのまま、そうでなければ stage='credentials' として正規化する。
  private async locked<T>(
    run: (assertCanCommit: () => void) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    try {
      signal?.throwIfAborted();
      const directory = path.dirname(this.filePath);
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      const lockPath = path.join(
        await fs.realpath(directory),
        path.basename(this.filePath),
      );
      let compromised: Error | undefined;
      let release: () => Promise<void>;
      for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted();
        try {
          release = await lockfile.lock(lockPath, {
            realpath: false,
            stale: 60_000,
            retries: 0,
            onCompromised: (error) => {
              compromised = error;
            },
          });
          break;
        } catch (error) {
          if (
            !isNodeError(error) ||
            error.code !== 'ELOCKED' ||
            attempt >= 350
          ) {
            throw error;
          }
          await delay(100, undefined, { signal });
        }
      }
      const assertCanCommit = () => {
        signal?.throwIfAborted();
        if (compromised) throw compromised;
      };
      try {
        assertCanCommit();
        const result = await run(assertCanCommit);
        assertCanCommit();
        return result;
      } finally {
        await release().catch(() => undefined);
      }
    } catch (error) {
      signal?.throwIfAborted();
      throw subscriptionError(error, 'credentials');
    }
  }

  // 【補足】資格情報を原子的に書き込む。トークンを含むのでパーミッション 0o600（所有者のみ読み書き）を強制し、
  // noFollow でシンボリックリンクをたどらず（リンク先へ書き込まずリンク自体を通常ファイルで置き換える）、
  // 仕込まれたリンク経由でトークンが別の場所へ書かれるのを防ぐ。assertCanCommit は取り消し不能なコミット（rename 等）の直前に呼ばれる。
  private write(
    credentials: Credentials,
    assertCanCommit: () => void,
  ): Promise<void> {
    return atomicWriteFile(this.filePath, JSON.stringify(credentials), {
      mode: 0o600,
      forceMode: true,
      noFollow: true,
      assertCanCommit,
    });
  }

  // 【補足】レート制限（429）のクールダウンをプロセス間で共有するラッパー。
  // - ファイルに保存された retryAfter[stage] がまだ未来なら、サーバーに問い合わせず即 'rate_limited' を投げる。
  // - 実行して 429 + Retry-After が返ったら、解除時刻を資格情報ファイルに保存してから例外を再送出する。
  // これにより別の CLI プロセスや再試行でも無駄なリクエストを送らずに済む。
  private async requestWithCooldown<T>(
    credentials: Credentials,
    stage: 'device' | 'refresh' | 'userinfo',
    assertCanCommit: () => void,
    request: () => Promise<T>,
  ): Promise<T> {
    const retryAfterMs = (credentials.retryAfter?.[stage] ?? 0) - Date.now();
    if (retryAfterMs > 0) {
      throw new SubscriptionOAuthError(
        'rate_limited',
        429,
        undefined,
        retryAfterMs,
        stage,
      );
    }
    try {
      return await request();
    } catch (error) {
      const failure = subscriptionError(error, stage);
      if (failure.status === 429 && failure.retryAfterMs) {
        credentials.retryAfter = {
          ...credentials.retryAfter,
          [stage]: Date.now() + failure.retryAfterMs,
        };
        await this.write(credentials, assertCanCommit);
      }
      throw failure;
    }
  }

  // 【補足】デバイス認可フローでサインインする。onDevice にはユーザーコード・URL を渡し、UI で表示させる。
  // 流れ:
  // 1. ロック中: 既存の資格情報（現在の OAuth 設定と一致すれば保持、そうでなければ新規作成）に signInAttempt を記録して保存し、デバイスコードを取得。
  // 2. ロック外: ユーザーの承認をポーリングで待つ（数分かかり得るのでロックを握ったままにしない）。
  // 3. ロック中: signInAttempt が自分のものか確認（別プロセスが新たにサインインを始めていたら 'session_changed'）。
  //    一致すれば新トークンと revision を保存し、ユーザー情報を取得して返す。
  async signIn(
    onDevice: (device: SubscriptionDeviceAuthorization) => void,
    signal?: AbortSignal,
  ): Promise<SubscriptionUserInfo> {
    // Track the attempt separately so the active login remains usable while polling.
    // 試行は別途追跡し、ポーリング中も現在のログインを使い続けられるようにする。
    const signInAttempt = randomUUID();
    const device = await this.locked(async (assertCanCommit) => {
      const previous = await this.read();
      const credentials = {
        ...(previous && this.matches(previous)
          ? previous
          : { ...this.config, revision: signInAttempt }),
        signInAttempt,
      };
      await this.write(credentials, assertCanCommit);
      return this.requestWithCooldown(
        credentials,
        'device',
        assertCanCommit,
        () => this.client.requestDeviceAuthorization(signal),
      );
    }, signal);
    signal?.throwIfAborted();
    onDevice(device);
    const tokens = await this.client
      .pollForToken(device, signal)
      .catch((error: unknown) => {
        throw subscriptionError(error, 'exchange');
      });
    const expiresAt = Date.now() + tokens.expires_in * 1000;
    return this.locked(async (assertCanCommit) => {
      const current = await this.read();
      if (current?.signInAttempt !== signInAttempt) {
        throw new SubscriptionOAuthError('session_changed');
      }
      const credentials = {
        ...this.config,
        revision: signInAttempt,
        tokens: { ...tokens, expiresAt },
      };
      await this.write(credentials, assertCanCommit);
      return this.requestWithCooldown(
        credentials,
        'userinfo',
        assertCanCommit,
        () => this.client.getUserInfo(tokens.access_token, signal),
      );
    }, signal);
  }

  // 【補足】現在のログインのユーザー情報を取得する。未ログインなら null。
  // 期限 30 秒前を切っていれば先にリフレッシュし、401 が返ったら（まだリフレッシュしていなければ）1 回だけ
  // リフレッシュして再試行する。refreshed フラグで二重リフレッシュを防ぐ。
  async getUserInfo(
    signal?: AbortSignal,
  ): Promise<SubscriptionUserInfo | null> {
    return this.locked(async (assertCanCommit) => {
      const credentials = await this.read();
      if (!credentials?.tokens || !this.matches(credentials)) return null;
      let refreshed = false;
      const refresh = async () => {
        await this.refresh(credentials, assertCanCommit, signal);
        refreshed = true;
      };
      if (credentials.tokens.expiresAt <= Date.now() + 30_000) await refresh();
      try {
        return await this.requestWithCooldown(
          credentials,
          'userinfo',
          assertCanCommit,
          () =>
            this.client.getUserInfo(credentials.tokens!.access_token, signal),
        );
      } catch (error) {
        if (
          !(error instanceof SubscriptionOAuthError) ||
          error.status !== 401 ||
          refreshed
        )
          throw error;
        await refresh();
        return this.requestWithCooldown(
          credentials,
          'userinfo',
          assertCanCommit,
          () =>
            this.client.getUserInfo(credentials.tokens!.access_token, signal),
        );
      }
    }, signal);
  }

  // 【補足】リフレッシュトークンでアクセストークンを更新し、credentials オブジェクトを直接書き換えて保存する
  // （呼び出し元は同じオブジェクトから新トークンを読む）。
  // 'invalid_grant'（リフレッシュトークン失効）の場合:
  // - サインイン試行中（signInAttempt あり）なら、試行情報を残してトークンとモデルキャッシュだけ消す。
  // - そうでなければ資格情報ファイルごと削除してログアウト状態にする。
  private async refresh(
    credentials: Credentials,
    assertCanCommit: () => void,
    signal?: AbortSignal,
  ): Promise<void> {
    let tokens: SubscriptionTokens;
    try {
      tokens = await this.requestWithCooldown(
        credentials,
        'refresh',
        assertCanCommit,
        () =>
          this.client.refreshToken(credentials.tokens!.refresh_token, signal),
      );
    } catch (error) {
      if (
        error instanceof SubscriptionOAuthError &&
        error.code === 'invalid_grant'
      ) {
        if (credentials.signInAttempt) {
          delete credentials.tokens;
          delete credentials.models;
          delete credentials.modelMetadata;
          await this.write(credentials, assertCanCommit);
        } else {
          assertCanCommit();
          await fs.rm(this.filePath, { force: true });
        }
      }
      throw error;
    }
    credentials.tokens = {
      ...tokens,
      expiresAt: Date.now() + tokens.expires_in * 1000,
    };
    await this.write(credentials, assertCanCommit);
  }

  // 【補足】モデル API 呼び出し用のアクセストークンを返す。期限 30 秒前を切っている、または呼び出し元が
  // 「このトークンは 401 で拒否された」と rejectedToken で伝えてきた場合はリフレッシュしてから返す。
  // ロック内で判定するので、複数プロセスが同時に 401 を受けても実際のリフレッシュは 1 回で済む
  // （後続は既に新しくなったトークンを受け取る）。
  async getAccessToken(
    signal?: AbortSignal,
    rejectedToken?: string,
  ): Promise<string> {
    return this.locked(async (assertCanCommit) => {
      const credentials = await this.read();
      if (!credentials?.tokens || !this.matches(credentials)) {
        throw new SubscriptionOAuthError('session_changed');
      }
      if (
        credentials.tokens.expiresAt <= Date.now() + 30_000 ||
        credentials.tokens.access_token === rejectedToken
      ) {
        await this.refresh(credentials, assertCanCommit, signal);
      }
      return credentials.tokens!.access_token;
    }, signal);
  }

  // 【補足】サインアウト。別設定の資格情報なら何もしない。まずローカルの資格情報ファイルを削除し
  // （ネットワーク失敗でもローカルではログアウト済みにするため先に消す）、その後サーバーでリフレッシュトークンを失効させる。
  async signOut(signal?: AbortSignal): Promise<void> {
    await this.locked(async (assertCanCommit) => {
      const credentials = await this.read();
      if (credentials && !this.matches(credentials)) return;
      assertCanCommit();
      await fs.rm(this.filePath, { force: true }).catch((error: unknown) => {
        throw subscriptionError(error, 'cleanup');
      });
      if (credentials?.tokens && this.matches(credentials)) {
        await this.client
          .revokeToken(
            credentials.tokens.refresh_token,
            'refresh_token',
            signal,
          )
          .catch((error: unknown) => {
            throw subscriptionError(error, 'revoke');
          });
      }
    }, signal);
  }

  // 【補足】サブスクリプションで利用可能なモデル一覧を取得する。cached: true はキャッシュからの応答を示す。
  // 手順:
  // 1. ロック中: トークンを（必要なら更新して）取り出し、revision とともにスナップショットする。
  // 2. ロック外: /models を fetchWithPolicy で取得（5 秒タイムアウト、最大 1MB、リダイレクト不可）。
  //    401 ならロックを取り直し、トークンがスナップショットのままなら更新して 1 回だけ再試行。
  // 3. 応答を重複除去し、text 以外の入力モダリティ（画像など）とコンテキストウィンドウ長をメタデータ化。
  // 4. ロック中: revision が変わっていなければ（current()）一覧をファイルにキャッシュ保存。
  // 失敗時: 認証系・4xx のエラーはそのまま投げ、5xx やネットワーク障害ならキャッシュ済み一覧で代替する。
  async getModels(
    signal?: AbortSignal,
    cliVersion?: string,
  ): Promise<SubscriptionModelCatalog & { cached: boolean }> {
    const snapshot = await this.locked(async (assertCanCommit) => {
      const credentials = await this.read();
      if (!credentials?.tokens || !this.matches(credentials))
        throw new SubscriptionOAuthError('session_changed');
      if (credentials.tokens.expiresAt <= Date.now() + 30_000)
        await this.refresh(credentials, assertCanCommit, signal);
      return {
        revision: credentials.revision,
        token: credentials.tokens!.access_token,
      };
    }, signal);
    // 【補足】ロック外で通信している間に別プロセスがログアウト/再ログインしていないかを確かめるヘルパー。
    // revision がスナップショットと異なれば 'session_changed'（古いログインの結果を書き戻さない）。
    const current = async () => {
      const credentials = await this.read();
      if (
        !credentials?.tokens ||
        !this.matches(credentials) ||
        credentials.revision !== snapshot.revision
      )
        throw new SubscriptionOAuthError('session_changed');
      return credentials;
    };
    try {
      const request = (token: string) =>
        fetchWithPolicy(`${QWEN_SUBSCRIPTION_BASE_URL}/models`, {
          timeoutMs: 5000,
          maxBytes: 1024 * 1024,
          maxRedirects: 0,
          retryTransient: false,
          readErrorBody: true,
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${token}`,
            'User-Agent': `QwenCode/${cliVersion || 'unknown'} (${process.platform}; ${process.arch})`,
          },
          signal,
        });
      let response = await request(snapshot.token);
      if (response.kind === 'response' && response.status === 401) {
        const token = await this.locked(async (assertCanCommit) => {
          const credentials = await current();
          if (credentials.tokens!.access_token === snapshot.token)
            await this.refresh(credentials, assertCanCommit, signal);
          return credentials.tokens!.access_token;
        }, signal);
        response = await request(token);
      }
      signal?.throwIfAborted();
      if (response.kind !== 'response')
        throw new Error(SUBSCRIPTION_MODELS_UNAVAILABLE);
      if (response.status !== 200) {
        let body: unknown;
        try {
          body = JSON.parse(response.body.toString('utf8'));
        } catch {
          /* No business message in a non-JSON response. */
          /* JSON でない応答には業務メッセージが含まれないので無視する。 */
        }
        throw subscriptionHttpError(response.status, body, response.retryAfter);
      }
      const { data } = subscriptionModelsResponseSchema.parse(
        JSON.parse(response.body.toString('utf8')),
      );
      const ids = new Set<string>();
      const metadata: SubscriptionModelMetadata[] = [];
      for (const { id, input_modalities, context_window_tokens } of data) {
        if (ids.has(id)) continue;
        ids.add(id);
        const entry: SubscriptionModelMetadata = { id };
        if (input_modalities !== undefined) {
          entry.modalities = {};
          for (const modality of input_modalities) {
            if (modality !== 'text') entry.modalities[modality] = true;
          }
        }
        if (context_window_tokens !== undefined) {
          entry.contextWindowSize = context_window_tokens;
        }
        if (
          entry.modalities !== undefined ||
          entry.contextWindowSize !== undefined
        ) {
          metadata.push(entry);
        }
      }
      const models = [...ids];
      const modelMetadata = metadata.length ? metadata : undefined;
      await this.locked(async (assertCanCommit) => {
        const credentials = await current();
        credentials.models = models;
        credentials.modelMetadata = modelMetadata;
        await this.write(credentials, assertCanCommit);
      }, signal);
      return { models, cached: false, ...(modelMetadata && { modelMetadata }) };
    } catch (error) {
      signal?.throwIfAborted();
      // 【補足】SubscriptionOAuthError のうち stage 付き（トークン更新・資格情報操作の失敗）、status 無し（session_changed 等）、
      // 4xx のものはキャッシュで隠さず投げる。それ以外（5xx、接続失敗などの通常の Error、スキーマ不一致など）は
      // キャッシュ済みモデル一覧へフォールバックする。
      if (
        error instanceof SubscriptionOAuthError &&
        (error.stage || !error.status || error.status < 500)
      )
        throw error;
      const { models, modelMetadata } = await this.locked(current, signal);
      if (!models?.length)
        throw error instanceof SubscriptionOAuthError
          ? error
          : new Error(SUBSCRIPTION_MODELS_UNAVAILABLE);
      return { models, cached: true, ...(modelMetadata && { modelMetadata }) };
    }
  }
}
