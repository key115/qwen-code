/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useReducer, useRef, useEffect } from 'react';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import { useKeypress } from './useKeypress.js';
import { keyMatchers, Command } from '../keyMatchers.js';

// 【補足】このファイルの役割: ラジオボタン・メニュー等のリスト選択 UI に共通する
// キーボード操作ロジック（上下移動・Enter 決定・数字キーでの直接選択・無効項目のスキップ）を
// 描画なしで提供する「ヘッドレス（headless）」フック useSelectionList を定義する。
// - 呼び出し元: packages/cli/src/ui/components/shared/BaseSelectionList.tsx、
//   packages/cli/src/ui/components/shared/MultiSelect.tsx（各種ダイアログの選択リストの土台）。
// - 状態は useReducer（Redux 風のアクション＋純粋関数 reducer）で管理し、
//   onSelect/onHighlight コールバックの呼び出しは reducer の外の useEffect で行う
//   （reducer は副作用を持たない純粋関数でなければならないため、pending フラグで橋渡しする）。
// - キー入力は ./useKeypress.ts、キー割り当ては ../keyMatchers.ts の Command で判定する。

// 【補足】リストの 1 項目。key は React の key と同様の一意な識別子、value は選択時に
// onSelect に渡される値（ジェネリクス T で任意の型を持てる）。disabled なら移動・選択対象外。
export interface SelectionListItem<T> {
  key: string;
  value: T;
  disabled?: boolean;
}

export interface UseSelectionListOptions<T> {
  items: Array<SelectionListItem<T>>;
  initialIndex?: number;
  onSelect: (value: T) => void;
  onHighlight?: (value: T) => void;
  isFocused?: boolean;
  showNumbers?: boolean;
  /**
   * When true, suppresses vim-style navigation keys (j/k) while keeping
   * arrow keys, Enter, and all other handlers active. Used by dialogs
   * that combine a MultiSelect with an inline text filter where j/k are
   * valid search characters (e.g. "json", "kotlin").
   *
   * 日本語
   * true の場合、矢印キー・Enter などの他のハンドラーは有効なまま、vim 風の移動キー（j/k）
   * だけを無効にする。MultiSelect とインラインのテキスト絞り込みを組み合わせたダイアログで、
   * j/k が検索文字として有効な場合（例: "json"、"kotlin"）に使われる。
   */
  disableVimNav?: boolean;
}

const debugLogger = createDebugLogger('SELECTION_LIST');

export interface UseSelectionListResult {
  activeIndex: number;
  setActiveIndex: (index: number) => void;
  /** Move the active index to `index` and select it (click-to-choose). （アクティブ位置を `index` に移して選択する（クリックで選ぶ操作用）。） */
  selectIndex: (index: number) => void;
}

// 【補足】reducer が管理する内部状態。
// - activeIndex: 現在ハイライト中の位置
// - initialIndex: 直近に props から受け取った初期位置（変化検出用）
// - pendingHighlight / pendingSelect: 「onHighlight / onSelect を呼ぶべき」ことを示すフラグ。
//   reducer 内では副作用を起こせないため、フラグを立てて後段の useEffect で実際に呼ぶ。
// - items: 構造比較用に保持する項目配列
interface SelectionListState<T> {
  activeIndex: number;
  initialIndex: number;
  pendingHighlight: boolean;
  pendingSelect: boolean;
  items: Array<SelectionListItem<T>>;
}

