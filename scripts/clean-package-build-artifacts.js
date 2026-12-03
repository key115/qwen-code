#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI のビルドに関わるワークスペースパッケージの
// ビルド成果物（dist/ と tsconfig.tsbuildinfo）だけを削除する小さな掃除スクリプト。
// - package.json の "check:serve-fast-path-bundle" で、クリーンな状態から CLI だけを
//   ビルドし直す前に `node scripts/clean-package-build-artifacts.js` として実行される。
// - scripts/clean.js（全ワークスペース + node_modules を消す）より範囲が狭く、
//   依存パッケージを再インストールせずに「古い dist が残っていて検査が誤って通る」事態を防ぐ。
// - テスト: scripts/tests/clean-package-build-artifacts.test.js
import { rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 【補足】ESM（"type": "module"）には CommonJS の __dirname が無いため、
// import.meta.url（このファイルの file:// URL）からディレクトリパスを自作している。
const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = join(__dirname, '..');
const RMRF_OPTIONS = { recursive: true, force: true };
// 【補足】CLI のビルド（npm run build -- --cli-only）が対象とするパッケージ一覧。
// ここに無いパッケージ（desktop 等）の dist は消さない。
const CLI_BUILD_PACKAGE_PATHS = [
  'packages/network-policy',
  'packages/core',
  'packages/web-templates',
  'packages/channels/base',
  'packages/channels/telegram',
  'packages/channels/weixin',
  'packages/channels/dingtalk',
  'packages/channels/dws',
  'packages/channels/email',
  'packages/channels/wecom',
  'packages/channels/feishu',
  'packages/channels/generic-webhook',
  'packages/channels/qqbot',
  'packages/channels/github',
  'packages/channels/msteams',
  'packages/channels/plugin-example',
  'packages/audio-capture',
  'packages/acp-bridge',
  'packages/sdk-typescript',
  'packages/cli',
];

// 【補足】各パッケージの dist/ ディレクトリと TypeScript のインクリメンタルビルド情報
// （tsconfig.tsbuildinfo）を削除する。tsbuildinfo が残ると tsc が「変更なし」と判断して
// dist を再生成しないことがあるため、両方セットで消す。
// 引数はテストから一時ディレクトリを渡せるようにするためのもの（既定はリポジトリルート）。
export function cleanPackageBuildArtifacts({
  root = DEFAULT_ROOT,
  packagePaths = CLI_BUILD_PACKAGE_PATHS,
} = {}) {
  for (const pkgPath of packagePaths) {
    const pkgDir = join(root, pkgPath);
    rmSync(join(pkgDir, 'dist'), RMRF_OPTIONS);
    rmSync(join(pkgDir, 'tsconfig.tsbuildinfo'), { force: true });
  }
}

// 【補足】「このファイルが直接 `node xxx.js` で実行されたときだけ」処理を走らせる判定。
// Java の `public static void main` に相当する。テストから import された場合は実行しない。
if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  cleanPackageBuildArtifacts();
}
