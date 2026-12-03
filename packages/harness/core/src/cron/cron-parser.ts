/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Minimal cron expression parsing and next-run calculation.
 *
 * Supports the standard 5-field cron subset:
 *   minute hour day-of-month month day-of-week
 *
 * Field syntax: wildcard, N, step (star-slash-N), range (N-M), list (N,M,...).
 * No L, W, ?, or name aliases. All times are interpreted in the process's
 * local timezone — "0 9 * * *" means 9am wherever the CLI is running.
 *
 *
 * 日本語
 * 最小限の cron 式パーサーと、次回実行時刻の計算。
 *
 * 標準的な 5 フィールドの cron のサブセットに対応する:
 *   分 時 日 月 曜日（minute hour day-of-month month day-of-week）
 *
 * フィールドの書式: ワイルドカード（*）、N、ステップ（*／N）、範囲（N-M）、リスト（N,M,...）。
 * L, W, ?, 名前による別名（MON, JAN など）は非対応。時刻はすべてプロセスのローカル
 * タイムゾーンで解釈される — "0 9 * * *" は CLI が動いている場所の午前 9 時を意味する。
 *
 * 【補足】このファイルの役割: 外部ライブラリに頼らない cron 式の処理。
 *   - parseCronExpression: 文字列 → 各フィールドの値の配列（CronFields）。不正なら null。
 *     cron-tasks.ts のタスク作成・次回実行時刻計算から使われる。
 *   - computeNextCronRun: CronFields と基準時刻 → 次に一致する時刻。cron-tasks.ts から使われる。
 *   - cronToHuman: cron 式 → 英語の説明文（例: "Every 5 minutes"）。cron-scheduler.ts や
 *     CronList ツールの表示に使われる。
 *
 * 【todo の訳】croner ライブラリへの移行を検討する（タイムゾーン対応、DST の扱い、秒、
 * L（月末日）式などが使えるようになる）。
 * @todo Consider migrating to croner library for enhanced capabilities:
 * timezone support, DST handling, seconds, L (last day) expressions.
 */

/**
 * Expanded cron expression: each field contains a sorted array of valid values.
 * All arrays are non-empty (invalid expressions return null instead of this type).
 *
 * 日本語
 * 展開済みの cron 式: 各フィールドには有効な値をソートした配列が入る。
 * 配列はすべて空でない（不正な式はこの型ではなく null を返す）。
 * 【補足】例: "*／15 9-10 * * 1-5" → minute=[0,15,30,45], hour=[9,10], dayOfMonth=[1..31],
 * month=[1..12], dayOfWeek=[1,2,3,4,5]。`type X = {...}` は Java のフィールドだけのクラス
 * （record）に近い構造の型定義。
 */
export type CronFields = {
  minute: number[];
  hour: number[];
  dayOfMonth: number[];
  month: number[];
  dayOfWeek: number[];
};

type FieldRange = { min: number; max: number };

// 【補足】5 フィールドそれぞれの許容範囲。配列の順番は cron 式のフィールド順に対応する。
const FIELD_RANGES: FieldRange[] = [
  { min: 0, max: 59 }, // minute （分のフィールド）
  { min: 0, max: 23 }, // hour （時のフィールド）
  { min: 1, max: 31 }, // dayOfMonth （日のフィールド）
  { min: 1, max: 12 }, // month （月のフィールド）
  { min: 0, max: 6 }, // dayOfWeek (0=Sunday; 7 accepted as Sunday alias) （曜日。0=日曜、7 も日曜の別名として受け付ける）
];

/**
 * Parse a single cron field into a sorted array of matching values.
 * Supports: wildcard, N, star-slash-N (step), N-M (range), and comma-lists.
 *
 * @param field - The cron field string to parse (e.g. "5", "1-10,20", step syntax)
 * @param range - Field range constraints with min/max boundaries
 * @returns Sorted array of matched values, or null if field is invalid/out-of-range
 *
 * 日本語
 * cron の 1 フィールドを解析し、一致する値をソートした配列にする。
 * 対応: ワイルドカード、N、*／N（ステップ）、N-M（範囲）、カンマ区切りリスト。
 * 【補足】@param field は解析するフィールド文字列（例: "5", "1-10,20", ステップ記法）、
 * @param range は min/max の範囲制約、@returns は一致値のソート済み配列。不正・範囲外なら null。
 * 重複は Set で除去してから配列に変換している（例: "1,1-3" → [1,2,3]）。
 */
