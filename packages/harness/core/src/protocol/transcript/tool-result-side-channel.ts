/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { McpResultMeta } from '../../mcp/tools/mcp-result.js';

// 【補足】このファイルの役割: トランスクリプトの user メッセージ（ツール結果を運ぶメッセージ）に付随する
// 「サイドチャネル」値（toolUseResult や MCP の結果メタ情報など、モデルには送らない付加情報）から、
// 特定のツール結果に対応する値を取り出す。
// 主な呼び出し元: core/src/services/transcript/session-writer.ts、core/src/engine/headless-projection.ts、
// cli/src/session/artifacts/artifactRegistry.ts。

/**
 * Select one tool's side-channel value from a transcript user message.
 * A single tool's semantic result may itself be an array.
 *
 * 日本語
 * トランスクリプトの user メッセージから、1 つのツールに対応するサイドチャネル値を選び出す。
 * 1 つのツールの意味上の結果そのものが配列であることもある。
 *
 * 【補足】格納ルール: ツール結果が 1 件だけなら値をそのまま格納し、複数件なら「ツールごとの配列」として格納する。
 * そのため toolResultCount <= 1 のときは配列であっても丸ごと返す（その配列自体がツールの結果だから）。
 * 複数件のときだけ index で要素を取り出す。
 */
export function selectToolResultSideChannel(
  stored: unknown,
  index: number,
  toolResultCount: number,
): unknown {
  if (toolResultCount <= 1) {
    return stored;
  }
  return Array.isArray(stored) ? stored[index] : undefined;
}

// 【補足】MCP ツールの結果メタ情報（McpResultMeta）を index 番目のツールについて取り出す。
// 該当がない場合（null・配列・プリミティブなど）は undefined を返す。
export function selectMcpResultMeta(
  stored: McpResultMeta | Array<McpResultMeta | null> | undefined,
  index: number,
  toolResultCount: number,
): McpResultMeta | undefined {
  const selected = selectToolResultSideChannel(
    stored,
    index,
    toolResultCount,
  );
  return selected && typeof selected === 'object' && !Array.isArray(selected)
    ? (selected as McpResultMeta)
    : undefined;
}

// 【補足】外部（ホスト）向けに出力する際の形に変換する。MCP メタ情報がなければ結果をそのまま、
// あれば `{ content: 結果, ...メタ情報 }` という封筒（envelope）形式に包む。
// core/src/engine/headless-projection.ts から使われる。
export function projectMcpHostEnvelope(
  toolUseResult: unknown,
  mcpMeta: McpResultMeta | undefined,
): unknown {
  return mcpMeta === undefined
    ? toolUseResult
    : { content: toolUseResult, ...mcpMeta };
}
