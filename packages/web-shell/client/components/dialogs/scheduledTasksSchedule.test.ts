/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スケジュール済みタスク（定期実行プロンプト）のスケジュール関連ユーティリティ
// scheduledTasksSchedule.ts の純粋関数テスト（DOM 不要）。対象は次のとおり:
//   - parseHhmm: "HH:MM" 文字列の解析
//   - buildCron / parseCronToBuilder: UI のピッカー状態（頻度・時刻・曜日・分間隔）と cron 式の相互変換
//   - describeCron: cron 式の人間向け説明ラベル化
//   - formatCountdown: 次回実行までの残り時間表示
//   - describeLastRun: 最終実行時刻ラベル
// 主な利用元は ScheduledTasksDialog.tsx。cron 式は「分 時 日 月 曜日」の 5 フィールド形式。
import { describe, it, expect } from 'vitest';
import {
  buildCron,
  describeCron,
  describeLastRun,
  formatCountdown,
  parseCronToBuilder,
  parseHhmm,
  type BuilderState,
  type TranslateFn,
} from './scheduledTasksSchedule';

// Fake t: echoes the key with its interpolation vars so assertions can check
// both which message was chosen and the values passed in. weekdayNames returns
// a real comma-joined list so describeCron's weekly branch can index it.
// 偽の翻訳関数 t: キーと埋め込み変数をそのまま文字列にして返すので、どのメッセージが選ばれたかと
// 渡された値の両方を検証できる。weekdayNames だけは describeCron の weekly 分岐が添字で
// 参照できるよう、本物のカンマ区切りの曜日リストを返す。
const t: TranslateFn = (key, vars) => {
  if (key === 'scheduledTasks.weekdayNames')
    return 'Sun,Mon,Tue,Wed,Thu,Fri,Sat';
  if (!vars) return key;
  const parts = Object.entries(vars)
    .map(([k, v]) => `${k}=${v}`)
    .join(',');
  return `${key}(${parts})`;
};

// 【補足】既定のピッカー状態に、テストごとの差分（over）を上書きして BuilderState を作るヘルパー。
// Partial<T> は T の全プロパティを省略可能にする TypeScript のユーティリティ型。
const builder = (over: Partial<BuilderState>): BuilderState => ({
  frequency: 'daily',
  time: '09:00',
  weekday: 1,
  minuteInterval: 30,
  customCron: '0 9 * * *',
  ...over,
});

describe('parseHhmm', () => {
  // 【補足】正しい時刻文字列（時は 1 桁も許容）を {hh, mm} に解析できることを検証。
  it('parses valid HH:MM', () => {
    expect(parseHhmm('09:30')).toEqual({ hh: 9, mm: 30 });
    expect(parseHhmm('23:59')).toEqual({ hh: 23, mm: 59 });
    expect(parseHhmm('0:05')).toEqual({ hh: 0, mm: 5 });
  });
  // 【補足】範囲外（24 時、60 分）や形式不正（分が 1 桁、文字列、空）は null を返すことを検証。
  it('rejects out-of-range and malformed values', () => {
    expect(parseHhmm('24:00')).toBeNull();
    expect(parseHhmm('12:60')).toBeNull();
    expect(parseHhmm('9:5')).toBeNull(); // minutes must be two digits （分は 2 桁でなければならない）
    expect(parseHhmm('abc')).toBeNull();
    expect(parseHhmm('')).toBeNull();
  });
});

