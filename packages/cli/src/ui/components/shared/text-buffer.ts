/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import {
  createDebugLogger,
  unescapePath,
  escapePath,
  type EditorType,
} from '@qwen-code/qwen-code-core';
import {
  toCodePoints,
  cpLen,
  cpSlice,
  stripUnsafeCharacters,
  getCachedStringWidth,
} from '../../utils/textUtils.js';
import { editTextInExternalEditor } from '../../utils/external-editor.js';
import {
  releaseProgramStatus,
  restoreProgramStatus,
} from '../../../utils/program-status.js';
import type { VimAction } from './vim-buffer-actions.js';
import { handleVimAction } from './vim-buffer-actions.js';

// 【補足】このファイルの役割: CLI の入力欄（プロンプト）の「複数行テキスト編集エンジン」。
// - 論理行（lines 配列）とカーソル位置を持つ状態 TextBufferState と、それを更新する純粋な reducer
//   textBufferReducer()（Redux 風: action を受けて新しい状態を返す）を定義する。
// - 端末幅に合わせた折り返し（visual layout）、単語単位の移動/削除（Intl.Segmenter による CJK 対応）、
//   undo/redo、選択範囲、ペースト履歴、外部エディタ連携（Ctrl+X 等）を扱う。
// - React フック useTextBuffer() が上記をまとめて TextBuffer インターフェースとして公開する。
//   主な利用元: packages/cli/src/ui/components/InputPrompt.tsx、BaseTextInput.tsx、
//   hooks/vim.ts（Vim モード）、opentui/line-edit.ts など。
// - Vim 系のアクションは vim-buffer-actions.ts の handleVimAction() に委譲する。
// - 列番号（col）は UTF-16 のコードユニットではなく「コードポイント」単位で数える（絵文字や
//   サロゲートペアを 1 文字として扱うため。cpLen / toCodePoints / cpSlice を使う）。

const debugLogger = createDebugLogger('TEXT_BUFFER');

// 【補足】カーソル移動の方向。ユニオン型（文字列リテラルの列挙）で、Java の enum に相当する。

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
//
// 日本語
// 行内で単語単位のカーソル移動を扱う補助関数
export const isWordCharStrict = (char: string): boolean =>
  /[\w\p{L}\p{N}]/u.test(char); // Matches a single character that is any Unicode letter, any Unicode number, or an underscore（Unicode の文字（Letter）、Unicode の数字（Number）、アンダースコアのいずれか 1 文字に一致する）

export const isWhitespace = (char: string): boolean => /\s/.test(char);

// Check if a character is a combining mark (only diacritics for now)
//
// 日本語
// 結合文字かを調べる。現在の対象は発音区別符号のみ。
export const isCombiningMark = (char: string): boolean => /\p{M}/u.test(char);

// Check if a character should be considered part of a word (including combining marks)
//
// 日本語
// 結合文字を含め、単語の一部として扱う文字かを調べる。
export const isWordCharWithCombining = (char: string): boolean =>
  isWordCharStrict(char) || isCombiningMark(char);

// Get the script of a character (simplified for common scripts)
//
// 日本語
// 一般的な文字体系について、文字がどの体系に属するかを簡易判定する。
export const getCharScript = (char: string): string => {
  if (/[\p{Script=Latin}]/u.test(char)) return 'latin'; // All Latin script chars including diacritics（発音区別符号を伴うものも含め、ラテン文字を対象にする。）
  if (/[\p{Script=Han}]/u.test(char)) return 'han'; // Chinese（漢字。中国語に限らず日本語の漢字も含む）
  if (/[\p{Script=Arabic}]/u.test(char)) return 'arabic';
  if (/[\p{Script=Hiragana}]/u.test(char)) return 'hiragana';
  if (/[\p{Script=Katakana}]/u.test(char)) return 'katakana';
  if (/[\p{Script=Cyrillic}]/u.test(char)) return 'cyrillic';
  return 'other';
};

// Check if two characters are from different scripts (indicating word boundary)
//
// 日本語
// 2つの文字が異なる文字体系に属するかを調べ、切り替わる位置を語の境界とする。
export const isDifferentScript = (char1: string, char2: string): boolean => {
  if (!isWordCharStrict(char1) || !isWordCharStrict(char2)) return false;
  return getCharScript(char1) !== getCharScript(char2);
};

/** Shared regex for CJK (Chinese/Japanese/Korean) characters （CJK（中国語・日本語・韓国語）の文字を判定する共通正規表現。漢字・ひらがな・カタカナ・ハングルの範囲） */
const CJK_CHAR_REGEX =
  /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff\u3040-\u309f\u30a0-\u30ff\uac00-\ud7af]/;

/** Check if a character is a CJK character （文字が CJK 文字かを判定する） */
const isCjkChar = (char: string): boolean => CJK_CHAR_REGEX.test(char);

// ─────────────────────────────────────────────────────────────────────────────
// Word segmentation (Intl.Segmenter)
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// 単語分割（Intl.Segmenter）
// 【補足】英語のように空白で区切られない日本語・中国語でも単語単位で Ctrl+←/→ や
// Ctrl+W（単語削除）が効くよう、JavaScript 標準の Intl.Segmenter で単語境界を求める。

/** Max entries in the word boundaries cache before eviction （単語境界キャッシュの最大件数。超えると古いものから追い出す） */
const WORD_BOUNDARIES_CACHE_MAX = 500;

/** Skip segmentation for lines longer than this (in code points) to prevent UI lag on huge pastes （これより長い行（コードポイント数）では分割を省略し、巨大な貼り付け時の UI の遅延を防ぐ） */
const SEGMENTER_LENGTH_LIMIT = 1500;

/** Cache: line content → array of { start: codePointIndex, end: codePointIndex } （キャッシュ: 行の文字列 → 単語範囲 { start, end }（コードポイント位置）の配列） */
// 【補足】モジュールスコープの変数なので、プロセス内の全 TextBuffer で共有される。
// Map は挿入順を保持するため、先頭キー = 最も古いエントリとして FIFO で追い出せる。
let wordBoundariesCache: Map<
  string,
  Array<{ start: number; end: number }>
> | null = null;

/** Lazily initialized Intl.Segmenter instance （必要になった時点で初期化する Intl.Segmenter インスタンス） */
// 【補足】型 Intl.Segmenter | null | false の意味: null = 未初期化、false = 初期化に失敗済み、
// それ以外 = 利用可能。
let segmenter: Intl.Segmenter | null | false = null;

/**
 * Lazily initialize Intl.Segmenter for word segmentation.
 * Uses `false` as a sentinel to distinguish "not yet tried" from "failed".
 *
 * 日本語
 * 単語分割用の Intl.Segmenter を遅延初期化（lazy initialization）する。
 * 「まだ試していない」と「失敗した」を区別するため、番兵値（sentinel）として `false` を使う。
 * 【補足】ロケールに 'zh' を指定しているのは、中国語辞書ベースの分割が日本語の漢字にも
 * ある程度効き、英語の分割結果も変わらないため【推測】。ICU データを持たない Node ビルドでは失敗しうる。
 */
function ensureSegmenterLoaded(): void {
  if (segmenter !== null) return; // already loaded or previously marked as failed（読み込み済み、または以前に失敗と記録済み）
  try {
    segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
    debugLogger.info('Intl.Segmenter: initialized successfully');
  } catch (err) {
    debugLogger.warn('Intl.Segmenter: failed to initialize', err);
    segmenter = false; // sentinel: don't retry on every call（番兵値: 呼び出しのたびに再試行しない）
  }
}

/**
 * Fallback: build word boundaries character-by-character.
 * Each CJK character becomes its own word boundary; non-CJK characters are
 * not emitted here — callers should use outer fallback loops (e.g.,
 * `findPrevWordStartInLine`, `findNextWordStartInLine`) for pure ASCII text.
 * Returns an empty array for lines with no CJK characters.
 *
 * 日本語
 * フォールバック: 1 文字ずつ単語境界を作る。
 * CJK 文字は 1 文字ずつ独立した単語として扱う。CJK 以外の文字はここでは出力しないので、
 * 純粋な ASCII テキストについては呼び出し側が外側のフォールバック処理
 * （`findPrevWordStartInLine`、`findNextWordStartInLine` など）を使うこと。
 * CJK 文字を含まない行では空配列を返す。
 */
function charByCharFallback(
  line: string,
): Array<{ start: number; end: number }> {
  const codePoints = toCodePoints(line);
  const fallback: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < codePoints.length; i++) {
    if (isCjkChar(codePoints[i]!)) {
      fallback.push({ start: i, end: i + 1 });
    }
  }
  return fallback;
}

/**
 * Evict oldest entry if cache exceeds the soft cap.
 * Uses single-entry eviction to preserve hot data.
 *
 * 日本語
 * キャッシュがソフト上限を超えそうなら、最も古いエントリを追い出す（eviction）。
 * よく使われるデータ（hot data）を残すため、一度に 1 件だけ追い出す。
 * 【補足】厳密な LRU ではなく挿入順の FIFO。キャッシュヒット時に順序を更新しないため。
 */
function evictCacheIfNeeded(): void {
  if (
    wordBoundariesCache &&
    wordBoundariesCache.size >= WORD_BOUNDARIES_CACHE_MAX
  ) {
    const firstKey = wordBoundariesCache.keys().next().value;
    if (firstKey !== undefined) {
      wordBoundariesCache.delete(firstKey);
    }
  }
}

/**
 * Reset word segmentation state for testing.
 * Clears the cache and forces re-initialization of Intl.Segmenter.
 *
 * 日本語
 * テスト用に単語分割の状態をリセットする。
 * キャッシュを消去し、Intl.Segmenter を強制的に再初期化させる。
 * @internal — only used in tests to ensure test isolation.（テスト同士が影響し合わないよう、テストからのみ使う）
 */
export function __resetWordSegmenter(): void {
  wordBoundariesCache = null;
  segmenter = null;
}

/**
 * Get word boundaries (in code-point indices) for a given line.
 * Uses Intl.Segmenter for all text, not just CJK.
 * Returns an array of { start, end } where end is exclusive.
 *
 * 日本語
 * 指定した行の単語境界（コードポイント位置）を取得する。
 * CJK に限らず、すべてのテキストに Intl.Segmenter を使う。
 * { start, end } の配列を返す。end は範囲に含まない（exclusive）。
 * 【補足】処理の流れ:
 *   1. 行が長すぎる（SEGMENTER_LENGTH_LIMIT 超）なら CJK だけの簡易分割で済ませる。
 *   2. キャッシュにあればそれを返す。
 *   3. Segmenter で分割し、UTF-16 位置 → コードポイント位置へ二分探索で変換して配列を作る。
 *      空白だけの区切りは捨て、"Intl.Segmenter" のような '.' を含む語は '.' で分割し、
 *      単独の句読点も 1 つの境界として残す。
 *   4. 例外時は簡易分割にフォールバックする。
 * 主な呼び出し元: findNextWordStartInLine / findPrevWordStartInLine / findWordEndInLine、
 * getWordMovePosition（このファイル内）。
 * @param codePoints - Optional pre-computed code points array to avoid redundant toCodePoints calls.（事前に計算済みのコードポイント配列。toCodePoints の重複呼び出しを避けるため任意で渡す）
 */
export function getWordBoundaries(
  line: string,
  codePoints?: string[],
): Array<{ start: number; end: number }> {
  const cps = codePoints ?? toCodePoints(line);
  // Optimization: Fallback to char-by-char for huge lines to prevent UI freeze
  // 最適化: 巨大な行では UI が固まらないよう、1 文字ずつの簡易分割にフォールバックする。
  if (cps.length > SEGMENTER_LENGTH_LIMIT) {
    if (!wordBoundariesCache) wordBoundariesCache = new Map();
    if (wordBoundariesCache.has(line)) return wordBoundariesCache.get(line)!;
    const fallback = charByCharFallback(line);
    evictCacheIfNeeded();
    wordBoundariesCache.set(line, fallback);
    return fallback;
  }

  // Check cache
  // キャッシュを確認する。
  if (!wordBoundariesCache) wordBoundariesCache = new Map();
  const cached = wordBoundariesCache.get(line);
  if (cached) {
    return cached;
  }

  // Ensure segmenter is loaded
  // Segmenter が読み込まれていることを保証する。
  ensureSegmenterLoaded();

  if (!segmenter) {
    // segmenter unavailable; fall back to char-by-char boundaries
    // Segmenter が使えないので、1 文字ずつの境界にフォールバックする。
    const fallback = charByCharFallback(line);
    evictCacheIfNeeded();
    wordBoundariesCache.set(line, fallback);
    return fallback;
  }

  try {
    const segments = segmenter.segment(line);

    // Build code-point index mapping
    // コードポイント位置 → 文字列（UTF-16）位置の対応表を作る。
    // 【補足】Segmenter が返す index は UTF-16 単位なので、絵文字などを含む行で列位置を
    // 正しく求めるにはこの変換が必要。cpToStrIdx[i] = i 番目のコードポイントの UTF-16 開始位置。
    const cpToStrIdx: number[] = [];
    let strIdx = 0;
    for (let i = 0; i < cps.length; i++) {
      cpToStrIdx[i] = strIdx;
      strIdx += cps[i]!.length;
    }

    // Map segments to code-point boundaries
    // 各セグメントをコードポイント単位の境界に変換する。
    const boundaries: Array<{ start: number; end: number }> = [];

    for (const { index, segment, isWordLike } of segments) {
      // Skip whitespace-only segments
      // 空白だけのセグメントは飛ばす。
      const trimmedSegment = segment.trim();
      if (!isWordLike && trimmedSegment.length === 0) {
        continue; // Skip whitespace（空白を飛ばす）
      }

      // For word-like segments that contain '.', split into sub-segments
      // e.g., "Intl.Segmenter" → ["Intl", ".", "Segmenter"]
      //
      // 日本語
      // '.' を含む単語的なセグメントは、さらに細かいセグメントに分割する。
      // 例: "Intl.Segmenter" → ["Intl", ".", "Segmenter"]
      if (isWordLike && segment.includes('.')) {
        let currentOffset = index;
        const parts = segment.split(/(\.)/); // Keep the '.' as separate parts（キャプチャグループにより '.' も独立した要素として残す）
        for (const part of parts) {
          if (part.length === 0) continue;

          const partStartCpIdx = binarySearchCpIndex(cpToStrIdx, currentOffset);
          const partEndStrPos = currentOffset + part.length;
          const partEndCpIdxRaw = binarySearchCpIndex(
            cpToStrIdx,
            partEndStrPos,
          );
          const partEndCpIdx =
            partEndCpIdxRaw === -1 ? cps.length : partEndCpIdxRaw;

          if (partStartCpIdx >= 0 && partStartCpIdx < partEndCpIdx) {
            boundaries.push({ start: partStartCpIdx, end: partEndCpIdx });
          }

          currentOffset += part.length;
        }
        continue;
      }

      // For standalone punctuation, include it as a boundary marker
      // 単独の句読点（全角を含む）は、境界の目印として 1 つの範囲に含める。
      if (!isWordLike && /^[.,;!?，。；！？、]+$/.test(trimmedSegment)) {
        const startCpIdx = binarySearchCpIndex(cpToStrIdx, index);
        const endStrPos = index + segment.length;
        const endCpIdxRaw = binarySearchCpIndex(cpToStrIdx, endStrPos);
        const endCpIdx = endCpIdxRaw === -1 ? cps.length : endCpIdxRaw;
        if (startCpIdx >= 0 && startCpIdx < endCpIdx) {
          boundaries.push({ start: startCpIdx, end: endCpIdx });
        }
        continue;
      }

      // Regular word-like segment
      // 通常の単語的なセグメント。
      // 【補足】binarySearchCpIndex が -1（末尾より後ろ）を返したら行末 cps.length として扱う。
      const startCpIdx = binarySearchCpIndex(cpToStrIdx, index);
      const endStrPos = index + segment.length;
      const endCpIdxRaw = binarySearchCpIndex(cpToStrIdx, endStrPos);
      const endCpIdx = endCpIdxRaw === -1 ? cps.length : endCpIdxRaw;

      if (startCpIdx >= 0 && startCpIdx < endCpIdx) {
        boundaries.push({ start: startCpIdx, end: endCpIdx });
      }
    }

    evictCacheIfNeeded();
    wordBoundariesCache.set(line, boundaries);
    return boundaries;
  } catch (err) {
    debugLogger.warn('getWordBoundaries: error, using char fallback', err);
    const fallback = charByCharFallback(line);
    evictCacheIfNeeded();
    wordBoundariesCache.set(line, fallback);
    return fallback;
  }
}

