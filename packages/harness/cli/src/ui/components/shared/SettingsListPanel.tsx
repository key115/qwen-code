/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import {
  useState,
  useMemo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
} from 'react';
import { Box, Text, useStdout } from 'ink';
import chalk from 'chalk';
import { theme } from '../../semantic-colors.js';
import { SelectionGradient } from '../SelectionText.js';
import type {
  SettingsType,
  SettingsValue,
} from '../../../config/settingsSchema.js';
import { TOGGLE_TYPES } from '../../../config/settingsSchema.js';
import { InputField } from './InputField.js';
import type { TextBuffer } from './text-buffer.js';
import {
  cpSlice,
  cpLen,
  cpIndexToOffset,
  getCachedStringWidth,
} from '../../utils/textUtils.js';
import type { Key } from '../../hooks/useKeypress.js';
import { useSettingsNavigation } from '../../hooks/useSettingsNavigation.js';
import { useInlineEditBuffer } from '../../hooks/useInlineEditBuffer.js';
import { SHORTCUT_HINTS } from '../../constants/shortcuts.js';
import { useSearchBuffer } from '../../hooks/useSearchBuffer.js';
import { figures } from '../../utils/figures.js';
import {
  useRegisterActionHandlers,
  useRegisterFallbackHandler,
  type ActionHandler,
} from '../../contexts/ActionHandlerRegistry.js';
import { useRegisterHints } from '../../contexts/HintRegistryContext.js';

/**
 * Represents a single item in the settings list panel.
 */
// 設定一覧パネルの1項目を表す。
export interface SettingsDialogItem {
  /** Non-selectable heading shared by contiguous rows. */
  // 連続する複数行が共有する、選択対象外の見出し。
  groupLabel?: string;
  /** Unique identifier for the item */
  // 項目を一意に識別する値。
  key: string;
  /** Display label */
  // 表示用のラベル。
  label: string;
  /**
   * Optional colored segments replacing the label text. The label string is
   * still used for filtering and width measurement.
   */
  // ラベルの代わりに表示する、色を個別に指定したテキスト断片。
  // 省略できる。
  // 絞り込みと幅の計測には元のラベル文字列を使う。
  labelSegments?: readonly SettingsSuffixSegment[];
  /** Optional label color when the item is not focused. */
  // 項目にフォーカスがないときのラベル色。
  // 省略できる。
  labelColor?: string;
  /** Optional product gradient for an active item's label. */
  // 有効な項目のラベルに適用する、製品固有のグラデーション。
  // 省略できる。
  labelGradient?: string[];
  /**
   * Optional colored icon/badge rendered right after the label (e.g. a promo
   * marker). Rendered in its own color, independent of the label color.
   */
  // ラベルのすぐ後ろに置く、キャンペーンの印などの任意のアイコンやバッジ。
  // ラベル色とは独立して自身の色で描く。
  labelSuffix?: { text: string; color: string };
  /** Optional description below label */
  // ラベルの下に表示する任意の説明。
  description?: string;
  /** Item type for determining interaction behavior */
  // 操作時の動作を決める項目の種類。
  type: SettingsType;
  /** Pre-formatted display value (with * if modified) */
  // 表示用に整形済みの値。
  // 変更された場合は * を含む。
  displayValue: string;
  /**
   * Whether the display value should use the focus color when the row is
   * focused. Defaults to true.
   */
  // 行にフォーカスがあるとき、表示値にもフォーカス色を使うか。
  // 既定は true。
  highlightValueOnFocus?: boolean;
  /** Grey out value (at default) */
  // 既定値の場合は値を灰色で表示する。
  isGreyedOut?: boolean;
  /** Scope message e.g., "(Modified in Workspace)" */
  // ワークスペースで変更されたことなど、設定の適用範囲を示すメッセージ。
  scopeMessage?: string;
  /** Raw value for edit mode initialization */
  // 編集モードの初期化に使う、整形前の値。
  rawValue?: SettingsValue;
  /** Optional pre-formatted edit buffer value for complex types */
  // 複合型などのために任意で指定する、編集バッファ用に整形済みの値。
  editValue?: string;
  /**
   * Optional colored prefix rendered before displayValue.
   * Example: `{ text: "[Security Restricted]", color: "red" }`
   */
  // displayValue の直前に表示する、色を指定できる任意の接頭辞。
  // 例ではセキュリティ上の制限を赤で示す。
  displayValuePrefix?: { text: string; color: string };
  /**
   * Optional value rendered struck-through immediately before displayValue.
   */
  // displayValue のすぐ前に取り消し線付きで表示する任意の値。
  displayValueStrike?: string;
  /**
   * Optional warning text shown below the description when this item is focused.
   * Rendered in the specified color.
   */
  // この項目にフォーカスがあるとき、説明の下に指定した色で表示する任意の警告文。
  focusedWarning?: { text: string; color: string };
  /**
   * Optional inline detail appended right after the label regardless of focus.
   * Use it for state that should stay visible while navigating elsewhere.
   */
  // フォーカスにかかわらずラベルのすぐ後ろに加える任意の補足。
  // 別の項目へ移動しても見えているべき状態に使う。
  suffix?: string;
  /** Optional suffix color. Defaults to secondary text. */
  // 任意の接尾辞の色。
  // 既定は補助テキストの色。
  suffixColor?: string;
  /**
   * Optional inline detail appended right after the label, but ONLY while this
   * item is focused. Use it for focus-only context (e.g. a model's default
   * thinking depth / context window). Rendered in the secondary text color.
   */
  // この項目にフォーカスがある間だけラベルのすぐ後ろに加える任意の補足。
  // モデルの既定の思考深度やコンテキストウィンドウなど、選択中だけ必要な情報を補助テキストの色で表示する。
  focusedSuffix?: string;
  /**
   * Optional multi-segment replacement for `suffix` / `focusedSuffix`, drawn in
   * the same slot between the label and the value column. Each segment carries
   * its own color, which `suffix` cannot: it renders as a single `<Text>`.
   *
   * Use it when parts of one inline group need different emphasis — the model
   * picker highlights just the column the arrow keys currently drive, leaving
   * the rest dim. Segments are concatenated verbatim, so callers own their own
   * padding and spacing.
   */
  // suffix や focusedSuffix の代わりに、ラベルと値の列の間に複数のテキスト断片を並べられる。
  // 1つの Text として描く suffix と異なり、断片ごとに色を持てる。
  // たとえばモデル選択では矢印で操作する列だけを強調し、残りを薄くする。
  // 断片はそのまま連結するので、余白や区切りの空白は呼び出し側が含める。
  suffixSegments?: SettingsSuffixSegment[];
  /**
   * Focused-row variant of `suffixSegments`, mirroring how `focusedSuffix`
   * varies `suffix`. Used when the focused row must mark which part of the
   * group the keyboard is currently driving.
   */
  // フォーカス中の行で suffixSegments の代わりに使う。
  // suffix に対する focusedSuffix と同じ関係。
  // 現在キーボードで操作できる部分を行内で示す場合に使う。
  focusedSuffixSegments?: SettingsSuffixSegment[];
}

/**
 * One run of inline text after a row's label, styled independently.
 *
 * `dimColor` is separate from `color` because a control that has run out of
 * travel still needs its own hue — the model picker greys a caret at the end
 * of its range while the caret that can still move keeps the focus color.
 */
// 行のラベルの後に置き、個別にスタイルを指定できるテキスト断片。
// 端まで移動したコントロールでも独自の色が必要なので dimColor は color と分ける。
// モデル選択では範囲の端の矢印を灰色にし、まだ動ける側の矢印にはフォーカス色を保つ。
export interface SettingsSuffixSegment {
  text: string;
  color?: string;
  bold?: boolean;
  dimColor?: boolean;
}

/**
 * Props for SettingsListPanel component.
 *
 * SettingsListPanel is a pure content panel that renders a scrollable,
 * searchable, inline-editable settings list. It is designed to be placed
 * INSIDE a BaseTabDialog — it never wraps one itself.
 */
// SettingsListPanel のプロパティ。
// スクロール、検索、その場での編集ができる設定一覧の本文を描画する。
// BaseTabDialog の内側に置く想定で、パネル自身がダイアログを包むことはない。
export interface SettingsListPanelProps {
  // Search (optional feature)
  // 任意で有効にする検索機能。
  /** Whether to show the search input. Default: true */
  // 検索欄を表示するか。
  // 既定は true。
  searchEnabled?: boolean;
  /** Placeholder text for search input. Default: "Search to filter" */
  // 検索欄が空のときに表示する案内。
  // 既定は Search to filter。
  searchPlaceholder?: string;
  /** Message shown when filtering produces no items. */
  // 絞り込みの結果、項目が1つもなかった場合のメッセージ。
  emptyMessage?: string;
  /**
   * External search buffer. When provided, the parent is responsible for
   * filtering `items` — SLP only renders the search input.
   * When omitted and `searchEnabled` is true, SLP creates its own buffer
   * and filters items internally using `filterFn` (or a default includes match
   * on label, description, and displayValue).
   */
  // 外部の検索バッファ。
  // 指定した場合、items の絞り込みは親に任せ、パネルは検索欄だけを描く。
  // 指定がなく searchEnabled が true なら、パネルが自分でバッファを作り、filterFn または既定の条件でラベル、説明、displayValue の部分一致を調べる。
  searchBuffer?: TextBuffer;
  /**
   * Custom filter predicate used by the built-in search.
   * Called for each item when the internal search query is non-empty.
   * Only used when `searchBuffer` is NOT provided (i.e. internal search mode).
   * Defaults to case-insensitive includes on label + description + displayValue.
   */
  // 内蔵検索用の独自の絞り込み条件。
  // 外部の searchBuffer がない場合に限り、内部の検索文字列が空でなければ項目ごとに呼ぶ。
  // 既定ではラベル、説明、displayValue について大文字と小文字を区別せず部分一致を調べる。
  filterFn?: (item: SettingsDialogItem, query: string) => boolean;

