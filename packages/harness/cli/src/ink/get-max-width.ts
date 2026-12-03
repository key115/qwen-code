/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: Yoga（Flexbox レイアウトエンジン）ノードの「内容領域の幅」を求める小さな関数。
// render-node-to-output.ts がテキストの折り返し幅を決めるときに呼ぶ（呼び出し側で画面幅 output.width - x に制限している）。

import { LayoutEdge, type LayoutNode } from './layout/node.js';

/**
 * Returns the yoga node's content width (computed width minus padding and
 * border).
 *
 * Warning: can return a value WIDER than the parent container. In a
 * column-direction flex parent, width is the cross axis — align-items:
 * stretch never shrinks children below their intrinsic size, so the text
 * node overflows (standard CSS behavior). Yoga measures leaf nodes in two
 * passes: the AtMost pass determines width, the Exactly pass determines
 * height. getComputedWidth() reflects the wider AtMost result while
 * getComputedHeight() reflects the narrower Exactly result. Callers that
 * use this for wrapping should clamp to actual available screen space so
 * the rendered line count stays consistent with the layout height.
 */
// Yoga ノードの内容幅（計算済みの幅から内余白と枠線を引いた値）を返す。
// 親コンテナより広い値を返す場合に注意。
// 縦向きのフレックスでは幅は交差軸に当たり、align-items: stretch は子を本来の幅より縮めないため、標準の CSS と同様にテキストがあふれる。
// Yoga は葉ノードの幅を AtMost、高さを Exactly の二段階で求め、getComputedWidth() は広い方、getComputedHeight() は狭い幅での高さを返す。
// 折り返しに使う場合は実際の画面幅に制限し、表示行数とレイアウト上の高さをそろえる。
// 【補足】計算式: 計算済み幅 − 左右の内余白（padding）− 左右の枠線（border）。
const getMaxWidth = (yogaNode: LayoutNode): number => {
  return (
    yogaNode.getComputedWidth() -
    yogaNode.getComputedPadding(LayoutEdge.Left) -
    yogaNode.getComputedPadding(LayoutEdge.Right) -
    yogaNode.getComputedBorder(LayoutEdge.Left) -
    yogaNode.getComputedBorder(LayoutEdge.Right)
  );
};

export default getMaxWidth;
