/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Linearly interpolates between two values.
 *
 * @param start The start value.
 * @param end The end value.
 * @param t The interpolation amount (typically between 0 and 1).
 */
// ２つの値を線形補間する。
// 引数：start：開始値。
// 引数：end：終了値。
// 引数：t：補間の割合（通常は 0 から 1）。
export const lerp = (start: number, end: number, t: number): number =>
  start + (end - start) * t;
