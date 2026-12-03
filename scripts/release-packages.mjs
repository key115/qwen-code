/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getWorkspacePackageJsonPaths } from './workspaces.js';

// 【補足】このファイルの役割: メイン CLI のリリースで一緒に公開（npm publish）する
// ワークスペースパッケージ名の一覧を決める。
// - RELEASE_WORKSPACES は scripts/assert-release-version.mjs が、INDEPENDENT_PACKAGES は
//   scripts/version.js が import して使う。
// - 直接実行すると（.github/workflows/release.yml から）公開対象のパッケージ名を 1 行ずつ標準出力する。

// 【補足】本体とは別のバージョン・別のリリース手順で公開される独立パッケージ。
// メインのリリース対象から除外し、version.js でもバージョン一括更新の対象外にする。
export const INDEPENDENT_PACKAGES = [
  '@qwen-code/sdk',
  '@qwen-code/mobile-mcp',
  '@qwen-code/browser-use',
  '@qwen-code/cua-sdk',
  '@qwen-code/node-repl-mcp',
  '@qwen-code/qwen-live',
];

// Resolve beside this script, not cwd: the push guard uses workflow-pinned
// manifests even when the release source comes from a different ref.
//
// 日本語
// カレントディレクトリ（cwd）ではなく、このスクリプトの置き場所を基準にルートを解決する。
// リリース対象のソースが別の ref から取得された場合でも、push ガードはワークフロー側で
// 固定したマニフェスト（package.json 群）を使う必要があるため。
// 【補足】ESM には CommonJS の __dirname が無いので、import.meta.url（file:// URL）から
// fileURLToPath → dirname でディレクトリを求めるのが定番の書き方。
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { workspaces } = JSON.parse(
  readFileSync(join(root, 'package.json'), 'utf8'),
);

// 【補足】ルート package.json の workspaces から各パッケージの package.json を読み、
// private でなく独立パッケージでもないものの name だけを集めた配列。
export const RELEASE_WORKSPACES = getWorkspacePackageJsonPaths(root, workspaces)
  .map((path) => JSON.parse(readFileSync(join(root, path), 'utf8')))
  .filter((pkg) => !pkg.private && !INDEPENDENT_PACKAGES.includes(pkg.name))
  .map((pkg) => pkg.name);

// 【補足】`node scripts/release-packages.mjs` として直接実行された場合だけ一覧を出力する
// （import された場合は何もしない。Python の `if __name__ == '__main__'` に相当）。
// audio-capture と external-context-mem0 は、対応する環境変数が 'true' のときだけ公開対象に含める。
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const name of RELEASE_WORKSPACES) {
    if (
      name === '@qwen-code/audio-capture' &&
      process.env.PUBLISH_AUDIO_CAPTURE !== 'true'
    )
      continue;
    if (
      name === '@qwen-code/external-context-mem0' &&
      process.env.PUBLISH_EXTERNAL_CONTEXT_MEM0 !== 'true'
    )
      continue;
    console.log(name);
  }
}
