/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP の「遅延読み込み（lazy）モード」で使う定数を集めた、
// 依存を持たないモジュール。lazy モードでは MCP サーバーの全ツールのスキーマを LLM に
// 渡す代わりに、mcp_list / mcp_get / mcp_call の 3 つのメタツールだけを登録する。
// tool-list-text.ts（カタログ文字列の生成）や mcp-*-tool.ts、権限レイヤーから参照される。
// import を持たないことで循環参照（circular import）を避けるのが目的。

/**
 * Soft cap on the body of a lazy MCP reminder (full catalog or delta).
 *
 * 日本語
 * lazy MCP のリマインダー本文（全カタログまたは差分）の文字数のソフト上限。
 * 【補足】tool-list-text.ts でこの長さを超えないようにツール一覧を切り詰める。
 * 「ソフト」なのは、骨格部分などはぎりぎりまで残し、厳密な打ち切りではないため。
 */
export const LAZY_MCP_TEXT_MAX_CHARS = 10_000;

/**
 * Upper bound for one server's one-line description in the lazy catalog.
 *
 * 日本語
 * lazy カタログ内で、1 サーバー分の 1 行説明に使える文字数の上限。
 */
export const LAZY_MCP_SERVER_DESC_MAX_CHARS = 200;

/**
 * Lazy-mode dispatch tool name. Defined in this dependency-free module so the
 * permission layer can resolve the lazy path rule identity without importing
 * mcp-call-tool.ts (which imports the permission layer).
 *
 * 日本語
 * lazy モードの実行振り分け（dispatch）用ツール名。権限レイヤーが mcp-call-tool.ts を
 * import せずに lazy 経路のルール識別子を解決できるよう、依存のないこのモジュールで定義している
 * （mcp-call-tool.ts 側は権限レイヤーを import しているため、逆向きに import すると循環する）。
 */
export const MCP_CALL_TOOL_NAME = 'mcp_call';
export const MCP_LIST_TOOL_NAME = 'mcp_list';
export const MCP_GET_TOOL_NAME = 'mcp_get';

// 【補足】mcp_call ツールの説明文（LLM に提示される）。「先に mcp_list で探し、mcp_get で
// 入力スキーマを確認してから呼ぶ」「MCP サーバー側のエラーは例外にならず結果として返る」
// という使い方を LLM に伝える。文字列はプロンプトの一部なので変更しないこと。

export const MCP_CALL_DESCRIPTION =
  'Invoke an MCP tool by its fully-qualified name with the given arguments.\n' +
  '\n' +
  'Use `mcp_list` to discover available tools and `mcp_get` to inspect the ' +
  'input schema before calling. The `arguments` object must match the schema ' +
  'returned by `mcp_get`.\n' +
  '\n' +
  'Errors from the MCP server are returned in the response and do NOT throw.';
