/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text } from 'ink';
import { IdeIntegrationNudge } from '../IdeIntegrationNudge.js';
import { CommandFormatMigrationNudge } from '../CommandFormatMigrationNudge.js';
import { FolderTrustDialog } from './FolderTrustDialog.js';
import { MCPServerApprovalDialog } from './mcp/MCPServerApprovalDialog.js';
import { ProjectHooksApprovalDialog } from './hooks/ProjectHooksApprovalDialog.js';
import { ShellConfirmationDialog } from './ShellConfirmationDialog.js';
import { ConsentPrompt } from './ConsentPrompt.js';
import { ProviderUpdatePrompt } from './ProviderUpdatePrompt.js';
import { SettingInputPrompt } from './SettingInputPrompt.js';
import { PluginChoicePrompt } from './PluginChoicePrompt.js';
import { ThemeDialog } from './ThemeDialog.js';
import { SettingsDialog } from './SettingsDialog.js';
import { StatusLineDialog } from './StatusLineDialog.js';
import { QwenOAuthProgress } from './QwenOAuthProgress.js';
import { ExternalAuthProgress } from './ExternalAuthProgress.js';
import { AuthDialog } from '../auth/AuthDialog.js';
import { EditorSettingsDialog } from './EditorSettingsDialog.js';
import { TrustDialog } from './TrustDialog.js';
import { PermissionsDialog } from './PermissionsDialog.js';
import { ModelDialog } from './ModelDialog.js';
import { ArenaStartDialog } from './arena/ArenaStartDialog.js';
import { ArenaSelectDialog } from './arena/ArenaSelectDialog.js';
import { ArenaStopDialog } from './arena/ArenaStopDialog.js';
import { ArenaStatusDialog } from './arena/ArenaStatusDialog.js';
import { ApprovalModeDialog } from './ApprovalModeDialog.js';
import { EffortDialog } from './EffortDialog.js';
import { OutputStyleDialog } from './OutputStyleDialog.js';
import { theme } from '../semantic-colors.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { useUIActions } from '../contexts/UIActionsContext.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { useSettings } from '../contexts/SettingsContext.js';
import { AuthState } from '../types.js';
import { AuthType } from '@qwen-code/qwen-code-core';
import process from 'node:process';
import { type UseHistoryManagerReturn } from '../hooks/useHistoryManager.js';
import { IdeTrustChangeDialog } from './IdeTrustChangeDialog.js';
import { WelcomeBackDialog } from './WelcomeBackDialog.js';
import { WorktreeExitDialog } from './WorktreeExitDialog.js';
import { AgentCreationWizard } from './subagents/create/AgentCreationWizard.js';
import { AgentsManagerDialog } from './subagents/manage/AgentsManagerDialog.js';
import { SkillsManagerDialog } from './skills/SkillsManagerDialog.js';
import { ExtensionsManagerDialog } from './extensions/ExtensionsManagerDialog.js';
import { MCPManagementDialog } from './mcp/MCPManagementDialog.js';
import { HooksManagementDialog } from './hooks/HooksManagementDialog.js';
import { StatsDialog } from './StatsDialog.js';
import { SessionPicker } from './SessionPicker.js';
import { RewindSelector } from './RewindSelector.js';
import { DiffDialog } from './DiffDialog.js';
import { MemoryDialog } from './MemoryDialog.js';
import { SkillReviewDialog } from './SkillReviewDialog.js';
import { Help } from './Help.js';
import { BackgroundTasksDialog } from './background-view/BackgroundTasksDialog.js';
import { useBackgroundTaskViewState } from '../contexts/BackgroundTaskViewContext.js';
import { t } from '../../i18n/index.js';
import { getDialogMaxHeight } from '../utils/layoutUtils.js';
import { getReasoningEffortsForConfig } from '../../acp-integration/model-configuration.js';

