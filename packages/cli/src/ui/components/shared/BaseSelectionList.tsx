/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 単一選択リストの共通土台 BaseSelectionList を提供する。
// キー操作（↑↓・j/k・数字キー・Enter）は hooks/useSelectionList.ts、マウス操作は
// RowMouseController.tsx に任せ、ここではスクロール窓・配色・番号・選択マーカーの描画を行う。
// 行の中身は renderItem（render prop）で呼び出し元が決める。
// 主な利用元: RadioButtonSelect.tsx、DescriptiveRadioButtonSelect.tsx（さらにその先の各種ダイアログ）。
import type React from 'react';
import { useContext, useEffect, useRef, useState } from 'react';
import { Text, Box, type DOMElement } from 'ink';
import { theme } from '../../semantic-colors.js';
import { useSelectionList } from '../../hooks/useSelectionList.js';
import { SettingsContext } from '../../contexts/SettingsContext.js';
import { useVirtualViewport } from '../../contexts/VirtualViewportContext.js';
import { useMouseTrackingEnabled } from '../../hooks/use-mouse-tracking-enabled.js';
import { RowMouseController } from './RowMouseController.js';

import type { SelectionListItem } from '../../hooks/useSelectionList.js';

// 【補足】renderItem に渡される描画用の文脈情報（選択中か、タイトル色、番号色）。
export interface RenderItemContext {
  isSelected: boolean;
  titleColor: string;
  numberColor: string;
}

// 【補足】ジェネリクスの 2 番目 `TItem extends SelectionListItem<T> = SelectionListItem<T>` は
// 「SelectionListItem<T> を継承した任意の型、省略時は SelectionListItem<T>」という意味。
// Java の `<TItem extends SelectionListItem<T>>` に既定値を付けたもの。呼び出し元は
// label や title など独自フィールドを持つアイテム型を使える。
export interface BaseSelectionListProps<
  T,
  TItem extends SelectionListItem<T> = SelectionListItem<T>,
> {
  items: TItem[];
  initialIndex?: number;
  onSelect: (value: T) => void;
  onHighlight?: (value: T) => void;
  isFocused?: boolean;
  showNumbers?: boolean;
  showScrollArrows?: boolean;
  maxItemsToShow?: number;
  /** Gap (in rows) between each item. （各項目の間に空ける行数） */
  itemGap?: number;
  renderItem: (item: TItem, context: RenderItemContext) => React.ReactNode;
}

