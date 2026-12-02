/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReadonlyFrame } from 'ink';
import { frameAnchor } from '../utils/list-mouse.js';
import type { Point } from './selection-state.js';

// 【補足】このファイルの役割: テキスト選択で使う座標変換の小さな純粋関数群。
//   - ターミナルのマウス座標（1 始まり）→ フレームのグリッド座標（0 始まり）への変換
//   - 全角文字の右半分をクリックしたときの左セルへの補正
//   - 履歴表示領域（ビューポート）内かどうかの判定と、ドラッグ時の領域内への切り詰め
// 呼び出し元: ./use-text-selection.tsx、../context-menu/ContentMouseController.tsx。

// 【補足】ビューポート（履歴が表示される矩形領域）をグリッド座標で表したもの。
export interface ViewportRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Maps a 1-based terminal cell (col, row) to composited-frame grid coordinates.
 *
 * The frame from the renderer is the whole root frame; its rows are indexed
 * from the frame top. In the alternate screen the frame is top-anchored when it
 * fits and bottom-pinned when it overflows, so the terminal row maps to a frame
 * row via the frame anchor (`min(0, terminalHeight - frameHeight)`), which is
 * negative on overflow. This is the same correction `layoutRowForEvent` applies.
 *
 * 日本語
 * 1 始まりのターミナルセル (col, row) を、合成フレームのグリッド座標へ変換する。
 *
 * レンダラーから得るフレームはルートフレーム全体で、行はフレームの上端から数える。
 * 代替スクリーン（alternate screen）では、フレームが収まるときは上端揃え、はみ出すときは
 * 下端固定になるので、ターミナルの行はフレームアンカー（`min(0, terminalHeight - frameHeight)`、
 * はみ出し時は負の値）を介してフレームの行に対応付ける。これは `layoutRowForEvent` が行うのと同じ補正。
 *
 * 【補足】例: ターミナル高 40、フレーム高 50 なら anchor = -10。ターミナルの 1 行目（row=1）は
 * フレームの y = 1 - 1 - (-10) = 10 行目に当たる（上の 10 行は画面外）。
 */
export function terminalToGrid(
  col: number,
  row: number,
  terminalHeight: number,
  frameHeight: number,
): Point {
  const anchor = frameAnchor(terminalHeight, frameHeight);
  return { x: col - 1, y: row - 1 - anchor };
}

/**
 * Snap a grid point off the trailing spacer half of a wide (2-column)
 * character onto its leading fullWidth cell. The frame stores wide characters
 * as `value` in the first cell and an empty spacer in the second, so a click
 * on the right half must resolve to the left cell for any per-cell lookup.
 *
 * 日本語
 * グリッド上の点が全角（2 列幅）文字の後半（スペーサー）にある場合、前半の fullWidth セルへ寄せる。
 * フレームは全角文字を 1 つ目のセルの `value` に、2 つ目のセルには空のスペーサーを格納するので、
 * 右半分のクリックもセル単位の参照では左セルとして解決しなければならない。
 */
export function snapWideChar(
  frame: ReadonlyFrame | null | undefined,
  point: Point,
): Point {
  const row = frame?.cells[point.y];
  if (
    point.x > 0 &&
    row?.[point.x]?.value === '' &&
    row[point.x - 1]?.fullWidth
  ) {
    return { ...point, x: point.x - 1 };
  }
  return point;
}

/** Whether a grid point falls inside the history viewport region. （グリッド上の点が履歴ビューポート領域の内側にあるかどうか） */
export function pointInViewport(point: Point, rect: ViewportRect): boolean {
  return (
    point.y >= rect.y &&
    point.y < rect.y + rect.height &&
    point.x >= rect.x &&
    point.x < rect.x + rect.width
  );
}

/** Clamps a grid point to the viewport interior, for drag extension. （ドラッグで選択を広げるときに、グリッド上の点をビューポート内側に収める） */
export function clampToViewport(point: Point, rect: ViewportRect): Point {
  return {
    x: Math.max(rect.x, Math.min(rect.x + rect.width - 1, point.x)),
    y: Math.max(rect.y, Math.min(rect.y + rect.height - 1, point.y)),
  };
}
