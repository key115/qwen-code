/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 *
 * Inspired by gemini-cli's `useAnimatedScrollbar` (Google LLC,
 * Apache-2.0). Simplified for stock ink 7 — instead of interpolating
 * RGB colors via a theme + per-frame setInterval, this hook exposes a
 * binary "is the thumb glyph currently emphasised" flag. The terminal
 * doesn't render smooth color fades anyway; the visual benefit is the
 * thumb pop-in / pop-out, which the binary signal already delivers
 * with a fraction of the bookkeeping.
 */

// 【補足】ライセンスヘッダー内の説明の訳: gemini-cli（Google LLC、Apache-2.0）の `useAnimatedScrollbar` に
// 着想を得たもの。素の ink 7 向けに簡略化しており、テーマと毎フレームの setInterval で RGB 色を補間する代わりに、
// 「スクロールバーのつまみ（thumb）を強調表示中か」という二値のフラグを公開する。どのみち端末は滑らかな色の
// フェードを描画しないので、視覚的な効果はつまみが現れる／消えることであり、二値の信号でそれを
// ずっと少ない管理コストで実現できる。
// 【補足】このファイルの役割: スクロール直後だけスクロールバーを目立たせ、一定時間操作が無ければ
// 目立たなくする状態を提供するフック。呼び出し元: packages/cli/src/ui/components/shared/VirtualizedList.tsx。

import { useCallback, useEffect, useRef, useState } from 'react';

export interface UseAnimatedScrollbarOptions {
  /**
   * How long the scrollbar thumb stays emphasised after the most recent
   * `flashScrollbar()` call. Defaults to 1.5s, matching the perceptual
   * window in which a user expects feedback after a scroll input.
   *
   * 日本語
   * 最後の `flashScrollbar()` 呼び出しの後、スクロールバーのつまみを強調表示し続ける時間。
   * 既定は 1.5 秒で、スクロール入力の後にユーザーがフィードバックを期待する知覚上の時間幅に合わせている。
   */
  idleHideMs?: number;
}

export interface AnimatedScrollbarState {
  /**
   * `true` while the user has scrolled recently and the thumb should
   * stand out. Falls back to `false` after `idleHideMs` of inactivity,
   * fading the thumb into the dim track so the bar stops competing
   * with the conversation.
   *
   * 日本語
   * ユーザーが最近スクロールし、つまみを目立たせるべき間は `true`。`idleHideMs` の間操作が無いと
   * `false` に戻り、つまみは暗いトラックに溶け込んで、スクロールバーが会話表示の邪魔をしなくなる。
   */
  isVisible: boolean;
  /**
   * Call from a scroll handler (keyboard, wheel, programmatic) to set
   * `isVisible = true` and reset the idle timer. Idempotent — safe to
   * call on every scroll tick.
   *
   * 日本語
   * スクロールハンドラ（キーボード、ホイール、プログラムによるスクロール）から呼び、`isVisible = true` に
   * してアイドルタイマーをリセットする。冪等（idempotent）なので、スクロールの tick ごとに呼んでも安全。
   */
  flashScrollbar: () => void;
}

export function useAnimatedScrollbar(
  options: UseAnimatedScrollbarOptions = {},
): AnimatedScrollbarState {
  const { idleHideMs = 1500 } = options;
  const [isVisible, setIsVisible] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flashScrollbar = useCallback(() => {
    setIsVisible(true);
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
    }
    // idleHideMs <= 0 disables the auto-hide; useful for tests that want
    // the thumb to stay emphasised so they can assert on it without
    // racing the timer.
    // idleHideMs <= 0 なら自動で隠す処理を無効にする。つまみを強調表示したままにして、
    // タイマーと競合せずに検証したいテストで便利。
    if (idleHideMs <= 0) {
      timerRef.current = null;
      return;
    }
    timerRef.current = setTimeout(() => {
      setIsVisible(false);
      timerRef.current = null;
    }, idleHideMs);
  }, [idleHideMs]);

  // 【補足】`() => () => {...}` はマウント時は何もせず、アンマウント時のクリーンアップだけを返す effect。
  // 残ったタイマーがアンマウント後に setState しないよう解除する。
  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    },
    [],
  );

  return { isVisible, flashScrollbar };
}
