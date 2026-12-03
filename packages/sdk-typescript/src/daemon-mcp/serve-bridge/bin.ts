#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Standalone stdio entry point for the qwen-serve-bridge MCP server.
 *
 * Usage:
 *   QWEN_DAEMON_URL=http://127.0.0.1:4170 \
 *   QWEN_DAEMON_TOKEN=<token> \
 *   node dist/daemon-mcp/serve-bridge/bin.js
 *
 * Environment variables:
 *   QWEN_DAEMON_URL   - Daemon base URL (default: http://127.0.0.1:4170)
 *   QWEN_DAEMON_TOKEN - Bearer token for auth (optional for loopback)
 *   QWEN_WORKSPACE_CWD - Default workspace path for session creation
 *
 * 日本語
 * qwen-serve-bridge MCP サーバーを stdio で単独起動するためのエントリーポイント。
 *
 * 使い方:
 *   QWEN_DAEMON_URL=http://127.0.0.1:4170 \
 *   QWEN_DAEMON_TOKEN=<token> \
 *   node dist/daemon-mcp/serve-bridge/bin.js
 *
 * 環境変数:
 *   QWEN_DAEMON_URL   - daemon のベース URL（既定: http://127.0.0.1:4170）
 *   QWEN_DAEMON_TOKEN - 認証用の Bearer トークン（ループバック接続なら省略可）
 *   QWEN_WORKSPACE_CWD - セッション作成時に使う既定のワークスペースパス
 *
 * 【補足】このファイルの役割: Claude Desktop などの MCP クライアントから子プロセスとして起動され、
 * 標準入出力（stdio）で MCP プロトコルを話す。受け取ったツール呼び出しは
 * createServeBridgeMcpServer() が `qwen serve`（daemon）の HTTP API に変換して転送する。
 * 上記以外に QWEN_BRIDGE_ALLOW_GLOBAL_SCOPE=true でグローバルスコープ（全体設定）への書き込みを許可する。
 * 注意: stdout は MCP の通信路なので、ログは必ず stderr に書く（stdout に書くとプロトコルが壊れる）。
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServeBridgeMcpServer } from './createServeBridgeMcpServer.js';

// 【補足】`??` は null/undefined のときだけ右辺を使う演算子（Java の Objects.requireNonNullElse に近い）。
// process.env['X'] は未設定なら undefined。
const server = createServeBridgeMcpServer({
  daemonUrl: process.env['QWEN_DAEMON_URL'] ?? 'http://127.0.0.1:4170',
  token: process.env['QWEN_DAEMON_TOKEN'],
  workspaceCwd: process.env['QWEN_WORKSPACE_CWD'],
  allowGlobalScope: process.env['QWEN_BRIDGE_ALLOW_GLOBAL_SCOPE'] === 'true',
});

const transport = new StdioServerTransport();

// Graceful shutdown on signals
// シグナル受信時に正常終了（graceful shutdown）する
async function shutdown() {
  try {
    await server.instance.close();
  } catch (e) {
    process.stderr.write(`[qwen-serve-bridge] close error: ${e}\n`);
  }
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Prevent silent crashes from unhandled rejections
// 未処理の Promise 拒否（unhandled rejection）で黙って落ちるのを防ぐ
// 【補足】原因をスタックトレース付きで stderr に出してから終了コード 1 で終わる。
process.on('unhandledRejection', (err) => {
  const detail =
    err instanceof Error ? (err.stack ?? err.message) : String(err);
  process.stderr.write(`[qwen-serve-bridge] unhandled rejection: ${detail}\n`);
  process.exit(1);
});

// Exit cleanly when stdio pipe closes (parent process gone)
// stdio のパイプが閉じたら（＝親プロセスがいなくなったら）きれいに終了する
process.stdin.on('close', shutdown);

// 【補足】トップレベル await（ESM モジュールでのみ可能）。接続後はプロセスが stdin を読み続けるため、
// 上のシグナル／stdin close ハンドラーが呼ばれるまで終了しない。
await server.instance.connect(transport);
