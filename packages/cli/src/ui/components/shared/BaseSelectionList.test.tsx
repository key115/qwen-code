/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, waitFor } from '@testing-library/react';
import { renderWithProviders } from '../../../test-utils/render.js';
import {
  BaseSelectionList,
  type BaseSelectionListProps,
  type RenderItemContext,
} from './BaseSelectionList.js';
import { useSelectionList } from '../../hooks/useSelectionList.js';
import { Text } from 'ink';
import type { theme } from '../../semantic-colors.js';

// 【補足】このファイルの役割: BaseSelectionList（RadioButtonSelect / DescriptiveRadioButtonSelect 等が
// 共通で使う選択リストの土台。行の印「›」、番号、色分け、表示件数の制限とスクロール、上下の矢印を担当）のテスト。
// キー操作でどの行がアクティブかを決めるロジックは useSelectionList フックにあり、ここではそれを
// モックして activeIndex を自由に指定し、描画結果と renderItem に渡されるコンテキスト（色・選択状態）を検証する。
// 【補足】引数なしの vi.mock() は、モジュールの全エクスポートを自動モック（何もしない vi.fn()）に置き換える。
vi.mock('../../hooks/useSelectionList.js');

// 【補足】下の vi.mock で差し替えるテーマと同じ値。期待値の比較用に型付きで持っておく。
const mockTheme = {
  text: { primary: 'COLOR_PRIMARY', secondary: 'COLOR_SECONDARY' },
  status: { success: 'COLOR_SUCCESS' },
} as typeof theme;

// 【補足】描画を act() で包むヘルパー。初回描画中に発生する状態更新（スクロール位置の調整など）を
// 反映させてから結果を返すため。`let rendered!:` の `!` は「後で必ず代入される」と型検査に伝える確定代入アサーション。
const renderSelectionList = (
  component: Parameters<typeof renderWithProviders>[0],
): ReturnType<typeof renderWithProviders> => {
  let rendered!: ReturnType<typeof renderWithProviders>;
  act(() => {
    rendered = renderWithProviders(component);
  });
  return rendered;
};

vi.mock('../../semantic-colors.js', () => ({
  theme: {
    text: { primary: 'COLOR_PRIMARY', secondary: 'COLOR_SECONDARY' },
    status: { success: 'COLOR_SUCCESS' },
  },
}));

