/**
 * Minimal 5-field cron expression parser.
 *
 * Fields: minute (0-59), hour (0-23), day-of-month (1-31), month (1-12), day-of-week (0-7, 0 and 7=Sun)
 * Supports: *, single values, steps (asterisk/N), ranges (a-b), comma lists (a,b,c)
 * No extended syntax (L, W, ?, name aliases).
 *
 * 日本語
 * 最小限の 5 フィールド cron 式パーサー。
 *
 * フィールド: 分 (0-59)、時 (0-23)、日 (1-31)、月 (1-12)、曜日 (0-7、0 と 7 は日曜)
 * 対応構文: *、単一値、ステップ（アスタリスク/N）、範囲（a-b）、カンマ区切りリスト（a,b,c）
 * 拡張構文（L, W, ?, 名前の別名 MON/JAN など）には非対応。
 *
 * 【補足】このファイルの役割: スケジュール実行機能（cron ツール / /loop）で使う cron 式の
 * 解析・一致判定・次回発火時刻の計算を外部ライブラリなしで行う。時刻はすべてローカルタイムゾーンで評価する。
 * 主な呼び出し元: packages/core/src/services/cronScheduler.ts（matches / nextFireTime / parseCron）、
 * packages/core/src/tools/cron-create.ts（登録時の検証）、packages/cli/src/serve/hosted-cron-session.ts。
 */

// 【補足】解析結果。各フィールドは「一致する値の集合（Set）」として持つので、判定は has() 1 回で済む。
interface CronFields {
  minute: Set<number>;
  hour: Set<number>;
  dayOfMonth: Set<number>;
  month: Set<number>;
  dayOfWeek: Set<number>;
  /** True when the day-of-month field starts with '*' (Vixie wildcard flag). （日フィールドが '*' で始まるとき true。Vixie cron のワイルドカードフラグ。） */
  domIsWild: boolean;
  /** True when the day-of-week field starts with '*' (Vixie wildcard flag). （曜日フィールドが '*' で始まるとき true。Vixie cron のワイルドカードフラグ。） */
  dowIsWild: boolean;
}

// 【補足】各フィールドの [最小値, 最大値]。`Array<[number, number]>` はタプル（固定長・要素ごとの型付き配列）の配列。
const FIELD_RANGES: Array<[number, number]> = [
  [0, 59], // minute （分のフィールド）
  [0, 23], // hour （時のフィールド）
  [1, 31], // day of month （日のフィールド）
  [1, 12], // month （月のフィールド）
  [0, 7], // day of week (0 and 7 both mean Sunday) （曜日。0 と 7 はどちらも日曜）
];

const INTEGER_TOKEN_RE = /^\d+$/;

/**
 * Parses a single cron field into a set of matching values.
 * Supports: star, single values, steps (star/N), ranges (a-b), comma lists.
 *
 * 日本語
 * cron の 1 フィールドを解析し、一致する値の集合に変換する。
 * 対応: アスタリスク、単一値、ステップ（アスタリスク/N）、範囲（a-b）、カンマ区切りリスト。
 *
 * 【補足】例: 分フィールド "0-10/5,30" → {0, 5, 10, 30}。不正な構文や範囲外の値は Error を投げる。
 */