/**
 * Binary search for the first code-point index with string offset >= target.
 * cpToStrIdx is monotonically increasing.
 *
 * 日本語
 * 文字列位置が target 以上となる最初のコードポイント位置を二分探索（binary search）で求める。
 * cpToStrIdx は単調増加である。
 * 【補足】該当がなければ -1 を返す。`>>> 1` は符号なし右シフトで、整数の 2 での割り算（切り捨て）。
 */
function binarySearchCpIndex(cpToStrIdx: number[], target: number): number {
  let lo = 0;
  let hi = cpToStrIdx.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (cpToStrIdx[mid]! >= target) hi = mid - 1;
    else lo = mid + 1;
  }
  return lo < cpToStrIdx.length ? lo : -1;
}

/**
 * Given word boundaries and a cursor position, find the previous word start.
 * Returns null if no boundary applies.
 *
 * Semantics match browser/editor behavior:
 * - Cursor inside a word → jump to that word's start
 * - Cursor exactly at a word's start → jump to previous word's start
 *
 * 日本語
 * 単語境界の一覧とカーソル位置から、前の単語の開始位置を求める。
 * 該当する境界がなければ null を返す。
 *
 * 動作はブラウザ/エディタの挙動に合わせている:
 * - カーソルが単語の内部（または直後）にある → その単語の先頭へ移動
 * - カーソルがちょうど単語の先頭にある → 1 つ前の単語の先頭へ移動
 */
export function findPrevWordStart(
  boundaries: Array<{ start: number; end: number }>,
  col: number,
): number | null {
  for (let i = boundaries.length - 1; i >= 0; i--) {
    const b = boundaries[i]!;
    if (col > b.start && col <= b.end) {
      // Cursor is inside this word → jump to its start
      // カーソルはこの単語の中にある → この単語の先頭へ移動する。
      return b.start;
    }
    if (col === b.start && i > 0) {
      // Cursor is exactly at this word's start → jump to previous word's start
      // カーソルはちょうどこの単語の先頭にある → 1 つ前の単語の先頭へ移動する。
      return boundaries[i - 1]!.start;
    }
  }
  return null;
}

/**
 * Given word boundaries and a cursor position, find the next word end.
 * Returns null if no boundary applies.
 *
 * 日本語
 * 単語境界の一覧とカーソル位置から、次の単語の終了位置（exclusive）を求める。
 * 該当する境界がなければ null を返す。
 * 【補足】カーソルが単語内にあるときだけ値を返す。単語と単語の間（空白上）なら null になり、
 * 呼び出し側が別のフォールバックで処理する。
 */
function findNextWordEnd(
  boundaries: Array<{ start: number; end: number }>,
  col: number,
): number | null {
  for (const b of boundaries) {
    if (col >= b.start && col < b.end) {
      return b.end;
    }
    if (col < b.start) {
      // Cursor is before this word — no applicable boundary
      // カーソルはこの単語より前にある — 該当する境界はない。
      return null;
    }
  }
  return null;
}

/**
 * Fallback: find word end by scanning forward from startPos.
 * Respects script boundaries and treats each CJK character as its own word.
 *
 * 日本語
 * フォールバック: startPos から前方へ走査して単語の終端を求める。
 * 文字体系（script）の境界を尊重し、CJK 文字は 1 文字ずつ独立した単語として扱う。
 */
function findWordEndFallback(arr: string[], startPos: number): number {
  let end = startPos;
  while (end < arr.length) {
    const currChar = arr[end];
    const nextChar = end + 1 < arr.length ? arr[end + 1] : undefined;
    if (
      !isWordCharStrict(currChar ?? '') ||
      (nextChar !== undefined &&
        isWordCharStrict(currChar ?? '') &&
        isWordCharStrict(nextChar) &&
        isDifferentScript(currChar ?? '', nextChar))
    ) {
      break;
    }
    // If current and next are both CJK (same script), stop here
    // so each CJK character becomes its own word
    //
    // 日本語
    // 現在の文字と次の文字がどちらも CJK（同じ文字体系）なら、ここで止める。
    // これにより CJK 文字が 1 文字ずつ独立した単語になる。
    if (
      nextChar !== undefined &&
      isCjkChar(currChar ?? '') &&
      isCjkChar(nextChar)
    ) {
      end++;
      break;
    }
    end++;
  }
  return end;
}

