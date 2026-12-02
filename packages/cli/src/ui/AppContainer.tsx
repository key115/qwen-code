/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 対話モード（TUI）のルートとなる React コンポーネント AppContainer を定義する。
// 【補足】packages/cli/src/ui/startInteractiveUI.tsx が Ink の render() で <AppContainer> を描画する（起動元は packages/cli/src/llm.tsx）。
// 【補足】ここに会話履歴・入力バッファ・LLM ストリーミング（useLlmStream）・スラッシュコマンド処理・各種ダイアログの開閉状態・
// 【補足】キー入力処理・MCP ツール反映・ピア（他セッション）メッセージング・ワークツリー復元などの状態と副作用が集約されている。
// 【補足】集約した状態は UIStateContext（読み取り用の値）と UIActionsContext（操作用の関数）として子孫へ配られ、
// 【補足】実際の画面は App.tsx → layouts/DefaultAppLayout.tsx → MainContent / Composer / DialogManager などが描画する。
// 【補足】Java で言えば「巨大な画面コントローラー」に近い。React のフック（useState/useEffect/useCallback/useMemo/useRef）は
// 【補足】関数コンポーネントが再描画（再実行）されるたびに呼ばれる。useRef は再描画をまたいで値を保持する箱（再描画を起こさない）、
// 【補足】useEffect は描画後に実行される副作用で、依存配列（deps）の値が変わったときだけ再実行される。
// 【補足】このファイル先頭の export 関数群（isInputActiveForState 等）はテスト（AppContainer.test.tsx）から直接検証するために切り出されたもの。
import {
  useMemo,
  useState,
  useCallback,
  useEffect,
  useRef,
  useLayoutEffect,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import { type DOMElement, measureElement } from 'ink';
import { prepareFileWatchersForProcessExit } from '@qwen-code/qwen-code-core/utils/file-watcher-cleanup.js';
import { App } from './App.js';
import { AppContext } from './contexts/AppContext.js';
import { UIStateContext, type UIState } from './contexts/UIStateContext.js';
import { VirtualViewportContext } from './contexts/VirtualViewportContext.js';
import {
  UIActionsContext,
  type UIActions,
} from './contexts/UIActionsContext.js';
import { ConfigContext } from './contexts/ConfigContext.js';
import type { Part } from '@google/genai';
import {
  type HistoryItem,
  type IndividualToolCallDisplay,
  ToolCallStatus,
  type HistoryItemWithoutId,
} from './types.js';
import type { RestoreOption } from './components/RewindSelector.js';
import { MessageType, StreamingState } from './types.js';
import {
  type EditorType,
  type Config,
  type IdeInfo,
  type IdeContext,
  IdeClient,
  ideContextStore,
  createDebugLogger,
  describeDeliveryStatus,
  describeDropReason,
  PEER_ADMISSION_LIMITS,
  parseHeldExpiry,
  describeHoldCause,
  describePeerInboxFailure,
  flattenPeerLabel,
  getErrorMessage,
  getAllMemoryFilenames,
  ShellExecutionService,
  Storage,
  createInstructionsLoadedCallback,
  parseCron,
  readCronTasks,
  taskHasLegacyCondition,
  SessionEndReason,
  generatePromptSuggestion,
  logPromptSuggestion,
  PromptSuggestionEvent,
  logSpeculation,
  SpeculationEvent,
  resolveWorkflowSizeGuidelineSetting,
  type WorkflowSizeGuidelineSetting,
  startSpeculation,
  acceptSpeculation,
  abortSpeculation,
  type SpeculationState,
  IDLE_SPECULATION,
  ApprovalMode,
  ConditionalRulesRegistry,
  MCPDiscoveryState,
  ToolConfirmationOutcome,
  type WaitingToolCall,
  ToolNames,
  SendMessageType,
  clearWorktreeSession,
  restoreWorktreeContext,
  WorktreeRestoreRefusedError,
  GitWorktreeService,
  readWorktreeSessionMarker,
  isSessionRuntimeActive,
  worktreeBranchForSlug,
  type GoalTurnHost,
} from '@qwen-code/qwen-code-core';
import {
  applyCollapsePolicyAndSummary,
  buildResumedHistoryItems,
  computeResumedPromptCountSeed,
  computeResumedUserTurnCount,
} from './utils/resumeHistoryUtils.js';
import { buildWakeRepaint } from './utils/terminal-resize-reflow.js';
import { loadLowlight } from './utils/lowlightLoader.js';
import {
  getStickyTodos,
  getStickyTodoMaxVisibleItemsForMode,
  getStickyTodosLayoutKey,
  getStickyTodosRenderKey,
} from './utils/todoSnapshot.js';
import type { TodoItem } from './components/TodoDisplay.js';
import { loadHierarchicalMemory } from '../config/config.js';
import {
  profileCheckpoint,
  finalizeStartupProfile,
} from '../utils/startupProfiler.js';
import {
  AppEvent,
  appEvents,
  type StartupIdeConnectionStatus,
} from '../utils/events.js';
import process from 'node:process';

/**
 * Window in which mcp-client-update events are coalesced before the cli calls
 * `setTools()`. Matches Claude Code's `MCP_BATCH_FLUSH_MS` (16 ≈ one 60Hz
 * frame). Smaller windows would refresh the model tool list more often
 * without user benefit; larger windows would let multiple servers settle
 * before the model sees them. 16ms is the sweet spot validated by Claude's
 * production deployment (see design.md § 8.3 + § 3.2 Round 2).
 *
 * 日本語
 * mcp-client-update イベントを、CLI が `setTools()` を呼ぶ前にまとめる（coalesce する）時間窓。
 * Claude Code の `MCP_BATCH_FLUSH_MS`（16ms ≒ 60Hz の 1 フレーム）に合わせている。
 * 窓を小さくするとユーザーに利点がないままモデル向けツール一覧の更新回数が増え、
 * 大きくすると複数サーバーの準備完了を待ってからモデルに見せることになる（反映が遅れる）。
 * 16ms は Claude の本番運用で検証済みの最適値（design.md § 8.3 と § 3.2 Round 2 を参照）。
 * 【補足】下の「PR-A wiring」の useEffect（scheduleFlush）でタイマー間隔として使われる。
 */
const MCP_BATCH_FLUSH_MS = 16;

/**
 * Maximum time we keep the startup profile open waiting for MCP discovery to
 * settle. Slightly longer than the default 30s per-server discovery timeout
 * so a server that times out can still log its `outcome: failed` event into
 * the profile. After this cap the profile file is written regardless.
 *
 * 日本語
 * MCP のツール探索（discovery）が落ち着くまで起動プロファイルを開いたまま待つ最大時間。
 * サーバーごとの既定探索タイムアウト 30 秒より少し長くしてあり、タイムアウトしたサーバーも
 * `outcome: failed` イベントをプロファイルに記録できる。この上限を過ぎるとプロファイルファイルは無条件に書き出される。
 * 【補足】起動プロファイルは ../utils/startupProfiler.js の finalizeStartupProfile() で確定（書き出し）される。
 */
const STARTUP_PROFILE_FINALIZE_CAP_MS = 35_000;
// 【補足】下の import 群が定数宣言の後ろにあるが、ESM の import 宣言は巻き上げ（hoisting）されるので位置に関係なく先に評価される。
import { useHistory } from './hooks/useHistoryManager.js';
import { useMemoryMonitor } from './hooks/useMemoryMonitor.js';
import { useWakeRepaint } from './hooks/use-wake-repaint.js';
import type { MicrophonePermission } from './hooks/use-voice-input.js';
import { useThemeCommand } from './hooks/useThemeCommand.js';
import { useFeedbackDialog } from './hooks/useFeedbackDialog.js';
import { useAuthCommand } from './auth/useAuth.js';
import { useEditorSettings } from './hooks/useEditorSettings.js';
import { usePreferredEditor } from './hooks/usePreferredEditor.js';
import { useSettingsCommand } from './hooks/useSettingsCommand.js';
import {
  isInteractiveTerminal,
  shouldUseVirtualViewport,
} from './utils/terminal-buffer.js';
import { useModelCommand } from './hooks/useModelCommand.js';
import { useArenaCommand } from './hooks/useArenaCommand.js';
import { useApprovalModeCommand } from './hooks/useApprovalModeCommand.js';
import { useEffortCommand } from './hooks/use-effort-command.js';
import { useOutputStyleCommand } from './hooks/use-output-style-command.js';
import { useBranchCommand } from './hooks/useBranchCommand.js';
import { useResumeCommand } from './hooks/useResumeCommand.js';
import { useDeleteCommand } from './hooks/useDeleteCommand.js';
import { useSlashCommandProcessor } from './hooks/slashCommandProcessor.js';
import { getInteractiveModSession } from '../services/interactive-mod-session.js';
import { useModBand } from './hooks/use-mod-band.js';
import { modBandInput } from './utils/mod-band-tree.js';
import { useDoublePress } from './hooks/useDoublePress.js';
import { rewindSession } from './utils/session-rewind.js';
import { isRewindableUserTurn } from './utils/historyMapping.js';
import { waitForGoalRuntime } from './utils/goal-runtime.js';
import { sanitizeTerminalLine } from './utils/textUtils.js';
import {
  useVimModeState,
  useVimModeActions,
} from './contexts/VimModeContext.js';
import { ThoughtExpandedProvider } from './contexts/ThoughtExpandedContext.js';
import { ToolDetailsExpandedProvider } from './contexts/ToolDetailsExpandedContext.js';
import { useTerminalSize } from './hooks/useTerminalSize.js';
import { calculatePromptWidths } from './components/InputPrompt.js';
import { useStdin, useStdout } from 'ink';
import ansiEscapes from 'ansi-escapes';
import * as fs from 'node:fs';
import { basename } from 'node:path';
import {
  formatSessionWindowTitle,
  titleStatusPrefix,
  writeTerminalTitle,
} from './utils/windowTitle.js';
import { clearScreen } from '../utils/stdioHelpers.js';
import { useTextBuffer } from './components/shared/text-buffer.js';
import { useLogger } from './hooks/useLogger.js';
import { useLlmStream, type CancelSubmitInfo } from './hooks/use-llm-stream.js';
import type { TrackedExecutingToolCall } from './hooks/useReactToolScheduler.js';
import { useVim } from './hooks/vim.js';
import {
  CONTEXT_FILES_ANNOUNCEMENT_PREFIX,
  consumesContextAnnouncementLatch,
  isBtwCommand,
  isContextFilesAnnouncement,
  isSlashCommand,
} from './utils/commandUtils.js';
import {
  resolveWorkflowIntent,
  type HumanPromptInput,
} from '@qwen-code/qwen-code-core/core/workflow-intent.js';
import {
  expandPendingPastePlaceholders,
  restorePasteDraft,
} from './utils/paste-placeholders.js';
import { buildWorkflowSizeGuidelineChangePrefix } from './utils/workflow-size-notice.js';
import { parseSlashCommand } from './commands/commands.js';
import { type LoadedSettings, SettingScope } from '../config/settings.js';
import { type InitializationResult } from '../core/initializer.js';
import { ExtensionRefreshState } from '../config/extension-refresh-state.js';
import { useFocus } from './hooks/useFocus.js';
import { useAwaySummary } from './hooks/useAwaySummary.js';
import { useBracketedPaste } from './hooks/useBracketedPaste.js';
import { useKeypress, type Key } from './hooks/useKeypress.js';
import { keyMatchers, Command } from './keyMatchers.js';
import { useLoadingIndicator } from './hooks/useLoadingIndicator.js';
import { useTerminalProgress } from './hooks/useTerminalProgress.js';
import { useProgramStatus } from './hooks/use-program-status.js';
import { useFolderTrust } from './hooks/useFolderTrust.js';
import { useMcpApproval } from './hooks/useMcpApproval.js';
import { useProjectHooksApproval } from './hooks/use-project-hooks-approval.js';
import { useIdeTrustListener } from './hooks/useIdeTrustListener.js';
import { type IdeIntegrationNudgeResult } from './IdeIntegrationNudge.js';
import { type CommandMigrationNudgeResult } from './CommandFormatMigrationNudge.js';
import { useCommandMigration } from './hooks/useCommandMigration.js';
import { migrateTomlCommands } from '../services/command-migration-tool.js';
import { sendNotification } from '../services/notificationService.js';
import { type UpdateObject } from './utils/updateCheck.js';
import { setUpdateHandler } from './handleAutoUpdate.js';
import { registerCleanup, runExitCleanup } from '../utils/cleanup.js';
import { exitCleanly } from '../utils/processUtils.js';
import {
  useMessageQueue,
  type QueuedUserSubmission,
  type UseMessageQueueReturn,
} from './hooks/useMessageQueue.js';
import { useAutoAcceptIndicator } from './hooks/useAutoAcceptIndicator.js';
import { useSessionStats } from './contexts/SessionContext.js';
import { useGitBranchName } from './hooks/useGitBranchName.js';
import { useWorktreeSession } from './hooks/useWorktreeSession.js';
import type { StatusLinePresetConfig } from './statusLinePresets.js';
import {
  useExtensionUpdates,
  useConfirmUpdateRequests,
  useSettingInputRequests,
  usePluginChoiceRequests,
} from './hooks/useExtensionUpdates.js';
import { useProviderUpdates } from './hooks/useProviderUpdates.js';
import { ShellFocusContext } from './contexts/ShellFocusContext.js';
import { ContextMenuProvider } from './context-menu/ContextMenuContext.js';
import {
  RenderModeProvider,
  type RenderMode,
} from './contexts/RenderModeContext.js';
import { TerminalOutputProvider } from './contexts/TerminalOutputContext.js';
import { useAgentViewState } from './contexts/AgentViewContext.js';
import {
  useBackgroundTaskViewState,
  useBackgroundTaskViewActions,
} from './contexts/BackgroundTaskViewContext.js';
import { getLiveAgentPanelLayoutKey } from './components/background-view/liveAgentPanelVisibility.js';
import { t } from '../i18n/index.js';
import { TUI_CHAT_RECORDING_FAILURE_MESSAGE } from '../nonInteractive/chat-recording-failure.js';
import { buildPermissionSuggestions } from '../nonInteractive/permission-suggestions.js';
import { useWelcomeBack } from './hooks/useWelcomeBack.js';
import { useDialogClose } from './hooks/useDialogClose.js';
import { useInitializationAuthError } from './hooks/useInitializationAuthError.js';
import { useSubagentCreateDialog } from './hooks/useSubagentCreateDialog.js';
import { useAgentsManagerDialog } from './hooks/useAgentsManagerDialog.js';
import { useSkillsManagerDialog } from './hooks/useSkillsManagerDialog.js';
import { useExtensionsManagerDialog } from './hooks/useExtensionsManagerDialog.js';
import { useMcpDialog } from './hooks/useMcpDialog.js';
import { useHooksDialog } from './hooks/useHooksDialog.js';
import { useStatsDialog } from './hooks/useStatsDialog.js';
import { useMemoryDialog } from './hooks/useMemoryDialog.js';
import { useAttentionNotifications } from './hooks/useAttentionNotifications.js';
import { getPendingBackgroundApprovals } from './components/background-view/BackgroundTasksPill.js';
import { buildTerminalNotification } from './hooks/useTerminalNotification.js';
import { useContextualTips } from './hooks/useContextualTips.js';
import { getTipHistory } from '../services/tips/index.js';
import { shouldShowBtwTip } from './utils/btw-tip.js';
import { restorePromptStash } from '../services/prompt-stash.js';
import { useRemoteInput } from '../remoteInput/RemoteInputContext.js';
import {
  usePeerInboxFailure,
  usePeerMessaging,
} from '../peerMessaging/PeerMessagingContext.js';
import {
  MAX_ACCEPTED_BACKLOG,
  type PeerMessaging,
} from '../peerMessaging/peer-messaging.js';
import { inboundPolicyScope } from '../peerMessaging/inbound-policy-scope.js';
import { useDualOutput } from '../dualOutput/DualOutputContext.js';
import {
  requestConsentInteractive,
  requestConsentOrFail,
} from '../commands/extensions/consent.js';
import {
  findLastUserItemIndex,
  isSyntheticHistoryItem,
  itemsAfterAreOnlySynthetic,
  realUserPromptTexts,
} from './utils/historyUtils.js';
import {
  MAIN_CONTENT_HEIGHT_RESERVATION,
  STATIC_EXTRA_HEIGHT,
} from './utils/layoutUtils.js';
import { CTRL_EXIT_PROMPT_DURATION_MS } from './utils/platformConstants.js';

// Startup gate for the goal runtime: under session-writer lease contention
// getGoalRuntimeReady() can stay pending forever; bound it so the command
// registry still loads and the TUI stays usable (see waitForGoalRuntime).
//
// 日本語
// goal ランタイムの起動ゲート: セッション書き込みリース（session-writer lease）の競合下では
// getGoalRuntimeReady() が永遠に保留のままになり得る。そこで待ち時間に上限を設け、コマンド
// レジストリが読み込まれて TUI が使える状態を保つ（waitForGoalRuntime を参照）。
const GOAL_RUNTIME_STARTUP_TIMEOUT_MS = 5_000;
const debugLogger = createDebugLogger('APP_CONTAINER');

// 【補足】以下 3 つはレンダリングモード（Markdown を整形表示する 'render' と生テキストの 'raw'）切り替えキーの判定・処理。
// 【補足】Alt+M（key.meta かつ 'm'）もトグルとして扱う。handleRenderModeToggleKey はキーを処理したら true を返す。
export function isRenderModeToggleKey(key: Key): boolean {
  return (
    keyMatchers[Command.TOGGLE_RENDER_MODE](key) ||
    (key.name === 'm' && key.meta && !key.ctrl && !key.paste)
  );
}

export function getNextRenderMode(current: RenderMode): RenderMode {
  return current === 'render' ? 'raw' : 'render';
}

export function handleRenderModeToggleKey(
  key: Key,
  setRenderMode: Dispatch<SetStateAction<RenderMode>>,
): boolean {
  if (!isRenderModeToggleKey(key)) {
    return false;
  }

  setRenderMode(getNextRenderMode);
  return true;
}

// 【補足】保留中（未確定）の履歴項目にツール実行中（Executing）のものがあるかを調べる。
function isToolExecuting(pendingHistoryItems: HistoryItemWithoutId[]) {
  return pendingHistoryItems.some((item) => {
    if (item && item.type === 'tool_group') {
      return item.tools.some(
        (tool) => ToolCallStatus.Executing === tool.status,
      );
    }
    return false;
  });
}

// 【補足】会話履歴の圧縮（compression）が進行中かを調べる。圧縮中は入力をキューに積めるよう入力欄を有効に保つ。
function isCompressionPending(pendingHistoryItems: HistoryItemWithoutId[]) {
  return pendingHistoryItems.some(
    (item) =>
      item.type === MessageType.COMPRESSION && item.compression.isPending,
  );
}

// 【補足】入力欄を有効にしてよいかの判定（純粋関数）。下の isInputActive（useMemo）から呼ばれ、テストからも直接検証される。
// 【補足】設定初期化済み・初期化エラーなし・処理中でない（ただし圧縮待ちは例外）・ストリーミング状態が Idle か Responding のとき true。
// 【補足】引数は分割代入（destructuring）で受け取り、型はインラインのオブジェクト型で指定している（Java の DTO クラスを作らずに済む書き方）。
export function isInputActiveForState({
  isConfigInitialized,
  initError,
  isProcessing,
  hasPendingCompression,
  streamingState,
}: {
  isConfigInitialized: boolean;
  initError: unknown;
  isProcessing: boolean;
  hasPendingCompression: boolean;
  streamingState: StreamingState;
}) {
  return (
    isConfigInitialized &&
    !initError &&
    (!isProcessing || hasPendingCompression) &&
    (streamingState === StreamingState.Idle ||
      streamingState === StreamingState.Responding)
  );
}

// 【補足】キューに溜まった入力（メッセージキュー）を取り出して送信してよいかの判定。
// 【補足】初期化済みかつモデルが待機中（Idle）、処理中でない、ダイアログ非表示、キューが空でない、のすべてを満たすときだけ true。
export function shouldDrainMessageQueue({
  isConfigInitialized,
  streamingState,
  isProcessing,
  dialogsVisible,
  messageQueueLength,
}: {
  isConfigInitialized: boolean;
  streamingState: StreamingState;
  isProcessing: boolean;
  dialogsVisible: boolean;
  messageQueueLength: number;
}) {
  return (
    isConfigInitialized &&
    streamingState === StreamingState.Idle &&
    !isProcessing &&
    !dialogsVisible &&
    messageQueueLength > 0
  );
}

// 【補足】キュー済み送信（ユーザー入力・Goal 継続ターン・ピアメッセージ）を順番に 1 件ずつ submitQuery へ流すカスタムフック。
// 【補足】AppContainer 本体の後半（uiState を組み立てる直前）から呼ばれる。1 件送るごとに queueDrainNonce を進めて effect を再実行し、次の 1 件を処理する。
// 【補足】送信の受付（admission）に失敗した場合は、エントリをキューへ戻し admissionFailureRef に失敗時の状況を記録して、
// 【補足】状況（キュー件数・Goal キュー版数・ストリーミング状態など）が変わるまで再試行しない（無限ループ防止）。
export function useQueuedSubmissionDrain({
  config,
  isConfigInitialized,
  streamingState,
  isProcessing,
  dialogsVisible,
  pendingSubmissionCount,
  getPendingSubmissionCount,
  popNextSubmission,
  enqueueGoalTurn,
  restoreMessages,
  restorePeerMessage,
  addHistoryItem,
  submitQuery,
  submissionInFlightRef,
  submissionSettledRevision,
  peerMessaging,
}: {
  config: Config;
  isConfigInitialized: boolean;
  streamingState: StreamingState;
  isProcessing: boolean;
  dialogsVisible: boolean;
  pendingSubmissionCount: number;
  getPendingSubmissionCount: UseMessageQueueReturn['getPendingSubmissionCount'];
  popNextSubmission: UseMessageQueueReturn['popNextSubmission'];
  enqueueGoalTurn: UseMessageQueueReturn['enqueueGoalTurn'];
  restoreMessages: UseMessageQueueReturn['restoreMessages'];
  restorePeerMessage: UseMessageQueueReturn['restorePeerMessage'];
  addHistoryItem: (item: HistoryItemWithoutId, timestamp: number) => number;
  submitQuery: ReturnType<typeof useLlmStream>['submitQuery'];
  submissionInFlightRef: RefObject<boolean>;
  submissionSettledRevision: number;
  peerMessaging?: PeerMessaging | null;
}) {
  const goalRuntimeSessionId = config.getSessionId();
  const [goalQueueRevision, setGoalQueueRevision] = useState(0);
  useEffect(() => {
    try {
      return config.getGoalRuntime().subscribe(() => {
        setGoalQueueRevision((revision) => revision + 1);
      });
    } catch {
      return undefined;
    }
  }, [config, goalRuntimeSessionId]);

  // 【補足】queueDrainingRef: 現在 1 件を送信中かどうか。effect の多重実行で同時に 2 件送らないためのガード。
  // 【補足】admissionFailureRef: 直前の受付失敗時のスナップショット。null なら失敗状態ではない。
  const queueDrainingRef = useRef(false);
  const admissionFailureRef = useRef<{
    pendingSubmissionCount: number;
    goalQueueRevision: number;
    streamingState: StreamingState;
    isProcessing: boolean;
    submissionSettledRevision: number;
  } | null>(null);
  const [queueDrainNonce, setQueueDrainNonce] = useState(0);
  useEffect(() => {
    if (queueDrainingRef.current || submissionInFlightRef.current) return;
    const admissionFailure = admissionFailureRef.current;
    if (admissionFailure) {
      if (pendingSubmissionCount === 0) {
        admissionFailureRef.current = null;
      } else if (
        pendingSubmissionCount <= admissionFailure.pendingSubmissionCount &&
        goalQueueRevision === admissionFailure.goalQueueRevision &&
        streamingState === admissionFailure.streamingState &&
        isProcessing === admissionFailure.isProcessing &&
        // A settle ends the turn the failed submission could not join;
        // without this an idle session parks the restored entry forever
        // while its sender holds a live 'delivered' receipt.
        //
        // 日本語
        // settle（ターンの完了通知）は、失敗した送信が合流できなかったターンが終わったことを意味する。
        // これが無いと、アイドル状態のセッションは戻したエントリを永遠に保留したままになり、
        // その送信者は有効な 'delivered'（配達済み）受領通知を持ち続けてしまう。
        submissionSettledRevision === admissionFailure.submissionSettledRevision
      ) {
        return;
      } else {
        admissionFailureRef.current = null;
      }
    }
    if (
      !shouldDrainMessageQueue({
        isConfigInitialized,
        streamingState,
        isProcessing,
        dialogsVisible,
        messageQueueLength: pendingSubmissionCount,
      })
    ) {
      return;
    }

    // 【補足】Parameters<typeof f>[0] は「関数 f の第 1 引数の型」を取り出す TypeScript のユーティリティ型。
    let goalControlMode: Parameters<typeof popNextSubmission>[0] = 'normal';
    try {
      const status = config.getGoalRuntime().getSnapshot().goal?.status;
      // Only an actively-running Goal holds ordinary input: while a Goal turn
      // is in flight the message can't be delivered, so it queues (criterion
      // #2). In paused/blocked/usage_limited nothing is running, so the queue
      // drains normally — holding input there stranded it until /goal clear.
      //
      // 日本語
      // 通常入力を保留するのは、実際に実行中（active）の Goal だけ: Goal のターンが進行中の間は
      // メッセージを配達できないのでキューに積む（受け入れ基準 #2）。paused/blocked/usage_limited では
      // 何も実行されていないので、キューは通常どおり流れる — そこで入力を保留すると /goal clear するまで取り残されていた。
      if (status === 'active') {
        goalControlMode = 'priority';
      }
    } catch {
      // Goal persistence can be disabled for this session.
      // このセッションでは Goal の永続化が無効になっている場合がある。
    }
    const submission = popNextSubmission(goalControlMode);
    if (submission === null) return;
    if (
      submission.kind === 'peer' &&
      peerMessaging?.drainQueuedFrame(submission.delivery) === false
    ) {
      setQueueDrainNonce((nonce) => nonce + 1);
      return;
    }

    queueDrainingRef.current = true;
    let admissionFailed = false;
    const markAdmissionFailed = () => {
      admissionFailed = true;
      admissionFailureRef.current = {
        pendingSubmissionCount: getPendingSubmissionCount(),
        goalQueueRevision,
        streamingState,
        isProcessing,
        submissionSettledRevision,
      };
    };
    let request: Promise<void>;
    if (submission.kind === 'goal') {
      request = submitQuery(
        submission.continuationContext,
        SendMessageType.Goal,
        undefined,
        {
          goal: submission,
          onAdmissionFailed: () => {
            enqueueGoalTurn(submission);
            markAdmissionFailed();
          },
        },
      );
    } else if (submission.kind === 'peer') {
      // Peer envelopes skip user-input preprocessing (slash/shell/@):
      // the text is peer-authored, so submit them on the Teammate send
      // type, whose early return exists for exactly this hazard. That
      // path suppresses the user bubble, so render the one-line
      // projection in its place — once: a failed admission restores the
      // entry and retries, and re-rendering would stack an identical
      // notification per retry while the model receives one message.
      //
      // 日本語
      // ピア（別セッション）からの封筒（envelope）はユーザー入力の前処理（スラッシュ/シェル/@）を通さない:
      // 本文はピアが書いたものなので、Teammate 送信種別で送る。その種別の早期 return はまさにこの危険のために存在する。
      // その経路ではユーザー吹き出しが表示されないので、代わりに 1 行の要約表示（projection）を描画する — ただし 1 回だけ:
      // 受付に失敗するとエントリが戻されて再試行されるので、毎回描画すると、モデルが受け取るのは 1 通なのに
      // 同じ通知が再試行のたびに積み重なってしまう。
      // 【補足】@path をそのまま前処理すると、ユーザー操作なしにローカルファイルがコンテキストに読み込まれてしまう（下の「Cross-session messaging」の説明も参照）。
      if (!submission.displayed) {
        addHistoryItem(
          { type: MessageType.NOTIFICATION, text: submission.displayText },
          Date.now(),
        );
      }
      request = submitQuery(
        submission.modelText,
        SendMessageType.Teammate,
        undefined,
        {
          // Every other Teammate submitter passes the projection: the
          // record stores it, and /resume falls back to the raw parts
          // (the full envelope) without it.
          //
          // 日本語
          // 他の Teammate 送信元はすべてこの要約表示を渡している: 記録（チャット記録）がそれを保存し、
          // 無い場合 /resume は生のパーツ（封筒全文）にフォールバックする。
          notificationDisplayText: submission.displayText,
          onAdmissionFailed: () => {
            restorePeerMessage(
              submission.modelText,
              submission.displayText,
              true,
              submission.delivery,
            );
            markAdmissionFailed();
          },
          onDeliveryFailed: () => {
            restorePeerMessage(
              submission.modelText,
              submission.displayText,
              true,
              submission.delivery,
            );
            markAdmissionFailed();
          },
        },
      );
    } else {
      request = submitQuery(
        submission.modelText,
        SendMessageType.UserQuery,
        undefined,
        {
          userAdmission: { turnKey: submission.turnKey },
          displayText: submission.displayText,
          humanInput: submission.humanInput,
          ...(submission.promptHook
            ? { promptHook: submission.promptHook }
            : {}),
          ...(submission.hasUnknownInput ? { hasUnknownInput: true } : {}),
          ...(submission.pasteExpansions?.size
            ? { pasteExpansions: submission.pasteExpansions }
            : {}),
          ...(submission.submittedPrompt === undefined
            ? {}
            : { submittedPrompt: submission.submittedPrompt }),
          // Route on the intent recorded at submit time, not the live
          // shell-mode flag (#11626).
          //
          // 日本語
          // 送信時点で記録した意図に基づいて振り分ける。現在のシェルモードのフラグは使わない（#11626）。
          ...(submission.shellMode === undefined
            ? {}
            : { shellMode: submission.shellMode }),
          onAdmissionFailed: () => {
            // Deferred until idle, the same recovery the direct /btw
            // path uses: admission failed because a turn is active.
            //
            // 日本語
            // アイドルになるまで後回しにする。直接 /btw する経路と同じ回復方法: ターンが実行中のため受付に失敗した。
            restoreMessages(
              [submission.modelText],
              submission.submittedPrompt,
              true,
              submission.shellMode,
              ...(submission.displayText !== undefined ||
              submission.humanInput !== undefined ||
              submission.promptHook !== undefined ||
              submission.pasteExpansions?.size
                ? ([
                    {
                      displayText: submission.displayText,
                      humanInput: submission.humanInput,
                      promptHook: submission.promptHook,
                      ...(submission.hasUnknownInput
                        ? { hasUnknownInput: true }
                        : {}),
                      ...(submission.pasteExpansions?.size
                        ? { pasteExpansions: submission.pasteExpansions }
                        : {}),
                    },
                  ] as const)
                : ([] as const)),
            );
            markAdmissionFailed();
          },
        },
      );
    }
    void Promise.resolve(request)
      .catch((error) => {
        debugLogger.warn('Queued submission failed during admission', error);
      })
      .finally(() => {
        queueDrainingRef.current = false;
        if (!admissionFailed) {
          setQueueDrainNonce((nonce) => nonce + 1);
        }
      });
  }, [
    config,
    dialogsVisible,
    enqueueGoalTurn,
    goalQueueRevision,
    getPendingSubmissionCount,
    isConfigInitialized,
    isProcessing,
    pendingSubmissionCount,
    peerMessaging,
    popNextSubmission,
    queueDrainNonce,
    restoreMessages,
    restorePeerMessage,
    addHistoryItem,
    streamingState,
    submissionInFlightRef,
    submissionSettledRevision,
    submitQuery,
  ]);
}

// 【補足】投機実行（speculation）で得たツール応答オブジェクトから、表示用テキストと成功/エラーのステータスを取り出す。
// 【補足】応答に 'error' キーがあればエラー扱い、なければ 'output'（無ければ JSON 文字列化）を結果とする。
export function getSpeculativeToolResult(response: unknown): {
  text: string;
  status: ToolCallStatus;
} {
  const responseRecord =
    typeof response === 'object' && response
      ? (response as Record<string, unknown>)
      : undefined;
  const hasError =
    responseRecord !== undefined &&
    Object.prototype.hasOwnProperty.call(responseRecord, 'error');
  const result = responseRecord
    ? (responseRecord[hasError ? 'error' : 'output'] ??
      JSON.stringify(responseRecord))
    : String(response ?? '');
  return {
    text: String(result),
    status: hasError ? ToolCallStatus.Error : ToolCallStatus.Success,
  };
}

/**
 * Builds the tool display rows for an accepted speculation.
 *
 * Extracted from the submit handler so the fourth `IndividualToolCallDisplay`
 * builder is unit-testable like its siblings (`mapToDisplay`, the resume path,
 * the agent-view adapter) — in particular that it carries the raw `args` that
 * `ui.showToolCallArgs` renders.
 *
 * 日本語
 * 受け入れた投機実行（speculation）のツール表示行を組み立てる。
 *
 * 送信ハンドラーから切り出したのは、4 つ目の `IndividualToolCallDisplay` ビルダーを兄弟たち
 * （`mapToDisplay`、resume 経路、agent-view アダプター）と同様に単体テスト可能にするため。
 * 特に `ui.showToolCallArgs` が描画する生の `args` を保持していることを検証できるようにしている。
 * 【補足】投機実行とは、次の入力候補（プロンプト提案）を先回りでモデルに実行させておき、
 * 【補足】ユーザーがその提案をそのまま送信したら結果を即座に採用する仕組み（handleFinalSubmit 内で使われる）。
 */
export function buildSpeculativeToolDisplays(
  toolCalls: Part[],
  toolResults: Part[],
): IndividualToolCallDisplay[] {
  return toolCalls.map((tc, i) => {
    const name = tc.functionCall?.name ?? 'unknown';
    const args = (tc.functionCall?.args ?? {}) as Record<string, unknown>;
    const resp = toolResults[i]?.functionResponse?.response;
    const speculativeResult = getSpeculativeToolResult(resp);
    return {
      callId: `spec-${name}-${i}`,
      name,
      description:
        Object.entries(args)
          .map(([k, v]) => `${k}: ${String(v).slice(0, 80)}`)
          .join(', ') || name,
      // Carried like the live, resume and agent-view builders so
      // `ui.showToolCallArgs` renders the args row for an accepted
      // speculation too.
      //
      // 日本語
      // live・resume・agent-view の各ビルダーと同様に args を持たせ、受け入れた投機実行でも
      // `ui.showToolCallArgs` が引数の行を描画できるようにする。
      args,
      resultDisplay: speculativeResult.text.slice(0, 500),
      status: speculativeResult.status,
      confirmationDetails: undefined,
    };
  });
}

// 【補足】保留中のツール結果のうちサブエージェント実行（task_execution）が報告したトークン数を合計する。
// 【補足】結果は useLoadingIndicator に responseCandidateTokens として渡され、ローディング表示のトークン数に使われる。
function getResponseCandidateTokens(
  pendingLlmHistoryItems: HistoryItemWithoutId[],
): number {
  let tokens = 0;

  for (const item of pendingLlmHistoryItems) {
    if (item.type !== 'tool_group') {
      continue;
    }

    for (const tool of item.tools) {
      const display = tool.resultDisplay;
      if (
        typeof display === 'object' &&
        display !== null &&
        'type' in display &&
        display.type === 'task_execution' &&
        'tokenCount' in display &&
        typeof display.tokenCount === 'number'
      ) {
        tokens += display.tokenCount;
      }
    }
  }

  return tokens;
}

// 【補足】TODO リストの内容が描画上変わらない限り同じ配列参照を返し、不要な再描画を防ぐフック（描画キーで比較）。
function useStableStickyTodos(todos: TodoItem[] | null): TodoItem[] | null {
  const renderKey = getStickyTodosRenderKey(todos);
  const stableTodosRef = useRef<{
    renderKey: string;
    todos: TodoItem[] | null;
  } | null>(null);

  if (stableTodosRef.current?.renderKey !== renderKey) {
    stableTodosRef.current = { renderKey, todos };
  }

  return stableTodosRef.current.todos;
}

// Exported for tests. Given a newest-first list of messages, return a list
// with duplicates removed, keeping the first (newest) occurrence of each.
//
// 日本語
// テスト用に export している。新しい順に並んだメッセージ一覧を受け取り、各メッセージの最初（最新）の出現だけを残して
// 重複を取り除いた一覧を返す。
export function dedupeNewestFirst(messages: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const msg of messages) {
    if (!seen.has(msg)) {
      seen.add(msg);
      result.push(msg);
    }
  }
  return result;
}

// 【補足】起動時警告の配列を重複なく結合する（Set で重複排除し、順序は先勝ち）。
export function mergeStartupWarnings(
  currentWarnings: readonly string[],
  nextWarnings: readonly string[],
): string[] {
  return [...new Set([...currentWarnings, ...nextWarnings])];
}

// 【補足】有効な定期タスク（cron）が 1 件以上あれば起動時の警告文を返す。0 件なら null。
export function getScheduledTasksStartupWarning(
  activeTaskCount: number,
): string | null {
  if (activeTaskCount < 1) return null;
  const taskLabel = activeTaskCount === 1 ? 'task' : 'tasks';
  // `/loop list` comes from the bundled loop skill (registered as a slash
  // command by BundledSkillLoader), not from the built-in command set, so
  // it can be absent (bare mode, skills.disabled). Flag the skill in the
  // wording so the recommendation stays interpretable when /loop is not
  // registered in this session.
  //
  // 日本語
  // `/loop list` はバンドルされた loop スキル（BundledSkillLoader がスラッシュコマンドとして登録）が提供するもので、
  // 組み込みコマンド群ではないため、存在しない場合がある（bare モード、skills.disabled）。
  // 文面でスキルであることを明示し、このセッションで /loop が登録されていない場合でも推奨内容が理解できるようにする。
  return `${activeTaskCount} active scheduled ${taskLabel}. Run /loop list (loop skill) to inspect.`;
}

