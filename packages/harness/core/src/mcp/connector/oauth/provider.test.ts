/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: provider.ts の MCPOAuthProvider のテスト。
// MCPOAuthProvider は MCP サーバーへの OAuth 2.0 サインイン全体を担うクラスで、主に
//   - authenticate(): 認可コードフロー + PKCE（ブラウザを開く → ローカルのコールバックサーバーで
//     認可コードを受け取る → トークンエンドポイントで交換 → 保存）
//   - OAuth 設定の自動検出（PRM / AS メタデータ）と動的クライアント登録（Dynamic Client Registration）
//   - refreshAccessToken() / getValidToken(): リフレッシュトークンによる更新と、失効トークンの削除
//   - ホスト（埋め込みアプリ）が差し込むブラウザオープナー（setMcpOAuthBrowserOpener）との連携
// を検証する。ブラウザ起動・HTTP サーバー・crypto・トークン保存・fetch・SDK の検出関数はすべてモックし、
// ネットワークやファイルシステムに触れずに OAuth フローの分岐を確認できるようにしている。
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import '../../../test-utils/mock-undici-fetch-with-global.js';

// Mock dependencies AT THE TOP
// 依存モジュールのモックはファイル先頭で定義する。
// 【補足】vi.mock() は import より先に実行されるよう巻き上げ（hoist）られる。そのファクトリ内から
// 参照する変数は vi.hoisted() で作る必要がある（通常の const だと未初期化のまま参照してしまう）。
// openBrowserSecurely のモックで、実際にブラウザが開くのを防ぎ、呼ばれたかどうか・渡された URL を検査する。
const mockOpenBrowserSecurely = vi.hoisted(() => vi.fn());
vi.mock('../../../utils/secure-browser-launcher.js', () => ({
  openBrowserSecurely: mockOpenBrowserSecurely,
}));
// 【補足】node:crypto を自動モック化し、PKCE の code_verifier や state を予測可能な値にする（beforeEach で設定）。
vi.mock('node:crypto');
// Refresh locks belong in the user's config dir; tests must not touch it.
// リフレッシュ用ロックはユーザーの設定ディレクトリに置かれるので、テストからは触らない。
// 【補足】refreshLock.busy を true にすると「別プロセスがロックを保持中」を再現できる（'refresh lock' の describe で使用）。
const refreshLock = vi.hoisted(() => ({ busy: false }));
vi.mock('../../oauthFileLock.js', () => ({
  lockMcpOAuthCredential: async () => {
    if (refreshLock.busy) throw new Error('lock busy');
    return { release: async () => {}, assertHeld: () => {} };
  },
}));
// 【補足】トークン保存先（OS キーチェーンやファイル）をモックに差し替える。MCPOAuthTokenStorage を
// new するたびに同じ vi.fn() 群を持つオブジェクトが返るので、テスト側で new MCPOAuthTokenStorage()
// して得たメソッドに mockResolvedValue を設定すると、テスト対象側にも反映される。
vi.mock('../../oauth-token-storage.js', () => {
  const mockSaveToken = vi.fn();
  const mockSaveRefreshedToken = vi.fn();
  const mockGetCredentials = vi.fn();
  const mockIsTokenExpired = vi.fn();
  const mockdeleteCredentials = vi.fn();
  const mockDeleteInvalidToken = vi.fn();

  return {
    MCPOAuthTokenStorage: vi.fn(() => ({
      saveToken: mockSaveToken,
      saveRefreshedToken: mockSaveRefreshedToken,
      getCredentials: mockGetCredentials,
      isTokenExpired: mockIsTokenExpired,
      deleteCredentials: mockdeleteCredentials,
      deleteInvalidToken: mockDeleteInvalidToken,
      credentialKey: (serverName: string) => serverName,
    })),
  };
});
// 【補足】ユーザーへの通知（emitFeedback）やコンソールログ出力をモックし、表示メッセージを検証できるようにする。
// 同意確認（getConsentForOauth）は既定で「同意する」、ヘッドレス判定は既定で false（対話モード）。
// readline はターミナルからの入力待ちで止まらないよう、即座に空文字で応答させる。
vi.mock('../../../utils/events.js', () => ({
  coreEvents: {
    emitFeedback: vi.fn(),
    emitConsoleLog: vi.fn(),
  },
}));
vi.mock('../../../utils/authConsent.js', () => ({
  getConsentForOauth: vi.fn(() => Promise.resolve(true)),
}));
vi.mock('../../../utils/headless.js', () => ({
  isHeadlessMode: vi.fn(() => false),
}));
vi.mock('node:readline', () => ({
  default: {
    createInterface: vi.fn(() => ({
      question: vi.fn((_query, callback) => callback('')),
      close: vi.fn(),
      on: vi.fn(),
    })),
  },
  createInterface: vi.fn(() => ({
    question: vi.fn((_query, callback) => callback('')),
    close: vi.fn(),
    on: vi.fn(),
  })),
}));

// 【補足】MCP SDK の OAuth 検出関数（PRM 取得・AS メタデータ取得）だけをモックに差し替える。
// 既定値は beforeEach で「PRM なし・AS メタデータなし」に設定し、必要なテストで上書きする。
const mockSdkDiscoverPRM = vi.hoisted(() => vi.fn());
const mockSdkDiscoverAS = vi.hoisted(() => vi.fn());
vi.mock('@modelcontextprotocol/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@modelcontextprotocol/client')>();
  return {
    ...actual,
    discoverOAuthProtectedResourceMetadata: mockSdkDiscoverPRM,
    discoverAuthorizationServerMetadata: mockSdkDiscoverAS,
  };
});

import * as http from 'node:http';
import * as crypto from 'node:crypto';
import {
  MCPOAuthProvider,
  type MCPOAuthConfig,
  type McpOAuthBrowserOpener,
  type OAuthTokenResponse,
  type OAuthClientRegistrationResponse,
} from './provider.js';
import { getConsentForOauth } from '../../../utils/authConsent.js';
import type { OAuthToken } from '../../token-storage/types.js';
import { MCPOAuthTokenStorage } from '../../oauth-token-storage.js';
import {
  OAuthUtils,
  type OAuthAuthorizationServerMetadata,
  type OAuthProtectedResourceMetadata,
} from './utils.js';
import { coreEvents } from '../../../utils/events.js';
import { FatalCancellationError } from '../../../utils/errors.js';

// Mock fetch globally
// fetch をグローバルにモックする（トークン交換・クライアント登録などの HTTP 通信を偽装するため）。
const mockFetch = vi.fn();
global.fetch = mockFetch;

// Helper function to create mock fetch responses with proper headers
// 適切なヘッダーを持つ fetch 応答のモックを作るヘルパー関数。
// 【補足】ok/status/content-type/本文（text または json）を指定して Response 風オブジェクトを作る。
// text/json は文字列や値を渡せば Promise で包み、関数を渡せばそのまま使う（読み取り失敗の再現などに使う）。
const createMockResponse = (options: {
  ok: boolean;
  status?: number;
  contentType?: string;
  headers?: Record<string, string>;
  text?: string | (() => Promise<string>);
  json?: unknown | (() => Promise<unknown>);
}) => {
  const response: {
    ok: boolean;
    status?: number;
    headers: Headers;
    text?: () => Promise<string>;
    json?: () => Promise<unknown>;
  } = {
    ok: options.ok,
    headers: new Headers({
      ...(options.contentType ? { 'content-type': options.contentType } : {}),
      ...options.headers,
    }),
  };

  if (options.status !== undefined) {
    response.status = options.status;
  }

  if (options.text !== undefined) {
    response.text =
      typeof options.text === 'string'
        ? () => Promise.resolve(options.text as string)
        : (options.text as () => Promise<string>);
  }

  if (options.json !== undefined) {
    response.json =
      typeof options.json === 'function'
        ? (options.json as () => Promise<unknown>)
        : () => Promise.resolve(options.json);
  }

  return response;
};

// Define a reusable mock server with .listen, .close, .on, and .address methods
// .listen/.close/.on/.address を持つ、使い回し可能なモックサーバーを定義する。
// 【補足】authenticate() は認可コードを受け取るためにローカル HTTP サーバー（コールバックサーバー）を
// 立てる。http.createServer をモックし、各テストでリクエストハンドラーを捕まえて、
// 偽のコールバックリクエスト（/oauth/callback?code=...&state=...）を送り込むことでフローを進める。
const mockHttpServer = {
  listen: vi.fn(),
  close: vi.fn(),
  on: vi.fn(),
  address: vi.fn(() => ({ address: 'localhost', family: 'IPv4', port: 7777 })),
};
vi.mock('node:http', () => ({
  createServer: vi.fn(() => mockHttpServer),
}));

