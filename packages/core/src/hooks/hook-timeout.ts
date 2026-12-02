/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createDebugLogger,
  isDebugLogFileEnabled,
} from '../utils/debugLogger.js';
import { sessionIdContext } from '../utils/sessionIdContext.js';
import { HookType } from './types.js';

const debugLogger = createDebugLogger('HOOK_TIMEOUT');

// 【補足】このファイルの役割: フックの種類（command / http / prompt / function）ごとのタイムアウト既定値と、
// 設定ファイルの `timeout` 値の解釈（秒/旧来のミリ秒の判別、不正値の扱い）をまとめる。
// 主な呼び出し元: packages/core/src/hooks/hookRunner.ts（resolveCommandHookTimeoutMs でコマンドフックのタイマー値を決定）、
// packages/cli/src/serve/managed-extension-hook.ts、functionHookRunner.ts（DEFAULT_FUNCTION_HOOK_TIMEOUT_MS）。
// describeHookTimeout は「実際に各ランナーがどう扱うか」を表示用に説明する純粋関数（hooks/index.ts から公開）。
// 注意点: 単位がフック種別で異なる（function だけミリ秒、他は秒）。また互換性のため、コマンドフックで 1000 以上の値は
// 旧形式のミリ秒として読む。

/** Default timeout for a command hook, in seconds. （コマンドフックの既定タイムアウト（秒）） */
export const DEFAULT_COMMAND_HOOK_TIMEOUT_SECONDS = 60;

/** Default timeout for an HTTP hook, in seconds. （HTTP フックの既定タイムアウト（秒）） */
export const DEFAULT_HTTP_HOOK_TIMEOUT_SECONDS = 600;

/** Default timeout for a prompt hook, in seconds. （プロンプトフックの既定タイムアウト（秒）） */
export const DEFAULT_PROMPT_HOOK_TIMEOUT_SECONDS = 30;

/**
 * Default timeout for a function hook, in MILLISECONDS: SDK-registered
 * function hooks keep milliseconds, unlike the other hook types.
 *
 * 日本語
 * 関数フックの既定タイムアウト（単位は「ミリ秒」）: SDK から登録される関数フックは、他のフック種別と違い
 * ミリ秒のままにしている。
 */
export const DEFAULT_FUNCTION_HOOK_TIMEOUT_MS = 5000;

/**
 * Command hook timeouts used to be read as milliseconds. A configured value at
 * or above this threshold is still read that way so existing settings keep
 * their meaning: sub-second millisecond values were never usable for a
 * spawned process, and second values this large are rare.
 *
 * 日本語
 * コマンドフックのタイムアウトは以前ミリ秒として読まれていた。既存の設定の意味を保つため、
 * このしきい値以上の値は今もミリ秒として読む: 1 秒未満のミリ秒値は起動したプロセスには実用にならなかったし、
 * これほど大きな秒数（1000 秒 ≒ 17 分）が設定されることはまれだから。
 * 【補足】例: timeout: 30 → 30 秒、timeout: 5000 → 5000ms（5 秒）として扱う。
 */
export const LEGACY_MILLISECOND_TIMEOUT_THRESHOLD = 1000;

// 【補足】警告済みのキー（セッション ID + フック + 値）の集合。同じ警告を何度もログに出さないためのもの。
const warnedHookTimeouts = new Set<string>();

/** True when a command hook `timeout` is still read as legacy milliseconds. （コマンドフックの `timeout` が旧来のミリ秒として読まれる場合に true） */
export function isLegacyMillisecondHookTimeout(timeout: number): boolean {
  return (
    Number.isFinite(timeout) && timeout >= LEGACY_MILLISECOND_TIMEOUT_THRESHOLD
  );
}

/** Describes a legacy millisecond timeout and how to rewrite it in seconds. （旧来のミリ秒タイムアウトの説明と、秒での書き直し方を示すメッセージを作る） */
export function formatLegacyHookTimeoutWarning(
  timeout: number,
  hookLabel: string,
): string {
  const seconds = timeout / 1000;
  const advice =
    seconds >= LEGACY_MILLISECOND_TIMEOUT_THRESHOLD
      ? `A timeout this long cannot be written in seconds while the old form is supported, so leave it as ${timeout}.`
      : `Set it to ${seconds} to keep this timeout. If you meant ${timeout} seconds, set it to ${timeout * 1000}.`;
  return (
    `Hook "${hookLabel}" sets timeout ${timeout}, which is read as ${timeout}ms: ` +
    `hook timeouts are in seconds, and values of ${LEGACY_MILLISECOND_TIMEOUT_THRESHOLD} or more keep their old millisecond meaning. ` +
    advice
  );
}

