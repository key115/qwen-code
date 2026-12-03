/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 *
 */

// 【補足】このファイルの役割: sharedTokenManager.ts の SharedTokenManager（Qwen OAuth のトークンを
// プロセス内・複数プロセス間で共有管理するシングルトン）の単体テスト。
// 実ファイルには触れず、node:fs / node:os / node:path / atomicFileWrite をすべてモックにして、
// stat の mtime（更新時刻）や writeFile の成否を各テストで指定することで、次の動作を検証する:
// - メモリキャッシュの利用、ファイル更新時の再読み込み、期限切れ時のリフレッシュ
// - 同時リフレッシュの集約（リフレッシュトークンは使い捨てなので二重実行を避ける）
// - ロックファイル（oauth_creds.lock、flag 'wx' = 既存なら失敗する排他作成）の取得・解放・古いロックの除去
// - プロセス終了時のロック掃除で、他プロセスのロックを消さないこと
// - 各種エラーの TokenManagerError への変換
// private なフィールド（memoryCache・lockOwnerId 等）は型を外して直接読み書きして状態を作っている。
import type { Mock } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs, readFileSync, unlinkSync, type Stats } from 'node:fs';
import * as os from 'os';
import path from 'node:path';

import {
  SharedTokenManager,
  TokenManagerError,
  TokenError,
} from './sharedTokenManager.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import type {
  IQwenOAuth2Client,
  QwenCredentials,
  TokenRefreshData,
  ErrorData,
} from './qwenOAuth2.js';

// Mock external dependencies
// 外部依存をモックにする
// 【補足】fs はトークン管理が使う関数だけを vi.fn にした偽物、atomicWriteFile（一時ファイル→rename の原子的書き込み）は
// 常に成功する偽物、os.homedir はテストごとに固定値を返す。path は本物の動作を保ちつつ join / dirname を
// 差し替え可能にしている（beforeEach で POSIX 形式の動作に固定し、OS によるパス区切りの違いを無くす）。
vi.mock('node:fs', () => ({
  promises: {
    stat: vi.fn(),
    readFile: vi.fn(),
    writeFile: vi.fn(),
    mkdir: vi.fn(),
    unlink: vi.fn(),
    rename: vi.fn(),
  },
  unlinkSync: vi.fn(),
  readFileSync: vi.fn(),
}));

