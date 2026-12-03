/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: <Text> 内に改行を入れる <Newline count={n} /> コンポーネント。
// 'ink-text' ホスト要素に '\n' を count 個（既定 1）入れて返すだけの単純なもの。
// 利用例: src/ui/components/Help.tsx、src/ui/components/InputPrompt.tsx。
// 次行の `/// <reference>` は JSX 要素 'ink-text' の型宣言（../types.d.ts）を読み込む指令で、
// 関数本体は React Compiler の自動メモ化出力（Box.tsx の補足を参照）。
/// <reference path="../types.d.ts" />
import { c as _c } from 'react/compiler-runtime';

/**
 * Adds one or more newline (\n) characters. Must be used within <Text> components.
 */
// 一つ以上の改行文字を加える。
// Text コンポーネント内で使用する。
export default function Newline(t0: any) {
  const $ = _c(4);
  const { count: t1 } = t0;
  // 【補足】count 未指定なら 1。'\n'.repeat(count) で改行を count 個並べた文字列を作る。
  const count = t1 === undefined ? 1 : t1;
  let t2;
  if ($[0] !== count) {
    t2 = '\n'.repeat(count);
    $[0] = count;
    $[1] = t2;
  } else {
    t2 = $[1];
  }
  let t3;
  if ($[2] !== t2) {
    t3 = <ink-text>{t2}</ink-text>;
    $[2] = t2;
    $[3] = t3;
  } else {
    t3 = $[3];
  }
  return t3;
}
