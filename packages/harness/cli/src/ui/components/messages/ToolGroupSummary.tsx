/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 折りたたまれたツールグループ（複数のツール呼び出しのまとまり）を
// 「▸ 3 tool calls (Read, Write, Bash) — completed」のような 1 行に要約して表示する。
// 呼び出し元: ToolGroupMessage.tsx（グループが GroupCollapsed 状態のとき）。
// 高さが常に 1 行なので、TOOL_GROUP_SUMMARY_HEIGHT として高さ計算にも使われる。
import type React from 'react';
import { useMemo } from 'react';
import { Box, Text } from 'ink';
import type { IndividualToolCallDisplay } from '../../types.js';
import { mapCoreStatusToDisplayStatus, ToolCallStatus } from '../../types.js';
import { theme } from '../../semantic-colors.js';
import { INDENT } from '../../constants/messageLayout.js';

/**
 * Height of the ToolGroupSummary component (single line).
 * Used by staticHeight calculations in ToolGroupMessage.
 */
// ToolGroupSummary の高さは 1 行。
// ToolGroupMessage で固定高を計算するために使う。
export const TOOL_GROUP_SUMMARY_HEIGHT = 1;

interface ToolGroupSummaryProps {
  toolCalls: IndividualToolCallDisplay[];
  terminalWidth: number;
}

/**
 * Collapsed summary view for a ToolGroup (FoldLevel.GroupCollapsed).
 *
 * Renders a single line like:
 *   ▸ 3 tool calls (Read, Write, Bash) — completed
 *   ▸ 2 tool calls (Read, Bash) — 1 running
 */
// FoldLevel.GroupCollapsed の ToolGroup を 1 行の概要にする。
// 呼び出し件数とツール名に続けて、完了状態や実行中の件数を原文の例のように表示する。
export const ToolGroupSummary: React.FC<ToolGroupSummaryProps> = ({
  toolCalls,
  terminalWidth,
}) => {
  const summary = useMemo(() => {
    // Deduplicate tool names, preserving order
    // 元の順序を保ってツール名の重複を除く。
    const uniqueNames: string[] = [];
    const seen = new Set<string>();
    for (const tool of toolCalls) {
      if (!seen.has(tool.name)) {
        seen.add(tool.name);
        uniqueNames.push(tool.name);
      }
    }

    // Count by status category
    // 状態の種類ごとに数える。
    // 【補足】mapCoreStatusToDisplayStatus でコア側の詳細な状態を表示用の状態に変換して数える。
    // 表示の優先順位は「実行中 > エラー > 保留（承認待ち含む）> 完了」。
    // 例: 実行中が 1 件でもあれば、エラーがあっても「1 running」を表示する。
    let executing = 0;
    let errors = 0;
    let pending = 0;
    for (const tool of toolCalls) {
      const displayStatus = mapCoreStatusToDisplayStatus(tool.status);
      if (displayStatus === ToolCallStatus.Executing) {
        executing++;
      } else if (displayStatus === ToolCallStatus.Error) {
        errors++;
      } else if (
        displayStatus === ToolCallStatus.Pending ||
        displayStatus === ToolCallStatus.Confirming
      ) {
        pending++;
      }
    }

    // Build status suffix
    // 末尾に付ける状態表示を組み立てる。
    let statusText: string;
    let statusColor: string;
    if (executing > 0) {
      statusText = `${executing} running`;
      statusColor = theme.ui.active;
    } else if (errors > 0) {
      statusText = `${errors} error${errors > 1 ? 's' : ''}`;
      statusColor = theme.status.error;
    } else if (pending > 0) {
      statusText = `${pending} pending`;
      statusColor = theme.text.secondary;
    } else {
      statusText = 'completed';
      statusColor = theme.status.success;
    }

    // Truncate tool names to fit terminal width
    // 端末の幅に収まるようツール名を切り詰める。
    const toolCount = toolCalls.length;
    const prefix = `\u25B8 ${toolCount} tool call${toolCount !== 1 ? 's' : ''} (`;
    const suffix = `) \u2014 ${statusText}`;
    const maxNamesWidth =
      terminalWidth -
      INDENT.TOOL_HEADER -
      prefix.length -
      suffix.length -
      INDENT.TOOL_GROUP_PADDING_RIGHT;

    // 【補足】名前部分が残り幅を超えたら末尾を「…」（\u2026）に置き換える。幅が 3 以下なら切り詰めない。
    let namesStr = uniqueNames.join(', ');
    if (namesStr.length > maxNamesWidth && maxNamesWidth > 3) {
      namesStr = namesStr.slice(0, maxNamesWidth - 1) + '\u2026';
    }

    return { prefix, namesStr, suffix, statusText, statusColor };
  }, [toolCalls, terminalWidth]);

  return (
    <Box paddingLeft={INDENT.TOOL_HEADER} flexDirection="row">
      <Text color={theme.border.default}>{summary.prefix}</Text>
      <Text color={theme.text.primary}>{summary.namesStr}</Text>
      <Text color={theme.border.default}>{') \u2014 '}</Text>
      <Text color={summary.statusColor}>{summary.statusText}</Text>
    </Box>
  );
};
