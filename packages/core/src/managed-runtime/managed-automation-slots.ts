/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スケジュール（Schedule）自動実行定義の「スロット」計算。
// 5 フィールドの cron 式（分 時 日 月 曜日）と IANA タイムゾーン（例: Asia/Tokyo）から、
// 指定期間内に発火すべき分単位の時刻（エポックミリ秒）を列挙する。
// 本番で使われるのは Java 側 packages/managed-agent-server の CronSlots で、この TS 実装は
// 同じ挙動を保証するための「双子」実装。contracts/managed-automation-slots-v1.fixtures.json を
// 両者がリプレイして結果が一致することを検証する（managed-automation-slots.test.ts、
// skills/bundled/loop/managed-loop-skill.test.ts から利用）。
// 夏時間（DST）の切り替えで時計が飛ぶ（gap）/ 重なる（fold）場合の扱いが要点。
import { ManagedSessionRecordError } from './managed-session-records.js';

// H6b of #12827: the slot evaluator of a Schedule definition — the minute
// instants in a window at which a five-field cron fires in an IANA zone.
// The Java scanner (`CronSlots` in packages/managed-agent-server)
// is the production evaluator; this twin pins the semantics as a contract
// through contracts/managed-automation-slots-v1.fixtures.json, which both
// replay. See docs/design/2026-10-07-managed-automation-runtime.md,
// decision 9.
//
// 日本語
// #12827 の H6b: スケジュール定義のスロット評価器。つまり、ある期間内で 5 フィールドの cron が
// IANA タイムゾーン上で発火する分単位の時刻を求める。本番の評価器は Java のスキャナー
// （packages/managed-agent-server の `CronSlots`）であり、この双子実装は
// contracts/managed-automation-slots-v1.fixtures.json を両者がリプレイすることで、
// 意味論を契約（contract）として固定する。docs/design/2026-10-07-managed-automation-runtime.md の
// 決定事項 9 を参照。

const MINUTE_MS = 60_000;
/** The offset probe behind a candidate instant; no zone folds twice in it. （候補時刻からどれだけ遡ってオフセットを調べるか。この範囲内で 2 回 fold するゾーンは存在しない） */
const FOLD_PROBE_MINUTES = 180;

// 【補足】コンパイル済み cron 式。各フィールドを「一致する値の集合」に展開したもの。
// ReadonlySet は Java の Collections.unmodifiableSet に近い読み取り専用ビューの型（型レベルのみの制約）。
export interface CronMatcher {
  readonly minute: ReadonlySet<number>;
  readonly hour: ReadonlySet<number>;
  readonly dayOfMonth: ReadonlySet<number>;
  readonly month: ReadonlySet<number>;
  readonly dayOfWeek: ReadonlySet<number>;
  /** Vixie day semantics: a day field that starts with `*` is wild. （Vixie cron の日付意味論: `*` で始まる日フィールドはワイルドカード扱い） */
  readonly dayOfMonthWild: boolean;
  readonly dayOfWeekWild: boolean;
}

/** The wall clock of one instant in one zone, with its offset. （あるゾーンでのある瞬間の壁時計時刻と、その UTC オフセット） */
export interface WallClock {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  /** 0 is Sunday. （0 が日曜日） */
  readonly weekday: number;
  readonly offsetMinutes: number;
}

// 【補足】各フィールドの許容範囲 [最小, 最大]: 分, 時, 日, 月, 曜日（7 も日曜として許容）。
const BOUNDS = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
] as const;

function fail(message: string): never {
  throw new ManagedSessionRecordError(message);
}

// Exactly the atoms the H6a contract grammar and the Java evaluator
// accept: ASCII digits only, one optional range part, one optional step.
// H6a 契約の文法と Java 評価器が受け付けるアトムと完全に同じもの:
// ASCII 数字のみ、範囲部は任意で 1 つ、ステップも任意で 1 つ。
// 【補足】例: `*`, `5`, `1-5`, `*/15`, `10-20/2`。`MON` のような名前や `L` 等の拡張は不可。
const CRON_ATOM = /^(?:\*|[0-9]{1,10}(?:-[0-9]{1,10})?)(?:\/[0-9]{1,10})?$/;