// Find next word start within a line, starting from col
//
// 日本語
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
  //
  // 日本語
  // 文字の種類に応じて現在の単語または記号の列を読み飛ばす。
  if (isWordCharStrict(currentChar)) {
    while (i < chars.length && isWordCharWithCombining(chars[i])) {
      // Check for script boundary - if next character is from different script, stop here
      //
      // 日本語
      // 次の文字が異なる文字体系なら、単語の境界としてここで止まる。
      if (
        i + 1 < chars.length &&
        isWordCharStrict(chars[i + 1]) &&
        isDifferentScript(chars[i], chars[i + 1])
      ) {
        i++; // Include current character（現在の文字までを含める）
        break; // Stop at script boundary（文字体系の境界で止まる）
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
//
// 日本語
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
  // 後ろ向きに進みながら空白を読み飛ばす。
  while (i >= 0 && isWhitespace(chars[i])) {
    i--;
  }

  if (i < 0) return null;

  if (isWordCharStrict(chars[i])) {
    // We're in a word, move to its beginning
    //
    // 日本語
    // 単語の途中なので、その先頭に移動する。
    while (i >= 0 && isWordCharStrict(chars[i])) {
      // Check for script boundary - if previous character is from different script, stop here
      //
      // 日本語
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
    //
    // 日本語
    // 句読点や記号の列の途中なので、その先頭へ移る。
    while (i >= 0 && !isWordCharStrict(chars[i]) && !isWhitespace(chars[i])) {
      i--;
    }
    return i + 1;
  }
};

// Find word end within a line
//
// 日本語
// 行内の単語の末尾を探す。
export const findWordEndInLine = (line: string, col: number): number | null => {
  const chars = toCodePoints(line);
  let i = col;

  // If we're already at the end of a word (including punctuation sequences), advance to next word
  // This includes both regular word endings and script boundaries
  //
  // 日本語
  // すでに単語（記号の列を含む）の末尾にいるなら、次の単語へ進む。
  // 通常の単語の終わりと、文字体系が切り替わる境界の両方を対象にする。
  // 【補足】戻り値は単語の「最後の文字」の位置（Vim の e コマンドと同じ inclusive な位置）。
  // findNextWordEnd が返す exclusive な end とは意味が異なる点に注意。
  const atEndOfWordChar =
    i < chars.length &&
    isWordCharWithCombining(chars[i]) &&
    (i + 1 >= chars.length ||
      !isWordCharWithCombining(chars[i + 1]) ||
      (isWordCharStrict(chars[i]) &&
        i + 1 < chars.length &&
        isWordCharStrict(chars[i + 1]) &&
        isDifferentScript(chars[i], chars[i + 1])));

  const atEndOfPunctuation =
    i < chars.length &&
    !isWordCharWithCombining(chars[i]) &&
    !isWhitespace(chars[i]) &&
    (i + 1 >= chars.length ||
      isWhitespace(chars[i + 1]) ||
      isWordCharWithCombining(chars[i + 1]));

  if (atEndOfWordChar || atEndOfPunctuation) {
    // We're at the end of a word or punctuation sequence, move forward to find next word
    //
    // 日本語
    // 単語または記号の列の末尾なので、先に進んで次の単語を探す。
    i++;
    // Skip whitespace to find next word or punctuation
    //
    // 日本語
    // 空白を飛ばして次の単語や記号を探す。
    while (i < chars.length && isWhitespace(chars[i])) {
      i++;
    }
  }

  // If we're not on a word character, find the next word or punctuation sequence
  //
  // 日本語
  // 単語を構成する文字の上にいなければ、次の単語または記号の列を探す。
  if (i < chars.length && !isWordCharWithCombining(chars[i])) {
    // Skip whitespace to find next word or punctuation
    //
    // 日本語
    // 空白を飛ばして次の単語や記号を探す。
    while (i < chars.length && isWhitespace(chars[i])) {
      i++;
    }
  }

  // Move to end of current word (including combining marks, but stop at script boundaries)
  //
  // 日本語
  // 現在の単語の末尾に移動する。結合文字は含めるが、文字体系が変わったらそこで止まる。
  let foundWord = false;
  let lastBaseCharPos = -1;

  if (i < chars.length && isWordCharWithCombining(chars[i])) {
    // Handle word characters
    // 単語を構成する文字を処理する。
    while (i < chars.length && isWordCharWithCombining(chars[i])) {
      foundWord = true;

      // Track the position of the last base character (not combining mark)
      //
      // 日本語
      // 結合文字を除いた最後の基底文字の位置を記録する。
      if (isWordCharStrict(chars[i])) {
        lastBaseCharPos = i;
      }

      // Check if next character is from a different script (word boundary)
      //
      // 日本語
      // 次の文字の文字体系が変わる位置を単語の境界として調べる。
      if (
        i + 1 < chars.length &&
        isWordCharStrict(chars[i + 1]) &&
        isDifferentScript(chars[i], chars[i + 1])
      ) {
        i++; // Include current character（現在の文字までを含める）
        if (isWordCharStrict(chars[i - 1])) {
          lastBaseCharPos = i - 1;
        }
        break; // Stop at script boundary（文字体系の境界で止まる）
      }

      i++;
    }
  } else if (i < chars.length && !isWhitespace(chars[i])) {
    // Handle punctuation sequences (like ████)
    // 記号の列（████ のようなもの）を処理する。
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
  //
  // 日本語
  // 実際に単語が見つかった場合にだけ位置を返す。
  // 返すのは結合文字ではなく、最後の基底文字の位置。
  if (foundWord && lastBaseCharPos >= col) {
    return lastBaseCharPos;
  }

  return null;
};

// Find next word across lines
//
// 日本語
// 行をまたいで次の単語を探す。
export const findNextWordAcrossLines = (
  lines: string[],
  cursorRow: number,
  cursorCol: number,
  searchForWordStart: boolean,
): { row: number; col: number } | null => {
  // 【補足】searchForWordStart = true なら次の単語の「先頭」（Vim の w）、false なら単語の
  // 「末尾の文字」（Vim の e）を探す。主に vim-buffer-actions.ts の applyVimAction() から呼ばれる。
  // First try current line
  // まず現在の行で探す。
  const currentLine = lines[cursorRow] || '';
  const colInCurrentLine = searchForWordStart
    ? findNextWordStartInLine(currentLine, cursorCol)
    : findWordEndInLine(currentLine, cursorCol);

  if (colInCurrentLine !== null) {
    return { row: cursorRow, col: colInCurrentLine };
  }

  // Search subsequent lines
  // 以降の行を探す。
  for (let row = cursorRow + 1; row < lines.length; row++) {
    const line = lines[row] || '';
    const chars = toCodePoints(line);

    // For empty lines, if we haven't found any words yet, return the empty line
    // 空行に来た時点でまだ単語が見つかっていなければ、その空行を返す。
    // 【補足】ただし後続の行に単語があるなら空行は飛ばす（下の判定）。つまり空行に止まるのは
    // 「この先に単語が 1 つもない」場合だけ。
    if (chars.length === 0) {
      // Check if there are any words in remaining lines
      // 残りの行に単語があるかを確認する。
      let hasWordsInLaterLines = false;
      for (let laterRow = row + 1; laterRow < lines.length; laterRow++) {
        const laterLine = lines[laterRow] || '';
        const laterChars = toCodePoints(laterLine);
        let firstNonWhitespace = 0;
        while (
          firstNonWhitespace < laterChars.length &&
          isWhitespace(laterChars[firstNonWhitespace])
        ) {
          firstNonWhitespace++;
        }
        if (firstNonWhitespace < laterChars.length) {
          hasWordsInLaterLines = true;
          break;
        }
      }

      // If no words in later lines, return the empty line
      // 後続の行に単語がなければ、この空行を返す。
      if (!hasWordsInLaterLines) {
        return { row, col: 0 };
      }
      continue;
    }

    // Find first non-whitespace
    // 最初の空白でない文字を探す。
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
        //
        // 日本語
        // 単語の末尾への移動では、最初に見つかった単語の最後を探す。
        const endCol = findWordEndInLine(line, firstNonWhitespace);
        if (endCol !== null) {
          return { row, col: endCol };
        }
      }
    }
  }

  return null;
};

// Find previous word across lines
//
// 日本語
// 行をまたいで前の単語を探す。
export const findPrevWordAcrossLines = (
  lines: string[],
  cursorRow: number,
  cursorCol: number,
): { row: number; col: number } | null => {
  // First try current line
  // まず現在の行で探す。
  const currentLine = lines[cursorRow] || '';
  const colInCurrentLine = findPrevWordStartInLine(currentLine, cursorCol);

  if (colInCurrentLine !== null) {
    return { row: cursorRow, col: colInCurrentLine };
  }

  // Search previous lines
  // それより前の行を探す（空行は飛ばす）。
  for (let row = cursorRow - 1; row >= 0; row--) {
    const line = lines[row] || '';
    const chars = toCodePoints(line);

    if (chars.length === 0) continue;

    // Find last word start
    // 行末の空白を除いた位置から、最後の単語の開始位置を求める。
    let lastWordStart = chars.length;
    while (lastWordStart > 0 && isWhitespace(chars[lastWordStart - 1])) {
      lastWordStart--;
    }

    if (lastWordStart > 0) {
      // Find start of this word
      //
      // 日本語
      // この単語が始まる位置を探す。
      const wordStart = findPrevWordStartInLine(line, lastWordStart);
      if (wordStart !== null) {
        return { row, col: wordStart };
      }
    }
  }

  return null;
};

// Helper functions for vim line operations
//
// 日本語
// Vim の行単位の操作を扱う補助関数
// 【補足】offsetToRowCol: 全行を '\n' で連結したテキスト上の文字オフセットを（行, 列）へ変換する。
// 【補足】ここでの長さは String.length（UTF-16 単位）で数えており、コードポイント単位で列を扱う
// replaceRangeInternal とは単位が異なる。絵文字などサロゲートペアを含む行では列がずれ得る【推測】。
const offsetToRowCol = (
  offset: number,
  lines: string[],
): { row: number; col: number } => {
  let running = 0;
  for (let i = 0; i < lines.length; i++) {
    const lineLength = lines[i].length + 1; // include implicit newline（行間の暗黙の改行 1 文字分を含める）
    if (running + lineLength > offset) {
      return { row: i, col: offset - running };
    }
    running += lineLength;
  }
  // Offset is at or past end of text — clamp to end of last line
  // オフセットがテキスト末尾以降なら、最終行の末尾にクランプする。
  const last = Math.max(0, lines.length - 1);
  return { row: last, col: lines[last]?.length ?? 0 };
};

// 【補足】開始・終了オフセットの組を、replaceRangeInternal に渡せる（行, 列）の組に変換する。
// vim-buffer-actions.ts の cc / cj / ck / dj / dk で getLineRangeOffsets と組み合わせて使う。
export const getPositionFromOffsets = (
  startOffset: number,
  endOffset: number,
  lines: string[],
) => {
  const { row: startRow, col: startCol } = offsetToRowCol(startOffset, lines);
  const { row: endRow, col: endCol } = offsetToRowCol(endOffset, lines);
  return { startRow, startCol, endRow, endCol };
};

export const getLineRangeOffsets = (
  startRow: number,
  lineCount: number,
  lines: string[],
) => {
  // 【補足】startRow から lineCount 行分の範囲を、連結テキスト上のオフセット範囲で返す。
  // 範囲が最終行を含まない場合は末尾の改行も範囲に含むので、置換すると行ごと消える。
  // 最終行まで含む場合は最終行の末尾で止まるため、空行が 1 行残る。
  let startOffset = 0;

  // Calculate start offset
  // 開始オフセットを計算する。
  for (let i = 0; i < startRow; i++) {
    startOffset += lines[i].length + 1; // +1 for newline（改行の 1 文字分）
  }

  // Calculate end offset
  // 終了オフセットを計算する。
  let endOffset = startOffset;
  for (let i = 0; i < lineCount; i++) {
    const lineIndex = startRow + i;
    if (lineIndex < lines.length) {
      endOffset += lines[lineIndex].length;
      if (lineIndex < lines.length - 1) {
        endOffset += 1; // +1 for newline（改行の 1 文字分）
      }
    }
  }

  return { startOffset, endOffset };
};

// 【補足】replaceRangeInternal: (startRow, startCol)〜(endRow, endCol) の範囲（end は含まない）を
// text で置き換える、テキスト編集の最も基本的な操作。挿入（範囲が空）・削除（text が空）・置換を
// すべてこれで表す。
// - 列はコードポイント単位。範囲が不正（逆順・負数・行外・行長超え）なら state をそのまま返す。
// - text 内の \r\n / \r は \n に正規化され、改行ごとに行が分割される。
// - 置換後のカーソルは挿入テキストの直後に置かれ、preferredCol はリセットされる。
// - undo 履歴には触れない。呼び出し側が事前に pushUndo（または prepareEdit）を呼ぶ前提。
// 呼び出し元: textBufferReducer の各 case、vim-buffer-actions.ts の applyVimAction() など。
export const replaceRangeInternal = <T extends TextBufferGeometry>(
  state: T,
  startRow: number,
  startCol: number,
  endRow: number,
  endCol: number,
  text: string,
): T => {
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
    return state; // Invalid range（不正な範囲）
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
  //
  // 日本語
  // 新しいテキストの先頭部分をつないだ1行。
  const firstLine = prefix + replacementParts[0];

  if (replacementParts.length === 1) {
    // No newlines in replacement: combine prefix, replacement, and suffix on one line.
    //
    // 日本語
    // 置換する文字列に改行がなければ、手前の文字列、置換内容、後ろの文字列を1行につなぐ。
    newLines.splice(startRow, endRow - startRow + 1, firstLine + suffix);
  } else {
    // Newlines in replacement: create new lines.
    //
    // 日本語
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

// 【補足】入力欄の表示領域の大きさ（端末上の文字数単位）。width は折り返し計算に、
// height はスクロール位置の計算に使う。
export interface Viewport {
  height: number;
  width: number;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

/* ────────────────────────────────────────────────────────────────────────── */

// 【補足】useTextBuffer() に渡す引数。InputPrompt.tsx などの呼び出し側が与える。
// - isValidPath: ドラッグ&ドロップや貼り付けされた文字列がファイルパスかを判定し、
//   パスなら @path 形式へ変換するために使う。
// - pasteHistory: 長い貼り付けをプレースホルダー表示する機能の「保留中の貼り付け内容」を外部に持つ場合の
//   capture/restore 関数（現状の利用元は opentui/input-prompt.tsx）。undo/redo の際にも一緒に保存・復元する。
interface UseTextBufferProps {
  initialText?: string;
  initialCursorOffset?: number;
  viewport: Viewport; // Viewport dimensions needed for scrolling（スクロールの計算に使う表示領域の寸法。）
  stdin?: NodeJS.ReadStream | null; // For external editor（外部エディタ起動時に使う標準入力）
  setRawMode?: (mode: boolean) => void; // For external editor（外部エディタ起動時に端末の raw モードを切り替える関数）
  onChange?: (text: string) => void; // Callback for when text changes（テキストが変わったときに呼ぶコールバック。）
  isValidPath: (path: string) => boolean;
  shellModeActive?: boolean; // Whether the text buffer is in shell mode（テキストバッファがシェルモードかどうか。）
  preferredEditor?: EditorType;
  pasteHistory?: {
    capture: () => ReadonlyMap<string, string>;
    restore: (snapshot: ReadonlyMap<string, string>) => void;
  };
}

// 【補足】undo/redo スタックに積むスナップショット。テキストとカーソル位置（＋ペースト履歴）だけを保存する。
interface UndoHistoryEntry {
  pasteHistory?: ReadonlyMap<string, string>;
  lines: string[];
  cursorRow: number;
  cursorCol: number;
}

function calculateInitialCursorPosition(
  initialLines: string[],
  offset: number,
): [number, number] {
  let remainingChars = offset;
  let row = 0;
  while (row < initialLines.length) {
    const lineLength = cpLen(initialLines[row]);
    // Add 1 for the newline character (except for the last line)
    //
    // 日本語
    // 最終行を除き、改行1文字分を加える。
    const totalCharsInLineAndNewline =
      lineLength + (row < initialLines.length - 1 ? 1 : 0);

    if (remainingChars <= lineLength) {
      // Cursor is on this line
      //
      // 日本語
      // カーソルはこの行にある。
      return [row, remainingChars];
    }
    remainingChars -= totalCharsInLineAndNewline;
    row++;
  }
  // Offset is beyond the text, place cursor at the end of the last line
  //
  // 日本語
  // 指定位置が本文の末尾を越えているので、カーソルを最終行の末尾に置く。
  if (initialLines.length > 0) {
    const lastRow = initialLines.length - 1;
    return [lastRow, cpLen(initialLines[lastRow])];
  }
  return [0, 0]; // Default for empty text（テキストが空のときの既定値）
}

// 【補足】テキスト全体の先頭からのオフセット（コードポイント単位）を [行, 列] に変換する。
// 改行位置ちょうどのオフセットは次の行の先頭として扱う。logicalPosToOffset の逆変換。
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
      // まず行の本文の長さと比べる。
      row = i;
      col = offset - currentOffset;
      return [row, col];
    } else if (offset <= currentOffset + lineLengthWithNewline) {
      // Check if offset is the newline itself
      //
      // 日本語
      // 指定位置が改行自体を指しているか調べる。
      row = i;
      col = lineLength; // Position cursor at the end of the current line content（カーソルを現在の行の本文末尾に置く。）
      // If the offset IS the newline, and it's not the last line, advance to next line, col 0
      //
      // 日本語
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
  //
  // 日本語
  // オフセットがテキストの長さを超える場合は最終行の末尾にカーソルを置く。
  // テキストが空なら [0,0] にする。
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
 *
 * 日本語
 * 論理上の行と列から、本文の先頭からのオフセットを求める。offsetToLogicalPos の逆変換。
 */
export function logicalPosToOffset(
  lines: string[],
  row: number,
  col: number,
): number {
  let offset = 0;

  // Clamp row to valid range
  //
  // 日本語
  // 行番号を存在する行の範囲に収める。
  const actualRow = Math.min(row, lines.length - 1);

  // Add lengths of all lines before the target row
  //
  // 日本語
  // 対象の行より前のすべての行の長さを加える。
  for (let i = 0; i < actualRow; i++) {
    offset += cpLen(lines[i]) + 1; // +1 for newline（改行の 1 文字分）
  }

  // Add column offset within the target row
  //
  // 日本語
  // 対象の行の先頭からの列位置を加える。
  if (actualRow >= 0 && actualRow < lines.length) {
    offset += Math.min(col, cpLen(lines[actualRow]));
  }

  return offset;
}

// 【補足】折り返し表示のレイアウト情報。
// - 論理行（logical line）: lines 配列の 1 要素。改行で区切られた本来の行。
// - 表示行（visual line）: 端末幅で折り返した結果、画面上に見える 1 行。
// 例: 幅 5 で論理行 "hello world" → 表示行 "hello" / "world"（空白で折り返し）。
// 2 つの対応表で論理座標 ↔ 表示座標を相互変換し、カーソル描画や上下移動に使う。
export interface VisualLayout {
  visualLines: string[];
  // For each logical line, an array of [visualLineIndex, startColInLogical]
  //
  // 日本語
  // 各論理行について、[visualLineIndex, startColInLogical] の配列を保持します。
  logicalToVisualMap: Array<Array<[number, number]>>;
  // For each visual line, its [logicalLineIndex, startColInLogical]
  //
  // 日本語
  // 各表示行に対応する [logicalLineIndex, startColInLogical] です。
  visualToLogicalMap: Array<[number, number]>;
}

// Calculates the visual wrapping of lines and the mapping between logical and visual coordinates.
// This is an expensive operation and should be memoized.
//
// 日本語
// 行の折り返し表示と、論理座標と表示座標の対応関係を計算する。
// 重い処理なのでメモ化（memoize）して使うこと。
// 【補足】文字幅は getCachedStringWidth で求める（全角文字は幅 2）。基本は空白位置で折り返し、
// 空白がなければ幅ちょうどで強制改行（hard break）する。textBufferReducer の中で
// テキストや viewportWidth が変わったときに呼び直される。
function calculateLayout(
  logicalLines: string[],
  viewportWidth: number,
): VisualLayout {
  const visualLines: string[] = [];
  const logicalToVisualMap: Array<Array<[number, number]>> = [];
  const visualToLogicalMap: Array<[number, number]> = [];

  logicalLines.forEach((logLine, logIndex) => {
    logicalToVisualMap[logIndex] = [];
    if (logLine.length === 0) {
      // Handle empty logical line
      // 空の論理行を処理する（表示行も空行 1 つになる）。
      logicalToVisualMap[logIndex].push([visualLines.length, 0]);
      visualToLogicalMap.push([logIndex, 0]);
      visualLines.push('');
    } else {
      // Non-empty logical line
      // 空でない論理行。
      let currentPosInLogLine = 0; // Tracks position within the current logical line (code point index)（現在の論理行の中の位置を、コードポイントのインデックスで記録する。）
      const codePointsInLogLine = toCodePoints(logLine);

      while (currentPosInLogLine < codePointsInLogLine.length) {
        let currentChunk = '';
        let currentChunkVisualWidth = 0;
        let numCodePointsInChunk = 0;
        let lastWordBreakPoint = -1; // Index in codePointsInLogLine for word break（語の区切りとなる codePointsInLogLine 内の位置。）
        let numCodePointsAtLastWordBreak = 0;

        // Iterate through code points to build the current visual line (chunk)
        //
        // 日本語
        // コードポイントを順に読み、現在の表示行に入る部分を作る。
        for (let i = currentPosInLogLine; i < codePointsInLogLine.length; i++) {
          const char = codePointsInLogLine[i];
          const charVisualWidth = getCachedStringWidth(char);

          if (currentChunkVisualWidth + charVisualWidth > viewportWidth) {
            // Character would exceed viewport width
            //
            // 日本語
            // この文字を加えると表示領域の幅を超える。
            if (
              lastWordBreakPoint !== -1 &&
              numCodePointsAtLastWordBreak > 0 &&
              currentPosInLogLine + numCodePointsAtLastWordBreak < i
            ) {
              // We have a valid word break point to use, and it's not the start of the current segment
              //
              // 日本語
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
              //
              // 日本語
              // 語の区切りがない、区切りがこの区間の先頭にある、または区切りで分けると空の区間になる場合。
              // 強制改行（hard break）: 表示幅いっぱいまでの文字を取る。1 文字だけで幅を超えるならその文字だけを取る。
              if (
                numCodePointsInChunk === 0 &&
                charVisualWidth > viewportWidth
              ) {
                // Single character is wider than viewport, take it anyway
                //
                // 日本語
                // 1文字だけで表示領域より広い場合でも、その文字を取り込む。
                currentChunk = char;
                numCodePointsInChunk = 1;
              } else if (
                numCodePointsInChunk === 0 &&
                charVisualWidth <= viewportWidth
              ) {
                // This case should ideally be caught by the next iteration if the char fits.
                // If it doesn't fit (because currentChunkVisualWidth was already > 0 from a previous char that filled the line),
                // then numCodePointsInChunk would not be 0.
                // This branch means the current char *itself* doesn't fit an empty line, which is handled by the above.
                // If we are here, it means the loop should break and the current chunk (which is empty) is finalized.
                //
                // 日本語
                // 文字が収まるなら、本来は次の反復で処理されるはずのケース。
                // 収まらない場合（前の文字で行が埋まり currentChunkVisualWidth がすでに 0 より大きい場合）は、
                // numCodePointsInChunk が 0 にはならない。
                // この分岐は現在の文字そのものが空行に収まらないことを意味し、それは上の分岐で処理済み。
                // ここに来たらループを抜け、（空の）現在の区間を確定させる。
                // 【補足】実質的に何もしない空の分岐で、説明のためだけに残されている。
              }
            }
            break; // Break from inner loop to finalize this chunk（内側のループを抜けて、この表示行を確定する。）
          }

          currentChunk += char;
          currentChunkVisualWidth += charVisualWidth;
          numCodePointsInChunk++;

          // Check for word break opportunity (space)
          //
          // 日本語
          // 空白で語を区切って折り返せるか調べる。
          if (char === ' ') {
            lastWordBreakPoint = i; // Store code point index of the space（空白のコードポイントの位置を記録する。）
            // Store the state *before* adding the space, if we decide to break here.
            //
            // 日本語
            // ここで折り返す場合に備え、空白を加える前の状態を保存する。
            numCodePointsAtLastWordBreak = numCodePointsInChunk - 1; // Chars *before* the space（空白より前の文字数）
          }
        }

        // If the inner loop completed without breaking (i.e., remaining text fits)
        // or if the loop broke but numCodePointsInChunk is still 0 (e.g. first char too wide for empty line)
        //
        // 日本語
        // 内側のループが途中で抜けずに終わった（残りのテキストが収まった）場合、
        // またはループを抜けたが numCodePointsInChunk がまだ 0 の場合（例: 先頭の文字が空行にも収まらないほど広い）。
        if (
          numCodePointsInChunk === 0 &&
          currentPosInLogLine < codePointsInLogLine.length
        ) {
          // This can happen if the very first character considered for a new visual line is wider than the viewport.
          // In this case, we take that single character.
          //
          // 日本語
          // 新しい表示行の最初の文字が表示幅より広い場合に起こりうる。
          // その場合はその 1 文字だけを取る。
          const firstChar = codePointsInLogLine[currentPosInLogLine];
          currentChunk = firstChar;
          numCodePointsInChunk = 1; // Ensure we advance（確実に先へ進める）
        }

        // If after everything, numCodePointsInChunk is still 0 but we haven't processed the whole logical line,
        // it implies an issue, like viewportWidth being 0 or less. Avoid infinite loop.
        //
        // 日本語
        // それでも numCodePointsInChunk が 0 のまま論理行を処理し切れていないなら、
        // viewportWidth が 0 以下などの異常がある。無限ループを避ける。
        if (
          numCodePointsInChunk === 0 &&
          currentPosInLogLine < codePointsInLogLine.length
        ) {
          // Force advance by one character to prevent infinite loop if something went wrong
          // 何か問題があっても無限ループにならないよう、強制的に 1 文字進める。
          currentChunk = codePointsInLogLine[currentPosInLogLine];
          numCodePointsInChunk = 1;
        }

        logicalToVisualMap[logIndex].push([
          visualLines.length,
          currentPosInLogLine,
        ]);
        visualToLogicalMap.push([logIndex, currentPosInLogLine]);
        visualLines.push(currentChunk);

        const logicalStartOfThisChunk = currentPosInLogLine;
        currentPosInLogLine += numCodePointsInChunk;

        // If the chunk processed did not consume the entire logical line,
        // and the character immediately following the chunk is a space,
        // advance past this space as it acted as a delimiter for word wrapping.
        //
        // 日本語
        // 処理した区間が論理行全体を使い切っておらず、区間の直後の文字が空白なら、
        // その空白は折り返しの区切りとして使われたので読み飛ばす。
        // 【補足】そのため折り返し位置の空白はどの表示行にも含まれない。
        if (
          logicalStartOfThisChunk + numCodePointsInChunk <
            codePointsInLogLine.length &&
          currentPosInLogLine < codePointsInLogLine.length && // Redundant if previous is true, but safe（前の条件が真なら冗長だが、安全のために置いている）
          codePointsInLogLine[currentPosInLogLine] === ' '
        ) {
          currentPosInLogLine++;
        }
      }
    }
  });

  // If the entire logical text was empty, ensure there's one empty visual line.
  //
  // 日本語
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
    }
  }

  return {
    visualLines,
    logicalToVisualMap,
    visualToLogicalMap,
  };
}

// Calculates the visual cursor position based on a pre-calculated layout.
// This is a lightweight operation.
//
// 日本語
// 事前に計算済みのレイアウトをもとに、表示上のカーソル位置を求める。
// 軽量な処理である。
// 【補足】論理カーソル [行, 列] → 表示カーソル [表示行, 表示列] の変換。useTextBuffer() の
// visualCursor（描画用）と、reducer の 'move' の表示行基準の移動（left/right/up/down/home/end）で使われる。
function calculateVisualCursorFromLayout(
  layout: VisualLayout,
  logicalCursor: [number, number],
): [number, number] {
  const { logicalToVisualMap, visualLines } = layout;
  const [logicalRow, logicalCol] = logicalCursor;

  const segmentsForLogicalLine = logicalToVisualMap[logicalRow];

  if (!segmentsForLogicalLine || segmentsForLogicalLine.length === 0) {
    // This can happen for an empty document.
    //
    // 日本語
    // 文書が空の場合に起こり得る。
    return [0, 0];
  }

  // Find the segment where the logical column fits.
  // The segments are sorted by startColInLogical.
  //
  // 日本語
  // 論理列が収まる区間（表示行）を探す。
  // 区間は startColInLogical の昇順に並んでいる。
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
  //
  // 日本語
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
  const visualCol = logicalCol - startColInLogical;

  // The visual column should not exceed the length of the visual line.
  // 表示列は表示行の長さを超えてはならない。
  const clampedVisualCol = Math.min(
    visualCol,
    cpLen(visualLines[visualRow] ?? ''),
  );

  return [visualRow, clampedVisualCol];
}

// --- Start of reducer logic ---
// --- ここから reducer のロジック ---

// 【補足】TextBufferGeometry: 編集処理に最低限必要な「テキストとカーソル」だけを
// Pick<>（指定したプロパティだけを抜き出すユーティリティ型）で取り出した型。
// replaceRangeInternal / applyWordDeletion / applyVimAction がこれをジェネリクスの上限に使うことで、
// opentui/line-edit.ts など別の状態型からも同じ編集ロジックを再利用できる。
export type TextBufferGeometry = Pick<
  TextBufferState,
  'lines' | 'cursorRow' | 'cursorCol' | 'preferredCol'
>;

// 【補足】テキストバッファの全状態。textBufferReducer はこれを受け取り新しいオブジェクトを返す
// （イミュータブル更新。既存オブジェクトを書き換えないので React が変更を検知できる）。
// - lines: 論理行の配列（常に 1 要素以上）。cursorRow/cursorCol: コードポイント単位の論理カーソル。
// - preferredCol: 上下移動で列を保つための「希望する表示列」。左右移動や編集で null に戻る。
// - undoStack/redoStack: 取り消し/やり直し用のスナップショット。
// - selectionAnchor: 選択範囲の起点（未選択なら null）。clipboard: 内部クリップボード。
// - visualLayout: lines と viewportWidth から calculateLayout で求めた折り返し情報。
export interface TextBufferState {
  pasteHistory?: ReadonlyMap<string, string>;
  lines: string[];
  cursorRow: number;
  cursorCol: number;
  preferredCol: number | null; // This is visual preferred col（これは表示上の希望列）
  undoStack: UndoHistoryEntry[];
  redoStack: UndoHistoryEntry[];
  clipboard: string | null;
  selectionAnchor: [number, number] | null;
  viewportWidth: number;
  viewportHeight: number;
  visualLayout: VisualLayout;
}

// 【補足】undo 履歴の上限件数。超えたら最も古いものを捨てる。
const historyLimit = 100;

// 【補足】編集の直前に呼び、現在の状態を undo スタックへ積む。新しい編集が入ったので
// redo スタックは空にする（一般的なエディタと同じ挙動）。
export const pushUndo = (currentState: TextBufferState): TextBufferState => {
  const snapshot = {
    lines: [...currentState.lines],
    cursorRow: currentState.cursorRow,
    cursorCol: currentState.cursorCol,
    ...(currentState.pasteHistory
      ? { pasteHistory: currentState.pasteHistory }
      : {}),
  };
  const newStack = [...currentState.undoStack, snapshot];
  if (newStack.length > historyLimit) {
    newStack.shift();
  }
  return { ...currentState, undoStack: newStack, redoStack: [] };
};

// 【補足】reducer に渡すアクションの判別共用体（discriminated union）。type プロパティで種類を
// 区別し、payload に引数を入れる（Redux の action と同じ形）。useTextBuffer() 内の
// dispatch({ type: 'insert', payload: 'a' }) のように発行される。
export type TextBufferAction =
  | {
      type: 'set_text';
      payload: string;
      pushToUndo?: boolean;
      clearUndoHistory?: boolean;
    }
  | { type: 'insert'; payload: string }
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
  | { type: 'vim_change_word_forward'; payload: { count: number } }
  | { type: 'vim_change_word_backward'; payload: { count: number } }
  | { type: 'vim_change_word_end'; payload: { count: number } }
  | { type: 'vim_delete_line'; payload: { count: number } }
  | { type: 'vim_change_line'; payload: { count: number } }
  | { type: 'vim_delete_to_end_of_line' }
  | { type: 'vim_change_to_end_of_line' }
  | {
      type: 'vim_change_movement';
      payload: { movement: 'h' | 'j' | 'k' | 'l'; count: number };
    }
  | {
      type: 'vim_delete_movement';
      payload: { movement: 'h' | 'j' | 'k' | 'l'; count: number };
    }
  // New vim actions for stateless command handling
  //
  // 日本語
  // 状態を持たずにコマンドを処理するための新しい Vim 操作。
  | { type: 'vim_move_left'; payload: { count: number } }
  | { type: 'vim_move_right'; payload: { count: number } }
  | { type: 'vim_move_up'; payload: { count: number } }
  | { type: 'vim_move_down'; payload: { count: number } }
  | { type: 'vim_move_word_forward'; payload: { count: number } }
  | { type: 'vim_move_word_backward'; payload: { count: number } }
  | { type: 'vim_move_word_end'; payload: { count: number } }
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
  | { type: 'vim_escape_insert_mode' };

/** Shared logical word target; each renderer keeps its own buffer and undo. （単語単位移動の移動先を求める共通ロジック。各レンダラーは自前のバッファと undo を持つ） */
// 【補足】Ctrl+←（wordLeft）/ Ctrl+→（wordRight）の移動先を (row, col) で返す純粋関数。
// まず Intl.Segmenter による単語境界（getWordBoundaries）を試し、使えなければ文字種ベースの
// フォールバックで判定する。呼び出し元: このファイルの textBufferReducer の 'move' と、
// packages/cli/src/ui/opentui/line-edit.ts（OpenTUI 版入力欄）。
export function getWordMovePosition(
  lines: readonly string[],
  cursorRow: number,
  cursorCol: number,
  direction: 'wordLeft' | 'wordRight',
): { row: number; col: number } {
  if (direction === 'wordLeft') {
    if (cursorCol === 0 && cursorRow === 0)
      return { row: cursorRow, col: cursorCol };

    let newCursorRow = cursorRow;
    let newCursorCol = cursorCol;

    if (cursorCol === 0) {
      // At start of line, move to end of previous line
      // 行頭にいるので、前の行の末尾へ移動する。
      newCursorRow--;
      newCursorCol = cpLen(lines[newCursorRow] ?? '');
    } else {
      const lineContent = lines[cursorRow];
      const arr = toCodePoints(lineContent);
      let start = cursorCol;

      // Try CJK segmentation first for lines containing CJK
      // CJK を含む行に備えて、まず Segmenter による単語分割を試す。
      const boundaries = getWordBoundaries(lineContent, arr);
      const startBoundary = findPrevWordStart(boundaries, start);
      if (startBoundary !== null) {
        start = startBoundary;
      } else {
        // Fallback: word boundary detection
        // Check if we're in a whitespace-only prefix before any word
        //
        // 日本語
        // フォールバック: 文字種で単語境界を判定する。
        // カーソルより前が、単語の前にある空白だけの部分かどうかを確認する。
        let onlySpaces = true;
        for (let i = 0; i < start; i++) {
          if (isWordCharStrict(arr[i] ?? '')) {
            onlySpaces = false;
            break;
          }
        }

        if (onlySpaces) {
          // All characters before cursor are whitespace/special
          // Jump to column 0 (start of line)
          //
          // 日本語
          // カーソルより前はすべて空白または記号なので、列 0（行頭）へ移動する。
          start = 0;
        } else {
          // First: skip backwards over non-word characters (punctuation)
          // まず、単語を構成しない文字（記号など）を後ろ向きに読み飛ばす。
          while (start > 0 && !isWordCharStrict(arr[start - 1] ?? '')) start--;
          // Then: move to the start of the current word
          // For CJK text (same script), treat each character as a word
          //
          // 日本語
          // 次に、現在の単語の先頭へ移動する。
          // CJK テキスト（同じ文字体系）では 1 文字ずつを単語として扱う。
          while (start > 0) {
            const prevChar = arr[start - 1];
            const currChar = arr[start];
            if (
              !isWordCharStrict(prevChar ?? '') ||
              (isWordCharStrict(currChar ?? '') &&
                isDifferentScript(currChar ?? '', prevChar ?? ''))
            ) {
              break;
            }
            // If current and previous are both CJK (same script), stop here
            // so each CJK character becomes its own word
            //
            // 日本語
            // 現在の文字と直前の文字がどちらも CJK（同じ文字体系）ならここで止める。
            // これにより CJK 文字が 1 文字ずつ独立した単語になる。
            if (isCjkChar(currChar ?? '') && isCjkChar(prevChar ?? '')) {
              break;
            }
            start--;
          }
        }
      }
      newCursorCol = start;
    }
    return {
      row: newCursorRow,
      col: newCursorCol,
    };
  } else {
    if (
      cursorRow === lines.length - 1 &&
      cursorCol === cpLen(lines[cursorRow] ?? '')
    ) {
      return { row: cursorRow, col: cursorCol };
    }

    let newCursorRow = cursorRow;
    let newCursorCol = cursorCol;
    const lineContent = lines[cursorRow] ?? '';
    const arr = toCodePoints(lineContent);

    if (cursorCol >= arr.length) {
      newCursorRow++;
      newCursorCol = 0;
    } else {
      // Try segmentation first for lines containing CJK
      // CJK を含む行に備えて、まず Segmenter による単語分割を試す。
      const boundaries = getWordBoundaries(lineContent, arr);
      const endBoundary = findNextWordEnd(boundaries, cursorCol);

      let end: number;
      if (endBoundary !== null) {
        end = endBoundary;
        // Modern editor behavior: skip whitespace to land on next word's start
        // 最近のエディタと同じ挙動: 空白を飛ばして次の単語の先頭に止まる。
        while (end < arr.length && isWhitespace(arr[end] ?? '')) {
          end++;
        }
      } else if (
        cursorCol < arr.length &&
        !isWordCharStrict(arr[cursorCol] ?? '')
      ) {
        // Cursor is on non-word character (space/punctuation)
        // Skip over non-word characters first, then find next word end
        //
        // 日本語
        // カーソルが単語外の文字（空白・記号）の上にある。
        // まず単語外の文字を飛ばし、その後で次の単語の末尾を探す。
        end = cursorCol;
        while (end < arr.length && !isWordCharStrict(arr[end] ?? '')) end++;
        // Now find the end of the word we just reached
        // 到達した単語の末尾を探す。
        if (end < arr.length) {
          // Check if boundaries cover this new position
          // 単語境界の一覧がこの新しい位置を含むか確認する。
          const nextEnd = findNextWordEnd(boundaries, end);
          if (nextEnd !== null) {
            end = nextEnd;
          } else {
            end = findWordEndFallback(arr, end);
          }
        }
      } else {
        // Fallback: word boundary detection
        // フォールバック: 文字種で単語境界を判定する。
        end = cursorCol;
        // Skip over non-word characters (punctuation/whitespace)
        // 単語外の文字（記号・空白）を飛ばす。
        while (end < arr.length && !isWordCharStrict(arr[end] ?? '')) end++;
        end = findWordEndFallback(arr, end);
      }
      newCursorCol = end;
    }
    return {
      row: newCursorRow,
      col: newCursorCol,
    };
  }
}

// 【補足】単語単位の削除（左方向は Ctrl+W / Ctrl・Alt+Backspace、右方向は Alt+D / Ctrl・Alt+Delete。
// 対応キーは下の handleTextBufferInput() を参照）を行う純粋関数。
// - prepareEdit: 編集直前に呼ぶ関数（reducer からは pushUndo、opentui/line-edit.ts からは恒等関数）。
// - 行頭で左削除するとバックスペースと同様に前の行と結合し、行末で右削除すると次の行と結合する。
export function applyWordDeletion<T extends TextBufferGeometry>(
  state: T,
  direction: 'delete_word_left' | 'delete_word_right',
  prepareEdit: (state: T) => T,
): T {
  const currentLine = (row: number) => state.lines[row] ?? '';
  switch (direction) {
    case 'delete_word_left': {
      const { cursorRow, cursorCol } = state;
      if (cursorCol === 0 && cursorRow === 0) return state;

      const nextState = prepareEdit(state);
      const newLines = [...nextState.lines];
      let newCursorRow = cursorRow;
      let newCursorCol = cursorCol;

      if (newCursorCol > 0) {
        const lineContent = currentLine(newCursorRow);
        const arr = toCodePoints(lineContent);
        // Try segmentation first
        // まず Segmenter による単語分割を試す。
        const boundaries = getWordBoundaries(lineContent, arr);
        const startBoundary = findPrevWordStart(boundaries, newCursorCol);
        let start: number;
        if (startBoundary !== null) {
          start = startBoundary;
        } else {
          const prevWordStart = findPrevWordStartInLine(
            lineContent,
            newCursorCol,
          );
          start = prevWordStart === null ? 0 : prevWordStart;
        }
        newLines[newCursorRow] =
          cpSlice(lineContent, 0, start) + cpSlice(lineContent, newCursorCol);
        newCursorCol = start;
      } else {
        // Act as a backspace
        // 行頭なのでバックスペースと同様に動作する（前の行と結合する）。
        const prevLineContent = currentLine(cursorRow - 1);
        const currentLineContentVal = currentLine(cursorRow);
        const newCol = cpLen(prevLineContent);
        newLines[cursorRow - 1] = prevLineContent + currentLineContentVal;
        newLines.splice(cursorRow, 1);
        newCursorRow--;
        newCursorCol = newCol;
      }

      return {
        ...nextState,
        lines: newLines,
        cursorRow: newCursorRow,
        cursorCol: newCursorCol,
        preferredCol: null,
      };
    }

    case 'delete_word_right': {
      const { cursorRow, cursorCol, lines } = state;
      const lineContent = currentLine(cursorRow);
      const lineLen = cpLen(lineContent);

      if (cursorCol >= lineLen && cursorRow === lines.length - 1) {
        return state;
      }

      const nextState = prepareEdit(state);
      const newLines = [...nextState.lines];

      if (cursorCol >= lineLen) {
        // Act as a delete, joining with the next line
        //
        // 日本語
        // Delete と同じく、次の行を現在の行につなげる。
        const nextLineContent = currentLine(cursorRow + 1);
        newLines[cursorRow] = lineContent + nextLineContent;
        newLines.splice(cursorRow + 1, 1);
      } else {
        const arr = toCodePoints(lineContent);
        // Try segmentation first
        // まず Segmenter による単語分割を試す。
        const boundaries = getWordBoundaries(lineContent, arr);
        const endBoundary = findNextWordEnd(boundaries, cursorCol);
        let end: number;
        if (endBoundary !== null) {
          end = endBoundary;
          // Skip over any whitespace after the word to reach next word's start
          // 単語の後ろの空白も飛ばし、次の単語の先頭までを削除範囲にする。
          while (end < arr.length && isWhitespace(arr[end] ?? '')) {
            end++;
          }
        } else {
          const nextWordStart = findNextWordStartInLine(lineContent, cursorCol);
          end = nextWordStart === null ? lineLen : nextWordStart;
        }
        newLines[cursorRow] =
          cpSlice(lineContent, 0, cursorCol) + cpSlice(lineContent, end);
      }

      return {
        ...nextState,
        lines: newLines,
        preferredCol: null,
      };
    }
    default:
      return state;
  }
}

// 【補足】reducer の本体。action.type ごとに新しい状態を計算する。
// visualLayout の再計算はここでは行わず、外側の textBufferReducer() が lines / viewportWidth の
// 変化を検知してまとめて行う。編集系の case は先に pushUndoLocal で undo スナップショットを取る。
function textBufferReducerLogic(
  state: TextBufferState,
  action: TextBufferAction,
): TextBufferState {
  const pushUndoLocal = pushUndo;

  const currentLine = (r: number): string => state.lines[r] ?? '';
  const currentLineLen = (r: number): number => cpLen(currentLine(r));

  switch (action.type) {
    // 【補足】テキスト全体を置き換える。clearUndoHistory なら履歴を消し、pushToUndo === false なら
    // 履歴に積まない（どちらも指定がなければ undo 可能）。カーソルは末尾に移る。
    case 'set_text': {
      let nextState = action.clearUndoHistory
        ? { ...state, undoStack: [], redoStack: [] }
        : state;
      if (!action.clearUndoHistory && action.pushToUndo !== false) {
        nextState = pushUndoLocal(state);
      }
      const newContentLines = action.payload
        .replace(/\r\n?/g, '\n')
        .split('\n');
      const lines = newContentLines.length === 0 ? [''] : newContentLines;
      const lastNewLineIndex = lines.length - 1;
      return {
        ...nextState,
        lines,
        cursorRow: lastNewLineIndex,
        cursorCol: cpLen(lines[lastNewLineIndex] ?? ''),
        preferredCol: null,
      };
    }

    // 【補足】カーソル位置に文字列を挿入する。改行コードを \n に統一し、stripUnsafeCharacters で
    // 制御文字など端末表示を乱す文字を取り除いてから、改行ごとに行を分割して差し込む。
    case 'insert': {
      const nextState = pushUndoLocal(state);
      const newLines = [...nextState.lines];
      let newCursorRow = nextState.cursorRow;
      let newCursorCol = nextState.cursorCol;

      const currentLine = (r: number) => newLines[r] ?? '';

      const str = stripUnsafeCharacters(
        action.payload.replace(/\r\n/g, '\n').replace(/\r/g, '\n'),
      );
      const parts = str.split('\n');
      const lineContent = currentLine(newCursorRow);
      const before = cpSlice(lineContent, 0, newCursorCol);
      const after = cpSlice(lineContent, newCursorCol);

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
        newCursorRow = newCursorRow + parts.length - 1;
        newCursorCol = cpLen(lastPartOriginal);
      } else {
        newLines[newCursorRow] = before + parts[0] + after;
        newCursorCol = cpLen(before) + cpLen(parts[0]);
      }

      return {
        ...nextState,
        lines: newLines,
        cursorRow: newCursorRow,
        cursorCol: newCursorCol,
        preferredCol: null,
      };
    }

    case 'backspace': {
      const nextState = pushUndoLocal(state);
      const newLines = [...nextState.lines];
      let newCursorRow = nextState.cursorRow;
      let newCursorCol = nextState.cursorCol;

      const currentLine = (r: number) => newLines[r] ?? '';

      if (newCursorCol === 0 && newCursorRow === 0) return state;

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
        newCursorRow--;
        newCursorCol = newCol;
      }

      return {
        ...nextState,
        lines: newLines,
        cursorRow: newCursorRow,
        cursorCol: newCursorCol,
        preferredCol: null,
      };
    }

    // 【補足】端末サイズ変更時に呼ばれる。幅が変われば外側の reducer が折り返しを再計算する。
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
      // 表示行（折り返し後の行）を基準にした移動。
      // 【補足】手順: (1) 論理カーソルを表示座標に変換 → (2) 表示座標上で移動 →
      // (3) visualToLogicalMap で論理座標に戻す。上下移動では preferredCol を保持し、
      // 短い行を通過しても元の列に戻れるようにする。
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
            // 【補足】表示行の先頭で左へ移動すると前の表示行の末尾へ行く。ただし強制折り返し
            // （hard wrap）の境界では「前の表示行の末尾」と「現在位置」が同じ論理位置になり、
            // カーソルが動かず止まってしまうため、その場合はさらに 1 列戻す（下の if）。
            newPreferredCol = null;
            if (newVisualCol > 0) {
              newVisualCol--;
            } else if (newVisualRow > 0) {
              newVisualRow--;
              newVisualCol = cpLen(visualLines[newVisualRow] ?? '');
              const previousMapping = visualToLogicalMap[newVisualRow];
              if (previousMapping) {
                const [previousLogRow, previousLogStartCol] = previousMapping;
                const previousCursorCol = previousLogStartCol + newVisualCol;
                if (
                  previousLogRow === cursorRow &&
                  previousCursorCol === cursorCol &&
                  newVisualCol > 0
                ) {
                  newVisualCol--;
                }
              }
            }
            break;
          case 'right':
            // No stall-fix needed here (unlike 'left' above): the cursor
            // resolver (calculateVisualCursorFromLayout) selects segments with
            // a strict `logicalCol < nextStartColInLogical`, so a cursor at a
            // hard-wrap boundary always lands at the START of the next visual
            // row, not the end of the current one — wrapping right never maps
            // back to the same logical position. If that segment selection ever
            // changes (e.g. `<` → `<=`), a symmetric decrement would be needed
            // here to avoid a mirror-image right-movement stall.
            //
            // 日本語
            // 上の 'left' と違い、ここでは停止（stall）対策は不要。カーソル位置の解決処理
            // （calculateVisualCursorFromLayout）は厳密な `logicalCol < nextStartColInLogical` で
            // 区間を選ぶので、強制折り返しの境界にあるカーソルは常に次の表示行の「先頭」に置かれ、
            // 現在の表示行の末尾にはならない。そのため右への回り込みが同じ論理位置に戻ることはない。
            // もしその区間選択が変わる（例: `<` → `<=`）なら、右移動で鏡像の停止が起きないよう、
            // ここにも対称的な減算が必要になる。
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
            // 【補足】never 型への代入は網羅性チェック。上の if で dir が 6 方向に絞り込まれているため、
            // case の書き漏れがあればコンパイルエラーになる。
            const exhaustiveCheck: never = dir;
            debugLogger.error(
              `Unknown visual movement direction: ${exhaustiveCheck}`,
            );
            return state;
          }
        }

        if (visualToLogicalMap[newVisualRow]) {
          const [logRow, logStartCol] = visualToLogicalMap[newVisualRow];
          return {
            ...state,
            cursorRow: logRow,
            cursorCol: clamp(
              logStartCol + newVisualCol,
              0,
              cpLen(lines[logRow] ?? ''),
            ),
            preferredCol: newPreferredCol,
          };
        }
        return state;
      }

      // Logical movements
      // 論理行を基準にした移動（単語単位の移動）。
      switch (dir) {
        case 'wordLeft':
        case 'wordRight': {
          const target = getWordMovePosition(lines, cursorRow, cursorCol, dir);
          if (target.row === cursorRow && target.col === cursorCol)
            return state;
          return {
            ...state,
            cursorRow: target.row,
            cursorCol: target.col,
            preferredCol: null,
          };
        }
        default:
          return state;
      }
    }

    // 【補足】カーソル位置を直接設定する。範囲チェックはしないので呼び出し側の責任。
    // packages/cli 内には現状これを dispatch する箇所はない（マウスクリック等は 'move_to_offset' を使う）。
    case 'set_cursor': {
      return {
        ...state,
        ...action.payload,
      };
    }

    // 【補足】Delete キー: カーソル位置の 1 文字を消す。行末なら次の行を結合する。
    case 'delete': {
      const { cursorRow, cursorCol, lines } = state;
      const lineContent = currentLine(cursorRow);
      if (cursorCol < currentLineLen(cursorRow)) {
        const nextState = pushUndoLocal(state);
        const newLines = [...nextState.lines];
        newLines[cursorRow] =
          cpSlice(lineContent, 0, cursorCol) +
          cpSlice(lineContent, cursorCol + 1);
        return {
          ...nextState,
          lines: newLines,
          preferredCol: null,
        };
      } else if (cursorRow < lines.length - 1) {
        const nextState = pushUndoLocal(state);
        const nextLineContent = currentLine(cursorRow + 1);
        const newLines = [...nextState.lines];
        newLines[cursorRow] = lineContent + nextLineContent;
        newLines.splice(cursorRow + 1, 1);
        return {
          ...nextState,
          lines: newLines,
          preferredCol: null,
        };
      }
      return state;
    }

    case 'delete_word_left':
    case 'delete_word_right':
      return applyWordDeletion(state, action.type, pushUndoLocal);

    // 【補足】Ctrl+K（Emacs 風）: カーソルから行末までを消す。行末にいれば次の行を結合する。
    case 'kill_line_right': {
      const { cursorRow, cursorCol, lines } = state;
      const lineContent = currentLine(cursorRow);
      if (cursorCol < currentLineLen(cursorRow)) {
        const nextState = pushUndoLocal(state);
        const newLines = [...nextState.lines];
        newLines[cursorRow] = cpSlice(lineContent, 0, cursorCol);
        return {
          ...nextState,
          lines: newLines,
        };
      } else if (cursorRow < lines.length - 1) {
        // Act as a delete
        // Delete キーと同様に動作する（次の行を結合する）。
        const nextState = pushUndoLocal(state);
        const nextLineContent = currentLine(cursorRow + 1);
        const newLines = [...nextState.lines];
        newLines[cursorRow] = lineContent + nextLineContent;
        newLines.splice(cursorRow + 1, 1);
        return {
          ...nextState,
          lines: newLines,
          preferredCol: null,
        };
      }
      return state;
    }

    // 【補足】Ctrl+U（Emacs 風）: 行頭からカーソルまでを消す。行頭にいれば前の行と結合する。
    case 'kill_line_left': {
      const { cursorRow, cursorCol } = state;
      if (cursorCol > 0) {
        const nextState = pushUndoLocal(state);
        const lineContent = currentLine(cursorRow);
        const newLines = [...nextState.lines];
        newLines[cursorRow] = cpSlice(lineContent, cursorCol);
        return {
          ...nextState,
          lines: newLines,
          cursorCol: 0,
          preferredCol: null,
        };
      } else if (cursorRow > 0) {
        const nextState = pushUndoLocal(state);
        const prevLineContent = currentLine(cursorRow - 1);
        const currentLineContent = currentLine(cursorRow);
        const newCol = cpLen(prevLineContent);
        const newLines = [...nextState.lines];
        newLines[cursorRow - 1] = prevLineContent + currentLineContent;
        newLines.splice(cursorRow, 1);
        return {
          ...nextState,
          lines: newLines,
          cursorRow: cursorRow - 1,
          cursorCol: newCol,
          preferredCol: null,
        };
      }
      return state;
    }

    // 【補足】undo: undo スタックの末尾のスナップショットを復元し、現在の状態を redo スタックに積む。
    // redo はその逆。`...stateToRestore` のスプレッドで lines / カーソル / pasteHistory だけが上書きされる。
    case 'undo': {
      const stateToRestore = state.undoStack[state.undoStack.length - 1];
      if (!stateToRestore) return state;

      const currentSnapshot = {
        lines: [...state.lines],
        cursorRow: state.cursorRow,
        cursorCol: state.cursorCol,
        ...(state.pasteHistory ? { pasteHistory: state.pasteHistory } : {}),
      };
      return {
        ...state,
        ...stateToRestore,
        undoStack: state.undoStack.slice(0, -1),
        redoStack: [...state.redoStack, currentSnapshot],
      };
    }

    case 'redo': {
      const stateToRestore = state.redoStack[state.redoStack.length - 1];
      if (!stateToRestore) return state;

      const currentSnapshot = {
        lines: [...state.lines],
        cursorRow: state.cursorRow,
        cursorCol: state.cursorCol,
        ...(state.pasteHistory ? { pasteHistory: state.pasteHistory } : {}),
      };
      return {
        ...state,
        ...stateToRestore,
        redoStack: state.redoStack.slice(0, -1),
        undoStack: [...state.undoStack, currentSnapshot],
      };
    }

    case 'replace_range': {
      const { startRow, startCol, endRow, endCol, text } = action.payload;
      const nextState = pushUndoLocal(state);
      return replaceRangeInternal(
        nextState,
        startRow,
        startCol,
        endRow,
        endCol,
        text,
      );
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

    // 【補足】テキストは変えずに undo スナップショットだけを取る。複数の操作を 1 回の undo で
    // 戻せるようにしたいときに、呼び出し側が明示的に区切りを入れるために使う。
    case 'create_undo_snapshot': {
      return pushUndoLocal(state);
    }

    // Vim-specific operations
    // Vim 固有の操作。すべて vim-buffer-actions.ts の handleVimAction() に委譲する。
    case 'vim_delete_word_forward':
    case 'vim_delete_word_backward':
    case 'vim_delete_word_end':
    case 'vim_change_word_forward':
    case 'vim_change_word_backward':
    case 'vim_change_word_end':
    case 'vim_delete_line':
    case 'vim_change_line':
    case 'vim_delete_to_end_of_line':
    case 'vim_change_to_end_of_line':
    case 'vim_change_movement':
    case 'vim_delete_movement':
    case 'vim_move_left':
    case 'vim_move_right':
    case 'vim_move_up':
    case 'vim_move_down':
    case 'vim_move_word_forward':
    case 'vim_move_word_backward':
    case 'vim_move_word_end':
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
      return handleVimAction(state, action as VimAction);

    default: {
      const exhaustiveCheck: never = action;
      debugLogger.error(`Unknown action encountered: ${exhaustiveCheck}`);
      return state;
    }
  }
}