// 【補足】reducer に送るアクションの型。`type` フィールドで区別する判別共用体
// （discriminated union）で、switch (action.type) の各 case 内では payload の型が自動で絞り込まれる。
type SelectionListAction<T> =
  | {
      type: 'SET_ACTIVE_INDEX';
      payload: {
        index: number;
        items: Array<SelectionListItem<T>>;
      };
    }
  | {
      type: 'MOVE_UP';
      payload: {
        items: Array<SelectionListItem<T>>;
      };
    }
  | {
      type: 'MOVE_DOWN';
      payload: {
        items: Array<SelectionListItem<T>>;
      };
    }
  | {
      type: 'SELECT_CURRENT';
      payload: {
        items: Array<SelectionListItem<T>>;
      };
    }
  | {
      type: 'INITIALIZE';
      payload: { initialIndex: number; items: Array<SelectionListItem<T>> };
    }
  | {
      type: 'CLEAR_PENDING_FLAGS';
    };

// 【補足】数字キーで複数桁（例: "12"）を入力するとき、次の桁を待つ時間（ミリ秒）。
const NUMBER_INPUT_TIMEOUT_MS = 1000;

/**
 * Helper function to find the next enabled index in a given direction, supporting wrapping.
 *
 * 日本語
 * 指定方向で次の有効な項目の位置を探す。端から反対側への折り返しにも対応する。
 */
const findNextValidIndex = <T>(
  currentIndex: number,
  direction: 'up' | 'down',
  items: Array<SelectionListItem<T>>,
): number => {
  const len = items.length;
  if (len === 0) return currentIndex;

  let nextIndex = currentIndex;
  const step = direction === 'down' ? 1 : -1;

  for (let i = 0; i < len; i++) {
    // Calculate the next index, wrapping around if necessary.
    // We add `len` before the modulo to ensure a positive result in JS for negative steps.
    // 次の位置を計算し、必要なら端で折り返す。
    // JS の % は負数に対して負の結果を返すため、負方向のステップでも正の値になるよう剰余の前に `len` を足す。
    nextIndex = (nextIndex + step + len) % len;

    if (!items[nextIndex]?.disabled) {
      return nextIndex;
    }
  }

  // If all items are disabled, return the original index
  //
  // 日本語
  // 全項目が無効なら元の位置を返す。
  return currentIndex;
};

// 【補足】初期の activeIndex を決める。優先順位:
// 1. initialKey（以前ハイライトしていた項目の key）が有効な項目として存在すればその位置
//    （項目リストが入れ替わってもユーザーの選択位置を保つため）。
// 2. initialIndex（範囲外なら 0）。
// 3. その位置が disabled なら下方向に次の有効項目へ。
const computeInitialIndex = <T>(
  initialIndex: number,
  items: Array<SelectionListItem<T>>,
  initialKey?: string,
): number => {
  if (items.length === 0) {
    return 0;
  }

  if (initialKey !== undefined) {
    for (let i = 0; i < items.length; i++) {
      if (items[i]!.key === initialKey && !items[i]!.disabled) {
        return i;
      }
    }
  }

  let targetIndex = initialIndex;

  if (targetIndex < 0 || targetIndex >= items.length) {
    targetIndex = 0;
  }

  if (items[targetIndex]?.disabled) {
    const nextValid = findNextValidIndex(targetIndex, 'down', items);
    targetIndex = nextValid;
  }

  return targetIndex;
};

// 【補足】2 つの項目配列が「key と disabled の並び」で等しいかを判定する。
// 親コンポーネントが毎回新しい配列を作って渡しても、中身が同じなら状態を変えない
// （不要な再初期化・再レンダリングを防ぐ）ために使う。
const areItemsStructurallyEqual = <T>(
  a: Array<SelectionListItem<T>>,
  b: Array<SelectionListItem<T>>,
): boolean => {
  if (a === b) {
    return true;
  }

  if (a.length !== b.length) {
    return false;
  }

  for (let i = 0; i < a.length; i++) {
    if (a[i]?.key !== b[i]?.key || a[i]?.disabled !== b[i]?.disabled) {
      return false;
    }
  }

  return true;
};