// 【補足】activeIndex が表示窓の最下行に来るようなスクロール開始位置を計算する
// （0 〜 itemCount - maxItemsToShow の範囲に収める）。初期値と下方向へのはみ出し時に使う。
function getScrollOffsetForIndex(
  activeIndex: number,
  itemCount: number,
  maxItemsToShow: number,
): number {
  return Math.max(
    0,
    Math.min(activeIndex - maxItemsToShow + 1, itemCount - maxItemsToShow),
  );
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
 *
 * 日本語
 * 選択リストに共通する構造と useSelectionList によるキー操作を提供する基本コンポーネント。ラジオボタンの印、項目番号、長い一覧のスクロール、選択と無効状態に応じた配色、キー移動と数字による選択を扱う。個別のコンポーネントはこれを基に、内容に合わせた renderItem を実装する。
 */
export function BaseSelectionList<
  T,
  TItem extends SelectionListItem<T> = SelectionListItem<T>,
>({
  items,
  initialIndex = 0,
  onSelect,
  onHighlight,
  isFocused = true,
  showNumbers = true,
  showScrollArrows = false,
  maxItemsToShow = 10,
  itemGap = 0,
  renderItem,
}: BaseSelectionListProps<T, TItem>): React.JSX.Element {
  const { activeIndex, setActiveIndex, selectIndex } = useSelectionList({
    items,
    initialIndex,
    onSelect,
    onHighlight,
    isFocused,
    showNumbers,
  });

  // 【補足】useState に関数を渡すと初回レンダリング時だけ実行される（遅延初期化）。
  // initialIndex が窓の外にあっても最初から見える位置で表示するため。
  const [scrollOffset, setScrollOffset] = useState(() =>
    getScrollOffsetForIndex(activeIndex, items.length, maxItemsToShow),
  );

  // Handle scrolling for long lists
  // 長いリストのスクロール処理
  useEffect(() => {
    const newScrollOffset = getScrollOffsetForIndex(
      activeIndex,
      items.length,
      maxItemsToShow,
    );
    if (activeIndex < scrollOffset) {
      setScrollOffset(activeIndex);
    } else if (activeIndex >= scrollOffset + maxItemsToShow) {
      setScrollOffset(newScrollOffset);
    } else {
      // The window grew or the list shrank: keep the offset inside the range
      // that can actually be painted, so items that now fit are not left
      // off-screen by a stale slice.
      // （窓が広がったかリストが縮んだ場合: 実際に描画できる範囲内にオフセットを保ち、
      // 古い切り出し範囲のせいで、今は収まるはずの項目が画面外に取り残されないようにする。）
      const maxOffset = Math.max(0, items.length - maxItemsToShow);
      if (scrollOffset > maxOffset) {
        setScrollOffset(maxOffset);
      }
    }
  }, [activeIndex, items.length, scrollOffset, maxItemsToShow]);

  // Mouse input is enabled in alternate-screen mode (ui.useTerminalBuffer):
  // the hit-test relies on alternate-screen coordinates where
  // measureElementPosition rows line up with mouse event rows. In inline mode
  // the live region floats, so the layer is not mounted there. It is mounted
  // only when enabled, so dialogs that don't use it pull in no extra providers.
  // Read the context raw (not the throwing useSettings) so the component still
  // renders outside a SettingsProvider — e.g. in unit tests.
  //
  // 日本語
  // マウス入力は代替画面モード（ui.useTerminalBuffer）で有効になる。当たり判定は、
  // measureElementPosition の行とマウスイベントの行が一致する代替画面の座標を前提にしている。
  // インラインモードではライブ領域が浮動するので、マウス層はマウントしない。有効なときだけ
  // マウントするので、マウスを使わないダイアログが余計なプロバイダーを必要とすることはない。
  // 設定は（例外を投げる useSettings ではなく）コンテキストを直接読むので、SettingsProvider の
  // 外（例: ユニットテスト）でもこのコンポーネントは描画できる。
  const settings = useContext(SettingsContext);
  const mouseTrackingEnabled = useMouseTrackingEnabled();
  const mouseEnabled =
    useVirtualViewport(settings?.merged.ui?.useTerminalBuffer) &&
    mouseTrackingEnabled;
  const containerRef = useRef<DOMElement | null>(null);
  // 【補足】itemRefs は表示中の各行の Ink DOM ノードを保持し、RowMouseController が
  // マウス座標から行を特定する当たり判定に使う。
  const itemRefs = useRef<Array<DOMElement | null>>([]);

  const visibleItems = items.slice(scrollOffset, scrollOffset + maxItemsToShow);
  const numberColumnWidth = String(items.length).length;

  // 【補足】以下の JSX 内にある英語コメントの訳:
  // - "Use conditional coloring instead of conditional rendering": 条件付き描画ではなく
  //   条件付きの配色にする（showScrollArrows が true なら ▲/▼ を常に描画し、スクロール可否は
  //   色で示すので、リストの高さが変わらない）。
  // - "Radio button indicator": ラジオボタンの選択マーカー。
  // - "Item number": 項目の番号。
  // - "Custom content via render prop": render prop（renderItem）で呼び出し元が描く個別の内容。
  return (
    <Box ref={containerRef} flexDirection="column" gap={itemGap}>
      {mouseEnabled && isFocused && items.length > 0 && (
        <RowMouseController
          containerRef={containerRef}
          itemRefs={itemRefs}
          scrollOffset={scrollOffset}
          isDisabled={(index) => !!items[index]?.disabled}
          onHoverIndex={setActiveIndex}
          onSelectIndex={selectIndex}
        />
      )}
      {/* Use conditional coloring instead of conditional rendering */}
      {showScrollArrows && (
        <Text
          color={scrollOffset > 0 ? theme.text.primary : theme.text.secondary}
        >
          ▲
        </Text>
      )}

      {visibleItems.map((item, index) => {
        const itemIndex = scrollOffset + index;
        const isSelected = activeIndex === itemIndex;

        // Determine colors based on selection and disabled state
        //
        // 日本語
        // 選択状態と無効状態に応じて色を決める。
        let titleColor = theme.text.primary;
        let numberColor = theme.text.primary;

        if (isSelected) {
          titleColor = theme.status.success;
          numberColor = theme.status.success;
        } else if (item.disabled) {
          titleColor = theme.text.secondary;
          numberColor = theme.text.secondary;
        }

        // 【補足】フォーカスが無いときや番号を出さないときは、番号の色を控えめ（secondary）にする。
        if (!isFocused && !item.disabled) {
          numberColor = theme.text.secondary;
        }

        if (!showNumbers) {
          numberColor = theme.text.secondary;
        }

        const itemNumberText = `${String(itemIndex + 1).padStart(
          numberColumnWidth,
        )}.`;

        return (
          <Box
            key={item.key}
            alignItems="flex-start"
            ref={(node) => {
              itemRefs.current[index] = node;
            }}
          >
            {/* Radio button indicator */}
            <Box minWidth={2} flexShrink={0}>
              <Text
                color={isSelected ? theme.status.success : theme.text.primary}
                aria-hidden
              >
                {isSelected ? '›' : ' '}
              </Text>
            </Box>

            {/* Item number */}
            {showNumbers && (
              <Box
                marginRight={1}
                flexShrink={0}
                minWidth={itemNumberText.length}
                aria-state={{ checked: isSelected }}
              >
                <Text color={numberColor}>{itemNumberText}</Text>
              </Box>
            )}

            {/* Custom content via render prop */}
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

      {showScrollArrows && (
        <Text
          color={
            scrollOffset + maxItemsToShow < items.length
              ? theme.text.primary
              : theme.text.secondary
          }
        >
          ▼
        </Text>
      )}
    </Box>
  );
}