function parseField(field: string, min: number, max: number): Set<number> {
  const values = new Set<number>();

  // 【補足】カンマで区切った各要素を個別に解析し、結果を同じ Set に合流させる。
  for (const part of field.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) {
      throw new Error(`Empty field segment in "${field}"`);
    }

    // Handle step: */N or range/N or value/N
    // ステップの処理: */N、範囲/N、値/N のいずれか
    const stepParts = trimmed.split('/');
    if (stepParts.length > 2) {
      throw new Error(`Invalid step expression: "${trimmed}"`);
    }

    let rangeStart: number;
    let rangeEnd: number;
    const base = stepParts[0]!;

    if (base === '*') {
      rangeStart = min;
      rangeEnd = max;
    } else if (base.includes('-')) {
      const rangeParts = base.split('-');
      if (
        rangeParts.length !== 2 ||
        !INTEGER_TOKEN_RE.test(rangeParts[0]!) ||
        !INTEGER_TOKEN_RE.test(rangeParts[1]!)
      ) {
        throw new Error(`Invalid range: "${base}"`);
      }
      const [startStr, endStr] = rangeParts;
      rangeStart = parseInt(startStr!, 10);
      rangeEnd = parseInt(endStr!, 10);
      if (rangeStart < min || rangeEnd > max || rangeStart > rangeEnd) {
        throw new Error(`Range ${base} out of bounds [${min}-${max}]`);
      }
    } else {
      if (!INTEGER_TOKEN_RE.test(base)) {
        throw new Error(`Invalid value: "${base}"`);
      }
      const val = parseInt(base, 10);
      if (val < min || val > max) {
        throw new Error(`Value "${base}" out of bounds [${min}-${max}]`);
      }
      rangeStart = val;
      // Vixie-cron: a step applied to a single value (`N/step`) means
      // `N-max/step` — start at N and skip forward to the field maximum, e.g.
      // `5/15` → 5,20,35,50. Without a step, `N` matches only the value N.
      //
      // 日本語
      // Vixie-cron の仕様: 単一値にステップを付けた `N/step` は `N-max/step` の意味になる。
      // つまり N から始めてフィールドの最大値までステップ刻みで進む（例: `5/15` → 5,20,35,50）。
      // ステップがなければ `N` は値 N だけに一致する。
      rangeEnd = stepParts.length === 2 ? max : val;
    }

    // 【補足】ステップ値の検証（数字のみ・1 以上）。ステップ指定がなければ 1 刻み。
    if (stepParts.length === 2 && !INTEGER_TOKEN_RE.test(stepParts[1]!)) {
      throw new Error(`Invalid step: "${stepParts[1]}"`);
    }
    const step = stepParts.length === 2 ? parseInt(stepParts[1]!, 10) : 1;
    if (step <= 0) {
      throw new Error(`Invalid step: "${stepParts[1]}"`);
    }

    for (let i = rangeStart; i <= rangeEnd; i += step) {
      values.add(i);
    }
  }

  return values;
}

/**
 * Parses a 5-field cron expression into structured fields.
 * Throws on invalid expressions.
 *
 * 日本語
 * 5 フィールドの cron 式を構造化されたフィールドに解析する。
 * 不正な式では例外を投げる。
 *
 * 【補足】cron-create ツールでは、登録前の構文検証としてもこの関数が使われる。
 */
export function parseCron(cronExpr: string): CronFields {
  const parts = cronExpr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(
      `Cron expression must have exactly 5 fields, got ${parts.length}: "${cronExpr}"`,
    );
  }

  // Parse day-of-week with range 0-7, then normalize 7 → 0 (both mean Sunday)
  // 曜日は 0-7 の範囲で解析し、その後 7 → 0 に正規化する（どちらも日曜を意味する）。
  // 【補足】JavaScript の Date.getDay() は日曜を 0 で返すため、0 に揃えておく必要がある。
  const dayOfWeek = parseField(
    parts[4]!,
    FIELD_RANGES[4]![0],
    FIELD_RANGES[4]![1],
  );
  if (dayOfWeek.has(7)) {
    dayOfWeek.delete(7);
    dayOfWeek.add(0);
  }

  return {
    minute: parseField(parts[0]!, FIELD_RANGES[0]![0], FIELD_RANGES[0]![1]),
    hour: parseField(parts[1]!, FIELD_RANGES[1]![0], FIELD_RANGES[1]![1]),
    dayOfMonth: parseField(parts[2]!, FIELD_RANGES[2]![0], FIELD_RANGES[2]![1]),
    month: parseField(parts[3]!, FIELD_RANGES[3]![0], FIELD_RANGES[3]![1]),
    dayOfWeek,
    domIsWild: parts[2]!.trim().startsWith('*'),
    dowIsWild: parts[4]!.trim().startsWith('*'),
  };
}

/**
 * Returns true if the given date matches the cron expression.
 *
 * Follows vixie-cron day semantics: when neither day field starts with `*`,
 * the date matches if EITHER field matches. Otherwise, both must match.
 *
 * 日本語
 * 指定した日時が cron 式に一致すれば true を返す。
 *
 * vixie-cron の日付の意味論に従う: 日・曜日のどちらのフィールドも `*` で始まらない場合は、
 * どちらか一方が一致すれば一致とする。それ以外は両方が一致する必要がある。
 *
 * 【補足】例: "0 9 1 * 1" は「毎月 1 日の 9:00」または「毎週月曜の 9:00」に一致する（OR）。
 * 秒は見ないので、呼び出し側（cronScheduler.ts）が分単位で判定する前提。
 * Date.getMonth() は 0 始まり（1 月 = 0）なので +1 して cron の 1-12 に合わせている。
 */
