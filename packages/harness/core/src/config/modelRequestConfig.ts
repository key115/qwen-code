/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャットモデル（LLM）へのリクエストの再試行回数の既定値と、
// 設定値の正規化関数を提供する。packages/harness/core/src/config/config.ts が
// 設定の maxAttempts 相当の値を読むときに normalizeMaxAttempts() を通す。
// 「retries（再試行回数）」と「attempts（初回を含む試行回数）」の違いに注意:
// 再試行 4 回 = 試行 5 回。

export const DEFAULT_CHAT_MODEL_MAX_RETRIES = 4;
export const DEFAULT_CHAT_MODEL_MAX_ATTEMPTS =
  DEFAULT_CHAT_MODEL_MAX_RETRIES + 1;

/**
 * Normalize a configured max-attempts value to a positive safe integer,
 * falling back to the default for non-finite input. One attempt means "do not
 * retry"; a non-positive numeric setting must not silently expand into the
 * default and amplify traffic. There is no product-level retry ceiling; the
 * safe-integer bound only prevents a counter that can no longer advance.
 *
 * 日本語
 * 設定された最大試行回数を正の安全な整数（safe integer）に正規化する。
 * 数値でない・有限でない入力（NaN, Infinity など）は既定値にフォールバックする。
 * 1 回は「再試行しない」を意味する。0 以下の数値設定が黙って既定値に化けて
 * トラフィックを増やしてはならない（だから 0 以下は既定値ではなく 1 に丸める）。
 * 製品として再試行回数の上限は設けていない。安全な整数の上限は、
 * カウンタがそれ以上増やせなくなる事態を防ぐためだけのもの。
 *
 * 【補足】具体例: undefined → 5（既定）, "3"（文字列）→ 5, 0 → 1, -2 → 1,
 * 3.7 → 3（Math.trunc で小数切り捨て）, 1e20 → Number.MAX_SAFE_INTEGER。
 * 引数型 unknown は Java の Object に近く、typeof で絞り込んでから使う必要がある。
 */
export function normalizeMaxAttempts(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_CHAT_MODEL_MAX_ATTEMPTS;
  }
  return Math.min(Math.max(1, Math.trunc(value)), Number.MAX_SAFE_INTEGER);
}
