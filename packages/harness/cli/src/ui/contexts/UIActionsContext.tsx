/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext } from 'react';
import { type FolderTrustChoice } from '../components/FolderTrustDialog.js';
import { type McpApprovalResult } from '../components/McpServerApprovalDialog.js';
import { type ExternalImportApprovalResult } from '../components/ExternalImportApprovalDialog.js';
import { type PeerInboundApprovalResult } from '../components/PeerInboundApprovalDialog.js';
import {
  type EditorType,
  type AgentDefinition,
  type HookRegistryEntry,
  type PastedContent,
  type ConfigLoadError,
} from '@qwen-code/core';
import { type LoadableSettingScope } from '../../config/settings.js';
import type { SessionInfo } from '../../utils/sessionUtils.js';
import type { SessionBrowserOpenOptions } from '../hooks/useSessionBrowser.js';
import type { SkillDisplayInfo } from '../components/SkillBrowser.js';
import type { SourceTabKey } from '../components/AgentBrowser.js';
import type { SessionGateState } from '../sessionGate.js';

// 【補足】このファイルの役割: TUI 全体で使う「UI 操作（アクション）関数」の一覧を型として定義し、Context で配る。
// 実装はすべて ui/AppContainer.tsx にあり、そこで UIActionsContext.Provider に渡される。
// 子コンポーネントは useUIActions() で取り出して呼ぶ（例: ダイアログの閉じるボタン → closeThemeDialog()）。
// 状態（読み取り専用の値）は UIStateContext.tsx、操作（関数）はこのファイル、と分けているので、
// 操作だけ使うコンポーネントは状態の変化で再描画されにくい（関数の参照が安定している限り）。
// 主なグループ:
// - open*/close*/handle*Select: 各種ダイアログ・ブラウザー画面（テーマ、エディター、エージェント、MCP、フック、スキル、プラグイン等）の開閉と選択結果
// - handleFolderTrustSelect / handleMcpApproval / handle*Approval: フォルダー信頼や MCP サーバー等の承認ダイアログの結果
// - handleFinalSubmit / addMessage / popAllMessages / sendQueuedNow: プロンプトの送信とメッセージキューの操作
// - view*Session: メイン会話とサブエージェント・ワークフローのセッション表示の切り替え
// - onHint*: ヒント入力モード（実行中のエージェントに追加指示を送る入力）の操作【推測】
export interface UIActions {
  handleThemeSelect: (
    themeName: string,
    scope: LoadableSettingScope,
  ) => Promise<void>;
  closeThemeDialog: () => void;
  handleThemeHighlight: (themeName: string | undefined) => void;
  onSessionGateStateChange: (state: SessionGateState) => void;
  handleEditorSelect: (
    editorType: EditorType | undefined,
    scope: LoadableSettingScope,
  ) => void;
  exitEditorDialog: () => void;
  closeSettingsDialog: () => void;
  openAgentConfigDialog: (name: string, definition: AgentDefinition) => void;
  closeAgentConfigDialog: () => void;
  openAgentBrowser: () => void;
  closeAgentBrowser: () => void;
  setAgentBrowserActiveTab: (tab: SourceTabKey) => void;
  openMcpBrowser: () => void;
  closeMcpBrowser: () => void;
  openHookBrowser: () => void;
  closeHookBrowser: () => void;
  openHookConfigDialog: (hookEntry: HookRegistryEntry) => void;
  closeHookConfigDialog: () => void;
  openSkillBrowser: () => void;
  closeSkillBrowser: () => void;
  openSkillDetailView: (skill: SkillDisplayInfo) => void;
  closeSkillDetailView: () => void;
  openConfigErrorDetail: (error: ConfigLoadError, label: string) => void;
  closeConfigErrorDetail: () => void;
  openWorktreeExitDialog: () => void;
  closeWorktreeExitDialog: (choice: 'keep' | 'remove', message: string) => void;
  openPluginBrowser: (args?: string) => void;
  closePluginBrowser: () => void;
  setShellModeActive: (value: boolean) => void;
  handleFolderTrustSelect: (choice: FolderTrustChoice) => void;
  handleMcpApproval: (results: McpApprovalResult[]) => void;
  handleExternalImportApproval: (result: ExternalImportApprovalResult) => void;
  handlePeerInboundApproval: (result: PeerInboundApprovalResult) => void;
  setConstrainHeight: (value: boolean) => void;
  onEscapePromptChange: (show: boolean) => void;
  requestRender: () => void;
  // 【補足】入力欄で Enter を押したときの最終的な送信処理。value は送信テキスト、imagePastedContents は貼り付け画像、
  // preExpansionText は展開（@ファイル参照やスラッシュコマンドの置換など）前の元テキスト【推測】。
  // `import('../commands/types.js').SlashCommandSource` はインライン import 型で、ファイル先頭に import を書かずに型だけ参照する書き方。
  handleFinalSubmit: (
    value: string,
    imagePastedContents?: Record<number, PastedContent>,
    preExpansionText?: string,
    slashCommandSource?: import('../commands/types.js').SlashCommandSource,
    suppressWorkflowKeyword?: boolean,
  ) => Promise<void>;
  handleClearScreen: () => void;
  openSessionBrowser: (options?: SessionBrowserOpenOptions) => void;
  closeSessionBrowser: () => void;
  openRewindDialog: () => void;
  handleResumeSession: (session: SessionInfo) => Promise<void>;
  handleDeleteSession: (session: SessionInfo) => Promise<void>;
  setQueueErrorMessage: (message: string | null) => void;
  addMessage: (
    message: string,
    options?: {
      pastedContents?: Record<number, PastedContent>;
      preExpansionText?: string;
      suppressWorkflowKeyword?: boolean;
    },
  ) => void;
  popAllMessages: () => string | undefined;
  /**
   * Interrupt the running model turn so the queued user prompts are sent as
   * the next turn. No-op when the queue holds no user prompt.
   */
  // 実行中のモデルのターンを中断し、キュー内のユーザープロンプトを次のターンで送る。
  // キューにユーザープロンプトがなければ何もしない。
  sendQueuedNow: () => void;
  setShortcutsHelpVisible: (visible: boolean) => void;
  setCleanUiDetailsVisible: (visible: boolean) => void;
  toggleCleanUiDetailsVisible: () => void;
  revealCleanUiDetailsTemporarily: (durationMs?: number) => void;
  handleWarning: (message: string) => void;
  openBackgroundTaskList: () => boolean;
  viewAgentSession: (taskId: string) => void;
  viewWorkflowSessions: () => void;
  viewWorkflowSession: (taskId: string) => void;
  viewMainSession: () => void;
  onHintInput: (char: string) => void;
  onHintBackspace: () => void;
  onHintClear: () => void;
  onHintSubmit: (hint: string) => void;
  handleRestart: () => void;
  getPreferredEditor: () => EditorType | undefined;
  runAgent: (name: string, query: string) => void;
  setInputText: (text: string) => void;
}

export const UIActionsContext = createContext<UIActions | null>(null);

export const useUIActions = () => {
  const context = useContext(UIActionsContext);
  if (!context) {
    throw new Error('useUIActions must be used within a UIActionsProvider');
  }
  return context;
};
