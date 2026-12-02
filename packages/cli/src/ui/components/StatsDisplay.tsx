/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import Gradient from 'ink-gradient';
import { theme } from '../semantic-colors.js';
import { formatDuration } from '../utils/formatters.js';
import type { ModelMetrics } from '../contexts/SessionContext.js';
import { useSessionStats } from '../contexts/SessionContext.js';
import {
  getStatusColor,
  TOOL_SUCCESS_RATE_HIGH,
  TOOL_SUCCESS_RATE_MEDIUM,
  USER_AGREEMENT_RATE_HIGH,
  USER_AGREEMENT_RATE_MEDIUM,
} from '../utils/displayUtils.js';
import { getRenderableGradientColors } from '../utils/gradientUtils.js';
import { computeSessionStats } from '../utils/computeStats.js';
import { flattenModelsBySource } from '../utils/modelsBySource.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: 終了時サマリーや 'stats' 型の履歴項目として表示される
// 「セッション統計」パネル（Ink コンポーネント）を描画する。
// （対話モードの `/stats`（引数なし）は統計ダイアログ StatsDialog.tsx を開くので、このパネルではない。）
// - 呼び出し元: packages/cli/src/ui/components/HistoryItemDisplay.tsx（履歴項目 type === 'stats'）、
//   packages/cli/src/ui/components/SessionSummaryDisplay.tsx（終了時 /quit のサマリー、title 付き）。
// - データ源: SessionContext の useSessionStats()（API・ツール・ファイル変更のメトリクス）を読み、
//   ui/utils/computeStats.ts の computeSessionStats() で成功率・キャッシュ効率などの派生値を計算する。
// - 関連: ModelStatsDisplay.tsx（/stats model）、ToolStatsDisplay.tsx（/stats tools）。
// Ink は React のコンポーネントモデルでターミナルに描画するライブラリで、Box は flexbox レイアウト、
// Text は文字列描画に相当する（Java の Swing の JPanel / JLabel に近いイメージ）。

// A more flexible and powerful StatRow component
//
// 日本語
// より柔軟で強力な StatRow コンポーネント。
// 【補足】左にラベル（固定幅）、右に任意の値（children）を並べる 1 行。
interface StatRowProps {
  title: string;
  children: React.ReactNode; // Use children to allow for complex, colored values（色分けしたり複数要素を組み合わせたりした値を表示できるよう、children で受け取る。）
}

// 【補足】JSX 内の既存コメントの訳: 「ラベル欄を固定幅にして、値の開始位置をそろえる余白（gutter）を作る」
// 「修正: children を残り幅いっぱいに伸びる Box で包む」。
const StatRow: React.FC<StatRowProps> = ({ title, children }) => (
  <Box>
    {/* Fixed width for the label creates a clean "gutter" for alignment */}
    <Box width={28}>
      <Text color={theme.text.link}>{title}</Text>
    </Box>
    {/* FIX: Wrap children in a Box that can grow to fill remaining space */}
    <Box flexGrow={1}>{children}</Box>
  </Box>
);

// A SubStatRow for indented, secondary information
//
// 日本語
// 字下げして副次的な情報を表示する SubStatRow。
interface SubStatRowProps {
  title: string;
  children: React.ReactNode;
}

// 【補足】JSX 内の既存コメントの訳: 「先頭の『» 』の分だけ幅を調整する（28 - 2 = 26）」
// 「修正: ここにも同じ flexGrow の修正を適用する」。
const SubStatRow: React.FC<SubStatRowProps> = ({ title, children }) => (
  <Box paddingLeft={2}>
    {/* Adjust width for the "» " prefix */}
    <Box width={26}>
      <Text color={theme.text.secondary}>» {title}</Text>
    </Box>
    {/* FIX: Apply the same flexGrow fix here */}
    <Box flexGrow={1}>{children}</Box>
  </Box>
);

// A Section component to group related stats
//
// 日本語
// 関連する統計をまとめる Section コンポーネント。
interface SectionProps {
  title: string;
  children: React.ReactNode;
}

const Section: React.FC<SectionProps> = ({ title, children }) => (
  <Box flexDirection="column" width="100%" marginBottom={1}>
    <Text bold color={theme.text.primary}>
      {title}
    </Text>
    {children}
  </Box>
);

