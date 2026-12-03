/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';

// 【補足】このファイルの役割: ターミナル UI ライブラリ OpenTUI が実行時に必要とする
// ネイティブライブラリ（.so / .dylib）や構文ハイライト用アセット（tree-sitter の .wasm、
// .scm クエリ）を、配布パッケージに同梱するための準備を行う。
// - scripts/prepare-package.js: npm 配布用 dist に OpenTUI アセットを配置し、
//   Bun のプラットフォーム別パッケージを optionalDependencies に加える。
// - scripts/build-standalone-release.js: スタンドアロン版のビルドで OpenTUI の
//   プラットフォーム別パッケージを取得する。

// 【補足】npm 配布時に optionalDependencies として追加する Bun のプラットフォーム別
// パッケージとそのバージョン。npm は利用者の OS/CPU に合うものだけをインストールする。
export const NPM_BUN_OPTIONAL_DEPENDENCIES = Object.fromEntries(
  [
    '@oven/bun-darwin-aarch64',
    '@oven/bun-darwin-x64',
    '@oven/bun-linux-aarch64',
    '@oven/bun-linux-x64',
  ].map((name) => [name, '1.4.4']),
);

// 【補足】OpenTUI のプラットフォーム別パッケージ名 → その中のネイティブライブラリのファイル名。
export const NPM_OPENTUI_NATIVE_ASSETS = {
  '@opentui/core-darwin-arm64': 'libopentui.dylib',
  '@opentui/core-darwin-x64': 'libopentui.dylib',
  '@opentui/core-linux-arm64': 'libopentui.so',
  '@opentui/core-linux-x64': 'libopentui.so',
};

// 【補足】プラットフォームに依存しない共通アセット（パーサーのワーカー、言語ごとの
// ハイライトクエリと tree-sitter の WebAssembly 文法）。すべて揃っていることを検証する。
export const OPENTUI_COMMON_ASSETS = [
  '@opentui/core/parser.worker.js',
  '@opentui/core/assets/javascript/highlights.scm',
  '@opentui/core/assets/javascript/tree-sitter-javascript.wasm',
  '@opentui/core/assets/typescript/highlights.scm',
  '@opentui/core/assets/typescript/tree-sitter-typescript.wasm',
  '@opentui/core/assets/markdown/highlights.scm',
  '@opentui/core/assets/markdown/injections.scm',
  '@opentui/core/assets/markdown/tree-sitter-markdown.wasm',
  '@opentui/core/assets/markdown_inline/highlights.scm',
  '@opentui/core/assets/markdown_inline/tree-sitter-markdown_inline.wasm',
  '@opentui/core/assets/zig/highlights.scm',
  '@opentui/core/assets/zig/tree-sitter-zig.wasm',
  'web-tree-sitter/tree-sitter.wasm',
];

// 【補足】pnpm-lock.yaml の packages セクションのキー（`name@version` 形式）から、
// 各パッケージのロック済みバージョンをちょうど 1 つ見つけて返す。0 個や複数の場合は
// 例外にする（どのバージョンを入れるべきか確定できないため）。
function lockedVersions(rootDir, packageNames) {
  const keys = Object.keys(
    parseYaml(fs.readFileSync(path.join(rootDir, 'pnpm-lock.yaml'), 'utf8'))
      ?.packages ?? {},
  );
  return Object.fromEntries(
    packageNames.map((name) => {
      const versions = keys
        .filter((key) => key.startsWith(`${name}@`))
        .map((key) => key.slice(name.length + 1));
      if (versions.length !== 1) {
        throw new Error(
          `OpenTUI platform package version is not locked for ${name}`,
        );
      }
      return [name, versions[0]];
    }),
  );
}

// 【補足】OpenTUI のプラットフォーム別パッケージを、ロックファイルと同じバージョンで
// 一時ディレクトリ（runtimeDir/opentui-modules）に npm install し、その node_modules の
// パスを返す。
// - pnpm のワークスペースは自分のプラットフォーム用しかインストールしないので、
//   全プラットフォーム分を `--force`（OS/CPU 不一致を無視）で取得している【推測】。
// - `--ignore-scripts` でインストールスクリプトを実行させない（安全のため）。
// - npm_execpath は `npm run` 経由で実行されたときに npm が設定する npm 本体のパス。
// - インストール後、各 package.json の name/version がロックと一致するか再確認する。
export function stageOpenTuiPackages(rootDir, runtimeDir, packageNames) {
  const installDir = path.join(runtimeDir, 'opentui-modules');
  fs.mkdirSync(installDir, { recursive: true });
  const npmExecPath = process.env.npm_execpath;
  if (!npmExecPath) {
    throw new Error('npm_execpath is unavailable; run packaging via npm run');
  }
  const versions = lockedVersions(rootDir, packageNames);
  execFileSync(
    process.execPath,
    [
      npmExecPath,
      'install',
      '--prefix',
      installDir,
      '--package-lock=false',
      '--no-save',
      '--ignore-scripts',
      '--force',
      '--no-audit',
      '--no-fund',
      ...Object.entries(versions).map(
        ([name, version]) => `${name}@${version}`,
      ),
    ],
    { cwd: rootDir, stdio: 'inherit' },
  );
  const modulesDir = path.join(installDir, 'node_modules');
  for (const [name, version] of Object.entries(versions)) {
    const installed = JSON.parse(
      fs.readFileSync(path.join(modulesDir, name, 'package.json'), 'utf8'),
    );
    if (installed.name !== name || installed.version !== version) {
      throw new Error(
        `Staged OpenTUI package does not match ${name}@${version}`,
      );
    }
  }
  return modulesDir;
}

// 【補足】npm 配布用の dist/opentui-assets/ にネイティブライブラリをコピーし
// （modulesDir があれば）、共通アセットとネイティブライブラリがすべて存在するかを検証する。
// 1 つでも欠けていれば例外で止め、壊れたパッケージを公開しないようにする。
export function prepareNpmOpenTuiAssets(distDir, modulesDir) {
  const assetRoot = path.join(distDir, 'opentui-assets');
  if (modulesDir) {
    for (const [name, library] of Object.entries(NPM_OPENTUI_NATIVE_ASSETS)) {
      const destination = path.join(assetRoot, name, library);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(path.join(modulesDir, name, library), destination);
    }
  }
  const required = [
    ...OPENTUI_COMMON_ASSETS,
    ...Object.entries(NPM_OPENTUI_NATIVE_ASSETS).map(
      ([name, library]) => `${name}/${library}`,
    ),
  ];
  for (const key of required) {
    let present = false;
    try {
      present = fs.statSync(path.join(assetRoot, key)).isFile();
    } catch {
      // Report the asset key instead of an absolute temporary staging path.
      // 一時的な配置先の絶対パスではなく、アセットのキーでエラーを報告する。
    }
    if (!present)
      throw new Error(`Required npm OpenTUI asset not found: ${key}`);
  }
}
