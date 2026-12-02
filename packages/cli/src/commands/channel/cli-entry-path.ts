// 【補足】このファイルの役割: 実行中の CLI のエントリースクリプト（例: dist/cli.js）の絶対パスを返す。
// channel start（start.ts）や qwen serve（packages/cli/src/serve/run-qwen-serve.ts）が、
// チャネル用の子プロセス（ACP エージェントや daemon-worker）を「同じ CLI」で起動するために使う。
// config-utils.ts から再エクスポートもされている。
import * as path from 'node:path';

// 【補足】process.argv[1] は Node.js が実行しているスクリプトのパス（argv[0] は node 本体）。
// 取得できない（REPL 等）場合は子プロセスを起動できないので例外にする。
export function findCliEntryPath(): string {
  const mainModule = process.argv[1];
  if (mainModule) {
    return path.resolve(mainModule);
  }
  throw new Error('Cannot determine CLI entry path');
}
