/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./input-mouse.ts の visualClickToOffset() のテスト。
// 入力欄をマウスでクリックしたとき、画面上の位置（表示行 row・表示列 col）を、入力バッファ全体の
// 文字オフセット（カーソル位置）に変換する。入力は折り返しで 1 論理行が複数の表示行になり、
// 全角文字（CJK）は 2 セル幅、結合文字（アクセント記号）は 0 セル幅なので、単純な列番号 = 文字位置
// にはならない。ClickableBufferState の各フィールド:
// - lines: 論理行（改行で区切った行）の配列
// - allVisualLines: 折り返し後の表示行の配列
// - visualToLogicalMap: 表示行ごとの [論理行番号, その論理行内の開始列]
// 戻り値のオフセットは、論理行の間の改行も 1 文字として数える。
import { describe, it, expect } from 'vitest';
import {
  visualClickToOffset,
  type ClickableBufferState,
} from './input-mouse.js';

describe('visualClickToOffset', () => {
  it('maps a click within a single logical line to the char boundary', () => {
    const buffer: ClickableBufferState = {
      lines: ['abc', 'def'],
      allVisualLines: ['abc', 'def'],
      visualToLogicalMap: [
        [0, 0],
        [1, 0],
      ],
    };
    // Row 0, col 1 → between 'a' and 'b' → logical (0,1) → offset 1.
    // 表示行 0・列 1 → 'a' と 'b' の間 → 論理位置 (0,1) → オフセット 1。
    expect(visualClickToOffset(buffer, 0, 1)).toBe(1);
    // Row 0, col 0 → start of line → offset 0.
    // 表示行 0・列 0 → 行頭 → オフセット 0。
    expect(visualClickToOffset(buffer, 0, 0)).toBe(0);
  });

  it('accounts for the newline between logical lines', () => {
    const buffer: ClickableBufferState = {
      lines: ['abc', 'def'],
      allVisualLines: ['abc', 'def'],
      visualToLogicalMap: [
        [0, 0],
        [1, 0],
      ],
    };
    // Row 1 ('def'), col 2 → logical (1,2). Offset = len('abc')=3 + 1 newline + 2 = 6.
    // 表示行 1（'def'）・列 2 → 論理位置 (1,2)。オフセット = 'abc' の長さ 3 + 改行 1 + 2 = 6。
    expect(visualClickToOffset(buffer, 1, 2)).toBe(6);
  });

  it('uses the visual line start column for wrapped lines', () => {
    // 'abcdef' wrapped at width 3 → two visual rows of one logical line.
    // 'abcdef' を幅 3 で折り返す → 1 つの論理行が 2 つの表示行になる。
    const buffer: ClickableBufferState = {
      lines: ['abcdef'],
      allVisualLines: ['abc', 'def'],
      visualToLogicalMap: [
        [0, 0],
        [0, 3],
      ],
    };
    // Row 1 ('def'), col 1 → startCol 3 + 1 = logical col 4 → offset 4.
    // 表示行 1（'def'）・列 1 → 開始列 3 + 1 = 論理列 4 → オフセット 4。
    expect(visualClickToOffset(buffer, 1, 1)).toBe(4);
  });

  it('maps wide (CJK) characters by display width', () => {
    const buffer: ClickableBufferState = {
      lines: ['abc', '日本'],
      allVisualLines: ['abc', '日本'],
      visualToLogicalMap: [
        [0, 0],
        [1, 0],
      ],
    };
    // '日' is 2 cells wide. Col 0 → before '日' (logical col 0). Offset = 3+1+0 = 4.
    // '日' は 2 セル幅。列 0 → '日' の前（論理列 0）。オフセット = 3+1+0 = 4。
    expect(visualClickToOffset(buffer, 1, 0)).toBe(4);
    // Col 2 → just past '日' → between '日' and '本' (logical col 1). Offset 5.
    // 列 2 → '日' の直後 → '日' と '本' の間（論理列 1）。オフセット 5。
    expect(visualClickToOffset(buffer, 1, 2)).toBe(5);
  });

  it('snaps to the right side when the right half of a wide char is clicked', () => {
    const buffer: ClickableBufferState = {
      lines: ['日本'],
      allVisualLines: ['日本'],
      visualToLogicalMap: [[0, 0]],
    };
    // '日' occupies cells 0–1. Clicking its left cell (col 0) lands before it
    // (logical col 0 → offset 0); clicking its right cell (col 1) lands after
    // it (logical col 1 → offset 1).
    // '日' はセル 0〜1 を占める。左側のセル（列 0）をクリックするとその前（論理列 0 → オフセット 0）、
    // 右側のセル（列 1）をクリックするとその後ろ（論理列 1 → オフセット 1）になる。
    // 【補足】文字の右半分のクリックで後ろにカーソルを置くのは、一般的なテキストエディタと同じ感覚にするため。
    expect(visualClickToOffset(buffer, 0, 0)).toBe(0);
    expect(visualClickToOffset(buffer, 0, 1)).toBe(1);
    // '本' occupies cells 2–3. Right cell (col 3) lands after it (offset 2).
    // '本' はセル 2〜3 を占める。右側のセル（列 3）はその後ろ（オフセット 2）。
    expect(visualClickToOffset(buffer, 0, 2)).toBe(1);
    expect(visualClickToOffset(buffer, 0, 3)).toBe(2);
  });

  it('keeps a combining mark attached to its base character', () => {
    // 'e' + U+0301 (combining acute) renders as a single cell, followed by 'x'.
    // 'e' + U+0301（結合用アキュート・アクセント）は 1 セルとして描画され、その後に 'x' が続く。
    // 【補足】見た目は 1 文字 'é' でも、コードポイントは 2 つ。この見た目の 1 文字単位を
    // 書記素（grapheme）と呼ぶ。カーソルが e とアクセントの間に入ると編集が壊れる。
    const decomposed = 'e\u0301x';
    const buffer: ClickableBufferState = {
      lines: [decomposed],
      allVisualLines: [decomposed],
      visualToLogicalMap: [[0, 0]],
    };
    // Col 0 → before the base 'e' (offset 0).
    // 列 0 → 基底文字 'e' の前（オフセット 0）。
    expect(visualClickToOffset(buffer, 0, 0)).toBe(0);
    // Col 1 → the visible 'x'. The cursor must land after the full 'é'
    // grapheme (code-point offset 2), not between 'e' and the accent.
    // 列 1 → 見えている 'x'。カーソルは 'é' の書記素全体の後ろ（コードポイントのオフセット 2）に
    // 置かれなければならず、'e' とアクセントの間であってはならない。
    expect(visualClickToOffset(buffer, 0, 1)).toBe(2);
    // Col 2 → past 'x' → end of line (offset 3).
    // 列 2 → 'x' の後ろ → 行末（オフセット 3）。
    expect(visualClickToOffset(buffer, 0, 2)).toBe(3);
  });

  it('keeps a combining mark attached to a wide base character', () => {
    // '日' (2 cells) + U+0301 (combining acute, 0 cells) renders as one
    // grapheme, followed by 'x'. Clicking the right cell of '日' must snap
    // past the full grapheme (code-point offset 2), not between '日' and its
    // mark. This is the wide-base counterpart of the 'é' (single-width) case,
    // which never exercises the snap-and-break branch.
    //
    // 日本語
    // '日'（2 セル）+ U+0301（結合用アキュート、0 セル）は 1 つの書記素として描画され、その後に 'x' が続く。
    // '日' の右側のセルをクリックしたら、'日' と結合記号の間ではなく、書記素全体の後ろ
    // （コードポイントのオフセット 2）に吸着しなければならない。これは 'é'（半角幅）のケースの
    // 全角版で、'é' のケースでは「吸着して打ち切る（snap-and-break）」分岐が実行されないため別途検証する。
    const decomposed = '日́x';
    const buffer: ClickableBufferState = {
      lines: [decomposed],
      allVisualLines: [decomposed],
      visualToLogicalMap: [[0, 0]],
    };
    // Col 0 → left half of '日' → before it (offset 0).
    // 列 0 → '日' の左半分 → その前（オフセット 0）。
    expect(visualClickToOffset(buffer, 0, 0)).toBe(0);
    // Col 1 → right half of '日' → after the full '日́' grapheme (offset 2),
    // skipping the zero-width accent.
    // 列 1 → '日' の右半分 → '日́' の書記素全体の後ろ（オフセット 2）。幅 0 のアクセントも飛ばす。
    expect(visualClickToOffset(buffer, 0, 1)).toBe(2);
    // Col 2 → the visible 'x' → after the grapheme (offset 2).
    // 列 2 → 見えている 'x' → 書記素の後ろ（オフセット 2）。
    expect(visualClickToOffset(buffer, 0, 2)).toBe(2);
  });

  it('clicking past the end of the text lands at the line end', () => {
    const buffer: ClickableBufferState = {
      lines: ['hi'],
      allVisualLines: ['hi'],
      visualToLogicalMap: [[0, 0]],
    };
    // Col 99 is well past 'hi' → clamp to end (logical col 2) → offset 2.
    // 列 99 は 'hi' よりずっと右 → 行末に丸める（論理列 2）→ オフセット 2。
    expect(visualClickToOffset(buffer, 0, 99)).toBe(2);
  });

  // 【補足】表示行の対応表に無い行（入力欄の外など）をクリックした場合は null（カーソルを動かさない）。
  it('returns null for a visual row outside the map', () => {
    const buffer: ClickableBufferState = {
      lines: ['abc'],
      allVisualLines: ['abc'],
      visualToLogicalMap: [[0, 0]],
    };
    expect(visualClickToOffset(buffer, 5, 0)).toBeNull();
  });
});
