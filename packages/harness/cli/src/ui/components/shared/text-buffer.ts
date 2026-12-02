/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import pathMod from 'node:path';
import * as path from 'node:path';
import {
  useState,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
} from 'react';
import { LRUCache } from 'mnemonist';
import {
  BRAND_CLI_SLUG,
  runLogger,
  unescapePath,
  type EditorType,
  type PastedContent,
} from '@qwen-code/core';
import {
  toCodePoints,
  cpLen,
  cpSlice,
  stripUnsafeCharacters,
  getCachedStringWidth,
} from '../../utils/textUtils.js';
import {
  mayContainPastedFilePaths,
  parsePastedPaths,
} from '../../utils/clipboardUtils.js';
import type { Key } from '../../contexts/KeypressContext.js';
import { Command } from '../../key/keyMatchers.js';
import type { VimAction } from './vim-buffer-actions.js';
import { handleVimAction } from './vim-buffer-actions.js';
import { LRU_BUFFER_PERF_CACHE_LIMIT } from '../../constants.js';
import { openFileInEditor } from '../../utils/editorUtils.js';
import { useKeyMatchers } from '../../hooks/useKeyMatchers.js';

export const LARGE_PASTE_LINE_THRESHOLD = 5;
export const LARGE_PASTE_CHAR_THRESHOLD = 500;

// Regex to match paste placeholders like [Pasted Text: 6 lines] or [Pasted Text: 501 chars #2]
// [Pasted Text: 6 lines] や [Pasted Text: 501 chars #2] のように、貼り付けた行数や文字数、必要に応じて番号を含むプレースホルダーを検出する正規表現。
export const PASTED_TEXT_PLACEHOLDER_REGEX =
  /\[Pasted Text: \d+ (?:lines|chars)(?: #\d+)?\]/g;

// Replace paste placeholder strings with their actual pasted content.
// 貼り付けの仮表示を、元の貼り付け内容に置き換える。
export function expandPastePlaceholders(
  text: string,
  pastedContent: Record<string, string>,
): string {
  return text.replace(
    PASTED_TEXT_PLACEHOLDER_REGEX,
    (match) => pastedContent[match] || match,
  );
}

export type Direction =
  | 'left'
  | 'right'
  | 'up'
  | 'down'
  | 'wordLeft'
  | 'wordRight'
  | 'home'
  | 'end';

// Helper functions for line-based word navigation
// 行内で単語単位のカーソル移動を扱う補助関数
export const isWordCharStrict = (char: string): boolean =>
  /[\w\p{L}\p{N}]/u.test(char); // Matches a single character that is any Unicode letter, any Unicode number, or an underscore（Unicode の字母、Unicode の数、またはアンダースコアのいずれか 1 文字に一致する。）

export const isWhitespace = (char: string): boolean => /\s/.test(char);

// Check if a character is a combining mark (only diacritics for now)
// 結合文字かを調べる。
// 現在の対象は発音区別符号のみ。
export const isCombiningMark = (char: string): boolean => /\p{M}/u.test(char);

// Check if a character should be considered part of a word (including combining marks)
// 結合文字を含め、単語の一部として扱う文字かを調べる。
export const isWordCharWithCombining = (char: string): boolean =>
  isWordCharStrict(char) || isCombiningMark(char);

// Get the script of a character (simplified for common scripts)
// 一般的な文字体系について、文字がどの体系に属するかを簡易判定する。
export const getCharScript = (char: string): string => {
  if (/[\p{Script=Latin}]/u.test(char)) return 'latin'; // All Latin script chars including diacritics（発音区別符号を伴うものも含め、ラテン文字を対象にする。）
  if (/[\p{Script=Han}]/u.test(char)) return 'han'; // Chinese（漢字）
  if (/[\p{Script=Arabic}]/u.test(char)) return 'arabic';
  if (/[\p{Script=Hiragana}]/u.test(char)) return 'hiragana';
  if (/[\p{Script=Katakana}]/u.test(char)) return 'katakana';
  if (/[\p{Script=Cyrillic}]/u.test(char)) return 'cyrillic';
  return 'other';
};

// Check if two characters are from different scripts (indicating word boundary)
// 2つの文字が異なる文字体系に属するかを調べ、切り替わる位置を語の境界とする。
export const isDifferentScript = (char1: string, char2: string): boolean => {
  if (!isWordCharStrict(char1) || !isWordCharStrict(char2)) return false;
  return getCharScript(char1) !== getCharScript(char2);
};

// Find next word start within a line, starting from col
// 行内の col から探し、次の単語の開始位置を求める。
export const findNextWordStartInLine = (
  line: string,
  col: number,
): number | null => {
  const chars = toCodePoints(line);
  let i = col;

  if (i >= chars.length) return null;

  const currentChar = chars[i];

  // Skip current word/sequence based on character type
  // 文字の種類に応じて現在の単語または記号の列を読み飛ばす。
  if (isWordCharStrict(currentChar)) {
    while (i < chars.length && isWordCharWithCombining(chars[i])) {
      // Check for script boundary - if next character is from different script, stop here
      // 次の文字が異なる文字体系なら、単語の境界としてここで止まる。
      if (
        i + 1 < chars.length &&
        isWordCharStrict(chars[i + 1]) &&
        isDifferentScript(chars[i], chars[i + 1])
      ) {
        i++; // Include current character（現在の文字を対象に含める。）
        break; // Stop at script boundary（文字体系の境界で止まる。）
      }
      i++;
    }
  } else if (!isWhitespace(currentChar)) {
    while (
      i < chars.length &&
      !isWordCharStrict(chars[i]) &&
      !isWhitespace(chars[i])
    ) {
      i++;
    }
  }

  // Skip whitespace
  // 空白を読み飛ばす。
  while (i < chars.length && isWhitespace(chars[i])) {
    i++;
  }

  return i < chars.length ? i : null;
};

// Find previous word start within a line
// 同じ行にある前の単語の開始位置を探す。
export const findPrevWordStartInLine = (
  line: string,
  col: number,
): number | null => {
  const chars = toCodePoints(line);
  let i = col;

  if (i <= 0) return null;

  i--;

  // Skip whitespace moving backwards
  // 後方に移動しながら空白を飛ばす。
  while (i >= 0 && isWhitespace(chars[i])) {
    i--;
  }

  if (i < 0) return null;

  if (isWordCharStrict(chars[i])) {
    // We're in a word, move to its beginning
    // 単語の途中なので、その先頭に移動する。
    while (i >= 0 && isWordCharStrict(chars[i])) {
      // Check for script boundary - if previous character is from different script, stop here
      // 直前の文字が別の文字体系なら、その境界で止まる。
      if (
        i - 1 >= 0 &&
        isWordCharStrict(chars[i - 1]) &&
        isDifferentScript(chars[i], chars[i - 1])
      ) {
        return i; // Return current position at script boundary（文字体系の境界では現在の位置を返す。）
      }
      i--;
    }
    return i + 1;
  } else {
    // We're in punctuation, move to its beginning
    // 句読点や記号の列の途中なので、その先頭へ移る。
    while (i >= 0 && !isWordCharStrict(chars[i]) && !isWhitespace(chars[i])) {
      i--;
    }
    return i + 1;
  }
};

// Find word end within a line
// 行内の単語の末尾を探す。
export const findWordEndInLine = (line: string, col: number): number | null => {
  const chars = toCodePoints(line);
  let i = col;

  // If we're already at the end of a word (including punctuation sequences), advance to next word
  // This includes both regular word endings and script boundaries
  // 単語や記号の列の末尾にいる場合は次の単語に進む。
  // 通常の語末だけでなく、文字体系が切り替わる境界も含む。
  let nextBaseCharIdx = i + 1;
  while (
    nextBaseCharIdx < chars.length &&
    isCombiningMark(chars[nextBaseCharIdx])
  ) {
    nextBaseCharIdx++;
  }

  const atEndOfWordChar =
    i < chars.length &&
    isWordCharWithCombining(chars[i]) &&
    (nextBaseCharIdx >= chars.length ||
      !isWordCharStrict(chars[nextBaseCharIdx]) ||
      (isWordCharStrict(chars[i]) &&
        isDifferentScript(chars[i], chars[nextBaseCharIdx])));

  const atEndOfPunctuation =
    i < chars.length &&
    !isWordCharWithCombining(chars[i]) &&
    !isWhitespace(chars[i]) &&
    (i + 1 >= chars.length ||
      isWhitespace(chars[i + 1]) ||
      isWordCharWithCombining(chars[i + 1]));

  if (atEndOfWordChar || atEndOfPunctuation) {
    // We're at the end of a word or punctuation sequence, move forward to find next word
    // 単語または記号の列の末尾なので、先に進んで次の単語を探す。
    i++;
    // Skip any combining marks that belong to the word we just finished
    // 直前の単語に付く結合文字は読み飛ばす。
    while (i < chars.length && isCombiningMark(chars[i])) {
      i++;
    }
    // Skip whitespace to find next word or punctuation
    // 空白を飛ばして次の単語や記号を探す。
    while (i < chars.length && isWhitespace(chars[i])) {
      i++;
    }
  }

  // If we're not on a word character, find the next word or punctuation sequence
  // 単語を構成する文字の上にいなければ、次の単語または記号の列を探す。
  if (i < chars.length && !isWordCharWithCombining(chars[i])) {
    // Skip whitespace to find next word or punctuation
    // 空白を飛ばして次の単語や記号を探す。
    while (i < chars.length && isWhitespace(chars[i])) {
      i++;
    }
  }

  // Move to end of current word (including combining marks, but stop at script boundaries)
  // 現在の単語の末尾に移動する。
  // 結合文字は含めるが、文字体系が変わったらそこで止まる。
  let foundWord = false;
  let lastBaseCharPos = -1;

  if (i < chars.length && isWordCharWithCombining(chars[i])) {
    // Handle word characters
    // 単語を構成する文字を処理する。
    while (i < chars.length && isWordCharWithCombining(chars[i])) {
      foundWord = true;

      // Track the position of the last base character (not combining mark)
      // 結合文字を除いた最後の基底文字の位置を記録する。
      if (isWordCharStrict(chars[i])) {
        lastBaseCharPos = i;
      }

      // Check if next character is from a different script (word boundary)
      // 次の文字の文字体系が変わる位置を単語の境界として調べる。
      if (
        i + 1 < chars.length &&
        isWordCharStrict(chars[i + 1]) &&
        isDifferentScript(chars[i], chars[i + 1])
      ) {
        i++; // Include current character（現在の文字を対象に含める。）
        if (isWordCharStrict(chars[i - 1])) {
          lastBaseCharPos = i - 1;
        }
        break; // Stop at script boundary（文字体系の境界で止まる。）
      }

      i++;
    }
  } else if (i < chars.length && !isWhitespace(chars[i])) {
    // Handle punctuation sequences (like ████)
    // 連続するブロック記号のような、記号のまとまりを扱う。
    while (
      i < chars.length &&
      !isWordCharStrict(chars[i]) &&
      !isWhitespace(chars[i])
    ) {
      foundWord = true;
      lastBaseCharPos = i;
      i++;
    }
  }

  // Only return a position if we actually found a word
  // Return the position of the last base character, not combining marks
  // 実際に単語が見つかった場合だけ、末尾の結合文字を除いた最後の基底文字の位置を返す。
  if (foundWord && lastBaseCharPos >= col) {
    return lastBaseCharPos;
  }

  return null;
};

// Find next big word start within a line (W)
// Vim の W が移動する、空白区切りの次の単語の先頭を同じ行で探す。
export const findNextBigWordStartInLine = (
  line: string,
  col: number,
): number | null => {
  const chars = toCodePoints(line);
  let i = col;

  if (i >= chars.length) return null;

  // If currently on non-whitespace, skip it
  // 現在の位置が空白以外なら、そのまとまりを読み飛ばす。
  if (!isWhitespace(chars[i])) {
    while (i < chars.length && !isWhitespace(chars[i])) {
      i++;
    }
  }

  // Skip whitespace
  // 空白を読み飛ばす。
  while (i < chars.length && isWhitespace(chars[i])) {
    i++;
  }

  return i < chars.length ? i : null;
};

// Find previous big word start within a line (B)
// Vim の B が移動する、空白区切りの前の単語の先頭を同じ行で探す。
export const findPrevBigWordStartInLine = (
  line: string,
  col: number,
): number | null => {
  const chars = toCodePoints(line);
  let i = col;

  if (i <= 0) return null;

  i--;

  // Skip whitespace moving backwards
  // 後方に移動しながら空白を飛ばす。
  while (i >= 0 && isWhitespace(chars[i])) {
    i--;
  }

  if (i < 0) return null;

  // We're in a big word, move to its beginning
  // 空白区切りの単語の中にいるので、その先頭に移動する。
  while (i >= 0 && !isWhitespace(chars[i])) {
    i--;
  }
  return i + 1;
};

// Find big word end within a line (E)
// Vim の E が移動する、空白区切りの単語の末尾を同じ行で探す。
export const findBigWordEndInLine = (
  line: string,
  col: number,
): number | null => {
  const chars = toCodePoints(line);
  let i = col;

  // If we're already at the end of a big word, advance to next
  // すでに空白区切りの単語の末尾にいれば、次の単語へ進む。
  const atEndOfBigWord =
    i < chars.length &&
    !isWhitespace(chars[i]) &&
    (i + 1 >= chars.length || isWhitespace(chars[i + 1]));

  if (atEndOfBigWord) {
    i++;
  }

  // Skip whitespace
  // 空白を読み飛ばす。
  while (i < chars.length && isWhitespace(chars[i])) {
    i++;
  }

  // Move to end of current big word
  // 現在の空白区切りの単語の末尾に移動する。
  if (i < chars.length && !isWhitespace(chars[i])) {
    while (i < chars.length && !isWhitespace(chars[i])) {
      i++;
    }
    return i - 1;
  }

  return null;
};

// Initialize segmenter for word boundary detection
// 語の境界を検出するための分割器を初期化する。
const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });

function findPrevWordBoundary(line: string, cursorCol: number): number {
  const codePoints = toCodePoints(line);
  // Convert cursorCol (CP index) to string index
  // コードポイント単位の cursorCol を、JavaScript 文字列のインデックスに変換する。
  const prefix = codePoints.slice(0, cursorCol).join('');
  const cursorIdx = prefix.length;

  let targetIdx = 0;

  for (const seg of segmenter.segment(line)) {
    // We want the last word start strictly before the cursor.
    // If we've reached or passed the cursor, we stop.
    // カーソルより手前にある最後の単語の先頭を探す。
    // カーソル位置に達するか、それを越えたら止まる。
    if (seg.index >= cursorIdx) break;

    if (seg.isWordLike) {
      targetIdx = seg.index;
    }
  }

  return toCodePoints(line.slice(0, targetIdx)).length;
}

function findNextWordBoundary(line: string, cursorCol: number): number {
  const codePoints = toCodePoints(line);
  const prefix = codePoints.slice(0, cursorCol).join('');
  const cursorIdx = prefix.length;

  let targetIdx = line.length;

  for (const seg of segmenter.segment(line)) {
    const segEnd = seg.index + seg.segment.length;

    if (segEnd > cursorIdx) {
      if (seg.isWordLike) {
        targetIdx = segEnd;
        break;
      }
    }
  }

  return toCodePoints(line.slice(0, targetIdx)).length;
}

// Find next word across lines
// 行をまたいで次の単語を探す。
export const findNextWordAcrossLines = (
  lines: string[],
  cursorRow: number,
  cursorCol: number,
  searchForWordStart: boolean,
): { row: number; col: number } | null => {
  // First try current line
  // まず現在の行を調べる。
  const currentLine = lines[cursorRow] || '';
  const colInCurrentLine = searchForWordStart
    ? findNextWordStartInLine(currentLine, cursorCol)
    : findWordEndInLine(currentLine, cursorCol);

  if (colInCurrentLine !== null) {
    return { row: cursorRow, col: colInCurrentLine };
  }

  let firstEmptyRow: number | null = null;

  // Search subsequent lines
  // 後続の行を調べる。
  for (let row = cursorRow + 1; row < lines.length; row++) {
    const line = lines[row] || '';
    const chars = toCodePoints(line);

    // For empty lines, if we haven't found any words yet, remember the first empty line
    // まだ単語が見つかっていなければ、最初に見つけた空行を覚えておく。
    if (chars.length === 0) {
      if (firstEmptyRow === null) {
        firstEmptyRow = row;
      }
      continue;
    }

    // Find first non-whitespace
    // 最初の空白以外の文字を探す。
    let firstNonWhitespace = 0;
    while (
      firstNonWhitespace < chars.length &&
      isWhitespace(chars[firstNonWhitespace])
    ) {
      firstNonWhitespace++;
    }

    if (firstNonWhitespace < chars.length) {
      if (searchForWordStart) {
        return { row, col: firstNonWhitespace };
      } else {
        // For word end, find the end of the first word
        // 単語の末尾への移動では、最初に見つかった単語の最後を探す。
        const endCol = findWordEndInLine(line, firstNonWhitespace);
        if (endCol !== null) {
          return { row, col: endCol };
        }
      }
    }
  }

  // If no words in later lines, return the first empty line we found
  // 後続の行に単語がなければ、最初に見つけた空行を返す。
  if (firstEmptyRow !== null) {
    return { row: firstEmptyRow, col: 0 };
  }

  return null;
};

// Find previous word across lines
// 行をまたいで前の単語を探す。
export const findPrevWordAcrossLines = (
  lines: string[],
  cursorRow: number,
  cursorCol: number,
): { row: number; col: number } | null => {
  // First try current line
  // まず現在の行を調べる。
  const currentLine = lines[cursorRow] || '';
  const colInCurrentLine = findPrevWordStartInLine(currentLine, cursorCol);

  if (colInCurrentLine !== null) {
    return { row: cursorRow, col: colInCurrentLine };
  }

  // Search previous lines
  // それより前の行を調べる。
  for (let row = cursorRow - 1; row >= 0; row--) {
    const line = lines[row] || '';
    const chars = toCodePoints(line);

    if (chars.length === 0) continue;

    // Find last word start
    // 最後の単語の先頭を探す。
    let lastWordStart = chars.length;
    while (lastWordStart > 0 && isWhitespace(chars[lastWordStart - 1])) {
      lastWordStart--;
    }

    if (lastWordStart > 0) {
      // Find start of this word
      // この単語が始まる位置を探す。
      const wordStart = findPrevWordStartInLine(line, lastWordStart);
      if (wordStart !== null) {
        return { row, col: wordStart };
      }
    }
  }

  return null;
};

// Find next big word across lines
// 行をまたいで、空白区切りの次の単語を探す。
export const findNextBigWordAcrossLines = (
  lines: string[],
  cursorRow: number,
  cursorCol: number,
  searchForWordStart: boolean,
): { row: number; col: number } | null => {
  // First try current line
  // まず現在の行を調べる。
  const currentLine = lines[cursorRow] || '';
  const colInCurrentLine = searchForWordStart
    ? findNextBigWordStartInLine(currentLine, cursorCol)
    : findBigWordEndInLine(currentLine, cursorCol);

  if (colInCurrentLine !== null) {
    return { row: cursorRow, col: colInCurrentLine };
  }

  let firstEmptyRow: number | null = null;

  // Search subsequent lines
  // 後続の行を調べる。
  for (let row = cursorRow + 1; row < lines.length; row++) {
    const line = lines[row] || '';
    const chars = toCodePoints(line);

    // For empty lines, if we haven't found any words yet, remember the first empty line
    // まだ単語が見つかっていなければ、最初に見つけた空行を覚えておく。
    if (chars.length === 0) {
      if (firstEmptyRow === null) {
        firstEmptyRow = row;
      }
      continue;
    }

    // Find first non-whitespace
    // 最初の空白以外の文字を探す。
    let firstNonWhitespace = 0;
    while (
      firstNonWhitespace < chars.length &&
      isWhitespace(chars[firstNonWhitespace])
    ) {
      firstNonWhitespace++;
    }

    if (firstNonWhitespace < chars.length) {
      // Found a non-whitespace character (start of a big word)
      // 空白以外の文字が見つかったので、ここが空白区切りの単語の先頭になる。
      if (searchForWordStart) {
        return { row, col: firstNonWhitespace };
      } else {
        const endCol = findBigWordEndInLine(line, firstNonWhitespace);
        if (endCol !== null) {
          return { row, col: endCol };
        }
      }
    }
  }

  // If no words in later lines, return the first empty line we found
  // 後続の行に単語がなければ、最初に見つけた空行を返す。
  if (firstEmptyRow !== null) {
    return { row: firstEmptyRow, col: 0 };
  }

  return null;
};