// 【補足】公開される reducer。useTextBuffer() 内の dispatch()（useReducer ではなく useRef + useState による
// 自前実装）から呼ばれる。
// 本体ロジックを実行した後、lines 配列の参照か viewportWidth が変わったときだけ折り返しレイアウトを
// 再計算する（参照比較 !== なので、変更のない操作では重い calculateLayout を避けられる）。
export function textBufferReducer(
  state: TextBufferState,
  action: TextBufferAction,
): TextBufferState {
  const newState = textBufferReducerLogic(state, action);

  if (
    newState.lines !== state.lines ||
    newState.viewportWidth !== state.viewportWidth
  ) {
    return {
      ...newState,
      visualLayout: calculateLayout(newState.lines, newState.viewportWidth),
    };
  }

  return newState;
}

// --- End of reducer logic ---
// --- reducer のロジックここまで ---

// --- Path extraction helpers (pure functions, outside useTextBuffer) ---
// --- パス抽出の補助関数（useTextBuffer の外にある純粋関数） ---
// 【補足】ファイルをターミナルにドラッグ&ドロップすると、端末はそのパス文字列を「貼り付け」として送る。
// それを検出して `@/path/to/file` 形式（@ コマンド = ファイルをプロンプトに添付する記法）に変換するための処理。

