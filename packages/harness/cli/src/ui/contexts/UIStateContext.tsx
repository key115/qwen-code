/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext } from 'react';
import type {
  HistoryItem,
  ConfirmationRequest,
  HistoryItemWithoutId,
  StreamingState,
  ActiveHook,
  ModelQueueProps,
} from '../types.js';
import type { CommandContext, SlashCommand } from '../commands/types.js';

import type {
  PermissionMode,
  AgentDefinition,
  FolderDiscoveryResults,
  HookRegistryEntry,
  MCPServerConfig,
  BlockedExternalImport,
  ConfigLoadError,
  ReasoningEffortLevel,
  CompressionProgressStage,
  UnifiedTask,
  WorkflowUnifiedTask,
} from '@qwen-code/core';
import { type TransientMessageType } from '../../utils/events.js';
import type { DOMElement } from 'ink';
import type { SessionStatsState } from './SessionContext.js';
import type { ExtensionUpdateState } from '../state/extensions.js';
import type { UpdateObject } from '../utils/updateCheck.js';

import { type UseHistoryManagerReturn } from '../hooks/useHistoryManager.js';
import type { TerminalBackgroundColor } from '../utils/terminalCapabilityManager.js';
import type { SkillDisplayInfo } from '../components/SkillBrowser.js';
import type { PeerInboundApprovalRequestState } from '../components/PeerInboundApprovalDialog.js';
import type { SourceTabKey } from '../components/AgentBrowser.js';

// 【補足】このファイルの役割: TUI 全体の表示状態をひとまとめにした巨大な型 UIState と、それを配る Context を定義する。
// 値は ui/AppContainer.tsx で多数のフックの結果から組み立てられ、UIStateContext.Provider で配られる。
// 子コンポーネントは useUIState() で読む（例: components/toast.ts、components/views/CommandsList.tsx）。
// 注意点: UIState のどれか 1 つでも変わると、useUIState() を使う全コンポーネントが再描画される。
// そのため、ストリーミング中に高頻度で変わる値は PendingHistoryContext.tsx に分離されている。
// 操作関数は UIActionsContext.tsx 側に定義されている。

// 【補足】サイドのセッション一覧（rail）で何を選択対象にしているか。現在は 'workflows' のみ。
export type SessionRailSelectionMode = 'workflows';

// 【補足】会話画面の表示モード。'prompt' は通常の入力画面、'transcript' は履歴全文を見る画面（Ctrl+O で切り替え）【推測】。
export type ConversationScreen = 'prompt' | 'transcript';

// 【補足】モデルが提案した「次にやれそうな操作」の候補一覧。promptId でどの応答に対する提案かを識別する。
export interface ModelNextActionSuggestions {
  id: number;
  promptId: string;
  items: readonly string[];
}

// 【補足】会話履歴の圧縮（compression: コンテキストウィンドウ節約のため古い履歴を要約する処理）の進捗表示用データ。
export interface CompressionProgressView {
  stage: CompressionProgressStage;
  label: string;
  /** Phase progress for display only; never derived from token usage. */
  // 表示専用の段階別進捗。
  // トークン使用量から算出することはない。
  percent: number;
  tone: 'active' | 'warning';
}

