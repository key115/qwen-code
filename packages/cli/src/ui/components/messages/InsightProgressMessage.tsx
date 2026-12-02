/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /insight コマンド実行中の進捗を、スピナー + テキストのプログレスバー
// （█ と ░ で 30 文字幅）+ ステージ名で表示するコンポーネント。
// 履歴アイテム type === 'insight_progress' は packages/cli/src/ui/commands/insightCommand.ts が
// MessageType.INSIGHT_PROGRESS として発行し、slashCommandProcessor.ts 経由で履歴に追加される。
// 呼び出し元: packages/cli/src/ui/components/HistoryItemDisplay.tsx。
import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import type { InsightProgressProps } from '../../types.js';
import Spinner from 'ink-spinner';

interface InsightProgressMessageProps {
  progress: InsightProgressProps;
}

export const InsightProgressMessage: React.FC<InsightProgressMessageProps> = ({
  progress,
}) => {
  // 【補足】分割代入で progress.progress（0〜100 の百分率）を percent という別名で取り出している。
  const { stage, progress: percent, isComplete, error } = progress;
  const width = 30;
  const completedWidth = Math.round((percent / 100) * width);
  const remainingWidth = width - completedWidth;

  const bar =
    '█'.repeat(Math.max(0, completedWidth)) +
    '░'.repeat(Math.max(0, remainingWidth));

  // 【補足】表示の優先順位: エラー（✕ + エラー内容）→ 完了（✓）→ 進行中（スピナー + バー）。
  if (error) {
    return (
      <Box flexDirection="column">
        <Text color={theme.status.error}>✕ {stage}</Text>
        <Text color={theme.text.secondary}>{error}</Text>
      </Box>
    );
  }

  if (isComplete) {
    return (
      <Box flexDirection="row">
        <Text color={theme.status.success}>✓ {stage}</Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="row">
      <Text color={theme.text.accent}>
        <Spinner type="dots" />
      </Text>
      <Text> </Text>
      <Text color={theme.text.secondary}>{bar} </Text>
      <Text color={theme.text.accent}>
        {stage}
        {progress.detail ? ` (${progress.detail})` : ''}
      </Text>
    </Box>
  );
};
