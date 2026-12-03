/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: utils.ts の OAuthUtils（MCP サーバー向け OAuth 設定の検出・解析ユーティリティ）のテスト。
// OAuthUtils は主に provider.ts（MCPOAuthProvider）から使われ、次を担う:
//   - PRM（Protected Resource Metadata, RFC 9728）と AS メタデータ（Authorization Server
//     Metadata, RFC 8414）を取得して MCPOAuthConfig に変換する（discoverOAuthConfig など）
//   - 401 応答の WWW-Authenticate ヘッダーから resource_metadata / client_id を取り出す
//   - resource パラメーター生成や JWT の有効期限（exp）解析
// 実ネットワークへ出ないよう、MCP SDK の 2 つの検出関数（PRM 取得・AS メタデータ取得）をモックし、
// テストごとに mockResolvedValueOnce で返す内容を決めている。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  OAuthUtils,

  type OAuthAuthorizationServerMetadata,
} from './utils.js';

// 【補足】vi.mock() のファクトリから参照するため vi.hoisted() で定義する。
// mockSdkDiscoverPRM = SDK の discoverOAuthProtectedResourceMetadata の代役、
// mockSdkDiscoverAS = SDK の discoverAuthorizationServerMetadata の代役。
// それ以外の SDK エクスポートは importOriginal で本物をそのまま使う。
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