/**
 * Check if a string looks like a path prefix (starts with /, ./, ../, ~/, ., .., or drive letter).
 * Strips surrounding quotes first to handle quoted paths.
 * Used to pre-filter tokens before expensive fs calls.
 *
 * 日本語
 * 文字列がパスの先頭らしく見えるか（/、./、../、~/、.、..、ドライブレターで始まるか）を判定する。
 * 引用符で囲まれたパスに対応するため、まず前後の引用符を取り除く。
 * 重いファイルシステム呼び出しの前に、トークンを事前に絞り込むために使う。
 */
function looksLikePath(str: string): boolean {
  // Strip surrounding quotes first to handle quoted paths
  // 引用符付きのパスに対応するため、まず前後の引用符を取り除く。
  const unquoted = str.replace(/^'(.*)'$/, '$1');
  // Also handle tokens that are the start of a quoted path split by whitespace
  // 空白で分割された引用符付きパスの先頭部分のトークンにも対応する。
  const inner = unquoted.startsWith("'") ? unquoted.slice(1) : unquoted;
  return (
    inner.startsWith('/') ||
    inner.startsWith('./') ||
    inner.startsWith('../') ||
    inner.startsWith('~/') ||
    inner.startsWith('.') ||
    /^[A-Za-z]:/.test(inner)
  );
}

