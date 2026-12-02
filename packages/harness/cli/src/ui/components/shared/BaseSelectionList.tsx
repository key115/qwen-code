/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Text, Box } from 'ink';
import { theme } from '../../semantic-colors.js';
import {
  useSelectionList,
  type SelectionListItem,
} from '../../hooks/useSelectionList.js';
import { calculateCenteredWindow } from '../../utils/calculateCenteredWindow.js';
import { figures } from '../../utils/figures.js';

export interface RenderItemContext {
  isSelected: boolean;
  titleColor: string;
  numberColor: string;
}

/**
 * Visual variant for the selection list.
 * - 'arrow': Standard style with → indicator and color highlight (no background). Default.
 * - 'default': Legacy style with ● indicator and background highlight. Deprecated — do not use in new code.
 */
// 選択リストの表示形式。
// 既定の arrow は矢印と文字色で強調し、背景色を付けない。
// 従来の default は丸印と背景色で強調するが、非推奨のため新しいコードでは使わない。
export type SelectionListVariant = 'default' | 'arrow';

export interface BaseSelectionListProps<
  T,
  TItem extends SelectionListItem<T> = SelectionListItem<T>,
> {
  items: TItem[];
  initialIndex?: number;
  onSelect: (value: T) => void;
  onCancel?: () => void;
  onHighlight?: (value: T) => void;
  isFocused?: boolean;
  showNumbers?: boolean;
  enableNumericSelection?: boolean;
  showScrollArrows?: boolean;
  maxItemsToShow?: number;
  wrapAround?: boolean;
  focusKey?: string;
  selectedIndicator?: string;
  /** Color for the selected row's title, number and indicator. */
  // 選択中の行の見出し、番号、選択記号に使う色。
  selectionColor?: string;
  /** Visual variant (default: 'arrow') */
  // 表示形式。
  // 既定は arrow。
  variant?: SelectionListVariant;
  /** Forwarded to {@link useSelectionList}. */
  // useSelectionList にそのまま渡す。
  suppressAccept?: boolean;
  renderItem: (item: TItem, context: RenderItemContext) => React.ReactNode;
}

/**
 * Base component for selection lists that provides common UI structure
 * and keyboard navigation logic via the useSelectionList hook.
 *
 * This component handles:
 * - Radio button indicators
 * - Item numbering
 * - Scrolling for long lists
 * - Color theming based on selection/disabled state
 * - Keyboard navigation and numeric selection
 *
 * Specific components should use this as a base and provide
 * their own renderItem implementation for custom content.
 */
// 選択リストに共通する構造と useSelectionList によるキー操作を提供する基本コンポーネント。
// ラジオボタンの印、項目番号、長い一覧のスクロール、選択と無効状態に応じた配色、キー移動と数字による選択を扱う。
// 個別のコンポーネントはこれを基に、内容に合わせた renderItem を実装する。
export function BaseSelectionList<
  T,
  TItem extends SelectionListItem<T> = SelectionListItem<T>,