// 【補足】ログ表示用に設定値を文字列化する。数値以外（文字列やオブジェクト）は JSON 形式で表示し、失敗したら String()。
function describeConfiguredTimeout(timeout: unknown): string {
  if (typeof timeout === 'number') {
    return String(timeout);
  }
  try {
    return JSON.stringify(timeout) ?? String(timeout);
  } catch {
    return String(timeout);
  }
}

/** Describes a configured timeout that cannot be used, and the default used instead. （使えない設定値のタイムアウトと、代わりに使う既定値を説明するメッセージを作る） */
export function formatUnusableHookTimeoutWarning(
  timeout: unknown,
  hookLabel: string,
): string {
  return (
    `Hook "${hookLabel}" sets timeout ${describeConfiguredTimeout(timeout)}, which is not a positive number of seconds, ` +
    `so the default of ${DEFAULT_COMMAND_HOOK_TIMEOUT_SECONDS} seconds is used instead.`
  );
}

/**
 * Writes a timeout warning once per session, hook and configured value. The
 * key is recorded only when the warning can actually be written, so a hook
 * first resolved while debug logging is off is still named once it is on.
 *
 * 日本語
 * タイムアウトの警告を、セッション・フック・設定値の組ごとに 1 回だけ出力する。キーを記録するのは
 * 実際に警告を書き込めるときだけなので、デバッグログが無効な間に最初に解決されたフックも、
 * 有効になった後にはきちんと警告される。
 * 【補足】message を関数（() => string）で受け取るのは、ログが無効なときに文字列組み立てのコストを払わないため（遅延評価）。
 * `\0`（NUL 文字）はキーの区切り文字で、通常の文字列に現れないため衝突しにくい。
 */
function warnOnce(key: string, message: () => string): void {
  const sessionKey = `${sessionIdContext.getStore() ?? ''}\0${key}`;
  if (warnedHookTimeouts.has(sessionKey)) {
    return;
  }
  if (!isDebugLogFileEnabled() || !debugLogger.isEnabled()) {
    return;
  }
  warnedHookTimeouts.add(sessionKey);
  debugLogger.warn(message());
}

/**
 * Forgets which timeouts were already warned about. Only for tests; the
 * runtime relies on the one-warning-per-hook deduplication.
 *
 * 日本語
 * どのタイムアウトについて警告済みかを忘れる。テスト専用。実行時は「フックごとに警告 1 回」の重複排除に依存している。
 */
export function resetLegacyTimeoutWarnings(): void {
  warnedHookTimeouts.clear();
}

/**
 * How a hook's timer delay was decided.
 * - `configured`: the configured value, converted to milliseconds.
 * - `legacy-milliseconds`: a command hook value read in the old millisecond
 *   form (see {@link LEGACY_MILLISECOND_TIMEOUT_THRESHOLD}).
 * - `default`: the hook type's default.
 * - `unusable`: the configured value was used, but the runtime cannot honour
 *   it as written: the timer fires after 1 ms, or no timer is installed.
 *
 * 日本語
 * フックのタイマー遅延がどう決まったか。
 * - `configured`: 設定値をミリ秒に変換したもの。
 * - `legacy-milliseconds`: 旧来のミリ秒形式として読んだコマンドフックの値（{@link LEGACY_MILLISECOND_TIMEOUT_THRESHOLD} 参照）。
 * - `default`: フック種別の既定値。
 * - `unusable`: 設定値は使われたが、実行環境が書かれたとおりに扱えない: タイマーが 1ms 後に発火するか、タイマーが設置されない。
 */
export type HookTimeoutSource =
  | 'configured'
  | 'legacy-milliseconds'
  | 'default'
  | 'unusable';

// 【補足】describeHookTimeout の戻り値: ランナーが実際に使うタイムアウトの説明。
export interface HookTimeoutDescription {
  /**
   * The delay, in milliseconds, of the timer the runner installs, or `null`
   * when it installs none and the hook can run unbounded.
   *
   * 日本語
   * ランナーが設置するタイマーの遅延（ミリ秒）。タイマーを設置せず、フックが無制限に実行されうる場合は `null`。
   */
  timeoutMs: number | null;
  source: HookTimeoutSource;
  /** A value was configured, and the hook type's default replaced it. （値が設定されていたが、フック種別の既定値で置き換えられた） */
  ignoredConfiguredValue: boolean;
}

