/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useMemo } from 'react';
import { Box, Text } from 'ink';
import {
  getAssistantTextBlocks,
  getDisplayableUserText,
  isHiddenUserMessageInDefaultHistory,
  type Message,
} from '@qwen-code/core';
import type {
  HistoryItemSubagent,
  IndividualToolCallDisplay,
} from '../../types.js';
import { theme } from '../../semantic-colors.js';
import {
  collectSubagentToolResults,
  projectSubagentToolCalls,
} from '../../../utils/subagentTraceProjection.js';
import { ToolGroupMessage } from './ToolGroupMessage.js';
import { useConfig } from '../../contexts/ConfigContext.js';

// 【補足】このファイルの役割: サブエージェント（subagent: メインのエージェントが作業を委任する子エージェント）の
// 会話記録（trace）を、履歴項目 type:'subagent' として時系列で表示する。
// 呼び出し元: HistoryItemDisplay.tsx。
// 子エージェント内のユーザー発言（👤）、アシスタントの本文（🤖）、ツール呼び出しのまとまり（ToolGroupMessage で通常と同じ見た目）を並べる。

interface SubagentHistoryMessageProps {
  item: HistoryItemSubagent;
  terminalWidth: number;
}

// 【補足】表示 1 行分のデータ。type:'text' はテキスト行、type:'tools' はツール呼び出しのまとまり（判別可能なユニオン型）。
// key は React がリスト要素を識別するための一意キー（メッセージの uuid から作る）。
type TraceRow =
  | { key: string; type: 'text'; text: string; color: 'primary' | 'accent' }
  | { key: string; type: 'tools'; tools: IndividualToolCallDisplay[] };

function renderMessageTrace(
  messages: readonly Message[],
  targetDir?: string,
): TraceRow[] {
  const rows: TraceRow[] = [];
  // 【補足】ツールの結果は「後続の user メッセージ（tool_result）」として別に届くため、先に全メッセージから
  // 呼び出し ID → 結果 の対応を集めておき、assistant メッセージのツール呼び出しと結びつけられるようにする。
  const toolResults = collectSubagentToolResults(messages);

  for (const message of messages) {
    if (
      message.type === 'user' &&
      !isHiddenUserMessageInDefaultHistory(message)
    ) {
      const text = getDisplayableUserText(message);
      if (!text) {
        continue;
      }
      rows.push({
        key: `${message.uuid}:user`,
        type: 'text',
        text: `👤 ${text}`,
        color: 'primary',
      });
      continue;
    }

    if (message.type === 'assistant') {
      for (const text of getAssistantTextBlocks(message)) {
        rows.push({
          key: `${message.uuid}:assistant:${rows.length}`,
          type: 'text',
          text: `🤖 ${text}`,
          color: 'accent',
        });
      }

      const toolCalls = projectSubagentToolCalls(message, toolResults, {
        targetDir,
      });
      if (toolCalls.length > 0) {
        rows.push({
          key: `${message.uuid}:tools`,
          type: 'tools',
          tools: toolCalls,
        });
      }
    }
  }

  return rows;
}

export const SubagentHistoryMessage: React.FC<SubagentHistoryMessageProps> = ({
  item,
  terminalWidth,
}) => {
  const config = useConfig();
  // 【補足】targetDir（作業ディレクトリ）はツール引数のファイルパスを相対表示にするために渡す【推測】。
  const traceRows = useMemo(
    () => renderMessageTrace(item.messages, config.getTargetDir()),
    [item.messages, config],
  );
  const traceCount = item.messages.length;

  return (
    <Box flexDirection="column" width={terminalWidth} marginBottom={1}>
      <Box marginBottom={1}>
        <Text bold color={theme.text.accent}>
          🤖 {item.agentName} Trace ({traceCount} messages)
        </Text>
      </Box>

      {traceRows.map((row) =>
        row.type === 'text' ? (
          <Box key={row.key} marginLeft={2} marginBottom={0}>
            <Text color={theme.text[row.color]}>{row.text}</Text>
          </Box>
        ) : (
          <Box key={row.key} marginLeft={2} marginBottom={0}>
            <ToolGroupMessage
              item={{ type: 'tool_group', tools: row.tools }}
              toolCalls={row.tools}
              terminalWidth={Math.max(20, terminalWidth - 2)}
              borderTop={false}
              borderBottom={false}
              isExpandable={false}
            />
          </Box>
        ),
      )}
    </Box>
  );
};
