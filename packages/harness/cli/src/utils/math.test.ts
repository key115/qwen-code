/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { lerp } from './math.js';

// 【補足】このファイルの役割: math.ts の lerp()（線形補間 = start + (end - start) * t）のテスト。
// lerp はアニメーションやグラデーション等の UI 演出で中間値を計算するのに使われる。

describe('math', () => {
  describe('lerp', () => {
    // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
    // 各行は [start, end, t, 期待値]。t が 0〜1 の範囲外（2 や -1）でも
    // クランプ（範囲への切り詰め）されず外挿されることも確認している。
    it.each([
      [0, 10, 0, 0],
      [0, 10, 1, 10],
      [0, 10, 0.5, 5],
      [10, 20, 0.5, 15],
      [-10, 10, 0.5, 0],
      [0, 10, 2, 20],
      [0, 10, -1, -10],
    ])('lerp(%d, %d, %d) should return %d', (start, end, t, expected) => {
      expect(lerp(start, end, t)).toBe(expected);
    });
  });
});