function expandField(field: string, range: FieldRange): number[] | null {
  const { min, max } = range;
  const out = new Set<number>();

  for (const part of field.split(',')) {
    // wildcard or star-slash-N
    // ワイルドカード、または *／N
    // 【補足】正規表現 /^\*(?:\/(\d+))?$/ は "*" または "*／数字" に一致し、数字部分を
    // stepMatch[1] に取り出す（無ければ undefined → ステップ 1）。
    const stepMatch = part.match(/^\*(?:\/(\d+))?$/);
    if (stepMatch) {
      const step = stepMatch[1] ? parseInt(stepMatch[1], 10) : 1;
      if (step < 1) return null;
      for (let i = min; i <= max; i += step) out.add(i);
      continue;
    }

    // N-M or N-M/S
    // N-M または N-M/S（範囲。末尾にステップ付きも可）
    const rangeMatch = part.match(/^(\d+)-(\d+)(?:\/(\d+))?$/);
    if (rangeMatch) {
      const lo = parseInt(rangeMatch[1], 10);
      const hi = parseInt(rangeMatch[2], 10);
      const step = rangeMatch[3] ? parseInt(rangeMatch[3], 10) : 1;
      // dayOfWeek: accept 7 as Sunday alias in ranges (e.g. 5-7 = Fri,Sat,Sun → [5,6,0])
      // 曜日: 範囲内では 7 を日曜の別名として受け付ける（例: 5-7 = 金,土,日 → [5,6,0]）
      // 【補足】範囲 {0..6} かどうかで曜日フィールドを判定している。
      const isDow = min === 0 && max === 6;
      const effMax = isDow ? 7 : max;
      if (lo > hi || step < 1 || lo < min || hi > effMax) return null;
      for (let i = lo; i <= hi; i += step) {
        out.add(isDow && i === 7 ? 0 : i);
      }
      continue;
    }

    // plain N
    // 単一の数値 N
    const singleMatch = part.match(/^\d+$/);
    if (singleMatch) {
      let n = parseInt(part, 10);
      // dayOfWeek: accept 7 as Sunday alias → 0
      // 曜日: 7 を日曜の別名として受け付け 0 にする
      if (min === 0 && max === 6 && n === 7) n = 0;
      if (n < min || n > max) return null;
      out.add(n);
      continue;
    }

    // 【補足】どの書式にも一致しない部分（例: "MON", "?", "L"）があれば式全体を不正とする。
    return null;
  }

  if (out.size === 0) return null;
  return Array.from(out).sort((a, b) => a - b);
}

/**
 * Parse a 5-field cron expression into expanded number arrays.
 * Returns null if invalid or unsupported syntax.
 *
 * 日本語
 * 5 フィールドの cron 式を、展開済みの数値配列に解析する。
 * 不正またはサポート外の書式なら null を返す。
 * 【補足】空白（連続も可）で分割し、ちょうど 5 個でなければ不正。各フィールドを expandField で
 * 展開し、1 つでも失敗すれば null。
 */
export function parseCronExpression(expr: string): CronFields | null {
  const CRON_FIELD_COUNT = 5;
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== CRON_FIELD_COUNT) return null;

  const expanded: number[][] = [];
  for (let i = 0; i < CRON_FIELD_COUNT; i++) {
    const result = expandField(parts[i], FIELD_RANGES[i]);
    if (!result) return null;
    expanded.push(result);
  }

  return {
    minute: expanded[0],
    hour: expanded[1],
    dayOfMonth: expanded[2],
    month: expanded[3],
    dayOfWeek: expanded[4],
  };
}