/**
 * Extract file paths from content and prepend @ prefix.
 * Handles quoted paths, unquoted paths, whitespace-separated, and newline-separated.
 * Supports file paths with spaces using greedy matching.
 * IMPORTANT: Escapes shell-special characters (spaces, commas, parentheses,
 * brackets, semicolons, etc.) with backslash so that the downstream
 * `parseAllAtCommands` parser correctly includes the entire path.
 *
 * Only transforms when ALL non-whitespace tokens are valid paths. If any
 * non-path, non-separator token exists, returns null to preserve original
 * content (prevents silent data loss).
 *
 * 日本語
 * 内容からファイルパスを取り出し、先頭に @ を付ける。
 * 引用符付きのパス、引用符なしのパス、空白区切り、改行区切りに対応する。
 * 貪欲（greedy）マッチにより、空白を含むファイルパスにも対応する。
 * 重要: シェルで特別な意味を持つ文字（空白、カンマ、丸括弧、角括弧、セミコロン等）を
 * バックスラッシュでエスケープし、後段の `parseAllAtCommands` パーサーがパス全体を正しく取り込めるようにする。
 *
 * 空白以外のすべてのトークンが有効なパスである場合にだけ変換する。パスでも区切りでもない
 * トークンが 1 つでもあれば、元の内容を守るため null を返す（気付かないうちにデータが失われるのを防ぐ）。
 * 【補足】hadNonPathToken を { value: boolean } というオブジェクトで渡しているのは、
 * 呼び出し先の extractPathsFromSegment から値を書き換えられるようにするため（Java の参照渡し用ホルダーと同じ発想）。
 */
function tryExtractFilePaths(
  content: string,
  isValidPath: (p: string) => boolean,
): string[] | null {
  const normalized = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split(/\n/).filter((s) => s.trim().length > 0);

  const validPaths: string[] = [];
  const hadNonPathToken = { value: false };

  for (const line of lines) {
    // Short-circuit: once any token is flagged as non-path, the result will be null
    // 短絡評価: いずれかのトークンがパスでないと判定された時点で結果は null に決まるので打ち切る。
    if (hadNonPathToken.value) break;

    // Use a regex that only matches quoted content starting with path-like chars
    // to avoid false matches on English contractions (e.g., "don't").
    //
    // 日本語
    // 英語の短縮形（例: "don't"）に誤マッチしないよう、パスらしい文字で始まる
    // 引用符付きの内容だけに一致する正規表現を使う。
    const quotedPathRegex = /'((?:[~/.]|[A-Za-z]:)[^']*)'/g;
    let lastIndex = 0;
    let match;
    let hasQuotedPaths = false;

    while ((match = quotedPathRegex.exec(line)) !== null) {
      const gap = line.slice(lastIndex, match.index).trim();
      if (gap) {
        const gapPaths = extractPathsFromSegment(
          gap,
          isValidPath,
          hadNonPathToken,
        );
        validPaths.push(...gapPaths);
      }
      const unescaped = unescapePath(match[1]);
      if (isValidPath(unescaped)) {
        validPaths.push(`@${escapePath(unescaped)}`);
      } else {
        // Quoted path found but not a valid path — mark as non-path
        // 引用符付きのパスが見つかったが有効なパスではない — パス以外として記録する。
        hadNonPathToken.value = true;
      }
      lastIndex = quotedPathRegex.lastIndex;
      hasQuotedPaths = true;
    }

    if (hasQuotedPaths) {
      const trailing = line.slice(lastIndex).trim();
      if (trailing) {
        const trailingPaths = extractPathsFromSegment(
          trailing,
          isValidPath,
          hadNonPathToken,
        );
        validPaths.push(...trailingPaths);
      }
    } else {
      const linePaths = extractPathsFromSegment(
        line.trim(),
        isValidPath,
        hadNonPathToken,
      );
      validPaths.push(...linePaths);
    }
  }

  // Only return paths if we extracted at least one AND the content looks like
  // a pure list of paths (all non-whitespace tokens are valid paths).
  // This prevents silent data loss when pasting prose mixed with paths.
  //
  // 日本語
  // パスを 1 つ以上取り出せて、かつ内容が純粋なパスの一覧（空白以外のトークンがすべて有効なパス）に
  // 見える場合にだけパスを返す。
  // これにより、文章とパスが混ざった内容を貼り付けたときに気付かずデータが失われるのを防ぐ。
  if (validPaths.length > 0 && !hadNonPathToken.value) {
    return validPaths;
  }

  return null;
}

/**
 * Extract file paths from a whitespace-separated segment.
 * Tries longest possible path first (greedy) so paths with spaces are matched
 * before shorter prefixes.
 * Pre-filters tokens that don't look like paths to avoid O(n²) fs calls.
 * Sets `hadNonPathToken` to true if any token was skipped (not a valid path).
 *
 * 日本語
 * 空白区切りの区間からファイルパスを取り出す。
 * 空白を含むパスが短い接頭辞より先にマッチするよう、できるだけ長いパスから試す（貪欲マッチ）。
 * パスらしくないトークンは事前に除外し、O(n²) 回のファイルシステム呼び出しを避ける。
 * いずれかのトークンを飛ばした（有効なパスでなかった）場合は `hadNonPathToken` を true にする。
 */
function extractPathsFromSegment(
  segment: string,
  isValidPath: (p: string) => boolean,
  hadNonPathToken: { value: boolean },
): string[] {
  const tokens = segment.split(/\s+/).filter(Boolean);
  const paths: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    // Short-circuit: once any token is flagged as non-path, the result will be null
    // 短絡評価: いずれかのトークンがパスでないと判定された時点で結果は null に決まるので打ち切る。
    if (hadNonPathToken.value) break;

    // Pre-filter: skip tokens that can't possibly be paths.
    // For single-token segments, let isValidPath decide (preserves
    // old behavior for bare filenames like README.md).
    //
    // 日本語
    // 事前絞り込み: パスであり得ないトークンは飛ばす。
    // トークンが 1 つだけの区間では isValidPath に判断を任せる
    // （README.md のような素のファイル名に対する従来の挙動を保つため）。
    if (tokens.length > 1 && !looksLikePath(tokens[i])) {
      hadNonPathToken.value = true;
      i++;
      continue;
    }
    let found = false;
    // Try longest-match-first so paths with spaces are tried before shorter
    // prefixes (e.g., "/tmp/a b.txt" before "/tmp/a").
    //
    // 日本語
    // 最長一致を先に試し、空白を含むパスを短い接頭辞より先に判定する
    // （例: "/tmp/a" より先に "/tmp/a b.txt" を試す）。
    for (let j = tokens.length; j >= i + 1; j--) {
      const candidate = tokens.slice(i, j).join(' ');
      let unquoted = candidate;
      const quoteMatch = unquoted.match(/^'(.*)'$/);
      if (quoteMatch) {
        unquoted = quoteMatch[1];
      }
      const unescaped = unescapePath(unquoted);
      if (isValidPath(unescaped)) {
        paths.push(`@${escapePath(unescaped)}`);
        i = j;
        found = true;
        break;
      }
    }
    if (!found) {
      // Token looked like a path but isn't valid — mark as non-path
      // パスらしく見えたが有効なパスではなかった — パス以外として記録する。
      hadNonPathToken.value = true;
      i++;
    }
  }
  return paths;
}

// 【補足】handleTextBufferInput() が必要とする TextBuffer の操作だけを Pick<> で抜き出した型。
// TextBuffer 全体ではなく最小限のインターフェースに依存させることで、別実装からも再利用しやすくする。
export type TextInputActions = Pick<
  TextBuffer,
  | 'insert'
  | 'newline'
  | 'move'
  | 'deleteWordLeft'
  | 'deleteWordRight'
  | 'backspace'
  | 'del'
  | 'undo'
  | 'redo'
>;

// 【補足】キー入力 1 件を、対応するバッファ操作（移動・削除・挿入・undo など）に振り分ける。
// Emacs/readline 風のキー（Ctrl+A/E/B/F/W/H/D、Alt+B/F/D）にも対応する。
// 上から順に if-else で判定するため、修飾キー付きの判定（例: Ctrl+Backspace）は通常の判定より前に置く必要がある。
// 最後の else では、Ctrl/Meta なしの印字可能な入力（Tab を除く）を文字として挿入する。
// TextBuffer.handleInput の実装（useTextBuffer 内）から呼ばれる。
// 【補足】Parameters<TextBuffer['handleInput']>[0] は「handleInput の第 1 引数の型」を取り出す型演算。
export function handleTextBufferInput(
  key: Parameters<TextBuffer['handleInput']>[0],
  {
    insert,
    newline,
    move,
    deleteWordLeft,
    deleteWordRight,
    backspace,
    del,
    undo,
    redo,
  }: TextInputActions,
): void {
  const { sequence: input } = key;

  if (key.paste) {
    // Do not do any other processing on pastes so ensure we handle them
    // before all other cases.
    //
    // 日本語
    // 貼り付けには他の処理を一切行わないので、ほかのどのケースよりも先に処理する。
    insert(input, { paste: key.paste });
    return;
  }

  if (
    key.name === 'return' ||
    input === '\r' ||
    input === '\n' ||
    input === '\\\r' // VSCode terminal represents shift + enter this way（VSCode のターミナルは Shift+Enter をこの形で送る）
  )
    newline();
  else if (key.name === 'left' && !key.meta && !key.ctrl) move('left');
  else if (key.ctrl && key.name === 'b') move('left');
  else if (key.name === 'right' && !key.meta && !key.ctrl) move('right');
  else if (key.ctrl && key.name === 'f') move('right');
  else if (key.name === 'up' && !key.shift) move('up');
  else if (key.name === 'down' && !key.shift) move('down');
  else if ((key.ctrl || key.meta) && key.name === 'left') move('wordLeft');
  else if (key.meta && key.name === 'b') move('wordLeft');
  else if ((key.ctrl || key.meta) && key.name === 'right') move('wordRight');
  else if (key.meta && key.name === 'd') deleteWordRight();
  else if (key.meta && key.name === 'f') move('wordRight');
  else if (key.name === 'home') move('home');
  else if (key.ctrl && key.name === 'a') move('home');
  else if (key.name === 'end') move('end');
  else if (key.ctrl && key.name === 'e') move('end');
  else if (key.ctrl && key.name === 'w') deleteWordLeft();
  else if (
    (key.meta || key.ctrl) &&
    (key.name === 'backspace' || input === '\x7f')
  )
    deleteWordLeft();
  else if ((key.meta || key.ctrl) && key.name === 'delete') deleteWordRight();
  else if (
    key.name === 'backspace' ||
    input === '\x7f' ||
    (key.ctrl && key.name === 'h')
  )
    backspace();
  else if (key.name === 'delete' || (key.ctrl && key.name === 'd')) del();
  else if (key.ctrl && !key.shift && key.name === 'z') undo();
  else if (key.ctrl && key.shift && key.name === 'z') redo();
  else if (
    input &&
    !key.ctrl &&
    !key.meta &&
    key.name !== 'tab' &&
    input !== '\t'
  ) {
    insert(input, { paste: key.paste });
  }
}

