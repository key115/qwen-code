/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useReducer, useRef, useEffect, useCallback } from 'react';
import type { Key } from './useKeypress.js';
import { useKeyMatchers } from './useKeyMatchers.js';
import { Command } from '../key/keyBindings.js';
import { runLogger } from '@qwen-code/core';
import { useRegisterKeyboardContext } from '../contexts/KeyboardContextRegistry.js';
import {
  useRegisterActionHandlers,
  useRegisterFallbackHandler,
} from '../contexts/ActionHandlerRegistry.js';

// 【補足】このファイルの役割: 一覧から 1 項目を選ぶ UI（ラジオボタン、メニュー、確認ダイアログの選択肢など）の
// 「キー操作と選択状態」だけを受け持つヘッドレス（見た目を持たない）フック useSelectionList を定義する。
// 描画は呼び出し側が担い、このフックは「今どの項目にカーソルがあるか（activeIndex）」の管理と、
// 確定・ハイライト時のコールバック呼び出しだけを行う。
// 主な呼び出し元: ui/components/shared/BaseSelectionList.tsx、RadioButtonSelect.tsx、
// DescriptiveRadioButtonSelect.tsx、ProviderSelectionList.tsx、ui/components/AskUserDialog.tsx など。
// キー入力は stdin を直接読むのではなく、KeyboardContextRegistry（どのコンテキストが有効か）と
// ActionHandlerRegistry（'select:next' などの名前付きアクション → ハンドラー）を経由して届く。

// 【補足】一覧の 1 項目。key は項目を一意に識別する文字列、value は確定時に onSelect へ渡す任意の値
// （ジェネリクス T。Java の List<T> の T と同じ考え方）。
// disabled の項目はカーソル移動で飛ばされ、hideNumber の項目は番号表示と数字選択の対象外になる。
export interface SelectionListItem<T> {
  key: string;
  value: T;
  disabled?: boolean;
  hideNumber?: boolean;
}

// 【補足】reducer 内では value（型 T）が不要なので、key/disabled/hideNumber だけに絞った型を使う。
// こうすると reducer をジェネリクスにせずに済み、項目の等価判定（areBaseItemsEqual）も軽くなる。
interface BaseSelectionItem {
  key: string;
  disabled?: boolean;
  hideNumber?: boolean;
}

// 【補足】フックに渡すオプション。主なもの:
// - items / initialIndex: 一覧と、最初にカーソルを置く位置。
// - onSelect: Enter や数字入力で確定したときに呼ばれる。onHighlight: カーソルが移動したときに呼ばれる。
// - onCancel: Esc などのキャンセル操作時に呼ばれる（未指定ならキャンセルキーを他のハンドラーへ素通しする）。
// - isFocused: false の間はキー操作を受け付けない（同じ画面に複数の一覧があるときの切り替え用）。
// - showNumbers / enableNumericSelection: 両方 true のときだけ「数字キーで直接選ぶ」機能が有効になる。
// - wrapAround: true なら末尾の次は先頭に戻る。既定は false（端で止まる）。
// - focusKey: 外部からカーソル位置を key で指定したいときに使う。
export interface UseSelectionListOptions<T> {
  /** Match arrow navigation to the rendered layout; existing lists stay vertical. */
  // 矢印キーでの移動方向を表示の向きとそろえる。
  // 既存の一覧は縦向きのまま。
  orientation?: 'vertical' | 'horizontal';
  items: Array<SelectionListItem<T>>;
  initialIndex?: number;
  onSelect: (value: T) => void;
  onCancel?: () => void;
  onHighlight?: (value: T) => void;
  isFocused?: boolean;
  showNumbers?: boolean;
  enableNumericSelection?: boolean;
  /** Preview lists use digits to focus an option, leaving confirmation to Enter. */
  // プレビュー一覧では数字で選択肢にフォーカスし、Enter で確定する。
  selectOnNumericInput?: boolean;
  wrapAround?: boolean;
  focusKey?: string;
  /**
   * When true, prevents Enter from confirming the current selection,
   * allowing a sibling component (e.g. an inline TextInput) to handle it.
   */
  // true なら Enter で現在の選択を確定せず、行内の TextInput などの兄弟コンポーネントに処理を委ねる。
  suppressAccept?: boolean;
}

