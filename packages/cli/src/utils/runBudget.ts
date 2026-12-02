/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Run-level budget enforcement for headless / non-interactive Qwen Code
 * sessions. See issue QwenLM/qwen-code#4103.
 *
 * Two budgets are enforced today:
 *  - `--max-wall-time` / `model.maxWallTimeSeconds` — clock-time guardrail
 *    for long-running unattended runs.
 *  - `--max-tool-calls` / `model.maxToolCalls` — bounds the cumulative
 *    number of tool executions (success or failure).
 *
 * `tickToolCall()` is invoked **before** each `executeToolCall` so that a
 * budget of N caps the run at exactly N executions — the (N+1)th tick
 * aborts before the work is performed. The wall-clock timer is started via
 * `start()` and torn down by `stop()`. When any limit is exceeded the
 * enforcer aborts the run via the shared `AbortController` and records the
 * reason so the caller can emit a structured error envelope.
 *
 * 日本語
 * ヘッドレスや非対話の Qwen Code セッションで、実行全体の上限を適用する。
 * issue QwenLM/qwen-code#4103 を参照。
 * 現在適用する上限は 2 つ。
 *  - `--max-wall-time` または `model.maxWallTimeSeconds` は、長時間の無人実行に使う実時間の上限。
 *  - `--max-tool-calls` または `model.maxToolCalls` は、成功や失敗を問わないツール実行の累積回数の上限。
 * `tickToolCall()` は各 `executeToolCall` より**前に**呼ぶ。上限が N ならちょうど N 回まで実行でき、
 * N+1 回目は実行前の確認で中断する。実時間のタイマーは `start()` で開始し、`stop()` で解除する。
 * 上限を超えた場合は共有の `AbortController` で実行を中断し、
 * 呼び出し元が構造化されたエラー応答を出せるよう理由を記録する。
 */

import {
  GOAL_MAX_ACTIVE_MINUTES_CAP,
  GOAL_MAX_TURNS_CAP,
  GOAL_TOKEN_BUDGET_CAP,
} from '@qwen-code/qwen-code-core';

export type BudgetKind = 'wall-time' | 'tool-calls';

export interface BudgetExceeded {
  kind: BudgetKind;
  limit: number;
  /** Observed value at the moment the budget was exceeded. （上限を超えた時点で観測した値。） */
  observed: number;
  /** Human-readable message suitable for stderr / structured error output. （標準エラーや構造化エラー出力に使う、人が読めるメッセージ。） */
  message: string;
}

export interface RunBudgetOptions {
  /**
   * Wall-clock budget in seconds. Non-positive (`-1`, `0`, undefined)
   * disables the budget; the CLI parser rejects `0` at the input layer so
   * this enforcer never sees a legitimate "zero seconds" value.
   *
   * 日本語
   * 実時間の上限（秒）。非正の値（`-1`、`0`）および undefined は上限の適用を無効にする。
   * CLI の入力解析では `0` を拒否するので、正当な「0 秒」がこの処理に渡ることはない。
   */
  maxWallTimeSeconds?: number;
  /**
   * Max cumulative tool calls. `-1` / `undefined` disables; `0` is a valid
   * budget meaning "no tool calls allowed" (the first tick aborts).
   *
   * 日本語
   * ツール呼び出しの累積回数の上限。`-1` と `undefined` は無効化する。
   * `0` は有効で、ツールを呼び出せないことを表す（最初の確認で中断）。
   */
  maxToolCalls?: number;
}

const SECOND = 1000;
/**
 * Node clamps `setTimeout` delays >= 2^31 to 1 ms, which would fire the
 * timer almost immediately. Reject upstream so a user typing `--max-wall-time
 * 100d` gets a clear error instead of a confusing instant abort.
 *
 * 日本語
 * Node.js は 2^31 以上の `setTimeout` の遅延を 1 ms に変更するため、タイマーがほぼ即時に発火する。
 * `--max-wall-time
 * 100d` と入力したユーザーに、突然の中断ではなく明確なエラーを返せるよう手前で拒否する。
 */
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_WALL_TIME_SECONDS = Math.floor(MAX_TIMEOUT_MS / SECOND);
/**
 * Wall-clock budgets below 1s are almost always a typo (someone meant `1m`
 * or `1h`); accepting them silently produces a run that aborts on the next
 * event-loop tick before any model request returns. Round-trip latency to
 * any reasonable LLM is multiple seconds, so a sub-second budget is also
 * not a meaningful guardrail. Reject loudly.
 *
 * 日本語
 * 実時間に 1 秒未満を指定するのは、ほとんどの場合入力ミス（`1m` や `1h` のつもり）である。
 * 黙って受け付けると、モデルへのリクエストが一つも戻らないうちに中断する。
 * LLM への往復には通常数秒かかるので、1 秒未満は実用的な実行上限にならない。
 * エラー時は理由を明示する。
 */
