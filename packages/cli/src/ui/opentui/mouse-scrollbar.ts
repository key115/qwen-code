/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Scrollbar drag + wheel parity for the OpenTUI renderer (PR1 slice 4).
 *
 * Framework-neutral port of the scroll intent pipeline the ink TUI's
 * `ScrollableList` + `VirtualizedList` use:
 *  - wheel ticks scroll a fixed number of lines and accumulate (relative);
 *  - a scrollbar press snaps immediately and an ongoing drag is absolute
 *    (the newest reported row wins);
 *  - within one coalesced flush window a drag overrides any queued wheel
 *    delta, and a scrollbar press discards pending wheel intent so a burst
 *    scheduled moments earlier can't yank the view off the clicked row.
 *
 * 日本語
 * OpenTUI レンダラー向けのスクロールバーのドラッグ + マウスホイール対応（Ink 互換、PR1 スライス 4）。
 *
 * Ink 版 TUI の `ScrollableList` + `VirtualizedList` が使うスクロール意図（scroll intent）の
 * パイプラインをフレームワーク非依存に移植したもの:
 *  - ホイールの 1 刻み（tick）は一定行数だけスクロールし、刻みは加算される（相対指定）
 *  - スクロールバーを押すと即座にその位置へジャンプし、続くドラッグは絶対指定
 *    （最後に報告された行が採用される）
 *  - 1 回のまとめ処理（coalesced flush）ウィンドウ内では、ドラッグが保留中のホイール差分より優先され、
 *    スクロールバー押下は保留中のホイール意図を破棄する。直前に予約されたホイールの連打が、
 *    クリックした行からビューを引き離してしまわないようにするため。
 */
// 【補足】このファイルの役割: 生のマウスイベント（押下/離す/移動/ホイール）を受け取り、
// 1 フレームにつき 1 回「scrollTop を絶対値で設定」か「scrollBy で相対移動」かの意図に集約する。
// まとめ処理の考え方は ui/hooks/use-frame-coalesced-flush.ts（Ink 側）と同じ。
// 現時点で OpenTUI 本体からの import は見当たらず、mouse-scrollbar.test.ts からのみ参照されている。

import { hitTestScrollbar, type ScrollbarGeometry } from './mouse-hit.js';

/** Lines scrolled per wheel tick (parity with `ScrollableList`). （ホイール 1 刻みあたりのスクロール行数。`ScrollableList` と同等） */
export const WHEEL_LINES_PER_TICK = 3;

/** The resolved intent of one coalesced scroll flush. （まとめられた 1 回のスクロールフラッシュで確定した意図） */
// 【補足】scrollTop と scrollBy はどちらか一方だけが設定される想定（Java なら 2 種類のサブクラスに相当）。
export interface ScrollIntent {
  /** Absolute scroll target (drag / scrollbar press), or （絶対スクロール位置（ドラッグ / スクロールバー押下）、または） */
  scrollTop?: number;
  /** relative delta (wheel), applied via scrollBy. （相対差分（ホイール）。scrollBy で適用される） */
  scrollBy?: number;
  /** True when the target reaches the bottom (sticky-bottom anchor). （目標が最下部に達したとき true（最下部追従アンカーを有効化）） */
  stickingToBottom?: boolean;
}

/**
 * Map a 1-based terminal scrollbar row to an absolute scroll position.
 * Parity with `VirtualizedList#scrollToScrollbarRow`: the row is clamped into
 * the track, turned into a ratio of the track, scaled by `maxScroll`, and a
 * target at the bottom engages the sticky-bottom anchor. Returns null when
 * there is no scrollable overflow (content fits the viewport).
 *
 * 日本語
 * 1 始まりのターミナル上のスクロールバー行を、絶対スクロール位置に変換する。
 * `VirtualizedList#scrollToScrollbarRow` と同等: 行をトラック内に丸め込み、トラック内の割合に
 * 変換し、`maxScroll` を掛ける。最下部に達した目標は最下部追従（sticky-bottom）アンカーを有効にする。
 * スクロール可能なはみ出しが無い（内容がビューポートに収まる）場合は null を返す。
 * 【補足】例: トラック高 11（トラック内の行 0〜10）、maxScroll 200 でトラック内の行 5 → 比率 0.5 → scrollTop 100。
 */
export function scrollbarRowToScrollTop(
  geometry: ScrollbarGeometry | null,
  terminalRow1Based: number,
  maxScroll: number,
): ScrollIntent | null {
  if (!geometry || maxScroll <= 0) return null;
  const zeroBasedRow = terminalRow1Based - 1;
  const rowInTrack = Math.max(
    0,
    Math.min(geometry.height - 1, zeroBasedRow - geometry.top),
  );
  const scrollRatio = rowInTrack / Math.max(1, geometry.height - 1);
  const newScrollTop = Math.round(scrollRatio * maxScroll);
  if (newScrollTop >= maxScroll) {
    return { scrollTop: maxScroll, stickingToBottom: true };
  }
  return { scrollTop: newScrollTop };
}

