/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: リリース関連スクリプト（scripts/get-release-version.js、
// scripts/generate-changelog.js、packages/sdk-*/scripts/get-release-version.js）で
// 共有する小さなユーティリティ集。引数パース、JSON 読み込み、バージョン形式の検証、
// `gh release view` のエラー判定を提供する。
import { readFileSync } from 'node:fs';

/**
 * Parse command-line arguments in `--key=value` format.
 * Flags without a value (e.g. `--dry-run`) are set to `true`.
 *
 * 日本語
 * `--key=value` 形式のコマンドライン引数をパースする。
 * 値のないフラグ（例: `--dry-run`）は `true` になる。
 * 【補足】例: `--type=nightly --dry-run` → `{ type: 'nightly', 'dry-run': true }`。
 * `--` で始まらない引数は無視される。
 */
export function getArgs() {
  const args = {};
  process.argv.slice(2).forEach((arg) => {
    if (arg.startsWith('--')) {
      const stripped = arg.substring(2);
      const eqIndex = stripped.indexOf('=');
      if (eqIndex === -1) {
        args[stripped] = true;
      } else {
        args[stripped.substring(0, eqIndex)] = stripped.substring(eqIndex + 1);
      }
    }
  });
  return args;
}

/**
 * Read and parse a JSON file.
 *
 * 日本語
 * JSON ファイルを読み込んでパースする。
 */
export function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf-8'));
}

/**
 * Validate that a version string matches the expected format.
 * Throws if the version is invalid.
 *
 * 日本語
 * バージョン文字列が期待する形式に合っているか検証する。不正なら例外を投げる。
 * 【補足】`format` は 'X.Y.Z'（正式版）か 'X.Y.Z-preview.N'（プレビュー版）。
 * `name` はエラーメッセージに出す項目名（例: 'stable_version'）。
 */
export function validateVersion(version, format, name) {
  const versionRegex = {
    'X.Y.Z': /^\d+\.\d+\.\d+$/,
    'X.Y.Z-preview.N': /^\d+\.\d+\.\d+-preview\.\d+$/,
  };

  if (!versionRegex[format] || !versionRegex[format].test(version)) {
    throw new Error(
      `Invalid ${name}: ${version}. Must be in ${format} format.`,
    );
  }
}

/**
 * Check whether an error from `gh release view` indicates the release
 * simply doesn't exist (as opposed to an unexpected failure).
 *
 * Copied verbatim into `scripts/assert-release-version.mjs`, which the
 * release workflow checks out on its own and so cannot import this file.
 * Change both together; `scripts/tests/release-workflow.test.js` pins it.
 *
 * 日本語
 * `gh release view` のエラーが「単にそのリリースが存在しない」ことを示すものか
 * （想定外の失敗ではなく）を判定する。
 *
 * この関数は `scripts/assert-release-version.mjs` にそのままコピーされている。
 * リリースワークフローはそのファイルだけを単独でチェックアウトするため、
 * このファイルを import できないからである。変更するときは両方を一緒に直すこと。
 * `scripts/tests/release-workflow.test.js` が両者の一致を検証している。
 * 【補足】execSync の例外オブジェクトは stderr/stdout を Buffer で持つため、
 * `?.toString() ?? ''` で文字列化してからメッセージ全体を検索する。
 */
export function isExpectedMissingGitHubRelease(error) {
  const stderr = error.stderr?.toString() ?? '';
  const stdout = error.stdout?.toString() ?? '';
  const message = `${error.message}\n${stderr}\n${stdout}`;
  return message.includes('release not found') || message.includes('Not Found');
}
