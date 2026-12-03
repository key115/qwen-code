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
// 【補足】このファイルの役割: `npm run build`（ルートの package.json）の本体。リポジトリ全体をビルドする。
// 処理の流れ:
// 1. preflight(): node_modules が無ければ install、ink へのパッチ適用を確認
// 2. `npm run generate` でコード生成
// 3. pnpm でワークスペースの各パッケージを依存順にビルド（--cli-only なら CLI に必要なものだけ）
// 4. 設定スキーマ（settings schema）を生成
// 5. サンドボックスが有効な環境（BUILD_SANDBOX=1）ならコンテナイメージもビルド
// `--preflight` だけを付けると手順 1 で終了する（scripts/ci-build-cache.mjs が利用）。

import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');

// Shared with the incremental CI build (scripts/ci-build-cache.mjs), which
// rebuilds only changed workspaces and so never reaches the rest of this file.
// 差分ビルドを行う CI（scripts/ci-build-cache.mjs）と共有している。そちらは変更のあったワークスペースだけを
// 再ビルドするので、このファイルの残りの部分には到達しない。
const preflight = () => {
  // Install if node_modules was removed (e.g. via npm run clean or scripts/clean.js)
  // node_modules が削除されていたら（npm run clean や scripts/clean.js などで）インストールし直す
  if (!existsSync(join(root, 'node_modules'))) {
    execSync('corepack pnpm install --frozen-lockfile', {
      stdio: 'inherit',
      cwd: root,
    });
  }

  // The root postinstall applies patches/ink+7.0.3.patch, and packages/cli
  // compiles against ink types only that patch adds: an install that skipped
  // lifecycle scripts fails the build with ~50 errors that all blame ink. The
  // patch creates frame-controller.d.ts, which pristine ink@7.0.3 lacks.
  // ルートの postinstall が patches/ink+7.0.3.patch を適用し、packages/cli はそのパッチで追加される ink の型に
  // 依存してコンパイルしている。ライフサイクルスクリプトを飛ばしたインストールだと、すべて ink のせいに見える
  // 約 50 件のエラーでビルドが失敗する。パッチは素の ink@7.0.3 には無い frame-controller.d.ts を作るので、
  // その存在でパッチ適用済みかを判定する。
  // 【補足】未適用なら postinstall を 1 回だけ実行し、それでもダメなら原因を明示して終了する。
  const inkFrameController = join(
    root,
    'node_modules/ink/build/frame-controller.d.ts',
  );
  if (!existsSync(inkFrameController)) {
    execSync('npm run postinstall', { stdio: 'inherit', cwd: root });
    if (!existsSync(inkFrameController)) {
      console.error(
        'build: patches/ink+7.0.3.patch is not applied to node_modules/ink, so\n' +
          'packages/cli cannot typecheck against it. Run "npm run postinstall"\n' +
          'and resolve what patch-package reports.',
      );
      process.exit(1);
    }
  }
};

preflight();
if (process.argv.includes('--preflight')) {
  process.exit(0);
}

// build all workspaces/packages in dependency order
// 全ワークスペース／パッケージを依存関係の順にビルドする
// 【補足】まず `npm run generate` で生成コード（例: git コミット情報など）を作る。
execSync('npm run generate', { stdio: 'inherit', cwd: root });

// Select the CLI by path: the repository root has the same package name.
// CLI はパスで選択する（リポジトリのルートも同じパッケージ名を持つため）。
// 【補足】pnpm の `--filter "{./packages/cli}..."` は「CLI とその依存パッケージすべて」を意味する。
const cliOnly = process.argv.includes('--cli-only');
// Mobile MCP has an independent build and was never part of the root build.
// Mobile MCP は独立したビルドを持ち、もともとルートのビルドには含まれていない（なので通常時は除外）。
const filter = cliOnly
  ? '--filter "{./packages/cli}..." --filter @qwen-code/node-repl-mcp --filter @qwen-code/channel-plugin-example --filter @qwen-code/generated-ui'
  : '--filter "!@qwen-code/mobile-mcp"';
execSync(`corepack pnpm -r ${filter} run build`, {
  stdio: 'inherit',
  cwd: root,
});

execSync('node --import tsx/esm scripts/generate-settings-schema.ts', {
  stdio: 'inherit',
  cwd: root,
});

// also build container image if sandboxing is enabled
// skip (-s) npm install + build since we did that above
// サンドボックスが有効ならコンテナイメージもビルドする。
// 上で済ませたので npm install とビルドは省略する（-s）。
// 【補足】sandbox_command.js -q はサンドボックスのコマンド（docker/podman）が使えるかを調べ、使えなければ
// 例外になる。その場合やイメージビルドの失敗は catch で無視し、通常のビルドは成功扱いにする。
try {
  execSync('node scripts/sandbox_command.js -q', {
    stdio: 'inherit',
    cwd: root,
  });
  if (
    process.env.BUILD_SANDBOX === '1' ||
    process.env.BUILD_SANDBOX === 'true'
  ) {
    execSync('node scripts/build_sandbox.js -s', {
      stdio: 'inherit',
      cwd: root,
    });
  }
} catch {
  // ignore （無視する）
}
