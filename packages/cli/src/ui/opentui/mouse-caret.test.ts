/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mouse-caret.ts（実体は utils/input-mouse.ts の再エクスポート）の
// visualClickToOffset() のテスト。入力欄をマウスでクリックした「見た目上の行・列（セル）」を、
// テキスト全体の何文字目にキャレットを置くか（オフセット）に変換する処理を検証する。
// ターミナルでは全角文字が 2 セル、結合文字（アクセント記号など）が 0 セルなので、
// 「セル位置 ≠ 文字位置」になる。そのずれを正しく扱えるかが主な検証観点。

import { describe, it, expect } from 'vitest';
import {
  visualClickToOffset,
  type ClickableBufferState,
} from './mouse-caret.js';

// 【補足】テスト用の入力バッファ状態を作るヘルパー。
// - lines: 論理行（改行で区切られた実際の行）
// - allVisualLines: 折り返し後の見た目上の行（省略時は論理行と同じ＝折り返しなし）
// - visualToLogicalMap: 見た目の行 i → [論理行番号, その論理行内の開始文字位置]
function buffer(
  lines: string[],
  allVisualLines?: string[],
  visualToLogicalMap?: Array<[number, number]>,
): ClickableBufferState {
  return {
    lines,
    allVisualLines: allVisualLines ?? lines,
    visualToLogicalMap: visualToLogicalMap ?? lines.map((_, i) => [i, 0]),
  };
}

// 【補足】ASCII（1 文字 = 1 セル）の基本ケース。Ink 版 input-mouse と同じ結果になることを確認。
describe('mouse-caret: ASCII click-to-offset (input-mouse parity)', () => {
  it('maps each cell to its left boundary', () => {
    const b = buffer(['hello']);
    expect(visualClickToOffset(b, 0, 0)).toBe(0);
    expect(visualClickToOffset(b, 0, 1)).toBe(1);
    expect(visualClickToOffset(b, 0, 4)).toBe(4);
  });

  // 【補足】行末より右をクリックしたら行末（文字数）に丸める。
  it('clicks at/past the end clamp to the line length', () => {
    const b = buffer(['hello']);
    expect(visualClickToOffset(b, 0, 5)).toBe(5);
    expect(visualClickToOffset(b, 0, 99)).toBe(5);
  });

  // 【補足】存在しない見た目行をクリックした場合は null（キャレットを動かさない）。
  it('returns null for a visual row that maps to nothing', () => {
    const b = buffer(['hello']);
    expect(visualClickToOffset(b, 1, 0)).toBeNull();
    expect(visualClickToOffset(b, 9, 0)).toBeNull();
  });

  it('empty line always resolves to its (empty) start', () => {
    expect(visualClickToOffset(buffer(['']), 0, 0)).toBe(0);
    expect(visualClickToOffset(buffer(['']), 0, 5)).toBe(0);
  });
});

// 【補足】全角文字（2 セル幅）は、左半分クリックなら文字の前、右半分なら文字の後ろにキャレットを
// 吸着（snap）させる。一般的なテキストエディタと同じ感覚にするため。
describe('mouse-caret: wide-character midpoint snap', () => {
  // '你好' — two glyphs, two cells each (total width 4).
  // '你好' — 2 文字で、それぞれ 2 セル幅（合計幅 4）。
  const b = buffer(['你好']);

  it('left half of a wide glyph snaps before it', () => {
    expect(visualClickToOffset(b, 0, 0)).toBe(0); // left cell of 你 （你 の左セル）
    expect(visualClickToOffset(b, 0, 2)).toBe(1); // left cell of 好 （好 の左セル）
  });

  it('right half of a wide glyph snaps after it', () => {
    expect(visualClickToOffset(b, 0, 1)).toBe(1); // right cell of 你 （你 の右セル）
    expect(visualClickToOffset(b, 0, 3)).toBe(2); // right cell of 好 （好 の右セル）
  });

  it('past the last wide glyph clamps to end of line', () => {
    expect(visualClickToOffset(b, 0, 4)).toBe(2);
    expect(visualClickToOffset(b, 0, 40)).toBe(2);
  });
});

// 【補足】結合文字（combining mark、幅 0）は直前の基底文字と 1 つの書記素（grapheme）を成すため、
// キャレットが基底文字と結合文字の間に入らないこと（文字が見た目上分断されないこと）を検証する。
describe('mouse-caret: zero-width marks stay attached to the base glyph', () => {
  // 'e\u0301x' — e + combining acute (zero width) + x; renders as 2 cells.
  // 'e\u0301x' — e + 結合用アキュート記号（幅 0）+ x。表示は 2 セル（é と x）。
  const b = buffer(['e\u0301x']);

  it('click on the base cell stays before the grapheme', () => {
    expect(visualClickToOffset(b, 0, 0)).toBe(0);
  });

  it('click past the base cell lands after the full grapheme', () => {
    // The combining mark is skipped, so cell 1 belongs to 'x'.
    // 結合文字は読み飛ばされるので、セル 1 は 'x' に属する（オフセット 2 = é の直後）。
    expect(visualClickToOffset(b, 0, 1)).toBe(2);
    expect(visualClickToOffset(b, 0, 9)).toBe(3);
  });

  it('midpoint snap of a wide glyph skips trailing zero-width marks', () => {
    // 你 + combining mark: right cell of 你 must land AFTER the mark.
    // 你 + 結合文字: 你 の右セルをクリックしたら、結合文字の「後ろ」に着地しなければならない。
    const wideMark = buffer(['\u4f60\u0301y']); // 你 + mark + y （你 + 結合文字 + y）
    expect(visualClickToOffset(wideMark, 0, 0)).toBe(0);
    expect(visualClickToOffset(wideMark, 0, 1)).toBe(2);
    expect(visualClickToOffset(wideMark, 0, 2)).toBe(2);
  });
});

// 【補足】複数の論理行や、幅で折り返された見た目行をまたいだオフセット計算の検証。
describe('mouse-caret: multi-line and wrapped lines', () => {
  it('offsets include newline separators across logical lines', () => {
    const b = buffer(['abc', 'de']);
    expect(visualClickToOffset(b, 0, 2)).toBe(2);
    expect(visualClickToOffset(b, 1, 0)).toBe(4); // 'abc' + \n （'abc' の 3 文字 + 改行 1 文字）
    expect(visualClickToOffset(b, 1, 1)).toBe(5);
    expect(visualClickToOffset(b, 1, 9)).toBe(6); // clamps to 'de' length （'de' の長さに丸める）
  });

  it('wrapped visual lines map back into their logical line', () => {
    // 'abcdefgh' wrapped at width 4.
    // 'abcdefgh' を幅 4 で折り返した状態。見た目の 2 行目は論理行 0 の 4 文字目から始まる。
    const b = buffer(
      ['abcdefgh'],
      ['abcd', 'efgh'],
      [
        [0, 0],
        [0, 4],
      ],
    );
    expect(visualClickToOffset(b, 0, 3)).toBe(3);
    expect(visualClickToOffset(b, 1, 0)).toBe(4);
    expect(visualClickToOffset(b, 1, 2)).toBe(6);
    expect(visualClickToOffset(b, 1, 99)).toBe(8);
  });
});
