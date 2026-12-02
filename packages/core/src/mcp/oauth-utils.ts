/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MCPOAuthConfig } from './oauth-provider.js';
import { getErrorMessage } from '../utils/errors.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('MCP_OAUTH');

function splitAuthParams(value: string): string[] {
  const params: string[] = [];
  let start = 0;
  let quote: '"' | "'" | undefined;
  let escaped = false;

  for (let i = 0; i < value.length; i++) {
    const char = value[i];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (quote) {
      if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }

    if (char === '"' || char === "'") {
      const beforeQuote = value.slice(start, i).trimEnd();
      if (beforeQuote.endsWith('=')) {
        quote = char;
      }
      continue;
    }

    if (char === ',') {
      params.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }

  params.push(value.slice(start).trim());
  return params;
}

function parseResourceMetadataParam(rawParam: string): string | null {
  const param = rawParam.replace(/^Bearer\s+/i, '').trim();
  const prefix = /^resource_metadata\s*=\s*/.exec(param);
  if (!prefix) {
    return null;
  }

  const rest = param.slice(prefix[0].length).trim();
  const quote = rest[0];
  if (quote !== '"' && quote !== "'") {
    return null;
  }

  let value = '';
  let escaped = false;
  for (let i = 1; i < rest.length; i++) {
    const char = rest[i];
    if (escaped) {
      value += char;
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === quote) {
      return rest.slice(i + 1).trim() === '' && value.length > 0 ? value : null;
    }
    value += char;
  }

  return null;
}

/**
 * OAuth authorization server metadata as per RFC 8414.
 *
 * 日本語
 * RFC 8414 に準拠した OAuth 認可サーバーのメタデータです。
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
 * 日本語
 * RFC 9728 に準拠した OAuth 保護リソースのメタデータです。
 */
export interface OAuthProtectedResourceMetadata {
  resource: string;
  authorization_servers?: string[];
  bearer_methods_supported?: string[];
  resource_documentation?: string;
  resource_signing_alg_values_supported?: string[];
  resource_encryption_alg_values_supported?: string[];
  resource_encryption_enc_values_supported?: string[];
  scopes_supported?: string[];
}

/**
 * Utility class for common OAuth operations.
 *
 * 日本語
 * OAuth の共通処理のための補助クラスです。
 */
export class OAuthUtils {
  /**
   * Construct well-known OAuth endpoint URLs.
   * By default, uses standard root-based well-known URLs.
   * If includePathSuffix is true, appends any path from the base URL to the well-known endpoints.
   *
   * 日本語
   * well-known の OAuth エンドポイントの URL を組み立てます。既定ではルートを基準にした標準の well-known URL を使います。includePathSuffix が true で、ベース URL にパスがある場合は、そのパスを well-known エンドポイントの末尾に追加します。
   */
  static buildWellKnownUrls(baseUrl: string, includePathSuffix = false) {
    const serverUrl = new URL(baseUrl);
    const base = `${serverUrl.protocol}//${serverUrl.host}`;

    if (!includePathSuffix) {
      // Standard discovery: use root-based well-known URLs
      //
      // 日本語
      // 標準の検出では、ルートを基準にした well-known URL を使います。
      return {
        protectedResource: new URL(
          '/.well-known/oauth-protected-resource',
          base,
        ).toString(),
        authorizationServer: new URL(
          '/.well-known/oauth-authorization-server',
          base,
        ).toString(),
      };
    }

    // Path-based discovery: append path suffix to well-known URLs
    //
    // 日本語
    // パスに基づく検出では、well-known URL の末尾にパスを追加します。
    const pathSuffix = serverUrl.pathname.replace(/\/$/, ''); // Remove trailing slash（末尾のスラッシュを除きます。）
    return {
      protectedResource: new URL(
        `/.well-known/oauth-protected-resource${pathSuffix}`,
        base,
      ).toString(),
      authorizationServer: new URL(
        `/.well-known/oauth-authorization-server${pathSuffix}`,
        base,
      ).toString(),
    };
  }

  /**
   * Fetch OAuth protected resource metadata.
   *
   *
   * 日本語
   * OAuth の保護されたリソースのメタデータを取得します。
   * @param resourceMetadataUrl The protected resource metadata URL
   *
   * 保護されたリソースのメタデータの URL
   * @returns The protected resource metadata or null if not available
   *
   * 保護されたリソースのメタデータ。得られなければ null
   */
  static async fetchProtectedResourceMetadata(
    resourceMetadataUrl: string,
  ): Promise<OAuthProtectedResourceMetadata | null> {
    try {
      const response = await fetch(resourceMetadataUrl);
      if (!response.ok) {
        return null;
      }
      return (await response.json()) as OAuthProtectedResourceMetadata;
    } catch (error) {
      debugLogger.debug(
        `Failed to fetch protected resource metadata from ${resourceMetadataUrl}: ${getErrorMessage(error)}`,
      );
      return null;
    }
  }

  /**
   * Fetch OAuth authorization server metadata.
   *
   *
   * 日本語
   * OAuth 認可サーバーのメタデータを取得します。
   * @param authServerMetadataUrl The authorization server metadata URL
   *
   * 認可サーバーのメタデータの URL
   * @returns The authorization server metadata or null if not available
   *
   * 認可サーバーのメタデータ。得られなければ null
   */
  static async fetchAuthorizationServerMetadata(
    authServerMetadataUrl: string,
  ): Promise<OAuthAuthorizationServerMetadata | null> {
    try {
      const response = await fetch(authServerMetadataUrl);
      if (!response.ok) {
        return null;
      }
      return (await response.json()) as OAuthAuthorizationServerMetadata;
    } catch (error) {
      debugLogger.debug(
        `Failed to fetch authorization server metadata from ${authServerMetadataUrl}: ${getErrorMessage(error)}`,
      );
      return null;
    }
  }

  /**
   * Convert authorization server metadata to OAuth configuration.
   *
   *
   * 日本語
   * 認可サーバーのメタデータを OAuth 設定に変換します。
   * @param metadata The authorization server metadata
   *
   * 認可サーバーのメタデータ
   * @returns The OAuth configuration
   *
   * OAuth の設定
   */
  static metadataToOAuthConfig(
    metadata: OAuthAuthorizationServerMetadata,
  ): MCPOAuthConfig {
    return {
      authorizationUrl: metadata.authorization_endpoint,
      tokenUrl: metadata.token_endpoint,
      scopes: metadata.scopes_supported || [],
      registrationUrl: metadata.registration_endpoint,
    };
  }

  /**
   * Discover Oauth Authorization server metadata given an Auth server URL, by
   * trying the standard well-known endpoints.
   *
   *
   * 日本語
   * 認可サーバーの URL に対して標準の well-known エンドポイントを試し、OAuth 認可サーバーのメタデータを検出します。
   * @param authServerUrl The authorization server URL
   *
   * 認可サーバーの URL
   * @returns The authorization server metadata or null if not found
   *
   * 認可サーバーのメタデータ。見つからなければ null
   */
  static async discoverAuthorizationServerMetadata(
    authServerUrl: string,
  ): Promise<OAuthAuthorizationServerMetadata | null> {
    const authServerUrlObj = new URL(authServerUrl);
    const base = `${authServerUrlObj.protocol}//${authServerUrlObj.host}`;

    const endpointsToTry: string[] = [];

    // With issuer URLs with path components, try the following well-known
    // endpoints in order:
    //
    // 日本語
    // 発行者の URL にパスがある場合は、
    // 次の順番で well-known エンドポイントを試します。
    if (authServerUrlObj.pathname !== '/') {
      // 1. OAuth 2.0 Authorization Server Metadata with path insertion
      //
      // 日本語
      // 1. パスを挿入した OAuth 2.0 認可サーバーのメタデータ
      endpointsToTry.push(
        new URL(
          `/.well-known/oauth-authorization-server${authServerUrlObj.pathname}`,
          base,
        ).toString(),
      );

      // 2. OpenID Connect Discovery 1.0 with path insertion
      //
      // 日本語
      // 2. パスを挿入した OpenID Connect Discovery 1.0
      endpointsToTry.push(
        new URL(
          `/.well-known/openid-configuration${authServerUrlObj.pathname}`,
          base,
        ).toString(),
      );

      // 3. OpenID Connect Discovery 1.0 with path appending
      //
      // 日本語
      // 3. パスを末尾に追加した OpenID Connect Discovery 1.0
      endpointsToTry.push(
        new URL(
          `${authServerUrlObj.pathname}/.well-known/openid-configuration`,
          base,
        ).toString(),
      );
    }

    // With issuer URLs without path components, and those that failed previous
    // discoveries, try the following well-known endpoints in order:
    //
    // 日本語
    // 発行者の URL にパスがない場合や、前の検出に失敗した場合は、
    // 以下の順に well-known エンドポイントを試します。

    // 1. OAuth 2.0 Authorization Server Metadata
    //
    // 日本語
    // 1. OAuth 2.0 認可サーバーのメタデータ
    endpointsToTry.push(
      new URL('/.well-known/oauth-authorization-server', base).toString(),
    );

    // 2. OpenID Connect Discovery 1.0
    //
    // 日本語
    // 2. OpenID Connect Discovery 1.0 のエンドポイント
    endpointsToTry.push(
      new URL('/.well-known/openid-configuration', base).toString(),
    );

    for (const endpoint of endpointsToTry) {
      const authServerMetadata =
        await this.fetchAuthorizationServerMetadata(endpoint);
      if (authServerMetadata) {
        return authServerMetadata;
      }
    }

    debugLogger.debug(
      `Metadata discovery failed for authorization server ${authServerUrl}`,
    );
    return null;
  }

  /**
   * Discover OAuth configuration using the standard well-known endpoints.
   *
   *
   * 日本語
   * 標準の well-known エンドポイントを使って OAuth 設定を検出します。
   * @param serverUrl The base URL of the server
   *
   * サーバーのベース URL
   * @returns The discovered OAuth configuration or null if not available
   *
   * 検出した OAuth 設定。利用できなければ null
   */
  static async discoverOAuthConfig(
    serverUrl: string,
  ): Promise<MCPOAuthConfig | null> {
    try {
      // First try standard root-based discovery
      //
      // 日本語
      // 先に、ルートを基準にした標準の検出手順を試します。
      const wellKnownUrls = this.buildWellKnownUrls(serverUrl, false);

      // Try to get the protected resource metadata at root
      //
      // 日本語
      // ルートで保護されたリソースのメタデータの取得を試みます。
      let resourceMetadata = await this.fetchProtectedResourceMetadata(
        wellKnownUrls.protectedResource,
      );

      // If root discovery fails and we have a path, try path-based discovery
      //
      // 日本語
      // ルートで検出できず、URL にパスがある場合は、そのパスを使った検出を試みます。
      if (!resourceMetadata) {
        const url = new URL(serverUrl);
        if (url.pathname && url.pathname !== '/') {
          const pathBasedUrls = this.buildWellKnownUrls(serverUrl, true);
          resourceMetadata = await this.fetchProtectedResourceMetadata(
            pathBasedUrls.protectedResource,
          );
        }
      }

      if (resourceMetadata?.authorization_servers?.length) {
        // Use the first authorization server
        //
        // 日本語
        // 最初の認可サーバーを使用します。
        const authServerUrl = resourceMetadata.authorization_servers[0];
        const authServerMetadata =
          await this.discoverAuthorizationServerMetadata(authServerUrl);

        if (authServerMetadata) {
          const config = this.metadataToOAuthConfig(authServerMetadata);
          // Merge scopes from protected resource metadata (RFC 9728)
          // Protected resource scopes take precedence as they define the specific access requirements
          //
          // 日本語
          // 保護されたリソースのメタデータからスコープをマージします（RFC 9728）。
          // 具体的なアクセス要件を定めるのは保護されたリソースなので、そのスコープを優先します。
          if (resourceMetadata.scopes_supported?.length) {
            config.scopes = resourceMetadata.scopes_supported;
          }
          if (authServerMetadata.registration_endpoint) {
            debugLogger.debug(
              `Dynamic client registration is supported at: ${authServerMetadata.registration_endpoint}`,
            );
          }
          return config;
        }
      }

      // Fallback: try well-known endpoints at the base URL
      //
      // 日本語
      // フォールバックとして、ベース URL の well-known エンドポイントを試します。
      debugLogger.debug(`Trying OAuth discovery fallback at ${serverUrl}`);
      const authServerMetadata =
        await this.discoverAuthorizationServerMetadata(serverUrl);

      if (authServerMetadata) {
        const config = this.metadataToOAuthConfig(authServerMetadata);
        if (authServerMetadata.registration_endpoint) {
          debugLogger.debug(
            `Dynamic client registration is supported at: ${authServerMetadata.registration_endpoint}`,
          );
        }
        return config;
      }

      return null;
    } catch (error) {
      debugLogger.debug(
        `Failed to discover OAuth configuration: ${getErrorMessage(error)}`,
      );
      return null;
    }
  }

  /**
   * Parse WWW-Authenticate header to extract OAuth information.
   *
   *
   * 日本語
   * WWW-Authenticate ヘッダーを解析し、OAuth の情報を取り出します。
   * @param header The WWW-Authenticate header value
   *
   * WWW-Authenticate ヘッダーの値
   * @returns The resource metadata URI if found
   *
   * 見つかった場合はリソースメタデータの URI
   */
  static parseWWWAuthenticateHeader(header: string): string | null {
    for (const rawParam of splitAuthParams(header)) {
      const resourceMetadata = parseResourceMetadataParam(rawParam);
      if (resourceMetadata !== null) {
        return resourceMetadata;
      }
    }
    return null;
  }

  /**
   * Discover OAuth configuration from WWW-Authenticate header.
   *
   *
   * 日本語
   * WWW-Authenticate ヘッダーから OAuth の設定を検出します。
   * @param wwwAuthenticate The WWW-Authenticate header value
   *
   * WWW-Authenticate ヘッダーの値
   * @returns The discovered OAuth configuration or null if not available
   *
   * 検出した OAuth 設定。利用できなければ null
   */
  static async discoverOAuthFromWWWAuthenticate(
    wwwAuthenticate: string,
  ): Promise<MCPOAuthConfig | null> {
    const resourceMetadataUri =
      this.parseWWWAuthenticateHeader(wwwAuthenticate);
    if (!resourceMetadataUri) {
      return null;
    }

    const resourceMetadata =
      await this.fetchProtectedResourceMetadata(resourceMetadataUri);
    if (!resourceMetadata?.authorization_servers?.length) {
      return null;
    }

    const authServerUrl = resourceMetadata.authorization_servers[0];
    const authServerMetadata =
      await this.discoverAuthorizationServerMetadata(authServerUrl);

    if (authServerMetadata) {
      const config = this.metadataToOAuthConfig(authServerMetadata);
      // Merge scopes from protected resource metadata (RFC 9728)
      // Protected resource scopes take precedence as they define the specific access requirements
      //
      // 日本語
      // 保護されたリソースのメタデータからスコープをマージします（RFC 9728）。
      // 具体的なアクセス要件を定めるのは保護されたリソースなので、そのスコープを優先します。
      if (resourceMetadata.scopes_supported?.length) {
        config.scopes = resourceMetadata.scopes_supported;
      }
      return config;
    }

    return null;
  }

  /**
   * Extract base URL from an MCP server URL.
   *
   *
   * 日本語
   * MCP サーバーの URL からベース URL を取り出します。
   * @param mcpServerUrl The MCP server URL
   *
   * MCP サーバーの URL
   * @returns The base URL
   *
   * ベース URL
   */
  static extractBaseUrl(mcpServerUrl: string): string {
    const serverUrl = new URL(mcpServerUrl);
    return `${serverUrl.protocol}//${serverUrl.host}`;
  }

  /**
   * Check if a URL is an SSE endpoint.
   *
   *
   * 日本語
   * URL が SSE エンドポイントかを確認します。
   * @param url The URL to check
   *
   * 確認する URL
   * @returns True if the URL appears to be an SSE endpoint
   *
   * SSE エンドポイントと判断した場合は true
   */
  static isSSEEndpoint(url: string): boolean {
    return url.includes('/sse') || !url.includes('/mcp');
  }

  /**
   * Build a resource parameter for OAuth requests.
   *
   * Per MCP spec and RFC 8707, the resource parameter MUST be the
   * canonical URI of the MCP server. Clients SHOULD provide the most
   * specific URI they can. The URI MUST NOT include a fragment and
   * SHOULD NOT include a query component.
   *
   *
   * 日本語
   * OAuth リクエスト用の resource パラメーターを組み立てます。
   * MCP の仕様と RFC 8707 では、resource は MCP サーバーの正規 URI である必要があります。クライアントは可能な限り具体的な URI を指定します。URI にフラグメントを含めてはいけません。クエリも含めないことが推奨されます。
   * @param endpointUrl The MCP server endpoint URL
   *
   * MCP サーバーのエンドポイントの URL
   * @returns The canonical resource URI
   *
   * 正規化されたリソースの URI
   */
  static buildResourceParameter(endpointUrl: string): string {
    const url = new URL(endpointUrl);
    // Build canonical URI: scheme + host + path (no query, no fragment)
    // per RFC 8707 Section 2 and MCP spec Resource Parameter Implementation
    //
    // 日本語
    // スキーム、ホスト、パスから正規 URI を組み立てます。クエリとフラグメントは含めません。
    // RFC 8707 の第2節と MCP 仕様の Resource Parameter Implementation に従います。
    const path = url.pathname === '/' ? '' : url.pathname;
    let canonical = `${url.protocol}//${url.host}${path}`;
    // Remove trailing slash from non-root paths for consistency
    // (MCP spec recommends form without trailing slash)
    //
    // 日本語
    // 表記を揃えるため、ルート以外のパスでは末尾のスラッシュを取り除きます。
    // MCP の仕様は、末尾にスラッシュを付けない形式を推奨しています。
    if (canonical.endsWith('/') && path !== '') {
      canonical = canonical.slice(0, -1);
    }
    return canonical;
  }
}
