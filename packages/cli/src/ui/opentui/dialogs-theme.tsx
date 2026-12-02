/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI parity of the ink `/theme` dialog
 * (ui/components/ThemeDialog.tsx): Auto entry first, built-in themes with a
 * capitalized type column, scope-local custom themes, live preview pane
 * (python code sample + unified diff sample), `Tab` scope mode with the
 * shared "Apply To" selector, and the original footer hints. Keyboard runs
 * through the original keybinding table; hover/click/wheel are native.
 *
 * 日本語
 * ink 版 `/theme` ダイアログ（ui/components/ThemeDialog.tsx）の OpenTUI 版: 先頭に Auto 項目、
 * 種類列（先頭大文字）付きの組み込みテーマ、スコープごとのカスタムテーマ、ライブプレビュー欄
 * （Python のコード例 + unified diff の例）、`Tab` で切り替える共通の「Apply To（適用先）」スコープ選択、
 * そして元と同じフッターヒントを備える。キーボード操作は元のキーバインド表を通して処理し、
 * ホバー/クリック/ホイールは OpenTUI ネイティブで処理する。
 */

// 【補足】このファイルの役割: `/theme` コマンドのテーマ選択ダイアログ（OpenTUI 版）。
// 左列にテーマ一覧（useDialogSelect + DialogSelect）、右列にプレビュー（OpenTUI の <code>/<diff> 要素で
// シンタックスハイライト）を並べる。ハイライト移動のたびに onHighlight で呼び出し元にテーマ名を通知するが、
// 現在の呼び出し元（opentui-dialog-mount.tsx）は空関数を渡しており、プレビューの配色は theme.ts の
// SYNTAX 固定（ハイライト中のテーマは反映されない）。Enter 後の適用は mount 側の applyThemeSelection が行う。
// Enter で onSelect(テーマ名, スコープ) を呼び、Esc は onSelect(undefined, スコープ) でキャンセルを伝える。
// buildThemeItems / computeThemePreviewLayout は export されており、単体テスト（dialogs-theme.test.ts）で検証される。

import { useState } from 'react';
import { useTerminalDimensions } from '@opentui/react';
import { C, SYNTAX } from './theme.js';
import { t } from '../../i18n/index.js';
import type { LoadedSettings } from '../../config/settings.js';
import { SettingScope } from '../../config/settings.js';
import {
  getScopeMessageForSetting,
  getScopeItems,
} from '../../config/dialogScopeUtils.js';
import { themeManager, AUTO_THEME_NAME } from '../themes/theme-manager.js';
import {
  DialogFrame,
  DialogSelect,
  dialogContentWidth,
  FooterHint,
  useDialogFrameKeys,
  useDialogSelect,
} from './dialogs-shared.js';
import {
  regionListWindow,
  wrappedRows,
  type DialogListItem,
} from './dialogs-core.js';
import { clampDialogHeight } from '../utils/layoutUtils.js';
import {
  clipToWidth,
  getCachedStringWidth,
  truncateToWidth,
} from '../utils/textUtils.js';

// 【補足】テーマ一覧で一度に表示する最大行数（ink 版 ThemeDialog の maxItemsToShow={12} と同じ値）。
export const THEME_DIALOG_MAX_ITEMS_TO_SHOW = 12;

/** The preview pane's code sample — byte-for-byte the ink original. （プレビュー欄のコード例。ink 版と 1 バイトも違わない同一内容） */
export const THEME_PREVIEW_CODE = `# function
def fibonacci(n):
    a, b = 0, 1
    for _ in range(n):
        a, b = b, a + b
    return a`;

/**
 * The preview pane's sample sources — the ink originals, except the diff
 * hunk-header counts: OpenTUI's `<diff>` parser rejects the malformed ink
 * header (two declared lines over one per side; ink's DiffRenderer tolerates
 * it), and neither renderer displays the header itself.
 *
 * 日本語
 * プレビュー欄のサンプルソース。ink 版と同じだが、diff のハンクヘッダー（hunk header）の行数だけは違う:
 * OpenTUI の `<diff>` パーサーは ink 版の不正なヘッダー（各側 1 行しかないのに 2 行と宣言している。
 * ink の DiffRenderer はこれを許容する）を受け付けない。どちらのレンダラーもヘッダー自体は表示しない。
 */
export const THEME_PREVIEW_DIFF = `--- a/util.py
+++ b/util.py
@@ -1,1 +1,1 @@
- print("Hello, " + name)
+ print(f"Hello, {name}!")
`;

