/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useEffect, useRef } from 'react';

/**
 * Custom hook to manage a timer that increments every second.
 * @param isActive Whether the timer should be running. Inactive timers pause
 * without losing elapsed time.
 * @param resetKey A key that resets the elapsed time to 0 when changed.
 * @returns The elapsed time in seconds.
 */
// 毎秒進むタイマーを管理するフック。
// isActive が無効になったら、経過時間を保持して一時停止する。
// resetKey が変わると経過時間を 0 に戻す。
// 戻り値は経過秒数。
// 【補足】このファイルの役割: 上記フックの定義のみ。呼び出し元は ui/hooks/useLoadingIndicator.ts
// （モデル応答待ちの経過秒数表示）、ui/components/BtwDialog.tsx など。
// resetKey は unknown 型（どんな値でもよいが、使う前に型の確認が必要な型。any より安全）で、
// 値が変わったかどうかの比較（!==）にだけ使う。
export const useTimer = (isActive: boolean, resetKey: unknown) => {
  const [elapsedTime, setElapsedTime] = useState(0);
  const timerRef = useRef<NodeJS.Timeout | null>(null);
  // 【補足】timerRef: 実行中の setInterval の ID。prevResetKeyRef: 前回の resetKey（変化の検出用）。
  // 一時停止中（isActive=false）でも elapsedTime は保持され、再開すると続きから数える。
  const prevResetKeyRef = useRef(resetKey);

  useEffect(() => {
    if (prevResetKeyRef.current !== resetKey) {
      prevResetKeyRef.current = resetKey;
      setElapsedTime(0);
    }

    // Manage interval
    // 繰り返しタイマーを管理する。
    if (isActive) {
      // Clear previous interval unconditionally before starting a new one
      // This handles resetKey changes while active, ensuring a fresh interval start.
      // 新しい繰り返しタイマーを開始する前に、前のタイマーを必ず解除する。
      // 有効なまま resetKey が変わっても、最初から計時し直せる。
      if (timerRef.current) {
        clearInterval(timerRef.current);
      }
      // 【補足】setElapsedTime((prev) => prev + 1) と関数で更新するのは、setInterval のコールバックが
      // 作成時点の古い elapsedTime を閉じ込めて（クロージャー）しまっても、常に最新値から 1 増やせるようにするため。
      timerRef.current = setInterval(() => {
        setElapsedTime((prev) => prev + 1);
      }, 1000);
    } else {
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    }

    return () => {
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [isActive, resetKey]);

  return elapsedTime;
};
