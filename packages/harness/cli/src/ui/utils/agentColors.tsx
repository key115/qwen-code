/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Text } from 'ink';
import type { AgentColor } from '@qwen-code/core';
import { theme } from '../semantic-colors.js';

/**
 * Resolves an agent color name to the theme-adapted background color string.
 * Returns undefined if the color is not set.
 */
// エージェントの色名から、テーマに合わせた背景色の文字列を取得する。
// 色が未設定なら undefined を返す。
export function resolveAgentColor(
  color: AgentColor | undefined,
): string | undefined {
  if (!color) return undefined;
  return theme.agent[color];
}

/**
 * Renders an agent name as a colored badge when a background color is
 * provided, or as bold text with an optional foreground color otherwise.
 */
// 背景色を指定した場合はエージェント名を色付きバッジとして描画する。
// それ以外は太字で表示し、前景色は任意で指定できる。
export const AgentNameBadge: React.FC<{
  name: string;
  bgColor?: string;
  textColor?: string;
  wrap?: 'truncate' | 'wrap' | 'end';
}> = ({ name, bgColor, textColor, wrap }) =>
  bgColor ? (
    <Text
      bold
      backgroundColor={bgColor}
      color={theme.agent.badgeText}
      wrap={wrap}
    >
      {` ${name} `}
    </Text>
  ) : (
    <Text bold color={textColor ?? theme.text.primary} wrap={wrap}>
      {name}
    </Text>
  );