/** Parity of the inline `capitalize` helper in ThemeDialog. （ThemeDialog 内のインライン `capitalize` ヘルパーと同等。例: "dark" → "Dark"） */
export function capitalizeThemeType(type: string): string {
  return type.charAt(0).toUpperCase() + type.slice(1);
}

// 【補足】テーマ一覧の 1 行。value はテーマ名（Auto の場合は AUTO_THEME_NAME）、
// themeNameDisplay / themeTypeDisplay は左右 2 列に分けて表示する名前と種類。
export interface OpenTuiThemeItem extends DialogListItem<string> {
  label: string;
  themeNameDisplay: string;
  themeTypeDisplay: string;
}

/**
 * Parity of ThemeDialog's `themeItems`: Auto first, then built-in themes
 * (type !== 'custom'), then the scope-local custom theme names.
 *
 * 日本語
 * ThemeDialog の `themeItems` と同等: 先頭に Auto、次に組み込みテーマ（type !== 'custom'）、
 * 最後に選択中スコープのカスタムテーマ名を並べる。
 * 【補足】`...array.map(...)` はスプレッド構文で、map の結果の要素を外側の配列に展開して連結する。
 */
export function buildThemeItems(
  builtInThemes: ReadonlyArray<{ name: string; type: string }>,
  customThemeNames: readonly string[],
): OpenTuiThemeItem[] {
  return [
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
      themeTypeDisplay: capitalizeThemeType(theme.type),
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
}

// 【補足】computeThemePreviewLayout() の戻り値。プレビュー欄の上下パディング有無、
// コード例と diff 例それぞれの高さ、プレビュー欄自体を表示するかどうか。
export interface ThemePreviewLayout {
  includePadding: boolean;
  codeBlockHeight: number;
  diffHeight: number;
  /**
   * False when the region cannot pay even the pane's one-row-per-pane
   * minimum; the caller then skips the preview column entirely, mirroring
   * the mode dialog's not-painted-at-all cap.
   *
   * 日本語
   * 領域が「各ペイン最低 1 行」すら払えない場合は false。その場合、呼び出し側はプレビュー列を
   * まるごと省略する。モード選択ダイアログの「まったく描画しない」上限と同じ考え方。
   */
  showPreview: boolean;
}

/**
 * The preview column's region-paid budget. ink floors the pane at the left
 * column's height, but the port's left column is windowed from the region,
 * so the pane derives from what the region leaves the columns — the frame's
 * border and padding (4), the footer hint's margin (1) and the rows the
 * footer hint wraps into — not from the full item count, whose floor would
 * grow the unshrinkable frame past the region. The list window charges the
 * footer the same measured rows, so the two budgets cannot drift on a run
 * where the hint wraps.
 *
 * Rows shed in ink's order — padding, then the 60/40 split shrinks — and
 * when even the pane's one-row-per-pane minimum does not fit, the pane does
 * not paint at all.
 *
 * 日本語
 * プレビュー列の、領域から支払われる行数予算。ink はプレビュー欄の高さを左列の高さ以上にするが、
 * この移植版の左列は領域に合わせて窓表示されるので、プレビュー欄は全項目数からではなく、
 * 領域が列に残す行数から算出する。その内訳は、枠の線とパディング（4）、フッターヒントの余白（1）、
 * フッターヒントが折り返される行数を差し引いた残り。全項目数を下限にすると、縮められない枠が
 * 領域を超えて大きくなってしまう。リストの窓もフッターに同じ計測行数を計上するので、
 * ヒントが折り返される場合でも 2 つの予算がずれることはない。
 *
 * 行は ink と同じ順序で削られる: まずパディング、次に 60/40 の分割が縮む。各ペイン最低 1 行
 * すら入らない場合、プレビュー欄はまったく描画されない。
 * 【補足】例: regionHeight=20, footerRows=1 → columnBudget=14 → paneRows=14-5-2=7 →
 * コード例 ceil(7*0.6)=5 行、diff 例 2 行、パディングあり。
 */
export function computeThemePreviewLayout(
  regionHeight: number | undefined,
  footerRows: number,
): ThemePreviewLayout {
  if (regionHeight === undefined) {
    // No region: the samples paint whole.
    // 日本語: 領域の指定なし: サンプルを全体描画する。
    return {
      includePadding: true,
      codeBlockHeight: 6,
      diffHeight: 5,
      showPreview: true,
    };
  }
  const columnBudget = Math.max(0, regionHeight - 5 - footerRows);
  // The pane's own chrome: the Preview title (1), the pane box's marginTop
  // (1) and border (2), and the diff's marginTop (1).
  // 日本語: プレビュー欄自身の装飾行: Preview の見出し（1）、ペインの箱の marginTop（1）と
  // 枠線（2）、diff の marginTop（1）。
  const paneChromeRows = 5;
  let includePadding = true;
  let paneRows = columnBudget - paneChromeRows - 2; // paddingY costs 2 （上下パディングで 2 行使う）
  if (paneRows < 2) {
    includePadding = false;
    paneRows = columnBudget - paneChromeRows;
  }
  if (paneRows < 2) {
    return {
      includePadding: false,
      codeBlockHeight: 0,
      diffHeight: 0,
      showPreview: false,
    };
  }
  const codeBlockHeight = Math.min(
    paneRows - 1,
    Math.max(1, Math.ceil(paneRows * 0.6)),
  );
  return {
    includePadding,
    codeBlockHeight,
    diffHeight: paneRows - codeBlockHeight,
    showPreview: true,
  };
}

// 【補足】onSelect の themeName が undefined のときはキャンセル（Esc）を意味する。
// onHighlight はハイライト移動のたびに呼ばれる（ink 版ではプレビュー用。opentui-dialog-mount.tsx は現状空関数を渡す）。
export interface OpenTuiThemeDialogProps {
  onSelect: (themeName: string | undefined, scope: SettingScope) => void;
  onHighlight: (themeName: string | undefined) => void;
  settings: LoadedSettings;
  availableTerminalHeight?: number;
}

export function OpenTuiThemeDialog(props: OpenTuiThemeDialogProps) {
  const { onSelect, onHighlight, settings, availableTerminalHeight } = props;

  const [selectedScope, setSelectedScope] = useState<SettingScope>(
    SettingScope.User,
  );
  // An unset theme means auto-detection is in effect — highlight Auto.
  // 日本語: テーマが未設定なら自動検出が有効になっているので、Auto をハイライトする。
  const [highlightedThemeName, setHighlightedThemeName] = useState<
    string | undefined
  >(settings.merged.ui?.theme || AUTO_THEME_NAME);
  const [mode, setMode] = useState<'theme' | 'scope'>('theme');

  // 【補足】カスタムテーマは、User スコープ選択中は User 設定のものだけ、それ以外では全スコープを
  // マージした値から取る（ink 版 ThemeDialog と同じ分岐）。
  const customThemes =
    selectedScope === SettingScope.User
      ? settings.user.settings.ui?.customThemes || {}
      : settings.merged.ui?.customThemes || {};
  const builtInThemes = themeManager
    .getAvailableThemes()
    .filter((theme) => theme.type !== 'custom');
  const themeItems = buildThemeItems(builtInThemes, Object.keys(customThemes));

  const initialThemeIndex = themeItems.findIndex(
    (item) => item.value === highlightedThemeName,
  );
  const safeInitialThemeIndex = initialThemeIndex >= 0 ? initialThemeIndex : 0;

  const regionHeight = clampDialogHeight(availableTerminalHeight);
  const { width } = useTerminalDimensions();
  const contentWidth = dialogContentWidth(width);
  const themeTitleRun = `> ${t('Select Theme')} `;
  const themeFooterText = t('(Use Enter to select, Tab to configure scope)');
  // The pane windows from the same region the list does; ink's floor at the
  // left column's height is inert here because the windowed column never
  // exceeds the budget the region leaves. Both budgets charge the footer the
  // rows it wraps into, so a hint that wraps cannot leave the frame a row
  // taller than the region clips.
  // 日本語: プレビュー欄はリストと同じ領域から窓を決める。左列が窓表示される以上、その列が領域の残す
  // 予算を超えることはないので、「左列の高さ以上」という ink の下限はここでは効果がない。
  // 両方の予算がフッターに折り返し後の行数を計上するので、ヒントが折り返しても、枠が領域のクリップより
  // 1 行高くなることはない。
  const footerRows = wrappedRows(themeFooterText, contentWidth);
  const layout = computeThemePreviewLayout(regionHeight, footerRows);
  // The title row's width is the left column's: its 45% share of the frame's
  // content less the column's padding, or the whole content width once the
  // preview pane sheds.
  // 日本語: タイトル行の幅は左列の幅: 枠の内容幅の 45% から列のパディングを引いたもの。
  // プレビュー欄が省略された場合は内容幅全体。
  const titleColumnWidth = layout.showPreview
    ? Math.max(1, Math.floor(contentWidth * 0.45) - 2)
    : Math.max(1, contentWidth);
  // The frame (4), the title's margin (1) and the footer hint's margin (1)
  // are the rows no run can wrap into; the title and the footer are charged
  // the rows they wrap into at the width they paint, and the list windows
  // from what is left, capped at the ink constant.
  // 日本語: 枠（4）、タイトルの余白（1）、フッターヒントの余白（1）は、どの文字列も折り返して
  // 入り込めない行。タイトルとフッターには描画される幅で折り返した行数を計上し、リストは残りの行数から
  // ink の定数を上限として窓を決める。
  // 【補足】regionListWindow（dialogs-core.ts）は { maxItemsToShow, showScrollArrows } を返す。
  const themeWindow = regionListWindow(
    regionHeight,
    {
      fixed: 6,
      runs: [
        { text: themeTitleRun, width: titleColumnWidth },
        { text: themeFooterText, width: contentWidth },
      ],
    },
    themeItems.length,
    THEME_DIALOG_MAX_ITEMS_TO_SHOW,
  );
  const themeList = useDialogSelect({
    items: themeItems,
    initialIndex: safeInitialThemeIndex,
    focused: mode === 'theme',
    maxItemsToShow: themeWindow.maxItemsToShow,
    // The item list grows/shrinks with the scope's custom themes; re-sync
    // the cursor on scope change like ink's useSelectionList re-clamps.
    // 日本語: 項目リストはスコープのカスタムテーマに応じて増減する。ink の useSelectionList が
    // 範囲に収め直すのと同様に、スコープが変わったらカーソルを再同期する。
    resyncKey: selectedScope,
    onSelect: (themeName) => onSelect(themeName, selectedScope),
    onHighlight: (themeName) => {
      setHighlightedThemeName(themeName);
      onHighlight(themeName);
    },
  });

  // 【補足】スコープ選択リスト。ハイライトしただけで selectedScope が変わり（カスタムテーマ一覧も変わる）、
  // Enter でハイライト中のテーマをそのスコープに保存する。
  const scopeItems = getScopeItems().map((item) => ({
    label: t(item.label),
    key: item.value,
    value: item.value,
  }));
  const initialScopeIndex = scopeItems.findIndex(
    (item) => item.value === selectedScope,
  );
  const scopeTitleRun = `> ${t('Apply To')}`;
  const scopeFooterText = t('(Use Enter to apply scope, Tab to go back)');
  const scopeWindow = regionListWindow(
    regionHeight,
    {
      fixed: 6,
      runs: [
        { text: scopeTitleRun, width: contentWidth },
        { text: scopeFooterText, width: contentWidth },
      ],
    },
    scopeItems.length,
    10,
  );
  const scopeList = useDialogSelect({
    items: scopeItems,
    initialIndex: initialScopeIndex >= 0 ? initialScopeIndex : 0,
    focused: mode === 'scope',
    numbers: mode === 'scope',
    maxItemsToShow: scopeWindow.maxItemsToShow,
    onSelect: (scope) => onSelect(highlightedThemeName, scope),
    onHighlight: (scope) => setSelectedScope(scope),
  });

  // Tab toggles views, Esc cancels — the exact ThemeDialog bindings. The
  // list keys (↑/↓/j/k/Enter/digits) live in useDialogSelect.
  // 日本語: Tab でビューを切り替え、Esc でキャンセルする（ThemeDialog とまったく同じ割り当て）。
  // リストのキー（↑/↓/j/k/Enter/数字）は useDialogSelect 側にある。
  useDialogFrameKeys({
    onTab: () => setMode((prev) => (prev === 'theme' ? 'scope' : 'theme')),
    onEscape: () => onSelect(undefined, selectedScope),
  });

  const otherScopeModifiedMessage = getScopeMessageForSetting(
    'ui.theme',
    selectedScope,
    settings,
  );
  // The scope message shares the title row, so it clips to what the title
  // leaves in the left column instead of wrapping onto a second row the
  // charge never paid.
  // 日本語: スコープのメッセージはタイトル行を共有するので、予算に計上していない 2 行目へ折り返さず、
  // 左列でタイトルが残した幅に切り詰める。
  const scopeMessageWidth = Math.max(
    0,
    titleColumnWidth - getCachedStringWidth(themeTitleRun),
  );

  // 【補足】描画: theme モードでは左列（45%）にタイトル + テーマ一覧、右列（55%）にプレビュー。
  // プレビューは OpenTUI 組み込みの <code>（シンタックスハイライト）と <diff> 要素を使い、
  // SYNTAX（theme.ts）の配色で描画する。scope モードでは「Apply To」とスコープ一覧だけを表示する。
  return (
    <DialogFrame>
      {mode === 'theme' ? (
        <box flexDirection="row">
          <box
            flexDirection="column"
            width={layout.showPreview ? '45%' : '100%'}
            paddingRight={layout.showPreview ? 2 : 0}
          >
            <box flexDirection="row" marginBottom={1}>
              <text fg={C.text} attributes={1}>
                {'> '}
                {t('Select Theme')}{' '}
              </text>
              <text fg={C.dim}>
                {truncateToWidth(otherScopeModifiedMessage, scopeMessageWidth)}
              </text>
            </box>
            <DialogSelect
              items={themeItems}
              activeIndex={themeList.activeIndex}
              scrollOffset={themeList.scrollOffset}
              maxItemsToShow={themeWindow.maxItemsToShow}
              showScrollArrows={themeWindow.showScrollArrows}
              showNumbers={mode === 'theme'}
              focused={mode === 'theme'}
              onHover={themeList.setActiveIndex}
              onSelectIndex={themeList.selectIndex}
              onWheel={(direction) =>
                themeList.setActiveIndex(
                  themeList.activeIndexRef.current +
                    (direction === 'down' ? 1 : -1),
                )
              }
              renderLabel={(item, { titleColor }) => {
                // Each item row is charged one physical row, so the label
                // clips to the columns the row owns: the column's width less
                // DialogSelect's indicator box (2) and its number box
                // (digits + 2).
                // 日本語: 各項目行は物理的に 1 行として計上されるので、ラベルはその行が持つ桁数に
                // 切り詰める: 列の幅から DialogSelect のインジケーター枠（2）と番号枠（桁数 + 2）を引いたもの。
                const labelWidth = Math.max(
                  1,
                  titleColumnWidth - 4 - String(themeItems.length).length,
                );
                const nameRun = clipToWidth(
                  `${item.themeNameDisplay} `,
                  labelWidth,
                );
                return (
                  <box flexDirection="row">
                    <text fg={titleColor}>{nameRun}</text>
                    <text fg={C.dim}>
                      {clipToWidth(
                        item.themeTypeDisplay,
                        Math.max(0, labelWidth - getCachedStringWidth(nameRun)),
                      )}
                    </text>
                  </box>
                );
              }}
            />
          </box>

          {layout.showPreview && (
            <box flexDirection="column" width="55%" paddingLeft={2}>
              <text fg={C.text} attributes={1}>
                {t('Preview')}
              </text>
              <box
                flexDirection="column"
                borderStyle="single"
                borderColor={C.dim}
                paddingX={1}
                paddingY={layout.includePadding ? 1 : 0}
                marginTop={1}
              >
                <code
                  content={THEME_PREVIEW_CODE}
                  filetype="python"
                  syntaxStyle={SYNTAX}
                  fg={C.text}
                  height={layout.codeBlockHeight}
                />
                <box marginTop={1}>
                  <diff
                    diff={THEME_PREVIEW_DIFF}
                    view="unified"
                    filetype="python"
                    syntaxStyle={SYNTAX}
                    fg={C.text}
                    height={layout.diffHeight}
                  />
                </box>
              </box>
            </box>
          )}
        </box>
      ) : (
        <box flexDirection="column">
          <box flexDirection="row" marginBottom={1}>
            <text fg={C.text} attributes={1}>
              {'> '}
              {t('Apply To')}
            </text>
          </box>
          <DialogSelect
            items={scopeItems}
            activeIndex={scopeList.activeIndex}
            scrollOffset={scopeList.scrollOffset}
            maxItemsToShow={scopeWindow.maxItemsToShow}
            showScrollArrows={scopeWindow.showScrollArrows}
            showNumbers={mode === 'scope'}
            focused={mode === 'scope'}
            onHover={scopeList.setActiveIndex}
            onSelectIndex={scopeList.selectIndex}
            onWheel={(direction) =>
              scopeList.setActiveIndex(
                scopeList.activeIndexRef.current +
                  (direction === 'down' ? 1 : -1),
              )
            }
            renderLabel={(item, { titleColor }) => (
              <text fg={titleColor}>
                {clipToWidth(
                  item.label,
                  Math.max(
                    1,
                    contentWidth - 4 - String(scopeItems.length).length,
                  ),
                )}
              </text>
            )}
          />
        </box>
      )}
      <FooterHint text={mode === 'theme' ? themeFooterText : scopeFooterText} />
    </DialogFrame>
  );
}
