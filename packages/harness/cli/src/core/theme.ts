/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isAutoThemeSetting,
  themeManager,
} from '../ui/themes/theme-manager.js';
import { type LoadedSettings } from '../config/settings.js';

/**
 * Validates the configured theme.
 * @param settings The loaded application settings.
 * @returns An error message if the theme is not found, otherwise null.
 */
// 設定されたテーマを検証する。
// 引数：settings：読み込み済みのアプリケーション設定。
// 戻り値：テーマが見つからなかった場合はエラーメッセージ、それ以外は null。
export function validateTheme(settings: LoadedSettings): string | null {
  const effectiveTheme = settings.merged.ui.theme;
  // 'auto' is a setting value rather than a registered theme; it always
  // resolves to a real one at render time.
  // 'auto' は登録済みのテーマ名ではなく設定値であり、
  // 描画時には必ず実際のテーマに解決する。
  if (isAutoThemeSetting(effectiveTheme)) {
    return null;
  }
  if (effectiveTheme && !themeManager.findThemeByName(effectiveTheme)) {
    return `Theme "${effectiveTheme}" not found.`;
  }
  return null;
}
