/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: base-token-storage.ts の抽象クラス BaseTokenStorage が提供する共通ロジック
// （資格情報の検証・トークン期限切れ判定・サーバー名のサニタイズ）を検証するテスト。
// BaseTokenStorage は MCP の OAuth トークン保存先（keychain-token-storage.ts / file-token-storage.ts /
// hybrid-token-storage.ts）の基底クラス。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BaseTokenStorage } from './base-token-storage.js';
import type { OAuthCredentials, OAuthToken } from './types.js';

// 【補足】抽象メソッドをメモリ上の Map で実装したテスト用サブクラス。
// 基底の protected メソッドを `override` で public として再公開し、テストから直接呼べるようにしている
// （TypeScript ではサブクラスで可視性を広げることができる。Java の protected → public のオーバーライドと同様）。
class TestTokenStorage extends BaseTokenStorage {
  private storage = new Map<string, OAuthCredentials>();

  async getCredentials(serverName: string): Promise<OAuthCredentials | null> {
    return this.storage.get(serverName) || null;
  }

  async setCredentials(credentials: OAuthCredentials): Promise<void> {
    this.validateCredentials(credentials);
    this.storage.set(credentials.serverName, credentials);
  }

  async deleteCredentials(serverName: string): Promise<void> {
    this.storage.delete(serverName);
  }

  async listServers(): Promise<string[]> {
    return Array.from(this.storage.keys());
  }

  async getAllCredentials(): Promise<Map<string, OAuthCredentials>> {
    return new Map(this.storage);
  }

  async clearAll(): Promise<void> {
    this.storage.clear();
  }

  override validateCredentials(credentials: OAuthCredentials): void {
    super.validateCredentials(credentials);
  }

  override isTokenExpired(credentials: OAuthCredentials): boolean {
    return super.isTokenExpired(credentials);
  }

  override sanitizeServerName(serverName: string): string {
    return super.sanitizeServerName(serverName);
  }
}

