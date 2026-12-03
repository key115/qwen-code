/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: シェルコマンド（run_shell_command ツール）の実行中に表示する「経過時間」を計算するフック。
// 呼び出し元: ui/components/messages/ShellToolMessage.tsx（ツールが Executing 状態の間だけ active=true）。
import { useEffect, useRef, useState } from 'react';

export interface ShellElapsedTime {
  elapsedMs: number;
  elapsedSeconds: number;
}

/** Derive live shell elapsed time from a stable start timestamp. */
// 変化しない開始タイムスタンプから、実行中のシェルの経過時間を求める。
export function useShellElapsedTime(
  startedAt: number | undefined,
  active: boolean,
): ShellElapsedTime {
  // 【補足】開始時刻（startedAt）が渡されない場合に備え、初回描画時の時刻を予備として保持する。
  // useRef なので再描画しても値は変わらず、経過時間が 0 に戻ってしまうことがない。
  const fallbackStartedAt = useRef(Date.now());
  const effectiveStartedAt = startedAt ?? fallbackStartedAt.current;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!active) {
      return;
    }

    setNow(Date.now());
    let timeout: ReturnType<typeof setTimeout> | undefined;
    // 【補足】setInterval(1000) ではなく、「次に経過秒数が切り替わる瞬間」までの残り時間で setTimeout を張り直す。
    // 例: 開始から 2.3 秒なら 0.7 秒後に更新する。こうすると表示の秒数が実際の経過秒とずれない。
    const scheduleNextTick = () => {
      const timestamp = Date.now();
      const elapsed = Math.max(0, timestamp - effectiveStartedAt);
      const untilNextSecond = 1000 - (elapsed % 1000);
      timeout = setTimeout(() => {
        setNow(Date.now());
        scheduleNextTick();
      }, untilNextSecond);
    };
    scheduleNextTick();

    return () => {
      if (timeout) {
        clearTimeout(timeout);
      }
    };
  }, [active, effectiveStartedAt]);

  // 【補足】非アクティブ（実行終了後など）は 0 を返す。表示側は実行中だけ経過時間を出す。
  const elapsedMs = active ? Math.max(0, now - effectiveStartedAt) : 0;
  return {
    elapsedMs,
    elapsedSeconds: Math.floor(elapsedMs / 1000),
  };
}
