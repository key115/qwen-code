/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバーの OAuth 設定を「自動検出（discovery）」するための
// ユーティリティ。MCP 仕様の認可（authorization）は次の標準に基づく:
//   - RFC 9728 保護リソースメタデータ（PRM: Protected Resource Metadata）
//     … MCP サーバー（リソース）が「どの認可サーバーを使うか」「必要なスコープ」を公開する
//   - RFC 8414 認可サーバーメタデータ（AS metadata）
//     … 認可サーバーが認可エンドポイント・トークンエンドポイント等の URL を公開する
// 検出の流れ: MCP サーバー URL → PRM 取得 → authorization_servers[0] の AS メタデータ取得
//   → MCPOAuthConfig（./provider.ts で定義）に変換。実際の HTTP 取得は MCP SDK の関数に委譲する。
// 主な呼び出し元: ./provider.ts（OAuth 認証フロー）、../httpAuthentication.ts（401 応答時の自動検出）。
import type { MCPOAuthConfig } from './provider.js';
import { getErrorMessage } from '../../../utils/errors.js';
import { runLogger } from '../../../utils/runLogger.js';
import { discoverOAuthProtectedResourceMetadata as sdkDiscoverPRM, discoverAuthorizationServerMetadata as sdkDiscoverASMetadata,  } from '@modelcontextprotocol/client';
import type { OAuthClientMetadata  } from '@modelcontextprotocol/client';
import { resourceUrlFromServerUrl,  } from '@modelcontextprotocol/client';
import { BRAND_CLI_NAME } from '../../../config/brand.js';

/**
 * Build the OAuth client metadata used for MCP dynamic client registration.
 *
 * Both user-initiated OAuth and the SDK-driven auto-registration flow
 * share the same client_name shape so gateways see a single, server-aware
 * client identity (`<Brand> (<serverName>)`).
 *
 * 日本語
 * MCP の動的クライアント登録（Dynamic Client Registration, RFC 7591）で使う OAuth クライアント
 * メタデータを組み立てる。
 *
 * ユーザー操作による OAuth と、SDK 主導の自動登録フローの両方で同じ形式の client_name を使う。
 * これによりゲートウェイからは、サーバーごとに区別された単一のクライアント ID
 * （`<ブランド名> (<サーバー名>)`）として見える。
 * 【補足】token_endpoint_auth_method: 'none' は「クライアントシークレットを持たない公開クライアント」
 * （CLI のようにシークレットを安全に保管できないアプリ）であることを示す。そのため PKCE を併用する。
 * overrides で redirect_uris などを上書きできる（スプレッドの後勝ち）。
 */
export function buildMcpClientMetadata(
  serverName: string,
  overrides: Partial<OAuthClientMetadata> = {},
): OAuthClientMetadata {
  return {
    client_name: `${BRAND_CLI_NAME} (${serverName})`,
    redirect_uris: [],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    ...overrides,
  };
}

/**
 * Error thrown when the discovered resource metadata does not match the expected resource.
 *
 * 日本語: 検出したリソースメタデータが期待するリソースと一致しないときに投げるエラー。
 * 【補足】現在のコード上ではこのエラーを new している箇所は見当たらず、catch 側で
 * 「このエラーだけは握りつぶさず再送出する」判定に使われているのみ。
 */
export class ResourceMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResourceMismatchError';
  }
}

/**
 * OAuth authorization server metadata as per RFC 8414.
 *
 * 日本語: RFC 8414 に基づく OAuth 認可サーバーメタデータ。
 * 【補足】JSON のキー名（snake_case）をそのまま型にしている。`?` 付きは省略可能なフィールド。
 */
export interface OAuthAuthorizationServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  token_endpoint_auth_methods_supported?: string[];
  revocation_endpoint?: string;
  revocation_endpoint_auth_methods_supported?: string[];
  registration_endpoint?: string;
  response_types_supported?: string[];
  grant_types_supported?: string[];
  code_challenge_methods_supported?: string[];
  scopes_supported?: string[];
}

