/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ScreenSelection } from 'ink';

// 【補足】このファイルの役割: テキスト選択の状態（どこから・どこまで・ドラッグ中か・選択単位）を
// 保持する、UI に依存しない純粋なステートマシン。
// 呼び出し元: ./use-text-selection.tsx（マウスイベントに応じて start/extend/finish/clear を呼ぶ）。
// Point 型は ./selection-coords.ts や ../context-menu/ContentMouseController.tsx でも使われる。

/** A point in composited-frame coordinates: column `x`, grid row `y`. （合成フレーム座標上の点: 列 `x`、グリッド行 `y`） */
export interface Point {
  x: number;
  y: number;
}

/**
 * Selection granularity. `char` follows the pointer; `word` and `line` snap the
 * range to word/line boundaries (double/triple click, added in M4).
 *
 * 日本語
 * 選択の粒度。`char` はポインタ位置にそのまま追従し、`word` と `line` は範囲を
 * 単語 / 行の境界に合わせる（ダブル / トリプルクリック。M4 で追加）。
 * 【補足】文字列リテラルのユニオン型で、Java の enum に近い役割を持つ（実体はただの文字列）。
 */
export type SelectionMode = 'char' | 'word' | 'line';

/** Reading-order selection range, inclusive on both ends. （読み順に並べた選択範囲。両端を含む） */
export type NormalizedSelection = ScreenSelection;

/**
 * The anchor/focus selection model in visible-frame coordinates. The state is
 * pure: coordinate mapping (terminal → frame) and clearing on scroll live in the
 * hook that drives it. In VP mode (B1) the selection is visible-region only and
 * is cleared on scroll, so frame coordinates are sufficient.
 *
 * 日本語
 * 可視フレーム座標での anchor（起点）/ focus（現在点）方式の選択モデル。状態は純粋で、
 * 座標変換（ターミナル → フレーム）やスクロール時のクリアは、これを操作するフック側が持つ。
 * VP モード（B1）では選択は可視領域のみに限られ、スクロールでクリアされるので、
 * フレーム座標だけで十分である。
 *
 * 【補足】ライフサイクル: マウス押下で start() → ドラッグ中に extend() → マウス離しで finish()。
 * anchor はドラッグ開始点で固定、focus はドラッグに追従する。anchor が focus より後ろ
 * （上方向や左方向へのドラッグ）でもよく、normalized() で読み順に並べ替える。
 */
export class SelectionState {
  anchor: Point | null = null;
  focus: Point | null = null;
  dragging = false;
  mode: SelectionMode = 'char';

  start(point: Point, mode: SelectionMode = 'char'): void {
    this.anchor = point;
    this.focus = point;
    this.dragging = true;
    this.mode = mode;
  }

  extend(point: Point): void {
    if (this.anchor) {
      this.focus = point;
    }
  }

  finish(): void {
    this.dragging = false;
  }

  clear(): void {
    this.anchor = null;
    this.focus = null;
    this.dragging = false;
    this.mode = 'char';
  }

  get isEmpty(): boolean {
    return this.anchor === null || this.focus === null;
  }

  /** True when the selection is a single point (a click with no drag). （選択が 1 点だけのとき（ドラッグなしのクリック）に true） */
  // 【補足】`this.anchor!` の `!` は非 null アサーション（non-null assertion）。直前の
  // !this.isEmpty で null でないことは確認済みだが、getter 経由のためコンパイラが推論できないので明示している。
  get isCollapsed(): boolean {
    return (
      !this.isEmpty &&
      this.anchor!.x === this.focus!.x &&
      this.anchor!.y === this.focus!.y
    );
  }

  /**
   * A collapsed range is a real single-cell span in word/line mode, but only a
   * bare click in char mode.
   *
   * 日本語
   * 1 点に縮退した範囲は、word/line モードでは実際の 1 セル範囲（単語・行に広げられる前提）だが、
   * char モードでは単なるクリックにすぎない。
   */
  get isBareClick(): boolean {
    return this.isCollapsed && this.mode === 'char';
  }

  /** Anchor/focus ordered into reading order, or null when empty. （anchor/focus を読み順（上→下、左→右）に並べたもの。空なら null） */
  normalized(): NormalizedSelection | null {
    if (!this.anchor || !this.focus) {
      return null;
    }
    const { anchor, focus } = this;
    const anchorFirst =
      anchor.y < focus.y || (anchor.y === focus.y && anchor.x <= focus.x);
    const start = anchorFirst ? anchor : focus;
    const end = anchorFirst ? focus : anchor;
    return { sx: start.x, sy: start.y, ex: end.x, ey: end.y };
  }
}
