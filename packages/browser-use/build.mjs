/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: @qwen-code/browser-use パッケージのビルドスクリプト
// （package.json の "build" スクリプトで `node build.mjs` として実行され、その後 tsc で .d.ts を生成）。
// esbuild で次の 2 系統を dist/ に 1 ファイルずつバンドルする:
//   1. dist/index.js — node_repl カーネル内から import される Browser Use SDK 本体
//   2. dist/native-host.js と dist/scripts/*.js — Chrome 拡張と通信する Native Messaging Host と
//      その導入・スモークテスト用スクリプト（通常の Node プロセスで実行される）
// 最後に dist/index.js を実際に import して、ロード時エラーが無いことを確認する。
import { chmodSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(root, 'dist');
// The SDK checks that the playwright-core it resolves is the pinned one, so a
// runtime missing its bundled copy cannot silently load another install.
// SDK は解決した playwright-core が固定（pin）されたバージョンかを検査する。これにより、
// 同梱コピーを欠いたランタイムが別のインストールを黙って読み込むことを防ぐ。
// 【補足】esbuild の define で __QWEN_PLAYWRIGHT_CORE_VERSION__ をビルド時に文字列定数へ置換する
// （C のプリプロセッサマクロに近い）。値は package.json の dependencies に書かれたバージョン。
const manifest = JSON.parse(
  readFileSync(path.join(root, 'package.json'), 'utf8'),
);
const define = {
  __QWEN_PLAYWRIGHT_CORE_VERSION__: JSON.stringify(
    manifest.dependencies['playwright-core'],
  ),
};
// 【補足】ESM 出力では CommonJS の require / __filename / __dirname が未定義なので、
// バンドルされた依存がそれらを参照しても動くよう、ファイル先頭（banner）で定義し直す。
// Native Host とスクリプト群（2 回目の build）で使う。
const nodeBanner =
  "import { createRequire as __qwenCreateRequire } from 'node:module'; import { fileURLToPath as __qwenFileURLToPath } from 'node:url'; import { dirname as __qwenDirname } from 'node:path'; const require = __qwenCreateRequire(import.meta.url); const __filename = __qwenFileURLToPath(import.meta.url); const __dirname = __qwenDirname(__filename);";
// The bundled skill imports dist/index.js (staged as runtime/index.js) from
// inside the node_repl kernel: packages/node-repl/src/runtime/module-loader.mjs
// compiles absolute-path imports as vm.SourceTextModule in the kernel's
// untrusted vm context, which is built from Object.create(null), never defines
// a `process` global, and denies the `node:process` import specifier. The SDK
// reads process.env/process.platform, so bind `process` through createRequire,
// the one route the kernel leaves open. The load check at the bottom of this
// file runs in Node's main realm, where `process` is always a global, so it
// cannot detect this binding going missing; src/runtime-kernel.test.ts
// imports the SDK through the real kernel for that.
//
// 日本語
// 同梱スキルは dist/index.js（runtime/index.js として配置される）を node_repl カーネル内部から
// import する。packages/node-repl/src/runtime/module-loader.mjs は絶対パスの import を、
// カーネルの信頼されない vm コンテキストの中で vm.SourceTextModule としてコンパイルする。
// このコンテキストは Object.create(null) から作られ、グローバルの `process` を一切定義せず、
// `node:process` という import 指定子も拒否する。SDK は process.env / process.platform を
// 読むので、カーネルが唯一開けている経路である createRequire を通して `process` を束縛する。
// このファイル末尾のロード確認は Node のメインレルム（`process` が常にグローバルにある）で
// 動くため、この束縛が欠けても検出できない。その検出は src/runtime-kernel.test.ts が
// 本物のカーネル経由で SDK を import して行う。
const kernelBanner =
  "import { createRequire as __qwenCreateRequire } from 'node:module'; const process = __qwenCreateRequire(import.meta.url)('node:process');";

rmSync(dist, { recursive: true, force: true });

// 【補足】1 回目: SDK 本体（dist/index.js）。playwright-core は external にして同梱せず、
// 実行時に別途解決させる（上記のバージョン検査の対象）。
// トップレベル await はモジュール（.mjs）なので使える。
await build({
  absWorkingDir: root,
  entryPoints: {
    index: 'src/index.ts',
  },
  outdir: dist,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  banner: {
    js: kernelBanner,
  },
  packages: 'bundle',
  define,
  external: ['playwright-core', 'playwright-core/*'],
});

// 【補足】2 回目: Native Messaging Host と補助スクリプト群。'.wasm' を binary ローダーで
// バイト列として埋め込む（依存の一部が WebAssembly を使うため【推測】）。
await build({
  absWorkingDir: root,
  entryPoints: {
    'native-host': 'src/bridge/native-host/index.ts',
    'scripts/native-host-setup': 'scripts/native-host-setup.ts',
    'scripts/managed-chrome': 'scripts/managed-chrome.ts',
    'scripts/managed-chrome-preflight': 'scripts/managed-chrome-preflight.ts',
    'scripts/smoke-qwen-saucedemo': 'scripts/smoke-qwen-saucedemo.ts',
  },
  outdir: dist,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  banner: {
    js: nodeBanner,
  },
  packages: 'bundle',
  define,
  external: ['playwright-core', 'playwright-core/*'],
  loader: { '.wasm': 'binary' },
});

// 【補足】Chrome は Native Messaging Host を実行ファイルとして直接起動するため、
// 実行権限（0o755）を付ける。セットアップスクリプトも `#!/usr/bin/env node` で直接実行可能にする。
for (const executable of [
  path.join(dist, 'native-host.js'),
  path.join(dist, 'scripts/native-host-setup.js'),
]) {
  chmodSync(executable, 0o755);
}

// esbuild only proves the bundle parses; a load-time failure (a duplicate
// top-level binding, an unresolved external) would otherwise surface first in
// the Node kernel that imports the published artifact.
//
// 日本語
// esbuild が保証するのはバンドルが構文解析できることだけ。ロード時の失敗（トップレベル束縛の
// 重複や未解決の external など）は、そのままだと公開成果物を import する Node カーネルで
// 初めて表面化してしまうため、ここで実際に import して確かめる。
await import(pathToFileURL(path.join(dist, 'index.js')).href);
