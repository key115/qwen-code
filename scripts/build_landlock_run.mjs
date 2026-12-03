/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Linux のサンドボックス補助バイナリ qwen-landlock-run（C 言語製）を、
// 指定アーキテクチャ（x64 / arm64）向けに静的リンクでビルドするスクリプト。
// 使い方: `node scripts/build_landlock_run.mjs <x64|arm64>`
// CI（.github/workflows/verify-landlock-helper.yml）から実行される。
// Landlock は Linux カーネルの権限制限機構で、シェルコマンド実行時にファイルアクセスを制限するのに使う。
// 出力先: packages/core/vendor/landlock-run/<arch>-linux/qwen-landlock-run
import { chmodSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arch = process.argv[2];
if (!['x64', 'arm64'].includes(arch)) {
  console.error('usage: node scripts/build_landlock_run.mjs <x64|arm64>');
  process.exit(2);
}

const source = path.join(
  root,
  'packages/core/vendor/landlock-run/src/qwen-landlock-run.c',
);
const output = path.join(
  root,
  `packages/core/vendor/landlock-run/${arch}-linux/qwen-landlock-run`,
);
mkdirSync(path.dirname(output), { recursive: true });

// 【補足】コンパイラは環境変数 CC で指定でき、既定は musl-gcc（glibc に依存しない静的バイナリを作るため）。
// CC が zig の場合は `zig cc -target <arch>-linux-musl` としてクロスコンパイルする。
// オプション: -Os（サイズ最適化）、-static（静的リンク）、-s（シンボル削除）、警告をすべてエラー扱い。
const compiler = process.env['CC'] || 'musl-gcc';
const compilerArgs =
  path.basename(compiler) === 'zig'
    ? [
        'cc',
        '-target',
        arch === 'x64' ? 'x86_64-linux-musl' : 'aarch64-linux-musl',
      ]
    : [];
const result = spawnSync(
  compiler,
  [
    ...compilerArgs,
    '-std=c11',
    '-Os',
    '-static',
    '-s',
    '-Wall',
    '-Wextra',
    '-Werror',
    '-o',
    output,
    source,
  ],
  { cwd: root, stdio: 'inherit' },
);
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
// 【補足】出来上がったファイルが本当に目的のアーキテクチャの Linux 実行ファイルかを ELF ヘッダーで確認する。
// - 先頭 4 バイトが ELF のマジックナンバー（0x7f 'E' 'L' 'F'）
// - header[4] === 2: 64 ビット、header[5] === 1: リトルエンディアン
// - オフセット 18 の e_machine: 62 = x86-64、183 = AArch64
// 違えば（クロスコンパイルの設定ミスなど）出力を削除してエラーにし、誤ったバイナリの同梱を防ぐ。
const header = readFileSync(output).subarray(0, 20);
const expectedMachine = arch === 'x64' ? 62 : 183;
if (
  header.length < 20 ||
  !header.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) ||
  header[4] !== 2 ||
  header[5] !== 1 ||
  header.readUInt16LE(18) !== expectedMachine
) {
  unlinkSync(output);
  throw new Error(`Compiler did not produce a Linux ${arch} ELF.`);
}
chmodSync(output, 0o755);
