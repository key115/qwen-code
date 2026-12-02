/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure cron-schedule helpers for the Scheduled Tasks page — building a cron
 * expression from the form's builder inputs, and turning a cron expression /
 * last-fired timestamp into a localized label. Kept free of React and of the
 * SDK task type so they can be unit-tested in isolation.
 *
 * 日本語
 * 「スケジュール済みタスク（Scheduled Tasks）」画面用の、cron スケジュールに関する純粋関数群。
 * フォームのビルダー入力から cron 式を組み立てたり、cron 式や最終実行時刻を
 * ローカライズ済みのラベルに変換したりする。React にも SDK のタスク型にも依存させず、
 * 単体でテストできるようにしている。
 */

// 【補足】このファイルの役割:
// - ScheduledTasksDialog.tsx の作成/編集フォームが buildCron()/parseCronToBuilder()/DEFAULT_BUILDER を使い、
//   フォームの入力値 ⇔ cron 式（5 フィールド: 分 時 日 月 曜日）を相互変換する。
// - describeCron() は UserMessage.tsx や artifacts/TurnOutputs.tsx などで cron を人間向け文言に変換する。
// - formatCountdown() は ChatContextHeader.tsx の「次回実行まで」ピル表示に使われる。
// - scheduledTaskRuntimeKey() は hooks/useSessionScheduledTasks.ts や artifacts/turnOutputSelectors.ts で
//   タスクを一意に識別するキーとして使われる。
// - テストは同ディレクトリの scheduledTasksSchedule.test.ts。

// 【補足】文字列リテラルのユニオン型（union type）。Java の enum に近いが、実体は単なる文字列で、
// これ以外の値を代入するとコンパイルエラーになる。
export type Frequency =
  | 'daily'
  | 'weekdays'
  | 'weekly'
  | 'hourly'
  | 'minutes'
  | 'custom';

// 【補足】フォーム（cron ビルダー）の入力状態。frequency に応じて使われるフィールドが異なる:
// daily/weekdays/hourly → time、weekly → time + weekday、minutes → minuteInterval、custom → customCron。
export interface BuilderState {
  frequency: Frequency;
  time: string; // "HH:MM" （"時:分" 形式）
  weekday: number; // 0..6, Sun..Sat （0=日曜日〜6=土曜日を表す）
  minuteInterval: number;
  customCron: string;
}

/** Minimal `t()` shape — a key plus optional interpolation vars. （i18n の `t()` 関数の最小限の型。キーと、任意の埋め込み変数を受け取る） */
export type TranslateFn = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

// 【補足】"HH:MM" 文字列を時・分の数値に分解する。形式不正や範囲外（24 時以上・60 分以上）は null。
export function parseHhmm(time: string): { hh: number; mm: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return { hh, mm };
}

/** Build a 5-field cron from the builder inputs. Returns null when the inputs
 * for the chosen frequency are invalid (the caller surfaces a form error).
 * （ビルダーの入力から 5 フィールドの cron 式を組み立てる。選んだ頻度に対して入力が不正なら
 * null を返す（呼び出し側がフォームエラーとして表示する）） */
export function buildCron(state: BuilderState): string | null {
  if (state.frequency === 'custom') {
    const cron = state.customCron.trim();
    return cron.length > 0 ? cron : null;
  }
  if (state.frequency === 'minutes') {
    const n = Math.floor(state.minuteInterval);
    // Only divisors of 60: `*/N` with a non-divisor (e.g. */45) is anchored to
    // the hour, so it fires at :00 and :45 then :00 again — far more often than
    // "every 45 minutes" claims. Reject non-divisors so the label stays honest.
    // 60 の約数のみ許可する: `*/N` で約数でない値（例: */45）を使うと時の頭に揃えられ、
    // :00 と :45、その後また :00 に発火するため、「45 分ごと」という表示よりずっと頻繁になる。
    // ラベルが嘘にならないよう、約数でない値は拒否する。
    if (!Number.isFinite(n) || n < 1 || n > 30 || 60 % n !== 0) return null;
    return `*/${n} * * * *`;
  }
  // 【補足】ここから先（daily/weekdays/weekly/hourly）は時刻入力が必須。
  // cron の並びは「分 時 日 月 曜日」なので、テンプレートリテラルでは mm を先に置いている。
  const t = parseHhmm(state.time);
  if (!t) return null;
  switch (state.frequency) {
    case 'daily':
      return `${t.mm} ${t.hh} * * *`;
    case 'weekdays':
      return `${t.mm} ${t.hh} * * 1-5`;
    case 'weekly':
      return `${t.mm} ${t.hh} * * ${state.weekday}`;
    case 'hourly':
      return `${t.mm} * * * *`;
    default:
      return null;
  }
}

