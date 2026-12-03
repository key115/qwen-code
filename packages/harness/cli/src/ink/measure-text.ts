/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: テキストを最大幅 maxWidth で折り返したときの「表示幅」と「表示行数」を求める。
// dom.ts の Yoga 計測関数 measureTextNode() から呼ばれ、Yoga がテキストノードの大きさを決めるのに使う。
// 1 フレームに何度も呼ばれる処理なので、配列確保を避けた 1 パス実装になっている。

import { lineWidth } from './line-width-cache.js';

type Output = {
  width: number;
  height: number;
};

// Single-pass measurement: computes both width and height in one
// iteration instead of two (widestLine + countVisualLines).
// Uses indexOf to avoid array allocation from split('\n').
// 幅と高さを一度の走査で求め、widestLine と countVisualLines で二度回るのを避ける。
// indexOf で改行を探し、split による配列確保も避ける。
function measureText(text: string, maxWidth: number): Output {
  if (text.length === 0) {
    return {
      width: 0,
      height: 0,
    };
  }

  // Infinite or non-positive width means no wrapping — each line is one visual line.
  // Must check before the loop since Math.ceil(w / Infinity) = 0.
  // 幅が無限または 0 以下なら折り返さず、各行がそのまま表示上の 1 行になる。
  // Math.ceil(w / Infinity) は 0 になるので、ループ前に確認する。
  const noWrap = maxWidth <= 0 || !Number.isFinite(maxWidth);

  let height = 0;
  let width = 0;
  let start = 0;

  while (start <= text.length) {
    const end = text.indexOf('\n', start);
    const line =
      end === -1 ? text.substring(start) : text.substring(start, end);

    const w = lineWidth(line);
    width = Math.max(width, w);

    if (noWrap) {
      height++;
    } else {
      // 【補足】空行も 1 行と数える。例: 幅 25 の行を maxWidth 10 で折り返すと ceil(2.5) = 3 行。
      // dom.ts の measureTextNode() は、収まらない場合に先に wrapText() で折り返した文字列を渡し直すので、
      // その 2 回目の呼び出しでは各行が maxWidth 以内となり、行数がそのまま表示行数になる。
      height += w === 0 ? 1 : Math.ceil(w / maxWidth);
    }

    if (end === -1) break;
    start = end + 1;
  }

  return { width, height };
}

export default measureText;
