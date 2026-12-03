/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Lazy MCP loading — three meta tools (mcp_list / mcp_get /
 * mcp_call) that replace per-tool schema registration when lazy is enabled.
 *
 * 模式由配置决定，在主注册表接入时应用，与连接和工具数量无关。
 *
 * 日本語
 * lazy MCP 読み込み — lazy が有効なとき、MCP ツールごとのスキーマ登録の代わりに使う
 * 3 つのメタツール（mcp_list / mcp_get / mcp_call）。
 * （中国語部分の訳）モードは設定で決まり、メインのツールレジストリに接続する時点で適用される。
 * 接続状況やツール数とは無関係である。
 *
 * 【補足】このファイルの役割: lazy MCP 関連のエクスポートをまとめる入口（barrel）と、
 * 3 つのメタツールをレジストリへ登録する registerLazyMcpMetaTools() を提供する。
 * config/config.ts のツールレジストリ構築処理から呼ばれる。
 * lazy モードの狙い: MCP サーバーが数百のツールを持つと、全スキーマを毎回 LLM に送るだけで
 * コンテキストウィンドウ（トークン）を大量に消費する。メタツール経由で必要な分だけ
 * 取得させることでトークンを節約する。
 */

import type { Config } from '../../config/config.js';
import type { ToolRegistry } from '../tool-registry.js';
import { McpListTool, MCP_LIST_TOOL_NAME } from './mcp-list-tool.js';
import { McpGetTool, MCP_GET_TOOL_NAME } from './mcp-get-tool.js';
import { McpCallTool, MCP_CALL_TOOL_NAME } from './mcp-call-tool.js';

export { McpListTool, MCP_LIST_TOOL_NAME } from './mcp-list-tool.js';
export { McpGetTool, MCP_GET_TOOL_NAME } from './mcp-get-tool.js';
export { McpCallTool, MCP_CALL_TOOL_NAME } from './mcp-call-tool.js';
export {
  LAZY_MCP_TEXT_MAX_CHARS,
  LAZY_MCP_SERVER_DESC_MAX_CHARS,
} from './constants.js';

// 【補足】lazy モードで追加されるメタツール名の一覧。`readonly string[]` は
// 要素の追加・変更を型レベルで禁止する（Java の Collections.unmodifiableList に近い）。
export const LAZY_MCP_META_TOOL_NAMES: readonly string[] = [
  MCP_LIST_TOOL_NAME,
  MCP_GET_TOOL_NAME,
  MCP_CALL_TOOL_NAME,
];

/**
 * Register the three lazy MCP meta tools into the registry. Idempotent —
 * safe to call multiple times.
 *
 * 日本語
 * 3 つの lazy MCP メタツールをレジストリに登録する。冪等（idempotent）なので、
 * 何度呼んでも安全。
 * 【補足】getTool() で既に登録済みか確認してから登録するため、二重登録にならない。
 */
export function registerLazyMcpMetaTools(
  registry: ToolRegistry,
  config: Config,
): void {
  if (!registry.getTool(MCP_LIST_TOOL_NAME)) {
    registry.registerTool(new McpListTool(config));
  }
  if (!registry.getTool(MCP_GET_TOOL_NAME)) {
    registry.registerTool(new McpGetTool(config));
  }
  if (!registry.getTool(MCP_CALL_TOOL_NAME)) {
    registry.registerTool(new McpCallTool(config));
  }
}
