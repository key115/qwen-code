/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mouse-scrollbar.ts のテスト。
// - scrollbarRowToScrollTop: スクロールバーのどの行を押した/ドラッグしたかを scrollTop（絶対位置）に変換
// - ScrollIntentController: ホイール（相対）とドラッグ（絶対）の入力を溜め、flush() で 1 回分の
//   スクロール意図にまとめるコントローラー。Ink 版 ScrollableList/VirtualizedList と同じ優先順位
//   （ドラッグ > ホイール、押下で保留中ホイールを破棄）になることを確認する。

import { describe, it, expect } from 'vitest';
import {
  WHEEL_LINES_PER_TICK,
  ScrollIntentController,
  scrollbarRowToScrollTop,
} from './mouse-scrollbar.js';
import type { ScrollbarGeometry } from './mouse-hit.js';

// 【補足】高さ 11 のトラック（トラック内の行 0〜10）。割合計算は 行/10 になるので値が切りの良い数になる。
const geometry: ScrollbarGeometry = { col: 79, top: 0, height: 11 };

describe('scrollbarRowToScrollTop: drag mapping (VirtualizedList parity)', () => {
  // 【補足】ターミナル行 6（0 始まり 5）→ 5/10 = 50% → maxScroll 100 の 50。
  it('maps track rows proportionally onto the scroll range', () => {
    expect(scrollbarRowToScrollTop(geometry, 1, 100)).toEqual({ scrollTop: 0 });
    expect(scrollbarRowToScrollTop(geometry, 6, 100)).toEqual({
      scrollTop: 50,
    });
    expect(scrollbarRowToScrollTop(geometry, 2, 100)).toEqual({
      scrollTop: 10,
    });
  });

  it('clamps presses above/below the track into it', () => {
    expect(scrollbarRowToScrollTop(geometry, 0, 100)).toEqual({ scrollTop: 0 });
    expect(scrollbarRowToScrollTop(geometry, 99, 100)).toEqual({
      scrollTop: 100,
      stickingToBottom: true,
    });
  });

  // 【補足】最下行まで行くと stickingToBottom: true（以後、新しい出力が来ても最下部に追従する）。
  // 1 行手前（行 10）では追従は有効にならない。
  it('engages the sticky-bottom anchor at the end of the track', () => {
    expect(scrollbarRowToScrollTop(geometry, 11, 100)).toEqual({
      scrollTop: 100,
      stickingToBottom: true,
    });
    expect(scrollbarRowToScrollTop(geometry, 10, 100)).toEqual({
      scrollTop: 90,
    });
  });

  it('yields no intent when content fits or there is no track', () => {
    expect(scrollbarRowToScrollTop(geometry, 5, 0)).toBeNull();
    expect(scrollbarRowToScrollTop(null, 5, 100)).toBeNull();
  });

  // 【補足】高さ 1 のトラックでは割合計算の分母が 0 になるため、Math.max(1, ...) で 0 除算を防いでいる。
  it('handles a single-row track without dividing by zero', () => {
    const tiny: ScrollbarGeometry = { col: 0, top: 0, height: 1 };
    expect(scrollbarRowToScrollTop(tiny, 1, 40)).toEqual({ scrollTop: 0 });
  });
});

describe('ScrollIntentController: the coalesced pipeline (ScrollableList parity)', () => {
  // 【補足】ホイールは相対移動。down 2 回 → 2 × 3 行 = scrollBy 6 にまとまる。
  it('accumulates wheel ticks as a relative delta', () => {
    const c = new ScrollIntentController();
    c.handleWheel('down');
    c.handleWheel('down');
    expect(c.flush(geometry, 100)).toEqual({
      scrollBy: 2 * WHEEL_LINES_PER_TICK,
    });
    c.handleWheel('up');
    c.handleWheel('down');
    expect(c.flush(geometry, 100)).toBeNull(); // -3 + 3 = 0 （上下で打ち消し合い、移動量 0 なので意図なし）
  });

  // 【補足】横ホイール（left/right）は元の Ink 実装と同じく無視する。
  it('ignores horizontal wheel ticks like the original', () => {
    const c = new ScrollIntentController();
    c.handleWheel('left');
    c.handleWheel('right');
    expect(c.flush(geometry, 100)).toBeNull();
  });

  // 【補足】flush() で取り出した意図は消費済みとなり、2 回目の flush では何も返らない。
  it('flush resets pending intent', () => {
    const c = new ScrollIntentController();
    c.handleWheel('down');
    c.flush(geometry, 100);
    expect(c.flush(geometry, 100)).toBeNull();
  });

  // 【補足】スクロールバー押下は flush を待たず即時に scrollTop を返し、ドラッグ状態に入る。
  it('a scrollbar press applies immediately and cancels queued wheel intent', () => {
    const c = new ScrollIntentController();
    c.handleWheel('down');
    c.handleWheel('down');
    const immediate = c.handlePress(geometry, { col: 80, row: 6 }, 100);
    expect(immediate).toEqual({ scrollTop: 50 });
    expect(c.isDraggingScrollbar).toBe(true);
    // The queued +6 wheel burst must not fire after the press took over.
    // 押下が主導権を取った後に、溜まっていた +6 のホイール連打が発火してはならない。
    expect(c.flush(geometry, 100)).toBeNull();
  });

  // 【補足】トラック外（col 1）の押下はドラッグを開始せず、その後の move も記録されない。
  it('a press off the track starts no drag', () => {
    const c = new ScrollIntentController();
    expect(c.handlePress(geometry, { col: 1, row: 6 }, 100)).toBeNull();
    expect(c.isDraggingScrollbar).toBe(false);
    c.handleMove(6);
    expect(c.flush(geometry, 100)).toBeNull();
  });

  // 【補足】ドラッグは絶対位置なので、行 3 → 行 6 と動いたら最後の行 6（=50）だけが採用される。
  it('drag motion is absolute — the newest row wins', () => {
    const c = new ScrollIntentController();
    c.handlePress(geometry, { col: 80, row: 1 }, 100);
    c.handleMove(3);
    c.handleMove(6);
    expect(c.flush(geometry, 100)).toEqual({ scrollTop: 50 });
  });

  // 【補足】同じ flush ウィンドウにホイールとドラッグがあれば、ドラッグ（絶対位置）が優先される。
  it('an absolute drag overrides a queued wheel delta in the same window', () => {
    const c = new ScrollIntentController();
    c.handlePress(geometry, { col: 80, row: 1 }, 100);
    c.handleWheel('down');
    c.handleMove(11);
    expect(c.flush(geometry, 100)).toEqual({
      scrollTop: 100,
      stickingToBottom: true,
    });
  });

  // 【補足】ボタンを離したらドラッグ終了。以降の move はスクロールに影響しない。
  it('release ends the drag; later motion is not recorded', () => {
    const c = new ScrollIntentController();
    c.handlePress(geometry, { col: 80, row: 1 }, 100);
    c.handleRelease();
    expect(c.isDraggingScrollbar).toBe(false);
    c.handleMove(6);
    expect(c.flush(geometry, 100)).toBeNull();
  });

  // 【補足】cancelPending() は保留中のホイール・ドラッグ意図を両方とも捨てる（画面切替時などの後始末用【推測】）。
  it('cancelPending drops queued wheel and drag intent', () => {
    const c = new ScrollIntentController();
    c.handlePress(geometry, { col: 80, row: 1 }, 100);
    c.handleMove(6);
    c.handleWheel('down');
    c.cancelPending();
    expect(c.flush(geometry, 100)).toBeNull();
  });
});
