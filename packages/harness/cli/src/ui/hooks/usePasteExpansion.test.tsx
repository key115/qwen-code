/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { renderHook } from '../../test-utils/render.js';
import { usePasteExpansion } from './usePasteExpansion.js';

describe('usePasteExpansion', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('initializes with no recent paste', async () => {
    const { result } = await renderHook(() => usePasteExpansion());
    expect(result.current.isRecentPaste()).toBe(false);
  });

  it('returns true when markUnsafePaste is called', async () => {
    const { result } = await renderHook(() => usePasteExpansion());
    act(() => {
      result.current.markUnsafePaste();
    });

    expect(result.current.isRecentPaste()).toBe(true);
  });

  it('auto-clears after the guard window', async () => {
    const { result } = await renderHook(() => usePasteExpansion());

    act(() => {
      result.current.markUnsafePaste();
    });
    expect(result.current.isRecentPaste()).toBe(true);

    act(() => {
      vi.advanceTimersByTime(40);
    });
    expect(result.current.isRecentPaste()).toBe(false);
  });

  it('resets the auto-clear timer on a second mark', async () => {
    const { result } = await renderHook(() => usePasteExpansion());

    act(() => {
      result.current.markUnsafePaste();
    });
    // 30ms elapses — still inside the window.
    // 30ミリ秒経過しました。
    // まだ有効期間内です。
    act(() => {
      vi.advanceTimersByTime(30);
    });
    expect(result.current.isRecentPaste()).toBe(true);

    // Re-mark restarts the 40ms window.
    // もう一度マークすると、40ミリ秒の有効期間が最初から始まります。
    act(() => {
      result.current.markUnsafePaste();
    });
    expect(result.current.isRecentPaste()).toBe(true);

    // 30ms after the second mark — would have cleared if timer hadn't reset.
    // 2回目のマークから30ミリ秒経過しました。
    // タイマーがリセットされていなければ、すでに状態は消えていたはずです。
    act(() => {
      vi.advanceTimersByTime(30);
    });
    expect(result.current.isRecentPaste()).toBe(true);

    // 10ms more reaches the new window's end.
    // さらに10ミリ秒で新しい有効期間の終端に達します。
    act(() => {
      vi.advanceTimersByTime(10);
    });
    expect(result.current.isRecentPaste()).toBe(false);
  });
});