/**
 * OAuth protected resource metadata as per RFC 9728.
 *
 * 日本語: RFC 9728 に基づく OAuth 保護リソースメタデータ（MCP サーバー側が公開する情報）。
 */
export interface OAuthProtectedResourceMetadata {
  resource: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
  bearer_methods_supported?: string[];
  resource_documentation?: string;
  resource_signing_alg_values_supported?: string[];
  resource_encryption_alg_values_supported?: string[];
  resource_encryption_enc_values_supported?: string[];
}

/**
 * RFC 6570 URI template markers. Entra ID advertises a tenant-templated
 * issuer (e.g. `https://login.microsoftonline.com/{tenantid}/v2.0`) that
 * cannot be fetched as a discovery URL.
 *
 * 日本語
 * RFC 6570 の URI テンプレートを示す記号（{ と }）。Entra ID（旧 Azure AD）はテナント部分が
 * テンプレートになった issuer（例: `https://login.microsoftonline.com/{tenantid}/v2.0`）を
 * 公開するが、これは検出用 URL としてそのまま取得できない。
 */
const URI_TEMPLATE_PATTERN = /[{}]/;

/**
 * Pick an issuer that can actually be used as a discovery URL. When the
 * authorization server advertises a URI template, fall back to the URL that
 * served its metadata (the PRM `authorization_servers` entry).
 *
 * 日本語
 * 実際に検出用 URL として使える issuer を選ぶ。認可サーバーが URI テンプレートを公開している
 * 場合は、そのメタデータを返した URL（PRM の `authorization_servers` の要素）にフォールバックする。
 * 【補足】優先順: テンプレートでない issuer → テンプレートでない discoveryUrl → どちらか存在する方。
 */
function resolveUsableIssuer(
  issuer: string | undefined,
  discoveryUrl: string | undefined,
): string | undefined {
  if (issuer && !URI_TEMPLATE_PATTERN.test(issuer)) {
    return issuer;
  }
  if (discoveryUrl && !URI_TEMPLATE_PATTERN.test(discoveryUrl)) {
    return discoveryUrl;
  }
  return issuer ?? discoveryUrl;
}

/**
 * Utility class for common OAuth operations.
 * Acts as an adapter layer over the MCP SDK's discovery functions.
 *
 * 日本語
 * OAuth の共通処理をまとめたユーティリティクラス。MCP SDK の検出関数に対するアダプター層として
 * 振る舞う。
 * 【補足】static メソッドのみのクラス（Java のユーティリティクラスと同じ使い方）。
 * static メソッド内の `this` はクラス自身（OAuthUtils）を指す。
 */
export class OAuthUtils {
  /**
   * Discover OAuth protected resource metadata via SDK.
   * Delegates to the SDK's discoverOAuthProtectedResourceMetadata which handles
   * well-known URL construction, path-based/root fallback, MCP-Protocol-Version
   * header, CORS retry, and Zod schema validation.
   *
   * 日本語
   * SDK 経由で OAuth 保護リソースメタデータを検出する。SDK の
   * discoverOAuthProtectedResourceMetadata に委譲し、well-known URL の組み立て、パス付き／ルートへの
   * フォールバック、MCP-Protocol-Version ヘッダー、CORS 時の再試行、Zod によるスキーマ検証は SDK が行う。
   * 【補足】例: https://example.com/mcp → https://example.com/.well-known/oauth-protected-resource/mcp
   * を取得する。失敗時は例外ではなく null を返す（OAuth 非対応サーバーも普通にあるため）。
   * resourceMetadataUrl は WWW-Authenticate ヘッダーで明示された PRM の URL。
   */
  static async discoverProtectedResourceMetadata(
    serverUrl: string,
    resourceMetadataUrl?: string,
  ): Promise<OAuthProtectedResourceMetadata | null> {
    try {
      const result = await sdkDiscoverPRM(
        serverUrl,
        resourceMetadataUrl
          ? { resourceMetadataUrl: new URL(resourceMetadataUrl) }
          : undefined,
      );
      return result as OAuthProtectedResourceMetadata;
    } catch (error) {
      runLogger.debug(
        `PRM discovery failed for ${serverUrl}${resourceMetadataUrl ? ` (metadata URL: ${resourceMetadataUrl})` : ''}: ${getErrorMessage(error)}`,
      );
      return null;
    }
  }

