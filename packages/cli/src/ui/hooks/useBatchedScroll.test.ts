/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useBatchedScroll } from './useBatchedScroll.js';

// 【補足】このファイルの役割: useBatchedScroll フック（./useBatchedScroll.ts）の単体テスト。
// 【補足】useBatchedScroll は components/shared/VirtualizedList.tsx から呼ばれ、
// 「描画（render）が確定する前に、同じティック内で連続して行われたスクロール操作」の
// 位置を保留値（pending）として覚えておき、次の操作がその保留値を基準に計算できるようにする。
// 【補足】renderHook は React コンポーネントの外でフックを動かすための testing-library の関数。
// act() は state 更新や effect の実行を確定させてからアサーションするためのラッパー。

describe('useBatchedScroll', () => {
  // 【補足】保留値が無いときは、引数で渡した現在の scrollTop がそのまま返ることを確認する。
  it('returns the current scrollTop initially when no pending value is set', () => {
    const { result } = renderHook(() => useBatchedScroll(42));
    expect(result.current.getScrollTop()).toBe(42);
  });

  // 【補足】setPendingScrollTop 直後（再描画前）でも getScrollTop が保留値を返すこと。
  // これが無いと、1 フレーム内の連続スクロールが古い位置を基準に計算され、移動量が失われる。
  it('returns the pending value as soon as setPendingScrollTop is called within the same tick', () => {
    const { result } = renderHook(() => useBatchedScroll(10));
    act(() => {
      result.current.setPendingScrollTop(123);
    });
    expect(result.current.getScrollTop()).toBe(123);
  });

  it('clears the pending value after a commit, falling back to the latest currentScrollTop', () => {
    const { result, rerender } = renderHook(
      ({ scroll }: { scroll: number }) => useBatchedScroll(scroll),
      { initialProps: { scroll: 0 } },
    );
    act(() => {
      result.current.setPendingScrollTop(500);
    });
    expect(result.current.getScrollTop()).toBe(500);

    // Commit a new scrollTop: the layout effect must reset the pending value
    // so subsequent reads see the freshly-committed currentScrollTop.
    //
    // 日本語
    // 新しい scrollTop を確定（commit）させる。useLayoutEffect が保留値をリセットしなければ
    // ならず、以降の読み取りでは新しく確定した currentScrollTop が見えるべき。
    rerender({ scroll: 99 });
    expect(result.current.getScrollTop()).toBe(99);
  });

  // 【補足】返される関数が再描画をまたいで同一参照（useCallback で固定）であることを確認する。
  // 参照が毎回変わると、これらを依存配列に入れた useEffect/useCallback が無駄に再実行される。
  // toBe は Java の == に近い参照比較。
  it('keeps getScrollTop / setPendingScrollTop identity stable across rerenders', () => {
    const { result, rerender } = renderHook(
      ({ scroll }: { scroll: number }) => useBatchedScroll(scroll),
      { initialProps: { scroll: 0 } },
    );
    const firstGet = result.current.getScrollTop;
    const firstSet = result.current.setPendingScrollTop;
    rerender({ scroll: 1 });
    rerender({ scroll: 2 });
    expect(result.current.getScrollTop).toBe(firstGet);
    expect(result.current.setPendingScrollTop).toBe(firstSet);
  });
});
