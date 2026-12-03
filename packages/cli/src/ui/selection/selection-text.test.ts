/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import type { ReadonlyFrame, FrameCell } from 'ink';
import { SelectionState } from './selection-state.js';
import { getSelectedText } from './selection-text.js';

// 【補足】このファイルの役割: 2 つの部品をテストする。
//   - ./selection-state.ts の SelectionState: ドラッグの開始点・終点を保持し、読み順（左上→右下）に
//     正規化する小さな状態クラス。
//   - ./selection-text.ts の getSelectedText: 正規化済み範囲とフレームからコピー用テキストを作る。
// Ink で実際に描画せず、手作りのフレームで「選択不可セル」「境界情報（soft/hard）」「flowId」を
// 細かく操作して、改行・空白の復元規則を検証する（実描画での検証は ./screen-buffer.test.tsx）。

// 【補足】テスト用のセル生成ヘルパー（既定は選択可能・通常幅・フロー 1）。
const cell = (value: string, fullWidth = false): FrameCell => ({
  type: 'char',
  value,
  fullWidth,
  styles: [],
  selectable: true,
  flowId: 1,
});

/** Build a frame from plain strings, expanding wide glyphs into cell + spacer. （プレーン文字列からフレームを作る。全角文字は「セル + スペーサー」に展開する） */
function frameFromLines(lines: string[]): ReadonlyFrame {
  const cells: FrameCell[][] = lines.map((line) => {
    const row: FrameCell[] = [];
    for (const ch of line) {
      // Treat CJK as width-2: leading cell + empty spacer.
      // CJK は幅 2 として扱う: 先頭セル + 空のスペーサー。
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

// 【補足】y 行目の行末境界情報を全列に設定するヘルパー。kind='soft' は折り返し、'hard' は
// 本当の改行、joiner はコピー時に改行の代わりに入れる文字列。boundaries は型上 readonly なので
// `as Array<...>` で書き込み可能な配列として扱っている（テスト専用の手段）。
function setBoundary(
  frame: ReadonlyFrame,
  y: number,
  kind: 'soft' | 'hard',
  joiner: string,
): void {
  const row = frame.boundaries[y] as Array<
    ReadonlyFrame['boundaries'][number][number]
  >;
  for (let x = 0; x < row.length; x++) {
    row[x] = { kind, joiner, selectable: true, flowId: 1 };
  }
}

// 【補足】SelectionState は start（マウス押下）→ extend（ドラッグ）→ normalized（正規化範囲の取得）
// の順に使われる。後ろ向き（右下から左上）へのドラッグでも開始が先になるよう並べ替えることを確認する。
describe('SelectionState', () => {
  it('normalizes a forward selection', () => {
    const s = new SelectionState();
    s.start({ x: 2, y: 0 });
    s.extend({ x: 5, y: 1 });
    expect(s.normalized()).toEqual({ sx: 2, sy: 0, ex: 5, ey: 1 });
  });

  it('normalizes a backward selection into reading order', () => {
    const s = new SelectionState();
    s.start({ x: 5, y: 2 });
    s.extend({ x: 1, y: 0 });
    expect(s.normalized()).toEqual({ sx: 1, sy: 0, ex: 5, ey: 2 });
  });

  // 【補足】ドラッグなしのクリックは「潰れた（collapsed）選択」と見なし、コピー対象にしない。
  it('reports a click with no drag as collapsed', () => {
    const s = new SelectionState();
    s.start({ x: 3, y: 1 });
    expect(s.isCollapsed).toBe(true);
    s.extend({ x: 4, y: 1 });
    expect(s.isCollapsed).toBe(false);
  });

  it('clears to empty', () => {
    const s = new SelectionState();
    s.start({ x: 0, y: 0 });
    s.clear();
    expect(s.isEmpty).toBe(true);
    expect(s.normalized()).toBeNull();
  });
});

describe('getSelectedText', () => {
  // 【補足】範囲は両端を含む（ex=4 なら 0〜4 列目の 5 文字）。
  it('extracts a partial single row', () => {
    const frame = frameFromLines(['hello world']);
    expect(getSelectedText(frame, { sx: 0, sy: 0, ex: 4, ey: 0 })).toBe(
      'hello',
    );
  });

  // 【補足】複数行の選択では、先頭行は sx 以降、最終行は ex まで、境界なしの行末は '\n' で連結する。
  it('joins across rows with the first/last partial', () => {
    const frame = frameFromLines(['hello', 'world']);
    expect(getSelectedText(frame, { sx: 2, sy: 0, ex: 2, ey: 1 })).toBe(
      'llo\nwor',
    );
  });

  it('emits a wide glyph once and skips its spacer', () => {
    const frame = frameFromLines(['a中b']);
    // columns: a=0, 中=1 (spacer=2), b=3
    // 列: a=0、中=1（スペーサー=2）、b=3
    expect(getSelectedText(frame, { sx: 0, sy: 0, ex: 3, ey: 0 })).toBe('a中b');
    // Selecting only the wide glyph and its spacer yields the glyph once.
    // 全角文字とスペーサーだけを選択しても、文字は 1 回だけ出力される。
    expect(getSelectedText(frame, { sx: 1, sy: 0, ex: 2, ey: 0 })).toBe('中');
  });

  // 【補足】選択可能な空白（元テキストに含まれる空白）は末尾でも削らずにコピーする。
  it('preserves selectable source whitespace', () => {
    const frame = frameFromLines(['hi   ', 'bye']);
    expect(getSelectedText(frame, { sx: 0, sy: 0, ex: 4, ey: 1 })).toBe(
      'hi   \nbye',
    );
  });

  // 【補足】一方、レイアウト用の余白（選択不可セル）はコピーに含めない。
  it('skips non-selectable layout padding', () => {
    const frame = frameFromLines(['hi   ']);
    for (let x = 2; x < 5; x++) {
      (frame.cells[0][x] as FrameCell).selectable = false;
    }
    expect(getSelectedText(frame, { sx: 0, sy: 0, ex: 4, ey: 0 })).toBe('hi');
  });

  // 【補足】選択不可の隙間を挟んで内容が再開する場合は、単語がくっつかないよう空白 1 つで区切る
  // （'status42%' ではなく 'status 42%'）。
  it('separates selectable runs split by a layout gap', () => {
    const frame = frameFromLines(['status    42%']);
    for (let x = 6; x < 10; x++) {
      (frame.cells[0][x] as FrameCell).selectable = false;
    }

    expect(getSelectedText(frame, { sx: 0, sy: 0, ex: 12, ey: 0 })).toBe(
      'status 42%',
    );
  });

  // 【補足】soft 境界（折り返し）では改行の代わりに joiner（ここでは空白）を入れる。
  it('replaces a soft visual break with its source joiner', () => {
    const frame = frameFromLines(['hello', 'world']);
    setBoundary(frame, 0, 'soft', ' ');
    expect(getSelectedText(frame, { sx: 0, sy: 0, ex: 4, ey: 1 })).toBe(
      'hello world',
    );
  });

  // 【補足】1 行目に soft 境界があっても、次の行が別のフロー（flowId=2）なら続きの文章ではないので
  // 境界を採用せず改行を残す。境界情報は行の中身を上書きする根拠にならないことの確認。
  it('does not use boundary claims to override selected row content', () => {
    const frame = frameFromLines(['abc', 'xyz']);
    setBoundary(frame, 0, 'soft', '');
    for (const currentCell of frame.cells[1]) {
      (currentCell as FrameCell).flowId = 2;
    }

    expect(getSelectedText(frame, { sx: 0, sy: 0, ex: 2, ey: 1 })).toBe(
      'abc\nxyz',
    );
  });

  // 【補足】1 行目の中に別フローのセルが混在している（部分的な重なり）場合も、どのフローの
  // 続きか確定できないので、安全側に倒して改行を残す。
  it('preserves a newline for a one-sided partial flow overlap', () => {
    const frame = frameFromLines(['abc', 'def']);
    setBoundary(frame, 0, 'soft', '');
    (frame.cells[0][1] as FrameCell).flowId = 2;

    expect(getSelectedText(frame, { sx: 0, sy: 0, ex: 2, ey: 1 })).toBe(
      'abc\ndef',
    );
  });

  // 【補足】hard 境界と、境界情報がない（曖昧な）場合はどちらも改行を保つ。
  it('preserves hard and ambiguous visual breaks', () => {
    const hard = frameFromLines(['hello', 'world']);
    setBoundary(hard, 0, 'hard', '\n');
    expect(getSelectedText(hard, { sx: 0, sy: 0, ex: 4, ey: 1 })).toBe(
      'hello\nworld',
    );

    const ambiguous = frameFromLines(['hello', 'world']);
    expect(getSelectedText(ambiguous, { sx: 0, sy: 0, ex: 4, ey: 1 })).toBe(
      'hello\nworld',
    );
  });

  it('returns empty string for a null frame', () => {
    expect(getSelectedText(null, { sx: 0, sy: 0, ex: 1, ey: 0 })).toBe('');
  });

  it('does not duplicate whitespace across a separator carrier row', () => {
    // Simulates wrapping 'hello \tworld' at width 5: the separator carrier
    // row (non-selectable spaces) must use a joiner limited to the source
    // bytes the carrier actually consumed — not the full \s+ run.
    //
    // 日本語
    // 'hello \tworld' を幅 5 で折り返した状態を模擬する。区切り文字だけを運ぶ行
    // （separator carrier row: 選択不可の空白からなる行）の joiner は、その行が実際に消費した
    // 元テキストの文字分に限る必要がある。空白の連続（\s+）全体を入れてはいけない。
    // 【補足】そうしないと、1 行目の joiner と 2 行目の joiner で同じ空白が二重にコピーされる。
    const frame = frameFromLines(['hello', '   ', 'world']);
    for (let x = 0; x < 3; x++) {
      (frame.cells[1][x] as FrameCell).selectable = false;
    }
    setBoundary(frame, 0, 'soft', ' ');
    setBoundary(frame, 1, 'soft', '');

    expect(getSelectedText(frame, { sx: 0, sy: 0, ex: 4, ey: 2 })).toBe(
      'hello world',
    );
  });
});
