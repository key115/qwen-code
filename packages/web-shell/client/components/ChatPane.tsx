/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 つのデーモンセッションに対応する「自己完結型のチャット画面（ペイン）」。
// トランスクリプト表示、ストリーミング状態、承認（permission）ダイアログ、入力欄（composer）、
// キュー済みプロンプト、ゴール（/goal）制御、プランモード、モデル/承認モード切替、スラッシュコマンド、
// 失敗したプロンプトの再送、コンテキスト圧縮などを 1 ペイン分まとめて扱う。
// 親の DaemonSessionProvider ごとに 1 つ描画され、複数並べると分割表示（split view）になる。
// 主な呼び出し元: components/SplitView.tsx（分割ビューの各ペイン）、components/artifacts/SessionPanel.tsx、
// components/artifacts/SideTaskPanel.tsx（サイドタスク/サブセッション表示）。
// 実際のチャット UI の描画は chat-core/ChatSurface.tsx に委譲し、このファイルはデーモン SDK の
// フック（useConnection / useActions / useTranscriptStore 等）から状態と操作を組み立てる「接着層」。
import { randomUUID } from '../utils/random-uuid.js';
import { useWorkspaceFileChanges } from './artifacts/useWorkspaceFileChanges';
import { useModelRefresh } from '../hooks/useModelRefresh';
import { useSubscriptionLogout } from '../hooks/useSubscriptionLogout';
import { CapacityRecoveryDialog } from './workspaces/CapacityRecoveryDialog';
import { useCapacityRecovery } from '../hooks/useCapacityRecovery';
import {
  beginLocalCommand,
  finishLocalCommand,
} from '../utils/message-deletion';
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { ExpandIcon, ShrinkIcon } from 'lucide-react';
import {
  useActions,
  useConnection,
  useDaemonFollowupSuggestion,
  useDaemonSessionOwnerGuard,
  useStreamingState,
  useTranscriptHistory,
  useTranscriptStore,
  useWorkspace,
  type DaemonSessionActions,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  isDaemonRewindUserBlock,
  type DaemonInputAnnotation,
  type DaemonSessionArtifact,
  type DaemonSessionMonitorTaskStatus,
  type DaemonSessionSummary,
  type DaemonTranscriptBlock,
  type DaemonWorkspaceCapability,
  type ReasoningSelection,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall } from '../adapters/types';
import { SubagentDetailsProvider } from '../subagentDetailsContext';
import { MonitorDetailsProvider } from '../monitorDetailsContext';
import { WorkflowDetailsProvider } from '../workflowDetailsContext';
import { useI18n } from '../i18n';
import { getWorkflowModeMessages } from './workflow-mode-messages';
import {
  McpAppReadOnlyContext,
  McpAppVisibilityContext,
} from '../mcpAppHostContext';
import { getSubagentDetailsUnavailableReason } from './messages/toolFormatting';
import { useWebShellCustomization } from '../customization';
import {
  SESSION_MONITOR_TOOL_CORRELATION_FEATURE,
  SESSION_TRANSCRIPT_PAGINATION_FEATURE,
} from '../constants/sessions';
import { useAnimationFrameTranscriptSnapshot } from '../hooks/useAnimationFrameTranscriptBlocks';
import { useMessagesFromBlocks } from '../hooks/useMessages';
import { useSessionArtifacts } from '../hooks/useSessionArtifacts';
import { ReportedArtifactRegistration } from './ReportedArtifactRegistration';
import { useBackgroundTasks } from '../hooks/useBackgroundTasks';
import { extractPendingPermission } from '../adapters/transcriptAdapter';
import { isNamedSubSessionApproval } from '../adapters/toolClassification';
import type { PromptFile, PromptImage } from '../adapters/promptTypes';
import type { AttachmentPreviewRequest } from '../adapters/messageTypes';
import type {
  ComposerSubmitCommit,
  ComposerSubmitMetadata,
  EditorHandle,
} from '../hooks/useComposerCore';
import { useQueuedPrompts } from '../hooks/useQueuedPrompts';
import {
  isModelSetupCommand,
  resolveModelManagement,
  type WebShellModelManagementOptions,
} from '../modelManagement';
import type {
  WebShellUnavailableModel,
  WebShellUnavailableModelTooltipMount,
} from '../unavailableModels';
import { isAskUserPermission } from '../utils/askUserPermission';
import { isDaemonApprovalMode } from '../utils/sessionPreparation';
import { isVisibleComposerModel } from '../utils/composerModels';
import { shouldBlockComposerSubmit } from '../utils/composerInputState';
import { base64ToBlob } from '../utils/base64';
import {
  createPromptIdempotencyKey,
  isDefinitelyRejectedPromptAdmission,
} from '../utils/promptAdmission';
import {
  getActiveTodosForPlanRevision,
  isExitPlanApprovalRequest,
} from '../utils/todos';
import { findMonitorTaskForTool } from '../utils/monitorTasks';
import {
  getTaskActivityKey,
  hasActiveTaskActivity,
} from '../utils/taskActivity';
import { invokeSlashCommandHandler } from '../utils/slash-command-action';
import { parseWebShellGoalCommand } from '../utils/goalCondition';
import { buildGoalControlRequest } from '../utils/goalControlRequest';
import {
  useContextUsageControls,
  type RegisterContextUsageControls,
} from '../hooks/useContextUsageControls';
import { isGoalGateBlocked } from '../utils/goalGate';
import type { WebShellSlashCommandHandler } from '../App';
import { getModelDisplayName } from '../utils/modelDisplay';
import { formatDateTime } from '../utils/formatDateTime';
import {
  hasMultipleWorkspaces,
  workspaceLabelForCwd,
} from '../utils/workspace';
import { workspaceAccentColor } from '../utils/workspaceColor';
import {
  resolveVoiceWorkspaceTarget,
  type VoiceStatusRevision,
} from '../voice/voice-workspace-target';
import {
  getLocalCommands,
  localizeBuiltinDescriptions,
  skillDescriptionKey,
} from '../constants/localCommands';
import { mergeCommands } from '../hooks/daemonSessionMappers';
import {
  useSessionCatalogController,
  useDaemonActivePromptBridge,
} from '../session-catalog/session-catalog-hooks';
import type {
  Admission,
  PendingApproval,
  PendingQuestion,
} from '../chat-core/contract';
import { ChatSurface } from '../chat-core/ChatSurface';
import { useDaemonChatControllerFromState } from '../daemon/useDaemonChatController';
import type { MessageListHandle } from './MessageList';
import { StreamingStatus } from './StreamingStatus';
import type { ComposerToolbarAction } from './ChatEditor';
import { DAEMON_COMPOSER_INTEGRATIONS } from './composer/daemon-composer-integrations';
import { DaemonTranscriptViewport } from './DaemonTranscriptViewport';
import { DaemonStatusCardsContext } from './messages/daemon-status-cards-context';
import { DAEMON_STATUS_CARD_RENDERERS } from './messages/daemon-status-cards';
import { SessionRecoveryBanner } from './SessionRecoveryBanner';
import { ComposerStatusStack } from './ComposerStatusStack';
import { GoalEditDialog } from './dialogs/GoalEditDialog';
import { nextApprovalMode, parsePlanCommand } from '../utils/planMode';
import { useApprovalModes } from '../hooks/useApprovalModes';
import { createContextUsageMessageData } from './messages/ContextUsageMessage';
import type {
  TurnOutputKind,
  TurnOutputOpenRequest,
} from './artifacts/TurnOutputs';
import { TURN_OUTPUT_KINDS } from './artifacts/TurnOutputs';
import { useArtifactWorkspaceTarget } from './artifacts/useArtifactWorkspaceTarget';
import {
  getArtifactsByTurn,
  getFileChangesByTurn,
  getScheduledTasksByTurn,
} from './artifacts/turnOutputSelectors';
import { PaneHeaderActions } from './PaneHeaderActions';
import { SessionDetailsTooltip } from './sidebar/SessionDetailsTooltip';
import styles from './ChatPane.module.css';
import accentStyles from './WorkspaceAccent.module.css';

// Split-view panes get the same session-scoped composer controls as the main
// chat. The width toggle is omitted because panes size themselves.
// 分割ビューの各ペインにも、メインチャットと同じセッション単位の入力欄コントロールを付ける。
// 幅の切り替えボタンは、ペインが自分でサイズを決めるので省いている。
const PANE_TOOLBAR_ACTIONS: readonly ComposerToolbarAction[] = [
  'addMenu',
  'approvalMode',
  'plan',
  'workflowMode',
  'contextUsage',
  'model',
  'voice',
];
const EMPTY_VOICE_WORKSPACE_REVISIONS: Readonly<Record<string, number>> = {};

// 【補足】モニター詳細機能がサポートされている時だけ MonitorDetailsProvider で包むラッパー。
// 無効時は children をそのまま返す（コンテキストを提供しない）。
function OptionalMonitorDetailsProvider({
  enabled,
  onOpen,
  children,
}: {
  enabled: boolean;
  onOpen: (tool: ACPToolCall) => Promise<boolean>;
  children: ReactNode;
}) {
  return enabled ? (
    <MonitorDetailsProvider onOpen={onOpen}>{children}</MonitorDetailsProvider>
  ) : (
    children
  );
}

// 【補足】ペインのヘッダーに追加アクションを描画するホスト側コールバックへ渡す情報。
export interface PaneHeaderActionsInfo {
  sessionId: string;
  workspaceCwd?: string;
  /** The pane's own session actions; lets an action drive session data. （このペイン自身のセッション操作。アクションからセッションデータを操作できるようにする。） */
  sessionActions?: DaemonSessionActions;
}

export type PaneHeaderActionsRenderer = (
  info: PaneHeaderActionsInfo,
) => ReactNode;

// 【補足】送信に失敗した（またはサーバーが受理したか不明な）プロンプトの記録。
// 再送（retry）ボタンで同じ内容・同じ冪等キー（idempotencyKey）を使って送り直すために保持する。
// - owner: 送信時点のセッション所有情報（admissionOwnerRef と同一オブジェクトかで世代判定する）
// - block / messageId: トランスクリプト上の対応するユーザーメッセージ
// - reason: 'failed'（確実に拒否された）/ 'uncertain'（通信断などで受理されたか不明）
interface PaneFailedPrompt {
  owner: { sessionId: string | undefined };
  sessionId: string | undefined;
  messageId: string;
  block: DaemonTranscriptBlock;
  text: string;
  submittedPrompt?: string;
  images?: PromptImage[];
  files?: PromptFile[];
  inputAnnotations?: DaemonInputAnnotation[];
  idempotencyKey: string;
  reason: 'failed' | 'uncertain';
}

// 【補足】トランスクリプトの末尾から遡って、最後のユーザーメッセージ（巻き戻し対象になるもの）を探す。
function getLatestPaneUserBlock(
  blocks: readonly DaemonTranscriptBlock[],
): DaemonTranscriptBlock | undefined {
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index];
    if (isDaemonRewindUserBlock(block)) {
      return block;
    }
  }
  return undefined;
}

// 【補足】2 つのユーザーブロックが同じメッセージを指すか判定する。オブジェクト同一 or ID 一致、
// あるいは元レコード ID 列（sourceRecordIds）が完全一致すれば同一とみなす。
// トランスクリプト再読み込みでブロック ID が変わっても同じメッセージを追跡できるようにするため。
function matchesPaneUserBlock(
  block: DaemonTranscriptBlock | undefined,
  target: DaemonTranscriptBlock,
): boolean {
  if (!block || block.kind !== 'user' || target.kind !== 'user') return false;
  if (block === target || block.id === target.id) return true;
  const expectedRecords = target.sourceRecordIds;
  const currentRecords = block.sourceRecordIds;
  return (
    expectedRecords !== undefined &&
    expectedRecords.length > 0 &&
    currentRecords !== undefined &&
    currentRecords.length === expectedRecords.length &&
    currentRecords.every((record, index) => record === expectedRecords[index])
  );
}

