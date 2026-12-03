/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useCompletion } from './useCompletion.js';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import type { Suggestion } from '../components/SuggestionsDisplay.js';

// 【補足】このファイルの役割: Ctrl+R 風の「履歴の逆方向検索（reverse search）」で、入力中の文字列を含む
// 過去の入力（シェルコマンド履歴やユーザーメッセージ履歴）を候補一覧として出すフック。
// - 呼び出し元: packages/harness/cli/src/ui/hooks/useHistorySearch.ts（さらに InputPrompt.tsx から使われる）。
// - 候補一覧の選択位置・スクロールなど共通部分は ./useCompletion.js に任せ、ここでは検索ロジックだけを持つ。
// 【補足】useDebouncedValue: value が変わってから delay ミリ秒変化が無かったときだけ値を更新する（デバウンス）。
// 1 文字打つたびに履歴全体を検索しないようにするため。`<T>` はジェネリクス（Java と同じ考え方）。

function useDebouncedValue<T>(value: T, delay = 200): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const handle = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(handle);
  }, [value, delay]);
  return debounced;
}

export interface UseReverseSearchCompletionReturn {
  suggestions: Suggestion[];
  activeSuggestionIndex: number;
  visibleStartIndex: number;
  showSuggestions: boolean;
  isLoadingSuggestions: boolean;
  navigateUp: () => void;
  navigateDown: () => void;
  handleAutocomplete: (i: number) => void;
  resetCompletionState: () => void;
}

export function useReverseSearchCompletion(
  buffer: TextBuffer,
  history: readonly string[],
  reverseSearchActive: boolean,
): UseReverseSearchCompletionReturn {
  const {
    suggestions,
    activeSuggestionIndex,
    visibleStartIndex,
    isLoadingSuggestions,
    setSuggestions,
    setActiveSuggestionIndex,
    resetCompletionState,
    navigateUp,
    navigateDown,
    setVisibleStartIndex,
  } = useCompletion();

  const debouncedQuery = useDebouncedValue(buffer.text, 100);

  // incremental search
  // 逐次検索。
  // 【補足】インクリメンタル検索の高速化キャッシュ。前回の検索語と一致結果を覚えておき、
  // 今回の検索語が前回の検索語を先頭に含む（例: "git" → "git p"）なら、履歴全体ではなく前回の一致結果だけを再検索する。
  const prevQueryRef = useRef<string>('');
  const prevMatchesRef = useRef<Suggestion[]>([]);

  // Clear incremental cache when activating reverse search
  // 逆方向検索を有効にするときは、逐次検索のキャッシュを消去する。
  useEffect(() => {
    if (reverseSearchActive) {
      prevQueryRef.current = '';
      prevMatchesRef.current = [];
    }
  }, [reverseSearchActive]);

  // Also clear cache when history changes so new items are considered
  // 履歴の変更時にもキャッシュを消去し、新しい項目が検索対象に入るようにする。
  useEffect(() => {
    prevQueryRef.current = '';
    prevMatchesRef.current = [];
  }, [history]);

  // 【補足】大文字小文字を区別せずに部分一致で検索し、一致位置（matchedIndex）も記録する（ハイライト表示用）。
  // 注意: 履歴側だけ toLowerCase() し、query は呼び出し側で小文字化済みのものを渡す前提。
  const searchHistory = useCallback(
    (query: string, items: readonly string[]) => {
      const out: Suggestion[] = [];
      for (let i = 0; i < items.length; i++) {
        const cmd = items[i];
        const idx = cmd.toLowerCase().indexOf(query);
        if (idx !== -1) {
          out.push({ label: cmd, value: cmd, matchedIndex: idx });
        }
      }
      return out;
    },
    [],
  );

  // 【補足】検索語が空なら履歴をそのまま全件候補にする（matchedIndex=-1 はハイライトなし）。
  const matches = useMemo<Suggestion[]>(() => {
    if (!reverseSearchActive) return [];
    if (debouncedQuery.length === 0)
      return history.map((cmd) => ({
        label: cmd,
        value: cmd,
        matchedIndex: -1,
      }));

    const query = debouncedQuery.toLowerCase();
    const canUseCache =
      prevQueryRef.current &&
      query.startsWith(prevQueryRef.current) &&
      prevMatchesRef.current.length > 0;

    const source = canUseCache
      ? prevMatchesRef.current.map((m) => m.value)
      : history;

    return searchHistory(query, source);
  }, [debouncedQuery, history, reverseSearchActive, searchHistory]);

  // 【補足】検索結果を共通の補完 state に反映し、先頭候補を選択状態にする。
  // 反映後に今回の検索語と結果をキャッシュへ保存し、次回の絞り込み検索に使う。
  useEffect(() => {
    if (!reverseSearchActive) {
      resetCompletionState();
      return;
    }

    setSuggestions(matches);
    const hasAny = matches.length > 0;
    setActiveSuggestionIndex(hasAny ? 0 : -1);
    setVisibleStartIndex(0);

    prevQueryRef.current = debouncedQuery.toLowerCase();
    prevMatchesRef.current = matches;
  }, [
    debouncedQuery,
    matches,
    reverseSearchActive,
    setSuggestions,
    setActiveSuggestionIndex,
    setVisibleStartIndex,
    resetCompletionState,
  ]);

  const showSuggestions =
    reverseSearchActive && (isLoadingSuggestions || suggestions.length > 0);

  const handleAutocomplete = useCallback(
    (i: number) => {
      if (i < 0 || i >= suggestions.length) return;
      buffer.setText(suggestions[i].value);
      resetCompletionState();
    },
    [buffer, suggestions, resetCompletionState],
  );

  return {
    suggestions,
    activeSuggestionIndex,
    visibleStartIndex,
    showSuggestions,
    isLoadingSuggestions,
    navigateUp,
    navigateDown,
    handleAutocomplete,
    resetCompletionState,
  };
}
