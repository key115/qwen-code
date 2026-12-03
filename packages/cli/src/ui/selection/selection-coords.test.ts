/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  terminalToGrid,
  pointInViewport,
  clampToViewport,
} from './selection-coords.js';

// 【補足】このファイルの役割: ./selection-coords.ts の座標変換用純粋関数をテストする。
//   - terminalToGrid: マウスイベントの 1 始まり端末座標 → フレームの 0 始まりグリッド座標
//   - pointInViewport: クリック位置が履歴表示領域（ビューポート）の内側か
//   - clampToViewport: ドラッグで領域外に出た位置を領域内に切り詰める
// これらは ./use-text-selection.tsx のマウス処理から呼ばれ、ずれると選択範囲が 1 行・1 列ずれる。

describe('terminalToGrid', () => {
  // 【補足】フレームが端末に収まる場合は、1 始まり→0 始まりに 1 引くだけ。
  it('maps directly when the frame fits the terminal (anchor 0)', () => {
    // terminalHeight 30 >= frameHeight 10 -> anchor 0
    // 端末の高さ 30 ≥ フレームの高さ 10 なのでアンカー（ずらし量）は 0。
    expect(terminalToGrid(5, 3, 30, 10)).toEqual({ x: 4, y: 2 });
  });

  // 【補足】フレームが端末より高いと下端揃えで表示され、上側がはみ出す。その分だけ
  // 端末の行番号にオフセットを足してフレームの行に変換することを確認する。
  it('offsets by the negative anchor when the frame overflows (bottom-pinned)', () => {
    // terminalHeight 30 < frameHeight 50 -> anchor = -20;
    // terminal row 1 shows frame row 20.
    // 端末の高さ 30 < フレームの高さ 50 なのでアンカー = -20。
    // 端末の 1 行目にはフレームの 20 行目が表示されている（最終行 30 → フレーム 49 行目）。
    expect(terminalToGrid(1, 1, 30, 50)).toEqual({ x: 0, y: 20 });
    expect(terminalToGrid(1, 30, 30, 50)).toEqual({ x: 0, y: 49 });
  });
});

// 【補足】ビューポート外（入力欄やステータス行など）のクリックで選択が始まらないようにする判定。
describe('pointInViewport', () => {
  const rect = { x: 0, y: 2, width: 40, height: 10 };

  it('accepts a point inside the viewport', () => {
    expect(pointInViewport({ x: 5, y: 5 }, rect)).toBe(true);
  });

  it('rejects points above, below, or past the right edge', () => {
    expect(pointInViewport({ x: 5, y: 1 }, rect)).toBe(false); // above （上側）
    expect(pointInViewport({ x: 5, y: 12 }, rect)).toBe(false); // below （下側。y=2 + 高さ 10 = 12 は範囲外）
    expect(pointInViewport({ x: 40, y: 5 }, rect)).toBe(false); // right edge exclusive （右端 x=40 は含まない半開区間）
  });
});

// 【補足】ドラッグ中にマウスがビューポート外へ出ても、選択の端点を領域内に留める。
describe('clampToViewport', () => {
  const rect = { x: 2, y: 2, width: 10, height: 5 };

  // 【補足】右下は x=2+10-1=11, y=2+5-1=6、左上は (2, 2) に切り詰められる。

  it('clamps a point outside the viewport to its interior', () => {
    expect(clampToViewport({ x: 100, y: 100 }, rect)).toEqual({ x: 11, y: 6 });
    expect(clampToViewport({ x: -5, y: -5 }, rect)).toEqual({ x: 2, y: 2 });
  });

  it('leaves an interior point unchanged', () => {
    expect(clampToViewport({ x: 5, y: 4 }, rect)).toEqual({ x: 5, y: 4 });
  });
});
