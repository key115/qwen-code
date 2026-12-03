/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { CONFIG_DIR } from '../utils/paths.js';

// 【補足】このファイルの役割: あるファイルパスが設定ファイル（settings.json /
// settings.local.json）を指すかを判定する。
// packages/harness/cli/src/config/settingsContentValidator.ts が、ツール（ファイル書き込み等）で
// 設定ファイルを書き換えようとしたときに内容検証を挟むかどうかの判断に使う。
// CONFIG_DIR は製品ごとの設定ディレクトリ名（例: `.qwen`）。

// 【補足】判定に使う末尾パス。path.sep は OS のパス区切り（Linux/mac は `/`, Windows は `\`）。
// 例: Linux では `/.qwen/settings.json`。
const SETTINGS_SUFFIXES = [
  `${path.sep}${CONFIG_DIR}${path.sep}settings.json`,
  `${path.sep}${CONFIG_DIR}${path.sep}settings.local.json`,
];

/**
 * Returns true if the given absolute file path points to a settings file
 * (e.g. `<project>/${CONFIG_DIR}/settings.json` or `settings.local.json`).
 *
 * The check uses normalized, case-insensitive comparison to prevent
 * bypass via mixed-case paths like `.Qwen-Alpha/Settings.json`.
 *
 * 日本語
 * 与えられた絶対パスが設定ファイル（例: `<project>/${CONFIG_DIR}/settings.json` または
 * `settings.local.json`）を指していれば true を返す。
 *
 * 大文字小文字を混ぜたパス（例: `.Qwen-Alpha/Settings.json`）で検査をすり抜けられないよう、
 * 正規化したうえで大文字小文字を区別せずに比較する。
 *
 * 【補足】path.resolve() は `..` や `.` を解決して絶対パスにする。macOS/Windows の
 * ファイルシステムは大文字小文字を区別しないことが多く、`Settings.JSON` でも
 * 実体は同じファイルになるため、小文字化して比較するのがセキュリティ上重要。
 * 【注意: 実装との差異】SETTINGS_SUFFIXES 側は小文字化していないため、CONFIG_DIR に
 * 大文字が含まれる製品では一致しなくなる【推測】（現行の `.qwen` では問題ない）。
 */
export function isSettingsPath(filePath: string): boolean {
  const normalized = path.resolve(filePath).toLowerCase();
  return SETTINGS_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}
