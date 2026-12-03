/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: bwrap サンドボックス試作（prototype）の「検証用インストール一式」を作るビルドスクリプト。
// 使い方: `node scripts/sandbox-prototype/build.mjs /absolute/empty/install`
// 手順:
//   1. api.mjs を入口に core のシェル実行サービス等を esbuild で shell-service.mjs に 1 ファイル化する。
//   2. サンドボックス内で動く補助プロセス（bwrap relay とファイル worker）を別ファイルとしてバンドルする。
//   3. verify.mjs をコピーし、入力ソースと出力物の SHA-256 ハッシュ、Git リビジョン、
//      作業ツリーが未コミット変更を含むか（dirty）を manifest.json に記録する。
// 生成物は別ホスト（Linux）へ持っていって verify.mjs で検証する想定（docs/design/2026-09-17-bwrap-execution-foundation.md 参照）。
// manifest により「どのソースからビルドしたものを検証したか」を後から証明できる。

import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const source = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(source, '../..');
// 【補足】出力先は第 1 引数で受け取る。相対パスや既存ファイル入りのディレクトリは、
// 古い成果物が混ざってハッシュ記録が嘘になるのを防ぐため拒否する。
const output = process.argv[2];
if (!output || !path.isAbsolute(output)) {
  throw new Error(
    'Supply an absolute, empty prototype installation directory.',
  );
}
await mkdir(output, { recursive: true });
if ((await readdir(output)).length) throw new Error('Output must be empty.');
// 【補足】メインのバンドル。node-pty はネイティブモジュール（C++ アドオン）でバンドルできないため
// external 指定し、実行時に別途インストールしたものを読み込ませる。
// banner の createRequire は、ESM 出力の中で CommonJS の require() を使う依存が動くようにするための定型処理
// （ESM には require が存在しないため）。metafile: true で入力ファイル一覧を後のハッシュ記録に使う。
const result = await build({
  absWorkingDir: root,
  entryPoints: ['scripts/sandbox-prototype/api.mjs'],
  outfile: path.join(output, 'shell-service.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['@lydell/node-pty', 'node-pty'],
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
  metafile: true,
});
// 【補足】サンドボックス内で別プロセスとして起動される relay とファイル worker を独立したファイルとして出力する。
// entryPoints をオブジェクトで渡すと、キー名（sandboxBwrapRelay など）が出力ファイル名になる。
const workers = await build({
  absWorkingDir: root,
  entryPoints: {
    sandboxBwrapRelay: 'packages/core/src/sandbox/bwrap-relay.ts',
    sandboxFileWorker: 'packages/core/src/sandbox/file-worker.ts',
  },
  outdir: output,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  metafile: true,
});
// 【補足】出力ディレクトリの .mjs 以外の .js も ESM として扱わせるための package.json。
await writeFile(path.join(output, 'package.json'), '{"type":"module"}\n');
const hash = async (file) =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex');
// 【補足】バンドルに含まれた全ソースファイル（esbuild の metafile.inputs）のハッシュを記録する。
const inputs = {};
for (const file of Object.keys({
  ...result.metafile.inputs,
  ...workers.metafile.inputs,
})) {
  inputs[file] = await hash(path.resolve(root, file));
}
for (const name of ['verify.mjs']) {
  await copyFile(path.join(source, name), path.join(output, name));
}
// 【補足】出力ディレクトリ内の全成果物のハッシュ。検証時の改ざん・取り違え検出に使う。
const artifacts = {};
for (const name of await readdir(output)) {
  artifacts[name] = await hash(path.join(output, name));
}
// 【補足】未コミット変更があると、Git リビジョンだけではソースを特定できないので dirty フラグとして残す。
const dirty =
  execFileSync('git', ['status', '--porcelain'], {
    cwd: root,
    encoding: 'utf8',
  }).trim() !== '';
await writeFile(
  path.join(output, 'manifest.json'),
  JSON.stringify(
    {
      revision: execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: root,
        encoding: 'utf8',
      }).trim(),
      dirty,
      inputs,
      artifacts,
    },
    null,
    2,
  ) + '\n',
);
if (dirty) console.warn('WARNING: prototype built from a dirty worktree.');
console.log(`Prototype installed at ${output}`);
