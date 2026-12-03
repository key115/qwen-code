/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: AGENTS.md（モデルに常に読ませるプロジェクトの指示ファイル）の中の
// `@import` がプロジェクト外のパス（例: @../../secret/notes.md）を参照していたとき、読み込んでよいか確認するダイアログ。
// 【補足】なぜ必要か: 取り込んだ内容はそのまま LLM のコンテキストに入るため、悪意あるリポジトリが
// ホームディレクトリの秘密ファイルなどをモデル（＝外部 API）へ送らせる危険がある。そこで core 側が
// 外部参照をいったんブロックし（BlockedExternalImport）、ユーザーの承認を待つ。
// 呼び出し元は components/DialogManager.tsx。結果は hooks/useLocalTuiSessionOrchestrator.ts の
// handleExternalImportApproval() が受け取り、承認なら外部 import を解決し直す（常に許可ならプロジェクト設定に保存）。
import { Box, Text } from 'ink';
import type React from 'react';
import { useCallback } from 'react';
import { theme } from '../semantic-colors.js';
import type { BlockedExternalImport } from '@qwen-code/core';
import {
  RadioButtonSelect,
  type RadioSelectItem,
} from './shared/RadioButtonSelect.js';
import { BaseTabDialog } from './shared/BaseTabDialog.js';

// 【補足】TypeScript の文字列 enum。APPROVE＝このセッションだけ許可、ALWAYS_APPROVE＝このプロジェクトでは
// 今後も許可（設定に保存）、REJECT＝拒否（同じ内容では再度聞かない）。
export enum ExternalImportApprovalChoice {
  APPROVE = 'approve',
  ALWAYS_APPROVE = 'always_approve',
  REJECT = 'reject',
}

export interface ExternalImportApprovalResult {
  choice: ExternalImportApprovalChoice;
}

interface ExternalImportApprovalDialogProps {
  pendingImports: readonly BlockedExternalImport[];
  onComplete: (result: ExternalImportApprovalResult) => void;
}

/**
 * Dialog for approving/rejecting external @import references in AGENTS.md files.
 * Shows all blocked imports and provides approve/always-approve/reject options.
 */
// AGENTS.md から外部を参照する @import の許可を確認する画面。
// 保留した参照をすべて示し、今回のみ許可、常に許可、拒否から選べるようにする。
export const ExternalImportApprovalDialog: React.FC<
  ExternalImportApprovalDialogProps
> = ({ pendingImports, onComplete }) => {
  // 【補足】Esc でダイアログを閉じた場合は「拒否」として扱う（安全側に倒す）。
  const handleReject = useCallback(() => {
    onComplete({ choice: ExternalImportApprovalChoice.REJECT });
  }, [onComplete]);

  if (pendingImports.length === 0) {
    return null;
  }

  const options: Array<RadioSelectItem<ExternalImportApprovalChoice>> = [
    {
      label: 'Allow for this session',
      value: ExternalImportApprovalChoice.APPROVE,
      key: 'approve',
    },
    {
      label: 'Always allow for this project',
      value: ExternalImportApprovalChoice.ALWAYS_APPROVE,
      key: 'always_approve',
    },
    {
      label: 'Reject',
      value: ExternalImportApprovalChoice.REJECT,
      key: 'reject',
    },
  ];

  const handleSelect = (choice: ExternalImportApprovalChoice): void => {
    onComplete({ choice });
  };

  const title =
    pendingImports.length === 1
      ? 'An AGENTS.md file imports a path outside the project'
      : `AGENTS.md files import ${pendingImports.length} paths outside the project`;

  return (
    <BaseTabDialog
      title={title}
      onClose={handleReject}
      borderColor={theme.status.warning}
    >
      <Box marginBottom={1}>
        <Text color={theme.text.primary}>
          External imports can include arbitrary file content into the model
          context. Review the paths below before approving.
        </Text>
      </Box>

      <Box flexDirection="column" marginBottom={1}>
        {pendingImports.map((imp, idx) => (
          <Box key={idx} marginLeft={2} flexDirection="column">
            <Text color={theme.text.primary} bold>
              {imp.resolvedPath}
            </Text>
            <Text color={theme.text.secondary} dimColor>
              from {imp.sourceFile}
            </Text>
          </Box>
        ))}
      </Box>

      <RadioButtonSelect
        items={options}
        onSelect={handleSelect}
        isFocused={true}
      />
    </BaseTabDialog>
  );
};