describe('OAuthUtils', () => {
  // 【補足】各テスト前にモックの呼び出し履歴をクリアし、console 出力を抑止する（テスト出力を汚さないため）。
  // afterEach の restoreAllMocks で spyOn した console を元に戻す。
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】PRM の resource（保護対象リソースの URL）と、接続先 MCP サーバー URL の関係を確認する群。
  // 【注意: 実装との差異】describe 名は validateResourceMatch（リソース一致検証）だが、現在の
  // discoverOAuthConfig() は不一致でも拒否せず、PRM の resource をそのまま config.resource に採用して
  // 処理を続ける（下の 'continues when ...' の 2 テストがその挙動を固定している）。
  describe('validateResourceMatch (via discoverOAuthConfig)', () => {
    // 【補足】resource がオリジンのルート（https://example.com）で、サーバーがその配下（/mcp）の場合。
    // 前方一致でカバーされるので設定が得られ、resource は PRM の値になる。
    it('should pass when root resource covers subpath (prefix match)', async () => {
      mockSdkDiscoverPRM.mockResolvedValueOnce({
        resource: 'https://example.com',
        authorization_servers: ['https://auth.example.com'],
      });
      mockSdkDiscoverAS.mockResolvedValueOnce({
        issuer: 'https://auth.example.com',
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
        response_types_supported: ['code'],
      });

      const config = await OAuthUtils.discoverOAuthConfig(
        'https://example.com/mcp',
      );
      expect(config).not.toBeNull();
      expect(config!.resource).toBe('https://example.com');
    });

    // 【補足】パス階層での前方一致（/api が /api/v1 をカバー）でも設定が得られることを確認する。
    it('should pass when /api covers /api/v1', async () => {
      mockSdkDiscoverPRM.mockResolvedValueOnce({
        resource: 'https://a.com/api',
        authorization_servers: ['https://auth.a.com'],
      });
      mockSdkDiscoverAS.mockResolvedValueOnce({
        issuer: 'https://auth.a.com',
        authorization_endpoint: 'https://auth.a.com/authorize',
        token_endpoint: 'https://auth.a.com/token',
        response_types_supported: ['code'],
      });

      const config = await OAuthUtils.discoverOAuthConfig('https://a.com/api/v1');
      expect(config).not.toBeNull();
    });

    // 【補足】/api と /api2 は文字列としては前方一致するがパス階層としては別物。それでも拒否せず
    // 続行し、PRM の resource（/api）を採用することを確認する。
    it('continues when the discovered resource is a different path', async () => {
      mockSdkDiscoverPRM.mockResolvedValueOnce({
        resource: 'https://a.com/api',
        authorization_servers: ['https://auth.a.com'],
      });
      mockSdkDiscoverAS.mockResolvedValueOnce({
        issuer: 'https://auth.a.com',
        authorization_endpoint: 'https://auth.a.com/authorize',
        token_endpoint: 'https://auth.a.com/token',
        response_types_supported: ['code'],
      });

      const config = await OAuthUtils.discoverOAuthConfig('https://a.com/api2');
      expect(config).not.toBeNull();
      expect(config!.resource).toBe('https://a.com/api');
    });

    // 【補足】resource が別オリジン（malicious.com）でも拒否せず、その値をそのまま resource にする。
    // 【推測】リソース検証はここでは行わず、SDK 側やトークン要求時の resource パラメーターに委ねる設計。
    it('continues when the discovered resource is another origin', async () => {
      mockSdkDiscoverPRM.mockResolvedValueOnce({
        resource: 'https://malicious.com/mcp',
        authorization_servers: ['https://auth.example.com'],
      });
      mockSdkDiscoverAS.mockResolvedValueOnce({
        issuer: 'https://auth.example.com',
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
        response_types_supported: ['code'],
      });

      const config = await OAuthUtils.discoverOAuthConfig(
        'https://example.com/mcp',
      );
      expect(config).not.toBeNull();
      expect(config!.resource).toBe('https://malicious.com/mcp');
    });
  });

  // 【補足】discoverOAuthConfig() の基本フロー（PRM → AS メタデータ → MCPOAuthConfig 変換）を確認する群。
  describe('discoverOAuthConfig', () => {
    // 【補足】PRM 取得が失敗（404 やネットワークエラー）しても処理を続け、サーバー URL のオリジンを
    // 認可サーバーとみなして AS メタデータを取得し、設定を返すことを確認する。
    // 【注意: 実装との差異】テスト名は「null を返す」だが、実際のアサーションは not.toBeNull()
    // （設定が得られる）で、実装もフォールバックして設定を返す。テスト名が古いまま残っている。
    it('should return null when PRM discovery fails (404/network)', async () => {
      mockSdkDiscoverPRM.mockRejectedValueOnce(
        new Error('Resource server does not implement OAuth 2.0 Protected Resource Metadata.'),
      );
      mockSdkDiscoverAS.mockResolvedValueOnce({
        issuer: 'https://example.com',
        authorization_endpoint: 'https://example.com/authorize',
        token_endpoint: 'https://example.com/token',
        response_types_supported: ['code'],
      });

      const config = await OAuthUtils.discoverOAuthConfig('https://example.com/mcp');
      expect(config).not.toBeNull();
      expect(config!.authorizationUrl).toBe('https://example.com/authorize');
    });

    // 【補足】PRM が認可サーバーを明示しているのに、その AS メタデータが取れない場合は null。
    // オリジンへの推測フォールバックをすると、意図しない認可サーバーへ誘導される恐れがあるため。
    it('should return null when PRM has AS but AS metadata fails', async () => {
      mockSdkDiscoverPRM.mockResolvedValueOnce({
        resource: 'https://example.com/mcp',
        authorization_servers: ['https://auth.example.com'],
      });
      mockSdkDiscoverAS.mockResolvedValueOnce(undefined);

      const config = await OAuthUtils.discoverOAuthConfig('https://example.com/mcp');
      expect(config).toBeNull();
    });

    // 【補足】正常系。AS メタデータの各エンドポイントが MCPOAuthConfig の各フィールドへ対応付けられ、
    // resource には PRM の値が入ることを、toEqual で全フィールド比較している。
    it('should return config with resource field from PRM', async () => {
      mockSdkDiscoverPRM.mockResolvedValueOnce({
        resource: 'https://example.com/mcp',
        authorization_servers: ['https://auth.example.com'],
      });
      mockSdkDiscoverAS.mockResolvedValueOnce({
        issuer: 'https://auth.example.com',
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
        response_types_supported: ['code'],
        scopes_supported: ['read', 'write'],
      });

      const config = await OAuthUtils.discoverOAuthConfig('https://example.com/mcp');
      expect(config).toEqual({
        authorizationUrl: 'https://auth.example.com/authorize',
        issuer: 'https://auth.example.com',
        tokenUrl: 'https://auth.example.com/token',
        scopes: ['read', 'write'],
        registrationUrl: undefined,
        resource: 'https://example.com/mcp',
      });
    });
  });

  // 【補足】AS メタデータ（snake_case の RFC 8414 形式）を内部の MCPOAuthConfig（camelCase）へ
  // 変換する処理のテスト。scopes_supported が無いときは空配列になることも確認する。
  describe('metadataToOAuthConfig', () => {
    it('should convert metadata to OAuth config', () => {
      const metadata: OAuthAuthorizationServerMetadata = {
        issuer: 'https://auth.example.com',
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
        scopes_supported: ['read', 'write'],
      };

      const config = OAuthUtils.metadataToOAuthConfig(metadata);

      expect(config).toEqual({
        authorizationUrl: 'https://auth.example.com/authorize',
        issuer: 'https://auth.example.com',
        tokenUrl: 'https://auth.example.com/token',
        scopes: ['read', 'write'],
      });
    });

    it('should handle empty scopes', () => {
      const metadata: OAuthAuthorizationServerMetadata = {
        issuer: 'https://auth.example.com',
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
      };

      const config = OAuthUtils.metadataToOAuthConfig(metadata);
      expect(config.scopes).toEqual([]);
    });
  });

  // 【補足】401 応答の WWW-Authenticate ヘッダーから resource_metadata（PRM の URL）を取り出す処理。
  // Bearer スキームのみ対象、値は引用符あり/なしの両方に対応、見つからなければ null。
  describe('parseWWWAuthenticateHeader', () => {
    it('should parse resource metadata URI from Bearer WWW-Authenticate header', () => {
      const header =
        'Bearer realm="example", resource_metadata="https://example.com/.well-known/oauth-protected-resource"';
      const result = OAuthUtils.parseWWWAuthenticateHeader(header);
      expect(result).toBe(
        'https://example.com/.well-known/oauth-protected-resource',
      );
    });

    it('should return null when no resource metadata URI is found', () => {
      const header = 'Bearer realm="example"';
      const result = OAuthUtils.parseWWWAuthenticateHeader(header);
      expect(result).toBeNull();
    });

    it('should return null for non-Bearer schemes', () => {
      const header = 'Basic realm="example", resource_metadata="https://example.com/prm"';
      expect(OAuthUtils.parseWWWAuthenticateHeader(header)).toBeNull();
    });

    it('should support unquoted resource_metadata values', () => {
      const header = 'Bearer resource_metadata=https://example.com/.well-known/oauth-protected-resource';
      const result = OAuthUtils.parseWWWAuthenticateHeader(header);
      expect(result).toBe('https://example.com/.well-known/oauth-protected-resource');
    });
  });

  // 【補足】WWW-Authenticate ヘッダーから client_id を取り出す処理。Microsoft Entra ID のように、
  // サーバーが使うべきクライアント ID をヘッダーで指定してくるケースに対応するためのもの。
  describe('parseWWWAuthenticateClientId', () => {
    it('should parse a quoted client_id from a Bearer WWW-Authenticate header', () => {
      const header =
        'Bearer realm="", authorization_uri="https://login.microsoftonline.com/common/oauth2/authorize", client_id="fdcc1f02-0000-0000-0000-f668596af7f7", resource_metadata="https://example.com/.well-known/oauth-protected-resource"';
      expect(OAuthUtils.parseWWWAuthenticateClientId(header)).toBe(
        'fdcc1f02-0000-0000-0000-f668596af7f7',
      );
    });

    it('should return null when the header has no client_id', () => {
      const header =
        'Bearer realm="example", resource_metadata="https://example.com/.well-known/oauth-protected-resource"';
      expect(OAuthUtils.parseWWWAuthenticateClientId(header)).toBeNull();
    });

    it('should return null for non-Bearer schemes', () => {
      const header = 'Basic client_id="abc"';
      expect(OAuthUtils.parseWWWAuthenticateClientId(header)).toBeNull();
    });
  });

  // 【補足】WWW-Authenticate ヘッダーを起点に OAuth 設定を検出する処理のテスト群。
  // 401 を受けた後、ヘッダーに書かれた PRM URL を使って検出をやり直す流れで使われる。
  describe('discoverOAuthFromWWWAuthenticate', () => {
    // 【補足】ヘッダー中の resource_metadata URL が、SDK の PRM 取得関数に resourceMetadataUrl として
    // 渡される（well-known URL の推測ではなく、サーバーが示した URL を使う）ことを確認する。
    it('should pass resourceMetadataUrl override to SDK discovery', async () => {
      const prmUrl = 'https://example.com/.well-known/oauth-protected-resource';
      mockSdkDiscoverPRM.mockResolvedValueOnce({
        resource: 'https://example.com/mcp',
        authorization_servers: ['https://auth.example.com'],
      });
      mockSdkDiscoverAS.mockResolvedValueOnce({
        issuer: 'https://auth.example.com',
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
        response_types_supported: ['code'],
      });

      await OAuthUtils.discoverOAuthFromWWWAuthenticate(
        `Bearer resource_metadata="${prmUrl}"`,
        'https://example.com/mcp',
      );

      expect(mockSdkDiscoverPRM).toHaveBeenCalledWith(
        'https://example.com/mcp',
        { resourceMetadataUrl: new URL(prmUrl) },
      );
    });

    // 【補足】discoverOAuthConfig と同様、resource がサーバー URL をカバーしなくても拒否せず続行する。
    it('continues when the discovered resource does not cover serverUrl', async () => {
      mockSdkDiscoverPRM.mockResolvedValueOnce({
        resource: 'https://malicious.com',
        authorization_servers: ['https://auth.example.com'],
      });
      mockSdkDiscoverAS.mockResolvedValueOnce({
        issuer: 'https://auth.example.com',
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
        response_types_supported: ['code'],
      });

      const config = await OAuthUtils.discoverOAuthFromWWWAuthenticate(
        'Bearer resource_metadata="https://malicious.com/.well-known/oauth-protected-resource"',
        'https://example.com/mcp',
      );
      expect(config).not.toBeNull();
      expect(config!.resource).toBe('https://malicious.com');
    });

    // 【補足】config.resource には PRM の resource が入ることを確認する（トークン要求の resource パラメーターに使われる）。
    it('should populate config.resource from PRM metadata', async () => {
      mockSdkDiscoverPRM.mockResolvedValueOnce({
        resource: 'https://example.com',
        authorization_servers: ['https://auth.example.com'],
      });
      mockSdkDiscoverAS.mockResolvedValueOnce({
        issuer: 'https://auth.example.com',
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
        response_types_supported: ['code'],
        scopes_supported: ['read'],
      });

      const config = await OAuthUtils.discoverOAuthFromWWWAuthenticate(
        'Bearer resource_metadata="https://example.com/.well-known/oauth-protected-resource"',
        'https://example.com/mcp',
      );

      expect(config).not.toBeNull();
      expect(config!.resource).toBe('https://example.com');
    });

    // 【補足】Microsoft Entra ID（WorkIQ）を模した実例。次の 3 点を確認する:
    //   1. ヘッダーの client_id を config.clientId に採用する（動的クライアント登録は使わない）
    //   2. スコープは AS 側の汎用スコープ（openid 等）ではなく、PRM（リソース側）の scopes_supported を使う
    //   3. AS メタデータの issuer が `{tenantid}` を含む URI テンプレートで取得不能なため、
    //      検出に使った URL（organizations/v2.0）を issuer として残す
    it('should adopt the WWW-Authenticate client_id, resource scopes and a usable issuer', async () => {
      mockSdkDiscoverPRM.mockResolvedValueOnce({
        resource: 'https://workiq.example.com/mcp',
        authorization_servers: [
          'https://login.microsoftonline.com/organizations/v2.0',
        ],
        scopes_supported: ['api://client-id/WorkIQAgent.Ask'],
      });
      mockSdkDiscoverAS.mockResolvedValueOnce({
        issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0',
        authorization_endpoint:
          'https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize',
        token_endpoint:
          'https://login.microsoftonline.com/organizations/oauth2/v2.0/token',
        scopes_supported: ['openid', 'profile', 'email', 'offline_access'],
        response_types_supported: ['code'],
      });

      const config = await OAuthUtils.discoverOAuthFromWWWAuthenticate(
        'Bearer realm="", authorization_uri="https://login.microsoftonline.com/common/oauth2/authorize", client_id="client-id", resource_metadata="https://workiq.example.com/.well-known/oauth-protected-resource/mcp"',
        'https://workiq.example.com/mcp',
      );

      expect(config).not.toBeNull();
      expect(config!.clientId).toBe('client-id');
      expect(config!.scopes).toEqual(['api://client-id/WorkIQAgent.Ask']);
      // The templated issuer cannot be fetched; keep the discovery URL.
      // テンプレート形式の issuer は取得できないので、検出に使った URL を残す。
      expect(config!.issuer).toBe(
        'https://login.microsoftonline.com/organizations/v2.0',
      );
      expect(config!.registrationUrl).toBeUndefined();
    });
  });

  // 【補足】URL が SSE エンドポイント（パスが /sse）かどうかの判定。トランスポート種別の推定に使われる。
  describe('isSSEEndpoint', () => {
    it('should return true for SSE endpoints', () => {
      expect(OAuthUtils.isSSEEndpoint('https://example.com/sse')).toBe(true);
    });

    it('should return false for MCP endpoints', () => {
      expect(OAuthUtils.isSSEEndpoint('https://example.com/mcp')).toBe(false);
    });
  });

  // 【補足】OAuth のトークン要求に付ける resource パラメーター（RFC 8707）を URL から作る処理。
  // SDK と同じ規則で、クエリは残しフラグメント（#...）は取り除く。不正な URL では例外を投げる。
  describe('buildResourceParameter', () => {
    it('should build resource parameter from endpoint URL', () => {
      const result = OAuthUtils.buildResourceParameter(
        'https://example.com/oauth/token',
      );
      expect(result).toBe('https://example.com/oauth/token');
    });

    it('should preserve query parameters (SDK semantics)', () => {
      const result = OAuthUtils.buildResourceParameter(
        'https://example.com/api/v1/data?user=123&scope=read',
      );
      expect(result).toBe('https://example.com/api/v1/data?user=123&scope=read');
    });

    it('should strip URL fragments', () => {
      const result = OAuthUtils.buildResourceParameter(
        'https://example.com/api/v1/data#section-one',
      );
      expect(result).toBe('https://example.com/api/v1/data');
    });

    it('should throw an error for invalid URLs', () => {
      expect(() => OAuthUtils.buildResourceParameter('not-a-url')).toThrow();
    });
  });

  // 【補足】JWT 形式のアクセストークン（header.payload.signature）の payload を Base64 デコードし、
  // exp（秒単位の UNIX 時刻）をミリ秒に変換して返す処理。exp が無い・形式不正なら undefined。
  // テストでは署名検証は不要なので、header/signature はダミー文字列にしている。
  describe('parseTokenExpiry', () => {
    it('should return the expiry time in milliseconds for a valid token', () => {
      const expiry = 4102444800;
      const payload = { exp: expiry };
      const token = `header.${Buffer.from(JSON.stringify(payload)).toString('base64')}.signature`;
      const result = OAuthUtils.parseTokenExpiry(token);
      expect(result).toBe(expiry * 1000);
    });

    it('should return undefined for a token without an expiry time', () => {
      const payload = { iat: 1678886400 };
      const token = `header.${Buffer.from(JSON.stringify(payload)).toString('base64')}.signature`;
      const result = OAuthUtils.parseTokenExpiry(token);
      expect(result).toBeUndefined();
    });

    it('should return undefined for a malformed token', () => {
      const token = 'not-a-valid-token';
      const result = OAuthUtils.parseTokenExpiry(token);
      expect(result).toBeUndefined();
    });
  });
});
