/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 入力欄で ↑/↓ キーを押したときに、過去のユーザー入力（プロンプト）を
// 順にたどって入力欄に呼び出す「入力履歴ナビゲーション」を実装するフック（シェルの履歴機能に相当）。
// historyIndex は「最新から何件さかのぼったか」（-1 は履歴をたどっていない状態）。
// 履歴をたどり始める直前の入力内容を originalQueryBeforeNav に退避し、↓ で最後まで戻ったら復元する。
// 主な呼び出し元: ui/components/InputPrompt.tsx（ui/opentui/input-history.ts はこのフックをフレームワーク非依存に移植したもの）。
// userMessages は古い順の配列で、`userMessages.length - 1 - index` で新しい方から参照している。
import { useState, useCallback } from 'react';

interface UseInputHistoryProps {
  userMessages: readonly string[];
  onSubmit: (value: string) => void;
  isActive: boolean;
  currentQuery: string; // Renamed from query to avoid confusion（混同を避けるため query から改名した。）
  onChange: (value: string) => void;
}

export interface UseInputHistoryReturn {
  handleSubmit: (value: string) => void;
  navigateUp: () => boolean;
  navigateDown: () => boolean;
  resetHistoryNav: () => void;
}

export function useInputHistory({
  userMessages,
  onSubmit,
  isActive,
  currentQuery,
  onChange,
}: UseInputHistoryProps): UseInputHistoryReturn {
  const [historyIndex, setHistoryIndex] = useState<number>(-1);
  const [originalQueryBeforeNav, setOriginalQueryBeforeNav] =
    useState<string>('');

  const resetHistoryNav = useCallback(() => {
    setHistoryIndex(-1);
    setOriginalQueryBeforeNav('');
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

  const navigateUp = useCallback(() => {
    if (!isActive) return false;
    if (userMessages.length === 0) return false;

    let nextIndex = historyIndex;
    if (historyIndex === -1) {
      // Store the current query from the parent before navigating
      // 移動を始める前に、親から受け取った現在の入力内容を保存する。
      setOriginalQueryBeforeNav(currentQuery);
      nextIndex = 0;
    } else if (historyIndex < userMessages.length - 1) {
      nextIndex = historyIndex + 1;
    } else {
      return false; // Already at the oldest message （既に最も古いメッセージにいる）
    }

    if (nextIndex !== historyIndex) {
      setHistoryIndex(nextIndex);
      const newValue = userMessages[userMessages.length - 1 - nextIndex];
      onChange(newValue);
      return true;
    }
    return false;
  }, [
    historyIndex,
    setHistoryIndex,
    onChange,
    userMessages,
    isActive,
    currentQuery, // Use currentQuery from props （props の currentQuery を使う）
    setOriginalQueryBeforeNav,
  ]);

  // 【補足】navigateUp / navigateDown は、履歴を移動して入力欄を書き換えたら true を返す。
  // false の場合、呼び出し側（InputPrompt）は ↑/↓ を通常のカーソル移動などに回す。
  const navigateDown = useCallback(() => {
    if (!isActive) return false;
    if (historyIndex === -1) return false; // Not currently navigating history （現在は履歴をたどっていない）

    const nextIndex = historyIndex - 1;
    setHistoryIndex(nextIndex);

    if (nextIndex === -1) {
      // Reached the end of history navigation, restore original query
      // 履歴ナビゲーションの終端に達したので、元の入力内容を復元する。
      onChange(originalQueryBeforeNav);
    } else {
      const newValue = userMessages[userMessages.length - 1 - nextIndex];
      onChange(newValue);
    }
    return true;
  }, [
    historyIndex,
    setHistoryIndex,
    originalQueryBeforeNav,
    onChange,
    userMessages,
    isActive,
  ]);

  return {
    handleSubmit,
    navigateUp,
    navigateDown,
    resetHistoryNav,
  };
}
