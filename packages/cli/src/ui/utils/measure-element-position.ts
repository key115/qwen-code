/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Shim for ink PR #968 (vadimdemedes/ink#968): extends measureElement()
 * to return {x, y, width, height}. Once the upstream PR is merged and
 * ink is upgraded, replace usages with `measureElement` from 'ink'
 * and delete this file.
 */

// 日本語（上のヘッダー内の説明の訳）
// Ink の PR #968（vadimdemedes/ink#968）の代替実装（shim）: measureElement() を拡張して
// {x, y, width, height} を返す。上流の PR がマージされ Ink を更新したら、利用箇所を 'ink' の
// `measureElement` に置き換えて、このファイルを削除すること。
// 【補足】このファイルの役割: Ink の要素（<Box>）の画面上の位置とサイズを yoga レイアウトから求め、
// マウスイベントの行をレイアウト行に変換する。クリックやホイールの当たり判定に使われる。
// 利用元: packages/cli/src/ui/components/shared/VirtualizedList.tsx、TextInputMouseController.tsx、
// ui/components/MainContent.tsx、ui/utils/mouse-hit.ts など。

import { type DOMElement } from 'ink';
import { frameAnchor, terminalRowToLayoutRow } from './list-mouse.js';

export interface ElementMetrics {
  /** Horizontal position (0-based column) within the live layout region. （ライブレイアウト領域内での横位置（0 始まりの列）） */
  x: number;
  /** Vertical position (0-based row) within the live layout region. （ライブレイアウト領域内での縦位置（0 始まりの行）） */
  y: number;
  /** Element width in columns. （要素の幅（列数）） */
  width: number;
  /** Element height in rows. （要素の高さ（行数）） */
  height: number;
}

/**
 * Measure the layout metrics of a `<Box>` element, including its position
 * within the live layout region.
 *
 * Coordinates are computed by walking up the yoga parent chain and
 * accumulating each ancestor's offset. In alternate-screen mode these
 * equal viewport coordinates directly; in inline mode callers must
 * subtract the live region's viewport anchor from mouse event rows.
 *
 * Must be called from post-render code (useEffect, useLayoutEffect,
 * input handlers, timer callbacks) — returns zeroes during render.
 *
 * 日本語
 * `<Box>` 要素のレイアウト寸法を、ライブレイアウト領域内での位置も含めて計測する。
 *
 * 座標は yoga の親の連鎖を上へ辿り、各祖先のオフセットを積算して求める。代替画面モードではこれが
 * そのままビューポート座標になる。インラインモードでは、呼び出し側がマウスイベントの行から
 * ライブ領域のビューポートのアンカーを差し引く必要がある。
 *
 * 描画後に実行されるコード（useEffect、useLayoutEffect、入力ハンドラー、タイマーのコールバック）から
 * 呼ぶこと — 描画中は 0 を返す（レイアウト計算がまだ済んでいないため）。
 */
export function measureElementPosition(node: DOMElement): ElementMetrics {
  const { yogaNode } = node;

  if (!yogaNode) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }

  let x = yogaNode.getComputedLeft();
  let y = yogaNode.getComputedTop();

  let current = node.parentNode;
  while (current) {
    if (current.yogaNode) {
      x += current.yogaNode.getComputedLeft();
      y += current.yogaNode.getComputedTop();
    }
    current = current.parentNode;
  }

  return {
    x,
    y,
    width: yogaNode.getComputedWidth(),
    height: yogaNode.getComputedHeight(),
  };
}

/**
 * Height (in rows) of the Ink live frame — the computed height of the root of
 * the yoga tree that `node` belongs to.
 *
 * In alternate-screen mode the frame is bottom-anchored to the terminal, so the
 * frame top sits at `terminalHeight - frameHeight` (see utils/list-mouse.ts
 * `frameAnchor`). When the frame is TALLER than the terminal that value is
 * negative — the top rows are scrolled off the top edge — which is exactly the
 * correction needed to map mouse rows back onto layout rows.
 *
 * Like {@link measureElementPosition}, must be called from post-render code and
 * returns 0 during render.
 *
 * 日本語
 * Ink のライブフレームの高さ（行数）— `node` が属する yoga ツリーのルートの計算済みの高さ。
 *
 * 代替画面モードではフレームは端末の下端に固定されるので、フレームの上端は
 * `terminalHeight - frameHeight` に位置する（utils/list-mouse.ts の `frameAnchor` 参照）。
 * フレームが端末より「高い」とき、この値は負になる — 上の行が上端からスクロールで消えている —
 * これがまさに、マウスの行をレイアウトの行に戻すのに必要な補正量である。
 *
 * {@link measureElementPosition} と同様、描画後のコードから呼ぶこと。描画中は 0 を返す。
 */
export function measureFrameHeight(node: DOMElement): number {
  let root: DOMElement = node;
  let current: DOMElement | undefined = node;
  while (current) {
    root = current;
    current = current.parentNode;
  }
  return root.yogaNode?.getComputedHeight() ?? 0;
}

/**
 * Map a 1-based terminal mouse row onto the 0-based layout row of `node`'s
 * frame — i.e. a row directly comparable to a measured element's `y`. Combines
 * the frame-anchor correction ({@link frameAnchor} over {@link measureFrameHeight})
 * with {@link terminalRowToLayoutRow}.
 *
 * Single-sources the anchor→layout-row mapping shared by RowMouseController and
 * TextInputMouseController, so the (previously off-by-one) correction can't
 * drift between the two. Must be called from post-render code.
 *
 * 日本語
 * 1 始まりの端末マウス行を、`node` のフレームでの 0 始まりのレイアウト行 — つまり計測した要素の `y` と
 * 直接比較できる行 — に対応付ける。フレームのアンカー補正（{@link measureFrameHeight} に対する
 * {@link frameAnchor}）と {@link terminalRowToLayoutRow} を組み合わせたもの。
 *
 * RowMouseController と TextInputMouseController が共有する「アンカー→レイアウト行」の変換を 1 か所に
 * まとめ、（以前 1 行ずれていた）補正が両者の間で食い違わないようにしている。描画後のコードから呼ぶこと。
 */
export function layoutRowForEvent(
  node: DOMElement,
  terminalRow1Based: number,
  terminalHeight: number,
): number {
  const anchor = frameAnchor(terminalHeight, measureFrameHeight(node));
  return terminalRowToLayoutRow(terminalRow1Based, anchor);
}
