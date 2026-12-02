/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef } from 'react';
import { Box, Text, type DOMElement } from 'ink';
import { theme } from '../semantic-colors.js';
import { RowMouseController } from './shared/RowMouseController.js';
import { CompletionCategoryMouseController } from './CompletionCategoryMouseController.js';
import { PrepareLabel, MAX_WIDTH } from './PrepareLabel.js';
import { Colors } from '../colors.js';
import { t } from '../../i18n/index.js';
import {
  MAX_SUGGESTIONS_TO_SHOW,
  normalizeDescription,
  type Suggestion,
  type SuggestionCategory,
} from '../utils/suggestions.js';

export { MAX_SUGGESTIONS_TO_SHOW } from '../utils/suggestions.js';
export type { Suggestion, SuggestionCategory } from '../utils/suggestions.js';

// 【補足】このファイルの役割: 入力欄の下に表示される補完候補リスト（スラッシュコマンド補完、
// `@` メンションによるファイル/セッション/MCP リソース補完、Ctrl+R の履歴逆検索）を描画する。
// - 呼び出し元: packages/cli/src/ui/components/InputPrompt.tsx。候補の生成・スクロール位置・選択位置の
//   状態管理は ui/hooks/useCommandCompletion.tsx などのフック側が持ち、ここは表示とマウス操作の中継のみ。
// - 型と定数（Suggestion, MAX_SUGGESTIONS_TO_SHOW など）は ui/utils/suggestions.ts にあり、
//   既存の import 元との互換のためここから再エクスポートしている。
// - 1 行 = 「> 選択マーカー | ラベル（+引数ヒント+出所バッジ） | 説明」の 3 列構成。

// 【補足】主な props:
// - suggestions: 候補一覧。activeIndex: 選択中の候補の（全体での）インデックス。
// - scrollOffset: 表示窓の先頭インデックス（最大 MAX_SUGGESTIONS_TO_SHOW 件を表示）。
// - userInput: 一致部分をハイライトするための入力文字列。
// - mode: 'slash'（スラッシュコマンド、ラベル列を固定幅で揃える）か 'reverse'（@ メンション/逆検索）。
// - expandedIndex: 長いラベルを複数行に展開表示している候補のインデックス。
// `'reverse' | 'slash'` は文字列リテラルのユニオン型で、Java の enum に近い役割を持つ。
interface SuggestionsDisplayProps {
  suggestions: Suggestion[];
  activeIndex: number;
  isLoading: boolean;
  width: number;
  scrollOffset: number;
  userInput: string;
  mode: 'reverse' | 'slash';
  expandedIndex?: number;
  /** Highlight a suggestion on hover (mouse). （マウスホバーで候補をハイライトする。） */
  onHoverIndex?: (index: number) => void;
  /** Accept a suggestion on click (mouse). （マウスクリックで候補を確定する。） */
  onSelectIndex?: (index: number) => void;
  /** Whether mouse interactions are enabled (alternate-screen mode + setting). （マウス操作を有効にするか。代替画面（alternate screen）モードかつ設定で有効な場合。） */
  mouseEnabled?: boolean;
  /**
   * Active category tab for the `@` completion UI. When set and not 'all',
   * only suggestions of this category are rendered. Defaults to 'all'.
   * The parent (useCompletion) filters the array it manages scroll/active
   * state against; this prop drives the tab bar rendering + a defensive
   * in-component filter.
   *
   * 日本語
   * `@` 補完 UI で選択中のカテゴリタブ。指定されていて 'all' 以外なら、そのカテゴリの候補だけを描画する。
   * 既定値は 'all'。親（useCompletion）はスクロール位置・選択位置の管理対象となる配列を自分で絞り込んで
   * 渡しており、この prop はタブバーの描画と、コンポーネント内での防御的な絞り込みに使われる。
   */
  activeCategory?: SuggestionCategory | 'all';
  /** Ordered list of tabs to show. The tab bar renders only when >2 entries. （表示するタブの順序付きリスト。タブバーは 3 件以上のときだけ描画される。） */
  availableCategories?: Array<SuggestionCategory | 'all'>;
  /** Activate an exact category tab on click (mouse). （マウスクリックで特定のカテゴリタブを選択する。） */
  onSelectCategory?: (category: SuggestionCategory | 'all') => void;
}

