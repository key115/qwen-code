import { describe, expect, it } from 'vitest';
import {
  DEFAULT_INLINE_ACTION_ITEMS,
  DEFAULT_SESSION_ACTION_ITEMS,
} from './WebShellSidebar';
import type {
  WebShellSidebarSessionActionItem,
  WebShellSidebarSessionInlineActionItem,
} from './WebShellSidebar';

// 【補足】このファイルの役割: WebShellSidebar.tsx のセッション行に出す操作ボタン（ピン留め・リネーム・
// 削除・アーカイブ等）が「行内ボタン（inline）」「… メニュー（dropdown）」「ホバー時の詳細（hover）」の
// どこに表示されるかの振り分けルールを、表（マトリクス）として検証するテスト。
// 実コンポーネントを描画せず、同じ判定ロジックを純粋関数 computeVisibility() に写して検証している。
// - items: 利用側（consumer）が有効にした操作の一覧
// - inlineItems: そのうち行内ボタンとして出したい操作の一覧
// 【補足】ALL_ITEMS は WebShellSidebar.tsx が既定で有効にする全操作。
const ALL_ITEMS = DEFAULT_SESSION_ACTION_ITEMS;

// 【補足】既定で行内ボタンにする操作の一覧（readonly 配列。Java の不変リストに近い）。
const DEFAULT_INLINE_ITEMS: readonly WebShellSidebarSessionInlineActionItem[] =
  DEFAULT_INLINE_ACTION_ITEMS;

/** Items that can never appear as inline buttons. （行内ボタンとしては決して表示されない操作） */
const DROPDOWN_ONLY_ITEMS: readonly WebShellSidebarSessionActionItem[] = [
  'archive',
  'group',
  'split',
];

// 【補足】computeVisibility() の戻り値。3 つの表示場所ごとの集合と、… メニューのトリガーボタンを出すかどうか。
interface VisibilityResult {
  inline: Set<WebShellSidebarSessionActionItem>;
  dropdown: Set<WebShellSidebarSessionActionItem>;
  hover: Set<WebShellSidebarSessionActionItem>;
  showDropdownTrigger: boolean;
}

/**
 * Pure computation mirroring the visibility logic in WebShellSidebar's
 * session-row render. Built-in capability conditions are assumed true
 * (this test covers the items × inlineItems matrix, not runtime state).
 *
 * 日本語
 * WebShellSidebar のセッション行描画にある表示判定ロジックを写した純粋関数。
 * 組み込みの機能条件（その操作が実行可能かなど）はすべて true とみなす
 * （このテストが対象とするのは items × inlineItems の組み合わせであり、実行時の状態ではない）。
 *
 * 【補足】判定の順序:
 * 1. items に含まれない操作はどこにも出さない
 * 2. 'details' は常にホバー表示
 * 3. DROPDOWN_ONLY_ITEMS（archive/group/split）は常にメニュー内
 * 4. inlineItems に含まれれば行内ボタン、それ以外はメニュー内
 * メニューに 1 件でもあれば … トリガーを表示する。
 * 【注意】実装側のロジックを変えた場合はこの関数も合わせて更新しないと、テストが実装と乖離する。
 */
function computeVisibility(
  items: readonly WebShellSidebarSessionActionItem[],
  inlineItems: readonly WebShellSidebarSessionInlineActionItem[],
): VisibilityResult {
  const itemSet = new Set(items);
  const inlineSet = new Set<WebShellSidebarSessionActionItem>(inlineItems);

  const inline = new Set<WebShellSidebarSessionActionItem>();
  const dropdown = new Set<WebShellSidebarSessionActionItem>();
  const hover = new Set<WebShellSidebarSessionActionItem>();

  for (const item of ALL_ITEMS) {
    if (!itemSet.has(item)) continue;

    if (item === 'details') {
      hover.add(item);
    } else if (DROPDOWN_ONLY_ITEMS.includes(item)) {
      dropdown.add(item);
    } else if (inlineSet.has(item as WebShellSidebarSessionInlineActionItem)) {
      inline.add(item);
    } else {
      dropdown.add(item);
    }
  }

  return {
    inline,
    dropdown,
    hover,
    showDropdownTrigger: dropdown.size > 0,
  };
}

