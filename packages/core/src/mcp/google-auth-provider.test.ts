/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: google-auth-provider.ts の GoogleCredentialProvider を検証するテスト。
// このクラスは MCP SDK の OAuthClientProvider を実装し、Google のアプリケーションデフォルト認証情報（ADC）から
// アクセストークンを取得して MCP サーバーへの接続に使う。packages/core/src/tools/mcp-client.ts から
// 認証方式が Google 資格情報のときに生成される。
// - 検証内容: oauth.scopes 必須チェック、接続先ホストの許可リスト（*.googleapis.com と luci.app 系のみ）、トークン取得。
import { GoogleAuth } from 'google-auth-library';
import { GoogleCredentialProvider } from './google-auth-provider.js';
import type { Mock } from 'vitest';
import { vi, describe, beforeEach, it, expect } from 'vitest';
import type { MCPServerConfig } from '../config/config.js';

// 【補足】google-auth-library を自動モック化する。GoogleAuth コンストラクタ・メソッドが vi.fn() に置き換わり、
// 実際の Google 認証（ネットワーク・ローカル資格情報）を使わずに呼び出し内容だけを検証できる。
vi.mock('google-auth-library');

describe('GoogleCredentialProvider', () => {
  const validConfig = {
    url: 'https://test.googleapis.com',
    oauth: {
      scopes: ['scope1', 'scope2'],
    },
  } as MCPServerConfig;

  // 【補足】スコープ未指定ではトークンの権限範囲が決まらないため、コンストラクタで即座にエラーにする。
  it('should throw an error if no scopes are provided', () => {
    const config = {
      url: 'https://test.googleapis.com',
    } as MCPServerConfig;
    expect(() => new GoogleCredentialProvider(config)).toThrow(
      'Scopes must be provided in the oauth config for Google Credentials provider',
    );
  });

  // 【補足】設定の oauth.scopes がそのまま GoogleAuth に渡されること。
  it('should use scopes from the config if provided', () => {
    new GoogleCredentialProvider(validConfig);
    expect(GoogleAuth).toHaveBeenCalledWith({
      scopes: ['scope1', 'scope2'],
    });
  });

  // 【補足】許可リスト外のホストへは Google の資格情報を送らない（トークン漏えい防止のセキュリティ制約）。
  it('should throw an error for a non-allowlisted host', () => {
    const config = {
      url: 'https://example.com',
      oauth: {
        scopes: ['scope1', 'scope2'],
      },
    } as MCPServerConfig;
    expect(() => new GoogleCredentialProvider(config)).toThrow(
      'Host "example.com" is not an allowed host for Google Credential provider.',
    );
  });

  // 【補足】luci.app（Chromium の CI 基盤）とそのサブドメインは許可される。例外が出なければ成功。
  it('should allow luci.app', () => {
    const config = {
      url: 'https://luci.app',
      oauth: {
        scopes: ['scope1', 'scope2'],
      },
    } as MCPServerConfig;
    new GoogleCredentialProvider(config);
  });

  it('should allow sub.luci.app', () => {
    const config = {
      url: 'https://sub.luci.app',
      oauth: {
        scopes: ['scope1', 'scope2'],
      },
    } as MCPServerConfig;
    new GoogleCredentialProvider(config);
  });

  // 【補足】googleapis.com はサブドメイン必須（正規表現 /^.+\.googleapis\.com$/）のため、素のドメインは拒否される。
  it('should not allow googleapis.com without a subdomain', () => {
    const config = {
      url: 'https://googleapis.com',
      oauth: {
        scopes: ['scope1', 'scope2'],
      },
    } as MCPServerConfig;
    expect(() => new GoogleCredentialProvider(config)).toThrow(
      'Host "googleapis.com" is not an allowed host for Google Credential provider.',
    );
  });

  // 【補足】生成済みインスタンスで tokens() の振る舞いを確認する。beforeEach でコンストラクタ呼び出しの記録を
  // clearAllMocks() で消し、各テストのモック設定が混ざらないようにしている。
  describe('with provider instance', () => {
    let provider: GoogleCredentialProvider;

    beforeEach(() => {
      provider = new GoogleCredentialProvider(validConfig);
      vi.clearAllMocks();
    });

    // 【補足】GoogleAuth.getClient() → getAccessToken() で得たトークンが OAuthTokens の access_token として返ること。
    // `as Mock` は型アサーション（Java のキャストに近いが実行時変換はない）で、モック API を使うために必要。
    it('should return credentials', async () => {
      const mockClient = {
        getAccessToken: vi.fn().mockResolvedValue({ token: 'test-token' }),
      };
      (GoogleAuth.prototype.getClient as Mock).mockResolvedValue(mockClient);

      const credentials = await provider.tokens();

      expect(credentials?.access_token).toBe('test-token');
    });

    // 【補足】トークンが取得できない（null）場合は例外ではなく undefined を返す（呼び出し側で未認証として扱う）。
    it('should return undefined if access token is not available', async () => {
      const mockClient = {
        getAccessToken: vi.fn().mockResolvedValue({ token: null }),
      };
      (GoogleAuth.prototype.getClient as Mock).mockResolvedValue(mockClient);

      const credentials = await provider.tokens();
      expect(credentials).toBeUndefined();
    });
  });
});
