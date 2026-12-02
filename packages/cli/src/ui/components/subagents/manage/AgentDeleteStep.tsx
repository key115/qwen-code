/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - 管理ダイアログ（manage/AgentsManagerDialog.tsx）の削除確認ステップ（MANAGEMENT_STEPS.DELETE_CONFIRMATION）。
// - y または Enter で親から渡された onDelete()（実際の削除は SubagentManager.deleteSubagent()）を呼び、
//   n で前のステップに戻る。Esc による戻りは親ダイアログ側で集中処理している。

import { Box, Text } from 'ink';
import type { SubagentConfig } from '@qwen-code/qwen-code-core/subagents/types.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { StepNavigationProps } from '../types.js';
import { theme } from '../../../semantic-colors.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { t } from '../../../../i18n/index.js';

interface AgentDeleteStepProps extends StepNavigationProps {
  selectedAgent: SubagentConfig | null;
  onDelete: (agent: SubagentConfig) => Promise<void>;
}

const debugLogger = createDebugLogger('AGENT_DELETE_STEP');

export function AgentDeleteStep({
  selectedAgent,
  onDelete,
  onNavigateBack,
}: AgentDeleteStepProps) {
  // 【補足】削除に失敗した場合はデバッグログに出すだけで、画面上にはエラーを表示しない。
  useKeypress(
    async (key) => {
      if (!selectedAgent) return;

      if (key.name === 'y' || key.name === 'return') {
        try {
          await onDelete(selectedAgent);
          // Navigation will be handled by the parent component after successful deletion
          // 削除成功後の画面遷移は親コンポーネントが行う。
        } catch (error) {
          debugLogger.error('Failed to delete agent:', error);
        }
      } else if (key.name === 'n') {
        onNavigateBack();
      }
    },
    { isActive: true },
  );

  if (!selectedAgent) {
    return (
      <Box>
        <Text color={theme.status.error}>{t('No agent selected')}</Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Text color={theme.status.error}>
        {t('Are you sure you want to delete agent "{{name}}"?', {
          name: selectedAgent.name,
        })}
      </Text>
    </Box>
  );
}
