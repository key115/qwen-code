/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サブエージェント（親エージェントから委任されて動く子エージェント）や
// チームメイトの名前を、各エージェントに割り当てた色で表示するための小さな部品。
// AgentColor（'red' | 'blue' … の色名、core パッケージで定義）を、現在のテーマの実際の色に変換する。
// 主な利用元: messages/SubagentGroupDisplay.tsx、messages/TeammateMessage.tsx、messages/SubagentProgressDisplay.tsx。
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
// 【補足】React.FC<{...}> は「この形の props を受け取る関数コンポーネント」という型。
// bgColor があれば名前の前後に空白を入れて背景色付きのバッジにし、文字色はバッジ用（theme.agent.badgeText）にする。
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
