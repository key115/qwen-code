/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useMemo, Fragment } from 'react';
import { useThemeRevision } from '../../hooks/useThemeRevision.js';
import { Box, Text } from 'ink';
import type {
  HistoryItem,
  HistoryItemWithoutId,
  IndividualToolCallDisplay,
} from '../../types.js';
import { ToolCallStatus, mapCoreStatusToDisplayStatus } from '../../types.js';
import { ToolMessage } from './ToolMessage.js';
import { CodeModeToolMessage } from './CodeModeToolMessage.js';
import { WorkflowToolMessage } from './WorkflowToolMessage.js';
import { ShellToolMessage } from './ShellToolMessage.js';
import { TopicMessage, isTopicTool } from './TopicMessage.js';
import { SubagentGroupDisplay } from './SubagentGroupDisplay.js';
import { DenseToolMessage } from './DenseToolMessage.js';
import { theme } from '../../semantic-colors.js';
import { useConfig } from '../../contexts/ConfigContext.js';
import { isShellTool } from './ToolShared.js';
import {
  shouldHideToolCall,
  CODE_MODE_TOOL_NAME,
  CODE_MODE_WAIT_TOOL_NAME,
  Kind,
  EDIT_DISPLAY_NAME,
  GLOB_DISPLAY_NAME,
  WEB_SEARCH_DISPLAY_NAME,
  READ_FILE_DISPLAY_NAME,
  GREP_DISPLAY_NAME,
  WEB_FETCH_DISPLAY_NAME,
  WRITE_FILE_DISPLAY_NAME,
  IMAGE_GEN_DISPLAY_NAME,
  VIDEO_GEN_DISPLAY_NAME,
  VIDEO_GEN_RETRIEVE_DISPLAY_NAME,
  NOTEBOOK_EDIT_DISPLAY_NAME,
  isFileDiff,
  isGlobResult,
  isGrepResult,
} from '@qwen-code/core';
import { useUIState } from '../../contexts/UIStateContext.js';
import { usePendingHistory } from '../../contexts/PendingHistoryContext.js';
import { getToolGroupBorderAppearance } from '../../utils/borderStyles.js';
import { useSettings } from '../../contexts/SettingsContext.js';
import {
  TOOL_RESULT_STATIC_HEIGHT,
  TOOL_RESULT_STANDARD_RESERVED_LINE_COUNT,
  TOOL_OUTPUT_COMPACT_MAX_LINES,
} from '../../utils/toolLayoutUtils.js';
import { INDENT, FoldLevel } from '../../constants/messageLayout.js';
import { useFoldState } from '../../contexts/FoldStateContext.js';
import {
  ToolGroupSummary,
  TOOL_GROUP_SUMMARY_HEIGHT,
} from './ToolGroupSummary.js';

const COMPACT_OUTPUT_ALLOWLIST = new Set([
  EDIT_DISPLAY_NAME,
  GLOB_DISPLAY_NAME,
  WEB_SEARCH_DISPLAY_NAME,
  READ_FILE_DISPLAY_NAME,
  GREP_DISPLAY_NAME,
  WEB_FETCH_DISPLAY_NAME,
  WRITE_FILE_DISPLAY_NAME,
  IMAGE_GEN_DISPLAY_NAME,
  VIDEO_GEN_DISPLAY_NAME,
  VIDEO_GEN_RETRIEVE_DISPLAY_NAME,
  NOTEBOOK_EDIT_DISPLAY_NAME,
]);

// ---------------------------------------------------------------------------
// ToolSlot variant system (Phase 4)
// ---------------------------------------------------------------------------
// ツール表示枠 ToolSlot の種類（第 4 段階）。

/**
 * The five visual variants a tool call can render as.
 */
// ツール呼び出しに使える五つの表示形式。
export enum ToolVariant {
  Agent = 'agent',
  Topic = 'topic',
  Dense = 'dense',
  Shell = 'shell',
  Standard = 'standard',
}

/**
 * Classify a grouped entry into its ToolVariant.
 * Agent groups are arrays; the rest are classified by tool properties.
 */
