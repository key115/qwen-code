/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FrameBoundary, ReadonlyFrame } from 'ink';
import type { NormalizedSelection } from './selection-state.js';

// 【補足】このファイルの役割: 選択範囲（NormalizedSelection）とフレームのセル・境界情報から、
// コピーするテキストを組み立てる。詳細は getSelectedText() のコメントを参照。

/**
 * Extracts the visual text of a selection from a composited frame.
 *
 * Wide-character spacer cells carry an empty value and contribute nothing, so
 * a wide glyph appears once. Non-selectable layout cells are skipped. An
 * unambiguous soft boundary contributes its source joiner instead of a visual
 * newline; hard or ambiguous boundaries retain the newline.
 *
 * 日本語
 * 合成フレームから、選択範囲の見た目どおりのテキストを取り出す。
 *
 * 全角文字のスペーサーセルは value が空なので何も足さず、全角文字は 1 回だけ現れる。
 * 選択不可のレイアウト用セルは読み飛ばす。曖昧さのないソフト境界（折り返しによる改行）は、
 * 見た目の改行の代わりに元テキストの連結文字（joiner）を足す。ハード境界（本来の改行）や
 * 曖昧な境界では改行を残す。
 *
 * 【補足】このファイルの役割と呼び出し元: コピー時のクリップボード用テキストを作る。
 * ./use-text-selection.tsx と ../context-menu/ContentMouseController.tsx（右クリックメニューのコピー）から呼ばれる。
 * 処理の流れ（行 sy〜ey を順に）:
 *   1. 各行の選択列範囲（先頭行は sx から、最終行は ex まで）のセルを連結する。
 *   2. 選択不可セル（枠線など）を挟んで内容が再開する場合、単語がくっつかないよう空白を 1 つ補う。
 *   3. 行の終わりでは boundaryJoiner() で「改行」か「折り返しの連結文字」かを決める。
 */
export function getSelectedText(
  frame: ReadonlyFrame | null,
  selection: NormalizedSelection,
): string {
  if (!frame) {
    return '';
  }
  const { sx, sy, ex, ey } = selection;
  let text = '';
  for (let y = sy; y <= ey; y++) {
    const row = frame.cells[y];
    if (!row) {
      if (y < ey) {
        text += '\n';
      }
      continue;
    }
    const startX = y === sy ? sx : 0;
    const endX = y === ey ? ex : row.length - 1;
    let rowText = '';
    let skippedLayoutGap = false;
    for (let x = Math.max(0, startX); x <= endX && x < row.length; x++) {
      const cell = row[x];
      if (cell.selectable) {
        if (
          skippedLayoutGap &&
          rowText.length > 0 &&
          cell.value !== '' &&
          !/\s$/u.test(rowText) &&
          !/^\s/u.test(cell.value)
        ) {
          rowText += ' ';
        }
        rowText += cell.value;
        skippedLayoutGap = false;
      } else if (rowText.length > 0) {
        skippedLayoutGap = true;
      }
    }
    text += rowText;
    if (y < ey) {
      text += boundaryJoiner(frame, selection, y);
    }
  }
  return text;
}

// 【補足】行 y の選択範囲内に含まれる「フロー（flowId）」の集合を返す。flowId はパッチ版 Ink が
// 付ける、元が同じ 1 つのテキスト要素（折り返し前の 1 段落）であることを示す ID。
// セルに flowId がない（空白行など）場合は、前後の境界情報（frame.boundaries の y-1 行と y 行）から補う。
function selectedFlows(
  frame: ReadonlyFrame,
  selection: NormalizedSelection,
  y: number,
): Set<number> {
  const row = frame.cells[y] ?? [];
  const startX = y === selection.sy ? selection.sx : 0;
  const endX = y === selection.ey ? selection.ex : row.length - 1;
  const flows = new Set<number>();
  for (let x = Math.max(0, startX); x <= endX && x < row.length; x++) {
    const cell = row[x];
    if (cell.selectable && cell.flowId !== null) {
      flows.add(cell.flowId);
    }
  }
  if (flows.size > 0) {
    return flows;
  }
  for (const boundaryY of [y - 1, y]) {
    const boundaryRow = frame.boundaries[boundaryY] ?? [];
    for (
      let x = Math.max(0, startX);
      x <= endX && x < boundaryRow.length;
      x++
    ) {
      const claim = boundaryRow[x];
      if (claim?.selectable) {
        flows.add(claim.flowId);
      }
    }
  }
  return flows;
}

// 【補足】行 y と行 y+1 の間に入れる文字列を決める。次の条件をすべて満たすときだけ
// ソフト境界の joiner（折り返し前は連続していたテキストの連結文字。多くは '' や ' '）を返し、
// それ以外は安全側に倒して '\n' を返す:
//   - 両行の選択部分がそれぞれちょうど 1 つの同じフローに属する
//   - 行 y の境界情報にそのフローの選択可能な境界がある
//   - それらの境界の kind / joiner がすべて一致し、kind が 'soft'
// これにより、画面上で折り返された長い文がコピー時に余計な改行で分断されない。
function boundaryJoiner(
  frame: ReadonlyFrame,
  selection: NormalizedSelection,
  y: number,
): string {
  const currentFlows = selectedFlows(frame, selection, y);
  const nextFlows = selectedFlows(frame, selection, y + 1);
  const [currentFlow] = currentFlows;
  const [nextFlow] = nextFlows;
  if (
    currentFlows.size !== 1 ||
    nextFlows.size !== 1 ||
    currentFlow !== nextFlow
  ) {
    return '\n';
  }

  const flowId = currentFlow!;
  const claims = (frame.boundaries[y] ?? []).filter(
    (claim): claim is FrameBoundary =>
      claim !== null && claim.selectable && claim.flowId === flowId,
  );
  if (claims.length === 0) {
    return '\n';
  }
  const first = claims[0];
  if (
    claims.some(
      (claim) => claim.kind !== first.kind || claim.joiner !== first.joiner,
    )
  ) {
    return '\n';
  }
  return first.kind === 'soft' ? first.joiner : '\n';
}