// 【補足】このファイルの役割: 画面下部（入力欄の位置）に表示するダイアログを 1 つだけ選んで描画する
// 「ダイアログの交通整理役」。UIStateContext の各フラグ（isXxxDialogOpen 等）を上から順に調べ、
// 最初に該当したダイアログを返す（if の並び順がそのまま優先順位）。どれも該当しなければ null。
// 優先度の高い順のおおまかな流れ:
//   1. 起動直後の案内（Welcome back、worktree 終了確認、IDE 連携の案内、コマンド形式移行の案内）
//   2. セキュリティ・権限系の確認（フォルダ信頼、MCP サーバー承認、プロジェクト hooks 承認、シェル確認、同意確認）
//   3. 拡張機能・プロバイダー更新・設定入力などの要求
//   4. スラッシュコマンドで開く設定系ダイアログ（テーマ、エディター、モデル、設定、承認モード ...）
//   5. 認証（AuthDialog、外部認証/Qwen OAuth の進行表示）
//   6. 管理系（サブエージェント、スキル、拡張、hooks、統計、MCP、セッション再開/削除、巻き戻し、差分）
//   7. バックグラウンドタスク一覧（最低優先）
// 主な呼び出し元: layouts/DefaultAppLayout.tsx、layouts/ScreenReaderAppLayout.tsx。
// 状態と操作は AppContainer.tsx が UIStateContext / UIActionsContext として提供する。

interface DialogManagerProps {
  addItem: UseHistoryManagerReturn['addItem'];
  terminalWidth: number;
}

