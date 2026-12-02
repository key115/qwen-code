/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Text, Box } from 'ink';
import { theme } from '../../semantic-colors.js';
import { BaseSelectionList } from './BaseSelectionList.js';
import type { SelectionListItem } from '../../hooks/useSelectionList.js';

export interface DescriptiveRadioSelectItem<T> extends SelectionListItem<T> {
  title: string;
  description?: string;
}

export interface DescriptiveRadioButtonSelectProps<T> {
  /** An array of items to display as descriptive radio options. */
  // 説明付きラジオボタンの選択肢として表示する項目の配列。
  items: Array<DescriptiveRadioSelectItem<T>>;
  /** The initial index selected */
  // 初期状態で選択する項目のインデックス。
  initialIndex?: number;
  /** Function called when an item is selected. Receives the `value` of the selected item. */
  // 項目を選択したときに呼ぶ関数。
  // 選択した項目の value を渡す。
  onSelect: (value: T) => void;
  /** Function called when an item is highlighted. Receives the `value` of the selected item. */
  // 項目を強調表示したときに呼ぶ関数。
  // 選択した項目の value を渡す。
  onHighlight?: (value: T) => void;
  /** Whether this select input is currently focused and should respond to input. */
  // 選択欄にフォーカスがあり、入力を受け付けるかを示す。
  isFocused?: boolean;
  /** Whether to show numbers next to items. */
  // 項目の横に番号を表示するかを示す。
  showNumbers?: boolean;
  /** Whether to show the scroll arrows. */
  // スクロール用の矢印を表示するかを示す。
  showScrollArrows?: boolean;
  /** The maximum number of items to show at once. */
  // 一度に表示する項目数の上限。
  maxItemsToShow?: number;
}

/**
 * A radio button select component that displays items with title and description.
 *
 * @template T The type of the value associated with each descriptive radio item.
 */
// 見出しと説明のある項目をラジオボタンで選ぶコンポーネント。
// T は各項目に対応する値の型。
export function DescriptiveRadioButtonSelect<T>({
  items,
  initialIndex = 0,
  onSelect,
  onHighlight,
  isFocused = true,
  showNumbers = false,
  showScrollArrows = false,
  maxItemsToShow = 10,
}: DescriptiveRadioButtonSelectProps<T>): React.JSX.Element {
  return (
    <BaseSelectionList<T, DescriptiveRadioSelectItem<T>>
      items={items}
      initialIndex={initialIndex}
      onSelect={onSelect}
      onHighlight={onHighlight}
      isFocused={isFocused}
      showNumbers={showNumbers}
      showScrollArrows={showScrollArrows}
      maxItemsToShow={maxItemsToShow}
      renderItem={(item, { titleColor }) => (
        <Box flexDirection="column" key={item.key}>
          <Text color={titleColor}>{item.title}</Text>
          {item.description && (
            <Text color={theme.text.secondary}>{item.description}</Text>
          )}
        </Box>
      )}
    />
  );
}