  /** Keep this action visible above the scrolling items and search. */
  // 一覧と検索欄がスクロールしても、その上にこの操作を表示しておく。
  pinnedItemKey?: string;
  /** Color for the focused row's indicator, label and value. */
  // フォーカス中の行の目印、ラベル、値に使う色。
  selectionColor?: string;
  selectionGradient?: string[];

  // Items - parent provides the list
  // 一覧の項目は親から渡す。
  /** List of items to display */
  // 表示する項目の一覧。
  items: SettingsDialogItem[];

  // Layout
  // レイアウト
  /** Maximum number of items to show at once */
  // 一度に表示する項目数の上限。
  maxItemsToShow: number;
  /** Fixed label width for cross-list alignment. */
  // 一覧どうしの位置をそろえるための固定ラベル幅。
  labelWidth?: number;
  /** Maximum label width for alignment */
  // 位置をそろえる際のラベル幅の上限。
  maxLabelWidth?: number;
  /**
   * Lines per item for height calculation and description rendering.
   * Default: 2 (1 label row + 1 description row).
   * Set to 3 for richer items (1 label row + 2 description rows), etc.
   */
  // 高さの計算と説明の表示に使う、項目あたりの行数。
  // 既定はラベル1行と説明1行の計2行。
  // 詳しい項目は3にしてラベル1行と説明2行にするなど調整できる。
  itemHeight?: number;

  // Action callbacks
  // 操作時に呼び出すコールバック。
  /** Called when a boolean/enum item is toggled */
  // 真偽値または列挙型の項目を切り替えたときに呼ぶ。
  onItemToggle: (key: string, item: SettingsDialogItem) => void;
  /** Called when edit mode is committed with new value */
  // 編集モードで新しい値を確定したときに呼ぶ。
  onEditCommit: (
    key: string,
    newValue: string,
    item: SettingsDialogItem,
  ) => boolean | void;
  /** Called when Ctrl+C is pressed to clear/reset an item */
  // Ctrl+C で項目を消去またはリセットするときに呼ぶ。
  onItemClear: (key: string, item: SettingsDialogItem) => void;
  /** Called when dialog should close */
  // ダイアログを閉じる必要があるときに呼ぶ。
  onClose: () => void;
  /**
   * When true, the list is read-only: Enter does not start inline editing,
   * and toggle/clear callbacks are never invoked from keyboard input.
   * Default: false.
   */
  // true なら一覧は読み取り専用。
  // Enter で編集を開始せず、キー入力から切り替えや消去のコールバックを呼ぶこともない。
  // 既定は false。
  readOnly?: boolean;
  /** Optional custom key handler for parent-specific keys. Return true if handled. */
  // 親固有のキーを処理する任意のハンドラー。
  // 処理したら true を返す。
  onKeyPress?: (
    key: Key,
    currentItem: SettingsDialogItem | undefined,
  ) => boolean;

  /** Optional P1-localized replacement for the default navigation hint. */
  // 既定の移動案内を、P1 で翻訳した文言に差し替えるための任意指定。
  navigationHint?: string;

  /**
   * Stable identity for the current search source. When provided, the
   * built-in search is cleared only when this value changes, rather than when
   * item keys change. This lets callers refresh a list in place without
   * discarding the user's query while still clearing it on tab/source changes.
   */
  // 現在の検索元を識別する安定した値。
  // 指定すると、項目のキーが変わっても検索語を維持し、この値が変わったときだけ内蔵検索を消去する。
  // 同じ一覧を更新する間はユーザーの検索を保ち、タブや検索元を切り替えたら消去できる。
  searchResetKey?: string;

  /** Available terminal height for dynamic windowing */
  // 表示範囲を動的に決める際に利用できる端末の行数。
  availableHeight?: number;

  /**
   * Stable item-slot count for the layout container height.
   * Set this to the maximum number of items across all tabs so
   * the container height stays constant when switching tabs.
   * Capped by terminal constraints and maxItemsToShow.
   * When omitted, falls back to items.length (height tracks current tab).
   */
  // コンテナーの高さの基準となる項目枠の数。
  // 全タブで最も多い項目数を指定すると、タブの切り替えでコンテナーの高さが変わらない。
  // 端末の制約と maxItemsToShow が上限。
  // 省略した場合は items.length を使い、現在のタブに応じた高さになる。
  minItemSlots?: number;

  /** Optional footer configuration */
  // フッターの任意の設定。
  footer?: {
    content:
      | React.ReactNode
      | ((currentItem: SettingsDialogItem | undefined) => React.ReactNode);
    height: number;
  };

  /**
   * Reserved height for the footer area.
   * When set, the items container always reserves this many lines for the
   * footer, even when `footer` is not yet visible. This prevents layout
   * height jumps when the footer dynamically appears.
   * Defaults to `footer.height` when footer is provided, 0 otherwise.
   */
  // フッター用に確保する行数。
  // 指定すると footer がまだ表示されていなくてもその行数を確保し、後からフッターが現れたときに高さが急に変わるのを防ぐ。
  // 既定は footer があればその height、なければ 0。
  reservedFooterHeight?: number;

  /**
   * Whether the search input should be focused (receive keyboard input).
   * When false, the search box is still visible but unfocused — keystrokes
   * propagate to the container keyboard instead.
   * Only relevant when `searchEnabled` is true.
   * Default: true.
   */
  // 検索欄にフォーカスしてキーボード入力を受けるか。
  // false でも検索欄は表示されるが、キー入力はコンテナー側に渡す。
  // searchEnabled が true の場合だけ有効。
  // 既定は true。
  searchFocused?: boolean;

  /**
   * How the built-in search is entered.
   *
   * - `'always'` (default): the search input owns every printable key for as
   *   long as it is focused — the historical behavior.
   * - `'slash'`: the input starts unfocused and `/` activates it. Bare letters
   *   are then free for the panel's own shortcuts, which is what the model
   *   picker uses for `s` (apply for this session only). Slash mode also
   *   disables the bare-`c` toggle below, since in that mode single letters
   *   belong to the caller, not to this panel.
   *
   * Only meaningful when SLP owns the search (`searchEnabled` and no external
   * `searchBuffer`).
   */
  // 内蔵検索の開始方法。
  // 既定の always では従来どおり、検索欄にフォーカスがある間は印字可能なキーをすべて検索入力に使う。
  // slash では最初はフォーカスせず、スラッシュで検索を開始する。
  // 単独の英字はパネル固有のショートカットに使え、モデル選択では s で現在のセッションにだけ適用する。
  // このモードでは単独の英字を呼び出し側に任せるので、後述の c での切り替えも無効になる。
  // searchEnabled が有効で、外部の searchBuffer がなくパネル自身が検索する場合にだけ意味がある。
  searchTrigger?: 'always' | 'slash';

  /**
   * Notified when slash-mode search is entered or left, and when the query goes
   * from empty to non-empty or back — including on unmount. Parents that render
   * their own footer (rather than letting BaseTabDialog compose hints) need
   * this to keep the footer honest.
   *
   * Deliberately not fired per keystroke: `hasQuery` is a flag, not the text,
   * so typing does not re-render the parent.
   */
  // スラッシュでの検索の開始・終了、または検索文字列が空かどうかの変化を、アンマウント時も含めて通知する。
  // BaseTabDialog の案内を使わずフッターを独自に描く親が正しい状態を表示するために使う。
  // hasQuery は文字列そのものではなく真偽値で、打鍵ごとに通知して親を再描画することはない。
  onSearchStateChange?: (state: { active: boolean; hasQuery: boolean }) => void;

  /**
   * Fires with the key of the row that currently has keyboard focus, and with
   * `undefined` when the panel unmounts.
   *
   * For a caller that renders a footer *outside* this panel and needs it to
   * describe the focused row — `footer.content` only reaches the panel's own
   * footer. It carries the key rather than the item because callers typically
   * rebuild `items` during render, so the object identity changes every frame
   * and would drive an endless render loop; a string lets React bail out.
   *
   * The unmount call matters on tab switches: each tab renders its own panel,
   * and without it the caller keeps pointing at the outgoing tab's row for a
   * frame, long enough for the footer to blank and come back.
   */
  // キーボードフォーカスがある行のキーを通知し、アンマウント時には undefined を渡す。
  // パネル外のフッターで選択中の行を説明する呼び出し側が使う。
  // footer.content が届くのはパネル内のフッターだけ。
  // items は親の描画ごとに作り直されることが多いため、項目オブジェクトを渡すと毎回参照が変わって再描画が止まらなくなる。
  // 文字列のキーなら React が同じ値への更新を省ける。
  // タブごとにパネルを持つため、アンマウント時の通知がないと切り替え直後の1フレームで古い行を参照し続け、フッターが一瞬消えて戻る。
  onActiveKeyChange?: (key: string | undefined) => void;