// Find previous big word across lines
// 行をまたいで、空白区切りの前の単語を探す。
export const findPrevBigWordAcrossLines = (
  lines: string[],
  cursorRow: number,
  cursorCol: number,
): { row: number; col: number } | null => {
  // First try current line
  // まず現在の行を調べる。
  const currentLine = lines[cursorRow] || '';
  const colInCurrentLine = findPrevBigWordStartInLine(currentLine, cursorCol);

  if (colInCurrentLine !== null) {
    return { row: cursorRow, col: colInCurrentLine };
  }

  // Search previous lines
  // それより前の行を調べる。
  for (let row = cursorRow - 1; row >= 0; row--) {
    const line = lines[row] || '';
    const chars = toCodePoints(line);

    if (chars.length === 0) continue;

    // Find last big word start
    // 最後の空白区切りの単語の先頭を探す。
    let lastWordStart = chars.length;
    while (lastWordStart > 0 && isWhitespace(chars[lastWordStart - 1])) {
      lastWordStart--;
    }

    if (lastWordStart > 0) {
      const wordStart = findPrevBigWordStartInLine(line, lastWordStart);
      if (wordStart !== null) {
        return { row, col: wordStart };
      }
    }
  }

  return null;
};

// Helper functions for vim line operations
// Vim の行単位の操作を扱う補助関数
export const getPositionFromOffsets = (
  startOffset: number,
  endOffset: number,
  lines: string[],
) => {
  let offset = 0;
  let startRow = 0;
  let startCol = 0;
  let endRow = 0;
  let endCol = 0;

  // Find start position
  // 開始位置を探す。
  for (let i = 0; i < lines.length; i++) {
    const lineLength = lines[i].length + 1; // +1 for newline （改行の分を 1 加える。）
    if (offset + lineLength > startOffset) {
      startRow = i;
      startCol = startOffset - offset;
      break;
    }
    offset += lineLength;
  }

  // Find end position
  // 終了位置を探す。
  offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const lineLength = lines[i].length + (i < lines.length - 1 ? 1 : 0); // +1 for newline except last line（最終行以外では改行の1文字分を加える。）
    if (offset + lineLength >= endOffset) {
      endRow = i;
      endCol = endOffset - offset;
      break;
    }
    offset += lineLength;
  }

  return { startRow, startCol, endRow, endCol };
};

export const getLineRangeOffsets = (
  startRow: number,
  lineCount: number,
  lines: string[],
) => {
  let startOffset = 0;

  // Calculate start offset
  // 開始位置のオフセットを計算する。
  for (let i = 0; i < startRow; i++) {
    startOffset += lines[i].length + 1; // +1 for newline （改行の分を 1 加える。）
  }

  // Calculate end offset
  // 終了位置のオフセットを計算する。
  let endOffset = startOffset;
  for (let i = 0; i < lineCount; i++) {
    const lineIndex = startRow + i;
    if (lineIndex < lines.length) {
      endOffset += lines[lineIndex].length;
      if (lineIndex < lines.length - 1) {
        endOffset += 1; // +1 for newline （改行の分を 1 加える。）
      }
    }
  }

  return { startOffset, endOffset };
};

export const replaceRangeInternal = (
  state: TextBufferState,
  startRow: number,
  startCol: number,
  endRow: number,
  endCol: number,
  text: string,
): TextBufferState => {
  const currentLine = (row: number) => state.lines[row] || '';
  const currentLineLen = (row: number) => cpLen(currentLine(row));
  const clamp = (value: number, min: number, max: number) =>
    Math.min(Math.max(value, min), max);

  if (
    startRow > endRow ||
    (startRow === endRow && startCol > endCol) ||
    startRow < 0 ||
    startCol < 0 ||
    endRow >= state.lines.length ||
    (endRow < state.lines.length && endCol > currentLineLen(endRow))
  ) {
    return state; // Invalid range（範囲指定が無効な場合。）
  }

  const newLines = [...state.lines];

  const sCol = clamp(startCol, 0, currentLineLen(startRow));
  const eCol = clamp(endCol, 0, currentLineLen(endRow));

  const prefix = cpSlice(currentLine(startRow), 0, sCol);
  const suffix = cpSlice(currentLine(endRow), eCol);

  const normalisedReplacement = text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  const replacementParts = normalisedReplacement.split('\n');

  // The combined first line of the new text
  // 新しいテキストの先頭部分をつないだ1行。
  const firstLine = prefix + replacementParts[0];

  if (replacementParts.length === 1) {
    // No newlines in replacement: combine prefix, replacement, and suffix on one line.
    // 置換する文字列に改行がなければ、手前の文字列、置換内容、後ろの文字列を1行につなぐ。
    newLines.splice(startRow, endRow - startRow + 1, firstLine + suffix);
  } else {
    // Newlines in replacement: create new lines.
    // 置換する文字列に改行が含まれる場合は、複数の行を作る。
    const lastLine = replacementParts[replacementParts.length - 1] + suffix;
    const middleLines = replacementParts.slice(1, -1);
    newLines.splice(
      startRow,
      endRow - startRow + 1,
      firstLine,
      ...middleLines,
      lastLine,
    );
  }

  const finalCursorRow = startRow + replacementParts.length - 1;
  const finalCursorCol =
    (replacementParts.length > 1 ? 0 : sCol) +
    cpLen(replacementParts[replacementParts.length - 1]);

  return {
    ...state,
    lines: newLines,
    cursorRow: Math.min(Math.max(finalCursorRow, 0), newLines.length - 1),
    cursorCol: Math.max(
      0,
      Math.min(finalCursorCol, cpLen(newLines[finalCursorRow] || '')),
    ),
    preferredCol: null,
  };
};

export interface Viewport {
  height: number;
  width: number;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

/* ────────────────────────────────────────────────────────────────────────── */

interface UseTextBufferProps {
  initialText?: string;
  initialCursorOffset?: number;
  viewport: Viewport; // Viewport dimensions needed for scrolling（スクロールの計算に使う表示領域の寸法。）
  stdin?: NodeJS.ReadStream | null; // For external editor（外部エディターとの連携に使う。）
  setRawMode?: (mode: boolean) => void; // For external editor（外部エディターとの連携に使う。）
  onChange?: (text: string) => void; // Callback for when text changes（テキストが変わったときに呼ぶコールバック。）
  escapePastedPaths?: boolean;
  shellModeActive?: boolean; // Whether the text buffer is in shell mode（テキストバッファがシェルモードかどうか。）
  inputFilter?: (text: string) => string; // Optional filter for input text（入力するテキストに適用する任意のフィルター。）
  singleLine?: boolean;
  getPreferredEditor?: () => EditorType | undefined;
}

export interface UndoHistoryEntry {
  lines: string[];
  cursorRow: number;
  cursorCol: number;
  pastedContent: Record<string, string>;
  expandedPaste: ExpandedPasteInfo | null;
  imagePastedContent: Record<number, PastedContent>;
  nextImagePasteId: number;
}

/**
 * Composer state captured for a stash / restore round trip. Shares its shape
 * with the undo stack entry: both need text, cursor, paste expansion state and
 * both paste maps to restore a buffer without losing pasted content.
 */
// 下書きの一時保管と復元で保持する入力欄の状態。
// 元に戻す操作の履歴と同じ形式を使う。
// どちらも貼り付けの内容を失わず復元するために、本文、カーソル位置、貼り付けの展開状態、および貼り付けに関する2つのマップが必要。
export type TextBufferSnapshot = UndoHistoryEntry;

function calculateInitialCursorPosition(
  initialLines: string[],
  offset: number,
): [number, number] {
  let remainingChars = offset;
  let row = 0;
  while (row < initialLines.length) {
    const lineLength = cpLen(initialLines[row]);
    // Add 1 for the newline character (except for the last line)
    // 最終行を除き、改行1文字分を加える。
    const totalCharsInLineAndNewline =
      lineLength + (row < initialLines.length - 1 ? 1 : 0);

    if (remainingChars <= lineLength) {
      // Cursor is on this line
      // カーソルはこの行にある。
      return [row, remainingChars];
    }
    remainingChars -= totalCharsInLineAndNewline;
    row++;
  }
  // Offset is beyond the text, place cursor at the end of the last line
  // 指定位置が本文の末尾を越えているので、カーソルを最終行の末尾に置く。
  if (initialLines.length > 0) {
    const lastRow = initialLines.length - 1;
    return [lastRow, cpLen(initialLines[lastRow])];
  }
  return [0, 0]; // Default for empty text（本文が空の場合の既定位置。）
}

export function offsetToLogicalPos(
  text: string,
  offset: number,
): [number, number] {
  let row = 0;
  let col = 0;
  let currentOffset = 0;

  if (offset === 0) return [0, 0];

  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineLength = cpLen(line);
    const lineLengthWithNewline = lineLength + (i < lines.length - 1 ? 1 : 0);

    if (offset <= currentOffset + lineLength) {
      // Check against lineLength first
      // まず、その行の長さと比較する。
      row = i;
      col = offset - currentOffset;
      return [row, col];
    } else if (offset <= currentOffset + lineLengthWithNewline) {
      // Check if offset is the newline itself
      // 指定位置が改行自体を指しているか調べる。
      row = i;
      col = lineLength; // Position cursor at the end of the current line content（カーソルを現在の行の本文末尾に置く。）
      // If the offset IS the newline, and it's not the last line, advance to next line, col 0
      // 指定位置が改行で、次の行がある場合は、次の行の先頭に移す。
      if (
        offset === currentOffset + lineLengthWithNewline &&
        i < lines.length - 1
      ) {
        return [i + 1, 0];
      }
      return [row, col]; // Otherwise, it's at the end of the current line content（それ以外の場合は、現在の行の本文末尾に当たる。）
    }
    currentOffset += lineLengthWithNewline;
  }

  // If offset is beyond the text length, place cursor at the end of the last line
  // or [0,0] if text is empty
  // 本文を越えた位置が指定されたら最終行の末尾に置く。
  // 空の本文なら行0、列0に置く。
  if (lines.length > 0) {
    row = lines.length - 1;
    col = cpLen(lines[row]);
  } else {
    row = 0;
    col = 0;
  }
  return [row, col];
}

/**
 * Converts logical row/col position to absolute text offset
 * Inverse operation of offsetToLogicalPos
 */
// 論理上の行と列から、本文の先頭からのオフセットを求める。
// offsetToLogicalPos の逆変換。
export function logicalPosToOffset(
  lines: string[],
  row: number,
  col: number,
): number {
  let offset = 0;

  // Clamp row to valid range
  // 行番号を存在する行の範囲に収める。
  const actualRow = Math.min(row, lines.length - 1);

  // Add lengths of all lines before the target row
  // 対象の行より前のすべての行の長さを加える。
  for (let i = 0; i < actualRow; i++) {
    offset += cpLen(lines[i]) + 1; // +1 for newline （改行の分を 1 加える。）
  }

  // Add column offset within the target row
  // 対象の行の先頭からの列位置を加える。
  if (actualRow >= 0 && actualRow < lines.length) {
    offset += Math.min(col, cpLen(lines[actualRow]));
  }

  return offset;
}
/**
 * Transformations allow for the CLI to render terse representations of things like file paths
 * (e.g., "@some/path/to/an/image.png" to "[Image image.png]")
 * When the cursor enters a transformed representation, it expands to reveal the logical representation.
 * (e.g., "[Image image.png]" to "@some/path/to/an/image.png")
 */
// 表示の変換により、画像ファイルのフルパスなどを短いラベルで表せる。
// カーソルがその部分に入ると、元のパスのような論理上の内容に展開する。
export interface Transformation {
  logStart: number;
  logEnd: number;
  logicalText: string;
  collapsedText: string;
  type: 'image' | 'paste';
  id?: string; // For paste placeholders and inline image placeholders（貼り付けたテキストとインライン画像の仮表示に使う。）
}

const IMAGE_EXTENSION_PATTERN = '(?:png|jpg|jpeg|gif|webp)';

export const IMAGE_PASTE_PLACEHOLDER_REGEX = /\[Image #(\d+)\]/g;

export const imagePathRegex =
  new RegExp(
    `@(?:"[^"\\r\\n]*?\\.${IMAGE_EXTENSION_PATTERN}"|(?:\\\\.|[^\\s\\r\\n\\\\])+?\\.${IMAGE_EXTENSION_PATTERN}\\b)`,
    'gi',
  );

export function getTransformedImagePath(filePath: string): string {
  const raw = filePath;

  // Ignore leading @ when stripping directories, but keep it for simple '@file.png'
  // ディレクトリ部分を取り除くときは先頭の @ を除く。
  // ただし、ファイル名だけの @file.png では残す。
  let withoutAt = raw.startsWith('@') ? raw.slice(1) : raw;

  // At-command syntax allows quoted paths (`@"C:\path with spaces\image.png"`).
  // Strip those wrapper quotes before deriving the display filename on every
  // platform; otherwise the closing quote can render as a dangling text token.
  // @ 参照では空白を含むパスを引用符で囲める。
  // 表示用のファイル名を取り出す前にどの OS でも外側の引用符を外し、閉じ引用符だけが余分に表示されるのを防ぐ。
  if (
    withoutAt.length >= 2 &&
    withoutAt.startsWith('"') &&
    withoutAt.endsWith('"')
  ) {
    withoutAt = withoutAt.slice(1, -1);
  }

  // Unescape POSIX-style escaped paths, but keep Windows separators intact even
  // when this code is exercised by tests on non-Windows hosts.
  // POSIX 形式のパスのエスケープを解除する。
  // Windows 形式の区切りは、Windows 以外でテストしている場合もそのまま残す。
  const looksLikeWindowsPath = /^[a-zA-Z]:\\|^\\\\/.test(withoutAt);
  const unescaped = looksLikeWindowsPath ? withoutAt : unescapePath(withoutAt);

  // Find last directory separator, supporting both POSIX and Windows styles
  // POSIX と Windows の両方に対応し、最後のディレクトリ区切りを探す。
  const lastSepIndex = Math.max(
    unescaped.lastIndexOf('/'),
    unescaped.lastIndexOf('\\'),
  );

  // If we saw a separator, take the segment after it; otherwise fall back to the unescaped string
  // 区切りがあればその後の名前を取り、なければエスケープを解除した文字列を使う。
  const fileName =
    lastSepIndex >= 0 ? unescaped.slice(lastSepIndex + 1) : unescaped;

  const extension = path.extname(fileName);
  const baseName = path.basename(fileName, extension);
  const maxBaseLength = 10;

  const truncatedBase =
    baseName.length > maxBaseLength
      ? `...${baseName.slice(-maxBaseLength)}`
      : baseName;

  return `[Image ${truncatedBase}${extension}]`;
}

const transformationsCache = new LRUCache<string, Transformation[]>(
  LRU_BUFFER_PERF_CACHE_LIMIT,
);

export function calculateTransformationsForLine(
  line: string,
): Transformation[] {
  const cached = transformationsCache.get(line);
  if (cached) {
    return cached;
  }

  const transformations: Transformation[] = [];

  // 1. Detect image paths
  // 画像のパスを検出する。
  imagePathRegex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = imagePathRegex.exec(line)) !== null) {
    const logicalText = match[0];
    const logStart = cpLen(line.substring(0, match.index));
    const logEnd = logStart + cpLen(logicalText);

    transformations.push({
      logStart,
      logEnd,
      logicalText,
      collapsedText: getTransformedImagePath(logicalText),
      type: 'image',
    });
  }

  // 2. Detect inline image paste placeholders
  // 貼り付けたインライン画像の仮表示を検出する。
  const imagePasteRegex = new RegExp(IMAGE_PASTE_PLACEHOLDER_REGEX.source, 'g');
  while ((match = imagePasteRegex.exec(line)) !== null) {
    const logicalText = match[0];
    const logStart = cpLen(line.substring(0, match.index));
    const logEnd = logStart + cpLen(logicalText);

    transformations.push({
      logStart,
      logEnd,
      logicalText,
      collapsedText: logicalText,
      type: 'image',
      id: match[1],
    });
  }

  // 3. Detect paste placeholders
  // 貼り付けたテキストの仮表示を検出する。
  const pasteRegex = new RegExp(PASTED_TEXT_PLACEHOLDER_REGEX.source, 'g');
  while ((match = pasteRegex.exec(line)) !== null) {
    const logicalText = match[0];
    const logStart = cpLen(line.substring(0, match.index));
    const logEnd = logStart + cpLen(logicalText);

    transformations.push({
      logStart,
      logEnd,
      logicalText,
      collapsedText: logicalText,
      type: 'paste',
      id: logicalText,
    });
  }

  // Sort transformations by logStart to maintain consistency
  // 変換対象を論理上の開始位置 logStart の順に並べ、順序を一貫させる。
  transformations.sort((a, b) => a.logStart - b.logStart);

  transformationsCache.set(line, transformations);

  return transformations;
}

export function calculateTransformations(lines: string[]): Transformation[][] {
  return lines.map((ln) => calculateTransformationsForLine(ln));
}

export function getTransformUnderCursor(
  row: number,
  col: number,
  spansByLine: Transformation[][],
  options: { includeEdge?: boolean } = {},
): Transformation | null {
  const spans = spansByLine[row];
  if (!spans || spans.length === 0) return null;
  for (const span of spans) {
    if (
      col >= span.logStart &&
      (options.includeEdge ? col <= span.logEnd : col < span.logEnd)
    ) {
      return span;
    }
    if (col < span.logStart) break;
  }
  return null;
}

export interface ExpandedPasteInfo {
  id: string;
  startLine: number;
  lineCount: number;
  prefix: string;
  suffix: string;
}

/**
 * Check if a line index falls within an expanded paste region.
 * Returns the paste placeholder ID if found, null otherwise.
 */
// 指定行が展開済みの貼り付け範囲に含まれるかを調べる。
// 含まれていれば対応する仮表示の ID、なければ null を返す。
export function getExpandedPasteAtLine(
  lineIndex: number,
  expandedPaste: ExpandedPasteInfo | null,
): string | null {
  if (
    expandedPaste &&
    lineIndex >= expandedPaste.startLine &&
    lineIndex < expandedPaste.startLine + expandedPaste.lineCount
  ) {
    return expandedPaste.id;
  }
  return null;
}

/**
 * Surgery for expanded paste regions when lines are added or removed.
 * Adjusts startLine indices and detaches any region that is partially or fully deleted.
 */
// 行の追加や削除に合わせ、展開済みの貼り付け範囲を更新する。
// 開始行をずらし、一部または全部を削除された範囲は貼り付けとの対応を外す。
export function shiftExpandedRegions(
  expandedPaste: ExpandedPasteInfo | null,
  changeStartLine: number,
  lineDelta: number,
  changeEndLine?: number, // Inclusive（端の値を含む。）
): {
  newInfo: ExpandedPasteInfo | null;
  isDetached: boolean;
} {
  if (!expandedPaste) return { newInfo: null, isDetached: false };

  const effectiveEndLine = changeEndLine ?? changeStartLine;
  const infoEndLine = expandedPaste.startLine + expandedPaste.lineCount - 1;

  // 1. Check for overlap/intersection with the changed range
  // 編集範囲と貼り付け範囲に重なりがあるかを確認する。
  const isOverlapping =
    changeStartLine <= infoEndLine &&
    effectiveEndLine >= expandedPaste.startLine;

  if (isOverlapping) {
    // If the change is a deletion (lineDelta < 0) that touches this region, we detach.
    // If it's an insertion, we only detach if it's a multi-line insertion (lineDelta > 0)
    // that isn't at the very start of the region (which would shift it).
    // Regular character typing (lineDelta === 0) does NOT detach.
    // 行の削除が範囲にかかったら、貼り付けとの対応を外す。
    // 行を増やす挿入は、範囲の先頭なら範囲全体をずらし、途中なら対応を外す。
    // 行数が変わらない通常の文字入力では対応を保つ。
    if (
      lineDelta < 0 ||
      (lineDelta > 0 &&
        changeStartLine > expandedPaste.startLine &&
        changeStartLine <= infoEndLine)
    ) {
      return { newInfo: null, isDetached: true };
    }
  }

  // 2. Shift regions that start at or after the change point
  // 変更箇所以降から始まる範囲の開始位置をずらす。
  if (expandedPaste.startLine >= changeStartLine) {
    return {
      newInfo: {
        ...expandedPaste,
        startLine: expandedPaste.startLine + lineDelta,
      },
      isDetached: false,
    };
  }

  return { newInfo: expandedPaste, isDetached: false };
}

/**
 * Detach any expanded paste region if the cursor is within it.
 * This converts the expanded content to regular text that can no longer be collapsed.
 * Returns the state unchanged if cursor is not in an expanded region.
 */
// カーソルが展開済みの貼り付け範囲にあれば、貼り付けとの対応を外して通常のテキストにし、再び折りたためないようにする。
// 範囲外なら状態をそのまま返す。
export function detachExpandedPaste(state: TextBufferState): TextBufferState {
  const expandedId = getExpandedPasteAtLine(
    state.cursorRow,
    state.expandedPaste,
  );
  if (!expandedId) return state;

  const { [expandedId]: _, ...newPastedContent } = state.pastedContent;
  return {
    ...state,
    expandedPaste: null,
    pastedContent: newPastedContent,
  };
}

/**
 * Represents an atomic placeholder that should be deleted as a unit.
 * Extensible to support future placeholder types.
 */
