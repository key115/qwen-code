/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { ICON } from '../constants.js';
import { fmtTokens, getSeriesColors } from './stats-helpers.js';
import { useSessionStats } from '../contexts/SessionContext.js';
import {
  computeGenerationRates,
  computeSessionStats,
} from '../utils/computeStats.js';
import { formatDuration } from '../utils/formatters.js';
import {
  getStatusColor,
  TOOL_SUCCESS_RATE_HIGH,
  TOOL_SUCCESS_RATE_MEDIUM,
  USER_AGREEMENT_RATE_HIGH,
  USER_AGREEMENT_RATE_MEDIUM,
} from '../utils/displayUtils.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: 統計ダイアログ（StatsDialog）の「Session」タブを描画する。
// - 呼び出し元: packages/cli/src/ui/components/StatsDialog.tsx（activeTab === 'session' のとき）。
// - 他タブ（Activity / Efficiency）が過去の使用記録を非同期に集計した StatsData を使うのに対し、
//   このタブは SessionContext の現在セッションのメトリクスだけを同期的に読むため、props も読み込み待ちも無い。
// - 表示内容は StatsDisplay.tsx（履歴に残る /stats パネル）とほぼ同じ項目に、生成速度
//   （TTFT: 最初のトークンまでの時間、TPS: 毎秒トークン数）とトークン集計・モデル一覧を加えたもの。