// 【補足】ディスクから読んだ定期タスクのうち、有効（enabled !== false）・旧形式条件なし・cron 式が解析可能なものを数える。
export function countActiveScheduledTasks(
  tasks: Awaited<ReturnType<typeof readCronTasks>>,
): number {
  return tasks.filter((task) => {
    if (task.enabled === false || taskHasLegacyCondition(task)) return false;
    try {
      parseCron(task.cron);
      return true;
    } catch {
      return false;
    }
  }).length;
}

/**
 * Whether the skill-review dialog should auto-open. Exported for tests.
 *
 * Auto-open requires an undismissed pending batch while the app is idle, the
 * auto-skill feature enabled (live flag — the dialog's turn-off must keep the
 * batch from re-popping, while re-enabling from /memory lets it resurface),
 * and /memory itself closed (the review dialog must not pop over the dialog
 * where the flag is being toggled).
 *
 * 日本語
 * スキルレビューダイアログを自動で開くべきかどうか。テスト用に export している。
 *
 * 自動で開く条件は次のすべて: アプリがアイドル中で、未却下（undismissed）の保留バッチがある。
 * 自動スキル機能が有効（ライブなフラグ — ダイアログの「無効化」操作でバッチが再表示されないようにしつつ、
 * /memory から再度有効化すれば再表示できるようにするため）。/memory ダイアログ自体が閉じている
 * （フラグを切り替えている最中のダイアログの上にレビューダイアログを出してはならない）。
 */
export function shouldAutoOpenSkillReview(args: {
  pending: UIState['skillReviewPending'];
  streamingState: StreamingState;
  isMemoryDialogOpen: boolean;
  autoSkillEnabled: boolean;
  dismissedTaskIds: ReadonlySet<string>;
}): boolean {
  return (
    args.pending !== null &&
    args.pending.skills.length > 0 &&
    args.streamingState === StreamingState.Idle &&
    !args.isMemoryDialogOpen &&
    args.autoSkillEnabled &&
    !args.dismissedTaskIds.has(args.pending.taskId)
  );
}

// 【補足】AppContainer に渡される props（startInteractiveUI.tsx から渡される）。
// 【補足】initializationResult は ../core/initializer.js による起動時初期化の結果（認証エラー・テーマエラー・メモリファイル数など）。
interface AppContainerProps {
  config: Config;
  settings: LoadedSettings;
  startupWarnings?: string[];
  version: string;
  initializationResult: InitializationResult;
  initialUseVirtualViewport?: boolean;
  extensionRefreshState?: ExtensionRefreshState;
  /**
   * VP wake/SIGCONT repaint: clear the viewport and replay the last frame
   * (Ink skips unchanged-output redraws, so a bare clear would blank the
   * screen). Absent under QWEN_CODE_LEGACY_RESIZE_ERASE: the VP wake path
   * stays write-free (static remount bump only), matching pre-PR behavior.
   *
   * 日本語
   * VP（仮想ビューポート）のスリープ復帰/SIGCONT 時の再描画: ビューポートを消去して最後のフレームを再生する
   * （Ink は出力が変わらない再描画を省略するので、単に消去するだけだと画面が空白になる）。
   * QWEN_CODE_LEGACY_RESIZE_ERASE 指定時は渡されない: その場合 VP の復帰経路は書き込みを行わず
   * （static の再マウントキーを進めるだけ）、この PR 以前の挙動と同じになる。
   */
  repaintViewport?: () => void;
}

/**
 * The fraction of the terminal width to allocate to the shell.
 * This provides horizontal padding.
 *
 * 日本語
 * ターミナル幅のうちシェル（埋め込みシェル表示）に割り当てる割合。
 * これで左右に余白ができる。
 */
const SHELL_WIDTH_FRACTION = 0.89;

/**
 * The number of lines to subtract from the available terminal height
 * for the shell. This provides vertical padding and space for other UI elements.
 *
 * 日本語
 * シェル用に、利用可能なターミナルの高さから差し引く行数。
 * これで上下の余白と、他の UI 要素のための領域が確保される。
 */
const SHELL_HEIGHT_PADDING = 10;