/**
 * Compute the next Date strictly after `from` that matches the cron fields,
 * using the process's local timezone. Walks forward minute-by-minute. Bounded
 * at 366 days; returns null if no match (impossible for valid cron, but
 * satisfies the type).
 *
 * Standard cron semantics: when both dayOfMonth and dayOfWeek are constrained
 * (neither is the full range), a date matches if EITHER matches.
 *
 * DST: fixed-hour crons targeting a spring-forward gap (e.g. `30 2 * * *`
 * in a US timezone) skip the transition day — the gap hour never appears
 * in local time, so the hour-set check fails and the loop moves on.
 * Wildcard-hour crons (`30 * * * *`) fire at the first valid minute after
 * the gap. Fall-back repeats fire once (the step-forward logic jumps past
 * the second occurrence). This matches vixie-cron behavior.
 *
 * 日本語
 * プロセスのローカルタイムゾーンで、`from` より厳密に後の、cron フィールドに一致する
 * 最初の Date を求める。1 分ずつ前に進めて探す。上限は 366 日で、一致が無ければ null を返す
 * （有効な cron では起こりえないが、型を満たすため）。
 *
 * 標準的な cron の意味論: 日（dayOfMonth）と曜日（dayOfWeek）の両方が制約されている
 * （どちらも全範囲ではない）場合、どちらか一方が一致すればその日は一致とみなす。
 *
 * DST（夏時間）: 夏時間開始で時刻が飛ぶ区間を狙った固定時刻の cron（例: 米国タイムゾーンでの
 * `30 2 * * *`）は、切り替え当日はスキップされる — その時間帯はローカル時刻に現れないので
 * 「時」の一致チェックが失敗し、ループは先へ進む。時がワイルドカードの cron（`30 * * * *`）は、
 * 飛んだ区間の後の最初の有効な分に発火する。夏時間終了で時刻が繰り返される場合は 1 回だけ
 * 発火する（前進ロジックが 2 回目の出現を飛ばすため）。これは vixie-cron の挙動と同じ。
 *
 * 【補足】効率化のため、月・日・時が一致しないときは 1 分ずつではなく「翌月の 1 日 0:00」
 * 「翌日 0:00」「次の時の 0 分」へまとめて飛ばす。Date は可変オブジェクトで、setXxx() は
 * 範囲外の値を自動で繰り上げる（例: setMonth(12) は翌年 1 月になる）。
 */
export function computeNextCronRun(
  fields: CronFields,
  from: Date,
): Date | null {
  const minuteSet = new Set(fields.minute);
  const hourSet = new Set(fields.hour);
  const domSet = new Set(fields.dayOfMonth);
  const monthSet = new Set(fields.month);
  const dowSet = new Set(fields.dayOfWeek);

  // Is the field wildcarded (full range)?
  // フィールドがワイルドカード（全範囲）かどうか
  const domWild = fields.dayOfMonth.length === 31;
  const dowWild = fields.dayOfWeek.length === 7;

  // Round up to the next whole minute (strictly after `from`)
  // 次のちょうどの分に切り上げる（`from` より厳密に後）
  const t = new Date(from.getTime());
  t.setSeconds(0, 0);
  t.setMinutes(t.getMinutes() + 1);

  // Upper bound: scan up to ~1 year of minutes (366 days × 24h × 60m).
  // If no cron match is found within this window, the expression is
  // effectively unreachable (e.g. Feb 30) and we return null.
  // 上限: 約 1 年分の分数（366 日 × 24 時間 × 60 分）まで走査する。
  // この範囲で一致が見つからなければ、その式は事実上到達不能（例: 2 月 30 日）とみなして null を返す。
  const MAX_LOOKAHEAD_DAYS = 366;
  const maxIter = MAX_LOOKAHEAD_DAYS * 24 * 60;
  for (let i = 0; i < maxIter; i++) {
    const month = t.getMonth() + 1;
    if (!monthSet.has(month)) {
      // Jump to start of next month
      // 翌月の初めに飛ぶ
      t.setMonth(t.getMonth() + 1, 1);
      t.setHours(0, 0, 0, 0);
      continue;
    }

    const dom = t.getDate();
    const dow = t.getDay();
    // When both dom/dow are constrained, either match is sufficient (OR semantics)
    // 日と曜日の両方が制約されている場合は、どちらかの一致で十分（OR の意味論）
    const dayMatches =
      domWild && dowWild
        ? true
        : domWild
          ? dowSet.has(dow)
          : dowWild
            ? domSet.has(dom)
            : domSet.has(dom) || dowSet.has(dow);

    if (!dayMatches) {
      // Jump to start of next day
      // 翌日の初めに飛ぶ
      t.setDate(t.getDate() + 1);
      t.setHours(0, 0, 0, 0);
      continue;
    }

    if (!hourSet.has(t.getHours())) {
      t.setHours(t.getHours() + 1, 0, 0, 0);
      continue;
    }

    if (!minuteSet.has(t.getMinutes())) {
      t.setMinutes(t.getMinutes() + 1);
      continue;
    }

    return t;
  }

  return null;
}

