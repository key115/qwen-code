/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useShellElapsedTime フック（useShellElapsedTime.ts）の単体テスト。
// このフックはシェルコマンド実行中の経過時間を返し、ShellToolMessage.tsx の「実行中 n 秒」表示に使われる。
// 実装は setInterval ではなく「次の秒の切り替わりまで」setTimeout を張り直す方式なので、
// その更新タイミング・非アクティブ時にタイマーを残さないこと・アクティブ化した瞬間の即時更新を検証する。
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '../../test-utils/render.js';
import { useShellElapsedTime } from './useShellElapsedTime.js';

describe('useShellElapsedTime', () => {
  // 【補足】偽タイマー（fake timers）で Date.now() と setTimeout を固定・手動で進められるようにする。
  // 実時間に依存しないので、テストが速く、結果も毎回同じになる。
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】開始時刻を基準に、経過秒数が 1 秒の境界ごとに増えることを確認する。
  // 1949ms 進めた時点ではまだ 1 秒、さらに 1ms 進めると 2 秒に変わる、という境界のぎりぎりを狙っている。
  // 【推測】境界が 2000ms ちょうどでないのは、renderHook や act の中で偽タイマーの時刻がわずかに進むため。
  // 最後に unmount 後のタイマー数が 0 であること＝クリーンアップで setTimeout が解除されることも確認する。
  it('ticks on whole-second boundaries using the stable start time', async () => {
    const startedAt = Date.now();
    const { result, unmount } = await renderHook(() =>
      useShellElapsedTime(startedAt, true),
    );

    expect(result.current.elapsedSeconds).toBe(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1949);
    });
    expect(result.current.elapsedSeconds).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(result.current.elapsedSeconds).toBe(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(result.current.elapsedSeconds).toBe(5);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】active=false（コマンドが実行中でない）ではタイマーを一切張らず、値も 0 を返すことを確認する。
  // 不要なタイマーが残ると無駄な再描画が続き、テスト終了後もタイマーがリークしてしまう。
  it('does not schedule updates while inactive', async () => {
    const { result, unmount } = await renderHook(() =>
      useShellElapsedTime(Date.now() - 5000, false),
    );

    expect(result.current).toEqual({ elapsedMs: 0, elapsedSeconds: 0 });
    expect(vi.getTimerCount()).toBe(0);
    unmount();
  });

  // 【補足】非アクティブ中に時間が経過したあと active=true に切り替えると、次の tick を待たずに
  // 即座に最新の経過時間（5 秒前開始 + 10 秒経過 = 15 秒）が反映されることを確認する。
  // これがないと、再開直後に古い経過時間が一瞬表示されてしまう。
  it('refreshes the current time immediately when becoming active', async () => {
    const startedAt = Date.now() - 5000;
    const { result, rerender, unmount } = await renderHook(
      ({ active }: { active: boolean }) =>
        useShellElapsedTime(startedAt, active),
      { initialProps: { active: false } },
    );

    vi.setSystemTime(Date.now() + 10_000);
    rerender({ active: true });

    expect(result.current.elapsedSeconds).toBe(15);
    unmount();
  });
});
