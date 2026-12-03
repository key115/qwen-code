/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Vendored from ink-gradient v3.0.0 (https://github.com/sindresorhus/ink-gradient),
 * modified by the Qwen Team to use the CLI's vendored Ink. The runtime
 * propTypes were dropped because React 19 no longer checks them; the same
 * constraints are enforced by the Props type and the runtime errors below.
 *
 * MIT License
 *
 * Copyright (c) Sindre Sorhus <sindresorhus@gmail.com> (https://sindresorhus.com)
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to
 * deal in the Software without restriction, including without limitation the
 * rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
 * sell copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
 * FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
 * IN THE SOFTWARE.
 */

// 【補足】このファイルの役割: 子要素のテキストにグラデーション色を付ける Ink 部品（OSS の ink-gradient を
// 取り込んで（vendored）改変したもの）。起動ロゴなどの装飾に使われ、主な利用元は
// components/ThemedGradient.tsx と components/ColorsDisplay.tsx。
// 仕組み: Ink の <Transform> は子要素を描画した後の文字列を受け取って加工できる。ここで
// 1) 既存の ANSI 色コードを stripAnsi で除去 → 2) gradient-string で 1 文字ずつ色を付け直す。
// ライブラリ本体ではなく取り込み版を使うのは、CLI が独自に同梱する Ink と組み合わせるため（ヘッダー参照）。
import type { FC, ReactNode } from 'react';
import { Transform } from 'ink';
import gradientString from 'gradient-string';
import stripAnsi from 'strip-ansi';

// 【補足】gradient-string に組み込まれているグラデーションの名前一覧（文字列リテラルのユニオン型）。
export type GradientName =
  | 'cristal'
  | 'teen'
  | 'mind'
  | 'morning'
  | 'vice'
  | 'passion'
  | 'fruit'
  | 'instagram'
  | 'atlas'
  | 'retro'
  | 'summer'
  | 'pastel'
  | 'rainbow';

export type GradientColors = Array<string | Record<string, unknown>>;

export type Props = {
  readonly children: ReactNode;
  /**
   * The name of a [built-in gradient](https://github.com/bokub/gradient-string#available-built-in-gradients).
   *
   * Mutually exclusive with `colors`.
   */
  // 組み込みのグラデーション名。
  // colors との同時指定はできない。
  readonly name?: GradientName;
  /**
   * [Colors to use to make the gradient.](https://github.com/bokub/gradient-string#initialize-a-gradient)
   *
   * Mutually exclusive with `name`.
   */
  // グラデーションを作る色の配列。
  // name との同時指定はできない。
  readonly colors?: GradientColors;
};

// 【補足】name と colors はどちらか一方だけ必須。両方/どちらも無しは描画時に例外を投げる
// （元ライブラリでは propTypes で実行時検査していた制約を、ここで手動検査している）。
const Gradient: FC<Props> = (props) => {
  if (props.name && props.colors) {
    throw new Error('The `name` and `colors` props are mutually exclusive');
  }

  let gradient: gradientString.Gradient;
  if (props.name) {
    gradient = gradientString[props.name];
  } else if (props.colors) {
    // Upstream passes the colors through untyped (TODO: Make stronger type).
    // 上流の実装では色を型指定なしで渡している。
    // 将来は型をより厳密にする。
    gradient = gradientString(props.colors as string[]);
  } else {
    throw new Error('Either `name` or `colors` prop must be provided');
  }

  const applyGradient = (text: string) => gradient.multiline(stripAnsi(text));

  return <Transform transform={applyGradient}>{props.children}</Transform>;
};

export default Gradient;
