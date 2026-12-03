/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 起動時に表示するウェルカムヘッダーの簡素版（CLI 名 + バージョンのみ）。
// components/AppHeader.tsx で、装飾付きのカスタムヘッダーの描画が例外で失敗したときの
// フォールバック（Error Boundary の fallback）として使われる。失敗しにくいよう最小限の構成にしてある。
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import type { CliWelcomeHeaderProps } from './WelcomeHeaderProps.js';

export function DefaultWelcomeHeader({
  cliDisplayName,
  versionLabel,
}: CliWelcomeHeaderProps) {
  return (
    <Box flexDirection="column" marginTop={1} marginBottom={1} paddingLeft={1}>
      <Box>
        <Text bold color={theme.text.primary}>
          {cliDisplayName}
        </Text>
        <Text color={theme.text.secondary}> {versionLabel}</Text>
      </Box>
    </Box>
  );
}
