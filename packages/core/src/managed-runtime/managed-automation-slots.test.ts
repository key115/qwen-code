/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  automationSlots,
  compileCron,
  cronMatches,
  isSlot,
  resolvesTimezone,
  slotOccurrenceKey,
  wallClock,
} from './managed-automation-slots.js';
import { ManagedSessionRecordError } from './managed-session-records.js';

// 【補足】このファイルの役割: managed-automation-slots.ts（スケジュールの cron 式 + タイムゾーンから
// 発火時刻「スロット」を列挙する TS 版評価器）のテスト。
// - 前半の describe: contracts/managed-automation-slots-v1.fixtures.json の共有ケースをリプレイし、
//   本番評価器である Java 側（packages/managed-agent-server の CronSlots）と結果が一致することを保証する
// - 後半の describe: cron 文法の展開・拒否、Vixie cron の曜日/日付の意味論、
//   夏時間（DST）の gap（時計が飛ぶ）/ fold（時計が重なる）、上限超過時の切り詰めなどを個別に検証する

// 【補足】スロット列挙の共有ケース: (after, until] の期間で cron が発火する時刻（slots）と、
// limit で切り詰めたかどうか（truncated）の期待値。

interface SlotCase {
  id: string;
  cron: string;
  timezone: string;
  after: string;
  until: string;
  limit: number;
  slots: string[];
  truncated: boolean;
}
// 【補足】ある瞬間（instant）をタイムゾーン上の壁時計（wall clock: 現地の年月日時分・曜日・UTC オフセット）
// に変換した結果の期待値。
interface WallCase {
  instant: string;
  timezone: string;
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
  offsetMinutes: number;
}
const fixtures = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-automation-slots-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  contract: string;
  timezones: string[];
  cases: SlotCase[];
  wallClocks: WallCase[];
};

// 【補足】at: ISO 文字列 → エポックミリ秒。iso: エポックミリ秒 → 秒までの ISO 文字列（ミリ秒を落として 'Z' を付ける）。
// フィクスチャの表記と比較しやすくするための小さな変換ヘルパー。
const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;

describe('automation slots contract', () => {
  // 【補足】契約名の固定と、フィクスチャのタイムゾーンがすべて解決できること、
  // 架空のゾーンや Java 側が受け付けない短縮 ID（EST など）は解決不可と判定されることを確認する。
  it('pins the contract name and resolves every anchored zone', () => {
    expect(fixtures.contract).toBe('managed-automation-slots/1');
    for (const zone of fixtures.timezones) {
      expect({ zone, resolves: resolvesTimezone(zone) }).toEqual({
        zone,
        resolves: true,
      });
    }
    expect(resolvesTimezone('Mars/Olympus_Mons')).toBe(false);
    // ICU resolves these short ids; the production evaluator's acceptance
    // set (`ZoneId.getAvailableZoneIds()`) refuses them, so the contract
    // names what the production side knows.
    //
    // 日本語
    // ICU（Node の Intl が使う国際化ライブラリ）はこれらの短縮 ID を解決できるが、本番評価器の受け入れ集合
    // （Java の `ZoneId.getAvailableZoneIds()`）は拒否する。そのため契約は本番側が知っているものに合わせる。
    for (const short of ['EST', 'HST', 'MST']) {
      expect(resolvesTimezone(short)).toBe(false);
    }
  });

  // 【補足】共有ケースを全件リプレイする。ケース数が 20 を超えることも確認し、
  // フィクスチャが誤って空・縮小されてもテストが素通りしないようにしている。
  // 比較対象に id を含めるのは、失敗時にどのケースかを差分表示で分かるようにするため。
  it('replays every shared slot case', () => {
    expect(fixtures.cases.length).toBeGreaterThan(20);
    for (const slotCase of fixtures.cases) {
      const result = automationSlots({
        cron: slotCase.cron,
        timezone: slotCase.timezone,
        afterMs: at(slotCase.after),
        untilMs: at(slotCase.until),
        limit: slotCase.limit,
      });
      expect({
        id: slotCase.id,
        slots: result.slots.map(iso),
        truncated: result.truncated,
      }).toEqual({
        id: slotCase.id,
        slots: slotCase.slots,
        truncated: slotCase.truncated,
      });
    }
  });

  // 【補足】壁時計変換の共有ケースを全件リプレイする。分割代入の残余（...expected）で
  // instant と timezone 以外を期待値として取り出している。expect の第 2 引数は失敗時のメッセージ。
  it('replays every shared wall clock', () => {
    for (const wall of fixtures.wallClocks) {
      const { instant, timezone, ...expected } = wall;
      expect(
        wallClock(at(instant), timezone),
        `${instant} ${timezone}`,
      ).toEqual(expected);
    }
  });

  // 【補足】秒の端数（45 秒）を含む瞬間でも、UTC オフセットが分単位で正確に求まることを確認する。
  it('answers the exact offset for an instant with a sub-minute fraction', () => {
    // `formatToParts` carries no seconds; the subtraction must align to
    // the minute or a trailing fraction over 30 s biases the offset.
    //
    // 日本語
    // `formatToParts` は秒を持たない。そのため差し引き計算は分に揃えなければならず、
    // そうしないと 30 秒を超える端数がオフセットを（丸めで 1 分）ずらしてしまう。
    // 【補足】Australia/Lord_Howe は 30 分単位のオフセット（+10:30）を持つゾーンの例。
    expect(wallClock(at('2026-07-01T12:00:45Z'), 'UTC').offsetMinutes).toBe(0);
    expect(
      wallClock(at('2026-07-01T12:00:45Z'), 'Asia/Shanghai').offsetMinutes,
    ).toBe(480);
    expect(
      wallClock(at('2026-07-01T12:00:45Z'), 'America/New_York').offsetMinutes,
    ).toBe(-240);
    expect(
      wallClock(at('2026-07-01T12:00:45Z'), 'Australia/Lord_Howe')
        .offsetMinutes,
    ).toBe(630);
  });
});

