/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen mcp` 配下の各サブコマンド（add / add-json / remove / get /
// list / enable / disable）の生成関数に共通で渡すオプション型 McpCommandOptions を定義する。
// mcp/index.ts の createMcpCommand(options) がこれを受け取り、各 createXxxCommand(options) へ
// そのまま配る。plugin-commands.ts 経由で外部の製品（別ブランドの CLI）からも差し込める。
import type { ProjectMcpConfigValidator } from '../../config/mcp/projectMcpJson.js';

// 【補足】両プロパティとも省略可能（`?`）かつ `readonly`（Java の final フィールドに近い）。
// - getManagedResourcesProvider: 管理リソース（組織が配布する MCP 設定など）の提供元を遅延取得する関数。
//   `import('@qwen-code/core').X` は型だけを参照するインライン import 型で、実行時の import は発生しない。
// - projectConfigValidator: プロジェクトの .mcp.json を読み込むときに追加で検証する関数。
export interface McpCommandOptions {
  readonly getManagedResourcesProvider?: () => Promise<
    import('@qwen-code/core').ManagedResourcesProvider | undefined
  >;
  readonly projectConfigValidator?: ProjectMcpConfigValidator;
}
