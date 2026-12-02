/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 実行中ツールの右端に経過時間（タイムアウト指定時は
// 「経過 · timeout N」）を表示する小さなコンポーネント ToolElapsedTime を提供する。
// 主な利用元: messages/ToolMessage.tsx、messages/ToolGroupMessage.tsx、
// messages/CompactToolGroupDisplay.tsx。1 秒ごとの setInterval で表示を更新する。
import type React from 'react';
import { useState, useEffect } from 'react';
import { Box, Text } from 'ink';
import { ToolCallStatus } from '../../types.js';
import { theme } from '../../semantic-colors.js';
import { formatDuration } from '../../utils/formatters.js';

interface ToolElapsedTimeProps {
  status: ToolCallStatus;
  executionStartTime?: number;
  /**
   * When provided, the elapsed indicator becomes a combined budget display:
   * `(elapsed · timeout N)` visible from t=0 so the timeout is always on
   * screen. When absent, the indicator keeps the 3-second quiet threshold
   * and renders just the elapsed time.
   *
   * 日本語
   * 指定されると、経過時間表示が予算（budget）を含む合成表示 `(経過 · timeout N)` になり、
   * t=0 から表示されるのでタイムアウト値が常に画面に出る。未指定なら最初の 3 秒は
   * 表示しない（静かな）閾値を保ち、経過時間だけを描画する。
   */
  timeoutMs?: number;
}

/**
 * Right-aligned elapsed-time indicator for an executing tool.
 *
 * Two modes:
 *   - no `timeoutMs`: suppressed for the first 3 seconds so fast tools stay
 *     visually quiet.
 *   - with `timeoutMs`: rendered as `(elapsed · timeout N)` from t=0 so the
 *     user can see both how long the tool has been running and how much
 *     budget remains.
 *
 * 日本語
 * 実行中ツール用の右寄せ経過時間インジケーター。
 *
 * 2 つのモード:
 *   - `timeoutMs` なし: すぐ終わるツールで画面がちらつかないよう、最初の 3 秒は表示しない。
 *   - `timeoutMs` あり: t=0 から `(経過 · timeout N)` として表示し、ツールがどれだけ
 *     実行されているかと、残り予算がどれだけかを両方ユーザーに見せる。
 */
export const ToolElapsedTime: React.FC<ToolElapsedTimeProps> = ({
  status,
  executionStartTime,
  timeoutMs,
}) => {
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  // 【補足】Executing 状態の間だけ 1 秒間隔のタイマーを張る。useEffect が返す関数は
  // クリーンアップで、status / executionStartTime が変わるかアンマウント時に clearInterval される
  // （タイマーのリーク防止）。初回は setInterval を待たず即座に経過秒数を計算して反映する。
  useEffect(() => {
    if (status !== ToolCallStatus.Executing || !executionStartTime) {
      setElapsedSeconds(0);
      return;
    }
    setElapsedSeconds(Math.floor((Date.now() - executionStartTime) / 1000));
    const interval = setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - executionStartTime) / 1000));
    }, 1000);
    return () => clearInterval(interval);
  }, [status, executionStartTime]);

  if (status !== ToolCallStatus.Executing) return null;

  // 【補足】`!= null` は null と undefined の両方を弾く JavaScript の慣用句（緩い等価比較）。
  const hasTimeout = timeoutMs != null && timeoutMs > 0;
  if (!hasTimeout && elapsedSeconds < 3) return null;

  const elapsedStr = formatDuration(elapsedSeconds * 1000, {
    hideTrailingZeros: true,
  });
  const label = hasTimeout
    ? `(${elapsedStr} · timeout ${formatDuration(timeoutMs, { hideTrailingZeros: true })})`
    : elapsedStr;

  return (
    <Box flexShrink={0} marginLeft={1}>
      <Text color={theme.text.secondary}>{label}</Text>
    </Box>
  );
};
