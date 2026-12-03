/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Text } from 'ink';
import { MarkdownDisplay } from '../../utils/MarkdownDisplay.js';
import { theme } from '../../semantic-colors.js';
import { SCREEN_READER_MODEL_PREFIX } from '../../textConstants.js';
import { useUIState } from '../../contexts/UIStateContext.js';
import { PrefixedMessage } from './PrefixedMessage.js';
import { INDENT } from '../../constants/messageLayout.js';
import { FEED_MARKER } from '../../constants/feedGrammar.js';

// 【補足】このファイルの役割: モデル（アシスタント）の応答テキストを会話履歴に表示するコンポーネント。
// 先頭にアシスタント用のマーカー記号（FEED_MARKER.assistant）を付け、本文は MarkdownDisplay で Markdown として描画する。
// 呼び出し元: HistoryItemDisplay.tsx（履歴項目の type が 'gemini' のとき。Gemini CLI 由来の名残の名前）。
// 長い応答の 2 つ目以降の断片は AssistantMessageContent.tsx が担当する（マーカーなし）。
// 【補足】React.FC<Props> は「props を受け取って画面要素（JSX）を返す関数コンポーネント」の型。
// Ink は React の仕組みをターミナル描画に使うライブラリで、<Box> が div、<Text> が span に相当する。

interface AssistantMessageProps {
  text: string;
  isPending: boolean;
  availableTerminalHeight?: number;
  terminalWidth: number;
}

export const AssistantMessage: React.FC<AssistantMessageProps> = ({
  text,
  isPending,
  availableTerminalHeight,
  terminalWidth,
}) => {
  const { renderMarkdown } = useUIState();
  const prefix = FEED_MARKER.assistant;
  const prefixWidth = INDENT.PREFIX_WIDTH_STANDARD;
  // 【補足】本文に使える幅 = 端末幅 − マーカー幅 − 左余白。負にならないよう 0 で下限を切る。
  const contentWidth = Math.max(
    terminalWidth - prefixWidth - INDENT.FEED_LEFT_OFFSET,
    0,
  );

  // Don't render anything until there's actual text content
  // 実際の本文が届くまでは何も描画しない。
  if (!text) {
    return null;
  }

  const prefixNode = (
    <Text color={theme.text.primary} aria-label={SCREEN_READER_MODEL_PREFIX}>
      {prefix}
    </Text>
  );

  // 【補足】isPending はストリーミング中（応答がまだ届き続けている）を表す。
  // availableTerminalHeight は 1 行分を差し引いて渡す（高さ制限があるときだけ）。
  return (
    <PrefixedMessage prefix={prefixNode} prefixWidth={prefixWidth}>
      <MarkdownDisplay
        text={text}
        isPending={isPending}
        availableTerminalHeight={
          availableTerminalHeight === undefined
            ? undefined
            : Math.max(availableTerminalHeight - 1, 1)
        }
        terminalWidth={contentWidth}
        renderMarkdown={renderMarkdown}
      />
    </PrefixedMessage>
  );
};
