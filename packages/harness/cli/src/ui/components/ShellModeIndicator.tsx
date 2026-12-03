/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 入力欄で `!` を押してシェルモード（入力をそのままシェルコマンドとして実行するモード）に
// 入ったとき、入力欄の下のステータス行に「shell mode enabled（esc で解除）」のような表示を出す小さなコンポーネント。
// StatusRow.tsx がシェルモード中にこれを描画する。文言は i18n（多言語化）サービスから取得する。
// Ink は React のコンポーネントを端末の文字表示に変換するライブラリで、<Box> は div 相当、<Text> は文字列の表示。
import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { useI18nService } from '../i18n/index.js';

export const ShellModeIndicator: React.FC = () => {
  const i18n = useI18nService();
  return (
    <Box>
      <Text color={theme.ui.symbol}>
        {i18n.get('status.shellMode')}
        <Text color={theme.text.secondary}>
          {i18n.get('status.shellModeDisable')}
        </Text>
      </Text>
    </Box>
  );
};
