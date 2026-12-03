/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Who may use an MCP tool. MCP Apps tools declare `_meta.ui.visibility`; a
 * tool without it is offered to both. For the model an invalid declaration
 * fails closed: a string `"app"` means app-only, so admitting it would let
 * the model call a tool meant for the app only.
 *
 * 日本語
 * MCP ツールを誰が使えるか（利用者区分）。MCP Apps のツールは `_meta.ui.visibility` を宣言する。
 * 宣言がないツールは両方（モデルとアプリ）に提供される。モデル向けの判定では、不正な宣言は
 * 安全側に倒して拒否（fail closed）する。たとえば配列ではなく文字列 `"app"` が書かれていれば
 * それはアプリ専用の意図なので、受け入れるとアプリ専用ツールをモデルが呼べてしまうためである。
 *
 * 【補足】このファイルの役割: MCP Apps（ツール結果に UI を埋め込む MCP 拡張）で、
 * ツールを「モデル（LLM）が呼べるもの」と「UI アプリ側からだけ呼べるもの」に振り分ける判定。
 * 呼び出し元: mcp/sessionMcpManager/sessionMcpManager.ts（モデルに渡すツール一覧の絞り込み等）。
 * - 'model': LLM のツール一覧に載せてよいか
 * - 'app': MCP Apps の UI（iframe 等）から呼び出してよいか
 */
export type McpToolAudience = 'model' | 'app';

// 【補足】判定規則（例）:
//   - `_meta.ui.visibility` が無い → どちらにも true
//   - visibility = ['app'] → model: false / app: true
//   - visibility = 'app'（配列でない不正値）→ model: false / app: false
//   - visibility = ['model', 'unknown'] → model: true / app: false（app 側は未知の値があると拒否）
export function isMcpAppToolVisible(
  tool: unknown,
  audience: McpToolAudience,
): boolean {
  const meta = record(tool)?.['_meta'];
  const ui = record(record(meta)?.['ui']);
  if (!ui || !Object.hasOwn(ui, 'visibility')) return true;
  const visibility = ui['visibility'];
  if (audience === 'model') {
    return Array.isArray(visibility) && visibility.includes('model');
  }
  return (
    Array.isArray(visibility) &&
    visibility.every((value) => value === 'model' || value === 'app') &&
    visibility.includes(audience)
  );
}

// 【補足】値が（配列でない）プレーンなオブジェクトならそのまま、違えば undefined を返す小さなヘルパー。
// 任意の深さの unknown を安全にたどるために使う（Java の instanceof Map チェックに相当）。
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
