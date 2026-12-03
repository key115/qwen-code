/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tool result formatting utilities for MCP responses.
 */
/**
 * 日本語
 * MCP レスポンス用のツール結果整形ユーティリティ。
 *
 * 【補足】このファイルの役割: serve-bridge のツール実装（tools/session.ts, tools/workspaceWrite.ts 等）が
 * daemon から得た値を MCP の CallToolResult 形式（content 配列 + isError）に変換するための共通関数。
 */

// 【補足】MCP のツール結果の最小形。content はテキストブロックの配列、isError が true だと
// クライアント（LLM 側）に「ツールは失敗した」と伝わる（例外ではなく結果として返す方式）。
export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

// 【補足】任意の値を整形済み JSON テキスト（インデント 2）として 1 ブロックに包む。
export function formatJsonResult(data: unknown): ToolResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

// 【補足】エラーを isError: true の結果に変換する。例外を投げずに返すことで、
// LLM がエラー文を読んで次の行動を決められる。
export function formatToolError(error: Error | string): ToolResult {
  const message = error instanceof Error ? error.message : error;
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}
