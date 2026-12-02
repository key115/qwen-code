/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 対話 UI 全体で使う「操作（コールバック関数）」の一覧 UIActions を定義し、
// React Context で配る。ダイアログの開閉、テーマ/モデル/承認モード選択、プロンプト送信、
// セッション再開・分岐・削除など、画面上のあらゆるユーザー操作の入口がここに集約されている。
// - 実装と Provider: ui/AppContainer.tsx が各ハンドラを useCallback で作り、uiActions として
//   <UIActionsContext.Provider value={uiActions}> で配る（状態側は UIStateContext.tsx）。
// - 利用側: 各ダイアログやコンポーネントが useUIActions() で取り出して呼ぶ。
// 状態（UIState）と操作（UIActions）を分けることで、操作だけを使うコンポーネントが
// 状態変化のたびに再レンダリングされるのを避ける設計。
import type { HumanPromptInput } from '@qwen-code/qwen-code-core/core/workflow-intent.js';
import type React from 'react';
import { createContext, useContext } from 'react';
import { type Key } from '../hooks/useKeypress.js';
import { type IdeIntegrationNudgeResult } from '../IdeIntegrationNudge.js';
import { type CommandMigrationNudgeResult } from '../CommandFormatMigrationNudge.js';
import { type FolderTrustChoice } from '../components/FolderTrustDialog.js';
import { type McpApprovalChoice } from '../components/mcp/MCPServerApprovalDialog.js';
import { type ProjectHooksApprovalChoice } from '../components/hooks/ProjectHooksApprovalDialog.js';
import {
  type EditorType,
  type ApprovalMode,
  type ReasoningEffort,
} from '@qwen-code/qwen-code-core';
import { type SettingScope } from '../../config/settings.js';
import type { AuthController } from '../auth/useAuth.js';
import type { HistoryItem } from '../types.js';
import type { RestoreOption } from '../components/RewindSelector.js';
import { type ArenaDialogType } from '../hooks/useArenaCommand.js';
import type { StatusLinePresetConfig } from '../statusLinePresets.js';

// 【補足】/help ダイアログのタブ種別（一般 / コマンド / カスタムコマンド）。
export type HelpTab = 'general' | 'commands' | 'custom-commands';

