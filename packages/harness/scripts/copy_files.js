#!/usr/bin/env node

/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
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
// （上記は Apache License 2.0 の定型ライセンス表記。訳は省略）
// 【補足】このファイルの役割: tsc はコンパイル対象の .ts 以外を dist/ に出力しないため、
// 実行時に必要な非 TypeScript ファイル（.md のプロンプト/スキル定義、.json、.toml、ネイティブ
// バイナリ .node / .exe など）を src/ から dist/src/ へ同じ構成でコピーする。
// build_package.js から `node ../scripts/copy_files.js` として、パッケージのディレクトリ内で呼ばれる。
// パッケージ名（カレントディレクトリ名）によって追加のコピーを行う（cli / core の分岐を参照）。

import fs from 'node:fs';
import path from 'node:path';

// 【補足】カレントディレクトリ名をパッケージ名として使う。'qoder' パッケージだけは
// ソースが src/ ではなく skills/ にあるため、コピー元を切り替える。
const packageName = path.basename(process.cwd());
const sourceDir = packageName === 'qoder' ? 'skills' : 'src';
const targetDir = path.join('dist', sourceDir);

const extensionsToCopy = ['.md', '.json', '.toml', '.cs', '.exe', '.node'];

// 【補足】source 以下を再帰的にたどり、extensionsToCopy の拡張子を持つファイルだけを
// target 側の同じ相対パスへコピーする（必要なディレクトリは先に作成する）。
function copyFilesRecursive(source, target) {
  if (!fs.existsSync(target)) {
    fs.mkdirSync(target, { recursive: true });
  }

  const items = fs.readdirSync(source, { withFileTypes: true });

  for (const item of items) {
    const sourcePath = path.join(source, item.name);
    const targetPath = path.join(target, item.name);

    if (item.isDirectory()) {
      copyFilesRecursive(sourcePath, targetPath);
    } else if (extensionsToCopy.includes(path.extname(item.name))) {
      fs.copyFileSync(sourcePath, targetPath);
    }
  }
}

if (!fs.existsSync(sourceDir)) {
  console.error(`Source directory ${sourceDir} not found.`);
  process.exit(1);
}

copyFilesRecursive(sourceDir, targetDir);

// Copy example extensions into the bundle.
// 拡張機能（extension）のサンプルをバンドルにコピーする。
// 【補足】examples 配下は .ts 等も含めて丸ごと必要なので、拡張子で絞らず cpSync で全体をコピーする。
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

// Copy Core's test template and built-in skills.
// Core のテスト用テンプレートと組み込みスキルをコピーする。
if (packageName === 'core') {
  // The shared test rig also runs from dist and loads this ESM template by path.
  // 共有テスト基盤（test rig）は dist からも実行され、この ESM テンプレートをパス指定で読み込むため。
  // 【補足】.mjs は extensionsToCopy に含まれないので、ここで個別にコピーしている。
  fs.copyFileSync(
    path.join(sourceDir, 'test-utils', 'test-mcp-server-template.mjs'),
    path.join(targetDir, 'test-utils', 'test-mcp-server-template.mjs'),
  );

  const builtinSkillsSource = path.join(sourceDir, 'skills', 'builtin');
  const builtinSkillsTarget = path.join(targetDir, 'skills', 'builtin');
  if (fs.existsSync(builtinSkillsSource)) {
    fs.cpSync(builtinSkillsSource, builtinSkillsTarget, { recursive: true });
  }
}

console.log('Successfully copied files.');
