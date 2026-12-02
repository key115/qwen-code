/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Shared command syntax; products can replace actions on their own tree. */
// 日本語訳: 共有のコマンド構文（定義）。製品は自分のコマンドツリー上でアクション（実処理）を差し替えられる。
// 【補足】このファイルの役割: package.json の exports "./plugin-commands" の実体。
// `qwen plugins` / `qwen skills` / `qwen agents` / `qwen mcp` といったサブコマンド（Commander の Command 定義）の
// 生成関数と、MCP サーバー追加（add / add-json）・保存・一覧・取得の部品を公開する。
// `createRemoveCommand as createMcpRemoveCommand` は別名を付けて再エクスポートする構文。
export { createPluginsCommand } from './src/commands/plugins/index.js';
export { createSkillsCommand } from './src/commands/skills/index.js';
export { createAgentsCommand } from './src/commands/agents/index.js';
export { createMcpCommand } from './src/commands/mcp/index.js';
export { createRemoveCommand as createMcpRemoveCommand } from './src/commands/mcp/remove.js';
export {
  buildMcpServerConfig,
  createAddCommand,
  createMcpAddCommandBase,
  readAddCommandOptions,
  type AddCommandParsedOptions,
  type AddServerConfig,
  type AddServerOptions,
} from './src/commands/mcp/add.js';
export {
  applyAddJsonClientSecret,
  createAddJsonCommand,
  createMcpAddJsonCommandBase,
  parseAddJsonConfig,
} from './src/commands/mcp/addJson.js';
export {
  saveNewMcpServer,
  type SaveNewMcpServerOptions,
} from './src/commands/mcp/save.js';
export {
  getMcpServersFromConfig,
  getServerStatus,
  loadMcpCommandContext,
  type McpCommandContext,
} from './src/commands/mcp/list.js';
export {
  resolveMcpServerForCommand,
  type ResolvedMcpServer,
} from './src/commands/mcp/get.js';
export type { SettingSource } from './src/config/settings.js';

// 【補足】以下は対話 UI（TUI）の `/plugins`・`/marketplace` スラッシュコマンド版。
// 上のターミナルコマンド（`qwen plugins ...`）とは別物で、src/ui/commands/pluginsCommand.ts に実装がある。
export {
  pluginsCommand,
  marketplaceCommand,
} from './src/ui/commands/pluginsCommand.js';
