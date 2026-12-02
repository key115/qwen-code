/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Mouse hit-testing parity layer for the OpenTUI renderer (PR1 slice 4).
 *
 * Framework-neutral port of the geometry the ink TUI uses to resolve mouse
 * coordinates onto list rows and scrollbars:
 *  - `list-mouse.ts` (`frameAnchor`, `terminalRowToLayoutRow`,
 *    `findItemAtLayoutRow`) — menu / dialog / completion row hit-testing;
 *  - `selection-coords.ts` (`terminalToGrid`, `pointInViewport`,
 *    `clampToViewport`) — frame-anchor-corrected grid coordinates;
 *  - `VirtualizedList.hitTestScrollbar` — scrollbar-track hit-testing;
 *  - `RowMouseController.resolveIndex` — container-column gating plus
 *    hover (`move`) vs select (`left-press`) dispatch, disabled rows skipped.
 *
 * Pure arithmetic so it can be unit-tested without a renderer.
 *
 * 日本語
 * OpenTUI レンダラー向けのマウス当たり判定（hit-testing）互換レイヤー（PR1 スライス 4）。
 *
 * Ink 版 TUI がマウス座標をリストの行やスクロールバーに対応付けるのに使っている幾何計算を、
 * フレームワーク非依存に移植したもの:
 *  - `list-mouse.ts`（`frameAnchor`, `terminalRowToLayoutRow`, `findItemAtLayoutRow`）—
 *    メニュー / ダイアログ / 補完候補の行の当たり判定
 *  - `selection-coords.ts`（`terminalToGrid`, `pointInViewport`, `clampToViewport`）—
 *    フレームアンカーで補正したグリッド座標
 *  - `VirtualizedList.hitTestScrollbar` — スクロールバーのトラック部分の当たり判定
 *  - `RowMouseController.resolveIndex` — コンテナの列範囲による絞り込みと、
 *    ホバー（`move`）と選択（`left-press`）の振り分け。無効（disabled）行はスキップ。
 *
 * 純粋な算術計算のみなので、レンダラー無しでユニットテストできる。
 */
// 【補足】このファイルの役割: 上記の座標変換・当たり判定の純関数群。
// 利用元は同ディレクトリの mouse-rows.ts（resolveListIndex）と mouse-scrollbar.ts（hitTestScrollbar）。
// 座標系の整理: ターミナルのマウス座標は 1 始まり（1-based）、レイアウト/グリッド座標は 0 始まり。
// フレーム（描画全体）が画面より高い場合は下端揃えになるため、その差分を「アンカー」で補正する。

/** A point in composited-frame (grid/layout) coordinates. （合成済みフレーム（グリッド/レイアウト）座標上の点） */
export interface MousePoint {
  x: number;
  y: number;
}

/** A rectangle in the same 0-based coordinate space as `MousePoint`. （`MousePoint` と同じ 0 始まりの座標空間での矩形） */
export interface MouseRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The 0-based terminal row of the layout's top edge.
 *
 * When the frame overflows the terminal it is bottom-pinned, so its top rows
 * scroll off-screen and the anchor is NEGATIVE (`terminalHeight -
 * frameHeight`); a frame that fits is top-anchored (anchor 0). Parity with
 * `list-mouse.ts#frameAnchor` — the negative value must not be clamped to 0.
 *
 * 日本語
 * レイアウトの上端が位置するターミナル上の行（0 始まり）。
 *
 * フレームがターミナルからはみ出す場合は下端に固定されるため、上側の行は画面外に
 * スクロールアウトし、アンカーは負の値（`terminalHeight - frameHeight`）になる。
 * 収まるフレームは上端揃え（アンカー 0）。`list-mouse.ts#frameAnchor` と同等で、
 * 負の値を 0 に丸めてはいけない。
 * 【補足】例: 画面高 30、フレーム高 50 → アンカー -20。画面 1 行目はレイアウト 20 行目に相当する。
 */
export function frameAnchor(
  terminalHeight: number,
  frameHeight: number,
): number {
  return Math.min(0, terminalHeight - frameHeight);
}

/**
 * Convert a 1-based terminal mouse row into a 0-based layout row, via the
 * frame anchor. Parity with `list-mouse.ts#terminalRowToLayoutRow`.
 *
 * 日本語
 * 1 始まりのターミナル上のマウス行を、フレームアンカーを使って 0 始まりのレイアウト行に変換する。
 * `list-mouse.ts#terminalRowToLayoutRow` と同等。
 */
export function terminalRowToLayoutRow(
  terminalRow1Based: number,
  anchor: number,
): number {
  return terminalRow1Based - 1 - anchor;
}

/**
 * Map a 1-based terminal cell (col, row) to composited-frame grid
 * coordinates. Parity with `selection-coords.ts#terminalToGrid`.
 *
 * 日本語
 * 1 始まりのターミナルのセル（列, 行）を、合成済みフレームのグリッド座標に対応付ける。
 * `selection-coords.ts#terminalToGrid` と同等。
 */
export function terminalToGrid(
  col: number,
  row: number,
  terminalHeight: number,
  frameHeight: number,
): MousePoint {
  const anchor = frameAnchor(terminalHeight, frameHeight);
  return { x: col - 1, y: row - 1 - anchor };
}

/** Whether a grid point falls inside a viewport region. （グリッド上の点がビューポート領域内にあるか） */
export function pointInViewport(point: MousePoint, rect: MouseRect): boolean {
  return (
    point.y >= rect.y &&
    point.y < rect.y + rect.height &&
    point.x >= rect.x &&
    point.x < rect.x + rect.width
  );
}

