/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP ツール呼び出しの結果を表す型定義。
// - McpCallResult: MCP サーバーから返ってきた生の結果（プログラムから扱う用）
// - McpSemantic*: モデル（LLM プロバイダー）に渡す／会話履歴に永続化する形式に変換した結果
// - McpResultMeta: モデルには見せず、ホスト（CLI/UI 側）だけが使うメタデータ
// 変換処理と主な利用者は packages/harness/core/src/mcp/tools/mcp-tool.ts。
/** Host-only MCP result metadata preserved alongside semantic tool output. （意味的なツール出力と並べて保持する、ホスト専用の MCP 結果メタデータ） */
export interface McpResultMeta {
  _meta?: Record<string, unknown>;
  structuredContent?: unknown;
}

/** In-memory protocol result for programmatic consumption, before display conversion. （表示用に変換する前の、プログラムから利用するためのメモリ上のプロトコル結果） */
export interface McpCallResult {
  content: Array<Record<string, unknown>>;
  structuredContent?: unknown;
  isError: boolean;
}

/** Provider-oriented text block persisted as MCP semantic tool output. （MCP の意味的ツール出力として永続化される、プロバイダー向けのテキストブロック） */
export interface McpSemanticTextBlock {
  type: 'text';
  text: string;
  /** MCP text-block metadata is retained in persistence, not the model. （MCP テキストブロックのメタデータは永続化には残すが、モデルには渡さない） */
  _meta?: Record<string, unknown>;
}

/** Provider-oriented image block persisted as MCP semantic tool output. （MCP の意味的ツール出力として永続化される、プロバイダー向けの画像ブロック。画像は base64 で埋め込む） */
export interface McpSemanticImageBlock {
  type: 'image';
  source: {
    type: 'base64';
    media_type: string;
    data: string;
  };
}

// 【補足】`A | B` はユニオン型（どちらかの型）。type フィールド（'text' / 'image'）で判別できる
// 「判別可能なユニオン（discriminated union）」で、Java の sealed interface + 実装クラスに近い。
export type McpSemanticContentBlock =
  | McpSemanticTextBlock
  | McpSemanticImageBlock;

// 【補足】ツール結果はテキストだけなら単なる string、画像を含むなどの場合はブロックの配列になる。
export type McpSemanticToolResult = string | McpSemanticContentBlock[];
