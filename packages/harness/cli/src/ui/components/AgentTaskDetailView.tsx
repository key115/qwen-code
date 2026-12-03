/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import type { AgentUnifiedTask } from '@qwen-code/core';
import { theme } from '../semantic-colors.js';
import { FEED_MARKER } from '../constants/feedGrammar.js';
import { BaseTabDialog } from './shared/BaseTabDialog.js';
import { resolveAgentColor, AgentNameBadge } from '../utils/agentColors.js';

// 【補足】このファイルの役割: バックグラウンドタスク一覧（UnifiedTaskPanel.tsx）で
// サブエージェントのタスクを選んだ時に表示する詳細ダイアログ。
// エージェント名バッジ・状態バッジ・説明・「現在何をしているか」・起動時のプロンプトを表示する。

interface AgentTaskDetailViewProps {
  task: AgentUnifiedTask;
  onBack: () => void;
}

function AgentStatusBadge({ status }: { status: AgentUnifiedTask['status'] }) {
  switch (status) {
    case 'running':
      return <Text color={theme.status.warning}>Running</Text>;
    case 'completed':
      return (
        <Text color={theme.status.success}>
          {FEED_MARKER.subagentCompleted} Completed
        </Text>
      );
    case 'failed':
      return (
        <Text color={theme.status.error}>
          {FEED_MARKER.subagentError} Failed
        </Text>
      );
    case 'killed':
      return (
        <Text color={theme.text.secondary}>
          {FEED_MARKER.subagentCanceled} Stopped
        </Text>
      );
    default:
      return <Text color={theme.text.secondary}>Pending</Text>;
  }
}

// 【補足】「Current」欄の文言を決める。直近の活動履歴（recentActivity）を新しい順に見て、
// 実行中（running）の項目（例: 実行中のツール呼び出し）があればその表示名を返す。
// slice() でコピーしてから reverse() するのは、元の配列を破壊的に並べ替えないため。
// 実行中の項目が無ければタスク全体の状態を文言にする（失敗時はエラー内容を付ける）。
function currentStatusText(task: AgentUnifiedTask): string {
  const progress = task.progress;
  const activeItem = progress?.recentActivity
    ?.slice()
    .reverse()
    .find((item) => item.status === 'running');

  if (activeItem) {
    return activeItem.displayName ?? activeItem.content;
  }

  switch (task.status) {
    case 'running':
      return 'Running';
    case 'completed':
      return 'Completed';
    case 'failed':
      return task.error ? `Failed: ${task.error}` : 'Failed';
    case 'killed':
      return 'Stopped';
    default:
      return 'Pending';
  }
}

/**
 * Detail view for a running/completed agent task in the UnifiedTaskPanel.
 * Shows the prompt and current execution status only.
 */
// タスクパネルで実行中または完了したエージェントのタスクを表示する詳細画面。
// プロンプトと現在の実行状態を示す。
export const AgentTaskDetailView: React.FC<AgentTaskDetailViewProps> = ({
  task,
  onBack,
}) => {
  const agentBgColor = resolveAgentColor(task.color);
  const promptLines = task.prompt.split('\n');

  return (
    <BaseTabDialog
      title={`Agent · ${task.agentName}`}
      tabs={[]}
      activeKey=""
      onTabChange={() => {}}
      onClose={onBack}
    >
      <Box flexDirection="column" marginTop={1}>
        <Box flexDirection="row" gap={1}>
          <AgentNameBadge name={task.agentName} bgColor={agentBgColor} />
          <Text color={theme.text.secondary}>·</Text>
          <AgentStatusBadge status={task.status} />
        </Box>

        <Box marginTop={1}>
          <Text color={theme.text.secondary} wrap="wrap">
            {task.description}
          </Text>
        </Box>

        <Box flexDirection="column" marginTop={1}>
          <Text color={theme.text.secondary}>Current</Text>
          <Text wrap="wrap">{currentStatusText(task)}</Text>
        </Box>

        <Box flexDirection="column" marginTop={1}>
          <Text color={theme.text.secondary}>Prompt</Text>
          {promptLines.map((line, index) => (
            <Text key={index} color={theme.text.secondary} wrap="wrap">
              {line}
            </Text>
          ))}
        </Box>
      </Box>
    </BaseTabDialog>
  );
};