describe('buildCron', () => {
  // 【補足】頻度（daily/weekdays/weekly/hourly/minutes/custom）ごとに期待どおりの cron 式が生成されることを検証。
  it('builds each frequency shape', () => {
    expect(buildCron(builder({ frequency: 'daily', time: '09:30' }))).toBe(
      '30 9 * * *',
    );
    expect(buildCron(builder({ frequency: 'weekdays', time: '12:30' }))).toBe(
      '30 12 * * 1-5',
    );
    expect(
      buildCron(builder({ frequency: 'weekly', time: '10:00', weekday: 1 })),
    ).toBe('0 10 * * 1');
    expect(buildCron(builder({ frequency: 'hourly', time: '00:07' }))).toBe(
      '7 * * * *',
    );
    expect(
      buildCron(builder({ frequency: 'minutes', minuteInterval: 15 })),
    ).toBe('*/15 * * * *');
    expect(
      buildCron(builder({ frequency: 'custom', customCron: '0 9 * * 1-5' })),
    ).toBe('0 9 * * 1-5');
  });
  // 【補足】空の custom、範囲外や 60 を割り切れない分間隔、不正な時刻では null（保存不可）になることを検証。
  it('returns null for invalid inputs', () => {
    expect(
      buildCron(builder({ frequency: 'custom', customCron: '   ' })),
    ).toBeNull();
    expect(
      buildCron(builder({ frequency: 'minutes', minuteInterval: 0 })),
    ).toBeNull();
    expect(
      buildCron(builder({ frequency: 'minutes', minuteInterval: 60 })),
    ).toBeNull();
    // Non-divisors of 60 are rejected — */45 would not mean "every 45 minutes".
    // 60 の約数でない値は拒否する — */45 は「45 分ごと」の意味にならない
    // （【補足】cron の */45 は毎時 0 分と 45 分に発火するため、間隔が 45 分と 15 分の繰り返しになる）。
    expect(
      buildCron(builder({ frequency: 'minutes', minuteInterval: 45 })),
    ).toBeNull();
    expect(
      buildCron(builder({ frequency: 'daily', time: '25:00' })),
    ).toBeNull();
  });
});

describe('describeCron', () => {
  // 【補足】ビルダーが生成しうる形の cron 式に対して、対応する説明ラベルのキーと変数が選ばれることを検証。
  it('labels the builder-emitted shapes', () => {
    expect(describeCron('0 9 * * *', t)).toBe(
      'scheduledTasks.human.daily(time=09:00)',
    );
    expect(describeCron('30 12 * * 1-5', t)).toBe(
      'scheduledTasks.human.weekdays(time=12:30)',
    );
    expect(describeCron('0 9 * * 1', t)).toBe(
      'scheduledTasks.human.weekly(day=Mon,time=09:00)',
    );
    expect(describeCron('0 9 * * 0', t)).toBe(
      'scheduledTasks.human.weekly(day=Sun,time=09:00)',
    );
    // Cron allows 7 as an alternate notation for Sunday.
    // cron では日曜日の別表記として 7 も使える。
    expect(describeCron('0 9 * * 7', t)).toBe(
      'scheduledTasks.human.weekly(day=Sun,time=09:00)',
    );
    expect(describeCron('15 * * * *', t)).toBe(
      'scheduledTasks.human.hourly(min=15)',
    );
    expect(describeCron('*/30 * * * *', t)).toBe(
      'scheduledTasks.human.everyMinutes(n=30)',
    );
  });
  // 【補足】ビルダーで表現できない形の式は、説明文に変換せず元の cron 式をそのまま表示することを検証。
  it('falls back to the raw expression for anything else', () => {
    expect(describeCron('0 0 1 1 *', t)).toBe('0 0 1 1 *'); // day-of-month pinned （日付フィールドが固定されている）
    expect(describeCron('0 9 * * 1-3', t)).toBe('0 9 * * 1-3'); // weekday range （曜日の範囲指定）
    expect(describeCron('not a cron', t)).toBe('not a cron'); // not 5 fields （5 フィールドではない）
    // Non-divisor */N: fires irregularly, so it is not labeled "every N min".
    // 60 の約数でない */N は不規則に発火するため、「N 分ごと」とはラベル付けしない。
    expect(describeCron('*/45 * * * *', t)).toBe('*/45 * * * *');
    expect(describeCron('*/7 * * * *', t)).toBe('*/7 * * * *');
  });
});