// 全体をひとまとまりとして削除する仮表示を表す。
// 別の種類の仮表示も追加できる。
interface AtomicPlaceholder {
  start: number; // Start position in logical text（論理テキスト内の開始位置。）
  end: number; // End position in logical text（論理テキスト内の終了位置。）
  type: 'paste' | 'image'; // Type for cleanup logic（後始末の方法を選ぶための種類。）
  id?: string; // For paste placeholders: the pastedContent key（貼り付けの仮表示の場合は pastedContent のキー。）
}

/**
 * Find atomic placeholder at cursor for backspace (cursor at end).
 * Checks all placeholder types in priority order.
 */
// Backspace で一括削除するため、カーソルの直前で終わる仮表示を探す。
// すべての種類を優先順に調べる。
function findAtomicPlaceholderForBackspace(
  line: string,
  cursorCol: number,
  transformations: Transformation[],
): AtomicPlaceholder | null {
  for (const transform of transformations) {
    if (cursorCol === transform.logEnd) {
      return {
        start: transform.logStart,
        end: transform.logEnd,
        type: transform.type,
        id: transform.id,
      };
    }
  }

  return null;
}

/**
 * Find atomic placeholder at cursor for delete (cursor at start).
 */
// Delete で一括削除するため、カーソル位置から始まる仮表示を探す。
function findAtomicPlaceholderForDelete(
  line: string,
  cursorCol: number,
  transformations: Transformation[],
): AtomicPlaceholder | null {
  for (const transform of transformations) {
    if (cursorCol === transform.logStart) {
      return {
        start: transform.logStart,
        end: transform.logEnd,
        type: transform.type,
        id: transform.id,
      };
    }
  }

  return null;
}

export function calculateTransformedLine(
  logLine: string,
  logIndex: number,
  logicalCursor: [number, number],
  transformations: Transformation[],
): { transformedLine: string; transformedToLogMap: number[] } {
  let transformedLine = '';
  const transformedToLogMap: number[] = [];
  let lastLogPos = 0;

  const cursorIsOnThisLine = logIndex === logicalCursor[0];
  const cursorCol = logicalCursor[1];

  for (const transform of transformations) {
    const textBeforeTransformation = cpSlice(
      logLine,
      lastLogPos,
      transform.logStart,
    );
    transformedLine += textBeforeTransformation;
    for (let i = 0; i < cpLen(textBeforeTransformation); i++) {
      transformedToLogMap.push(lastLogPos + i);
    }

    const isExpanded =
      transform.type === 'image' &&
      cursorIsOnThisLine &&
      cursorCol >= transform.logStart &&
      cursorCol <= transform.logEnd;
    const transformedText = isExpanded
      ? transform.logicalText
      : transform.collapsedText;
    transformedLine += transformedText;

    // Map transformed characters back to logical characters
    // 表示変換後の文字を元の論理テキストの文字に対応付ける。
    const transformedLen = cpLen(transformedText);
    if (isExpanded) {
      for (let i = 0; i < transformedLen; i++) {
        transformedToLogMap.push(transform.logStart + i);
      }
    } else {
      // Collapsed: distribute transformed positions monotonically across the raw span.
      // This preserves ordering across wrapped slices so logicalToVisualMap has
      // increasing startColInLogical and visual cursor mapping remains consistent.
      // 折りたたみ表示では、変換後の各位置を元の範囲に順序を保って割り当てる。
      // 折り返した各区間でも logicalToVisualMap の startColInLogical が増加する順を保ち、論理位置と表示カーソルの対応が崩れないようにする。
      const logicalLength = Math.max(0, transform.logEnd - transform.logStart);
      for (let i = 0; i < transformedLen; i++) {
        // Map the i-th transformed code point into [logStart, logEnd)
        // 変換後の i 番目のコードポイントを、logStart 以上 logEnd 未満の位置に対応付ける。
        const transformationToLogicalOffset =
          logicalLength === 0
            ? 0
            : Math.floor((i * logicalLength) / transformedLen);
        const transformationToLogicalIndex =
          transform.logStart +
          Math.min(
            transformationToLogicalOffset,
            Math.max(logicalLength - 1, 0),
          );
        transformedToLogMap.push(transformationToLogicalIndex);
      }
    }
    lastLogPos = transform.logEnd;
  }

  // Append text after last transform
  // 最後の変換箇所より後ろのテキストを追加する。
  const remainingUntransformedText = cpSlice(logLine, lastLogPos);
  transformedLine += remainingUntransformedText;
  for (let i = 0; i < cpLen(remainingUntransformedText); i++) {
    transformedToLogMap.push(lastLogPos + i);
  }

  // For a cursor at the very end of the transformed line
  // 変換後の行の末尾にカーソルがある場合の対応。
  transformedToLogMap.push(cpLen(logLine));

  return { transformedLine, transformedToLogMap };
}

export interface VisualLayout {
  visualLines: string[];
  // For each logical line, an array of [visualLineIndex, startColInLogical]
  // 各論理行について、[visualLineIndex, startColInLogical] の配列を保持する。
  logicalToVisualMap: Array<Array<[number, number]>>;
  // For each visual line, its [logicalLineIndex, startColInLogical]
  // 各表示行に対応する [logicalLineIndex, startColInLogical]。
  visualToLogicalMap: Array<[number, number]>;
  // Image paths are transformed (e.g., "@some/path/to/an/image.png" to "[Image image.png]")
  // For each logical line, an array that maps each transformedCol to a logicalCol
  // 画像のパスなどを短いラベルに変換して表示する。
  // 各論理行について、変換後の各列と元の論理列の対応を配列で保持する。
  transformedToLogicalMaps: number[][];
  // For each visual line, its [startColInTransformed]
  // 各表示行の先頭が、表示変換後の行のどの列に当たるかを保持する。
  visualToTransformedMap: number[];
}

// Caches for layout calculation
// レイアウトの計算結果を保持するキャッシュ
interface LineLayoutResult {
  visualLines: string[];
  logicalToVisualMap: Array<[number, number]>;
  visualToLogicalMap: Array<[number, number]>;
  transformedToLogMap: number[];
  visualToTransformedMap: number[];
}

const lineLayoutCache = new LRUCache<string, LineLayoutResult>(
  LRU_BUFFER_PERF_CACHE_LIMIT,
);

function getLineLayoutCacheKey(
  line: string,
  viewportWidth: number,
  isCursorOnLine: boolean,
  cursorCol: number,
): string {
  // Most lines (99.9% in a large buffer) are not cursor lines.
  // We use a simpler key for them to reduce string allocation overhead.
  // 大きなバッファではほぼすべての行（99.9%）にカーソルがない。
  // そうした行のキーを簡単にし、文字列の割り当てにかかる負担を減らす。
  if (!isCursorOnLine) {
    return `${viewportWidth}:N:${line}`;
  }
  return `${viewportWidth}:C:${cursorCol}:${line}`;
}

// Calculates the visual wrapping of lines and the mapping between logical and visual coordinates.
// This is an expensive operation and should be memoized.
// 表示上の折り返しと、論理座標・表示座標の対応を計算する。
// 負荷の高い操作なので、結果をメモ化する。
function calculateLayout(
  logicalLines: string[],
  viewportWidth: number,
  logicalCursor: [number, number],
): VisualLayout {
  const visualLines: string[] = [];
  const logicalToVisualMap: Array<Array<[number, number]>> = [];
  const visualToLogicalMap: Array<[number, number]> = [];
  const transformedToLogicalMaps: number[][] = [];
  const visualToTransformedMap: number[] = [];

  logicalLines.forEach((logLine, logIndex) => {
    logicalToVisualMap[logIndex] = [];

    const isCursorOnLine = logIndex === logicalCursor[0];
    const cacheKey = getLineLayoutCacheKey(
      logLine,
      viewportWidth,
      isCursorOnLine,
      logicalCursor[1],
    );
    const cached = lineLayoutCache.get(cacheKey);

    if (cached) {
      const visualLineOffset = visualLines.length;
      visualLines.push(...cached.visualLines);
      cached.logicalToVisualMap.forEach(([relVisualIdx, logCol]) => {
        logicalToVisualMap[logIndex].push([
          visualLineOffset + relVisualIdx,
          logCol,
        ]);
      });
      cached.visualToLogicalMap.forEach(([, logCol]) => {
        visualToLogicalMap.push([logIndex, logCol]);
      });
      transformedToLogicalMaps[logIndex] = cached.transformedToLogMap;
      visualToTransformedMap.push(...cached.visualToTransformedMap);
      return;
    }

    // Not in cache, calculate
    // キャッシュにないので計算する。
    const transformations = calculateTransformationsForLine(logLine);
    const { transformedLine, transformedToLogMap } = calculateTransformedLine(
      logLine,
      logIndex,
      logicalCursor,
      transformations,
    );

    const lineVisualLines: string[] = [];
    const lineLogicalToVisualMap: Array<[number, number]> = [];
    const lineVisualToLogicalMap: Array<[number, number]> = [];
    const lineVisualToTransformedMap: number[] = [];

    if (transformedLine.length === 0) {
      // Handle empty logical line
      // 空の論理行を処理する。
      lineLogicalToVisualMap.push([0, 0]);
      lineVisualToLogicalMap.push([logIndex, 0]);
      lineVisualToTransformedMap.push(0);
      lineVisualLines.push('');
    } else {
      // Non-empty logical line
      // 内容がある論理行。
      let currentPosInLogLine = 0; // Tracks position within the current logical line (code point index)（現在の論理行の中の位置を、コードポイントのインデックスで記録する。）
      const codePointsInLogLine = toCodePoints(transformedLine);

      while (currentPosInLogLine < codePointsInLogLine.length) {
        let currentChunk = '';
        let currentChunkVisualWidth = 0;
        let numCodePointsInChunk = 0;
        let lastWordBreakPoint = -1; // Index in codePointsInLogLine for word break（語の区切りとなる codePointsInLogLine 内の位置。）
        let numCodePointsAtLastWordBreak = 0;

        // Iterate through code points to build the current visual line (chunk)
        // コードポイントを順に読み、現在の表示行に入る部分を作る。
        for (let i = currentPosInLogLine; i < codePointsInLogLine.length; i++) {
          const char = codePointsInLogLine[i];
          const charVisualWidth = getCachedStringWidth(char);

          if (currentChunkVisualWidth + charVisualWidth > viewportWidth) {
            // Character would exceed viewport width
            // この文字を加えると表示領域の幅を超える。
            if (
              lastWordBreakPoint !== -1 &&
              numCodePointsAtLastWordBreak > 0 &&
              currentPosInLogLine + numCodePointsAtLastWordBreak < i
            ) {
              // We have a valid word break point to use, and it's not the start of the current segment
              // 現在の区間の先頭以外に、折り返しに使える語の区切りが見つかっている。
              currentChunk = codePointsInLogLine
                .slice(
                  currentPosInLogLine,
                  currentPosInLogLine + numCodePointsAtLastWordBreak,
                )
                .join('');
              numCodePointsInChunk = numCodePointsAtLastWordBreak;
            } else {
              // No word break, or word break is at the start of this potential chunk, or word break leads to empty chunk.
              // Hard break: take characters up to viewportWidth, or just the current char if it alone is too wide.
              // 語の区切りがないか、そこを使うと空行になる場合は、表示領域に収まる文字までで折り返す。
              // 1文字だけで幅を超えるなら、その文字を1行として扱う。
              if (
                numCodePointsInChunk === 0 &&
                charVisualWidth > viewportWidth
              ) {
                // Single character is wider than viewport, take it anyway
                // 1文字だけで表示領域より広い場合でも、その文字を取り込む。
                currentChunk = char;
                numCodePointsInChunk = 1;
              }
            }
            break; // Break from inner loop to finalize this chunk（内側のループを抜けて、この表示行を確定する。）
          }

          currentChunk += char;
          currentChunkVisualWidth += charVisualWidth;
          numCodePointsInChunk++;

          // Check for word break opportunity (space)
          // 空白で語を区切って折り返せるか調べる。
          if (char === ' ') {
            lastWordBreakPoint = i; // Store code point index of the space（空白のコードポイントの位置を記録する。）
            // Store the state *before* adding the space, if we decide to break here.
            // ここで折り返す場合に備え、空白を加える前の状態を保存する。
            numCodePointsAtLastWordBreak = numCodePointsInChunk - 1; // Chars *before* the space（空白より前にある文字数。）
          }
        }

        if (
          numCodePointsInChunk === 0 &&
          currentPosInLogLine < codePointsInLogLine.length
        ) {
          const firstChar = codePointsInLogLine[currentPosInLogLine];
          currentChunk = firstChar;
          numCodePointsInChunk = 1;
        }

        const logicalStartCol = transformedToLogMap[currentPosInLogLine] ?? 0;
        lineLogicalToVisualMap.push([lineVisualLines.length, logicalStartCol]);
        lineVisualToLogicalMap.push([logIndex, logicalStartCol]);
        lineVisualToTransformedMap.push(currentPosInLogLine);
        lineVisualLines.push(currentChunk);

        const logicalStartOfThisChunk = currentPosInLogLine;
        currentPosInLogLine += numCodePointsInChunk;

        if (
          logicalStartOfThisChunk + numCodePointsInChunk <
            codePointsInLogLine.length &&
          currentPosInLogLine < codePointsInLogLine.length &&
          codePointsInLogLine[currentPosInLogLine] === ' '
        ) {
          currentPosInLogLine++;
        }
      }
    }

    // Cache the result for this line
    // この行の計算結果をキャッシュに保存する。
    lineLayoutCache.set(cacheKey, {
      visualLines: lineVisualLines,
      logicalToVisualMap: lineLogicalToVisualMap,
      visualToLogicalMap: lineVisualToLogicalMap,
      transformedToLogMap,
      visualToTransformedMap: lineVisualToTransformedMap,
    });

    const visualLineOffset = visualLines.length;
    visualLines.push(...lineVisualLines);
    lineLogicalToVisualMap.forEach(([relVisualIdx, logCol]) => {
      logicalToVisualMap[logIndex].push([
        visualLineOffset + relVisualIdx,
        logCol,
      ]);
    });
    lineVisualToLogicalMap.forEach(([, logCol]) => {
      visualToLogicalMap.push([logIndex, logCol]);
    });
    transformedToLogicalMaps[logIndex] = transformedToLogMap;
    visualToTransformedMap.push(...lineVisualToTransformedMap);
  });

  // If the entire logical text was empty, ensure there's one empty visual line.
  // 論理テキスト全体が空でも、空の表示行を1つ用意する。
  if (
    logicalLines.length === 0 ||
    (logicalLines.length === 1 && logicalLines[0] === '')
  ) {
    if (visualLines.length === 0) {
      visualLines.push('');
      if (!logicalToVisualMap[0]) logicalToVisualMap[0] = [];
      logicalToVisualMap[0].push([0, 0]);
      visualToLogicalMap.push([0, 0]);
      visualToTransformedMap.push(0);
    }
  }

  return {
    visualLines,
    logicalToVisualMap,
    visualToLogicalMap,
    transformedToLogicalMaps,
    visualToTransformedMap,
  };
}

// Calculates the visual cursor position based on a pre-calculated layout.
// This is a lightweight operation.
// 計算済みのレイアウトから、表示上のカーソル位置を求める。
// この処理の負荷は小さい。
function calculateVisualCursorFromLayout(
  layout: VisualLayout,
  logicalCursor: [number, number],
): [number, number] {
  const { logicalToVisualMap, visualLines, transformedToLogicalMaps } = layout;
  const [logicalRow, logicalCol] = logicalCursor;

  const segmentsForLogicalLine = logicalToVisualMap[logicalRow];

  if (!segmentsForLogicalLine || segmentsForLogicalLine.length === 0) {
    // This can happen for an empty document.
    // 文書が空の場合に起こり得る。
    return [0, 0];
  }

  // Find the segment where the logical column fits.
  // The segments are sorted by startColInLogical.
  // 論理列が入る区間を探す。
  // 区間は論理上の開始列 startColInLogical の順に並んでいる。
  let targetSegmentIndex = segmentsForLogicalLine.findIndex(
    ([, startColInLogical], index) => {
      const nextStartColInLogical =
        index + 1 < segmentsForLogicalLine.length
          ? segmentsForLogicalLine[index + 1][1]
          : Infinity;
      return (
        logicalCol >= startColInLogical && logicalCol < nextStartColInLogical
      );
    },
  );

  // If not found, it means the cursor is at the end of the logical line.
  // 見つからなければ、カーソルは論理行の末尾にある。
  if (targetSegmentIndex === -1) {
    if (logicalCol === 0) {
      targetSegmentIndex = 0;
    } else {
      targetSegmentIndex = segmentsForLogicalLine.length - 1;
    }
  }

  const [visualRow, startColInLogical] =
    segmentsForLogicalLine[targetSegmentIndex];

  // Find the coordinates in transformed space in order to conver to visual
  // 表示座標に変換するため、まず表示変換後の座標を求める。
  const transformedToLogicalMap = transformedToLogicalMaps[logicalRow] ?? [];
  let transformedCol = 0;
  for (let i = 0; i < transformedToLogicalMap.length; i++) {
    if (transformedToLogicalMap[i] > logicalCol) {
      transformedCol = Math.max(0, i - 1);
      break;
    }
    if (i === transformedToLogicalMap.length - 1) {
      transformedCol = transformedToLogicalMap.length - 1;
    }
  }
  let startColInTransformed = 0;
  while (
    startColInTransformed < transformedToLogicalMap.length &&
    transformedToLogicalMap[startColInTransformed] < startColInLogical
  ) {
    startColInTransformed++;
  }
  const clampedTransformedCol = Math.min(
    transformedCol,
    Math.max(0, transformedToLogicalMap.length - 1),
  );
  const visualCol = clampedTransformedCol - startColInTransformed;
  const clampedVisualCol = Math.min(
    Math.max(visualCol, 0),
    cpLen(visualLines[visualRow] ?? ''),
  );
  return [visualRow, clampedVisualCol];
}

// --- Start of reducer logic ---
// 状態を更新する reducer の処理

export interface TextBufferState {
  lines: string[];
  cursorRow: number;
  cursorCol: number;
  transformationsByLine: Transformation[][];
  preferredCol: number | null; // This is the logical character offset in the visual line（この表示行における論理上の文字位置。）
  undoStack: UndoHistoryEntry[];
  redoStack: UndoHistoryEntry[];
  clipboard: string | null;
  selectionAnchor: [number, number] | null;
  viewportWidth: number;
  viewportHeight: number;
  visualLayout: VisualLayout;
  pastedContent: Record<string, string>;
  expandedPaste: ExpandedPasteInfo | null;
  yankRegister: { text: string; linewise: boolean } | null;
  /** Inline image PastedContent entries, keyed by numeric ID (from [Image #N] placeholders). */
  // インライン画像の PastedContent を、仮表示 [Image #N] の数値 ID をキーに保持する。
  imagePastedContent: Record<number, PastedContent>;
  /** Monotonically-increasing counter for the next image paste ID. */
  // 次の画像貼り付け ID に使う、単調に増加するカウンター。
  nextImagePasteId: number;
}

const historyLimit = 100;

export const pushUndo = (currentState: TextBufferState): TextBufferState => {
  const snapshot: UndoHistoryEntry = {
    lines: [...currentState.lines],
    cursorRow: currentState.cursorRow,
    cursorCol: currentState.cursorCol,
    pastedContent: { ...currentState.pastedContent },
    expandedPaste: currentState.expandedPaste
      ? { ...currentState.expandedPaste }
      : null,
    imagePastedContent: { ...currentState.imagePastedContent },
    nextImagePasteId: currentState.nextImagePasteId,
  };
  const newStack = [...currentState.undoStack, snapshot];
  if (newStack.length > historyLimit) {
    newStack.shift();
  }
  return { ...currentState, undoStack: newStack, redoStack: [] };
};

function generatePastedTextId(
  content: string,
  lineCount: number,
  pastedContent: Record<string, string>,
): string {
  const base =
    lineCount > LARGE_PASTE_LINE_THRESHOLD
      ? `[Pasted Text: ${lineCount} lines]`
      : `[Pasted Text: ${content.length} chars]`;

  let id = base;
  let suffix = 2;
  while (pastedContent[id]) {
    id = base.replace(']', ` #${suffix}]`);
    suffix++;
  }
  return id;
}

function collectPlaceholderIdsFromLines(lines: string[]): Set<string> {
  const ids = new Set<string>();
  const pasteRegex = new RegExp(PASTED_TEXT_PLACEHOLDER_REGEX.source, 'g');
  for (const line of lines) {
    if (!line) continue;
    for (const match of line.matchAll(pasteRegex)) {
      const placeholderId = match[0];
      if (placeholderId) {
        ids.add(placeholderId);
      }
    }
  }
  return ids;
}

function pruneOrphanedPastedContent(
  pastedContent: Record<string, string>,
  expandedPasteId: string | null,
  beforeChangedLines: string[],
  allLines: string[],
): Record<string, string> {
  if (Object.keys(pastedContent).length === 0) return pastedContent;

  const beforeIds = collectPlaceholderIdsFromLines(beforeChangedLines);
  if (beforeIds.size === 0) return pastedContent;

  const afterIds = collectPlaceholderIdsFromLines(allLines);
  const removedIds = [...beforeIds].filter(
    (id) => !afterIds.has(id) && id !== expandedPasteId,
  );
  if (removedIds.length === 0) return pastedContent;

  const pruned = { ...pastedContent };
  for (const id of removedIds) {
    if (pruned[id]) {
      delete pruned[id];
    }
  }
  return pruned;
}

