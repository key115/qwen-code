import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { matches, nextFireTime, parseCron } from './cronParser.js';

// 【補足】このファイルの役割: cronParser.ts の単体テスト。5 フィールド形式の cron 式
// （分 時 日 月 曜日）を解析する parseCron、ある日時が式に一致するか判定する matches、
// 指定時刻より後の次回発火時刻を求める nextFireTime を検証する。
// これらは packages/core/src/services/cronScheduler.ts（/loop やスケジュール済みタスクの実行）の
// 土台であり、誤ると「タスクが動かない・二重に動く・過去に戻って発火する」といった不具合になる。
// 主な観点: Vixie cron 互換の書式（範囲・リスト・ステップ・N/step）、不正値の拒否、
// 日と曜日の両方指定時の OR 判定、夏時間（DST）切り替わり時の時刻計算。
describe('parseCron', () => {
  // 【補足】parseCron は各フィールドを Set<number>（許可される値の集合）に展開する。
  // '*' なら全値（分 60 個、時 24 個、日 31 個、月 12 個、曜日 7 個）になることを確認する。
  it('parses wildcard fields', () => {
    const fields = parseCron('* * * * *');
    expect(fields.minute.size).toBe(60);
    expect(fields.hour.size).toBe(24);
    expect(fields.dayOfMonth.size).toBe(31);
    expect(fields.month.size).toBe(12);
    expect(fields.dayOfWeek.size).toBe(7);
  });

  it('parses single values', () => {
    const fields = parseCron('5 14 1 6 3');
    expect([...fields.minute]).toEqual([5]);
    expect([...fields.hour]).toEqual([14]);
    expect([...fields.dayOfMonth]).toEqual([1]);
    expect([...fields.month]).toEqual([6]);
    expect([...fields.dayOfWeek]).toEqual([3]);
  });

  // 【補足】以下 3 つは範囲 'a-b'、リスト 'a,b,c'、ステップ '*/n' の展開を確認する。
  // Set の列挙順は挿入順なので、sort((a, b) => a - b) で数値昇順に並べてから比較している
  // （JavaScript の sort() は引数なしだと文字列比較になるため比較関数が必要）。
  it('parses ranges', () => {
    const fields = parseCron('1-5 * * * *');
    expect([...fields.minute].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
  });

  it('parses comma lists', () => {
    const fields = parseCron('0,15,30,45 * * * *');
    expect([...fields.minute].sort((a, b) => a - b)).toEqual([0, 15, 30, 45]);
  });

  it('parses steps', () => {
    const fields = parseCron('*/15 * * * *');
    expect([...fields.minute].sort((a, b) => a - b)).toEqual([0, 15, 30, 45]);
  });

  // 【補足】domIsWild / dowIsWild は「日（day-of-month）/曜日（day-of-week）フィールドがワイルドカード扱いか」
  // のフラグで、後述の日と曜日の OR/AND 判定に使われる。Vixie cron と同様に、フィールドの
  // 先頭文字が '*' かどうかだけで決まる（'*/2' や '*,10' はワイルドカード扱い、'1,*' は扱わない）ことを確認する。
  it('uses the leading character for Vixie day wildcard flags', () => {
    expect(parseCron('0 0 */2 * 1').domIsWild).toBe(true);
    expect(parseCron('0 0 15 * */3').dowIsWild).toBe(true);
    expect(parseCron('0 0 *,10 * 1').domIsWild).toBe(true);
    expect(parseCron('0 0 15 * *,3').dowIsWild).toBe(true);
    expect(parseCron('0 0 1,* * 1').domIsWild).toBe(false);
    expect(parseCron('0 0 15 * 1,*').dowIsWild).toBe(false);
  });

  it('parses range with step', () => {
    const fields = parseCron('1-10/3 * * * *');
    expect([...fields.minute].sort((a, b) => a - b)).toEqual([1, 4, 7, 10]);
  });

  it('applies a step to a single starting value (N/step means N-max/step)', () => {
    // Vixie-cron: `5/15` starts at 5 and steps to the field maximum,
    // i.e. minutes 5, 20, 35, 50 — not just {5}.
    // （Vixie cron では `5/15` は 5 から始めてフィールドの最大値までステップする。
    // つまり 5, 20, 35, 50 分であり、{5} だけではない。）
    const fields = parseCron('5/15 * * * *');
    expect([...fields.minute].sort((a, b) => a - b)).toEqual([5, 20, 35, 50]);
  });

  it('applies a step to a single starting hour value', () => {
    // `0/6` in the hour field → hours 0, 6, 12, 18.
    // （時フィールドの `0/6` → 0, 6, 12, 18 時。）
    const fields = parseCron('* 0/6 * * *');
    expect([...fields.hour].sort((a, b) => a - b)).toEqual([0, 6, 12, 18]);
  });

  // 【補足】ここから異常系。フィールド数が 5 でない（秒付き 6 フィールド形式も非対応）、
  // 範囲外の値（分 60・時 25・日 0・月 13・曜日 8）、ステップ 0、数字の後ろのゴミ文字などは
  // 例外を投げる。不正な式を黙って受け入れると、意図しない時刻にタスクが動くため。
  it('throws on wrong number of fields', () => {
    expect(() => parseCron('* * *')).toThrow('must have exactly 5 fields');
    expect(() => parseCron('* * * * * *')).toThrow(
      'must have exactly 5 fields',
    );
  });

  it('throws on out-of-range values', () => {
    expect(() => parseCron('60 * * * *')).toThrow('out of bounds');
    expect(() => parseCron('* 25 * * *')).toThrow('out of bounds');
    expect(() => parseCron('* * 0 * *')).toThrow('out of bounds');
    expect(() => parseCron('* * * 13 *')).toThrow('out of bounds');
    expect(() => parseCron('* * * * 8')).toThrow('out of bounds');
  });

  // 【補足】曜日は 0 と 7 のどちらも日曜日を表す慣習がある。7 は受け付けた上で 0 に正規化する。
  it('accepts 7 as Sunday and normalizes to 0', () => {
    const fields = parseCron('* * * * 7');
    expect(fields.dayOfWeek.has(0)).toBe(true);
    expect(fields.dayOfWeek.has(7)).toBe(false);
  });

  it('throws on invalid step', () => {
    expect(() => parseCron('*/0 * * * *')).toThrow('Invalid step');
  });

  it('throws on malformed numeric tokens', () => {
    expect(() => parseCron('5x * * * *')).toThrow('Invalid value');
    expect(() => parseCron('1-5x * * * *')).toThrow('Invalid range');
    expect(() => parseCron('1-2-3 * * * *')).toThrow('Invalid range');
    expect(() => parseCron('*/15garbage * * * *')).toThrow('Invalid step');
    expect(() => parseCron('1-10/3x * * * *')).toThrow('Invalid step');
    expect(() => parseCron('5/2x * * * *')).toThrow('Invalid step');
  });
});

// 【補足】matches(式, 日時) は、その日時（ローカル時刻の分単位）が cron 式に一致するかを返す。
// 注意: JavaScript の new Date(年, 月, 日, ...) の月は 0 始まり（0 = 1 月）。Java の旧 Calendar と同じ。
describe('matches', () => {
  it('matches every-minute cron', () => {
    const date = new Date(2025, 0, 15, 10, 30); // Jan 15 2025, 10:30 （2025 年 1 月 15 日 10:30）
    expect(matches('* * * * *', date)).toBe(true);
  });

  it('matches specific minute', () => {
    const date = new Date(2025, 0, 15, 10, 30);
    expect(matches('30 * * * *', date)).toBe(true);
    expect(matches('31 * * * *', date)).toBe(false);
  });

  it('matches specific hour and minute', () => {
    const date = new Date(2025, 0, 15, 14, 0);
    expect(matches('0 14 * * *', date)).toBe(true);
    expect(matches('0 13 * * *', date)).toBe(false);
  });

  it('matches day of week', () => {
    // Jan 15 2025 is a Wednesday (day 3)
    // （2025 年 1 月 15 日は水曜日＝曜日番号 3）
    const date = new Date(2025, 0, 15, 10, 0);
    expect(matches('* * * * 3', date)).toBe(true);
    expect(matches('* * * * 1', date)).toBe(false);
  });

  // 【補足】標準 cron の有名な仕様: 日（dom）と曜日（dow）が両方とも '*' 以外で指定されていると、
  // 「どちらか一方に一致すれば発火」（OR）になる。直感（AND）と異なるので明示的に検証している。
  it('uses OR logic when both day-of-month and day-of-week are constrained', () => {
    // Jan 15 2025 is a Wednesday (day 3), day-of-month 15
    // （2025 年 1 月 15 日は水曜日（3）で、日は 15）
    const date = new Date(2025, 0, 15, 10, 0);
    // dom=1 (no match), dow=3 (match) → should match via OR
    // （日=1 は不一致、曜日=3 は一致 → OR なので一致）
    expect(matches('0 10 1 * 3', date)).toBe(true);
    // dom=15 (match), dow=1 (no match) → should match via OR
    // （日=15 は一致、曜日=1 は不一致 → OR なので一致）
    expect(matches('0 10 15 * 1', date)).toBe(true);
    // dom=1 (no match), dow=1 (no match) → no match
    // （どちらも不一致 → 不一致）
    expect(matches('0 10 1 * 1', date)).toBe(false);
  });

  it('uses AND logic when only one day field is constrained', () => {
    // Jan 15 2025 is a Wednesday (day 3)
    // （2025 年 1 月 15 日は水曜日＝3）
    const date = new Date(2025, 0, 15, 10, 0);
    // dom=1, dow=* → AND, dom doesn't match
    // （日=1、曜日=* → AND 判定で、日が一致しないので不一致）
    expect(matches('0 10 1 * *', date)).toBe(false);
    // dom=*, dow=1 → AND, dow doesn't match
    // （日=*、曜日=1 → AND 判定で、曜日が一致しないので不一致）
    expect(matches('0 10 * * 1', date)).toBe(false);
  });

  // 【補足】'*/2' のように '*' で始まるフィールドはワイルドカード扱い（domIsWild / dowIsWild）なので、
  // OR ではなく AND で判定される。2025-01-01 は日=1（*/2 に一致）だが水曜で曜日=1 に不一致 → false。
  it('uses AND logic for day fields that start with a wildcard step', () => {
    const date = new Date(2025, 0, 1, 0, 0); // Wednesday （この日は水曜日）
    expect(matches('0 0 */2 * 1', date)).toBe(false);
    expect(matches('0 0 15 * */3', date)).toBe(false);
  });

  it('matches an N/step minute pattern at every stepped minute', () => {
    // `5/15` fires at :05, :20, :35, :50 — not only :05.
    // （`5/15` は 5, 20, 35, 50 分に発火する。5 分だけではない。）
    expect(matches('5/15 * * * *', new Date(2025, 0, 15, 10, 5))).toBe(true);
    expect(matches('5/15 * * * *', new Date(2025, 0, 15, 10, 20))).toBe(true);
    expect(matches('5/15 * * * *', new Date(2025, 0, 15, 10, 50))).toBe(true);
    expect(matches('5/15 * * * *', new Date(2025, 0, 15, 10, 10))).toBe(false);
  });

  it('matches every-N-minutes pattern', () => {
    const date0 = new Date(2025, 0, 15, 10, 0);
    const date5 = new Date(2025, 0, 15, 10, 5);
    const date3 = new Date(2025, 0, 15, 10, 3);
    expect(matches('*/5 * * * *', date0)).toBe(true);
    expect(matches('*/5 * * * *', date5)).toBe(true);
    expect(matches('*/5 * * * *', date3)).toBe(false);
  });
});

// 【補足】nextFireTime(式, 基準時刻) は、基準時刻より「厳密に後」の最初の発火時刻（秒は 0）を返す。
// cronScheduler.ts が次回実行のタイマーを設定する際に使う。分・時・日の繰り上がりを確認する。
describe('nextFireTime', () => {
  it('finds next minute for * * * * *', () => {
    const now = new Date(2025, 0, 15, 10, 30, 15); // 10:30:15 （秒があっても次の分の 0 秒になる）
    const next = nextFireTime('* * * * *', now);
    expect(next.getHours()).toBe(10);
    expect(next.getMinutes()).toBe(31);
    expect(next.getSeconds()).toBe(0);
  });

  it('finds next match for specific minute', () => {
    const now = new Date(2025, 0, 15, 10, 30, 0);
    const next = nextFireTime('45 * * * *', now);
    expect(next.getHours()).toBe(10);
    expect(next.getMinutes()).toBe(45);
  });

  it('rolls to next hour when no match in current hour', () => {
    const now = new Date(2025, 0, 15, 10, 50, 0);
    const next = nextFireTime('15 * * * *', now);
    expect(next.getHours()).toBe(11);
    expect(next.getMinutes()).toBe(15);
  });

  it('finds next match for every-5-minutes', () => {
    const now = new Date(2025, 0, 15, 10, 31, 0);
    const next = nextFireTime('*/5 * * * *', now);
    expect(next.getMinutes()).toBe(35);
  });

  it('finds next match for specific hour', () => {
    const now = new Date(2025, 0, 15, 10, 30, 0);
    const next = nextFireTime('0 14 * * *', now);
    expect(next.getHours()).toBe(14);
    expect(next.getMinutes()).toBe(0);
    expect(next.getDate()).toBe(15);
  });

  it('rolls to next day for past time', () => {
    const now = new Date(2025, 0, 15, 15, 0, 0); // 3pm （午後 3 時）
    const next = nextFireTime('0 9 * * *', now); // 9am daily （毎日午前 9 時）
    expect(next.getDate()).toBe(16);
    expect(next.getHours()).toBe(9);
  });

  it('returns time strictly after the input', () => {
    // Even if `after` is exactly on a match minute, next should be the following match
    // （基準時刻 `after` がちょうど一致する分であっても、次回はその次の一致時刻でなければならない。
    // 【補足】同じ時刻を返すと、スケジューラが同じ分に二重発火してしまうため。）
    const now = new Date(2025, 0, 15, 10, 0, 0); // exactly 10:00:00 （ちょうど 10:00:00）
    const next = nextFireTime('*/5 * * * *', now);
    expect(next.getTime()).toBeGreaterThan(now.getTime());
  });

  // 【補足】matches と同じ AND/OR 規則が nextFireTime でも使われることを確認する。
  // '0 0 */2 * 1' は「奇数日かつ月曜」なので 2025-01-13（月曜・13 日）が最初の一致になる。
  it('uses AND logic for leading-wildcard day fields', () => {
    const after = new Date(2024, 11, 31, 23, 59);
    expect(nextFireTime('0 0 */2 * 1', after)).toEqual(
      new Date(2025, 0, 13, 0, 0),
    );
    expect(nextFireTime('0 0 15 * */3', after)).toEqual(
      new Date(2025, 0, 15, 0, 0),
    );
  });
});

describe('nextFireTime across DST transitions', () => {
  // America/New_York spring forward 2026-03-08 02:00, fall back 2026-11-01 02:00.
  // The repeated local hour 01:00–01:59 on fall-back day exists twice
  // (EDT = UTC-4 first, EST = UTC-5 second). Local Date setters resolve the
  // ambiguous wall-clock to the earlier occurrence, which used to re-project
  // a live instant into the past (see issue #11720).
  //
  // 日本語
  // America/New_York では 2026-03-08 02:00 に夏時間開始（spring forward）、2026-11-01 02:00 に
  // 夏時間終了（fall back）となる。夏時間終了日には現地時刻 01:00〜01:59 が 2 回存在する
  // （1 回目は EDT = UTC-4、2 回目は EST = UTC-5）。ローカル時刻用の Date の setter は、
  // この曖昧な壁時計時刻を早い方の時刻に解決するため、以前は「現在の時点」を過去に投影し直してしまっていた
  // （issue #11720 を参照）。
  // 【補足】テスト中はプロセスのタイムゾーン（環境変数 TZ）を New York に固定し、終了後に元へ戻す。
  // 期待値は toISOString()（UTC 表記の 'Z'）で比較するので、実行環境のタイムゾーンに依存しない。
  const originalTz = process.env.TZ;

  beforeAll(() => {
    process.env.TZ = 'America/New_York';
  });

  afterAll(() => {
    if (originalTz === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = originalTz;
    }
  });

  it('returns a strictly-later instant for an anchor inside the repeated hour', () => {
    // 06:30:15Z is the second 01:30 (EST). The old local-setter scan snapped
    // back to 05:31Z, 59 minutes before the input.
    // （06:30:15Z は 2 回目の 01:30（EST）。旧来のローカル setter による走査では 05:31Z に
    // 戻ってしまい、入力より 59 分も前の時刻を返していた。）
    const after = new Date('2026-11-01T06:30:15.000Z');
    const next = nextFireTime('* * * * *', after);
    expect(next.toISOString()).toBe('2026-11-01T06:31:00.000Z');
    expect(next.getTime()).toBeGreaterThan(after.getTime());
  });

  it('reaches the second occurrence of the repeated hour when scanning forward', () => {
    // 05:59Z is the first 01:59 (EDT). Local setMinutes(60) built local
    // 02:00 (EST only) and jumped straight to 07:00Z, skipping 06:00Z.
    // （05:59Z は 1 回目の 01:59（EDT）。ローカルの setMinutes(60) は現地 02:00（EST のみ存在）を
    // 作ってしまい、06:00Z を飛ばしていきなり 07:00Z に進んでいた。）
    const after = new Date('2026-11-01T05:59:00.000Z');
    const next = nextFireTime('* * * * *', after);
    expect(next.toISOString()).toBe('2026-11-01T06:00:00.000Z');
  });

  it('fires a fixed-hour job in both occurrences of the repeated hour', () => {
    // Anchored at the first 01:30 (05:30Z), the second 01:30 (06:30Z) must
    // still be reachable rather than skipped to the next day.
    // （1 回目の 01:30（05:30Z）を基準にした場合でも、2 回目の 01:30（06:30Z）に到達できなければならず、
    // 翌日まで飛ばしてはいけない。）
    const after = new Date('2026-11-01T05:30:00.000Z');
    const next = nextFireTime('30 1 * * *', after);
    expect(next.toISOString()).toBe('2026-11-01T06:30:00.000Z');
  });

  it('advances across the spring-forward gap', () => {
    // 06:59Z is 01:59 EST; 02:00–02:59 does not exist that morning, so the
    // next real minute is 03:00 EDT (07:00Z).
    // （06:59Z は 01:59 EST。その朝は 02:00〜02:59 が存在しないので、次に実在する分は 03:00 EDT（07:00Z）。）
    const after = new Date('2026-03-08T06:59:00.000Z');
    const next = nextFireTime('* * * * *', after);
    expect(next.toISOString()).toBe('2026-03-08T07:00:00.000Z');
    expect(next.getTime()).toBeGreaterThan(after.getTime());
  });

  it('returns a strictly-later instant when anchored exactly on a repeated-hour match', () => {
    // 06:00Z is exactly the second 01:00 (EST). The old scan re-materialised
    // 01:01 as EDT (05:01Z), one minute before the input.
    // （06:00Z はちょうど 2 回目の 01:00（EST）。旧来の走査は 01:01 を EDT（05:01Z）として作り直してしまい、
    // 入力より 1 分前の時刻を返していた。）
    const after = new Date('2026-11-01T06:00:00.000Z');
    const next = nextFireTime('* * * * *', after);
    expect(next.toISOString()).toBe('2026-11-01T06:01:00.000Z');
    expect(next.getTime()).toBeGreaterThan(after.getTime());
  });
});