export interface UIState {
  // 【補足】history は確定済みの会話履歴（画面に表示するメッセージ列）、historyManager はその追加・更新用 API。
  history: HistoryItem[];
  historyManager: UseHistoryManagerReturn;
  mcpAuthNotice: string | null;
  // 【補足】以下 is*Open / selected* の多くは、各ダイアログが開いているかと、そこで選択中の対象。
  isThemeDialogOpen: boolean;
  themeError: string | null;
  isConfigInitialized: boolean;
  /** The product session gate is showing its own UI in the controls area. */
  // 製品のセッション開始条件を確認する専用 UI が操作領域に出ている。
  sessionGateVisible: boolean;
  editorError: string | null;
  isEditorDialogOpen: boolean;
  corgiMode: boolean;
  debugMessage: string;
  quittingMessages: HistoryItem[] | null;
  isSettingsDialogOpen: boolean;
  isSessionBrowserOpen: boolean;
  sessionBrowserInitialSearchQuery?: string;
  isAgentConfigDialogOpen: boolean;
  isAgentBrowserOpen: boolean;
  agentBrowserActiveTab: SourceTabKey;
  isMcpBrowserOpen: boolean;
  selectedAgentName?: string;
  selectedAgentDefinition?: AgentDefinition;
  isHookBrowserOpen: boolean;
  isHookConfigDialogOpen: boolean;
  selectedHookEntry?: HookRegistryEntry;
  isSkillBrowserOpen: boolean;
  isSkillDetailViewOpen: boolean;
  selectedSkillInfo?: SkillDisplayInfo;
  isConfigErrorDetailOpen: boolean;
  selectedConfigError?: ConfigLoadError;
  configErrorLabel?: string;
  isWorktreeExitDialogOpen: boolean;
  isPluginBrowserOpen: boolean;
  pluginBrowserArgs?: string;
  // 【補足】登録済みのスラッシュコマンド一覧（読み込み前は undefined）と、コマンド実行に関わる状態・確認要求。
  slashCommands: readonly SlashCommand[] | undefined;
  pendingSlashCommandHistoryItems: HistoryItemWithoutId[];
  commandContext: CommandContext;
  commandConfirmationRequest: ConfirmationRequest | null;
  authConsentRequest: ConfirmationRequest | null;
  confirmUpdateExtensionRequests: ConfirmationRequest[];
  memoryMdFileCount: number;
  streamingState: StreamingState;
  /** True while a model-owned turn is active, including tool execution. */
  // ツール実行中を含め、モデルが担当するターンの進行中は true。
  isModelTurnActive: boolean;
  /** True while a local command provides an explicit progress message. */
  // ローカルコマンドが明示的な進捗メッセージを示している間は true。
  isCommandProgressActive: boolean;
  compressionProgress: CompressionProgressView | null;
  modelNextActionSuggestions: ModelNextActionSuggestions | null;
  /** Whether the editor is mounted, including command/session transitions. */
  // コマンドやセッションの切り替え中も含め、エディターがマウントされているかを示す。
  isInputVisible: boolean;
  /** Whether pending stashed input may be restored. */
  // 一時退避中の入力を復元してよいかを示す。
  isInputActive: boolean;
  /** Sanitized custom session title for the prompt border label; undefined when unnamed. */
  // プロンプトの枠ラベルに使う、表示用に整えたカスタムセッション名。
  // 未命名なら undefined。
  sessionName: string | undefined;
  isResuming: boolean;
  // 【補足】ここからは起動時の安全確認系: フォルダーを信頼するか、プロジェクト固有の MCP サーバーや
  // 外部ファイルの取り込み、他エージェントからの受信（peer inbound）を許可するかのダイアログ状態。
  isFolderTrustDialogOpen: boolean;
  folderDiscoveryResults: FolderDiscoveryResults | null;
  isMcpApprovalDialogOpen: boolean;
  pendingProjectMcpServers: Record<string, MCPServerConfig>;
  isExternalImportApprovalOpen: boolean;
  pendingExternalImports: readonly BlockedExternalImport[];
  peerInboundApprovalRequest: PeerInboundApprovalRequestState | null;
  isTrustedFolder: boolean | undefined;
  constrainHeight: boolean;
  showErrorDetails: boolean;
  renderMarkdown: boolean;
  // 【補足】Ctrl+C / Ctrl+D を 1 回押した状態か（もう一度押すと終了）。components/toast.ts の案内表示に使われる。
  ctrlCPressedOnce: boolean;
  ctrlDPressedOnce: boolean;
  shortcutsHelpVisible: boolean;
  cleanUiDetailsVisible: boolean;
  elapsedTime: number;
  // 【補足】待機中にスピナー横へ出す文言（ヒントや constants/wittyPhrases.ts のジョーク）。
  currentLoadingPhrase: string | undefined;
  currentTip: string | undefined;
  currentWittyPhrase: string | undefined;
  conversationKey: number;
  conversationScreen: ConversationScreen;
  activeHooks: ActiveHook[];
  messageQueue: string[];
  queueErrorMessage: string | null;
  // 【補足】現在の権限モード（ツール実行を毎回確認するか、自動承認するか、計画モードか等）の表示用。
  showPermissionModeIndicator: PermissionMode;
  allowPlanMode: boolean;
  /**
   * Whether startup supplied a SessionUiBinding for this UI.
   * Ordinary local TUI uses its existing path without this binding.
   * Existing input and queue guards follow the binding path.
   */
  // 起動時にこの UI 用の SessionUiBinding が渡されたかを示す。
  // 通常のローカル TUI はバインディングなしの既存経路を使う。
  // バインディングを使う経路には、既存の入力と待ち行列のチェックが適用される。
  hasSessionBinding: boolean;
  currentModel: string;
  currentReasoningEffort?: ReasoningEffortLevel;
  currentContextWindow?: number;
  contextFileNames: string[];
  errorCount: number;
  // 【補足】以下はレイアウト計算用の寸法（端末の利用可能な高さ、操作領域の高さ、メイン領域の幅など）。
  availableTerminalHeight: number | undefined;
  stableControlsHeight: number;
  mainAreaWidth: number;
  staticAreaMaxItemHeight: number;
  staticExtraHeight: number;
  dialogsVisible: boolean;
  /** True when some pending tool call is awaiting approval. */
  // 保留中のツール呼び出しのいずれかが承認待ちなら true。
  hasPendingToolConfirmation: boolean;
  /** Foreground model-capacity queue phase shown by StatusRow. */
  // StatusRow が表示する、フォアグラウンドでのモデル処理枠の待機段階。
  activeModelQueue: ModelQueueProps | null;
  nightly: boolean;
  branchName: string | undefined;
  sessionStats: SessionStatsState;
  terminalWidth: number;
  terminalHeight: number;
  mainControlsRef: (node: DOMElement | null) => void;
  // NOTE: This is for performance profiling only.
  // パフォーマンス計測専用。
  rootUiRef: React.MutableRefObject<DOMElement | null>;
  updateInfo: UpdateObject | null;
  extensionsUpdateState: Map<string, ExtensionUpdateState>;
  activeShellId: number | undefined;
  showDebugProfiler: boolean;
  showFullTodos: boolean;
  customDialog: React.ReactNode | null;
  fullScreenDialog: React.ReactNode | null;
  terminalBackgroundColor: TerminalBackgroundColor;
  settingsNonce: number;
  // 【補足】バックグラウンドタスク（サブエージェント・ワークフロー・シェル等）の一覧と、現在表示中のタスク ID。
  unifiedTasks: UnifiedTask[];
  workflowHistoryTasks?: WorkflowUnifiedTask[];
  unifiedRunningCount: number;
  viewedAgentTaskId?: string;
  sessionRailSelectionMode?: SessionRailSelectionMode;
  viewedWorkflowTaskId?: string;
  adminSettingsChanged: boolean;
  showIsExpandableHint: boolean;
  hintMode: boolean;
  hintBuffer: string;
  // 【補足】一時的に表示するメッセージ（警告・成功・ヒント）。components/toast.ts がトーストとして表示する。
  transientMessage: {
    text: string;
    type: TransientMessageType;
  } | null;
}

export const UIStateContext = createContext<UIState | null>(null);

export const useUIState = () => {
  const context = useContext(UIStateContext);
  if (!context) {
    throw new Error('useUIState must be used within a UIStateProvider');
  }
  return context;
};
