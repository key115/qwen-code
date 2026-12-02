/**
 * Human-readable cron display for common recurring patterns.
 * Falls back to the raw expression for anything non-trivial.
 *
 * 日本語
 * よくある繰り返しパターンの cron 式を人間が読める表示に変換する。
 * 単純でないものは元の式をそのまま返す。
 *
 * 【補足】このファイルの役割: /loop やスケジュール機能（cron ツール）で登録された cron 式を
 * 「Every 5 minutes」のような表示文字列にする。表示が実際の発火間隔と食い違わないことを重視し、
 * 少しでも不正確になる場合は生の式を返す方針。
 * 主な呼び出し元: packages/core/src/tools/cron-create.ts、packages/core/src/tools/cron-list.ts、
 * packages/core/src/services/cronScheduler.ts、packages/core/src/services/cron-gate.ts。
 */
const INTEGER_TOKEN_RE = /^\d+$/;

// 【補足】数字だけからなる正の整数トークンなら数値を、そうでなければ undefined を返す。
function parsePositiveInteger(token: string): number | undefined {
  if (!INTEGER_TOKEN_RE.test(token)) return undefined;
  const value = parseInt(token, 10);
  return value > 0 ? value : undefined;
}

// A `*/N` step in the minute or hour field restarts at the top of the next
// hour/day, so "every N" is only true when N divides that unit evenly.
// `*/25` on minutes fires at :00, :25, :50 and then :00 again — a 10-minute
// gap, not 25. `*/90` is worse: every step past 59 is out of range, so only
// minute 0 survives and the job actually runs hourly.
//
// N must also be strictly smaller than the unit. At `N === unit` the step
// clears the whole field in one stride, so only the first value matches:
// `*/60` on minutes is really the hourly job `0 * * * *`, and `*/24` on hours
// is really the daily `0 0 * * *`. Naming those "Every 60 minutes" / "Every 24
// hours" describes the firing interval correctly, but it also puts a label on
// an expression whose step never actually repeats within its field, so the raw
// expression is left to speak for itself.
//
// 日本語
// 分または時フィールドの `*/N` ステップは、次の時／日の先頭でリセットされるため、
// 「N ごと」が正しいのは N がその単位を割り切る場合だけである。
// 分の `*/25` は :00, :25, :50 の次にまた :00 で発火するので、最後の間隔は 25 分ではなく 10 分になる。
// `*/90` はさらに悪く、59 を超えるステップはすべて範囲外なので分 0 だけが残り、実際には毎時実行になる。
//
// また N は単位より厳密に小さくなければならない。`N === unit` ではステップが 1 回でフィールド全体を
// 飛び越えるので、最初の値しか一致しない。分の `*/60` は実は毎時ジョブ `0 * * * *` であり、
// 時の `*/24` は実は毎日の `0 0 * * *` である。これらを「Every 60 minutes」「Every 24 hours」と
// 呼べば発火間隔の説明としては正しいが、フィールド内で一度も繰り返さないステップの式に
// ラベルを付けることになるため、生の式をそのまま見せることにしている。
//
// 【補足】条件を満たせば N を、満たさなければ undefined を返す（undefined は「ラベル化しない」の意）。
function evenStepOf(token: string, unit: number): number | undefined {
  const n = parsePositiveInteger(token);
  if (n === undefined || n >= unit || unit % n !== 0) return undefined;
  return n;
}

// The day-of-month field restarts at day 1 of a month whose length varies, so
// nothing but 1 divides it evenly and "every N days" is never true for N > 1.
// The shortfall is not confined to large steps: `*/2` fires on days 1, 3 … 31
// and then day 1 again, a 1-day gap, and `*/15` fires on 1, 16, 31 with the
// same 1-day rollover. Large steps are not even the worst offenders — `*/16`
// fires on 1 and 17, whose shortest gap is 12 days — while `*/31` matches day
// 1 alone and is really monthly. No cutoff makes the label truthful, so only
// `*/1` keeps one.
//
// 日本語
// 日（day-of-month）フィールドは長さが変わる月の 1 日でリセットされるため、1 以外に月の長さを
// 割り切る値はなく、N > 1 で「N 日ごと」が正しくなることはない。
// ずれは大きなステップに限らない。`*/2` は 1, 3 … 31 日の次にまた 1 日で発火し（間隔 1 日）、
// `*/15` も 1, 16, 31 日で同じく 1 日の繰り越しが生じる。大きなステップが最悪というわけでもなく、
// `*/16` は 1 日と 17 日に発火し最短間隔は 12 日、`*/31` は 1 日だけに一致して実質毎月になる。
// どこで線を引いてもラベルを正しくできないので、`*/1` だけにラベルを付ける。
function isEveryDayStep(token: string): boolean {
  return parsePositiveInteger(token) === 1;
}

// 【補足】5 フィールド（分 時 日 月 曜日）の cron 式を表示用文字列に変換する公開関数。
// 次の 3 パターンだけをラベル化し、それ以外（フィールド数違いを含む）は入力をそのまま返す。
// `min!` の `!` は非 null アサーション（non-null assertion）: 長さ 5 を確認済みなので
// 分割代入の各要素が undefined でないことをコンパイラに伝えている（実行時の検査はない）。
export function humanReadableCron(cronExpr: string): string {
  const parts = cronExpr.trim().split(/\s+/);
  if (parts.length !== 5) return cronExpr;

  const [min, hour, dom, mon, dow] = parts;

  // */N * * * * → Every N minutes
  // */N * * * * → N 分ごと
  if (
    min!.startsWith('*/') &&
    hour === '*' &&
    dom === '*' &&
    mon === '*' &&
    dow === '*'
  ) {
    const n = evenStepOf(min!.slice(2), 60);
    if (n !== undefined) {
      return n === 1 ? 'Every minute' : `Every ${n} minutes`;
    }
  }

  // 0 */N * * * → Every N hours (or single minute with */N hours)
  // 0 */N * * * → N 時間ごと（分が固定の 1 値で、時が */N の場合）
  if (
    /^\d+$/.test(min!) &&
    hour!.startsWith('*/') &&
    dom === '*' &&
    mon === '*' &&
    dow === '*'
  ) {
    const n = evenStepOf(hour!.slice(2), 24);
    if (n !== undefined) {
      return n === 1 ? 'Every hour' : `Every ${n} hours`;
    }
  }

  // M H */1 * * → Every day
  // M H */1 * * → 「毎日」と表示する
  if (
    /^\d+$/.test(min!) &&
    /^\d+$/.test(hour!) &&
    dom!.startsWith('*/') &&
    mon === '*' &&
    dow === '*' &&
    isEveryDayStep(dom!.slice(2))
  ) {
    return 'Every day';
  }

  return cronExpr;
}
