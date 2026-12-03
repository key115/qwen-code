/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { MarkdownDisplay } from '../../utils/MarkdownDisplay.js';
import type {
  SubagentProgress,
  SubagentActivityItem,
} from '@qwen-code/core';
import {
  CoreToolCallStatus,
  formatMaxTurnsReachedNotice,
  safeJsonToMarkdown,
} from '@qwen-code/core';
import {
  STATUS_INDICATOR_WIDTH,
  ToolInfo,
  ToolStatusPulseFrames,
} from './ToolShared.js';
import { ToolContainer } from './ToolContainer.js';
import { resolveAgentColor, AgentNameBadge } from '../../utils/agentColors.js';
import {
  projectToolCallDisplay,
  type ToolResultDisplaySource,
} from '../../utils/toolDisplayProjection.js';
import type { IndividualToolCallDisplay } from '../../types.js';
import { FEED_MARKER } from '../../constants/feedGrammar.js';

// 【補足】このファイルの役割: サブエージェント 1 件の進捗（SubagentProgress）を詳しく表示するコンポーネントと、関連する補助関数。
// 表示内容（上から）:
// 1. 状態アイコン、エージェント名バッジ、状態の文言（Running... / Completed successfully. / Failed. など）
// 2. 親エージェントから渡されたプロンプト（Prompt: …）
// 3. 活動履歴: thought（思考・発言）、compact（会話圧縮の通知）、tool_call（ツール呼び出し）を時系列で
// 4. 完了時の結果（result を Markdown として表示）。早期終了なら警告を添える
// 呼び出し元: SubagentGroupDisplay.tsx の ExpandedSubagentProgress（展開表示）と ToolResultDisplay.tsx。
// SubagentRunningStatusIndicator / formatToolArgs / getSubagentTerminationNotice は SubagentGroupDisplay.tsx の折りたたみ表示でも使う。

// 【補足】historyOverrides: 進捗データの直近活動の代わりに表示する活動履歴（ディスクから読んだ完全な記録など）。
// renderToolResult: ツール呼び出しの結果部分の描画方法を呼び出し側から差し込むためのコールバック（未指定なら結果は表示しない）。
export interface SubagentProgressDisplayProps {
  progress: SubagentProgress;
  terminalWidth: number;
  historyOverrides?: SubagentActivityItem[];
  renderToolResult?: (tool: IndividualToolCallDisplay) => React.ReactNode;
}

export const SubagentRunningStatusIndicator: React.FC = () => (
  <Text color={theme.text.primary}>
    {FEED_MARKER.subagentRunning}
  </Text>
);

function renderSubagentStateIndicator(state: SubagentProgress['state']) {
  switch (state) {
    case 'completed':
      return (
        <Text color={theme.status.success}>{FEED_MARKER.subagentCompleted}</Text>
      );
    case 'cancelled':
      return (
        <Text color={theme.text.secondary}>{FEED_MARKER.subagentCanceled}</Text>
      );
    case 'error':
      return <Text color={theme.status.error}>{FEED_MARKER.subagentError}</Text>;
    case 'running':
    case undefined:
      return <SubagentRunningStatusIndicator />;
    default:
      return <SubagentRunningStatusIndicator />;
  }
}

// 【補足】サブエージェントが最大ターン数（MAX_TURNS）に達して打ち切られた場合だけ、その旨の注意文を返す。
// ターン数の上限はサブエージェントの暴走（無限ループ的なツール呼び出し）を防ぐための制限。
export function getSubagentTerminationNotice(
  progress: SubagentProgress,
): string | undefined {
  if (progress.terminateReason !== 'MAX_TURNS') {
    return undefined;
  }
  const maxTurns = progress.terminationDetails?.maxTurns;
  return maxTurns !== undefined
    ? formatMaxTurnsReachedNotice(maxTurns)
    : 'Reached the maximum turn limit. The task may be incomplete.';
}

// 【補足】見出し行に出す状態の文言を決める。completed でも terminateReason が 'GOAL'（目的達成）以外なら早期終了と表示する。
function getSubagentStateText(progress: SubagentProgress): string {
  if (progress.state === 'cancelled') {
    return 'User cancelled.';
  }

  if (progress.state === 'error') {
    return 'Failed.';
  }

  if (progress.state === 'completed') {
    const terminationNotice = getSubagentTerminationNotice(progress);
    if (terminationNotice) {
      return terminationNotice;
    }
    if (progress.terminateReason && progress.terminateReason !== 'GOAL') {
      return `Finished early (${progress.terminateReason}).`;
    }
    return 'Completed successfully.';
  }

  return 'Running...';
}

