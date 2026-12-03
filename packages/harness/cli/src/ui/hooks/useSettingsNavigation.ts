/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo, useReducer, useCallback } from 'react';
import { calculateCenteredWindow } from '../utils/calculateCenteredWindow.js';

// 【補足】このファイルの役割: 設定画面などの「縦に長い一覧」で、上下キーによるカーソル移動と
// 表示範囲（スクロール位置）を管理するフック。呼び出し元: ui/components/shared/SettingsListPanel.tsx。
// カーソル位置を配列の位置（index）ではなく項目の key で覚えるのが特徴で、
// 検索で一覧が絞り込まれても同じ項目にカーソルを残せる。
// maxItemsToShow は一度に画面に表示する行数で、windowStart は表示範囲の先頭位置。
export interface UseSettingsNavigationProps {
  items: Array<{ key: string }>;
  maxItemsToShow: number;
  /** Optional key to focus initially. Falls back to first item if not found. */
  // 最初にフォーカスする任意のキー。
  // 見つからなければ先頭の項目を使う。
  initialActiveKey?: string;
}

// 【補足】activeItemKey: カーソルがある項目の key（一覧が空なら null）。windowStart: 表示範囲の先頭位置。
type NavState = {
  activeItemKey: string | null;
  windowStart: number;
};

type NavAction =
  | { type: 'MOVE_UP' }
  | { type: 'MOVE_DOWN' }
  | { type: 'RESET_TO_KEY'; key: string | null };

// 【補足】items と maxItemsToShow を閉じ込めた（クロージャーで保持した）reducer を作るファクトリー関数。
// reducer は state と action しか受け取れないため、現在の一覧を参照できるようにこの形にしている。
// 下の useMemo で items が変わるたびに作り直され、React は useReducer に最後に渡された reducer を使う。
// calculateCenteredWindow は、カーソル行ができるだけ表示範囲の中央に来るような先頭位置を計算する。
function createNavReducer(
  items: Array<{ key: string }>,
  maxItemsToShow: number,
) {
  return function navReducer(state: NavState, action: NavAction): NavState {
    if (items.length === 0) return state;

    const currentIndex = items.findIndex((i) => i.key === state.activeItemKey);
    const activeIndex = currentIndex !== -1 ? currentIndex : 0;

    switch (action.type) {
      case 'MOVE_UP': {
        // Hard-stop at top (no wrapping)
        // 上端で止め、反対側には折り返さない。
        const newIndex = activeIndex > 0 ? activeIndex - 1 : 0;
        // A move that goes nowhere must not rewrite the active key: when the
        // active item is filtered out, `activeIndex` is a display fallback, and
        // committing it here would silently discard the real selection.
        // 移動できない場合は有効なキーを書き換えない。
        // 選択した項目が絞り込みで隠れていると activeIndex は表示だけの代替位置なので、ここで確定すると元の選択が黙って失われる。
        if (newIndex === activeIndex) return state;
        return {
          activeItemKey: items[newIndex].key,
          windowStart: calculateCenteredWindow(
            newIndex,
            items.length,
            maxItemsToShow,
          ),
        };
      }
      case 'MOVE_DOWN': {
        // Hard-stop at bottom (no wrapping)
        // 下端で止め、反対側には折り返さない。
        const newIndex =
          activeIndex < items.length - 1 ? activeIndex + 1 : activeIndex;
        if (newIndex === activeIndex) return state;
        return {
          activeItemKey: items[newIndex].key,
          windowStart: calculateCenteredWindow(
            newIndex,
            items.length,
            maxItemsToShow,
          ),
        };
      }
      // 【補足】外部から指定した key にカーソルを移す（例: 検索欄の内容が変わったとき）。
      // key が null、または一覧に存在しなければ何もしない。
      case 'RESET_TO_KEY': {
        const targetKey = action.key;
        if (!targetKey) return state;
        const idx = items.findIndex((i) => i.key === targetKey);
        if (idx === -1) return state;
        return {
          activeItemKey: targetKey,
          windowStart: calculateCenteredWindow(
            idx,
            items.length,
            maxItemsToShow,
          ),
        };
      }
      default: {
        return state;
      }
    }
  };
}

// 【補足】戻り値: activeItemKey（カーソル項目の key）、activeIndex（現在の一覧での位置）、windowStart（表示範囲の先頭）、
// moveUp / moveDown / resetToKey（カーソル操作関数）。キー入力の受け付け自体は呼び出し側が行い、これらの関数を呼ぶ。
export function useSettingsNavigation({
  items,
  maxItemsToShow,
  initialActiveKey,
}: UseSettingsNavigationProps) {
  const reducer = useMemo(
    () => createNavReducer(items, maxItemsToShow),
    [items, maxItemsToShow],
  );

  // Resolve initial active key: prefer provided key, fall back to first item
  // 初期の選択キーを決める。
  // 指定されたキーを優先し、なければ最初の項目を使う。
  const resolvedInitialKey = useMemo(() => {
    if (initialActiveKey && items.some((i) => i.key === initialActiveKey)) {
      return initialActiveKey;
    }
    return items[0]?.key ?? null;
  }, [initialActiveKey, items]);

  const [state, dispatch] = useReducer(reducer, {
    activeItemKey: resolvedInitialKey,
    windowStart: 0,
  });

  // Retain the proper highlighting when items change (e.g. search)
  // 検索などで項目が変わっても正しい項目の強調表示を保つ。
  const activeIndex = useMemo(() => {
    if (items.length === 0) return 0;
    const idx = items.findIndex((i) => i.key === state.activeItemKey);
    return idx !== -1 ? idx : 0;
  }, [items, state.activeItemKey]);

  // 【補足】state.windowStart は使わず、毎回 activeIndex から計算し直している。
  // 絞り込みで一覧が変わった直後でも、表示範囲が現在の一覧に対して正しくなるようにするため。
  const windowStart = useMemo(
    () => calculateCenteredWindow(activeIndex, items.length, maxItemsToShow),
    [activeIndex, items.length, maxItemsToShow],
  );

  const moveUp = useCallback(() => dispatch({ type: 'MOVE_UP' }), []);
  const moveDown = useCallback(() => dispatch({ type: 'MOVE_DOWN' }), []);
  const resetToKey = useCallback(
    (key: string | null) => dispatch({ type: 'RESET_TO_KEY', key }),
    [],
  );

  return {
    activeItemKey: state.activeItemKey,
    activeIndex,
    windowStart,
    moveUp,
    moveDown,
    resetToKey,
  };
}
