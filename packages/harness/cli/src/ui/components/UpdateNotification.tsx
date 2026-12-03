/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 新しいバージョンがあることなどを、警告色の枠線付きボックスで表示するだけのコンポーネント。
// 表示する文言は呼び出し側が message として渡す。現在、自動更新の進捗表示は UpdateStatusBar.tsx が担っており、
// このパッケージ内ではテスト以外からの import は見当たらない【推測: 旧来の表示方法の名残】。
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { getBorderStyle } from '../utils/borderStyles.js';

interface UpdateNotificationProps {
  message: string;
}

export const UpdateNotification = ({ message }: UpdateNotificationProps) => (
  <Box
    borderStyle={getBorderStyle('dialog')}
    borderColor={theme.status.warning}
    paddingX={1}
    marginY={1}
  >
    <Text color={theme.status.warning}>{message}</Text>
  </Box>
);
