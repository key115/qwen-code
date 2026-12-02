/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - `/agents manage` で開くサブエージェント管理ダイアログの統括コンポーネント。
//   DialogManager.tsx が uiState.isAgentsManagerDialogOpen のときに描画する。
// - 画面遷移は「ナビゲーションスタック」（ステップ名の配列）で管理する。末尾が現在のステップで、
//   進むときは push、戻る（Esc）ときは pop する（ブラウザの履歴に近い仕組み）。
//   ステップ名は ../types.ts の MANAGEMENT_STEPS:
//     AGENT_SELECTION → ACTION_SELECTION → AGENT_VIEWER / EDIT_OPTIONS(→ EDIT_TOOLS / EDIT_COLOR) / DELETE_CONFIRMATION
// - 一覧の取得・更新・削除は packages/core/src/subagents/subagent-manager.ts の SubagentManager
//   （listSubagents / updateSubagent / deleteSubagent）に委譲し、変更後は一覧を再読み込みする。
// - ツール/色の編集には作成ウィザードの ToolSelector / ColorSelector を再利用している。

import { useState, useCallback, useMemo, useEffect } from 'react';
import { Box, Text } from 'ink';
import { AgentSelectionStep } from './AgentSelectionStep.js';
import { ActionSelectionStep } from './ActionSelectionStep.js';
import { AgentViewerStep } from './AgentViewerStep.js';
import { EditOptionsStep } from './AgentEditStep.js';
import { AgentDeleteStep } from './AgentDeleteStep.js';
import { ToolSelector } from '../create/ToolSelector.js';
import { ColorSelector } from '../create/ColorSelector.js';
import { MANAGEMENT_STEPS } from '../types.js';
import { theme } from '../../../semantic-colors.js';
import { getColorForDisplay, shouldShowColor } from '../utils.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { SubagentConfig } from '@qwen-code/qwen-code-core/subagents/types.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { t } from '../../../../i18n/index.js';

interface AgentsManagerDialogProps {
  onClose: () => void;
  config: Config | null;
}

const debugLogger = createDebugLogger('AGENTS_MANAGER_DIALOG');

/**
 * Main orchestrator component for the agents management dialog.
 * （エージェント管理ダイアログを統括するメインコンポーネント。）
 */