  /**
   * Discover authorization server metadata via SDK.
   * Delegates to the SDK which handles path-aware well-known URL enumeration,
   * OIDC discovery fallback, MCP-Protocol-Version header, and schema validation.
   *
   * 日本語
   * SDK 経由で認可サーバーメタデータを検出する。パスを考慮した well-known URL の列挙、OIDC 検出
   * （/.well-known/openid-configuration）へのフォールバック、MCP-Protocol-Version ヘッダー、
   * スキーマ検証は SDK が担当する。失敗時は null。
   */
  static async discoverAuthorizationServerMetadata(
    authServerUrl: string,
  ): Promise<OAuthAuthorizationServerMetadata | null> {
    try {
      const metadata = await sdkDiscoverASMetadata(authServerUrl);
      if (!metadata) return null;
      return metadata as OAuthAuthorizationServerMetadata;
    } catch (error) {
      runLogger.debug(
        `AS metadata discovery failed for ${authServerUrl}: ${getErrorMessage(error)}`,
      );
      return null;
    }
  }

  /**
   * Convert authorization server metadata to OAuth configuration.
   *
   * 日本語
   * 認可サーバーメタデータを、このアプリの OAuth 設定（MCPOAuthConfig）に変換する。
   *
   * @param discoveryUrl URL that actually served the metadata. Used as the
   *   issuer fallback when the advertised issuer is a URI template.
   *   （実際にメタデータを返した URL。公開された issuer が URI テンプレートの場合の代替として使う）
   */
  static metadataToOAuthConfig(
    metadata: OAuthAuthorizationServerMetadata,
    discoveryUrl?: string,
  ): MCPOAuthConfig {
    return {
      authorizationUrl: metadata.authorization_endpoint,
      issuer: resolveUsableIssuer(metadata.issuer, discoveryUrl),
      tokenUrl: metadata.token_endpoint,
      scopes: metadata.scopes_supported || [],
      registrationUrl: metadata.registration_endpoint,
    };
  }

  /**
   * Prefer scopes declared by the protected resource (RFC 9728). Entra ID
   * resources advertise API-specific scopes while the authorization server
   * only lists generic OIDC scopes, so the AS list alone yields a token that
   * cannot access the resource.
   *
   * 日本語
   * 保護リソース側（RFC 9728）が宣言したスコープを優先する。Entra ID のリソースは API 固有の
   * スコープを公開する一方、認可サーバーは汎用の OIDC スコープしか列挙しないため、認可サーバー側の
   * 一覧だけを使うとリソースにアクセスできないトークンが発行されてしまう。
   * 【補足】config を直接書き換える（戻り値なし）。
   */
  private static applyResourceScopes(
    config: MCPOAuthConfig,
    resourceMetadata: OAuthProtectedResourceMetadata | null,
  ): void {
    const scopes = resourceMetadata?.scopes_supported;
    if (scopes?.length) {
      config.scopes = scopes;
    }
  }

