/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「いま画面に出すべきダイアログ」を 1 つだけ選んで描画する振り分け役。
// UIState（contexts/UIStateContext.tsx）の各種フラグ（isThemeDialogOpen など）を上から順に調べ、
// 最初に該当したダイアログを返す。if の並び順がそのまま優先順位になる
// （例: 管理者設定の変更通知 > worktree 終了 > フォルダ信頼 > MCP 承認 > … > ピアからの受信承認）。
// 呼び出し元は components/MainControls.tsx（uiState.dialogsVisible が true のとき入力欄の代わりに表示）。
// ダイアログの開閉・結果の処理は UIActions（contexts/UIActionsContext.tsx）のコールバックが担う。
import { Box, Text } from 'ink';
import { FolderTrustDialog } from './FolderTrustDialog.js';
import { ConsentPrompt } from './ConsentPrompt.js';
import { ThemeDialog } from './ThemeDialog.js';
import { SettingsDialogPanel } from './SettingsDialogPanel.js';
import { EditorSettingsDialog } from './EditorSettingsDialog.js';
import { SessionBrowser } from './SessionBrowser.js';
import { theme } from '../semantic-colors.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { useUIActions } from '../contexts/UIActionsContext.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { useSettings } from '../contexts/SettingsContext.js';
import { AdminSettingsChangedDialog } from './AdminSettingsChangedDialog.js';
import { AgentDetailView } from './AgentDetailView.js';
import { AgentBrowser } from './AgentBrowser.js';
import { McpBrowser } from './McpBrowser.js';
import { McpServerApprovalDialog } from './McpServerApprovalDialog.js';
import { ExternalImportApprovalDialog } from './ExternalImportApprovalDialog.js';
import { PeerInboundApprovalDialog } from './PeerInboundApprovalDialog.js';
import { HooksBrowser } from './HooksBrowser.js';
import { HookDetailView } from './HookDetailView.js';
import { SkillBrowser } from './SkillBrowser.js';
import { SkillDetailView } from './SkillDetailView.js';
import { ConfigErrorDetailView } from './shared/ConfigErrorDetailView.js';
import { PluginBrowser } from './PluginBrowser/PluginSettings.js';
import { WorktreeExitDialog } from './WorktreeExitDialog.js';
import { useRegisterKeyboardContext } from '../contexts/KeyboardContextRegistry.js';

interface DialogManagerProps {
  terminalWidth: number;
}