/** Clamp a grid point to the viewport interior, for drag extension. （ドラッグによる選択範囲の拡張用に、点をビューポート内部へ丸め込む） */
export function clampToViewport(
  point: MousePoint,
  rect: MouseRect,
): MousePoint {
  return {
    x: Math.max(rect.x, Math.min(rect.x + rect.width - 1, point.x)),
    y: Math.max(rect.y, Math.min(rect.y + rect.height - 1, point.y)),
  };
}

/** A visible list item's layout-space vertical span (rows). （表示中のリスト項目が占めるレイアウト空間上の縦方向の範囲（行）） */
export interface VisibleItemRect {
  /** Index into the full items array (not the visible slice). （表示中の部分配列ではなく、全項目配列でのインデックス） */
  index: number;
  /** Top row of the item, in the same 0-based space as the click row. （項目の先頭行。クリック行と同じ 0 始まりの座標空間） */
  top: number;
  /** Item height in rows (>= 1; multi-line items span several rows). （項目の高さ（行数, 1 以上。複数行項目は複数行にまたがる）） */
  height: number;
}

/**
 * Find the item whose row span contains `layoutRow`, or null when the row
 * falls in no item (scroll arrows, gaps, or outside the list). Multi-line
 * items and inter-item gaps are handled without assuming a uniform row
 * height. Parity with `list-mouse.ts#findItemAtLayoutRow`.
 *
 * 日本語
 * `layoutRow` を行範囲に含む項目を探す。どの項目にも当たらない行（スクロール矢印、項目間の隙間、
 * リスト外）なら null を返す。行の高さが一様であることを前提にせず、複数行の項目や項目間の隙間も
 * 正しく扱う。`list-mouse.ts#findItemAtLayoutRow` と同等。
 * 【補足】項目数は画面に見えている分だけなので線形探索で十分。
 */
export function findItemAtLayoutRow(
  rects: readonly VisibleItemRect[],
  layoutRow: number,
): number | null {
  for (const rect of rects) {
    if (layoutRow >= rect.top && layoutRow < rect.top + rect.height) {
      return rect.index;
    }
  }
  return null;
}

/** A list's hit-testing geometry: container bounds plus measured items. （リストの当たり判定用ジオメトリ: コンテナの境界と、計測済みの各項目） */
export interface ListHitGeometry {
  /** Container bounds in layout coordinates (horizontal gating). （レイアウト座標でのコンテナ境界。横方向の絞り込みに使う） */
  container: MouseRect;
  /** Measured item spans, indices already offset by the scroll position. （計測済みの項目範囲。インデックスはスクロール位置分のオフセット適用済み） */
  items: readonly VisibleItemRect[];
}

/**
 * Resolve a layout-space pointer position to a list item index, applying the
 * `RowMouseController` rules: interactions outside the container's columns
 * are ignored (a click elsewhere on the same terminal row must not hijack a
 * selection) and disabled rows are skipped. Returns the item index or null.
 *
 * 日本語
 * レイアウト空間上のポインタ位置をリスト項目のインデックスに解決する。`RowMouseController` の
 * ルールを適用し、コンテナの列範囲外の操作は無視する（同じターミナル行の別の場所をクリックしても
 * 選択を奪ってはいけない）。無効な行もスキップする。項目インデックスか null を返す。
 * 【補足】呼び出し元は mouse-rows.ts の dispatchRowMouseEvent()。
 * `isDisabled?.(index)` はオプショナルチェーン呼び出しで、関数が未指定なら undefined（=無効でない）扱い。
 */
export function resolveListIndex(
  geometry: ListHitGeometry,
  location: MousePoint,
  isDisabled?: (index: number) => boolean,
): number | null {
  const { container, items } = geometry;
  // 【補足】container.width が 0（未計測）の場合は横方向の絞り込みを行わず、行だけで判定する。
  if (
    container.width > 0 &&
    (location.x < container.x || location.x >= container.x + container.width)
  ) {
    return null;
  }
  const index = findItemAtLayoutRow(items, location.y);
  if (index === null || isDisabled?.(index)) return null;
  return index;
}

/**
 * The scrollbar track's geometry in 0-based layout coordinates. Parity with
 * `VirtualizedList#getScrollbarGeometry`: the track occupies the container's
 * rightmost column.
 *
 * 日本語
 * 0 始まりのレイアウト座標でのスクロールバー・トラックのジオメトリ。`VirtualizedList#getScrollbarGeometry`
 * と同等で、トラックはコンテナの一番右の列を占める。
 */
export interface ScrollbarGeometry {
  col: number;
  top: number;
  height: number;
}

/**
 * Hit-test the scrollbar track against a 1-based terminal mouse location.
 * Parity with `VirtualizedList#hitTestScrollbar` (no frame-anchor correction:
 * the track is always in the visible region).
 *
 * 日本語
 * 1 始まりのターミナル上のマウス位置がスクロールバーのトラックに当たっているかを判定する。
 * `VirtualizedList#hitTestScrollbar` と同等（フレームアンカー補正はしない。トラックは常に
 * 表示領域内にあるため）。
 * 【補足】geometry が null（スクロールバー非表示）なら常に false。呼び出し元は mouse-scrollbar.ts。
 */
export function hitTestScrollbar(
  geometry: ScrollbarGeometry | null,
  location: { col: number; row: number },
): boolean {
  if (!geometry) return false;
  const zeroBasedCol = location.col - 1;
  const zeroBasedRow = location.row - 1;
  return (
    zeroBasedCol === geometry.col &&
    zeroBasedRow >= geometry.top &&
    zeroBasedRow < geometry.top + geometry.height
  );
}
