/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import stripAnsi from 'strip-ansi';
import ansiRegex from 'ansi-regex';
import { stripVTControlCharacters } from 'node:util';
import stringWidth from 'string-width';
import { LRUCache } from 'mnemonist';
import { LRU_BUFFER_PERF_CACHE_LIMIT } from '../constants.js';

/**
 * Calculates the maximum width of a multi-line ASCII art string.
 * @param asciiArt The ASCII art string.
 * @returns The length of the longest line in the ASCII art.
 */
// 複数行の ASCII アート文字列 asciiArt の最大幅、つまり最も長い行の長さを返す。
export const getAsciiArtWidth = (asciiArt: string): number => {
  if (!asciiArt) {
    return 0;
  }
  const lines = asciiArt.split('\n');
  return Math.max(...lines.map((line) => line.length));
};

/*
 * -------------------------------------------------------------------------
 *  Unicode‑aware helpers (work at the code‑point level rather than UTF‑16
 *  code units so that surrogate‑pair emoji count as one "column".)
 * ---------------------------------------------------------------------- */
// Unicode に対応する補助処理。
// UTF-16 コード単位ではなくコードポイント単位で扱い、サロゲートペアで表す絵文字を 1 列と数える。

/**
 * Checks if a string contains only ASCII characters (0-127).
 */
// 文字列が ASCII 文字（0～127）だけから成るかを調べる。
export function isAscii(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 127) {
      return false;
    }
  }
  return true;
}

// Cache for code points
// コードポイントのキャッシュ。
const MAX_STRING_LENGTH_TO_CACHE = 1000;
const codePointsCache = new LRUCache<string, string[]>(
  LRU_BUFFER_PERF_CACHE_LIMIT,
);

export function toCodePoints(str: string): string[] {
  // ASCII fast path
  // ASCII のみの場合の高速処理。
  if (isAscii(str)) {
    return str.split('');
  }

  // Cache short strings
  // 短い文字列をキャッシュする。
  if (str.length <= MAX_STRING_LENGTH_TO_CACHE) {
    const cached = codePointsCache.get(str);
    if (cached !== undefined) {
      return cached;
    }
  }

  const result = Array.from(str);

  // Cache result
  // 結果をキャッシュする。
  if (str.length <= MAX_STRING_LENGTH_TO_CACHE) {
    codePointsCache.set(str, result);
  }

  return result;
}

export function cpLen(str: string): number {
  if (isAscii(str)) {
    return str.length;
  }
  return toCodePoints(str).length;
}

/**
 * Converts a code point index to a UTF-16 code unit offset.
 */
// コードポイントのインデックスを UTF-16 コード単位のオフセットに変換する。
export function cpIndexToOffset(str: string, cpIndex: number): number {
  return cpSlice(str, 0, cpIndex).length;
}

export function cpSlice(str: string, start: number, end?: number): string {
  if (isAscii(str)) {
    return str.slice(start, end);
  }
  // Slice by code‑point indices and re‑join.
  // コードポイントの位置で切り出して再結合する。
  const arr = toCodePoints(str).slice(start, end);
  return arr.join('');
}

/**
 * Strip characters that can break terminal rendering.
 *
 * Uses Node.js built-in stripVTControlCharacters to handle VT sequences,
 * then filters remaining control characters that can disrupt display.
 *
 * Characters stripped:
 * - ANSI escape sequences (via strip-ansi)
 * - VT control sequences (via Node.js util.stripVTControlCharacters)
 * - C0 control chars (0x00-0x1F) except TAB(0x09), LF(0x0A), CR(0x0D)
 * - C1 control chars (0x80-0x9F) that can cause display issues
 * - BiDi control chars (U+200E, U+200F, U+202A-U+202E, U+2066-U+2069)
 * - Zero-width chars (U+200B, U+FEFF)
 *
 * Characters preserved:
 * - All printable Unicode including emojis
 * - ZWJ (U+200D) - needed for complex emoji sequences
 * - ZWNJ (U+200C) - preserve zero-width non-joiner
 * - DEL (0x7F) - handled functionally by applyOperations, not a display issue
 * - CR/LF (0x0D/0x0A) - needed for line breaks
 * - TAB (0x09) - preserve tabs
 */
