/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: keychain-token-storage.ts の KeychainTokenStorage（OS のキーチェーンに
// OAuth 資格情報を保存する実装）を検証するテスト。ネイティブモジュール keytar をモックに置き換え、
// 実際の OS キーチェーンには触れない。
// - KeychainTokenStorage は hybrid-token-storage.ts から（キーチェーンが使えるときに）採用されるほか、
//   packages/core/src/extension/extension-git-credentials.ts などでも使われる。
// - 検証内容: 使用可否の判定（プローブ）とそのキャッシュ、利用不可時の例外、各 CRUD 操作、期限切れ・破損データの扱い。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// 【補足】`import type` は型情報だけを取り込み、実行時にはモジュールを読み込まない。
// 実体は beforeEach で vi.resetModules() 後に動的 import し、モジュール内部状態をテストごとに初期化している。
import type { KeychainTokenStorage } from './keychain-token-storage.js';
import type { OAuthCredentials } from './types.js';

// Hoist the mock to be available in the vi.mock factory
//
// 日本語
// vi.mock のファクトリーで参照できるよう、モックを先に初期化します。
const mockKeytar = vi.hoisted(() => ({
  getPassword: vi.fn(),
  setPassword: vi.fn(),
  deletePassword: vi.fn(),
  findCredentials: vi.fn(),
}));

const mockServiceName = 'service-name';
const mockCryptoRandomBytesString = 'random-string';
// 【補足】使用可否チェック（プローブ）で書き込むテスト用エントリ（サービス名, `__keychain_test__` + 乱数）。
// node:crypto の randomBytes をモックしているため、乱数部分は固定文字列になる。
const probe = [
  mockServiceName,
  `__keychain_test__${mockCryptoRandomBytesString}`,
] as const;

// Stubs the availability probe: write, read back `readBack`, delete.
//
// 日本語
// 使用可否の確認をスタブに差し替えます。書き込み、`readBack` の読み戻し、削除を行います。
function mockProbe(readBack = 'test') {
  mockKeytar.setPassword.mockResolvedValue(undefined);
  mockKeytar.getPassword.mockResolvedValue(readBack);
  mockKeytar.deletePassword.mockResolvedValue(true);
}

// 【補足】keytar.findCredentials() の戻り値（{ account, password } の配列）を作るヘルパー。
const accounts = (...names: string[]) =>
  names.map((account) => ({ account, password: '' }));

// Mock the dynamic import of 'keytar'
//
// 日本語
// 'keytar' の動的インポートをモックに差し替えます。
vi.mock('keytar', () => ({
  default: mockKeytar,
}));

// 【補足】プローブ用キー名を予測可能にするため、randomBytes().toString() が固定値を返すようにする。
vi.mock('node:crypto', () => ({
  randomBytes: vi.fn(() => ({
    toString: vi.fn(() => mockCryptoRandomBytesString),
  })),
}));