// Props for DialogManager
// DialogManager に渡すプロパティ。
export const DialogManager = ({ terminalWidth }: DialogManagerProps) => {
  const config = useConfig();
  const settings = useSettings();

  const uiState = useUIState();
  const uiActions = useUIActions();
  const {
    constrainHeight,
    terminalHeight,
    staticExtraHeight,
    terminalWidth: uiTerminalWidth,
  } = uiState;

  // ─── Keyboard Context Registration (Phase 1) ───
  // Compute whether any dialog is open (mirrors the if/else chain below).
  // キーボードコンテキストの登録（第1段階）。
  // 下の分岐と同じ条件を使い、いずれかのダイアログが開いているかを判定する。
  const isDialogOpen = !!(
    uiState.adminSettingsChanged ||
    uiState.isFolderTrustDialogOpen ||
    uiState.commandConfirmationRequest ||
    uiState.authConsentRequest ||
    uiState.confirmUpdateExtensionRequests.length > 0 ||
    uiState.isThemeDialogOpen ||
    uiState.isSettingsDialogOpen ||
    uiState.isHookConfigDialogOpen ||
    uiState.isEditorDialogOpen ||
    uiState.isSessionBrowserOpen ||
    uiState.isAgentBrowserOpen ||
    uiState.isAgentConfigDialogOpen ||
    uiState.isMcpBrowserOpen ||
    uiState.isHookBrowserOpen ||
    uiState.isSkillBrowserOpen ||
    uiState.isSkillDetailViewOpen ||
    uiState.isConfigErrorDetailOpen ||
    uiState.isWorktreeExitDialogOpen ||
    uiState.isPluginBrowserOpen ||
    uiState.peerInboundApprovalRequest
  );
  // 【補足】ダイアログ表示中は 'Dialog' キーボードコンテキストを有効にし、キー入力がチャット入力欄ではなく
  // ダイアログ側のハンドラーに届くようにする（contexts/KeyboardContextRegistry.tsx）。
  // 【注意: 実装との差異】上の判定には isMcpApprovalDialogOpen / isExternalImportApprovalOpen が含まれておらず、
  // 下の分岐と完全には一致していない（この 2 つが単独で開いている場合、'Dialog' コンテキストは登録されない）。
  useRegisterKeyboardContext('Dialog', isDialogOpen);

  if (uiState.adminSettingsChanged) {
    return <AdminSettingsChangedDialog />;
  }
  // 【補足】worktree 設定が取れない場合は表示せず、次の分岐へ進む（フラグが立っていても何も出さない）。
  if (uiState.isWorktreeExitDialogOpen) {
    const worktreeSettings = config?.getWorktreeSettings();
    if (worktreeSettings) {
      return (
        <WorktreeExitDialog
          worktreeSettings={worktreeSettings}
          onDone={uiActions.closeWorktreeExitDialog}
        />
      );
    }
  }
  if (uiState.isFolderTrustDialogOpen) {
    return (
      <FolderTrustDialog
        onSelect={uiActions.handleFolderTrustSelect}
        discoveryResults={uiState.folderDiscoveryResults}
      />
    );
  }
  if (
    uiState.isMcpApprovalDialogOpen &&
    Object.keys(uiState.pendingProjectMcpServers).length > 0
  ) {
    return (
      <McpServerApprovalDialog
        pendingServers={uiState.pendingProjectMcpServers}
        onComplete={uiActions.handleMcpApproval}
      />
    );
  }
  if (
    uiState.isExternalImportApprovalOpen &&
    uiState.pendingExternalImports.length > 0
  ) {
    return (
      <ExternalImportApprovalDialog
        pendingImports={uiState.pendingExternalImports}
        onComplete={uiActions.handleExternalImportApproval}
      />
    );
  }
  // commandConfirmationRequest and authConsentRequest are kept separate
  // to avoid focus deadlocks and state race conditions between the
  // synchronous command loop and the asynchronous auth flow.
  // 同期的なコマンドループと非同期の認証処理の間で、フォーカスが戻らなくなったり状態が競合したりしないよう、commandConfirmationRequest と authConsentRequest を別々に保持する。
  if (uiState.commandConfirmationRequest) {
    return (
      <ConsentPrompt
        prompt={uiState.commandConfirmationRequest.prompt}
        onConfirm={uiState.commandConfirmationRequest.onConfirm}
        onCancel={uiState.commandConfirmationRequest.onCancel}
        showCancelOption={uiState.commandConfirmationRequest.showCancelOption}
        hideTitle={uiState.commandConfirmationRequest.hideTitle}
        confirmLabel={uiState.commandConfirmationRequest.confirmLabel}
        cancelLabel={uiState.commandConfirmationRequest.cancelLabel}
        terminalWidth={terminalWidth}
      />
    );
  }
  if (uiState.authConsentRequest) {
    return (
      <ConsentPrompt
        prompt={uiState.authConsentRequest.prompt}
        onConfirm={uiState.authConsentRequest.onConfirm}
        showCancelOption={uiState.authConsentRequest.showCancelOption}
        hideTitle={uiState.authConsentRequest.hideTitle}
        confirmLabel={uiState.authConsentRequest.confirmLabel}
        cancelLabel={uiState.authConsentRequest.cancelLabel}
        terminalWidth={terminalWidth}
      />
    );
  }
  // 【補足】拡張機能の更新確認は複数たまり得るキュー。先頭の 1 件だけを表示し、回答すると次が出る。
  if (uiState.confirmUpdateExtensionRequests.length > 0) {
    const request = uiState.confirmUpdateExtensionRequests[0];
    return (
      <ConsentPrompt
        prompt={request.prompt}
        onConfirm={request.onConfirm}
        onCancel={request.onCancel}
        showCancelOption={request.showCancelOption}
        hideTitle={request.hideTitle}
        confirmLabel={request.confirmLabel}
        cancelLabel={request.cancelLabel}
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
          onCancel={uiActions.closeThemeDialog}
          onHighlight={uiActions.handleThemeHighlight}
          settings={settings}
          // 【補足】高さ制限モードのときは、画面高さから固定表示部分を引いた残りをテーマ一覧のプレビューに使う。
          availableTerminalHeight={
            constrainHeight ? terminalHeight - staticExtraHeight : undefined
          }
          terminalWidth={uiTerminalWidth}
        />
      </Box>
    );
  }
  if (uiState.isSettingsDialogOpen) {
    return <SettingsDialogPanel onClose={uiActions.closeSettingsDialog} />;
  }
  if (
    uiState.isAgentConfigDialogOpen &&
    uiState.selectedAgentName &&
    uiState.selectedAgentDefinition
  ) {
    return (
      <AgentDetailView
        agentName={uiState.selectedAgentName}
        description={uiState.selectedAgentDefinition.description ?? ''}
        definition={uiState.selectedAgentDefinition}
        filePath={uiState.selectedAgentDefinition.metadata?.filePath}
        source={uiState.selectedAgentDefinition.metadata?.source}
        config={config}
        settings={settings}
        onClose={uiActions.closeAgentConfigDialog}
        onSave={async () => {
          // Reload agent registry to pick up changes
          // エージェントのレジストリを読み直して変更を反映する。
          const agentRegistry = config?.getAgentRegistry();
          if (agentRegistry) {
            await agentRegistry.reload();
          }
        }}
        onRunAgent={(name: string, query: string) => {
          uiActions.runAgent(name, query);
        }}
      />
    );
  }
  if (uiState.isHookConfigDialogOpen && uiState.selectedHookEntry) {
    return (
      <HookDetailView
        hookEntry={uiState.selectedHookEntry}
        config={config}
        settings={settings}
        onClose={uiActions.closeHookConfigDialog}
        onSave={uiActions.closeHookConfigDialog}
      />
    );
  }
  if (uiState.isSkillDetailViewOpen && uiState.selectedSkillInfo) {
    // Look up any tolerated-load warning for this skill (e.g. YAML fallback)
    // YAML の代替読み込みなど、読み込みは成功したものの警告が付いた場合に、そのスキルの警告を探す。
    const skillWarning = config
      ?.getSkillManager()
      ?.getLoadErrors()
      ?.find(
        (e) =>
          e.severity === 'warning' &&
          e.name === uiState.selectedSkillInfo?.name,
      );
    return (
      <SkillDetailView
        skill={uiState.selectedSkillInfo}
        config={config}
        settings={settings}
        onClose={uiActions.closeSkillDetailView}
        onSave={async () => {
          await config?.reloadSkills();
        }}
        loadWarning={skillWarning}
      />
    );
  }
  if (uiState.isConfigErrorDetailOpen && uiState.selectedConfigError) {
    return (
      <ConfigErrorDetailView
        error={uiState.selectedConfigError}
        configLabel={uiState.configErrorLabel ?? 'config'}
        onClose={uiActions.closeConfigErrorDetail}
      />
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
  if (uiState.isSessionBrowserOpen) {
    return (
      <SessionBrowser
        config={config}
        currentGitBranch={uiState.branchName}
        initialSearchQuery={uiState.sessionBrowserInitialSearchQuery}
        onResumeSession={uiActions.handleResumeSession}
        onDeleteSession={uiActions.handleDeleteSession}
        onExit={uiActions.closeSessionBrowser}
      />
    );
  }

  if (uiState.isAgentBrowserOpen) {
    return (
      <AgentBrowser
        config={config}
        settings={settings}
        activeSourceTab={uiState.agentBrowserActiveTab}
        onSourceTabChange={uiActions.setAgentBrowserActiveTab}
        onOpenConfig={(name, definition) => {
          uiActions.openAgentConfigDialog(name, definition);
        }}
        // 【補足】「新規作成」はダイアログを閉じたうえで、作成依頼のプロンプトを通常のチャット入力として
        // モデルに送る（handleFinalSubmit）。エージェント/スキル/MCP/フックの各ブラウザーで共通のパターン。
        onCreateAgent={(prompt) => {
          uiActions.closeAgentBrowser();
          uiActions.closeAgentConfigDialog();
          void uiActions.handleFinalSubmit(prompt);
        }}
        onExit={uiActions.closeAgentBrowser}
      />
    );
  }

  if (uiState.isSkillBrowserOpen) {
    return (
      <SkillBrowser
        config={config}
        settings={settings}
        onOpenConfig={(skill) => {
          uiActions.openSkillDetailView(skill);
        }}
        onCreateSkill={(prompt) => {
          uiActions.closeSkillBrowser();
          uiActions.closeSkillDetailView();
          void uiActions.handleFinalSubmit(prompt);
        }}
        onExit={uiActions.closeSkillBrowser}
      />
    );
  }

  if (uiState.isPluginBrowserOpen) {
    return (
      <PluginBrowser
        config={config}
        settings={settings}
        args={uiState.pluginBrowserArgs}
        errors={config?.getPluginErrors() ?? []}
        onExit={uiActions.closePluginBrowser}
      />
    );
  }

  if (uiState.isMcpBrowserOpen) {
    return (
      <McpBrowser
        config={config}
        settings={settings}
        onCreateMcpServer={(prompt) => {
          uiActions.closeMcpBrowser();
          void uiActions.handleFinalSubmit(prompt);
        }}
        onExit={uiActions.closeMcpBrowser}
      />
    );
  }

  if (uiState.isHookBrowserOpen) {
    return (
      <HooksBrowser
        config={config}
        settings={settings}
        allHooksDisabled={settings.merged.disableAllHooks === true}
        onOpenConfig={(hookEntry) => {
          uiActions.openHookConfigDialog(hookEntry);
        }}
        onCreateHook={(prompt) => {
          uiActions.closeHookBrowser();
          uiActions.closeHookConfigDialog();
          void uiActions.handleFinalSubmit(prompt);
        }}
        onExit={uiActions.closeHookBrowser}
      />
    );
  }

  // Last of every branch, because inbound peer traffic is the only thing here
  // the user did not ask for: it waits behind anything they opened themselves
  // rather than displacing a prompt they are mid-answer on. The hook declines to
  // take the question at all while another surface owns the screen, so a message
  // that would render nowhere stays queued for `/peers` instead.
  // 受信したピアのメッセージだけはユーザーが自分で開いていないため、全分岐の最後に置く。
  // 回答中の確認画面を置き換えず、その操作が終わるのを待つ。
  // 別の画面が表示を占有しているときはフックも要求を引き取らず、表示先のないメッセージは /peers で確認できるようキューに残す。
  if (uiState.peerInboundApprovalRequest) {
    return (
      <PeerInboundApprovalDialog
        request={uiState.peerInboundApprovalRequest}
        onComplete={uiActions.handlePeerInboundApproval}
      />
    );
  }

  return null;
};