// --- cronToHuman ------------------------------------------------------------
// Well-known shapes get a hand-written phrase because it reads better than
// anything generated. Everything else goes through describeGeneric, which
// composes a phrase field by field, so a valid expression is never shown
// without a reading.
// 日本語
// よく使われる形には手書きの表現を用意している。生成したどの文よりも読みやすいため。
// それ以外はすべて describeGeneric を通り、フィールドごとに文を組み立てるので、
// 有効な式が説明無しで表示されることはない。
// 【補足】ここから下は cron 式を人間向けの英語の説明文にする処理（表示専用。スケジュール
// 計算には影響しない）。

const DAY_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

function formatLocalTime(minute: number, hour: number): string {
  // January 1 — no DST gap anywhere. Using `new Date()` (today) would roll
  // 2am→3am on the one spring-forward day per year.
  // 1 月 1 日 — どこでも DST による時刻の飛びが無い日。`new Date()`（今日）を使うと、
  // 年に 1 度の夏時間開始日には 2 時が 3 時に繰り上がってしまう。
  // 【補足】日付部分はダミーで、時刻の表示書式（例: "9:00 AM"）を得るためだけに Date を作っている。
  const d = new Date(2000, 0, 1, hour, minute);
  return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

/** "1st", "2nd", "23rd" — used for days of the month. （"1st" のような序数表記を作る。月の日付に使う） */
// 【補足】11〜13 は例外的に "th"（11th, 12th, 13th）になるため先に判定している。
function ordinal(n: number): string {
  const rem100 = n % 100;
  if (rem100 >= 11 && rem100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

/** Join with commas and a trailing "and". （カンマで連結し、最後だけ "and" でつなぐ。例: ["a","b","c"] → "a, b and c"） */
function joinList(items: string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/**
 * Describe one cron field's value set, e.g. `*\/15` or `1-5` or `2,4`.
 *
 * `name` renders a single numeric value (day names, month names, plain digits);
 * `unit` is the noun used when a step or range needs one.
 *
 * 日本語
 * cron の 1 フィールドの値集合を説明する。例: `*／15`、`1-5`、`2,4`。
 *
 * `name` は単一の数値を表示用に変換する関数（曜日名、月名、そのままの数字）。
 * `unit` はステップや範囲の表現に必要な名詞（"minute", "hour" など）。
 * 【補足】関数を引数で渡す（Java の Function<Integer,String> を渡すのと同じ）ことで、
 * 時・曜日・月で同じロジックを使い回している。
 */
function describeField(
  field: string,
  name: (n: number) => string,
  unit: string,
): string {
  // Lists recurse so `1,3,5-7` reads as its parts joined.
  // リストは再帰で処理し、`1,3,5-7` を各部分を連結した文として読む。
  if (field.includes(',')) {
    return joinList(field.split(',').map(p => describeField(p, name, unit)));
  }

  const step = field.match(/^(.+)\/(\d+)$/);
  if (step) {
    const base = step[1];
    const n = parseInt(step[2], 10);
    const everyN = n === 1 ? `every ${unit}` : `every ${ordinal(n)} ${unit}`;
    if (base === '*') return everyN;
    return `${everyN} from ${describeField(base, name, unit)}`;
  }

  const range = field.match(/^(\d+)-(\d+)$/);
  if (range) {
    return `${name(parseInt(range[1], 10))} through ${name(
      parseInt(range[2], 10),
    )}`;
  }

  if (field === '*') return `every ${unit}`;

  const single = field.match(/^\d+$/);
  if (single) return name(parseInt(field, 10));

  // Unrecognised token: show it as-is rather than dropping information.
  // 認識できないトークン: 情報を落とすより、そのまま表示する。
  return field;
}

const dayOfWeekName = (n: number) => DAY_NAMES[n % 7] ?? String(n);
const monthName = (n: number) => MONTH_NAMES[n - 1] ?? String(n);
const plainNumber = (n: number) => String(n);
/** Hours read as clock times so `0` does not surface as a bare digit. （時は時刻表記で読む。`0` が裸の数字として表に出ないようにするため） */
const hourName = (n: number) => formatLocalTime(0, n);

/**
 * Compose a reading for any 5-field expression the hand-written cases above did
 * not claim. Built from a time clause and a date clause so no valid expression
 * is left without a description.
 *
 * 日本語
 * 上の手書きのケースが拾わなかった任意の 5 フィールド式の説明を組み立てる。
 * 時刻の句と日付の句から作るので、有効な式が説明無しになることはない。
 * 【補足】例: "30 9 1 * *" → "At 9:30 AM on the 1st"。
 */
function describeGeneric(
  minute: string,
  hour: string,
  dayOfMonth: string,
  month: string,
  dayOfWeek: string,
): string {
  const minuteIsSingle = /^\d+$/.test(minute);
  const hourIsSingle = /^\d+$/.test(hour);

  let time: string;
  // Tracks whether the time clause already conveys "repeatedly through the
  // day", in which case appending "every day" would be redundant.
  // 時刻の句がすでに「1 日の中で繰り返し」を表しているかを記録する。表しているなら
  // "every day" を付け足すのは冗長になる。
  let timeSpansDay = false;
  if (minuteIsSingle && hourIsSingle) {
    time = `At ${formatLocalTime(parseInt(minute, 10), parseInt(hour, 10))}`;
  } else if (minute === '*' && hour === '*') {
    time = 'Every minute';
    timeSpansDay = true;
  } else if (minute === '*') {
    time = `Every minute of ${describeField(hour, hourName, 'hour')}`;
    timeSpansDay = true;
  } else if (hour === '*') {
    time = `${describeMinuteClause(minute)} of every hour`;
    timeSpansDay = true;
  } else {
    // hourName already renders the minute as :00, so a zero minute would read
    // as "At minute 0 of 9:00 AM". Name the hours directly instead.
    // hourName は分を :00 として表示するので、分が 0 だと "At minute 0 of 9:00 AM" と
    // 読めてしまう。その場合は時を直接名指しする。
    time =
      minute === '0'
        ? `At ${describeField(hour, hourName, 'hour')}`
        : `${describeMinuteClause(minute)} of ${describeField(
            hour,
            hourName,
            'hour',
          )}`;
    timeSpansDay = true;
  }

  const clauses: string[] = [];
  if (dayOfMonth !== '*') {
    clauses.push(`on ${describeDayOfMonth(dayOfMonth)}`);
  }
  if (dayOfWeek !== '*') {
    clauses.push(`on ${describeField(dayOfWeek, dayOfWeekName, 'day')}`);
  }
  if (month !== '*') {
    clauses.push(`in ${describeField(month, monthName, 'month')}`);
  }
  // A single instant with no date restriction runs daily; say so, because the
  // time alone would read as a one-off. Clauses that already span the day do
  // not need it.
  // 日付の制限が無い単一の時刻は毎日実行される。時刻だけだと 1 回限りに読めてしまうので、
  // そう明記する。すでに 1 日にわたる句には不要。
  if (clauses.length === 0 && !timeSpansDay) {
    clauses.push('every day');
  }

  return clauses.length > 0 ? `${time} ${clauses.join(' ')}` : time;
}

/**
 * "At minute 30", "Every 5th minute" — phrased so the word "minute" is not
 * repeated when the field is a step.
 *
 * 日本語
 * "At minute 30"、"Every 5th minute" のような句。ステップのときに "minute" という語が
 * 重複しないような言い回しにしている。
 */
function describeMinuteClause(minute: string): string {
  const step = minute.match(/^\*\/(\d+)$/);
  if (step) {
    const n = parseInt(step[1], 10);
    return n === 1 ? 'Every minute' : `Every ${ordinal(n)} minute`;
  }
  return `At minute ${describeField(minute, plainNumber, 'minute')}`;
}

/**
 * "the 15th", "every 2nd day" — the article is folded in here so a step does
 * not produce "the every 2nd day".
 *
 * 日本語
 * "the 15th"、"every 2nd day" のような句。冠詞をここで付けるので、ステップのときに
 * "the every 2nd day" のようにならない。
 */
function describeDayOfMonth(dayOfMonth: string): string {
  const step = dayOfMonth.match(/^\*\/(\d+)$/);
  if (step) {
    const n = parseInt(step[1], 10);
    return n === 1 ? 'every day' : `every ${ordinal(n)} day`;
  }
  return `the ${describeField(dayOfMonth, ordinal, 'day')}`;
}

/**
 * Convert a 5-field cron expression into a human-readable description.
 * Covers common patterns; falls through to the raw cron string for uncommon ones.
 *
 * 日本語
 * 5 フィールドの cron 式を人間が読める説明に変換する。
 * よくあるパターンに対応する。
 * 【注意: 実装との差異】「珍しいものは生の cron 文字列のまま返す」とあるが、現在の実装で
 * 生の文字列を返すのはフィールド数が 5 でない場合だけで、それ以外は describeGeneric で
 * 必ず説明文を組み立てる。
 * 【補足】判定順: 「N 分ごと」→「毎時」→「N 時間ごと」→（分・時が単一数値なら）「毎日」→
 * 「特定の曜日」→「平日」→ どれでもなければ describeGeneric。
 */
export function cronToHuman(cron: string): string {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return cron;

  // 【補足】分割代入（destructuring）で 5 要素を変数に取り出す。`as [string, ...]` は
  // 「長さ 5 のタプル」と型アサーションして、各要素が undefined でないと TS に伝えている。
  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];

  // Every N minutes: step/N * * * *
  // N 分ごと: */N * * * *
  const everyMinMatch = minute.match(/^\*\/(\d+)$/);
  if (
    everyMinMatch &&
    hour === '*' &&
    dayOfMonth === '*' &&
    month === '*' &&
    dayOfWeek === '*'
  ) {
    const n = parseInt(everyMinMatch[1], 10);
    return n === 1 ? 'Every minute' : `Every ${n} minutes`;
  }

  // Every hour: 0 * * * *
  // 1 時間ごと（毎時）: 0 * * * *
  if (
    minute.match(/^\d+$/) &&
    hour === '*' &&
    dayOfMonth === '*' &&
    month === '*' &&
    dayOfWeek === '*'
  ) {
    const m = parseInt(minute, 10);
    if (m === 0) return 'Every hour';
    return `Every hour at :${m.toString().padStart(2, '0')}`;
  }

  // Every N hours: 0 step/N * * *
  // N 時間ごと: 0 */N * * *
  const everyHourMatch = hour.match(/^\*\/(\d+)$/);
  if (
    minute.match(/^\d+$/) &&
    everyHourMatch &&
    dayOfMonth === '*' &&
    month === '*' &&
    dayOfWeek === '*'
  ) {
    const n = parseInt(everyHourMatch[1], 10);
    const m = parseInt(minute, 10);
    const suffix = m === 0 ? '' : ` at :${m.toString().padStart(2, '0')}`;
    return n === 1 ? `Every hour${suffix}` : `Every ${n} hours${suffix}`;
  }

  // --- Remaining cases reference hour+minute ---------------------------------
  // （ここから先のケースは時＋分を参照する）

  // --- Remaining hand-written cases reference a single hour+minute ----------
  // 日本語
  // --- 残りの手書きケースは単一の時＋分を参照する ---
  // 【補足】分か時が単一の数値でなければ、手書きケースには当てはまらないので汎用説明へ回す。

  if (!minute.match(/^\d+$/) || !hour.match(/^\d+$/)) {
    return describeGeneric(minute, hour, dayOfMonth, month, dayOfWeek);
  }
  const m = parseInt(minute, 10);
  const h = parseInt(hour, 10);

  // Daily at specific time: M H * * *
  // 毎日、指定の時刻: M H * * *
  if (dayOfMonth === '*' && month === '*' && dayOfWeek === '*') {
    return `Every day at ${formatLocalTime(m, h)}`;
  }

  // Specific day of week: M H * * D
  // 特定の曜日: M H * * D
  if (dayOfMonth === '*' && month === '*' && dayOfWeek.match(/^\d$/)) {
    const dayIndex = parseInt(dayOfWeek, 10) % 7; // normalize 7 (Sunday alias) -> 0 （日曜の別名 7 を 0 に正規化）
    const dayName = DAY_NAMES[dayIndex];
    if (dayName) return `Every ${dayName} at ${formatLocalTime(m, h)}`;
  }

  // Weekdays: M H * * 1-5
  // 平日（月〜金）のみ: M H * * 1-5
  if (dayOfMonth === '*' && month === '*' && dayOfWeek === '1-5') {
    return `Weekdays at ${formatLocalTime(m, h)}`;
  }

  return describeGeneric(minute, hour, dayOfMonth, month, dayOfWeek);
}