// グループ内の項目を ToolVariant に分類する。
// エージェント群は配列で識別し、それ以外はツールのプロパティで判定する。
export function classifyToolVariant(
  group: IndividualToolCallDisplay | IndividualToolCallDisplay[],
  isCompactModeEnabled: boolean,
): ToolVariant {
  if (Array.isArray(group)) return ToolVariant.Agent;
  if (isTopicTool(group.name)) return ToolVariant.Topic;
  if (isCompactTool(group, isCompactModeEnabled)) return ToolVariant.Dense;
  if (isShellTool(group.name)) return ToolVariant.Shell;
  return ToolVariant.Standard;
}

/**
 * Compute the static height contribution of a single tool slot.
 */
// 一つのツール表示枠が占める固定の高さを計算する。
export function getVariantStaticHeight(
  variant: ToolVariant,
  opts: {
    isFirstProp: boolean;
    hasTopMargin?: boolean;
    agentCount?: number;
    hasOutputFile?: boolean;
  },
): number {
  switch (variant) {
    case ToolVariant.Agent:
      // Top Boundary (0|1) + Header(1) + Agent list(N) + Bottom Boundary(1)
      // 上の境界（0 または 1 行）、見出し（1 行）、エージェント一覧（N 行）、下の境界（1 行）の合計。
      return (opts.isFirstProp ? 1 : 0) + 1 + (opts.agentCount ?? 0) + 1;
    case ToolVariant.Topic:
      // Top Margin (0|1) + Content(1) + Bottom Margin(1)
      // 上余白（0 または 1 行）、内容（1 行）、下余白（1 行）の合計。
      return (opts.hasTopMargin ? 1 : 0) + 1 + 1;
    case ToolVariant.Dense:
      // Single dense line
      // 内容を 1 行に詰めて表示する。
      return 1;
    case ToolVariant.Shell:
      // Header(1) + Output lines(4) + optional output file(1)
      // 見出し（1 行）、出力（4 行）、必要なら出力ファイル（1 行）の合計。
      return 1 + 4 + (opts.hasOutputFile ? 1 : 0);
    case ToolVariant.Standard:
      // Reserved lines + header + optional output file
      // 確保した行数に、見出しと任意の出力ファイルの行を加える。
      return (
        TOOL_RESULT_STANDARD_RESERVED_LINE_COUNT -
        1 +
        TOOL_RESULT_STATIC_HEIGHT +
        (opts.hasOutputFile ? 1 : 0)
      );
    default:
      return 0;
  }
}

// Helper to identify if a tool should use the compact view
// ツールに簡易表示を使うか判定する。
export const isCompactTool = (
  tool: IndividualToolCallDisplay,
  isCompactModeEnabled: boolean,
): boolean => {
  const hasCompactOutputSupport = COMPACT_OUTPUT_ALLOWLIST.has(tool.name);
  const displayStatus = mapCoreStatusToDisplayStatus(tool.status);
  return (
    isCompactModeEnabled &&
    hasCompactOutputSupport &&
    displayStatus !== ToolCallStatus.Confirming
  );
};

export function isVisibleToolCall(
  tool: IndividualToolCallDisplay,
): boolean {
  return !shouldHideToolCall({
    toolName: tool.name,
    status: tool.status,
    planModeActive: tool.planModeActive,
    hasResultDisplay: !!tool.resultDisplay,
    parentCallId: tool.parentCallId,
    input: tool.args,
  });
}

export function hasRenderableToolGroup(item: {
  tools: IndividualToolCallDisplay[];
  borderBottom?: boolean;
}): boolean {
  if (item.tools.length === 0) {
    return item.borderBottom === true;
  }
  return item.tools.some(isVisibleToolCall);
}

// Helper to identify if a compact tool has a payload (diff, list, etc.)
// 簡易表示のツールに差分や一覧などの結果本文があるか判定する。
export const hasDensePayload = (tool: IndividualToolCallDisplay): boolean => {
  if (tool.outputFile) return true;
  const res = tool.resultDisplay;
  if (!res) return false;

  // TODO(24053): Usage of type guards makes this class too aware of internals
  // 課題 24053。
  // 型ガードを使うことで、このクラスが内部の詳細を知りすぎている。
  if (isFileDiff(res)) return true;
  if (tool.confirmationDetails?.type === 'edit') return true;
  if (isGlobResult(res) && (res.filenames?.length ?? 0) > 0) {
    return true;
  }
  if (isGrepResult(res) && res.mode === 'content' && !!res.content) {
    return true;
  }

  // Generic summary/payload pattern
  // 概要と結果本文を組み合わせる共通の表示形式。
  if (
    typeof res === 'object' &&
    res !== null &&
    'summary' in res &&
    'payload' in res
  ) {
    return true;
  }

  return false;
};

