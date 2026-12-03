/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { BaseTokenStorage } from './base-token-storage.js';
import type { OAuthCredentials, OAuthToken } from './types.js';

// 【補足】このファイルの役割: MCP サーバーの OAuth トークン保存先の抽象基底クラス BaseTokenStorage
// （base-token-storage.ts）が提供する共通ヘルパー（入力検証・有効期限判定・サーバー名の変換）のテスト。
// 実際の保存先（キーチェーン／暗号化ファイル）は KeychainTokenStorage 等のサブクラスが担う。

// 【補足】抽象クラスは直接 new できないので、Map にメモリ保存するだけのテスト用サブクラスを作る。
// 基底クラスの protected メソッドを `override` して super を呼ぶだけの実装にしているのは、
// テストから public メソッドとして呼べるようにするため（TypeScript ではオーバーライドで可視性を広げられる）。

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

  override accountNameFor(serverName: string): string {
    return super.accountNameFor(serverName);
  }
}

describe('BaseTokenStorage', () => {
  let storage: TestTokenStorage;

  // 【補足】引数はキーチェーン上のサービス名（保存エントリのグループ名）。
  beforeEach(() => {
    storage = new TestTokenStorage('gemini-cli-mcp-oauth');
  });

  // 【補足】保存前の入力チェック。必須項目（サーバー名・トークン・アクセストークン・トークン種別）が
  // 欠けていたら、それぞれ分かりやすいメッセージで例外を投げることを確認する。
  // it.each にオブジェクト配列を渡すと、テスト名の `$desc` がそのプロパティ値に置き換わる。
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

    it.each([
      {
        desc: 'missing server name',
        credentials: {
          serverName: '',
          token: {
            accessToken: 'access-token',
            tokenType: 'Bearer',
          },
          updatedAt: Date.now(),
        },
        expectedError: 'Server name is required',
      },
      {
        desc: 'missing token',
        credentials: {
          serverName: 'test-server',
          token: null as unknown as OAuthToken,
          updatedAt: Date.now(),
        },
        expectedError: 'Token is required',
      },
      {
        desc: 'missing access token',
        credentials: {
          serverName: 'test-server',
          token: {
            accessToken: '',
            tokenType: 'Bearer',
          },
          updatedAt: Date.now(),
        },
        expectedError: 'Access token is required',
      },
      {
        desc: 'missing token type',
        credentials: {
          serverName: 'test-server',
          token: {
            accessToken: 'access-token',
            tokenType: '',
          },
          updatedAt: Date.now(),
        },
        expectedError: 'Token type is required',
      },
    ])('should throw for $desc', ({ credentials, expectedError }) => {
      expect(() =>
        storage.validateCredentials(credentials as OAuthCredentials),
      ).toThrow(expectedError);
    });
  });

  // 【補足】有効期限の判定。expiresAt が無ければ期限切れ扱いしない。期限の 5 分前から「期限切れ」とみなす
  // バッファがあるので、残り 4 分のトークンは true になる（使用中に失効するのを避け、早めに更新させるため）。
  // `...(cond && { expiresAt })` は条件が true のときだけプロパティを追加する TypeScript/JS の慣用句。
  describe('isTokenExpired', () => {
    it.each([
      ['tokens without expiry', undefined, false],
      ['valid tokens', Date.now() + 3600000, false],
      ['expired tokens', Date.now() - 3600000, true],
      [
        'tokens within 5-minute buffer (4 minutes from now)',
        Date.now() + 4 * 60 * 1000,
        true,
      ],
    ])('should return %s for %s', (_, expiresAt, expected) => {
      const credentials: OAuthCredentials = {
        serverName: 'test-server',
        token: {
          accessToken: 'access-token',
          tokenType: 'Bearer',
          ...(expiresAt !== undefined && { expiresAt }),
        },
        updatedAt: Date.now(),
      };

      expect(storage.isTokenExpired(credentials)).toBe(expected);
    });
  });

  // 【補足】旧方式のサーバー名変換。英数字・`-`・`_`・`.` 以外を `_` に置き換える。
  // 異なる名前が同じ結果になりうる（情報が欠落する）ため、現在は移行時の読み取りにのみ使われる。
  describe('sanitizeServerName', () => {
    it.each([
      [
        'valid characters',
        'test-server.example_123',
        'test-server.example_123',
      ],
      [
        'invalid characters with underscore replacement',
        'test@server#example',
        'test_server_example',
      ],
      [
        'special characters',
        'test server/example:123',
        'test_server_example_123',
      ],
    ])('should handle %s', (_, input, expected) => {
      expect(storage.sanitizeServerName(input)).toBe(expected);
    });
  });

  // 【補足】現行方式のアカウント名（キーチェーンのキー）生成。安全な名前はそのまま、それ以外は
  // `~` + base64url で可逆的に符号化する。旧方式だと中国語の名前同士が同じキーに潰れて
  // 互いのトークンを上書きしてしまう問題があったため、それが起きないことを確認する。
  describe('accountNameFor', () => {
    it('keeps safe names unchanged', () => {
      expect(storage.accountNameFor('test-server.example_123')).toBe(
        'test-server.example_123',
      );
    });

    it('encodes unsafe names reversibly and unambiguously', () => {
      const first = storage.accountNameFor('语雀个人|abc123');
      const second = storage.accountNameFor('语雀团队|abc123');

      expect(first).not.toBe(second);
      expect(first.startsWith('~')).toBe(true);
      expect(
        Buffer.from(first.slice(1), 'base64url').toString('utf8'),
      ).toBe('语雀个人|abc123');
    });

    // 【補足】`~` は安全な文字に含まれないので、符号化済みの名前を再度渡しても必ず再符号化され、
    // 「生の名前」と「符号化済みの名前」が同じキーになることはない。
    it('keeps encoded and raw spellings in disjoint ranges', () => {
      const encoded = storage.accountNameFor('语雀个人');
      expect(storage.accountNameFor(encoded)).not.toBe(encoded);
    });
  });
});
