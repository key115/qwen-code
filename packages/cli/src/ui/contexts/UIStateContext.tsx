/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 対話 UI 全体の「状態」スナップショット UIState の型定義と、それを配る Context。
// 会話履歴、各ダイアログの開閉フラグ、ストリーミング状態、入力バッファ、承認待ちリクエスト、
// 端末サイズ、トークン集計など、画面描画に必要な状態がここに集約されている。
// - 値の生成と Provider: ui/AppContainer.tsx が多数の useState/フックの結果を uiState にまとめ、
//   <UIStateContext.Provider value={uiState}> で配る（操作側は UIActionsContext.tsx）。
// - 利用側: ui/App.tsx、レイアウト、Composer、各ダイアログなどが useUIState() で参照する。
// 【補足】react 以外の import はすべて型のみ（`import type` または `import { type X }`）。実行時の JS には残らず、
// 循環参照や不要なモジュール評価を避けられる（Java の import と違い、値と型の import を区別する）。

import { createContext, useContext } from 'react';
import type {
  HistoryItem,
  HistoryItemBtw,
  ThoughtSummary,
  ShellConfirmationRequest,
  ConfirmationRequest,
  HistoryItemWithoutId,
  StreamingState,
  SettingInputRequest,
  PluginChoiceRequest,
} from '../types.js';
import type { TodoItem } from '../components/TodoDisplay.js';
import type { AuthUiState } from '../auth/useAuth.js';
import type { CommandContext, SlashCommand } from '../commands/types.js';
import type { RecentSlashCommands } from '../hooks/useSlashCompletion.js';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import type {
  IdeContext,
  ApprovalMode,
  IdeInfo,
  OutputStyleDefinition,
  SessionListItem,
} from '@qwen-code/qwen-code-core';
import type { DOMElement } from 'ink';
import type { SessionStatsState } from '../contexts/SessionContext.js';
import type { PendingMcpServer } from '../hooks/useMcpApproval.js';
import type { PendingProjectHooks } from '../hooks/use-project-hooks-approval.js';
import type { ExtensionUpdateState } from '../state/extensions.js';
import type { UpdateObject } from '../utils/updateCheck.js';

import { type UseHistoryManagerReturn } from '../hooks/useHistoryManager.js';
import { type HelpTab } from './UIActionsContext.js';
import { type RestartReason } from '../hooks/useIdeTrustListener.js';
import { type ProviderUpdateRequest } from '../hooks/useProviderUpdates.js';
import { type ArenaDialogType } from '../hooks/useArenaCommand.js';
import type { MicrophonePermission } from '../hooks/use-voice-input.js';
import type { StatusLinePresetConfig } from '../statusLinePresets.js';
import type { StartupIdeConnectionStatus } from '../../utils/events.js';

// 【補足】自動生成されたスキル（auto-skills）のうち、ユーザーの確認待ちのもの 1 件分の表示用データ。
export interface PendingSkillView {
  name: string;
  description: string;
  /** Absolute path of the staged SKILL.md, for inline preview / open-in-editor. （一時配置（staged）された SKILL.md の絶対パス。インラインプレビューやエディタで開く際に使う。） */
  stagedManifestPath: string;
}