export interface UIActions {
  openThemeDialog: () => void;
  openEditorDialog: () => void;
  openMemoryDialog: () => void;
  dismissSkillReviewDialog: () => void;
  closeSkillReviewDialog: () => void;
  acceptPendingSkill: (skillName: string) => void;
  rejectPendingSkill: (skillName: string) => void;
  handleThemeSelect: (
    themeName: string | undefined,
    scope: SettingScope,
  ) => void;
  handleThemeHighlight: (themeName: string | undefined) => void;
  handleApprovalModeSelect: (
    mode: ApprovalMode | undefined,
    scope: SettingScope,
  ) => void;
  handleEffortSelect: (effort: ReasoningEffort | undefined) => void;
  handleOutputStyleSelect: (styleName: string | undefined) => void;
  auth: AuthController['actions'];
  handleEditorSelect: (
    editorType: EditorType | undefined,
    scope: SettingScope,
  ) => void;
  exitEditorDialog: () => void;
  closeSettingsDialog: () => void;
  closeStatusLineDialog: () => void;
  notifyStatusLineSettingsChanged: (config: StatusLinePresetConfig) => void;
  closeMemoryDialog: () => void;
  closeModelDialog: () => void;
  openModelDialog: (options?: {
    fastModelMode?: boolean;
    advisorModelMode?: boolean;
    voiceModelMode?: boolean;
    visionModelMode?: boolean;
    compactionModelMode?: boolean;
    imageModelMode?: boolean;
  }) => void;
  openArenaDialog: (type: Exclude<ArenaDialogType, null>) => void;
  closeArenaDialog: () => void;
  handleArenaModelsSelected?: (models: string[]) => void;
  closeTrustDialog: () => void;
  closePermissionsDialog: () => void;
  setShellModeActive: (value: boolean) => void;
  vimHandleInput: (key: Key) => boolean;
  handleIdePromptComplete: (result: IdeIntegrationNudgeResult) => void;
  handleCommandMigrationComplete: (result: CommandMigrationNudgeResult) => void;
  handleFolderTrustSelect: (choice: FolderTrustChoice) => void;
  handleMcpApprovalSelect: (choice: McpApprovalChoice) => void;
  handleProjectHooksApprovalSelect: (
    choice: ProjectHooksApprovalChoice,
  ) => void;
  setConstrainHeight: (value: boolean) => void;
  onEscapePromptChange: (show: boolean) => void;
  onTabConsumerChange: (active: boolean) => void;
  refreshStatic: () => void;
  // 【補足】プロンプト送信の最終段。value が送信テキスト。options の deferUntilIdle は即時実行の分岐を通さず
  // 常に待ち行列に積んでアイドル時に送る指定、pasteExpansions は大きな貼り付けのプレースホルダ → 実テキストの対応表。
  handleFinalSubmit: (
    value: string,
    options?: {
      deferUntilIdle?: boolean;
      submittedPrompt?: string;
      displayText?: string;
      humanInput?: HumanPromptInput;
      pasteExpansions?: ReadonlyMap<string, string>;
    },
  ) => void;
  // The composer registers its own submit path (large-paste expansion, epoch
  // bump, stash cleanup) so the vim-mode Enter can run it instead of calling
  // handleFinalSubmit directly.
  // 入力欄（composer）は独自の送信処理（大きな貼り付けの展開、エポック番号の更新、
  // 一時退避（stash）の後片付け）を登録しておき、Vim モードの Enter が
  // handleFinalSubmit を直接呼ぶ代わりにそれを実行できるようにする。
  registerPromptSubmit?: (handler: ((value: string) => void) | null) => void;
  handleRetryLastPrompt: () => void;
  handleClearScreen: () => void;
  setPendingPastes?: React.Dispatch<React.SetStateAction<Map<string, string>>>;
  popAllQueuedMessages: () => string | null;
  invalidateSubmittedPromptProvenance: () => void;
  // Welcome back dialog
  // 「おかえりなさい」ダイアログ（前回セッションの続きから始めるか）
  handleWelcomeBackSelection: (choice: 'continue' | 'restart') => void;
  handleWelcomeBackClose: () => void;
  // Worktree exit dialog
  // Git worktree 終了時のダイアログ（worktree を残す / 削除 / キャンセル）
  handleWorktreeExit: (
    choice: 'keep' | 'remove' | 'cancel',
  ) => void | Promise<void>;
  // Subagent dialogs
  // サブエージェント関連のダイアログ
  closeSubagentCreateDialog: () => void;
  closeAgentsManagerDialog: () => void;
  // Skills manager dialog (`/skills`)
  // スキル管理ダイアログ（`/skills`）
  openSkillsManagerDialog: () => void;
  closeSkillsManagerDialog: () => void;
  // Trigger a CommandService rebuild — dialogs that mutate settings
  // affecting the slash-command surface (e.g. SkillsManagerDialog)
  // call this after `setValue` so `/<skill-name>` and the skills
  // listing reflect the new state without restarting the CLI.
  // CommandService の再構築を起動する。スラッシュコマンドの一覧に影響する設定を変更する
  // ダイアログ（例: SkillsManagerDialog）は `setValue` の後にこれを呼び、
  // CLI を再起動せずに `/<skill-name>` やスキル一覧へ新しい状態を反映させる。
  reloadCommands: () => void | Promise<void>;
  // Replace the chat input buffer's text without submitting. Used by
  // dialogs that want to "pick" something into the prompt and let the
  // user review/edit before sending — e.g. SkillsManagerDialog Enter
  // closes the dialog and drops `/<skill-name>` into the input.
  // チャット入力欄のテキストを、送信せずに置き換える。何かを「選んで」プロンプトに入れ、
  // 送信前にユーザーが確認・編集できるようにしたいダイアログが使う。例: SkillsManagerDialog で
  // Enter を押すとダイアログが閉じ、入力欄に `/<skill-name>` が入る。
  setInputBuffer: (text: string) => void;
  // Extensions manager dialog
  // 拡張機能（extensions）管理ダイアログ
  closeExtensionsManagerDialog: () => void;
  // MCP dialog
  // MCP（Model Context Protocol）サーバー管理ダイアログ
  closeMcpDialog: () => void;
  // Hooks dialog
  // フック（hooks）ダイアログ
  openHooksDialog: () => void;
  // Hooks dialog
  // フック（hooks）ダイアログ
  closeHooksDialog: () => void;
  closeStatsDialog: () => void;
  // Resume session dialog
  // セッション再開（resume）ダイアログ
  openResumeDialog: () => void;
  closeResumeDialog: () => void;
  handleResume: (sessionId: string) => Promise<void>;
  // Branch (fork) session
  // セッションの分岐（フォーク）
  handleBranch: (name?: string) => Promise<void>;
  // Delete session dialog
  // セッション削除ダイアログ
  openDeleteDialog: () => void;
  closeDeleteDialog: () => void;
  handleDelete: (sessionId: string) => void;
  handleDeleteMany: (sessionIds: string[]) => void;
  // Help dialog
  // ヘルプダイアログ
  openHelpDialog: () => void;
  closeHelpDialog: () => void;
  setHelpTab: (tab: HelpTab) => void;
  // Feedback dialog
  // フィードバックダイアログ
  openFeedbackDialog: () => void;
  closeFeedbackDialog: () => void;
  temporaryCloseFeedbackDialog: () => void;
  submitFeedback: (rating: number) => void;
  // Rewind selector
  // 巻き戻し（rewind）先の選択画面。会話やファイル変更を過去の時点に戻す
  openRewindSelector: () => void;
  closeRewindSelector: () => void;
  handleRewindConfirm: (userItem: HistoryItem, option: RestoreOption) => void;
  // Diff dialog
  // 差分（diff）表示ダイアログ
  openDiffDialog: () => void;
  closeDiffDialog: () => void;
}

// 【補足】既定値は null。Provider 外で useUIActions() を呼ぶと例外になる。
// 名前付きフィールドの末尾に `?` があるもの（handleArenaModelsSelected など）は任意（実装されない場合あり）。
export const UIActionsContext = createContext<UIActions | null>(null);

export const useUIActions = () => {
  const context = useContext(UIActionsContext);
  if (!context) {
    throw new Error('useUIActions must be used within a UIActionsProvider');
  }
  return context;
};