describe('KeychainTokenStorage', () => {
  let storage: KeychainTokenStorage;

  beforeEach(async () => {
    vi.resetAllMocks();
    // Reset the internal state of the keychain-token-storage module
    //
    // 日本語
    // keychain-token-storage モジュールの内部状態をリセットします。
    vi.resetModules();
    const { KeychainTokenStorage } = await import(
      './keychain-token-storage.js'
    );
    storage = new KeychainTokenStorage(mockServiceName);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const validCredentials = {
    serverName: 'test-server',
    token: {
      accessToken: 'access-token',
      tokenType: 'Bearer',
      expiresAt: Date.now() + 3600000,
    },
    updatedAt: Date.now(),
  } as OAuthCredentials;
  // 【補足】期限切れ（1 秒前に失効）の資格情報を作るヘルパー。`Partial<T>` は全プロパティを省略可能にした型。
  const expired = (extra: Partial<OAuthCredentials> = {}) => ({
    ...validCredentials,
    ...extra,
    token: { ...validCredentials.token, expiresAt: Date.now() - 1000 },
  });

  // 【補足】キーチェーンの使用可否判定。テスト値を書き込み → 読み戻して一致確認 → 削除、がすべて成功すれば true。
  // 書き込み失敗・読み戻し不一致は false。結果はインスタンス内にキャッシュされ、2 回目以降はプローブしない。
  describe('checkKeychainAvailability', () => {
    it('should return true if keytar is available and functional', async () => {
      mockProbe();
      const isAvailable = await storage.checkKeychainAvailability();
      expect(isAvailable).toBe(true);
      expect(mockKeytar.setPassword).toHaveBeenCalledWith(...probe, 'test');
      expect(mockKeytar.getPassword).toHaveBeenCalledWith(...probe);
      expect(mockKeytar.deletePassword).toHaveBeenCalledWith(...probe);
    });

    it('should return false if keytar fails to set password', async () => {
      mockKeytar.setPassword.mockRejectedValue(new Error('write error'));
      const isAvailable = await storage.checkKeychainAvailability();
      expect(isAvailable).toBe(false);
    });

    it('should return false if retrieved password does not match', async () => {
      mockProbe('wrong-password');
      const isAvailable = await storage.checkKeychainAvailability();
      expect(isAvailable).toBe(false);
    });

    it('should cache the availability result', async () => {
      mockProbe();
      await storage.checkKeychainAvailability();
      await storage.checkKeychainAvailability();

      expect(mockKeytar.setPassword).toHaveBeenCalledTimes(1);
    });
  });

  // 【補足】キーチェーンが使えない状態では、すべての操作が 'Keychain is not available' で失敗する
  // （呼び出し側の HybridTokenStorage がファイル保存へフォールバックする前提）。
  describe('with keychain unavailable', () => {
    beforeEach(async () => {
      // Force keychain to be unavailable
      //
      // 日本語
      // キーチェーンを意図的に利用できない状態にします。
      mockKeytar.setPassword.mockRejectedValue(new Error('keychain error'));
      await storage.checkKeychainAvailability();
    });

    it.each([
      ['getCredentials should throw', () => storage.getCredentials('server')],
      [
        'setCredentials should throw',
        () => storage.setCredentials(validCredentials),
      ],
      [
        'deleteCredentials should throw',
        () => storage.deleteCredentials('server'),
      ],
      ['listServers should throw', () => storage.listServers()],
      ['getAllCredentials should throw', () => storage.getAllCredentials()],
    ])('%s', async (_title, call: () => Promise<unknown>) => {
      await expect(call()).rejects.toThrow('Keychain is not available');
    });
  });

  // 【補足】キーチェーンが使える前提で、資格情報の取得・保存・削除・一覧・全取得・全削除を検証する。
  describe('with keychain available', () => {
    beforeEach(async () => {
      mockProbe();
      await storage.checkKeychainAvailability();
      // Reset mocks after availability check
      //
      // 日本語
      // 使用可否の確認後にモックをリセットします。
      vi.resetAllMocks();
    });

    describe('getCredentials', () => {
      it('should return null if no credentials are found', async () => {
        mockKeytar.getPassword.mockResolvedValue(null);
        const result = await storage.getCredentials('test-server');
        expect(result).toBeNull();
        expect(mockKeytar.getPassword).toHaveBeenCalledWith(
          mockServiceName,
          'test-server',
        );
      });

      it('should return credentials if found and not expired', async () => {
        mockKeytar.getPassword.mockResolvedValue(
          JSON.stringify(validCredentials),
        );
        const result = await storage.getCredentials('test-server');
        expect(result).toEqual(validCredentials);
      });

      // 【補足】期限切れの資格情報は「無い」ものとして null を返す（呼び出し側で再認証を促す）。
      it('should return null if credentials have expired', async () => {
        mockKeytar.getPassword.mockResolvedValue(JSON.stringify(expired()));
        const result = await storage.getCredentials('test-server');
        expect(result).toBeNull();
      });

      it('should throw if stored data is corrupted JSON', async () => {
        mockKeytar.getPassword.mockResolvedValue('not-json');
        await expect(storage.getCredentials('test-server')).rejects.toThrow(
          'Failed to parse stored credentials for test-server',
        );
      });
    });

    describe('setCredentials', () => {
      // 【補足】保存時に updatedAt が現在時刻で上書きされる。フェイクタイマーで Date.now() を固定して期待値と一致させる。
      it('should save credentials to keychain', async () => {
        vi.useFakeTimers();
        mockKeytar.setPassword.mockResolvedValue(undefined);
        await storage.setCredentials(validCredentials);
        expect(mockKeytar.setPassword).toHaveBeenCalledWith(
          mockServiceName,
          'test-server',
          JSON.stringify({ ...validCredentials, updatedAt: Date.now() }),
        );
      });

      it('should throw if saving to keychain fails', async () => {
        mockKeytar.setPassword.mockRejectedValue(
          new Error('keychain write error'),
        );
        await expect(storage.setCredentials(validCredentials)).rejects.toThrow(
          'keychain write error',
        );
      });
    });

    describe('deleteCredentials', () => {
      it('should delete credentials from keychain', async () => {
        mockKeytar.deletePassword.mockResolvedValue(true);
        await storage.deleteCredentials('test-server');
        expect(mockKeytar.deletePassword).toHaveBeenCalledWith(
          mockServiceName,
          'test-server',
        );
      });

      it('should throw if no credentials were found to delete', async () => {
        mockKeytar.deletePassword.mockResolvedValue(false);
        await expect(storage.deleteCredentials('test-server')).rejects.toThrow(
          'No credentials found for test-server',
        );
      });

      it('should throw if deleting from keychain fails', async () => {
        mockKeytar.deletePassword.mockRejectedValue(
          new Error('keychain delete error'),
        );
        await expect(storage.deleteCredentials('test-server')).rejects.toThrow(
          'keychain delete error',
        );
      });
    });

    describe('listServers', () => {
      it('should return a list of server names', async () => {
        mockKeytar.findCredentials.mockResolvedValue(
          accounts('server1', 'server2'),
        );
        const result = await storage.listServers();
        expect(result).toEqual(['server1', 'server2']);
      });

      // 【補足】プローブ用の `__keychain_test__` エントリが削除されずに残っていても、サーバー一覧には出さない。
      it('should not include internal test keys in the server list', async () => {
        mockKeytar.findCredentials.mockResolvedValue(
          accounts('server1', probe[1], 'server2'),
        );
        const result = await storage.listServers();
        expect(result).toEqual(['server1', 'server2']);
      });

      it('should return an empty array on error', async () => {
        mockKeytar.findCredentials.mockRejectedValue(new Error('find error'));
        const result = await storage.listServers();
        expect(result).toEqual([]);
      });
    });

    describe('getAllCredentials', () => {
      // 【補足】有効な資格情報だけを返し、期限切れ・JSON 破損・必須項目欠落のエントリは黙って除外することを確認する。
      it('should return a map of all valid credentials', async () => {
        const creds2 = { ...validCredentials, serverName: 'server2' };
        const expiredCreds = expired({ serverName: 'expired-server' });
        const structurallyInvalidCreds = { serverName: 'invalid-server' };

        mockKeytar.findCredentials.mockResolvedValue([
          {
            account: 'test-server',
            password: JSON.stringify(validCredentials),
          },
          { account: 'server2', password: JSON.stringify(creds2) },
          {
            account: 'expired-server',
            password: JSON.stringify(expiredCreds),
          },
          { account: 'bad-server', password: 'not-json' },
          {
            account: 'invalid-server',
            password: JSON.stringify(structurallyInvalidCreds),
          },
        ]);

        const result = await storage.getAllCredentials();
        expect(result.size).toBe(2);
        expect(result.get('test-server')).toEqual(validCredentials);
        expect(result.get('server2')).toEqual(creds2);
        expect(result.has('expired-server')).toBe(false);
        expect(result.has('bad-server')).toBe(false);
        expect(result.has('invalid-server')).toBe(false);
      });
    });

    describe('clearAll', () => {
      it('should delete all credentials for the service', async () => {
        mockKeytar.findCredentials.mockResolvedValue(
          accounts('server1', 'server2'),
        );
        mockKeytar.deletePassword.mockResolvedValue(true);

        await storage.clearAll();

        expect(mockKeytar.deletePassword).toHaveBeenCalledTimes(2);
        expect(mockKeytar.deletePassword).toHaveBeenCalledWith(
          mockServiceName,
          'server1',
        );
        expect(mockKeytar.deletePassword).toHaveBeenCalledWith(
          mockServiceName,
          'server2',
        );
      });

      // 【補足】一部の削除が失敗しても残りの削除を試み、最後に失敗内容をまとめた 1 つのエラーを投げる。
      it('should throw an aggregated error if deletions fail', async () => {
        mockKeytar.findCredentials.mockResolvedValue(
          accounts('server1', 'server2'),
        );
        mockKeytar.deletePassword
          .mockResolvedValueOnce(true)
          .mockRejectedValueOnce(new Error('delete failed'));

        await expect(storage.clearAll()).rejects.toThrow(
          'Failed to clear some credentials: delete failed',
        );
      });
    });
  });
});
