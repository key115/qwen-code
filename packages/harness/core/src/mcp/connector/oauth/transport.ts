/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Building a transport that already carries an OAuth access token: the retry
// path after a 401, and the SSE variant of it.
//
// 日本語
// OAuth のアクセストークンを最初から載せたトランスポートを作る処理: 401 を受けた後の再試行経路と、
// その SSE 版。
// 【補足】主な呼び出し元は ../httpAuthentication.ts（401 Unauthorized を受けたときに保存済み
// トークンを取り出し、Authorization: Bearer ヘッダー付きのトランスポートで再接続する）。
// トークンの保存・更新は ../../oauth-token-storage.ts と ./provider.ts が担当する。

import { SSEClientTransport, type SSEClientTransportOptions,  } from '@modelcontextprotocol/client';
import type { StreamableHTTPClientTransportOptions  } from '@modelcontextprotocol/client';
import type { Transport  } from '@modelcontextprotocol/client';
import type { MCPServerConfig } from '../../mcpServerConfig.js';
import { MCPOAuthTokenStorage } from '../../oauth-token-storage.js';
import { getMcpErrorMessage } from '../../errors.js';
import type { McpClientContext } from '../../mcpClientContext.js';
import { getMcpHeadersFromHelper } from '../transport/headers-helper.js';
import {
  createMcpTransportFetch,
  createTransportRequestInit,
  hasStaticAuthorization,
} from '../transport/support.js';
import { createUrlTransport } from '../transport/url.js';
import { MCPOAuthProvider } from './provider.js';

/**
 * Create a transport with OAuth token for the given server configuration.
 *
 * @param mcpServerName The name of the MCP server
 * @param mcpServerConfig The MCP server configuration
 * @param accessToken The OAuth access token
 * @param cliConfig The CLI configuration providing sanitization and diagnostic reporting
 * @returns The transport with OAuth token, or null if creation fails
 *
 * 日本語
 * 指定のサーバー設定に対し、OAuth トークン付きのトランスポートを作成する。
 * 【補足】headersHelper の動的ヘッダーを取得し、静的な Authorization ヘッダーが無い場合に限り
 * `Authorization: Bearer <token>` を追加する。トランスポートの種類（HTTP/SSE）は
 * ../transport/url.ts の createUrlTransport() と同じ規則で選ぶ。失敗時は診断を出して null。
 * 引数の訳: mcpServerName = MCP サーバー名、mcpServerConfig = サーバー設定、
 * accessToken = OAuth アクセストークン、cliConfig = サニタイズ設定と診断報告を提供する CLI 設定。
 * 戻り値: OAuth トークン付きトランスポート。作成に失敗したら null。
 */
export async function createTransportWithOAuth(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  accessToken: string,
  cliConfig: McpClientContext,
): Promise<Transport | null> {
  try {
    const dynamicHeaders =
      (await getMcpHeadersFromHelper(
        mcpServerName,
        mcpServerConfig,
        cliConfig,
      )) || {};
    // Never override or join a static Authorization header.
    // 日本語: 静的な Authorization ヘッダーを上書きしたり、連結したりしてはならない。
    const staticAuth =
      hasStaticAuthorization(mcpServerConfig.headers) ||
      hasStaticAuthorization(dynamicHeaders);
    const headers: Record<string, string> = {
      ...dynamicHeaders,
      ...(staticAuth ? {} : { Authorization: `Bearer ${accessToken}` }),
    };
    const transportOptions:
      | StreamableHTTPClientTransportOptions
      | SSEClientTransportOptions = {
      requestInit: createTransportRequestInit(
        mcpServerConfig,
        headers,
        cliConfig.sanitizationConfig,
      ),
      fetch: createMcpTransportFetch(mcpServerConfig),
    };

    return createUrlTransport(mcpServerName, mcpServerConfig, transportOptions);
  } catch (error) {
    cliConfig.emitMcpDiagnostic(
      'error',
      `Failed to create OAuth transport for server '${mcpServerName}': ${getMcpErrorMessage(error)}`,
      error,
      mcpServerName,
    );
    return null;
  }
}

/**
 * Helper function to retrieve a stored OAuth token for an MCP server.
 * Handles token validation and refresh automatically.
 *
 * @param serverName The name of the MCP server
 * @param config The server's config; it decides which credentials are its own
 * @returns The valid access token, or null if no token is stored
 *
 * 日本語
 * MCP サーバー用に保存済みの OAuth トークンを取り出すヘルパー関数。トークンの有効性確認と
 * 更新（refresh）を自動で行う。
 * 引数の訳: serverName = MCP サーバー名、config = サーバー設定（どの認証情報がこのサーバーの
 * ものかを決める）。戻り値: 有効なアクセストークン。保存されていなければ null。
 * 【補足】期限切れならリフレッシュトークンで更新を試みる（./provider.ts の getValidToken()）。
 */
export async function getStoredOAuthToken(
  serverName: string,
  config: MCPServerConfig,
): Promise<string | null> {
  // Static credentials are the whole sign-in; stored OAuth tokens are not
  // read or refreshed for them.
  // 日本語: 静的な認証情報がある場合はそれがサインインのすべてであり、保存済み OAuth トークンは
  // 読み込みも更新もしない。
  if (hasStaticAuthorization(config.headers)) return null;
  const tokenStorage = MCPOAuthTokenStorage.forServer(serverName, config);
  const credentials = await tokenStorage.getCredentials(serverName);
  if (!credentials) return null;

  const authProvider = new MCPOAuthProvider(tokenStorage);
  return authProvider.getValidToken(serverName, {
    // Pass client ID if available
    // 日本語: クライアント ID があれば渡す（トークン更新時に必要）
    clientId: credentials.clientId,
  });
}

/**
 * Helper function to create an SSE transport with optional OAuth authentication.
 *
 * @param config The MCP server configuration
 * @param accessToken Optional OAuth access token for authentication
 * @returns A configured SSE transport ready for connection
 *
 * 日本語
 * OAuth 認証（任意）付きの SSE トランスポートを作るヘルパー関数。
 * 引数の訳: config = MCP サーバー設定、accessToken = 認証用の OAuth アクセストークン（省略可）。
 * 戻り値: 接続準備ができた SSE トランスポート。
 * 【補足】Streamable HTTP で接続できなかった古いサーバー向けの SSE フォールバック時などに使う
 * （../httpAuthentication.ts から呼ばれる）。createTransportWithOAuth() と違い例外は呼び出し元へ伝わる。
 */
export async function createSSETransportWithAuth(
  serverName: string,
  config: MCPServerConfig,
  accessToken?: string | null,
  cliConfig?: McpClientContext,
): Promise<SSEClientTransport> {
  const dynamicHeaders =
    (await getMcpHeadersFromHelper(serverName, config, cliConfig)) || {};
  const staticAuth =
    hasStaticAuthorization(config.headers) ||
    hasStaticAuthorization(dynamicHeaders);
  const headers: Record<string, string> = {
    ...dynamicHeaders,
    ...(accessToken && !staticAuth
      ? { Authorization: `Bearer ${accessToken}` }
      : {}),
  };

  const options: SSEClientTransportOptions = {
    fetch: createMcpTransportFetch(config),
    // Same connection-level construction as every other transport, so
    // host-reserved headers are stripped here too.
    // 日本語: 他のトランスポートと同じ接続レベルの組み立てを使うので、ここでもホスト予約ヘッダーが除去される。
    requestInit: createTransportRequestInit(
      config,
      headers,
      cliConfig?.sanitizationConfig,
    ),
  };

  return new SSEClientTransport(new URL(config.url!), options);
}
