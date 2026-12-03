/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { format } from 'node:util';

// 【補足】このファイルの役割: node-repl MCP サーバー用の最小限のデバッグロガー。
// node-repl パッケージは core に依存しない単独配布物なので、core の createDebugLogger を使わず自前で持つ。
// 利用箇所: src/index.ts、src/mcp-server.ts、src/output-adapter.ts など。テスト: src/debug-log.test.ts。

/**
 * Minimal env-gated debug logger, a standalone replacement for qwen-code core's
 * `createDebugLogger`. Enabled when `QWEN_NODE_REPL_DEBUG` is set to a truthy
 * value (anything other than '', '0', 'false', 'off', 'no'). Output goes to
 * stderr so it never pollutes the MCP stdio protocol channel on stdout.
 *
 * 日本語
 * 環境変数で有効化する最小限のデバッグロガー。qwen-code core の `createDebugLogger` を
 * 単独で置き換えるもの。`QWEN_NODE_REPL_DEBUG` が真とみなせる値
 * （''、'0'、'false'、'off'、'no' 以外）のときに有効になる。出力は stderr に書くので、
 * stdout 上の MCP stdio プロトコル通信を汚さない。
 */
export interface DebugLogger {
  isEnabled: () => boolean;
  debug: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

// 【補足】呼び出しのたびに環境変数を読み直す（実行中に環境変数を変えても反映される。テストでも切り替えやすい）。
function debugEnabled(): boolean {
  const value = process.env['QWEN_NODE_REPL_DEBUG'];
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return !['', '0', 'false', 'off', 'no'].includes(normalized);
}

export function createDebugLogger(namespace: string): DebugLogger {
  const prefix = `[${namespace}]`;
  const emit = (...args: unknown[]) => {
    if (!debugEnabled()) return;
    // stderr only — stdout carries the MCP JSON-RPC stream. Written directly
    // rather than via console.* so nothing can be redirected onto stdout.
    // stderr のみに書く。stdout は MCP の JSON-RPC ストリームが流れるため。console.* を使わず
    // 直接書き込むので、何かの拍子に stdout へリダイレクトされることもない。
    process.stderr.write(`${format(prefix, ...args)}\n`);
  };
  // 【補足】レベル（debug/info/warn/error）による区別はせず、すべて同じ出力関数を使う。
  return {
    isEnabled: debugEnabled,
    debug: emit,
    info: emit,
    warn: emit,
    error: emit,
  };
}