/**
 * Node runs a timer whose delay is not between 1 ms and 2^31 - 1 ms (zero,
 * negative, NaN, below one, or too large for a 32-bit signed integer) after
 * 1 ms instead.
 *
 * 日本語
 * Node.js は、遅延が 1ms〜2^31-1ms の範囲外（0、負数、NaN、1 未満、32bit 符号付き整数に収まらない大きさ）のタイマーを、
 * 代わりに 1ms 後に実行する。
 * 【補足】つまり約 24.8 日を超えるタイムアウトを設定すると、逆に即座にタイムアウトしてしまう。その状況を 'unusable' として検出する。
 */
const MIN_TIMER_DELAY_MS = 1;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

// 【補足】遅延が Node.js のタイマーで有効な範囲なら そのまま、範囲外なら「1ms で発火する unusable」として説明する。
function describeTimerDelay(
  delayMs: number,
  source: 'configured' | 'legacy-milliseconds' = 'configured',
): HookTimeoutDescription {
  return delayMs >= MIN_TIMER_DELAY_MS && delayMs <= MAX_TIMER_DELAY_MS
    ? { timeoutMs: delayMs, source, ignoredConfiguredValue: false }
    : {
        timeoutMs: MIN_TIMER_DELAY_MS,
        source: 'unusable',
        ignoredConfiguredValue: false,
      };
}

// 【補足】既定値を使う場合の説明。何か値が設定されていた（undefined でない）なら ignoredConfiguredValue を true にする。
function defaultTimeout(
  timeoutMs: number,
  timeout: unknown,
): HookTimeoutDescription {
  return {
    timeoutMs,
    source: 'default',
    ignoredConfiguredValue: timeout !== undefined,
  };
}

/**
 * The command runner's reading of `timeout`, before Node's timer adjusts it.
 * Shared by {@link resolveCommandHookTimeoutMs} and
 * {@link describeHookTimeout} so the two cannot drift.
 *
 * 日本語
 * コマンドランナーによる `timeout` の解釈（Node.js のタイマーが調整する前の値）。
 * {@link resolveCommandHookTimeoutMs} と {@link describeHookTimeout} で共有し、両者の解釈がずれないようにしている。
 * 【補足】`Exclude<HookTimeoutSource, 'unusable'>` はユニオン型から 'unusable' を除いた型。
 * 判定順: 未設定 → 既定値 / 数値に変換できない・0 以下 → 既定値（設定無視）/ 1000 以上 → 旧来のミリ秒 / それ以外 → 秒 × 1000。
 */
function readCommandHookTimeout(timeout: unknown): {
  timeoutMs: number;
  source: Exclude<HookTimeoutSource, 'unusable'>;
  ignoredConfiguredValue: boolean;
} {
  if (timeout === undefined) {
    return {
      timeoutMs: DEFAULT_COMMAND_HOOK_TIMEOUT_SECONDS * 1000,
      source: 'default',
      ignoredConfiguredValue: false,
    };
  }
  // Settings files are not type-checked, so a numeric string such as
  // "60000" can arrive here. The timer used to coerce it, so keep honouring
  // it rather than silently replacing it with the default.
  //
  // 日本語
  // 設定ファイルは型検査されないので、"60000" のような数値文字列がここに届くことがある。
  // 以前はタイマーがそれを数値に変換していたので、黙って既定値に置き換えず、引き続きその値を尊重する。
  const value =
    typeof timeout === 'string' && timeout.trim() !== ''
      ? Number(timeout)
      : timeout;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return {
      timeoutMs: DEFAULT_COMMAND_HOOK_TIMEOUT_SECONDS * 1000,
      source: 'default',
      ignoredConfiguredValue: true,
    };
  }
  if (isLegacyMillisecondHookTimeout(value)) {
    return {
      timeoutMs: value,
      source: 'legacy-milliseconds',
      ignoredConfiguredValue: false,
    };
  }
  return {
    timeoutMs: value * 1000,
    source: 'configured',
    ignoredConfiguredValue: false,
  };
}

