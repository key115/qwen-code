/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { buildHeatmapData, MONTH_LABELS } from '../utils/asciiCharts.js';
import { getHeatmapColors } from './stats-helpers.js';
import type { StatsData } from '../utils/statsDataService.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: 統計ダイアログの Activity タブに表示する、日別トークン使用量の
// ヒートマップ（GitHub の草（contribution graph）に似た 7 行 × 週数列のグリッド）を描画する。
// - 呼び出し元: packages/cli/src/ui/components/StatsActivityTab.tsx（連続利用日数 streak の左側）。
// - グリッドの計算（開始/終了日、各セルの濃さ、列ラベル配置）は ui/utils/asciiCharts.ts の
//   buildHeatmapData() が行い、このコンポーネントは結果を Ink の Text で並べるだけの表示担当。
// - 色は stats-helpers.ts の getHeatmapColors()（濃さ 1〜4 → 背景色）を使う。

// 【補足】props:
// - data: statsDataService.ts が作る StatsData（data.heatmap は 'YYYY-MM-DD' → トークン数のマップ）。
// - weeks: 表示する週数（列数）。ターミナル幅に応じて StatsActivityTab 側で決める。
// - monthOffset: 何か月前を末尾として表示するか（0 = 現在。月単位でさかのぼって閲覧するため）。
export const HeatmapView: React.FC<{
  data: StatsData;
  weeks: number;
  monthOffset: number;
}> = ({ data, weeks, monthOffset }) => {
  const HEATMAP_COLORS = getHeatmapColors();
  const heatmap = buildHeatmapData(data.heatmap, weeks, monthOffset);

  // 【補足】'YYYY-MM-DD' をローカル日付として解釈して「Sep 15, 2025」形式に整形する。
  // 'T00:00:00' を付けるのは、日付だけの文字列を new Date() に渡すと UTC 深夜として解釈され、
  // UTC より西のタイムゾーンでは前日にずれてしまうのを避けるため。
  const fmtDate = (d: string) => {
    const dt = new Date(d + 'T00:00:00');
    return `${MONTH_LABELS[dt.getMonth()]} ${dt.getDate()}, ${dt.getFullYear()}`;
  };

  // 【補足】描画構成:
  // 1. 見出し（Activity Heatmap と表示期間）。
  // 2. 列ラベル行: 即時実行関数（IIFE: `(() => {...})()`）で ReactNode の配列を組み立てる。
  //    1 列 = 1 週 = 2 文字幅。月名（"Sep" 等 3 文字以上）は 4 文字（2 列分）を使うので、
  //    skipCols = 1 で次の列の出力を飛ばして桁ずれを防ぐ。日付番号は 2 文字（1 列分）。
  // 3. 曜日ごとの 7 行（月曜始まり）。セルは濃さ intensity > 0 なら背景色付き、今日のセルは下線。
  // 4. 凡例（Less ·· ▢ ▢ ▢ ▢ More）。`[0, 1, 2, 3, 4] as const` はリテラル型のタプルにする指定で、
  //    level が 0|1|2|3|4 型になり HEATMAP_COLORS のキー型と一致させられる。
  return (
    <Box flexDirection="column">
      <Box marginBottom={1}>
        <Text bold color={theme.text.primary}>
          {t('Activity Heatmap')}
        </Text>
        <Text color={theme.text.accent}>
          {'  '}
          {fmtDate(heatmap.startDate)} - {fmtDate(heatmap.endDate)}
        </Text>
      </Box>
      <Box>
        <Text color={theme.text.secondary}>{'    '}</Text>
        {(() => {
          const labelAt = new Map<number, string>();
          for (const cl of heatmap.colLabels) labelAt.set(cl.col, cl.text);

          const out: React.ReactNode[] = [];
          let skipCols = 0;
          for (let c = 0; c < heatmap.totalCols; c++) {
            if (skipCols > 0) {
              skipCols--;
              continue;
            }
            const label = labelAt.get(c);
            if (label && label.length > 2) {
              out.push(
                <Text key={c} color={theme.text.secondary}>
                  {label.padEnd(4)}
                </Text>,
              );
              skipCols = 1;
            } else if (label) {
              out.push(
                <Text key={c} color={theme.text.secondary}>
                  {label.padEnd(2)}
                </Text>,
              );
            } else {
              out.push(<Text key={c}>{'  '}</Text>);
            }
          }
          return out;
        })()}
      </Box>
      {heatmap.rows.map((row, ri) => (
        <Box key={ri}>
          <Text color={theme.text.secondary}>{row.label}</Text>
          {row.cells.map((cell, ci) => (
            <Text
              key={ci}
              backgroundColor={
                cell.intensity > 0 ? HEATMAP_COLORS[cell.intensity] : undefined
              }
              underline={cell.isToday}
            >
              {cell.char}
            </Text>
          ))}
        </Box>
      ))}
      <Text> </Text>
      <Box>
        <Text color={theme.text.secondary}>
          {'    '}
          {t('Less')}{' '}
        </Text>
        {([0, 1, 2, 3, 4] as const).map((level) => (
          <Text
            key={level}
            backgroundColor={level > 0 ? HEATMAP_COLORS[level] : undefined}
          >
            {level === 0 ? '\u00B7\u00B7' : '  '}
          </Text>
        ))}
        <Text color={theme.text.secondary}> {t('More')}</Text>
      </Box>
    </Box>
  );
};
