/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Xcode の MCP ブリッジ（`xcrun mcpbridge`）用のコネクター。
// transportType.ts の resolveMcpTransportType() が 'xcode' と判定した設定がここに来る。
// 実際の接続は内側のコネクター（defaultConnectorMap.ts では StdioMcpConnector）に任せ、
// 得られたトランスポートを transport/xcode-fix.ts の XcodeMcpBridgeFixTransport で包んで返す。

import { XcodeMcpBridgeFixTransport } from './transport/xcode-fix.js';
import { runLogger } from '../../utils/runLogger.js';
import type {
  McpConnectOutcome,
  McpConnectRequest,
  McpConnector,
  McpConnectorContext,
} from './types.js';

/**
 * Decorates another connector's transport to repair a non-compliant server's
 * responses. Usable on its own in a connector map, or — as the default stdio
 * slot does — selected per config.
 *
 * 日本語
 * 別のコネクターが作ったトランスポートを装飾（デコレート）し、仕様に準拠していないサーバーの
 * レスポンスを補正する。コネクター Map にこれ単体で登録することも、既定の stdio 枠のように
 * 設定ごとに選び分けることもできる。
 *
 * 【補足】`constructor(private readonly inner: McpConnector)` は TypeScript のパラメータプロパティ構文で、
 * 引数を同名の private readonly フィールドとして自動的に宣言・代入する（Java でフィールド宣言と
 * コンストラクタ内の this.inner = inner をまとめて書くのと同じ）。
 */
export class XcodeMcpConnector implements McpConnector {
  constructor(private readonly inner: McpConnector) {}

  async connect(
    request: McpConnectRequest,
    ctx: McpConnectorContext,
  ): Promise<McpConnectOutcome> {
    const { transport } = await this.inner.connect(request, ctx);
    runLogger.log(
      `[mcp] transport selected server=${request.serverName} kind=xcode-bridge`,
    );
    return { transport: new XcodeMcpBridgeFixTransport(transport) };
  }
}
