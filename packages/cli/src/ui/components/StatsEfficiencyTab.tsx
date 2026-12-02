/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import {
  fmtTokens,
  fmtSuccessBar,
  getSuccessColor,
  getCacheColor,
  TableRow,
  getSeriesColors,
} from './stats-helpers.js';
import type { StatsData } from '../utils/statsDataService.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: 統計ダイアログ（`/stats` の対話 UI）の「Efficiency（効率）」タブを描画する。
// - 呼び出し元: packages/cli/src/ui/components/StatsDialog.tsx（activeTab === 'efficiency' のとき）。
// - データ: ui/utils/statsDataService.ts が過去の使用記録（usage records / ledger）を集計して作る StatsData。
//   現在セッションだけでなく、選択期間（all/month/week/today）全体の集計値を表示する。
// - 表示内容: (1) キャッシュヒット率・ツール成功率・平均レイテンシの 3 枚のカードと前期間比（delta）、
//   (2) ツールランキング（tool leaderboard）、(3) モデル比較表、(4) コード変更量（Code Impact）。
// - 書式化・色分けのヘルパーは stats-helpers.ts（fmtTokens, getCacheColor など）にある。

// 【補足】`React.FC<{...}>` は「この props 型を受け取る関数コンポーネント」という型。
// props の型をインラインのオブジェクト型リテラルで書いている（Java なら引数用クラスを別定義するところ）。
export const EfficiencyTab: React.FC<{
  data: StatsData;
  bodyWidth: number;
  /** When set, only the top N models are listed (the rest collapse into a
   * "+N more" line). Used when the tab is embedded in a height-limited view.
   *
   * 日本語
   * 指定時は上位 N 個のモデルのみを表示し、残りは「+N more」の 1 行にまとめる。
   * 高さに制限のあるビューにこのタブを埋め込むときに使う。 */
  maxModelRows?: number;
  /** When set, only the top N tools are listed (the rest collapse into a
   * "+N more" line). Used when the tab is embedded in a height-limited view so
   * a long tool leaderboard cannot overflow the host dialog.
   *
   * 日本語
   * 指定時は上位 N 個のツールのみを表示し、残りは「+N more」の 1 行にまとめる。
   * 高さ制限のあるビューに埋め込む際、長いツールランキングがホストのダイアログから
   * はみ出さないようにするために使う。 */
  maxToolRows?: number;
}> = ({ data, bodyWidth, maxModelRows, maxToolRows }) => {
  const SERIES_COLORS = getSeriesColors();
  // 【補足】3 枚のカードを横並びにするための 1 枚あたりの幅。
  // カード間の marginLeft（1 × 2）と余白分として 4 を引いてから 3 等分している。
  const cardWidth = Math.floor((bodyWidth - 4) / 3);
  // 【補足】モデルを総トークン数の降順に並べる。Object.entries() は [キー, 値] の配列を返し、
  // b[1].totalTokens - a[1].totalTokens で降順ソートになる（Java の Comparator と同じ考え方）。
  // `maxModelRows != null` は null と undefined の両方を除外する慣用表現（!= は緩い比較）。
  const allModelEntries = Object.entries(data.report.models).sort(
    (a, b) => b[1].totalTokens - a[1].totalTokens,
  );
  const modelEntries =
    maxModelRows != null && allModelEntries.length > maxModelRows
      ? allModelEntries.slice(0, maxModelRows)
      : allModelEntries;
  const hiddenModelCount = allModelEntries.length - modelEntries.length;

  const toolEntries =
    maxToolRows != null && data.toolLeaderboard.length > maxToolRows
      ? data.toolLeaderboard.slice(0, maxToolRows)
      : data.toolLeaderboard;
  const hiddenToolCount = data.toolLeaderboard.length - toolEntries.length;

  // 【補足】delta は前期間（同じ長さの直前期間）との差分。比較できる前期間データがなければ null。
  // `data.delta?.cacheRate != null` はオプショナルチェーンで、delta が null でも例外にならず undefined を返す。
  // キャッシュ率・成功率は上昇（▲）が良い変化なので緑、平均レイテンシは低下（▼）が良い変化なので
  // 比較条件が逆（<= 0 で緑）になっている点に注意。'—' は値が無いときに表示する。
  // JSX 内の既存コメントの訳: Performance Cards Row = 性能指標カードの行、
  // Tool Leaderboard = ツールランキング、Model Comparison Table = モデル比較表、
  // Code Impact = コードへの影響（追加・削除行数）。
  return (
    <Box flexDirection="column">
      {/* Performance Cards Row */}
      <Box flexDirection="row" marginBottom={1}>
        <Box
          width={cardWidth}
          flexDirection="column"
          borderStyle="single"
          borderColor={theme.border.default}
          paddingX={1}
        >
          <Text color={theme.text.secondary}>{t('Cache Hit Rate')}</Text>
          <Text bold color={getCacheColor(data.efficiency.cacheHitRate)}>
            {data.efficiency.cacheHitRate.toFixed(1)}%
          </Text>
          {data.delta?.cacheRate != null && (
            <Text
              color={
                data.delta.cacheRate >= 0
                  ? theme.status.success
                  : theme.status.error
              }
            >
              {data.delta.cacheRate >= 0 ? '\u25B2' : '\u25BC'}{' '}
              {Math.abs(data.delta.cacheRate).toFixed(1)}%
            </Text>
          )}
        </Box>
        <Box
          width={cardWidth}
          flexDirection="column"
          borderStyle="single"
          borderColor={theme.border.default}
          paddingX={1}
          marginLeft={1}
        >
          <Text color={theme.text.secondary}>{t('Tool Success')}</Text>
          <Text bold color={getSuccessColor(data.efficiency.toolSuccessRate)}>
            {data.efficiency.toolSuccessRate.toFixed(1)}%
          </Text>
          {data.delta?.toolSuccess != null && (
            <Text
              color={
                data.delta.toolSuccess >= 0
                  ? theme.status.success
                  : theme.status.error
              }
            >
              {data.delta.toolSuccess >= 0 ? '\u25B2' : '\u25BC'}{' '}
              {Math.abs(data.delta.toolSuccess).toFixed(1)}%
            </Text>
          )}
        </Box>
        <Box
          width={cardWidth}
          flexDirection="column"
          borderStyle="single"
          borderColor={theme.border.default}
          paddingX={1}
          marginLeft={1}
        >
          <Text color={theme.text.secondary}>{t('Avg Latency')}</Text>
          <Text bold color={theme.text.accent}>
            {data.efficiency.avgLatencyMs != null
              ? `${(data.efficiency.avgLatencyMs / 1000).toFixed(1)}s`
              : '\u2014'}
          </Text>
          {data.delta?.avgLatency != null && (
            <Text
              color={
                data.delta.avgLatency <= 0
                  ? theme.status.success
                  : theme.status.error
              }
            >
              {data.delta.avgLatency <= 0 ? '\u25BC' : '\u25B2'}{' '}
              {Math.abs(data.delta.avgLatency / 1000).toFixed(1)}s
            </Text>
          )}
        </Box>
      </Box>

      {/* Tool Leaderboard */}
      {data.toolLeaderboard.length > 0 && (
        <Box flexDirection="column" marginBottom={1}>
          <Text bold color={theme.text.primary}>
            {t('Tool Leaderboard')}
          </Text>
          <TableRow
            cells={[
              {
                text: '  ' + t('Tool'),
                width: 16,
                color: theme.text.secondary,
              },
              { text: t('Calls'), width: 10, color: theme.text.secondary },
              { text: t('Time'), width: 12, color: theme.text.secondary },
              { text: t('Success'), width: 22, color: theme.text.secondary },
            ]}
          />
          {toolEntries.map((tool) => (
            <TableRow
              key={tool.name}
              cells={[
                {
                  text: '  ' + tool.name.slice(0, 14),
                  width: 16,
                  color: theme.text.accent,
                },
                {
                  text: String(tool.count),
                  width: 10,
                  color: theme.text.primary,
                },
                {
                  text: `${(tool.totalDurationMs / 1000).toFixed(1)}s`,
                  width: 12,
                  color: theme.text.secondary,
                },
                {
                  text: `${fmtSuccessBar(tool.successRate)} ${tool.successRate.toFixed(0)}%`,
                  width: 22,
                  color: getSuccessColor(tool.successRate),
                },
              ]}
            />
          ))}
          {hiddenToolCount > 0 && (
            <Text color={theme.text.secondary}>
              {'  ' +
                t('+{{count}} more (run /stats for the full list)', {
                  count: String(hiddenToolCount),
                })}
            </Text>
          )}
        </Box>
      )}

      {/* Model Comparison Table */}
      {modelEntries.length > 0 && (
        <Box flexDirection="column" marginBottom={1}>
          <Text bold color={theme.text.primary}>
            {t('Models')}
          </Text>
          <TableRow
            cells={[
              {
                text: '  ' + t('Model'),
                width: 20,
                color: theme.text.secondary,
              },
              { text: t('Reqs'), width: 7, color: theme.text.secondary },
              { text: t('In/Out'), width: 14, color: theme.text.secondary },
              { text: t('Thoughts'), width: 9, color: theme.text.secondary },
              { text: t('Cache'), width: 7, color: theme.text.secondary },
              { text: t('Latency'), width: 8, color: theme.text.secondary },
            ]}
          />
          {modelEntries.map(([name, m], i) => {
            // 【補足】キャッシュ率 = キャッシュ済み入力トークン / 入力トークン。
            // 平均レイテンシ = 合計レイテンシ / リクエスト数（秒表示）。データが無ければ「—」。
            // 行頭の ● の色は、系列色パレット SERIES_COLORS をインデックス i で循環させて割り当てる。
            const cacheRate =
              m.inputTokens > 0 ? (m.cachedTokens / m.inputTokens) * 100 : 0;
            const latency =
              m.totalLatencyMs > 0 && m.requests > 0
                ? `${(m.totalLatencyMs / m.requests / 1000).toFixed(1)}s`
                : '\u2014';
            return (
              <TableRow
                key={name}
                cells={[
                  {
                    text: `\u25CF ${name.slice(0, 17)}`,
                    width: 20,
                    color: SERIES_COLORS[i % SERIES_COLORS.length],
                  },
                  {
                    text: String(m.requests),
                    width: 7,
                    color: theme.text.primary,
                  },
                  {
                    text: `${fmtTokens(m.inputTokens)}/${fmtTokens(m.outputTokens)}`,
                    width: 14,
                    color: theme.text.primary,
                  },
                  {
                    text: fmtTokens(m.thoughtsTokens),
                    width: 9,
                    color: theme.text.secondary,
                  },
                  {
                    text: `${cacheRate.toFixed(0)}%`,
                    width: 7,
                    color: getCacheColor(cacheRate),
                  },
                  { text: latency, width: 8, color: theme.text.accent },
                ]}
              />
            );
          })}
          {hiddenModelCount > 0 && (
            <Text color={theme.text.secondary}>
              {'  ' +
                t('+{{count}} more (run /stats for the full list)', {
                  count: String(hiddenModelCount),
                })}
            </Text>
          )}
        </Box>
      )}

      {/* Code Impact */}
      {(data.report.files.linesAdded > 0 ||
        data.report.files.linesRemoved > 0) && (
        <Box>
          <Text bold color={theme.text.primary}>
            {t('Code Impact')}{' '}
          </Text>
          <Text color={theme.status.success}>
            +{data.report.files.linesAdded.toLocaleString()}
          </Text>
          <Text color={theme.text.primary}> / </Text>
          <Text color={theme.status.error}>
            -{data.report.files.linesRemoved.toLocaleString()}
          </Text>
          <Text color={theme.text.secondary}> {t('net')}: </Text>
          <Text
            color={
              data.report.files.linesAdded - data.report.files.linesRemoved >= 0
                ? theme.status.success
                : theme.status.error
            }
          >
            {data.report.files.linesAdded - data.report.files.linesRemoved >= 0
              ? '+'
              : ''}
            {(
              data.report.files.linesAdded - data.report.files.linesRemoved
            ).toLocaleString()}
          </Text>
        </Box>
      )}
    </Box>
  );
};
