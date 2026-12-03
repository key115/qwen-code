/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: 改行を含む文字列のうち、最も表示幅の広い行の幅（端末のセル数）を返す。
// 呼び出し元: packages/harness/cli/src/ink/render-node-to-output.ts（折り返しが必要か判定）、output.ts（描画幅の計算）。
// 各行の幅は line-width-cache.ts の lineWidth()（ANSI を除き全角を 2 として数える計算結果をキャッシュ）で求める。
import { lineWidth } from './line-width-cache.js';

export function widestLine(string: string): number {
  let maxWidth = 0;
  let start = 0;

  // 【補足】split('\n') で配列を作らず indexOf で行を順に取り出し、一時配列の生成を避けている（描画のたびに呼ばれるため）。
  // 条件が `<=` なのは、末尾が改行で終わる場合の最後の空行も処理するため。
  while (start <= string.length) {
    const end = string.indexOf('\n', start);
    const line =
      end === -1 ? string.substring(start) : string.substring(start, end);

    maxWidth = Math.max(maxWidth, lineWidth(line));

    if (end === -1) break;
    start = end + 1;
  }

  return maxWidth;
}
