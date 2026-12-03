/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useReducer, useCallback, useEffect, useRef } from 'react';
import { useRegisterKeyboardContext } from '../contexts/KeyboardContextRegistry.js';
import { useRegisterActionHandlers } from '../contexts/ActionHandlerRegistry.js';

// 【補足】このファイルの役割: タブ切り替え式の画面で、左右キーや Tab キーによるタブ移動を扱うヘッドレスフック。
// 構造は useSelectionList.ts とほぼ同じで、reducer で現在のタブ位置を管理し、タブ変更の通知（onTabChange）は
// pendingTabChange フラグを介して useEffect で行う（reducer 内では副作用を起こさないため）。
// 【推測】現時点で本番コードからの呼び出しは見当たらない（ui/components/AskUserDialog.tsx は意図的に使っていないと
// コメントしている）。汎用部品として残されているものと思われる。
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

// 【補足】reducer の内部状態。pendingTabChange は「onTabChange を呼ぶべき」という予約フラグ。
interface TabbedNavigationState {
  currentIndex: number;
  tabCount: number;
  wrapAround: boolean;
  pendingTabChange: boolean;
}

// 【補足】reducer のアクション（判別可能なユニオン型。type の値で payload の形が決まる）。
type TabbedNavigationAction =
  | { type: 'NEXT_TAB' }
  | { type: 'PREV_TAB' }
  | { type: 'SET_INDEX'; payload: { index: number } }
  | {
      type: 'INITIALIZE';
      payload: { tabCount: number; initialIndex: number; wrapAround: boolean };
    }
  | { type: 'CLEAR_PENDING' };

// 【補足】タブ位置を更新する reducer。wrapAround=false なら端で止まり、true なら反対側へ回り込む。
// 位置が変わらない場合は state をそのまま返して、不要な再描画と onTabChange の呼び出しを防ぐ。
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

    // 【補足】タブ数などの設定が変わったときに呼ばれ、現在位置を 0〜(tabCount-1) の範囲に収め直す。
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
// タブ形式の画面向けに、キーボードでの移動を提供するヘッドレスフック。
//
// 主な機能:
// - 左右の矢印キーによる移動
// - Tab キーによる移動（任意）
// - 端から反対側への折り返し（任意）
// - 移動を禁止するコールバック（テキスト入力中など向け）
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

  // 【補足】前回の設定値を ref に覚えておき、実際に変わったときだけ INITIALIZE する。
  // 初回描画では値が同じなので INITIALIZE は走らず、useReducer の初期値がそのまま使われる。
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

  // 【補足】isNavigationBlocked?.() はオプショナルチェーン付きの関数呼び出しで、
  // コールバックが未指定（undefined）なら呼ばずに undefined を返す（= ブロックしない）。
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
  // 【補足】'tabs:next' / 'tabs:previous' に対応するキー（左右矢印や Tab）はキーバインド定義側
  // （ui/key/contextBindings.ts）で決まり、このフックはアクション名だけを扱う。true を返すと処理済みになる。
  // 【補足】enableArrowNavigation / enableTabKey はコンテキスト登録の可否にしか使われておらず、
  // どちらか一方だけを false にしても、そのキー種別だけを無効にする分岐はこのフック内にはない。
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