export interface UIState {
  history: HistoryItem[];
  historyManager: UseHistoryManagerReturn;
  isThemeDialogOpen: boolean;
  themeError: string | null;
  auth: AuthUiState;
  isConfigInitialized: boolean;
  editorError: string | null;
  isEditorDialogOpen: boolean;
  debugMessage: string;
  quittingMessages: HistoryItem[] | null;
  isSettingsDialogOpen: boolean;
  isStatusLineDialogOpen: boolean;
  statusLineSettingsVersion?: number;
  statusLineConfigOverride?: StatusLinePresetConfig;
  isMemoryDialogOpen: boolean;
  isSkillReviewDialogOpen: boolean;
  /** Pending auto-skills awaiting confirmation, plus their owning task id. （確認待ちの自動スキル群と、それらを生成したタスクの ID。） */
  skillReviewPending: { taskId: string; skills: PendingSkillView[] } | null;
  isModelDialogOpen: boolean;
  isFastModelMode: boolean;
  isAdvisorModelMode: boolean;
  isVoiceModelMode: boolean;
  isVisionModelMode: boolean;
  isCompactionModelMode: boolean;
  isImageModelMode: boolean;
  modelDialogPersistScope: 'workspace' | 'user' | undefined;
  isTrustDialogOpen: boolean;
  activeArenaDialog: ArenaDialogType;
  isPermissionsDialogOpen: boolean;
  isApprovalModeDialogOpen: boolean;
  isEffortDialogOpen: boolean;
  isOutputStyleDialogOpen: boolean;
  outputStyleChoices: readonly OutputStyleDefinition[];
  isResumeDialogOpen: boolean;
  resumeMatchedSessions: SessionListItem[] | undefined;
  isDeleteDialogOpen: boolean;
  isHelpDialogOpen: boolean;
  activeHelpTab: HelpTab;
  slashCommands: readonly SlashCommand[];
  recentSlashCommands: RecentSlashCommands;
  pendingSlashCommandHistoryItems: HistoryItemWithoutId[];
  commandContext: CommandContext;
  shellConfirmationRequest: ShellConfirmationRequest | null;
  confirmationRequest: ConfirmationRequest | null;
  confirmUpdateExtensionRequests: ConfirmationRequest[];
  providerUpdateRequest: ProviderUpdateRequest | undefined;
  settingInputRequests: SettingInputRequest[];
  pluginChoiceRequests: PluginChoiceRequest[];
  memoryFileCount: number;
  streamingState: StreamingState;
  commandCancellationBlocked: boolean;
  initError: string | null;
  pendingLlmHistoryItems: HistoryItemWithoutId[];
  thought: ThoughtSummary | null;
  shellModeActive: boolean;
  userMessages: string[];
  buffer: TextBuffer;
  inputWidth: number;
  suggestionsWidth: number;
  isInputActive: boolean;
  shouldShowIdePrompt: boolean;
  shouldShowCommandMigrationNudge: boolean;
  commandMigrationTomlFiles: string[];
  isFolderTrustDialogOpen: boolean;
  isMcpApprovalDialogOpen: boolean;
  currentMcpApproval: PendingMcpServer | undefined;
  pendingMcpApprovals: PendingMcpServer[];
  mcpApprovalRemaining: number;
  isProjectHooksApprovalDialogOpen: boolean;
  pendingProjectHooks: PendingProjectHooks | undefined;
  isTrustedFolder: boolean | undefined;
  constrainHeight: boolean;
  ideContextState: IdeContext | undefined;
  showToolDescriptions: boolean;
  ctrlCPressedOnce: boolean;
  ctrlDPressedOnce: boolean;
  showEscapePrompt: boolean;
  elapsedTime: number;
  currentLoadingPhrase: string | undefined;
  historyRemountKey: number;
  messageQueue: string[];
  showAutoAcceptIndicator: ApprovalMode;
  // Quota-related state
  // クォータ（利用枠）関連の状態
  // 【注意: 実装との差異】この見出しの直後のフィールド（currentModel、contextFileNames、
  // 端末サイズ関連など）は実質的にクォータとは無関係で、見出しは過去の名残と思われる【推測】。
  currentModel: string;
  contextFileNames: string[];
  availableTerminalHeight: number | undefined;
  useTerminalBuffer: boolean;
  /** Whether the VP scrollbar is shown (auto-hides while idle). （VP モードのスクロールバーを表示するか（操作が無いと自動で隠れる）。） */
  showScrollbar?: boolean;
  mainAreaWidth: number;
  staticAreaMaxItemHeight: number;
  staticExtraHeight: number;
  dialogsVisible: boolean;
  pendingHistoryItems: HistoryItemWithoutId[];
  stickyTodos: TodoItem[] | null;
  btwItem: HistoryItemBtw | null;
  setBtwItem: (item: HistoryItemBtw | null) => void;
  cancelBtw: () => void;
  nightly: boolean;
  branchName: string | undefined;
  /**
   * Active worktree session (from the `<sessionId>.worktree.json` sidecar).
   * Set when `enter_worktree` has been called, cleared when `exit_worktree`
   * removes the sidecar. Used by the Footer to display the worktree
   * indicator and by WorktreeExitDialog to know what to operate on.
   *
   * 日本語
   * 有効な worktree セッション（`<sessionId>.worktree.json` サイドカーファイルから読む）。
   * `enter_worktree` が呼ばれたときに設定され、`exit_worktree` がサイドカーを削除するとクリアされる。
   * Footer が worktree インジケーターを表示するため、また WorktreeExitDialog が
   * 操作対象を知るために使う。
   */
  activeWorktree: {
    slug: string;
    branch: string;
    path: string;
    originalCwd: string;
    originalBranch: string;
    originalHeadCommit: string;
    worktreeBase?: string;
  } | null;
  /** Visibility of WorktreeExitDialog (only shown when activeWorktree != null). （WorktreeExitDialog の表示状態（activeWorktree != null のときのみ表示）。） */
  showWorktreeExitDialog: boolean;
  /**
   * P7-trigger: true while the current turn was steered toward the Workflow
   * tool by the `workflow` keyword. Drives the Footer `workflow active`
   * indicator; cleared when the turn returns to idle.
   *
   * 日本語
   * P7 トリガー: 現在のターンが `workflow` キーワードによって Workflow ツールへ誘導されている間 true。
   * Footer の `workflow active` インジケーターを駆動し、ターンがアイドルに戻るとクリアされる。
   */
  workflowKeywordActive: boolean;
  pendingPastes?: Map<string, string>;
  sessionStats: SessionStatsState;
  terminalWidth: number;
  terminalHeight: number;
  // 【補足】MutableRefObject は useRef() の戻り値の型。.current を書き換えても再レンダリングされない
  // 可変の入れ物（Ink の DOM 要素の参照や、前回警告したマイク権限の記録などに使う）。
  mainControlsRef: React.MutableRefObject<DOMElement | null>;
  voiceMicWarnedStatusRef: React.MutableRefObject<MicrophonePermission | null>;
  currentIDE: IdeInfo | null;
  startupIdeConnectionStatus: StartupIdeConnectionStatus;
  updateInfo: UpdateObject | null;
  showIdeRestartPrompt: boolean;
  ideTrustRestartReason: RestartReason;
  isRestarting: boolean;
  extensionsUpdateState: Map<string, ExtensionUpdateState>;
  activePtyId: number | undefined;
  embeddedShellFocused: boolean;
  // Welcome back dialog
  // 「おかえりなさい」ダイアログ（前回セッションの続きから始めるか）
  showWelcomeBackDialog: boolean;
  welcomeBackInfo: {
    hasHistory: boolean;
    lastPrompt?: string;
  } | null;
  welcomeBackChoice: 'continue' | 'restart' | null;
  // Subagent dialogs
  // サブエージェント関連のダイアログ
  isSubagentCreateDialogOpen: boolean;
  isAgentsManagerDialogOpen: boolean;
  // Skills manager dialog (`/skills`)
  // スキル管理ダイアログ（`/skills`）
  isSkillsManagerDialogOpen: boolean;
  // Extensions manager dialog
  // 拡張機能（extensions）管理ダイアログ
  isExtensionsManagerDialogOpen: boolean;
  // MCP dialog
  // MCP（Model Context Protocol）サーバー管理ダイアログ
  isMcpDialogOpen: boolean;
  // Hooks dialog
  // フック（hooks）ダイアログ
  isHooksDialogOpen: boolean;
  isStatsDialogOpen: boolean;
  // Feedback dialog
  // フィードバックダイアログ
  isFeedbackDialogOpen: boolean;
  // Per-task token tracking
  // タスク（1 回のユーザー依頼）単位のトークン集計
  taskStartTokens: number;
  taskStartStreamingChars: number;
  responseCandidateTokens: number;
  // Real-time token display: ref to streaming output char length (polled, not state)
  // リアルタイムのトークン表示用: ストリーミング出力の文字数を保持する ref（state ではなく定期的に読み取る）
  // 【補足】state にするとチャンク受信のたびに全体が再レンダリングされるため、ref に置いてポーリングしている。
  streamingResponseLengthRef: React.RefObject<number>;
  // True = receiving content (↓), false = waiting for API response (↑)
  // true = コンテンツ受信中（↓）、false = API 応答待ち（↑）
  isReceivingContent: boolean;
  // Session custom name (set via /rename)
  // セッションのカスタム名（/rename で設定）
  sessionName: string | null;
  setSessionName: (name: string | null) => void;
  // Prompt suggestion
  // 次に入力するプロンプトの提案（入力欄のプレースホルダに表示される）
  promptSuggestion: string | null;
  /**
   * Abort in-flight suggestion generation/speculation; intentionally preserves
   * `promptSuggestion` so the placeholder can restore it when the buffer is
   * emptied again.
   *
   * 日本語
   * 実行中の提案生成／投機的実行（speculation）を中断する。意図的に `promptSuggestion` は保持したままにし、
   * 入力バッファが再び空になったときにプレースホルダとして復元できるようにしている。
   */
  abortPromptSuggestion: () => void;
  // Rewind selector
  // 巻き戻し（rewind）先の選択画面
  isRewindSelectorOpen: boolean;
  rewindEscPending: boolean;
  // Diff dialog
  // 差分（diff）表示ダイアログ
  isDiffDialogOpen: boolean;
}

// 【補足】既定値は null。Provider 外で useUIState() を呼ぶと例外になる。
export const UIStateContext = createContext<UIState | null>(null);

export const useUIState = () => {
  const context = useContext(UIStateContext);
  if (!context) {
    throw new Error('useUIState must be used within a UIStateProvider');
  }
  return context;
};
