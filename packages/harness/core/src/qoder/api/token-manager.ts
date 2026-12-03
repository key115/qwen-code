/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 推論リクエストのたびに有効なアクセストークンを返すトークン管理クラス QoderTokenManager。
// 複数の CLI プロセスが同じ資格情報ファイルを共有するため、次の 3 つの仕組みで整合性を保つ:
// 1. ロックファイル（qoder_oauth_creds.lock）でトークン更新をプロセス間で直列化する。
// 2. ファイルの更新時刻（mtime）を見て、他プロセスが更新したトークンを取り込む。
// 3. 同一プロセス内では実行中の更新 Promise（inflight）を共有し、同時に何度も更新しない。
// 呼び出し元: qoderClientFactory.ts（QoderTokenManager.forRegion()）→ pipeline/valve/authValve.ts の getAccessToken()。

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

import { isNodeError } from '../../utils/errors.js';
import { runLogger } from '../../utils/runLogger.js';
import type { QoderAccountRecord, QoderAccountSummary } from './account.js';
import { refreshQoderAccount } from './auth-service.js';
import {
  QoderCredentialStore,
  getQoderCredentialsPath,
} from './credential-store.js';
import { QoderOAuthError } from './oauth-client.js';
import type { QoderAccountRegion } from './regions.js';

// 【補足】各定数の意味:
// ACCESS_TOKEN_EXPIRY_BUFFER_MS: 期限の 60 秒前から「期限切れ扱い」にして、送信中に失効するのを避ける余裕。
// FILE_CHECK_INTERVAL_MS: メモリキャッシュを信用する間隔（5 秒）。これを過ぎるとファイルの mtime を確認する。
// LOCK_TIMEOUT_MS: ロック取得を待つ上限（35 秒。OAuth リクエストのタイムアウト 30 秒より少し長い【推測】）。
// STALE_LOCK_MS: これより古いロックファイルは、異常終了したプロセスの残骸とみなして削除する（120 秒）。
// LOCK_RETRY_MS: ロック取得を再試行する間隔。
const LOCK_FILENAME = 'qoder_oauth_creds.lock';
const ACCESS_TOKEN_EXPIRY_BUFFER_MS = 60_000;
const FILE_CHECK_INTERVAL_MS = 5_000;
const LOCK_TIMEOUT_MS = 35_000;
const STALE_LOCK_MS = 120_000;
const LOCK_RETRY_MS = 100;

// 【補足】メモリキャッシュ。fileModTime は読み込んだ時点のファイル mtime、lastCheck は最後にファイルを確認した時刻。
interface CachedAccount {
  account?: QoderAccountRecord;
  fileModTime: number;
  lastCheck: number;
}

export interface QoderTokenManagerOptions {
  readonly credentialStore?: QoderCredentialStore;
  readonly credentialFilePath?: string;
  readonly lockFilePath?: string;
  readonly now?: () => number;
  readonly checkIntervalMs?: number;
  readonly lockTimeoutMs?: number;
  readonly staleLockMs?: number;
  /** Refresh strategy; defaults to the OAuth refresh endpoint. （トークン更新の方法。既定は OAuth のリフレッシュエンドポイント（auth-service.ts の refreshQoderAccount）。） */
  readonly refreshAccount?: (
    region: QoderAccountRegion,
    options: {
      credentialStore: QoderCredentialStore;
      now: () => number;
    },
  ) => Promise<QoderAccountSummary>;
}

/**
 * Cross-process token source for Qoder inference. Coordinates access to the
 * credential file and the refresh endpoint: a file lock serializes refresh
 * across processes, an mtime cache observes other processes' rotations, and a
 * single in-flight refresh is shared inside one process.
 *
 * 日本語
 * Qoder 推論用の、プロセスをまたいだトークン供給元。資格情報ファイルとリフレッシュエンドポイントへのアクセスを調整する:
 * ファイルロックでプロセス間の更新を直列化し、mtime キャッシュで他プロセスによるトークン入れ替えを検知し、
 * 1 つのプロセス内では実行中の更新を 1 つだけにして共有する。
 * 【補足】pipeline/valve/authValve.ts の QoderTokenProvider インターフェースを構造的に満たしている。
 */
