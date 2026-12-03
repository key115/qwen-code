/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: 文字列が端末上で何セル（列）分の幅を占めるかを計算する stringWidth() を提供する。
// 日本語などの全角文字は 2 セル、ASCII は 1 セル、結合文字や制御文字は 0 セル、絵文字は多くが 2 セル。
// この値がずれると Ink のレイアウト（折り返し位置・カーソル位置）と実際の端末表示がずれて表示が崩れる。
// - Bun ランタイムでは高速な組み込みの Bun.stringWidth を使い、Node.js では下の JavaScript 実装を使う。
// - 主な利用側: line-width-cache.ts（measure-text.ts 経由で Yoga の計測）、wrap-text.ts、output.ts など。

import emojiRegex from 'emoji-regex';
import { eastAsianWidth } from 'get-east-asian-width';
import stripAnsi from 'strip-ansi';
import { getGraphemeSegmenter } from './stubs/intl.js';

// 【補足】絵文字判定用の正規表現をモジュール読み込み時に 1 度だけ作って使い回す。
// g フラグ付きの正規表現は lastIndex を状態として持つため、使用前に lastIndex = 0 に戻している（下の for ループ内）。
const EMOJI_REGEX = emojiRegex();

/**
 * Fallback JavaScript implementation of stringWidth when Bun.stringWidth is not available.
 *
 * Get the display width of a string as it would appear in a terminal.
 *
 * This is a more accurate alternative to the string-width package that correctly handles
 * characters like ⚠ (U+26A0) which string-width incorrectly reports as width 2.
 *
 * The implementation uses eastAsianWidth directly with ambiguousAsWide: false,
 * which correctly treats ambiguous-width characters as narrow (width 1) as
 * recommended by the Unicode standard for Western contexts.
 */
// Bun.stringWidth がない場合に、文字列が端末で占める表示幅を求める JavaScript 実装。
// string-width パッケージが ⚠（U+26A0）などを幅 2 と誤判定するのを避け、eastAsianWidth を ambiguousAsWide: false で直接使う。
// Unicode が西洋圏向けに推奨するように、幅が曖昧な文字を1列として扱う。
function stringWidthJavaScript(str: string): number {
  if (typeof str !== 'string' || str.length === 0) {
    return 0;
  }

  // Fast path: pure ASCII string (no ANSI codes, no wide chars)
  // ANSI コードも幅広文字もない ASCII のみの文字列を高速に処理する。
  let isPureAscii = true;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    // Check for non-ASCII or ANSI escape (0x1b)
    // 非 ASCII または ANSI エスケープ（0x1b）があるか調べる。
    if (code >= 127 || code === 0x1b) {
      isPureAscii = false;
      break;
    }
  }
  if (isPureAscii) {
    // Count printable characters (exclude control chars)
    // 制御文字を除き、印字可能な文字を数える。
    let width = 0;
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      if (code > 0x1f) {
        width++;
      }
    }
    return width;
  }

  // Strip ANSI if escape character is present
  // エスケープ文字があれば ANSI コードを取り除く。
  if (str.includes('\x1b')) {
    str = stripAnsi(str);
    if (str.length === 0) {
      return 0;
    }
  }

  // Fast path: simple Unicode (no emoji, variation selectors, or joiners)
  // 絵文字、異体字セレクター、結合子のない単純な Unicode 文字列の高速処理。
  if (!needsSegmentation(str)) {
    let width = 0;
    for (const char of str) {
      const codePoint = char.codePointAt(0)!;
      if (!isZeroWidth(codePoint)) {
        width += eastAsianWidth(codePoint, { ambiguousAsWide: false });
      }
    }
    return width;
  }

  let width = 0;

  for (const { segment: grapheme } of getGraphemeSegmenter().segment(str)) {
    // Check for emoji first (most emoji sequences are width 2)
    // ほとんどの絵文字シーケンスは幅 2 なので、先に絵文字かを調べる。
    EMOJI_REGEX.lastIndex = 0;
    if (EMOJI_REGEX.test(grapheme)) {
      width += getEmojiWidth(grapheme);
      continue;
    }

    // Calculate width for non-emoji graphemes
    // For grapheme clusters (like Devanagari conjuncts with virama+ZWJ), only count
    // the first non-zero-width character's width since the cluster renders as one glyph
    // 絵文字以外の書記素の幅を求める。
    // ヴィラーマと ZWJ を含むデーヴァナーガリーの結合子音などは1つの字形で描かれるので、書記素クラスター内で最初に見つかった幅がゼロでない文字の幅だけを数える。
    for (const char of grapheme) {
      const codePoint = char.codePointAt(0)!;
      if (!isZeroWidth(codePoint)) {
        width += eastAsianWidth(codePoint, { ambiguousAsWide: false });
        break;
      }
    }
  }

  return width;
}

