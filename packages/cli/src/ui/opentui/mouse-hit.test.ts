/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mouse-hit.ts の座標変換・当たり判定（hit-test）関数群のテスト。
// ターミナルから届くマウス座標は 1 始まり、レイアウト（描画ツリー）の座標は 0 始まりで、
// さらに画面より高いフレームは下端に固定されて上部がはみ出す。この変換を誤ると
// 「クリックした行と違う行が選ばれる」ため、境界値を細かく固定している。
// mouse-rows.ts（メニューのホバー/クリック）や mouse-scrollbar.ts がこれらの関数を使う。

import { describe, it, expect } from 'vitest';
import {
  frameAnchor,
  terminalRowToLayoutRow,
  terminalToGrid,
  pointInViewport,
  clampToViewport,
  findItemAtLayoutRow,
  resolveListIndex,
  hitTestScrollbar,
  type ScrollbarGeometry,
  type VisibleItemRect,
} from './mouse-hit.js';

// 【補足】フレームアンカー＝レイアウト上端がターミナルのどの行にあるか。
// 収まれば 0、はみ出すと「画面高 - フレーム高」の負の値になる（Ink 版 list-mouse.ts と同じ）。
describe('mouse-hit: frame anchor (list-mouse parity)', () => {
  it('is 0 when the frame fits the terminal (top-anchored)', () => {
    expect(frameAnchor(40, 40)).toBe(0);
    expect(frameAnchor(40, 20)).toBe(0);
  });

  it('is negative when the frame overflows (bottom-pinned)', () => {
    expect(frameAnchor(40, 50)).toBe(-10);
    expect(frameAnchor(24, 100)).toBe(-76);
  });

  it('maps terminal rows through the anchor', () => {
    // Frame fits: row 1 -> layout 0.
    // フレームが収まる場合: ターミナル 1 行目 → レイアウト 0 行目。
    expect(terminalRowToLayoutRow(1, frameAnchor(40, 30))).toBe(0);
    expect(terminalRowToLayoutRow(5, frameAnchor(40, 30))).toBe(4);
    // Frame overflows: top rows scrolled off, anchor -10.
    // フレームがはみ出す場合: 上の 10 行が画面外にあり、アンカーは -10。
    // そのためターミナル 1 行目はレイアウト 10 行目に相当する。
    expect(terminalRowToLayoutRow(1, frameAnchor(40, 50))).toBe(10);
    expect(terminalRowToLayoutRow(40, frameAnchor(40, 50))).toBe(49);
  });

  // 【補足】列は単純に 1 引くだけ、行は 1 引いた上でアンカー補正する（例: 行 3, アンカー -10 → y=12）。
  it('terminalToGrid applies col/row - 1 and the anchor', () => {
    expect(terminalToGrid(1, 1, 40, 30)).toEqual({ x: 0, y: 0 });
    expect(terminalToGrid(7, 3, 40, 50)).toEqual({ x: 6, y: 12 });
  });
});

// 【補足】ビューポート（x=1..10, y=2..6 の矩形）に点が入るか、外の点を境界内に丸め込めるか。
// 丸め込みはドラッグ選択がビューポート外に出たときの範囲拡張に使われる。
describe('mouse-hit: viewport membership / clamp', () => {
  const viewport = { x: 1, y: 2, width: 10, height: 5 };

  it('accepts interior points and rejects exterior ones', () => {
    expect(pointInViewport({ x: 1, y: 2 }, viewport)).toBe(true);
    expect(pointInViewport({ x: 10, y: 6 }, viewport)).toBe(true);
    expect(pointInViewport({ x: 0, y: 2 }, viewport)).toBe(false);
    expect(pointInViewport({ x: 11, y: 2 }, viewport)).toBe(false);
    expect(pointInViewport({ x: 1, y: 1 }, viewport)).toBe(false);
    expect(pointInViewport({ x: 1, y: 7 }, viewport)).toBe(false);
  });

  it('clamps outside points onto the viewport border', () => {
    expect(clampToViewport({ x: -5, y: -5 }, viewport)).toEqual({ x: 1, y: 2 });
    expect(clampToViewport({ x: 99, y: 99 }, viewport)).toEqual({
      x: 10,
      y: 6,
    });
    expect(clampToViewport({ x: 4, y: 3 }, viewport)).toEqual({ x: 4, y: 3 });
  });
});

