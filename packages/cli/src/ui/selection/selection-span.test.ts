/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import type { ReadonlyFrame, FrameCell } from 'ink';
import { wordSpanAt, lineSpanAt } from './selection-span.js';

// 【補足】このファイルの役割: ./selection-span.ts の wordSpanAt（ダブルクリックの単語選択範囲）と
// lineSpanAt（トリプルクリックの行選択範囲）をテストする。実際に Ink で描画せず、
// 文字列配列から手作りしたフレーム（ReadonlyFrame）を使うので、セルの selectable 等を自由に操作できる。

// 【補足】テスト用のセル生成ヘルパー。既定は「選択可能・通常幅・フロー 1」の文字セル。
const cell = (value: string, fullWidth = false): FrameCell => ({
  type: 'char',
  value,
  fullWidth,
  styles: [],
  selectable: true,
  flowId: 1,
});

// 【補足】文字列の配列からフレームを作るヘルパー。CJK 漢字（正規表現の範囲 一〜鿿）は
// 本物の Ink と同じく「全角の先頭セル + 空のスペーサーセル」の 2 セルに展開する。
// boundaries（行末境界情報）はすべて null（境界なし）にしておく。
function frameFromLines(lines: string[]): ReadonlyFrame {
  const cells: FrameCell[][] = lines.map((line) => {
    const row: FrameCell[] = [];
    for (const ch of line) {
      if (/[一-鿿]/u.test(ch)) {
        row.push(cell(ch, true));
        row.push(cell(''));
      } else {
        row.push(cell(ch));
      }
    }
    return row;
  });
  const width = Math.max(0, ...cells.map((r) => r.length));
  return {
    width,
    height: cells.length,
    cells,
    boundaries: cells.map(() => Array.from({ length: width }, () => null)),
  };
}

describe('wordSpanAt', () => {
  it('selects the word under the click', () => {
    const frame = frameFromLines(['hello world foo']);
    // "world" is columns 6..10
    // "world" は 6〜10 列目にある（8 列目のクリックで単語全体が選ばれる）。
    expect(wordSpanAt(frame, 8, 0)).toEqual({ sx: 6, sy: 0, ex: 10, ey: 0 });
  });

  it('selects the first and last word at edges', () => {
    const frame = frameFromLines(['hello world']);
    expect(wordSpanAt(frame, 0, 0)).toEqual({ sx: 0, sy: 0, ex: 4, ey: 0 });
    expect(wordSpanAt(frame, 10, 0)).toEqual({ sx: 6, sy: 0, ex: 10, ey: 0 });
  });

  it('returns null on whitespace', () => {
    const frame = frameFromLines(['hello world']);
    expect(wordSpanAt(frame, 5, 0)).toBeNull();
  });

  it('includes a wide glyph and its spacer in the run', () => {
    const frame = frameFromLines(['a中b']);
    // a=0, 中=1 (spacer=2), b=3 -> one non-space run 0..3
    // a=0 列、中=1 列（スペーサー=2 列）、b=3 列 → 空白を含まない 1 続きの区間 0〜3。
    // 【補足】空文字のスペーサーを単語の切れ目と誤認しないことの確認。
    expect(wordSpanAt(frame, 1, 0)).toEqual({ sx: 0, sy: 0, ex: 3, ey: 0 });
  });
});

describe('lineSpanAt', () => {
  // 【補足】行選択は 0 列目から、末尾の空白を除いた最後の文字（"there" の e=9 列目）まで。
  it('spans from column 0 to the last non-space cell', () => {
    const frame = frameFromLines(['  hi there   ']);
    expect(lineSpanAt(frame, 4, 0)).toEqual({ sx: 0, sy: 0, ex: 9, ey: 0 });
  });

  it('returns null for a blank line', () => {
    const frame = frameFromLines(['     ']);
    expect(lineSpanAt(frame, 2, 0)).toBeNull();
  });

  // 【補足】"status" と "42%" の間（6〜9 列目）を選択不可にして、2 列のレイアウト
  // （例: ステータス表示の左右の欄）を再現する。クリックした側の区間だけが選ばれ、
  // 隙間（7 列目）のクリックは左側の区間に寄せられることを確認する。
  it('stops at a non-selectable layout gap', () => {
    const frame = frameFromLines(['status    42%']);
    for (let x = 6; x < 10; x++) {
      (frame.cells[0][x] as FrameCell).selectable = false;
    }

    expect(lineSpanAt(frame, 2, 0)).toEqual({
      sx: 0,
      sy: 0,
      ex: 5,
      ey: 0,
    });
    expect(lineSpanAt(frame, 7, 0)).toEqual({
      sx: 0,
      sy: 0,
      ex: 5,
      ey: 0,
    });
    expect(lineSpanAt(frame, 9, 0)).toEqual({
      sx: 10,
      sy: 0,
      ex: 12,
      ey: 0,
    });
  });

  // 【補足】履歴の右側余白（padded）や、行番号などの左側ガター（gutter）は選択不可。
  // そこをトリプルクリックしても、実際の文字がある範囲に吸着（snap）することを確認する。
  it('snaps non-selectable history padding and gutters to visible content', () => {
    const padded = frameFromLines(['history   ']);
    for (let x = 7; x < padded.cells[0].length; x++) {
      (padded.cells[0][x] as FrameCell).selectable = false;
    }
    expect(lineSpanAt(padded, 9, 0)).toEqual({
      sx: 0,
      sy: 0,
      ex: 6,
      ey: 0,
    });

    const gutter = frameFromLines(['  1 code']);
    for (let x = 0; x < 4; x++) {
      (gutter.cells[0][x] as FrameCell).selectable = false;
    }
    expect(lineSpanAt(gutter, 1, 0)).toEqual({
      sx: 4,
      sy: 0,
      ex: 7,
      ey: 0,
    });
  });

  // 【補足】全角文字の後半（スペーサー）が選択不可でも、クリックすると先頭セルに吸着する。
  it('snaps a non-selectable wide-character spacer to its glyph', () => {
    const frame = frameFromLines(['中']);
    (frame.cells[0][1] as FrameCell).selectable = false;

    expect(lineSpanAt(frame, 1, 0)).toEqual({
      sx: 0,
      sy: 0,
      ex: 0,
      ey: 0,
    });
  });
});