function cleanupAtomicPlaceholderContent(
  state: TextBufferState,
  placeholder: AtomicPlaceholder,
): Pick<TextBufferState, 'pastedContent' | 'imagePastedContent'> {
  let pastedContent = state.pastedContent;
  let imagePastedContent = state.imagePastedContent;

  if (placeholder.type === 'paste' && placeholder.id) {
    const { [placeholder.id]: _, ...remaining } = state.pastedContent;
    pastedContent = remaining;
  }

  if (placeholder.type === 'image' && placeholder.id) {
    const imageId = Number(placeholder.id);
    if (Number.isInteger(imageId)) {
      const { [imageId]: _, ...remaining } = state.imagePastedContent;
      imagePastedContent = remaining;
    }
  }

  return { pastedContent, imagePastedContent };
}

export type TextBufferAction =
  | { type: 'insert'; payload: string; isPaste?: boolean }
  | {
      type: 'set_text';
      payload: string;
      pushToUndo?: boolean;
      cursorPosition?: 'start' | 'end' | number;
    }
  | { type: 'add_pasted_content'; payload: { id: string; text: string } }
  | { type: 'restore_snapshot'; payload: TextBufferSnapshot }
  | { type: 'backspace' }
  | {
      type: 'move';
      payload: {
        dir: Direction;
      };
    }
  | {
      type: 'set_cursor';
      payload: {
        cursorRow: number;
        cursorCol: number;
        preferredCol: number | null;
      };
    }
  | { type: 'delete' }
  | { type: 'delete_word_left' }
  | { type: 'delete_word_right' }
  | { type: 'kill_line_right' }
  | { type: 'kill_line_left' }
  | { type: 'undo' }
  | { type: 'redo' }
  | {
      type: 'replace_range';
      payload: {
        startRow: number;
        startCol: number;
        endRow: number;
        endCol: number;
        text: string;
      };
    }
  | { type: 'move_to_offset'; payload: { offset: number } }
  | { type: 'create_undo_snapshot' }
  | { type: 'set_viewport'; payload: { width: number; height: number } }
  | { type: 'vim_delete_word_forward'; payload: { count: number } }
  | { type: 'vim_delete_word_backward'; payload: { count: number } }
  | { type: 'vim_delete_word_end'; payload: { count: number } }
  | { type: 'vim_delete_big_word_forward'; payload: { count: number } }
  | { type: 'vim_delete_big_word_backward'; payload: { count: number } }
  | { type: 'vim_delete_big_word_end'; payload: { count: number } }
  | { type: 'vim_change_word_forward'; payload: { count: number } }
  | { type: 'vim_change_word_backward'; payload: { count: number } }
  | { type: 'vim_change_word_end'; payload: { count: number } }
  | { type: 'vim_change_big_word_forward'; payload: { count: number } }
  | { type: 'vim_change_big_word_backward'; payload: { count: number } }
  | { type: 'vim_change_big_word_end'; payload: { count: number } }
  | { type: 'vim_delete_line'; payload: { count: number } }
  | { type: 'vim_change_line'; payload: { count: number } }
  | { type: 'vim_delete_to_end_of_line'; payload: { count: number } }
  | { type: 'vim_delete_to_start_of_line' }
  | { type: 'vim_change_to_end_of_line'; payload: { count: number } }
  | {
      type: 'vim_change_movement';
      payload: { movement: 'h' | 'j' | 'k' | 'l'; count: number };
    }
  // New vim actions for stateless command handling
  // 状態を持たずにコマンドを処理するための新しい Vim 操作。
  | { type: 'vim_move_left'; payload: { count: number } }
  | { type: 'vim_move_right'; payload: { count: number } }
  | { type: 'vim_move_up'; payload: { count: number } }
  | { type: 'vim_move_down'; payload: { count: number } }
  | { type: 'vim_move_word_forward'; payload: { count: number } }
  | { type: 'vim_move_word_backward'; payload: { count: number } }
  | { type: 'vim_move_word_end'; payload: { count: number } }
  | { type: 'vim_move_big_word_forward'; payload: { count: number } }
  | { type: 'vim_move_big_word_backward'; payload: { count: number } }
  | { type: 'vim_move_big_word_end'; payload: { count: number } }
  | { type: 'vim_delete_char'; payload: { count: number } }
  | { type: 'vim_insert_at_cursor' }
  | { type: 'vim_append_at_cursor' }
  | { type: 'vim_open_line_below' }
  | { type: 'vim_open_line_above' }
  | { type: 'vim_append_at_line_end' }
  | { type: 'vim_insert_at_line_start' }
  | { type: 'vim_move_to_line_start' }
  | { type: 'vim_move_to_line_end' }
  | { type: 'vim_move_to_first_nonwhitespace' }
  | { type: 'vim_move_to_first_line' }
  | { type: 'vim_move_to_last_line' }
  | { type: 'vim_move_to_line'; payload: { lineNumber: number } }
  | { type: 'vim_escape_insert_mode' }
  | { type: 'vim_delete_to_first_nonwhitespace' }
  | { type: 'vim_change_to_start_of_line' }
  | { type: 'vim_change_to_first_nonwhitespace' }
  | { type: 'vim_delete_to_first_line'; payload: { count: number } }
  | { type: 'vim_delete_to_last_line'; payload: { count: number } }
  | { type: 'vim_delete_char_before'; payload: { count: number } }
  | { type: 'vim_toggle_case'; payload: { count: number } }
  | { type: 'vim_replace_char'; payload: { char: string; count: number } }
  | {
      type: 'vim_find_char_forward';
      payload: { char: string; count: number; till: boolean };
    }
  | {
      type: 'vim_find_char_backward';
      payload: { char: string; count: number; till: boolean };
    }
  | {
      type: 'vim_delete_to_char_forward';
      payload: { char: string; count: number; till: boolean };
    }
  | {
      type: 'vim_delete_to_char_backward';
      payload: { char: string; count: number; till: boolean };
    }
  | { type: 'vim_yank_line'; payload: { count: number } }
  | { type: 'vim_yank_word_forward'; payload: { count: number } }
  | { type: 'vim_yank_big_word_forward'; payload: { count: number } }
  | { type: 'vim_yank_word_end'; payload: { count: number } }
  | { type: 'vim_yank_big_word_end'; payload: { count: number } }
  | { type: 'vim_yank_to_end_of_line'; payload: { count: number } }
  | { type: 'vim_paste_after'; payload: { count: number } }
  | { type: 'vim_paste_before'; payload: { count: number } }
  | {
      type: 'toggle_paste_expansion';
      payload: { id: string; row: number; col: number };
    }
  | { type: 'add_image_paste'; payload: { id: number; content: PastedContent } }
  | {
      type: 'resolve_image_paste';
      payload: {
        id: number;
        preparationId: string;
        content: PastedContent;
      };
    }
  | { type: 'remove_image_paste'; payload: { id: number } }
  | { type: 'clear_image_pastes' };

export interface TextBufferOptions {
  inputFilter?: (text: string) => string;
  singleLine?: boolean;
}

