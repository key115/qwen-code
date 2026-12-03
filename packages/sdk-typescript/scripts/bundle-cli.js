/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Bundles/copies the Qwen Code CLI into the SDK package dist/ so consumers
 * don't need a separate CLI install.
 *
 * This is intentionally NOT part of the SDK "build" step; it is a packaging
 * concern (run via npm lifecycle hooks like prepack/prepublishOnly).
 *
 * 日本語
 * Qwen Code CLI を SDK パッケージの dist/ に同梱（コピー）し、SDK 利用者が CLI を別途インストールしなくて済むようにする。
 *
 * これは意図的に SDK の "build" 手順には含めていない。パッケージング（公開物の作成）の関心事であり、
 * prepack / prepublishOnly のような npm ライフサイクルフックから実行される。
 *
 * 【補足】このファイルの役割:
 * package.json の "bundle:cli" スクリプト（prepack / prepublishOnly から呼ばれる）の本体。
 * リポジトリ直下で `npm run bundle` により作られる dist/cli.js（esbuild で 1 ファイルにまとめた CLI）を、
 * packages/sdk-typescript/dist/cli/ にコピーする。直下の bundle がまだ無ければ自動で作る。
 * リリース CI では、代わりに npm 公開済みの CLI を使う bundle-cli-from-npm.js が使われる。
 */

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const sdkRoot = join(__dirname, '..');
const repoRoot = join(sdkRoot, '..', '..');

// 【補足】外部コマンドを同期実行し、失敗（起動エラーまたは終了コードが 0 以外）なら例外を投げる小さなヘルパー。
// Windows では npm.cmd のようなバッチファイルを起動するため shell: true にする必要がある。
function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    ...opts,
  });
  if (res.error) throw res.error;
  if (typeof res.status === 'number' && res.status !== 0) {
    throw new Error(
      `Command failed (${res.status}): ${cmd} ${args.map((a) => JSON.stringify(a)).join(' ')}`,
    );
  }
}

// 【補足】リポジトリ直下の dist/cli.js が無ければ `npm run bundle` を実行して作る。
function ensureRootBundle() {
  const rootDistDir = join(repoRoot, 'dist');
  const rootCliJs = join(rootDistDir, 'cli.js');
  if (existsSync(rootCliJs)) return;

  console.log(
    '[sdk prepack] Root CLI bundle missing; running `npm run bundle`',
  );
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  run(npm, ['run', 'bundle'], { cwd: repoRoot });
}

// 【補足】コピー元のディレクトリが存在するときだけ再帰コピーする（chunks / vendor / locales は任意）。
function copyOptionalDir(source, destination, label) {
  if (existsSync(source)) {
    cpSync(source, destination, { recursive: true });
    console.log(`[sdk prepack] ✓ ${label}/ copied`);
  }
}

// 【補足】処理の流れ: 1. 直下の CLI バンドルを用意 → 2. SDK の dist/ があるか確認（先に build が必要）
// → 3. dist/cli/ を作り直す → 4. cli.js と付随ディレクトリをコピーする。
function main() {
  ensureRootBundle();

  const rootDistDir = join(repoRoot, 'dist');
  const rootCliJs = join(rootDistDir, 'cli.js');
  const cliDistDir = join(sdkRoot, 'dist', 'cli');

  if (!existsSync(join(sdkRoot, 'dist'))) {
    throw new Error(
      '[sdk prepack] SDK dist/ not found. Run `npm run build` in packages/sdk-typescript first.',
    );
  }

  rmSync(cliDistDir, { recursive: true, force: true });
  mkdirSync(cliDistDir, { recursive: true });

  console.log('[sdk prepack] Copying CLI bundle into SDK dist/...');
  cpSync(rootCliJs, join(cliDistDir, 'cli.js'));

  copyOptionalDir(
    join(rootDistDir, 'chunks'),
    join(cliDistDir, 'chunks'),
    'chunks',
  );
  copyOptionalDir(
    join(rootDistDir, 'vendor'),
    join(cliDistDir, 'vendor'),
    'vendor',
  );
  copyOptionalDir(
    join(rootDistDir, 'locales'),
    join(cliDistDir, 'locales'),
    'locales',
  );

  console.log('[sdk prepack] CLI bundle copied successfully');
}

main();
