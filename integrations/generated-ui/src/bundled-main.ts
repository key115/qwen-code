/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: Qwen Code 本体に「同梱（bundled）」される Generated UI の MCP サーバー起動口。
// ビルド後は dist/bundled-main.js になり、packages/cli/src/config/generated-ui-settings.ts が
// このファイルをエントリとして MCP サーバー設定を組み立て、CLI/daemon が子プロセスとして起動する。
// src/main.ts（手動インストール版の拡張）との違いは、App のリソース URI に BUNDLED_APP_URI
// （ui://qwen-code-generated-ui/...）を使う点だけ。URI が違うことで Web Shell 側は
// 状態保存・コピー/ダウンロード・カード差し替え（revises）などの同梱版専用機能を有効にする。
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { BUNDLED_APP_URI } from './contracts.js';
import { createGeneratedUiServer } from './mcp.js';

// 【補足】トップレベル await（ESM なので関数の外でも await できる）で、標準入出力（stdio）経由の
// MCP 接続を開始する。起動に失敗したら stderr に 1 行出して終了コード 1 にする。
// stdout は MCP の JSON-RPC メッセージ専用なので、エラー表示に使ってはいけない。
try {
  await createGeneratedUiServer(BUNDLED_APP_URI).connect(
    new StdioServerTransport(),
  );
} catch {
  process.stderr.write('Generated UI could not start its MCP server.\n');
  process.exitCode = 1;
}
