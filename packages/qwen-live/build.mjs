/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Build script for @qwen-code/qwen-live.
 *
 * Cleans dist plus the incremental build info together (removing dist alone
 * leaves tsc's buildinfo claiming everything is up to date, so `tsc --build`
 * would emit nothing), compiles TypeScript, and sanity-checks the emit.
 *
 * 日本語
 * @qwen-code/qwen-live のビルドスクリプト。
 *
 * dist とインクリメンタルビルド情報（tsbuildinfo）を一緒に削除する（dist だけを消すと、tsc の
 * buildinfo が「すべて最新」と主張し続けるため `tsc --build` が何も出力しなくなる）。
 * その後 TypeScript をコンパイルし、出力が正しく生成されたかを簡易チェックする。
 * 【補足】package.json の build スクリプトから `node build.mjs` として実行される想定【推測】。
 * 最後のループで dist/index.js（CLI エントリ）と dist/daemon.js の存在を確認し、無ければ失敗させる。
 */
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));

rmSync(path.join(here, 'dist'), { recursive: true, force: true });
rmSync(path.join(here, 'tsconfig.build.tsbuildinfo'), { force: true });

// Resolve tsc through node rather than `npx` so this also works on Windows,
// where execFileSync cannot resolve `npx.cmd` without a shell.
// `npx` ではなく node 経由で tsc を解決・実行する。こうすると Windows でも動く
// （Windows では execFileSync がシェルなしでは `npx.cmd` を解決できないため）。
execFileSync(
  process.execPath,
  [require.resolve('typescript/bin/tsc'), '--build', 'tsconfig.build.json'],
  { cwd: here, stdio: 'inherit' },
);

for (const required of ['index.js', 'daemon.js']) {
  const emitted = path.join(here, 'dist', required);
  if (!existsSync(emitted)) {
    throw new Error(
      `build produced no dist/${required} — tsc emitted nothing (stale tsconfig.build.tsbuildinfo?)`,
    );
  }
}
