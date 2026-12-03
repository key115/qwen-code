/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '../../test-utils/render.js';
import { useHookElapsedTime } from './useHookElapsedTime.js';

// 【補足】このファイルの役割: ./useHookElapsedTime.ts の単体テスト。
// useHookElapsedTime(startedAt, endedAt) は、実行中のフック（hooks 機能のユーザー定義スクリプト）の
// 経過秒数を返す React フック。実行中は毎秒の境界（開始からちょうど n 秒）で再描画し、終了したら止まる。
// vi.useFakeTimers() で setTimeout と Date.now() を偽物に差し替え、時間を任意に進めて検証している。
// vi.getTimerCount() が 0 であることは「タイマーが残っていない（リークしていない）」ことの確認。

describe('useHookElapsedTime', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => vi.useRealTimers());

  // 【補足】開始時刻から測って「ちょうど n 秒」の境界で値が増えることを確認する。
  // renderHook は内部の waitUntilReady() で偽タイマーを 50ms 進めるため、マウント直後の時刻は開始 +50ms。
  // よって +1949ms（開始から 1999ms）ではまだ 1、+1ms（2000ms）でちょうど 2 に変わる。
  // 実装は「次の秒境界までの残り時間（1000 - elapsed % 1000）」で setTimeout を張り直すので、境界がずれない。
  it('ticks on second boundaries measured from the actual start', async () => {
    const { result, unmount } = await renderHook(() =>
      useHookElapsedTime(1_000_000, undefined),
    );
    expect(result.current).toBe(0);
    act(() => vi.advanceTimersByTime(1949));
    expect(result.current).toBe(1);
    act(() => vi.advanceTimersByTime(1));
    expect(result.current).toBe(2);
    // A delayed callback derives elapsed from timestamps rather than counting ticks.
    // コールバックが遅延しても、経過時間はタイマーの呼び出し回数と無関係にタイムスタンプから計算されます。
    vi.setSystemTime(1_010_000);
    act(() => vi.advanceTimersByTime(1000));
    expect(result.current).toBe(11);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】endedAt が渡されたら終了時刻で値が固定され（2 秒）、タイマーも止まることを確認する。
  // 完了後もしばらく UI に表示が残る（lingers）間、無駄な再描画や値の増加が起きないようにするため。
  it('freezes at the actual end and stops ticking while the UI lingers', async () => {
    const initialProps: { endedAt?: number } = {};
    const { result, rerender, unmount } = await renderHook(
      ({ endedAt }: { endedAt?: number }) =>
        useHookElapsedTime(1_000_000, endedAt),
      { initialProps },
    );
    act(() => vi.advanceTimersByTime(2100));
    rerender({ endedAt: 1_002_100 });
    expect(result.current).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
    act(() => vi.advanceTimersByTime(5000));
    expect(result.current).toBe(2);
    unmount();
  });

  // 【補足】表示対象のバッチ（同時に走ったフックのまとまり）を切り替えて startedAt が変わったら、
  // 次のタイマーを待たずにその場で新しい経過秒を返すことを確認する。
  it('immediately uses the selected batch start when switching batches', async () => {
    const { result, rerender, unmount } = await renderHook(
      ({ startedAt }: { startedAt: number }) =>
        useHookElapsedTime(startedAt, undefined),
      { initialProps: { startedAt: 990_000 } },
    );
    expect(result.current).toBe(10);
    rerender({ startedAt: 1_000_000 });
    expect(result.current).toBe(0);
    rerender({ startedAt: 990_000 });
    expect(result.current).toBe(10);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】表示するバッチがない（startedAt が undefined）なら undefined を返し、タイマーも作らない。
  it('does not start a timer without a displayed batch', async () => {
    const { result, unmount } = await renderHook(() =>
      useHookElapsedTime(undefined, undefined),
    );
    expect(result.current).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    unmount();
  });
});