// 端末の表示を乱す文字を取り除く。
// ANSI エスケープシーケンスと VT 制御シーケンスを処理し、残る制御文字を絞り込む。
// TAB、LF、CR を除く C0、C1、双方向制御文字（U+200E、U+200F、U+202A～U+202E、U+2066～U+2069）、ゼロ幅文字 U+200B と U+FEFF は除く。
// 表示可能な Unicode と絵文字、複合絵文字に必要な ZWJ と非接合子 ZWNJ、改行用の CR/LF と TAB は残す。
// DEL は applyOperations が編集操作として扱い、表示上の問題にならないため保持する。
export function stripUnsafeCharacters(str: string): string {
  const strippedAnsi = stripAnsi(str);
  const strippedVT = stripVTControlCharacters(strippedAnsi);

  // Use a regex to strip remaining unsafe control characters
  // C0: 0x00-0x1F except 0x09 (TAB), 0x0A (LF), 0x0D (CR)
  // C1: 0x80-0x9F
  // BiDi: U+200E (LRM), U+200F (RLM), U+202A-U+202E, U+2066-U+2069
  // Zero-width: U+200B (ZWSP), U+FEFF (BOM)
  // 残る不適切な制御文字を正規表現で除く。
  // 対象は TAB、LF、CR を除く C0（0x00～0x1F）、C1（0x80～0x9F）、双方向制御の LRM、RLM、U+202A～U+202E、U+2066～U+2069、および幅ゼロの ZWSP と BOM。
  return strippedVT.replace(
    // eslint-disable-next-line no-control-regex
    /[\x00-\x08\x0B\x0C\x0E-\x1F\x80-\x9F\u200E\u200F\u202A-\u202E\u2066-\u2069\u200B\uFEFF]/g,
    '',
  );
}

/**
 * True when a string carries C0/C1 control characters, i.e. bytes that can only
 * have come from an escape sequence the parser failed to recognize.
 *
 * Used to keep such sequences out of the coalesced-submit path, where a chunk
 * ending in CR is otherwise treated as "user text, then Enter" and sent as a
 * message. `String.prototype.trim` does not strip control characters, so the
 * emptiness guards along that path cannot catch them.
 *
 * Deliberately stricter than `stripUnsafeCharacters`, which preserves DEL
 * (0x7F) because it is functional for text editing. DEL is never legitimate
 * *submit* text, so it is rejected here. CR/LF/TAB stay allowed — they are real
 * text and the callers handle them separately.
 */
// C0/C1 制御文字が含まれれば true。
// ここではパーサーが認識できなかったエスケープシーケンス由来のバイトを、末尾の CR を「ユーザーの文字列に続く Enter」としてメッセージ送信する経路から除く。
// trim は制御文字を除去しないので空文字判定では検出できない。
// 編集用に DEL（0x7F）を残す stripUnsafeCharacters より意図的に厳しくし、送信テキストとして正当ではない DEL も拒否する。
// 実際のテキストに使われ、呼び出し側が個別に処理する CR、LF、TAB は許可する。
export function containsControlCharacters(str: string): boolean {
  // C0: 0x00-0x1F except 0x09 (TAB), 0x0A (LF), 0x0D (CR); DEL: 0x7F; C1: 0x80-0x9F
  // C0 は TAB（0x09）、LF（0x0A）、CR（0x0D）を除く 0x00～0x1F。
  // DEL は 0x7F、C1 は 0x80～0x9F。
  // eslint-disable-next-line no-control-regex
  return /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/.test(str);
}

/**
 * Sanitize a string for display in inline UI components (e.g. Help, Suggestions).
 * Removes ANSI codes, dangerous control characters, collapses whitespace
 * characters into a single space, and optionally truncates.
 */
// ヘルプや候補などの行内 UI 用に文字列を整える。
// ANSI コードと不適切な制御文字を除き、連続する空白類を空白一つにまとめ、必要なら長さを切り詰める。
export function sanitizeForDisplay(str: string, maxLength?: number): string {
  if (!str) {
    return '';
  }

  let sanitized = stripUnsafeCharacters(str).replace(/\s+/g, ' ');

  if (maxLength && sanitized.length > maxLength) {
    sanitized = sanitized.substring(0, maxLength - 3) + '...';
  }

  return sanitized;
}

