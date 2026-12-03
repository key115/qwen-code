/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { RadioButtonSelect } from './RadioButtonSelect.js';

// 【補足】このファイルの役割: エージェント / フック / スキルの詳細画面
// （../AgentDetailEditor.tsx, ../HookDetailView.tsx, ../SkillDetailView.tsx）で、
// 削除操作の前に表示する共通の Yes/No 確認 UI。実際の削除処理は呼び出し元の onConfirm が行う。
// 誤操作防止のため、初期選択は先頭の「No, keep it」（削除しない）になっている。

export interface DeleteConfirmationProps {
  /** e.g. 'agent "my-agent"' or 'hook "on-save"' */
  // 対象の種類と名前の例。
  // agent の my-agent や hook の on-save など。
  itemLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Inline delete confirmation prompt with Yes/No radio buttons.
 */
// 「はい」「いいえ」のラジオボタンで削除を確認する行内プロンプト。
export function DeleteConfirmation({
  itemLabel,
  onConfirm,
  onCancel,
}: DeleteConfirmationProps): React.JSX.Element {
  return (
    <Box flexDirection="column">
      <Box marginBottom={1}>
        <Text color={theme.status.warning} bold>
          ⚠ Are you sure you want to delete {itemLabel}?
        </Text>
      </Box>
      <RadioButtonSelect
        items={[
          { key: 'no', label: 'No, keep it', value: false },
          { key: 'yes', label: 'Yes, delete it', value: true },
        ]}
        onSelect={(confirmed: boolean) => {
          if (confirmed) {
            onConfirm();
          } else {
            onCancel();
          }
        }}
        isFocused={true}
        showNumbers={false}
      />
    </Box>
  );
}