// Props for DialogManager
// （DialogManager の props）
// 【注意: 実装との差異】このコメントは位置がずれており、実際にはコンポーネント本体の直前にある（props 定義は上の interface）。
export const DialogManager = ({
  addItem,
  terminalWidth,
}: DialogManagerProps) => {
  const config = useConfig();
  const settings = useSettings();

  const uiState = useUIState();
  const uiActions = useUIActions();
  const { dialogOpen: bgTasksDialogOpen } = useBackgroundTaskViewState();
  const { constrainHeight, terminalHeight, staticExtraHeight, mainAreaWidth } =
    uiState;
  // 【補足】ダイアログの高さ予算を 2 種類用意する:
  // - constrainedDialogHeight: アプリ全体が高さ制限モード（constrainHeight）のときだけ値を持つ。通常のダイアログ用
  // - listDialogHeight: 常に有限の値。長いリスト系ダイアログが内部の仮想化（表示範囲だけ描画）に使う
  const dialogMaxHeight = getDialogMaxHeight(terminalHeight, staticExtraHeight);
  const constrainedDialogHeight = constrainHeight ? dialogMaxHeight : undefined;
  // Long list-style dialogs use this finite budget for their own internal
  // virtualization even when the outer app layout is not height-constrained.
  // 長いリスト形式のダイアログは、外側のアプリレイアウトが高さ制限されていない場合でも、
  // 自身の内部仮想化のためにこの有限の行数予算を使う。
  const listDialogHeight = dialogMaxHeight;

  if (uiState.showWelcomeBackDialog && uiState.welcomeBackInfo?.hasHistory) {
    return (
      <WelcomeBackDialog
        welcomeBackInfo={uiState.welcomeBackInfo}
        onSelect={uiActions.handleWelcomeBackSelection}
        onClose={uiActions.handleWelcomeBackClose}
      />
    );
  }
  if (uiState.showWorktreeExitDialog && uiState.activeWorktree) {
    return (
      <WorktreeExitDialog
        slug={uiState.activeWorktree.slug}
        branch={uiState.activeWorktree.branch}
        worktreePath={uiState.activeWorktree.path}
        originalHeadCommit={uiState.activeWorktree.originalHeadCommit}
        worktreeBase={uiState.activeWorktree.worktreeBase}
        onKeep={() => void uiActions.handleWorktreeExit('keep')}
        onRemove={() => void uiActions.handleWorktreeExit('remove')}
        onCancel={() => void uiActions.handleWorktreeExit('cancel')}
      />
    );
  }
  if (uiState.showIdeRestartPrompt) {
    return <IdeTrustChangeDialog reason={uiState.ideTrustRestartReason} />;
  }
  // 【補足】`uiState.currentIDE!` の `!` は非 null アサーション（TypeScript に「null ではない」と伝えるだけで実行時チェックはない）。
  // shouldShowIdePrompt が true のときは currentIDE が設定済みである前提。
  if (uiState.shouldShowIdePrompt) {
    return (
      <IdeIntegrationNudge
        ide={uiState.currentIDE!}
        onComplete={uiActions.handleIdePromptComplete}
      />
    );
  }
  if (uiState.shouldShowCommandMigrationNudge) {
    return (
      <CommandFormatMigrationNudge
        tomlFiles={uiState.commandMigrationTomlFiles}
        onComplete={uiActions.handleCommandMigrationComplete}
      />
    );
  }
  if (uiState.isFolderTrustDialogOpen) {
    return (
      <FolderTrustDialog
        onSelect={uiActions.handleFolderTrustSelect}
        isRestarting={uiState.isRestarting}
      />
    );
  }
  if (uiState.isMcpApprovalDialogOpen && uiState.currentMcpApproval) {
    return (
      <MCPServerApprovalDialog
        serverName={uiState.currentMcpApproval.name}
        summary={uiState.currentMcpApproval.summary}
        source={uiState.currentMcpApproval.source}
        pendingServers={uiState.pendingMcpApprovals}
        remaining={uiState.mcpApprovalRemaining}
        onSelect={uiActions.handleMcpApprovalSelect}
      />
    );
  }
  if (uiState.isProjectHooksApprovalDialogOpen && uiState.pendingProjectHooks) {
    return (
      <ProjectHooksApprovalDialog
        lines={uiState.pendingProjectHooks.lines}
        terminalWidth={terminalWidth}
        availableTerminalHeight={listDialogHeight}
        onSelect={uiActions.handleProjectHooksApprovalSelect}
      />
    );
  }
  if (uiState.shellConfirmationRequest) {
    return (
      <ShellConfirmationDialog
        request={uiState.shellConfirmationRequest}
        availableTerminalHeight={constrainedDialogHeight}
        contentWidth={mainAreaWidth}
      />
    );
  }
  // 【補足】allowHistoryScroll が指定された確認要求は高さを制限しない（長い内容を履歴側でスクロールして読めるように）。
  if (uiState.confirmationRequest) {
    return (
      <ConsentPrompt
        prompt={uiState.confirmationRequest.prompt}
        onConfirm={uiState.confirmationRequest.onConfirm}
        dismissOnEscape
        terminalWidth={terminalWidth}
        availableTerminalHeight={
          uiState.confirmationRequest.allowHistoryScroll
            ? undefined
            : constrainedDialogHeight
        }
      />
    );
  }
  // Extension install/update requests (consent, setting input, plugin choice)
  // are rendered inside the ExtensionsManagerDialog when it is open, so the
  // dialog keeps its tab/list state instead of being unmounted.
  //
  // 日本語
  // 拡張機能のインストール/更新要求（同意・設定入力・プラグイン選択）は、ExtensionsManagerDialog が
  // 開いている間はそのダイアログの中で描画する。こうすることでダイアログがアンマウントされず、
  // タブやリストの状態が保たれる。
  // 【補足】要求はキュー（配列）で、先頭の 1 件だけを表示する。処理されると次の要求が表示される。
  if (
    uiState.confirmUpdateExtensionRequests.length > 0 &&
    !uiState.isExtensionsManagerDialogOpen
  ) {
    const request = uiState.confirmUpdateExtensionRequests[0];
    return (
      <ConsentPrompt
        prompt={request.prompt}
        onConfirm={request.onConfirm}
        terminalWidth={terminalWidth}
        availableTerminalHeight={constrainedDialogHeight}
      />
    );
  }
  if (uiState.providerUpdateRequest) {
    // Keyed per prompt so a queued prompt opens on its default choice
    // instead of the row highlighted in the previous one.
    // プロンプトごとに key を変えることで、キューに積まれた次のプロンプトが、前のプロンプトで
    // ハイライトされていた行ではなく自身の既定の選択肢で開くようにする。
    // 【補足】React は key が変わると別コンポーネントとして作り直す（内部 state がリセットされる）。
    return (
      <ProviderUpdatePrompt
        key={uiState.providerUpdateRequest.id}
        entries={uiState.providerUpdateRequest.entries}
        onConfirm={uiState.providerUpdateRequest.onConfirm}
      />
    );
  }
  if (
    uiState.settingInputRequests.length > 0 &&
    !uiState.isExtensionsManagerDialogOpen
  ) {
    const request = uiState.settingInputRequests[0];
    // Use settingName as key to force re-mount when switching between different settings
    // 別の設定項目に切り替わったときに強制的に再マウントするため、settingName を key に使う
    return (
      <SettingInputPrompt
        key={request.settingName}
        settingName={request.settingName}
        settingDescription={request.settingDescription}
        sensitive={request.sensitive}
        onSubmit={request.onSubmit}
        onCancel={request.onCancel}
        terminalWidth={terminalWidth}
      />
    );
  }
  if (
    uiState.pluginChoiceRequests.length > 0 &&
    !uiState.isExtensionsManagerDialogOpen
  ) {
    const request = uiState.pluginChoiceRequests[0];
    return (
      <PluginChoicePrompt
        key={request.marketplaceName}
        marketplaceName={request.marketplaceName}
        plugins={request.plugins}
        onSelect={request.onSelect}
        onCancel={request.onCancel}
        terminalWidth={terminalWidth}
      />
    );
  }
  if (uiState.isThemeDialogOpen) {
    return (
      <Box flexDirection="column">
        {uiState.themeError && (
          <Box marginBottom={1}>
            <Text color={theme.status.error}>{uiState.themeError}</Text>
          </Box>
        )}
        <ThemeDialog
          onSelect={uiActions.handleThemeSelect}
          onHighlight={uiActions.handleThemeHighlight}
          settings={settings}
          availableTerminalHeight={constrainedDialogHeight}
          terminalWidth={mainAreaWidth}
        />
      </Box>
    );
  }
  if (uiState.isEditorDialogOpen) {
    return (
      <Box flexDirection="column">
        {uiState.editorError && (
          <Box marginBottom={1}>
            <Text color={theme.status.error}>{uiState.editorError}</Text>
          </Box>
        )}
        <EditorSettingsDialog
          onSelect={uiActions.handleEditorSelect}
          settings={settings}
          onExit={uiActions.exitEditorDialog}
        />
      </Box>
    );
  }
  if (uiState.isModelDialogOpen) {
    return (
      <ModelDialog
        onClose={uiActions.closeModelDialog}
        isFastModelMode={uiState.isFastModelMode}
        isAdvisorModelMode={uiState.isAdvisorModelMode}
        isVoiceModelMode={uiState.isVoiceModelMode}
        isVisionModelMode={uiState.isVisionModelMode}
        isCompactionModelMode={uiState.isCompactionModelMode}
        isImageModelMode={uiState.isImageModelMode}
        persistScope={uiState.modelDialogPersistScope}
        availableTerminalHeight={listDialogHeight}
      />
    );
  }
  // 【補足】設定ダイアログで一部の項目（テーマ、エディター、fast/vision モデル）が選ばれたときは、
  // 専用ダイアログに切り替える。それ以外は設定ダイアログを閉じる。
  // 再起動が必要な設定変更時は process.exit(0) で終了する（自動再起動用の終了コード RELAUNCH_EXIT_CODE=42 ではなく 0 なので、
  // 再起動はユーザーが手動で行う想定と思われる【推測】）。
  if (uiState.isSettingsDialogOpen) {
    return (
      <Box flexDirection="column">
        <SettingsDialog
          settings={settings}
          onSelect={(settingName) => {
            if (settingName === 'ui.theme') {
              uiActions.openThemeDialog();
              return;
            }
            if (settingName === 'general.preferredEditor') {
              uiActions.openEditorDialog();
              return;
            }
            if (settingName === 'fastModel') {
              uiActions.openModelDialog({ fastModelMode: true });
              return;
            }
            if (settingName === 'visionModel') {
              uiActions.openModelDialog({ visionModelMode: true });
              return;
            }
            uiActions.closeSettingsDialog();
          }}
          onRestartRequest={() => process.exit(0)}
          availableTerminalHeight={listDialogHeight}
          width={mainAreaWidth}
          config={config}
        />
      </Box>
    );
  }
  if (uiState.isStatusLineDialogOpen) {
    return (
      <StatusLineDialog
        settings={settings}
        config={config}
        uiState={uiState}
        addItem={addItem}
        onSaved={uiActions.notifyStatusLineSettingsChanged}
        onClose={uiActions.closeStatusLineDialog}
        availableTerminalHeight={listDialogHeight}
      />
    );
  }
  if (uiState.isMemoryDialogOpen) {
    return <MemoryDialog onClose={uiActions.closeMemoryDialog} />;
  }
  if (uiState.isHelpDialogOpen) {
    return (
      <Help
        commands={uiState.slashCommands}
        width={mainAreaWidth}
        activeTab={uiState.activeHelpTab}
        onTabChange={uiActions.setHelpTab}
        onClose={uiActions.closeHelpDialog}
        isInteractive
      />
    );
  }
  if (uiState.isApprovalModeDialogOpen) {
    const currentMode = config.getApprovalMode();
    return (
      <Box flexDirection="column">
        <ApprovalModeDialog
          settings={settings}
          currentMode={currentMode}
          onSelect={uiActions.handleApprovalModeSelect}
          availableTerminalHeight={constrainedDialogHeight}
        />
      </Box>
    );
  }
  if (uiState.isEffortDialogOpen) {
    return (
      <Box flexDirection="column">
        <EffortDialog
          currentEffort={config.getReasoningEffort()}
          efforts={getReasoningEffortsForConfig(config)}
          onSelect={uiActions.handleEffortSelect}
        />
      </Box>
    );
  }
  if (uiState.isOutputStyleDialogOpen) {
    return (
      <Box flexDirection="column">
        <OutputStyleDialog
          currentStyleName={config.getOutputStyle()?.name}
          styles={uiState.outputStyleChoices}
          onSelect={uiActions.handleOutputStyleSelect}
        />
      </Box>
    );
  }
  // 【補足】Arena は複数モデルに同じタスクを並行実行させて比較する機能。
  // activeArenaDialog の値（'start' | 'status' | 'stop' | 'select'）でどの画面を出すかを決める。
  // status/select は ArenaManager が無ければ何も返さず、後続の判定に進む（フォールスルー）。
  if (uiState.activeArenaDialog === 'start') {
    return (
      <ArenaStartDialog
        onClose={() => uiActions.closeArenaDialog()}
        onConfirm={(models) => uiActions.handleArenaModelsSelected?.(models)}
      />
    );
  }
  if (uiState.activeArenaDialog === 'status') {
    const arenaManager = config.getArenaManager();
    if (arenaManager) {
      return (
        <ArenaStatusDialog
          manager={arenaManager}
          closeArenaDialog={uiActions.closeArenaDialog}
          width={mainAreaWidth}
        />
      );
    }
  }
  if (uiState.activeArenaDialog === 'stop') {
    return (
      <ArenaStopDialog
        config={config}
        addItem={addItem}
        closeArenaDialog={uiActions.closeArenaDialog}
      />
    );
  }
  if (uiState.activeArenaDialog === 'select') {
    const arenaManager = config.getArenaManager();
    if (arenaManager) {
      return (
        <ArenaSelectDialog
          manager={arenaManager}
          config={config}
          addItem={addItem}
          closeArenaDialog={uiActions.closeArenaDialog}
        />
      );
    }
  }

  if (uiState.auth.isAuthDialogOpen || uiState.auth.authError) {
    return (
      <Box flexDirection="column">
        <AuthDialog />
      </Box>
    );
  }

  // 【補足】認証処理中の進行表示。OpenAI 互換（USE_OPENAI）で外部認証の状態があればその進行表示を、
  // Qwen OAuth ならデバイス認可フロー（ブラウザで URL を開いてコードを承認する方式）の進行表示を出す。
  // キャンセル/タイムアウト時は認証状態を Updating に戻して認証ダイアログを再表示させる。
  if (uiState.auth.isAuthenticating) {
    if (
      uiState.auth.pendingAuthType === AuthType.USE_OPENAI &&
      uiState.auth.externalAuthState
    ) {
      return (
        <ExternalAuthProgress
          title={uiState.auth.externalAuthState.title}
          message={uiState.auth.externalAuthState.message}
          detail={uiState.auth.externalAuthState.detail}
          onCancel={() => {
            uiActions.auth.cancelAuthentication();
            uiActions.auth.setAuthState(AuthState.Updating);
          }}
        />
      );
    }

    // OpenAI authentication now handled through AuthDialog with coding-plan/custom sub-modes
    // Qwen OAuth remains as a separate flow
    // OpenAI 系の認証は現在、coding-plan / custom のサブモードを持つ AuthDialog で扱う。
    // Qwen OAuth は引き続き別フローとして扱う。
    if (uiState.auth.pendingAuthType === AuthType.QWEN_OAUTH) {
      return (
        <QwenOAuthProgress
          deviceAuth={uiState.auth.qwenAuthState.deviceAuth || undefined}
          authStatus={uiState.auth.qwenAuthState.authStatus}
          authMessage={uiState.auth.qwenAuthState.authMessage}
          onTimeout={() => {
            uiActions.auth.onAuthError('Qwen OAuth authentication timed out.');
            uiActions.auth.cancelAuthentication();
            uiActions.auth.setAuthState(AuthState.Updating);
          }}
          onCancel={() => {
            uiActions.auth.cancelAuthentication();
            uiActions.auth.setAuthState(AuthState.Updating);
          }}
        />
      );
    }
  }
  if (uiState.isTrustDialogOpen) {
    return (
      <TrustDialog onExit={uiActions.closeTrustDialog} addItem={addItem} />
    );
  }

  if (uiState.isPermissionsDialogOpen) {
    return <PermissionsDialog onExit={uiActions.closePermissionsDialog} />;
  }

  if (uiState.isSubagentCreateDialogOpen) {
    return (
      <AgentCreationWizard
        onClose={uiActions.closeSubagentCreateDialog}
        config={config}
      />
    );
  }

  if (uiState.isAgentsManagerDialogOpen) {
    return (
      <AgentsManagerDialog
        onClose={uiActions.closeAgentsManagerDialog}
        config={config}
      />
    );
  }

  if (uiState.isSkillsManagerDialogOpen) {
    return (
      <SkillsManagerDialog
        settings={settings}
        config={config}
        addItem={addItem}
        onClose={uiActions.closeSkillsManagerDialog}
        reloadCommands={uiActions.reloadCommands}
        setInputBuffer={uiActions.setInputBuffer}
        availableTerminalHeight={constrainedDialogHeight}
      />
    );
  }

  if (uiState.isExtensionsManagerDialogOpen) {
    return (
      <ExtensionsManagerDialog
        onClose={uiActions.closeExtensionsManagerDialog}
        config={config}
      />
    );
  }
  if (uiState.isHooksDialogOpen) {
    return <HooksManagementDialog onClose={uiActions.closeHooksDialog} />;
  }
  if (uiState.isStatsDialogOpen) {
    return (
      <StatsDialog onClose={uiActions.closeStatsDialog} width={mainAreaWidth} />
    );
  }
  if (uiState.isMcpDialogOpen) {
    return <MCPManagementDialog onClose={uiActions.closeMcpDialog} />;
  }

  if (uiState.isResumeDialogOpen) {
    return (
      <SessionPicker
        sessionService={config.getSessionService()}
        currentBranch={uiState.branchName}
        onSelect={uiActions.handleResume}
        onCancel={uiActions.closeResumeDialog}
        initialSessions={uiState.resumeMatchedSessions}
        enablePreview
      />
    );
  }

  // 【補足】削除ダイアログでは複数選択を許可し、現在のセッションは削除できないよう disabledIds で無効化する。
  if (uiState.isDeleteDialogOpen) {
    const currentSessionId = config.getSessionId();
    return (
      <SessionPicker
        sessionService={config.getSessionService()}
        currentBranch={uiState.branchName}
        onSelect={uiActions.handleDelete}
        onCancel={uiActions.closeDeleteDialog}
        title={t('Delete Session')}
        enableMultiSelect
        onConfirmMulti={uiActions.handleDeleteMany}
        disabledIds={currentSessionId ? [currentSessionId] : undefined}
      />
    );
  }

  if (uiState.isRewindSelectorOpen) {
    return (
      <RewindSelector
        history={uiState.history}
        onRewind={uiActions.handleRewindConfirm}
        onCancel={uiActions.closeRewindSelector}
        fileCheckpointingEnabled={config.getFileCheckpointingEnabled()}
        fileHistoryService={config.getFileHistoryService()}
      />
    );
  }

  if (uiState.isDiffDialogOpen) {
    return (
      <DiffDialog
        history={uiState.history}
        cwd={config.getWorkingDir() || config.getProjectRoot()}
        fileHistoryService={config.getFileHistoryService()}
        fileCheckpointingEnabled={config.getFileCheckpointingEnabled()}
        onClose={uiActions.closeDiffDialog}
      />
    );
  }

  if (uiState.isSkillReviewDialogOpen && uiState.skillReviewPending) {
    return (
      <SkillReviewDialog
        key={uiState.skillReviewPending.taskId}
        skills={uiState.skillReviewPending.skills}
        onAccept={uiActions.acceptPendingSkill}
        onReject={uiActions.rejectPendingSkill}
        onClose={uiActions.closeSkillReviewDialog}
        onDismiss={uiActions.dismissSkillReviewDialog}
      />
    );
  }

  // Background tasks dialog — lowest priority so other dialogs
  // (permissions, trust prompts, auth, etc.) always take precedence. The
  // dialog is part of the shared dialogsVisible machinery (see
  // AppContainer) so its visibility mutes the composer and the global
  // Ctrl+C / Esc handlers route through `closeAnyOpenDialog`.
  //
  // 日本語
  // バックグラウンドタスクのダイアログ — 最低優先度。他のダイアログ（権限、信頼確認、認証など）が
  // 常に優先される。このダイアログは共通の dialogsVisible の仕組み（AppContainer を参照）の一部なので、
  // 表示中は入力欄（composer）が無効化され、グローバルな Ctrl+C / Esc ハンドラーは
  // `closeAnyOpenDialog` を経由して処理される。
  if (bgTasksDialogOpen) {
    return (
      <BackgroundTasksDialog
        availableTerminalHeight={listDialogHeight}
        terminalWidth={mainAreaWidth}
      />
    );
  }

  return null;
};
