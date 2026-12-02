/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useCallback, useState } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import {
  themeManager,
  DEFAULT_THEME,
  AUTO_THEME_NAME,
} from '../themes/theme-manager.js';
import { RadioButtonSelect } from './shared/RadioButtonSelect.js';
import { DiffRenderer } from './messages/DiffRenderer.js';
import { colorizeCode } from '../utils/CodeColorizer.js';
import type { LoadedSettings } from '../../config/settings.js';
import { SettingScope } from '../../config/settings.js';
import { getScopeMessageForSetting } from '../../config/dialogScopeUtils.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { ScopeSelector } from './shared/ScopeSelector.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: `/theme` で開く配色テーマ選択ダイアログ。
// 左列にテーマ一覧（Auto・組み込み・カスタム）、右列にコードと差分（diff）のプレビューを表示し、
// Tab キーで「テーマ選択」と「保存スコープ（User / Workspace など）選択」を切り替える。
// - 描画: packages/cli/src/ui/components/DialogManager.tsx（uiState.isThemeDialogOpen のとき）。
// - コールバックの実体: packages/cli/src/ui/hooks/useThemeCommand.ts の handleThemeSelect / handleThemeHighlight。
//   カーソル移動（highlight）のたびにテーマを即時適用してプレビューし、Esc（themeName = undefined）では
//   ダイアログを開く前のテーマに戻す。確定時は settings の ui.theme に保存する。

interface ThemeDialogProps {
  /** Callback function when a theme is selected （テーマを選んだときに呼ぶコールバック。） */
  onSelect: (themeName: string | undefined, scope: SettingScope) => void;

  /** Callback function when a theme is highlighted （テーマに選択カーソルを合わせたときに呼ぶコールバック。） */
  onHighlight: (themeName: string | undefined) => void;
  /** The settings object （設定オブジェクト。） */
  settings: LoadedSettings;
  // 【補足】ダイアログに使える行数（省略時は高さ制限なし）とターミナルの桁数。プレビュー欄のサイズ計算に使う。
  availableTerminalHeight?: number;
  terminalWidth: number;
}

