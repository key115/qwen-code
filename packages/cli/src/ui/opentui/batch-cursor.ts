/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * State that key handlers can read synchronously.
 *
 * The renderer hands a burst of keys — a held arrow, or arrows followed by
 * Enter — to the handler registered by the last render. A handler reading the
 * state value acts on the pre-burst value for every key in it: the highlight
 * moves once for the whole burst, Enter commits the row the arrows had not
 * reached yet, and a text buffer submits what it held before the burst typed
 * into it. Handlers read the ref; JSX renders the value.
 *
 * 日本語
 * キーハンドラーが同期的に読める状態。
 *
 * レンダラーは、連続したキー入力（押しっぱなしの矢印キーや、矢印キーの直後の Enter など）を、
 * 最後の描画時に登録されたハンドラーへまとめて渡す。ハンドラーが state の値を読むと、
 * その連続入力のすべてのキーに対して入力前の値で処理してしまう: ハイライトは連続入力全体で
 * 1 回しか動かず、Enter は矢印キーがまだ到達していない行を確定し、テキストバッファーは
 * 連続入力で打たれる前の内容を送信してしまう。ハンドラーは ref を読み、JSX は値を描画する。
 *
 * 【補足】このファイルの役割: React の state（再描画用）と ref（即時読み取り用）に二重に書き込む小さなフックを提供する。
 * setState は次の描画まで反映されないが、ref.current は代入直後から読めるため、同じ描画サイクル内で
 * 連続して呼ばれるキーハンドラーでも最新値を使える。
 * 主な利用元: packages/cli/src/ui/opentui/dialogs-shared.tsx、input-prompt.tsx、session-picker.tsx など
 * OpenTUI の各ダイアログ。
 */

import { useCallback, useRef, useState } from 'react';

// 【補足】数値カーソル（選択中の行番号）用。cursor は描画用、cursorRef はハンドラー用、setCursor は両方を更新する。
// useCallback([]) で setCursor の参照を固定し、依存配列に入れても effect が再実行されないようにしている。
export function useBatchSafeCursor(initial: number | (() => number) = 0) {
  const [cursor, setCursorState] = useState(initial);
  const cursorRef = useRef(cursor);
  cursorRef.current = cursor;
  const setCursor = useCallback((index: number) => {
    cursorRef.current = index;
    setCursorState(index);
  }, []);
  return { cursor, cursorRef, setCursor };
}

/** The same double write for non-numeric state: view modes, check sets, text. （数値以外の状態（ビューの種類、チェック済み集合、テキスト）向けの同じ二重書き込み。） */
export function useBatchSafeState<T>(initial: T | (() => T)) {
  const [value, setValueState] = useState<T>(initial);
  const ref = useRef(value);
  ref.current = value;
  const setValue = useCallback((next: T) => {
    ref.current = next;
    setValueState(next);
  }, []);
  return { value, ref, setValue };
}
