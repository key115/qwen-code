/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Resolve the effective per-prompt wallclock from the server flag +
 * an optional request body override. Returns `undefined` when no
 * deadline applies. The request override may SHORTEN the deadline but
 * never EXTEND it — operators stay the upper bound.
 *
 * 日本語
 * サーバーフラグとリクエストボディの任意の上書き値から、プロンプト 1 回あたりの
 * 実時間（wallclock）上限を決める。期限が適用されない場合は `undefined` を返す。
 * リクエスト側の上書きは期限を「短く」はできるが「延ばす」ことはできない
 * — 運用者（オペレーター）の設定が常に上限となる。
 *
 * 【補足】このファイルの役割: daemon（qwen serve）の 1 プロンプト実行時間の上限値を
 * 計算する純粋関数だけを持つ。packages/cli/src/serve/routes/session-prompt-admission.ts の
 * プロンプト受付処理から呼ばれ、packages/cli/src/serve/server.ts からも再エクスポートされている。
 * 【補足】判定順序:
 *   1. サーバー設定が未指定・非有限（NaN/Infinity）・0 以下なら「期限なし」(undefined)。
 *   2. リクエスト値が未指定・不正値なら、サーバー値をそのまま使う。
 *   3. 両方有効なら小さい方（Math.min）を採用し、クライアントが上限を超えられないようにする。
 */
export function resolvePromptDeadlineMs(
  serverMs: number | undefined,
  requestMs: number | undefined,
): number | undefined {
  if (serverMs === undefined || !Number.isFinite(serverMs) || serverMs <= 0) {
    return undefined;
  }
  if (
    requestMs === undefined ||
    !Number.isFinite(requestMs) ||
    requestMs <= 0
  ) {
    return serverMs;
  }
  return Math.min(serverMs, requestMs);
}
