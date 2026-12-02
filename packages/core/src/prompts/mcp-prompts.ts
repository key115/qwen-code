/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import type { DiscoveredMCPPrompt } from '../tools/mcp-client.js';

// 【補足】このファイルの役割: 指定した MCP サーバーが提供するプロンプト（MCP の prompts 機能）一覧を取り出す小さなヘルパー。
// packages/cli/src/services/McpPromptLoader.ts から呼ばれ、MCP プロンプトをスラッシュコマンドとして登録するのに使われる。
// プロンプトレジストリが未初期化の場合は空配列を返す（呼び出し側で null チェック不要にするため）。
export function getMCPServerPrompts(
  config: Config,
  serverName: string,
): DiscoveredMCPPrompt[] {
  const promptRegistry = config.getPromptRegistry();
  if (!promptRegistry) {
    return [];
  }
  return promptRegistry.getPromptsByServer(serverName);
}
