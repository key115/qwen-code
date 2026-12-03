/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP（Model Context Protocol）サーバーが提供する「プロンプト」
// （サーバー側で定義された定型の指示テンプレート）を、サーバー名で取得する小さなヘルパー。
// CLI 側の harness/cli/src/services/McpPromptLoader.ts がこれを使い、MCP プロンプトを
// スラッシュコマンドとして登録する。
import type { Config } from '../config/config.js';
import type { DiscoveredMCPPrompt } from '../mcp/tools/mcp-prompt.js';

/** Prompts discovered for one MCP server in this session. （このセッションで、指定した MCP サーバーから発見されたプロンプト一覧） */
// 【補足】MCP クライアントマネージャーが未初期化（undefined）でも `?.` と `?? []` で空配列を返す。
export function getMCPServerPrompts(
  config: Config,
  serverName: string,
): readonly DiscoveredMCPPrompt[] {
  return config.getMcpClientManager()?.getPromptsByServer(serverName) ?? [];
}
