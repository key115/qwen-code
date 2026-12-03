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
// 【補足】このファイルの役割: 各ワークスペースパッケージの `build` スクリプト
// （例: packages/cli/package.json の "build": "node ../../scripts/build_package.js"）から呼ばれる共通ビルド処理。
// パッケージのディレクトリをカレントにして実行され、古い出力の削除 → tsc --build → 非 TS ファイルのコピー →
// dist/.last_build の作成を行う。

import { execSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// 【補足】カレントディレクトリがパッケージ内（パスに packages を含む）でなければ中止する。
// 以降の相対パス（dist、tsconfig.tsbuildinfo、../../scripts/copy_files.js）はパッケージディレクトリ基準のため。
if (!process.cwd().includes('packages')) {
  console.error('must be invoked from a package directory');
  process.exit(1);
}

// Clean this package's stale outputs first to avoid TS5055 when tsbuildinfo
// is out of sync with sources (e.g. after a version bump or branch switch)
// under composite project references. We delete files directly rather than
// using `tsc --build --clean`, because the latter walks project references
// and would wipe upstream packages already built by scripts/build.js.
// tsbuildinfo がソースと食い違っていると（バージョン更新やブランチ切り替えの後など）、composite な
// プロジェクト参照（project references）のもとで TS5055 エラーになるので、まずこのパッケージの古い出力を消す。
// `tsc --build --clean` を使わずファイルを直接消すのは、後者がプロジェクト参照をたどって、
// scripts/build.js がビルド済みの上流パッケージまで消してしまうため。
rmSync('dist', { recursive: true, force: true });
rmSync('tsconfig.tsbuildinfo', { force: true });

// build typescript files
// TypeScript ファイルをビルドする
execSync('tsc --build', { stdio: 'inherit' });

// copy .{md,json} files
// .md / .json ファイルをコピーする（tsc は .ts 以外を dist に出力しないため）
execSync('node ../../scripts/copy_files.js', { stdio: 'inherit' });

// touch dist/.last_build
// dist/.last_build を作る（中身は空。最終ビルド時刻の目印）
// 【補足】scripts/check-build-status.js がこのファイルの更新時刻とソースの更新時刻を比べ、
// ビルドが古くなっていないかを判定するのに使う。
writeFileSync(join(process.cwd(), 'dist', '.last_build'), '');
process.exit(0);
