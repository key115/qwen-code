/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadRuntimeConfiguration } from './config.js';
import { createMem0McpServer } from './mcp.js';
import { createRequestEngine } from './request-engine.js';
import { ConfigurationError } from './schemas.js';

// 【補足】このファイルの役割: Mem0 拡張の既定 MCP サーバー（オンデマンド検索）のエントリーポイント（dist/main.js）。
// qwen-extension.json に登録されており、Qwen Code が `node dist/main.js` を子プロセスとして起動し、
// stdio 上で MCP 通信する。公開するツールは context_search だけ（書き込み・削除は別エントリー
// write-main.ts / delete-main.ts で、既定では起動されない）。
// 処理の流れ:
//   1. QWEN_EXTERNAL_CONTEXT_MEM0_CONFIG の v2 インスタンス設定 + ダイアレクトを読み込む（config.ts）
//   2. 検索エンジン（request-engine.ts）を作り、MCP サーバー（mcp.ts）に渡す
//   3. stdio トランスポートに接続してリクエスト待ちに入る
// 設定は起動時に 1 回だけ読む（変更を反映するには Qwen Code の再起動が必要）。
// 設定エラー以外の例外メッセージは表示しない（パス・URL・資格情報の漏えい防止）。
try {
  const runtime = await loadRuntimeConfiguration();
  const server = createMem0McpServer({
    instance: runtime.instance,
    search: createRequestEngine(runtime),
  });
  await server.connect(new StdioServerTransport());
} catch (error) {
  process.stderr.write(
    error instanceof ConfigurationError
      ? `${error.message}\n`
      : 'Mem0 external context extension failed to start.\n',
  );
  process.exitCode = 1;
}
