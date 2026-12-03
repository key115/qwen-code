/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * usePagination — Continuous-scroll pagination hook.
 *
 * Tracks a scroll offset that automatically adjusts when the selected
 * index moves outside the visible window. Used by ManagePlugins and
 * BrowseMarketplace for smooth list scrolling.
 */
// 連続スクロールでページを切り替えるフック。
// 選択した項目が表示領域を外れるとスクロール位置を自動で調整する。
// ManagePlugins と BrowseMarketplace が一覧を滑らかにスクロールするために使う。

import { useCallback, useMemo, useRef } from 'react';

// 【補足】このファイルの役割: ターミナル上の縦長リストで「最大 maxVisible 行だけ表示し、選択行が常に見えるよう
// 表示窓（window）をずらす」ためのフック。ページ単位で飛ぶのではなく 1 行ずつ追従する。
// 【注意: 実装との差異】上の説明では ManagePlugins と BrowseMarketplace が使うとあるが、現在の利用箇所は
// useInstalledPluginsController.ts のみ（ManagePlugins はこのコントローラ経由で間接的に使う）。
// 例: totalItems=10, maxVisible=5 で selectedIndex が 0→5 に移動すると、表示窓は [0,5) から [1,6) に動く。

const DEFAULT_MAX_VISIBLE = 5;

interface UsePaginationOptions {
  totalItems: number;
  maxVisible?: number;
  selectedIndex?: number;
}

export interface UsePaginationResult<T> {
  startIndex: number;
  endIndex: number;
  needsPagination: boolean;
  pageSize: number;
  /** Slice the full item array to the currently visible window. */
  // 項目配列から現在の表示領域に対応する部分を取り出す。
  getVisibleItems: (items: T[]) => T[];
  /** Convert a visible-window index to the actual array index. */
  // 表示領域内の位置を、配列全体でのインデックスに変換する。
  toActualIndex: (visibleIndex: number) => number;
  /** Whether the given actual index is currently visible. */
  // 指定した配列上のインデックスが現在見えているかどうか。
  isVisible: (actualIndex: number) => boolean;
  /** Clamp and apply a new selection index. */
  // 新しい選択位置を範囲内に収めて適用する。
  handleSelectionChange: (
    newIndex: number,
    setSelectedIndex: (index: number) => void,
  ) => void;
  /** Scroll position info for rendering scroll indicators. */
  // スクロール可能な方向の印を描画するための現在位置の情報。
  scrollPosition: {
    current: number;
    total: number;
    canScrollUp: boolean;
    canScrollDown: boolean;
  };
}

export function usePagination<T>({
  totalItems,
  maxVisible = DEFAULT_MAX_VISIBLE,
  selectedIndex = 0,
}: UsePaginationOptions): UsePaginationResult<T> {
  const needsPagination = totalItems > maxVisible;
  // 【補足】前回のスクロール位置を覚えておく。位置は「選択行が窓から出たときだけ」動かしたいので、
  // 前回値との比較が必要になる。useRef なので値の更新自体は再描画を起こさない。
  const scrollOffsetRef = useRef(0);

  // Compute scroll offset to keep selectedIndex visible
  // selectedIndex が見えるようにスクロール位置を求める。
  const scrollOffset = useMemo(() => {
    if (!needsPagination) return 0;

    const prevOffset = scrollOffsetRef.current;

    // Selected above visible window → scroll up
    // 選択項目が表示領域より上なら上にスクロールする。
    if (selectedIndex < prevOffset) {
      scrollOffsetRef.current = selectedIndex;
      return selectedIndex;
    }

    // Selected below visible window → scroll down
    // 選択項目が表示領域より下なら下にスクロールする。
    if (selectedIndex >= prevOffset + maxVisible) {
      const newOffset = selectedIndex - maxVisible + 1;
      scrollOffsetRef.current = newOffset;
      return newOffset;
    }

    // Within window — keep current offset, but clamp to valid range
    // 選択項目が表示範囲内なら現在の位置を維持し、有効な範囲内に収める。
    const maxOffset = Math.max(0, totalItems - maxVisible);
    const clamped = Math.min(prevOffset, maxOffset);
    scrollOffsetRef.current = clamped;
    return clamped;
  }, [selectedIndex, maxVisible, needsPagination, totalItems]);

  const startIndex = scrollOffset;
  const endIndex = Math.min(scrollOffset + maxVisible, totalItems);

  const getVisibleItems = useCallback(
    (items: T[]): T[] => {
      if (!needsPagination) return items;
      return items.slice(startIndex, endIndex);
    },
    [needsPagination, startIndex, endIndex],
  );

  const toActualIndex = useCallback(
    (visibleIndex: number): number => startIndex + visibleIndex,
    [startIndex],
  );

  const isVisible = useCallback(
    (actualIndex: number): boolean =>
      actualIndex >= startIndex && actualIndex < endIndex,
    [startIndex, endIndex],
  );

  // 【補足】上下キー移動などで範囲外（-1 や totalItems）になった選択位置を 0〜totalItems-1 に丸めてから反映する。
  const handleSelectionChange = useCallback(
    (newIndex: number, setSelectedIndex: (index: number) => void) => {
      const clamped = Math.max(0, Math.min(newIndex, totalItems - 1));
      setSelectedIndex(clamped);
    },
    [totalItems],
  );

  return {
    startIndex,
    endIndex,
    needsPagination,
    pageSize: maxVisible,
    getVisibleItems,
    toActualIndex,
    isVisible,
    handleSelectionChange,
    scrollPosition: {
      current: selectedIndex + 1,
      total: totalItems,
      canScrollUp: scrollOffset > 0,
      canScrollDown: scrollOffset + maxVisible < totalItems,
    },
  };
}
