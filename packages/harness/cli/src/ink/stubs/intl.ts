/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: 書記素（grapheme、利用者が 1 文字と認識する単位）で文字列を分割する
// Intl.Segmenter を 1 つだけ生成して使い回すための遅延初期化ヘルパー。
// 絵文字（ZWJ 結合）や結合文字を 1 文字として扱うために使う。
// 主な利用箇所: packages/harness/cli/src/ink/stringWidth.ts, wrap-text.ts, wrapAnsi.ts, output.ts, termio/parser.ts。
// 【補足】Segmenter の生成はコストがかかるため、初回呼び出し時にだけ作るシングルトン（singleton）にしている。
let graphemeSegmenter: Intl.Segmenter | undefined;

export function getGraphemeSegmenter(): Intl.Segmenter {
  if (!graphemeSegmenter) {
    graphemeSegmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
  }
  return graphemeSegmenter;
}
