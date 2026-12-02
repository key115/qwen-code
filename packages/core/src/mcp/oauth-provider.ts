/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as http from 'node:http';
import * as crypto from 'node:crypto';
import { URL } from 'node:url';
import type { EventEmitter } from 'node:events';
import { openBrowserSecurely } from '../utils/secure-browser-launcher.js';
import type { OAuthToken } from './token-storage/types.js';
import { MCPOAuthTokenStorage } from './oauth-token-storage.js';
import { getErrorMessage } from '../utils/errors.js';
import { OAuthUtils } from './oauth-utils.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  MCP_OAUTH_CLIENT_NAME,
  OAUTH_REDIRECT_PORT,
  OAUTH_REDIRECT_PATH,
} from './constants.js';

export const OAUTH_DISPLAY_MESSAGE_EVENT = 'oauth-display-message' as const;
export const OAUTH_AUTH_URL_EVENT = 'oauth-auth-url' as const;

/**
 * Structured display message for i18n support.
 * The `key` is the i18n translation key (English text as key).
 * The `params` are optional interpolation parameters.
 *
 * 日本語
 * 国際化に対応する構造化された表示メッセージです。`key` は i18n の翻訳キーで、英語のテキストを使います。`params` は任意の差し込みパラメーターです。
 */
export interface OAuthDisplayMessage {
  key: string;
  params?: Record<string, string>;
}

/** Payload type for OAuth display message events: structured i18n message or plain string. （OAuth の表示メッセージイベントのペイロード型です。構造化された i18n メッセージまたは通常の文字列です。） */
export type OAuthDisplayPayload = string | OAuthDisplayMessage;

const debugLogger = createDebugLogger('MCP_OAUTH');

// Module-level reference to the active OAuth callback server.
// This ensures that if a new authentication is started before the previous one
// finishes (e.g. user navigated back and re-entered), the old server is closed
// first to avoid EADDRINUSE errors.
//
// 日本語
// 稼働中の OAuth コールバックサーバーを参照するモジュール単位の変数です。
// たとえばユーザーが戻って入り直すなど、以前の認証が終わる前に新しい認証を開始すると、
// 古いサーバーを先に閉じて、
// EADDRINUSE エラーを防ぎます。
let activeCallbackServer: http.Server | null = null;
let activeCallbackTimeout: ReturnType<typeof setTimeout> | null = null;

/**
 * OAuth configuration for an MCP server.
 *
 * 日本語
 * MCP サーバーの OAuth 設定です。
 */
export interface MCPOAuthConfig {
  enabled?: boolean; // Whether OAuth is enabled for this server（このサーバーで OAuth を有効にするかどうか）
  clientId?: string;
  clientSecret?: string;
  authorizationUrl?: string;
  tokenUrl?: string;
  scopes?: string[];
  audiences?: string[];
  redirectUri?: string;
  tokenParamName?: string; // For SSE connections, specifies the query parameter name for the token（SSE 接続でトークンを渡すクエリパラメーターの名前）
  registrationUrl?: string;
}

/**
 * OAuth authorization response.
 *
 * 日本語
 * OAuth の認可応答です。
 */
export interface OAuthAuthorizationResponse {
  code: string;
  state: string;
}

/**
 * OAuth token response from the authorization server.
 *
 * 日本語
 * 認可サーバーからの OAuth トークン応答です。
 */
export interface OAuthTokenResponse {
  access_token: string;
  token_type: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
}

function parseExpiresIn(value: unknown): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }

  const seconds =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value.trim())
        ? Number(value.trim())
        : NaN;

  if (!Number.isSafeInteger(seconds) || seconds < 0) {
    throw new Error(`Invalid expires_in value: ${String(value)}`);
  }

  return seconds;
}

function normalizeTokenResponse(
  response: OAuthTokenResponse,
): OAuthTokenResponse {
  return {
    ...response,
    expires_in: parseExpiresIn(response.expires_in),
  };
}

/**
 * Dynamic client registration request.
 *
 * 日本語
 * 動的クライアント登録のリクエストです。
 */
export interface OAuthClientRegistrationRequest {
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: string;
  code_challenge_method?: string[];
  scope?: string;
}

/**
 * Dynamic client registration response.
 *
 * 日本語
 * 動的クライアント登録の応答です。
 */
export interface OAuthClientRegistrationResponse {
  client_id: string;
  client_secret?: string;
  client_id_issued_at?: number;
  client_secret_expires_at?: number;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: string;
  code_challenge_method?: string[];
  scope?: string;
}

/**
 * PKCE (Proof Key for Code Exchange) parameters.
 *
 * 日本語
 * PKCE（Proof Key for Code Exchange）のパラメーターです。
 */