// 【補足】レイアウト行 → リスト項目 index の解決。複数行項目・隙間・範囲外・無効行を扱う。
describe('mouse-hit: row hit-testing', () => {
  const rects: VisibleItemRect[] = [
    { index: 0, top: 0, height: 1 },
    { index: 1, top: 1, height: 3 }, // multi-line item （複数行の項目: 行 1〜3）
    { index: 2, top: 5, height: 1 }, // gap at row 4 （行 4 は隙間）
  ];

  it('resolves single- and multi-line items', () => {
    expect(findItemAtLayoutRow(rects, 0)).toBe(0);
    expect(findItemAtLayoutRow(rects, 1)).toBe(1);
    expect(findItemAtLayoutRow(rects, 2)).toBe(1);
    expect(findItemAtLayoutRow(rects, 3)).toBe(1);
    expect(findItemAtLayoutRow(rects, 5)).toBe(2);
  });

  it('returns null for gaps and outside rows', () => {
    expect(findItemAtLayoutRow(rects, 4)).toBeNull();
    expect(findItemAtLayoutRow(rects, 6)).toBeNull();
    expect(findItemAtLayoutRow(rects, -1)).toBeNull();
  });

  // 【補足】コンテナは x=2〜21（幅 20）。行が合っていても列が外なら null。
  it('gates interactions outside the container columns', () => {
    const geometry = {
      container: { x: 2, y: 0, width: 20, height: 6 },
      items: rects,
    };
    expect(resolveListIndex(geometry, { x: 2, y: 0 })).toBe(0);
    expect(resolveListIndex(geometry, { x: 21, y: 0 })).toBe(0);
    expect(resolveListIndex(geometry, { x: 1, y: 0 })).toBeNull();
    expect(resolveListIndex(geometry, { x: 22, y: 0 })).toBeNull();
  });

  it('skips disabled rows', () => {
    const geometry = {
      container: { x: 0, y: 0, width: 30, height: 6 },
      items: rects,
    };
    expect(
      resolveListIndex(geometry, { x: 5, y: 2 }, (i) => i === 1),
    ).toBeNull();
    expect(resolveListIndex(geometry, { x: 5, y: 0 }, (i) => i === 1)).toBe(0);
  });
});

// 【補足】スクロールバーのトラック（一番右の 1 列）にマウスが当たったかの判定。
// geometry は 0 始まり、マウス位置は 1 始まりなので、col 79 のトラックには col 80 で当たる。
describe('mouse-hit: scrollbar hit-testing (VirtualizedList parity)', () => {
  const geometry: ScrollbarGeometry = { col: 79, top: 0, height: 10 };

  it('hits only the exact track column within its rows', () => {
    // 1-based terminal coordinates.
    // 1 始まりのターミナル座標で指定している。
    expect(hitTestScrollbar(geometry, { col: 80, row: 1 })).toBe(true);
    expect(hitTestScrollbar(geometry, { col: 80, row: 10 })).toBe(true);
    expect(hitTestScrollbar(geometry, { col: 80, row: 11 })).toBe(false);
    expect(hitTestScrollbar(geometry, { col: 79, row: 1 })).toBe(false);
    expect(hitTestScrollbar(geometry, { col: 81, row: 1 })).toBe(false);
  });

  // 【補足】トラックが top=5 から始まる場合、0 始まり行 5〜8 ＝ 1 始まり行 6〜9 だけがヒットする。
  it('offset tracks only hit inside their row span', () => {
    const offset: ScrollbarGeometry = { col: 10, top: 5, height: 4 };
    expect(hitTestScrollbar(offset, { col: 11, row: 5 })).toBe(false);
    expect(hitTestScrollbar(offset, { col: 11, row: 6 })).toBe(true);
    expect(hitTestScrollbar(offset, { col: 11, row: 9 })).toBe(true);
    expect(hitTestScrollbar(offset, { col: 11, row: 10 })).toBe(false);
  });

  it('no geometry means no hit (content fits the viewport)', () => {
    expect(hitTestScrollbar(null, { col: 80, row: 1 })).toBe(false);
  });
});
