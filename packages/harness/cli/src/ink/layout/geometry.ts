/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: 画面上の座標・大きさ・矩形を表す基本の型と、矩形の和・値の範囲制限の補助関数を定義する。
// screen.ts（差分描画の damage 領域の合成）、output.ts、frame.ts、log-update.ts、node-cache.ts などから使われる。
// 座標は端末のセル単位（x = 列、y = 行、左上が原点）。

// 【補足】TypeScript の `type` は構造的型付け（structural typing）で、Java のクラスと違い
// 同じ形のオブジェクトリテラル `{ x: 1, y: 2 }` をそのまま代入できる。
export type Point = {
  x: number;
  y: number;
};

export type Size = {
  width: number;
  height: number;
};

// 【補足】`&` は交差型（intersection type）。Point と Size の両方のプロパティ（x, y, width, height）を持つ型になる。
export type Rectangle = Point & Size;


// 【補足】2 つの矩形をすべて含む最小の矩形（外接矩形）を返す。
// screen.ts で、前フレームと今フレームの変更領域（damage）を合成するときに使う。
export function unionRect(a: Rectangle, b: Rectangle): Rectangle {
  const minX = Math.min(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxX = Math.max(a.x + a.width, b.x + b.width);
  const maxY = Math.max(a.y + a.height, b.y + b.height);
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

// 【補足】value を [min, max] の範囲に収める。min / max は省略可能（`?`）で、省略した側は制限しない。
export function clamp(value: number, min?: number, max?: number): number {
  if (min !== undefined && value < min) return min;
  if (max !== undefined && value > max) return max;
  return value;
}
