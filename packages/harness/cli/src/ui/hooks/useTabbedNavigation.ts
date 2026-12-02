/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useReducer, useCallback, useEffect, useRef } from 'react';
import { useRegisterKeyboardContext } from '../contexts/KeyboardContextRegistry.js';
import { useRegisterActionHandlers } from '../contexts/ActionHandlerRegistry.js';

/**
 * Options for the useTabbedNavigation hook.
 */
// useTabbedNavigation フックのオプション。
export interface UseTabbedNavigationOptions {
  /** Total number of tabs */
  // タブの総数。
  tabCount: number;
  /** Initial tab index (default: 0) */
  // 初期タブのインデックス。
  // 既定は 0。
  initialIndex?: number;
  /** Allow wrapping from last to first and vice versa (default: false) */
  // 末尾から先頭、先頭から末尾への折り返しを許可するか。
  // 既定は false。
  wrapAround?: boolean;
  /** Whether left/right arrows navigate tabs (default: true) */
  // 左右の矢印キーでタブを移動するか。
  // 既定は true。
  enableArrowNavigation?: boolean;
  /** Whether Tab key advances to next tab (default: true) */
  // Tab キーで次のタブに移動するか。
  // 既定は true。
  enableTabKey?: boolean;
  /** Callback to determine if navigation is blocked (e.g., during text input) */
  // テキストの入力中など、タブ移動を禁止するか判定するコールバック。
  isNavigationBlocked?: () => boolean;
  /** Whether the hook is active and should respond to keyboard input */
  // フックが有効で、キー入力に応答するかを示す。
  isActive?: boolean;
  /** Callback when the active tab changes */
  // 選択中のタブが変わったときに呼ぶコールバック。
  onTabChange?: (index: number) => void;
}

/**
 * Result of the useTabbedNavigation hook.
 */
// useTabbedNavigation フックが返す値。
export interface UseTabbedNavigationResult {
  /** Current tab index */
  // 現在のタブのインデックス。
  currentIndex: number;
  /** Set the current tab index directly */
  // 現在のタブのインデックスを直接指定する。
  setCurrentIndex: (index: number) => void;
  /** Move to the next tab (respecting bounds) */
  // 範囲内で次のタブへ移動する。
  goToNextTab: () => void;
  /** Move to the previous tab (respecting bounds) */
  // 範囲内で前のタブへ移動する。
  goToPrevTab: () => void;
  /** Whether currently at first tab */
  // 現在のタブが先頭かを示す。
  isFirstTab: boolean;
  /** Whether currently at last tab */
  // 現在のタブが末尾かを示す。
  isLastTab: boolean;
}

interface TabbedNavigationState {
  currentIndex: number;
  tabCount: number;
  wrapAround: boolean;
  pendingTabChange: boolean;
}

type TabbedNavigationAction =
  | { type: 'NEXT_TAB' }
  | { type: 'PREV_TAB' }
  | { type: 'SET_INDEX'; payload: { index: number } }
  | {
      type: 'INITIALIZE';
      payload: { tabCount: number; initialIndex: number; wrapAround: boolean };
    }
  | { type: 'CLEAR_PENDING' };

function tabbedNavigationReducer(
  state: TabbedNavigationState,
  action: TabbedNavigationAction,
): TabbedNavigationState {
  switch (action.type) {
    case 'NEXT_TAB': {
      const { tabCount, wrapAround, currentIndex } = state;
      if (tabCount === 0) return state;

      let nextIndex = currentIndex + 1;
      if (nextIndex >= tabCount) {
        nextIndex = wrapAround ? 0 : tabCount - 1;
      }

      if (nextIndex === currentIndex) return state;
      return { ...state, currentIndex: nextIndex, pendingTabChange: true };
    }

    case 'PREV_TAB': {
      const { tabCount, wrapAround, currentIndex } = state;
      if (tabCount === 0) return state;

      let nextIndex = currentIndex - 1;
      if (nextIndex < 0) {
        nextIndex = wrapAround ? tabCount - 1 : 0;
      }

      if (nextIndex === currentIndex) return state;
      return { ...state, currentIndex: nextIndex, pendingTabChange: true };
    }

    case 'SET_INDEX': {
      const { index } = action.payload;
      const { tabCount, currentIndex } = state;

      if (index === currentIndex) return state;
      if (index < 0 || index >= tabCount) return state;

      return { ...state, currentIndex: index, pendingTabChange: true };
    }

    case 'INITIALIZE': {
      const { tabCount, initialIndex, wrapAround } = action.payload;
      const validIndex = Math.max(0, Math.min(initialIndex, tabCount - 1));
      return {
        ...state,
        tabCount,
        wrapAround,
        currentIndex: tabCount > 0 ? validIndex : 0,
        pendingTabChange: false,
      };
    }

    case 'CLEAR_PENDING': {
      return { ...state, pendingTabChange: false };
    }

    default: {
      return state;
    }
  }
}