function textBufferReducerLogic(
  state: TextBufferState,
  action: TextBufferAction,
  options: TextBufferOptions = {},
): TextBufferState {
  const pushUndoLocal = pushUndo;

  const currentLine = (r: number): string => state.lines[r] ?? '';
  const currentLineLen = (r: number): number => cpLen(currentLine(r));

  switch (action.type) {
    case 'set_text': {
      let nextState = state;
      if (action.pushToUndo !== false) {
        nextState = pushUndoLocal(state);
      }
      const newContentLines = action.payload
        .replace(/\r\n?/g, '\n')
        .split('\n');
      const lines = newContentLines.length === 0 ? [''] : newContentLines;

      let newCursorRow: number;
      let newCursorCol: number;

      if (typeof action.cursorPosition === 'number') {
        [newCursorRow, newCursorCol] = offsetToLogicalPos(
          action.payload,
          action.cursorPosition,
        );
      } else if (action.cursorPosition === 'start') {
        newCursorRow = 0;
        newCursorCol = 0;
      } else {
        // Default to 'end'
        // 既定は end。
        newCursorRow = lines.length - 1;
        newCursorCol = cpLen(lines[newCursorRow] ?? '');
      }

      return {
        ...nextState,
        lines,
        cursorRow: newCursorRow,
        cursorCol: newCursorCol,
        preferredCol: null,
        selectionAnchor: null,
        expandedPaste: null,
        pastedContent: action.payload === '' ? {} : nextState.pastedContent,
        imagePastedContent:
          action.payload === '' ? {} : nextState.imagePastedContent,
        nextImagePasteId: nextState.nextImagePasteId,
      };
    }

    case 'insert': {
      const nextState = detachExpandedPaste(pushUndoLocal(state));
      const newLines = [...nextState.lines];
      let newCursorRow = nextState.cursorRow;
      let newCursorCol = nextState.cursorCol;

      const currentLine = (r: number) => newLines[r] ?? '';

      let payload = action.payload;
      let newPastedContent = nextState.pastedContent;

      if (action.isPaste) {
        // Normalize line endings for pastes
        // 貼り付けるテキストの改行形式をそろえる。
        payload = payload.replace(/\r\n|\r/g, '\n');
        const lineCount = payload.split('\n').length;
        if (
          lineCount > LARGE_PASTE_LINE_THRESHOLD ||
          payload.length > LARGE_PASTE_CHAR_THRESHOLD
        ) {
          const id = generatePastedTextId(payload, lineCount, newPastedContent);
          newPastedContent = {
            ...newPastedContent,
            [id]: payload,
          };
          payload = id;
        }
      }

      if (options.singleLine) {
        payload = payload.replace(/[\r\n]/g, '');
      }
      if (options.inputFilter) {
        payload = options.inputFilter(payload);
      }

      if (payload.length === 0) {
        return state;
      }

      const str = stripUnsafeCharacters(
        payload.replace(/\r\n/g, '\n').replace(/\r/g, '\n'),
      );
      const parts = str.split('\n');
      const lineContent = currentLine(newCursorRow);
      const before = cpSlice(lineContent, 0, newCursorCol);
      const after = cpSlice(lineContent, newCursorCol);

      let lineDelta = 0;
      if (parts.length > 1) {
        newLines[newCursorRow] = before + parts[0];
        const remainingParts = parts.slice(1);
        const lastPartOriginal = remainingParts.pop() ?? '';
        newLines.splice(newCursorRow + 1, 0, ...remainingParts);
        newLines.splice(
          newCursorRow + parts.length - 1,
          0,
          lastPartOriginal + after,
        );
        lineDelta = parts.length - 1;
        newCursorRow = newCursorRow + parts.length - 1;
        newCursorCol = cpLen(lastPartOriginal);
      } else {
        newLines[newCursorRow] = before + parts[0] + after;
        newCursorCol = cpLen(before) + cpLen(parts[0]);
      }

      const { newInfo: newExpandedPaste, isDetached } = shiftExpandedRegions(
        nextState.expandedPaste,
        nextState.cursorRow,
        lineDelta,
      );

      if (isDetached && newExpandedPaste === null && nextState.expandedPaste) {
        delete newPastedContent[nextState.expandedPaste.id];
      }

      return {
        ...nextState,
        lines: newLines,
        cursorRow: newCursorRow,
        cursorCol: newCursorCol,
        preferredCol: null,
        pastedContent: newPastedContent,
        expandedPaste: newExpandedPaste,
      };
    }

    case 'add_pasted_content': {
      const { id, text } = action.payload;
      return {
        ...state,
        pastedContent: {
          ...state.pastedContent,
          [id]: text,
        },
      };
    }

    case 'restore_snapshot': {
      const snapshot = action.payload;
      return {
        ...state,
        ...snapshot,
        // Monotonic, like undo/redo: image ids handed out after the snapshot
        // was taken must not be reissued.
        // 元に戻す・やり直す操作と同じく、画像 ID は増え続ける。
        // スナップショット取得後に割り当てた ID を再利用しないため。
        nextImagePasteId: Math.max(
          state.nextImagePasteId,
          snapshot.nextImagePasteId,
        ),
        preferredCol: null,
        selectionAnchor: null,
      };
    }

    case 'add_image_paste': {
      const { id, content } = action.payload;
      return {
        ...state,
        imagePastedContent: { ...state.imagePastedContent, [id]: content },
        nextImagePasteId: Math.max(state.nextImagePasteId, id + 1),
      };
    }

    case 'resolve_image_paste': {
      const { id, preparationId, content } = action.payload;
      const current = state.imagePastedContent[id];
      if (current?.preparationId !== preparationId) {
        return state;
      }
      return {
        ...state,
        imagePastedContent: { ...state.imagePastedContent, [id]: content },
      };
    }

    case 'remove_image_paste': {
      const { [action.payload.id]: _removed, ...rest } =
        state.imagePastedContent;
      return { ...state, imagePastedContent: rest };
    }

    case 'clear_image_pastes': {
      return { ...state, imagePastedContent: {} };
    }

    case 'backspace': {
      const stateWithUndo = pushUndoLocal(state);
      const currentState = detachExpandedPaste(stateWithUndo);
      const { cursorRow, cursorCol, lines, transformationsByLine } =
        currentState;

      // Early return if at start of buffer
      // バッファの先頭ならここで処理を終える。
      if (cursorCol === 0 && cursorRow === 0) return currentState;

      // Check if cursor is at end of an atomic placeholder
      // カーソルがひとまとまりに扱う仮表示の末尾にあるか調べる。
      const transformations = transformationsByLine[cursorRow] ?? [];
      const placeholder = findAtomicPlaceholderForBackspace(
        lines[cursorRow],
        cursorCol,
        transformations,
      );

      if (placeholder) {
        const nextState = currentState;
        const newLines = [...nextState.lines];
        newLines[cursorRow] =
          cpSlice(newLines[cursorRow], 0, placeholder.start) +
          cpSlice(newLines[cursorRow], placeholder.end);

        // Recalculate transformations for the modified line
        // 変更した行の表示変換を計算し直す。
        const newTransformations = [...nextState.transformationsByLine];
        newTransformations[cursorRow] = calculateTransformationsForLine(
          newLines[cursorRow],
        );

        const { pastedContent, imagePastedContent } =
          cleanupAtomicPlaceholderContent(nextState, placeholder);

        return {
          ...nextState,
          lines: newLines,
          cursorCol: placeholder.start,
          preferredCol: null,
          transformationsByLine: newTransformations,
          pastedContent,
          imagePastedContent,
        };
      }

      // Standard backspace logic
      // 通常の Backspace の処理。
      const nextState = currentState;
      const newLines = [...nextState.lines];
      let newCursorRow = nextState.cursorRow;
      let newCursorCol = nextState.cursorCol;

      const currentLine = (r: number) => newLines[r] ?? '';

      let lineDelta = 0;
      if (newCursorCol > 0) {
        const lineContent = currentLine(newCursorRow);
        newLines[newCursorRow] =
          cpSlice(lineContent, 0, newCursorCol - 1) +
          cpSlice(lineContent, newCursorCol);
        newCursorCol--;
      } else if (newCursorRow > 0) {
        const prevLineContent = currentLine(newCursorRow - 1);
        const currentLineContentVal = currentLine(newCursorRow);
        const newCol = cpLen(prevLineContent);
        newLines[newCursorRow - 1] = prevLineContent + currentLineContentVal;
        newLines.splice(newCursorRow, 1);
        lineDelta = -1;
        newCursorRow--;
        newCursorCol = newCol;
      }

      const { newInfo: newExpandedPaste, isDetached } = shiftExpandedRegions(
        nextState.expandedPaste,
        nextState.cursorRow + lineDelta, // shift based on the line that was removed（削除した行を基準に、行位置をずらす。）
        lineDelta,
        nextState.cursorRow,
      );

      const newPastedContent = { ...nextState.pastedContent };
      if (isDetached && nextState.expandedPaste) {
        delete newPastedContent[nextState.expandedPaste.id];
      }

      return {
        ...nextState,
        lines: newLines,
        cursorRow: newCursorRow,
        cursorCol: newCursorCol,
        preferredCol: null,
        pastedContent: newPastedContent,
        expandedPaste: newExpandedPaste,
      };
    }

    case 'set_viewport': {
      const { width, height } = action.payload;
      if (width === state.viewportWidth && height === state.viewportHeight) {
        return state;
      }
      return {
        ...state,
        viewportWidth: width,
        viewportHeight: height,
      };
    }

    case 'move': {
      const { dir } = action.payload;
      const { cursorRow, cursorCol, lines, visualLayout, preferredCol } = state;

      // Visual movements
      // 表示上の行や列に沿った移動
      if (
        dir === 'left' ||
        dir === 'right' ||
        dir === 'up' ||
        dir === 'down' ||
        dir === 'home' ||
        dir === 'end'
      ) {
        const visualCursor = calculateVisualCursorFromLayout(visualLayout, [
          cursorRow,
          cursorCol,
        ]);
        const { visualLines, visualToLogicalMap } = visualLayout;

        let newVisualRow = visualCursor[0];
        let newVisualCol = visualCursor[1];
        let newPreferredCol = preferredCol;

        const currentVisLineLen = cpLen(visualLines[newVisualRow] ?? '');

        switch (dir) {
          case 'left':
            newPreferredCol = null;
            if (newVisualCol > 0) {
              newVisualCol--;
            } else if (newVisualRow > 0) {
              newVisualRow--;
              newVisualCol = cpLen(visualLines[newVisualRow] ?? '');
            }
            break;
          case 'right':
            newPreferredCol = null;
            if (newVisualCol < currentVisLineLen) {
              newVisualCol++;
            } else if (newVisualRow < visualLines.length - 1) {
              newVisualRow++;
              newVisualCol = 0;
            }
            break;
          case 'up':
            if (newVisualRow > 0) {
              if (newPreferredCol === null) newPreferredCol = newVisualCol;
              newVisualRow--;
              newVisualCol = clamp(
                newPreferredCol,
                0,
                cpLen(visualLines[newVisualRow] ?? ''),
              );
            }
            break;
          case 'down':
            if (newVisualRow < visualLines.length - 1) {
              if (newPreferredCol === null) newPreferredCol = newVisualCol;
              newVisualRow++;
              newVisualCol = clamp(
                newPreferredCol,
                0,
                cpLen(visualLines[newVisualRow] ?? ''),
              );
            }
            break;
          case 'home':
            newPreferredCol = null;
            newVisualCol = 0;
            break;
          case 'end':
            newPreferredCol = null;
            newVisualCol = currentVisLineLen;
            break;
          default: {
            const exhaustiveCheck: never = dir;
            runLogger.error(
              `Unknown visual movement direction: ${exhaustiveCheck}`,
            );
            return state;
          }
        }

        if (visualToLogicalMap[newVisualRow]) {
          const [logRow, logicalStartCol] = visualToLogicalMap[newVisualRow];
          const transformedToLogicalMap =
            visualLayout.transformedToLogicalMaps?.[logRow] ?? [];
          let transformedStartCol = 0;
          while (
            transformedStartCol < transformedToLogicalMap.length &&
            transformedToLogicalMap[transformedStartCol] < logicalStartCol
          ) {
            transformedStartCol++;
          }
          let clampedTransformedCol = Math.min(
            transformedStartCol + newVisualCol,
            Math.max(0, transformedToLogicalMap.length - 1),
          );

          // Fix soft-wrap boundary ambiguity for leftward/upward movements:
          // When moving left (or up) causes the cursor to land at the "end" of
          // a soft-wrapped visual line (newVisualCol == line length), the
          // resulting transformed column can map to the same logical position
          // as the start of the next visual line — causing a stuck cursor.
          // Clamp to one position before the next segment's start to resolve.
          // 左または上に移動したとき、折り返した表示行の末尾と次の行の先頭が同じ論理位置に対応すると、カーソルが動かなくなる。
          // 次の区間の開始位置より1つ手前に収め、この折り返し境界での曖昧さを解消する。
          if (
            (dir === 'left' || dir === 'up' || dir === 'end') &&
            newVisualRow + 1 < visualToLogicalMap.length &&
            visualToLogicalMap[newVisualRow + 1][0] === logRow
          ) {
            const nextLogicalStartCol = visualToLogicalMap[newVisualRow + 1][1];
            let nextTransformedStart = 0;
            while (
              nextTransformedStart < transformedToLogicalMap.length &&
              transformedToLogicalMap[nextTransformedStart] <
                nextLogicalStartCol
            ) {
              nextTransformedStart++;
            }
            if (clampedTransformedCol >= nextTransformedStart) {
              clampedTransformedCol = Math.max(
                transformedStartCol,
                nextTransformedStart - 1,
              );
            }
          }

          const newLogicalCol =
            transformedToLogicalMap[clampedTransformedCol] ??
            cpLen(lines[logRow] ?? '');
          return {
            ...state,
            cursorRow: logRow,
            cursorCol: newLogicalCol,
            preferredCol: newPreferredCol,
          };
        }
        return state;
      }

      // Logical movements
      // 論理上の行や列に沿った移動
      switch (dir) {
        case 'wordLeft': {
          if (cursorCol === 0 && cursorRow === 0) return state;

          let newCursorRow = cursorRow;
          let newCursorCol = cursorCol;

          if (cursorCol === 0) {
            newCursorRow--;
            newCursorCol = cpLen(lines[newCursorRow] ?? '');
          } else {
            const lineContent = lines[cursorRow];
            newCursorCol = findPrevWordBoundary(lineContent, cursorCol);
          }
          return {
            ...state,
            cursorRow: newCursorRow,
            cursorCol: newCursorCol,
            preferredCol: null,
          };
        }
        case 'wordRight': {
          const lineContent = lines[cursorRow] ?? '';
          if (
            cursorRow === lines.length - 1 &&
            cursorCol === cpLen(lineContent)
          ) {
            return state;
          }

          let newCursorRow = cursorRow;
          let newCursorCol = cursorCol;
          const lineLen = cpLen(lineContent);

          if (cursorCol >= lineLen) {
            newCursorRow++;
            newCursorCol = 0;
          } else {
            newCursorCol = findNextWordBoundary(lineContent, cursorCol);
          }
          return {
            ...state,
            cursorRow: newCursorRow,
            cursorCol: newCursorCol,
            preferredCol: null,
          };
        }
        default:
          return state;
      }
    }

    case 'set_cursor': {
      return {
        ...state,
        ...action.payload,
      };
    }

    case 'delete': {
      const stateWithUndo = pushUndoLocal(state);
      const currentState = detachExpandedPaste(stateWithUndo);
      const { cursorRow, cursorCol, lines, transformationsByLine } =
        currentState;

      // Check if cursor is at start of an atomic placeholder
      // カーソルがひとまとまりに扱う仮表示の先頭にあるか調べる。
      const transformations = transformationsByLine[cursorRow] ?? [];
      const placeholder = findAtomicPlaceholderForDelete(
        lines[cursorRow],
        cursorCol,
        transformations,
      );

      if (placeholder) {
        const nextState = currentState;
        const newLines = [...nextState.lines];
        newLines[cursorRow] =
          cpSlice(newLines[cursorRow], 0, placeholder.start) +
          cpSlice(newLines[cursorRow], placeholder.end);

        // Recalculate transformations for the modified line
        // 変更した行の表示変換を計算し直す。
        const newTransformations = [...nextState.transformationsByLine];
        newTransformations[cursorRow] = calculateTransformationsForLine(
          newLines[cursorRow],
        );

        const { pastedContent, imagePastedContent } =
          cleanupAtomicPlaceholderContent(nextState, placeholder);

        return {
          ...nextState,
          lines: newLines,
          // cursorCol stays the same
          // cursorCol は同じ位置を保つ。
          preferredCol: null,
          transformationsByLine: newTransformations,
          pastedContent,
          imagePastedContent,
        };
      }

      // Standard delete logic
      // 通常の Delete の処理。
      const lineContent = currentLine(cursorRow);
      let lineDelta = 0;
      const nextState = currentState;
      const newLines = [...nextState.lines];

      if (cursorCol < currentLineLen(cursorRow)) {
        newLines[cursorRow] =
          cpSlice(lineContent, 0, cursorCol) +
          cpSlice(lineContent, cursorCol + 1);
      } else if (cursorRow < lines.length - 1) {
        const nextLineContent = currentLine(cursorRow + 1);
        newLines[cursorRow] = lineContent + nextLineContent;
        newLines.splice(cursorRow + 1, 1);
        lineDelta = -1;
      } else {
        return currentState;
      }

      const { newInfo: newExpandedPaste, isDetached } = shiftExpandedRegions(
        nextState.expandedPaste,
        nextState.cursorRow,
        lineDelta,
        nextState.cursorRow + (lineDelta < 0 ? 1 : 0),
      );

      const newPastedContent = { ...nextState.pastedContent };
      if (isDetached && nextState.expandedPaste) {
        delete newPastedContent[nextState.expandedPaste.id];
      }

      return {
        ...nextState,
        lines: newLines,
        preferredCol: null,
        pastedContent: newPastedContent,
        expandedPaste: newExpandedPaste,
      };
    }

    case 'delete_word_left': {
      // No-op guard: cursor at start of buffer. Return the original state
      // without pushing undo (see kill_line_right above).
      // バッファの先頭では削除するものがない。
      // 上の kill_line_right と同様、取り消し履歴を追加せず元の状態を返す。
      if (state.cursorCol === 0 && state.cursorRow === 0) {
        return state;
      }
      const stateWithUndo = pushUndoLocal(state);
      const currentState = detachExpandedPaste(stateWithUndo);
      const { cursorRow, cursorCol } = currentState;
      if (cursorCol === 0 && cursorRow === 0) return currentState;

      const nextState = currentState;
      const newLines = [...nextState.lines];
      let newCursorRow = cursorRow;
      let newCursorCol = cursorCol;
      let beforeChangedLines: string[] = [];

      if (newCursorCol > 0) {
        const lineContent = currentLine(newCursorRow);
        beforeChangedLines = [lineContent];
        const prevWordStart = findPrevWordStartInLine(
          lineContent,
          newCursorCol,
        );
        const start = prevWordStart === null ? 0 : prevWordStart;
        newLines[newCursorRow] =
          cpSlice(lineContent, 0, start) + cpSlice(lineContent, newCursorCol);
        newCursorCol = start;
      } else {
        // Act as a backspace
        // Backspace と同じ動作にする。
        const prevLineContent = currentLine(cursorRow - 1);
        const currentLineContentVal = currentLine(cursorRow);
        beforeChangedLines = [prevLineContent, currentLineContentVal];
        const newCol = cpLen(prevLineContent);
        newLines[cursorRow - 1] = prevLineContent + currentLineContentVal;
        newLines.splice(cursorRow, 1);
        newCursorRow--;
        newCursorCol = newCol;
      }

      const newPastedContent = pruneOrphanedPastedContent(
        nextState.pastedContent,
        nextState.expandedPaste?.id ?? null,
        beforeChangedLines,
        newLines,
      );

      return {
        ...nextState,
        lines: newLines,
        cursorRow: newCursorRow,
        cursorCol: newCursorCol,
        preferredCol: null,
        pastedContent: newPastedContent,
      };
    }

    case 'delete_word_right': {
      const stateWithUndo = pushUndoLocal(state);
      const currentState = detachExpandedPaste(stateWithUndo);
      const { cursorRow, cursorCol, lines } = currentState;
      const lineContent = currentLine(cursorRow);
      const lineLen = cpLen(lineContent);

      if (cursorCol >= lineLen && cursorRow === lines.length - 1) {
        return currentState;
      }

      const nextState = currentState;
      const newLines = [...nextState.lines];
      let beforeChangedLines: string[] = [];

      if (cursorCol >= lineLen) {
        // Act as a delete, joining with the next line
        // Delete と同じく、次の行を現在の行につなげる。
        const nextLineContent = currentLine(cursorRow + 1);
        beforeChangedLines = [lineContent, nextLineContent];
        newLines[cursorRow] = lineContent + nextLineContent;
        newLines.splice(cursorRow + 1, 1);
      } else {
        beforeChangedLines = [lineContent];
        const nextWordStart = findNextWordStartInLine(lineContent, cursorCol);
        const end = nextWordStart === null ? lineLen : nextWordStart;
        newLines[cursorRow] =
          cpSlice(lineContent, 0, cursorCol) + cpSlice(lineContent, end);
      }

      const newPastedContent = pruneOrphanedPastedContent(
        nextState.pastedContent,
        nextState.expandedPaste?.id ?? null,
        beforeChangedLines,
        newLines,
      );

      return {
        ...nextState,
        lines: newLines,
        preferredCol: null,
        pastedContent: newPastedContent,
      };
    }

    case 'kill_line_right': {
      // No-op guard: cursor at end of the last line. Return the original state
      // WITHOUT pushing undo, so a no-op kill does not pad the undo stack or
      // clear the redo stack (pushUndo clears redo).
      // 最終行の末尾では変更できないため、元の状態をそのまま返す。
      // 何も削除していないのに取り消し履歴を増やしたり、pushUndo でやり直し履歴を消したりしない。
      if (
        state.cursorCol >= currentLineLen(state.cursorRow) &&
        state.cursorRow >= state.lines.length - 1
      ) {
        return state;
      }
      const stateWithUndo = pushUndoLocal(state);
      const currentState = detachExpandedPaste(stateWithUndo);
      const { cursorRow, cursorCol, lines } = currentState;
      const lineContent = currentLine(cursorRow);
      if (cursorCol < currentLineLen(cursorRow)) {
        const nextState = currentState;
        const newLines = [...nextState.lines];
        const beforeChangedLines = [lineContent];
        newLines[cursorRow] = cpSlice(lineContent, 0, cursorCol);
        const newPastedContent = pruneOrphanedPastedContent(
          nextState.pastedContent,
          nextState.expandedPaste?.id ?? null,
          beforeChangedLines,
          newLines,
        );
        return {
          ...nextState,
          lines: newLines,
          preferredCol: null,
          pastedContent: newPastedContent,
        };
      } else if (cursorRow < lines.length - 1) {
        // Act as a delete
        // Delete と同じ動作にする。
        const nextState = currentState;
        const nextLineContent = currentLine(cursorRow + 1);
        const newLines = [...nextState.lines];
        const beforeChangedLines = [lineContent, nextLineContent];
        newLines[cursorRow] = lineContent + nextLineContent;
        newLines.splice(cursorRow + 1, 1);
        const newPastedContent = pruneOrphanedPastedContent(
          nextState.pastedContent,
          nextState.expandedPaste?.id ?? null,
          beforeChangedLines,
          newLines,
        );
        return {
          ...nextState,
          lines: newLines,
          preferredCol: null,
          pastedContent: newPastedContent,
        };
      }
      return currentState;
    }

    case 'kill_line_left': {
      // No-op guard: cursor at column 0. Return the original state without
      // pushing undo (see kill_line_right above).
      // カーソルが列0なら何も削除しない。
      // 上の kill_line_right と同様、取り消し履歴を追加せず元の状態を返す。
      if (state.cursorCol === 0) {
        return state;
      }
      const stateWithUndo = pushUndoLocal(state);
      const currentState = detachExpandedPaste(stateWithUndo);
      const { cursorRow, cursorCol } = currentState;
      if (cursorCol > 0) {
        const nextState = currentState;
        const lineContent = currentLine(cursorRow);
        const newLines = [...nextState.lines];
        const beforeChangedLines = [lineContent];
        newLines[cursorRow] = cpSlice(lineContent, cursorCol);
        const newPastedContent = pruneOrphanedPastedContent(
          nextState.pastedContent,
          nextState.expandedPaste?.id ?? null,
          beforeChangedLines,
          newLines,
        );
        return {
          ...nextState,
          lines: newLines,
          cursorCol: 0,
          preferredCol: null,
          pastedContent: newPastedContent,
        };
      }
      return currentState;
    }

    case 'undo': {
      const stateToRestore = state.undoStack[state.undoStack.length - 1];
      if (!stateToRestore) return state;

      const currentSnapshot: UndoHistoryEntry = {
        lines: [...state.lines],
        cursorRow: state.cursorRow,
        cursorCol: state.cursorCol,
        pastedContent: { ...state.pastedContent },
        expandedPaste: state.expandedPaste ? { ...state.expandedPaste } : null,
        imagePastedContent: { ...state.imagePastedContent },
        nextImagePasteId: state.nextImagePasteId,
      };
      return {
        ...state,
        ...stateToRestore,
        nextImagePasteId: Math.max(
          state.nextImagePasteId,
          stateToRestore.nextImagePasteId,
        ),
        undoStack: state.undoStack.slice(0, -1),
        redoStack: [...state.redoStack, currentSnapshot],
      };
    }

    case 'redo': {
      const stateToRestore = state.redoStack[state.redoStack.length - 1];
      if (!stateToRestore) return state;

      const currentSnapshot: UndoHistoryEntry = {
        lines: [...state.lines],
        cursorRow: state.cursorRow,
        cursorCol: state.cursorCol,
        pastedContent: { ...state.pastedContent },
        expandedPaste: state.expandedPaste ? { ...state.expandedPaste } : null,
        imagePastedContent: { ...state.imagePastedContent },
        nextImagePasteId: state.nextImagePasteId,
      };
      return {
        ...state,
        ...stateToRestore,
        nextImagePasteId: Math.max(
          state.nextImagePasteId,
          stateToRestore.nextImagePasteId,
        ),
        redoStack: state.redoStack.slice(0, -1),
        undoStack: [...state.undoStack, currentSnapshot],
      };
    }

    case 'replace_range': {
      const { startRow, startCol, endRow, endCol, text } = action.payload;
      const nextState = pushUndoLocal(state);
      const newState = replaceRangeInternal(
        nextState,
        startRow,
        startCol,
        endRow,
        endCol,
        text,
      );

      const oldLineCount = endRow - startRow + 1;
      const newLineCount =
        newState.lines.length - (nextState.lines.length - oldLineCount);
      const lineDelta = newLineCount - oldLineCount;

      const { newInfo: newExpandedPaste, isDetached } = shiftExpandedRegions(
        nextState.expandedPaste,
        startRow,
        lineDelta,
        endRow,
      );

      const newPastedContent = { ...newState.pastedContent };
      if (isDetached && nextState.expandedPaste) {
        delete newPastedContent[nextState.expandedPaste.id];
      }

      return {
        ...newState,
        pastedContent: newPastedContent,
        expandedPaste: newExpandedPaste,
      };
    }

    case 'move_to_offset': {
      const { offset } = action.payload;
      const [newRow, newCol] = offsetToLogicalPos(
        state.lines.join('\n'),
        offset,
      );
      return {
        ...state,
        cursorRow: newRow,
        cursorCol: newCol,
        preferredCol: null,
      };
    }

    case 'create_undo_snapshot': {
      return pushUndoLocal(state);
    }

    // Vim-specific operations
    // Vim 固有の操作
    case 'vim_delete_word_forward':
    case 'vim_delete_word_backward':
    case 'vim_delete_word_end':
    case 'vim_delete_big_word_forward':
    case 'vim_delete_big_word_backward':
    case 'vim_delete_big_word_end':
    case 'vim_change_word_forward':
    case 'vim_change_word_backward':
    case 'vim_change_word_end':
    case 'vim_change_big_word_forward':
    case 'vim_change_big_word_backward':
    case 'vim_change_big_word_end':
    case 'vim_delete_line':
    case 'vim_change_line':
    case 'vim_delete_to_end_of_line':
    case 'vim_delete_to_start_of_line':
    case 'vim_change_to_end_of_line':
    case 'vim_change_movement':
    case 'vim_move_left':
    case 'vim_move_right':
    case 'vim_move_up':
    case 'vim_move_down':
    case 'vim_move_word_forward':
    case 'vim_move_word_backward':
    case 'vim_move_word_end':
    case 'vim_move_big_word_forward':
    case 'vim_move_big_word_backward':
    case 'vim_move_big_word_end':
    case 'vim_delete_char':
    case 'vim_insert_at_cursor':
    case 'vim_append_at_cursor':
    case 'vim_open_line_below':
    case 'vim_open_line_above':
    case 'vim_append_at_line_end':
    case 'vim_insert_at_line_start':
    case 'vim_move_to_line_start':
    case 'vim_move_to_line_end':
    case 'vim_move_to_first_nonwhitespace':
    case 'vim_move_to_first_line':
    case 'vim_move_to_last_line':
    case 'vim_move_to_line':
    case 'vim_escape_insert_mode':
    case 'vim_delete_to_first_nonwhitespace':
    case 'vim_change_to_start_of_line':
    case 'vim_change_to_first_nonwhitespace':
    case 'vim_delete_to_first_line':
    case 'vim_delete_to_last_line':
    case 'vim_delete_char_before':
    case 'vim_toggle_case':
    case 'vim_replace_char':
    case 'vim_find_char_forward':
    case 'vim_find_char_backward':
    case 'vim_delete_to_char_forward':
    case 'vim_delete_to_char_backward':
    case 'vim_yank_line':
    case 'vim_yank_word_forward':
    case 'vim_yank_big_word_forward':
    case 'vim_yank_word_end':
    case 'vim_yank_big_word_end':
    case 'vim_yank_to_end_of_line':
    case 'vim_paste_after':
    case 'vim_paste_before':
      return handleVimAction(state, action as VimAction);

    case 'toggle_paste_expansion': {
      const { id, row, col } = action.payload;
      const expandedPaste = state.expandedPaste;

      if (expandedPaste && expandedPaste.id === id) {
        const nextState = pushUndoLocal(state);
        // COLLAPSE: Restore original line with placeholder
        // 折りたたむときは、仮表示が入った元の行に戻す。
        const newLines = [...nextState.lines];
        newLines.splice(
          expandedPaste.startLine,
          expandedPaste.lineCount,
          expandedPaste.prefix + id + expandedPaste.suffix,
        );

        // Move cursor to end of collapsed placeholder
        // 折りたたんだ仮表示の末尾にカーソルを移す。
        const newCursorRow = expandedPaste.startLine;
        const newCursorCol = cpLen(expandedPaste.prefix) + cpLen(id);

        return {
          ...nextState,
          lines: newLines,
          cursorRow: newCursorRow,
          cursorCol: newCursorCol,
          preferredCol: null,
          expandedPaste: null,
        };
      } else {
        // EXPAND: Replace placeholder with content
        // 展開するときは仮表示を実際の貼り付け内容に置き換える。

        // Collapse any existing expanded paste first
        // すでに展開されている貼り付け範囲があれば、先に折りたたむ。
        let currentState = state;
        let targetRow = row;
        if (state.expandedPaste) {
          const existingInfo = state.expandedPaste;
          const lineDelta = 1 - existingInfo.lineCount;

          if (targetRow !== undefined && targetRow > existingInfo.startLine) {
            // If we collapsed something above our target, our target row shifted up
            // 対象の上にある範囲を折りたたむと、その分だけ対象行の位置が上がる。
            targetRow += lineDelta;
          }

          currentState = textBufferReducerLogic(state, {
            type: 'toggle_paste_expansion',
            payload: {
              id: existingInfo.id,
              row: existingInfo.startLine,
              col: 0,
            },
          });
          // Update transformations because they are needed for finding the next placeholder
          // 次の仮表示を探すために、表示変換の情報を更新する。
          currentState.transformationsByLine = calculateTransformations(
            currentState.lines,
          );
        }

        const content = currentState.pastedContent[id];
        if (!content) return currentState;

        // Find line and position containing exactly this placeholder
        // 対象とする仮表示がある行と位置を正確に探す。
        let lineIndex = -1;
        let placeholderStart = -1;

        const tryFindOnLine = (idx: number) => {
          const transforms = currentState.transformationsByLine[idx] ?? [];

          // Precise match by col
          // 列位置が一致するものを探す。
          let transform = transforms.find(
            (t) =>
              t.type === 'paste' &&
              t.id === id &&
              col >= t.logStart &&
              col <= t.logEnd,
          );

          if (!transform) {
            // Fallback to first match on line
            // 見つからない場合は、その行で最初に一致したものを使う。
            transform = transforms.find(
              (t) => t.type === 'paste' && t.id === id,
            );
          }

          if (transform) {
            lineIndex = idx;
            placeholderStart = transform.logStart;
            return true;
          }
          return false;
        };

        // Try provided row first for precise targeting
        // 対象を正確に見つけるため、まず指定された行を調べる。
        if (targetRow >= 0 && targetRow < currentState.lines.length) {
          tryFindOnLine(targetRow);
        }

        if (lineIndex === -1) {
          for (let i = 0; i < currentState.lines.length; i++) {
            if (tryFindOnLine(i)) break;
          }
        }

        if (lineIndex === -1) return currentState;

        const nextState = pushUndoLocal(currentState);

        const line = nextState.lines[lineIndex];
        const prefix = cpSlice(line, 0, placeholderStart);
        const suffix = cpSlice(line, placeholderStart + cpLen(id));

        // Split content into lines
        // 貼り付けた内容を行に分ける。
        const contentLines = content.split('\n');
        const newLines = [...nextState.lines];

        let expandedLines: string[];
        if (contentLines.length === 1) {
          // Single-line content
          // 1行の内容。
          expandedLines = [prefix + contentLines[0] + suffix];
        } else {
          // Multi-line content
          // 複数行の内容。
          expandedLines = [
            prefix + contentLines[0],
            ...contentLines.slice(1, -1),
            contentLines[contentLines.length - 1] + suffix,
          ];
        }

        newLines.splice(lineIndex, 1, ...expandedLines);

        // Move cursor to end of expanded content (before suffix)
        // カーソルを、後続の文字列の直前にある展開内容の末尾に移す。
        const newCursorRow = lineIndex + expandedLines.length - 1;
        const lastExpandedLine = expandedLines[expandedLines.length - 1];
        const newCursorCol = cpLen(lastExpandedLine) - cpLen(suffix);

        return {
          ...nextState,
          lines: newLines,
          cursorRow: newCursorRow,
          cursorCol: newCursorCol,
          preferredCol: null,
          expandedPaste: {
            id,
            startLine: lineIndex,
            lineCount: expandedLines.length,
            prefix,
            suffix,
          },
        };
      }
    }

    default: {
      const exhaustiveCheck: never = action;
      runLogger.error(`Unknown action encountered: ${exhaustiveCheck}`);
      return state;
    }
  }
}

