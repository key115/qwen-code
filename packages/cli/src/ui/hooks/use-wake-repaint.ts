/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef } from 'react';

// 【補足】このファイルの役割: スリープ復帰やジョブ再開（fg）を検知して、Ink の TUI 画面を
// 再描画させるフック。呼び出し元: packages/cli/src/ui/AppContainer.tsx（repaint に画面全体の
// リフレッシュ処理を渡す）。端末側の画面バッファと Ink の差分描画状態がずれた結果、
// 罫線が画面に取り残される不具合を防ぐのが目的。

// How often the heartbeat timer fires.
// ハートビート用タイマーの発火間隔。
const HEARTBEAT_INTERVAL_MS = 5_000;

// If the gap between two consecutive heartbeats exceeds this threshold the
// process was almost certainly suspended (macOS display sleep, system sleep,
// lid close, `Ctrl+Z` + `fg`, etc.).  2× the heartbeat interval gives ample
// margin for event-loop jitter while still catching any real suspend.
//
// 日本語
// 連続する 2 回のハートビートの間隔がこの閾値を超えたら、プロセスはほぼ確実に一時停止していた
// （macOS のディスプレイスリープ、システムスリープ、蓋を閉じる、`Ctrl+Z` + `fg` など）。
// ハートビート間隔の 2 倍にすることで、イベントループの揺らぎ（jitter）に十分な余裕を持たせつつ、
// 実際の一時停止は確実に検知できる。
const WAKE_THRESHOLD_MS = HEARTBEAT_INTERVAL_MS * 2;

/**
 * Repaint the UI when the process resumes after a suspend / sleep.
 *
 * After macOS display-sleep or system-sleep the terminal emulator's screen
 * buffer may be reset or rearranged, but Ink's internal frame-diff state still
 * reflects the pre-sleep output.  The next render then moves the cursor to the
 * wrong row and the erase-and-redraw cycle strands border / separator
 * characters on screen (the "horizontal lines" artifact).
 *
 * Detection is two-pronged:
 *
 * 1. **Heartbeat timer** — a `setInterval` that records `Date.now()` on each
 *    tick.  If the gap between ticks exceeds {@link WAKE_THRESHOLD_MS} the
 *    event loop was frozen (display sleep, system sleep, laptop lid close).
 *    The timer is `.unref()`'d so it never keeps the process alive.
 *
 * 2. **SIGCONT** — delivered when a stopped process is continued (`fg` after
 *    `Ctrl+Z`).  The terminal's screen buffer is likewise stale in this case.
 *
 * `repaint` is read through a ref, so it does not need to be referentially
 * stable — the listeners are armed once on mount and never re-created.
 *
 * 日本語
 * サスペンド／スリープからプロセスが再開したときに UI を再描画する。
 *
 * macOS のディスプレイスリープやシステムスリープの後、端末エミュレーターの画面バッファは
 * リセットまたは再配置されることがあるが、Ink 内部のフレーム差分状態はスリープ前の出力のままである。
 * そのため次の描画でカーソルが誤った行へ移動し、消去→再描画のサイクルで罫線や区切り文字が
 * 画面に取り残される（「横線」が残るアーティファクト）。
 *
 * 検知は 2 方式:
 *
 * 1. **ハートビートタイマー** — 各 tick で `Date.now()` を記録する `setInterval`。
 *    tick 間隔が {@link WAKE_THRESHOLD_MS} を超えたら、イベントループが凍結していた
 *    （ディスプレイスリープ、システムスリープ、ノート PC の蓋閉じ）と判断する。
 *    タイマーは `.unref()` 済みなので、これがプロセスを生かし続けることはない。
 *
 * 2. **SIGCONT** — 停止中のプロセスが再開された（`Ctrl+Z` 後の `fg`）ときに届くシグナル。
 *    この場合も端末の画面バッファは古くなっている。
 *
 * `repaint` は ref 経由で読むため参照が安定している必要はない。リスナーはマウント時に一度だけ
 * 設定され、作り直されない。
 *
 * 【補足】ref パターン: repaintRef.current を毎レンダーで最新関数に更新し、useEffect（依存配列 []）
 * 内のコールバックからは常に ref を通して呼ぶ。これで「古いクロージャ（stale closure）」問題を避けつつ
 * タイマーの再登録を不要にしている。
 */
export function useWakeRepaint(repaint: () => void): void {
  const repaintRef = useRef(repaint);
  repaintRef.current = repaint;

  useEffect(() => {
    let lastTick = Date.now();

    const timer = setInterval(() => {
      const now = Date.now();
      const elapsed = now - lastTick;
      lastTick = now;
      if (elapsed > WAKE_THRESHOLD_MS) {
        repaintRef.current();
      }
    }, HEARTBEAT_INTERVAL_MS);
    timer.unref?.();

    const onSigcont = () => {
      lastTick = Date.now();
      repaintRef.current();
    };
    process.on('SIGCONT', onSigcont);

    return () => {
      clearInterval(timer);
      process.removeListener('SIGCONT', onSigcont);
    };
  }, []);
}
