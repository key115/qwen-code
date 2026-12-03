/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useWakeRepaint } from './use-wake-repaint.js';

// 【補足】このファイルの役割: useWakeRepaint（use-wake-repaint.ts）の単体テスト。
// このフックは AppContainer.tsx から呼ばれ、スリープ復帰や `Ctrl+Z` → `fg` の再開を検知して
// TUI を再描画する（端末の画面バッファと Ink の差分描画状態のずれによる「横線残り」を防ぐ）。
// 検知方式は (1) 5 秒間隔のハートビートの間隔が閾値を超えたとき、(2) SIGCONT シグナル受信時の 2 つ。
// vi.useFakeTimers() で setInterval と Date.now() を偽の時計に置き換え、時間経過を手動で進めて検証する。

// 【補足】実装側の定数（HEARTBEAT_INTERVAL_MS / WAKE_THRESHOLD_MS）と同じ値をテスト側でも定義している。
// 実装から export されていないため複製しており、実装の値を変えたらここも合わせる必要がある。

const HEARTBEAT_MS = 5_000;
const WAKE_THRESHOLD_MS = HEARTBEAT_MS * 2;

describe('useWakeRepaint', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】repaint のモック関数を渡してフックをマウントし、呼び出し回数を検証できるようにする共通処理。
  const setup = () => {
    const repaint = vi.fn();
    const view = renderHook(() => useWakeRepaint(repaint));
    return { repaint, view };
  };

  it('does not repaint during normal heartbeat ticks', () => {
    const { repaint } = setup();

    // Advance through several normal heartbeat intervals.
    // 通常のハートビート間隔を数回分進める（間隔は閾値以下なので再描画されないはず）。
    act(() => vi.advanceTimersByTime(HEARTBEAT_MS * 5));

    expect(repaint).not.toHaveBeenCalled();
  });

  it('repaints when a heartbeat gap exceeds the wake threshold', () => {
    const { repaint } = setup();

    // First tick at t=5000 — normal.
    // t=5000 の最初の tick — 正常。
    act(() => vi.advanceTimersByTime(HEARTBEAT_MS));
    expect(repaint).not.toHaveBeenCalled();

    // Simulate sleep: jump the clock far ahead so the next tick sees a gap
    // larger than WAKE_THRESHOLD_MS.
    //
    // 日本語
    // スリープを模擬する: 時計を大きく先へ飛ばし、次の tick で WAKE_THRESHOLD_MS を超える間隔が
    // 観測されるようにする。
    // 【補足】setSystemTime は Date.now() の値だけを変え、タイマーは発火させない。
    // 実際のスリープでも「タイマーは止まっていたのに壁時計は進んでいる」状態になるので、それを再現している。
    vi.setSystemTime(Date.now() + WAKE_THRESHOLD_MS + 1_000);
    act(() => vi.advanceTimersByTime(HEARTBEAT_MS));

    expect(repaint).toHaveBeenCalledTimes(1);
  });

  // 【補足】process.emit で SIGCONT イベントを擬似的に発生させる（実プロセスにシグナルは送らない）。
  // `fg` でジョブ再開したケースに相当し、即座に 1 回再描画されることを確認する。
  it('repaints on SIGCONT', () => {
    const { repaint } = setup();

    act(() => {
      process.emit('SIGCONT');
    });

    expect(repaint).toHaveBeenCalledTimes(1);
  });

  it('does not double-repaint when the heartbeat follows a SIGCONT', () => {
    const { repaint } = setup();

    // Advance past the first normal tick so lastTick is established.
    // 最初の通常 tick を過ぎるまで進め、lastTick（直前の tick 時刻）を確定させる。
    act(() => vi.advanceTimersByTime(HEARTBEAT_MS));

    // Suspend + resume via SIGCONT.
    // サスペンド → SIGCONT による再開。
    vi.setSystemTime(Date.now() + WAKE_THRESHOLD_MS + 1_000);
    act(() => {
      process.emit('SIGCONT');
    });
    expect(repaint).toHaveBeenCalledTimes(1);

    // The next heartbeat should see a small gap (SIGCONT reset lastTick).
    // 次のハートビートでは小さな間隔しか観測されないはず（SIGCONT が lastTick をリセットしたため）。
    // 【補足】SIGCONT とハートビートの両方が同じ復帰を検知して 2 回再描画する（画面のちらつき）のを防ぐ検証。
    act(() => vi.advanceTimersByTime(HEARTBEAT_MS));
    expect(repaint).toHaveBeenCalledTimes(1); // still 1, not 2 （1 回のまま。2 回にはならない）
  });

  // 【補足】Node.js ではアクティブなタイマーがあるとプロセスが終了できない。unref() するとそのタイマーは
  // 「プロセスを生かす理由」から外れる。setInterval をスパイして、戻り値の unref が呼ばれたかを確認する。
  // unref されないと、CLI 終了時にハートビートだけが残ってプロセスが終わらなくなる。
  // Symbol.toPrimitive は clearInterval に渡したとき数値として扱えるようにするためのダミー実装。
  it('unrefs the heartbeat timer so it does not keep the process alive', () => {
    const unrefSpy = vi.fn();
    vi.spyOn(globalThis, 'setInterval').mockReturnValue({
      unref: unrefSpy,
      [Symbol.toPrimitive]: () => 0,
    } as unknown as ReturnType<typeof setInterval>);

    renderHook(() => useWakeRepaint(vi.fn()));

    expect(unrefSpy).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  // 【補足】アンマウント時に process.on('SIGCONT') のリスナーが解除されていることを確認する。
  // 解除漏れがあると、破棄済みコンポーネントの再描画が呼ばれたりリスナーが蓄積したりする。
  it('does not repaint on SIGCONT after unmount', () => {
    const { repaint, view } = setup();

    view.unmount();

    act(() => {
      process.emit('SIGCONT');
    });

    expect(repaint).not.toHaveBeenCalled();
  });

  it('cleans up the heartbeat timer on unmount', () => {
    const { repaint, view } = setup();

    view.unmount();

    // Advance well past the wake threshold — no timer should fire.
    // 閾値を大きく超えて進める — clearInterval 済みならタイマーは一切発火しないはず。
    vi.setSystemTime(Date.now() + WAKE_THRESHOLD_MS + 10_000);
    act(() => vi.advanceTimersByTime(HEARTBEAT_MS * 5));

    expect(repaint).not.toHaveBeenCalled();
  });

  // 【補足】実装は repaint を ref 経由で読む。rerender で別のコールバックに差し替えた後、
  // リスナーを登録し直さなくても新しいコールバックが呼ばれる（古いクロージャを使わない）ことを確認する。
  it('uses the latest repaint callback without re-arming listeners', () => {
    const first = vi.fn();
    const second = vi.fn();

    const view = renderHook(
      ({ cb }: { cb: () => void }) => useWakeRepaint(cb),
      { initialProps: { cb: first } },
    );

    // Swap the callback.
    // コールバックを差し替える。
    view.rerender({ cb: second });

    act(() => {
      process.emit('SIGCONT');
    });

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});
