/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Copy the already-built root dist/ folder into the extension dist/qwen-cli/.
 *
 * Assumes repoRoot/dist already exists (e.g. produced by `npm run bundle` and
 * optionally `npm run prepare:package`).
 *
 * 日本語
 * ビルド済みのリポジトリルート dist/ フォルダを、拡張機能の dist/qwen-cli/ にコピーする。
 *
 * repoRoot/dist が既に存在することを前提とする（例: `npm run bundle`、必要に応じて
 * `npm run prepare:package` で生成されたもの）。
 */

// 【補足】このファイルの役割: VS Code 拡張機能（VSIX）に qwen CLI 一式を同梱するためのコピー処理。
// scripts/prepackage.js の main() から `node scripts/copy-bundled-cli.js` として呼ばれる。
// 拡張機能は実行時にこの dist/qwen-cli/cli.js を子プロセスとして起動するため、
// ユーザーが qwen をグローバルインストールしていなくても動く。

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const extensionRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(extensionRoot, '..', '..');
const rootDistDir = path.join(repoRoot, 'dist');
const extensionDistDir = path.join(extensionRoot, 'dist');
const bundledCliDir = path.join(extensionDistDir, 'qwen-cli');

async function main() {
  const cliJs = path.join(rootDistDir, 'cli.js');
  const vendorDir = path.join(rootDistDir, 'vendor');

  if (!existsSync(cliJs) || !existsSync(vendorDir)) {
    throw new Error(
      `[copy-bundled-cli] Missing root dist artifacts. Expected:\n- ${cliJs}\n- ${vendorDir}\n\nRun root "npm run bundle" first.`,
    );
  }

  await fs.mkdir(extensionDistDir, { recursive: true });
  const existingNodeModules = path.join(bundledCliDir, 'node_modules');
  const tmpNodeModules = path.join(
    extensionDistDir,
    'qwen-cli.node_modules.tmp',
  );
  const keepNodeModules = existsSync(existingNodeModules);

  // Preserve destination node_modules if it exists (e.g. after packaging install).
  // コピー先に node_modules が既にあれば退避して残す（例: パッケージング時の npm install 後）。
  // 【補足】手順: (1) node_modules を一時ディレクトリへ rename で退避 → (2) qwen-cli を丸ごと削除して
  // ルート dist/ をコピー → (3) 退避した node_modules を戻す。
  // npm install のやり直し（時間がかかる）を避けつつ、CLI 本体だけを最新に差し替えるための工夫。
  if (keepNodeModules) {
    await fs.rm(tmpNodeModules, { recursive: true, force: true });
    await fs.rename(existingNodeModules, tmpNodeModules);
  }

  await fs.rm(bundledCliDir, { recursive: true, force: true });
  await fs.mkdir(bundledCliDir, { recursive: true });

  await fs.cp(rootDistDir, bundledCliDir, { recursive: true });

  if (keepNodeModules) {
    await fs.rename(tmpNodeModules, existingNodeModules);
  }

  console.log(`[copy-bundled-cli] Copied ${rootDistDir} -> ${bundledCliDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