interface ToolGroupMessageProps {
  item: HistoryItem | HistoryItemWithoutId;
  toolCalls: IndividualToolCallDisplay[];
  availableTerminalHeight?: number;
  terminalWidth: number;
  borderTop?: boolean;
  borderBottom?: boolean;
  isExpandable?: boolean;
  isToolGroupBoundary?: boolean;
}

// Main component renders the border and maps the tools using ToolMessage
// 本体のコンポーネントが枠線を描き、各ツールを ToolMessage で表示する。

export const ToolGroupMessage: React.FC<ToolGroupMessageProps> = ({
  item,
  toolCalls: allToolCalls,
  availableTerminalHeight,
  terminalWidth,
  borderTop: borderTopOverride,
  borderBottom: borderBottomOverride,
  isExpandable,
  isToolGroupBoundary,
}) => {
  const settings = useSettings();
  useThemeRevision();
  const isCompactModeEnabled = settings.merged.ui?.compactToolOutput === true;

  // Fold state: determine effective fold level for this group
  // このグループに実際に適用する折りたたみ段階を決める。
  const { getEffectiveFoldLevel } = useFoldState();
  // Use the first tool's callId as a stable group identifier
  // 最初のツールの callId を、グループの変わらない識別子に使う。
  const groupId = allToolCalls[0]?.callId ?? '';
  const foldLevel = getEffectiveFoldLevel(groupId);

  // Filter out tool calls that should be hidden (e.g. in-progress Ask User, or Plan Mode operations).
  // 質問を表示中の Ask User やプランモードの操作など、隠すべきツール呼び出しを一覧から外す。
  const visibleToolCalls = useMemo(
    () => allToolCalls.filter(isVisibleToolCall),
    [allToolCalls],
  );

  const { activeShellId } = useUIState();
  const { pendingHistoryItems } = usePendingHistory();

  const config = useConfig();

  const { borderColor, borderDimColor } = getToolGroupBorderAppearance(
    item,
    activeShellId,
    pendingHistoryItems,
  );

  const groupedTools = useMemo(() => {
    const groups: Array<
      IndividualToolCallDisplay | IndividualToolCallDisplay[]
    > = [];
    for (const tool of visibleToolCalls) {
      if (tool.kind === Kind.Agent) {
        const lastGroup = groups[groups.length - 1];
        if (Array.isArray(lastGroup)) {
          lastGroup.push(tool);
        } else {
          groups.push([tool]);
        }
      } else {
        groups.push(tool);
      }
    }
    return groups;
  }, [visibleToolCalls]);

  const staticHeight = useMemo(() => {
    // When group is fully collapsed, it's just a single summary line
    // グループ全体を折りたたむと概要 1 行だけになる。
    if (foldLevel === FoldLevel.GroupCollapsed) {
      return TOOL_GROUP_SUMMARY_HEIGHT;
    }

    // Both GroupExpandedToolCollapsed and FullyExpanded render full tool components.
    // The difference is output truncation (handled at render time), not structural height.
    // GroupExpandedToolCollapsed と FullyExpanded はどちらもツールのコンポーネント全体を描く。
    // 構造上の高さは同じで、出力を省略するかどうかは描画時に決める。

    let height = 0;

    for (let i = 0; i < groupedTools.length; i++) {
      const group = groupedTools[i];

      const prevGroup = i > 0 ? groupedTools[i - 1] : null;
      const prevIsCompact =
        prevGroup &&
        !Array.isArray(prevGroup) &&
        isCompactTool(prevGroup, isCompactModeEnabled);

      const variant = classifyToolVariant(group, isCompactModeEnabled);

      // Align isFirst logic with rendering
      // isFirst の判定を実際の描画とそろえる。
      let isFirst = i === 0;
      if (!isFirst) {
        let allPreviousTopics = true;
        for (let j = 0; j < i; j++) {
          const prevGroupItem = groupedTools[j];
          if (
            Array.isArray(prevGroupItem) ||
            !isTopicTool(prevGroupItem.name)
          ) {
            allPreviousTopics = false;
            break;
          }
        }
        isFirst = allPreviousTopics;
      }

      const isFirstProp = !!(isFirst
        ? (borderTopOverride ?? true)
        : prevIsCompact);

      height += getVariantStaticHeight(variant, {
        isFirstProp,
        hasTopMargin: !(isFirst && isToolGroupBoundary),
        agentCount: Array.isArray(group) ? group.length : undefined,
        hasOutputFile: Array.isArray(group) ? false : !!group.outputFile,
      });
    }
    return height;
  }, [
    foldLevel,
    groupedTools,
    isCompactModeEnabled,
    borderTopOverride,
    isToolGroupBoundary,
  ]);

  let countToolCallsWithResults = 0;
  for (const tool of visibleToolCalls) {
    if (tool.kind !== Kind.Agent) {
      if (isCompactTool(tool, isCompactModeEnabled)) {
        if (hasDensePayload(tool)) {
          countToolCallsWithResults++;
        }
      } else if (
        tool.resultDisplay !== undefined &&
        tool.resultDisplay !== ''
      ) {
        countToolCallsWithResults++;
      }
    }
  }

  const availableTerminalHeightPerToolMessage = availableTerminalHeight
    ? Math.max(
        Math.floor(
          (availableTerminalHeight - staticHeight) /
            Math.max(1, countToolCallsWithResults),
        ),
        1,
      )
    : undefined;

  const contentWidth = terminalWidth - INDENT.TOOL_GROUP_PADDING_RIGHT;

  // If all tools are filtered out (e.g., in-progress AskUser tools, low-verbosity
  // internal errors, plan-mode hidden write/edit), we should not emit standalone
  // border fragments. The only case where an empty group should render is the
  // explicit "closing slice" (tools: []) used to bridge static/pending sections,
  // and only if it's actually continuing an open box from above.
  // 処理中の AskUser、詳細度の低い設定での内部エラー、プランモードで隠す書き込みや編集など、全ツールが除外された場合は枠線の断片だけを出さない。
  // 空のグループを描くのは、確定済みの部分と保留中の部分をつなぐ明示的な終了区間（tools が空配列）で、実際に上に開いた枠が続いているときだけ。
  const isExplicitClosingSlice = allToolCalls.length === 0;
  const shouldShowGroup =
    visibleToolCalls.length > 0 ||
    (isExplicitClosingSlice && borderBottomOverride === true);

  if (!shouldShowGroup) {
    return null;
  }

  // Determine max output lines based on fold level:
  // - GroupExpandedToolCollapsed → truncate to TOOL_OUTPUT_COMPACT_MAX_LINES (3 lines)
  // - FullyExpanded → no truncation (undefined)
  // 折りたたみ段階に応じて出力の最大行数を決める。
  // GroupExpandedToolCollapsed は TOOL_OUTPUT_COMPACT_MAX_LINES（3 行）で省略し、FullyExpanded は undefined として制限しない。
  const maxOutputLines =
    foldLevel === FoldLevel.GroupExpandedToolCollapsed
      ? TOOL_OUTPUT_COMPACT_MAX_LINES
      : undefined;

  const renderToolGroups = () =>
    groupedTools.map((group, index) => {
      let isFirst = index === 0;
      if (!isFirst) {
        // Check if all previous tools were topics
        // 先行するツールがすべてトピックか確認する。
        let allPreviousWereTopics = true;
        for (let i = 0; i < index; i++) {
          const prevGroup = groupedTools[i];
          if (Array.isArray(prevGroup) || !isTopicTool(prevGroup.name)) {
            allPreviousWereTopics = false;
            break;
          }
        }
        isFirst = allPreviousWereTopics;
      }

      const prevGroup = index > 0 ? groupedTools[index - 1] : null;
      const prevIsCompact =
        prevGroup &&
        !Array.isArray(prevGroup) &&
        isCompactTool(prevGroup, isCompactModeEnabled);

      const variant = classifyToolVariant(group, isCompactModeEnabled);

      const isFirstProp = !!(isFirst
        ? (borderTopOverride ?? true)
        : prevIsCompact);

      if (variant === ToolVariant.Agent) {
        const agentGroup = group as IndividualToolCallDisplay[];
        return (
          <Box
            key={agentGroup[0].callId}
            flexDirection="column"
            width={contentWidth}
          >
            <SubagentGroupDisplay
              toolCalls={agentGroup}
              availableTerminalHeight={availableTerminalHeight}
              terminalWidth={contentWidth}
              borderColor={borderColor}
              borderDimColor={borderDimColor}
              isFirst={isFirstProp}
              isExpandable={isExpandable}
            />
          </Box>
        );
      }

      const tool = group as IndividualToolCallDisplay;

      const commonProps = {
        ...tool,
        availableTerminalHeight: availableTerminalHeightPerToolMessage,
        terminalWidth: contentWidth,
        emphasis: 'medium' as const,
        isFirst: variant === ToolVariant.Dense ? false : isFirstProp,
        borderColor,
        borderDimColor,
        isExpandable,
        ...(variant === ToolVariant.Dense && { foldLevel }),
        ...(maxOutputLines !== undefined &&
          variant === ToolVariant.Standard && {
            maxOutputLines,
          }),
      };

      return (
        <Fragment key={tool.callId}>
          <Box flexDirection="column" minHeight={1} width={contentWidth}>
            {variant === ToolVariant.Dense ? (
              <DenseToolMessage {...commonProps} />
            ) : variant === ToolVariant.Topic ? (
              <Box
                marginTop={isFirst && isToolGroupBoundary ? 0 : 1}
                marginBottom={1}
              >
                <TopicMessage {...commonProps} />
              </Box>
            ) : variant === ToolVariant.Shell ? (
              <ShellToolMessage {...commonProps} config={config} />
            ) : tool.name === CODE_MODE_TOOL_NAME ||
              tool.name === CODE_MODE_WAIT_TOOL_NAME ? (
              <CodeModeToolMessage {...commonProps} foldLevel={foldLevel} />
            ) : tool.kind === Kind.Workflow ? (
              <WorkflowToolMessage {...commonProps} />
            ) : (
              <ToolMessage {...commonProps} />
            )}
            {variant !== ToolVariant.Dense &&
              variant !== ToolVariant.Shell &&
              tool.outputFile && (
                <Box
                  flexDirection="column"
                  paddingLeft={INDENT.TOOL_PAYLOAD}
                  paddingRight={1}
                >
                  <Box>
                    <Text color={theme.text.primary}>
                      Output too long and was saved to: {tool.outputFile}
                    </Text>
                  </Box>
                </Box>
              )}
            {variant === ToolVariant.Shell && tool.outputFile && (
              <Box paddingLeft={INDENT.TOOL_PAYLOAD}>
                <Text color={theme.border.default}>
                  Output saved to:{' '}
                  <Text color={theme.text.response}>{tool.outputFile}</Text>
                </Text>
              </Box>
            )}
          </Box>
        </Fragment>
      );
    });

  const content = (
    <Box
      flexDirection="column"
      /*
      This width constraint is highly important and protects us from an Ink rendering bug.
      Since the ToolGroup can typically change rendering states frequently, it can cause
      Ink to render the border of the box incorrectly and span multiple lines and even
      cause tearing.
    */
      // この幅の制限は Ink の描画不具合を防ぐために重要。
      // ToolGroup の状態が頻繁に変化すると、ボックスの枠線が複数行にまたがって崩れ、画面がずれて見えることもある。
      width={terminalWidth}
      paddingRight={INDENT.TOOL_GROUP_PADDING_RIGHT}
      marginBottom={0}
    >
      {/* GroupCollapsed: single summary line（GroupCollapsed は概要 1 行を表示する。） */}
      {foldLevel === FoldLevel.GroupCollapsed ? (
        <ToolGroupSummary
          toolCalls={visibleToolCalls}
          terminalWidth={terminalWidth}
        />
      ) : (
        /* GroupExpandedToolCollapsed & FullyExpanded: render tools with/without truncation */
        // GroupExpandedToolCollapsed では出力を省略して、FullyExpanded では省略せずにツールを表示する。
        renderToolGroups()
      )}
    </Box>
  );

  return content;
};