describe('MCPOAuthProvider', () => {
  // 【補足】多くのテストで共通に使う、全項目が設定済みの OAuth 設定・保存トークン・トークン応答の例。
  // mockToken は内部形式（camelCase）、mockTokenResponse はトークンエンドポイントの応答形式（snake_case）。
  const mockConfig: MCPOAuthConfig = {
    enabled: true,
    clientId: 'test-client-id',
    clientSecret: 'test-client-secret',
    authorizationUrl: 'https://auth.example.com/authorize',
    issuer: 'https://auth.example.com',
    tokenUrl: 'https://auth.example.com/token',
    scopes: ['read', 'write'],
    redirectUri: 'http://localhost:7777/oauth/callback',
    audiences: ['https://api.example.com'],
  };

  const mockToken: OAuthToken = {
    accessToken: 'access_token_123',
    refreshToken: 'refresh_token_456',
    tokenType: 'Bearer',
    scope: 'read write',
    expiresAt: Date.now() + 3600000,
  };

  const mockTokenResponse: OAuthTokenResponse = {
    access_token: 'access_token_123',
    token_type: 'Bearer',
    expires_in: 3600,
    refresh_token: 'refresh_token_456',
    scope: 'read write',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockOpenBrowserSecurely.mockClear();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    // Default SDK mocks: no PRM available, no AS metadata
    // SDK モックの既定値: PRM なし、AS メタデータなし。
    mockSdkDiscoverPRM.mockRejectedValue(new Error('No PRM'));
    mockSdkDiscoverAS.mockResolvedValue(undefined);

    // Mock crypto functions
    // crypto 関数のモック。
    // 【補足】PKCE の code_challenge（code_verifier の SHA-256 ハッシュ）を固定値 'code_challenge_mock' にする。
    vi.mocked(crypto.randomBytes).mockImplementation((size: number) => {
      if (size === 32) return Buffer.from('code_verifier_mock_32_bytes_long');
      if (size === 16) return Buffer.from('state_mock_16_by');
      return Buffer.alloc(size);
    });

    vi.mocked(crypto.createHash).mockReturnValue({
      update: vi.fn().mockReturnThis(),
      digest: vi.fn().mockReturnValue('code_challenge_mock'),
    } as unknown as crypto.Hash);

    // Mock randomBytes to return predictable values for state
    // state に予測可能な値を返すよう randomBytes をモックする。
    // 【補足】直前の randomBytes 設定を上書きしている（こちらが有効）。32 バイト = code_verifier、
    // 16 バイト = state 用。state はコールバックの正当性確認（CSRF 対策）に使われる。
    vi.mocked(crypto.randomBytes).mockImplementation((size) => {
      if (size === 32) {
        return Buffer.from('mock_code_verifier_32_bytes_long_string');
      } else if (size === 16) {
        return Buffer.from('mock_state_16_bytes');
      }
      return Buffer.alloc(size);
    });

    // Mock token storage
    // トークン保存先のモック。既定では保存は成功し、保存済み認証情報は無し（null）。
    const tokenStorage = new MCPOAuthTokenStorage();
    vi.mocked(tokenStorage.saveToken).mockResolvedValue(undefined);
    vi.mocked(tokenStorage.saveRefreshedToken).mockResolvedValue(true);
    vi.mocked(tokenStorage.getCredentials).mockResolvedValue(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】authenticate() の各経路を検証する最大の describe。
  // 典型的なテストの組み立て方:
  //   1. http.createServer のモックでハンドラーを捕まえる
  //   2. mockHttpServer.listen が呼ばれたら setTimeout で偽のコールバックリクエストを送る
  //      （state=bW9ja19zdGF0ZV8xNl9ieXRlcw は 'mock_state_16_bytes' の base64url 表現で、
  //        beforeEach の randomBytes モックが生成する state と一致する）
  //   3. mockFetch.mockResolvedValueOnce で、検出・登録・トークン交換の応答を呼ばれる順に積む
  //   4. authenticate() を呼び、返り値や fetch/保存の呼び出し内容を検証する
  describe('authenticate', () => {
    // 【補足】正常系の一連の流れ（ブラウザで認可 → コールバックで code 受領 → トークン交換 → 保存）を確認する。
    // grant_type が authorization_code であること、MCP サーバー URL を渡していないので resource
    // パラメーターが付かないこと、saveToken に clientId とトークン URL が渡ることも検証している。
    it('should perform complete OAuth flow with PKCE', async () => {
      // Mock HTTP server callback
      // HTTP サーバーへのコールバックをモックする。
      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        // Simulate OAuth callback
        // OAuth コールバック（ブラウザからのリダイレクト）を模擬する。
        setTimeout(() => {
          const mockReq = {
            url: '/oauth/callback?code=auth_code_123&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          };
          const mockRes = {
            writeHead: vi.fn(),
            end: vi.fn(),
          };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 10);
      });

      // Mock token exchange
      // トークン交換（認可コード → アクセストークン）の応答をモックする。
      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const authProvider = new MCPOAuthProvider();
      const result = await authProvider.authenticate('test-server', mockConfig);

      expect(result).toEqual({
        accessToken: 'access_token_123',
        refreshToken: 'refresh_token_456',
        tokenType: 'Bearer',
        scope: 'read write',
        issuer: 'https://auth.example.com',
        expiresAt: expect.any(Number),
      });

      const exchangeBody = new URLSearchParams(
        mockFetch.mock.calls[0][1].body as string,
      );
      expect(exchangeBody.get('grant_type')).toBe('authorization_code');
      expect(exchangeBody.has('resource')).toBe(false);

      expect(mockOpenBrowserSecurely).toHaveBeenCalledWith(
        expect.stringContaining('authorize'),
      );
      const tokenStorage = new MCPOAuthTokenStorage();
      expect(tokenStorage.saveToken).toHaveBeenCalledWith(
        'test-server',
        expect.objectContaining({ accessToken: 'access_token_123' }),
        'test-client-id',
        'https://auth.example.com/token',
        undefined,
        undefined,
      );
    });

    // 【補足】設定に authorizationUrl / tokenUrl が無い場合、MCP サーバー URL（第 3 引数）から
    // OAuth 設定を自動検出し、検出したトークンエンドポイント（discovered.auth.com/token）で交換することを確認する。
    // 最初の fetch は WWW-Authenticate ヘッダー確認用の HEAD リクエスト（ここでは 200・ヘッダー無し）。
    it('should handle OAuth discovery when no authorization URL provided', async () => {
      // Use a mutable config object
      // 変更可能な設定オブジェクトを使う（スプレッドでコピーしてから delete で項目を消す）。
      const configWithoutAuth: MCPOAuthConfig = {
        ...mockConfig,
        clientId: 'test-client-id',
        clientSecret: 'test-client-secret',
      };
      delete configWithoutAuth.authorizationUrl;
      delete configWithoutAuth.tokenUrl;

      const mockResourceMetadata = {
        resource: 'https://api.example.com/',
        authorization_servers: ['https://discovered.auth.com'],
      };

      const mockAuthServerMetadata = {
        issuer: 'https://discovered.auth.com',
        authorization_endpoint: 'https://discovered.auth.com/authorize',
        token_endpoint: 'https://discovered.auth.com/token',
        response_types_supported: ['code'],
        scopes_supported: ['read', 'write'],
      };

      // Mock HEAD request for WWW-Authenticate check (returns 200, no header)
      // WWW-Authenticate 確認用の HEAD リクエストをモックする（200 を返し、ヘッダーは無し）。
      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          status: 200,
        }),
      );

      // SDK mocks for discoverOAuthConfig fallback
      // discoverOAuthConfig のフォールバック検出用の SDK モック。
      mockSdkDiscoverPRM.mockResolvedValueOnce(mockResourceMetadata);
      mockSdkDiscoverAS.mockResolvedValueOnce(mockAuthServerMetadata);

      // Setup callback handler
      // コールバックハンドラーを用意する（createServer に渡されたハンドラーを捕まえ、listen 後に偽のコールバックを送る）。
      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        setTimeout(() => {
          const mockReq = {
            url: '/oauth/callback?code=auth_code_123&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          };
          const mockRes = {
            writeHead: vi.fn(),
            end: vi.fn(),
          };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 10);
      });

      // Mock token exchange with discovered endpoint
      // 検出したエンドポイントでのトークン交換をモックする。
      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const authProvider = new MCPOAuthProvider();
      const result = await authProvider.authenticate(
        'test-server',
        configWithoutAuth,
        'https://api.example.com',
      );

      expect(result).toBeDefined();
      expect(mockFetch).toHaveBeenCalledWith(
        'https://discovered.auth.com/token',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'Content-Type': 'application/x-www-form-urlencoded',
          }),
        }),
      );
    });

    // 【補足】clientId が無く registrationUrl がある場合、動的クライアント登録（RFC 7591）で
    // クライアント ID を取得してからフローを進めることを確認する。登録は JSON の POST で行われる。
    it('should perform dynamic client registration when no client ID is provided but registration URL is provided', async () => {
      const configWithoutClient: MCPOAuthConfig = {
        ...mockConfig,
        registrationUrl: 'https://auth.example.com/register',
      };
      delete configWithoutClient.clientId;

      const mockRegistrationResponse: OAuthClientRegistrationResponse = {
        client_id: 'dynamic_client_id',
        client_secret: 'dynamic_client_secret',
        redirect_uris: ['http://localhost:7777/oauth/callback'],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      };

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockRegistrationResponse),
          json: mockRegistrationResponse,
        }),
      );

      // Setup callback handler
      // コールバックハンドラーを用意する（createServer に渡されたハンドラーを捕まえ、listen 後に偽のコールバックを送る）。
      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        setTimeout(() => {
          const mockReq = {
            url: '/oauth/callback?code=auth_code_123&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          };
          const mockRes = {
            writeHead: vi.fn(),
            end: vi.fn(),
          };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 10);
      });

      // Mock token exchange
      // トークン交換（認可コード → アクセストークン）の応答をモックする。
      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const authProvider = new MCPOAuthProvider();
      const result = await authProvider.authenticate(
        'test-server',
        configWithoutClient,
      );

      expect(result).toBeDefined();
      expect(mockFetch).toHaveBeenCalledWith(
        'https://auth.example.com/register',
        expect.objectContaining({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    });

    // 【補足】clientId も registrationUrl も無い場合、issuer から AS メタデータを検出して
    // registration_endpoint を見つけ、そこで動的登録することを確認する。
    it('should perform OAuth discovery and dynamic client registration when no client ID or registration URL provided', async () => {
      const configWithoutClient: MCPOAuthConfig = { ...mockConfig };
      delete configWithoutClient.clientId;

      const mockRegistrationResponse: OAuthClientRegistrationResponse = {
        client_id: 'dynamic_client_id',
        client_secret: 'dynamic_client_secret',
        redirect_uris: ['http://localhost:7777/oauth/callback'],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      };

      const mockAuthServerMetadata: OAuthAuthorizationServerMetadata = {
        issuer: 'https://auth.example.com',
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
        registration_endpoint: 'https://auth.example.com/register',
      };

      // SDK mock for AS metadata discovery (used by discoverAuthServerMetadataForRegistration)
      // AS メタデータ検出用の SDK モック（discoverAuthServerMetadataForRegistration で使われる）。
      mockSdkDiscoverAS.mockResolvedValueOnce({
        ...mockAuthServerMetadata,
        response_types_supported: ['code'],
      });

      mockFetch
        .mockResolvedValueOnce(
          createMockResponse({
            ok: true,
            contentType: 'application/json',
            text: JSON.stringify(mockRegistrationResponse),
            json: mockRegistrationResponse,
          }),
        );

      // Setup callback handler
      // コールバックハンドラーを用意する（createServer に渡されたハンドラーを捕まえ、listen 後に偽のコールバックを送る）。
      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        setTimeout(() => {
          const mockReq = {
            url: '/oauth/callback?code=auth_code_123&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          };
          const mockRes = {
            writeHead: vi.fn(),
            end: vi.fn(),
          };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 10);
      });

      // Mock token exchange
      // トークン交換（認可コード → アクセストークン）の応答をモックする。
      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const authProvider = new MCPOAuthProvider();
      const result = await authProvider.authenticate(
        'test-server',
        configWithoutClient,
      );

      expect(result).toBeDefined();
      expect(mockFetch).toHaveBeenCalledWith(
        'https://auth.example.com/register',
        expect.objectContaining({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    });

    // 【補足】clientId・authorizationUrl・registrationUrl が全て無い場合でも、検出を 1 回行って
    // その結果から認可 URL と登録エンドポイントの両方を得て、動的登録まで完了することを確認する。
    // fetch の積み順: 1. HEAD（WWW-Authenticate 確認） 2. クライアント登録 3. トークン交換
    it('should perform OAuth discovery once and dynamic client registration when no client ID, authorization URL or registration URL provided', async () => {
      const configWithoutClientAndAuthorizationUrl: MCPOAuthConfig = {
        ...mockConfig,
      };
      delete configWithoutClientAndAuthorizationUrl.clientId;
      delete configWithoutClientAndAuthorizationUrl.authorizationUrl;

      const mockResourceMetadata: OAuthProtectedResourceMetadata = {
        resource: 'https://api.example.com/',
        authorization_servers: ['https://auth.example.com'],
      };

      const mockAuthServerMetadata: OAuthAuthorizationServerMetadata = {
        issuer: 'https://auth.example.com',
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
        registration_endpoint: 'https://auth.example.com/register',
      };

      const mockRegistrationResponse: OAuthClientRegistrationResponse = {
        client_id: 'dynamic_client_id',
        client_secret: 'dynamic_client_secret',
        redirect_uris: ['http://localhost:7777/oauth/callback'],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      };

      mockFetch
        .mockResolvedValueOnce(
          createMockResponse({
            ok: true,
            status: 200,
          }),
        )
        .mockResolvedValueOnce(
          createMockResponse({
            ok: true,
            contentType: 'application/json',
            text: JSON.stringify(mockRegistrationResponse),
            json: mockRegistrationResponse,
          }),
        );

      // SDK mocks for discovery
      // 検出処理用の SDK モック（PRM と AS メタデータ）。
      mockSdkDiscoverPRM.mockResolvedValueOnce(mockResourceMetadata);
      mockSdkDiscoverAS.mockResolvedValue({
        ...mockAuthServerMetadata,
        response_types_supported: ['code'],
      });

      // Setup callback handler
      // コールバックハンドラーを用意する（createServer に渡されたハンドラーを捕まえ、listen 後に偽のコールバックを送る）。
      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        setTimeout(() => {
          const mockReq = {
            url: '/oauth/callback?code=auth_code_123&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          };
          const mockRes = {
            writeHead: vi.fn(),
            end: vi.fn(),
          };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 10);
      });

      // Mock token exchange
      // トークン交換（認可コード → アクセストークン）の応答をモックする。
      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const authProvider = new MCPOAuthProvider();
      const result = await authProvider.authenticate(
        'test-server',
        configWithoutClientAndAuthorizationUrl,
        'https://api.example.com',
      );

      expect(result).toBeDefined();
      expect(mockFetch).toHaveBeenCalledWith(
        'https://auth.example.com/register',
        expect.objectContaining({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    });

    // 【補足】clientId も issuer も無いと、登録エンドポイントを探す手がかりが無いため、
    // 明確なエラーで失敗することを確認する。
    it('should throw error when issuer is missing and dynamic registration is needed', async () => {
      const configWithoutIssuer: MCPOAuthConfig = {
        enabled: mockConfig.enabled,
        authorizationUrl: mockConfig.authorizationUrl,
        tokenUrl: mockConfig.tokenUrl,
        scopes: mockConfig.scopes,
        redirectUri: mockConfig.redirectUri,
        audiences: mockConfig.audiences,
      };

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
      });

      const authProvider = new MCPOAuthProvider();

      await expect(
        authProvider.authenticate('test-server', configWithoutIssuer),
      ).rejects.toThrow('Cannot perform dynamic registration without issuer');
    });

    // 【補足】ユーザーが認可画面で拒否した場合など、コールバックに error=access_denied が来たら
    // そのエラー内容で authenticate() が失敗することを確認する。
    it('should handle OAuth callback errors', async () => {
      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        setTimeout(() => {
          const mockReq = {
            url: '/oauth/callback?error=access_denied&error_description=User%20denied%20access',
          };
          const mockRes = {
            writeHead: vi.fn(),
            end: vi.fn(),
          };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 10);
      });

      const authProvider = new MCPOAuthProvider();
      await expect(
        authProvider.authenticate('test-server', mockConfig),
      ).rejects.toThrow('OAuth error: access_denied');
    });

    // 【補足】コールバックの state が送ったものと異なる場合は CSRF 攻撃の可能性として拒否する。
    // 攻撃者が用意した認可コードを受け入れて、攻撃者のアカウントに紐づいてしまうのを防ぐための検証。
    it('should handle state mismatch in callback', async () => {
      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        setTimeout(() => {
          const mockReq = {
            url: '/oauth/callback?code=auth_code_123&state=wrong_state',
          };
          const mockRes = {
            writeHead: vi.fn(),
            end: vi.fn(),
          };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 10);
      });

      const authProvider = new MCPOAuthProvider();
      await expect(
        authProvider.authenticate('test-server', mockConfig),
      ).rejects.toThrow('State mismatch - possible CSRF attack');
    });

    // 【補足】トークン交換が 400 で失敗した場合、フォーム形式（x-www-form-urlencoded）のエラー本文から
    // error と error_description を取り出してメッセージに含めることを確認する。
    it('should handle token exchange failure', async () => {
      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        setTimeout(() => {
          const mockReq = {
            url: '/oauth/callback?code=auth_code_123&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          };
          const mockRes = {
            writeHead: vi.fn(),
            end: vi.fn(),
          };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 10);
      });

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: false,
          status: 400,
          contentType: 'application/x-www-form-urlencoded',
          text: 'error=invalid_grant&error_description=Invalid grant',
        }),
      );

      const authProvider = new MCPOAuthProvider();
      await expect(
        authProvider.authenticate('test-server', mockConfig),
      ).rejects.toThrow('Token exchange failed: invalid_grant - Invalid grant');
    });

    // 【補足】認可 URL 等が無く、MCP サーバーからの OAuth 設定検出も失敗（404）した場合のエラーを確認する。
    it('should handle OAuth discovery failure', async () => {
      const configWithoutAuth: MCPOAuthConfig = { ...mockConfig };
      delete configWithoutAuth.authorizationUrl;
      delete configWithoutAuth.tokenUrl;

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: false,
          status: 404,
        }),
      );

      const authProvider = new MCPOAuthProvider();
      await expect(
        authProvider.authenticate(
          'test-server',
          configWithoutAuth,
          'https://api.example.com',
        ),
      ).rejects.toThrow(
        'Failed to discover OAuth configuration from MCP server',
      );
    });

    // 【補足】動的登録のために AS メタデータを取りに行ったが失敗した場合、クライアント登録用の
    // メタデータが取れなかった旨のエラーで失敗することを確認する。
    it('should handle authorization server metadata discovery failure', async () => {
      const configWithoutClient: MCPOAuthConfig = { ...mockConfig };
      delete configWithoutClient.clientId;

      mockFetch.mockResolvedValue(
        createMockResponse({
          ok: false,
          status: 404,
        }),
      );

      // Prevent callback server from hanging the test
      // コールバックサーバーのせいでテストが止まらないようにする（listen のコールバックだけ呼んで何も送らない）。
      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
      });

      const authProvider = new MCPOAuthProvider();
      await expect(
        authProvider.authenticate('test-server', configWithoutClient),
      ).rejects.toThrow(
        'Failed to fetch authorization server metadata for client registration',
      );
    });

    // 【補足】コールバック以外のパス（/invalid-path）へのリクエストが来てもサーバーが固まらないことを確認する。
    // Promise.race で 1 秒のタイマーと競わせ、テスト自体がハングしないようにしている。
    it('should handle invalid callback request', async () => {
      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        setTimeout(() => {
          const mockReq = {
            url: '/invalid-path',
          };
          const mockRes = {
            writeHead: vi.fn(),
            end: vi.fn(),
          };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 0);
      });

      const authProvider = new MCPOAuthProvider();
      // The test will timeout if the server does not handle the invalid request correctly.
      // We are testing that the server does not hang.
      // サーバーが不正なリクエストを正しく処理しないと、このテストはタイムアウトする。
      // ここではサーバーがハングしないことを検証している。
      await Promise.race([
        authProvider.authenticate('test-server', mockConfig),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
    });

    // 【補足】トークン交換が 500 で HTML 本文を返した場合（JSON でもフォーム形式でもない）、
    // ステータスコードと本文をそのままエラーメッセージに含めることを確認する。
    it('should handle token exchange failure with non-json response', async () => {
      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        setTimeout(() => {
          const mockReq = {
            url: '/oauth/callback?code=auth_code_123&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          };
          const mockRes = {
            writeHead: vi.fn(),
            end: vi.fn(),
          };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 10);
      });

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: false,
          status: 500,
          contentType: 'text/html',
          text: 'Internal Server Error',
        }),
      );

      const authProvider = new MCPOAuthProvider();
      await expect(
        authProvider.authenticate('test-server', mockConfig),
      ).rejects.toThrow('Token exchange failed: 500 - Internal Server Error');
    });

    // 【補足】成功応答の Content-Type が text/plain でも、本文をフォーム形式として解釈して
    // access_token を取り出せることを確認する（仕様に厳密でないサーバーへの互換性）。
    it('should handle token exchange with unexpected content type', async () => {
      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        setTimeout(() => {
          const mockReq = {
            url: '/oauth/callback?code=auth_code_123&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          };
          const mockRes = {
            writeHead: vi.fn(),
            end: vi.fn(),
          };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 10);
      });

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'text/plain',
          text: 'access_token=plain_text_token',
        }),
      );

      const authProvider = new MCPOAuthProvider();
      const result = await authProvider.authenticate('test-server', mockConfig);
      expect(result.accessToken).toBe('plain_text_token');
    });

    // 【補足】トークン更新（refreshAccessToken）でも、HTML のエラー応答を同様に扱うことを確認する。
    it('should handle refresh token failure with non-json response', async () => {
      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: false,
          status: 500,
          contentType: 'text/html',
          text: 'Internal Server Error',
        }),
      );

      const authProvider = new MCPOAuthProvider();
      await expect(
        authProvider.refreshAccessToken(
          mockConfig,
          'invalid_refresh_token',
          'https://auth.example.com/token',
        ),
      ).rejects.toThrow('Token refresh failed: 500 - Internal Server Error');
    });

    // 【補足】トークン更新でも text/plain のフォーム形式本文を解釈できることを確認する。
    it('should handle refresh token with unexpected content type', async () => {
      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'text/plain',
          text: 'access_token=plain_text_token',
        }),
      );

      const authProvider = new MCPOAuthProvider();
      const result = await authProvider.refreshAccessToken(
        mockConfig,
        'refresh_token',
        'https://auth.example.com/token',
      );
      expect(result.access_token).toBe('plain_text_token');
    });

    // 【補足】ブラウザ起動に失敗しても（SSH 接続先などブラウザが無い環境）、ユーザーが URL を手動で
    // 開けば完了できるよう、フローを中断せず続行することを確認する。
    it('should continue authentication when browser fails to open', async () => {
      mockOpenBrowserSecurely.mockRejectedValue(new Error('Browser not found'));

      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        setTimeout(() => {
          const mockReq = {
            url: '/oauth/callback?code=auth_code_123&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          };
          const mockRes = {
            writeHead: vi.fn(),
            end: vi.fn(),
          };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 10);
      });

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const authProvider = new MCPOAuthProvider();
      const result = await authProvider.authenticate('test-server', mockConfig);
      expect(result).toBeDefined();
    });

    // 【補足】保存済みトークンが期限切れで、リフレッシュトークンも無い場合は更新できないので null を返す。
    // （呼び出し側は null を見て再サインインが必要と判断する）
    it('should return null when token is expired and no refresh token is available', async () => {
      const expiredCredentials = {
        serverName: 'test-server',
        token: {
          ...mockToken,
          refreshToken: undefined,
          expiresAt: Date.now() - 3600000,
        },
        clientId: 'test-client-id',
        tokenUrl: 'https://auth.example.com/token',
        updatedAt: Date.now(),
      };

      const tokenStorage = new MCPOAuthTokenStorage();
      vi.mocked(tokenStorage.getCredentials).mockResolvedValue(
        expiredCredentials,
      );
      vi.mocked(tokenStorage.isTokenExpired).mockReturnValue(true);

      const authProvider = new MCPOAuthProvider();
      const result = await authProvider.getValidToken(
        'test-server',
        mockConfig,
      );

      expect(result).toBeNull();
    });

    // 【補足】ユーザーが認可を完了しないまま 5 分経つと 'OAuth callback timeout' で失敗することを確認する。
    // 実際に 5 分待たないよう setTimeout を差し替え、5 分のタイマーだけ即座にコールバックを実行させる。
    // 最後に元の setTimeout に戻して他のテストへの影響を防ぐ。
    it('should handle callback timeout', async () => {
      vi.mocked(http.createServer).mockImplementation(
        () => mockHttpServer as unknown as http.Server,
      );

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        // Don't trigger callback - simulate timeout
        // コールバックを発生させない（タイムアウトを模擬する）。
      });

      // Mock setTimeout to trigger timeout immediately
      // タイムアウトが即座に発火するよう setTimeout をモックする。
      const originalSetTimeout = global.setTimeout;
      global.setTimeout = vi.fn((callback, delay) => {
        if (delay === 5 * 60 * 1000) {
          // 5 minute timeout
          // 5 分のタイムアウト
          callback();
        }
        return originalSetTimeout(callback, 0);
      }) as unknown as typeof setTimeout;

      const authProvider = new MCPOAuthProvider();
      await expect(
        authProvider.authenticate('test-server', mockConfig),
      ).rejects.toThrow('OAuth callback timeout');

      global.setTimeout = originalSetTimeout;
    });

    // 【補足】redirectUri にポート番号（12345）が指定されていれば、コールバックサーバーをそのポートで
    // listen することを確認する。OAuth クライアント登録時の redirect_uri と一致させる必要があるため。
    it('should use port from redirectUri if provided', async () => {
      const configWithPort: MCPOAuthConfig = {
        ...mockConfig,
        redirectUri: 'http://localhost:12345/oauth/callback',
      };

      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        setTimeout(() => {
          const mockReq = {
            url: '/oauth/callback?code=auth_code_123&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          };
          const mockRes = {
            writeHead: vi.fn(),
            end: vi.fn(),
          };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 10);
      });
      mockHttpServer.address.mockReturnValue({
        port: 12345,
        address: '127.0.0.1',
        family: 'IPv4',
      });

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const authProvider = new MCPOAuthProvider();
      await authProvider.authenticate('test-server', configWithPort);

      expect(mockHttpServer.listen).toHaveBeenCalledWith(
        12345,
        expect.any(Function),
      );
    });

    // 【補足】ポートが数値でない不正な redirectUri の場合は無視し、ポート 0（OS が空きポートを割り当て）にする。
    it('should ignore invalid ports in redirectUri', async () => {
      const configWithInvalidPort: MCPOAuthConfig = {
        ...mockConfig,
        redirectUri: 'http://localhost:invalid/oauth/callback',
      };

      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        setTimeout(() => {
          const mockReq = {
            url: '/oauth/callback?code=auth_code_123&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          };
          const mockRes = {
            writeHead: vi.fn(),
            end: vi.fn(),
          };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 10);
      });

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const authProvider = new MCPOAuthProvider();
      await authProvider.authenticate('test-server', configWithInvalidPort);

      // Should be called with 0 (OS assigned) because the port was invalid
      // ポートが不正なので 0（OS 割り当て）で呼ばれるはず。
      expect(mockHttpServer.listen).toHaveBeenCalledWith(
        0,
        expect.any(Function),
      );
    });

    // 【補足】redirectUri にポートが無いとき、http の既定ポート 80 を使わないことを確認する。
    // 1024 未満は特権ポートで、一般ユーザー権限では listen できず失敗するため。
    it('should not default to privileged ports when redirectUri has no port', async () => {
      const configNoPort: MCPOAuthConfig = {
        ...mockConfig,
        redirectUri: 'http://localhost/oauth/callback',
      };

      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        setTimeout(() => {
          const mockReq = {
            url: '/oauth/callback?code=auth_code_123&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          };
          const mockRes = {
            writeHead: vi.fn(),
            end: vi.fn(),
          };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 10);
      });

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const authProvider = new MCPOAuthProvider();
      await authProvider.authenticate('test-server', configNoPort);

      // Should be called with 0 (OS assigned), not 80
      // 80 ではなく 0（OS 割り当て）で呼ばれるはず。
      expect(mockHttpServer.listen).toHaveBeenCalledWith(
        0,
        expect.any(Function),
      );
    });
    // 【補足】同意確認のメッセージにサーバー名が含まれることを確認する。ユーザーがどのサーバーへの
    // サインインを許可しようとしているのか分かるようにするため。
    it('should include server name in the authentication message', async () => {
      // Mock HTTP server callback
      // HTTP サーバーへのコールバックをモックする。
      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        // Simulate OAuth callback
        // OAuth コールバック（ブラウザからのリダイレクト）を模擬する。
        setTimeout(() => {
          const mockReq = {
            url: '/oauth/callback?code=auth_code_123&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          };
          const mockRes = {
            writeHead: vi.fn(),
            end: vi.fn(),
          };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 10);
      });

      // Mock token exchange
      // トークン交換（認可コード → アクセストークン）の応答をモックする。
      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const authProvider = new MCPOAuthProvider();

      await authProvider.authenticate(
        'production-server',
        mockConfig,
        undefined,
      );

      expect(getConsentForOauth).toHaveBeenCalledWith(
        expect.stringContaining('production-server'),
      );
    });

    // 【補足】ユーザーが同意した場合、既定のブラウザ起動関数 openBrowserSecurely で認可 URL を開くことを確認する。
    it('should call openBrowserSecurely when consent is granted', async () => {
      vi.mocked(getConsentForOauth).mockResolvedValue(true);

      vi.mocked(http.createServer).mockImplementation((handler) => {
        setTimeout(() => {
          const req = {
            url: '/oauth/callback?code=code&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          } as http.IncomingMessage;
          const res = {
            writeHead: vi.fn(),
            end: vi.fn(),
          } as unknown as http.ServerResponse;
          (handler as http.RequestListener)(req, res);
        }, 0);
        return mockHttpServer as unknown as http.Server;
      });
      mockHttpServer.listen.mockImplementation((_port, callback) =>
        callback?.(),
      );
      mockFetch.mockResolvedValue(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const authProvider = new MCPOAuthProvider();
      await authProvider.authenticate('test-server', mockConfig);

      expect(mockOpenBrowserSecurely).toHaveBeenCalled();
    });

    // 【補足】ここから下はホスト連携のテスト。setMcpOAuthBrowserOpener() でホスト（IDE 拡張などの埋め込み先）が
    // 独自のブラウザオープナーを登録すると、既定のブラウザ起動の代わりにそれが使われる。
    // オープナーはグローバルに登録されるため、各テストは finally で null に戻して後続テストへ漏らさない。
    // このテストでは、オープナーに認可 URL とサーバー名を含むメタデータが渡り、既定のブラウザ起動は呼ばれないことを確認する。
    it('uses setMcpOAuthBrowserOpener when registered', async () => {
      vi.mocked(getConsentForOauth).mockResolvedValue(true);

      vi.mocked(http.createServer).mockImplementation((handler) => {
        setTimeout(() => {
          const req = {
            url: '/oauth/callback?code=code&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          } as http.IncomingMessage;
          const res = {
            writeHead: vi.fn(),
            end: vi.fn(),
          } as unknown as http.ServerResponse;
          (handler as http.RequestListener)(req, res);
        }, 0);
        return mockHttpServer as unknown as http.Server;
      });
      mockHttpServer.listen.mockImplementation((_port, callback) =>
        callback?.(),
      );
      mockFetch.mockResolvedValue(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const opener = vi.fn().mockResolvedValue(undefined);
      const { setMcpOAuthBrowserOpener } = await import('./provider.js');
      setMcpOAuthBrowserOpener(opener);

      try {
        const authProvider = new MCPOAuthProvider();
        await authProvider.authenticate('test-server', mockConfig);

        // Custom opener gets the auth URL and server-scoped metadata.
        // 独自オープナーは認可 URL と、サーバー単位のメタデータを受け取る。
        expect(opener).toHaveBeenCalledTimes(1);
        const [url, meta] = opener.mock.calls[0];
        expect(typeof url).toBe('string');
        expect(url).toMatch(/^https?:\/\//);
        expect(meta).toMatchObject({ serverName: 'test-server' });

        // Default browser launcher must NOT be called when the opener
        // succeeds — the host is driving the user-agent step.
        // オープナーが成功したら既定のブラウザ起動は呼んではならない。ユーザーエージェント（ブラウザ）の
        // 段階はホストが担当しているため。
        expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
      } finally {
        setMcpOAuthBrowserOpener(null);
      }
    });

    // 【補足】オープナーが { code, state } を直接返した場合（例: ユーザーが認可コードを貼り付けた）、
    // コールバックサーバーの到着を待たずに、そのコードでトークン交換することを確認する。
    it('short-circuits callback server when opener returns { code, state }', async () => {
      vi.mocked(getConsentForOauth).mockResolvedValue(true);

      // The http.createServer mock simulates an incoming callback; here we
      // want to prove it is NOT what advances the flow. Arrange the mock so
      // the fake request only fires if something awaits — and still expect
      // the authenticate() call to complete via the opener-returned code.
      // http.createServer のモックはコールバック到着を模擬するが、ここではそれがフローを進めて
      // いないことを示したい。偽リクエストは何かが待っている場合にだけ（50ms 後に）発火するようにし、
      // それでも authenticate() がオープナーの返したコードで完了することを期待する。
      let callbackHandlerInvoked = false;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        setTimeout(() => {
          callbackHandlerInvoked = true;
          const req = {
            url: '/oauth/callback?code=SHOULD_NOT_BE_USED&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          } as http.IncomingMessage;
          const res = {
            writeHead: vi.fn(),
            end: vi.fn(),
          } as unknown as http.ServerResponse;
          (handler as http.RequestListener)(req, res);
        }, 50);
        return mockHttpServer as unknown as http.Server;
      });
      mockHttpServer.listen.mockImplementation((_port, callback) =>
        callback?.(),
      );
      mockFetch.mockResolvedValue(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const opener = vi.fn().mockResolvedValue({
        code: 'pasted-code-xyz',
        state: 'bW9ja19zdGF0ZV8xNl9ieXRlcw',
      });
      const { setMcpOAuthBrowserOpener } = await import('./provider.js');
      setMcpOAuthBrowserOpener(opener);

      try {
        const authProvider = new MCPOAuthProvider();
        await authProvider.authenticate('test-server', mockConfig);

        expect(opener).toHaveBeenCalledTimes(1);
        expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();

        // Token exchange ran with the opener-provided code, NOT the one
        // the mock callback server would have produced.
        // トークン交換はオープナーが渡したコードで実行されており、モックのコールバックサーバーが
        // 生成したであろうコードではない。
        const fetchBody = mockFetch.mock.calls[0][1]?.body as string;
        expect(fetchBody).toContain('code=pasted-code-xyz');
        expect(fetchBody).not.toContain('SHOULD_NOT_BE_USED');

        // The server mock never got a chance to complete the flow, because
        // we closed it before its setTimeout fired — still fine if it did.
        // サーバーのモックがフローを完了させる機会は無かった（setTimeout の発火前に閉じたため）。
        // 仮に発火していても問題はない。
        // 【補足】`void callbackHandlerInvoked;` は「未使用変数」の lint エラーを避けるための参照。
        void callbackHandlerInvoked;
      } finally {
        setMcpOAuthBrowserOpener(null);
      }
    });

    // 【補足】オープナーがコールバック URL 全体（{ callbackUrl }）を返した場合、そこから code と state を
    // 取り出してトークン交換することを確認する。
    it('parses { callbackUrl } from opener and runs token exchange', async () => {
      vi.mocked(getConsentForOauth).mockResolvedValue(true);

      vi.mocked(http.createServer).mockImplementation(
        () => mockHttpServer as unknown as http.Server,
      );
      mockHttpServer.listen.mockImplementation((_port, callback) =>
        callback?.(),
      );
      mockFetch.mockResolvedValue(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const opener = vi.fn().mockResolvedValue({
        callbackUrl:
          'http://localhost:12345/oauth/callback?code=url-code&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
      });
      const { setMcpOAuthBrowserOpener } = await import('./provider.js');
      setMcpOAuthBrowserOpener(opener);

      try {
        const authProvider = new MCPOAuthProvider();
        await authProvider.authenticate('test-server', mockConfig);

        const fetchBody = mockFetch.mock.calls[0][1]?.body as string;
        expect(fetchBody).toContain('code=url-code');
      } finally {
        setMcpOAuthBrowserOpener(null);
      }
    });

    // 【補足】オープナー経由のコールバック URL でも state の照合を行い、不一致なら拒否する（CSRF 対策）。
    it('rejects opener callbackUrl with mismatched state', async () => {
      vi.mocked(getConsentForOauth).mockResolvedValue(true);

      vi.mocked(http.createServer).mockImplementation(
        () => mockHttpServer as unknown as http.Server,
      );
      mockHttpServer.listen.mockImplementation((_port, callback) =>
        callback?.(),
      );

      const opener = vi.fn().mockResolvedValue({
        callbackUrl:
          'http://localhost:12345/oauth/callback?code=c&state=WRONG_STATE',
      });
      const { setMcpOAuthBrowserOpener } = await import('./provider.js');
      setMcpOAuthBrowserOpener(opener);

      try {
        const authProvider = new MCPOAuthProvider();
        await expect(
          authProvider.authenticate('test-server', mockConfig),
        ).rejects.toThrow(/state mismatch/i);
        // Token exchange never happens on a state mismatch.
        // state が一致しない場合、トークン交換は決して行われない。
        expect(mockFetch).not.toHaveBeenCalled();
      } finally {
        setMcpOAuthBrowserOpener(null);
      }
    });

    // 【補足】ホスト管理のフロー（hostDeliversCallback）で、オープナーがトークンを直接返す経路でも、
    //   - flowId がオープナーのメタデータに渡ること
    //   - 保存直前のガード関数 beforeTokenCommit（saveToken の第 7 引数）が呼ばれ、
    //     ガードが例外（'revoked' = フローが取り消された）を投げたら authenticate() も失敗すること
    // を確認する。取り消されたサインインのトークンが保存されてしまうのを防ぐための仕組み。
    it('passes the flow id and commit guard through a direct-token authorization', async () => {
      const { setMcpOAuthBrowserOpener } = await import('./provider.js');
      const storage = new MCPOAuthTokenStorage();
      vi.mocked(storage.getCredentials).mockResolvedValue(null);
      const guard = vi.fn(() => {
        throw new Error('revoked');
      });
      vi.mocked(storage.saveToken).mockImplementation(async (...args) => {
        args[6]?.();
      });
      const opener = vi.fn<McpOAuthBrowserOpener>(async () => ({
        token: { accessToken: 'late', tokenType: 'Bearer' },
      }));
      setMcpOAuthBrowserOpener(opener);
      try {
        await expect(
          new MCPOAuthProvider(storage).authenticate(
            'test-server',
            mockConfig,
            undefined,
            {
              hostDeliversCallback: true,
              skipConsent: true,
              flowId: 'flow-management',
              beforeTokenCommit: guard,
            },
          ),
        ).rejects.toThrow('revoked');
        expect(opener.mock.calls[0]?.[1]).toMatchObject({
          flowId: 'flow-management',
        });
        expect(guard).toHaveBeenCalledOnce();
      } finally {
        setMcpOAuthBrowserOpener(null);
      }
    });

    // 【補足】flowId 付き（ホスト管理）のフローなのにオープナーが登録されていない場合は、
    // ローカルのブラウザを勝手に開かず 'No host' 系のエラーで失敗することを確認する。
    it('does not open a browser when a tagged flow has no opener', async () => {
      const { setMcpOAuthBrowserOpener } = await import('./provider.js');
      setMcpOAuthBrowserOpener(null);
      await expect(
        new MCPOAuthProvider().authenticate(
          'test-server',
          mockConfig,
          undefined,
          {
            hostDeliversCallback: true,
            skipConsent: true,
            flowId: 'expired-flow',
          },
        ),
      ).rejects.toThrow('No host');
      expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
    });

    // 【補足】オープナーがトークンそのもの（{ token }）を返した場合、トークン交換を省略して
    // そのまま返し、保存もすることを確認する（ホストが自前で OAuth を完了させるケース）。
    it('saves token directly and skips exchange when opener returns { token }', async () => {
      vi.mocked(getConsentForOauth).mockResolvedValue(true);

      vi.mocked(http.createServer).mockImplementation(
        () => mockHttpServer as unknown as http.Server,
      );
      mockHttpServer.listen.mockImplementation((_port, callback) =>
        callback?.(),
      );

      const opener = vi.fn().mockResolvedValue({
        token: {
          accessToken: 'opener-provided-token',
          refreshToken: 'opener-refresh',
          tokenType: 'Bearer',
          expiresAt: 1900000000,
        },
      });
      const { setMcpOAuthBrowserOpener } = await import('./provider.js');
      setMcpOAuthBrowserOpener(opener);

      try {
        const tokenStorage = new MCPOAuthTokenStorage();
        const authProvider = new MCPOAuthProvider(tokenStorage);
        const returnedToken = await authProvider.authenticate(
          'test-server',
          mockConfig,
        );

        // Opener-provided token came back verbatim.
        // オープナーが渡したトークンがそのまま返ってきた。
        expect(returnedToken.accessToken).toBe('opener-provided-token');

        // No token exchange happened — we skipped that entire path.
        // トークン交換は行われていない（その経路全体を飛ばした）。
        expect(mockFetch).not.toHaveBeenCalled();

        // Token went to storage for future getValidToken() reads.
        // 以後の getValidToken() で読めるよう、トークンは保存先に書き込まれた。
        expect(tokenStorage.saveToken).toHaveBeenCalledWith(
          'test-server',
          expect.objectContaining({ accessToken: 'opener-provided-token' }),
          expect.any(String),
          expect.any(String),
          undefined,
          undefined,
        );
      } finally {
        setMcpOAuthBrowserOpener(null);
      }
    });

    // 【補足】認可時に使った resource（MCP サーバー URL、末尾スラッシュ付きの表記も含めてそのまま）を
    // saveToken の第 5・第 6 引数として保存することを確認する。後の更新（refresh）で同じ resource を
    // 送らないと、認可サーバーによっては別リソース扱いで拒否されるため。
    it('saves the resource the authorization used, so refresh reuses it', async () => {
      vi.mocked(getConsentForOauth).mockResolvedValue(true);

      vi.mocked(http.createServer).mockImplementation(
        () => mockHttpServer as unknown as http.Server,
      );
      mockHttpServer.listen.mockImplementation((_port, callback) =>
        callback?.(),
      );

      const opener = vi.fn().mockResolvedValue({
        token: { accessToken: 'opener-token', tokenType: 'Bearer' },
      });
      const { setMcpOAuthBrowserOpener } = await import('./provider.js');
      setMcpOAuthBrowserOpener(opener);

      try {
        const tokenStorage = new MCPOAuthTokenStorage();
        await new MCPOAuthProvider(tokenStorage).authenticate(
          'test-server',
          mockConfig,
          'https://api.example.com/mcp/',
        );

        // Refresh must reuse the resource spelling sent during authorization.
        // 更新時には、認可時に送ったのと同じ表記の resource を再利用しなければならない。
        expect(tokenStorage.saveToken).toHaveBeenCalledWith(
          'test-server',
          expect.objectContaining({ accessToken: 'opener-token' }),
          'test-client-id',
          'https://auth.example.com/token',
          'https://api.example.com/mcp/',
          'https://api.example.com/mcp/',
        );
      } finally {
        setMcpOAuthBrowserOpener(null);
      }
    });

    // 【補足】ホストのオープナーが例外を投げた場合（通常のフロー、hostDeliversCallback なし）は、
    // 既定のブラウザ起動にフォールバックしてサインインを続けられることを確認する。
    it('falls back to openBrowserSecurely when custom opener throws', async () => {
      vi.mocked(getConsentForOauth).mockResolvedValue(true);

      vi.mocked(http.createServer).mockImplementation((handler) => {
        setTimeout(() => {
          const req = {
            url: '/oauth/callback?code=code&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          } as http.IncomingMessage;
          const res = {
            writeHead: vi.fn(),
            end: vi.fn(),
          } as unknown as http.ServerResponse;
          (handler as http.RequestListener)(req, res);
        }, 0);
        return mockHttpServer as unknown as http.Server;
      });
      mockHttpServer.listen.mockImplementation((_port, callback) =>
        callback?.(),
      );
      mockFetch.mockResolvedValue(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const opener = vi
        .fn()
        .mockRejectedValue(new Error('host declined browser open'));
      const { setMcpOAuthBrowserOpener } = await import('./provider.js');
      setMcpOAuthBrowserOpener(opener);

      try {
        const authProvider = new MCPOAuthProvider();
        await authProvider.authenticate('test-server', mockConfig);

        expect(opener).toHaveBeenCalledTimes(1);
        // Fallback kicks in when the host opener fails.
        // ホストのオープナーが失敗したらフォールバックが働く。
        expect(mockOpenBrowserSecurely).toHaveBeenCalled();
      } finally {
        setMcpOAuthBrowserOpener(null);
      }
    });

    // 【補足】ユーザーが同意を拒否したら FatalCancellationError（ユーザー操作による中断）で終了し、
    // ブラウザも開かないことを確認する。
    it('should throw FatalCancellationError when consent is denied', async () => {
      vi.mocked(getConsentForOauth).mockResolvedValue(false);
      mockHttpServer.listen.mockImplementation((_port, callback) =>
        callback?.(),
      );

      // Use fake timers to avoid hanging from the 5-minute timeout in startCallbackServer
      // startCallbackServer の 5 分タイムアウトでテストが止まらないよう、偽タイマー（fake timers）を使う。
      vi.useFakeTimers();

      const authProvider = new MCPOAuthProvider();
      await expect(
        authProvider.authenticate('test-server', mockConfig),
      ).rejects.toThrow(FatalCancellationError);

      expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
      vi.useRealTimers();
    });
  });

  // 【補足】トークン更新時のプロセス間ロック（lockMcpOAuthCredential）まわりの挙動を検証する群。
  // 複数の Qwen Code プロセスが同時に同じリフレッシュトークンを使うと、片方が無効化される
  // （リフレッシュトークンのローテーション）ため、更新はロックを取ってから行う。
  describe('refresh lock', () => {
    // 【補足】更新自体は成功したが保存に失敗した場合でも、更新後のトークン（'refreshed'）は返し、
    // 保存済みの認証情報は削除しないことを確認する。保存失敗を理由にサインイン状態を消すと、
    // ユーザーが不要な再サインインを強いられるため。
    it('keeps the stored credentials when a refreshed token cannot be saved', async () => {
      const tokenStorage = new MCPOAuthTokenStorage();
      vi.mocked(tokenStorage.getCredentials).mockResolvedValue({
        serverName: 'test-server',
        token: { ...mockToken, expiresAt: Date.now() - 1000 },
        clientId: 'test-client-id',
        tokenUrl: 'https://auth.example.com/token',
        updatedAt: Date.now(),
      });
      vi.mocked(tokenStorage.isTokenExpired).mockReturnValue(true);
      vi.mocked(tokenStorage.saveRefreshedToken).mockRejectedValueOnce(
        new Error('lock busy'),
      );
      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify({ ...mockTokenResponse, access_token: 'refreshed' }),
          json: { ...mockTokenResponse, access_token: 'refreshed' },
        }),
      );

      await expect(
        new MCPOAuthProvider().getValidToken('test-server', mockConfig),
      ).resolves.toBe('refreshed');
      expect(tokenStorage.deleteCredentials).not.toHaveBeenCalled();
    });

    // 【補足】別プロセスがロックを保持中（refreshLock.busy = true）なら、更新リクエストを送らず（fetch 無し）
    // null を返し、保存済みトークンも消さないことを確認する。相手プロセスの更新結果を後で読めばよいため。
    it('leaves the stored token alone when another process holds the refresh lock', async () => {
      const tokenStorage = new MCPOAuthTokenStorage();
      vi.mocked(tokenStorage.getCredentials).mockResolvedValue({
        serverName: 'test-server',
        token: { ...mockToken, expiresAt: Date.now() - 1000 },
        clientId: 'test-client-id',
        tokenUrl: 'https://auth.example.com/token',
        updatedAt: Date.now(),
      });
      vi.mocked(tokenStorage.isTokenExpired).mockReturnValue(true);
      refreshLock.busy = true;
      try {
        await expect(
          new MCPOAuthProvider().getValidToken('test-server', mockConfig),
        ).resolves.toBeNull();
      } finally {
        refreshLock.busy = false;
      }

      expect(tokenStorage.deleteCredentials).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });
  // 【補足】コールバックサーバー（ローカル HTTP サーバー）の後始末を検証する群。
  // どの経路で終わっても close() がちょうど 1 回呼ばれることを確認する。閉じ忘れるとポートが
  // 開いたまま残り、プロセス終了の妨げや次回サインインでのポート衝突につながる。
  // beforeEach では「同意する」「listen 即完了」「トークン交換成功」を既定にしている。
  describe('callback server lifetime', () => {
    const state = 'bW9ja19zdGF0ZV8xNl9ieXRlcw';

    beforeEach(() => {
      vi.mocked(getConsentForOauth).mockResolvedValue(true);
      vi.mocked(http.createServer).mockImplementation(
        () => mockHttpServer as unknown as http.Server,
      );
      mockHttpServer.listen.mockImplementation((_port, callback) =>
        callback?.(),
      );
      mockFetch.mockResolvedValue(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );
    });

    // 【補足】ホストのオープナーを一時的に登録して run() を実行し、終了後に必ず登録を解除するヘルパー。
    // ジェネリクス <T> は run() の戻り値の型をそのまま返すためのもの（Java のジェネリックメソッドと同様）。
    async function withOpener<T>(
      opener: McpOAuthBrowserOpener,
      run: () => Promise<T>,
    ): Promise<T> {
      const { setMcpOAuthBrowserOpener } = await import('./provider.js');
      setMcpOAuthBrowserOpener(opener);
      try {
        return await run();
      } finally {
        setMcpOAuthBrowserOpener(null);
      }
    }

    // 【補足】オープナーが error=access_denied のコールバック URL を返して失敗した場合もサーバーを閉じる。
    it('closes the server when the opener returns an OAuth error', async () => {
      const opener = vi.fn().mockResolvedValue({
        callbackUrl: `http://localhost:7777/oauth/callback?error=access_denied&state=${state}`,
      });

      await withOpener(opener, () =>
        expect(
          new MCPOAuthProvider().authenticate('test-server', mockConfig),
        ).rejects.toThrow(/access_denied/),
      );

      expect(mockHttpServer.close).toHaveBeenCalledTimes(1);
    });

    // 【補足】ユーザーが同意を拒否して中断した場合もサーバーを閉じる。
    it('closes the server when consent is refused', async () => {
      vi.mocked(getConsentForOauth).mockResolvedValue(false);

      await expect(
        new MCPOAuthProvider().authenticate('test-server', mockConfig),
      ).rejects.toThrow(FatalCancellationError);

      expect(mockHttpServer.close).toHaveBeenCalledTimes(1);
    });

    // 【補足】clientId と issuer が無く動的登録を開始できずに失敗した場合もサーバーを閉じる。
    // 分割代入 `{ clientId: _clientId, issuer: _issuer, ...noClient }` で 2 項目を除いた設定を作っている。
    it('closes the server when dynamic registration cannot start', async () => {
      const { clientId: _clientId, issuer: _issuer, ...noClient } = mockConfig;

      await expect(
        new MCPOAuthProvider().authenticate('test-server', noClient),
      ).rejects.toThrow(/dynamic registration/);

      expect(mockHttpServer.close).toHaveBeenCalledTimes(1);
    });

    // 【補足】オープナーがトークンを直接返して成功した場合も、使わなかったサーバーを閉じる。
    it('closes the server when the opener returns a token', async () => {
      const opener = vi.fn().mockResolvedValue({
        token: { accessToken: 'from-opener', tokenType: 'Bearer' },
      });

      await withOpener(opener, () =>
        new MCPOAuthProvider().authenticate('test-server', mockConfig),
      );

      expect(mockHttpServer.close).toHaveBeenCalledTimes(1);
    });

    // 【補足】hostDeliversCallback: true（ホストがコールバックを受け取って届ける方式）では、ローカルの
    // コールバックサーバーを一切立てず（createServer が呼ばれない）、オープナーが返したコードで完了する。
    // トークン交換の redirect_uri は設定の redirectUri（ホストが待ち受ける URI）であることも確認する。
    it('hostDeliversCallback: completes through the opener without a server', async () => {
      const opener = vi.fn().mockResolvedValue({
        callbackUrl: `http://localhost:7777/oauth/callback?code=host-code&state=${state}`,
      });

      const token = await withOpener(opener, () =>
        new MCPOAuthProvider().authenticate(
          'test-server',
          mockConfig,
          undefined,
          { skipConsent: true, hostDeliversCallback: true },
        ),
      );

      expect(token.accessToken).toBe(mockTokenResponse.access_token);
      expect(http.createServer).not.toHaveBeenCalled();
      // The redirect URI the host listens on is the one sent to the server.
      // サーバーに送られる redirect URI は、ホストが待ち受けている URI である。
      const body = mockFetch.mock.calls[0][1]?.body as string;
      expect(body).toContain('code=host-code');
      expect(body).toContain(
        `redirect_uri=${encodeURIComponent(mockConfig.redirectUri!)}`,
      );
    });

    // 【補足】hostDeliversCallback ではホスト以外にコールバックを受け取る手段が無いため、オープナーが
    // 失敗したら既定ブラウザへフォールバックせず、そのまま失敗する（通常フローとの違い）。
    it('hostDeliversCallback: fails instead of opening a browser when the opener throws', async () => {
      const opener = vi.fn().mockRejectedValue(new Error('no flow waiting'));

      await withOpener(opener, () =>
        expect(
          new MCPOAuthProvider().authenticate(
            'test-server',
            mockConfig,
            undefined,
            { skipConsent: true, hostDeliversCallback: true },
          ),
        ).rejects.toThrow('no flow waiting'),
      );

      expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
      expect(http.createServer).not.toHaveBeenCalled();
    });

    // 【補足】hostDeliversCallback ではホストの待ち受け URI が必要なので、redirectUri が無ければ
    // サーバーを立てる前にエラーにする。
    it('hostDeliversCallback: requires a redirect URI', async () => {
      const { redirectUri: _redirectUri, ...noRedirect } = mockConfig;

      await expect(
        new MCPOAuthProvider().authenticate('test-server', noRedirect, undefined, {
          hostDeliversCallback: true,
        }),
      ).rejects.toThrow(/requires config.redirectUri/);

      expect(http.createServer).not.toHaveBeenCalled();
    });
  });

  // 【補足】refreshAccessToken()（リフレッシュトークンを使ってトークンエンドポイントへ更新要求を送る低レベル処理）のテスト群。
  describe('refreshAccessToken', () => {
    // 【補足】正常系。grant_type=refresh_token のリクエストが送られ、応答がそのまま返ることを確認する。
    it('should refresh token successfully', async () => {
      const refreshResponse = {
        access_token: 'new_access_token',
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: 'new_refresh_token',
      };

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(refreshResponse),
          json: refreshResponse,
        }),
      );

      const authProvider = new MCPOAuthProvider();
      const result = await authProvider.refreshAccessToken(
        mockConfig,
        'old_refresh_token',
        'https://auth.example.com/token',
      );

      expect(result).toEqual(refreshResponse);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://auth.example.com/token',
        expect.objectContaining({
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json, application/x-www-form-urlencoded',
          },
          body: expect.stringContaining('grant_type=refresh_token'),
        }),
      );
    });

    // 【補足】設定に clientSecret があれば、更新リクエストの本文に client_secret を含める（機密クライアント向け）。
    it('should include client secret in refresh request when available', async () => {
      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const authProvider = new MCPOAuthProvider();
      await authProvider.refreshAccessToken(
        mockConfig,
        'refresh_token',
        'https://auth.example.com/token',
      );

      const fetchCall = mockFetch.mock.calls[0];
      expect(fetchCall[1].body).toContain('client_secret=test-client-secret');
    });

    // 【補足】更新が失敗したら、エラー内容を含む例外を投げることを確認する。
    it('should handle refresh token failure', async () => {
      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: false,
          status: 400,
          contentType: 'application/x-www-form-urlencoded',
          text: 'error=invalid_request&error_description=Invalid refresh token',
        }),
      );

      const authProvider = new MCPOAuthProvider();
      await expect(
        authProvider.refreshAccessToken(
          mockConfig,
          'invalid_refresh_token',
          'https://auth.example.com/token',
        ),
      ).rejects.toThrow(
        'Token refresh failed: invalid_request - Invalid refresh token',
      );
    });
  });

  // 【補足】getValidToken()（保存済みトークンを読み、期限切れなら更新して有効なアクセストークンを返す）のテスト群。
  // 特に、更新失敗時にトークンを「削除すべきか・残すべきか」の判断が重要:
  //   - 削除する: 認可サーバーが明確に拒否した（400 invalid_grant、401 invalid_client）
  //   - 残す: 一時的な障害の可能性がある（5xx、429、その他の 400 など）
  // 一時的な障害で消してしまうと、サーバー復旧後もユーザーが再サインインを強いられるため。
  describe('getValidToken', () => {
    // 【補足】期限内のトークンは更新せずにそのまま返す。
    it('should return valid token when not expired', async () => {
      const validCredentials = {
        serverName: 'test-server',
        token: mockToken,
        clientId: 'test-client-id',
        tokenUrl: 'https://auth.example.com/token',
        updatedAt: Date.now(),
      };

      const tokenStorage = new MCPOAuthTokenStorage();
      vi.mocked(tokenStorage.getCredentials).mockResolvedValue(
        validCredentials,
      );
      vi.mocked(tokenStorage.isTokenExpired).mockReturnValue(false);

      const authProvider = new MCPOAuthProvider();
      const result = await authProvider.getValidToken(
        'test-server',
        mockConfig,
      );

      expect(result).toBe('access_token_123');
    });

    // 【補足】期限切れなら更新して新しいアクセストークンを返し、更新結果を保存することを確認する。
    it('should refresh expired token and return new token', async () => {
      const expiredCredentials = {
        serverName: 'test-server',
        token: { ...mockToken, expiresAt: Date.now() - 3600000 },
        clientId: 'test-client-id',
        tokenUrl: 'https://auth.example.com/token',
        updatedAt: Date.now(),
      };

      const tokenStorage = new MCPOAuthTokenStorage();
      vi.mocked(tokenStorage.getCredentials).mockResolvedValue(
        expiredCredentials,
      );
      vi.mocked(tokenStorage.isTokenExpired).mockReturnValue(true);

      const refreshResponse = {
        access_token: 'new_access_token',
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: 'new_refresh_token',
      };

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(refreshResponse),
          json: refreshResponse,
        }),
      );

      const authProvider = new MCPOAuthProvider();
      const result = await authProvider.getValidToken(
        'test-server',
        mockConfig,
      );

      expect(result).toBe('new_access_token');
      const refreshBody = new URLSearchParams(
        mockFetch.mock.calls[0][1].body as string,
      );
      expect(refreshBody.get('grant_type')).toBe('refresh_token');
      expect(refreshBody.has('resource')).toBe(false);
      expect(tokenStorage.saveRefreshedToken).toHaveBeenCalledWith(
        'test-server',
        expiredCredentials.token,
        expect.objectContaining({ accessToken: 'new_access_token' }),
        'test-client-id',
        'https://auth.example.com/token',
        undefined,
      );
    });

    // 【補足】保存済み認証情報が無ければ null（未サインイン）。
    it('should return null when no credentials exist', async () => {
      const tokenStorage = new MCPOAuthTokenStorage();
      vi.mocked(tokenStorage.getCredentials).mockResolvedValue(null);

      const authProvider = new MCPOAuthProvider();
      const result = await authProvider.getValidToken(
        'test-server',
        mockConfig,
      );

      expect(result).toBeNull();
    });

    // 【補足】更新が 400 invalid_grant（リフレッシュトークンが無効・失効）で拒否されたら、そのトークンを
    // deleteInvalidToken で削除し、ユーザーにエラー通知（emitFeedback）を出して null を返す。
    it('removes the token when the server rejects it as invalid', async () => {
      const expiredCredentials = {
        serverName: 'test-server',
        token: { ...mockToken, expiresAt: Date.now() - 3600000 },
        clientId: 'test-client-id',
        tokenUrl: 'https://auth.example.com/token',
        updatedAt: Date.now(),
      };

      const tokenStorage = new MCPOAuthTokenStorage();
      vi.mocked(tokenStorage.getCredentials).mockResolvedValue(
        expiredCredentials,
      );
      vi.mocked(tokenStorage.isTokenExpired).mockReturnValue(true);
      vi.mocked(tokenStorage.deleteInvalidToken).mockResolvedValue(true);

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: false,
          status: 400,
          contentType: 'application/json',
          // RFC 6749 §5.2 error bodies are JSON.
          // RFC 6749 §5.2 のエラー応答本文は JSON 形式。
          text: JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid refresh token' }),
        }),
      );

      const authProvider = new MCPOAuthProvider();
      const result = await authProvider.getValidToken(
        'test-server',
        mockConfig,
      );

      expect(result).toBeNull();
      expect(tokenStorage.deleteInvalidToken).toHaveBeenCalledWith(
        'test-server',
        expiredCredentials.token,
      );
      expect(coreEvents.emitFeedback).toHaveBeenCalledWith(
        'error',
        expect.stringContaining('Failed to refresh auth token'),
        expect.any(Error),
      );
    });

    // 【補足】401 invalid_client（クライアント自体が拒否された）の場合も、そのトークンは使えないので削除する。
    it('removes the token when the client is rejected with a 401', async () => {
      const expiredCredentials = {
        serverName: 'test-server',
        token: { ...mockToken, expiresAt: Date.now() - 3600000 },
        clientId: 'test-client-id',
        tokenUrl: 'https://auth.example.com/token',
        updatedAt: Date.now(),
      };

      const tokenStorage = new MCPOAuthTokenStorage();
      vi.mocked(tokenStorage.getCredentials).mockResolvedValue(
        expiredCredentials,
      );
      vi.mocked(tokenStorage.isTokenExpired).mockReturnValue(true);
      vi.mocked(tokenStorage.deleteInvalidToken).mockResolvedValue(true);

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: false,
          status: 401,
          contentType: 'application/json',
          // RFC 6749 §5.2 error bodies are JSON.
          // RFC 6749 §5.2 のエラー応答本文は JSON 形式。
          text: JSON.stringify({ error: 'invalid_client' }),
        }),
      );

      const authProvider = new MCPOAuthProvider();
      const result = await authProvider.getValidToken(
        'test-server',
        mockConfig,
      );

      expect(result).toBeNull();
      expect(tokenStorage.deleteInvalidToken).toHaveBeenCalledWith(
        'test-server',
        expiredCredentials.token,
      );
      expect(coreEvents.emitFeedback).toHaveBeenCalledWith(
        'error',
        expect.stringContaining('Failed to refresh auth token'),
        expect.any(Error),
      );
    });

    // 【補足】503 などのサーバーエラーは一時的な障害とみなし、トークンを削除しない。
    it('keeps the token when the refresh fails for another reason: server error', async () => {
      const expiredCredentials = {
        serverName: 'test-server',
        token: { ...mockToken, expiresAt: Date.now() - 3600000 },
        clientId: 'test-client-id',
        tokenUrl: 'https://auth.example.com/token',
        updatedAt: Date.now(),
      };

      const tokenStorage = new MCPOAuthTokenStorage();
      vi.mocked(tokenStorage.getCredentials).mockResolvedValue(
        expiredCredentials,
      );
      vi.mocked(tokenStorage.isTokenExpired).mockReturnValue(true);
      vi.mocked(tokenStorage.deleteInvalidToken).mockResolvedValue(true);

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: false,
          status: 503,
          contentType: 'text/plain',
          text: 'Service Unavailable',
        }),
      );

      const authProvider = new MCPOAuthProvider();
      const result = await authProvider.getValidToken(
        'test-server',
        mockConfig,
      );

      expect(result).toBeNull();
      expect(tokenStorage.deleteInvalidToken).not.toHaveBeenCalled();
      expect(tokenStorage.deleteCredentials).not.toHaveBeenCalled();
      expect(coreEvents.emitFeedback).toHaveBeenCalledWith(
        'error',
        expect.stringContaining('Failed to refresh auth token'),
        expect.any(Error),
      );
    });

    // 【補足】本文に invalid_grant があっても、ステータスが 5xx ならサーバー側の異常とみなして削除しない。
    // エラーコードだけで判断せず、ステータスコードとの組み合わせで判定していることを確認する。
    it('keeps the token when the refresh fails for another reason: a 5xx carrying invalid_grant', async () => {
      const expiredCredentials = {
        serverName: 'test-server',
        token: { ...mockToken, expiresAt: Date.now() - 3600000 },
        clientId: 'test-client-id',
        tokenUrl: 'https://auth.example.com/token',
        updatedAt: Date.now(),
      };

      const tokenStorage = new MCPOAuthTokenStorage();
      vi.mocked(tokenStorage.getCredentials).mockResolvedValue(
        expiredCredentials,
      );
      vi.mocked(tokenStorage.isTokenExpired).mockReturnValue(true);
      vi.mocked(tokenStorage.deleteInvalidToken).mockResolvedValue(true);

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: false,
          status: 503,
          contentType: 'application/json',
          text: JSON.stringify({ error: 'invalid_grant' }),
        }),
      );

      const authProvider = new MCPOAuthProvider();
      const result = await authProvider.getValidToken(
        'test-server',
        mockConfig,
      );

      expect(result).toBeNull();
      expect(tokenStorage.deleteInvalidToken).not.toHaveBeenCalled();
      expect(tokenStorage.deleteCredentials).not.toHaveBeenCalled();
      expect(coreEvents.emitFeedback).toHaveBeenCalledWith(
        'error',
        expect.stringContaining('Failed to refresh auth token'),
        expect.any(Error),
      );
    });

    // 【補足】429（レート制限）は時間をおけば回復するので、invalid_grant が付いていても削除しない。
    it('keeps the token when the refresh fails for another reason: a 429 carrying invalid_grant', async () => {
      const expiredCredentials = {
        serverName: 'test-server',
        token: { ...mockToken, expiresAt: Date.now() - 3600000 },
        clientId: 'test-client-id',
        tokenUrl: 'https://auth.example.com/token',
        updatedAt: Date.now(),
      };

      const tokenStorage = new MCPOAuthTokenStorage();
      vi.mocked(tokenStorage.getCredentials).mockResolvedValue(
        expiredCredentials,
      );
      vi.mocked(tokenStorage.isTokenExpired).mockReturnValue(true);
      vi.mocked(tokenStorage.deleteInvalidToken).mockResolvedValue(true);

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: false,
          status: 429,
          contentType: 'application/json',
          text: JSON.stringify({ error: 'invalid_grant' }),
        }),
      );

      const authProvider = new MCPOAuthProvider();
      const result = await authProvider.getValidToken(
        'test-server',
        mockConfig,
      );

      expect(result).toBeNull();
      expect(tokenStorage.deleteInvalidToken).not.toHaveBeenCalled();
      expect(tokenStorage.deleteCredentials).not.toHaveBeenCalled();
      expect(coreEvents.emitFeedback).toHaveBeenCalledWith(
        'error',
        expect.stringContaining('Failed to refresh auth token'),
        expect.any(Error),
      );
    });

    // 【補足】400 でも invalid_request（リクエスト形式の誤り）はトークンの無効を意味しないので削除しない。
    it('keeps the token when the refresh fails for another reason: malformed request', async () => {
      const expiredCredentials = {
        serverName: 'test-server',
        token: { ...mockToken, expiresAt: Date.now() - 3600000 },
        clientId: 'test-client-id',
        tokenUrl: 'https://auth.example.com/token',
        updatedAt: Date.now(),
      };

      const tokenStorage = new MCPOAuthTokenStorage();
      vi.mocked(tokenStorage.getCredentials).mockResolvedValue(
        expiredCredentials,
      );
      vi.mocked(tokenStorage.isTokenExpired).mockReturnValue(true);
      vi.mocked(tokenStorage.deleteInvalidToken).mockResolvedValue(true);

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: false,
          status: 400,
          contentType: 'application/x-www-form-urlencoded',
          text: 'error=invalid_request',
        }),
      );

      const authProvider = new MCPOAuthProvider();
      const result = await authProvider.getValidToken(
        'test-server',
        mockConfig,
      );

      expect(result).toBeNull();
      expect(tokenStorage.deleteInvalidToken).not.toHaveBeenCalled();
      expect(tokenStorage.deleteCredentials).not.toHaveBeenCalled();
      expect(coreEvents.emitFeedback).toHaveBeenCalledWith(
        'error',
        expect.stringContaining('Failed to refresh auth token'),
        expect.any(Error),
      );
    });

    // 【補足】期限切れでリフレッシュトークンも無ければ、更新できないので null を返す。
    it('should return null for token without refresh capability', async () => {
      const tokenWithoutRefresh = {
        serverName: 'test-server',
        token: {
          ...mockToken,
          refreshToken: undefined,
          expiresAt: Date.now() - 3600000,
        },
        clientId: 'test-client-id',
        tokenUrl: 'https://auth.example.com/token',
        updatedAt: Date.now(),
      };

      const tokenStorage = new MCPOAuthTokenStorage();
      vi.mocked(tokenStorage.getCredentials).mockResolvedValue(
        tokenWithoutRefresh,
      );
      vi.mocked(tokenStorage.isTokenExpired).mockReturnValue(true);

      const authProvider = new MCPOAuthProvider();
      const result = await authProvider.getValidToken(
        'test-server',
        mockConfig,
      );

      expect(result).toBeNull();
    });
  });

  describe('PKCE parameter generation', () => {
    it('should generate valid PKCE parameters', async () => {
      // Test is implicit in the authenticate flow tests, but we can verify
      // the crypto mocks are called correctly
      // この検証は authenticate フローのテストに暗黙的に含まれているが、ここでは crypto のモックが
      // 正しく呼ばれることを確認できる。
      // 【補足】PKCE: ランダムな code_verifier（64 バイト）を作り、その SHA-256 ハッシュを code_challenge
      // として認可要求に付ける。トークン交換時に code_verifier を送ることで、認可コードを横取りされても
      // 第三者はトークンに交換できない。state（16 バイト）は CSRF 対策用。
      // （beforeEach の randomBytes モックは 64 バイトを特別扱いしないので Buffer.alloc(64) が返る）
      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        setTimeout(() => {
          const mockReq = {
            url: '/oauth/callback?code=auth_code_123&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          };
          const mockRes = {
            writeHead: vi.fn(),
            end: vi.fn(),
          };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 10);
      });

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const authProvider = new MCPOAuthProvider();
      await authProvider.authenticate('test-server', mockConfig);

      expect(crypto.randomBytes).toHaveBeenCalledWith(64); // code verifier （PKCE の code_verifier 用）
      expect(crypto.randomBytes).toHaveBeenCalledWith(16); // state （CSRF 対策の state 用）
      expect(crypto.createHash).toHaveBeenCalledWith('sha256');
    });
  });

  // 【補足】ブラウザで開く認可 URL の組み立てを検証する群。openBrowserSecurely のモックで、
  // 実際に開かれるはずの URL を capturedUrl に捕まえてクエリパラメーターを調べる。
  describe('Authorization URL building', () => {
    // 【補足】認可 URL に必要なパラメーターが全て付くことを確認する:
    // response_type=code（認可コードフロー）、client_id、PKCE の code_challenge と方式 S256、
    // scope（空白区切りが + にエンコード）、resource（第 3 引数の MCP サーバー URL）、audience（設定値）。
    it('should build correct authorization URL with all parameters', async () => {
      // Mock to capture the URL that would be opened
      // 開かれるはずの URL を捕まえるためのモック。
      let capturedUrl: string | undefined;
      mockOpenBrowserSecurely.mockImplementation((url: string) => {
        capturedUrl = url;
        return Promise.resolve();
      });

      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        setTimeout(() => {
          const mockReq = {
            url: '/oauth/callback?code=auth_code_123&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          };
          const mockRes = {
            writeHead: vi.fn(),
            end: vi.fn(),
          };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 10);
      });

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const authProvider = new MCPOAuthProvider();
      await authProvider.authenticate(
        'test-server',
        mockConfig,
        'https://auth.example.com',
      );

      expect(capturedUrl).toBeDefined();
      expect(capturedUrl!).toContain('response_type=code');
      expect(capturedUrl!).toContain('client_id=test-client-id');
      expect(capturedUrl!).toContain('code_challenge=code_challenge_mock');
      expect(capturedUrl!).toContain('code_challenge_method=S256');
      expect(capturedUrl!).toContain('scope=read+write');
      expect(capturedUrl!).toContain('resource=https%3A%2F%2Fauth.example.com');
      expect(capturedUrl!).toContain('audience=https%3A%2F%2Fapi.example.com');
    });

    // 【補足】設定に resource（メタデータ由来の値）があっても、認可 URL の resource には接続先として
    // 指定された MCP サーバー URL を使うことを確認する。メタデータの値を信用すると、別リソース向けの
    // トークンを取得してしまう恐れがあるため。
    it('uses the configured MCP address as the resource, not a metadata value', async () => {
      let capturedUrl: string | undefined;
      mockOpenBrowserSecurely.mockImplementation((url: string) => {
        capturedUrl = url;
        return Promise.resolve();
      });
      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });
      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        setTimeout(() => {
          (callbackHandler as (req: unknown, res: unknown) => void)(
            {
              url: '/oauth/callback?code=auth_code_123&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
            },
            { writeHead: vi.fn(), end: vi.fn() },
          );
        }, 10);
      });
      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      await new MCPOAuthProvider().authenticate(
        'test-server',
        { ...mockConfig, resource: 'https://metadata.example.com/other' },
        'https://mcp.example.com/mcp',
      );

      const url = new URL(capturedUrl!);
      expect(url.searchParams.get('resource')).toBe(
        'https://mcp.example.com/mcp',
      );
    });

    // 【補足】認可 URL に既にクエリ（?audience=1234）がある場合、それを保持したまま後ろに & で追加する。
    it('should correctly append parameters to an authorization URL that already has query params', async () => {
      // Mock to capture the URL that would be opened
      // 開かれるはずの URL を捕まえるためのモック。
      let capturedUrl: string;
      mockOpenBrowserSecurely.mockImplementation((url: string) => {
        capturedUrl = url;
        return Promise.resolve();
      });

      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        setTimeout(() => {
          const mockReq = {
            url: '/oauth/callback?code=auth_code_123&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          };
          const mockRes = {
            writeHead: vi.fn(),
            end: vi.fn(),
          };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 10);
      });

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const configWithParamsInUrl = {
        ...mockConfig,
        authorizationUrl: 'https://auth.example.com/authorize?audience=1234',
      };

      const authProvider = new MCPOAuthProvider();
      await authProvider.authenticate('test-server', configWithParamsInUrl);

      const url = new URL(capturedUrl!);
      expect(url.searchParams.get('audience')).toBe('1234');
      expect(url.searchParams.get('client_id')).toBe('test-client-id');
      expect(url.search.startsWith('?audience=1234&')).toBe(true);
    });

    // 【補足】認可 URL にフラグメント（#login）がある場合、パラメーターはクエリに入り、フラグメントは末尾に保たれる。
    it('should correctly append parameters to a URL with a fragment', async () => {
      // Mock to capture the URL that would be opened
      // 開かれるはずの URL を捕まえるためのモック。
      let capturedUrl: string;
      mockOpenBrowserSecurely.mockImplementation((url: string) => {
        capturedUrl = url;
        return Promise.resolve();
      });

      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        setTimeout(() => {
          const mockReq = {
            url: '/oauth/callback?code=auth_code_123&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          };
          const mockRes = {
            writeHead: vi.fn(),
            end: vi.fn(),
          };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 10);
      });

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const configWithFragment = {
        ...mockConfig,
        authorizationUrl: 'https://auth.example.com/authorize#login',
      };

      const authProvider = new MCPOAuthProvider();
      await authProvider.authenticate('test-server', configWithFragment);

      const url = new URL(capturedUrl!);
      expect(url.searchParams.get('client_id')).toBe('test-client-id');
      expect(url.hash).toBe('#login');
      expect(url.pathname).toBe('/authorize');
    });

    // 【補足】ユーザーが設定でスコープを指定していれば、検出したスコープより優先する。
    it('should use user-configured scopes over discovered scopes', async () => {
      let capturedUrl: string | undefined;
      mockOpenBrowserSecurely.mockImplementation((url: string) => {
        capturedUrl = url;
        return Promise.resolve();
      });

      const configWithUserScopes: MCPOAuthConfig = {
        ...mockConfig,
        clientId: 'test-client-id',
        clientSecret: 'test-client-secret',
        scopes: ['user-scope'],
      };
      delete configWithUserScopes.authorizationUrl;
      delete configWithUserScopes.tokenUrl;

      const mockResourceMetadata = {
        resource: 'https://api.example.com/',
        authorization_servers: ['https://discovered.auth.com'],
      };

      const mockAuthServerMetadata = {
        authorization_endpoint: 'https://discovered.auth.com/authorize',
        token_endpoint: 'https://discovered.auth.com/token',
        scopes_supported: ['discovered-scope'],
      };

      mockFetch
        .mockResolvedValueOnce(createMockResponse({ ok: true, status: 200 }));

      // SDK mocks for discovery
      // 検出処理用の SDK モック（PRM と AS メタデータ）。
      mockSdkDiscoverPRM.mockResolvedValueOnce(mockResourceMetadata);
      mockSdkDiscoverAS.mockResolvedValueOnce({
        ...mockAuthServerMetadata,
        issuer: 'https://discovered.auth.com',
        response_types_supported: ['code'],
      });

      // Setup callback handler
      // コールバックハンドラーを用意する（createServer に渡されたハンドラーを捕まえ、listen 後に偽のコールバックを送る）。
      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        setTimeout(() => {
          const mockReq = {
            url: '/oauth/callback?code=auth_code&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          };
          const mockRes = { writeHead: vi.fn(), end: vi.fn() };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 10);
      });

      // Mock token exchange
      // トークン交換（認可コード → アクセストークン）の応答をモックする。
      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const authProvider = new MCPOAuthProvider();
      await authProvider.authenticate(
        'test-server',
        configWithUserScopes,
        'https://api.example.com',
      );

      expect(capturedUrl).toBeDefined();
      const url = new URL(capturedUrl!);
      expect(url.searchParams.get('scope')).toBe('user-scope');
    });

    // 【補足】設定にスコープが無ければ、検出したメタデータのスコープを空白区切りで使う。
    it('should use discovered scopes when no user-configured scopes are provided', async () => {
      let capturedUrl: string | undefined;
      mockOpenBrowserSecurely.mockImplementation((url: string) => {
        capturedUrl = url;
        return Promise.resolve();
      });

      const configWithoutScopes: MCPOAuthConfig = {
        ...mockConfig,
        clientId: 'test-client-id',
        clientSecret: 'test-client-secret',
      };
      delete configWithoutScopes.scopes;
      delete configWithoutScopes.authorizationUrl;
      delete configWithoutScopes.tokenUrl;

      const mockResourceMetadata = {
        resource: 'https://api.example.com/',
        authorization_servers: ['https://discovered.auth.com'],
      };

      const mockAuthServerMetadata = {
        authorization_endpoint: 'https://discovered.auth.com/authorize',
        token_endpoint: 'https://discovered.auth.com/token',
        scopes_supported: ['discovered-scope-1', 'discovered-scope-2'],
      };

      mockFetch
        .mockResolvedValueOnce(createMockResponse({ ok: true, status: 200 }));

      // SDK mocks for discovery
      // 検出処理用の SDK モック（PRM と AS メタデータ）。
      mockSdkDiscoverPRM.mockResolvedValueOnce(mockResourceMetadata);
      mockSdkDiscoverAS.mockResolvedValueOnce({
        ...mockAuthServerMetadata,
        issuer: 'https://discovered.auth.com',
        response_types_supported: ['code'],
      });

      // Setup callback handler
      // コールバックハンドラーを用意する（createServer に渡されたハンドラーを捕まえ、listen 後に偽のコールバックを送る）。
      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        setTimeout(() => {
          const mockReq = {
            url: '/oauth/callback?code=auth_code&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          };
          const mockRes = { writeHead: vi.fn(), end: vi.fn() };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 10);
      });

      // Mock token exchange
      // トークン交換（認可コード → アクセストークン）の応答をモックする。
      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const authProvider = new MCPOAuthProvider();
      await authProvider.authenticate(
        'test-server',
        configWithoutScopes,
        'https://api.example.com',
      );

      expect(capturedUrl).toBeDefined();
      const url = new URL(capturedUrl!);
      expect(url.searchParams.get('scope')).toBe(
        'discovered-scope-1 discovered-scope-2',
      );
    });

    // 【補足】Microsoft Entra ID（WorkIQ）を模した実例。clientId 未設定でも、接続時の 401 応答の
    // WWW-Authenticate ヘッダーに client_id（事前登録済みクライアント）があれば、動的登録せずにそれを使う。
    // スコープは PRM（リソース側）の値、認可 URL は PRM が宣言した認可サーバーのものになり、
    // AS メタデータの取得は 1 回だけ（テンプレート issuer の再取得はしない）であることを確認する。
    it('uses the client_id and scopes advertised by the resource instead of dynamic registration', async () => {
      let capturedUrl: string | undefined;
      mockOpenBrowserSecurely.mockImplementation((url: string) => {
        capturedUrl = url;
        return Promise.resolve();
      });

      const configWithoutClient: MCPOAuthConfig = {
        enabled: true,
        redirectUri: 'http://localhost:7777/oauth/callback',
      };

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: false,
          status: 401,
          contentType: 'application/json',
          headers: {
            'www-authenticate':
              'Bearer realm="", authorization_uri="https://login.microsoftonline.com/common/oauth2/authorize", client_id="pre-registered-client", resource_metadata="https://workiq.example.com/.well-known/oauth-protected-resource/mcp"',
          },
        }),
      );

      mockSdkDiscoverPRM.mockResolvedValueOnce({
        resource: 'https://workiq.example.com/mcp',
        authorization_servers: [
          'https://login.microsoftonline.com/organizations/v2.0',
        ],
        scopes_supported: ['api://pre-registered-client/WorkIQAgent.Ask'],
      });
      mockSdkDiscoverAS.mockResolvedValueOnce({
        // Entra ID advertises a tenant-template issuer that is not fetchable.
        // Entra ID はテナント部分がテンプレートになった issuer を返すが、これは取得（fetch）できない。
        issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0',
        authorization_endpoint:
          'https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize',
        token_endpoint:
          'https://login.microsoftonline.com/organizations/oauth2/v2.0/token',
        scopes_supported: ['openid', 'profile', 'email', 'offline_access'],
        response_types_supported: ['code'],
      });

      let callbackHandler: unknown;
      vi.mocked(http.createServer).mockImplementation((handler) => {
        callbackHandler = handler;
        return mockHttpServer as unknown as http.Server;
      });

      mockHttpServer.listen.mockImplementation((port, callback) => {
        callback?.();
        setTimeout(() => {
          const mockReq = {
            url: '/oauth/callback?code=auth_code&state=bW9ja19zdGF0ZV8xNl9ieXRlcw',
          };
          const mockRes = { writeHead: vi.fn(), end: vi.fn() };
          (callbackHandler as (req: unknown, res: unknown) => void)(
            mockReq,
            mockRes,
          );
        }, 10);
      });

      mockFetch.mockResolvedValueOnce(
        createMockResponse({
          ok: true,
          contentType: 'application/json',
          text: JSON.stringify(mockTokenResponse),
          json: mockTokenResponse,
        }),
      );

      const authProvider = new MCPOAuthProvider();
      await authProvider.authenticate(
        'workiq',
        configWithoutClient,
        'https://workiq.example.com/mcp',
      );

      expect(capturedUrl).toBeDefined();
      const url = new URL(capturedUrl!);
      expect(url.origin).toBe('https://login.microsoftonline.com');
      expect(url.pathname).toBe('/organizations/oauth2/v2.0/authorize');
      expect(url.searchParams.get('client_id')).toBe('pre-registered-client');
      expect(url.searchParams.get('scope')).toBe(
        'api://pre-registered-client/WorkIQAgent.Ask',
      );
      expect(url.searchParams.get('resource')).toBe(
        'https://workiq.example.com/mcp',
      );
      // Only the PRM-declared authorization server is discovered; the
      // templated issuer is never re-fetched for client registration.
      // 検出するのは PRM が宣言した認可サーバーだけ。テンプレート形式の issuer をクライアント登録用に
      // 取り直すことはない。
      expect(mockSdkDiscoverAS).toHaveBeenCalledTimes(1);
      expect(mockSdkDiscoverAS).toHaveBeenCalledWith(
        'https://login.microsoftonline.com/organizations/v2.0',
      );
    });
  });

  // 【補足】動的登録のために、認可エンドポイント URL から issuer（認可サーバーの識別 URL）を推定して
  // AS メタデータを探す private メソッド discoverAuthServerMetadataForRegistration() のテスト群。
  // private メソッドを呼ぶため `as unknown as { ... }` で型を付け替えている（TypeScript の private は
  // コンパイル時のみの制約で、実行時には普通にアクセスできる。Java のリフレクションに近い使い方）。
  // 候補 URL を順に試し、最初にメタデータが取れたものを採用する。
  describe('issuer discovery conformance', () => {
    const registrationMetadata: OAuthAuthorizationServerMetadata = {
      issuer: 'http://localhost:8888/realms/my-realm',
      authorization_endpoint:
        'http://localhost:8888/realms/my-realm/protocol/openid-connect/auth',
      token_endpoint:
        'http://localhost:8888/realms/my-realm/protocol/openid-connect/token',
      registration_endpoint:
        'http://localhost:8888/realms/my-realm/clients-registrations/openid-connect',
    };

    // 【補足】Keycloak 形式（/realms/my-realm/protocol/openid-connect/auth）の例。まずオリジン
    // （http://localhost:8888）を試し、失敗したら /protocol より前のパス（レルム）を issuer として試す。
    it('falls back to path-based issuer when origin discovery fails', async () => {
      const authProvider = new MCPOAuthProvider();
      const providerWithAccess = authProvider as unknown as {
        discoverAuthServerMetadataForRegistration: (
          authorizationUrl: string,
        ) => Promise<{
          issuerUrl: string;
          metadata: OAuthAuthorizationServerMetadata;
        }>;
      };

      vi.spyOn(
        OAuthUtils,
        'discoverAuthorizationServerMetadata',
      ).mockImplementation(async (issuer) => {
        if (issuer === 'http://localhost:8888/realms/my-realm') {
          return registrationMetadata;
        }
        return null;
      });

      const result =
        await providerWithAccess.discoverAuthServerMetadataForRegistration(
          'http://localhost:8888/realms/my-realm/protocol/openid-connect/auth',
        );

      expect(
        vi.mocked(OAuthUtils.discoverAuthorizationServerMetadata).mock.calls,
      ).toEqual([
        ['http://localhost:8888'],
        ['http://localhost:8888/realms/my-realm'],
      ]);
      expect(result.issuerUrl).toBe('http://localhost:8888/realms/my-realm');
      expect(result.metadata).toBe(registrationMetadata);
    });

    // 【補足】Okta 形式（/oauth2/default/v1/authorize）の例。試行順は
    //   1. オリジン → 2. /authorize を除いたパス（…/v1）→ 3. バージョン部分 /v1 も除いたパス（…/default）
    // で、3 番目で見つかったメタデータと issuer を返すことを確認する。
    it('trims versioned segments from authorization endpoints', async () => {
      const authProvider = new MCPOAuthProvider();
      const providerWithAccess = authProvider as unknown as {
        discoverAuthServerMetadataForRegistration: (
          authorizationUrl: string,
        ) => Promise<{
          issuerUrl: string;
          metadata: OAuthAuthorizationServerMetadata;
        }>;
      };

      const oktaMetadata: OAuthAuthorizationServerMetadata = {
        issuer: 'https://auth.okta.local/oauth2/default',
        authorization_endpoint:
          'https://auth.okta.local/oauth2/default/v1/authorize',
        token_endpoint: 'https://auth.okta.local/oauth2/default/v1/token',
        registration_endpoint:
          'https://auth.okta.local/oauth2/default/v1/register',
      };

      const attempts: string[] = [];
      vi.spyOn(
        OAuthUtils,
        'discoverAuthorizationServerMetadata',
      ).mockImplementation(async (issuer) => {
        attempts.push(issuer);
        if (issuer === 'https://auth.okta.local/oauth2/default') {
          return oktaMetadata;
        }
        return null;
      });

      const result =
        await providerWithAccess.discoverAuthServerMetadataForRegistration(
          'https://auth.okta.local/oauth2/default/v1/authorize',
        );

      expect(attempts).toEqual([
        'https://auth.okta.local',
        'https://auth.okta.local/oauth2/default/v1',
        'https://auth.okta.local/oauth2/default',
      ]);
      expect(result.issuerUrl).toBe('https://auth.okta.local/oauth2/default');
      expect(result.metadata).toBe(oktaMetadata);
    });
  });
});
