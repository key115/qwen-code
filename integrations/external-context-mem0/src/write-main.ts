/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ConfigurationError } from './schemas.js';
import { loadWriteRuntimeConfiguration } from './write-config.js';
import { createMem0WriteMcpServer } from './write-mcp.js';
import { createWriteRequestEngine } from './write-request-engine.js';

// 【補足】このファイルの役割: 書き込み専用 MCP サーバー（context_remember ツール）のエントリーポイント（dist/write-main.js）。
// 既定の拡張マニフェストでは起動されず、管理者がデーモンのワークスペース設定
// （examples/managed-daemon-write-workspace-settings.json）で明示的に登録したときだけ使われる。
// 処理の流れ:
//   1. QWEN_EXTERNAL_CONTEXT_MEM0_WRITE_CONFIG の v4 設定 + 書き込みダイアレクトを読み込み、
//      cwd がリポジトリ配下か確認（write-config.ts）
//   2. 書き込みエンジン（write-request-engine.ts）を作り、MCP サーバー（write-mcp.ts）に渡す
//   3. stdio トランスポートに接続
// 設定エラー以外の例外メッセージは表示しない。
try {
  const runtime = await loadWriteRuntimeConfiguration();
  const server = createMem0WriteMcpServer(createWriteRequestEngine(runtime));
  await server.connect(new StdioServerTransport());
} catch (error) {
  process.stderr.write(
    error instanceof ConfigurationError
      ? `${error.message}\n`
      : 'Mem0 external context writer failed to start.\n',
  );
  process.exitCode = 1;
}
