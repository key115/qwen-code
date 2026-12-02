/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { InputEvent, Key } from '../events/input-event.js';
import useStdin from './use-stdin.js';

type Handler = (input: string, key: Key, event: InputEvent) => void;

type Options = {
  /**
   * Enable or disable capturing of user input.
   * Useful when there are multiple useInput hooks used at once to avoid handling the same input several times.
   *
   * @default true
   */
  // ユーザー入力の受け取りを有効または無効にする。
  // 複数の useInput があるとき、同じ入力を何度も処理するのを防げる。
  // 既定は true。
  isActive?: boolean;
};

function useEventCallback<TArgs extends unknown[], TResult>(
  callback: (...args: TArgs) => TResult,
): (...args: TArgs) => TResult {
  const callbackRef = useRef(callback);

  useLayoutEffect(() => {
    callbackRef.current = callback;
  }, [callback]);

  return useCallback((...args: TArgs) => callbackRef.current(...args), []);
}

/**
 * This hook is used for handling user input.
 * It's a more convenient alternative to using `StdinContext` and listening to `data` events.
 * The callback you pass to `useInput` is called for each character when user enters any input.
 * However, if user pastes text and it's more than one character, the callback will be called only once and the whole string will be passed as `input`.
 *
 * ```
 * import {useInput} from 'ink';
 *
 * const UserInput = () => {
 *   useInput((input, key) => {
 *     if (input === 'q') {
 *       // Exit program
 *     }
 *
 *     if (key.leftArrow) {
 *       // Left arrow key pressed
 *     }
 *   });
 *
 *   return …
 * };
 * ```
 */
// ユーザー入力を扱うフック。
// StdinContext で data イベントを購読する処理を簡略化する。
// キー入力では文字ごとにコールバックを呼ぶが、複数文字の貼り付けでは一度だけ呼び、文字列全体を input に渡す。
// 原文の例では q と左矢印を個別に扱う。
const useInput = (inputHandler: Handler, options: Options = {}) => {
  const { setRawMode, internal_exitOnCtrlC, internal_eventEmitter } =
    useStdin();

  // useLayoutEffect (not useEffect) so that raw mode is enabled synchronously
  // during React's commit phase, before render() returns. With useEffect, raw
  // mode setup is deferred to the next event loop tick via React's scheduler,
  // leaving the terminal in cooked mode — keystrokes echo and the cursor is
  // visible until the effect fires.
  // render() が戻る前に React のコミット中に同期的に raw モードを有効にするため、useLayoutEffect を使う。
  // useEffect では React が次のイベントループまで設定を遅らせるので、それまで通常入力モードのままで文字がエコーされ、カーソルも見えてしまう。
  useLayoutEffect(() => {
    if (options.isActive === false) {
      return;
    }

    setRawMode(true);

    return () => {
      setRawMode(false);
    };
  }, [options.isActive, setRawMode]);

  // Register the listener once on mount so its slot in the EventEmitter's
  // listener array is stable. If isActive were in the effect's deps, the
  // listener would re-append on false→true, moving it behind listeners
  // that registered while it was inactive — breaking
  // stopImmediatePropagation() ordering. useEventCallback keeps the
  // reference stable while reading latest isActive/inputHandler from
  // closure (it syncs via useLayoutEffect, so it's compiler-safe).
  // EventEmitter 内の処理順を固定するため、マウント時に一度だけリスナーを登録する。
  // isActive を依存値にすると false から true に変わるたびに末尾へ移り、無効期間中に登録されたリスナーより後になって stopImmediatePropagation() の順序が崩れる。
  // useEventCallback は参照を固定しつつ最新の isActive と inputHandler を読む。
  // useLayoutEffect で同期するためコンパイラーとも両立する。
  const handleData = useEventCallback((event: InputEvent) => {
    if (options.isActive === false) {
      return;
    }
    const { input, key } = event;

    // If app is not supposed to exit on Ctrl+C, then let input listener handle it
    // Note: discreteUpdates is called at the App level when emitting events,
    // so all listeners are already within a high-priority update context.
    // Ctrl+C で終了しない設定なら入力リスナーに処理させる。
    // App がイベントの発行時に discreteUpdates を呼ぶため、どのリスナーもすでに高優先度の更新内にある。
    if (!(input === 'c' && key.ctrl) || !internal_exitOnCtrlC) {
      inputHandler(input, key, event);
    }
  });

  useEffect(() => {
    internal_eventEmitter?.on('input', handleData);

    return () => {
      internal_eventEmitter?.removeListener('input', handleData);
    };
  }, [internal_eventEmitter, handleData]);
};

export default useInput;
