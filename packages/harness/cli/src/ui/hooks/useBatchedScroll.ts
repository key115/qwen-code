/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef, useLayoutEffect, useCallback } from 'react';

/**
 * A hook to manage batched scroll state updates.
 * It allows multiple scroll operations within the same tick to accumulate
 * by keeping track of a 'pending' state that resets after render.
 */
// スクロール状態の更新をまとめて扱うフック。
// 描画後にリセットする保留中の状態を保持し、同じティック内の複数のスクロール操作量を合算する。
// 【補足】このファイルの役割と使い方: components/shared/Scrollable.tsx と components/shared/VirtualizedList.tsx が使う。
// 例: 1 回の入力処理でスクロールが 2 回起きたとき、1 回目で setPendingScrollTop(10) し、2 回目は getScrollTop() で
// まだ描画に反映されていない 10 を基準に計算できる。これがないと、2 回目も描画前の古い値を基準にしてしまい、
// 1 回目のスクロール量が失われる。
export function useBatchedScroll(currentScrollTop: number) {
  const pendingScrollTopRef = useRef<number | null>(null);
  // We use a ref for currentScrollTop to allow getScrollTop to be stable
  // and not depend on the currentScrollTop value directly in its dependency array.
  // currentScrollTop を ref に保持することで、getScrollTop の依存配列に現在値を直接含めず、関数の参照を一定に保てる。
  const currentScrollTopRef = useRef(currentScrollTop);

  // 【補足】依存配列を省略した useLayoutEffect は毎回の描画のコミット直後に実行される。
  // 描画に反映された最新値を ref に入れ、保留中の値は不要になったのでクリアする。
  useLayoutEffect(() => {
    currentScrollTopRef.current = currentScrollTop;
    pendingScrollTopRef.current = null;
  });

  const getScrollTop = useCallback(
    () => pendingScrollTopRef.current ?? currentScrollTopRef.current,
    [],
  );

  const setPendingScrollTop = useCallback((newScrollTop: number) => {
    pendingScrollTopRef.current = newScrollTop;
  }, []);

  return { getScrollTop, setPendingScrollTop };
}