// 【補足】カテゴリ ID をタブ表示用の翻訳済みラベルに変換する。未知のカテゴリは ID をそのまま表示する。
// export されており、packages/cli/src/ui/opentui/input-prompt.tsx（OpenTUI 版の入力欄）からも利用される。
export function categoryLabel(cat: SuggestionCategory | 'all'): string {
  switch (cat) {
    case 'all':
      return t('All');
    case 'file':
      return t('Files');
    case 'session':
      return t('Sessions');
    case 'mcp':
      return t('MCP');
    case 'extension':
      return t('Extensions');
    default:
      return cat;
  }
}

export { MAX_WIDTH };

/**
 * In @-mention mode a wide resource-reference column must still leave the row's
 * description at least this many columns, so an unusually long reference can't
 * shrink the description away entirely.
 *
 * 日本語
 * @ メンションモードでは、リソース参照の列が広くても、その行の説明欄に少なくともこの桁数は残す。
 * 異常に長い参照によって説明欄が完全に潰れてしまうのを防ぐため。
 */
const MIN_DESCRIPTION_WIDTH = 12;
// 【補足】行頭の選択マーカー（'> ' または '  '）の幅。
const ACTIVE_MARKER_WIDTH = 2;

export function SuggestionsDisplay({
  suggestions,
  activeIndex,
  isLoading,
  width,
  scrollOffset,
  userInput,
  mode,
  expandedIndex,
  onHoverIndex,
  onSelectIndex,
  mouseEnabled,
  activeCategory = 'all',
  availableCategories,
  onSelectCategory,
}: SuggestionsDisplayProps) {
  // 【補足】useRef で Ink の DOM 要素への参照を保持する。マウス操作のコントローラー
  // （RowMouseController / CompletionCategoryMouseController）が、クリック・ホバー座標が
  // どの行／どのタブに当たるかを判定するために使う。useRef の値は再描画をまたいで保持され、変更しても再描画は起きない。
  const containerRef = useRef<DOMElement | null>(null);
  const itemRefs = useRef<Array<DOMElement | null>>([]);
  const categoryRefs = useRef<Array<DOMElement | null>>([]);

  // 【補足】候補の非同期取得中（ファイル検索など）は「Loading suggestions...」だけを表示する。
  // 注意: React のフック（useRef）はこの早期 return より前に呼んでいる。フックは毎回同じ順序で
  // 呼ばれる必要があるため（Rules of Hooks）。
  if (isLoading) {
    return (
      <Box width={width}>
        <Text color="gray">{t('Loading suggestions...')}</Text>
      </Box>
    );
  }

  // Defensive filter: the parent normally hands us the already-filtered list
  // for the active tab (so scroll/active-index line up), but filtering here too
  // keeps rendering correct if a caller passes the full list.
  //
  // 日本語
  // 防御的な絞り込み: 通常は親が選択中タブで絞り込み済みのリストを渡してくる（スクロール位置・選択位置と
  // 整合させるため）が、ここでも絞り込んでおけば、呼び出し側が全件を渡した場合でも正しく描画できる。
  // 【補足】category が未設定の候補は 'file' とみなす（`??` は null/undefined のときの既定値）。
  const filteredSuggestions =
    activeCategory === 'all'
      ? suggestions
      : suggestions.filter((s) => (s.category ?? 'file') === activeCategory);

  const showTabBar = (availableCategories?.length ?? 0) > 2;

  if (filteredSuggestions.length === 0) {
    return null; // Don't render anything if there are no suggestions（入力候補がなければ何も表示しない。）
  }

  // Calculate the visible slice based on scrollOffset
  //
  // 日本語
  // scrollOffset を基に表示する範囲を求めます。
  const startIndex = scrollOffset;
  const endIndex = Math.min(
    scrollOffset + MAX_SUGGESTIONS_TO_SHOW,
    filteredSuggestions.length,
  );
  const visibleSuggestions = filteredSuggestions.slice(startIndex, endIndex);

  // 【補足】列幅計算用の「完全なラベル」= ラベル + 引数ヒント + 出所バッジ（未設定の要素は filter(Boolean) で除外）。
  const getFullLabel = (s: Suggestion) =>
    [s.label, s.argumentHint, s.sourceBadge].filter(Boolean).join(' ');

  const maxLabelLength = Math.max(
    ...filteredSuggestions.map((s) => getFullLabel(s).length),
  );
  // Width of the left label column. In slash mode every row shares one
  // half-width command column. In @-mention (reverse) mode only rows WITH a
  // description (MCP resources/servers) share a column — sized to the longest
  // such reference so the references stay intact and their descriptions line
  // up, capped so the description keeps a minimum readable width — while plain
  // file rows (no description) keep the full row width. The reference takes
  // priority over its description, which truncates.
  //
  // 日本語
  // 左側のラベル列の幅。スラッシュモードでは全行が、行幅の半分を上限とする 1 つのコマンド列を共有する。
  // @ メンション（reverse）モードでは、説明を持つ行（MCP リソース/サーバー）だけが列を共有する。
  // その幅は該当する参照のうち最長のものに合わせ（参照が欠けず、説明の開始位置がそろうように）、
  // 説明欄が最低限読める幅を保てるよう上限を設ける。説明を持たない通常のファイル行は行幅全体を使う。
  // 参照の表示が説明より優先され、はみ出す場合は説明の方が切り詰められる。
  const describedLabelLengths = filteredSuggestions
    .filter((s) => s.description)
    .map((s) => getFullLabel(s).length);
  const contentWidth = Math.max(width - ACTIVE_MARKER_WIDTH, 1);
  const labelColumnWidth =
    mode === 'slash'
      ? Math.min(maxLabelLength, Math.floor(contentWidth * 0.5))
      : describedLabelLengths.length > 0
        ? Math.min(
            Math.max(...describedLabelLengths),
            Math.max(contentWidth - MIN_DESCRIPTION_WIDTH - 2, 1),
          )
        : 0;

  // 【補足】描画構成（上から）:
  // 1. マウス操作コントローラー（mouseEnabled かつコールバックがある場合のみ。画面には何も描かない）。
  // 2. カテゴリタブバー（3 タブ以上ある場合）。選択中タブは背景色付き。
  // 3. 上にまだ候補がある場合の ▲、表示窓内の候補行、下にまだ候補がある場合の ▼。
  // 4. 候補が MAX_SUGGESTIONS_TO_SHOW を超える場合の「(選択位置/総数)」。
  // 各候補行の originalIndex（= startIndex + index）は全体リストでの位置で、activeIndex との比較に使う。
  // 選択中かつラベルが MAX_WIDTH 以上の長い候補には、展開（→）/折りたたみ（←）の目印を付ける。
  return (
    <Box flexDirection="column" width={width} ref={containerRef}>
      {mouseEnabled && onHoverIndex && onSelectIndex && (
        <RowMouseController
          containerRef={containerRef}
          itemRefs={itemRefs}
          scrollOffset={startIndex}
          onHoverIndex={onHoverIndex}
          onSelectIndex={onSelectIndex}
        />
      )}
      {mouseEnabled &&
        showTabBar &&
        availableCategories &&
        onSelectCategory && (
          <CompletionCategoryMouseController
            containerRef={containerRef}
            categoryRefs={categoryRefs}
            categories={availableCategories}
            onSelectCategory={onSelectCategory}
          />
        )}
      {showTabBar && availableCategories && (
        <Box flexDirection="row" marginBottom={1}>
          {availableCategories.map((cat, i) => {
            const active = cat === activeCategory;
            return (
              <Box
                key={cat}
                marginLeft={i === 0 ? 0 : 1}
                ref={(node) => {
                  categoryRefs.current[i] = node;
                }}
              >
                <Text
                  color={
                    active ? theme.background.primary : theme.text.secondary
                  }
                  backgroundColor={active ? theme.text.accent : undefined}
                >
                  {` ${categoryLabel(cat)} `}
                </Text>
              </Box>
            );
          })}
          {/* Bare ←/→: the original Ctrl+←/→ was unreachable because terminals
              and macOS Mission Control intercept it (#8069).
              （修飾キーなしの ←/→ でタブを切り替える。当初の Ctrl+←/→ は、ターミナルや
              macOS の Mission Control に横取りされて届かなかったため（#8069）。） */}
          <Box marginLeft={2}>
            <Text color={theme.text.secondary}>{t('(←/→ to switch)')}</Text>
          </Box>
        </Box>
      )}
      {scrollOffset > 0 && <Text color={theme.text.primary}>▲</Text>}

      {visibleSuggestions.map((suggestion, index) => {
        const originalIndex = startIndex + index;
        const isActive = originalIndex === activeIndex;
        const isExpanded = originalIndex === expandedIndex;
        const textColor = isActive ? theme.text.accent : theme.text.secondary;
        const displayLabel = suggestion.label ?? suggestion.value;
        const isLong = displayLabel.length >= MAX_WIDTH;
        const expansionIndicatorWidth = isActive && isLong ? 3 : 0;
        const descriptionColumnWidth = Math.max(
          contentWidth - labelColumnWidth - 2 - expansionIndicatorWidth,
          1,
        );
        const labelElement = (
          <PrepareLabel
            label={displayLabel}
            matchedIndex={suggestion.matchedIndex}
            userInput={userInput}
            textColor={textColor}
            isExpanded={isExpanded}
          />
        );

        return (
          <Box
            key={`${suggestion.value}-${originalIndex}`}
            flexDirection="row"
            ref={(node) => {
              itemRefs.current[index] = node;
            }}
          >
            <Box width={ACTIVE_MARKER_WIDTH} flexShrink={0}>
              <Text color={textColor}>{isActive ? '> ' : '  '}</Text>
            </Box>
            <Box
              {...(mode === 'slash' || suggestion.description
                ? { width: labelColumnWidth, flexShrink: 0 as const }
                : { flexShrink: 1 as const })}
            >
              {/* The label keeps PrepareLabel's own wrapping: the Ctrl+R
                  expand/collapse snapshots render the long label across
                  lines, so the container must not truncate. Only hint and
                  badge truncate; left wrappable, an owner badge longer than
                  the half-width column's leftover wrapped one character per
                  line.
                  （ラベル本体は PrepareLabel 自身の折り返しに任せる。Ctrl+R の展開/折りたたみの
                  スナップショットでは長いラベルを複数行にわたって描画するため、コンテナ側で
                  切り詰めてはいけない。切り詰めるのは引数ヒントとバッジだけ。これらを折り返し可能のまま
                  にすると、半幅の列の残り幅より長い所有者バッジが 1 行 1 文字ずつ折り返されてしまっていた。） */}
              <Box>
                <Box flexShrink={0}>{labelElement}</Box>
                {suggestion.argumentHint && (
                  <Text color={theme.text.secondary} wrap="truncate-end">
                    {' '}
                    {suggestion.argumentHint}
                  </Text>
                )}
                {suggestion.sourceBadge && (
                  <Text color={textColor} wrap="truncate-end">
                    {' '}
                    {suggestion.sourceBadge}
                  </Text>
                )}
              </Box>
            </Box>

            {suggestion.description && (
              <Box
                width={descriptionColumnWidth}
                flexGrow={1}
                flexShrink={1}
                paddingLeft={2}
              >
                <Text color={textColor} wrap="truncate-end">
                  {normalizeDescription(suggestion.description)}
                </Text>
              </Box>
            )}
            {isActive && isLong && (
              <Box>
                <Text color={Colors.Gray}>{isExpanded ? ' ← ' : ' → '}</Text>
              </Box>
            )}
          </Box>
        );
      })}
      {endIndex < filteredSuggestions.length && <Text color="gray">▼</Text>}
      {filteredSuggestions.length > MAX_SUGGESTIONS_TO_SHOW && (
        <Text color="gray">
          ({activeIndex + 1}/{filteredSuggestions.length})
        </Text>
      )}
    </Box>
  );
}
