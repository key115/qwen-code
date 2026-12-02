/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

// 【補足】このファイルの役割: 「今動いている qwen CLI 自身」を子プロセスとして再起動するための
// コマンドライン（argv）を組み立てる。Agent View の監視デーモン（supervisor）や
// PTY ホストプロセスを起動するときに使われる。
// 主な呼び出し元: supervisor-runner.ts（supervisor の起動）、pty-host-process.ts（PTY ホスト起動）、
// supervisor-dispatch.ts / supervisor-process.ts（ワーカー起動 argv の組み立て）。
// グローバルインストールの `qwen`、`node dist/cli.js`、開発時の `tsx src/*.ts` の 3 パターンに対応する。

// 【補足】process.argv[1] は Node.js が実行しているスクリプトのパス
// （process.argv[0] は node 実行ファイル自体）。取得できなければ PATH 上の `qwen` を使う。
export function getCurrentQwenCliEntrypoint(): string {
  const entry = process.argv[1];
  if (!entry) return 'qwen';
  // Absolute-ize so the persisted argv and the PTY spawn resolve the same
  // binary regardless of the supervisor daemon's cwd.
  //
  // 日本語
  // 実行ファイルを絶対パスにして、保存した argv と PTY の起動処理が、
  // 監視デーモンの作業ディレクトリにかかわらず同じ実行ファイルを参照するようにする。
  return path.isAbsolute(entry) ? entry : path.resolve(entry);
}

// 【補足】追加引数 args を付けた起動 argv を返す。戻り値の先頭要素が実行ファイル。
//   1. エントリポイント不明 → ['qwen', ...args]（PATH から探す）
//   2. DEV=true かつ .ts ファイル（npm run dev 時）→ [node, tsx の cli.mjs, entry.ts, ...args]
//      TypeScript を直接実行するため tsx ローダーを経由させる。tsx が無ければ例外。
//   3. それ以外 → [node, entry, ...args]（process.execPath は現在の node 実行ファイル）
// `readonly string[]` は読み取り専用配列型で、関数内で args を変更しないことを型で保証する。
export function buildCurrentQwenCliArgv(args: readonly string[]): string[] {
  const entrypoint = getCurrentQwenCliEntrypoint();
  if (entrypoint === 'qwen') {
    return ['qwen', ...args];
  }

  if (process.env['DEV'] === 'true' && entrypoint.endsWith('.ts')) {
    const tsxCli = findLocalTsxCli(entrypoint);
    if (tsxCli) {
      return [process.execPath, tsxCli, entrypoint, ...args];
    }
    throw new Error(
      `Cannot spawn supervisor: DEV=true with TypeScript entrypoint ${entrypoint} but tsx was not found. Run npm install.`,
    );
  }

  return [process.execPath, entrypoint, ...args];
}

// 【補足】npm run dev（scripts/dev.js）ではエントリポイントが packages/cli/index.ts なので、
// その 2 階層上（リポジトリルート）の node_modules 内にある tsx CLI を探す。
function findLocalTsxCli(entrypoint: string): string | undefined {
  const root = path.resolve(path.dirname(entrypoint), '..', '..');
  const tsxCli = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (fs.existsSync(tsxCli)) {
    return tsxCli;
  }
  return undefined;
}
