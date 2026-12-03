/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useAnimatedScrollbar } from './useAnimatedScrollbar.js';

// 【補足】このファイルの役割: useAnimatedScrollbar（useAnimatedScrollbar.ts）の単体テスト。
// このフックは VirtualizedList.tsx から使われ、スクロール直後だけスクロールバーを表示（isVisible=true）し、
// 一定時間（idleHideMs）操作が無ければ再び隠す。flashScrollbar() が「スクロールした」合図。
// vi.useFakeTimers() で setTimeout を偽の時計に置き換え、advanceTimersByTime で時間を手動で進めて
// 「何ミリ秒後に隠れるか」を境界値（999ms / 1000ms）まで正確に検証している。

describe('useAnimatedScrollbar', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】初回マウント時はスクロールしていないので非表示であること（画面表示直後にバーがちらつかない）。
  it('starts hidden so the bar does not flash on initial mount', () => {
    const { result } = renderHook(() => useAnimatedScrollbar());
    expect(result.current.isVisible).toBe(false);
  });

  // 【補足】flashScrollbar() を呼んだ直後（タイマーを進めずに）表示状態になることを確認。
  // act() は React の状態更新を確定させてから検証するためのラッパー。
  it('flashScrollbar() sets isVisible=true synchronously', () => {
    const { result } = renderHook(() => useAnimatedScrollbar());
    act(() => result.current.flashScrollbar());
    expect(result.current.isVisible).toBe(true);
  });

  // 【補足】idleHideMs=1000 のとき、999ms 時点では表示のまま、1000ms ちょうどで非表示になる境界を確認。
  it('hides again after the idle timeout', () => {
    const { result } = renderHook(() =>
      useAnimatedScrollbar({ idleHideMs: 1000 }),
    );
    act(() => result.current.flashScrollbar());
    expect(result.current.isVisible).toBe(true);

    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect(result.current.isVisible).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current.isVisible).toBe(false);
  });

  // 【補足】連続してスクロールした場合、前のタイマーが取り消されて計測し直される（デバウンス）ことを確認。
  // これが無いと、スクロール中なのに最初の flash から 1 秒でバーが消えてしまう。
  it('successive flashes reset the idle timer (no premature hide)', () => {
    const { result } = renderHook(() =>
      useAnimatedScrollbar({ idleHideMs: 1000 }),
    );
    act(() => result.current.flashScrollbar());
    act(() => {
      vi.advanceTimersByTime(800);
    });
    act(() => result.current.flashScrollbar());
    act(() => {
      vi.advanceTimersByTime(800);
    });
    // 1600ms total elapsed but timer was reset at 800ms; thumb still visible.
    // 合計 1600ms 経過したが、800ms 時点でタイマーがリセットされたのでつまみ（thumb）はまだ表示中。
    expect(result.current.isVisible).toBe(true);

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(result.current.isVisible).toBe(false);
  });

  // 【補足】idleHideMs が 0 以下なら自動で隠す機能自体を無効化し、表示し続けることを確認（常時表示の設定用）。
  it('idleHideMs<=0 disables the auto-hide (stays visible forever)', () => {
    const { result } = renderHook(() =>
      useAnimatedScrollbar({ idleHideMs: 0 }),
    );
    act(() => result.current.flashScrollbar());
    expect(result.current.isVisible).toBe(true);
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(result.current.isVisible).toBe(true);
  });

  it('cleans up the pending timer on unmount (no late state update)', () => {
    const { result, unmount } = renderHook(() =>
      useAnimatedScrollbar({ idleHideMs: 1000 }),
    );
    act(() => result.current.flashScrollbar());
    unmount();
    // After unmount the timer must not fire and try to update state;
    // vitest's fake timers will surface "Can't perform a React state
    // update on an unmounted component" warnings if it does.
    //
    // 日本語
    // アンマウント後はタイマーが発火して状態を更新しようとしてはならない。
    // もし発火すると、vitest の偽タイマー経由で「アンマウント済みコンポーネントの状態は更新できない」
    // という React の警告が表に出る。
    // 【補足】useEffect のクリーンアップで clearTimeout しているかの検証。
    expect(() => vi.advanceTimersByTime(2000)).not.toThrow();
  });
});