// 【補足】カンマ区切りの 1 フィールドを、一致する数値の集合へ展開する。不正なら例外。
function values(field: string, min: number, max: number): Set<number> {
  const set = new Set<number>();
  for (const atom of field.split(',')) {
    if (!CRON_ATOM.test(atom)) fail(`cron atom ${atom} is malformed.`);
    const [base, stepText] = atom.split('/');
    const step = stepText === undefined ? 1 : Number(stepText);
    let from: number;
    let to: number;
    if (base === '*') {
      from = min;
      to = max;
    } else if (base!.includes('-')) {
      const [left, right] = base!.split('-');
      from = Number(left);
      to = Number(right);
      // The contract refuses a range that wraps or has equal ends.
      // 契約上、折り返す範囲（例: 22-2）や両端が等しい範囲（例: 5-5）は拒否する。
      if (!(from < to)) fail(`cron atom ${atom} is not an ascending range.`);
    } else {
      from = Number(base);
      // Vixie: `N/step` runs from N to the field maximum.
      // Vixie 方式: `N/step` は N からフィールド最大値までを step 刻みで回る。
      to = stepText === undefined ? from : max;
    }
    if (
      !Number.isInteger(from) ||
      !Number.isInteger(to) ||
      !Number.isInteger(step) ||
      step < 1 ||
      from < min ||
      to > max ||
      from > to
    ) {
      fail(`cron atom ${atom} is outside ${min}-${max}.`);
    }
    for (let value = from; value <= to; value += step) set.add(value);
  }
  return set;
}

/**
 * Compiles a five-field cron the H6a contract accepted. The grammar is the
 * contract's; this only expands it into the matched values.
 *
 * 日本語
 * H6a 契約が受理した 5 フィールド cron をコンパイルする。文法は契約側で定義されており、
 * ここでは一致する値の集合に展開するだけ。
 * 【補足】曜日の 7 は 0（日曜）に正規化する。フィールド区切りは半角スペース 1 個のみを想定。
 */
export function compileCron(expression: string): CronMatcher {
  const fields = expression.split(' ');
  if (fields.length !== 5) fail('cron must have exactly five fields.');
  const [minute, hour, dayOfMonth, month, dayOfWeekRaw] = fields.map(
    (field, index) => values(field, BOUNDS[index]![0], BOUNDS[index]![1]),
  );
  const dayOfWeek = new Set(dayOfWeekRaw!);
  if (dayOfWeek.has(7)) {
    dayOfWeek.delete(7);
    dayOfWeek.add(0);
  }
  return Object.freeze({
    minute: minute!,
    hour: hour!,
    dayOfMonth: dayOfMonth!,
    month: month!,
    dayOfWeek,
    dayOfMonthWild: fields[2]!.startsWith('*'),
    dayOfWeekWild: fields[4]!.startsWith('*'),
  });
}

/** Whether one wall-clock minute matches, under Vixie day semantics. （壁時計の 1 分が、Vixie の日付意味論の下で一致するか） */
// 【補足】Vixie 意味論: 日（day-of-month）と曜日（day-of-week）が両方とも `*` 以外で制限されて
// いれば OR（どちらかに一致で発火）、どちらかが `*` 始まりなら AND で判定する。
// 例: `0 9 1 * 1` は「毎月 1 日 または 毎週月曜」の 9:00。
export function cronMatches(
  matcher: CronMatcher,
  wall: Pick<WallClock, 'minute' | 'hour' | 'day' | 'month' | 'weekday'>,
): boolean {
  if (
    !matcher.minute.has(wall.minute) ||
    !matcher.hour.has(wall.hour) ||
    !matcher.month.has(wall.month)
  ) {
    return false;
  }
  const dayOfMonth = matcher.dayOfMonth.has(wall.day);
  const dayOfWeek = matcher.dayOfWeek.has(wall.weekday);
  return !matcher.dayOfMonthWild && !matcher.dayOfWeekWild
    ? dayOfMonth || dayOfWeek
    : dayOfMonth && dayOfWeek;
}

// 【補足】タイムゾーンごとの Intl.DateTimeFormat のキャッシュ。生成コストが高いため使い回す。
// 不正なタイムゾーン名だとコンストラクタが RangeError を投げ、resolvesTimezone() の判定に使われる。
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let cached = formatters.get(timeZone);
  if (cached === undefined) {
    cached = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    });
    formatters.set(timeZone, cached);
  }
  return cached;
}

// ICU resolves these three short ids, but `ZoneId.getAvailableZoneIds()`
// — the production evaluator's acceptance set — refuses them. A full
// host-tz sweep found no other divergence between the two authorities.
// ICU はこの 3 つの短縮 ID を解決できるが、本番評価器の受理集合である
// `ZoneId.getAvailableZoneIds()`（Java）はこれらを拒否する。ホストの tz を総当たりした結果、
// 両者の間にそれ以外の差異は見つからなかった。
const JAVA_UNKNOWN_ZONES = new Set(['EST', 'HST', 'MST']);

