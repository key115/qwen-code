/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 警告記号（FEED_MARKER.warning）を先頭に付け、警告色で 1 件の警告文を表示する部品。
// text は簡易 Markdown（**太字** や `コード` など）として RenderInline で描画される。
// 呼び出し元: HistoryItemDisplay.tsx（warning 種別の履歴）、ToolConfirmationMessage.tsx（偽装 URL 警告）、
// AskUserDialog.tsx（未回答の質問がある警告）、McpAuthHeaderNotice.tsx など。
import type React from 'react';
import { Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { RenderInline } from '../../utils/InlineMarkdownRenderer.js';
import { PrefixedMessage } from './PrefixedMessage.js';
import { INDENT } from '../../constants/messageLayout.js';
import { FEED_MARKER } from '../../constants/feedGrammar.js';

interface WarningMessageProps {
  text: string;
}

export const WarningMessage: React.FC<WarningMessageProps> = ({ text }) => {
  const prefix = FEED_MARKER.warning;

  return (
    <PrefixedMessage
      prefix={<Text color={theme.status.warning}>{prefix}</Text>}
      prefixWidth={INDENT.PREFIX_WIDTH_STANDARD}
    >
      <RenderInline
        text={text}
        defaultColor={theme.status.warning}
        codespanColor={theme.status.warning}
      />
    </PrefixedMessage>
  );
};
