/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルの最大出力トークン数（max output tokens）を、設定値やカタログ値から
// 安全に決める小さなユーティリティ。core/src/index.ts から再エクスポートされ、モデル設定の解決時に使われる【推測】。

/** Default model output limit when no valid positive value is available. （有効な正の値が得られないときに使う、モデル出力上限の既定値） */
export const DEFAULT_MAX_OUTPUT_TOKENS = 32_000;

/** Preserve a positive safe-integer limit; otherwise use the shared default. （正の安全な整数ならその値を保ち、それ以外は共通の既定値を使う） */
// 【補足】数値または数値文字列（例: "8192"）を受け付ける。空文字・小数・負数・NaN・巨大すぎる値
// （Number.isSafeInteger で弾く。2^53-1 超）はすべて DEFAULT_MAX_OUTPUT_TOKENS（32000）になる。
// 三項演算子のネストで「型ごとの数値化」を 1 式で書いている。
export function resolveMaxOutputTokens(value: unknown): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim().length > 0
        ? Number(value)
        : Number.NaN;
  return Number.isSafeInteger(parsed) && parsed > 0
    ? parsed
    : DEFAULT_MAX_OUTPUT_TOKENS;
}