/**
 * A headless hook that provides keyboard navigation for tabbed interfaces.
 *
 * Features:
 * - Keyboard navigation with left/right arrows
 * - Optional Tab key navigation
 * - Optional wrap-around navigation
 * - Navigation blocking callback (for text input scenarios)
 */
// 主な機能
export function useTabbedNavigation({
  tabCount,
  initialIndex = 0,
  wrapAround = false,
  enableArrowNavigation = true,
  enableTabKey = true,
  isNavigationBlocked,
  isActive = true,
  onTabChange,
}: UseTabbedNavigationOptions): UseTabbedNavigationResult {
  const [state, dispatch] = useReducer(tabbedNavigationReducer, {
    currentIndex: Math.max(0, Math.min(initialIndex, tabCount - 1)),
    tabCount,
    wrapAround,
    pendingTabChange: false,
  });

  const prevTabCountRef = useRef(tabCount);
  const prevInitialIndexRef = useRef(initialIndex);
  const prevWrapAroundRef = useRef(wrapAround);

  useEffect(() => {
    const tabCountChanged = prevTabCountRef.current !== tabCount;
    const initialIndexChanged = prevInitialIndexRef.current !== initialIndex;
    const wrapAroundChanged = prevWrapAroundRef.current !== wrapAround;

    if (tabCountChanged || initialIndexChanged || wrapAroundChanged) {
      dispatch({
        type: 'INITIALIZE',
        payload: { tabCount, initialIndex, wrapAround },
      });
      prevTabCountRef.current = tabCount;
      prevInitialIndexRef.current = initialIndex;
      prevWrapAroundRef.current = wrapAround;
    }
  }, [tabCount, initialIndex, wrapAround]);

  useEffect(() => {
    if (state.pendingTabChange) {
      onTabChange?.(state.currentIndex);
      dispatch({ type: 'CLEAR_PENDING' });
    }
  }, [state.pendingTabChange, state.currentIndex, onTabChange]);

  const goToNextTab = useCallback(() => {
    if (isNavigationBlocked?.()) return;
    dispatch({ type: 'NEXT_TAB' });
  }, [isNavigationBlocked]);

  const goToPrevTab = useCallback(() => {
    if (isNavigationBlocked?.()) return;
    dispatch({ type: 'PREV_TAB' });
  }, [isNavigationBlocked]);

  const setCurrentIndex = useCallback(
    (index: number) => {
      if (isNavigationBlocked?.()) return;
      dispatch({ type: 'SET_INDEX', payload: { index } });
    },
    [isNavigationBlocked],
  );

  // ─── Keyboard Context Registration (Phase 1) ───
  // Only register the Tabs context when at least one keyboard navigation
  // mode is enabled. Otherwise the Tabs context would shadow keys
  // (left/right/tab) in other active contexts without actually handling them.
  // キーボードコンテキストの登録（第 1 段階）。
  // 何らかのキー操作によるタブ移動が有効な場合だけ Tabs コンテキストを登録する。
  // 無条件に登録すると、自身では処理しない左右矢印や Tab キーを他の有効なコンテキストから奪ってしまう。
  const hasKeyboardNav = enableArrowNavigation || enableTabKey;
  useRegisterKeyboardContext(
    'Tabs',
    isActive && tabCount > 1 && hasKeyboardNav,
  );

  // ─── Tabs Action Handlers (Phase 2, Step 2.9) ───
  // Tabs のアクションハンドラー（第 2 段階、手順 2.9）。
  useRegisterActionHandlers(
    'Tabs',
    {
      'tabs:next': () => {
        goToNextTab();
        return true;
      },
      'tabs:previous': () => {
        goToPrevTab();
        return true;
      },
    },
    isActive && tabCount > 1 && hasKeyboardNav,
  );

  return {
    currentIndex: state.currentIndex,
    setCurrentIndex,
    goToNextTab,
    goToPrevTab,
    isFirstTab: state.currentIndex === 0,
    isLastTab: state.currentIndex === tabCount - 1,
  };
}