/**
 * Normalizes escaped newline characters (e.g., "\\n") into actual newline characters.
 */
// バックスラッシュ付きで表された改行を実際の改行文字に変換する。
export function normalizeEscapedNewlines(value: string): string {
  return value.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n');
}

const stringWidthCache = new LRUCache<string, number>(
  LRU_BUFFER_PERF_CACHE_LIMIT,
);

/**
 * Cached version of stringWidth function for better performance
 */
// 処理速度を上げるため、stringWidth の結果をキャッシュする。
export const getCachedStringWidth = (str: string): number => {
  // ASCII printable chars (32-126) have width 1.
  // This is a very frequent path, so we use a fast numeric check.
  // 表示可能な ASCII 文字（32～126）の幅は 1。
  // この経路を通る頻度が高いので、数値で素早く判定する。
  if (str.length === 1) {
    const code = str.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) {
      return 1;
    }
  }

  const cached = stringWidthCache.get(str);
  if (cached !== undefined) {
    return cached;
  }

  let width: number;
  try {
    width = stringWidth(str);
  } catch {
    // Fallback for characters that cause string-width to crash (e.g. U+0602)
    // See: https://github.com/google-gemini/gemini-cli/issues/16418
    // U+0602 など、string-width が異常終了する文字に対する代替処理。
    // 詳細は原文の issue 16418 を参照。
    width = toCodePoints(stripAnsi(str)).length;
  }

  stringWidthCache.set(str, width);

  return width;
};

const regex = ansiRegex();

/* Recursively traverses a JSON-like structure (objects, arrays, primitives)
 * and escapes all ANSI control characters found in any string values.
 *
 * This function is designed to be robust, handling deeply nested objects and
 * arrays. It applies a regex-based replacement to all string values to
 * safely escape control characters.
 *
 * To optimize performance, this function uses a "copy-on-write" strategy.
 * It avoids allocating new objects or arrays if no nested string values
 * required escaping, returning the original object reference in such cases.
 *
 * @param obj The JSON-like value (object, array, string, etc.) to traverse.
 * @returns A new value with all nested string fields escaped, or the
 * original `obj` reference if no changes were necessary.
 */
// オブジェクト、配列、基本型などの JSON に似た値 obj を再帰的にたどり、深く入れ子になった文字列でも、その中の ANSI 制御文字を正規表現でエスケープする。
// 書き込み時にだけコピーするため、変更が必要なら新しい値を返し、どの文字列にも変更がなければオブジェクトや配列を新たに確保せず元の obj を返す。
export function escapeAnsiCtrlCodes<T>(obj: T): T {
  if (typeof obj === 'string') {
    if (obj.search(regex) === -1) {
      return obj; // No changes return original string（変更がなければ元の文字列を返す。）
    }

    regex.lastIndex = 0; // needed for global regex（グローバル正規表現に必要な処理。）
    return obj.replace(regex, (match) =>
      JSON.stringify(match).slice(1, -1),
    ) as T;
  }

  if (obj === null || typeof obj !== 'object') {
    return obj;
  }

  if (Array.isArray(obj)) {
    let newArr: unknown[] | null = null;

    for (let i = 0; i < obj.length; i++) {
      const value = obj[i];
      const escapedValue = escapeAnsiCtrlCodes(value);
      if (escapedValue !== value) {
        if (newArr === null) {
          newArr = [...obj];
        }
        newArr[i] = escapedValue;
      }
    }
    return (newArr !== null ? newArr : obj) as T;
  }

  let newObj: T | null = null;
  const keys = Object.keys(obj);

  for (const key of keys) {
    const value = (obj as Record<string, unknown>)[key];
    const escapedValue = escapeAnsiCtrlCodes(value);

    if (escapedValue !== value) {
      if (newObj === null) {
        newObj = { ...obj };
      }
      (newObj as Record<string, unknown>)[key] = escapedValue;
    }
  }

  return newObj !== null ? newObj : obj;
}