// 【補足】状態遷移を担う純粋関数（reducer）。同じ state を返すと React は再レンダリングを省略する。
function selectionListReducer<T>(
  state: SelectionListState<T>,
  action: SelectionListAction<T>,
): SelectionListState<T> {
  switch (action.type) {
    case 'SET_ACTIVE_INDEX': {
      const { index, items } = action.payload;

      // Only update if index actually changed and is valid
      //
      // 日本語
      // 位置が実際に変化し、新しい位置が有効な場合だけ更新する。
      if (index === state.activeIndex) {
        return state;
      }

      if (index >= 0 && index < items.length) {
        return { ...state, activeIndex: index, pendingHighlight: true };
      }
      return state;
    }

    case 'MOVE_UP': {
      const { items } = action.payload;
      const newIndex = findNextValidIndex(state.activeIndex, 'up', items);
      if (newIndex !== state.activeIndex) {
        return { ...state, activeIndex: newIndex, pendingHighlight: true };
      }
      return state;
    }

    case 'MOVE_DOWN': {
      const { items } = action.payload;
      const newIndex = findNextValidIndex(state.activeIndex, 'down', items);
      if (newIndex !== state.activeIndex) {
        return { ...state, activeIndex: newIndex, pendingHighlight: true };
      }
      return state;
    }

    case 'SELECT_CURRENT': {
      return { ...state, pendingSelect: true };
    }

    case 'INITIALIZE': {
      // 【補足】props の initialIndex / items が変わったときの同期処理。
      // initialIndex が変わっていなければ、ユーザーが移動した後の項目 key（activeKey）を
      // 優先して位置を復元する。initialIndex が変わった場合は呼び出し側の指定を優先する。
      // 位置も項目構造も変わらなければ state をそのまま返す（再レンダリングなし）。
      const { initialIndex, items } = action.payload;
      const initialIndexChanged = initialIndex !== state.initialIndex;
      const activeKey =
        !initialIndexChanged && state.activeIndex !== state.initialIndex
          ? state.items[state.activeIndex]?.key
          : undefined;
      const targetIndex = computeInitialIndex(initialIndex, items, activeKey);
      const itemsStructurallyEqual = areItemsStructurallyEqual(
        items,
        state.items,
      );

      if (
        !initialIndexChanged &&
        targetIndex === state.activeIndex &&
        itemsStructurallyEqual
      ) {
        return state;
      }

      return {
        ...state,
        items: itemsStructurallyEqual ? state.items : items,
        activeIndex: targetIndex,
        initialIndex,
        pendingHighlight: false,
      };
    }

    case 'CLEAR_PENDING_FLAGS': {
      return {
        ...state,
        pendingHighlight: false,
        pendingSelect: false,
      };
    }

    default: {
      // 【補足】網羅性チェック（exhaustive check）: すべての case を処理していれば action は
      // never 型になる。新しいアクション型を追加して case を書き忘れるとここでコンパイルエラーになる。
      const exhaustiveCheck: never = action;
      debugLogger.error(`Unknown selection list action: ${exhaustiveCheck}`);
      return state;
    }
  }
}

/**
 * A headless hook that provides keyboard navigation and selection logic
 * for list-based selection components like radio buttons and menus.
 *
 * Features:
 * - Keyboard navigation with j/k and arrow keys
 * - Selection with Enter key
 * - Numeric quick selection (when showNumbers is true)
 * - Handles disabled items (skips them during navigation)
 * - Wrapping navigation (last to first, first to last)
 *
 * 日本語
 * ラジオボタンやメニューなど、リスト形式の選択コンポーネント向けに、キーボード操作と
 * 選択ロジックを提供するヘッドレスフック。
 *
 * 機能:
 * - j/k と矢印キーによるキーボード移動
 * - Enter キーによる選択
 * - 数字キーによる直接選択（showNumbers が true のとき）
 * - 無効な項目の扱い（移動時にスキップする）
 * - 端での折り返し移動（最後→最初、最初→最後）
 *
 * 【補足】戻り値は activeIndex（描画側がハイライトに使う）と、マウス操作等から位置を
 * 変える setActiveIndex / selectIndex。描画は呼び出し側コンポーネントが行う。
 */