export function AgentsManagerDialog({
  onClose,
  config,
}: AgentsManagerDialogProps) {
  // Simple state management with useState hooks
  // useState フックによる単純な状態管理（作成ウィザードと違い useReducer は使わない）。
  // 【補足】選択中のエージェントはオブジェクトではなく一覧内のインデックス（未選択は -1）で保持する。
  const [availableAgents, setAvailableAgents] = useState<SubagentConfig[]>([]);
  const [selectedAgentIndex, setSelectedAgentIndex] = useState<number>(-1);
  const [navigationStack, setNavigationStack] = useState<string[]>([
    MANAGEMENT_STEPS.AGENT_SELECTION,
  ]);

  // Memoized selectedAgent based on index
  // インデックスから選択中のエージェントを求め、メモ化する。
  const selectedAgent = useMemo(
    () =>
      selectedAgentIndex >= 0 ? availableAgents[selectedAgentIndex] : null,
    [availableAgents, selectedAgentIndex],
  );

  // Function to load agents
  // エージェント一覧を読み込む関数。
  const loadAgents = useCallback(async () => {
    if (!config) return;

    const manager = config.getSubagentManager();

    // Load agents from all levels separately to show all agents including conflicts
    // 名前が衝突するものも含めてすべて表示するため、全レベルからエージェントを個別に読み込む。
    // 【注意: 実装との差異】実際は listSubagents() を 1 回呼ぶだけで、listSubagents() は
    // project → user → builtin → extension の順に走査して既出の名前をスキップする（seenNames）。
    // そのため名前が衝突した下位レベルのエージェントは一覧に含まれない。
    // 【補足】force: true でキャッシュを使わず、ディスクから最新の状態を読み直す（SubagentManager.listSubagents の shouldUseCache 判定）。
    const allAgents = await manager.listSubagents({ force: true });

    setAvailableAgents(allAgents);
  }, [config]);

  // Load agents when component mounts or config changes
  // マウント時、または config が変わったときにエージェントを読み込む。
  useEffect(() => {
    loadAgents();
  }, [loadAgents]);

  // Helper to get current step
  // 現在のステップ（ナビゲーションスタックの末尾）を取得するヘルパー。
  const getCurrentStep = useCallback(
    () =>
      navigationStack[navigationStack.length - 1] ||
      MANAGEMENT_STEPS.AGENT_SELECTION,
    [navigationStack],
  );

  // 【補足】一覧でエージェントを選ぶと、そのインデックスを記録して操作選択ステップを push する。
  // setNavigationStack((prev) => ...) は直前の状態を引数に新しい状態を返す「関数型アップデート」。
  const handleSelectAgent = useCallback((agentIndex: number) => {
    setSelectedAgentIndex(agentIndex);
    setNavigationStack((prev) => [...prev, MANAGEMENT_STEPS.ACTION_SELECTION]);
  }, []);

  const handleNavigateToStep = useCallback((step: string) => {
    setNavigationStack((prev) => [...prev, step]);
  }, []);

  const handleNavigateBack = useCallback(() => {
    setNavigationStack((prev) => {
      if (prev.length <= 1) {
        return prev; // Can't go back from root step （最初のステップからは戻れない）
      }
      return prev.slice(0, -1);
    });
  }, []);

  const handleDeleteAgent = useCallback(
    async (agent: SubagentConfig) => {
      if (!config) return;

      try {
        const subagentManager = config.getSubagentManager();
        await subagentManager.deleteSubagent(
          agent.name,
          agent.level,
          agent.extensionName,
        );

        // Reload agents to get updated state
        // 更新後の状態を得るためにエージェント一覧を再読み込みする。
        await loadAgents();

        // Navigate back to agent selection after successful deletion
        // 削除成功後は、スタックを初期状態に戻してエージェント選択画面へ戻る。
        setNavigationStack([MANAGEMENT_STEPS.AGENT_SELECTION]);
        setSelectedAgentIndex(-1);
      } catch (error) {
        debugLogger.error('Failed to delete agent:', error);
        throw error; // Re-throw to let the component handle the error state （子コンポーネントにエラー状態を処理させるため再スローする）
        // 【注意: 実装との差異】受け取る AgentDeleteStep はエラーをデバッグログに出すだけで、画面上のエラー表示は無い。
      }
    },
    [config, loadAgents],
  );

  // Centralized ESC key handling for the entire dialog
  // ダイアログ全体の Esc キー処理を一か所に集約する。
  useKeypress(
    (key) => {
      if (key.name !== 'escape') {
        return;
      }

      const currentStep = getCurrentStep();
      if (currentStep === MANAGEMENT_STEPS.AGENT_SELECTION) {
        // On first step, ESC cancels the entire dialog
        // 最初のステップでは、Esc でダイアログ全体を閉じる。
        onClose();
      } else {
        // On other steps, ESC goes back to previous step in navigation stack
        // それ以外のステップでは、Esc でナビゲーションスタック上の前のステップに戻る。
        handleNavigateBack();
      }
    },
    { isActive: true },
  );

  // Props for child components - now using direct state and callbacks
  // 子コンポーネントに渡す共通 props。現在は状態とコールバックを直接渡している。
  const commonProps = useMemo(
    () => ({
      onNavigateToStep: handleNavigateToStep,
      onNavigateBack: handleNavigateBack,
    }),
    [handleNavigateToStep, handleNavigateBack],
  );

  const renderStepHeader = useCallback(() => {
    const currentStep = getCurrentStep();
    const getStepHeaderText = () => {
      switch (currentStep) {
        case MANAGEMENT_STEPS.AGENT_SELECTION:
          return t('Agents');
        case MANAGEMENT_STEPS.ACTION_SELECTION:
          return t('Choose Action');
        case MANAGEMENT_STEPS.AGENT_VIEWER:
          return selectedAgent?.name;
        case MANAGEMENT_STEPS.EDIT_OPTIONS:
          return t('Edit {{name}}', { name: selectedAgent?.name || '' });
        case MANAGEMENT_STEPS.EDIT_TOOLS:
          return t('Edit Tools: {{name}}', { name: selectedAgent?.name || '' });
        case MANAGEMENT_STEPS.EDIT_COLOR:
          return t('Edit Color: {{name}}', { name: selectedAgent?.name || '' });
        case MANAGEMENT_STEPS.DELETE_CONFIRMATION:
          return t('Delete {{name}}', { name: selectedAgent?.name || '' });
        default:
          return t('Unknown Step');
      }
    };

    // Use agent color for the Agent Viewer header
    // エージェント表示画面のヘッダーには、そのエージェントの色を使う。
    const headerColor =
      currentStep === MANAGEMENT_STEPS.AGENT_VIEWER &&
      selectedAgent &&
      shouldShowColor(selectedAgent.color)
        ? getColorForDisplay(selectedAgent.color)
        : undefined;

    return (
      <Box>
        <Text bold color={headerColor}>
          {getStepHeaderText()}
        </Text>
      </Box>
    );
  }, [getCurrentStep, selectedAgent]);

  const renderStepFooter = useCallback(() => {
    const currentStep = getCurrentStep();
    const getNavigationInstructions = () => {
      if (currentStep === MANAGEMENT_STEPS.AGENT_SELECTION) {
        if (availableAgents.length === 0) {
          return t('Esc to close');
        }
        return t('Enter to select, ↑↓ to navigate, Esc to close');
      }

      if (currentStep === MANAGEMENT_STEPS.AGENT_VIEWER) {
        return t('Esc to go back');
      }

      if (currentStep === MANAGEMENT_STEPS.DELETE_CONFIRMATION) {
        return t('Enter to confirm, Esc to cancel');
      }

      return t('Enter to select, ↑↓ to navigate, Esc to go back');
    };

    return (
      <Box>
        <Text color={theme.text.secondary}>{getNavigationInstructions()}</Text>
      </Box>
    );
  }, [getCurrentStep, availableAgents]);

  // 【補足】現在のステップに応じて子コンポーネントを切り替える。EDIT_TOOLS / EDIT_COLOR では
  // onSelect の中で SubagentManager.updateSubagent() により該当フィールドだけをファイルに書き戻し、
  // 一覧を再読み込みしてから 1 つ前のステップ（編集メニュー）に戻る。保存失敗時はデバッグログのみ。
  const renderStepContent = useCallback(() => {
    const currentStep = getCurrentStep();
    switch (currentStep) {
      case MANAGEMENT_STEPS.AGENT_SELECTION:
        return (
          <AgentSelectionStep
            availableAgents={availableAgents}
            onAgentSelect={handleSelectAgent}
            {...commonProps}
          />
        );
      case MANAGEMENT_STEPS.ACTION_SELECTION:
        return (
          <ActionSelectionStep selectedAgent={selectedAgent} {...commonProps} />
        );
      case MANAGEMENT_STEPS.AGENT_VIEWER:
        return (
          <AgentViewerStep selectedAgent={selectedAgent} {...commonProps} />
        );
      case MANAGEMENT_STEPS.EDIT_OPTIONS:
        return (
          <EditOptionsStep selectedAgent={selectedAgent} {...commonProps} />
        );
      case MANAGEMENT_STEPS.EDIT_TOOLS:
        return (
          <Box flexDirection="column" gap={1}>
            <ToolSelector
              tools={selectedAgent?.tools || []}
              onSelect={async (tools) => {
                if (selectedAgent && config) {
                  try {
                    // Save the changes using SubagentManager
                    // SubagentManager を使って変更を保存する。
                    const subagentManager = config.getSubagentManager();
                    await subagentManager.updateSubagent(
                      selectedAgent.name,
                      { tools },
                      selectedAgent.level,
                    );
                    // Reload agents to get updated state
                    // 更新後の状態を得るためにエージェント一覧を再読み込みする。
                    await loadAgents();
                    handleNavigateBack();
                  } catch (error) {
                    debugLogger.error('Failed to save agent changes:', error);
                  }
                }
              }}
              config={config}
            />
          </Box>
        );
      case MANAGEMENT_STEPS.EDIT_COLOR:
        return (
          <Box flexDirection="column" gap={1}>
            <ColorSelector
              color={selectedAgent?.color || 'auto'}
              agentName={selectedAgent?.name || 'Agent'}
              onSelect={async (color) => {
                // Save changes and reload agents
                // 変更を保存し、エージェント一覧を再読み込みする。
                if (selectedAgent && config) {
                  try {
                    // Save the changes using SubagentManager
                    // SubagentManager を使って変更を保存する。
                    const subagentManager = config.getSubagentManager();
                    await subagentManager.updateSubagent(
                      selectedAgent.name,
                      { color },
                      selectedAgent.level,
                    );
                    // Reload agents to get updated state
                    // 更新後の状態を得るためにエージェント一覧を再読み込みする。
                    await loadAgents();
                    handleNavigateBack();
                  } catch (error) {
                    debugLogger.error('Failed to save color changes:', error);
                  }
                }
              }}
            />
          </Box>
        );
      case MANAGEMENT_STEPS.DELETE_CONFIRMATION:
        return (
          <AgentDeleteStep
            selectedAgent={selectedAgent}
            onDelete={handleDeleteAgent}
            {...commonProps}
          />
        );
      default:
        return (
          <Box>
            <Text color={theme.status.error}>
              {t('Invalid step: {{step}}', { step: currentStep })}
            </Text>
          </Box>
        );
    }
  }, [
    getCurrentStep,
    availableAgents,
    selectedAgent,
    commonProps,
    config,
    loadAgents,
    handleNavigateBack,
    handleSelectAgent,
    handleDeleteAgent,
  ]);

  // 【補足】下の JSX 内コメント（Main content wrapped in bounding box）の訳: メインの内容を枠で囲む。
  return (
    <Box flexDirection="column">
      {/* Main content wrapped in bounding box */}
      <Box
        borderStyle="single"
        borderColor={theme.border.default}
        flexDirection="column"
        padding={1}
        width="100%"
        gap={1}
      >
        {renderStepHeader()}
        {renderStepContent()}
        {renderStepFooter()}
      </Box>
    </Box>
  );
}
