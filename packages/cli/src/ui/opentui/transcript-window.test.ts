/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./transcript-window.ts の純粋関数 itemOffsets() と
// computeTranscriptWindow()（トランスクリプトの仮想スクロール計算）の単体テスト。
// 「どの項目をマウントするか [start, end)」「上下スペーサー行数 topPad/bottomPad」
// 「実際に画面に見える範囲 [visibleStart, visibleEnd)」が境界条件でも正しいかを確認する。
// 計算が狂うと、画面に隙間が出る・スクロール位置がずれる・マウント数が増えて
// ネイティブバッファが枯渇し画面が真っ白になる、といった不具合につながる。

import { describe, expect, it } from 'vitest';

import {
  ESTIMATED_FIRST_ITEM_ROWS,
  ESTIMATED_ITEM_ROWS,
  computeTranscriptWindow,
  itemOffsets,
} from './transcript-window.js';

// 【補足】テスト用ヘルパー: 先頭項目だけ ESTIMATED_FIRST_ITEM_ROWS 行、残りは rowHeight 行の
// 高さ配列を作り、オフセットとウィンドウ計算結果をまとめて返す。
function windowFor(
  itemCount: number,
  scrollTop: number,
  viewportRows: number,
  rowHeight = ESTIMATED_ITEM_ROWS,
) {
  const heights = Array.from({ length: itemCount }, (_, i) =>
    i === 0 ? ESTIMATED_FIRST_ITEM_ROWS : rowHeight,
  );
  const offsets = itemOffsets(heights);
  return {
    offsets,
    win: computeTranscriptWindow({
      itemCount,
      offsets,
      scrollTop,
      viewportRows,
    }),
  };
}

describe('itemOffsets', () => {
  // 【補足】累積和になること、空配列なら [0]、負の高さは 0 として扱うことを確認。
  it('prefix-sums heights and clamps negatives', () => {
    expect(itemOffsets([])).toEqual([0]);
    expect(itemOffsets([4, 2, 7])).toEqual([0, 4, 6, 13]);
    expect(itemOffsets([4, -9, 3])).toEqual([0, 4, 4, 7]);
  });
});

