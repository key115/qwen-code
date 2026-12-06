/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { validateTheme } from './theme.js';
import { themeManager } from '../ui/themes/theme-manager.js';
import { type LoadedSettings } from '../config/settings.js';

// 【補足】このファイルの役割: ./theme.ts の validateTheme() のテスト。validateTheme は起動時
// （startup/rootCommandHandler.ts、interactiveProjectRuntime.ts）に設定中のテーマ名が登録済みかを
// 確認し、見つからなければエラーメッセージ（テーマ選択ダイアログを出すきっかけ）を返す。
// theme-manager をモックし、テーマの検索結果を自由に差し替えて分岐を検証する。
// isAutoThemeSetting は本物と同じ判定（undefined か 'auto'）を簡易実装している。
vi.mock('../ui/themes/theme-manager.js', () => ({
  themeManager: {
    findThemeByName: vi.fn(),
  },
  isAutoThemeSetting: (setting: string | undefined) =>
    setting === undefined || setting === 'auto',
}));

describe('theme', () => {
  let mockSettings: LoadedSettings;

  // 【補足】LoadedSettings の全体を作るのは大変なので、使う merged.ui.theme だけを持つ
  // オブジェクトを `as unknown as LoadedSettings` で型を偽って渡している（テストでよく使う手法）。
  beforeEach(() => {
    vi.clearAllMocks();
    mockSettings = {
      merged: {
        ui: {
          theme: 'test-theme',
        },
      },
    } as unknown as LoadedSettings;
  });

  it('should return null if theme is found', () => {
    vi.mocked(themeManager.findThemeByName).mockReturnValue(
      {} as unknown as ReturnType<typeof themeManager.findThemeByName>,
    );
    const result = validateTheme(mockSettings);
    expect(result).toBeNull();
    expect(themeManager.findThemeByName).toHaveBeenCalledWith('test-theme');
  });

  it('should return error message if theme is not found', () => {
    vi.mocked(themeManager.findThemeByName).mockReturnValue(undefined);
    const result = validateTheme(mockSettings);
    expect(result).toBe('Theme "test-theme" not found.');
    expect(themeManager.findThemeByName).toHaveBeenCalledWith('test-theme');
  });

  it('should return null if theme is undefined', () => {
    mockSettings.merged.ui.theme = undefined;
    const result = validateTheme(mockSettings);
    expect(result).toBeNull();
    expect(themeManager.findThemeByName).not.toHaveBeenCalled();
  });

  it('should accept "auto" without looking for a registered theme', () => {
    // 'auto' is a setting value, not a theme name — validating it as one would
    // report `Theme "auto" not found.` on every startup and force the dialog.
    // 'auto' はテーマ名ではなく設定値。テーマ名として検証すると毎回の起動で
    // `Theme "auto" not found.` を出し、ダイアログを強制表示してしまう。
    mockSettings.merged.ui.theme = 'auto';
    const result = validateTheme(mockSettings);
    expect(result).toBeNull();
    expect(themeManager.findThemeByName).not.toHaveBeenCalled();
  });
});