// 【補足】活動履歴 1 項目の先頭アイコン。ツール呼び出しは状態別（実行中はパルスアニメーション）、それ以外は接続記号。
function renderActivityStatusIndicator(item: SubagentActivityItem) {
  if (item.type === 'tool_call') {
    switch (item.status) {
      case 'running':
        return (
          <Text color={theme.text.primary}>
            <ToolStatusPulseFrames shouldAnimate />
          </Text>
        );
      case 'completed':
        return (
          <Text color={theme.status.success}>{FEED_MARKER.toolSuccess}</Text>
        );
      case 'cancelled':
        return (
          <Text color={theme.text.secondary} bold>
            {FEED_MARKER.toolCanceled}
          </Text>
        );
      case 'error':
        return (
          <Text color={theme.status.error} bold>
            {FEED_MARKER.toolError}
          </Text>
        );
      default:
        return (
          <Text color={theme.text.secondary}>{FEED_MARKER.toolPending}</Text>
        );
    }
  }

  if (item.type === 'compact') {
    return <Text color={theme.border.default}>{FEED_MARKER.toolResultConnector}</Text>;
  }

  return <Text color={theme.border.default}>{FEED_MARKER.toolResultConnector}</Text>;
}

// 【補足】ツール引数（JSON 文字列）から、1 行表示に向いた代表的な値を 1 つ選ぶ。
// 優先順: description → command → file_path → dir_path → query → url → target。どれも無い・JSON でなければ元の文字列。
// 例: '{"command":"npm test"}' → 'npm test'。
// `'x' in obj` で存在を確かめてから typeof で型を確かめると、TypeScript が obj.x を string と推論してくれる（型の絞り込み）。
export const formatToolArgs = (args?: string): string => {
  if (!args) return '';
  try {
    const parsed: unknown = JSON.parse(args);
    if (typeof parsed !== 'object' || parsed === null) {
      return args;
    }

    if (
      'description' in parsed &&
      typeof parsed.description === 'string' &&
      parsed.description
    ) {
      return parsed.description;
    }
    if ('command' in parsed && typeof parsed.command === 'string')
      return parsed.command;
    if ('file_path' in parsed && typeof parsed.file_path === 'string')
      return parsed.file_path;
    if ('dir_path' in parsed && typeof parsed.dir_path === 'string')
      return parsed.dir_path;
    if ('query' in parsed && typeof parsed.query === 'string')
      return parsed.query;
    if ('url' in parsed && typeof parsed.url === 'string') return parsed.url;
    if ('target' in parsed && typeof parsed.target === 'string')
      return parsed.target;

    return args;
  } catch {
    return args;
  }
};

export const SubagentProgressDisplay: React.FC<
  SubagentProgressDisplayProps