// 【補足】書記素（grapheme、人が 1 文字と認識する単位）への分割が必要かを判定する。
// 絵文字・異体字セレクター・ZWJ を含まなければ、コードポイント単位の幅の合計で済むので高価な Intl.Segmenter を省ける。
function needsSegmentation(str: string): boolean {
  for (const char of str) {
    const cp = char.codePointAt(0)!;
    // Emoji ranges
    // 絵文字の範囲。
    if (cp >= 0x1f300 && cp <= 0x1faff) return true;
    if (cp >= 0x2600 && cp <= 0x27bf) return true;
    if (cp >= 0x1f1e6 && cp <= 0x1f1ff) return true;
    // Variation selectors, ZWJ
    // 異体字セレクターとゼロ幅接合子（ZWJ）。
    if (cp >= 0xfe00 && cp <= 0xfe0f) return true;
    if (cp === 0x200d) return true;
  }
  return false;
}

// 【補足】絵文字と判定された書記素の幅を返す。基本は 2 で、国旗の片割れ（地域指示記号 1 つ）や
// 不完全なキーキャップ列など、端末が 1 セルで描く例外だけ 1 を返す。
function getEmojiWidth(grapheme: string): number {
  // Regional indicators: single = 1, pair = 2
  // 地域指示記号は単独なら幅 1、対なら幅 2。
  const first = grapheme.codePointAt(0)!;
  if (first >= 0x1f1e6 && first <= 0x1f1ff) {
    let count = 0;
    for (const _ of grapheme) count++;
    return count === 1 ? 1 : 2;
  }

  // Incomplete keycap: digit/symbol + VS16 without U+20E3
  // 数字や記号に VS16 が続き、U+20E3 がない未完成のキーキャップ。
  if (grapheme.length === 2) {
    const second = grapheme.codePointAt(1);
    if (
      second === 0xfe0f &&
      ((first >= 0x30 && first <= 0x39) || first === 0x23 || first === 0x2a)
    ) {
      return 1;
    }
  }

  return 2;
}

