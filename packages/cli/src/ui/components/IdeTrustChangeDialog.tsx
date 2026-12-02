/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { relaunchApp } from '../../utils/processUtils.js';
import { type RestartReason } from '../hooks/useIdeTrustListener.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

// 【補足】このファイルの役割: IDE 連携（VS Code 拡張など）経由でワークスペースの信頼（trust）状態が
// 変わったときに表示する警告ダイアログ。変更の反映には Qwen Code の再起動が必要で（【推測】信頼状態は
// 起動時に読み込む設定・権限に影響するため）、'r' キーで relaunchApp()（utils/processUtils.ts）を呼んで再起動する。
// 呼び出し元: packages/cli/src/ui/components/DialogManager.tsx（uiState.ideTrustRestartReason がある場合）。
// 再起動理由（RestartReason）は hooks/useIdeTrustListener.ts が判定する。

interface IdeTrustChangeDialogProps {
  reason: RestartReason;
}

const debugLogger = createDebugLogger('IDE_TRUST_DIALOG');

export const IdeTrustChangeDialog = ({ reason }: IdeTrustChangeDialogProps) => {
  // 【補足】useKeypress は Ink の標準入力からキー入力を購読するフック。isActive: true なので
  // このダイアログ表示中は常に 'r' / 'R' を監視し、押されたらプロセスを再起動する。
  useKeypress(
    (key) => {
      if (key.name === 'r' || key.name === 'R') {
        relaunchApp();
      }
    },
    { isActive: true },
  );

  // 【補足】reason ごとに文言を変える: 'CONNECTION_CHANGE'（IDE 接続の変化）、'TRUST_CHANGE'（IDE 側の信頼設定の変化）。
  let message = 'Workspace trust has changed.';
  if (reason === 'NONE') {
    // This should not happen, but provides a fallback and a debug log.
    // 本来起こり得ないが、念のためフォールバック（既定メッセージ）とデバッグログを用意している。
    debugLogger.error(
      'IdeTrustChangeDialog rendered with unexpected reason "NONE"',
    );
  } else if (reason === 'CONNECTION_CHANGE') {
    message =
      'Workspace trust has changed due to a change in the IDE connection.';
  } else if (reason === 'TRUST_CHANGE') {
    message = 'Workspace trust has changed due to a change in the IDE trust.';
  }

  return (
    <Box borderStyle="round" borderColor={theme.status.warning} paddingX={1}>
      <Text color={theme.status.warning}>
        {message} Press &apos;r&apos; to restart Qwen Code and apply the
        changes.
      </Text>
    </Box>
  );
};