export interface ChatPaneProps {
  /** Header label; falls back to the session's own display name / id. （ヘッダーの表示名。省略時はセッション自身の表示名または ID を使う。） */
  title?: string;
  /** Session-list metadata for the shared title details. （タイトル詳細ツールチップ用の、セッション一覧のメタデータ。） */
  sessionSummary?: DaemonSessionSummary;
  showSessionDetails?: boolean;
  /** Last interacted pane, independent of whether its session is running. （最後に操作されたペインか。セッションが実行中かどうかとは無関係。） */
  isActive?: boolean;
  /** Must be referentially stable; reports pending state and unmount cleanup. （参照が安定している必要がある。承認待ち状態と、アンマウント時の解除を通知する。） */
  onApprovalChange?: (sessionId: string, pending: boolean) => void;
  /**
   * The workspace this pane's session lives in. Passed explicitly by the split
   * view (which knows it per session); falls back to the connection's own
   * workspace.
   *
   * 日本語
   * このペインのセッションが属するワークスペース（cwd）。セッションごとにそれを知っている分割ビューが
   * 明示的に渡す。省略時は接続自身のワークスペースを使う。
   */
  workspaceCwd?: string;
  /**
   * Extra actions rendered in the pane header, before the built-in
   * maximize/close buttons. Receives this pane's session id (and workspace
   * when known) so the host can scope each control to the right session. When
   * the actions no longer fit beside the title they collapse into a `…`
   * overflow menu.
   *
   * Each child should be a single interactive element (button or link). When
   * collapsed, the overflow menu lists the actions and proxies a click to that
   * element, labelling each item from its accessible name (decorative
   * `aria-hidden` glyphs are ignored). The action instance stays mounted in a
   * hidden, off-pane slot across collapse so its state survives; because that
   * slot is `visibility: hidden`, an action that opens a popover anchored to
   * itself must render the popover through a portal — one rendered as a
   * descendant of the action (or anchored to its bounding box) would be
   * invisible or mispositioned while collapsed.
   *
   * 日本語
   * ペインのヘッダーで、組み込みの最大化/閉じるボタンの前に描画する追加アクション。
   * このペインのセッション ID（分かればワークスペースも）を受け取るので、ホストは各コントロールを
   * 正しいセッションに紐付けられる。タイトルの横に収まらなくなると、`…` のオーバーフローメニューに畳まれる。
   *
   * 各子要素は単一の操作可能要素（ボタンまたはリンク）であること。畳まれた時、オーバーフローメニューは
   * アクションを一覧表示し、クリックをその要素へ転送する。各項目のラベルはアクセシブルネームから取る
   * （装飾用の `aria-hidden` グリフは無視される）。アクションのインスタンスは、畳まれている間も
   * ペイン外の非表示スロットにマウントされたままなので状態が保たれる。ただしそのスロットは
   * `visibility: hidden` なので、自分自身にアンカーしたポップオーバーを開くアクションは、ポップオーバーを
   * ポータル経由で描画しなければならない。アクションの子孫として描画したり、その外接矩形にアンカーしたり
   * すると、畳まれている間は見えないか位置がずれてしまう。
   */
  renderHeaderActions?: PaneHeaderActionsRenderer;
  onClose?: () => void;
  /**
   * Toggle this pane between maximized (solo, filling the whole split) and the
   * tiled layout. Omitted when only one pane is open — there's nothing to
   * maximize against.
   *
   * 日本語
   * このペインを最大化（単独で分割領域全体を占める）とタイル配置の間で切り替える。
   * ペインが 1 つしか開いていない時は、最大化する意味が無いので省略される。
   */
  onToggleMaximize?: () => void;
  /** Whether this pane is currently the maximized (solo) one. （このペインが現在最大化（単独表示）されているか。） */
  isMaximized?: boolean;
  onError?: (error: unknown, fallback: string) => void;
  onImageIngestionNotice?: (tone: 'warning' | 'error', message: string) => void;
  /** Host slash-command callback shared with the main chat composer. （メインチャットの入力欄と共有する、ホスト側のスラッシュコマンド処理コールバック。） */
  onSlashCommand?: WebShellSlashCommandHandler;
  modelManagement?: WebShellModelManagementOptions;
  unavailableModels?: readonly WebShellUnavailableModel[];
  mountUnavailableModelTooltip?: WebShellUnavailableModelTooltipMount;
  onOpenGoals?: () => void;
  onRightPanelOpen?: (request: TurnOutputOpenRequest) => void;
  onOpenMonitor?: (
    task: DaemonSessionMonitorTaskStatus,
    sessionId: string,
    sessionActions: DaemonSessionActions,
  ) => void;
  registerContextUsageControls?: RegisterContextUsageControls;
  onBeforeContextCompress?: (sessionId: string) => void;
  onOpenContextUsage?: (
    sessionId: string,
    sessionActions: DaemonSessionActions,
  ) => void;
  onPaneArtifactsChange?: (
    sessionId: string,
    artifacts: readonly DaemonSessionArtifact[],
  ) => void;
  messageTurnOutputs?: readonly TurnOutputKind[];
  /** Render inside a parent surface that already provides its own frame. （独自の枠をすでに持つ親の表示面の中に埋め込んで描画する。） */
  embedded?: boolean;
  /** Show the session without a composer; approvals still render. （入力欄なしでセッションを表示する（読み取り専用）。承認ダイアログは表示される。） */
  readOnly?: boolean;
  onFirstPromptAdmitted?: (text: string) => void;
  /** Whether this pane owns Session Catalog turn-completion reconciliation. （このペインが、セッションカタログへの「ターン完了」の反映を担当するか。） */
  reportCatalogTurnCompletion?: boolean;
  hidden?: boolean;
  voiceUserRevision?: number;
  voiceWorkspaceRevisions?: Readonly<Record<string, number>>;
  voiceWorkspaces?: readonly DaemonWorkspaceCapability[];
  /** Enable the app-scoped experimental Session Workflow presentation. （アプリ単位の実験的な「セッションワークフロー」表示を有効にする。） */
  sessionWorkflowEnabled?: boolean;
  showResponseTokensPerSecond?: boolean;
  planControlVisible?: boolean;
}

/**
 * A self-contained interactive chat, scoped to whichever `DaemonSessionProvider`
 * it is nested under. Rendering N of these (each under its own provider) inside
 * one window is the split view: every pane has its own transcript, streaming
 * state, approvals, and composer, and the browser scopes keyboard focus to the
 * pane the user clicks into — so there is no cross-pane approval arbitration.
 *
 * 日本語
 * 入れ子になっている `DaemonSessionProvider` のセッションに閉じた、自己完結型の対話チャット。
 * これを N 個（それぞれ専用のプロバイダーの下で）1 つのウィンドウ内に描画したものが分割ビューになる。
 * 各ペインは独自のトランスクリプト、ストリーミング状態、承認、入力欄を持ち、キーボードフォーカスは
 * ユーザーがクリックしたペインにブラウザーが限定する。そのため、ペインをまたいだ承認の調停は不要。
 */
