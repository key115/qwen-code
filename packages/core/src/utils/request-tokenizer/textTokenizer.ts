/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 文字数ベースの簡易トークン数推定を提供する（実際のトークナイザーは使わない）。
// ASCII は 4 文字で 1 トークン、非 ASCII（日本語・絵文字など）は 1 文字 1.1 トークンとして概算する。
// 主な利用元: packages/core/src/core/openaiContentGenerator/converter.ts（思考トークン数の推定）、
// packages/core/src/utils/pdf.ts、packages/core/src/memory/import-budget.ts。
// TextTokenizer クラスは packages/core/src/index.ts から公開されている。
// 【補足】packages/node-repl/src/tokenizer.ts にも同じ推定ロジックの複製がある。
const NON_ASCII_RE = /[\u0080-\uffff]/;
// 【補足】非 ASCII 文字（U+0080 以上）が 1 文字でも含まれるかを判定する正規表現。
export const TOKEN_ESTIMATE_UNITS_PER_TOKEN = 20;
// 【補足】推定値を 1 トークン = 20 単位の整数で表すための係数（estimateTextTokenUnits 用）。

/**
 * Text tokenizer for calculating text tokens using character-based estimation.
 *
 * Uses a lightweight character-based approach that is "good enough" for
 * guardrail features like sessionTokenLimit.
 *
 * Algorithm:
 * - ASCII characters: 0.25 tokens per char (4 chars = 1 token)
 * - Non-ASCII characters: 1.1 tokens per char (conservative for CJK, emoji, etc.)
 *
 * 日本語
 * 文字数ベースの推定でテキストのトークン数を計算する。
 *
 * sessionTokenLimit のようなガードレール機能には「十分」な、軽量な文字数ベースの手法を使う。
 *
 * アルゴリズム:
 * - ASCII 文字: 1 文字あたり 0.25 トークン（4 文字 = 1 トークン）
 * - 非 ASCII 文字: 1 文字あたり 1.1 トークン（CJK や絵文字などに対して保守的＝多めに見積もる）
 * 【補足】小数は Math.ceil で切り上げる。空文字は 0。
 */
export function estimateTextTokens(text: string): number {
  if (!text || text.length === 0) {
    return 0;
  }

  if (!NON_ASCII_RE.test(text)) {
    return Math.ceil(text.length / 4);
  }

  const nonAsciiChars = countNonAsciiChars(text);
  const asciiChars = text.length - nonAsciiChars;

  return Math.ceil(asciiChars / 4 + nonAsciiChars * 1.1);
}

// 【補足】ストリーミング出力のように少しずつ足し合わせる用途向け。合計を
// TOKEN_ESTIMATE_UNITS_PER_TOKEN（20）で割るとトークン数になる。
/** Returns 20 units per token so streams can accumulate without float drift. （ストリームで値を累積しても浮動小数点の誤差が溜まらないよう、1 トークン = 20 単位の整数で返す） */
export function estimateTextTokenUnits(text: string): number {
  if (!text || text.length === 0) {
    return 0;
  }

  // Fast path: pure-ASCII text (code, English prose). A single regex scan
  // uses V8's optimized string search instead of a per-character JS loop.
  //
  // 日本語
  // 高速経路: 純粋な ASCII テキスト（コードや英文）。正規表現で 1 回走査するほうが、
  // JS で 1 文字ずつループするより V8 の最適化された文字列検索を使えるので速い。
  if (!NON_ASCII_RE.test(text)) {
    return text.length * 5;
  }

  const nonAsciiChars = countNonAsciiChars(text);
  const asciiChars = text.length - nonAsciiChars;

  // 5 = 20 / 4; 22 = 20 * 1.1. Keep in sync with estimateTextTokens(). （5 = 20 / 4、22 = 20 * 1.1。estimateTextTokens() と値を揃えておくこと）
  return asciiChars * 5 + nonAsciiChars * 22;
}

// 【補足】UTF-16 のコード単位で 128 以上のものを数える。サロゲートペア（絵文字など）は 2 として数えられる。
function countNonAsciiChars(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 128) {
      count++;
    }
  }
  return count;
}

// 【補足】トークン数推定をクラスとして包んだもの。非同期 API の形をしているが中身は同期計算。
// packages/core/src/index.ts から公開され、外部（SDK 利用側など）から使われる想定【推測】。
export class TextTokenizer {
  /**
   * Calculate tokens for text content
   *
   * 日本語
   * テキストのトークン数を計算する。
   *
   * @param text - The text to estimate tokens for （推定対象のテキスト）
   * @returns The estimated token count （推定トークン数）
   */
  async calculateTokens(text: string): Promise<number> {
    return this.calculateTokensSync(text);
  }

  /**
   * Calculate tokens for multiple text strings
   *
   * 日本語
   * 複数テキストのトークン数をまとめて計算する。
   *
   * @param texts - Array of text strings to estimate tokens for （推定対象のテキスト配列）
   * @returns Array of token counts corresponding to each input text （各入力テキストに対応するトークン数の配列）
   */
  async calculateTokensBatch(texts: string[]): Promise<number[]> {
    return texts.map((text) => this.calculateTokensSync(text));
  }

  private calculateTokensSync(text: string): number {
    return estimateTextTokens(text);
  }
}