const MIN_WALL_TIME_SECONDS = 1;

/**
 * Parses a duration string used by `--max-wall-time`.
 *
 * Accepted forms (all must resolve to a duration in
 * `[MIN_WALL_TIME_SECONDS, MAX_WALL_TIME_SECONDS]`):
 *   - plain number (interpreted as seconds): `"90"` → 90
 *   - suffixed: `"30s"`, `"5m"`, `"1h"`, `"1.5h"`, `"3600s"`
 *   - `ms` suffix is syntactically accepted but rejected at the floor
 *     unless the value resolves to `>= 1s` (e.g. `"1000ms"` is legal,
 *     `"500ms"` is not)
 *   - case-insensitive suffix; whitespace tolerated
 *
 * Returns the duration in **seconds** for parity with `maxWallTimeSeconds`
 * in settings.json.
 *
 * Throws on garbage input, on negative values (regex-rejected — no sign
 * allowed), on zero, on sub-second values below `MIN_WALL_TIME_SECONDS`,
 * and on values above `MAX_WALL_TIME_SECONDS`. A typo in a CI budget flag
 * should fail loud at startup, not silently disable (or instant-fire) the
 * guardrail.
 *
 * 日本語
 * `--max-wall-time` で使う時間の文字列を解析する。
 * 対応形式。すべて `[MIN_WALL_TIME_SECONDS, MAX_WALL_TIME_SECONDS]` 内の時間になる必要がある。
 *   - 単なる数値（秒と解釈）。`"90"` → 90
 *   - 単位の接尾辞付き。`"30s"`、`"5m"`、`"1h"`、`"1.5h"`、`"3600s"`
 *   - `ms` の接尾辞は構文上有効だが、`>= 1s` を満たさない場合は下限で拒否する。
 *     `"1000ms"` は有効で、`"500ms"` は無効。
 *   - 接尾辞の大文字と小文字は区別せず、空白も許容する。
 * settings.json の `maxWallTimeSeconds` に合わせ、**秒**単位の値を返す。
 * 不正な入力、負数（符号を正規表現で拒否）、0、`MIN_WALL_TIME_SECONDS` 未満の 1 秒未満の値、
 * `MAX_WALL_TIME_SECONDS` を超える値には例外を投げる。CI のフラグで入力を誤った場合は、
 * 制限を無効にしたり即時発火させたりせず、起動時に明確なエラーを返す。
 */
export function parseDurationSeconds(input: string): number {
  const trimmed = input.trim().toLowerCase();
  if (trimmed.length === 0) {
    throw new Error('Invalid duration: empty string');
  }
  // The regex disallows a leading sign, so negatives short-circuit on
  // structural mismatch — no explicit `< 0` check needed.
  //
  // 日本語
  // 正規表現は先頭の符号を許可しない。負数は形式が一致しないため処理の途中で拒否され、
  // 明示的な `< 0` のチェックは不要。
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid duration "${input}". Use a positive number of seconds (e.g. 90) or a duration with unit (e.g. 30s, 5m, 1h, 500ms).`,
    );
  }
  const value = Number.parseFloat(match[1]);
  const unit = match[2] ?? 's';
  let seconds: number;
  switch (unit) {
    case 'ms':
      seconds = value / 1000;
      break;
    case 's':
      seconds = value;
      break;
    case 'm':
      seconds = value * 60;
      break;
    case 'h':
      seconds = value * 3600;
      break;
    default:
      // Unreachable given the regex, but keeps the type-checker honest.
      //
      // 日本語
      // 正規表現によって到達しないが、型チェックを成立させるために残す。
      throw new Error(`Invalid duration unit "${unit}"`);
  }
  if (seconds <= 0) {
    throw new Error(
      `Invalid duration "${input}": must be greater than zero. Omit the flag entirely if you don't want a wall-clock budget.`,
    );
  }
  if (seconds < MIN_WALL_TIME_SECONDS) {
    // Only suggest a "did you mean" rewrite when the user actually
    // used the `ms` suffix — for bare sub-second inputs like `0.5` or
    // `0.5s`, the rewrite would be a no-op ("did you mean 0.5s?") and
    // just confuses the error.
    //
    // 日本語
    // 入力の修正を提案するのは、実際に `ms` の接尾辞が使われた場合だけ。
    // `0.5` や `0.5s` のような 1 秒未満の入力では、
    // 「0.5s のつもりですか」と案内しても修正にならず、
    // エラーが分かりにくくなるだけ。
    const hint = /ms\b/i.test(trimmed)
      ? ` (probably a typo — did you mean ${input.replace(/ms\b/i, 's')}?)`
      : '';
    throw new Error(
      `Invalid duration "${input}": below the ${MIN_WALL_TIME_SECONDS}s minimum${hint}. Sub-second wall-clock budgets fire before any model round-trip can complete.`,
    );
  }
  if (seconds > MAX_WALL_TIME_SECONDS) {
    throw new Error(
      `Invalid duration "${input}": exceeds the maximum supported wall-clock budget (${MAX_WALL_TIME_SECONDS}s ≈ 24 days). Use a smaller value.`,
    );
  }
  return seconds;
}

