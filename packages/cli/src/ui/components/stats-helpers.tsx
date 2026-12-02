/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - `/stats` ダイアログ（StatsDialog.tsx）とその各タブ（StatsSessionTab.tsx / StatsActivityTab.tsx /
//   StatsEfficiencyTab.tsx / StatsHeatmapView.tsx）で共有する、表示用の小さなヘルパー群。
// - タブ定義・期間（TimeRange）の切り替え順・配色・数値/時間の整形関数・表の 1 行コンポーネントを提供する。
// - ロジックや状態は持たず、純粋関数（同じ入力なら同じ出力）と小さな React コンポーネントだけで構成される。

import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { t } from '../../i18n/index.js';
import type { HeatmapIntensity } from '../utils/asciiCharts.js';
import type { TimeRange } from '@qwen-code/qwen-code-core';

// 【補足】文字列リテラルのユニオン型。Java の enum の代わりに、取りうる文字列値を型で列挙する書き方。
export type StatsTab = 'session' | 'activity' | 'efficiency';

// 【補足】タブの表示順と表示名。label を文字列ではなく関数にしているのは、t()（i18n 翻訳）を
// モジュール読み込み時ではなく描画時に評価し、言語切り替え後も正しい訳を出すため【推測】。
export const TAB_DEFS: Array<{ tab: StatsTab; label: () => string }> = [
  { tab: 'session', label: () => t('Session') },
  { tab: 'activity', label: () => t('Activity') },
  { tab: 'efficiency', label: () => t('Efficiency') },
];

// 【補足】StatsDialog で期間切り替えキーを押したときに巡回する順序（全期間 → 30 日 → 7 日 → 今日）。
// TimeRange は packages/core/src/services/usageHistoryService.ts で定義された型。
export const RANGE_CYCLE: TimeRange[] = ['all', 'month', 'week', 'today'];

// 【補足】アクティビティのヒートマップで使う濃さ（0〜4）ごとの色。GitHub の草（contribution graph）と同じ緑系。
export function getHeatmapColors(): Record<HeatmapIntensity, string> {
  return {
    0: '#161b22',
    1: '#0e4429',
    2: '#006d32',
    3: '#26a641',
    4: '#39d353',
  };
}

// 【補足】複数系列のグラフで系列ごとに割り当てるテーマ色の配列。
export function getSeriesColors(): string[] {
  return [
    theme.text.link,
    theme.status.error,
    theme.text.accent,
    theme.status.success,
    theme.status.warning,
    theme.text.code,
  ];
}

// 【補足】期間キー（'today' 等）を翻訳済みの表示名に変換する。未知のキーはそのまま返す（`??` は null/undefined のときだけ右辺を使う演算子）。
export function getRangeLabel(range: string): string {
  const labels: Record<string, string> = {
    today: t('Today'),
    all: t('All time'),
    week: t('Last 7 days'),
    month: t('Last 30 days'),
  };
  return labels[range] ?? range;
}

// 【補足】トークン数を短く表記する（例: 1234 → "1.2k"、2500000 → "2.5m"）。`1_000_000` の `_` は数値の桁区切りで Java と同じ書き方。
export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return `${n}`;
}

// 【補足】ミリ秒を「日・時間・分」の短い表記に変換する（例: 90 分 → "1h 30m"）。単位文字も翻訳対象。
export function fmtDurationShort(ms: number): string {
  const totalMinutes = Math.floor(ms / 60_000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const d = t('d');
  const h = t('h');
  const m = t('m');
  if (days > 0) return `${days}${d} ${hours}${h} ${minutes}${m}`;
  if (hours > 0) return `${hours}${h} ${minutes}${m}`;
  return `${minutes}${m}`;
}

// 【補足】成功率（0〜100）を 10 マスのテキストバーにする。\u2588 は塗りつぶしブロック、\u2591 は薄いブロック。
export function fmtSuccessBar(rate: number): string {
  const filled = Math.max(0, Math.min(10, Math.round(rate / 10)));
  return '\u2588'.repeat(filled) + '\u2591'.repeat(10 - filled);
}

// 【補足】成功率に応じた色: 95% 以上は成功色、80% 以上は警告色、それ未満はエラー色。
export function getSuccessColor(rate: number): string {
  if (rate >= 95) return theme.status.success;
  if (rate >= 80) return theme.status.warning;
  return theme.status.error;
}

// 【補足】キャッシュヒット率に応じた色: 85% 以上は成功色、70% 以上は警告色、それ未満はエラー色。
export function getCacheColor(rate: number): string {
  if (rate >= 85) return theme.status.success;
  if (rate >= 70) return theme.status.warning;
  return theme.status.error;
}

// 【補足】固定幅のセルを横に並べて表の 1 行を描画する Ink コンポーネント。
// `React.FC<Props>` は「Props を受け取る関数コンポーネント」の型。
export const TableRow: React.FC<{
  cells: Array<{ text: string; width: number; color?: string; bold?: boolean }>;
}> = ({ cells }) => (
  <Box>
    {cells.map((cell, i) => (
      <Box key={i} width={cell.width}>
        <Text color={cell.color} bold={cell.bold}>
          {cell.text}
        </Text>
      </Box>
    ))}
  </Box>
);