/** Human-readable schedule label, localized. Covers the shapes the builder
 * emits (the common cases in the reference design); anything else — including
 * ranges/lists a power user hand-writes — falls back to the raw expression so
 * the label is never wrong, only sometimes terse.
 * （人間が読めるローカライズ済みのスケジュール表示。ビルダーが出力する形（参照デザインでの
 * よくあるケース）を扱い、それ以外 — 上級者が手書きした範囲指定やリストなど — は生の cron 式に
 * フォールバックする。これにより表示が間違うことはなく、ときどき素っ気ないだけになる） */
export function describeCron(cron: string, t: TranslateFn): string {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return cron;
  // 【補足】配列の分割代入（destructuring）。dom=日（day of month）、mon=月、dow=曜日（day of week）。
  // 以降の `min!` の `!` は非 null アサーション（長さ 5 を確認済みなので undefined ではないと伝える）。
  const [min, hour, dom, mon, dow] = parts;
  const isNum = (s: string) => /^\d+$/.test(s);
  const pad = (n: string) => n.padStart(2, '0');

  // */N * * * * — only honest divisors of 60 (matching buildCron) get the
  // "every N minutes" label; a non-divisor like */45 is anchored to the hour
  // and fires irregularly, so fall back to the raw expression for a
  // hand-edited / persisted one rather than mislabel it.
  // */N * * * * — 60 の約数（buildCron と同じ条件）のときだけ「N 分ごと」と表示する。
  // */45 のような約数でない値は時の頭に揃えられて不規則に発火するので、手編集や保存済みの
  // 式であっても誤ったラベルを付けず、生の cron 式にフォールバックする。
  if (
    /^\*\/\d+$/.test(min!) &&
    hour === '*' &&
    dom === '*' &&
    mon === '*' &&
    dow === '*'
  ) {
    const n = Number(min!.slice(2));
    if (Number.isInteger(n) && n >= 1 && n <= 30 && 60 % n === 0) {
      return t('scheduledTasks.human.everyMinutes', { n });
    }
    return cron;
  }
  // M * * * *  → hourly at minute M
  // M * * * *  → 毎時 M 分に実行
  if (
    isNum(min!) &&
    hour === '*' &&
    dom === '*' &&
    mon === '*' &&
    dow === '*'
  ) {
    return t('scheduledTasks.human.hourly', { min: pad(min!) });
  }
  // M H * * *  → daily
  // M H * * *  → 毎日実行する
  if (
    isNum(min!) &&
    isNum(hour!) &&
    dom === '*' &&
    mon === '*' &&
    dow === '*'
  ) {
    return t('scheduledTasks.human.daily', {
      time: `${pad(hour!)}:${pad(min!)}`,
    });
  }
  // M H * * 1-5 → weekdays
  // M H * * 1-5 → 平日（月〜金）に実行
  if (
    isNum(min!) &&
    isNum(hour!) &&
    dom === '*' &&
    mon === '*' &&
    dow === '1-5'
  ) {
    return t('scheduledTasks.human.weekdays', {
      time: `${pad(hour!)}:${pad(min!)}`,
    });
  }
  // M H * * D → weekly on a single weekday. Cron allows 0 and 7 for Sunday.
  // M H * * D → 特定の 1 曜日に毎週。cron では日曜を 0 と 7 のどちらでも表せる。
  // 【補足】曜日名は翻訳キー scheduledTasks.weekdayNames のカンマ区切り文字列（日曜始まり）から取り出す。
  if (
    isNum(min!) &&
    isNum(hour!) &&
    dom === '*' &&
    mon === '*' &&
    isNum(dow!) &&
    Number(dow) >= 0 &&
    Number(dow) <= 7
  ) {
    const names = t('scheduledTasks.weekdayNames').split(',');
    const dayIndex = Number(dow) === 7 ? 0 : Number(dow);
    const name = names[dayIndex] ?? dow!;
    return t('scheduledTasks.human.weekly', {
      day: name,
      time: `${pad(hour!)}:${pad(min!)}`,
    });
  }
  return cron;
}

/** The default builder state for a new task, and the fallback for fields a
 * reversed cron doesn't drive. Single source of truth — the dialog imports this
 * rather than keeping its own copy, so the create form and the cron-reversal
 * can't drift apart.
 * （新規タスクのビルダー既定値であり、cron から逆変換した際にその cron が決めないフィールドの
 * フォールバック値でもある。唯一の情報源（single source of truth）— ダイアログは独自コピーを
 * 持たずにこれを import するので、作成フォームと cron 逆変換の既定値がずれることはない） */