export interface UseSelectionListResult {
  activeIndex: number;
  setActiveIndex: (index: number) => void;
}

// 【補足】reducer が管理する内部状態。
// pendingHighlight / pendingSelect は「コールバックを呼ぶべき」という予約フラグ。
// reducer は純粋関数（副作用を持たない関数）でなければならないため、onSelect などを reducer 内で直接呼ばず、
// フラグを立てておき、後続の useEffect（「状態の変化に伴う副作用を処理する」部分）で呼んでからフラグを下ろす。
interface SelectionListState {
  activeIndex: number;
  initialIndex: number;
  pendingHighlight: boolean;
  pendingSelect: boolean;
  items: BaseSelectionItem[];
  wrapAround: boolean;
}

// 【補足】reducer が受け付けるアクションの型。TypeScript の「判別可能なユニオン型（discriminated union）」で、
// type フィールドの値によって payload の形が決まる。Java の sealed interface と各実装クラスを
// 1 つの型定義にまとめたようなもので、switch (action.type) の各 case 内では payload の型が自動で絞り込まれる。
type SelectionListAction =
  | {
      type: 'SET_ACTIVE_INDEX';
      payload: {
        index: number;
      };
    }
  | {
      type: 'MOVE_UP';
    }
  | {
      type: 'MOVE_DOWN';
    }
  | {
      type: 'SELECT_CURRENT';
    }
  | {
      type: 'INITIALIZE';
      payload: {
        initialIndex: number;
        items: BaseSelectionItem[];
        wrapAround: boolean;
      };
    }
  | {
      type: 'CLEAR_PENDING_FLAGS';
    };

// 【補足】数字入力の待ち時間（ミリ秒）。項目が 10 個以上あると「1」を押した時点では
// 「1 番」なのか「10〜19 番」の入力途中なのか区別できないため、この時間だけ次の数字を待つ。
const NUMBER_INPUT_TIMEOUT_MS = 1000;
// 【補足】1 回のキーイベントにまとめて届いた数字列（と末尾の改行）にマッチする正規表現。
// 端末では素早い入力や貼り付けで「12\r」のように複数文字が 1 イベントにまとまって届くことがあるため、
// 数字列全体を受け取る。末尾に改行があれば「確定まで含む入力」とみなす（shouldCommit）。
const COALESCED_NUMERIC_INPUT_RE = /^([0-9]+)(\r\n|\r|\n)?$/;

// 【補足】キーイベントが数字入力なら { 数字列, 改行で確定済みか } を返し、そうでなければ null を返す。
// Ctrl/Alt/Cmd 付きのキーはショートカットなので数字入力として扱わない。
function getNumericInput(
  key: Key,
): { digits: string; shouldCommit: boolean } | null {
  if (key.ctrl || key.alt || key.cmd) {
    return null;
  }

  const match = COALESCED_NUMERIC_INPUT_RE.exec(key.sequence);
  if (!match) {
    return null;
  }

  return {
    digits: match[1],
    shouldCommit: match[2] !== undefined,
  };
}

/**
 * Helper function to find the next enabled index in a given direction, supporting wrapping.
 */