>({
  items,
  initialIndex = 0,
  onSelect,
  onCancel,
  onHighlight,
  isFocused = true,
  showNumbers = true,
  enableNumericSelection = true,
  showScrollArrows: _showScrollArrows = false,
  maxItemsToShow = 5,
  wrapAround = false,
  focusKey,
  selectedIndicator,
  selectionColor,
  variant = 'arrow',
  suppressAccept,
  renderItem,
}: BaseSelectionListProps<T, TItem>): React.JSX.Element {
  // Resolve indicator based on variant (explicit prop takes precedence)
  // 表示形式から選択記号を決める。
  // プロパティで明示した値を優先する。
  const resolvedIndicator =
    selectedIndicator ??
    (variant === 'arrow' ? figures.pointer : figures.bullet);
  const { activeIndex } = useSelectionList({
    items,
    initialIndex,
    onSelect,
    onCancel,
    onHighlight,
    isFocused,
    showNumbers,
    enableNumericSelection,
    wrapAround,
    focusKey,
    suppressAccept,
  });

  // Use centered scroll window calculation – keeps the active item
  // in the middle of the visible window whenever possible.
  // 表示範囲を中心寄せで計算し、可能な限り選択中の項目を中央に保つ。
  const centeredWindowStart = calculateCenteredWindow(
    activeIndex,
    items.length,
    maxItemsToShow,
  );

  const visibleItems = items.slice(
    centeredWindowStart,
    centeredWindowStart + maxItemsToShow,
  );

  // Build a mapping from array index to display number, skipping hideNumber items.
  // This ensures numbered items show sequential 1, 2, 3… even when headers are interspersed.
  // hideNumber の項目を除いて配列の位置と表示番号を対応付ける。
  // 途中に見出しがあっても番号付きの項目は 1、2、3 と連続して表示される。
  const displayNumberMap = new Map<number, number>();
  let displayCount = 0;
  for (let i = 0; i < items.length; i++) {
    if (!items[i].hideNumber) {
      displayCount++;
      displayNumberMap.set(i, displayCount);
    }
  }
  const numberColumnWidth = String(displayCount).length;

  const canScrollUp = centeredWindowStart > 0;
  const canScrollDown = centeredWindowStart + maxItemsToShow < items.length;
  const showArrows = items.length > maxItemsToShow;

  return (
    <Box flexDirection="column">
      {visibleItems.map((item, index) => {
        const itemIndex = centeredWindowStart + index;
        const isSelected = activeIndex === itemIndex;
        const isFirstVisible = index === 0;
        const isLastVisible = index === visibleItems.length - 1;

        // Determine colors based on selection and disabled state
        // 選択状態と無効状態に応じて色を決める。
        let titleColor = theme.text.primary;
        let numberColor = theme.text.primary;

        const selectionAccent = selectionColor ?? theme.ui.focus;
        if (isSelected) {
          const accentColor = selectionAccent;
          titleColor = accentColor;
          numberColor = accentColor;
        } else if (item.disabled) {
          titleColor = theme.text.secondary;
          numberColor = theme.text.secondary;
        }

        if (!isFocused && !item.disabled) {
          numberColor = theme.text.secondary;
        }

        if (!showNumbers) {
          numberColor = theme.text.secondary;
        }

        const displayNumber = displayNumberMap.get(itemIndex) ?? itemIndex + 1;
        const itemNumberText = `${String(displayNumber).padStart(
          numberColumnWidth,
        )}.`;

        // Determine left-column indicator: scroll arrows on first/last row, or selection indicator
        // 左欄の記号を決める。
        // 先頭または末尾の行のスクロール矢印か、選択記号を表示する。
        let indicatorChar = ' ';
        let indicatorColor = theme.text.primary;

        if (showArrows && isFirstVisible && canScrollUp) {
          indicatorChar = '▲';
          indicatorColor = theme.text.secondary;
        } else if (showArrows && isLastVisible && canScrollDown) {
          indicatorChar = '▼';
          indicatorColor = theme.text.secondary;
        } else if (isSelected) {
          indicatorChar = resolvedIndicator;
          indicatorColor = selectionAccent;
        }

        return (
          <Box
            key={item.key}
            alignItems="flex-start"
            backgroundColor={
              isSelected && variant !== 'arrow'
                ? theme.background.focus
                : undefined
            }
          >
            {/* Left padding（左側の内余白。） */}
            <Text> </Text>

            {/* Indicator column: arrows or selection indicator（記号の列。矢印または選択中を示す記号を表示する。） */}
            <Box minWidth={2} flexShrink={0}>
              <Text color={indicatorColor} aria-hidden>
                {indicatorChar}
              </Text>
            </Box>

            {/* Item number（項目番号。） */}
            {showNumbers && !item.hideNumber && (
              <Box
                marginRight={1}
                flexShrink={0}
                minWidth={itemNumberText.length}
                aria-state={{ checked: isSelected }}
              >
                <Text color={numberColor}>{itemNumberText}</Text>
              </Box>
            )}

            {/* Custom content via render prop（描画用プロパティを介して表示する個別の内容。） */}
            <Box flexGrow={1}>
              {renderItem(item, {
                isSelected,
                titleColor,
                numberColor,
              })}
            </Box>
          </Box>
        );
      })}
    </Box>
  );
}
