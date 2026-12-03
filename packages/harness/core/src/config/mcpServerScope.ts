/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MCPServerConfig, McpServerScope } from './config.js';

// 【補足】このファイルの役割: MCP（Model Context Protocol）サーバー設定に付ける
// `scope`（ユーザー設定・プロジェクト設定・.mcp.json など、どこで定義されたか）の
// 付与と除去を行う小さなヘルパー群。
// - 読み込み時: packages/harness/cli/src/config/config.ts などが tagScope() で出どころを記録
// - 保存時: packages/harness/cli/src/config/localSettings.ts や
//   packages/harness/cli/src/config/mcp/projectMcpJson.ts が stripScope() で除去してから書き込む
// scope はメモリ上だけの情報なので、ファイルに書くと次回読み込み時に誤った出どころ情報が残ってしまう。

/**
 * Remove the runtime-only `scope` field from a single MCP server config.
 * Used by disk-write paths to ensure source provenance metadata never
 * leaks into settings.json / .mcp.json — see docs/design/mcp-source-model.md.
 *
 * 日本語
 * 1 つの MCP サーバー設定から、実行時専用の `scope` フィールドを取り除く。
 * ディスクへ書き込む経路で使い、「どこから来た設定か」というメタデータ（provenance）が
 * settings.json / .mcp.json に漏れ出さないようにする（docs/design/mcp-source-model.md 参照）。
 *
 * 【補足】`const { scope: _scope, ...rest } = cfg;` は分割代入（destructuring）で、
 * scope だけを捨てて残りのプロパティを rest に集める書き方。`_` 始まりの変数名は
 * 「使わない」ことを示す慣習（lint の未使用変数警告を避ける）。
 * scope が無ければ同じオブジェクトをそのまま返し、不要なコピーを避ける。
 */
export function stripScopeFromServer(cfg: MCPServerConfig): MCPServerConfig {
  if (cfg.scope === undefined) return cfg;
  const { scope: _scope, ...rest } = cfg;
  return rest as MCPServerConfig;
}

/** Strip `scope` from every entry in an MCP server map. （MCP サーバーのマップの全エントリから `scope` を除去する） */
// 【補足】`Record<string, MCPServerConfig>` は Java の Map<String, MCPServerConfig> に相当する
// プレーンオブジェクトの型。キーはサーバー名。
export function stripScope(
  servers: Record<string, MCPServerConfig>,
): Record<string, MCPServerConfig> {
  const out: Record<string, MCPServerConfig> = {};
  for (const [name, cfg] of Object.entries(servers)) {
    out[name] = stripScopeFromServer(cfg);
  }
  return out;
}

/** Stamp `scope` onto every entry in an MCP server map (undefined → {}). （MCP サーバーのマップの全エントリに `scope` を付与する。undefined なら空オブジェクトを返す） */
// 【補足】`{ ...cfg, scope }` はスプレッド構文による浅いコピーで、元の cfg は変更しない（イミュータブルな更新）。
export function tagScope(
  servers: Record<string, MCPServerConfig> | undefined,
  scope: McpServerScope,
): Record<string, MCPServerConfig> {
  if (!servers) return {};
  const out: Record<string, MCPServerConfig> = {};
  for (const [name, cfg] of Object.entries(servers)) {
    // eslint-disable-next-line @typescript-eslint/no-misused-spread -- MCPServerConfig is constructed both via `new` and as a plain object from JSON; spread is intentional.
    out[name] = { ...cfg, scope };
  }
  return out;
}
