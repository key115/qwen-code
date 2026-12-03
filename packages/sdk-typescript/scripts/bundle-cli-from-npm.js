#!/usr/bin/env node

/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Bundles/copies the Qwen Code CLI from npm package into the SDK package dist/
 * so consumers don't need a separate CLI install.
 *
 * This script reads the CLI package path from CLI_PACKAGE_PATH environment variable
 * and copies the necessary files into the SDK dist/cli/ directory.
 *
 * 日本語
 * npm パッケージ版の Qwen Code CLI を SDK パッケージの dist/ に同梱（コピー）し、
 * SDK 利用者が CLI を別途インストールしなくて済むようにする。
 *
 * このスクリプトは環境変数 CLI_PACKAGE_PATH から CLI パッケージのパスを読み取り、
 * 必要なファイルを SDK の dist/cli/ ディレクトリにコピーする。
 *
 * 【補足】このファイルの役割:
 * .github/workflows/release-sdk.yml の SDK リリース処理から `node scripts/bundle-cli-from-npm.js` として実行される。
 * リリース時は npm に公開済みの CLI パッケージ（tarball を展開したもの）を同梱するのがこのスクリプト、
 * ローカルの prepack ではリポジトリ内でビルドした CLI を同梱する bundle-cli.js を使う（役割は同じで取得元が違う）。
 * SDK の実行時は、利用者が CLI のパスを指定しなければ src/utils/cliPath.ts がこの dist/cli/cli.js を探して使う。
 */

import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const sdkRoot = join(__dirname, '..');

// 【補足】コピー元のディレクトリが存在するときだけ再帰コピーする（CLI のバージョンによって無いことがあるため任意扱い）。
function copyOptionalDir(source, destination, label) {
  if (existsSync(source)) {
    cpSync(source, destination, { recursive: true });
    console.log(`[sdk bundle] ✓ ${label}/ copied`);
  }
}

function main() {
  // Get CLI package path from environment variable
  // 環境変数から CLI パッケージのパスを取得する
  const cliPackagePath = process.env.CLI_PACKAGE_PATH;
  if (!cliPackagePath) {
    throw new Error(
      '[sdk bundle] CLI_PACKAGE_PATH environment variable is required. ' +
        'Please set it to the path where the CLI npm package was extracted.',
    );
  }

  const cliDistDir = cliPackagePath;
  const sdkCliDistDir = join(sdkRoot, 'dist', 'cli');

  // Verify CLI package exists
  // CLI パッケージが存在することを確認する
  if (!existsSync(cliDistDir)) {
    throw new Error(
      `[sdk bundle] CLI package not found at: ${cliDistDir}. ` +
        `Make sure the CLI package was downloaded and extracted correctly.`,
    );
  }

  // Verify SDK dist exists
  // SDK の dist/ が存在することを確認する（先に build.js でビルドしておく必要がある）
  if (!existsSync(join(sdkRoot, 'dist'))) {
    throw new Error(
      '[sdk bundle] SDK dist/ not found. Run `npm run build` in packages/sdk-typescript first.',
    );
  }

  // Clean and create SDK CLI directory
  // SDK の CLI 用ディレクトリを一度削除して作り直す（古いファイルを残さないため）
  rmSync(sdkCliDistDir, { recursive: true, force: true });
  mkdirSync(sdkCliDistDir, { recursive: true });

  console.log('[sdk bundle] Copying CLI from npm package...');
  console.log(`[sdk bundle] Source: ${cliDistDir} (package root)`);
  console.log(`[sdk bundle] Destination: ${sdkCliDistDir}`);

  // Copy main CLI file
  // CLI 本体のファイル（cli.js）をコピーする
  // 【補足】cli.js は必須（無ければエラー）。続く chunks（分割されたコード）、vendor（同梱の外部ツール）、
  // locales（多言語メッセージ）は存在すればコピーする。
  const cliJsSource = join(cliDistDir, 'cli.js');
  if (!existsSync(cliJsSource)) {
    throw new Error(
      `[sdk bundle] cli.js not found in CLI package at: ${cliJsSource}`,
    );
  }
  cpSync(cliJsSource, join(sdkCliDistDir, 'cli.js'));
  console.log('[sdk bundle] ✓ cli.js copied');

  copyOptionalDir(
    join(cliDistDir, 'chunks'),
    join(sdkCliDistDir, 'chunks'),
    'chunks',
  );
  copyOptionalDir(
    join(cliDistDir, 'vendor'),
    join(sdkCliDistDir, 'vendor'),
    'vendor',
  );
  copyOptionalDir(
    join(cliDistDir, 'locales'),
    join(sdkCliDistDir, 'locales'),
    'locales',
  );

  console.log('[sdk bundle] CLI bundled successfully from npm package');
}

main();
