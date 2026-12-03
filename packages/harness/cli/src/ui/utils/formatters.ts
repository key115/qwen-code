/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  REFERENCE_CONTENT_START,
  REFERENCE_CONTENT_END,
} from '@qwen-code/core';

// 【補足】このファイルの役割: バイト数・経過時間・相対時刻・リセット時刻などを、TUI に表示する
// 短い文字列に整形する汎用関数群。例: MemoryUsageDisplay.tsx（メモリ使用量）、
// StatsDisplay.tsx / LoadingIndicator.tsx（経過時間）、utils/sessionUtils.ts（参照ブロック除去）。

// 【補足】バイト数を KB/MB/GB 表記にする（1 MB 未満は KB、1 GB 未満は MB、それ以上は GB）。
export const formatBytes = (bytes: number): string => {
  const gb = bytes / (1024 * 1024 * 1024);
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${gb.toFixed(2)} GB`;
};

/**
 * Formats a duration in milliseconds into a concise, human-readable string (e.g., "1h 5s").
 * It omits any time units that are zero.
 * @param milliseconds The duration in milliseconds.
 * @returns A formatted string representing the duration.
 */
// ミリ秒単位の経過時間を「1h 5s」のような簡潔で読みやすい文字列に整える。
// 値が 0 の単位は省略する。
// milliseconds はミリ秒単位の期間、戻り値はその期間を表す整形済み文字列。
export const formatDuration = (milliseconds: number): string => {
  if (milliseconds <= 0) {
    return '0s';
  }

  if (milliseconds < 1000) {
    return `${Math.round(milliseconds)}ms`;
  }

  const totalSeconds = milliseconds / 1000;

  if (totalSeconds < 60) {
    return `${totalSeconds.toFixed(1)}s`;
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
  // 各部分がすべて 0 の場合（ちょうど 1 時間など）は、最も大きい単位を返す。
  if (parts.length === 0) {
    if (hours > 0) return `${hours}h`;
    if (minutes > 0) return `${minutes}m`;
    return `${seconds}s`;
  }

  return parts.join(' ');
};

// 【補足】キュー待ち時間を「45s」「3min」のような表記にする。60 秒以下は秒、それ超は分。
// round = 'ceil' は「残り時間」向けに切り上げ（最低 1）、'floor' は「経過時間」向けに切り捨てる。
export const formatQueueDuration = (
  milliseconds: number,
  round: 'ceil' | 'floor',
): string => {
  const seconds =
    round === 'ceil'
      ? Math.max(1, Math.ceil(milliseconds / 1000))
      : Math.floor(milliseconds / 1000);
  if (seconds <= 60) {
    return `${seconds}s`;
  }
  const minutes =
    round === 'ceil'
      ? Math.max(1, Math.round(seconds / 60))
      : Math.floor(seconds / 60);
  return `${minutes}min`;
};

// 【補足】過去の日時を「just now」（1 分未満）や「5m 3s ago」のような相対表現にする。
// 解析できない日付は 'invalid date'。
export const formatTimeAgo = (date: string | number | Date): string => {
  const past = new Date(date);
  if (isNaN(past.getTime())) {
    return 'invalid date';
  }

  const now = new Date();
  const diffMs = now.getTime() - past.getTime();
  if (diffMs < 60000) {
    return 'just now';
  }
  return `${formatDuration(diffMs)} ago`;
};

/**
 * Removes content bounded by reference content markers from the given text.
 * The markers are "${REFERENCE_CONTENT_START}" and "${REFERENCE_CONTENT_END}".
 *
 * @param text The input text containing potential reference blocks.
 * @returns The text with reference blocks removed and trimmed.
 */
// 入力テキストから REFERENCE_CONTENT_START と REFERENCE_CONTENT_END のマーカーで囲まれた参照内容を除く。
// text は参照ブロックを含み得る入力で、戻り値はそのブロックを除去し、前後の空白を取り除いたテキスト。
const REFERENCE_CONTENT_PATTERN = new RegExp(
  `\\n?${REFERENCE_CONTENT_START}[\\s\\S]*?${REFERENCE_CONTENT_END}`,
  'g',
);

// 【補足】@ファイル参照などでユーザー入力に自動挿入された参照内容（マーカーで囲まれた部分）を除き、
// ユーザーが実際に打った文だけを取り出す。セッション一覧のタイトル表示などで使う
// （utils/sessionUtils.ts）。マーカーが無ければ正規表現を走らせず trim だけする（高速化）。
// 正規表現の [\s\S]*? は「改行を含む任意の文字の最短一致」で、複数ブロックを個別に除去するため。
export function stripReferenceContent(text: string): string {
  if (!text.includes(REFERENCE_CONTENT_START)) return text.trim();
  return text.replace(REFERENCE_CONTENT_PATTERN, '').trim();
}

// 【補足】レート制限・利用上限などのリセット時刻（ISO 文字列）までの残り時間を整形する。
// 過去・不正値・未指定なら空文字列。format の違い:
// - 'terse': 「2h 15m」だけ
// - 'column': 「3:45 PM (2h 15m)」（表の列表示向け）
// - 'full': 「2 hours 15 minutes at 3:45 PM PST」
export const formatResetTime = (
  resetTime: string | undefined,
  format: 'terse' | 'column' | 'full' = 'full',
): string => {
  if (!resetTime) return '';
  const resetDate = new Date(resetTime);
  if (isNaN(resetDate.getTime())) return '';

  const diff = resetDate.getTime() - Date.now();
  if (diff <= 0) return '';

  const totalMinutes = Math.ceil(diff / (1000 * 60));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;

  const isTerse = format === 'terse';
  const isColumn = format === 'column';

  if (isTerse || isColumn) {
    const hoursStr = hours > 0 ? `${hours}h` : '';
    const minutesStr = minutes > 0 ? `${minutes}m` : '';
    const duration =
      hoursStr && minutesStr
        ? `${hoursStr} ${minutesStr}`
        : hoursStr || minutesStr;

    if (isColumn) {
      const timeStr = new Intl.DateTimeFormat('en-US', {
        hour: 'numeric',
        minute: 'numeric',
      }).format(resetDate);
      return duration ? `${timeStr} (${duration})` : timeStr;
    }

    return duration;
  }

  let duration = '';
  if (hours > 0) {
    duration = `${hours} hour${hours > 1 ? 's' : ''}`;
    if (minutes > 0) {
      duration += ` ${minutes} minute${minutes > 1 ? 's' : ''}`;
    }
  } else {
    duration = `${minutes} minute${minutes > 1 ? 's' : ''}`;
  }

  const timeStr = new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: 'numeric',
    timeZoneName: 'short',
  }).format(resetDate);

  return `${duration} at ${timeStr}`;
};