export function ThemeDialog({
  onSelect,
  onHighlight,
  settings,
  availableTerminalHeight,
  terminalWidth,
}: ThemeDialogProps): React.JSX.Element {
  // 【補足】保存先スコープ。既定は User（ユーザー全体の設定 ~/.qwen/settings.json）。
  const [selectedScope, setSelectedScope] = useState<SettingScope>(
    SettingScope.User,
  );

  // Track the currently highlighted theme name. An unset theme means
  // auto-detection is in effect, so reflect that by highlighting Auto.
  //
  // 日本語
  // 現在カーソルが合っているテーマ名を保持する。テーマが未設定の場合は自動検出が有効という意味なので、
  // それを反映して Auto にカーソルを合わせる。
  const [highlightedThemeName, setHighlightedThemeName] = useState<
    string | undefined
  >(settings.merged.ui?.theme || AUTO_THEME_NAME);

  // Generate theme items filtered by selected scope
  //
  // 日本語
  // 選択中のスコープに応じて絞り込んだテーマ項目を作る。
  // 【補足】User スコープではユーザー設定のカスタムテーマのみ、それ以外ではマージ済み設定
  // （User + Workspace 等）のカスタムテーマを候補にする。組み込みテーマは themeManager から取得し、
  // type が 'custom' のものは除外して重複を防ぐ。
  const customThemes =
    selectedScope === SettingScope.User
      ? settings.user.settings.ui?.customThemes || {}
      : settings.merged.ui?.customThemes || {};
  const builtInThemes = themeManager
    .getAvailableThemes()
    .filter((theme) => theme.type !== 'custom');
  const customThemeNames = Object.keys(customThemes);
  const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  // Generate theme items with "Auto" at the top
  //
  // 日本語
  // 先頭に「Auto」を置いたテーマ項目一覧を作る。
  // 【補足】`...array` はスプレッド構文で、配列の要素を展開して 1 つの配列に連結する。
  // 各項目の value がテーマ名で、選択時に onSelect / onHighlight へ渡される。
  const themeItems = [
    {
      label: t('Auto (detect terminal theme)'),
      value: AUTO_THEME_NAME,
      themeNameDisplay: t('Auto'),
      themeTypeDisplay: t('Auto'),
      key: AUTO_THEME_NAME,
    },
    ...builtInThemes.map((theme) => ({
      label: theme.name,
      value: theme.name,
      themeNameDisplay: theme.name,
      themeTypeDisplay: capitalize(theme.type),
      key: theme.name,
    })),
    ...customThemeNames.map((name) => ({
      label: name,
      value: name,
      themeNameDisplay: name,
      themeTypeDisplay: t('Custom'),
      key: name,
    })),
  ];

  // Find the index of the selected theme, but only if it exists in the list
  //
  // 日本語
  // 選択中のテーマが一覧にある場合は、その位置を求める。
  const initialThemeIndex = themeItems.findIndex(
    (item) => item.value === highlightedThemeName,
  );
  // If not found, fall back to the first theme
  //
  // 日本語
  // 一覧にない場合は最初のテーマを選ぶ。
  const safeInitialThemeIndex = initialThemeIndex >= 0 ? initialThemeIndex : 0;

  // 【補足】イベントハンドラー:
  // - handleThemeSelect: テーマ一覧で Enter → 現在のスコープで保存（親の onSelect）。
  // - handleThemeHighlight: カーソル移動 → プレビュー用にローカル状態を更新し、親にも通知（即時適用）。
  // - handleScopeHighlight: スコープ選択画面でのカーソル移動 → 選択スコープを更新。
  // - handleScopeSelect: スコープ選択画面で Enter → カーソル中のテーマをそのスコープで保存。
  // useCallback は依存値が変わらない限り同じ関数インスタンスを返し、子コンポーネントの不要な再描画を防ぐ。
  const handleThemeSelect = useCallback(
    (themeName: string) => {
      onSelect(themeName, selectedScope);
    },
    [onSelect, selectedScope],
  );

  const handleThemeHighlight = (themeName: string) => {
    setHighlightedThemeName(themeName);
    onHighlight(themeName);
  };

  const handleScopeHighlight = useCallback((scope: SettingScope) => {
    setSelectedScope(scope);
  }, []);

  const handleScopeSelect = useCallback(
    (scope: SettingScope) => {
      onSelect(highlightedThemeName, scope);
    },
    [onSelect, highlightedThemeName],
  );

  // 【補足】mode: 'theme'（テーマ一覧にフォーカス）か 'scope'（スコープ選択にフォーカス）。
  // Tab で切り替え、Esc で onSelect(undefined, ...) を呼ぶ＝キャンセル（元のテーマに戻して閉じる）。
  const [mode, setMode] = useState<'theme' | 'scope'>('theme');

  useKeypress(
    (key) => {
      if (key.name === 'tab') {
        setMode((prev) => (prev === 'theme' ? 'scope' : 'theme'));
      }
      if (key.name === 'escape') {
        onSelect(undefined, selectedScope);
      }
    },
    { isActive: true },
  );

  // Generate scope message for theme setting
  //
  // 日本語
  // テーマ設定の適用範囲を案内するメッセージを作る。
  const otherScopeModifiedMessage = getScopeMessageForSetting(
    'ui.theme',
    selectedScope,
    settings,
  );

  // Constants for calculating preview pane layout.
  // These values are based on the JSX structure below.
  //
  // 日本語
  // プレビュー欄のレイアウト計算用の定数。値は下の JSX の構造に基づいている。
  // 【補足】右列（プレビュー）は width="55%" なので 0.55 を掛ける。
  const PREVIEW_PANE_WIDTH_PERCENTAGE = 0.55;
  // A safety margin to prevent text from touching the border.
  // This is a complete hack unrelated to the 0.9 used in App.tsx
  //
  // 日本語
  // テキストが枠線に接しないようにするための安全マージン。
  // App.tsx で使われている 0.9 とは無関係の、完全にその場しのぎの値。
  const PREVIEW_PANE_WIDTH_SAFETY_MARGIN = 0.9;
  // Combined horizontal padding from the dialog and preview pane.
  //
  // 日本語
  // ダイアログとプレビュー欄の左右の内側余白（padding）を合計した幅。
  const TOTAL_HORIZONTAL_PADDING = 4;
  const colorizeCodeWidth = Math.max(
    Math.floor(
      (terminalWidth - TOTAL_HORIZONTAL_PADDING) *
        PREVIEW_PANE_WIDTH_PERCENTAGE *
        PREVIEW_PANE_WIDTH_SAFETY_MARGIN,
    ),
    1,
  );

  // 【補足】高さの計算手順:
  // 1. 使える高さから上下の枠線（2）と下部の操作説明（TAB_TO_SELECT_HEIGHT）を引く。
  // 2. 左列の高さ（テーマ数 + 見出し 1 行 + 上下パディング）が収まらなければ、パディングを省く。
  // 3. 右列は左列より低くする必要がないので、少なくとも左列の高さまでは使う。
  // 4. プレビュー内の固定要素を引いた残りを、コード 6 : 差分 4 の割合で配分する。
  // props の availableTerminalHeight を再代入しているが、関数引数の分割代入で得たローカル変数なので
  // 呼び出し元の値には影響しない。
  const DIALOG_PADDING = 2;
  const selectThemeHeight = themeItems.length + 1;
  const TAB_TO_SELECT_HEIGHT = 2;
  availableTerminalHeight = availableTerminalHeight ?? Number.MAX_SAFE_INTEGER;
  availableTerminalHeight -= 2; // Top and bottom borders. （上下の枠線の分。）
  availableTerminalHeight -= TAB_TO_SELECT_HEIGHT;

  let totalLeftHandSideHeight = DIALOG_PADDING + selectThemeHeight;

  let includePadding = true;

  // Remove content from the LHS that can be omitted if it exceeds the available height.
  //
  // 日本語
  // 左側の内容が表示可能な高さを超える場合は、省略できる部分を取り除く。
  if (totalLeftHandSideHeight > availableTerminalHeight) {
    includePadding = false;
    totalLeftHandSideHeight -= DIALOG_PADDING;
  }

  // Vertical space taken by elements other than the two code blocks in the preview pane.
  // Includes "Preview" title, borders, and margin between blocks.
  //
  // 日本語
  // プレビュー欄のうち、2 つのコードブロック以外の要素が占める縦方向の行数。
  // 「Preview」見出し、枠線、ブロック間の余白を含む。
  const PREVIEW_PANE_FIXED_VERTICAL_SPACE = 8;

  // The right column doesn't need to ever be shorter than the left column.
  //
  // 日本語
  // 右列を左列より短くする必要はない。
  availableTerminalHeight = Math.max(
    availableTerminalHeight,
    totalLeftHandSideHeight,
  );
  const availableTerminalHeightCodeBlock =
    availableTerminalHeight -
    PREVIEW_PANE_FIXED_VERTICAL_SPACE -
    (includePadding ? 2 : 0) * 2;

  // Subtract margin between code blocks from available height.
  //
  // 日本語
  // 使用できる高さから、コードブロックの間に置く余白を引く。
  const availableHeightForPanes = Math.max(
    0,
    availableTerminalHeightCodeBlock - 1,
  );

  // The code block is slightly longer than the diff, so give it more space.
  //
  // 日本語
  // コードブロックの方が差分より少し長いので、多めに高さを割り当てる。
  const codeBlockHeight = Math.ceil(availableHeightForPanes * 0.6);
  const diffHeight = Math.floor(availableHeightForPanes * 0.4);
  // 【補足】JSX 内の既存コメントの訳: Left Column: Selection = 左列（テーマの選択）、
  // Right Column: Preview = 右列（プレビュー）、「カーソル中のテーマの Theme オブジェクトを取得し、
  // 見つからなければ既定テーマにフォールバックする」。
  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      paddingTop={includePadding ? 1 : 0}
      paddingBottom={includePadding ? 1 : 0}
      paddingLeft={1}
      paddingRight={1}
      width="100%"
    >
      {mode === 'theme' ? (
        <Box flexDirection="row">
          {/* Left Column: Selection */}
          <Box flexDirection="column" width="45%" paddingRight={2}>
            <Text bold={mode === 'theme'} wrap="truncate">
              {mode === 'theme' ? '> ' : '  '}
              {t('Select Theme')}{' '}
              <Text color={theme.text.secondary}>
                {otherScopeModifiedMessage}
              </Text>
            </Text>
            <RadioButtonSelect
              items={themeItems}
              initialIndex={safeInitialThemeIndex}
              onSelect={handleThemeSelect}
              onHighlight={handleThemeHighlight}
              isFocused={mode === 'theme'}
              maxItemsToShow={12}
              showScrollArrows={true}
              showNumbers={mode === 'theme'}
            />
          </Box>

          {/* Right Column: Preview */}
          <Box flexDirection="column" width="55%" paddingLeft={2}>
            <Text bold color={theme.text.primary}>
              {t('Preview')}
            </Text>
            {/* Get the Theme object for the highlighted theme, fall back to default if not found */}
            {(() => {
              // For 'auto', show the currently resolved theme (set by onHighlight → applyTheme)
              // 'auto' の場合は、現在解決済みのテーマ（onHighlight → applyTheme で設定されたもの）を表示する。
              const previewTheme =
                highlightedThemeName === AUTO_THEME_NAME
                  ? themeManager.getActiveTheme()
                  : themeManager.getTheme(
                      highlightedThemeName || DEFAULT_THEME.name,
                    ) || DEFAULT_THEME;
              return (
                <Box
                  borderStyle="single"
                  borderColor={theme.border.default}
                  paddingTop={includePadding ? 1 : 0}
                  paddingBottom={includePadding ? 1 : 0}
                  paddingLeft={1}
                  paddingRight={1}
                  flexDirection="column"
                >
                  {colorizeCode(
                    `# function
def fibonacci(n):
    a, b = 0, 1
    for _ in range(n):
        a, b = b, a + b
    return a`,
                    'python',
                    codeBlockHeight,
                    colorizeCodeWidth,
                  )}
                  <Box marginTop={1} />
                  <DiffRenderer
                    diffContent={`--- a/util.py
+++ b/util.py
@@ -1,2 +1,2 @@
- print("Hello, " + name)
+ print(f"Hello, {name}!")
`}
                    availableTerminalHeight={diffHeight}
                    contentWidth={colorizeCodeWidth}
                    theme={previewTheme}
                    settings={settings}
                  />
                </Box>
              );
            })()}
          </Box>
        </Box>
      ) : (
        <ScopeSelector
          onSelect={handleScopeSelect}
          onHighlight={handleScopeHighlight}
          isFocused={mode === 'scope'}
          initialScope={selectedScope}
        />
      )}
      <Box marginTop={1}>
        <Text color={theme.text.secondary} wrap="truncate">
          {mode === 'theme'
            ? t('(Use Enter to select, Tab to configure scope)')
            : t('(Use Enter to apply scope, Tab to go back)')}
        </Text>
      </Box>
    </Box>
  );
}
