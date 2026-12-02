/**
 * Styled-text wrapping utilities.
 *
 * Ported from @jrichman/ink@6.6.7 build/text-wrap.js to standalone TypeScript.
 * Origin licence: MIT (Copyright (c) Vadym Demedes <vadimdemedes@hey.com>)
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 *
 * Exported symbol:
 *   wrapStyledChars – soft-wrap a StyledLine to fit within a column budget
 */

import { StyledLine } from './styled-line.js';
import { FULL_WIDTH_MASK } from './ansi-constants.js';

/**
 * Return the visible column width of the character at position `i` inside `line`.
 * Avoids a re-parse of the grapheme cluster by reading the FULL_WIDTH_MASK bit
 * that was already baked in during tokenisation.
 */
// line 内の位置 i にある文字の表示幅を列数で返す。
// トークン化済みの FULL_WIDTH_MASK ビットを読むので、書記素クラスタを解析し直さずに済む。
function charWidth(line: StyledLine, i: number): number {
  return (line.getFormatFlags(i) & FULL_WIDTH_MASK) !== 0 ? 2 : 1;
}

// ── Word-wrap ─────────────────────────────────────────────────────────────────
// 単語単位の折り返し。

/**
 * Soft-wrap `line` to fit within `columns` visible columns.
 *
 * Rules:
 * - Newline characters produce an unconditional line break.
 * - Spaces that cause a wrap are dropped (leading spaces on new rows are kept).
 * - Words longer than `columns` are hard-wrapped character-by-character.
 *
 * Returns an array of StyledLines (one per output row).
 */
// 規則
export const wrapStyledChars = (
  line: StyledLine,
  columns: number,
): StyledLine[] => {
  const rows: StyledLine[] = [];
  let currentRowStart = 0;
  let currentRowWidth = 0;
  let isAtStartOfLogicalLine = true;
  let i = 0;

  while (i < line.length) {
    const firstVal = line.getValue(i);

    // ── Explicit newline ──────────────────────────────────────────────────────
    // 明示的な改行。
    if (firstVal === '\n') {
      rows.push(line.slice(currentRowStart, i));
      currentRowStart = i + 1;
      currentRowWidth = 0;
      isAtStartOfLogicalLine = true;
      i++;
      continue;
    }

    // ── Measure the next word (or single space) ───────────────────────────────
    // 次の単語または単独の空白の幅を測る。
    let j = i;
    let wordWidth = 0;

    if (firstVal === ' ') {
      wordWidth = charWidth(line, i);
      j = i + 1;
    } else {
      while (
        j < line.length &&
        line.getValue(j) !== ' ' &&
        line.getValue(j) !== '\n'
      ) {
        wordWidth += charWidth(line, j);
        j++;
      }
    }

    // ── Word/space is [i, j) ──────────────────────────────────────────────────
    // 単語または空白の範囲は i 以上 j 未満。
    if (currentRowWidth + wordWidth > columns && currentRowWidth > 0) {
      if (firstVal === ' ' && !isAtStartOfLogicalLine) {
        // Drop a wrapping space
        // 折り返し位置の空白を取り除く。
        i = j;
        continue;
      }
      // Finish the current row (trimming trailing spaces first)
      // 末尾の空白を取り除いて現在の行を確定する。
      let trimEnd = i;
      while (trimEnd > currentRowStart && line.getValue(trimEnd - 1) === ' ')
        trimEnd--;
      rows.push(line.slice(currentRowStart, trimEnd));
      currentRowStart = i;
      currentRowWidth = 0;
      continue;
    }

    if (currentRowWidth === 0 && wordWidth > columns) {
      // ── Hard-wrap an overlong word ────────────────────────────────────────
      // 長すぎる単語は途中で強制的に折り返す。
      let k = i;
      let chunkWidth = 0;
      while (k < j) {
        const cw = charWidth(line, k);
        if (chunkWidth + cw > columns && chunkWidth > 0) {
          rows.push(line.slice(currentRowStart, k));
          currentRowStart = k;
          chunkWidth = 0;
        }
        chunkWidth += cw;
        k++;
      }
      currentRowWidth = chunkWidth;
      i = j;
      isAtStartOfLogicalLine = false;
    } else {
      // ── Word fits on current row ──────────────────────────────────────────
      // 単語が現在の行に収まる。
      currentRowWidth += wordWidth;
      i = j;
      if (firstVal !== ' ') isAtStartOfLogicalLine = false;
    }
  }

  if (currentRowStart < line.length || rows.length === 0) {
    rows.push(line.slice(currentRowStart));
  }

  return rows;
};
