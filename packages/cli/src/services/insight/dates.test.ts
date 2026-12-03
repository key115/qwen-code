/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { dayKey, hourOfDay, parseDayKey, todayKey } from './dates.js';

// 【補足】このファイルの役割: insight（/insight コマンドの利用状況レポート）で使う日付ユーティリティ
// （./dates.ts）の単体テスト。dayKey は日時を 'YYYY-MM-DD' 形式の「日キー」に、parseDayKey はその逆変換、
// todayKey は今日の日キー、hourOfDay は時刻（0〜23）を返す。
// これらは DataProcessor.ts（ヒートマップ・連続日数 streak・活動時間帯の集計）や
// StaticInsightGenerator.ts から使われ、日付の境界がずれると「何日に作業したか」の集計がずれる。
// 【補足】JavaScript の Date は月が 0 始まり（new Date(2026, 0, 15) は 1 月 15 日）。Java の
// LocalDate.of(2026, 1, 15) とは異なるので注意。

// All assertions are timezone-independent: dates are constructed with the
// local-time Date constructor and compared against local-derived
// expectations, so the suite passes under any TZ. Run it explicitly with
// `TZ=UTC` and `TZ=America/New_York` to exercise both offset signs.
//
// 日本語
// すべてのアサーションはタイムゾーン（TZ）に依存しない: 日付はローカル時刻版の Date コンストラクタで作り、
// 期待値もローカル時刻から導いて比較するので、どの TZ でもこのスイートは通る。UTC との時差の正負両方を
// 試すには、`TZ=UTC` と `TZ=America/New_York` を明示して実行する。

// 【補足】dayKey が UTC ではなく「ローカルの暦日」で日キーを作ることを確認する。
describe('dayKey', () => {
  it('keys a local-time instant by its local calendar day', () => {
    expect(dayKey(new Date(2026, 0, 15, 0, 0, 0))).toBe('2026-01-15');
    expect(dayKey(new Date(2026, 0, 15, 23, 59, 59))).toBe('2026-01-15');
  });

  // 【補足】月・日が 1 桁でも 2 桁にゼロ埋めされること（文字列ソートで日付順になるために必要）。
  it('zero-pads month and day', () => {
    expect(dayKey(new Date(2026, 8, 5, 12))).toBe('2026-09-05');
  });

  it('keys late-evening and early-morning instants to their local day', () => {
    // The UTC alternative would shift one of these across midnight for
    // any non-UTC viewer; the local key never does.
    // UTC で日キーを作る方式だと、UTC 以外の地域の利用者にとってはこのどちらかが日付の境界（深夜 0 時）を
    // またいでずれてしまう。ローカル時刻による日キーならずれない。
    const lateEvening = new Date(2026, 6, 20, 23, 30);
    const earlyMorning = new Date(2026, 6, 21, 0, 30);
    expect(dayKey(lateEvening)).toBe('2026-07-20');
    expect(dayKey(earlyMorning)).toBe('2026-07-21');
  });
});

// 【補足】日キー文字列を「その日のローカル深夜 0 時」の Date に戻せることを確認する。
describe('parseDayKey', () => {
  it('parses a day key to local midnight of that day', () => {
    const parsed = parseDayKey('2026-07-20');
    expect(parsed.getFullYear()).toBe(2026);
    expect(parsed.getMonth()).toBe(6);
    expect(parsed.getDate()).toBe(20);
    expect(parsed.getHours()).toBe(0);
    expect(parsed.getMinutes()).toBe(0);
  });

  it('round-trips with dayKey without shifting the day', () => {
    // The old `new Date('YYYY-MM-DD')` parse produced UTC midnight, which
    // local normalization then shifted to the previous day in
    // negative-offset timezones. Local construction cannot shift.
    // 以前の `new Date('YYYY-MM-DD')` による解析は UTC の深夜 0 時を返していたため、ローカル時刻への
    // 正規化で、UTC より遅れたタイムゾーン（例: 米国）では前日にずれていた。ローカル時刻で組み立てればずれない。
    // 【補足】JavaScript の仕様では日付だけの ISO 文字列は UTC として解釈される（落とし穴）。
    // ここでは dayKey → parseDayKey → dayKey の往復（round-trip）で元の文字列に戻ることを検証する。
    for (const key of ['2026-01-01', '2026-07-20', '2026-12-31']) {
      expect(dayKey(parseDayKey(key))).toBe(key);
    }
  });
});

// 【補足】todayKey は引数で「現在時刻」を注入できる（テストで時刻を固定するため）。省略時は実際の現在時刻。
describe('todayKey', () => {
  it('keys the injected now by its local day', () => {
    expect(todayKey(new Date(2026, 6, 20, 7, 0))).toBe('2026-07-20');
  });

  it('defaults to the current time', () => {
    expect(todayKey()).toBe(dayKey(new Date()));
  });
});

// 【補足】活動時間帯（activeHours）の集計に使う、ローカル時刻の「時」（0〜23）を返すことを確認する。
describe('hourOfDay', () => {
  it('buckets by the local hour', () => {
    expect(hourOfDay(new Date(2026, 6, 20, 7, 59))).toBe(7);
    expect(hourOfDay(new Date(2026, 6, 20, 0, 0))).toBe(0);
    expect(hourOfDay(new Date(2026, 6, 20, 23, 0))).toBe(23);
  });
});
