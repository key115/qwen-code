/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 実行時に MCP サーバーを追加する API
// （packages/core/src/tools/mcp-client-manager.ts の McpClientManager.addRuntimeMcpServer()）
// が投げる型付きエラー 3 種を定義する。
// 呼び出し側の packages/cli/src/acp-integration/acpAgent.ts の addRuntimeMcpServer() が
// `instanceof` で種類を判別し、`code` を errorKind として JSON-RPC の RequestError
// （コード -32099）に詰め替えてクライアントへ返す。
// 【補足】`readonly code = '...' as const` は文字列リテラル型を固定する TypeScript の書き方。
// Java の enum 定数のように、受け取り側が code の値で安全に分岐できる。

/**
 * T2.8: thrown by `McpClientManager.addRuntimeMcpServer` when adding the
 * server would exceed the workspace MCP budget in `enforce` mode.
 *
 * 日本語
 * T2.8: `enforce` モードで、サーバーを追加するとワークスペースの MCP 予算
 * （同時に動かせるサーバー数などの上限）を超える場合に
 * `McpClientManager.addRuntimeMcpServer` が投げる。
 */
export class McpBudgetWouldExceedError extends Error {
  readonly code = 'mcp_budget_would_exceed' as const;
  readonly serverName: string;
  constructor(serverName: string) {
    super(`Adding '${serverName}' would exceed workspace MCP budget`);
    this.name = 'McpBudgetWouldExceedError';
    this.serverName = serverName;
  }
}

/**
 * T2.8: thrown by `McpClientManager.addRuntimeMcpServer` when the
 * transport spawn (pool acquire / McpClient connect) fails.
 *
 * 日本語
 * T2.8: トランスポートの起動（プールからの取得 / McpClient の接続）に失敗したときに
 * `McpClientManager.addRuntimeMcpServer` が投げる。
 * 【補足】`details` には終了コード・標準エラー出力・タイムアウトかどうかが入り、
 * acpAgent.ts 側でそのままエラーデータに展開（`...err.details`）されて診断に使われる。
 */
export class McpServerSpawnFailedError extends Error {
  readonly code = 'mcp_server_spawn_failed' as const;
  readonly serverName: string;
  readonly details: {
    exitCode?: number;
    stderr?: string;
    timeout?: boolean;
  };
  constructor(
    serverName: string,
    details: {
      exitCode?: number;
      stderr?: string;
      timeout?: boolean;
    },
  ) {
    super(
      `Failed to spawn MCP server '${serverName}': ${JSON.stringify(details)}`,
    );
    this.name = 'McpServerSpawnFailedError';
    this.serverName = serverName;
    this.details = details;
  }
}

/**
 * T2.8: thrown by `McpClientManager.addRuntimeMcpServer` when the
 * provided server config is structurally invalid (e.g. missing both
 * `command` and `url`/`httpUrl`).
 *
 * 日本語
 * T2.8: 渡されたサーバー設定の構造が不正な場合（例: `command` と
 * `url` / `httpUrl` のどちらも無い）に `McpClientManager.addRuntimeMcpServer` が投げる。
 */
export class InvalidMcpConfigError extends Error {
  readonly code = 'invalid_config' as const;
  readonly serverName: string;
  readonly reason: string;
  constructor(serverName: string, reason: string) {
    super(`Invalid MCP server config for '${serverName}': ${reason}`);
    this.name = 'InvalidMcpConfigError';
    this.serverName = serverName;
    this.reason = reason;
  }
}
