#!/usr/bin/env node
/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: パッケージ @qwen-code/node-repl-mcp のエントリポイント（bin: node-repl-mcp）。
// - 引数なしで起動されたら、stdio 上で MCP サーバー（js / js_reset ツール）を立ち上げる（main()）。
// - 第 1 引数が `desktop-relay` なら、desktop-relay/cli.ts のサブコマンド処理に委譲する。
// - ライブラリとして import された場合は createNodeReplMcpServer などを再エクスポートするだけで、
//   main() は実行しない（isEntryPoint() で判定）。
// 関連: ./mcp-server.ts（MCP ツール定義）, ./kernel-manager.ts（カーネル子プロセス管理）。
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  createNodeReplMcpServer,
  resolveContextFromEnv,
} from './mcp-server.js';
import { createDebugLogger } from './debug-log.js';

export {
  createNodeReplMcpServer,
  resolveContextFromEnv,
  type NodeReplServerContext,
} from './mcp-server.js';

const debugLogger = createDebugLogger('node-repl');

// 【補足】stdio MCP サーバーとして起動する本体。シグナルや stdin の終了を検知して
// dispose()（カーネル子プロセスの停止）と server.close() を行ってから終了する。
async function main(): Promise<void> {
  const { server, dispose } = createNodeReplMcpServer(resolveContextFromEnv());

  // 【補足】shutdown は複数のイベント（SIGINT, stdin close など）から呼ばれうるため、
  // フラグで 2 回目以降を無視する。終了コードは process.exit() で確定させる。
  let shuttingDown = false;
  const shutdown = (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    void Promise.all([dispose(), server.close()])
      .catch(() => undefined)
      .finally(() => process.exit(code));
  };

  process.once('SIGINT', () => shutdown());
  process.once('SIGTERM', () => shutdown());
  process.once('SIGHUP', () => shutdown());
  // A stdio MCP host signals shutdown by closing our stdin. The SDK's stdio
  // transport only listens for 'data'/'error', so without these the server and
  // its kernel child would survive every host restart.
  //
  // 日本語
  // stdio で接続する MCP ホストは、こちらの stdin を閉じることで終了を通知する。
  // SDK の stdio トランスポートは 'data' / 'error' しか監視しないため、これらの
  // リスナーが無いと、ホストが再起動するたびにサーバーとカーネル子プロセスが残り続けてしまう。
  process.stdin.once('end', () => shutdown());
  process.stdin.once('close', () => shutdown());
  // Best-effort synchronous cleanup for any other exit path.
  // それ以外の終了経路に対する、ベストエフォートの同期的な後始末。
  // 【補足】'exit' イベント内では非同期処理は完了を待てないため、dispose() の同期部分
  // （子プロセスへの kill 送信など）だけが実質的に効く。
  process.on('exit', () => {
    void dispose();
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  debugLogger.debug('MCP server connected over stdio');
}

/**
 * True when this module is the process entry point. `process.argv[1]` is
 * resolved but not realpath'd (npm installs `bin` as a symlink) and may contain
 * characters that need URL encoding, so normalize both sides before comparing.
 *
 * 日本語
 * このモジュールがプロセスのエントリポイントであれば true。`process.argv[1]` は
 * パス解決はされているが realpath（シンボリックリンク解決）はされておらず（npm は `bin` を
 * シンボリックリンクとしてインストールする）、URL エンコードが必要な文字を含む場合もあるため、
 * 比較前に両者を正規化する。
 * 【補足】Python の `if __name__ == '__main__':` に相当する判定を ESM で行っている。
 */
function isEntryPoint(): boolean {
  const argv1 = process.argv[1];
  if (argv1 === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(argv1)).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const [command, ...rest] = process.argv.slice(2);
  // `desktop-relay` lends this server to a remote Qwen Code session; loaded
  // lazily so the plain MCP server never pulls in its WebSocket client.
  // `desktop-relay` はこのサーバーをリモートの Qwen Code セッションに貸し出すためのコマンド。
  // 通常の MCP サーバーが WebSocket クライアントを読み込まないよう、動的 import で遅延ロードする。
  const run =
    command === 'desktop-relay'
      ? import('./desktop-relay/cli.js')
          .then(({ runDesktopRelayCommand }) => runDesktopRelayCommand(rest))
          .then((code) => process.exit(code))
      : main();
  run.catch((error) => {
    // stderr — stdout is the JSON-RPC protocol channel.
    // stderr に出す（stdout は JSON-RPC プロトコル用のチャネルなので汚せない）。
    process.stderr.write(
      `[node-repl] fatal: ${
        error instanceof Error ? (error.stack ?? error.message) : String(error)
      }\n`,
    );
    process.exit(1);
  });
}