  /**
   * Discover OAuth configuration using the standard well-known endpoints.
   * Uses SDK discovery functions with proper resource validation.
   *
   * 日本語
   * 標準の well-known エンドポイントを使って OAuth 設定を検出する。SDK の検出関数を使い、
   * リソースの検証も適切に行う。
   *
   * 【補足】処理の流れ:
   *   1. MCP サーバー URL から PRM を取得（失敗しても続行）
   *   2. PRM に authorization_servers があればその先頭、無ければサーバー URL のオリジン
   *      （例: https://example.com）を認可サーバーとみなす
   *   3. PRM が認可サーバーを宣言していたのに AS メタデータが取れなければ null（誤った推測をしない）
   *   4. AS メタデータを MCPOAuthConfig に変換し、resource とリソース側スコープを反映
   * ResourceMismatchError 以外の例外はログに出して null を返す。
   */
  static async discoverOAuthConfig(
    serverUrl: string,
  ): Promise<MCPOAuthConfig | null> {
    try {
      const resourceMetadata =
        await this.discoverProtectedResourceMetadata(serverUrl);

      let authServerMetadata: OAuthAuthorizationServerMetadata | null = null;
      const authServerDiscoveryUrl = resourceMetadata?.authorization_servers
        ?.length
        ? resourceMetadata.authorization_servers[0]
        : new URL(serverUrl).origin;

      if (resourceMetadata?.authorization_servers?.length) {
        authServerMetadata = await this.discoverAuthorizationServerMetadata(
          authServerDiscoveryUrl,
        );
        if (!authServerMetadata) {
          runLogger.debug(
            `PRM declared authorization_server but AS metadata discovery failed`,
          );
          return null;
        }
      } else {
        authServerMetadata =
          await this.discoverAuthorizationServerMetadata(
            authServerDiscoveryUrl,
          );
      }

      if (authServerMetadata) {
        const config = this.metadataToOAuthConfig(
          authServerMetadata,
          authServerDiscoveryUrl,
        );
        config.resource = resourceMetadata?.resource;
        this.applyResourceScopes(config, resourceMetadata);
        if (authServerMetadata.registration_endpoint) {
          runLogger.log(
            'Dynamic client registration is supported at:',
            authServerMetadata.registration_endpoint,
          );
        }
        return config;
      }

      return null;
    } catch (error) {
      if (error instanceof ResourceMismatchError) {
        throw error;
      }
      runLogger.debug(
        `Failed to discover OAuth configuration: ${getErrorMessage(error)}`,
      );
      return null;
    }
  }

  /**
   * Extract a Bearer auth-param value from a WWW-Authenticate header.
   * Validates the scheme and supports quoted and unquoted values.
   *
   * 日本語
   * WWW-Authenticate ヘッダーから Bearer の認証パラメーター（auth-param）の値を取り出す。
   * スキームが Bearer であることを検証し、引用符付き・なしの両方の値に対応する。
   * 【補足】例: `Bearer resource_metadata="https://x/.well-known/oauth-protected-resource", client_id=abc`
   * から name='client_id' なら "abc" を返す。正規表現の 1 番目のグループが引用符付き、2 番目が引用符なし。
   * name はユニオン型の文字列リテラル型なので、この 2 つ以外は渡せない（正規表現への注入も起きない）。
   */
  private static parseBearerParameter(
    header: string,
    name: 'resource_metadata' | 'client_id',
  ): string | null {
    const spaceIdx = header.indexOf(' ');
    if (spaceIdx === -1) return null;
    const scheme = header.slice(0, spaceIdx);
    if (scheme.toLowerCase() !== 'bearer') return null;
    const params = header.slice(spaceIdx + 1);
    const match = params.match(
      new RegExp(`${name}=(?:"([^"]+)"|([^\\s,]+))`),
    );
    return match ? (match[1] || match[2]) : null;
  }

  /**
   * Parse WWW-Authenticate header to extract resource_metadata URI.
   * Validates Bearer scheme and supports both quoted and unquoted values.
   *
   * 日本語
   * WWW-Authenticate ヘッダーを解析し、resource_metadata の URI（PRM の URL）を取り出す。
   * Bearer スキームを検証し、引用符付き・なしの両方の値に対応する。
   */
  static parseWWWAuthenticateHeader(header: string): string | null {
    return this.parseBearerParameter(header, 'resource_metadata');
  }

  /**
   * Parse WWW-Authenticate header to extract a pre-registered client_id.
   * RFC 9728 resources (e.g. those protected by Entra ID) may advertise the
   * public client the CLI must use instead of relying on dynamic registration.
   *
   * 日本語
   * WWW-Authenticate ヘッダーを解析し、事前登録済みの client_id を取り出す。RFC 9728 のリソース
   * （例: Entra ID で保護されたもの）は、動的登録に頼らず CLI が使うべき公開クライアントを
   * 通知してくることがある。
   */
  static parseWWWAuthenticateClientId(header: string): string | null {
    return this.parseBearerParameter(header, 'client_id');
  }

