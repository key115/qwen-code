/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Text, Box } from 'ink';
import { INDENT } from '../../constants/messageLayout.js';

export interface PrefixedMessageBackground {
  /** The solid background color. */
  // 単色の背景色。
  baseColor: string;
}

export interface PrefixedMessageProps {
  /** Prefix icon or custom ReactNode (e.g., AnimatedPrefix) */
  // 先頭に置くアイコンまたは AnimatedPrefix などの任意の React 要素。
  prefix: React.ReactNode;
  /** Prefix fixed width (character count) */
  // メッセージの接頭辞に確保する固定の文字数。
  prefixWidth: number;
  /** Content area */
  // 本文の表示領域。
  children: React.ReactNode;
  /** Optional message background surface configuration. */
  // メッセージの背景に使う任意の表示設定。
  background?: PrefixedMessageBackground;
  /** Optional: Whether to use background color (from user config) */
  // ユーザー設定に従って背景色を使うかどうか。
  // 省略可能。
  useBackgroundColor?: boolean;
  /** Optional: Full width of the component */
  // コンポーネントの全幅。
  // 省略可能。
  width?: number;
  /** Optional: left inset for top-level feed alignment */
  // 履歴全体の位置をそろえるために左に取る余白。
  // 省略可能。
  leftInset?: number;
}

/**
 * PrefixedMessage — unified base component for messages with a leading icon/prefix.
 *
 * Covers: UserMessage, HintMessage, AssistantMessage, InfoMessage, WarningMessage,
 * ErrorMessage, CompressionMessage, etc.
 *
 * Rule M3: Messages with prefixes must use PrefixedMessage.
 * Rule M7: Message backgrounds are only applied via PrefixedMessage.background.
 */
// PrefixedMessage は先頭にアイコンや記号を置くメッセージの共通コンポーネント。
// ユーザー、ヒント、アシスタント、情報、警告、エラー、圧縮などの表示で使う。
// 規則 M3 では接頭辞付きメッセージにこのコンポーネントを使い、規則 M7 では背景を PrefixedMessage.background 経由でのみ設定する。
export const PrefixedMessage: React.FC<PrefixedMessageProps> = ({
  prefix,
  prefixWidth,
  children,
  background,
  useBackgroundColor,
  width,
  leftInset = INDENT.FEED_LEFT_OFFSET,
}) => {
  const hasBackgroundPadding =
    Boolean(background) && useBackgroundColor !== false;

  const inner = (
    <Box
      flexDirection="row"
      paddingY={0}
      paddingLeft={hasBackgroundPadding ? INDENT.FEED_LEFT_OFFSET : leftInset}
      paddingRight={hasBackgroundPadding ? INDENT.FEED_LEFT_OFFSET : 0}
      alignSelf="flex-start"
      {...(width !== undefined ? { width } : {})}
    >
      <Box width={prefixWidth} flexShrink={0}>
        {typeof prefix === 'string' ? <Text>{prefix}</Text> : prefix}
      </Box>
      <Box flexGrow={1} flexDirection="column">
        {children}
      </Box>
    </Box>
  );

  if (background) {
    return (
      <Box
        width="100%"
        flexDirection="column"
        alignItems="stretch"
        backgroundColor={
          useBackgroundColor === false ? undefined : background.baseColor
        }
      >
        {inner}
      </Box>
    );
  }

  return inner;
};
