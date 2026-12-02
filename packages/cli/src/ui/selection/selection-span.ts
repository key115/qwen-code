/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReadonlyFrame } from 'ink';
import type {
  NormalizedSelection,
  Point,
  SelectionMode,
} from './selection-state.js';

// 【補足】このファイルの役割: ダブルクリック（単語選択）・トリプルクリック（行選択）で
// 選択すべき範囲（span）を、合成フレームのセル情報から求める。
// 呼び出し元: ./use-text-selection.tsx（spanAtForMode をクリック回数に応じたモードで呼ぶ）。
// 戻り値の NormalizedSelection は {sx, sy, ex, ey}（開始/終了の x, y。終了も含む閉区間）。

/** A cell counts as part of a word when it is non-empty and not whitespace. （空でなく空白でもないセルを単語の一部とみなす） */
function isWordCell(value: string): boolean {
  return value !== '' && value !== ' ' && !/^\s$/u.test(value);
}

/** Trailing column of the last non-space cell in a row range, or -1 if blank. （行の指定範囲で、空白でない最後のセルの列。すべて空白なら -1） */
function lastContentColumn(
  row: ReadonlyFrame['cells'][number],
  start: number,
  end: number,
): number {
  for (let x = end; x >= start; x--) {
    if (row[x].value !== '' && row[x].value !== ' ') {
      return x;
    }
  }
  return -1;
}

/**
 * Word span (maximal run of non-whitespace cells) around a click, or null when
 * the click is on whitespace. Wide-character spacer cells (empty value) are
 * treated as part of the preceding glyph's run.
 *
 * 日本語
 * クリック位置を囲む単語の範囲（空白以外のセルが最大限連続する区間）。クリック位置が空白なら null。
 * 全角文字のスペーサーセル（value が空）は直前の文字の連続区間の一部として扱う。
 *
 * 【補足】クリック位置から左右へ 1 セルずつ広げていく単純な走査。区切りは空白だけなので、
 * 記号（例: `foo.bar`）も 1 つの単語として選ばれる。
 */
export function wordSpanAt(
  frame: ReadonlyFrame | null,
  x: number,
  y: number,
): NormalizedSelection | null {
  const row = frame?.cells[y];
  if (!row) {
    return null;
  }
  const cell = row[x];
  if (!cell || !isWordCell(cell.value)) {
    return null;
  }
  let sx = x;
  while (
    sx > 0 &&
    (row[sx - 1].value === '' || isWordCell(row[sx - 1].value))
  ) {
    sx--;
  }
  let ex = x;
  while (
    ex < row.length - 1 &&
    (row[ex + 1].value === '' || isWordCell(row[ex + 1].value))
  ) {
    ex++;
  }
  return { sx, sy: y, ex, ey: y };
}

// 【補足】x を含む「選択可能（selectable）なセルの連続区間」を左右に広げて求め、
// 終端は末尾の空白を除いた最後の内容セルにする。selectable はパッチ版 Ink の <Text selectable={false}>
// 指定がセルごとのフラグとしてフレームに残ったもので、選択させたくない装飾部分を除外するために使う。
function selectableLineSpan(
  row: ReadonlyFrame['cells'][number],
  x: number,
  y: number,
): NormalizedSelection {
  let start = x;
  while (start > 0 && row[start - 1].selectable) {
    start--;
  }
  let runEnd = x;
  while (runEnd < row.length - 1 && row[runEnd + 1].selectable) {
    runEnd++;
  }
  const contentEnd = lastContentColumn(row, start, runEnd);
  return { sx: start, sy: y, ex: contentEnd, ey: y };
}

function isSelectableContent(
  cell: ReadonlyFrame['cells'][number][number],
): boolean {
  return cell.selectable && cell.value !== '' && cell.value !== ' ';
}

/** Nearest contiguous selectable line span around a click, or null if blank. （クリック位置の周辺で最も近い、連続した選択可能な行範囲。空行なら null） */
// 【補足】クリック位置から距離 0, 1, 2, … と左（優先）→ 右の順に、選択可能で内容のあるセルを探し、
// 見つかったセルを起点に selectableLineSpan で範囲を求める。行の余白部分をクリックしても
// 最寄りのテキストの行が選択されるようにするため。
export function lineSpanAt(
  frame: ReadonlyFrame | null,
  x: number,
  y: number,
): NormalizedSelection | null {
  const row = frame?.cells[y];
  if (!row || row.length === 0) {
    return null;
  }

  const origin = Math.max(0, Math.min(x, row.length - 1));
  for (let distance = 0; distance < row.length; distance++) {
    const left = origin - distance;
    if (left >= 0 && isSelectableContent(row[left])) {
      return selectableLineSpan(row, left, y);
    }
    const right = origin + distance;
    if (distance > 0 && right < row.length && isSelectableContent(row[right])) {
      return selectableLineSpan(row, right, y);
    }
  }
  return null;
}

/** Resolve the span at a point for a word/line selection mode. （単語 / 行の選択モードに応じて、指定位置の範囲を求める） */
// 【補足】Exclude<SelectionMode, 'char'> はユニオン型から 'char' を除いた型（'word' | 'line'）。
// 文字単位モードはこの関数の対象外であることを型で保証している。
export function spanAtForMode(
  frame: ReadonlyFrame | null,
  mode: Exclude<SelectionMode, 'char'>,
  point: Point,
): NormalizedSelection | null {
  return mode === 'word'
    ? wordSpanAt(frame, point.x, point.y)
    : lineSpanAt(frame, point.x, point.y);
}
