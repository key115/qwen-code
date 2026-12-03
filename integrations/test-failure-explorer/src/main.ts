/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ReportStore } from './report-store.js';
import { createReportServer } from './mcp.js';

// 【補足】このファイルの役割: Test Failure Explorer 拡張（extension）の MCP サーバーのエントリポイント。
// qwen-extension.json の mcpServers 設定により `node dist/main.js` として子プロセスで起動され、
// 標準入出力（stdio）経由で Qwen Code（MCP クライアント）と JSON-RPC で通信する。
// 1. 環境変数 QWEN_TEST_EXPLORER_WORKSPACE_ROOT（拡張マニフェストが ${workspacePath} を設定）から
//    ワークスペースルートを受け取り、ReportStore（report-store.ts）を生成する。
// 2. createReportServer()（mcp.ts）でツールを登録した McpServer を作り、stdio トランスポートに接続する。
// 【補足】トップレベル await: ESM モジュールではモジュール直下で await が使える（Java の main と違い関数不要）。
// 起動に失敗したら詳細を出さずに定型メッセージを stderr に書き、終了コード 1 にする
// （stdout は MCP のプロトコル通信専用なので、ログを書くとクライアント側の JSON 解析が壊れる）。

try {
  const store = await ReportStore.create(
    process.env['QWEN_TEST_EXPLORER_WORKSPACE_ROOT'],
  );
  await createReportServer(store).connect(new StdioServerTransport());
} catch {
  process.stderr.write(
    'Test Failure Explorer could not start. Configure QWEN_TEST_EXPLORER_WORKSPACE_ROOT as an existing absolute workspace directory.\n',
  );
  process.exitCode = 1;
}
