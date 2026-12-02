/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useCallback, useRef } from 'react';
import { cpLen } from '../utils/textUtils.js';

interface UseInputHistoryProps {
  userMessages: readonly string[];
  onSubmit: (value: string) => void;
  isActive: boolean;
  currentQuery: string; // Renamed from query to avoid confusion（混同を避けるため query から改名した。）
  currentCursorOffset: number;
  onChange: (value: string, cursorPosition?: 'start' | 'end' | number) => void;
}

export interface UseInputHistoryReturn {
  handleSubmit: (value: string) => void;
  navigateUp: () => boolean;
  navigateDown: () => boolean;
  isNavigatingHistory: boolean;
  resetHistoryNav: () => void;
}

export function useInputHistory({
  userMessages,
  onSubmit,
  isActive,
  currentQuery,
  currentCursorOffset,
  onChange,
}: UseInputHistoryProps): UseInputHistoryReturn {
  const [historyIndex, setHistoryIndex] = useState<number>(-1);
  // Ref companion for historyIndex — used inside callbacks so we always read
  // the synchronous, up-to-date value instead of a stale closure capture.
  // historyIndex に対応する参照をコールバック内で使い、クロージャが捕捉した古い値ではなく、その時点の最新値を同期的に読む。
  const historyIndexRef = useRef<number>(-1);

  // Refs for currentQuery / currentCursorOffset so navigateTo never reads
  // stale values from the closure (the classic React hooks stale-closure bug).
  // currentQuery と currentCursorOffset の参照。
  // React フックのクロージャに古い値が残っても、navigateTo がそれらを使わないようにする。
  const currentQueryRef = useRef(currentQuery);
  currentQueryRef.current = currentQuery;
  const currentCursorOffsetRef = useRef(currentCursorOffset);
  currentCursorOffsetRef.current = currentCursorOffset;

  // previousHistoryIndexRef tracks the index we occupied *immediately before* the current historyIndex.
  // This allows us to detect when we are "returning" to a level we just left.
  // previousHistoryIndexRef には現在の historyIndex の直前にいた位置を記録する。
  // 移動元の位置に戻る操作かどうかを判別できる。
  const previousHistoryIndexRef = useRef<number | undefined>(undefined);

  // Cache stores text and cursor offset for each history index level.
  // Level -1 is the current unsubmitted prompt.
  // 履歴内の位置ごとにテキストとカーソルの位置をキャッシュする。
  // -1 は現在の未送信プロンプト。
  const historyCacheRef = useRef<
    Record<number, { text: string; offset: number }>
  >({});

  const resetHistoryNav = useCallback(() => {
    setHistoryIndex(-1);
    historyIndexRef.current = -1;
    previousHistoryIndexRef.current = undefined;
    historyCacheRef.current = {};
  }, []);

  const handleSubmit = useCallback(
    (value: string) => {
      const trimmedValue = value.trim();
      if (trimmedValue) {
        onSubmit(trimmedValue); // Parent handles clearing the query（入力の消去は親が行う。）
      }
      resetHistoryNav();
    },
    [onSubmit, resetHistoryNav],
  );

  const navigateTo = useCallback(
    (nextIndex: number, defaultCursor: 'start' | 'end') => {
      const prevIndexBeforeMove = historyIndexRef.current;

      // 1. Save current state to cache before moving — read from refs for
      // always-fresh values (avoids the classic stale-closure problem).
      // 1. 移動前の状態をキャッシュする。
      // 古いクロージャの値を避けるため、常に最新の参照から読む。
      historyCacheRef.current[prevIndexBeforeMove] = {
        text: currentQueryRef.current,
        offset: currentCursorOffsetRef.current,
      };

      // 2. Update index (both state and ref)
      // 2. 状態と参照の両方でインデックスを更新する。
      setHistoryIndex(nextIndex);
      historyIndexRef.current = nextIndex;

      // 3. Restore next state
      // 3. 移動先の状態を復元する。
      const saved = historyCacheRef.current[nextIndex];

      // We robustly restore the cursor position IF:
      // 1. We are returning to the compose prompt (-1)
      // 2. OR we are returning to the level we occupied *just before* the current one.
      // AND in both cases, the cursor was not at the very first or last character.
      // 入力中のプロンプト（-1）または現在地の直前にいた位置に戻り、かつカーソルが先頭にも末尾にもなかった場合に、保存したカーソル位置を復元する。
      const isReturningToPrevious =
        nextIndex === -1 || nextIndex === previousHistoryIndexRef.current;

      if (
        isReturningToPrevious &&
        saved &&
        saved.offset > 0 &&
        saved.offset < cpLen(saved.text)
      ) {
        onChange(saved.text, saved.offset);
      } else if (nextIndex === -1) {
        onChange(saved ? saved.text : '', defaultCursor);
      } else {
        // For regular history browsing, use default cursor position.
        // 通常の履歴の閲覧では既定のカーソル位置を使う。
        if (saved) {
          onChange(saved.text, defaultCursor);
        } else {
          const newValue = userMessages[userMessages.length - 1 - nextIndex];
          onChange(newValue, defaultCursor);
        }
      }

      // Record the level we just came from for the next navigation
      // 次の移動で参照できるよう、今回の移動元の位置を記録する。
      previousHistoryIndexRef.current = prevIndexBeforeMove;
    },
    [userMessages, onChange],
  );

  const navigateUp = useCallback(() => {
    if (!isActive) return false;
    if (userMessages.length === 0) return false;

    if (historyIndexRef.current < userMessages.length - 1) {
      navigateTo(historyIndexRef.current + 1, 'end');
      return true;
    }
    return false;
  }, [userMessages, isActive, navigateTo]);

  const navigateDown = useCallback(() => {
    if (!isActive) return false;
    if (historyIndexRef.current === -1) return false; // Not currently navigating history（現在は履歴をたどっていない。）

    navigateTo(historyIndexRef.current - 1, 'end');
    return true;
  }, [isActive, navigateTo]);

  return {
    handleSubmit,
    navigateUp,
    navigateDown,
    isNavigatingHistory: historyIndex >= 0,
    resetHistoryNav,
  };
}