export const SessionTab: React.FC = () => {
  const SERIES_COLORS = getSeriesColors();
  const { stats } = useSessionStats();
  const { metrics } = stats;
  const computed = computeSessionStats(metrics);
  // 【補足】経過時間（Wall Time）はセッション開始時刻から「描画した時点」までの差。
  // 再描画されるたびに new Date() で再計算される。
  const now = new Date();
  const wallDuration = stats.sessionStartTime
    ? now.getTime() - stats.sessionStartTime.getTime()
    : 0;

  // 【補足】全モデル分の入力（prompt）・出力（candidates）・キャッシュ済みトークンを合算し、
  // キャッシュ率（キャッシュ済み / 入力）を求める。
  let totalInput = 0;
  let totalOutput = 0;
  let totalCached = 0;
  for (const m of Object.values(metrics.models)) {
    totalInput += m.tokens.prompt;
    totalOutput += m.tokens.candidates;
    totalCached += m.tokens.cached;
  }
  const cacheRate = totalInput > 0 ? (totalCached / totalInput) * 100 : 0;
  // 【補足】generation は生成速度のメトリクス（計測できたリクエストがない場合は undefined の可能性がある）。
  // computeGenerationRates()（ui/utils/computeStats.ts）が、最新リクエストの TPS、平均 TTFT、
  // セッション全体の TPS（トークン数で重み付け）を返す。計算できない値は undefined になり、表示では「—」。
  const generation = metrics.generation;
  const lastGeneration = generation?.last;
  const { lastTps, averageTtft, sessionTps } =
    computeGenerationRates(generation);

  const successColor = getStatusColor(computed.successRate, {
    green: TOOL_SUCCESS_RATE_HIGH,
    yellow: TOOL_SUCCESS_RATE_MEDIUM,
  });
  const agreementColor = getStatusColor(computed.agreementRate, {
    green: USER_AGREEMENT_RATE_HIGH,
    yellow: USER_AGREEMENT_RATE_MEDIUM,
  });

  // 【補足】ラベル列の固定幅。字下げされたサブ項目（» 付き）は paddingLeft=2 なので幅 26 を使い、
  // 値の開始位置をそろえている。
  const labelWidth = 28;

  // 【補足】JSX 内の既存コメントの訳: Session ID = セッション ID、Interaction Summary = 対話サマリー、
  // Performance = パフォーマンス、Token Summary = トークン集計、Models = モデル一覧。
  return (
    <Box flexDirection="column">
      {/* Session ID */}
      <Box>
        <Box width={labelWidth}>
          <Text color={theme.text.secondary}>{t('Session ID:')}</Text>
        </Box>
        <Text color={theme.text.primary}>{stats.sessionId}</Text>
      </Box>

      {/* Interaction Summary */}
      <Box flexDirection="column" marginTop={1}>
        <Text bold color={theme.text.primary}>
          {t('Interaction Summary')}
        </Text>
        <Box>
          <Box width={labelWidth}>
            <Text color={theme.text.secondary}>{t('Tool Calls:')}</Text>
          </Box>
          <Text color={theme.text.primary}>
            {metrics.tools.totalCalls} ({' '}
            <Text color={theme.status.success}>
              ✓ {metrics.tools.totalSuccess}
            </Text>{' '}
            <Text color={theme.status.error}>✗ {metrics.tools.totalFail}</Text>{' '}
            )
          </Text>
        </Box>
        <Box>
          <Box width={labelWidth}>
            <Text color={theme.text.secondary}>{t('Success Rate:')}</Text>
          </Box>
          <Text color={successColor}>{computed.successRate.toFixed(1)}%</Text>
        </Box>
        {computed.totalDecisions > 0 && (
          <Box>
            <Box width={labelWidth}>
              <Text color={theme.text.secondary}>{t('User Agreement:')}</Text>
            </Box>
            <Text color={agreementColor}>
              {computed.agreementRate.toFixed(1)}%{' '}
              <Text color={theme.text.secondary}>
                ({computed.totalDecisions} {t('reviewed')})
              </Text>
            </Text>
          </Box>
        )}
        {(metrics.files.totalLinesAdded > 0 ||
          metrics.files.totalLinesRemoved > 0) && (
          <Box>
            <Box width={labelWidth}>
              <Text color={theme.text.secondary}>{t('Code Changes:')}</Text>
            </Box>
            <Text color={theme.status.success}>
              +{metrics.files.totalLinesAdded}
            </Text>
            <Text color={theme.text.primary}> </Text>
            <Text color={theme.status.error}>
              -{metrics.files.totalLinesRemoved}
            </Text>
          </Box>
        )}
      </Box>

      {/* Performance */}
      <Box flexDirection="column" marginTop={1}>
        <Text bold color={theme.text.primary}>
          {t('Performance')}
        </Text>
        <Box>
          <Box width={labelWidth}>
            <Text color={theme.text.secondary}>{t('Wall Time:')}</Text>
          </Box>
          <Text color={theme.text.primary}>{formatDuration(wallDuration)}</Text>
        </Box>
        <Box>
          <Box width={labelWidth}>
            <Text color={theme.text.secondary}>{t('Agent Active:')}</Text>
          </Box>
          <Text color={theme.text.primary}>
            {formatDuration(computed.agentActiveTime)}
          </Text>
        </Box>
        <Box paddingLeft={2}>
          <Box width={26}>
            <Text color={theme.text.secondary}>» {t('API Time:')}</Text>
          </Box>
          <Text color={theme.text.primary}>
            {formatDuration(computed.totalApiTime)}{' '}
            <Text color={theme.text.secondary}>
              ({computed.apiTimePercent.toFixed(1)}%)
            </Text>
          </Text>
        </Box>
        <Box paddingLeft={2}>
          <Box width={26}>
            <Text color={theme.text.secondary}>» {t('Tool Time:')}</Text>
          </Box>
          <Text color={theme.text.primary}>
            {formatDuration(computed.totalToolTime)}{' '}
            <Text color={theme.text.secondary}>
              ({computed.toolTimePercent.toFixed(1)}%)
            </Text>
          </Text>
        </Box>
      </Box>

      {lastGeneration && (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color={theme.text.primary}>
            {t('Generation Metrics')} ({t('Latest Request')})
          </Text>
          <Box>
            <Box width={labelWidth}>
              <Text color={theme.text.secondary}>{t('Model')}:</Text>
            </Box>
            <Text color={theme.text.primary}>{lastGeneration.model}</Text>
          </Box>
          <Box>
            <Box width={labelWidth}>
              <Text color={theme.text.secondary}>TTFT:</Text>
            </Box>
            <Text color={theme.text.primary}>
              {formatDuration(lastGeneration.ttftMs)}
            </Text>
          </Box>
          <Box>
            <Box width={labelWidth}>
              <Text color={theme.text.secondary}>{t('Generation Time')}:</Text>
            </Box>
            <Text color={theme.text.primary}>
              {formatDuration(lastGeneration.generationDurationMs)}
            </Text>
          </Box>
          <Box>
            <Box width={labelWidth}>
              <Text color={theme.text.secondary}>
                {t('Output (incl. Reasoning)')}:
              </Text>
            </Box>
            <Text color={theme.text.primary}>
              {lastGeneration.outputTokens.toLocaleString()}
            </Text>
          </Box>
          <Box>
            <Box width={labelWidth}>
              <Text color={theme.text.secondary}>TPS:</Text>
            </Box>
            <Text color={theme.text.primary}>
              {lastTps === undefined ? '—' : `${lastTps.toFixed(1)} tok/s`}
            </Text>
          </Box>
          <Box paddingLeft={2}>
            <Box width={26}>
              <Text color={theme.text.secondary}>» {t('Requests')}:</Text>
            </Box>
            <Text color={theme.text.primary}>{generation.timedRequests}</Text>
          </Box>
          <Box paddingLeft={2}>
            <Box width={26}>
              <Text color={theme.text.secondary}>» {t('Average TTFT')}:</Text>
            </Box>
            <Text color={theme.text.primary}>
              {averageTtft === undefined ? '—' : formatDuration(averageTtft)}
            </Text>
          </Box>
          <Box paddingLeft={2}>
            <Box width={26}>
              <Text color={theme.text.secondary}>» {t('Session TPS')}:</Text>
            </Box>
            <Text color={theme.text.primary}>
              {sessionTps === undefined
                ? '—'
                : `${sessionTps.toFixed(1)} tok/s`}
            </Text>
          </Box>
        </Box>
      )}

      {/* Token Summary */}
      <Box flexDirection="column" marginTop={1}>
        <Text bold color={theme.text.primary}>
          {t('Tokens')}
        </Text>
        <Box>
          <Box width={labelWidth}>
            <Text color={theme.text.secondary}>{t('Input')}:</Text>
          </Box>
          <Text color={theme.status.warning}>
            {totalInput.toLocaleString()}
          </Text>
        </Box>
        <Box>
          <Box width={labelWidth}>
            <Text color={theme.text.secondary}>{t('Output')}:</Text>
          </Box>
          <Text color={theme.status.warning}>
            {totalOutput.toLocaleString()}
          </Text>
        </Box>
        {totalCached > 0 && (
          <Box>
            <Box width={labelWidth}>
              <Text color={theme.text.secondary}>{t('Cached')}:</Text>
            </Box>
            <Text color={theme.status.success}>
              {totalCached.toLocaleString()} ({cacheRate.toFixed(1)}%)
            </Text>
          </Box>
        )}
      </Box>

      {/* Models */}
      {Object.keys(metrics.models).length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color={theme.text.primary}>
            {t('Models')}
          </Text>
          {Object.entries(metrics.models).map(([name, m], i) => (
            <Box key={name}>
              <Text color={SERIES_COLORS[i % SERIES_COLORS.length]}>
                {ICON.CIRCLE_FILLED + ' '}
              </Text>
              <Text color={theme.text.primary}>{name} </Text>
              <Text color={theme.text.secondary}>
                {m.api.totalRequests} {t('reqs')} · {t('in')}=
                {fmtTokens(m.tokens.prompt)} · {t('out')}=
                {fmtTokens(m.tokens.candidates)}
              </Text>
            </Box>
          ))}
        </Box>
      )}
    </Box>
  );
};