/**
 * Resolves a command hook's configured `timeout`, in seconds, to milliseconds.
 * A missing value uses the default; an unusable one also uses the default and
 * is named in the debug log.
 *
 * 日本語
 * コマンドフックに設定された `timeout`（秒）をミリ秒に解決する。
 * 値が無ければ既定値を使い、使えない値の場合も既定値を使ってデバッグログにその旨を記録する。
 * 【補足】旧来のミリ秒として読んだ場合も、秒での書き方を案内する警告をデバッグログに 1 回だけ出す。
 * 呼び出し元: hookRunner.ts（コマンドフック実行時）、cli の serve/managed-extension-hook.ts。
 */
export function resolveCommandHookTimeoutMs(
  timeout: unknown,
  hookLabel: string,
): number {
  const resolved = readCommandHookTimeout(timeout);
  if (resolved.ignoredConfiguredValue) {
    warnOnce(
      `unusable\0${hookLabel}\0${describeConfiguredTimeout(timeout)}`,
      () => formatUnusableHookTimeoutWarning(timeout, hookLabel),
    );
  } else if (resolved.source === 'legacy-milliseconds') {
    warnOnce(`legacy\0${hookLabel}\0${resolved.timeoutMs}`, () =>
      formatLegacyHookTimeoutWarning(resolved.timeoutMs, hookLabel),
    );
  }
  return resolved.timeoutMs;
}

/**
 * What a hook runner really does with a configured `timeout`, for display.
 * Pure: no logging, no warnings, no clock. It mirrors each runner:
 * - command: {@link resolveCommandHookTimeoutMs}, then a timer. Command hooks
 *   on MessageDisplay, StopFailure and SessionDelete run detached and install
 *   no timer, and async command hooks are checked by polling, where a delay
 *   above the timer limit is honoured; this still describes the timer.
 * - http: a falsy value uses the default; otherwise `timeout * 1000` goes to
 *   `combineAbortSignals`, which installs no timer unless it is above zero.
 * - prompt: `(timeout ?? default) * 1000` goes straight to `setTimeout`.
 * - function: `timeout ?? default`, in milliseconds, goes straight to
 *   `setTimeout`.
 *
 * 日本語
 * 設定された `timeout` を、フックランナーが実際にどう扱うかを表示用に説明する。
 * 純粋関数: ログ出力も警告も時計の参照もしない。各ランナーの挙動をそのまま写している:
 * - command: {@link resolveCommandHookTimeoutMs} の後にタイマー。MessageDisplay・StopFailure・SessionDelete の
 *   コマンドフックは切り離して（detached）実行されタイマーを設置しない。また非同期コマンドフックはポーリングで確認され、
 *   タイマーの上限を超える遅延も尊重される。それでもここではタイマーとして説明する。
 * - http: 偽値（0、空文字、undefined 等）なら既定値。それ以外は `timeout * 1000` を `combineAbortSignals` に渡し、
 *   0 より大きい場合にのみタイマーが設置される。
 * - prompt: `(timeout ?? default) * 1000` をそのまま `setTimeout` に渡す。
 * - function: `timeout ?? default`（ミリ秒）をそのまま `setTimeout` に渡す。
 * 【補足】default 節の `const exhaustive: never = hookType;` は網羅性チェックの定石。HookType に新しい値が
 * 追加されて case が漏れると、ここでコンパイルエラーになる。
 */
export function describeHookTimeout(
  hookType: HookType,
  timeout: unknown,
): HookTimeoutDescription {
  switch (hookType) {
    case HookType.Command: {
      const resolved = readCommandHookTimeout(timeout);
      return resolved.source === 'default'
        ? resolved
        : describeTimerDelay(resolved.timeoutMs, resolved.source);
    }
    case HookType.Http: {
      if (!timeout) {
        return defaultTimeout(
          DEFAULT_HTTP_HOOK_TIMEOUT_SECONDS * 1000,
          timeout,
        );
      }
      const delayMs = Number(timeout) * 1000;
      if (!(delayMs > 0)) {
        return {
          timeoutMs: null,
          source: 'unusable',
          ignoredConfiguredValue: false,
        };
      }
      return describeTimerDelay(delayMs);
    }
    case HookType.Prompt:
      return timeout === undefined || timeout === null
        ? defaultTimeout(DEFAULT_PROMPT_HOOK_TIMEOUT_SECONDS * 1000, timeout)
        : describeTimerDelay(Number(timeout) * 1000);
    case HookType.Function:
      return timeout === undefined || timeout === null
        ? defaultTimeout(DEFAULT_FUNCTION_HOOK_TIMEOUT_MS, timeout)
        : describeTimerDelay(Number(timeout));
    default: {
      const exhaustive: never = hookType;
      return exhaustive;
    }
  }
}
