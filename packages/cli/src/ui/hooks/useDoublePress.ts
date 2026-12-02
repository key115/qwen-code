/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「同じキーを短時間に 2 回押したら実行する」操作（例: Esc 2 回で
// 巻き戻し（rewind）選択を開く）を検出する汎用フック。
// 主な呼び出し元: ui/AppContainer.tsx（handleDoubleEscRewind）、ui/opentui/input-prompt.tsx（rewindPress）。
import { useRef, useCallback, useEffect } from 'react';

// 【補足】2 回目の押下を受け付ける時間窓（ミリ秒）。
const DOUBLE_PRESS_TIMEOUT_MS = 800;

/**
 * Generic double-press detection hook.
 *
 * Returns a callback that should be invoked on each press. On the first
 * press, optionally calls `onPending(true)` and starts a timer. If a
 * second press arrives within 800ms, calls `onDoublePress`. Otherwise,
 * the pending state is cleared after the timeout.
 *
 * 日本語
 * 汎用のダブルプレス（2 回押し）検出フック。
 *
 * 押下のたびに呼び出すべきコールバックを返す。1 回目の押下では（指定があれば）`onPending(true)` を呼び、
 * タイマーを開始する。800ms 以内に 2 回目が来たら `onDoublePress` を呼ぶ。来なければ、
 * タイムアウト後に保留状態をクリアする。
 * 【補足】「保留状態」は UI で「もう一度押すと終了します」のようなヒントを出すために使う。
 *
 * @param onDoublePress Callback fired when a double-press is detected（ダブルプレスを検出したときに呼ばれるコールバック）
 * @param onPending Optional callback to update pending state (for UI hints)（保留状態を更新する任意のコールバック。UI ヒント用）
 * @returns A callback to invoke on each press（押下のたびに呼び出すコールバック）
 */
export function useDoublePress(
  onDoublePress: () => void,
  onPending?: (pending: boolean) => void,
): () => void {
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Clean up timer on unmount
  // アンマウント時にタイマーを片付ける。
  // 【補足】`() => () => {...}` は「クリーンアップ関数を返す effect」。依存配列が [] なのでアンマウント時のみ実行される。
  useEffect(
    () => () => {
      if (timeoutRef.current !== null) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
    },
    [],
  );

  return useCallback(() => {
    if (timeoutRef.current !== null) {
      // Second press within the timeout window
      // 時間窓の中での 2 回目の押下。
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
      onPending?.(false);
      onDoublePress();
    } else {
      // First press — start the timer
      // 1 回目の押下 — タイマーを開始する。
      onPending?.(true);
      timeoutRef.current = setTimeout(() => {
        timeoutRef.current = null;
        onPending?.(false);
      }, DOUBLE_PRESS_TIMEOUT_MS);
    }
  }, [onDoublePress, onPending]);
}