describe('parseCronToBuilder', () => {
  // The load-bearing property: for every shape the pickers can represent,
  // reversing then rebuilding must yield the exact same cron — otherwise
  // opening the edit form would silently rewrite the schedule.
  // 最も重要な性質: ピッカーで表現できるすべての形について、cron 式を逆変換して
  // 再構築すると完全に同じ cron 式に戻らなければならない — さもないと、編集フォームを
  // 開いただけでスケジュールが黙って書き換えられてしまう。
  // 【補足】いわゆるラウンドトリップ（往復変換）テスト。
  it('round-trips every builder-representable shape', () => {
    for (const cron of [
      '*/15 * * * *',
      '*/1 * * * *',
      '30 * * * *', // hourly at :30 — minute rides in `time` （毎時 30 分 — 分は `time` に格納される）
      '0 * * * *', // hourly at :00 （毎時 0 分に実行）
      '0 9 * * *', // daily （毎日実行）
      '30 8 * * 1-5', // weekdays （平日に実行）
      '0 9 * * 3', // weekly (Wed) （毎週水曜に実行）
      '0 9 * * 0', // weekly (Sun, canonical 0) （毎週日曜。正規形は 0）
    ]) {
      expect(buildCron(parseCronToBuilder(cron))).toBe(cron);
    }
  });

  // 【補足】認識できる cron 式が、正しい頻度・時刻・曜日・分間隔のピッカー状態に変換されることを検証。
  // toMatchObject は指定したプロパティだけを部分一致で比較する。
  it('maps recognized shapes onto the right pickers', () => {
    expect(parseCronToBuilder('*/15 * * * *')).toMatchObject({
      frequency: 'minutes',
      minuteInterval: 15,
    });
    expect(parseCronToBuilder('30 * * * *')).toMatchObject({
      frequency: 'hourly',
      time: '00:30',
    });
    expect(parseCronToBuilder('0 9 * * *')).toMatchObject({
      frequency: 'daily',
      time: '09:00',
    });
    expect(parseCronToBuilder('30 8 * * 1-5')).toMatchObject({
      frequency: 'weekdays',
      time: '08:30',
    });
    expect(parseCronToBuilder('0 9 * * 3')).toMatchObject({
      frequency: 'weekly',
      time: '09:00',
      weekday: 3,
    });
  });

  // 【補足】日曜日の別表記 7 を 0 に正規化し、再構築時は正規形の 0 で出力することを検証。
  it('normalizes Sunday-as-7 to weekday 0', () => {
    const b = parseCronToBuilder('0 9 * * 7');
    expect(b).toMatchObject({ frequency: 'weekly', weekday: 0 });
    // Rebuilds to the canonical Sunday form.
    // 日曜日の正規形で再構築される。
    expect(buildCron(b)).toBe('0 9 * * 0');
  });

  // 【補足】ピッカーで表現できない式は custom 扱いになり、元の式が customCron にそのまま保持されることを検証。
  it('falls back to custom for anything the pickers cannot represent', () => {
    for (const cron of [
      '*/45 * * * *', // non-divisor of 60 （60 の約数でない）
      '*/7 * * * *', // non-divisor of 60 （60 の約数でない）
      '0 9 * * 1,3,5', // day-of-week list （曜日のリスト指定）
      '0 9 1 * *', // day-of-month （日付を指定している）
      '0 9,17 * * *', // hour list （時のリスト指定）
      '99 9 * * *', // minute out of range （分が範囲外）
      '0 33 * * *', // hour out of range （時が範囲外）
      'not a cron',
    ]) {
      const b = parseCronToBuilder(cron);
      expect(b.frequency).toBe('custom');
      expect(b.customCron).toBe(cron);
    }
  });

  // 【補足】前後の空白はトリムして解釈し、空白のみの入力は custom に倒すことを検証。
  it('handles surrounding whitespace and blank input', () => {
    expect(parseCronToBuilder('  0 9 * * *  ')).toMatchObject({
      frequency: 'daily',
      time: '09:00',
    });
    // Blank falls back to custom with a safe default expression.
    // 空入力は安全な既定式を持つ custom にフォールバックする。
    expect(parseCronToBuilder('   ')).toMatchObject({ frequency: 'custom' });
  });
});

