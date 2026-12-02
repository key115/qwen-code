/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useCallback } from 'react';
import { AUTO_THEME_SETTING, themeManager } from '../themes/theme-manager.js';
import type {
  LoadableSettingScope,
  LoadedSettings,
} from '../../config/settings.js'; // Import LoadedSettings, AppSettings, MergedSetting（LoadedSettings、AppSettings、MergedSetting をインポートする。）
import { MessageType } from '../types.js';
import process from 'node:process';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';
import { useTerminalContext } from '../contexts/TerminalContext.js';

interface UseThemeCommandReturn {
  isThemeDialogOpen: boolean;
  openThemeDialog: () => void;
  closeThemeDialog: () => void;
  handleThemeSelect: (
    themeName: string,
    scope: LoadableSettingScope,
  ) => Promise<void>;
  handleThemeHighlight: (themeName: string | undefined) => void;
}

export const useThemeCommand = (
  loadedSettings: LoadedSettings,
  setThemeError: (error: string | null) => void,
  addItem: UseHistoryManagerReturn['addItem'],
  initialThemeError: string | null,
  requestRender: () => void,
): UseThemeCommandReturn => {
  const [isThemeDialogOpen, setIsThemeDialogOpen] =
    useState(!!initialThemeError);
  const { queryTerminalBackground } = useTerminalContext();

  const openThemeDialog = useCallback(async () => {
    if (process.env['NO_COLOR']) {
      addItem(
        {
          type: MessageType.INFO,
          text: 'Theme configuration unavailable due to NO_COLOR env variable.',
        },
        Date.now(),
      );
      return;
    }

    // Ensure we have an up to date terminal background color when opening the
    // theme dialog as the user may have just changed it before opening the
    // dialog.
    // ユーザーがダイアログを開く直前に端末の背景を変えた場合もあるため、テーマダイアログを開くときに最新の背景色を取得する。
    await queryTerminalBackground();

    setIsThemeDialogOpen(true);
  }, [addItem, queryTerminalBackground]);

  const applyTheme = useCallback(
    (themeName: string | undefined) => {
      // Resolve first: 'auto' is a setting value, never a registered theme, so
      // handing it straight to setActiveTheme would fail here and on the
      // dialog's highlight-preview and cancel-revert paths.
      // まず設定を実際のテーマに解決する。
      // auto は登録済みテーマではなく設定値なので、そのまま setActiveTheme に渡すとここだけでなく、候補のプレビューとキャンセル時の復元も失敗する。
      const resolved = themeManager.resolveThemeSetting(
        themeName,
        themeManager.getTerminalBackground(),
        loadedSettings.merged.ui.autoThemePair,
      );
      if (!themeManager.setActiveTheme(resolved)) {
        // If theme is not found, open the theme selection dialog and set error message
        // テーマが見つからなければ、テーマ選択ダイアログを開いてエラーメッセージを設定する。
        setIsThemeDialogOpen(true);
        setThemeError(`Theme "${resolved}" not found.`);
      } else {
        setThemeError(null); // Clear any previous theme error on success（成功時は以前のテーマエラーを消す。）
      }
    },
    [loadedSettings, setThemeError],
  );

  const handleThemeHighlight = useCallback(
    (themeName: string | undefined) => {
      applyTheme(themeName);
    },
    [applyTheme],
  );

  const closeThemeDialog = useCallback(() => {
    // Re-apply the saved theme to revert any preview changes from highlighting
    // 保存済みのテーマを再適用し、候補を強調した際のプレビューの変更を取り消す。
    applyTheme(loadedSettings.merged.ui.theme);
    setIsThemeDialogOpen(false);
  }, [applyTheme, loadedSettings]);

  const handleThemeSelect = useCallback(
    async (themeName: string, scope: LoadableSettingScope) => {
      let shouldCloseDialog = true;
      try {
        const mergedCustomThemes = {
          ...(loadedSettings.user.settings.ui?.customThemes || {}),
          ...(loadedSettings.project.settings.ui?.customThemes || {}),
        };
        // Only allow selecting themes available in the merged custom themes or built-in themes
        // 統合したカスタムテーマまたは組み込みテーマの中からだけ選べるようにする。
        const isBuiltIn = themeManager.findThemeByName(themeName);
        const isCustom = themeName && mergedCustomThemes[themeName];
        const isAuto = themeName === AUTO_THEME_SETTING;
        if (!isBuiltIn && !isCustom && !isAuto) {
          setThemeError(`Theme "${themeName}" not found in selected scope.`);
          setIsThemeDialogOpen(true);
          return;
        }
        const saved = loadedSettings.setValue(scope, 'ui.theme', themeName);
        if (!saved) {
          shouldCloseDialog = false;
          return;
        }
        if (loadedSettings.merged.ui.customThemes) {
          themeManager.loadCustomThemes(loadedSettings.merged.ui.customThemes);
        }
        applyTheme(loadedSettings.merged.ui.theme); // Apply the current theme（現在のテーマを適用する。）
        requestRender();
        setThemeError(null);
      } finally {
        if (shouldCloseDialog) setIsThemeDialogOpen(false);
      }
    },
    [applyTheme, loadedSettings, requestRender, setThemeError],
  );

  return {
    isThemeDialogOpen,
    openThemeDialog,
    closeThemeDialog,
    handleThemeSelect,
    handleThemeHighlight,
  };
};
