/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ダイアログ表示中に Ctrl+C / Ctrl+D を 1 回押したとき、
// 「もう一度押すと終了します」という警告を出す。誤操作で CLI が即終了しないための 2 段階確認の表示部分。
// 押下状態（ctrlCPressedOnce など）は UIState が管理し、一定時間で自動的にリセットされる【推測】。
// 入力欄が出ている通常時は別の場所（入力欄付近）で同様の案内を出すため、ここは dialogsVisible のときだけ表示する。
// 呼び出し元は components/MainControls.tsx。
import type React from 'react';
import { Box, Text } from 'ink';
import { useUIState } from '../contexts/UIStateContext.js';
import { theme } from '../semantic-colors.js';
import { useI18nService } from '../i18n/index.js';

export const ExitWarning: React.FC = () => {
  const uiState = useUIState();
  const i18n = useI18nService();
  return (
    <>
      {uiState.dialogsVisible && uiState.ctrlCPressedOnce && (
        <Box marginTop={1}>
          <Text color={theme.status.warning}>
            {i18n.get('status.exitWarning', { shortcut: 'Ctrl+C' })}
          </Text>
        </Box>
      )}

      {uiState.dialogsVisible && uiState.ctrlDPressedOnce && (
        <Box marginTop={1}>
          <Text color={theme.status.warning}>
            {i18n.get('status.exitWarning', { shortcut: 'Ctrl+D' })}
          </Text>
        </Box>
      )}
    </>
  );
};
