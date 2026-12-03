/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import {
  type AgentUnifiedTask,
} from '@qwen-code/core';
import { useAgentTranscript } from '../hooks/useAgentTranscript.js';
import { TranscriptHistoryView } from './TranscriptHistoryView.js';
import { theme } from '../semantic-colors.js';

// 【補足】このファイルの役割: サブエージェントの会話記録（トランスクリプト）を表示するビュー。
// MainContent.tsx から、ユーザーがサブエージェントのセッションを開いた時に使われる。
// メッセージの取得は hooks/useAgentTranscript.ts（実行中はライブのメッセージ、終了後は
// ディスク上の記録を読む）に任せ、ここでは状態に応じて表示を切り替えるだけ:
// 1. 読み込み中かつメッセージ 0 件 → 「Loading transcript...」
// 2. エラーかつメッセージ 0 件 → エラー文（既に表示できるメッセージがあればそちらを優先）
// 3. メッセージ 0 件 → 「No transcript messages yet.」
// 4. それ以外 → TranscriptHistoryView で会話履歴として描画。conversationKey に
//    タスク ID を使い、メインの会話と描画キャッシュ等が混ざらないようにする【推測】。
export interface AgentTranscriptViewProps {
  task: AgentUnifiedTask;
  terminalWidth: number;
  availableTerminalHeight?: number;
}

export const AgentTranscriptView: React.FC<AgentTranscriptViewProps> = ({
  task,
  terminalWidth,
  availableTerminalHeight,
}) => {
  const { messages, loading, error } = useAgentTranscript(task);

  if (loading && messages.length === 0) {
    return (
      <Box paddingX={1}>
        <Text color={theme.text.secondary}>Loading transcript...</Text>
      </Box>
    );
  }

  if (error && messages.length === 0) {
    return (
      <Box paddingX={1}>
        <Text color={theme.status.error}>{error}</Text>
      </Box>
    );
  }

  if (messages.length === 0) {
    return (
      <Box paddingX={1}>
        <Text color={theme.text.secondary}>No transcript messages yet.</Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <TranscriptHistoryView
        conversationKey={`agent:${task.id}`}
        messages={messages}
        terminalWidth={terminalWidth}
        availableTerminalHeight={availableTerminalHeight}
        taskStatus={task.status}
        inProgressToolUseIds={task.inProgressToolUseIds}
      />
    </Box>
  );
};
