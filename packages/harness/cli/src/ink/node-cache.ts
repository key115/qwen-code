/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: 前回描画したときの各ノードの位置・大きさをキャッシュし、
// 「変化していない部分は前フレームの画面からコピー（blit）する」最適化と、削除されたノード跡の消去を支える。
// - render-node-to-output.ts が描画時に nodeCache を読み書きし、pendingClears を消費する。
// - dom.ts のノード削除処理が addPendingClear() で消去予定の矩形を登録する。
// - renderer.ts がフレームごとに consumeAbsoluteRemovedFlag() を呼び、blit を無効化するか決める。

import type { DOMElement } from './dom.js';
import type { Rectangle } from './layout/geometry.js';

/**
 * Cached layout bounds for each rendered node (used for blit + clearing).
 * `top` is the yoga-local getComputedTop() — stored so ScrollBox viewport
 * culling can skip yoga reads for clean children whose position hasn't
 * shifted (O(dirty) instead of O(mounted) first-pass).
 */
// 描画済みノードごとにレイアウトの境界を保持し、画面領域の転送と消去に使う。
// top は Yoga のローカルな getComputedTop()。
// 位置が変わらず再計算も不要な子を ScrollBox の表示範囲判定で Yoga から読み直さず、最初の走査をマウント数に比例する処理から変更ノード数に比例する処理にする。
export type CachedLayout = {
  x: number;
  y: number;
  width: number;
  height: number;
  top?: number;
};

// 【補足】WeakMap はキー（DOMElement）への参照を弱く持つ Map。ノードが他から参照されなくなれば
// エントリーごと GC で回収されるので、削除済みノードのキャッシュを手動で消す必要がない（Java の WeakHashMap に相当）。
export const nodeCache = new WeakMap<DOMElement, CachedLayout>();

/** Rects of removed children that need clearing on next render */
// 次の描画時に消す必要がある、削除済みの子の矩形。
export const pendingClears = new WeakMap<DOMElement, Rectangle[]>();

/**
 * Set when a pendingClear is added for an absolute-positioned node.
 * Signals renderer to disable blit for the next frame: the removed node
 * may have painted over non-siblings (e.g. an overlay over a ScrollBox
 * earlier in tree order), so their blits from prevScreen would restore
 * the overlay's pixels. Normal-flow removals are already handled by
 * hasRemovedChild at the parent level; only absolute positioning paints
 * cross-subtree. Reset at the start of each render.
 */
// 絶対配置のノードを消去予定に加えるときに設定し、次フレームの画面領域の転送を止める。
// 削除した要素が兄弟以外の領域に重なっていた場合、以前の画面を転送すると、たとえば前の ScrollBox 上に重なっていた要素の画素が復活する。
// 通常配置の削除は親の hasRemovedChild が扱い、部分木をまたぐ描画は絶対配置だけ。
// 各描画の初めにリセットする。
let absoluteNodeRemoved = false;

// 【補足】parent の下で削除された子の矩形 rect を、次の描画で消去するよう登録する。
export function addPendingClear(
  parent: DOMElement,
  rect: Rectangle,
  isAbsolute: boolean,
): void {
  const existing = pendingClears.get(parent);
  if (existing) {
    existing.push(rect);
  } else {
    pendingClears.set(parent, [rect]);
  }
  if (isAbsolute) {
    absoluteNodeRemoved = true;
  }
}

// 【補足】フラグを読み取ると同時に false へ戻す（read-and-reset）。renderer.ts の描画開始時に 1 回呼ばれる。
export function consumeAbsoluteRemovedFlag(): boolean {
  const had = absoluteNodeRemoved;
  absoluteNodeRemoved = false;
  return had;
}
