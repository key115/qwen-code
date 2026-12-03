/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import type { DOMElement } from '../dom.js';

// 【補足】このファイルの役割: 端末 UI 上の要素の位置とサイズ（端末セル単位の x, y, width, height）を求める。
// ink/index.ts から公開され、src/ui/contexts/ScrollProvider.tsx がマウス操作（クリック・ホイール）の
// 当たり判定で「どのスクロール領域の上か」を調べるのに使う。

/**
 * Get the bounding box of a DOMElement relative to the viewport.
 *
 * The ink engine doesn't have a dedicated `getBoundingBox` — this utility
 * walks up the yoga layout tree to compute the element's absolute position
 * (left, top) and reads its computed width/height.
 */
// DOMElement の表示領域に対する外接矩形を取得する。
// エンジンに専用の getBoundingBox はないため、Yoga ツリーの親をたどって left と top の絶対位置を算出し、計算済みの幅と高さを読む。
export function getBoundingBox(node: DOMElement): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const yogaNode = node.yogaNode;
  if (!yogaNode) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }

  // Called from mouse handlers, which fire between frames. Layout is only
  // recomputed per frame now, so hit-testing has to ask for it explicitly or
  // a click during a fast stream would resolve against stale rectangles.
  // マウスハンドラーはフレームの合間に発火する。
  // レイアウトの再計算はフレーム単位になったので、当たり判定の際には明示的に最新の計算を依頼する。
  // そうしないと高速な受信中のクリックで古い矩形を使ってしまう。
  // 【補足】ルート要素までたどり、ensureLayout があれば呼んでレイアウトを最新化する
  // （`?.()` はメソッドが存在するときだけ呼ぶオプショナル呼び出し）。
  let root: DOMElement = node;
  while (root.parentNode) root = root.parentNode;
  root.ensureLayout?.();

  const width = yogaNode.getComputedWidth();
  const height = yogaNode.getComputedHeight();

  // Walk up the layout tree to compute absolute position
  // レイアウトツリーを親方向にたどり、絶対位置を求める。
  let x = yogaNode.getComputedLeft();
  let y = yogaNode.getComputedTop();

  // 【補足】Yoga の getComputedLeft/Top は親要素からの相対位置なので、祖先の値を足し合わせて画面上の絶対位置にする。
  let parent = node.parentNode;
  while (parent) {
    if (parent.yogaNode) {
      x += parent.yogaNode.getComputedLeft();
      y += parent.yogaNode.getComputedTop();
    }
    parent = parent.parentNode;
  }

  return { x, y, width, height };
}
