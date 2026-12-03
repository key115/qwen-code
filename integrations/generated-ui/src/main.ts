/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: 手動インストール版の generated-ui 拡張（qwen-extension.json から
// `node dist/main.js` として起動される MCP サーバー）のエントリポイント。
// createGeneratedUiServer() を引数なしで呼ぶので、従来の URI（APP_URI = ui://generated-ui/...）を使う。
// この URI のカードでは、Web Shell は状態保存・コピー/ダウンロード・revises を行わない（従来互換の挙動）。
// 同梱版は src/bundled-main.ts を参照。
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createGeneratedUiServer } from './mcp.js';

// 【補足】stdio で MCP クライアント（Qwen Code など）と接続する。stdout は JSON-RPC 専用なので
// 失敗時のメッセージは stderr に出し、終了コード 1 を設定する。
try {
  await createGeneratedUiServer().connect(new StdioServerTransport());
} catch {
  process.stderr.write('Generated UI could not start its MCP server.\n');
  process.exitCode = 1;
}
