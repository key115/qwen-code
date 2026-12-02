/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import {
  buildBrailleLineChart,
  MONTH_LABELS,
  type LineChartPoint,
} from '../utils/asciiCharts.js';
import { fmtTokens, fmtDurationShort, TableRow } from './stats-helpers.js';
import { HeatmapView } from './StatsHeatmapView.js';
import type { StatsData } from '../utils/statsDataService.js';
import type { TimeRange } from '@qwen-code/qwen-code-core';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: `/stats` ダイアログ（StatsDialog.tsx）の「Activity」タブ本体。
// 過去セッションの集計データ（StatsData: packages/cli/src/ui/utils/statsDataService.ts で生成）から、
// 1. KPI 行（セッション数・総時間・総トークン数と前期間比の増減 %）
// 2. 日別アクティビティのヒートマップ（StatsHeatmapView.tsx）と連続利用日数（streak）
// 3. 日別トークン数の折れ線グラフ（点字 Braille 文字で描くテキストチャート。buildBrailleLineChart）
// 4. トークン上位プロジェクトの表（最大 5 件）
// を縦に並べて描画する。表示状態（月オフセットや期間）は親の StatsDialog が保持して props で渡す。

// 【補足】props:
// - bodyWidth: 描画に使える幅（文字数）。ヒートマップの週数やグラフ幅をここから決める。
// - chartMonthOffset: 「全期間」表示時に、最新月から何か月前のグラフを見るか（←/→ キーで変化）。
// - range: 集計期間（TimeRange）。'all' のときだけ月単位でグラフを切り替える。
export const ActivityTab: React.FC<{
  data: StatsData;
  bodyWidth: number;
  chartMonthOffset: number;
  range: TimeRange;
}> = ({ data, bodyWidth, chartMonthOffset, range }) => {
  // 【補足】ヒートマップは 1 週 = 2 文字幅。幅から週数を求め、8〜26 週に収める。
  const heatmapWeeks = Math.min(
    26,
    Math.max(8, Math.floor((bodyWidth - 4) / 2)),
  );
  const col1Width = Math.floor(bodyWidth / 3);

  let totalTokens = 0;
  for (const m of Object.values(data.report.models)) {
    totalTokens += m.totalTokens;
  }

  // 【補足】グラフの月切り替え処理:
  // 1. tokensPerDay（日付×モデルごとの行）を日付単位で合算し dailyTotals を作る
  // 2. 日付 'YYYY-MM-DD' の先頭 7 文字 'YYYY-MM' から、データのある月の一覧を新しい順に作る
  // 3. chartMonthOffset を有効範囲に丸め（clamp）、表示する月を決める（range が 'all' のときのみ）
  // 4. その月のデータだけに絞り込んで折れ線グラフ用の点列 lineData を作る
  // canGoLeft / canGoRight は、さらに過去 / 新しい月へ移動できるかを示す矢印表示用のフラグ。
  // `!`（非 null アサーション）は「ここでは undefined にならない」とコンパイラに伝える TS 構文。
  const dailyTotals = new Map<string, number>();
  for (const d of data.tokensPerDay) {
    dailyTotals.set(d.date, (dailyTotals.get(d.date) || 0) + d.tokens);
  }
  const allDates = [...dailyTotals.keys()].sort();
  const availableMonths = [...new Set(allDates.map((d) => d.slice(0, 7)))]
    .sort()
    .reverse();
  const clampedOffset = Math.min(
    chartMonthOffset,
    Math.max(0, availableMonths.length - 1),
  );
  const chartMonth =
    range === 'all' && availableMonths.length > 0
      ? availableMonths[clampedOffset]!
      : null;
  const chartMonthLabel = chartMonth
    ? `${MONTH_LABELS[Number(chartMonth.slice(5, 7)) - 1]} ${chartMonth.slice(0, 4)}`
    : null;
  const canGoLeft = clampedOffset < availableMonths.length - 1;
  const canGoRight = clampedOffset > 0;
  const filteredTokens = chartMonth
    ? data.tokensPerDay.filter((d) => d.date.startsWith(chartMonth))
    : data.tokensPerDay;

  const filteredDailyTotals = new Map<string, number>();
  for (const d of filteredTokens) {
    filteredDailyTotals.set(
      d.date,
      (filteredDailyTotals.get(d.date) || 0) + d.tokens,
    );
  }

  const lineData: LineChartPoint[] = [...filteredDailyTotals.entries()]
    .map(([date, value]) => ({ date, value }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const lineChart = buildBrailleLineChart(lineData, bodyWidth - 8, 8);

  // 【補足】JSX 内の英語コメントの訳:
  // KPI Row = KPI 行（セッション数・時間・トークン数）、Heatmap with streak = ヒートマップと
  // 連続利用日数、Token Trend Chart = トークン推移グラフ、Project Ranking = プロジェクト別
  // ランキング（上位 5 件）
  return (
    <Box flexDirection="column">
      {/* KPI Row */}
      <Box flexDirection="row" marginBottom={1}>
        <Box width={col1Width}>
          <Text color={theme.text.secondary}>{t('Sessions')} </Text>
          <Text bold color={theme.text.primary}>
            {data.report.sessionCount}
          </Text>
          {data.delta?.sessions != null && (
            <Text
              color={
                data.delta.sessions >= 0
                  ? theme.status.success
                  : theme.status.error
              }
            >
              {' '}
              {data.delta.sessions >= 0 ? '\u25B2' : '\u25BC'}
              {Math.abs(data.delta.sessions).toFixed(0)}%
            </Text>
          )}
        </Box>
        <Box width={col1Width}>
          <Text color={theme.text.secondary}>{t('Duration')} </Text>
          <Text bold color={theme.text.primary}>
            {fmtDurationShort(data.report.totalDurationMs)}
          </Text>
          {data.delta?.duration != null && (
            <Text
              color={
                data.delta.duration >= 0
                  ? theme.status.success
                  : theme.status.error
              }
            >
              {' '}
              {data.delta.duration >= 0 ? '\u25B2' : '\u25BC'}
              {Math.abs(data.delta.duration).toFixed(0)}%
            </Text>
          )}
        </Box>
        <Box>
          <Text color={theme.text.secondary}>{t('Tokens')} </Text>
          <Text bold color={theme.status.warning}>
            {fmtTokens(totalTokens)}
          </Text>
          {data.delta?.tokens != null && (
            <Text
              color={
                data.delta.tokens >= 0
                  ? theme.status.success
                  : theme.status.error
              }
            >
              {' '}
              {data.delta.tokens >= 0 ? '\u25B2' : '\u25BC'}
              {Math.abs(data.delta.tokens).toFixed(0)}%
            </Text>
          )}
        </Box>
      </Box>

      {/* Heatmap with streak */}
      <Box flexDirection="row">
        <Box flexDirection="column" flexGrow={1}>
          <HeatmapView
            data={data}
            weeks={heatmapWeeks}
            monthOffset={clampedOffset}
          />
        </Box>
        <Box marginLeft={2} flexDirection="column">
          <Box>
            <Text color={theme.text.secondary}>{t('streak')}: </Text>
            <Text color={theme.status.success} bold>
              {data.currentStreak}
              {t('d')}
            </Text>
          </Box>
          <Box>
            <Text color={theme.text.secondary}>{t('best')}: </Text>
            <Text color={theme.status.warning} bold>
              {data.longestStreak}
              {t('d')}
            </Text>
          </Box>
        </Box>
      </Box>

      {/* Token Trend Chart */}
      <Box flexDirection="column" marginTop={1}>
        <Box>
          <Text bold color={theme.text.primary}>
            {t('Token Trend')}
          </Text>
          {chartMonthLabel && (
            <Text color={theme.text.accent}>
              {'  '}
              {canGoLeft ? '\u2190 ' : '  '}
              {chartMonthLabel}
              {canGoRight ? ' \u2192' : ''}
            </Text>
          )}
        </Box>
        {lineChart ? (
          <Box flexDirection="column">
            {lineChart.rows.map((row, ri) => (
              <Box key={ri}>
                <Text color={theme.text.secondary}>
                  {lineChart.yLabels[ri]?.padStart(6) ?? '      '}
                  {'\u2502'}
                </Text>
                {row.map((cell, ci) => (
                  <Text
                    key={ci}
                    color={
                      cell.filled ? theme.text.accent : theme.text.secondary
                    }
                  >
                    {cell.char}
                  </Text>
                ))}
              </Box>
            ))}
            <Box>
              <Text color={theme.text.secondary}>
                {'      \u2514'}
                {lineChart.xLabels}
              </Text>
            </Box>
            <Box marginTop={0}>
              <Text color={theme.text.secondary}>
                {'       '}peak {fmtTokens(lineChart.peak)}
              </Text>
            </Box>
          </Box>
        ) : (
          <Text color={theme.text.secondary}>
            {'  '}
            {t('(no data)')}
          </Text>
        )}
      </Box>

      {/* Project Ranking */}
      {data.report.projects.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color={theme.text.primary}>
            {t('Projects')}
          </Text>
          <TableRow
            cells={[
              {
                text: '  ' + t('Project'),
                width: 22,
                color: theme.text.secondary,
              },
              { text: t('Sessions'), width: 10, color: theme.text.secondary },
              { text: t('Tokens'), width: 10, color: theme.text.secondary },
              { text: t('Duration'), width: 10, color: theme.text.secondary },
            ]}
          />
          {data.report.projects.slice(0, 5).map((proj) => {
            const name = proj.path.split('/').pop() || proj.path;
            const tokens = proj.totalTokens;
            return (
              <TableRow
                key={proj.path}
                cells={[
                  {
                    text: '  ' + name.slice(0, 18),
                    width: 22,
                    color: theme.text.primary,
                  },
                  {
                    text: String(proj.sessionCount),
                    width: 10,
                    color: theme.text.primary,
                  },
                  {
                    text: fmtTokens(tokens),
                    width: 10,
                    color: theme.status.warning,
                  },
                  {
                    text: fmtDurationShort(proj.totalDurationMs),
                    width: 10,
                    color: theme.text.secondary,
                  },
                ]}
              />
            );
          })}
        </Box>
      )}
    </Box>
  );
};
