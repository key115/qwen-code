/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Format an epoch-seconds timestamp as a localized relative time
 * ("3 hours ago"). `now` is also epoch seconds.
 *
 * 日本語
 * エポック秒のタイムスタンプを、ロケールに合わせた相対時間（「3 時間前」など）に整形する。
 * `now` もエポック秒で渡す。
 *
 * 【補足】ブラウザ標準の Intl.RelativeTimeFormat を使うので翻訳辞書は不要（language に 'ja' を
 * 渡せば日本語表記になる）。numeric: 'auto' により 0 秒は「今」、-1 日は「昨日」のような自然な表現になる。
 * 単位の選び方: 60 秒未満→「今」、60 分未満→分、24 時間未満→時間、7 日未満→日、5 週未満→週、
 * 12 か月未満→月（30 日換算）、それ以上→年（365 日換算、最低 1 年）。未来の時刻は 0 秒（今）扱い。
 * 呼び出し元: components/dialogs/GitLogDialog.tsx、GitHubPrsDialog.tsx。
 */
export function timeAgo(
  timestamp: number,
  now: number,
  language: string,
): string {
  const seconds = Math.max(0, Math.floor(now - timestamp));
  const formatter = new Intl.RelativeTimeFormat(language, { numeric: 'auto' });
  if (seconds < 60) return formatter.format(0, 'second');
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return formatter.format(-minutes, 'minute');
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return formatter.format(-hours, 'hour');
  const days = Math.floor(hours / 24);
  if (days < 7) return formatter.format(-days, 'day');
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return formatter.format(-weeks, 'week');
  const months = Math.floor(days / 30);
  if (months < 12) return formatter.format(-months, 'month');
  return formatter.format(-Math.max(1, Math.floor(days / 365)), 'year');
}
