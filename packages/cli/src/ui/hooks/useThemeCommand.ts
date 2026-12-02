/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /theme コマンドとテーマ選択ダイアログの状態・操作をまとめたフック。
// 呼び出し元: ui/AppContainer.tsx の useThemeCommand(...)。戻り値はテーマダイアログ
// （ui/components/ThemeDialog.tsx【推測】）に渡され、カーソル移動でのプレビュー（highlight）、
// 確定（select）、キャンセル（themeName === undefined）を処理する。
// 実際のテーマ切り替えは ui/themes/theme-manager.ts の themeManager、設定の永続化は LoadedSettings.setValue が行う。
import { useState, useCallback } from 'react';
import { themeManager, AUTO_THEME_NAME } from '../themes/theme-manager.js';
import type { LoadedSettings, SettingScope } from '../../config/settings.js'; // Import LoadedSettings, AppSettings, MergedSetting （LoadedSettings, AppSettings, MergedSetting を import する）
// 【注意: 実装との差異】上の行末コメントは AppSettings, MergedSetting も import すると書いているが、
// 実際に import しているのは LoadedSettings と SettingScope のみ。
import { type HistoryItemWithoutId, MessageType } from '../types.js';
import process from 'node:process';
import { t } from '../../i18n/index.js';
import type { Config } from '@qwen-code/qwen-code-core';

interface UseThemeCommandReturn {
  isThemeDialogOpen: boolean;
  openThemeDialog: () => void;
  handleThemeSelect: (
    themeName: string | undefined,
    scope: SettingScope,
  ) => void; // Added scope （scope 引数を追加）
  handleThemeHighlight: (themeName: string | undefined) => void;
}

export const useThemeCommand = (
  loadedSettings: LoadedSettings,
  setThemeError: (error: string | null) => void,
  addItem: (item: HistoryItemWithoutId, timestamp: number) => void,
  initialThemeError: string | null,
  config?: Config,
): UseThemeCommandReturn => {
  // 【補足】起動時に設定のテーマ読み込みでエラーがあった場合（initialThemeError あり）は、
  // 最初からダイアログを開いた状態にしてユーザーに選び直させる。`!!` は値を boolean に変換するイディオム。
  const [isThemeDialogOpen, setIsThemeDialogOpen] =
    useState(!!initialThemeError);
  const [themeBeforeDialogOpen, setThemeBeforeDialogOpen] = useState<
    string | undefined
  >(themeManager.getActiveTheme().name);

  const openThemeDialog = useCallback(() => {
    // 【補足】NO_COLOR 環境変数（色出力無効化の慣習的な規約）が設定されているとテーマは意味を持たないため、
    // ダイアログを開かずに案内メッセージを履歴に追加し、チャット記録にも /theme の結果として残す。
    if (process.env['NO_COLOR']) {
      const feedbackItem: HistoryItemWithoutId & Record<string, unknown> = {
        type: MessageType.INFO,
        text: t(
          'Theme configuration unavailable due to NO_COLOR env variable.',
        ),
      };
      addItem(feedbackItem, Date.now());
      config?.getChatRecordingService?.()?.recordSlashCommand({
        phase: 'result',
        rawCommand: '/theme',
        outputHistoryItems: [feedbackItem],
      });
      return;
    }
    // The theme may temporarily change while navigating the list; keep the
    // original value to restore it if user cancels with Esc/Ctrl+C.
    // 一覧を移動している間はテーマが一時的に変わることがあるので、
    // ユーザーが Esc/Ctrl+C でキャンセルしたときに戻せるよう元の値を保存しておく。
    setThemeBeforeDialogOpen(themeManager.getActiveTheme().name);
    setIsThemeDialogOpen(true);
  }, [addItem, config]);

  const applyTheme = useCallback(
    (themeName: string | undefined) => {
      if (!themeManager.setActiveTheme(themeName)) {
        // If theme is not found, open the theme selection dialog and set error message
        //
        // 日本語
        // テーマが見つからなければ、テーマ選択ダイアログを開いてエラーメッセージを設定する。
        setIsThemeDialogOpen(true);
        setThemeError(
          t('Theme "{{themeName}}" not found.', {
            themeName: themeName ?? '',
          }),
        );
      } else {
        setThemeError(null); // Clear any previous theme error on success（成功時は以前のテーマエラーを消す。）
      }
    },
    [setThemeError],
  );

  // 【補足】ダイアログでカーソルを合わせたテーマを即座に適用してプレビューする（設定には保存しない）。
  const handleThemeHighlight = useCallback(
    (themeName: string | undefined) => {
      applyTheme(themeName);
    },
    [applyTheme],
  );

  const handleThemeSelect = useCallback(
    (themeName: string | undefined, scope: SettingScope) => {
      // Undefined means "cancel": close dialog and restore original theme.
      // undefined は「キャンセル」を意味する: ダイアログを閉じ、元のテーマに戻す。
      if (themeName === undefined) {
        applyTheme(themeBeforeDialogOpen);
        setThemeError(null);
        setIsThemeDialogOpen(false);
        return;
      }

      try {
        // Merge user and workspace custom themes (workspace takes precedence)
        // ユーザー設定とワークスペース設定のカスタムテーマをマージする（ワークスペース側が優先）。
        // 【補足】スプレッド構文 `...` で後に書いたオブジェクトのキーが前のものを上書きする。
        const mergedCustomThemes = {
          ...(loadedSettings.user.settings.ui?.customThemes || {}),
          ...(loadedSettings.workspace.settings.ui?.customThemes || {}),
        };
        // Only allow selecting themes available in the merged custom themes, built-in themes, or 'auto'
        // 選択を許可するのは、マージ後のカスタムテーマ・組み込みテーマ・'auto' に存在するものだけ。
        const isAuto = themeName === AUTO_THEME_NAME;
        const isBuiltIn = themeManager.findThemeByName(themeName);
        const isCustom = themeName && mergedCustomThemes[themeName];
        if (!isAuto && !isBuiltIn && !isCustom) {
          setThemeError(
            t('Theme "{{themeName}}" not found in selected scope.', {
              themeName: themeName ?? '',
            }),
          );
          setIsThemeDialogOpen(true);
          return;
        }
        loadedSettings.setValue(scope, 'ui.theme', themeName); // Update the merged settings （マージ済み設定を更新する。指定スコープの settings.json にも書き込まれる）
        if (loadedSettings.merged.ui?.customThemes) {
          themeManager.loadCustomThemes(loadedSettings.merged.ui?.customThemes);
        }
        // 【補足】選んだ themeName ではなくマージ後の値を適用する。選択スコープより優先度の高い
        // スコープ（例: ワークスペース）に別のテーマがあれば、そちらが有効になるため。
        applyTheme(loadedSettings.merged.ui?.theme); // Apply the current theme （現在有効なテーマを適用する）
        setThemeError(null);
      } finally {
        setIsThemeDialogOpen(false); // Close the dialog （ダイアログを閉じる。finally なので例外時も必ず閉じる）
      }
    },
    [applyTheme, loadedSettings, setThemeError, themeBeforeDialogOpen],
  );

  return {
    isThemeDialogOpen,
    openThemeDialog,
    handleThemeSelect,
    handleThemeHighlight,
  };
};
