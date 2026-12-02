/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pure geometry helper for mapping a terminal mouse row onto a vertical list of
 * items. The DOM measurement (reading yoga layout via measureElementPosition)
 * lives in the component that owns the refs; this is pure arithmetic so it can
 * be unit-tested without a renderer.
 */

// 日本語（上のヘッダー内の説明の訳）
// 端末のマウスの行を、縦に並んだ項目リストに対応付けるための純粋な幾何計算ヘルパー。
// DOM の計測（measureElementPosition による yoga レイアウトの読み取り）は ref を持つコンポーネント側にあり、
// こちらは純粋な算術なので、レンダラー無しで単体テストできる。
// 【補足】yoga は Ink が使う Flexbox レイアウトエンジン。座標系の整理:
// - 端末のマウス行: 1 始まり（端末の報告形式）
// - レイアウト行: 0 始まりで、Ink のフレーム（描画領域）上端からの行
// 両者のずれ（アンカー）を frameAnchor() で求め、terminalRowToLayoutRow() で変換する。
// 利用元: packages/cli/src/ui/utils/measure-element-position.ts の layoutRowForEvent() など。

/**
 * The 0-based terminal row of the layout's top edge.
 *
 * In alternate-screen mode the frame renders from the top of the screen and, if
 * it overflows, scrolls so its BOTTOM is pinned to the terminal bottom:
 * - fits (`frameHeight <= terminalHeight`): top-anchored → top at row 0 → anchor 0.
 * - overflows (`frameHeight > terminalHeight`): bottom-anchored → the top rows
 *   scroll off → anchor `terminalHeight - frameHeight` (NEGATIVE).
 *
 * So the anchor is `min(0, terminalHeight - frameHeight)` — never positive. The
 * negative value must NOT be clamped to 0 (that was the original bug); the
 * positive value must be (a shorter-than-screen frame is top-anchored, not
 * bottom-anchored).
 *
 * 日本語
 * レイアウトの上端が位置する端末の行（0 始まり）。
 *
 * 代替画面モードではフレームは画面の上から描画され、はみ出す場合は下端が端末の下端に固定されるようスクロールする:
 * - 収まる（`frameHeight <= terminalHeight`）: 上端固定 → 上端は行 0 → アンカー 0
 * - はみ出す（`frameHeight > terminalHeight`）: 下端固定 → 上の行がスクロールで消える →
 *   アンカー `terminalHeight - frameHeight`（負の値）
 *
 * したがってアンカーは `min(0, terminalHeight - frameHeight)` で、決して正にならない。負の値を 0 に
 * 切り上げては「ならない」（それが元のバグだった）。正の値は 0 にする必要がある（画面より低いフレームは
 * 下端固定ではなく上端固定なので）。
 */
export function frameAnchor(
  terminalHeight: number,
  frameHeight: number,
): number {
  return Math.min(0, terminalHeight - frameHeight);
}

/**
 * Convert a 1-based terminal mouse row into a 0-based layout row (directly
 * comparable to a measured element's `y`), via the frame anchor.
 *
 * 日本語
 * 1 始まりの端末マウス行を、フレームのアンカーを使って 0 始まりのレイアウト行
 * （計測した要素の `y` と直接比較できる値）に変換する。
 * 【補足】例: 端末 30 行・フレーム 40 行（アンカー −10）で 1 行目をクリック → 1 − 1 − (−10) = 10 行目。
 */
export function terminalRowToLayoutRow(
  terminalRow1Based: number,
  anchor: number,
): number {
  return terminalRow1Based - 1 - anchor;
}

/** A visible list item's layout-space vertical span (rows). （表示中のリスト項目が占めるレイアウト空間上の縦の範囲（行）） */
export interface VisibleItemRect {
  /** Index into the full items array (not the visible slice). （表示中の部分ではなく、全項目配列でのインデックス） */
  index: number;
  /** Top row of the item, in the same 0-based space as the click row. （項目の上端の行。クリック行と同じ 0 始まりの座標系） */
  top: number;
  /** Item height in rows (>= 1; multi-line items span several rows). （項目の高さ（行数）。1 以上で、複数行の項目は複数行にまたがる） */
  height: number;
}

/**
 * Find the item whose row span contains `layoutRow`, or null if the row falls
 * in no item (scroll arrows, gaps, or outside the list). Iterates measured
 * rects so multi-line items and inter-item gaps are handled without assuming a
 * uniform row height.
 *
 * 日本語
 * 行範囲に `layoutRow` を含む項目を探す。どの項目にも当たらない（スクロール矢印、隙間、リストの外）なら null。
 * 計測済みの矩形を順に調べるので、複数行の項目や項目間の隙間も、行の高さが一定だと仮定せずに扱える。
 */
export function findItemAtLayoutRow(
  rects: VisibleItemRect[],
  layoutRow: number,
): number | null {
  for (const rect of rects) {
    if (layoutRow >= rect.top && layoutRow < rect.top + rect.height) {
      return rect.index;
    }
  }
  return null;
}
