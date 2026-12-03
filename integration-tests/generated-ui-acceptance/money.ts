/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Money helpers for the acceptance checks. Every comparison happens in integer
 * cents so floating-point rounding in a generated view cannot hide or invent a
 * lost cent.
 *
 * 日本語
 * 受け入れチェック用の金額ヘルパー。比較はすべて整数のセント（分）単位で行うので、
 * 生成ビュー内の浮動小数点の丸め誤差が、失われた 1 セントを隠したり、存在しない 1 セントを作り出したりできない。
 *
 * 【補足】このファイルの役割: cases.ts のチェック（分账の合計保存、比較器の支払額など）と fixtures.ts の
 * 期待値計算から使われる。画面の文字列（"¥1,234.50" や全角数字など）を整数セントへ変換する
 * パーサーと、セント単位の書式化・丸め・按分を提供する。
 */

// 【補足】金額テキストを正規化する:
//   1. 全角数字（U+FF10〜FF19）を半角に（文字コードから 0xFEE0 を引く）
//   2. 全角ピリオド（U+FF0E）を '.' に
//   3. マイナス記号（U+2212）・全角ハイフン（U+FF0D）を '-' に
//   4. "-¥12" や "-CNY 12" のような「符号 + 通貨記号」を "-12" に（\p{Sc} は Unicode の通貨記号クラス、u フラグが必要）
function normalizeMoneyText(text: string): string {
  return text
    .replace(/[\uFF10-\uFF19]/g, (digit) =>
      String.fromCharCode(digit.charCodeAt(0) - 0xfee0),
    )
    .replace(/\uFF0E/g, '.')
    .replace(/[\u2212\uFF0D]/g, '-')
    .replace(/-(?:\p{Sc}|CNY|RMB)\s*(?=\d)/gu, '-');
}

// 【補足】"10%" や全角 "10％" のようなパーセント表記を空白に置き換え、金額として読まれないようにする。
function withoutPercentages(text: string): string {
  return text.replace(/-?\d+(?:\.\d+)?\s*[%\uFF05]/g, ' ');
}

// 【補足】桁区切りとして認める文字: 半角/全角カンマ、ノーブレークスペース（U+00A0）、
// 狭いノーブレークスペース（U+202F）、細いスペース（U+2009）。通常の空白は含めない。
// AMOUNT は「3 桁区切りの数」または「区切りなしの数」に任意の小数部が付いたものにマッチする。
const GROUP_SEPARATORS = /[,\uFF0C\u00A0\u202F\u2009]/g;
const AMOUNT =
  /-?(?:\d{1,3}(?:[,\uFF0C\u00A0\u202F\u2009]\d{3})+(?!\d)|\d+)(?:\.\d+)?/g;

/**
 * Reads every money amount in a text, tolerating currency symbols and codes,
 * thousands separators and full-width digits. Returns integer cents.
 *
 * Thousands separators are commas (ASCII or full-width) and the no-break
 * spaces number formatting uses. A plain space is not one: `Person 1 137.84`
 * is a label and an amount, not 1137.84. Percentages are not amounts.
 *
 * 日本語
 * テキスト中の金額をすべて読み取る。通貨記号・通貨コード、桁区切り、全角数字を許容し、整数セントで返す。
 *
 * 桁区切りは（半角または全角の）カンマと、数値書式が使うノーブレークスペース類。通常の空白は桁区切りではない:
 * `Person 1 137.84` はラベルと金額であって、1137.84 ではない。パーセントは金額ではない。
 */
export function parseAmounts(text: string): number[] {
  const normalized = withoutPercentages(normalizeMoneyText(text));
  const amounts: number[] = [];
  // Read amounts left to right, so a comma after a fraction ends the amount:
  // `91.20,156.00` is two amounts, not 91.20156.
  // 金額は左から右へ読むので、小数部の後のカンマはその金額の終わりになる:
  // `91.20,156.00` は 91.20156 ではなく 2 つの金額。
  for (const match of normalized.matchAll(AMOUNT)) {
    const value = Number(match[0].replace(GROUP_SEPARATORS, ''));
    if (Number.isFinite(value)) amounts.push(Math.round(value * 100));
  }
  return amounts;
}

/** The single amount in a text, or `undefined` when there is not exactly one. （テキスト中の唯一の金額。ちょうど 1 つでなければ `undefined`。） */
export function parseSingleAmount(text: string): number | undefined {
  const amounts = parseAmounts(text);
  return amounts.length === 1 ? amounts[0] : undefined;
}

/** The last amount in a text, for labels such as "Person 3: 137.84". （テキスト中の最後の金額。"Person 3: 137.84" のようなラベル付きの行向け。） */
export function parseLastAmount(text: string): number | undefined {
  const amounts = parseAmounts(text);
  return amounts.length ? amounts[amounts.length - 1] : undefined;
}

/**
 * One person's share in a row that may also hold a label, a percentage or a
 * total: the first amount written with a fraction ("Person 3: 137.84 of
 * 964.85" gives 137.84), otherwise the last amount ("Person 1: 154").
 *
 * 日本語
 * ラベル・パーセント・合計も含みうる行から、1 人分の負担額を取り出す: 小数部付きで書かれた最初の金額
 * （"Person 3: 137.84 of 964.85" なら 137.84）、それが無ければ最後の金額（"Person 1: 154"）。
 */
export function parseShareAmount(text: string): number | undefined {
  const normalized = withoutPercentages(normalizeMoneyText(text));
  const fractional = [
    ...normalized.matchAll(/-?\d[\d,\uFF0C\u00A0\u202F\u2009]*\.\d+/g),
  ];
  if (fractional.length) return parseAmounts(fractional[0][0])[0];
  return parseLastAmount(text);
}

// 【補足】整数セントを "123.45" 形式の文字列にする（負数にも対応）。浮動小数点を経由しない。
export function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const absolute = Math.abs(cents);
  return `${sign}${Math.floor(absolute / 100)}.${String(absolute % 100).padStart(2, '0')}`;
}

/** Rounds half away from zero to whole cents. （0 から遠ざかる方向への四捨五入で整数セントに丸める。） */
// 【補足】Math.round は負数で 0 方向に丸まる（-0.5 → -0）ため、絶対値で丸めて符号を戻す。
// 【推測】Number.EPSILON を足すのは x.4999… のような浮動小数点誤差を丸め上げる意図。ただし絶対値が
// 1 以上では EPSILON が 1 ULP 未満になり、実際にはほとんど効果がない。
export function roundCents(value: number): number {
  return Math.sign(value) * Math.round(Math.abs(value) + Number.EPSILON);
}

/**
 * Splits a total in cents across `people`, giving the leftover cents to the
 * first shares, so shares differ by at most one cent and sum to the total.
 *
 * 日本語
 * セント単位の合計を `people` 人で割り、余りのセントは先頭の人から 1 セントずつ配る。
 * そのため各負担額の差は最大 1 セントで、合計はちょうど元の総額になる。
 * 【補足】例: 96485 セントを 7 人 → 13783 × 7 = 96481、余り 4 → [13784 ×4, 13783 ×3]。
 */
export function splitCents(total: number, people: number): number[] {
  const base = Math.floor(total / people);
  const remainder = total - base * people;
  return Array.from({ length: people }, (_, index) =>
    index < remainder ? base + 1 : base,
  );
}
