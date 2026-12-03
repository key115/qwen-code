/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定で `type: 'ws'` を指定した MCP サーバー向けの WebSocket コネクター。
// httpConnector.ts の HttpMcpConnector が `type === 'ws'` のときにこのクラスへ処理を委譲する。
// 接続前の準備（URL・ヘッダー・認証情報の解決）は httpPreparation.ts の prepareHttpConnection() を共用し、
// 実際の WebSocket 通信は transport/websocket.ts の WebSocketClientTransport が担う。

import { WebSocketClientTransport } from './transport/websocket.js';
import { prepareHttpConnection } from './httpPreparation.js';
import { runLogger } from '../../utils/runLogger.js';
import type {
  McpConnectOutcome,
  McpConnectRequest,
  McpConnector,
  McpConnectorContext,
} from './types.js';

/**
 * WebSocket connector. Not one of the two transports the MCP specification
 * defines, kept for configs that already use `type: 'ws'`. Shares the HTTP
 * preparation and only differs in how headers reach the transport, since a
 * WebSocket handshake takes a plain header map rather than a `RequestInit`.
 *
 * 日本語
 * WebSocket コネクター。MCP 仕様が定める 2 つのトランスポート（stdio と Streamable HTTP）には含まれないが、
 * すでに `type: 'ws'` を使っている設定のために残している。HTTP 用の準備処理を共用し、
 * ヘッダーをトランスポートへ渡す方法だけが異なる。WebSocket のハンドシェイクは `RequestInit`
 * （fetch のオプション）ではなく、単純なヘッダーの Map を受け取るためである。
 */
export class WebsocketMcpConnector implements McpConnector {
  async connect(
    request: McpConnectRequest,
    ctx: McpConnectorContext,
  ): Promise<McpConnectOutcome> {
    // 【補足】処理の流れ:
    // 1. HTTP と同じ準備処理で最終的な設定と fetch 用オプション（requestInit）を得る
    // 2. requestInit からヘッダーを取り出して普通のオブジェクトに変換する
    // 3. ログには describeUrl() でクエリ等を落とした URL だけを出す（認証情報の漏えい防止）
    // 4. WebSocketClientTransport を生成して返す（実際の接続開始は呼び出し側の Client.connect() 時）
    // `prepared.config.url!` の `!` は「null/undefined ではない」とコンパイラに伝える非 null アサーション。
    const prepared = await prepareHttpConnection(request, ctx);
    const headers = extractHeaders(prepared.transportOptions.requestInit);
    runLogger.log(
      `[mcp] transport selected server=${request.serverName} kind=websocket endpoint=${describeUrl(prepared.config.url!)}`,
    );
    return {
      transport: new WebSocketClientTransport(
        new URL(prepared.config.url!),
        headers && Object.keys(headers).length > 0 ? { headers } : {},
      ),
    };
  }
}

// 【補足】fetch の `headers` は Headers オブジェクト / [キー, 値] の配列 / 普通のオブジェクト の 3 形式を
// 取りうる（TypeScript の HeadersInit 型）。どの形式でも `{ [ヘッダー名]: 値 }` のオブジェクトに揃える。
function extractHeaders(
  requestInit: RequestInit | undefined,
): Record<string, string> | undefined {
  const raw = requestInit?.headers;
  if (!raw) return undefined;
  const headers: Record<string, string> = {};
  if (raw instanceof Headers) {
    raw.forEach((value, key) => {
      headers[key] = value;
    });
  } else if (Array.isArray(raw)) {
    for (const [key, value] of raw) {
      headers[key] = value;
    }
  } else {
    Object.assign(headers, raw);
  }
  return headers;
}

/** Endpoint without query/fragment: they can carry credentials. */
// （クエリ文字列とフラグメントを除いたエンドポイント。そこには認証情報が含まれうるため、ログに出さない）
function describeUrl(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return '<invalid-url>';
  }
}
