/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: lazy MCP 関連のテレメトリ（利用統計）用の補助関数。
// - bucketMcpListResultCount(): mcp_list / コードモードの検索結果件数を、生の数値ではなく
//   「0」「2_5」のような区間（バケット）に丸める。集計しやすくし、細かい値を送らないため。
//   codemode/host.ts（検索統計の記録）と codemode/result.ts から呼ばれる。
// - lazyMcpTargetFields(): mcp_call で呼んだ実ツール名・サーバー名・トランスポート種別を
//   テレメトリイベント用のフィールドに変換する。mcp-call-tool.ts から呼ばれる。

import type { LazyMcpToolEntry } from '../../mcp/sessionMcpManager/index.js';

// 【補足】件数バケットのユニオン型（文字列リテラル型の列挙）。Java の enum に近いが、
// 実体はただの文字列で、型チェック時だけ値が制限される。
export type McpListResultCountBucket =
  | '0'
  | '1'
  | '2_5'
  | '6_10'
  | '11_25'
  | '26_50'
  | '51_plus';

export function bucketMcpListResultCount(
  count: number,
): McpListResultCountBucket {
  if (count <= 0) return '0';
  if (count === 1) return '1';
  if (count <= 5) return '2_5';
  if (count <= 10) return '6_10';
  if (count <= 25) return '11_25';
  if (count <= 50) return '26_50';
  return '51_plus';
}

// 【補足】entry.tool に transportType（stdio / http など）がある場合だけ mcp_transport を含める。
// `...(cond ? {...} : {})` は条件付きでプロパティを追加する TypeScript/JS の定番イディオム。
// tool の型に transportType が宣言されていないため、`as { transportType?: unknown }` で
// 型を緩めて読み、typeof で文字列か確認してから使う（型ガード）。
export function lazyMcpTargetFields(entry: LazyMcpToolEntry): Record<string, unknown> {
  const transport = (entry.tool as { transportType?: unknown }).transportType;
  return {
    mcp_target_tool_name: entry.qualifiedName,
    mcp_server_name: entry.serverName,
    ...(typeof transport === 'string' ? { mcp_transport: transport } : {}),
  };
}
