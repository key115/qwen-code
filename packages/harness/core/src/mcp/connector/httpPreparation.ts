/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Shared setup for every URL-based transport, so the HTTP and WebSocket
// connectors do not have to import each other.
//
// 日本語
// URL ベースのすべての transport に共通する準備処理。これを独立させることで、HTTP コネクターと
// WebSocket コネクターが互いを import せずに済む。
//
// 【補足】このファイルの役割: prepareHttpConnection() を提供する。呼び出し元は
// httpConnector.ts の HttpMcpConnector.connect() と websocketConnector.ts。
// 戻り値（McpPreparedHttpConnection）は transport/url.ts の createUrlTransport() に渡され、
// 実際の HTTP/SSE/WebSocket transport の生成に使われる。

import type { OAuthClientProvider  } from '@modelcontextprotocol/client';
import type { MCPServerConfig } from '../mcpServerConfig.js';
import { McpOAuthTokenProvider } from './oauth/token-provider.js';
import { MCPOAuthTokenStorage } from '../oauth-token-storage.js';
import { runLogger } from '../../utils/runLogger.js';
import { expandMcpEnvVars } from '../mcpEnvExpansion.js';
import { getMcpHeadersFromHelper } from './transport/headers-helper.js';
import {
  createMcpTransportFetch,
  createTransportRequestInit,
  getPluginEnvironment,
  hasStaticAuthorization,
} from './transport/support.js';
import type {
  McpConnectRequest,
  McpConnectorContext,
  McpPreparedHttpConnection,
} from './types.js';

// 【補足】接続準備の手順:
// 1. url / httpUrl 中の `${VAR}` を環境変数（プラグイン固有の環境変数で上書き）で展開する。
// 2. headersHelper（設定で指定する外部コマンド）を実行して動的ヘッダーを得る。
// 3. Authorization ヘッダーが静的に指定されていれば、それが認証のすべてなので OAuth は使わない。
// 4. そうでなければ、保存済み OAuth トークンを読む McpOAuthTokenProvider を用意する
//    （トークンが無ければ認証が必要な旨の診断メッセージを出す）。
// 5. 展開済み設定と transport オプション（リクエスト設定・authProvider・fetch）を返す。
// 各段階の後で ctx.signal?.throwIfAborted() を呼び、キャンセルされていれば早めに打ち切る。
export async function prepareHttpConnection(
  request: McpConnectRequest,
  ctx: McpConnectorContext,
): Promise<McpPreparedHttpConnection> {
  ctx.signal?.throwIfAborted();
  const { serverName, config } = request;
  const pluginEnv = getPluginEnvironment(config.plugin);
  const urlExpansionEnv = { ...process.env, ...pluginEnv };
  const expandedUrl = config.url
    ? expandMcpEnvVars(config.url, urlExpansionEnv)
    : undefined;
  const expandedHttpUrl = config.httpUrl
    ? expandMcpEnvVars(config.httpUrl, urlExpansionEnv)
    : undefined;
  // 【補足】Object.assign で元の config を変更せずにコピーを作り、展開できた URL だけを上書きする。
  const expandedConfig: MCPServerConfig = Object.assign(
    {},
    config,
    expandedUrl !== undefined ? { url: expandedUrl } : {},
    expandedHttpUrl !== undefined ? { httpUrl: expandedHttpUrl } : {},
  );

  const dynamicHeaders =
    (await getMcpHeadersFromHelper(
      serverName,
      expandedConfig,
      ctx.cliConfig,
      ctx.signal,
    )) || {};
  ctx.signal?.throwIfAborted();
  // A static Authorization header is the server's whole sign-in: no stored
  // OAuth token is moved, read, refreshed or injected alongside it.
  // 静的な Authorization ヘッダーがあれば、それがそのサーバーへのサインインのすべてである。
  // 保存済みの OAuth トークンを移動・読み取り・更新したり、併せて送ったりはしない。
  const staticAuth =
    hasStaticAuthorization(expandedConfig.headers) ||
    hasStaticAuthorization(dynamicHeaders);

  let authProvider: OAuthClientProvider | undefined;
  if (!staticAuth) {
    // Connecting is where credentials stored the old way move to this
    // server's key; reads elsewhere only look. Static credentials never
    // read or move stored OAuth ones.
    // 古い方式で保存された資格情報を、このサーバーのキーへ移す（移行する）のは接続時だけで、
    // 他の箇所での読み取りは参照するだけ。静的な資格情報が使われる場合は、保存済みの OAuth
    // 資格情報を読むことも移すこともしない。
    const tokenStorage = MCPOAuthTokenStorage.forServer(serverName, config);
    await tokenStorage.adoptLegacy();

    if (expandedConfig.oauth?.enabled) {
      // A dynamic provider lets the SDK transport refresh tokens per
      // request, so a token expiring mid-session does not fail the call.
      // 動的なプロバイダーを使うと SDK の transport がリクエストごとにトークンを更新できるので、
      // セッション途中でトークンの期限が切れても呼び出しが失敗しない。
      const tokenProvider = new McpOAuthTokenProvider(
        serverName,
        expandedConfig.oauth,
        tokenStorage,
        ctx.signal,
      );
      const initialToken = await tokenProvider.tokens();
      if (initialToken) {
        authProvider = tokenProvider;
      } else {
        ctx.cliConfig.emitMcpDiagnostic(
          'info',
          `MCP server '${serverName}' requires authentication.`,
          undefined,
          serverName,
        );
      }
    } else {
      // Still use a dynamic provider so the SDK transport can handle
      // 401 → token refresh for servers with stored OAuth credentials.
      // （設定で OAuth が有効でなくても）動的プロバイダーを使う。そうすれば、OAuth 資格情報が
      // 保存されているサーバーについて、SDK の transport が 401 → トークン更新を処理できる。
      const tokenProvider = new McpOAuthTokenProvider(
        serverName,
        {},
        tokenStorage,
        ctx.signal,
      );
      const initialToken = await tokenProvider.tokens();
      if (initialToken) {
        runLogger.log(`Found stored OAuth token for server '${serverName}'`);
        authProvider = tokenProvider;
      }
    }
  }

  ctx.signal?.throwIfAborted();
  runLogger.log(
    `[mcp] http prepared server=${serverName} type=${expandedConfig.type ?? 'auto'} oauth=${expandedConfig.oauth?.enabled === true ? 'enabled' : 'off'} authProvider=${authProvider ? 'yes' : 'none'} staticAuth=${staticAuth ? 'yes' : 'no'} dynamicHeaders=${Object.keys(dynamicHeaders).length}`,
  );
  return {
    config: expandedConfig,
    transportOptions: {
      requestInit: createTransportRequestInit(
        config,
        dynamicHeaders,
        ctx.cliConfig.sanitizationConfig,
      ),
      authProvider,
      fetch: createMcpTransportFetch(config),
    },
  };
}
