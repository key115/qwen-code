/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { HybridTokenStorage } from './hybrid-token-storage.js';
import { KeychainTokenStorage } from './keychain-token-storage.js';
import { type OAuthCredentials, TokenStorageType } from './types.js';

// 【補足】このファイルの役割: HybridTokenStorage（hybrid-token-storage.ts）のテスト。
// HybridTokenStorage は MCP の OAuth トークンを「OS のキーチェーン、使えなければ暗号化ファイル」に保存する
// ラッパーで、すべての操作を内部の KeychainTokenStorage に委譲（delegate）する。
// ここでは KeychainTokenStorage をモックに差し替え、(1) 保存先の種類が正しく報告されること、
// (2) 各メソッドが引数・戻り値をそのまま委譲すること、を確認する。

// 【補足】vi.mock() でモジュール全体を差し替え、KeychainTokenStorage のコンストラクタをモック関数にする。
// 実際のキーチェーン（OS の資格情報ストア）にアクセスしないようにするため。

vi.mock('./keychain-token-storage.js', () => ({
  KeychainTokenStorage: vi.fn().mockImplementation(() => ({
    isAvailable: vi.fn(),
    isUsingFileFallback: vi.fn(),
    getCredentials: vi.fn(),
    setCredentials: vi.fn(),
    deleteCredentials: vi.fn(),
    listServers: vi.fn(),
    getAllCredentials: vi.fn(),
    clearAll: vi.fn(),
  })),
}));

interface MockStorage {
  isAvailable?: ReturnType<typeof vi.fn>;
  isUsingFileFallback: ReturnType<typeof vi.fn>;
  getCredentials: ReturnType<typeof vi.fn>;
  setCredentials: ReturnType<typeof vi.fn>;
  deleteCredentials: ReturnType<typeof vi.fn>;
  listServers: ReturnType<typeof vi.fn>;
  getAllCredentials: ReturnType<typeof vi.fn>;
  clearAll: ReturnType<typeof vi.fn>;
}

describe('HybridTokenStorage', () => {
  let storage: HybridTokenStorage;
  let mockKeychainStorage: MockStorage;
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };

    // Create mock instances before creating HybridTokenStorage
    // HybridTokenStorage を生成する前にモックのインスタンスを作っておく
    // 【補足】process.env もテストごとにコピーを使い、afterEach で元に戻す（環境変数の汚染防止）。
    mockKeychainStorage = {
      isAvailable: vi.fn(),
      isUsingFileFallback: vi.fn(),
      getCredentials: vi.fn(),
      setCredentials: vi.fn(),
      deleteCredentials: vi.fn(),
      listServers: vi.fn(),
      getAllCredentials: vi.fn(),
      clearAll: vi.fn(),
    };

    (
      KeychainTokenStorage as unknown as ReturnType<typeof vi.fn>
    ).mockImplementation(() => mockKeychainStorage);

    storage = new HybridTokenStorage('test-service');
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  // 【補足】キーチェーンが使えるとき（isUsingFileFallback = false）は種類が KEYCHAIN、
  // ファイルへフォールバックしているときは ENCRYPTED_FILE と報告されることを確認。
  // どちらの場合も実際の読み書きは KeychainTokenStorage 経由（内部でファイルに切り替わる）。
  describe('storage selection', () => {
    it('should use keychain normally', async () => {
      mockKeychainStorage.isUsingFileFallback.mockResolvedValue(false);
      mockKeychainStorage.getCredentials.mockResolvedValue(null);

      await storage.getCredentials('test-server');

      expect(mockKeychainStorage.getCredentials).toHaveBeenCalledWith(
        'test-server',
      );
      expect(await storage.getStorageType()).toBe(TokenStorageType.KEYCHAIN);
    });

    it('should use file storage when isUsingFileFallback is true', async () => {
      mockKeychainStorage.isUsingFileFallback.mockResolvedValue(true);
      mockKeychainStorage.getCredentials.mockResolvedValue(null);

      const forceStorage = new HybridTokenStorage('test-service-forced');
      await forceStorage.getCredentials('test-server');

      expect(mockKeychainStorage.getCredentials).toHaveBeenCalledWith(
        'test-server',
      );
      expect(await forceStorage.getStorageType()).toBe(
        TokenStorageType.ENCRYPTED_FILE,
      );
    });
  });

  // 【補足】以下の各 describe は、それぞれのメソッドが選択された保存先にそのまま委譲されることを確認する単純なテスト。
  describe('getCredentials', () => {
    it('should delegate to selected storage', async () => {
      const credentials: OAuthCredentials = {
        serverName: 'test-server',
        token: {
          accessToken: 'access-token',
          tokenType: 'Bearer',
        },
        updatedAt: Date.now(),
      };

      mockKeychainStorage.getCredentials.mockResolvedValue(credentials);

      const result = await storage.getCredentials('test-server');

      expect(result).toEqual(credentials);
      expect(mockKeychainStorage.getCredentials).toHaveBeenCalledWith(
        'test-server',
      );
    });
  });

  describe('setCredentials', () => {
    it('should delegate to selected storage', async () => {
      const credentials: OAuthCredentials = {
        serverName: 'test-server',
        token: {
          accessToken: 'access-token',
          tokenType: 'Bearer',
        },
        updatedAt: Date.now(),
      };

      mockKeychainStorage.setCredentials.mockResolvedValue(undefined);

      await storage.setCredentials(credentials);

      expect(mockKeychainStorage.setCredentials).toHaveBeenCalledWith(
        credentials,
      );
    });
  });

  describe('deleteCredentials', () => {
    it('should delegate to selected storage', async () => {
      mockKeychainStorage.deleteCredentials.mockResolvedValue(undefined);

      await storage.deleteCredentials('test-server');

      expect(mockKeychainStorage.deleteCredentials).toHaveBeenCalledWith(
        'test-server',
      );
    });
  });

  describe('listServers', () => {
    it('should delegate to selected storage', async () => {
      const servers = ['server1', 'server2'];
      mockKeychainStorage.listServers.mockResolvedValue(servers);

      const result = await storage.listServers();

      expect(result).toEqual(servers);
      expect(mockKeychainStorage.listServers).toHaveBeenCalled();
    });
  });

  describe('getAllCredentials', () => {
    it('should delegate to selected storage', async () => {
      const credentialsMap = new Map([
        [
          'server1',
          {
            serverName: 'server1',
            token: { accessToken: 'token1', tokenType: 'Bearer' },
            updatedAt: Date.now(),
          },
        ],
        [
          'server2',
          {
            serverName: 'server2',
            token: { accessToken: 'token2', tokenType: 'Bearer' },
            updatedAt: Date.now(),
          },
        ],
      ]);

      mockKeychainStorage.getAllCredentials.mockResolvedValue(credentialsMap);

      const result = await storage.getAllCredentials();

      expect(result).toEqual(credentialsMap);
      expect(mockKeychainStorage.getAllCredentials).toHaveBeenCalled();
    });
  });

  describe('clearAll', () => {
    it('should delegate to selected storage', async () => {
      mockKeychainStorage.clearAll.mockResolvedValue(undefined);

      await storage.clearAll();

      expect(mockKeychainStorage.clearAll).toHaveBeenCalled();
    });
  });
});
