import { describe, expect, it } from 'vitest';
import { humanReadableCron } from './cronDisplay.js';
import { parseCron } from './cronParser.js';

// 【補足】このファイルの役割: cronDisplay.ts の humanReadableCron（cron 式を "Every 15 minutes" の
// ような人間向けの文字列に変換する）の単体テスト。変換結果は packages/core/src/services/cronScheduler.ts
// や services/cron-gate.ts でスケジュール済みタスクの一覧・通知メッセージに表示される。
// 方針は「表示が嘘になるくらいなら元の cron 式をそのまま返す（フォールバック）」で、
// 実際の発火間隔が N と一致しない */N（範囲外・割り切れない・月末をまたぐ日指定など）を
// parseCron の実際の展開結果と突き合わせて検証している。
describe('humanReadableCron', () => {
  // 【補足】*/N 形式（N ごと）の代表例が分かりやすい英語表記になることを確認する。
  it('formats common step expressions', () => {
    expect(humanReadableCron('*/15 * * * *')).toBe('Every 15 minutes');
    expect(humanReadableCron('0 */2 * * *')).toBe('Every 2 hours');
    expect(humanReadableCron('0 0 */1 * *')).toBe('Every day');
  });

  // 【補足】数字の後に余計な文字がある・ステップ 0 などの不正な式は、変換せず入力をそのまま返す。
  it('falls back for malformed step expressions', () => {
    expect(humanReadableCron('*/15x * * * *')).toBe('*/15x * * * *');
    expect(humanReadableCron('*/0 * * * *')).toBe('*/0 * * * *');
    expect(humanReadableCron('0 */2x * * *')).toBe('0 */2x * * *');
    expect(humanReadableCron('0 0 */3x * *')).toBe('0 0 */3x * *');
  });

  it('falls back for steps larger than the field range', () => {
    // parseCron accepts these, so they reach the display layer. Every step
    // past the field maximum is dropped, collapsing the schedule to a single
    // value — the friendly string would name an interval that never happens.
    //
    // 日本語
    // parseCron はこれらの式を受け付けるので、表示層まで届いてしまう。フィールドの最大値を超える
    // ステップは捨てられ、スケジュールは単一の値に縮退する。そのため「Every 90 minutes」のような
    // 分かりやすい文字列は、実際には起こらない間隔を名乗ることになる。
    // 【補足】例: */90 は分フィールド 0〜59 で 0 しか残らず、実際は「毎時 0 分」になる。
    // `[...set]` はスプレッド構文で Set を配列に変換している（toEqual で比較するため）。
    expect([...parseCron('*/90 * * * *').minute]).toEqual([0]); // hourly （実際は毎時）
    expect(humanReadableCron('*/90 * * * *')).toBe('*/90 * * * *');

    expect([...parseCron('0 */30 * * *').hour]).toEqual([0]); // once a day （実際は 1 日 1 回）
    expect(humanReadableCron('0 */30 * * *')).toBe('0 */30 * * *');

    expect([...parseCron('0 0 */40 * *').dayOfMonth]).toEqual([1]); // monthly （実際は毎月 1 日）
    expect(humanReadableCron('0 0 */40 * *')).toBe('0 0 */40 * *');
  });

  it('falls back for a step that spans the whole field', () => {
    // At `N === unit` the step clears the field in one stride, so only the
    // first value matches and the step never repeats within its own field.
    // `*/60` is the hourly `0 * * * *` and `*/24` the daily `0 0 * * *`,
    // spelled in a way that invites being read as something else.
    //
    // 日本語
    // N がフィールドの幅（unit）と等しいと、1 歩でフィールドを越えてしまうので最初の値だけが一致し、
    // 自分のフィールド内でステップが繰り返されることはない。`*/60` は毎時の `0 * * * *`、
    // `*/24` は毎日の `0 0 * * *` と同じ意味だが、別の意味に読まれやすい書き方なので変換しない。
    expect([...parseCron('*/60 * * * *').minute]).toEqual([0]);
    expect(humanReadableCron('*/60 * * * *')).toBe('*/60 * * * *');

    expect([...parseCron('0 */24 * * *').hour]).toEqual([0]);
    expect(humanReadableCron('0 */24 * * *')).toBe('0 */24 * * *');
  });

  it('falls back for in-range steps that do not divide the field evenly', () => {
    // `*/25` fits in 0-59 but wraps unevenly: :00, :25, :50, then :00 again is
    // a 10-minute gap, so "Every 25 minutes" would be wrong too.
    // （`*/25` は 0〜59 に収まるが割り切れないので、:00, :25, :50 の次に :00 が来るところは
    // 10 分間隔になる。したがって「Every 25 minutes」もやはり誤りになる。）
    expect([...parseCron('*/25 * * * *').minute]).toEqual([0, 25, 50]);
    expect(humanReadableCron('*/25 * * * *')).toBe('*/25 * * * *');

    // Same for hours: :00, 07, 14, 21, then 00 is a 3-hour gap.
    // （時でも同様: 0, 7, 14, 21 時の次に 0 時が来るところは 3 時間間隔になる。）
    expect([...parseCron('0 */7 * * *').hour]).toEqual([0, 7, 14, 21]);
    expect(humanReadableCron('0 */7 * * *')).toBe('0 */7 * * *');
  });

  it('falls back for every day-of-month step but 1', () => {
    // The day-of-month field restarts at day 1 of a month whose length varies,
    // so no step above 1 keeps its own interval across the rollover. Walking a
    // non-leap year gives the shortest gap the schedule actually produces; if
    // that is not N, "Every N days" is a false label.
    //
    // 日本語
    // 日（day-of-month）フィールドは、長さが変わる各月の 1 日に毎回リセットされるので、1 より大きい
    // ステップは月の切り替わりをまたぐと自分の間隔を保てない。平年 1 年分を順に辿ると、
    // そのスケジュールが実際に生む最短間隔が分かる。それが N でなければ「Every N days」は偽りの表示になる。
    // 【補足】shortestGap は、指定日リストを 12 か月分の通算日に展開し、隣り合う発火日の差の最小値を返す
    // テスト用ヘルパー。例: */2 は 1,3,...,31 日なので、31 日の翌日が翌月 1 日となり間隔 1 日が生じる。
    const MONTH_LENGTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    const shortestGap = (days: readonly number[]): number => {
      const fires: number[] = [];
      let elapsed = 0;
      for (const length of MONTH_LENGTHS) {
        for (const day of days) if (day <= length) fires.push(elapsed + day);
        elapsed += length;
      }
      return Math.min(...fires.slice(1).map((f, i) => f - fires[i]!));
    };

    for (const [expr, step, days, gap] of [
      ['0 0 */2 * *', 2, [1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31], 1], // prettier-ignore
      ['0 0 */3 * *', 3, [1, 4, 7, 10, 13, 16, 19, 22, 25, 28, 31], 1],
      ['0 0 */15 * *', 15, [1, 16, 31], 1],
      // Not a large-step problem: 16 has a *longer* shortest gap than 15, so
      // no threshold separates the truthful labels from the false ones.
      // （大きなステップだけの問題ではない: 16 は 15 より最短間隔が「長い」ので、
      // 正しい表示と誤った表示を分ける閾値は存在しない。だから日については */1 以外すべてフォールバックする。）
      ['0 0 */16 * *', 16, [1, 17], 12],
      ['0 0 */31 * *', 31, [1], 28], // day 1 only — monthly, not every 31 days （1 日のみ＝毎月であり 31 日ごとではない）
    ] as const) {
      expect([...parseCron(expr).dayOfMonth]).toEqual(days);
      expect(shortestGap(days)).toBe(gap);
      expect(gap).not.toBe(step);
      expect(humanReadableCron(expr)).toBe(expr);
    }
  });

  it('keeps the friendly string when the step really is the interval', () => {
    // Divisors of 60 / 24 wrap exactly, so the label is truthful. On days only
    // `*/1` qualifies, since 1 is the sole step that divides every month.
    // （60 や 24 の約数ならぴったり一周するので表示は正しい。日については、すべての月の日数を
    // 割り切れるステップは 1 だけなので `*/1` のみが該当する。）
    // 【補足】`as const` は配列をタプル（各要素の型が固定された読み取り専用配列）として推論させる
    // TypeScript の構文。分割代入 [expr, label] の型を正確にするために使っている。
    for (const [expr, label] of [
      ['*/1 * * * *', 'Every minute'],
      ['*/20 * * * *', 'Every 20 minutes'],
      ['*/30 * * * *', 'Every 30 minutes'],
      ['0 */1 * * *', 'Every hour'],
      ['0 */6 * * *', 'Every 6 hours'],
      ['0 */12 * * *', 'Every 12 hours'],
      ['0 0 */1 * *', 'Every day'],
    ] as const) {
      expect(humanReadableCron(expr)).toBe(label);
    }
  });
});