describe('formatCountdown', () => {
  // Real-ish t: maps the unit/dueNow keys to short words so assertions read
  // like the rendered pill.
  // 本物に近い t: 単位と dueNow のキーを短い語に対応付け、アサーションが
  // 実際に描画されるピル（小さなラベル）表示と同じ見た目で読めるようにする。
  const tc: TranslateFn = (key) =>
    ({
      'scheduledTasks.dueNow': 'due',
      'scheduledTasks.dur.d': 'd',
      'scheduledTasks.dur.h': 'h',
      'scheduledTasks.dur.m': 'm',
      'scheduledTasks.dur.s': 's',
    })[key] ?? key;

  // 【補足】ミリ秒単位の時間定数（秒・分・時・日）。
  const S = 1000;
  const M = 60 * S;
  const H = 60 * M;
  const D = 24 * H;

  // 【補足】残り時間が 0 以下なら「due（実行予定時刻到来）」と表示することを検証。
  it('reads "due" at or past zero', () => {
    expect(formatCountdown(0, tc)).toBe('due');
    expect(formatCountdown(-5000, tc)).toBe('due');
  });

  // 【補足】上位 2 単位だけ表示する（例: 2 日 5 時間）ことを検証。
  it('shows the two most-significant units', () => {
    expect(formatCountdown(45 * S, tc)).toBe('45s');
    expect(formatCountdown(5 * M + 20 * S, tc)).toBe('5m 20s');
    expect(formatCountdown(3 * H + 12 * M, tc)).toBe('3h 12m');
    expect(formatCountdown(2 * D + 5 * H, tc)).toBe('2d 5h');
    expect(formatCountdown(1 * M + 30 * S, tc)).toBe('1m 30s');
  });

  // 【補足】2 番目の単位が 0 なら省略する（"3h 0m" ではなく "3h"）ことを検証。
  it('drops a zero secondary unit', () => {
    expect(formatCountdown(3 * H, tc)).toBe('3h');
    expect(formatCountdown(2 * D, tc)).toBe('2d');
    expect(formatCountdown(5 * M, tc)).toBe('5m');
  });

  // 【補足】1 秒未満の端数は切り捨てて秒に含めることを検証。
  it('floors sub-second remainders into the seconds bucket', () => {
    expect(formatCountdown(999, tc)).toBe('0s');
    expect(formatCountdown(1500, tc)).toBe('1s');
  });
});

describe('describeLastRun', () => {
  const created = 1_700_000_000_000; // arbitrary fixed ms （任意の固定ミリ秒値）
  // 【補足】作成時刻を分単位に切り捨てた値。新規タスクは lastFiredAt にこの値が刻まれる（作成した分には発火させないため）。
  const createdMinute = created - (created % 60_000);

  // 【補足】lastFiredAt が null または作成した分のスタンプなら「未実行」と表示することを検証。
  it('reads as "never" for a fresh (creation-minute) or null stamp', () => {
    expect(describeLastRun({ createdAt: created, lastFiredAt: null }, t)).toBe(
      'scheduledTasks.never',
    );
    expect(
      describeLastRun({ createdAt: created, lastFiredAt: createdMinute }, t),
    ).toBe('scheduledTasks.never');
  });
  // 【補足】lastFiredAt が作成した分より後になれば実際の実行として「最終実行」ラベルになることを検証。
  it('reads as a real run once lastFiredAt advances past the creation minute', () => {
    const label = describeLastRun(
      { createdAt: created, lastFiredAt: createdMinute + 60_000 },
      t,
    );
    expect(label.startsWith('scheduledTasks.lastFired(')).toBe(true);
  });
  // 【補足】gate（実行前に条件を判定するスクリプト）付きタスクでは、プロンプトが実行されたとは限らないため
  // 「最終チェック」ラベルになることを検証。
  it('reads a gated task’s slot as checked, not run: a quiet gate ran no prompt', () => {
    const label = describeLastRun(
      {
        createdAt: created,
        lastFiredAt: createdMinute + 60_000,
        gate: './probe.sh',
      },
      t,
    );
    expect(label.startsWith('scheduledTasks.lastChecked(')).toBe(true);
  });
});
