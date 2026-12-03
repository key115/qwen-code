/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { getBorderStyle } from '../../utils/borderStyles.js';

// 【補足】このファイルの役割: 「上に区切り線、その下に太字の見出し（＋灰色の補足）」を描くセクション見出し。
// 例: ../ShortcutsHelp.tsx のキーボードショートカット一覧で各カテゴリの見出しに使われる。
// 区切り線は ./HorizontalLine.tsx と同じく「上の枠線だけを持つ Box」で描いている。
// 端末幅が足りない場合、見出しは末尾を省略（truncate-end）して 1 行に収める。
export const SectionHeader: React.FC<{ title: string; subtitle?: string }> = ({
  title,
  subtitle,
}) => (
  <Box width="100%" flexDirection="column" overflow="hidden">
    <Box
      width="100%"
      borderStyle={getBorderStyle('panel')}
      borderTop
      borderBottom={false}
      borderLeft={false}
      borderRight={false}
      borderColor={theme.text.secondary}
    />
    <Box flexDirection="row">
      <Text color={theme.text.primary} bold wrap="truncate-end">
        {title}
      </Text>
      {subtitle && (
        <Text color={theme.text.secondary} wrap="truncate-end">
          {subtitle}
        </Text>
      )}
    </Box>
  </Box>
);
