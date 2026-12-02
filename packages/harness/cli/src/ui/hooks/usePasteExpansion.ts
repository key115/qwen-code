/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef } from 'react';

// Window during which an Enter following a paste is treated as a
// pasted newline rather than a submit. 40ms is faster than a typical human can
// go from pressing paste to pressing Enter.
// 貼り付け直後の Enter を送信ではなく貼り付けた改行として扱う時間。
// 40 ミリ秒は通常、人が貼り付け操作をしてから Enter を押すまでにかかる時間より短い。
const UNSAFE_PASTE_WINDOW_MS = 40;

export interface UsePasteExpansionReturn {
  /**
   * Synchronous check: returns true when inside the paste guard window.
   * Uses a ref so the value is available immediately in the same
   * React discreteUpdates batch — unlike useState, which defers until
   * the next render.
   */
  // 貼り付けの保護時間内かを同期的に調べ、該当すれば true を返す。
  // 更新が次の描画まで遅れる useState の代わりに ref を使い、同じ React の discreteUpdates バッチ内ですぐに値を読み取れるようにする。
  isRecentPaste: () => boolean;
  /** Marks a paste event; auto-clears after UNSAFE_PASTE_WINDOW_MS. */
  // 貼り付けの発生を記録し、UNSAFE_PASTE_WINDOW_MS の経過後に自動で解除する。
  markUnsafePaste: () => void;
}

/**
 * Owns the paste guard window for InputPrompt. When a paste event fires,
 * any Enter keypress within 40ms is converted to a newline instead of
 * triggering submission. This prevents accidental auto-submission when
 * the PASTE_END marker and the user's Enter arrive in the same stdin chunk
 * and are processed within a single React discreteUpdates batch.
 *
 * Uses useRef (not useState) so the guard is visible synchronously within
 * the same batch — state updates are deferred until the next render,
 * which is too late when paste + Enter land in one processKeysInBatch call.
 */
// InputPrompt で貼り付け直後の入力を保護する。
// 貼り付けから 40 ミリ秒以内の Enter は送信せず、改行に変換する。
// PASTE_END とユーザーが押した Enter が標準入力の同じチャンクに届き、React の discreteUpdates でまとめて処理された場合の意図しない自動送信を防ぐ。
// useRef なら同じバッチ内ですぐに保護状態を参照できる。
// useState の更新は次の描画まで遅れるため、processKeysInBatch の 1 回の呼び出しで貼り付けと Enter が処理される場合には間に合わない。
export function usePasteExpansion(): UsePasteExpansionReturn {
  const pasteTimeRef = useRef<number | null>(null);
  const pasteTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(
    () => () => {
      if (pasteTimeoutRef.current) {
        clearTimeout(pasteTimeoutRef.current);
        pasteTimeoutRef.current = null;
      }
    },
    [],
  );

  const markUnsafePaste = useCallback(() => {
    pasteTimeRef.current = Date.now();
    if (pasteTimeoutRef.current) {
      clearTimeout(pasteTimeoutRef.current);
    }
    pasteTimeoutRef.current = setTimeout(() => {
      pasteTimeRef.current = null;
      pasteTimeoutRef.current = null;
    }, UNSAFE_PASTE_WINDOW_MS);
  }, []);

  const isRecentPaste = useCallback(() => pasteTimeRef.current !== null, []);

  return { isRecentPaste, markUnsafePaste };
}
