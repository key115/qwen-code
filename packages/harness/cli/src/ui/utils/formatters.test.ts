/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: formatters.ts の表示用フォーマット関数のテスト。
// 時間（経過時間・待ち時間・何分前・制限解除までの時間）、バイト数、
// @ファイル参照で展開された内容の除去（stripReferenceContent）を、画面に出す文字列の形で検証する。
// 時刻に依存するテストは vi.useFakeTimers() / vi.setSystemTime() で「現在時刻」を固定し、実行時刻によらず同じ結果にする。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  formatDuration,
  formatQueueDuration,
  formatBytes,
  formatTimeAgo,
  stripReferenceContent,
  formatResetTime,
} from './formatters.js';

describe('formatters', () => {
  // 【補足】利用制限（レート制限・クォータ）が解除されるまでの残り時間を表示する関数。
  // 書式は 'full'（"1 hour 30 minutes at 1:30 PM"）、'terse'（"1h 30m"）、'column'（時刻 + 括弧内に残り時間）の 3 種類。
  // 時刻部分は実行環境のタイムゾーンで変わるため、正規表現で形だけを確認する。過去の時刻なら空文字。
  describe('formatResetTime', () => {
    const NOW = new Date('2025-01-01T12:00:00Z');

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('should format full time correctly', () => {
      const resetTime = new Date(NOW.getTime() + 90 * 60 * 1000).toISOString(); // 1h 30m
      const result = formatResetTime(resetTime);
      expect(result).toMatch(/1 hour 30 minutes at \d{1,2}:\d{2} [AP]M/);
    });

    it('should format terse time correctly', () => {
      const resetTime = new Date(NOW.getTime() + 90 * 60 * 1000).toISOString(); // 1h 30m
      expect(formatResetTime(resetTime, 'terse')).toBe('1h 30m');
    });

    it('should format column time correctly', () => {
      const resetTime = new Date(NOW.getTime() + 90 * 60 * 1000).toISOString(); // 1h 30m
      const result = formatResetTime(resetTime, 'column');
      expect(result).toMatch(/\d{1,2}:\d{2} [AP]M \(1h 30m\)/);
    });

    it('should handle zero or negative diff by returning empty string', () => {
      const resetTime = new Date(NOW.getTime() - 1000).toISOString();
      expect(formatResetTime(resetTime)).toBe('');
    });
  });

  // 【補足】1024 単位で KB / MB / GB に換算する。GB だけ小数 2 桁で表示する点に注意。
  describe('formatBytes', () => {
    it('should format bytes into KB', () => {
      expect(formatBytes(12345)).toBe('12.1 KB');
    });

    it('should format bytes into MB', () => {
      expect(formatBytes(12345678)).toBe('11.8 MB');
    });

    it('should format bytes into GB', () => {
      expect(formatBytes(12345678901)).toBe('11.50 GB');
    });
  });

  // 【補足】ミリ秒を "500ms" / "12.3s" / "2m 3s" / "1h 2m 3s" のような読みやすい形にする。
  // 0 の単位は省略し（"1h 5s"）、時間は日に繰り上げず "25h" のように表す。負の値は "0s"。
  describe('formatDuration', () => {
    it('should format milliseconds less than a second', () => {
      expect(formatDuration(500)).toBe('500ms');
    });

    it('should format a duration of 0', () => {
      expect(formatDuration(0)).toBe('0s');
    });

    it('should format an exact number of seconds', () => {
      expect(formatDuration(5000)).toBe('5.0s');
    });

    it('should format a duration in seconds with one decimal place', () => {
      expect(formatDuration(12345)).toBe('12.3s');
    });

    it('should format an exact number of minutes', () => {
      expect(formatDuration(120000)).toBe('2m');
    });

    it('should format a duration in minutes and seconds', () => {
      expect(formatDuration(123000)).toBe('2m 3s');
    });

    it('should format an exact number of hours', () => {
      expect(formatDuration(3600000)).toBe('1h');
    });

    it('should format a duration in hours and seconds', () => {
      expect(formatDuration(3605000)).toBe('1h 5s');
    });

    it('should format a duration in hours, minutes, and seconds', () => {
      expect(formatDuration(3723000)).toBe('1h 2m 3s');
    });

    it('should handle large durations', () => {
      expect(formatDuration(86400000 + 3600000 + 120000 + 1000)).toBe(
        '25h 2m 1s',
      );
    });

    it('should handle negative durations', () => {
      expect(formatDuration(-100)).toBe('0s');
    });
  });

  // 【補足】待ち行列（queue）の待ち時間表示用。60 秒までは秒、それを超えると分で表示し、
  // 第 2 引数で切り上げ（'ceil'）か切り捨て（'floor'）かを選ぶ。例: 90 秒を切り上げると 2min。
  describe('formatQueueDuration', () => {
    it('keeps rounded seconds at the minute boundary', () => {
      expect(formatQueueDuration(59_999, 'ceil')).toBe('60s');
      expect(formatQueueDuration(60_000, 'ceil')).toBe('60s');
    });

    it('formats longer waits in rounded minutes', () => {
      expect(formatQueueDuration(61_000, 'ceil')).toBe('1min');
      expect(formatQueueDuration(90_000, 'ceil')).toBe('2min');
      expect(formatQueueDuration(65_000, 'floor')).toBe('1min');
      expect(formatQueueDuration(3_600_000, 'ceil')).toBe('60min');
    });
  });

  // 【補足】過去の時刻を「何分前」の形にする（セッション一覧などで使う想定）。1 分未満は "just now"。
  // 日単位には繰り上げず "48h ago" のように時間で表す。Date・ISO 文字列・数値（ミリ秒）のどれでも受け付け、
  // 解析できない値は "invalid date" を返す。
  describe('formatTimeAgo', () => {
    const NOW = new Date('2025-01-01T12:00:00Z');

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('should return "just now" for dates less than a minute ago', () => {
      const past = new Date(NOW.getTime() - 30 * 1000);
      expect(formatTimeAgo(past)).toBe('just now');
    });

    it('should return minutes ago', () => {
      const past = new Date(NOW.getTime() - 5 * 60 * 1000);
      expect(formatTimeAgo(past)).toBe('5m ago');
    });

    it('should return hours ago', () => {
      const past = new Date(NOW.getTime() - 3 * 60 * 60 * 1000);
      expect(formatTimeAgo(past)).toBe('3h ago');
    });

    it('should return days ago', () => {
      const past = new Date(NOW.getTime() - 2 * 24 * 60 * 60 * 1000);
      expect(formatTimeAgo(past)).toBe('48h ago');
    });

    it('should handle string dates', () => {
      const past = '2025-01-01T11:00:00Z'; // 1 hour ago（1 時間前を表す。）
      expect(formatTimeAgo(past)).toBe('1h ago');
    });

    it('should handle number timestamps', () => {
      const past = NOW.getTime() - 10 * 60 * 1000; // 10 minutes ago（10 分前を表す。）
      expect(formatTimeAgo(past)).toBe('10m ago');
    });
    it('should handle invalid timestamps', () => {
      const past = 'hello';
      expect(formatTimeAgo(past)).toBe('invalid date');
    });
  });

  // 【補足】プロンプト中の @ファイル参照は送信時に「--- Content from referenced files ---」〜「--- End of content ---」の
  // 区切りで本文が展開される。履歴を画面に再表示するとき（utils/sessionUtils.ts）には、この展開部分を取り除いて
  // ユーザーが実際に入力した文だけを表示する。
  // 終わりの区切りがない、順序が逆などの不完全な場合は、誤って本文を消さないよう元の文字列をそのまま返す。
  describe('stripReferenceContent', () => {
    it('should return the original text if no markers are present', () => {
      const text = 'Hello world';
      expect(stripReferenceContent(text)).toBe(text);
    });

    it('should strip content between markers', () => {
      const text =
        'Prompt @file.txt\n--- Content from referenced files ---\nFile content here\n--- End of content ---';
      expect(stripReferenceContent(text)).toBe('Prompt @file.txt');
    });

    it('should strip content and keep text after the markers', () => {
      const text =
        'Before\n--- Content from referenced files ---\nMiddle\n--- End of content ---\nAfter';
      expect(stripReferenceContent(text)).toBe('Before\nAfter');
    });

    it('should handle missing end marker gracefully', () => {
      const text = 'Before\n--- Content from referenced files ---\nMiddle';
      expect(stripReferenceContent(text)).toBe(text);
    });

    it('should handle end marker before start marker gracefully', () => {
      const text =
        '--- End of content ---\n--- Content from referenced files ---';
      expect(stripReferenceContent(text)).toBe(text);
    });

    it('should strip even if markers are on the same line (though unlikely)', () => {
      const text =
        'A--- Content from referenced files ---B--- End of content ---C';
      expect(stripReferenceContent(text)).toBe('AC');
    });

    it('should strip multiple blocks correctly and preserve text in between', () => {
      const text =
        'Start\n--- Content from referenced files ---\nBlock1\n--- End of content ---\nMiddle\n--- Content from referenced files ---\nBlock2\n--- End of content ---\nEnd';
      expect(stripReferenceContent(text)).toBe('Start\nMiddle\nEnd');
    });
  });
});
