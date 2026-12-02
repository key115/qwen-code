/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { themeManager, AUTO_THEME_NAME } from '../ui/themes/theme-manager.js';
import { type LoadedSettings } from '../config/settings.js';
import { t } from '../i18n/index.js';

// 【補足】このファイルの役割: 設定（settings.merged.ui.theme）で指定されたテーマ名が
// 実在するかを起動時に検証する。packages/cli/src/core/initializer.ts の initializeApp() から
// validateTheme() が呼ばれ、結果は InitializationResult.themeError として UI に渡される。
// テーマの登録・検索は packages/cli/src/ui/themes/theme-manager.ts の themeManager が担う。

/**
 * Validates the configured theme.
 * @param settings The loaded application settings.
 * @returns An error message if the theme is not found, otherwise null.
 *
 * 日本語
 * 設定されたテーマを検証する。
 * - settings: 読み込み済みのアプリケーション設定。
 * - 戻り値: テーマが見つからなければエラーメッセージ、それ以外は null。
 */
export function validateTheme(settings: LoadedSettings): string | null {
  // 【補足】merged はユーザー/ワークスペース等の各スコープの設定をマージした結果。
  // `?.`（オプショナルチェーン）で ui が未定義でも例外にせず undefined を得る。
  const effectiveTheme = settings.merged.ui?.theme;
  // 【補足】未設定、または自動テーマ（AUTO_THEME_NAME）なら検証不要。
  // それ以外で themeManager に登録されていない名前ならエラーメッセージ（翻訳済み）を返す。
  if (
    effectiveTheme &&
    effectiveTheme !== AUTO_THEME_NAME &&
    !themeManager.findThemeByName(effectiveTheme)
  ) {
    return t('Theme "{{themeName}}" not found.', {
      themeName: effectiveTheme,
    });
  }
  return null;
}