interface PKCEParams {
  codeVerifier: string;
  codeChallenge: string;
  state: string;
}

const HTTP_OK = 200;

/**
 * Provider for handling OAuth authentication for MCP servers.
 *
 * 日本語
 * MCP サーバーの OAuth 認証を扱うプロバイダーです。
 */
export class MCPOAuthProvider {
  private readonly tokenStorage: MCPOAuthTokenStorage;

  constructor(tokenStorage: MCPOAuthTokenStorage = new MCPOAuthTokenStorage()) {
    this.tokenStorage = tokenStorage;
  }

  /**
   * Register a client dynamically with the OAuth server.
   *
   *
   * 日本語
   * クライアントを OAuth サーバーへ動的に登録します。
   * @param registrationUrl The client registration endpoint URL
   *
   * クライアント登録エンドポイントの URL
   * @param config OAuth configuration
   *
   * OAuth の設定
   * @returns The registered client information
   *
   * 登録されたクライアントの情報
   */
  private async registerClient(
    registrationUrl: string,
    config: MCPOAuthConfig,
  ): Promise<OAuthClientRegistrationResponse> {
    const redirectUri =
      config.redirectUri ||
      `http://localhost:${OAUTH_REDIRECT_PORT}${OAUTH_REDIRECT_PATH}`;

    const registrationRequest: OAuthClientRegistrationRequest = {
      client_name: MCP_OAUTH_CLIENT_NAME,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none', // Public client（パブリッククライアント）
      code_challenge_method: ['S256'],
      scope: config.scopes?.join(' ') || '',
    };

    const response = await fetch(registrationUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(registrationRequest),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Client registration failed: ${response.status} ${response.statusText} - ${errorText}`,
      );
    }

    return (await response.json()) as OAuthClientRegistrationResponse;
  }

  /**
   * Discover OAuth configuration from an MCP server URL.
   *
   *
   * 日本語
   * MCP サーバーの URL から OAuth 設定を検出します。
   * @param mcpServerUrl The MCP server URL
   *
   * MCP サーバーの URL
   * @returns OAuth configuration if discovered, null otherwise
   *
   * 見つかった OAuth 設定。見つからなければ null
   */
  private async discoverOAuthFromMCPServer(
    mcpServerUrl: string,
  ): Promise<MCPOAuthConfig | null> {
    // Use the full URL with path preserved for OAuth discovery
    //
    // 日本語
    // OAuth 設定の検出では、パスを含めた URL 全体を使います。
    return OAuthUtils.discoverOAuthConfig(mcpServerUrl);
  }

  /**
   * Generate PKCE parameters for OAuth flow.
   *
   *
   * 日本語
   * OAuth フロー用の PKCE パラメーターを生成します。
   * @returns PKCE parameters including code verifier, challenge, and state
   *
   * コード検証子、チャレンジ、state を含む PKCE パラメーター
   */
  private generatePKCEParams(): PKCEParams {
    // Generate code verifier (43-128 characters)
    //
    // 日本語
    // コード検証子を43〜128文字で生成します。
    const codeVerifier = crypto.randomBytes(32).toString('base64url');

    // Generate code challenge using SHA256
    //
    // 日本語
    // SHA256 を使ってコードチャレンジを生成します。
    const codeChallenge = crypto
      .createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');

    // Generate state for CSRF protection
    //
    // 日本語
    // CSRF を防ぐ state を生成します。
    const state = crypto.randomBytes(16).toString('base64url');

    return { codeVerifier, codeChallenge, state };
  }

  /**
   * Start a local HTTP server to handle OAuth callback.
   *
   *
   * 日本語
   * OAuth コールバックを処理するローカル HTTP サーバーを起動します。
   * @param expectedState The state parameter to validate
   *
   * 検証する state パラメーター
   * @returns Promise that resolves with the authorization code
   *
   * 認可コードで解決する Promise
   */
  private async startCallbackServer(
    expectedState: string,
  ): Promise<OAuthAuthorizationResponse> {
    // Close any previously active callback server to avoid EADDRINUSE
    //
    // 日本語
    // EADDRINUSE を防ぐため、以前の稼働中のコールバックサーバーがあれば閉じます。
    if (activeCallbackServer) {
      try {
        activeCallbackServer.close();
      } catch {
        // Ignore errors when closing stale server
        //
        // 日本語
        // 古いサーバーを閉じる際のエラーは無視します。
      }
      activeCallbackServer = null;
    }
    if (activeCallbackTimeout) {
      clearTimeout(activeCallbackTimeout);
      activeCallbackTimeout = null;
    }

    return new Promise((resolve, reject) => {
      const server = http.createServer(
        async (req: http.IncomingMessage, res: http.ServerResponse) => {
          try {
            const url = new URL(
              req.url!,
              `http://localhost:${OAUTH_REDIRECT_PORT}`,
            );

            if (url.pathname !== OAUTH_REDIRECT_PATH) {
              res.writeHead(404);
              res.end('Not found');
              return;
            }

            const code = url.searchParams.get('code');
            const state = url.searchParams.get('state');
            const error = url.searchParams.get('error');

            if (!state || state !== expectedState) {
              res.writeHead(400);
              res.end('Invalid state parameter');
              return;
            }

            if (error) {
              res.writeHead(HTTP_OK, { 'Content-Type': 'text/html' });
              res.end(`
              <html>
                <body>
                  <h1>Authentication Failed</h1>
                  <p>Error: ${(error as string).replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>
                  <p>${((url.searchParams.get('error_description') || '') as string).replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>
                  <p>You can close this window.</p>
                </body>
              </html>
            `);
              activeCallbackServer = null;
              if (activeCallbackTimeout) {
                clearTimeout(activeCallbackTimeout);
                activeCallbackTimeout = null;
              }
              server.close();
              reject(new Error(`OAuth error: ${error}`));
              return;
            }

            if (!code) {
              res.writeHead(400);
              res.end('Missing code parameter');
              return;
            }

            // Send success response to browser
            //
            // 日本語
            // ブラウザーに成功の応答を送ります。
            res.writeHead(HTTP_OK, { 'Content-Type': 'text/html' });
            res.end(`
            <html>
              <body>
                <h1>Authentication Successful!</h1>
                <p>You can close this window and return to Qwen Code.</p>
                <script>window.close();</script>
              </body>
            </html>
          `);

            activeCallbackServer = null;
            if (activeCallbackTimeout) {
              clearTimeout(activeCallbackTimeout);
              activeCallbackTimeout = null;
            }
            server.close();
            resolve({ code, state });
          } catch (error) {
            activeCallbackServer = null;
            if (activeCallbackTimeout) {
              clearTimeout(activeCallbackTimeout);
              activeCallbackTimeout = null;
            }
            server.close();
            reject(error);
          }
        },
      );

      server.on('error', reject);
      server.listen({ port: OAUTH_REDIRECT_PORT, host: '127.0.0.1' }, () => {
        debugLogger.debug(
          `OAuth callback server listening on port ${OAUTH_REDIRECT_PORT}`,
        );
      });

      // Track the active server so it can be cleaned up if a new auth starts
      //
      // 日本語
      // 新しい認証が始まった場合に片付けられるよう、稼働中のサーバーを記録します。
      activeCallbackServer = server;

      // Timeout after 5 minutes
      //
      // 日本語
      // 5分でタイムアウトします。
      activeCallbackTimeout = setTimeout(
        () => {
          activeCallbackServer = null;
          activeCallbackTimeout = null;
          server.close();
          reject(new Error('OAuth callback timeout'));
        },
        5 * 60 * 1000,
      );
    });
  }

  /**
   * Build the authorization URL with PKCE parameters.
   *
   *
   * 日本語
   * PKCE パラメーターを含む認可 URL を組み立てます。
   * @param config OAuth configuration
   *
   * OAuth の設定
   * @param pkceParams PKCE parameters
   *
   * PKCE パラメーター
   * @param mcpServerUrl The MCP server URL to use as the resource parameter
   *
   * resource パラメーターに使う MCP サーバーの URL
   * @returns The authorization URL
   *
   * 認可 URL
   */
  private buildAuthorizationUrl(
    config: MCPOAuthConfig,
    pkceParams: PKCEParams,
    mcpServerUrl?: string,
  ): string {
    const redirectUri =
      config.redirectUri ||
      `http://localhost:${OAUTH_REDIRECT_PORT}${OAUTH_REDIRECT_PATH}`;

    const params = new URLSearchParams({
      client_id: config.clientId!,
      response_type: 'code',
      redirect_uri: redirectUri,
      state: pkceParams.state,
      code_challenge: pkceParams.codeChallenge,
      code_challenge_method: 'S256',
    });

    if (config.scopes && config.scopes.length > 0) {
      params.append('scope', config.scopes.join(' '));
    }

    if (config.audiences && config.audiences.length > 0) {
      params.append('audience', config.audiences.join(' '));
    }

    // Add resource parameter for MCP OAuth spec compliance
    // Only add if we have an MCP server URL (indicates MCP OAuth flow, not standard OAuth)
    //
    // 日本語
    // MCP の OAuth 仕様に準拠するため、resource パラメーターを追加します。
    // MCP サーバーの URL がある場合だけ追加します。標準の OAuth ではなく MCP の OAuth フローであることを示します。
    if (mcpServerUrl) {
      try {
        params.append(
          'resource',
          OAuthUtils.buildResourceParameter(mcpServerUrl),
        );
      } catch (error) {
        debugLogger.warn(
          `Could not add resource parameter: ${getErrorMessage(error)}`,
        );
      }
    }

    const url = new URL(config.authorizationUrl!);
    params.forEach((value, key) => {
      url.searchParams.append(key, value);
    });
    return url.toString();
  }

  /**
   * Exchange authorization code for tokens.
   *
   *
   * 日本語
   * 認可コードをトークンと交換します。
   * @param config OAuth configuration
   *
   * OAuth の設定
   * @param code Authorization code
   *
   * 認可コード
   * @param codeVerifier PKCE code verifier
   *
   * PKCE のコード検証子
   * @param mcpServerUrl The MCP server URL to use as the resource parameter
   *
   * resource パラメーターに使う MCP サーバーの URL
   * @returns The token response
   *
   * トークン応答
   */
  private async exchangeCodeForToken(
    config: MCPOAuthConfig,
    code: string,
    codeVerifier: string,
    mcpServerUrl?: string,
  ): Promise<OAuthTokenResponse> {
    const redirectUri =
      config.redirectUri ||
      `http://localhost:${OAUTH_REDIRECT_PORT}${OAUTH_REDIRECT_PATH}`;

    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
      client_id: config.clientId!,
    });

    if (config.clientSecret) {
      params.append('client_secret', config.clientSecret);
    }

    if (config.audiences && config.audiences.length > 0) {
      params.append('audience', config.audiences.join(' '));
    }

    // Add resource parameter for MCP OAuth spec compliance
    // Only add if we have an MCP server URL (indicates MCP OAuth flow, not standard OAuth)
    //
    // 日本語
    // MCP の OAuth 仕様に準拠するため、resource パラメーターを追加します。
    // MCP サーバーの URL がある場合だけ追加します。標準の OAuth ではなく MCP の OAuth フローであることを示します。
    if (mcpServerUrl) {
      const resourceUrl = mcpServerUrl;
      try {
        params.append(
          'resource',
          OAuthUtils.buildResourceParameter(resourceUrl),
        );
      } catch (error) {
        debugLogger.warn(
          `Could not add resource parameter: ${getErrorMessage(error)}`,
        );
      }
    }

    const response = await fetch(config.tokenUrl!, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json, application/x-www-form-urlencoded',
      },
      body: params.toString(),
    });

    const responseText = await response.text();
    const contentType = response.headers.get('content-type') || '';

    if (!response.ok) {
      // Try to parse error from form-urlencoded response
      //
      // 日本語
      // form-urlencoded の応答からエラーを読み取ってみます。
      let errorMessage: string | null = null;
      try {
        const errorParams = new URLSearchParams(responseText);
        const error = errorParams.get('error');
        const errorDescription = errorParams.get('error_description');
        if (error) {
          errorMessage = `Token exchange failed: ${error} - ${errorDescription || 'No description'}`;
        }
      } catch {
        // Fall back to raw error
        //
        // 日本語
        // 加工前のエラーにフォールバックします。
      }
      throw new Error(
        errorMessage ||
          `Token exchange failed: ${response.status} - ${responseText}`,
      );
    }

    // Log unexpected content types for debugging
    //
    // 日本語
    // デバッグ用に想定外のコンテンツタイプをログへ記録します。
    if (
      !contentType.includes('application/json') &&
      !contentType.includes('application/x-www-form-urlencoded')
    ) {
      debugLogger.warn(
        `Token endpoint returned unexpected content-type: ${contentType}. ` +
          `Expected application/json or application/x-www-form-urlencoded. ` +
          `Will attempt to parse response.`,
      );
    }

    // Try to parse as JSON first, fall back to form-urlencoded
    //
    // 日本語
    // 先に JSON として読み取り、失敗したら form-urlencoded を試します。
    try {
      return normalizeTokenResponse(
        JSON.parse(responseText) as OAuthTokenResponse,
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith('Invalid expires_in value')
      ) {
        throw error;
      }
      // Parse form-urlencoded response
      //
      // 日本語
      // form-urlencoded の応答を解析します。
      const tokenParams = new URLSearchParams(responseText);
      const accessToken = tokenParams.get('access_token');
      const tokenType = tokenParams.get('token_type') || 'Bearer';
      const expiresIn = tokenParams.get('expires_in');
      const refreshToken = tokenParams.get('refresh_token');
      const scope = tokenParams.get('scope');

      if (!accessToken) {
        // Check for error in response
        //
        // 日本語
        // 応答にエラーが含まれるか確認します。
        const error = tokenParams.get('error');
        const errorDescription = tokenParams.get('error_description');
        throw new Error(
          `Token exchange failed: ${error || 'no_access_token'} - ${errorDescription || responseText}`,
        );
      }

      return {
        access_token: accessToken,
        token_type: tokenType,
        expires_in: parseExpiresIn(expiresIn),
        refresh_token: refreshToken || undefined,
        scope: scope || undefined,
      } as OAuthTokenResponse;
    }
  }

  /**
   * Refresh an access token using a refresh token.
   *
   *
   * 日本語
   * リフレッシュトークンでアクセストークンを更新します。
   * @param config OAuth configuration
   *
   * OAuth の設定
   * @param refreshToken The refresh token
   *
   * リフレッシュトークン
   * @param tokenUrl The token endpoint URL
   *
   * トークンエンドポイントの URL
   * @param mcpServerUrl The MCP server URL to use as the resource parameter
   *
   * resource パラメーターに使う MCP サーバーの URL
   * @returns The new token response
   *
   * 新しいトークン応答
   */
  async refreshAccessToken(
    config: MCPOAuthConfig,
    refreshToken: string,
    tokenUrl: string,
    mcpServerUrl?: string,
  ): Promise<OAuthTokenResponse> {
    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: config.clientId!,
    });

    if (config.clientSecret) {
      params.append('client_secret', config.clientSecret);
    }

    if (config.scopes && config.scopes.length > 0) {
      params.append('scope', config.scopes.join(' '));
    }

    if (config.audiences && config.audiences.length > 0) {
      params.append('audience', config.audiences.join(' '));
    }

    // Add resource parameter for MCP OAuth spec compliance
    // Only add if we have an MCP server URL (indicates MCP OAuth flow, not standard OAuth)
    //
    // 日本語
    // MCP の OAuth 仕様に準拠するため、resource パラメーターを追加します。
    // MCP サーバーの URL がある場合だけ追加します。標準の OAuth ではなく MCP の OAuth フローであることを示します。
    if (mcpServerUrl) {
      try {
        params.append(
          'resource',
          OAuthUtils.buildResourceParameter(mcpServerUrl),
        );
      } catch (error) {
        debugLogger.warn(
          `Could not add resource parameter: ${getErrorMessage(error)}`,
        );
      }
    }

    const response = await fetch(tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json, application/x-www-form-urlencoded',
      },
      body: params.toString(),
    });

    const responseText = await response.text();
    const contentType = response.headers.get('content-type') || '';

    if (!response.ok) {
      // Try to parse error from form-urlencoded response
      //
      // 日本語
      // form-urlencoded の応答からエラーを読み取ってみます。
      let errorMessage: string | null = null;
      try {
        const errorParams = new URLSearchParams(responseText);
        const error = errorParams.get('error');
        const errorDescription = errorParams.get('error_description');
        if (error) {
          errorMessage = `Token refresh failed: ${error} - ${errorDescription || 'No description'}`;
        }
      } catch {
        // Fall back to raw error
        //
        // 日本語
        // 加工前のエラーにフォールバックします。
      }
      throw new Error(
        errorMessage ||
          `Token refresh failed: ${response.status} - ${responseText}`,
      );
    }

    // Log unexpected content types for debugging
    //
    // 日本語
    // デバッグ用に想定外のコンテンツタイプをログへ記録します。
    if (
      !contentType.includes('application/json') &&
      !contentType.includes('application/x-www-form-urlencoded')
    ) {
      debugLogger.warn(
        `Token refresh endpoint returned unexpected content-type: ${contentType}. ` +
          `Expected application/json or application/x-www-form-urlencoded. ` +
          `Will attempt to parse response.`,
      );
    }

    // Try to parse as JSON first, fall back to form-urlencoded
    //
    // 日本語
    // 先に JSON として読み取り、失敗したら form-urlencoded を試します。
    try {
      return normalizeTokenResponse(
        JSON.parse(responseText) as OAuthTokenResponse,
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith('Invalid expires_in value')
      ) {
        throw error;
      }
      // Parse form-urlencoded response
      //
      // 日本語
      // form-urlencoded の応答を解析します。
      const tokenParams = new URLSearchParams(responseText);
      const accessToken = tokenParams.get('access_token');
      const tokenType = tokenParams.get('token_type') || 'Bearer';
      const expiresIn = tokenParams.get('expires_in');
      const refreshToken = tokenParams.get('refresh_token');
      const scope = tokenParams.get('scope');

      if (!accessToken) {
        // Check for error in response
        //
        // 日本語
        // 応答にエラーが含まれるか確認します。
        const error = tokenParams.get('error');
        const errorDescription = tokenParams.get('error_description');
        throw new Error(
          `Token refresh failed: ${error || 'unknown_error'} - ${errorDescription || responseText}`,
        );
      }

      return {
        access_token: accessToken,
        token_type: tokenType,
        expires_in: parseExpiresIn(expiresIn),
        refresh_token: refreshToken || undefined,
        scope: scope || undefined,
      } as OAuthTokenResponse;
    }
  }

  /**
   * Perform the full OAuth authorization code flow with PKCE.
   *
   *
   * 日本語
   * PKCE を使う OAuth 認可コードフロー全体を実行します。
   * @param serverName The name of the MCP server
   *
   * MCP サーバーの名前
   * @param config OAuth configuration
   *
   * OAuth の設定
   * @param mcpServerUrl Optional MCP server URL for OAuth discovery
   *
   * OAuth 設定の検出に使う任意の MCP サーバー URL
   * @param messageHandler Optional handler for displaying user-facing messages
   *
   * ユーザー向けメッセージを表示する任意のハンドラー
   * @returns The obtained OAuth token
   *
   * 取得した OAuth トークン
   */
  async authenticate(
    serverName: string,
    config: MCPOAuthConfig,
    mcpServerUrl?: string,
    events?: EventEmitter,
  ): Promise<OAuthToken> {
    // Helper function to display messages through handler or fallback to debugLogger
    //
    // 日本語
    // ハンドラー経由でメッセージを表示し、なければ debugLogger を使う補助関数です。
    const displayMessage = (message: OAuthDisplayPayload) => {
      if (events) {
        events.emit(OAUTH_DISPLAY_MESSAGE_EVENT, message);
      } else {
        if (typeof message === 'string') {
          debugLogger.info(message);
        } else {
          debugLogger.info(
            `[${message.key}]${message.params ? ` ${JSON.stringify(message.params)}` : ''}`,
          );
        }
      }
    };

    // If no authorization URL is provided, try to discover OAuth configuration
    //
    // 日本語
    // 認可 URL が指定されていなければ、OAuth 設定の検出を試みます。
    if (!config.authorizationUrl && mcpServerUrl) {
      debugLogger.debug(`Starting OAuth for MCP server "${serverName}"…
✓ No authorization URL; using OAuth discovery`);

      // First check if the server requires authentication via WWW-Authenticate header
      //
      // 日本語
      // 最初に WWW-Authenticate ヘッダーで、サーバーが認証を要求するか確認します。
      try {
        const headers: HeadersInit = OAuthUtils.isSSEEndpoint(mcpServerUrl)
          ? { Accept: 'text/event-stream' }
          : { Accept: 'application/json' };

        const response = await fetch(mcpServerUrl, {
          method: 'HEAD',
          headers,
        });

        if (response.status === 401 || response.status === 307) {
          const wwwAuthenticate = response.headers.get('www-authenticate');

          if (wwwAuthenticate) {
            const discoveredConfig =
              await OAuthUtils.discoverOAuthFromWWWAuthenticate(
                wwwAuthenticate,
              );
            if (discoveredConfig) {
              // Merge discovered config with existing config, preserving clientId and clientSecret
              //
              // 日本語
              // 検出した設定と既存の設定をマージします。clientId と clientSecret は維持します。
              config = {
                ...config,
                authorizationUrl: discoveredConfig.authorizationUrl,
                tokenUrl: discoveredConfig.tokenUrl,
                scopes: discoveredConfig.scopes || config.scopes || [],
                registrationUrl:
                  discoveredConfig.registrationUrl ?? config.registrationUrl,
                // Preserve existing client credentials
                //
                // 日本語
                // 既存のクライアント認証情報を維持します。
                clientId: config.clientId,
                clientSecret: config.clientSecret,
              };
            }
          }
        }
      } catch (error) {
        debugLogger.debug(
          `Failed to check endpoint for authentication requirements: ${getErrorMessage(error)}`,
        );
      }

      // If we still don't have OAuth config, try the standard discovery
      //
      // 日本語
      // OAuth 設定がまだなければ、標準の検出手順を試みます。
      if (!config.authorizationUrl) {
        const discoveredConfig =
          await this.discoverOAuthFromMCPServer(mcpServerUrl);
        if (discoveredConfig) {
          // Merge discovered config with existing config, preserving clientId and clientSecret
          //
          // 日本語
          // 検出した設定と既存の設定をマージします。clientId と clientSecret は維持します。
          config = {
            ...config,
            authorizationUrl: discoveredConfig.authorizationUrl,
            tokenUrl: discoveredConfig.tokenUrl,
            scopes: discoveredConfig.scopes || config.scopes || [],
            registrationUrl:
              discoveredConfig.registrationUrl ?? config.registrationUrl,
            // Preserve existing client credentials
            //
            // 日本語
            // 既存のクライアント認証情報を維持します。
            clientId: config.clientId,
            clientSecret: config.clientSecret,
          };
        } else {
          throw new Error(
            'Failed to discover OAuth configuration from MCP server',
          );
        }
      }
    }

    // If no client ID is provided, try dynamic client registration
    //
    // 日本語
    // クライアント ID が指定されていなければ、動的クライアント登録を試みます。
    if (!config.clientId) {
      let registrationUrl = config.registrationUrl;

      // If no registration URL was previously discovered, try to discover it
      //
      // 日本語
      // 登録 URL がまだ見つかっていなければ、検出を試みます。
      if (!registrationUrl) {
        // Extract server URL from authorization URL
        //
        // 日本語
        // 認可 URL からサーバーの URL を取り出します。
        if (!config.authorizationUrl) {
          throw new Error(
            'Cannot perform dynamic registration without authorization URL',
          );
        }

        const authUrl = new URL(config.authorizationUrl);
        const serverUrl = `${authUrl.protocol}//${authUrl.host}`;

        debugLogger.debug('→ Attempting dynamic client registration...');

        // Get the authorization server metadata for registration
        //
        // 日本語
        // 登録に必要な認可サーバーのメタデータを取得します。
        const authServerMetadata =
          await OAuthUtils.discoverAuthorizationServerMetadata(serverUrl);

        if (!authServerMetadata) {
          throw new Error(
            'Failed to fetch authorization server metadata for client registration',
          );
        }
        registrationUrl = authServerMetadata.registration_endpoint;
      }

      // Register client if registration endpoint is available
      //
      // 日本語
      // 登録エンドポイントがあればクライアントを登録します。
      if (registrationUrl) {
        const clientRegistration = await this.registerClient(
          registrationUrl,
          config,
        );

        config.clientId = clientRegistration.client_id;
        if (clientRegistration.client_secret) {
          config.clientSecret = clientRegistration.client_secret;
        }

        debugLogger.debug('✓ Dynamic client registration successful');
      } else {
        throw new Error(
          'No client ID provided and dynamic registration not supported',
        );
      }
    }

    // Validate configuration
    //
    // 日本語
    // 設定を検証します。
    if (!config.clientId || !config.authorizationUrl || !config.tokenUrl) {
      throw new Error(
        'Missing required OAuth configuration after discovery and registration',
      );
    }

    // Generate PKCE parameters
    //
    // 日本語
    // PKCE パラメーターを生成します。
    const pkceParams = this.generatePKCEParams();

    // Build authorization URL
    //
    // 日本語
    // 認可 URL を組み立てます。
    const authUrl = this.buildAuthorizationUrl(
      config,
      pkceParams,
      mcpServerUrl,
    );

    displayMessage({
      key: 'If the browser does not open, copy and paste this URL into your browser:',
    });
    displayMessage({
      key: 'Make sure to copy the COMPLETE URL - it may wrap across multiple lines.',
    });
    if (events) {
      // UI consumers render the URL from this event (as a clickable OSC 8
      // hyperlink). Avoid also pushing the raw URL through displayMessage —
      // hard-wrapping it inside the message list breaks link detection.
      //
      // 日本語
      // UI は、このイベントの URL をクリックできる OSC 8 のハイパーリンクとして描画します。
      // 加工前の URL を displayMessage にも渡すことは避けます。
      // メッセージ一覧で強制的に改行されると、リンクとして認識できなくなるためです。
      events.emit(OAUTH_AUTH_URL_EVENT, authUrl.toString());
    } else {
      displayMessage(`\n${authUrl.toString()}\n`);
    }

    // Start callback server
    //
    // 日本語
    // コールバックサーバーを起動します。
    const callbackPromise = this.startCallbackServer(pkceParams.state);

    // Open browser securely
    //
    // 日本語
    // ブラウザーを安全に開きます。
    try {
      await openBrowserSecurely(authUrl);
    } catch (error) {
      debugLogger.warn(
        `Failed to open browser automatically: ${getErrorMessage(error)}`,
      );
    }

    // Wait for callback
    //
    // 日本語
    // コールバックを待ちます。
    const { code } = await callbackPromise;

    debugLogger.debug(
      '✓ Authorization code received, exchanging for tokens...',
    );

    // Exchange code for tokens
    //
    // 日本語
    // 認可コードをトークンと交換します。
    const tokenResponse = await this.exchangeCodeForToken(
      config,
      code,
      pkceParams.codeVerifier,
      mcpServerUrl,
    );

    // Convert to our token format
    //
    // 日本語
    // この実装が使うトークン形式に変換します。
    if (!tokenResponse.access_token) {
      throw new Error('No access token received from token endpoint');
    }

    const token: OAuthToken = {
      accessToken: tokenResponse.access_token,
      tokenType: tokenResponse.token_type || 'Bearer',
      refreshToken: tokenResponse.refresh_token,
      scope: tokenResponse.scope,
    };

    const expiresIn = parseExpiresIn(tokenResponse.expires_in);
    if (expiresIn !== undefined) {
      token.expiresAt = Date.now() + expiresIn * 1000;
    }

    // Save token
    //
    // 日本語
    // トークンを保存します。
    try {
      await this.tokenStorage.saveToken(
        serverName,
        token,
        config.clientId,
        config.tokenUrl,
        mcpServerUrl,
      );
      debugLogger.debug('✓ Authentication successful! Token saved.');

      // Verify token was saved
      //
      // 日本語
      // トークンが保存されたことを確認します。
      const savedToken = await this.tokenStorage.getCredentials(serverName);
      if (savedToken && savedToken.token && savedToken.token.accessToken) {
        // Avoid leaking token material; log a short SHA-256 fingerprint instead.
        //
        // 日本語
        // トークンの内容を漏らさないよう、短い SHA-256 のフィンガープリントを記録します。
        const tokenFingerprint = crypto
          .createHash('sha256')
          .update(savedToken.token.accessToken)
          .digest('hex')
          .slice(0, 8);
        debugLogger.debug(
          `✓ Token verification successful (fingerprint: ${tokenFingerprint})`,
        );
      } else {
        debugLogger.error(
          'Token verification failed: token not found or invalid after save',
        );
      }
    } catch (saveError) {
      debugLogger.error(`Failed to save token: ${getErrorMessage(saveError)}`);
      throw saveError;
    }

    return token;
  }

  /**
   * Get a valid access token for an MCP server, refreshing if necessary.
   *
   *
   * 日本語
   * MCP サーバーの有効なアクセストークンを取得し、必要であれば更新します。
   * @param serverName The name of the MCP server
   *
   * MCP サーバーの名前
   * @param config OAuth configuration
   *
   * OAuth の設定
   * @returns A valid access token or null if not authenticated
   *
   * 有効なアクセストークン。認証していなければ null
   */
  async getValidToken(
    serverName: string,
    config: MCPOAuthConfig,
  ): Promise<string | null> {
    debugLogger.debug(`Getting valid token for server: ${serverName}`);
    const credentials = await this.tokenStorage.getCredentials(serverName);

    if (!credentials) {
      debugLogger.debug(`No credentials found for server: ${serverName}`);
      return null;
    }

    const { token } = credentials;
    debugLogger.debug(
      `Found token for server: ${serverName}, expired: ${this.tokenStorage.isTokenExpired(token)}`,
    );

    // Check if token is expired
    //
    // 日本語
    // トークンの有効期限が切れているか確認します。
    if (!this.tokenStorage.isTokenExpired(token)) {
      debugLogger.debug(`Returning valid token for server: ${serverName}`);
      return token.accessToken;
    }

    // Try to refresh if we have a refresh token
    //
    // 日本語
    // リフレッシュトークンがあれば、更新を試みます。
    if (token.refreshToken && config.clientId && credentials.tokenUrl) {
      try {
        debugLogger.info(
          `Refreshing expired token for MCP server: ${serverName}`,
        );

        const newTokenResponse = await this.refreshAccessToken(
          config,
          token.refreshToken,
          credentials.tokenUrl,
          credentials.mcpServerUrl,
        );

        // Update stored token
        //
        // 日本語
        // 保存済みのトークンを更新します。
        const newToken: OAuthToken = {
          accessToken: newTokenResponse.access_token,
          tokenType: newTokenResponse.token_type,
          refreshToken: newTokenResponse.refresh_token || token.refreshToken,
          scope: newTokenResponse.scope || token.scope,
        };

        const expiresIn = parseExpiresIn(newTokenResponse.expires_in);
        if (expiresIn !== undefined) {
          newToken.expiresAt = Date.now() + expiresIn * 1000;
        }

        await this.tokenStorage.saveToken(
          serverName,
          newToken,
          config.clientId,
          credentials.tokenUrl,
          credentials.mcpServerUrl,
        );

        return newToken.accessToken;
      } catch (error) {
        debugLogger.error(`Failed to refresh token: ${getErrorMessage(error)}`);
        // Remove invalid token
        //
        // 日本語
        // 無効なトークンを削除します。
        await this.tokenStorage.deleteCredentials(serverName);
      }
    }

    return null;
  }
}