/** Whether the host's tz database resolves the zone name. （ホストの tz データベースがそのゾーン名を解決できるか） */
export function resolvesTimezone(timeZone: string): boolean {
  if (JAVA_UNKNOWN_ZONES.has(timeZone)) return false;
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** The wall clock of `instantMs` in `timeZone`. （`timeZone` における `instantMs` の壁時計時刻） */
// 【補足】Intl.DateTimeFormat.formatToParts で年月日時分を取り出し、それを UTC とみなした
// ミリ秒（localMs）と実際の瞬間との差から UTC オフセット（分）を逆算する。
// 例: Asia/Tokyo なら offsetMinutes = 540（+09:00）。
export function wallClock(instantMs: number, timeZone: string): WallClock {
  const parts: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(new Date(instantMs))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  const year = parts['year']!;
  const month = parts['month']!;
  const day = parts['day']!;
  const hour = parts['hour']! % 24;
  const minute = parts['minute']!;
  const localMs = Date.UTC(year, month - 1, day, hour, minute);
  // `localMs` drops the sub-minute fraction `formatToParts` never carries,
  // so the subtraction must align to the same minute or a trailing
  // fraction over 30 s biases the offset by one minute.
  // `localMs` には formatToParts が返さない 1 分未満の端数が含まれないため、差を取る側も同じ分に
  // 揃える必要がある。揃えないと 30 秒を超える端数がオフセットを 1 分ずらしてしまう（Math.round のため）。
  const aligned = Math.floor(instantMs / MINUTE_MS) * MINUTE_MS;
  return Object.freeze({
    year,
    month,
    day,
    hour,
    minute,
    weekday: new Date(localMs).getUTCDay(),
    offsetMinutes: Math.round((localMs - aligned) / MINUTE_MS),
  });
}

/** The wall clock as a count of local minutes, comparable across days. （壁時計時刻を「ローカル分」の通し番号に変換したもの。日をまたいでも大小比較できる） */
function localMinutes(wall: WallClock): number {
  return (
    Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute) /
    MINUTE_MS
  );
}

// 【補足】localMinutes() の逆変換。ローカル分の通し番号から壁時計を復元する（オフセットは意味を持たないので 0）。
function wallOfLocalMinutes(local: number): WallClock {
  const date = new Date(local * MINUTE_MS);
  return Object.freeze({
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
    weekday: date.getUTCDay(),
    offsetMinutes: 0,
  });
}

// 【補足】スロット計算の入力。(afterMs, untilMs] の半開区間で評価する。
export interface AutomationSlotWindow {
  readonly cron: string;
  readonly timezone: string;
  /** Exclusive: the covered watermark or the arming instant, epoch ms. （含まない側の境界: 処理済みのウォーターマーク、または有効化した時刻。エポックミリ秒） */
  readonly afterMs: number;
  /** Inclusive, epoch ms. （含む側の境界。エポックミリ秒） */
  readonly untilMs: number;
  /** The newest slots kept when the window holds more. （期間内のスロットがこれより多いときに残す最新スロット数） */
  readonly limit: number;
}

export interface AutomationSlots {
  /** Epoch ms of each slot, oldest first, each a whole minute. （各スロットのエポックミリ秒。古い順で、すべてちょうど分の境界） */
  readonly slots: readonly number[];
  /** The window held more than `limit` slots; the oldest were cut. （期間内に `limit` を超えるスロットがあり、古いものが切り捨てられた） */
  readonly truncated: boolean;
}

/**
 * The instants in `(afterMs, untilMs]` at which the cron fires, read in the
 * definition's zone. Each UTC minute instant is tested once; a wall-clock
 * minute a DST gap skipped fires once at the first instant after the gap,
 * and a wall-clock minute a DST fold repeats fires once, at its first
 * instant (decision 9).
 *
 * 日本語
 * `(afterMs, untilMs]` の区間で、定義のゾーンで読んだ cron が発火する時刻を返す。UTC の各分の時刻は
 * 1 回ずつ判定される。DST のギャップで飛ばされた壁時計の分は、ギャップ直後の最初の時刻に 1 回だけ発火し、
 * DST の折り返し（fold）で繰り返される分は、その最初の時刻で 1 回だけ発火する（決定事項 9）。
 * 【補足】処理の流れ:
 * 1. cron をコンパイルし、タイムゾーン・limit・境界値を検証（不正なら ManagedSessionRecordError）。
 * 2. afterMs の次の分境界から untilMs 以下の分境界まで 1 分ずつ isSlot() で判定。
 * 3. limit を超えたら古い方を捨てて最新 limit 件と truncated=true を返す
 *    （長期間停止後の追いつき実行が爆発しないようにするため【推測】）。
 * 結果は Object.freeze で不変化している。
 */