export function ChatPane({
  title,
  sessionSummary,
  showSessionDetails = true,
  isActive = false,
  onApprovalChange,
  workspaceCwd,
  renderHeaderActions,
  onClose,
  onToggleMaximize,
  isMaximized = false,
  onError,
  onImageIngestionNotice,
  onSlashCommand,
  modelManagement,
  unavailableModels,
  mountUnavailableModelTooltip,
  onOpenGoals,
  onRightPanelOpen,
  onOpenMonitor,
  onPaneArtifactsChange,
  registerContextUsageControls,
  onBeforeContextCompress,
  onOpenContextUsage,
  messageTurnOutputs,
  embedded = false,
  readOnly = false,
  onFirstPromptAdmitted,
  reportCatalogTurnCompletion = true,
  hidden = false,
  voiceUserRevision = 0,
  voiceWorkspaceRevisions = EMPTY_VOICE_WORKSPACE_REVISIONS,
  voiceWorkspaces,
  sessionWorkflowEnabled = false,
  showResponseTokensPerSecond = false,
  planControlVisible = false,
}: ChatPaneProps) {
  // 【補足】ここからはデーモン SDK のフック群で、このペインのセッション状態を取得する:
  // - useConnection(): セッション ID・接続状態・ワークスペース・機能（capabilities）・ゴール状態など
  // - useActions(): プロンプト送信・キャンセル・モデル変更などセッション操作
  // - useWorkspace(): ワークスペース単位の API クライアントと機能
  // - useWebShellCustomization(): 埋め込み先ホストによるカスタマイズ（フッター、許可する承認モード等）
  const { t, language } = useI18n();
  const parentSurfaceVisible = useContext(McpAppVisibilityContext);
  const {
    renderComposerFooter: CustomComposerFooter,
    askUserFreeTextLabel,
    onRefreshModels,
    allowedApprovalModes,
  } = useWebShellCustomization();
  const connection = useConnection();
  const modelRefresh = useModelRefresh(onRefreshModels);
  const actions = useActions();
  const sessionOwnerGuard = useDaemonSessionOwnerGuard();
  const workspace = useWorkspace();
  // 【補足】設定（承認モード等）を読む対象ワークスペース。スタンドアロン（ワークスペース無し）セッションでは undefined。
  const paneSettingsCwd =
    connection.sessionContext?.kind === 'standalone'
      ? undefined
      : (workspaceCwd ?? connection.workspaceCwd);
  const availableApprovalModes = useApprovalModes(
    paneSettingsCwd,
    allowedApprovalModes,
  );
  const capacityRecovery = useCapacityRecovery(
    workspace.client,
    workspace.capabilities?.features,
    connection,
    actions,
  );
  const attachmentWorkspaceTarget = useArtifactWorkspaceTarget(
    connection.workspaceCwd,
  );
  const sessionCatalogController = useSessionCatalogController(
    workspace.client,
  );
  // Each pane owns its DaemonSessionProvider, so each publishes the daemon's
  // live prompt state into its own provider (#9487).
  // 各ペインは自分の DaemonSessionProvider を持つので、デーモン上で実行中のプロンプト状態を
  // それぞれ自分のプロバイダーへ公開する（#9487）。
  const daemonHasActivePrompt = useDaemonActivePromptBridge(
    workspace.client,
    workspaceCwd ?? connection.workspaceCwd,
    connection.sessionId,
  );
  const sessionHasActivePrompt =
    daemonHasActivePrompt || !!connection.backgroundTurn;
  // 【補足】非同期コールバック内から最新値を読むために ref にも保持する（以降も同じ「xxxRef.current = xxx」パターンが多数ある）。
  const sessionHasActivePromptRef = useRef(sessionHasActivePrompt);
  sessionHasActivePromptRef.current = sessionHasActivePrompt;
  // 【補足】トランスクリプトのブロック列（デーモンからのイベントを集約したもの）を、描画フレーム単位で
  // まとめて取得し、表示用のメッセージ配列へ変換する。
  const { blocks, blockChangeSummary } = useAnimationFrameTranscriptSnapshot();
  const messages = useMessagesFromBlocks(t, blocks, blockChangeSummary);
  const taskActivityKey = useMemo(
    () => getTaskActivityKey(messages),
    [messages],
  );
  const workflowsEnabled =
    connection.supportedCommands?.workflowsEnabled === true;
  // The activity fact travels beside the key, derived structurally — the
  // key itself is not parseable back (callId is unconstrained text) — and
  // gated on the endpoint the hook will actually poll.
  // 「実行中のタスクがあるか」という事実はキーとは別に、メッセージ構造から導いて一緒に渡す。
  // キー自体からは逆算できない（callId は任意のテキストのため）。また、フックが実際にポーリングする
  // エンドポイント（ワークフローが有効か）に応じて判定を切り替える。
  // 【補足】useBackgroundTasks はこのキー/フラグの変化をきっかけにバックグラウンドタスク一覧を再取得する。
  const taskActivityActive = useMemo(
    () => hasActiveTaskActivity(messages, { workflowsEnabled }),
    [messages, workflowsEnabled],
  );
  const sessionTasks = useBackgroundTasks(
    connection.sessionId,
    taskActivityKey,
    taskActivityActive,
    connection.status === 'connected',
    0,
    workflowsEnabled,
  );
  const transcriptHistory = useTranscriptHistory();
  const store = useTranscriptStore();
  const streamingState = useStreamingState();
  // 【補足】ゴール（/goal）制御の状態:
  // - goalControlBusy: 一時停止/再開/クリア等の操作中ラッチ（二重送信防止）
  // - goalControlOpSeqRef / goalControlOwnerRef: 操作の通し番号と、ラッチを持つ操作（とそのセッション）
  // - goalEditOpen / goalEditError: ゴール編集ダイアログの開閉とエラー
  // liveGoalSnapshot は完了済みゴールを除いた現在のゴール状態（完了したらストリップを消す）。
  const [goalControlBusy, setGoalControlBusy] = useState(false);
  const goalControlOpSeqRef = useRef(0);
  const goalControlOwnerRef = useRef<
    { opId: number; sessionId: string | undefined } | undefined
  >(undefined);
  const [goalEditOpen, setGoalEditOpen] = useState(false);
  const [goalEditError, setGoalEditError] = useState<string | null>(null);
  const connectionRef = useRef(connection);
  connectionRef.current = connection;
  const connectionGoalComplete =
    connection.goalState?.goal?.status === 'complete';
  const liveGoalSnapshot = connectionGoalComplete
    ? undefined
    : connection.goalState;
  useEffect(() => {
    const owner = goalControlOwnerRef.current;
    // Release the busy latch only when no control operation owns it, or when
    // its owner belongs to a session we have left (that operation's `finally`
    // can no longer release it here). Releasing it while an operation is still
    // in flight — which a server-side goal replacement would otherwise do —
    // re-enables the strip and lets a second control dispatch against the same
    // expected revision, so one of the two loses with a 409.
    // ビジーラッチを解除するのは、それを保持する制御操作が無い場合か、その操作が既に離れたセッションの
    // ものである場合（その操作の `finally` ではもうここで解除できない）だけにする。操作がまだ進行中なのに
    // 解除すると（サーバー側でゴールが置き換わるとそうなりがち）、ストリップが再び有効になり、同じ期待
    // リビジョンに対して 2 つ目の制御が送られてしまい、どちらかが 409（競合）で失敗する。
    if (!owner || owner.sessionId !== connection.sessionId) {
      goalControlOwnerRef.current = undefined;
      setGoalControlBusy(false);
    }
    setGoalEditOpen(false);
    setGoalEditError(null);
  }, [
    connection.goalState?.goal?.goalId,
    connection.sessionId,
    connectionGoalComplete,
  ]);
  const { artifacts, hydrated, refresh } = useSessionArtifacts();
  // 【補足】サブエージェント（agent ツール）呼び出しの詳細を右パネルで開く。
  // サブエージェント種別は引数 subagent_type、無ければ rawOutput.subagentName から取得してタイトルに使う。
  const openSubagentDetails = useCallback(
    (tool: ACPToolCall, parentSessionId = connection.sessionId) => {
      if (
        !parentSessionId ||
        !onRightPanelOpen ||
        getSubagentDetailsUnavailableReason(tool)
      )
        return;
      const rawOutput =
        tool.rawOutput && typeof tool.rawOutput === 'object'
          ? (tool.rawOutput as Record<string, unknown>)
          : undefined;
      const subagentType =
        (typeof tool.args?.subagent_type === 'string'
          ? tool.args.subagent_type
          : undefined) ??
        (typeof rawOutput?.['subagentName'] === 'string'
          ? rawOutput['subagentName']
          : undefined);
      onRightPanelOpen({
        id: `subagent:${parentSessionId}:${tool.callId}`,
        kind: 'subagent',
        title: tool.title || subagentType || t('agent.label'),
        turnId: tool.callId,
        tool,
        sessionId: parentSessionId,
        workspaceCwd: connection.workspaceCwd ?? workspaceCwd,
      });
    },
    [
      connection.sessionId,
      connection.workspaceCwd,
      onRightPanelOpen,
      t,
      workspaceCwd,
    ],
  );
  const monitorSessionIdRef = useRef(connection.sessionId);
  monitorSessionIdRef.current = connection.sessionId;
  const monitorDetailsSupported =
    connection.capabilities?.features.includes(
      SESSION_MONITOR_TOOL_CORRELATION_FEATURE,
    ) === true && onOpenMonitor !== undefined;
  // 【補足】モニターツール呼び出しに対応するバックグラウンドタスクを探して詳細を開く。
  // await の間にセッションが切り替わったら（monitorSessionIdRef で検知）結果を捨てる。
  // 戻り値 true/false は「開けたか」で、呼び出し側（MonitorDetailsProvider）が代替表示を判断する。
  const openMonitorDetails = useCallback(
    async (tool: ACPToolCall): Promise<boolean> => {
      const sessionId = monitorSessionIdRef.current;
      if (!sessionId || !onOpenMonitor) return false;
      try {
        const snapshot = await actions.getTasks();
        if (
          monitorSessionIdRef.current !== sessionId ||
          snapshot.sessionId !== sessionId
        ) {
          return false;
        }
        const task = findMonitorTaskForTool(snapshot.tasks, tool);
        if (!task) return false;
        onOpenMonitor(task, sessionId, actions);
        return true;
      } catch {
        return false;
      }
    },
    [actions, onOpenMonitor],
  );
  // 【補足】このペインの成果物（artifacts）一覧を親へ通知し、アンマウント/セッション切替時は空にする。
  useEffect(() => {
    const sessionId = connection.sessionId;
    if (!sessionId) return;
    onPaneArtifactsChange?.(sessionId, artifacts);
    return () => {
      onPaneArtifactsChange?.(sessionId, []);
    };
  }, [artifacts, connection.sessionId, onPaneArtifactsChange]);
  const streamingStateRef = useRef(streamingState);
  streamingStateRef.current = streamingState;
  // 【補足】セッションカタログ（サイドバーのセッション一覧）へ「ターン完了」を通知するための追跡。
  // ストリーミングが idle 以外になった時点のセッション ID とワークスペースを覚えておき、
  // 同じセッション・同じワークスペースのまま idle に戻った時だけ turnCompleted() を呼ぶ。
  // 途中でセッションが切り替わった場合に、別セッションの完了として誤報告しないため。
  const catalogOwnerCwd =
    connection.workspaceCwd &&
    workspaceCwd &&
    connection.workspaceCwd !== workspaceCwd
      ? undefined
      : (connection.workspaceCwd ?? workspaceCwd);
  const previousCatalogStreamingStateRef = useRef(streamingState);
  const catalogStreamingSessionIdRef = useRef<string | undefined>(
    streamingState !== 'idle' ? connection.sessionId : undefined,
  );
  const catalogStreamingWorkspaceCwdRef = useRef<string | undefined>(
    streamingState !== 'idle' ? catalogOwnerCwd : undefined,
  );
  useEffect(() => {
    const previous = previousCatalogStreamingStateRef.current;
    previousCatalogStreamingStateRef.current = streamingState;
    if (
      streamingState !== 'idle' &&
      (previous === 'idle' ||
        catalogStreamingSessionIdRef.current === undefined)
    ) {
      catalogStreamingSessionIdRef.current = connection.sessionId;
      catalogStreamingWorkspaceCwdRef.current = catalogOwnerCwd;
    } else if (
      streamingState !== 'idle' &&
      connection.sessionId === catalogStreamingSessionIdRef.current &&
      catalogStreamingWorkspaceCwdRef.current === undefined
    ) {
      catalogStreamingWorkspaceCwdRef.current = catalogOwnerCwd;
    }
    if (
      previous !== 'idle' &&
      streamingState === 'idle' &&
      connection.sessionId &&
      connection.sessionId === catalogStreamingSessionIdRef.current &&
      catalogOwnerCwd &&
      catalogOwnerCwd === catalogStreamingWorkspaceCwdRef.current &&
      reportCatalogTurnCompletion
    ) {
      sessionCatalogController.turnCompleted(
        catalogOwnerCwd,
        connection.sessionId,
      );
    }
  }, [
    catalogOwnerCwd,
    connection.sessionId,
    reportCatalogTurnCompletion,
    sessionCatalogController,
    streamingState,
  ]);
  const firstPromptAdmittedRef = useRef(false);
  const blocksRef = useRef(blocks);
  blocksRef.current = blocks;
  // 【補足】ストアの最新スナップショットからブロック列を読む（描画フレーム待ちの blocks より新しい）。
  // getSnapshot を持たないストア実装ではレンダー時点の blocks にフォールバックする。
  const readCurrentBlocks = useCallback(
    (): readonly DaemonTranscriptBlock[] =>
      (
        store as {
          getSnapshot?: () => { blocks: readonly DaemonTranscriptBlock[] };
        }
      ).getSnapshot?.().blocks ?? blocksRef.current,
    [store],
  );
  const [failedPrompt, setFailedPrompt] = useState<PaneFailedPrompt | null>(
    null,
  );
  const failedPromptRef = useRef<PaneFailedPrompt | null>(null);
  const updateFailedPrompt = useCallback((next: PaneFailedPrompt | null) => {
    failedPromptRef.current = next;
    setFailedPrompt(next);
  }, []);
  // 【補足】セッションが変わるたびに新しいオブジェクトへ差し替える「所有者トークン」。
  // 非同期の送信処理は開始時のトークンを保持し、完了時に同一オブジェクトかで古い処理かを判定する。
  const admissionOwnerRef = useRef({ sessionId: connection.sessionId });
  if (admissionOwnerRef.current.sessionId !== connection.sessionId) {
    admissionOwnerRef.current = { sessionId: connection.sessionId };
  }
  useEffect(() => {
    firstPromptAdmittedRef.current = false;
    updateFailedPrompt(null);
  }, [connection.sessionId, updateFailedPrompt]);
  // 【補足】失敗プロンプト記録の整合性維持。トランスクリプトが更新されるたびに:
  // 1. セッションが違えば破棄
  // 2. ストアの最新ブロックに該当ユーザーメッセージが無くなっていれば（削除/巻き戻し）破棄
  // 3. 描画済みブロックで該当メッセージに promptId が付いた（サーバーが受理した）なら破棄
  // 4. その後ろにユーザー/アシスタント/思考/ツールのブロックが続いていれば（会話が進んだ）破棄
  // 5. ブロックが再生成されて ID/参照が変わっていれば、記録を新しいブロックへ付け替える
  useEffect(() => {
    const failed = failedPromptRef.current;
    if (!failed) return;
    if (failed.sessionId !== connection.sessionId) {
      updateFailedPrompt(null);
      return;
    }
    const snapshotBlocks = readCurrentBlocks();
    const currentMatch = [...snapshotBlocks]
      .reverse()
      .find((block) => matchesPaneUserBlock(block, failed.block));
    if (!currentMatch) {
      updateFailedPrompt(null);
      return;
    }
    const renderedMatch = [...blocks]
      .reverse()
      .find((block) => matchesPaneUserBlock(block, failed.block));
    if (!renderedMatch) return;
    if (renderedMatch.promptId) {
      updateFailedPrompt(null);
      return;
    }
    const renderedIndex = blocks.indexOf(renderedMatch);
    if (
      renderedIndex >= 0 &&
      blocks
        .slice(renderedIndex + 1)
        .some(
          (block) =>
            isDaemonRewindUserBlock(block) ||
            (block.kind === 'assistant' &&
              block.meta?.['source'] !== 'background_notification') ||
            block.kind === 'thought' ||
            block.kind === 'tool',
        )
    ) {
      updateFailedPrompt(null);
      return;
    }
    if (
      failed.messageId !== renderedMatch.id ||
      failed.block !== renderedMatch
    ) {
      updateFailedPrompt({
        ...failed,
        messageId: renderedMatch.id,
        block: renderedMatch,
      });
    }
  }, [blocks, connection.sessionId, readCurrentBlocks, updateFailedPrompt]);
  const reloadTranscript = useCallback(
    async (signal: AbortSignal) => {
      if (!connection.sessionId) return;
      await actions.reloadSession(signal);
    },
    [actions, connection.sessionId],
  );
  // 【補足】トランスクリプトのページング機能がある場合だけ、再読み込み（reloadSession）を提供する。
  const transcriptReloadSupported =
    connection.capabilities?.features.includes(
      SESSION_TRANSCRIPT_PAGINATION_FEATURE,
    ) === true;
  const editorRef = useRef<EditorHandle | null>(null);
  const transcriptViewportRef = useRef<MessageListHandle>(null);
  // 【補足】フォローアップ提案（次に送ると良さそうな入力の候補）。採用すると入力欄へ挿入する。
  const {
    followupState,
    onAcceptFollowup,
    onDismissFollowup,
    clear: clearFollowup,
  } = useDaemonFollowupSuggestion({
    onAccept: (suggestion) => {
      editorRef.current?.insertText(suggestion);
    },
  });

  const reportError = useCallback(
    (error: unknown, fallback: string) => {
      if (onError) onError(error, fallback);
      else console.error(fallback, error);
    },
    [onError],
  );
  const modelManagementPolicy = resolveModelManagement(modelManagement);
  const modelManagementRef = useRef(modelManagementPolicy);
  modelManagementRef.current = modelManagementPolicy;
  const onSlashCommandRef = useRef(onSlashCommand);
  onSlashCommandRef.current = onSlashCommand;
  // 【補足】サブスクリプションのログアウトコマンド処理。応答中・実行中プロンプトあり・ゴールゲートで
  // ブロック中は実行させず警告を出す。通知はトランスクリプトへローカルの status ブロックとして追加する。
  const {
    available: subscriptionAvailable,
    handleCommand: handleSubscriptionLogout,
  } = useSubscriptionLogout({
    t,
    onCommand: (text) =>
      invokeSlashCommandHandler(text, onSlashCommandRef.current, reportError),
    workspaceCwd: paneSettingsCwd,
    isBlocked: () =>
      streamingStateRef.current !== 'idle' ||
      sessionHasActivePromptRef.current ||
      isGoalGateBlocked({
        sessionId: connectionRef.current.sessionId,
        goalState: connectionRef.current.goalState,
      }),
    onBlocked: () => {
      onImageIngestionNotice?.('warning', t('queue.commandBlocked'));
      return false;
    },
    onNotice: (_kind, message) =>
      store.dispatch([
        {
          type: 'status',
          promptId: `local-command:${randomUUID()}`,
          text: message,
        },
      ]),
    onError: reportError,
  });
  // 【補足】トランスクリプトから「承認待ちの権限要求」を抽出し、通常のツール承認と
  // ask_user（モデルからユーザーへの質問）に振り分ける。プラン終了（exit plan）の承認なら、
  // ワークフロー表示用に有効な TODO 一覧も求める。
  const pendingApproval = useMemo(
    () => extractPendingPermission(blocks),
    [blocks],
  );
  const isAskUser = isAskUserPermission(pendingApproval);
  const pendingToolApproval =
    pendingApproval && !isAskUser ? pendingApproval : null;
  const pendingAskUserApproval =
    pendingApproval && isAskUser ? pendingApproval : null;
  const isExitPlanApproval = isExitPlanApprovalRequest(pendingToolApproval);
  const planTodos = useMemo(
    () =>
      sessionWorkflowEnabled && isExitPlanApproval
        ? getActiveTodosForPlanRevision(messages, pendingToolApproval?.todoPlan)
        : [],
    [isExitPlanApproval, messages, pendingToolApproval, sessionWorkflowEnabled],
  );
  // Tracked in a ref so an async approval-mode switch (handleSelectMode) reads
  // the approval current when setApprovalMode *resolves*, not a stale one
  // captured at click time — mirrors App's pendingApprovalRef.
  // ref で追跡するのは、非同期の承認モード切替（handleSelectMode）が、クリック時に捕まえた古い承認ではなく
  // setApprovalMode が *完了した時点* の承認を読めるようにするため。App の pendingApprovalRef と同じ方式。
  const pendingToolApprovalRef = useRef(pendingToolApproval);
  pendingToolApprovalRef.current = pendingToolApproval;
  const approvalActive =
    pendingToolApproval !== null || pendingAskUserApproval !== null;
  // 【補足】承認待ち状態を親（分割ビュー）へ通知する。親はタブやペイン枠に「承認待ち」を表示できる。
  useEffect(() => {
    const sessionId = connection.sessionId;
    if (!sessionId || !onApprovalChange) return;
    onApprovalChange(sessionId, approvalActive);
    return () => onApprovalChange(sessionId, false);
  }, [connection.sessionId, approvalActive, onApprovalChange]);
  // 【補足】音声入力の対象ワークスペースを決める。ペインのワークスペースと接続のワークスペースが
  // 一致している場合だけ有効（不一致ならどのワークスペースに音声を送るか曖昧なので無効）。
  const paneVoiceCwd =
    connection.sessionId &&
    connection.workspaceCwd &&
    (!workspaceCwd || workspaceCwd === connection.workspaceCwd)
      ? connection.workspaceCwd
      : undefined;
  const voiceTarget = useMemo(
    () =>
      resolveVoiceWorkspaceTarget({
        capabilities: workspace.capabilities,
        intendedCwd: paneVoiceCwd,
        sessionId: connection.sessionId,
        workspaces: voiceWorkspaces,
      }),
    [
      connection.sessionId,
      paneVoiceCwd,
      voiceWorkspaces,
      workspace.capabilities,
    ],
  );
  const voiceStatusRevision: VoiceStatusRevision = useMemo(
    () => ({
      user: voiceUserRevision,
      workspace: voiceTarget
        ? (voiceWorkspaceRevisions[voiceTarget.workspaceKey] ?? 0)
        : 0,
    }),
    [voiceTarget, voiceUserRevision, voiceWorkspaceRevisions],
  );
  const isResponding = streamingState !== 'idle';
  // 【補足】ターン（ユーザー発話 1 回分）ごとの成果物・ファイル変更・スケジュール済みタスクを集計し、
  // 各メッセージの下に「このターンの出力」として表示するためのデータを作る。
  const artifactsByTurn = useMemo(
    () =>
      getArtifactsByTurn(messages, artifacts, connection.workspaceCwd || ''),
    [messages, artifacts, connection.workspaceCwd],
  );
  const fileChangesByTurn = useWorkspaceFileChanges(
    messages,
    artifactsByTurn,
    connection.workspaceCwd ||
      connection.standaloneSession?.projectlessOutputDirectory ||
      '',
    connection.sessionId,
    connection.workspaceCwd && sessionSummary
      ? (sessionSummary.worktree?.path ?? connection.workspaceCwd)
      : connection.workspaceCwd
        ? undefined
        : null,
  );
  const scheduledTasksByTurn = useMemo(
    () => getScheduledTasksByTurn(messages),
    [messages],
  );
  const visibleTurnOutputKinds = useMemo(
    () => new Set<TurnOutputKind>(messageTurnOutputs ?? TURN_OUTPUT_KINDS),
    [messageTurnOutputs],
  );
  // 【補足】デーモンの機能フラグ（capabilities.features）で、応答中（mid-turn）の追加メッセージ
  // 操作・問い合わせ・即時送信・添付の注入がサポートされているかを判定する。古いデーモンとの互換のため。
  const canMutateMidTurn =
    connection.capabilities?.features.includes(
      'session_mid_turn_message_mutation',
    ) === true;
  const canQueryMidTurn =
    connection.capabilities?.features.includes(
      'session_mid_turn_message_query',
    ) === true;
  const canSendMidTurnNow =
    connection.capabilities?.features.includes('session_mid_turn_send_now') ===
    true;
  const canInjectMidTurnMedia =
    connection.capabilities?.features.includes('session_attachments') === true;
  // 【補足】応答中に入力されたプロンプトのキュー管理（hooks/useQueuedPrompts.ts）。
  // 応答完了後に順次送信したり、「今すぐ送る」で応答中に差し込んだり、編集・削除したりできる。
  // writeBlocked: 読み取り専用ペインやランタイム停止中はキューへの書き込みを禁止する。
  const {
    queuedPrompts,
    queuedTexts,
    enqueuePrompt,
    removeQueuedPrompt,
    insertQueuedPrompt,
    sendQueuedPromptNow,
    editQueuedPrompt,
    editLastQueuedPrompt,
    clearQueuedPrompts,
  } = useQueuedPrompts({
    getPromptDispatchError: (text) =>
      !modelManagementRef.current.allowAdd &&
      isModelSetupCommand(text, connectionRef.current.commands)
        ? t('settings.models.addDisabled')
        : undefined,
    connected: connection.status === 'connected',
    writeBlocked: readOnly || connection.runtimeStopped,
    runtimeStopped: connection.runtimeStopped,
    sessionId: connection.sessionId,
    workspaceCwd: connection.workspaceCwd,
    clientId: connection.clientId,
    canMutateMidTurn,
    canQueryMidTurn,
    canQueryPendingPrompts:
      connection.capabilities?.features.includes('session_prompt') === true,
    canInjectMidTurnMedia,
    workspaceFileActions: attachmentWorkspaceTarget?.actions,
    streamingState,
    sessionHasActivePrompt,
    sessionActions: actions,
    store,
    editorRef,
    reportError,
    t,
  });

  // Anchor the streaming timer to the turn's own start (the last user message's
  // timestamp) rather than letting StreamingStatus fall back to "now" — so a
  // pane opened mid-turn shows the real elapsed time, not a reset-to-zero clock.
  // ストリーミング中の経過時間タイマーを、StreamingStatus の既定である「現在時刻」ではなく、
  // そのターン自身の開始時刻（最後のユーザーメッセージのタイムスタンプ）に合わせる。これにより、
  // ターンの途中で開いたペインでも、ゼロから数え直した時計ではなく実際の経過時間を表示できる。
  // 【補足】優先順: このセッションのローカル送信開始時刻 → バックグラウンドターンの開始時刻 →
  // 最後のユーザーメッセージ（他エージェントへの送信は除く）の時刻。
  const activeTurnStartedAt = useMemo(() => {
    if (
      connection.localPrompt &&
      connection.localPrompt.sessionId === connection.sessionId
    ) {
      return connection.localPrompt.startedAt;
    }
    if (connection.backgroundTurn) return connection.backgroundTurn.startedAt;
    if (!isResponding) return undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message?.role === 'user' && !message.agentMessage?.sentTo) {
        return message.timestamp;
      }
    }
    return undefined;
  }, [
    messages,
    isResponding,
    connection.backgroundTurn,
    connection.localPrompt,
    connection.sessionId,
  ]);

  // 【補足】ゴール（/goal）の置換・編集・一時停止・再開・クリアをデーモンへ送る共通処理。
  // 1. セッション所有者ガードを取得し、操作番号を振ってビジーラッチを取る
  // 2. 最新のゴールを取得し、置換/編集なら開始時と同じゴールか確認（別ゴールに変わっていたらエラー）
  // 3. buildGoalControlRequest で期待リビジョン付きのリクエストを組み立てて送信
  // 4. 送信失敗時はゴール状態を取り直してから例外を再送出（表示を最新に保つ）
  // 5. finally で、自分がまだラッチの所有者なら解除する
  const controlGoal = useCallback(
    async (
      action: 'replace' | 'edit' | 'pause' | 'resume' | 'clear',
      objective?: string,
    ) => {
      const busyOwner = sessionOwnerGuard.capture();
      const busySessionId = connectionRef.current.sessionId;
      const expectedGoalId = connectionRef.current.goalState?.goal?.goalId;
      const opId = ++goalControlOpSeqRef.current;
      goalControlOwnerRef.current = { opId, sessionId: busySessionId };
      setGoalControlBusy(true);
      try {
        const snapshot = (await actions.getGoal()).snapshot;
        const goal = snapshot.goal;
        if (
          (action === 'replace' || action === 'edit') &&
          goal?.goalId !== expectedGoalId
        ) {
          throw new Error(t('goals.error.goalUnavailable'));
        }
        const request = buildGoalControlRequest(action, goal, objective, {
          emptyObjective: t('goals.error.emptyCondition'),
          goalUnavailable: t('goals.error.goalUnavailable'),
        });
        if (!busyOwner.isCurrent()) {
          throw new Error(t('goals.error.goalUnavailable'));
        }
        try {
          return await actions.controlGoal(request);
        } catch (error) {
          await actions.getGoal().catch(() => undefined);
          throw error;
        }
      } finally {
        // A newer operation (or a session change) owns the latch now; leave it
        // to whoever owns it rather than releasing it under them.
        // より新しい操作（またはセッション切替）が今はラッチを所有している。その所有者の下で
        // 勝手に解除せず、所有者に任せる。
        if (goalControlOwnerRef.current?.opId === opId) {
          goalControlOwnerRef.current = undefined;
          if (connectionRef.current.sessionId === busySessionId) {
            setGoalControlBusy(false);
          }
        }
      }
    },
    [actions, sessionOwnerGuard, t],
  );

  // 【補足】ゴールストリップのボタン（一時停止/再開/クリア）から呼ばれる、投げっぱなし版のゴール制御。
  const runGoalControl = useCallback(
    (action: 'pause' | 'resume' | 'clear') => {
      const owner = sessionOwnerGuard.capture();
      void controlGoal(action).catch((error: unknown) => {
        // A control dropped because the pane moved to another session is not a
        // failure the user needs to see — `handleGoalEditSave` and the main
        // composer swallow the same race.
        // ペインが別セッションへ移ったために破棄された制御は、ユーザーに見せる必要のある失敗ではない。
        // `handleGoalEditSave` やメインの入力欄も同じ競合を握りつぶしている。
        if (!owner.isCurrent()) return;
        reportError(error, t(`goals.error.${action}Failed`));
      });
    },
    [controlGoal, reportError, sessionOwnerGuard, t],
  );

  // 【補足】ゴール編集ダイアログの保存処理。成功で閉じ、失敗はダイアログ内にエラー表示する。
  const handleGoalEditSave = useCallback(
    (objective: string) => {
      const owner = sessionOwnerGuard.capture();
      setGoalEditError(null);
      void controlGoal('edit', objective)
        .then(() => {
          if (owner.isCurrent()) setGoalEditOpen(false);
        })
        .catch((error: unknown) => {
          if (!owner.isCurrent()) return;
          setGoalEditError(
            error instanceof Error ? error.message : String(error),
          );
          reportError(error, t('goals.error.editFailed'));
        });
    },
    [controlGoal, reportError, sessionOwnerGuard, t],
  );

  // 【補足】プランモード / 承認モードの状態:
  // - planPreparationRef: プラン準備中の操作（所有者ガード）。準備中は送信を受け付けない。
  // - executionMode: プランモード中は「プラン終了後に使う承認モード」、それ以外は現在のモード。
  // - modeControlsBusy / modeTransitionRef: モード切替の進行中状態。切替中は二重操作を防ぐ。
  const planPreparationRef = useRef<{ isCurrent: () => boolean } | null>(null);
  const planMode = connection.currentMode === 'plan';
  const executionMode = planMode
    ? (connection.planExecutionMode ?? 'default')
    : (connection.currentMode ?? 'default');
  const [modeControlsBusy, setModeControlsBusy] = useState(false);
  const modeTransitionRef = useRef<{
    owner: { isCurrent: () => boolean };
    requestId?: string;
    initialMode?: string;
    hadActiveTurn?: boolean;
  } | null>(null);
  const releaseModeTransition = useCallback(
    (transition: typeof modeTransitionRef.current) => {
      if (modeTransitionRef.current !== transition) return;
      modeTransitionRef.current = null;
      setModeControlsBusy(false);
    },
    [],
  );
  // 【補足】依存配列なしの useEffect（毎レンダー後に実行）。進行中のモード遷移を解除すべきか確認する:
  // 所有者が古くなった、またはプラン終了承認に紐付く遷移で「モードが変わった / 別の承認に替わった /
  // 実行中だったターンが終わった」場合に解除する。ターンが動いていれば hadActiveTurn を記録する。
  useEffect(() => {
    const transition = modeTransitionRef.current;
    if (!transition) return;
    const activeTurn = streamingState !== 'idle' || sessionHasActivePrompt;
    if (
      !transition.owner.isCurrent() ||
      (transition.requestId &&
        ((connection.currentMode !== 'plan' &&
          connection.currentMode !== transition.initialMode) ||
          (isExitPlanApprovalRequest(pendingToolApproval) &&
            pendingToolApproval?.id !== transition.requestId) ||
          (transition.hadActiveTurn && !activeTurn)))
    ) {
      releaseModeTransition(transition);
    } else if (activeTurn) {
      transition.hadActiveTurn = true;
    }
  });

  // 【補足】入力欄の承認モード（default / auto-edit / yolo など）とプランモードの ON/OFF を設定する。
  // 成功後、承認待ちのツール呼び出しがあり、新しいモードなら自動承認される種類（yolo なら全部、
  // auto-edit なら編集ツール）であれば、その場で「今回だけ許可」を送って承認待ちを解消する。
  // プラン終了承認やサブセッションの承認は対象外。戻り値は設定できたか。
  const setComposerMode = useCallback(
    async (modeId: string, enabled: boolean): Promise<boolean> => {
      if (modeTransitionRef.current?.owner.isCurrent()) return false;
      if (
        connection.loadingTranscript ||
        shouldBlockComposerSubmit({
          connectionStatus: connection.status,
          hasSession: Boolean(connection.sessionId),
        })
      )
        return false;
      if (!isDaemonApprovalMode(modeId) || modeId === 'plan') {
        reportError(
          new Error(`Unsupported execution approval mode: ${modeId}`),
          'Failed to set approval mode',
        );
        return false;
      }
      const owner = sessionOwnerGuard.capture();
      const transition = { owner };
      modeTransitionRef.current = transition;
      setModeControlsBusy(true);
      try {
        await actions.setApprovalMode(modeId, { planMode: enabled });
        if (!owner.isCurrent()) return false;
        const approval = pendingToolApprovalRef.current;
        if (
          !enabled &&
          approval &&
          !isExitPlanApprovalRequest(approval) &&
          !isNamedSubSessionApproval(approval) &&
          (modeId === 'yolo' ||
            (modeId === 'auto-edit' && approval.toolKind === 'edit'))
        ) {
          const allowOnce = approval.options.find(
            (option) => option.kind === 'allow_once',
          );
          if (allowOnce)
            void actions
              .submitPermission(approval.id, allowOnce.id)
              .catch((error: unknown) =>
                reportError(error, 'Failed to auto-approve tool call'),
              );
        }
        return true;
      } catch (error) {
        if (owner.isCurrent())
          reportError(error, 'Failed to set approval mode');
        return false;
      } finally {
        releaseModeTransition(transition);
      }
    },
    [
      actions,
      connection.loadingTranscript,
      connection.status,
      connection.sessionId,
      reportError,
      sessionOwnerGuard,
      releaseModeTransition,
    ],
  );

  // 【補足】入力欄の送信処理（このファイルの中心）。戻り値 true は「入力を消費した（入力欄をクリアしてよい）」、
  // false は「入力欄に残す」。主な流れ:
  // 1. 空入力・プラン準備中・トランスクリプト読み込み中・ランタイム停止中は送信しない
  // 2. サブスクリプションのログアウト → ホストのスラッシュコマンド → モデル追加コマンドの制限 を順に処理
  // 3. /plan コマンド: プランモードの切替、または本文付きならプランモードでそのプロンプトを送る
  // 4. /goal コマンド: ゴール状態を開く / 設定・編集・一時停止などをデーモンへ送る
  // 5. 通常のプロンプト: アイドルなら即送信（失敗時は再送用に記録）、応答中ならキューへ追加
  const handleSubmit = useCallback(
    (
      text: string,
      images?: PromptImage[],
      files?: PromptFile[],
      commitAccepted?: ComposerSubmitCommit,
      metadata?: ComposerSubmitMetadata,
    ): boolean => {
      let trimmed = text.trim();
      if (!trimmed && (images?.length ?? 0) === 0 && (files?.length ?? 0) === 0)
        return false;
      if (planPreparationRef.current?.isCurrent()) return false;
      if (connectionRef.current.loadingTranscript) return false;
      // Same fence as App's composer: a stopped runtime keeps the draft in
      // the composer (the pane banner offers Resume); a submit here would
      // only race the dead runtime. The parked state retains sessionId, so
      // shouldBlockComposerSubmit alone cannot catch it.
      // App の入力欄と同じ防壁: ランタイムが停止している時は下書きを入力欄に残す（ペインのバナーが
      // 「再開」を提示する）。ここで送信しても停止したランタイムと競合するだけ。停止（parked）状態でも
      // sessionId は保持されているので、shouldBlockComposerSubmit だけでは検出できない。
      if (connectionRef.current.runtimeStopped) {
        onImageIngestionNotice?.('warning', t('capacityChoice.stopped'));
        return false;
      }
      transcriptViewportRef.current?.scrollToBottom();
      // Account commands must pass login and model checks before host overrides.
      // アカウント系コマンドは、ホストによる上書き処理より前に、ログインとモデルのチェックを通す必要がある。
      const subscriptionHandled = handleSubscriptionLogout(text);
      if (subscriptionHandled !== undefined) return subscriptionHandled;
      if (
        trimmed &&
        invokeSlashCommandHandler(text, onSlashCommandRef.current, reportError)
      ) {
        return true;
      }
      // Only when the host declines does the policy consume a model-setup
      // command — below the runtimeStopped fence so a stopped runtime keeps
      // the draft instead of toasting, and ahead of any daemon dispatch.
      // ホストが処理しなかった場合に限り、ポリシーがモデル設定コマンドを消費する。この位置は
      // runtimeStopped の防壁より後（停止中はトースト通知せず下書きを残すため）で、かつデーモンへの
      // 送信より前にある。
      if (
        !modelManagementRef.current.allowAdd &&
        isModelSetupCommand(text, connectionRef.current.commands)
      ) {
        onImageIngestionNotice?.('warning', t('settings.models.addDisabled'));
        return true;
      }
      // 【補足】/plan [本文] を解析する。本文なしならプランモードの切替だけ、本文ありなら
      // プランモードを有効にしてその本文をプロンプトとして送る（応答中は受け付けない）。
      const planCommand = trimmed.match(/^\/plan(?:\s+(.*))?$/is);
      const planOperation = planCommand
        ? parsePlanCommand(planCommand[1] ?? '', planMode)
        : undefined;
      if (planOperation) {
        if (modeTransitionRef.current?.owner.isCurrent()) {
          reportError(
            new Error(t('mode.changePending')),
            t('local.approvalMode'),
          );
          return false;
        }
        if (
          connection.loadingTranscript ||
          shouldBlockComposerSubmit({
            connectionStatus: connection.status,
            hasSession: Boolean(connection.sessionId),
          })
        )
          return false;
        if (!planOperation.prompt) {
          void setComposerMode(executionMode, planOperation.enabled);
          return true;
        }
        if (
          streamingStateRef.current !== 'idle' ||
          sessionHasActivePromptRef.current
        )
          return false;
        trimmed = planOperation.prompt;
        if (
          !modelManagementRef.current.allowAdd &&
          isModelSetupCommand(trimmed, connectionRef.current.commands)
        ) {
          onImageIngestionNotice?.('warning', t('settings.models.addDisabled'));
          return true;
        }
      }
      if (!planOperation && /^\/goal(?:\s|$)/i.test(trimmed)) {
        // The same guard App.tsx applies before any slash handling: a control
        // that cannot reach the daemon must leave the text in the composer
        // instead of consuming it, appending a transcript entry, and failing
        // later at `requireSessionForAction` with only a toast.
        // App.tsx がスラッシュコマンド処理の前に掛けるのと同じガード。デーモンに届かない制御は、
        // 入力を消費してトランスクリプトに項目を追加した挙句、後で `requireSessionForAction` で
        // トースト通知だけ出して失敗する、ということにならないよう、テキストを入力欄に残さなければならない。
        if (
          shouldBlockComposerSubmit({
            connectionStatus: connection.status,
            hasSession: Boolean(connection.sessionId),
          })
        ) {
          return false;
        }
        if (
          (images?.length ?? 0) > 0 ||
          (files?.length ?? 0) > 0 ||
          (metadata?.inputAnnotations?.length ?? 0) > 0
        ) {
          const message = t('goals.error.attachmentsUnsupported');
          reportError(new Error(message), message);
          return false;
        }
        const operation = parseWebShellGoalCommand(trimmed);
        if (operation.kind === 'status') {
          // A pane without a Goals surface (the side-task pane passes no
          // handler) would otherwise consume the text and open nothing.
          // ゴール画面を持たないペイン（サイドタスクのペインはハンドラーを渡さない）では、
          // こうしないとテキストを消費したのに何も開かない、ということになる。
          if (!onOpenGoals) {
            reportError(
              new Error(t('goals.error.goalsUnavailable')),
              t('goals.error.goalsUnavailable'),
            );
            return false;
          }
          onOpenGoals();
          return true;
        }
        if (operation.kind === 'error') {
          const message = t('goals.error.requiresObjective', {
            keyword: operation.keyword,
          });
          reportError(new Error(message), message);
          return false;
        }
        // 【補足】/goal 操作はトランスクリプトにローカルのユーザーメッセージとして記録してから、
        // 非同期でデーモンへ送る（結果を待たずに入力を消費する）。
        const action = operation.kind === 'set' ? 'replace' : operation.kind;
        const objective =
          operation.kind === 'set' || operation.kind === 'edit'
            ? operation.objective
            : undefined;
        store.appendLocalUserMessage(text, undefined, {
          localCommandId: `local-command:${randomUUID()}`,
        });
        void controlGoal(action, objective).catch((error: unknown) => {
          reportError(error, `Failed to ${operation.kind} /goal`);
        });
        return true;
      }
      if (
        shouldBlockComposerSubmit({
          connectionStatus: connection.status,
          hasSession: Boolean(connection.sessionId),
        })
      ) {
        return false;
      }
      const inputAnnotations = metadata?.inputAnnotations;
      const notifyFirstPromptAdmitted = () => {
        if (
          trimmed &&
          !firstPromptAdmittedRef.current &&
          onFirstPromptAdmitted
        ) {
          firstPromptAdmittedRef.current = true;
          onFirstPromptAdmitted(trimmed);
        }
      };
      // 【補足】ゴール実行中（ゴールゲートが閉じている）はスラッシュコマンドを送らせない。
      const commandBlockedByGoal =
        text.trim().startsWith('/') &&
        isGoalGateBlocked({
          sessionId: connection.sessionId,
          goalState: connection.goalState,
        });
      if (commandBlockedByGoal) return false;
      if (
        streamingStateRef.current === 'idle' &&
        !sessionHasActivePromptRef.current
      ) {
        // 【補足】アイドル時の即時送信。冪等キー（idempotencyKey）を発行しておき、通信が途切れて
        // 受理されたか不明な場合も同じキーで再送できるようにする（サーバー側で重複送信を排除する）。
        // admissionStarted / admitted はサーバーへの受付開始・受理完了のフラグ。
        const admissionOwner = admissionOwnerRef.current;
        const submissionIdempotencyKey = createPromptIdempotencyKey();
        let admissionStarted = false;
        let admitted = false;
        const submit = () => {
          if (
            !modelManagementRef.current.allowAdd &&
            isModelSetupCommand(trimmed, connectionRef.current.commands)
          ) {
            onImageIngestionNotice?.(
              'warning',
              t('settings.models.addDisabled'),
            );
            return;
          }
          // 【補足】送信前の最新ユーザーブロックを覚えておき、送信後に新しく追加された
          // ユーザーブロック（＝今回のメッセージ）を captureAppendedUserBlock で特定する。
          // 特定できた最初の時点で入力欄の確定（commitAccepted）とフォローアップ提案の消去を行う。
          const previousUserBlock = getLatestPaneUserBlock(readCurrentBlocks());
          let capturedUserBlock: DaemonTranscriptBlock | undefined;
          let composerCommitted = false;
          const captureAppendedUserBlock = () => {
            if (capturedUserBlock) return capturedUserBlock;
            const latest = getLatestPaneUserBlock(readCurrentBlocks());
            if (latest && latest !== previousUserBlock) {
              capturedUserBlock = latest;
              if (!composerCommitted) {
                composerCommitted = true;
                clearFollowup();
                commitAccepted?.();
              }
            }
            return capturedUserBlock;
          };
          // 【補足】sendPrompt の流れ: 楽観的にユーザーメッセージを追加 → サーバーへ受付開始
          // （onAdmissionStarted）→ 受理（onAdmitted）。受理時はセッションカタログへ通知し、
          // 最初のプロンプトならホストへ知らせ（タイトル生成等）、入力欄を確定する。
          // 失敗時（catch）:
          // - 受付開始後に受理が確認できず、明確な拒否でもない → 'uncertain'（届いたか不明）として警告
          // - それ以外 → 'failed' としてエラー報告
          // どちらも未受理なら、再送できるよう失敗プロンプトとして記録する。
          // admissionOwnerRef が変わっていたら（セッション切替後）何もしない。
          const result = actions
            .sendPrompt(trimmed, {
              submittedPrompt: text,
              idempotencyKey: submissionIdempotencyKey,
              ...(images && images.length ? { images } : {}),
              ...(files && files.length ? { files } : {}),
              ...(inputAnnotations ? { inputAnnotations } : {}),
              onAdmissionStarted: () => {
                admissionStarted = true;
              },
              onAdmitted: () => {
                if (admissionOwnerRef.current !== admissionOwner) return;
                if (connection.sessionId && catalogOwnerCwd) {
                  sessionCatalogController.promptAdmitted(
                    catalogOwnerCwd,
                    connection.sessionId,
                  );
                }
                admitted = true;
                notifyFirstPromptAdmitted();
                clearFollowup();
                if (!composerCommitted) {
                  composerCommitted = true;
                  commitAccepted?.();
                }
              },
            })
            .catch((error: unknown) => {
              if (admissionOwnerRef.current !== admissionOwner) return;
              const definitelyRejected =
                isDefinitelyRejectedPromptAdmission(error);
              const admissionUncertain =
                !admitted && admissionStarted && !definitelyRejected;
              const failedBlock = captureAppendedUserBlock();
              if (!admitted && failedBlock) {
                updateFailedPrompt({
                  owner: admissionOwner,
                  sessionId: connectionRef.current.sessionId,
                  messageId: failedBlock.id,
                  block: failedBlock,
                  text: trimmed,
                  submittedPrompt: text,
                  images: images ? [...images] : undefined,
                  files: files ? [...files] : undefined,
                  inputAnnotations: inputAnnotations
                    ? [...inputAnnotations]
                    : undefined,
                  idempotencyKey: submissionIdempotencyKey,
                  reason: admissionUncertain ? 'uncertain' : 'failed',
                });
              }
              if (admissionUncertain) {
                if (catalogOwnerCwd) {
                  sessionCatalogController.promptAdmissionUncertain(
                    catalogOwnerCwd,
                  );
                }
                onImageIngestionNotice?.(
                  'warning',
                  t('userMessage.deliveryUncertain'),
                );
                console.warn(
                  '[ChatPane] prompt admission outcome is unknown',
                  error,
                );
                return;
              }
              reportError(error, 'Failed to send prompt');
            });
          captureAppendedUserBlock();
          return result;
        };
        // 【補足】/plan 本文付きの場合は、先にプランモードを有効化し、その完了後に状態を再確認
        // （同じセッション・未停止・アイドル・ゴールゲート非ブロック）してから送信する。
        // 戻り値 false は「入力欄はまだクリアしない」（受理時に commitAccepted で確定する）。
        if (planOperation) {
          const owner = sessionOwnerGuard.capture();
          planPreparationRef.current = owner;
          void setComposerMode(executionMode, planOperation.enabled).then(
            (applied) => {
              if (planPreparationRef.current === owner)
                planPreparationRef.current = null;
              const current = connectionRef.current;
              if (
                !applied ||
                !owner.isCurrent() ||
                current.runtimeStopped ||
                current.loadingTranscript ||
                shouldBlockComposerSubmit({
                  connectionStatus: current.status,
                  hasSession: Boolean(current.sessionId),
                }) ||
                streamingStateRef.current !== 'idle' ||
                sessionHasActivePromptRef.current ||
                isGoalGateBlocked({
                  sessionId: current.sessionId,
                  goalState: current.goalState,
                })
              )
                return;
              void submit();
            },
          );
        } else {
          void submit();
        }
        return false;
      }
      // 【補足】応答中ならキューに積む。本文が空（添付のみ）の場合は、受理通知（初回プロンプト通知）を付けない。
      const queued =
        !trimmed && !inputAnnotations
          ? enqueuePrompt(
              trimmed,
              images,
              files,
              undefined,
              undefined,
              undefined,
              text,
            )
          : enqueuePrompt(
              trimmed,
              images,
              files,
              undefined,
              inputAnnotations,
              notifyFirstPromptAdmitted,
              text,
            );
      if (queued !== false && catalogOwnerCwd) {
        sessionCatalogController.invalidateWorkspace(catalogOwnerCwd);
      }
      return queued;
    },
    [
      actions,
      executionMode,
      planMode,
      setComposerMode,
      sessionOwnerGuard,
      catalogOwnerCwd,
      clearFollowup,
      connection.goalState,
      connection.loadingTranscript,
      connection.sessionId,
      connection.status,
      controlGoal,
      handleSubscriptionLogout,
      enqueuePrompt,
      onFirstPromptAdmitted,
      onImageIngestionNotice,
      onOpenGoals,
      readCurrentBlocks,
      reportError,
      sessionCatalogController,
      store,
      t,
      updateFailedPrompt,
    ],
  );

  // 【補足】失敗したプロンプトの再送。記録済みの内容と同じ冪等キーで送り直す。
  // optimisticUserMessage: false / bindBlockId で、新しいユーザーメッセージを追加せず既存のメッセージに
  // 紐付ける。再び失敗した場合は reason を更新して記録し直す。
  const handleFailedPromptRetry = useCallback(() => {
    if (
      streamingStateRef.current !== 'idle' ||
      sessionHasActivePromptRef.current
    ) {
      return;
    }
    const failed = failedPromptRef.current;
    if (!failed || failed.sessionId !== connectionRef.current.sessionId) {
      updateFailedPrompt(null);
      return;
    }
    const retryOwner = failed.owner;
    if (admissionOwnerRef.current !== retryOwner) {
      updateFailedPrompt(null);
      return;
    }
    updateFailedPrompt(null);
    let admissionStarted = false;
    let admitted = false;
    void actions
      .sendPrompt(failed.text, {
        submittedPrompt: failed.submittedPrompt ?? failed.text,
        optimisticUserMessage: false,
        bindBlockId: failed.messageId,
        idempotencyKey: failed.idempotencyKey,
        ...(failed.images?.length ? { images: failed.images } : {}),
        ...(failed.files?.length ? { files: failed.files } : {}),
        ...(failed.inputAnnotations?.length
          ? { inputAnnotations: failed.inputAnnotations }
          : {}),
        onAdmissionStarted: () => {
          admissionStarted = true;
        },
        onAdmitted: () => {
          if (admissionOwnerRef.current !== retryOwner) return;
          admitted = true;
          if (connectionRef.current.sessionId && catalogOwnerCwd) {
            sessionCatalogController.promptAdmitted(
              catalogOwnerCwd,
              connectionRef.current.sessionId,
            );
          }
        },
      })
      .catch((error: unknown) => {
        if (admissionOwnerRef.current !== retryOwner) return;
        const definitelyRejected = isDefinitelyRejectedPromptAdmission(error);
        const admissionUncertain =
          !admitted && admissionStarted && !definitelyRejected;
        if (!admitted) {
          updateFailedPrompt({
            ...failed,
            reason: admissionUncertain ? 'uncertain' : 'failed',
          });
        }
        if (admissionUncertain) {
          if (catalogOwnerCwd) {
            sessionCatalogController.promptAdmissionUncertain(catalogOwnerCwd);
          }
          onImageIngestionNotice?.(
            'warning',
            t('userMessage.deliveryUncertain'),
          );
          console.warn(
            '[ChatPane] prompt retry admission outcome is unknown',
            error,
          );
          return;
        }
        reportError(error, 'Failed to send prompt');
      });
  }, [
    actions,
    catalogOwnerCwd,
    onImageIngestionNotice,
    reportError,
    sessionCatalogController,
    t,
    updateFailedPrompt,
  ]);

  // 【補足】画面上で「送信失敗」表示を付けるべきユーザーメッセージのブロック。
  const visibleFailedPromptBlock = useMemo(() => {
    if (!failedPrompt || failedPrompt.sessionId !== connection.sessionId) {
      return undefined;
    }
    return [...blocks]
      .reverse()
      .find((block) => matchesPaneUserBlock(block, failedPrompt.block));
  }, [blocks, connection.sessionId, failedPrompt]);

  // Carries host-specific diagnostics across ChatSurface's generic approval
  // and stop failure sinks in FIFO settlement order so concurrent attempts
  // preserve exact 1:1 cause pairing without double-reporting.
  // ChatSurface の汎用的な「承認失敗」「停止失敗」の報告口を通して、ホスト固有の診断情報を
  // 確定順（FIFO）に受け渡す。これにより、並行した試行でも原因との 1 対 1 の対応を正確に保ち、
  // 二重報告もしない。
  // 【補足】submitPanePermission などがここに詳細なエラーを push し、ChatSurface が汎用メッセージで
  // onError を呼んだ時に handleSurfaceError が先頭から取り出して、詳細な方を報告する。
  const pendingSurfaceFailuresRef = useRef<{
    permission: Array<{ error: unknown; fallback: string }>;
    cancel: Array<{ error: unknown; fallback: string }>;
  }>({ permission: [], cancel: [] });
  useEffect(() => {
    pendingSurfaceFailuresRef.current.permission = [];
    pendingSurfaceFailuresRef.current.cancel = [];
  }, [connection.sessionId]);

  // 【補足】ChatSurface からのエラー通知。承認失敗/停止失敗の汎用メッセージなら、対応するキューから
  // 詳細なエラーを 1 件取り出して報告し、それ以外はそのまま報告する。
  const handleSurfaceError = useCallback(
    (error: unknown, fallback: string) => {
      const bucket =
        fallback === t('chat.approvalNotAccepted') ||
        fallback === t('askUser.submitFailed')
          ? pendingSurfaceFailuresRef.current.permission
          : fallback === t('chat.stopNotConfirmed')
            ? pendingSurfaceFailuresRef.current.cancel
            : undefined;
      const pending = bucket?.shift();
      if (pending) {
        reportError(pending.error, pending.fallback);
        return;
      }
      reportError(error, fallback);
    },
    [reportError, t],
  );

  // 【補足】承認ダイアログでの選択をデーモンへ送る。戻り値 Admission は
  // 'accepted'（受理）/ 'rejected'（拒否・適用されず）/ 'unknown'（通信エラー等で不明）。
  // プラン終了（exit plan）承認の場合は、承認後にモードが切り替わるまでモード遷移として追跡し、
  // 現在のプラン後実行モードを期待値として送る（その間に別の操作でモードが変わっていたら競合として扱われる）。
  const submitPanePermission = useCallback(
    async (id: string, selectedOption: string): Promise<Admission> => {
      const request = pendingToolApprovalRef.current;
      const isPlan = request?.id === id && isExitPlanApprovalRequest(request);
      if (isPlan && modeTransitionRef.current?.owner.isCurrent()) {
        pendingSurfaceFailuresRef.current.permission.push({
          error: new Error(t('mode.changePending')),
          fallback: 'Failed to submit permission choice',
        });
        return 'rejected';
      }
      const owner = sessionOwnerGuard.capture();
      const option = request?.options.find(
        (entry) => entry.id === selectedOption,
      );
      const approvesPlan =
        isPlan &&
        (option?.kind === 'allow_once' || option?.kind === 'allow_always');
      const transition = isPlan
        ? {
            owner,
            ...(approvesPlan
              ? {
                  requestId: id,
                  initialMode: connectionRef.current.currentMode,
                  hadActiveTurn:
                    streamingStateRef.current !== 'idle' ||
                    sessionHasActivePromptRef.current,
                }
              : {}),
          }
        : null;
      if (transition) {
        modeTransitionRef.current = transition;
        setModeControlsBusy(true);
      }
      try {
        const applied =
          approvesPlan && connection.planExecutionMode !== undefined
            ? await actions.respondToPermission(id, {
                outcome: { outcome: 'selected', optionId: selectedOption },
                expectedPlanExecutionMode: connection.planExecutionMode,
              })
            : await actions.submitPermission(id, selectedOption);
        if (transition && (!approvesPlan || !applied)) {
          releaseModeTransition(transition);
        }
        return applied ? 'accepted' : 'rejected';
      } catch (error) {
        if (transition) releaseModeTransition(transition);
        if (owner.isCurrent()) {
          pendingSurfaceFailuresRef.current.permission.push({
            error,
            fallback: 'Failed to submit permission choice',
          });
        }
        return 'unknown';
      }
    },
    [
      actions,
      sessionOwnerGuard,
      releaseModeTransition,
      connection.planExecutionMode,
      t,
    ],
  );

  // 【補足】実行中プロンプトの停止（キャンセル）。失敗時は詳細エラーを cancel キューへ積む。
  const cancelPanePrompt = useCallback(async (): Promise<Admission> => {
    const owner = sessionOwnerGuard.capture();
    try {
      await actions.cancel();
      return 'accepted';
    } catch (error) {
      if (owner.isCurrent()) {
        pendingSurfaceFailuresRef.current.cancel.push({
          error,
          fallback: 'Failed to cancel request',
        });
      }
      return 'unknown';
    }
  }, [actions, sessionOwnerGuard]);

  // 【補足】ChatSurface（chat-core/contract.ts の汎用インターフェース）向けに、承認待ち・質問待ちを
  // 配列形式へ変換し、useDaemonChatControllerFromState でデーモン固有の状態から汎用コントローラーを作る。
  // pendingSignature は「どの承認/質問が出ているか」を表す文字列で、変化検知に使われる。
  const pendingApprovals = useMemo<readonly PendingApproval[]>(
    () =>
      pendingToolApproval
        ? [
            {
              id: pendingToolApproval.id,
              status: 'pending',
              request: pendingToolApproval,
            },
          ]
        : [],
    [pendingToolApproval],
  );
  const pendingQuestions = useMemo<readonly PendingQuestion[]>(
    () =>
      pendingAskUserApproval
        ? [{ id: pendingAskUserApproval.id, request: pendingAskUserApproval }]
        : [],
    [pendingAskUserApproval],
  );
  const pendingSignature = pendingToolApproval
    ? `a:${pendingToolApproval.id}`
    : pendingAskUserApproval
      ? `q:${pendingAskUserApproval.id}`
      : '';
  const surfaceController = useDaemonChatControllerFromState({
    connection,
    actions,
    transcriptHistory,
    messages,
    pendingApprovals,
    pendingQuestions,
    pendingSignature,
    transcriptState: connection.loadingTranscript ? 'loading' : 'ready',
    responding: isResponding,
    cancelPrompt: cancelPanePrompt,
    submitPermission: submitPanePermission,
  });

  // 【補足】右パネル（成果物・差分レビュー・画像・添付など）を開く要求に、発生元セッション ID を付ける。
  // レビュー（review）の場合は、フィルター前の全ファイル変更も添えて渡す。
  const reviewSourceRef = useRef({ messages, artifactsByTurn });
  reviewSourceRef.current = { messages, artifactsByTurn };
  const handleRightPanelOpen = useCallback(
    (request: TurnOutputOpenRequest) => {
      if (!onRightPanelOpen) return;
      const source = reviewSourceRef.current;
      onRightPanelOpen({
        ...request,
        ...(request.kind === 'review'
          ? {
              unfilteredChanges:
                getFileChangesByTurn(
                  source.messages,
                  source.artifactsByTurn,
                  connection.workspaceCwd ||
                    connection.standaloneSession?.projectlessOutputDirectory ||
                    '',
                ).get(request.turnId) ?? request.changes,
            }
          : {}),
        sourceSessionId: connection.sessionId,
      });
    },
    [
      connection.sessionId,
      connection.workspaceCwd,
      connection.standaloneSession?.projectlessOutputDirectory,
      onRightPanelOpen,
    ],
  );
  const paneWorkspaceCwd = workspaceCwd ?? connection.workspaceCwd;
  const modelPickerScope = useMemo(
    () => ({
      sessionId: connection.sessionId,
      workspaceCwd: paneWorkspaceCwd,
      daemonBaseUrl: workspace.baseUrl,
    }),
    [connection.sessionId, paneWorkspaceCwd, workspace.baseUrl],
  );
  const previewSessionIdRef = useRef(connection.sessionId);
  previewSessionIdRef.current = connection.sessionId;

  const handleImagePreview = useCallback(
    (
      src: string,
      alt?: string,
      source?: { kind: 'attachment'; attachmentId: string },
    ) => {
      if (!connection.sessionId) return;
      handleRightPanelOpen({
        id: 'image',
        kind: 'image',
        title: t('turnOutputs.imagePreview'),
        turnId: connection.sessionId,
        src,
        ...(alt ? { alt } : {}),
        ...(source ? { attachmentId: source.attachmentId } : {}),
      });
    },
    [connection.sessionId, handleRightPanelOpen, t],
  );
  // 【補足】添付ファイルのプレビュー。内容（text / data）がまだ無ければデーモンから readAttachment で
  // 取得し、Base64 を Blob に変換してから右パネルで開く。取得中にセッションが変わったら破棄する。
  const handleAttachmentPreview = useCallback(
    (file: AttachmentPreviewRequest) => {
      const sessionId = connection.sessionId;
      if (!sessionId) return;
      const open = (resolvedFile: AttachmentPreviewRequest) =>
        handleRightPanelOpen({
          id: `attachment:${resolvedFile.attachmentId ?? resolvedFile.workspacePath ?? resolvedFile.name}`,
          kind: 'attachment',
          title: resolvedFile.name,
          turnId: sessionId,
          ...(resolvedFile.mimeType ? { mimeType: resolvedFile.mimeType } : {}),
          ...(resolvedFile.data ? { data: resolvedFile.data } : {}),
          ...(resolvedFile.text !== undefined
            ? { text: resolvedFile.text }
            : {}),
          ...(resolvedFile.attachmentId
            ? { attachmentId: resolvedFile.attachmentId }
            : {}),
          ...(paneWorkspaceCwd ? { workspaceCwd: paneWorkspaceCwd } : {}),
          ...(resolvedFile.workspacePath
            ? { workspacePath: resolvedFile.workspacePath }
            : {}),
        });
      if (
        file.attachmentId &&
        file.text === undefined &&
        file.data === undefined
      ) {
        void actions
          .readAttachment(file.attachmentId)
          .then((attachment) => {
            if (previewSessionIdRef.current !== sessionId) return;
            open({
              ...file,
              data: base64ToBlob(attachment.data, attachment.mimeType),
              mimeType: attachment.mimeType,
            });
          })
          .catch((error: unknown) => {
            if (previewSessionIdRef.current !== sessionId) return;
            reportError(error, 'Failed to preview attachment');
          });
        return;
      }
      open(file);
    },
    [
      actions,
      connection.sessionId,
      handleRightPanelOpen,
      paneWorkspaceCwd,
      reportError,
    ],
  );

  // Composer wiring, all scoped to THIS pane's own DaemonSession context. The
  // slash menu lists the session's daemon commands — they run server-side when
  // submitted (via sendPrompt), so e.g. `/clear` clears this pane's session, not
  // the outer one. The approval-mode and model pickers likewise drive this
  // session's own actions; the SDK reflects the change back on `connection`.
  // 入力欄の配線。すべてこのペイン自身の DaemonSession コンテキストに閉じている。スラッシュメニューには
  // セッションのデーモンコマンドが並び、送信時に（sendPrompt 経由で）サーバー側で実行される。そのため例えば
  // `/clear` は外側のセッションではなく、このペインのセッションをクリアする。承認モードやモデルの選択も
  // 同様にこのセッション自身の操作を呼び、SDK がその変更を `connection` に反映して返す。
  // 【補足】コマンド一覧の組み立て: デーモンのコマンドとローカルコマンドをマージ → 組み込み説明を翻訳 →
  // サブスクリプション無効時は logout/upgrade を除外 → モデル追加禁止時はモデル設定コマンドを除外 →
  // スキル由来のコマンドは「skill」カテゴリとして説明を差し替える。
  const commands = useMemo(() => {
    return localizeBuiltinDescriptions(
      mergeCommands(
        connection.commands ?? [],
        getLocalCommands(t, { subscriptionAvailable }),
      ),
      t,
    )
      .filter(
        (command) =>
          subscriptionAvailable ||
          !['logout', 'upgrade'].includes(command.name) ||
          Boolean(command.source && command.source !== 'builtin-command'),
      )
      .filter(
        (command) =>
          modelManagementPolicy.allowAdd ||
          !isModelSetupCommand(`/${command.name}`, connection.commands),
      )
      .map((command) => {
        const skillKey = skillDescriptionKey(command.name);
        if (!skillKey) return command;
        return {
          ...command,
          displayCategory: 'skill' as const,
          description: t(skillKey),
        };
      });
  }, [
    connection.commands,
    modelManagementPolicy.allowAdd,
    subscriptionAvailable,
    t,
  ]);
  // 【補足】スキル一覧（名前順）。説明や引数ヒントは同名のコマンドから引く。
  const skills = useMemo(() => {
    const commandsByName = new Map(
      commands.map((command) => [command.name.toLowerCase(), command]),
    );
    return (connection.skills ?? [])
      .map((name) => {
        const command = commandsByName.get(name.toLowerCase());
        return {
          name,
          description: command?.description ?? '',
          ...(command?.argumentHint
            ? { argumentHint: command.argumentHint }
            : {}),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [commands, connection.skills]);
  const contextUsageAvailable = !shouldBlockComposerSubmit({
    connectionStatus: connection.status,
    hasSession: Boolean(connection.sessionId),
  });
  // 【補足】/context 相当: コンテキスト使用量を取得し、トランスクリプトにローカルコマンドの結果
  // （status ブロック + 使用量データ）として表示する。アイドル時は「/context」をユーザーメッセージとしても追加する。
  const handleShowContextUsage = useCallback(() => {
    if (!contextUsageAvailable) {
      return;
    }
    const owner = sessionOwnerGuard.capture();
    const localCommandId = `local-command:${randomUUID()}`;
    beginLocalCommand(store, localCommandId);
    if (streamingStateRef.current === 'idle') {
      store.appendLocalUserMessage('/context', undefined, { localCommandId });
    }
    actions
      .getContextUsage({ detail: false })
      .finally(() => finishLocalCommand(store, localCommandId))
      .then((result) => {
        if (!owner.isCurrent()) return;
        store.dispatch([
          {
            type: 'status',
            promptId: localCommandId,
            text: t('contextUsage.title'),
            data: createContextUsageMessageData(result),
            clearActiveText: false,
          },
        ]);
      })
      .catch((error: unknown) => {
        if (!owner.isCurrent()) return;
        reportError(error, 'Failed to load context usage');
      });
  }, [
    actions,
    contextUsageAvailable,
    reportError,
    sessionOwnerGuard,
    store,
    t,
  ]);
  // 【補足】入力欄のモデル選択に表示するモデル一覧（非表示モデルを除外し、表示名を整える）。
  const availableModels = useMemo(
    () =>
      (connection.models ?? []).filter(isVisibleComposerModel).map((model) => ({
        id: model.id,
        label: getModelDisplayName(model.label || model.id),
      })),
    [connection.models],
  );
  // 【補足】承認モード選択。このペインで提供していないモードが指定されたらエラーにする。
  // プランモードの ON/OFF は維持したまま実行モードだけ切り替える。
  const handleSelectMode = useCallback(
    (modeId: string) => {
      if (
        isDaemonApprovalMode(modeId) &&
        modeId !== 'plan' &&
        !availableApprovalModes.some((mode) => mode === modeId)
      ) {
        reportError(
          new Error(`Approval mode not offered here: ${modeId}`),
          'Failed to set approval mode',
        );
        return;
      }
      void setComposerMode(modeId, planMode);
    },
    [availableApprovalModes, setComposerMode, planMode, reportError],
  );
  // 【補足】承認モードを次のモードへ順番に切り替える（入力欄のモード切替操作から呼ばれる）。
  const handleCycleMode = useCallback(() => {
    const next = nextApprovalMode(availableApprovalModes, executionMode);
    if (next) handleSelectMode(next);
  }, [availableApprovalModes, executionMode, handleSelectMode]);
  const handleTogglePlan = useCallback(() => {
    void setComposerMode(executionMode, !planMode);
  }, [setComposerMode, executionMode, planMode]);
  const handleSelectModel = useCallback(
    (modelId: string) => {
      actions
        .setModel(modelId)
        .catch((error: unknown) =>
          reportError(error, 'Failed to switch model'),
        );
    },
    [actions, reportError],
  );
  // 【補足】ワークフローモードの ON/OFF。トランスクリプト読み込み中・追いつき中は受け付けない。
  const handleWorkflowModeChange = useCallback(
    (requested: boolean) => {
      if (connection.loadingTranscript || connection.catchingUp) return;
      const owner = sessionOwnerGuard.capture();
      void actions.setWorkflowMode(requested).catch((error: unknown) => {
        if (owner.isCurrent())
          reportError(error, getWorkflowModeMessages(language).updateFailed);
      });
    },
    [
      actions,
      connection.loadingTranscript,
      connection.catchingUp,
      sessionOwnerGuard,
      reportError,
      language,
    ],
  );
  // 【補足】推論の強さ（reasoning effort）の設定。スタンドアロンセッション以外では設定を永続化する。
  const handleSelectReasoningEffort = useCallback(
    (value: ReasoningSelection) =>
      actions
        .setReasoningEffort(value, {
          persist: connection.sessionContext?.kind !== 'standalone',
        })
        .catch((error: unknown) =>
          reportError(error, t('reasoning.updateFailed')),
        ),
    [actions, connection.sessionContext?.kind, reportError, t],
  );

  const headerLabel =
    title || connection.displayName || connection.sessionId?.slice(0, 8) || '';
  const sessionStamp = sessionSummary?.updatedAt || sessionSummary?.createdAt;

  // Multi-workspace-ness comes from the shared workspace provider (the
  // pane's own session connection may not carry it).
  // 複数ワークスペースかどうかは、共有のワークスペースプロバイダーから得る（ペイン自身のセッション接続は
  // その情報を持っていないことがある）。
  const showWorkspaceChip =
    hasMultipleWorkspaces(workspace.capabilities) && !!paneWorkspaceCwd;
  const prepareContextCompression = useCallback(() => {
    clearFollowup();
    if (connection.sessionId) onBeforeContextCompress?.(connection.sessionId);
  }, [clearFollowup, connection.sessionId, onBeforeContextCompress]);
  const handleOpenContextUsage = useCallback(() => {
    if (connection.sessionId)
      onOpenContextUsage?.(connection.sessionId, actions);
  }, [actions, connection.sessionId, onOpenContextUsage]);
  // 【補足】コンテキスト使用量/圧縮の操作（hooks/useContextUsageControls.ts）。応答中は busy、
  // 読み込み中・承認待ち・モード切替中は書き込み禁止。作成したコントロールは親へ登録し
  // （サイドパネルの ContextUsagePanel などから使えるように）、クリーンアップで登録解除する。
  const contextUsageControls = useContextUsageControls({
    connection,
    actions,
    ownerGuard: sessionOwnerGuard,
    onBeforeCompress: prepareContextCompression,
    busy: streamingState !== 'idle' || sessionHasActivePrompt,
    writeBlocked:
      Boolean(connection.loadingTranscript) ||
      approvalActive ||
      modeControlsBusy,
  });
  useEffect(() => {
    if (contextUsageControls)
      return registerContextUsageControls?.(contextUsageControls);
  }, [contextUsageControls, registerContextUsageControls]);

  // Memoized so the array identity is stable across renders — `ChatEditor` is
  // `React.memo`, and a fresh `[...]` each render would defeat it.
  // メモ化して、配列の同一性（参照）をレンダー間で安定させる。`ChatEditor` は `React.memo` なので、
  // 毎回新しい `[...]` を作るとメモ化が効かなくなる。
  // 【補足】埋め込み表示でワークスペースチップが必要なら 'workspace' を追加し、プラン操作を表示しない
  // 設定なら 'plan' を除く。
  const paneToolbarActions = useMemo(
    () =>
      (embedded && showWorkspaceChip
        ? [...PANE_TOOLBAR_ACTIONS, 'workspace' as const]
        : PANE_TOOLBAR_ACTIONS
      ).filter((action) => action !== 'plan' || planControlVisible),
    [embedded, showWorkspaceChip, planControlVisible],
  );
  const headerActions =
    !readOnly && connection.sessionId && renderHeaderActions
      ? renderHeaderActions({
          sessionId: connection.sessionId,
          workspaceCwd: paneWorkspaceCwd || undefined,
          sessionActions: actions,
        })
      : null;

  // The header identifies each split pane's workspace; only embedded panes
  // without a header need the composer chip. The accent matches sidebar dots.
  // 分割ペインではヘッダーが各ペインのワークスペースを示すので、入力欄のチップが必要なのは
  // ヘッダーの無い埋め込みペインだけ。アクセントカラーはサイドバーの丸印と揃えている。
  const workspaceLabel =
    showWorkspaceChip && paneWorkspaceCwd
      ? workspaceLabelForCwd(
          paneWorkspaceCwd,
          workspace.capabilities?.workspaces,
        )
      : undefined;
  const workspaceAccent = showWorkspaceChip
    ? workspaceAccentColor(paneWorkspaceCwd, workspace.capabilities)
    : undefined;
  const workspaceAccentClass = workspaceAccent
    ? accentStyles[workspaceAccent]
    : undefined;
  // 【補足】入力欄上の状態スタック（キュー/ゴール）を出すか。ComposerStatusStack 側はこの判定を持たない。
  const showComposerStatus =
    !readOnly && (queuedPrompts.length > 0 || liveGoalSnapshot?.goal);

  // 【補足】下の JSX 内の既存コメント（Each pane runs under ...）の訳:
  // 各ペインは独自の DaemonSessionProvider の下で動くので、App 側の登録用マウントはメインセッションしか
  // カバーしない。そのため、このペインで報告された成果物はここで登録する。
  // 【補足】描画構成:
  // 1. ヘッダー（埋め込み時は無し）: ワークスペースバッジ、タイトル（詳細ツールチップ）、追加アクション、
  //    最大化/閉じるボタン
  // 2. 接続エラー表示
  // 3. 各種コンテキストプロバイダー（モニター/サブエージェント詳細、MCP アプリの表示・読み取り専用状態、
  //    ステータスカード、ワークフロー詳細）で ChatSurface を包む
  // 4. ChatSurface: トランスクリプト（DaemonTranscriptViewport）、承認/質問、入力欄、その上の状態表示
  //    （ランタイム停止バナーと再開ボタン、ストリーミング状態、キュー/ゴール、セッション復旧バナー）
  return (
    <section
      className={`${styles.pane} ${embedded ? styles.paneEmbedded : ''}`.trim()}
      data-testid="chat-pane"
      data-pane-active={isActive ? '' : undefined}
      aria-current={isActive ? 'location' : undefined}
      aria-label={headerLabel}
    >
      {/* Each pane runs under its own DaemonSessionProvider, so App's
          registration mount only covers the main session; register this
          pane's reported artifacts here. */}
      <ReportedArtifactRegistration
        registered={artifacts}
        hydrated={hydrated}
        refresh={refresh}
      />
      {!readOnly && goalEditOpen && connection.goalState?.goal && (
        <GoalEditDialog
          objective={connection.goalState.goal.objective}
          saving={goalControlBusy}
          error={goalEditError}
          onSave={handleGoalEditSave}
          onClose={() => {
            if (goalControlBusy) return;
            setGoalEditOpen(false);
            setGoalEditError(null);
          }}
        />
      )}
      {!embedded && (
        <header
          className={`${styles.header} ${workspaceAccentClass ?? ''}`.trim()}
        >
          {workspaceLabel && (
            <span
              // role="img" so the whole dot+name badge is announced as its
              // aria-label ("Workspace: <name>"); aria-label on a bare <span>
              // (generic role) isn't reliably surfaced by screen readers.
              // role="img" にすることで、丸印と名前のバッジ全体がその aria-label
              // （「Workspace: <名前>」）として読み上げられる。素の <span>（generic ロール）に付けた
              // aria-label は、スクリーンリーダーで確実には読み上げられない。
              role="img"
              className={styles.workspaceTag}
              title={paneWorkspaceCwd}
              aria-label={t('workspace.paneLabel', { name: workspaceLabel })}
              data-web-shell-pane-workspace
            >
              <span className={styles.workspaceTagDot} aria-hidden="true" />
              <span className={styles.workspaceTagText}>{workspaceLabel}</span>
            </span>
          )}
          {showSessionDetails && sessionSummary && !hidden ? (
            <SessionDetailsTooltip
              session={{
                ...sessionSummary,
                hasActivePrompt: sessionHasActivePrompt,
              }}
              label={headerLabel}
              time={sessionStamp ? formatDateTime(sessionStamp) : ''}
              completedUnread={false}
              workspaceLabel={workspaceLabel}
              readOnly={connection.sessionContext?.kind === 'standalone'}
              side="bottom"
            >
              <span className={styles.title}>{headerLabel}</span>
            </SessionDetailsTooltip>
          ) : (
            <span className={styles.title} title={headerLabel}>
              {headerLabel}
            </span>
          )}
          <PaneHeaderActions
            trailing={
              onToggleMaximize || onClose ? (
                <>
                  {onToggleMaximize && (
                    <button
                      type="button"
                      className={styles.maximizeButton}
                      onClick={onToggleMaximize}
                      aria-pressed={isMaximized}
                      aria-label={t(
                        isMaximized
                          ? 'splitView.restorePane'
                          : 'splitView.maximizePane',
                      )}
                      title={t(
                        isMaximized
                          ? 'splitView.restorePane'
                          : 'splitView.maximizePane',
                      )}
                    >
                      {isMaximized ? (
                        <ShrinkIcon size={16} aria-hidden />
                      ) : (
                        <ExpandIcon size={16} aria-hidden />
                      )}
                    </button>
                  )}
                  {onClose && (
                    <button
                      type="button"
                      className={styles.closeButton}
                      onClick={onClose}
                      aria-label={t('splitView.closePane')}
                      title={t('splitView.closePane')}
                      data-testid="pane-close"
                    >
                      <svg
                        viewBox="0 0 24 24"
                        width="16"
                        height="16"
                        aria-hidden="true"
                      >
                        <path
                          d="M6 6l12 12M18 6L6 18"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                        />
                      </svg>
                    </button>
                  )}
                </>
              ) : null
            }
          >
            {headerActions}
          </PaneHeaderActions>
        </header>
      )}

      {connection.error && (
        <div className={styles.connectionError} role="alert">
          <span className={styles.connectionErrorText}>
            {t('splitView.paneConnectionError')}: {connection.error}
          </span>
        </div>
      )}

      <OptionalMonitorDetailsProvider
        enabled={monitorDetailsSupported}
        onOpen={openMonitorDetails}
      >
        <SubagentDetailsProvider
          onOpen={openSubagentDetails}
          onOpenBackground={
            onRightPanelOpen && connection.sessionId
              ? (turn) => {
                  if (!connection.sessionId) return;
                  onRightPanelOpen({
                    id: `background:${connection.sessionId}:${turn.taskId}`,
                    kind: 'background_task',
                    title: turn.label ?? turn.kind,
                    turnId: turn.turnId,
                    backgroundTurn: turn,
                    sourceSessionId: connection.sessionId,
                    workspaceCwd: connection.workspaceCwd ?? workspaceCwd,
                  });
                }
              : undefined
          }
        >
          <McpAppVisibilityContext.Provider
            value={parentSurfaceVisible && !hidden}
          >
            <McpAppReadOnlyContext.Provider value={readOnly}>
              <DaemonStatusCardsContext.Provider
                value={DAEMON_STATUS_CARD_RENDERERS}
              >
                <WorkflowDetailsProvider tasks={sessionTasks}>
                  <ChatSurface
                    controller={surfaceController}
                    className={styles.surface}
                    transcriptClassName={styles.body}
                    footerClassName={styles.footer}
                    decisionClassName={styles.approval}
                    decisionTestId="pane-approval"
                    transcriptRef={transcriptViewportRef}
                    sessionViewportEnabled
                    workspaceFeaturesEnabled
                    commands={commands}
                    visibleToolbarActions={paneToolbarActions}
                    atWorkspaceCwd={paneWorkspaceCwd}
                    onError={handleSurfaceError}
                    showBrowserNotifications
                    approvalDisabled={isExitPlanApproval && modeControlsBusy}
                    planExecutionMode={connection.planExecutionMode}
                    planTodos={planTodos}
                    // Several panes can show approvals at once; don't auto-focus
                    // one pane's approval (it would steal focus from the pane the
                    // user is in). Keyboard handling is focus-scoped, so each
                    // pane's approval is still fully keyboard-operable once
                    // clicked/tabbed into.
                    // 複数のペインが同時に承認を表示し得るので、あるペインの承認に自動フォーカスしない
                    // （ユーザーが操作中のペインからフォーカスを奪ってしまうため）。キーボード処理は
                    // フォーカス範囲に限定されているので、クリックや Tab で入れば各ペインの承認は
                    // キーボードで完全に操作できる。
                    approvalKeyboardActive={false}
                    generateContent={
                      connection.capabilities?.features.includes(
                        'session_generation',
                      )
                        ? actions.generateSessionContent
                        : undefined
                    }
                    askUserFreeTextLabel={askUserFreeTextLabel}
                    transcriptProps={{
                      sessionViewportComponent: DaemonTranscriptViewport,
                      sourceSessionId: connection.sessionId,
                      catchingUp: connection.catchingUp,
                      transcriptBlockCount: blocks.length,
                      transcriptActivity: store,
                      onReloadTranscript: transcriptReloadSupported
                        ? reloadTranscript
                        : undefined,
                      workspaceCwd: connection.workspaceCwd || '',
                      hideSessionTimeline: true,
                      turnFileChanges: visibleTurnOutputKinds.has('file')
                        ? fileChangesByTurn
                        : undefined,
                      turnArtifacts: visibleTurnOutputKinds.has('artifact')
                        ? artifactsByTurn
                        : undefined,
                      turnScheduledTasks: visibleTurnOutputKinds.has(
                        'scheduled_task',
                      )
                        ? scheduledTasksByTurn
                        : undefined,
                      onTurnOutputOpen: handleRightPanelOpen,
                      onImagePreview: handleImagePreview,
                      onAttachmentPreview: handleAttachmentPreview,
                      onError: reportError,
                      failedPromptMessageId:
                        readOnly ||
                        isResponding ||
                        sessionHasActivePrompt ||
                        !visibleFailedPromptBlock
                          ? undefined
                          : visibleFailedPromptBlock.id,
                      failedPromptStatus:
                        readOnly ||
                        isResponding ||
                        sessionHasActivePrompt ||
                        !visibleFailedPromptBlock
                          ? undefined
                          : failedPrompt?.reason,
                      onRetryFailedPrompt: readOnly
                        ? undefined
                        : handleFailedPromptRetry,
                      generateContent:
                        connection.capabilities?.features.includes(
                          'session_generation',
                        )
                          ? actions.generateSessionContent
                          : undefined,
                    }}
                    panels={
                      !readOnly && capacityRecovery.intent ? (
                        <CapacityRecoveryDialog
                          intent={capacityRecovery.intent}
                          onClose={capacityRecovery.dismiss}
                        />
                      ) : undefined
                    }
                    composerStatus={
                      <>
                        {connection.runtimeStopped && (
                          <div
                            role="status"
                            data-testid="workspace-runtime-stopped"
                          >
                            <span>
                              {t('capacityChoice.stopped')}{' '}
                              {connection.runtimeStopPersistenceUnconfirmed
                                ? t('capacityChoice.persistenceUnconfirmed')
                                : ''}
                            </span>
                            {!readOnly && (
                              <button
                                type="button"
                                onClick={() => {
                                  if (connection.sessionId)
                                    void actions
                                      .loadSession(connection.sessionId, {
                                        sessionContext:
                                          connection.sessionContext,
                                      })
                                      .catch((error: unknown) =>
                                        reportError(
                                          error,
                                          'Failed to resume session',
                                        ),
                                      );
                                }}
                              >
                                {t('capacityChoice.resume')}
                              </button>
                            )}
                          </div>
                        )}
                        <StreamingStatus
                          showResponseTokensPerSecond={
                            showResponseTokensPerSecond && !approvalActive
                          }
                          startedAt={activeTurnStartedAt}
                          hasActivePrompt={sessionHasActivePrompt}
                          backgroundLabel={
                            connection.backgroundTurn?.label ??
                            connection.backgroundTurn?.kind
                          }
                        />
                        {showComposerStatus && (
                          <ComposerStatusStack
                            queued={{
                              prompts: queuedPrompts,
                              t,
                              canMutateMidTurn,
                              canInsertMidTurn:
                                streamingState !== 'idle' ||
                                sessionHasActivePrompt,
                              onDelete: removeQueuedPrompt,
                              canSendMidTurnNow,
                              onInsert: insertQueuedPrompt,
                              onSendNow: sendQueuedPromptNow,
                              onEdit: editQueuedPrompt,
                              onImagePreview: handleImagePreview,
                              onAttachmentPreview: handleAttachmentPreview,
                            }}
                            goal={
                              liveGoalSnapshot?.goal
                                ? {
                                    snapshot: liveGoalSnapshot,
                                    busy: goalControlBusy,
                                    onEdit: () => {
                                      setGoalEditError(null);
                                      setGoalEditOpen(true);
                                    },
                                    onPause: () => runGoalControl('pause'),
                                    onResume: () => runGoalControl('resume'),
                                    onClear: () => runGoalControl('clear'),
                                    onOpenGoals,
                                  }
                                : undefined
                            }
                          />
                        )}
                        <SessionRecoveryBanner
                          blocked={
                            readOnly || approvalActive || sessionHasActivePrompt
                          }
                        />
                      </>
                    }
                    composerEditorVisible={!readOnly}
                    composerRef={editorRef}
                    onComposerSubmit={handleSubmit}
                    composerProps={{
                      sessionId: connection.sessionId,
                      isRunning: isResponding || sessionHasActivePrompt,
                      skills,
                      queuedMessages: queuedTexts,
                      onPopQueuedMessages: editLastQueuedPrompt,
                      onClearQueuedMessages: clearQueuedPrompts,
                      tokenCount: contextUsageAvailable
                        ? (connection.tokenCount ?? 0)
                        : 0,
                      contextWindow: contextUsageAvailable
                        ? (connection.contextWindow ?? 0)
                        : 0,
                      onShowContextUsage: contextUsageAvailable
                        ? handleShowContextUsage
                        : undefined,
                      contextUsageControls: onOpenContextUsage
                        ? contextUsageControls
                        : undefined,
                      onOpenContextUsage:
                        contextUsageAvailable && onOpenContextUsage
                          ? handleOpenContextUsage
                          : undefined,
                      workspaceName: showWorkspaceChip
                        ? workspaceLabel
                        : undefined,
                      workspaceTitle: paneWorkspaceCwd,
                      workspaceColor: workspaceAccent,
                      currentMode: executionMode,
                      availableModes: availableApprovalModes,
                      onCycleMode: handleCycleMode,
                      modeControlsDisabled: modeControlsBusy,
                      planMode,
                      onTogglePlan: handleTogglePlan,
                      sessionWorkflowEnabled,
                      currentModel: connection.currentModel ?? '',
                      modelRefresh,
                      availableModels,
                      modelPickerScope,
                      unavailableModels,
                      mountUnavailableModelTooltip,
                      onSelectMode: handleSelectMode,
                      onSelectModel: handleSelectModel,
                      workflowMode: connection.workflowMode,
                      workflowModeStatus:
                        connection.loadingTranscript ||
                        connection.catchingUp ||
                        connection.status !== 'connected'
                          ? 'syncing'
                          : (connection.workflowModeStatus ?? 'unknown'),
                      workflowModePending: connection.workflowModePending,
                      onWorkflowModeChange: handleWorkflowModeChange,
                      reasoning: connection.reasoning,
                      onSelectReasoningEffort: handleSelectReasoningEffort,
                      disabled: approvalActive,
                      voiceTarget: hidden ? undefined : voiceTarget,
                      voiceStatusRevision,
                      composerIntegrations: DAEMON_COMPOSER_INTEGRATIONS,
                      followupState,
                      onAcceptFollowup,
                      onDismissFollowup,
                      onImageIngestionNotice,
                      onImagePreview: handleImagePreview,
                      onAttachmentPreview: handleAttachmentPreview,
                      placeholderText: t('splitView.composerPlaceholder'),
                    }}
                    composerFooter={
                      CustomComposerFooter ? (
                        <CustomComposerFooter
                          disabled={approvalActive}
                          isRunning={isResponding || sessionHasActivePrompt}
                          currentMode={connection.currentMode ?? 'default'}
                          currentModel={connection.currentModel ?? ''}
                          sessionName={connection.displayName}
                        />
                      ) : undefined
                    }
                  />
                </WorkflowDetailsProvider>
              </DaemonStatusCardsContext.Provider>
            </McpAppReadOnlyContext.Provider>
          </McpAppVisibilityContext.Provider>
        </SubagentDetailsProvider>
      </OptionalMonitorDetailsProvider>
    </section>
  );
}
