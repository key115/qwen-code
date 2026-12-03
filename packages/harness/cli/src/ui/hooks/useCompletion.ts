/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useCallback, useRef, useEffect } from 'react';

import {
  MAX_SUGGESTIONS_TO_SHOW,
  type Suggestion,
} from '../components/SuggestionsDisplay.js';
import { calculateCenteredWindow } from '../utils/calculateCenteredWindow.js';

// 【補足】このファイルの役割: 補完候補ドロップダウンの「汎用の状態」（候補一覧、選択中の位置、表示開始位置、
// 読み込み中フラグ、完全一致フラグ）と、上下キーでの選択移動を提供する基礎フック。
// - 呼び出し元: useCommandCompletion.tsx（入力欄の補完）、useReverseSearchCompletion.tsx（Ctrl+R の履歴検索）、
//   components/shared/DirectoryPathInput.tsx、components/permissions/PermissionRuleInput.tsx など。
// - 候補を「どう集めるか」は持たず、各呼び出し元が setSuggestions() で候補を入れる設計。
export interface UseCompletionReturn {
  suggestions: Suggestion[];
  activeSuggestionIndex: number;
  visibleStartIndex: number;
  isLoadingSuggestions: boolean;
  isPerfectMatch: boolean;
  setSuggestions: React.Dispatch<React.SetStateAction<Suggestion[]>>;
  setActiveSuggestionIndex: React.Dispatch<React.SetStateAction<number>>;
  setVisibleStartIndex: React.Dispatch<React.SetStateAction<number>>;
  setIsLoadingSuggestions: React.Dispatch<React.SetStateAction<boolean>>;
  setIsPerfectMatch: React.Dispatch<React.SetStateAction<boolean>>;
  resetCompletionState: () => void;
  navigateUp: () => void;
  navigateDown: () => void;
}

export function useCompletion(): UseCompletionReturn {
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [activeSuggestionIndex, setActiveSuggestionIndex] =
    useState<number>(-1);
  const [visibleStartIndex, setVisibleStartIndex] = useState<number>(0);
  const [isLoadingSuggestions, setIsLoadingSuggestions] =
    useState<boolean>(false);
  const [isPerfectMatch, setIsPerfectMatch] = useState<boolean>(false);

  // Use a ref for suggestions.length so navigateUp/Down closures always see
  // the latest value without needing to re-create the callback (which would
  // cascade through the entire completion/input handler dependency chain and
  // potentially trigger spurious effect re-runs).
  // suggestions.length を ref に保持し、navigateUp と navigateDown のクロージャーがコールバックを作り直さずに最新の値を読めるようにする。
  // 作り直すと補完と入力ハンドラーの依存関係全体に波及し、エフェクトが不必要に再実行されることがある。
  const suggestionsLengthRef = useRef(suggestions.length);
  useEffect(() => {
    suggestionsLengthRef.current = suggestions.length;
  }, [suggestions.length]);

  const resetCompletionState = useCallback(() => {
    setSuggestions([]);
    setActiveSuggestionIndex(-1);
    setVisibleStartIndex(0);
    setIsLoadingSuggestions(false);
    setIsPerfectMatch(false);
  }, []);

  // 【補足】上下移動は端で反対側へ回り込む（先頭で上 → 末尾、末尾で下 → 先頭）。
  // 表示できるのは MAX_SUGGESTIONS_TO_SHOW 件までなので、calculateCenteredWindow() で
  // 選択中の候補が見える位置に表示開始位置（visibleStartIndex）を調整する。
  // setState に関数を渡す形（prev => next）は、最新の state を基準に更新するための React の定番の書き方。
  const navigateUp = useCallback(() => {
    const len = suggestionsLengthRef.current;
    if (len === 0) return;

    setActiveSuggestionIndex((prevActiveIndex) => {
      const newActiveIndex =
        prevActiveIndex <= 0 ? len - 1 : prevActiveIndex - 1;
      setVisibleStartIndex(
        calculateCenteredWindow(newActiveIndex, len, MAX_SUGGESTIONS_TO_SHOW),
      );
      return newActiveIndex;
    });
  }, []);

  const navigateDown = useCallback(() => {
    const len = suggestionsLengthRef.current;
    if (len === 0) return;

    setActiveSuggestionIndex((prevActiveIndex) => {
      const newActiveIndex =
        prevActiveIndex >= len - 1 ? 0 : prevActiveIndex + 1;
      setVisibleStartIndex(
        calculateCenteredWindow(newActiveIndex, len, MAX_SUGGESTIONS_TO_SHOW),
      );
      return newActiveIndex;
    });
  }, []);
  return {
    suggestions,
    activeSuggestionIndex,
    visibleStartIndex,
    isLoadingSuggestions,
    isPerfectMatch,

    setSuggestions,
    setActiveSuggestionIndex,
    setVisibleStartIndex,
    setIsLoadingSuggestions,
    setIsPerfectMatch,

    resetCompletionState,
    navigateUp,
    navigateDown,
  };
}