describe('automation slots evaluator', () => {
  // 【補足】cron 文法の展開を検証する。'5/15' は 5 分から 15 分おき、'9-10,22' は範囲とリスト、
  // 曜日の 7 は日曜として 0 に正規化される。'*' で始まるフィールド（'*/2' 含む）はワイルドカード扱い（*Wild = true）。
  it('expands the H6a grammar into matched values', () => {
    const matcher = compileCron('5/15 9-10,22 1 * 7');
    expect([...matcher.minute]).toEqual([5, 20, 35, 50]);
    expect([...matcher.hour]).toEqual([9, 10, 22]);
    expect([...matcher.dayOfMonth]).toEqual([1]);
    expect([...matcher.month]).toHaveLength(12);
    expect([...matcher.dayOfWeek]).toEqual([0]);
    expect(matcher.dayOfMonthWild).toBe(false);
    expect(matcher.dayOfWeekWild).toBe(false);
    expect(compileCron('* * */2 * *').dayOfMonthWild).toBe(true);
  });

  // 【補足】契約が拒否する式（フィールド数不足、範囲外の値、ステップ 0、逆順や同値の範囲、
  // 数値として曖昧な表記など）がすべて ManagedSessionRecordError になることを確認する。
  it('refuses what the contract refuses', () => {
    for (const expression of [
      '* * * *',
      '60 * * * *',
      '* * 0 * *',
      '* * * 13 *',
      '* * * * 8',
      '*/0 * * * *',
      '5-5 * * * *',
      '9-5 * * * *',
      // Atoms the H6a grammar and the Java evaluator both shape-refuse;
      // `Number()` would have coerced half of each into a firing set.
      // 日本語: H6a の文法と Java の評価器がどちらも形の段階で拒否するアトム。
      // `Number()` で変換していたら、それぞれの半分は発火集合に強制変換されてしまっていた
      // （例: Number('5.0') = 5、Number('0x5') = 5、Number('') = 0）。
      ' * * * *',
      '-5 * * * *',
      '5/2/3 * * * *',
      '1-2-3 * * * *',
      '5.0 * * * *',
      '1e1 * * * *',
      '0x5 * * * *',
    ]) {
      expect(() => compileCron(expression)).toThrow(ManagedSessionRecordError);
    }
  });

  // 【補足】Vixie cron の意味論: 日（day-of-month）と曜日（day-of-week）が両方とも制限されている場合は
  // 「どちらかに一致すれば発火」（OR）。片方がワイルドカード（'*' で始まる。'*/1' も含む）なら、
  // もう片方だけで判定する。'0 0 1 * */1' では曜日がワイルド扱いなので、1 日だけが発火する。
  it('matches a day under Vixie semantics', () => {
    const either = compileCron('0 0 1 * 1');
    const monday = { minute: 0, hour: 0, day: 8, month: 6, weekday: 1 };
    const first = { minute: 0, hour: 0, day: 1, month: 7, weekday: 3 };
    const neither = { minute: 0, hour: 0, day: 9, month: 6, weekday: 2 };
    expect(cronMatches(either, monday)).toBe(true);
    expect(cronMatches(either, first)).toBe(true);
    expect(cronMatches(either, neither)).toBe(false);
    const both = compileCron('0 0 1 * */1');
    expect(cronMatches(both, monday)).toBe(false);
    expect(cronMatches(both, first)).toBe(true);
  });

  // 【補足】夏時間開始で存在しない現地時刻（gap）の扱い: 02:30 は存在しないため、
  // gap 直後の最初の瞬間（07:00Z = 現地 03:00）に 1 回だけ発火し、前後の分では発火しない。
  it('fires a skipped wall-clock minute once, after the gap', () => {
    const matcher = compileCron('30 2 * * *');
    // 2026-03-08 02:30 America/New_York does not exist; 07:00Z follows.
    // 2026-03-08 02:30（America/New_York）は存在しない。その直後が 07:00Z である。
    expect(
      isSlot(matcher, 'America/New_York', at('2026-03-08T06:59:00Z')),
    ).toBe(false);
    expect(
      isSlot(matcher, 'America/New_York', at('2026-03-08T07:00:00Z')),
    ).toBe(true);
    expect(
      isSlot(matcher, 'America/New_York', at('2026-03-08T07:01:00Z')),
    ).toBe(false);
  });

  // 【補足】夏時間終了で現地時刻が 2 回現れる（fold）場合の扱い: 最初の瞬間だけ発火し、2 回目は発火しない。
  // 二重実行を防ぐための仕様。
  it('fires a repeated wall-clock minute once, at its first instant', () => {
    const matcher = compileCron('30 1 * * *');
    // 2026-11-01 01:30 America/New_York happens at 05:30Z and 06:30Z.
    // 2026-11-01 01:30（America/New_York）は 05:30Z と 06:30Z の 2 回発生する。
    expect(
      isSlot(matcher, 'America/New_York', at('2026-11-01T05:30:00Z')),
    ).toBe(true);
    expect(
      isSlot(matcher, 'America/New_York', at('2026-11-01T06:30:00Z')),
    ).toBe(false);
    // The fold never hides an ordinary day.
    // fold の処理が通常の日の発火を隠すことはない（翌日の 06:30Z = 現地 01:30 は発火する）。
    expect(
      isSlot(matcher, 'America/New_York', at('2026-11-02T06:30:00Z')),
    ).toBe(true);
  });

  // 【補足】期間内のスロット数が limit を超えたら、古いものを捨てて最新の limit 件を残し、
  // truncated = true で切り詰めを知らせる（after は含まず until は含む区間であることも分かる）。
  it('keeps the newest slots when the window overflows the limit', () => {
    const result = automationSlots({
      cron: '* * * * *',
      timezone: 'UTC',
      afterMs: at('2026-01-05T10:00:00Z'),
      untilMs: at('2026-01-05T10:10:00Z'),
      limit: 2,
    });
    expect(result.slots.map(iso)).toEqual([
      '2026-01-05T10:09:00Z',
      '2026-01-05T10:10:00Z',
    ]);
    expect(result.truncated).toBe(true);
  });

  // 【補足】評価できない入力（解決できないタイムゾーン、0 以下の limit）は例外で拒否することを確認する。
  it('refuses a window it cannot evaluate', () => {
    expect(() =>
      automationSlots({
        cron: '* * * * *',
        timezone: 'Mars/Olympus_Mons',
        afterMs: 0,
        untilMs: 60_000,
        limit: 1,
      }),
    ).toThrow(/does not resolve/);
    expect(() =>
      automationSlots({
        cron: '* * * * *',
        timezone: 'UTC',
        afterMs: 0,
        untilMs: 60_000,
        limit: 0,
      }),
    ).toThrow(/positive limit/);
  });

  // 【補足】スロット時刻を発生キー（occurrence key: 'schedule:<ISO 時刻>'）へ正規化する。
  // このキーから決定的な automation_run ID が作られ（managed-automation-operations.ts）、同じ発生の重複実行を防ぐ。
  // 分ちょうどでない時刻は拒否される。
  it('canonicalizes a slot into its occurrence key', () => {
    expect(slotOccurrenceKey(at('2026-03-08T07:00:00Z'))).toBe(
      'schedule:2026-03-08T07:00:00Z',
    );
    expect(() => slotOccurrenceKey(at('2026-03-08T07:00:30Z'))).toThrow(
      /whole-minute/,
    );
  });
});
