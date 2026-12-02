/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: タイトルと説明文の 2 段で各選択肢を表示する単一選択リスト
// DescriptiveRadioButtonSelect を提供する。BaseSelectionList.tsx の薄いラッパー。
// 主な利用元: ModelDialog.tsx、auth/AuthDialog.tsx、auth/ProviderSetupSteps.tsx、
// arena/ArenaSelectDialog.tsx など。
import type React from 'react';
import { Text, Box } from 'ink';
import { theme } from '../../semantic-colors.js';
import { BaseSelectionList } from './BaseSelectionList.js';
import type { SelectionListItem } from '../../hooks/useSelectionList.js';

// 【補足】title / description は React.ReactNode なので、文字列だけでなく任意の JSX も渡せる。
export interface DescriptiveRadioSelectItem<T> extends SelectionListItem<T> {
  title: React.ReactNode;
  description: React.ReactNode;
}

export interface DescriptiveRadioButtonSelectProps<T> {
  /** An array of items to display as descriptive radio options. （説明付きのラジオ選択肢として表示する項目の配列） */
  items: Array<DescriptiveRadioSelectItem<T>>;
  /** The initial index selected （初期状態で選択されているインデックス） */
  initialIndex?: number;
  /** Function called when an item is selected. Receives the `value` of the selected item. （項目を選択したときに呼び、その項目の value を渡す関数。） */
  onSelect: (value: T) => void;
  /** Function called when an item is highlighted. Receives the `value` of the selected item. （項目が強調表示されたときに呼ぶ関数です。選択した項目の value を渡します。） */
  onHighlight?: (value: T) => void;
  /** Whether this select input is currently focused and should respond to input. （この選択欄が現在フォーカスを持ち、入力に応じるべきか。） */
  isFocused?: boolean;
  /** Whether to show numbers next to items. （項目の横に番号を表示するか。） */
  showNumbers?: boolean;
  /** Whether to show the scroll arrows. （スクロール矢印を表示するか。） */
  showScrollArrows?: boolean;
  /** The maximum number of items to show at once. （一度に表示する項目数の上限。） */
  maxItemsToShow?: number;
  /** Gap (in rows) between each item. （各項目の間に空ける行数） */
  itemGap?: number;
}

/**
 * A radio button select component that displays items with title and description.
 *
 * 日本語
 * 各項目をタイトルと説明文付きで表示するラジオボタン選択コンポーネント。
 *
 * @template T The type of the value associated with each descriptive radio item.
 */
export function DescriptiveRadioButtonSelect<T>({
  items,
  initialIndex = 0,
  onSelect,
  onHighlight,
  isFocused = true,
  showNumbers = false,
  showScrollArrows = false,
  maxItemsToShow = 10,
  itemGap = 0,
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
      itemGap={itemGap}
      renderItem={(item, { titleColor }) => {
        // 【補足】説明文の有無の判定: 文字列なら空白だけでないか、それ以外（JSX など）なら
        // null/undefined でないか。空の説明行を描画して余白ができるのを避けるため。
        const hasDescription =
          typeof item.description === 'string'
            ? item.description.trim().length > 0
            : item.description != null;

        return (
          <Box flexDirection="column" key={item.key}>
            <Text color={titleColor}>{item.title}</Text>
            {hasDescription &&
              (typeof item.description === 'string' ? (
                <Text color={theme.text.secondary}>{item.description}</Text>
              ) : (
                item.description
              ))}
          </Box>
        );
      }}
    />
  );
}