export class QoderTokenManager {
  // 【補足】リージョン＋資格情報ファイルのパスごとのシングルトン。同じプロセス内でクライアントを複数作っても
  // キャッシュと inflight を共有できるよう、コンストラクターは private にして forRegion() 経由でのみ生成する。
  private static readonly instances = new Map<string, QoderTokenManager>();

  private readonly region: QoderAccountRegion;
  private readonly options: QoderTokenManagerOptions;
  private readonly now: () => number;
  private readonly checkIntervalMs: number;
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;

  private cached: CachedAccount = {
    account: undefined,
    fileModTime: 0,
    lastCheck: 0,
  };
  private inflight?: Promise<string>;

  private constructor(
    region: QoderAccountRegion,
    options: QoderTokenManagerOptions = {},
  ) {
    this.region = region;
    this.options = options;
    this.now = options.now ?? Date.now;
    this.checkIntervalMs = options.checkIntervalMs ?? FILE_CHECK_INTERVAL_MS;
    this.lockTimeoutMs = options.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
    this.staleLockMs = options.staleLockMs ?? STALE_LOCK_MS;
  }

  static forRegion(
    region: QoderAccountRegion,
    options?: QoderTokenManagerOptions,
  ): QoderTokenManager {
    const store = options?.credentialStore;
    const filePath = store?.path ?? options?.credentialFilePath;
    const key = `${region}:${filePath ?? 'default'}`;
    const existing = this.instances.get(key);
    if (existing) {
      return existing;
    }
    const manager = new QoderTokenManager(region, options);
    this.instances.set(key, manager);
    return manager;
  }

  // 【補足】テスト用: シングルトンの登録をすべて消す。
  /** @internal */
  static resetForTests(): void {
    this.instances.clear();
  }

  /** Drop the in-memory account cache so the next read re-stats the file. （メモリ上のアカウントキャッシュを捨て、次回の読み取りでファイルを確認し直すようにする。） */
  invalidate(): void {
    this.cached = { account: undefined, fileModTime: 0, lastCheck: 0 };
  }

  // 【補足】アクセストークンを返す。処理の流れ:
  // 1. forceRefresh でなければキャッシュ（必要ならファイル）から読み、期限に余裕があればそのまま返す（高速パス）。
  // 2. 既に更新処理が走っていればその Promise を共有して待つ。
  // 3. そうでなければ resolveToken() でロックを取って更新し、完了したら inflight を片付ける。
  //    `this.inflight === pending` の確認は、後から別の更新が始まっていた場合にそれを消さないため。
  async getAccessToken(options?: {
    forceRefresh?: boolean;
    credentialStore?: QoderCredentialStore;
  }): Promise<string> {
    const forceRefresh = options?.forceRefresh ?? false;
    const store = this.resolveStore(options?.credentialStore);
    if (!forceRefresh) {
      const account = await this.readAccountCached(store);
      if (account && this.isUsable(account)) {
        return account.accessToken;
      }
    }

    if (this.inflight) {
      return this.inflight;
    }

    const pending = this.resolveToken(forceRefresh, store).finally(() => {
      if (this.inflight === pending) {
        this.inflight = undefined;
      }
    });
    this.inflight = pending;
    return pending;
  }

  forceRefresh(store?: QoderCredentialStore): Promise<string> {
    return this.getAccessToken({ forceRefresh: true, credentialStore: store });
  }

