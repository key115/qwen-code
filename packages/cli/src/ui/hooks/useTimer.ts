/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 応答中などに「経過秒数」を表示するための実時間（wall-clock）タイマーフック。
// 主な呼び出し元: ui/hooks/useLoadingIndicator.ts（ローディング表示の経過時間）、
// ui/hooks/useAgentStreamingState.ts、ui/opentui/opentui-footer.tsx。
// 一時停止（isPaused）中は経過時間を保持したまま止め、再開時に続きから加算する。
import { useState, useEffect, useRef } from 'react';

// 【補足】表示更新の間隔（ミリ秒）。0.1 秒単位で表示するが、再描画コストを抑えるため 500ms ごとに更新。
const TIMER_REFRESH_INTERVAL_MS = 500;

// 【補足】ミリ秒を小数 1 桁の秒数に変換する（負値は 0 に丸める）。
function elapsedSeconds(elapsedMs: number): number {
  return Number((Math.max(0, elapsedMs) / 1000).toFixed(1));
}

// 【補足】現在走っている区間（最後に開始/再開してから今まで）の経過ミリ秒。
// performance.now() は単調増加時計なので、システム時刻の変更に影響されない。
function getRunningElapsedMs(activeSinceMs: number | null): number {
  if (activeSinceMs === null) {
    return 0;
  }

  return Math.max(0, performance.now() - activeSinceMs);
}

/**
 * Custom hook to manage a wall-clock timer.
 * @param isActive Whether the timer should be running.
 * @param resetKey A key that, when changed, will reset the timer to 0 and restart the interval.
 * @param isPaused Whether the timer should pause without resetting elapsed time.
 * @returns The elapsed time in seconds.
 *
 * 日本語
 * 実時間（wall-clock）タイマーを管理するカスタムフック。
 * isActive: タイマーを動かすかどうか。
 * resetKey: 値が変わるとタイマーを 0 に戻して計測をやり直すキー。
 * isPaused: 経過時間をリセットせずに一時停止するかどうか。
 * 戻り値: 経過時間（秒、小数 1 桁）。
 *
 * 【補足】経過時間は「確定済みの累計（accumulatedElapsedMsRef）＋現在区間（activeSinceRef からの差分）」
 * で計算する。useRef は再レンダーを起こさない可変の入れ物で、Java のインスタンスフィールドに近い。
 */
export const useTimer = (
  isActive: boolean,
  resetKey: unknown,
  isPaused = false,
) => {
  const [elapsedTime, setElapsedTime] = useState(0);
  const timerRef = useRef<NodeJS.Timeout | null>(null);
  const activeSinceRef = useRef<number | null>(null);
  const accumulatedElapsedMsRef = useRef(0);
  const prevResetKeyRef = useRef(resetKey);
  const prevIsActiveRef = useRef(isActive);

  useEffect(() => {
    const clearTimer = () => {
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };

    const publishElapsedTime = (elapsedMs: number) => {
      setElapsedTime(elapsedSeconds(elapsedMs));
    };

    const finalizeRunningSegment = () => {
      if (activeSinceRef.current !== null) {
        accumulatedElapsedMsRef.current += getRunningElapsedMs(
          activeSinceRef.current,
        );
        activeSinceRef.current = null;
      }
      publishElapsedTime(accumulatedElapsedMsRef.current);
    };

    // 【補足】リセット条件: resetKey が変わった、または非アクティブ→アクティブに切り替わった。
    if (
      prevResetKeyRef.current !== resetKey ||
      (!prevIsActiveRef.current && isActive)
    ) {
      accumulatedElapsedMsRef.current = 0;
      activeSinceRef.current = null;
      setElapsedTime(0);
      prevResetKeyRef.current = resetKey;
    }

    // 【補足】停止時: 直前まで動いていたなら現在区間を累計に確定させ、interval を止める。
    // useEffect の戻り値（clearTimer）はアンマウント時・依存変更時のクリーンアップとして呼ばれる。
    if (!isActive) {
      if (prevIsActiveRef.current) {
        finalizeRunningSegment();
      }
      clearTimer();
      prevIsActiveRef.current = isActive;
      return clearTimer;
    }

    // 【補足】一時停止時: 累計は保持したまま interval だけ止める（再開時に続きから数える）。
    if (isPaused) {
      finalizeRunningSegment();
      clearTimer();
      prevIsActiveRef.current = isActive;
      return clearTimer;
    }

    if (activeSinceRef.current === null) {
      activeSinceRef.current = performance.now();
    }

    const updateElapsedTime = () => {
      const runningElapsedMs = getRunningElapsedMs(activeSinceRef.current);
      publishElapsedTime(accumulatedElapsedMsRef.current + runningElapsedMs);
    };

    // 【補足】動作中: 古い interval を必ず消してから張り直し（二重起動防止）、即座に 1 回表示を更新する。
    clearTimer();
    timerRef.current = setInterval(
      updateElapsedTime,
      TIMER_REFRESH_INTERVAL_MS,
    );
    updateElapsedTime();

    prevIsActiveRef.current = isActive;
    return clearTimer;
  }, [isActive, isPaused, resetKey]);

  return elapsedTime;
};
