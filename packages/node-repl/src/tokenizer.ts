/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Lightweight, dependency-free character-based token estimator. Standalone port
 * of qwen-code core's request-tokenizer, used only for the ~10k-token output
 * guardrail — it is a heuristic, not an exact tokenizer, and needs no wasm,
 * model, or network.
 *
 * Units are integers = tokens * 20, so estimates can be accumulated across
 * streamed chunks without float drift.
 *
 * 日本語
 * 依存ライブラリを持たない、文字数ベースの軽量トークン推定器。qwen-code core の
 * request-tokenizer を単体で移植したもので、約 1 万トークンの出力上限ガード（guardrail）にのみ使う。
 * 正確なトークナイザではなくヒューリスティック（経験則）であり、wasm・モデル・ネットワークを必要としない。
 *
 * 単位は「トークン数 × 20」の整数とする。これによりストリーミングで分割されたチャンクの
 * 推定値を足し合わせても浮動小数点の誤差（float drift）が生じない。
 * 【補足】利用元: packages/node-repl/src/output-adapter.ts（REPL 出力を LLM に返す前の切り詰め処理）。
 * TOKEN_ESTIMATE_UNITS_PER_TOKEN で割るとおおよそのトークン数になる。
 */
export const TOKEN_ESTIMATE_UNITS_PER_TOKEN = 20;

// 【補足】文字コードが 0x80 以上（ASCII 以外）の UTF-16 コード単位を数える。
// サロゲートペア（絵文字など）は 2 として数えられるが、推定用途なので許容している。
function countNonAsciiChars(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 0x80) count++;
  }
  return count;
}

/**
 * Estimates token *units* (tokens * 20) for a string.
 * - Pure ASCII (code, English): ~4 chars/token  -> chars * 5.
 * - Non-ASCII (CJK etc.): ~1.1 tokens/char       -> chars * 22.
 *
 * 日本語
 * 文字列のトークン「単位」（トークン数 × 20）を推定する。
 * - 純粋な ASCII（コード、英語）: 約 4 文字/トークン → 文字数 × 5
 * - 非 ASCII（日本語・中国語などの CJK）: 約 1.1 トークン/文字 → 文字数 × 22
 */
export function estimateTextTokenUnits(text: string): number {
  if (!text || text.length === 0) return 0;
  const nonAsciiChars = countNonAsciiChars(text);
  if (nonAsciiChars === 0) {
    return text.length * 5; // 5 = 20 / 4 （20 単位 ÷ 4 文字）
  }
  const asciiChars = text.length - nonAsciiChars;
  // 5 = 20 / 4; 22 = 20 * 1.1.
  // （ASCII は 20÷4=5 単位/文字、非 ASCII は 20×1.1=22 単位/文字）
  return asciiChars * 5 + nonAsciiChars * 22;
}