// 【補足】入力欄のテキスト編集状態を管理する React カスタムフック。InputPrompt.tsx などから
// `const buffer = useTextBuffer({ viewport, isValidPath, ... })` の形で使われ、TextBuffer
// （状態の読み取り値と操作関数のセット）を返す。
// - 引数の分割代入 `{ initialText = '', ... }` は既定値付きの名前付き引数のようなもの。
// - 初期状態は initialText / viewport から useMemo で 1 度だけ計算する（依存値が変わると再計算）。
export function useTextBuffer({
  initialText = '',
  initialCursorOffset = 0,
  viewport,
  stdin,
  setRawMode,
  onChange,
  isValidPath,
  shellModeActive = false,
  preferredEditor,
  pasteHistory,
}: UseTextBufferProps): TextBuffer {
  const initialState = useMemo((): TextBufferState => {
    const lines = initialText.split('\n');
    const [initialCursorRow, initialCursorCol] = calculateInitialCursorPosition(
      lines.length === 0 ? [''] : lines,
      initialCursorOffset,
    );
    const visualLayout = calculateLayout(
      lines.length === 0 ? [''] : lines,
      viewport.width,
    );
    return {
      lines: lines.length === 0 ? [''] : lines,
      cursorRow: initialCursorRow,
      cursorCol: initialCursorCol,
      preferredCol: null,
      undoStack: [],
      redoStack: [],
      clipboard: null,
      selectionAnchor: null,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
      visualLayout,
    };
  }, [initialText, initialCursorOffset, viewport.width, viewport.height]);

  // 【補足】useReducer を使わず、最新状態を stateRef（同期的に読める参照）に持ち、描画用に useState へも
  // 反映する二重管理にしている。こうすることで、同じイベント処理中に dispatch を連続で呼んでも
  // （例: insert 内のバックスペース混じりの入力）、各 dispatch が直前の結果を基に計算できる。
  const stateRef = useRef(initialState);
  const [state, setState] = useState(initialState);

  // 【補足】pasteHistory は毎回最新の値を ref に入れ、dispatch を再生成せずに参照できるようにする。
  const pasteHistoryRef = useRef(pasteHistory);
  pasteHistoryRef.current = pasteHistory;
  // 【補足】dispatch の流れ:
  //   1. 外部のペースト履歴を capture し、状態に添えてから reducer を実行（undo スナップショットに含めるため）。
  //   2. undo/redo で実際に復元が起きた場合は、復元後のペースト履歴を外部へ restore する。
  //   3. stateRef と React の state を更新して再描画させる。
  const dispatch = useCallback((action: TextBufferAction) => {
    const history = pasteHistoryRef.current;
    let before = stateRef.current;
    if (history) {
      before = { ...before, pasteHistory: new Map(history.capture()) };
    }
    const restoring =
      (action.type === 'undo' && before.undoStack.length > 0) ||
      (action.type === 'redo' && before.redoStack.length > 0);
    stateRef.current = textBufferReducer(before, action);
    if (restoring && history && stateRef.current.pasteHistory) {
      history.restore(new Map(stateRef.current.pasteHistory));
    }
    setState(stateRef.current);
  }, []);

  const {
    lines,
    cursorRow,
    cursorCol,
    preferredCol,
    selectionAnchor,
    visualLayout,
  } = state;

  const text = useMemo(() => lines.join('\n'), [lines]);

  const visualCursor = useMemo(
    () => calculateVisualCursorFromLayout(visualLayout, [cursorRow, cursorCol]),
    [visualLayout, cursorRow, cursorCol],
  );

  const { visualLines, visualToLogicalMap } = visualLayout;

  const [visualScrollRow, setVisualScrollRow] = useState<number>(0);

  useEffect(() => {
    // Keep change notification post-render: InputPrompt clears this buffer
    // before its synchronous submit callback consumes restored provenance.
    //
    // 日本語
    // 変更通知は描画後（useEffect 内）に行うこと: InputPrompt は、同期的な送信コールバックが
    // 復元された由来情報（provenance）を使うより前にこのバッファをクリアするため。
    // 【補足】dispatch 内で即座に onChange を呼ぶと、送信処理より先にクリア後の空文字が通知されて
    // しまう、という順序の問題を避けている【推測】。
    if (onChange) {
      onChange(text);
    }
  }, [text, onChange]);

  useEffect(() => {
    dispatch({
      type: 'set_viewport',
      payload: { width: viewport.width, height: viewport.height },
    });
  }, [dispatch, viewport.width, viewport.height]);

  // Update visual scroll (vertical)
  // 表示上のスクロール位置（縦方向）を更新する。
  // 【補足】カーソル行が表示範囲 [visualScrollRow, visualScrollRow + height) から外れたら、
  // カーソルが見える位置までスクロール開始行をずらす。
  useEffect(() => {
    const { height } = viewport;
    const totalVisualLines = visualLines.length;
    const maxScrollStart = Math.max(0, totalVisualLines - height);
    let newVisualScrollRow = visualScrollRow;

    if (visualCursor[0] < visualScrollRow) {
      newVisualScrollRow = visualCursor[0];
    } else if (visualCursor[0] >= visualScrollRow + height) {
      newVisualScrollRow = visualCursor[0] - height + 1;
    }

    // When the number of visual lines shrinks (e.g., after widening the viewport),
    // ensure scroll never starts beyond the last valid start so we can render a full window.
    //
    // 日本語
    // 表示行の数が減った場合（例: 表示幅を広げた後）でも、スクロール開始位置が有効な最後の開始位置を
    // 越えないようにし、表示領域いっぱいに描画できるようにする。
    newVisualScrollRow = clamp(newVisualScrollRow, 0, maxScrollStart);

    if (newVisualScrollRow !== visualScrollRow) {
      setVisualScrollRow(newVisualScrollRow);
    }
  }, [visualCursor, visualScrollRow, viewport, visualLines.length]);

  // 【補足】文字列の挿入。処理の流れ:
  //   1. 改行を含む貼り付け → ファイルパスの列挙なら @path に変換して一括挿入。
  //   2. 改行を含む通常入力 → そのまま挿入。
  //   3. 3 文字以上の貼り付け → ドラッグ&ドロップされたパスとみなせれば @path に変換（末尾に空白を付ける）。
  //   4. 残りは 1 コードポイントずつ見て、DEL（0x7F）はバックスペースとして処理し、それ以外はまとめて挿入する。
  // シェルモード（! で始まるシェルコマンド入力）中は @path 変換を行わない。
  const insert = useCallback(
    (ch: string, { paste = false }: { paste?: boolean } = {}): void => {
      // Handle pastes that contain newlines (e.g., file paths separated by newlines).
      // We need to process these before the newline check below, which would
      // otherwise cause an early return and skip the @-path detection.
      //
      // 日本語
      // 改行を含む貼り付け（例: 改行区切りのファイルパス）を処理する。
      // 下の改行チェックより先に処理する必要がある。そうしないとそこで早期 return され、
      // @ パスの検出が飛ばされてしまう。
      if (paste && /[\n\r]/.test(ch) && !shellModeActive) {
        const validPaths = tryExtractFilePaths(ch, isValidPath);
        if (validPaths) {
          ch = `${validPaths.join(' ')} `;
        }
        dispatch({ type: 'insert', payload: ch });
        return;
      }

      if (/[\n\r]/.test(ch)) {
        dispatch({ type: 'insert', payload: ch });
        return;
      }

      const minLengthToInferAsDragDrop = 3;
      if (
        paste &&
        ch.length >= minLengthToInferAsDragDrop &&
        !shellModeActive
      ) {
        const validPaths = tryExtractFilePaths(ch.trim(), isValidPath);
        if (validPaths) {
          ch = `${validPaths.join(' ')} `;
        }
      }

      let currentText = '';
      for (const char of toCodePoints(ch)) {
        if (char.codePointAt(0) === 127) {
          if (currentText.length > 0) {
            dispatch({ type: 'insert', payload: currentText });
            currentText = '';
          }
          dispatch({ type: 'backspace' });
        } else {
          currentText += char;
        }
      }
      if (currentText.length > 0) {
        dispatch({ type: 'insert', payload: currentText });
      }
    },
    [dispatch, isValidPath, shellModeActive],
  );

  const newline = useCallback((): void => {
    dispatch({ type: 'insert', payload: '\n' });
  }, [dispatch]);

  const backspace = useCallback((): void => {
    dispatch({ type: 'backspace' });
  }, [dispatch]);

  const del = useCallback((): void => {
    dispatch({ type: 'delete' });
  }, [dispatch]);

  const move = useCallback(
    (dir: Direction): void => {
      dispatch({ type: 'move', payload: { dir } });
    },
    [dispatch],
  );

  const undo = useCallback((): void => {
    dispatch({ type: 'undo' });
  }, [dispatch]);

  const redo = useCallback((): void => {
    dispatch({ type: 'redo' });
  }, [dispatch]);

  const setText = useCallback(
    (newText: string, options?: { clearUndoHistory?: boolean }): void => {
      dispatch({
        type: 'set_text',
        payload: newText,
        clearUndoHistory: options?.clearUndoHistory,
      });
    },
    [dispatch],
  );

  const deleteWordLeft = useCallback((): void => {
    dispatch({ type: 'delete_word_left' });
  }, [dispatch]);

  const deleteWordRight = useCallback((): void => {
    dispatch({ type: 'delete_word_right' });
  }, [dispatch]);

  const killLineRight = useCallback((): void => {
    dispatch({ type: 'kill_line_right' });
  }, [dispatch]);

  const killLineLeft = useCallback((): void => {
    dispatch({ type: 'kill_line_left' });
  }, [dispatch]);

  // Vim-specific operations
  // Vim 固有の操作。
  // 【補足】以下の vim* 関数は対応するアクションを dispatch するだけの薄いラッパー。
  // useCallback で関数の同一性を保ち、子コンポーネントや hooks/vim.ts の依存配列が無駄に変わらないようにしている。
  const vimDeleteWordForward = useCallback(
    (count: number): void => {
      dispatch({ type: 'vim_delete_word_forward', payload: { count } });
    },
    [dispatch],
  );

  const vimDeleteWordBackward = useCallback(
    (count: number): void => {
      dispatch({ type: 'vim_delete_word_backward', payload: { count } });
    },
    [dispatch],
  );

  const vimDeleteWordEnd = useCallback(
    (count: number): void => {
      dispatch({ type: 'vim_delete_word_end', payload: { count } });
    },
    [dispatch],
  );

  const vimChangeWordForward = useCallback(
    (count: number): void => {
      dispatch({ type: 'vim_change_word_forward', payload: { count } });
    },
    [dispatch],
  );

  const vimChangeWordBackward = useCallback(
    (count: number): void => {
      dispatch({ type: 'vim_change_word_backward', payload: { count } });
    },
    [dispatch],
  );

  const vimChangeWordEnd = useCallback(
    (count: number): void => {
      dispatch({ type: 'vim_change_word_end', payload: { count } });
    },
    [dispatch],
  );

  const vimDeleteLine = useCallback(
    (count: number): void => {
      dispatch({ type: 'vim_delete_line', payload: { count } });
    },
    [dispatch],
  );

  const vimChangeLine = useCallback(
    (count: number): void => {
      dispatch({ type: 'vim_change_line', payload: { count } });
    },
    [dispatch],
  );

  const vimDeleteToEndOfLine = useCallback((): void => {
    dispatch({ type: 'vim_delete_to_end_of_line' });
  }, [dispatch]);

  const vimChangeToEndOfLine = useCallback((): void => {
    dispatch({ type: 'vim_change_to_end_of_line' });
  }, [dispatch]);

  const vimChangeMovement = useCallback(
    (movement: 'h' | 'j' | 'k' | 'l', count: number): void => {
      dispatch({ type: 'vim_change_movement', payload: { movement, count } });
    },
    [dispatch],
  );

  const vimDeleteMovement = useCallback(
    (movement: 'h' | 'j' | 'k' | 'l', count: number): void => {
      dispatch({ type: 'vim_delete_movement', payload: { movement, count } });
    },
    [dispatch],
  );

  // New vim navigation and operation methods
  //
  // 日本語
  // 新たに加えた Vim の移動・編集操作。
  const vimMoveLeft = useCallback(
    (count: number): void => {
      dispatch({ type: 'vim_move_left', payload: { count } });
    },
    [dispatch],
  );

  const vimMoveRight = useCallback(
    (count: number): void => {
      dispatch({ type: 'vim_move_right', payload: { count } });
    },
    [dispatch],
  );

  const vimMoveUp = useCallback(
    (count: number): void => {
      dispatch({ type: 'vim_move_up', payload: { count } });
    },
    [dispatch],
  );

  const vimMoveDown = useCallback(
    (count: number): void => {
      dispatch({ type: 'vim_move_down', payload: { count } });
    },
    [dispatch],
  );

  const vimMoveWordForward = useCallback(
    (count: number): void => {
      dispatch({ type: 'vim_move_word_forward', payload: { count } });
    },
    [dispatch],
  );

  const vimMoveWordBackward = useCallback(
    (count: number): void => {
      dispatch({ type: 'vim_move_word_backward', payload: { count } });
    },
    [dispatch],
  );

  const vimMoveWordEnd = useCallback(
    (count: number): void => {
      dispatch({ type: 'vim_move_word_end', payload: { count } });
    },
    [dispatch],
  );

  const vimDeleteChar = useCallback(
    (count: number): void => {
      dispatch({ type: 'vim_delete_char', payload: { count } });
    },
    [dispatch],
  );

  const vimInsertAtCursor = useCallback((): void => {
    dispatch({ type: 'vim_insert_at_cursor' });
  }, [dispatch]);

  const vimAppendAtCursor = useCallback((): void => {
    dispatch({ type: 'vim_append_at_cursor' });
  }, [dispatch]);

  const vimOpenLineBelow = useCallback((): void => {
    dispatch({ type: 'vim_open_line_below' });
  }, [dispatch]);

  const vimOpenLineAbove = useCallback((): void => {
    dispatch({ type: 'vim_open_line_above' });
  }, [dispatch]);

  const vimAppendAtLineEnd = useCallback((): void => {
    dispatch({ type: 'vim_append_at_line_end' });
  }, [dispatch]);

  const vimInsertAtLineStart = useCallback((): void => {
    dispatch({ type: 'vim_insert_at_line_start' });
  }, [dispatch]);

  const vimMoveToLineStart = useCallback((): void => {
    dispatch({ type: 'vim_move_to_line_start' });
  }, [dispatch]);

  const vimMoveToLineEnd = useCallback((): void => {
    dispatch({ type: 'vim_move_to_line_end' });
  }, [dispatch]);

  const vimMoveToFirstNonWhitespace = useCallback((): void => {
    dispatch({ type: 'vim_move_to_first_nonwhitespace' });
  }, [dispatch]);

  const vimMoveToFirstLine = useCallback((): void => {
    dispatch({ type: 'vim_move_to_first_line' });
  }, [dispatch]);

  const vimMoveToLastLine = useCallback((): void => {
    dispatch({ type: 'vim_move_to_last_line' });
  }, [dispatch]);

  const vimMoveToLine = useCallback(
    (lineNumber: number): void => {
      dispatch({ type: 'vim_move_to_line', payload: { lineNumber } });
    },
    [dispatch],
  );

  const vimEscapeInsertMode = useCallback((): void => {
    dispatch({ type: 'vim_escape_insert_mode' });
  }, [dispatch]);

  // 【補足】現在の入力内容を外部エディタ（$EDITOR や設定された preferredEditor）で開き、
  // 保存後の内容でバッファを置き換える。処理の流れ:
  //   1. 端末の raw モード状態を覚えておき、起動直前に raw モードを解除＋プログラム状態（Ink の描画など）を解放する。
  //   2. editTextInExternalEditor は同期的にエディタの終了を待つ。
  //   3. 内容が変わっていれば、undo スナップショットを取ってから set_text（pushToUndo: false）で置換する。
  //      こうすると「外部エディタでの編集全体」が 1 回の undo で戻せる。
  //   4. 成否にかかわらず finally で状態を復元し、raw モードも元に戻す。
  const openInExternalEditor = useCallback(
    async (opts: { editor?: string } = {}): Promise<void> => {
      const wasRaw = stdin?.isRaw ?? false;
      try {
        const currentText = stateRef.current.lines.join('\n');
        const newText = editTextInExternalEditor(currentText, {
          editor: opts.editor,
          preferredEditor,
          beforeLaunch: () => {
            setRawMode?.(false);
            releaseProgramStatus();
          },
        });
        if (newText !== currentText) {
          dispatch({ type: 'create_undo_snapshot' });
          dispatch({ type: 'set_text', payload: newText, pushToUndo: false });
        }
      } catch (err) {
        debugLogger.error('[useTextBuffer] external editor error', err);
      } finally {
        restoreProgramStatus();
        try {
          if (wasRaw) setRawMode?.(true);
        } catch (rawErr) {
          debugLogger.error(
            '[useTextBuffer] failed to restore raw mode after external editor',
            rawErr,
          );
        }
      }
    },
    [dispatch, stdin, setRawMode, preferredEditor],
  );

  const handleInput = useCallback(
    (key: Parameters<TextBuffer['handleInput']>[0]): void => {
      handleTextBufferInput(key, {
        insert,
        newline,
        move,
        deleteWordLeft,
        deleteWordRight,
        backspace,
        del,
        undo,
        redo,
      });
    },
    [
      insert,
      newline,
      move,
      deleteWordLeft,
      deleteWordRight,
      backspace,
      del,
      undo,
      redo,
    ],
  );

  // 【補足】スクロール位置から画面に実際に描画する表示行だけを切り出す。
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
    [dispatch],
  );

  // 【補足】オフセット（テキスト先頭からのコードポイント位置）で範囲を指定して置換する。
  // 補完候補の確定（useCommandCompletion など）のように、文字列位置で範囲を持つ呼び出し側向け。
  const replaceRangeByOffset = useCallback(
    (startOffset: number, endOffset: number, replacementText: string): void => {
      const currentText = stateRef.current.lines.join('\n');
      const [startRow, startCol] = offsetToLogicalPos(currentText, startOffset);
      const [endRow, endCol] = offsetToLogicalPos(currentText, endOffset);
      replaceRange(startRow, startCol, endRow, endCol, replacementText);
    },
    [replaceRange],
  );

  const moveToOffset = useCallback(
    (offset: number): void => {
      dispatch({ type: 'move_to_offset', payload: { offset } });
    },
    [dispatch],
  );

  // Getters read from stateRef.current so event handlers (which may hold a stale
  // closure reference to this object) always see the latest state.
  //
  // 日本語
  // ゲッターは stateRef.current から読む。これにより、このオブジェクトへの古いクロージャ参照を
  // 保持しているかもしれないイベントハンドラーでも、常に最新の状態を参照できる。
  // 【補足】lines / text / cursor を get アクセサにしているのはこのため。逆に preferredCol などは
  // 通常のプロパティで、useMemo が再生成された時点の値になる。
  const returnValue: TextBuffer = useMemo(
    () => ({
      get lines() {
        return stateRef.current.lines;
      },
      get text() {
        return stateRef.current.lines.join('\n');
      },
      get cursor(): [number, number] {
        return [stateRef.current.cursorRow, stateRef.current.cursorCol];
      },
      preferredCol,
      selectionAnchor,

      allVisualLines: visualLines,
      viewportVisualLines: renderedVisualLines,
      visualCursor,
      visualScrollRow,
      visualToLogicalMap,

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
      deleteWordLeft,
      deleteWordRight,

      killLineRight,
      killLineLeft,
      handleInput,
      openInExternalEditor,
      // Vim-specific operations
      // Vim 固有の操作。
      vimDeleteWordForward,
      vimDeleteWordBackward,
      vimDeleteWordEnd,
      vimChangeWordForward,
      vimChangeWordBackward,
      vimChangeWordEnd,
      vimDeleteLine,
      vimChangeLine,
      vimDeleteToEndOfLine,
      vimChangeToEndOfLine,
      vimChangeMovement,
      vimDeleteMovement,
      vimMoveLeft,
      vimMoveRight,
      vimMoveUp,
      vimMoveDown,
      vimMoveWordForward,
      vimMoveWordBackward,
      vimMoveWordEnd,
      vimDeleteChar,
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
    }),
    [
      preferredCol,
      selectionAnchor,
      visualLines,
      renderedVisualLines,
      visualCursor,
      visualScrollRow,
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
      deleteWordLeft,
      deleteWordRight,
      killLineRight,
      killLineLeft,
      handleInput,
      openInExternalEditor,
      vimDeleteWordForward,
      vimDeleteWordBackward,
      vimDeleteWordEnd,
      vimChangeWordForward,
      vimChangeWordBackward,
      vimChangeWordEnd,
      vimDeleteLine,
      vimChangeLine,
      vimDeleteToEndOfLine,
      vimChangeToEndOfLine,
      vimChangeMovement,
      vimDeleteMovement,
      vimMoveLeft,
      vimMoveRight,
      vimMoveUp,
      vimMoveDown,
      vimMoveWordForward,
      vimMoveWordBackward,
      vimMoveWordEnd,
      vimDeleteChar,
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
      visualToLogicalMap,
    ],
  );
  return returnValue;
}

