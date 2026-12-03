/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 統計画面（components/StatsDisplay.tsx、components/ToolStatsDisplay.tsx）で、
// 成功率・承認率・キャッシュ効率・使用量などの数値を、しきい値に応じて緑・黄・赤で色分けするための定数と関数。
// 数値は % 単位（0〜100）。
import { theme } from '../semantic-colors.js';

// --- Thresholds ---
// しきい値。
export const TOOL_SUCCESS_RATE_HIGH = 95;
export const TOOL_SUCCESS_RATE_MEDIUM = 85;

export const USER_AGREEMENT_RATE_HIGH = 75;
export const USER_AGREEMENT_RATE_MEDIUM = 45;

export const CACHE_EFFICIENCY_HIGH = 40;
export const CACHE_EFFICIENCY_MEDIUM = 15;

export const QUOTA_USED_WARNING_THRESHOLD = 80;
export const QUOTA_USED_CRITICAL_THRESHOLD = 95;

// --- Color Logic ---
// 色の判定。
// 【補足】値が大きいほど良い指標用。green 以上なら成功色、yellow 以上なら警告色、それ未満は
// red の指定があれば red 以上でエラー色、どれにも当たらなければ defaultColor（省略時はエラー色）。
// 例: getStatusColor(90, { green: TOOL_SUCCESS_RATE_HIGH, yellow: TOOL_SUCCESS_RATE_MEDIUM }) → 警告色。
export const getStatusColor = (
  value: number,
  thresholds: { green: number; yellow: number; red?: number },
  options: { defaultColor?: string } = {},
) => {
  if (value >= thresholds.green) {
    return theme.status.success;
  }
  if (value >= thresholds.yellow) {
    return theme.status.warning;
  }
  if (thresholds.red != null && value >= thresholds.red) {
    return theme.status.error;
  }
  return options.defaultColor ?? theme.status.error;
};

/**
 * Gets the status color based on "used" percentage (where higher is worse).
 */
// 使用率に対応するステータス色を取得する。
// 値が大きいほど余裕が少ない。
// 【補足】getStatusColor とは逆に、値が大きいほど悪い指標（クォータ使用率など）用。
// どちらのしきい値にも届かなければ undefined を返し、呼び出し側の既定色で表示させる。
export const getUsedStatusColor = (
  usedPercentage: number,
  thresholds: { warning: number; critical: number },
) => {
  if (usedPercentage >= thresholds.critical) {
    return theme.status.error;
  }
  if (usedPercentage >= thresholds.warning) {
    return theme.status.warning;
  }
  return undefined;
};
