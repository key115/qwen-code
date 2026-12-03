/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useTimer } from './useTimer.js';

// 【補足】このファイルの役割: useTimer.ts（応答待ち中の「経過秒数」表示に使う実時間タイマーフック）
// の単体テスト。useLoadingIndicator.ts / useAgentStreamingState.ts などがこのフックの戻り値を
// そのまま画面に表示するため、加算・リセット・一時停止の挙動がずれると表示がおかしくなる。
// vi.useFakeTimers() で setInterval と時計（Date / performance.now）を偽物にし、
// vi.advanceTimersByTime(ms) で時間を任意に進めて結果を確定的に検証している。
// renderHook はコンポーネントなしでフックを実行するテスト用ヘルパー、rerender は引数（props）を
// 変えて再レンダーさせるもの。act() は状態更新を反映させてから検証するためのラッパー。
describe('useTimer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】初期値は 0 秒。
  it('should initialize with 0', () => {
    const { result } = renderHook(() => useTimer(false, 0));
    expect(result.current).toBe(0);
  });

  // 【補足】isActive=false の間は時間が進んでも加算されない。
  it('should not increment time if isActive is false', () => {
    const { result } = renderHook(() => useTimer(false, 0));
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(result.current).toBe(0);
  });

  // 【補足】有効中は経過時間が秒単位で増える（1 秒 → 1、さらに 2 秒 → 3）。
  it('should increment time every second if isActive is true', () => {
    const { result } = renderHook(() => useTimer(true, 0));
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current).toBe(1);
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(result.current).toBe(3);
  });

  // 【補足】表示は小数 1 桁なので、0.5 秒経過時は 0.5 を返す（整数秒に切り捨てない）。
  it('should report sub-second wall-clock time while active', () => {
    const { result } = renderHook(() => useTimer(true, 0));
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(result.current).toBe(0.5);
  });

  // 【補足】システム時刻を過去（1970 年）に戻しても経過時間が巻き戻らないこと。
  // 実装が Date.now() ではなく単調増加時計 performance.now() を使っていることの確認。
  it('should keep timing stable if the system clock moves backward', () => {
    const { result } = renderHook(() => useTimer(true, 0));

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current).toBe(1);

    act(() => {
      vi.setSystemTime(new Date(0));
      vi.advanceTimersByTime(1000);
    });
    expect(result.current).toBe(2);
  });

  // 【補足】無効 → 有効に切り替わった時点で 0 から計測が始まること。
  it('should reset to 0 and start incrementing when isActive becomes true from false', () => {
    const { result, rerender } = renderHook(
      ({ isActive, resetKey }) => useTimer(isActive, resetKey),
      { initialProps: { isActive: false, resetKey: 0 } },
    );
    expect(result.current).toBe(0);

    rerender({ isActive: true, resetKey: 0 });
    expect(result.current).toBe(0); // Should reset to 0 upon becoming active （有効化された瞬間に 0 へリセットされるはず）

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current).toBe(1);
  });

  // 【補足】有効中に resetKey が変わると 0 に戻って計測をやり直すこと
  // （呼び出し側は新しい応答が始まるたびにキーを変えてタイマーをリセットする）。
  it('should reset to 0 when resetKey changes while active', () => {
    const { result, rerender } = renderHook(
      ({ isActive, resetKey }) => useTimer(isActive, resetKey),
      { initialProps: { isActive: true, resetKey: 0 } },
    );
    act(() => {
      vi.advanceTimersByTime(3000); // 3s （3 秒）
    });
    expect(result.current).toBe(3);

    rerender({ isActive: true, resetKey: 1 }); // Change resetKey （resetKey を変更）
    expect(result.current).toBe(0); // Should reset to 0 （0 に戻るはず）

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current).toBe(1); // Starts incrementing from 0 （0 から再び加算が始まる）
  });

  // 【補足】無効中は resetKey が変わっても 0 のまま。
  it('should be 0 if isActive is false, regardless of resetKey changes', () => {
    const { result, rerender } = renderHook(
      ({ isActive, resetKey }) => useTimer(isActive, resetKey),
      { initialProps: { isActive: false, resetKey: 0 } },
    );
    expect(result.current).toBe(0);

    rerender({ isActive: false, resetKey: 1 });
    expect(result.current).toBe(0);
  });

  // 【補足】アンマウント時に clearInterval が呼ばれ、タイマーが残らない（メモリリーク・無駄な更新防止）。
  it('should clear timer on unmount', () => {
    const { unmount } = renderHook(() => useTimer(true, 0));
    const clearIntervalSpy = vi.spyOn(global, 'clearInterval');
    unmount();
    expect(clearIntervalSpy).toHaveBeenCalledOnce();
  });

  // 【補足】無効化しても直前の経過時間は表示用に保持され、再度有効化すると 0 から数え直すこと。
  it('should preserve elapsedTime when isActive becomes false, and reset to 0 when it becomes active again', () => {
    const { result, rerender } = renderHook(
      ({ isActive, resetKey }) => useTimer(isActive, resetKey),
      { initialProps: { isActive: true, resetKey: 0 } },
    );

    act(() => {
      vi.advanceTimersByTime(3000); // Advance to 3 seconds （3 秒まで進める）
    });
    expect(result.current).toBe(3);

    rerender({ isActive: false, resetKey: 0 });
    expect(result.current).toBe(3); // Time should be preserved when timer becomes inactive（タイマーを無効にしたときも経過時間が保持されるはずです。）

    // Now make it active again, it should reset to 0
    // 再び有効化すると 0 にリセットされるはず
    rerender({ isActive: true, resetKey: 0 });
    expect(result.current).toBe(0);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current).toBe(1);
  });

  // 【補足】isPaused=true（例: ユーザーの承認待ち）中は値を保持したまま止まり、
  // 再開すると続きから加算されること（2 秒 → 停止中 5 秒経過しても 2 → 再開 1 秒で 3）。
  it('should pause elapsedTime without resetting when isPaused is true', () => {
    const { result, rerender } = renderHook(
      ({ isPaused }) => useTimer(true, 0, isPaused),
      { initialProps: { isPaused: false } },
    );

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(result.current).toBe(2);

    rerender({ isPaused: true });
    expect(result.current).toBe(2);

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(result.current).toBe(2);

    rerender({ isPaused: false });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current).toBe(3);
  });

  // 【補足】一時停止中でも resetKey が変われば 0 に戻り、停止中は増えず、再開後に 0 から加算されること。
  it('should reset while paused when resetKey changes', () => {
    const { result, rerender } = renderHook(
      ({ resetKey, isPaused }) => useTimer(true, resetKey, isPaused),
      { initialProps: { resetKey: 0, isPaused: false } },
    );

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current).toBe(1);

    rerender({ resetKey: 0, isPaused: true });
    rerender({ resetKey: 1, isPaused: true });
    expect(result.current).toBe(0);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current).toBe(0);

    rerender({ resetKey: 1, isPaused: false });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(result.current).toBe(0.5);
  });

  // 【補足】停止・再開を複数回繰り返しても、動いていた区間の時間だけが正しく累積されること
  // （1 + 0.5 + 0.5 = 2 秒）。
  it('should accumulate elapsedTime across multiple pause and resume cycles', () => {
    const { result, rerender } = renderHook(
      ({ isPaused }) => useTimer(true, 0, isPaused),
      { initialProps: { isPaused: false } },
    );

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current).toBe(1);

    rerender({ isPaused: true });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current).toBe(1);

    rerender({ isPaused: false });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(result.current).toBe(1.5);

    rerender({ isPaused: true });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current).toBe(1.5);

    rerender({ isPaused: false });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(result.current).toBe(2);
  });
});
