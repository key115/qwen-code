#!/usr/bin/env node

/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// Copyright 2025 Google LLC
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
// 【補足】このファイルの役割: TypeScript のコンパイル（tsc）では .ts 以外のファイルが dist に
// コピーされないため、src/ 配下の .md / .json / .sb（macOS サンドボックスのプロファイル）と
// i18n のロケール .js を dist/src/ へコピーする。
// 各パッケージのビルド時に scripts/build_package.js から `node ../../scripts/copy_files.js`
// として、パッケージディレクトリを cwd にして実行される。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 【補足】コピー対象の拡張子。.sb は macOS の sandbox-exec 用プロファイル。
const extensionsToCopy = ['.md', '.json', '.sb'];

function isBundledSkillDesignDoc(normalizedPath) {
  // DESIGN.md files are maintainer design narratives, not runtime inputs
  // (see copy_bundle_assets.js); the transpiled build loads bundled skills
  // from dist/src/, so they must stay out of it too.
  // （DESIGN.md はメンテナー向けの設計解説で、実行時の入力ではない（copy_bundle_assets.js 参照）。
  // トランスパイル版ビルドは dist/src/ からバンドル済みスキルを読み込むため、ここにも含めない。）
  return (
    normalizedPath.startsWith('skills/bundled/') &&
    path.basename(normalizedPath) === 'DESIGN.md'
  );
}

// 【補足】source ディレクトリを再帰的に走査し、条件に合うファイルを target へコピーする。
// rootSourceDir はパス判定用の基準（src/）で、再帰中も固定のまま渡される。
function copyFilesRecursive(source, target, rootSourceDir) {
  if (!fs.existsSync(target)) {
    fs.mkdirSync(target, { recursive: true });
  }

  const items = fs.readdirSync(source, { withFileTypes: true });

  for (const item of items) {
    const sourcePath = path.join(source, item.name);
    const targetPath = path.join(target, item.name);
    const relativePath = path.relative(rootSourceDir, sourcePath);
    // 【補足】Windows の区切り文字 "\" を "/" に統一してから前方一致判定する。
    const normalizedPath = relativePath.replace(/\\/g, '/');

    if (item.isDirectory()) {
      // 【補足】browser-use / computer-use スキルはランタイム一式を別手順（copy_bundle_assets.js 等）で
      // 用意するため、ここではディレクトリごとスキップする。
      if (
        ['skills/bundled/browser-use', 'skills/bundled/computer-use'].includes(
          normalizedPath,
        )
      )
        continue;
      copyFilesRecursive(sourcePath, targetPath, rootSourceDir);
    } else {
      const ext = path.extname(item.name);
      // Copy standard extensions, or .js files in i18n/locales directory
      // Use path.relative for precise matching to avoid false positives
      // （標準の拡張子、または i18n/locales ディレクトリ内の .js ファイルをコピーする。
      // 誤検知を避けるため、path.relative で求めた相対パスで正確に判定する。）
      const isLocaleJs =
        ext === '.js' && normalizedPath.startsWith('i18n/locales/');
      if (
        (extensionsToCopy.includes(ext) || isLocaleJs) &&
        !isBundledSkillDesignDoc(normalizedPath)
      ) {
        fs.copyFileSync(sourcePath, targetPath);
      }
    }
  }
}

// 【補足】エントリーポイント。root は対象パッケージのディレクトリ（既定は cwd）。
// 1. src/ が無ければ異常終了
// 2. 古い browser-use / computer-use の成果物を dist から消す（前回ビルドの残骸対策）
// 3. src/ → dist/src/ へ再帰コピー
// 4. cli パッケージのときだけ拡張機能のサンプルもコピー
export function copyFiles({ root = process.cwd() } = {}) {
  const sourceDir = path.join(root, 'src');
  const targetDir = path.join(root, 'dist', 'src');

  if (!fs.existsSync(sourceDir)) {
    console.error(`Source directory ${sourceDir} not found.`);
    process.exit(1);
  }

  for (const name of ['browser-use', 'computer-use']) {
    fs.rmSync(path.join(targetDir, 'skills/bundled', name), {
      recursive: true,
      force: true,
    });
  }
  copyFilesRecursive(sourceDir, targetDir, sourceDir);

  const packageName = path.basename(root);
  // Copy example extensions into the bundle.
  // （拡張機能のサンプルをバンドルにコピーする。）
  if (packageName === 'cli') {
    const examplesSource = path.join(
      sourceDir,
      'commands',
      'extensions',
      'examples',
    );
    const examplesTarget = path.join(
      targetDir,
      'commands',
      'extensions',
      'examples',
    );
    if (fs.existsSync(examplesSource)) {
      fs.cpSync(examplesSource, examplesTarget, { recursive: true });
    }
  }

  console.log('Successfully copied files.');
}

if (isDirectRun()) {
  copyFiles();
}

// 【補足】`node copy_files.js` として直接実行されたかを判定する（import された場合は false）。
// 関数宣言は巻き上げ（hoisting）されるので、定義より前の 116 行目から呼べる。
function isDirectRun() {
  return process.argv[1]
    ? fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
    : false;
}