  // 【補足】ロックを取った状態でトークンを確定する。
  // 1. ロック待ちの間に他プロセスが更新しているかもしれないので、キャッシュを無視してファイルを読み直す（ダブルチェック）。
  // 2. まだ有効なら（forceRefresh でない限り）それを返す。
  // 3. リフレッシュトークンが無い・期限切れなら invalid_grant（要ログイン）を投げる。
  // 4. 更新を実行し、更新後のファイルを読み直してトークンを返す。最後に必ずロックを解放する。
  private async resolveToken(
    forceRefresh: boolean,
    store: QoderCredentialStore,
  ): Promise<string> {
    const release = await this.acquireLock(store);
    try {
      const account = await this.readAccount(store, true);
      if (!forceRefresh && account && this.isUsable(account)) {
        return account.accessToken;
      }
      if (!account?.refreshToken) {
        throw authRequiredError(this.region);
      }
      if (
        account.refreshTokenExpiresAt !== undefined &&
        account.refreshTokenExpiresAt <= this.now()
      ) {
        throw authRequiredError(this.region);
      }

      runLogger.debug(
        `[qoder-token] refreshing access token region=${this.region}`,
      );
      const refresh = this.options.refreshAccount ?? refreshQoderAccount;
      await refresh(this.region, {
        credentialStore: store,
        now: this.now,
      });

      const refreshed = await this.readAccount(store, true);
      if (!refreshed?.accessToken) {
        throw authRequiredError(this.region);
      }
      return refreshed.accessToken;
    } finally {
      await release();
    }
  }

  // 【補足】アクセストークンがあり、期限まで 60 秒以上の余裕があり、リフレッシュトークンも失効していなければ使える。
  private isUsable(account: QoderAccountRecord): boolean {
    return (
      Boolean(account.accessToken) &&
      account.expiresAt > this.now() + ACCESS_TOKEN_EXPIRY_BUFFER_MS &&
      (account.refreshTokenExpiresAt === undefined ||
        account.refreshTokenExpiresAt > this.now())
    );
  }

  // 【補足】キャッシュ優先の読み取り。
  // - 前回確認から 5 秒以内ならメモリのキャッシュをそのまま返す。
  // - それ以降はファイルの mtime だけを stat で確認し、変わっていなければキャッシュを使う（JSON の再パースを省く）。
  // - ファイルが無ければ（mtime 0）未ログイン扱い。mtime が変わっていればファイルを読み直す。
  private async readAccountCached(
    store: QoderCredentialStore,
  ): Promise<QoderAccountRecord | undefined> {
    const now = this.now();
    if (
      this.cached.account &&
      now - this.cached.lastCheck < this.checkIntervalMs
    ) {
      return this.cached.account;
    }

    const fileModTime = await this.statModTime(store);
    if (fileModTime === 0) {
      this.cached = { account: undefined, fileModTime: 0, lastCheck: now };
      return undefined;
    }
    if (fileModTime === this.cached.fileModTime && this.cached.account) {
      this.cached.lastCheck = now;
      return this.cached.account;
    }
    return this.readAccount(store, false);
  }

  // 【補足】ファイルから読み込んでキャッシュを更新する。force=true なら 5 秒キャッシュも無視する。
  // 読み込みに失敗（未対応バージョン等）したら警告して未ログイン扱いにする。
  private async readAccount(
    store: QoderCredentialStore,
    force: boolean,
  ): Promise<QoderAccountRecord | undefined> {
    const now = this.now();
    if (
      !force &&
      this.cached.account &&
      now - this.cached.lastCheck < this.checkIntervalMs
    ) {
      return this.cached.account;
    }

    let account: QoderAccountRecord | undefined;
    try {
      account = await store.getAccount(this.region);
    } catch (error) {
      runLogger.warn('[qoder-token] failed to read credentials:', error);
      this.cached = { account: undefined, fileModTime: 0, lastCheck: now };
      return undefined;
    }

    this.cached = {
      account,
      fileModTime: await this.statModTime(store),
      lastCheck: now,
    };
    return account;
  }