const ModelUsageTable: React.FC<{
  models: Record<string, ModelMetrics>;
  totalCachedTokens: number;
  cacheEfficiency: number;
}> = ({ models, totalCachedTokens, cacheEfficiency }) => {
  // 35 + 8 + 15 + 15 = 73, fitting within the 76-column panel allocated
  // when the terminal is at the default 80-column width. Subagent labels
  // longer than 35 characters will wrap — acceptable cosmetic trade-off
  // given the alternative is overflowing the panel border.
  //
  // 日本語
  // 35 + 8 + 15 + 15 = 73 で、ターミナルが既定の 80 桁のときに割り当てられる 76 桁のパネル内に収まる。
  // 35 文字を超えるサブエージェントのラベルは折り返されるが、パネルの枠線からはみ出すよりは
  // 見た目上許容できるトレードオフとしている。
  const nameWidth = 35;
  const requestsWidth = 8;
  const inputTokensWidth = 15;
  const outputTokensWidth = 15;

  // 【補足】flattenModelsBySource()（ui/utils/modelsBySource.ts）は、モデルごとのメトリクスを
  // 「モデル × 呼び出し元（メイン会話 / サブエージェント等）」の行に平坦化する。
  // リクエスト数 0 のモデルは除外される。1 要素 = 表の 1 行になる。
  const entries = flattenModelsBySource(models);

  // 【補足】JSX 内の既存コメントの訳: Header = 見出し行、Divider = 区切り線、Rows = データ行。
  return (
    <Box flexDirection="column" marginTop={1}>
      {/* Header */}
      <Box>
        <Box width={nameWidth}>
          <Text bold color={theme.text.primary}>
            {t('Model Usage')}
          </Text>
        </Box>
        <Box width={requestsWidth} justifyContent="flex-end">
          <Text bold color={theme.text.primary}>
            {t('Reqs')}
          </Text>
        </Box>
        <Box width={inputTokensWidth} justifyContent="flex-end">
          <Text bold color={theme.text.primary}>
            {t('Input Tokens')}
          </Text>
        </Box>
        <Box width={outputTokensWidth} justifyContent="flex-end">
          <Text bold color={theme.text.primary}>
            {t('Output Tokens')}
          </Text>
        </Box>
      </Box>
      {/* Divider */}
      <Box
        borderStyle="round"
        borderBottom={true}
        borderTop={false}
        borderLeft={false}
        borderRight={false}
        borderColor={theme.border.default}
        width={nameWidth + requestsWidth + inputTokensWidth + outputTokensWidth}
      ></Box>

      {/* Rows */}
      {entries.map(({ key, label, metrics }) => (
        <Box key={key}>
          <Box width={nameWidth}>
            <Text color={theme.text.primary}>{label}</Text>
          </Box>
          <Box width={requestsWidth} justifyContent="flex-end">
            <Text color={theme.text.primary}>{metrics.api.totalRequests}</Text>
          </Box>
          <Box width={inputTokensWidth} justifyContent="flex-end">
            <Text color={theme.status.warning}>
              {metrics.tokens.prompt.toLocaleString()}
            </Text>
          </Box>
          <Box width={outputTokensWidth} justifyContent="flex-end">
            <Text color={theme.status.warning}>
              {metrics.tokens.candidates.toLocaleString()}
            </Text>
          </Box>
        </Box>
      ))}
      {cacheEfficiency > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <Text color={theme.text.primary}>
            <Text color={theme.status.success}>{t('Savings Highlight:')}</Text>{' '}
            {totalCachedTokens.toLocaleString()} ({cacheEfficiency.toFixed(1)}
            %){' '}
            {t('of input tokens were served from the cache, reducing costs.')}
          </Text>
          <Box height={1} />
          <Text color={theme.text.secondary}>
            » {t('Tip: For a full token breakdown, run `/stats model`.')}
          </Text>
        </Box>
      )}
    </Box>
  );
};

interface StatsDisplayProps {
  duration: string;
  title?: string;
  width?: number;
}

