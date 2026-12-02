/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（qwen serve）がセッションを復元（restore / load）する際の
// タイムアウト予算（ミリ秒）を決め、復元関連のエラー応答に付ける Retry-After 秒数を算出する。
// 主な呼び出し元:
// - packages/cli/src/serve/server.ts / run-qwen-serve.ts の resolveSessionRestoreTimeoutMs()
//   （起動オプションから予算を一度だけ確定し、acp-session-bridge へ渡す）
// - packages/cli/src/serve/server/error-response.ts と acp-http/dispatch.ts の
//   restoreRetryAfterSeconds()（HTTP 504 / 503 等に Retry-After ヘッダーを付ける）
// パッケージ外からは `@qwen-code/acp-bridge/sessionRestoreTimeout` というサブパス export で参照される。

// 【補足】既定の復元予算は 60 秒。上限 2_147_483_647 は 2^31-1 で、Node.js の setTimeout が
// 扱える最大遅延（これを超えると 1ms 扱いになり即時発火してしまう）に合わせた値。
// 数値リテラル中の `_` は Java と同じく桁区切りで、値には影響しない。
export const DEFAULT_SESSION_RESTORE_TIMEOUT_MS = 60_000;
export const MAX_SESSION_RESTORE_TIMEOUT_MS = 2_147_483_647;

/** Floor for any restore-related retry hint, matching `session_limit_exceeded`. （復元関連の再試行ヒントの下限。`session_limit_exceeded` エラーと同じ値に揃えている） */
export const MIN_RESTORE_RETRY_AFTER_SECONDS = 5;
/** Ceiling, so a very long configured budget cannot advertise an absurd wait. （上限。非常に長い予算が設定されていても、非現実的な待ち時間をクライアントに通知しないようにする） */
export const MAX_RESTORE_RETRY_AFTER_SECONDS = 120;

/**
 * Retry hint, in seconds, for a state that persists for about one restore
 * budget: the fence behind an abandoned restore, the 504 that created it, and
 * the quarantine that can follow. All three outlive the ordinary 5-second
 * cadence, and advertising 5 there is a tight loop against a state the client
 * cannot clear. Clamped at both ends — see the design doc, which documents the
 * clamp rather than just the budget.
 *
 * 日本語
 * 復元予算 1 回分ほど持続する状態に対する再試行ヒント（秒）。対象は次の 3 つ:
 * 放棄された復元の背後に残るフェンス（fence、後続の操作を締め出す仕切り）、それを生んだ 504 応答、
 * そしてその後に続きうる隔離（quarantine）。いずれも通常の 5 秒間隔より長く続くため、
 * そこで 5 秒を通知するとクライアントが解消できない状態に対して短い間隔で叩き続ける
 * タイトループ（tight loop）になってしまう。両端でクランプ（clamp、範囲内に丸める）する。
 * 設計ドキュメントは予算そのものではなく、このクランプ後の値を記載している。
 *
 * 【補足】計算例: 60_000ms → 60 秒、2_000ms → 下限の 5 秒、600_000ms → 上限の 120 秒。
 * Math.ceil で切り上げるので 1_500ms は 2 秒→下限 5 秒になる。
 */
export function restoreRetryAfterSeconds(timeoutMs: number): number {
  return Math.min(
    MAX_RESTORE_RETRY_AFTER_SECONDS,
    Math.max(MIN_RESTORE_RETRY_AFTER_SECONDS, Math.ceil(timeoutMs / 1000)),
  );
}

// 【補足】resolveSessionRestoreTimeoutMs() の入力。`?:` はオプショナルプロパティで、
// 未指定なら値は undefined になる（Java の null 許容フィールドに近いが、キー自体が無くてもよい）。
// serve コマンドの起動オプション（packages/cli/src/serve/server.ts の opts 等）がそのまま渡される。
export interface SessionRestoreTimeoutOptions {
  sessionRestoreTimeoutMs?: number;
  initializeTimeoutMs?: number;
}

// 【補足】タイムアウト値の検証。NaN・Infinity・小数・0 以下・setTimeout 上限超えを拒否し、
// 不正なら TypeError を投げて起動を止める（不正値で黙って動くと、即時タイムアウト等の
// 分かりにくい障害になるため）。
function assertValidTimeoutMs(field: string, timeoutMs: number): void {
  if (
    !Number.isFinite(timeoutMs) ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > MAX_SESSION_RESTORE_TIMEOUT_MS
  ) {
    throw new TypeError(
      `Invalid ${field}: ${timeoutMs}. Must be a positive integer no greater than ${MAX_SESSION_RESTORE_TIMEOUT_MS}.`,
    );
  }
}

// 【補足】実際に使う復元予算（ミリ秒）を決める。優先順位は次のとおり:
// 1. sessionRestoreTimeoutMs が明示されていればそれを検証してそのまま使う。
// 2. なければ initializeTimeoutMs（子プロセス起動時の initialize 予算）を検証し、
//    既定値 60 秒との大きい方を使う（引き上げのみ可、引き下げ不可）。
// 3. どちらもなければ既定値 60 秒。
// `!== undefined` で判定しているので、0 を渡した場合も「指定あり」として検証され、エラーになる。
export function resolveSessionRestoreTimeoutMs(
  opts: SessionRestoreTimeoutOptions,
): number {
  if (opts.sessionRestoreTimeoutMs !== undefined) {
    assertValidTimeoutMs(
      'sessionRestoreTimeoutMs',
      opts.sessionRestoreTimeoutMs,
    );
    return opts.sessionRestoreTimeoutMs;
  }
  if (opts.initializeTimeoutMs !== undefined) {
    assertValidTimeoutMs('initializeTimeoutMs', opts.initializeTimeoutMs);
    // A startup budget may RAISE the restore budget but never lower it. The
    // two measure different work — a strict child-initialize check must not
    // silently reimpose the sub-default restore deadline that #8678 was
    // filed against.
    // 日本語
    // 起動予算（initializeTimeoutMs）は復元予算を「引き上げる」ことはあっても「引き下げる」ことはない。
    // 2 つは別の作業を測っている。子プロセスの initialize を厳しく確認する設定が、
    // Issue #8678 で問題になった「既定値より短い復元期限」を黙って再び課してはならない。
    return Math.max(
      opts.initializeTimeoutMs,
      DEFAULT_SESSION_RESTORE_TIMEOUT_MS,
    );
  }
  return DEFAULT_SESSION_RESTORE_TIMEOUT_MS;
}
