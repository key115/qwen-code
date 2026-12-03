/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: displayUtils.ts の getStatusColor()（数値をしきい値で
// 緑/黄/赤の色に振り分ける関数）と、統計画面で使うしきい値定数の単体テスト。
// getStatusColor は StatsDisplay.tsx・ToolStatsDisplay.tsx・StatsSessionTab.tsx などで
// ツール成功率・ユーザー承認率・キャッシュ効率の色付けに使われる。
// 期待値は theme（semantic-colors.ts）の値と比較するので、テーマの色そのものが変わっても壊れない。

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
import { theme } from '../semantic-colors.js';

describe('displayUtils', () => {
  describe('getStatusColor', () => {
    // 【補足】green/yellow/red の 3 段階しきい値を渡した場合。各境界値（80, 50, 20）と
    // その 1 つ下の値をテストして、比較が「以上（>=）」であることを確かめている。
    describe('with red threshold', () => {
      const thresholds = {
        green: 80,
        yellow: 50,
        red: 20,
      };

      it('should return green for values >= green threshold', () => {
        expect(getStatusColor(90, thresholds)).toBe(theme.status.success);
        expect(getStatusColor(80, thresholds)).toBe(theme.status.success);
      });

      it('should return yellow for values < green and >= yellow threshold', () => {
        expect(getStatusColor(79, thresholds)).toBe(theme.status.warning);
        expect(getStatusColor(50, thresholds)).toBe(theme.status.warning);
      });

      it('should return red for values < yellow and >= red threshold', () => {
        expect(getStatusColor(49, thresholds)).toBe(theme.status.error);
        expect(getStatusColor(20, thresholds)).toBe(theme.status.error);
      });

      // 【補足】red 未満でも、defaultColor を指定しなければ結局エラー色になる（フォールバック）。
      it('should return error for values < red threshold', () => {
        expect(getStatusColor(19, thresholds)).toBe(theme.status.error);
        expect(getStatusColor(0, thresholds)).toBe(theme.status.error);
      });

      it('should return defaultColor for values < red threshold when provided', () => {
        expect(
          getStatusColor(19, thresholds, { defaultColor: theme.text.primary }),
        ).toBe(theme.text.primary);
      });
    });

    // 【補足】red を省略した 2 段階の場合（red は省略可能プロパティ `red?: number`）。
    // yellow 未満はすべて defaultColor（未指定ならエラー色）になる。
    describe('when red threshold is not provided', () => {
      const thresholds = {
        green: 80,
        yellow: 50,
      };

      it('should return error color for values < yellow threshold', () => {
        expect(getStatusColor(49, thresholds)).toBe(theme.status.error);
      });

      it('should return defaultColor for values < yellow threshold when provided', () => {
        expect(
          getStatusColor(49, thresholds, { defaultColor: theme.text.primary }),
        ).toBe(theme.text.primary);
      });
    });
  });

  // 【補足】しきい値定数（%）の値を固定するテスト。値を変えると統計画面の色分けが変わるため、
  // 意図しない変更をここで検知する。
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
