/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect } from 'react';
import {
  useMouseContext,
  type MouseHandler,
  type MouseEvent,
} from '../contexts/MouseContext.js';

// 【補足】このファイルの役割: 端末（TTY）のマウス入力イベントを購読する小さなフック。
// 実体のイベント配信は ../contexts/MouseContext.tsx（stdin のマウスエスケープシーケンスを解析して配る）にあり、
// このフックは「isActive のときだけ購読し、外れたら解除する」ことだけを担う。
// 主な呼び出し元: packages/harness/cli/src/ui/contexts/ScrollProvider.tsx（ホイール／ドラッグでのスクロール）。
// 【補足】`export type { ... }` は型だけを再エクスポートする ESM 構文。実行時コードには残らない。
export type { MouseEvent };

/**
 * A hook that listens for mouse events from stdin.
 *
 * @param onMouseEvent - The callback function to execute on each mouse event.
 * @param options - Options to control the hook's behavior.
 * @param options.isActive - Whether the hook should be actively listening for input.
 */
// 標準入力からのマウスイベントを監視するフック。
// onMouseEvent は各イベントで呼ぶコールバック。
// options で動作を指定し、options.isActive で入力を監視するかどうかを決める。
export function useMouse(
  onMouseEvent: MouseHandler,
  { isActive }: { isActive: boolean },
) {
  const { subscribe, unsubscribe } = useMouseContext();

  // 【補足】依存配列に onMouseEvent が入っているため、呼び出し側が毎回新しい関数を渡すと
  // 購読・解除が毎レンダー起きる。呼び出し側は useCallback で関数を安定させる前提。
  useEffect(() => {
    if (!isActive) {
      return;
    }

    subscribe(onMouseEvent);
    return () => {
      unsubscribe(onMouseEvent);
    };
  }, [isActive, onMouseEvent, subscribe, unsubscribe]);
}
