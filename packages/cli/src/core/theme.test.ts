/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/cli/src/core/theme.ts の validateTheme() を検証するユニットテスト。
// validateTheme は起動時（packages/cli/src/core/initializer.ts の initializeApp()）に、設定
// settings.merged.ui.theme のテーマ名が実在するかを調べ、無ければエラーメッセージを返す。
// テーマ管理（themeManager）と i18n（翻訳関数 t）はモックにして、判定ロジックだけを検証する。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { validateTheme } from './theme.js';

// 【補足】themeManager.findThemeByName をモック化し、テストごとに「見つかる/見つからない」を
// 切り替える。AUTO_THEME_NAME は実装と同じ 'auto' を返すようにしている。
const mockFindThemeByName = vi.fn();
vi.mock('../ui/themes/theme-manager.js', () => ({
  themeManager: {
    findThemeByName: (...args: unknown[]) => mockFindThemeByName(...args),
  },
  AUTO_THEME_NAME: 'auto',
}));

// 【補足】翻訳関数 t をモック化し、翻訳せずに `{{name}}` 形式のプレースホルダーだけを
// params の値で置換する。これによりエラーメッセージを英語原文のまま比較できる。
vi.mock('../i18n/index.js', () => ({
  t: (msg: string, params?: Record<string, string>) => {
    if (params) {
      return msg.replace(
        /\{\{(\w+)\}\}/g,
        (_, key) => params[key] ?? `{{${key}}}`,
      );
    }
    return msg;
  },
}));

describe('validateTheme', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】テーマ未設定ならエラーなし（null）。
  it('should return null when no theme is configured', () => {
    const settings = { merged: { ui: {} } };
    const result = validateTheme(settings as never);
    expect(result).toBeNull();
  });

  // 【補足】登録済みテーマ名なら null を返し、その名前で検索していることを確認する。
  it('should return null when theme is found', () => {
    mockFindThemeByName.mockReturnValue({ name: 'dark' });
    const settings = { merged: { ui: { theme: 'dark' } } };

    const result = validateTheme(settings as never);

    expect(result).toBeNull();
    expect(mockFindThemeByName).toHaveBeenCalledWith('dark');
  });

  // 【補足】未登録のテーマ名ならテーマ名を埋め込んだエラーメッセージを返す。
  it('should return error message when theme is not found', () => {
    mockFindThemeByName.mockReturnValue(undefined);
    const settings = { merged: { ui: { theme: 'nonexistent-theme' } } };

    const result = validateTheme(settings as never);

    expect(result).toBe('Theme "nonexistent-theme" not found.');
  });

  // 【補足】settings に ui セクション自体が無くても例外にならない（`?.` の効果）ことを確認する。
  it('should return null when ui section is undefined', () => {
    const settings = { merged: {} };
    const result = validateTheme(settings as never);
    expect(result).toBeNull();
  });

  // 【補足】'auto'（端末の明暗に合わせて自動選択）は themeManager に登録された実テーマ名ではないため、
  // 検索せずに有効とみなすことを確認する。
  it('should return null when theme is set to auto', () => {
    const settings = { merged: { ui: { theme: 'auto' } } };
    const result = validateTheme(settings as never);
    expect(result).toBeNull();
    expect(mockFindThemeByName).not.toHaveBeenCalled();
  });
});
