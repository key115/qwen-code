/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { type DOMElement } from 'ink';
import { type MouseEvent } from './mouse.js';
import {
  layoutRowForEvent,
  measureElementPosition,
  type ElementMetrics,
} from './measure-element-position.js';
import { findItemAtLayoutRow, type VisibleItemRect } from './list-mouse.js';

// 【補足】このファイルの役割: 端末のマウスイベント（クリック位置の列・行）が、Ink で描画した
// 複数の子要素のうちどれに当たったか（ヒットテスト）を判定する共通処理。
// 呼び出し元: ui/components/shared/RowMouseController.tsx（リストの行のクリック）、
// ui/components/CompletionCategoryMouseController.tsx（補完候補のカテゴリタブのクリック）。
// 座標変換は ./measure-element-position.ts、行範囲の検索は ./list-mouse.ts に委譲している。

// 【補足】ヒット判定の方式。'rect' は矩形全体（横位置も見る。タブ用）、'row' は縦方向の行範囲だけ
// （リストの行用。横はコンテナの範囲チェックのみ）。
type ElementHitMode = 'rect' | 'row';

// 【補足】点が矩形内にあるか。右端・下端は含まない半開区間 [x, x+width) で判定する。
function containsPoint(
  rect: ElementMetrics,
  point: { x: number; y: number },
): boolean {
  const containsRow = point.y >= rect.y && point.y < rect.y + rect.height;
  return containsRow && point.x >= rect.x && point.x < rect.x + rect.width;
}

/**
 * Resolve a terminal mouse event to the measured child element it hits.
 *
 * Both completion rows and their category tabs live in the same alternate-
 * screen layout, so they must share the SGR coordinate conversion, container
 * column bound, frame-anchor correction, and degenerate-rectangle handling.
 * Row lists use the child's vertical span after the container column check;
 * tabs use the child's full rectangle.
 *
 * 日本語
 * 端末のマウスイベントを、それが当たった計測済みの子要素に解決する。
 *
 * 補完候補の行とそのカテゴリタブは同じ代替画面（alternate screen）のレイアウト内にあるため、
 * SGR 座標の変換、コンテナの列範囲の制限、フレームアンカーの補正、退化した（幅や高さが 0 の）
 * 矩形の扱いを共通にしなければならない。行リストはコンテナの列チェックの後で子要素の縦方向の範囲を使い、
 * タブは子要素の矩形全体を使う。
 *
 * 【補足】引数と戻り値:
 *   - container: 子要素を含むコンテナの DOM 要素（未マウントなら null → 常に null を返す）
 *   - elements: 判定対象の子要素（ref 未設定の null は飛ばす）
 *   - event: col / row は 1 始まりの端末座標（SGR マウス形式）。x は 0 始まりに直す
 *   - mode: 'row' か 'rect'
 *   - indexOffset: 'row' モードで返すインデックスに足す値。RowMouseController は scrollOffset
 *     （全リスト中の最初の表示項目の位置）を渡し、表示位置を全リスト上のインデックスに変換する
 *   - 戻り値: 当たった要素のインデックス。どれにも当たらなければ null
 * 【補足】'rect' モードでは indexOffset を足さずに elements 内のインデックスをそのまま返す。
 */
export function findElementAtMouseEvent(
  container: DOMElement | null,
  elements: ReadonlyArray<DOMElement | null>,
  event: Pick<MouseEvent, 'col' | 'row'>,
  terminalHeight: number,
  mode: ElementHitMode,
  indexOffset = 0,
): number | null {
  if (!container) return null;

  const point = {
    x: event.col - 1,
    y: layoutRowForEvent(container, event.row, terminalHeight),
  };
  const containerRect = measureElementPosition(container);
  // 【補足】コンテナの横範囲外なら対象外。幅 0（計測できていない）のときはこのチェックを省く。
  if (
    containerRect.width > 0 &&
    (point.x < containerRect.x ||
      point.x >= containerRect.x + containerRect.width)
  ) {
    return null;
  }

  // 【補足】'row' モード: 高さのある子要素の縦範囲を集め、クリック行を含む項目を探す。
  if (mode === 'row') {
    const rects: VisibleItemRect[] = [];
    for (let index = 0; index < elements.length; index++) {
      const element = elements[index];
      if (!element) continue;
      const rect = measureElementPosition(element);
      if (rect.height <= 0) continue;
      rects.push({
        index: indexOffset + index,
        top: rect.y,
        height: rect.height,
      });
    }
    return findItemAtLayoutRow(rects, point.y);
  }

  // 【補足】'rect' モード: 幅・高さのある子要素の矩形に点が含まれるかを順に調べる。
  for (let index = 0; index < elements.length; index++) {
    const element = elements[index];
    if (!element) continue;
    const rect = measureElementPosition(element);
    if (rect.height <= 0 || rect.width <= 0) continue;
    if (containsPoint(rect, point)) return index;
  }

  return null;
}
