/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box } from 'ink';
import { theme } from '../../semantic-colors.js';
import { getBorderStyle } from '../../utils/borderStyles.js';

// 【補足】このファイルの役割: 端末幅いっぱいの横線（区切り線）を描く小さな部品。
// Ink には線を描く専用部品が無いため、高さ 0 の Box に「上の枠線だけ」を付けて横線に見せている。
// 線の文字種は getBorderStyle('panel') が決める（端末が Unicode 非対応なら ASCII 罫線になる）。
// 主な利用箇所: ./BaseTabDialog.tsx, ../AskUserDialog.tsx, ../StatusRow.tsx, ../UnifiedTaskPanel.tsx。
// React.FC<Props> は「Props を受け取る関数コンポーネント」の型。引数のデフォルト値は分割代入の `=` で指定している。
interface HorizontalLineProps {
  color?: string;
  dim?: boolean;
}

export const HorizontalLine: React.FC<HorizontalLineProps> = ({
  color = theme.border.default,
  dim = false,
}) => (
  <Box
    width="100%"
    borderStyle={getBorderStyle('panel')}
    borderTop
    borderBottom={false}
    borderLeft={false}
    borderRight={false}
    borderColor={color}
    borderDimColor={dim}
  />
);
