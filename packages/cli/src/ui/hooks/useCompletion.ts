/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 入力欄の補完候補ドロップダウン（`/` コマンド、`@` ファイル参照など）の
// 「表示状態」だけを管理する汎用 React フック。候補の生成自体は呼び出し側が行い、
// ここでは候補リスト・選択中インデックス・スクロール位置・カテゴリタブ・dismiss 状態を保持する。
// 主な呼び出し元: ui/hooks/useCommandCompletion.tsx、ui/hooks/useReverseSearchCompletion.tsx、
// ui/hooks/useExportCompletion.ts、ui/opentui/input-prompt.tsx。
// 表示は ui/components/SuggestionsDisplay.tsx が担当する（MAX_SUGGESTIONS_TO_SHOW 件ずつ表示）。
import { useState, useCallback, useEffect, useMemo, useRef } from 'react';

import type {
  Suggestion,
  SuggestionCategory,
} from '../components/SuggestionsDisplay.js';
import { MAX_SUGGESTIONS_TO_SHOW } from '../components/SuggestionsDisplay.js';

/** Fixed display order of category tabs. （カテゴリタブの固定表示順。） */
const CATEGORY_ORDER: SuggestionCategory[] = [
  'file',
  'session',
  'mcp',
  'extension',
];

export interface UseCompletionOptions {
  /** When the completion query changes, the dismissed flag is cleared
   *  (unless dismissCompletion was just called).
   *
   *  日本語
   *  補完クエリが変わると dismissed フラグをクリアする
   *  （直前に dismissCompletion が呼ばれた場合を除く）。 */
  query?: string | null;
}

// 【補足】フックの戻り値の型。状態値と setter（React.Dispatch<SetStateAction<T>>）をそのまま公開し、
// 呼び出し側（useCommandCompletion など）が候補を直接書き込めるようにしている。
// Java で言えば「状態を持つ Bean の getter/setter 群」に近い。
export interface UseCompletionReturn {
  suggestions: Suggestion[];
  activeSuggestionIndex: number;
  visibleStartIndex: number;
  showSuggestions: boolean;
  isLoadingSuggestions: boolean;
  isPerfectMatch: boolean;
  dismissed: boolean;
  setSuggestions: React.Dispatch<React.SetStateAction<Suggestion[]>>;
  setActiveSuggestionIndex: React.Dispatch<React.SetStateAction<number>>;
  setVisibleStartIndex: React.Dispatch<React.SetStateAction<number>>;
  setIsLoadingSuggestions: React.Dispatch<React.SetStateAction<boolean>>;
  setIsPerfectMatch: React.Dispatch<React.SetStateAction<boolean>>;
  setShowSuggestions: React.Dispatch<React.SetStateAction<boolean>>;
  /** Dismisses the completion dropdown and prevents re-open until query changes. （補完ドロップダウンを閉じ、クエリが変わるまで再表示させない。） */
  dismissCompletion: () => void;
  resetCompletionState: () => void;
  navigateUp: () => void;
  navigateDown: () => void;
  /** Active category tab for the `@` completion UI ('all' shows everything). （`@` 補完 UI で選択中のカテゴリタブ。'all' なら全件表示。） */
  activeCategory: SuggestionCategory | 'all';
  /** Tabs available for the current suggestion set (always includes 'all'). （現在の候補セットで選べるタブ一覧。常に 'all' を含む。） */
  availableCategories: Array<SuggestionCategory | 'all'>;
  /** Select an exact category tab; a category change resets active/scroll index. （指定したカテゴリタブを選ぶ。カテゴリが変わると選択位置とスクロール位置をリセットする。） */
  selectCategory: (category: SuggestionCategory | 'all') => void;
  /** Cycle the active category tab; resets active/scroll index. （カテゴリタブを順送り／逆送りで切り替える。選択位置とスクロール位置はリセットする。） */
  switchCategory: (direction: 1 | -1) => void;
}

