/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';

// 【補足】このファイルの役割: ref に入っている数値（例: ストリーミング中に受信した文字数・トークン数）を
// 一定間隔で読み取り、表示値を滑らかに追従させるアニメーション用フック。
// 主な呼び出し元: packages/cli/src/ui/components/LoadingIndicator.tsx、
// packages/cli/src/ui/opentui/opentui-footer.tsx。
// 値を state ではなく ref で受け取るのは、ストリーミングのチャンクごとに親を再レンダーさせないため
// （表示側だけがこのフックのタイマーで再レンダーされる）。

/**
 * Hook that polls a ref at a fixed interval and smoothly animates the
 * displayed value toward the real value. This avoids jarring jumps when
 * large chunks of characters arrive at once (e.g. tool call args JSON).
 *
 * Animation rules (matching Claude Code's SpinnerAnimationRow):
 * - Gap < 70:   increment by 3 per frame
 * - Gap 70–200: increment by ~20% of gap per frame
 * - Gap > 200:  increment by 50 per frame
 *
 * When the real value decreases (e.g. ref reset to 0), the displayed
 * value snaps immediately — animation only applies to increases.
 *
 * Pass `null` as intervalMs to pause polling entirely.
 *
 *
 * 日本語
 * 一定間隔で ref をポーリングし、表示値を実際の値へ向けて滑らかにアニメーションさせるフック。
 * 大きな文字のかたまりが一度に届いたとき（ツール呼び出し引数の JSON など）の不自然な飛びを避ける。
 *
 * アニメーション規則（Claude Code の SpinnerAnimationRow に合わせている）:
 * - 差 < 70:    1 フレームごとに 3 ずつ増やす
 * - 差 70〜200: 1 フレームごとに差の約 20% ずつ増やす
 * - 差 > 200:   1 フレームごとに 50 ずつ増やす
 *
 * 実際の値が減った場合（ref が 0 にリセットされた等）、表示値は即座にその値へ合わせる —
 * アニメーションは増加時にのみ適用される。
 *
 * intervalMs に `null` を渡すとポーリングを完全に停止する。
 *
 * @param watchRef - The ref to poll for changes.
 *   （変化をポーリングする対象の ref）
 * @param intervalMs - How often to check (ms), or null to pause.
 *   （確認する間隔（ミリ秒）。null なら停止）
 * @returns The smoothly animated value.
 *   （滑らかにアニメーションさせた値）
 */
export function useAnimationFrame(
  watchRef: React.RefObject<number>,
  intervalMs: number | null = 50,
): number {
  const [displayValue, setDisplayValue] = useState(() => watchRef.current);
  const displayRef = useRef(watchRef.current);
  const targetRef = useRef(watchRef.current);

  // Snap down synchronously on render when the external ref drops below the
  // last displayed value (e.g. ref reset to 0 at the start of a new turn).
  // Without this, the previous turn's count would briefly flash before the
  // next interval tick fires. Idempotent under StrictMode double-render.
  //
  // 日本語
  // 外部の ref が直前の表示値より小さくなったら（新しいターンの開始で ref が 0 にリセットされた等）、
  // レンダー中に同期的に値を下げる。これが無いと、次のインターバルの tick が来るまで前のターンの
  // 数値が一瞬表示されてしまう。StrictMode の二重レンダーでも結果は同じ（冪等）。
  const currentTarget = watchRef.current;
  if (currentTarget < displayRef.current) {
    displayRef.current = currentTarget;
    targetRef.current = currentTarget;
  }

  useEffect(() => {
    if (intervalMs === null) return;

    // Re-sync when the interval resumes or the ref changed externally
    // (e.g. ref reset to 0 at new turn start while paused).
    // インターバルが再開したとき、または ref が外部で変わったとき（停止中に新しいターンが始まり
    // ref が 0 にリセットされた等）に同期し直す。
    const current = watchRef.current;
    if (current !== targetRef.current) {
      targetRef.current = current;
      // Snap down immediately (reset), animate up
      // 減少（リセット）は即座に反映し、増加はアニメーションさせる
      if (current < displayRef.current) {
        displayRef.current = current;
        setDisplayValue(current);
      }
    }

    const id = setInterval(() => {
      const realValue = watchRef.current;
      targetRef.current = realValue;

      // Snap down immediately on reset
      // リセット時は即座に値を下げる
      if (realValue < displayRef.current) {
        displayRef.current = realValue;
        setDisplayValue(realValue);
        return;
      }

      const gap = realValue - displayRef.current;
      if (gap <= 0) return;

      // Smooth interpolation: small gaps crawl, large gaps leap
      // 滑らかな補間: 小さな差はゆっくり、大きな差は大きく跳ぶ
      let increment: number;
      if (gap < 70) {
        increment = 3;
      } else if (gap <= 200) {
        increment = Math.max(3, Math.round(gap * 0.2));
      } else {
        increment = 50;
      }

      const next = Math.min(displayRef.current + increment, realValue);
      displayRef.current = next;
      setDisplayValue(next);
    }, intervalMs);

    return () => clearInterval(id);
  }, [watchRef, intervalMs]);

  // Return the lower of state vs current ref so a freshly reset ref is
  // reflected immediately, before setDisplayValue catches up next tick.
  // state と現在の ref の小さい方を返し、リセット直後の ref が、次の tick で setDisplayValue が
  // 追いつく前に即座に反映されるようにする。
  return Math.min(displayValue, currentTarget);
}
