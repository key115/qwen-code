/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - `/agents manage` の管理ダイアログ（manage/AgentsManagerDialog.tsx）で、エージェントを選んだ後に
//   「表示 / 編集 / 削除 / 戻る」の操作を選ぶステップ（MANAGEMENT_STEPS.ACTION_SELECTION）。
// - 選択に応じて onNavigateToStep() で次のステップ（AGENT_VIEWER / EDIT_OPTIONS / DELETE_CONFIRMATION）へ遷移する。
// - 組み込み（builtin）と拡張機能（extension）由来のエージェントは読み取り専用で、「表示」と「戻る」だけを出す。

import { useState } from 'react';
import { Box } from 'ink';
import { RadioButtonSelect } from '../../shared/RadioButtonSelect.js';
import { MANAGEMENT_STEPS } from '../types.js';
import { type SubagentConfig } from '@qwen-code/qwen-code-core';
import { t } from '../../../../i18n/index.js';

interface ActionSelectionStepProps {
  selectedAgent: SubagentConfig | null;
  onNavigateToStep: (step: string) => void;
  onNavigateBack: () => void;
}

export const ActionSelectionStep = ({
  selectedAgent,
  onNavigateToStep,
  onNavigateBack,
}: ActionSelectionStepProps) => {
  const [selectedAction, setSelectedAction] = useState<
    'view' | 'edit' | 'delete' | null
  >(null);

  // Filter actions based on whether the agent is built-in
  // 組み込みエージェントかどうかに応じて操作を絞り込む（絞り込み自体は下の isReadOnly で行う）。
  // 【補足】`'view' as const` は値をリテラル型 'view' として扱わせ、handleActionSelect の引数型と一致させるため。
  const allActions = [
    {
      key: 'view',
      get label() {
        return t('View Agent');
      },
      value: 'view' as const,
    },
    {
      key: 'edit',
      get label() {
        return t('Edit Agent');
      },
      value: 'edit' as const,
    },
    {
      key: 'delete',
      get label() {
        return t('Delete Agent');
      },
      value: 'delete' as const,
    },
    {
      key: 'back',
      get label() {
        return t('Back');
      },
      value: 'back' as const,
    },
  ];

  // Extension-level agents are also read-only (like builtin)
  // 拡張機能レベルのエージェントも（組み込みと同様に）読み取り専用。
  const isReadOnly =
    selectedAgent?.isBuiltin || selectedAgent?.level === 'extension';

  const actions = isReadOnly
    ? allActions.filter(
        (action) => action.value === 'view' || action.value === 'back',
      )
    : allActions;

  const handleActionSelect = (value: 'view' | 'edit' | 'delete' | 'back') => {
    if (value === 'back') {
      onNavigateBack();
      return;
    }

    setSelectedAction(value);

    // Navigate to appropriate step based on action
    // 操作に応じた適切なステップへ遷移する。
    if (value === 'view') {
      onNavigateToStep(MANAGEMENT_STEPS.AGENT_VIEWER);
    } else if (value === 'edit') {
      onNavigateToStep(MANAGEMENT_STEPS.EDIT_OPTIONS);
    } else if (value === 'delete') {
      onNavigateToStep(MANAGEMENT_STEPS.DELETE_CONFIRMATION);
    }
  };

  // 【補足】一度選んだ操作があればその位置を、無ければ先頭（View Agent）を初期選択にする。
  const selectedIndex = selectedAction
    ? actions.findIndex((action) => action.value === selectedAction)
    : 0;

  return (
    <Box flexDirection="column">
      <RadioButtonSelect
        items={actions}
        initialIndex={selectedIndex}
        onSelect={handleActionSelect}
        showNumbers={false}
      />
    </Box>
  );
};
