/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mcp/client ディレクトリの公開窓口（バレルファイル / barrel file）。
// 他のモジュールは './client/index.js' から McpClient や型をまとめて import できる。
// Java のパッケージ公開に近いが、ここで再 export したものだけが外向けの API になる。
// `type McpClientTransportType` の `type` は型だけの再 export（実行時には消える）を意味する。
export * from './types.js';
export {
  inferMcpTransportType,
  McpClient,
  MCPServerStatus,
  type McpClientTransportType,
} from './mcpClient.js';
export * from './progress.js';