describe('BaseTokenStorage', () => {
  let storage: TestTokenStorage;

  beforeEach(() => {
    storage = new TestTokenStorage('qwen-code-mcp-oauth');
  });

  // 【補足】フェイクタイマーを使うテストがあるため、毎回実時間に戻して他テストへの影響を防ぐ。
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】保存前の必須項目チェック: サーバー名・トークン・アクセストークン・トークン種別のいずれが欠けても例外になる。
  describe('validateCredentials', () => {
    it('should validate valid credentials', () => {
      const credentials: OAuthCredentials = {
        serverName: 'test-server',
        token: {
          accessToken: 'access-token',
          tokenType: 'Bearer',
        },
        updatedAt: Date.now(),
      };

      expect(() => storage.validateCredentials(credentials)).not.toThrow();
    });

    it('should throw for missing server name', () => {
      const credentials = {
        serverName: '',
        token: {
          accessToken: 'access-token',
          tokenType: 'Bearer',
        },
        updatedAt: Date.now(),
      } as OAuthCredentials;

      expect(() => storage.validateCredentials(credentials)).toThrow(
        'Server name is required',
      );
    });

    it('should throw for missing token', () => {
      const credentials = {
        serverName: 'test-server',
        // 【補足】`as unknown as T` は型チェックを意図的に回避する二段キャスト。不正な入力（null）を再現するために使う。
        token: null as unknown as OAuthToken,
        updatedAt: Date.now(),
      } as OAuthCredentials;

      expect(() => storage.validateCredentials(credentials)).toThrow(
        'Token is required',
      );
    });

    it('should throw for missing access token', () => {
      const credentials = {
        serverName: 'test-server',
        token: {
          accessToken: '',
          tokenType: 'Bearer',
        },
        updatedAt: Date.now(),
      } as OAuthCredentials;

      expect(() => storage.validateCredentials(credentials)).toThrow(
        'Access token is required',
      );
    });

    it('should throw for missing token type', () => {
      const credentials = {
        serverName: 'test-server',
        token: {
          accessToken: 'access-token',
          tokenType: '',
        },
        updatedAt: Date.now(),
      } as OAuthCredentials;

      expect(() => storage.validateCredentials(credentials)).toThrow(
        'Token type is required',
      );
    });
  });

  // 【補足】トークンの期限切れ判定。expiresAt が無ければ無期限、あれば「現在時刻 + 5 分の余裕（buffer）」と比較する。
  // 余裕を持たせるのは、通信中に期限が切れて MCP リクエストが失敗するのを避けるため。
  describe('isTokenExpired', () => {
    it('should return false for tokens without expiry', () => {
      const credentials: OAuthCredentials = {
        serverName: 'test-server',
        token: {
          accessToken: 'access-token',
          tokenType: 'Bearer',
        },
        updatedAt: Date.now(),
      };

      expect(storage.isTokenExpired(credentials)).toBe(false);
    });

    it('should return false for valid tokens', () => {
      const credentials: OAuthCredentials = {
        serverName: 'test-server',
        token: {
          accessToken: 'access-token',
          tokenType: 'Bearer',
          expiresAt: Date.now() + 3600000,
        },
        updatedAt: Date.now(),
      };

      expect(storage.isTokenExpired(credentials)).toBe(false);
    });

    it('should return true for expired tokens', () => {
      const credentials: OAuthCredentials = {
        serverName: 'test-server',
        token: {
          accessToken: 'access-token',
          tokenType: 'Bearer',
          expiresAt: Date.now() - 3600000,
        },
        updatedAt: Date.now(),
      };

      expect(storage.isTokenExpired(credentials)).toBe(true);
    });

    // 【補足】残り 4 分のトークンは、まだ有効でも 5 分の余裕に入るので期限切れ扱いになる。
    it('should apply 5-minute buffer for expiry check', () => {
      const fourMinutesFromNow = Date.now() + 4 * 60 * 1000;
      const credentials: OAuthCredentials = {
        serverName: 'test-server',
        token: {
          accessToken: 'access-token',
          tokenType: 'Bearer',
          expiresAt: fourMinutesFromNow,
        },
        updatedAt: Date.now(),
      };

      expect(storage.isTokenExpired(credentials)).toBe(true);
    });

    // 【補足】境界値テスト: フェイクタイマーで現在時刻を固定し、ちょうど 5 分後に切れるトークンは期限切れ（以上で判定）になる。
    it('should expire tokens exactly at the 5-minute buffer boundary', () => {
      const now = new Date('2026-01-01T00:00:00.000Z');
      vi.useFakeTimers();
      vi.setSystemTime(now);

      const credentials: OAuthCredentials = {
        serverName: 'test-server',
        token: {
          accessToken: 'access-token',
          tokenType: 'Bearer',
          expiresAt: now.getTime() + 5 * 60 * 1000,
        },
        updatedAt: now.getTime(),
      };

      expect(storage.isTokenExpired(credentials)).toBe(true);
    });

    // 【補足】境界値テスト: 5 分 + 1ms 後に切れるトークンはまだ有効と判定される。
    it('should keep tokens valid just outside the 5-minute buffer boundary', () => {
      const now = new Date('2026-01-01T00:00:00.000Z');
      vi.useFakeTimers();
      vi.setSystemTime(now);

      const credentials: OAuthCredentials = {
        serverName: 'test-server',
        token: {
          accessToken: 'access-token',
          tokenType: 'Bearer',
          expiresAt: now.getTime() + 5 * 60 * 1000 + 1,
        },
        updatedAt: now.getTime(),
      };

      expect(storage.isTokenExpired(credentials)).toBe(false);
    });
  });

  // 【補足】サーバー名を保存キー（キーチェーンのアカウント名やファイル名）として安全な文字列に変換する。
  // 英数字・`.`・`_`・`-` 以外の文字は `_` に置き換えられる。
  describe('sanitizeServerName', () => {
    it('should keep valid characters', () => {
      expect(storage.sanitizeServerName('test-server.example_123')).toBe(
        'test-server.example_123',
      );
    });

    it('should replace invalid characters with underscore', () => {
      expect(storage.sanitizeServerName('test@server#example')).toBe(
        'test_server_example',
      );
    });

    it('should handle special characters', () => {
      expect(storage.sanitizeServerName('test server/example:123')).toBe(
        'test_server_example_123',
      );
    });
  });
});
