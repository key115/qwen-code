/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import type { SkillCallStats } from '@qwen-code/qwen-code-core';
import { t } from '../../i18n/index.js';
import { useSessionStats } from '../contexts/SessionContext.js';
import { theme } from '../semantic-colors.js';
import {
  getStatusColor,
  TOOL_SUCCESS_RATE_HIGH,
  TOOL_SUCCESS_RATE_MEDIUM,
} from '../utils/displayUtils.js';

// 【補足】このファイルの役割: 現在のセッションでスキル（skill: SKILL.md で定義される
// 再利用可能な手順パッケージ）が何回呼ばれ、何回成功/失敗したかを表形式で表示する。
// `/stats skills` 系のコマンド結果として履歴に追加され、
// packages/cli/src/ui/components/HistoryItemDisplay.tsx から描画される。
// 集計値は useSessionStats()（SessionContext）が保持するセッションメトリクスの skills 部分。

// 【補足】各列の固定幅（文字数）。Ink の Box に width を指定して簡易的な表組みを実現している。
const SKILL_NAME_COL_WIDTH = 30;
const CALLS_COL_WIDTH = 8;
const SUCCESS_COL_WIDTH = 8;
const FAIL_COL_WIDTH = 8;
const SUCCESS_RATE_COL_WIDTH = 15;

// 【補足】1 スキル分の行。成功率（%）を計算し、しきい値（HIGH / MEDIUM）に応じて
// 緑・黄・赤に色分けする。呼び出し 0 回のときは 0 除算を避けて 0% とする。
const StatRow: React.FC<{
  name: string;
  stats: SkillCallStats;
}> = ({ name, stats }) => {
  const successRate = stats.count > 0 ? (stats.success / stats.count) * 100 : 0;
  const successColor = getStatusColor(successRate, {
    green: TOOL_SUCCESS_RATE_HIGH,
    yellow: TOOL_SUCCESS_RATE_MEDIUM,
  });

  return (
    <Box>
      <Box width={SKILL_NAME_COL_WIDTH}>
        <Text color={theme.text.link}>{name}</Text>
      </Box>
      <Box width={CALLS_COL_WIDTH} justifyContent="flex-end">
        <Text color={theme.text.primary}>{stats.count}</Text>
      </Box>
      <Box width={SUCCESS_COL_WIDTH} justifyContent="flex-end">
        <Text color={theme.status.success}>{stats.success}</Text>
      </Box>
      <Box width={FAIL_COL_WIDTH} justifyContent="flex-end">
        <Text color={stats.fail > 0 ? theme.status.error : theme.text.primary}>
          {stats.fail}
        </Text>
      </Box>
      <Box width={SUCCESS_RATE_COL_WIDTH} justifyContent="flex-end">
        <Text color={successColor}>{successRate.toFixed(1)}%</Text>
      </Box>
    </Box>
  );
};

interface SkillStatsDisplayProps {
  width?: number;
}

export const SkillStatsDisplay: React.FC<SkillStatsDisplayProps> = ({
  width,
}) => {
  const { stats } = useSessionStats();
  // 【補足】`??`（Null 合体演算子）: 左辺が null / undefined のときだけ右辺の既定値を使う。
  // スキルメトリクスがまだ一度も記録されていない場合に備えた空の集計。
  // その後、呼び出し回数 > 0 のスキルだけを「回数の多い順 → 同数なら名前順」に並べる。
  const skills = stats.metrics.skills ?? {
    totalCalls: 0,
    totalSuccess: 0,
    totalFail: 0,
    byName: {},
  };
  const activeSkills = Object.entries(skills.byName)
    .filter(([, metrics]) => metrics.count > 0)
    .sort(([leftName, left], [rightName, right]) => {
      const countDelta = right.count - left.count;
      return countDelta !== 0 ? countDelta : leftName.localeCompare(rightName);
    });

  if (activeSkills.length === 0) {
    return (
      <Box
        borderStyle="round"
        borderColor={theme.border.default}
        paddingY={1}
        paddingX={2}
        width={width}
      >
        <Text color={theme.text.primary}>
          {t('No skill calls have been made in this session.')}
        </Text>
      </Box>
    );
  }

  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      paddingY={1}
      paddingX={2}
      width={width}
    >
      <Text bold color={theme.text.accent}>
        {t('Skill Stats For Nerds')}
      </Text>
      <Box height={1} />

      <Box>
        <Box width={SKILL_NAME_COL_WIDTH}>
          <Text bold color={theme.text.primary}>
            {t('Skill Name')}
          </Text>
        </Box>
        <Box width={CALLS_COL_WIDTH} justifyContent="flex-end">
          <Text bold color={theme.text.primary}>
            {t('Calls')}
          </Text>
        </Box>
        <Box width={SUCCESS_COL_WIDTH} justifyContent="flex-end">
          <Text bold color={theme.text.primary}>
            {t('OK')}
          </Text>
        </Box>
        <Box width={FAIL_COL_WIDTH} justifyContent="flex-end">
          <Text bold color={theme.text.primary}>
            {t('Fail')}
          </Text>
        </Box>
        <Box width={SUCCESS_RATE_COL_WIDTH} justifyContent="flex-end">
          <Text bold color={theme.text.primary}>
            {t('Success Rate')}
          </Text>
        </Box>
      </Box>

      <Box
        borderStyle="single"
        borderBottom={true}
        borderTop={false}
        borderLeft={false}
        borderRight={false}
        borderColor={theme.border.default}
        width="100%"
      />

      {activeSkills.map(([name, skillStats]) => (
        <StatRow key={name} name={name} stats={skillStats} />
      ))}
    </Box>
  );
};