export function automationSlots(window: AutomationSlotWindow): AutomationSlots {
  const matcher = compileCron(window.cron);
  if (!resolvesTimezone(window.timezone)) {
    fail(`timezone ${window.timezone} does not resolve on this host.`);
  }
  if (
    !Number.isSafeInteger(window.limit) ||
    window.limit < 1 ||
    !Number.isFinite(window.afterMs) ||
    !Number.isFinite(window.untilMs)
  ) {
    fail('slot window needs a positive limit and finite bounds.');
  }
  const slots: number[] = [];
  const first = Math.floor(window.afterMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const last = Math.floor(window.untilMs / MINUTE_MS) * MINUTE_MS;
  for (let instant = first; instant <= last; instant += MINUTE_MS) {
    if (isSlot(matcher, window.timezone, instant)) slots.push(instant);
  }
  if (slots.length > window.limit) {
    return Object.freeze({
      slots: Object.freeze(slots.slice(slots.length - window.limit)),
      truncated: true,
    });
  }
  return Object.freeze({ slots: Object.freeze(slots), truncated: false });
}

/** Whether one whole-minute instant is a slot of the cron in the zone. （ちょうど分境界の 1 時刻が、そのゾーンでの cron のスロットか） */
export function isSlot(
  matcher: CronMatcher,
  timeZone: string,
  instantMs: number,
): boolean {
  const wall = wallClock(instantMs, timeZone);
  const before = wallClock(instantMs - MINUTE_MS, timeZone);
  // A fold repeats wall-clock minutes: this instant is the second reading
  // of its minute when an earlier instant, one pre-transition offset back,
  // read the same wall clock.
  // fold は壁時計の分を繰り返す: 遷移前のオフセット分だけ遡った以前の時刻が同じ壁時計を
  // 示していれば、この時刻はその分の「2 回目」の読み取りである。
  // 【補足】手順: 180 分前のオフセット（probe）と現在のオフセットの差 drop が正なら、時計が
  // drop 分戻った可能性がある。drop 分前の時刻のオフセットが「現在 + drop」なら、
  // その時刻は同じ壁時計を指していたことになるので、今回は 2 回目として発火しない。
  const probe = wallClock(instantMs - FOLD_PROBE_MINUTES * MINUTE_MS, timeZone);
  const drop = probe.offsetMinutes - wall.offsetMinutes;
  if (
    drop > 0 &&
    wallClock(instantMs - drop * MINUTE_MS, timeZone).offsetMinutes ===
      wall.offsetMinutes + drop
  ) {
    return false;
  }
  if (cronMatches(matcher, wall)) return true;
  // A gap skips wall-clock minutes: the first instant after it fires for
  // any skipped minute the cron names, once.
  // gap は壁時計の分を飛ばす: ギャップ直後の最初の時刻が、cron が指定していた飛ばされた分の
  // ぶんを 1 回だけ代わりに発火する。
  // 【補足】直前 1 分の壁時計（before）と今の壁時計の間に飛んだローカル分があれば、それらを順に照合する。
  const local = localMinutes(wall);
  const previous = localMinutes(before);
  for (let skipped = previous + 1; skipped < local; skipped += 1) {
    if (cronMatches(matcher, wallOfLocalMinutes(skipped))) return true;
  }
  return false;
}

/** The canonical `schedule:<slot>` occurrence key of a slot instant. （スロット時刻の正規化された `schedule:<slot>` 発生キー） */
// 【補足】例: 2026-01-01T09:00:00.000Z → `schedule:2026-01-01T09:00:00Z`。
// 同じスロットを二重実行しないための重複排除キーとして使われる【推測】。
export function slotOccurrenceKey(slotMs: number): string {
  if (!Number.isSafeInteger(slotMs) || slotMs % MINUTE_MS !== 0) {
    fail('a slot is a whole-minute epoch instant.');
  }
  return `schedule:${new Date(slotMs).toISOString().slice(0, 19)}Z`;
}