describe('computeTranscriptWindow', () => {
  // 【補足】項目 0 件ならすべて 0 の空ウィンドウを返す（例外や NaN にならない）。
  it('returns an empty window for an empty transcript', () => {
    expect(
      computeTranscriptWindow({
        itemCount: 0,
        offsets: [0],
        scrollTop: 0,
        viewportRows: 24,
      }),
    ).toEqual({
      start: 0,
      end: 0,
      topPad: 0,
      bottomPad: 0,
      visibleStart: 0,
      visibleEnd: 0,
    });
  });

  // 【補足】全体がビューポートに収まるなら全項目をマウントし、スペーサーは 0。
  it('mounts everything when the transcript fits the viewport', () => {
    const { win } = windowFor(6, 0, 40);
    expect(win).toEqual({
      start: 0,
      end: 6,
      topPad: 0,
      bottomPad: 0,
      visibleStart: 0,
      visibleEnd: 6,
    });
  });

  // 【補足】範囲外の巨大な scrollTop は末尾にクランプされ、マウント数も上限（400）以内に収まる。
  it('clamps an out-of-range scroll position to the bottom', () => {
    const { win } = windowFor(1000, 1e9, 24);
    expect(win.bottomPad).toBe(0);
    expect(win.end).toBe(1000);
    expect(win.end - win.start).toBeLessThanOrEqual(400);
  });

  it('covers the visible rows plus overscan at the bottom', () => {
    const { offsets, win } = windowFor(1000, 0, 24);
    expect(win.start).toBe(0);
    expect(win.topPad).toBe(0);
    // rows 0..(24 + 24 overscan) must all be mounted
    // 0 行目から（表示 24 行 + オーバースキャン 24 行）までがすべてマウントされていること
    expect(offsets[win.end]).toBeGreaterThanOrEqual(48);
    expect(win.bottomPad).toBe(offsets[1000] - offsets[win.end]);
  });

  // 【補足】途中までスクロールした状態では、上下両側にオーバースキャン分の余裕を持って
  // マウントされ、topPad/bottomPad がマウント外の行数と一致すること。
  it('covers the visible rows plus overscan on both sides when scrolled', () => {
    const { offsets, win } = windowFor(1000, 300, 24);
    expect(offsets[win.start]).toBeLessThanOrEqual(300);
    expect(offsets[win.start] + ESTIMATED_ITEM_ROWS).toBeGreaterThan(300 - 24);
    expect(offsets[win.end]).toBeGreaterThanOrEqual(300 + 24 + 24);
    expect(win.topPad).toBe(offsets[win.start]);
    expect(win.bottomPad).toBe(offsets[1000] - offsets[win.end]);
  });

  // 【補足】到達範囲の下端をまたぐ巨大な項目（高さ 500）も、一部でも重なればマウント対象に含める。
  it('includes an item straddling the bottom edge of the reach', () => {
    const heights = [10, 5, 500];
    const offsets = itemOffsets(heights);
    const win = computeTranscriptWindow({
      itemCount: 3,
      offsets,
      scrollTop: 0,
      viewportRows: 20,
    });
    expect(win.end).toBe(3);
    expect(win.bottomPad).toBe(0);
  });

  // 【補足】高さがばらばらでも「topPad + マウント部分 + bottomPad = 全体行数」が厳密に成り立つこと
  // （ずれるとスクロールバーやスクロール位置が狂う）。
  it('keeps the spacer arithmetic exact for mixed heights', () => {
    const heights = [10, 1, 40, 2, 7];
    const offsets = itemOffsets(heights);
    const win = computeTranscriptWindow({
      itemCount: heights.length,
      offsets,
      scrollTop: 11,
      viewportRows: 5,
    });
    expect(offsets[win.end] + win.bottomPad).toBe(offsets[heights.length]);
    expect(offsets[win.start]).toBe(win.topPad);
  });

  // 【補足】MAX_MOUNTED_ITEMS（400）の上限が効く場合、ビューポートの上側を優先して残し、
  // 下側を切り詰めること。スクロール途中と先頭の 2 ケースを確認する。
  it('caps the mounted item count, keeping the top of the viewport', () => {
    const itemCount = 5000;
    const heights = Array.from({ length: itemCount }, () => 1);
    const offsets = itemOffsets(heights);
    // A viewport taller than the cap: no window can cover it, so the top wins.
    // 上限より高いビューポート: どんなウィンドウでも覆いきれないので、上側を優先する。
    const scrolled = computeTranscriptWindow({
      itemCount,
      offsets,
      scrollTop: 2500,
      viewportRows: 500,
    });
    expect(scrolled).toEqual({
      start: 2476,
      end: 2876,
      topPad: 2476,
      bottomPad: 2124,
      visibleStart: 2500,
      visibleEnd: 2876,
    });

    const atTop = computeTranscriptWindow({
      itemCount,
      offsets,
      scrollTop: 0,
      viewportRows: 500,
    });
    expect(atTop).toEqual({
      start: 0,
      end: 400,
      topPad: 0,
      bottomPad: 4600,
      visibleStart: 0,
      visibleEnd: 400,
    });
  });

  // 【補足】visibleStart/visibleEnd はオーバースキャンを含まない「実際に見えている項目」の範囲であること。
  // 高さ 3 行 × 2000 項目、scrollTop=3000 → 1000 番目から 8 項目（24 行）が見える。
  it('reports the visible span without the overscan the mount carries', () => {
    const offsets = itemOffsets(Array.from({ length: 2000 }, () => 3));
    const win = computeTranscriptWindow({
      itemCount: 2000,
      offsets,
      scrollTop: 3000,
      viewportRows: 24,
    });
    expect([win.start, win.end]).toEqual([992, 1016]);
    expect([win.visibleStart, win.visibleEnd]).toEqual([1000, 1008]);
  });

  // 【補足】現実的な高さ（60 行）のビューポートでは上限は効かず、
  // マウント数は「表示行 + 上下オーバースキャン + 1」以内になること。
  it('never binds the cap for a viewport of realistic height', () => {
    const itemCount = 5000;
    const offsets = itemOffsets(Array.from({ length: itemCount }, () => 1));
    for (const scrollTop of [0, 100, 2500, 4900]) {
      const win = computeTranscriptWindow({
        itemCount,
        offsets,
        scrollTop,
        viewportRows: 60,
      });
      expect(win.end - win.start).toBeLessThanOrEqual(60 + 2 * 24 + 1);
    }
  });

  // 【補足】trailingRows（最後の項目の下に描かれる音声入力の範囲表示・ヘルプ行など）も
  // スクロール可能範囲に数え、末尾に張り付いた状態の見える範囲を正しく計算すること。
  it('counts the speech rows painted below the items in the bottom pin', () => {
    const offsets = itemOffsets(Array.from({ length: 30 }, () => 1));
    const win = computeTranscriptWindow({
      itemCount: 30,
      offsets,
      // The sticky pin rests at the end of the scroll content, which carries
      // the range and help rows below the last item.
      // 末尾追従（sticky pin）はスクロール内容の末尾で止まり、その内容には最後の項目の下にある
      // 範囲表示行とヘルプ行が含まれる。
      scrollTop: 32 - 24,
      viewportRows: 24,
      trailingRows: 2,
    });
    expect([win.visibleStart, win.visibleEnd]).toEqual([8, 30]);
  });

  // 【補足】高さ 0 の項目が大量にあってマウント上限に当たっても、visibleStart < visibleEnd が保たれ、
  // 見える範囲がマウント範囲 [start, end) の内側に収まること（逆転すると描画が壊れる）。
  it('keeps the visible span ordered when zero-row turns meet the mount cap', () => {
    const offsets = itemOffsets([
      ...Array.from({ length: 100 }, () => 1),
      ...Array.from({ length: 500 }, () => 0),
      ...Array.from({ length: 400 }, () => 1),
    ]);
    const win = computeTranscriptWindow({
      itemCount: 1000,
      offsets,
      scrollTop: 101,
      viewportRows: 24,
    });
    expect(win.visibleStart).toBeLessThan(win.visibleEnd);
    expect(win.visibleStart).toBeGreaterThanOrEqual(win.start);
    expect(win.visibleEnd).toBeLessThanOrEqual(win.end);
  });
});