// 【補足】コードポイントが幅 0（表示上の幅を持たない）文字かを判定する。よく出る範囲から順に早期 return する。
function isZeroWidth(codePoint: number): boolean {
  // Fast path for common printable range
  // よく使われる印字可能な文字範囲の高速処理。
  if (codePoint >= 0x20 && codePoint < 0x7f) return false;
  if (codePoint >= 0xa0 && codePoint < 0x0300) return codePoint === 0x00ad;

  // Control characters
  // 制御文字（C0 と C1）は幅 0。
  if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f))
    return true;

  // Zero-width and invisible characters
  // ゼロ幅文字と不可視文字。
  if (
    (codePoint >= 0x200b && codePoint <= 0x200d) || // ZW space/joiner（ゼロ幅スペースとゼロ幅接合子。）
    codePoint === 0xfeff || // BOM（バイト順マーク（BOM）。）
    (codePoint >= 0x2060 && codePoint <= 0x2064) // Word joiner etc.（単語結合子など。）
  ) {
    return true;
  }

  // Variation selectors
  // 異体字セレクター。
  if (
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint >= 0xe0100 && codePoint <= 0xe01ef)
  ) {
    return true;
  }

  // Combining diacritical marks
  // 基本文字に結合する発音区別符号。
  if (
    (codePoint >= 0x0300 && codePoint <= 0x036f) ||
    (codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
    (codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
    (codePoint >= 0x20d0 && codePoint <= 0x20ff) ||
    (codePoint >= 0xfe20 && codePoint <= 0xfe2f)
  ) {
    return true;
  }

  // Indic script combining marks (covers Devanagari through Malayalam)
  // デーヴァナーガリーからマラヤーラムまでのインド系文字の結合記号。
  if (codePoint >= 0x0900 && codePoint <= 0x0d4f) {
    // Signs and vowel marks at start of each script block
    // 各文字体系のブロックの先頭にある記号と母音記号。
    const offset = codePoint & 0x7f;
    if (offset <= 0x03) return true; // Signs at block start（ブロック先頭の記号。）
    if (offset >= 0x3a && offset <= 0x4f) return true; // Vowel signs, virama（母音記号とヴィラーマ。）
    if (offset >= 0x51 && offset <= 0x57) return true; // Stress signs（強勢を示す記号。）
    if (offset >= 0x62 && offset <= 0x63) return true; // Vowel signs（母音を表す記号。）
  }

  // Thai/Lao combining marks
  // Note: U+0E32 (SARA AA), U+0E33 (SARA AM), U+0EB2, U+0EB3 are spacing vowels (width 1), not combining marks
  // タイ文字とラオ文字の結合記号。
  // U+0E32（SARA AA）、U+0E33（SARA AM）、U+0EB2、U+0EB3 は結合記号ではなく、1列を占める母音。
  if (
    codePoint === 0x0e31 || // Thai MAI HAN-AKAT（タイ文字の MAI HAN-AKAT。）
    (codePoint >= 0x0e34 && codePoint <= 0x0e3a) || // Thai vowel signs (skip U+0E32, U+0E33)（タイ文字の母音記号。U+0E32 と U+0E33 は除く。）
    (codePoint >= 0x0e47 && codePoint <= 0x0e4e) || // Thai vowel signs and marks（タイ文字の母音記号などの記号。）
    codePoint === 0x0eb1 || // Lao MAI KAN（ラオ文字の MAI KAN。）
    (codePoint >= 0x0eb4 && codePoint <= 0x0ebc) || // Lao vowel signs (skip U+0EB2, U+0EB3)（ラオ文字の母音記号。U+0EB2 と U+0EB3 は除く。）
    (codePoint >= 0x0ec8 && codePoint <= 0x0ecd) // Lao tone marks（ラオ文字の声調記号。）
  ) {
    return true;
  }

  // Arabic formatting
  // アラビア文字の書式制御。
  if (
    (codePoint >= 0x0600 && codePoint <= 0x0605) ||
    codePoint === 0x06dd ||
    codePoint === 0x070f ||
    codePoint === 0x08e2
  ) {
    return true;
  }

  // Surrogates, tag characters
  // サロゲートとタグ文字。
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return true;
  if (codePoint >= 0xe0000 && codePoint <= 0xe007f) return true;

  return false;
}

// Note: complex-script graphemes like Devanagari क्ष (ka+virama+ZWJ+ssa) render
// as a single ligature glyph but occupy 2 terminal cells (wcwidth sums the base
// consonants). Bun.stringWidth=2 matches terminal cell allocation, which is what
// we need for cursor positioning — the JS fallback's grapheme-cluster width of 1
// would desync Ink's layout from the terminal.
//
// Bun.stringWidth is resolved once at module scope rather than checked on every
// call — typeof guards deopt property access and this is a hot path (~100k calls/frame).
// The `typeof Bun !== 'undefined'` check avoids TS2868 (Cannot find name 'Bun').
// デーヴァナーガリーの原文の例のような複雑な書記素は、一つの合字に見えても、wcwidth が基底子音の幅を足すため端末では2セルを使う。
// カーソル位置には実際のセル数に合う Bun.stringWidth の 2 が必要で、JavaScript の代替処理で書記素を幅 1 とすると Ink のレイアウトと端末がずれる。
// また、ここは1フレーム約10万回呼ばれるため、typeof 判定によるプロパティアクセスの最適化解除を避け、Bun.stringWidth をモジュールのスコープで一度だけ解決する。
// Bun が未定義かの typeof 判定は TypeScript の TS2868 を避けるため。
const bunStringWidth =
  typeof globalThis !== 'undefined' &&
  'Bun' in globalThis &&
  typeof (globalThis as any).Bun.stringWidth === 'function'
    ? (globalThis as any).Bun.stringWidth
    : null;

const BUN_STRING_WIDTH_OPTS = { ambiguousIsNarrow: true } as const;

// 【補足】公開 API。モジュール読み込み時に実装を 1 度だけ選び、関数そのものを差し替える（呼び出しごとの分岐をなくす）。
// ambiguousIsNarrow: true は、東アジアの「幅が曖昧な文字」（例: ①、○ など）を 1 セルとして数える指定で、
// JavaScript 実装の ambiguousAsWide: false と方針をそろえている。
export const stringWidth: (str: string) => number = bunStringWidth
  ? (str) => bunStringWidth(str, BUN_STRING_WIDTH_OPTS)
  : stringWidthJavaScript;