/**
 * Validates a `maxWallTimeSeconds` value sourced from settings.json
 * (as opposed to the CLI flag, which goes through `parseDurationSeconds`).
 *
 * The settings entry is a plain number, so the CLI's parser doesn't run.
 * Mirror the same rejection rules here so `maxWallTimeSeconds: 0` in
 * settings.json doesn't silently disable the budget (the enforcer treats
 * `<= 0` as "no timer") while the equivalent `--max-wall-time 0` flag is
 * fatal. Asymmetry would be a foot-gun.
 *
 * Returns the validated value, or `-1` for the "unlimited" sentinel.
 *
 * 日本語
 * settings.json から取った `maxWallTimeSeconds` を検証する。CLI のフラグは
 * `parseDurationSeconds` で検証する。
 * 設定の値は数値なので、CLI の解析処理は実行されない。ここにも同じ拒否規則を適用する。
 * 設定の `maxWallTimeSeconds: 0` は通知なしに上限を無効にし得る（実行時は
 * `<= 0` をタイマーなしと扱う）が、等価な `--max-wall-time 0` はエラーになる。
 * そのように経路によって動作が変わるのを避ける。
 * 検証済みの値、または無制限を表す `-1` を返す。
 */
export function validateMaxWallTimeSetting(value: number): number {
  if (value === -1) return -1;
  if (!Number.isFinite(value)) {
    throw new Error(
      `model.maxWallTimeSeconds must be a finite number; got ${value}.`,
    );
  }
  if (value <= 0) {
    throw new Error(
      `model.maxWallTimeSeconds must be > 0 (or -1 for unlimited); got ${value}. ` +
        `Use -1 to disable, not 0.`,
    );
  }
  if (value < MIN_WALL_TIME_SECONDS) {
    throw new Error(
      `model.maxWallTimeSeconds ${value} is below the ${MIN_WALL_TIME_SECONDS}s minimum. Sub-second budgets fire before any model round-trip can complete.`,
    );
  }
  if (value > MAX_WALL_TIME_SECONDS) {
    throw new Error(
      `model.maxWallTimeSeconds ${value} exceeds the maximum supported wall-clock budget (${MAX_WALL_TIME_SECONDS}s ≈ 24 days).`,
    );
  }
  return value;
}

export function validateGoalTokenBudget(value: unknown): number {
  if (value === -1) return -1;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(
      `model.goalTokenBudget must be a finite number; got ${String(value)}.`,
    );
  }
  if (!Number.isInteger(value)) {
    throw new Error(
      `model.goalTokenBudget must be an integer (or -1 for unlimited); got ${value}.`,
    );
  }
  if (value <= 0) {
    throw new Error(
      `model.goalTokenBudget must be > 0 (or -1 for unlimited); got ${value}. Use -1 to disable, not 0.`,
    );
  }
  if (value > GOAL_TOKEN_BUDGET_CAP) {
    throw new Error(
      `model.goalTokenBudget ${value} exceeds the supported ceiling (${GOAL_TOKEN_BUDGET_CAP}). Use a smaller value or -1 for unlimited.`,
    );
  }
  return value;
}

/**
 * Shared shape for the two Goal cadence settings: `-1` opts out, anything
 * else must be a positive integer inside its cap. Rejecting at startup rather
 * than normalizing means a typo surfaces as a message instead of a Goal that
 * silently runs with no ceiling.
 *
 * 日本語
 * Goal の 2 種類の実行頻度設定で共通する形式。`-1` は無効で、
 * それ以外は各上限内の正の整数に限る。値を補正せず起動時に拒否することで、
 * 誤入力に気づかないまま Goal を無制限に実行せず、メッセージに理由を出せる。
 */
