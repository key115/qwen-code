/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ConfigurationError } from './schemas.js';
import { loadDeleteRuntimeConfiguration } from './delete-config.js';
import { createMem0DeleteMcpServer } from './delete-mcp.js';
import { createDeleteRequestEngine } from './delete-request-engine.js';

// 【補足】このファイルの役割: 削除専用 MCP サーバー（context_get / context_forget ツール）のエントリーポイント
// （dist/delete-main.js）。既定の拡張や書き込みサーバーを有効にしても起動されず、管理者がワークスペース設定
// （examples/managed-daemon-delete-workspace-settings.json）で明示的に登録したときだけ使われる。
// 処理の流れ:
//   1. QWEN_EXTERNAL_CONTEXT_MEM0_DELETE_CONFIG の v5 設定 + 削除ダイアレクトを読み込み、
//      cwd がリポジトリ配下か確認（delete-config.ts）
//   2. 削除エンジン（delete-request-engine.ts）を作り、MCP サーバー（delete-mcp.ts）に渡す
//   3. stdio トランスポートに接続
// 設定エラー以外の例外メッセージは表示しない。
try {
  const runtime = await loadDeleteRuntimeConfiguration();
  const server = createMem0DeleteMcpServer(createDeleteRequestEngine(runtime));
  await server.connect(new StdioServerTransport());
} catch (error) {
  process.stderr.write(
    error instanceof ConfigurationError
      ? `${error.message}\n`
      : 'Mem0 external context deletion server failed to start.\n',
  );
  process.exitCode = 1;
}
