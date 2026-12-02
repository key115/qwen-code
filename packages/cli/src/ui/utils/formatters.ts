/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { t } from '../../i18n/index.js';

// Re-exported from core so the CLI UI, the shell/diagnostics paths in core
// and the serve daemon all render a byte count identically.
//
// 日本語
// core から再エクスポートしている。CLI の UI、core 内のシェル/診断処理、serve デーモンの
// すべてでバイト数を同一の表記で表示するため。
//
// 【補足】このファイルの役割: UI 表示用の各種フォーマッタ（相対時刻、時計表示、トークン数、
// コンテキスト使用率、経過時間）を集めたもの。フッター、統計表示（StatsDisplay）、
// セッション一覧、シェル実行時間表示など UI の多くのコンポーネントから使われる。
export { formatMemoryUsage } from '@qwen-code/qwen-code-core';

/**
 * Formats a timestamp into a human-readable relative time string.
 *
 * 日本語
 * タイムスタンプを人が読みやすい相対時刻の文字列に整形する。
 * 【補足】月は 30 日として概算する。表示文字列は英語固定で、i18n（t()）は通していない。
 * @param timestamp The timestamp in milliseconds since epoch.（エポックからのミリ秒）
 * @returns A formatted string like "just now", "5 minutes ago", "2 days ago".（"just now" や "5 minutes ago" のような文字列）
 */
export const formatRelativeTime = (timestamp: number): string => {
  const now = Date.now();
  const diffMs = now - timestamp;

  const seconds = Math.floor(diffMs / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const weeks = Math.floor(days / 7);
  const months = Math.floor(days / 30);

  if (months > 0) {
    return months === 1 ? '1 month ago' : `${months} months ago`;
  }
  if (weeks > 0) {
    return weeks === 1 ? '1 week ago' : `${weeks} weeks ago`;
  }
  if (days > 0) {
    return days === 1 ? '1 day ago' : `${days} days ago`;
  }
  if (hours > 0) {
    return hours === 1 ? '1 hour ago' : `${hours} hours ago`;
  }
  if (minutes > 0) {
    return minutes === 1 ? '1 minute ago' : `${minutes} minutes ago`;
  }
  return 'just now';
};

/** 24-hour `[HH:MM:SS]` clock label for `output.showTimestamps`. （設定 `output.showTimestamps` 用の 24 時間表記 `[HH:MM:SS]` の時刻ラベル） */
export const formatClockTime = (timestamp: number): string =>
  `[${new Date(timestamp).toLocaleTimeString('en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })}]`;

// 【補足】トークン数の短縮表記。例: 999 → "999"、1234 → "1.2k"、12345 → "12k"（1 万以上は切り捨て整数）。
export const formatTokenCount = (count: number): string => {
  if (count < 1000) {
    return `${count}`;
  }
  if (count < 10000) {
    return `${(count / 1000).toFixed(1)}k`;
  }
  return `${Math.floor(count / 1000)}k`;
};

/** Context-window usage from the used fraction: `4.5`, or `>100` past the limit. （使用割合 0〜1 からコンテキストウィンドウ使用率の文字列を作る: 例 `4.5`、上限超過なら `>100`） */
export const formatPercentageUsed = (percentage: number): string => {
  if (percentage > 1) {
    return '>100';
  }
  return (percentage * 100).toFixed(1);
};

/** Narrow terminals drop "context" so the indicator still fits. （幅の狭い端末では "context" を省いて表示が収まるようにする） */
export const contextUsageLabel = (terminalWidth: number): string =>
  terminalWidth < 100 ? t('% used') : t('% context used');

export interface FormatDurationOptions {
  /**
   * When true, drops a trailing `.0` in the sub-minute range so that whole
   * seconds render as `5s` rather than `5.0s`. Non-integer values keep their
   * decimal (e.g. `5.5s`). Matches Claude Code's `ShellTimeDisplay` style.
   *
   * 日本語
   * true の場合、1 分未満の範囲で末尾の `.0` を落とし、整数秒を `5.0s` ではなく `5s` と表示する。
   * 整数でない値は小数を残す（例: `5.5s`）。Claude Code の `ShellTimeDisplay` の表記に合わせたもの。
   */
  hideTrailingZeros?: boolean;
}

/**
 * Formats a duration in milliseconds into a concise, human-readable string (e.g., "1h 5s").
 *
 * 日本語
 * ミリ秒の経過時間を、簡潔で読みやすい文字列（例: "1h 5s"）に整形する。
 * 【補足】範囲ごとの表記: 0 以下 → "0s"、1 秒未満 → "123ms"、1 分未満 → "5.3s"（小数 1 桁）、
 * それ以上 → "1h 2m 3s"（0 の単位は省略）。
 * @param milliseconds The duration in milliseconds.（ミリ秒単位の経過時間）
 * @param options Controls whether whole sub-minute seconds omit the trailing `.0`.（1 分未満の整数秒で末尾の `.0` を省くかを制御する）
 * @returns A formatted string representing the duration.（経過時間を表す文字列）
 */
export const formatDuration = (
  milliseconds: number,
  options?: FormatDurationOptions,
): string => {
  if (milliseconds <= 0) {
    return '0s';
  }

  if (milliseconds < 1000) {
    return `${Math.round(milliseconds)}ms`;
  }

  const totalSeconds = milliseconds / 1000;

  if (totalSeconds < 60) {
    const formatted = totalSeconds.toFixed(1);
    // toFixed can round up across the minute boundary (e.g. 59.95s -> "60.0"),
    // which is not a valid sub-minute reading. Render it as the minute it
    // rounds to, matching formatDuration(60000) === '1m'.
    //
    // 日本語
    // toFixed は分の境界をまたいで切り上げることがある（例: 59.95s → "60.0"）が、これは
    // 1 分未満の値として正しくない。丸めた先の分として表示し、formatDuration(60000) === '1m' と揃える。
    if (parseFloat(formatted) >= 60) {
      return '1m';
    }
    if (options?.hideTrailingZeros && formatted.endsWith('.0')) {
      return `${formatted.slice(0, -2)}s`;
    }
    return `${formatted}s`;
  }

  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = Math.floor(totalSeconds % 60);

  const parts: string[] = [];

  if (hours > 0) {
    parts.push(`${hours}h`);
  }
  if (minutes > 0) {
    parts.push(`${minutes}m`);
  }
  if (seconds > 0) {
    parts.push(`${seconds}s`);
  }

  // If all parts are zero (e.g., exactly 1 hour), return the largest unit.
  //
  // 日本語
  // 各部分がすべて 0 の場合（ちょうど 1 時間など）は、最も大きい単位を返す。
  // 【注意: 実装との差異】ここに来るのは 60 秒以上なので hours か minutes が必ず 1 以上で parts は空にならない
  // （ちょうど 1 時間でも parts = ['1h']）。この分岐は実質的に到達しない防御的コード。
  if (parts.length === 0) {
    if (hours > 0) return `${hours}h`;
    if (minutes > 0) return `${minutes}m`;
    return `${seconds}s`;
  }

  return parts.join(' ');
};
