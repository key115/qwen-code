/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Vendored from ink-spinner v5.0.0 (https://github.com/vadimdemedes/ink-spinner),
 * ported to TypeScript by the Qwen Team.
 *
 * MIT License
 *
 * Copyright (c) Vadym Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes)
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

// 【補足】このファイルの役割: 処理中に回るスピナー（⠋⠙⠹… のようなアニメーション文字）を描く Ink 部品。
// OSS の ink-spinner を TypeScript に移植して取り込んだもの。主な利用元は components/CliSpinner.tsx。
// 仕組み: cli-spinners が持つ「フレーム文字の配列」と「切替間隔（ms）」を使い、setInterval で
// フレーム番号を 1 つずつ進め、最後まで行ったら 0 に戻す。React の state が変わるたびに再描画される。
import { useEffect, useState } from 'react';
import { Text } from 'ink';
import spinners, { type SpinnerName } from 'cli-spinners';

type Props = {
  /**
   * Type of a spinner.
   * See [cli-spinners](https://github.com/sindresorhus/cli-spinners) for available spinners.
   *
   * @default dots
   */
  // スピナーの種類。
  // 利用できる種類は cli-spinners の一覧を参照。
  // 既定は dots。
  type?: SpinnerName;
};

/**
 * Spinner.
 */
// スピナー
function Spinner({ type = 'dots' }: Props) {
  const [frame, setFrame] = useState(0);
  const spinner = spinners[type];

  // 【補足】アンマウント時やスピナー種類の変更時に clearInterval でタイマーを止める（止めないと
  // 部品が消えた後もタイマーが動き続け、メモリリークや不要な再描画の原因になる）。
  // setFrame((previousFrame) => ...) は直前の値を元に更新する関数形式で、古い値を参照する不具合を防ぐ。
  useEffect(() => {
    const timer = setInterval(() => {
      setFrame((previousFrame) => {
        const isLastFrame = previousFrame === spinner.frames.length - 1;
        return isLastFrame ? 0 : previousFrame + 1;
      });
    }, spinner.interval);

    return () => {
      clearInterval(timer);
    };
  }, [spinner]);

  return <Text>{spinner.frames[frame]}</Text>;
}

export default Spinner;