export const DEFAULT_BUILDER: BuilderState = {
  frequency: 'daily',
  time: '09:00',
  weekday: 1,
  minuteInterval: 30,
  customCron: '0 9 * * *',
};

/**
 * Best-effort inverse of {@link buildCron}: maps a cron expression back onto
 * the builder so the edit form can prefill its pickers. Recognizes ONLY the
 * shapes buildCron can round-trip losslessly (mirroring {@link describeCron});
 * anything else — ranges, lists, a hand-written expression — falls back to the
 * `custom` frequency with the raw cron, so editing a task can never silently
 * rewrite a schedule it couldn't represent in the structured pickers.
 *
 * 日本語
 * {@link buildCron} のベストエフォートな逆変換: cron 式をビルダーの状態に戻し、編集フォームの
 * ピッカーを事前入力できるようにする。buildCron で情報を失わず往復できる形
 * （{@link describeCron} と対応）だけを認識し、それ以外 — 範囲、リスト、手書きの式 — は
 * `custom` 頻度と生の cron にフォールバックする。これにより、構造化ピッカーで表現できない
 * スケジュールを、タスク編集時に黙って書き換えてしまうことがない。
 */
export function parseCronToBuilder(cron: string): BuilderState {
  const raw = cron.trim();
  const custom: BuilderState = {
    ...DEFAULT_BUILDER,
    frequency: 'custom',
    customCron: raw.length > 0 ? raw : DEFAULT_BUILDER.customCron,
  };

  const parts = raw.split(/\s+/);
  if (parts.length !== 5) return custom;
  const [min, hour, dom, mon, dow] = parts;
  const isNum = (s: string) => /^\d+$/.test(s);
  const pad = (n: number) => String(n).padStart(2, '0');
  const anyDate = dom === '*' && mon === '*';
  // 【補足】判定順: 「N 分ごと」→ 毎時 → 毎日 → 平日 → 毎週。どれにも当てはまらなければ custom。

  // */N * * * * — only honest divisors of 60 map back to "every N minutes".
  // */N * * * * — 60 の約数のときだけ「N 分ごと」に戻す。
  if (/^\*\/\d+$/.test(min!) && hour === '*' && anyDate && dow === '*') {
    const n = Number(min!.slice(2));
    if (Number.isInteger(n) && n >= 1 && n <= 30 && 60 % n === 0) {
      return { ...DEFAULT_BUILDER, frequency: 'minutes', minuteInterval: n };
    }
    return custom;
  }

  // Everything below needs a numeric minute in range.
  // ここから下はすべて、範囲内の数値の「分」が必要。
  if (!isNum(min!)) return custom;
  const mm = Number(min);
  if (mm > 59) return custom;

  // M * * * * → hourly at minute M. The minute rides in `time` (HH ignored by
  // buildCron's hourly branch), so the round-trip is lossless.
  // M * * * * → 毎時 M 分。分は `time` に入れて運ぶ（buildCron の hourly 分岐は HH を無視する）ので、
  // 往復しても情報は失われない。
  if (hour === '*' && anyDate && dow === '*') {
    return { ...DEFAULT_BUILDER, frequency: 'hourly', time: `00:${pad(mm)}` };
  }

  // The remaining shapes all need a numeric hour in range.
  // 残りの形はすべて、範囲内の数値の「時」が必要。
  if (!isNum(hour!)) return custom;
  const hh = Number(hour);
  if (hh > 23) return custom;
  const time = `${pad(hh)}:${pad(mm)}`;

  // M H * * * → daily
  // M H * * * → 毎日実行する
  if (anyDate && dow === '*') {
    return { ...DEFAULT_BUILDER, frequency: 'daily', time };
  }
  // M H * * 1-5 → weekdays
  // M H * * 1-5 → 平日に実行
  if (anyDate && dow === '1-5') {
    return { ...DEFAULT_BUILDER, frequency: 'weekdays', time };
  }
  // M H * * D → weekly on a single weekday (cron allows 0 and 7 for Sunday).
  // M H * * D → 特定の 1 曜日に毎週（cron では日曜を 0 と 7 のどちらでも表せる。7 は 0 に正規化する）。
  if (anyDate && isNum(dow!)) {
    const d = Number(dow);
    if (d >= 0 && d <= 7) {
      return {
        ...DEFAULT_BUILDER,
        frequency: 'weekly',
        time,
        weekday: d === 7 ? 0 : d,
      };
    }
  }

  return custom;
}

