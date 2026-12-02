/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef } from 'react';

// 【補足】このファイルの役割: マウスホイールやスクロールバーのドラッグのように短時間に大量に届く
// 入力イベントを、1 フレーム（既定 16ms）あたり最大 1 回の反映処理（flush）にまとめる React フック。
// 主な呼び出し元: packages/cli/src/ui/components/shared/ScrollableList.tsx（スクロール量を ref に
// 蓄積し、このフックの schedule() で 1 フレーム後にまとめて適用する）。
// OpenTUI 版のマウススクロール（ui/opentui/mouse-scrollbar.ts）のコメントからも参照されている。

/** One 60Hz frame — the coalescing window for burst scroll input. （60Hz の 1 フレーム分。連続スクロール入力をまとめる時間窓） */
export const SCROLL_FRAME_MS = 16;

/**
 * Coalesce a burst of imperative updates into at most one `flush` per frame.
 *
 * Terminal mouse reporting emits one event per row the pointer crosses, so a
 * brisk wheel spin or scrollbar drag fires many events in quick succession.
 * Applying each synchronously forces one Ink reflow + terminal write per event
 * — the source of choppy scrolling. Callers accumulate their intent in their
 * own ref(s) and call `schedule()`; the latest accumulated state is applied
 * once when the timer fires. `cancel()` drops a pending flush (e.g. when a new
 * gesture takes over). The timer is always cleared on unmount.
 *
 * The timer is real (not gated on NODE_ENV), so tests exercise the same path
 * production does; they just need to advance ~`frameMs` before asserting.
 *
 * 日本語
 * 連続する命令的（imperative）な更新を、1 フレームにつき最大 1 回の `flush` にまとめる。
 *
 * ターミナルのマウスレポートはポインタが横切る行ごとに 1 イベントを出すため、ホイールを素早く回したり
 * スクロールバーをドラッグしたりすると大量のイベントが立て続けに発生する。これを 1 件ずつ同期的に
 * 適用すると、イベントごとに Ink の再レイアウト（reflow）とターミナル書き込みが走り、スクロールが
 * カクつく原因になる。呼び出し側は自分の ref に「やりたいこと」を蓄積して `schedule()` を呼び、
 * タイマー発火時に最新の蓄積状態が 1 回だけ適用される。`cancel()` は保留中の flush を破棄する
 * （例: 新しいジェスチャーが主導権を取ったとき）。アンマウント時には必ずタイマーを解除する。
 *
 * タイマーは本物（NODE_ENV で切り替えない）なので、テストも本番と同じ経路を通る。テストではアサート前に
 * 約 `frameMs` だけ時間を進めればよい。
 *
 * 【補足】戻り値 { schedule, cancel } はどちらも useCallback で安定化されており、依存配列に入れても
 * 再レンダーごとに作り直されない。スロットリング（throttle）に近いが、最初の呼び出し時点ではなく
 * frameMs 後に「その時点の最新状態」で 1 回実行する点がポイント。
 */
export function useFrameCoalescedFlush(
  flush: () => void,
  frameMs: number = SCROLL_FRAME_MS,
) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Keep the latest flush without re-arming the timer on every render.
  // 再レンダーのたびにタイマーを張り直さずに、最新の flush を保持しておく。
  // 【補足】flush を依存配列に入れると毎回 run/schedule が作り直されるため、ref 経由で最新版を参照する
  // React の定番パターン（latest ref pattern）。
  const flushRef = useRef(flush);
  flushRef.current = flush;

  const run = useCallback(() => {
    timer.current = null;
    flushRef.current();
  }, []);

  // 【補足】既にタイマーが動いていれば何もしない。これにより 1 フレーム内の多数の schedule() 呼び出しが
  // 1 回の flush に集約される。
  const schedule = useCallback(() => {
    if (timer.current !== null) return;
    timer.current = setTimeout(run, frameMs);
  }, [run, frameMs]);

  const cancel = useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  // 【補足】useEffect のクリーンアップ関数として cancel を返すことで、アンマウント時に保留中のタイマーを
  // 解除し、アンマウント後に flush が走る（破棄済み状態を触る）のを防ぐ。
  useEffect(() => cancel, [cancel]);

  return { schedule, cancel };
}