describe('BaseSelectionList', () => {
  const mockOnSelect = vi.fn();
  const mockOnHighlight = vi.fn();
  const mockRenderItem = vi.fn();

  const items = [
    { value: 'A', label: 'Item A', key: 'A' },
    { value: 'B', label: 'Item B', disabled: true, key: 'B' },
    { value: 'C', label: 'Item C', key: 'C' },
  ];

  // Helper to render the component with default props
  //
  // 日本語
  // 既定の props でコンポーネントを描画する補助関数。
  const renderComponent = (
    props: Partial<
      BaseSelectionListProps<
        string,
        { value: string; label: string; disabled?: boolean; key: string }
      >
    > = {},
    activeIndex: number = 0,
  ) => {
    vi.mocked(useSelectionList).mockReturnValue({
      activeIndex,
      setActiveIndex: vi.fn(),
      selectIndex: vi.fn(),
    });

    mockRenderItem.mockImplementation(
      (
        item: { value: string; label: string; disabled?: boolean; key: string },
        context: RenderItemContext,
      ) => <Text color={context.titleColor}>{item.label}</Text>,
    );

    const defaultProps: BaseSelectionListProps<
      string,
      { value: string; label: string; disabled?: boolean; key: string }
    > = {
      items,
      onSelect: mockOnSelect,
      onHighlight: mockOnHighlight,
      renderItem: mockRenderItem,
      ...props,
    };

    return renderSelectionList(<BaseSelectionList {...defaultProps} />);
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Rendering and Structure', () => {
    it('should render all items using the renderItem prop', () => {
      const { lastFrame } = renderComponent();

      expect(lastFrame()).toContain('Item A');
      expect(lastFrame()).toContain('Item B');
      expect(lastFrame()).toContain('Item C');

      expect(mockRenderItem).toHaveBeenCalledTimes(3);
      expect(mockRenderItem).toHaveBeenCalledWith(items[0], expect.any(Object));
    });

    it('should render the selection indicator (› or space) and layout', () => {
      const { lastFrame } = renderComponent({}, 0);
      const output = lastFrame();

      // Use regex to assert the structure: Indicator + Whitespace + Number + Label
      //
      // 日本語
      // 印、空白、番号、ラベルの順に並ぶことを正規表現で検証する。
      expect(output).toMatch(/›\s+1\.\s+Item A/);
      expect(output).toMatch(/\s+2\.\s+Item B/);
      expect(output).toMatch(/\s+3\.\s+Item C/);
    });

    // 【補足】項目が 0 件でも例外にならず、何も描画しないこと。
    it('should handle an empty list gracefully', () => {
      const { lastFrame } = renderComponent({ items: [] });
      expect(mockRenderItem).not.toHaveBeenCalled();
      expect(lastFrame()).toBe('');
    });
  });

  describe('useSelectionList Integration', () => {
    it('should pass props correctly to useSelectionList', () => {
      const initialIndex = 1;
      const isFocused = false;
      const showNumbers = false;

      renderComponent({ initialIndex, isFocused, showNumbers });

      expect(useSelectionList).toHaveBeenCalledWith({
        items,
        initialIndex,
        onSelect: mockOnSelect,
        onHighlight: mockOnHighlight,
        isFocused,
        showNumbers,
      });
    });

    it('should use the activeIndex returned by the hook', () => {
      renderComponent({}, 2); // Active index is C （アクティブなのは項目 C）

      expect(mockRenderItem).toHaveBeenCalledWith(
        items[0],
        expect.objectContaining({ isSelected: false }),
      );
      expect(mockRenderItem).toHaveBeenCalledWith(
        items[2],
        expect.objectContaining({ isSelected: true }),
      );
    });
  });

  describe('Styling and Colors', () => {
    it('should apply success color to the selected item', () => {
      renderComponent({}, 0); // Item A selected （項目 A が選択中）

      // Check renderItem context colors against the mocked theme
      //
      // 日本語
      // renderItem のコンテキストが渡す色をモックテーマと照合する。
      expect(mockRenderItem).toHaveBeenCalledWith(
        items[0],
        expect.objectContaining({
          titleColor: mockTheme.status.success,
          numberColor: mockTheme.status.success,
          isSelected: true,
        }),
      );
    });

    it('should apply primary color to unselected, enabled items', () => {
      renderComponent({}, 0); // Item A selected, Item C unselected/enabled（項目 A が選択中。項目 C は有効で、選択されていない。）

      // Check renderItem context colors for Item C
      //
      // 日本語
      // 項目 C について renderItem のコンテキストの色を確認する。
      expect(mockRenderItem).toHaveBeenCalledWith(
        items[2],
        expect.objectContaining({
          titleColor: mockTheme.text.primary,
          numberColor: mockTheme.text.primary,
          isSelected: false,
        }),
      );
    });

    it('should apply secondary color to disabled items (when not selected)', () => {
      renderComponent({}, 0); // Item A selected, Item B disabled （項目 A が選択中、項目 B は無効）

      // Check renderItem context colors for Item B
      //
      // 日本語
      // 項目 B について renderItem のコンテキストの色を確認する。
      expect(mockRenderItem).toHaveBeenCalledWith(
        items[1],
        expect.objectContaining({
          titleColor: mockTheme.text.secondary,
          numberColor: mockTheme.text.secondary,
          isSelected: false,
        }),
      );
    });

    it('should apply success color to disabled items if they are selected', () => {
      // The component should visually reflect the selection even if the item is disabled.
      //
      // 日本語
      // 無効な項目でも、選択されていれば表示に反映すること。
      renderComponent({}, 1); // Item B (disabled) selected （無効な項目 B が選択中）

      // Check renderItem context colors for Item B
      //
      // 日本語
      // 項目 B について renderItem のコンテキストの色を確認する。
      expect(mockRenderItem).toHaveBeenCalledWith(
        items[1],
        expect.objectContaining({
          titleColor: mockTheme.status.success,
          numberColor: mockTheme.status.success,
          isSelected: true,
        }),
      );
    });
  });

  describe('Numbering (showNumbers)', () => {
    it('should show numbers by default with correct formatting', () => {
      const { lastFrame } = renderComponent();
      const output = lastFrame();

      expect(output).toContain('1.');
      expect(output).toContain('2.');
      expect(output).toContain('3.');
    });

    it('should hide numbers when showNumbers is false', () => {
      const { lastFrame } = renderComponent({ showNumbers: false });
      const output = lastFrame();

      expect(output).not.toContain('1.');
      expect(output).not.toContain('2.');
      expect(output).not.toContain('3.');
    });

    it('should apply correct padding for alignment in long lists', () => {
      const longList = Array.from({ length: 15 }, (_, i) => ({
        value: `Item ${i + 1}`,
        label: `Item ${i + 1}`,
        key: `Item ${i + 1}`,
      }));

      // We must increase maxItemsToShow (default 10) to see the 10th item and beyond
      //
      // 日本語
      // 10 番目以降の項目まで確認するために、maxItemsToShow を既定の 10 より大きくする必要がある。
      const { lastFrame } = renderComponent({
        items: longList,
        maxItemsToShow: 15,
      });
      const output = lastFrame();

      // Check formatting for single and double digits.
      // The implementation uses padStart, resulting in " 1." and "10.".
      //
      // 日本語
      // 1 桁と 2 桁の番号の書式を確認する。
      // 実装は padStart（左側を埋めて桁をそろえる）を使うので、" 1." と "10." になり縦位置がそろう。
      expect(output).toContain(' 1.');
      expect(output).toContain('10.');
    });

    it('should apply secondary color to numbers if showNumbers is false (internal logic check)', () => {
      renderComponent({ showNumbers: false }, 0);

      expect(mockRenderItem).toHaveBeenCalledWith(
        items[0],
        expect.objectContaining({
          isSelected: true,
          titleColor: mockTheme.status.success,
          numberColor: mockTheme.text.secondary,
        }),
      );
    });
  });

  // 【補足】maxItemsToShow 件だけを表示する「窓（window）」を、アクティブ行が常に窓の中に入るよう
  // スクロールさせる処理を検証する。窓の先頭位置（scrollOffset）はコンポーネント内部の状態。
  describe('Scrolling and Pagination (maxItemsToShow)', () => {
    const longList = Array.from({ length: 10 }, (_, i) => ({
      value: `Item ${i + 1}`,
      label: `Item ${i + 1}`,
      key: `Item ${i + 1}`,
    }));
    const MAX_ITEMS = 3;

    const renderScrollableList = (initialActiveIndex: number = 0) => {
      // Define the props used for the initial render and subsequent rerenders
      //
      // 日本語
      // 初回描画とその後の再描画で使用する props を定義する。
      const componentProps: BaseSelectionListProps<
        string,
        { value: string; label: string; key: string }
      > = {
        items: longList,
        maxItemsToShow: MAX_ITEMS,
        onSelect: mockOnSelect,
        onHighlight: mockOnHighlight,
        renderItem: mockRenderItem,
      };

      vi.mocked(useSelectionList).mockReturnValue({
        activeIndex: initialActiveIndex,
        setActiveIndex: vi.fn(),
        selectIndex: vi.fn(),
      });

      mockRenderItem.mockImplementation(
        (item: (typeof longList)[0], context: RenderItemContext) => (
          <Text color={context.titleColor}>{item.label}</Text>
        ),
      );

      const { rerender, lastFrame } = renderSelectionList(
        <BaseSelectionList {...componentProps} />,
      );

      // Function to simulate the activeIndex changing over time
      //
      // 日本語
      // 時間の経過に伴う activeIndex の変化を模擬する関数。
      // 【補足】手順: 1) フックのモック戻り値を新しい activeIndex に変更 → 2) 再描画 →
      // 3) 空の act で副作用（scrollOffset の更新）を流し切る → 4) 新しい行が表示されるまで waitFor で待つ。
      const updateActiveIndex = async (newIndex: number) => {
        vi.mocked(useSelectionList).mockReturnValue({
          activeIndex: newIndex,
          setActiveIndex: vi.fn(),
          selectIndex: vi.fn(),
        });

        await act(async () => {
          rerender(<BaseSelectionList {...componentProps} />);
        });
        await act(async () => {});

        await waitFor(() => {
          expect(lastFrame()).toContain(longList[newIndex]!.label);
        });
      };

      return { updateActiveIndex, lastFrame };
    };

    it('should only show maxItemsToShow items initially', () => {
      const { lastFrame } = renderScrollableList(0);
      const output = lastFrame();

      expect(output).toContain('Item 1');
      expect(output).toContain('Item 3');
      expect(output).not.toContain('Item 4');
    });

    it('should scroll up when activeIndex moves before the visible window', async () => {
      const { updateActiveIndex, lastFrame } = renderScrollableList(0);

      await updateActiveIndex(4);

      let output = lastFrame();
      expect(output).toContain('Item 3'); // Should see items 3, 4, 5 （項目 3, 4, 5 が見えるはず）
      expect(output).toContain('Item 5');
      expect(output).not.toContain('Item 2');

      // Now test scrolling up: move to index 1 (Item 2)
      // This should trigger scroll up to show items 2, 3, 4
      //
      // 日本語
      // 次に上方向のスクロールを試す: インデックス 1（項目 2）へ移動する。
      // これで上にスクロールし、項目 2, 3, 4 が表示されるはず。
      await updateActiveIndex(1);

      output = lastFrame();
      expect(output).toContain('Item 2');
      expect(output).toContain('Item 4');
      expect(output).not.toContain('Item 5'); // Item 5 should no longer be visible（項目 5 は表示されなくなること。）
    });

    it('should pin the scroll offset to the end if selection starts near the end', async () => {
      // List length 10. Max items 3. Active index 9 (last item).
      // Scroll offset should be 10 - 3 = 7.
      // Visible items: 8, 9, 10.
      //
      // 日本語
      // リスト長 10、最大表示 3 件、アクティブインデックス 9（最後の項目）。
      // スクロール位置は 10 - 3 = 7 になるはず。
      // 表示される項目: 8, 9, 10。
      const { lastFrame } = renderScrollableList(9);

      await waitFor(() => {
        const output = lastFrame();
        expect(output).toContain('Item 10');
        expect(output).toContain('Item 8');
        expect(output).not.toContain('Item 7');
      });
    });

    // 【補足】初期選択が末尾付近でも、最初のフレームから正しい位置を表示する（一瞬先頭が見えてから
    // 飛ぶ「ちらつき」がないこと）。waitFor を使わず初回の lastFrame() で確認している点が要。
    it('should show a high initial selection on the first frame', () => {
      const { lastFrame } = renderScrollableList(9);
      const output = lastFrame();

      expect(output).toContain('Item 10');
      expect(output).toContain('Item 8');
      expect(output).not.toMatch(/(^|\n)\s*1\. Item 1($|\n)/);
    });

    it('should handle dynamic scrolling through multiple activeIndex changes', async () => {
      const { updateActiveIndex, lastFrame } = renderScrollableList(0);

      expect(lastFrame()).toContain('Item 1');
      expect(lastFrame()).toContain('Item 3');

      // Scroll down gradually
      // 少しずつ下へスクロールする
      await updateActiveIndex(2); // Still within window （まだ窓の中）
      expect(lastFrame()).toContain('Item 1');

      await updateActiveIndex(3); // Should trigger scroll （ここでスクロールが起きるはず）
      let output = lastFrame();
      expect(output).toContain('Item 2');
      expect(output).toContain('Item 4');
      expect(output).not.toContain('Item 1');

      await updateActiveIndex(5); // Scroll further （さらにスクロール）
      // Wait for scrollOffset state to settle after the second jump
      // 2 回目のジャンプ後、scrollOffset の状態が落ち着くまで待つ
      await waitFor(() => {
        expect(lastFrame()).toContain('Item 6');
      });
      output = lastFrame();
      expect(output).toContain('Item 4');
      expect(output).toContain('Item 6');
      expect(output).not.toContain('Item 3');
    });

    it('should correctly identify the selected item within the visible window', () => {
      renderScrollableList(1); // activeIndex 1 = Item 2 （activeIndex 1 は項目 2）

      expect(mockRenderItem).toHaveBeenCalledTimes(MAX_ITEMS);

      expect(mockRenderItem).toHaveBeenCalledWith(
        expect.objectContaining({ value: 'Item 1' }),
        expect.objectContaining({ isSelected: false }),
      );

      expect(mockRenderItem).toHaveBeenCalledWith(
        expect.objectContaining({ value: 'Item 2' }),
        expect.objectContaining({ isSelected: true }),
      );
    });

    it('should correctly identify the selected item when scrolled (high index)', async () => {
      renderScrollableList(5);

      await waitFor(() => {
        // Item 6 (index 5) should be selected
        //
        // 日本語
        // 項目 6（インデックス 5）が選択されること。
        expect(mockRenderItem).toHaveBeenCalledWith(
          expect.objectContaining({ value: 'Item 6' }),
          expect.objectContaining({ isSelected: true }),
        );
      });

      // Item 4 (index 3) should not be selected
      //
      // 日本語
      // 項目 4（インデックス 3）は選択されないこと。
      expect(mockRenderItem).toHaveBeenCalledWith(
        expect.objectContaining({ value: 'Item 4' }),
        expect.objectContaining({ isSelected: false }),
      );
    });

    it('should handle maxItemsToShow larger than the list length', () => {
      // Test edge case where maxItemsToShow exceeds available items
      // maxItemsToShow が項目数を超える境界ケースを検証する
      const { lastFrame } = renderComponent(
        { items: longList, maxItemsToShow: 15 },
        0,
      );
      const output = lastFrame();

      // Should show all available items (10 items)
      //
      // 日本語
      // 利用可能な全 10 件の項目を表示すること。
      expect(output).toContain('Item 1');
      expect(output).toContain('Item 10');
      expect(mockRenderItem).toHaveBeenCalledTimes(10);
    });
  });

  // 【補足】showScrollArrows 有効時、リストの上下に ▲/▼ を表示する。続きがある方向は強調、
  // ない方向は薄く（dim）表示されるが、どちらも常に描画されて行数（レイアウト）が変わらない仕様。
  describe('Scroll Arrows (showScrollArrows)', () => {
    const longList = Array.from({ length: 10 }, (_, i) => ({
      value: `Item ${i + 1}`,
      label: `Item ${i + 1}`,
      key: `Item ${i + 1}`,
    }));
    const MAX_ITEMS = 3;

    it('should not show arrows by default', () => {
      const { lastFrame } = renderComponent({
        items: longList,
        maxItemsToShow: MAX_ITEMS,
      });
      const output = lastFrame();

      expect(output).not.toContain('▲');
      expect(output).not.toContain('▼');
    });

    it('should show arrows with correct colors when enabled (at the top)', async () => {
      const { lastFrame } = renderComponent(
        {
          items: longList,
          maxItemsToShow: MAX_ITEMS,
          showScrollArrows: true,
        },
        0,
      );

      await waitFor(() => {
        const output = lastFrame();
        // At the top, should show first 3 items
        // 先頭にいるので、最初の 3 件が表示されるはず
        expect(output).toContain('Item 1');
        expect(output).toContain('Item 3');
        expect(output).not.toContain('Item 4');
        // Both arrows should be visible
        // 両方の矢印が表示されるはず
        expect(output).toContain('▲');
        expect(output).toContain('▼');
      });
    });

    it('should show arrows and correct items when scrolled to the middle', async () => {
      const { lastFrame } = renderComponent(
        { items: longList, maxItemsToShow: MAX_ITEMS, showScrollArrows: true },
        5,
      );

      await waitFor(() => {
        const output = lastFrame();
        // After scrolling to middle, should see items around index 5
        // 中ほどまでスクロールした後は、インデックス 5 周辺の項目が見えるはず
        expect(output).toContain('Item 4');
        expect(output).toContain('Item 6');
        expect(output).not.toContain('Item 3');
        expect(output).not.toContain('Item 7');
        // Both scroll arrows should be visible
        // 上下両方のスクロール矢印が表示されるはず
        expect(output).toContain('▲');
        expect(output).toContain('▼');
      });
    });

    it('should show arrows and correct items when scrolled to the end', async () => {
      const { lastFrame } = renderComponent(
        { items: longList, maxItemsToShow: MAX_ITEMS, showScrollArrows: true },
        9,
      );

      await waitFor(() => {
        const output = lastFrame();
        // At the end, should show last 3 items
        // 末尾にいるので、最後の 3 件が表示されるはず
        expect(output).toContain('Item 8');
        expect(output).toContain('Item 10');
        expect(output).not.toContain('Item 7');
        // Both arrows should be visible
        // 両方の矢印が表示されるはず
        expect(output).toContain('▲');
        expect(output).toContain('▼');
      });
    });

    it('should show both arrows dimmed when list fits entirely', () => {
      const { lastFrame } = renderComponent({
        items,
        maxItemsToShow: 5,
        showScrollArrows: true,
      });

      const output = lastFrame();
      // Should show all items since maxItemsToShow > items.length
      // maxItemsToShow が項目数より大きいので、全項目が表示されるはず
      expect(output).toContain('Item A');
      expect(output).toContain('Item B');
      expect(output).toContain('Item C');
      // Both arrows should be visible but dimmed (this test doesn't need waitFor since no scrolling occurs)
      // 両方の矢印が薄く表示されるはず（スクロールが発生しないので waitFor は不要）
      expect(output).toContain('▲');
      expect(output).toContain('▼');
    });
  });
});
