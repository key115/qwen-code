/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チェックボックス付きの複数選択リスト MultiSelect を提供する。
// ↑↓（と j/k）でカーソル移動、スペースでチェックの切り替え、Enter で確定（onConfirm）。
// カーソル移動・Enter 処理は hooks/useSelectionList.ts に任せ、スペースによるトグルと
// スクロール位置の管理をここで行う。
// 主な利用元: StatusLineDialog.tsx、arena/ArenaStartDialog.tsx、skills/SkillsManagerDialog.tsx。
// 選択状態（selectedKeys）は呼び出し元が保持する「制御コンポーネント（controlled component）」型の設計。
import type React from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { useSelectionList } from '../../hooks/useSelectionList.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import type { SelectionListItem } from '../../hooks/useSelectionList.js';

// 【補足】<T> はジェネリクス。各アイテムが持つ値（value）の型を呼び出し元が自由に決められる
// （Java の List<T> と同じ考え方）。separator: true の行は区切り見出しとして表示される。
export interface MultiSelectItem<T> extends SelectionListItem<T> {
  label: string;
  separator?: boolean;
}

export interface MultiSelectProps<T> {
  items: Array<MultiSelectItem<T>>;
  initialIndex?: number;
  selectedKeys?: string[];
  onConfirm: (selectedValues: T[], activeValue: T) => void;
  onChange?: (selectedValues: T[]) => void;
  onSelectedKeysChange?: (selectedKeys: string[]) => void;
  onHighlight?: (value: T) => void;
  isFocused?: boolean;
  /** Suppress j/k vim-nav while keeping arrows/Enter/space active. （矢印・Enter・スペースは有効のまま、vim 風の j/k 移動だけを無効にする） */
  disableVimNav?: boolean;
  showNumbers?: boolean;
  showScrollArrows?: boolean;
  maxItemsToShow?: number;
  checkedText?: string;
  uncheckedText?: string;
  showActiveMarker?: boolean;
  truncateLabels?: boolean;
}

// 【補足】既定値の空配列をモジュール定数にしておくのは、毎回 [] を作ると参照が変わり、
// 下の useMemo（selectedKeys 依存）が毎レンダリング再計算されてしまうのを防ぐため。
const EMPTY_SELECTED_KEYS: string[] = [];

function getSelectedValues<T>(
  items: Array<MultiSelectItem<T>>,
  selectedKeys: Set<string>,
): T[] {
  return items
    .filter((item) => selectedKeys.has(item.key))
    .map((item) => item.value);
}