  /**
   * Optional key of the item to focus initially.
   * If not found, falls back to the first item.
   */
  // 初期フォーカスを置く項目のキー。
  // 省略でき、見つからなければ最初の項目を使う。
  initialActiveKey?: string;

  /**
   * Optional search query string for highlighting matching text
   * in item labels and descriptions with a yellow background.
   * When omitted (the default), SLP automatically uses the current
   * search text (internal or external) for highlighting.
   * Pass an empty string to explicitly disable highlighting.
   */
  // ラベルや説明で一致箇所の背景を黄色にするための任意の検索語。
  // 省略した場合は、パネルが現在の内部または外部の検索テキストを使う。
  // 強調を明示的に無効にするには空文字列を渡す。
  highlightQuery?: string;

  /**
   * Maximum fraction of terminal height the panel may occupy.
   * Overrides the built-in half-screen cap for callers that intentionally
   * take over the screen (e.g. `/settings`, which is a dedicated panel and
   * doesn't need to preserve conversation visibility like a popover).
   * Defaults to 0.5 (half-screen).
   */
  // パネルの高さを端末全体に対する割合で制限する。
  // 既定の上限は 0.5 で画面の半分。
  // /settings のように、ポップオーバーと異なり会話を見せ続ける必要がなく、専用画面を意図して使う呼び出し側は割合を上げられる。
  heightCapRatio?: number;

  /**
   * Horizontal placement of the value column.
   * - `'right'` (default): values are right-aligned against the panel edge.
   * - `'left'`: values start immediately after the label column, so they stay
   *   next to their label instead of being stranded across a wide terminal.
   */
  // 値の列を置く位置。
  // 既定の right はパネル右端にそろえる。
  // left はラベル列のすぐ後から値を表示し、幅の広い端末で値とラベルが離れすぎないようにする。
  valueAlign?: 'left' | 'right';
}

/** Pad a string to a fixed width with trailing spaces. */
// 末尾に空白を加えて文字列を指定幅にそろえる。
function padRight(s: string, width: number): string {
  const length = getCachedStringWidth(s);
  return length >= width ? s : s + ' '.repeat(width - length);
}

/**
 * Highlight all case-insensitive occurrences of `query` in `text`
 * with a yellow background. Returns a chalk-formatted string.
 *
 * Exported for direct unit testing — ink-testing-library's `lastFrame()`
 * strips ANSI escape codes from rendered output, so we cannot detect the
 * `\u001b[43m` (bgYellow) markers via component-level frame assertions.
 * Testing this function directly is the most reliable coverage.
 */
// 大文字と小文字を区別せず text 内の query をすべて探し、背景を黄色にした chalk 形式の文字列を返す。
// ink-testing-library の lastFrame() は ANSI エスケープコードを消すため、コンポーネントの描画結果から bgYellow を検出できない。
// この関数を公開し、単体テストで直接確認するのが最も確実。
export function highlightText(text: string, query: string): string {
  if (!query || !text) return text;
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  if (!lowerText.includes(lowerQuery)) return text;

  let result = '';
  let lastIdx = 0;
  let searchStart = 0;

  while (searchStart < lowerText.length) {
    const idx = lowerText.indexOf(lowerQuery, searchStart);
    if (idx === -1) break;

    result += text.slice(lastIdx, idx);
    result += chalk.bgYellow.black(text.slice(idx, idx + query.length));
    lastIdx = idx + query.length;
    searchStart = lastIdx;
  }

  result += text.slice(lastIdx);
  return result;
}

/**
 * Maximum half-screen height cap for the settings dialog.
 * The dialog never occupies more than half the terminal.
 */
// 設定ダイアログの高さの上限。
// 端末の半分を超えない。
const HALF_SCREEN_CAP_RATIO = 0.5;

/**
 * Columns between the label and value columns when `valueAlign` is `'left'`.
 * The label column is only as wide as the longest label, so without a gutter
 * that longest row would render its value flush against the label text.
 */
// valueAlign が left のときの、ラベル列と値の列の間隔。
// ラベル列は一番長いラベルの幅しかないため、余白がないとその行はラベルと値が接してしまう。
const LEFT_ALIGN_VALUE_GUTTER = 2;

/**
 * In left-aligned mode the label column may take at most this fraction of the
 * row, so the value column always keeps usable space on narrow terminals.
 */
// 左揃え時はラベル列を行幅のこの割合までに抑え、狭い端末でも値を表示する幅を残す。
const LEFT_ALIGN_LABEL_WIDTH_RATIO = 0.5;

/** Floor for the left-aligned label column on very narrow terminals. */
// 非常に狭い端末で左揃えにする場合の、ラベル列の最小幅。
const MIN_LEFT_ALIGN_LABEL_WIDTH = 12;

/**
 * A settings list panel component that handles rendering, layout, and keyboard
 * navigation for a scrollable, searchable settings list with inline editing.
 *
 * This is a pure content panel — it must be placed inside a BaseTabDialog
 * (which provides the tab bar, title, separator, footer hints, and escape
 * handling). It never wraps a BaseTabDialog itself.
 */
