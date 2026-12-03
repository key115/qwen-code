/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Build script for @qwen-code/node-repl-mcp.
 *
 * tsc compiles src/**.ts -> dist, but does NOT copy the runtime .mjs assets or
 * the tree-sitter JavaScript grammar wasm. This package ships its own copies
 * (it does not depend on qwen-code core's asset-copy pipeline), so we copy them
 * into dist/runtime/ here. resolveKernelPath() and the wasm loader probe
 * ./runtime/ relative to the compiled module, so this layout works in dist.
 *
 * 日本語
 * @qwen-code/node-repl-mcp のビルドスクリプト。
 *
 * tsc は src/**.ts を dist へコンパイルするが、実行時に使う .mjs ファイル群や
 * tree-sitter の JavaScript 文法 wasm はコピーしない。このパッケージは qwen-code core の
 * アセットコピー処理に依存せず自前のコピーを同梱するので、ここで dist/runtime/ にコピーする。
 * resolveKernelPath() と wasm ローダーはコンパイル済みモジュールからの相対パス ./runtime/ を
 * 探すため、この配置なら dist でもそのまま動く。
 *
 * 【補足】package.json の "build" スクリプト（npm run build）から実行される。手順は
 * 0. 掃除 → 1. tsc → 2. ランタイム .mjs コピー → 3. wasm コピー → 4. 出力確認 → 6. 実行ビット付与。
 * （番号 5 は元から欠番。）resolveKernelPath() は src/kernel-manager.ts、wasm の読み込みは
 * src/cell-transform.ts を参照。
 */
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const distRuntime = path.join(here, 'dist', 'runtime');

// 0. Clean dist AND the incremental build info together. Removing dist alone
//    would leave tsc's buildinfo claiming everything is up to date, so
//    `tsc --build` would emit nothing and produce an empty dist.
//
// 日本語
// 0. dist とインクリメンタルビルド情報（tsbuildinfo）を一緒に削除する。dist だけを消すと、
//    tsc の buildinfo が「すべて最新」と判断したままになり、`tsc --build` が何も出力せず
//    空の dist ができてしまう。
rmSync(path.join(here, 'dist'), { recursive: true, force: true });
rmSync(path.join(here, 'tsconfig.build.tsbuildinfo'), { force: true });

// 1. Compile TypeScript (tsconfig.build.json excludes *.test.ts from dist).
//    Resolve tsc through node rather than `npx` so this also works on Windows,
//    where execFileSync cannot resolve `npx.cmd` without a shell.
//
// 日本語
// 1. TypeScript をコンパイルする（tsconfig.build.json は *.test.ts を dist から除外する）。
//    `npx` ではなく node 経由で tsc を起動するのは Windows でも動かすため。Windows では
//    シェル無しの execFileSync が `npx.cmd` を解決できない。
execFileSync(
  process.execPath,
  [require.resolve('typescript/bin/tsc'), '--build', 'tsconfig.build.json'],
  { cwd: here, stdio: 'inherit' },
);

// 2. Copy the runtime .mjs kernel + module loader into dist/runtime.
// 2. 実行時に使う .mjs のカーネル（kernel.mjs）とモジュールローダーを dist/runtime にコピーする。
// 【補足】kernel.mjs は JavaScript セルを実行する子プロセス側のスクリプト（src/kernel-manager.ts が起動する）。
rmSync(distRuntime, { recursive: true, force: true });
mkdirSync(distRuntime, { recursive: true });
for (const asset of ['kernel.mjs', 'module-loader.mjs']) {
  cpSync(
    path.join(here, 'src', 'runtime', asset),
    path.join(distRuntime, asset),
  );
}

// 3. Copy the tree-sitter JavaScript grammar wasm from node_modules.
// 3. tree-sitter の JavaScript 文法 wasm を node_modules からコピーする。
// 【補足】パッケージ直下の node_modules と、ワークスペースのルート（../../node_modules）の順に探す
// （pnpm/npm ワークスペースでは依存がルートに置かれることがあるため）。
const grammarRelative = path.join(
  'tree-sitter-wasms',
  'out',
  'tree-sitter-javascript.wasm',
);
const grammarSource = [
  path.join(here, 'node_modules', grammarRelative),
  path.join(here, '..', '..', 'node_modules', grammarRelative),
].find(existsSync);
if (!grammarSource) {
  throw new Error(
    'node_repl JavaScript grammar asset (tree-sitter-javascript.wasm) was not found',
  );
}
cpSync(grammarSource, path.join(distRuntime, 'tree-sitter-javascript.wasm'));

// 4. Sanity-check the emit. A stale buildinfo or a misconfigured tsconfig can
//    make `tsc --build` silently emit nothing, leaving a dist that only has the
//    copied assets — which then fails at runtime instead of at build time.
//
// 日本語
// 4. 出力の健全性チェック。古い buildinfo や tsconfig の設定ミスで `tsc --build` が何も出力しないことがあり、
//    その場合 dist にはコピーしたアセットだけが残る。それではビルド時ではなく実行時に失敗するので、ここで検出する。
for (const required of ['index.js', 'kernel-manager.js', 'mcp-server.js']) {
  const emitted = path.join(here, 'dist', required);
  if (!existsSync(emitted)) {
    throw new Error(
      `build produced no dist/${required} — tsc emitted nothing (stale tsconfig.build.tsbuildinfo?)`,
    );
  }
}

// 6. Restore the execute bit on the bin entry. npm's bin-link chmods
//    dist/index.js at install time, but step 0 deletes that exact file and tsc
//    re-emits it as 0644, so after any rebuild node_modules/.bin/node-repl-mcp
//    points at a non-executable target and spawning it fails with EACCES before
//    the shebang is ever read. OR the exec bits into the existing mode instead
//    of setting 0o755, so a deliberately-private checkout stays private.
//
// 日本語
// 6. bin エントリ（dist/index.js）の実行ビットを戻す。npm の bin リンクはインストール時に
//    dist/index.js を chmod するが、手順 0 でそのファイル自体を削除し、tsc は 0644 で出力し直す。
//    そのため再ビルド後は node_modules/.bin/node-repl-mcp が実行不可のファイルを指し、
//    shebang が読まれる前に EACCES で起動に失敗する。0o755 を直接設定するのではなく既存のモードに
//    実行ビットを OR で足すので、意図的に非公開にしたチェックアウトは非公開のまま保たれる。
const binEntry = path.join(here, 'dist', 'index.js');
chmodSync(binEntry, statSync(binEntry).mode | 0o111);

console.log(`node-repl-mcp: runtime assets copied to ${distRuntime}`);