// 【補足】AppContainer 本体。props から設定（settings）と Config（コアの設定・サービス集約オブジェクト）を受け取り、
// 【補足】多数のフックで状態を組み立て、最後に各 Context Provider で <App /> を包んで返す（ファイル末尾の return）。
export const AppContainer = (props: AppContainerProps) => {
  const {
    settings,
    config,
    initializationResult,
    initialUseVirtualViewport,
    repaintViewport,
  } = props;
  const extensionRefreshState = useMemo(
    () => props.extensionRefreshState ?? new ExtensionRefreshState(),
    [props.extensionRefreshState],
  );
  const historyManager = useHistory(config.getSessionId());
  const addHistoryItem = historyManager.addItem;
  useEffect(
    () =>
      getInteractiveModSession(config)?.subscribe((text) => {
        addHistoryItem({ type: MessageType.INFO, text }, Date.now());
      }),
    [config, addHistoryItem],
  );
  // `useHistory()` returns a fresh memoized object whenever `history` changes,
  // so depending on `historyManager` directly inside event-handler callbacks
  // would rebuild them on every message. Mirror history into a ref so
  // handlers can read the latest snapshot at call time without reactive deps.
  //
  // 日本語
  // `useHistory()` は `history` が変わるたびに新しいメモ化オブジェクトを返すため、
  // イベントハンドラーのコールバック内で `historyManager` に直接依存すると、メッセージごとにそれらが作り直されてしまう。
  // そこで履歴を ref に写しておき、ハンドラーはリアクティブな依存なしに呼び出し時点の最新スナップショットを読めるようにする。
  const historyRef = useRef(historyManager.history);
  historyRef.current = historyManager.history;
  useMemoryMonitor(historyManager);
  const [debugMessage, setDebugMessage] = useState<string>('');
  const [quittingMessages, setQuittingMessages] = useState<
    HistoryItem[] | null
  >(null);
  const [themeError, setThemeError] = useState<string | null>(
    initializationResult.themeError,
  );
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [embeddedShellFocused, setEmbeddedShellFocused] = useState(false);

  const [memoryFileCount, setMemoryFileCount] = useState<number>(
    initializationResult.memoryFileCount,
  );
  const [shellModeActive, setShellModeActive] = useState(false);
  const [modelSwitchedFromQuotaError, setModelSwitchedFromQuotaError] =
    useState<boolean>(false);
  const [historyRemountKey, setHistoryRemountKey] = useState(0);
  const [updateInfo, setUpdateInfo] = useState<UpdateObject | null>(null);
  const [isTrustedFolder, setIsTrustedFolder] = useState<boolean | undefined>(
    config.isTrustedFolder(),
  );

  // 【補足】拡張機能マネージャーに「同意確認」「プラグイン選択」「設定値入力」の UI コールバックを登録する。
  // 【補足】コア側が拡張機能のインストール/更新中にユーザー入力を必要としたとき、Promise を返し、ダイアログ操作で resolve/reject される。
  // 【補足】注意: これらは useEffect ではなく描画のたびに実行される（毎回同じ種類のコールバックで上書きされる）。
  const extensionManager = config.getExtensionManager();

  const { addConfirmUpdateExtensionRequest, confirmUpdateExtensionRequests } =
    useConfirmUpdateRequests();

  const { addSettingInputRequest, settingInputRequests } =
    useSettingInputRequests();

  const { addPluginChoiceRequest, pluginChoiceRequests } =
    usePluginChoiceRequests();

  extensionManager.setRequestConsent(
    requestConsentOrFail.bind(null, (description) =>
      requestConsentInteractive(description, addConfirmUpdateExtensionRequest),
    ),
  );

  extensionManager.setRequestChoicePlugin(
    (marketplace) =>
      new Promise<string>((resolve, reject) => {
        addPluginChoiceRequest({
          marketplaceName: marketplace.name,
          plugins: marketplace.plugins.map((p) => ({
            name: p.name,
            description: p.description,
          })),
          onSelect: (pluginName) => {
            resolve(pluginName);
          },
          onCancel: () => {
            reject(new Error('Plugin selection cancelled'));
          },
        });
      }),
  );

  extensionManager.setRequestSetting(
    (setting) =>
      new Promise<string>((resolve, reject) => {
        addSettingInputRequest({
          settingName: setting.name,
          settingDescription: setting.description,
          sensitive: setting.sensitive ?? false,
          onSubmit: (value) => {
            resolve(value);
          },
          onCancel: () => {
            reject(new Error('Setting input cancelled'));
          },
        });
      }),
  );

  const {
    extensionsUpdateState,
    extensionsUpdateStateInternal,
    dispatchExtensionStateUpdate,
  } = useExtensionUpdates(
    extensionManager,
    historyManager.addItem,
    config.getWorkingDir(),
  );

  const { providerUpdateRequest } = useProviderUpdates(
    settings,
    config,
    historyManager.addItem,
  );

  const [isTrustDialogOpen, setTrustDialogOpen] = useState(false);
  const openTrustDialog = useCallback(() => setTrustDialogOpen(true), []);
  const closeTrustDialog = useCallback(() => setTrustDialogOpen(false), []);

  const [isPermissionsDialogOpen, setPermissionsDialogOpen] = useState(false);
  const openPermissionsDialog = useCallback(
    () => setPermissionsDialogOpen(true),
    [],
  );
  const closePermissionsDialog = useCallback(
    () => setPermissionsDialogOpen(false),
    [],
  );

  const [currentModel, setCurrentModel] = useState(() => config.getModel());

  const [isConfigInitialized, setConfigInitialized] = useState(false);

  const [userMessages, setUserMessages] = useState<string[]>([]);

  // Ctrl+O / Alt+T inline expansion toggle for thinking blocks (expands all at once).
  // Ctrl+O / Alt+T による思考（thinking）ブロックのインライン展開トグル（すべてを一括で展開する）。
  const [thoughtExpanded, setThoughtExpanded] = useState(false);
  // Per-thought inline expansion: head ids the user expanded by clicking the
  // collapsed thinking line (VP mode). Replaces the old full-screen viewer —
  // the thought expands in place and scrolls with the conversation.
  //
  // 日本語
  // 思考ごとのインライン展開: 折りたたまれた思考行をユーザーがクリックして展開した先頭 ID の集合（VP モード）。
  // 以前の全画面ビューアーを置き換えるもので、思考はその場で展開され、会話と一緒にスクロールする。
  const [expandedThoughtHeadIds, setExpandedThoughtHeadIds] = useState<
    ReadonlySet<number>
  >(() => new Set<number>());
  const toggleThoughtExpanded = useCallback((headId: number) => {
    setExpandedThoughtHeadIds((prev) => {
      const next = new Set(prev);
      if (next.has(headId)) {
        next.delete(headId);
      } else {
        next.add(headId);
      }
      return next;
    });
  }, []);

  const [expandedToolBatchIds, setExpandedToolBatchIds] = useState<
    ReadonlySet<string>
  >(() => new Set<string>());
  const expandToolBatch = useCallback((batchId: string) => {
    setExpandedToolBatchIds((prev) => {
      if (prev.has(batchId)) return prev;
      const next = new Set(prev);
      next.add(batchId);
      return next;
    });
  }, []);

  // Terminal and layout hooks
  // ターミナルとレイアウト関連のフック
  const { columns: terminalWidth, rows: terminalHeight } = useTerminalSize();
  const { stdin, setRawMode } = useStdin();
  const { stdout } = useStdout();

  // Raw write function for terminal escape sequences.
  // Uses process.stdout directly instead of Ink's useStdout() because
  // standard Ink v6.2.3 proxies stdout writes through its rendering
  // pipeline, which can corrupt binary escape sequences (OSC, DCS).
  //
  // 日本語
  // ターミナルのエスケープシーケンスを生で書き込む関数。
  // Ink の useStdout() ではなく process.stdout を直接使う。標準の Ink v6.2.3 は stdout への書き込みを
  // レンダリングパイプライン経由でプロキシするため、バイナリのエスケープシーケンス（OSC、DCS）が壊れる可能性があるから。
  const writeRaw = useCallback((data: string) => {
    process.stdout.write(data);
  }, []);

  // Terminal notification helpers (constructed directly, not via context)
  // ターミナル通知のヘルパー（Context 経由ではなく直接生成する）
  const terminal = useMemo(
    () => buildTerminalNotification(writeRaw),
    [writeRaw],
  );

  // Additional hooks moved from App.tsx
  //
  // 日本語
  // App.tsx から移した追加のフック
  const {
    stats: sessionStats,
    startNewSession,
    seedPromptCount,
  } = useSessionStats();
  // 【補足】useLogger: 過去のユーザー入力（↑キーの履歴）をディスクに保存・取得するロガー。
  // 【補足】useWorktreeSession: このセッションが git ワークツリー内で動作しているかの情報（null なら非ワークツリー）。
  const logger = useLogger(config.storage, sessionStats.sessionId);
  const worktreeSession = useWorktreeSession(config);
  const branchName = useGitBranchName(
    worktreeSession?.worktreePath ?? config.getTargetDir(),
  );
  const [showWorktreeExitDialog, setShowWorktreeExitDialog] = useState(false);
  useEffect(() => {
    config.setWorkflowKeywordTriggerEnabled?.(
      settings.merged.ui?.disableWorkflowKeywordTrigger !== true,
    );
  }, [config, settings.merged.ui?.disableWorkflowKeywordTrigger]);
  /**
   * One-shot worktree restore reminder for the TUI path. Set during
   * `--resume` when the persisted sidecar names a live worktree, then
   * consumed and cleared by `handleFinalSubmit` on the user's first
   * prompt — same shape as ACP `Session.pendingWorktreeNotice` and
   * headless's `<system-reminder>` prefix. Without this, the resumed
   * model would see an INFO history item in the TUI but never receive
   * the reminder in the next API request, leaving it free to edit the
   * parent checkout. (PR #4174 review #3259975249.)
   *
   * 日本語
   * TUI 経路用の、一度きりのワークツリー復元リマインダー。`--resume` 時に、永続化されたサイドカー
   * （sidecar）ファイルが生存中のワークツリーを指していれば設定され、ユーザーの最初のプロンプトで
   * `handleFinalSubmit` が消費してクリアする — ACP の `Session.pendingWorktreeNotice` や
   * ヘッドレスモードの `<system-reminder>` 接頭辞と同じ形。これが無いと、再開したモデルは TUI 上の INFO 履歴項目は
   * 表示されても次の API リクエストでリマインダーを受け取らず、親のチェックアウトを自由に編集できてしまう。
   * （PR #4174 レビュー #3259975249。）
   */
  const pendingWorktreeNoticeRef = useRef<string | null>(null);
  // The size guideline the model was last told about; null until the first
  // prompt, when the startup value (the one in the tool description) applies.
  //
  // 日本語
  // モデルに最後に伝えたサイズ目安（size guideline）。最初のプロンプトまでは null で、
  // その時点では起動時の値（ツール説明文に含まれている値）が適用される。
  const announcedWorkflowSizeGuidelineRef =
    useRef<WorkflowSizeGuidelineSetting | null>(null);
  // One-shot announcement of the context files (QWEN.md / context.fileName)
  // attached to the system prompt, shown alongside the first real prompt so
  // users can verify discovery (e.g., catch typos in context.fileName)
  // without digging into debug logs (#5267).
  //
  // 日本語
  // システムプロンプトに添付されたコンテキストファイル（QWEN.md / context.fileName）の一度きりのお知らせ。
  // 最初の実プロンプトと一緒に表示し、ユーザーがデバッグログを掘らなくても検出結果を確認できる
  // （例: context.fileName の綴り間違いに気づける）ようにする（#5267）。
  // 【補足】このようなフラグを「ラッチ（latch）」と呼んでいる。false = 未告知（次のプロンプトで告知する）、true = 告知済み。
  const contextFilesAnnouncedRef = useRef(false);
  // /clear and other same-process session switches wipe the emitted INFO
  // item without remounting this component while context files stay
  // attached, so re-arm the latch for the new session's first prompt.
  //
  // 日本語
  // /clear などの同一プロセス内のセッション切り替えは、このコンポーネントを再マウントせずに出力済みの INFO 項目を消すが、
  // コンテキストファイルは添付されたままなので、新しいセッションの最初のプロンプト用にラッチを再設定する。
  useEffect(() => {
    contextFilesAnnouncedRef.current = false;
  }, [sessionStats.sessionId]);
  // Wrap loadHistory to reconcile the announcement latch after any history
  // replacement (rewind, /restore, /resume of the current session). If the
  // restored history contains a context-files announcement the latch is
  // consumed (prevents duplicates); otherwise it's armed (allows
  // re-announcement). This covers /restore and same-id /resume, which the
  // sessionId effect does not catch because the id is unchanged.
  // Destructure loadHistory so the useCallback can depend on the function
  // (stable, empty-deps) instead of the whole historyManager object, whose
  // identity changes on every history mutation — passing the wrapper into
  // useSlashCommandProcessor would otherwise put `history` back into the
  // commandContext useMemo deps (the historyRef pattern exists to avoid
  // exactly that).
  //
  // 日本語
  // loadHistory をラップし、履歴が置き換えられた後（rewind、/restore、現在のセッションの /resume）に
  // 告知ラッチを整合させる。復元した履歴にコンテキストファイル告知が含まれていればラッチは消費済み
  // （重複防止）、含まれていなければ再設定（再告知を許可）とする。これにより、ID が変わらないため
  // sessionId の effect では検知できない /restore と同一 ID の /resume もカバーする。
  // loadHistory を分割代入で取り出すのは、useCallback の依存を historyManager オブジェクト全体
  // （履歴が変わるたびに同一性が変わる）ではなく関数（安定しており依存なし）にするため —
  // そうしないと、このラッパーを useSlashCommandProcessor に渡した際に `history` が再び
  // commandContext の useMemo の依存に入ってしまう（historyRef パターンはまさにそれを避けるためにある）。
  const { loadHistory: rawLoadHistory } = historyManager;
  const loadHistoryWithLatchReconciliation = useCallback(
    (newHistory: HistoryItem[], ...owner: [sessionId?: string]) => {
      rawLoadHistory(newHistory, ...owner);
      contextFilesAnnouncedRef.current = newHistory.some(
        isContextFilesAnnouncement,
      );
    },
    [rawLoadHistory],
  );
  // 【補足】UI に渡すアクティブなワークツリー情報。ワークツリー外なら null。
  const activeWorktree = useMemo(
    () =>
      worktreeSession
        ? {
            slug: worktreeSession.slug,
            branch: worktreeSession.worktreeBranch,
            path: worktreeSession.worktreePath,
            originalCwd: worktreeSession.originalCwd,
            originalBranch: worktreeSession.originalBranch,
            originalHeadCommit: worktreeSession.originalHeadCommit,
            worktreeBase: worktreeSession.worktreeBase,
          }
        : null,
    [worktreeSession],
  );

  // Layout measurements
  // レイアウト計測用
  const mainControlsRef = useRef<DOMElement>(null);
  // Dedup for the voice mic-permission notice. Held here rather than in
  // Composer because dialogs (tool approvals, auth, settings) swap Composer
  // out of the layout; a ref held there would reset on each swap and the
  // notice would repeat on the next recording.
  //
  // 日本語
  // 音声入力のマイク権限通知の重複防止。Composer ではなくここで保持するのは、ダイアログ
  // （ツール承認、認証、設定）が Composer をレイアウトから入れ替えるため。Composer 側で ref を持つと
  // 入れ替えのたびにリセットされ、次の録音時に通知が繰り返し表示されてしまう。
  const voiceMicWarnedStatusRef = useRef<MicrophonePermission | null>(null);
  const lastTitleRef = useRef<string | null>(null);
  const [startupWarnings, setStartupWarnings] = useState(
    () => props.startupWarnings || [],
  );

  // Prefetch the lowlight chunk on mount so the dynamic import is already
  // in flight before the first code block needs colorizing. Without this
  // kick-off, code blocks committed to ink's append-only <Static> region
  // before the import resolves stay plain text for the rest of the session
  // — Static can only be re-rendered via `refreshStatic`, which is not
  // wired to lowlight load completion. Common reachable paths: short
  // `--prompt -p` runs that finalize quickly, Ctrl+C-cancelled first turns,
  // and the first-paint history replay on `--resume`. Firing the load
  // from mount keeps the startup parse-cost win (V8 still parses off the
  // critical path) while restoring the "first paint sees a loaded
  // instance" guarantee. Errors are silently swallowed; CodeColorizer
  // already falls back to plain text on miss.
  //
  // 日本語
  // マウント時に lowlight（シンタックスハイライト用ライブラリ）のチャンクを先読みし、最初のコードブロックの色付けが
  // 必要になる前に動的 import を開始しておく。これを開始しないと、import 完了前に Ink の追記専用 <Static> 領域へ
  // 確定したコードブロックは、セッション終了までプレーンテキストのままになる —
  // Static は `refreshStatic` でしか再描画できず、lowlight の読み込み完了とは連動していないため。
  // よく起きる経路: すぐ終わる短い `--prompt -p` 実行、Ctrl+C で中断した最初のターン、`--resume` 時の初回描画での履歴再生。
  // マウント時に読み込みを始めれば、起動時の解析コスト削減（V8 の解析はクリティカルパス外のまま）を保ちつつ、
  // 「初回描画時には読み込み済みのインスタンスが見える」保証を取り戻せる。エラーは黙って握りつぶす。
  // CodeColorizer は未読み込み時にプレーンテキストへフォールバックする。
  useEffect(() => {
    void loadLowlight().catch((err) => {
      // The loader caches rejection with a cooldown (see
      // `LOWLIGHT_RETRY_COOLDOWN_MS` / `lowlightLastFailureAt` in
      // `lowlightLoader.ts`). This useEffect runs once on mount, so this
      // catch fires at most once per session regardless. Log to the debug
      // channel so a degraded syntax-highlight state (corrupted install,
      // missing chunk) leaves a breadcrumb without spamming the user's
      // TTY — `CodeColorizer` already falls back to plain text.
      //
      // 日本語
      // ローダーは失敗（reject）をクールダウン付きでキャッシュする（`lowlightLoader.ts` の
      // `LOWLIGHT_RETRY_COOLDOWN_MS` / `lowlightLastFailureAt` を参照）。この useEffect はマウント時に 1 回だけ動くので、
      // この catch はいずれにせよセッションあたり最大 1 回しか発火しない。デバッグチャネルにログを出し、
      // シンタックスハイライトが劣化した状態（インストール破損、チャンク欠落）の手がかりを、ユーザーの TTY を
      // 汚さずに残す — `CodeColorizer` はすでにプレーンテキストへフォールバックしている。
      debugLogger.warn(
        `Failed to load lowlight chunk; code blocks will render as plain text: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }, []);

  // Initialize config (runs once on mount)
  // Config を初期化する（マウント時に 1 回だけ実行）
  // 【補足】処理の流れ: (1) config.initialize() でツール・モデルクライアント等を準備 → (2) goal ランタイムの準備を上限付きで待つ →
  // 【補足】(3) 定期タスク数を数えて起動警告を作る → (4) setConfigInitialized(true) で入力を有効化 →
  // 【補足】(5) --worktree の起動通知 / --resume 時の履歴・セッション名・ワークツリーの復元 → (6) 定期タスク警告を履歴に追加。
  // 【補足】async 即時関数を void で呼ばず .catch() を付けているのは、未処理の Promise 拒否（unhandled rejection）を防ぎ、失敗を履歴にエラー表示するため。
  useEffect(() => {
    (async () => {
      profileCheckpoint('config_initialize_start');
      await config.initialize();
      // Bound the goal-runtime gate: under session-writer lease contention
      // (a crashed/sibling process holding the lease) getGoalRuntimeReady()
      // never settles, which used to hang startup here and leave the command
      // registry empty — every slash command, even /quit, came back
      // "Unknown command". After the timeout we proceed with goal features
      // degraded rather than an unusable TUI.
      //
      // 日本語
      // goal ランタイムのゲートに上限を設ける: セッション書き込みリースの競合下（クラッシュしたプロセスや
      // 兄弟プロセスがリースを保持している場合）では getGoalRuntimeReady() が決して完了せず、以前はここで起動が
      // 止まり、コマンドレジストリが空のままになっていた — /quit を含むすべてのスラッシュコマンドが
      // "Unknown command" になっていた。タイムアウト後は、使えない TUI よりはましなので goal 機能を劣化させたまま続行する。
      const goalRuntimeReady = await waitForGoalRuntime(config, {
        timeoutMs: GOAL_RUNTIME_STARTUP_TIMEOUT_MS,
      });
      if (!goalRuntimeReady) {
        debugLogger.warn(
          `Goal runtime did not settle within ${GOAL_RUNTIME_STARTUP_TIMEOUT_MS}ms ` +
            '(session writer lease contention?); continuing with goal features degraded.',
        );
      }
      let activeScheduledTaskCount = 0;
      if (config.isCronEnabled()) {
        // Count durable tasks read from disk only. The in-memory scheduler
        // is structurally empty at this point: enableDurable() — the only
        // TUI path that loads durable jobs into the scheduler — is gated
        // on isConfigInitialized, which this same effect sets only below,
        // and session-only jobs cannot exist before input is enabled.
        //
        // 日本語
        // ディスクから読んだ永続（durable）タスクだけを数える。この時点ではメモリ上のスケジューラーは構造上空である:
        // 永続ジョブをスケジューラーに読み込む唯一の TUI 経路である enableDurable() は isConfigInitialized を条件としており、
        // それはこの同じ effect の下の方で初めて設定される。また、セッション限定ジョブは入力が有効になる前には存在し得ない。
        try {
          const durableTasks = await readCronTasks(config.getProjectRoot());
          activeScheduledTaskCount = countActiveScheduledTasks(durableTasks);
        } catch (error) {
          debugLogger.warn(
            `Failed to read scheduled tasks at startup: ${error}`,
          );
        }
      }
      const scheduledTasksWarning = getScheduledTasksStartupWarning(
        activeScheduledTaskCount,
      );
      setStartupWarnings((currentWarnings) =>
        mergeStartupWarnings(
          currentWarnings,
          goalRuntimeReady
            ? config.getWarnings()
            : [
                ...config.getWarnings(),
                `Goal features are degraded: the goal runtime did not settle within ${GOAL_RUNTIME_STARTUP_TIMEOUT_MS}ms at startup.`,
              ],
        ),
      );
      profileCheckpoint('config_initialize_end');
      setConfigInitialized(true);
      profileCheckpoint('input_enabled');
      // Profile finalize is intentionally NOT here. With PR-A's background
      // MCP discovery, MCP-related events (`mcp_server_ready:*`,
      // `mcp_first_tool_registered`, `mcp_all_servers_settled`,
      // `gemini_tools_updated`) arrive AFTER `input_enabled`. The dedicated
      // `useEffect` below (gated by `configInitialized`) defers finalize
      // until MCP discovery settles or the 35s hard cap elapses — that way
      // the profile captures the full MCP timeline without holding back
      // the user-facing TTI.
      //
      // 日本語
      // プロファイルの確定（finalize）は意図的にここでは行わない。PR-A のバックグラウンド MCP 探索では、
      // MCP 関連のイベント（`mcp_server_ready:*`、`mcp_first_tool_registered`、`mcp_all_servers_settled`、
      // `gemini_tools_updated`）は `input_enabled` の後に届く。下の専用の `useEffect`（`configInitialized` で制御）が、
      // MCP 探索が落ち着くか 35 秒の上限に達するまで確定を遅らせる — こうしてユーザーから見た
      // TTI（操作可能になるまでの時間）を遅らせずに、MCP の時系列全体をプロファイルに記録できる。

      // Phase D-1: when launched with --worktree, llm.tsx stashes a
      // one-shot notice on Config. Consume it here so it surfaces in the
      // transcript AND gets injected into the next user prompt. This
      // wins over the Phase C resume-restore path below — startup beats
      // resume on the same prompt.
      //
      // 日本語
      // フェーズ D-1: --worktree 付きで起動すると、llm.tsx が一度きりの通知を Config に置いておく。
      // ここでそれを消費し、トランスクリプトに表示するとともに次のユーザープロンプトにも注入する。
      // これは下のフェーズ C（resume 時の復元）経路より優先される — 同じプロンプトでは起動時の通知が resume に勝つ。
      const startupWorktreeNotice =
        config.consumePendingStartupWorktreeNotice();
      if (startupWorktreeNotice) {
        historyManager.addItem(
          { type: MessageType.INFO, text: startupWorktreeNotice },
          Date.now(),
        );
        pendingWorktreeNoticeRef.current = startupWorktreeNotice;
      }

      const resumedSessionData = config.getResumedSessionData();
      if (resumedSessionData) {
        const rawItems = buildResumedHistoryItems(resumedSessionData, config);
        const collapseOnResume =
          settings.merged.ui?.history?.collapseOnResume ?? false;
        const collapsePreviewCount =
          settings.merged.ui?.history?.collapsePreviewCount ?? 0;

        const historyItems = applyCollapsePolicyAndSummary(
          rawItems,
          collapseOnResume,
          collapsePreviewCount,
        );
        loadHistoryWithLatchReconciliation(historyItems, config.getSessionId());

        // Seed past identities already claimed by the resumed transcript.
        // 再開したトランスクリプトがすでに使用済みの過去の識別子（プロンプト番号など）を引き継いで初期値とする。
        seedPromptCount(
          computeResumedPromptCountSeed(
            resumedSessionData.conversation.messages,
            config.getSessionId(),
          ),
          computeResumedUserTurnCount(resumedSessionData.conversation.messages),
        );
      }

      // Restore the transcript before Mod diagnostics, without making input
      // or Mod startup wait for asynchronous session recovery. Reply and
      // thinking rows are offered only where the viewport can draw a committed
      // row again; the terminal scrollback cannot.
      //
      // 日本語
      // トランスクリプトを Mod の診断より先に復元するが、入力や Mod の起動を非同期のセッション復旧の完了待ちにはしない。
      // 返信行と思考行の提供は、確定済みの行を再描画できるビューポート（VP モード）の場合に限る。ターミナルのスクロールバックではそれができない。
      // 【補足】Mod はユーザーが追加できる UI/挙動の拡張（../services/interactive-mod-session.js）。
      void getInteractiveModSession(config)
        ?.initialize(
          useTerminalBuffer
            ? ['AbovePrompt', 'AssistantMessage', 'Thinking']
            : ['AbovePrompt'],
          { prompts: true, runsPrompts: true },
        )
        .catch(() => {});

      if (resumedSessionData) {
        const recovered = await config.loadPausedBackgroundAgents(
          config.getSessionId(),
        );
        if (recovered.length > 0) {
          historyManager.addItem(
            {
              type: MessageType.INFO,
              text: config
                .getBackgroundAgentResumeService()
                .buildRecoveredBackgroundAgentsNotice(recovered.length),
            },
            Date.now(),
          );
        }

        // Restore session name tag from custom title
        // カスタムタイトルからセッション名タグを復元する
        const title = config
          .getSessionService()
          .getSessionTitle(config.getSessionId());
        if (title) {
          setSessionName(title);
        }

        // Restore worktree context (shared logic — headless and ACP use
        // the same helper). Stale sidecars get cleaned up; live ones
        // produce an INFO message the model sees on the next turn.
        // Skipped when Phase D-1 already injected a --worktree startup
        // notice above (startup wins over resume on the same prompt).
        //
        // 日本語
        // ワークツリーのコンテキストを復元する（共通ロジック — ヘッドレスと ACP も同じヘルパーを使う）。
        // 古いサイドカーは掃除され、生存中のものは次のターンでモデルが見る INFO メッセージを生成する。
        // フェーズ D-1 で既に --worktree の起動通知を注入した場合はスキップする（同じプロンプトでは起動時が resume に勝つ）。
        if (!startupWorktreeNotice && !config.getShellExecutionSandbox?.()) {
          try {
            const sessionPath = config
              .getSessionService()
              .getWorktreeSessionPath(config.getSessionId());
            const restored = await restoreWorktreeContext(
              sessionPath,
              (err) => {
                // An ownership refusal means the session loads WITHOUT its
                // worktree binding — the model is never told the worktree
                // exists, so later edits land in the original checkout.
                // That must be visible, not a debug line.
                //
                // 日本語
                // 所有権による拒否は、セッションがワークツリーとの紐付けなしで読み込まれることを意味する —
                // モデルにワークツリーの存在が伝わらないので、以後の編集は元のチェックアウトに入ってしまう。
                // これはデバッグ行ではなく、目に見える形で示さなければならない。
                if (err instanceof WorktreeRestoreRefusedError) {
                  historyManager.addItem(
                    { type: MessageType.WARNING, text: err.message },
                    Date.now(),
                  );
                  return;
                }
                // eslint-disable-next-line no-console
                console.debug('worktree session restore warning:', err);
              },
              config.getSessionId(),
              config.getWorktreeRoot?.(),
            );
            if (restored.contextMessage) {
              // UI: show the notice in the transcript so the user knows.
              // UI: ユーザーが分かるよう、通知をトランスクリプトに表示する。
              historyManager.addItem(
                { type: MessageType.INFO, text: restored.contextMessage },
                Date.now(),
              );
              // Model: queue the notice for one-shot injection into the
              // next user prompt (consumed by handleFinalSubmit). The INFO
              // history item alone is UI-only — the model never sees it,
              // so without this it could resume editing the parent
              // checkout despite the user seeing the worktree path.
              //
              // 日本語
              // モデル: 次のユーザープロンプトへ一度だけ注入するよう通知をキューに入れる（handleFinalSubmit が消費）。
              // INFO 履歴項目だけでは UI 専用でモデルには見えないため、これが無いと、ユーザーにはワークツリーのパスが見えているのに
              // モデルは親のチェックアウトの編集を再開してしまう可能性がある。
              pendingWorktreeNoticeRef.current = restored.contextMessage;
            }
          } catch (error) {
            // Best-effort: failures here only affect UI hint visibility,
            // not the resumed conversation itself.
            //
            // 日本語
            // ベストエフォート: ここでの失敗は UI のヒント表示に影響するだけで、再開した会話そのものには影響しない。
            // eslint-disable-next-line no-console
            console.debug('worktree session restore failed:', error);
          }
        }
      }

      // Add this after resume restoration because loadHistory replaces the
      // current transcript. The notice should be visible in both fresh and
      // resumed sessions whenever durable scheduling is enabled.
      //
      // 日本語
      // loadHistory は現在のトランスクリプトを置き換えるので、resume の復元より後に追加する。
      // 永続スケジューリングが有効なら、新規セッションでも再開セッションでもこの通知が見えるようにする。
      if (scheduledTasksWarning) {
        historyManager.addItem(
          {
            type: MessageType.WARNING,
            text: scheduledTasksWarning,
          },
          Date.now(),
        );
      }
    })().catch((error: unknown) => {
      getInteractiveModSession(config)?.failStartup(error);
      debugLogger.error('Failed to initialize session:', error);
      historyManager.addItem(
        {
          type: MessageType.ERROR,
          text: `Failed to initialize session: ${sanitizeTerminalLine(getErrorMessage(error)).slice(0, 2000)}`,
        },
        Date.now(),
      );
    });

    // Register SessionEnd cleanup for process exit
    // プロセス終了時の SessionEnd クリーンアップ（フックの SessionEnd イベント発火）を登録する
    // 【補足】registerCleanup は ../utils/cleanup.js。登録した関数は終了時に runExitCleanup() でまとめて実行される。
    registerCleanup(async () => {
      try {
        await config
          .getHookSystem()
          ?.fireSessionEndEvent(SessionEndReason.PromptInputExit);
        debugLogger.debug('SessionEnd event completed successfully!!!');
      } catch (err) {
        debugLogger.error(`SessionEnd hook failed: ${err}`);
      }
    });

    registerCleanup(async () => {
      if (config.getShellExecutionSandbox?.()) return;
      const ideClient = await IdeClient.getInstance();
      await ideClient.disconnect();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config]);

  /**
   * PR-A wiring: progressive MCP availability.
   *
   * This effect does two coupled things, both gated on `configInitialized`:
   *
   * 1. **16ms batch-flush of `setTools()`**: as each MCP server completes
   *    discover, `McpClientManager` emits `mcp-client-update`. We coalesce
   *    these into at most one `LlmClient.setTools()` call per ~16ms
   *    window. With three MCP servers settling within a few ms of each
   *    other, the model sees one consolidated tool refresh instead of
   *    three back-to-back; with a server stream over 1s, the model sees
   *    each batch with at most one frame of lag (this is the gap the
   *    baseline measured at 6235 ms in three-mixed-mcp before PR-A).
   *
   * 2. **Deferred startup-profile finalize**: in PR-A's default mode
   *    MCP discovery runs in the background, so MCP-related profiler
   *    events arrive AFTER `input_enabled`. The profile file is held open
   *    until either the manager's discovery state reaches `COMPLETED`
   *    (all servers ready or failed) or `STARTUP_PROFILE_FINALIZE_CAP_MS`
   *    elapses (so a hung server doesn't keep the profile open forever).
   *
   * In legacy blocking mode (`QWEN_CODE_LEGACY_MCP_BLOCKING=1`) MCP
   * discovery already completed inside `config.initialize()`, so this
   * effect observes `MCPDiscoveryState.COMPLETED` immediately and finalizes
   * without waiting.
   *
   * 日本語
   * PR-A の配線: MCP の段階的な利用可能化。
   *
   * この effect は、互いに関連する 2 つのことを行い、どちらも `configInitialized` を条件とする:
   *
   * 1. **`setTools()` の 16ms バッチフラッシュ**: 各 MCP サーバーが探索を終えるたびに `McpClientManager` が
   *    `mcp-client-update` を発行する。これらをまとめ、約 16ms の窓あたり最大 1 回の `LlmClient.setTools()` 呼び出しにする。
   *    3 つの MCP サーバーが数ミリ秒以内に相次いで準備完了した場合、モデルは 3 回連続ではなく 1 回の統合されたツール更新を見る。
   *    サーバーが 1 秒以上にわたって順に完了する場合でも、モデルは各バッチを最大 1 フレームの遅れで見られる
   *    （これは PR-A 以前の three-mixed-mcp の基準計測で 6235ms あった差を埋めるもの）。
   *
   * 2. **起動プロファイル確定の遅延**: PR-A の既定モードでは MCP 探索がバックグラウンドで動くため、
   *    MCP 関連のプロファイラーイベントは `input_enabled` の後に届く。プロファイルファイルは、マネージャーの探索状態が
   *    `COMPLETED`（全サーバーが準備完了または失敗）に達するか、`STARTUP_PROFILE_FINALIZE_CAP_MS` が経過する
   *    （ハングしたサーバーがプロファイルを永遠に開いたままにしないため）まで開いたままにする。
   *
   * レガシーのブロッキングモード（`QWEN_CODE_LEGACY_MCP_BLOCKING=1`）では MCP 探索は `config.initialize()` 内で
   * 既に完了しているので、この effect は即座に `MCPDiscoveryState.COMPLETED` を観測し、待たずに確定する。
   * 【補足】setTools() はモデルに渡す関数宣言（Tool Calling 用のツール定義）一覧を作り直す処理（packages/core の LlmClient）。
   * 【補足】クリーンアップ関数（return () => ...）でイベント購読とタイマーを解除し、アンマウントや依存変化時のリークを防ぐ。
   */
  useEffect(() => {
    if (!isConfigInitialized) return undefined;
    const llmClient = config.getLlmClient();
    if (!llmClient) return undefined;

    const manager = config.getToolRegistry().getMcpClientManager();
    let flushTimer: NodeJS.Timeout | null = null;
    let finalized = false;

    const finalizeOnce = () => {
      if (finalized) return;
      finalized = true;
      finalizeStartupProfile(config.getSessionId());
    };

    // Runs the pending batched setTools() immediately and clears the timer.
    // Returns a promise that resolves when setTools() finishes so callers
    // can sequence subsequent work after `gemini_tools_updated` is
    // recorded into the startup profile.
    //
    // 日本語
    // 保留中のバッチ化された setTools() を即座に実行し、タイマーを解除する。
    // setTools() 完了時に resolve する Promise を返すので、呼び出し側は `gemini_tools_updated` が
    // 起動プロファイルに記録された後に後続処理を並べられる。
    const flushNow = (): Promise<void> => {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      // LlmClient.setTools() has no try/catch around warmAll() /
      // getFunctionDeclarations() / getChat().setTools(). A silent
      // discard here would make production tool-registration regressions
      // invisible, so route the error through debugLogger.
      //
      // 日本語
      // LlmClient.setTools() は warmAll() / getFunctionDeclarations() / getChat().setTools() を try/catch で囲んでいない。
      // ここで黙って捨てると本番環境でのツール登録の不具合が見えなくなるので、エラーを debugLogger に流す。
      return llmClient.setTools().catch((err) => {
        debugLogger.error(
          `setTools() batch-flush failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    };

    const scheduleFlush = () => {
      if (flushTimer !== null) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        void flushNow();
      }, MCP_BATCH_FLUSH_MS);
    };

    // Match the non-interactive entry points (`llm.tsx`, `session.ts`,
    // `acpAgent.ts`) which warn to stderr when MCP discovery completes with
    // failed servers. The interactive path can't use stderr (it would
    // collide with Ink's rendered output), so we route through
    // `debugLogger.warn` so it shows up under `QWEN_CODE_DEBUG=1` and in
    // the debug log file — matching the channel `setTools()` errors above
    // use. The MCP status footer pill already surfaces failures
    // continuously in the UI; this log is the actionable-on-debug record
    // wenshao asked for in round 7.
    //
    // 日本語
    // 非対話のエントリポイント（`llm.tsx`、`session.ts`、`acpAgent.ts`）は、失敗したサーバーがある状態で MCP 探索が
    // 完了すると stderr に警告を出しており、それに合わせる。対話経路では stderr を使えない（Ink の描画出力と衝突する）ので、
    // `debugLogger.warn` を通し、`QWEN_CODE_DEBUG=1` 時やデバッグログファイルに出るようにする —
    // 上の `setTools()` のエラーと同じチャネル。UI ではフッターの MCP ステータス表示（pill）が失敗を常時表示しているので、
    // このログはデバッグ時に対処できる記録として、レビュー第 7 ラウンドで wenshao が求めたもの。
    let failureSurfaced = false;
    const surfaceFailuresOnce = () => {
      if (failureSurfaced) return;
      failureSurfaced = true;
      const failedNames =
        typeof config.getFailedMcpServerNames === 'function'
          ? config.getFailedMcpServerNames()
          : [];
      if (failedNames.length > 0) {
        debugLogger.warn(
          `MCP server(s) failed to start: ${failedNames.join(', ')}. ` +
            `Continuing with built-in tools and any servers that did connect.`,
        );
      }
    };

    const onMcpUpdate = () => {
      if (manager.getDiscoveryState() === MCPDiscoveryState.COMPLETED) {
        // Discovery has settled. Flush the pending setTools() NOW (rather
        // than waiting for the 16ms batch timer) and only finalize after
        // it runs — `setTools()` emits the `gemini_tools_updated` event,
        // and finalizing before it fires would drop that event because
        // the module-level `finalized` guard suppresses every subsequent
        // record. That dropped event is what `gemini_tools_lag` is
        // derived from in the profile summary.
        //
        // 日本語
        // 探索が落ち着いた。保留中の setTools() を（16ms のバッチタイマーを待たず）今すぐフラッシュし、それが走った後でのみ
        // 確定する — `setTools()` が `gemini_tools_updated` イベントを発行するので、その前に確定すると、モジュールレベルの
        // `finalized` ガードがそれ以降の記録をすべて抑止するため、そのイベントが失われる。
        // その失われるイベントこそ、プロファイル要約の `gemini_tools_lag` の算出元である。
        surfaceFailuresOnce();
        void flushNow().finally(finalizeOnce);
      } else {
        scheduleFlush();
      }
    };

    // Legacy / no-MCP path: discovery already finished synchronously
    // inside config.initialize(), so finalize immediately and only keep
    // the flush listener around for late refreshes (e.g. SkillTool's
    // post-construction refreshSkills triggering setTools).
    //
    // 日本語
    // レガシー / MCP なしの経路: 探索は config.initialize() 内で同期的に既に完了しているので、即座に確定し、
    // 後から来る更新（例: SkillTool の構築後の refreshSkills が setTools を誘発する場合）のためにフラッシュ用リスナーだけ残しておく。
    if (manager.getDiscoveryState() === MCPDiscoveryState.COMPLETED) {
      surfaceFailuresOnce();
      finalizeOnce();
    }

    appEvents.on('mcp-client-update', onMcpUpdate);
    const finalizeCap = setTimeout(
      finalizeOnce,
      STARTUP_PROFILE_FINALIZE_CAP_MS,
    );

    return () => {
      appEvents.off('mcp-client-update', onMcpUpdate);
      if (flushTimer !== null) clearTimeout(flushTimer);
      clearTimeout(finalizeCap);
    };
  }, [isConfigInitialized, config]);

  // Track idle state via ref so the update handler can defer notifications
  // while the model is streaming, without triggering re-renders.
  // Note: isIdleRef.current is assigned after streamingState becomes available
  // (see the assignment below useLlmStream).
  //
  // 日本語
  // アイドル状態を ref で追跡し、更新通知ハンドラーがモデルのストリーミング中は通知を遅らせられるようにする
  // （再描画を起こさずに）。
  // 注: isIdleRef.current は streamingState が使えるようになった後で代入される（useLlmStream の下の代入を参照）。
  const isIdleRef = useRef(true);
  // Live content-area height, kept in a ref so useLlmStream (called above the
  // point where availableTerminalHeight is computed) can read the current value
  // when bounding the pending item's rendered height. terminalWidthRef pairs
  // with it so the commit loop reads width and height consistently (both live).
  //
  // 日本語
  // コンテンツ領域の現在の高さ。ref に保持しておくことで、useLlmStream（availableTerminalHeight を計算する位置より上で
  // 呼ばれる）が保留中項目の描画高さを制限する際に最新値を読める。terminalWidthRef はそれと対になり、
  // 確定（commit）ループが幅と高さを一貫して（どちらも最新値で）読めるようにする。
  const availableTerminalHeightRef = useRef(0);
  const terminalWidthRef = useRef(0);
  const updateHandlerRef = useRef<{
    cleanup: () => void;
    flush: () => void;
  } | null>(null);

  // 【補足】自動更新（新バージョン通知）のハンドラーを登録する。./handleAutoUpdate.js の setUpdateHandler が返すハンドラーの cleanup() で解除する。
  useEffect(() => {
    const handler = setUpdateHandler(
      historyManager.addItem,
      setUpdateInfo,
      isIdleRef,
    );
    updateHandlerRef.current = handler;
    return () => handler?.cleanup();
  }, [historyManager.addItem]);

  // Derive widths for InputPrompt using shared helper
  //
  // 日本語
  // 共通の補助関数を使って InputPrompt の各部分の幅を求める。
  const { inputWidth, suggestionsWidth } = useMemo(() => {
    const { inputWidth, suggestionsWidth } =
      calculatePromptWidths(terminalWidth);
    return { inputWidth, suggestionsWidth };
  }, [terminalWidth]);
  // Uniform width for bordered box components: accounts for margins and caps at 100
  // 枠付きボックスのコンポーネント用の統一幅: 左右マージンを考慮し、上限は 100
  const mainAreaWidth = Math.min(terminalWidth - 4, 100);
  const staticAreaMaxItemHeight = Math.max(terminalHeight * 4, 100);

  const isValidPath = useCallback((filePath: string): boolean => {
    try {
      return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
    } catch (_e) {
      return false;
    }
  }, []);

  const preferredEditor = usePreferredEditor();
  // 【補足】restoredSubmissionRef: キャンセル等で入力欄に戻した送信内容と、その由来情報（provenance）を保持する。
  // 【補足】ユーザーが戻された文字列を編集せずに再送信した場合は、元のモデル向けテキスト・一度きり通知などをそのまま再利用する。
  // 【補足】編集された場合は handleBufferChange で破棄し、「由来不明（ProvenanceUnavailable）」フラグを立てる。
  // 【補足】型は Pick<T, K>（T から K のプロパティだけを抜き出す型）と交差型（&）で作られている。
  const restoredSubmissionRef = useRef<
    | (Pick<
        QueuedUserSubmission,
        | 'modelText'
        | 'submittedPrompt'
        | 'displayText'
        | 'humanInput'
        | 'hasUnknownInput'
        | 'pasteExpansions'
      > & {
        /** Model-bound prompt, when it differs from what the buffer holds. （モデルに送るプロンプト。バッファの内容と異なる場合に設定される。） */
        modelSubmission?: string;
      })
    | null
  >(null);
  const [pendingPastes, setPendingPastes] = useState<Map<string, string>>(
    new Map(),
  );
  const submittedPromptProvenanceUnavailableRef = useRef(false);
  const humanInputProvenanceUnavailableRef = useRef(false);
  const setBufferTextRef = useRef<
    ReturnType<typeof useTextBuffer>['setText'] | null
  >(null);
  const invalidateSubmittedPromptProvenance = useCallback(() => {
    restoredSubmissionRef.current = null;
    submittedPromptProvenanceUnavailableRef.current = true;
    humanInputProvenanceUnavailableRef.current = true;
  }, []);
  const handleBufferChange = useCallback((text: string) => {
    if (text.length === 0) {
      if (
        restoredSubmissionRef.current !== null ||
        submittedPromptProvenanceUnavailableRef.current
      ) {
        setBufferTextRef.current?.('', { clearUndoHistory: true });
      }
      restoredSubmissionRef.current = null;
      submittedPromptProvenanceUnavailableRef.current = false;
      humanInputProvenanceUnavailableRef.current = false;
      return;
    }
    if (
      restoredSubmissionRef.current !== null &&
      restoredSubmissionRef.current.modelText !== text
    ) {
      humanInputProvenanceUnavailableRef.current =
        restoredSubmissionRef.current.hasUnknownInput === true ||
        restoredSubmissionRef.current.humanInput === undefined;
      restoredSubmissionRef.current = null;
      submittedPromptProvenanceUnavailableRef.current = true;
    }
  }, []);

  const buffer = useTextBuffer({
    initialText: '',
    viewport: { height: 10, width: inputWidth },
    stdin,
    setRawMode,
    isValidPath,
    shellModeActive,
    preferredEditor,
    onChange: handleBufferChange,
  });
  const setBufferText = buffer.setText;
  setBufferTextRef.current = setBufferText;
  const bufferRef = useRef(buffer);
  bufferRef.current = buffer;
  const pendingPastesRef = useRef(pendingPastes);
  pendingPastesRef.current = pendingPastes;
  // A typed prompt the Mods did not let in comes back to the composer with
  // its pastes collapsed, ahead of anything typed since, as typed text whose
  // provenance is gone.
  //
  // 日本語
  // Mod が受け付けなかった入力済みプロンプトは、貼り付け（paste）を折りたたんだ状態で、その後に入力された内容の前に置かれて
  // 入力欄に戻る。由来情報は失われ、普通に入力したテキストとして扱われる。
  const returnPrompt = useCallback(
    (text: string, pastes: ReadonlyMap<string, string> = new Map()) => {
      const draft = restorePasteDraft(text, pastes, pendingPastesRef.current);
      const current = bufferRef.current.text;
      invalidateSubmittedPromptProvenance();
      setPendingPastes(draft.pasteExpansions);
      bufferRef.current.setText(
        current ? `${draft.text}\n${current}` : draft.text,
      );
    },
    [invalidateSubmittedPromptProvenance],
  );
  // 【補足】プロンプトの一時退避（prompt stash）を、作業ディレクトリごとに一度だけ入力欄へ復元する（../services/prompt-stash.js）。
  const restoredPromptStashTargetsRef = useRef(new Set<string>());
  const promptStashTargetDir = config.getTargetDir();
  useEffect(() => {
    if (restoredPromptStashTargetsRef.current.has(promptStashTargetDir)) {
      return;
    }
    restoredPromptStashTargetsRef.current.add(promptStashTargetDir);
    restorePromptStash(promptStashTargetDir, buffer.text, (text) => {
      restoredSubmissionRef.current = null;
      submittedPromptProvenanceUnavailableRef.current = true;
      humanInputProvenanceUnavailableRef.current = true;
      buffer.setText(text);
    });
  }, [buffer, promptStashTargetDir]);

  // 【補足】↑キーで遡れる入力履歴（userMessages）を、今セッションの入力と過去セッションの保存分から組み立てる。
  useEffect(() => {
    const fetchUserMessages = async () => {
      const pastMessagesRaw = (await logger?.getPreviousUserMessages()) || [];
      const currentSessionUserMessages = realUserPromptTexts(
        historyManager.history,
      ).reverse();
      // Current-session messages are already newest-first; combining with past
      // messages gives a newest-first list. dedupeNewestFirst keeps the first
      // (newest) occurrence so resubmitting an old prompt promotes it to
      // "most recent" rather than leaving a stale copy at an older position.
      //
      // 日本語
      // 現在のセッションのメッセージは既に新しい順なので、過去のメッセージと連結すると新しい順の一覧になる。
      // dedupeNewestFirst は最初（最新）の出現を残すので、古いプロンプトを再送信するとそれが古い位置に残らず「最新」に繰り上がる。
      const combinedMessages = [
        ...currentSessionUserMessages,
        ...pastMessagesRaw,
      ];
      setUserMessages(dedupeNewestFirst(combinedMessages).reverse());
    };
    fetchUserMessages();
  }, [historyManager.history, logger]);

  // 【補足】historyRemountKey を 1 増やすと、MainContent の <Static> の key が変わり履歴領域が再マウント（再出力）される。
  const remountStaticHistory = useCallback(() => {
    setHistoryRemountKey((prev) => prev + 1);
  }, []);

  // In VP mode (ui.useTerminalBuffer) the React tree fully owns the visible
  // region via ink 7 native overflow clipping. The remount-key bump is
  // write-free but not inert: one-shot <Static> output keyed by it (agent
  // tab history in AgentChatContent) is only re-emitted on a bump.
  // refreshStatic must stay write-free in VP: ordinary callers (Ctrl+O,
  // model change, /clear, ...) get their visible refresh from the state
  // change that triggered them, and replaying the pre-change frame would
  // flash stale content. Only the wake/SIGCONT path (wakeRepaint below) does
  // a physical clear-and-replay, because there the terminal buffer may be
  // stale or rearranged while Ink both erases with a stale relative count
  // and skips redraws whose output is unchanged.
  //
  // 日本語
  // VP モード（ui.useTerminalBuffer）では、ink 7 のネイティブなオーバーフロークリッピングにより React ツリーが表示領域を完全に所有する。
  // 再マウントキーを進めることは書き込みを伴わないが、無害でもない: それをキーにした一度きりの <Static> 出力
  // （AgentChatContent のエージェントタブ履歴）は、キーが進んだときにのみ再出力される。
  // VP では refreshStatic は書き込みなしのままでなければならない: 通常の呼び出し元（Ctrl+O、モデル変更、/clear など）は
  // それを引き起こした状態変化から表示の更新を得ており、変化前のフレームを再生すると古い内容がちらつく。
  // 物理的な消去と再生を行うのはスリープ復帰/SIGCONT の経路（下の wakeRepaint）だけである。そこでは端末のバッファが
  // 古くなっていたり並び替わっていたりする可能性があり、しかも Ink は古い相対行数で消去しつつ、出力が変わらない再描画は省略するため。
  // 【補足】VP（Virtual Viewport）モード = 画面全体を React ツリーで管理する方式。非 VP（レガシー）モードは確定した履歴を
  // 【補足】Ink の <Static>（一度出力したら書き換えない追記専用領域 = ターミナルのスクロールバック）に流す方式。
  // 【補足】useState の初期化関数で一度だけ決め、セッション中は切り替えない。
  const [useTerminalBuffer] = useState(
    () =>
      initialUseVirtualViewport ??
      shouldUseVirtualViewport(
        settings.merged.ui?.useTerminalBuffer,
        config.getScreenReader(),
        isInteractiveTerminal(),
      ),
  );

  useEffect(() => {
    getInteractiveModSession(config)?.setPresentation({
      isFullscreen: useTerminalBuffer,
      columns: terminalWidth,
    });
  }, [config, useTerminalBuffer, terminalWidth]);

  // The VP post-shrink clear window (terminal-resize-reflow) wipes one-shot
  // <Static> content from the viewport just like the wake path; pair it with
  // the same remount bump so keyed statics (agent tab history) re-emit. The
  // window's CLEAR_VIEWPORT substitutes wipe the just-re-emitted statics on
  // every in-window redraw, so bump again once the window closes.
  //
  // 日本語
  // VP の縮小後クリア窓（terminal-resize-reflow）は、スリープ復帰経路と同様に一度きりの <Static> 内容をビューポートから消してしまう。
  // そこで同じ再マウントキーの更新と組み合わせ、キー付きの static（エージェントタブ履歴）が再出力されるようにする。
  // 窓の CLEAR_VIEWPORT による置き換えは、窓内の再描画のたびに再出力したばかりの static を消すので、窓が閉じた後にもう一度キーを進める。
  const prevTerminalWidthRef = useRef(terminalWidth);
  const shrinkRemountTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  useEffect(() => {
    const prev = prevTerminalWidthRef.current;
    prevTerminalWidthRef.current = terminalWidth;
    if (useTerminalBuffer && terminalWidth < prev) {
      remountStaticHistory();
      if (shrinkRemountTimerRef.current) {
        clearTimeout(shrinkRemountTimerRef.current);
      }
      // Slightly past CLEAR_WINDOW_MS (600) so the last window clear lands
      // before the re-emit.
      //
      // 日本語
      // CLEAR_WINDOW_MS（600）より少し後にして、最後の窓クリアが再出力より前に終わるようにする。
      shrinkRemountTimerRef.current = setTimeout(remountStaticHistory, 650);
    }
  }, [terminalWidth, useTerminalBuffer, remountStaticHistory]);
  useEffect(
    () => () => {
      if (shrinkRemountTimerRef.current) {
        clearTimeout(shrinkRemountTimerRef.current);
      }
    },
    [],
  );

  const showScrollbar = settings.merged.ui?.showScrollbar ?? true;
  // 【補足】refreshStatic: 非 VP モードではターミナル全体を消去（clearTerminal）してから履歴領域を再マウントし、履歴を描き直す。
  // 【補足】/clear、モデル変更、Ctrl+O、resume などから呼ばれる。
  const refreshStatic = useCallback(() => {
    if (!useTerminalBuffer) {
      stdout.write(ansiEscapes.clearTerminal);
    }
    // VP stays write-free for ordinary callers (/clear, model change, Ctrl+O,
    // ...): replaying the pre-change frame would flash stale content. Their
    // visible refresh comes from the state change that triggered them. The
    // wake/SIGCONT path repaints separately via useWakeRepaint below.
    //
    // 日本語
    // VP では通常の呼び出し元（/clear、モデル変更、Ctrl+O など）に対しては書き込みを行わない:
    // 変化前のフレームを再生すると古い内容がちらつく。表示の更新はそれを引き起こした状態変化から得られる。
    // スリープ復帰/SIGCONT の経路は下の useWakeRepaint で別途再描画する。
    remountStaticHistory();
  }, [useTerminalBuffer, remountStaticHistory, stdout]);

  // Wake/SIGCONT: the terminal buffer may be stale or rearranged, and Ink
  // both erases with a stale relative count and skips redraws whose output
  // is unchanged — so VP repaints by replaying the last frame over a clean
  // viewport (viewport-only: clearTerminal's 3J would destroy scrollback /
  // Warp history) and bumps the static remount key so one-shot <Static>
  // history (agent tabs) is re-emitted over the clear. Static mode uses the
  // ordinary refreshStatic. Selection extracted (buildWakeRepaint) for unit
  // coverage.
  //
  // 日本語
  // スリープ復帰/SIGCONT: 端末のバッファが古いか並び替わっている可能性があり、Ink は古い相対行数で消去しつつ、
  // 出力が変わらない再描画は省略する — そのため VP は、きれいにしたビューポート上で最後のフレームを再生して再描画し
  // （ビューポートのみ: clearTerminal の 3J はスクロールバックや Warp の履歴を消してしまう）、
  // static の再マウントキーを進めて一度きりの <Static> 履歴（エージェントタブ）を消去後に再出力させる。
  // Static（非 VP）モードは通常の refreshStatic を使う。選択ロジックは単体テストのため（buildWakeRepaint に）切り出している。
  const wakeRepaint = useMemo(
    () =>
      buildWakeRepaint({
        isVP: useTerminalBuffer,
        repaintViewport,
        refreshStatic,
        remountStaticHistory,
      }),
    [useTerminalBuffer, repaintViewport, refreshStatic, remountStaticHistory],
  );

  // Keep the static header in sync with model changes without polling.
  // Ink's <Static> output is append-only, so model changes must explicitly
  // clear and remount the static region to redraw the banner at the top.
  //
  // Two requirements pull in opposite directions:
  //   (a) refreshStatic() must NOT be called from inside a setState updater,
  //       because React.StrictMode double-invokes updaters in dev and we'd
  //       fire two clearTerminal writes per model swap.
  //   (b) setHistoryRemountKey (inside refreshStatic) and setCurrentModel
  //       MUST land in the SAME commit. MainContent's <Static> key is
  //       `${historyRemountKey}-${currentModel}` and its render-phase
  //       progressive-replay reset (lastRemountKey !== historyRemountKey)
  //       only fires when historyRemountKey changes. If currentModel
  //       changes first in its own render, Static remounts with the OLD
  //       remount key and the unreset (full-length) replayCount — i.e.
  //       a full-history Static render that bypasses progressive replay
  //       (the issue #3899 freeze regression). See PR #4119 review.
  //
  // Fix: side-effect lives in the event handler (NOT the updater); a ref
  // guard de-dupes same-model notifications. React batches the
  // setHistoryRemountKey (via refreshStatic) and setCurrentModel calls in
  // this event handler into a single commit, so the render-phase reset
  // and the Static remount happen together — no full-history flash.
  //
  // 日本語
  // ポーリングせずに、static のヘッダーをモデル変更に追従させる。
  // Ink の <Static> 出力は追記専用なので、モデル変更時は明示的に static 領域を消去・再マウントして先頭のバナーを描き直す必要がある。
  //
  // 相反する 2 つの要件がある:
  //   (a) refreshStatic() は setState の更新関数（updater）の中から呼んではならない。React.StrictMode は開発時に
  //       updater を 2 回呼ぶので、モデル切り替え 1 回につき clearTerminal の書き込みが 2 回発生してしまう。
  //   (b) setHistoryRemountKey（refreshStatic の中）と setCurrentModel は同じコミットに入らなければならない。
  //       MainContent の <Static> の key は `${historyRemountKey}-${currentModel}` で、描画フェーズでの
  //       段階的再生（progressive replay）のリセット（lastRemountKey !== historyRemountKey）は historyRemountKey が
  //       変わったときにしか発火しない。currentModel が先に単独の描画で変わると、Static は古い再マウントキーと
  //       リセットされていない（全長の）replayCount で再マウントされる — つまり段階的再生を迂回した履歴全体の
  //       Static 描画になる（issue #3899 のフリーズ回帰）。PR #4119 のレビューを参照。
  //
  // 解決策: 副作用は updater ではなくイベントハンドラーに置き、ref ガードで同じモデルの通知を重複排除する。
  // React はこのイベントハンドラー内の setHistoryRemountKey（refreshStatic 経由）と setCurrentModel の呼び出しを
  // 1 回のコミットにまとめる（バッチ処理）ので、描画フェーズのリセットと Static の再マウントが同時に起き、履歴全体のちらつきは起きない。
  const lastNotifiedModelRef = useRef(currentModel);
  useEffect(() => {
    const unsubscribe = config.onModelChange((model) => {
      if (lastNotifiedModelRef.current === model) {
        return;
      }
      lastNotifiedModelRef.current = model;
      refreshStatic();
      setCurrentModel(model);
    });
    return unsubscribe;
  }, [config, refreshStatic]);

  // 【補足】以下、各スラッシュコマンド（/theme、/approval-mode、/effort、/output-style、/auth など）に対応するダイアログの
  // 【補足】開閉状態とハンドラーを、専用のカスタムフックから受け取る。返り値は UIState / UIActions にまとめて子へ渡される。
  const {
    isThemeDialogOpen,
    openThemeDialog,
    handleThemeSelect,
    handleThemeHighlight,
  } = useThemeCommand(
    settings,
    setThemeError,
    historyManager.addItem,
    initializationResult.themeError,
    config,
  );

  const {
    isApprovalModeDialogOpen,
    openApprovalModeDialog,
    handleApprovalModeSelect,
  } = useApprovalModeCommand(settings, config, historyManager.addItem);

  const { isEffortDialogOpen, openEffortDialog, handleEffortSelect } =
    useEffortCommand(settings, config, historyManager.addItem);

  const {
    isOutputStyleDialogOpen,
    outputStyleChoices,
    openOutputStyleDialog,
    handleOutputStyleSelect,
  } = useOutputStyleCommand(settings, config, historyManager.addItem);

  // 【補足】認証方式が変わったとき（モデルも変わり得る）に、ヘッダーのモデル表示を更新して履歴領域を描き直す。
  const handleAuthChange = useCallback(() => {
    const model = config.getModel();
    lastNotifiedModelRef.current = model;
    refreshStatic();
    setCurrentModel(model);
  }, [config, refreshStatic]);

  const auth = useAuthCommand(
    settings,
    config,
    historyManager.addItem,
    handleAuthChange,
    initializationResult.skipStartupAuthDialog,
  );
  const { state: authState, actions: authActions } = auth;
  const { onAuthError, openAuthDialog, closeAuthDialog } = authActions;
  const { isAuthDialogOpen, isAuthenticating, pendingAuthType } = authState;

  useInitializationAuthError(
    initializationResult.skipStartupAuthDialog
      ? null
      : initializationResult.authError,
    onAuthError,
  );

  // Sync user tier from config when authentication changes
  // TODO: Implement getUserTier() method on Config if needed
  // useEffect(() => {
  //   if (authState === AuthState.Authenticated) {
  //     setUserTier(config.getUserTier());
  //   }
  // }, [config, authState]);
  //
  // 日本語
  // 認証状態が変わったときに config からユーザーティアを同期する
  // TODO: 必要なら Config に getUserTier() メソッドを実装する
  // （以下はコメントアウトされた実装案）

  // Check for enforced auth type mismatch
  // 強制された認証方式（enforcedType）との不一致を確認する
  useEffect(() => {
    // Check for initialization error first
    // まず初期化エラーを確認する
    // 【補足】【注意: 実装との差異】実際の処理は初期化エラーではなく現在の認証方式を取得しているだけで、コメントと内容が合っていない。
    const currentAuthType = config.getModelsConfig().getCurrentAuthType();

    if (
      settings.merged.security?.auth?.enforcedType &&
      currentAuthType &&
      settings.merged.security?.auth.enforcedType !== currentAuthType
    ) {
      onAuthError(
        t(
          'Authentication is enforced to be {{enforcedType}}, but you are currently using {{currentType}}.',
          {
            enforcedType: String(settings.merged.security?.auth.enforcedType),
            currentType: String(currentAuthType),
          },
        ),
      );
    }
  }, [settings.merged.security?.auth?.enforcedType, config, onAuthError]);

  const [editorError, setEditorError] = useState<string | null>(null);
  const {
    isEditorDialogOpen,
    openEditorDialog,
    handleEditorSelect,
    exitEditorDialog,
  } = useEditorSettings(
    settings,
    setEditorError,
    historyManager.addItem,
    config,
  );

  const { isSettingsDialogOpen, openSettingsDialog, closeSettingsDialog } =
    useSettingsCommand();
  const [isStatusLineDialogOpen, setStatusLineDialogOpen] = useState(false);
  const openStatusLineDialog = useCallback(
    () => setStatusLineDialogOpen(true),
    [],
  );
  const closeStatusLineDialog = useCallback(
    () => setStatusLineDialogOpen(false),
    [],
  );
  const [statusLineSettingsVersion, setStatusLineSettingsVersion] = useState(0);
  const [statusLineConfigOverride, setStatusLineConfigOverride] = useState<
    StatusLinePresetConfig | undefined
  >(undefined);
  const notifyStatusLineSettingsChanged = useCallback(
    (newConfig: StatusLinePresetConfig) => {
      setStatusLineConfigOverride(newConfig);
      setStatusLineSettingsVersion((version) => version + 1);
    },
    [],
  );
  const { isMemoryDialogOpen, openMemoryDialog, closeMemoryDialog } =
    useMemoryDialog();

  const {
    isModelDialogOpen,
    isFastModelMode,
    isAdvisorModelMode,
    isVoiceModelMode,
    isVisionModelMode,
    isCompactionModelMode,
    isImageModelMode,
    modelDialogPersistScope,
    openModelDialog,
    closeModelDialog,
  } = useModelCommand();
  const { activeArenaDialog, openArenaDialog, closeArenaDialog } =
    useArenaCommand();

  // Session name state (set via /rename, restored on /resume)
  // セッション名の状態（/rename で設定され、/resume で復元される）
  const [sessionName, setSessionName] = useState<string | null>(null);

  useEffect(() => {
    const chatRecordingService = config.getChatRecordingService();
    if (!chatRecordingService?.setTitleRecordedCallback) return;

    // Chain with existing callback (e.g., Session's ACP notification)
    // 既存のコールバック（例: Session の ACP 通知）とつなげる（チェーンする）
    const existingCallback = chatRecordingService.getTitleRecordedCallback();
    chatRecordingService.setTitleRecordedCallback(
      (customTitle, source, sessionId) => {
        existingCallback?.(customTitle, source, sessionId);
        if (sessionId === config.getSessionId()) {
          setSessionName(customTitle);
        }
      },
    );

    return () => {
      // Restore original callback on unmount
      // アンマウント時に元のコールバックを戻す
      chatRecordingService.setTitleRecordedCallback(existingCallback);
    };
  }, [config]);

  // 【補足】チャット記録（セッションの永続化）に失敗したら、履歴に警告を出す。返り値の購読解除関数が effect のクリーンアップになる。
  useEffect(() => {
    if (typeof config.onChatRecordingFailure !== 'function') return;
    return config.onChatRecordingFailure(() => {
      addHistoryItem(
        {
          type: MessageType.WARNING,
          text: t(TUI_CHAT_RECORDING_FAILURE_MESSAGE),
        },
        Date.now(),
      );
    });
  }, [addHistoryItem, config]);

  useEffect(() => {
    // Surface the fail-closed project-hook gate instead of letting hooks
    // stop silently after the explicit-trust requirement.
    //
    // 日本語
    // プロジェクトフックが明示的な信頼を必要とするようになった後に黙って止まるのではなく、
    // フェイルクローズ（fail-closed）なプロジェクトフックのゲートを表示する。
    // 【補足】プロジェクト（.qwen/settings.json）のフックは、フォルダーが明示的に信頼されていないと読み込まれない。その旨の警告を起動時に 1 回出す。
    if (
      !config.isInteractive() ||
      config.isExplicitlyTrustedFolder() ||
      config.getBareMode() ||
      config.isSafeMode() ||
      // With every hook disabled the trust gate is not why they are absent.
      // すべてのフックが無効なら、信頼ゲートはフックが無い理由ではない。
      config.getDisableAllHooks() ||
      // Warn only when the hooks really are withheld: the execution accessor
      // serves an approved block despite the trust gate. `pending === false`
      // alone is not "approved" — it also means "nothing to approve" (an
      // untrusted folder with the trust feature on), the case this warning
      // exists for.
      //
      // 日本語
      // フックが本当に保留されているときだけ警告する: 実行用アクセサーは、信頼ゲートがあっても承認済みブロックを返す。
      // `pending === false` だけでは「承認済み」とは言えない — 「承認すべきものが無い」（信頼機能がオンで未信頼のフォルダー）
      // という意味もあり、この警告はまさにその場合のためにある。
      config.getProjectHooks() !== undefined
    ) {
      return;
    }
    const projectHooks = settings.workspace?.settings?.hooks;
    if (
      !projectHooks ||
      typeof projectHooks !== 'object' ||
      Object.keys(projectHooks).length === 0
    ) {
      return;
    }
    addHistoryItem(
      {
        type: MessageType.WARNING,
        text:
          config.isProjectHooksApprovalGated() &&
          config.isProjectHooksPendingApproval()
            ? t(
                'Project hooks in .qwen/settings.json were not loaded. Approve them in the dialog, or enable security.folderTrust.enabled and trust the folder.',
              )
            : t(
                'Project hooks in .qwen/settings.json were not loaded: this folder is not explicitly trusted. Enable security.folderTrust.enabled and trust the folder to run them.',
              ),
      },
      Date.now(),
    );
    // Startup notice only; later trust changes take effect on restart/reload.
    // 起動時の通知のみ。その後の信頼状態の変更は再起動/再読み込みで反映される。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config]);

  // 【補足】clearPendingStateRef は後で定義される実体（保留状態クリア関数）を入れる箱。resume/branch のフックへ先に渡すため ref 経由にしている。
  const clearPendingStateRef = useRef<() => void>(() => {});
  const clearPendingStateFromRef = useCallback(
    () => clearPendingStateRef.current(),
    [],
  );

  const {
    isResumeDialogOpen,
    resumeMatchedSessions,
    openResumeDialog,
    closeResumeDialog,
    handleResume,
  } = useResumeCommand({
    config,
    settings,
    historyManager,
    // Route the interactive /resume through the latch-reconciling wrapper
    // so same-id resume (no sessionId change → no effect re-arm) still
    // re-arms the latch when the rebuilt history has no announcement.
    //
    // 日本語
    // 対話の /resume をラッチ整合用ラッパー経由にし、同一 ID の resume（sessionId が変わらない → effect による再設定が起きない）でも、
    // 再構築した履歴に告知が無ければラッチが再設定されるようにする。
    loadHistory: loadHistoryWithLatchReconciliation,
    startNewSession,
    seedPromptCount,
    clearPendingState: clearPendingStateFromRef,
    setSessionName,
    remount: refreshStatic,
  });

  const { handleBranch } = useBranchCommand({
    config,
    settings,
    historyManager,
    startNewSession,
    seedPromptCount,
    clearPendingState: clearPendingStateFromRef,
    setSessionName,
    remount: refreshStatic,
  });

  const {
    isDeleteDialogOpen,
    openDeleteDialog,
    closeDeleteDialog,
    handleDelete,
    handleDeleteMany,
  } = useDeleteCommand({
    config,
    addItem: historyManager.addItem,
    logger,
  });

  const [isHelpDialogOpen, setHelpDialogOpen] = useState(false);
  const [activeHelpTab, setHelpTab] = useState<
    'general' | 'commands' | 'custom-commands'
  >('general');
  const openHelpDialog = useCallback(() => setHelpDialogOpen(true), []);
  const closeHelpDialog = useCallback(() => setHelpDialogOpen(false), []);

  const { vimEnabled } = useVimModeState();
  const { toggleVimEnabled } = useVimModeActions();

  useLayoutEffect(() => {
    if (vimEnabled && buffer.text.length > 0) {
      // Vim edits cannot preserve Hook provenance. Register pastes separately
      // invalidate human origin at the mutation site.
      //
      // 日本語
      // Vim の編集ではフック由来の情報（provenance）を保てない。レジスタからの貼り付けは、変更箇所で別途人間由来であることを無効化する。
      submittedPromptProvenanceUnavailableRef.current = true;
    }
  }, [buffer.text, vimEnabled]);

  const {
    isSubagentCreateDialogOpen,
    openSubagentCreateDialog,
    closeSubagentCreateDialog,
  } = useSubagentCreateDialog();
  const {
    isAgentsManagerDialogOpen,
    openAgentsManagerDialog,
    closeAgentsManagerDialog,
  } = useAgentsManagerDialog();
  const {
    isSkillsManagerDialogOpen,
    openSkillsManagerDialog,
    closeSkillsManagerDialog,
  } = useSkillsManagerDialog();
  const {
    isExtensionsManagerDialogOpen,
    openExtensionsManagerDialog,
    closeExtensionsManagerDialog,
  } = useExtensionsManagerDialog();
  const { isMcpDialogOpen, openMcpDialog, closeMcpDialog } = useMcpDialog();
  const { isHooksDialogOpen, openHooksDialog, closeHooksDialog } =
    useHooksDialog();
  const { isStatsDialogOpen, openStatsDialog, closeStatsDialog } =
    useStatsDialog();

  // Ref bridges: these callbacks are defined later, but slashCommandActions
  // needs them now. The refs let the useMemo capture stable function pointers
  // whose implementations are swapped in once the real callbacks exist.
  //
  // 日本語
  // ref によるブリッジ: これらのコールバックは後で定義されるが、slashCommandActions は今それを必要とする。
  // ref を使うことで useMemo は安定した関数参照を捕まえておき、本物のコールバックができた時点で中身を差し替えられる。
  const openRewindSelectorRef = useRef<(origin?: 'slash-command') => void>(
    () => {},
  );
  const cancelOngoingRequestRef = useRef<() => void>(() => {});

  // /diff opens a per-turn diff dialog. Unlike rewind, no double-press or
  // history-bound guard is needed, so the open/close handlers can live here
  // (no ref bridge required).
  //
  // 日本語
  // /diff はターンごとの差分ダイアログを開く。rewind と違い、二度押しや履歴に紐づくガードが不要なので、
  // 開閉ハンドラーはここに置ける（ref ブリッジは不要）。
  const [isDiffDialogOpen, setIsDiffDialogOpen] = useState(false);
  const openDiffDialog = useCallback(() => {
    setIsDiffDialogOpen(true);
  }, []);
  const closeDiffDialog = useCallback(() => {
    setIsDiffDialogOpen(false);
  }, []);

  // Skill-review dialog: confirms auto-generated skills before they enter the
  // skill library. This state is populated by the skill-review subscription
  // effect below; the dialog component itself lives in SkillReviewDialog.tsx.
  //
  // 日本語
  // スキルレビューダイアログ: 自動生成されたスキルをスキルライブラリに入れる前に確認する。
  // この状態は下のスキルレビュー購読の effect が設定する。ダイアログのコンポーネント本体は SkillReviewDialog.tsx にある。
  const [isSkillReviewDialogOpen, setIsSkillReviewDialogOpen] = useState(false);
  const [skillReviewPending, setSkillReviewPending] =
    useState<UIState['skillReviewPending']>(null);
  // Batches the user dismissed via Esc ("decide later"), so the idle effect
  // doesn't immediately reopen them. A Set (not a single value) so dismissing
  // batch B can't accidentally re-arm a still-dismissed batch A.
  //
  // 日本語
  // ユーザーが Esc で却下した（「後で決める」）バッチ。アイドル時の effect がすぐに再表示しないようにする。
  // 単一の値ではなく Set にしているのは、バッチ B を却下したときに、まだ却下中のバッチ A を誤って再表示可能にしないため。
  const skillReviewDismissedTaskIdsRef = useRef<Set<string>>(new Set());
  // Esc: defer the current batch — record it and close.
  // Esc: 現在のバッチを保留する — 記録して閉じる。
  const dismissSkillReviewDialog = useCallback(() => {
    if (skillReviewPending) {
      skillReviewDismissedTaskIdsRef.current.add(skillReviewPending.taskId);
    }
    setIsSkillReviewDialogOpen(false);
  }, [skillReviewPending]);
  // Worked through the batch (keep/discard/all): close WITHOUT marking it
  // dismissed, so if some accepts failed the unresolved skills can reopen.
  //
  // 日本語
  // バッチを最後まで処理した（保持/破棄/すべて）: 却下済みとしては記録せずに閉じる。
  // そうすれば、一部の受け入れが失敗していた場合に未解決のスキルで再度開ける。
  const closeSkillReviewDialog = useCallback(
    () => setIsSkillReviewDialogOpen(false),
    [],
  );
  const acceptPendingSkill = useCallback(
    (skillName: string) => {
      if (!skillReviewPending) return;
      void config
        .getMemoryManager()
        .acceptPendingSkillFromTask(skillReviewPending.taskId, skillName)
        .catch(() => {
          // Failure is logged in the manager; swallow here so an unhandled
          // rejection doesn't surface in the UI. The skill stays pending.
          //
          // 日本語
          // 失敗はマネージャー側でログ済み。ここで握りつぶし、未処理の Promise 拒否（unhandled rejection）が UI に出ないようにする。スキルは保留のまま残る。
        });
    },
    [config, skillReviewPending],
  );
  const rejectPendingSkill = useCallback(
    (skillName: string) => {
      if (!skillReviewPending) return;
      void config
        .getMemoryManager()
        .rejectPendingSkillFromTask(skillReviewPending.taskId, skillName)
        .catch(() => {
          // Failure is logged in the manager; swallow here so an unhandled
          // rejection doesn't surface in the UI. The skill stays pending.
          //
          // 日本語
          // 失敗はマネージャー側でログ済み。ここで握りつぶし、未処理の Promise 拒否（unhandled rejection）が UI に出ないようにする。スキルは保留のまま残る。
        });
    },
    [config, skillReviewPending],
  );

  // Subscribe to skill-review task changes and keep skillReviewPending in sync.
  // スキルレビュータスクの変化を購読し、skillReviewPending を同期させ続ける。
  // 【補足】MemoryManager（コア側）が管理する 'skill-review' タスクのうち、pendingSkills（承認待ちスキル）を持つものを探して UI 状態に反映する。
  useEffect(() => {
    const mgr = config.getMemoryManager();
    const projectRoot = config.getProjectRoot();
    // Skip the state update (and the re-render of every UIState consumer) when
    // the pending set hasn't actually changed — skill-review notifications fire
    // for unrelated transitions too.
    //
    // 日本語
    // 保留中の集合が実際には変わっていない場合は状態更新（と UIState を使う全コンポーネントの再描画）をスキップする —
    // スキルレビューの通知は無関係な状態遷移でも発火するため。
    // 【補足】lastSig は「タスク ID + スキル名一覧」を連結したシグネチャ（署名）文字列で、前回値との比較に使う。
    let lastSig = '';
    const refresh = () => {
      const tasks = mgr.listTasksByType('skill-review', projectRoot);
      const withPending = tasks.find((tk) => {
        const p = tk.metadata?.['pendingSkills'];
        return Array.isArray(p) && p.length > 0;
      });
      if (!withPending) {
        if (lastSig !== '') {
          lastSig = '';
          setSkillReviewPending(null);
        }
        return;
      }
      const pendingSkills = withPending.metadata!['pendingSkills'] as Array<{
        name: string;
        description: string;
        stagedManifestPath: string;
      }>;
      const sig = `${withPending.id}|${pendingSkills
        .map((p) => p.name)
        .join(' ')}`;
      if (sig === lastSig) return;
      lastSig = sig;
      setSkillReviewPending({
        taskId: withPending.id,
        skills: pendingSkills.map((p) => ({
          name: p.name,
          description: p.description,
          stagedManifestPath: p.stagedManifestPath,
        })),
      });
    };
    const unsub = mgr.subscribe(refresh, { taskType: 'skill-review' });
    refresh();
    return unsub;
  }, [config]);

  // 【補足】スラッシュコマンド処理（useSlashCommandProcessor）に渡す「UI 操作」の集合。/auth、/theme、/quit などのコマンド実装
  // 【補足】（packages/cli/src/ui/commands/*）が、ここに含まれる関数を通じてダイアログを開いたり終了処理をしたりする。
  // 【補足】useMemo で包むのは、依存が変わらない限り同じオブジェクト参照を保ち、下流の再計算や再描画を抑えるため。
  const slashCommandActions = useMemo(
    () => ({
      openAuthDialog,
      openThemeDialog,
      openEditorDialog,
      openMemoryDialog,
      openSettingsDialog,
      openStatusLineDialog,
      openModelDialog,
      openTrustDialog,
      openArenaDialog,
      openPermissionsDialog,
      openApprovalModeDialog,
      openEffortDialog,
      openOutputStyleDialog,
      // 【補足】quit: 実行中のリクエストを中断 → 終了メッセージを表示 → 少し待ってから終了時クリーンアップを実行してプロセスを終了する。
      quit: (messages: HistoryItem[]) => {
        prepareFileWatchersForProcessExit();
        try {
          cancelOngoingRequestRef.current();
        } catch (error) {
          debugLogger.debug('Failed to cancel request while quitting:', error);
        }
        setQuittingMessages(messages);
        // Signal the client to skip background memory tasks (extract, dream,
        // skill review) so the process can exit without spawning new agent
        // work during the exit window.
        //
        // 日本語
        // クライアントにバックグラウンドのメモリ処理（抽出、dream、スキルレビュー）をスキップするよう合図し、
        // 終了処理の間に新たなエージェント処理を起動せずにプロセスを終了できるようにする。
        config.getLlmClient()?.requestShutdown();
        setTimeout(async () => {
          await runExitCleanup();
          await exitCleanly(0);
        }, 100);
      },
      setDebugMessage,
      dispatchExtensionStateUpdate,
      addConfirmUpdateExtensionRequest,
      openSubagentCreateDialog,
      openAgentsManagerDialog,
      openSkillsManagerDialog,
      openExtensionsManagerDialog,
      openMcpDialog,
      openHooksDialog,
      openStatsDialog,
      openResumeDialog,
      openRewindSelector: (origin?: 'slash-command') =>
        openRewindSelectorRef.current(origin),
      openDiffDialog,
      handleResume,
      handleBranch,
      openDeleteDialog,
      openHelpDialog,
      clearPendingState: () => clearPendingStateRef.current(),
    }),
    [
      openAuthDialog,
      openThemeDialog,
      openEditorDialog,
      openMemoryDialog,
      openSettingsDialog,
      openStatusLineDialog,
      openModelDialog,
      openArenaDialog,
      setDebugMessage,
      dispatchExtensionStateUpdate,
      openTrustDialog,
      openPermissionsDialog,
      openApprovalModeDialog,
      openEffortDialog,
      openOutputStyleDialog,
      addConfirmUpdateExtensionRequest,
      openSubagentCreateDialog,
      openAgentsManagerDialog,
      openSkillsManagerDialog,
      openExtensionsManagerDialog,
      openMcpDialog,
      openHooksDialog,
      openStatsDialog,
      openResumeDialog,
      handleResume,
      handleBranch,
      openDeleteDialog,
      openHelpDialog,
      openDiffDialog,
      config,
    ],
  );

  // 【補足】useSlashCommandProcessor（./hooks/slashCommandProcessor.js）: 「/」で始まる入力を解析してコマンドを実行するフック。
  // 【補足】btwItem は /btw（応答中に割り込みで質問する副問い合わせ）の表示項目。
  const {
    handleSlashCommand,
    slashCommands,
    recentSlashCommands,
    pendingHistoryItems: pendingSlashCommandHistoryItems,
    btwItem,
    setBtwItem,
    cancelBtw,
    cancelSlashCommand,
    isCommandCancellationBlocked,
    isCommandCommitting,
    commandCancellationBlocked,
    commandContext,
    shellConfirmationRequest,
    confirmationRequest,
    reloadCommands,
  } = useSlashCommandProcessor(
    config,
    settings,
    historyManager.history,
    historyManager.addItem,
    historyManager.clearItems,
    loadHistoryWithLatchReconciliation,
    refreshStatic,
    toggleVimEnabled,
    setIsProcessing,
    isIdleRef,
    setMemoryFileCount,
    slashCommandActions,
    extensionsUpdateStateInternal,
    isConfigInitialized,
    logger,
    historyManager.updateItem,
    setSessionName,
    extensionRefreshState,
  );

  // onDebugMessage should log to debug logfile, not update footer debugMessage
  // onDebugMessage はフッターの debugMessage を更新せず、デバッグログファイルに出力すべきもの
  const onDebugMessage = useCallback(
    (message: string) => {
      config.getDebugLogger().debug(message);
    },
    [config],
  );

  // 【補足】ワークツリー終了ダイアログ（WorktreeExitDialog）の選択結果を処理する。
  // 【補足】'keep' はワークツリーを残して /quit、'remove' は所有者確認のうえワークツリーとブランチを削除して /quit、'cancel' は閉じるだけ。
  // 【補足】削除に失敗した場合は終了せずにセッションに留まり、エラーを履歴に表示する。
  const handleWorktreeExit = useCallback(
    async (choice: 'keep' | 'remove' | 'cancel') => {
      if (choice === 'cancel') {
        setShowWorktreeExitDialog(false);
        return;
      }
      setShowWorktreeExitDialog(false);
      if (choice === 'remove' && config.getShellExecutionSandbox?.()) {
        historyManager.addItem(
          {
            type: MessageType.ERROR,
            text: 'Worktree removal is unavailable in tool sandbox.',
          },
          Date.now(),
        );
        return;
      }
      if (choice === 'remove' && activeWorktree) {
        try {
          // Anchor at the repo top-level (captured at enter time) rather
          // than the current targetDir — when the CLI was launched from
          // a monorepo subdirectory, `config.getTargetDir()` is that
          // subdir but the worktree lives at `<repoRoot>/.qwen/worktrees/`,
          // so a service rooted at the subdir would never find it. (PR
          // #4174 review finding 3252368637.)
          //
          // 日本語
          // 現在の targetDir ではなく、（ワークツリーに入った時点で記録した）リポジトリのトップレベルを基点にする —
          // CLI がモノレポのサブディレクトリから起動された場合、`config.getTargetDir()` はそのサブディレクトリだが、
          // ワークツリーは `<repoRoot>/.qwen/worktrees/` にあるので、サブディレクトリを基点にしたサービスでは見つけられない。
          // （PR #4174 のレビュー指摘 3252368637。）
          const svc = new GitWorktreeService(activeWorktree.originalCwd, {
            worktreeRoot: config.getWorktreeRoot?.(),
          });
          // Ownership guard — read the in-worktree session marker and
          // refuse to remove a worktree owned by a different session
          // (stale sidecar, copied state from another machine, etc.).
          // Mirrors the guard ExitWorktreeTool applies on the model
          // path; without it the dialog could destroy a worktree it
          // doesn't own. (PR #4174 review #3259975247.)
          //
          // 日本語
          // 所有権ガード — ワークツリー内のセッションマーカーを読み、別のセッションが所有するワークツリーの削除を拒否する
          // （古いサイドカー、別マシンからコピーした状態など）。モデル経路で ExitWorktreeTool が適用するガードと同じ。
          // これが無いと、ダイアログが自分の所有でないワークツリーを破壊しかねない。（PR #4174 レビュー #3259975247。）
          // 【補足】所有者のセッションがまだ動いているか確認できない（チェックが例外）場合は、安全側に倒して「動作中」とみなす（return true）。
          const owner = await readWorktreeSessionMarker(activeWorktree.path);
          const currentSessionId = config.getSessionId();
          if (owner !== null && owner !== currentSessionId) {
            const ownerActive = await isSessionRuntimeActive(owner, [
              activeWorktree.originalCwd,
              activeWorktree.path,
            ]).catch((error) => {
              config
                .getDebugLogger()
                .warn(
                  `Worktree owner runtime check failed for ${owner}: ${error}`,
                );
              return true;
            });
            if (ownerActive) {
              historyManager.addItem(
                {
                  type: MessageType.ERROR,
                  text:
                    `Refusing to remove worktree "${activeWorktree.slug}" — ` +
                    `it was created by a different session (owner=${owner}). ` +
                    `Resume the owning session to drop it, or remove it ` +
                    `manually with \`git worktree remove ${activeWorktree.path}\`.`,
                },
                Date.now(),
              );
              return;
            }
          }
          // The user just clicked Remove on a dialog that already showed
          // the dirty-state and unmerged-commit counts ("discards N
          // commits, M files"). Force-delete the branch to honour that
          // intent — without it, `git branch -d` refuses unmerged
          // commits and the branch is silently preserved, contradicting
          // the dialog text. (Finding 3252368640 part 2.)
          //
          // 日本語
          // ユーザーは、未コミットの変更数と未マージのコミット数（「N 件のコミット、M 件のファイルを破棄」）を表示済みのダイアログで
          // 「削除」を押したばかりである。その意図を尊重してブランチを強制削除する — これが無いと `git branch -d` は
          // 未マージのコミットを理由に拒否し、ブランチが黙って残り、ダイアログの文言と矛盾する。（指摘 3252368640 の後半。）
          const result = await svc.removeUserWorktree(activeWorktree.slug, {
            deleteBranch: true,
            forceDeleteBranch: true,
            branchOwned:
              activeWorktree.branch !== '' &&
              activeWorktree.branch ===
                worktreeBranchForSlug(activeWorktree.slug),
            baseCommit:
              activeWorktree.worktreeBase ?? activeWorktree.originalHeadCommit,
          });
          // removeUserWorktree returns {success, error} on failure — it
          // does NOT throw — so the previous try/catch never tripped on
          // a soft failure. If removal failed, leave the sidecar intact
          // so the next --resume can still see the worktree. Surface
          // the error in history and stay in the session so the user
          // can decide what to do (retry via exit_worktree, fix the
          // underlying problem, or force-quit). Previously the dialog
          // silently /quit on failure, contradicting the "discards N
          // commits, M files" intent the user clicked Remove on.
          // (Findings 3252368640 part 1 + 3256237933.)
          //
          // 日本語
          // removeUserWorktree は失敗時に {success, error} を返し、例外は投げない — そのため以前の try/catch は
          // ソフトな失敗では一度も発動しなかった。削除に失敗した場合はサイドカーをそのまま残し、次の --resume でも
          // ワークツリーが見えるようにする。エラーを履歴に表示してセッションに留まり、ユーザーが対処を選べるようにする
          // （exit_worktree で再試行、原因を修正、または強制終了）。以前は失敗時にダイアログが黙って /quit しており、
          // ユーザーが「削除」を押した「N 件のコミット、M 件のファイルを破棄」という意図と矛盾していた。
          // （指摘 3252368640 の前半 + 3256237933。）
          if (!result.success) {
            historyManager.addItem(
              {
                type: MessageType.ERROR,
                text:
                  `Failed to remove worktree "${activeWorktree.slug}": ` +
                  `${result.error ?? 'unknown error'}. The worktree is ` +
                  `still on disk; use \`exit_worktree\` to retry or ` +
                  `remove it manually with \`git worktree remove\`.`,
              },
              Date.now(),
            );
            return;
          }
          await clearWorktreeSession(
            config
              .getSessionService()
              .getWorktreeSessionPath(config.getSessionId()),
          );
        } catch (error) {
          // Hard failure (e.g. git binary missing, GitWorktreeService
          // constructor threw). Same treatment as the soft failure
          // path: surface to the user and stay alive — silent /quit
          // here would leave the user wondering whether the worktree
          // was actually removed.
          //
          // 日本語
          // ハードな失敗（例: git バイナリが無い、GitWorktreeService のコンストラクターが例外を投げた）。
          // ソフトな失敗の経路と同じ扱い: ユーザーに表示して生存し続ける — ここで黙って /quit すると、
          // ワークツリーが本当に削除されたのかユーザーには分からなくなる。
          historyManager.addItem(
            {
              type: MessageType.ERROR,
              text:
                `Worktree removal failed for "${activeWorktree.slug}": ` +
                `${error instanceof Error ? error.message : String(error)}. ` +
                `Use \`exit_worktree\` or remove it manually.`,
            },
            Date.now(),
          );
          return;
        }
      }
      handleSlashCommand('/quit');
    },
    [activeWorktree, config, handleSlashCommand, historyManager],
  );

  // 【補足】performMemoryRefresh: 階層的メモリ（QWEN.md などのコンテキストファイル）をディスクから読み直し、Config に反映する。
  // 【補足】/memory refresh などから呼ばれ、useLlmStream にも渡される。読み込みは ../config/config.js の loadHierarchicalMemory()。
  const performMemoryRefresh = useCallback(async () => {
    // Safe mode: skip all context file loading, matching refreshHierarchicalMemory()
    // セーフモード: コンテキストファイルの読み込みをすべてスキップする。refreshHierarchicalMemory() と同じ挙動。
    if (config.isSafeMode()) {
      config.setUserMemory('');
      config.setMemoryFileCount(0);
      config.setContextFilePaths([]);
      config.setConditionalRulesRegistry(
        new ConditionalRulesRegistry([], config.getWorkingDir()),
      );
      setMemoryFileCount(0);
      historyManager.addItem(
        {
          type: MessageType.INFO,
          text: 'Safe mode active — skipping context file refresh.',
        },
        Date.now(),
      );
      return;
    }

    historyManager.addItem(
      {
        type: MessageType.INFO,
        text: 'Refreshing hierarchical memory (QWEN.md or other context files)...',
      },
      Date.now(),
    );
    try {
      const {
        memoryContent,
        fileCount,
        contextFilePaths,
        conditionalRules,
        projectRoot,
      } = await loadHierarchicalMemory(
        config.getWorkingDir(),
        settings.merged.context?.loadFromIncludeDirectories
          ? config.getWorkspaceContext().getDirectories()
          : [],
        config.getFileService(),
        config.getExtensionContextFilePaths(),
        config.isTrustedFolder(),
        settings.merged.context?.importFormat || 'tree', // Use setting or default to 'tree' （設定値を使い、未設定なら 'tree' を既定にする）
        config.getContextRuleExcludes(),
        {
          loadReason: 'refresh',
          extensionRuleSources: config.getExtensionRuleSources(),
          onInstructionsLoaded: createInstructionsLoadedCallback(() =>
            config.getHookSystem(),
          ),
        },
      );

      config.setUserMemory(memoryContent);
      config.setMemoryFileCount(fileCount);
      config.setContextFilePaths(contextFilePaths);
      config.setConditionalRulesRegistry(
        new ConditionalRulesRegistry(conditionalRules, projectRoot),
      );
      setMemoryFileCount(fileCount);

      historyManager.addItem(
        {
          type: MessageType.INFO,
          text: `Memory refreshed successfully. ${
            memoryContent.length > 0
              ? `Loaded ${memoryContent.length} characters from ${fileCount} file(s).`
              : 'No memory content found.'
          }`,
        },
        Date.now(),
      );
      debugLogger.debug(
        `[DEBUG] Refreshed memory content in config: ${memoryContent.substring(
          0,
          200,
        )}...`,
      );
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      historyManager.addItem(
        {
          type: MessageType.ERROR,
          text: `Error refreshing memory: ${errorMessage}`,
        },
        Date.now(),
      );
      debugLogger.error('Error refreshing memory:', error);
    }
  }, [config, historyManager, settings.merged]);

  // 【補足】以下の ref 群は、後で作られる関数やキュー操作を、先に呼ばれる useLlmStream へ渡すための「ブリッジ」。
  // 【補足】cancelHandlerRef: キャンセル時の後処理（入力欄への復元など、下の cancelHandlerRef.current = ... で設定）。
  // 【補足】midTurnDrainRef / midTurnRestoreRef: ターンの途中（ツール境界）でキュー済み入力を取り込む/戻すための関数。
  // 【補足】goalQueueRef: Goal（自律的な継続ターン）とユーザー入力の順番調整に使うキュー操作。
  const cancelHandlerRef = useRef<(info?: CancelSubmitInfo) => void>(() => {});
  const midTurnDrainRef = useRef<UseMessageQueueReturn['drainQueue'] | null>(
    null,
  );
  const midTurnRestoreRef = useRef<
    UseMessageQueueReturn['restoreMessages'] | null
  >(null);
  const goalQueueRef = useRef<
    | (Pick<
        UseMessageQueueReturn,
        | 'peekNextUserBatchKey'
        | 'claimDirectUserAdmission'
        | 'claimGoalTurn'
        | 'hasQueuedUserMessages'
        | 'getPendingSubmissionCount'
      > & {
        waitForReservationSettlement: () => Promise<void>;
        submissionInFlightRef: RefObject<boolean>;
        onSubmissionSettled: () => void;
      })
    | null
  >(null);
  const goalReservationSettlementRef = useRef<Promise<void>>(Promise.resolve());
  const submissionInFlightRef = useRef(false);
  const [submissionSettledRevision, setSubmissionSettledRevision] = useState(0);
  const onSubmissionSettled = useCallback(() => {
    setSubmissionSettledRevision((revision) => revision + 1);
  }, []);
  const waitForReservationSettlement = useCallback(
    () => goalReservationSettlementRef.current,
    [],
  );

  // 【補足】useLlmStream（./hooks/use-llm-stream.ts）: LLM との送受信の中核。submitQuery でプロンプトを送り、
  // 【補足】ストリーミング応答を保留中の履歴項目（pendingHistoryItems）として逐次更新し、確定したら履歴に追加する。
  // 【補足】ツール呼び出し（Tool Calling）のスケジューリング・承認待ち・キャンセルもこのフックが扱う。
  // 【補足】streamingState は Idle（待機）/ Responding（応答中）/ WaitingForConfirmation（ツール承認待ち）のいずれか。
  const {
    streamingState,
    submitQuery,
    initError,
    pendingHistoryItems: pendingLlmHistoryItems,
    clearPendingState,
    thought,
    cancelOngoingRequest,
    preemptGoalTurn,
    retryLastPrompt,
    handleApprovalModeChange,
    activePtyId,
    pendingToolCalls,
    streamingResponseLengthRef,
    isReceivingContent,
    workflowKeywordActive,
    turnCancelledRef,
  } = useLlmStream(
    config.getLlmClient(),
    historyManager.history,
    historyManager.addItem,
    config,
    isConfigInitialized,
    settings,
    onDebugMessage,
    handleSlashCommand,
    shellModeActive,
    () => settings.merged.general?.preferredEditor as EditorType,
    onAuthError,
    performMemoryRefresh,
    modelSwitchedFromQuotaError,
    setModelSwitchedFromQuotaError,
    refreshStatic,
    (info) => cancelHandlerRef.current(info),
    setEmbeddedShellFocused,
    terminalWidth,
    terminalHeight,
    midTurnDrainRef,
    logger,
    availableTerminalHeightRef,
    terminalWidthRef,
    midTurnRestoreRef,
    goalQueueRef,
    returnPrompt,
    isCommandCancellationBlocked,
  );
  cancelOngoingRequestRef.current = cancelOngoingRequest;
  clearPendingStateRef.current = clearPendingState;

  // Now that streamingState is available, keep isIdleRef in sync and
  // flush any deferred update notifications when the model finishes responding.
  //
  // 日本語
  // streamingState が使えるようになったので isIdleRef を同期させ、
  // モデルの応答が終わったら遅らせていた更新通知をフラッシュする。
  isIdleRef.current = streamingState === StreamingState.Idle;

  useEffect(() => {
    if (streamingState === StreamingState.Idle) {
      updateHandlerRef.current?.flush();
    }
  }, [streamingState]);

  // Auto-open the skill-review dialog when idle and there are pending skills.
  // Gated on the live auto-skill flag: after the dialog's turn-off option
  // (which disables the feature and closes WITHOUT dismissing), the batch must
  // not re-pop — but re-enabling auto-skill from /memory flips the flag back,
  // and the batch can then reopen. The flag lives on the stable `config`
  // object (mutated imperatively), so no dependency changes when it flips;
  // `isMemoryDialogOpen` is a dependency precisely so that closing /memory —
  // the only in-session place the flag can be re-enabled — re-runs this check
  // even when the app is already idle. It doubles as a gate so the review
  // dialog never pops over the open /memory dialog.
  //
  // 日本語
  // アイドル中で保留中のスキルがあれば、スキルレビューダイアログを自動で開く。
  // ライブな自動スキルのフラグで制御する: ダイアログの「無効化」オプション（機能を無効にして、却下扱いにせず閉じる）の後は
  // バッチを再表示してはならない — しかし /memory から自動スキルを再度有効にするとフラグが戻り、バッチを再表示できる。
  // フラグは安定した `config` オブジェクト上にあり（命令的に変更される）、切り替わっても依存配列の値は変わらない。
  // `isMemoryDialogOpen` を依存に入れているのはまさにそのためで、/memory（セッション内でフラグを再有効化できる唯一の場所）を
  // 閉じると、アプリが既にアイドルでもこの確認が再実行される。これは同時に、開いている /memory ダイアログの上に
  // レビューダイアログが出ないようにするゲートも兼ねている。
  useEffect(() => {
    if (
      shouldAutoOpenSkillReview({
        pending: skillReviewPending,
        streamingState,
        isMemoryDialogOpen,
        autoSkillEnabled: config.getAutoSkillEnabled(),
        dismissedTaskIds: skillReviewDismissedTaskIdsRef.current,
      })
    ) {
      setIsSkillReviewDialogOpen(true);
    }
  }, [skillReviewPending, streamingState, isMemoryDialogOpen, config]);

  // Contextual tips — show tips based on context usage after model responses
  // Defer TipHistory loading when tips are disabled to avoid side effects
  // (sessionCount increment + disk write) when the user has opted out.
  //
  // 日本語
  // 状況に応じたヒント — モデルの応答後、コンテキスト使用量に基づいてヒントを表示する
  // ヒントが無効な場合は TipHistory の読み込みを遅らせ、ユーザーがオプトアウトしているときの副作用
  // （sessionCount の加算とディスク書き込み）を避ける。
  const tipsDisabled = !!(
    settings.merged.ui?.hideTips || config.getScreenReader()
  );
  const tipHistory = useMemo(
    () => (tipsDisabled ? null : getTipHistory()),
    [tipsDisabled],
  );
  useContextualTips({
    streamingState,
    lastPromptTokenCount: sessionStats.lastPromptTokenCount,
    sessionPromptCount: sessionStats.userPromptCount,
    config,
    tipHistory,
    addItem: historyManager.addItem,
    hideTips: tipsDisabled,
  });

  // Track whether the input area has any Tab consumer (autocomplete dropdown,
  // followup suggestion, mid-input ghost text, reverse/command search). When
  // true, we suppress the Windows-only "bare Tab cycles approval mode"
  // fallback so a single Tab keystroke triggers only one action. See #4171.
  //
  // 日本語
  // 入力欄に Tab キーを使う機能（補完ドロップダウン、フォローアップ提案、入力途中のゴーストテキスト、逆方向/コマンド検索）が
  // あるかを追跡する。true のときは Windows 専用の「Tab 単独で承認モードを切り替える」フォールバックを抑止し、
  // 1 回の Tab 押下で 1 つの動作だけが起きるようにする。#4171 を参照。
  const [hasTabConsumer, setHasTabConsumer] = useState(false);

  // 【補足】agentViewState: メイン会話とサブエージェントのタブ表示のどちらを見ているか等（AgentViewContext）。
  // 【補足】bgTasks*: バックグラウンドタスク（バックグラウンド化したシェルやエージェント）の一覧とダイアログ状態。
  const agentViewState = useAgentViewState();
  const {
    dialogOpen: bgTasksDialogOpen,
    entries: bgTaskEntries,
    livePanelFocused: bgLivePanelFocused,
  } = useBackgroundTaskViewState();
  const { closeDialog: closeBgTasksDialog } = useBackgroundTaskViewActions();

  // Prompt suggestion state
  // プロンプト提案（次に送りそうな入力の候補）の状態
  // 【補足】speculationRef は提案を先回りで実行する「投機実行」の状態、suggestionAbortRef は提案生成を中断するための AbortController。
  const [promptSuggestion, setPromptSuggestion] = useState<string | null>(null);
  const prevStreamingStateRef = useRef<StreamingState>(StreamingState.Idle);
  const speculationRef = useRef<SpeculationState>(IDLE_SPECULATION);
  const suggestionAbortRef = useRef<AbortController | null>(null);

  // Aborts in-flight suggestion generation/speculation only. It deliberately
  // does NOT clear `promptSuggestion`, so the placeholder can restore the
  // suggestion when the buffer becomes empty again (user types then deletes).
  // Named "abort" (not "dismiss") precisely because the suggestion text
  // survives — see #5145 review.
  //
  // 日本語
  // 実行中の提案生成/投機実行だけを中断する。`promptSuggestion` は意図的にクリアしないので、
  // バッファが再び空になったとき（ユーザーが入力してから消した場合）にプレースホルダーが提案を復元できる。
  // 提案テキストが残るからこそ、名前を「dismiss（却下）」ではなく「abort（中断）」にしている — #5145 のレビューを参照。
  const abortPromptSuggestion = useCallback(() => {
    suggestionAbortRef.current?.abort();
    suggestionAbortRef.current = null;
    // Also abort the speculation so it doesn't continue running after abort.
    // 中断後も投機実行が走り続けないよう、それも中断する。
    if (speculationRef.current.status !== 'idle') {
      abortSpeculation(speculationRef.current).catch(() => {});
      speculationRef.current = IDLE_SPECULATION;
    }
  }, []);

  // 【補足】ワークフローモードに入ったら提案/投機実行を中断する。onWorkflowModeChange?.( ) の ?. は、メソッドが無ければ呼ばずに undefined を返す（オプショナルチェーン）。
  useEffect(
    () =>
      config.onWorkflowModeChange?.(() => {
        if (config.hasWorkflowModeContext()) abortPromptSuggestion();
      }),
    [config, abortPromptSuggestion],
  );

  // Auto-accept indicator — disabled on agent tabs (agents handle their own)
  // 自動承認（auto-accept）インジケーター — エージェントタブでは無効（エージェントは自分で扱う）
  const llmClient = config.getLlmClient();

  const showAutoAcceptIndicator = useAutoAcceptIndicator({
    config,
    settings,
    addItem: historyManager.addItem,
    onApprovalModeChange: handleApprovalModeChange,
    shouldBlockTab: () => hasTabConsumer,
    disabled: agentViewState.activeView !== 'main',
  });

  // 【補足】useMessageQueue（./hooks/useMessageQueue.js）: モデル応答中に入力されたメッセージ・Goal ターン・ピアメッセージを溜めるキュー。
  // 【補足】溜まった内容は useQueuedSubmissionDrain（このファイル上部）が Idle 時に 1 件ずつ送信する。
  const {
    messageQueue,
    pendingSubmissionCount,
    addMessage,
    enqueueGoalTurn,
    peekNextUserBatchKey,
    hasQueuedUserMessages,
    getPendingSubmissionCount,
    getQueuedPeerCount,
    claimGoalTurn,
    claimDirectUserAdmission,
    removeGoalTurns,
    popNextSubmission,
    popAllMessages,
    restoreMessages,
    drainQueue,
    addPeerMessage,
    restorePeerMessage,
  } = useMessageQueue();

  // While a Mod hooks prompt.submit, prompts typed during a turn are not
  // steered into it at a tool boundary: they wait for the turn to end and are
  // sent, and heard by the hooks, then.
  //
  // 日本語
  // Mod が prompt.submit をフックしている間は、ターン中に入力されたプロンプトをツール境界でそのターンへ流し込まない:
  // ターンの終了を待ってから送信され、そのときにフックにも届く。
  // 【補足】midTurnDrainRef 等への代入は描画のたびに行われ、useLlmStream は常に最新の関数を ref 経由で呼べる。
  midTurnDrainRef.current = (...args) =>
    getInteractiveModSession(config)?.hearsPrompts ? [] : drainQueue(...args);
  midTurnRestoreRef.current = restoreMessages;
  goalQueueRef.current = {
    peekNextUserBatchKey,
    claimDirectUserAdmission,
    claimGoalTurn,
    hasQueuedUserMessages,
    getPendingSubmissionCount,
    waitForReservationSettlement,
    submissionInFlightRef,
    onSubmissionSettled,
  };

  // 【補足】キューから削除した Goal ターンの予約を Goal ランタイム側で解放する。Promise を前回の解放処理の後ろにつなぎ（then チェーン）、
  // 【補足】解放が順番に行われるようにしている。失敗はログに出すだけ。
  const releaseQueuedGoalReservations = useCallback(
    (turnKeys: string[]) => {
      let runtime;
      try {
        runtime = config.getGoalRuntime();
      } catch {
        return;
      }
      const previousSettlement = goalReservationSettlementRef.current;
      const settlement = previousSettlement.then(async () => {
        await Promise.all(
          turnKeys.map((turnKey) => runtime.releaseTurn(turnKey)),
        );
      });
      goalReservationSettlementRef.current = settlement.catch((error) => {
        debugLogger.warn(
          `Failed to release queued Goal turns: ${getErrorMessage(error)}`,
        );
      });
    },
    [config],
  );

  // 【補足】キャンセル時などに、キュー済みの入力をすべて取り出して 1 つの文字列にまとめ、入力欄へ戻すための関数。
  // 【補足】戻した内容の由来情報を restoredSubmissionRef に記録し、編集されずに再送信された場合に再利用できるようにする。
  const popAllQueuedMessages = useCallback((): string | null => {
    const goalTurnKeys = removeGoalTurns();
    if (goalTurnKeys.length > 0) {
      releaseQueuedGoalReservations(goalTurnKeys);
    }
    const submission = popAllMessages();
    if (submission === null) return null;
    const hasUnknownInput =
      submission.hasUnknownInput ||
      (buffer.text.length > 0 && humanInputProvenanceUnavailableRef.current);
    const draft = restorePasteDraft(
      submission.displayText ?? submission.modelText,
      submission.pasteExpansions ?? new Map(),
      pendingPastes,
    );
    const text = draft.text;
    setPendingPastes(draft.pasteExpansions);
    restoredSubmissionRef.current = {
      ...submission,
      ...(hasUnknownInput ? { hasUnknownInput: true } : {}),
      modelText: text,
      ...(text === submission.modelText
        ? {}
        : { modelSubmission: submission.modelText }),
    };
    submittedPromptProvenanceUnavailableRef.current = false;
    humanInputProvenanceUnavailableRef.current =
      hasUnknownInput === true || submission.humanInput === undefined;
    return text;
  }, [
    popAllMessages,
    releaseQueuedGoalReservations,
    removeGoalTurns,
    pendingPastes,
    buffer.text,
  ]);

  // 【補足】Goal ランタイム（コア側）に「ターンを開始/中断する窓口（GoalTurnHost）」を登録する。Goal ターンはキューに積まれて順番に実行される。
  useEffect(() => {
    const host: GoalTurnHost = {
      startGoalTurn: async (input) => {
        enqueueGoalTurn(input);
      },
      preemptGoalTurn: (reason) => {
        removeGoalTurns();
        preemptGoalTurn(reason);
      },
    };
    return config.bindGoalTurnHost(host);
  }, [config, enqueueGoalTurn, preemptGoalTurn, removeGoalTurns]);

  // 【補足】リモート入力（--input-file 等の外部からの入力）を受け付ける関数を登録する。外部からの入力も通常のキューに積まれる。
  const remoteInput = useRemoteInput();
  useEffect(() => {
    if (!remoteInput) return;
    remoteInput.setSubmitFn((text: string) => {
      addMessage(text);
      return true;
    });
  }, [addMessage, remoteInput]);

  // Cross-session messaging: accepted peer messages enter the same queue as
  // typed input but drain on their own path — the queue marks them peer,
  // and the drain submits them with a send type that skips user-input
  // preprocessing, because the text is peer-authored: a `@path` inside it
  // would otherwise read files into the context with no user interaction.
  // First argument is the model-bound text and must stay the full
  // envelope — it carries the attribution and the authority notice; the
  // one-line form rides along as the display projection, never as the
  // model's copy.
  //
  // 日本語
  // セッション間メッセージング: 受け付けたピアメッセージは、入力されたテキストと同じキューに入るが、独自の経路で流れる —
  // キューはそれをピアとして印を付け、流す側はユーザー入力の前処理を飛ばす送信種別で送る。本文はピアが書いたもので、
  // 中の `@path` がそのまま処理されるとユーザー操作なしにファイルがコンテキストに読み込まれてしまうため。
  // 第 1 引数はモデルに送るテキストで、封筒（envelope）全文のままでなければならない — 送信元の帰属と権限に関する注意書きを
  // 含んでいるため。1 行の形式は表示用の要約（projection）として一緒に運ばれるだけで、決してモデル向けのコピーにはしない。
  const peerMessaging = usePeerMessaging();
  useEffect(() => {
    if (!peerMessaging) return;
    peerMessaging.setSubmitFn(
      (modelText: string, displayText: string, delivery) => {
        // Refuse once the queue's pending backlog reaches the cap: peer
        // frames arrive at socket speed but drain at one per turn, and the
        // queue must not grow unboundedly for a busy session.
        //
        // 日本語
        // キューの保留件数が上限に達したら拒否する: ピアのフレームはソケットの速度で届くが、流れるのは 1 ターンに 1 件なので、
        // 忙しいセッションでキューが際限なく増えてはならない。
        if (getPendingSubmissionCount() >= MAX_ACCEPTED_BACKLOG) return false;
        addPeerMessage(modelText, displayText, delivery);
        return true;
      },
    );
    // close() settles whatever is still queued with a corrective receipt;
    // it needs the current depth to tell consumed entries from queued ones.
    //
    // 日本語
    // close() はまだキューにあるものを訂正の受領通知で決着させる。消費済みのエントリとキュー中のものを区別するため、現在の件数が必要になる。
    peerMessaging.setQueuedPeerCount(getQueuedPeerCount);
  }, [
    addPeerMessage,
    getPendingSubmissionCount,
    getQueuedPeerCount,
    peerMessaging,
  ]);

  // Surface parked messages. The model never sees a held message, so
  // without a notice the only symptom is a peer that seems to be ignored.
  // Only ids that are newly held are announced: the gate emits on every
  // change to the set, so announcing every emission would print "held a
  // message" again when /peers released one of three — indistinguishable
  // from a new arrival. Announcements are additionally gated on the set
  // *growing*: once the hold buffer is full, every further frame evicts
  // the oldest while arriving with a fresh id, and announcing those would
  // grow the history (and re-render) once per frame — the leak the hold
  // buffer's ceiling exists to prevent, one layer up.
  //
  // 日本語
  // 保留（park）されたメッセージを表示する。保留されたメッセージはモデルには見えないので、通知が無いと、
  // 症状は「ピアが無視されているように見える」ことだけになる。
  // 新たに保留された ID だけを告知する: ゲートは集合が変わるたびに通知を出すので、毎回告知すると、
  // /peers で 3 件中 1 件を解放したときにも「メッセージを保留した」と再表示され、新着と区別できない。
  // さらに告知は集合が「増えた」場合に限る: 保留バッファが満杯になると、以後のフレームは毎回最古のものを追い出しつつ
  // 新しい ID で到着するので、それらを告知するとフレームごとに履歴が増え（再描画も起き）る —
  // 保留バッファの上限が防ごうとしているリークを、一段上の層で起こしてしまう。
  const announcedHoldsRef = useRef<ReadonlySet<string>>(new Set());
  const announcedCountRef = useRef(0);
  useEffect(() => {
    if (!peerMessaging) return;
    return peerMessaging.onHeldChange((held) => {
      const announced = announcedHoldsRef.current;
      const fresh = held.filter((entry) => !announced.has(entry.frame.msgId));
      // Track the gate's set exactly, so ids it dropped are forgotten
      // rather than accumulating for the life of the session.
      //
      // 日本語
      // ゲートの集合を正確に追跡し、ゲートが捨てた ID はセッション中ずっと溜まり続けずに忘れられるようにする。
      announcedHoldsRef.current = new Set(
        held.map((entry) => entry.frame.msgId),
      );
      const grew = held.length > announcedCountRef.current;
      announcedCountRef.current = held.length;
      const newest = fresh.at(-1);
      if (!newest || !grew) return;
      historyManager.addItem(
        {
          type: MessageType.INFO,
          text:
            `Held a message from ${
              newest.controller
                ? `a trusted controller (${flattenPeerLabel(
                    newest.controller.label,
                  )})`
                : newest.selfSent
                  ? 'a process this session started'
                  : 'another session'
            } (${describeHoldCause(newest.cause, newest.policyScope)}). ` +
            `${held.length} waiting — /peers to review.`,
        },
        Date.now(),
      );
    });
  }, [historyManager, peerMessaging]);

  // Surface what became of messages this session sent. A 'held' or
  // 'denied' receipt is the only way to learn that a peer's user is
  // sitting on — or threw away — a message the model was told was sent;
  // without it the sender reads silence as delivery. 'delivered' is the
  // expected outcome and is only worth a line when it ends a hold the
  // user already saw announced. Receipts for ids this session never sent,
  // and receipts that repeat a state, are dropped before they reach here
  // — so neither a stranger nor a chatty peer can fill the history with
  // them, and nothing here needs to remember what was announced.
  //
  // 日本語
  // このセッションが送ったメッセージがどうなったかを表示する。'held'（保留）や 'denied'（拒否）の受領通知は、
  // モデルが「送った」と伝えられたメッセージを、相手のユーザーが手元に止めている — あるいは捨てた — ことを知る唯一の手段であり、
  // これが無いと送信者は沈黙を配達済みと受け取ってしまう。'delivered' は想定どおりの結果なので、
  // ユーザーが既に告知を見た保留が解けた場合にだけ 1 行表示する価値がある。このセッションが送っていない ID の受領通知や、
  // 同じ状態を繰り返す受領通知は、ここに届く前に捨てられている — そのため見知らぬ相手やおしゃべりなピアが
  // 履歴を埋め尽くすことはできず、ここで何を告知したかを覚えておく必要もない。
  useEffect(() => {
    if (!peerMessaging) return;
    return peerMessaging.onReceipt((receipt) => {
      const { status, address, previous } = receipt;
      if (status === 'delivered' && previous !== 'held') return;
      // A dropped receipt can stand for a burst, so it says how many
      // rather than repeating itself — the whole reason the far side
      // folded it was to keep a flood from becoming this many lines.
      //
      // 日本語
      // 'dropped'（破棄）の受領通知はまとまった数件を表すことがあるので、繰り返すのではなく件数を伝える —
      // 相手側がまとめた（fold した）理由そのものが、大量のメッセージをこれだけの行数にしないためだった。
      if (status === 'dropped') {
        const count = receipt.dropped ?? 1;
        const why = receipt.dropReason
          ? ` — ${describeDropReason(receipt.dropReason)}`
          : '';
        // A repeat is the one reason that does not mean "unsent": the
        // receiver turned it away *because* the identical text was
        // already accepted there. Advising a fold would have the model
        // reword it and get the same instruction delivered twice.
        //
        // 日本語
        // 重複（repeat）は「未送信」を意味しない唯一の理由である: 受信側は、同一のテキストを既に受け付けていた「からこそ」
        // それを断った。まとめて送り直すよう勧めると、モデルが言い換えて同じ指示が 2 回届いてしまう。
        const advice =
          receipt.dropReason === 'duplicate'
            ? count === 1
              ? ' The identical message was accepted there within the last ' +
                `${PEER_ADMISSION_LIMITS.dedupWindowMs / 1000} s, so there is nothing to re-send.`
              : ' The identical messages were accepted there within the last ' +
                `${PEER_ADMISSION_LIMITS.dedupWindowMs / 1000} s, so there is nothing to re-send.`
            : count === 1
              ? ' Treat it as unsent; fold what still matters into one later message.'
              : ' Treat them as unsent; fold what still matters into one later message.';
        historyManager.addItem(
          {
            type: MessageType.INFO,
            text:
              count === 1
                ? `Message to ${address}: it was dropped at that session's inbox${why}.${advice}`
                : `Messages to ${address}: ${count} were dropped at that session's inbox${why}.${advice}`,
          },
          Date.now(),
        );
        return;
      }
      // The wire text for `expired` speaks of a held message, which is
      // only right when the message was held. A delivery corrected to
      // expired means the session exited with it unread. An expiry with
      // no delivery at all usually means the message arrived as that
      // session was shutting down — but `previous` records what this
      // sender *heard*, not what the receiver did, and a `held` receipt
      // can be lost to the outbound ceiling under exactly the flood this
      // feature is about, so the claim stays disjunctive and keeps the
      // advice.
      //
      // 日本語
      // `expired`（期限切れ）の通信文は保留されたメッセージについて述べており、それはメッセージが保留されていた場合にしか正しくない。
      // 配達済みが期限切れに訂正された場合は、相手のセッションが未読のまま終了したことを意味する。
      // 配達がまったく無いままの期限切れは、たいていメッセージが届いたときにそのセッションが終了処理中だったことを意味する —
      // しかし `previous` が記録しているのはこの送信者が「聞いた」内容であって受信側の行動ではなく、`held` の受領通知は
      // まさにこの機能が対象とする大量送信の下で送信側の上限により失われ得る。そのため文面は「どちらか」という言い方のままにし、助言も残す。
      const detail =
        status !== 'expired'
          ? describeDeliveryStatus(status)
          : previous === 'delivered'
            ? 'That session exited before it read your message; it was not delivered.'
            : previous === 'held'
              ? describeDeliveryStatus(status)
              : 'Your message was not delivered; that session was shutting down, or could not keep it. Retry once it is idle.';
      historyManager.addItem(
        {
          type: MessageType.INFO,
          text: `Message to ${address}: ${detail}`,
        },
        Date.now(),
      );
    });
  }, [historyManager, peerMessaging]);

  // Say when a peer is being turned away at this session's own inbox.
  // Already throttled to one line per sender per minute, carrying the
  // count of what it stands for: a message about a flood that scaled
  // with the flood would do to the transcript what the flood was going
  // to do anyway.
  //
  // 日本語
  // ピアがこのセッション自身の受信箱で断られているときに知らせる。
  // 送信者ごとに 1 分に 1 行へ既に間引かれており、その行が代表する件数を含んでいる: 大量送信についての通知が
  // 大量送信に比例して増えるなら、大量送信がトランスクリプトに対してしようとしていたことを自分でやってしまう。
  useEffect(() => {
    if (!peerMessaging) return;
    return peerMessaging.onDropped(({ frame, origin, reason, suppressed }) => {
      const name = flattenPeerLabel(frame.fromName ?? '');
      const address = frame.from ? flattenPeerLabel(frame.from) : '';
      // Same attribution the delivered envelope uses, and for the same
      // reason: a controller is named by the label its user gave it, and
      // a sender's own `fromName` never decides which of the three this
      // line calls it.
      // The trust category first, then whatever the sender called itself.
      // `fromName` is peer-chosen and not unique, so a line that led with
      // it could read as the user's own session — and the two sibling
      // lines (the held notice above, and the delivered envelope) both
      // state the category.
      //
      // 日本語
      // 配達された封筒と同じ帰属表示を、同じ理由で使う: コントローラーはそのユーザーが付けたラベルで呼ばれ、
      // 送信者自身の `fromName` が、この行で 3 種類のどれと呼ぶかを決めることは決してない。
      // まず信頼区分を示し、その後に送信者の自称を続ける。`fromName` はピアが選ぶもので一意でもないので、
      // それで始まる行はユーザー自身のセッションのように読めてしまう — そして兄弟の 2 行
      // （上の保留通知と、配達された封筒）はどちらも区分を明示している。
      const who =
        name.length > 0 ? (address ? `${name} (${address})` : name) : address;
      const selfSentWho = name || address;
      const sender = origin.controller
        ? `a trusted controller (${flattenPeerLabel(origin.controller.label)})`
        : origin.selfSent
          ? selfSentWho
            ? `a process this session started (${selfSentWho})`
            : 'a process this session started'
          : who
            ? `another session (${who})`
            : 'another session';
      // A rate limit has two walls and the verdict does not say which, so
      // the wording names the one thing that is certainly true: this
      // session is over its limit. Asserting the *sender's* own rate
      // would accuse a peer that sent one message while somebody else
      // filled the shared bucket.
      //
      // 日本語
      // レート制限には 2 つの壁があり、判定はどちらかを示さないので、文面は確実に正しい 1 点だけを述べる:
      // このセッションが上限を超えている、ということ。送信者自身のレートだと断定すると、他の誰かが共有のバケットを
      // 埋めている間に 1 通送っただけのピアを責めることになる。
      const cause =
        reason === 'rate-limited'
          ? 'this session is taking peer messages faster than it accepts them'
          : reason === 'duplicate'
            ? `it repeated its previous message within ${PEER_ADMISSION_LIMITS.dedupWindowMs / 1000} s`
            : "this session's queue of undelivered peer messages is full";
      historyManager.addItem(
        {
          type: MessageType.INFO,
          text:
            `Dropped a message from ${sender}: ${cause}.` +
            // Not "similar": once the session-wide notice budget is spent
            // the count carries other senders' and other reasons' drops
            // too, and naming one peer beside a total that is not its own
            // is how the wrong peer gets blamed for a flood.
            //
            // 日本語
            // 「類似の」とは言わない: セッション全体の通知予算を使い切ると、件数には他の送信者や他の理由による破棄も含まれるようになり、
            // 自分のものではない合計の横に 1 つのピアを名指しすると、間違ったピアが大量送信の犯人にされてしまう。
            (suppressed > 0
              ? ` (+${suppressed} more dropped during this notice window)`
              : ''),
        },
        Date.now(),
      );
    });
  }, [historyManager, peerMessaging]);

  // Say so when the inbox could not bind. With the feature on, a session
  // without an inbox is unreachable, and its only other symptom is peers
  // reporting it absent — a problem the user would otherwise discover
  // from the wrong side. One line, once, with the cause and what to do.
  //
  // 日本語
  // 受信箱をバインドできなかったときはそう伝える。機能が有効なのに受信箱が無いセッションには到達できず、
  // 他の症状は「ピアからそのセッションが不在と報告される」ことだけで、ユーザーは本来とは逆側からその問題に気づくことになる。
  // 原因と対処法を 1 行で、1 回だけ表示する。
  const peerInboxFailure = usePeerInboxFailure();
  const announcedInboxFailureRef = useRef(false);
  useEffect(() => {
    if (!peerInboxFailure || announcedInboxFailureRef.current) return;
    announcedInboxFailureRef.current = true;
    historyManager.addItem(
      {
        type: MessageType.ERROR,
        text: `Cross-session messaging is OFF for this session — the inbox could not bind: ${describePeerInboxFailure(peerInboxFailure)}`,
      },
      Date.now(),
    );
  }, [historyManager, peerInboxFailure]);

  // A held message may only be waiting on a mode mismatch, so re-run the
  // gate whenever the approval mode changes rather than making the user
  // approve something the new mode would have accepted outright.
  //
  // 日本語
  // 保留中のメッセージはモードの不一致を待っているだけかもしれないので、承認モードが変わるたびにゲートを再実行する。
  // 新しいモードなら即座に受け入れたはずのものを、ユーザーにわざわざ承認させないため。
  const approvalModeForPeers = config.getApprovalMode();
  useEffect(() => {
    peerMessaging?.reevaluate('approval-mode-changed');
  }, [approvalModeForPeers, peerMessaging]);

  // Both settings reload live (`requiresRestart: false`). Policy and expiry
  // change the verdict for parked messages; a scope-only change refreshes
  // the explanation shown for them. Nothing else re-runs the gate: parking
  // under `never` arms no timer at all, so a later edit to `1m` would
  // otherwise leave the backlog held until session exit while `/peers`
  // counted down from the new value.
  //
  // Keyed on the parsed lifetime, policy, and effective scope rather than
  // on any settings edit, because `reevaluate` also settles a parked backlog
  // as `denied` under a refuse policy -- an unrelated key edit must not
  // discard the user's backlog.
  //
  // 日本語
  // どちらの設定もライブで再読み込みされる（`requiresRestart: false`）。ポリシーと有効期限は保留中メッセージの判定を変え、
  // スコープだけの変更はそれらに表示する説明を更新する。それ以外にゲートを再実行するものは無い: `never` で保留すると
  // タイマーがまったく設定されないので、後で `1m` に変更しても、`/peers` は新しい値からカウントダウンしているのに、
  // バックログはセッション終了まで保留されたままになってしまう。
  //
  // 任意の設定変更ではなく、解析済みの有効期間・ポリシー・実効スコープをキーにしているのは、`reevaluate` が拒否ポリシーの下では
  // 保留中のバックログを `denied` として決着させることもあるため — 無関係なキーの変更でユーザーのバックログを捨ててはならない。
  const heldExpiryForPeers = parseHeldExpiry(
    settings.merged.agents?.crossSessionHeldExpiry,
  );
  const inboundPolicyForPeers = settings.merged.agents?.crossSessionInbound;
  const inboundPolicyScopeForPeers = inboundPolicyScope(settings);
  useEffect(() => {
    peerMessaging?.reevaluate('held-expiry-changed');
  }, [
    heldExpiryForPeers,
    inboundPolicyForPeers,
    inboundPolicyScopeForPeers,
    peerMessaging,
  ]);

  // Notify remote input watcher when TUI becomes idle so it can
  // retry queued commands that were deferred while TUI was busy.
  //
  // 日本語
  // TUI がアイドルになったらリモート入力の監視側に通知し、TUI が忙しい間に後回しにしたキュー済みコマンドを再試行できるようにする。
  useEffect(() => {
    if (!remoteInput) return;
    if (streamingState === StreamingState.Idle) {
      remoteInput.notifyIdle();
    }
  }, [remoteInput, streamingState]);

  // Dual-output tool-confirmation bridge.
  //
  // When a tool call enters awaiting_approval we emit a `control_request`
  // (subtype: can_use_tool) on the dual-output channel so an external
  // consumer can decide. Whichever side resolves first (TUI native UI or
  // `confirmation_response` written to --input-file) wins; we always emit
  // a `control_response` mirroring the final decision so observers stay in
  // sync.
  //
  // 日本語
  // 二重出力（dual-output）のツール確認ブリッジ。
  //
  // ツール呼び出しが awaiting_approval（承認待ち）に入ると、二重出力チャネルに `control_request`
  // （subtype: can_use_tool）を発行し、外部の利用者が判断できるようにする。先に解決した側（TUI のネイティブ UI か、
  // --input-file に書き込まれた `confirmation_response`）が勝つ。最終的な判断を反映した `control_response` を常に発行し、
  // 観測者の状態がずれないようにする。
  // 【補足】dual-output は TUI を使いながら、同時に外部プロセス（IDE 拡張や自動化ツール等）へ JSON イベントを流す仕組み（../dualOutput/）。
  const dualOutput = useDualOutput();
  const confirmRequestMap = useRef(new Map<string, string>()); // requestId → callId （要求 ID から呼び出し ID への対応表）
  const confirmCallIdMap = useRef(new Map<string, string>()); // callId → requestId （呼び出し ID から要求 ID への逆引き表）
  // 【補足】confirmEmitted: 既に control_request を発行した callId の集合（二重発行防止）。
  const confirmEmitted = useRef(new Set<string>());

  useEffect(() => {
    if (!dualOutput || !dualOutput.isConnected) return;
    for (const tc of pendingToolCalls) {
      if (
        tc.status === 'awaiting_approval' &&
        !confirmEmitted.current.has(tc.request.callId)
      ) {
        const requestId = crypto.randomUUID();
        confirmRequestMap.current.set(requestId, tc.request.callId);
        confirmCallIdMap.current.set(tc.request.callId, requestId);
        confirmEmitted.current.add(tc.request.callId);
        dualOutput.emitPermissionRequest(
          requestId,
          tc.request.name,
          tc.request.callId,
          tc.request.args,
          null,
          buildPermissionSuggestions(tc.confirmationDetails),
        );
      }
    }
    // Detect tools that left awaiting_approval (TUI-native resolution) so we
    // can emit a matching control_response back to external consumers.
    //
    // 日本語
    // awaiting_approval から抜けたツール（TUI ネイティブでの解決）を検出し、外部の利用者に対応する control_response を返せるようにする。
    // 【補足】cancelled / error 以外の状態に移っていれば「許可された」とみなす。
    for (const [callId, requestId] of confirmCallIdMap.current) {
      const tc = pendingToolCalls.find((t) => t.request.callId === callId);
      if (
        tc &&
        tc.status !== 'awaiting_approval' &&
        confirmEmitted.current.has(callId)
      ) {
        const allowed = tc.status !== 'cancelled' && tc.status !== 'error';
        dualOutput.emitControlResponse(requestId, allowed);
        confirmRequestMap.current.delete(requestId);
        confirmCallIdMap.current.delete(callId);
        confirmEmitted.current.delete(callId);
      }
    }
  }, [dualOutput, pendingToolCalls]);

  // Keep latest state in refs so the confirmation handler (registered once)
  // always reads current values without needing re-registration.
  //
  // 日本語
  // 確認ハンドラー（1 回だけ登録される）が再登録なしで常に最新の値を読めるよう、最新の状態を ref に保持する。
  const pendingToolCallsRef = useRef(pendingToolCalls);
  pendingToolCallsRef.current = pendingToolCalls;
  const dualOutputRef = useRef(dualOutput);
  dualOutputRef.current = dualOutput;

  // Route confirmation_response commands written to --input-file back into
  // the tool's onConfirm handler. Registered once (deps: [remoteInput]) to
  // avoid teardown/re-registration churn on every pendingToolCalls change.
  //
  // 日本語
  // --input-file に書き込まれた confirmation_response コマンドを、ツールの onConfirm ハンドラーへ転送する。
  // pendingToolCalls が変わるたびに解除・再登録を繰り返さないよう、1 回だけ登録する（deps: [remoteInput]）。
  useEffect(() => {
    if (!remoteInput) return;
    remoteInput.setConfirmationHandler(
      (requestId: string, allowed: boolean) => {
        const callId = confirmRequestMap.current.get(requestId);
        if (!callId) {
          dualOutputRef.current?.emitControlError(
            requestId,
            'unknown request_id (already resolved, cancelled, or never issued)',
          );
          return;
        }
        const tc = pendingToolCallsRef.current.find(
          (t) =>
            t.request.callId === callId && t.status === 'awaiting_approval',
        );
        if (!tc) {
          dualOutputRef.current?.emitControlError(
            requestId,
            'tool call is no longer awaiting approval',
          );
          return;
        }
        const waitingTc = tc as WaitingToolCall;
        if (!waitingTc.confirmationDetails?.onConfirm) {
          dualOutputRef.current?.emitControlError(
            requestId,
            'tool call has no onConfirm handler',
          );
          return;
        }
        void waitingTc.confirmationDetails.onConfirm(
          allowed
            ? ToolConfirmationOutcome.ProceedOnce
            : ToolConfirmationOutcome.Cancel,
        );
        // Do NOT clean up maps here — let the mirror useEffect (line ~870)
        // detect the state transition and emit control_response + clean up,
        // keeping the emission path symmetric for both TUI-native and
        // external-initiated resolutions.
        //
        // 日本語
        // ここではマップを掃除しない — ミラー側の useEffect（約 870 行目）に状態遷移を検出させて control_response の発行と
        // 掃除を行わせ、TUI ネイティブの解決と外部起点の解決とで発行経路を対称に保つ。
        // 【補足】【注意: 実装との差異】「line ~870」は古い行番号で、該当するミラーの useEffect は現在このすぐ上（「Dual-output tool-confirmation bridge」の直後）にある。
      },
    );

    return () => {
      remoteInput.setConfirmationHandler(() => {});
    };
  }, [remoteInput]);

  // Callback for handling final submit (must be after addMessage from useMessageQueue)
  // 最終的な送信を処理するコールバック（useMessageQueue の addMessage より後に置く必要がある）
  // 【補足】handleFinalSubmit は Enter で入力が確定したときに入力欄（InputPrompt）から呼ばれる送信の入口。主な流れ:
  // 【補足】1. 貼り付けプレースホルダーを展開 → 2. サブエージェントタブ表示中ならそのエージェントへ送る →
  // 【補足】3. /quit 等は即時処理 → 4. 一度きりの通知（コンテキストファイル告知・ワークツリー復元・ワークフロー目安の変更）を先頭に付与 →
  // 【補足】5. 投機実行の結果があれば採用、無ければ submitQuery で送信（応答中ならキューに積む）。
  const handleFinalSubmit = useCallback(
    (
      submittedValue: string,
      options?: {
        deferUntilIdle?: boolean;
        submittedPrompt?: string;
        displayText?: string;
        humanInput?: HumanPromptInput;
        pasteExpansions?: ReadonlyMap<string, string>;
      },
    ) => {
      // 【補足】options が渡された場合 = 入力欄（composer）からの送信。このときだけ入力欄の状態（貼り付け展開・由来情報）を消費してリセットする。
      // 【補足】restoredSubmission が「戻された内容を無編集で再送信」と一致すれば（unchangedRestoredSubmission）、元の由来情報を引き継ぐ。
      // 【補足】humanInput は「人間が実際に入力した内容」の由来情報で、ワークフロー意図の判定などに使われる。由来が不明なら undefined にする。
      const consumesComposerState = options !== undefined;
      const pasteExpansions = consumesComposerState
        ? (options?.pasteExpansions ?? pendingPastes)
        : undefined;
      const restoredSubmission = consumesComposerState
        ? restoredSubmissionRef.current
        : null;
      const submittedPromptProvenanceUnavailable =
        consumesComposerState &&
        submittedPromptProvenanceUnavailableRef.current;
      const humanInputProvenanceUnavailable =
        consumesComposerState && humanInputProvenanceUnavailableRef.current;
      if (consumesComposerState) {
        restoredSubmissionRef.current = null;
        submittedPromptProvenanceUnavailableRef.current = false;
        humanInputProvenanceUnavailableRef.current = false;
        setPendingPastes(new Map());
      }
      const displayText = options?.displayText;
      const unchangedRestoredSubmission =
        restoredSubmission !== null &&
        restoredSubmission.modelText === (displayText ?? submittedValue);
      let humanInput = shellModeActive
        ? undefined
        : unchangedRestoredSubmission
          ? restoredSubmission.humanInput
          : humanInputProvenanceUnavailable ||
              (restoredSubmission !== null &&
                (restoredSubmission.hasUnknownInput ||
                  restoredSubmission.humanInput === undefined))
            ? undefined
            : options?.humanInput;
      const hasUnknownInput = unchangedRestoredSubmission
        ? restoredSubmission.hasUnknownInput
        : undefined;
      const submittedPromptCandidate = options?.submittedPrompt;
      const provenanceEnabled =
        !vimEnabled && submittedPromptCandidate !== undefined;
      const trimmedSubmittedPrompt = submittedPromptCandidate?.trim();
      let submittedPrompt = submittedPromptProvenanceUnavailable
        ? undefined
        : !provenanceEnabled
          ? undefined
          : restoredSubmission === null
            ? trimmedSubmittedPrompt || undefined
            : unchangedRestoredSubmission
              ? restoredSubmission.submittedPrompt
              : undefined;
      if (restoredSubmission !== null || submittedPromptProvenanceUnavailable) {
        setBufferText('', { clearUndoHistory: true });
      }

      if (pasteExpansions?.size && options?.pasteExpansions === undefined) {
        submittedValue = expandPendingPastePlaceholders(
          submittedValue,
          pasteExpansions,
        );
      }

      // Route to active in-process agent if viewing a sub-agent tab.
      // サブエージェントのタブを表示中なら、アクティブなプロセス内エージェントへ送る。
      if (agentViewState.activeView !== 'main') {
        const agent = agentViewState.agents.get(agentViewState.activeView);
        if (agent) {
          agent.interactiveAgent.enqueueMessage(submittedValue.trim());
          return;
        }
      }
      const userPromptText = submittedValue;
      if (isSlashCommand(userPromptText) || isBtwCommand(userPromptText)) {
        humanInput = undefined;
      }
      const submissionMetadata =
        displayText !== undefined ||
        humanInput !== undefined ||
        pasteExpansions?.size
          ? ([
              {
                displayText,
                humanInput,
                ...(hasUnknownInput ? { hasUnknownInput: true } : {}),
                ...(pasteExpansions?.size ? { pasteExpansions } : {}),
              },
            ] as const)
          : ([] as const);
      // A cancelled turn comes back to the composer as the user's own text;
      // re-send the model-bound copy so its consumed notice is not lost.
      //
      // 日本語
      // キャンセルされたターンは、ユーザー自身のテキストとして入力欄に戻ってくる。
      // 消費済みの通知が失われないよう、モデル向けのコピー（通知付きの本文）を再送信する。
      if (
        unchangedRestoredSubmission &&
        restoredSubmission.modelSubmission !== undefined
      ) {
        submittedValue = restoredSubmission.modelSubmission;
      }
      // Quit must bypass reminders and the message queue so it can stop an
      // active stream without consuming one-shot session state.
      //
      // 日本語
      // 終了コマンドはリマインダーとメッセージキューを迂回しなければならない。そうすれば、一度きりのセッション状態を消費せずに
      // 実行中のストリームを止められる。
      if (
        ['/quit', '/exit', 'exit', 'quit', ':q', ':q!', ':wq', ':wq!'].includes(
          userPromptText.trim(),
        )
      ) {
        void handleSlashCommand('/quit');
        return;
      }
      // Heuristically mirror the downstream input classification (see
      // consumesContextAnnouncementLatch) so the latch is consumed by the
      // submission most likely to start the first main model turn. This is a
      // prediction, not an admission guarantee: rare post-admission aborts
      // (ESC, expansion errors) and built-in submit_prompt commands without
      // the modelInvocable flag are not re-armed here; consuming at the true
      // admission choke point is a deeper refactor deferred for this feature.
      // Known gap: /cd, /directory add, and performMemoryRefresh swap the
      // attached context-file set within the same session but do not re-arm
      // the latch, so the new file set is never announced after the first
      // prompt consumes it. A self-healing latch that watches the
      // context-file set would cover these centrally; deferred as a
      // follow-up. (/restore and same-id /resume are handled by the
      // loadHistory wrapper above.)
      //
      // 日本語
      // 下流の入力分類（consumesContextAnnouncementLatch を参照）を経験則的に再現し、最初のメインのモデルターンを
      // 開始する可能性が最も高い送信でラッチが消費されるようにする。これは予測であって受付の保証ではない:
      // 受付後のまれな中断（ESC、展開エラー）や、modelInvocable フラグの無い組み込みの submit_prompt コマンドでは、
      // ここでラッチを再設定しない。本当の受付の要所で消費するのはより深いリファクタリングになるため、この機能では見送った。
      // 既知の抜け: /cd、/directory add、performMemoryRefresh は同一セッション内で添付されたコンテキストファイルの集合を
      // 入れ替えるがラッチを再設定しないので、最初のプロンプトが消費した後の新しいファイル集合は告知されない。
      // コンテキストファイルの集合を監視する自己修復型のラッチなら一元的に対処できるが、フォローアップに回した。
      // （/restore と同一 ID の /resume は上の loadHistory ラッパーで処理している。）
      const trimmedPrompt = userPromptText.trim();
      if (
        !contextFilesAnnouncedRef.current &&
        consumesContextAnnouncementLatch(trimmedPrompt, {
          shellModeActive,
          slashCommands,
        })
      ) {
        const contextFilePaths = config.getContextFilePaths();
        if (contextFilePaths.length > 0) {
          // Consume the latch only when something was actually announced;
          // files attached before the first prompt still get their one-shot
          // notice. Files attached after (e.g. /directory add,
          // performMemoryRefresh) are a known gap — see above.
          //
          // 日本語
          // 実際に何かを告知したときだけラッチを消費する。最初のプロンプトより前に添付されたファイルには
          // 一度きりの通知が出る。その後に添付されたファイル（例: /directory add、performMemoryRefresh）は既知の抜け — 上を参照。
          contextFilesAnnouncedRef.current = true;
          historyManager.addItem(
            {
              type: MessageType.INFO,
              text: `${CONTEXT_FILES_ANNOUNCEMENT_PREFIX} ${contextFilePaths.join(', ')}`,
            },
            Date.now(),
          );
        }
      }
      // Shell-mode submissions go to bash, not the model: a leading
      // `<system-reminder>` is a syntax error there, and consuming the
      // one-shot notice here would drop it before any model turn ever sees
      // it. Leave it armed for the next model-bound prompt (#11626).
      //
      // 日本語
      // シェルモードの送信はモデルではなく bash に送られる: 先頭の `<system-reminder>` はそこでは構文エラーになり、
      // ここで一度きりの通知を消費すると、どのモデルターンにも届く前に失われてしまう。
      // 次のモデル向けプロンプトのために残しておく（#11626）。
      // 【補足】ここでは「回復したバックグラウンドエージェント」の通知を <system-reminder> タグで本文の先頭に付ける。
      // 【補足】<system-reminder> はモデルにだけ見せるシステム側の補足情報を埋め込むための慣習的なタグ。
      const recoveredAgentsNotice =
        !shellModeActive &&
        !isSlashCommand(userPromptText) &&
        !isBtwCommand(userPromptText)
          ? config.consumePendingRecoveredAgentsNotice()
          : null;
      if (recoveredAgentsNotice) {
        submittedValue =
          `<system-reminder>\n${recoveredAgentsNotice}\n</system-reminder>\n\n` +
          submittedValue;
      }
      // Phase C: one-shot worktree restore reminder. Set during --resume
      // when the persisted sidecar names a live worktree. We only inject
      // on top-level user prompts (not btw-during-response, not slash
      // commands, not shell-mode commands — those go through different
      // paths). Once consumed, clear the ref so subsequent prompts aren't
      // repeatedly prefixed; a skipped shell-mode submission leaves the
      // ref armed for the next model-bound prompt (#11626).
      //
      // 日本語
      // フェーズ C: 一度きりのワークツリー復元リマインダー。--resume 時に、永続化されたサイドカーが生存中のワークツリーを指していれば設定される。
      // 注入するのはトップレベルのユーザープロンプトだけ（応答中の btw、スラッシュコマンド、シェルモードのコマンドは対象外 —
      // それらは別の経路を通る）。消費したら ref をクリアし、以後のプロンプトに繰り返し付かないようにする。
      // スキップしたシェルモードの送信では ref は残り、次のモデル向けプロンプトで使われる（#11626）。
      const worktreeNotice = pendingWorktreeNoticeRef.current;
      if (
        worktreeNotice &&
        !shellModeActive &&
        !isSlashCommand(submittedValue)
      ) {
        pendingWorktreeNoticeRef.current = null;
        submittedValue =
          `<system-reminder>\n${worktreeNotice}\n</system-reminder>\n\n` +
          submittedValue;
      }
      // The Workflow tool description states the size guideline it was built
      // with. When the user changes the setting mid-session, say so on the next
      // prompt the model reads, and move the runtime thresholds with it.
      //
      // 日本語
      // Workflow ツールの説明文には、作成時のサイズ目安が記載されている。ユーザーがセッション途中で設定を変えたら、
      // モデルが次に読むプロンプトでその旨を伝え、実行時のしきい値も合わせて変える。
      if (
        config.isWorkflowsEnabled() &&
        !shellModeActive &&
        !isSlashCommand(userPromptText) &&
        !isBtwCommand(userPromptText)
      ) {
        const currentSizeGuideline = resolveWorkflowSizeGuidelineSetting(
          settings.merged.tools?.workflowSizeGuideline,
        );
        const sizePrefix = buildWorkflowSizeGuidelineChangePrefix(
          announcedWorkflowSizeGuidelineRef.current ??
            config.getWorkflowSizeGuideline(),
          currentSizeGuideline,
        );
        announcedWorkflowSizeGuidelineRef.current = currentSizeGuideline;
        if (sizePrefix) {
          config.setWorkflowSizeGuideline(
            currentSizeGuideline.isDefault
              ? undefined
              : currentSizeGuideline.size,
          );
          submittedValue = sizePrefix + submittedValue;
        }
      }
      // The one-shot notices above are model-only context; whenever one was
      // added, the composer-side text is the display projection (#11553).
      //
      // 日本語
      // 上の一度きりの通知はモデル専用のコンテキストである。どれかが付与された場合、入力欄側のテキストは表示用の要約（projection）として扱う（#11553）。
      // 【補足】submittedPrompt は「ユーザーに見せる/記録する元のプロンプト」。submittedValue（モデルに送る本文）と区別して保持する。
      if (submittedPrompt === undefined && submittedValue !== userPromptText) {
        submittedPrompt = userPromptText;
      }
      // 【補足】以下、送信方法の分岐: deferUntilIdle → キューへ / 応答中に実行可能なスラッシュコマンド → 即実行 /
      // 【補足】応答中の /btw → 副問い合わせとして即送信 / 投機実行の結果と一致 → 採用 / アイドル中のスラッシュコマンド → submitQuery /
      // 【補足】それ以外 → addMessage でキューに積む（Idle なら useQueuedSubmissionDrain がすぐに送信する）。
      if (options?.deferUntilIdle) {
        addMessage(
          submittedValue,
          true,
          submittedPrompt,
          shellModeActive,
          ...submissionMetadata,
        );
        return;
      }
      if (
        streamingState === StreamingState.Responding &&
        isSlashCommand(userPromptText) &&
        parseSlashCommand(userPromptText, slashCommands).commandToExecute
          ?.canRunDuringStreaming
      ) {
        void handleSlashCommand(userPromptText);
        return;
      }
      if (
        streamingState === StreamingState.Responding &&
        isBtwCommand(submittedValue)
      ) {
        void Promise.resolve(
          submitQuery(submittedValue, SendMessageType.UserQuery, undefined, {
            ...(submittedPrompt === undefined ? {} : { submittedPrompt }),
            displayText,
            ...(pasteExpansions?.size ? { pasteExpansions } : {}),
            onAdmissionFailed: () => {
              addMessage(
                submittedValue,
                true,
                submittedPrompt,
                shellModeActive,
                ...(displayText === undefined && !pasteExpansions?.size
                  ? ([] as const)
                  : ([
                      {
                        displayText,
                        ...(pasteExpansions?.size ? { pasteExpansions } : {}),
                      },
                    ] as const)),
              );
            },
          }),
        ).catch((error) => {
          debugLogger.warn('Failed to admit /btw submission', error);
        });
        return;
      }

      // Check if speculation has results for this submission
      // この送信に対して投機実行の結果があるか確認する
      // 【補足】投機実行の提案文と送信内容が完全一致し、実行が完了済みで、ワークフロー意図が不要かつワークフローモード中でない場合だけ結果を採用する。
      const spec = speculationRef.current;
      const needsWorkflowIntent =
        spec.status === 'completed' &&
        spec.suggestion === submittedValue &&
        resolveWorkflowIntent(config, humanInput) !== null;
      if (
        spec.status !== 'idle' &&
        spec.suggestion === submittedValue &&
        spec.status === 'completed' &&
        !needsWorkflowIntent &&
        !config.hasWorkflowModeContext()
      ) {
        // Accept completed speculation: inject messages and apply files
        // 完了した投機実行を採用する: メッセージを会話に注入し、ファイル変更を適用する
        acceptSpeculation(spec, llmClient)
          .then((result) => {
            logSpeculation(
              config,
              new SpeculationEvent({
                outcome: 'accepted',
                turns_used: spec.messages.filter((m) => m.role === 'model')
                  .length,
                files_written: result.filesApplied.length,
                tool_use_count: spec.toolUseCount,
                duration_ms: Date.now() - spec.startTime,
                boundary_type: spec.boundary?.type,
                had_pipelined_suggestion: !!result.nextSuggestion,
              }),
            );
            // Speculation completed fully (no boundary) — render results in UI
            // 投機実行が完全に（境界なしで）完了した — 結果を UI に描画する
            // 【補足】ここでは boundary を再判定しないが、境界で止まった投機実行は status が 'boundary' になるため、
            // 【補足】上の採用条件（spec.status === 'completed'）の時点で既に除外されている（packages/core/src/followup/speculation.ts）。
            {
              const now = Date.now();

              // Render each speculated message as the appropriate HistoryItem
              // 投機実行で得た各メッセージを、適切な HistoryItem として描画する
              for (let mi = 0; mi < result.messages.length; mi++) {
                const msg = result.messages[mi];
                if (msg.role === 'user' && msg.parts) {
                  // Check if this is a tool result (functionResponse) or user text
                  // ツールの結果（functionResponse）か、ユーザーのテキストかを確認する
                  const hasText = msg.parts.some(
                    (p) => p.text && !p.functionResponse,
                  );
                  if (hasText) {
                    const text = msg.parts
                      .map((p) => p.text ?? '')
                      .filter(Boolean)
                      .join('');
                    if (text) {
                      historyManager.addItem(
                        { type: 'user' as const, text },
                        now,
                      );
                    }
                  }
                  // functionResponse parts are rendered as part of the tool_group below
                  // functionResponse のパーツは、下の tool_group の一部として描画される
                } else if (msg.role === 'model' && msg.parts) {
                  // Extract text and tool calls separately
                  // テキストとツール呼び出しを分けて取り出す
                  const textParts = msg.parts
                    .filter((p) => p.text && !p.functionCall)
                    .map((p) => p.text!)
                    .join('');
                  const toolCalls = msg.parts.filter((p) => p.functionCall);

                  if (textParts) {
                    historyManager.addItem(
                      { type: 'gemini' as const, text: textParts },
                      now,
                    );
                  }

                  if (toolCalls.length > 0) {
                    // Find matching tool results from the next message
                    // 次のメッセージから対応するツール結果を探す
                    const nextMsg = result.messages[mi + 1];
                    const toolResults =
                      nextMsg?.parts?.filter((p) => p.functionResponse) ?? [];

                    const tools = buildSpeculativeToolDisplays(
                      toolCalls,
                      toolResults,
                    );

                    const toolGroupItem: HistoryItemWithoutId = {
                      type: 'tool_group' as const,
                      tools,
                    };
                    historyManager.addItem(toolGroupItem, now);
                  }
                }
              }
            }
            if (result.nextSuggestion) {
              setPromptSuggestion(result.nextSuggestion);
            }
          })
          .catch(() => {
            // Fallback: submit normally
            // フォールバック: 通常どおり送信する
            addMessage(
              submittedValue,
              false,
              submittedPrompt,
              shellModeActive,
              ...submissionMetadata,
            );
          });
        speculationRef.current = IDLE_SPECULATION;
        return;
      }

      // Automatic speculation never received the current human intent.
      // 自動の投機実行は、現在の人間の意図を受け取っていない。
      // 【補足】そのため実行中の投機実行や、ワークフロー意図が必要な場合は破棄（abort）してから通常送信する。
      if (
        spec.status === 'running' ||
        needsWorkflowIntent ||
        (spec.status !== 'idle' && config.hasWorkflowModeContext())
      ) {
        abortSpeculation(spec).catch(() => {});
        speculationRef.current = IDLE_SPECULATION;
      }

      if (
        streamingState === StreamingState.Idle &&
        !isProcessing &&
        isSlashCommand(submittedValue)
      ) {
        void Promise.resolve(
          submitQuery(submittedValue, SendMessageType.UserQuery, undefined, {
            submittedPrompt,
            displayText,
            ...(pasteExpansions?.size ? { pasteExpansions } : {}),
          }),
        ).catch((error) => {
          debugLogger.warn('Failed to admit slash command', error);
        });
        return;
      }

      addMessage(
        submittedValue,
        false,
        submittedPrompt,
        shellModeActive,
        ...submissionMetadata,
      );
    },
    [
      addMessage,
      agentViewState,
      streamingState,
      isProcessing,
      submitQuery,
      handleSlashCommand,
      slashCommands,
      config,
      llmClient,
      historyManager,
      settings.merged.tools?.workflowSizeGuideline,
      setBufferText,
      shellModeActive,
      vimEnabled,
      pendingPastes,
    ],
  );

  // 【補足】/arena のモデル選択ダイアログで選んだモデル一覧を、入力欄に /arena start コマンドとして書き込む。
  const handleArenaModelsSelected = useCallback(
    (models: string[]) => {
      const value = models.join(',');
      buffer.setText(`/arena start --models ${value} `);
      closeArenaDialog();
    },
    [buffer, closeArenaDialog],
  );

  // Welcome back functionality (must be after handleFinalSubmit)
  // 「おかえりなさい」機能（handleFinalSubmit より後に置く必要がある）
  // 【補足】useWelcomeBack: 前回のプロジェクト要約（.qwen/PROJECT_SUMMARY.md）を基に「おかえりなさい」ダイアログを出し、
  // 【補足】「続ける」を選ぶと続きのプロンプトを入力欄に差し込む（送信はしない。渡している handleFinalSubmit はフック内で未使用）。
  const {
    welcomeBackInfo,
    showWelcomeBackDialog,
    welcomeBackChoice,
    handleWelcomeBackSelection,
    handleWelcomeBackClose,
  } = useWelcomeBack(config, handleFinalSubmit, buffer, settings.merged);

  // 【補足】pendingHistoryItems: スラッシュコマンド由来と LLM 由来の「まだ確定していない（描画中の）」履歴項目を連結したもの。
  const pendingHistoryItems = useMemo(
    () => [...pendingSlashCommandHistoryItems, ...pendingLlmHistoryItems],
    [pendingSlashCommandHistoryItems, pendingLlmHistoryItems],
  );
  const rawStickyTodos = useMemo(
    () => getStickyTodos(historyManager.history, pendingHistoryItems),
    [historyManager.history, pendingHistoryItems],
  );
  const stickyTodos = useStableStickyTodos(rawStickyTodos);
  const hasExecutingTool = isToolExecuting(pendingHistoryItems);
  const hasPendingCompression = isCompressionPending(pendingHistoryItems);

  // Terminal tab progress bar (OSC 9;4) for iTerm2/Ghostty
  // iTerm2/Ghostty 向けのターミナルタブの進捗バー（OSC 9;4）
  useTerminalProgress(streamingState, hasExecutingTool);

  // 【補足】ESC 等でターンをキャンセルしたときの後処理（useLlmStream から cancelHandlerRef 経由で呼ばれる）。主な流れ:
  // 【補足】1. キュー済み入力をすべて入力欄へ戻す → 2. 中断された Goal / Mod の合成プロンプトをチャット履歴から除去 →
  // 【補足】3. 安全なら直前のプロンプトを入力欄へ戻し、何も出力されていなければ「プロンプト + Request cancelled.」の組を履歴から巻き戻す。
  // 【補足】注意: useCallback の結果を毎描画で ref に代入している（フックは条件分岐の外で常に呼ぶ必要があるため、この書き方でも規則に反しない）。
  cancelHandlerRef.current = useCallback(
    (info?: CancelSubmitInfo) => {
      // Combine the React-state pending items (slash command, retry countdown,
      // tool group, etc.) with the synchronous snapshot of the LLM pending
      // item from `useLlmStream`. The snapshot closes the race where a
      // stream chunk just set `pendingHistoryItem` but the consumer's React
      // state still reads as empty — without it, auto-restore could wrongly
      // truncate just-committed meaningful content.
      //
      // 日本語
      // React 状態の保留項目（スラッシュコマンド、再試行のカウントダウン、ツールグループなど）と、
      // `useLlmStream` が持つ LLM の保留項目の同期スナップショットを合わせる。スナップショットにより、
      // ストリームのチャンクが `pendingHistoryItem` を設定した直後で、利用側の React 状態がまだ空に見えるという競合（race）を塞ぐ —
      // これが無いと、自動復元が確定したばかりの意味のある内容を誤って切り捨てかねない。
      const pendingHistoryItems: HistoryItemWithoutId[] = [
        ...pendingSlashCommandHistoryItems,
        ...pendingLlmHistoryItems,
      ];
      if (info?.pendingItem) {
        pendingHistoryItems.push(info.pendingItem);
      }
      const draftWasEmpty = buffer.text.length === 0;

      // Always drain the queue back into the buffer (claude-code parity:
      // popAllEditable preserves queued text on every cancel path, including
      // tool-execution cancels — never silently drop the user's queued work).
      //
      // 日本語
      // キューの内容は常に入力バッファへ戻す（claude-code と同等の挙動: popAllEditable はツール実行中のキャンセルを含む
      // あらゆるキャンセル経路でキュー済みのテキストを保持する — ユーザーがキューに積んだ作業を黙って捨てることは決してない）。
      const goalTurnKeys = removeGoalTurns();
      if (goalTurnKeys.length > 0) {
        releaseQueuedGoalReservations(goalTurnKeys);
      }
      const popped = popAllMessages();
      if (popped) {
        const hasUnknownInput =
          popped.hasUnknownInput ||
          (!draftWasEmpty && humanInputProvenanceUnavailableRef.current);
        // Same contract as the auto-restore path below: the buffer holds the
        // user's own text, and the model-bound copy rides along so an
        // unchanged resubmit keeps the one-shot notice (#11553).
        //
        // 日本語
        // 下の自動復元の経路と同じ約束事: バッファにはユーザー自身のテキストを入れ、モデル向けのコピーも一緒に持たせておくことで、
        // 変更なしで再送信したときに一度きりの通知が保たれる（#11553）。
        const draft = restorePasteDraft(
          popped.displayText ?? popped.submittedPrompt ?? popped.modelText,
          popped.pasteExpansions ?? new Map(),
          pendingPastes,
        );
        const restoredText = draft.text;
        setPendingPastes(draft.pasteExpansions);
        restoredSubmissionRef.current = {
          modelText: restoredText,
          submittedPrompt: popped.submittedPrompt,
          displayText: popped.displayText,
          humanInput: popped.humanInput,
          ...(hasUnknownInput ? { hasUnknownInput: true } : {}),
          ...(popped.pasteExpansions?.size
            ? { pasteExpansions: popped.pasteExpansions }
            : {}),
          modelSubmission: popped.modelText,
        };
        submittedPromptProvenanceUnavailableRef.current = false;
        humanInputProvenanceUnavailableRef.current =
          hasUnknownInput === true || popped.humanInput === undefined;
        const currentText = buffer.text;
        buffer.setText(
          currentText ? `${restoredText}\n${currentText}` : restoredText,
        );
      }

      // A cancelled Goal continuation turn appended its synthetic prompt to
      // the chat history but has no UI user item (lastTurnUserItem is null),
      // so the auto-restore branch below bails out before its orphan strip
      // runs. Strip the orphaned prompt here; otherwise appendCuratedContent
      // merges the user's NEXT real message into the "no new real user input"
      // preamble. A Mod's own prompt is stripped the same way: the person
      // stopped it, so the next prompt must not reach the model behind it.
      // Safe even if the turn already produced a model response: the strip
      // only pops trailing user entries, and a responded prompt is not
      // trailing.
      //
      // 日本語
      // キャンセルされた Goal の継続ターンは、合成プロンプトをチャット履歴に追加しているが UI 上のユーザー項目は無い
      // （lastTurnUserItem が null）ので、下の自動復元の分岐は孤立エントリの除去に至る前に抜けてしまう。
      // そこでここで孤立したプロンプトを取り除く。そうしないと appendCuratedContent が、ユーザーの「次の」本物のメッセージを
      // 「新しい実ユーザー入力なし」の前置きに併合してしまう。Mod 自身のプロンプトも同様に取り除く: 本人が止めたのだから、
      // 次のプロンプトがその後ろに続いてモデルに届いてはならない。
      // ターンが既にモデルの応答を生成していても安全: 除去は末尾のユーザーエントリだけを取り出し、応答済みのプロンプトは末尾ではないため。
      if (info?.wasGoalTurn || info?.wasModPromptTurn) {
        llmClient?.stripOrphanedUserEntriesFromHistory?.(true);
      }

      // Restore-on-cancel: pull the just-submitted prompt back into the input
      // box when it is safe to do so. If nothing meaningful was produced,
      // also rewind the stranded "user prompt + Request cancelled." pair. If
      // output exists, keep the transcript and restore only the editable text.
      //
      // Guards (all required):
      //   - Buffer was empty before the queue drain (don't clobber typed-during-
      //     loading text).
      //   - Queue was empty (popped === null): if the user queued more input,
      //     they've moved on — don't undo their previous prompt.
      //   - No pending stream item carries meaningful content. `tool_group` is
      //     non-synthetic regardless of status (executing/canceled/done), so
      //     this also covers the tool-execution cancel case.
      //   - Items committed AFTER the last user prompt are all synthetic
      //     (info/error/warning/cancel notice).
      //
      // truncateToItem is functional setState — it observes the latest queued
      // history, including any INFO/pending item just appended by
      // cancelOngoingRequest, and slices them all off together with the user
      // item. No flicker because React batches with the same render pass.
      // Each bail-out below is silent in production; toggle DEBUG=1 to
      // diagnose "ESC pressed but my prompt didn't return to the input box"
      // by reading which guard fired.
      //
      // 日本語
      // キャンセル時の復元: 安全な場合は、送信したばかりのプロンプトを入力欄に戻す。意味のある出力が何も生成されていなければ、
      // 取り残された「ユーザープロンプト + Request cancelled.」の組も巻き戻す。出力がある場合はトランスクリプトを残し、
      // 編集可能なテキストだけを復元する。
      //
      // ガード（すべて必須）:
      //   - キューを流し込む前にバッファが空だった（読み込み中に入力されたテキストを上書きしない）。
      //   - キューが空だった（popped === null）: ユーザーがさらに入力をキューに積んでいたなら、既に先へ進んでいる —
      //     前のプロンプトを取り消さない。
      //   - 保留中のストリーム項目に意味のある内容が無い。`tool_group` は状態（実行中/キャンセル/完了）に関係なく
      //     合成（synthetic）ではないので、ツール実行中のキャンセルもこれでカバーされる。
      //   - 最後のユーザープロンプトより後に確定した項目がすべて合成（info/error/warning/キャンセル通知）である。
      //
      // truncateToItem は関数形式の setState である — 最新のキュー済み履歴（cancelOngoingRequest が追加したばかりの
      // INFO/保留項目を含む）を観測し、それらをユーザー項目と一緒にまとめて切り落とす。React が同じ描画パスにまとめるので、ちらつきは無い。
      // 以下の各離脱（bail-out）は本番環境では無言である。「ESC を押したのにプロンプトが入力欄に戻らない」を調べるには
      // DEBUG=1 にして、どのガードが発動したかを読む。
      if (!draftWasEmpty) {
        debugLogger.debug('auto-restore bail: buffer was non-empty');
        return;
      }
      if (popped !== null) {
        debugLogger.debug(
          'auto-restore bail: queue had items (drained to buffer)',
        );
        return;
      }

      // The cancelled turn must have added a `user` history item itself —
      // Cron / Notification / slash submit_prompt / Retry paths submit
      // without pushing a user item, so they have no prompt to restore.
      //
      // 日本語
      // キャンセルされたターン自身が `user` の履歴項目を追加していなければならない —
      // Cron / 通知 / スラッシュコマンドの submit_prompt / 再試行の経路はユーザー項目を追加せずに送信するので、復元すべきプロンプトが無い。
      const cancelledTurnUserItem = info?.lastTurnUserItem;
      if (cancelledTurnUserItem == null) {
        debugLogger.debug(
          'auto-restore bail: cancelled turn did not add a user history item',
        );
        return;
      }
      // 【補足】restoreCancelledPrompt: キャンセルされたプロンプトを入力欄へ書き戻し、由来情報を restoredSubmissionRef に記録する。
      // 【補足】履歴を巻き戻すかどうかに関係なく、復元できる場合は最終的にこれが呼ばれる。
      const restoreCancelledPrompt = () => {
        const draft = restorePasteDraft(
          cancelledTurnUserItem.text,
          cancelledTurnUserItem.pasteExpansions ?? new Map(),
          pendingPastes,
        );
        setPendingPastes(draft.pasteExpansions);
        restoredSubmissionRef.current = {
          modelText: draft.text,
          displayText: draft.text,
          ...(cancelledTurnUserItem.pasteExpansions?.size
            ? { pasteExpansions: cancelledTurnUserItem.pasteExpansions }
            : {}),
          humanInput: cancelledTurnUserItem.humanInput,
          ...(cancelledTurnUserItem.hasUnknownInput
            ? { hasUnknownInput: true }
            : {}),
          ...(cancelledTurnUserItem.submittedPrompt === undefined
            ? {}
            : { submittedPrompt: cancelledTurnUserItem.submittedPrompt }),
          ...(cancelledTurnUserItem.modelText === undefined
            ? {}
            : { modelSubmission: cancelledTurnUserItem.modelText }),
        };
        submittedPromptProvenanceUnavailableRef.current = false;
        humanInputProvenanceUnavailableRef.current =
          cancelledTurnUserItem.hasUnknownInput === true ||
          cancelledTurnUserItem.humanInput === undefined;
        buffer.setText(draft.text);
      };

      if (pendingHistoryItems.some((item) => item.type === 'tool_group')) {
        debugLogger.debug(
          'auto-restore bail: tool execution is pending or committed',
        );
        return;
      }

      // Synchronous "did the turn produce any content event" flag from
      // useLlmStream. Catches the race where the pre-cancel flush
      // committed gemini_content via addItem and a later thought event
      // overwrote pendingHistoryItem with a synthetic value — the
      // committed text isn't in historyRef.current yet (React hasn't
      // re-rendered), so the trailing-only-synthetic check below would
      // otherwise pass and we'd wrongly truncate the committed content.
      //
      // 日本語
      // useLlmStream からの「そのターンで内容イベントが 1 つでも生成されたか」という同期フラグ。
      // キャンセル前のフラッシュが addItem で gemini_content を確定し、その後の思考（thought）イベントが pendingHistoryItem を
      // 合成値で上書きした、という競合を捕まえる — 確定したテキストはまだ historyRef.current に入っていない（React が再描画していない）ので、
      // これが無いと下の「末尾が合成項目のみ」チェックが通ってしまい、確定した内容を誤って切り捨てることになる。
      if (info?.turnProducedMeaningfulContent) {
        debugLogger.debug(
          'auto-restore: preserving streamed output and restoring prompt text',
        );
        restoreCancelledPrompt();
        return;
      }
      if (pendingHistoryItems.some((item) => !isSyntheticHistoryItem(item))) {
        debugLogger.debug(
          'auto-restore bail: pending stream item has meaningful content',
        );
        return;
      }

      const history = historyRef.current;
      const lastUserIdx = findLastUserItemIndex(history);
      if (lastUserIdx === -1) {
        debugLogger.debug('auto-restore bail: no user item in history');
        return;
      }
      if (!itemsAfterAreOnlySynthetic(history, lastUserIdx)) {
        debugLogger.debug(
          'auto-restore: preserving committed output and restoring prompt text',
        );
        restoreCancelledPrompt();
        return;
      }

      const lastUserItem = history[lastUserIdx];
      if (lastUserItem.type !== 'user') {
        debugLogger.debug(
          'auto-restore bail: lastUserItem type narrowing failed (unexpected)',
        );
        return;
      }
      // Identity match: the user item we're rewinding has to be the one
      // this turn added. Use ID (not just text) so a consecutive-
      // duplicate user submit — where `addItem` skipped insertion but
      // still returned a fresh id — doesn't make this guard wrongly
      // match an older identical-text USER row. Text is checked too as
      // a cheap sanity belt.
      //
      // 日本語
      // 同一性の一致: 巻き戻すユーザー項目は、このターンが追加したものでなければならない。テキストだけでなく ID を使うのは、
      // 連続した重複のユーザー送信 — `addItem` が挿入を省略したのに新しい ID を返した場合 — で、このガードが
      // 同じテキストの古いユーザー行に誤って一致しないようにするため。安価な安全策としてテキストも確認する。
      if (
        lastUserItem.id !== cancelledTurnUserItem.id ||
        lastUserItem.text !== cancelledTurnUserItem.text
      ) {
        debugLogger.debug(
          'auto-restore bail: lastUserItem identity does not match cancelled-turn user item',
        );
        return;
      }
      debugLogger.debug(
        'auto-restore: rewinding cancelled turn and restoring prompt',
      );
      historyManager.truncateToItem(lastUserItem.id);
      // Repaint the terminal so the cancelled `> prompt` and trailing
      // INFO disappear from the static-rendered transcript. Ink's
      // `<Static>` region is append-only — once a line has been printed,
      // shrinking the underlying array doesn't unprint it. `refreshStatic`
      // writes the ANSI clear-terminal escape AND bumps the static
      // remount key so the next render reprints only the truncated
      // history. Matches what `/clear` and `handleClearScreen` do for
      // the same reason. Skipping this leaves the user seeing the
      // cancelled prompt twice — once in scrollback and once pre-filled
      // in the input buffer.
      //
      // 日本語
      // キャンセルされた `> prompt` と末尾の INFO が static で描画されたトランスクリプトから消えるよう、ターミナルを再描画する。
      // Ink の `<Static>` 領域は追記専用 — 一度出力した行は、元の配列を縮めても消えない。`refreshStatic` は ANSI の
      // 画面消去エスケープを書き込み、かつ static の再マウントキーを進めるので、次の描画では切り詰めた履歴だけが再出力される。
      // `/clear` や `handleClearScreen` が同じ理由で行っていることと同じ。これを省くと、ユーザーにはキャンセルしたプロンプトが
      // 2 回見えてしまう — スクロールバックに 1 回、入力バッファに事前入力された状態で 1 回。
      refreshStatic();
      restoreCancelledPrompt();
      // Third cleanup leg: the in-memory chat history. `LlmChat`
      // appends the user content before the stream generator runs, and
      // the abort path doesn't pop it. Without this strip, the NEXT
      // request's wire payload would carry the cancelled prompt as an
      // orphan user turn alongside the new one — model context would
      // contradict what the UI told the user was rewound. Mirrors the
      // existing strip in the Retry submit path
      // (LlmClient.sendMessageStream).
      //
      // 日本語
      // 3 つ目の後始末: メモリ上のチャット履歴。`LlmChat` はストリームのジェネレーターが動く前にユーザーの内容を追加し、
      // 中断経路ではそれを取り除かない。この除去が無いと、次のリクエストの送信内容に、キャンセルしたプロンプトが
      // 新しいプロンプトと並んで孤立したユーザーターンとして含まれてしまう — モデルのコンテキストが、UI がユーザーに
      // 「巻き戻した」と伝えた内容と矛盾することになる。再試行の送信経路（LlmClient.sendMessageStream）にある既存の除去と同じ。
      llmClient?.stripOrphanedUserEntriesFromHistory?.(true);
      // Also undo the cross-session ↑-history disk entry written by
      // useLlmStream's `logger.logMessage` — otherwise
      // getPreviousUserMessages would resurrect the cancelled prompt next
      // session. Fire-and-forget; the UI restore must not block on disk
      // I/O. Logger.removeLastUserMessage already swallows internal
      // errors and returns false, but attach a .catch as defence so a
      // future code path that throws doesn't surface as an
      // UnhandledPromiseRejection.
      //
      // 日本語
      // useLlmStream の `logger.logMessage` が書き込んだ、セッションをまたぐ ↑ 履歴のディスク上のエントリも取り消す —
      // そうしないと次のセッションで getPreviousUserMessages がキャンセルしたプロンプトを復活させてしまう。
      // 投げっぱなし（fire-and-forget）で行う。UI の復元をディスク I/O で止めてはならない。Logger.removeLastUserMessage は
      // 内部エラーを既に握りつぶして false を返すが、将来例外を投げるコード経路が UnhandledPromiseRejection として
      // 表に出ないよう、防御として .catch を付けておく。
      if (info?.canUndoLastLoggedUserMessage) {
        void logger?.removeLastUserMessage().catch((err: unknown) => {
          debugLogger.debug('Failed to undo cancelled prompt from log:', err);
        });
      }
    },
    [
      buffer,
      pendingPastes,
      popAllMessages,
      releaseQueuedGoalReservations,
      removeGoalTurns,
      historyManager,
      logger,
      llmClient,
      refreshStatic,
      pendingSlashCommandHistoryItems,
      pendingLlmHistoryItems,
    ],
  );

  // 【補足】Ctrl+L（画面クリア）: 保留状態をクリアし、履歴を消して画面を消去し、static 領域を再マウントする。
  const handleClearScreen = useCallback(() => {
    clearPendingStateRef.current();
    // Ctrl-L wipes the emitted INFO item without a session switch, so re-arm
    // the latch or the remaining attached files go unannounced afterwards.
    //
    // 日本語
    // Ctrl-L はセッションを切り替えずに出力済みの INFO 項目を消すので、ラッチを再設定する。そうしないと残りの添付ファイルが以後告知されない。
    contextFilesAnnouncedRef.current = false;
    historyManager.clearItems();
    clearScreen();
    remountStaticHistory();
  }, [historyManager, remountStaticHistory]);

  const submitVimPrompt = useCallback(
    (text: string) => {
      buffer.setText('');
      handleFinalSubmit(text, {
        displayText: text,
        humanInput: {
          text: expandPendingPastePlaceholders(text, pendingPastes),
        },
      });
    },
    [buffer, handleFinalSubmit, pendingPastes],
  );
  // Vim's Enter bypasses the composer, so route it through the submit path
  // the composer registers: large-paste expansion, the submit epoch and the
  // stash cleanup all live there.
  //
  // 日本語
  // Vim の Enter は入力欄（composer）を迂回するので、入力欄が登録する送信経路を通す: 大きな貼り付けの展開、
  // 送信エポック、一時退避（stash）の後始末はすべてそこにある。
  // 【補足】入力欄が registerPromptSubmit で送信関数を登録していなければ、submitVimPrompt で直接 handleFinalSubmit を呼ぶ。
  const promptSubmitRef = useRef<((value: string) => void) | null>(null);
  const registerPromptSubmit = useCallback(
    (handler: ((value: string) => void) | null) => {
      promptSubmitRef.current = handler;
    },
    [],
  );
  const handleVimSubmit = useCallback(
    (value: string) => {
      const submit = promptSubmitRef.current;
      if (submit) {
        submit(value);
        return;
      }
      submitVimPrompt(value);
    },
    [submitVimPrompt],
  );
  const { handleInput: vimHandleInput, ownsEscape: vimOwnsEscape } = useVim(
    buffer,
    handleVimSubmit,
    invalidateSubmittedPromptProvenance,
  );

  /**
   * Determines if the input prompt should be active and accept user input.
   * Input is disabled during:
   * - Configuration and chat initialization
   * - Initialization errors
   * - Slash command processing, except pending compression where input can queue
   * - Tool confirmations (WaitingForConfirmation state)
   * - Any future streaming states not explicitly allowed
   *
   * 日本語
   * 入力プロンプトを有効にしてユーザー入力を受け付けるべきかを判定する。
   * 次の間は入力が無効になる:
   * - 設定とチャットの初期化中
   * - 初期化エラー時
   * - スラッシュコマンドの処理中（ただし、入力をキューに積める保留中の圧縮は除く）
   * - ツールの確認待ち（WaitingForConfirmation 状態）
   * - 明示的に許可されていない将来のストリーミング状態
   */
  const isInputActive = isInputActiveForState({
    isConfigInitialized,
    initError,
    isProcessing,
    hasPendingCompression,
    streamingState,
  });

  // 【補足】useFocus: ターミナルウィンドウのフォーカス状態（フォーカス報告エスケープで検知）。useBracketedPaste: 貼り付けを 1 塊として受け取るモードを有効化。
  // 【補足】useAwaySummary: 一定時間離席して戻ったときに、セッションの要約（recap）を履歴に追加する。
  const isFocused = useFocus();
  useBracketedPaste();

  useAwaySummary({
    enabled: settings.merged.general?.showSessionRecap ?? false,
    config,
    isFocused,
    isIdle: streamingState === StreamingState.Idle,
    addItem: historyManager.addItem,
    history: historyManager.history,
    awayThresholdMinutes:
      settings.merged.general?.sessionRecapAwayThresholdMinutes,
  });

  // Context file names computation
  // コンテキストファイル名の算出
  // 【補足】settings の context.fileName が文字列なら配列に包み、未設定ならコアの既定ファイル名一覧（QWEN.md など）を使う。
  const contextFileNames = useMemo(() => {
    const fromSettings = settings.merged.context?.fileName;
    return fromSettings
      ? Array.isArray(fromSettings)
        ? fromSettings
        : [fromSettings]
      : getAllMemoryFilenames();
  }, [settings.merged.context?.fileName]);
  // Initial prompt handling
  // 起動時のプロンプト（コマンドライン引数で渡された初期質問）の処理
  // 【補足】初期化完了・認証済み・ダイアログ非表示などの条件がそろった時点で一度だけ handleFinalSubmit で送信する。
  const initialPrompt = useMemo(() => config.getQuestion(), [config]);
  const initialPromptSubmitted = useRef(false);

  useEffect(() => {
    if (
      initialPrompt &&
      isConfigInitialized &&
      !initialPromptSubmitted.current &&
      !isAuthenticating &&
      !isAuthDialogOpen &&
      !isThemeDialogOpen &&
      !isEditorDialogOpen &&
      !showWelcomeBackDialog &&
      welcomeBackChoice !== 'restart' &&
      llmClient?.isInitialized?.()
    ) {
      handleFinalSubmit(initialPrompt);
      initialPromptSubmitted.current = true;
    }
  }, [
    initialPrompt,
    isConfigInitialized,
    handleFinalSubmit,
    isAuthenticating,
    isAuthDialogOpen,
    isThemeDialogOpen,
    isEditorDialogOpen,
    showWelcomeBackDialog,
    welcomeBackChoice,
    llmClient,
  ]);

  // Generate prompt suggestions when streaming completes. Enabled by default:
  // `mergeSettings` doesn't apply the schema `default: true`, so the runtime
  // gate must treat an unset value as enabled. Only an explicit `false` opts out.
  //
  // 日本語
  // ストリーミング完了時にプロンプト提案を生成する。既定で有効: `mergeSettings` はスキーマの `default: true` を適用しないので、
  // 実行時の判定は未設定の値を有効として扱わなければならない。明示的な `false` だけが無効化する。
  const followupSuggestionsEnabled =
    settings.merged.ui?.enableFollowupSuggestions !== false;

  useEffect(() => {
    // Clear suggestion when feature is disabled at runtime
    // 実行時に機能が無効化されたら提案をクリアする
    if (!followupSuggestionsEnabled) {
      suggestionAbortRef.current?.abort();
      setPromptSuggestion(null);
      if (speculationRef.current.status === 'running') {
        abortSpeculation(speculationRef.current).catch(() => {});
        speculationRef.current = IDLE_SPECULATION;
      }
    }

    // Clear suggestion and abort pending generation/speculation when a new turn starts
    // 新しいターンが始まったら、提案をクリアし、保留中の生成/投機実行を中断する
    if (
      prevStreamingStateRef.current === StreamingState.Idle &&
      streamingState === StreamingState.Responding
    ) {
      suggestionAbortRef.current?.abort();
      setPromptSuggestion(null);
      if (speculationRef.current.status !== 'idle') {
        abortSpeculation(speculationRef.current).catch(() => {});
        speculationRef.current = IDLE_SPECULATION;
      }
    }

    // Only trigger when transitioning from Responding to Idle (and enabled)
    // Skip when dialogs are active, in plan mode, elicitation pending, or last response was error
    //
    // 日本語
    // Responding から Idle への遷移時（かつ有効時）にだけ発火する
    // ダイアログ表示中、プランモード、情報要求（elicitation）の保留中、または直前の応答がエラーだった場合はスキップする
    // 【補足】提案生成は LLM への追加リクエスト（packages/core の generatePromptSuggestion）で、AbortController で中断可能にしている。
    if (
      followupSuggestionsEnabled &&
      config.isInteractive() &&
      !config.getSdkMode() &&
      prevStreamingStateRef.current === StreamingState.Responding &&
      streamingState === StreamingState.Idle &&
      // Check both committed history and pending items for errors
      // (API errors go to pendingLlmHistoryItems, not historyManager.history)
      //
      // 日本語
      // 確定済みの履歴と保留中の項目の両方でエラーを確認する
      // （API エラーは historyManager.history ではなく pendingLlmHistoryItems に入る）
      historyManager.history[historyManager.history.length - 1]?.type !==
        'error' &&
      !pendingLlmHistoryItems.some((item) => item.type === 'error') &&
      !shellConfirmationRequest &&
      !confirmationRequest &&
      !isPermissionsDialogOpen &&
      settingInputRequests.length === 0 &&
      config.getApprovalMode() !== ApprovalMode.PLAN
    ) {
      const ac = new AbortController();
      suggestionAbortRef.current = ac;

      const generate = async () => {
        const mods = getInteractiveModSession(config);
        if (mods) await mods.ready;
        ac.signal.throwIfAborted();
        // Only clone the tail — full structuredClone of a large resumed session
        // causes transient heap peaks that trigger OOM (#4624).
        //
        // 日本語
        // 末尾だけを複製する — 大きな再開セッション全体を structuredClone すると、一時的なヒープのピークが OOM を引き起こす（#4624）。
        const conversationHistory = llmClient.getHistoryTail(40, true);
        return generatePromptSuggestion(
          config,
          conversationHistory,
          ac.signal,
          {
            // On by default: the schema declares `default: true`, but
            // `mergeSettings` doesn't apply schema defaults, so an unset value is
            // `undefined` and a `=== true` gate left the cache-aware fork as dead
            // code unless the flag was explicitly set (#9230). Only an explicit
            // `false` opts out of cache sharing. This flag does not inherit the
            // follow-up suggestion runtime gate.
            //
            // 日本語
            // 既定で有効: スキーマは `default: true` を宣言しているが、`mergeSettings` はスキーマの既定値を適用しないので、
            // 未設定の値は `undefined` になり、`=== true` の判定ではフラグを明示的に設定しない限り、キャッシュを意識したフォークが
            // デッドコードになっていた（#9230）。明示的な `false` だけがキャッシュ共有を無効にする。
            // このフラグはフォローアップ提案の実行時判定を引き継がない。
            enableCacheSharing:
              settings.merged.ui?.enableCacheSharing !== false,
          },
        );
      };
      void generate()
        .then((result) => {
          if (ac.signal.aborted) return;
          if (result.suggestion) {
            setPromptSuggestion(result.suggestion);
            // Start speculation if enabled (runs in background)
            // 有効なら投機実行を開始する（バックグラウンドで実行される）
            if (
              settings.merged.ui?.enableSpeculation &&
              !config.hasWorkflowModeContext()
            ) {
              startSpeculation(config, result.suggestion, ac.signal)
                .then((state) => {
                  if (ac.signal.aborted || config.hasWorkflowModeContext()) {
                    void abortSpeculation(state).catch(() => {});
                    return;
                  }
                  speculationRef.current = state;
                })
                .catch(() => {
                  // Speculation failure is non-blocking
                  // 投機実行の失敗は処理を妨げない
                });
            }
          } else if (result.filterReason) {
            // Log suppressed suggestion for analytics
            // 分析用に、抑制された提案をログに記録する
            logPromptSuggestion(
              config,
              new PromptSuggestionEvent({
                outcome: 'suppressed',
                reason: result.filterReason,
              }),
            );
          }
        })
        .catch(() => {
          // Silently degrade — don't disrupt the user experience
          // 黙って機能を落とす — ユーザー体験を妨げない
        });
    }

    // Only update prev ref when streamingState actually changes, so that
    // dialog-dependency re-runs don't cause us to miss a Responding→Idle transition.
    //
    // 日本語
    // streamingState が実際に変わったときだけ前回値の ref を更新する。こうすることで、ダイアログ関連の依存による再実行で
    // Responding→Idle の遷移を見逃さないようにする。
    if (prevStreamingStateRef.current !== streamingState) {
      prevStreamingStateRef.current = streamingState;
    }

    return () => {
      suggestionAbortRef.current?.abort();
      // Cleanup speculation on unmount (#21)
      // アンマウント時に投機実行を後始末する（#21）
      if (speculationRef.current.status !== 'idle') {
        abortSpeculation(speculationRef.current).catch(() => {});
        speculationRef.current = IDLE_SPECULATION;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- guards may change independently
  }, [
    streamingState,
    followupSuggestionsEnabled,
    shellConfirmationRequest,
    confirmationRequest,
    isPermissionsDialogOpen,
    settingInputRequests,
  ]);

  // Abort speculation when promptSuggestion is cleared (new turn or feature toggle).
  // promptSuggestion is only cleared when the model responds or the feature is disabled;
  // user typing/paste no longer dismisses it — the AbortController in InputPrompt handles
  // that path, so this effect only fires on state changes from non-user-input sources.
  //
  // 日本語
  // promptSuggestion がクリアされたら（新しいターン、または機能の切り替え）、投機実行を中断する。
  // promptSuggestion がクリアされるのは、モデルが応答したときか機能が無効化されたときだけである。
  // ユーザーの入力や貼り付けではもう却下されない — その経路は InputPrompt 内の AbortController が扱うので、
  // この effect は、ユーザー入力以外を発生源とする状態変化でのみ発火する。
  useEffect(() => {
    if (!promptSuggestion && speculationRef.current.status !== 'idle') {
      abortSpeculation(speculationRef.current).catch(() => {});
      speculationRef.current = IDLE_SPECULATION;
    }
  }, [promptSuggestion]);

  // 【補足】IDE 連携: 現在の IDE（VS Code 等）を検出し、IDE モードが未使用で案内も未表示なら、IDE 連携の案内（nudge）を表示する。
  const [idePromptAnswered, setIdePromptAnswered] = useState(false);
  const [currentIDE, setCurrentIDE] = useState<IdeInfo | null>(null);
  const [startupIdeConnectionStatus, setStartupIdeConnectionStatus] =
    useState<StartupIdeConnectionStatus>({ state: 'idle' });

  useEffect(() => {
    if (config.getShellExecutionSandbox?.()) return;
    const getIde = async () => {
      const ideClient = await IdeClient.getInstance();
      const currentIde = ideClient.getCurrentIde();
      setCurrentIDE(currentIde || null);
    };
    getIde();
  }, [config]);
  const shouldShowIdePrompt = Boolean(
    !config.getShellExecutionSandbox?.() &&
      currentIDE &&
      !config.getIdeMode() &&
      !settings.merged.ide?.hasSeenNudge &&
      !idePromptAnswered,
  );

  // Command migration nudge
  // コマンド形式の移行の案内（nudge）
  // 【補足】旧形式（TOML）のカスタムコマンドファイルがあれば、新形式への移行を提案する（useCommandMigration）。
  const {
    showMigrationNudge: shouldShowCommandMigrationNudge,
    tomlFiles: commandMigrationTomlFiles,
    setShowMigrationNudge: setShowCommandMigrationNudge,
  } = useCommandMigration(settings, config.storage);

  const [showToolDescriptions, setShowToolDescriptions] =
    useState<boolean>(false);

  // 【補足】レンダリングモード（'render' = Markdown 整形表示 / 'raw' = 生テキスト）の状態。設定値の変更に追従し、
  // 【補足】初回マウント時はスキップする（ref で「初回かどうか」を記録するイディオム）。
  const configuredRenderMode = settings.merged.ui?.renderMode;
  const [renderMode, setRenderMode] = useState<RenderMode>(
    configuredRenderMode === 'raw' ? 'raw' : 'render',
  );
  const renderModeConfigMountedRef = useRef(false);
  useEffect(() => {
    if (!renderModeConfigMountedRef.current) {
      renderModeConfigMountedRef.current = true;
      return;
    }

    setRenderMode(configuredRenderMode === 'raw' ? 'raw' : 'render');
  }, [configuredRenderMode]);
  const renderModeMountedRef = useRef(false);
  useEffect(() => {
    if (!renderModeMountedRef.current) {
      renderModeMountedRef.current = true;
      return;
    }

    refreshStatic();
  }, [renderMode, refreshStatic]);
  // 【補足】Ctrl+C / Ctrl+D / Esc の「1 回押された」状態とタイマー。2 回目の押下を一定時間内に受けたら終了やクリアなどを行う（二度押し判定）。
  const [ctrlCPressedOnce, setCtrlCPressedOnce] = useState(false);
  const ctrlCTimerRef = useRef<NodeJS.Timeout | null>(null);
  const [ctrlDPressedOnce, setCtrlDPressedOnce] = useState(false);
  const ctrlDTimerRef = useRef<NodeJS.Timeout | null>(null);
  const [escapePressedOnce, setEscapePressedOnce] = useState(false);
  const escapeTimerRef = useRef<NodeJS.Timeout | null>(null);

  // Mirror of the context-menu open state: the provider wraps the app below
  // this component's own always-active keypress handler, so the handler
  // cannot call useContextMenu() — the provider reports changes here instead.
  //
  // 日本語
  // コンテキストメニューの開閉状態のミラー: プロバイダーは、このコンポーネント自身の常時有効なキー入力ハンドラーより
  // 下でアプリを包んでいるため、そのハンドラーは useContextMenu() を呼べない — 代わりにプロバイダーがここへ変化を報告する。
  const contextMenuOpenRef = useRef(false);
  const handleContextMenuChange = useCallback((open: boolean) => {
    contextMenuOpenRef.current = open;
  }, []);
  const dialogsVisibleRef = useRef(false);
  const [isRewindSelectorOpen, setIsRewindSelectorOpen] = useState(false);
  const [rewindEscPending, setRewindEscPending] = useState(false);
  const [constrainHeight, setConstrainHeight] = useState<boolean>(true);
  const [ideContextState, setIdeContextState] = useState<
    IdeContext | undefined
  >();
  const [showEscapePrompt, setShowEscapePrompt] = useState(false);
  const [showIdeRestartPrompt, setShowIdeRestartPrompt] = useState(false);

  // 【補足】起動時の承認系ダイアログ: フォルダー信頼（useFolderTrust）、MCP サーバーの承認（useMcpApproval）、
  // 【補足】プロジェクトフックの承認（useProjectHooksApproval）。いずれもセキュリティ上、ユーザーの明示的な許可を求めるもの。
  const { isFolderTrustDialogOpen, handleFolderTrustSelect, isRestarting } =
    useFolderTrust(settings, setIsTrustedFolder);
  const {
    isMcpApprovalDialogOpen,
    currentMcpApproval,
    pendingMcpApprovals,
    mcpApprovalRemaining,
    handleMcpApprovalSelect,
  } = useMcpApproval(config);
  const {
    isProjectHooksApprovalDialogOpen,
    pendingProjectHooks,
    handleProjectHooksApprovalSelect,
  } = useProjectHooksApproval(config, settings, (notice) =>
    addHistoryItem(notice, Date.now()),
  );
  const {
    needsRestart: ideNeedsRestart,
    restartReason: ideTrustRestartReason,
  } = useIdeTrustListener(!config.getShellExecutionSandbox?.());
  const {
    isFeedbackDialogOpen,
    openFeedbackDialog,
    closeFeedbackDialog,
    temporaryCloseFeedbackDialog,
    submitFeedback,
  } = useFeedbackDialog({
    config,
    settings,
    streamingState,
    history: historyManager.history,
    sessionStats,
  });
  // 【補足】dialogsVisible: いずれかのダイアログ/確認プロンプトが表示中なら true。キューの送信停止・入力欄の非表示・
  // 【補足】フッターの再計測・ショートカットの抑止など、多くの箇所の判定に使われる。dialogsVisibleRef は最新値をコールバックから読むための写し。
  const dialogsVisible =
    showWelcomeBackDialog ||
    shouldShowIdePrompt ||
    shouldShowCommandMigrationNudge ||
    isFolderTrustDialogOpen ||
    isMcpApprovalDialogOpen ||
    isProjectHooksApprovalDialogOpen ||
    !!shellConfirmationRequest ||
    !!confirmationRequest ||
    confirmUpdateExtensionRequests.length > 0 ||
    !!providerUpdateRequest ||
    settingInputRequests.length > 0 ||
    pluginChoiceRequests.length > 0 ||
    isThemeDialogOpen ||
    isSettingsDialogOpen ||
    isStatusLineDialogOpen ||
    isMemoryDialogOpen ||
    isModelDialogOpen ||
    isTrustDialogOpen ||
    activeArenaDialog !== null ||
    isPermissionsDialogOpen ||
    isAuthDialogOpen ||
    isAuthenticating ||
    isEditorDialogOpen ||
    showIdeRestartPrompt ||
    isSubagentCreateDialogOpen ||
    isAgentsManagerDialogOpen ||
    isSkillsManagerDialogOpen ||
    isMcpDialogOpen ||
    isHooksDialogOpen ||
    isStatsDialogOpen ||
    isApprovalModeDialogOpen ||
    isEffortDialogOpen ||
    isOutputStyleDialogOpen ||
    isResumeDialogOpen ||
    isDeleteDialogOpen ||
    isHelpDialogOpen ||
    isExtensionsManagerDialogOpen ||
    isRewindSelectorOpen ||
    isDiffDialogOpen ||
    isSkillReviewDialogOpen ||
    bgTasksDialogOpen ||
    showWorktreeExitDialog ||
    !!(settings.corruptedPath && !settings.corruptionDialogDismissed);
  dialogsVisibleRef.current = dialogsVisible;

  // 【補足】応答中にだけ入力欄の上に固定表示する TODO リスト（sticky todos）の表示可否と、そのレイアウトキー（高さが変わり得るときに再計測を促す）。
  const shouldShowStickyTodos =
    stickyTodos !== null &&
    !dialogsVisible &&
    !isFeedbackDialogOpen &&
    streamingState === StreamingState.Responding;
  const stickyTodoWidth = Math.min(mainAreaWidth, 64);
  const stickyTodoMaxVisibleItems = getStickyTodoMaxVisibleItemsForMode(
    terminalHeight,
    useTerminalBuffer,
  );
  const stickyTodosLayoutKey = shouldShowStickyTodos
    ? getStickyTodosLayoutKey(
        stickyTodos,
        stickyTodoWidth,
        stickyTodoMaxVisibleItems,
      )
    : 'hidden';
  const [controlsHeight, setControlsHeight] = useState(0);

  // The Mods' band above the prompt: its input, and its tree, whose height
  // the controls measurement below takes in.
  //
  // 日本語
  // プロンプトの上に表示される Mod の帯（band）: その入力と、そのツリー。ツリーの高さは下のコントロール領域の計測に含まれる。
  const modBand = useModBand(config);
  const isModWorking = streamingState !== StreamingState.Idle;
  useEffect(() => {
    getInteractiveModSession(config)?.setRenderInput(
      modBandInput({
        columns: terminalWidth,
        rows: terminalHeight,
        isFullscreen: useTerminalBuffer,
        hasSurvey: isFeedbackDialogOpen,
        isWorking: isModWorking,
      }),
    );
  }, [
    config,
    terminalWidth,
    terminalHeight,
    useTerminalBuffer,
    isFeedbackDialogOpen,
    isModWorking,
  ]);

  // Re-measure the footer whenever the LiveAgentPanel's height can change
  // (agents launching / finishing / focus), so `controlsHeight` — and thus
  // `availableTerminalHeight` — never goes stale below the composer. See
  // getLiveAgentPanelLayoutKey for the full rationale (#5798).
  //
  // 日本語
  // LiveAgentPanel の高さが変わり得るとき（エージェントの起動/終了/フォーカス）は必ずフッターを再計測し、
  // `controlsHeight` — ひいては `availableTerminalHeight` — が入力欄の下で古い値のままにならないようにする。
  // 詳しい根拠は getLiveAgentPanelLayoutKey を参照（#5798）。
  const liveAgentPanelLayoutKey = getLiveAgentPanelLayoutKey(
    bgTaskEntries,
    bgLivePanelFocused,
  );

  // 【補足】フッター（入力欄・ステータス等を含む mainControlsRef の要素）の高さを Ink の measureElement で計測する。
  // 【補足】useLayoutEffect は描画直後・画面反映前に同期的に走るので、計測→高さ更新をちらつきなく行える。
  // 【補足】同じ高さなら前の値を返して state を変えず、不要な再描画を避ける。
  useLayoutEffect(() => {
    if (!mainControlsRef.current) {
      setControlsHeight((previousHeight) =>
        previousHeight === 0 ? previousHeight : 0,
      );
      return;
    }

    const fullFooterMeasurement = measureElement(mainControlsRef.current);
    setControlsHeight((previousHeight) =>
      previousHeight === fullFooterMeasurement.height
        ? previousHeight
        : fullFooterMeasurement.height,
    );
  }, [
    buffer,
    terminalWidth,
    terminalHeight,
    btwItem,
    dialogsVisible,
    stickyTodosLayoutKey,
    liveAgentPanelLayoutKey,
    // Composer and update notification height also shift with these; without
    // them the footer isn't re-measured during a streaming turn and the VP
    // viewport bottom clips.
    // (elapsedTime/currentLoadingPhrase excluded: they tick without changing rows.)
    //
    // 日本語
    // 入力欄と更新通知の高さもこれらに応じて変わる。これらが無いと、ストリーミング中のターンでフッターが再計測されず、
    // VP のビューポート下端が切れてしまう。
    // （elapsedTime/currentLoadingPhrase は除外: これらは行数を変えずに更新され続ける。）
    streamingState,
    updateInfo,
    agentViewState.activeView,
    // The agent tab footer grows with its own status row / queued messages /
    // input text, none of which the deps above track; AgentComposer syncs
    // this key to AgentViewContext whenever they change so the footer is
    // re-measured and the transcript viewport does not stay stale-high
    // (#9507). Mirrors the LiveAgentPanel layout key (#5798).
    //
    // 日本語
    // エージェントタブのフッターは、自身のステータス行 / キュー済みメッセージ / 入力テキストに応じて伸びるが、
    // 上の依存はいずれもそれを追跡していない。AgentComposer はそれらが変わるたびにこのキーを AgentViewContext に同期するので、
    // フッターが再計測され、トランスクリプトのビューポートが古い高さのままにならない（#9507）。LiveAgentPanel のレイアウトキー（#5798）と同じ方式。
    agentViewState.agentComposerLayoutKey,
    embeddedShellFocused,
    messageQueue.length,
    isInputActive,
    modBand,
  ]);

  // agentViewState is declared earlier (before handleFinalSubmit) so it
  // is available for input routing. Referenced here for layout computation.
  //
  // 日本語
  // agentViewState は入力の振り分けに使えるよう、もっと前（handleFinalSubmit より前）で宣言している。ここではレイアウト計算のために参照する。
  const tabBarHeight = agentViewState.agents.size > 0 ? 1 : 0;
  // `STATIC_EXTRA_HEIGHT` + `MAIN_CONTENT_HEIGHT_RESERVATION` only cap how tall an
  // *inline* streaming/pending message may grow before it commits to <Static>;
  // they do NOT reserve blank rows under the composer. In legacy mode completed
  // history lives in <Static> (terminal scrollback) and the composer flows to
  // the very bottom of the output. VP mode owns the whole viewport in the React
  // tree, so to match that bottom spacing the composer must reach the bottom
  // too — reserve nothing. (controlsHeight is measured one frame late, so a
  // composer that grows can briefly overshoot by a row before the re-measure
  // corrects, the same way legacy mode lets the terminal scroll on growth.)
  //
  // 日本語
  // `STATIC_EXTRA_HEIGHT` + `MAIN_CONTENT_HEIGHT_RESERVATION` は、インラインのストリーミング中/保留中メッセージが
  // <Static> に確定する前にどこまで高くなれるかの上限を決めるだけで、入力欄の下に空行を確保するものではない。
  // レガシーモードでは完了した履歴は <Static>（ターミナルのスクロールバック）にあり、入力欄は出力の最下部まで流れる。
  // VP モードではビューポート全体を React ツリーが所有するので、同じ下端の余白にするには入力欄も最下部まで届く必要がある —
  // つまり何も確保しない。（controlsHeight は 1 フレーム遅れて計測されるので、伸びた入力欄が再計測で補正されるまで
  // 一瞬 1 行はみ出すことがある。レガシーモードで伸びたときにターミナルがスクロールするのと同じ。）
  // 【補足】availableTerminalHeight = ターミナルの高さ − フッターの高さ − 予約分 − タブバー。会話表示領域に使える行数。
  const mainContentHeightReservation = useTerminalBuffer
    ? 0
    : STATIC_EXTRA_HEIGHT + MAIN_CONTENT_HEIGHT_RESERVATION;
  const availableTerminalHeight = Math.max(
    0,
    terminalHeight -
      controlsHeight -
      mainContentHeightReservation -
      tabBarHeight,
  );
  // Expose to useLlmStream (called earlier) for rendered-height-aware commit.
  // （先に呼ばれている）useLlmStream に公開し、描画高さを考慮した確定（commit）に使わせる。
  availableTerminalHeightRef.current = availableTerminalHeight;
  terminalWidthRef.current = terminalWidth;

  // 【補足】埋め込みシェル（PTY）の表示サイズを Config に設定する。シェルツールはこのサイズで疑似端末（PTY）を起動する。
  // 【補足】実行中の PTY があれば、ターミナルサイズの変化に合わせて resizePty でサイズを変更する。
  config.setShellExecutionConfig({
    terminalWidth: Math.floor(terminalWidth * SHELL_WIDTH_FRACTION),
    terminalHeight: Math.max(
      Math.floor(availableTerminalHeight - SHELL_HEIGHT_PADDING),
      1,
    ),
    pager: settings.merged.tools?.shell?.pager,
    showColor: settings.merged.tools?.shell?.showColor,
  });
  useEffect(() => {
    if (activePtyId) {
      ShellExecutionService.resizePty(
        activePtyId,
        Math.floor(terminalWidth * SHELL_WIDTH_FRACTION),
        Math.max(Math.floor(availableTerminalHeight - SHELL_HEIGHT_PADDING), 1),
      );
    }
  }, [terminalWidth, availableTerminalHeight, activePtyId]);

  // Resize no longer repaints static history (#8004). The old settle →
  // refreshStatic path wrote clearTerminal (destroying scrollback) and remounted
  // <Static>, re-emitting all history in 50-item chunks — a scroll storm when
  // the terminal's resize animation exceeded the debounce window (e.g. Ghostty
  // panel toggle). Ink's dynamic region already re-renders on width changes via
  // useTerminalSize; modern terminals reflow scrollback natively.
  //
  // 日本語
  // リサイズ時に static の履歴を描き直すことはもうしない（#8004）。以前の「落ち着いたら → refreshStatic」経路は
  // clearTerminal を書き込み（スクロールバックを破壊し）、<Static> を再マウントして全履歴を 50 項目ずつ再出力していた —
  // ターミナルのリサイズアニメーションがデバウンス時間を超えると（例: Ghostty のパネル切り替え）、スクロールの嵐になった。
  // Ink の動的領域は useTerminalSize を通じて幅の変化で既に再描画されるし、最近のターミナルはスクロールバックをネイティブに折り返し直す。

  // Repaint after the process resumes from OS sleep / suspend (lid close,
  // display sleep, Ctrl+Z → fg).  The terminal's screen buffer is stale but
  // Ink's frame-diff state still reflects the pre-sleep output, so the next
  // render strands border characters on screen.
  //
  // 日本語
  // プロセスが OS のスリープ / サスペンド（蓋を閉じる、ディスプレイのスリープ、Ctrl+Z → fg）から復帰した後に再描画する。
  // ターミナルの画面バッファは古くなっているのに、Ink のフレーム差分の状態はスリープ前の出力のままなので、
  // 次の描画で枠線の文字が画面上に取り残されてしまう。
  useWakeRepaint(wakeRepaint);

  useEffect(() => {
    if (ideNeedsRestart) {
      // IDE trust changed, force a restart.
      // IDE の信頼状態が変わったので、再起動を求める。
      setShowIdeRestartPrompt(true);
    }
  }, [ideNeedsRestart]);

  // 【補足】IDE から届くコンテキスト（開いているファイル・選択範囲など）のストアを購読し、UI 状態に反映する。
  useEffect(() => {
    const unsubscribe = ideContextStore.subscribe(setIdeContextState);
    setIdeContextState(ideContextStore.get());
    return unsubscribe;
  }, []);

  useEffect(() => {
    const listener = (status: StartupIdeConnectionStatus) => {
      setStartupIdeConnectionStatus(status);
    };
    appEvents.on(AppEvent.StartupIdeConnectionStatusChanged, listener);
    return () => {
      appEvents.off(AppEvent.StartupIdeConnectionStatusChanged, listener);
    };
  }, []);

  const handleEscapePromptChange = useCallback((showPrompt: boolean) => {
    setShowEscapePrompt(showPrompt);
  }, []);

  // --- Rewind selector callbacks ---
  // IDE guard here is NOT redundant with the keyboard handler guard (line ~2375):
  // /rewind calls openRewindSelector directly, bypassing the keyboard handler.
  //
  // 日本語
  // --- 巻き戻し（rewind）セレクターのコールバック ---
  // ここでの IDE ガードは、キーボードハンドラー側のガード（約 2375 行目）と重複しているわけではない:
  // /rewind は openRewindSelector を直接呼び、キーボードハンドラーを迂回するため。
  // 【補足】【注意: 実装との差異】「line ~2375」は古い行番号。対応するキーボード側の処理は現在、後方の handleGlobalKeypress 内（二度押し Esc で巻き戻しを開く分岐）にある。
  const openRewindSelector = useCallback(
    (origin?: 'slash-command') => {
      if (
        streamingState !== StreamingState.Idle &&
        !(
          origin === 'slash-command' &&
          streamingState === StreamingState.Responding
        )
      )
        return;
      if (dialogsVisibleRef.current) return;
      if (config.getIdeMode()) {
        historyManager.addItem(
          {
            type: 'info',
            text: 'Rewind is disabled in IDE mode.',
          },
          Date.now(),
        );
        return;
      }
      const hasRewindableTurns =
        historyManager.history.some(isRewindableUserTurn);
      if (!hasRewindableTurns) return;
      setIsRewindSelectorOpen(true);
    },
    [streamingState, config, historyManager],
  );
  openRewindSelectorRef.current = openRewindSelector;

  const closeRewindSelector = useCallback(() => {
    setIsRewindSelectorOpen(false);
  }, []);

  // 【補足】巻き戻しの確定: ../utils/session-rewind.js の rewindSession() で会話（UI 履歴とモデル側の履歴、必要ならファイル）を指定ターンまで戻す。
  // 【補足】isCurrent() は非同期処理の間にセッションや履歴が変わっていないか（結果がまだ有効か）を確認するためのガード。
  const handleRewindConfirm = useCallback(
    async (userItem: HistoryItem, option: RestoreOption) => {
      const snapshot = historyManager.history;
      const sessionId = config.getSessionId();
      let loaded: HistoryItem[] | undefined;
      let noticeId: number | undefined;
      const isCurrent = () => {
        const current = historyRef.current;
        return (
          config.getSessionId() === sessionId &&
          isIdleRef.current &&
          (current === snapshot ||
            (loaded !== undefined &&
              (current === loaded ||
                (current.length === loaded.length + 1 &&
                  current.at(-1)?.id === noticeId &&
                  loaded.every((item, index) => item === current[index])))))
        );
      };
      try {
        const outcome = await rewindSession(
          config,
          snapshot,
          userItem,
          option,
          (truncatedUi, draft) => {
            clearPendingStateRef.current();
            loaded = truncatedUi;
            loadHistoryWithLatchReconciliation(truncatedUi);
            refreshStatic();
            if (draft) {
              restoredSubmissionRef.current = null;
              submittedPromptProvenanceUnavailableRef.current = true;
              humanInputProvenanceUnavailableRef.current = true;
              buffer.setText(draft);
            }
            noticeId = historyManager.addItem(
              {
                type: 'info',
                text: t(
                  'Conversation rewound. Edit your prompt and press Enter to continue.',
                ),
              },
              Date.now(),
            );
          },
          isCurrent,
        );
        if (!outcome.stale && isCurrent())
          for (const message of outcome.messages)
            historyManager.addItem(message, Date.now());
      } catch (error) {
        if (!isCurrent()) return;
        historyManager.addItem(
          {
            type: 'error',
            text: t('Rewind failed: {{error}}', {
              error: error instanceof Error ? error.message : String(error),
            }),
          },
          Date.now(),
        );
      } finally {
        setIsRewindSelectorOpen(false);
      }
    },
    [
      config,
      historyManager,
      loadHistoryWithLatchReconciliation,
      refreshStatic,
      buffer,
    ],
  );

  // 【補足】useDoublePress: 短時間に 2 回押されたら openRewindSelector を呼ぶ。1 回目の押下状態は rewindEscPending として UI に表示される。
  const handleDoubleEscRewind = useDoublePress(openRewindSelector, (pending) =>
    setRewindEscPending(pending),
  );

  // 【補足】IDE 連携の案内（nudge）への回答を処理する。「はい」なら /ide enable（拡張機能がインストール済み）または /ide install を実行する。
  const handleIdePromptComplete = useCallback(
    (result: IdeIntegrationNudgeResult) => {
      if (result.userSelection === 'yes') {
        // Check whether the extension has been pre-installed
        // 拡張機能が事前にインストール済みかどうかを確認する
        if (result.isExtensionPreInstalled) {
          handleSlashCommand('/ide enable');
        } else {
          handleSlashCommand('/ide install');
        }
        settings.setValue(SettingScope.User, 'ide.hasSeenNudge', true);
      } else if (result.userSelection === 'dismiss') {
        settings.setValue(SettingScope.User, 'ide.hasSeenNudge', true);
      }
      setIdePromptAnswered(true);
    },
    [handleSlashCommand, settings],
  );

  // 【補足】旧 TOML 形式のカスタムコマンドを Markdown 形式に移行する（ワークスペースとユーザーの両レベル）。元ファイルは .toml.backup としてバックアップされる。
  const handleCommandMigrationComplete = useCallback(
    async (result: CommandMigrationNudgeResult) => {
      setShowCommandMigrationNudge(false);

      if (result.userSelection === 'yes') {
        // Perform migration for both workspace and user levels
        // ワークスペースとユーザーの両レベルで移行を実行する
        try {
          const results = [];

          // Migrate workspace commands
          // ワークスペースのコマンドを移行する
          const workspaceCommandsDir = config.storage.getProjectCommandsDir();
          const workspaceResult = await migrateTomlCommands({
            commandDir: workspaceCommandsDir,
            createBackup: true,
            deleteOriginal: false,
          });
          if (
            workspaceResult.convertedFiles.length > 0 ||
            workspaceResult.failedFiles.length > 0
          ) {
            results.push({ level: 'workspace', result: workspaceResult });
          }

          // Migrate user commands
          // ユーザーのコマンドを移行する
          const userCommandsDir = Storage.getUserCommandsDir();
          const userResult = await migrateTomlCommands({
            commandDir: userCommandsDir,
            createBackup: true,
            deleteOriginal: false,
          });
          if (
            userResult.convertedFiles.length > 0 ||
            userResult.failedFiles.length > 0
          ) {
            results.push({ level: 'user', result: userResult });
          }

          // Report results
          // 結果を報告する
          for (const { level, result: migrationResult } of results) {
            if (
              migrationResult.success &&
              migrationResult.convertedFiles.length > 0
            ) {
              historyManager.addItem(
                {
                  type: MessageType.INFO,
                  text: `[${level}] Successfully migrated ${migrationResult.convertedFiles.length} command file${migrationResult.convertedFiles.length > 1 ? 's' : ''} to Markdown format. Original files backed up as .toml.backup`,
                },
                Date.now(),
              );
            }

            if (migrationResult.failedFiles.length > 0) {
              historyManager.addItem(
                {
                  type: MessageType.ERROR,
                  text: `[${level}] Failed to migrate ${migrationResult.failedFiles.length} file${migrationResult.failedFiles.length > 1 ? 's' : ''}:\n${migrationResult.failedFiles.map((f) => `  • ${f.file}: ${f.error}`).join('\n')}`,
                },
                Date.now(),
              );
            }
          }

          if (results.length === 0) {
            historyManager.addItem(
              {
                type: MessageType.INFO,
                text: 'No TOML files found to migrate.',
              },
              Date.now(),
            );
          }
        } catch (error) {
          historyManager.addItem(
            {
              type: MessageType.ERROR,
              text: `✗ Migration failed: ${getErrorMessage(error)}`,
            },
            Date.now(),
          );
        }
      }
    },
    [historyManager, setShowCommandMigrationNudge, config.storage],
  );

  // 【補足】ローディング表示（経過時間・待機中のフレーズ・トークン数）の状態。応答が長引いたときは /btw の使い方ヒントに差し替える。
  const responseCandidateTokens = getResponseCandidateTokens(
    pendingLlmHistoryItems,
  );

  const {
    elapsedTime,
    currentLoadingPhrase,
    taskStartTokens,
    taskStartStreamingChars,
  } = useLoadingIndicator(
    streamingState,
    responseCandidateTokens,
    streamingResponseLengthRef.current,
    hasExecutingTool,
  );

  const loadingPhrase = shouldShowBtwTip({
    tipHistory,
    elapsedTime,
    streamingState,
  })
    ? t(
        'Tip: Use /btw to ask a quick side question without interrupting the current work',
      )
    : currentLoadingPhrase;

  const backgroundApprovals = useMemo(
    () => getPendingBackgroundApprovals(bgTaskEntries),
    [bgTaskEntries],
  );
  // 【補足】useAttentionNotifications: ウィンドウが非フォーカスのときに承認待ちや長い処理の完了を通知（ベル・OS 通知）する。
  useAttentionNotifications({
    isFocused,
    streamingState,
    elapsedTime,
    settings,
    config,
    terminal,
    pendingToolCalls,
    backgroundApprovals,
  });

  // Program status (OSC 7501) for terminal tabs and agent inboxes
  // ターミナルのタブやエージェントの受信箱向けのプログラム状態（OSC 7501）
  useProgramStatus({
    streamingState,
    pendingToolCalls,
    history: historyManager.history,
    pendingHistoryItems,
    turnCancelledRef,
    authPending: isAuthDialogOpen || isAuthenticating,
    shellConfirmationPending: !!shellConfirmationRequest,
    startupApprovalPending:
      isFolderTrustDialogOpen ||
      isMcpApprovalDialogOpen ||
      isProjectHooksApprovalDialogOpen,
  });

  // P-notif: terminal-bell when a workflow run finishes (completed / failed),
  // so a long run ending is noticed without watching the /workflows dialog.
  // User-initiated cancels are intentionally not notified (the registry omits
  // them). Separate from the dialog's status-change subscription.
  //
  // 日本語
  // P-notif: ワークフローの実行が終わったら（完了 / 失敗）ターミナルベルを鳴らし、/workflows ダイアログを見ていなくても
  // 長い実行の終了に気づけるようにする。ユーザーが自分で行ったキャンセルは意図的に通知しない（レジストリがそれを省く）。
  // ダイアログの状態変化の購読とは別物。
  const workflowBellEnabled =
    (settings.merged.general?.terminalBell as boolean) ?? true;
  useEffect(() => {
    const registry = config.getWorkflowRunRegistry?.();
    // Optional call: production always has `setNotificationCallback`, but
    // partial registry mocks in CLI tests may omit it — no-op rather than throw.
    //
    // 日本語
    // 省略可能な呼び出し: 本番では常に `setNotificationCallback` があるが、CLI テストの部分的なレジストリのモックでは
    // 省かれていることがある — 例外を投げずに何もしない。
    if (!registry?.setNotificationCallback) return;
    registry.setNotificationCallback((entry) => {
      const name = entry.meta?.name ?? entry.runId;
      const verb = entry.status === 'failed' ? 'failed' : 'completed';
      sendNotification(
        { message: `Workflow '${name}' ${verb}`, title: 'Qwen Code' },
        terminal,
        workflowBellEnabled,
      );
    });
    return () => registry.setNotificationCallback(undefined);
  }, [config, terminal, workflowBellEnabled]);

  // Dialog close functionality
  // ダイアログを閉じる機能
  // 【補足】useDialogClose の closeAnyOpenDialog は、開いているダイアログを 1 つ閉じられたら true を返す（Ctrl+C 時の処理で使われる）。
  const { closeAnyOpenDialog } = useDialogClose({
    isThemeDialogOpen,
    handleThemeSelect,
    isApprovalModeDialogOpen,
    handleApprovalModeSelect,
    isEffortDialogOpen,
    handleEffortSelect,
    isOutputStyleDialogOpen,
    handleOutputStyleSelect,
    isAuthDialogOpen,
    closeAuthDialog,
    pendingAuthType,
    isEditorDialogOpen,
    exitEditorDialog,
    isSettingsDialogOpen,
    closeSettingsDialog,
    isStatusLineDialogOpen,
    closeStatusLineDialog,
    isMemoryDialogOpen,
    closeMemoryDialog,
    activeArenaDialog,
    closeArenaDialog,
    isFolderTrustDialogOpen,
    showWelcomeBackDialog,
    handleWelcomeBackClose,
    isHelpDialogOpen,
    closeHelpDialog,
    isSkillReviewDialogOpen,
    dismissSkillReviewDialog,
    isBackgroundTasksDialogOpen: bgTasksDialogOpen,
    closeBackgroundTasksDialog: closeBgTasksDialog,
    isDiffDialogOpen,
    closeDiffDialog,
    isStatsDialogOpen,
    closeStatsDialog,
    showWorktreeExitDialog,
    closeWorktreeExitDialog: () => setShowWorktreeExitDialog(false),
  });

  // 【補足】handleExit: Ctrl+C / Ctrl+D 押下時の共通処理。1 回目は「後始末」を優先順に 1 つだけ行い（ダイアログを閉じる →
  // 【補足】/btw をキャンセル → 実行中のリクエストをキャンセル → 入力をクリア）、何もすることが無ければ「もう一度押すと終了」状態にする。
  // 【補足】2 回目（一定時間内）は終了する。ただしワークツリー内ならワークツリー終了ダイアログを出して保持/削除を選ばせる。
  const handleExit = useCallback(
    (
      pressedOnce: boolean,
      setPressedOnce: (value: boolean) => void,
      timerRef: React.MutableRefObject<NodeJS.Timeout | null>,
    ) => {
      // Fast double-press: Direct quit (preserve user habit) — unless the
      // session is inside an active worktree, in which case intercept and
      // show WorktreeExitDialog so the user explicitly decides keep vs
      // remove before the process exits.
      //
      // 日本語
      // 素早い二度押し: そのまま終了する（ユーザーの習慣を尊重）— ただしセッションがアクティブなワークツリー内にある場合は
      // 割り込んで WorktreeExitDialog を表示し、プロセス終了前に保持か削除かをユーザーに明示的に決めさせる。
      if (pressedOnce) {
        if (timerRef.current) {
          clearTimeout(timerRef.current);
        }
        if (activeWorktree) {
          setShowWorktreeExitDialog(true);
          setPressedOnce(false);
          return;
        }
        // Exit directly
        // そのまま終了する
        handleSlashCommand('/quit');
        return;
      }

      // First press: Prioritize cleanup tasks
      // 1 回目の押下: 後始末を優先する

      // 1. Close other dialogs (highest priority)
      /**
       * For AuthDialog it is required to complete the authentication process,
       * otherwise user cannot proceed to the next step.
       * So a quit on AuthDialog should go with normal two press quit.
       */
      //
      // 日本語
      // 1. 他のダイアログを閉じる（最優先）
      // AuthDialog（認証ダイアログ）では認証手続きを完了する必要があり、そうしないとユーザーは次の段階に進めない。
      // そのため AuthDialog での終了は、通常の二度押しによる終了にする。
      if (isAuthDialogOpen) {
        setPressedOnce(true);
        timerRef.current = setTimeout(() => {
          setPressedOnce(false);
        }, CTRL_EXIT_PROMPT_DURATION_MS);
        return;
      }

      // 2. Close other dialogs (highest priority)
      // 2. 他のダイアログを閉じる（最優先）
      if (closeAnyOpenDialog()) {
        return; // Dialog closed, end processing （ダイアログを閉じたので処理を終える）
      }

      // 3. Cancel in-flight btw side-question
      // 3. 実行中の btw 副問い合わせをキャンセルする
      if (
        btwItem &&
        (btwItem.btw.isPending || btwItem.btw.ownRequestPending) &&
        !dialogsVisibleRef.current
      ) {
        cancelBtw();
        return; // Btw cancelled, end processing （btw をキャンセルしたので処理を終える）
      }

      // 4. Cancel ongoing requests
      // 4. 実行中のリクエストをキャンセルする
      if (
        streamingState === StreamingState.Responding &&
        !isCommandCancellationBlocked()
      ) {
        cancelOngoingRequest?.();
        return; // Request cancelled, end processing （リクエストをキャンセルしたので処理を終える）
      }
      if (
        streamingState === StreamingState.Idle &&
        submissionInFlightRef.current &&
        cancelOngoingRequest?.()
      ) {
        return;
      }

      // 5. Clear input buffer (if has content)
      // 5. 入力バッファをクリアする（内容がある場合）
      if (buffer.text.length > 0) {
        buffer.setText('');
        return; // Input cleared, end processing （入力をクリアしたので処理を終える）
      }

      // All cleanup tasks completed, set flag for double-press to quit
      // すべての後始末が済んだので、二度押しで終了できるようフラグを立てる
      setPressedOnce(true);
      timerRef.current = setTimeout(() => {
        setPressedOnce(false);
      }, CTRL_EXIT_PROMPT_DURATION_MS);
    },
    [
      isAuthDialogOpen,
      handleSlashCommand,
      closeAnyOpenDialog,
      btwItem,
      cancelBtw,
      streamingState,
      cancelOngoingRequest,
      isCommandCancellationBlocked,
      buffer,
      activeWorktree,
    ],
  );

  // 【補足】handleGlobalKeypress: 画面全体で常に有効なキー入力ハンドラー（下の useKeypress で isActive: true として登録）。
  // 【補足】Ctrl+C（QUIT）/ Ctrl+D（EXIT）/ Esc と、表示切り替え系のショートカット（ツール説明の表示、IDE コンテキスト、
  // 【補足】行の展開、シェルへのフォーカス移動、Ctrl+B によるシェルのバックグラウンド化など）を処理する。
  // 【補足】入力欄（InputPrompt）も別途 useKeypress でキーを受け取るので、同じキーが複数のハンドラーに届く点に注意（下の Ctrl+B の説明参照）。
  const handleGlobalKeypress = useCallback(
    (key: Key) => {
      // Debug log keystrokes if enabled
      // 有効ならキー入力をデバッグログに出す
      if (settings.merged.general?.debugKeystrokeLogging) {
        debugLogger.debug('[DEBUG] Keystroke:', JSON.stringify(key));
      }

      // Ctrl+O / Alt+T: toggle inline expansion of thinking blocks.
      // Ctrl+O / Alt+T: 思考ブロックのインライン展開を切り替える。
      if (keyMatchers[Command.TOGGLE_THINKING_EXPANDED](key)) {
        setThoughtExpanded((prev) => !prev);
        refreshStatic();
        return;
      }

      if (
        isCommandCommitting() &&
        (keyMatchers[Command.QUIT](key) ||
          keyMatchers[Command.EXIT](key) ||
          keyMatchers[Command.ESCAPE](key))
      ) {
        return;
      }

      if (
        (shellConfirmationRequest || confirmationRequest) &&
        (keyMatchers[Command.TOGGLE_TOOL_DESCRIPTIONS](key) ||
          keyMatchers[Command.TOGGLE_IDE_CONTEXT_DETAIL](key))
      ) {
        return;
      }

      if (keyMatchers[Command.QUIT](key)) {
        if (isAuthenticating) {
          return;
        }

        // On first press: set flag, start timer, and call handleExit for cleanup
        // On second press (within timeout): handleExit sees flag and does fast quit
        //
        // 日本語
        // 1 回目の押下: フラグを立ててタイマーを開始し、後始末のため handleExit を呼ぶ
        // 2 回目の押下（タイムアウト内）: handleExit がフラグを見て即座に終了する
        if (!ctrlCPressedOnce) {
          setCtrlCPressedOnce(true);
          ctrlCTimerRef.current = setTimeout(() => {
            setCtrlCPressedOnce(false);
            ctrlCTimerRef.current = null;
          }, CTRL_EXIT_PROMPT_DURATION_MS);
        }

        handleExit(ctrlCPressedOnce, setCtrlCPressedOnce, ctrlCTimerRef);
        return;
      } else if (keyMatchers[Command.EXIT](key)) {
        // Cancel in-flight btw even when buffer has text (Ctrl+D)
        // バッファにテキストがあっても実行中の btw はキャンセルする（Ctrl+D）
        if (
          btwItem &&
          (btwItem.btw.isPending || btwItem.btw.ownRequestPending) &&
          !dialogsVisibleRef.current
        ) {
          cancelBtw();
          return;
        }
        if (buffer.text.length > 0) {
          return;
        }
        handleExit(ctrlDPressedOnce, setCtrlDPressedOnce, ctrlDTimerRef);
        return;
      } else if (keyMatchers[Command.ESCAPE](key)) {
        // While the context menu is open its overlay owns Esc (closing the
        // menu); the global branches below must not also fire on the same
        // key — cancelling the stream, arming double-Esc, or cancelling btw.
        //
        // 日本語
        // コンテキストメニューが開いている間は、そのオーバーレイが Esc を所有する（メニューを閉じる）。
        // 下のグローバルな分岐（ストリームのキャンセル、二度押し Esc の準備、btw のキャンセル）が同じキーで発火してはならない。
        if (contextMenuOpenRef.current) {
          return;
        }
        // Vim may have consumed this same broadcast before this subscriber.
        // Pending-state cancellation must not also arm or clear the draft.
        //
        // 日本語
        // Vim がこの同じブロードキャストを、この購読者より先に消費している可能性がある。
        // 保留状態のキャンセルが、下書きの準備やクリアまで同時に行ってはならない。
        if (vimOwnsEscape(key)) {
          return;
        }

        // Dismiss or cancel btw side-question on Escape,
        // but only when btw is actually visible (not hidden behind a dialog).
        //
        // 日本語
        // Esc で btw 副問い合わせを閉じる、またはキャンセルする。
        // ただし btw が実際に見えている（ダイアログの裏に隠れていない）場合に限る。
        if (btwItem && !dialogsVisibleRef.current) {
          cancelBtw();
          return;
        }

        if (embeddedShellFocused || dialogsVisibleRef.current) {
          return;
        }

        // If input has content, use double-press to clear
        // 入力に内容があれば、二度押しでクリアする
        if (buffer.text.length > 0) {
          if (escapePressedOnce) {
            // Second press: clear input, keep the flag to allow immediate cancel
            // 2 回目の押下: 入力をクリアする。直後のキャンセルを可能にするためフラグは残す
            buffer.setText('');
            return;
          }
          // First press: set flag and show prompt
          // 1 回目の押下: フラグを立ててプロンプトを表示する
          setEscapePressedOnce(true);
          escapeTimerRef.current = setTimeout(() => {
            setEscapePressedOnce(false);
            escapeTimerRef.current = null;
          }, CTRL_EXIT_PROMPT_DURATION_MS);
          return;
        }

        const isResponding = streamingState === StreamingState.Responding;
        const requestCancelled =
          (isResponding ||
            (streamingState === StreamingState.Idle &&
              submissionInFlightRef.current)) &&
          cancelOngoingRequest?.();
        const commandCancelled = cancelSlashCommand();
        if (isResponding || requestCancelled || commandCancelled) {
          if (escapeTimerRef.current) {
            clearTimeout(escapeTimerRef.current);
            escapeTimerRef.current = null;
          }
          setEscapePressedOnce(false);
          return;
        }

        // Input is empty and idle — double-ESC opens rewind selector
        // 入力が空でアイドル — Esc の二度押しで巻き戻しセレクターを開く
        if (streamingState === StreamingState.Idle && !config.getIdeMode()) {
          if (escapeTimerRef.current) {
            clearTimeout(escapeTimerRef.current);
            escapeTimerRef.current = null;
          }
          setEscapePressedOnce(false);
          handleDoubleEscRewind();
          return;
        }

        // No action available, reset the flag
        // 可能な操作が無いので、フラグをリセットする
        if (escapeTimerRef.current) {
          clearTimeout(escapeTimerRef.current);
          escapeTimerRef.current = null;
        }
        setEscapePressedOnce(false);
        return;
      }

      // Note: Ctrl+C/D btw cancellation is handled inside handleExit
      // (step 3), not here, because Command.QUIT/EXIT match first.
      //
      // 日本語
      // 注: Ctrl+C/D での btw のキャンセルはここではなく handleExit の中（手順 3）で処理される。Command.QUIT/EXIT が先に一致するため。

      let enteringConstrainHeightMode = false;
      if (!constrainHeight) {
        enteringConstrainHeightMode = true;
        setConstrainHeight(true);
      }

      if (handleRenderModeToggleKey(key, setRenderMode)) {
        return;
      } else if (keyMatchers[Command.TOGGLE_TOOL_DESCRIPTIONS](key)) {
        const newValue = !showToolDescriptions;
        setShowToolDescriptions(newValue);

        const mcpServers = config.getMcpServers();
        if (Object.keys(mcpServers || {}).length > 0) {
          handleSlashCommand(newValue ? '/mcp desc' : '/mcp nodesc');
        }
      } else if (
        keyMatchers[Command.TOGGLE_IDE_CONTEXT_DETAIL](key) &&
        config.getIdeMode() &&
        ideContextState
      ) {
        handleSlashCommand('/ide status');
      } else if (
        keyMatchers[Command.SHOW_MORE_LINES](key) &&
        buffer.text.length === 0 &&
        !enteringConstrainHeightMode
      ) {
        setConstrainHeight(false);
      } else if (keyMatchers[Command.TOGGLE_SHELL_INPUT_FOCUS](key)) {
        if (activePtyId || embeddedShellFocused) {
          setEmbeddedShellFocused((prev) => !prev);
        }
      } else if (keyMatchers[Command.PROMOTE_SHELL_TO_BACKGROUND](key)) {
        // Ctrl+B: promote a running foreground shell command to a
        // background task (#3831). The child keeps running, the
        // agent's turn unblocks, and the shell becomes a regular
        // BackgroundShellEntry visible in `/tasks` + the dialog and
        // stoppable via `task_stop`.
        //
        // Read from the ref (NOT the destructured `pendingToolCalls`)
        // so we don't have to put `pendingToolCalls` in the deps
        // array — that would re-bind the keypress handler on every
        // tool-call status update, which is noisy.
        //
        // No-op when no foreground shell is currently executing OR
        // the executing tool call is non-shell (no
        // `promoteAbortController` projected). Falling through in
        // the no-op case is intentional: while the agent is idle the
        // input layer's own Ctrl+B handler (cursor-left in the
        // prompt) should still fire as before.
        //
        // Broadcast caveat: `KeypressContext.broadcast()` has no
        // consumed-flag mechanism today, so even after we `return`
        // here the same Ctrl+B keypress is also dispatched to other
        // useKeypress consumers (text buffer cursor-left,
        // DebugProfiler, etc.). Visible side effect during a
        // successful promote: the input cursor will move one
        // character left if the prompt has focus. Cosmetic; tracked
        // for a follow-up that introduces a `consumed` return value
        // on KeypressHandler so global handlers can swallow keys.
        //
        // 日本語
        // Ctrl+B: 実行中のフォアグラウンドのシェルコマンドをバックグラウンドタスクに昇格させる（#3831）。
        // 子プロセスは動き続け、エージェントのターンはブロックが解け、シェルは通常の BackgroundShellEntry になって
        // `/tasks` とダイアログに表示され、`task_stop` で停止できるようになる。
        //
        // 分割代入した `pendingToolCalls` ではなく ref から読む。そうすれば `pendingToolCalls` を依存配列に入れずに済む —
        // 入れるとツール呼び出しの状態が更新されるたびにキー入力ハンドラーが再登録され、煩雑になる。
        //
        // フォアグラウンドのシェルが実行中でない、または実行中のツール呼び出しがシェルでない（`promoteAbortController` が
        // 付いていない）場合は何もしない。何もしない場合に処理を素通りさせるのは意図的: エージェントがアイドルの間は、
        // 入力層自身の Ctrl+B ハンドラー（プロンプト内でカーソルを左へ）がこれまでどおり動くべきだから。
        //
        // ブロードキャストの注意点: `KeypressContext.broadcast()` には現在「消費済み」フラグの仕組みが無いので、
        // ここで `return` しても同じ Ctrl+B のキー入力は他の useKeypress 利用者（テキストバッファのカーソル左移動、
        // DebugProfiler など）にも配信される。昇格が成功したときに目に見える副作用: プロンプトにフォーカスがあると
        // 入力カーソルが 1 文字左に動く。見た目だけの問題で、グローバルハンドラーがキーを飲み込めるよう KeypressHandler に
        // `consumed` の戻り値を導入するフォローアップで追跡している。
        // 【補足】下の filter のコールバックは「型ガード（tc is ...）」を返す関数で、filter 後の配列要素の型を
        // 【補足】promoteAbortController を必ず持つ型に絞り込む（Java には無い、戻り値で型を狭める TypeScript の仕組み）。
        const promotableShells = pendingToolCallsRef.current.filter(
          (
            tc,
          ): tc is TrackedExecutingToolCall & {
            promoteAbortController: AbortController;
          } =>
            tc.status === 'executing' &&
            // Defense-in-depth: also gate on the tool name. Today only
            // the shell tool's invocation wires `promoteAbortController`,
            // but a future copy-paste / type-confusion that adds the
            // property to a non-shell tool would otherwise let Ctrl+B
            // mistakenly fire `abort({kind:'background'})` on a tool
            // whose service has no promote-handoff handler.
            //
            // 日本語
            // 多層防御: ツール名でも絞り込む。現在 `promoteAbortController` を配線しているのはシェルツールの呼び出しだけだが、
            // 将来コピペや型の取り違えでシェル以外のツールにこのプロパティが付くと、昇格の引き継ぎハンドラーを持たないサービスの
            // ツールに対して Ctrl+B が誤って `abort({kind:'background'})` を発火させてしまう。
            tc.request.name === ToolNames.SHELL &&
            tc.promoteAbortController !== undefined,
        );
        if (promotableShells.length === 1) {
          const executingShell = promotableShells[0];
          debugLogger.debug(
            `Ctrl+B promote: matched executing shell tool call ${executingShell.request.callId}`,
          );
          executingShell.promoteAbortController.abort({
            kind: 'background',
          });
          return;
        }
        debugLogger.debug(
          `Ctrl+B promote: expected exactly one executing shell tool call; falling through ` +
            `(streamingState=${streamingState}, ` +
            `pendingToolCalls=${pendingToolCallsRef.current.length}, ` +
            `promotableShells=${promotableShells.length})`,
        );
      }
    },
    [
      constrainHeight,
      setConstrainHeight,
      showToolDescriptions,
      setShowToolDescriptions,
      config,
      ideContextState,
      handleExit,
      isCommandCommitting,
      shellConfirmationRequest,
      confirmationRequest,
      ctrlCPressedOnce,
      setCtrlCPressedOnce,
      ctrlCTimerRef,
      ctrlDPressedOnce,
      setCtrlDPressedOnce,
      ctrlDTimerRef,
      escapePressedOnce,
      setEscapePressedOnce,
      escapeTimerRef,
      streamingState,
      cancelOngoingRequest,
      cancelSlashCommand,
      buffer,
      handleSlashCommand,
      activePtyId,
      embeddedShellFocused,
      btwItem,
      cancelBtw,
      // `settings` is a stable LoadedSettings instance (not recreated on render).
      // ESLint requires it here because the callback calls settings.setValue().
      // debugKeystrokeLogging is read at call time, so no stale closure risk.
      //
      // 日本語
      // `settings` は安定した LoadedSettings のインスタンス（描画ごとに作り直されない）。
      // コールバックが settings.setValue() を呼ぶので ESLint はここに入れることを要求する。
      // debugKeystrokeLogging は呼び出し時に読まれるので、古いクロージャーを掴む危険は無い。
      // 【補足】【注意: 実装との差異】現在の handleGlobalKeypress は settings.setValue() を呼んでおらず、settings.merged を読むだけである。
      settings,
      isAuthenticating,
      setRenderMode,
      refreshStatic,
      handleDoubleEscRewind,
      vimOwnsEscape,
      setThoughtExpanded,
    ],
  );

  useKeypress(handleGlobalKeypress, { isActive: true });

  // Update terminal title with the session name, or a fallback derived
  // from CLI_TITLE, the project folder, or the app default.
  // showStatusInTitle gates whether dynamic title updates happen at all;
  // it is kept for backward compatibility and future status-flag support.
  //
  // 日本語
  // ターミナルのタイトルを、セッション名、または CLI_TITLE・プロジェクトのフォルダー・アプリの既定値から導いた代替値で更新する。
  // showStatusInTitle は動的なタイトル更新を行うかどうか自体を制御する。
  // 後方互換性と将来のステータスフラグ対応のために残している。
  useEffect(() => {
    if (settings.merged.ui?.hideWindowTitle) {
      return;
    }

    if (settings.merged.ui?.showStatusInTitle === false) {
      if (lastTitleRef.current !== null) {
        lastTitleRef.current = null;
        const folderName = basename(config.getTargetDir());
        writeTerminalTitle(
          (value) => process.stdout.write(value),
          formatSessionWindowTitle(null, folderName),
        );
      }
      return;
    }

    const folderName = basename(config.getTargetDir());
    const title = formatSessionWindowTitle(
      sessionName,
      folderName,
      titleStatusPrefix(streamingState),
    );

    // Only update the title if it's different from the last value we set
    // 前回設定した値と異なる場合だけタイトルを更新する
    if (lastTitleRef.current !== title) {
      lastTitleRef.current = title;
      // Use process.stdout.write directly rather than Ink's proxied stdout
      // to avoid corruption of OSC escape sequences (see writeRaw comment at
      // line ~448 — Ink v6.2.3 proxies can mangle binary escape sequences).
      //
      // 日本語
      // OSC エスケープシーケンスの破損を避けるため、Ink のプロキシされた stdout ではなく process.stdout.write を直接使う
      // （約 448 行目の writeRaw のコメントを参照 — Ink v6.2.3 のプロキシはバイナリのエスケープシーケンスを壊すことがある）。
      // 【補足】【注意: 実装との差異】「line ~448」は古い行番号で、writeRaw の定義は現在このファイルの前半（「Terminal and layout hooks」の直後）にある。
      writeTerminalTitle((value) => process.stdout.write(value), title);
    }
    // Exit cleanup is handled by setWindowTitle() in llm.tsx → process.on('exit')
    // 終了時の後始末は llm.tsx の setWindowTitle() → process.on('exit') で行われる
    // 【補足】【注意: 実装との差異】setWindowTitle() は現在 llm.tsx ではなく ./startInteractiveUI.tsx に定義されており、そこで exit 時にタイトルを空に戻している。
  }, [
    sessionName,
    streamingState,
    settings.merged.ui?.hideWindowTitle,
    settings.merged.ui?.showStatusInTitle,
    config,
  ]);

  // 【補足】このファイル上部で定義した useQueuedSubmissionDrain を呼び、アイドル時にキュー済みの送信を順次流す。
  useQueuedSubmissionDrain({
    config,
    isConfigInitialized,
    streamingState,
    isProcessing,
    dialogsVisible,
    pendingSubmissionCount,
    getPendingSubmissionCount,
    popNextSubmission,
    enqueueGoalTurn,
    restoreMessages,
    restorePeerMessage,
    addHistoryItem: historyManager.addItem,
    submitQuery,
    submissionInFlightRef,
    submissionSettledRevision,
    peerMessaging,
  });

  const nightly = props.version.includes('nightly');

  // 【補足】uiState: 子コンポーネントへ配る読み取り専用の UI 状態をまとめたオブジェクト（型は ./contexts/UIStateContext.js の UIState）。
  // 【補足】useMemo の依存配列に全項目を列挙し、どれかが変わったときだけ新しいオブジェクトを作る（Context の利用側の再描画を抑えるため）。
  const uiState: UIState = useMemo(
    () => ({
      history: historyManager.history,
      historyManager,
      isThemeDialogOpen,
      themeError,
      auth: authState,
      isConfigInitialized,
      editorError,
      isEditorDialogOpen,
      debugMessage,
      quittingMessages,
      isSettingsDialogOpen,
      isStatusLineDialogOpen,
      statusLineSettingsVersion,
      statusLineConfigOverride,
      isMemoryDialogOpen,
      isSkillReviewDialogOpen,
      skillReviewPending,
      isModelDialogOpen,
      isFastModelMode,
      isAdvisorModelMode,
      isVoiceModelMode,
      isVisionModelMode,
      isCompactionModelMode,
      isImageModelMode,
      modelDialogPersistScope,
      isTrustDialogOpen,
      activeArenaDialog,
      isPermissionsDialogOpen,
      isApprovalModeDialogOpen,
      isEffortDialogOpen,
      isOutputStyleDialogOpen,
      outputStyleChoices,
      isResumeDialogOpen,
      resumeMatchedSessions,
      isDeleteDialogOpen,
      isHelpDialogOpen,
      activeHelpTab,
      slashCommands,
      recentSlashCommands,
      pendingSlashCommandHistoryItems,
      commandContext,
      shellConfirmationRequest,
      confirmationRequest,
      confirmUpdateExtensionRequests,
      providerUpdateRequest,
      settingInputRequests,
      pluginChoiceRequests,
      memoryFileCount,
      streamingState,
      commandCancellationBlocked,
      initError,
      pendingLlmHistoryItems,
      thought,
      shellModeActive,
      userMessages,
      buffer,
      pendingPastes,
      inputWidth,
      suggestionsWidth,
      isInputActive,
      shouldShowIdePrompt,
      shouldShowCommandMigrationNudge,
      commandMigrationTomlFiles,
      isFolderTrustDialogOpen: isFolderTrustDialogOpen ?? false,
      isMcpApprovalDialogOpen,
      currentMcpApproval,
      pendingMcpApprovals,
      mcpApprovalRemaining,
      isProjectHooksApprovalDialogOpen,
      pendingProjectHooks,
      isTrustedFolder,
      constrainHeight,
      ideContextState,
      showToolDescriptions,
      ctrlCPressedOnce,
      ctrlDPressedOnce,
      showEscapePrompt,
      isFocused,
      elapsedTime,
      currentLoadingPhrase: loadingPhrase,
      historyRemountKey,
      messageQueue,
      showAutoAcceptIndicator,
      currentModel,
      contextFileNames,
      availableTerminalHeight,
      useTerminalBuffer,
      showScrollbar,
      mainAreaWidth,
      staticAreaMaxItemHeight,
      staticExtraHeight: STATIC_EXTRA_HEIGHT,
      dialogsVisible,
      pendingHistoryItems,
      stickyTodos,
      btwItem,
      setBtwItem,
      cancelBtw,
      nightly,
      branchName,
      activeWorktree,
      showWorktreeExitDialog,
      workflowKeywordActive,
      sessionStats,
      terminalWidth,
      terminalHeight,
      mainControlsRef,
      voiceMicWarnedStatusRef,
      currentIDE,
      startupIdeConnectionStatus,
      updateInfo,
      showIdeRestartPrompt,
      ideTrustRestartReason,
      isRestarting,
      extensionsUpdateState,
      activePtyId,
      embeddedShellFocused,
      // Welcome back dialog
      // 「おかえりなさい」ダイアログ
      showWelcomeBackDialog,
      welcomeBackInfo,
      welcomeBackChoice,
      // Subagent dialogs
      // サブエージェント関連のダイアログ
      isSubagentCreateDialogOpen,
      isAgentsManagerDialogOpen,
      // Skills manager dialog (`/skills`)
      // スキル管理ダイアログ（`/skills`）
      isSkillsManagerDialogOpen,
      // Extensions manager dialog
      // 拡張機能管理ダイアログ
      isExtensionsManagerDialogOpen,
      // MCP dialog
      // MCP ダイアログ
      isMcpDialogOpen,
      // Hooks dialog
      // フックのダイアログ
      isHooksDialogOpen,
      isStatsDialogOpen,
      // Feedback dialog
      // フィードバックダイアログ
      isFeedbackDialogOpen,
      // Per-task token tracking
      // タスクごとのトークン数の追跡
      taskStartTokens,
      taskStartStreamingChars,
      responseCandidateTokens,
      // Real-time token display
      // リアルタイムのトークン数表示
      streamingResponseLengthRef,
      isReceivingContent,
      // Session name
      // セッション名
      sessionName,
      setSessionName,
      // Prompt suggestion
      // プロンプト提案
      promptSuggestion,
      abortPromptSuggestion,
      // Rewind selector
      // 巻き戻しセレクター
      isRewindSelectorOpen,
      rewindEscPending,
      // Diff dialog
      // 差分ダイアログ
      isDiffDialogOpen,
    }),
    [
      isThemeDialogOpen,
      themeError,
      authState,
      isConfigInitialized,
      editorError,
      isEditorDialogOpen,
      debugMessage,
      quittingMessages,
      isSettingsDialogOpen,
      isStatusLineDialogOpen,
      statusLineSettingsVersion,
      statusLineConfigOverride,
      isMemoryDialogOpen,
      isSkillReviewDialogOpen,
      skillReviewPending,
      isModelDialogOpen,
      isFastModelMode,
      isAdvisorModelMode,
      isVoiceModelMode,
      isVisionModelMode,
      isCompactionModelMode,
      isImageModelMode,
      modelDialogPersistScope,
      isTrustDialogOpen,
      activeArenaDialog,
      isPermissionsDialogOpen,
      isApprovalModeDialogOpen,
      isEffortDialogOpen,
      isOutputStyleDialogOpen,
      outputStyleChoices,
      isResumeDialogOpen,
      resumeMatchedSessions,
      isDeleteDialogOpen,
      isHelpDialogOpen,
      activeHelpTab,
      slashCommands,
      recentSlashCommands,
      pendingSlashCommandHistoryItems,
      commandContext,
      shellConfirmationRequest,
      confirmationRequest,
      confirmUpdateExtensionRequests,
      providerUpdateRequest,
      settingInputRequests,
      pluginChoiceRequests,
      memoryFileCount,
      streamingState,
      commandCancellationBlocked,
      initError,
      pendingLlmHistoryItems,
      thought,
      shellModeActive,
      userMessages,
      buffer,
      pendingPastes,
      inputWidth,
      suggestionsWidth,
      isInputActive,
      shouldShowIdePrompt,
      shouldShowCommandMigrationNudge,
      commandMigrationTomlFiles,
      isFolderTrustDialogOpen,
      isMcpApprovalDialogOpen,
      currentMcpApproval,
      pendingMcpApprovals,
      mcpApprovalRemaining,
      isProjectHooksApprovalDialogOpen,
      pendingProjectHooks,
      isTrustedFolder,
      constrainHeight,
      ideContextState,
      showToolDescriptions,
      ctrlCPressedOnce,
      ctrlDPressedOnce,
      showEscapePrompt,
      isFocused,
      elapsedTime,
      loadingPhrase,
      historyRemountKey,
      messageQueue,
      showAutoAcceptIndicator,
      contextFileNames,
      availableTerminalHeight,
      useTerminalBuffer,
      showScrollbar,
      mainAreaWidth,
      staticAreaMaxItemHeight,
      dialogsVisible,
      pendingHistoryItems,
      stickyTodos,
      btwItem,
      setBtwItem,
      cancelBtw,
      nightly,
      branchName,
      activeWorktree,
      showWorktreeExitDialog,
      workflowKeywordActive,
      sessionStats,
      terminalWidth,
      terminalHeight,
      mainControlsRef,
      voiceMicWarnedStatusRef,
      currentIDE,
      startupIdeConnectionStatus,
      updateInfo,
      showIdeRestartPrompt,
      ideTrustRestartReason,
      isRestarting,
      currentModel,
      extensionsUpdateState,
      activePtyId,
      historyManager,
      embeddedShellFocused,
      // Welcome back dialog
      // 「おかえりなさい」ダイアログ
      showWelcomeBackDialog,
      welcomeBackInfo,
      welcomeBackChoice,
      // Subagent dialogs
      // サブエージェント関連のダイアログ
      isSubagentCreateDialogOpen,
      isAgentsManagerDialogOpen,
      // Skills manager dialog (`/skills`)
      // スキル管理ダイアログ（`/skills`）
      isSkillsManagerDialogOpen,
      // Extensions manager dialog
      // 拡張機能管理ダイアログ
      isExtensionsManagerDialogOpen,
      // MCP dialog
      // MCP ダイアログ
      isMcpDialogOpen,
      // Hooks dialog
      // フックのダイアログ
      isHooksDialogOpen,
      isStatsDialogOpen,
      // Feedback dialog
      // フィードバックダイアログ
      isFeedbackDialogOpen,
      // Per-task token tracking
      // タスクごとのトークン数の追跡
      taskStartTokens,
      taskStartStreamingChars,
      responseCandidateTokens,
      // Real-time token display
      // リアルタイムのトークン数表示
      streamingResponseLengthRef,
      isReceivingContent,
      // Session name
      // セッション名
      sessionName,
      setSessionName,
      // Prompt suggestion
      // プロンプト提案
      promptSuggestion,
      abortPromptSuggestion,
      // Rewind selector
      // 巻き戻しセレクター
      isRewindSelectorOpen,
      rewindEscPending,
      // Diff dialog
      // 差分ダイアログ
      isDiffDialogOpen,
    ],
  );

  // 【補足】uiActions: 子コンポーネントが呼び出す操作（ダイアログの開閉、送信、選択ハンドラーなど）をまとめたオブジェクト（型は ./contexts/UIActionsContext.js の UIActions）。
  // 【補足】状態（uiState）と操作（uiActions）を別の Context に分けることで、操作だけを使うコンポーネントが状態変化のたびに再描画されないようにしている。
  const uiActions: UIActions = useMemo(
    () => ({
      openThemeDialog,
      openEditorDialog,
      openMemoryDialog,
      dismissSkillReviewDialog,
      closeSkillReviewDialog,
      acceptPendingSkill,
      rejectPendingSkill,
      handleThemeSelect,
      handleThemeHighlight,
      handleApprovalModeSelect,
      handleEffortSelect,
      handleOutputStyleSelect,
      auth: authActions,
      handleEditorSelect,
      exitEditorDialog,
      closeSettingsDialog,
      closeStatusLineDialog,
      notifyStatusLineSettingsChanged,
      closeMemoryDialog,
      closeModelDialog,
      openModelDialog,
      openArenaDialog,
      closeArenaDialog,
      handleArenaModelsSelected,
      closeTrustDialog,
      closePermissionsDialog,
      setShellModeActive,
      vimHandleInput,
      handleIdePromptComplete,
      handleCommandMigrationComplete,
      handleFolderTrustSelect,
      handleMcpApprovalSelect,
      handleProjectHooksApprovalSelect,
      setConstrainHeight,
      onEscapePromptChange: handleEscapePromptChange,
      onTabConsumerChange: setHasTabConsumer,
      refreshStatic,
      handleFinalSubmit,
      registerPromptSubmit,
      handleRetryLastPrompt: retryLastPrompt,
      handleClearScreen,
      popAllQueuedMessages,
      setPendingPastes,
      invalidateSubmittedPromptProvenance,
      // Welcome back dialog
      // 「おかえりなさい」ダイアログ
      handleWelcomeBackSelection,
      handleWelcomeBackClose,
      // Worktree exit dialog
      // ワークツリー終了ダイアログ
      handleWorktreeExit,
      // Subagent dialogs
      // サブエージェント関連のダイアログ
      closeSubagentCreateDialog,
      closeAgentsManagerDialog,
      // Skills manager dialog (`/skills`)
      // スキル管理ダイアログ（`/skills`）
      openSkillsManagerDialog,
      closeSkillsManagerDialog,
      reloadCommands,
      setInputBuffer: buffer.setText,
      // Extensions manager dialog
      // 拡張機能管理ダイアログ
      closeExtensionsManagerDialog,
      // MCP dialog
      // MCP ダイアログ
      closeMcpDialog,
      // Hooks dialog
      // フックのダイアログ
      openHooksDialog,
      // Hooks dialog
      // フックのダイアログ
      closeHooksDialog,
      closeStatsDialog,
      // Resume session dialog
      // セッション再開ダイアログ
      openResumeDialog,
      closeResumeDialog,
      handleResume,
      // Branch (fork) session
      // セッションの分岐（フォーク）
      handleBranch,
      // Delete session dialog
      // セッション削除ダイアログ
      openDeleteDialog,
      closeDeleteDialog,
      handleDelete,
      handleDeleteMany,
      // Help dialog
      // ヘルプダイアログ
      openHelpDialog,
      closeHelpDialog,
      setHelpTab,
      // Feedback dialog
      // フィードバックダイアログ
      openFeedbackDialog,
      closeFeedbackDialog,
      temporaryCloseFeedbackDialog,
      submitFeedback,
      // Rewind selector
      // 巻き戻しセレクター
      openRewindSelector,
      closeRewindSelector,
      handleRewindConfirm,
      // Diff dialog
      // 差分ダイアログ
      openDiffDialog,
      closeDiffDialog,
    }),
    [
      openThemeDialog,
      openEditorDialog,
      openMemoryDialog,
      dismissSkillReviewDialog,
      closeSkillReviewDialog,
      acceptPendingSkill,
      rejectPendingSkill,
      handleThemeSelect,
      handleThemeHighlight,
      handleApprovalModeSelect,
      handleEffortSelect,
      handleOutputStyleSelect,
      authActions,
      handleEditorSelect,
      exitEditorDialog,
      closeSettingsDialog,
      closeStatusLineDialog,
      notifyStatusLineSettingsChanged,
      closeMemoryDialog,
      closeModelDialog,
      openModelDialog,
      openArenaDialog,
      closeArenaDialog,
      handleArenaModelsSelected,
      closeTrustDialog,
      closePermissionsDialog,
      setShellModeActive,
      vimHandleInput,
      handleIdePromptComplete,
      handleCommandMigrationComplete,
      handleFolderTrustSelect,
      handleMcpApprovalSelect,
      handleProjectHooksApprovalSelect,
      setConstrainHeight,
      handleEscapePromptChange,
      refreshStatic,
      handleFinalSubmit,
      registerPromptSubmit,
      retryLastPrompt,
      handleClearScreen,
      popAllQueuedMessages,
      invalidateSubmittedPromptProvenance,
      handleWelcomeBackSelection,
      handleWelcomeBackClose,
      handleWorktreeExit,
      // Subagent dialogs
      // サブエージェント関連のダイアログ
      closeSubagentCreateDialog,
      closeAgentsManagerDialog,
      // Skills manager dialog (`/skills`)
      // スキル管理ダイアログ（`/skills`）
      openSkillsManagerDialog,
      closeSkillsManagerDialog,
      reloadCommands,
      buffer.setText,
      // Extensions manager dialog
      // 拡張機能管理ダイアログ
      closeExtensionsManagerDialog,
      // MCP dialog
      // MCP ダイアログ
      closeMcpDialog,
      // Hooks dialog
      // フックのダイアログ
      openHooksDialog,
      // Hooks dialog
      // フックのダイアログ
      closeHooksDialog,
      closeStatsDialog,
      // Resume session dialog
      // セッション再開ダイアログ
      openResumeDialog,
      closeResumeDialog,
      handleResume,
      // Branch (fork) session
      // セッションの分岐（フォーク）
      handleBranch,
      // Delete session dialog
      // セッション削除ダイアログ
      openDeleteDialog,
      closeDeleteDialog,
      handleDelete,
      handleDeleteMany,
      // Help dialog
      // ヘルプダイアログ
      openHelpDialog,
      closeHelpDialog,
      setHelpTab,
      // Feedback dialog
      // フィードバックダイアログ
      openFeedbackDialog,
      closeFeedbackDialog,
      temporaryCloseFeedbackDialog,
      submitFeedback,
      // Rewind selector
      // 巻き戻しセレクター
      openRewindSelector,
      closeRewindSelector,
      handleRewindConfirm,
      // Diff dialog
      // 差分ダイアログ
      openDiffDialog,
      closeDiffDialog,
    ],
  );

  // 【補足】以下は個別の Context（レンダリングモード、思考ブロックの展開、ツール詳細の展開）に渡す値。useMemo で参照を安定させる。
  const renderModeValue = useMemo(
    () => ({ renderMode, setRenderMode }),
    [renderMode, setRenderMode],
  );

  const thoughtExpandedValue = useMemo(
    () => ({
      allExpanded: thoughtExpanded,
      expandedHeadIds: expandedThoughtHeadIds,
      toggle: toggleThoughtExpanded,
    }),
    [thoughtExpanded, expandedThoughtHeadIds, toggleThoughtExpanded],
  );

  const toolDetailsExpandedValue = useMemo(
    () => ({
      expandedBatchIds: expandedToolBatchIds,
      expandBatch: expandToolBatch,
    }),
    [expandedToolBatchIds, expandToolBatch],
  );

  // 【補足】各 Context Provider で <App /> を包んで返す。子孫は useContext 相当のフック（useUIState() など）でこれらの値を取り出す。
  // 【補足】Java の DI コンテナーのように、深い階層のコンポーネントへ props のバケツリレーなしで値を届ける仕組み。
  return (
    <VirtualViewportContext.Provider value={useTerminalBuffer}>
      <UIStateContext.Provider value={uiState}>
        <UIActionsContext.Provider value={uiActions}>
          <ConfigContext.Provider value={config}>
            <AppContext.Provider
              value={{
                version: props.version,
                startupWarnings,
              }}
            >
              <ThoughtExpandedProvider value={thoughtExpandedValue}>
                <ToolDetailsExpandedProvider value={toolDetailsExpandedValue}>
                  <RenderModeProvider value={renderModeValue}>
                    <TerminalOutputProvider value={writeRaw}>
                      <ShellFocusContext.Provider value={isFocused}>
                        <ContextMenuProvider
                          onMenuChange={handleContextMenuChange}
                        >
                          <App />
                        </ContextMenuProvider>
                      </ShellFocusContext.Provider>
                    </TerminalOutputProvider>
                  </RenderModeProvider>
                </ToolDetailsExpandedProvider>
              </ThoughtExpandedProvider>
            </AppContext.Provider>
          </ConfigContext.Provider>
        </UIActionsContext.Provider>
      </UIStateContext.Provider>
    </VirtualViewportContext.Provider>
  );
};