  /**
   * Discover OAuth configuration from WWW-Authenticate header.
   *
   * 日本語
   * WWW-Authenticate ヘッダーから OAuth 設定を検出する。
   * 【補足】MCP サーバーが 401 を返したときのヘッダーを起点にする:
   *   1. ヘッダーから resource_metadata の URL を取得（無ければ null）
   *   2. その URL から PRM を取得し、認可サーバー一覧が無ければ null
   *   3. 先頭の認可サーバーのメタデータを取得して設定に変換
   *   4. resource・リソース側スコープ・ヘッダーで指定された client_id を反映
   */
  static async discoverOAuthFromWWWAuthenticate(
    wwwAuthenticate: string,
    mcpServerUrl?: string,
  ): Promise<MCPOAuthConfig | null> {
    const resourceMetadataUri =
      this.parseWWWAuthenticateHeader(wwwAuthenticate);
    if (!resourceMetadataUri) {
      return null;
    }

    const resourceMetadata = await this.discoverProtectedResourceMetadata(
      mcpServerUrl ?? resourceMetadataUri,
      resourceMetadataUri,
    );

    if (!resourceMetadata?.authorization_servers?.length) {
      return null;
    }

    const authServerDiscoveryUrl = resourceMetadata.authorization_servers[0];
    const authServerMetadata =
      await this.discoverAuthorizationServerMetadata(authServerDiscoveryUrl);
    if (!authServerMetadata) return null;

    const config = this.metadataToOAuthConfig(
      authServerMetadata,
      authServerDiscoveryUrl,
    );
    config.resource = resourceMetadata.resource;
    this.applyResourceScopes(config, resourceMetadata);
    const headerClientId = this.parseWWWAuthenticateClientId(wwwAuthenticate);
    if (headerClientId) {
      config.clientId = headerClientId;
    }
    return config;
  }

  /**
   * Check if a URL is an SSE endpoint.
   *
   * 日本語: URL が SSE エンドポイントかどうかを判定する。
   * 【補足】URL 文字列による簡易判定: '/sse' を含むか、'/mcp' を含まなければ SSE とみなす。
   */
  static isSSEEndpoint(url: string): boolean {
    return url.includes('/sse') || !url.includes('/mcp');
  }

  /**
   * Build a resource parameter for OAuth requests.
   * Aligned with SDK: preserves query, removes fragment.
   *
   * 日本語
   * OAuth リクエスト用の resource パラメーター（RFC 8707 リソースインジケーター）を組み立てる。
   * SDK と同じく、クエリは残しフラグメント（# 以降）は除去する。
   * 【補足】発行されるトークンの宛先（audience）をこの MCP サーバーに限定するために使う。
   */
  static buildResourceParameter(endpointUrl: string): string {
    return resourceUrlFromServerUrl(endpointUrl).href;
  }

  /**
   * Parses a JWT string to extract its expiry time.
   * @param idToken The JWT ID token.
   * @returns The expiry time in **milliseconds**, or undefined if parsing fails.
   *
   * 日本語
   * JWT 文字列を解析し、有効期限を取り出す。
   * 引数 idToken: JWT の ID トークン。戻り値: 有効期限（**ミリ秒**）。解析に失敗したら undefined。
   * 【補足】JWT は「ヘッダー.ペイロード.署名」を base64url で連結したもの。2 番目（ペイロード）を
   * デコードして exp（秒単位の UNIX 時刻）を取り出し、JavaScript の Date と同じミリ秒に変換する。
   * 署名の検証はしない（有効期限の目安を得るだけなので）。
   */
  static parseTokenExpiry(idToken: string): number | undefined {
    try {
      const payload = JSON.parse(
        Buffer.from(idToken.split('.')[1], 'base64').toString(),
      );

      if (payload && typeof payload.exp === 'number') {
        return payload.exp * 1000;
      }
    } catch (e) {
      runLogger.error(
        'Failed to parse ID token for expiry time with error:',
        e,
      );
    }

    return undefined;
  }
}