// 指定方向で次の有効な項目の位置を探す。
// 端から反対側への折り返しにも対応する。
const findNextValidIndex = (
  currentIndex: number,
  direction: 'up' | 'down',
  items: BaseSelectionItem[],
  wrapAround = true,
): number => {
  const len = items.length;
  if (len === 0) return currentIndex;

  let nextIndex = currentIndex;
  const step = direction === 'down' ? 1 : -1;

  for (let i = 0; i < len; i++) {
    const candidateIndex = nextIndex + step;

    if (wrapAround) {
      // Calculate the next index, wrapping around if necessary.
      // We add `len` before the modulo to ensure a positive result in JS for negative steps.
      // 必要に応じて端で折り返し、次の位置を計算する。
      // JavaScript では負の移動量でも正の結果になるよう、剰余を取る前に len を足す。
      nextIndex = (candidateIndex + len) % len;
    } else {
      if (candidateIndex < 0 || candidateIndex >= len) {
        // Out of bounds and wrapping is disabled
        // 範囲外に出ており、端での折り返しも無効。
        return currentIndex;
      }
      nextIndex = candidateIndex;
    }

    if (!items[nextIndex]?.disabled) {
      return nextIndex;
    }

    if (!wrapAround) {
      // If the item is disabled and we're not wrapping, we continue searching
      // in the same direction, but we must stop if we hit the bounds.
      // 項目が無効で折り返しもしない場合は、端に達するまで同じ方向を探す。
      if (
        (direction === 'down' && nextIndex === len - 1) ||
        (direction === 'up' && nextIndex === 0)
      ) {
        return currentIndex;
      }
    }
  }

  // If all items are disabled, return the original index
  // 全項目が無効なら元の位置を返す。
  return currentIndex;
};

// 【補足】初期カーソル位置を決める。優先順位は次のとおり。
// 1. initialKey が指定され、その key の有効な項目があればその位置（項目の並びが変わっても選択を保つため）。
// 2. initialIndex が範囲外なら 0 に補正する。
// 3. その位置の項目が disabled なら、下方向（折り返しあり）で最初の有効な項目に移す。
const computeInitialIndex = (
  initialIndex: number,
  items: BaseSelectionItem[],
  initialKey?: string,
): number => {
  if (items.length === 0) {
    return 0;
  }

  if (initialKey !== undefined) {
    for (let i = 0; i < items.length; i++) {
      if (items[i].key === initialKey && !items[i].disabled) {
        return i;
      }
    }
  }

  let targetIndex = initialIndex;

  if (targetIndex < 0 || targetIndex >= items.length) {
    targetIndex = 0;
  }

  if (items[targetIndex]?.disabled) {
    const nextValid = findNextValidIndex(targetIndex, 'down', items, true);
    targetIndex = nextValid;
  }

  return targetIndex;
};

