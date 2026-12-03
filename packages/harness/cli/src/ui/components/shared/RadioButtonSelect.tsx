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
  BaseSelectionList,
  type RenderItemContext,
} from './BaseSelectionList.js';
import type { SelectionListItem } from '../../hooks/useSelectionList.js';

// 【補足】このファイルの役割: CLI のダイアログ全般で使われる最も基本的な単一選択リスト。
// 確認ダイアログ（./DeleteConfirmation.tsx 等）、モデル選択、テーマ選択、権限確認など多数の画面から使われる。
// 実際のキー操作（↑↓・番号キー・Enter・Esc）とスクロールは ./BaseSelectionList.tsx と
// ../../hooks/useSelectionList.ts が担当し、このコンポーネントは各行の既定の見た目を決めるだけの薄いラッパー。
// 呼び出し元は onSelect で選ばれた項目の value（型 T）を受け取る。

/**
 * Represents a single option for the RadioButtonSelect.
 * Requires a label for display and a value to be returned on selection.
 */
// RadioButtonSelect の選択肢を1つ表す。
// 表示するラベルと、選択時に返す値が必要。
export interface RadioSelectItem<T> extends SelectionListItem<T> {
  label: string;
  sublabel?: string;
  themeNameDisplay?: string;
  themeTypeDisplay?: string;
}

/**
 * Props for the RadioButtonSelect component.
 * @template T The type of the value associated with each radio item.
 */
// RadioButtonSelect のプロパティ。
// 型 T は各項目の値の型。
export interface RadioButtonSelectProps<T> {
  /** An array of items to display as radio options. */
  // ラジオボタンの選択肢として表示する項目の配列。
  items: Array<RadioSelectItem<T>>;
  /** The initial index selected */
  // 初期状態で選択する項目の添字。
  initialIndex?: number;
  /** Function called when an item is selected. Receives the `value` of the selected item. */
  // 項目を選択したときに呼び、その項目の value を渡す関数。
  onSelect: (value: T) => void;
  /** Function called when the user cancels the selection. */
  // ユーザーが選択を取り消したときに呼ぶ関数。
  onCancel?: () => void;
  /** Function called when an item is highlighted. Receives the `value` of the selected item. */
  // 項目を強調表示したときに呼ぶ関数。
  // 選択した項目の value を渡す。
  onHighlight?: (value: T) => void;
  /** Whether this select input is currently focused and should respond to input. */
  // この選択欄が現在フォーカスを持ち、入力に応じるべきか。
  isFocused?: boolean;
  /** Whether to show the scroll arrows. */
  // スクロール矢印を表示するか。
  showScrollArrows?: boolean;
  /** The maximum number of items to show at once. */
  // 一度に表示する項目数の上限。
  maxItemsToShow?: number;
  /** Color for the selected row; defaults to the theme focus color. */
  // 選択された行の色。
  // 既定はテーマのフォーカス色。
  selectionColor?: string;
  /** Whether to show numbers next to items. */
  // 項目の横に番号を表示するか。
  showNumbers?: boolean;
  /** Whether number keys should quick-select numbered items. */
  // 数字キーでその番号の項目をすぐ選択できるようにするか。
  enableNumericSelection?: boolean;
  /** Forwarded to {@link BaseSelectionList}. */
  // BaseSelectionList にそのまま渡す。
  // 【補足】true にすると Enter で確定せず、Enter を同じ画面の入力欄（TextInput など）に譲る。
  suppressAccept?: boolean;
  /** Optional custom renderer for items. */
  // 項目を独自に描画するための任意の関数。
  renderItem?: (
    item: RadioSelectItem<T>,
    context: RenderItemContext,
  ) => React.ReactNode;
}

/**
 * A custom component that displays a list of items with radio buttons,
 * supporting scrolling and keyboard navigation.
 *
 * @template T The type of the value associated with each radio item.
 */
// ラジオボタンの一覧を表示し、スクロールとキー操作による移動を扱うコンポーネント。
// 型 T は各選択肢の値の型。
export function RadioButtonSelect<T>({
  items,
  initialIndex = 0,
  onSelect,
  onCancel,
  onHighlight,
  isFocused = true,
  showScrollArrows = false,
  maxItemsToShow = 10,
  showNumbers = true,
  enableNumericSelection = true,
  selectionColor,
  suppressAccept,
  renderItem,
}: RadioButtonSelectProps<T>): React.JSX.Element {
  // 【補足】renderItem が渡されなければ既定の描画（テーマ表示用の特別形式、または label＋sublabel）を使う。
  // `renderItem || (...)` は「左が falsy なら右」を返す JavaScript の論理和で、デフォルト値の指定によく使われる。
  return (
    <BaseSelectionList<T, RadioSelectItem<T>>
      items={items}
      initialIndex={initialIndex}
      onSelect={onSelect}
      onCancel={onCancel}
      onHighlight={onHighlight}
      isFocused={isFocused}
      showNumbers={showNumbers}
      enableNumericSelection={enableNumericSelection}
      selectionColor={selectionColor}
      showScrollArrows={showScrollArrows}
      maxItemsToShow={maxItemsToShow}
      suppressAccept={suppressAccept}
      renderItem={
        renderItem ||
        ((item, { titleColor }) => {
          // Handle special theme display case for ThemeDialog compatibility
          // ThemeDialog との互換性のため、テーマを特別な形式で表示する場合を扱う。
          if (item.themeNameDisplay && item.themeTypeDisplay) {
            return (
              <Text color={titleColor} wrap="truncate" key={item.key}>
                {item.themeNameDisplay}{' '}
                <Text color={theme.text.secondary}>
                  {item.themeTypeDisplay}
                </Text>
              </Text>
            );
          }
          // Regular label display
          // 通常のラベル表示。
          return (
            <Box flexDirection="column">
              <Text color={titleColor} wrap="wrap">
                {item.label}
              </Text>
              {item.sublabel && (
                <Text color={theme.text.secondary} wrap="wrap">
                  {item.sublabel}
                </Text>
              )}
            </Box>
          );
        })
      }
    />
  );
}
