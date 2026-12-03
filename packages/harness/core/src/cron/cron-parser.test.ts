/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: cron 式パーサー（cron/cron-parser.ts）の単体テスト。
// cron 式は「分 時 日 月 曜日」の 5 フィールドで実行時刻を表す書式（例: '*/5 * * * *' = 5 分ごと）。
// 検証対象:
//   - parseCronExpression: 文字列 → 各フィールドの許可値の配列（不正なら null）
//   - computeNextCronRun: 指定時刻より厳密に後の次回実行時刻（月末・うるう年・年跨ぎを含む）
//   - cronToHuman: /crontab 一覧などに表示する人間向けの説明文
// 注意: new Date(2025, 0, 15, ...) の月は 0 始まり（0 = 1 月）。Java の旧 java.util.Date と同じ癖。
import { describe, it, expect } from 'vitest';
import {
  parseCronExpression,
  computeNextCronRun,
  cronToHuman,
} from './cron-parser.js';

describe('cron-parser', () => {
  // -------------------------------------------------------------------------
  // parseCronExpression
  // -------------------------------------------------------------------------
  // （parseCronExpression: cron 式を解析して各フィールドの値の配列にする）
  describe('parseCronExpression', () => {
    // 【補足】'*/5' は 0 から 5 刻み。'*' のフィールドは全値（時 24・日 31・月 12・曜日 7 個）に展開される。
    it('parses "*/5 * * * *" (every 5 minutes)', () => {
      const result = parseCronExpression('*/5 * * * *');
      expect(result).not.toBeNull();
      expect(result!.minute).toEqual([0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55]);
      expect(result!.hour).toHaveLength(24);
      expect(result!.dayOfMonth).toHaveLength(31);
      expect(result!.month).toHaveLength(12);
      expect(result!.dayOfWeek).toHaveLength(7);
    });

    it('parses "0 9 * * 1" (9am every Monday)', () => {
      const result = parseCronExpression('0 9 * * 1');
      expect(result).not.toBeNull();
      expect(result!.minute).toEqual([0]);
      expect(result!.hour).toEqual([9]);
      expect(result!.dayOfWeek).toEqual([1]);
    });

    it('parses "0 0 1 * *" (midnight on first of month)', () => {
      const result = parseCronExpression('0 0 1 * *');
      expect(result).not.toBeNull();
      expect(result!.minute).toEqual([0]);
      expect(result!.hour).toEqual([0]);
      expect(result!.dayOfMonth).toEqual([1]);
    });

    it('parses ranges: "10-20 * * * *"', () => {
      const result = parseCronExpression('10-20 * * * *');
      expect(result).not.toBeNull();
      expect(result!.minute).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
    });

    it('parses lists: "1,15,30 * * * *"', () => {
      const result = parseCronExpression('1,15,30 * * * *');
      expect(result).not.toBeNull();
      expect(result!.minute).toEqual([1, 15, 30]);
    });

    it('parses range with step: "0-23/2 * * * *"', () => {
      const result = parseCronExpression('0-23/2 * * * *');
      expect(result).not.toBeNull();
      expect(result!.minute).toEqual([0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22]);
    });

    // 【補足】曜日の 7 は日曜日の別名として 0 に正規化される（cron の慣習で 0 と 7 はどちらも日曜）。
    it('accepts dayOfWeek 7 as Sunday alias', () => {
      const result = parseCronExpression('0 0 * * 7');
      expect(result).not.toBeNull();
      expect(result!.dayOfWeek).toEqual([0]); // 7 → 0 （7 は 0 に変換される）
    });

    // Invalid expressions （不正な式: 以下はすべて null を返すべきケース。フィールド数違い・範囲外の値など）
    it('returns null for "invalid"', () => {
      expect(parseCronExpression('invalid')).toBeNull();
    });

    it('returns null for empty string', () => {
      expect(parseCronExpression('')).toBeNull();
    });

    it('returns null for 4-field expression', () => {
      expect(parseCronExpression('* * * *')).toBeNull();
    });

    it('returns null for 6-field expression', () => {
      expect(parseCronExpression('* * * * * *')).toBeNull();
    });

    it('returns null for out-of-range minute (99)', () => {
      expect(parseCronExpression('99 * * * *')).toBeNull();
    });

    it('returns null for out-of-range hour (25)', () => {
      expect(parseCronExpression('0 25 * * *')).toBeNull();
    });

    it('returns null for out-of-range dayOfMonth (32)', () => {
      expect(parseCronExpression('0 0 32 * *')).toBeNull();
    });

    it('returns null for out-of-range month (13)', () => {
      expect(parseCronExpression('0 0 1 13 *')).toBeNull();
    });

    it('returns null for out-of-range dayOfWeek (8)', () => {
      expect(parseCronExpression('0 0 * * 8')).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // computeNextCronRun
  // -------------------------------------------------------------------------
  // （computeNextCronRun: 次回の実行時刻を計算する）
  describe('computeNextCronRun', () => {
    it('computes next run for every-5-minutes cron', () => {
      const fields = parseCronExpression('*/5 * * * *')!;
      // From 10:02 → next should be 10:05 （10:02 からなら次は 10:05）
      const from = new Date(2025, 0, 15, 10, 2, 0);
      const next = computeNextCronRun(fields, from);
      expect(next).not.toBeNull();
      expect(next!.getMinutes()).toBe(5);
      expect(next!.getHours()).toBe(10);
    });

    it('computes next run for specific time daily', () => {
      const fields = parseCronExpression('30 14 * * *')!;
      // From Jan 15 2:29pm → same day 2:30pm （1 月 15 日 14:29 からなら同日 14:30）
      const from = new Date(2025, 0, 15, 14, 29, 0);
      const next = computeNextCronRun(fields, from);
      expect(next).not.toBeNull();
      expect(next!.getHours()).toBe(14);
      expect(next!.getMinutes()).toBe(30);
      expect(next!.getDate()).toBe(15);
    });

    it('crosses to next day when time has passed', () => {
      const fields = parseCronExpression('0 9 * * *')!;
      // From Jan 15 at 10am → next is Jan 16 at 9am （1 月 15 日 10:00 からなら次は 1 月 16 日 9:00）
      const from = new Date(2025, 0, 15, 10, 0, 0);
      const next = computeNextCronRun(fields, from);
      expect(next).not.toBeNull();
      expect(next!.getDate()).toBe(16);
      expect(next!.getHours()).toBe(9);
      expect(next!.getMinutes()).toBe(0);
    });

    it('crosses to next month', () => {
      const fields = parseCronExpression('0 0 1 * *')!;
      // From Jan 15 → Feb 1 （1 月 15 日からなら 2 月 1 日）
      const from = new Date(2025, 0, 15, 0, 0, 0);
      const next = computeNextCronRun(fields, from);
      expect(next).not.toBeNull();
      expect(next!.getMonth()).toBe(1); // February （2 月。月は 0 始まり）
      expect(next!.getDate()).toBe(1);
    });

    it('crosses to next year', () => {
      const fields = parseCronExpression('0 0 1 1 *')!;
      // From Dec 15 2025 → Jan 1 2026 （2025 年 12 月 15 日からなら 2026 年 1 月 1 日）
      const from = new Date(2025, 11, 15, 0, 0, 0);
      const next = computeNextCronRun(fields, from);
      expect(next).not.toBeNull();
      expect(next!.getFullYear()).toBe(2026);
      expect(next!.getMonth()).toBe(0);
      expect(next!.getDate()).toBe(1);
    });

    // 【補足】from と同時刻ちょうどは返さない（厳密に後）。同じ分に二重発火しないための性質。
    it('returns a time strictly after from', () => {
      const fields = parseCronExpression('*/1 * * * *')!;
      const from = new Date(2025, 0, 15, 10, 30, 0);
      const next = computeNextCronRun(fields, from);
      expect(next).not.toBeNull();
      expect(next!.getTime()).toBeGreaterThan(from.getTime());
    });

    it('handles day-of-week constraint (every Monday)', () => {
      const fields = parseCronExpression('0 9 * * 1')!;
      // Wednesday Jan 15, 2025 → next Monday Jan 20 （2025 年 1 月 15 日（水）からなら次の月曜 1 月 20 日）
      const from = new Date(2025, 0, 15, 10, 0, 0);
      const next = computeNextCronRun(fields, from);
      expect(next).not.toBeNull();
      expect(next!.getDay()).toBe(1); // Monday （月曜日になる）
    });

    it('handles OR semantics for dom + dow when both constrained', () => {
      // "0 0 15 * 1" → fires if day=15 OR day=Monday （日と曜日の両方が指定されたら「15 日 または 月曜日」で発火する（標準 cron の OR 規則））
      const fields = parseCronExpression('0 0 15 * 1')!;
      // From Jan 1 2025 (Wednesday) → should fire on Jan 6 (Monday) or Jan 15 （2025 年 1 月 1 日（水）からなら 1 月 6 日（月）か 1 月 15 日に発火するはず）
      const from = new Date(2025, 0, 1, 0, 0, 0);
      const next = computeNextCronRun(fields, from);
      expect(next).not.toBeNull();
      // Should be whichever comes first （どちらか早い方になるはず）
      const isMonday = next!.getDay() === 1;
      const is15th = next!.getDate() === 15;
      expect(isMonday || is15th).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // cronToHuman
  // -------------------------------------------------------------------------
  // （cronToHuman: 人間が読める説明文への変換）
  describe('cronToHuman', () => {
    it('converts "*/5 * * * *" to "Every 5 minutes"', () => {
      expect(cronToHuman('*/5 * * * *')).toBe('Every 5 minutes');
    });

    it('converts "*/1 * * * *" to "Every minute"', () => {
      expect(cronToHuman('*/1 * * * *')).toBe('Every minute');
    });

    it('converts "0 * * * *" to "Every hour"', () => {
      expect(cronToHuman('0 * * * *')).toBe('Every hour');
    });

    it('converts "30 * * * *" to "Every hour at :30"', () => {
      expect(cronToHuman('30 * * * *')).toBe('Every hour at :30');
    });

    it('converts "0 */2 * * *" to "Every 2 hours"', () => {
      expect(cronToHuman('0 */2 * * *')).toBe('Every 2 hours');
    });

    it('converts daily cron to human readable with time', () => {
      const result = cronToHuman('0 9 * * *');
      expect(result).toMatch(/Every day at .*9:00.*/);
    });

    it('converts weekday cron "0 9 * * 1" to include Monday', () => {
      const result = cronToHuman('0 9 * * 1');
      expect(result).toMatch(/Monday/);
    });

    it('converts "0 9 * * 1-5" to Weekdays', () => {
      const result = cronToHuman('0 9 * * 1-5');
      expect(result).toMatch(/Weekdays/);
    });

    it('describes expressions the hand-written cases do not claim', () => {
      // These used to fall through to the raw expression, which left the
      // /crontab table showing a bare cron string with no reading.
      //
      // 日本語
      // 以前はこれらの式が生の式文字列のまま返されていたため、/crontab の一覧に
      // 説明の無い cron 文字列だけが表示されていた。
      expect(cronToHuman('0 9 1,15 * *')).toBe('At 9:00 AM on the 1st and 15th');
      expect(cronToHuman('0 10 15 8 *')).toBe(
        'At 10:00 AM on the 15th in August',
      );
    });

    it('never returns the expression unchanged for a valid 5-field cron', () => {
      // The table prints the reading underneath the expression and suppresses
      // it when the two match, so any expression that round-trips would render
      // without a description.
      //
      // 日本語
      // 一覧表は式の下に説明文を表示し、両者が同じなら説明を省略する。そのため式をそのまま返す（round-trip する）
      // 式があると、説明なしで表示されてしまう。ここで有効な式を幅広く列挙して、それが起きないことを確かめる。
      const expressions = [
        '* * * * *',
        '*/1 * * * *',
        '*/15 * * * *',
        '0 * * * *',
        '30 * * * *',
        '0 */2 * * *',
        '0 9 * * *',
        '0 9 * * 1',
        '0 9 * * 1-5',
        '0 9 * * 0',
        '0 9 * * 7',
        '0 9 1 * *',
        '0 9 15 6 *',
        '0 10 15 8 *',
        '0 9 1,15 * *',
        '0 9,17 * * *',
        '0,30 * * * *',
        '0 0 */2 * *',
        '0 9 * 1,7 *',
        '0 9 * * 2-4',
        '*/5 9-17 * * 1-5',
        '15 14 1 * *',
        '0 22 * * 1-5',
        '23 0-20/2 * * *',
        '5 0 * 8 *',
        '0 0 1 1 *',
        '* 0 * * *',
        '0 * 1 * *',
      ];
      for (const expr of expressions) {
        // 【補足】expect の第 2 引数は失敗時に表示するメッセージ（どの式で失敗したか分かるようにする）。
        expect(cronToHuman(expr), `no reading for ${expr}`).not.toBe(expr);
      }
    });

    it('returns raw string for invalid expressions', () => {
      expect(cronToHuman('invalid')).toBe('invalid');
    });
  });

  // -------------------------------------------------------------------------
  // Boundary dates
  // -------------------------------------------------------------------------
  // （境界となる日付: 31 日が無い月、年跨ぎ、うるう年）
  describe('boundary dates', () => {
    it('skips months without day 31: Jan 31 → next "0 0 31 * *" is Mar 31', () => {
      // 2025 is not a leap year (Feb has 28 days). Cron `0 0 31 * *` walks past
      // Feb (no 31) and Mar (has 31) — next fire is Mar 31 2025 00:00.
      // 2025 年はうるう年ではない（2 月は 28 日まで）。`0 0 31 * *` は 2 月（31 日なし）を飛ばし、
      // 3 月（31 日あり）へ進むので、次回は 2025 年 3 月 31 日 00:00 になる。
      const fields = parseCronExpression('0 0 31 * *')!;
      // 1 second after the would-be Jan 31 00:00 fire so we don't pick that. （1 月 31 日 00:00 の発火候補を選ばないよう、その 1 秒後から計算する）
      const from = new Date(2025, 0, 31, 0, 0, 1);
      const next = computeNextCronRun(fields, from);
      expect(next).not.toBeNull();
      expect(next!.getFullYear()).toBe(2025);
      expect(next!.getMonth()).toBe(2); // March (0-indexed) （3 月。0 始まり）
      expect(next!.getDate()).toBe(31);
      expect(next!.getHours()).toBe(0);
      expect(next!.getMinutes()).toBe(0);
    });

    it('crosses year boundary: Dec 31 23:59 → "*/5 * * * *" → Jan 1 00:00 next year', () => {
      const fields = parseCronExpression('*/5 * * * *')!;
      const from = new Date(2025, 11, 31, 23, 59, 0); // Dec 31, 2025 23:59 （2025 年 12 月 31 日 23:59）
      const next = computeNextCronRun(fields, from);
      expect(next).not.toBeNull();
      expect(next!.getFullYear()).toBe(2026);
      expect(next!.getMonth()).toBe(0); // January （1 月になる）
      expect(next!.getDate()).toBe(1);
      expect(next!.getHours()).toBe(0);
      expect(next!.getMinutes()).toBe(0);
    });

    it('hits Feb 29 in a leap year: "0 0 29 2 *" from Jan 1 2024 → Feb 29 2024', () => {
      const fields = parseCronExpression('0 0 29 2 *')!;
      const from = new Date(2024, 0, 1, 0, 0, 0); // Jan 1, 2024 (leap year) （2024 年 1 月 1 日。うるう年）
      const next = computeNextCronRun(fields, from);
      expect(next).not.toBeNull();
      expect(next!.getFullYear()).toBe(2024);
      expect(next!.getMonth()).toBe(1); // February （2 月になる）
      expect(next!.getDate()).toBe(29);
    });

    it('skips non-leap years: "0 0 29 2 *" from Jan 1 2025 → Feb 29 2028', () => {
      // 2025, 2026, 2027 are non-leap; 2028 is the next leap year. （2025・2026・2027 年はうるう年でなく、次のうるう年は 2028 年）
      const fields = parseCronExpression('0 0 29 2 *')!;
      const from = new Date(2025, 0, 1, 0, 0, 0);
      const next = computeNextCronRun(fields, from);
      expect(next).not.toBeNull();
      expect(next!.getFullYear()).toBe(2028);
      expect(next!.getMonth()).toBe(1);
      expect(next!.getDate()).toBe(29);
    });
  });

  // -------------------------------------------------------------------------
  // Invalid input edge cases
  // -------------------------------------------------------------------------
  // （不正入力の境界ケース）
  describe('invalid input edge cases', () => {
    it('returns null for negative field value "-1"', () => {
      // Source's expandField regexes (\\d+, \\d+-\\d+, etc.) reject leading "-". （ソースの expandField の正規表現（\\d+、\\d+-\\d+ など）は先頭の '-' を受け付けない）
      expect(parseCronExpression('-1 * * * *')).toBeNull();
    });

    it('returns null for floating-point field value "1.5"', () => {
      // Decimal point fails all of expandField's regexes. （小数点は expandField のどの正規表現にも一致しない）
      expect(parseCronExpression('1.5 * * * *')).toBeNull();
    });

    it('returns null for shorthand alias "@daily" (aliases not supported)', () => {
      // parseCronExpression splits on whitespace; @daily yields a single field,
      // length !== 5 → null. Source comment: "No L, W, ?, or name aliases."
      // （訳）parseCronExpression は空白で分割するので、@daily は 1 フィールドしかなく、
      // 長さが 5 でないため null になる。ソースのコメントにも「L, W, ?, 名前による別名は非対応」とある。
      expect(parseCronExpression('@daily')).toBeNull();
      expect(parseCronExpression('@hourly')).toBeNull();
      expect(parseCronExpression('@reboot')).toBeNull();
    });

    it('accepts step larger than range: "*/100 * * * *" → minute [0]', () => {
      // For minute (range 0-59), step 100 → the loop adds only i=0, so minute=[0].
      // Per source: step is rejected only when < 1, so /100 is valid syntax.
      // （訳）分（範囲 0〜59）で刻み 100 だとループは i=0 だけを追加するので minute=[0] になる。
      // ソース上、刻みが拒否されるのは 1 未満のときだけなので、/100 は文法的に有効。
      const result = parseCronExpression('*/100 * * * *');
      expect(result).not.toBeNull();
      expect(result!.minute).toEqual([0]);
      expect(result!.hour).toHaveLength(24); // wildcard （ワイルドカード）
    });
  });
});