// 【補足】useReducer に渡す reducer。現在の状態とアクションを受け取り、新しい状態を返す。
// 状態を変えない場合は同じオブジェクト（state）をそのまま返し、React に再描画が不要だと伝える。
// 変える場合は { ...state, ... }（スプレッド構文でコピーして一部を上書き）で新しいオブジェクトを作る。
// Java のように既存オブジェクトのフィールドを書き換えると React が変化を検知できないため、必ず新規作成する。
function selectionListReducer(
  state: SelectionListState,
  action: SelectionListAction,
): SelectionListState {
  switch (action.type) {
    case 'SET_ACTIVE_INDEX': {
      const { index } = action.payload;
      const { items } = state;

      // Only update if index actually changed and is valid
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
      const { items, wrapAround } = state;
      const newIndex = findNextValidIndex(
        state.activeIndex,
        'up',
        items,
        wrapAround,
      );
      if (newIndex !== state.activeIndex) {
        return { ...state, activeIndex: newIndex, pendingHighlight: true };
      }
      return state;
    }

    case 'MOVE_DOWN': {
      const { items, wrapAround } = state;
      const newIndex = findNextValidIndex(
        state.activeIndex,
        'down',
        items,
        wrapAround,
      );
      if (newIndex !== state.activeIndex) {
        return { ...state, activeIndex: newIndex, pendingHighlight: true };
      }
      return state;
    }

    case 'SELECT_CURRENT': {
      return { ...state, pendingSelect: true };
    }

    case 'INITIALIZE': {
      const { initialIndex, items, wrapAround } = action.payload;
      // 【補足】initialIndex が前回と同じなら「項目一覧だけが変わった」ケース（検索で絞り込まれた等）なので、
      // 現在カーソルがある項目の key を覚えておき、新しい一覧でも同じ項目にカーソルを残す。
      // initialIndex 自体が変わった場合は呼び出し側の指定を優先し、key による引き継ぎはしない。
      const activeKey =
        initialIndex === state.initialIndex
          ? state.items[state.activeIndex]?.key
          : undefined;

      // We don't need to check for equality here anymore as it is handled in the effect
      // 等価性はエフェクトで確認するので、ここでの比較は不要。
      const targetIndex = computeInitialIndex(initialIndex, items, activeKey);

      return {
        ...state,
        items,
        initialIndex,
        activeIndex: targetIndex,
        pendingHighlight: false,
        wrapAround,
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
      // 【補足】網羅性チェック（exhaustive check）。全アクションを case で処理していれば、ここでの action の型は
      // never（どの値も取り得ない型）になる。アクションを追加して case を書き忘れるとコンパイルエラーになる。
      const exhaustiveCheck: never = action;
      runLogger.warn(`Unknown selection list action: ${exhaustiveCheck}`);
      return state;
    }
  }
}

// 【補足】2 つの項目一覧が選択ロジック上同じかを、key と disabled だけで判定する。
// 呼び出し側は描画ごとに新しい配列を作りがちなので、参照比較（===）だけだと毎回「変わった」と判定され、
// INITIALIZE が無駄に走ってカーソル位置がリセットされかねない。中身で比べることでそれを防ぐ。
function areBaseItemsEqual(
  a: BaseSelectionItem[],
  b: BaseSelectionItem[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;

  for (let i = 0; i < a.length; i++) {
    if (a[i].key !== b[i].key || a[i].disabled !== b[i].disabled) {
      return false;
    }
  }

  return true;
}

function toBaseItems<T>(
  items: Array<SelectionListItem<T>>,
): BaseSelectionItem[] {
  return items.map(({ key, disabled, hideNumber }) => ({
    key,
    disabled,
    hideNumber,
  }));
}

/**
 * A headless hook that provides keyboard navigation and selection logic
 * for list-based selection components like radio buttons and menus.
 *
 * Features:
 * - Keyboard navigation with arrow keys
 * - Selection with Enter key
 * - Numeric quick selection (when showNumbers is true)
 * - Handles disabled items (skips them during navigation)
 * - Hard-stop navigation by default (stops at first/last items)
 * - Optional wrap-around navigation (opt-in via wrapAround=true)
 */
// 一覧形式の選択コンポーネント（ラジオボタンやメニューなど）向けに、キーボード操作と選択の処理を提供する
// ヘッドレスフック（見た目を持たず、状態とロジックだけを提供するフック）。
//
// 主な機能:
// - 矢印キーによるカーソル移動
// - Enter キーによる確定
// - 数字キーによる直接選択（showNumbers が true のとき）
// - 無効（disabled）な項目は移動時に飛ばす
// - 既定では先頭・末尾で止まる（ハードストップ）
// - wrapAround=true を指定すると端から反対側へ折り返す
//
// 【補足】戻り値は { activeIndex, setActiveIndex }。呼び出し側は activeIndex を見て強調表示する行を決め、
// 外部から位置を変えたいときに setActiveIndex を呼ぶ。
export function useSelectionList<T>({
  orientation = 'vertical',
  items,
  initialIndex = 0,
  onSelect,
  onCancel,
  onHighlight,
  isFocused = true,
  showNumbers = false,
  enableNumericSelection = true,
  selectOnNumericInput = true,
  wrapAround = false,
  focusKey,
  suppressAccept = false,
}: UseSelectionListOptions<T>): UseSelectionListResult {
  const match = useKeyMatchers();
  const baseItems = toBaseItems(items);

  const [state, dispatch] = useReducer(selectionListReducer, {
    activeIndex: computeInitialIndex(initialIndex, baseItems),
    initialIndex,
    pendingHighlight: false,
    pendingSelect: false,
    items: baseItems,
    wrapAround,
  });
  // 【補足】入力途中の数字列と、その待機タイマー。描画に影響しない値なので useState ではなく useRef に持つ
  // （useRef の値は変更しても再描画を起こさず、描画をまたいで保持される）。
  const numberInputRef = useRef('');
  const numberInputTimer = useRef<NodeJS.Timeout | null>(null);

  // 【補足】直前の描画時の値を覚えておき、次の描画で「変わったか」を自前で比較するための ref 群。
  const prevBaseItemsRef = useRef(baseItems);
  const prevInitialIndexRef = useRef(initialIndex);
  const prevWrapAroundRef = useRef(wrapAround);
  const lastProcessedFocusKeyRef = useRef<string | undefined>(undefined);

  // Handle programmatic focus changes via focusKey
  // focusKey によるプログラムからのフォーカス変更を扱う。
  useEffect(() => {
    if (focusKey === undefined) {
      lastProcessedFocusKeyRef.current = undefined;
      return;
    }

    // 【補足】同じ focusKey を処理済みなら何もしない。これがないと、ユーザーが矢印キーでカーソルを動かした後も
    // items が変わるたびに focusKey の位置へ引き戻されてしまう。
    if (focusKey === lastProcessedFocusKeyRef.current) return;

    const index = items.findIndex(
      (item) => item.key === focusKey && !item.disabled,
    );
    if (index !== -1) {
      lastProcessedFocusKeyRef.current = focusKey;
      dispatch({ type: 'SET_ACTIVE_INDEX', payload: { index } });
    }
  }, [focusKey, items]);

  // Initialize/synchronize state when initialIndex or items change.
  // Intentionally runs every render: the ref comparisons below are the guard,
  // so a dependency array would duplicate that logic.
  // initialIndex または items が変わったときに状態を初期化または同期する。
  // 後続の参照比較で必要性を判断するため、意図的に毎回の描画で実行する。
  // 依存配列を設けると同じ判定が重複する。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    const baseItemsChanged = !areBaseItemsEqual(
      prevBaseItemsRef.current,
      baseItems,
    );
    const initialIndexChanged = prevInitialIndexRef.current !== initialIndex;
    const wrapAroundChanged = prevWrapAroundRef.current !== wrapAround;

    if (baseItemsChanged || initialIndexChanged || wrapAroundChanged) {
      dispatch({
        type: 'INITIALIZE',
        payload: { initialIndex, items: baseItems, wrapAround },
      });
      prevBaseItemsRef.current = baseItems;
      prevInitialIndexRef.current = initialIndex;
      prevWrapAroundRef.current = wrapAround;
    }
  });

  // Handle side effects based on state changes
  // 状態の変化に伴う副作用を処理する。
  useEffect(() => {
    let needsClear = false;

    if (state.pendingHighlight && items[state.activeIndex]) {
      onHighlight?.(items[state.activeIndex].value);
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

  // 【補足】アンマウント時のクリーンアップ。useEffect が返す関数はアンマウント時に呼ばれる。
  // 待機中の数字入力タイマーが残っていると、破棄後に dispatch が走ってしまうため解除する。
  useEffect(
    () => () => {
      if (numberInputTimer.current) {
        clearTimeout(numberInputTimer.current);
      }
    },
    [],
  );

  const itemsLength = items.length;

  // Build a mapping from display number (1-based) to actual array index,
  // skipping items with hideNumber. This keeps numeric quick-selection
  // consistent with the visible numbering.
  // hideNumber の項目を飛ばし、1 から始まる表示番号と実際の配列位置の対応表を作る。
  // 数字による直接選択を画面の番号と一致させる。
  const displayNumberToIndex = useRef(new Map<number, number>());
  const numberedItemCount = useRef(0);
  // 【補足】下の { ... } はただのブロック文で、描画のたびに最新の items から対応表を作り直す。
  // 例: items が [A, B(hideNumber), C] なら、表示番号 1 → 位置 0、表示番号 2 → 位置 2 となる。
  {
    const map = new Map<number, number>();
    let count = 0;
    for (let i = 0; i < items.length; i++) {
      if (!items[i].hideNumber) {
        count++;
        map.set(count, i);
      }
    }
    displayNumberToIndex.current = map;
    numberedItemCount.current = count;
  }

  // Numeric quick-selection: type a number to jump directly to that item.
  // Movement (UP/DOWN) and selection (ENTER) are handled by Select context
  // action handlers above; this fallback handler processes numeric input
  // that doesn't match any action.
  // 数字を入力してその項目へ直接移動する。
  // 上下移動と Enter による確定は先の Select コンテキストのアクションが処理し、この予備のハンドラーはどのアクションにも一致しない数字を扱う。
  // 【補足】戻り値 true は「このキーを処理した（他へ渡さない）」、false は「処理していない」を意味する。
  // 数字入力の流れ（例: 番号付きの項目が 12 個）:
  // 1. 「1」を押す → 1 番にカーソル移動。ただし 10〜12 番の入力途中かもしれないので 1 秒待つ。
  // 2. 1 秒以内に「2」を押す → バッファーが「12」になり 12 番へ移動。「120」はあり得ないので即確定。
  // 3. 何も押さずに 1 秒経過 → タイマーで 1 番を確定（SELECT_CURRENT）。
  // selectOnNumericInput=false の場合は、カーソル移動だけ行い確定は Enter に任せる。
  const handleNumericKeypress = useCallback(
    (key: Key) => {
      const numericInput =
        enableNumericSelection && showNumbers ? getNumericInput(key) : null;
      const isNumeric = numericInput !== null;

      // Clear number input buffer on non-numeric key press
      // 数字以外のキーが押されたら、入力途中の番号を消す。
      if (!isNumeric && numberInputTimer.current) {
        clearTimeout(numberInputTimer.current);
        numberInputRef.current = '';
      }

      // Handle numeric input for quick selection
      // 直接選択用の数字の入力を処理する。
      if (isNumeric) {
        if (numberInputTimer.current) {
          clearTimeout(numberInputTimer.current);
        }

        const newNumberInput = numberInputRef.current + numericInput.digits;
        numberInputRef.current = newNumberInput;

        const displayNumber = Number.parseInt(newNumberInput, 10);
        const maxDisplayNumber = numberedItemCount.current;

        // Single '0' is invalid (1-indexed)
        // 番号は 1 から始まるので 0 単独は無効。
        if (newNumberInput === '0') {
          numberInputTimer.current = setTimeout(() => {
            numberInputRef.current = '';
          }, NUMBER_INPUT_TIMEOUT_MS);
          return true;
        }

        const targetIndex = displayNumberToIndex.current.get(displayNumber);

        if (targetIndex !== undefined) {
          dispatch({
            type: 'SET_ACTIVE_INDEX',
            payload: { index: targetIndex },
          });

          if (!selectOnNumericInput && !numericInput.shouldCommit) {
            numberInputRef.current = '';
            return true;
          }

          // If the number can't be a prefix for another valid number, select immediately
          // 入力した番号を先頭に持つ別の有効な番号がなければ、その場で選択する。
          // 【補足】末尾に 0 を足した数（「1」なら 10）が最大番号を超えるなら、これ以上桁が増える余地はない。
          const potentialNextNumber = Number.parseInt(newNumberInput + '0', 10);
          if (
            numericInput.shouldCommit ||
            potentialNextNumber > maxDisplayNumber
          ) {
            dispatch({
              type: 'SELECT_CURRENT',
            });
            numberInputRef.current = '';
          } else {
            // Otherwise wait for more input or timeout
            // それ以外は次の入力か時間切れを待つ。
            numberInputTimer.current = setTimeout(() => {
              dispatch({
                type: 'SELECT_CURRENT',
              });
              numberInputRef.current = '';
            }, NUMBER_INPUT_TIMEOUT_MS);
          }
        } else if (displayNumber > maxDisplayNumber) {
          // Number is out of bounds
          // 番号が範囲外。
          numberInputRef.current = '';
        } else {
          // Partial input that might become valid with more digits
          // 数字を足せば有効になる可能性がある入力途中の番号。
          numberInputTimer.current = setTimeout(() => {
            numberInputRef.current = '';
          }, NUMBER_INPUT_TIMEOUT_MS);
        }
        return true;
      }
      return false;
    },
    [dispatch, enableNumericSelection, selectOnNumericInput, showNumbers],
  );

  // ─── Keyboard Context Registration (Phase 1) ───
  // キーボードコンテキストの登録（第 1 段階）。
  // 【補足】フォーカスがあり項目が 1 つ以上あるときだけ 'Select' コンテキストを有効にする。
  // 有効なコンテキストに対してだけ、キー → アクション（'select:next' 等）の解決が行われる。
  useRegisterKeyboardContext('Select', !!(isFocused && itemsLength > 0));

  // ─── Select Action Handlers (Phase 2, Step 2.9) ───
  // Action handlers clear the numeric input buffer because navigation/selection
  // keys now bypass handleNumericKeypress (which previously saw ALL keys and
  // cleared the buffer on non-numeric input).
  // Select のアクションハンドラー（第 2 段階、手順 2.9）。
  // 移動と確定のキーは handleNumericKeypress を通らなくなったため、各アクション側で番号バッファーを消す。
  // 以前は同関数が全キーを受け取り、数字以外でバッファーを消していた。
  const clearNumberInput = () => {
    if (numberInputTimer.current) {
      clearTimeout(numberInputTimer.current);
      numberInputTimer.current = null;
    }
    numberInputRef.current = '';
  };

  // 【補足】横向き（horizontal）の一覧では上下キーを移動に使わないが、true を返して「処理済み」とし、
  // 上下キーが他のコンテキストへ漏れないようにしている。横向きの左右移動は下のフォールバックで扱う。
  // suppressAccept が true のときは false を返し、Enter を兄弟コンポーネント（TextInput など）に渡す。
  // onCancel が無い場合も false を返し、キャンセルキーを親側のハンドラーに委ねる。
  useRegisterActionHandlers(
    'Select',
    {
      'select:previous': () => {
        if (orientation === 'horizontal') return true;
        clearNumberInput();
        dispatch({ type: 'MOVE_UP' });
        return true;
      },
      'select:next': () => {
        if (orientation === 'horizontal') return true;
        clearNumberInput();
        dispatch({ type: 'MOVE_DOWN' });
        return true;
      },
      'select:accept': () => {
        if (suppressAccept) return false;
        clearNumberInput();
        dispatch({ type: 'SELECT_CURRENT' });
        return true;
      },
      'select:cancel': () => {
        if (!onCancel) {
          return false;
        }
        onCancel();
        return true;
      },
    },
    !!(isFocused && itemsLength > 0),
  );

  // Numeric quick-selection: handled as Select context fallback so that
  // action handlers (UP/DOWN/ENTER) run first and only unhandled keys
  // fall through to the numeric input path.
  // 数字での直接選択は Select コンテキストの予備処理で扱う。
  // まず上下移動と Enter のアクションを実行し、未処理のキーだけを数字入力の経路に渡す。
  useRegisterFallbackHandler(
    'Select',
    (key) => {
      if (orientation === 'horizontal') {
        const previous = match[Command.MOVE_LEFT](key);
        const next = match[Command.MOVE_RIGHT](key);
        if (previous || next) {
          clearNumberInput();
          dispatch({ type: previous ? 'MOVE_UP' : 'MOVE_DOWN' });
          return true;
        }
      }
      return handleNumericKeypress(key);
    },
    !!(isFocused && itemsLength > 0),
  );

  const setActiveIndex = (index: number) => {
    dispatch({
      type: 'SET_ACTIVE_INDEX',
      payload: { index },
    });
  };

  return {
    activeIndex: state.activeIndex,
    setActiveIndex,
  };
}