export function textBufferReducer(
  state: TextBufferState,
  action: TextBufferAction,
  options: TextBufferOptions = {},
): TextBufferState {
  const newState = textBufferReducerLogic(state, action, options);

  const newTransformedLines =
    newState.lines !== state.lines
      ? calculateTransformations(newState.lines)
      : state.transformationsByLine;

  const oldTransform = getTransformUnderCursor(
    state.cursorRow,
    state.cursorCol,
    state.transformationsByLine,
  );
  const newTransform = getTransformUnderCursor(
    newState.cursorRow,
    newState.cursorCol,
    newTransformedLines,
  );
  const oldInside = oldTransform !== null;
  const newInside = newTransform !== null;
  const movedBetweenTransforms =
    oldTransform !== newTransform &&
    (oldTransform !== null || newTransform !== null);

  if (
    newState.lines !== state.lines ||
    newState.viewportWidth !== state.viewportWidth ||
    oldInside !== newInside ||
    movedBetweenTransforms
  ) {
    const shouldResetPreferred =
      oldInside !== newInside || movedBetweenTransforms;

    return {
      ...newState,
      preferredCol: shouldResetPreferred ? null : newState.preferredCol,
      visualLayout: calculateLayout(newState.lines, newState.viewportWidth, [
        newState.cursorRow,
        newState.cursorCol,
      ]),
      transformationsByLine: newTransformedLines,
    };
  }

  return newState;
}

// --- End of reducer logic ---
// reducer による状態更新はここまで。

export function useTextBuffer({
  initialText = '',
  initialCursorOffset = 0,
  viewport,
  stdin,
  setRawMode,
  onChange,
  escapePastedPaths = false,
  shellModeActive = false,
  inputFilter,
  singleLine = false,
  getPreferredEditor,
}: UseTextBufferProps): TextBuffer {
  const keyMatchers = useKeyMatchers();
  const initialState = useMemo((): TextBufferState => {
    const lines = initialText.split('\n');
    const [initialCursorRow, initialCursorCol] = calculateInitialCursorPosition(
      lines.length === 0 ? [''] : lines,
      initialCursorOffset,
    );
    const transformationsByLine = calculateTransformations(
      lines.length === 0 ? [''] : lines,
    );
    const visualLayout = calculateLayout(
      lines.length === 0 ? [''] : lines,
      viewport.width,
      [initialCursorRow, initialCursorCol],
    );
    return {
      lines: lines.length === 0 ? [''] : lines,
      cursorRow: initialCursorRow,
      cursorCol: initialCursorCol,
      transformationsByLine,
      preferredCol: null,
      undoStack: [],
      redoStack: [],
      clipboard: null,
      selectionAnchor: null,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
      visualLayout,
      pastedContent: {},
      expandedPaste: null,
      yankRegister: null,
      imagePastedContent: {},
      nextImagePasteId: 0,
    };
  }, [initialText, initialCursorOffset, viewport.width, viewport.height]);

  const [state, dispatch] = useReducer(
    (s: TextBufferState, a: TextBufferAction) =>
      textBufferReducer(s, a, { inputFilter, singleLine }),
    initialState,
  );
  const {
    lines,
    cursorRow,
    cursorCol,
    preferredCol,
    selectionAnchor,
    visualLayout,
    transformationsByLine,
    pastedContent,
    expandedPaste,
    imagePastedContent,
    nextImagePasteId,
  } = state;
  const nextImagePasteIdRef = useRef(nextImagePasteId);
  nextImagePasteIdRef.current = Math.max(
    nextImagePasteIdRef.current,
    nextImagePasteId,
  );

  const text = useMemo(() => lines.join('\n'), [lines]);

  const visualCursor = useMemo(
    () => calculateVisualCursorFromLayout(visualLayout, [cursorRow, cursorCol]),
    [visualLayout, cursorRow, cursorCol],
  );

  const {
    visualLines,
    visualToLogicalMap,
    transformedToLogicalMaps,
    visualToTransformedMap,
  } = visualLayout;

  const [scrollRowState, setScrollRowState] = useState<number>(0);

  const { height } = viewport;
  const totalVisualLines = visualLines.length;
  const maxScrollStart = Math.max(0, totalVisualLines - height);
  let newVisualScrollRow = scrollRowState;

  // Guard: when viewport height is 0 (e.g. during ConPTY layout transition),
  // skip scroll computation entirely to prevent infinite oscillation between
  // scroll positions 0 and 1 that freezes the event loop.
  // ConPTY のレイアウト切り替え中などで表示領域の高さが0なら、スクロール位置を計算しない。
  // 位置0と1の間を際限なく行き来してイベントループが止まるのを防ぐ。
  if (height > 0) {
    if (visualCursor[0] < scrollRowState) {
      newVisualScrollRow = visualCursor[0];
    } else if (visualCursor[0] >= scrollRowState + height) {
      newVisualScrollRow = visualCursor[0] - height + 1;
    }
  }

  newVisualScrollRow = clamp(newVisualScrollRow, 0, maxScrollStart);

  if (newVisualScrollRow !== scrollRowState) {
    setScrollRowState(newVisualScrollRow);
  }

  const actualScrollRowState = newVisualScrollRow;

  useEffect(() => {
    if (onChange) {
      onChange(text);
    }
  }, [text, onChange]);

  useEffect(() => {
    dispatch({
      type: 'set_viewport',
      payload: { width: viewport.width, height: viewport.height },
    });
  }, [viewport.width, viewport.height]);

  const dispatchInsert = useCallback((textToInsert: string, paste: boolean) => {
    let currentText = '';
    for (const char of toCodePoints(textToInsert)) {
      if (char.codePointAt(0) === 127) {
        if (currentText.length > 0) {
          dispatch({ type: 'insert', payload: currentText, isPaste: paste });
          currentText = '';
        }
        dispatch({ type: 'backspace' });
      } else {
        currentText += char;
      }
    }
    if (currentText.length > 0) {
      dispatch({ type: 'insert', payload: currentText, isPaste: paste });
    }
  }, []);

  const insert = useCallback(
    (ch: string, { paste = false }: { paste?: boolean } = {}): void => {
      if (typeof ch !== 'string') {
        return;
      }

      const minLengthToInferAsDragDrop = 3;
      if (
        ch.length >= minLengthToInferAsDragDrop &&
        !shellModeActive &&
        paste &&
        escapePastedPaths &&
        mayContainPastedFilePaths(ch)
      ) {
        // Validating a dropped path touches the filesystem, which must never
        // happen inline here: a single stat on a slow/unresponsive network
        // mount (SMB, mapped Windows drive, FUSE) blocks the Node event loop
        // and freezes the whole TUI, swallowing even ESC and Ctrl+C. Probe
        // asynchronously and insert once the answer is known.
        // ドロップされたパスの確認にはファイルシステムへのアクセスが必要。
        // 応答しないネットワークマウントなどに同期的な stat を実行すると、Node のイベントループが止まり、Esc も Ctrl+C も受け付けなくなる。
        // SMB、Windows の割り当てドライブ、FUSE なども想定し、非同期で調べ、結果が分かった時点で挿入する。
        void parsePastedPaths(ch.trim())
          .then((processed) => {
            dispatchInsert(processed ?? ch, paste);
          })
          .catch(() => {
            dispatchInsert(ch, paste);
          });
        return;
      }

      dispatchInsert(ch, paste);
    },
    [shellModeActive, escapePastedPaths, dispatchInsert],
  );

  const newline = useCallback((): void => {
    if (singleLine) {
      return;
    }
    dispatch({ type: 'insert', payload: '\n' });
  }, [singleLine]);

  const backspace = useCallback((): void => {
    dispatch({ type: 'backspace' });
  }, []);

  const del = useCallback((): void => {
    dispatch({ type: 'delete' });
  }, []);

  const move = useCallback(
    (dir: Direction): void => {
      dispatch({ type: 'move', payload: { dir } });
    },
    [dispatch],
  );

  const undo = useCallback((): void => {
    dispatch({ type: 'undo' });
  }, []);

  const redo = useCallback((): void => {
    dispatch({ type: 'redo' });
  }, []);

  const setText = useCallback(
    (
      newText: string,
      cursorPosition?: 'start' | 'end' | number,
      options?: { pushToUndo?: boolean },
    ): void => {
      dispatch({
        type: 'set_text',
        payload: newText,
        cursorPosition,
        pushToUndo: options?.pushToUndo,
      });
    },
    [],
  );

  const addImagePaste = useCallback(
    (id: number, content: PastedContent): void => {
      nextImagePasteIdRef.current = Math.max(
        nextImagePasteIdRef.current,
        id + 1,
      );
      dispatch({ type: 'add_image_paste', payload: { id, content } });
    },
    [],
  );

  const reserveImagePasteIds = useCallback((count: number): number[] => {
    const normalizedCount = Math.max(0, Math.trunc(count));
    const firstId = nextImagePasteIdRef.current;
    nextImagePasteIdRef.current += normalizedCount;
    return Array.from({ length: normalizedCount }, (_, index) => firstId + index);
  }, []);

  const resolveImagePaste = useCallback(
    (
      id: number,
      preparationId: string,
      content: PastedContent,
    ): void => {
      dispatch({
        type: 'resolve_image_paste',
        payload: { id, preparationId, content },
      });
    },
    [],
  );

  const deleteWordLeft = useCallback((): void => {
    dispatch({ type: 'delete_word_left' });
  }, []);

  const deleteWordRight = useCallback((): void => {
    dispatch({ type: 'delete_word_right' });
  }, []);

  const killLineRight = useCallback((): void => {
    dispatch({ type: 'kill_line_right' });
  }, []);

  const killLineLeft = useCallback((): void => {
    dispatch({ type: 'kill_line_left' });
  }, []);

  // Vim-specific operations
  // Vim 固有の操作
  const vimDeleteWordForward = useCallback((count: number): void => {
    dispatch({ type: 'vim_delete_word_forward', payload: { count } });
  }, []);

  const vimDeleteWordBackward = useCallback((count: number): void => {
    dispatch({ type: 'vim_delete_word_backward', payload: { count } });
  }, []);

  const vimDeleteWordEnd = useCallback((count: number): void => {
    dispatch({ type: 'vim_delete_word_end', payload: { count } });
  }, []);

  const vimDeleteBigWordForward = useCallback((count: number): void => {
    dispatch({ type: 'vim_delete_big_word_forward', payload: { count } });
  }, []);

  const vimDeleteBigWordBackward = useCallback((count: number): void => {
    dispatch({ type: 'vim_delete_big_word_backward', payload: { count } });
  }, []);

  const vimDeleteBigWordEnd = useCallback((count: number): void => {
    dispatch({ type: 'vim_delete_big_word_end', payload: { count } });
  }, []);

  const vimChangeWordForward = useCallback((count: number): void => {
    dispatch({ type: 'vim_change_word_forward', payload: { count } });
  }, []);

  const vimChangeWordBackward = useCallback((count: number): void => {
    dispatch({ type: 'vim_change_word_backward', payload: { count } });
  }, []);

  const vimChangeWordEnd = useCallback((count: number): void => {
    dispatch({ type: 'vim_change_word_end', payload: { count } });
  }, []);

  const vimChangeBigWordForward = useCallback((count: number): void => {
    dispatch({ type: 'vim_change_big_word_forward', payload: { count } });
  }, []);

  const vimChangeBigWordBackward = useCallback((count: number): void => {
    dispatch({ type: 'vim_change_big_word_backward', payload: { count } });
  }, []);

  const vimChangeBigWordEnd = useCallback((count: number): void => {
    dispatch({ type: 'vim_change_big_word_end', payload: { count } });
  }, []);

  const vimDeleteLine = useCallback((count: number): void => {
    dispatch({ type: 'vim_delete_line', payload: { count } });
  }, []);

  const vimChangeLine = useCallback((count: number): void => {
    dispatch({ type: 'vim_change_line', payload: { count } });
  }, []);

  const vimDeleteToEndOfLine = useCallback((count: number = 1): void => {
    dispatch({ type: 'vim_delete_to_end_of_line', payload: { count } });
  }, []);

  const vimDeleteToStartOfLine = useCallback((): void => {
    dispatch({ type: 'vim_delete_to_start_of_line' });
  }, []);

  const vimChangeToEndOfLine = useCallback((count: number = 1): void => {
    dispatch({ type: 'vim_change_to_end_of_line', payload: { count } });
  }, []);

  const vimDeleteToFirstNonWhitespace = useCallback((): void => {
    dispatch({ type: 'vim_delete_to_first_nonwhitespace' });
  }, []);

  const vimChangeToStartOfLine = useCallback((): void => {
    dispatch({ type: 'vim_change_to_start_of_line' });
  }, []);

  const vimChangeToFirstNonWhitespace = useCallback((): void => {
    dispatch({ type: 'vim_change_to_first_nonwhitespace' });
  }, []);

  const vimDeleteToFirstLine = useCallback((count: number): void => {
    dispatch({ type: 'vim_delete_to_first_line', payload: { count } });
  }, []);

  const vimDeleteToLastLine = useCallback((count: number): void => {
    dispatch({ type: 'vim_delete_to_last_line', payload: { count } });
  }, []);

  const vimChangeMovement = useCallback(
    (movement: 'h' | 'j' | 'k' | 'l', count: number): void => {
      dispatch({ type: 'vim_change_movement', payload: { movement, count } });
    },
    [],
  );

  // New vim navigation and operation methods
  // 新たに加えた Vim の移動・編集操作。
  const vimMoveLeft = useCallback((count: number): void => {
    dispatch({ type: 'vim_move_left', payload: { count } });
  }, []);

  const vimMoveRight = useCallback((count: number): void => {
    dispatch({ type: 'vim_move_right', payload: { count } });
  }, []);

  const vimMoveUp = useCallback((count: number): void => {
    dispatch({ type: 'vim_move_up', payload: { count } });
  }, []);

  const vimMoveDown = useCallback((count: number): void => {
    dispatch({ type: 'vim_move_down', payload: { count } });
  }, []);

  const vimMoveWordForward = useCallback((count: number): void => {
    dispatch({ type: 'vim_move_word_forward', payload: { count } });
  }, []);

  const vimMoveWordBackward = useCallback((count: number): void => {
    dispatch({ type: 'vim_move_word_backward', payload: { count } });
  }, []);

  const vimMoveWordEnd = useCallback((count: number): void => {
    dispatch({ type: 'vim_move_word_end', payload: { count } });
  }, []);

  const vimMoveBigWordForward = useCallback((count: number): void => {
    dispatch({ type: 'vim_move_big_word_forward', payload: { count } });
  }, []);

  const vimMoveBigWordBackward = useCallback((count: number): void => {
    dispatch({ type: 'vim_move_big_word_backward', payload: { count } });
  }, []);

  const vimMoveBigWordEnd = useCallback((count: number): void => {
    dispatch({ type: 'vim_move_big_word_end', payload: { count } });
  }, []);

  const vimDeleteChar = useCallback((count: number): void => {
    dispatch({ type: 'vim_delete_char', payload: { count } });
  }, []);

  const vimDeleteCharBefore = useCallback((count: number): void => {
    dispatch({ type: 'vim_delete_char_before', payload: { count } });
  }, []);

  const vimToggleCase = useCallback((count: number): void => {
    dispatch({ type: 'vim_toggle_case', payload: { count } });
  }, []);

  const vimReplaceChar = useCallback((char: string, count: number): void => {
    dispatch({ type: 'vim_replace_char', payload: { char, count } });
  }, []);

  const vimFindCharForward = useCallback(
    (char: string, count: number, till: boolean): void => {
      dispatch({
        type: 'vim_find_char_forward',
        payload: { char, count, till },
      });
    },
    [],
  );

  const vimFindCharBackward = useCallback(
    (char: string, count: number, till: boolean): void => {
      dispatch({
        type: 'vim_find_char_backward',
        payload: { char, count, till },
      });
    },
    [],
  );

  const vimDeleteToCharForward = useCallback(
    (char: string, count: number, till: boolean): void => {
      dispatch({
        type: 'vim_delete_to_char_forward',
        payload: { char, count, till },
      });
    },
    [],
  );

  const vimDeleteToCharBackward = useCallback(
    (char: string, count: number, till: boolean): void => {
      dispatch({
        type: 'vim_delete_to_char_backward',
        payload: { char, count, till },
      });
    },
    [],
  );

  const vimInsertAtCursor = useCallback((): void => {
    dispatch({ type: 'vim_insert_at_cursor' });
  }, []);

  const vimAppendAtCursor = useCallback((): void => {
    dispatch({ type: 'vim_append_at_cursor' });
  }, []);

  const vimOpenLineBelow = useCallback((): void => {
    dispatch({ type: 'vim_open_line_below' });
  }, []);

  const vimOpenLineAbove = useCallback((): void => {
    dispatch({ type: 'vim_open_line_above' });
  }, []);

  const vimAppendAtLineEnd = useCallback((): void => {
    dispatch({ type: 'vim_append_at_line_end' });
  }, []);

  const vimInsertAtLineStart = useCallback((): void => {
    dispatch({ type: 'vim_insert_at_line_start' });
  }, []);

  const vimMoveToLineStart = useCallback((): void => {
    dispatch({ type: 'vim_move_to_line_start' });
  }, []);

  const vimMoveToLineEnd = useCallback((): void => {
    dispatch({ type: 'vim_move_to_line_end' });
  }, []);

  const vimMoveToFirstNonWhitespace = useCallback((): void => {
    dispatch({ type: 'vim_move_to_first_nonwhitespace' });
  }, []);

  const vimMoveToFirstLine = useCallback((): void => {
    dispatch({ type: 'vim_move_to_first_line' });
  }, []);

  const vimMoveToLastLine = useCallback((): void => {
    dispatch({ type: 'vim_move_to_last_line' });
  }, []);

  const vimMoveToLine = useCallback((lineNumber: number): void => {
    dispatch({ type: 'vim_move_to_line', payload: { lineNumber } });
  }, []);

  const vimEscapeInsertMode = useCallback((): void => {
    dispatch({ type: 'vim_escape_insert_mode' });
  }, []);

  const vimYankLine = useCallback((count: number): void => {
    dispatch({ type: 'vim_yank_line', payload: { count } });
  }, []);

  const vimYankWordForward = useCallback((count: number): void => {
    dispatch({ type: 'vim_yank_word_forward', payload: { count } });
  }, []);

  const vimYankBigWordForward = useCallback((count: number): void => {
    dispatch({ type: 'vim_yank_big_word_forward', payload: { count } });
  }, []);

  const vimYankWordEnd = useCallback((count: number): void => {
    dispatch({ type: 'vim_yank_word_end', payload: { count } });
  }, []);

  const vimYankBigWordEnd = useCallback((count: number): void => {
    dispatch({ type: 'vim_yank_big_word_end', payload: { count } });
  }, []);

  const vimYankToEndOfLine = useCallback((count: number): void => {
    dispatch({ type: 'vim_yank_to_end_of_line', payload: { count } });
  }, []);

  const vimPasteAfter = useCallback((count: number): void => {
    dispatch({ type: 'vim_paste_after', payload: { count } });
  }, []);

  const vimPasteBefore = useCallback((count: number): void => {
    dispatch({ type: 'vim_paste_before', payload: { count } });
  }, []);

  const openInExternalEditor = useCallback(async (): Promise<void> => {
    const tmpDir = fs.mkdtempSync(
      pathMod.join(os.tmpdir(), `${BRAND_CLI_SLUG}-edit-`),
    );
    // .md so GUI editors syntax-highlight the prompt.
    // GUI エディターでプロンプトを Markdown として色分けできるよう、拡張子に .md を使う。
    const filePath = pathMod.join(tmpDir, 'buffer.md');
    // Expand paste placeholders so user sees full content in editor
    // 外部エディターで全文を読めるよう、貼り付けの仮表示を展開する。
    const expandedText = expandPastePlaceholders(text, pastedContent);
    fs.writeFileSync(filePath, expandedText, 'utf8');

    dispatch({ type: 'create_undo_snapshot' });

    try {
      await openFileInEditor(
        filePath,
        stdin,
        setRawMode,
        getPreferredEditor?.(),
      );

      let newText = fs.readFileSync(filePath, 'utf8');
      newText = newText.replace(/\r\n?/g, '\n');

      // Attempt to re-collapse unchanged pasted content back into placeholders
      // 変更されていない貼り付け内容は、可能なら仮表示に折りたたみ直す。
      const sortedPlaceholders = Object.entries(pastedContent).sort(
        (a, b) => b[1].length - a[1].length,
      );
      for (const [id, content] of sortedPlaceholders) {
        if (newText.includes(content)) {
          newText = newText.replace(content, id);
        }
      }

      // Drop the single trailing newline most editors append at EOF, otherwise
      // every round trip through the editor adds another blank line. This has
      // to run *after* re-collapsing: a pasted block that already ends in \n
      // would no longer match its placeholder if we trimmed first.
      // 多くのエディターがファイル末尾に付ける改行を1つだけ取り除き、開き直すたびに空行が増えるのを防ぐ。
      // もともと改行で終わる貼り付け内容を先に切ると照合できなくなるため、仮表示へ折りたたみ直してから行う。
      newText = newText.replace(/\n$/, '');

      dispatch({ type: 'set_text', payload: newText, pushToUndo: false });
    } catch {
      // openFileInEditor already surfaced this to the user; reporting again
      // here is what produced the duplicate "external editor error" pair.
      // エラーは openFileInEditor がすでに通知している。
      // ここでも報告すると外部エディターのエラーが二重に表示される。
    } finally {
      try {
        fs.unlinkSync(filePath);
      } catch {
        /* ignore */
        // 無視する
      }
      try {
        fs.rmdirSync(tmpDir);
      } catch {
        /* ignore */
        // 無視する
      }
    }
  }, [text, pastedContent, stdin, setRawMode, getPreferredEditor]);

  const handleInput = useCallback(
    (key: Key): boolean => {
      const { sequence: input } = key;

      if (key.name === 'paste') {
        insert(input, { paste: true });
        return true;
      }
      if (keyMatchers[Command.RETURN](key)) {
        if (singleLine) {
          return false;
        }
        newline();
        return true;
      }
      if (keyMatchers[Command.NEWLINE](key)) {
        if (singleLine) {
          return false;
        }
        newline();
        return true;
      }
      if (keyMatchers[Command.MOVE_LEFT](key)) {
        if (cursorRow === 0 && cursorCol === 0) return false;
        move('left');
        return true;
      }
      if (keyMatchers[Command.MOVE_RIGHT](key)) {
        const lastLineIdx = lines.length - 1;
        if (
          cursorRow === lastLineIdx &&
          cursorCol === cpLen(lines[lastLineIdx] ?? '')
        ) {
          return false;
        }
        move('right');
        return true;
      }
      if (keyMatchers[Command.MOVE_UP](key)) {
        if (visualCursor[0] === 0) return false;
        move('up');
        return true;
      }
      if (keyMatchers[Command.MOVE_DOWN](key)) {
        if (visualCursor[0] === visualLines.length - 1) return false;
        move('down');
        return true;
      }
      if (keyMatchers[Command.MOVE_WORD_LEFT](key)) {
        move('wordLeft');
        return true;
      }
      if (keyMatchers[Command.MOVE_WORD_RIGHT](key)) {
        move('wordRight');
        return true;
      }
      if (keyMatchers[Command.HOME](key)) {
        move('home');
        return true;
      }
      if (keyMatchers[Command.END](key)) {
        move('end');
        return true;
      }
      if (keyMatchers[Command.CLEAR_INPUT](key)) {
        if (text.length > 0) {
          setText('');
        }
        // Always return false so the event propagates to AppContainer's
        // QUIT handler, which tracks the "press Ctrl+C twice to exit" count.
        // 常に false を返し、Ctrl+C を2回押したら終了する回数を数える AppContainer の終了ハンドラーにもイベントを渡す。
        return false;
      }
      if (keyMatchers[Command.KILL_LINE_RIGHT](key)) {
        killLineRight();
        return true;
      }
      if (keyMatchers[Command.KILL_LINE_LEFT](key)) {
        killLineLeft();
        return true;
      }
      if (keyMatchers[Command.DELETE_WORD_BACKWARD](key)) {
        deleteWordLeft();
        return true;
      }
      if (keyMatchers[Command.DELETE_WORD_FORWARD](key)) {
        deleteWordRight();
        return true;
      }
      if (keyMatchers[Command.DELETE_CHAR_LEFT](key)) {
        backspace();
        return true;
      }
      if (keyMatchers[Command.DELETE_CHAR_RIGHT](key)) {
        const lastLineIdx = lines.length - 1;
        if (
          cursorRow === lastLineIdx &&
          cursorCol === cpLen(lines[lastLineIdx] ?? '')
        ) {
          return false;
        }
        del();
        return true;
      }
      if (keyMatchers[Command.UNDO](key)) {
        undo();
        return true;
      }
      if (keyMatchers[Command.REDO](key)) {
        redo();
        return true;
      }
      if (key.insertable) {
        insert(input, { paste: false });
        return true;
      }
      return false;
    },
    [
      newline,
      move,
      deleteWordLeft,
      deleteWordRight,
      killLineRight,
      killLineLeft,
      backspace,
      del,
      insert,
      undo,
      redo,
      cursorRow,
      cursorCol,
      lines,
      singleLine,
      setText,
      text,
      visualCursor,
      visualLines,
      keyMatchers,
    ],
  );

  const visualScrollRow = useMemo(() => {
    const totalVisualLines = visualLines.length;
    return Math.min(
      actualScrollRowState,
      Math.max(0, totalVisualLines - viewport.height),
    );
  }, [visualLines.length, actualScrollRowState, viewport.height]);

  const renderedVisualLines = useMemo(
    () => visualLines.slice(visualScrollRow, visualScrollRow + viewport.height),
    [visualLines, visualScrollRow, viewport.height],
  );

  const replaceRange = useCallback(
    (
      startRow: number,
      startCol: number,
      endRow: number,
      endCol: number,
      text: string,
    ): void => {
      dispatch({
        type: 'replace_range',
        payload: { startRow, startCol, endRow, endCol, text },
      });
    },
    [],
  );

  const replaceRangeByOffset = useCallback(
    (startOffset: number, endOffset: number, replacementText: string): void => {
      const [startRow, startCol] = offsetToLogicalPos(text, startOffset);
      const [endRow, endCol] = offsetToLogicalPos(text, endOffset);
      replaceRange(startRow, startCol, endRow, endCol, replacementText);
    },
    [text, replaceRange],
  );

  const moveToOffset = useCallback((offset: number): void => {
    dispatch({ type: 'move_to_offset', payload: { offset } });
  }, []);

  const moveToVisualPosition = useCallback(
    (visRow: number, visCol: number): void => {
      const {
        visualLines,
        visualToLogicalMap,
        transformedToLogicalMaps,
        visualToTransformedMap,
      } = visualLayout;
      // Clamp visRow to valid range
      // visRow を有効な行の範囲に収める。
      const clampedVisRow = Math.max(
        0,
        Math.min(visRow, visualLines.length - 1),
      );
      const visualLine = visualLines[clampedVisRow] || '';

      if (visualToLogicalMap[clampedVisRow]) {
        const [logRow] = visualToLogicalMap[clampedVisRow];
        const transformedToLogicalMap =
          transformedToLogicalMaps?.[logRow] ?? [];

        // Where does this visual line begin within the transformed line?
        // この表示行の開始位置が、表示変換後の行のどの列に当たるかを求める。
        const startColInTransformed =
          visualToTransformedMap?.[clampedVisRow] ?? 0;

        // Handle wide characters: convert visual X position to character offset
        // 幅の広い文字も考慮し、画面上の横位置を文字のオフセットに変換する。
        const codePoints = toCodePoints(visualLine);
        let currentVisX = 0;
        let charOffset = 0;

        for (const char of codePoints) {
          const charWidth = getCachedStringWidth(char);
          // If the click is within this character
          // クリック位置がこの文字の表示範囲に入っている場合。
          if (visCol < currentVisX + charWidth) {
            // Check if we clicked the second half of a wide character
            // 幅の広い文字のうち、後半のセルがクリックされたかを調べる。
            if (charWidth > 1 && visCol >= currentVisX + charWidth / 2) {
              charOffset++;
            }
            break;
          }
          currentVisX += charWidth;
          charOffset++;
        }

        // Clamp charOffset to length
        // 文字のオフセットを文字列の長さの範囲に収める。
        charOffset = Math.min(charOffset, codePoints.length);

        // Map character offset through transformations to get logical position
        // 表示変換の対応表をたどり、文字のオフセットから論理位置を求める。
        const transformedCol = Math.min(
          startColInTransformed + charOffset,
          Math.max(0, transformedToLogicalMap.length - 1),
        );

        const newCursorRow = logRow;
        const newCursorCol =
          transformedToLogicalMap[transformedCol] ?? cpLen(lines[logRow] ?? '');

        dispatch({
          type: 'set_cursor',
          payload: {
            cursorRow: newCursorRow,
            cursorCol: newCursorCol,
            preferredCol: charOffset,
          },
        });
      }
    },
    [visualLayout, lines],
  );

  const getLogicalPositionFromVisual = useCallback(
    (visRow: number, visCol: number): { row: number; col: number } | null => {
      const {
        visualLines,
        visualToLogicalMap,
        transformedToLogicalMaps,
        visualToTransformedMap,
      } = visualLayout;

      // Clamp visRow to valid range
      // visRow を有効な行の範囲に収める。
      const clampedVisRow = Math.max(
        0,
        Math.min(visRow, visualLines.length - 1),
      );
      const visualLine = visualLines[clampedVisRow] || '';

      if (!visualToLogicalMap[clampedVisRow]) {
        return null;
      }

      const [logRow] = visualToLogicalMap[clampedVisRow];
      const transformedToLogicalMap = transformedToLogicalMaps?.[logRow] ?? [];

      // Where does this visual line begin within the transformed line?
      // この表示行の開始位置が、表示変換後の行のどの列に当たるかを求める。
      const startColInTransformed =
        visualToTransformedMap?.[clampedVisRow] ?? 0;

      // Handle wide characters: convert visual X position to character offset
      // 幅の広い文字も考慮し、画面上の横位置を文字のオフセットに変換する。
      const codePoints = toCodePoints(visualLine);
      let currentVisX = 0;
      let charOffset = 0;

      for (const char of codePoints) {
        const charWidth = getCachedStringWidth(char);
        if (visCol < currentVisX + charWidth) {
          if (charWidth > 1 && visCol >= currentVisX + charWidth / 2) {
            charOffset++;
          }
          break;
        }
        currentVisX += charWidth;
        charOffset++;
      }

      charOffset = Math.min(charOffset, codePoints.length);

      const transformedCol = Math.min(
        startColInTransformed + charOffset,
        Math.max(0, transformedToLogicalMap.length - 1),
      );

      const row = logRow;
      const col =
        transformedToLogicalMap[transformedCol] ?? cpLen(lines[logRow] ?? '');

      return { row, col };
    },
    [visualLayout, lines],
  );

  const getOffset = useCallback(
    (): number => logicalPosToOffset(lines, cursorRow, cursorCol),
    [lines, cursorRow, cursorCol],
  );

  const getSnapshot = useCallback(
    (): TextBufferSnapshot => ({
      lines: [...lines],
      cursorRow,
      cursorCol,
      pastedContent: { ...pastedContent },
      expandedPaste: expandedPaste ? { ...expandedPaste } : null,
      imagePastedContent: { ...imagePastedContent },
      nextImagePasteId,
    }),
    [
      lines,
      cursorRow,
      cursorCol,
      pastedContent,
      expandedPaste,
      imagePastedContent,
      nextImagePasteId,
    ],
  );

  const restoreSnapshot = useCallback((snapshot: TextBufferSnapshot): void => {
    dispatch({ type: 'restore_snapshot', payload: snapshot });
  }, []);

  const togglePasteExpansion = useCallback(
    (id: string, row: number, col: number): void => {
      dispatch({ type: 'toggle_paste_expansion', payload: { id, row, col } });
    },
    [],
  );

  const getExpandedPasteAtLineCallback = useCallback(
    (lineIndex: number): string | null =>
      getExpandedPasteAtLine(lineIndex, expandedPaste),
    [expandedPaste],
  );

  const returnValue: TextBuffer = useMemo(
    () => ({
      lines,
      text,
      cursor: [cursorRow, cursorCol],
      preferredCol,
      selectionAnchor,
      pastedContent,
      imagePastedContent,
      nextImagePasteId,
      reserveImagePasteIds,
      addImagePaste,
      resolveImagePaste,

      allVisualLines: visualLines,
      viewportVisualLines: renderedVisualLines,
      visualCursor,
      visualScrollRow,
      viewportHeight: viewport.height,
      visualToLogicalMap,
      transformedToLogicalMaps,
      visualToTransformedMap,
      transformationsByLine,
      visualLayout,
      setText,
      insert,
      newline,
      backspace,
      del,
      move,
      undo,
      redo,
      replaceRange,
      replaceRangeByOffset,
      moveToOffset,
      getOffset,
      getSnapshot,
      restoreSnapshot,
      moveToVisualPosition,
      getLogicalPositionFromVisual,
      getExpandedPasteAtLine: getExpandedPasteAtLineCallback,
      togglePasteExpansion,
      expandedPaste,
      deleteWordLeft,
      deleteWordRight,

      killLineRight,
      killLineLeft,
      handleInput,
      openInExternalEditor,
      // Vim-specific operations
      // Vim 固有の操作
      vimDeleteWordForward,
      vimDeleteWordBackward,
      vimDeleteWordEnd,
      vimDeleteBigWordForward,
      vimDeleteBigWordBackward,
      vimDeleteBigWordEnd,
      vimChangeWordForward,
      vimChangeWordBackward,
      vimChangeWordEnd,
      vimChangeBigWordForward,
      vimChangeBigWordBackward,
      vimChangeBigWordEnd,
      vimDeleteLine,
      vimChangeLine,
      vimDeleteToEndOfLine,
      vimDeleteToStartOfLine,
      vimChangeToEndOfLine,
      vimDeleteToFirstNonWhitespace,
      vimChangeToStartOfLine,
      vimChangeToFirstNonWhitespace,
      vimDeleteToFirstLine,
      vimDeleteToLastLine,
      vimChangeMovement,
      vimMoveLeft,
      vimMoveRight,
      vimMoveUp,
      vimMoveDown,
      vimMoveWordForward,
      vimMoveWordBackward,
      vimMoveWordEnd,
      vimMoveBigWordForward,
      vimMoveBigWordBackward,
      vimMoveBigWordEnd,
      vimDeleteChar,
      vimDeleteCharBefore,
      vimToggleCase,
      vimReplaceChar,
      vimFindCharForward,
      vimFindCharBackward,
      vimDeleteToCharForward,
      vimDeleteToCharBackward,
      vimInsertAtCursor,
      vimAppendAtCursor,
      vimOpenLineBelow,
      vimOpenLineAbove,
      vimAppendAtLineEnd,
      vimInsertAtLineStart,
      vimMoveToLineStart,
      vimMoveToLineEnd,
      vimMoveToFirstNonWhitespace,
      vimMoveToFirstLine,
      vimMoveToLastLine,
      vimMoveToLine,
      vimEscapeInsertMode,
      vimYankLine,
      vimYankWordForward,
      vimYankBigWordForward,
      vimYankWordEnd,
      vimYankBigWordEnd,
      vimYankToEndOfLine,
      vimPasteAfter,
      vimPasteBefore,
    }),
    [
      lines,
      text,
      cursorRow,
      cursorCol,
      preferredCol,
      selectionAnchor,
      pastedContent,
      imagePastedContent,
      nextImagePasteId,
      reserveImagePasteIds,
      addImagePaste,
      resolveImagePaste,
      visualLines,
      renderedVisualLines,
      visualCursor,
      visualScrollRow,
      viewport.height,
      visualToLogicalMap,
      transformedToLogicalMaps,
      visualToTransformedMap,
      transformationsByLine,
      visualLayout,
      setText,
      insert,
      newline,
      backspace,
      del,
      move,
      undo,
      redo,
      replaceRange,
      replaceRangeByOffset,
      moveToOffset,
      getOffset,
      getSnapshot,
      restoreSnapshot,
      moveToVisualPosition,
      getLogicalPositionFromVisual,
      getExpandedPasteAtLineCallback,
      togglePasteExpansion,
      expandedPaste,
      deleteWordLeft,
      deleteWordRight,
      killLineRight,
      killLineLeft,
      handleInput,
      openInExternalEditor,
      vimDeleteWordForward,
      vimDeleteWordBackward,
      vimDeleteWordEnd,
      vimDeleteBigWordForward,
      vimDeleteBigWordBackward,
      vimDeleteBigWordEnd,
      vimChangeWordForward,
      vimChangeWordBackward,
      vimChangeWordEnd,
      vimChangeBigWordForward,
      vimChangeBigWordBackward,
      vimChangeBigWordEnd,
      vimDeleteLine,
      vimChangeLine,
      vimDeleteToEndOfLine,
      vimDeleteToStartOfLine,
      vimChangeToEndOfLine,
      vimDeleteToFirstNonWhitespace,
      vimChangeToStartOfLine,
      vimChangeToFirstNonWhitespace,
      vimDeleteToFirstLine,
      vimDeleteToLastLine,
      vimChangeMovement,
      vimMoveLeft,
      vimMoveRight,
      vimMoveUp,
      vimMoveDown,
      vimMoveWordForward,
      vimMoveWordBackward,
      vimMoveWordEnd,
      vimMoveBigWordForward,
      vimMoveBigWordBackward,
      vimMoveBigWordEnd,
      vimDeleteChar,
      vimDeleteCharBefore,
      vimToggleCase,
      vimReplaceChar,
      vimFindCharForward,
      vimFindCharBackward,
      vimDeleteToCharForward,
      vimDeleteToCharBackward,
      vimInsertAtCursor,
      vimAppendAtCursor,
      vimOpenLineBelow,
      vimOpenLineAbove,
      vimAppendAtLineEnd,
      vimInsertAtLineStart,
      vimMoveToLineStart,
      vimMoveToLineEnd,
      vimMoveToFirstNonWhitespace,
      vimMoveToFirstLine,
      vimMoveToLastLine,
      vimMoveToLine,
      vimEscapeInsertMode,
      vimYankLine,
      vimYankWordForward,
      vimYankBigWordForward,
      vimYankWordEnd,
      vimYankBigWordEnd,
      vimYankToEndOfLine,
      vimPasteAfter,
      vimPasteBefore,
    ],
  );
  return returnValue;
}