// 【補足】利用側が何も設定しない既定状態の表示を検証する。
describe('session action visibility matrix', () => {
  describe('defaults (no consumer config)', () => {
    // 【補足】既定では行内ボタンは無く、details 以外の全操作がメニューに入ることを確認する。
    it('shows details on hover and all optional actions in the dropdown', () => {
      const { inline, dropdown, hover, showDropdownTrigger } =
        computeVisibility(ALL_ITEMS, DEFAULT_INLINE_ITEMS);

      expect(inline.size).toBe(0);
      expect([...dropdown].sort()).toEqual([
        'archive',
        'bindPr',
        'delete',
        'export',
        'group',
        'pin',
        'rename',
        'split',
      ]);
      expect([...hover]).toEqual(['details']);
      expect(showDropdownTrigger).toBe(true);
    });
  });

  // 【補足】items と inlineItems の組み合わせごとの振り分けを検証する。
  describe('items × inlineItems interaction', () => {
    // 【補足】inlineItems を空にすると、details 以外はすべてメニューに入る。
    it('inlineItems: [] — all items fall to dropdown', () => {
      const { inline, dropdown, showDropdownTrigger } = computeVisibility(
        ALL_ITEMS,
        [],
      );

      expect(inline.size).toBe(0);
      expect([...dropdown].sort()).toEqual(
        ALL_ITEMS.filter((item) => item !== 'details').sort(),
      );
      expect(showDropdownTrigger).toBe(true);
    });

    // 【補足】items を空にすると何も表示されず、… トリガーも隠れる（空メニューを開けるボタンを出さないため）。
    it('items: [] — nothing renders anywhere, trigger hidden', () => {
      const { inline, dropdown, showDropdownTrigger } = computeVisibility(
        [],
        DEFAULT_INLINE_ITEMS,
      );

      expect(inline.size).toBe(0);
      expect(dropdown.size).toBe(0);
      expect(showDropdownTrigger).toBe(false);
    });

    // 【補足】行内に出した操作はメニューから除かれる（同じ操作が 2 箇所に出て重複しない）。
    it('inlineItems: ["delete"] — delete inline only, not in dropdown', () => {
      const { inline, dropdown } = computeVisibility(ALL_ITEMS, ['delete']);

      expect(inline.has('delete')).toBe(true);
      expect(dropdown.has('delete')).toBe(false);
      expect([...inline].sort()).toEqual(['delete']);
      expect([...dropdown].sort()).toEqual([
        'archive',
        'bindPr',
        'export',
        'group',
        'pin',
        'rename',
        'split',
      ]);
    });

    // 【補足】行内指定されていない操作（pin）はメニューに回る。
    it('items: ["pin", "delete"], inlineItems: ["delete"] — pin falls to dropdown', () => {
      const { inline, dropdown } = computeVisibility(
        ['pin', 'delete'],
        ['delete'],
      );

      expect([...inline].sort()).toEqual(['delete']);
      expect([...dropdown].sort()).toEqual(['pin']);
    });

    // 【補足】details は items に含まれていても行内やメニューには入らず、ホバー表示のままになる。
    it('items: ["details", "group"] — details stays on hover', () => {
      const { inline, dropdown, hover, showDropdownTrigger } =
        computeVisibility(['details', 'group'], DEFAULT_INLINE_ITEMS);

      expect(inline.size).toBe(0);
      expect([...dropdown]).toEqual(['group']);
      expect([...hover]).toEqual(['details']);
      expect(showDropdownTrigger).toBe(true);
    });

    // 【補足】さまざまな設定の組み合わせについて、行内とメニューの両方に同じ操作が出ないという不変条件を確認する。
    // expect の第 2 引数は失敗時に表示されるメッセージで、どの設定で失敗したかを分かるようにしている。
    it('no item appears in both inline and dropdown simultaneously', () => {
      const configs: Array<{
        items: readonly WebShellSidebarSessionActionItem[];
        inlineItems: readonly WebShellSidebarSessionInlineActionItem[];
      }> = [
        { items: ALL_ITEMS, inlineItems: DEFAULT_INLINE_ITEMS },
        { items: ALL_ITEMS, inlineItems: [] },
        { items: ALL_ITEMS, inlineItems: ['pin', 'delete'] },
        { items: ALL_ITEMS, inlineItems: ['rename', 'export', 'delete'] },
        { items: ['delete', 'rename'], inlineItems: ['delete', 'rename'] },
        { items: ['pin', 'archive'], inlineItems: [] },
        { items: [], inlineItems: DEFAULT_INLINE_ITEMS },
      ];

      for (const config of configs) {
        const { inline, dropdown } = computeVisibility(
          config.items,
          config.inlineItems,
        );
        const overlap = [...inline].filter((item) => dropdown.has(item));
        expect(
          overlap,
          `overlap with config: ${JSON.stringify(config)}`,
        ).toEqual([]);
      }
    });
  });
});
