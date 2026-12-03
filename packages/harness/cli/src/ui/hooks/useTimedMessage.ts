/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useCallback, useRef, useEffect } from 'react';

/**
 * A hook to manage a state value that automatically resets to null after a duration.
 * Useful for transient UI messages, hints, or warnings.
 *
 * When `persist` is passed as the second argument to `showMessage`, the auto-
 * clear timer is skipped and the message stays visible until explicitly replaced.
 */
// 指定時間後に自動で null に戻る状態を管理するフック。
// 一時的な UI メッセージ、ヒント、警告などに使う。
// showMessage の第 2 引数に persist を渡すと、自動消去のタイマーを開始せず、明示的に置き換えるまで表示を保つ。
// 【補足】このファイルの役割: 上記フックの定義のみ。呼び出し元は ui/AppContainer.tsx
// （キュー操作のエラーメッセージ、展開ヒントの一時表示など）。
// 戻り値は [現在のメッセージ, 表示関数] のタプル。表示関数に null を渡すと即座に消える。
// 新しいメッセージを出すたびに前のタイマーを解除するので、連続で呼んでも最後のメッセージから数えて消える。
export function useTimedMessage<T>(durationMs: number) {
  const [message, setMessage] = useState<T | null>(null);
  const timeoutRef = useRef<NodeJS.Timeout | null>(null);

  const showMessage = useCallback(
    (msg: T | null, persist?: boolean) => {
      setMessage(msg);
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
      if (msg !== null && !persist) {
        timeoutRef.current = setTimeout(() => {
          setMessage(null);
        }, durationMs);
      }
    },
    [durationMs],
  );

  // 【補足】アンマウント時に未実行のタイマーを解除する（破棄後に setMessage が呼ばれるのを防ぐ）。
  useEffect(
    () => () => {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
      }
    },
    [],
  );

  return [message, showMessage] as const;
}
