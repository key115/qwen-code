/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

/**
 * Transform component — compatibility shim.
 *
 * The original ink Transform component applies a string transformation to each
 * line of rendered output. The rendering engine doesn't support this mechanism
 * (it uses packed Int32Array frame buffers, not string-per-line rendering).
 *
 * This shim renders children as-is. Third-party plugins like ink-gradient will
 * still work but produce plain (un-transformed) text. This is acceptable since
 * gradient effects are purely cosmetic.
 */
// Transform の互換実装。
// 元の Ink は描画結果の各行に文字列変換を適用するが、このエンジンは行別の文字列ではなく Int32Array に詰めたフレームバッファーを使うため、その仕組みに対応しない。
// 子はそのまま描き、ink-gradient のような外部プラグインも動作するが、テキストは変換されない。
// グラデーションは装飾だけなのでこの扱いを許容する。
import { type ReactNode } from 'react';

// 【補足】このファイルの役割: ink/index.ts から Transform として公開する互換コンポーネント。
// transform プロパティは型としては受け取るが使わず、子要素をフラグメント（<>...</>）でそのまま返す。
// 外部ライブラリが Ink の Transform を import しても動くようにするためのもの。

interface TransformProps {
  /**
   * Function to transform each line of output (ignored in the ink engine).
   */
  // 出力の各行を変換する関数。
  // Ink エンジンでは使用しない。
  transform: (line: string, index: number) => string;
  children?: ReactNode;
}

export default function Transform({ children }: TransformProps) {
  return <>{children}</>;
}

export { Transform };
export type { TransformProps };