function validateGoalCadenceSetting(
  key: 'model.goalMaxTurns' | 'model.goalMaxActiveMinutes',
  unit: string,
  cap: number,
  value: unknown,
): number {
  if (value === -1) return -1;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${key} must be a finite number; got ${String(value)}.`);
  }
  if (!Number.isInteger(value)) {
    throw new Error(
      `${key} must be an integer number of ${unit} (or -1 for no ceiling); got ${value}.`,
    );
  }
  if (value <= 0) {
    throw new Error(
      `${key} must be > 0 (or -1 for no ceiling); got ${value}. Use -1 to disable, not 0.`,
    );
  }
  if (value > cap) {
    throw new Error(
      `${key} ${value} exceeds the supported ceiling (${cap} ${unit}). Use a smaller value or -1 for no ceiling.`,
    );
  }
  return value;
}

export function validateGoalMaxTurns(value: unknown): number {
  return validateGoalCadenceSetting(
    'model.goalMaxTurns',
    'turns',
    GOAL_MAX_TURNS_CAP,
    value,
  );
}

export function validateGoalMaxActiveMinutes(value: unknown): number {
  return validateGoalCadenceSetting(
    'model.goalMaxActiveMinutes',
    'minutes',
    GOAL_MAX_ACTIVE_MINUTES_CAP,
    value,
  );
}

/**
 * Upper bound for `maxToolCalls`. Above this, a value is almost certainly
 * a typo (`1e10` meant `1e1`, or a misplaced zero): no realistic run
 * executes a billion tool calls, and `tickToolCall`'s `>` gate would
 * functionally never trip. Same fail-loud philosophy as `MAX_WALL_TIME_SECONDS`.
 *
 * 日本語
 * `maxToolCalls` の上限。これを超える値はほぼ入力ミス（`1e1` のつもりが `1e10`、
 * または 0 が多いなど）。通常の実行で 10 億回もツールを呼ぶことはなく、
 * `tickToolCall` の `>` での判定は事実上発火しない。`MAX_WALL_TIME_SECONDS` と同様に明確なエラーを返す。
 */
const MAX_TOOL_CALLS = 1_000_000;

/**
 * Validates a `maxToolCalls` value sourced from either the `--max-tool-calls`
 * CLI flag or `model.maxToolCalls` in settings.json. Mirrors
 * `validateMaxWallTimeSetting`: the enforcer treats anything `< 0` as "no
 * limit", so any non-`-1` negative would silently disable the budget. Reject
 * up front to keep the fail-loud philosophy symmetric across all budgets.
 *
 * `0` IS legal here — it means "no tool calls allowed; first tick aborts"
 * (asymmetric with wall-time where 0 is fatal). Documented in the schema.
 *
 * 日本語
 * CLI の `--max-tool-calls` または settings.json の `model.maxToolCalls` から
 * 取った `maxToolCalls` を検証する。`validateMaxWallTimeSetting` と同様に、実行時の判定は
 * `< 0` を無制限と解釈するため、`-1` 以外の負数でも上限が通知なしに無効になる。
 * 入力時点で拒否し、どの上限でも不正な指定を明示的に検出する。
 * ここで `0` は有効で、ツール呼び出しを許可せず最初の確認で中断することを表す。
 * 0 をエラーにする実時間制限とは扱いが異なる。設定のスキーマにも記載している。
 */
export function validateMaxToolCalls(value: number): number {
  if (value === -1) return -1;
  if (!Number.isFinite(value)) {
    throw new Error(`maxToolCalls must be a finite number; got ${value}.`);
  }
  if (!Number.isInteger(value)) {
    throw new Error(
      `maxToolCalls must be an integer (or -1 for unlimited); got ${value}.`,
    );
  }
  if (value < 0) {
    throw new Error(
      `maxToolCalls must be >= 0 (or -1 for unlimited); got ${value}. Use -1 to disable, not a negative number.`,
    );
  }
  if (value > MAX_TOOL_CALLS) {
    throw new Error(
      `maxToolCalls ${value} exceeds the supported ceiling (${MAX_TOOL_CALLS}). Likely a typo — use a smaller value or -1 for unlimited.`,
    );
  }
  return value;
}

export class RunBudgetEnforcer {
  private readonly maxWallTimeSeconds: number;
  private readonly maxToolCalls: number;
  private readonly abortController: AbortController;
  private wallTimer: ReturnType<typeof setTimeout> | null = null;
  private toolCallCount = 0;
  private exceeded: BudgetExceeded | null = null;

  constructor(opts: RunBudgetOptions, abortController: AbortController) {
    this.maxWallTimeSeconds = opts.maxWallTimeSeconds ?? -1;
    this.maxToolCalls = opts.maxToolCalls ?? -1;
    this.abortController = abortController;
  }

  /**
   * Starts the wall-clock timer (if configured). Idempotent so callers
   * don't need to thread "did I already start?" state.
   *
   * 日本語
   * 設定されていれば実時間のタイマーを開始する。繰り返し呼んでも同じなので、
   * 呼び出し元が開始済みかを記録する必要はない。
   */
  start(): void {
    if (this.wallTimer !== null) return;
    if (this.maxWallTimeSeconds <= 0) return;
    this.wallTimer = setTimeout(() => {
      this.markExceeded({
        kind: 'wall-time',
        limit: this.maxWallTimeSeconds,
        observed: this.maxWallTimeSeconds,
        message: `Run aborted: wall-clock budget of ${this.maxWallTimeSeconds}s exceeded (--max-wall-time).`,
      });
    }, this.maxWallTimeSeconds * SECOND);
    // Don't keep the event loop alive solely for the timeout — once the
    // main loop exits naturally we want the process to exit too.
    //
    // 日本語
    // タイムアウトだけでイベントループを維持しない。
    // メインループが自然に終了したら、プロセスも終了できるようにする。
    (this.wallTimer as NodeJS.Timeout).unref?.();
  }

  /** Records one tool execution and enforces `maxToolCalls`. （ツール実行を 1 回記録し、`maxToolCalls` の上限を適用する。） */
  tickToolCall(): void {
    this.toolCallCount += 1;
    if (this.maxToolCalls >= 0 && this.toolCallCount > this.maxToolCalls) {
      this.markExceeded({
        kind: 'tool-calls',
        limit: this.maxToolCalls,
        observed: this.toolCallCount,
        message: `Run aborted: tool-call budget of ${this.maxToolCalls} exceeded (--max-tool-calls); observed ${this.toolCallCount}.`,
      });
    }
  }

  /**
   * Returns the budget-exceeded record if one fired, else null. The
   * non-interactive loop checks this after `abortController.signal`
   * fires to distinguish "budget abort" from "user SIGINT" so it can
   * emit a structured-error envelope with the right reason.
   *
   * 日本語
   * 上限超過が起きた場合はその記録を、起きていなければ null を返す。
   * 非対話の実行ループは `abortController.signal` が発火した後にこれを確認し、
   * 上限超過による中断とユーザーによる SIGINT を区別して、
   * 正しい理由を含む構造化エラーを出力する。
   */
  getExceeded(): BudgetExceeded | null {
    return this.exceeded;
  }

  /** Cancels the wall-clock timer. Safe to call multiple times. （実時間のタイマーを解除する。複数回呼び出してもよい。） */
  stop(): void {
    if (this.wallTimer !== null) {
      clearTimeout(this.wallTimer);
      this.wallTimer = null;
    }
  }

  private markExceeded(record: BudgetExceeded): void {
    // First fence wins — once one budget has been recorded, subsequent
    // overruns (e.g. an in-flight tool finishing after wall-time fired)
    // don't clobber the original reason.
    //
    // 日本語
    // 最初の超過を記録したら、その理由を維持する。
    // 実時間の上限を超えた後に実行中のツールが完了する場合など、
    // 後続の超過で最初の理由を上書きしない。
    if (this.exceeded !== null) return;
    // If the abort already happened from a different source (SIGINT, an
    // external `options.abortController` shared with a parent), don't
    // claim it as a budget event — otherwise the caller would emit exit
    // code 55 ("budget exceeded") when the real cause was user
    // cancellation (130).
    //
    // 日本語
    // 別の原因（SIGINT や、親と共有する外部の `options.abortController`）で
    // すでに中断された場合は、上限超過として記録しない。
    // 記録すると、実際の原因がユーザーの中断（130）でも、
    // 呼び出し元が上限超過の
    // 終了コード 55 を出してしまう。
    if (this.abortController.signal.aborted) return;
    this.exceeded = record;
    this.stop();
    this.abortController.abort();
  }
}