/**
 * Compact, localized countdown from a millisecond remainder: `"3h 12m"`,
 * `"5m 20s"`, `"45s"`, or the "due now" label once elapsed. Shows the two
 * most-significant units, dropping a zero secondary (`"3h"` not `"3h 0m"`), so
 * the pill stays short. Unit words come from `t` (`scheduledTasks.dur.*`).
 *
 * 日本語
 * ミリ秒の残り時間から、短くローカライズされたカウントダウン文字列を作る: `"3h 12m"`、
 * `"5m 20s"`、`"45s"`、経過済みなら「まもなく実行（due now）」ラベル。上位 2 単位だけを表示し、
 * 2 番目の単位が 0 なら省く（`"3h 0m"` ではなく `"3h"`）ので、ピル表示が短く保たれる。
 * 単位の文字は `t`（`scheduledTasks.dur.*`）から取得する。
 * 【補足】ChatContextHeader.tsx の次回実行カウントダウン表示から呼ばれる。
 */
export function formatCountdown(msRemaining: number, t: TranslateFn): string {
  if (msRemaining <= 0) return t('scheduledTasks.dueNow');
  const totalSec = Math.floor(msRemaining / 1000);
  const d = Math.floor(totalSec / 86_400);
  const h = Math.floor((totalSec % 86_400) / 3_600);
  const m = Math.floor((totalSec % 3_600) / 60);
  const s = totalSec % 60;
  const unit = (key: string, n: number) =>
    `${n}${t(`scheduledTasks.dur.${key}`)}`;

  let parts: string[];
  if (d > 0) parts = h > 0 ? [unit('d', d), unit('h', h)] : [unit('d', d)];
  else if (h > 0) parts = m > 0 ? [unit('h', h), unit('m', m)] : [unit('h', h)];
  else if (m > 0) parts = s > 0 ? [unit('m', m), unit('s', s)] : [unit('m', m)];
  else parts = [unit('s', s)];
  return parts.join(' ');
}

/** "Last run: …" label, or "never run" for a task that has not genuinely
 * fired. A fresh task is stamped with `lastFiredAt = floor(createdAt)` so the
 * scheduler can't fire it during its creation minute — that stamp is NOT a
 * real run, so anything at or before the creation minute reads as "never".
 * （「最終実行: …」ラベル。実際にはまだ発火していないタスクなら「未実行」。新規タスクには
 * スケジューラが作成と同じ分に発火させないよう `lastFiredAt = floor(createdAt)`（分単位に切り捨て）が
 * 刻まれるが、これは本物の実行ではないので、作成した分以前の値は「未実行」として扱う） */
export function describeLastRun(
  task: { createdAt: number; lastFiredAt: number | null; gate?: string | null },
  t: TranslateFn,
): string {
  const createdMinute = task.createdAt - (task.createdAt % 60_000);
  if (task.lastFiredAt === null || task.lastFiredAt <= createdMinute) {
    return t('scheduledTasks.never');
  }
  let when: string;
  try {
    when = new Date(task.lastFiredAt).toLocaleString();
  } catch {
    // 【補足】不正な時刻値などで日付整形が例外を投げた場合も「未実行」表示に倒す。
    return t('scheduledTasks.never');
  }
  // A gated task's slot ran its gate, not necessarily its prompt: a quiet
  // gate skips the fire, which the gate line beside this one counts.
  // ゲート（gate）付きタスクの実行枠で走ったのはゲートであり、プロンプトとは限らない:
  // ゲートが「何もなし」と判断すれば発火はスキップされ、その回数は隣のゲート行で数えられる。
  // そのため gate があるときは「最終チェック」、無いときは「最終実行」の文言を使う。
  return t(
    task.gate ? 'scheduledTasks.lastChecked' : 'scheduledTasks.lastFired',
    {
      when,
    },
  );
}

// 【補足】タスクをランタイム上で一意に識別するキー文字列を作る。durable（永続）タスクは
// [scope, id]、session（セッション内）タスクは [scope, source, id] を JSON 化する。
// session タスクは cron 由来と wakeup 由来で id が衝突しうるため source を含める【推測】。
// 引数の型は scope を判別子とする判別共用体（discriminated union）で、scope === 'session' の分岐内では
// TypeScript が自動的に source の存在を認識する（Java のパターンマッチ付き instanceof に近い）。
export function scheduledTaskRuntimeKey(
  task:
    | { readonly id: string; readonly scope: 'durable' }
    | {
        readonly id: string;
        readonly scope: 'session';
        readonly source: 'cron' | 'wakeup';
      },
): string {
  return task.scope === 'session'
    ? JSON.stringify([task.scope, task.source, task.id])
    : JSON.stringify([task.scope, task.id]);
}
