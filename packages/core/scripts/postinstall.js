#!/usr/bin/env node

/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: npm の postinstall スクリプト（packages/core/package.json の
// "postinstall": "node scripts/postinstall.js"）。@qwen-code/qwen-code-core のインストール直後に自動実行され、
// 同梱しているネイティブバイナリを実行可能な状態に整える。
//   1. ripgrep（rg: 高速なファイル内検索ツール。Grep ツール等が使う）に実行権限を付け、macOS では
//      ダウンロード由来の隔離属性（quarantine）を外す。
//   2. Linux では Landlock（カーネルのサンドボックス機構）用ヘルパー qwen-landlock-run に実行権限を付ける。
// 【補足】npm パッケージとして配布すると実行権限が落ちることがあるため、この処理が無いと
// rg やサンドボックスヘルパーの起動が「Permission denied」で失敗しうる。
// どんな失敗でも例外を外に出さないのは、postinstall が失敗すると npm install 全体が失敗するため。
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

// 【補足】ESM には CommonJS の __filename / __dirname が無いので、import.meta.url（file:// URL）から作る。
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Get the package root directory
// パッケージのルートディレクトリを求める（scripts/ の 1 つ上）。
const packageRoot = path.join(__dirname, '..');
const vendorDir = path.join(packageRoot, 'vendor', 'ripgrep');
const landlockVendorDir = path.join(packageRoot, 'vendor', 'landlock-run');

/**
 * Remove quarantine attribute and set executable permissions on macOS/Linux
 * This script never throws errors to avoid blocking npm workflows.
 *
 * 日本語
 * macOS/Linux で、隔離属性（quarantine attribute）を外し、実行権限を設定する。
 * npm の処理を止めないよう、このスクリプトは決して例外を投げない。
 * 【補足】バイナリの置き場所は vendor/ripgrep/<arch>-<platform>/rg（例: vendor/ripgrep/arm64-darwin/rg）。
 * 見つからなければメッセージを出して何もせず終わる。
 */
function setupRipgrepBinaries() {
  try {
    if (!fs.existsSync(vendorDir)) {
      console.log('ℹ Vendor directory not found, skipping ripgrep setup');
      return;
    }

    const platform = process.platform;
    const arch = process.arch;

    // Determine the binary directory based on platform and architecture
    // OS とCPU アーキテクチャからバイナリのディレクトリを決める。
    // 【補足】対応は x64 / arm64 のみ。それ以外は binaryDir が undefined のまま下でスキップされる。
    let binaryDir;
    if (platform === 'darwin' || platform === 'linux') {
      const archStr = arch === 'x64' || arch === 'arm64' ? arch : null;
      if (archStr) {
        binaryDir = path.join(vendorDir, `${archStr}-${platform}`);
      }
    } else if (platform === 'win32') {
      // Windows doesn't need these fixes
      // Windows ではこれらの対処は不要（実行権限ビットや quarantine 属性が無いため）。
      console.log('ℹ Windows detected, skipping ripgrep setup');
      return;
    }

    if (!binaryDir || !fs.existsSync(binaryDir)) {
      console.log(
        `ℹ Binary directory not found for ${platform}-${arch}, skipping ripgrep setup`,
      );
      return;
    }

    const rgBinary = path.join(binaryDir, 'rg');

    if (!fs.existsSync(rgBinary)) {
      console.log(`ℹ Ripgrep binary not found at ${rgBinary}, skipping setup`);
      return;
    }

    try {
      // Set executable permissions
      // 実行権限を設定する（0o755 = 所有者は読み書き実行、他は読み取りと実行）。
      fs.chmodSync(rgBinary, 0o755);
      console.log(`✓ Set executable permissions on ${rgBinary}`);

      // On macOS, remove quarantine attribute
      // macOS では隔離属性を外す。
      // 【補足】この属性が付いていると Gatekeeper が初回実行をブロックすることがある。
      if (platform === 'darwin') {
        try {
          execSync(`xattr -d com.apple.quarantine "${rgBinary}"`, {
            stdio: 'pipe',
          });
          console.log(`✓ Removed quarantine attribute from ${rgBinary}`);
        } catch {
          // Quarantine attribute might not exist, which is fine
          // 隔離属性がもともと無い場合もあり、それは問題ない（xattr がエラー終了するだけ）。
          console.log('ℹ Quarantine attribute not present or already removed');
        }
      }
    } catch (error) {
      console.log(
        `⚠ Could not complete ripgrep setup: ${error.message || 'Unknown error'}`,
      );
      console.log('  This is not critical - ripgrep may still work correctly');
    }
  } catch (error) {
    console.log(
      `⚠ Ripgrep setup encountered an issue: ${error.message || 'Unknown error'}`,
    );
    console.log('  Continuing anyway - this should not affect functionality');
  }
}

// 【補足】Linux（x64 / arm64）のみ、Landlock サンドボックス用ヘルパー
// vendor/landlock-run/<arch>-linux/qwen-landlock-run に実行権限を付ける。
// 対象外の環境やバイナリが無い場合は何も出力せず戻る。
function setupLandlockBinary() {
  if (process.platform !== 'linux') return;
  if (process.arch !== 'x64' && process.arch !== 'arm64') return;
  const binary = path.join(
    landlockVendorDir,
    `${process.arch}-linux`,
    'qwen-landlock-run',
  );
  if (!fs.existsSync(binary)) return;
  try {
    fs.chmodSync(binary, 0o755);
    console.log(`✓ Set executable permissions on ${binary}`);
  } catch (error) {
    console.log(
      `⚠ Could not set Landlock helper permissions: ${error.message || 'Unknown error'}`,
    );
  }
}

// Wrap the entire execution to ensure no errors escape to npm
// 処理全体を try で包み、どんなエラーも npm 側へ漏れないようにする。
try {
  setupRipgrepBinaries();
  setupLandlockBinary();
} catch {
  // Last resort catch - never let errors block npm
  // 最後の砦となる catch。エラーで npm を止めることは絶対にしない。
  console.log('⚠ Postinstall script encountered an unexpected error');
  console.log('  This will not affect the installation');
}