export function MultiSelect<T>({
  items,
  initialIndex = 0,
  selectedKeys = EMPTY_SELECTED_KEYS,
  onConfirm,
  onChange,
  onSelectedKeysChange,
  onHighlight,
  isFocused = true,
  disableVimNav = false,
  showNumbers = true,
  showScrollArrows = false,
  maxItemsToShow = 10,
  checkedText = '[✓]',
  uncheckedText = '[ ]',
  showActiveMarker = false,
  truncateLabels = false,
}: MultiSelectProps<T>): React.JSX.Element {
  const [scrollOffset, setScrollOffset] = useState(0);
  const selectedKeySet = useMemo(() => new Set(selectedKeys), [selectedKeys]);

  const { activeIndex } = useSelectionList({
    items,
    initialIndex,
    isFocused,
    disableVimNav,
    // Disable numeric quick-select in useSelectionList — in a multi-select
    // context, onSelect triggers onConfirm (submit), so numeric keys would
    // accidentally submit the dialog instead of toggling checkboxes.
    // Numbers are still rendered visually via the showNumbers prop below.
    //
    // 日本語
    // useSelectionList の数字キーによるクイック選択を無効にする。複数選択の文脈では
    // onSelect が onConfirm（送信）を起動するので、数字キーを押すとチェックボックスの
    // 切り替えではなくダイアログを誤って送信してしまう。
    // 番号自体は下の showNumbers プロパティで見た目上は引き続き表示される。
    showNumbers: false,
    onHighlight,
    onSelect: (activeValue) => {
      onConfirm(getSelectedValues(items, selectedKeySet), activeValue);
    },
  });

  // 【補足】指定インデックスのアイテムのチェックを反転する。Set をコピーしてから変更する
  // （React の state/props は直接書き換えず、新しいオブジェクトを作るのが原則）。
  // 結果は onSelectedKeysChange（キー配列）と onChange（値配列）で呼び出し元へ通知するだけで、
  // 自身では選択状態を保持しない。
  const toggleSelectionAtIndex = useCallback(
    (index: number) => {
      const item = items[index];
      if (!item || item.disabled) {
        return;
      }

      const next = new Set(selectedKeySet);
      if (next.has(item.key)) {
        next.delete(item.key);
      } else {
        next.add(item.key);
      }
      const nextKeys = Array.from(next);
      onSelectedKeysChange?.(nextKeys);
      onChange?.(getSelectedValues(items, next));
    },
    [items, onChange, onSelectedKeysChange, selectedKeySet],
  );

  useKeypress(
    (key) => {
      if (key.name === 'space' || key.sequence === ' ') {
        toggleSelectionAtIndex(activeIndex);
      }
    },
    { isActive: isFocused },
  );

  // 【補足】カーソル（activeIndex）が表示窓の外に出たらスクロール位置を追従させる。
  // 上にはみ出したらカーソル行を先頭に、下にはみ出したらカーソル行が窓の最下行になる位置へ
  // （ただし 0 〜 items.length - maxItemsToShow の範囲に収める）。
  useEffect(() => {
    const newScrollOffset = Math.max(
      0,
      Math.min(activeIndex - maxItemsToShow + 1, items.length - maxItemsToShow),
    );
    if (activeIndex < scrollOffset) {
      setScrollOffset(activeIndex);
    } else if (activeIndex >= scrollOffset + maxItemsToShow) {
      setScrollOffset(newScrollOffset);
    }
  }, [activeIndex, items.length, scrollOffset, maxItemsToShow]);

  const visibleItems = useMemo(
    () => items.slice(scrollOffset, scrollOffset + maxItemsToShow),
    [items, scrollOffset, maxItemsToShow],
  );
  const numberColumnWidth = String(items.length).length;
  const hasMoreAbove = scrollOffset > 0;
  const hasMoreBelow = scrollOffset + maxItemsToShow < items.length;
  const moreAboveCount = scrollOffset;
  const moreBelowCount = Math.max(
    0,
    items.length - (scrollOffset + maxItemsToShow),
  );

  return (
    <Box flexDirection="column">
      {showScrollArrows && hasMoreAbove && (
        <Text color={theme.text.secondary}>↑ {moreAboveCount} more above</Text>
      )}

      {visibleItems.map((item, index) => {
        const itemIndex = scrollOffset + index;
        const isActive = isFocused && activeIndex === itemIndex;
        const isChecked = selectedKeySet.has(item.key);
        const activeMarker = isActive ? '›' : ' ';

        const itemNumberText = `${String(itemIndex + 1).padStart(
          numberColumnWidth,
        )}.`;
        const checkboxText = isChecked ? checkedText : uncheckedText;

        // 【補足】色の優先順位: 無効 > カーソル位置 > チェック済み > 通常。
        let textColor = theme.text.primary;
        if (item.disabled) {
          textColor = theme.text.secondary;
        } else if (isActive) {
          textColor = theme.status.success;
        } else if (isChecked) {
          textColor = theme.text.accent;
        }

        if (item.separator) {
          return (
            <Box key={item.key} alignItems="flex-start">
              {showActiveMarker && (
                <Box minWidth={2} flexShrink={0}>
                  <Text color={textColor}>{activeMarker}</Text>
                </Box>
              )}
              <Box minWidth={4} flexShrink={0}>
                <Text> </Text>
              </Box>
              <Box flexGrow={1}>
                <Text
                  color={theme.text.secondary}
                  wrap={truncateLabels ? 'truncate' : 'wrap'}
                >
                  {item.label}
                </Text>
              </Box>
            </Box>
          );
        }

        return (
          <Box key={item.key} alignItems="flex-start">
            {showActiveMarker && (
              <Box minWidth={2} flexShrink={0}>
                <Text color={textColor}>{activeMarker}</Text>
              </Box>
            )}
            <Box minWidth={4} flexShrink={0}>
              <Text color={textColor}>{checkboxText}</Text>
            </Box>
            {showNumbers && (
              <Box marginRight={1} minWidth={itemNumberText.length}>
                <Text color={textColor}>{itemNumberText}</Text>
              </Box>
            )}
            <Box flexGrow={1}>
              <Text
                color={textColor}
                wrap={truncateLabels ? 'truncate' : 'wrap'}
              >
                {item.label}
              </Text>
            </Box>
          </Box>
        );
      })}

      {showScrollArrows && hasMoreBelow && (
        <Text color={theme.text.secondary}>↓ {moreBelowCount} more below</Text>
      )}
    </Box>
  );
}