export function matches(cronExpr: string, date: Date): boolean {
  const fields = parseCron(cronExpr);

  if (
    !fields.minute.has(date.getMinutes()) ||
    !fields.hour.has(date.getHours()) ||
    !fields.month.has(date.getMonth() + 1)
  ) {
    return false;
  }

  const domMatch = fields.dayOfMonth.has(date.getDate());
  const dowMatch = fields.dayOfWeek.has(date.getDay());

  // Vixie-cron: if neither day field starts with '*', match if EITHER is
  // satisfied. Otherwise use AND.
  // Vixie-cron: どちらの日フィールドも '*' で始まらなければ、どちらかが満たされれば一致（OR）。
  // それ以外は AND を使う。
  if (!fields.domIsWild && !fields.dowIsWild) {
    return domMatch || dowMatch;
  }

  return domMatch && dowMatch;
}

/**
 * Returns the next fire time after `after` for the given cron expression.
 * Scans forward minute-by-minute (up to ~4 years) to find the next match.
 *
 * 日本語
 * 指定した cron 式について、`after` より後の次回発火時刻を返す。
 * 1 分ずつ前方に走査し（最大約 4 年）、最初に一致する時刻を探す。
 *
 * 【補足】単純な総当たりだが、走査範囲を 4 年（4 × 366 日分）にしているので、2 月 29 日のみ等の
 * 4 年に 1 度しか来ない式も通常は範囲内で見つかる（2100 年のような閏年でない世紀年をまたぐ場合を除く）。
 * 見つからない（例: "0 0 31 2 *" = 2 月 31 日）場合は例外を投げる。
 */
export function nextFireTime(cronExpr: string, after: Date): Date {
  const fields = parseCron(cronExpr);

  // Start at the next whole minute after `after`. Use epoch arithmetic
  // rather than local Date setters: a local `setMinutes`/`setSeconds`
  // resolves an ambiguous fall-back wall-clock to its earlier occurrence,
  // which would re-project the candidate up to 59 minutes into the past.
  //
  // 日本語
  // `after` の次のちょうどの分（秒・ミリ秒が 0）から開始する。ローカルの Date セッターではなく
  // エポック（epoch）ミリ秒の算術を使う。ローカルの `setMinutes`/`setSeconds` は、夏時間終了
  // （fall-back）で曖昧になった壁時計時刻を早い方の時刻に解決するため、候補時刻が最大 59 分
  // 過去に戻ってしまうおそれがある。
  const candidate = new Date(
    Math.floor(after.getTime() / 60000) * 60000 + 60000,
  );

  // Scan up to 4 years (~2.1M minutes) to avoid infinite loops
  // 無限ループを避けるため、最大 4 年（約 210 万分）まで走査する
  const maxIterations = 4 * 366 * 24 * 60;

  for (let i = 0; i < maxIterations; i++) {
    const minuteOk = fields.minute.has(candidate.getMinutes());
    const hourOk = fields.hour.has(candidate.getHours());
    const monthOk = fields.month.has(candidate.getMonth() + 1);
    const domOk = fields.dayOfMonth.has(candidate.getDate());
    const dowOk = fields.dayOfWeek.has(candidate.getDay());

    // Vixie-cron day semantics: OR when neither field starts with '*',
    // AND otherwise
    // Vixie-cron の日付の意味論: どちらのフィールドも '*' で始まらなければ OR、それ以外は AND
    const dayOk =
      !fields.domIsWild && !fields.dowIsWild ? domOk || dowOk : domOk && dowOk;

    if (minuteOk && hourOk && monthOk && dayOk) {
      return candidate;
    }
    // 【補足】ここでもローカルのセッターではなくエポック値に 1 分（60000ms）を足して進める。
    candidate.setTime(candidate.getTime() + 60000);
  }

  throw new Error(
    `No matching fire time found within 4 years for: "${cronExpr}"`,
  );
}