> = ({ progress, terminalWidth, historyOverrides, renderToolResult }) => {
  const agentBgColor = resolveAgentColor(progress.color);
  // 【補足】キャンセル済みの場合、見出しで「User cancelled.」を出すので、活動履歴中の同じ意味の「Request cancelled.」は重複として除く。
  const history = (historyOverrides ?? progress.recentActivity).filter(
    (item) =>
      !(
        progress.state === 'cancelled' &&
        item.type === 'thought' &&
        item.content === 'Request cancelled.'
      ),
  );
  const resultText =
    progress.result !== undefined && progress.state !== 'cancelled'
      ? safeJsonToMarkdown(progress.result)
      : undefined;
  const terminationNotice = getSubagentTerminationNotice(progress);

  // 【補足】活動履歴のうち tool_call は、projectActivityToolCall() で通常のツール表示用データに変換できれば
  // ToolContainer（通常のツール行と同じ見た目）で描画し、変換できなければ「名前 + 引数の要約（60 文字まで）」の簡易表示にする。
  // キャンセルされたツール呼び出しは取り消し線（strikethrough）で表示する。
  return (
    <Box flexDirection="column" paddingY={0}>
      <Box flexDirection="row" marginBottom={history.length > 0 ? 0 : 1}>
        <Box minWidth={STATUS_INDICATOR_WIDTH}>
          {renderSubagentStateIndicator(progress.state)}
        </Box>
        <Box flexShrink={0} marginLeft={1}>
          <AgentNameBadge name={progress.agentName} bgColor={agentBgColor} />
        </Box>
        <Box flexShrink={0}>
          <Text color={theme.border.default}> · </Text>
        </Box>
        <Box flexShrink={1} minWidth={0}>
          <Text
            color={
              progress.state === 'error'
                ? theme.status.error
                : theme.text.response
            }
            wrap="truncate"
          >
            {getSubagentStateText(progress)}
          </Text>
        </Box>
      </Box>
      <Box flexDirection="column" marginLeft={0} gap={0}>
        {progress.prompt && (
          <Box marginLeft={STATUS_INDICATOR_WIDTH + 1}>
            <Text color={theme.text.secondary} wrap="wrap">
              Prompt: {progress.prompt}
            </Text>
          </Box>
        )}
        {history.map((item: SubagentActivityItem) => {
            if (item.type === 'thought') {
              const isCancellation = item.content === 'Request cancelled.';
              const color = isCancellation
                ? theme.status.warning
                : theme.text.response;

              return (
                <Box key={item.id} flexDirection="row">
                  <Box minWidth={STATUS_INDICATOR_WIDTH}>
                    {renderActivityStatusIndicator(item)}
                  </Box>
                  <Box flexGrow={1}>
                    <Text color={color} italic={!isCancellation}>
                      {item.content}
                    </Text>
                  </Box>
                </Box>
              );
            } else if (item.type === 'compact') {
              return (
                <Box key={item.id} flexDirection="row">
                  <Box minWidth={STATUS_INDICATOR_WIDTH}>
                    {renderActivityStatusIndicator(item)}
                  </Box>
                  <Box flexGrow={1}>
                    <Text color={theme.ui.comment}>
                      {item.content}
                    </Text>
                  </Box>
                </Box>
              );
            } else if (item.type === 'tool_call') {
              const projectedTool = projectActivityToolCall(item);

              if (projectedTool) {
                const showResult =
                  projectedTool.resultDisplay !== undefined &&
                  projectedTool.resultDisplay !== '';

                return (
                  <ToolContainer
                    key={item.id}
                    header={
                      <>
                        <Box minWidth={STATUS_INDICATOR_WIDTH}>
                          {renderActivityStatusIndicator(item)}
                        </Box>
                        <ToolInfo
                          name={projectedTool.name}
                          status={projectedTool.status}
                          description={projectedTool.description}
                          emphasis="medium"
                          progressMessage={projectedTool.progressMessage}
                          originalRequestName={projectedTool.originalRequestName}
                        />
                      </>
                    }
                    terminalWidth={terminalWidth}
                  >
                    {showResult && renderToolResult
                      ? renderToolResult(projectedTool)
                      : null}
                  </ToolContainer>
                );
              }

              const formattedArgs =
                item.description || formatToolArgs(item.args);
              const displayArgs =
                formattedArgs.length > 60
                  ? formattedArgs.slice(0, 60) + '...'
                  : formattedArgs;

              return (
                <Box key={item.id} flexDirection="column">
                  <Box flexDirection="row">
                    <Box minWidth={STATUS_INDICATOR_WIDTH}>
                      {renderActivityStatusIndicator(item)}
                    </Box>
                    <Box flexDirection="row" flexGrow={1} flexWrap="wrap">
                      <Text
                        bold
                        color={theme.text.primary}
                        strikethrough={item.status === 'cancelled'}
                      >
                        {item.displayName || item.content}
                      </Text>
                      {displayArgs && (
                        <Box marginLeft={1}>
                          <Text
                            color={theme.text.response}
                            wrap="truncate"
                            strikethrough={item.status === 'cancelled'}
                          >
                            {displayArgs}
                          </Text>
                        </Box>
                      )}
                    </Box>
                  </Box>
                </Box>
              );
            }
            return null;
          })}
      </Box>

      {resultText !== undefined && (
        <Box flexDirection="column" marginTop={1}>
          {progress.terminateReason && progress.terminateReason !== 'GOAL' && (
            <Box marginBottom={1}>
              <Text color={theme.status.warning} bold>
                {terminationNotice ??
                  `Agent Finished Early (${progress.terminateReason})`}
              </Text>
            </Box>
          )}
          <MarkdownDisplay
            text={resultText}
            isPending={progress.state !== 'completed'}
            terminalWidth={terminalWidth}
          />
        </Box>
      )}
    </Box>
  );
};

// 【補足】サブエージェントの活動（tool_call）を、メインのツール表示と同じ IndividualToolCallDisplay に変換する。
// 引数は構造化済みの toolInput を優先し、無ければ args（JSON 文字列）を解析して使う。表示名・説明は活動側の値があれば上書きする。
function projectActivityToolCall(
  item: SubagentActivityItem,
): IndividualToolCallDisplay | undefined {
  if (item.type !== 'tool_call') {
    return undefined;
  }

  const projected = projectToolCallDisplay({
    toolUse: {
      id: item.id,
      name: item.content,
      input: item.toolInput ?? parseActivityToolInput(item.args),
    },
    toolResult: item.toolResult as ToolResultDisplaySource | undefined,
    runtime: {
      status: mapActivityToolStatus(item.status),
    },
  });

  return {
    ...projected,
    name: item.displayName ?? projected.name,
    description: item.description ?? projected.description,
  };
}

// 【補足】活動の状態（running/completed/error/cancelled）を core のツール呼び出し状態に対応付ける。不明な値は Scheduled（待機中）扱い。
function mapActivityToolStatus(
  status: SubagentActivityItem['status'],
): CoreToolCallStatus {
  switch (status) {
    case 'running':
      return CoreToolCallStatus.Executing;
    case 'completed':
      return CoreToolCallStatus.Success;
    case 'error':
      return CoreToolCallStatus.Error;
    case 'cancelled':
      return CoreToolCallStatus.Cancelled;
    default:
      return CoreToolCallStatus.Scheduled;
  }
}

// 【補足】引数の JSON 文字列をオブジェクトにする。空・不正 JSON・オブジェクト以外の場合は空オブジェクトにして表示処理を落とさない。
function parseActivityToolInput(args?: string): Record<string, unknown> {
  if (!args) {
    return {};
  }

  try {
    const parsed: unknown = JSON.parse(args);
    return parsed !== null && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}
