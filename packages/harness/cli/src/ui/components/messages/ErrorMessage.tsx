/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { RenderInline } from '../../utils/InlineMarkdownRenderer.js';
import { PrefixedMessage } from './PrefixedMessage.js';
import { INDENT } from '../../constants/messageLayout.js';
import { FEED_MARKER } from '../../constants/feedGrammar.js';

// 【補足】このファイルの役割: 会話履歴にエラーメッセージ（API エラー、コマンド失敗など）を表示するコンポーネント。
// ツールエラーと同じマーカー記号を先頭に付け、本文はエラー色でインライン Markdown（`code` や **太字**）として描画する。
// 呼び出し元: HistoryItemDisplay.tsx（履歴項目の type が 'error' のとき）。
// 先頭記号＋本文の配置は共通部品 PrefixedMessage.tsx に任せている。

interface ErrorMessageProps {
  text: string;
}

export const ErrorMessage: React.FC<ErrorMessageProps> = ({ text }) => {
  const prefix = FEED_MARKER.toolError;

  return (
    <PrefixedMessage
      prefix={<Text color={theme.status.error}>{prefix}</Text>}
      prefixWidth={INDENT.PREFIX_WIDTH_STANDARD}
    >
      <RenderInline
        text={text}
        defaultColor={theme.status.error}
        codespanColor={theme.status.error}
      />
    </PrefixedMessage>
  );
};
