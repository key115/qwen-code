/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Picks the concrete URL transport for an already-prepared connection.
// 日本語: 準備済みの接続に対して、具体的な URL ベースのトランスポートを選ぶ。
// 【補足】このファイルの役割: URL で接続する MCP サーバー（リモートサーバー）の設定から、
// Streamable HTTP か SSE（Server-Sent Events）のどちらのトランスポートを使うかを決めて生成する。
// 呼び出し元は ../httpConnector.ts の createUrlTransport() と、OAuth 認証後の再接続パス（../oauth/transport.ts）。

import { SSEClientTransport  } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport  } from '@modelcontextprotocol/client';
import type { Transport  } from '@modelcontextprotocol/client';
import type { MCPServerConfig } from '../../mcpServerConfig.js';
import { runLogger } from '../../../utils/runLogger.js';
import type { McpUrlTransportOptions } from '../types.js';

/**
 * Picks the concrete URL transport for an already-prepared connection:
 * `httpUrl` wins over `url` for backward compatibility, an explicit `type: 'sse'`
 * picks SSE, and anything else with a `url` defaults to Streamable HTTP.
 *
 * Exported because the OAuth retry path builds its own `transportOptions` (it
 * has a fresh access token to carry) and must still get the same selection
 * rules.
 *
 * 日本語
 * 準備済みの接続に対して具体的な URL トランスポートを選ぶ。後方互換のため `httpUrl` が
 * `url` より優先され、`type: 'sse'` が明示されていれば SSE、それ以外で `url` があれば
 * Streamable HTTP を既定とする。
 *
 * export しているのは、OAuth の再試行パスが自前の `transportOptions`（新しいアクセス
 * トークンを載せたもの）を組み立てつつ、同じ選択ルールを使う必要があるため。
 *
 * 【補足】どの URL も無ければ例外を投げる。
 */
export function createUrlTransport(
  serverName: string,
  config: MCPServerConfig,
  transportOptions: McpUrlTransportOptions,
): Transport {
  if (config.httpUrl) {
    if (config.url) {
      runLogger.warn(
        `MCP server '${serverName}': Both 'httpUrl' and 'url' are configured. ` +
          `Using deprecated 'httpUrl'. Please migrate to 'url' with 'type: "http"'.`,
      );
    }
    runLogger.log(
      `[mcp] transport selected server=${serverName} kind=streamable-http source=httpUrl endpoint=${describeUrl(config.httpUrl)}`,
    );
    return new StreamableHTTPClientTransport(
      new URL(config.httpUrl),
      transportOptions,
    );
  }

  if (config.url && config.type === 'sse') {
    runLogger.log(
      `[mcp] transport selected server=${serverName} kind=sse endpoint=${describeUrl(config.url)}`,
    );
    return new SSEClientTransport(new URL(config.url), transportOptions);
  }

  if (config.url) {
    runLogger.log(
      `[mcp] transport selected server=${serverName} kind=streamable-http endpoint=${describeUrl(config.url)}`,
    );
    return new StreamableHTTPClientTransport(
      new URL(config.url),
      transportOptions,
    );
  }

  throw new Error(`No URL configured for MCP server '${serverName}'`);
}

/** Endpoint without query/fragment: they can carry credentials. （クエリやフラグメントを除いたエンドポイント表記。それらには認証情報が含まれ得るため、ログに出さない） */
function describeUrl(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return '<invalid-url>';
  }
}
