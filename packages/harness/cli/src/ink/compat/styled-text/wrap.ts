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

// 日本語（上のヘッダーコメントの訳）
// 書式付きテキストの折り返し処理。
// @jrichman/ink@6.6.7 の build/text-wrap.js を単独の TypeScript に移植したもの
// （元のライセンスは MIT。全文は packages/cli/src/ink/LICENSE を参照）。
// 公開シンボル: wrapStyledChars — StyledLine を指定の列数に収まるようソフト折り返しする。
//
// 【補足】このファイルの役割:
// 書式（色・太字など）を保ったまま、1 つの StyledLine を表示幅 columns 以内の複数行に分割する。
// ANSI 文字列のまま折り返すとエスケープコードが行をまたいで壊れるため、
// 先に StyledLine（styled-line.ts）へ変換してから文字単位で分割している。
// compat/styled-text.ts から再エクスポートされ、src/ui/utils/TableRenderer.tsx が
// 表のセル内テキストの折り返しに使う。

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
// line を表示幅 columns 列に収まるようソフト折り返しする。
// 規則:
// - 改行文字は無条件に行を区切る。
// - 折り返しの原因となった空白は捨てる（新しい行の先頭にある空白は残す）。
// - columns より長い単語は 1 文字ずつ強制的に折り返す（ハード折り返し）。
// 戻り値は出力行ごとの StyledLine の配列。
//
// 【補足】処理の流れ:
// 1. i から次の「単語（空白・改行以外の連続）」または「空白 1 つ」を [i, j) として切り出し、幅を測る。
// 2. 現在行に収まらなければ行を確定（末尾空白は削る）し、同じ語を次の行で再評価する（continue）。
// 3. 空の行にも収まらない長い単語は、列幅ごとに分割して行を積む。
// isAtStartOfLogicalLine は「改行直後でまだ単語を置いていない」状態を表し、
// インデント用の先頭空白を折り返し時に捨てないために使う。
// 幅は charWidth() で全角 2 / 半角 1 として数える（表示列数であり書記素数ではない点に注意）。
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

  // 【補足】残りを最終行として追加する。空の入力でも必ず 1 行（空行）を返すよう rows.length === 0 も見る。
  if (currentRowStart < line.length || rows.length === 0) {
    rows.push(line.slice(currentRowStart));
  }

  return rows;
};
