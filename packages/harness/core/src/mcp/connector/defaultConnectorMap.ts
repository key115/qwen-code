/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: transport 種別ごとの標準コネクターの対応表（Map）を作る。
// 呼び出し元: config/config.ts の createSessionLocalMcpManager()（McpManager に渡す）。
// ホストアプリはこの Map の一部（例: 'http'）を差し替えて、独自のコネクターを組み込める。
import { HttpMcpConnector } from './httpConnector.js';
import { SdkHostedMcpConnector } from './sdkHostedConnector.js';
import { StdioMcpConnector } from './stdioConnector.js';
import { XcodeMcpConnector } from './xcodeConnector.js';
import type { McpConnector, McpConnectorMap } from './types.js';
import type { McpTransportType } from './transportType.js';

/** The connector set of a CLI with no host contribution. （ホスト側からの追加が何もない CLI 用のコネクター一式） */
// 【補足】種別ごとの担当:
// - stdio: ローカルで子プロセスを起動し、標準入出力で通信する
// - xcode: Xcode 用の MCP サーバー向け（中身は stdio コネクターをラップ）
// - http: Streamable HTTP / 旧 SSE（WebSocket もここから委譲）
// - sdk-hosted: SDK 利用側のプロセス内でホストされるサーバー
export function createDefaultMcpConnectorMap(): McpConnectorMap {
  return new Map<McpTransportType, McpConnector>([
    ['stdio', new StdioMcpConnector()],
    ['xcode', new XcodeMcpConnector(new StdioMcpConnector())],
    ['http', new HttpMcpConnector()],
    ['sdk-hosted', new SdkHostedMcpConnector()],
  ]);
}
