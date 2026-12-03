/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: アニメーション（スピナー等）用の共有「時計」を作り、React
// コンテキスト ClockContext で配る。各コンポーネントが個別に setInterval を持つ代わりに
// 1 つのタイマーを共有し、同じ刻み（tick）で全購読者を一斉に更新することで描画をまとめる。
// ClockProvider は ink/components/App.tsx でアプリ全体を包む位置に置かれる。
// 【補足】現状このリポジトリ内で ClockContext を useContext で読む箇所は見当たらない
// （上流 ink 由来の仕組みとして提供だけされている）。
// 関数本体の `_c` / `$` / `t0` は React Compiler の自動メモ化出力（Box.tsx の補足を参照）。
import { c as _c } from 'react/compiler-runtime';
import { createContext, useEffect, useState } from 'react';
import { FRAME_INTERVAL_MS } from '../constants.js';
import { useTerminalFocus } from '../hooks/use-terminal-focus.js';
export type Clock = {
  subscribe: (onChange: () => void, keepAlive: boolean) => () => void;
  now: () => number;
  setTickInterval: (ms: number) => void;
};
// 【補足】時計オブジェクトを生成する（クラスではなくクロージャーで状態を隠す JavaScript の定番パターン）。
// - subscribe(onChange, keepAlive): 刻みごとに onChange を呼ぶよう登録し、解除関数を返す。
//   keepAlive=true の購読者が 1 人でもいる間だけ setInterval を動かす（全員 false なら停止して CPU を節約）。
// - now(): 時計開始からの経過ミリ秒。
// - setTickInterval(ms): 刻み間隔を変更し、タイマーを張り直す。
// subscribers は Map<コールバック, keepAlive> で、同じ関数の二重登録は上書きになる。
export function createClock(tickIntervalMs: number): Clock {
  const subscribers = new Map<() => void, boolean>();
  let interval: ReturnType<typeof setInterval> | null = null;
  let currentTickIntervalMs = tickIntervalMs;
  let startTime = 0;
  // Snapshot of the current tick's time, ensuring all subscribers in the same
  // tick see the same value (keeps animations synchronized)
  // 現在の刻みの時刻のスナップショット。
  // 同じ刻みでは全購読者が同じ値を読み、アニメーションのタイミングがそろう。
  let tickTime = 0;
  function tick(): void {
    tickTime = Date.now() - startTime;
    for (const onChange of subscribers.keys()) {
      onChange();
    }
  }
  function updateInterval(): void {
    const anyKeepAlive = [...subscribers.values()].some(Boolean);
    if (anyKeepAlive) {
      if (interval) {
        clearInterval(interval);
        interval = null;
      }
      if (startTime === 0) {
        startTime = Date.now();
      }
      interval = setInterval(tick, currentTickIntervalMs);
    } else if (interval) {
      clearInterval(interval);
      interval = null;
    }
  }
  return {
    subscribe(onChange, keepAlive) {
      subscribers.set(onChange, keepAlive);
      updateInterval();
      return () => {
        subscribers.delete(onChange);
        updateInterval();
      };
    },
    now() {
      if (startTime === 0) {
        startTime = Date.now();
      }
      // When the clock interval is running, return the synchronized tickTime
      // so all subscribers in the same tick see the same value.
      // When paused (no keepAlive subscribers), return real-time to avoid
      // returning a stale tickTime from the last tick before the pause.
      // 時計が動いている間は全購読者に同じ tickTime を返す。
      // keepAlive の購読者がいない一時停止中は、停止直前の古い tickTime を返さず実際の現在時刻を使う。
      if (interval && tickTime) {
        return tickTime;
      }
      return Date.now() - startTime;
    },
    setTickInterval(ms) {
      if (ms === currentTickIntervalMs) return;
      currentTickIntervalMs = ms;
      updateInterval();
    },
  };
}
export const ClockContext = createContext<Clock | null>(null);
// 【補足】端末ウィンドウがフォーカスを失っている間は刻みを 2 倍に間引き、無駄な再描画を減らす。
const BLURRED_TICK_INTERVAL_MS = FRAME_INTERVAL_MS * 2;

// Own component so App.tsx doesn't re-render when the clock is created.
// The clock value is stable (created once via useState), so the provider
// never causes consumer re-renders on its own.
// 時計を作る際に App.tsx を再描画しないよう、専用のコンポーネントにする。
// 時計の値は useState で一度だけ作り変わらないので、プロバイダーがそれ自体で利用側の再描画を起こすこともない。
export function ClockProvider(t0: any) {
  const $ = _c(7);
  const { children } = t0;
  const [clock] = useState(_temp);
  const focused = useTerminalFocus();
  let t1;
  let t2;
  if ($[0] !== clock || $[1] !== focused) {
    t1 = () => {
      clock.setTickInterval(
        focused ? FRAME_INTERVAL_MS : BLURRED_TICK_INTERVAL_MS,
      );
    };
    t2 = [clock, focused];
    $[0] = clock;
    $[1] = focused;
    $[2] = t1;
    $[3] = t2;
  } else {
    t1 = $[2];
    t2 = $[3];
  }
  useEffect(t1, t2);
  let t3;
  if ($[4] !== children || $[5] !== clock) {
    t3 = (
      <ClockContext.Provider value={clock}>{children}</ClockContext.Provider>
    );
    $[4] = children;
    $[5] = clock;
    $[6] = t3;
  } else {
    t3 = $[6];
  }
  return t3;
}
// 【補足】useState の初期化関数（React Compiler が外へ切り出したもの）。初回描画時に 1 回だけ時計を作る。
function _temp() {
  return createClock(FRAME_INTERVAL_MS);
}
