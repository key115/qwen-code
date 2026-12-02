/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pure helper for mapping a click inside the prompt input — a visual line
 * (absolute index into the buffer's visual lines) and a visual column (terminal
 * cells from the start of the text) — onto a logical cursor offset in the text
 * buffer. The DOM measurement that produces the visual row/col lives in the
 * component that owns the input box.
 */

// 日本語（上のヘッダー内の説明の訳）
// プロンプト入力欄の中でのクリック — 表示行（バッファの表示行配列への絶対インデックス）と
// 表示列（テキスト先頭からの端末セル数）— を、テキストバッファ内の論理的なカーソル位置（オフセット）に
// 対応付ける純粋なヘルパー。表示行/列を求める DOM 計測は、入力欄を持つコンポーネント側にある。
// 【補足】呼び出し元: packages/cli/src/ui/components/shared/TextInputMouseController.tsx。
// 「表示行（visual line）」は端末幅で折り返した後の行、「論理行（logical line）」は改行で区切った行。

import { toCodePoints, cpLen, getCachedStringWidth } from './textUtils.js';
import { logicalPosToOffset } from '../components/shared/text-buffer.js';

/** The slice of TextBuffer state this helper reads. （このヘルパーが読む TextBuffer の状態の一部） */
export interface ClickableBufferState {
  /** All visual (wrapped) lines for the current text + width. （現在のテキストと幅での、すべての表示（折り返し後の）行） */
  allVisualLines: string[];
  /**
   * For each visual line, `[logicalLineIndex, startColInLogicalLine]` in code
   * points — where that visual line begins within its logical line.
   *
   * 日本語
   * 各表示行について、コードポイント単位の `[論理行の番号, 論理行内での開始列]` —
   * その表示行が論理行のどこから始まるか。
   */
  visualToLogicalMap: Array<[number, number]>;
  /** Logical lines (newline-split). （論理行。改行で分割したもの） */
  lines: string[];
}

/**
 * Convert a click at `absoluteVisualRow` (index into allVisualLines) and
 * `clickVisualCol` (terminal cells from the start of the text, with the prefix
 * already excluded) into a logical cursor offset, or null if the row maps to no
 * line.
 *
 * Walks code points accumulating display width so wide characters (CJK, emoji)
 * map correctly, landing the cursor on the character boundary the click falls
 * within. The resulting column is clamped to the logical line length.
 *
 * 日本語
 * `absoluteVisualRow`（allVisualLines へのインデックス）と `clickVisualCol`（テキスト先頭からの端末セル数。
 * プロンプト記号等の前置部分は除外済み）でのクリックを論理的なカーソルオフセットに変換する。
 * その行がどの行にも対応しなければ null。
 *
 * コードポイントを順に辿りながら表示幅を積算するので、幅の広い文字（CJK、絵文字）も正しく対応し、
 * カーソルはクリックが含まれる文字の境界に置かれる。結果の列は論理行の長さで頭打ちにする。
 */
export function visualClickToOffset(
  buffer: ClickableBufferState,
  absoluteVisualRow: number,
  clickVisualCol: number,
): number | null {
  const mapping = buffer.visualToLogicalMap[absoluteVisualRow];
  if (!mapping) return null;
  const [logicalLineIndex, startColInLogical] = mapping;

  const visualLineText = buffer.allVisualLines[absoluteVisualRow] ?? '';
  const chars = toCodePoints(visualLineText);

  let accumulatedWidth = 0;
  let codePointIndex = 0;
  for (let i = 0; i < chars.length; i++) {
    const charWidth = getCachedStringWidth(chars[i]!);
    if (charWidth <= 0) {
      // Zero-width code points (combining marks, ZWJ) occupy no terminal cell
      // and stay attached to the preceding glyph. Advance past them without
      // consuming a column, so a click lands after the full grapheme rather
      // than between a base character and its combining mark.
      //
      // 日本語
      // 幅ゼロのコードポイント（結合文字、ZWJ）は端末のセルを占めず、直前の字形に付属する。
      // 列を消費せずに読み飛ばすことで、クリックが基底文字とその結合文字の間ではなく、
      // 書記素（grapheme）全体の後ろに着地するようにする。
      codePointIndex = i + 1;
      continue;
    }
    if (accumulatedWidth + charWidth > clickVisualCol) {
      // The click falls within this character's cells. For wide glyphs (CJK,
      // emoji) snap to whichever side of the midpoint the click lands on, so
      // clicking the right half places the cursor after the character. The
      // midpoint is `ceil(charWidth / 2)` cells in: a 1-cell character always
      // resolves to its left boundary (cell offset 0 < 1), while the right
      // cell of a 2-cell character resolves to the right boundary (offset
      // 1 >= 1).
      //
      // 日本語
      // クリックはこの文字のセル内に落ちた。幅の広い字形（CJK、絵文字）では、クリックが中点の
      // どちら側かに応じて寄せるので、右半分をクリックするとカーソルは文字の後ろに置かれる。
      // 中点は `ceil(charWidth / 2)` セル目: 1 セルの文字は常に左境界（セル内オフセット 0 < 1）に、
      // 2 セルの文字の右セルは右境界（オフセット 1 >= 1）に解決される。
      const offsetWithinChar = clickVisualCol - accumulatedWidth;
      if (offsetWithinChar >= Math.ceil(charWidth / 2)) {
        // Snapped past this glyph — also step over any following zero-width
        // marks (combining accents, ZWJ) so the cursor lands after the full
        // grapheme rather than between the base char and its mark.
        // この字形の後ろに寄せた場合 — 続く幅ゼロの記号（結合アクセント、ZWJ）も読み飛ばし、
        // カーソルが基底文字とその記号の間ではなく、書記素全体の後ろに着地するようにする。
        codePointIndex = i + 1;
        while (
          codePointIndex < chars.length &&
          getCachedStringWidth(chars[codePointIndex]!) <= 0
        ) {
          codePointIndex++;
        }
      } else {
        codePointIndex = i;
      }
      break;
    }
    accumulatedWidth += charWidth;
    codePointIndex = i + 1;
  }

  const logicalCol = startColInLogical + codePointIndex;
  const lineLength = cpLen(buffer.lines[logicalLineIndex] ?? '');
  return logicalPosToOffset(
    buffer.lines,
    logicalLineIndex,
    Math.min(logicalCol, lineLength),
  );
}
