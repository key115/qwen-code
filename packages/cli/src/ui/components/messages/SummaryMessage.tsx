/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /chat summary（プロジェクト要約の生成・保存）実行中/完了時の 1 行ステータス表示。
// summary.stage（'generating' → 'saving' → 'completed'）に応じて文言を切り替え、
// 進行中はスピナー、完了時は緑の ✓ と保存先パスを表示する。
// 履歴アイテムは packages/cli/src/ui/commands/summaryCommand.ts が発行し、
// packages/cli/src/ui/components/HistoryItemDisplay.tsx（type === 'summary'）から描画される。
// 文言は t()（i18n の翻訳関数）経由なので表示言語に追従する。
import type React from 'react';
import { Box, Text } from 'ink';
import type { SummaryProps } from '../../types.js';
import Spinner from 'ink-spinner';
import { Colors } from '../../colors.js';
import { t } from '../../../i18n/index.js';

export interface SummaryDisplayProps {
  summary: SummaryProps;
}

/*
 * Summary messages appear when the /chat summary command is run, and show a loading spinner
 * while summary generation is in progress, followed up by success confirmation.
 *
 * 日本語
 * 要約メッセージは /chat summary コマンド実行時に表示される。要約の生成中はローディングスピナーを、
 * 完了後は成功の確認メッセージを表示する。
 */
export const SummaryMessage: React.FC<SummaryDisplayProps> = ({ summary }) => {
  const getText = () => {
    if (summary.isPending) {
      switch (summary.stage) {
        case 'generating':
          return t('Generating project summary...');
        case 'saving':
          return t('Saving project summary...');
        default:
          return t('Processing summary...');
      }
    }
    const baseMessage = t('Project summary generated and saved successfully!');
    if (summary.filePath) {
      return `${baseMessage} ${t('Saved to: {{filePath}}', {
        filePath: summary.filePath,
      })}`;
    }
    return baseMessage;
  };

  const getIcon = () => {
    if (summary.isPending) {
      return <Spinner type="dots" />;
    }
    return <Text color={Colors.AccentGreen}>✓</Text>;
  };

  return (
    <Box flexDirection="row">
      <Box width={2} flexShrink={0}>
        {getIcon()}
      </Box>
      <Box flexGrow={1}>
        <Text
          color={summary.isPending ? Colors.AccentPurple : Colors.AccentGreen}
        >
          {getText()}
        </Text>
      </Box>
    </Box>
  );
};
