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

// 【補足】このファイルの役割: usePasteExpansion.ts の単体テスト。
// このフックは InputPrompt.tsx（入力欄）で使われ、貼り付け直後 40 ミリ秒間（UNSAFE_PASTE_WINDOW_MS）に
// 押された Enter を「送信」ではなく「貼り付けられた改行」として扱うための判定を提供する。
// これがないと、改行を含むテキストを貼り付けた瞬間に意図せずプロンプトが送信されてしまう。
// フェイクタイマー（vi.useFakeTimers）で時間をミリ秒単位で進め、保護時間の境界を検証している。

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

  // 【補足】マークから 40 ミリ秒経過すると自動で解除され、通常の Enter（送信）に戻ること。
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

  // 【補足】保護時間中に再度貼り付けがあった場合、タイマーが延長（リセット）されること。
  // 大きな貼り付けは複数チャンクに分かれて届くため、最後のチャンクから 40 ミリ秒を数える必要がある。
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
