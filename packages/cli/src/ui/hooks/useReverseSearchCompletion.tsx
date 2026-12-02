/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useCompletion } from './useCompletion.js';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import type { Suggestion } from '../components/SuggestionsDisplay.js';

// 【補足】このファイルの役割: 入力欄の逆方向履歴検索（Ctrl+R 風のインクリメンタル検索）用の
// 候補リストを計算・管理する React フック useReverseSearchCompletion を提供する。
// - 呼び出し元: packages/cli/src/ui/components/InputPrompt.tsx（シェル履歴の検索と
//   コマンド履歴の検索の 2 か所）、packages/cli/src/ui/opentui/input-prompt.tsx。
// - 候補の選択位置・スクロール等の共通状態は ./useCompletion.ts の useCompletion() に任せ、
//   このフックは「入力文字列（buffer.text）で履歴を部分一致フィルタする」部分を担う。
// - 処理の流れ: 入力をデバウンス → 履歴を大文字小文字無視で部分一致検索 →
//   結果を useCompletion の suggestions に反映 → 候補確定時に buffer に書き戻す。

// 【補足】値の変化を delay ミリ秒遅らせて反映する汎用デバウンス（debounce）フック。
// キー入力のたびに検索が走らないよう、入力が止まってから検索する。
// useEffect のクリーンアップで前回のタイマーを止めるので、連続入力中は最後の値だけが残る。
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
  setActiveSuggestionIndex: React.Dispatch<React.SetStateAction<number>>;
  handleAutocomplete: (i: number) => void;
  resetCompletionState: () => void;
}

// 【補足】引数:
// - buffer: 入力欄のテキストバッファ。Pick<TextBuffer, 'text' | 'setText'> は TextBuffer 型から
//   2 プロパティだけを抜き出した型（必要最小限の依存にする TypeScript のユーティリティ型）。
// - history: 検索対象の履歴（新しい順）。
// - reverseSearchActive: 逆方向検索モード中かどうか。false なら候補をクリアする。
export function useReverseSearchCompletion(
  buffer: Pick<TextBuffer, 'text' | 'setText'>,
  history: readonly string[],
  reverseSearchActive: boolean,
): UseReverseSearchCompletionReturn {
  const {
    suggestions,
    activeSuggestionIndex,
    visibleStartIndex,
    showSuggestions,
    isLoadingSuggestions,
    setSuggestions,
    setShowSuggestions,
    setActiveSuggestionIndex,
    resetCompletionState,
    navigateUp,
    navigateDown,
    setVisibleStartIndex,
  } = useCompletion();

  const debouncedQuery = useDebouncedValue(buffer.text, 100);

  // incremental search
  // インクリメンタル（逐次）検索
  // 【補足】前回のクエリと一致結果を ref に保存しておき、新しいクエリが前回クエリの
  // 前方一致的な延長（例: "gi" → "git"）なら、全履歴ではなく前回の結果だけを再検索して高速化する。
  const prevQueryRef = useRef<string>('');
  const prevMatchesRef = useRef<Suggestion[]>([]);

  // Clear incremental cache when activating reverse search
  //
  // 日本語
  // 逆方向検索を有効にするときは、逐次検索のキャッシュを消去する。
  useEffect(() => {
    if (reverseSearchActive) {
      prevQueryRef.current = '';
      prevMatchesRef.current = [];
    }
  }, [reverseSearchActive]);

  // Also clear cache when history changes so new items are considered
  //
  // 日本語
  // 履歴の変更時にもキャッシュを消去し、新しい項目が検索対象に入るようにする。
  useEffect(() => {
    prevQueryRef.current = '';
    prevMatchesRef.current = [];
  }, [history]);

  // 【補足】items のうち query を含むものを Suggestion に変換する。matchedIndex は
  // 一致位置で、表示側で一致部分のハイライトに使われる。query は呼び出し側で小文字化済み。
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

  // 【補足】一致候補の計算。
  // - 検索モードでなければ空。
  // - クエリが空なら履歴全件（matchedIndex: -1 ＝ハイライトなし）。
  // - それ以外は、キャッシュが使える条件（前回クエリあり・前方延長・前回結果が非空）なら
  //   前回の結果を、使えなければ全履歴を検索対象にする。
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

  // 【補足】計算した matches を useCompletion の状態に反映し、先頭候補を選択状態にする。
  // あわせて今回のクエリと結果をキャッシュ（ref）に保存する。
  useEffect(() => {
    if (!reverseSearchActive) {
      resetCompletionState();
      return;
    }

    setSuggestions(matches);
    const hasAny = matches.length > 0;
    setShowSuggestions(hasAny);
    setActiveSuggestionIndex(hasAny ? 0 : -1);
    setVisibleStartIndex(0);

    prevQueryRef.current = debouncedQuery.toLowerCase();
    prevMatchesRef.current = matches;
  }, [
    debouncedQuery,
    matches,
    reverseSearchActive,
    setSuggestions,
    setShowSuggestions,
    setActiveSuggestionIndex,
    setVisibleStartIndex,
    resetCompletionState,
  ]);

  // 【補足】i 番目の候補を確定し、入力欄のテキストを候補で置き換えて補完状態をリセットする。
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
    setActiveSuggestionIndex,
    handleAutocomplete,
    resetCompletionState,
  };
}
