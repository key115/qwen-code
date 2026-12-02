/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 行ラベルの単一選択リスト（ラジオボタン）RadioButtonSelect を提供する。
// 実体は BaseSelectionList.tsx の薄いラッパーで、各行の描画（renderItem）だけをここで定義する。
// 主な利用元: IdeIntegrationNudge.tsx、shared/ScopeSelector.tsx、extensions 配下の各ダイアログなど多数。
import type React from 'react';
import { Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { BaseSelectionList } from './BaseSelectionList.js';
import type { SelectionListItem } from '../../hooks/useSelectionList.js';

/**
 * Represents a single option for the RadioButtonSelect.
 * Requires a label for display and a value to be returned on selection.
 *
 * 日本語
 * RadioButtonSelect の選択肢を1つ表す。表示するラベルと、選択時に返す値が必要。
 */
export interface RadioSelectItem<T> extends SelectionListItem<T> {
  label: string;
  themeNameDisplay?: string;
  themeTypeDisplay?: string;
}

/**
 * Props for the RadioButtonSelect component.
 *
 * 日本語
 * RadioButtonSelect コンポーネントのプロパティ。
 *
 * @template T The type of the value associated with each radio item. （各選択肢に紐づく値の型）
 */
export interface RadioButtonSelectProps<T> {
  /** An array of items to display as radio options. （ラジオボタンの選択肢として表示する項目の配列。） */
  items: Array<RadioSelectItem<T>>;
  /** The initial index selected （初期状態で選択されているインデックス） */
  initialIndex?: number;
  /** Function called when an item is selected. Receives the `value` of the selected item. （項目を選択したときに呼び、その項目の value を渡す関数。） */
  onSelect: (value: T) => void;
  /** Function called when an item is highlighted. Receives the `value` of the selected item. （項目が強調表示されたときに呼ぶ関数です。選択した項目の value を渡します。） */
  onHighlight?: (value: T) => void;
  /** Whether this select input is currently focused and should respond to input. （この選択欄が現在フォーカスを持ち、入力に応じるべきか。） */
  isFocused?: boolean;
  /** Whether to show the scroll arrows. （スクロール矢印を表示するか。） */
  showScrollArrows?: boolean;
  /** The maximum number of items to show at once. （一度に表示する項目数の上限。） */
  maxItemsToShow?: number;
  /** Whether to show numbers next to items. （項目の横に番号を表示するか。） */
  showNumbers?: boolean;
}

/**
 * A custom component that displays a list of items with radio buttons,
 * supporting scrolling and keyboard navigation.
 *
 * 日本語
 * ラジオボタン付きの項目リストを表示する独自コンポーネント。スクロールとキーボード操作に対応する。
 *
 * @template T The type of the value associated with each radio item.
 */
export function RadioButtonSelect<T>({
  items,
  initialIndex = 0,
  onSelect,
  onHighlight,
  isFocused = true,
  showScrollArrows = false,
  maxItemsToShow = 10,
  showNumbers = true,
}: RadioButtonSelectProps<T>): React.JSX.Element {
  return (
    <BaseSelectionList<T, RadioSelectItem<T>>
      items={items}
      initialIndex={initialIndex}
      onSelect={onSelect}
      onHighlight={onHighlight}
      isFocused={isFocused}
      showNumbers={showNumbers}
      showScrollArrows={showScrollArrows}
      maxItemsToShow={maxItemsToShow}
      renderItem={(item, { titleColor }) => {
        // Handle special theme display case for ThemeDialog compatibility
        //
        // 日本語
        // ThemeDialog との互換性のため、テーマを特別な形式で表示する場合を扱う。
        if (item.themeNameDisplay && item.themeTypeDisplay) {
          return (
            <Text color={titleColor} wrap="truncate" key={item.key}>
              {item.themeNameDisplay}{' '}
              <Text color={theme.text.secondary}>{item.themeTypeDisplay}</Text>
            </Text>
          );
        }
        // Regular label display
        // 通常のラベル表示
        return (
          <Text color={titleColor} wrap="truncate">
            {item.label}
          </Text>
        );
      }}
    />
  );
}