export interface TextBuffer {
  // State
  // バッファの状態
  lines: string[]; // Logical lines（論理行の一覧。）
  text: string;
  cursor: [number, number]; // Logical cursor [row, col]（カーソルの論理位置を示す行と列。）
  /**
   * When the user moves the caret vertically we try to keep their original
   * horizontal column even when passing through shorter lines.  We remember
   * that *preferred* column in this field while the user is still travelling
   * vertically.  Any explicit horizontal movement resets the preference.
   */
  // カーソルを上下に動かす間は、途中に短い行があっても元の横位置をできるだけ保つ。
  // この項目に移動先として優先する列を記録し、明示的に左右へ動かしたらリセットする。
  preferredCol: number | null; // Preferred visual column（上下移動で優先する表示上の列。）
  selectionAnchor: [number, number] | null; // Logical selection anchor（論理座標で表した選択範囲の起点。）
  pastedContent: Record<string, string>;
  /** Inline image PastedContent entries keyed by numeric ID ([Image #N]). */
  // 仮表示 [Image #N] に対応する数値 ID をキーにした、インライン画像の PastedContent。
  imagePastedContent: Record<number, PastedContent>;
  /** Next image paste ID (monotonically increasing). */
  // 次の画像貼り付けに使う、単調に増加する ID。
  nextImagePasteId: number;
  /** Atomically reserve image paste IDs before React publishes reducer state. */
  // React が reducer の状態を反映する前に、画像貼り付け用の ID を重ならないよう確保する。
  reserveImagePasteIds: (count: number) => number[];
  /** Register an inline image paste. Inserts it into the tracking map; the caller inserts the placeholder separately. */
  // インライン画像の貼り付け情報を追跡用のマップに登録する。
  // 対応する仮表示は呼び出し側が別途挿入する。
  addImagePaste: (id: number, content: PastedContent) => void;
  /** Replace a deferred image only if the same preparation is still registered. */
  // 準備中の画像は、同じ準備処理がまだ登録されている場合だけ置き換える。
  resolveImagePaste: (
    id: number,
    preparationId: string,
    content: PastedContent,
  ) => void;