export function useSelectionList<T>({
  items,
  initialIndex = 0,
  onSelect,
  onHighlight,
  isFocused = true,
  showNumbers = false,
  disableVimNav = false,
}: UseSelectionListOptions<T>): UseSelectionListResult {
  const [state, dispatch] = useReducer(selectionListReducer<T>, {
    activeIndex: computeInitialIndex(initialIndex, items),
    initialIndex,
    pendingHighlight: false,
    pendingSelect: false,
    items,
  });
  // 【補足】numberInputRef: 入力途中の数字文字列（例: "1" の後に "2" を待っている状態）。
  // numberInputTimer: 次の桁を待つタイマー。どちらも描画に影響しないので useRef で持つ。
  const numberInputRef = useRef('');
  const numberInputTimer = useRef<NodeJS.Timeout | null>(null);

  // Initialize/synchronize state when initialIndex or items change
  // initialIndex や items が変わったときに状態を初期化・同期する
  useEffect(() => {
    dispatch({ type: 'INITIALIZE', payload: { initialIndex, items } });
  }, [initialIndex, items]);

  // Handle side effects based on state changes
  //
  // 日本語
  // 状態の変化に伴う副作用を処理する。
  // 【補足】reducer が立てた pending フラグを見て onHighlight / onSelect を実際に呼び、
  // 呼んだらフラグを下ろす（CLEAR_PENDING_FLAGS）。onSelect は disabled 項目では呼ばない。
  useEffect(() => {
    let needsClear = false;

    if (state.pendingHighlight && items[state.activeIndex]) {
      onHighlight?.(items[state.activeIndex]!.value);
      needsClear = true;
    }

    if (state.pendingSelect && items[state.activeIndex]) {
      const currentItem = items[state.activeIndex];
      if (currentItem && !currentItem.disabled) {
        onSelect(currentItem.value);
      }
      needsClear = true;
    }

    if (needsClear) {
      dispatch({ type: 'CLEAR_PENDING_FLAGS' });
    }
  }, [
    state.pendingHighlight,
    state.pendingSelect,
    state.activeIndex,
    items,
    onHighlight,
    onSelect,
  ]);

  // 【補足】アンマウント時に数字入力待ちのタイマーを止める（`() => () => {...}` は
  // 「クリーンアップ関数を返す effect」で、本体は何もしない）。
  useEffect(
    () => () => {
      if (numberInputTimer.current) {
        clearTimeout(numberInputTimer.current);
      }
    },
    [],
  );

  useKeypress(
    (key) => {
      const { sequence, name } = key;
      const isNumeric = showNumbers && /^[0-9]$/.test(sequence);

      // Clear number input buffer on non-numeric key press
      //
      // 日本語
      // 数字以外のキーが押されたら、入力途中の番号を消す。
      if (!isNumeric && numberInputTimer.current) {
        clearTimeout(numberInputTimer.current);
        numberInputRef.current = '';
      }

      if (keyMatchers[Command.SELECTION_UP](key)) {
        if (disableVimNav && key.name === 'k' && !key.ctrl) {
          // Skip bare 'k' — let the caller's printable-char handler use it
          // 修飾なしの 'k' は無視し、呼び出し側の文字入力ハンドラーに使わせる
        } else {
          dispatch({ type: 'MOVE_UP', payload: { items } });
          return;
        }
      }

      if (keyMatchers[Command.SELECTION_DOWN](key)) {
        if (disableVimNav && key.name === 'j' && !key.ctrl) {
          // Skip bare 'j' — let the caller's printable-char handler use it
          // 修飾なしの 'j' は無視し、呼び出し側の文字入力ハンドラーに使わせる
        } else {
          dispatch({ type: 'MOVE_DOWN', payload: { items } });
          return;
        }
      }

      if (name === 'return') {
        dispatch({ type: 'SELECT_CURRENT', payload: { items } });
        return;
      }

      // Handle numeric input for quick selection
      //
      // 日本語
      // 直接選択用の数字の入力を処理する。
      if (isNumeric) {
        if (numberInputTimer.current) {
          clearTimeout(numberInputTimer.current);
        }

        const newNumberInput = numberInputRef.current + sequence;
        numberInputRef.current = newNumberInput;

        const targetIndex = Number.parseInt(newNumberInput, 10) - 1;

        // Single '0' is invalid (1-indexed)
        // 単独の '0' は無効（番号は 1 始まり）
        // 【補足】ただし "0" の後に続く入力（例: "05"）を待つため、バッファはタイマーまで保持する。
        if (newNumberInput === '0') {
          numberInputTimer.current = setTimeout(() => {
            numberInputRef.current = '';
          }, NUMBER_INPUT_TIMEOUT_MS);
          return;
        }

        if (targetIndex >= 0 && targetIndex < items.length) {
          dispatch({
            type: 'SET_ACTIVE_INDEX',
            payload: { index: targetIndex, items },
          });

          // If the number can't be a prefix for another valid number, select immediately
          //
          // 日本語
          // 入力した番号を先頭に持つ別の有効な番号がなければ、その場で選択する。
          // 【補足】例: 項目が 15 個で "1" を押した場合、"10"〜"15" の可能性があるので待つ。
          // "2" を押した場合 "20" > 15 なので即決定する。
          const potentialNextNumber = Number.parseInt(newNumberInput + '0', 10);
          if (potentialNextNumber > items.length) {
            dispatch({
              type: 'SELECT_CURRENT',
              payload: { items },
            });
            numberInputRef.current = '';
          } else {
            // Otherwise wait for more input or timeout
            //
            // 日本語
            // それ以外は次の入力か時間切れを待つ。
            numberInputTimer.current = setTimeout(() => {
              dispatch({
                type: 'SELECT_CURRENT',
                payload: { items },
              });
              numberInputRef.current = '';
            }, NUMBER_INPUT_TIMEOUT_MS);
          }
        } else {
          // Number is out of bounds
          //
          // 日本語
          // 番号が範囲外。
          numberInputRef.current = '';
        }
      }
    },
    // 【補足】フォーカスがあり項目が 1 件以上あるときだけキー入力を受け付ける。
    { isActive: !!(isFocused && items.length > 0) },
  );

  const setActiveIndex = (index: number) => {
    dispatch({
      type: 'SET_ACTIVE_INDEX',
      payload: { index, items },
    });
  };

  // Click-to-choose: move the active index to `index` and select it, the
  // mouse counterpart of arrowing to a row and pressing Enter. Both dispatches
  // are processed against the evolving reducer state in order, so SELECT_CURRENT
  // sees the just-set activeIndex. Disabled rows are ignored (the selection
  // side effect guards on `disabled` too, but bailing here avoids a redundant
  // highlight dispatch).
  //
  // 日本語
  // クリックで選ぶ: アクティブ位置を `index` に移して選択する。矢印キーで行に移動して Enter を
  // 押す操作のマウス版。2 つの dispatch は更新途中の reducer 状態に対して順番に処理されるので、
  // SELECT_CURRENT は直前に設定された activeIndex を参照する。無効な行は無視する（選択の副作用側も
  // `disabled` をチェックしているが、ここで抜けることで余計なハイライト dispatch を避けられる）。
  const selectIndex = (index: number) => {
    if (items[index]?.disabled) return;
    dispatch({ type: 'SET_ACTIVE_INDEX', payload: { index, items } });
    dispatch({ type: 'SELECT_CURRENT', payload: { items } });
  };

  return {
    activeIndex: state.activeIndex,
    setActiveIndex,
    selectIndex,
  };
}
