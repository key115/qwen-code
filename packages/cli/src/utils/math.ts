/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Linearly interpolates between two values.
 *
 *
 * 日本語
 * 2 つの値の間を線形補間する。
 * @param start The start value.
 *
 * 開始値。
 * @param end The end value.
 *
 * 終了値。
 * @param t The interpolation amount (typically between 0 and 1).
 *
 * 補間の割合。通常は 0 から 1 の間。
 */
export const lerp = (start: number, end: number, t: number): number =>
  start + (end - start) * t;
