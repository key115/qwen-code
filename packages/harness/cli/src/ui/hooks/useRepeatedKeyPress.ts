/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef, useCallback, useEffect, useState } from 'react';

// 【補足】このファイルの役割: 「一定時間（windowMs）内に同じキーが何回押されたか」を数えるフック。
// 例: Ctrl+C を 1 回押すと「もう一度押すと終了」と警告し、時間内にもう一度押すと終了する、という二度押し操作に使う。
// - 呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx（Ctrl+C / Ctrl+D の終了確認）、
//   packages/harness/cli/src/ui/components/InputPrompt.tsx（Esc の二度押し、Tab の二度押し）。
// - onRepeat(count) は押すたびに呼ばれ、onReset() は時間切れや resetCount() でカウントが 0 に戻ったときに呼ばれる。
export interface UseRepeatedKeyPressOptions {
  onRepeat?: (count: number) => void;
  onReset?: () => void;
  windowMs: number;
}

export function useRepeatedKeyPress(options: UseRepeatedKeyPressOptions) {
  // 【補足】回数を state（画面表示用）と ref（コールバック内で同期的に最新値を読む用）の両方に持つ。
  // 同じフレーム内で連打されても ref なら正しく数えられる。
  const [pressCount, setPressCount] = useState(0);
  const pressCountRef = useRef(0);
  const timerRef = useRef<NodeJS.Timeout | null>(null);

  // To avoid stale closures
  // クロージャーが古い値を参照するのを避けるため。
  const optionsRef = useRef(options);
  useEffect(() => {
    optionsRef.current = options;
  }, [options]);

  const resetCount = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (pressCountRef.current > 0) {
      pressCountRef.current = 0;
      setPressCount(0);
      optionsRef.current.onReset?.();
    }
  }, []);

  // 【補足】キーが押されたときに呼ぶ。回数を 1 増やし、時間窓のタイマーを張り直す（押すたびに窓が延長される）。
  // 時間切れになると回数を 0 に戻して onReset を呼ぶ。戻り値は今回の押下が何回目か。
  const handlePress = useCallback((): number => {
    const newCount = pressCountRef.current + 1;
    pressCountRef.current = newCount;
    setPressCount(newCount);

    if (timerRef.current) {
      clearTimeout(timerRef.current);
    }

    timerRef.current = setTimeout(() => {
      pressCountRef.current = 0;
      setPressCount(0);
      timerRef.current = null;
      optionsRef.current.onReset?.();
    }, optionsRef.current.windowMs);

    optionsRef.current.onRepeat?.(newCount);

    return newCount;
  }, []);

  useEffect(
    () => () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
    },
    [],
  );

  return { pressCount, handlePress, resetCount };
}