export type WheelDirection = 'up' | 'down' | 'left' | 'right';

/**
 * Accumulating scroll-intent controller. Feed raw mouse events, then drain
 * the coalesced intent once per frame (parity with the
 * `useFrameCoalescedFlush` pipeline in `ScrollableList`).
 *
 * 日本語
 * スクロール意図を蓄積するコントローラー。生のマウスイベントを流し込み、フレームごとに 1 回、
 * まとめた意図を取り出す（`ScrollableList` の `useFrameCoalescedFlush` パイプラインと同等）。
 * 【補足】状態: draggingScrollbar（ドラッグ中か）、pendingWheelDelta（未適用のホイール差分）、
 * pendingDragRow（未適用のドラッグ行）。React に依存しない普通のクラスなので単体テストしやすい。
 */
export class ScrollIntentController {
  private draggingScrollbar = false;
  private pendingWheelDelta = 0;
  private pendingDragRow: number | null = null;

  /** True while a scrollbar drag is in progress. （スクロールバーのドラッグ中は true） */
  // 【補足】`get` は TypeScript/JavaScript のゲッター。呼び出し側は `ctrl.isDraggingScrollbar` とプロパティのように読む。
  get isDraggingScrollbar(): boolean {
    return this.draggingScrollbar;
  }

  /**
   * A left press. If it lands on the scrollbar track, begin a drag and apply
   * the absolute target immediately (discarding any queued wheel intent).
   * Returns the immediate intent for a scrollbar press, else null.
   *
   * 日本語
   * 左ボタン押下。スクロールバーのトラック上なら、ドラッグを開始して絶対位置の目標を即座に適用する
   * （保留中のホイール意図は破棄）。スクロールバー押下なら即時の意図を、それ以外は null を返す。
   */
  handlePress(
    geometry: ScrollbarGeometry | null,
    location: { col: number; row: number },
    maxScroll: number,
  ): ScrollIntent | null {
    if (!hitTestScrollbar(geometry, location)) return null;
    this.cancelPending();
    this.draggingScrollbar = true;
    return scrollbarRowToScrollTop(geometry, location.row, maxScroll);
  }

  /** A left release ends any in-progress scrollbar drag. （左ボタンを離すと、進行中のスクロールバードラッグを終了する） */
  handleRelease(): void {
    this.draggingScrollbar = false;
  }

  /** Pointer motion: an absolute drag row is recorded only while dragging. （ポインタ移動: ドラッグ中のときだけ絶対位置のドラッグ行を記録する） */
  // 【補足】複数回の移動があっても最後の行だけが残る（「最新の行が勝つ」）。
  handleMove(row: number): void {
    if (this.draggingScrollbar) {
      this.pendingDragRow = row;
    }
  }

  /** A wheel tick accumulates a relative delta. （ホイール 1 刻みごとに相対差分を加算する） */
  // 【補足】左右（'left' / 'right'）は縦スクロールに関係しないため無視される。
  handleWheel(direction: WheelDirection): void {
    if (direction === 'up') this.pendingWheelDelta -= WHEEL_LINES_PER_TICK;
    else if (direction === 'down')
      this.pendingWheelDelta += WHEEL_LINES_PER_TICK;
  }

  /**
   * Drain the coalesced intent for the current frame. An absolute drag row
   * wins over any queued wheel delta; both reset afterwards. Returns null
   * when there is nothing to apply.
   *
   * 日本語
   * 現在のフレーム分のまとめられた意図を取り出す。絶対位置のドラッグ行は保留中のホイール差分より
   * 優先され、取り出し後は両方ともリセットされる。適用するものが無ければ null を返す。
   */
  flush(
    geometry: ScrollbarGeometry | null,
    maxScroll: number,
  ): ScrollIntent | null {
    const dragRow = this.pendingDragRow;
    const wheelDelta = this.pendingWheelDelta;
    this.pendingDragRow = null;
    this.pendingWheelDelta = 0;
    if (dragRow !== null) {
      return scrollbarRowToScrollTop(geometry, dragRow, maxScroll);
    }
    if (wheelDelta !== 0) return { scrollBy: wheelDelta };
    return null;
  }

  /** Discard any queued wheel/drag intent (parity with `cancelPendingScroll`). （保留中のホイール/ドラッグ意図を破棄する。`cancelPendingScroll` と同等） */
  cancelPending(): void {
    this.pendingWheelDelta = 0;
    this.pendingDragRow = null;
  }
}
