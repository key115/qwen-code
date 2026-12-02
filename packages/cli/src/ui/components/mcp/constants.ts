/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * MCP管理相关常量
 *
 * 日本語
 * MCP 管理ダイアログ関連の定数。
 */

// 【補足】このファイルの役割: `/mcp` 管理ダイアログ（MCPManagementDialog.tsx と steps/*.tsx）で使う
// 表示件数の上限やサーバー出所の並び順などの定数を集約している。
// 実際に参照されているのは VISIBLE_TOOLS_COUNT（steps/ToolListStep.tsx）、VISIBLE_RESOURCES_COUNT
// （steps/ResourceListStep.tsx）、SOURCE_ORDER（utils.ts の groupServersBySource()）。
// MAX_DISPLAY_TOOLS / MAX_DISPLAY_PROMPTS / VISIBLE_LOGS_COUNT / STATUS_TEXT は packages 配下のソースで
// 参照が見当たらない。【推測】過去の実装の名残と思われる。

/**
 * 最大显示工具数量
 *
 * 日本語
 * 表示するツール数の上限。
 */
export const MAX_DISPLAY_TOOLS = 10;

/**
 * 最大显示prompt数量
 *
 * 日本語
 * 表示するプロンプト数の上限。
 */
export const MAX_DISPLAY_PROMPTS = 10;

/**
 * 日志列表可视区域最大显示数量
 *
 * 日本語
 * ログ一覧の表示領域に一度に表示する最大件数。
 */
export const VISIBLE_LOGS_COUNT = 15;

/**
 * 工具列表可视区域最大显示数量
 *
 * 日本語
 * ツール一覧の表示領域に一度に表示する最大件数（これを超えるとスクロール表示になる）。
 */
export const VISIBLE_TOOLS_COUNT = 10;

/**
 * 资源列表可视区域最大显示数量
 *
 * 日本語
 * リソース一覧の表示領域に一度に表示する最大件数（これを超えるとスクロール表示になる）。
 */
export const VISIBLE_RESOURCES_COUNT = 10;

// 【補足】サーバー一覧でグループを表示する順序（設定の出所 source の優先順）。
// `as const` により readonly なタプル型（各要素がリテラル型）になる。
export const SOURCE_ORDER = [
  'user',
  'project',
  'workspace',
  'system',
  'extension',
] as const;

/**
 * 状态显示文本
 *
 * 日本語
 * 接続状態の表示テキスト。
 * 【補足】`Record<string, string>` は「キーも値も string の辞書型」（Java の Map<String, String> 相当）。
 * disconnected は 'failed' と表示される点に注意。
 */
export const STATUS_TEXT: Record<string, string> = {
  connected: 'connected',
  connecting: 'connecting',
  disconnected: 'failed',
};