// スクロール、検索、その場での編集ができる設定一覧の描画、配置、キーボード移動を担うパネル。
// 本文専用であり、タブバー、タイトル、区切り、フッターの操作案内、Esc の処理を提供する BaseTabDialog の内側に置く。
// パネル自身がダイアログを包むことはない。
export function SettingsListPanel({
  searchEnabled = true,
  searchPlaceholder = 'Search to filter',
  emptyMessage = 'No matches found.',
  searchBuffer: externalSearchBuffer,
  filterFn,
  items,
  pinnedItemKey,
  selectionColor,
  selectionGradient,
  maxItemsToShow,
  labelWidth,
  maxLabelWidth,
  itemHeight: itemHeightProp,
  onItemToggle,
  onEditCommit,
  onItemClear,
  onClose,
  readOnly = false,
  onKeyPress,
  navigationHint,
  searchResetKey,
  availableHeight,
  minItemSlots,
  footer,
  reservedFooterHeight,
  searchFocused = true,
  searchTrigger = 'always',
  onSearchStateChange,
  onActiveKeyChange,
  initialActiveKey,
  highlightQuery,
  heightCapRatio,
  valueAlign = 'right',
}: SettingsListPanelProps): React.JSX.Element {
  const focusedColor = selectionColor ?? theme.ui.focus;
  const { stdout } = useStdout();
  const terminalHeight = stdout?.rows ?? 40;
  const terminalWidth = stdout?.columns ?? 80;

  // ── Internal search state (used when parent does not supply searchBuffer) ──
  // 親が searchBuffer を渡さない場合の内部検索状態。
  const [internalQuery, setInternalQuery] = useState('');
  const internalSearchBuffer = useSearchBuffer({
    initialText: '',
    onChange: setInternalQuery,
  });

  // Decide which buffer to render and whether SLP owns the filtering
  // どのバッファを表示するか、パネル自身で絞り込むかを決める。
  const isInternalSearch = searchEnabled && !externalSearchBuffer;
  const searchBuffer =
    externalSearchBuffer ?? (searchEnabled ? internalSearchBuffer : undefined);

  // ── Slash-mode search activation ──────────────────────────────────────────
  // Only meaningful when SLP owns the search. The ref mirrors the state so key
  // handlers decide synchronously: `/` and the next key can arrive in one stdin
  // chunk, before React commits, and a render-closure read would still say
  // "inactive" and fire the caller's letter shortcut mid-query.
  // パネル自身で検索する場合の、スラッシュによる検索開始。
  // キー処理時に同期的に判定できるよう、状態を ref にも写す。
  // スラッシュと次の文字が React のコミット前に同じ stdin チャンクで届くと、描画時の値のままでは検索がまだ無効と見なされ、入力中に親の英字ショートカットが発動してしまう。
  const slashSearch = isInternalSearch && searchTrigger === 'slash';
  const [searchActive, setSearchActive] = useState(false);
  const searchActiveRef = useRef(false);
  const hasQueryRef = useRef(false);
  const onSearchStateChangeRef = useRef(onSearchStateChange);
  onSearchStateChangeRef.current = onSearchStateChange;
  const onActiveKeyChangeRef = useRef(onActiveKeyChange);
  onActiveKeyChangeRef.current = onActiveKeyChange;

  const notifySearchState = useCallback(() => {
    onSearchStateChangeRef.current?.({
      active: searchActiveRef.current,
      hasQuery: hasQueryRef.current,
    });
  }, []);

  const setSearchActiveSynced = useCallback(
    (active: boolean) => {
      if (searchActiveRef.current === active) return;
      searchActiveRef.current = active;
      setSearchActive(active);
      notifySearchState();
    },
    [notifySearchState],
  );

  /**
   * Hands focus from the search box back to the list, keeping the query (and
   * therefore the filter) intact. Returns whether it did anything, so callers
   * can use it as a "was this key spent leaving search?" test.
   */
  // 検索語と絞り込みを維持しながら、検索欄から一覧にフォーカスを戻す。
  // 実際に移動したかを返すので、呼び出し側はこの打鍵が検索欄を離れるために使われたかを判定できる。
  const blurSearch = useCallback((): boolean => {
    if (!searchActiveRef.current) return false;
    setSearchActiveSynced(false);
    return true;
  }, [setSearchActiveSynced]);

  // Leaving search must also reach a parent that renders its own footer, even
  // when the panel goes away without an Escape (tab switch unmounts it).
  // タブ切り替えによるアンマウントなど、Esc なしでパネルが消えた場合も、検索を抜けたことを独自のフッターを描く親に通知する。
  useEffect(
    () => () => {
      if (searchActiveRef.current || hasQueryRef.current) {
        searchActiveRef.current = false;
        hasQueryRef.current = false;
        onSearchStateChangeRef.current?.({ active: false, hasQuery: false });
      }
    },
    [],
  );

  // The search input owns printable keys only while it is actually focused.
  // 印字可能なキーを検索欄が受け持つのは、実際にフォーカスがある間だけ。
  const effectiveSearchFocused =
    searchEnabled &&
    searchFocused &&
    (searchTrigger === 'always' || !isInternalSearch || searchActive);

  // Auto-derive highlight query from search text when not explicitly provided.
  // Internal search → internalQuery; external search → externalSearchBuffer.text.
  //
  // The filter is deliberately independent of focus: in slash mode, leaving the
  // search box keeps the list filtered (and the highlight rendered against it).
  // Only Escape and a source change clear the query.
  // 強調用の検索語が明示されていなければ、内部検索では internalQuery、外部検索では externalSearchBuffer.text を使う。
  // 絞り込みはフォーカスとは独立しているので、スラッシュモードで検索欄から離れても一覧の絞り込みと強調は保つ。
  // 検索語を消すのは Esc または検索元の変更時だけ。
  const effectiveHighlightQuery =
    highlightQuery !== undefined
      ? highlightQuery
      : isInternalSearch
        ? internalQuery
        : (externalSearchBuffer?.text ?? '');

  // Track "is a filter applied" as a flag rather than pushing the text up, so
  // the parent re-renders at most twice per search session instead of per key.
  // 絞り込みが適用されているかだけをフラグで渡し、親に検索文字列を送らない。
  // これにより、親の再描画は打鍵ごとでなく、一連の検索中に最大2回で済む。
  useEffect(() => {
    const hasQuery = internalQuery.length > 0;
    if (hasQueryRef.current === hasQuery) return;
    hasQueryRef.current = hasQuery;
    notifySearchState();
  }, [internalQuery, notifySearchState]);

  // ── Auto-clear internal search when items source changes (e.g. tab switch) ──
  // We fingerprint items by their keys; when the set of keys changes, it
  // indicates a new data source (tab), so we clear the internal search text.
  // Use useLayoutEffect so the clear runs synchronously after the items prop
  // change and before the next render is committed to the terminal — this
  // avoids a single-frame flash where new items would be filtered by the
  // stale query (potentially showing an empty list for one frame).
  // タブを切り替えるなどして項目の取得元が変わったときは、内部検索を消去する。
  // 項目のキーの集合で取得元を識別し、その集合が変われば新しい取得元と判定する。
  // items の props が変わった後、次の描画が端末に出る前に useLayoutEffect で同期的に消去し、古い検索語で新しい一覧が一瞬絞り込まれたり空になったりするのを防ぐ。
  const itemKeysFingerprint = useMemo(
    () => items.map((i) => i.key).join('\0'),
    [items],
  );
  const searchSourceFingerprint = searchResetKey ?? itemKeysFingerprint;
  const prevSearchSourceFingerprintRef = useRef(searchSourceFingerprint);
  const internalSetText = internalSearchBuffer.setText;
  useLayoutEffect(() => {
    if (searchSourceFingerprint !== prevSearchSourceFingerprintRef.current) {
      prevSearchSourceFingerprintRef.current = searchSourceFingerprint;
      if (isInternalSearch && internalQuery) {
        internalSetText('');
        setInternalQuery('');
      }
      // Deliberately outside the query guard: `/` with nothing typed still
      // leaves search mode armed, and a tab switch must not carry it over.
      // スラッシュの後に何も入力していなくても検索モードは有効なので、検索語がある場合の条件の外で処理する。
      // タブを替えたときにそのモードを持ち越さない。
      setSearchActiveSynced(false);
    }
  }, [
    searchSourceFingerprint,
    isInternalSearch,
    internalQuery,
    internalSetText,
    setSearchActiveSynced,
  ]);

  // Default filter: case-insensitive includes on label, displayValue, or description.
  // Note: we intentionally do NOT search item.key — keys are internal identifiers
  // that users don't see in the UI; searching them would produce confusing
  // "why did this appear?" results.
  // 既定の絞り込みはラベル、displayValue、説明を大文字と小文字を区別せず部分一致で探す。
  // item.key は画面に出ない内部識別子なので、なぜ一致したのか分からない項目を結果に出さないよう検索から外す。
  const defaultFilter = useMemo(
    () =>
      (item: SettingsDialogItem, query: string): boolean => {
        const q = query.toLowerCase();
        return (
          item.label.toLowerCase().includes(q) ||
          item.displayValue.toLowerCase().includes(q) ||
          (item.description?.toLowerCase().includes(q) ?? false)
        );
      },
    [],
  );

  // Apply internal filtering when SLP owns the search, with label-priority
  // sorting: items matching on label/displayValue appear before items that
  // only match on description, so the most relevant result is always first.
  // パネル自身が検索するときは内部で絞り込み、ラベルまたは displayValue に一致した項目を、説明だけに一致した項目より先に並べる。
  // 関連度の高い結果が先頭に来るようにする。
  const filteredItems = useMemo(() => {
    if (!isInternalSearch || !internalQuery) return items;
    const fn = filterFn ?? defaultFilter;
    const matched = items.filter(
      (item) => item.key === pinnedItemKey || fn(item, internalQuery),
    );

    // When using the default filter, sort by match quality:
    // label/displayValue matches first, description-only matches after.
    // 既定の条件では、ラベルや displayValue に一致した項目を先に、説明だけに一致した項目を後に並べる。
    if (!filterFn && !pinnedItemKey) {
      const q = internalQuery.toLowerCase();
      const labelMatches: SettingsDialogItem[] = [];
      const descriptionOnlyMatches: SettingsDialogItem[] = [];
      for (const item of matched) {
        if (
          item.label.toLowerCase().includes(q) ||
          item.displayValue.toLowerCase().includes(q)
        ) {
          labelMatches.push(item);
        } else {
          descriptionOnlyMatches.push(item);
        }
      }
      return [...labelMatches, ...descriptionOnlyMatches];
    }

    return matched;
  }, [
    isInternalSearch,
    internalQuery,
    items,
    filterFn,
    defaultFilter,
    pinnedItemKey,
  ]);

  const hasGroups = filteredItems.some((item) => item.groupLabel);
  const compactGroups =
    (hasGroups || Boolean(pinnedItemKey)) && terminalHeight <= 30;
  const groupRowHeight = compactGroups ? 1 : 2;
  const pinnedItem = items.find((item) => item.key === pinnedItemKey);

  // Replicate InputPrompt's background-color / line-fallback logic
  // Calculate effective max items based on terminal height
  // layoutMaxItems: stable upper bound for container height (ignores items.length)
  // effectiveMaxItemsToShow: actual window size for navigation (clamped to items.length)
  // InputPrompt と同じ、背景色または代替の線を使う表示処理を再現する。
  // 端末の高さから表示可能数を決め、layoutMaxItems は items.length に左右されないコンテナーの高さの上限、effectiveMaxItemsToShow は実際の項目数を超えない移動用の表示枠とする。
  const { effectiveMaxItemsToShow, layoutMaxItems } = useMemo(() => {
    const ITEM_HEIGHT = itemHeightProp ?? 2;

    // Height cap: never exceed this fraction of the terminal height.
    // Callers can raise this (e.g. `/settings`) via `heightCapRatio`.
    // パネルの高さは、端末の高さのこの割合を超えない。
    // /settings などの呼び出し側は heightCapRatio で上限を引き上げられる。
    const capRatio = heightCapRatio ?? HALF_SCREEN_CAP_RATIO;
    const cappedByRatio = Math.floor(terminalHeight * capRatio);
    const cappedAvailableHeight = availableHeight
      ? Math.min(availableHeight, cappedByRatio)
      : cappedByRatio;

    // Layout constants (compact, no border, no title):
    // Search: 3 lines (border-box) + 0 margin, or 0 if disabled
    // 枠とタイトルのないコンパクトなレイアウトの定数。
    // 検索欄は枠を含めて3行で、外側の余白は 0。
    // 無効なら 0 行。
    const SEARCH_SECTION_HEIGHT = searchEnabled ? 3 : 0;
    // Scroll arrows: now inline with first/last item, no extra lines
    // スクロール矢印は最初と最後の項目と同じ行に置くので、追加の行を使わない。
    const SCROLL_ARROWS_HEIGHT = 0;
    // Footer hint line
    // フッターの操作案内に使う行。
    const HELP_TEXT_HEIGHT = 1;
    const FOOTER_CONTENT_HEIGHT = reservedFooterHeight ?? footer?.height ?? 0;

    const fixedHeight =
      SEARCH_SECTION_HEIGHT +
      SCROLL_ARROWS_HEIGHT +
      HELP_TEXT_HEIGHT +
      FOOTER_CONTENT_HEIGHT +
      (pinnedItem ? (compactGroups ? 1 : 3) : 0);

    const availableForItems = cappedAvailableHeight - fixedHeight;
    const maxItems = Math.max(
      1,
      Math.floor(
        availableForItems / (ITEM_HEIGHT + (hasGroups ? groupRowHeight : 0)),
      ),
    );

    // Upper bound from terminal constraints
    // 端末の制約で決まる上限。
    const terminalMax = Math.min(maxItems, maxItemsToShow);

    // Stable layout height across tab switches:
    // - If minItemSlots is provided, use the cross-tab max item count
    //   (capped by terminal constraints) so the container never resizes.
    //   Never let a stale/undercounted minimum collapse visible item rows.
    // - Otherwise, fall back to the current tab's item count.
    // タブを切り替えても高さを安定させる。
    // minItemSlots があれば、端末の制約内で全タブの最大項目数を確保し、コンテナーのサイズを保つ。
    // 古かったり少なく見積もられたりした最小値で、表示できる行を減らさない。
    // 指定がなければ現在のタブの項目数に従う。
    const currentSlots = Math.min(filteredItems.length, terminalMax);
    const stableSlots =
      minItemSlots === undefined
        ? currentSlots
        : Math.min(Math.max(minItemSlots, currentSlots), terminalMax);

    return {
      // Navigation window: clamped to actual item count
      // 移動用の表示枠は実際の項目数までに収める。
      effectiveMaxItemsToShow: Math.min(terminalMax, filteredItems.length),
      // Container height: stable across tab switches. Always keep at least one
      // row so the "No matches found." message isn't clipped on an empty list.
      // コンテナーの高さはタブを替えても保つ。
      // 空の一覧で一致なしのメッセージが切れないよう、常に1行以上を確保する。
      layoutMaxItems: Math.max(1, stableSlots),
    };
  }, [
    hasGroups,
    groupRowHeight,
    compactGroups,
    pinnedItem,
    availableHeight,
    terminalHeight,
    maxItemsToShow,
    filteredItems.length,
    minItemSlots,
    searchEnabled,
    footer,
    reservedFooterHeight,
    itemHeightProp,
    heightCapRatio,
  ]);

  // Internal state
  // パネル内部の状態。
  const {
    activeItemKey,
    activeIndex,
    windowStart,
    moveUp,
    moveDown,
    resetToKey,
  } = useSettingsNavigation({
    items: filteredItems,
    maxItemsToShow: effectiveMaxItemsToShow,
    initialActiveKey,
  });

  // Reset active selection to the first item whenever search text changes.
  // This ensures the arrow always points to the highest-priority match
  // (e.g. label matches appear before description-only matches).
  // 検索語が変わったら、選択を最初の項目に戻す。
  // 説明だけの一致よりラベルの一致を優先するなど、最優先の候補を常に矢印が指すようにする。
  const searchText = isInternalSearch
    ? internalQuery
    : (searchBuffer?.text ?? '');
  const firstFilteredKey =
    (searchText.length > 0
      ? filteredItems.find((item) => item.key !== pinnedItemKey)?.key
      : undefined) ??
    filteredItems[0]?.key ??
    null;
  const prevSearchStateRef = useRef({ searchText, firstFilteredKey });
  useEffect(() => {
    const previous = prevSearchStateRef.current;
    const searchChanged = searchText !== previous.searchText;
    const asyncResultsChanged =
      searchText.length > 0 && firstFilteredKey !== previous.firstFilteredKey;
    prevSearchStateRef.current = { searchText, firstFilteredKey };

    // Slash mode anchors instead: typing filters the list but must not drag
    // the arrow to the top on every keystroke. The row stays put as long as it
    // still matches, and `activeIndex` falls back to the first row while it
    // doesn't — see useSettingsNavigation.
    // スラッシュモードでは基準にした行を保つ。
    // 入力に応じて一覧を絞るが、打鍵のたびに矢印を先頭に戻さない。
    // その行が一致する間は位置を保持し、一致しない間は activeIndex が先頭行を使う。
    // useSettingsNavigation を参照。
    if (slashSearch) {
      // Pinned Add is an action, never the preferred result of a model search.
      // 先頭に固定した追加項目は操作であり、モデル検索の優先候補にはしない。
      if (
        pinnedItemKey &&
        searchText &&
        firstFilteredKey !== activeItemKey &&
        !filteredItems.some(
          (item) => item.key === activeItemKey && item.key !== pinnedItemKey,
        ) &&
        firstFilteredKey
      ) {
        resetToKey(firstFilteredKey);
      }
      return;
    }

    if ((searchChanged || asyncResultsChanged) && firstFilteredKey) {
      resetToKey(firstFilteredKey);
    }
  }, [
    searchText,
    firstFilteredKey,
    resetToKey,
    slashSearch,
    activeItemKey,
    filteredItems,
    pinnedItemKey,
  ]);

  const { editState, editDispatch, startEditing, commitEdit, cursorVisible } =
    useInlineEditBuffer({
      onCommit: (key, value) => {
        const itemToCommit = filteredItems.find((i) => i.key === key);
        if (itemToCommit) {
          return onEditCommit(key, value, itemToCommit);
        }
        return true;
      },
    });

  const {
    editingKey,
    buffer: editBuffer,
    cursorPos: editCursorPos,
  } = editState;

  // Calculate visible items based on scroll offset
  // スクロール位置から表示対象の項目を求める。
  const visibleItems = filteredItems.slice(
    windowStart,
    windowStart +
      effectiveMaxItemsToShow +
      (windowStart === 0 && pinnedItem ? 1 : 0),
  );

  const visibleModelItems = visibleItems.filter(
    (item) => item.key !== pinnedItemKey,
  );
  const visibleGroupHeight =
    new Set(visibleModelItems.map((item) => item.groupLabel).filter(Boolean))
      .size * groupRowHeight;

  // Show scroll indicators if there are more items than can be displayed
  // 一度に表示できる数より項目が多い場合は、スクロール可能な方向を示す。
  const canScrollUp =
    filteredItems.length > effectiveMaxItemsToShow &&
    windowStart > (pinnedItem ? 1 : 0);
  const canScrollDown =
    filteredItems.length > effectiveMaxItemsToShow &&
    windowStart + visibleItems.length < filteredItems.length;

  // Get current item
  // 現在の項目を取得する。
  const currentItem = filteredItems[activeIndex];

  // Report focus outward by key. Keyed on the string, not the item, so a caller
  // that rebuilds `items` every render doesn't get a fresh identity each frame
  // (and an endless setState loop with it).
  // フォーカス中の行を、そのキーで外部に通知する。
  // items を描画ごとに作り直す呼び出し側で項目自体を使うと、毎フレーム参照が変わり setState が繰り返されるため、文字列を使う。
  const reportedActiveItemKey = currentItem?.key;
  // Layout effects, not passive ones: a parent that renders the focused row's
  // keys in its own footer has to have the key before Ink flushes, or the hint
  // (and any line wrap it causes) pops in one frame late on open.
  // 通常のエフェクトではなくレイアウトエフェクトを使う。
  // 親が自分のフッターに選択行のキー操作を表示する場合、Ink の出力前に行のキーを取得する必要がある。
  // そうしないと、開いたときに案内と、それによる行の折り返しが1フレーム遅れて現れる。
  useLayoutEffect(() => {
    onActiveKeyChangeRef.current?.(reportedActiveItemKey);
  }, [reportedActiveItemKey]);
  useLayoutEffect(
    () => () => {
      onActiveKeyChangeRef.current?.(undefined);
    },
    [],
  );
  const footerContent = footer
    ? typeof footer.content === 'function'
      ? footer.content(currentItem)
      : footer.content
    : undefined;

  // Max label name width for alignment (like ModelSelector's nameWidth)
  // 位置合わせに使うラベル名の最大幅。
  // ModelSelector の nameWidth と同様。
  const nameWidth = useMemo(() => {
    if (labelWidth !== undefined) {
      return labelWidth;
    }
    const computed = Math.max(
      12,
      ...filteredItems.map((i) => getCachedStringWidth(i.label)),
    );
    const capped = maxLabelWidth ? Math.min(computed, maxLabelWidth) : computed;
    if (valueAlign !== 'left') {
      return capped;
    }
    // Left-aligned rows reserve the label column up front, so on narrow
    // terminals an unbounded label column squeezes the value out. Keep the
    // label to at most a fraction of the row.
    // 左揃えでは先にラベル列を確保するため、狭い端末でその幅を制限しないと値が表示できない。
    // ラベル列は行幅の一定割合までとする。
    const terminalCap = Math.max(
      MIN_LEFT_ALIGN_LABEL_WIDTH,
      Math.floor(terminalWidth * LEFT_ALIGN_LABEL_WIDTH_RATIO),
    );
    return Math.min(capped, terminalCap);
  }, [filteredItems, labelWidth, maxLabelWidth, valueAlign, terminalWidth]);

  const valueColumnWidth = useMemo(() => {
    const widths = filteredItems.map((item) => {
      const prefix = item.displayValuePrefix
        ? `${item.displayValuePrefix.text} `
        : '';
      const strike = item.displayValueStrike
        ? `${item.displayValueStrike} `
        : '';
      const scope = item.scopeMessage ? ` ${item.scopeMessage}` : '';
      return getCachedStringWidth(
        `${prefix}${strike}${item.displayValue}${scope}`,
      );
    });
    return Math.max(0, ...widths);
  }, [filteredItems]);

  // --- Edit mode action handlers ---
  // 編集モードのアクションハンドラー。
  const editActionHandlers = useMemo((): Record<string, ActionHandler> => {
    if (!editingKey) return {};

    return {
      // Cursor movement (left/right rebound from dialog:navigate:left/right)
      // カーソルを左右に移動する。
      // dialog:navigate:left と dialog:navigate:right の割り当てを読み替える。
      'dialog:navigate:left': () => {
        editDispatch({ type: 'MOVE_LEFT' });
        return true;
      },
      'dialog:navigate:right': () => {
        editDispatch({ type: 'MOVE_RIGHT' });
        return true;
      },
      'cursor:home': () => {
        editDispatch({ type: 'HOME' });
        return true;
      },
      'cursor:end': () => {
        editDispatch({ type: 'END' });
        return true;
      },
      // Delete
      // 削除操作。
      'edit:deleteLeft': () => {
        editDispatch({ type: 'DELETE_LEFT' });
        return true;
      },
      'edit:deleteRight': () => {
        editDispatch({ type: 'DELETE_RIGHT' });
        return true;
      },
      // Kill / word delete (ctrl+k / ctrl+u / ctrl+w)
      // Ctrl+K、Ctrl+U、Ctrl+W による行の一部や単語の削除。
      'edit:deleteRightAll': () => {
        editDispatch({ type: 'KILL_RIGHT' });
        return true;
      },
      'edit:deleteLeftAll': () => {
        editDispatch({ type: 'KILL_LEFT' });
        return true;
      },
      'edit:deleteWordLeft': () => {
        editDispatch({ type: 'DELETE_WORD_LEFT' });
        return true;
      },
      // Commit edit (Escape or Enter)
      // Esc または Enter で編集を確定する。
      'dialog:escape': () => {
        commitEdit();
        return true;
      },
      'dialog:confirm': () => {
        commitEdit();
        return true;
      },
      // Arrow up/down: commit and navigate
      // 上下の矢印で編集を確定して移動する。
      'dialog:navigate:up': () => {
        if (!commitEdit()) return true;
        moveUp();
        return true;
      },
      'dialog:navigate:down': () => {
        if (!commitEdit()) return true;
        moveDown();
        return true;
      },
      // Tab switches: commit and let tab switch happen (return false to cascade)
      // タブ切り替え時は編集を確定し、false を返して切り替え操作を後続へ渡す。
      'dialog:tab:next': () => {
        if (!commitEdit()) return true;
        return false;
      },
      'dialog:tab:previous': () => {
        if (!commitEdit()) return true;
        return false;
      },
      // Ctrl+L: no-op in edit mode (don't clear while editing)
      // 編集中に値を消さないよう、編集モードの Ctrl+L は何もしない。
      'dialog:clearItem': () => true,
    };
  }, [editingKey, editDispatch, commitEdit, moveUp, moveDown]);

  // --- Navigation mode action handlers ---
  // 移動モードのアクションハンドラー。
  const navActionHandlers = useMemo((): Record<string, ActionHandler> => {
    if (editingKey) return {};

    return {
      'dialog:navigate:up': () => {
        // Arrows hand focus back to the list rather than moving within it —
        // the highlight is already somewhere, so the *next* press moves it.
        // 矢印の最初の押下で検索欄から一覧にフォーカスを戻す。
        // 行はすでに強調されているので、一覧内の移動は次に押したときに行う。
        if (blurSearch()) return true;
        moveUp();
        return true;
      },
      'dialog:navigate:down': () => {
        if (blurSearch()) return true;
        moveDown();
        return true;
      },
      'dialog:confirm': (key) => {
        // Before the `currentItem` guard on purpose: with a filter matching
        // nothing there is no current item, and Enter still has to be a way
        // out of the search box.
        // 絞り込み結果が空だと currentItem がないが、それでも Enter で検索欄を抜けられるよう、この処理は currentItem の判定より前に置く。
        if (blurSearch()) return true;
        if (!currentItem) return false;
        // Enter 优先让父组件处理（如 drill-down 进详情页）
        if (onKeyPress?.(key, currentItem)) {
          return true;
        }
        // 父组件不处理，才做 toggle / edit
        if (TOGGLE_TYPES.has(currentItem.type)) {
          onItemToggle(currentItem.key, currentItem);
        } else if (!readOnly) {
          const rawVal = currentItem.rawValue;
          const initialValue =
            currentItem.editValue ??
            (rawVal !== undefined ? String(rawVal) : '');
          startEditing(currentItem.key, initialValue);
        } else {
          return false;
        }
        return true;
      },
      'dialog:clearItem': () => {
        if (readOnly || !currentItem) return false;
        onItemClear(currentItem.key, currentItem);
        return true;
      },
      // Slash mode: `/` opens the filter. Registered unconditionally — the
      // handler decides — because useRegisterActionHandlers re-registers (and
      // re-appends) the whole set whenever the action-name set changes, which
      // would push this panel's escape handler behind BaseTabDialog's closer.
      // スラッシュモードではスラッシュで絞り込みを開く。
      // 登録は常に行い、実際の処理の要否はハンドラー内で決める。
      // useRegisterActionHandlers はアクション名の集合が変わるたびに全ハンドラーを末尾に登録し直すので、条件付き登録ではパネルの Esc 処理が BaseTabDialog の閉じる処理より後になってしまう。
      'dialog:search': () => {
        if (!slashSearch || searchActiveRef.current) return false;
        setSearchActiveSynced(true);
        return true;
      },
      'dialog:escape': () => {
        onClose();
        return true;
      },
    };
  }, [
    editingKey,
    readOnly,
    currentItem,
    moveUp,
    moveDown,
    startEditing,
    onItemToggle,
    onItemClear,
    onClose,
    onKeyPress,
    slashSearch,
    setSearchActiveSynced,
    blurSearch,
  ]);

  // Merge edit + nav handlers (only one set is non-empty at a time)
  // 編集と移動のハンドラーを統合する。
  // 同時に中身があるのは片方だけ。
  const actionHandlers = useMemo(
    () => ({ ...navActionHandlers, ...editActionHandlers }),
    [navActionHandlers, editActionHandlers],
  );

  // Register all action handlers on the Dialog context
  // すべてのアクションハンドラーを Dialog コンテキストに登録する。
  useRegisterActionHandlers('Dialog', actionHandlers, true);

  // Cancelling the filter has to beat every enclosing Escape handler, and
  // registration order alone can't guarantee that: ModelSelector registers its
  // own closer while it is still on the loading view (before this panel
  // exists), and a tab switch remounts this panel behind BaseTabDialog's
  // closer. A prepended, single-action registration sits at the head of the
  // stack in both cases. Its action set never changes, so it is never
  // re-appended.
  // 絞り込みの取り消しは、外側のどの Esc ハンドラーより先に処理する必要がある。
  // ModelSelector はパネルを作る前の読み込み画面ですでに閉じる操作を登録し、タブ切り替え後の再マウントではパネルが BaseTabDialog の閉じる操作より後に登録されるため、通常の登録順だけでは保証できない。
  // 単一のアクションを先頭に登録すれば、どちらの場合もスタックの先頭に来る。
  // アクションの集合が変わらないので末尾への再登録もない。
  /**
   * The arrows leave the search box, claimed before the buffer sees them.
   * Necessary because the focused input runs ahead of context routing, and the
   * buffer would otherwise spend them moving the cursor across the wrapped
   * visual rows of a long query instead of handing focus back.
   */
  // 検索欄を抜ける矢印キーは、バッファが受け取る前に処理する。
  // フォーカス中の入力欄はコンテキストへの振り分けより先に動くため、そのままでは長い検索語の折り返し行の間でカーソルが移動し、一覧へフォーカスが戻らない。
  const handleSearchKeyBeforeInput = useCallback(
    (key: Key): boolean => {
      if (!searchActiveRef.current) return false;
      if (key.name === 'up' || key.name === 'down') {
        return blurSearch();
      }
      return false;
    },
    [blurSearch],
  );

  const searchEscapeHandlers = useMemo(
    (): Record<string, ActionHandler> => ({
      'dialog:escape': () => {
        if (!searchActiveRef.current) return false;
        if (internalSearchBuffer.text.length > 0) {
          internalSetText('');
          setInternalQuery('');
        }
        setSearchActiveSynced(false);
        return true;
      },
    }),
    [internalSearchBuffer, internalSetText, setSearchActiveSynced],
  );
  useRegisterActionHandlers('Dialog', searchEscapeHandlers, slashSearch, {
    prepend: true,
  });

  // Fallback handler: printable character insertion (edit mode) + parent custom keys
  // フォールバックは編集時の印字可能な文字の挿入と、親固有のキーを処理する。
  const fallbackHandler = useCallback(
    (key: Key): boolean | void => {
      if (editingKey) {
        // Printable character insertion in edit mode
        // 編集モードで印字可能な文字を挿入する。
        if (key.insertable && key.sequence && !key.ctrl && !key.cmd) {
          const item = filteredItems.find((i) => i.key === editingKey);
          const type = item?.type ?? 'string';
          editDispatch({
            type: 'INSERT_CHAR',
            char: key.sequence,
            isNumberType: type === 'number',
          });
          return true;
        }
        return false;
      }

      // With the filter open, it owns every printable key — nothing below may
      // reinterpret one as a shortcut. This has to come first: dispatch order
      // between this fallback and TextInput's own subscriber is not fixed
      // (it differs between the app and the test harness), so the guard, not
      // the ordering, is what keeps typing from triggering shortcuts.
      //
      // Scoped to slash mode on purpose. In 'always' mode the search box is
      // permanently focused, so this guard would disable the shortcuts below
      // outright — a behavior change no caller asked for.
      // 絞り込みを開いている間、印字可能なキーはすべて検索欄が受け持ち、ショートカットに読み替えない。
      // アプリとテスト環境でこのフォールバックと TextInput の購読者に届く順が異なるため、最初に状態を確認して誤作動を防ぐ。
      // この判定はスラッシュモードに限定する。
      // always モードでは検索欄が常時フォーカスを持ち、同じ判定を入れると後続のショートカットが常に無効になるため。
      if (slashSearch && searchActiveRef.current && key.insertable) {
        return false;
      }

      // Left/Right belong to the filter's caret while it is up. TextInput
      // declines them on an empty buffer or at a boundary, so without this they
      // would fall through to whatever the parent (or the dialog's tab
      // navigation) does with arrows — silently switching tabs mid-search.
      // Consume them here instead. The ref, not the render closure, is what
      // makes this correct when `/` and an arrow arrive in one stdin chunk.
      // 絞り込みを開いている間の左右キーは、検索欄のキャレット移動に使う。
      // バッファが空または端にあると TextInput は処理を見送るため、ここで消費しないと親やタブ移動にまで届き、検索途中でタブが切り替わってしまう。
      // スラッシュと矢印が同じ stdin チャンクで届いた場合にも正しく判定するため、描画時に取り込んだ値ではなく ref を読む。
      if (
        slashSearch &&
        searchActiveRef.current &&
        (key.name === 'left' || key.name === 'right')
      ) {
        return true;
      }

      // Navigation mode: number keys for quick edit on number fields
      // 移動モードでは、数字キーで数値項目をすぐ編集できる。
      if (
        !readOnly &&
        currentItem?.type === 'number' &&
        /^[0-9]$/.test(key.sequence)
      ) {
        startEditing(currentItem.key, key.sequence);
        return true;
      }

      // 'c' key toggles boolean/enum items. Slash mode leaves bare letters to
      // the caller (see `searchTrigger`), so this panel must not claim one.
      // c キーで真偽値や列挙型の項目を切り替える。
      // スラッシュモードでは単独の英字を呼び出し側に任せるため、パネルで受け取らない。
      // searchTrigger を参照。
      if (
        !slashSearch &&
        key.sequence === 'c' &&
        key.name !== 'paste' &&
        !key.ctrl &&
        !key.alt &&
        !key.cmd &&
        currentItem &&
        TOGGLE_TYPES.has(currentItem.type)
      ) {
        onItemToggle(currentItem.key, currentItem);
        return true;
      }

      // Parent custom key handler
      // 親固有のキーハンドラー。
      if (onKeyPress?.(key, currentItem)) {
        return true;
      }

      return false;
    },
    [
      editingKey,
      filteredItems,
      readOnly,
      currentItem,
      editDispatch,
      startEditing,
      onItemToggle,
      onKeyPress,
      slashSearch,
    ],
  );

  useRegisterFallbackHandler('Dialog', fallbackHandler, true);

  // Navigation hints that this panel owns.
  // The Enter action's label varies by context (e.g. "Enter select", "Enter
  // details") so parents declare that via extraHints on the container BTD.
  // パネルが受け持つ移動の操作案内。
  // Enter の説明は選択や詳細表示など場面で変わるため、親がコンテナーの BaseTabDialog の extraHints で指定する。
  const navigationHints = useMemo(
    () =>
      !editingKey
        ? [
            {
              label: navigationHint ?? SHORTCUT_HINTS.NAVIGATE,
              order: 20,
            },
          ]
        : [],
    [editingKey, navigationHint],
  );

  // Always bubble hints up to the parent's HintRegistryProvider so
  // they appear in the parent BTD footer.
  // 親の BaseTabDialog のフッターに表示されるよう、案内は必ず親の HintRegistryProvider に伝える。
  useRegisterHints('SettingsListPanel', navigationHints);

  return (
    <Box flexDirection="column">
      {pinnedItem && (
        <Box
          paddingLeft={1}
          paddingY={compactGroups ? 0 : 1}
          justifyContent="flex-start"
        >
          <SelectionGradient colors={selectionGradient}>
            <Text
              color={
                filteredItems[activeIndex]?.key === pinnedItem.key ||
                selectionGradient
                  ? focusedColor
                  : theme.status.success
              }
              bold
            >
              {filteredItems[activeIndex]?.key === pinnedItem.key
                ? `${figures.pointer} `
                : ''}
              {pinnedItem.label}
            </Text>
          </SelectionGradient>
        </Box>
      )}
      {/* Search input (if enabled) -- matches InputPrompt styling（有効な場合に表示する検索欄。InputPrompt のスタイルに合わせる。） */}
      {searchEnabled && searchBuffer && (
        <InputField
          focus={!editingKey && effectiveSearchFocused}
          buffer={searchBuffer}
          placeholder={searchPlaceholder}
          onKeyBeforeInput={
            slashSearch ? handleSearchKeyBeforeInput : undefined
          }
        />
      )}

      {/* Items list -- fixed height to prevent layout jumps when switching tabs（タブの切り替えで配置が跳ねないよう、項目一覧の高さを固定する。） */}
      <Box
        flexDirection="column"
        height={
          (hasGroups ? Math.max(1, visibleModelItems.length) : layoutMaxItems) *
            (itemHeightProp ?? 2) +
          visibleGroupHeight
        }
      >
        {filteredItems.every((item) => item.key === pinnedItemKey) ? (
          <Box paddingLeft={1}>
            <Text color={theme.text.secondary}>{emptyMessage}</Text>
          </Box>
        ) : (
          <Box flexDirection="column">
            {visibleItems.map((item, idx) => {
              if (item.key === pinnedItemKey) return null;
              const showGroup =
                Boolean(item.groupLabel) &&
                (idx === 0 ||
                  visibleItems[idx - 1]?.groupLabel !== item.groupLabel);
              const globalIndex = idx + windowStart;
              const isFocused = activeIndex === globalIndex;
              const isFirstVisible = idx === 0;
              const isLastVisible = idx === visibleItems.length - 1;

              // Compute display value with edit mode cursor
              // 編集モードのカーソルを含めた表示値を求める。
              let displayValue: string;
              if (editingKey === item.key) {
                // Show edit buffer with cursor highlighting
                // 編集バッファを表示し、カーソル位置を強調する。
                if (cursorVisible && editCursorPos < cpLen(editBuffer)) {
                  const beforeCursor = cpSlice(editBuffer, 0, editCursorPos);
                  const atCursor = cpSlice(
                    editBuffer,
                    editCursorPos,
                    editCursorPos + 1,
                  );
                  const afterCursor = cpSlice(editBuffer, editCursorPos + 1);
                  displayValue =
                    beforeCursor + chalk.inverse(atCursor) + afterCursor;
                } else if (editCursorPos >= cpLen(editBuffer)) {
                  displayValue =
                    editBuffer + (cursorVisible ? chalk.inverse(' ') : ' ');
                } else {
                  displayValue = editBuffer;
                }
              } else {
                displayValue = item.displayValue;
              }

              // Determine left indicator: scroll arrows on first/last, or selection arrow
              // 左側の目印を決める。
              // 最初と最後の行にはスクロール矢印、それ以外では選択の矢印を使う。
              let indicator: string;
              let indicatorColor: string;
              if (isFirstVisible && canScrollUp) {
                indicator = '▲';
                indicatorColor = theme.text.secondary;
              } else if (isLastVisible && canScrollDown) {
                indicator = '▼';
                indicatorColor = theme.text.secondary;
              } else if (isFocused) {
                indicator = figures.pointer;
                indicatorColor = focusedColor;
              } else {
                indicator = ' ';
                indicatorColor = theme.text.primary;
              }

              const paddedLabel = padRight(item.label, nameWidth);
              const valuePrefix = item.displayValuePrefix
                ? `${item.displayValuePrefix.text} `
                : '';
              const valueScope = item.scopeMessage
                ? ` ${item.scopeMessage}`
                : '';
              const valueTextForWidth =
                editingKey === item.key ? editBuffer : displayValue;
              // The struck-through original (e.g. "1.60x ") is rendered before
              // the value, so it must count toward the column width and the
              // right-align padding — otherwise the value wraps.
              // 取り消し線を付けた元の値は、値の前に描く。
              // その幅を値の列と右揃え用の余白の計算に含めないと、値が折り返される。
              const valueStrikeForWidth =
                editingKey === item.key || !item.displayValueStrike
                  ? ''
                  : `${item.displayValueStrike} `;
              const valueContentWidth = getCachedStringWidth(
                `${valuePrefix}${valueStrikeForWidth}${valueTextForWidth}${valueScope}`,
              );
              const rowValueColumnWidth = Math.max(
                valueColumnWidth,
                valueContentWidth,
              );
              const isValueLeftAligned = valueAlign === 'left';
              // Right-aligned rows pad the value out to the panel edge.
              // Left-aligned rows sit flush after the padded label column.
              // 右揃えでは値に余白を足してパネルの端までそろえ、左揃えでは幅をそろえたラベル列の直後に置く。
              const valueLeftPadding = isValueLeftAligned
                ? 0
                : Math.max(0, rowValueColumnWidth - valueContentWidth);

              // Number of description rows below the label line
              // ラベルの下に割り当てる説明の行数。
              const descLineCount = (itemHeightProp ?? 2) - 1;
              const inlineSuffix =
                item.suffix ?? (isFocused ? item.focusedSuffix : undefined);
              const inlineSegments =
                (isFocused ? item.focusedSuffixSegments : undefined) ??
                item.suffixSegments;
              // A row with a labelSuffix renders its label unpadded (the badge
              // has to sit flush against the name), which would leave anything
              // after it starting at a different column on every badged row.
              // Pad past the badge so the inline slot lines up down the list.
              // labelSuffix がある行では、バッジが名前に密着するようラベル自体には余白を足さない。
              // そのままだとバッジ付きの行ごとに後続内容の開始位置がずれるため、バッジの後に余白を足し、一覧内でそろえる。
              const labelSuffixPad = item.labelSuffix
                ? Math.max(
                    0,
                    nameWidth -
                      getCachedStringWidth(item.label) -
                      1 -
                      getCachedStringWidth(item.labelSuffix.text),
                  )
                : 0;
              const highlightValueOnFocus = item.highlightValueOnFocus ?? true;

              return (
                <Box key={item.key} flexDirection="column" marginBottom={0}>
                  {showGroup && (
                    <Box paddingLeft={1} marginTop={compactGroups ? 0 : 1}>
                      <Text color={theme.text.secondary}>
                        {item.groupLabel}
                      </Text>
                    </Box>
                  )}
                  {/* Main row: border + indicator + label + value（本体の行を、枠、目印、ラベル、値の順に描く。） */}
                  <Box flexDirection="row" width="100%">
                    <Box flexShrink={0} flexDirection="row">
                      <Text> </Text>
                      <Text color={indicatorColor} bold={isFocused}>
                        {`${indicator} `}
                      </Text>
                    </Box>
                    <Box
                      flexDirection="row"
                      flexGrow={isValueLeftAligned ? 0 : 1}
                      flexShrink={isValueLeftAligned ? 0 : 1}
                      overflow="hidden"
                      {...(isValueLeftAligned ? { width: nameWidth } : {})}
                    >
                      <SelectionGradient
                        colors={
                          effectiveHighlightQuery
                            ? undefined
                            : isFocused
                              ? selectionGradient
                              : item.labelGradient
                        }
                      >
                        <Text
                          color={
                            isFocused
                              ? focusedColor
                              : (item.labelColor ?? theme.text.primary)
                          }
                          bold={isFocused}
                          {...(isValueLeftAligned
                            ? { wrap: 'truncate-end' as const }
                            : {})}
                        >
                          {item.labelSegments && !effectiveHighlightQuery ? (
                            <>
                              {item.labelSegments.map(
                                (segment, segmentIndex) => (
                                  <Text
                                    key={`${item.key}-label-${segmentIndex}`}
                                    color={
                                      segment.color ??
                                      (isFocused
                                        ? focusedColor
                                        : (item.labelColor ??
                                          theme.text.primary))
                                    }
                                    bold={segment.bold}
                                  >
                                    {segment.text}
                                  </Text>
                                ),
                              )}
                            </>
                          ) : item.labelSuffix ? (
                            <>
                              {effectiveHighlightQuery
                                ? highlightText(
                                    item.label,
                                    effectiveHighlightQuery,
                                  )
                                : item.label}
                              <Text color={item.labelSuffix.color}>
                                {` ${item.labelSuffix.text}`}
                              </Text>
                              {labelSuffixPad > 0 && (
                                <Text>{' '.repeat(labelSuffixPad)}</Text>
                              )}
                            </>
                          ) : effectiveHighlightQuery ? (
                            highlightText(paddedLabel, effectiveHighlightQuery)
                          ) : (
                            paddedLabel
                          )}
                        </Text>
                      </SelectionGradient>
                      {inlineSegments && inlineSegments.length > 0 ? (
                        <Text>
                          {'  '}
                          {inlineSegments.map((segment, segmentIndex) => (
                            <Text
                              key={`${item.key}-seg-${segmentIndex}`}
                              color={segment.color ?? theme.text.secondary}
                              bold={segment.bold}
                              dimColor={segment.dimColor}
                            >
                              {segment.text}
                            </Text>
                          ))}
                        </Text>
                      ) : (
                        inlineSuffix && (
                          <Text
                            color={item.suffixColor ?? theme.text.secondary}
                          >
                            {`  ${inlineSuffix}`}
                          </Text>
                        )
                      )}
                    </Box>
                    <Box
                      {...(isValueLeftAligned
                        ? {
                            flexGrow: 1,
                            flexShrink: 1,
                            paddingLeft: LEFT_ALIGN_VALUE_GUTTER,
                          }
                        : { width: rowValueColumnWidth, flexShrink: 0 })}
                      overflow="hidden"
                    >
                      {valueLeftPadding > 0 && (
                        <Text>{' '.repeat(valueLeftPadding)}</Text>
                      )}
                      {item.displayValuePrefix && (
                        <Text
                          color={item.displayValuePrefix.color}
                          bold={isFocused}
                        >
                          {item.displayValuePrefix.text}{' '}
                        </Text>
                      )}
                      {item.displayValueStrike && editingKey !== item.key && (
                        <Text color={theme.text.secondary} strikethrough>
                          {item.displayValueStrike}{' '}
                        </Text>
                      )}
                      <Text
                        color={
                          isFocused && highlightValueOnFocus
                            ? theme.ui.focus
                            : item.isGreyedOut
                              ? theme.text.secondary
                              : theme.text.primary
                        }
                        bold={isFocused && highlightValueOnFocus}
                        {...(isValueLeftAligned && editingKey !== item.key
                          ? { wrap: 'truncate-end' as const }
                          : {})}
                        terminalCursorFocus={
                          editingKey === item.key && cursorVisible
                        }
                        terminalCursorPosition={cpIndexToOffset(
                          editBuffer,
                          editCursorPos,
                        )}
                      >
                        {displayValue}
                      </Text>
                      {item.scopeMessage && (
                        <Text
                          color={theme.text.secondary}
                          {...(isValueLeftAligned
                            ? { wrap: 'truncate-end' as const }
                            : {})}
                        >
                          {' '}
                          {item.scopeMessage}
                        </Text>
                      )}
                    </Box>
                  </Box>
                  {/* Description rows -- natural wrap then truncate（説明行は自然に折り返してから、収まらない部分を切り詰める。） */}
                  {descLineCount > 0 && (
                    <Box
                      height={descLineCount}
                      paddingLeft={3}
                      overflow="hidden"
                      flexDirection="column"
                    >
                      <Text color={theme.text.secondary} dimColor wrap="wrap">
                        {effectiveHighlightQuery
                          ? highlightText(
                              item.description ?? '',
                              effectiveHighlightQuery,
                            )
                          : (item.description ?? '')}
                      </Text>
                      {isFocused && item.focusedWarning && (
                        <Text color={item.focusedWarning.color} wrap="wrap">
                          ⚠ {item.focusedWarning.text}
                        </Text>
                      )}
                    </Box>
                  )}
                </Box>
              );
            })}
          </Box>
        )}
      </Box>

      {/* Footer content (e.g., restart prompt)（再起動の案内など、フッターに表示する内容。） */}
      {footer ? (
        <Box height={reservedFooterHeight ?? footer.height} overflow="hidden">
          {footerContent}
        </Box>
      ) : reservedFooterHeight ? (
        <Box height={reservedFooterHeight} />
      ) : null}
    </Box>
  );
}