  private async statModTime(store: QoderCredentialStore): Promise<number> {
    try {
      return (await fs.stat(store.path)).mtimeMs;
    } catch {
      return 0;
    }
  }

  // 【補足】ファイルロックの取得。'wx'（存在すれば失敗する排他作成）でロックファイルを作れたら取得成功。
  // 中身に自分固有の owner（UUID）を書き、解放時は中身が自分の owner のときだけ削除する
  // （古いロックとして他プロセスに消され、別プロセスが取り直したロックを誤って消さないため）。
  // 既に存在する（EEXIST）場合:
  //   - 古すぎる（stale）なら削除してすぐ再試行。
  //   - 期限（35 秒）を過ぎたらエラー。
  //   - それ以外は 100ms 待って再試行。
  // `for (;;)` は無限ループ（Java の while (true) と同じ）。戻り値は「ロックを解放する非同期関数」。
  private async acquireLock(
    store: QoderCredentialStore,
  ): Promise<() => Promise<void>> {
    const lockPath = this.lockPath(store);
    const owner = randomUUID();
    const deadline = this.now() + this.lockTimeoutMs;

    for (;;) {
      try {
        const handle = await fs.open(lockPath, 'wx', 0o600);
        try {
          await handle.writeFile(owner, 'utf8');
        } finally {
          await handle.close();
        }
        return async () => {
          try {
            const content = await fs.readFile(lockPath, 'utf8');
            if (content === owner) {
              await fs.unlink(lockPath);
            }
          } catch (error) {
            if (!isNodeError(error) || error.code !== 'ENOENT') {
              runLogger.warn('[qoder-token] failed to release lock:', error);
            }
          }
        };
      } catch (error) {
        if (!isNodeError(error) || error.code !== 'EEXIST') {
          throw error;
        }
        if (await this.isStaleLock(lockPath)) {
          try {
            await fs.unlink(lockPath);
          } catch (unlinkError) {
            if (
              !isNodeError(unlinkError) ||
              unlinkError.code !== 'ENOENT'
            ) {
              throw unlinkError;
            }
          }
          continue;
        }
        if (this.now() >= deadline) {
          throw new QoderOAuthError(
            'http',
            'Timed out waiting for the Qoder credential lock.',
          );
        }
        await sleep(LOCK_RETRY_MS);
      }
    }
  }

  // 【補足】ロックファイルの mtime が staleLockMs より古ければ stale。stat 時点で既に消えていれば（ENOENT）再試行してよいので true。
  private async isStaleLock(lockPath: string): Promise<boolean> {
    try {
      const stat = await fs.stat(lockPath);
      return this.now() - stat.mtimeMs > this.staleLockMs;
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        return true;
      }
      return false;
    }
  }

  // 【補足】使う資格情報ストアの決定: 呼び出し時の指定 → コンストラクターでの指定 → パスから新規作成。
  private resolveStore(
    override?: QoderCredentialStore,
  ): QoderCredentialStore {
    if (override) return override;
    if (this.options.credentialStore) return this.options.credentialStore;
    return new QoderCredentialStore({
      ...(this.options.credentialFilePath
        ? { filePath: this.options.credentialFilePath }
        : {}),
      now: this.now,
    });
  }

  // 【補足】ロックファイルは資格情報ファイルと同じディレクトリに置く（明示指定があればそれを使う）。
  private lockPath(store: QoderCredentialStore): string {
    if (this.options.lockFilePath) {
      return this.options.lockFilePath;
    }
    const credentialsPath = store.path || getQoderCredentialsPath();
    return path.join(path.dirname(credentialsPath), LOCK_FILENAME);
  }
}

// 【補足】「再ログインが必要」を表すエラー。code が invalid_grant なので、authValve.ts で auth_required に変換される。
function authRequiredError(region: QoderAccountRegion): QoderOAuthError {
  return new QoderOAuthError(
    'invalid_grant',
    `Qoder sign-in is required for ${region}.`,
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