// 【補足】useTextBuffer() が返すオブジェクトの公開インターフェース。InputPrompt.tsx・hooks/vim.ts・
// 各種補完フックなど、入力欄を扱うコードはこの型を通してバッファを読み書きする。
export interface TextBuffer {
  // State
  // 状態
  lines: string[]; // Logical lines（論理行の配列）
  text: string;
  cursor: [number, number]; // Logical cursor [row, col]（論理カーソル [行, 列]）
  /**
   * When the user moves the caret vertically we try to keep their original
   * horizontal column even when passing through shorter lines.  We remember
   * that *preferred* column in this field while the user is still travelling
   * vertically.  Any explicit horizontal movement resets the preference.
   *
   * 日本語
   * ユーザーがキャレット（カーソル）を上下に動かすとき、短い行を通過しても元の横位置（列）を
   * 保とうとする。上下移動が続いている間、その「希望する」列をこのフィールドに記憶しておく。
   * 明示的に左右へ移動すると、この希望列はリセットされる。
   */
  preferredCol: number | null; // Preferred visual column（希望する表示列）
  selectionAnchor: [number, number] | null; // Logical selection anchor（論理座標での選択範囲の起点）

  // Visual state (handles wrapping)
  // 表示上の状態（折り返しを扱う）
  allVisualLines: string[]; // All visual lines for the current text and viewport width.（現在の本文を現在の表示幅で折り返したすべての行。）
  viewportVisualLines: string[]; // The subset of visual lines to be rendered based on visualScrollRow and viewport.height（visualScrollRow と viewport.height に従い、表示行のうち描画する部分を取り出したもの。）
  visualCursor: [number, number]; // Visual cursor [row, col] relative to the start of all visualLines（visualLines 全体の先頭を基準とした表示カーソルの位置 [row, col] です。）
  visualScrollRow: number; // Scroll position for visual lines (index of the first visible visual line)（スクロール後、画面の先頭に表示する表示行のインデックス。）
  /**
   * For each visual line (by absolute index in allVisualLines) provides a tuple
   * [logicalLineIndex, startColInLogical] that maps where that visual line
   * begins within the logical buffer. Indices are code-point based.
   *
   * 日本語
   * allVisualLines 内の絶対インデックスで指定した各表示行について、開始位置を論理バッファー上の [logicalLineIndex, startColInLogical] で表します。位置はコードポイント単位です。
   */
  visualToLogicalMap: Array<[number, number]>;

  // Actions
  // 操作（アクション）

  /**
   * Replaces the entire buffer content with the provided text.
   * The operation is undoable unless `clearUndoHistory` is set.
   *
   * 日本語
   * バッファの内容全体を、渡されたテキストで置き換える。
   * `clearUndoHistory` を指定しない限り、この操作は undo できる。
   */
  setText: (text: string, options?: { clearUndoHistory?: boolean }) => void;
  /**
   * Insert a single character or string without newlines.
   *
   * 日本語
   * 改行を含まない文字または文字列を挿入する。
   * 【注意: 実装との差異】実際の insert 実装（useTextBuffer 内）は改行を含む文字列も受け付け、
   * 行を分割して挿入する（貼り付け時など）。opts.paste が true なら @ パス変換の対象にもなる。
   */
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
   * 日本語
   * 指定範囲のテキストを新しいテキストで置き換える。
   * 1 行内の範囲にも、複数行にまたがる範囲にも対応する。
   * 【注意: 実装との差異】@returns には「変更したら true」とあるが、実際の型・実装は void で何も返さない。
   * 【補足】undo スナップショットを取ってから replaceRangeInternal を適用する（reducer の 'replace_range'）。
   *
   * @param startRow The starting row index (inclusive).（開始行。範囲に含む）
   * @param startCol The starting column index (inclusive, code-point based).（開始列。範囲に含む。コードポイント単位）
   * @param endRow The ending row index (inclusive).（終了行。範囲に含む）
   * @param endCol The ending column index (exclusive, code-point based).（終了列。範囲に含まない。コードポイント単位）
   * @param text The new text to insert.（挿入する新しいテキスト）
   * @returns True if the buffer was modified, false otherwise.（バッファが変更されたら true、そうでなければ false）
   */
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
   *
   * 日本語
   * キャレットの「左」にある単語を削除する。一般的なエディタや端末の Ctrl/Alt+Backspace と同じ動作。
   * キャレット直前にある空白と単語の文字の「両方」を削除する。キャレットがすでに列 0 なら何もしない。
   * 【注意: 実装との差異】applyWordDeletion の実装では、列 0 でも先頭行でなければ
   * バックスペースと同様に前の行と結合する。何もしないのは先頭行の列 0 のときだけ。
   */
  deleteWordLeft: () => void;
  /**
   * Delete the word to the *right* of the caret, akin to many editors'
   * Ctrl/Alt+Delete shortcut.  Removes any whitespace/punctuation that
   * follows the caret and the next contiguous run of word characters.
   *
   * 日本語
   * キャレットの「右」にある単語を削除する。多くのエディタの Ctrl/Alt+Delete と同様。
   * キャレットに続く空白・記号と、その次に連続する単語の文字を削除する。
   * 【補足】行末では次の行と結合する。
   */
  deleteWordRight: () => void;

  /**
   * Deletes text from the cursor to the end of the current line.
   *
   * 日本語
   * カーソルから現在の行の末尾までを削除する。
   */
  killLineRight: () => void;
  /**
   * Deletes text from the start of the current line to the cursor.
   *
   * 日本語
   * 現在の行の先頭からカーソルまでを削除する。
   */
  killLineLeft: () => void;
  /**
   * High level "handleInput" – receives what Ink gives us.
   *
   * 日本語
   * Ink が渡す入力をまとめて受け取る handleInput。
   */
  handleInput: (key: {
    name: string;
    ctrl: boolean;
    meta: boolean;
    shift: boolean;
    paste: boolean;
    sequence: string;
  }) => void;
  /**
   * Opens the current buffer contents in an external editor.  Resolution
   * order: `/editor` preference → `$VISUAL` → `$EDITOR` → platform default (`vi` on Unix, `notepad` on Windows).
   *
   * The undo snapshot is created *after* the editor exits and only when
   * the content actually changed, so one `undo()` reverts the entire edit.
   *
   * Uses the synchronous spawn API so the calling process blocks until the
   * editor closes, mirroring Git's behaviour.
   *
   * 日本語
   * 現在のバッファの内容を外部エディタで開く。エディタの決定順は
   * `/editor` の設定 → `$VISUAL` → `$EDITOR` → プラットフォームの既定（Unix は `vi`、Windows は `notepad`）。
   *
   * undo スナップショットはエディタ終了「後」に、内容が実際に変わった場合にだけ作る。
   * そのため `undo()` 1 回で編集全体を元に戻せる。
   *
   * 同期的な spawn API を使うので、エディタを閉じるまで呼び出し元プロセスはブロックされる（Git と同じ挙動）。
   */
  openInExternalEditor: (opts?: { editor?: string }) => Promise<void>;

  // 【補足】オフセット（テキスト先頭からのコードポイント位置）で範囲を指定して置換する。
  replaceRangeByOffset: (
    startOffset: number,
    endOffset: number,
    replacementText: string,
  ) => void;
  // 【補足】オフセット位置へカーソルを移動する。TypeScript ではこの「メソッド記法」も
  // 上の「プロパティ: 関数型」記法もほぼ同じ意味で使える。
  moveToOffset(offset: number): void;

  // Vim-specific operations
  // Vim 固有の操作（呼び出し元は主に packages/cli/src/ui/hooks/vim.ts）。
  /**
   * Delete N words forward from cursor position (vim 'dw' command)
   *
   * 日本語
   * カーソルから先へ N 単語分を削除する（Vim の dw）。
   */
  vimDeleteWordForward: (count: number) => void;
  /**
   * Delete N words backward from cursor position (vim 'db' command)
   *
   * 日本語
   * カーソルから手前へ N 単語分を削除する（Vim の db）。
   */
  vimDeleteWordBackward: (count: number) => void;
  /**
   * Delete to end of N words from cursor position (vim 'de' command)
   *
   * 日本語
   * カーソルから N 番目の単語の末尾までを削除する（Vim の de）。
   */
  vimDeleteWordEnd: (count: number) => void;
  /**
   * Change N words forward from cursor position (vim 'cw' command)
   *
   * 日本語
   * カーソルから先へ N 単語分を変更する（Vim の cw）。
   */
  vimChangeWordForward: (count: number) => void;
  /**
   * Change N words backward from cursor position (vim 'cb' command)
   *
   * 日本語
   * カーソルから手前へ N 単語分を変更する（Vim の cb）。
   */
  vimChangeWordBackward: (count: number) => void;
  /**
   * Change to end of N words from cursor position (vim 'ce' command)
   *
   * 日本語
   * カーソルから N 番目の単語の末尾までを変更する（Vim の ce）。
   */
  vimChangeWordEnd: (count: number) => void;
  /**
   * Delete N lines from cursor position (vim 'dd' command)
   *
   * 日本語
   * 現在の行から N 行を削除する（Vim の dd）。
   */
  vimDeleteLine: (count: number) => void;
  /**
   * Change N lines from cursor position (vim 'cc' command)
   *
   * 日本語
   * 現在の行から N 行を変更する（Vim の cc）。
   */
  vimChangeLine: (count: number) => void;
  /**
   * Delete from cursor to end of line (vim 'D' command)
   *
   * 日本語
   * カーソルから行末までを削除する（Vim の D）。
   */
  vimDeleteToEndOfLine: () => void;
  /**
   * Change from cursor to end of line (vim 'C' command)
   *
   * 日本語
   * カーソルから行末までを変更する（Vim の C）。
   */
  vimChangeToEndOfLine: () => void;
  /**
   * Change movement operations (vim 'ch', 'cj', 'ck', 'cl' commands)
   *
   * 日本語
   * カーソルの移動方向に応じた範囲を変更する（Vim の ch、cj、ck、cl）。
   */
  vimChangeMovement: (movement: 'h' | 'j' | 'k' | 'l', count: number) => void;
  /**
   * Delete movement operations (vim 'dh', 'dj', 'dk', 'dl' commands)
   *
   * 日本語
   * カーソルの移動方向に応じた範囲を削除する（Vim の dh、dj、dk、dl）。
   */
  vimDeleteMovement: (movement: 'h' | 'j' | 'k' | 'l', count: number) => void;
  /**
   * Move cursor left N times (vim 'h' command)
   *
   * 日本語
   * カーソルを左へ N 回移動する（Vim の h）。
   */
  vimMoveLeft: (count: number) => void;
  /**
   * Move cursor right N times (vim 'l' command)
   *
   * 日本語
   * カーソルを右へ N 回移動する（Vim の l）。
   */
  vimMoveRight: (count: number) => void;
  /**
   * Move cursor up N times (vim 'k' command)
   *
   * 日本語
   * カーソルを上へ N 回移動する（Vim の k）。
   */
  vimMoveUp: (count: number) => void;
  /**
   * Move cursor down N times (vim 'j' command)
   *
   * 日本語
   * カーソルを下へ N 回移動する（Vim の j）。
   */
  vimMoveDown: (count: number) => void;
  /**
   * Move cursor forward N words (vim 'w' command)
   *
   * 日本語
   * カーソルを N 単語分先へ移動する（Vim の w）。
   */
  vimMoveWordForward: (count: number) => void;
  /**
   * Move cursor backward N words (vim 'b' command)
   *
   * 日本語
   * カーソルを N 単語分手前へ移動する（Vim の b）。
   */
  vimMoveWordBackward: (count: number) => void;
  /**
   * Move cursor to end of Nth word (vim 'e' command)
   *
   * 日本語
   * カーソルを N 番目の単語の末尾へ移動する（Vim の e）。
   */
  vimMoveWordEnd: (count: number) => void;
  /**
   * Delete N characters at cursor (vim 'x' command)
   *
   * 日本語
   * カーソル位置から N 文字を削除する（Vim の x）。
   */
  vimDeleteChar: (count: number) => void;
  /**
   * Enter insert mode at cursor (vim 'i' command)
   *
   * 日本語
   * カーソル位置で挿入モードに入る（Vim の i）。
   */
  vimInsertAtCursor: () => void;
  /**
   * Enter insert mode after cursor (vim 'a' command)
   *
   * 日本語
   * カーソルの直後で挿入モードに入る（Vim の a）。
   */
  vimAppendAtCursor: () => void;
  /**
   * Open new line below and enter insert mode (vim 'o' command)
   *
   * 日本語
   * 下に新しい行を開いて挿入モードに入る（Vim の o）。
   */
  vimOpenLineBelow: () => void;
  /**
   * Open new line above and enter insert mode (vim 'O' command)
   *
   * 日本語
   * 上に新しい行を開いて挿入モードに入る（Vim の O）。
   */
  vimOpenLineAbove: () => void;
  /**
   * Move to end of line and enter insert mode (vim 'A' command)
   *
   * 日本語
   * 行末に移動して挿入モードに入る（Vim の A）。
   */
  vimAppendAtLineEnd: () => void;
  /**
   * Move to first non-whitespace and enter insert mode (vim 'I' command)
   *
   * 日本語
   * 行頭側の最初の空白以外の文字に移動して挿入モードに入る（Vim の I）。
   */
  vimInsertAtLineStart: () => void;
  /**
   * Move cursor to beginning of line (vim '0' command)
   *
   * 日本語
   * カーソルを行頭へ移動する（Vim の 0）。
   */
  vimMoveToLineStart: () => void;
  /**
   * Move cursor to end of line (vim '$' command)
   *
   * 日本語
   * カーソルを行末へ移動する（Vim の $）。
   */
  vimMoveToLineEnd: () => void;
  /**
   * Move cursor to first non-whitespace character (vim '^' command)
   *
   * 日本語
   * カーソルを行頭側の最初の空白以外の文字へ移動する（Vim の ^）。
   */
  vimMoveToFirstNonWhitespace: () => void;
  /**
   * Move cursor to first line (vim 'gg' command)
   *
   * 日本語
   * カーソルを先頭行へ移動する（Vim の gg）。
   */
  vimMoveToFirstLine: () => void;
  /**
   * Move cursor to last line (vim 'G' command)
   *
   * 日本語
   * カーソルを最終行へ移動する（Vim の G）。
   */
  vimMoveToLastLine: () => void;
  /**
   * Move cursor to specific line number (vim '[N]G' command)
   *
   * 日本語
   * カーソルを指定した行番号へ移動する（Vim の [N]G）。
   */
  vimMoveToLine: (lineNumber: number) => void;
  /**
   * Handle escape from insert mode (moves cursor left if not at line start)
   *
   * 日本語
   * Esc で挿入モードを抜ける。行頭以外ではカーソルを左へ移動する。
   */
  vimEscapeInsertMode: () => void;
}