vi.mock('../utils/atomicFileWrite.js', () => ({
  atomicWriteFile: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('node:os', () => ({
  homedir: vi.fn(),
}));

vi.mock('node:path', async (importOriginal) => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const actual: any = await importOriginal();
  return {
    ...actual,
    default: {
      ...actual.default,
      join: vi.fn((...args: string[]) => actual.default.join(...args)),
      dirname: vi.fn((p: string) => actual.default.dirname(p)),
    },
  };
});

/** Read a private property for testing. （テスト用に private プロパティを読む。TypeScript の private はコンパイル時だけの制約なので実行時には読める） */
function getPrivateProperty<T>(obj: unknown, property: string): T {
  return (obj as Record<string, T>)[property];
}

/** Set a private property for testing. （テスト用に private プロパティを書き換える） */
function setPrivateProperty<T>(obj: unknown, property: string, value: T): void {
  (obj as Record<string, T>)[property] = value;
}

/** The manager's private in-memory credential cache. （マネージャーの private なメモリキャッシュ。credentials = キャッシュ中の資格情報、fileModTime = 読み込んだ時点のファイル mtime、lastCheck = 最後にファイルを確認した時刻） */
function cacheOf(manager: SharedTokenManager) {
  return getPrivateProperty<{
    credentials: QwenCredentials | null;
    fileModTime: number;
    lastCheck: number;
  }>(manager, 'memoryCache');
}

/** Builds `<kind>_access_token` credentials expiring `expiresInMs` from now. （現在から expiresInMs 後に期限切れになる `<kind>_access_token` の資格情報を作る関数を返す。関数を返す関数＝カリー化） */
const credentialsFactory =
  (kind: string, expiresInMs: number) =>
  (overrides: Partial<QwenCredentials> = {}): QwenCredentials => ({
    access_token: `${kind}_access_token`,
    refresh_token: `${kind}_refresh_token`,
    token_type: 'Bearer',
    expiry_date: Date.now() + expiresInMs,
    resource_url: 'https://api.example.com',
    ...overrides,
  });
/** Creates valid (1 hour from now) or expired (1 hour ago) credentials. （有効な＝1 時間後に期限切れ、または期限切れ＝1 時間前に失効した資格情報を作る） */
const createValidCredentials = credentialsFactory('valid', 3600000);
const createExpiredCredentials = credentialsFactory('expired', -3600000);

/** Creates a mock QwenOAuth2Client for testing. （テスト用の QwenOAuth2Client モックを作る。setCredentials で内部の資格情報が更新され、getCredentials で読める） */
function createMockQwenClient(
  initialCredentials: Partial<QwenCredentials> = {},
): IQwenOAuth2Client {
  let credentials = credentialsFactory('mock', 3600000)(initialCredentials);

  return {
    setCredentials: vi.fn((creds: QwenCredentials) => {
      credentials = { ...credentials, ...creds };
    }),
    getCredentials: vi.fn(() => credentials),
    getAccessToken: vi.fn(),
    requestDeviceAuthorization: vi.fn(),
    pollDeviceToken: vi.fn(),
    refreshAccessToken: vi.fn(),
  };
}

/** A mock client (expired credentials by default) using `refresh`. （リフレッシュ処理に `refresh` を使うモッククライアント。既定では期限切れの資格情報を持つので、取得時に必ずリフレッシュが走る） */
function refreshingClient(
  refresh: IQwenOAuth2Client['refreshAccessToken'],
  initial: Partial<QwenCredentials> = createExpiredCredentials(),
): IQwenOAuth2Client {
  const client = createMockQwenClient(initial);
  client.refreshAccessToken = refresh;
  return client;
}

/** A bare client stub whose getCredentials returns `credentials` as-is. （getCredentials が `credentials` をそのまま返す最小限のスタブ） */
function stubClient(credentials: unknown, refreshAccessToken = vi.fn()) {
  return {
    getCredentials: vi.fn().mockReturnValue(credentials),
    setCredentials: vi.fn(),
    getAccessToken: vi.fn(),
    requestDeviceAuthorization: vi.fn(),
    pollDeviceToken: vi.fn(),
    refreshAccessToken,
  };
}

/** Expired credentials without a resource_url. （resource_url を持たない期限切れの資格情報） */
const staleCredentials = () => ({
  access_token: 'expired-token',
  refresh_token: 'expired-refresh',
  token_type: 'Bearer',
  expiry_date: Date.now() - 1000, // Expired （期限切れ）
});

/** Creates a successful token refresh response. （トークンのリフレッシュ成功応答を作る） */
function createSuccessfulRefreshResponse(
  overrides: Partial<TokenRefreshData> = {},
): TokenRefreshData {
  return {
    access_token: 'fresh_access_token',
    token_type: 'Bearer',
    expires_in: 3600,
    refresh_token: 'new_refresh_token',
    resource_url: 'https://api.example.com',
    ...overrides,
  };
}

/** Creates an error response. （エラー応答を作る。既定は invalid_grant = リフレッシュトークンが無効） */
function createErrorResponse(
  error = 'invalid_grant',
  description = 'Token expired',
): ErrorData {
  return {
    error,
    error_description: description,
  };
}

/** A refresh result the test resolves by hand. （テストから手動で完了させるリフレッシュ結果。「リフレッシュ中」の状態を任意の長さだけ維持するのに使う） */
function deferredRefresh() {
  let resolve!: (value: TokenRefreshData) => void;
  const promise = new Promise<TokenRefreshData>((r) => (resolve = r));
  return { promise, resolve };
}

// 【補足】「ファイルが存在しない」エラー（code: ENOENT）を作るヘルパー。
const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

describe('SharedTokenManager', () => {
  let tokenManager: SharedTokenManager;

  // Get mocked modules
  // モック化したモジュールを取得する（vi.mocked は型をモックの型として扱うためのヘルパーで、実行時は同じオブジェクト）
  const mockFs = vi.mocked(fs);
  const mockOs = vi.mocked(os);
  const mockPath = vi.mocked(path);
  const mockUnlinkSync = vi.mocked(unlinkSync);
  const mockReadFileSync = vi.mocked(readFileSync);

  /** stat resolves with `mtimeMs`. （stat が更新時刻 `mtimeMs` を返すようにする） */
  const statAt = (mtimeMs: number) =>
    mockFs.stat.mockResolvedValue({ mtimeMs } as Stats);

  /** Each named fs operation resolves to undefined. （指定した fs 操作をすべて成功（undefined で解決）させる） */
  const resolveFs = (
    ...ops: Array<'writeFile' | 'mkdir' | 'rename' | 'unlink'>
  ): void => {
    for (const op of ops) (mockFs[op] as Mock).mockResolvedValue(undefined);
  };

  // 【補足】getValidCredentials() が指定のエラー（クラスまたはメッセージの一部）で reject されることを検証するヘルパー。
  const expectRejects = (
    client: IQwenOAuth2Client,
    error: unknown = TokenManagerError,
    manager = tokenManager,
  ) =>
    expect(manager.getValidCredentials(client)).rejects.toThrow(
      error as string,
    );

  beforeEach(() => {
    // Clean up any existing instance's listeners first
    // まず既存インスタンスのリスナー（process の exit ハンドラー等）を片付ける
    getPrivateProperty<SharedTokenManager | null>(
      SharedTokenManager,
      'instance',
    )?.cleanup();

    // Reset all mocks
    // すべてのモックをリセットする
    vi.clearAllMocks();

    // Setup default mock implementations
    // モックの既定の実装を設定する
    mockOs.homedir.mockReturnValue('/home/user');
    mockPath.join.mockImplementation((...args) => args.join('/'));
    mockPath.dirname.mockImplementation((filePath) => {
      // Handle undefined/null input gracefully
      // undefined / null が渡されても落ちないようにする
      if (!filePath || typeof filePath !== 'string') {
        return '/home/user/.qwen'; // Return the expected directory path （想定されるディレクトリパスを返す）
      }
      const parts = filePath.split('/');
      const result = parts.slice(0, -1).join('/');
      return result || '/';
    });

    // Reset singleton instance for each test
    // テストごとにシングルトンのインスタンスを作り直す（前のテストの状態を持ち越さないため）
    setPrivateProperty(SharedTokenManager, 'instance', null);
    tokenManager = SharedTokenManager.getInstance();
  });

  afterEach(() => {
    // Clean up listeners after each test
    // 各テスト後にリスナーを片付ける
    tokenManager?.cleanup();
  });

  // 【補足】シングルトン: getInstance() は常に同じインスタンスを返す。プロセス内のどこから呼んでも
  // 同じキャッシュとリフレッシュ状態を共有するため（Java の static なシングルトンと同じ考え方）。
  describe('Singleton Pattern', () => {
    it('should return the same instance when called multiple times', () => {
      const instance1 = SharedTokenManager.getInstance();
      const instance2 = SharedTokenManager.getInstance();

      expect(instance1).toBe(instance2);
      expect(instance1).toBe(tokenManager);
    });

    it('should create a new instance after reset', () => {
      const instance1 = SharedTokenManager.getInstance();

      // Reset singleton for testing
      // テストのためにシングルトンをリセットする
      setPrivateProperty(SharedTokenManager, 'instance', null);
      const instance2 = SharedTokenManager.getInstance();

      expect(instance1).not.toBe(instance2);
    });
  });

  // 【補足】getValidCredentials(): 有効な資格情報を返すメイン API。キャッシュが有効ならそれを返し、
  // ファイルが更新されていれば読み直し、期限切れ（または forceRefresh）ならリフレッシュする。
  describe('getValidCredentials', () => {
    it('should return valid cached credentials without refresh', async () => {
      const mockClient = createMockQwenClient();
      const validCredentials = createValidCredentials();

      // Mock file operations to indicate no file changes
      // ファイルが変更されていないことを示すように fs 操作をモックする
      statAt(1000);

      // Manually set cached credentials
      // キャッシュに資格情報を手動で設定する
      tokenManager.clearCache();
      const memoryCache = cacheOf(tokenManager);
      memoryCache.credentials = validCredentials;
      memoryCache.fileModTime = 1000;
      memoryCache.lastCheck = Date.now();

      const result = await tokenManager.getValidCredentials(mockClient);

      expect(result).toEqual(validCredentials);
      expect(mockClient.refreshAccessToken).not.toHaveBeenCalled();
    });

    // 【補足】期限切れなら refreshAccessToken を呼んで新しいトークンを得て、クライアントにも setCredentials で反映すること。
    it('should refresh expired credentials', async () => {
      const refreshResponse = createSuccessfulRefreshResponse();
      const mockClient = refreshingClient(
        vi.fn().mockResolvedValue(refreshResponse),
      );

      // writeFile is still needed for the wx lock path; the credential
      // save routes through the mocked atomicWriteFile.
      //
      // 日本語
      // ロックファイルの作成（flag 'wx'）には引き続き writeFile が必要。資格情報の保存は、
      // モック化した atomicWriteFile を経由する。
      statAt(1000);
      resolveFs('writeFile', 'mkdir');

      const result = await tokenManager.getValidCredentials(mockClient);

      expect(result.access_token).toBe(refreshResponse.access_token);
      expect(mockClient.refreshAccessToken).toHaveBeenCalled();
      expect(mockClient.setCredentials).toHaveBeenCalled();
    });

    it('wraps atomicWriteFile failure in TokenManagerError(FILE_ACCESS_ERROR)', async () => {
      // PR #4333 review fold-in: saveCredentialsToFile's catch block that
      // maps disk-full / permission-denied to TokenManagerError was never
      // exercised (atomicWriteFile is mocked as always-successful). Catches
      // a regression that swallowed the failure (or skipped the cache-mtime
      // update on failure).
      //
      // 日本語
      // PR #4333 のレビュー指摘の取り込み: saveCredentialsToFile の catch ブロック（ディスク満杯や
      // 権限エラーを TokenManagerError に変換する部分）は、atomicWriteFile が常に成功するモックだったため
      // 一度も実行されていなかった。失敗を握りつぶす（あるいは失敗時にキャッシュの mtime 更新を飛ばす）
      // 退行を検出するためのテスト。
      // 【補足】ここでは atomicWriteFile を 1 回だけ ENOSPC（空き容量なし）で失敗させ、
      // エラー種別が FILE_ACCESS_ERROR で元のメッセージ（ENOSPC）を含むことを確認する。
      const mockClient = refreshingClient(
        vi.fn().mockResolvedValue(createSuccessfulRefreshResponse()),
      );
      statAt(1000);
      resolveFs('writeFile', 'mkdir'); // wx lock path still needed （ロックファイル作成のためにまだ必要）
      vi.mocked(atomicWriteFile).mockRejectedValueOnce(
        Object.assign(new Error('ENOSPC: no space left on device'), {
          code: 'ENOSPC',
        }),
      );

      const caught: unknown = await tokenManager
        .getValidCredentials(mockClient)
        .catch((e: unknown) => e);
      expect(caught).toBeInstanceOf(TokenManagerError);
      expect((caught as TokenManagerError).type).toBe(
        TokenError.FILE_ACCESS_ERROR,
      );
      expect((caught as Error).message).toContain('ENOSPC');
    });

    // 【補足】第 2 引数 forceRefresh=true なら、まだ有効な資格情報でもリフレッシュすること
    // （例: サーバーが 401 を返し、期限前でもトークンが無効になったと分かった場合に使う）。
    it('should force refresh when forceRefresh is true', async () => {
      const refreshResponse = createSuccessfulRefreshResponse();
      const mockClient = refreshingClient(
        vi.fn().mockResolvedValue(refreshResponse),
        createValidCredentials(),
      );
      statAt(1000);
      resolveFs('writeFile', 'mkdir');

      const result = await tokenManager.getValidCredentials(mockClient, true);

      expect(result.access_token).toBe(refreshResponse.access_token);
      expect(mockClient.refreshAccessToken).toHaveBeenCalled();
    });

    it('should throw TokenManagerError when refresh token is missing', async () => {
      const mockClient = createMockQwenClient({
        access_token: 'expired_token',
        refresh_token: undefined, // No refresh token （リフレッシュトークンなし）
        expiry_date: Date.now() - 3600000,
      });

      await expectRejects(mockClient);
      await expectRejects(mockClient, 'No refresh token available');
    });

    // 【補足】リフレッシュがエラー応答（invalid_grant）やネットワーク例外で失敗した場合、TokenManagerError に包んで投げること。
    it('should throw TokenManagerError when refresh fails', async () => {
      const mockClient = refreshingClient(
        vi.fn().mockResolvedValue(createErrorResponse()),
      );
      statAt(1000);

      await expectRejects(mockClient);
    });

    it('should handle network errors during refresh', async () => {
      const mockClient = refreshingClient(
        vi.fn().mockRejectedValue(new Error('Network request failed')),
      );
      statAt(1000);

      await expectRejects(mockClient);
    });

    it('should wait for ongoing refresh and return same result', async () => {
      const refresh = deferredRefresh();
      const mockClient = refreshingClient(
        vi.fn().mockReturnValue(refresh.promise),
      );
      statAt(1000);
      resolveFs('writeFile', 'mkdir');

      // Start two concurrent refresh operations, then resolve the refresh
      // 2 つのリフレッシュを同時に開始し、その後リフレッシュを完了させる
      // 【補足】2 つ目の呼び出しは進行中のリフレッシュ（Promise）を共有するので、refreshAccessToken は 1 回だけ呼ばれ、
      // 両者が同じ結果を受け取る。リフレッシュトークンは使い捨てで、二重に使うと 2 回目が失敗するため重要。
      const promise1 = tokenManager.getValidCredentials(mockClient);
      const promise2 = tokenManager.getValidCredentials(mockClient);
      refresh.resolve(createSuccessfulRefreshResponse());

      const [result1, result2] = await Promise.all([promise1, promise2]);

      expect(result1).toEqual(result2);
      expect(mockClient.refreshAccessToken).toHaveBeenCalledTimes(1);
    });

    it('should reload credentials from file when file is modified', async () => {
      const mockClient = createMockQwenClient();
      const fileCredentials = createValidCredentials({
        access_token: 'file_access_token',
      });

      // Mock file operations to simulate file modification
      // ファイルが更新された状況を再現するように fs 操作をモックする
      // 【補足】ファイルの mtime（2000）がキャッシュの記録（1000）より新しい＝他プロセスがトークンを更新したとみなし、
      // ファイルから読み直したトークンを返すこと。
      statAt(2000);
      mockFs.readFile.mockResolvedValue(JSON.stringify(fileCredentials));

      tokenManager.clearCache();
      cacheOf(tokenManager).fileModTime = 1000; // Older than file （ファイルより古い）

      const result = await tokenManager.getValidCredentials(mockClient);

      expect(result.access_token).toBe('file_access_token');
      expect(mockFs.readFile).toHaveBeenCalled();
    });
  });

  // 【補足】メモリキャッシュの基本操作: clearCache() で空になり、getCurrentCredentials() はキャッシュの中身
  // （無ければ null）を同期的に返す。
  describe('Cache Management', () => {
    it('should clear cache', () => {
      tokenManager.clearCache();
      cacheOf(tokenManager).credentials = createValidCredentials();

      tokenManager.clearCache();

      expect(tokenManager.getCurrentCredentials()).toBeNull();
    });

    it('should return current credentials from cache', () => {
      const credentials = createValidCredentials();
      tokenManager.clearCache();
      cacheOf(tokenManager).credentials = credentials;

      expect(tokenManager.getCurrentCredentials()).toEqual(credentials);
    });

    it('should return null when no credentials are cached', () => {
      tokenManager.clearCache();

      expect(tokenManager.getCurrentCredentials()).toBeNull();
    });
  });

  // 【補足】isRefreshInProgress(): リフレッシュ実行中かどうか。完了すると false に戻ること。
  describe('Refresh Status', () => {
    it('should return false when no refresh is in progress', () => {
      expect(tokenManager.isRefreshInProgress()).toBe(false);
    });

    it('should return true when refresh is in progress', async () => {
      const refresh = deferredRefresh();
      const mockClient = refreshingClient(
        vi.fn().mockReturnValue(refresh.promise),
      );

      // Clear cache to ensure refresh is triggered
      // 確実にリフレッシュが走るようにキャッシュを消す
      tokenManager.clearCache();

      // No file initially: stat fails twice, once for
      // checkAndReloadIfNeeded and once for forceFileCheck during refresh.
      //
      // 日本語
      // 最初はファイルが存在しない: stat は 2 回失敗する。1 回目は checkAndReloadIfNeeded、
      // 2 回目はリフレッシュ中の forceFileCheck によるもの。
      mockFs.stat
        .mockRejectedValueOnce(enoent())
        .mockRejectedValueOnce(enoent());
      // Lock and save (the save goes through the atomicWriteFile mock;
      // writeFile is kept for the wx lock).
      //
      // 日本語
      // ロックの取得と保存（保存は atomicWriteFile のモックを通る。writeFile は 'wx' のロック作成用に残す）。
      resolveFs('writeFile', 'mkdir');

      const refreshOperation = tokenManager.getValidCredentials(mockClient);

      // Wait a tick to ensure the refresh promise is set
      // リフレッシュの Promise が設定されるよう、イベントループを 1 周待つ（setImmediate で次のターンまで待機）
      await new Promise((resolve) => setImmediate(resolve));

      expect(tokenManager.isRefreshInProgress()).toBe(true);

      refresh.resolve(createSuccessfulRefreshResponse());
      await refreshOperation;

      expect(tokenManager.isRefreshInProgress()).toBe(false);
    });
  });

  // 【補足】getDebugInfo(): 資格情報の有無・期限切れか・リフレッシュ中か・キャッシュの経過時間を返す診断用 API。
  describe('Debug Info', () => {
    it('should return complete debug information', () => {
      tokenManager.clearCache();
      cacheOf(tokenManager).credentials = createValidCredentials();

      const debugInfo = tokenManager.getDebugInfo();

      expect(debugInfo).toHaveProperty('hasCredentials', true);
      expect(debugInfo).toHaveProperty('credentialsExpired', false);
      expect(debugInfo).toHaveProperty('isRefreshing', false);
      expect(debugInfo).toHaveProperty('cacheAge');
      expect(typeof debugInfo.cacheAge).toBe('number');
    });

    it('should indicate expired credentials in debug info', () => {
      tokenManager.clearCache();
      cacheOf(tokenManager).credentials = createExpiredCredentials();

      const debugInfo = tokenManager.getDebugInfo();

      expect(debugInfo.hasCredentials).toBe(true);
      expect(debugInfo.credentialsExpired).toBe(true);
    });

    it('should indicate no credentials in debug info', () => {
      tokenManager.clearCache();

      const debugInfo = tokenManager.getDebugInfo();

      expect(debugInfo.hasCredentials).toBe(false);
      expect(debugInfo.credentialsExpired).toBe(false);
    });
  });

  // 【補足】エラー処理: TokenManagerError の形と、ファイルアクセス失敗・ファイルなし・ロック取得タイムアウト・
  // 不正なリフレッシュ応答それぞれの扱いを確認する。
  describe('Error Handling', () => {
    it('should create TokenManagerError with correct type and message', () => {
      const error = new TokenManagerError(
        TokenError.REFRESH_FAILED,
        'Token refresh failed',
        new Error('Original error'),
      );

      expect(error).toBeInstanceOf(Error);
      expect(error).toBeInstanceOf(TokenManagerError);
      expect(error.type).toBe(TokenError.REFRESH_FAILED);
      expect(error.message).toBe('Token refresh failed');
      expect(error.name).toBe('TokenManagerError');
      expect(error.originalError).toBeInstanceOf(Error);
    });

    // 【補足】資格情報ファイルの stat が権限エラー（EACCES）で失敗し、かつトークンが期限切れの場合は、
    // 安全にリフレッシュできないので TokenManagerError で失敗すること。
    it('should handle file access errors gracefully', async () => {
      const mockClient = createMockQwenClient(createExpiredCredentials());
      mockFs.stat.mockRejectedValue(
        Object.assign(new Error('Permission denied'), { code: 'EACCES' }),
      );

      await expectRejects(mockClient);
    });

    // 【補足】ファイルが存在しない（ENOENT）だけなら、キャッシュに有効な資格情報があればそれを返すこと。
    it('should handle missing file gracefully', async () => {
      const mockClient = createMockQwenClient();
      const validCredentials = createValidCredentials();
      mockFs.stat.mockRejectedValue(
        Object.assign(new Error('File not found'), { code: 'ENOENT' }),
      );

      // Set valid credentials in cache
      // キャッシュに有効な資格情報を設定する
      cacheOf(tokenManager).credentials = validCredentials;

      const result = await tokenManager.getValidCredentials(mockClient);

      expect(result).toEqual(validCredentials);
    });

    it('should handle lock timeout scenarios', async () => {
      const mockClient = createMockQwenClient(createExpiredCredentials());

      // Configure shorter timeouts for testing
      // テスト用にタイムアウトを短くする（試行 3 回 × 50ms 間隔）
      tokenManager.setLockConfig({
        maxAttempts: 3,
        attemptInterval: 50,
      });

      // Mock stat for file check to pass (no file initially)
      // ファイル確認を通過させるため stat をモックする（最初はファイルなし）
      mockFs.stat.mockRejectedValueOnce(enoent());

      // Lock file writes (flag: 'wx') always hit EEXIST; regular writes
      // succeed.
      //
      // 日本語
      // ロックファイルの作成（flag: 'wx'）は常に EEXIST（既に存在する）で失敗し、通常の書き込みは成功する。
      // 【補足】つまり「別プロセスがずっとロックを持っている」状況を作り、規定回数で諦めて失敗することを確認する。
      const lockError = new Error('File exists') as NodeJS.ErrnoException;
      lockError.code = 'EEXIST';

      mockFs.writeFile.mockImplementation((path, data, options) => {
        if (typeof options === 'object' && options?.flag === 'wx') {
          return Promise.reject(lockError);
        }
        return Promise.resolve(undefined);
      });

      // Lock age checks see a recent (not stale) lock file; unlink
      // simulates lock file removal attempts.
      //
      // 日本語
      // ロックの経過時間の確認では、作られたばかり（古くない）のロックファイルが見える。
      // unlink はロックファイル削除の試みを模擬する。
      // 【補足】ロックが新しいので「古いロック（stale lock）」として強制削除はされず、取得を待ち続けることになる。
      statAt(Date.now());
      resolveFs('unlink');

      await expectRejects(mockClient);
    }, 500); // 500ms timeout for lock test (3 attempts × 50ms = ~150ms + buffer) （ロックのテスト用に 500ms のタイムアウト。試行 3 回 × 50ms ≒ 150ms + 余裕）

    // 【補足】リフレッシュ応答に access_token が無い場合は、不完全な資格情報を保存せずに「no token returned」で失敗すること。
    it('should handle refresh response without access token', async () => {
      // Create a fresh token manager instance to avoid state contamination
      // 状態の持ち越しを避けるため、新しいトークンマネージャーのインスタンスを作る
      setPrivateProperty(SharedTokenManager, 'instance', null);
      const freshTokenManager = SharedTokenManager.getInstance();

      const mockClient = refreshingClient(
        vi.fn().mockResolvedValue({
          token_type: 'Bearer',
          expires_in: 3600,
          // access_token is missing, so we use undefined explicitly
          // access_token が無い応答なので、明示的に undefined を入れる
          access_token: undefined,
        } as Partial<TokenRefreshData>),
      );

      // Completely reset all fs mocks to ensure no contamination
      // 前のテストの影響を受けないよう、fs のモックをすべて完全にリセットする
      mockFs.stat.mockReset();
      mockFs.readFile.mockReset();
      mockFs.writeFile.mockReset();
      mockFs.mkdir.mockReset();
      mockFs.rename.mockReset();
      mockFs.unlink.mockReset();

      // No file initially: stat fails twice, once for
      // checkAndReloadIfNeeded and once for forceFileCheck during refresh.
      //
      // 日本語
      // 最初はファイルが存在しない: stat は 2 回失敗する（checkAndReloadIfNeeded と、リフレッシュ中の forceFileCheck）。
      mockFs.stat
        .mockRejectedValueOnce(enoent())
        .mockRejectedValueOnce(enoent());
      resolveFs('writeFile', 'mkdir'); // lock acquisition （ロック取得用）

      // Clear cache to force refresh
      // キャッシュを消してリフレッシュを強制する
      freshTokenManager.clearCache();

      await expectRejects(mockClient, TokenManagerError, freshTokenManager);
      await expectRejects(mockClient, 'no token returned', freshTokenManager);

      // Clean up the fresh instance
      // 新しく作ったインスタンスを片付ける
      freshTokenManager.cleanup();
    });
  });

  // 【補足】ファイル操作: 資格情報ファイルの読み込み失敗・不正な JSON でもリフレッシュで回復できること、
  // 保存時に親ディレクトリを所有者のみアクセス可（0o700）で作ること。
  describe('File System Operations', () => {
    /** The file (mtime 2000) is newer than the cache (1000), so the manager
     * reloads it (the test decides how the read goes), then refreshes.
     *
     * 日本語
     * ファイル（mtime 2000）がキャッシュ（1000）より新しいので、マネージャーはファイルを読み直し
     * （読み込みがどうなるかは各テストが決める）、その後リフレッシュする。 */
    const reloadThenRefresh = () => {
      const mockClient = refreshingClient(
        vi.fn().mockResolvedValue(createSuccessfulRefreshResponse()),
        {},
      );
      mockFs.stat
        .mockResolvedValueOnce({ mtimeMs: 2000 } as Stats) // For checkAndReloadIfNeeded （checkAndReloadIfNeeded で使う）
        .mockResolvedValue({ mtimeMs: 1000 } as Stats); // For later operations （以降の操作用）
      resolveFs('writeFile', 'rename', 'mkdir');

      tokenManager.clearCache();
      cacheOf(tokenManager).fileModTime = 1000;
      return tokenManager.getValidCredentials(mockClient);
    };

    it('should handle file reload failures gracefully', async () => {
      mockFs.readFile.mockRejectedValue(new Error('Read failed'));

      // Should not throw error, should refresh and get new credentials
      // 例外を投げず、リフレッシュして新しい資格情報を得るはず
      const result = await reloadThenRefresh();

      expect(result).toBeDefined();
      expect(result.access_token).toBe('fresh_access_token');
    });

    it('should handle invalid JSON in credentials file', async () => {
      mockFs.readFile.mockResolvedValue('invalid json content');

      // Should handle the JSON parse error, then refresh
      // JSON のパースエラーを処理したうえで、リフレッシュするはず
      const result = await reloadThenRefresh();

      expect(result).toBeDefined();
      expect(result.access_token).toBe('fresh_access_token');
    });

    // 【補足】保存時に ~/.qwen ディレクトリを recursive・権限 0o700（所有者のみ）で作成すること。
    // トークンを含むディレクトリなので他ユーザーから見えないようにする。
    it('should handle directory creation during save', async () => {
      const mockClient = refreshingClient(
        vi.fn().mockResolvedValue(createSuccessfulRefreshResponse()),
      );
      statAt(1000);
      resolveFs('writeFile', 'rename', 'mkdir');

      await tokenManager.getValidCredentials(mockClient);

      expect(mockFs.mkdir).toHaveBeenCalledWith(expect.any(String), {
        recursive: true,
        mode: 0o700,
      });
      expect(mockFs.writeFile).toHaveBeenCalled();
    });
  });

  // 【補足】ロックファイル管理: lockOwnerId は「このインスタンスが作ったロックファイルに書いた一意な値」。
  // 解放やプロセス終了時の掃除では、ファイルの中身がこの値と一致するとき（＝自分のロック）だけ削除する。
  // 自分のロックが古いと判断されて他プロセスに取って代わられた後に消してしまうと、相手の排他が壊れるため。
  describe('Lock File Management', () => {
    /** The cleanup handler registered for process exit. （プロセス終了（exit イベント）用に登録された掃除ハンドラー。最後に登録されたものを取り出す） */
    const processExitHandler = () => {
      const handlers = process.listeners('exit');
      return handlers[handlers.length - 1] as () => void;
    };

    it('should not clean up a lock file it does not own during process cleanup', () => {
      const cleanup = processExitHandler();

      // Should not throw when there is no lock to clean up
      // 掃除すべきロックが無いときは例外を投げない
      expect(() => cleanup()).not.toThrow();
      expect(mockReadFileSync).not.toHaveBeenCalled();
      expect(mockUnlinkSync).not.toHaveBeenCalled();
    });

    it('should clean up the lock file it owns during process cleanup', () => {
      const cleanup = processExitHandler();
      setPrivateProperty(tokenManager, 'lockOwnerId', 'owned-lock');
      mockReadFileSync.mockReturnValueOnce('owned-lock');

      cleanup();

      expect(mockUnlinkSync).toHaveBeenCalledWith(
        expect.stringContaining('oauth_creds.lock'),
      );
      expect(getPrivateProperty(tokenManager, 'lockOwnerId')).toBeNull();
    });

    it('should not delete a lock file that another process now owns', () => {
      const cleanup = processExitHandler();
      // The lock was evicted as stale and replaced by another process.
      // ロックが古いとして追い出され、別プロセスのロックに置き換わっている。
      setPrivateProperty(tokenManager, 'lockOwnerId', 'evicted-lock');
      mockReadFileSync.mockReturnValueOnce('other-owner-lock');

      cleanup();

      expect(mockUnlinkSync).not.toHaveBeenCalled();
      expect(getPrivateProperty(tokenManager, 'lockOwnerId')).toBeNull();
    });

    // 【補足】ロックファイルが既に無ければ何もせず、所有記録（lockOwnerId）だけを消す。
    it('should ignore a missing lock file during process cleanup', () => {
      const cleanup = processExitHandler();
      setPrivateProperty(tokenManager, 'lockOwnerId', 'owned-lock');
      mockReadFileSync.mockImplementationOnce(() => {
        throw enoent();
      });

      expect(() => cleanup()).not.toThrow();
      expect(mockUnlinkSync).not.toHaveBeenCalled();
      expect(getPrivateProperty(tokenManager, 'lockOwnerId')).toBeNull();
    });

    // 【補足】ロックファイルの読み取りが権限エラーなどで失敗したら、所有記録を残しておき、次の掃除で再試行できること。
    // 2 回目の呼び出しで中身が一致すれば削除される。
    it('should retry a failed cleanup while it still owns the lock', () => {
      const cleanup = processExitHandler();
      setPrivateProperty(tokenManager, 'lockOwnerId', 'owned-lock');
      mockReadFileSync.mockImplementationOnce(() => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      });

      cleanup();

      expect(mockUnlinkSync).not.toHaveBeenCalled();
      expect(getPrivateProperty(tokenManager, 'lockOwnerId')).toBe(
        'owned-lock',
      );

      mockReadFileSync.mockReturnValueOnce('owned-lock');
      cleanup();

      expect(mockUnlinkSync).toHaveBeenCalledWith(
        expect.stringContaining('oauth_creds.lock'),
      );
      expect(getPrivateProperty(tokenManager, 'lockOwnerId')).toBeNull();
    });

    // 【補足】通常のロック解放（リフレッシュ完了時）でも、ロックファイルの中身が他プロセスの値（'peer-lock'）なら削除しないこと。
    it('should not delete a lock file another process now owns when releasing', async () => {
      const mockClient = refreshingClient(
        vi.fn().mockResolvedValue(createSuccessfulRefreshResponse()),
      );
      statAt(1000);
      resolveFs('writeFile', 'mkdir', 'rename');
      mockFs.readFile.mockImplementation(async (filePath) => {
        if (String(filePath).endsWith('oauth_creds.lock')) {
          return 'peer-lock';
        }
        throw enoent();
      });

      await tokenManager.getValidCredentials(mockClient);

      expect(mockFs.unlink).not.toHaveBeenCalledWith(
        expect.stringContaining('oauth_creds.lock'),
      );
      expect(getPrivateProperty(tokenManager, 'lockOwnerId')).toBeNull();
      mockFs.readFile.mockReset();
    });

    it('should track lock ownership only while the refresh holds the lock', async () => {
      const refresh = deferredRefresh();
      const mockClient = refreshingClient(
        vi.fn().mockReturnValue(refresh.promise),
      );
      statAt(1000);
      resolveFs('writeFile', 'mkdir', 'rename');

      const pending = tokenManager.getValidCredentials(mockClient);
      await vi.waitFor(
        () => {
          expect(
            getPrivateProperty(tokenManager, 'lockOwnerId'),
          ).not.toBeNull();
        },
        { timeout: 5000 },
      );

      // The retained token must be exactly what was written to the lock file.
      // 保持している値は、ロックファイルに書き込んだ値と完全に一致していなければならない。
      // 【補足】lockOwnerId はリフレッシュでロックを持っている間だけ設定され、完了後は null に戻ること。
      expect(getPrivateProperty(tokenManager, 'lockOwnerId')).toBe(
        mockFs.writeFile.mock.calls[0][1],
      );

      refresh.resolve(createSuccessfulRefreshResponse());
      await pending;

      expect(getPrivateProperty(tokenManager, 'lockOwnerId')).toBeNull();
    });

    it('should handle stale lock cleanup', async () => {
      const refreshResponse = createSuccessfulRefreshResponse();
      const mockClient = refreshingClient(
        vi.fn().mockResolvedValue(refreshResponse),
      );

      // The first writeFile hits EEXIST (lock exists); the second succeeds
      // after the stale lock is cleaned up.
      //
      // 日本語
      // 1 回目の writeFile は EEXIST（ロックが存在）で失敗し、古いロックを片付けた後の 2 回目は成功する。
      // 【補足】ロックの mtime が 20 秒前＝古いロック（stale lock、クラッシュしたプロセスが残したもの等）とみなし、
      // rename で一時名に移してから unlink する（直接消すより、他プロセスとの競合に強い原子的な除去）。
      const lockError = new Error('File exists') as NodeJS.ErrnoException;
      lockError.code = 'EEXIST';
      mockFs.writeFile
        .mockRejectedValueOnce(lockError)
        .mockResolvedValue(undefined);

      mockFs.stat
        .mockResolvedValueOnce({ mtimeMs: Date.now() - 20000 } as Stats) // Stale lock （古いロック）
        .mockResolvedValueOnce({ mtimeMs: 1000 } as Stats); // Credentials file （資格情報ファイル）

      // rename and unlink succeed (atomic stale lock removal)
      // rename と unlink は成功する（古いロックの原子的な除去）
      resolveFs('rename', 'unlink', 'mkdir');

      const result = await tokenManager.getValidCredentials(mockClient);

      expect(result.access_token).toBe(refreshResponse.access_token);
      expect(mockFs.rename).toHaveBeenCalled(); // Stale lock moved atomically （古いロックを原子的に移動）
      expect(mockFs.unlink).toHaveBeenCalled(); // Temp file cleaned up （一時ファイルを削除）
    });
  });

  // 【補足】CredentialsClearRequiredError: qwenOAuth2.ts が「リフレッシュトークンが失効していて資格情報を消す必要がある」
  // ときに投げるエラー。受け取ったらメモリキャッシュ（資格情報・mtime）とリフレッシュ状態を消し、
  // TokenManagerError(REFRESH_FAILED) に変換して呼び出し元へ伝える（UI は再ログインを促す）。
  describe('CredentialsClearRequiredError handling', () => {
    it('should clear memory cache when CredentialsClearRequiredError is thrown during refresh', async () => {
      const { CredentialsClearRequiredError } = await import('./qwenOAuth2.js');

      const tokenManager = SharedTokenManager.getInstance();
      tokenManager.clearCache();

      // Set up some credentials in memory cache
      // メモリキャッシュに資格情報を入れておく
      const mockCredentials = staleCredentials();
      const memoryCache = cacheOf(tokenManager);
      memoryCache.credentials = mockCredentials;
      memoryCache.fileModTime = 12345;

      const mockClient = stubClient(
        mockCredentials,
        vi
          .fn()
          .mockRejectedValue(
            new CredentialsClearRequiredError(
              'Refresh token expired or invalid',
              { status: 400, response: 'Bad Request' },
            ),
          ),
      );
      statAt(12345);
      resolveFs('writeFile', 'mkdir', 'rename', 'unlink');

      // Attempt to get valid credentials should fail and clear cache
      // 有効な資格情報の取得は失敗し、キャッシュが消えるはず
      await expectRejects(mockClient, TokenManagerError, tokenManager);

      // Verify memory cache was cleared
      // メモリキャッシュが消えたことを確認する
      expect(tokenManager.getCurrentCredentials()).toBeNull();
      const refreshPromise =
        getPrivateProperty<Promise<QwenCredentials> | null>(
          tokenManager,
          'refreshPromise',
        );
      expect(cacheOf(tokenManager).fileModTime).toBe(0);
      expect(refreshPromise).toBeNull();
    });

    it('should convert CredentialsClearRequiredError to TokenManagerError', async () => {
      const { CredentialsClearRequiredError } = await import('./qwenOAuth2.js');

      const tokenManager = SharedTokenManager.getInstance();
      tokenManager.clearCache();

      const mockClient = stubClient(
        staleCredentials(),
        vi
          .fn()
          .mockRejectedValue(
            new CredentialsClearRequiredError('Test error message'),
          ),
      );
      statAt(12345);
      resolveFs('writeFile', 'mkdir', 'rename', 'unlink');

      try {
        await tokenManager.getValidCredentials(mockClient);
        expect.fail('Expected TokenManagerError to be thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(TokenManagerError);
        expect((error as TokenManagerError).type).toBe(
          TokenError.REFRESH_FAILED,
        );
        expect((error as TokenManagerError).message).toBe('Test error message');
        expect((error as TokenManagerError).originalError).toBeInstanceOf(
          CredentialsClearRequiredError,
        );
      }
    });

    // 【補足】ファイル操作に付けたタイムアウト（withTimeout）は、操作が先に終わったら clearTimeout でタイマーを解除すること。
    // 解除しないと不要なタイマーが残り、プロセスの終了が遅れたりリークしたりする。
    it('should properly clean up timeout when file operation completes before timeout', async () => {
      const tokenManager = SharedTokenManager.getInstance();
      tokenManager.clearCache();

      const mockClient = stubClient(null);

      // Mock clearTimeout to verify it's called
      // clearTimeout が呼ばれたかを確認するためスパイする
      const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');

      // Mock file stat to resolve quickly (before timeout)
      // stat がすぐに（タイムアウト前に）成功するようにモックする
      statAt(12345);

      // Call checkAndReloadIfNeeded which uses withTimeout internally
      // 内部で withTimeout を使う checkAndReloadIfNeeded（private メソッド）を直接呼ぶ
      const checkMethod = getPrivateProperty(
        tokenManager,
        'checkAndReloadIfNeeded',
      ) as (client?: IQwenOAuth2Client) => Promise<void>;
      await checkMethod.call(tokenManager, mockClient);

      // Verify that clearTimeout was called to clean up the timer
      // タイマーを片付けるために clearTimeout が呼ばれたことを確認する
      expect(clearTimeoutSpy).toHaveBeenCalled();

      clearTimeoutSpy.mockRestore();
    });
  });
});
