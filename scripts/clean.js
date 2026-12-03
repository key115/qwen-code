/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//
// 【補足】このファイルの役割: `npm run clean`（package.json）で実行されるリポジトリ全体の掃除スクリプト。
// ルートの node_modules・bundle/・CLI の生成コード（packages/cli/src/generated/）、
// 全ワークスペースの dist/ と tsconfig.tsbuildinfo、VS Code 拡張の node_modules と .vsix を削除する。
// scripts/build.js からも参照される。CLI だけを軽く掃除したい場合は
// scripts/clean-package-build-artifacts.js を使う。

import { rmSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { globSync } from 'glob';
import { getWorkspacePackageJsonPaths } from './workspaces.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');

// remove npm install/build artifacts
// （npm install / ビルドで生成された成果物を削除する）
// 【補足】force: true は「存在しなくてもエラーにしない」（rm -rf 相当）。
rmSync(join(root, 'node_modules'), { recursive: true, force: true });
rmSync(join(root, 'bundle'), { recursive: true, force: true });
rmSync(join(root, 'packages/cli/src/generated/'), {
  recursive: true,
  force: true,
});
const RMRF_OPTIONS = { recursive: true, force: true };
// Dynamically clean dist directories in all workspaces
// （全ワークスペースの dist ディレクトリを動的に列挙して削除する）
// 【補足】ルート package.json の "workspaces"（glob パターン）を workspaces.js で展開し、
// 各パッケージの package.json パスを得る。パッケージを追加してもこのファイルの修正は不要。
const rootPackageJson = JSON.parse(
  readFileSync(join(root, 'package.json'), 'utf-8'),
);
// 【補足】pkgPath は "packages/core/package.json" のような package.json の相対パスなので、
// dirname でパッケージのディレクトリを得てから dist/ と tsconfig.tsbuildinfo を消す。
for (const pkgPath of getWorkspacePackageJsonPaths(
  root,
  rootPackageJson.workspaces,
)) {
  const pkgDir = dirname(join(root, pkgPath));
  rmSync(join(pkgDir, 'dist'), RMRF_OPTIONS);
  rmSync(join(pkgDir, 'tsconfig.tsbuildinfo'), { force: true });
}

// Clean up vscode-ide-companion package
// （vscode-ide-companion パッケージの掃除）
// 【補足】VS Code 拡張は独自の node_modules を持ち、パッケージングで .vsix を生成するため個別に消す。
rmSync(join(root, 'packages/vscode-ide-companion/node_modules'), {
  recursive: true,
  force: true,
});
// 【補足】.vsix は VS Code 拡張のパッケージファイル（vsce package の出力）。
const vsixFiles = globSync('packages/vscode-ide-companion/*.vsix', {
  cwd: root,
});
for (const vsixFile of vsixFiles) {
  rmSync(join(root, vsixFile), RMRF_OPTIONS);
}