export function useCompletion(
  options: UseCompletionOptions = {},
): UseCompletionReturn {
  // Raw, unfiltered suggestions as provided by producers. The publicly exposed
  // `suggestions` below is this list filtered to the active category tab, so
  // navigation/accept/display all operate on the same visible set.
  //
  // 日本語
  // 候補生成側から渡された、未フィルタの生の候補リスト。下で公開する `suggestions` は
  // これを選択中のカテゴリタブで絞り込んだものなので、移動・確定・表示はすべて同じ可視集合に対して行われる。
  // 【補足】useState の setter 名を setSuggestions にしているため、外部からは「suggestions を設定する」
  // ように見えるが、実際に書き込まれるのは rawSuggestions である。
  const [rawSuggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [activeCategory, setActiveCategory] = useState<
    SuggestionCategory | 'all'
  >('all');
  const [activeSuggestionIndex, setActiveSuggestionIndex] =
    useState<number>(-1);
  const [visibleStartIndex, setVisibleStartIndex] = useState<number>(0);
  const [showSuggestions, setShowSuggestions] = useState<boolean>(false);
  const [isLoadingSuggestions, setIsLoadingSuggestions] =
    useState<boolean>(false);
  const [isPerfectMatch, setIsPerfectMatch] = useState<boolean>(false);
  const [dismissed, setDismissed] = useState<boolean>(false);
  // Skip the next clearDismissed call when the query changes due to an
  // accepted suggestion (dismissCompletion).  Accepting a suggestion also
  // mutates the buffer → changes the query, but we don't want to reset
  // dismissed in that case.
  //
  // 日本語
  // 候補の確定（dismissCompletion）によってクエリが変わったときは、次回の dismissed クリアを 1 回スキップする。
  // 候補を確定するとバッファが書き換わり、結果としてクエリも変わるが、その場合は dismissed をリセットしたくない。
  // 【補足】useRef は再レンダリングを発生させずに値を保持する入れ物（Java のフィールドに近い）。
  const skipNextClearRef = useRef<boolean>(false);

  // Tabs present in the current suggestion set. Only becomes multi-entry when
  // more than one category is present (e.g. files + sessions in `@` mode);
  // slash/file-only completion keeps a single 'all' entry so the UI hides the
  // tab bar and behavior is unchanged.
  //
  // 日本語
  // 現在の候補セットに存在するタブ。複数のカテゴリが混在する場合（例: `@` モードでファイルとセッション）
  // だけ複数要素になる。スラッシュコマンドやファイルのみの補完では 'all' の 1 要素のままなので、
  // UI はタブバーを隠し、従来どおりの動作になる。
  // 【補足】category 未設定（undefined）の候補は `?? 'file'` でファイル扱いにしている。
  const availableCategories = useMemo<Array<SuggestionCategory | 'all'>>(() => {
    const present = new Set(rawSuggestions.map((s) => s.category ?? 'file'));
    const ordered = CATEGORY_ORDER.filter((c) => present.has(c));
    return ordered.length > 1 ? ['all', ...ordered] : ['all'];
  }, [rawSuggestions]);

  // The visible suggestion set: the raw list filtered to the active tab.
  // 可視の候補集合: 生リストを選択中のタブで絞り込んだもの。
  const suggestions = useMemo<Suggestion[]>(
    () =>
      activeCategory === 'all'
        ? rawSuggestions
        : rawSuggestions.filter(
            (s) => (s.category ?? 'file') === activeCategory,
          ),
    [rawSuggestions, activeCategory],
  );

  const changeCategory = useCallback(
    (nextCategory: React.SetStateAction<SuggestionCategory | 'all'>): void => {
      setActiveCategory(nextCategory);
      setActiveSuggestionIndex(0);
      setVisibleStartIndex(0);
    },
    [],
  );

  // If the active tab disappears (suggestion set changed), fall back to 'all'.
  // 候補セットが変わって選択中のタブが消えた場合は 'all' に戻す。
  useEffect(() => {
    if (!availableCategories.includes(activeCategory)) {
      changeCategory('all');
    }
  }, [availableCategories, activeCategory, changeCategory]);

  // Clamp the active index when the filtered suggestion list shrinks within
  // a still-existing category (e.g. async search returns fewer items).
  //
  // 日本語
  // カテゴリは残っているが絞り込み後のリストが短くなった場合（例: 非同期検索の結果件数が減った）、
  // 選択インデックスを範囲内に収める（clamp する）。スクロール開始位置も同様に補正する。
  useEffect(() => {
    setActiveSuggestionIndex((prev) =>
      prev >= suggestions.length && suggestions.length > 0
        ? suggestions.length - 1
        : prev,
    );
    setVisibleStartIndex((prev) =>
      prev >= suggestions.length
        ? Math.max(0, suggestions.length - MAX_SUGGESTIONS_TO_SHOW)
        : prev,
    );
  }, [suggestions.length]);

  const selectCategory = useCallback(
    (category: SuggestionCategory | 'all') => {
      if (
        category === activeCategory ||
        !availableCategories.includes(category)
      ) {
        return;
      }
      changeCategory(category);
    },
    [activeCategory, availableCategories, changeCategory],
  );

  const switchCategory = useCallback(
    (direction: 1 | -1) => {
      changeCategory((cur) => {
        const idx = availableCategories.indexOf(cur);
        if (idx === -1) return 'all';
        const next =
          (idx + direction + availableCategories.length) %
          availableCategories.length;
        return availableCategories[next];
      });
    },
    [availableCategories, changeCategory],
  );

  const resetCompletionState = useCallback(() => {
    setSuggestions([]);
    setActiveCategory('all');
    setActiveSuggestionIndex(-1);
    setVisibleStartIndex(0);
    setShowSuggestions(false);
    setIsLoadingSuggestions(false);
    setIsPerfectMatch(false);
    setDismissed(false);
  }, []);

  // 【補足】resetCompletionState は全状態を初期化（dismissed も false）するのに対し、
  // dismissCompletion は初期化したうえで dismissed=true にし、次のクエリ変化 1 回分のクリアを抑止する。
  // Esc キーで閉じた補完がすぐ再表示されないようにするための区別。
  const dismissCompletion = useCallback(() => {
    resetCompletionState();
    setDismissed(true);
    skipNextClearRef.current = true;
  }, [resetCompletionState]);

  // Clear dismissed flag when the completion query changes (user typed more).
  // Skip the clear on the render immediately following a dismiss, since
  // accepting a suggestion also changes the query.
  //
  // 日本語
  // 補完クエリが変わった（ユーザーが続けて入力した）ら dismissed フラグをクリアする。
  // ただし dismiss 直後のレンダリングではクリアをスキップする。候補を確定してもクエリは変わるため。
  // 【補足】prevQueryRef で前回のクエリを覚えておき、値が変わったときだけ処理する。
  const prevQueryRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (options.query !== prevQueryRef.current) {
      if (skipNextClearRef.current) {
        skipNextClearRef.current = false;
      } else {
        setDismissed(false);
      }
      prevQueryRef.current = options.query;
    }
  }, [options.query]);

  const navigateUp = useCallback(() => {
    if (suggestions.length === 0) return;

    setActiveSuggestionIndex((prevActiveIndex) => {
      // Calculate new active index, handling wrap-around
      // 先頭から上へ移動したら末尾に回り込む（wrap-around）ように、新しい選択インデックスを計算する。
      const newActiveIndex =
        prevActiveIndex <= 0 ? suggestions.length - 1 : prevActiveIndex - 1;

      // Adjust scroll position based on the new active index
      // 新しい選択インデックスに合わせてスクロール位置を調整する。
      // 【補足】setState の中で別の setState を呼んでいる。どちらも関数形式（prev => next）なので、
      // 直前の状態値を元に計算され、古い値を参照する問題（stale closure）を避けられる。
      setVisibleStartIndex((prevVisibleStart) => {
        // Case 1: Wrapped around to the last item
        // ケース 1: 末尾の項目に回り込んだ場合は、最後のページを表示する。
        if (
          newActiveIndex === suggestions.length - 1 &&
          suggestions.length > MAX_SUGGESTIONS_TO_SHOW
        ) {
          return Math.max(0, suggestions.length - MAX_SUGGESTIONS_TO_SHOW);
        }
        // Case 2: Scrolled above the current visible window
        // ケース 2: 現在の表示範囲より上に出た場合は、選択項目が先頭に来るようにスクロールする。
        if (newActiveIndex < prevVisibleStart) {
          return newActiveIndex;
        }
        // Otherwise, keep the current scroll position
        // それ以外はスクロール位置を維持する。
        return prevVisibleStart;
      });

      return newActiveIndex;
    });
  }, [suggestions.length]);

  const navigateDown = useCallback(() => {
    if (suggestions.length === 0) return;

    setActiveSuggestionIndex((prevActiveIndex) => {
      // Calculate new active index, handling wrap-around
      // 末尾から下へ移動したら先頭に回り込むように、新しい選択インデックスを計算する。
      const newActiveIndex =
        prevActiveIndex >= suggestions.length - 1 ? 0 : prevActiveIndex + 1;

      // Adjust scroll position based on the new active index
      // 新しい選択インデックスに合わせてスクロール位置を調整する。
      setVisibleStartIndex((prevVisibleStart) => {
        // Case 1: Wrapped around to the first item
        // ケース 1: 先頭の項目に回り込んだ場合は、最初のページに戻す。
        if (
          newActiveIndex === 0 &&
          suggestions.length > MAX_SUGGESTIONS_TO_SHOW
        ) {
          return 0;
        }
        // Case 2: Scrolled below the current visible window
        // ケース 2: 現在の表示範囲より下に出た場合は、選択項目が末尾に来るようにスクロールする。
        const visibleEndIndex = prevVisibleStart + MAX_SUGGESTIONS_TO_SHOW;
        if (newActiveIndex >= visibleEndIndex) {
          return newActiveIndex - MAX_SUGGESTIONS_TO_SHOW + 1;
        }
        // Otherwise, keep the current scroll position
        // それ以外はスクロール位置を維持する。
        return prevVisibleStart;
      });

      return newActiveIndex;
    });
  }, [suggestions.length]);

  return {
    suggestions,
    activeSuggestionIndex,
    visibleStartIndex,
    showSuggestions,
    isLoadingSuggestions,
    isPerfectMatch,
    dismissed,

    setSuggestions,
    setShowSuggestions,
    setActiveSuggestionIndex,
    setVisibleStartIndex,
    setIsLoadingSuggestions,
    setIsPerfectMatch,

    resetCompletionState,
    dismissCompletion,
    navigateUp,
    navigateDown,
    activeCategory,
    availableCategories,
    selectCategory,
    switchCategory,
  };
}
