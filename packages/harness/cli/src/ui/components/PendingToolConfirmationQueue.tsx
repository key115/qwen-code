/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: AI がツール（シェル実行・ファイル編集・MCP ツールなど）を呼ぼうとして
// ユーザーの承認待ち（AwaitingApproval）になったとき、その承認ダイアログを画面下部に表示する。
// - 呼び出し元: components/MainControls.tsx の PendingToolConfirmationQueueFromContext。
// - 実際の承認/拒否ボタン部分は messages/ToolConfirmationMessage.tsx が担当し、ここは
//   「どのツール呼び出しを確認するか」の選択と、ツール名・ファイル・コマンドなどの見出し表示を行う。
// - 承認待ちが複数あるときは 1 件ずつ表示し、タイトルに「(2 of 3)」のような位置を付ける。
import type React from 'react';
import { useCallback, useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import {
  CoreToolCallStatus,
  type SerializableConfirmationDetails,
} from '@qwen-code/core';
import type {
  HistoryItemWithoutId,
  IndividualToolCallDisplay,
} from '../types.js';
import { getAllToolCalls } from '../utils/historyUtils.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { useUIActions } from '../contexts/UIActionsContext.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { theme } from '../semantic-colors.js';
import { BaseTabDialog } from './shared/BaseTabDialog.js';
import { ToolConfirmationMessage } from './messages/ToolConfirmationMessage.js';
import { ToolActionsProvider } from '../contexts/ToolActionsContext.js';
import { SHORTCUT_HINTS } from '../constants/shortcuts.js';
import {
  isOwnUITool,
  getConfirmationTitle,
} from '../utils/toolConfirmationUtils.js';
import { usePermissionQueueItems } from '../permissions/usePermissionQueue.js';

interface PendingToolConfirmationState {
  tool: IndividualToolCallDisplay;
  index: number;
  total: number;
}

interface PendingToolConfirmationQueueProps {
  pendingHistoryItems: HistoryItemWithoutId[];
}

// 【補足】保留中の履歴項目から「次に確認すべきツール呼び出し」を選ぶ純粋関数（テストしやすいよう export）。
// 手順:
//   1. 履歴内のすべてのツール呼び出しを取り出す
//   2. 状態が AwaitingApproval のものだけに絞る（なければ null = ダイアログ非表示）
//   3. correlationId を持つもの（権限キュー経由で相関付けされた呼び出し）を優先し、なければ先頭を選ぶ
//   4. 全体の中での位置（1 始まり）と総数を返す。タイトルの「(index of total)」に使われる
export function getPendingToolConfirmationState(
  pendingHistoryItems: HistoryItemWithoutId[],
): PendingToolConfirmationState | null {
  const allPendingTools = getAllToolCalls(pendingHistoryItems);
  const confirmingTools = allPendingTools.filter(
    (tool) => tool.status === CoreToolCallStatus.AwaitingApproval,
  );
  if (confirmingTools.length === 0) {
    return null;
  }

  const tool =
    confirmingTools.find((candidate) => candidate.correlationId) ??
    confirmingTools[0];
  const index = allPendingTools.findIndex(
    (candidate) => candidate.callId === tool.callId,
  );
  return {
    tool,
    index: index >= 0 ? index + 1 : 1,
    total: allPendingTools.length,
  };
}

export const PendingToolConfirmationQueue: React.FC<
  PendingToolConfirmationQueueProps
> = ({ pendingHistoryItems }) => {
  const config = useConfig();
  const { getPreferredEditor } = useUIActions();
  const { mainAreaWidth } = useUIState();
  const permissionQueueItems = usePermissionQueueItems();

  const confirmingTool = useMemo(
    () => getPendingToolConfirmationState(pendingHistoryItems),
    [pendingHistoryItems],
  );

  // When the user cancels (Esc / Reject), hide the dialog immediately
  // instead of waiting for the backend round-trip.
  // Esc または拒否で取り消したら、バックエンドからの応答を待たずにダイアログを閉じる。
  const [dismissedId, setDismissedId] = useState<string | null>(null);
  const handleDismiss = useCallback(() => {
    if (confirmingTool) setDismissedId(confirmingTool.tool.callId);
  }, [confirmingTool]);

  // 【補足】以下は ToolActionsProvider に渡す「展開/折りたたみ」状態。callId の集合（Set）で管理し、
  // 更新時は新しい Set を作って setState する（React は参照が変わらないと再描画しないため）。
  // toggleAllExpansion は、全部展開済みなら全部畳み、そうでなければ全部展開する。
  const [expandedSet, setExpandedSet] = useState<Set<string>>(new Set());
  const isExpanded = useCallback(
    (callId: string) => expandedSet.has(callId),
    [expandedSet],
  );
  const toggleExpansion = useCallback((callId: string) => {
    setExpandedSet((prev) => {
      const next = new Set(prev);
      if (next.has(callId)) next.delete(callId);
      else next.add(callId);
      return next;
    });
  }, []);
  const toggleAllExpansion = useCallback((callIds: string[]) => {
    setExpandedSet((prev) => {
      const next = new Set(prev);
      const allExpanded = callIds.every((id) => next.has(id));
      for (const id of callIds) {
        if (allExpanded) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  }, []);

  // Lookup function for ToolActionsProvider — resolves item by correlationId
  // ToolActionsProvider に渡す検索関数。
  // correlationId で対象の項目を特定する。
  const permissionQueueLookup = useCallback(
    (id: string) => permissionQueueItems.find((i) => i.toolUseId === id),
    [permissionQueueItems],
  );

  const confirmationDetails = confirmingTool?.tool.confirmationDetails;
  if (!confirmingTool || !confirmationDetails) return null;
  if (dismissedId === confirmingTool.tool.callId) return null;

  const { tool, index, total } = confirmingTool;
  const details: SerializableConfirmationDetails = confirmationDetails;
  // 【補足】独自 UI を持つ確認種別（isOwnUITool が true）は、共通の枠（BaseTabDialog）や見出しを付けず
  // ToolConfirmationMessage にそのまま描画を任せる。それ以外は下の共通レイアウトで包む。
  const isOwnUI = isOwnUITool(details.type);

  if (isOwnUI) {
    return (
      <Box
        flexDirection="column"
        width={mainAreaWidth}
        flexShrink={0}
        marginTop={2}
      >
        <ToolActionsProvider
          toolCalls={[tool]}
          isExpanded={isExpanded}
          toggleExpansion={toggleExpansion}
          toggleAllExpansion={toggleAllExpansion}
          permissionQueueLookup={permissionQueueLookup}
        >
          <ToolConfirmationMessage
            callId={tool.callId}
            confirmationDetails={details}
            config={config}
            getPreferredEditor={getPreferredEditor}
            terminalWidth={mainAreaWidth}
            availableTerminalHeight={undefined}
            toolName={tool.name}
            isFocused={true}
            onDismiss={handleDismiss}
          />
        </ToolActionsProvider>
      </Box>
    );
  }

  let title = getConfirmationTitle(details);
  if (total > 1) {
    title = `${title} (${index} of ${total})`;
  }

  // 【補足】枠線の左右 2 文字分を差し引いた内側の幅。
  // 以下の JSX では確認種別（details.type）ごとに見出しを出し分ける:
  // edit/file_read → ファイルパス、exec → 実行コマンド、mcp → サーバー名とツール名、info → 依頼内容（先頭 80 文字）。
  const contentWidth = mainAreaWidth - 2;

  return (
    <Box
      flexDirection="column"
      width={mainAreaWidth}
      flexShrink={0}
      marginTop={2}
    >
      <ToolActionsProvider
        toolCalls={[tool]}
        isExpanded={isExpanded}
        toggleExpansion={toggleExpansion}
        toggleAllExpansion={toggleAllExpansion}
        permissionQueueLookup={permissionQueueLookup}
      >
        <BaseTabDialog
          title={title}
          tabs={[]}
          activeKey=""
          onTabChange={() => {}}
          showSeparator={true}
          extraHints={[
            { label: SHORTCUT_HINTS.NAVIGATE, order: 20 },
            { label: SHORTCUT_HINTS.SELECT, order: 30 },
            { label: SHORTCUT_HINTS.CLOSE, order: 100 },
          ]}
        >
          <Box marginBottom={1} flexDirection="column">
            <Box flexDirection="row">
              <Text color={theme.text.secondary}>Tool: </Text>
              <Text color={theme.text.primary} bold>
                {tool.name}
              </Text>
            </Box>
            {details.type === 'edit' && (
              <Box flexDirection="row">
                <Text color={theme.text.secondary}>File: </Text>
                <Text color={theme.text.primary}>
                  {details.displayPath ?? details.fileName}
                </Text>
              </Box>
            )}
            {details.type === 'file_read' && (
              <Box flexDirection="row">
                <Text color={theme.text.secondary}>File: </Text>
                <Text color={theme.text.primary}>{details.displayPath}</Text>
              </Box>
            )}
            {details.type === 'exec' && (
              <Box flexDirection="row">
                <Text color={theme.text.secondary}>Command: </Text>
                <Text color={theme.text.primary} wrap="wrap">
                  {details.commands && details.commands.length > 0
                    ? details.commands[0]
                    : details.command}
                </Text>
              </Box>
            )}
            {details.type === 'mcp' && (
              <>
                <Box flexDirection="row">
                  <Text color={theme.text.secondary}>Server: </Text>
                  <Text color={theme.text.primary}>{details.serverName}</Text>
                </Box>
                <Box flexDirection="row">
                  <Text color={theme.text.secondary}>MCP Tool: </Text>
                  <Text color={theme.text.primary}>{details.toolName}</Text>
                </Box>
              </>
            )}
            {details.type === 'info' && (
              <Box flexDirection="row">
                <Text color={theme.text.secondary}>Request: </Text>
                <Text color={theme.text.primary} wrap="truncate">
                  {details.prompt.slice(0, 80)}
                </Text>
              </Box>
            )}
          </Box>
          {details.type === 'exec' && details.description && (
            <Box marginBottom={1}>
              <Text color={theme.text.secondary}>{details.description}</Text>
            </Box>
          )}
          <ToolConfirmationMessage
            callId={tool.callId}
            confirmationDetails={details}
            config={config}
            getPreferredEditor={getPreferredEditor}
            terminalWidth={contentWidth}
            availableTerminalHeight={undefined}
            toolName={tool.name}
            isFocused={true}
            onDismiss={handleDismiss}
          />
        </BaseTabDialog>
      </ToolActionsProvider>
    </Box>
  );
};