  // Visual state (handles wrapping)
  // 折り返しを考慮した表示状態
  allVisualLines: string[]; // All visual lines for the current text and viewport width.（現在の本文を現在の表示幅で折り返したすべての行。）
  viewportVisualLines: string[]; // The subset of visual lines to be rendered based on visualScrollRow and viewport.height（visualScrollRow と viewport.height に従い、表示行のうち描画する部分を取り出したもの。）
  visualCursor: [number, number]; // Visual cursor [row, col] relative to the start of all visualLines（visualLines 全体の先頭を基準とした表示カーソルの位置 [row, col]。）
  visualScrollRow: number; // Scroll position for visual lines (index of the first visible visual line)（スクロール後、画面の先頭に表示する表示行のインデックス。）
  viewportHeight: number; // The maximum height of the viewport（表示領域の最大の高さ。）
  /**
   * For each visual line (by absolute index in allVisualLines) provides a tuple
   * [logicalLineIndex, startColInLogical] that maps where that visual line
   * begins within the logical buffer. Indices are code-point based.
   */
  // allVisualLines 内の絶対インデックスで指定した各表示行について、開始位置を論理バッファー上の [logicalLineIndex, startColInLogical] で表す。
  // 位置はコードポイント単位。
  visualToLogicalMap: Array<[number, number]>;
  /**
   * For each logical line, an array mapping transformed positions (in the transformed
   * line) back to logical column indices.
   */
  // 論理行ごとに、変換後の行内の位置から元の論理列を引く対応表。
  transformedToLogicalMaps: number[][];
  /**
   * For each visual line (absolute index across all visual lines), the start index
   * within that logical line's transformed content.
   */
  // 全表示行を通した番号を使い、各表示行が、対応する論理行の変換後の文字列のどこから始まるかを示す。
  visualToTransformedMap: number[];
  /** Cached transformations per logical line */
  // 論理行ごとにキャッシュした表示変換の情報。
  transformationsByLine: Transformation[][];
  visualLayout: VisualLayout;

  // Actions
  // バッファに対する操作

  /**
   * Replaces the entire buffer content with the provided text.
   * The operation is undoable by default. Pass `{ pushToUndo: false }` to
   * skip adding the previous state to the undo stack (e.g. when restoring
   * text after a rewind where the previous empty state is not meaningful).
   */
  // バッファ全体を指定の本文で置き換える。
  // 既定では元に戻せる。
  // 巻き戻し後に本文を復元する際、直前の空欄を履歴に残す意味がない場合などは、pushToUndo を false にして以前の状態を取り消し履歴に加えないようにする。
  setText: (
    text: string,
    cursorPosition?: 'start' | 'end' | number,
    options?: { pushToUndo?: boolean },
  ) => void;
  /**
   * Insert a single character or string without newlines.
   */
  // 改行を含まない文字または文字列を挿入する。
  insert: (ch: string, opts?: { paste?: boolean }) => void;
  newline: () => void;
  backspace: () => void;
  del: () => void;
  move: (dir: Direction) => void;
  undo: () => void;
  redo: () => void;
  /**
   * Replaces the text within the specified range with new text.
   * Handles both single-line and multi-line ranges.
   *
   * @param startRow The starting row index (inclusive).
   * @param startCol The starting column index (inclusive, code-point based).
   * @param endRow The ending row index (inclusive).
   * @param endCol The ending column index (exclusive, code-point based).
   * @param text The new text to insert.
   * @returns True if the buffer was modified, false otherwise.
   */
  // 指定範囲を text で置き換える。
  // 単一行にも複数行にも対応する。
  // startRow と endRow はどちらも範囲に含み、コードポイント単位の列では startCol を含めて endCol を含めない。
  // バッファに変更があれば true、それ以外は false を返す。
  replaceRange: (
    startRow: number,
    startCol: number,
    endRow: number,
    endCol: number,
    text: string,
  ) => void;
  /**
   * Delete the word to the *left* of the caret, mirroring common
   * Ctrl/Alt+Backspace behaviour in editors & terminals. Both the adjacent
   * whitespace *and* the word characters immediately preceding the caret are
   * removed.  If the caret is already at column‑0 this becomes a no-op.
   */
  // 一般的なエディターや端末の Ctrl または Alt と Backspace の組み合わせと同じく、カーソルの左にある単語を削除する。
  // 隣の空白とその手前に続く単語の文字を取り除く。
  // すでに列0なら何もしない。
  deleteWordLeft: () => void;
  /**
   * Delete the word to the *right* of the caret, akin to many editors'
   * Ctrl/Alt+Delete shortcut.  Removes any whitespace/punctuation that
   * follows the caret and the next contiguous run of word characters.
   */
  // 多くのエディターの Ctrl または Alt と Delete の組み合わせと同じく、カーソルの右にある単語を削除する。
  // 直後の空白や句読点に続いて、その次に連続する単語の文字も取り除く。
  deleteWordRight: () => void;

  /**
   * Deletes text from the cursor to the end of the current line.
   */
  // カーソルから現在の行の末尾までを削除する。
  killLineRight: () => void;
  /**
   * Deletes text from the start of the current line to the cursor.
   */
  // 現在の行の先頭からカーソルまでを削除する。
  killLineLeft: () => void;
  /**
   * High level "handleInput" – receives what Ink gives us.
   */
  // Ink が渡す入力をまとめて受け取る handleInput。
  handleInput: (key: Key) => boolean;
  /**
   * Opens the current buffer contents in the user's preferred terminal text
   * editor ($VISUAL or $EDITOR, falling back to "vi").  The method blocks
   * until the editor exits, then reloads the file and replaces the in‑memory
   * buffer with whatever the user saved.
   *
   * The operation is treated as a single undoable edit – we snapshot the
   * previous state *once* before launching the editor so one `undo()` will
   * revert the entire change set.
   *
   * Note: We purposefully rely on the *synchronous* spawn API so that the
   * calling process genuinely waits for the editor to close before
   * continuing.  This mirrors Git's behaviour and simplifies downstream
   * control‑flow (callers can simply `await` the Promise).
   */
  // 現在の本文をユーザーの優先エディターで開く。
  // VISUAL または EDITOR の設定に従い、どちらもなければ vi を使う。
  // エディターの終了を待って保存内容を読み直し、メモリ上のバッファを置き換える。
  // 起動前に1回だけ状態を記録するため、一連の変更は1回の undo() で戻せる。
  // Git と同様に呼び出し側がエディター終了まで待つことを保証するため、同期的なプロセス起動を使い、呼び出し側は Promise を待てばよい。
  openInExternalEditor: () => Promise<void>;

  replaceRangeByOffset: (
    startOffset: number,
    endOffset: number,
    replacementText: string,
  ) => void;
  getOffset: () => number;
  /** Capture the composer state for a stash / restore round trip. */
  // 下書きの一時保管と復元のため、入力欄の現在の状態を記録する。
  getSnapshot: () => TextBufferSnapshot;
  /**
   * Replace the buffer with a previously captured snapshot. Not undoable: the
   * empty state a stash leaves behind is not meaningful history.
   */
  // 保存済みのスナップショットでバッファを置き換える。
  // 一時保管後の空欄を履歴に残す意味がないため、この操作自体は取り消し履歴に入れない。
  restoreSnapshot: (snapshot: TextBufferSnapshot) => void;
  moveToOffset(offset: number): void;
  moveToVisualPosition(visualRow: number, visualCol: number): void;
  /**
   * Convert visual coordinates to logical position without moving cursor.
   * Returns null if the position is out of bounds.
   */
  // カーソルを移動せず、表示上の座標を論理位置に変換する。
  // 範囲外なら null を返す。
  getLogicalPositionFromVisual(
    visualRow: number,
    visualCol: number,
  ): { row: number; col: number } | null;
  /**
   * Check if a line index falls within an expanded paste region.
   * Returns the paste placeholder ID if found, null otherwise.
   */
  // 指定した行が展開中の貼り付け範囲に含まれていれば、そのプレースホルダーの ID を返す。
  // 該当しなければ null を返す。
  getExpandedPasteAtLine(lineIndex: number): string | null;
  /**
   * Toggle expansion state for a paste placeholder.
   * If collapsed, expands to show full content inline.
   * If expanded, collapses back to placeholder.
   */
  // 貼り付け内容の表示を切り替える。
  // 折りたたまれていればその場に全文を表示し、展開されていればプレースホルダーに戻す。
  togglePasteExpansion(id: string, row: number, col: number): void;
  /**
   * The current expanded paste info (read-only).
   */
  // 現在展開している貼り付け内容の情報。
  // 読み取り専用。
  expandedPaste: ExpandedPasteInfo | null;

  // Vim-specific operations
  // Vim 固有の操作
  /**
   * Delete N words forward from cursor position (vim 'dw' command)
   */
  // カーソルから先へ N 単語分を削除する（Vim の dw）。
  vimDeleteWordForward: (count: number) => void;
  /**
   * Delete N words backward from cursor position (vim 'db' command)
   */
  // カーソルから手前へ N 単語分を削除する（Vim の db）。
  vimDeleteWordBackward: (count: number) => void;
  /**
   * Delete to end of N words from cursor position (vim 'de' command)
   */
  // カーソルから N 番目の単語の末尾までを削除する（Vim の de）。
  vimDeleteWordEnd: (count: number) => void;
  /**
   * Delete N big words forward from cursor position (vim 'dW' command)
   */
  // カーソルから先へ、空白区切りで N 語分を削除する（Vim の dW）。
  vimDeleteBigWordForward: (count: number) => void;
  /**
   * Delete N big words backward from cursor position (vim 'dB' command)
   */
  // カーソルから手前へ、空白区切りで N 語分を削除する（Vim の dB）。
  vimDeleteBigWordBackward: (count: number) => void;
  /**
   * Delete to end of N big words from cursor position (vim 'dE' command)
   */
  // カーソルから、空白区切りで N 番目の語の末尾までを削除する（Vim の dE）。
  vimDeleteBigWordEnd: (count: number) => void;
  /**
   * Change N words forward from cursor position (vim 'cw' command)
   */
  // カーソルから先へ N 単語分を変更する（Vim の cw）。
  vimChangeWordForward: (count: number) => void;
  /**
   * Change N words backward from cursor position (vim 'cb' command)
   */
  // カーソルから手前へ N 単語分を変更する（Vim の cb）。
  vimChangeWordBackward: (count: number) => void;
  /**
   * Change to end of N words from cursor position (vim 'ce' command)
   */
  // カーソルから N 番目の単語の末尾までを変更する（Vim の ce）。
  vimChangeWordEnd: (count: number) => void;
  /**
   * Change N big words forward from cursor position (vim 'cW' command)
   */
  // カーソルから先へ、空白区切りで N 語分を変更する（Vim の cW）。
  vimChangeBigWordForward: (count: number) => void;
  /**
   * Change N big words backward from cursor position (vim 'cB' command)
   */
  // カーソルから手前へ、空白区切りで N 語分を変更する（Vim の cB）。
  vimChangeBigWordBackward: (count: number) => void;
  /**
   * Change to end of N big words from cursor position (vim 'cE' command)
   */
  // カーソルから、空白区切りで N 番目の語の末尾までを変更する（Vim の cE）。
  vimChangeBigWordEnd: (count: number) => void;
  /**
   * Delete N lines from cursor position (vim 'dd' command)
   */
  // 現在の行から N 行を削除する（Vim の dd）。
  vimDeleteLine: (count: number) => void;
  /**
   * Change N lines from cursor position (vim 'cc' command)
   */
  // 現在の行から N 行を変更する（Vim の cc）。
  vimChangeLine: (count: number) => void;
  /**
   * Delete from cursor to end of line (vim 'D' command)
   * With count > 1, deletes to end of current line plus (count-1) additional lines
   */
  // カーソルから行末までを削除する（Vim の D）。
  // 回数が 1 より大きい場合は、さらに後続の count − 1 行を削除する。
  vimDeleteToEndOfLine: (count?: number) => void;
  /**
   * Delete from start of line to cursor (vim 'd0' command)
   */
  // 行頭からカーソルまでを削除する（Vim の d0）。
  vimDeleteToStartOfLine: () => void;
  /**
   * Change from cursor to end of line (vim 'C' command)
   * With count > 1, changes to end of current line plus (count-1) additional lines
   */
  // カーソルから行末までを変更する（Vim の C）。
  // 回数が 1 より大きい場合は、さらに後続の count − 1 行を変更する。
  vimChangeToEndOfLine: (count?: number) => void;
  /**
   * Delete from cursor to first non-whitespace character (vim 'd^' command)
   */
  // カーソルから行頭側の最初の空白以外の文字までを削除する（Vim の d^）。
  vimDeleteToFirstNonWhitespace: () => void;
  /**
   * Change from cursor to start of line (vim 'c0' command)
   */
  // カーソルから行頭までを変更する（Vim の c0）。
  vimChangeToStartOfLine: () => void;
  /**
   * Change from cursor to first non-whitespace character (vim 'c^' command)
   */
  // カーソルから行頭側の最初の空白以外の文字までを変更する（Vim の c^）。
  vimChangeToFirstNonWhitespace: () => void;
  /**
   * Delete from current line to first line (vim 'dgg' command)
   */
  // 現在の行から先頭行までを削除する（Vim の dgg）。
  vimDeleteToFirstLine: (count: number) => void;
  /**
   * Delete from current line to last line (vim 'dG' command)
   */
  // 現在の行から最終行までを削除する（Vim の dG）。
  vimDeleteToLastLine: (count: number) => void;
  /**
   * Change movement operations (vim 'ch', 'cj', 'ck', 'cl' commands)
   */
  // カーソルの移動方向に応じた範囲を変更する（Vim の ch、cj、ck、cl）。
  vimChangeMovement: (movement: 'h' | 'j' | 'k' | 'l', count: number) => void;
  /**
   * Move cursor left N times (vim 'h' command)
   */
  // カーソルを左へ N 回移動する（Vim の h）。
  vimMoveLeft: (count: number) => void;
  /**
   * Move cursor right N times (vim 'l' command)
   */
  // カーソルを右へ N 回移動する（Vim の l）。
  vimMoveRight: (count: number) => void;
  /**
   * Move cursor up N times (vim 'k' command)
   */
  // カーソルを上へ N 回移動する（Vim の k）。
  vimMoveUp: (count: number) => void;
  /**
   * Move cursor down N times (vim 'j' command)
   */
  // カーソルを下へ N 回移動する（Vim の j）。
  vimMoveDown: (count: number) => void;
  /**
   * Move cursor forward N words (vim 'w' command)
   */
  // カーソルを N 単語分先へ移動する（Vim の w）。
  vimMoveWordForward: (count: number) => void;
  /**
   * Move cursor backward N words (vim 'b' command)
   */
  // カーソルを N 単語分手前へ移動する（Vim の b）。
  vimMoveWordBackward: (count: number) => void;
  /**
   * Move cursor to end of Nth word (vim 'e' command)
   */
  // カーソルを N 番目の単語の末尾へ移動する（Vim の e）。
  vimMoveWordEnd: (count: number) => void;
  /**
   * Move cursor forward N big words (vim 'W' command)
   */
  // カーソルを、空白区切りで N 語分先へ移動する（Vim の W）。
  vimMoveBigWordForward: (count: number) => void;
  /**
   * Move cursor backward N big words (vim 'B' command)
   */
  // カーソルを、空白区切りで N 語分手前へ移動する（Vim の B）。
  vimMoveBigWordBackward: (count: number) => void;
  /**
   * Move cursor to end of Nth big word (vim 'E' command)
   */
  // カーソルを、空白区切りで N 番目の語の末尾へ移動する（Vim の E）。
  vimMoveBigWordEnd: (count: number) => void;
  /**
   * Delete N characters at cursor (vim 'x' command)
   */
  // カーソル位置から N 文字を削除する（Vim の x）。
  vimDeleteChar: (count: number) => void;
  /** Delete N characters before cursor (vim 'X') */
  // カーソルの手前の N 文字を削除する（Vim の X）。
  vimDeleteCharBefore: (count: number) => void;
  /** Toggle case of N characters at cursor (vim '~') */
  // カーソル位置から N 文字の大文字と小文字を入れ替える（Vim の ~）。
  vimToggleCase: (count: number) => void;
  /** Replace N characters at cursor with char, stay in NORMAL mode (vim 'r') */
  // カーソル位置から N 文字を指定文字で置き換え、ノーマルモードを保つ（Vim の r）。
  vimReplaceChar: (char: string, count: number) => void;
  /** Move to Nth occurrence of char forward on line; till=true stops before it (vim 'f'/'t') */
  // 同じ行を先へ検索し、指定文字が N 回目に現れる位置へ移動する。
  // till が true ならその直前で止まる（Vim の f と t）。
  vimFindCharForward: (char: string, count: number, till: boolean) => void;
  /** Move to Nth occurrence of char backward on line; till=true stops after it (vim 'F'/'T') */
  // 同じ行を手前へ検索し、指定文字が N 回目に現れる位置へ移動する。
  // till が true ならその直後で止まる（Vim の F と T）。
  vimFindCharBackward: (char: string, count: number, till: boolean) => void;
  /** Delete from cursor to Nth occurrence of char forward; till=true excludes the char (vim 'df'/'dt') */
  // カーソルから先へ検索し、指定文字が N 回目に現れる位置までを削除する。
  // till が true ならその文字を残す（Vim の df と dt）。
  vimDeleteToCharForward: (char: string, count: number, till: boolean) => void;
  /** Delete from Nth occurrence of char backward to cursor; till=true excludes the char (vim 'dF'/'dT') */
  // カーソルから手前へ検索し、指定文字が N 回目に現れる位置からカーソルまでを削除する。
  // till が true ならその文字を残す（Vim の dF と dT）。
  vimDeleteToCharBackward: (char: string, count: number, till: boolean) => void;
  /**
   * Enter insert mode at cursor (vim 'i' command)
   */
  // カーソル位置で挿入モードに入る（Vim の i）。
  vimInsertAtCursor: () => void;
  /**
   * Enter insert mode after cursor (vim 'a' command)
   */
  // カーソルの直後で挿入モードに入る（Vim の a）。
  vimAppendAtCursor: () => void;
  /**
   * Open new line below and enter insert mode (vim 'o' command)
   */
  // 下に新しい行を開いて挿入モードに入る（Vim の o）。
  vimOpenLineBelow: () => void;
  /**
   * Open new line above and enter insert mode (vim 'O' command)
   */
  // 上に新しい行を開いて挿入モードに入る（Vim の O）。
  vimOpenLineAbove: () => void;
  /**
   * Move to end of line and enter insert mode (vim 'A' command)
   */
  // 行末に移動して挿入モードに入る（Vim の A）。
  vimAppendAtLineEnd: () => void;
  /**
   * Move to first non-whitespace and enter insert mode (vim 'I' command)
   */
  // 行頭側の最初の空白以外の文字に移動して挿入モードに入る（Vim の I）。
  vimInsertAtLineStart: () => void;
  /**
   * Move cursor to beginning of line (vim '0' command)
   */
  // カーソルを行頭へ移動する（Vim の 0）。
  vimMoveToLineStart: () => void;
  /**
   * Move cursor to end of line (vim '$' command)
   */
  // カーソルを行末へ移動する（Vim の $）。
  vimMoveToLineEnd: () => void;
  /**
   * Move cursor to first non-whitespace character (vim '^' command)
   */
  // カーソルを行頭側の最初の空白以外の文字へ移動する（Vim の ^）。
  vimMoveToFirstNonWhitespace: () => void;
  /**
   * Move cursor to first line (vim 'gg' command)
   */
  // カーソルを先頭行へ移動する（Vim の gg）。
  vimMoveToFirstLine: () => void;
  /**
   * Move cursor to last line (vim 'G' command)
   */
  // カーソルを最終行へ移動する（Vim の G）。
  vimMoveToLastLine: () => void;
  /**
   * Move cursor to specific line number (vim '[N]G' command)
   */
  // カーソルを指定した行番号へ移動する（Vim の [N]G）。
  vimMoveToLine: (lineNumber: number) => void;
  /**
   * Handle escape from insert mode (moves cursor left if not at line start)
   */
  // Esc で挿入モードを抜ける。
  // 行頭以外ではカーソルを左へ移動する。
  vimEscapeInsertMode: () => void;
  /** Yank N lines into the unnamed register (vim 'yy' / 'Nyy') */
  // 現在の行から N 行を無名レジスターへコピーする（Vim の yy または Nyy）。
  vimYankLine: (count: number) => void;
  /** Yank forward N words into the unnamed register (vim 'yw') */
  // カーソルから先へ N 単語分を無名レジスターへコピーする（Vim の yw）。
  vimYankWordForward: (count: number) => void;
  /** Yank forward N big words into the unnamed register (vim 'yW') */
  // カーソルから先へ、空白区切りで N 語分を無名レジスターへコピーする（Vim の yW）。
  vimYankBigWordForward: (count: number) => void;
  /** Yank to end of N words into the unnamed register (vim 'ye') */
  // カーソルから N 番目の単語の末尾までを無名レジスターへコピーする（Vim の ye）。
  vimYankWordEnd: (count: number) => void;
  /** Yank to end of N big words into the unnamed register (vim 'yE') */
  // カーソルから、空白区切りで N 番目の語の末尾までを無名レジスターへコピーする（Vim の yE）。
  vimYankBigWordEnd: (count: number) => void;
  /** Yank from cursor to end of line into the unnamed register (vim 'y$') */
  // カーソルから行末までを無名レジスターへコピーする（Vim の y$）。
  vimYankToEndOfLine: (count: number) => void;
  /** Paste the unnamed register after cursor (vim 'p') */
  // 無名レジスターの内容をカーソルの直後に貼り付ける（Vim の p）。
  vimPasteAfter: (count: number) => void;
  /** Paste the unnamed register before cursor (vim 'P') */
  // 無名レジスターの内容をカーソルの直前に貼り付ける（Vim の P）。
  vimPasteBefore: (count: number) => void;
}
