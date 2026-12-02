/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { promises as fs, readFileSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

import type { IQwenOAuth2Client } from './qwenOAuth2.js';
import {
  type QwenCredentials,
  type TokenRefreshData,
  type ErrorData,
  isErrorResponse,
  CredentialsClearRequiredError,
} from './qwenOAuth2.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { Storage } from '../config/storage.js';

// 【補足】このファイルの役割: Qwen OAuth のトークン（~/.qwen/oauth_creds.json）を、同一プロセス内の複数の呼び出し元と
// 複数の qwen プロセス（別ターミナルのセッション等）の間で一貫して管理するシングルトン。
// 主な機能:
//   - メモリキャッシュ + ファイルの更新時刻（mtime）監視による他プロセスの更新の取り込み
//   - 有効期限 30 秒前を目安にした自動リフレッシュ
//   - ロックファイル（oauth_creds.lock）による複数プロセス間の排他制御（同時リフレッシュでリフレッシュトークンが
//     使い捨てられて無効化される問題を防ぐ）
//   - 同一プロセス内の同時リフレッシュ要求を 1 つの Promise に集約（重複排除）
// 主な呼び出し元: ./qwenOAuth2.ts の getQwenOAuthClient() / QwenOAuth2Client.getAccessToken()、
// ./qwenContentGenerator.ts の getValidToken()。

const debugLogger = createDebugLogger('QWEN_OAUTH');

// File System Configuration
// ファイルシステムの設定（認証情報ファイルとロックファイルの名前）
const QWEN_CREDENTIAL_FILENAME = 'oauth_creds.json';
const QWEN_LOCK_FILENAME = 'oauth_creds.lock';

// Token and Cache Configuration
// トークンとキャッシュの設定
// 【補足】TOKEN_REFRESH_BUFFER_MS: 失効のこの時間前から「期限切れ扱い」にして先回りで更新する。
// LOCK_TIMEOUT_MS: これより古いロックファイルは異常終了したプロセスの残骸（stale）とみなして削除する。
// CACHE_CHECK_INTERVAL_MS: ファイルの mtime を確認する最小間隔（ディスク I/O の抑制）。
const TOKEN_REFRESH_BUFFER_MS = 30 * 1000; // 30 seconds （30 秒）
// Must exceed QWEN_OAUTH_REFRESH_TIMEOUT_MS so an in-flight refresh keeps its lock.
// 実行中のリフレッシュがロックを保持し続けられるよう、QWEN_OAUTH_REFRESH_TIMEOUT_MS（30 秒）より長くする必要がある。
const LOCK_TIMEOUT_MS = 35_000;
const CACHE_CHECK_INTERVAL_MS = 5000; // 5 seconds cache check interval (increased from 1 second) （キャッシュ確認の間隔は 5 秒。以前の 1 秒から延ばした）

// Lock acquisition configuration (can be overridden for testing)
// ロック取得の設定（テスト用に上書き可能）
interface LockConfig {
  maxAttempts: number;
  attemptInterval: number;
  // Add exponential backoff parameters
  // 指数バックオフ（exponential backoff）用のパラメータ
  maxInterval: number;
}

const DEFAULT_LOCK_CONFIG: LockConfig = {
  maxAttempts: 20, // Reduced from 50 to prevent excessive waiting （待ちすぎを防ぐため 50 から削減）
  attemptInterval: 100, // Reduced from 200ms to check more frequently （より頻繁に確認するため 200ms から短縮）
  maxInterval: 2000, // Maximum interval for exponential backoff （指数バックオフの最大間隔）
};

/**
 * Token manager error types for better error classification
 *
 * 日本語
 * エラーを分類しやすくするためのトークンマネージャーのエラー種別。
 * 【補足】./qwenOAuth2.ts の getQwenOAuthClient() はこの種別でログを出し分け、デバイスフローへのフォールバックを判断する。
 */
export enum TokenError {
  REFRESH_FAILED = 'REFRESH_FAILED',
  NO_REFRESH_TOKEN = 'NO_REFRESH_TOKEN',
  LOCK_TIMEOUT = 'LOCK_TIMEOUT',
  FILE_ACCESS_ERROR = 'FILE_ACCESS_ERROR',
  NETWORK_ERROR = 'NETWORK_ERROR',
}

/**
 * Custom error class for token manager operations
 *
 * 日本語
 * トークンマネージャーの操作用の独自エラークラス（type で種別、originalError で元の例外を保持）。
 */
export class TokenManagerError extends Error {
  constructor(
    public type: TokenError,
    message: string,
    public originalError?: unknown,
  ) {
    super(message);
    this.name = 'TokenManagerError';
  }
}

/**
 * Interface for the memory cache state
 *
 * 日本語
 * メモリキャッシュの状態を表すインターフェース。
 * 【補足】credentials はキャッシュ中の認証情報、fileModTime は最後に読み込んだ時点のファイル mtime、
 * lastCheck は最後にファイルを確認した時刻（いずれもエポックミリ秒）。
 */
interface MemoryCache {
  credentials: QwenCredentials | null;
  fileModTime: number;
  lastCheck: number;
}

/**
 * Validates that the given data is a valid QwenCredentials object
 *
 * 日本語
 * 与えられたデータが有効な QwenCredentials オブジェクトであることを検証する。
 * 【補足】access_token / refresh_token / token_type が空でない文字列、expiry_date が数値であることを確認する。
 * `as const` は配列を読み取り専用のリテラル型タプルにし、field の型を 'access_token' | ... に絞るための指定。
 *
 * @param data - The data to validate（検証するデータ）
 * @returns The validated credentials object（検証済みの認証情報オブジェクト）
 * @throws Error if the data is invalid（データが不正な場合）
 */
function validateCredentials(data: unknown): QwenCredentials {
  if (!data || typeof data !== 'object') {
    throw new Error('Invalid credentials format');
  }

  const creds = data as Partial<QwenCredentials>;
  const requiredFields = [
    'access_token',
    'refresh_token',
    'token_type',
  ] as const;

  // Check required string fields
  // 必須の文字列フィールドを確認する
  for (const field of requiredFields) {
    if (!creds[field] || typeof creds[field] !== 'string') {
      throw new Error(`Invalid credentials: missing ${field}`);
    }
  }

  // Check expiry_date
  // expiry_date を確認する
  if (!creds.expiry_date || typeof creds.expiry_date !== 'number') {
    throw new Error('Invalid credentials: missing expiry_date');
  }

  return creds as QwenCredentials;
}

/**
 * Manages OAuth tokens across multiple processes using file-based caching and locking
 *
 * 日本語
 * ファイルベースのキャッシュとロックを使い、複数プロセスにまたがって OAuth トークンを管理する。
 * 【補足】コンストラクタが private のシングルトン（Java の典型的な Singleton パターンと同じ）。getInstance() で取得する。
 */
export class SharedTokenManager {
  private static instance: SharedTokenManager | null = null;

  /**
   * In-memory cache for credentials and file state tracking
   *
   * 日本語
   * 認証情報とファイル状態追跡のためのメモリキャッシュ。
   */
  private memoryCache: MemoryCache = {
    credentials: null,
    fileModTime: 0,
    lastCheck: 0,
  };

  /**
   * Promise tracking any ongoing token refresh operation
   *
   * 日本語
   * 進行中のトークン更新処理を追跡する Promise。
   * 【補足】同時に複数の呼び出し元が更新を求めても、この Promise を共有して実際の更新は 1 回だけにする。
   */
  private refreshPromise: Promise<QwenCredentials> | null = null;

  /**
   * Promise tracking any ongoing file check operation to prevent concurrent checks
   *
   * 日本語
   * 同時のファイル確認を防ぐため、進行中のファイル確認処理を追跡する Promise。
   */
  private checkPromise: Promise<void> | null = null;

  /**
   * Whether cleanup handlers have been registered
   *
   * 日本語
   * 後始末用のハンドラーを登録済みかどうか。
   */
  private cleanupHandlersRegistered = false;

  /**
   * Reference to cleanup functions for proper removal
   *
   * 日本語
   * 適切に解除するための後始末関数への参照。
   */
  private cleanupFunction: (() => void) | null = null;

  /**
   * Ownership token of the lock file this instance currently holds, or null
   * when it holds no lock. Used to avoid deleting another process's lock.
   * Refreshes are deduplicated through `refreshPromise`, so a single instance
   * never holds two locks at once.
   *
   * 日本語
   * このインスタンスが現在保持しているロックファイルの所有権トークン。ロックを保持していなければ null。
   * 他プロセスのロックを誤って削除しないために使う。更新は `refreshPromise` で重複排除されるため、
   * 1 つのインスタンスが同時に 2 つのロックを持つことはない。
   * 【補足】ロックファイルの中身にこの ID（UUID）を書き込み、削除前に中身が一致するか確認する。
   */
  private lockOwnerId: string | null = null;

  /**
   * Lock configuration for testing purposes
   *
   * 日本語
   * テスト用のロック設定。
   */
  private lockConfig: LockConfig = DEFAULT_LOCK_CONFIG;

  /**
   * Private constructor for singleton pattern
   *
   * 日本語
   * シングルトンパターンのための private コンストラクタ。
   */
  private constructor() {
    this.registerCleanupHandlers();
  }

  /**
   * Get the singleton instance
   *
   * 日本語
   * シングルトンのインスタンスを取得する（初回呼び出し時に生成する遅延初期化）。
   * @returns The shared token manager instance（共有トークンマネージャーのインスタンス）
   */
  static getInstance(): SharedTokenManager {
    if (!SharedTokenManager.instance) {
      SharedTokenManager.instance = new SharedTokenManager();
    }
    return SharedTokenManager.instance;
  }

  /**
   * Set up handlers to clean up lock files when the process exits
   *
   * 日本語
   * プロセス終了時にロックファイルを後始末するハンドラーを設定する。
   * 【補足】exit / SIGINT / SIGTERM / 未捕捉例外 / 未処理の Promise 拒否のすべてで同じ関数を呼ぶ。
   * exit ハンドラー内では非同期処理が実行されないため、同期 API（readFileSync / unlinkSync）を使っている。
   * ロックを残したまま終了すると、他プロセスが LOCK_TIMEOUT_MS の間待たされてしまうため。
   */
  private registerCleanupHandlers(): void {
    if (this.cleanupHandlersRegistered) {
      return;
    }

    this.cleanupFunction = () => {
      if (this.lockOwnerId === null) {
        return;
      }

      try {
        const lockPath = this.getLockFilePath();
        // Only remove the lock while this process still owns it. Our lock may
        // have been evicted as stale and replaced by another process's lock.
        //
        // 日本語
        // このプロセスがまだ所有している間だけロックを削除する。自分のロックは古いもの（stale）として
        // 追い出され、他プロセスのロックに置き換わっている可能性がある。
        if (readFileSync(lockPath, 'utf8') === this.lockOwnerId) {
          // Use synchronous unlink for process exit handlers
          // プロセス終了ハンドラーでは同期版の unlink を使う
          unlinkSync(lockPath);
        }
        this.lockOwnerId = null;
      } catch (error) {
        // A missing lock means ownership has already ended; any other failure
        // keeps the token so a later handler invocation can retry.
        //
        // 日本語
        // ロックが存在しなければ所有はすでに終わっている。それ以外の失敗では、
        // 後のハンドラー呼び出しで再試行できるよう所有権トークンを保持したままにする。
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          this.lockOwnerId = null;
        }
      }
    };

    process.on('exit', this.cleanupFunction);
    process.on('SIGINT', this.cleanupFunction);
    process.on('SIGTERM', this.cleanupFunction);
    process.on('uncaughtException', this.cleanupFunction);
    process.on('unhandledRejection', this.cleanupFunction);

    this.cleanupHandlersRegistered = true;
  }

  /**
   * Get valid OAuth credentials, refreshing them if necessary
   *
   * 日本語
   * 有効な OAuth 認証情報を取得する。必要なら更新する。
   * 【補足】流れ:
   *   1. 他プロセスがファイルを更新していればメモリに読み込む（checkAndReloadIfNeeded、5 秒間隔で間引き）。
   *   2. forceRefresh でなく、キャッシュが有効期限内（30 秒の余裕込み）ならそれを返す。
   *   3. そうでなければ performTokenRefresh() を開始（既に進行中ならその Promise に相乗り）して結果を待つ。
   *   4. TokenManagerError 以外の例外は REFRESH_FAILED の TokenManagerError に包んで投げる。
   *
   * @param qwenClient - The OAuth2 client instance（OAuth2 クライアントのインスタンス）
   * @param forceRefresh - If true, refresh token even if current one is still valid（true なら現在のトークンが有効でも更新する）
   * @returns Promise resolving to valid credentials（有効な認証情報で解決される Promise）
   * @throws TokenManagerError if unable to obtain valid credentials（有効な認証情報を得られない場合）
   */
  async getValidCredentials(
    qwenClient: IQwenOAuth2Client,
    forceRefresh = false,
  ): Promise<QwenCredentials> {
    try {
      // Check if credentials file has been updated by other sessions
      // 他のセッションが認証情報ファイルを更新したか確認する
      await this.checkAndReloadIfNeeded(qwenClient);

      // Return valid cached credentials if available (unless force refresh is requested)
      // 有効なキャッシュ済み認証情報があれば返す（強制更新が要求された場合を除く）
      if (
        !forceRefresh &&
        this.memoryCache.credentials &&
        this.isTokenValid(this.memoryCache.credentials)
      ) {
        return this.memoryCache.credentials;
      }

      // Use a local promise variable to avoid race conditions
      // 競合状態を避けるためローカルの Promise 変数を使う
      let currentRefreshPromise = this.refreshPromise;

      if (!currentRefreshPromise) {
        // Start new refresh operation with distributed locking
        // 分散ロック付きで新たな更新処理を開始する
        currentRefreshPromise = this.performTokenRefresh(
          qwenClient,
          forceRefresh,
        );
        this.refreshPromise = currentRefreshPromise;
      }

      try {
        // Wait for the refresh to complete
        // 更新の完了を待つ
        // 【補足】finally では、自分が待っていた Promise がまだ登録中の場合だけ null に戻す（後続の新しい更新を消さないため）。
        const result = await currentRefreshPromise;
        return result;
      } finally {
        if (this.refreshPromise === currentRefreshPromise) {
          this.refreshPromise = null;
        }
      }
    } catch (error) {
      // Convert generic errors to TokenManagerError for better error handling
      // 扱いやすくするため、一般的なエラーを TokenManagerError に変換する
      if (error instanceof TokenManagerError) {
        throw error;
      }

      throw new TokenManagerError(
        TokenError.REFRESH_FAILED,
        `Failed to get valid credentials: ${error instanceof Error ? error.message : String(error)}`,
        error,
      );
    }
  }

  /**
   * Check if the credentials file was updated by another process and reload if so
   * Uses promise-based locking to prevent concurrent file checks
   *
   * 日本語
   * 他のプロセスが認証情報ファイルを更新したか確認し、更新されていれば読み直す。
   * Promise を使ったロックで、同時のファイル確認を防ぐ。
   * 【補足】Node.js はシングルスレッドだが、await の間に他の非同期処理が割り込むため、
   * checkPromise を共有して同じ確認を重複実行しないようにしている。
   */
  private async checkAndReloadIfNeeded(
    qwenClient?: IQwenOAuth2Client,
  ): Promise<void> {
    // If there's already an ongoing check, wait for it to complete
    // 進行中の確認があれば、その完了を待つ
    if (this.checkPromise) {
      await this.checkPromise;
      return;
    }

    // If there's an ongoing refresh, skip the file check as refresh will handle it
    // 進行中の更新があれば、更新側で処理されるのでファイル確認は省略する
    if (this.refreshPromise) {
      return;
    }

    const now = Date.now();

    // Limit check frequency to avoid excessive disk I/O
    // 過剰なディスク I/O を避けるため確認の頻度を制限する
    if (now - this.memoryCache.lastCheck < CACHE_CHECK_INTERVAL_MS) {
      return;
    }

    // Start the check operation and store the promise
    // 確認処理を開始し、その Promise を保存する
    this.checkPromise = this.performFileCheck(qwenClient, now);

    try {
      await this.checkPromise;
    } finally {
      this.checkPromise = null;
    }
  }

  /**
   * Utility method to add timeout to any promise operation
   * Properly cleans up the timeout when the promise completes
   *
   * 日本語
   * 任意の Promise 処理にタイムアウトを付けるユーティリティメソッド。
   * Promise が完了したらタイムアウトを適切に解除する。
   * 【補足】Promise.race で「本体」と「timeoutMs 後に reject する Promise」を競わせ、先に決着した方を採用する。
   * 本体が先に終わったら clearTimeout してタイマーを残さない（イベントループがタイマーで終了を妨げられないように）。
   */
  private withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    operationType = 'Operation',
  ): Promise<T> {
    let timeoutId: NodeJS.Timeout;

    return Promise.race([
      promise.finally(() => {
        // Clear timeout when main promise completes (success or failure)
        // 本体の Promise が完了したら（成功でも失敗でも）タイムアウトを解除する
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
      }),
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(
          () =>
            reject(
              new Error(`${operationType} timed out after ${timeoutMs}ms`),
            ),
          timeoutMs,
        );
      }),
    ]);
  }

  /**
   * Perform the actual file check and reload operation
   * This is separated to enable proper promise-based synchronization
   *
   * 日本語
   * 実際のファイル確認と再読み込みを行う。
   * Promise による適切な同期ができるよう、別メソッドに分けている。
   * 【補足】fs.stat（3 秒タイムアウト付き）で mtime を取り、前回より新しければ reloadCredentialsFromFile() で読み直す。
   * ファイルが無い（ENOENT）場合はメモリ上の認証情報を保持したまま fileModTime だけ 0 に戻し、
   * それ以外のアクセスエラーはキャッシュを消して FILE_ACCESS_ERROR を投げる。
   */
  private async performFileCheck(
    qwenClient: IQwenOAuth2Client | undefined,
    checkTime: number,
  ): Promise<void> {
    // Update lastCheck atomically at the start to prevent other calls from proceeding
    // 他の呼び出しが先に進まないよう、最初に lastCheck を一括で更新する
    this.memoryCache.lastCheck = checkTime;

    try {
      const filePath = this.getCredentialFilePath();

      const stats = await this.withTimeout(
        fs.stat(filePath),
        3000,
        'File operation',
      );
      const fileModTime = stats.mtimeMs;

      // Reload credentials if file has been modified since last cache
      // 前回キャッシュ以降にファイルが変更されていれば認証情報を読み直す
      if (fileModTime > this.memoryCache.fileModTime) {
        await this.reloadCredentialsFromFile(qwenClient);
        // Update fileModTime only after successful reload
        // 再読み込みに成功した後でだけ fileModTime を更新する
        this.memoryCache.fileModTime = fileModTime;
      }
    } catch (error) {
      // Handle file access errors
      // ファイルアクセスのエラーを処理する
      if (
        error instanceof Error &&
        'code' in error &&
        error.code !== 'ENOENT'
      ) {
        // Clear cache atomically for non-missing file errors
        // ファイル不在以外のエラーではキャッシュを一括で消去する
        this.updateCacheState(null, 0, checkTime);

        throw new TokenManagerError(
          TokenError.FILE_ACCESS_ERROR,
          `Failed to access credentials file: ${error.message}`,
          error,
        );
      }

      // For missing files (ENOENT), just reset file modification time
      // but keep existing valid credentials in memory if they exist
      //
      // 日本語
      // ファイルが無い（ENOENT）場合は、ファイルの更新時刻だけをリセットし、
      // メモリ上に有効な認証情報があればそのまま保持する
      this.memoryCache.fileModTime = 0;
    }
  }

  /**
   * Force a file check without time-based throttling (used during refresh operations)
   *
   * 日本語
   * 時間による間引きなしでファイル確認を強制する（更新処理の最中に使う）。
   * 【補足】ロック取得後、他プロセスが既に更新済みでないかを確実に確かめるために呼ばれる。
   */
  private async forceFileCheck(qwenClient?: IQwenOAuth2Client): Promise<void> {
    try {
      const filePath = this.getCredentialFilePath();
      const stats = await fs.stat(filePath);
      const fileModTime = stats.mtimeMs;

      // Reload credentials if file has been modified since last cache
      // 前回キャッシュ以降にファイルが変更されていれば認証情報を読み直す
      if (fileModTime > this.memoryCache.fileModTime) {
        await this.reloadCredentialsFromFile(qwenClient);
        // Update cache state atomically
        // キャッシュ状態をまとめて更新する
        this.memoryCache.fileModTime = fileModTime;
        this.memoryCache.lastCheck = Date.now();
      }
    } catch (error) {
      // Handle file access errors
      // ファイルアクセスのエラーを処理する
      if (
        error instanceof Error &&
        'code' in error &&
        error.code !== 'ENOENT'
      ) {
        // Clear cache atomically for non-missing file errors
        // ファイル不在以外のエラーではキャッシュを一括で消去する
        this.updateCacheState(null, 0);

        throw new TokenManagerError(
          TokenError.FILE_ACCESS_ERROR,
          `Failed to access credentials file during refresh: ${error.message}`,
          error,
        );
      }

      // For missing files (ENOENT), just reset file modification time
      // ファイルが無い（ENOENT）場合は、ファイルの更新時刻だけをリセットする
      this.memoryCache.fileModTime = 0;
    }
  }

  /**
   * Load credentials from the file system into memory cache and sync with qwenClient
   *
   * 日本語
   * ファイルシステムから認証情報をメモリキャッシュに読み込み、qwenClient と同期する。
   */
  private async reloadCredentialsFromFile(
    qwenClient?: IQwenOAuth2Client,
  ): Promise<void> {
    try {
      const filePath = this.getCredentialFilePath();
      const content = await fs.readFile(filePath, 'utf-8');
      const parsedData = JSON.parse(content);
      const credentials = validateCredentials(parsedData);

      // Store previous state for rollback
      // ロールバック用に以前の状態を保存する
      const previousCredentials = this.memoryCache.credentials;

      // Update memory cache first
      // まずメモリキャッシュを更新する
      this.memoryCache.credentials = credentials;

      // Sync with qwenClient atomically - rollback on failure
      // qwenClient と一括で同期する — 失敗したらロールバックする
      try {
        if (qwenClient) {
          qwenClient.setCredentials(credentials);
        }
      } catch (clientError) {
        // Rollback memory cache on client sync failure
        // クライアントとの同期に失敗したらメモリキャッシュをロールバックする
        this.memoryCache.credentials = previousCredentials;
        throw clientError;
      }
    } catch (error) {
      // Log validation errors for debugging but don't throw
      // 検証エラーはデバッグ用にログへ出すが、例外は投げない
      if (
        error instanceof Error &&
        error.message.includes('Invalid credentials')
      ) {
        debugLogger.warn(
          `Failed to validate credentials file: ${error.message}`,
        );
      }
      // Clear credentials but preserve other cache state
      // 認証情報は消去するが、その他のキャッシュ状態は保持する
      // 【補足】ファイルが壊れている・JSON でない等の場合も、ここでキャッシュを null にして「未ログイン」扱いにする。
      this.memoryCache.credentials = null;
    }
  }

  /**
   * Refresh the OAuth token using file locking to prevent concurrent refreshes
   *
   * 日本語
   * 同時更新を防ぐためファイルロックを使って OAuth トークンを更新する。
   * 【補足】手順:
   *   1. リフレッシュトークンが無ければ NO_REFRESH_TOKEN エラー（呼び出し側はデバイスフローへ）。
   *   2. ロックファイルを取得（他プロセスが更新中なら待つ）。
   *   3. ロック取得後にファイルを強制再確認する（ダブルチェック）。待っている間に他プロセスが更新済みなら、
   *      そのトークンを使い、サーバーへの更新要求はしない（リフレッシュトークンの二重使用を避ける）。
   *   4. qwenClient.refreshAccessToken() で更新し、メモリ・クライアント・ファイルに反映する。
   *   5. CredentialsClearRequiredError（リフレッシュトークン失効）はキャッシュを消して REFRESH_FAILED に、
   *      メッセージにより通信系と判定できるものは NETWORK_ERROR に変換する。
   *   6. finally で、取得していればロックを解放する。
   *
   * @param qwenClient - The OAuth2 client instance（OAuth2 クライアントのインスタンス）
   * @param forceRefresh - If true, skip checking if token is already valid after getting lock（true ならロック取得後に既存トークンの有効性確認を省略する）
   * @returns Promise resolving to refreshed credentials（更新後の認証情報で解決される Promise）
   * @throws TokenManagerError if refresh fails or lock cannot be acquired（更新失敗またはロック取得不可の場合）
   */
  private async performTokenRefresh(
    qwenClient: IQwenOAuth2Client,
    forceRefresh = false,
  ): Promise<QwenCredentials> {
    const startTime = Date.now();
    const lockPath = this.getLockFilePath();
    let lockAcquired = false;

    try {
      // Check if we have a refresh token before attempting refresh
      // 更新を試みる前にリフレッシュトークンがあるか確認する
      const currentCredentials = qwenClient.getCredentials();
      if (!currentCredentials.refresh_token) {
        throw new TokenManagerError(
          TokenError.NO_REFRESH_TOKEN,
          'No refresh token available for token refresh',
        );
      }

      // Acquire distributed file lock
      // プロセス間で共有するファイルロックを取得する
      await this.acquireLock(lockPath);
      lockAcquired = true;

      // Check if the operation is taking too long
      // 処理に時間がかかりすぎていないか確認する
      const lockAcquisitionTime = Date.now() - startTime;
      if (lockAcquisitionTime > 5000) {
        // 5 seconds warning threshold
        // 警告を出すしきい値は 5 秒
        debugLogger.warn(
          `Token refresh lock acquisition took ${lockAcquisitionTime}ms`,
        );
      }

      // Double-check if another process already refreshed the token (unless force refresh is requested)
      // Skip the time-based throttling since we're already in a locked refresh operation
      //
      // 日本語
      // 他のプロセスが既にトークンを更新していないか再確認する（強制更新が要求された場合を除く）。
      // すでにロック済みの更新処理中なので、時間による間引きは省略する。
      await this.forceFileCheck(qwenClient);

      // Use refreshed credentials if they're now valid (unless force refresh is requested)
      // 更新済みの認証情報が今有効ならそれを使う（強制更新が要求された場合を除く）
      if (
        !forceRefresh &&
        this.memoryCache.credentials &&
        this.isTokenValid(this.memoryCache.credentials)
      ) {
        // No need to call qwenClient.setCredentials here as checkAndReloadIfNeeded already did it
        // checkAndReloadIfNeeded が既に行っているので、ここで qwenClient.setCredentials を呼ぶ必要はない
        // 【注意: 実装との差異】直前で呼んでいるのは checkAndReloadIfNeeded ではなく forceFileCheck。
        // 実際には forceFileCheck → reloadCredentialsFromFile が setCredentials を行っている。
        return this.memoryCache.credentials;
      }

      // Perform the actual token refresh
      // 実際のトークン更新を行う
      const response = await qwenClient.refreshAccessToken();

      // Check if the token refresh is taking too long
      // トークン更新に時間がかかりすぎていないか確認する
      const totalOperationTime = Date.now() - startTime;
      if (totalOperationTime > 10000) {
        // 10 seconds warning threshold
        // 警告を出すしきい値は 10 秒
        debugLogger.warn(
          `Token refresh operation took ${totalOperationTime}ms`,
        );
      }

      if (!response || isErrorResponse(response)) {
        const errorData = response as ErrorData;
        throw new TokenManagerError(
          TokenError.REFRESH_FAILED,
          `Token refresh failed: ${errorData?.error || 'Unknown error'} - ${errorData?.error_description || 'No details provided'}`,
        );
      }

      const tokenData = response as TokenRefreshData;

      if (!tokenData.access_token) {
        throw new TokenManagerError(
          TokenError.REFRESH_FAILED,
          'Failed to refresh access token: no token returned',
        );
      }

      // Create updated credentials object
      // 更新後の認証情報オブジェクトを作る
      const credentials: QwenCredentials = {
        access_token: tokenData.access_token,
        token_type: tokenData.token_type,
        refresh_token:
          tokenData.refresh_token || currentCredentials.refresh_token,
        resource_url: tokenData.resource_url,
        expiry_date: Date.now() + tokenData.expires_in * 1000,
      };

      // Update memory cache and client credentials atomically
      // メモリキャッシュとクライアントの認証情報をまとめて更新する
      this.memoryCache.credentials = credentials;
      qwenClient.setCredentials(credentials);

      // Persist to file and update modification time
      // ファイルに永続化し、更新時刻を更新する
      await this.saveCredentialsToFile(credentials);

      return credentials;
    } catch (error) {
      // Handle credentials clear required error (400 status from refresh)
      // 認証情報の消去が必要なエラー（更新時の 400 ステータス。実装上は 401 も含む）を処理する
      if (error instanceof CredentialsClearRequiredError) {
        debugLogger.debug(
          'SharedTokenManager: Clearing memory cache due to credentials clear requirement',
        );
        // Clear memory cache when credentials need to be cleared
        // 認証情報を消去する必要がある場合はメモリキャッシュを消去する
        this.memoryCache.credentials = null;
        this.memoryCache.fileModTime = 0;
        // Reset any ongoing refresh promise as the credentials are no longer valid
        // 認証情報はもう有効でないので、進行中の更新 Promise をリセットする
        this.refreshPromise = null;

        throw new TokenManagerError(
          TokenError.REFRESH_FAILED,
          error.message,
          error,
        );
      }

      if (error instanceof TokenManagerError) {
        throw error;
      }

      // Handle network-related errors
      // ネットワーク関連のエラーを処理する（メッセージ中のキーワードで判定）
      if (
        error instanceof Error &&
        (error.message.includes('fetch') ||
          error.message.includes('network') ||
          error.message.includes('timeout'))
      ) {
        throw new TokenManagerError(
          TokenError.NETWORK_ERROR,
          `Network error during token refresh: ${error.message}`,
          error,
        );
      }

      throw new TokenManagerError(
        TokenError.REFRESH_FAILED,
        `Unexpected error during token refresh: ${error instanceof Error ? error.message : String(error)}`,
        error,
      );
    } finally {
      // Only release the file lock if it was successfully acquired
      // ファイルロックは取得に成功した場合だけ解放する
      if (lockAcquired) {
        await this.releaseLock(lockPath);
      }
    }
  }

  /**
   * Save credentials to file and update the cached file modification time
   *
   * 日本語
   * 認証情報をファイルに保存し、キャッシュしているファイルの更新時刻を更新する。
   * 【補足】ディレクトリは 0o700、ファイルは 0o600（所有者のみ）で作成する。
   * 保存後の mtime を記録しておくことで、自分の書き込みを「他プロセスによる更新」と誤認して再読み込みしないようにする。
   *
   * @param credentials - The credentials to save（保存する認証情報）
   */
  private async saveCredentialsToFile(
    credentials: QwenCredentials,
  ): Promise<void> {
    const filePath = this.getCredentialFilePath();
    const dirPath = path.dirname(filePath);

    // Create directory with restricted permissions
    // 制限された権限でディレクトリを作成する
    try {
      await this.withTimeout(
        fs.mkdir(dirPath, { recursive: true, mode: 0o700 }),
        5000,
        'File operation',
      );
    } catch (error) {
      throw new TokenManagerError(
        TokenError.FILE_ACCESS_ERROR,
        `Failed to create credentials directory: ${error instanceof Error ? error.message : String(error)}`,
        error,
      );
    }

    const credString = JSON.stringify(credentials, null, 2);

    try {
      // Don't wrap atomicWriteFile in withTimeout: a timeout would reject
      // our caller while the rename can still complete after the lock is
      // released, potentially overwriting another process's newer
      // credentials. Atomic write is durable by design — accept whatever
      // latency the I/O takes. (See PR #4095 Phase 2 Codex review round 3.)
      //
      // 日本語
      // atomicWriteFile を withTimeout で包まないこと: タイムアウトすると呼び出し元には reject が返るが、
      // rename はロック解放後にも完了しうるため、他プロセスの新しい認証情報を上書きしてしまう可能性がある。
      // 原子的書き込みは設計上確実に完了させるものなので、I/O にかかる遅延はそのまま受け入れる。
      // （PR #4095 Phase 2 の Codex レビュー第 3 ラウンドを参照）
      // 【補足】forceMode は既存ファイルでも権限を強制、noFollow はシンボリックリンクを辿らない指定。
      await atomicWriteFile(filePath, credString, {
        mode: 0o600,
        forceMode: true,
        noFollow: true,
      });

      // Update cached file modification time atomically after successful write
      // 書き込み成功後、キャッシュしているファイルの更新時刻を更新する
      const stats = await this.withTimeout(
        fs.stat(filePath),
        5000,
        'File operation',
      );
      this.memoryCache.fileModTime = stats.mtimeMs;
    } catch (error) {
      throw new TokenManagerError(
        TokenError.FILE_ACCESS_ERROR,
        `Failed to write credentials file: ${error instanceof Error ? error.message : String(error)}`,
        error,
      );
    }
  }

  /**
   * Check if the token is valid and not expired
   *
   * 日本語
   * トークンが有効で期限切れでないか確認する。
   * 【補足】失効時刻の 30 秒前（TOKEN_REFRESH_BUFFER_MS）からは無効扱いにし、リクエスト中の失効を避ける。
   *
   * @param credentials - The credentials to validate（検証する認証情報）
   * @returns true if token is valid and not expired, false otherwise（有効かつ期限内なら true、それ以外は false）
   */
  private isTokenValid(credentials: QwenCredentials): boolean {
    if (!credentials.expiry_date || !credentials.access_token) {
      return false;
    }
    return Date.now() < credentials.expiry_date - TOKEN_REFRESH_BUFFER_MS;
  }

  /**
   * Get the full path to the credentials file
   *
   * 日本語
   * 認証情報ファイルのフルパスを取得する（~/.qwen/oauth_creds.json）。
   *
   * @returns The absolute path to the credentials file（認証情報ファイルの絶対パス）
   */
  private getCredentialFilePath(): string {
    return path.join(Storage.getGlobalQwenDir(), QWEN_CREDENTIAL_FILENAME);
  }

  /**
   * Get the full path to the lock file
   *
   * 日本語
   * ロックファイルのフルパスを取得する（~/.qwen/oauth_creds.lock）。
   *
   * @returns The absolute path to the lock file（ロックファイルの絶対パス）
   */
  private getLockFilePath(): string {
    return path.join(Storage.getGlobalQwenDir(), QWEN_LOCK_FILENAME);
  }

  /**
   * Acquire a file lock to prevent other processes from refreshing tokens simultaneously
   *
   * 日本語
   * 他のプロセスが同時にトークンを更新しないよう、ファイルロックを取得する。
   * 【補足】仕組み:
   *   - `flag: 'wx'` は「存在しなければ作成、存在すれば EEXIST で失敗」する排他的作成。OS レベルで原子的なので、
   *     複数プロセスが同時に試みても成功するのは 1 つだけ（これがロックの本体）。
   *   - 中身にはランダム UUID を書き、解放時に自分のロックか確認する。
   *   - 既存ロックが LOCK_TIMEOUT_MS より古ければ、異常終了したプロセスの残骸とみなし、
   *     rename で退避してから削除する（直接 unlink すると、他プロセスが同時に新しいロックを作った場合に
   *     それを消してしまう競合があるため）。
   *   - それ以外は指数バックオフ（100ms から 1.5 倍ずつ、最大 2 秒）で待って再試行し、最大 20 回で LOCK_TIMEOUT。
   *
   * @param lockPath - Path to the lock file（ロックファイルのパス）
   * @throws TokenManagerError if lock cannot be acquired within timeout period（タイムアウト期間内にロックを取得できない場合）
   */
  private async acquireLock(lockPath: string): Promise<void> {
    const { maxAttempts, attemptInterval, maxInterval } = this.lockConfig;
    const lockId = randomUUID(); // Use random UUID instead of PID for security （安全のため PID ではなくランダムな UUID を使う）

    let currentInterval = attemptInterval;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        // Attempt to create lock file atomically (exclusive mode)
        // ロックファイルの原子的な作成を試みる（排他モード）
        await fs.writeFile(lockPath, lockId, { flag: 'wx' });
        this.lockOwnerId = lockId;
        return; // Successfully acquired lock （ロック取得に成功）
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          // Lock file already exists, check if it's stale
          // ロックファイルが既に存在する。古い（stale）ものか確認する
          try {
            const stats = await fs.stat(lockPath);
            const lockAge = Date.now() - stats.mtimeMs;

            // Remove stale locks that exceed timeout
            // タイムアウトを超えた古いロックを削除する
            if (lockAge > LOCK_TIMEOUT_MS) {
              // Use atomic rename operation to avoid race condition
              // 競合状態を避けるため原子的な rename 操作を使う
              const tempPath = `${lockPath}.stale.${randomUUID()}`;
              try {
                // Atomic move to temporary location
                // 一時的な場所へ原子的に移動する
                await fs.rename(lockPath, tempPath);
                // Clean up the temporary file
                // 一時ファイルを片付ける
                await fs.unlink(tempPath);
                debugLogger.warn(
                  `Removed stale lock file: ${lockPath} (age: ${lockAge}ms)`,
                );
                continue; // Retry lock acquisition immediately （すぐにロック取得を再試行する）
              } catch (renameError) {
                // Lock might have been removed by another process, continue trying
                // 他のプロセスがロックを削除した可能性がある。試行を続ける
                debugLogger.warn(
                  `Failed to remove stale lock file ${lockPath}: ${renameError instanceof Error ? renameError.message : String(renameError)}`,
                );
                // Continue - the lock might have been removed by another process
                // 続行する — 他のプロセスがロックを削除した可能性がある
              }
            }
          } catch (statError) {
            // Can't stat lock file, it might have been removed, continue trying
            // ロックファイルを stat できない。削除された可能性があるので試行を続ける
            debugLogger.warn(
              `Failed to stat lock file ${lockPath}: ${statError instanceof Error ? statError.message : String(statError)}`,
            );
          }

          // Wait before retrying with exponential backoff
          // 指数バックオフで待ってから再試行する
          await new Promise((resolve) => setTimeout(resolve, currentInterval));
          // Increase interval for next attempt (exponential backoff), but cap at maxInterval
          // 次の試行に向けて間隔を延ばす（指数バックオフ）。ただし maxInterval を上限とする
          currentInterval = Math.min(currentInterval * 1.5, maxInterval);
        } else {
          throw new TokenManagerError(
            TokenError.FILE_ACCESS_ERROR,
            `Failed to create lock file: ${error instanceof Error ? error.message : String(error)}`,
            error,
          );
        }
      }
    }

    throw new TokenManagerError(
      TokenError.LOCK_TIMEOUT,
      'Failed to acquire file lock for token refresh: timeout exceeded',
    );
  }

  /**
   * Release the file lock
   *
   * 日本語
   * ファイルロックを解放する。
   *
   * @param lockPath - Path to the lock file（ロックファイルのパス）
   */
  private async releaseLock(lockPath: string): Promise<void> {
    const ownerId = this.lockOwnerId;
    try {
      // Only remove the lock while this process still owns it. A slow refresh
      // may have let another process evict our lock and take over.
      //
      // 日本語
      // このプロセスがまだ所有している間だけロックを削除する。更新が遅いと、
      // 他のプロセスが自分のロックを追い出して引き継いでいる可能性がある。
      if (
        ownerId !== null &&
        (await fs.readFile(lockPath, 'utf8')) === ownerId
      ) {
        await fs.unlink(lockPath);
      }
      this.lockOwnerId = null;
    } catch (error) {
      // A missing lock means ownership has already ended; any other failure
      // keeps the token so the exit handler can retry.
      //
      // 日本語
      // ロックが存在しなければ所有はすでに終わっている。それ以外の失敗では、
      // 終了ハンドラーが再試行できるよう所有権トークンを保持したままにする。
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.lockOwnerId = null;
      } else {
        debugLogger.warn(
          `Failed to release lock file ${lockPath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  /**
   * Atomically update cache state to prevent inconsistent intermediate states
   *
   * 日本語
   * 不整合な中間状態を防ぐため、キャッシュ状態をまとめて（新しいオブジェクトで丸ごと）更新する。
   * @param credentials - New credentials to cache（キャッシュする新しい認証情報）
   * @param fileModTime - File modification time（ファイルの更新時刻）
   * @param lastCheck - Last check timestamp (optional, defaults to current time)（最終確認時刻。省略時は現在時刻）
   */
  private updateCacheState(
    credentials: QwenCredentials | null,
    fileModTime: number,
    lastCheck?: number,
  ): void {
    this.memoryCache = {
      credentials,
      fileModTime,
      lastCheck: lastCheck ?? Date.now(),
    };
  }

  /**
   * Clear all cached data and reset the manager to initial state
   *
   * 日本語
   * キャッシュ済みのデータをすべて消去し、マネージャーを初期状態に戻す。
   * 【補足】lastCheck も 0 にするので、次の getValidCredentials() では間引きされずに必ずファイルを確認する。
   * 呼び出し元: ./qwenOAuth2.ts の cacheQwenCredentials() / clearQwenCredentials()、./qwenContentGenerator.ts の clearToken()。
   */
  clearCache(): void {
    this.updateCacheState(null, 0, 0);
    this.refreshPromise = null;
    this.checkPromise = null;
  }

  /**
   * Get the current cached credentials (may be expired)
   *
   * 日本語
   * 現在キャッシュされている認証情報を取得する（期限切れの可能性あり）。
   *
   * @returns The currently cached credentials or null（現在キャッシュされている認証情報、または null）
   */
  getCurrentCredentials(): QwenCredentials | null {
    return this.memoryCache.credentials;
  }

  /**
   * Check if there's an ongoing refresh operation
   *
   * 日本語
   * 進行中の更新処理があるか確認する。
   *
   * @returns true if refresh is in progress, false otherwise（更新中なら true、それ以外は false）
   */
  isRefreshInProgress(): boolean {
    return this.refreshPromise !== null;
  }

  /**
   * Set lock configuration for testing purposes
   *
   * 日本語
   * テスト用にロック設定を変更する（指定しなかった項目は既定値）。
   * 【補足】`Partial<LockConfig>` は全プロパティを省略可能にした型。
   * @param config - Lock configuration（ロック設定）
   */
  setLockConfig(config: Partial<LockConfig>): void {
    this.lockConfig = { ...DEFAULT_LOCK_CONFIG, ...config };
  }

  /**
   * Clean up event listeners (primarily for testing)
   *
   * 日本語
   * イベントリスナーを後始末する（主にテスト用）。保持中のロックがあれば削除してから、
   * process に登録した終了ハンドラーを解除する。
   */
  cleanup(): void {
    if (this.cleanupFunction && this.cleanupHandlersRegistered) {
      this.cleanupFunction();

      process.removeListener('exit', this.cleanupFunction);
      process.removeListener('SIGINT', this.cleanupFunction);
      process.removeListener('SIGTERM', this.cleanupFunction);
      process.removeListener('uncaughtException', this.cleanupFunction);
      process.removeListener('unhandledRejection', this.cleanupFunction);

      this.cleanupHandlersRegistered = false;
      this.cleanupFunction = null;
    }
  }

  /**
   * Get a summary of the current state for debugging
   *
   * 日本語
   * デバッグ用に現在の状態の概要を取得する。
   *
   * @returns Object containing current state information（現在の状態情報を含むオブジェクト）
   */
  getDebugInfo(): {
    hasCredentials: boolean;
    credentialsExpired: boolean;
    isRefreshing: boolean;
    cacheAge: number;
  } {
    const hasCredentials = !!this.memoryCache.credentials;
    const credentialsExpired = hasCredentials
      ? !this.isTokenValid(this.memoryCache.credentials!)
      : false;

    return {
      hasCredentials,
      credentialsExpired,
      isRefreshing: this.isRefreshInProgress(),
      cacheAge: Date.now() - this.memoryCache.lastCheck,
    };
  }
}