export const StatsDisplay: React.FC<StatsDisplayProps> = ({
  duration,
  title,
  width,
}) => {
  // 【補足】useSessionStats() は React Context から現在セッションの統計を取得するフック。
  // `const { a, b } = obj` は分割代入（destructuring）で、Java の getter 呼び出しをまとめて書く構文。
  // computeSessionStats() は成功率・同意率・API 時間比率・キャッシュ効率などを算出する純粋関数。
  const { stats } = useSessionStats();
  const { metrics } = stats;
  const { models, tools, files } = metrics;
  const computed = computeSessionStats(metrics);

  // 【補足】成功率・ユーザー同意率を緑/黄/赤で色分けするためのしきい値。
  // getStatusColor()（ui/utils/displayUtils.ts）が値としきい値から色を返す。
  const successThresholds = {
    green: TOOL_SUCCESS_RATE_HIGH,
    yellow: TOOL_SUCCESS_RATE_MEDIUM,
  };
  const agreementThresholds = {
    green: USER_AGREEMENT_RATE_HIGH,
    yellow: USER_AGREEMENT_RATE_MEDIUM,
  };
  const successColor = getStatusColor(computed.successRate, successThresholds);
  const agreementColor = getStatusColor(
    computed.agreementRate,
    agreementThresholds,
  );

  // 【補足】タイトル描画。title が渡された場合（終了時サマリーなど）はテーマのグラデーション色で描画し、
  // グラデーション色が使えないテーマではアクセント色の単色にフォールバックする。
  // title が無ければ既定の「Session Stats」を表示する。
  const renderTitle = () => {
    if (title) {
      const gradientColors = getRenderableGradientColors(theme.ui.gradient);
      return gradientColors ? (
        <Gradient colors={gradientColors}>
          <Text bold color={theme.text.primary}>
            {title}
          </Text>
        </Gradient>
      ) : (
        <Text bold color={theme.text.accent}>
          {title}
        </Text>
      );
    }
    return (
      <Text bold color={theme.text.accent}>
        {t('Session Stats')}
      </Text>
    );
  };

  // 【補足】パネル構成: タイトル → 対話サマリー（ツール呼び出し・成功率・同意率・コード変更行数）
  // → パフォーマンス（経過時間・API/ツール時間）→ モデル別使用量表（モデル利用がある場合のみ）。
  // `cond && <X/>` は JSX の条件付き描画で、cond が falsy なら何も描画しない。
  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      paddingY={1}
      paddingX={2}
      width={width}
    >
      {renderTitle()}
      <Box height={1} />

      <Section title={t('Interaction Summary')}>
        <StatRow title={t('Session ID:')}>
          <Text color={theme.text.primary}>{stats.sessionId}</Text>
        </StatRow>
        <StatRow title={t('Tool Calls:')}>
          <Text color={theme.text.primary}>
            {tools.totalCalls} ({' '}
            <Text color={theme.status.success}>✓ {tools.totalSuccess}</Text>{' '}
            <Text color={theme.status.error}>x {tools.totalFail}</Text> )
          </Text>
        </StatRow>
        <StatRow title={t('Success Rate:')}>
          <Text color={successColor}>{computed.successRate.toFixed(1)}%</Text>
        </StatRow>
        {computed.totalDecisions > 0 && (
          <StatRow title={t('User Agreement:')}>
            <Text color={agreementColor}>
              {computed.agreementRate.toFixed(1)}%{' '}
              <Text color={theme.text.secondary}>
                ({computed.totalDecisions} {t('reviewed')})
              </Text>
            </Text>
          </StatRow>
        )}
        {files &&
          (files.totalLinesAdded > 0 || files.totalLinesRemoved > 0) && (
            <StatRow title={t('Code Changes:')}>
              <Text color={theme.text.primary}>
                <Text color={theme.status.success}>
                  +{files.totalLinesAdded}
                </Text>{' '}
                <Text color={theme.status.error}>
                  -{files.totalLinesRemoved}
                </Text>
              </Text>
            </StatRow>
          )}
      </Section>

      <Section title={t('Performance')}>
        <StatRow title={t('Wall Time:')}>
          <Text color={theme.text.primary}>{duration}</Text>
        </StatRow>
        <StatRow title={t('Agent Active:')}>
          <Text color={theme.text.primary}>
            {formatDuration(computed.agentActiveTime)}
          </Text>
        </StatRow>
        <SubStatRow title={t('API Time:')}>
          <Text color={theme.text.primary}>
            {formatDuration(computed.totalApiTime)}{' '}
            <Text color={theme.text.secondary}>
              ({computed.apiTimePercent.toFixed(1)}%)
            </Text>
          </Text>
        </SubStatRow>
        <SubStatRow title={t('Tool Time:')}>
          <Text color={theme.text.primary}>
            {formatDuration(computed.totalToolTime)}{' '}
            <Text color={theme.text.secondary}>
              ({computed.toolTimePercent.toFixed(1)}%)
            </Text>
          </Text>
        </SubStatRow>
      </Section>

      {Object.keys(models).length > 0 && (
        <ModelUsageTable
          models={models}
          totalCachedTokens={computed.totalCachedTokens}
          cacheEfficiency={computed.cacheEfficiency}
        />
      )}
    </Box>
  );
};
