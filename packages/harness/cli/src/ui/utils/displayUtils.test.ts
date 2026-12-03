/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: displayUtils.ts のテスト。統計画面（components/StatsDisplay.tsx など）で、
// 成功率やキャッシュ効率などの数値を閾値に応じて緑・黄・赤で色分けする getStatusColor() と、その閾値定数を検証する。
import { describe, it, expect } from 'vitest';
import {
  getStatusColor,
  TOOL_SUCCESS_RATE_HIGH,
  TOOL_SUCCESS_RATE_MEDIUM,
  USER_AGREEMENT_RATE_HIGH,
  USER_AGREEMENT_RATE_MEDIUM,
  CACHE_EFFICIENCY_HIGH,
  CACHE_EFFICIENCY_MEDIUM,
} from './displayUtils.js';
import { Colors } from '../colors.js';

describe('displayUtils', () => {
  describe('getStatusColor', () => {
    // 【補足】緑・黄・赤の 3 段階の閾値がある場合。境界値（ちょうど 80 や 50）が上の色に含まれる（>= 判定）ことを確認する。
    describe('with red threshold', () => {
      const thresholds = {
        green: 80,
        yellow: 50,
        red: 20,
      };

      it('should return green for values >= green threshold', () => {
        expect(getStatusColor(90, thresholds)).toBe(Colors.AccentGreen);
        expect(getStatusColor(80, thresholds)).toBe(Colors.AccentGreen);
      });

      it('should return yellow for values < green and >= yellow threshold', () => {
        expect(getStatusColor(79, thresholds)).toBe(Colors.AccentYellow);
        expect(getStatusColor(50, thresholds)).toBe(Colors.AccentYellow);
      });

      it('should return red for values < yellow and >= red threshold', () => {
        expect(getStatusColor(49, thresholds)).toBe(Colors.AccentRed);
        expect(getStatusColor(20, thresholds)).toBe(Colors.AccentRed);
      });

      // 【補足】赤の閾値未満でも、色の指定がなければ赤のまま（エラー色）になる。
      it('should return error for values < red threshold', () => {
        expect(getStatusColor(19, thresholds)).toBe(Colors.AccentRed);
        expect(getStatusColor(0, thresholds)).toBe(Colors.AccentRed);
      });

      // 【補足】defaultColor を指定すると、赤の閾値未満では赤ではなくその色（通常の文字色など）を使う。
      it('should return defaultColor for values < red threshold when provided', () => {
        expect(
          getStatusColor(19, thresholds, { defaultColor: Colors.Foreground }),
        ).toBe(Colors.Foreground);
      });
    });

    // 【補足】赤の閾値がない場合は、黄の閾値未満がすべて赤（または defaultColor）になる。
    describe('when red threshold is not provided', () => {
      const thresholds = {
        green: 80,
        yellow: 50,
      };

      it('should return error color for values < yellow threshold', () => {
        expect(getStatusColor(49, thresholds)).toBe(Colors.AccentRed);
      });

      it('should return defaultColor for values < yellow threshold when provided', () => {
        expect(
          getStatusColor(49, thresholds, { defaultColor: Colors.Foreground }),
        ).toBe(Colors.Foreground);
      });
    });
  });

  // 【補足】閾値の値そのものを固定するテスト。値を変えると統計画面の色の付き方が変わるため、意図しない変更を検出する。
  describe('Threshold Constants', () => {
    it('should have the correct values', () => {
      expect(TOOL_SUCCESS_RATE_HIGH).toBe(95);
      expect(TOOL_SUCCESS_RATE_MEDIUM).toBe(85);
      expect(USER_AGREEMENT_RATE_HIGH).toBe(75);
      expect(USER_AGREEMENT_RATE_MEDIUM).toBe(45);
      expect(CACHE_EFFICIENCY_HIGH).toBe(40);
      expect(CACHE_EFFICIENCY_MEDIUM).toBe(15);
    });
  });
});
