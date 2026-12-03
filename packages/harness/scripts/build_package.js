/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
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
// （上記は Apache License 2.0 の定型ライセンス表記。訳は省略）
// 【補足】このファイルの役割: packages/harness 配下の各パッケージ（resource / core / cli）の
// package.json の "build" スクリプト（`node ../scripts/build_package.js`）から呼ばれる共通ビルド処理。
// パッケージのディレクトリをカレントディレクトリとして実行され、次の順に処理する:
//   1. tsc --build --force で TypeScript をコンパイルし dist/ に出力
//   2. copy_files.js で .md / .json などコンパイル対象外のファイルを dist/ にコピー
//   3. dist/.last_build という空ファイルを作り、ビルド完了の印にする
// execSync は子プロセスを同期実行する（Java の ProcessBuilder.start().waitFor() に近い）。
// 失敗すると例外が投げられ、スクリプト全体が異常終了する。

import { execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// 【補足】相対パス（../scripts/copy_files.js や dist/）を前提にしているため、
// パッケージのディレクトリ以外から誤って実行された場合はすぐに止める。
if (!process.cwd().includes('packages')) {
  console.error('must be invoked from a package directory');
  process.exit(1);
}

// build typescript files
// TypeScript ファイルをビルドする。
// Force rebuild so stale *.tsbuildinfo cannot claim success after dist/ was
// removed or partially cleaned by a branch update.
// ブランチ更新で dist/ が削除・一部削除された後に、古い *.tsbuildinfo（インクリメンタルビルドの記録）が
// 「ビルド済み」と誤判定しないよう、強制的に再ビルドする。
execSync('tsc --build --force', { stdio: 'inherit' });

// copy .{md,json} files
// .md / .json などのファイルをコピーする。
execSync('node ../scripts/copy_files.js', { stdio: 'inherit' });

// touch dist/.last_build
// dist/.last_build を作成（更新）する。
writeFileSync(join(process.cwd(), 'dist', '.last_build'), '');
process.exit(0);
