/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: HTTP デーモン（qwen serve）と `qwen --acp` 子プロセスの間に立つ
// 「セッション制御プレーン（session control plane）」の本体。createSessionControlPlane() が
// AcpSessionBridge 実装（巨大なクロージャ）を返し、セッションの生成/復元（spawnOrAttach・restore）、
// プロンプトの FIFO キュー、キャンセル、権限（permission）投票、イベントバス（SSE 配信）、
// チャネル（子プロセス）の隔離（quarantine）・アイドル回収、メタデータ/成果物（artifact）管理などを担う。
// 主な呼び出し元: packages/acp-bridge/src/bridge.ts の createHttpAcpBridge() が
// createSessionControlPlane(opts, createChannelHarness) を呼ぶ。HTTP ルートは
// packages/cli/src/serve/ 配下から AcpSessionBridge インターフェース経由で利用する。
// 【補足】ファイル構成: 前半（〜2580 行付近）はモジュールレベルの型（ChannelInfo / SessionEntry 等）・
// 定数・純粋関数のヘルパー、後半は createSessionControlPlane() 内部の状態とメソッド群。
// Java で言えば「1 クラスに全状態とメソッドを持つ巨大なサービスクラス」を、クロージャ（関数スコープの変数）で表現している。
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { getHeadCommit } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import {
  applySessionStartupConfig,
  parseSessionStartupConfig,
  type SessionStartupConfig,
} from './session-startup-config.js';
import {
  SessionRetirementError,
  SessionRetirementLedger,
  isRetirementId,
  type SessionRetirementIdentity,
  type SessionRetirementReceipt,
} from './session-retirement.js';
import { randomUUID } from 'node:crypto';
import { forwardPrompt } from './channel-connection.js';
import * as path from 'node:path';
import {
  type ClientSideConnection,
  RequestError,
} from '@agentclientprotocol/sdk';
import type {
  CancelNotification,
  ContentBlock,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SetSessionModelRequest,
  SetSessionModelResponse,
  SessionUpdate,
} from '@agentclientprotocol/sdk';
import type {
  ApprovalMode,
  RebuiltSessionArtifactSnapshot,
  TurnResultRecordPayload,
} from '@qwen-code/qwen-code-core';
import {
  DAEMON_TRACEPARENT_META_KEY,
  DAEMON_TRACESTATE_META_KEY,
  INVOCATION_CONTEXT_META_KEY,
  PRIVATE_CONVERSATIONS_RUNTIME_ENABLE,
  PRIVATE_CONVERSATIONS_RUNTIME_ENV,
  PRIVATE_PARENT_CAPABILITY_META_KEY,
  SESSION_ARTIFACT_PERSISTENCE_VERSION,
  SESSION_PR_LIST_LIMIT,
  SESSION_PR_URL_MAX_LENGTH,
  SESSION_TRANSCRIPT_MAX_LIMIT,
  TURN_RESULT_CODE_TEXT_TRUNCATED,
  TURN_RESULT_TEXT_MAX_CHARS,
  TrustGateError,
  SessionSourceError,
  GeneratedUiStateError,
  validateSessionSourceInput,
  canonicalSessionPrUrl,
  isSessionPrRole,
  toSessionPrInfo,
  normalizeTurnResultError,
  normalizeSnapshotPayload,
  type InvocationContextV1,
  type ShellOutputEvent,
} from '@qwen-code/qwen-code-core';
import type { ShellCommandResult } from './bridgeTypes.js';
import type { AcpChannel, AcpChannelExitInfo } from './channel.js';
import { channelFactoryForwardsChildEnv } from './child-env-forwarding.js';
import type { HarnessChannel } from './channel-lifecycle.js';
import {
  EventBus,
  DEFAULT_RING_SIZE,
  normalizeMaxRingBytes,
  EVENT_SCHEMA_VERSION,
  type BridgeEvent,
  type LiveReplayMode,
} from './eventBus.js';
import {
  JOURNAL_GROWTH_HARD_CAP_BYTES,
  normalizeCompactedReplayMaxBytes,
  normalizeJournalGrowthPoolBytes,
  normalizeMaxJournalBytes,
  normalizeMaxJournalEvents,
  TurnBoundaryCompactionEngine,
  type JournalGrowthSessionLimit,
} from './compactionEngine.js';
import { createJournalGrowthPolicy } from './journalGrowthPolicy.js';
import { summarizeReplay } from './replay-summary.js';
import {
  BridgeChannelClosedError,
  BridgeTimeoutError,
  SessionRestoreTimeoutError,
  createIdleWorkspaceExtensionsStatus,
  createIdleWorkspaceHooksStatus,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
  STATUS_SCHEMA_VERSION,
  type BridgeModRowAnswer,
  type ServeSessionAgentsStatus,
  type ServeSessionAgentTrace,
  type ServeSessionStatsStatus,
  type ServeSessionContextStatus,
  type ServeSessionLspStatus,
  type ServeSessionResourcesStatus,
  type ServeSessionSavedWorkflowStatus,
  type ServeSessionTaskRuntimeStatus,
  type ServeSessionTasksStatus,
  type ServeSessionWorkflowTaskStatus,
  type ServeWorkspaceMcpResourcesStatus,
  type ServeWorkspaceMcpStatus,
  type ServeWorkspaceMcpToolsStatus,
  type ServeWorkspaceSkillsRefreshResult,
} from './status.js';
import {
  BranchWhilePromptActiveError,
  CdWhilePromptActiveError,
  SessionNotFoundError,
  RestoreInProgressError,
  InvalidSessionScopeError,
  SessionLimitExceededError,
  PromptQueueFullError,
  WorkspaceMismatchError,
  InvalidClientIdError,
  SessionShellClientRequiredError,
  SessionShellDisabledError,
  // Mediator's `vote()` validates `optionId in allowedOptionIds`,
  // but the bridge ALSO throws `InvalidPermissionOptionError`
  // pre-mediator when a wire client tries to inject the cancel
  // sentinel via a `selected` outcome — without this guard, a
  // wire-supplied `optionId === CANCEL_VOTE_SENTINEL` would
  // short-circuit all policy dispatch.
  // 日本語
  // Mediator の `vote()` は `optionId in allowedOptionIds` を検証するが、ブリッジ側でも
  // mediator に渡す前に `InvalidPermissionOptionError` を投げる。対象は、ワイヤ（HTTP）クライアントが
  // `selected` 結果を使ってキャンセル用の番兵値（sentinel）を注入しようとするケース。
  // このガードが無いと、ワイヤから渡された `optionId === CANCEL_VOTE_SENTINEL` が
  // すべてのポリシー判定をすり抜けて（short-circuit して）しまう。
  InvalidPermissionOptionError,
  InvalidSessionMetadataError,
  isNotCurrentlyGeneratingCancelError,
  SessionBusyError,
  InvalidRewindTargetError,
  PromptDeadlineExceededError,
  BridgeChannelQuarantinedError,
  McpAuthenticationInProgressError,
  SessionResetPendingError,
  WorkspaceDrainingError,
  WorkspaceRuntimeStopError,
  StandaloneSessionSpawnError,
  RequestedSessionIdRejectedError,
  ManagedSessionBranchUnsupportedError,
  WorkspaceChangePartiallyAppliedError,
} from './bridgeErrors.js';
import type { BridgeChannelUnavailableReason } from './bridgeErrors.js';
import {
  resolveSessionRestoreTimeoutMs,
  restoreRetryAfterSeconds,
} from './session-restore-timeout.js';
import {
  canonicalizeWorkspace,
  translateAndCheckAbsoluteWorkspacePath,
} from './workspacePaths.js';
import {
  DAEMON_OWNED_STANDALONE_CREATION_KEY,
  isReservedStandaloneSessionSourceType,
  isScheduledTaskRunSource,
  parseSessionSource,
  SESSION_SOURCE_META_KEY,
  STANDALONE_SESSION_SOURCE_TYPE,
} from './session-source.js';
import {
  ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM,
  ACTIVE_WORK_CLOSE_TIMEOUT_MS,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_MAX_SESSION_HOLDS,
  ACTIVE_WORK_STALE_INTERVALS,
  type ActiveWorkHeartbeatCapabilityV1,
  type ActiveWorkHoldCategory,
  type ActiveWorkSnapshotV1,
  CHANNEL_PROMPT_META_KEY,
  CHANNEL_OUTPUT_MODE_META_KEY,
  CHANNEL_WORKFLOW_ORIGIN_META_KEY,
  DAEMON_CHANNEL_DELIVERY_META_KEY,
  DAEMON_ATTACHMENT_REFERENCES_META_KEY,
  DAEMON_EXPECTED_APPROVAL_MODE_META_KEY,
  DAEMON_APPROVAL_MODE_BEFORE_START_META_KEY,
  DAEMON_INPUT_ANNOTATIONS_META_KEY,
  TURN_SKILL_LEASE_META_KEY,
  TURN_SKILL_LEASE_METHOD,
  DAEMON_MODEL_PROMPT_META_KEY,
  DAEMON_PROMPT_DISPLAY_TEXT_META_KEY,
  IMAGE_ONLY_PROMPT_TEXT,
  DAEMON_SUBMITTED_PROMPT_META_KEY,
  DAEMON_USER_PROMPT_META_KEY,
  DAEMON_PROMPT_SOURCE_META_KEY,
  SUBMITTED_PROMPT_META_KEY,
  DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY,
  DAEMON_SUPPRESS_RESTORE_ASK_USER_QUESTION_META_KEY,
  DAEMON_SUPPRESS_WORKTREE_CONTEXT_RESTORE_META_KEY,
  DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY,
  LOAD_REPLAY_BULK_MODE,
  LOAD_REPLAY_HIDE_INHERITED_META_KEY,
  LOAD_REPLAY_MAX_UPDATES,
  LOAD_REPLAY_META_KEY,
  LOAD_REPLAY_MODE_META_KEY,
  LOAD_REPLAY_PAGE_SIZE_META_KEY,
  LOAD_REPLAY_VERSION,
  MID_TURN_SEND_NOW_METHOD,
  MID_TURN_RECONCILIATION_RING_SIZE,
  PROMPT_CANCEL_METHOD,
  PROMPT_CANCEL_REASON_META_KEY,
  USER_CANCEL_ABORT_REASON,
  REQUESTED_SESSION_ID_META_KEY,
  SESSION_INITIALIZATION_DEADLINE_META_KEY,
  SESSION_INITIALIZATION_TIMEOUT_ERROR_KIND,
  SESSION_STARTUP_SUBSCRIPTION_MODEL_META_KEY,
  SESSION_MODEL_PERSIST_DEFAULT_META_KEY,
  TODO_STOP_GUARD_QUEUE_RELEASE_METHOD,
  activeWorkCloseRetryDelayMs,
  getPromptCancelAbortReason,
  isValidTrustedModelPrompt,
  sessionCloseDrainBudgetMs,
} from './bridgeTypes.js';
import type {
  ChannelWorkExclusions,
  createChannelHarness,
} from './channel-harness.js';
import {
  channelUnavailableReject,
  raceChannelUnavailable,
} from './channel-transport.js';
import { raceLongLived } from './race-long-lived.js';
import { withTimeout } from './with-timeout.js';
import { parseBackgroundNotificationTurn } from './bridgeTypes.js';
import type {
  BackgroundNotificationTurn,
  BridgeSession,
  BridgeSpawnRequest,
  BridgeRestoreSessionRequest,
  BridgeSessionState,
  BridgeRestoredSession,
  BridgeSessionGoal,
  BridgeSessionSummary,
  BridgeRuntimeStopRequest,
  BridgeRuntimeStopResult,
  BridgeRuntimeStopSnapshot,
  SessionPrInfo,
  BridgeTurnStatus,
  BridgeSessionCatalogVersion,
  BridgeSessionFeedbackResult,
  BridgePendingInteraction,
  BridgeClientRequestContext,
  CloseSessionOpts,
  AcpSessionBridge,
  MidTurnQueueEntry,
  PendingPromptEntry,
  BridgeDaemonStatusSnapshot,
  BridgeConversationDirectoryExpectation,
  ChangeSessionCwdRequest,
  ChangeSessionCwdResult,
  BridgeAutoMemoryTopic,
  BridgeWorkspaceMemoryDreamResult,
  BridgeWorkspaceMemoryForgetRequest,
  BridgeWorkspaceMemoryForgetResult,
  BridgeWorkspaceMemoryForgetMatch,
  BridgeWorkspaceMemoryRememberRequest,
  BridgeWorkspaceMemoryRememberResult,
  BridgeSessionTranscriptPage,
  BridgeSessionTranscriptPageRequest,
  BridgeSessionTurnIndexPage,
  BridgeSessionTurnIndexPageRequest,
  BridgeGenerationStreamEvent,
  BridgeWorkspaceGenerationStreamEvent,
  BridgePromptContentBlock,
  BridgePromptRequest,
  ChildHeapReport,
  RuntimeMcpServerAddResult,
  RuntimeMcpServerRemoveResult,
} from './bridgeTypes.js';
import {
  isSessionAttachmentReference,
  SessionAttachmentReferenceError,
  SessionAttachmentStore,
  withAttachmentDegradationMarker,
} from './sessionAttachments.js';
import type {
  BridgeExecutionEngine,
  BridgeExecutionSelection,
  BridgeFreshSessionAdmissionContext,
  BridgeFreshSessionReservation,
  BridgeOptions,
  BridgeSessionLifecycleEvent,
  BridgeTelemetry,
  BridgeTelemetryAttributes,
  LiveScreenContextCaptureHandler,
  LiveSpeakToUserHandler,
  LiveTaskToolRequestHandler,
  PromptLedgerSink,
} from './bridgeOptions.js';
import { SESSION_EXECUTION_ENGINE_META_KEY } from './bridgeOptions.js';
import type {
  PromptLedgerRecord,
  PromptLedgerTerminalRecord,
} from './prompt-ledger.js';
import { MCP_RESTART_SERVER_DEADLINE_MS } from './mcpTimeouts.js';
import { defaultSpawnChannelFactory } from './spawnChannel.js';
import { writeStderrLine } from './internal/stderrLine.js';
import {
  BridgeClient,
  clearGoalTurn,
  hasAvailableWorkflowApprovalClient,
  KNOWN_APPROVAL_MODES,
  type BridgeClientDeferredArtifactBatch,
} from './bridgeClient.js';
import { GenerationStreamQueue } from './generation-stream.js';
import {
  CANCEL_VOTE_SENTINEL,
  createNoOpPermissionAuditPublisher,
  MultiClientPermissionMediator,
  type PermissionAuditPublisher,
} from './permissionMediator.js';
import { PermissionForbiddenError } from './bridgeErrors.js';
import {
  SessionArtifactStore,
  isArtifactRestoreFailureWarning,
  publicArtifactsEqual,
  type DaemonSessionArtifact,
  type SessionArtifactChange,
  type SessionArtifactInput,
  type SessionArtifactMutationResult,
} from './sessionArtifacts.js';

// 【補足】テレメトリ未設定時に使う何もしない（no-op）実装。injectPromptContext だけは、
// リクエストの _meta に残ったトレース伝播キー（traceparent / tracestate）を取り除いてから返す。
// 外部から渡された偽のトレース文脈が子プロセスへ流れないようにするため【推測】。
const NOOP_BRIDGE_TELEMETRY: BridgeTelemetry = {
  captureContext: () => undefined,
  runWithContext(_captured, fn) {
    return fn();
  },
  withSpan(_operation, _attributes, fn) {
    return fn();
  },
  event() {},
  injectPromptContext(request) {
    const meta = (request as { _meta?: unknown })._meta;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      return request;
    }
    const record = meta as Record<string, unknown>;
    if (
      !(DAEMON_TRACEPARENT_META_KEY in record) &&
      !(DAEMON_TRACESTATE_META_KEY in record)
    ) {
      return request;
    }
    const nextMeta = { ...record };
    delete nextMeta[DAEMON_TRACEPARENT_META_KEY];
    delete nextMeta[DAEMON_TRACESTATE_META_KEY];
    return { ...request, _meta: nextMeta };
  },
};

// 【補足】ACP の session/update 通知として既知の種別。loadReplay（復元時の一括リプレイ）で
// 受け取った更新がこの集合に含まれるかを isBulkReplayUpdate() で検査する。
const KNOWN_SESSION_UPDATE_TYPES = new Set([
  'user_message_chunk',
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'available_commands_update',
  'current_mode_update',
  'config_option_update',
  'session_info_update',
  'usage_update',
]);

// 【補足】`value is Record<...>` は TypeScript の型ガード（type guard）。true を返した後の分岐では
// value がオブジェクト型として扱える（Java の instanceof + キャストを 1 つの関数にまとめたもの）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】セッション生成元（sourceType/sourceId）を ACP リクエストの _meta に載せるための
// オブジェクトを作る。sourceType が無ければ空オブジェクトを返し、スプレッド構文（...）で
// 条件付きにプロパティを足している。
function sessionSourceRequestMeta(
  sourceType: string | undefined,
  sourceId: string | undefined,
  daemonOwnedStandaloneCreation = false,
): Record<string, unknown> {
  return sourceType
    ? {
        [SESSION_SOURCE_META_KEY]: {
          sourceType,
          ...(sourceId !== undefined ? { sourceId } : {}),
          ...(daemonOwnedStandaloneCreation
            ? { [DAEMON_OWNED_STANDALONE_CREATION_KEY]: true }
            : {}),
        },
      }
    : {};
}

function sameConversationDirectoryExpectation(
  left: BridgeConversationDirectoryExpectation,
  right: BridgeConversationDirectoryExpectation,
): boolean {
  return (
    left.canonicalSessionId === right.canonicalSessionId &&
    left.root.canonicalPath === right.root.canonicalPath &&
    left.root.device === right.root.device &&
    left.root.inode === right.root.inode &&
    left.child.name === right.child.name &&
    left.child.canonicalPath === right.child.canonicalPath &&
    left.child.device === right.child.device &&
    left.child.inode === right.child.inode
  );
}

function standaloneWorkingDirectoryMissingError(): RequestError {
  return new RequestError(
    -32004,
    'The standalone working directory is missing.',
    { errorKind: 'working_directory_missing' },
  );
}

/**
 * Only the daemon's authenticated channel-worker path can populate the
 * user-facing display projection. Every other source echoes its prompt content
 * verbatim. Single source of truth for the echo, pending-entry text, and child
 * metadata so their `''`/undefined semantics cannot drift apart.
 *
 * 日本語
 * ユーザー向けの表示用テキスト（display projection）を設定できるのは、デーモンの認証済み
 * チャネルワーカー経路だけ。それ以外の送信元はプロンプト内容をそのままエコーする。
 * エコー・保留エントリのテキスト・子メタデータで `''` と undefined の意味がずれないよう、
 * ここを唯一の決定箇所（single source of truth）にしている。
 */
function getChannelPromptDisplayText(
  entry: Pick<SessionEntry, 'sourceType'>,
  displayText: string | undefined,
): string | undefined {
  return entry.sourceType === 'channel' && typeof displayText === 'string'
    ? displayText
    : undefined;
}

/**
 * Whether the session has prompt work in flight, counting a parked deferred
 * restore prompt (`deferredRestoreAskUserQuestionPrompts`) as active. The
 * parked prompt owns no promptActive/goalTurnActive flag and no
 * pendingInteractions entry, so without this term a session with a deferred
 * restore question reads quiescent to `getSessionSummary` consumers
 * (quiescence preconditions, the Channel busy probe), to the coalesced-restore
 * waiter response, and to the daemon status snapshot's per-session table.
 *
 * Deliberately NOT used for the restore RESPONSE's `hasActivePrompt`
 * (computed as `restorePromptAdmitted || promptActive || goalTurnActive`):
 * the restore route reads that value to decide between relocating the
 * restored session and re-firing the deferred prompt, and counting the
 * parked prompt there would push a working deferred restore into the
 * fail-closed active-session branch.
 *
 * 日本語
 * セッションに処理中のプロンプト作業があるかどうか。保留（parked）された遅延復元プロンプト
 * （`deferredRestoreAskUserQuestionPrompts`）もアクティブとして数える。保留プロンプトは
 * promptActive/goalTurnActive フラグも pendingInteractions のエントリも持たないため、この項が無いと
 * 遅延復元の質問を抱えたセッションが `getSessionSummary` の利用者（静止状態の前提条件チェック、
 * Channel のビジー判定）、合流（coalesced）した復元の待機者への応答、デーモン状態スナップショットの
 * セッション表から「静止している」と見えてしまう。
 *
 * 復元レスポンスの `hasActivePrompt`
 * （`restorePromptAdmitted || promptActive || goalTurnActive` で計算）には意図的に使わない。
 * 復元ルートはその値を見て「復元したセッションを移設するか」「遅延プロンプトを再発火するか」を
 * 決めるので、そこで保留プロンプトを数えると、正常に動く遅延復元が fail-closed の
 * アクティブセッション分岐に押し込まれてしまう。
 */
function hasInFlightPromptActivity(
  entry: Pick<
    SessionEntry,
    | 'promptActive'
    | 'goalTurnActive'
    | 'backgroundTurn'
    | 'deferredRestoreAskUserQuestionPrompts'
  >,
): boolean {
  return (
    entry.promptActive ||
    entry.goalTurnActive === true ||
    !!entry.backgroundTurn ||
    (entry.deferredRestoreAskUserQuestionPrompts?.size ?? 0) > 0
  );
}

// 【補足】ACP（JSON-RPC）側から明確なエラー応答（code と message を持つ）が返ったかを判定する。
// タイムアウト等の「結果不明」と区別し、確定的な失敗だけを扱いたい場面で使う。
function isDefinitiveAcpRequestError(error: unknown): boolean {
  if (error instanceof RequestError) return true;
  if (!isRecord(error)) return false;
  return (
    typeof error['code'] === 'number' &&
    Number.isInteger(error['code']) &&
    typeof error['message'] === 'string'
  );
}

function getCanonicalModelId(response: unknown, fallback: string): string {
  if (!isRecord(response) || !isRecord(response['_meta'])) return fallback;
  const modelSwitch = response['_meta']['qwenModelSwitch'];
  if (!isRecord(modelSwitch)) return fallback;
  const modelId = modelSwitch['modelId'];
  return typeof modelId === 'string' ? modelId : fallback;
}

function isBulkReplayUpdate(value: unknown): value is SessionUpdate {
  if (!isRecord(value)) return false;
  const updateType = value['sessionUpdate'];
  return (
    typeof updateType === 'string' && KNOWN_SESSION_UPDATE_TYPES.has(updateType)
  );
}

function describeLoadReplayValue(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  return typeof value;
}

// 【補足】復元（session/load）応答の _meta に載ってきた loadReplay ペイロードを検証・抽出する。
// 1) バージョン・件数上限・各フィールドの型を検査し、不正なら例外を投げる（fail-closed）。
// 2) _meta から loadReplay キーを除いた「きれいな」state と、リプレイ用 updates を分けて返す。
function extractLoadReplayResponse(state: BridgeSessionState): {
  state: BridgeSessionState;
  updates: SessionUpdate[];
  anchorRecordId?: string;
  partial?: true;
  replayError?: string;
  hasMore?: boolean;
} {
  const meta = isRecord(state._meta) ? state._meta : undefined;
  const replay = meta?.[LOAD_REPLAY_META_KEY];
  if (replay === undefined) return { state, updates: [] };
  if (!isRecord(replay) || replay['v'] !== LOAD_REPLAY_VERSION) {
    const version = isRecord(replay) ? replay['v'] : undefined;
    throw new Error(
      `Invalid qwen.session.loadReplay payload ` +
        `(type=${describeLoadReplayValue(replay)}, version=${JSON.stringify(version)})`,
    );
  }
  const rawUpdates = replay['updates'];
  if (!Array.isArray(rawUpdates)) {
    throw new Error(
      `Invalid qwen.session.loadReplay updates ` +
        `(version=${LOAD_REPLAY_VERSION}, count=not-array)`,
    );
  }
  if (rawUpdates.length > LOAD_REPLAY_MAX_UPDATES) {
    throw new Error(
      `qwen.session.loadReplay updates exceed limit ` +
        `(${rawUpdates.length} > ${LOAD_REPLAY_MAX_UPDATES})`,
    );
  }
  const partial = replay['partial'];
  if (partial !== undefined && partial !== true) {
    throw new Error(
      `Invalid qwen.session.loadReplay partial ` +
        `(version=${LOAD_REPLAY_VERSION}, partial=${JSON.stringify(partial)})`,
    );
  }
  const replayError = replay['replayError'];
  if (replayError !== undefined && typeof replayError !== 'string') {
    throw new Error(
      `Invalid qwen.session.loadReplay replayError ` +
        `(version=${LOAD_REPLAY_VERSION}, replayError=${describeLoadReplayValue(replayError)})`,
    );
  }
  const hasMore = replay['hasMore'];
  if (hasMore !== undefined && typeof hasMore !== 'boolean') {
    throw new Error(
      `Invalid qwen.session.loadReplay hasMore ` +
        `(version=${LOAD_REPLAY_VERSION}, hasMore=${describeLoadReplayValue(hasMore)})`,
    );
  }
  const anchorRecordId = replay['anchorRecordId'];
  if (anchorRecordId !== undefined && typeof anchorRecordId !== 'string') {
    throw new Error(
      `Invalid qwen.session.loadReplay anchorRecordId ` +
        `(version=${LOAD_REPLAY_VERSION}, anchorRecordId=${describeLoadReplayValue(anchorRecordId)})`,
    );
  }
  const invalidUpdateIndex = rawUpdates.findIndex(
    (update) => !isBulkReplayUpdate(update),
  );
  if (invalidUpdateIndex !== -1) {
    const invalidUpdate = rawUpdates[invalidUpdateIndex];
    const discriminator = isRecord(invalidUpdate)
      ? invalidUpdate['sessionUpdate']
      : undefined;
    throw new Error(
      `Invalid qwen.session.loadReplay update at index ${invalidUpdateIndex} ` +
        `(version=${LOAD_REPLAY_VERSION}, count=${rawUpdates.length}, ` +
        `sessionUpdate=${JSON.stringify(discriminator)})`,
    );
  }

  const nextMeta = { ...(meta ?? {}) };
  delete nextMeta[LOAD_REPLAY_META_KEY];
  const cleanState: BridgeSessionState = { ...state };
  if (Object.keys(nextMeta).length > 0) {
    cleanState._meta = nextMeta;
  } else {
    delete cleanState._meta;
  }
  return {
    state: cleanState,
    updates: rawUpdates,
    ...(typeof anchorRecordId === 'string' ? { anchorRecordId } : {}),
    ...(partial === true ? { partial: true as const } : {}),
    ...(typeof replayError === 'string' ? { replayError } : {}),
    ...(hasMore === true ? { hasMore: true } : {}),
  };
}

// 【補足】復元応答の _meta にある「AskUserQuestion を保留中」というヒントを取り出し、
// そのキーを取り除いた state と一緒に返す。ヒントは復元後に保留中の質問プロンプトを再発火する判断に使われる【推測】。
function takeRestoreAskUserQuestionHint(state: BridgeSessionState): {
  hint: boolean;
  state: BridgeSessionState;
} {
  const meta = isRecord(state._meta) ? state._meta : undefined;
  const hint = meta?.[DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY] === true;
  if (!hint || !meta) return { hint: false, state };
  const nextMeta = { ...meta };
  delete nextMeta[DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY];
  const next: BridgeSessionState = { ...state };
  if (Object.keys(nextMeta).length > 0) {
    next._meta = nextMeta;
  } else {
    delete next._meta;
  }
  return { hint: true, state: next };
}

/**
 * Stage 1 HTTP->ACP bridge factory + supporting helpers.
 *
 * Architecture:
 *   - **1 bridge = 1 workspace runtime**: every bridge instance is bound to a
 *     single canonical workspace path at construction
 *     (`BridgeOptions.boundWorkspace`). All `spawnOrAttach` calls must
 *     target that workspace; cross-workspace requests throw
 *     `WorkspaceMismatchError`. A multi-workspace daemon owns one bridge per
 *     registered runtime and selects the bridge before dispatch.
 *   - At most one `qwen --acp` child per bridge. Secondary daemon routing
 *     admits only trusted runtime-backed work and starts the child on demand;
 *     the primary may be preheated for legacy compatibility. Multiple sessions
 *     multiplex onto the child via
 *     `connection.newSession()`. Sessions share its process /
 *     OAuth state / `FileReadCache` / hierarchy-memory parse.
 *   - HTTP request bodies are forwarded as ACP NDJSON over the child's stdin.
 *   - Child stdout NDJSON notifications publish onto each session's
 *     `EventBus`; HTTP SSE subscribers (`GET /session/:id/events`) drain
 *     it. Cross-client fan-out + `Last-Event-ID` reconnect supported.
 *   - Multi-client requests against the same session serialize through this
 *     bridge (FIFO; honors ACP's "one active prompt per session" invariant).
 *     Different sessions on the same channel can prompt concurrently —
 *     the ACP layer demultiplexes by sessionId.
 *
 * Stage 2 replaces the spawn step with an in-process call into core's
 * ACP-equivalent API. The `AcpSessionBridge` interface stays the same so HTTP
 * route handlers don't need to change.
 *
 * 日本語
 * Stage 1 の HTTP→ACP ブリッジのファクトリと補助関数群。
 *
 * アーキテクチャ:
 *   - **1 ブリッジ = 1 ワークスペースランタイム**: 各ブリッジは生成時に 1 つの正規化済み
 *     ワークスペースパス（`BridgeOptions.boundWorkspace`）に束縛される。`spawnOrAttach` は
 *     必ずそのワークスペースを対象とし、別ワークスペースへの要求は `WorkspaceMismatchError` を投げる。
 *     複数ワークスペースを扱うデーモンは、登録済みランタイムごとに 1 ブリッジを持ち、振り分け前にブリッジを選ぶ。
 *   - ブリッジあたり `qwen --acp` 子プロセスは最大 1 つ。セカンダリのデーモンルーティングは
 *     信頼済みのランタイム付き作業だけを受け付け、必要時に子を起動する。プライマリは旧互換のため
 *     事前起動（preheat）されることがある。複数セッションは `connection.newSession()` で 1 つの子に
 *     多重化され、プロセス / OAuth 状態 / `FileReadCache` / 階層メモリの解析結果を共有する。
 *   - HTTP リクエスト本文は、子の stdin へ ACP の NDJSON として転送される。
 *   - 子の stdout からの NDJSON 通知は各セッションの `EventBus` に発行され、HTTP SSE 購読者
 *     （`GET /session/:id/events`）がそれを読み出す。複数クライアントへの配信（fan-out）と
 *     `Last-Event-ID` による再接続に対応。
 *   - 同一セッションへの複数クライアントからの要求は、このブリッジで直列化される（FIFO。ACP の
 *     「セッションごとにアクティブなプロンプトは 1 つ」という不変条件を守る）。同じチャネル上の
 *     別セッションは並行してプロンプトできる（ACP 層が sessionId で振り分ける）。
 *
 * Stage 2 では起動（spawn）処理を core の ACP 相当 API へのプロセス内呼び出しに置き換える。
 * `AcpSessionBridge` インターフェースは変わらないので、HTTP ルートハンドラーは変更不要。
 */

// 【補足】ChannelInfo: 1 つのチャネル（= `qwen --acp` 子プロセス 1 個との接続）に関する
// ブリッジ側の管理情報。どのセッションが乗っているか、進行中の復元/生成、隔離（quarantine）状態などを持つ。
interface ChannelInfo {
  readonly harness: HarnessChannel;
  readonly id: string;
  readonly channel: AcpChannel;
  readonly connection: ClientSideConnection;
  /** Shared BridgeClient — its methods route ACP params by sessionId. （共有の BridgeClient。メソッドは sessionId で ACP パラメータを振り分ける。） */
  client: BridgeClient;
  // One bridge owns one workspace runtime, so bridge-scoped `boundWorkspace` is
  // the source of truth and every channel in this bridge inherits it.
  // Per-channel storage would suggest variance the bridge doesn't allow;
  // keeping it out makes the runtime boundary visible at the type level.
  // 日本語
  // 1 ブリッジが 1 ワークスペースランタイムを所有するので、ブリッジ単位の `boundWorkspace` が
  // 唯一の正であり、このブリッジ内のすべてのチャネルがそれを継承する。
  // チャネルごとに持たせると「チャネルごとに違いうる」と誤解させるため、あえて持たせず、
  // ランタイムの境界を型レベルで見えるようにしている。
  /**
   * Live session ids multiplexed on this channel. Updated when
   * `doSpawn` registers a new session and when `killSession` /
   * `channel.exited` removes one. When the set drops to empty under
   * `killSession`, the workspace idle policy is scheduled via
   * `startIdleTimer`; `killChannelWithLog` / `reapPendingEmptyChannel`
   * are the actual `isDying = true` set-sites on that path, and
   * `channel.kill()` is awaited there. `channelInfo` itself is left
   * pointing at the dying channel until `channel.exited` fires (see
   * BkUyD invariant on `HarnessChannel.isDying`).
   *
   * 日本語
   * このチャネルに多重化されている生存中のセッション ID。`doSpawn` が新セッションを登録したときと、
   * `killSession` / `channel.exited` が除去したときに更新される。`killSession` で空になると
   * `startIdleTimer` でワークスペースのアイドルポリシーがスケジュールされる。その経路で実際に
   * `isDying = true` を設定するのは `killChannelWithLog` / `reapPendingEmptyChannel` で、
   * そこで `channel.kill()` を await する。`channelInfo` 自体は `channel.exited` が発火するまで
   * 終了中のチャネルを指したまま残る（`HarnessChannel.isDying` の BkUyD 不変条件を参照）。
   */
  sessionIds: Set<string>;
  /**
   * Restore calls currently executing on this channel but not yet registered
   * in `sessionIds`. Used to avoid killing the shared channel when one pending
   * restore fails while another is still healthy.
   *
   * 日本語
   * このチャネル上で実行中だが、まだ `sessionIds` に登録されていない復元呼び出し。
   * 保留中の復元の 1 つが失敗しても、別の復元が健全なら共有チャネルを殺さないために使う。
   */
  pendingRestoreIds: Set<string>;
  /**
   * `newSession` calls currently executing on this channel but not yet
   * registered in `sessionIds`. This is channel-scoped so one workspace/thread
   * spawn cannot keep another empty failed channel alive.
   *
   * 日本語
   * このチャネル上で実行中だが、まだ `sessionIds` に登録されていない `newSession` 呼び出しの数。
   * チャネル単位にしているのは、あるワークスペース/スレッドの起動が、別の失敗済みの空チャネルを
   * 生かし続けないようにするため。
   */
  sessionSpawnsInFlight: number;
  /** Background MCP discovery started by the workspace initialize control. （ワークスペース初期化制御が開始したバックグラウンドの MCP 探索。） */
  workspaceMcpDiscoveryInFlight: boolean;
  workspaceMcpDiscoveryTimer?: NodeJS.Timeout;
  workspaceMcpDiscoveryRequested: boolean;
  workspaceMcpAuthenticationServerNames: Set<string>;
  workspaceMcpAuthenticationTimers: Map<string, NodeJS.Timeout>;
  workspaceMcpAuthenticationReleases: Map<string, () => void>;
  /**
   * Session ids whose restore hit its public deadline and whose underlying
   * ACP request has not settled yet. Non-empty means "this channel is still
   * carrying hidden work we cannot cancel", which is a reason to reap once
   * visible work drains — closing the transport is the only lever that breaks
   * a permanently hung request. It clears on real settlement, so a channel
   * whose late restore resolved cleanly returns to the configured idle
   * policy instead of being condemned by a timeout it already recovered from.
   *
   * 日本語
   * 公開期限（public deadline）を過ぎたが、下層の ACP リクエストがまだ決着していない復元の
   * セッション ID。空でない＝「キャンセルできない隠れた作業をまだ抱えている」ことを意味し、
   * 見えている作業がはけたら回収（reap）する理由になる。永久にハングしたリクエストを断ち切れる手段は
   * トランスポートを閉じることだけだから。実際に決着すればクリアされるので、遅れて正常に
   * 完了した復元のチャネルは、すでに回復したタイムアウトで処刑されず、通常のアイドルポリシーに戻る。
   */
  unsettledAbandonedRestores: Set<string>;
  /**
   * Abandoned restore ids that outlived their settlement grace. Fresh session
   * work is refused while this is non-empty so the channel can drain and be
   * recycled; existing sessions keep working on a single-factory Bridge, while
   * a paired Bridge drains and retires the channel.
   *
   * 日本語
   * 決着の猶予期間（settlement grace）を超えても残っている、放棄された復元 ID。これが空でない間は
   * 新しいセッション作業を拒否し、チャネルを排出（drain）して再利用（recycle）できるようにする。
   * 単一ファクトリのブリッジでは既存セッションは動き続け、ペア構成のブリッジではチャネルを排出して退役させる。
   */
  overdueAbandonedRestores: Set<string>;
  /** Grace timers armed at restore abandonment, keyed by session id. （復元放棄時に設定した猶予タイマー。キーはセッション ID。） */
  restoreSettlementTimers: Map<string, NodeJS.Timeout>;
  /** Timed-out newSession requests whose underlying ACP call is still live. （タイムアウトしたが下層の ACP 呼び出しがまだ生きている newSession 要求。） */
  unsettledAbandonedNewSessions: Set<symbol>;
  /** Abandoned newSession requests that outlived one further init budget. （さらに 1 回分の初期化予算を超えて残った、放棄済み newSession 要求。） */
  overdueAbandonedNewSessions: Set<symbol>;
  /** Grace timers armed at newSession abandonment. （newSession 放棄時に設定した猶予タイマー。） */
  newSessionSettlementTimers: Map<symbol, NodeJS.Timeout>;
  /** A late-created session could not be closed deterministically. （遅れて作成されたセッションを確実に閉じられなかったことを示す。） */
  newSessionCleanupFailed: boolean;
  /**
   * No fresh session work may enter. Existing sessions stay usable on a
   * single-factory Bridge; a paired Bridge drains and retires the channel.
   *
   * 日本語
   * 新しいセッション作業を一切受け入れない状態。単一ファクトリのブリッジでは既存セッションは
   * 使い続けられ、ペア構成のブリッジではチャネルを排出して退役させる。
   */
  isQuarantined: boolean;
  /** Paired Bridges only: the quarantine episode this channel is in. （ペア構成のブリッジのみ: このチャネルが属する隔離エピソード。） */
  quarantine?: ChannelQuarantine;
  /** Revisions of workspace changes this channel did not acknowledge. （このチャネルが受領確認しなかったワークスペース変更のリビジョン。） */
  workspaceChangesMissing?: Set<number>;
  /**
   * Revision of a missing change that tightened permissions. A session whose
   * restore or creation lands on this channel afterwards is fenced too.
   *
   * 日本語
   * 欠落した変更のうち権限を厳しくしたもののリビジョン。この後にこのチャネルへ復元・生成された
   * セッションも同様に隔離（fence）される。
   */
  workspaceChangeFence?: number;
  approvalModeReload: { generation: number; inFlight: number };
  /**
   * The user-language change last sent to this channel, settled either way,
   * so a session request on a new Managed channel waits for it rather than
   * sending it again.
   *
   * 日本語
   * このチャネルへ最後に送ったユーザー言語の変更（成否にかかわらず決着済み）。新しい Managed チャネル上の
   * セッション要求は、それを再送せずに完了を待つ。
   */
  userLanguageDelivery?: Promise<void>;
}

/**
 * A paired channel's quarantine, from the moment it first stops taking fresh
 * sessions until its process tree is confirmed gone. While it lasts the
 * channel admits no new prompt, message from another session or side request,
 * and a background notification turn only until its termination starts; its
 * engine admits no fresh session — even after termination starts, because a
 * child that has not exited may still hold work nobody can cancel.
 *
 * 日本語
 * ペア構成チャネルの隔離状態。初めて新規セッションを受け付けなくなった瞬間から、プロセスツリーの
 * 消滅が確認されるまで続く。その間チャネルは、新しいプロンプト・他セッションからのメッセージ・
 * サイドリクエストを受け付けず、バックグラウンド通知ターンも終了処理開始までしか受け付けない。
 * エンジンも新規セッションを受け付けない — 終了処理開始後も同様。終了していない子は誰にも
 * キャンセルできない作業を抱えている可能性があるため。
 */
interface ChannelQuarantine {
  readonly startedAt: number;
  /** The first cause, kept for refusals once the flags no longer say. （最初の原因。フラグから原因が読めなくなっても拒否理由として使うため保持する。） */
  readonly reason: BridgeChannelUnavailableReason;
  /** Armed once at the start; activity never re-arms it. （開始時に 1 回だけ設定され、活動があっても再設定されない。） */
  drainTimer?: NodeJS.Timeout;
  exitTimer?: NodeJS.Timeout;
  /** Not confirmed gone one budget after termination; operators must act. （終了処理から 1 予算分経っても消滅が確認できない。運用者の対応が必要。） */
  exitUnverified: boolean;
}

// 【補足】SessionEntry: ブリッジが管理する 1 セッション分の状態。チャネル、イベントバス、
// プロンプトキュー、保留中の対話（権限要求など）、成果物ストア、自動クローズ判定用の情報などを持つ。
// Java で言えばセッションごとの可変 DTO + 状態オブジェクト。セッション ID → SessionEntry の Map で保持される。
interface SessionEntry {
  mcpAppCalls?: Map<string, { clientId: string; cancel: () => void }>;
  sessionId: string;
  workspaceCwd: string;
  effectiveCwd: string;
  createdAt: string;
  displayName?: string;
  /** Id of the session that spawned this one (via `create_sub_session`).
   * Immutable — written once at creation, never on attach. Absent for a
   * top-level session. */
  // （上の JSDoc の訳）このセッションを（`create_sub_session` で）生成した親セッションの ID。
  // 不変 — 生成時に 1 度だけ書かれ、アタッチ時には書かれない。トップレベルのセッションでは未設定。
  parentSessionId?: string;
  /** Immutable creator attribution, persisted in the transcript when present. （不変の作成者情報。存在すればトランスクリプトに永続化される。） */
  sourceType?: string;
  sourceId?: string;
  managedConversationBinding?: {
    expectation: BridgeConversationDirectoryExpectation;
    released: boolean;
  };
  /** Worktree isolation metadata, when created with worktree param. （worktree パラメータ付きで作成された場合の worktree 分離メタデータ。） */
  worktree?: {
    slug: string;
    path: string;
    branch: string;
    baseCommit?: string;
    baseBranch?: string;
  };
  /** Branch metadata, when created with branch param. （branch パラメータ付きで作成された場合のブランチ情報。） */
  branch?: { name: string; baseBranch: string; baseCommit?: string };
  /** Start commit captured at creation for a plain session (no branch/worktree). （通常セッション（branch/worktree なし）の作成時に記録した開始コミット。） */
  baseCommit?: string;
  /** GitHub PRs bound via updateSessionMetadata, in binding order. （updateSessionMetadata で紐付けた GitHub PR。紐付け順。） */
  prs?: SessionPrInfo[];
  channel: AcpChannel;
  connection: ClientSideConnection;
  /** Per-session event bus drives `GET /session/:id/events`. （セッションごとのイベントバス。`GET /session/:id/events` を駆動する。） */
  events: EventBus;
  /** Per-session structured artifact registry. （セッションごとの構造化成果物（artifact）レジストリ。） */
  artifacts: SessionArtifactStore;
  artifactWorkspaceCwd: string;
  artifactWorkspaceReady: boolean;
  prepareArtifactWorkspace?: () => Promise<void>;
  artifactWorkspacePreparation?: Promise<void>;
  deferredArtifactBatches: BridgeClientDeferredArtifactBatch[];
  deferredArtifactInputCount: number;
  pendingArtifactRestore?: {
    snapshot?: RebuiltSessionArtifactSnapshot;
    replayUpdates: SessionUpdate[];
    warnings: string[];
  };
  /** Session-owned temporary attachment referenced by prompts and SSE events. （プロンプトや SSE イベントから参照される、セッション所有の一時添付ファイル。） */
  attachments: SessionAttachmentStore;
  /** Sticky in-memory health state for the session's transcript recorder. （このセッションのトランスクリプト記録器の健全性。一度劣化すると戻らないメモリ上の状態。） */
  recordingDegraded: boolean;
  /** Set synchronously while agent-owned state and its writer lease close. （エージェント所有の状態と書き込みリースを閉じている間、同期的に立てるフラグ。） */
  closing: boolean;
  deleteCloseUnconfirmed?: boolean;
  /** Tail of cwd changes that direct shell commands must not overtake. （直接実行のシェルコマンドが追い越してはならない cwd 変更の末尾 Promise。） */
  cwdChangeQueue: Promise<void>;
  /** Odd during a physical cd; advances again on settlement. （物理的な cd の最中は奇数。決着時にさらに進む。） */
  cwdChangeEpoch: number;
  /**
   * Tail of the per-session prompt queue. Each new prompt chains off the
   * resolved (or rejected) state of this promise so prompts run one at a
   * time in arrival order. Always resolves — failures are swallowed at the
   * tail so a prior failure doesn't block subsequent prompts; the original
   * caller still observes the rejection on its own returned promise.
   *
   * 日本語
   * セッションごとのプロンプトキューの末尾（tail）。新しいプロンプトはこの Promise の
   * 解決（または拒否）後に連結されるので、到着順に 1 つずつ実行される。常に resolve する —
   * 失敗は末尾で握りつぶし、前の失敗が後続を止めないようにする。元の呼び出し元は自分に返された
   * Promise で拒否を観測できる。
   * 【補足】Promise チェーンで実装した非同期ミューテックス/キュー。Java の単一スレッド Executor に相当。
   */
  promptQueue: Promise<void>;
  /**
   * Settled state of the last admitted rewind. A rewind waits its turn on
   * `promptQueue` and cannot be taken back once admitted, so a listing of
   * rewindable history answered ahead of it would describe turns the
   * bridge has already agreed to drop; such listings wait for this. Always
   * resolves — a failed rewind must not block later listings.
   *
   * 日本語
   * 最後に受理された巻き戻し（rewind）の決着状態。rewind は `promptQueue` で順番を待ち、受理後は
   * 取り消せない。そのため、それより先に答えた「巻き戻し可能な履歴」一覧は、ブリッジがすでに
   * 破棄に同意したターンを含んでしまう。そうした一覧取得はこれを待つ。常に resolve する —
   * 失敗した rewind が後続の一覧取得を止めてはならない。
   */
  rewindTail: Promise<void>;
  /** Accepted prompts that have not settled yet (queued + active). （受理済みでまだ決着していないプロンプト数（キュー待ち + 実行中）。） */
  pendingPromptCount: number;
  /** Invalidates continuation pre-checks when cancellation starts. （キャンセル開始時に、継続（continuation）の事前チェックを無効化するための世代番号。） */
  cancelGeneration: number;
  deferredRestoreAskUserQuestionPrompts?: Map<string, string>;
  pendingAgentNotificationCount: number;
  /**
   * Requests other than turns that the child is still answering for this
   * Session: content generation, side questions, recaps, fork launches,
   * workflow actions and goal control. A quarantine drain waits for them.
   *
   * 日本語
   * ターン以外で、子プロセスがこのセッションのためにまだ応答中のリクエスト: コンテンツ生成、
   * サイド質問（btw）、要約（recap）、フォーク起動、ワークフロー操作、ゴール制御。隔離時の排出はこれらを待つ。
   */
  sideRequestCount: number;
  /**
   * Optional prompt terminal ledger sink (injected via BridgeOptions).
   * Best-effort synchronous appends; absence keeps pre-existing behavior.
   *
   * 日本語
   * 任意のプロンプト終端台帳（ledger）の出力先（BridgeOptions から注入）。
   * ベストエフォートの同期追記。未設定なら従来どおりの挙動。
   */
  promptLedger?: PromptLedgerSink;
  /**
   * Last hold set the owning child reported for this Session, or `null` while
   * the channel has negotiated reporting but has not yet been heard from.
   *
   * `null` (unknown) reads as *retained*, never as idle — but it is also the
   * state that makes the daemon go ask, rather than a state it sits in
   * forever. A channel that never negotiated leaves this `null` too; the
   * `HarnessChannel.activeWork` presence check is what separates the two.
   *
   * 日本語
   * 所有する子プロセスがこのセッションについて最後に報告した保持（hold）の集合。チャネルが報告機能を
   * ネゴシエート済みだがまだ報告が無い間は `null`。
   *
   * `null`（不明）は「保持中」と読み、決してアイドル扱いしない — ただしこれは、デーモンが問い合わせに
   * 行くきっかけとなる状態でもあり、永遠に留まる状態ではない。ネゴシエートしなかったチャネルでも
   * `null` のままだが、両者は `HarnessChannel.activeWork` の有無で区別する。
   */
  childHolds: Map<string, ActiveWorkHoldCategory> | null;
  /** `Date.now()` of the snapshot behind `childHolds`; null while unknown. （`childHolds` の元になったスナップショットの `Date.now()`。不明な間は null。） */
  childHoldsAt: number | null;
  /**
   * A close-if-unheld request is on the wire. Only one may be outstanding: on
   * timeout the daemon cannot tell whether the child already closed, so it
   * neither retries nor assumes — it clears this flag and lets the next
   * snapshot settle the question.
   *
   * 日本語
   * 「保持が無ければ閉じる（close-if-unheld）」要求が送信中。同時に 1 つまで: タイムアウト時に
   * デーモンは子がすでに閉じたか判断できないので、再試行も推測もせず、このフラグをクリアして
   * 次のスナップショットに判断を委ねる。
   */
  activeWorkCloseInFlight: boolean;
  /**
   * Consecutive conditional-close probes that produced no answer. A run
   * counter, not a lifetime total. Cleared whenever the daemon learns the
   * world moved on — the child answering a probe either way, a snapshot
   * reporting held work, or a snapshot omitting the Session because the child
   * has let go of it — so a Session that recovers visibly is probed again on
   * the next snapshot with no memory of the earlier failures. One that
   * recovers silently produces none of those and is probed again when the
   * rung expires instead; see `activeWorkCloseRetryAt`.
   *
   * 日本語
   * 応答が得られなかった条件付きクローズ問い合わせ（probe）の連続回数。生涯合計ではなく連続回数。
   * 状況が変わったとデーモンが知った時点でクリアされる — 子がどちらかの結果で応答した、スナップショットが
   * 保持中の作業を報告した、子がセッションを手放してスナップショットから消えた、など。こうして目に見えて
   * 回復したセッションは、過去の失敗を忘れて次のスナップショットで再び問い合わせられる。黙って回復した
   * セッションはどれも起きないので、段階（rung）の期限切れ時に再問い合わせされる。`activeWorkCloseRetryAt` 参照。
   */
  activeWorkCloseFailures: number;
  /**
   * Epoch ms before which `entryIsAutoCloseCandidate` suppresses a probe.
   * Derived from `activeWorkCloseFailures` via `activeWorkCloseRetryDelayMs`;
   * `null` while probing stays immediate. Gated at the candidacy check rather
   * than inside the probe so the reaper's own log line stops firing too —
   * a suppressed probe that still announced itself would read as progress.
   *
   * 日本語
   * この時刻（エポックミリ秒）より前は `entryIsAutoCloseCandidate` が問い合わせを抑止する。
   * `activeWorkCloseFailures` から `activeWorkCloseRetryDelayMs` で導出され、即時問い合わせの間は `null`。
   * 問い合わせ内部ではなく候補判定で抑止するのは、回収処理（reaper）自身のログも止めるため —
   * 抑止された問い合わせがログを出し続けると、進捗しているように見えてしまう。
   */
  activeWorkCloseRetryAt: number | null;
  /**
   * Detailed list of prompts accepted into the FIFO queue. Each entry
   * carries its `promptId`, summary, and an `abortController` so the
   * `removePendingPrompt` API can cancel specific items. The currently
   * running prompt has `state: 'running'`; waiting prompts have
   * `state: 'queued'`. Entries are removed in the `result.finally()`
   * tail of `sendPrompt`.
   *
   * 日本語
   * FIFO キューに受理されたプロンプトの詳細一覧。各エントリは `promptId`、要約、`abortController` を持ち、
   * `removePendingPrompt` API で特定の項目をキャンセルできる。実行中のプロンプトは `state: 'running'`、
   * 待機中は `state: 'queued'`。エントリは `sendPrompt` の `result.finally()` 末尾で取り除かれる。
   */
  pendingPromptList: PendingPromptEntry[];
  /** Recent formal terminals bridge-published before transcript visibility. （トランスクリプトに見える前にブリッジが発行した、最近の正式な終端状態。） */
  terminalTurnStatuses: Map<string, BridgeTurnStatus>;
  /**
   * promptIds whose overlay terminal was enriched with the child's persisted
   * `turn_result` by `getSessionTurnStatus`. Those entries fully answer a
   * status poll, so they can be served without re-scanning the child
   * transcript.
   *
   * 日本語
   * オーバーレイの終端状態が `getSessionTurnStatus` によって子の永続化済み `turn_result` で補強された
   * promptId の集合。これらは状態ポーリングに完全に答えられるので、子のトランスクリプトを再走査せずに返せる。
   */
  enrichedTerminalPromptIds: Set<string>;
  /**
   * Monotonic counter incremented when a successful rewind truncates this
   * session's history. `getSessionTurnStatus` captures it before scanning
   * the child transcript and discards the scanned outcome when the
   * generation moved, so a result rolled back by a concurrent rewind is
   * never cached or served.
   *
   * 日本語
   * 巻き戻しが成功してこのセッションの履歴が切り詰められるたびに増える単調カウンター。
   * `getSessionTurnStatus` は子のトランスクリプト走査前にこれを記録し、世代が進んでいたら走査結果を
   * 破棄する。並行した巻き戻しで取り消された結果をキャッシュしたり返したりしないため。
   */
  rewindGeneration: number;
  /** Bridge prompt that owns the child Guard wait for this FIFO. （この FIFO について、子の Guard 待機を所有するブリッジ側プロンプト。） */
  todoStopGuardAwaitingQueuedPromptOwnerPromptId?: string;
  /**
   * Mid-turn user messages pushed by the browser (`POST
   * /session/:id/mid-turn-message`) while a turn is running. The ACP child
   * drains these between tool batches via the `craft/drainMidTurnQueue`
   * ext-method so the model sees them before the turn ends. The queue is
   * accepted into only while the session is busy (`pendingPromptCount > 0`)
   * and reconciled when the session next goes idle — see the settle handler in
   * `sendPrompt`. Every accepted entry is daemon-owned and promoted into the
   * normal prompt FIFO if it remains undrained at idle.
   *
   * 日本語
   * ターン実行中にブラウザから送られたターン途中のユーザーメッセージ（`POST
   * /session/:id/mid-turn-message`）。ACP の子は `craft/drainMidTurnQueue` 拡張メソッドで
   * ツールバッチの合間にこれを取り出し、ターン終了前にモデルへ見せる。キューへの受理はセッションが
   * ビジー（`pendingPromptCount > 0`）の間のみで、次にアイドルになったときに整合（reconcile）される —
   * `sendPrompt` の決着ハンドラーを参照。受理された各エントリはデーモン所有で、アイドル時に
   * 取り出されずに残っていれば通常のプロンプト FIFO へ昇格する。
   */
  midTurnMessageQueue: MidTurnQueueEntry[];
  /** Drains that took messages and have not answered the child yet. （メッセージを取り出したが、まだ子へ応答していない drain の数。） */
  midTurnDrainsAnswering?: number;
  /** A send-now request held until those drains have answered. （それらの drain が応答し終えるまで保留される「今すぐ送信」要求。） */
  sendNowAfterDrains?: () => void;
  /**
   * Bounded ids either handed to the ACP child or explicitly deleted.
   * （訳）ACP の子へ渡したか、明示的に削除された ID（件数上限付き）。
   */
  settledMidTurnMessageIds: string[];
  /** Bounded ids promoted into the normal prompt FIFO. （通常のプロンプト FIFO へ昇格した ID（件数上限付き）。） */
  promotedMidTurnMessageIds: string[];
  /**
   * Per-session model/configuration FIFO. Prevents model changes and
   * model-dependent configuration changes from racing into the agent and
   * leaving it in non-deterministic state. Always resolves — failures are
   * swallowed at the tail like `promptQueue`.
   *
   * 日本語
   * セッションごとのモデル/設定変更用 FIFO。モデル変更や、モデルに依存する設定変更が競合して
   * エージェントへ届き、非決定的な状態になるのを防ぐ。常に resolve する — `promptQueue` と同様、失敗は末尾で握りつぶす。
   */
  modelChangeQueue: Promise<void>;
  /**
   * True while the bridge is driving a model roundtrip
   * (`setSessionModel` / `applyModelServiceId`) for this session. The
   * `current_model_update` extNotification demux in `BridgeClient` reads this
   * to SUPPRESS promotion of the agent's notification during a bridge-driven
   * change — the bridge publishes the authoritative `model_switched` itself,
   * so promoting the notification too would double-publish. In-session
   * `/model` (no bridge roundtrip) sees this false and IS promoted.
   *
   * 日本語
   * ブリッジがこのセッションのモデル変更の往復（`setSessionModel` / `applyModelServiceId`）を
   * 行っている間 true。`BridgeClient` の `current_model_update` 拡張通知の振り分けはこれを読み、
   * ブリッジ主導の変更中はエージェントからの通知の昇格を抑止する — ブリッジ自身が正式な
   * `model_switched` を発行するので、通知も昇格すると二重発行になる。セッション内の `/model`
   * （ブリッジの往復なし）ではこれが false なので昇格される。
   */
  modelRoundtripInFlight?: boolean;
  /** A2: true while the bridge drives an approval-mode roundtrip. （ブリッジが承認モード（approval mode）の往復を行っている間 true。） */
  approvalModeRoundtripInFlight?: boolean;
  /** §2.3: cached model id, updated by every `publishModelSwitched` call. （キャッシュされたモデル ID。`publishModelSwitched` のたびに更新。） */
  currentModelId?: string;
  /** §2.3: cached approval mode, updated by every `publishApprovalModeChanged` call. （キャッシュされた承認モード。`publishApprovalModeChanged` のたびに更新。） */
  currentApprovalMode?: string;
  planExecutionMode?: string;
  /** §2.3: monotonic counter bumped on every `model_switched` publish. （`model_switched` 発行ごとに増える単調カウンター。） */
  modelPublishGeneration: number;
  /** §2.3: monotonic counter bumped on every `approval_mode_changed` publish. （`approval_mode_changed` 発行ごとに増える単調カウンター。） */
  approvalModePublishGeneration: number;
  /** §2.2: true while a model reconciliation read is in flight. （モデルの整合（reconciliation）読み取り中は true。） */
  modelReconciliationInFlight?: boolean;
  /** §2.2: true while an approval-mode reconciliation read is in flight. （承認モードの整合読み取り中は true。） */
  approvalModeReconciliationInFlight?: boolean;
  /**
   * Per-session approval-mode FIFO. Mirrors `modelChangeQueue`:
   * serializes concurrent `setSessionApprovalMode` calls so two
   * `POST /session/:id/approval-mode` can't race their ACP roundtrip
   * + persist and publish an `approval_mode_changed` event whose
   * `next` mode disagrees with the mode the ACP child actually settled
   * on. Always resolves — failures swallowed at the tail like
   * `modelChangeQueue`.
   *
   * 日本語
   * セッションごとの承認モード FIFO。`modelChangeQueue` と同じ構造で、並行する
   * `setSessionApprovalMode` 呼び出しを直列化する。2 つの `POST /session/:id/approval-mode` が
   * ACP 往復 + 永続化を競合させ、ACP の子が実際に落ち着いたモードと食い違う `next` を持つ
   * `approval_mode_changed` イベントを発行するのを防ぐ。常に resolve する（`modelChangeQueue` と同様）。
   */
  approvalModeQueue: Promise<void>;
  /**
   * Cached "transport closed" promise. The first `sendPrompt` on a
   * session lazy-builds this from `channel.exited.then(throw)`; every
   * subsequent prompt's race uses the SAME promise so the listener
   * count on `channel.exited` stays at one regardless of how many
   * prompts run on the session over its lifetime.
   *
   * 日本語
   * キャッシュされた「トランスポート切断」Promise。セッション上の最初の `sendPrompt` が
   * `channel.exited.then(throw)` から遅延生成し、以降のプロンプトの競争（race）はすべて同じ Promise を使う。
   * こうすることで、セッションの生涯でプロンプトがいくつ走っても `channel.exited` のリスナー数は 1 つに保たれる。
   */
  transportClosedReject?: Promise<never>;
  /**
   * Permission requestIds belonging to this session, kept so cancelSession
   * + shutdown can resolve them as `cancelled` per ACP requirement
   * (cancelled prompt MUST resolve outstanding requestPermission with
   * outcome.cancelled).
   *
   * 日本語
   * このセッションに属する権限要求（permission）の requestId。cancelSession とシャットダウン時に
   * ACP の要件どおり `cancelled` として解決するために保持する（キャンセルされたプロンプトは、
   * 未解決の requestPermission を outcome.cancelled で解決しなければならない）。
   */
  pendingPermissionIds: Set<string>;
  /** Stores pending permissions/questions for the pollable runtime summary. （ポーリング可能なランタイム要約のために、保留中の権限要求/質問を保存する。） */
  pendingInteractions: Map<string, BridgePendingInteraction>;
  /**
   * Daemon-issued client ids currently known for this live session. HTTP
   * clients may echo one through `X-Qwen-Client-Id`; the bridge only treats
   * it as trusted originator metadata if it appears in this set.
   *
   * 日本語
   * このライブセッションで現在知られている、デーモン発行のクライアント ID。HTTP クライアントは
   * `X-Qwen-Client-Id` でそれをエコーできるが、ブリッジはこの集合に含まれる場合だけ信頼できる発信元情報として扱う。
   */
  clientIds: Map<string, number>;
  suspendedWorkflowApprovalRefs?: Map<string, Set<symbol>>;
  /**
   * Admitted id for the prompt currently running on this session. ACP enforces
   * one active prompt per session, and this bridge FIFO-serializes prompts, so
   * turn-scoped events can safely inherit this id.
   *
   * 日本語
   * このセッションで現在実行中のプロンプトの受理済み ID。ACP はセッションごとにアクティブなプロンプトを
   * 1 つに制限し、このブリッジも FIFO で直列化するので、ターン単位のイベントはこの ID を安全に引き継げる。
   */
  activePromptId?: string;
  /**
   * Originator for the prompt currently running on this session. ACP enforces
   * one active prompt per session, and this bridge FIFO-serializes prompts, so
   * inline session updates / permission requests can safely inherit this id.
   *
   * 日本語
   * このセッションで現在実行中のプロンプトの発信元。上と同じ理由で、インラインのセッション更新や
   * 権限要求はこの ID を安全に引き継げる。
   */
  activePromptOriginatorClientId?: string;
  /** True while a prompt is executing on the FIFO, regardless of whether
   *  an originator clientId is known. Used by the session reaper to avoid
   *  killing sessions mid-prompt. */
  // （上の JSDoc の訳）発信元の clientId が分かるかどうかにかかわらず、FIFO 上でプロンプト実行中は true。
  // セッション回収処理（reaper）がプロンプト途中のセッションを殺さないために使う。
  promptActive: boolean;
  /**
   * True while a child-driven Goal turn is running. Maintained by the
   * `_qwencode/start_turn` / `_qwencode/end_turn` (source `goal`)
   * notifications in `BridgeClient`; OR-ed into `hasActivePrompt`
   * summaries because Goal turns never flip `promptActive`.
   *
   * 日本語
   * 子プロセス主導の Goal ターンが実行中の間 true。`BridgeClient` の `_qwencode/start_turn` /
   * `_qwencode/end_turn`（source `goal`）通知で維持される。Goal ターンは `promptActive` を立てないので、
   * 要約の `hasActivePrompt` に OR で合成される。
   */
  goalTurnActive?: boolean;
  goalTurnId?: string;
  retiringGoalTurnId?: string;
  backgroundTurn?: BackgroundNotificationTurn;
  hasRunningBackgroundTasks?: boolean;
  backgroundAdmissionEpoch?: number;
  backgroundStartsSuspended?: boolean;
  /**
   * Revision of a missing change that tightened permissions: the session's
   * turns are cancelled and its permission requests refused.
   *
   * 日本語
   * 欠落した変更のうち権限を厳しくしたもののリビジョン。このセッションのターンはキャンセルされ、権限要求は拒否される。
   */
  workspaceChangeFence?: number;
  activePromptTerminal?: {
    promptId: string;
    promise: Promise<void>;
    resolve: () => void;
  };
  /** Terminal error from the prior turn, cleared when the next turn starts. （前のターンの終端エラー。次のターン開始時にクリア。） */
  turnError?: {
    message: string;
    code?: string;
    errorKind?: string;
  };
  /**
   * The journaled `turn_error` event behind `turnError`, when the failed
   * turn published one. A bounded refresh replays it onto persisted
   * history so the terminal survives a page refresh; any newer turn
   * terminal — or newer turn content about to be folded by a queued
   * terminal boundary — clears it so a stale error is never re-appended
   * after newer content. Not part of the session summary.
   *
   * 日本語
   * `turnError` の元になった、ジャーナル記録済みの `turn_error` イベント（失敗したターンが発行した場合）。
   * 上限付きリフレッシュがこれを永続化済み履歴の後ろに再生し、ページ更新後も終端が残るようにする。
   * より新しいターンの終端 — またはキュー済みの終端境界で畳み込まれようとしている新しいターン内容 — が
   * あればクリアし、古いエラーが新しい内容の後に再追加されないようにする。セッション要約には含まれない。
   */
  turnErrorEvent?: BridgeEvent;
  retryAllowed: boolean;
  /** Prompt id whose `prompt_cancelled` event has already been broadcast. （`prompt_cancelled` イベントをすでにブロードキャストしたプロンプト ID。） */
  cancelBroadcastPromptId?: string;
  /** Whether an id-less idle cancellation has already been broadcast. （ID なしのアイドル時キャンセルをすでにブロードキャストしたかどうか。） */
  cancelBroadcastWithoutPrompt?: boolean;
  /**
   * Count of times `spawnOrAttach` has returned `attached: true` for
   * this entry — i.e. a second-or-subsequent client claimed this
   * session under `sessionScope: 'single'`. Used by the disconnect-
   * reaper in `server.ts`: if the spawn-owner client disconnected
   * during the spawn handshake but another client has already
   * attached, the reaper must NOT tear the session down. The
   * increment + the killSession-skip-check both happen in the
   * synchronous portion of their respective async functions, so the
   * counter is observed atomically across the awaiting boundary.
   *
   * 日本語
   * このエントリに対して `spawnOrAttach` が `attached: true` を返した回数 — つまり
   * `sessionScope: 'single'` のもとで 2 番目以降のクライアントがこのセッションを取得した回数。
   * `server.ts` の切断回収処理で使う: 起動ハンドシェイク中に起動元クライアントが切断しても、
   * 別クライアントがすでにアタッチしていれば、回収処理はセッションを破棄してはならない。
   * 加算と killSession のスキップ判定はどちらも各 async 関数の同期部分で行われるので、
   * await 境界をまたいでもカウンターは原子的に観測される。
   * 【補足】Node.js はシングルスレッドのイベントループなので、await を挟まない区間は他の処理に割り込まれない。
   */
  attachCount: number;
  /**
   * Per-clientId attach reference ledger. Every `attachCount`
   * contribution that materialized into a registered clientId is
   * recorded here; `detachClient` may only decrement `attachCount`
   * by releasing a ref from this ledger. Owner-style registrations
   * (spawn owner, restore initiator) never contribute to
   * `attachCount` and are deliberately absent, so a detach with an
   * owner clientId — or a duplicate/unknown/anonymous detach —
   * cannot steal another attacher's count.
   *
   * 日本語
   * clientId ごとのアタッチ参照台帳。登録済み clientId として実体化した `attachCount` への寄与は
   * すべてここに記録され、`detachClient` はこの台帳の参照を解放することでのみ `attachCount` を減らせる。
   * 所有者型の登録（起動元、復元の開始者）は `attachCount` に寄与せず意図的に含まれないので、
   * 所有者の clientId での切り離しや、重複/不明/匿名の切り離しが他のアタッチ者のカウントを奪うことはない。
   */
  attachRefs: Map<string, number>;
  /**
   * BkwQP: tombstone for the spawn-owner-disconnect path. When the
   * spawn owner's HTTP response can't be written and they call
   * `killSession({ requireZeroAttaches: true })` but the bail
   * triggers (because some other client already bumped
   * `attachCount`), set this flag — it remembers the spawn owner
   * wanted the session reaped. A later `detachClient()` that brings
   * `attachCount` back to 0 then completes the deferred reap. Stays
   * `false` for sessions the spawn owner never tried to kill, so
   * `detachClient` of a transient attach doesn't reap a still-valid
   * session.
   *
   * 日本語
   * BkwQP: 起動元切断経路の墓標（tombstone）。起動元の HTTP 応答が書けず
   * `killSession({ requireZeroAttaches: true })` を呼んだが、（他のクライアントがすでに
   * `attachCount` を増やしていたため）中止条件に当たった場合にこのフラグを立て、起動元が回収を
   * 望んでいたことを覚えておく。後で `detachClient()` が `attachCount` を 0 に戻すと、延期された回収を完了する。
   * 起動元が殺そうとしなかったセッションでは `false` のままなので、一時的なアタッチの切り離しで
   * まだ有効なセッションが回収されることはない。
   */
  spawnOwnerWantedKill: boolean;
  /**
   * ACP state captured at `session/load` / `session/resume` time so
   * late attachers (existing-byId early-return + coalesced restore
   * waiters) get the same payload the original restore caller did.
   * `undefined` for sessions created via `doSpawn` — those have never
   * had an ACP load/resume response, so attaches return `state: {}`.
   *
   * 日本語
   * `session/load` / `session/resume` 時に取得した ACP 状態。遅れてアタッチした者（既存 ID の
   * 早期リターンや、合流した復元の待機者）にも、元の復元呼び出し元と同じペイロードを返すため。
   * `doSpawn` で作成したセッションでは `undefined` — ACP の load/resume 応答が無いので、アタッチは `state: {}` を返す。
   */
  restoreState?: BridgeSessionState;
  generatedUi?: BridgeSession['generatedUi'];
  generatedUiReceiptKnown?: true;
  generatedUiRefreshGeneration?: number;
  /** Response-mode `session/load` can return a partial replay prefix. （応答モードの `session/load` は部分的なリプレイ接頭辞を返すことがある。） */
  restoreReplayPartial?: true;
  restoreReplayError?: string;
  restoreHistoryHasMore?: true;
  restoreHistoryAnchorRecordId?: string;
  /**
   * Most recent heartbeat across any client on this session (Date.now()
   * epoch ms). Set on every `recordHeartbeat` call regardless of whether
   * the caller identified themselves; consumed by diagnostics and
   * revocation policy. Undefined until the first heartbeat lands.
   *
   * 日本語
   * このセッションの任意のクライアントからの最新ハートビート（Date.now() のエポックミリ秒）。
   * 呼び出し元が名乗ったかどうかに関係なく `recordHeartbeat` のたびに設定され、診断と失効（revocation）
   * ポリシーで使われる。最初のハートビートが届くまでは undefined。
   */
  sessionLastSeenAt?: number;
  /**
   * Per-`clientId` last heartbeat (Date.now() epoch ms). Only populated
   * when the heartbeat carried a trusted `X-Qwen-Client-Id`. Entries are
   * dropped together with the parent session — revocation policy will
   * own per-client eviction.
   *
   * 日本語
   * `clientId` ごとの最新ハートビート（Date.now() のエポックミリ秒）。ハートビートが信頼済みの
   * `X-Qwen-Client-Id` を持っていた場合だけ記録される。エントリは親セッションと一緒に破棄される —
   * クライアント単位の追い出しは失効ポリシーが担う予定。
   */
  clientLastSeenAt: Map<string, number>;
  /**
   * Strictly monotonic activity watermark (Date.now() epoch ms), advanced
   * once when a prompt that reached `running` publishes its first formal
   * terminal. Projected as `BridgeSessionSummary.updatedAt` so clients can
   * refresh session recency from the memory-only live-state route instead of
   * rescanning the persisted catalog after each turn.
   *
   * Bridge-local and deliberately not a persistence acknowledgement: the
   * recorder writes turn results through a serialized async queue, so a
   * terminal only proves the daemon observed the running attempt settle.
   * Undefined until the first running turn settles in this bridge.
   *
   * 日本語
   * 厳密に単調増加する活動の水位（Date.now() のエポックミリ秒）。`running` に到達したプロンプトが
   * 最初の正式な終端を発行したときに 1 回進む。`BridgeSessionSummary.updatedAt` として公開され、
   * クライアントは各ターン後に永続化カタログを再走査せず、メモリ上のライブ状態ルートからセッションの
   * 新しさを更新できる。
   *
   * ブリッジローカルの値であり、意図的に永続化の確認応答ではない: 記録器は直列化された非同期キューで
   * ターン結果を書くので、終端が証明するのは「デーモンが実行中の試行の決着を観測した」ことだけ。
   * このブリッジで最初の実行中ターンが決着するまでは undefined。
   */
  lastTurnEndedAtMs?: number;
  /**
   * DAEMON-005: timestamp (Date.now()) when the last prompt settled with no
   * active subscriber attached, or `null` when no deferred close is pending.
   * Used by `entryIsAutoCloseCandidate` to hold the session open during the
   * `sessionPromptSettledCloseGraceMs` window so poll-based clients can
   * reconnect without triggering a session-rebuild epoch_reset resync.
   *
   * 日本語
   * DAEMON-005: 購読者（subscriber）が誰もいない状態で最後のプロンプトが決着した時刻（Date.now()）。
   * 延期されたクローズが無ければ `null`。`entryIsAutoCloseCandidate` が
   * `sessionPromptSettledCloseGraceMs` の期間セッションを開いたままにするために使い、ポーリング型
   * クライアントがセッション再構築（epoch_reset の再同期）を起こさずに再接続できるようにする。
   */
  promptSettledAt: number | null;
  /** Timer handle for the deferred `maybeCloseIdleSession` scheduled by
   * `schedulePromptSettledClose`. `undefined` when grace is 0 or no close
   * is pending. Cancelled by `clearPromptSettledClose` when a subscriber
   * reconnects or the session is explicitly closed / killed. */
  // （上の JSDoc の訳）`schedulePromptSettledClose` がスケジュールした、遅延 `maybeCloseIdleSession` のタイマー。
  // 猶予が 0 か、保留中のクローズが無ければ `undefined`。購読者の再接続、またはセッションの明示的な
  // クローズ/kill 時に `clearPromptSettledClose` がキャンセルする。
  promptSettledCloseTimer: ReturnType<typeof setTimeout> | undefined;
}

// 【補足】環境変数 QWEN_SERVE_DEBUG が '0'/'false'/'off'/'no' 以外の値なら、qwen serve のデバッグ出力を stderr に書く。
function isServeDebugLoggingEnabled(): boolean {
  const value = process.env['QWEN_SERVE_DEBUG'];
  if (!value) return false;
  return !['0', 'false', 'off', 'no'].includes(value.trim().toLowerCase());
}

function writeServeDebugLine(message: string): void {
  if (!isServeDebugLoggingEnabled()) return;
  writeStderrLine(`qwen serve debug: ${message}`);
}

const MAX_DISPLAY_NAME_LENGTH = 256;

/**
 * Upper bound on how many prompt content blocks the bridge echoes per
 * prompt. A programmatically-generated prompt with thousands of small
 * blocks would otherwise trigger thousands of synchronous `publish()`
 * fan-outs (each up to the per-bus subscriber cap) and flood the
 * replay ring, evicting real history for every SSE subscriber. 256 is
 * far above any human-authored prompt's block count.
 *
 * 日本語
 * 1 プロンプトあたりにブリッジがエコーするコンテンツブロック数の上限。プログラムで生成された、
 * 小さなブロックを何千個も含むプロンプトだと、何千回もの同期的な `publish()` 配信
 * （それぞれバスごとの購読者上限まで）が起き、リプレイ用リングバッファ（ring）が溢れて、
 * すべての SSE 購読者の本物の履歴が追い出されてしまう。256 は人間が書くプロンプトのブロック数を大きく上回る。
 */
const MAX_ECHO_CONTENT_BLOCKS = 256;

// 【補足】権限要求への応答（response）から、メタデータとして記録すべきフィールドを抜き出す小さなヘルパー群が以下に続く。
// parseWorkspaceMemory*Result 系は、ワークスペースメモリ（remember/forget/dream）の ACP 拡張応答を検証して型付きの値に変換する。
function extractPermissionResponseMetadata(
  response: unknown,
): Readonly<Record<string, unknown>> | undefined {
  if (response === null || typeof response !== 'object') return undefined;
  const metadata: Record<string, unknown> = {};
  const answers = (response as { readonly answers?: unknown }).answers;
  if (
    answers !== null &&
    typeof answers === 'object' &&
    !Array.isArray(answers)
  ) {
    const entries = Object.entries(answers as Record<string, unknown>);
    if (entries.every(([, v]) => typeof v === 'string')) {
      metadata['answers'] = answers;
    }
  }
  const expectedPlanExecutionMode = (
    response as { readonly expectedPlanExecutionMode?: unknown }
  ).expectedPlanExecutionMode;
  if (typeof expectedPlanExecutionMode === 'string') {
    metadata['expectedPlanExecutionMode'] = expectedPlanExecutionMode;
  }
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

function parseWorkspaceMemoryRememberResult(
  response: unknown,
): BridgeWorkspaceMemoryRememberResult {
  if (
    response === null ||
    typeof response !== 'object' ||
    Array.isArray(response)
  ) {
    throw new Error('Malformed workspace memory remember response');
  }
  const record = response as Record<string, unknown>;
  const summary = record['summary'];
  const filesTouched = record['filesTouched'];
  const touchedScopes = record['touchedScopes'];
  if (
    (summary !== undefined && typeof summary !== 'string') ||
    !Array.isArray(filesTouched) ||
    !filesTouched.every((file) => typeof file === 'string') ||
    !Array.isArray(touchedScopes) ||
    !touchedScopes.every((scope) => scope === 'user' || scope === 'project')
  ) {
    throw new Error('Malformed workspace memory remember response');
  }
  return {
    ...(summary === undefined ? {} : { summary }),
    filesTouched: filesTouched as string[],
    touchedScopes: touchedScopes as Array<'user' | 'project'>,
  };
}

function isBridgeAutoMemoryTopic(
  value: unknown,
): value is BridgeAutoMemoryTopic {
  return (
    value === 'user' ||
    value === 'feedback' ||
    value === 'project' ||
    value === 'reference'
  );
}

function touchedScopesFromTopics(
  topics: BridgeAutoMemoryTopic[],
): Array<'user' | 'project'> {
  const scopes = new Set<'user' | 'project'>();
  for (const topic of topics) {
    scopes.add(topic === 'user' || topic === 'feedback' ? 'user' : 'project');
  }
  return (['user', 'project'] as const).filter((scope) => scopes.has(scope));
}

function isBridgeMemoryScope(value: unknown): value is 'user' | 'project' {
  return value === 'user' || value === 'project';
}

function parseWorkspaceMemoryForgetMatch(
  value: unknown,
): BridgeWorkspaceMemoryForgetMatch | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (
    !isBridgeAutoMemoryTopic(record['topic']) ||
    typeof record['summary'] !== 'string' ||
    typeof record['filePath'] !== 'string'
  ) {
    return null;
  }
  return {
    topic: record['topic'],
    summary: record['summary'],
    filePath: record['filePath'],
  };
}

function parseWorkspaceMemoryForgetResult(
  response: unknown,
): BridgeWorkspaceMemoryForgetResult {
  if (
    response === null ||
    typeof response !== 'object' ||
    Array.isArray(response)
  ) {
    throw new Error('Malformed workspace memory forget response');
  }
  const record = response as Record<string, unknown>;
  const summary = record['summary'];
  const removedEntries = record['removedEntries'];
  const touchedTopics = record['touchedTopics'];
  const touchedScopes = record['touchedScopes'];
  const parsedRemovedEntries = Array.isArray(removedEntries)
    ? removedEntries.map(parseWorkspaceMemoryForgetMatch)
    : [];
  if (
    (summary !== undefined && typeof summary !== 'string') ||
    !Array.isArray(removedEntries) ||
    parsedRemovedEntries.some((entry) => entry === null) ||
    !Array.isArray(touchedTopics) ||
    !touchedTopics.every(isBridgeAutoMemoryTopic) ||
    (touchedScopes !== undefined &&
      (!Array.isArray(touchedScopes) ||
        !touchedScopes.every(isBridgeMemoryScope)))
  ) {
    throw new Error('Malformed workspace memory forget response');
  }
  const parsedTouchedTopics = touchedTopics as BridgeAutoMemoryTopic[];
  return {
    ...(summary === undefined ? {} : { summary }),
    removedEntries: parsedRemovedEntries as BridgeWorkspaceMemoryForgetMatch[],
    touchedTopics: parsedTouchedTopics,
    touchedScopes:
      touchedScopes === undefined
        ? touchedScopesFromTopics(parsedTouchedTopics)
        : (touchedScopes as Array<'user' | 'project'>),
  };
}

function parseWorkspaceMemoryDreamResult(
  response: unknown,
): BridgeWorkspaceMemoryDreamResult {
  if (
    response === null ||
    typeof response !== 'object' ||
    Array.isArray(response)
  ) {
    throw new Error('Malformed workspace memory dream response');
  }
  const record = response as Record<string, unknown>;
  const summary = record['summary'];
  const touchedTopics = record['touchedTopics'];
  const dedupedEntries = record['dedupedEntries'];
  if (
    (summary !== undefined && typeof summary !== 'string') ||
    !Array.isArray(touchedTopics) ||
    !touchedTopics.every(isBridgeAutoMemoryTopic) ||
    typeof dedupedEntries !== 'number' ||
    !Number.isFinite(dedupedEntries)
  ) {
    throw new Error('Malformed workspace memory dream response');
  }
  return {
    ...(summary === undefined ? {} : { summary }),
    touchedTopics: touchedTopics as BridgeAutoMemoryTopic[],
    dedupedEntries,
  };
}

// 【補足】プロンプトの _meta から入力注釈（input annotations）だけを取り出し、エコーイベントの _meta に引き継ぐ。
function pickUserInputEchoMeta(meta: unknown): Record<string, unknown> {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  const inputAnnotations = (meta as Record<string, unknown>)[
    DAEMON_INPUT_ANNOTATIONS_META_KEY
  ];
  return Array.isArray(inputAnnotations)
    ? { [DAEMON_INPUT_ANNOTATIONS_META_KEY]: inputAnnotations }
    : {};
}

/**
 * Echo a user prompt to the session bus so multi-client SSE subscribers
 * see the input alongside the agent response. Iterates content blocks
 * and emits one `user_message_chunk` per block, mirroring the shape the
 * agent itself emits in the cron path (`Session.ts` cron handler) and
 * the history-replay path (`HistoryReplayer`). The regular interactive
 * `Session#executePrompt` was the historical outlier — it forwarded
 * the prompt straight to the LLM without going through the session bus.
 *
 * Originator dedup: SDK consumers using `normalizeDaemonEvent` with
 * `suppressOwnUserEcho: true` skip the echo for the originator (the
 * envelope-level `originatorClientId` matches their own clientId).
 *
 * Anonymous-prompt caveat: a stable `X-Qwen-Client-Id` is a PRECONDITION
 * for that dedup. A prompt with no clientId (curl smoke / pre-registration
 * script) produces an envelope without `originatorClientId`, so
 * `suppressOwnUserEcho` has nothing to match and the originating connection
 * sees its own input echoed back. This is an accepted edge for
 * headless/anonymous callers; interactive multi-client UIs always carry a
 * clientId and are unaffected.
 *
 * Source marker: `_meta.source: 'bridge-echo'` lets downstream tooling
 * distinguish bridge-synthesized echoes from agent-emitted content if
 * needed (e.g., for replay-deduplication when the agent later catches
 * up and emits the same chunk through `HistoryReplayer`).
 *
 * 日本語
 * ユーザーのプロンプトをセッションバスへエコーし、複数クライアントの SSE 購読者がエージェントの応答と
 * 並べて入力も見られるようにする。コンテンツブロックを走査し、ブロックごとに 1 つの `user_message_chunk` を
 * 発行する。これはエージェント自身が cron 経路（`Session.ts` の cron ハンドラー）や履歴リプレイ経路
 * （`HistoryReplayer`）で発行する形と同じ。通常の対話的な `Session#executePrompt` は歴史的な例外で、
 * セッションバスを通さずプロンプトを直接 LLM へ渡していた。
 *
 * 発信元の重複排除: `normalizeDaemonEvent` を `suppressOwnUserEcho: true` で使う SDK 利用者は、
 * 自分が発信元のエコー（エンベロープの `originatorClientId` が自分の clientId と一致）をスキップする。
 *
 * 匿名プロンプトの注意点: 安定した `X-Qwen-Client-Id` がその重複排除の前提条件。clientId の無い
 * プロンプト（curl での疎通確認や登録前のスクリプト）は `originatorClientId` 無しのエンベロープになるので、
 * `suppressOwnUserEcho` は照合できず、発信元の接続に自分の入力がエコーされる。これはヘッドレス/匿名の
 * 呼び出し元では許容済みの挙動で、対話的なマルチクライアント UI は常に clientId を持つため影響を受けない。
 *
 * 発信元マーカー: `_meta.source: 'bridge-echo'` により、下流のツールは必要に応じてブリッジ合成のエコーと
 * エージェントが発行した内容を区別できる（例: 後でエージェントが追いつき `HistoryReplayer` 経由で同じ
 * チャンクを発行した場合のリプレイ重複排除）。
 */
function echoPromptToSessionBus(
  entry: SessionEntry,
  req: BridgePromptRequest,
  promptId: string,
  originatorClientId: string | undefined,
  displayText: string | undefined,
): void {
  // `PromptRequest.prompt` is a non-optional `ContentBlock[]` per the
  // ACP type contract — read it directly so a future SDK bump that
  // makes it optional surfaces as a TypeScript error rather than being
  // silently swallowed by an `unknown` cast.
  // `PromptRequest.prompt` is typed as a non-optional `ContentBlock[]`, so
  // TS guarantees the shape. The runtime `Array.isArray` guard (D6) is pure
  // defense-in-depth for a malformed HTTP body that slips past the type
  // contract — cheaper than a thrown `TypeError` mid-echo.
  // 日本語
  // ACP の型契約では `PromptRequest.prompt` は省略不可の `ContentBlock[]` — 直接読むことで、将来 SDK 更新で
  // 省略可能になった場合に `unknown` キャストで黙って握りつぶされず、TypeScript のエラーとして表面化する。
  // 型で形は保証されているので、実行時の `Array.isArray` ガード（D6）は、型契約をすり抜けた不正な HTTP
  // 本文に対する純粋な多層防御（defense-in-depth）— エコーの途中で `TypeError` を投げるより安上がり。
  const prompt = req.prompt;
  if (!Array.isArray(prompt) || prompt.length === 0) return;
  let displayTextPublished = false;
  const serverTimestamp = Date.now();
  const echoPrompt = prompt.slice(0, MAX_ECHO_CONTENT_BLOCKS);
  if (
    displayText &&
    !echoPrompt.some((part) => isRecord(part) && part['type'] === 'text')
  ) {
    const textPart = prompt
      .slice(MAX_ECHO_CONTENT_BLOCKS)
      .find((part) => isRecord(part) && part['type'] === 'text');
    if (textPart) echoPrompt[echoPrompt.length - 1] = textPart;
  }
  const blockCount = echoPrompt.length;
  for (let i = 0; i < blockCount; i += 1) {
    const part = echoPrompt[i];
    if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
    let displayPart = part;
    if (displayText !== undefined && part.type === 'text') {
      if (displayTextPublished) continue;
      displayTextPublished = true;
      if (!displayText) continue;
      displayPart = { ...part, text: displayText };
    }
    // Non-text blocks are published verbatim. Channel text uses the display
    // projection so hidden model context never reaches transcript consumers.
    // 日本語: テキスト以外のブロックはそのまま発行する。チャネルのテキストは表示用の投影（display projection）を使い、
    // 隠されたモデル用コンテキストがトランスクリプトの利用者に届かないようにする。
    try {
      entry.events.publish({
        type: 'session_update',
        promptId,
        data: {
          sessionId: req.sessionId,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: displayPart,
            // `_meta` lives inside the `update` object rather than at
            // envelope level. `_meta` is a standard JSON-RPC/MCP extension
            // field permitted alongside spec fields, the SDK normalizer
            // reads it from `update._meta`/`data._meta`, and every other
            // agent-emitted session_update carries `_meta` the same way.
            // 日本語: `_meta` はエンベロープではなく `update` オブジェクトの中に置く。`_meta` は仕様上のフィールドと
            // 並べて置ける JSON-RPC/MCP 標準の拡張フィールドで、SDK の正規化処理は `update._meta`/`data._meta` から
            // 読み、他のエージェント発行の session_update もすべて同じ形で `_meta` を持つため。
            _meta: {
              ...pickUserInputEchoMeta(req._meta),
              serverTimestamp,
              source: 'bridge-echo',
            },
          },
        },
        ...(originatorClientId ? { originatorClientId } : {}),
      });
    } catch {
      // bus may be closed (session being torn down); ignore — the
      // prompt forward still proceeds.
      // 日本語: バスはすでに閉じている（セッション破棄中）かもしれないが無視する — プロンプトの転送は続行する。
    }
  }
}

/**
 * Publish a `prompt_cancelled` event to the session bus so peer SSE
 * subscribers observe the cancel as a first-class event instead of
 * inferring it from the absence of further `agent_message_chunk`
 * frames.
 *
 * Semantic: this signals **cancel REQUESTED**, not **cancel
 * confirmed** — it's published before the ACP `cancel` notification is
 * forwarded/awaited (so peers learn promptly even if the agent is slow
 * to wind down or the channel is dead). If a consumer needs hard
 * confirmation it should observe the subsequent terminal
 * `tool_call_update` / `agent_message_chunk` quiescence.
 *
 * `originatorClientId` identifies the cancelling client. Used by both
 * the explicit `cancelSession` route and the `sendPrompt` abort path
 * (originator SSE disconnect) so neither cancel route is a silent gap.
 *
 * 日本語
 * `prompt_cancelled` イベントをセッションバスへ発行し、他の SSE 購読者が、以降の
 * `agent_message_chunk` が来ないことから推測するのではなく、キャンセルを第一級のイベントとして観測できるようにする。
 *
 * 意味: これは **キャンセルが要求された** ことを示し、**キャンセルが確定した** ことではない —
 * ACP の `cancel` 通知を転送/待機する前に発行される（エージェントの停止が遅くても、チャネルが死んでいても
 * 他の購読者がすぐ知れるように）。確定が必要な利用者は、その後の終端の `tool_call_update` /
 * `agent_message_chunk` の静止を観測すべき。
 *
 * `originatorClientId` はキャンセルしたクライアントを表す。明示的な `cancelSession` ルートと
 * `sendPrompt` の中断経路（発信元の SSE 切断）の両方で使い、どちらのキャンセル経路も無音にならないようにする。
 */
function broadcastPromptCancelled(
  entry: SessionEntry,
  sessionId: string,
  promptId: string | undefined,
  originatorClientId: string | undefined,
  reason?: 'forward_failed',
): void {
  try {
    entry.events.publish({
      type: 'prompt_cancelled',
      ...(promptId ? { promptId } : {}),
      data: { sessionId, ...(reason ? { reason } : {}) },
      ...(originatorClientId ? { originatorClientId } : {}),
    });
  } catch {
    /* bus closed （訳: バスは閉じている） */
  }
}

/**
 * Dedup wrapper around {@link broadcastPromptCancelled}. Broadcasts at
 * most once per active prompt by recording its id, so the
 * `cancelSession` route and the `sendPrompt` abort path can't both emit a
 * `prompt_cancelled` for a single turn (POST /cancel then socket close).
 *
 * 日本語
 * {@link broadcastPromptCancelled} の重複排除ラッパー。アクティブなプロンプトの ID を記録して、
 * プロンプトごとに最大 1 回だけブロードキャストする。これにより `cancelSession` ルートと `sendPrompt` の
 * 中断経路が、1 ターンに対して両方とも `prompt_cancelled` を発行する（POST /cancel の後にソケット切断）ことを防ぐ。
 */
function broadcastPromptCancelledOnce(
  entry: SessionEntry,
  sessionId: string,
  promptId: string | undefined,
  originatorClientId: string | undefined,
  reason?: 'forward_failed',
): void {
  if (
    (promptId !== undefined && entry.cancelBroadcastPromptId === promptId) ||
    (promptId === undefined && entry.cancelBroadcastWithoutPrompt === true)
  ) {
    writeStderrLine(
      `broadcastPromptCancelledOnce: suppressed duplicate cancel for session ${sessionId} prompt=${promptId ?? 'none'}`,
    );
    return;
  }
  if (promptId === undefined) {
    entry.cancelBroadcastWithoutPrompt = true;
  } else {
    entry.cancelBroadcastPromptId = promptId;
  }
  broadcastPromptCancelled(
    entry,
    sessionId,
    promptId,
    originatorClientId,
    reason,
  );
}

// 【補足】ターン正常終了（turn_complete）イベントをバスへ発行する。stopReason が end_turn で、
// _meta に妥当な branchPoint（アシスタント記録の UUID）があれば分岐点情報も載せる。
// mutateTurnState が true のときだけ、セッションのターン状態（turnErrorEvent 等）を更新する。
function broadcastTurnComplete(
  entry: SessionEntry,
  sessionId: string,
  promptResult: { stopReason?: string; [k: string]: unknown },
  promptId: string | undefined,
  originatorClientId: string | undefined,
  mutateTurnState: boolean,
): void {
  try {
    const meta =
      promptResult['_meta'] && typeof promptResult['_meta'] === 'object'
        ? (promptResult['_meta'] as Record<string, unknown>)
        : undefined;
    const rawBranchPoint =
      meta?.['qwen.branchPoint'] && typeof meta['qwen.branchPoint'] === 'object'
        ? (meta['qwen.branchPoint'] as Record<string, unknown>)
        : undefined;
    const branchPoint =
      promptResult.stopReason === 'end_turn' &&
      typeof rawBranchPoint?.['assistantRecordUuid'] === 'string' &&
      CHAT_RECORD_UUID_RE.test(rawBranchPoint['assistantRecordUuid']) &&
      typeof rawBranchPoint['checkpointUuid'] === 'string' &&
      CHAT_RECORD_UUID_RE.test(rawBranchPoint['checkpointUuid'])
        ? {
            assistantRecordUuid: rawBranchPoint['assistantRecordUuid'],
            checkpointUuid: rawBranchPoint['checkpointUuid'],
          }
        : undefined;
    const rawPromptCancelled =
      meta?.['qwen.promptCancelled'] &&
      typeof meta['qwen.promptCancelled'] === 'object'
        ? (meta['qwen.promptCancelled'] as Record<string, unknown>)
        : undefined;
    const promptCancelled =
      promptResult.stopReason === 'cancelled' &&
      typeof rawPromptCancelled?.['cancelledAt'] === 'number' &&
      Number.isFinite(rawPromptCancelled['cancelledAt']) &&
      typeof rawPromptCancelled['elapsedMs'] === 'number' &&
      Number.isFinite(rawPromptCancelled['elapsedMs']) &&
      rawPromptCancelled['elapsedMs'] >= 0
        ? {
            cancelledAt: rawPromptCancelled['cancelledAt'],
            elapsedMs: rawPromptCancelled['elapsedMs'],
          }
        : undefined;
    const published = entry.events.publish({
      type: 'turn_complete',
      ...(promptId ? { promptId } : {}),
      data: {
        sessionId,
        stopReason: promptResult.stopReason ?? 'end_turn',
        ...(promptId ? { promptId } : {}),
        ...(branchPoint ? { branchPoint } : {}),
        ...(promptCancelled ? { promptCancelled } : {}),
        ...(meta?.['qwen.promptBlocked'] === true
          ? { promptBlocked: true }
          : {}),
      },
      ...(originatorClientId ? { originatorClientId } : {}),
    });
    // A newer turn terminal supersedes any pending refresh-append error —
    // but only for a prompt that actually ran. A queued prompt's terminal
    // (deadline expiry, queued removal) publishes the event alone without
    // mutating turn state, so it must not erase the refresh-replay record
    // of the active turn's failure either.
    // 日本語
    // より新しいターンの終端は、保留中のリフレッシュ追記用エラーを上書きする — ただし実際に実行された
    // プロンプトの場合のみ。キュー待ちのプロンプトの終端（期限切れ、キューからの削除）はターン状態を
    // 変更せずにイベントだけを発行するので、アクティブなターンの失敗のリフレッシュ再生記録を消してもいけない。
    if (mutateTurnState && published !== undefined)
      entry.turnErrorEvent = undefined;
  } catch {
    /* bus may be closed during session teardown （訳: セッション破棄中はバスが閉じている可能性がある） */
  }
}

/**
 * Extract a human-readable message from an unknown error value.
 * Handles Error instances, JSON-RPC error objects (`{ code, message,
 * data: { details } }`, `{ data: { message } }`, or string `data`), and plain
 * objects with a `message` property.
 * JSON-RPC internal errors carry the generic `"Internal error"` as
 * `message`; the actual detail often lives in `data.details` or
 * provider-specific `data.message`. When the agent throws an error whose
 * message is itself a JSON string (e.g. a provider error body surfaced as
 * stream content), the ACP SDK ships `JSON.parse(message)` as `data`, which
 * nests the provider text at `data.error.message` — read that shape too.
 *
 * 日本語
 * 型不明のエラー値から人間が読めるメッセージを取り出す。Error インスタンス、JSON-RPC のエラーオブジェクト
 * （`{ code, message, data: { details } }`、`{ data: { message } }`、または文字列の `data`）、
 * `message` プロパティを持つ素のオブジェクトを扱う。
 * JSON-RPC の内部エラーは `message` に汎用の `"Internal error"` を持ち、実際の詳細は `data.details` や
 * プロバイダー固有の `data.message` にあることが多い。エージェントが投げたエラーのメッセージ自体が JSON 文字列
 * （例: ストリーム内容として表面化したプロバイダーのエラー本文）の場合、ACP SDK は `JSON.parse(message)` を
 * `data` として送るので、プロバイダーのテキストは `data.error.message` に入れ子になる — その形も読む。
 */
export function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    const data = (err as Error & { data?: unknown }).data;
    const detail = extractJsonRpcErrorDetail(data);
    return detail ?? err.message;
  }
  if (typeof err === 'object' && err !== null) {
    const obj = err as Record<string, unknown>;
    const detail = extractJsonRpcErrorDetail(obj['data']);
    if (detail) return detail;
    const msg = obj['message'];
    if (typeof msg === 'string') return msg;
  }
  return String(err);
}

function extractJsonRpcErrorDetail(data: unknown): string | undefined {
  if (typeof data === 'string' && data.length > 0) return data;
  if (typeof data === 'object' && data !== null) {
    const details = (data as Record<string, unknown>)['details'];
    if (typeof details === 'string' && details.length > 0) return details;
    const message = (data as Record<string, unknown>)['message'];
    if (typeof message === 'string' && message.length > 0) return message;
    return extractNestedErrorDetail((data as Record<string, unknown>)['error']);
  }
  return undefined;
}

function extractNestedErrorDetail(error: unknown): string | undefined {
  if (typeof error === 'string' && error.length > 0) return error;
  if (typeof error === 'object' && error !== null) {
    const message = (error as Record<string, unknown>)['message'];
    if (typeof message === 'string' && message.length > 0) return message;
  }
  return undefined;
}

function getJsonRpcErrorDataField(err: unknown, field: string): unknown {
  if (typeof err !== 'object' || err === null) return undefined;
  const data = (err as { data?: unknown }).data;
  if (typeof data !== 'object' || data === null) return undefined;
  return (data as Record<string, unknown>)[field];
}

function extractJsonRpcErrorField(
  err: unknown,
  field: string,
): string | undefined {
  const value = getJsonRpcErrorDataField(err, field);
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function extractJsonRpcErrorNumber(
  err: unknown,
  field: string,
): number | undefined {
  const value = getJsonRpcErrorDataField(err, field);
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

export function extractErrorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err))
    return undefined;
  const raw = (err as Record<string, unknown>)['code'];
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number') return String(raw);
  return undefined;
}

/**
 * Event types that may be published after a turn terminal without adding
 * turn content (prompt-queue bookkeeping, config changes, and other
 * idle-reachable session bookkeeping). The bounded refresh-append guard
 * skips these when deciding whether the in-memory `turn_error` is still
 * the newest meaningful terminal; any other event type blocks the append.
 * `pending_prompt_started` is deliberately absent: it is published before
 * admission clears `turnErrorEvent`, so blocking the append in that window
 * keeps a stale error from trailing a turn that is already starting.
 *
 * Audit the full `broadcastWorkspaceEvent` vocabulary (and any other
 * idle-reachable session-bus publish) before adding a new event type to
 * the bus: every idle non-turn event belongs here, or an otherwise-idle
 * activity — a model switch, an extension refresh, an MCP server change,
 * a user-shell command — defeats the append and the loop terminal
 * disappears from the refreshed transcript. `session_update` events are
 * turn content except the idle bookkeeping subtypes skipped via
 * `isIdleBookkeepingSessionUpdate`: the user-shell output stream (its
 * history goes to the model conversation, not the persisted transcript
 * the refresh pages) and latest-wins state metadata
 * (`available_commands_update`, `current_mode_update`, and
 * `session_info_update`), plus Hook lifecycle diagnostics.
 *
 * 日本語
 * ターン終端の後に、ターン内容を追加せずに発行されうるイベント種別（プロンプトキューの記録、設定変更、
 * その他アイドル時にも起きうるセッションの記録）。上限付きリフレッシュ追記のガードは、メモリ上の
 * `turn_error` がまだ最新の意味ある終端かを判断する際にこれらをスキップする。それ以外の種別は追記を阻止する。
 * `pending_prompt_started` は意図的に含めない: 受理処理が `turnErrorEvent` をクリアする前に発行されるので、
 * その間に追記を阻止すれば、すでに開始しつつあるターンの後ろに古いエラーが付くのを防げる。
 *
 * バスに新しいイベント種別を追加する前に、`broadcastWorkspaceEvent` の全語彙（およびアイドル時に起きうる
 * 他のセッションバス発行）を監査すること: アイドル時の非ターンイベントはすべてここに入れるべきで、
 * さもないと普段はアイドルな活動 — モデル切替、拡張機能の更新、MCP サーバーの変更、ユーザーのシェルコマンド —
 * が追記を無効化し、ループの終端がリフレッシュ後のトランスクリプトから消える。`session_update` イベントは、
 * `isIdleBookkeepingSessionUpdate` でスキップされるアイドル記録用サブタイプを除きターン内容である:
 * ユーザーシェルの出力ストリーム（その履歴は永続化トランスクリプトではなくモデルの会話へ行く）、
 * 最新値優先の状態メタデータ（`available_commands_update`、`current_mode_update`、`session_info_update`）、
 * および Hook のライフサイクル診断。
 */
const REFRESH_APPEND_BOOKKEEPING_EVENT_TYPES = new Set([
  'pending_prompt_added',
  'pending_prompt_completed',
  'prompt_cancelled',
  'model_switched',
  'model_switch_failed',
  'approval_mode_changed',
  'language_changed',
  'session_metadata_updated',
  'session_cwd_changed',
  'artifact_changed',
  'sub_session_task_changed',
  'source_changed',
  'settings_changed',
  'extensions_changed',
  'mcp_server_changed',
  'mcp_server_added',
  'mcp_server_removed',
  'user_shell_command',
  'user_shell_result',
  'mod_log',
  // Workspace-level fan-out (workspace service, git watcher, memory /
  // agent CRUD, device-flow registry) reaches every session bus via
  // `publishWorkspaceEvent` while idle. The `auth_device_flow_*` members
  // mirror the closed `DeviceFlowEventEmission` union — audit that union
  // when it grows.
  // 日本語: ワークスペース単位の配信（ワークスペースサービス、git 監視、メモリ/エージェントの CRUD、
  // デバイスフロー登録）は、アイドル中に `publishWorkspaceEvent` 経由ですべてのセッションバスへ届く。
  // `auth_device_flow_*` の要素は閉じたユニオン型 `DeviceFlowEventEmission` を写したもの — そのユニオンが増えたら監査すること。
  'tool_toggled',
  'workspace_initialized',
  'mcp_server_restarted',
  'mcp_server_restart_refused',
  'settings_reloaded',
  'trust_change_requested',
  'memory_changed',
  'agent_changed',
  'git_status_changed',
  'git_branch_changed',
  'github_setup_completed',
  'auth_device_flow_started',
  'auth_device_flow_throttled',
  'auth_device_flow_authorized',
  'auth_device_flow_failed',
  'auth_device_flow_cancelled',
]);

/**
 * `session_update` frames published while idle that carry no turn content
 * for the persisted transcript, so they must not defeat the refresh-append
 * of a pending terminal error the way a real turn's `session_update` does:
 * the user-shell output stream (injected into the model conversation
 * history instead of the transcript the refresh pages) and the
 * latest-wins state snapshots (`available_commands_update` from a
 * skills/settings refresh, the legacy dual-emit `current_mode_update`, and
 * title metadata in `session_info_update`), plus Hook lifecycle diagnostics.
 *
 * 日本語
 * アイドル中に発行され、永続化トランスクリプト向けのターン内容を持たない `session_update` フレーム。
 * したがって本物のターンの `session_update` のように、保留中の終端エラーのリフレッシュ追記を無効化してはならない:
 * ユーザーシェルの出力ストリーム（リフレッシュが読むトランスクリプトではなくモデルの会話履歴に注入される）、
 * 最新値優先の状態スナップショット（スキル/設定の更新による `available_commands_update`、旧来の二重発行
 * `current_mode_update`、`session_info_update` のタイトルメタデータ）、および Hook のライフサイクル診断。
 */
function isIdleBookkeepingSessionUpdate(event: BridgeEvent): boolean {
  if (event.type !== 'session_update') return false;
  const data = event.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const update = (data as Record<string, unknown>)['update'];
  if (!update || typeof update !== 'object' || Array.isArray(update))
    return false;
  const updateRecord = update as Record<string, unknown>;
  const subtype = updateRecord['sessionUpdate'];
  if (
    subtype === 'available_commands_update' ||
    subtype === 'current_mode_update' ||
    subtype === 'config_option_update' ||
    subtype === 'session_info_update'
  ) {
    return true;
  }
  const meta = updateRecord['_meta'];
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
  const metaRecord = meta as Record<string, unknown>;
  if (
    metaRecord['source'] === 'user-shell' ||
    metaRecord['hookLifecycle'] !== undefined
  ) {
    return true;
  }
  // A /send receipt records a message without starting a new turn here.
  // Ordinary agent mentions still count as turn content.
  // 日本語: /send の受領記録は、ここで新しいターンを開始せずにメッセージを記録する。
  // 通常のエージェントのメンションは引き続きターン内容として数える。
  if (subtype !== 'user_message_chunk') return false;
  const agentMessage = metaRecord['qwenAgentMessage'];
  if (!agentMessage || typeof agentMessage !== 'object') return false;
  const { kind, sentTo } = agentMessage as Record<string, unknown>;
  if (kind !== 'agent_mention' || !sentTo || typeof sentTo !== 'object') {
    return false;
  }
  const target = sentTo as Record<string, unknown>;
  return (
    typeof target['sessionId'] === 'string' &&
    typeof target['workspaceCwd'] === 'string'
  );
}

/**
 * Turn-content test behind the refresh-append guard: everything that is
 * neither idle bookkeeping nor the synthetic journal-truncation marker
 * (which `liveJournalSnapshot` unshifts without ever ingesting it as
 * content) counts as newer turn content.
 *
 * 日本語
 * リフレッシュ追記ガードの背後にある「ターン内容か」の判定: アイドル記録でも、合成された
 * ジャーナル切り詰めマーカー（`liveJournalSnapshot` が先頭に挿入するだけで内容としては取り込まない）でもない
 * ものは、すべて新しいターン内容として数える。
 */
function isRefreshAppendTurnContent(event: BridgeEvent): boolean {
  if (event.type === 'history_truncated') return false;
  if (REFRESH_APPEND_BOOKKEEPING_EVENT_TYPES.has(event.type)) return false;
  return !isIdleBookkeepingSessionUpdate(event);
}

export function classifyTurnErrorKind(
  message: string,
): 'model_stream_interrupted' | undefined {
  return message.trim().toLowerCase() === 'terminated'
    ? 'model_stream_interrupted'
    : undefined;
}

function broadcastTurnError(
  entry: SessionEntry,
  sessionId: string,
  err: unknown,
  promptId: string | undefined,
  originatorClientId: string | undefined,
  mutateTurnState: boolean,
): void {
  const message = extractErrorMessage(err);
  const structuredErrorKind = extractJsonRpcErrorField(err, 'errorKind');
  const subscriptionQuota = getJsonRpcErrorDataField(err, 'subscriptionQuota');
  const errorKind = structuredErrorKind ?? classifyTurnErrorKind(message);
  const code =
    structuredErrorKind !== undefined
      ? (extractJsonRpcErrorField(err, 'code') ?? extractErrorCode(err))
      : extractErrorCode(err);
  const loopType = extractJsonRpcErrorField(err, 'loopType');
  const loopReason = extractJsonRpcErrorField(err, 'loopReason');
  const toolCallCount = extractJsonRpcErrorNumber(err, 'toolCallCount');
  const toolCallLimit = extractJsonRpcErrorNumber(err, 'toolCallLimit');
  if (errorKind) {
    writeServeDebugLine(
      `turn_error classified session=${JSON.stringify(sessionId)} ` +
        `message=${JSON.stringify(message)} ` +
        `errorKind=${JSON.stringify(errorKind)}` +
        (code ? ` code=${JSON.stringify(code)}` : '') +
        (promptId ? ` promptId=${JSON.stringify(promptId)}` : ''),
    );
  }
  // Session-scoped turn state (`turnError` is surfaced by the summary,
  // `retryAllowed` is consumed by the retry-admission check) must only
  // reflect the ACTIVE turn's failure. A queued prompt's terminal (deadline
  // expiry, teardown flush) publishes the event alone — otherwise a queued
  // failure would advertise a `turnError` for a turn that never ran and
  // arm a retry the active prompt didn't earn.
  // 日本語
  // セッション単位のターン状態（`turnError` は要約に出て、`retryAllowed` はリトライ受理判定で使われる）は、
  // アクティブなターンの失敗だけを反映しなければならない。キュー待ちプロンプトの終端（期限切れ、破棄時の一括終端）は
  // イベントだけを発行する — さもないと、キュー待ちの失敗が実行されてもいないターンの `turnError` を広告し、
  // アクティブなプロンプトが得ていないリトライを許可してしまう。
  if (mutateTurnState) {
    entry.retryAllowed = true;
    entry.turnError = {
      message,
      ...(code ? { code } : {}),
      ...(errorKind ? { errorKind } : {}),
    };
  }
  try {
    const published = entry.events.publish({
      type: 'turn_error',
      ...(promptId ? { promptId } : {}),
      data: {
        sessionId,
        message,
        ...(subscriptionQuota !== undefined ? { subscriptionQuota } : {}),
        ...(code ? { code } : {}),
        ...(errorKind ? { errorKind } : {}),
        ...(loopType ? { loopType } : {}),
        ...(loopReason ? { loopReason } : {}),
        ...(toolCallCount !== undefined ? { toolCallCount } : {}),
        ...(toolCallLimit !== undefined ? { toolCallLimit } : {}),
        ...(promptId ? { promptId } : {}),
      },
      ...(originatorClientId ? { originatorClientId } : {}),
    });
    if (mutateTurnState) {
      // Undefined when the bus dropped the publish (closed mid-teardown);
      // the refresh-append guard then simply has nothing to replay. A
      // queued prompt's terminal (mutateTurnState=false) publishes the
      // event alone and leaves the active turn's refresh-replay record
      // untouched — the prompt never ran, so its terminal is not a newer
      // turn boundary for the replay (but see `publishPromptTerminal`: a
      // queued boundary that folds newer turn content supersedes it).
      // 日本語
      // バスが発行を落とした（破棄途中で閉じた）場合は undefined。その場合リフレッシュ追記ガードは単に再生するものが無い。
      // キュー待ちプロンプトの終端（mutateTurnState=false）はイベントだけを発行し、アクティブなターンの
      // リフレッシュ再生記録には触れない — そのプロンプトは実行されていないので、その終端は再生にとって新しい
      // ターン境界ではない（ただし `publishPromptTerminal` 参照: 新しいターン内容を畳み込むキュー待ちの境界はそれを上書きする）。
      entry.turnErrorEvent = published;
    }
  } catch {
    /* bus may be closed during session teardown （訳: セッション破棄中はバスが閉じている可能性がある） */
  }
}

/**
 * The formal terminal outcome of an accepted prompt. Every prompt that was
 * admitted (202) must observe exactly one of these, published as either a
 * `turn_complete` (complete / cancelled) or `turn_error` event keyed by
 * `promptId`.
 *
 * 日本語
 * 受理されたプロンプトの正式な終端結果。受理（202）されたすべてのプロンプトは、これらのうち
 * ちょうど 1 つを観測しなければならず、`promptId` をキーとする `turn_complete`（完了/キャンセル）か
 * `turn_error` イベントとして発行される。
 * 【補足】`kind` を判別子とする判別可能ユニオン（discriminated union）。Java の sealed interface + record に近い。
 */
type PromptTerminal =
  | { kind: 'complete'; result: { stopReason?: string; [k: string]: unknown } }
  | { kind: 'cancelled' }
  | { kind: 'error'; err: unknown };

const TERMINAL_TURN_STATUS_OVERLAY_LIMIT = 64;

function truncateTurnText(text: string): {
  text: string;
  truncated: boolean;
} {
  if (text.length <= TURN_RESULT_TEXT_MAX_CHARS) {
    return { text, truncated: false };
  }
  const end =
    (text.codePointAt(TURN_RESULT_TEXT_MAX_CHARS - 1) ?? 0) > 0xffff
      ? TURN_RESULT_TEXT_MAX_CHARS - 1
      : TURN_RESULT_TEXT_MAX_CHARS;
  return { text: text.slice(0, end), truncated: true };
}

// 【補足】終端状態をセッションのオーバーレイ（terminalTurnStatuses）に記録し、件数が
// TERMINAL_TURN_STATUS_OVERLAY_LIMIT（64）を超えたら古いものから追い出す（挿入順を保つ Map の性質を利用）。
function rememberTerminalTurnStatus(
  entry: SessionEntry,
  pending: PendingPromptEntry,
  terminal: PromptTerminal,
): void {
  const promptText = truncateTurnText(pending.text);
  const shared = {
    sessionId: entry.sessionId,
    promptId: pending.promptId,
    promptText: promptText.text,
    ...(promptText.truncated ? { promptTextTruncated: true } : {}),
    queuedAt: pending.queuedAt,
    ...(pending.startedAt !== undefined
      ? { startedAt: pending.startedAt }
      : {}),
    endedAt: Date.now(),
    ...(pending.originatorClientId !== undefined
      ? { originatorClientId: pending.originatorClientId }
      : {}),
  };
  const status: BridgeTurnStatus =
    terminal.kind === 'complete'
      ? {
          ...shared,
          state:
            terminal.result.stopReason === 'cancelled'
              ? 'cancelled'
              : 'completed',
          ...(terminal.result.stopReason !== undefined
            ? { stopReason: terminal.result.stopReason }
            : {}),
        }
      : terminal.kind === 'cancelled'
        ? { ...shared, state: 'cancelled', stopReason: 'cancelled' }
        : {
            ...shared,
            state: 'error',
            error: normalizeTurnResultError(terminal.err),
          };
  entry.terminalTurnStatuses.set(pending.promptId, status);
  // A fresh bridge-published terminal replaces any enriched answer for the
  // same promptId.
  // 日本語: ブリッジが新たに発行した終端は、同じ promptId の補強済み回答を置き換える。
  entry.enrichedTerminalPromptIds.delete(pending.promptId);
  while (entry.terminalTurnStatuses.size > TERMINAL_TURN_STATUS_OVERLAY_LIMIT) {
    const oldest = entry.terminalTurnStatuses.keys().next().value;
    if (oldest === undefined) break;
    entry.terminalTurnStatuses.delete(oldest);
    entry.enrichedTerminalPromptIds.delete(oldest);
  }
}

/**
 * Write a `getSessionTurnStatus` answer back into the overlay so later polls
 * for the same settled promptId are served from memory instead of forcing a
 * full child transcript scan each time. Shares the overlay's bounded
 * eviction.
 *
 * 日本語
 * `getSessionTurnStatus` の回答をオーバーレイへ書き戻し、同じ決着済み promptId への後続のポーリングを、
 * 毎回子のトランスクリプト全体を走査させずにメモリから返せるようにする。オーバーレイの件数上限付き追い出しを共有する。
 */
function rememberEnrichedTerminalTurnStatus(
  entry: SessionEntry,
  promptId: string,
  status: BridgeTurnStatus,
): void {
  entry.terminalTurnStatuses.set(promptId, status);
  entry.enrichedTerminalPromptIds.add(promptId);
  while (entry.terminalTurnStatuses.size > TERMINAL_TURN_STATUS_OVERLAY_LIMIT) {
    const oldest = entry.terminalTurnStatuses.keys().next().value;
    if (oldest === undefined) break;
    entry.terminalTurnStatuses.delete(oldest);
    entry.enrichedTerminalPromptIds.delete(oldest);
  }
}

/**
 * Advance a session's activity watermark past both wall time and its own
 * previous value. The extra millisecond is a logical tie-breaker that keeps
 * `updatedAt` strictly increasing when several terminals land inside one
 * wall-clock millisecond or the clock moves backward; it is not a duration.
 * A forward clock jump therefore stays until wall time catches up — correcting
 * it downward would break the monotonicity clients order rows by.
 *
 * The first advance floors at `createdAt`: rows without a watermark are keyed
 * by `createdAt`, and the live-only session cursor carries no emitted-identity
 * list, so a first watermark behind `createdAt` (wall-clock rollback between
 * creation and the first terminal) would move an already-emitted row's key
 * backward mid-pass and let the strictly-older filter return it twice.
 *
 * 日本語
 * セッションの活動水位を、壁時計（wall time）と自分の前回値の両方より先へ進める。追加の 1 ミリ秒は論理的な
 * タイブレーカーで、同じ壁時計ミリ秒内に複数の終端が来た場合や時計が巻き戻った場合でも `updatedAt` を
 * 厳密に増加させる（時間の長さではない）。したがって時計が前へ跳んだ場合は壁時計が追いつくまでその値に留まる —
 * 下方修正すると、クライアントが行の並べ替えに使う単調性が壊れる。
 *
 * 最初の前進は `createdAt` を下限とする: 水位の無い行は `createdAt` をキーにしており、ライブ専用の
 * セッションカーソルは発行済み ID の一覧を持たないので、`createdAt` より前の最初の水位（作成と最初の終端の
 * 間に壁時計が巻き戻った場合）は、発行済みの行のキーを走査途中で後ろへ動かし、「厳密に古い」フィルタが
 * その行を二度返してしまう。
 */
function advanceTurnActivity(entry: SessionEntry): void {
  const createdAtMs = Date.parse(entry.createdAt);
  const previous =
    entry.lastTurnEndedAtMs ??
    (Number.isFinite(createdAtMs) ? createdAtMs : undefined);
  entry.lastTurnEndedAtMs =
    previous === undefined ? Date.now() : Math.max(Date.now(), previous + 1);
}

/**
 * Best-effort ledger append: a failure must never block prompt execution
 * or teardown, so it is logged and swallowed. Synchronous by design — the
 * daemon-shutdown flush path requires the record to land before process
 * exit.
 *
 * 日本語
 * ベストエフォートの台帳（ledger）追記: 失敗がプロンプト実行や破棄処理を止めてはならないので、ログに出して握りつぶす。
 * 意図的に同期処理 — デーモン停止時のフラッシュ経路では、プロセス終了前に記録が書かれている必要がある。
 */
function appendPromptLedgerBestEffort(
  entry: SessionEntry,
  record: PromptLedgerRecord,
): void {
  const ledger = entry.promptLedger;
  if (!ledger) return;
  try {
    ledger.appendSync(entry.sessionId, record);
  } catch (error) {
    writeStderrLine(
      `qwen serve: prompt ledger append failed for session=${entry.sessionId} promptId=${record.promptId}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * Project a PromptTerminal into the persisted ledger record. Mirrors the
 * in-memory `rememberTerminalTurnStatus` mapping so the ledger and the SSE
 * terminal agree, including the `stopReason: 'cancelled'` special case that
 * the complete path reports as a cancellation.
 *
 * 日本語
 * PromptTerminal を永続化する台帳レコードへ変換する。メモリ上の `rememberTerminalTurnStatus` の対応付けと
 * 同じにして、台帳と SSE の終端が一致するようにする。完了経路がキャンセルとして報告する
 * `stopReason: 'cancelled'` の特殊ケースも含む。
 */
function promptLedgerTerminalRecord(
  pendingEntry: PendingPromptEntry,
  terminal: PromptTerminal,
): PromptLedgerTerminalRecord {
  const at = Date.now();
  if (terminal.kind === 'complete') {
    if (terminal.result.stopReason === 'cancelled') {
      return {
        v: 1,
        promptId: pendingEntry.promptId,
        terminal: 'cancelled',
        at,
      };
    }
    return {
      v: 1,
      promptId: pendingEntry.promptId,
      terminal: 'completed',
      ...(terminal.result.stopReason !== undefined
        ? { stopReason: terminal.result.stopReason }
        : {}),
      at,
    };
  }
  if (terminal.kind === 'cancelled') {
    return { v: 1, promptId: pendingEntry.promptId, terminal: 'cancelled', at };
  }
  const normalized = normalizeTurnResultError(terminal.err);
  return {
    v: 1,
    promptId: pendingEntry.promptId,
    terminal: 'error',
    ...(normalized.code !== undefined ? { code: normalized.code } : {}),
    at,
  };
}

/**
 * Publish the formal terminal event for an accepted prompt exactly once.
 * All terminal paths (agent settle, queued removal, deadline, session
 * close/kill/crash flush) funnel through here; the per-prompt
 * `terminalPublished` latch suppresses later attempts so consumers keyed
 * on `promptId` see one and only one `turn_complete`/`turn_error`.
 * `originatorClientId` is always taken from the pending entry so callers
 * can't disagree with the admission-time attribution.
 *
 * 日本語
 * 受理されたプロンプトの正式な終端イベントをちょうど 1 回だけ発行する。すべての終端経路
 * （エージェントの決着、キューからの削除、期限切れ、セッションの close/kill/クラッシュ時の一括終端）は
 * ここに集約され、プロンプトごとの `terminalPublished` ラッチ（一度立つと戻らないフラグ）が以降の試行を抑止するので、
 * `promptId` をキーにする利用者は `turn_complete`/`turn_error` をちょうど 1 つだけ見る。
 * `originatorClientId` は常に保留エントリから取るので、呼び出し元が受理時の帰属と食い違うことはない。
 */
function publishPromptTerminal(
  entry: SessionEntry,
  pendingEntry: PendingPromptEntry,
  terminal: PromptTerminal,
): void {
  if (pendingEntry.terminalPublished) {
    // Dedup here is the designed steady state, not an anomaly: deadline
    // expiry, queued removal, and teardown flush each race the prompt's
    // natural settle, so the loser lands here on every such turn.
    // 日本語: ここでの重複排除は異常ではなく設計上の定常状態: 期限切れ、キューからの削除、破棄時の一括終端は
    // いずれもプロンプトの自然な決着と競争するので、そうしたターンでは毎回負けた側がここに来る。
    writeServeDebugLine(
      `publishPromptTerminal: suppressed duplicate ${terminal.kind} terminal ` +
        `for prompt ${pendingEntry.promptId} (session ${entry.sessionId})`,
    );
    return;
  }
  pendingEntry.terminalPublished = true;
  appendPromptLedgerBestEffort(
    entry,
    promptLedgerTerminalRecord(pendingEntry, terminal),
  );
  rememberTerminalTurnStatus(entry, pendingEntry, terminal);
  const originatorClientId = pendingEntry.originatorClientId;
  // Only a running prompt's terminal belongs to the active turn. The
  // `state === 'running'` gate (not `activePromptId`) is deliberate: on
  // the normal settle path `settleActivePromptState` runs in
  // `promptPromise.finally` BEFORE the terminal is published, so
  // `activePromptId` is already cleared when a genuine active terminal
  // lands here. Queued terminals publish their event alone and must
  // neither set nor clear session-scoped turn state.
  // 日本語
  // 実行中プロンプトの終端だけがアクティブなターンに属する。（`activePromptId` ではなく）`state === 'running'` で
  // 判定するのは意図的: 通常の決着経路では `settleActivePromptState` が終端発行より前に `promptPromise.finally` で
  // 実行されるので、本物のアクティブな終端がここに来た時点で `activePromptId` はすでにクリアされている。
  // キュー待ちの終端はイベントだけを発行し、セッション単位のターン状態を設定もクリアもしてはならない。
  const mutateTurnState = pendingEntry.state === 'running';
  if (mutateTurnState) {
    // Written before the terminal is published so a client that observed the
    // terminal and then starts a live-state request cannot read a stale
    // watermark. A queued-only terminal is not conversation activity and
    // leaves the watermark alone.
    // 日本語: 終端を発行する前に書き込む。終端を観測してからライブ状態を要求したクライアントが古い水位を読まないようにするため。
    // キュー待ちだけの終端は会話の活動ではないので水位を動かさない。
    advanceTurnActivity(entry);
  }
  if (!mutateTurnState && entry.turnErrorEvent) {
    // A queued terminal is still a turn boundary on the bus: ingesting it
    // folds and resets the live journal, erasing the guard's only evidence
    // of newer turn content journaled since the pending error terminal.
    // That content supersedes the stale error, so drop the refresh-replay
    // record before the fold — otherwise the append would re-place the
    // stale error AFTER the newer content.
    // 日本語
    // キュー待ちの終端もバス上ではターン境界である: それを取り込むとライブジャーナルが畳み込まれてリセットされ、
    // 保留中のエラー終端以降に記録された新しいターン内容という、ガードにとって唯一の証拠が消える。
    // その内容は古いエラーを上書きするので、畳み込む前にリフレッシュ再生記録を捨てる —
    // さもないと追記処理が古いエラーを新しい内容の「後ろ」に置き直してしまう。
    const journal = entry.events.liveJournalSnapshot() ?? [];
    if (journal.some(isRefreshAppendTurnContent)) {
      entry.turnErrorEvent = undefined;
    }
  }
  if (terminal.kind === 'complete') {
    broadcastTurnComplete(
      entry,
      entry.sessionId,
      terminal.result,
      pendingEntry.promptId,
      originatorClientId,
      mutateTurnState,
    );
  } else if (terminal.kind === 'cancelled') {
    broadcastTurnComplete(
      entry,
      entry.sessionId,
      { stopReason: 'cancelled' },
      pendingEntry.promptId,
      originatorClientId,
      mutateTurnState,
    );
  } else {
    broadcastTurnError(
      entry,
      entry.sessionId,
      terminal.err,
      pendingEntry.promptId,
      originatorClientId,
      mutateTurnState,
    );
  }
  if (entry.activePromptTerminal?.promptId === pendingEntry.promptId) {
    entry.activePromptTerminal.resolve();
  }
}

/**
 * Publish an error terminal for every prompt still pending on a session
 * that is being torn down (close/kill/channel crash/daemon shutdown), then
 * abort each prompt so residual FIFO nodes skip at their pre-dispatch
 * check instead of being promoted to running. Must run before
 * `entry.events.close()` — the bus swallows publishes afterwards. Any
 * later settle of the same prompts re-enters `publishPromptTerminal` and
 * is deduped by the latch. For a running prompt the abort fires the
 * existing `onAbort` listener while the bus is still open, so a trailing
 * `prompt_cancelled` after the terminal frame is expected — consumers
 * settling on the terminal by `promptId` are unaffected.
 *
 * 日本語
 * 破棄中（close/kill/チャネルのクラッシュ/デーモン停止）のセッションにまだ保留中のプロンプトすべてに
 * エラー終端を発行し、その後各プロンプトを中断（abort）して、FIFO に残ったノードが running に昇格せず
 * 送出前チェックでスキップされるようにする。`entry.events.close()` より前に実行すること — それ以降、
 * バスは発行を握りつぶす。同じプロンプトの後からの決着は `publishPromptTerminal` に再入してラッチで重複排除される。
 * 実行中プロンプトでは、バスがまだ開いている間に中断が既存の `onAbort` リスナーを発火させるので、
 * 終端フレームの後に `prompt_cancelled` が続くのは想定どおり — `promptId` で終端を待つ利用者には影響しない。
 */
function flushPromptTerminals(
  entry: SessionEntry,
  code: string,
  message: string,
): void {
  for (const pending of [...entry.pendingPromptList]) {
    publishPromptTerminal(entry, pending, {
      kind: 'error',
      err: { code, message },
    });
    try {
      pending.abortController.abort(
        new DOMException('Prompt aborted', 'AbortError'),
      );
    } catch {
      /* listeners must not break teardown （訳: リスナーが破棄処理を壊してはならない） */
    }
  }
}

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function validateSessionDisplayName(displayName: string): void {
  if (
    typeof displayName !== 'string' ||
    displayName.length > MAX_DISPLAY_NAME_LENGTH
  ) {
    throw new InvalidSessionMetadataError(
      'displayName',
      `must be a string of at most ${MAX_DISPLAY_NAME_LENGTH} characters`,
    );
  }
  if (hasControlCharacter(displayName)) {
    throw new InvalidSessionMetadataError(
      'displayName',
      'must not contain control characters',
    );
  }
  if (displayName.trim() === '') {
    throw new InvalidSessionMetadataError('displayName', 'must not be empty');
  }
}

/**
 * Extract the full text content from prompt content blocks for the pending
 * prompt queue. Takes the first `text` block and falls back to an image
 * placeholder for image-only prompts.
 *
 * 日本語
 * 保留プロンプトキュー用に、プロンプトのコンテンツブロックから全文テキストを取り出す。最初の `text` ブロックを取り、
 * 画像のみのプロンプトでは画像のプレースホルダーにフォールバックする。
 * 【補足】実装上は「空でない最初の text ブロック」を返す。text が無く画像があれば IMAGE_ONLY_PROMPT_TEXT、どちらも無ければ空文字。
 */
function extractPromptText(
  prompt: readonly BridgePromptContentBlock[],
): string {
  if (!Array.isArray(prompt)) return '';
  let hasImage = false;
  for (const block of prompt) {
    const record = block as unknown as Record<string, unknown>;
    if (record['type'] === 'image') {
      hasImage = true;
    }
    if (
      record['type'] === 'text' &&
      typeof record['text'] === 'string' &&
      record['text'].length > 0
    ) {
      return record['text'];
    }
  }
  return hasImage ? IMAGE_ONLY_PROMPT_TEXT : '';
}

function liveTurnStatus(
  sessionId: string,
  pending: PendingPromptEntry,
): BridgeTurnStatus {
  const promptText = truncateTurnText(pending.text);
  return {
    sessionId,
    state: pending.state === 'running' ? 'running' : 'queued',
    promptId: pending.promptId,
    promptText: promptText.text,
    ...(promptText.truncated ? { promptTextTruncated: true } : {}),
    queuedAt: pending.queuedAt,
    ...(pending.startedAt !== undefined
      ? { startedAt: pending.startedAt }
      : {}),
    ...(pending.originatorClientId !== undefined
      ? { originatorClientId: pending.originatorClientId }
      : {}),
  };
}

function findLiveTurnStatus(
  entry: SessionEntry,
  promptId?: string,
): BridgeTurnStatus | undefined {
  const live = entry.pendingPromptList.filter(
    (pending) =>
      !pending.terminalPublished &&
      (!pending.removed || pending.state === 'running'),
  );
  if (promptId !== undefined) {
    const match = live.find((pending) => pending.promptId === promptId);
    return match ? liveTurnStatus(entry.sessionId, match) : undefined;
  }
  const running = live.find((pending) => pending.state === 'running');
  if (running) return liveTurnStatus(entry.sessionId, running);
  const queued = live.find((pending) => pending.state === 'queued');
  return queued ? liveTurnStatus(entry.sessionId, queued) : undefined;
}

function settledTurnStatus(
  sessionId: string,
  record: TurnResultRecordPayload,
): BridgeTurnStatus {
  return {
    sessionId,
    state: record.state,
    promptId: record.promptId,
    ...(record.stopReason !== undefined
      ? { stopReason: record.stopReason }
      : {}),
    ...(record.error !== undefined ? { error: record.error } : {}),
    ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
    endedAt: record.endedAt,
    ...(record.promptText !== undefined
      ? { promptText: record.promptText }
      : {}),
    ...(record.promptTextTruncated !== undefined
      ? { promptTextTruncated: record.promptTextTruncated }
      : {}),
    ...(record.resultText !== undefined
      ? { resultText: record.resultText }
      : {}),
    ...(record.resultTruncated !== undefined
      ? { resultTruncated: record.resultTruncated }
      : {}),
    ...(record.resultTruncated === true
      ? { resultCode: record.resultCode ?? TURN_RESULT_CODE_TEXT_TRUNCATED }
      : {}),
    ...(record.originatorClientId !== undefined
      ? { originatorClientId: record.originatorClientId }
      : {}),
  };
}

function enrichTerminalTurnStatus(
  terminal: BridgeTurnStatus,
  persisted: BridgeTurnStatus,
): BridgeTurnStatus {
  return {
    ...terminal,
    // The bridge's display projection is trusted; the child-recorded text
    // only backfills when the terminal has none, so hidden channel context
    // the child derived from raw blocks never replaces it.
    // 日本語: ブリッジの表示用投影は信頼できる。子が記録したテキストは終端にテキストが無い場合の補完にだけ使い、
    // 子が生ブロックから導いた隠れたチャネル文脈が、表示用テキストを置き換えることはない。
    ...(terminal.promptText === undefined && persisted.promptText !== undefined
      ? { promptText: persisted.promptText }
      : {}),
    ...(terminal.promptTextTruncated === undefined &&
    persisted.promptTextTruncated !== undefined
      ? { promptTextTruncated: persisted.promptTextTruncated }
      : {}),
    ...(persisted.resultText !== undefined
      ? { resultText: persisted.resultText }
      : {}),
    ...(persisted.resultTruncated !== undefined
      ? { resultTruncated: persisted.resultTruncated }
      : {}),
    ...(persisted.resultCode !== undefined
      ? { resultCode: persisted.resultCode }
      : {}),
    ...(terminal.originatorClientId === undefined &&
    persisted.originatorClientId !== undefined
      ? { originatorClientId: persisted.originatorClientId }
      : {}),
  };
}

/**
 * Merge an overlay terminal with the child's persisted record for the same
 * prompt. A bridge-synthesized error terminal (prompt deadline, teardown
 * flush) is superseded on the poll surface once the child has settled and
 * persisted a non-error outcome: the deadline releases the caller without
 * killing the agent, so the persisted outcome is what actually happened.
 * The trusted prompt display projection always stays the terminal's. Every
 * other combination keeps the overlay outcome and enriches it with
 * persisted text.
 *
 * 日本語
 * オーバーレイの終端と、同じプロンプトについて子が永続化した記録をマージする。ブリッジ合成のエラー終端
 * （プロンプト期限切れ、破棄時の一括終端）は、子が決着してエラー以外の結果を永続化した時点で、ポーリング面では
 * 置き換えられる: 期限切れは呼び出し元を解放するだけでエージェントを殺さないので、永続化された結果こそ実際に起きたこと。
 * 信頼済みのプロンプト表示用投影は常に終端側のものを残す。それ以外の組み合わせではオーバーレイの結果を保ち、
 * 永続化されたテキストで補強する。
 */
function mergeTerminalWithPersisted(
  terminal: BridgeTurnStatus,
  persisted: BridgeTurnStatus,
): BridgeTurnStatus {
  if (terminal.state === 'error' && persisted.state !== 'error') {
    return {
      ...persisted,
      ...(terminal.promptText !== undefined
        ? { promptText: terminal.promptText }
        : {}),
      ...(terminal.promptTextTruncated !== undefined
        ? { promptTextTruncated: terminal.promptTextTruncated }
        : {}),
    };
  }
  return enrichTerminalTurnStatus(terminal, persisted);
}

function latestTerminalTurnStatus(
  entry: SessionEntry,
): BridgeTurnStatus | undefined {
  let latest: BridgeTurnStatus | undefined;
  for (const status of entry.terminalTurnStatuses.values()) {
    if ((status.endedAt ?? 0) >= (latest?.endedAt ?? 0)) latest = status;
  }
  return latest;
}

/**
 * Extract attachment content blocks from a prompt for storage in the
 * pending-prompt queue. References use the session attachment store; legacy
 * audio blocks remain inline. This lets refreshed clients restore the payload.
 *
 * 日本語
 * 保留プロンプトキューに保存するため、プロンプトから添付コンテンツブロックを取り出す。参照はセッションの
 * 添付ストアを使い、旧来の音声ブロックはインラインのまま。これによりリフレッシュしたクライアントがペイロードを復元できる。
 */
function extractMediaBlocks(
  prompt: readonly BridgePromptContentBlock[],
): BridgePromptContentBlock[] | undefined {
  if (!Array.isArray(prompt)) return undefined;
  const media: BridgePromptContentBlock[] = [];
  for (const block of prompt) {
    if (!block || typeof block !== 'object') continue;
    if (
      block.type === 'image' ||
      block.type === 'audio' ||
      (block.type === 'resource' && 'attachmentId' in block)
    ) {
      media.push(block);
    }
  }
  return media.length > 0 ? media : undefined;
}

// 【補足】以下はタイムアウト・上限などの定数群。単位は特記なき限りミリ秒（_MS）/バイト（_BYTES）。
// `10_000` の `_` は数値リテラルの桁区切り（Java と同じ書き方）。
const DEFAULT_INIT_TIMEOUT_MS = 10_000;
const DEFAULT_QUARANTINE_DRAIN_TIMEOUT_MS = 300_000;
// A quarantined child is reported as not confirmed gone only after the process
// registry had time to finish its own termination: its 10s exit deadline plus
// its state polling. A short initialize budget must not turn a slow but normal
// release into a call for an operator.
// 日本語: 隔離された子を「消滅が確認できない」と報告するのは、プロセスレジストリが自身の終了処理
// （10 秒の終了期限 + 状態ポーリング）を終える時間が経ってからに限る。短い初期化予算のせいで、
// 遅いが正常な解放を運用者への呼び出しに変えてはならない。
const QUARANTINE_EXIT_CHECK_FLOOR_MS = 15_000;
const PERSIST_TIMEOUT_MS = 5_000;
// Bounded retries for the sub-session `parentSessionId` transcript write on the
// spawn critical path — a transport/timeout hiccup gets a couple more tries
// before the child is reported as live-only (`parentSessionPersisted:false`).
// 日本語: 起動のクリティカルパスで行う、サブセッションの `parentSessionId` のトランスクリプト書き込みの上限付きリトライ —
// トランスポート/タイムアウトの一時的な不調には数回の再試行を与え、それでも駄目なら子をライブ専用
// （`parentSessionPersisted:false`）として報告する。
const MAX_PARENT_PERSIST_ATTEMPTS = 3;
const MCP_RESTART_TIMEOUT_MS = 300_000;
const WORKSPACE_MEMORY_REMEMBER_TIMEOUT_MS = 300_000;
const MCP_OAUTH_TIMEOUT_MS = 600_000;
const DAEMON_RETRY_META_KEY = 'qwen.daemon.retry';
// Trusted continuation marker. `sendPrompt` strips it from every caller and
// re-arms it only for the trusted `continueSession` dispatch (the `isContinue`
// flag), so an external `POST /session/:id/prompt` can never smuggle it in to
// trigger a continuation that skips `continueLastTurn()`'s accept/reject
// pre-check. Mirrors how `DAEMON_RETRY_META_KEY` is stripped and re-armed.
// 日本語
// 信頼済みの継続マーカー。`sendPrompt` はすべての呼び出し元からこれを取り除き、信頼済みの `continueSession` 送出
// （`isContinue` フラグ）のときだけ付け直す。これにより外部の `POST /session/:id/prompt` がこれを紛れ込ませて、
// `continueLastTurn()` の受理/拒否の事前チェックを飛ばした継続を起こすことはできない。
// `DAEMON_RETRY_META_KEY` を取り除いて付け直すのと同じやり方。
const DAEMON_CONTINUE_META_KEY = 'qwen.daemon.continueLastTurn';
const DAEMON_CONFIRM_CANCELLATION_META_KEY = 'qwen.daemon.confirmCancellation';
/**
 * Backstop timeout for `qwen/control/session/recap`. The underlying
 * side-query is single-attempt with `maxOutputTokens: 300`, so a
 * healthy call finishes in 1–5 seconds; we cap at 60s to absorb model-
 * provider hiccups without inheriting the 10s `initTimeoutMs` default
 * (which would false-fire on any GPT-style slow start). The race is a
 * safety net against a wedged ACP channel — there is no HTTP-side
 * disconnect cancellation in v1 (see server.ts route comment).
 *
 * 日本語
 * `qwen/control/session/recap` の最終防衛（backstop）タイムアウト。下層のサイドクエリは
 * `maxOutputTokens: 300` の 1 回きりの試行なので、健全な呼び出しは 1〜5 秒で終わる。60 秒を上限にして
 * モデルプロバイダーの一時的な不調を吸収しつつ、10 秒の `initTimeoutMs` 既定値（GPT 系の遅い立ち上がりで
 * 誤発火する）は引き継がない。この race は固まった ACP チャネルへの安全網 — v1 では HTTP 側の切断による
 * キャンセルは無い（server.ts のルートのコメント参照）。
 */
const SESSION_RECAP_TIMEOUT_MS = 60_000;
// The child answers a row ask within 60 seconds; this backstop is for a
// wedged channel.
// 日本語: 子は行（row）の問い合わせに 60 秒以内に答える。この最終防衛は固まったチャネル用。
const SESSION_MOD_ROW_TIMEOUT_MS = 75_000;
const SESSION_GENERATION_TIMEOUT_MS = 65_000;
const SESSION_BTW_STREAM_TIMEOUT_MS = 310_000;
const GENERATION_STREAM_QUEUE_CAPACITY = 128;
const SESSION_BTW_TIMEOUT_MS = 60_000;
const SESSION_TRANSCRIPT_TIMEOUT_MS = 60_000;
const MAX_EMPTY_TRANSCRIPT_PAGES = 20;
const SHELL_COMMAND_TIMEOUT_MS = 120_000;
const MAX_SHELL_OUTPUT_FOR_HISTORY = 10_000;
// Per-session cap on undrained mid-turn messages: a busy turn with no drain
// point (a long tool-free generation) must not let a client pin unbounded
// messages in the in-memory queue. Past the cap, `enqueueMidTurnMessage`
// rejects without taking ownership.
// Intentionally a fixed const for now; if this ever needs tuning, promote it to
// a `BridgeOptions` knob the same way `maxPendingPromptsPerSession` (the
// analogous bound `/prompt` enforces, default 5) is wired.
// 日本語
// 未取り出しのターン途中メッセージのセッションごとの上限: 取り出し地点の無いビジーなターン
// （ツールを使わない長い生成）で、クライアントがメモリ上のキューに無制限にメッセージを積めてはならない。
// 上限を超えると `enqueueMidTurnMessage` は所有権を取らずに拒否する。
// 当面は意図的に固定の定数。調整が必要になったら、`maxPendingPromptsPerSession`（`/prompt` が課す同様の上限、
// 既定 5）と同じように `BridgeOptions` の設定項目へ昇格させる。
const MAX_MID_TURN_QUEUE_DEPTH = 20;
const MAX_QUEUED_INLINE_ATTACHMENT_BYTES = 100 * 1024 * 1024;

function inlineAttachmentBlockBytes(
  blocks: readonly BridgePromptContentBlock[],
): number {
  let total = 0;
  for (const block of blocks) {
    if (block.type === 'image' && 'data' in block) {
      total += Buffer.byteLength(block.data);
      continue;
    }
    if (block.type !== 'resource' || !('resource' in block)) continue;
    const resource = block.resource;
    if ('blob' in resource) total += Buffer.byteLength(resource.blob);
    else if ('text' in resource) total += Buffer.byteLength(resource.text);
  }
  return total;
}

const DEFAULT_MAX_SESSIONS = 32;
// Keep in sync with CLI serve/server.ts and SDK DaemonClient.ts.
// 日本語: CLI の serve/server.ts と SDK の DaemonClient.ts と値を揃えること。
const DEFAULT_MAX_PENDING_PROMPTS_PER_SESSION = 5;
const CHAT_RECORD_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/**
 * Soft upper bound on `BridgeOptions.eventRingSize` to catch operator
 * typos before they OOM the daemon. At ~500 B per `BridgeEvent` an
 * 1 000 000-frame ring already pins ~500 MB per session — well past
 * any realistic workload. Not a security boundary (the flag is
 * operator-controlled), just typo defense.
 *
 * 日本語
 * `BridgeOptions.eventRingSize` の緩い上限。運用者の打ち間違いでデーモンがメモリ不足（OOM）になる前に検出する。
 * `BridgeEvent` 1 件あたり約 500 B とすると、1 000 000 フレームのリングはセッションあたり約 500 MB を占有する —
 * 現実的な負荷を大きく超える。セキュリティ境界ではなく（フラグは運用者が制御する）、単なる打ち間違い対策。
 */
const MAX_EVENT_RING_SIZE = 1_000_000;
// Human permissions wait indefinitely by default and still resolve through
// voter cancellation, session cancellation, and shutdown. Operators can set
// `BridgeOptions.permissionResponseTimeoutMs` when they need a wall-clock cap.
// 日本語: 人間による権限判断は既定では無期限に待ち、投票者のキャンセル・セッションのキャンセル・シャットダウンで解決する。
// 壁時計での上限が必要なら、運用者が `BridgeOptions.permissionResponseTimeoutMs` を設定できる。
const DEFAULT_PERMISSION_TIMEOUT_MS = 0;
// Bd1z5: per-session cap on pending permissions in flight. A chatty
// agent making rapid `requestPermission` calls would otherwise grow
// `pendingPermissions` unboundedly — each entry is a UUID + closure
// + bus event. 64 mirrors `DEFAULT_MAX_SUBSCRIBERS` (one pending
// per subscriber feels like a reasonable headroom). Excess requests
// resolve as cancelled and emit a stderr warning so operators see
// the limit being hit. Configurable via
// `BridgeOptions.maxPendingPermissionsPerSession`.
// 日本語
// Bd1z5: セッションごとに同時に保留できる権限要求の上限。頻繁に `requestPermission` を呼ぶエージェントだと
// `pendingPermissions` が無制限に増えてしまう — 各エントリは UUID + クロージャ + バスイベント。
// 64 は `DEFAULT_MAX_SUBSCRIBERS` に合わせた値（購読者 1 人あたり保留 1 件が妥当な余裕）。超過した要求は
// キャンセル扱いで解決され、運用者が上限到達に気付けるよう stderr に警告を出す。
// `BridgeOptions.maxPendingPermissionsPerSession` で設定可能。
const DEFAULT_MAX_PENDING_PER_SESSION = 64;
const DEFAULT_SESSION_REAP_INTERVAL_MS = 60_000;
const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 30 * 60_000;
/** Default grace period for the prompt-settled close deferral. 0 = disabled
 * (original behavior). Poll-based CLI callers opt in via BridgeOptions or the
 * `qwen serve --session-prompt-settled-close-grace-ms` flag. */
// （上の JSDoc の訳）プロンプト決着後のクローズ延期の既定猶予期間。0 = 無効（元の挙動）。ポーリング型の CLI 呼び出し元は
// BridgeOptions か `qwen serve --session-prompt-settled-close-grace-ms` フラグで有効化する。
const DEFAULT_SESSION_PROMPT_SETTLED_CLOSE_GRACE_MS = 0;

/** Goal and workflow actions that start work rather than stop or record it. （作業を止めたり記録したりするのではなく、作業を開始する Goal/ワークフロー操作。） */
const GOAL_ACTIONS_STARTING_WORK: ReadonlySet<string> = new Set([
  'create',
  'replace',
  'edit',
  'resume',
]);
const WORKFLOW_ACTIONS_STARTING_WORK: ReadonlySet<string> = new Set([
  'resume',
  'retry',
  'rerun',
  'run-saved',
  'run-script',
]);

/** The fresh resource readings of a Bridge's live children, combined. （ブリッジの生存中の子プロセスの最新リソース測定値を合算したもの。） */
interface ChildResourceTotals {
  rssBytes: number;
  cpuPercent: number;
  ageMs: number;
  heap?: ChildHeapReport;
  children: number;
  heapReported: number;
}

/**
 * Two children's heap marks as one: each high-water mark keeps its maximum,
 * the way the daemon combines workspaces, and an unknown space seen by either
 * child stays named.
 *
 * 日本語
 * 2 つの子のヒープ計測値を 1 つにまとめる: 各最高水位（high-water mark）は最大値を取り（デーモンがワークスペースを
 * まとめるのと同じ方法）、どちらかの子が見た未知の領域（space）は名前を残す。
 */
function maxChildHeap(a: ChildHeapReport, b: ChildHeapReport): ChildHeapReport {
  return {
    peakOldGenerationBytes: Math.max(
      a.peakOldGenerationBytes,
      b.peakOldGenerationBytes,
    ),
    peakLiveSetBytes: Math.max(a.peakLiveSetBytes, b.peakLiveSetBytes),
    peakTotalHeapBytes: Math.max(a.peakTotalHeapBytes, b.peakTotalHeapBytes),
    majorGcCount: Math.max(a.majorGcCount, b.majorGcCount),
    majorGcMs: Math.max(a.majorGcMs, b.majorGcMs),
    unclassifiedSpaceNames: [
      ...new Set([...a.unclassifiedSpaceNames, ...b.unclassifiedSpaceNames]),
    ],
  };
}

const RETIREMENT_ADMISSION_WAIT_MS = 10_000;
const RETIREMENT_NATIVE_RECEIPT_WAIT_MS = 120_000;

// 【補足】createSessionControlPlane: ブリッジ本体を組み立てるファクトリ関数。opts（BridgeOptions）を検証・正規化し、
// 関数スコープの変数（byId: セッション ID→SessionEntry、チャネル管理、カウンター類）を状態として持つ
// AcpSessionBridge オブジェクトを返す。createHarness は子プロセス（チャネル）を起動・監視するハーネスの生成関数で、
// 通常は channel-harness.ts の createChannelHarness が渡される（テストでは差し替え可能）。
// executionEngines（legacy / managed の 2 系統のエンジンを選択するペア構成）と channelFactory（単一ファクトリ）は排他。
export function createSessionControlPlane(
  opts: BridgeOptions,
  createHarness: typeof createChannelHarness,
): AcpSessionBridge {
  if (opts.executionEngines && opts.channelFactory) {
    throw new TypeError(
      'executionEngines and channelFactory are mutually exclusive',
    );
  }
  const executionEngines = opts.executionEngines
    ? Object.freeze({
        legacy: opts.executionEngines.legacy,
        managed: opts.executionEngines.managed,
        select: opts.executionEngines.select.bind(opts.executionEngines),
      })
    : undefined;
  let liveScreenContextCaptureHandler:
    | LiveScreenContextCaptureHandler
    | undefined;
  let liveTaskToolRequestHandler: LiveTaskToolRequestHandler | undefined;
  let liveSpeakToUserHandler: LiveSpeakToUserHandler | undefined;
  const retirementLedger =
    opts.artifactSnapshotRuntimeBaseDir && process.platform !== 'win32'
      ? new SessionRetirementLedger(
          opts.artifactSnapshotRuntimeBaseDir,
          opts.boundWorkspace,
        )
      : undefined;
  const retiringSessions = new Map<string, 'retiring' | 'result_unknown'>();

  function getSessionRetirement(sessionId: string, operationId?: string) {
    const receipt = retirementLedger?.read(sessionId);
    if (
      !receipt ||
      (operationId !== undefined && receipt.operationId !== operationId)
    )
      return undefined;
    if (retirementLedger?.canRetryFenceSync(receipt)) {
      return { ...receipt, awaitingFenceSync: true as const };
    }
    if (
      receipt.state === 'retiring' &&
      retiringSessions.get(sessionId) !== 'retiring'
    ) {
      return { ...receipt, state: 'result_unknown' as const };
    }
    return receipt;
  }

  const defaultSessionScope = opts.sessionScope ?? 'single';
  // Resolved once beside the other option defaults: this default is
  // load-bearing for every non-daemon consumer, and reading `?? true` inline
  // would let a second `initialize` site drift away from it.
  // 日本語: 他のオプション既定値と並べて 1 回だけ解決する。この既定値はデーモン以外のすべての利用者にとって重要で、
  // `?? true` をその場で読むと、2 箇所目の `initialize` がこの値からずれてしまう恐れがあるため。
  const delegateReadTextFileToClient =
    opts.delegateReadTextFileToClient ?? true;
  // `undefined` → default 32 (intentionally tight to avoid resource cliffs).
  // `0` → explicitly unlimited (operator opt-out).
  // `Infinity` → unlimited (programmatic opt-out — accepted as a
  //              long-standing alias since the cap check is `>= max`).
  // `NaN` / negative → throw. A typo / parse error in CLI/config
  //                    silently disabling the daemon's only resource
  //                    guard is fail-OPEN behavior — we'd rather fail
  //                    boot than serve unbounded.
  // 日本語
  // `undefined` → 既定値 32（リソースの急激な枯渇を避けるため意図的に厳しめ）。
  // `0` → 明示的に無制限（運用者による無効化）。
  // `Infinity` → 無制限（プログラムからの無効化。上限チェックが `>= max` なので昔から別名として受け付けている）。
  // `NaN` / 負数 → 例外。CLI/設定の打ち間違いやパースエラーでデーモン唯一のリソースガードが黙って無効になるのは
  // fail-OPEN（安全側でない）な挙動 — 無制限で動かすより起動に失敗するほうを選ぶ。
  let maxSessions: number;
  if (opts.maxSessions === undefined) {
    maxSessions = DEFAULT_MAX_SESSIONS;
  } else if (Number.isNaN(opts.maxSessions)) {
    throw new TypeError(
      `Invalid maxSessions: NaN. Must be a number >= 0 ` +
        `(0 / Infinity = unlimited).`,
    );
  } else if (opts.maxSessions < 0) {
    throw new TypeError(
      `Invalid maxSessions: ${opts.maxSessions}. Must be >= 0 ` +
        `(0 / Infinity = unlimited).`,
    );
  } else if (opts.maxSessions === 0 || opts.maxSessions === Infinity) {
    maxSessions = Infinity;
  } else {
    maxSessions = opts.maxSessions;
  }
  /**
   * Why a channel refuses fresh sessions, if it does. A paired quarantine
   * outlives its flags — an overdue settlement can still clear, and the flags
   * go with the channel once it exits — so it falls back to the reason the
   * episode began with.
   *
   * 日本語
   * チャネルが新規セッションを拒否する理由（拒否している場合）。ペア構成の隔離はフラグより長く続く —
   * 期限超過の決着はまだ解消されうるし、チャネルが終了するとフラグも一緒に消える — ので、
   * そのエピソードが始まったときの理由にフォールバックする。
   */
  const channelUnavailableReason = (
    ci: ChannelInfo,
  ): BridgeChannelUnavailableReason | undefined => {
    if (ci.quarantine?.exitUnverified) return 'channel_exit_unverified';
    if (ci.isQuarantined) return 'restore_cleanup_failed';
    if (ci.overdueAbandonedRestores.size > 0) {
      return 'restore_settlement_overdue';
    }
    if (ci.newSessionCleanupFailed) return 'new_session_cleanup_failed';
    if (ci.overdueAbandonedNewSessions.size > 0) {
      return 'new_session_settlement_overdue';
    }
    if (ci.workspaceChangesMissing?.size) {
      return 'workspace_change_unacknowledged';
    }
    return ci.quarantine?.reason;
  };
  // Two independent conditions close a channel to NEW session work while
  // leaving its existing sessions usable: cleanup after a timed-out restore
  // failed (we no longer know the child's state), or an abandoned restore
  // blew past its settlement grace period (the child is holding work we
  // cannot cancel or account for). Both want existing work to drain so the
  // channel can be recycled, so they share one 503 shape and differ by
  // `reason`. Scanned rather than tracked in a single variable, so a second
  // condemned channel can never silently displace the first. On a paired
  // Bridge the same conditions start a quarantine with a drain deadline; see
  // `syncChannelQuarantine`.
  // 日本語
  // 2 つの独立した条件が、既存セッションは使えるまま、チャネルを「新しい」セッション作業に対して閉じる:
  // タイムアウトした復元の後始末が失敗した（子の状態がもう分からない）場合と、放棄された復元が決着の猶予期間を
  // 大きく超えた（子がキャンセルも把握もできない作業を抱えている）場合。どちらも既存作業をはかせてチャネルを
  // 再利用したいので、同じ 503 の形を共有し `reason` で区別する。単一の変数で追跡せず走査するのは、2 つ目の
  // 処刑対象チャネルが 1 つ目を黙って置き換えることが無いようにするため。ペア構成のブリッジでは、同じ条件で
  // 排出期限付きの隔離を開始する。`syncChannelQuarantine` 参照。
  const freshSessionBlocker = (
    engine: BridgeExecutionEngine | undefined,
  ):
    | { channel: ChannelInfo; reason: BridgeChannelUnavailableReason }
    | undefined => {
    for (const ci of [...channelInfos(), ...releasingQuarantines]) {
      if (executionEngines && ci.harness.executionEngine !== engine) continue;
      // A paired quarantine outlives the channel's termination: until its
      // process tree is confirmed gone, the child may still hold work for its
      // sessions, so no fresh session of the same engine may start beside it.
      // 日本語: ペア構成の隔離はチャネルの終了より長く続く: プロセスツリーの消滅が確認されるまで、子がまだ
      // セッションの作業を抱えているかもしれないので、同じエンジンの新規セッションをその横で開始してはならない。
      if (ci.harness.isDying && !ci.quarantine) continue;
      const reason = channelUnavailableReason(ci);
      if (reason !== undefined) return { channel: ci, reason };
    }
    return undefined;
  };
  const quarantineRetryAfterSeconds = (
    reason: BridgeChannelUnavailableReason,
  ): number =>
    reason.startsWith('new_session_')
      ? abandonedNewSessionRetryAfterSeconds
      : abandonedRestoreRetryAfterSeconds;
  const assertFreshSessionsAvailable = (
    engine: BridgeExecutionEngine | undefined,
  ): void => {
    assertRuntimeNotStopping();
    const blocker = freshSessionBlocker(engine);
    if (blocker) {
      throw new BridgeChannelQuarantinedError(
        blocker.reason,
        quarantineRetryAfterSeconds(blocker.reason),
      );
    }
  };
  /**
   * Q3 of #12737: a quarantined paired channel admits no new prompt. Turns
   * already running may settle; anything new waits until the session is
   * restored on a fresh channel of its engine.
   *
   * 日本語
   * #12737 の Q3: 隔離されたペア構成チャネルは新しいプロンプトを受け付けない。すでに実行中のターンは決着してよいが、
   * 新しいものはそのエンジンの新しいチャネルでセッションが復元されるまで待つ。
   */
  const assertChannelAdmitsPrompts = (entry: SessionEntry): void => {
    const owner = channelInfoForEntry(entry);
    const reason = owner?.quarantine && channelUnavailableReason(owner);
    if (reason) {
      throw new BridgeChannelQuarantinedError(
        reason,
        quarantineRetryAfterSeconds(reason),
        'prompts',
      );
    }
  };
  const assertFreshSessionAdmissionOpen = (): void => {
    // Paired quarantine is checked after selection so a healthy engine remains usable.
    // 日本語: ペア構成の隔離は選択後に確認するので、健全なエンジンは引き続き使える。
    if (executionEngines) assertRuntimeNotStopping();
    else assertFreshSessionsAvailable(undefined);
  };
  const reserveFreshSession = (
    context: BridgeFreshSessionAdmissionContext,
  ): BridgeFreshSessionReservation | undefined => {
    assertFreshSessionAdmissionOpen();
    return opts.freshSessionAdmission?.(context);
  };
  const releaseFreshSessionReservation = (
    reservation: BridgeFreshSessionReservation | undefined,
  ): void => {
    if (!reservation) return;
    try {
      reservation.release();
    } catch (err) {
      opts.onDiagnosticLine?.(
        `qwen serve: fresh session admission release failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
        'warn',
      );
    }
  };
  // In-memory session-catalog clock for the workspace live-state protocol.
  // The generation changes only with this bridge instance; the revision
  // advances on daemon-observed catalog membership and static-metadata
  // changes. Getters return fresh value snapshots so a later mark never
  // mutates a previously handed-out version.
  // 日本語
  // ワークスペースのライブ状態プロトコル用の、メモリ上のセッションカタログ時計。generation はこのブリッジ
  // インスタンスが変わるときだけ変わり、revision はデーモンが観測したカタログのメンバー変化と静的メタデータの
  // 変化で進む。ゲッターは新しい値のスナップショットを返すので、後の更新が以前に渡したバージョンを書き換えることはない。
  const sessionCatalogGeneration = randomUUID();
  let sessionCatalogRevision = 0;
  const getSessionCatalogVersion = (): BridgeSessionCatalogVersion => ({
    generation: sessionCatalogGeneration,
    revision: sessionCatalogRevision,
  });
  const markSessionCatalogChanged = (): void => {
    sessionCatalogRevision += 1;
  };
  const emitSessionLifecycle = (event: BridgeSessionLifecycleEvent): void => {
    // Membership marks advance through this single choke point — every
    // bridge map insertion, deletion, and clear emits here after the
    // mutation. Marking before the host callback keeps a throwing
    // `sessionLifecycle` listener from suppressing the revision change.
    // 日本語: メンバー変化の記録はこの 1 箇所の関所（choke point）を通る — ブリッジの Map への挿入・削除・全消去は
    // すべて変更後にここで発行される。ホストのコールバックより前に記録することで、例外を投げる
    // `sessionLifecycle` リスナーが revision の変化を握りつぶせないようにする。
    markSessionCatalogChanged();
    try {
      opts.sessionLifecycle?.(event);
    } catch (err) {
      const message = `qwen serve: session lifecycle callback failed: ${
        err instanceof Error ? err.message : String(err)
      }`;
      opts.onDiagnosticLine?.(message, 'warn');
      writeStderrLine(message);
    }
  };
  if (defaultSessionScope !== 'single' && defaultSessionScope !== 'thread') {
    throw new TypeError(
      `Invalid sessionScope: ${JSON.stringify(defaultSessionScope)}. ` +
        `Expected 'single' or 'thread'.`,
    );
  }
  // `eventRingSize` follows the same fail-CLOSED posture as
  // `maxSessions`: silently disabling SSE backpressure on a config
  // typo is worse than failing to start. Unlike `maxSessions` there
  // is NO unlimited sentinel — an unbounded ring would grow forever.
  // Soft upper bound MAX_EVENT_RING_SIZE catches operator typos
  // (`--event-ring-size 80000000` instead of `8000000`); at 1M
  // frames × ~500 B/frame the per-session ceiling is already
  // ~500 MB, well past any legitimate use.
  // 日本語
  // `eventRingSize` は `maxSessions` と同じ fail-CLOSED 方針: 設定の打ち間違いで SSE のバックプレッシャーが
  // 黙って無効になるのは、起動失敗より悪い。`maxSessions` と違い無制限の番兵値は無い — 無制限のリングは
  // 永遠に伸びるため。緩い上限 MAX_EVENT_RING_SIZE が運用者の打ち間違い（`8000000` のつもりの
  // `--event-ring-size 80000000`）を捕まえる。100 万フレーム × 約 500 B/フレームでセッションあたり
  // 約 500 MB となり、正当な用途を大きく超える。
  const eventRingSize = opts.eventRingSize ?? DEFAULT_RING_SIZE;
  // `Number.isInteger` already rejects NaN / Infinity / non-finite
  // — no separate `Number.isFinite` guard needed.
  // 日本語: `Number.isInteger` がすでに NaN / Infinity / 非有限値を弾くので、別途 `Number.isFinite` のガードは不要。
  if (
    !Number.isInteger(eventRingSize) ||
    eventRingSize < 1 ||
    eventRingSize > MAX_EVENT_RING_SIZE
  ) {
    throw new TypeError(
      `Invalid eventRingSize: ${opts.eventRingSize}. ` +
        `Must be a positive integer in [1, ${MAX_EVENT_RING_SIZE}].`,
    );
  }
  const eventRingMaxBytes = normalizeMaxRingBytes(opts.eventRingMaxBytes);
  const compactedReplayMaxBytes = normalizeCompactedReplayMaxBytes(
    opts.compactedReplayMaxBytes,
  );
  const maxJournalEvents = normalizeMaxJournalEvents(opts.maxJournalEvents);
  const maxJournalBytes = normalizeMaxJournalBytes(opts.maxJournalBytes);
  // Adaptive live-journal growth is opt-in via the pool: `runQwenServe`
  // derives one from the daemon memory budget (and skips it when the
  // operator pinned the journal flags). No pool → fixed-cap eviction,
  // exactly the pre-growth behavior.
  // 日本語: ライブジャーナルの適応的な成長は、プール（pool）指定で有効化するオプトイン方式: `runQwenServe` が
  // デーモンのメモリ予算から導出する（運用者がジャーナルのフラグを固定した場合は省く）。プール無し →
  // 固定上限での追い出し（成長機能導入前とまったく同じ挙動）。
  const journalGrowthPoolBytes = normalizeJournalGrowthPoolBytes(
    opts.journalGrowthPoolBytes,
  );
  const journalGrowthPolicy =
    journalGrowthPoolBytes !== undefined
      ? createJournalGrowthPolicy({
          baselineEvents: maxJournalEvents,
          baselineBytes: maxJournalBytes,
          poolBytes: journalGrowthPoolBytes,
          hardCapBytes: JOURNAL_GROWTH_HARD_CAP_BYTES,
        })
      : undefined;
  // Daemon-wired shared-pool accounting (see BridgeOptions): the
  // aggregator reports every sharing session's current cap, this
  // bridge's included. Absent on standalone bridges.
  // 日本語: デーモンが配線する共有プールの計上（BridgeOptions 参照）: 集計器は、このブリッジを含む共有中の
  // 全セッションの現在の上限を報告する。単独のブリッジでは未設定。
  const journalGrowthSessionLimits = opts.journalGrowthSessionLimits;
  const channelFactory = opts.channelFactory ?? defaultSpawnChannelFactory;
  async function selectExecutionEngine(
    context: BridgeExecutionSelection,
  ): Promise<BridgeExecutionEngine> {
    const engine = await withTimeout(
      Promise.resolve().then(() =>
        executionEngines!.select(Object.freeze(context)),
      ),
      initTimeoutMs,
      'execution engine selection',
    );
    if (engine !== 'legacy' && engine !== 'managed') {
      throw new Error('Invalid execution engine selection');
    }
    assertFreshSessionsAvailable(engine);
    return engine;
  }

  function assertEngineReceipt(
    response: unknown,
    engine: BridgeExecutionEngine | undefined,
  ): void {
    if (engine === undefined) return;
    const metadata = isRecord(response) ? response['_meta'] : undefined;
    if (
      !isRecord(metadata) ||
      metadata[SESSION_EXECUTION_ENGINE_META_KEY] !== engine
    ) {
      throw new Error(
        `ACP session execution engine receipt does not match ${engine}`,
      );
    }
  }
  // Close over a per-handle env-override snapshot. Calls to
  // `channelFactory` at spawn time receive this as the 2nd arg, so
  // the default factory can merge into the child env without
  // consulting any global state that another concurrent
  // `runQwenServe()` handle might have mutated. Frozen to make
  // accidental mutation throw rather than silently corrupt later
  // spawns.
  // 日本語
  // ハンドルごとの環境変数上書きのスナップショットをクロージャに閉じ込める。起動時の `channelFactory` 呼び出しは
  // これを第 2 引数として受け取るので、既定のファクトリは、並行する別の `runQwenServe()` ハンドルが変更したかもしれない
  // グローバル状態を参照せずに子の環境変数へマージできる。凍結（Object.freeze）しておくことで、誤った変更は
  // 後続の起動を黙って壊すのではなく例外を投げる。
  const childEnvOverrides: Readonly<Record<string, string | undefined>> =
    opts.childEnvOverrides
      ? Object.freeze({ ...opts.childEnvOverrides })
      : Object.freeze({});
  // The mandatory-lease attestation is conjunctive: the frozen overrides must
  // offer the exact Conversations marker AND the configured factory must be
  // attested to forward overrides into the spawned child's environment. A
  // marker-shaped override map paired with a factory that ignores its second
  // argument does not attest, because the child would run unleased while the
  // daemon believes the transcripts are fenced.
  // 日本語
  // 必須リース（mandatory lease）の証明は AND 条件: 凍結された上書きが正確な Conversations マーカーを提供し、
  // かつ設定されたファクトリが上書きを起動した子の環境変数へ転送すると証明されていること。マーカー形の上書きでも、
  // 第 2 引数を無視するファクトリと組み合わせた場合は証明にならない。子はリース無しで動くのに、デーモンは
  // トランスクリプトが保護（fence）されていると思い込んでしまうため。
  const mandatoryLeaseAttested =
    childEnvOverrides[PRIVATE_CONVERSATIONS_RUNTIME_ENV] ===
      PRIVATE_CONVERSATIONS_RUNTIME_ENABLE &&
    (executionEngines
      ? channelFactoryForwardsChildEnv(executionEngines.legacy) &&
        channelFactoryForwardsChildEnv(executionEngines.managed)
      : channelFactoryForwardsChildEnv(channelFactory));
  const initTimeoutMs = opts.initializeTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
  if (!Number.isInteger(initTimeoutMs) || initTimeoutMs <= 0) {
    throw new TypeError(
      `Invalid initializeTimeoutMs: ${initTimeoutMs}. Must be a positive integer.`,
    );
  }
  if (initTimeoutMs > 2_147_483_647) {
    throw new TypeError(
      `Invalid initializeTimeoutMs: ${initTimeoutMs}. Must not exceed the supported timer range.`,
    );
  }
  const newSessionSettlementGraceMs = initTimeoutMs;
  const abandonedNewSessionRetryAfterSeconds =
    restoreRetryAfterSeconds(initTimeoutMs);
  const quarantineDrainTimeoutMs =
    opts.quarantineDrainTimeoutMs ?? DEFAULT_QUARANTINE_DRAIN_TIMEOUT_MS;
  if (
    !Number.isInteger(quarantineDrainTimeoutMs) ||
    quarantineDrainTimeoutMs <= 0 ||
    quarantineDrainTimeoutMs > 2_147_483_647
  ) {
    throw new TypeError(
      `Invalid quarantineDrainTimeoutMs: ${quarantineDrainTimeoutMs}. Must be a positive integer within the supported timer range.`,
    );
  }
  let localRuntimeEpoch = 0;
  const runtimeEpochSource = opts.runtimeEpochSource ?? {
    current: () => localRuntimeEpoch,
    allocate: () => ++localRuntimeEpoch,
  };
  const initialRuntimeEpoch = runtimeEpochSource.current();
  if (!Number.isSafeInteger(initialRuntimeEpoch) || initialRuntimeEpoch < 0) {
    throw new TypeError(
      `Invalid initial runtime epoch: ${initialRuntimeEpoch}.`,
    );
  }
  const sessionRestoreTimeoutMs = resolveSessionRestoreTimeoutMs(opts);
  // Retry hint for an id fenced behind an abandoned restore. The underlying
  // ACP request already exceeded the full budget, so the next useful retry is
  // at least a budget away; the cap keeps the advertised hint sane when an
  // operator configures a very long restore deadline.
  // How long after the public deadline an abandoned restore may keep holding
  // its slot and fence before the channel stops taking fresh work. One further
  // budget: the request already had that long and missed it once.
  // 日本語
  // 放棄された復元の背後で保護されている ID へのリトライのヒント。下層の ACP リクエストはすでに予算全体を超えているので、
  // 次に意味のあるリトライは少なくとも 1 予算分先になる。運用者が非常に長い復元期限を設定した場合でも、上限で
  // 広告するヒントを常識的な値に保つ。
  // 放棄された復元が、公開期限の後どれだけの間スロットと保護を保持し続けてよいか（その後チャネルは新規作業を
  // 受け付けなくなる）。さらに 1 予算分: そのリクエストはすでにその長さを与えられ、一度逃している。
  const restoreSettlementGraceMs = sessionRestoreTimeoutMs;
  const abandonedRestoreRetryAfterSeconds = restoreRetryAfterSeconds(
    sessionRestoreTimeoutMs,
  );
  // Bd1yh + Bd1z5: per-permission deadline + per-session pending cap.
  // Permission caps keep the legacy sentinel behavior; prompt caps are
  // stricter because they are an admission-control surface.
  // 日本語: Bd1yh + Bd1z5: 権限要求ごとの期限 + セッションごとの保留上限。
  // 権限の上限は旧来の番兵値の挙動を保つ。プロンプトの上限は受付制御（admission control）の面なので、より厳しい。
  const permissionTimeoutRaw =
    opts.permissionResponseTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
  const permissionTimeoutMs =
    permissionTimeoutRaw > 0 && Number.isFinite(permissionTimeoutRaw)
      ? // Clamp to 2^31-1: Node treats setTimeout delays larger than
        // this as 1ms (TimeoutOverflowWarning), which would make a
        // huge "effectively never" timeout cancel prompts almost
        // immediately — the opposite of intent. Mirrors the sibling
        // `resolvePositiveFiniteMs` / `resolvedChannelIdleTimeoutMs`.
        // 日本語: 2^31-1 に切り詰める。Node は setTimeout の遅延がこれより大きいと 1ms として扱う
        // （TimeoutOverflowWarning）ので、「事実上無期限」のつもりの巨大なタイムアウトがほぼ即座にプロンプトを
        // キャンセルしてしまう — 意図と正反対。兄弟の `resolvePositiveFiniteMs` / `resolvedChannelIdleTimeoutMs` と同じ。
        Math.min(permissionTimeoutRaw, 2_147_483_647)
      : 0; // 0 = disabled （0 = 無効にする）
  const maxPendingRaw =
    opts.maxPendingPermissionsPerSession ?? DEFAULT_MAX_PENDING_PER_SESSION;
  const maxPendingPerSession =
    maxPendingRaw > 0 && Number.isFinite(maxPendingRaw)
      ? maxPendingRaw
      : Infinity;
  const maxPendingPromptsRaw =
    opts.maxPendingPromptsPerSession ?? DEFAULT_MAX_PENDING_PROMPTS_PER_SESSION;
  let maxPendingPromptsPerSession: number;
  if (
    maxPendingPromptsRaw === 0 ||
    maxPendingPromptsRaw === Number.POSITIVE_INFINITY
  ) {
    maxPendingPromptsPerSession = Infinity;
  } else if (
    !Number.isInteger(maxPendingPromptsRaw) ||
    maxPendingPromptsRaw < 0
  ) {
    throw new TypeError(
      `Invalid maxPendingPromptsPerSession: ${maxPendingPromptsRaw}. ` +
        `Must be a non-negative integer (0 / Infinity = unlimited).`,
    );
  } else {
    maxPendingPromptsPerSession = maxPendingPromptsRaw;
  }
  // The bound path is the canonical form `spawnOrAttach` compares
  // incoming `workspaceCwd` against. The caller MUST pass an already-
  // canonical value (via `canonicalizeWorkspace`). `runQwenServe`
  // does this at boot and threads the same value into both
  // `createHttpAcpBridge` and `createServeApp`; direct embeds / tests
  // must call `canonicalizeWorkspace` first. No redundant
  // `realpathSync.native` here — on case-insensitive / symlinked
  // filesystems two independent calls could disagree if the FS mutates
  // between them. The `path.isAbsolute` guard is a structural input
  // check, not a syscall.
  // 日本語
  // 束縛パスは、`spawnOrAttach` が受け取った `workspaceCwd` と比較する正規形。呼び出し元は必ず正規化済みの値を
  // （`canonicalizeWorkspace` で）渡すこと。`runQwenServe` は起動時にそれを行い、同じ値を `createHttpAcpBridge`
  // と `createServeApp` の両方へ渡す。直接組み込む場合やテストは先に `canonicalizeWorkspace` を呼ぶこと。
  // ここで重ねて `realpathSync.native` は呼ばない — 大文字小文字を区別しない/シンボリックリンクのある
  // ファイルシステムでは、2 回の独立した呼び出しの間に FS が変わると結果が食い違いうるため。
  // `path.isAbsolute` のガードは構造的な入力チェックで、システムコールではない。
  if (!path.isAbsolute(opts.boundWorkspace)) {
    throw new TypeError(
      `Invalid boundWorkspace: "${opts.boundWorkspace}". Must be an ` +
        `absolute path.`,
    );
  }
  const boundWorkspace = opts.boundWorkspace;
  const persistApprovalMode = opts.persistApprovalMode;
  const telemetry = opts.telemetry ?? NOOP_BRIDGE_TELEMETRY;

  // Per-workspace bridge model: the bridge hosts AT MOST one
  // ATTACH-AVAILABLE channel per engine and one default attach-target entry.
  // Multi-session multiplexing happens through `channelInfo.sessionIds`;
  // the `defaultEntry` slot is the FIRST session created (the one a
  // same-workspace attach under `single` scope reuses). Thread-scope
  // sessions add to `byId` but don't displace `defaultEntry`.
  // 日本語
  // ワークスペースごとのブリッジモデル: ブリッジはエンジンごとに「アタッチ可能な」チャネルを最大 1 つと、
  // 既定のアタッチ先エントリを 1 つ持つ。複数セッションの多重化は `channelInfo.sessionIds` で行う。
  // `defaultEntry` は最初に作成されたセッション（`single` スコープでの同一ワークスペースのアタッチが再利用するもの）。
  // thread スコープのセッションは `byId` に追加されるが `defaultEntry` は置き換えない。
  let defaultEntry: SessionEntry | undefined;
  const sessionChannels = new WeakMap<HarnessChannel, ChannelInfo>();
  const getChannelInfo = (channel: HarnessChannel): ChannelInfo =>
    sessionChannels.get(channel)!;
  const currentChannelInfo = (): ChannelInfo | undefined => {
    const channel = harness.current;
    return channel ? getChannelInfo(channel) : undefined;
  };
  function* channelInfos(): IterableIterator<ChannelInfo> {
    for (const channel of harness.values()) yield getChannelInfo(channel);
  }
  const liveChannelInfos = () =>
    [...channelInfos()].filter(
      (info) => info.harness.handshakeComplete && !info.harness.isDying,
    );
  let workspaceMcpStatusCache: ServeWorkspaceMcpStatus | undefined;
  const workspaceMcpToolsCache = new Map<
    string,
    ServeWorkspaceMcpToolsStatus
  >();
  const workspaceMcpResourcesCache = new Map<
    string,
    ServeWorkspaceMcpResourcesStatus
  >();

  const sessionReapIntervalMs = resolvePositiveFiniteMs(
    opts.sessionReapIntervalMs,
    DEFAULT_SESSION_REAP_INTERVAL_MS,
  );
  const sessionIdleTimeoutMs = resolvePositiveFiniteMs(
    opts.sessionIdleTimeoutMs,
    DEFAULT_SESSION_IDLE_TIMEOUT_MS,
  );
  const sessionPromptSettledCloseGraceMs = resolvePositiveFiniteMs(
    opts.sessionPromptSettledCloseGraceMs,
    DEFAULT_SESSION_PROMPT_SETTLED_CLOSE_GRACE_MS,
  );
  let sessionReaper: ReturnType<typeof setInterval> | undefined;

  // Tracks the most recent "activity" event for idle-detection by
  // external schedulers. Updated on prompt start/end and session
  // spawn/restore. `null` until the first activity after boot.
  // 日本語: 外部スケジューラーのアイドル検出用に、最新の「活動」イベントを追跡する。プロンプトの開始/終了と
  // セッションの起動/復元で更新される。起動後最初の活動までは `null`。
  let lastActivityTimestamp: number | null = null;
  let activePromptCounter = 0;
  function touchActivity(entry: SessionEntry): void {
    lastActivityTimestamp = Date.now();
    const channel = channelInfoForEntry(entry)?.harness;
    if (channel && !channel.isDying) {
      channel.lastUsedAt = lastActivityTimestamp;
    }
  }

  /**
   * Daemon-owned facts only: prompts this daemon accepted (queued *or*
   * dispatched), side requests and notifications in flight to the child.
   * These never depend on the child reporting anything, which is why they
   * stay authoritative for a channel that never negotiated.
   *
   * 日本語
   * デーモンが所有する事実のみ: このデーモンが受理したプロンプト（キュー待ち・送出済みのどちらも）、
   * 子へ送信中のサイドリクエストと通知。これらは子の報告に一切依存しないので、ネゴシエートしなかった
   * チャネルに対しても正しい根拠であり続ける。
   */
  function entryHasLocalWork(entry: SessionEntry): boolean {
    return (
      (entry.mcpAppCalls?.size ?? 0) > 0 ||
      entry.pendingPromptCount > 0 ||
      entry.pendingAgentNotificationCount > 0 ||
      entry.sideRequestCount > 0 ||
      !!entry.backgroundTurn
    );
  }

  /**
   * Whether the child's cached hold set is recent enough to be evidence of
   * anything. Anything older than the grading window is not a report that the
   * Session is idle, it is the absence of a report.
   *
   * 日本語
   * 子のキャッシュ済み保持集合が、何かの根拠になるほど新しいかどうか。判定期間より古いものは
   * 「セッションがアイドルだ」という報告ではなく、報告が無いことを意味する。
   */
  function childHoldsAreFresh(
    entry: SessionEntry,
    capability: Pick<ActiveWorkHeartbeatCapabilityV1, 'intervalMs'>,
  ): boolean {
    if (entry.childHoldsAt === null) return false;
    return (
      Date.now() - entry.childHoldsAt <=
      capability.intervalMs * ACTIVE_WORK_STALE_INTERVALS
    );
  }

  /**
   * Whether the child has told us, recently enough to count, that it is
   * holding work for this Session. Positive knowledge only — a channel that
   * never negotiated and one that has gone quiet both answer `false` here,
   * because neither is a report *of work*.
   *
   * 日本語
   * 子が、数えるに足るほど最近、このセッションの作業を保持していると伝えてきたかどうか。肯定的な情報のみ —
   * ネゴシエートしなかったチャネルも、黙ってしまったチャネルも、ここでは `false` を返す。
   * どちらも「作業がある」という報告ではないため。
   */
  function childReportsHeldWork(entry: SessionEntry): boolean {
    const owner = channelInfoForEntry(entry);
    if (!owner?.harness.activeWork) return false;
    if (!childHoldsAreFresh(entry, owner.harness.activeWork)) return false;
    return entry.childHolds !== null && entry.childHolds.size > 0;
  }

  /**
   * Whether the child's side of this Session's state is currently unknown:
   * the channel negotiated reporting, but no snapshot recent enough to grade
   * has arrived. Never-reported and gone-quiet are the same state on purpose —
   * a snapshot from ten minutes ago says nothing about whether a background
   * agent started since.
   *
   * A channel that never negotiated is not "unknown", it is out of scope:
   * treating it as unknown would make every legacy Session unreapable.
   *
   * 日本語
   * このセッションの子側の状態が現在不明かどうか: チャネルは報告機能をネゴシエートしたが、判定に使えるほど
   * 新しいスナップショットが届いていない。一度も報告が無いのと黙ってしまったのは意図的に同じ状態 —
   * 10 分前のスナップショットは、その後バックグラウンドエージェントが起動したかどうかについて何も語らない。
   *
   * ネゴシエートしなかったチャネルは「不明」ではなく対象外: 不明扱いすると旧来のセッションがすべて回収不能になる。
   */
  function childWorkIsUnknown(entry: SessionEntry): boolean {
    const owner = channelInfoForEntry(entry);
    if (!owner?.harness.activeWork) return false;
    return !childHoldsAreFresh(entry, owner.harness.activeWork);
  }

  /**
   * Whether this Session counts as busy for the health surface.
   *
   * Fails closed on ignorance: unknown reads the same as busy, because a
   * controller must not be able to mistake "nobody told me" for "nothing is
   * running". The reporting grade published alongside is what lets a caller
   * tell those two apart when it needs to.
   *
   * 日本語
   * ヘルス表示（health surface）上で、このセッションをビジーとみなすかどうか。
   *
   * 無知に対しては fail-closed: 不明はビジーと同じに読む。制御側が「誰も教えてくれない」を「何も動いていない」と
   * 取り違えられてはならないため。併せて公開される報告の等級（grade）で、必要なら呼び出し元は両者を区別できる。
   */
  function entryHasActiveWork(entry: SessionEntry): boolean {
    return (
      entryHasLocalWork(entry) ||
      childReportsHeldWork(entry) ||
      childWorkIsUnknown(entry)
    );
  }

  function entryActiveWorkState(
    entry: SessionEntry,
  ): NonNullable<BridgeSessionSummary['activeWorkState']> {
    if (entryHasLocalWork(entry) || childReportsHeldWork(entry)) {
      return 'active';
    }
    const capability = channelInfoForEntry(entry)?.harness.activeWork;
    if (!capability) return 'unsupported';
    if (
      childWorkIsUnknown(entry) ||
      ACTIVE_WORK_HOLD_CATEGORIES.some(
        (category) => !capability.categories.includes(category),
      )
    ) {
      return 'unknown';
    }
    return 'idle';
  }

  /**
   * The guards every conditional teardown shares. Automatic cleanup may close
   * through a condemned owner after separately proving the entry settled;
   * direct callers must retain because that owner cannot provide a trustworthy
   * authorization.
   *
   * Note what is deliberately *not* here: `childWorkIsUnknown`. Unknown is not
   * a reason to skip, it is a reason to ask — the candidate goes on to
   * `confirmChildUnheld`, and the child answers authoritatively under its own
   * close gate whether or not its snapshots are arriving. Skipping on unknown
   * instead would retain such a Session forever, with no path that ever
   * resolves it; asking costs one bounded round trip and still retains on any
   * non-answer. Daemon-owned work blocks every conditional attempt outright;
   * a fresh report of held child work additionally blocks automatic cleanup,
   * while a direct caller re-confirms it under the child's close gate.
   *
   * `activeWorkCloseInFlight` is in here because a conditional close is a
   * multi-step, awaited sequence: while one is outstanding this Session is
   * already a teardown candidate under consideration, and a second path
   * evaluating it concurrently would either duplicate the round trip or race
   * its own guards against the first one's outcome.
   *
   * 日本語
   * すべての条件付き破棄（conditional teardown）が共有するガード。自動クリーンアップは、エントリが決着したことを
   * 別途証明した上で、処刑対象の所有者経由でクローズしてよい。直接の呼び出し元は保持（retain）しなければならない —
   * その所有者は信頼できる許可を出せないため。
   *
   * 意図的にここに「無い」ものに注意: `childWorkIsUnknown`。不明はスキップの理由ではなく問い合わせる理由 —
   * 候補は `confirmChildUnheld` へ進み、スナップショットが届いているかどうかにかかわらず、子が自身のクローズゲートの
   * もとで権威ある回答をする。不明でスキップすると、そうしたセッションは解決する経路が無いまま永遠に保持される。
   * 問い合わせのコストは上限付きの 1 往復で、応答が無ければやはり保持する。デーモン所有の作業はすべての条件付き
   * 試行を即座に阻止し、子の保持作業の新しい報告は自動クリーンアップを追加で阻止する。直接の呼び出し元は
   * 子のクローズゲートのもとでそれを再確認する。
   *
   * `activeWorkCloseInFlight` がここにあるのは、条件付きクローズが複数ステップの await を伴う処理だから:
   * 1 つが進行中の間、このセッションはすでに検討中の破棄候補であり、2 つ目の経路が並行して評価すると、
   * 往復を重複させるか、自分のガードを 1 つ目の結果と競合させてしまう。
   */
  function entryCanStartConditionalClose(
    entry: SessionEntry,
    allowCondemnedOwnerClose: boolean,
  ): boolean {
    if (byId.get(entry.sessionId) !== entry) return false;
    if (isClosingOrAuthorizingClose(entry)) return false;
    if (entryHasLocalWork(entry)) return false;
    // A restore in flight looks exactly like an abandoned Session and is the
    // opposite of one. `session/load` registers the entry before it awaits
    // `artifacts.restore()` and `seedSessionUpdates()`, and its first client
    // is registered only after those resolve — so for that whole window there
    // are no clients, no subscribers, and nothing held, and the child answers
    // the conditional close truthfully. Excluded here rather than at the
    // snapshot trigger so every automatic path is covered: the reaper's TTL
    // can elapse inside a slow restore too.
    // 日本語
    // 進行中の復元は、放棄されたセッションとそっくりに見えるが実態は正反対。`session/load` は `artifacts.restore()` と
    // `seedSessionUpdates()` を await する前にエントリを登録し、最初のクライアントはそれらが解決した後にようやく登録される —
    // その間ずっとクライアントも購読者も保持も無く、子は条件付きクローズに正直に答えてしまう。スナップショットの
    // トリガー側ではなくここで除外するのは、すべての自動経路をカバーするため: 回収処理の TTL も遅い復元の最中に切れうる。
    const owner = channelInfoForEntry(entry);
    if (owner?.pendingRestoreIds.has(entry.sessionId)) return false;
    if (owner && channelIsCondemned(owner) && !allowCondemnedOwnerClose) {
      return false;
    }
    // A child that negotiated active-work but cannot report every category
    // the daemon currently relies on must not authorize ordinary teardown.
    // This differs from a legacy child that never negotiated at all: legacy
    // cleanup keeps its historical behavior, while an incomplete negotiated
    // answer is explicitly known not to cover the full retention predicate.
    // 日本語
    // active-work をネゴシエートしたが、デーモンが現在依存するすべてのカテゴリを報告できない子は、通常の破棄を
    // 許可してはならない。これは一度もネゴシエートしなかった旧来の子とは異なる: 旧来のクリーンアップは従来の挙動を保ち、
    // 不完全なネゴシエート済みの回答は「保持判定の全体をカバーしていない」と明示的に分かっているため。
    const capability = owner?.harness.activeWork;
    if (
      capability &&
      childCloseNeedsRoundTrip(owner) &&
      ACTIVE_WORK_HOLD_CATEGORIES.some(
        (category) => !capability.categories.includes(category),
      )
    ) {
      return false;
    }
    return true;
  }

  /**
   * The additional policy guards shared by automatic teardown paths.
   * （訳）自動破棄の経路が共有する追加のポリシーガード。
   */
  function entryIsAutoCloseCandidate(
    entry: SessionEntry,
    opts?: { allowChannelSubscribers?: boolean },
  ): boolean {
    if (!entryCanStartConditionalClose(entry, true)) return false;
    // A channel worker keeps one SSE pump per cached route open. That pump is
    // not a user watching the session; letting it pin the entry keeps the
    // workspace at maxSessions after the channel has stopped using it. The
    // reaper may look past it; the remaining guards below and the child's
    // conditional-close probe still authorize teardown.
    // 日本語
    // チャネルワーカーはキャッシュしたルートごとに SSE のポンプを 1 つ開いたままにする。そのポンプはセッションを
    // 見ているユーザーではない。それにエントリを固定させると、チャネルが使わなくなった後もワークスペースが
    // maxSessions に張り付いてしまう。回収処理はそれを無視してよい。以下の残りのガードと子の条件付きクローズの
    // 問い合わせが、引き続き破棄を許可する。
    if (
      entry.events.subscriberCount > 0 &&
      !(
        opts?.allowChannelSubscribers === true && entry.sourceType === 'channel'
      )
    ) {
      return false;
    }
    const owner = channelInfoForEntry(entry);
    // A probe the child could not answer is retried on the next snapshot, but
    // not on every snapshot forever: a Session the child can never settle
    // would otherwise be re-probed at the report cadence for the lifetime of
    // the daemon, each probe spending a full drain budget and each one holding
    // this Session closed to admission while it runs. The delay is derived
    // from a run of consecutive failures and cleared whenever the daemon
    // learns the Session moved on — an answer, a hold report, or the child
    // dropping it from a snapshot — so a wedge that resolves visibly costs one
    // deferral rather than being stranded. One that resolves silently is
    // re-probed when the delay expires, bounded by the ladder's ceiling.
    //
    // A channel that needs no round trip is exempt: there is no probe to back
    // off from, and deferring would leave the escape hatch unreachable while
    // the retained Session keeps the channel non-empty, so a channel already
    // given up on could never drain.
    // 日本語
    // 子が答えられなかった問い合わせは次のスナップショットで再試行するが、永遠に毎回ではない: 子が決して決着できない
    // セッションは、さもないとデーモンの生涯にわたって報告周期ごとに再問い合わせされ、そのたびに排出予算をまるごと
    // 消費し、実行中はこのセッションへの受付を閉じてしまう。遅延は連続失敗回数から導出され、セッションが先へ進んだと
    // デーモンが知るたび（回答、保持の報告、子がスナップショットからセッションを外す）にクリアされるので、目に見えて
    // 解消した固着は 1 回の延期で済む。黙って解消したものは、遅延の満了時（段階の上限で制限される）に再問い合わせされる。
    //
    // 往復を必要としないチャネルは免除: 後退（back off）すべき問い合わせが無く、延期すると、保持されたセッションが
    // チャネルを空にしない間、脱出口に到達できなくなり、すでに見放したチャネルが二度と排出できなくなる。
    if (
      childCloseNeedsRoundTrip(owner) &&
      entry.activeWorkCloseRetryAt !== null &&
      Date.now() < entry.activeWorkCloseRetryAt
    ) {
      return false;
    }
    // DAEMON-005: hold the session open during the prompt-settled grace
    // window so a poll-based client can reconnect without forcing a
    // session-rebuild epoch_reset resync.
    // 日本語: DAEMON-005: プロンプト決着後の猶予期間中はセッションを開いたままにし、ポーリング型クライアントが
    // セッション再構築（epoch_reset の再同期）を強いられずに再接続できるようにする。
    if (
      entry.promptSettledAt !== null &&
      sessionPromptSettledCloseGraceMs > 0 &&
      Date.now() - entry.promptSettledAt < sessionPromptSettledCloseGraceMs
    ) {
      return false;
    }
    return !childReportsHeldWork(entry);
  }

  /**
   * Whether this Session is off-limits to new work.
   *
   * Two states, one meaning. `closing` is teardown already under way;
   * `activeWorkCloseInFlight` is teardown authorized and being confirmed. Both
   * must refuse admission, or a prompt accepted during the confirmation round
   * trip is lost when the teardown it raced completes.
   *
   * 日本語
   * このセッションが新しい作業を受け付けないかどうか。
   *
   * 2 つの状態で意味は 1 つ。`closing` は破棄がすでに進行中、`activeWorkCloseInFlight` は破棄が許可され確認中。
   * どちらも受付を拒否しなければならない。さもないと、確認の往復中に受理したプロンプトは、競合した破棄が完了した時点で失われる。
   */
  function isClosingOrAuthorizingClose(entry: SessionEntry): boolean {
    return entry.closing || entry.activeWorkCloseInFlight;
  }

  /**
   * DAEMON-005: schedule (or immediately fire) the prompt-settled auto-close.
   *
   * Called from `result.finally` when a prompt settles with no subscriber.
   * When `sessionPromptSettledCloseGraceMs > 0`, stamps `promptSettledAt` and
   * schedules a deferred `maybeCloseIdleSession` so a reconnecting poll-based
   * client has time to cancel the timer via `subscribeEvents` →
   * `clearPromptSettledClose`. When grace is 0, fires immediately (original
   * behavior).
   *
   * 日本語
   * DAEMON-005: プロンプト決着後の自動クローズをスケジュールする（または即座に実行する）。
   *
   * プロンプトが購読者なしで決着したとき `result.finally` から呼ばれる。`sessionPromptSettledCloseGraceMs > 0` なら
   * `promptSettledAt` を記録し、遅延 `maybeCloseIdleSession` をスケジュールして、再接続するポーリング型クライアントが
   * `subscribeEvents` → `clearPromptSettledClose` でタイマーを取り消す時間を与える。猶予が 0 なら即座に実行（元の挙動）。
   */
  function schedulePromptSettledClose(entry: SessionEntry): void {
    if (entry.promptSettledCloseTimer !== undefined) {
      clearTimeout(entry.promptSettledCloseTimer);
      entry.promptSettledCloseTimer = undefined;
    }
    entry.promptSettledAt = Date.now();
    if (sessionPromptSettledCloseGraceMs <= 0) {
      entry.promptSettledAt = null;
      void maybeCloseIdleSession(entry, 'prompt_settled');
      return;
    }
    entry.promptSettledCloseTimer = setTimeout(() => {
      entry.promptSettledCloseTimer = undefined;
      entry.promptSettledAt = null;
      void maybeCloseIdleSession(entry, 'prompt_settled');
    }, sessionPromptSettledCloseGraceMs);
    // Node timer must not prevent process exit.
    // 日本語: Node のタイマーがプロセス終了を妨げないようにする（unref）。
    entry.promptSettledCloseTimer.unref?.();
  }

  /**
   * DAEMON-005: cancel any pending prompt-settled deferred close and clear the
   * stamp. Called when the session is explicitly closed or killed so the stale
   * timer never fires.
   *
   * 日本語
   * DAEMON-005: 保留中のプロンプト決着後の延期クローズを取り消し、記録もクリアする。セッションが明示的に
   * close/kill されたときに呼ばれ、古いタイマーが発火しないようにする。
   */
  function clearPromptSettledClose(entry: SessionEntry): void {
    if (entry.promptSettledCloseTimer !== undefined) {
      clearTimeout(entry.promptSettledCloseTimer);
      entry.promptSettledCloseTimer = undefined;
    }
    entry.promptSettledAt = null;
  }

  /**
   * DAEMON-005: cancel the pending timer but keep `promptSettledAt` set.
   *
   * Called from `subscribeEvents` when a poll-based client reconnects. Stopping
   * the timer prevents a double-fire when the client is actively draining, but
   * leaving the stamp in place means `entryIsAutoCloseCandidate` continues to
   * hold the session open through the subscriber's churn (subscribe → drain →
   * detach). `rearmPromptSettledClose` reschedules the close for the remaining
   * grace time once the last subscriber detaches.
   *
   * 日本語
   * DAEMON-005: 保留中のタイマーは取り消すが `promptSettledAt` は残す。
   *
   * ポーリング型クライアントが再接続したとき `subscribeEvents` から呼ばれる。タイマーを止めることで、クライアントが
   * 能動的に読み出している間の二重発火を防ぎ、記録を残しておくことで、購読者の出入り（subscribe → drain → detach）の
   * 間も `entryIsAutoCloseCandidate` がセッションを開いたままにし続ける。最後の購読者が離れたら
   * `rearmPromptSettledClose` が残りの猶予時間でクローズを再スケジュールする。
   */
  function cancelPromptSettledTimer(entry: SessionEntry): void {
    if (entry.promptSettledCloseTimer !== undefined) {
      clearTimeout(entry.promptSettledCloseTimer);
      entry.promptSettledCloseTimer = undefined;
    }
  }

  /**
   * DAEMON-005: re-arm the grace timer after a subscriber detaches, using the
   * time remaining from the original `promptSettledAt` stamp.
   *
   * Called from `detachClient` when `promptSettledAt` is still set but no timer
   * is running — i.e. after a poll-based client subscribed (cancelling the
   * timer via `cancelPromptSettledTimer`) and then disconnected. If the full
   * grace window has already elapsed the session is closed immediately.
   *
   * 日本語
   * DAEMON-005: 購読者が離れた後、元の `promptSettledAt` 記録からの残り時間で猶予タイマーを再設定する。
   *
   * `promptSettledAt` が残っているがタイマーが動いていないとき — つまりポーリング型クライアントが購読し
   * （`cancelPromptSettledTimer` でタイマーを取り消し）、その後切断したとき — `detachClient` から呼ばれる。
   * 猶予期間全体がすでに経過していれば、セッションは即座に閉じられる。
   */
  function rearmPromptSettledClose(entry: SessionEntry): void {
    if (entry.promptSettledAt === null) return;
    if (entry.promptSettledCloseTimer !== undefined) return;
    const elapsed = Date.now() - entry.promptSettledAt;
    const remaining = sessionPromptSettledCloseGraceMs - elapsed;
    if (remaining <= 0) {
      entry.promptSettledAt = null;
      void maybeCloseIdleSession(entry, 'prompt_settled');
      return;
    }
    entry.promptSettledCloseTimer = setTimeout(() => {
      entry.promptSettledCloseTimer = undefined;
      entry.promptSettledAt = null;
      void maybeCloseIdleSession(entry, 'prompt_settled');
    }, remaining);
    entry.promptSettledCloseTimer.unref?.();
  }

  /**
   * Single decision point for "this Session is detached and has nothing left
   * to do — let it go".
   *
   * Every automatic cleanup path funnels through here (last-client detach,
   * prompt settle, notification settle, a child reporting itself idle) so the
   * automatic policy lives in exactly one place. Explicit close, kill, and
   * shutdown do NOT come through here: a plain explicit close keeps its force
   * semantics, and an explicit `closeIfUnheld` close reaches the shared
   * retention guard directly.
   *
   * 日本語
   * 「このセッションは切り離されていて、もうやることが無い — 手放す」という判断の唯一の決定箇所。
   *
   * すべての自動クリーンアップ経路（最後のクライアントの切り離し、プロンプトの決着、通知の決着、子が自らアイドルと
   * 報告）はここに集約されるので、自動ポリシーはちょうど 1 箇所にある。明示的な close・kill・シャットダウンは
   * ここを通らない: 通常の明示的 close は強制の意味を保ち、明示的な `closeIfUnheld` の close は共有の保持ガードへ直接到達する。
   */
  async function maybeCloseIdleSession(
    entry: SessionEntry,
    reason: string,
  ): Promise<void> {
    // Note the asymmetry, preserved from the call sites this replaces: the
    // kill path keys off `attachCount`, the close path off `clientIds`. A
    // spawn owner that asked for a kill gets one once nothing is attached,
    // even if some client id is still registered. This is a deferred explicit
    // kill, so incomplete child reporting must not turn it into ordinary
    // cleanup or leave it pending forever.
    //
    // `activeWorkCloseInFlight` must stay excluded (the auto-close candidacy
    // gate used to cover it): the reaper can be mid-probe on this same entry,
    // holding the child's close gate for up to `ACTIVE_WORK_CLOSE_TIMEOUT_MS`.
    // A kill fired in that window reaches `beginClose()` as 'Session close is
    // already in progress', and `killSession` escalates any close error to a
    // channel kill — taking down every sibling session with it. The in-flight
    // probe resolves this entry one way or the other; if it retains, the
    // tombstone completes on the next settle event.
    // 日本語
    // 置き換え前の呼び出し箇所から引き継いだ非対称性に注意: kill 経路は `attachCount` を、close 経路は `clientIds` を基準にする。
    // kill を求めた起動元は、何もアタッチされていなければ、クライアント ID が残っていても kill される。これは延期された
    // 明示的 kill なので、子の報告が不完全でも通常のクリーンアップに変えたり、永遠に保留にしたりしてはならない。
    //
    // `activeWorkCloseInFlight` は除外し続けなければならない（以前は自動クローズの候補判定がカバーしていた）: 回収処理が
    // まさにこのエントリを問い合わせ中で、子のクローズゲートを最大 `ACTIVE_WORK_CLOSE_TIMEOUT_MS` 保持している可能性がある。
    // その間に kill すると `beginClose()` で 'Session close is already in progress' になり、`killSession` は close の
    // エラーをチャネルの kill に格上げする — 兄弟セッションまで道連れにしてしまう。進行中の問い合わせがこのエントリを
    // どちらかに決着させ、保持になった場合は次の決着イベントで墓標が完了する。
    if (
      byId.get(entry.sessionId) === entry &&
      !isClosingOrAuthorizingClose(entry) &&
      entry.spawnOwnerWantedKill &&
      entry.attachCount === 0
    ) {
      writeStderrLine(
        `qwen serve: completing deferred kill of session ${JSON.stringify(entry.sessionId)} (${reason})`,
      );
      await bridgeApi.killSession(entry.sessionId).catch(() => {
        /* best-effort; channel.exited will eventually reap anyway （訳: ベストエフォート。いずれ channel.exited が回収する） */
      });
      return;
    }
    if (!entryIsAutoCloseCandidate(entry)) return;
    if (entry.clientIds.size > 0) return;
    await closeIfChildUnheld(entry, {
      trigger: reason,
      closeReason: 'last_client_detached',
      allowCondemnedOwnerClose: true,
    });
  }

  /**
   * Confirm with the child, then tear down locally — holding the in-flight flag
   * across both steps.
   *
   * The span matters. `closeSessionImpl` sets `entry.closing` synchronously, so
   * once teardown starts the ordinary close gate covers the rest; but the
   * conditional-close round trip in front of it is an await of up to
   * `ACTIVE_WORK_CLOSE_TIMEOUT_MS`. Leaving that span unmarked is what would
   * let a client attach, prompt, or rewind into a Session that has already been
   * authorized for destruction. Every admission path therefore checks this flag
   * alongside `closing`, which is what restores the atomicity a single
   * synchronous guard-then-teardown sequence used to give for free.
   *
   * 日本語
   * 子に確認してからローカルで破棄する — 両ステップにわたって進行中フラグを保持したまま。
   *
   * その範囲が重要。`closeSessionImpl` は `entry.closing` を同期的に立てるので、破棄が始まれば通常のクローズゲートが
   * 残りをカバーする。しかしその前の条件付きクローズの往復は、最大 `ACTIVE_WORK_CLOSE_TIMEOUT_MS` の await である。
   * その範囲を無印のままにすると、すでに破棄が許可されたセッションにクライアントがアタッチ・プロンプト・巻き戻しできてしまう。
   * そのためすべての受付経路が `closing` と並べてこのフラグを確認し、かつて同期的な「ガード→破棄」の一連の処理が
   * 自然に与えていた原子性を取り戻している。
   */
  async function closeIfChildUnheld(
    entry: SessionEntry,
    opts: {
      trigger: string;
      closeReason: string;
      allowCondemnedOwnerClose: boolean;
      context?: BridgeClientRequestContext;
      closeOpts?: CloseSessionOpts;
    },
  ): Promise<void> {
    if (runtimeStop) return;
    if (!entryCanStartConditionalClose(entry, opts.allowCondemnedOwnerClose)) {
      return;
    }
    entry.activeWorkCloseInFlight = true;
    try {
      if (!(await confirmChildUnheld(entry, opts.allowCondemnedOwnerClose))) {
        return;
      }
      // Re-check identity, not just liveness. `closeSessionImpl` re-resolves
      // the target by raw id, and the id can be re-registered to a *different*
      // entry during the round trip — an explicit kill removes this one (kill
      // deliberately ignores the in-flight flag, keeping its force semantics)
      // and a `session/load` for the same persisted id registers a fresh one.
      // Without this, the stale continuation tears down the newly restored
      // Session under its just-attached client.
      // 日本語
      // 生存だけでなく同一性も再確認する。`closeSessionImpl` は生の ID で対象を再解決するが、往復の間にその ID が
      // 「別の」エントリへ再登録されうる — 明示的な kill がこれを取り除き（kill は意図的に進行中フラグを無視し強制の意味を保つ）、
      // 同じ永続化 ID の `session/load` が新しいエントリを登録する。このチェックが無いと、古い継続処理が、
      // アタッチしたばかりのクライアントの下で新しく復元されたセッションを破棄してしまう。
      if (byId.get(entry.sessionId) !== entry) return;
      // On a condemned channel we skipped the bounded hold probe above; the
      // agent close that follows must not be unbounded in its place, or we
      // trade one wait on a wedged child for a worse one. Bounding it routes a
      // hang into the unknown-outcome recovery, which kills the channel — and
      // that teardown is exactly what the drain is waiting for.
      // 日本語
      // 処刑対象のチャネルでは上の上限付き保持問い合わせを飛ばした。その代わりに続くエージェントの close を無制限に
      // してはならない。さもないと固まった子への待ちを、より悪い待ちに交換するだけになる。上限を付けることでハングは
      // 結果不明の回復処理へ回り、それがチャネルを kill する — その破棄こそ排出が待っているものだ。
      const condemnedOwner = channelInfoForEntry(entry);
      const agentCloseTimeoutMs =
        condemnedOwner !== undefined && channelIsCondemned(condemnedOwner)
          ? ACTIVE_WORK_CLOSE_TIMEOUT_MS
          : undefined;
      await closeSessionImpl(entry.sessionId, opts.context, {
        ...opts.closeOpts,
        closeIfUnheld: false,
        reason: opts.closeReason,
        ...(agentCloseTimeoutMs !== undefined ? { agentCloseTimeoutMs } : {}),
      }).catch((err) => {
        writeStderrLine(
          `qwen serve: deferred close (${opts.trigger}) failed for ` +
            `${JSON.stringify(entry.sessionId)}: ${err instanceof Error ? (err.stack ?? err.message) : extractErrorMessage(err)}`,
        );
      });
    } finally {
      entry.activeWorkCloseInFlight = false;
    }
  }

  /**
   * Ask the owning child to close this Session only if it holds nothing, and
   * report whether the daemon may now finish its own teardown.
   *
   * The cached hold set says what was true when the last snapshot was built,
   * which is not the same as what is true now — new work can start in the gap.
   * So the authorization to destroy comes from the child, under its close
   * gate, not from the cache. The cache's job is only to decide *when* it is
   * worth asking.
   *
   * The child's gate makes the check atomic **on the child side**: with it held
   * the Session admits no prompt and starts no automatic turn, so a hold cannot
   * appear between the child's read and its teardown. It says nothing about the
   * daemon side — the round trip below is an await, and covering that span is
   * `closeIfChildUnheld`'s job, not this function's.
   *
   * Returns false on every uncertainty: a channel that never negotiated is
   * handled by the pre-existing path, a refusal means work appeared, and a
   * timeout means we cannot tell whether the child closed. None of those are
   * retried here — the next snapshot resolves it, and a Session that is truly
   * gone will be reported with no holds in that snapshot.
   *
   * 日本語
   * このセッションが何も保持していない場合に限ってクローズするよう所有する子に依頼し、デーモンが自身の破棄を
   * 完了してよいかを報告する。
   *
   * キャッシュされた保持集合は最後のスナップショット作成時点での事実であり、現在の事実とは限らない — その隙間に
   * 新しい作業が始まりうる。したがって破棄の許可はキャッシュではなく、子が自身のクローズゲートのもとで出す。
   * キャッシュの役割は「いつ問い合わせる価値があるか」を決めることだけ。
   *
   * 子のゲートは **子の側で** チェックを原子的にする: ゲートを保持している間、セッションはプロンプトを受け付けず
   * 自動ターンも開始しないので、子の読み取りと破棄の間に保持が現れることは無い。デーモン側については何も保証しない —
   * 下の往復は await であり、その範囲をカバーするのはこの関数ではなく `closeIfChildUnheld` の役目。
   *
   * 不確実な場合はすべて false を返す: ネゴシエートしなかったチャネルは既存の経路で扱い、拒否は作業が現れたことを、
   * タイムアウトは子が閉じたか判断できないことを意味する。いずれもここでは再試行しない — 次のスナップショットが
   * 解決し、本当に消えたセッションはそのスナップショットで保持なしとして報告される。
   * 【補足】childHolds（子が報告する保持）の更新は、子からの active-work スナップショット通知（applyActiveWorkSnapshot）で
   * 行われる。報告をネゴシエートしたチャネルでは、ここでの条件付きクローズの確認が「本当に閉じてよいか」の最終判断になる。
   */
  async function confirmChildUnheld(
    entry: SessionEntry,
    allowCondemnedOwnerClose: boolean,
  ): Promise<boolean> {
    const info = channelInfoForEntry(entry);
    if (!info?.harness.activeWork) return true;
    if (info.harness.isDying) return false;
    // Automatic cleanup may reach a channel the session lifecycle has already
    // condemned after proving the entry settled. Its teardown is the only
    // thing that can release a non-cancellable request we have given up on, so
    // that internal path may authorize locally. A direct conditional close has
    // no such proof and must retain instead of trusting an unavailable owner.
    // 日本語
    // 自動クリーンアップは、エントリの決着を証明した後で、セッションのライフサイクルがすでに処刑対象とした
    // チャネルに到達することがある。その破棄こそが、見放したキャンセル不能なリクエストを解放できる唯一の手段なので、
    // その内部経路はローカルで許可してよい。直接の条件付きクローズにはそうした証明が無いので、
    // 利用不能な所有者を信用せず保持しなければならない。
    if (channelIsCondemned(info)) {
      return allowCondemnedOwnerClose;
    }
    try {
      const response = await withTimeout(
        entry.connection.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
          sessionId: entry.sessionId,
          [ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM]: true,
          drainTimeoutMs: sessionCloseDrainBudgetMs(
            ACTIVE_WORK_CLOSE_TIMEOUT_MS,
          ),
        }),
        ACTIVE_WORK_CLOSE_TIMEOUT_MS,
        SERVE_CONTROL_EXT_METHODS.sessionClose,
      );
      // The child answered, so the run of unanswered probes is over — granted
      // or refused. Hoisted above the `closed` branch because a granted close
      // can still fail its local teardown and leave the entry registered and
      // usable, and it must not carry a stale count into the next probe.
      // 日本語: 子が答えた（許可でも拒否でも）ので、無応答の問い合わせの連続は終わり。`closed` 分岐より上に置いたのは、
      // 許可されたクローズでもローカルの破棄に失敗してエントリが登録・利用可能なまま残ることがあり、
      // その場合に古いカウントを次の問い合わせへ持ち越してはならないため。
      entry.activeWorkCloseFailures = 0;
      entry.activeWorkCloseRetryAt = null;
      if (response['closed'] === true) {
        // The child is done with it; only local teardown remains. （訳: 子はもうこのセッションを使い終えた。残るはローカルの破棄だけ）
        return true;
      }
      // Refused: adopt a bounded hold set so the cache reflects the reason we
      // are backing off rather than the stale set that sent us here.
      // 日本語: 拒否された: 上限付きの保持集合を採用し、ここへ来る原因となった古い集合ではなく、
      // 後退（back off）している理由をキャッシュに反映させる。
      const holds = response['holds'];
      if (
        Array.isArray(holds) &&
        holds.length <= ACTIVE_WORK_MAX_SESSION_HOLDS
      ) {
        const adopted = new Map<string, ActiveWorkHoldCategory>();
        for (const hold of holds) {
          if (typeof hold !== 'object' || hold === null) continue;
          const record = hold as Record<string, unknown>;
          const id = record['id'];
          const category = record['category'];
          if (
            typeof id === 'string' &&
            typeof category === 'string' &&
            ACTIVE_WORK_HOLD_CATEGORIES.includes(
              category as ActiveWorkHoldCategory,
            )
          ) {
            adopted.set(id, category as ActiveWorkHoldCategory);
          }
        }
        entry.childHolds = adopted;
        entry.childHoldsAt = Date.now();
      }
      return false;
    } catch (err) {
      entry.activeWorkCloseFailures++;
      const delayMs = activeWorkCloseRetryDelayMs(
        entry.activeWorkCloseFailures,
      );
      entry.activeWorkCloseRetryAt =
        delayMs === null ? null : Date.now() + delayMs;
      writeStderrLine(
        `qwen serve: close-if-unheld for session ${JSON.stringify(entry.sessionId)} ` +
          `did not resolve (${extractErrorMessage(err)}); ` +
          (delayMs === null
            ? `leaving it in place for the next snapshot to settle`
            : `leaving it in place and deferring the next probe by ${delayMs}ms ` +
              `after ${entry.activeWorkCloseFailures} consecutive failures`),
      );
      return false;
    }
  }

  /** Applies a validated channel-wide snapshot to every Session it names. （検証済みのチャネル全体のスナップショットを、そこに名前のあるすべてのセッションへ適用する。） */
  function applyActiveWorkSnapshot(
    info: ChannelInfo,
    snapshot: ActiveWorkSnapshotV1,
  ): void {
    if (!info.harness.activeWork || info.harness.isDying) return;
    // Reordering guard only. A gap is not an error: each snapshot is complete,
    // so the newest one that arrives is the whole truth regardless of what was
    // lost before it.
    // 日本語: 順序の入れ替わりへのガードのみ。欠番はエラーではない: 各スナップショットは完全なので、
    // それ以前に何が失われていても、届いた最新のものが真実のすべてである。
    if (snapshot.seq <= info.harness.activeWork.seq) return;
    info.harness.activeWork.seq = snapshot.seq;
    const now = Date.now();
    const reportedHolds = new Map<
      string,
      Map<string, ActiveWorkHoldCategory>
    >();
    for (const session of snapshot.sessions) {
      const holds = new Map<string, ActiveWorkHoldCategory>();
      for (const hold of session.holds) holds.set(hold.id, hold.category);
      reportedHolds.set(session.sessionId, holds);
    }
    info.harness.activeWork.snapshot = {
      receivedAt: now,
      sessions: reportedHolds,
    };
    const reported = new Map(
      snapshot.sessions.map((session) => [session.sessionId, session]),
    );
    // Iterate what the channel owns rather than what the snapshot named: a
    // Session the child did not mention holds nothing on the child side.
    // Because reports are complete, silence about a Session this channel owns
    // is a statement about that Session, not a gap in the report — so absence
    // and reported-with-no-holds are the same fact and take the same path.
    // That is also how the daemon recovers from a close whose response never
    // made it back: the next snapshot omits the Session, the daemon asks the
    // child once more, and the child answers `closed` for a Session it no
    // longer has.
    //
    // Crucially, absence does NOT authorize local teardown by itself. It only
    // makes the Session a candidate, and every candidate still has to clear
    // the shared guards — a live SSE subscriber or a registered client keeps it
    // exactly as it keeps any other idle Session.
    // 日本語
    // スナップショットに名前のあるものではなく、チャネルが所有するものを走査する: 子が言及しなかったセッションは
    // 子の側で何も保持していない。報告は完全なので、このチャネルが所有するセッションについての沈黙は、報告の欠落ではなく
    // そのセッションについての表明である — よって「不在」と「保持なしで報告」は同じ事実で、同じ経路をたどる。
    // これは応答が戻ってこなかったクローズからデーモンが回復する方法でもある: 次のスナップショットがそのセッションを
    // 省き、デーモンが子にもう一度問い合わせ、子はもう持っていないセッションについて `closed` と答える。
    //
    // 重要なのは、不在それ自体はローカルの破棄を許可しないこと。セッションを候補にするだけで、どの候補も共有ガードを
    // 通過しなければならない — ライブの SSE 購読者や登録済みクライアントは、他のアイドルセッションと同様にそれを保持させる。
    for (const sessionId of Array.from(info.sessionIds)) {
      const entry = byId.get(sessionId);
      if (!entry || entry.channel !== info.channel) continue;
      const report = reported.get(sessionId);
      if (report?.finishedBackgroundTurnId) {
        info.client.finishBackgroundTurn(
          sessionId,
          report.finishedBackgroundTurnId,
          'end_turn',
        );
      }
      const holds = new Map(
        report?.holds.map((hold) => [hold.id, hold.category]),
      );
      const previouslyHeld = entry.childHolds
        ? entry.childHolds.size > 0
        : undefined;
      const running = report
        ? report.hasRunningBackgroundTasks
        : entry.hasRunningBackgroundTasks === undefined
          ? undefined
          : false;
      if (entry.hasRunningBackgroundTasks !== running) {
        entry.hasRunningBackgroundTasks = running;
        markSessionCatalogChanged();
      }
      entry.childHolds = holds;
      entry.childHoldsAt = now;
      // Only a change in whether the Session holds anything counts as
      // activity. Cadence reports must not keep `lastActivityAt` warm, or a
      // long-running agent would defeat every idle-based reclaim downstream.
      // 日本語: セッションが何かを保持しているかどうかの変化だけを活動として数える。定期報告で `lastActivityAt` を
      // 温め続けてはならない。さもないと長時間動くエージェントが、下流のアイドル基準の回収をすべて無効化してしまう。
      if (previouslyHeld !== undefined && previouslyHeld !== holds.size > 0) {
        touchActivity(entry);
      }
      if (holds.size === 0) {
        // Absence is the one recovery signal that cannot be misread: the child
        // has let go of the Session entirely, so a probe can only answer
        // `closed`, and it answers an unknown id from `closeStoredSession`'s
        // early return without ever entering the drain. A backoff earned
        // against a Session the child was still holding no longer applies, and
        // keeping it would suppress exactly the reconciliation described above
        // and strand a ghost entry the child has already destroyed.
        //
        // Deliberately not extended to `child_idle`: named with no holds is the
        // wedge the backoff exists for, and clearing there pins the run at a
        // single failure forever.
        // 日本語
        // 不在は誤読しようのない唯一の回復シグナル: 子はセッションを完全に手放しているので、問い合わせは `closed` としか
        // 答えられず、未知の ID には `closeStoredSession` の早期リターンで答え、排出には一切入らない。子がまだ保持していた
        // セッションに対して得た後退はもう当てはまらず、それを残すと上で述べた整合処理を抑止し、子がすでに破棄した
        // 幽霊エントリを取り残してしまう。
        //
        // 意図的に `child_idle` には広げない: 「名前はあるが保持なし」こそ後退が存在する理由の固着状態であり、
        // そこでクリアすると連続失敗が 1 回に永遠に固定されてしまう。
        if (!reported.has(sessionId)) {
          entry.activeWorkCloseFailures = 0;
          entry.activeWorkCloseRetryAt = null;
        }
        void maybeCloseIdleSession(
          entry,
          reported.has(sessionId) ? 'child_idle' : 'child_dropped',
        );
      } else {
        // Reporting held work is an answer, so a run of unanswered close
        // probes is over: once this Session goes idle again the daemon may
        // probe it on the next snapshot instead of waiting out a backoff that
        // was earned against a different state of the world.
        // 日本語: 保持中の作業の報告は応答なので、無応答のクローズ問い合わせの連続は終わり: このセッションが再び
        // アイドルになったら、別の状況で得た後退を待たずに、次のスナップショットで問い合わせてよい。
        entry.activeWorkCloseFailures = 0;
        entry.activeWorkCloseRetryAt = null;
      }
    }
    // Background tasks and held work finish only in these reports.
    // 日本語: バックグラウンドタスクと保持中の作業は、これらの報告の中でしか完了を知らせない。
    drainQuarantinedChannel(info);
  }

  /**
   * Idempotently clear a session's active-prompt bookkeeping, but only if
   * `promptId` still owns it. The ownership gate matters: after a deadline
   * releases the FIFO, the wedged agent's old `promptPromise` may settle
   * late — while the NEXT prompt is already active — and must not steal
   * that prompt's `activePromptId`/`promptActive` state. Called from the
   * prompt settle path, the echo-failure path, and the deadline path;
   * without the `promptActive` reset here a wedged agent would pin
   * `promptActive` true forever and the session reaper would skip the
   * session indefinitely.
   *
   * 日本語
   * セッションのアクティブプロンプトの記録を冪等にクリアする。ただし `promptId` がまだ所有している場合のみ。
   * 所有権の判定が重要: 期限切れで FIFO が解放された後、固まったエージェントの古い `promptPromise` が遅れて
   * 決着することがあり — その時点で次のプロンプトがすでにアクティブ — その `activePromptId`/`promptActive` を
   * 奪ってはならない。プロンプトの決着経路、エコー失敗経路、期限切れ経路から呼ばれる。ここで `promptActive` を
   * リセットしないと、固まったエージェントが `promptActive` を永遠に true に固定し、セッション回収処理が
   * そのセッションを無期限にスキップしてしまう。
   */
  function settleActivePromptState(entry: SessionEntry, promptId: string) {
    if (entry.activePromptId !== promptId) return;
    entry.events.setEventDetailMode('full');
    delete entry.activePromptId;
    delete entry.activePromptOriginatorClientId;
    if (entry.promptActive) {
      entry.promptActive = false;
      activePromptCounter--;
      entry.sessionLastSeenAt = Date.now();
      touchActivity(entry);
    }
  }

  function resolvePositiveFiniteMs(
    raw: number | undefined,
    fallback: number,
  ): number {
    if (raw === undefined) return fallback;
    // Clamp to 2^31-1: Node.js treats setInterval delays larger than
    // this as 1ms, which would cause a tight CPU-burning loop.
    // 日本語: 2^31-1 に切り詰める。Node.js は setInterval の遅延がこれより大きいと 1ms として扱い、
    // CPU を焼く高頻度ループになってしまう。
    return raw > 0 && Number.isFinite(raw) ? Math.min(raw, 2_147_483_647) : 0;
  }

  function hasNoSessionWork(
    ci: ChannelInfo,
    opts?: ChannelWorkExclusions,
  ): boolean {
    const inFlightSpawnCount =
      ci.sessionSpawnsInFlight -
      (opts?.ignoreCurrentSessionSpawn === true ? 1 : 0);
    const ignoredRestoreIds = new Set(ci.unsettledAbandonedRestores);
    if (opts?.ignoreRestoreId !== undefined) {
      ignoredRestoreIds.add(opts.ignoreRestoreId);
    }
    const pendingRestoreCount = [...ci.pendingRestoreIds].filter(
      (sessionId) => !ignoredRestoreIds.has(sessionId),
    ).length;
    const outerRestoreCount = [...inFlightRestores.entries()].filter(
      ([sessionId, restore]) =>
        !ignoredRestoreIds.has(sessionId) &&
        (!restore.lifecycle.channel || restore.lifecycle.channel === ci),
    ).length;
    return (
      ci.sessionIds.size === 0 &&
      unboundSessionSpawns === 0 &&
      pendingRestoreCount === 0 &&
      inFlightSpawnCount === 0 &&
      outerRestoreCount <= 0
    );
  }

  function beginWorkspaceMcpDiscovery(ci: ChannelInfo): void {
    workspaceMcpStatusCache = undefined;
    workspaceMcpToolsCache.clear();
    workspaceMcpResourcesCache.clear();
    ci.workspaceMcpDiscoveryInFlight = true;
    if (ci.workspaceMcpDiscoveryTimer) {
      clearTimeout(ci.workspaceMcpDiscoveryTimer);
    }
    ci.workspaceMcpDiscoveryTimer = setTimeout(() => {
      ci.workspaceMcpDiscoveryTimer = undefined;
      if (ci.harness.isDying) return;
      void harness.retireChannelAfterSessionsDrain(
        ci.harness,
        'workspace MCP discovery timeout',
      );
    }, MCP_RESTART_TIMEOUT_MS);
    ci.workspaceMcpDiscoveryTimer.unref();
  }

  function finishWorkspaceMcpDiscovery(ci: ChannelInfo): void {
    ci.harness.lastUsedAt = Date.now();
    ci.workspaceMcpDiscoveryInFlight = false;
    if (ci.workspaceMcpDiscoveryTimer) {
      clearTimeout(ci.workspaceMcpDiscoveryTimer);
      ci.workspaceMcpDiscoveryTimer = undefined;
    }
  }

  function invalidateWorkspaceMcpDetailCache(serverName: string): void {
    workspaceMcpToolsCache.delete(serverName);
    workspaceMcpResourcesCache.delete(serverName);
  }

  /**
   * Whether this channel should be torn down once its visible work drains,
   * rather than handed back to the idle-channel policy. Derived, not sticky:
   * a channel is condemned only while a reason still holds.
   *
   * 日本語
   * このチャネルを、見えている作業がはけた時点でアイドルチャネルのポリシーに戻すのではなく破棄すべきかどうか。
   * 固定値ではなく導出値: 理由が残っている間だけ処刑対象になる。
   */
  function channelShouldReapWhenIdle(ci: ChannelInfo): boolean {
    return (
      ci.harness.emptyReapPending ||
      ci.harness.retireWhenSessionsDrain ||
      ci.unsettledAbandonedRestores.size > 0 ||
      ci.unsettledAbandonedNewSessions.size > 0 ||
      ci.isQuarantined ||
      ci.newSessionCleanupFailed ||
      // A paired quarantine retires the channel even after its cause clears. （訳: ペア構成の隔離は、原因が解消した後もチャネルを退役させる）
      ci.quarantine !== undefined
    );
  }

  function channelIsCondemned(ci: ChannelInfo): boolean {
    return (
      ci.isQuarantined ||
      ci.overdueAbandonedRestores.size > 0 ||
      ci.newSessionCleanupFailed ||
      ci.overdueAbandonedNewSessions.size > 0 ||
      // A paired quarantine stays condemned after an overdue cause clears. （訳: ペア構成の隔離は、期限超過の原因が解消した後も処刑対象のまま）
      ci.quarantine !== undefined
    );
  }

  // Paired quarantines whose root process exited while the registry has not
  // released its process tree yet. They keep their engine closed.
  // 日本語: ルートプロセスは終了したが、レジストリがまだプロセスツリーを解放していないペア構成の隔離。
  // これらはエンジンを閉じたままにする。
  const releasingQuarantines = new Set<ChannelInfo>();

  /**
   * Start a paired channel's quarantine when it first stops taking fresh
   * sessions; every site that sets a cause calls this afterwards.
   *
   * Every current cause means the child holds work the daemon can no longer
   * account for, so the quarantine never ends before the channel does: its
   * settled sessions are closed now and again as each one settles, it retires
   * as soon as it drains, and the drain deadline bounds the wait.
   *
   * 日本語
   * ペア構成チャネルが初めて新規セッションを受け付けなくなったときに隔離を開始する。原因を設定する箇所は
   * すべてその後でこれを呼ぶ。
   *
   * 現在の原因はいずれも「子がデーモンにはもう把握できない作業を抱えている」ことを意味するので、隔離は
   * チャネルより先に終わることは無い: 決着済みのセッションは今すぐ、そして決着するたびにクローズされ、
   * 排出し終えた時点で退役し、排出期限が待ち時間を制限する。
   */
  function syncChannelQuarantine(ci: ChannelInfo): void {
    if (!executionEngines || !harness.has(ci.harness)) return;
    if (!ci.quarantine) {
      const reason = channelUnavailableReason(ci);
      if (reason === undefined || ci.harness.isDying) return;
      startChannelQuarantine(ci, reason);
    }
    drainQuarantinedChannel(ci);
  }

  function quarantineTelemetry(
    ci: ChannelInfo,
    episode: ChannelQuarantine,
  ): BridgeTelemetryAttributes {
    return {
      'qwen-code.daemon.acp_channel.id': ci.id,
      'qwen-code.daemon.acp_channel.execution_engine':
        ci.harness.executionEngine ?? 'legacy',
      'qwen-code.daemon.acp_channel.quarantine_reason': episode.reason,
      'qwen-code.daemon.acp_channel.quarantine_age_ms':
        Date.now() - episode.startedAt,
      'qwen-code.daemon.acp_channel.session_count': ci.sessionIds.size,
    };
  }

  function startChannelQuarantine(
    ci: ChannelInfo,
    reason: BridgeChannelUnavailableReason,
  ): void {
    const episode: ChannelQuarantine = {
      startedAt: Date.now(),
      reason,
      exitUnverified: false,
    };
    episode.drainTimer = setTimeout(
      () => onChannelQuarantineDeadline(ci, episode),
      quarantineDrainTimeoutMs,
    );
    episode.drainTimer.unref();
    ci.quarantine = episode;
    writeStderrLine(
      `qwen serve: quarantining ${ci.harness.executionEngine ?? 'legacy'} ACP channel ${ci.id} (${reason}); ` +
        `refusing new sessions and turns, terminating it in ${quarantineDrainTimeoutMs}ms unless it drains first`,
    );
    telemetry.event('channel.quarantine.started', {
      ...quarantineTelemetry(ci, episode),
      'qwen-code.daemon.acp_channel.quarantine_drain_timeout_ms':
        quarantineDrainTimeoutMs,
    });
  }

  /**
   * The root process exiting ends the channel, but the quarantine ends only
   * once the registry has released the process tree: until then descendants
   * may still hold the sessions' work, so the engine stays closed.
   *
   * 日本語
   * ルートプロセスの終了でチャネルは終わるが、隔離が終わるのはレジストリがプロセスツリーを解放してから:
   * それまでは子孫プロセスがセッションの作業を抱えている可能性があるので、エンジンは閉じたまま。
   */
  function finishQuarantineAtExit(ci: ChannelInfo): void {
    const episode = ci.quarantine;
    if (!episode) return;
    const released = ci.channel.registryReleased;
    if (!released) {
      endChannelQuarantine(ci);
      return;
    }
    if (episode.drainTimer) {
      clearTimeout(episode.drainTimer);
      episode.drainTimer = undefined;
    }
    releasingQuarantines.add(ci);
    armQuarantineExitCheck(ci, episode);
    void released.then(() => endChannelQuarantine(ci));
  }

  function endChannelQuarantine(ci: ChannelInfo): void {
    const episode = ci.quarantine;
    if (!episode) return;
    ci.quarantine = undefined;
    releasingQuarantines.delete(ci);
    if (episode.drainTimer) clearTimeout(episode.drainTimer);
    if (episode.exitTimer) clearTimeout(episode.exitTimer);
    if (shuttingDown && !episode.exitUnverified) return;
    writeStderrLine(
      `qwen serve: quarantine of ACP channel ${ci.id} ended after ${Date.now() - episode.startedAt}ms; its process is gone`,
    );
    telemetry.event('channel.quarantine.ended', {
      ...quarantineTelemetry(ci, episode),
      'qwen-code.daemon.acp_channel.quarantine_exit_unverified':
        episode.exitUnverified,
    });
  }

  /**
   * The deadline starts cleanup; it proves nothing about the process. Running
   * turns are asked to cancel and the channel is terminated with the ordinary
   * escalation, but sessions, ids and admission stay allocated until the exit
   * handler runs.
   *
   * 日本語
   * 期限はクリーンアップを開始するだけで、プロセスについて何も証明しない。実行中のターンにはキャンセルを依頼し、
   * チャネルは通常のエスカレーションで終了させるが、セッション・ID・受付枠は終了ハンドラーが走るまで確保したまま。
   */
  function onChannelQuarantineDeadline(
    ci: ChannelInfo,
    episode: ChannelQuarantine,
  ): void {
    if (ci.quarantine !== episode || shuttingDown) return;
    episode.drainTimer = undefined;
    const unsettled = Array.from(ci.sessionIds).flatMap((sessionId) => {
      const entry = byId.get(sessionId);
      return entry?.channel === ci.channel && !entryIsSettled(entry)
        ? [entry]
        : [];
    });
    writeStderrLine(
      `qwen serve: quarantined ACP channel ${ci.id} reached its ${quarantineDrainTimeoutMs}ms drain deadline; ` +
        `cancelling ${unsettled.length} unsettled session(s) and terminating it`,
    );
    telemetry.event('channel.quarantine.deadline', {
      ...quarantineTelemetry(ci, episode),
      'qwen-code.daemon.acp_channel.unsettled_session_count': unsettled.length,
    });
    for (const entry of unsettled) {
      void bridgeApi
        .cancelSession(entry.sessionId, {
          sessionId: entry.sessionId,
          _meta: { [PROMPT_CANCEL_REASON_META_KEY]: 'interrupted' },
        })
        .catch(() => undefined);
    }
    // Terminating the channel starts its exit check (see
    // `onChannelTerminationStart`).
    // 日本語: チャネルの終了で終了チェックが始まる（`onChannelTerminationStart` 参照）。
    void harness.killChannelWithLog(ci.harness, 'quarantine drain deadline');
  }

  /**
   * A child still not confirmed gone one budget after its termination began
   * (never less than the registry's own termination window) is reported as
   * needing an operator; its engine stays closed meanwhile. Armed when a kill
   * or reap starts terminating the channel (the deadline, a drained channel's
   * reap, a failed close's recovery), when its transport fails, or when its
   * root exits before the registry releases the tree.
   *
   * 日本語
   * 終了開始から 1 予算分（レジストリ自身の終了猶予より短くはならない）経っても消滅が確認できない子は、運用者の
   * 対応が必要と報告される。その間エンジンは閉じたまま。kill または回収がチャネルの終了を始めたとき（期限、
   * 排出済みチャネルの回収、失敗したクローズの回復）、トランスポートが失敗したとき、レジストリがツリーを解放する前に
   * ルートが終了したときに設定される。
   */
  function armQuarantineExitCheck(
    ci: ChannelInfo,
    episode: ChannelQuarantine,
  ): void {
    if (ci.quarantine !== episode || episode.exitTimer) return;
    if (episode.exitUnverified) return;
    const exitCheckMs = Math.max(initTimeoutMs, QUARANTINE_EXIT_CHECK_FLOOR_MS);
    episode.exitTimer = setTimeout(() => {
      episode.exitTimer = undefined;
      if (ci.quarantine !== episode) return;
      episode.exitUnverified = true;
      const engine = ci.harness.executionEngine ?? 'legacy';
      writeStderrLine(
        `qwen serve: quarantined ${engine} ACP channel ${ci.id} is not confirmed gone ${exitCheckMs}ms after termination; ` +
          `operator action required — new ${engine} sessions stay refused until it is`,
      );
      telemetry.event(
        'channel.quarantine.exit_unverified',
        quarantineTelemetry(ci, episode),
      );
    }, exitCheckMs);
    episode.exitTimer.unref();
  }

  /**
   * Whether a quarantined channel may run a background notification turn. A
   * report of background work is admitted whether that work began before the
   * quarantine or was started by a turn admitted during it: the work already
   * exists, and refusing its report never retires the channel sooner, because
   * the child keeps the report queued and keeps reporting it as held work. The
   * drain deadline, not a refusal, bounds how long admitted turns keep the
   * channel busy. A message from another session is new input and is refused,
   * and so is every turn once the channel's termination has begun. A session
   * fenced by a tightening change is refused before this is asked.
   *
   * 日本語
   * 隔離中のチャネルがバックグラウンド通知ターンを実行してよいかどうか。バックグラウンド作業の報告は、その作業が
   * 隔離前に始まったものでも隔離中に受理されたターンが始めたものでも受け付ける: 作業はすでに存在し、報告を拒否しても
   * チャネルが早く退役するわけではない（子は報告をキューに残し、保持中の作業として報告し続ける）。受理されたターンが
   * チャネルをどれだけビジーにできるかは、拒否ではなく排出期限が制限する。他セッションからのメッセージは新しい入力
   * なので拒否し、チャネルの終了が始まった後はすべてのターンを拒否する。権限を厳しくする変更で保護されたセッションは、
   * これが問われる前に拒否される。
   */
  function quarantineAdmitsBackgroundTurn(
    ci: ChannelInfo,
    turn: BackgroundNotificationTurn,
  ): boolean {
    return turn.kind !== 'peer' && !ci.harness.isDying;
  }

  /**
   * Whether a Session on a quarantined channel has nothing left that its
   * channel's termination would interrupt: no queued or running prompt, no
   * automatic turn, no notification or side request in flight, no background
   * task and no work the child reports holding.
   *
   * 日本語
   * 隔離中チャネル上のセッションに、チャネルの終了で中断されるものが何も残っていないかどうか: キュー待ち/実行中の
   * プロンプト、自動ターン、送信中の通知やサイドリクエスト、バックグラウンドタスク、子が保持を報告する作業のいずれも無い。
   */
  function entryIsSettled(entry: SessionEntry): boolean {
    return (
      !entryHasLocalWork(entry) &&
      !entry.promptActive &&
      !entry.goalTurnActive &&
      entry.hasRunningBackgroundTasks !== true &&
      !childReportsHeldWork(entry)
    );
  }

  /**
   * Close the settled Sessions of a quarantined channel. Each close is
   * authorized locally and bounded, as on any condemned channel; closing the
   * last one lets the ordinary reap retire the channel before its deadline.
   *
   * 日本語
   * 隔離中チャネルの決着済みセッションをクローズする。各クローズは他の処刑対象チャネルと同様にローカルで許可され
   * 上限付き。最後の 1 つを閉じると、通常の回収処理が期限前にチャネルを退役させられる。
   */
  function drainQuarantinedChannel(ci: ChannelInfo): void {
    if (!ci.quarantine || ci.harness.isDying) return;
    for (const sessionId of Array.from(ci.sessionIds)) {
      const entry = byId.get(sessionId);
      if (
        !entry ||
        entry.channel !== ci.channel ||
        isClosingOrAuthorizingClose(entry) ||
        resetPendingSessions.has(sessionId) ||
        ci.pendingRestoreIds.has(sessionId) ||
        !entryIsSettled(entry)
      ) {
        continue;
      }
      void closeIfChildUnheld(entry, {
        trigger: 'channel_quarantine',
        closeReason: 'channel_quarantined',
        allowCondemnedOwnerClose: true,
      });
    }
    void harness.reapPendingEmptyChannel(ci.harness);
  }

  function drainQuarantinedChannelFor(entry: SessionEntry): void {
    const owner = channelInfoForEntry(entry);
    if (owner) drainQuarantinedChannel(owner);
  }

  function assertSessionAdmitsSideRequest(entry: SessionEntry): void {
    if (isClosingOrAuthorizingClose(entry)) {
      throw new SessionNotFoundError(
        entry.sessionId,
        'The session is closing; retry after close completes',
        'session_closing',
      );
    }
    assertChannelAdmitsPrompts(entry);
  }

  /**
   * Admit a request for a Session that is not a turn but still starts work in
   * the child, the way a prompt is admitted, and count it until it answers so
   * idle cleanup and quarantine drains do not close the Session under it.
   *
   * 日本語
   * ターンではないが子で作業を開始するセッションへのリクエストを、プロンプトと同じように受け付け、応答するまで数える。
   * これによりアイドルクリーンアップや隔離の排出がその最中にセッションを閉じないようにする。
   * 【補足】戻り値の関数は「終了時に呼ぶ解放関数」。呼び出し側は try/finally でこれを呼んで sideRequestCount を戻す。
   */
  function beginSideRequest(entry: SessionEntry): () => void {
    assertSessionAdmitsSideRequest(entry);
    entry.sideRequestCount += 1;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      entry.sideRequestCount = Math.max(0, entry.sideRequestCount - 1);
      drainQuarantinedChannelFor(entry);
      void maybeCloseIdleSession(entry, 'side_request_settled');
    };
  }

  /**
   * Whether a conditional close on this channel has to ask the child at all.
   *
   * The mirror of the automatic-cleanup form of `confirmChildUnheld`'s two
   * authorize-locally short-circuits: a channel that never negotiated
   * active-work, and a condemned channel whose entry was already proved
   * settled, are both closed locally with no round trip. Guards that back off a
   * *probe* must consult this rather than re-derive the pair by hand, or they
   * keep deferring an entry whose teardown needs nobody's permission — and for
   * a condemned channel that teardown is the only thing that can release a
   * request nobody is going to answer, while the retained Session is what keeps
   * the channel non-empty and its drain from ever completing.
   *
   * `confirmChildUnheld`'s third non-round-trip exit, `isDying`, deliberately
   * does not belong here: it retains the Session rather than authorizing its
   * close, and it sits ahead of the condemned check, so folding it in would
   * flip a dying-and-condemned channel from retain to authorize.
   *
   * 日本語
   * このチャネルでの条件付きクローズが、そもそも子に問い合わせる必要があるかどうか。
   *
   * 自動クリーンアップ版の `confirmChildUnheld` にある 2 つの「ローカルで許可」の近道の鏡像: active-work を
   * ネゴシエートしなかったチャネルと、エントリの決着がすでに証明された処刑対象チャネルは、どちらも往復なしで
   * ローカルにクローズされる。「問い合わせ」を後退させるガードは、この 2 条件を手で導出し直さずこれを参照すること。
   * さもないと、誰の許可も要らない破棄を延期し続けてしまう — 処刑対象チャネルでは、その破棄こそ誰も答えない
   * リクエストを解放できる唯一の手段で、保持されたセッションがチャネルを空にせず、排出を永遠に完了させない。
   *
   * `confirmChildUnheld` の 3 つ目の往復なしの出口 `isDying` は意図的にここに含めない: それはクローズを許可するのでは
   * なくセッションを保持し、処刑対象チェックより前にあるので、ここに畳み込むと「終了中かつ処刑対象」のチャネルが
   * 保持から許可へ反転してしまう。
   */
  function childCloseNeedsRoundTrip(owner: ChannelInfo | undefined): boolean {
    return (
      owner !== undefined &&
      owner.harness.activeWork !== undefined &&
      !channelIsCondemned(owner)
    );
  }

  /**
   * A restore that blew its public deadline is left running because the ACP
   * request cannot be cancelled — but "cannot cancel" must not mean "wait
   * forever". One further budget after abandonment, a still-unsettled restore
   * closes the channel to NEW session work: it is holding an admission slot,
   * an in-flight entry, and a session-id fence that nothing else can release.
   * Existing sessions keep running, and once they drain the channel is reaped,
   * which closes the transport and finally releases the hung request. We
   * deliberately do NOT force-kill a channel that still has live siblings —
   * that is the failure this whole change exists to remove. A paired Bridge
   * bounds the wait instead: its quarantine drain deadline terminates the
   * channel (see `syncChannelQuarantine`).
   *
   * 日本語
   * 公開期限を超えた復元は、ACP リクエストがキャンセルできないので実行したまま残される — しかし「キャンセルできない」
   * が「永遠に待つ」を意味してはならない。放棄後さらに 1 予算分経っても決着しない復元は、チャネルを「新しい」
   * セッション作業に対して閉じる: それは受付枠、進行中エントリ、セッション ID の保護を保持しており、他の何も
   * それを解放できない。既存のセッションは動き続け、それらがはけたらチャネルは回収され、トランスポートが閉じて
   * ハングしたリクエストがようやく解放される。まだ生きた兄弟がいるチャネルを強制 kill することは意図的にしない —
   * それこそこの変更全体が取り除こうとした障害である。ペア構成のブリッジは代わりに待ち時間を制限する:
   * 隔離の排出期限がチャネルを終了させる（`syncChannelQuarantine` 参照）。
   */
  function armRestoreSettlementGrace(
    ci: ChannelInfo,
    sessionId: string,
    action: 'load' | 'resume',
  ): void {
    if (ci.restoreSettlementTimers.has(sessionId)) return;
    const timer = setTimeout(() => {
      ci.restoreSettlementTimers.delete(sessionId);
      if (!ci.unsettledAbandonedRestores.has(sessionId)) return;
      if (ci.harness.isDying || !harness.has(ci.harness)) return;
      ci.overdueAbandonedRestores.add(sessionId);
      writeStderrLine(
        `qwen serve: abandoned session/${action} for ${JSON.stringify(sessionId)} has not settled ` +
          `${restoreSettlementGraceMs}ms after its deadline; refusing fresh sessions on channel ${ci.id} until it settles or drains`,
      );
      telemetry.event('session.restore.settlement_overdue', {
        'qwen-code.daemon.session_restore.action': action,
        'qwen-code.daemon.session_restore.timeout_ms': sessionRestoreTimeoutMs,
        'qwen-code.daemon.session_restore.settlement_grace_ms':
          restoreSettlementGraceMs,
        'qwen-code.daemon.acp_channel.id': ci.id,
        'session.id': sessionId,
      });
      syncChannelQuarantine(ci);
      void harness.reapPendingEmptyChannel(ci.harness, {
        ignoreRestoreId: sessionId,
      });
    }, restoreSettlementGraceMs);
    timer.unref();
    ci.restoreSettlementTimers.set(sessionId, timer);
  }

  function armNewSessionSettlementGrace(
    ci: ChannelInfo,
    token: symbol,
    requestedSessionId: string | undefined,
  ): void {
    if (ci.newSessionSettlementTimers.has(token)) return;
    const timer = setTimeout(() => {
      ci.newSessionSettlementTimers.delete(token);
      if (!ci.unsettledAbandonedNewSessions.has(token)) return;
      if (ci.harness.isDying || !harness.has(ci.harness)) return;
      ci.overdueAbandonedNewSessions.add(token);
      writeStderrLine(
        `qwen serve: abandoned newSession${requestedSessionId ? ` for ${JSON.stringify(requestedSessionId)}` : ''} has not settled ` +
          `${newSessionSettlementGraceMs}ms after its deadline; refusing fresh sessions on channel ${ci.id} until it settles or drains`,
      );
      telemetry.event('session.new.settlement_overdue', {
        'qwen-code.daemon.session_new.timeout_ms': initTimeoutMs,
        'qwen-code.daemon.session_new.settlement_grace_ms':
          newSessionSettlementGraceMs,
        'qwen-code.daemon.acp_channel.id': ci.id,
        ...(requestedSessionId ? { 'session.id': requestedSessionId } : {}),
      });
      syncChannelQuarantine(ci);
      void harness.reapPendingEmptyChannel(ci.harness);
    }, newSessionSettlementGraceMs);
    timer.unref();
    ci.newSessionSettlementTimers.set(token, timer);
  }

  async function withEnsuredWorkspaceControl<T>(
    fn: (ci: ChannelInfo) => Promise<T>,
  ): Promise<T> {
    harness.reserveRuntimeOperation();
    try {
      const ci = getChannelInfo(await harness.ensure());
      return await harness.withWorkspaceControl(ci.harness, () => fn(ci));
    } finally {
      await harness.releaseRuntimeOperationReservation('workspace control');
    }
  }

  function withWorkspaceStatusRead<T>(
    ci: ChannelInfo,
    fn: () => Promise<T>,
  ): Promise<T> {
    return harness.withWorkspaceControl(ci.harness, fn, false);
  }

  interface WorkspaceChange {
    kind:
      | 'permissions'
      | 'settings'
      | 'sessionWorkflow'
      | 'modelProviders'
      | 'skills';
    tightening: boolean;
    /** Only the workspace-control engine persists it. （ワークスペース制御エンジンだけがこれを永続化する。） */
    persistedByControl: boolean;
    payload: Record<string, unknown>;
  }

  // Workspace commands that change what live sessions may do. A paired Bridge
  // also sends each of them to every live channel of another engine.
  // 日本語: ライブセッションに許される操作を変えるワークスペースコマンド。ペア構成のブリッジは、
  // それぞれを別エンジンのすべてのライブチャネルにも送る。
  function sessionAffectingChange(
    method: string,
    params: Record<string, unknown> | undefined,
  ): WorkspaceChange | undefined {
    switch (method) {
      case 'qwen/permissions/setRules':
        return {
          kind: 'permissions',
          tightening: true,
          persistedByControl: true,
          payload: { scope: params?.['scope'] },
        };
      case SERVE_CONTROL_EXT_METHODS.workspaceReload:
        return {
          kind: 'settings',
          tightening: true,
          persistedByControl: false,
          payload: {},
        };
      case SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow:
        return {
          kind: 'sessionWorkflow',
          tightening: params?.['enabled'] === true,
          persistedByControl: false,
          payload: { enabled: params?.['enabled'] },
        };
      case SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload:
        return {
          kind: 'modelProviders',
          tightening: params?.['subscriptionSignedOut'] === true,
          persistedByControl: false,
          payload:
            params?.['subscriptionSignedOut'] === true
              ? { subscriptionSignedOut: true }
              : {},
        };
      case SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh:
        return {
          kind: 'skills',
          tightening: false,
          persistedByControl: false,
          payload: {
            reason: params?.['reason'] ?? 'all',
            ...(params?.['includeUserSettings'] !== undefined
              ? { includeUserSettings: params['includeUserSettings'] }
              : {}),
          },
        };
      default:
        return undefined;
    }
  }

  let workspaceChangeRevision = 0;

  // Track ACP settlement rather than the public timeout: a late settings
  // reload can still change the approval mode used by a queued delegation.
  // 日本語: 公開タイムアウトではなく ACP の決着を追跡する: 遅れて来た設定の再読み込みでも、
  // キュー待ちの委譲（delegation）が使う承認モードを変えうるため。
  async function trackApprovalModeReload<T>(
    ci: ChannelInfo,
    request: Promise<T>,
  ): Promise<T> {
    ci.approvalModeReload.generation++;
    ci.approvalModeReload.inFlight++;
    try {
      return await request;
    } finally {
      ci.approvalModeReload.inFlight--;
    }
  }

  /** Sends a change to every live channel of another engine; returns the ones that did not acknowledge it. （別エンジンのすべてのライブチャネルへ変更を送り、受領確認しなかったものを返す。） */
  async function propagateWorkspaceChange(
    change: WorkspaceChange,
    timeoutMs: number,
  ): Promise<{
    revision: number;
    unacknowledged: string[];
    skillsRefreshFailed: boolean;
  }> {
    // Legacy is workspace control. A Legacy channel that replaced a timed-out
    // one while the command ran has read the current settings itself.
    // 日本語: Legacy はワークスペース制御を担う。コマンド実行中にタイムアウトしたチャネルを置き換えた
    // Legacy チャネルは、現在の設定を自分で読み込んでいる。
    const targets = liveChannelInfos().filter(
      (ci) => ci.harness.executionEngine !== 'legacy',
    );
    if (targets.length === 0) {
      return {
        revision: workspaceChangeRevision,
        unacknowledged: [],
        skillsRefreshFailed: false,
      };
    }
    const revision = ++workspaceChangeRevision;
    const params = {
      v: 1,
      revision,
      kind: change.kind,
      tightening: change.tightening,
      cwd: boundWorkspace,
      ...change.payload,
    };
    const acknowledges = (response: unknown): boolean =>
      isRecord(response) &&
      response['v'] === 1 &&
      response['revision'] === revision &&
      response['acknowledged'] === true;
    const unacknowledged: string[] = [];
    let skillsRefreshFailed = false;
    await Promise.all(
      targets.map(async (ci) => {
        // Sent outside workspace control, like a Managed resource read: a slow
        // answer quarantines the channel rather than retiring it, so a late
        // acknowledgement can still end that quarantine.
        // 日本語: Managed のリソース読み取りと同様、ワークスペース制御の外で送る: 応答が遅いとチャネルを退役ではなく
        // 隔離するので、遅れて来た受領確認でもその隔離を終わらせられる。
        const request = ci.connection.extMethod(
          SERVE_CONTROL_EXT_METHODS.workspaceChange,
          params,
        );
        try {
          const pending = raceLongLived(request, getChannelClosedReject(ci));
          const response = await withTimeout(
            change.kind === 'settings'
              ? trackApprovalModeReload(ci, pending)
              : pending,
            timeoutMs,
            SERVE_CONTROL_EXT_METHODS.workspaceChange,
          );
          if (acknowledges(response)) {
            if (
              change.kind === 'skills' &&
              change.payload['includeUserSettings'] === true &&
              isRecord(response) &&
              (Number(response['sessionsFailed'] ?? 0) > 0 ||
                Number(response['configsFailed'] ?? 0) > 0)
            ) {
              skillsRefreshFailed = true;
            }
            return;
          }
        } catch (error) {
          // An exited channel's sessions are gone, and a fresh session starts
          // a new channel that reads current settings.
          // 日本語: 終了したチャネルのセッションは消えており、新しいセッションは現在の設定を読み込む新しいチャネルで始まる。
          if (error instanceof BridgeChannelClosedError) return;
          if (error instanceof BridgeTimeoutError) {
            void request.then(
              (response) => {
                if (acknowledges(response)) {
                  acknowledgeMissingWorkspaceChange(ci, revision);
                }
              },
              () => undefined,
            );
          }
        }
        unacknowledged.push(ci.id);
        refuseUnacknowledgedChannel(ci, revision, change.tightening);
      }),
    );
    return { revision, unacknowledged, skillsRefreshFailed };
  }

  /**
   * Quarantines the channel (#12737 Q2/Q3): it takes no fresh sessions, its
   * sessions take no new work, settled ones are closed, and it retires by the
   * drain deadline unless a late acknowledgement ends the quarantine first. A
   * change that tightens permissions also cancels running turns now, refuses
   * permission requests and background turns, and cancels Goal turns the child
   * reports later, including on sessions that register on the channel later.
   *
   * 日本語
   * チャネルを隔離する（#12737 Q2/Q3）: 新規セッションを受け付けず、そのセッションも新しい作業を受け付けず、決着済みの
   * ものはクローズされ、遅れて来た受領確認が先に隔離を終わらせない限り排出期限で退役する。権限を厳しくする変更の場合は
   * さらに、実行中のターンを即座にキャンセルし、権限要求とバックグラウンドターンを拒否し、子が後で報告する Goal ターンも
   * キャンセルする（後からこのチャネルに登録されたセッションも含む）。
   */
  function refuseUnacknowledgedChannel(
    ci: ChannelInfo,
    revision: number,
    tightening: boolean,
  ): void {
    (ci.workspaceChangesMissing ??= new Set()).add(revision);
    writeStderrLine(
      `qwen serve: ACP channel ${ci.id} did not acknowledge workspace change ${revision}` +
        (tightening ? '; cancelling its running turns' : ''),
    );
    if (tightening) {
      ci.workspaceChangeFence = revision;
      for (const sessionId of Array.from(ci.sessionIds)) {
        const entry = byId.get(sessionId);
        if (!entry || entry.channel !== ci.channel) continue;
        entry.workspaceChangeFence = revision;
        if (
          entry.promptActive ||
          entry.backgroundTurn ||
          entry.goalTurnActive
        ) {
          void bridgeApi
            .cancelSession(sessionId, {
              sessionId,
              _meta: { [PROMPT_CANCEL_REASON_META_KEY]: 'interrupted' },
            })
            .catch(() => undefined);
        }
      }
    }
    syncChannelQuarantine(ci);
  }

  /**
   * A late, exact acknowledgement of every change a channel missed lifts its
   * permission fence, because the engine now holds those changes, and ends its
   * quarantine before the drain deadline, as #12737 Q3 allows. It never ends
   * an episode that began for another cause or that another cause has joined,
   * nor one whose channel is already terminating (the deadline starts that);
   * the fence lifts even then. Sessions already closed stay closed.
   *
   * 日本語
   * チャネルが逃したすべての変更に対する、遅れて来た正確な受領確認は、その権限の保護（fence）を解除する（エンジンが
   * それらの変更を保持したため）。さらに #12737 Q3 が許すとおり、排出期限前に隔離を終わらせる。ただし別の原因で
   * 始まった、または別の原因が加わったエピソードや、チャネルがすでに終了中（期限がそれを開始する）のエピソードは
   * 終わらせない。その場合も保護は解除される。すでにクローズされたセッションは閉じたまま。
   */
  function acknowledgeMissingWorkspaceChange(
    ci: ChannelInfo,
    revision: number,
  ): void {
    const missing = ci.workspaceChangesMissing;
    if (!missing?.delete(revision) || missing.size > 0) return;
    ci.workspaceChangesMissing = undefined;
    const fenced = ci.workspaceChangeFence !== undefined;
    ci.workspaceChangeFence = undefined;
    for (const sessionId of ci.sessionIds) {
      const entry = byId.get(sessionId);
      if (entry?.channel === ci.channel) delete entry.workspaceChangeFence;
    }
    const episode = ci.quarantine;
    // With this cause gone, any other one, or the one the episode began with,
    // is what the channel reports now.
    // 日本語: この原因が消えたので、他の原因（あるいはエピソード開始時の原因）が、チャネルが今報告する理由になる。
    if (
      !episode ||
      ci.harness.isDying ||
      channelUnavailableReason(ci) !== 'workspace_change_unacknowledged'
    ) {
      if (episode && fenced) {
        writeStderrLine(
          `qwen serve: ACP channel ${ci.id} acknowledged the workspace changes it missed; ` +
            `its permission fence is lifted, and its quarantine continues`,
        );
      }
      return;
    }
    clearTimeout(episode.drainTimer);
    ci.quarantine = undefined;
    writeStderrLine(
      `qwen serve: ACP channel ${ci.id} acknowledged the workspace changes it missed; ` +
        `its quarantine ended after ${Date.now() - episode.startedAt}ms`,
    );
    telemetry.event(
      'channel.quarantine.cleared',
      quarantineTelemetry(ci, episode),
    );
  }

  // 【補足】セッション回収処理（reaper）: sessionReapIntervalMs ごとに setInterval で全セッションを走査し、
  // 購読者・ハートビートが TTL（sessionIdleTimeoutMs）を超えて途絶えたセッションを closeIfChildUnheld で閉じる。
  // クライアントが detach を送らずにクラッシュした場合の取りこぼしを拾う役割。
  function startSessionReaper(): void {
    if (sessionReapIntervalMs <= 0) return;
    writeStderrLine(
      `qwen serve: session reaper started ` +
        `(interval ${sessionReapIntervalMs}ms, ` +
        `idle threshold ${sessionIdleTimeoutMs}ms)`,
    );
    sessionReaper = setInterval(() => {
      if (shuttingDown || runtimeStop) return;
      const now = Date.now();
      for (const [id, entry] of byId) {
        if (sessionIdleTimeoutMs <= 0) break;
        // Shared guards first (`pendingPromptCount` rather than `promptActive`,
        // so queued prompts and the FIFO hand-off gap between two prompts also
        // block the reap), then the reaper's own TTL policy on top.
        // 日本語: まず共有ガード（`promptActive` ではなく `pendingPromptCount` を使うので、キュー待ちのプロンプトや
        // 2 つのプロンプト間の FIFO 受け渡しの隙間も回収を阻止する）、その上に回収処理自身の TTL ポリシー。
        if (
          !entryIsAutoCloseCandidate(entry, {
            allowChannelSubscribers: true,
          })
        ) {
          continue;
        }
        // Note: clientIds.size is NOT checked here. Close-on-last-detach
        // handles the normal path (client sends detach → immediate close).
        // The reaper covers the crash path where detach was never sent —
        // clientIds still > 0 but no SSE subscriber and no heartbeat for
        // the configured TTL.
        // 日本語: 注: ここでは clientIds.size を確認しない。通常の経路は「最後の detach でクローズ」が扱う
        // （クライアントが detach を送る → 即座にクローズ）。回収処理がカバーするのは detach が送られなかった
        // クラッシュ経路 — clientIds は 0 より大きいが、設定された TTL の間 SSE 購読者もハートビートも無い場合。
        const lastActive =
          entry.sessionLastSeenAt ?? Date.parse(entry.createdAt);
        const idle = now - lastActive;
        if (idle < sessionIdleTimeoutMs) continue;
        writeStderrLine(
          `qwen serve: reaping idle session ${JSON.stringify(id)} ` +
            `(idle for ${Math.round(idle / 1000)}s, ` +
            `threshold ${Math.round(sessionIdleTimeoutMs / 1000)}s)`,
        );
        // The TTL says the *client* stopped caring, which is not the same as
        // the child having nothing left to run. Ask before destroying, on the
        // same terms as every other automatic path: an idle-looking cache is
        // never enough on its own.
        // 日本語: TTL が示すのは「クライアントが関心を失った」ことで、「子に実行するものが何も残っていない」ことではない。
        // 他のすべての自動経路と同じ条件で、破棄する前に問い合わせる: アイドルに見えるキャッシュだけでは決して十分でない。
        void closeIfChildUnheld(entry, {
          trigger: 'idle_timeout',
          closeReason: 'idle_timeout',
          allowCondemnedOwnerClose: true,
        });
      }
    }, sessionReapIntervalMs);
    sessionReaper.unref();
  }

  function stopSessionReaper(): void {
    if (sessionReaper !== undefined) {
      clearInterval(sessionReaper);
      sessionReaper = undefined;
    }
  }

  const byId = new Map<string, SessionEntry>();
  const forwardRunningPromptCancel = async (
    entry: SessionEntry,
    pending: PendingPromptEntry,
    notification: CancelNotification,
  ): Promise<void> => {
    const reason =
      getPromptCancelAbortReason(notification._meta) ===
      USER_CANCEL_ABORT_REASON
        ? 'user'
        : 'interrupted';
    if (
      pending.cancelForwardInitial &&
      !(pending.cancelForwardReason === 'interrupted' && reason === 'user')
    ) {
      return pending.cancelForwardInitial;
    }
    const previousDrain = pending.cancelForwardDrain;
    const initial = (async () => {
      try {
        const extension = entry.connection
          .extMethod(PROMPT_CANCEL_METHOD, notification)
          .then((result) => ({ kind: 'result' as const, result }));
        const outcome = await raceLongLived(
          [
            extension,
            ...(pending.cancelForwardDeadline
              ? [
                  pending.cancelForwardDeadline.then(() => ({
                    kind: 'deadline' as const,
                  })),
                ]
              : []),
          ],
          getTransportClosedReject(entry),
        );
        if (outcome.kind === 'deadline') return;
        const { result } = outcome;
        if (typeof result['cancelled'] !== 'boolean') {
          throw new Error(
            `${PROMPT_CANCEL_METHOD} returned an invalid acknowledgement`,
          );
        }
      } catch (error) {
        if (
          (typeof error === 'object' &&
            error !== null &&
            'code' in error &&
            error.code === -32601) ||
          isNotCurrentlyGeneratingCancelError(error)
        ) {
          await raceLongLived(
            [
              entry.connection.cancel(notification),
              ...(pending.cancelForwardDeadline
                ? [pending.cancelForwardDeadline]
                : []),
            ],
            getTransportClosedReject(entry),
          );
          return;
        }
        throw error;
      }
    })().catch((error) => {
      if (pending.cancelForwardInitial === initial) {
        delete pending.cancelForwardInitial;
      }
      throw error;
    });
    pending.cancelForwardInitial = initial;
    pending.cancelForwardReason = reason;
    // The same-revision extension resolves only after cancellation is handled
    // (or the target prompt has already settled). ACP-compatible custom agents
    // that do not implement it receive one standard session/cancel notification.
    // The FIFO tail awaits this promise so no extension request remains in flight
    // when prompt ownership advances, except when the prompt deadline invokes the
    // documented DAEMON-003 overlap policy.
    // 日本語
    // 同一リビジョンの拡張は、キャンセルが処理された後（または対象プロンプトがすでに決着していれば）に解決する。
    // それを実装していない ACP 互換のカスタムエージェントは、標準の session/cancel 通知を 1 回受け取る。
    // FIFO の末尾はこの Promise を待つので、プロンプトの所有権が進むときに拡張リクエストが送信中のまま残ることは無い。
    // 例外は、プロンプト期限が文書化された DAEMON-003 の重なりポリシーを発動する場合。
    pending.cancelForwardDrain = previousDrain
      ? Promise.allSettled([previousDrain, initial]).then(() => {})
      : initial;
    void initial.catch(() => {});
    return initial;
  };
  const generationRequests = new Map<
    string,
    {
      sessionId: string;
      connection: ClientSideConnection;
      queue: GenerationStreamQueue<BridgeGenerationStreamEvent>;
      settled: boolean;
    }
  >();
  const workspaceGenerationRequests = new Map<
    string,
    {
      connection?: ClientSideConnection;
      queue: GenerationStreamQueue<BridgeWorkspaceGenerationStreamEvent>;
      settled: boolean;
    }
  >();
  const inFlightExtensionRefreshes = new Map<
    string,
    {
      connection: ClientSideConnection;
      promise: Promise<void>;
      wait: Promise<void>;
      rejectUnavailable: () => void;
      refreshBootstrap: boolean;
    }
  >();
  const clearInFlightExtensionRefreshes = (
    connection: ClientSideConnection,
  ) => {
    for (const [sessionId, refresh] of inFlightExtensionRefreshes) {
      if (refresh.connection === connection) {
        refresh.rejectUnavailable();
        inFlightExtensionRefreshes.delete(sessionId);
      }
    }
  };
  const toSessionSummary = (entry: SessionEntry): BridgeSessionSummary => {
    let isWaitingForPermission = false;
    let isWaitingForUserQuestion = false;
    for (const interaction of entry.pendingInteractions.values()) {
      if (interaction.kind === 'user_question') {
        isWaitingForUserQuestion = true;
      } else {
        isWaitingForPermission = true;
      }
    }
    // While a restore is in flight the store is repopulated across awaits,
    // so any count read here is partial (or zero). Treat it as unknown:
    // emit only the marker, never a partial count the list merge would
    // overlay onto the sidecar-enriched one.
    // 日本語: 復元中はストアが await をまたいで再投入されるので、ここで読む件数は部分的（または 0）。不明として扱う:
    // マーカーだけを出し、一覧のマージがサイドカーで補強された件数に上書きしてしまう部分的な件数は決して出さない。
    const artifactCountPending =
      channelInfoForEntry(entry)?.pendingRestoreIds.has(entry.sessionId) ===
      true;
    const artifactCount = artifactCountPending ? 0 : entry.artifacts.count();
    return {
      sessionId: entry.sessionId,
      workspaceCwd: entry.workspaceCwd,
      createdAt: entry.createdAt,
      ...(entry.lastTurnEndedAtMs !== undefined
        ? { updatedAt: new Date(entry.lastTurnEndedAtMs).toISOString() }
        : {}),
      displayName: entry.displayName,
      ...(entry.parentSessionId
        ? { parentSessionId: entry.parentSessionId }
        : {}),
      ...(entry.sourceType ? { sourceType: entry.sourceType } : {}),
      ...(entry.sourceId !== undefined ? { sourceId: entry.sourceId } : {}),
      clientCount: entry.clientIds.size,
      hasActivePrompt: hasInFlightPromptActivity(entry),
      pendingPromptCount: entry.pendingPromptCount,
      activeWorkState: entryActiveWorkState(entry),
      hasRunningBackgroundTasks: entry.hasRunningBackgroundTasks,
      ...(entry.backgroundTurn ? { backgroundTurn: entry.backgroundTurn } : {}),
      isWaitingForPermission,
      isWaitingForUserQuestion,
      pendingInteractionCount: entry.pendingInteractions.size,
      hasTurnError: entry.turnError !== undefined,
      ...(entry.turnError !== undefined ? { turnError: entry.turnError } : {}),
      pendingInteractions: [...entry.pendingInteractions.values()],
      ...(entry.worktree ? { worktree: entry.worktree } : {}),
      ...(entry.branch ? { branch: entry.branch } : {}),
      ...(entry.baseCommit ? { baseCommit: entry.baseCommit } : {}),
      ...(entry.prs && entry.prs.length > 0 ? { prs: entry.prs } : {}),
      // session/load registers the entry before it awaits
      // artifacts.restore(), and rewind restores into a live entry; both
      // windows mark the session pending. Carry the ambiguity explicitly
      // so the list merge keeps the sidecar-enriched count instead of
      // reading the omission as zero — while live-state, occupancy and
      // live-only consumers still see the session (the accessor's
      // contract is "all live sessions", not "all settled sessions").
      // 日本語
      // session/load は artifacts.restore() を await する前にエントリを登録し、rewind はライブエントリへ復元する。
      // どちらの期間もセッションを保留としてマークする。曖昧さを明示的に伝えることで、一覧のマージが省略を 0 と読まず
      // サイドカー補強済みの件数を保つ — 一方でライブ状態・占有・ライブ専用の利用者には引き続きセッションが見える
      // （アクセサーの契約は「すべての決着済みセッション」ではなく「すべてのライブセッション」）。
      ...(artifactCountPending
        ? { artifactCountPending: true }
        : artifactCount > 0
          ? { artifactCount }
          : {}),
    };
  };
  // Pending + resolved permission state lives in
  // `MultiClientPermissionMediator` (constructed below). The bridge
  // keeps `entry.pendingPermissionIds: Set<string>` on each
  // SessionEntry as a fast cap-check index; the mediator is the
  // single source of truth for the actual pending registry and the
  // duplicate-vote LRU.
  // 日本語
  // 保留中および解決済みの権限状態は `MultiClientPermissionMediator`（下で構築）に置かれる。ブリッジは各 SessionEntry に
  // 上限チェック用の高速インデックスとして `entry.pendingPermissionIds: Set<string>` を持つが、実際の保留レジストリと
  // 重複投票の LRU については mediator が唯一の正である。

  // Validate the optional consensus quorum override defensively at
  // construction. The settings layer is the primary enforcement
  // point, but the bridge also rejects malformed values here so a
  // buggy host wiring path can't NaN-poison the mediator.
  // 日本語: 任意の合意定足数（consensus quorum）の上書きを、構築時に防御的に検証する。主な検査箇所は設定層だが、
  // ホストの配線経路にバグがあっても mediator が NaN で汚染されないよう、ブリッジでも不正値を拒否する。
  const permissionConsensusQuorum = opts.permissionConsensusQuorum;
  if (
    permissionConsensusQuorum !== undefined &&
    (!Number.isInteger(permissionConsensusQuorum) ||
      permissionConsensusQuorum < 1)
  ) {
    throw new Error(
      `BridgeOptions.permissionConsensusQuorum must be a positive integer; ` +
        `got ${String(permissionConsensusQuorum)}`,
    );
  }

  // Build the mediator before the BridgeClient so the agent's
  // `requestPermission` callback can hand the record straight in.
  // Audit publisher fallback: when the host doesn't supply one
  // (cli/serve/run-qwen-serve.ts wraps a real `PermissionAuditRing`
  // backed publisher in production), we use the canonical no-op
  // fallback so the mediator can still run for embedded callers /
  // tests without an audit consumer.
  // 日本語
  // エージェントの `requestPermission` コールバックが記録を直接渡せるよう、BridgeClient より前に mediator を作る。
  // 監査（audit）の発行先のフォールバック: ホストが提供しない場合（本番では cli/serve/run-qwen-serve.ts が実際の
  // `PermissionAuditRing` に支えられた発行先を包む）は、正規の no-op フォールバックを使い、監査の利用者がいない
  // 組み込み呼び出し元やテストでも mediator が動くようにする。
  const permissionAudit: PermissionAuditPublisher =
    opts.permissionAudit ?? createNoOpPermissionAuditPublisher();
  const permissionMediator = new MultiClientPermissionMediator(
    opts.permissionPolicy ?? 'first-responder',
    {
      emit: (sessionId, event) => {
        const sessionEntry = byId.get(sessionId);
        sessionEntry?.events.publish(event);
      },
      audit: permissionAudit,
      ...(permissionConsensusQuorum !== undefined
        ? { consensusQuorum: permissionConsensusQuorum }
        : {}),
      now: () => Date.now(),
      votersForSession: (sessionId) => {
        const sessionEntry = byId.get(sessionId);
        if (!sessionEntry) return new Set<string>();
        return new Set(sessionEntry.clientIds.keys());
      },
    },
  );
  // Set by `shutdown()` so any in-flight `spawnOrAttach` that was
  // dispatched on an existing connection AFTER the shutdown snapshot
  // taken in `shutdown()` fails fast instead of creating a child the
  // shutdown path has no more visibility into. Without this, the
  // server.listen → bridge.shutdown ordering in `runQwenServe` leaves
  // a window between (a) shutdown snapshotting `byId` for kills and
  // (b) `server.close` rejecting new connections, during which a
  // late-arriving `POST /session` slips a fresh child past cleanup.
  // 日本語
  // `shutdown()` が立てる。`shutdown()` のスナップショット取得「後」に既存の接続上で送出された進行中の `spawnOrAttach` が、
  // シャットダウン経路から見えない子を作るのではなく即座に失敗するようにする。これが無いと、`runQwenServe` の
  // server.listen → bridge.shutdown の順序により、(a) シャットダウンが kill 用に `byId` をスナップショットする時点と
  // (b) `server.close` が新規接続を拒否する時点の間に隙間ができ、遅れて届いた `POST /session` が新しい子を
  // 後始末の網をすり抜けて作ってしまう。
  let shuttingDown = false;
  let runtimeStopToken = randomUUID();
  let lastRuntimeStop: BridgeRuntimeStopResult | undefined;
  let runtimeStop:
    | {
        channels: readonly ChannelInfo[];
        promise: Promise<BridgeRuntimeStopResult>;
        completion: Promise<BridgeRuntimeStopResult>;
      }
    | undefined;

  function assertRuntimeNotStopping(): void {
    if (runtimeStop) throw new WorkspaceDrainingError(boundWorkspace ?? '');
  }

  let shutdownPromise: Promise<void> | undefined;

  // Tee writeServeDebugLine through the optional onDiagnosticLine callback.
  // The module-level writeServeDebugLine is left intact for other entry points;
  // inside createHttpAcpBridge we use this wrapper exclusively.
  // 日本語: writeServeDebugLine を、任意の onDiagnosticLine コールバックにも分岐（tee）させる。
  // モジュールレベルの writeServeDebugLine は他の入口のためにそのまま残し、createHttpAcpBridge の内部ではこのラッパーだけを使う。
  const teeServeDebugLine = (message: string): void => {
    writeServeDebugLine(message);
    if (opts.onDiagnosticLine && isServeDebugLoggingEnabled()) {
      opts.onDiagnosticLine(`qwen serve debug: ${message}`, 'info');
    }
  };

  // Coalesces concurrent `spawnOrAttach` calls under single-scope and
  // tracks in-progress thread-scope spawns for shutdown to await.
  // Single-scope uses the workspaceKey as the dedup key (at most one
  // entry; concurrent callers pass the `defaultEntry` check together
  // and coalesce here). Thread-scope uses `workspaceKey#uuid` so
  // simultaneous calls don't collide while still being awaitable from
  // `shutdown()`.
  // 日本語
  // single スコープでの並行 `spawnOrAttach` 呼び出しを合流（coalesce）させ、shutdown が待つために進行中の thread スコープの
  // 起動を追跡する。single スコープは workspaceKey を重複排除キーにする（エントリは最大 1 つ。並行する呼び出し元は
  // そろって `defaultEntry` チェックを通り、ここで合流する）。thread スコープは `workspaceKey#uuid` を使い、
  // 同時呼び出しが衝突しないようにしつつ `shutdown()` から待機可能にする。
  const inFlightSpawns = new Map<string, Promise<BridgeSession>>();
  let unboundSessionSpawns = 0;
  const abandonedNewSessionSettlements = new Set<Promise<void>>();
  // Reserves ids before caller-supplied spawns and exact-id late cleanup
  // reach their first await. Restore admission checks the same map, closing
  // the opposite race from `inFlightRestores`: whichever operation reserves
  // the id first owns its registration window.
  // 日本語: 呼び出し元指定 ID の起動と、正確な ID での遅延クリーンアップが最初の await に達する前に ID を予約する。
  // 復元の受付も同じ Map を確認し、`inFlightRestores` とは逆方向の競合を閉じる: 先に ID を予約した操作がその登録期間を所有する。
  const inFlightSessionIdReservations = new Map<
    string,
    { token: symbol; settlementPromise: Promise<void> }
  >();
  const abandonedSessionIdReservations = new Set<symbol>();

  interface InFlightRestore {
    action: 'load' | 'resume';
    historyReplay: 'stream' | 'response';
    historyPageSize?: number;
    liveReplayMode: 'full' | 'summary';
    hideInheritedHistory: boolean;
    publicPromise: Promise<BridgeRestoredSession>;
    settlementPromise: Promise<void>;
    lifecycle: { phase: 'active' | 'abandoned'; channel?: ChannelInfo };
    /**
     * Synchronous reservation slot for callers that coalesce onto this
     * restore. Coalescers do `count++` BEFORE awaiting `promise` so the
     * spawn-owner's disconnect-reaper (`killSession({ requireZeroAttaches:
     * true })`) sees a non-zero `attachCount` on the freshly registered
     * entry and skips the kill. The IIFE folds this counter into
     * `entry.attachCount` when it calls `createSessionEntry`. BQ9tV
     * race-guard equivalent for coalesced restore waiters.
     *
     * 日本語
     * この復元に合流する呼び出し元のための同期的な予約枠。合流者は `promise` を await する「前に」`count++` するので、
     * 起動元の切断回収処理（`killSession({ requireZeroAttaches: true })`）は新しく登録されたエントリの `attachCount` が
     * 0 でないことを見て kill をスキップする。IIFE（即時実行関数）は `createSessionEntry` を呼ぶときにこのカウンターを
     * `entry.attachCount` に畳み込む。合流した復元待機者向けの、BQ9tV 競合ガードに相当するもの。
     */
    coalesceState: { count: number };
  }

  // Coalesces concurrent explicit restore calls for the same session id.
  // `session/load` replays history through SSE and `session/resume` restores
  // context; running either twice for the same id at the same time can
  // duplicate history frames or race two entries into `byId`.
  // 日本語: 同じセッション ID への並行した明示的復元呼び出しを合流させる。`session/load` は SSE で履歴を再生し、
  // `session/resume` は文脈を復元する。同じ ID でどちらかを同時に 2 回実行すると、履歴フレームが重複したり、
  // 2 つのエントリが `byId` へ競合して入ったりしうる。
  const inFlightRestores = new Map<string, InFlightRestore>();

  // Sessions whose worktree ownership is being transferred to a replacement
  // session (worktree reset). While an id is present, every writer that could
  // reach the superseded session's checkout or cwd refuses admission
  // synchronously. Keyed by id (not the SessionEntry) so the barrier survives
  // entry replacement and dies only with the process. The reset route clears
  // it on every outcome up to the marker flip; past the flip the release
  // belongs to a completed severance, so a post-commit failure leaves the
  // entry fenced for the retry that finishes the transfer.
  // 日本語
  // worktree の所有権を置き換え先セッションへ移譲中（worktree リセット）のセッション。ID が含まれている間、置き換えられる
  // セッションのチェックアウトや cwd に到達しうる書き込み処理はすべて同期的に受付を拒否する。SessionEntry ではなく ID を
  // キーにするのは、エントリが置き換わってもこの障壁が残り、プロセスと共にしか消えないようにするため。リセットルートは
  // マーカー反転までのすべての結果でこれをクリアする。反転以降の解放は完了した切り離しに属するので、コミット後の失敗では
  // 移譲を完了させるリトライのためにエントリは保護されたまま残る。
  const resetPendingSessions = new Set<string>();

  /**
   * Barrier check for the writers other than `sendPrompt`: a rewind restores
   * files under the session cwd, a fork agent runs tools there, a shell
   * command executes in `effectiveCwd`, a branch or message deletion mutates
   * persisted history, a cwd change moves the session inside the checkout, a
   * workflow action runs through the session's tool registry in that cwd, and
   * a goal control starts a turn that never passes `sendPrompt`. Each is
   * admitted precisely in the idle state the transfer requires, so each fails
   * closed on the same id-keyed barrier.
   *
   * 日本語
   * `sendPrompt` 以外の書き込み処理のための障壁チェック: rewind はセッションの cwd 配下のファイルを復元し、フォーク
   * エージェントはそこでツールを実行し、シェルコマンドは `effectiveCwd` で実行され、ブランチ/メッセージ削除は永続化済み
   * 履歴を変更し、cwd 変更はチェックアウト内でセッションを移動し、ワークフロー操作はその cwd でセッションのツール
   * レジストリを通じて実行され、Goal 制御は `sendPrompt` を通らないターンを開始する。いずれも移譲が必要とする
   * アイドル状態でのみ受け付けられるので、どれも同じ ID キーの障壁で fail-closed になる。
   */
  function assertSessionResetNotPending(sessionId: string): void {
    assertRuntimeNotStopping();
    if (resetPendingSessions.has(sessionId)) {
      throw new SessionResetPendingError(sessionId);
    }
  }

  // `session/load` emits history replay as session_update notifications before
  // the ACP request returns. Keep a temporary bus so those replay frames land in
  // the ring, then promote the same bus into the registered SessionEntry.
  // 日本語: `session/load` は ACP リクエストが返る前に、履歴の再生を session_update 通知として発行する。
  // 一時的なバスを用意してその再生フレームをリングに入れ、その同じバスを登録される SessionEntry に昇格させる。
  const pendingRestoreEvents = new Map<string, EventBus>();

  // Current journal byte caps of this bridge's live sessions, including
  // in-flight restores whose buses are not registered in byId yet, each
  // with this bridge's baseline cap. Shared with sibling bridges through
  // the daemon-wide aggregator so ONE pool covers every workspace;
  // without it the advisor accounts this bridge's sessions only.
  // 日本語
  // このブリッジのライブセッションの現在のジャーナルのバイト上限。まだ byId に登録されていない進行中の復元のバスも
  // 含み、それぞれこのブリッジの基準上限を持つ。デーモン全体の集計器を通じて兄弟ブリッジと共有し、1 つのプールで
  // すべてのワークスペースをカバーする。これが無いと、アドバイザーはこのブリッジのセッションしか計上しない。
  const journalSessionLimits = (): JournalGrowthSessionLimit[] => {
    const limits = [...byId.values()].map((entry) => ({
      limitBytes: entry.events.journalLimitBytes() ?? maxJournalBytes,
      baselineBytes: maxJournalBytes,
    }));
    for (const [restoreId, bus] of pendingRestoreEvents) {
      if (!byId.has(restoreId)) {
        limits.push({
          limitBytes: bus.journalLimitBytes() ?? maxJournalBytes,
          baselineBytes: maxJournalBytes,
        });
      }
    }
    return limits;
  };
  const unregisterJournalGrowthSessionLimits =
    journalGrowthPolicy !== undefined &&
    opts.registerJournalGrowthSessionLimits !== undefined
      ? opts.registerJournalGrowthSessionLimits(journalSessionLimits)
      : undefined;

  const createClientId = (): string => `client_${randomUUID()}`;

  const registerClient = (
    entry: SessionEntry,
    requestedClientId?: string,
  ): string => {
    if (requestedClientId && entry.clientIds.has(requestedClientId)) {
      entry.clientIds.set(
        requestedClientId,
        (entry.clientIds.get(requestedClientId) ?? 0) + 1,
      );
      return requestedClientId;
    }
    const clientId = createClientId();
    entry.clientIds.set(clientId, 1);
    return clientId;
  };

  const cancelUnavailableWorkflowApprovals = (
    entry: SessionEntry,
    clientId: string,
  ): void => {
    if (!hasAvailableWorkflowApprovalClient(entry, clientId)) {
      permissionMediator.cancelDesignatedWorkflowApprovalsForClient(
        entry.sessionId,
        clientId,
      );
    }
  };

  const unregisterClient = (entry: SessionEntry, clientId?: string): void => {
    if (clientId === undefined) return;
    const count = entry.clientIds.get(clientId);
    if (count === undefined) return;
    if (count <= 1) {
      entry.clientIds.delete(clientId);
      entry.suspendedWorkflowApprovalRefs?.delete(clientId);
      cancelUnavailableWorkflowApprovals(entry, clientId);
      entry.attachments.cancelClientUploads(clientId);
      for (const call of entry.mcpAppCalls?.values() ?? []) {
        if (call.clientId === clientId) call.cancel();
      }
      // Drop the last-seen entry alongside the registration ref.
      // Otherwise a long-lived daemon servicing a churn of disconnect/
      // reconnect clients (each picking a fresh `clientId`) would
      // accumulate stale heartbeat timestamps for clients that no
      // longer exist — the very leak revocation policy is meant to
      // plug.
      // 日本語: 登録参照と一緒に最終確認時刻のエントリも捨てる。さもないと、切断/再接続を繰り返すクライアント
      // （それぞれ新しい `clientId` を選ぶ）を扱う長寿命のデーモンに、もう存在しないクライアントの古いハートビート時刻が
      // 溜まっていく — まさに失効ポリシーが塞ごうとしているリーク。
      entry.clientLastSeenAt.delete(clientId);
    } else {
      entry.clientIds.set(clientId, count - 1);
      cancelUnavailableWorkflowApprovals(entry, clientId);
    }
  };

  // Record one attach-ref for `clientId` in the entry's ledger. Call
  // only at sites where the registered clientId corresponds to an
  // `attachCount` contribution (a direct `++` or a pre-folded coalesce
  // reservation) — never for owner-style registrations.
  // 日本語: エントリの台帳に `clientId` のアタッチ参照を 1 つ記録する。登録する clientId が `attachCount` への寄与
  // （直接の `++` か、事前に畳み込んだ合流予約）に対応する箇所でのみ呼ぶこと — 所有者型の登録では決して呼ばない。
  const recordAttachRef = (entry: SessionEntry, clientId: string): void => {
    entry.attachRefs.set(clientId, (entry.attachRefs.get(clientId) ?? 0) + 1);
  };

  // Release one attach-ref for `clientId`. Returns true only when a
  // ledger ref was actually released; callers must gate every
  // `attachCount` decrement on that result so duplicate, unknown or
  // owner-clientId detaches cannot steal another attacher's count.
  // 日本語: `clientId` のアタッチ参照を 1 つ解放する。台帳の参照が実際に解放されたときだけ true を返す。呼び出し元は
  // `attachCount` の減算をすべてこの結果で判定すること。重複・不明・所有者 clientId の切り離しが他のアタッチ者のカウントを奪えないようにするため。
  const releaseAttachRef = (entry: SessionEntry, clientId: string): boolean => {
    const refs = entry.attachRefs.get(clientId);
    if (refs === undefined || refs <= 0) return false;
    if (refs === 1) {
      entry.attachRefs.delete(clientId);
    } else {
      entry.attachRefs.set(clientId, refs - 1);
    }
    return true;
  };

  const rollbackAttachRegistration = async (
    entry: SessionEntry,
    clientId: string,
    attachCountDelta = 1,
  ): Promise<void> => {
    // The initiator's own contribution is only rolled back if it was
    // actually recorded in the attach ledger; the remaining
    // `attachCountDelta - 1` covers coalesce reservations that never
    // registered a clientId (their promise rejects), so they carry no
    // ledger entry to release.
    // 日本語: 開始者自身の寄与は、実際にアタッチ台帳に記録されていた場合だけ巻き戻す。残りの `attachCountDelta - 1` は
    // clientId を登録しなかった合流予約（その Promise は reject される）の分で、解放すべき台帳エントリを持たない。
    const released = releaseAttachRef(entry, clientId) ? 1 : 0;
    entry.attachCount = Math.max(
      0,
      entry.attachCount - (released + (attachCountDelta - 1)),
    );
    unregisterClient(entry, clientId);
    await maybeCloseIdleSession(entry, 'attach_rollback');
  };

  const resolveTrustedClientId = (
    entry: SessionEntry,
    clientId?: string,
  ): string | undefined => {
    if (clientId === undefined) return undefined;
    if (!entry.clientIds.has(clientId)) {
      throw new InvalidClientIdError(entry.sessionId, clientId);
    }
    return clientId;
  };

  // 【補足】constructChannelInfo: 新しく起動した ACP チャネル（子プロセス接続）に対して BridgeClient を作り、
  // ChannelInfo とハーネス（HarnessChannel）を組み立てる。BridgeClient のコンストラクタには、子からの通知や
  // 要求（権限要求、モデル切替通知、トークン使用量、サブセッション作成など）をブリッジ側の状態へ届ける
  // コールバックが多数渡される（以下の各引数のコメント参照）。
  function constructChannelInfo(
    channel: AcpChannel,
    acpChannelId: string,
    engine?: BridgeExecutionEngine,
  ): HarnessChannel {
    const sessionIds = new Set<string>();
    const infoRef: { current?: ChannelInfo } = {};
    const client = new BridgeClient(
      // BfFut: ACP today carries a sessionId on every per-session
      // notification / request, so the no-sessionId branch is
      // technically unreachable. But the channel is multi-session
      // (Stage 1.5 multiplex), so if ACP ever grows a no-sessionId
      // call we'd silently drop it on a multi-session channel
      // instead of throwing. Surface that ambiguity loudly.
      // 日本語
      // BfFut: 現在の ACP ではセッションごとの通知/リクエストすべてに sessionId が付くので、sessionId 無しの分岐は
      // 理論上到達不能。しかしチャネルはマルチセッション（Stage 1.5 の多重化）なので、もし ACP に sessionId 無しの
      // 呼び出しが増えたら、マルチセッションのチャネルでは例外にならず黙って捨ててしまう。その曖昧さを大きく表面化させる。
      (sessionId) => {
        if (sessionId) {
          const entry = byId.get(sessionId);
          return entry?.channel === channel ? entry : undefined;
        }
        if (sessionIds.size > 1) {
          throw new Error(
            'BridgeClient: ACP call without sessionId on a ' +
              'multi-session channel cannot be routed — workspace=' +
              boundWorkspace,
          );
        }
        return undefined;
      },
      (sessionId) =>
        sessionId && infoRef.current?.pendingRestoreIds.has(sessionId)
          ? pendingRestoreEvents.get(sessionId)
          : undefined,
      permissionMediator,
      permissionTimeoutMs,
      maxPendingPerSession,
      // Forward the optional `BridgeFileSystem` injection so
      // production `qwen serve` can wire the `WorkspaceFileSystem`
      // adapter into BridgeClient's fs proxy methods. Tests + Mode A
      // consumers + channels / IDE companion omit it; BridgeClient
      // falls back to its inline fs proxy.
      // 日本語: 任意の `BridgeFileSystem` の注入を転送し、本番の `qwen serve` が `WorkspaceFileSystem` アダプターを
      // BridgeClient の fs プロキシメソッドに配線できるようにする。テスト・Mode A の利用者・チャネル/IDE コンパニオンは
      // 省略し、BridgeClient はインラインの fs プロキシにフォールバックする。
      opts.fileSystem,
      // §2.3: centralised model_switched publish — keeps cache + generation
      // update atomic. BridgeClient calls this instead of inlining publish.
      // 日本語: §2.3: model_switched の発行を一元化 — キャッシュと generation の更新を原子的に保つ。
      // BridgeClient は発行処理をインライン化せず、これを呼ぶ。
      (entry, modelId, originator, subscriptionSignedOut) =>
        publishModelSwitched(
          entry as SessionEntry,
          modelId,
          originator,
          subscriptionSignedOut,
        ),
      // A2: centralised approval_mode_changed publish on in-session mode
      // promotion. `previous` is read from the bridge state cache.
      // 日本語: A2: セッション内のモード昇格時の approval_mode_changed 発行を一元化。`previous` はブリッジの状態キャッシュから読む。
      (entry, modeId, originator, planExecutionMode) => {
        const se = entry as SessionEntry;
        publishApprovalModeChanged(
          se,
          {
            previous: se.currentApprovalMode ?? 'default',
            next: modeId,
            persisted: false,
            planExecutionMode,
          },
          originator,
        );
      },
      // Reverse tool channel (issue #5626, Phase 2): forward the optional
      // client-hosted-MCP sender lookup so `BridgeClient.extMethod` can
      // answer `qwen/control/client_mcp/message` from the child by reaching
      // the per-WS-connection `ClientMcpRegistrar`. Omitted callers (tests,
      // Mode A) never host a client MCP server, so the method stays
      // unreachable.
      // 日本語
      // 逆方向ツールチャネル（issue #5626、Phase 2）: 任意のクライアントホスト MCP 送信先の検索を転送し、
      // `BridgeClient.extMethod` が子からの `qwen/control/client_mcp/message` に、WS 接続ごとの `ClientMcpRegistrar` へ
      // 到達して答えられるようにする。省略する呼び出し元（テスト、Mode A）はクライアント MCP サーバーをホストしないので、
      // このメソッドは到達不能のまま。
      opts.clientMcpSender,
      (sessionId) => sessionIds.has(sessionId),
      // Daemon token-burn accounting: forward per-round token usage observed
      // at the session/update fan-in to the daemon host's metrics ring via
      // the telemetry seam. Optional-chained so non-daemon callers (tests,
      // Mode A) that wire no `tokenUsage` metric are a silent no-op.
      // 日本語: デーモンのトークン消費の計上: session/update の集約点で観測したラウンドごとのトークン使用量を、テレメトリの
      // 接続点を通じてデーモンホストのメトリクスリングへ転送する。オプショナルチェーン（`?.`）なので、`tokenUsage` メトリクスを
      // 配線しない非デーモンの呼び出し元（テスト、Mode A）では黙って何もしない。
      (inputTokens, outputTokens, durationMs, apiErrors, apiRetries) =>
        telemetry.metrics?.tokenUsage?.(
          inputTokens,
          outputTokens,
          durationMs,
          apiErrors,
          apiRetries,
        ),
      // `create_sub_session` tool: forward the request/response hook so a child
      // tool can ask the daemon to spawn a sub-session and (for 'first-turn')
      // return its result. Omitted → the method reports daemon-only.
      // 日本語: `create_sub_session` ツール: リクエスト/レスポンスのフックを転送し、子のツールがデーモンにサブセッションの
      // 起動を依頼し、（'first-turn' の場合は）その結果を返せるようにする。省略時はメソッドが「デーモン専用」と報告する。
      opts.onCreateSubSession,
      (sessionId, event) => {
        const request = generationRequests.get(event.requestId);
        if (
          !request ||
          request.sessionId !== sessionId ||
          request.connection !== infoRef.current?.connection
        )
          return;
        if (request.queue.push(event)) return;
        request.settled = true;
        generationRequests.delete(event.requestId);
        request.queue.fail(new Error('Generation stream consumer too slow'));
        void request.connection
          .extMethod(SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel, {
            sessionId,
            requestId: event.requestId,
          })
          .catch(() => undefined);
      },
      (event) => {
        const request = workspaceGenerationRequests.get(event.requestId);
        if (!request || request.connection !== infoRef.current?.connection)
          return;
        if (request.queue.push(event)) return;
        request.settled = true;
        workspaceGenerationRequests.delete(event.requestId);
        request.queue.fail(new Error('Generation stream consumer too slow'));
        void request.connection
          ?.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceGenerationCancel, {
            requestId: event.requestId,
          })
          .catch(() => undefined);
      },
      opts.onChannelDelivery,
      () => (infoRef.current?.sessionSpawnsInFlight ?? 0) > 0,
      () => liveScreenContextCaptureHandler,
      () => liveTaskToolRequestHandler,
      () => liveSpeakToUserHandler,
      opts.externalToolGuard,
      (snapshot) => {
        const currentInfo = infoRef.current;
        if (!currentInfo) return;
        applyActiveWorkSnapshot(currentInfo, snapshot);
      },
      // Child-side automatic title updates change persisted catalog
      // metadata the bridge never sees; forward the catalog-clock mark.
      // 日本語: 子側での自動タイトル更新は、ブリッジが見ない永続化カタログのメタデータを変えるので、カタログ時計の記録を転送する。
      markSessionCatalogChanged,
      // A Goal turn drains the mid-turn queue but owns no prompt slot, so
      // nothing else would settle what its last drain missed.
      // 日本語: Goal ターンはターン途中キューを取り出すがプロンプト枠を持たないので、最後の取り出しで漏れたものを
      // 決着させるものが他に無い。
      (sessionId) => {
        const entry = byId.get(sessionId);
        if (entry?.channel !== channel) return;
        settleMidTurnQueueAfterAutomaticTurn(sessionId);
        drainQuarantinedChannelFor(entry);
      },
      opts.onCreateCurrentSessionScheduledTask,
      async (sessionId, turn, afterPromptId) => {
        const entry = byId.get(sessionId);
        if (
          !entry ||
          entry.channel !== channel ||
          entry.closing ||
          resetPendingSessions.has(sessionId) ||
          entry.backgroundStartsSuspended ||
          entry.goalTurnActive
        )
          return false;
        if (entry.backgroundTurn)
          return entry.backgroundTurn.turnId === turn.turnId;
        const epoch = entry.backgroundAdmissionEpoch;
        const preceding = entry.activePromptTerminal;
        if (entry.promptActive && preceding?.promptId !== afterPromptId)
          return false;
        if (preceding && preceding.promptId === afterPromptId)
          await preceding.promise;
        if (
          byId.get(sessionId) !== entry ||
          entry.closing ||
          resetPendingSessions.has(sessionId) ||
          entry.backgroundAdmissionEpoch !== epoch ||
          entry.backgroundTurn ||
          entry.goalTurnActive ||
          entry.pendingPromptList.some((p) => !p.terminalPublished) ||
          // An unacknowledged change that tightened permissions admits no
          // model turn at all until it is acknowledged (#12737 Q2).
          // 日本語: 権限を厳しくする変更が受領確認されていない間は、確認されるまでモデルのターンを一切受け付けない（#12737 Q2）。
          entry.workspaceChangeFence !== undefined ||
          (infoRef.current?.quarantine !== undefined &&
            !quarantineAdmitsBackgroundTurn(infoRef.current, turn))
        )
          return false;
        entry.backgroundTurn = turn;
        delete entry.cancelBroadcastWithoutPrompt;
        // turnError/turnErrorEvent stay: only a new user prompt
        // supersedes the previous turn's failure — an admitted
        // background turn must not erase it from getSessionSummary().
        // 日本語: turnError/turnErrorEvent は残す: 前のターンの失敗を上書きするのは新しいユーザープロンプトだけ —
        // 受理されたバックグラウンドターンがそれを getSessionSummary() から消してはならない。
        clearPromptSettledClose(entry);
        entry.sessionLastSeenAt = Date.now();
        touchActivity(entry);
        return true;
      },
      // The child starts Goal turns without asking; a fenced Session's are
      // cancelled as soon as they are reported.
      // 日本語: 子は問い合わせずに Goal ターンを開始する。保護されたセッションの Goal ターンは報告され次第キャンセルする。
      (sessionId) => {
        const entry = byId.get(sessionId);
        if (
          entry?.channel !== channel ||
          entry.workspaceChangeFence === undefined
        )
          return;
        void bridgeApi
          .cancelSession(sessionId, {
            sessionId,
            _meta: { [PROMPT_CANCEL_REASON_META_KEY]: 'interrupted' },
          })
          .catch(() => undefined);
      },
      opts.onWorkflowAncestorTrust,
      async (entry, timestamp) => {
        await new SessionService(entry.workspaceCwd, {
          runtimeBaseDir: opts.artifactSnapshotRuntimeBaseDir,
        }).setLastUserPromptAt(entry.sessionId, timestamp);
      },
      opts.onResolveSubSessionWorkspace,
    );
    const connection = harness.createConnection(client, channel);
    // Add to `aliveChannels` + register the `channel.exited` handler
    // BEFORE the `initialize` handshake: the agent child exists from
    // the moment `channelFactory(boundWorkspace)` returns, so a
    // `killAllSync()` during the handshake window (up to
    // `initTimeoutMs`, default 10s) must find it to avoid orphaning
    // on `process.exit(1)`. Init-failure / child-crash / late-shutdown
    // all converge on the same cleanup path via the handler below.
    // `channelInfo` (the attach target) is assigned only AFTER
    // initialize succeeds so callers don't attach to a still-
    // handshaking channel.
    // 日本語
    // `initialize` ハンドシェイクの「前に」`aliveChannels` へ追加し `channel.exited` ハンドラーを登録する:
    // エージェントの子は `channelFactory(boundWorkspace)` が返った瞬間から存在するので、ハンドシェイク期間
    // （最大 `initTimeoutMs`、既定 10 秒）中の `killAllSync()` でも見つけられないと、`process.exit(1)` 時に孤児プロセスになる。
    // 初期化失敗・子のクラッシュ・遅いシャットダウンは、いずれも下のハンドラー経由で同じクリーンアップ経路に収束する。
    // `channelInfo`（アタッチ先）は initialize 成功「後」にのみ代入し、呼び出し元がまだハンドシェイク中のチャネルにアタッチしないようにする。
    const physical: HarnessChannel = {
      id: acpChannelId,
      executionEngine: engine,
      runtimeEpoch: 0,
      lastUsedAt: Date.now(),
      channel,
      connection,
      workspaceControlInFlight: 0,
      retireWhenSessionsDrain: false,
      emptyReapPending: false,
      transportFailed: false,
      transportFailureInitiatedTeardown: false,
      isDying: false,
      handshakeComplete: false,
    };
    const info: ChannelInfo = {
      harness: physical,
      id: acpChannelId,
      channel,
      connection,
      client,
      sessionIds,
      pendingRestoreIds: new Set(),
      sessionSpawnsInFlight: 0,
      workspaceMcpDiscoveryInFlight: false,
      workspaceMcpDiscoveryRequested: false,
      workspaceMcpAuthenticationServerNames: new Set(),
      workspaceMcpAuthenticationTimers: new Map(),
      workspaceMcpAuthenticationReleases: new Map(),
      unsettledAbandonedRestores: new Set(),
      overdueAbandonedRestores: new Set(),
      restoreSettlementTimers: new Map(),
      unsettledAbandonedNewSessions: new Set(),
      overdueAbandonedNewSessions: new Set(),
      newSessionSettlementTimers: new Map(),
      newSessionCleanupFailed: false,
      approvalModeReload: { generation: 0, inFlight: 0 },
      isQuarantined: false,
    };
    infoRef.current = info;
    sessionChannels.set(physical, info);
    return physical;
  }

  // 【補足】beforeChannelExit / handleChannelExit: チャネル（子プロセス）終了時の後始末。
  // そのチャネル上の全セッションについて、保留プロンプトの終端発行（flushPromptTerminals）、session_died の発行、
  // バスのクローズ、byId からの除去などを行う。隔離中のチャネルなら finishQuarantineAtExit で隔離終了も扱う。
  function beforeChannelExit(info: ChannelInfo): void {
    if (info.workspaceMcpDiscoveryTimer) {
      clearTimeout(info.workspaceMcpDiscoveryTimer);
      info.workspaceMcpDiscoveryTimer = undefined;
    }
    for (const timer of info.workspaceMcpAuthenticationTimers.values()) {
      clearTimeout(timer);
    }
    info.workspaceMcpAuthenticationTimers.clear();
    info.workspaceMcpAuthenticationServerNames.clear();
    for (const release of info.workspaceMcpAuthenticationReleases.values()) {
      release();
    }
    info.workspaceMcpAuthenticationReleases.clear();
    for (const timer of info.restoreSettlementTimers.values()) {
      clearTimeout(timer);
    }
    info.restoreSettlementTimers.clear();
    for (const timer of info.newSessionSettlementTimers.values()) {
      clearTimeout(timer);
    }
    info.newSessionSettlementTimers.clear();
    finishQuarantineAtExit(info);
  }

  function handleChannelExit(
    info: ChannelInfo,
    exitInfo: AcpChannelExitInfo | undefined,
  ): void {
    const sessions = Array.from(info.sessionIds);
    info.sessionIds.clear();
    // Operator breadcrumb for UNEXPECTED channel exits. Without
    // this an agent crash (OOM / segfault) is invisible from the
    // daemon log: each affected SSE subscriber sees a
    // `session_died` frame and disconnects, the daemon's
    // child-stderr forwarder emits whatever the child wrote before
    // dying (often nothing on a SIGKILL / segfault), and operators
    // can't tell from `qwen serve`'s own output that the agent
    // process is gone.
    //
    // Suppressed during `shuttingDown` because the operator
    // already saw "received SIGINT, draining..." from
    // `runQwenServe`'s signal handler. The standalone
    // killSession case (last session leaves, channel torn down
    // but daemon stays up) still logs — there's no upstream
    // context line in that flow, and the message confirms the
    // cleanup actually ran.
    // 日本語
    // 「予期しない」チャネル終了についての運用者向けの手がかり。これが無いとエージェントのクラッシュ（OOM / segfault）は
    // デーモンのログから見えない: 影響を受けた各 SSE 購読者は `session_died` フレームを見て切断し、デーモンの子 stderr 転送は
    // 子が死ぬ前に書いたもの（SIGKILL / segfault では多くの場合何も無い）を出すだけで、運用者は `qwen serve` 自身の出力から
    // エージェントのプロセスが消えたことを判断できない。
    //
    // `shuttingDown` 中は抑止する。運用者はすでに `runQwenServe` のシグナルハンドラーから "received SIGINT, draining..." を
    // 見ているため。単独の killSession のケース（最後のセッションが去りチャネルは破棄されるがデーモンは動き続ける）は
    // 引き続きログを出す — その流れには上流の文脈を示す行が無く、メッセージがクリーンアップの実行を確認する役目を持つため。
    const channelExitExpected =
      shuttingDown ||
      (info.harness.isDying && !info.harness.transportFailureInitiatedTeardown);
    if (info.harness.handshakeComplete) {
      telemetry.metrics?.channelLifecycle('exit', channelExitExpected);
    }
    if (!shuttingDown) {
      telemetry.event('channel.exited', {
        'qwen-code.daemon.channel.exit_code': exitInfo?.exitCode ?? -1,
        'qwen-code.daemon.channel.session_count': sessions.length,
        'qwen-code.daemon.channel.transport_failed':
          info.harness.transportFailed,
        'qwen-code.daemon.channel.transport_failure_initiated_teardown':
          info.harness.transportFailureInitiatedTeardown,
        ...(info.harness.transportFailureCode
          ? {
              'qwen-code.daemon.channel.transport_error_code':
                info.harness.transportFailureCode,
            }
          : {}),
        ...(info.harness.transportFailureDetail
          ? {
              'qwen-code.daemon.channel.transport_error_detail':
                info.harness.transportFailureDetail,
            }
          : {}),
        ...(exitInfo?.signalCode
          ? { 'qwen-code.daemon.channel.signal': exitInfo.signalCode }
          : {}),
      });
      writeStderrLine(
        `qwen serve: channel exited (code=${exitInfo?.exitCode ?? 'none'}, signal=${exitInfo?.signalCode ?? 'none'}, transport=${info.harness.transportFailed ? (info.harness.transportFailureCode ?? 'failed') : 'ok'}${info.harness.transportFailureDetail ? `, transport_detail=${info.harness.transportFailureDetail}` : ''}, ${sessions.length} session(s) torn down)`,
      );
    }
    const stoppedByRuntimeStop = runtimeStop?.channels.includes(info) === true;
    for (const sid of sessions) {
      const sessEntry = byId.get(sid);
      if (!sessEntry) continue;
      cancelPendingForSession(sid);
      // DAEMON-002/005: every still-pending prompt owes its formal
      // terminal before the bus closes below.
      // 日本語: DAEMON-002/005: まだ保留中のすべてのプロンプトは、下でバスが閉じる前に正式な終端を出さなければならない。
      flushPromptTerminals(
        sessEntry,
        'channel_closed',
        'agent channel exited before the prompt completed',
      );
      try {
        sessEntry.events.publish({
          type: stoppedByRuntimeStop ? 'session_closed' : 'session_died',
          data: {
            sessionId: sid,
            reason: stoppedByRuntimeStop ? 'client_close' : 'channel_closed',
            ...(stoppedByRuntimeStop
              ? {
                  cause: 'workspace_runtime_stop',
                  persistenceUnconfirmed: true,
                }
              : {}),
            // BX9_P: thread exitCode/signalCode through. （訳: exitCode/signalCode を引き継ぐ）
            exitCode: exitInfo?.exitCode ?? null,
            signalCode: exitInfo?.signalCode ?? null,
          },
        });
      } catch {
        /* bus already closed （訳: バスはすでに閉じている） */
      }
      if (sessEntry.promptActive) {
        sessEntry.promptActive = false;
        activePromptCounter--;
        touchActivity(sessEntry);
      }
      byId.delete(sid);
      void sessEntry.attachments.close().catch((error) => {
        writeStderrLine(
          `qwen serve: failed to close attachments for closed channel session ${JSON.stringify(sid)}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      telemetry.metrics?.sessionLifecycle('die');
      emitSessionLifecycle({
        type: 'removed',
        sessionId: sid,
        workspaceCwd: sessEntry.workspaceCwd,
        reason: 'channel_closed',
      });
      // Tombstone the id so any late `extNotification` from the
      // dying child can't leak into the early-event buffer for a
      // future load/resume of the same persisted session id.
      // 日本語: ID に墓標を付け、終了中の子から遅れて届く `extNotification` が、同じ永続化セッション ID の将来の
      // load/resume 用の早期イベントバッファに漏れ込まないようにする。
      info.client.markSessionClosed(sid);
      if (defaultEntry === sessEntry) defaultEntry = undefined;
      sessEntry.events.close();
    }
  }

  function handleChannelTransportUnavailable(info: ChannelInfo): void {
    clearInFlightExtensionRefreshes(info.connection);
    if (info.quarantine) armQuarantineExitCheck(info, info.quarantine);
  }

  const harness = createHarness({
    channelFactory,
    executionEngines,
    boundWorkspace,
    childEnvOverrides,
    initTimeoutMs,
    telemetry,
    initialRuntimeEpoch,
    runtimeEpochSource,
    delegateReadTextFileToClient,
    isExternalToolGuardRequired: () => !!opts.externalToolGuard,
    isShuttingDown: () => shuttingDown,
    isRuntimeStopping: () => runtimeStop !== undefined,
    constructHarnessChannel: constructChannelInfo,
    handleChannelTransportUnavailable: (channel) =>
      handleChannelTransportUnavailable(getChannelInfo(channel)),
    onChannelTerminationStart: (channel) => {
      const info = getChannelInfo(channel);
      if (info.quarantine) armQuarantineExitCheck(info, info.quarantine);
    },
    beforeChannelExit: (channel) => beforeChannelExit(getChannelInfo(channel)),
    handleChannelExit: (channel, exitInfo) =>
      handleChannelExit(getChannelInfo(channel), exitInfo),
    sessionCount: (channel) => getChannelInfo(channel).sessionIds.size,
    hasNoSessionWork: (channel, exclusions) =>
      hasNoSessionWork(getChannelInfo(channel), exclusions),
    hasNoWorkspaceWork: (channel) => {
      const info = getChannelInfo(channel);
      return (
        !info.workspaceMcpDiscoveryInFlight &&
        info.workspaceMcpAuthenticationServerNames.size === 0
      );
    },
    channelShouldReapWhenIdle: (channel) =>
      channelShouldReapWhenIdle(getChannelInfo(channel)),
    getChannelIdleTimeoutMs: () => opts.channelIdleTimeoutMs,
  });

  // 【補足】recordNewSessionPublicTimeout / settleAbandonedNewSession: newSession が公開タイムアウトを超えた場合の扱い。
  // 下層の ACP 呼び出しはキャンセルできないので「放棄」として記録し、遅れて作成されたセッションは決着後に閉じる。
  // さらに 1 予算分決着しなければ overdue としてチャネルを新規作業に対して閉じる（復元の放棄と同じ考え方）。
  function recordNewSessionPublicTimeout(
    ci: ChannelInfo,
    requestedSessionId: string | undefined,
  ): boolean {
    const channelWasEmpty = harness.hasNoChannelWork(ci.harness, {
      ignoreCurrentSessionSpawn: true,
    });
    telemetry.event('session.new.public_result', {
      'qwen-code.daemon.session_new.result': 'timeout',
      'qwen-code.daemon.session_new.timeout_ms': initTimeoutMs,
      'qwen-code.daemon.acp_channel.id': ci.id,
      'qwen-code.daemon.session_new.channel_was_empty': channelWasEmpty,
      ...(requestedSessionId ? { 'session.id': requestedSessionId } : {}),
    });
    writeStderrLine(
      `qwen serve: newSession timed out after ${initTimeoutMs}ms${requestedSessionId ? ` for ${JSON.stringify(requestedSessionId)}` : ''} on channel ${ci.id}; decision=${channelWasEmpty ? 'kill_empty' : 'fence_shared'}`,
    );
    return channelWasEmpty;
  }

  async function settleAbandonedNewSession(
    ci: ChannelInfo,
    token: symbol,
    response: NewSessionResponse | undefined,
    requestedSessionId: string | undefined,
  ): Promise<void> {
    const lateSessionId = response?.sessionId;
    telemetry.event('session.new.late_result', {
      'qwen-code.daemon.session_new.result':
        response !== undefined ? 'success' : 'failure',
      'qwen-code.daemon.session_new.timeout_ms': initTimeoutMs,
      'qwen-code.daemon.acp_channel.id': ci.id,
      ...(lateSessionId
        ? { 'session.id': lateSessionId }
        : requestedSessionId
          ? { 'session.id': requestedSessionId }
          : {}),
    });
    let cleanupReservation: symbol | undefined;
    let resolveCleanupReservation: (() => void) | undefined;
    try {
      if (
        executionEngines &&
        response !== undefined &&
        !isAddressableSessionId(lateSessionId)
      ) {
        await cleanupUnregisteredSession(ci, undefined);
        return;
      }
      if (!lateSessionId) return;
      while (byId.get(lateSessionId)?.channel !== ci.channel) {
        const restoreOwner = inFlightRestores.get(lateSessionId);
        if (restoreOwner) {
          await restoreOwner.settlementPromise.catch(() => undefined);
          continue;
        }
        const spawnOwner = inFlightSessionIdReservations.get(lateSessionId);
        if (spawnOwner && lateSessionId !== requestedSessionId) {
          await spawnOwner.settlementPromise;
          continue;
        }
        if (!spawnOwner) {
          cleanupReservation = Symbol(lateSessionId);
          const cleanupSettlement = new Promise<void>((resolve) => {
            resolveCleanupReservation = resolve;
          });
          inFlightSessionIdReservations.set(lateSessionId, {
            token: cleanupReservation,
            settlementPromise: cleanupSettlement,
          });
          abandonedSessionIdReservations.add(cleanupReservation);
        }
        break;
      }
      if (byId.get(lateSessionId)?.channel === ci.channel) {
        writeStderrLine(
          `qwen serve: skipping abandoned newSession cleanup for ${JSON.stringify(lateSessionId)}: the id is owned by a live session`,
        );
        telemetry.event('session.new.cleanup', {
          'qwen-code.daemon.session_new.cleanup_result': 'id_reclaimed',
          'qwen-code.daemon.session_new.timeout_ms': initTimeoutMs,
          'qwen-code.daemon.acp_channel.id': ci.id,
          'session.id': lateSessionId,
        });
        return;
      }
      if (ci.harness.isDying || !harness.has(ci.harness)) {
        await ci.channel.exited;
        telemetry.event('session.new.cleanup', {
          'qwen-code.daemon.session_new.cleanup_result': 'transport_closed',
          'qwen-code.daemon.session_new.timeout_ms': initTimeoutMs,
          'qwen-code.daemon.acp_channel.id': ci.id,
          'session.id': lateSessionId,
        });
        return;
      }
      try {
        const closeResult = await raceLongLived(
          withTimeout(
            ci.connection.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
              sessionId: lateSessionId,
              drainTimeoutMs: sessionCloseDrainBudgetMs(initTimeoutMs),
            }),
            initTimeoutMs,
            'abandonedNewSessionClose',
          ),
          getChannelClosedReject(ci),
        );
        if (!isRecord(closeResult) || closeResult['closed'] !== true) {
          throw new Error('ACP child refused abandoned newSession cleanup');
        }
        telemetry.event('session.new.cleanup', {
          'qwen-code.daemon.session_new.cleanup_result': 'closed',
          'qwen-code.daemon.session_new.timeout_ms': initTimeoutMs,
          'qwen-code.daemon.acp_channel.id': ci.id,
          'session.id': lateSessionId,
        });
      } catch (error) {
        if (isAcpSessionResourceNotFound(error, lateSessionId)) {
          telemetry.event('session.new.cleanup', {
            'qwen-code.daemon.session_new.cleanup_result': 'not_found',
            'qwen-code.daemon.session_new.timeout_ms': initTimeoutMs,
            'qwen-code.daemon.acp_channel.id': ci.id,
            'session.id': lateSessionId,
          });
          return;
        }
        if (ci.harness.isDying || !harness.has(ci.harness)) {
          await ci.channel.exited;
          telemetry.event('session.new.cleanup', {
            'qwen-code.daemon.session_new.cleanup_result': 'transport_closed',
            'qwen-code.daemon.session_new.timeout_ms': initTimeoutMs,
            'qwen-code.daemon.acp_channel.id': ci.id,
            'session.id': lateSessionId,
          });
          return;
        }
        ci.newSessionCleanupFailed = true;
        writeStderrLine(
          `qwen serve: quarantining ACP channel after timed-out newSession cleanup failed for ${JSON.stringify(lateSessionId)}: ${extractErrorMessage(error)}`,
        );
        telemetry.event('session.new.cleanup', {
          'qwen-code.daemon.session_new.cleanup_result': 'quarantined',
          'qwen-code.daemon.session_new.timeout_ms': initTimeoutMs,
          'qwen-code.daemon.acp_channel.id': ci.id,
          'session.id': lateSessionId,
        });
        syncChannelQuarantine(ci);
        if (harness.hasNoChannelWork(ci.harness)) {
          void harness.killChannelWithLog(
            ci.harness,
            'abandoned newSession cleanup',
          );
        }
        await ci.channel.exited;
      } finally {
        ci.client.markSessionClosed(lateSessionId);
      }
    } finally {
      if (cleanupReservation !== undefined) {
        if (
          lateSessionId !== undefined &&
          inFlightSessionIdReservations.get(lateSessionId)?.token ===
            cleanupReservation
        ) {
          inFlightSessionIdReservations.delete(lateSessionId);
        }
        abandonedSessionIdReservations.delete(cleanupReservation);
        resolveCleanupReservation?.();
      }
      ci.unsettledAbandonedNewSessions.delete(token);
      ci.overdueAbandonedNewSessions.delete(token);
      const graceTimer = ci.newSessionSettlementTimers.get(token);
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer);
        ci.newSessionSettlementTimers.delete(token);
      }
      void harness.reapPendingEmptyChannel(ci.harness);
    }
  }

  function isAddressableSessionId(value: unknown): value is string {
    return (
      typeof value === 'string' &&
      value.length > 0 &&
      value.length <= 512 &&
      value.trim() === value &&
      [...value].every((char) => char.charCodeAt(0) >= 32 && char !== '\u007f')
    );
  }

  async function cleanupUnregisteredSession(
    ci: ChannelInfo,
    sessionId: unknown,
    requestedSessionId?: string,
  ): Promise<void> {
    const safeToClose =
      isAddressableSessionId(sessionId) &&
      byId.get(sessionId)?.channel !== ci.channel &&
      (sessionId === requestedSessionId ||
        (!inFlightRestores.has(sessionId) &&
          !inFlightSessionIdReservations.has(sessionId)));
    let cleanupReservation: symbol | undefined;
    let resolveCleanup: (() => void) | undefined;
    try {
      if (safeToClose) {
        if (!inFlightSessionIdReservations.has(sessionId)) {
          cleanupReservation = Symbol(sessionId);
          inFlightSessionIdReservations.set(sessionId, {
            token: cleanupReservation,
            settlementPromise: new Promise<void>((resolve) => {
              resolveCleanup = resolve;
            }),
          });
          abandonedSessionIdReservations.add(cleanupReservation);
        }
        try {
          const result = await raceLongLived(
            withTimeout(
              ci.connection.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
                sessionId,
                drainTimeoutMs: sessionCloseDrainBudgetMs(initTimeoutMs),
              }),
              initTimeoutMs,
              'rejected session close',
            ),
            getChannelClosedReject(ci),
          );
          if (!isRecord(result) || result['closed'] !== true) {
            throw new Error('ACP child refused rejected session cleanup');
          }
          ci.client.markSessionClosed(sessionId);
          return;
        } catch (error) {
          if (isAcpSessionResourceNotFound(error, sessionId)) {
            ci.client.markSessionClosed(sessionId);
            return;
          }
        }
      }
      ci.newSessionCleanupFailed = true;
      ci.harness.emptyReapPending = true;
      syncChannelQuarantine(ci);
      await harness.reapPendingEmptyChannel(ci.harness);
      await ci.channel.exited;
    } finally {
      if (cleanupReservation !== undefined && typeof sessionId === 'string') {
        if (
          inFlightSessionIdReservations.get(sessionId)?.token ===
          cleanupReservation
        ) {
          inFlightSessionIdReservations.delete(sessionId);
        }
        abandonedSessionIdReservations.delete(cleanupReservation);
        resolveCleanup?.();
      }
    }
  }

  // 【補足】doSpawn: 新しいセッションを作成する中核処理（spawnOrAttach から呼ばれる）。おおまかな流れ:
  // 1) エンジン選択と ensureChannel でチャネル（子プロセス）を取得/起動する。
  // 2) ACP の connection.newSession() を初期化タイムアウトとトランスポート切断との race で呼ぶ。
  // 3) 成功したら createSessionEntry で SessionEntry を作り byId に登録、開始コミットや親セッションの永続化を行う。
  // 4) modelServiceId / approvalMode が指定されていればモデル・承認モードを適用する。
  // 失敗時は、そのチャネル唯一の試行だった場合だけ空チャネルを破棄する（他セッションを巻き込まない）。
  // 引数が多いのは、HTTP の作成リクエスト・サブセッション・worktree/branch など多数の呼び出し元を 1 関数で扱うため。
  async function doSpawn(
    modelServiceId: string | undefined,
    effectiveScope: 'single' | 'thread',
    approvalMode: ApprovalMode | undefined,
    requestedClientId?: string,
    onSessionRegistered?: () => void,
    parentSessionId?: string,
    sourceType?: string,
    sourceId?: string,
    worktree?: {
      slug: string;
      path: string;
      branch: string;
      baseCommit?: string;
      baseBranch?: string;
    },
    branch?: { name: string; baseBranch: string; baseCommit?: string },
    baseCommit?: string,
    requestedSessionId?: string,
    daemonOwnedStandaloneCreation = false,
    onNewSessionDispatch?: () => void,
    onNewSessionAbandoned?: (settlement: Promise<void>) => void,
    selection?: BridgeExecutionSelection,
    startupConfig?: SessionStartupConfig,
    mcpServers?: BridgeSpawnRequest['mcpServers'],
  ): Promise<BridgeSession> {
    // Get-or-create the daemon's single channel, then call
    // `connection.newSession()` on it. Sessions share the child's
    // process / OAuth / file-cache / hierarchy-memory parse.
    //
    // newSession on an established channel can fail (auth, config,
    // etc.) without the channel dying. We DON'T kill the channel on
    // newSession failure when OTHER sessions are still using it —
    // they'd lose their work for a problem orthogonal to them.
    //
    // BkwQA: when the failed newSession was the channel's ONLY
    // attempt (sessionIds.size === 0), the empty channel must NOT
    // linger — it would stay set as `channelInfo` invisible to
    // `sessionCount` / `maxSessions` (both backed by `byId`), and
    // repeated failing creates would still find this channel via
    // `ensureChannel`, never spawning a fresh one. Tear down the
    // empty channel so the next attempt gets a clean spawn.
    // 日本語
    // デーモンの単一チャネルを取得または作成し、その上で `connection.newSession()` を呼ぶ。セッションは子の
    // プロセス / OAuth / ファイルキャッシュ / 階層メモリの解析結果を共有する。
    //
    // 確立済みチャネル上の newSession は、チャネルが死なずに失敗しうる（認証、設定など）。他のセッションがまだ使っている
    // 場合、newSession の失敗でチャネルを kill しない — 他のセッションは自分と無関係な問題で作業を失ってしまうため。
    //
    // BkwQA: 失敗した newSession がそのチャネル「唯一の」試行だった場合（sessionIds.size === 0）、空のチャネルを残しては
    // ならない — それは `sessionCount` / `maxSessions`（どちらも `byId` に基づく）から見えない `channelInfo` として残り続け、
    // 失敗する作成を繰り返しても `ensureChannel` がこのチャネルを見つけ続け、新しいチャネルを起動しない。
    // 次の試行がきれいに起動できるよう、空のチャネルを破棄する。
    let engine: BridgeExecutionEngine | undefined;
    let ci: ChannelInfo;
    let channelPath: 'reused' | 'joined' | 'spawned_on_request';
    unboundSessionSpawns++;
    try {
      engine = selection ? await selectExecutionEngine(selection) : undefined;
      const current = harness.currentFor(engine);
      channelPath =
        current && !current.isDying
          ? 'reused'
          : harness.startingFor(engine)
            ? 'joined'
            : 'spawned_on_request';
      ci = getChannelInfo(
        await telemetry.withSpan(
          'channel.wait',
          {
            'qwen-code.daemon.bridge.operation': 'channel.wait',
            'qwen-code.daemon.channel.path': channelPath,
          },
          () => harness.ensure(engine),
        ),
      );
      if (ci.harness.isDying) {
        throw new BridgeChannelClosedError('before newSession');
      }
      // Selection checked the engine before the channel wait; a quarantine
      // that began during it must still keep this session out.
      // 日本語: 選択処理はチャネル待ちの前にエンジンを確認した。その間に始まった隔離でも、このセッションを締め出す必要がある。
      if (engine !== undefined) assertFreshSessionsAvailable(engine);
      ci.sessionSpawnsInFlight++;
    } finally {
      unboundSessionSpawns--;
      void harness.settleReleasedRuntimeWork('session spawn owner selected');
    }
    if (requestedSessionId !== undefined) {
      // A caller-supplied id can legitimately reuse an id after an abandoned
      // restore settles. Transfer ownership before `newSession`, not at
      // registration, so the child's startup notifications are buffered even
      // while the ordinary post-close tombstone is still live.
      // 日本語: 呼び出し元指定の ID は、放棄された復元の決着後に正当に再利用されうる。所有権の移譲は登録時ではなく
      // `newSession` の前に行い、通常のクローズ後の墓標がまだ有効でも、子の起動時通知がバッファされるようにする。
      ci.client.markSessionRegistrationInFlight(requestedSessionId);
    }
    let sessionRegistered = false;
    let sessionRemovedDuringInitialization = false;
    let emptyFailureTeardownStarted = false;
    let initializedSessionId: string | undefined;
    const abandonedToken = Symbol(requestedSessionId ?? 'newSession');
    let newSessionResp: {
      sessionId: string;
      models?: { currentModelId?: unknown } | null;
      modes?: { currentModeId?: unknown } | null;
    };
    try {
      try {
        newSessionResp = await telemetry.withSpan(
          'session.new',
          {
            'qwen-code.daemon.bridge.operation': 'session.new',
            'qwen-code.daemon.session_scope': effectiveScope,
            'qwen-code.daemon.channel.path': channelPath,
            'qwen-code.daemon.acp_channel.id': ci.id,
          },
          async () => {
            await deliverRememberedUserLanguage(ci);
            const subscriptionSelector = startupConfig?.modelServiceId;
            const subscriptionSuffix = '(qwen-subscription)';
            const startupSubscriptionModel =
              engine !== 'managed' &&
              (sourceType === 'default' || sourceType === 'vscode') &&
              sourceId === undefined &&
              subscriptionSelector?.endsWith(subscriptionSuffix)
                ? subscriptionSelector.slice(0, -subscriptionSuffix.length)
                : undefined;
            // This legacy-named helper sanitizes and injects trace metadata
            // for any ACP request, not only prompts.
            // 日本語: この旧名のヘルパーは、プロンプトに限らず任意の ACP リクエストのトレースメタデータを無害化して注入する。
            const request = telemetry.injectPromptContext({
              cwd: boundWorkspace,
              mcpServers: mcpServers ?? [],
              _meta: {
                ...sessionSourceRequestMeta(
                  sourceType,
                  sourceId,
                  daemonOwnedStandaloneCreation,
                ),
                ...(requestedSessionId
                  ? {
                      [REQUESTED_SESSION_ID_META_KEY]: requestedSessionId,
                    }
                  : {}),
                ...(engine !== undefined
                  ? { [SESSION_EXECUTION_ENGINE_META_KEY]: engine }
                  : {}),
                [SESSION_INITIALIZATION_DEADLINE_META_KEY]:
                  Date.now() + initTimeoutMs,
                ...(startupSubscriptionModel
                  ? {
                      [SESSION_STARTUP_SUBSCRIPTION_MODEL_META_KEY]:
                        startupSubscriptionModel,
                    }
                  : {}),
              },
            });
            const newSessionRequest = harness.withWorktreeInitialization(
              request,
              !!worktree,
            );
            onNewSessionDispatch?.();
            const rawNewSession = raceChannelUnavailable(
              ci.channel,
              ci.connection.newSession(newSessionRequest),
              'during newSession',
            );
            const lifecycle: {
              phase: 'active' | 'abandoned';
              resolveSettlement?: () => void;
            } = { phase: 'active' };
            const response = await new Promise<Awaited<typeof rawNewSession>>(
              (resolve, reject) => {
                const timer = setTimeout(() => {
                  if (lifecycle.phase !== 'active') return;
                  lifecycle.phase = 'abandoned';
                  ci.unsettledAbandonedNewSessions.add(abandonedToken);
                  const settlement = new Promise<void>((resolveSettlement) => {
                    lifecycle.resolveSettlement = resolveSettlement;
                  });
                  abandonedNewSessionSettlements.add(settlement);
                  void settlement.finally(() => {
                    abandonedNewSessionSettlements.delete(settlement);
                  });
                  onNewSessionAbandoned?.(settlement);
                  const channelWasEmpty = recordNewSessionPublicTimeout(
                    ci,
                    requestedSessionId,
                  );
                  if (!channelWasEmpty) {
                    armNewSessionSettlementGrace(
                      ci,
                      abandonedToken,
                      requestedSessionId,
                    );
                  }
                  reject(new BridgeTimeoutError('newSession', initTimeoutMs));
                }, initTimeoutMs);
                timer.unref();

                void rawNewSession.then(
                  (value) => {
                    if (lifecycle.phase === 'active') {
                      clearTimeout(timer);
                      resolve(value);
                      return;
                    }
                    void settleAbandonedNewSession(
                      ci,
                      abandonedToken,
                      value,
                      requestedSessionId,
                    ).then(
                      () => lifecycle.resolveSettlement?.(),
                      () => lifecycle.resolveSettlement?.(),
                    );
                  },
                  (error: unknown) => {
                    if (lifecycle.phase === 'active') {
                      clearTimeout(timer);
                      if (
                        extractJsonRpcErrorField(error, 'errorKind') ===
                        SESSION_INITIALIZATION_TIMEOUT_ERROR_KIND
                      ) {
                        recordNewSessionPublicTimeout(ci, requestedSessionId);
                        reject(
                          new BridgeTimeoutError('newSession', initTimeoutMs),
                        );
                      } else {
                        reject(error);
                      }
                      return;
                    }
                    void settleAbandonedNewSession(
                      ci,
                      abandonedToken,
                      undefined,
                      requestedSessionId,
                    ).then(
                      () => lifecycle.resolveSettlement?.(),
                      () => lifecycle.resolveSettlement?.(),
                    );
                  },
                );
              },
            );
            telemetry.event('session.new.completed', {
              'session.id':
                engine === undefined ? response.sessionId : response?.sessionId,
              'qwen-code.daemon.acp_channel.id': ci.id,
            });
            return response;
          },
        );
      } catch (err) {
        // Only reap when this newSession was the channel's first/only
        // attempt — a populated channel keeps running for its other
        // live sessions. If other work is still using the empty channel,
        // arm a deferred reap so the last blocker tears it down.
        // 日本語: この newSession がチャネルの最初/唯一の試行だった場合だけ回収する — セッションの入ったチャネルは
        // 他のライブセッションのために動き続ける。他の作業がまだ空チャネルを使っていれば、遅延回収を設定して
        // 最後の阻害要因が破棄するようにする。
        if (
          harness.hasNoChannelWork(ci.harness, {
            ignoreCurrentSessionSpawn: true,
          })
        ) {
          // Mark dying SYNCHRONOUSLY so a concurrent `spawnOrAttach`
          // calling `ensureChannel()` between this point and the
          // `channel.exited` cleanup spawns a fresh channel instead of
          // attaching to the one we're about to tear down. `channelInfo`
          // stays set until OS reap so `killAllSync` mid-SIGTERM still
          // finds a target (BkUyD invariant).
          // 日本語: 終了中を「同期的に」マークし、ここから `channel.exited` のクリーンアップまでの間に `ensureChannel()` を呼ぶ
          // 並行の `spawnOrAttach` が、これから破棄するチャネルにアタッチせず新しいチャネルを起動するようにする。
          // `channelInfo` は OS の回収まで設定したままにし、SIGTERM 途中の `killAllSync` でも対象を見つけられるようにする（BkUyD 不変条件）。
          emptyFailureTeardownStarted = true;
          void harness.killChannelWithLog(
            ci.harness,
            'empty newSession failure',
          );
        } else {
          ci.harness.emptyReapPending = true;
        }
        throw err;
      }

      // Let an already-settled transport failure publish its synchronous
      // lifecycle marker before installing a session from a response that was
      // admitted immediately ahead of the fatal frame.
      // 日本語: 致命的なフレームの直前に受理された応答からセッションを組み込む前に、すでに決着したトランスポート障害が
      // 同期的なライフサイクルマーカーを発行できるよう、1 マイクロタスク分譲る。
      await Promise.resolve();
      if (ci.harness.isDying) {
        throw new BridgeChannelClosedError('after newSession');
      }

      // Late-shutdown re-check (BUy4U): shutdown() may have flipped
      // while we were in `connection.newSession` (~1s on cold start).
      // 日本語: 遅いシャットダウンの再確認（BUy4U）: `connection.newSession` の間（コールドスタートで約 1 秒）に
      // shutdown() が切り替わっているかもしれない。
      if (shuttingDown) {
        // Don't kill the channel — see comment above. Just throw. （訳: チャネルは kill しない — 上のコメント参照。例外を投げるだけ）
        throw new Error('AcpSessionBridge is shutting down');
      }

      if (engine !== undefined) {
        const returnedId = newSessionResp?.sessionId;
        try {
          if (
            !isAddressableSessionId(returnedId) ||
            (requestedSessionId !== undefined &&
              returnedId !== requestedSessionId) ||
            byId.has(returnedId) ||
            inFlightRestores.has(returnedId) ||
            (returnedId !== requestedSessionId &&
              inFlightSessionIdReservations.has(returnedId))
          ) {
            throw new Error(
              'ACP returned an invalid or already reserved session ID',
            );
          }
          assertEngineReceipt(newSessionResp, engine);
        } catch (error) {
          const settlement = cleanupUnregisteredSession(
            ci,
            returnedId,
            requestedSessionId,
          ).finally(() => {
            abandonedNewSessionSettlements.delete(settlement);
            void harness.startIdleTimer(ci.harness, 'rejected session');
            void harness.settleReleasedRuntimeWork('rejected session');
          });
          abandonedNewSessionSettlements.add(settlement);
          onNewSessionAbandoned?.(settlement);
          throw error;
        }
      }

      // A plain session (no branch/worktree meta) records its start commit so
      // the change overview's commit fallback can scope <baseCommit>..HEAD.
      // Captured here centrally for every plain producer (scheduled tasks,
      // sub-sessions, live tasks, a2a, …) that does not pass one (R5-1). Read
      // once at creation; a failed read stays undefined (no boundary). The
      // attach/coalesce paths return before this point, so an existing
      // session's recorded start commit is never recomputed from a moved HEAD.
      // 日本語
      // 通常のセッション（branch/worktree のメタ無し）は開始コミットを記録し、変更概要のコミット・フォールバックが
      // <baseCommit>..HEAD に範囲を絞れるようにする。それを渡さないすべての通常の生成元（スケジュールタスク、サブセッション、
      // ライブタスク、a2a など）のために、ここで一元的に取得する（R5-1）。作成時に 1 回だけ読み、読み取りに失敗したら
      // undefined（境界なし）のまま。attach/合流の経路はここより前に返るので、既存セッションの記録済み開始コミットが
      // 動いた HEAD から再計算されることは無い。
      const startCommit =
        baseCommit ??
        (branch || worktree ? undefined : getHeadCommit(boundWorkspace));
      const entry = createSessionEntry(
        ci,
        newSessionResp.sessionId,
        boundWorkspace,
        undefined,
        {
          parentSessionId,
          sourceType,
          sourceId,
          worktree,
          branch,
          baseCommit: startCommit,
        },
      );
      initializedSessionId = entry.sessionId;
      sessionRegistered = true;
      onSessionRegistered?.();
      seedSnapshotCaches(entry, newSessionResp);
      const clientId = registerClient(entry, requestedClientId);
      // Persist the parent lineage into the child's transcript so it survives a
      // daemon restart (rehydrated by `listSessions`). The live `SessionEntry`
      // already exposes `parentSessionId`, so the in-memory filter works this
      // run regardless — but WITHOUT the transcript record the link vanishes
      // from the persisted list on the next restart.
      //
      // So this is on the spawn critical path with the same discipline as the
      // other init round-trips: `withTimeout`-bounded and raced against
      // transport close (a child that never answers, or whose channel died,
      // must not pin the spawn/admission/concurrency slot). The definitive
      // outcome is surfaced to the caller via `BridgeSession.parentSessionPersisted`
      // (NOT just stderr, which is no API contract) so `create_sub_session` /
      // the SDK can tell a durably linked child from a live-only one. Success
      // REQUIRES `persisted === true`.
      //
      // A timeout or transport-close is TERMINAL, not retried: `withTimeout`
      // does not cancel the underlying `extMethod`, so a retry would start an
      // overlapping request whose late completion could contradict the reported
      // result. Only an IMMEDIATE (synchronous) rejection — definitively failed,
      // nothing left in flight — is retried, and the whole loop shares one
      // deadline. `recordParentSession` is idempotent on the child, so even a
      // late-completing timed-out write cannot double-append.
      //
      // The child is NOT rolled back when the write ultimately fails: it exists
      // and is linked in memory, and losing the whole sub-session over a
      // transcript hiccup is the worse failure — the caller is told via the flag
      // instead. Only sub-sessions carry a parent.
      // 日本語
      // 親の系譜を子のトランスクリプトに永続化し、デーモン再起動後も残るようにする（`listSessions` が再水和する）。
      // ライブの `SessionEntry` はすでに `parentSessionId` を公開しているので、メモリ上のフィルタは今回の実行では動く —
      // しかしトランスクリプトの記録が無いと、次の再起動で永続化一覧からリンクが消える。
      //
      // そのためこれは起動のクリティカルパス上にあり、他の初期化往復と同じ規律に従う: `withTimeout` で上限を付け、
      // トランスポート切断と race させる（応答しない子やチャネルが死んだ子が、起動/受付/並行性の枠を占有してはならない）。
      // 確定した結果は `BridgeSession.parentSessionPersisted` で呼び出し元に伝える（API 契約ではない stderr だけでなく）。
      // これにより `create_sub_session` / SDK は、永続的にリンクされた子とライブ専用の子を区別できる。成功には
      // `persisted === true` が必須。
      //
      // タイムアウトやトランスポート切断は最終結果で、再試行しない: `withTimeout` は下層の `extMethod` をキャンセルしないので、
      // 再試行すると重なったリクエストが始まり、その遅れた完了が報告済みの結果と矛盾しうる。再試行するのは「即時の」（同期的な）
      // 拒否 — 確定的に失敗し、送信中のものが何も残っていない — だけで、ループ全体で 1 つの期限を共有する。
      // `recordParentSession` は子の側で冪等なので、遅れて完了したタイムアウト済みの書き込みでも二重追記にはならない。
      //
      // 書き込みが最終的に失敗しても子は巻き戻さない: 子は存在しメモリ上ではリンクされており、トランスクリプトの不調で
      // サブセッション全体を失うほうが悪い障害 — 代わりにフラグで呼び出し元に伝える。親を持つのはサブセッションだけ。
      let parentSessionPersisted: boolean | undefined;
      if (entry.parentSessionId) {
        const parentDeadline = Date.now() + initTimeoutMs;
        let lastParentErr: string | undefined;
        for (
          let attempt = 1;
          attempt <= MAX_PARENT_PERSIST_ATTEMPTS;
          attempt++
        ) {
          const remaining = parentDeadline - Date.now();
          if (remaining <= 0) {
            parentSessionPersisted = false;
            lastParentErr = 'deadline exceeded';
            break;
          }
          try {
            const parentResult = await raceLongLived(
              withTimeout(
                entry.connection.extMethod(
                  SERVE_CONTROL_EXT_METHODS.sessionParent,
                  {
                    sessionId: entry.sessionId,
                    parentSessionId: entry.parentSessionId,
                  },
                ),
                remaining,
                'sessionParent',
              ),
              getTransportClosedReject(entry),
            );
            // A reachable child gives a definitive answer — do not retry a
            // `persisted: false` (recording service off; a retry can't fix it).
            // 日本語: 到達可能な子は確定的な答えを返す — `persisted: false`（記録サービスが無効。再試行では直せない）は再試行しない。
            parentSessionPersisted =
              (parentResult as { persisted?: boolean } | undefined)
                ?.persisted === true;
            break;
          } catch (err) {
            lastParentErr = err instanceof Error ? err.message : String(err);
            const terminal =
              err instanceof BridgeTimeoutError ||
              err instanceof BridgeChannelClosedError ||
              attempt === MAX_PARENT_PERSIST_ATTEMPTS;
            if (terminal) {
              parentSessionPersisted = false;
              break;
            }
            // else: immediate transient rejection — retry within the deadline. （訳: それ以外は即時の一時的な拒否 — 期限内で再試行する）
          }
        }
        if (parentSessionPersisted === false) {
          // One diagnostic covering both the cause and the API consequence. （訳: 原因と API 上の帰結の両方を 1 つの診断メッセージで伝える）
          writeStderrLine(
            `qwen serve: parentSessionId for ${entry.sessionId} was not persisted ` +
              `(${lastParentErr ?? 'unknown'}) — the parent link is live-only ` +
              `until restart (reported to the caller via parentSessionPersisted=false)`,
          );
        }
      }

      let sourcePersisted: boolean | undefined;
      if (entry.sourceType) {
        sourcePersisted = await persistSessionSource(
          entry,
          daemonOwnedStandaloneCreation,
        );
      }

      // ACP `newSession` doesn't take a model id; honor the caller's
      // `modelServiceId` via `unstable_setSessionModel`. See
      // `applyModelServiceId` for rationale (race against
      // transportClosedReject, publish model_switched on success,
      // model_switch_failed on failure, don't tear down the session).
      // The outcome is reported to the caller via `modelApplied` so a
      // create carrying a selection can tell a confirmed switch from a
      // silent fallback to the agent default model.
      // 日本語
      // ACP の `newSession` はモデル ID を取らないので、呼び出し元の `modelServiceId` は `unstable_setSessionModel` で反映する。
      // 理由は `applyModelServiceId` を参照（transportClosedReject との race、成功時に model_switched を発行、失敗時に
      // model_switch_failed、セッションは破棄しない）。結果は `modelApplied` で呼び出し元に報告され、選択付きの作成が
      // 確定した切替とエージェント既定モデルへの黙ったフォールバックを区別できる。
      let modelApplied: boolean | undefined;
      if (modelServiceId) {
        modelApplied = await applyModelServiceId(
          entry,
          modelServiceId,
          initTimeoutMs,
          clientId,
        ).then(
          () => true,
          () => false,
        );
      }

      let startupConfigApplied;
      if (startupConfig) {
        try {
          startupConfigApplied = await applySessionStartupConfig(
            bridgeApi,
            entry.sessionId,
            startupConfig,
          );
          modelApplied = true;
        } catch (error) {
          try {
            await closeSessionImpl(entry.sessionId, undefined, {
              reason: 'startup_config_failed',
            });
            sessionRemovedDuringInitialization = true;
          } catch {
            /* preserve the preparation failure （訳: 準備処理の失敗を保持する） */
          }
          throw error;
        }
      }

      if (approvalMode) {
        try {
          await applyApprovalMode(entry, approvalMode, false, clientId);
        } catch (err) {
          try {
            await closeSessionImpl(entry.sessionId, undefined, {
              reason: 'approval_mode_initialization_failed',
            });
            sessionRemovedDuringInitialization = true;
          } catch {
            /* best-effort; preserve the approval-mode failure （訳: ベストエフォート。承認モードの失敗を保持する） */
          }
          throw err;
        }
      }

      await refreshGeneratedUiStatus(entry);

      // Bd1zc: re-check that the entry is still live before returning.
      // The model/approval-mode calls yield and race against
      // `channel.exited` — if the child crashed during the model
      // or approval-mode initialization, the exited handler already removed the entry from
      // byId. Without this check, the caller would get HTTP 200 with
      // a sessionId that already 404s on every subsequent request.
      // 日本語
      // Bd1zc: 返す前にエントリがまだ生きているか再確認する。モデル/承認モードの呼び出しは制御を譲り `channel.exited` と
      // 競合する — モデルや承認モードの初期化中に子がクラッシュした場合、終了ハンドラーがすでにエントリを byId から除去している。
      // このチェックが無いと、呼び出し元は以後のリクエストがすべて 404 になる sessionId と共に HTTP 200 を受け取ってしまう。
      if (!byId.has(entry.sessionId)) {
        throw new Error(
          `Session ${entry.sessionId} died during session initialization`,
        );
      }

      // `defaultEntry` is the single-scope attach target — only sessions
      // SPAWNED UNDER `'single'` may claim it. Publish it only after
      // fatal initialization has succeeded, otherwise a concurrent attach
      // can join a session that the failing initializer is about to close.
      // 日本語: `defaultEntry` は single スコープのアタッチ先 — `'single'` で「起動された」セッションだけが取得できる。
      // 致命的な初期化が成功した後にだけ公開する。さもないと、並行するアタッチが、失敗中の初期化処理がこれから閉じようと
      // しているセッションに参加してしまう。
      if (effectiveScope === 'single' && !defaultEntry) defaultEntry = entry;

      return {
        sessionId: entry.sessionId,
        workspaceCwd: entry.workspaceCwd,
        attached: false,
        clientId,
        createdAt: entry.createdAt,
        ...(entry.generatedUi ? { generatedUi: entry.generatedUi } : {}),
        ...(entry.sourceType ? { sourceType: entry.sourceType } : {}),
        ...(entry.sourceId !== undefined ? { sourceId: entry.sourceId } : {}),
        ...(entry.sourceType
          ? { sourcePersisted: sourcePersisted === true }
          : {}),
        ...(entry.parentSessionId
          ? { parentSessionPersisted: parentSessionPersisted === true }
          : {}),
        ...(modelApplied !== undefined ? { modelApplied } : {}),
        ...(startupConfigApplied ? { startupConfigApplied } : {}),
        ...(entry.worktree ? { worktree: entry.worktree } : {}),
        ...(entry.branch ? { branch: entry.branch } : {}),
        ...(entry.baseCommit ? { baseCommit: entry.baseCommit } : {}),
      };
    } finally {
      if (requestedSessionId !== undefined) {
        ci.client.clearSessionRegistrationInFlight(requestedSessionId);
        if (
          initializedSessionId !== requestedSessionId &&
          !byId.has(requestedSessionId)
        ) {
          // The child rejected the attempt or returned another id. Purge any
          // startup frames buffered for the requested id and restore the
          // ordinary post-close tombstone.
          // 日本語: 子がその試行を拒否したか、別の ID を返した。要求した ID 用にバッファされた起動フレームを破棄し、
          // 通常のクローズ後の墓標に戻す。
          ci.client.markSessionClosed(requestedSessionId);
        }
      }
      ci.sessionSpawnsInFlight = Math.max(0, ci.sessionSpawnsInFlight - 1);
      // A creation admitted before a quarantine began lands a settled session
      // on the quarantined channel.
      // 日本語: 隔離開始前に受理された作成は、隔離中のチャネルに決着済みのセッションを置くことになる。
      if (sessionRegistered) drainQuarantinedChannel(ci);
      if (!sessionRegistered) {
        if (!emptyFailureTeardownStarted) {
          await harness.reapPendingEmptyChannel(ci.harness);
        }
      } else if (
        sessionRemovedDuringInitialization &&
        harness.hasNoChannelWork(ci.harness)
      ) {
        await harness.reapPendingEmptyChannel(ci.harness);
        if (!ci.harness.isDying) {
          await harness.startIdleTimer(
            ci.harness,
            `approval-mode initialization failure "${initializedSessionId}"`,
          );
        }
      } else if (
        sessionRegistered &&
        harness.hasNoChannelWork(ci.harness) &&
        !ci.harness.isDying
      ) {
        await harness.startIdleTimer(
          ci.harness,
          `session orphaned during initialization "${initializedSessionId}"`,
        );
      }
    }
  }

  /**
   * Send `unstable_setSessionModel` and broadcast a `model_switched`
   * event. Used at create-session time (via doSpawn) AND on attach when
   * the caller passes a modelServiceId — the existing session may be
   * running a different model.
   *
   * Serialized through `entry.modelChangeQueue` so two concurrent
   * attach-with-different-model requests can't race into the agent.
   * On failure, publishes a `model_switch_failed` event for cross-client
   * observability and re-throws so the HTTP caller sees the error
   * (session keeps running its previous model — that's the safer
   * default than tearing down a shared session because one client
   * asked for an unknown model).
   *
   * 日本語
   * `unstable_setSessionModel` を送り、`model_switched` イベントをブロードキャストする。セッション作成時（doSpawn 経由）と、
   * 呼び出し元が modelServiceId を渡したアタッチ時の両方で使う — 既存セッションは別のモデルで動いているかもしれない。
   *
   * `entry.modelChangeQueue` で直列化するので、異なるモデルを指定した 2 つの並行アタッチがエージェントへ競合して届くことは無い。
   * 失敗時は、クライアント横断で観測できるよう `model_switch_failed` イベントを発行し、HTTP の呼び出し元がエラーを見られるよう
   * 再スローする（セッションは以前のモデルで動き続ける — 1 クライアントが未知のモデルを求めたからといって共有セッションを
   * 破棄するより安全な既定動作）。
   */
  async function applyModelServiceId(
    entry: SessionEntry,
    modelId: string,
    timeoutMs: number,
    originatorClientId?: string,
  ): Promise<void> {
    const conn = entry.connection as unknown as {
      unstable_setSessionModel(p: {
        sessionId: string;
        modelId: string;
      }): Promise<unknown>;
    };
    // Race against `transportClosedReject` so a child crash during
    // model switch fails the call immediately instead of waiting the
    // full `timeoutMs`. Matches what `sendPrompt` and `setSessionModel`
    // already do — without this, a callback-attach with a broken model
    // wedges the HTTP handler for 10s.
    // 日本語
    // `transportClosedReject` と race させ、モデル切替中に子がクラッシュしたら `timeoutMs` 全体を待たず即座に失敗させる。
    // `sendPrompt` と `setSessionModel` がすでにしていることと同じ — これが無いと、壊れたモデルでのコールバック・アタッチが
    // HTTP ハンドラーを 10 秒間固めてしまう。
    const transportClosed = getTransportClosedReject(entry);
    const work = entry.modelChangeQueue.then(async () => {
      // A1: mark a bridge-driven model roundtrip so the agent's
      // `current_model_update` extNotification (this path also drives
      // `Session.setModel`, which emits it) is suppressed by the demux —
      // the authoritative `model_switched` is published below.
      // 日本語: A1: ブリッジ主導のモデル往復であることを記録し、エージェントの `current_model_update` 拡張通知
      // （この経路は `Session.setModel` も駆動し、それが通知を発行する）を振り分け処理で抑止する —
      // 正式な `model_switched` は下で発行する。
      entry.modelRoundtripInFlight = true;
      // Mirror setSessionModel: only reconcile after a change that landed. A
      // rejected roundtrip leaves the cache unchanged (often still unset on
      // the create/attach path), so reconciling would emit a corrective
      // model_switched right beside the model_switch_failed below.
      // 日本語: setSessionModel と同じく、変更が実際に反映された後でだけ整合を取る。拒否された往復はキャッシュを変えない
      // （作成/アタッチ経路ではまだ未設定のことが多い）ので、整合を取ると下の model_switch_failed のすぐ横に訂正用の
      // model_switched を発行してしまう。
      let succeeded = false;
      try {
        const persistDefault = !isScheduledTaskRunSource({
          sourceType: entry.sourceType,
          sourceId: entry.sourceId,
        });
        const result = await raceLongLived(
          withTimeout(
            conn.unstable_setSessionModel({
              sessionId: entry.sessionId,
              modelId,
              ...(!persistDefault
                ? {
                    _meta: {
                      [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
                    },
                  }
                : {}),
            }),
            timeoutMs,
            'setSessionModel',
          ),
          transportClosed,
        );
        publishModelSwitched(entry, modelId, originatorClientId);
        if (
          persistDefault &&
          !isReservedStandaloneSessionSourceType(entry.sourceType)
        ) {
          broadcastWorkspaceEvent({
            type: 'settings_changed',
            data: {
              key: 'model.name',
              value: getCanonicalModelId(result, modelId),
            },
            ...(originatorClientId ? { originatorClientId } : {}),
          });
        }
        succeeded = true;
      } catch (err) {
        // Surface the failure to ALL attached clients, not just the
        // caller — a shared session swallowing a denied model change
        // silently would surprise the others. `publish()` never throws
        // (see `publishModelSwitched`), so no wrapper.
        // 日本語: 失敗を呼び出し元だけでなくアタッチ中の全クライアントへ知らせる — 共有セッションが拒否されたモデル変更を
        // 黙って飲み込むと、他のクライアントが驚く。`publish()` は決して例外を投げない（`publishModelSwitched` 参照）のでラップ不要。
        entry.events.publish({
          type: 'model_switch_failed',
          data: {
            sessionId: entry.sessionId,
            requestedModelId: modelId,
            error: extractErrorMessage(err),
          },
          ...(originatorClientId ? { originatorClientId } : {}),
        });
        throw err;
      } finally {
        entry.modelRoundtripInFlight = false;
        if (succeeded) {
          void reconcileAfterRoundtrip(entry, 'model');
        } else {
          writeStderrLine(
            `[reconcile] session=${entry.sessionId} target=model action=skipped reason=roundtrip_failed`,
          );
        }
      }
    });
    // Tail swallows failures so subsequent model changes still run; the
    // original caller still observes the rejection on `work`.
    // 日本語: 末尾で失敗を握りつぶし、後続のモデル変更が引き続き実行されるようにする。元の呼び出し元は `work` で拒否を観測できる。
    entry.modelChangeQueue = work.then(
      () => undefined,
      () => undefined,
    );
    return work;
  }

  // 【補足】applyApprovalMode: 承認モード（approval mode。ツール実行前に人間の承認を求めるかの方針）をセッションへ適用する。
  // approvalModeQueue で直列化し、ACP 往復の後に approval_mode_changed を発行する（モデル変更と同じ構造）。
  async function applyApprovalMode(
    entry: SessionEntry,
    mode: ApprovalMode,
    persist: boolean,
    originatorClientId?: string,
    planMode?: boolean,
  ): Promise<{
    sessionId: string;
    mode: ApprovalMode;
    previous: ApprovalMode;
    persisted: boolean;
    planExecutionMode?: ApprovalMode;
  }> {
    if (persist && !persistApprovalMode) {
      throw new Error(
        'setSessionApprovalMode called with `persist: true` but no ' +
          '`persistApprovalMode` callback wired in BridgeOptions. ' +
          'runQwenServe wires the production callback; direct embeds ' +
          'and tests must opt in or omit `persist`.',
      );
    }

    const approvalWork = entry.approvalModeQueue.then(async () => {
      entry.approvalModeRoundtripInFlight = true;
      let succeeded = false;
      try {
        const response = (await raceLongLived(
          withTimeout(
            entry.connection.extMethod(
              SERVE_CONTROL_EXT_METHODS.sessionApprovalMode,
              {
                sessionId: entry.sessionId,
                mode,
                ...(planMode !== undefined ? { planMode } : {}),
              },
            ),
            initTimeoutMs,
            SERVE_CONTROL_EXT_METHODS.sessionApprovalMode,
          ),
          getTransportClosedReject(entry),
        )) as {
          previous: ApprovalMode;
          current: ApprovalMode;
          planExecutionMode?: ApprovalMode;
        };

        if (
          typeof response.current !== 'string' ||
          !KNOWN_APPROVAL_MODES.has(response.current)
        ) {
          throw new Error(
            `Agent returned unknown approval mode: ${JSON.stringify(response.current)}`,
          );
        }

        if (
          response.planExecutionMode !== undefined &&
          (response.planExecutionMode === 'plan' ||
            !KNOWN_APPROVAL_MODES.has(response.planExecutionMode))
        ) {
          throw new Error('Agent returned an invalid plan execution mode');
        }
        const planExecutionMode =
          response.current === 'plan' ? response.planExecutionMode : undefined;

        let persisted = false;
        if (persist) {
          try {
            await withTimeout(
              persistApprovalMode?.(boundWorkspace, mode) ?? Promise.resolve(),
              PERSIST_TIMEOUT_MS,
              'persistApprovalMode',
            );
            persisted = persistApprovalMode !== undefined;
          } catch (err) {
            writeStderrLine(
              `setSessionApprovalMode: persist failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }
        publishApprovalModeChanged(
          entry,
          {
            previous: response.previous,
            next: response.current,
            persisted,
            planExecutionMode,
          },
          originatorClientId,
        );
        // DAC controls remain session-scoped; persistence only changes the
        // workspace default used by future sessions.
        // 日本語: DAC 制御はセッション単位のまま。永続化が変えるのは、将来のセッションが使うワークスペースの既定値だけ。
        if (persisted && planMode === undefined) {
          broadcastWorkspaceEvent(
            {
              type: 'approval_mode_changed',
              data: {
                sessionId: entry.sessionId,
                previous: response.previous,
                next: response.current,
                persisted,
              },
              ...(originatorClientId ? { originatorClientId } : {}),
            },
            entry.sessionId,
          );
          for (const peer of byId.values()) {
            if (peer.sessionId === entry.sessionId) {
              continue;
            }
            peer.currentApprovalMode = response.current;
            peer.planExecutionMode = undefined;
          }
        }
        succeeded = true;
        return {
          sessionId: entry.sessionId,
          mode: response.current,
          previous: response.previous,
          persisted,
          ...(planExecutionMode ? { planExecutionMode } : {}),
        };
      } finally {
        entry.approvalModeRoundtripInFlight = false;
        if (succeeded) {
          void reconcileAfterRoundtrip(entry, 'approvalMode');
        } else {
          writeStderrLine(
            `[reconcile] session=${entry.sessionId} target=approvalMode action=skipped reason=roundtrip_failed`,
          );
        }
      }
    });
    entry.approvalModeQueue = approvalWork.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await approvalWork;
    } catch (err) {
      const data = (err as { data?: unknown })?.data;
      if (
        data &&
        typeof data === 'object' &&
        'errorKind' in data &&
        (data as { errorKind?: unknown }).errorKind === 'trust_gate'
      ) {
        const rawMessage = (err as { message?: unknown })?.message;
        const message =
          typeof rawMessage === 'string'
            ? rawMessage
            : 'Trust-gate rejection from ACP child';
        throw new TrustGateError(message);
      }
      throw err;
    }
  }

  async function applyApprovalModeForAttach(
    entry: SessionEntry,
    mode: ApprovalMode,
    clientId: string,
  ): Promise<ApprovalMode> {
    try {
      const result = await applyApprovalMode(entry, mode, false, clientId);
      return result.previous;
    } catch (err) {
      await rollbackAttachRegistration(entry, clientId);
      throw err;
    }
  }

  async function rollbackApprovalModeForRejectedAttach(
    entry: SessionEntry,
    previous: ApprovalMode,
    clientId: string,
  ): Promise<void> {
    if (byId.get(entry.sessionId) !== entry) return;
    try {
      await applyApprovalMode(entry, previous, false, clientId);
    } catch (err) {
      writeStderrLine(
        `attach: failed to restore approval mode for session ${entry.sessionId}: ${extractErrorMessage(err)}`,
      );
    }
  }

  // Session teardown also cancels work that outlives an individual turn.
  // 日本語: セッションの破棄では、個々のターンより長く生きる作業もキャンセルする。
  const cancelPendingForSession = (sessionId: string) => {
    // Mediator first (it cancels each pending,
    // emits `permission_resolved`, writes audit, settles the
    // Promise), THEN clear the bridge's fast cap-check index.
    // 日本語: まず mediator（各保留をキャンセルし、`permission_resolved` を発行し、監査を書き、Promise を決着させる）、
    // その「後で」ブリッジの高速な上限チェック用インデックスをクリアする。
    permissionMediator.forgetSession(sessionId);
    byId.get(sessionId)?.pendingPermissionIds.clear();
    byId.get(sessionId)?.pendingInteractions.clear();
  };

  /**
   * Lazy-init the per-session `transportClosedReject` promise that
   * `sendPrompt` / `setSessionModel` / `applyModelServiceId` race their
   * ACP calls against. ONE unavailable race is attached to the channel
   * over the session's lifetime (the first caller "wins" and creates
   * the promise; subsequent callers reuse it) — a per-call attach
   * would grow Node's listener list linearly with prompt count on
   * chatty sessions. The rejection message names the FIRST caller,
   * which can be misleading if a later method observes the failure;
   * the cost-benefit favors the single-listener invariant.
   *
   * 日本語
   * `sendPrompt` / `setSessionModel` / `applyModelServiceId` が ACP 呼び出しと race させる、セッションごとの
   * `transportClosedReject` Promise を遅延初期化する。セッションの生涯でチャネルに付ける利用不能 race は 1 つだけ
   * （最初の呼び出し元が「勝って」Promise を作り、以降はそれを再利用）— 呼び出しごとに付けると、会話の多いセッションでは
   * Node のリスナー一覧がプロンプト数に比例して伸びる。拒否メッセージは最初の呼び出し元の名前を含むので、後のメソッドが
   * 失敗を観測した場合は紛らわしいかもしれないが、費用対効果で単一リスナーの不変条件を優先した。
   */
  const getTransportClosedReject = (entry: SessionEntry): Promise<never> => {
    if (!entry.transportClosedReject) {
      entry.transportClosedReject = channelUnavailableReject(
        entry.channel,
        `mid-request (session ${entry.sessionId})`,
      );
    }
    return entry.transportClosedReject;
  };

  const resolveWorkspaceKey = (rawWorkspaceCwd: string): string => {
    // #7139: host-shaped Windows paths reach the in-container bridge via
    // clients and persisted registrations; the shared helper maps them to
    // the bind mount before the absolute-path check.
    // 日本語: #7139: ホスト形式の Windows パスが、クライアントや永続化された登録を通じてコンテナ内のブリッジに届く。
    // 共有ヘルパーが絶対パスチェックの前にそれらをバインドマウントへ対応付ける。
    const workspaceCwd =
      translateAndCheckAbsoluteWorkspacePath(rawWorkspaceCwd);
    if (workspaceCwd === null) {
      throw new Error(
        `workspaceCwd must be an absolute path; got "${rawWorkspaceCwd}"`,
      );
    }
    const workspaceKey =
      workspaceCwd === boundWorkspace
        ? boundWorkspace
        : canonicalizeWorkspace(workspaceCwd);
    if (workspaceKey !== boundWorkspace) {
      throw new WorkspaceMismatchError(boundWorkspace, workspaceKey);
    }
    return workspaceKey;
  };

  const liveChannelInfo = (): ChannelInfo | undefined => {
    if (!currentChannelInfo() || currentChannelInfo()!.harness.isDying)
      return undefined;
    return currentChannelInfo();
  };

  const channelInfoForEntry = (
    entry: SessionEntry,
  ): ChannelInfo | undefined => {
    if (currentChannelInfo()?.channel === entry.channel)
      return currentChannelInfo();
    for (const info of channelInfos()) {
      if (info.channel === entry.channel) return info;
    }
    return undefined;
  };

  const assertAttachableSessionEntry = (
    sessionId: string,
    entry: SessionEntry,
  ): void => {
    assertRuntimeNotStopping();
    if (byId.get(sessionId) !== entry) {
      throw new SessionNotFoundError(
        sessionId,
        'The session channel is unavailable; retry after teardown completes',
      );
    }
    if (isClosingOrAuthorizingClose(entry)) {
      throw new SessionNotFoundError(
        sessionId,
        'The session is closing; retry after close completes',
        'session_closing',
      );
    }
    const owner = channelInfoForEntry(entry);
    if (!owner || owner.harness.isDying) {
      throw new SessionNotFoundError(
        sessionId,
        'The session channel is unavailable; retry after teardown completes',
      );
    }
  };

  const assertLivePromptEntry = (
    sessionId: string,
    entry: SessionEntry,
  ): ChannelInfo => {
    assertRuntimeNotStopping();
    const info = channelInfoForEntry(entry);
    if (byId.get(sessionId) !== entry || !info || info.harness.isDying) {
      throw new SessionNotFoundError(sessionId);
    }
    return info;
  };

  const getChannelClosedReject = (info: ChannelInfo): Promise<never> => {
    if (!info.harness.statusClosedReject) {
      info.harness.statusClosedReject = channelUnavailableReject(
        info.channel,
        'mid-request (workspace status)',
      );
    }
    return info.harness.statusClosedReject;
  };

  const cacheWorkspaceMcpDetails = async (
    info: ChannelInfo,
    status: { servers?: unknown },
  ): Promise<void> => {
    if (!Array.isArray(status.servers)) return;
    const serverNames = status.servers.flatMap((server) =>
      isRecord(server) &&
      typeof server['name'] === 'string' &&
      server['mcpStatus'] === 'connected'
        ? [server['name']]
        : [],
    );
    const cacheDetail = async <T>(
      serverName: string,
      method: string,
      cache: Map<string, T>,
    ): Promise<void> => {
      try {
        const result = await withTimeout(
          raceLongLived(
            info.connection.extMethod(method, {
              serverName,
              cwd: boundWorkspace,
            }),
            getChannelClosedReject(info),
          ),
          initTimeoutMs,
          method,
        );
        cache.set(serverName, result as unknown as T);
      } catch (error) {
        await harness.retireChannelOnTimeout(
          info.harness,
          error,
          `workspace MCP detail timeout for ${serverName}`,
        );
        // The base MCP status remains useful when one detail query fails. （訳: 詳細クエリが 1 つ失敗しても、基本の MCP 状態は有用なまま）
      }
    };
    await Promise.all(
      serverNames.flatMap((serverName) => [
        cacheDetail(
          serverName,
          SERVE_STATUS_EXT_METHODS.workspaceMcpTools,
          workspaceMcpToolsCache,
        ),
        cacheDetail(
          serverName,
          SERVE_STATUS_EXT_METHODS.workspaceMcpResources,
          workspaceMcpResourcesCache,
        ),
      ]),
    );
  };

  const mergeManagedWorkspaceMcpStatus = (
    serverNames: ReadonlySet<string>,
    previous: ServeWorkspaceMcpStatus | undefined,
    current: ServeWorkspaceMcpStatus,
  ): ServeWorkspaceMcpStatus => {
    if (
      Array.isArray(current.servers) &&
      previous?.discoveryState === 'completed' &&
      previous.runtimeEpoch === current.runtimeEpoch &&
      current.discoveryState === 'not_started'
    ) {
      if (current.servers.length === 0) {
        return {
          ...previous,
          runtimeEpoch: current.runtimeEpoch,
          source: current.source,
        };
      }
      const currentServers = new Map(
        current.servers.map((server) => [server.name, server]),
      );
      const previousNames = new Set(
        previous.servers.map((server) => server.name),
      );
      const servers = previous.servers.map((server) =>
        serverNames.has(server.name)
          ? (currentServers.get(server.name) ?? server)
          : server,
      );
      for (const server of current.servers) {
        if (serverNames.has(server.name) && !previousNames.has(server.name)) {
          servers.push(server);
        }
      }
      return {
        ...previous,
        runtimeEpoch: current.runtimeEpoch,
        source: current.source,
        discoveryState: 'completed',
        servers,
      };
    }
    return current;
  };

  const requestWorkspaceStatus = async <T>(
    method: string,
    idle: () => T,
    params: Record<string, unknown> = {},
    managedServerNames?: ReadonlySet<string>,
  ): Promise<T> => {
    const info = liveChannelInfo();
    if (!info) {
      if (
        method === SERVE_STATUS_EXT_METHODS.workspaceMcp &&
        workspaceMcpStatusCache
      ) {
        return {
          ...workspaceMcpStatusCache,
          source: 'cache',
        } as T;
      }
      return idle();
    }
    const requestRuntimeEpoch = info.harness.runtimeEpoch;
    return await withWorkspaceStatusRead(info, async () => {
      let response = await withTimeout(
        raceLongLived(
          info.connection.extMethod(method, {
            ...params,
            cwd: boundWorkspace,
          }),
          getChannelClosedReject(info),
        ),
        initTimeoutMs,
        method,
      );
      if (
        isRecord(response) &&
        (method === SERVE_STATUS_EXT_METHODS.workspaceSkills ||
          method === SERVE_STATUS_EXT_METHODS.workspaceMcp ||
          method === SERVE_STATUS_EXT_METHODS.workspaceMcpTools ||
          method === SERVE_STATUS_EXT_METHODS.workspaceMcpResources)
      ) {
        response = {
          ...response,
          runtimeEpoch: requestRuntimeEpoch,
          ...(method === SERVE_STATUS_EXT_METHODS.workspaceMcp
            ? { source: 'live' }
            : {}),
        };
      }
      if (method === SERVE_STATUS_EXT_METHODS.workspaceMcp) {
        const rawStatus = response as unknown as ServeWorkspaceMcpStatus;
        if (!Array.isArray(rawStatus.servers)) {
          return response as unknown as T;
        }
        const rawServers = rawStatus.servers;
        const effectiveManagedServerNames = new Set([
          ...info.workspaceMcpAuthenticationServerNames,
          ...(managedServerNames ?? []),
        ]);
        if (effectiveManagedServerNames.size > 0) {
          response = mergeManagedWorkspaceMcpStatus(
            effectiveManagedServerNames,
            workspaceMcpStatusCache,
            rawStatus,
          ) as unknown as typeof response;
        }
        const status = response as {
          discoveryState?: unknown;
          servers?: unknown;
          errors?: unknown;
        };
        if (status.discoveryState === 'completed') {
          await cacheWorkspaceMcpDetails(
            info,
            effectiveManagedServerNames.size > 0
              ? {
                  servers: rawServers.filter((server) =>
                    effectiveManagedServerNames.has(server.name),
                  ),
                }
              : status,
          );
        }
        if (
          info.workspaceMcpDiscoveryInFlight &&
          (status.discoveryState === 'completed' ||
            (Array.isArray(status.errors) && status.errors.length > 0))
        ) {
          finishWorkspaceMcpDiscovery(info);
        }
        if (status.discoveryState === 'completed') {
          info.workspaceMcpDiscoveryRequested = true;
        } else if (status.discoveryState === 'in_progress') {
          info.workspaceMcpDiscoveryRequested = true;
        } else if (Array.isArray(status.errors) && status.errors.length > 0) {
          info.workspaceMcpDiscoveryRequested = false;
        }
        for (const serverName of info.workspaceMcpAuthenticationServerNames) {
          const server = rawServers.find(
            (candidate) => candidate.name === serverName,
          );
          if (
            server !== undefined &&
            server.authenticationState !== 'pending'
          ) {
            info.workspaceMcpAuthenticationServerNames.delete(serverName);
            info.harness.lastUsedAt = Date.now();
            const timer = info.workspaceMcpAuthenticationTimers.get(serverName);
            if (timer) clearTimeout(timer);
            info.workspaceMcpAuthenticationTimers.delete(serverName);
            info.workspaceMcpAuthenticationReleases.get(serverName)?.();
            info.workspaceMcpAuthenticationReleases.delete(serverName);
          }
        }
        workspaceMcpStatusCache =
          response as unknown as ServeWorkspaceMcpStatus;
      }
      return response as unknown as T;
    });
  };

  const expireWorkspaceMcpAuthentication = async (
    info: ChannelInfo,
    serverName: string,
    timer: NodeJS.Timeout,
  ): Promise<void> => {
    if (
      info.harness.isDying ||
      liveChannelInfo() !== info ||
      info.workspaceMcpAuthenticationTimers.get(serverName) !== timer
    ) {
      return;
    }
    try {
      await requestWorkspaceStatus(
        SERVE_STATUS_EXT_METHODS.workspaceMcp,
        () => undefined,
        {},
        new Set([serverName]),
      );
    } catch {
      // Failure to observe completion is not proof that uncancellable auth
      // work stopped. Retiring its owning channel is the safe drain.
      // 日本語: 完了を観測できなかったことは、キャンセル不能な認証作業が止まった証明ではない。それを所有するチャネルを退役させるのが安全な排出。
    }
    if (
      info.harness.isDying ||
      liveChannelInfo() !== info ||
      info.workspaceMcpAuthenticationTimers.get(serverName) !== timer ||
      !info.workspaceMcpAuthenticationServerNames.has(serverName)
    ) {
      return;
    }
    await harness.retireChannelAfterSessionsDrain(
      info.harness,
      `workspace MCP authentication timeout for ${serverName}`,
    );
  };

  /**
   * Caps on the one variable-length field a child controls in its heap
   * report. V8 exposes 11 spaces on Node 22 and 13 on Node 24, all named well
   * under 64 characters, so a legitimate report never approaches either.
   *
   * 日本語
   * 子がヒープ報告で制御できる唯一の可変長フィールドの上限。V8 は Node 22 で 11、Node 24 で 13 の領域（space）を公開し、
   * 名前はどれも 64 文字より十分短いので、正当な報告がこれらの上限に近づくことは無い。
   */
  const MAX_CHILD_HEAP_UNCLASSIFIED_NAMES = 64;
  const MAX_CHILD_HEAP_SPACE_NAME_LENGTH = 64;

  /**
   * Validate a child's self-reported heap block at the trust boundary.
   *
   * Returns `undefined` for anything malformed rather than a partially filled
   * report: these figures exist to decide whether a child fits a heap ceiling,
   * and a report with some fields defaulted would understate a peak while
   * looking complete. Rejecting the whole block leaves the channel's last good
   * report in place, which is the honest fallback.
   *
   * `Number.isFinite` and not just `typeof`, because `typeof NaN === 'number'`
   * — the same reason the rss and cpu checks above are written this way.
   *
   * 日本語
   * 子が自己申告したヒープ情報を信頼境界（trust boundary）で検証する。
   *
   * 不正なものには部分的に埋めた報告ではなく `undefined` を返す: これらの数値は子がヒープ上限に収まるかを判断するために
   * あり、一部のフィールドを既定値で埋めた報告は、完全に見えながらピークを過小評価してしまう。ブロック全体を拒否すれば
   * チャネルの最後の正常な報告が残り、それが誠実なフォールバックになる。
   *
   * `typeof` だけでなく `Number.isFinite` を使うのは `typeof NaN === 'number'` だから — 上の rss と cpu のチェックがこの書き方な
   * のと同じ理由。
   */
  const parseChildHeapReport = (
    value: unknown,
  ): ChildHeapReport | undefined => {
    if (typeof value !== 'object' || value === null) return undefined;
    const raw = value as Record<string, unknown>;
    const counts: Array<keyof ChildHeapReport> = [
      'peakOldGenerationBytes',
      'peakLiveSetBytes',
      'peakTotalHeapBytes',
      'majorGcCount',
      'majorGcMs',
    ];
    const parsed: Record<string, number> = {};
    for (const key of counts) {
      const n = raw[key];
      // Negative bytes or pause times are not a degraded reading, they are a
      // broken sender; treat them like any other malformed field.
      // 日本語: 負のバイト数や停止時間は劣化した測定値ではなく、壊れた送信者。他の不正なフィールドと同じに扱う。
      if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) {
        return undefined;
      }
      parsed[key] = n;
    }
    // Bounded because the daemon caches this array on the channel for the
    // child's lifetime, and the child chooses its contents. It is the one
    // variable-length field in the report, and a workstream about bounding
    // daemon memory should not add an unbounded retained container. Real
    // values come from V8's heap-space list: around a dozen entries with
    // short names, so these caps are far above anything legitimate.
    // 日本語
    // 上限を設けるのは、デーモンがこの配列を子の生涯にわたってチャネルにキャッシュし、その内容を子が選ぶため。報告中で唯一の
    // 可変長フィールドであり、デーモンのメモリを抑える取り組みの中で、無制限に保持されるコンテナを増やすべきではない。
    // 実際の値は V8 のヒープ領域一覧から来る: 短い名前の十数個程度なので、これらの上限は正当な値をはるかに上回る。
    const names = raw['unclassifiedSpaceNames'];
    if (
      !Array.isArray(names) ||
      names.length > MAX_CHILD_HEAP_UNCLASSIFIED_NAMES ||
      names.some(
        (name) =>
          typeof name !== 'string' ||
          name.length > MAX_CHILD_HEAP_SPACE_NAME_LENGTH,
      )
    ) {
      return undefined;
    }
    return {
      peakOldGenerationBytes: parsed['peakOldGenerationBytes'],
      peakLiveSetBytes: parsed['peakLiveSetBytes'],
      peakTotalHeapBytes: parsed['peakTotalHeapBytes'],
      majorGcCount: parsed['majorGcCount'],
      majorGcMs: parsed['majorGcMs'],
      unclassifiedSpaceNames: names as string[],
    };
  };

  // Daemon Status child-resource: poll each live child's `workspaceResource`
  // extMethod and cache rss/cpu on its channel. The daemon's metrics sampler
  // fires this fire-and-forget, then reads the cache synchronously — keeping the
  // async round-trip off the sampler's hot path.
  // 日本語
  // デーモン状態の子リソース: 各ライブ子の `workspaceResource` 拡張メソッドをポーリングし、rss/cpu をそのチャネルに
  // キャッシュする。デーモンのメトリクスサンプラーはこれを投げっぱなし（fire-and-forget）で呼び、その後キャッシュを同期的に
  // 読む — 非同期の往復をサンプラーのホットパスから外すため。
  const STALE_CHILD_RESOURCE_MS = 30_000;
  // In-flight guard, per child: a status request waits up to `initTimeoutMs`
  // (10s), longer than the 5s sample cadence — so without this a degraded child
  // (the exact case the chart should surface) would accumulate concurrent polls
  // and pile more load onto an already-struggling pipe. At most one outstanding
  // poll per child, so one wedged engine does not stop the other's readings.
  // 日本語
  // 子ごとの実行中ガード: 状態リクエストは最大 `initTimeoutMs`（10 秒）待ち、5 秒のサンプル周期より長い — そのため、
  // これが無いと劣化した子（まさにグラフで見せたいケース）に並行ポーリングが溜まり、すでに苦しいパイプにさらに負荷を
  // かけてしまう。子ごとに未完了のポーリングは最大 1 つなので、1 つのエンジンが固まっても他方の測定は止まらない。
  const childResourceRefreshing = new WeakSet<HarnessChannel>();
  // 【補足】`WeakSet` はキー（ここではチャネルオブジェクト）への弱参照を持つ集合。チャネルが GC されれば自動的に消えるので、
  // 終了したチャネルを手動で取り除く必要が無い（Java の WeakHashMap のキー集合に近い）。
  const refreshChannelResource = async (info: ChannelInfo): Promise<void> => {
    if (childResourceRefreshing.has(info.harness)) return;
    childResourceRefreshing.add(info.harness);
    try {
      const request = () =>
        withTimeout(
          raceLongLived(
            info.connection.extMethod(
              SERVE_STATUS_EXT_METHODS.workspaceResource,
              { cwd: boundWorkspace },
            ),
            getChannelClosedReject(info),
          ),
          initTimeoutMs,
          SERVE_STATUS_EXT_METHODS.workspaceResource,
        );
      // The workspace-control channel keeps reading as workspace control, as
      // it always has. A Managed child is only observed: sampling must neither
      // re-arm its idle timer nor retire it on a slow answer, or an open
      // dashboard would decide how long it lives.
      // 日本語: ワークスペース制御チャネルは従来どおりワークスペース制御として読み続ける。Managed の子は観測するだけ:
      // サンプリングがアイドルタイマーを再設定したり、応答が遅いからと退役させたりしてはならない。さもないと、
      // 開いたままのダッシュボードがその寿命を決めることになってしまう。
      const res: {
        rssBytes?: unknown;
        cpuPercent?: unknown;
        heap?: unknown;
      } =
        info.harness.executionEngine === 'managed'
          ? await request()
          : await withWorkspaceStatusRead(info, request);
      // A channel that started dying during the await is no longer read; only
      // stamp a child that is still live.
      // 日本語: await 中に終了し始めたチャネルはもう読まない。まだ生きている子にだけ記録する。
      if (!liveChannelInfos().includes(info)) return;
      // `typeof NaN === 'number'` is true, so also require finiteness at this
      // trust boundary — a misbehaving child returning NaN would otherwise be
      // cached and read as NaN before the sampler's finiteGauge() catches it.
      // 日本語: `typeof NaN === 'number'` は true なので、この信頼境界では有限性も要求する — さもないと、NaN を返す
      // 不正な子の値がキャッシュされ、サンプラーの finiteGauge() が捕まえる前に NaN として読まれてしまう。
      if (typeof res.rssBytes === 'number' && Number.isFinite(res.rssBytes)) {
        info.harness.childRssBytes = res.rssBytes;
      }
      if (
        typeof res.cpuPercent === 'number' &&
        Number.isFinite(res.cpuPercent)
      ) {
        // Clamp on receive too — enforce the [0,100] JSDoc invariant here, not
        // only on the child's send side.
        // 日本語: 受信側でも切り詰める — [0,100] という JSDoc の不変条件を、子の送信側だけでなくここでも強制する。
        info.harness.childCpuPercent = Math.min(
          100,
          Math.max(0, res.cpuPercent),
        );
      }
      // Only overwrite on a well-formed report. A child that stops sending the
      // block keeps its last good marks rather than having them cleared: these
      // are lifetime high-water values, so dropping them would lose history the
      // child cannot resend.
      // 日本語: 正しい形式の報告でのみ上書きする。ブロックを送らなくなった子は、クリアされずに最後の正常な記録を保持する:
      // これらは生涯の最高水位なので、捨てると子が再送できない履歴を失うことになる。
      const heap = parseChildHeapReport(res.heap);
      if (heap) info.harness.childHeap = heap;
      info.harness.childResourceAt = Date.now();
    } catch (err) {
      // Child unreachable / mid-swap — keep the last good cache (or nothing
      // before the first success). The staleness guard in the reader drops it
      // once it ages out, so a stuck child reads 0 rather than a frozen value.
      // Log at debug so an operator watching child rss/cpu flatline to 0 can
      // tell "the poll is failing" apart from "the child is genuinely idle".
      // 日本語
      // 子に到達できない / 切替途中 — 最後の正常なキャッシュを保つ（最初の成功前なら何も無い）。読み取り側の鮮度ガードが
      // 古くなったら捨てるので、固まった子は凍結した値ではなく 0 として読まれる。debug レベルでログを出し、子の rss/cpu が
      // 0 に張り付くのを見た運用者が「ポーリングが失敗している」と「子が本当にアイドル」を区別できるようにする。
      teeServeDebugLine(
        `child-resource refresh failed for channel ${info.id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } finally {
      childResourceRefreshing.delete(info.harness);
    }
  };
  const refreshChildResource = async (): Promise<void> => {
    await Promise.all(liveChannelInfos().map(refreshChannelResource));
  };
  const getChildResourceSnapshot = (): ChildResourceTotals | undefined => {
    // One reading per engine of a paired Bridge, combined the way the daemon
    // combines workspaces: rss and cpu add up (cpu is already a share of the
    // whole machine), the age is the oldest, heap marks keep their maxima.
    // 日本語: ペア構成のブリッジではエンジンごとに 1 つの測定値を、デーモンがワークスペースをまとめるのと同じ方法でまとめる:
    // rss と cpu は合計（cpu はすでにマシン全体に対する割合）、経過時間は最も古いもの、ヒープの記録は最大値を保つ。
    const totals: ChildResourceTotals = {
      rssBytes: 0,
      cpuPercent: 0,
      ageMs: 0,
      children: 0,
      heapReported: 0,
    };
    const now = Date.now();
    for (const info of liveChannelInfos()) {
      if (info.harness.childResourceAt === undefined) continue;
      // Staleness: a child that goes unresponsive without a channel swap would
      // otherwise show its last-good rss/cpu forever (a zombie looking
      // healthy). Drop the reading once it ages past the window so it reads 0.
      // 日本語: 鮮度: チャネルの切替なしに応答しなくなった子は、さもないと最後の正常な rss/cpu を永遠に表示し続ける
      // （健全に見えるゾンビ）。期間を過ぎたら測定値を捨て、0 として読ませる。
      const ageMs = now - info.harness.childResourceAt;
      if (ageMs > STALE_CHILD_RESOURCE_MS) continue;
      totals.rssBytes += info.harness.childRssBytes ?? 0;
      totals.cpuPercent = Math.min(
        100,
        totals.cpuPercent + (info.harness.childCpuPercent ?? 0),
      );
      // Bounded by the guard above, so a caller summing several children's
      // readings can say how far apart they were taken. Without it a sum of
      // readings up to `STALE_CHILD_RESOURCE_MS` apart looks instantaneous.
      // 日本語: 上のガードで上限があるので、複数の子の測定値を合計する呼び出し元は、それらがどれだけ離れて取得されたかを示せる。
      // これが無いと、最大 `STALE_CHILD_RESOURCE_MS` 離れた測定値の合計が瞬間値のように見えてしまう。
      totals.ageMs = Math.max(totals.ageMs, ageMs);
      totals.children += 1;
      // Deliberately not defaulted. Unlike rss/cpu, where 0 is a plausible
      // reading, a zeroed heap report would assert the child needed no old
      // generation — the one conclusion that must never be manufactured.
      // 日本語: 意図的に既定値を入れない。0 があり得る測定値である rss/cpu と違い、0 埋めのヒープ報告は「子は old generation を
      // 必要としなかった」と主張してしまう — 決して捏造してはならない唯一の結論。
      const heap = info.harness.childHeap;
      if (heap) {
        totals.heapReported += 1;
        totals.heap = totals.heap ? maxChildHeap(totals.heap, heap) : heap;
      }
    }
    return totals.children > 0 ? totals : undefined;
  };

  // The last sessionless language change on a paired Bridge. A Legacy child
  // re-reads the persisted settings when it starts; a Managed channel that
  // starts later is sent this before its first session request instead.
  // 日本語: ペア構成ブリッジでの、セッションに紐付かない最後の言語変更。Legacy の子は起動時に永続化された設定を
  // 読み直す。後から起動する Managed チャネルには、代わりに最初のセッションリクエストの前にこれを送る。
  let rememberedUserLanguage:
    | { language: string; syncOutputLanguage: boolean; scope?: 'workspace' }
    | undefined;
  const sendUserLanguage = (
    info: ChannelInfo,
    params: {
      language: string;
      syncOutputLanguage: boolean;
      scope?: 'workspace';
    },
  ): Promise<{ language: string; sessions: number; failed: number }> => {
    const response = withTimeout(
      raceLongLived(
        info.connection.extMethod(SERVE_CONTROL_EXT_METHODS.userLanguage, {
          language: params.language,
          syncOutputLanguage: params.syncOutputLanguage,
          ...(params.scope ? { scope: params.scope } : {}),
        }),
        getChannelClosedReject(info),
      ),
      initTimeoutMs,
      SERVE_CONTROL_EXT_METHODS.userLanguage,
    ) as Promise<{ language: string; sessions: number; failed: number }>;
    info.userLanguageDelivery = response.then(
      () => undefined,
      () => undefined,
    );
    return response;
  };
  /** Best-effort: a failure is logged and never blocks the session. （ベストエフォート: 失敗はログに出し、セッションを決して止めない。） */
  const deliverRememberedUserLanguage = async (
    info: ChannelInfo,
  ): Promise<void> => {
    const params = rememberedUserLanguage;
    if (info.harness.executionEngine !== 'managed' || params === undefined) {
      return;
    }
    if (info.userLanguageDelivery === undefined) {
      void sendUserLanguage(info, params).catch((err: unknown) => {
        writeStderrLine(
          `qwen serve: could not send the user language to Managed ACP channel ${info.id}: ${extractErrorMessage(err)}`,
        );
      });
    }
    await info.userLanguageDelivery;
  };

  const requestSessionStatus = async <T>(
    sessionId: string,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = initTimeoutMs,
  ): Promise<T> => {
    const entry = byId.get(sessionId);
    if (!entry) throw new SessionNotFoundError(sessionId);
    const info = channelInfoForEntry(entry);
    if (!info || info.harness.isDying)
      throw new SessionNotFoundError(sessionId);
    const response = await raceLongLived(
      withTimeout(
        entry.connection.extMethod(method, { ...params, sessionId }),
        timeoutMs,
        method,
      ),
      getTransportClosedReject(entry),
    );
    return response as unknown as T;
  };

  const requestSessionSources = async <T>(
    sessionId: string,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> => {
    const result = await requestSessionStatus<
      T & {
        sourceError?: { code: SessionSourceError['code']; message: string };
      }
    >(sessionId, method, params);
    if (result.sourceError) {
      throw new SessionSourceError(
        result.sourceError.code,
        result.sourceError.message,
      );
    }
    return result;
  };

  const requestGeneratedUiState = async <T>(
    sessionId: string,
    method: string,
    params: Record<string, unknown>,
    clientId: string,
  ): Promise<T> => {
    const entry = byId.get(sessionId);
    if (!entry) throw new SessionNotFoundError(sessionId);
    if (!resolveTrustedClientId(entry, clientId))
      throw new Error('A session-bound client id is required');
    if (entry.closing) throw new SessionNotFoundError(sessionId);
    assertSessionResetNotPending(sessionId);
    const result = await requestSessionStatus<
      T & {
        stateError?: { code: GeneratedUiStateError['code']; message: string };
      }
    >(sessionId, method, params);
    if (result.stateError) {
      throw new GeneratedUiStateError(
        result.stateError.code,
        result.stateError.message,
      );
    }
    return result;
  };

  // 【補足】notifyAgentSessionClose: セッションのクローズ/kill 時に、ACP の子へセッションを閉じるよう通知する。
  // 失敗してもログを出すだけ（opts.throwOnFailure で呼び出し元に伝えることもできる）。
  const notifyAgentSessionClose = async (
    entry: SessionEntry,
    ci: ChannelInfo | undefined,
    label: 'closeSession' | 'killSession',
    opts?: {
      throwOnFailure?: boolean;
      requireFlush?: boolean;
      onlyIfUnheld?: boolean;
      timeoutMs?: number;
      receiptTimeoutMs?: number;
      retirement?: SessionRetirementIdentity;
      cancelReason?: 'user';
    },
  ): Promise<boolean> => {
    if (!ci || ci.channel !== entry.channel) {
      if (opts?.throwOnFailure === true) {
        writeStderrLine(
          `qwen serve: ${label} ACP session close channel unavailable ` +
            `for session ${JSON.stringify(entry.sessionId)}; agent close skipped`,
        );
        throw new Error(
          `ACP session close channel unavailable for ${entry.sessionId}`,
        );
      }
      return false;
    }
    try {
      const closeRequest = entry.connection.extMethod(
        SERVE_CONTROL_EXT_METHODS.sessionClose,
        {
          sessionId: entry.sessionId,
          drainTimeoutMs: sessionCloseDrainBudgetMs(
            opts?.timeoutMs ?? initTimeoutMs,
          ),
          ...(opts?.requireFlush === true ? { requireFlush: true } : {}),
          ...(opts?.onlyIfUnheld === true
            ? { [ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM]: true }
            : {}),
          ...(opts?.cancelReason ? { cancelReason: opts.cancelReason } : {}),
          ...(opts?.retirement
            ? { retirementOperationId: opts.retirement.operationId }
            : {}),
        },
      );
      const receiptTimeoutMs = opts?.receiptTimeoutMs ?? opts?.timeoutMs;
      const observedCloseRequest = receiptTimeoutMs
        ? withTimeout(closeRequest, receiptTimeoutMs, label)
        : closeRequest;
      const response = await raceLongLived(
        opts?.throwOnFailure === true
          ? observedCloseRequest
          : withTimeout(
              observedCloseRequest,
              initTimeoutMs,
              SERVE_CONTROL_EXT_METHODS.sessionClose,
            ),
        getTransportClosedReject(entry),
      );
      if (
        opts?.retirement &&
        (response['sessionId'] !== entry.sessionId ||
          response['retirementOperationId'] !== opts.retirement.operationId ||
          typeof response['closed'] !== 'boolean')
      )
        throw new Error('Missing native retirement acknowledgement');
      if (
        opts?.retirement &&
        response['closed'] === false &&
        response['retirementUnavailable'] === true
      )
        throw new SessionRetirementError(
          'session_retire_unavailable',
          'The native session cannot provide a strict recorder receipt',
          opts.retirement,
        );
      return response['closed'] === true;
    } catch (err) {
      // The child's close refusal crosses the ACP wire as a JSON-RPC
      // error record (plain object with `code`/`message`), not an `Error`
      // instance — `String()` would collapse it to `[object Object]`.
      // 日本語: 子のクローズ拒否は ACP のワイヤ上を `Error` インスタンスではなく JSON-RPC のエラーレコード
      // （`code`/`message` を持つ素のオブジェクト）として渡ってくる — `String()` では `[object Object]` に潰れてしまう。
      writeStderrLine(
        `qwen serve: ${label} ACP session close notification failed ` +
          `for session ${JSON.stringify(entry.sessionId)}: ${extractErrorMessage(
            err,
          )}`,
      );
      if (opts?.throwOnFailure === true) {
        throw err;
      }
      return false;
    }
  };

  /**
   * Fan-out an event to every live session bus. Mutation events
   * (`tool_toggled`, `workspace_initialized`, `mcp_server_restart*`,
   * persisted `approval_mode_changed` mirror) call this.
   *
   * Kept as a local closure rather than a member method because call
   * sites within the bridge implementation run inside the factory
   * scope where `this` is not yet the proxy.
   *
   * Optional `skipSessionId` — when set, that session is excluded
   * from the broadcast. Used by `setSessionApprovalMode` to avoid
   * delivering `approval_mode_changed` twice to the requesting
   * session (which already received the session-scoped publish on
   * its own bus).
   *
   * 日本語
   * イベントをすべてのライブセッションのバスへ配信（fan-out）する。変更系のイベント（`tool_toggled`、
   * `workspace_initialized`、`mcp_server_restart*`、永続化された `approval_mode_changed` の写し）がこれを呼ぶ。
   *
   * メンバーメソッドではなくローカルクロージャにしているのは、ブリッジ実装内の呼び出し箇所が、`this` がまだプロキシに
   * なっていないファクトリのスコープ内で実行されるため。
   *
   * 任意の `skipSessionId` — 指定するとそのセッションをブロードキャストから除外する。`setSessionApprovalMode` が、
   * 要求元セッション（すでに自分のバスでセッション単位の発行を受け取っている）に `approval_mode_changed` を二重に
   * 届けないために使う。
   */
  const broadcastWorkspaceEvent = (
    envelope: Omit<BridgeEvent, 'id' | 'v'>,
    skipSessionId?: string,
  ): void => {
    const sessions = Array.from(byId.values());
    let successCount = 0;
    let failureCount = 0;
    let skippedCount = 0;
    for (const entry of sessions) {
      if (skipSessionId !== undefined && entry.sessionId === skipSessionId) {
        skippedCount += 1;
        continue;
      }
      try {
        const published = entry.events.publish(envelope);
        if (published === undefined) {
          failureCount += 1;
          teeServeDebugLine(
            `broadcastWorkspaceEvent: publish on session ${entry.sessionId} no-op (bus closed or unserializable)`,
          );
        } else {
          successCount += 1;
        }
      } catch (err) {
        failureCount += 1;
        const detail =
          `broadcastWorkspaceEvent: bus publish failed for session ` +
          `${JSON.stringify(entry.sessionId)} (type=${envelope.type}): ` +
          `${err instanceof Error ? err.message : String(err)}`;
        if (shuttingDown) {
          teeServeDebugLine(detail);
        } else {
          writeStderrLine(`qwen serve: ${detail}`);
        }
      }
    }
    // Only elevate when the broadcast had at least one eligible
    // recipient (excluding the skipped requester) and ALL of them
    // dropped the event. Single-session workspaces with the requester
    // skipped naturally produce zero recipients — that's not an
    // "all dropped" condition, just nobody to deliver to.
    //
    // Count the sessions we actually skipped instead of unconditionally
    // subtracting 1 when `skipSessionId` is set. Counting actual skips
    // makes the alarm condition self-consistent regardless of whether
    // the `skipSessionId` matches any live session.
    // 日本語
    // ブロードキャストに少なくとも 1 つの対象受信者（スキップした要求元を除く）がいて、かつ全員がイベントを落とした場合だけ
    // 警告に格上げする。要求元をスキップした単一セッションのワークスペースでは自然に受信者 0 になる — それは「全員が落とした」
    // 状態ではなく、単に届け先がいないだけ。
    //
    // `skipSessionId` が設定されたら無条件に 1 を引くのではなく、実際にスキップしたセッション数を数える。実際のスキップを
    // 数えることで、`skipSessionId` がライブセッションと一致するかどうかにかかわらず、警告条件が自己整合的になる。
    const eligible = sessions.length - skippedCount;
    if (eligible > 0 && successCount === 0 && !shuttingDown) {
      writeStderrLine(
        `qwen serve: broadcastWorkspaceEvent type=${envelope.type} dropped on ALL ${failureCount} session bus(es); SSE subscribers will miss this event (GET fallback still authoritative)`,
      );
    }
  };

  // 【補足】createSessionEventBus: セッション用の EventBus（SSE 配信用のリングバッファ付きイベントバス）を作る。
  // TurnBoundaryCompactionEngine はターン境界でライブジャーナルを圧縮（compaction）し、メモリ使用量を抑える。
  const createSessionEventBus = (sessionId: string): EventBus =>
    new EventBus(
      eventRingSize,
      undefined,
      new TurnBoundaryCompactionEngine({
        maxReplayBytes: compactedReplayMaxBytes,
        maxJournalEvents,
        maxJournalBytes,
        onReplayWindowEviction: (eviction) => {
          teeServeDebugLine(
            `replay window evicted ${JSON.stringify(eviction)}`,
          );
        },
        // Adaptive growth: the engine asks before evicting past its caps.
        // The policy accounts growth across this bridge's live sessions
        // from every session's CURRENT journal cap (stateless — no ledger
        // to reconcile when a session is reaped), so granted headroom dies
        // with its session.
        // 日本語: 適応的な成長: エンジンは上限を超えて追い出す前に問い合わせる。ポリシーは、このブリッジのライブセッション全体の
        // 成長を各セッションの「現在の」ジャーナル上限から計算する（状態を持たない — セッションが回収されても整合を取る台帳が無い）
        // ので、与えられた余裕はそのセッションと共に消える。
        ...(journalGrowthPolicy
          ? {
              onJournalGrowth: (current: {
                maxEvents: number;
                maxBytes: number;
              }) => {
                // The daemon-wired aggregator already covers every
                // sharing bridge's live sessions (this bridge's included);
                // standalone bridges fall back to their own enumeration.
                // 日本語: デーモンが配線した集計器は、共有するすべてのブリッジ（このブリッジを含む）のライブセッションをすでにカバーしている。
                // 単独のブリッジは自分の列挙にフォールバックする。
                const allSessionLimits = journalGrowthSessionLimits
                  ? [...journalGrowthSessionLimits()]
                  : journalSessionLimits();
                // A requester whose bus lives outside both maps (defensive
                // — today it is either registered or mid-restore) must
                // still be charged at its current cap.
                // 日本語: バスがどちらの Map にも無い要求元（防御的な処理 — 現状は登録済みか復元中のどちらか）も、現在の上限で計上する必要がある。
                if (
                  !byId.has(sessionId) &&
                  !pendingRestoreEvents.has(sessionId)
                ) {
                  allSessionLimits.push({
                    limitBytes: current.maxBytes,
                    baselineBytes: maxJournalBytes,
                  });
                }
                const grant = journalGrowthPolicy.grant({
                  currentMaxEvents: current.maxEvents,
                  currentMaxBytes: current.maxBytes,
                  allSessionLimits,
                });
                if (grant) {
                  teeServeDebugLine(
                    `live journal growth session=${JSON.stringify(sessionId)}: ` +
                      `${current.maxBytes} -> ${grant.maxBytes} bytes, ` +
                      `${current.maxEvents} -> ${grant.maxEvents} entries`,
                  );
                }
                return grant;
              },
            }
          : {}),
      }),
      {
        maxRingBytes: eventRingMaxBytes,
        // Fired once, on the FIRST ingest/seed failure (the bus keeps the
        // degraded flag set silently afterwards). The bus doesn't know its
        // session, so the sessionId context is injected here.
        // 日本語: 最初の取り込み/シード失敗時に 1 回だけ発火する（その後バスは劣化フラグを黙って立てたまま）。
        // バスは自分のセッションを知らないので、sessionId の文脈はここで注入する。
        onCompactionError: (err) => {
          writeStderrLine(
            `qwen serve: compaction degraded for session=${JSON.stringify(sessionId)}; replay snapshot may lag behind live events: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        },
      },
    );

  // §2.3 publish helpers — centralise cache + generation + bus publish so
  // every `model_switched` / `approval_mode_changed` site stays atomic.
  // 日本語: §2.3 の発行ヘルパー — キャッシュ + generation + バス発行を一元化し、すべての `model_switched` /
  // `approval_mode_changed` の発行箇所を原子的に保つ。

  const publishModelSwitched = (
    entry: SessionEntry,
    modelId: string,
    originatorClientId: string | undefined,
    subscriptionSignedOut?: boolean,
  ): void => {
    entry.currentModelId = modelId;
    entry.modelPublishGeneration++;
    // `EventBus.publish` never throws (a closed bus is a return-undefined
    // no-op); per its documented contract we don't wrap it — a try/catch
    // here would be dead code for "bus closed" and would mislabel a real
    // programming error (e.g. a `TypeError`) as a benign bus-closed swallow.
    // 日本語: `EventBus.publish` は決して例外を投げない（閉じたバスでは undefined を返す no-op）。文書化された契約どおり
    // ラップしない — ここに try/catch を書くと「バスが閉じている」ケースには死んだコードとなり、本物のプログラミングエラー
    // （例: `TypeError`）を無害なバス閉鎖として誤って握りつぶしてしまう。
    entry.events.publish({
      type: 'model_switched',
      ...(entry.activePromptId ? { promptId: entry.activePromptId } : {}),
      data: {
        sessionId: entry.sessionId,
        modelId,
        ...(subscriptionSignedOut ? { subscriptionSignedOut: true } : {}),
      },
      ...(originatorClientId ? { originatorClientId } : {}),
    });
  };

  const syncRestoreStateApprovalMode = (
    entry: SessionEntry,
    mode: string,
    planExecutionMode: string | undefined,
  ): void => {
    const state = entry.restoreState;
    if (!state) return;
    if (state.modes) {
      state.modes = { ...state.modes, currentModeId: mode };
      const metadata: Record<string, unknown> = { ...state.modes._meta };
      delete metadata['planExecutionMode'];
      if (planExecutionMode) {
        metadata['planExecutionMode'] = planExecutionMode;
      }
      if (Object.keys(metadata).length > 0) {
        state.modes._meta = metadata;
      } else {
        delete state.modes._meta;
      }
    }
    if (Array.isArray(state.configOptions)) {
      state.configOptions = state.configOptions.map((option) =>
        option.id === 'mode' ? { ...option, currentValue: mode } : option,
      );
    }
  };

  const publishApprovalModeChanged = (
    entry: SessionEntry,
    payload: {
      previous: string;
      next: string;
      persisted: boolean;
      planExecutionMode?: string;
    },
    originatorClientId: string | undefined,
  ): void => {
    entry.currentApprovalMode = payload.next;
    entry.planExecutionMode =
      payload.next === 'plan' ? payload.planExecutionMode : undefined;
    syncRestoreStateApprovalMode(entry, payload.next, entry.planExecutionMode);
    entry.approvalModePublishGeneration++;
    // See `publishModelSwitched`: `publish()` never throws, so no wrapper.
    // 日本語: `publishModelSwitched` 参照: `publish()` は決して例外を投げないのでラップ不要。
    entry.events.publish({
      type: 'approval_mode_changed',
      ...(entry.activePromptId ? { promptId: entry.activePromptId } : {}),
      data: {
        sessionId: entry.sessionId,
        previous: payload.previous,
        next: payload.next,
        persisted: payload.persisted,
        ...(entry.planExecutionMode
          ? { planExecutionMode: entry.planExecutionMode }
          : {}),
      },
      ...(originatorClientId ? { originatorClientId } : {}),
    });
  };

  // §2.2 post-roundtrip reconciliation — after a bridge-driven model or
  // approval-mode change settles, re-read the agent's actual state and
  // emit a corrective event if it drifted from the cached value.
  // 日本語: §2.2 往復後の整合 — ブリッジ主導のモデル/承認モード変更が決着した後、エージェントの実際の状態を読み直し、
  // キャッシュ値からずれていたら訂正イベントを発行する。
  const reconcileAfterRoundtrip = async (
    entry: SessionEntry,
    target: 'model' | 'approvalMode',
  ): Promise<void> => {
    const flagKey =
      target === 'model'
        ? 'modelReconciliationInFlight'
        : 'approvalModeReconciliationInFlight';
    const genOf = () =>
      target === 'model'
        ? entry.modelPublishGeneration
        : entry.approvalModePublishGeneration;
    if (entry[flagKey]) return;
    entry[flagKey] = true;
    const genBefore = genOf();
    // Set when a newer change published while our status read was in
    // flight; we re-run once after releasing the guard (see `finally`).
    // 日本語: 状態の読み取り中に新しい変更が発行されたら立てる。ガード解除後に 1 回だけ再実行する（`finally` 参照）。
    let rerun = false;
    try {
      const status = await requestSessionStatus<ServeSessionContextStatus>(
        entry.sessionId,
        SERVE_STATUS_EXT_METHODS.sessionContext,
      );
      if (genOf() !== genBefore) {
        // A newer change published during our RPC; its own
        // `reconcileAfterRoundtrip` bailed on the in-flight guard above,
        // so without a re-run the latest change would never be
        // reconciled. Skip this (now-stale) read and re-run once. The
        // re-run is gated on this generation-change signal — NOT on a
        // bare `genOf() !== genBefore` at `finally` time — because a
        // corrective publish below bumps the generation itself and would
        // otherwise self-trigger an unbounded reconcile loop.
        // 日本語
        // RPC 中に新しい変更が発行された。その変更自身の `reconcileAfterRoundtrip` は上の実行中ガードで中断したので、
        // 再実行しないと最新の変更は整合されない。この（もう古い）読み取りは捨てて 1 回だけ再実行する。再実行はこの
        // generation 変化のシグナルで判定する — `finally` 時点での単なる `genOf() !== genBefore` ではない — なぜなら下の
        // 訂正発行自体が generation を進めるので、さもないと自己誘発の無限整合ループになってしまう。
        rerun = true;
        writeStderrLine(
          `[reconcile] session=${entry.sessionId} target=${target} action=skipped reason=generation_changed genBefore=${genBefore} genAfter=${genOf()}`,
        );
        return;
      }

      if (target === 'model') {
        const actual = (
          status?.state?.models as { currentModelId?: string } | undefined
        )?.currentModelId;
        if (
          typeof actual === 'string' &&
          actual &&
          actual !== entry.currentModelId
        ) {
          writeStderrLine(
            `[reconcile] session=${entry.sessionId} target=model action=corrected cached=${entry.currentModelId ?? '<unset>'} actual=${actual}`,
          );
          publishModelSwitched(entry, actual, undefined);
        }
      } else {
        const modes = status?.state?.modes as
          | { currentModeId?: string; _meta?: Record<string, unknown> | null }
          | undefined;
        const actual = modes?.currentModeId;
        const selected = modes?._meta?.['planExecutionMode'];
        const planExecutionMode =
          actual === 'plan' &&
          typeof selected === 'string' &&
          selected !== 'plan' &&
          KNOWN_APPROVAL_MODES.has(selected)
            ? selected
            : undefined;
        // Same enum backstop as the demux path (`handleInSessionModeUpdate`):
        // `actual` is an agent-supplied id typed `unknown`, and the SDK's
        // `isApprovalModeChangedData` is a structural check (deliberately
        // forward-compatible with a future 5th mode), NOT an enum gate. An
        // unknown id here would fan out to every SSE client and land in the
        // reducer's `state.approvalMode`, so drop it before publishing.
        // 日本語
        // 振り分け経路（`handleInSessionModeUpdate`）と同じ列挙値の最終防衛: `actual` はエージェントが渡す `unknown` 型の ID で、
        // SDK の `isApprovalModeChangedData` は構造チェック（将来の 5 番目のモードに意図的に前方互換）であって列挙値のゲートではない。
        // 未知の ID はすべての SSE クライアントへ配信されリデューサーの `state.approvalMode` に入ってしまうので、発行前に捨てる。
        if (actual && !KNOWN_APPROVAL_MODES.has(actual)) {
          writeStderrLine(
            `[reconcile] session=${entry.sessionId} target=approvalMode action=dropped reason=unknown_mode mode=${actual}`,
          );
        } else if (
          actual &&
          (actual !== entry.currentApprovalMode ||
            planExecutionMode !== entry.planExecutionMode)
        ) {
          writeStderrLine(
            `[reconcile] session=${entry.sessionId} target=approvalMode action=corrected cached=${entry.currentApprovalMode ?? '<unset>'} actual=${actual}`,
          );
          publishApprovalModeChanged(
            entry,
            {
              previous: entry.currentApprovalMode ?? 'default',
              next: actual,
              persisted: false,
              planExecutionMode,
            },
            undefined,
          );
        }
      }
    } catch (err) {
      // The status read failed — drift can be neither confirmed nor
      // corrected. Keep the signal in the operator log rather than
      // emitting a bus event no client can decode: `reconciliation_failed`
      // is not a known SDK event type, so `asKnownDaemonEvent` drops it
      // and the reducer never sees it. Long-lived SSE connections that
      // never disconnect will hold their last-seen state until the next
      // successful roundtrip triggers another reconcile; reconnecting
      // clients get a fresh `session_snapshot` on attach.
      // 日本語
      // 状態の読み取りに失敗した — ずれを確認も訂正もできない。どのクライアントも解読できないバスイベントを出すのではなく、
      // 運用者ログにシグナルを残す: `reconciliation_failed` は既知の SDK イベント種別ではないので、`asKnownDaemonEvent` が捨て、
      // リデューサーには届かない。切断しない長寿命の SSE 接続は、次の成功した往復が再び整合を起こすまで最後に見た状態を保ち、
      // 再接続するクライアントはアタッチ時に新しい `session_snapshot` を受け取る。
      writeStderrLine(
        `[reconcile] session=${entry.sessionId} target=${target} action=failed error=${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } finally {
      entry[flagKey] = false;
      if (rerun) void reconcileAfterRoundtrip(entry, target);
    }
  };

  // 【補足】createSessionEntry: SessionEntry を初期値で生成し、byId とチャネルの sessionIds に登録する。
  // 新規作成（doSpawn）と復元（restore 系）の両方から呼ばれる。登録後に早期イベント（newSession 処理中に発火したもの）を
  // 新しいバスへ流し込む。
  const createSessionEntry = (
    ci: ChannelInfo,
    sessionId: string,
    workspaceCwd: string,
    events = createSessionEventBus(sessionId),
    options: {
      drainEarlyEvents?: boolean;
      lifecycleReason?: string;
      parentSessionId?: string;
      sourceType?: string;
      sourceId?: string;
      worktree?: {
        slug: string;
        path: string;
        branch: string;
        baseCommit?: string;
        baseBranch?: string;
      };
      branch?: { name: string; baseBranch: string; baseCommit?: string };
      baseCommit?: string;
    } = {},
  ): SessionEntry => {
    const childSnapshot = ci.harness.activeWork?.snapshot;
    const reportedChildHolds = childSnapshot?.sessions.get(sessionId);
    const entry: SessionEntry = {
      sessionId,
      workspaceCwd,
      effectiveCwd: workspaceCwd,
      createdAt: new Date().toISOString(),
      ...(options.parentSessionId
        ? { parentSessionId: options.parentSessionId }
        : {}),
      ...(options.sourceType ? { sourceType: options.sourceType } : {}),
      ...(options.sourceId !== undefined ? { sourceId: options.sourceId } : {}),
      ...(options.worktree ? { worktree: options.worktree } : {}),
      ...(options.branch ? { branch: options.branch } : {}),
      ...(options.baseCommit ? { baseCommit: options.baseCommit } : {}),
      channel: ci.channel,
      connection: ci.connection,
      events,
      artifacts: new SessionArtifactStore({
        sessionId,
        workspaceCwd,
        runtimeBaseDir: opts.artifactSnapshotRuntimeBaseDir,
        persistence: createSessionArtifactPersistence(ci.connection, sessionId),
        ...(opts.resolveWorktreeRoot !== undefined
          ? { worktreeRoot: opts.resolveWorktreeRoot }
          : {}),
      }),
      artifactWorkspaceCwd: workspaceCwd,
      artifactWorkspaceReady: !isReservedStandaloneSessionSourceType(
        options.sourceType,
      ),
      deferredArtifactBatches: [],
      deferredArtifactInputCount: 0,
      attachments: new SessionAttachmentStore(
        opts.sessionAttachmentsRoot,
        sessionId,
        opts.sessionAttachmentsFallbackRoot,
      ),
      recordingDegraded: false,
      closing: false,
      cwdChangeQueue: Promise.resolve(),
      cwdChangeEpoch: 0,
      promptQueue: Promise.resolve(),
      rewindTail: Promise.resolve(),
      pendingPromptCount: 0,
      cancelGeneration: 0,
      pendingAgentNotificationCount: 0,
      sideRequestCount: 0,
      ...(opts.promptLedger ? { promptLedger: opts.promptLedger } : {}),
      pendingPromptList: [],
      terminalTurnStatuses: new Map(),
      enrichedTerminalPromptIds: new Set(),
      rewindGeneration: 0,
      midTurnMessageQueue: [],
      settledMidTurnMessageIds: [],
      promotedMidTurnMessageIds: [],
      modelChangeQueue: Promise.resolve(),
      approvalModeQueue: Promise.resolve(),
      modelPublishGeneration: 0,
      approvalModePublishGeneration: 0,
      pendingPermissionIds: new Set(),
      pendingInteractions: new Map(),
      clientIds: new Map(),
      clientLastSeenAt: new Map(),
      attachCount: 0,
      attachRefs: new Map(),
      spawnOwnerWantedKill: false,
      promptActive: false,
      childHolds: reportedChildHolds ?? null,
      childHoldsAt:
        childSnapshot && reportedChildHolds !== undefined
          ? childSnapshot.receivedAt
          : null,
      activeWorkCloseInFlight: false,
      activeWorkCloseFailures: 0,
      activeWorkCloseRetryAt: null,
      retryAllowed: false,
      promptSettledAt: null,
      promptSettledCloseTimer: undefined,
      // A restore or creation already in flight when the channel missed a
      // tightening change lands under the same fence as the sessions it found.
      // 日本語: チャネルが権限を厳しくする変更を逃した時点ですでに進行中だった復元や作成は、そのチャネルにあった
      // セッションと同じ保護（fence）の下に置かれる。
      ...(ci.workspaceChangeFence !== undefined
        ? { workspaceChangeFence: ci.workspaceChangeFence }
        : {}),
    };
    if (isReservedStandaloneSessionSourceType(options.sourceType)) {
      entry.prepareArtifactWorkspace = () =>
        prepareStandaloneArtifactWorkspace(entry);
    }
    void new SessionService(entry.workspaceCwd, {
      runtimeBaseDir: opts.artifactSnapshotRuntimeBaseDir,
    }).setLastUserPromptAt(entry.sessionId, undefined);
    ci.sessionIds.add(entry.sessionId);
    byId.set(entry.sessionId, entry);
    // A legitimate owner supersedes any abandoned-restore fence on this id.
    // The fence has no TTL by design, and it silently drops session updates,
    // guardrail events, and notifications — so leaving it standing would hand
    // this session a working id that never emits anything. Restore and
    // caller-supplied spawn paths transfer ownership before their ACP call;
    // this remains a defense for routes that only learn the id from the child.
    // 日本語
    // 正当な所有者は、この ID に対する放棄済み復元の保護を上書きする。その保護は設計上 TTL を持たず、セッション更新・
    // ガードレールイベント・通知を黙って捨てるので、残したままだとこのセッションは何も発行しない「動く ID」を
    // 渡されることになる。復元と呼び出し元指定 ID の起動経路は ACP 呼び出しの前に所有権を移譲するので、これは子から
    // ID を知るだけのルートのための防御として残っている。
    ci.client.clearAbandonedRestoreFence(entry.sessionId);
    touchActivity(entry);
    telemetry.metrics?.sessionLifecycle('spawn');
    emitSessionLifecycle({
      type: 'registered',
      sessionId: entry.sessionId,
      workspaceCwd: entry.workspaceCwd,
      reason: options.lifecycleReason ?? 'spawn',
    });
    if (options.drainEarlyEvents !== false) {
      // Drain any guardrail events that fired during this session's
      // `newSession` handler (before this entry registered) onto the
      // freshly-created EventBus. Idempotent on unknown sessionIds.
      // 日本語: このセッションの `newSession` ハンドラー中（このエントリの登録前）に発火したガードレールイベントを、
      // 新しく作った EventBus へ流し込む。未知の sessionId に対しては冪等（何もしない）。
      ci.client.drainEarlyEvents(entry.sessionId, entry);
    }
    return entry;
  };

  // 【補足】persistSessionSource: セッションの生成元（sourceType/sourceId）を子のトランスクリプトへ永続化する。
  // 成功したかを boolean で返し、失敗しても例外は投げない（ベストエフォート）。
  async function persistSessionSource(
    entry: SessionEntry,
    daemonOwnedStandaloneCreation = false,
  ): Promise<boolean> {
    let reason = 'unknown';
    try {
      const sourceResult = await raceLongLived(
        withTimeout(
          entry.connection.extMethod(SERVE_CONTROL_EXT_METHODS.sessionSource, {
            sessionId: entry.sessionId,
            sourceType: entry.sourceType,
            ...(entry.sourceId !== undefined
              ? { sourceId: entry.sourceId }
              : {}),
            ...(daemonOwnedStandaloneCreation
              ? { [DAEMON_OWNED_STANDALONE_CREATION_KEY]: true }
              : {}),
          }),
          initTimeoutMs,
          'sessionSource',
        ),
        getTransportClosedReject(entry),
      );
      const acknowledgement = sourceResult as
        | { persisted?: unknown; reason?: unknown }
        | undefined;
      if (acknowledgement?.persisted === true) return true;
      reason =
        acknowledgement?.persisted !== false
          ? 'invalid_ack'
          : acknowledgement.reason === undefined
            ? 'negative_ack'
            : acknowledgement.reason === 'recording_unavailable' ||
                acknowledgement.reason === 'write_not_confirmed'
              ? acknowledgement.reason
              : 'unknown';
    } catch (err) {
      reason =
        err instanceof BridgeTimeoutError
          ? 'rpc_timeout'
          : err instanceof BridgeChannelClosedError
            ? 'transport_closed'
            : 'rpc_rejected';
    }
    const message = `qwen serve: source_persistence_failed sessionId=${entry.sessionId} reason=${reason} sourcePersisted=false`;
    try {
      opts.onDiagnosticLine?.(message, 'warn');
    } catch {
      /* Best effort. （訳: ベストエフォート） */
    }
    try {
      writeStderrLine(message);
    } catch {
      /* Best effort. （訳: ベストエフォート） */
    }
    return false;
  }

  async function applyRestoreSourceIfMissing(
    entry: SessionEntry,
    req: BridgeRestoreSessionRequest,
  ): Promise<boolean | undefined> {
    if (entry.sourceType !== undefined || req.sourceType === undefined) {
      return undefined;
    }
    entry.sourceType = req.sourceType;
    if (req.sourceId !== undefined) {
      entry.sourceId = req.sourceId;
    } else {
      delete entry.sourceId;
    }
    markSessionCatalogChanged();
    return await persistSessionSource(entry);
  }

  const prepareStandaloneArtifactWorkspace = async (
    entry: SessionEntry,
  ): Promise<void> => {
    if (!entry.artifactWorkspaceReady) {
      throw standaloneWorkingDirectoryMissingError();
    }
    if (entry.artifactWorkspacePreparation) {
      return entry.artifactWorkspacePreparation;
    }
    const owner = channelInfoForEntry(entry);
    if (!owner) throw standaloneWorkingDirectoryMissingError();
    const preparation = (async () => {
      const pending = entry.pendingArtifactRestore;
      if (pending) {
        delete entry.pendingArtifactRestore;
        try {
          await owner.client.ingestSessionUpdateArtifactsReady(
            entry,
            pending.replayUpdates,
          );
        } catch (error) {
          entry.pendingArtifactRestore = pending;
          throw error;
        }
      }
      await owner.client.drainDeferredSessionArtifacts(entry);
    })();
    entry.artifactWorkspacePreparation = preparation;
    try {
      await preparation;
    } finally {
      if (entry.artifactWorkspacePreparation === preparation) {
        entry.artifactWorkspacePreparation = undefined;
      }
    }
  };

  const publishArtifactChanges = (
    entry: SessionEntry,
    changes: SessionArtifactChange[],
    originatorClientId?: string,
  ): void => {
    for (const change of changes) {
      entry.events.publish({
        type: 'artifact_changed',
        data: { sessionId: entry.sessionId, change },
        ...(originatorClientId ? { originatorClientId } : {}),
      });
    }
  };

  const artifactReseedChanges = (
    before: readonly DaemonSessionArtifact[],
    after: readonly DaemonSessionArtifact[],
  ): SessionArtifactChange[] => {
    const beforeById = new Map(
      before.map((artifact) => [artifact.id, artifact]),
    );
    const afterById = new Map(after.map((artifact) => [artifact.id, artifact]));
    const changes: SessionArtifactChange[] = [];
    for (const artifact of before) {
      if (!afterById.has(artifact.id)) {
        changes.push({
          action: 'removed',
          artifactId: artifact.id,
          artifact,
          reason: 'eviction',
        });
      }
    }
    for (const artifact of after) {
      const previous = beforeById.get(artifact.id);
      if (!previous) {
        changes.push({
          action: 'created',
          artifactId: artifact.id,
          artifact,
        });
        continue;
      }
      if (!publicArtifactsEqual(previous, artifact)) {
        changes.push({
          action: 'updated',
          artifactId: artifact.id,
          artifact,
        });
      }
    }
    return changes;
  };

  const makeClientArtifactInput = (
    artifact: SessionArtifactInput,
    clientId: string | undefined,
  ): SessionArtifactInput => {
    const input: SessionArtifactInput = {
      title: artifact.title,
      kind: artifact.kind,
      storage: artifact.storage,
      description: artifact.description,
      workspacePath: artifact.workspacePath,
      managedId: artifact.managedId,
      url: artifact.url,
      mimeType: artifact.mimeType,
      sizeBytes: artifact.sizeBytes,
      metadata: artifact.metadata,
      retention: artifact.retention,
      clientRetained: artifact.clientRetained,
      source: 'client',
    };
    if (clientId) {
      input.clientId = clientId;
    }
    return input;
  };

  function createSessionArtifactPersistence(
    connection: ClientSideConnection,
    sessionId: string,
  ) {
    return {
      recordEvent: async (payload: unknown): Promise<void> => {
        await connection.extMethod(
          SERVE_CONTROL_EXT_METHODS.sessionArtifactsPersist,
          {
            sessionId,
            kind: 'event',
            payload,
          },
        );
      },
      recordSnapshot: async (payload: unknown): Promise<void> => {
        await connection.extMethod(
          SERVE_CONTROL_EXT_METHODS.sessionArtifactsPersist,
          {
            sessionId,
            kind: 'snapshot',
            payload,
          },
        );
      },
    };
  }

  const parseGeneratedUiStatus = (
    value: unknown,
  ): BridgeSession['generatedUi'] => {
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      !('version' in value) ||
      value.version !== 1 ||
      !('enabled' in value) ||
      typeof value.enabled !== 'boolean'
    )
      return undefined;
    const status: NonNullable<BridgeSession['generatedUi']> = {
      version: 1,
      enabled: value.enabled,
    };
    const reason = 'reason' in value ? value.reason : undefined;
    if (
      reason === 'setting-disabled' ||
      reason === 'unsupported-client' ||
      reason === 'unsupported-runtime' ||
      reason === 'workspace-untrusted' ||
      reason === 'provider-conflict' ||
      reason === 'assets-missing' ||
      reason === 'policy-disabled'
    )
      status.reason = reason;
    return status;
  };

  const setGeneratedUiStatus = (
    entry: SessionEntry,
    status: BridgeSession['generatedUi'],
  ): void => {
    entry.generatedUi = status;
    if (!entry.restoreState) return;
    const { generatedUi: _previous, ...meta } = entry.restoreState._meta ?? {};
    entry.restoreState = {
      ...entry.restoreState,
      _meta: { ...meta, ...(status ? { generatedUi: status } : {}) },
    };
  };

  const refreshGeneratedUiStatus = async (
    entry: SessionEntry,
  ): Promise<void> => {
    if (!entry.generatedUiReceiptKnown) return;
    const generation = (entry.generatedUiRefreshGeneration ?? 0) + 1;
    entry.generatedUiRefreshGeneration = generation;
    setGeneratedUiStatus(entry, undefined);
    try {
      const response = await requestSessionStatus<ServeSessionContextStatus>(
        entry.sessionId,
        SERVE_STATUS_EXT_METHODS.sessionContext,
        {},
        Math.min(initTimeoutMs, 5_000),
      );
      if (
        byId.get(entry.sessionId) !== entry ||
        entry.generatedUiRefreshGeneration !== generation ||
        response?.v !== STATUS_SCHEMA_VERSION ||
        response.sessionId !== entry.sessionId
      )
        return;
      const meta = response.state?.['_meta'];
      const status = parseGeneratedUiStatus(
        meta && typeof meta === 'object' && 'generatedUi' in meta
          ? meta.generatedUi
          : undefined,
      );
      setGeneratedUiStatus(entry, status);
    } catch {
      // Missing status support cannot revive the last enabled receipt. （訳: 状態取得のサポートが無いことは、最後の有効な受領記録を復活させない）
    }
  };

  // A5: seed the snapshot caches from the agent's session-create response
  // (`newSession` / `loadSession` / `resumeSession` all return `models` +
  // `modes`). Without this the caches stay unset until the first change, so a
  // cold `?snapshot=1` attach to a session that never switched would return
  // `{ currentModelId: null, currentApprovalMode: null }` and the SDK reducer's
  // `!= null` guard would leave the client unseeded — defeating A5's primary
  // (initial-attach) use case. The agent's `currentModelId` is already the
  // advertised selector (legacy or opaque), matching what
  // `reconcileAfterRoundtrip` reads back, so seeding it keeps the comparison
  // format-stable. Mode ids pass the same `KNOWN_APPROVAL_MODES` backstop the
  // demux/reconcile paths use.
  // 日本語
  // A5: エージェントのセッション作成応答（`newSession` / `loadSession` / `resumeSession` はいずれも `models` + `modes` を返す）
  // からスナップショットのキャッシュを初期化する。これが無いと最初の変更までキャッシュは未設定のままで、一度も切り替えて
  // いないセッションへのコールドな `?snapshot=1` アタッチは `{ currentModelId: null, currentApprovalMode: null }` を返し、
  // SDK リデューサーの `!= null` ガードがクライアントを未初期化のままにしてしまう — A5 の主目的（初回アタッチ）が台無しになる。
  // エージェントの `currentModelId` はすでに公開済みのセレクター（旧来形式または不透明）で、`reconcileAfterRoundtrip` が読み戻す
  // ものと一致するので、これで初期化すれば比較の形式が安定する。モード ID は振り分け/整合経路と同じ
  // `KNOWN_APPROVAL_MODES` の最終防衛を通す。
  const seedSnapshotCaches = (
    entry: SessionEntry,
    resp: {
      _meta?: Record<string, unknown> | null;
      models?: { currentModelId?: unknown } | null;
      modes?: {
        currentModeId?: unknown;
        _meta?: Record<string, unknown> | null;
      } | null;
    },
  ): void => {
    const generatedUi = parseGeneratedUiStatus(resp._meta?.['generatedUi']);
    if (generatedUi) {
      entry.generatedUiReceiptKnown = true;
      entry.generatedUi = generatedUi;
    }
    const model = resp.models?.currentModelId;
    if (typeof model === 'string' && model.length > 0) {
      entry.currentModelId = model;
    } else if (model != null) {
      writeStderrLine(
        `[seed] session=${entry.sessionId} target=model action=dropped value=${JSON.stringify(model)} reason=invalid_type`,
      );
    }
    const mode = resp.modes?.currentModeId;
    if (typeof mode === 'string' && KNOWN_APPROVAL_MODES.has(mode)) {
      entry.currentApprovalMode = mode;
      const selected = resp.modes?._meta?.['planExecutionMode'];
      entry.planExecutionMode =
        mode === 'plan' &&
        typeof selected === 'string' &&
        selected !== 'plan' &&
        KNOWN_APPROVAL_MODES.has(selected)
          ? selected
          : undefined;
    } else if (mode != null) {
      writeStderrLine(
        `[seed] session=${entry.sessionId} target=approvalMode action=dropped value=${JSON.stringify(mode)} reason=${typeof mode !== 'string' ? 'invalid_type' : 'unknown_mode'}`,
      );
    }
  };

  const isAcpSessionResourceNotFound = (
    err: unknown,
    sessionId: string,
  ): boolean => {
    if (!err || typeof err !== 'object') return false;
    const maybe = err as {
      code?: unknown;
      data?: unknown;
      message?: unknown;
    };
    if (maybe.code !== -32002) return false;
    const expectedUri = `session:${sessionId}`;
    if (
      maybe.data &&
      typeof maybe.data === 'object' &&
      (maybe.data as { uri?: unknown }).uri === expectedUri
    ) {
      return true;
    }
    // Fallback for ACP servers that omit `data.uri` and embed the
    // URI in the human-readable message. Use exact equality on the
    // canonical "Resource not found: <uri>" form rather than
    // `includes(expectedUri)` — a substring match would cause a
    // sessionId of `"a"` to falsely match a message containing
    // `"session:abc"`.
    // 日本語
    // `data.uri` を省き、人間向けのメッセージに URI を埋め込む ACP サーバー向けのフォールバック。`includes(expectedUri)` ではなく
    // 正規形 "Resource not found: <uri>" との完全一致を使う — 部分一致だと、sessionId `"a"` が `"session:abc"` を含む
    // メッセージに誤って一致してしまう。
    return (
      typeof maybe.message === 'string' &&
      maybe.message === `Resource not found: ${expectedUri}`
    );
  };

  // 【補足】replayFieldsFor: SSE 再接続やアタッチ応答に含める「リプレイ用フィールド」（直近イベントのスナップショット、
  // lastEventId、epoch など）をエントリのイベントバスから組み立てる。refreshedReplayFieldsFor はこれに永続化
  // トランスクリプトの上限付きページを組み合わせた版。
  const replayFieldsFor = (
    entry: Pick<
      SessionEntry,
      | 'events'
      | 'restoreReplayPartial'
      | 'restoreReplayError'
      | 'restoreHistoryHasMore'
      | 'restoreHistoryAnchorRecordId'
      | 'activePromptId'
    >,
    action: 'load' | 'resume',
    liveReplayMode: 'full' | 'summary' = 'full',
  ): Pick<
    BridgeRestoredSession,
    | 'compactedReplay'
    | 'liveJournal'
    | 'lifecycleReplay'
    | 'lifecycleReplayIncomplete'
    | 'lastEventId'
    | 'eventEpoch'
    | 'replayProjectionWatermark'
    | 'replayDegraded'
    | 'partial'
    | 'replayError'
    | 'historyHasMore'
    | 'historyAnchorRecordId'
  > => {
    const replayStatus =
      action === 'load' && entry.restoreReplayPartial === true
        ? {
            partial: true as const,
            ...(typeof entry.restoreReplayError === 'string'
              ? { replayError: entry.restoreReplayError }
              : {}),
          }
        : {};
    // Clients seed their reconnect cursor from `lastEventId`; the epoch
    // token must travel with it so a daemon restart between this response
    // and the first subscribe is detected (stale cursor + dead epoch).
    // 日本語: クライアントは `lastEventId` から再接続カーソルを初期化する。この応答から最初の subscribe までの間の
    // デーモン再起動を検出できる（古いカーソル + 死んだ epoch）よう、epoch トークンも一緒に運ぶ必要がある。
    const eventEpoch = entry.events.epoch;
    const snapshot = entry.events.snapshotReplay(liveReplayMode);
    if (!snapshot) {
      return {
        lastEventId: entry.events.lastEventId,
        eventEpoch,
        ...replayStatus,
        ...(action === 'load' &&
        entry.restoreHistoryAnchorRecordId !== undefined
          ? { historyAnchorRecordId: entry.restoreHistoryAnchorRecordId }
          : {}),
      };
    }
    if (action === 'load') {
      const liveJournal = snapshot.liveJournal.map((event) => {
        if (
          !entry.activePromptId ||
          event.type !== 'history_truncated' ||
          !event.data ||
          typeof event.data !== 'object' ||
          (event.data as { scope?: unknown }).scope !== 'live_journal'
        ) {
          return event;
        }
        return { ...event, promptId: entry.activePromptId };
      });
      return {
        compactedReplay: snapshot.compactedTurns,
        liveJournal,
        lastEventId: snapshot.lastEventId,
        eventEpoch,
        ...replayStatus,
        ...(snapshot.replayProjectionWatermark !== undefined
          ? { replayProjectionWatermark: snapshot.replayProjectionWatermark }
          : {}),
        ...(snapshot.degraded ? { replayDegraded: true } : {}),
        ...(entry.restoreHistoryHasMore === true
          ? { historyHasMore: true }
          : {}),
        ...(entry.restoreHistoryAnchorRecordId !== undefined
          ? { historyAnchorRecordId: entry.restoreHistoryAnchorRecordId }
          : {}),
      };
    }
    return { lastEventId: snapshot.lastEventId, eventEpoch, ...replayStatus };
  };

  const restoredArtifactSnapshotFromState = (
    state: BridgeSessionState,
  ): RebuiltSessionArtifactSnapshot | undefined => {
    const candidate = state.artifactSnapshot;
    const warnings: string[] = [];
    const snapshot = normalizeSnapshotPayload(candidate, warnings);
    if (!snapshot) return undefined;
    const snapshotWarnings =
      isRecord(candidate) && Array.isArray(candidate['warnings'])
        ? candidate['warnings']
            .filter(
              (warning): warning is string =>
                typeof warning === 'string' && warning.length <= 1000,
            )
            .slice(-500)
        : [];
    return {
      v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
      sessionId: snapshot.sessionId,
      sequence: snapshot.sequence,
      artifacts: snapshot.artifacts,
      ...(snapshot.markerArtifacts
        ? { markerArtifacts: snapshot.markerArtifacts }
        : {}),
      tombstonedIds: snapshot.tombstonedIds ?? [],
      stickyEphemeralIds: snapshot.stickyEphemeralIds ?? [],
      warnings: [...warnings, ...snapshotWarnings],
    };
  };

  const artifactSnapshotUnavailableReason = (
    state: BridgeSessionState,
  ): string | undefined => {
    const reason = state.artifactSnapshotUnavailable;
    return typeof reason === 'string' && reason ? reason : undefined;
  };

  const publicRestoreState = (
    state: BridgeSessionState,
  ): BridgeSessionState => {
    const {
      artifactSnapshot: _artifactSnapshot,
      artifactSnapshotUnavailable: _artifactSnapshotUnavailable,
      ...publicState
    } = state;
    return publicState;
  };

  async function withSessionReadControl<T>(
    sessionId: string,
    fn: (ci: ChannelInfo) => Promise<T>,
  ): Promise<T> {
    const entry = byId.get(sessionId);
    if (!entry) return withEnsuredWorkspaceControl(fn);
    const ci = assertLivePromptEntry(sessionId, entry);
    return harness.withWorkspaceControl(ci.harness, () => fn(ci));
  }

  async function requestSessionTranscriptPage(
    req: BridgeSessionTranscriptPageRequest,
  ): Promise<BridgeSessionTranscriptPage> {
    try {
      const response = await withSessionReadControl(req.sessionId, (info) =>
        withTimeout(
          raceLongLived(
            info.connection.extMethod(
              SERVE_STATUS_EXT_METHODS.sessionTranscript,
              { ...req, cwd: boundWorkspace },
            ),
            getChannelClosedReject(info),
          ),
          Math.max(initTimeoutMs, SESSION_TRANSCRIPT_TIMEOUT_MS),
          SERVE_STATUS_EXT_METHODS.sessionTranscript,
        ),
      );
      return response as unknown as BridgeSessionTranscriptPage;
    } catch (err) {
      if (isAcpSessionResourceNotFound(err, req.sessionId)) {
        throw new SessionNotFoundError(req.sessionId);
      }
      throw err;
    }
  }

  async function requestSessionTurnIndexPage(
    req: BridgeSessionTurnIndexPageRequest,
  ): Promise<BridgeSessionTurnIndexPage> {
    try {
      const response = await withSessionReadControl(req.sessionId, (info) =>
        withTimeout(
          raceLongLived(
            info.connection.extMethod(
              SERVE_STATUS_EXT_METHODS.sessionTurnIndex,
              { ...req, cwd: boundWorkspace },
            ),
            getChannelClosedReject(info),
          ),
          Math.max(initTimeoutMs, SESSION_TRANSCRIPT_TIMEOUT_MS),
          SERVE_STATUS_EXT_METHODS.sessionTurnIndex,
        ),
      );
      return response as unknown as BridgeSessionTurnIndexPage;
    } catch (err) {
      if (isAcpSessionResourceNotFound(err, req.sessionId)) {
        throw new SessionNotFoundError(req.sessionId);
      }
      throw err;
    }
  }

  async function refreshedReplayFieldsFor(
    entry: SessionEntry,
    historyPageSize: number,
    liveReplayMode: 'full' | 'summary',
  ): Promise<ReturnType<typeof replayFieldsFor>> {
    // Active turns need the live journal; persisted pages cannot replace it.
    // A pending permission/question lives only in the in-memory journal — it
    // is never persisted to the chat transcript — and the turns that park on
    // one without an RPC prompt (Goal and background-notification turns)
    // never flip promptActive, so the !promptActive check below does not
    // cover them. Serving the persisted page with an empty liveJournal here
    // would strand the interaction: the session summary still advertises it
    // (input-needed badge) while the re-opening client receives nothing to
    // answer.
    // 日本語
    // アクティブなターンにはライブジャーナルが必要で、永続化ページでは代替できない。保留中の権限要求/質問はメモリ上の
    // ジャーナルにしか無く — チャットのトランスクリプトには決して永続化されない — RPC プロンプト無しでそれに待機する
    // ターン（Goal とバックグラウンド通知のターン）は promptActive を立てないので、下の !promptActive チェックでは
    // カバーされない。ここで空の liveJournal と共に永続化ページを返すと、その対話が取り残される: セッション要約は
    // まだそれを広告する（入力待ちバッジ）のに、開き直したクライアントは答えるものを何も受け取らない。
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const lastEventId = entry.events.lastEventId;
        const eventEpoch = entry.events.epoch;
        const projectionWatermark = entry.events.replayProjectionWatermark;
        const seenCursors = new Set<string>();
        let emptyPageCount = 0;
        let cursor: string | undefined;
        let page: BridgeSessionTranscriptPage;
        do {
          // Check before every read, including empty-page traversal and a
          // retry after activity started while the previous read was pending.
          // 日本語: 空ページの走査や、前の読み取り中に活動が始まった後の再試行も含め、すべての読み取りの前に確認する。
          if (
            entry.promptActive ||
            entry.goalTurnActive === true ||
            entry.backgroundTurn ||
            entry.pendingInteractions.size > 0
          ) {
            return replayFieldsFor(entry, 'load', liveReplayMode);
          }
          page = await requestSessionTranscriptPage({
            sessionId: entry.sessionId,
            ...(cursor ? { cursor } : { direction: 'backward' }),
            limit: historyPageSize,
          });
          const nextCursor = page.nextCursor;
          if (
            page.events.length === 0 &&
            page.hasMore &&
            (nextCursor === undefined || seenCursors.has(nextCursor))
          ) {
            throw new Error('Transcript cursor did not advance');
          }
          if (
            page.events.length === 0 &&
            page.hasMore &&
            ++emptyPageCount >= MAX_EMPTY_TRANSCRIPT_PAGES
          ) {
            throw new Error('Transcript empty-page limit exceeded');
          }
          cursor = nextCursor;
          if (cursor !== undefined) seenCursors.add(cursor);
        } while (
          page.events.length === 0 &&
          page.hasMore &&
          cursor !== undefined &&
          page.partial !== true &&
          page.replayError === undefined
        );
        if (
          byId.get(entry.sessionId) === entry &&
          !entry.promptActive &&
          !entry.goalTurnActive &&
          !entry.backgroundTurn &&
          entry.events.epoch === eventEpoch &&
          entry.events.lastEventId === lastEventId &&
          entry.events.replayProjectionWatermark === projectionWatermark
        ) {
          const lifecycleSnapshot = entry.events.snapshotReplay();
          let compactedReplay = withCompactedModLogs(
            page.events,
            lifecycleSnapshot?.compactedTurns ?? [],
          );
          const turnErrorEvent = entry.turnErrorEvent;
          if (turnErrorEvent) {
            // Append only while no newer turn content was journaled after
            // the in-memory terminal: automatic turns (cron/background
            // notification) run without clearing entry.turnError, and
            // re-appending the stale error after their newer content would
            // misplace it in the refreshed transcript. Bookkeeping events
            // carry no turn content and must not defeat the append; a
            // newer turn terminal clears turnErrorEvent at broadcast. The
            // journal holds exactly the events published since the last
            // turn boundary (the terminal itself folds into the replay
            // window), so no history scan is needed.
            // 日本語
            // メモリ上の終端以降に新しいターン内容がジャーナルに記録されていない間だけ追記する: 自動ターン（cron/バックグラウンド通知）は
            // entry.turnError をクリアせずに実行され、その新しい内容の後ろに古いエラーを再追記すると、リフレッシュしたトランスクリプト内で
            // 位置がずれてしまう。記録用イベントはターン内容を持たないので追記を阻止してはならない。新しいターンの終端はブロードキャスト時に
            // turnErrorEvent をクリアする。ジャーナルには最後のターン境界以降に発行されたイベントだけがある（終端自体はリプレイ窓に
            // 畳み込まれる）ので、履歴の走査は不要。
            const journal = lifecycleSnapshot?.liveJournal ?? [];
            const hasNewerTurnContent = journal.some(
              isRefreshAppendTurnContent,
            );
            if (!hasNewerTurnContent) {
              compactedReplay = [...compactedReplay, turnErrorEvent];
            }
          }
          const liveJournal = (
            liveReplayMode === 'summary'
              ? entry.events.liveJournalSnapshot('summary')
              : lifecycleSnapshot?.liveJournal
          )?.filter((event) => event.type === 'mod_log');
          const lifecycleReplay: BridgeEvent[] = [];
          let lifecycleReplayIncomplete =
            lifecycleSnapshot === undefined ||
            lifecycleSnapshot.degraded === true;
          if (lifecycleSnapshot) {
            for (const event of [
              ...lifecycleSnapshot.compactedTurns,
              ...lifecycleSnapshot.liveJournal,
            ]) {
              if (event.type === 'history_truncated')
                lifecycleReplayIncomplete = true;
              if (event.type !== 'session_update' || !isRecord(event.data))
                continue;
              const update = isRecord(event.data['update'])
                ? event.data['update']
                : event.data;
              const meta = update['_meta'];
              if (!isRecord(meta)) continue;
              if (
                !isRecord(meta['executionLifecycle']) &&
                !isRecord(meta['toolLifecycle']) &&
                !isRecord(meta['hookLifecycle'])
              )
                continue;
              lifecycleReplay.push({
                v: 1,
                type: 'session_update',
                ...(event.id !== undefined ? { id: event.id } : {}),
                data: {
                  _meta: {
                    ...(isRecord(meta['executionLifecycle'])
                      ? { executionLifecycle: meta['executionLifecycle'] }
                      : {}),
                    ...(isRecord(meta['hookLifecycle'])
                      ? { hookLifecycle: meta['hookLifecycle'] }
                      : {}),
                    ...(isRecord(meta['toolLifecycle'])
                      ? { toolLifecycle: meta['toolLifecycle'] }
                      : {}),
                  },
                },
              });
            }
          }
          if (lifecycleReplay.length > 1024) {
            lifecycleReplay.splice(0, lifecycleReplay.length - 1024);
            lifecycleReplayIncomplete = true;
          }
          return {
            compactedReplay,
            liveJournal: liveJournal ?? [],
            lifecycleReplay,
            lifecycleReplayIncomplete,
            lastEventId,
            eventEpoch,
            ...(page.partial === true ? { partial: true as const } : {}),
            ...(page.replayError !== undefined
              ? { replayError: page.replayError }
              : {}),
            ...(page.hasMore ? { historyHasMore: true as const } : {}),
          };
        }
        // Not transient: only a human answer, a cancel or a timeout clears
        // a pending interaction, so a re-fetched page cannot contain it
        // either. Keep retrying only the genuinely transient terms.
        // 日本語: 一時的なものではない: 保留中の対話をクリアするのは人間の回答・キャンセル・タイムアウトだけなので、取り直した
        // ページにもそれは含まれない。本当に一時的な条件だけ再試行を続ける。
        if (entry.pendingInteractions.size > 0) break;
      } catch {
        // A failed bounded read (missing/unreadable persisted transcript or a
        // workspace timeout) must not tear down a healthy live session; fall
        // back to the in-memory replay instead of surfacing a terminal error.
        // 日本語: 上限付きの読み取りの失敗（永続化トランスクリプトが無い/読めない、ワークスペースのタイムアウト）で健全な
        // ライブセッションを破棄してはならない。終端エラーを表に出さず、メモリ上のリプレイにフォールバックする。
        break;
      }
    }
    return replayFieldsFor(entry, 'load', liveReplayMode);
  }

  /**
   * Read a `qwen.session.recordId` off a transcript-page event. Unlike
   * `replayRecordId` (which only handles the eventBus-wrapped
   * `data.update._meta` shape), persisted-transcript events carry the
   * ACP update flat under `data` with `_meta` at `data._meta`, so this
   * accepts both shapes.
   *
   * 日本語
   * トランスクリプトページのイベントから `qwen.session.recordId` を読む。`replayRecordId`（eventBus でラップされた
   * `data.update._meta` の形だけを扱う）と違い、永続化トランスクリプトのイベントは ACP の更新を `data` 直下に平らに持ち
   * `_meta` は `data._meta` にあるので、両方の形を受け付ける。
   */
  function transcriptEventRecordId(event: BridgeEvent): string | undefined {
    if (event.type !== 'session_update') return undefined;
    const data = event.data;
    if (!data || typeof data !== 'object' || Array.isArray(data))
      return undefined;
    const rec = data as Record<string, unknown>;
    const update = rec['update'];
    const meta =
      update && typeof update === 'object' && !Array.isArray(update)
        ? (update as Record<string, unknown>)['_meta']
        : rec['_meta'];
    if (!meta || typeof meta !== 'object' || Array.isArray(meta))
      return undefined;
    const recordId = (meta as Record<string, unknown>)['qwen.session.recordId'];
    return typeof recordId === 'string' ? recordId : undefined;
  }

  // 【補足】withCompactedModLogs: 圧縮（compaction）で畳み込まれたターンに含まれていた mod_log イベントを、
  // 永続化ページのイベント列の適切な位置（ユーザー記録の開始位置）に差し戻す。
  function withCompactedModLogs(
    pageEvents: BridgeEvent[],
    compactedTurns: readonly BridgeEvent[],
  ): BridgeEvent[] {
    const logs = compactedTurns.filter((event) => event.type === 'mod_log');
    if (logs.length === 0) return pageEvents;

    const timestamps: number[] = [];
    for (const log of logs) {
      const timestamp = log._meta?.['serverTimestamp'];
      if (
        typeof timestamp !== 'number' ||
        !Number.isFinite(timestamp) ||
        timestamp < (timestamps.at(-1) ?? -Infinity)
      ) {
        return pageEvents.concat(logs);
      }
      timestamps.push(timestamp);
    }

    // Anchor to the start of each persisted main user record. A wall-clock
    // timestamp alone can't place logs within a multi-frame reply safely.
    // 日本語: 永続化された各メインのユーザー記録の開始位置に固定する。壁時計のタイムスタンプだけでは、
    // 複数フレームにまたがる返信の中にログを安全に配置できない。
    const result: BridgeEvent[] = [];
    let recordId: string | undefined;
    let recordStart = 0;
    let pageIndex = 0;
    let logIndex = 0;
    let lastPromptTimestamp = -Infinity;
    for (const [index, event] of pageEvents.entries()) {
      const id = transcriptEventRecordId(event);
      if (id !== recordId) {
        recordId = id;
        recordStart = index;
      }
      const update = event.data;
      if (
        id === undefined ||
        recordStart < pageIndex ||
        !isRecord(update) ||
        update['sessionUpdate'] !== 'user_message_chunk' ||
        !isRecord(update['_meta']) ||
        update['_meta']['source'] !== undefined ||
        update['_meta']['qwenAgentMessage'] !== undefined
      ) {
        continue;
      }
      const rawTimestamp = update['timestamp'];
      const timestamp =
        typeof rawTimestamp === 'string'
          ? Date.parse(rawTimestamp)
          : rawTimestamp;
      if (
        typeof timestamp !== 'number' ||
        !Number.isFinite(timestamp) ||
        timestamp <= lastPromptTimestamp
      ) {
        return pageEvents.concat(logs);
      }
      lastPromptTimestamp = timestamp;
      for (; pageIndex < recordStart; pageIndex++) {
        result.push(pageEvents[pageIndex]!);
      }
      while (logIndex < logs.length && timestamps[logIndex]! < timestamp) {
        result.push(logs[logIndex++]!);
      }
      pageIndex = recordStart + 1;
      result.push(pageEvents[recordStart]!);
    }
    return result.concat(pageEvents.slice(pageIndex), logs.slice(logIndex));
  }

  /**
   * Backfill a pagination anchor when the replay snapshot carries a
   * `history_truncated` marker with no `recordId`.
   *
   * Live sessions whose in-flight turn pushed the journal past its cap
   * before any turn boundary fired have no recordId-bearing
   * `session_update` in the retained window — `qwen.session.recordId`
   * is only stamped during replay of the persisted transcript
   * (HistoryReplayer), never on the live event stream — so the
   * compaction engine's marker ships without an anchor and the client
   * has no `beforeRecordId` to page backward with. Read the oldest
   * recordId from the last persisted transcript page and return it so
   * the client can still recover the dropped history. The oldest anchor
   * is deliberately conservative: it cannot re-fetch records the client
   * already displays, at the cost of leaving records newer than the
   * anchor in the same page unreachable via backward pagination.
   * Best-effort: any failure
   * (missing transcript, workspace timeout, no recordId in the page)
   * yields `undefined` and the caller simply omits the field.
   *
   * 日本語
   * リプレイのスナップショットが `recordId` 無しの `history_truncated` マーカーを持つ場合に、ページネーションの起点
   * （anchor）を補完する。
   *
   * 進行中のターンがターン境界の前にジャーナルを上限超えまで押し上げたライブセッションでは、保持された窓に recordId 付きの
   * `session_update` が無い — `qwen.session.recordId` は永続化トランスクリプトのリプレイ時（HistoryReplayer）にだけ付けられ、
   * ライブのイベントストリームには決して付かない — ので、圧縮エンジンのマーカーは起点無しで送られ、クライアントは後方へ
   * ページングするための `beforeRecordId` を持たない。最後の永続化トランスクリプトページから最も古い recordId を読んで返し、
   * クライアントが落ちた履歴を回復できるようにする。最も古い起点は意図的に保守的: クライアントがすでに表示している記録を
   * 取り直すことは無いが、その代わり同じページ内で起点より新しい記録は後方ページングでは到達できなくなる。
   * ベストエフォート: 失敗（トランスクリプトが無い、ワークスペースのタイムアウト、ページに recordId が無い）はすべて
   * `undefined` になり、呼び出し元は単にそのフィールドを省く。
   */
  async function resolveHistoryAnchorRecordId(
    entry: SessionEntry,
    replayFields: Pick<
      BridgeRestoredSession,
      'compactedReplay' | 'liveJournal'
    >,
  ): Promise<string | undefined> {
    const events = [
      ...(replayFields.compactedReplay ?? []),
      ...(replayFields.liveJournal ?? []),
    ];
    const hasMarker = events.some((e) => e.type === 'history_truncated');
    if (!hasMarker) return undefined;
    // A marker that already carries a recordId (or a retained
    // session_update that does) needs no backfill — the client can
    // anchor on it directly. `transcriptEventRecordId` reads both the
    // eventBus-wrapped (`data.update._meta`) and the flat persisted
    // (`data._meta`) shapes so this holds for the in-memory snapshot
    // and the refreshed persisted page alike.
    // 日本語
    // すでに recordId を持つマーカー（または recordId を持つ保持済みの session_update）には補完が不要 — クライアントは
    // それを直接起点にできる。`transcriptEventRecordId` は eventBus ラップ形（`data.update._meta`）と平らな永続化形
    // （`data._meta`）の両方を読むので、これはメモリ上のスナップショットにもリフレッシュした永続化ページにも成り立つ。
    const hasRecordId = events.some(
      (e) =>
        transcriptEventRecordId(e) !== undefined ||
        (e.type === 'history_truncated' &&
          isRecord(e.data) &&
          typeof e.data['recordId'] === 'string'),
    );
    if (hasRecordId) return undefined;
    try {
      const page = await requestSessionTranscriptPage({
        sessionId: entry.sessionId,
        direction: 'backward',
        limit: 50,
      });
      // The backward page is chronological ascending; the first recordId
      // we hit is the oldest in the last page — a conservative anchor
      // that cannot re-fetch displayed records.
      // 日本語: 後方ページは時系列昇順なので、最初に見つかる recordId が最後のページで最も古いもの — 表示済みの記録を
      // 取り直さない保守的な起点。
      for (const event of page.events) {
        const recordId = transcriptEventRecordId(event);
        if (recordId !== undefined) return recordId;
      }
    } catch {
      // Best-effort: a failed read must not break session load. （訳: ベストエフォート: 読み取り失敗でセッションのロードを壊してはならない）
    }
    return undefined;
  }

  const sendTrackedPrompt: {
    fn: AcpSessionBridge['sendPrompt'] | undefined;
  } = { fn: undefined };

  // Fire-and-forget restore prompt for a session whose transcript ends on an
  // unanswered ask_user_question. Returns true only when the prompt was
  // admitted synchronously. Best-effort: admission failures (sendPrompt
  // throws synchronously by contract) and async failures are logged, never
  // propagated — a successful load/resume must not error over a side effect.
  // 日本語
  // 未回答の ask_user_question でトランスクリプトが終わっているセッションに対し、復元用プロンプトを投げっぱなしで発火する。
  // プロンプトが同期的に受理された場合だけ true を返す。ベストエフォート: 受理の失敗（sendPrompt は契約上同期的に例外を
  // 投げる）と非同期の失敗はログに出すだけで伝播しない — 成功した load/resume が副作用のせいでエラーになってはならない。
  const maybeFireRestoreAskUserQuestionPrompt = (
    entry: SessionEntry,
    restoreAskUserQuestionHint: boolean,
    requestedClientId: string | undefined,
    registeredClientId: string,
    options: { suppressRestorePrompt?: boolean },
  ): boolean => {
    if (
      opts.restoreAskUserQuestion !== true ||
      restoreAskUserQuestionHint !== true ||
      // Nobody can answer the re-hung question without an attached client;
      // internal restores (boot rehydrate, keepalive, sub-session resume)
      // pass no clientId and must not fabricate an unbounded permission wait.
      // 日本語: アタッチ中のクライアントがいなければ、掛け直した質問に誰も答えられない。内部の復元（起動時の再水和、
      // キープアライブ、サブセッションの再開）は clientId を渡さないので、無期限の権限待ちを作り出してはならない。
      requestedClientId === undefined ||
      options.suppressRestorePrompt === true ||
      // Admission-time busy check: pendingPromptCount flips synchronously
      // when a prompt is accepted, before the queue callback sets
      // promptActive; Goal turns never set promptActive at all.
      // 日本語: 受理時点のビジー判定: pendingPromptCount はプロンプト受理時に同期的に変わり、キューのコールバックが
      // promptActive を立てるより前。Goal ターンは promptActive をまったく立てない。
      entry.promptActive ||
      entry.pendingPromptCount > 0 ||
      entry.goalTurnActive === true ||
      entry.backgroundTurn !== undefined
    ) {
      return false;
    }
    let restorePrompt: Promise<PromptResponse> | undefined;
    try {
      restorePrompt = sendTrackedPrompt.fn?.(
        entry.sessionId,
        { sessionId: entry.sessionId, prompt: [] } as Parameters<
          AcpSessionBridge['sendPrompt']
        >[1],
        undefined,
        { clientId: registeredClientId, restoreAskUserQuestion: true },
      );
    } catch (err) {
      teeServeDebugLine(
        `restoreAskUserQuestion: restore prompt admission failed for ${entry.sessionId}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
    restorePrompt?.catch((err) => {
      teeServeDebugLine(
        `restoreAskUserQuestion: restore prompt failed for ${entry.sessionId}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    });
    return true;
  };

  const deferOrFireRestoreAskUserQuestionPrompt = (
    entry: SessionEntry,
    restoreAskUserQuestionHint: boolean,
    requestedClientId: string | undefined,
    registeredClientId: string,
    options: {
      suppressRestorePrompt?: boolean;
      deferRestorePrompt?: boolean;
    },
  ): boolean => {
    if (
      options.deferRestorePrompt === true &&
      restoreAskUserQuestionHint &&
      requestedClientId !== undefined &&
      options.suppressRestorePrompt !== true
    ) {
      entry.deferredRestoreAskUserQuestionPrompts ??= new Map();
      entry.deferredRestoreAskUserQuestionPrompts.set(
        registeredClientId,
        requestedClientId,
      );
      return false;
    }
    return maybeFireRestoreAskUserQuestionPrompt(
      entry,
      restoreAskUserQuestionHint,
      requestedClientId,
      registeredClientId,
      options,
    );
  };

  async function restoreSession(
    action: 'load' | 'resume',
    req: BridgeRestoreSessionRequest,
    options: {
      skipFreshSessionAdmission?: boolean;
      suppressRestorePrompt?: boolean;
      deferRestorePrompt?: boolean;
      daemonOwnedStandaloneRestore?: boolean;
      expectedExecutionEngine?: BridgeExecutionEngine;
    } = {},
  ): Promise<BridgeRestoredSession> {
    if (
      req.compactedReplayMode !== undefined &&
      req.compactedReplayMode !== 'full' &&
      req.compactedReplayMode !== 'summary'
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid compactedReplayMode; expected full or summary',
      );
    }
    const restored = await restoreSessionWithReplay(action, req, options);
    if (
      action === 'load' &&
      (req.compactedReplayMode === 'summary' ||
        req.liveReplayMode === 'summary')
    ) {
      const projected = {
        ...restored,
        ...(req.compactedReplayMode === 'summary' && restored.compactedReplay
          ? { compactedReplay: summarizeReplay(restored.compactedReplay) }
          : {}),
      };
      // Coalesced summary waiters can inherit the full owner's fields. （訳: 合流した要約待機者は所有者のフィールドをすべて引き継げる）
      delete projected.replayProjectionWatermark;
      return projected;
    }
    return restored;
  }

  // 【補足】restoreSessionWithReplay: 永続化済みセッションの復元（action: 'load' = 履歴を再生して開く /
  // 'resume' = 文脈だけ復元）の中核。
  // 1) すでにライブなら既存エントリへアタッチして返す（warm attach）。
  // 2) 同じ ID の復元が進行中なら、要求の形が一致する場合に合流（coalesce）して結果を待つ。
  // 3) それ以外は ACP の session/load・session/resume を期限付きで呼び、SessionEntry を登録し、成果物・リプレイを準備する。
  // 期限超過は「放棄（abandoned）」として扱い、ID を保護しつつ下層リクエストの決着を待つ（armRestoreSettlementGrace 参照）。
  async function restoreSessionWithReplay(
    action: 'load' | 'resume',
    req: BridgeRestoreSessionRequest,
    options: {
      skipFreshSessionAdmission?: boolean;
      suppressRestorePrompt?: boolean;
      deferRestorePrompt?: boolean;
      daemonOwnedStandaloneRestore?: boolean;
      expectedExecutionEngine?: BridgeExecutionEngine;
    } = {},
  ): Promise<BridgeRestoredSession> {
    function assertExpectedEngine(engine: BridgeExecutionEngine | undefined) {
      if (
        options.expectedExecutionEngine !== undefined &&
        engine !== options.expectedExecutionEngine
      ) {
        throw new Error(
          'Branched session execution engine differs from its source',
        );
      }
    }
    retirementLedger?.assertOpen(req.sessionId);
    req = { ...req };
    if (shuttingDown) {
      throw new Error('AcpSessionBridge is shutting down');
    }
    const daemonOwnedStandaloneRestore =
      options.daemonOwnedStandaloneRestore === true;
    if (
      isReservedStandaloneSessionSourceType(req.sourceType) &&
      !daemonOwnedStandaloneRestore
    ) {
      throw new InvalidSessionMetadataError(
        'sourceType',
        '`standalone` is reserved for daemon-owned session restore',
      );
    }
    const workspaceKey = resolveWorkspaceKey(req.workspaceCwd);
    if (
      req.approvalMode !== undefined &&
      !KNOWN_APPROVAL_MODES.has(req.approvalMode)
    ) {
      throw new Error(
        `Invalid approvalMode: ${JSON.stringify(req.approvalMode)}`,
      );
    }
    const historyReplay =
      action === 'load' ? (req.historyReplay ?? 'stream') : 'stream';
    const historyPageSize =
      action === 'load' && historyReplay === 'response'
        ? req.historyPageSize
        : undefined;
    const requestedLiveReplayMode = req.liveReplayMode;
    if (
      requestedLiveReplayMode !== undefined &&
      requestedLiveReplayMode !== 'full' &&
      requestedLiveReplayMode !== 'summary'
    ) {
      throw new Error(
        `Invalid liveReplayMode: ${JSON.stringify(requestedLiveReplayMode)}`,
      );
    }
    const liveReplayMode =
      action === 'load' ? (requestedLiveReplayMode ?? 'full') : 'full';
    if (
      historyPageSize !== undefined &&
      (!Number.isSafeInteger(historyPageSize) ||
        historyPageSize < 1 ||
        historyPageSize > SESSION_TRANSCRIPT_MAX_LIMIT)
    ) {
      throw new Error(
        `Invalid historyPageSize; expected 1..${SESSION_TRANSCRIPT_MAX_LIMIT}`,
      );
    }
    const hideInheritedHistory =
      action === 'load' && req.hideInheritedHistory === true;

    const existing = byId.get(req.sessionId);
    if (existing) {
      assertExpectedEngine(
        channelInfoForEntry(existing)?.harness.executionEngine,
      );
      assertAttachableSessionEntry(req.sessionId, existing);
      const replayFields =
        historyPageSize !== undefined
          ? await refreshedReplayFieldsFor(
              existing,
              historyPageSize,
              liveReplayMode,
            )
          : replayFieldsFor(existing, action, liveReplayMode);
      // Backfill a pagination anchor when the snapshot's truncation
      // marker carries no recordId (live session, in-flight turn capped
      // the journal before any turn boundary). Best-effort; omitted on
      // any failure so load never breaks on its account.
      // 日本語: スナップショットの切り詰めマーカーに recordId が無い場合（ライブセッションで、進行中のターンがターン境界の前に
      // ジャーナルを上限に達させた）、ページネーションの起点を補完する。ベストエフォート。失敗時は省略し、これが原因でロードが壊れることは無い。
      const historyAnchorRecordId =
        action === 'load'
          ? await resolveHistoryAnchorRecordId(existing, replayFields)
          : undefined;
      assertAttachableSessionEntry(req.sessionId, existing);
      existing.attachCount++;
      const clientId = registerClient(existing, req.clientId);
      recordAttachRef(existing, clientId);
      let previousApprovalMode: ApprovalMode | undefined;
      if (req.approvalMode) {
        previousApprovalMode = await applyApprovalModeForAttach(
          existing,
          req.approvalMode,
          clientId,
        );
        try {
          assertAttachableSessionEntry(req.sessionId, existing);
        } catch (error) {
          await rollbackApprovalModeForRejectedAttach(
            existing,
            previousApprovalMode,
            clientId,
          );
          await rollbackAttachRegistration(existing, clientId);
          throw error;
        }
      }
      const sourcePersisted = await applyRestoreSourceIfMissing(existing, req);
      try {
        await refreshGeneratedUiStatus(existing);
        assertAttachableSessionEntry(req.sessionId, existing);
      } catch (error) {
        if (previousApprovalMode !== undefined) {
          await rollbackApprovalModeForRejectedAttach(
            existing,
            previousApprovalMode,
            clientId,
          );
        }
        await rollbackAttachRegistration(existing, clientId);
        throw error;
      }
      // Warm attach (page reload / second tab on a live session) gets the
      // same early artifact snapshot as a fresh restore, so the header entry
      // does not wait for the gated fetch on the most common re-open path.
      // 日本語: 温かいアタッチ（ページ再読み込みやライブセッションの 2 つ目のタブ）にも新規復元と同じ早期の成果物スナップショットを渡し、
      // 最もよくある開き直しの経路で、ヘッダーの項目がゲート付きの取得を待たずに済むようにする。
      const existingArtifacts = await existing.artifacts.listRestored();
      return {
        sessionId: existing.sessionId,
        workspaceCwd: existing.workspaceCwd,
        ...(existing.effectiveCwd !== existing.workspaceCwd
          ? { currentCwd: existing.effectiveCwd }
          : {}),
        attached: true,
        clientId,
        createdAt: existing.createdAt,
        ...(existing.generatedUi ? { generatedUi: existing.generatedUi } : {}),
        ...(existing.sourceType ? { sourceType: existing.sourceType } : {}),
        ...(existing.sourceId !== undefined
          ? { sourceId: existing.sourceId }
          : {}),
        // Late attachers get the same ACP state the original restore
        // caller saw; spawn-only sessions don't carry a state payload.
        // 日本語: 遅れてアタッチした者は元の復元呼び出し元と同じ ACP 状態を受け取る。起動のみのセッションは状態ペイロードを持たない。
        state: existing.restoreState ?? {},
        ...(existingArtifacts.length > 0
          ? { artifacts: existingArtifacts }
          : {}),
        hasRunningBackgroundTasks: existing.hasRunningBackgroundTasks,
        hasActivePrompt:
          existing.promptActive ||
          existing.goalTurnActive === true ||
          !!existing.backgroundTurn,
        ...(existing.backgroundTurn
          ? { backgroundTurn: existing.backgroundTurn }
          : {}),
        ...(sourcePersisted !== undefined ? { sourcePersisted } : {}),
        ...replayFields,
        ...(historyAnchorRecordId !== undefined
          ? { historyAnchorRecordId }
          : {}),
      };
    }

    if (inFlightSessionIdReservations.has(req.sessionId)) {
      const owner = inFlightSessionIdReservations.get(req.sessionId);
      throw new RestoreInProgressError(
        req.sessionId,
        'spawn',
        action,
        owner !== undefined && abandonedSessionIdReservations.has(owner.token)
          ? {
              reason: 'awaiting_abandoned_cleanup',
              retryAfterSeconds: abandonedNewSessionRetryAfterSeconds,
            }
          : undefined,
      );
    }

    const inFlight = inFlightRestores.get(req.sessionId);
    if (inFlight) {
      // Cold restores only coalesce when their effective request shapes
      // match. Sharing across actions, replay transports, response pages, or
      // inherited-history policies can return replay selected for another
      // caller. Same-shape coalescing is unaffected. The one directional
      // exception is liveReplayMode: a summary request safely shares an
      // in-flight full restore because once the restore settles the daemon
      // recomputes the waiter's replay fields for its own mode from the
      // registered entry — the two journals can diverge under cap pressure
      // (each evicts independently against the shared caps), so the owner's
      // projected fields can never be reused or filtered down for a waiter
      // of a different mode. Only the reverse — a full request joining a
      // summary restore — stays fenced: that projection lacks the nested
      // detail the full client expects.
      // 日本語
      // コールドな復元は、実効的な要求の形が一致する場合にだけ合流する。action・リプレイの伝送方式・応答ページ・継承履歴ポリシーを
      // またいで共有すると、別の呼び出し元向けに選ばれたリプレイを返しかねない。同じ形の合流には影響しない。唯一の一方向の例外は
      // liveReplayMode: summary の要求は進行中の full の復元と安全に共有できる。復元が決着すると、デーモンは登録されたエントリから
      // 待機者自身のモード用にリプレイのフィールドを計算し直すため — 2 つのジャーナルは上限の圧力下で食い違いうる（それぞれ共有上限に
      // 対して独立に追い出す）ので、所有者の投影フィールドを別モードの待機者に再利用したり絞り込んだりすることは決してできない。
      // 逆方向 — full の要求が summary の復元に合流する — だけは保護されたまま: その投影は full のクライアントが期待する入れ子の詳細を欠くため。
      if (
        inFlight.lifecycle.phase === 'abandoned' ||
        action !== inFlight.action ||
        historyReplay !== inFlight.historyReplay ||
        historyPageSize !== inFlight.historyPageSize ||
        (inFlight.liveReplayMode === 'summary' && liveReplayMode === 'full') ||
        hideInheritedHistory !== inFlight.hideInheritedHistory
      ) {
        // An abandoned restore is fenced until the real ACP request and its
        // cleanup settle, which takes at least as long as the budget the
        // request already blew through. Hinting the ordinary 5s here would
        // just spin the caller against a fence it cannot clear.
        // 日本語: 放棄された復元は、本物の ACP リクエストとその後始末が決着するまで保護され、それには少なくともそのリクエストが
        // すでに超過した予算分の時間がかかる。ここで通常の 5 秒をヒントにしても、呼び出し元が外せない保護に対して空回りするだけ。
        const abandoned = inFlight.lifecycle.phase === 'abandoned';
        throw new RestoreInProgressError(
          req.sessionId,
          inFlight.action,
          action,
          abandoned
            ? {
                reason: 'awaiting_abandoned_cleanup',
                retryAfterSeconds: abandonedRestoreRetryAfterSeconds,
              }
            : undefined,
        );
      }
      // Reserve the attach SYNCHRONOUSLY before awaiting so the spawn
      // owner's `requireZeroAttaches` disconnect-reaper observes our
      // intent. The IIFE folds this counter into `entry.attachCount`
      // at `createSessionEntry` time.
      // 日本語: await する前に「同期的に」アタッチを予約し、起動元の `requireZeroAttaches` 切断回収処理がこちらの意図を観測できるようにする。
      // IIFE は `createSessionEntry` の時点でこのカウンターを `entry.attachCount` に畳み込む。
      inFlight.coalesceState.count++;
      let restored: BridgeRestoredSession;
      try {
        restored = await inFlight.publicPromise;
      } catch (err) {
        // Roll back our reservation so a subsequent retry isn't
        // permanently skewed if the in-flight restore failed.
        // 日本語: 進行中の復元が失敗した場合に後続のリトライが恒久的にずれないよう、予約を巻き戻す。
        inFlight.coalesceState.count--;
        throw err;
      }
      const entry = byId.get(restored.sessionId);
      if (!entry) {
        // Restore owner's session got reaped before our await
        // resumed (channel died mid-microtask, etc). Roll back the
        // reservation too — there's no entry for it to live on.
        // 日本語: こちらの await が再開する前に、復元所有者のセッションが回収された（マイクロタスク途中でチャネルが死んだ等）。
        // 予約も巻き戻す — それが載るエントリが無いため。
        inFlight.coalesceState.count--;
        throw new SessionNotFoundError(
          restored.sessionId,
          'the agent child likely crashed during session restore — retry to restore the session',
        );
      }
      try {
        assertExpectedEngine(
          channelInfoForEntry(entry)?.harness.executionEngine,
        );
        assertAttachableSessionEntry(restored.sessionId, entry);
      } catch (error) {
        inFlight.coalesceState.count--;
        entry.attachCount = Math.max(0, entry.attachCount - 1);
        throw error;
      }
      // The owner's result carries replay fields selected for the OWNER'S
      // live replay mode. A waiter whose mode differs (a summary load that
      // joined a full restore — the only asymmetric direction the fence
      // admits) recomputes its own fields from the registered entry, exactly
      // as the existing-entry attach path above does — before registering —
      // instead of inheriting the owner's unprojected full journal — which
      // would include nested frames the summary client discards and the full
      // journal's `history_truncated` marker even when the summary journal
      // never truncated.
      // 日本語
      // 所有者の結果は、所有者のライブリプレイモード向けに選ばれたリプレイフィールドを持つ。モードが異なる待機者（full の復元に
      // 合流した summary のロード — 保護が許す唯一の非対称な方向）は、上の既存エントリへのアタッチ経路と同じく — 登録前に —
      // 登録されたエントリから自分のフィールドを計算し直し、所有者の投影前の full ジャーナルを引き継がない — それには summary の
      // クライアントが捨てる入れ子フレームや、summary のジャーナルが切り詰められていなくても full ジャーナルの `history_truncated`
      // マーカーが含まれてしまうため。
      const waiterReplayFields =
        liveReplayMode !== inFlight.liveReplayMode
          ? historyPageSize !== undefined
            ? await refreshedReplayFieldsFor(
                entry,
                historyPageSize,
                liveReplayMode,
              )
            : replayFieldsFor(entry, action, liveReplayMode)
          : undefined;
      // `refreshedReplayFieldsFor` swallows fetch failures into the
      // in-memory fallback, so re-assert after the await above: a channel
      // death mid-fetch would otherwise attach the waiter to a session the
      // daemon already tore down.
      // 日本語: `refreshedReplayFieldsFor` は取得失敗をメモリ上のフォールバックに飲み込むので、上の await の後で再確認する:
      // 取得中にチャネルが死ぬと、さもないとデーモンがすでに破棄したセッションに待機者をアタッチしてしまう。
      try {
        assertAttachableSessionEntry(restored.sessionId, entry);
      } catch (error) {
        inFlight.coalesceState.count--;
        entry.attachCount = Math.max(0, entry.attachCount - 1);
        throw error;
      }
      // NOTE: do NOT bump entry.attachCount here — `createSessionEntry`
      // already initialized it from coalesceState.count synchronously
      // when the IIFE registered the entry. Spread `restored` so the
      // ACP state propagates to coalesced waiters (BQ9tV-equivalent
      // for restore waiter consistency).
      // 日本語: 注: ここで entry.attachCount を増やしてはならない — IIFE がエントリを登録したとき、`createSessionEntry` が
      // coalesceState.count から同期的に初期化済み。`restored` をスプレッドして ACP 状態を合流した待機者へ伝える
      // （復元待機者の一貫性のための BQ9tV 相当）。
      const clientId = registerClient(entry, req.clientId);
      // This coalescer's attachCount contribution was pre-folded via
      // `coalesceState.count`, so only the ledger is updated here.
      // 日本語: この合流者の attachCount への寄与は `coalesceState.count` で事前に畳み込まれているので、ここでは台帳だけを更新する。
      recordAttachRef(entry, clientId);
      let previousApprovalMode: ApprovalMode | undefined;
      if (req.approvalMode) {
        previousApprovalMode = await applyApprovalModeForAttach(
          entry,
          req.approvalMode,
          clientId,
        );
        try {
          assertAttachableSessionEntry(restored.sessionId, entry);
        } catch (error) {
          await rollbackApprovalModeForRejectedAttach(
            entry,
            previousApprovalMode,
            clientId,
          );
          await rollbackAttachRegistration(entry, clientId);
          throw error;
        }
      }
      const sourcePersisted = await applyRestoreSourceIfMissing(entry, req);
      try {
        await refreshGeneratedUiStatus(entry);
        assertAttachableSessionEntry(restored.sessionId, entry);
      } catch (error) {
        if (previousApprovalMode !== undefined) {
          await rollbackApprovalModeForRejectedAttach(
            entry,
            previousApprovalMode,
            clientId,
          );
        }
        await rollbackAttachRegistration(entry, clientId);
        throw error;
      }
      const { generatedUi: _previousGeneratedUi, ...restoredState } = restored;
      return {
        ...restoredState,
        state: entry.restoreState ?? {},
        attached: true,
        clientId,
        createdAt: entry.createdAt,
        ...(entry.generatedUi ? { generatedUi: entry.generatedUi } : {}),
        // Unlike the owner-side restore responses, the waiter has no
        // `restorePromptAdmitted` term; a prompt the owner parked while the
        // restore was in flight must still read as active here so the
        // waiter's caller never relocates or resets under a deferred prompt.
        // 日本語: 所有者側の復元応答と違い、待機者には `restorePromptAdmitted` の項が無い。復元中に所有者が保留したプロンプトも
        // ここではアクティブと読ませ、待機者の呼び出し元が遅延プロンプトの下で移設やリセットをしないようにする。
        hasActivePrompt: hasInFlightPromptActivity(entry),
        hasRunningBackgroundTasks: entry.hasRunningBackgroundTasks,
        ...(entry.backgroundTurn
          ? { backgroundTurn: entry.backgroundTurn }
          : {}),
        ...(entry.sourceType ? { sourceType: entry.sourceType } : {}),
        ...(entry.sourceId !== undefined ? { sourceId: entry.sourceId } : {}),
        ...(sourcePersisted !== undefined ? { sourcePersisted } : {}),
        ...(waiterReplayFields ?? {}),
      };
    }

    assertFreshSessionAdmissionOpen();
    if (
      byId.size +
        inFlightSpawns.size +
        inFlightRestores.size +
        abandonedNewSessionSettlements.size >=
      maxSessions
    ) {
      throw new SessionLimitExceededError(maxSessions);
    }

    const restoreEvents = createSessionEventBus(req.sessionId);
    let registeredEntry: SessionEntry | undefined;
    let ci: ChannelInfo | undefined;
    // Live counter shared with coalesced waiters (see InFlightRestore
    // doc comment). Mutated synchronously by the coalesce branch above
    // and read once by the IIFE when seeding `entry.attachCount`.
    // 日本語: 合流した待機者と共有するライブカウンター（InFlightRestore のドキュメントコメント参照）。上の合流分岐が同期的に変更し、
    // IIFE が `entry.attachCount` を初期化するときに 1 回だけ読む。
    const coalesceState = { count: 0 };
    const admission =
      options.skipFreshSessionAdmission === true
        ? undefined
        : reserveFreshSession({
            operation: action,
            workspaceCwd: workspaceKey,
            sessionId: req.sessionId,
          });
    let admissionReleased = false;
    const releaseAdmissionOnce = () => {
      if (admissionReleased) return;
      admissionReleased = true;
      releaseFreshSessionReservation(admission);
    };
    let resolveSettlement!: () => void;
    const settlementPromise = new Promise<void>((resolve) => {
      resolveSettlement = resolve;
    });
    const restoreLifecycle: InFlightRestore['lifecycle'] = {
      phase: 'active',
    };
    const settleAbandonedRestore = async (
      channel: ChannelInfo,
      lateResult: 'success' | 'failure',
    ) => {
      telemetry.event('session.restore.late_result', {
        'qwen-code.daemon.session_restore.action': action,
        'qwen-code.daemon.session_restore.result': lateResult,
        'qwen-code.daemon.session_restore.timeout_ms': sessionRestoreTimeoutMs,
        'qwen-code.daemon.acp_channel.id': channel.id,
        'session.id': req.sessionId,
      });
      // Defense in depth behind the same-id spawn rejection above. An
      // abandoned restore never reaches `createSessionEntry` — the deadline
      // rejects before registration — so ANY live entry under this id belongs
      // to someone else. Closing by bare id would tear down that owner and
      // tombstone its id. Bail out and let the usurper's own lifecycle govern
      // the child session instead.
      // 日本語
      // 上の同一 ID の起動拒否の背後にある多層防御。放棄された復元は決して `createSessionEntry` に到達しない — 期限が登録前に
      // 拒否する — ので、この ID のライブエントリは「どれも」他者のもの。素の ID でクローズするとその所有者を破棄し、ID に墓標を
      // 付けてしまう。ここで手を引き、子セッションの扱いは横取りした側自身のライフサイクルに任せる。
      const usurper = byId.get(req.sessionId);
      if (usurper?.channel === channel.channel) {
        writeStderrLine(
          `qwen serve: skipping abandoned session/${action} cleanup for ${JSON.stringify(req.sessionId)}: the id is now owned by a live session`,
        );
        telemetry.event('session.restore.cleanup', {
          'qwen-code.daemon.session_restore.action': action,
          'qwen-code.daemon.session_restore.cleanup_result': 'id_reclaimed',
          'qwen-code.daemon.session_restore.timeout_ms':
            sessionRestoreTimeoutMs,
          'qwen-code.daemon.acp_channel.id': channel.id,
          'session.id': req.sessionId,
        });
        channel.unsettledAbandonedRestores.delete(req.sessionId);
        const reclaimedTimer = channel.restoreSettlementTimers.get(
          req.sessionId,
        );
        if (reclaimedTimer !== undefined) {
          clearTimeout(reclaimedTimer);
          channel.restoreSettlementTimers.delete(req.sessionId);
        }
        channel.overdueAbandonedRestores.delete(req.sessionId);
        releaseAdmissionOnce();
        resolveSettlement();
        return;
      }
      try {
        if (channel.harness.isDying || !harness.has(channel.harness)) {
          await channel.channel.exited;
          telemetry.event('session.restore.cleanup', {
            'qwen-code.daemon.session_restore.action': action,
            'qwen-code.daemon.session_restore.cleanup_result':
              'transport_closed',
            'qwen-code.daemon.session_restore.timeout_ms':
              sessionRestoreTimeoutMs,
            'qwen-code.daemon.acp_channel.id': channel.id,
            'session.id': req.sessionId,
          });
          return;
        }
        try {
          const closeResult = await raceLongLived(
            withTimeout(
              channel.connection.extMethod(
                SERVE_CONTROL_EXT_METHODS.sessionClose,
                {
                  sessionId: req.sessionId,
                  drainTimeoutMs: sessionCloseDrainBudgetMs(initTimeoutMs),
                },
              ),
              initTimeoutMs,
              'abandonedRestoreClose',
            ),
            getChannelClosedReject(channel),
          );
          if (!isRecord(closeResult) || closeResult['closed'] !== true) {
            throw new Error('ACP child refused abandoned restore cleanup');
          }
          telemetry.event('session.restore.cleanup', {
            'qwen-code.daemon.session_restore.action': action,
            'qwen-code.daemon.session_restore.cleanup_result': 'closed',
            'qwen-code.daemon.session_restore.timeout_ms':
              sessionRestoreTimeoutMs,
            'qwen-code.daemon.acp_channel.id': channel.id,
            'session.id': req.sessionId,
          });
        } catch (error) {
          if (isAcpSessionResourceNotFound(error, req.sessionId)) {
            telemetry.event('session.restore.cleanup', {
              'qwen-code.daemon.session_restore.action': action,
              'qwen-code.daemon.session_restore.cleanup_result': 'not_found',
              'qwen-code.daemon.session_restore.timeout_ms':
                sessionRestoreTimeoutMs,
              'qwen-code.daemon.acp_channel.id': channel.id,
              'session.id': req.sessionId,
            });
            return;
          }
          if (channel.harness.isDying || !harness.has(channel.harness)) {
            await channel.channel.exited;
            telemetry.event('session.restore.cleanup', {
              'qwen-code.daemon.session_restore.action': action,
              'qwen-code.daemon.session_restore.cleanup_result':
                'transport_closed',
              'qwen-code.daemon.session_restore.timeout_ms':
                sessionRestoreTimeoutMs,
              'qwen-code.daemon.acp_channel.id': channel.id,
              'session.id': req.sessionId,
            });
            return;
          }
          // `isQuarantined` is itself both a reap-when-idle reason and a
          // fresh-admission blocker, so there is no separate flag to set here.
          // 日本語: `isQuarantined` はそれ自体が「アイドルになったら回収」の理由かつ新規受付の阻害要因なので、ここで別のフラグを立てる必要は無い。
          channel.isQuarantined = true;
          writeStderrLine(
            `qwen serve: quarantining ACP channel after timed-out session/${action} cleanup failed for ${JSON.stringify(req.sessionId)}: ${extractErrorMessage(error)}`,
          );
          telemetry.event('session.restore.cleanup', {
            'qwen-code.daemon.session_restore.action': action,
            'qwen-code.daemon.session_restore.cleanup_result': 'quarantined',
            'qwen-code.daemon.session_restore.timeout_ms':
              sessionRestoreTimeoutMs,
            'qwen-code.daemon.acp_channel.id': channel.id,
            'session.id': req.sessionId,
          });
          syncChannelQuarantine(channel);
          if (
            harness.hasNoChannelWork(channel.harness, {
              ignoreRestoreId: req.sessionId,
            })
          ) {
            void harness.killChannelWithLog(
              channel.harness,
              `abandoned session/${action} cleanup`,
            );
          }
          await channel.channel.exited;
        }
      } finally {
        channel.client.markSessionClosed(req.sessionId);
        // The hidden work is over. If nothing else condemns this channel it
        // goes back to the normal idle policy; if the channel is quarantined
        // or another abandoned restore is still outstanding, those reasons
        // keep standing on their own.
        // 日本語: 隠れた作業は終わった。他にこのチャネルを処刑対象にするものが無ければ通常のアイドルポリシーに戻る。チャネルが
        // 隔離中か、別の放棄済み復元がまだ残っていれば、それらの理由がそれぞれ単独で効力を持ち続ける。
        channel.unsettledAbandonedRestores.delete(req.sessionId);
        const graceTimer = channel.restoreSettlementTimers.get(req.sessionId);
        if (graceTimer !== undefined) {
          clearTimeout(graceTimer);
          channel.restoreSettlementTimers.delete(req.sessionId);
        }
        channel.overdueAbandonedRestores.delete(req.sessionId);
        releaseAdmissionOnce();
        resolveSettlement();
      }
    };
    const promise = (async (): Promise<BridgeRestoredSession> => {
      const engine = executionEngines
        ? await selectExecutionEngine({
            operation: action,
            request: Object.freeze({ ...req, workspaceCwd: workspaceKey }),
            daemonOwnedStandalone: daemonOwnedStandaloneRestore,
          })
        : undefined;
      assertExpectedEngine(engine);
      pendingRestoreEvents.set(req.sessionId, restoreEvents);
      const restoreChannel = getChannelInfo(await harness.ensure(engine));
      restoreLifecycle.channel = restoreChannel;
      void harness.settleReleasedRuntimeWork('session restore owner selected');
      if (restoreChannel.harness.isDying) {
        throw new BridgeChannelClosedError(`before session/${action}`);
      }
      if (engine !== undefined) assertFreshSessionsAvailable(engine);
      ci = restoreChannel;
      restoreChannel.pendingRestoreIds.add(req.sessionId);
      // Mark this id as in-flight restore BEFORE the ACP
      // `loadSession`/`unstable_resumeSession` call. Restore-time
      // guardrail events arriving during that ACP call hit
      // `bufferEarlyEvent` BEFORE the post-restore
      // `createSessionEntry -> drainEarlyEvents` clears the tombstone,
      // so without this allow-list the tombstone would silently drop
      // them. Cleared in the matching `finally` below.
      // 日本語
      // ACP の `loadSession`/`unstable_resumeSession` 呼び出しの「前に」、この ID を復元中としてマークする。その ACP 呼び出し中に
      // 届いた復元時のガードレールイベントは、復元後の `createSessionEntry -> drainEarlyEvents` が墓標をクリアする「前に」
      // `bufferEarlyEvent` に到達するので、この許可リストが無いと墓標がそれらを黙って捨ててしまう。下の対応する `finally` でクリアする。
      restoreChannel.client.markRestoreInFlight(req.sessionId);
      let state: BridgeSessionState;
      let replayUpdates: SessionUpdate[] = [];
      let replayPartial: true | undefined;
      let replayError: string | undefined;
      let replayHasMore: true | undefined;
      let replayAnchorRecordId: string | undefined;
      let restoreAskUserQuestionHint = false;
      // Before the restore deadline starts; this never throws.
      // 日本語: 復元期限が始まる前に行う。これは決して例外を投げない。
      await deliverRememberedUserLanguage(restoreChannel);
      try {
        const rawRestore = telemetry.withSpan(
          'session.restore',
          {
            'qwen-code.daemon.bridge.operation': `session.${action}`,
            'qwen-code.daemon.session_restore.action': action,
            'qwen-code.daemon.acp_channel.id': restoreChannel.id,
            'qwen-code.daemon.session_restore.timeout_ms':
              sessionRestoreTimeoutMs,
            'session.id': req.sessionId,
          },
          async () => {
            if (action === 'load') {
              const request = telemetry.injectPromptContext({
                sessionId: req.sessionId,
                cwd: workspaceKey,
                // Daemon-wide MCP comes from settings on the agent
                // side. Only a daemon-internal caller sets
                // `req.mcpServers` (the SDK's `RestoreSessionRequest`
                // intentionally has no such field).
                // 日本語: デーモン全体の MCP はエージェント側の設定から来る。`req.mcpServers` を設定するのはデーモン内部の呼び出し元だけ
                // （SDK の `RestoreSessionRequest` には意図的にそのフィールドが無い）。
                mcpServers: req.mcpServers ?? [],
                _meta: {
                  ...sessionSourceRequestMeta(
                    req.sourceType,
                    req.sourceId,
                    daemonOwnedStandaloneRestore,
                  ),
                  ...(engine !== undefined
                    ? { [SESSION_EXECUTION_ENGINE_META_KEY]: engine }
                    : {}),
                  // Decline decisions known before the child RPC: keep the
                  // child's replay finalize-skip aligned with the re-hang.
                  // 日本語: 子への RPC 前に分かっている辞退の判断: 子のリプレイの finalize スキップを、質問の掛け直しと揃える。
                  ...(opts.restoreAskUserQuestion === true &&
                  (req.clientId === undefined ||
                    options.suppressRestorePrompt === true)
                    ? {
                        [DAEMON_SUPPRESS_RESTORE_ASK_USER_QUESTION_META_KEY]: true,
                      }
                    : {}),
                  ...(historyReplay === 'response'
                    ? {
                        [LOAD_REPLAY_MODE_META_KEY]: LOAD_REPLAY_BULK_MODE,
                        ...(historyPageSize !== undefined
                          ? {
                              [LOAD_REPLAY_PAGE_SIZE_META_KEY]: historyPageSize,
                            }
                          : {}),
                      }
                    : {}),
                  ...(hideInheritedHistory
                    ? { [LOAD_REPLAY_HIDE_INHERITED_META_KEY]: true }
                    : {}),
                  ...(req.suppressWorktreeContextRestore
                    ? {
                        [DAEMON_SUPPRESS_WORKTREE_CONTEXT_RESTORE_META_KEY]: true,
                      }
                    : {}),
                  ...(req.deferAutomaticWorkUntilCwdRestore
                    ? {
                        [DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY]: true,
                      }
                    : {}),
                },
              });
              return await restoreChannel.connection.loadSession(request);
            }
            const request = telemetry.injectPromptContext({
              sessionId: req.sessionId,
              cwd: workspaceKey,
              mcpServers: req.mcpServers ?? [],
              _meta: {
                ...sessionSourceRequestMeta(
                  req.sourceType,
                  req.sourceId,
                  daemonOwnedStandaloneRestore,
                ),
                ...(engine !== undefined
                  ? { [SESSION_EXECUTION_ENGINE_META_KEY]: engine }
                  : {}),
                ...(opts.restoreAskUserQuestion === true &&
                (req.clientId === undefined ||
                  options.suppressRestorePrompt === true)
                  ? {
                      [DAEMON_SUPPRESS_RESTORE_ASK_USER_QUESTION_META_KEY]: true,
                    }
                  : {}),
                ...(req.suppressWorktreeContextRestore
                  ? {
                      [DAEMON_SUPPRESS_WORKTREE_CONTEXT_RESTORE_META_KEY]: true,
                    }
                  : {}),
                ...(req.deferAutomaticWorkUntilCwdRestore
                  ? {
                      [DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY]: true,
                    }
                  : {}),
              },
            });
            return await restoreChannel.connection.unstable_resumeSession(
              request,
            );
          },
        );
        const observedRestore = raceChannelUnavailable(
          restoreChannel.channel,
          rawRestore,
          `during session/${action}`,
        );
        state = await new Promise<BridgeSessionState>((resolve, reject) => {
          const timer = setTimeout(() => {
            if (restoreLifecycle.phase !== 'active') return;
            restoreLifecycle.phase = 'abandoned';
            restoreChannel.pendingRestoreIds.delete(req.sessionId);
            restoreChannel.client.markRestoreAbandoned(req.sessionId);
            pendingRestoreEvents.delete(req.sessionId);
            restoreEvents.close();
            // Condemn the channel only for as long as this restore is
            // genuinely unresolved. `settleAbandonedRestore` clears the entry,
            // so a late result that lands cleanly hands the channel back to
            // the configured idle policy instead of forcing a cold respawn on
            // the strength of a timeout it already recovered from.
            // 日本語: この復元が本当に未解決である間だけチャネルを処刑対象にする。`settleAbandonedRestore` がエントリをクリアするので、
            // 遅れてきれいに届いた結果は、すでに回復したタイムアウトを理由にコールドな再起動を強いるのではなく、チャネルを設定された
            // アイドルポリシーに戻す。
            restoreChannel.unsettledAbandonedRestores.add(req.sessionId);
            const channelWasEmpty = harness.hasNoChannelWork(
              restoreChannel.harness,
              {
                ignoreRestoreId: req.sessionId,
              },
            );
            telemetry.event('session.restore.public_result', {
              'qwen-code.daemon.session_restore.action': action,
              'qwen-code.daemon.session_restore.result': 'timeout',
              'qwen-code.daemon.session_restore.timeout_ms':
                sessionRestoreTimeoutMs,
              'qwen-code.daemon.acp_channel.id': restoreChannel.id,
              'qwen-code.daemon.session_restore.channel_was_empty':
                channelWasEmpty,
              'session.id': req.sessionId,
            });
            writeStderrLine(
              `qwen serve: session/${action} timed out after ${sessionRestoreTimeoutMs}ms for ${JSON.stringify(req.sessionId)} on channel ${restoreChannel.id}; decision=${channelWasEmpty ? 'kill_empty' : 'fence_shared'}`,
            );
            if (channelWasEmpty) {
              void harness.killChannelWithLog(
                restoreChannel.harness,
                `timed-out session/${action} on empty channel`,
              );
            } else {
              armRestoreSettlementGrace(restoreChannel, req.sessionId, action);
            }
            reject(
              new SessionRestoreTimeoutError(
                req.sessionId,
                action,
                sessionRestoreTimeoutMs,
              ),
            );
          }, sessionRestoreTimeoutMs);
          timer.unref();
          void observedRestore.then(
            (value) => {
              if (restoreLifecycle.phase === 'active') {
                clearTimeout(timer);
                resolve(value);
                return;
              }
              void settleAbandonedRestore(restoreChannel, 'success');
            },
            (error: unknown) => {
              if (restoreLifecycle.phase === 'active') {
                clearTimeout(timer);
                reject(error);
                return;
              }
              void settleAbandonedRestore(restoreChannel, 'failure');
            },
          );
        });
        try {
          assertEngineReceipt(state, engine);
        } catch (error) {
          restoreLifecycle.phase = 'abandoned';
          restoreChannel.pendingRestoreIds.delete(req.sessionId);
          restoreChannel.client.markRestoreAbandoned(req.sessionId);
          pendingRestoreEvents.delete(req.sessionId);
          restoreEvents.close();
          restoreChannel.unsettledAbandonedRestores.add(req.sessionId);
          void settleAbandonedRestore(restoreChannel, 'success');
          throw error;
        }
        if (action === 'load' && historyReplay === 'response') {
          const extracted = extractLoadReplayResponse(state);
          state = extracted.state;
          replayUpdates = extracted.updates;
          replayPartial = extracted.partial;
          replayError = extracted.replayError;
          replayHasMore = extracted.hasMore === true ? true : undefined;
          replayAnchorRecordId = extracted.anchorRecordId;
        }
        const restoreHint = takeRestoreAskUserQuestionHint(state);
        restoreAskUserQuestionHint = restoreHint.hint;
        state = restoreHint.state;
      } catch (err) {
        if (restoreLifecycle.phase === 'abandoned') throw err;
        if (err instanceof SessionRestoreTimeoutError) throw err;
        restoreEvents.close();
        if (isAcpSessionResourceNotFound(err, req.sessionId)) {
          if (
            !ci.harness.isDying &&
            harness.hasNoChannelWork(ci.harness, {
              ignoreRestoreId: req.sessionId,
            })
          ) {
            await harness.startIdleTimer(
              ci.harness,
              `session ${action} not found`,
              { ignoreRestoreId: req.sessionId },
            );
          }
          throw new SessionNotFoundError(req.sessionId);
        }
        await harness.retireChannelOnTimeout(
          ci.harness,
          err,
          `session ${action} timeout`,
        );
        if (!ci.harness.isDying) {
          ci.harness.emptyReapPending = harness.hasNoChannelWork(ci.harness, {
            ignoreRestoreId: req.sessionId,
          });
          if (ci.harness.emptyReapPending) {
            ci.harness.isDying = true;
          }
        }
        throw err;
      }

      if (shuttingDown) {
        restoreEvents.close();
        throw new Error('AcpSessionBridge is shutting down');
      }
      if (ci.harness.isDying || !harness.has(ci.harness)) {
        restoreEvents.close();
        throw new Error(
          `Session ${req.sessionId} restored on a closed agent channel`,
        );
      }
      const racedEntry = byId.get(req.sessionId);
      if (racedEntry) {
        restoreEvents.close();
        assertAttachableSessionEntry(req.sessionId, racedEntry);
        // Self + any coalescers we accumulated while the restore was
        // in flight. Coalescers must not bump attachCount themselves
        // (they read it off the registered entry on the next tick).
        // 日本語: 自分自身 + 復元中に溜まった合流者の分。合流者は自分で attachCount を増やしてはならない
        // （次のティックで登録済みエントリから読む）。
        racedEntry.attachCount += 1 + coalesceState.count;
        const clientId = registerClient(racedEntry, req.clientId);
        recordAttachRef(racedEntry, clientId);
        let previousApprovalMode: ApprovalMode | undefined;
        if (req.approvalMode) {
          try {
            const result = await applyApprovalMode(
              racedEntry,
              req.approvalMode,
              false,
              clientId,
            );
            previousApprovalMode = result.previous;
          } catch (err) {
            await rollbackAttachRegistration(
              racedEntry,
              clientId,
              1 + coalesceState.count,
            );
            throw err;
          }
          try {
            assertAttachableSessionEntry(req.sessionId, racedEntry);
          } catch (error) {
            await rollbackApprovalModeForRejectedAttach(
              racedEntry,
              previousApprovalMode,
              clientId,
            );
            await rollbackAttachRegistration(
              racedEntry,
              clientId,
              1 + coalesceState.count,
            );
            throw error;
          }
        }
        let restorePromptAdmitted = false;
        if (options.deferRestorePrompt !== true) {
          restorePromptAdmitted = deferOrFireRestoreAskUserQuestionPrompt(
            racedEntry,
            restoreAskUserQuestionHint,
            req.clientId,
            clientId,
            options,
          );
        }
        const sourcePersisted = await applyRestoreSourceIfMissing(
          racedEntry,
          req,
        );
        try {
          await refreshGeneratedUiStatus(racedEntry);
          assertAttachableSessionEntry(req.sessionId, racedEntry);
        } catch (error) {
          if (previousApprovalMode !== undefined) {
            await rollbackApprovalModeForRejectedAttach(
              racedEntry,
              previousApprovalMode,
              clientId,
            );
          }
          await rollbackAttachRegistration(
            racedEntry,
            clientId,
            1 + coalesceState.count,
          );
          throw error;
        }
        if (options.deferRestorePrompt === true) {
          restorePromptAdmitted = deferOrFireRestoreAskUserQuestionPrompt(
            racedEntry,
            restoreAskUserQuestionHint,
            req.clientId,
            clientId,
            options,
          );
        }
        // A restore that raced another registration attaches to the live
        // entry; carry the same early artifact snapshot as a fresh restore.
        // 日本語: 別の登録と競合した復元はライブエントリにアタッチする。新規復元と同じ早期の成果物スナップショットを持たせる。
        const racedArtifacts = await racedEntry.artifacts.listRestored();
        return {
          sessionId: racedEntry.sessionId,
          workspaceCwd: racedEntry.workspaceCwd,
          ...(racedEntry.effectiveCwd !== racedEntry.workspaceCwd
            ? { currentCwd: racedEntry.effectiveCwd }
            : {}),
          attached: true,
          clientId,
          createdAt: racedEntry.createdAt,
          ...(racedEntry.generatedUi
            ? { generatedUi: racedEntry.generatedUi }
            : {}),
          ...(racedEntry.sourceType
            ? { sourceType: racedEntry.sourceType }
            : {}),
          ...(racedEntry.sourceId !== undefined
            ? { sourceId: racedEntry.sourceId }
            : {}),
          state: racedEntry.restoreState ?? {},
          ...(racedArtifacts.length > 0 ? { artifacts: racedArtifacts } : {}),
          hasRunningBackgroundTasks: racedEntry.hasRunningBackgroundTasks,
          hasActivePrompt:
            restorePromptAdmitted ||
            racedEntry.promptActive ||
            racedEntry.goalTurnActive === true ||
            !!racedEntry.backgroundTurn,
          ...(racedEntry.backgroundTurn
            ? { backgroundTurn: racedEntry.backgroundTurn }
            : {}),
          ...(sourcePersisted !== undefined ? { sourcePersisted } : {}),
          ...replayFieldsFor(racedEntry, action, liveReplayMode),
        };
      }

      const entry = createSessionEntry(
        ci,
        req.sessionId,
        workspaceKey,
        restoreEvents,
        {
          drainEarlyEvents: replayUpdates.length === 0,
          lifecycleReason: action,
          // Re-seed the persisted parent lineage the caller recovered from the
          // transcript, so a restored sub-session's status reports its parent.
          // 日本語: 呼び出し元がトランスクリプトから回収した永続化済みの親の系譜を再設定し、復元したサブセッションの状態が親を報告するようにする。
          ...(req.parentSessionId
            ? { parentSessionId: req.parentSessionId }
            : {}),
          ...(req.sourceType ? { sourceType: req.sourceType } : {}),
          ...(req.sourceId !== undefined ? { sourceId: req.sourceId } : {}),
        },
      );
      releaseAdmissionOnce();
      const restoredArtifactSnapshot = restoredArtifactSnapshotFromState(state);
      const publicState = publicRestoreState(state);
      entry.restoreState = publicState;
      entry.backgroundTurn = parseBackgroundNotificationTurn(
        state._meta?.['backgroundTurn'],
      );
      if (typeof state._meta?.['hasRunningBackgroundTasks'] === 'boolean') {
        entry.hasRunningBackgroundTasks =
          state._meta['hasRunningBackgroundTasks'];
      }
      if (replayPartial === true) {
        entry.restoreReplayPartial = true;
      }
      if (replayError !== undefined) {
        entry.restoreReplayError = replayError;
      }
      if (replayHasMore === true) {
        entry.restoreHistoryHasMore = true;
      }
      if (replayAnchorRecordId !== undefined) {
        entry.restoreHistoryAnchorRecordId = replayAnchorRecordId;
      }
      seedSnapshotCaches(entry, publicState);
      const deferArtifactWorkspace = isReservedStandaloneSessionSourceType(
        entry.sourceType,
      );
      const artifactRestoreWarnings: string[] = [];
      if (deferArtifactWorkspace) {
        artifactRestoreWarnings.push(
          ...(await entry.artifacts.restore(restoredArtifactSnapshot, {
            workspaceAccess: 'metadata-only',
          })),
        );
      } else {
        artifactRestoreWarnings.push(
          ...(await entry.artifacts.restore(restoredArtifactSnapshot)),
        );
      }
      const legacyOnlyDrop = entry.artifacts.consumeLegacyOnlyRestore();
      for (const warning of artifactRestoreWarnings) {
        writeStderrLine(
          `[artifacts] session=${entry.sessionId} action=restore_warning warning=${JSON.stringify(
            warning,
          )}`,
        );
      }
      const artifactRestoreFailed =
        legacyOnlyDrop ||
        artifactRestoreWarnings.some((warning) =>
          isArtifactRestoreFailureWarning(warning),
        );
      if (deferArtifactWorkspace) {
        entry.pendingArtifactRestore = {
          ...(restoredArtifactSnapshot !== undefined
            ? { snapshot: restoredArtifactSnapshot }
            : {}),
          replayUpdates:
            restoredArtifactSnapshot === undefined || artifactRestoreFailed
              ? replayUpdates
              : [],
          warnings: artifactRestoreWarnings,
        };
      }
      if (replayUpdates.length > 0) {
        await ci.client.seedSessionUpdates(entry, replayUpdates, {
          ingestArtifacts:
            !deferArtifactWorkspace &&
            (restoredArtifactSnapshot === undefined || artifactRestoreFailed),
        });
        if (
          historyPageSize !== undefined &&
          entry.events
            .snapshotReplay()
            ?.compactedTurns.some((event) => event.type === 'history_truncated')
        ) {
          entry.restoreHistoryHasMore = true;
        }
        ci.client.drainEarlyEvents(entry.sessionId, entry);
      }
      assertAttachableSessionEntry(req.sessionId, entry);
      const clientId = registerClient(entry, req.clientId);
      let previousApprovalMode: ApprovalMode | undefined;
      if (req.approvalMode) {
        previousApprovalMode = await applyApprovalModeForAttach(
          entry,
          req.approvalMode,
          clientId,
        );
        assertAttachableSessionEntry(req.sessionId, entry);
      }
      // Fold synchronous coalesce reservations into the new entry's
      // `attachCount`. By this point all coalescers that beat us must
      // have hit the inFlightRestores branch and bumped
      // `coalesceState.count`; later coalescers will hit the byId
      // early-return path instead and increment `entry.attachCount`
      // directly.
      // 日本語
      // 同期的な合流予約を新しいエントリの `attachCount` に畳み込む。この時点で、こちらより先に来た合流者はすべて
      // inFlightRestores の分岐に当たって `coalesceState.count` を増やしているはず。後から来た合流者は byId の早期リターン経路に
      // 当たり、`entry.attachCount` を直接増やす。
      entry.attachCount = coalesceState.count;
      registeredEntry = entry;
      let restorePromptAdmitted = false;
      if (options.deferRestorePrompt !== true) {
        restorePromptAdmitted = deferOrFireRestoreAskUserQuestionPrompt(
          entry,
          restoreAskUserQuestionHint,
          req.clientId,
          clientId,
          options,
        );
      }
      const sourcePersisted = entry.sourceType
        ? await persistSessionSource(entry, daemonOwnedStandaloneRestore)
        : undefined;
      try {
        await refreshGeneratedUiStatus(entry);
        assertAttachableSessionEntry(req.sessionId, entry);
      } catch (error) {
        if (previousApprovalMode !== undefined) {
          await rollbackApprovalModeForRejectedAttach(
            entry,
            previousApprovalMode,
            clientId,
          );
        }
        await rollbackAttachRegistration(entry, clientId);
        throw error;
      }
      if (options.deferRestorePrompt === true) {
        restorePromptAdmitted = deferOrFireRestoreAskUserQuestionPrompt(
          entry,
          restoreAskUserQuestionHint,
          req.clientId,
          clientId,
          options,
        );
      }
      const restoredArtifacts = await entry.artifacts.listRestored();
      // Explicit `session/load` / `session/resume` is "give me THIS
      // id"; it must NOT become the implicit attach target for
      // subsequent omitted-id `POST /session` callers under `single`
      // scope. Those callers asked for "any default", and silently
      // joining a restored live history would surprise them.
      // `defaultEntry` is reserved for sessions created through
      // `doSpawn` under `'single'` scope.
      // 日本語
      // 明示的な `session/load` / `session/resume` は「この ID をくれ」という要求であり、`single` スコープで ID を省略した後続の
      // `POST /session` 呼び出し元の暗黙のアタッチ先になってはならない。それらの呼び出し元は「何か既定のもの」を求めたのであって、
      // 復元されたライブ履歴に黙って参加させると驚かせてしまう。`defaultEntry` は `'single'` スコープで `doSpawn` により作成された
      // セッション専用。
      return {
        sessionId: entry.sessionId,
        workspaceCwd: entry.workspaceCwd,
        attached: false,
        clientId,
        createdAt: entry.createdAt,
        ...(entry.generatedUi ? { generatedUi: entry.generatedUi } : {}),
        ...(entry.sourceType ? { sourceType: entry.sourceType } : {}),
        ...(entry.sourceId !== undefined ? { sourceId: entry.sourceId } : {}),
        ...(sourcePersisted !== undefined ? { sourcePersisted } : {}),
        state: entry.restoreState ?? {},
        ...(deferArtifactWorkspace || artifactRestoreWarnings.length > 0
          ? { artifactWarnings: artifactRestoreWarnings }
          : {}),
        ...(restoredArtifacts.length > 0
          ? { artifacts: restoredArtifacts }
          : {}),
        hasRunningBackgroundTasks: entry.hasRunningBackgroundTasks,
        hasActivePrompt:
          restorePromptAdmitted ||
          entry.promptActive ||
          entry.goalTurnActive === true ||
          !!entry.backgroundTurn,
        ...(entry.backgroundTurn
          ? { backgroundTurn: entry.backgroundTurn }
          : {}),
        ...replayFieldsFor(entry, action, liveReplayMode),
      };
    })().finally(async () => {
      if (restoreLifecycle.phase === 'abandoned') return;
      releaseAdmissionOnce();
      ci?.pendingRestoreIds.delete(req.sessionId);
      // A restore admitted before a quarantine began lands a settled session
      // on the quarantined channel.
      // 日本語: 隔離開始前に受理された復元は、隔離中のチャネルに決着済みのセッションを置くことになる。
      if (ci) drainQuarantinedChannel(ci);
      // Pair with `markRestoreInFlight`. Once the IIFE settles, either
      // `createSessionEntry` ran (`drainEarlyEvents` already cleared
      // the tombstone) or the restore failed (handled below).
      // 日本語: `markRestoreInFlight` と対になる。IIFE が決着した時点で、`createSessionEntry` が実行された（`drainEarlyEvents` が
      // すでに墓標をクリア済み）か、復元が失敗した（下で処理）かのどちらか。
      ci?.client.clearRestoreInFlight(req.sessionId);
      pendingRestoreEvents.delete(req.sessionId);
      if (!registeredEntry) {
        restoreEvents.close();
        let removedRestoreEntry = false;
        const restoreEntry = byId.get(req.sessionId);
        if (restoreEntry?.events === restoreEvents) {
          byId.delete(req.sessionId);
          await restoreEntry.attachments.close().catch((error) => {
            writeStderrLine(
              `qwen serve: failed to close attachments after restoring session ${JSON.stringify(req.sessionId)}: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
          ci?.sessionIds.delete(req.sessionId);
          emitSessionLifecycle({
            type: 'removed',
            sessionId: req.sessionId,
            workspaceCwd: restoreEntry.workspaceCwd,
            reason: 'restore_failed',
          });
          removedRestoreEntry = true;
        }
        if (
          removedRestoreEntry &&
          ci &&
          harness.hasNoChannelWork(ci.harness, {
            ignoreRestoreId: req.sessionId,
          })
        ) {
          ci.harness.emptyReapPending = true;
          ci.harness.isDying = true;
        }
        // On restore failure, purge any guardrail events that the
        // child buffered during this restore window AND re-tombstone
        // the id. Without this, a subsequent successful restore for
        // the same id within 60s would drain stale frames into the
        // new session. `markSessionClosed` already does both: refresh
        // tombstone + delete `earlyEvents[id]`.
        // 日本語
        // 復元失敗時は、この復元期間中に子がバッファしたガードレールイベントを破棄し、かつ ID に墓標を付け直す。これが無いと、
        // 60 秒以内に同じ ID の復元が成功した場合に古いフレームが新しいセッションへ流れ込む。`markSessionClosed` はすでに両方を
        // 行う: 墓標の更新 + `earlyEvents[id]` の削除。
        ci?.client.markSessionClosed(req.sessionId);
      }
      if (ci) {
        await harness.reapPendingEmptyChannel(ci.harness);
      }
    });

    void promise.then(
      () => {
        if (restoreLifecycle.phase === 'active') {
          telemetry.event('session.restore.public_result', {
            'qwen-code.daemon.session_restore.action': action,
            'qwen-code.daemon.session_restore.result': 'success',
            'qwen-code.daemon.session_restore.timeout_ms':
              sessionRestoreTimeoutMs,
            ...(ci ? { 'qwen-code.daemon.acp_channel.id': ci.id } : {}),
            'session.id': req.sessionId,
          });
          resolveSettlement();
        }
      },
      () => {
        if (restoreLifecycle.phase === 'active') {
          telemetry.event('session.restore.public_result', {
            'qwen-code.daemon.session_restore.action': action,
            'qwen-code.daemon.session_restore.result': 'failure',
            'qwen-code.daemon.session_restore.timeout_ms':
              sessionRestoreTimeoutMs,
            ...(ci ? { 'qwen-code.daemon.acp_channel.id': ci.id } : {}),
            'session.id': req.sessionId,
          });
          resolveSettlement();
        }
      },
    );

    inFlightRestores.set(req.sessionId, {
      action,
      historyReplay,
      ...(historyPageSize !== undefined ? { historyPageSize } : {}),
      liveReplayMode,
      hideInheritedHistory,
      publicPromise: promise,
      settlementPromise,
      lifecycle: restoreLifecycle,
      coalesceState,
    });
    void settlementPromise.finally(() => {
      const current = inFlightRestores.get(req.sessionId);
      if (current?.settlementPromise === settlementPromise) {
        inFlightRestores.delete(req.sessionId);
        // Delete BEFORE settling: `hasNoChannelWork` counts in-flight
        // restores as channel work, so this restore's own entry would
        // otherwise block the reap of a channel it left empty.
        // 日本語: 決着「前に」削除する: `hasNoChannelWork` は進行中の復元をチャネルの作業として数えるので、さもないとこの復元自身の
        // エントリが、自分が空にしたチャネルの回収を阻止してしまう。
        if (ci) void harness.startIdleTimer(ci.harness, 'session restore');
        void harness.settleReleasedRuntimeWork('session restore');
      }
    });
    return await promise;
  }

  // 【補足】closeSessionImpl: セッションの明示的クローズ（closeSession / killSession / 自動クローズ）の実体。
  // 1) closing を立てて新規受付を止め、保留中の権限要求を解決する。
  // 2) ACP の子へクローズを通知（notifyAgentSessionClose）し、拒否されたらセッションを生かしたまま例外を返す。
  // 3) 保留プロンプトの終端を発行し、session_closed を発行してバスを閉じ、添付・成果物を片付け、byId から除去する。
  // 4) チャネルが空になればアイドルタイマーを開始する。
  async function closeSessionImpl(
    sessionId: string,
    context?: BridgeClientRequestContext,
    closeOpts?: CloseSessionOpts,
    retirement?: SessionRetirementIdentity,
  ): Promise<void> {
    if (closeOpts?.cause !== 'workspace_runtime_stop')
      assertRuntimeNotStopping();
    const entry = byId.get(sessionId);
    if (!entry) throw new SessionNotFoundError(sessionId);
    const forDeletion = closeOpts?.forDeletion === true;
    if (entry.closing && !(forDeletion && entry.deleteCloseUnconfirmed)) {
      throw new SessionNotFoundError(
        sessionId,
        'The session is already closing',
        'session_closing',
      );
    }
    if (
      closeOpts?.requireIdle === true &&
      entryActiveWorkState(entry) !== 'idle'
    ) {
      throw new SessionBusyError(
        sessionId,
        `Session ${sessionId} has active or unconfirmed work`,
      );
    }
    if (closeOpts?.closeIfUnheld === true) {
      if (context?.clientId !== undefined) {
        resolveTrustedClientId(entry, context.clientId);
      }
      if (entry.activeWorkCloseInFlight) return;
      await closeIfChildUnheld(entry, {
        trigger: closeOpts.reason ?? 'conditional_close',
        closeReason: closeOpts.reason ?? 'client_close',
        allowCondemnedOwnerClose: false,
        context,
        closeOpts,
      });
      return;
    }
    let originatorClientId: string | undefined;
    if (context?.clientId !== undefined) {
      originatorClientId = resolveTrustedClientId(entry, context.clientId);
    }
    if (retirement) retirementLedger?.begin(retirement);
    entry.closing = true;
    delete entry.deleteCloseUnconfirmed;
    // DAEMON-005: remember the deferred-close stamp before clearing it. If the
    // child refuses the close, the session is still alive and may need the
    // grace window again once the prompt settles and no subscriber remains.
    // 日本語: DAEMON-005: クリアする前に延期クローズの記録を覚えておく。子がクローズを拒否した場合、セッションはまだ生きており、
    // プロンプトが決着して購読者がいなくなったら再び猶予期間が必要になるかもしれない。
    const deferredCloseStamp = entry.promptSettledAt;
    clearPromptSettledClose(entry);
    const reason = closeOpts?.reason ?? 'client_close';
    writeStderrLine(
      `qwen serve: closing session ${JSON.stringify(sessionId)}` +
        ` (reason: ${reason})` +
        (originatorClientId
          ? ` by client ${JSON.stringify(originatorClientId)}`
          : ''),
    );
    telemetry.event('session.close', {
      'qwen-code.daemon.bridge.operation': 'session.close',
      'session.id': sessionId,
      'session.close.reason': reason,
    });
    // HAZARD: Resolve the channel via `channelInfoForEntry(entry)` (search
    // `aliveChannels` for the entry's actual channel) instead of the
    // module-scoped `channelInfo` (the CURRENT attach target). The two
    // diverge during the channel-overlap window — A dying, B freshly
    // spawned as `channelInfo` — where capturing `channelInfo` would
    // (1) skip the `sessionIds.delete()` since `B.channel !==
    // entry.channel`, and (2) call `markSessionClosed` on B's client
    // instead of A's. The regression test is single-channel smoke only
    // and WILL NOT fail if this reverts to module-scoped channelInfo.
    // Keep `channelInfoForEntry(entry)` until a deterministic overlap
    // test lands.
    // 日本語
    // 危険（HAZARD）: チャネルは、モジュールスコープの `channelInfo`（現在のアタッチ先）ではなく `channelInfoForEntry(entry)`
    // （`aliveChannels` からエントリの実際のチャネルを探す）で解決すること。両者はチャネルの重なり期間 — A が終了中で、B が新しく
    // 起動され `channelInfo` になっている — に食い違い、`channelInfo` を使うと (1) `B.channel !== entry.channel` なので
    // `sessionIds.delete()` を飛ばし、(2) A ではなく B のクライアントで `markSessionClosed` を呼んでしまう。回帰テストは単一チャネルの
    // 疎通確認だけなので、これがモジュールスコープの channelInfo に戻っても失敗しない。決定的な重なりテストができるまで
    // `channelInfoForEntry(entry)` を維持すること。
    const ci = channelInfoForEntry(entry);
    if (!ci) {
      writeStderrLine(
        `qwen serve: closeSession channelInfoForEntry returned undefined ` +
          `for session ${JSON.stringify(sessionId)} — channel cleanup skipped (entry's channel already torn down)`,
      );
    }
    let agentSessionClosed = false;
    const requireIdle = closeOpts?.requireIdle === true;
    try {
      // Resolve permission waits before asking the agent to drain active turns;
      // otherwise a turn blocked in requestPermission can deadlock close.
      // 日本語: エージェントにアクティブなターンの排出を依頼する前に権限待ちを解決する。さもないと requestPermission で
      // ブロックされたターンがクローズをデッドロックさせうる。
      if (!requireIdle) {
        permissionMediator.forgetSession(sessionId);
        entry.pendingPermissionIds.clear();
        entry.pendingInteractions.clear();
      }
      agentSessionClosed = await notifyAgentSessionClose(
        entry,
        ci,
        'closeSession',
        {
          throwOnFailure: true,
          requireFlush: forDeletion || closeOpts?.requireAgentClose === true,
          onlyIfUnheld: requireIdle,
          cancelReason:
            closeOpts?.cause === 'workspace_runtime_stop'
              ? undefined
              : closeOpts?.cancelReason,
          ...(!forDeletion && closeOpts?.agentCloseTimeoutMs !== undefined
            ? { timeoutMs: closeOpts.agentCloseTimeoutMs }
            : {}),
          ...(retirement
            ? {
                retirement,
                receiptTimeoutMs: RETIREMENT_NATIVE_RECEIPT_WAIT_MS,
              }
            : {}),
        },
      );
      if (
        (forDeletion || closeOpts?.cause === 'workspace_runtime_stop') &&
        !agentSessionClosed
      ) {
        throw new RequestError(
          -32603,
          'Agent did not acknowledge session close',
        );
      }
    } catch (error) {
      // A child RequestError is a definitive close refusal: the child kept
      // the session live, so a retry is safe. A transport failure has an
      // unknown outcome because the close RPC may already have succeeded.
      // Terminate that process so its leases become stale and channel-exit
      // cleanup removes every bridge entry it owned.
      // 日本語
      // 子の RequestError は確定的なクローズ拒否: 子はセッションを生かしたままなので、再試行しても安全。トランスポート障害は
      // クローズ RPC がすでに成功している可能性があり結果不明。そのプロセスを終了させてリースを古くし、チャネル終了時の
      // クリーンアップがそれが所有していたブリッジのエントリをすべて除去するようにする。
      const retirementRefused =
        retirement &&
        error instanceof SessionRetirementError &&
        error.code === 'session_retire_unavailable';
      if (retirement && !retirementRefused) {
        // The durable fence remains authoritative after any ambiguous close.
        // Do not terminate a shared ACP child and disturb other sessions.
        // 日本語: 曖昧なクローズの後も永続的な保護が正である。共有の ACP の子を終了させて他のセッションを乱してはならない。
        throw error;
      }
      if (retirementRefused || isDefinitiveAcpRequestError(error)) {
        if (retirementRefused) retirementLedger?.releaseNotStarted(retirement);
        entry.closing = false;
        // DAEMON-005: the child refused the close and the session remains live.
        // Restore the prompt-settled grace stamp so the grace window continues
        // to hold the session open and a reconnecting poll-based client can
        // still cancel the deferred close. Do not re-arm the timer here: the
        // deferred-close path would just call closeSessionImpl again and be
        // refused again. The idle reaper closes the session once the grace
        // window expires.
        // 日本語
        // DAEMON-005: 子がクローズを拒否し、セッションは生きたまま。プロンプト決着後の猶予の記録を元に戻し、猶予期間が引き続き
        // セッションを開いたままにし、再接続するポーリング型クライアントが延期クローズを取り消せるようにする。ここでタイマーは
        // 再設定しない: 延期クローズの経路は closeSessionImpl を再び呼んで、また拒否されるだけ。猶予期間が切れたらアイドル回収処理が
        // セッションを閉じる。
        if (deferredCloseStamp !== null) {
          entry.promptSettledAt = deferredCloseStamp;
        }
      } else if (forDeletion) {
        entry.deleteCloseUnconfirmed = true;
      } else if (ci) {
        await harness.killChannelWithLog(
          ci.harness,
          `recover unknown close outcome for session ${JSON.stringify(sessionId)}`,
        );
      } else {
        entry.closing = false;
      }
      throw error;
    }
    if (requireIdle && !agentSessionClosed) {
      if (retirement) retirementLedger?.releaseNotStarted(retirement);
      entry.closing = false;
      if (deferredCloseStamp !== null) {
        entry.promptSettledAt = deferredCloseStamp;
      }
      if (retirement) {
        throw new SessionRetirementError(
          'session_retire_busy',
          'The native owner refused retirement before starting it',
          retirement,
        );
      }
      throw new SessionBusyError(
        sessionId,
        `Session ${sessionId} has active or unconfirmed work`,
      );
    }
    if (requireIdle) {
      permissionMediator.forgetSession(sessionId);
      entry.pendingPermissionIds.clear();
      entry.pendingInteractions.clear();
    }
    if (defaultEntry === entry) defaultEntry = undefined;
    if (ci && ci.channel === entry.channel) {
      ci.sessionIds.delete(sessionId);
    }
    // Agent-owned state, including the writer lease, is gone before bridge
    // visibility is removed. A failed strict close remains retryable.
    // 日本語: 書き込みリースを含むエージェント所有の状態は、ブリッジから見えなくなる前に消えている。失敗した厳格なクローズは再試行可能なまま。
    if (entry.promptActive) {
      entry.promptActive = false;
      activePromptCounter--;
      touchActivity(entry);
    }
    byId.delete(sessionId);
    telemetry.metrics?.sessionLifecycle('close');
    emitSessionLifecycle({
      type: 'removed',
      sessionId,
      workspaceCwd: entry.workspaceCwd,
      reason,
    });
    // Tombstone the closed sessionId so any late `extNotification`
    // from the (now-defunct) child can't seed the early-event buffer
    // and leak into a future load/resume of the same persisted id.
    // 日本語: クローズした sessionId に墓標を付け、（もう存在しない）子から遅れて届く `extNotification` が早期イベントバッファに
    // 入り込み、同じ永続化 ID の将来の load/resume に漏れないようにする。
    ci?.client.markSessionClosed(sessionId);
    // DAEMON-002/005: publish the formal terminal for every still-pending
    // prompt (active AND queued) before `session_closed` and the bus close
    // below — afterwards the bus swallows publishes and subscribers keyed
    // on promptId would never see a turn terminal.
    // 日本語: DAEMON-002/005: 下の `session_closed` とバスのクローズより前に、まだ保留中のすべてのプロンプト（アクティブも
    // キュー待ちも）の正式な終端を発行する — その後はバスが発行を握りつぶし、promptId で待つ購読者はターンの終端を見られなくなる。
    flushPromptTerminals(
      entry,
      'session_closed',
      'session closed before the prompt completed',
    );
    try {
      entry.events.publish({
        type: 'session_closed',
        data: {
          sessionId,
          reason,
          ...(closeOpts?.cause ? { cause: closeOpts.cause } : {}),
          // `data.closedBy` is kept for back-compat with existing
          // wire consumers; new code should read envelope-level
          // `originatorClientId` (matches `session_metadata_updated`,
          // `model_switched`, `approval_mode_changed`, etc.).
          // 日本語: `data.closedBy` は既存のワイヤ利用者との後方互換のために残している。新しいコードはエンベロープの
          // `originatorClientId`（`session_metadata_updated`、`model_switched`、`approval_mode_changed` などと同じ）を読むこと。
          ...(originatorClientId ? { closedBy: originatorClientId } : {}),
        },
        ...(originatorClientId ? { originatorClientId } : {}),
      });
    } catch {
      /* bus already closed （訳: バスはすでに閉じている） */
    }
    // `session_closed` is terminal. Close the bus before ACP cancel so any
    // late cancellation frames from the agent are intentionally dropped.
    // 日本語: `session_closed` は終端。ACP の cancel より前にバスを閉じ、エージェントから遅れて届くキャンセルのフレームを意図的に捨てる。
    entry.events.close();
    await entry.attachments.close().catch((error) => {
      writeStderrLine(
        `qwen serve: failed to close attachments for session ${JSON.stringify(sessionId)}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    if (!agentSessionClosed) {
      try {
        const cancelActivePrompt = () =>
          telemetry.withSpan(
            'session.close.cancel_active_prompt',
            {
              'qwen-code.daemon.bridge.operation':
                'session.close.cancel_active_prompt',
              'session.id': sessionId,
            },
            async () =>
              await withTimeout(
                entry.connection.cancel({ sessionId }),
                initTimeoutMs,
                'closeSession cancel',
              ),
          );
        if (ci) {
          await harness.withWorkspaceControl(ci.harness, cancelActivePrompt);
        } else {
          await cancelActivePrompt();
        }
      } catch {
        /* no active prompt or session already torn down （訳: アクティブなプロンプトが無いか、セッションはすでに破棄済み） */
      }
    }
    if (ci) {
      await harness.reapPendingEmptyChannel(ci.harness);
      if (!ci.harness.isDying) {
        await harness.startIdleTimer(ci.harness, `closeSession "${sessionId}"`);
      }
    }
  }

  function copyRuntimeStop(
    result: BridgeRuntimeStopResult,
  ): BridgeRuntimeStopResult {
    return {
      ...result,
      channels: result.channels.map((channel) => ({ ...channel })),
      affectedSessionIds: [...result.affectedSessionIds],
      closedSessionIds: [...result.closedSessionIds],
      interruptedSessionIds: [...result.interruptedSessionIds],
      remainingSessionIds: [...result.remainingSessionIds],
    };
  }

  // Every live channel, workspace control first. （訳: すべてのライブチャネル。ワークスペース制御を先頭にする）
  function runtimeStopTargets(): ChannelInfo[] {
    const control = liveChannelInfo();
    return liveChannelInfos().sort(
      (a, b) => Number(b === control) - Number(a === control),
    );
  }

  function runtimeStopSnapshot(): BridgeRuntimeStopSnapshot {
    const channels = runtimeStopTargets();
    const blockedReasons: string[] = [];
    if (
      shuttingDown ||
      runtimeStop ||
      [...harness.values()].some((c) => c.isDying) ||
      // A quarantined channel is already on its way out, and one whose
      // process tree the registry has not released yet is not gone.
      // 日本語: 隔離中のチャネルはすでに退場途中で、レジストリがプロセスツリーをまだ解放していないチャネルは消えていない。
      [...channelInfos()].some((c) => c.quarantine !== undefined) ||
      releasingQuarantines.size > 0
    )
      blockedReasons.push('stopping');
    if (channels.length === 0) blockedReasons.push('not_live');
    else if (channels.some((ci) => !ci.channel.registryReleased))
      blockedReasons.push('release_unavailable');
    if (
      [...harness.startups()].length ||
      inFlightSpawns.size ||
      inFlightRestores.size ||
      abandonedNewSessionSettlements.size ||
      harness.runtimeOperationReservations ||
      harness.pendingKeepAliveCount ||
      inFlightSessionIdReservations.size ||
      abandonedSessionIdReservations.size ||
      channels.some(
        (ci) => ci.sessionSpawnsInFlight || ci.pendingRestoreIds.size,
      )
    )
      blockedReasons.push('session_start_pending');
    if (
      channels.some(
        (ci) =>
          ci.harness.workspaceControlInFlight ||
          ci.workspaceMcpDiscoveryInFlight ||
          ci.workspaceMcpAuthenticationServerNames.size,
      )
    )
      blockedReasons.push('workspace_control_pending');
    if (
      [...byId.values()].some(
        (e) =>
          isClosingOrAuthorizingClose(e) ||
          resetPendingSessions.has(e.sessionId),
      )
    )
      blockedReasons.push('session_closing');
    return {
      ...(channels[0] ? { channelId: channels[0].id } : {}),
      // Epochs are allocated monotonically, so a channel started after this
      // snapshot always raises the newest one and stales its confirmation.
      // 日本語: epoch は単調に割り当てられるので、このスナップショット後に起動したチャネルは常に最新の epoch を引き上げ、確認を古くする。
      runtimeEpoch:
        channels.length > 0
          ? Math.max(...channels.map((ci) => ci.harness.runtimeEpoch))
          : harness.epoch,
      channels: channels.map((ci) => ({
        channelId: ci.id,
        runtimeEpoch: ci.harness.runtimeEpoch,
        ...(ci.harness.executionEngine
          ? { executionEngine: ci.harness.executionEngine }
          : {}),
      })),
      stopToken: runtimeStopToken,
      blockedReasons,
      sessions: [...byId.values()].map((entry) => {
        const summary = toSessionSummary(entry);
        return {
          sessionId: entry.sessionId,
          displayName: summary.displayName,
          hasActivePrompt: summary.hasActivePrompt,
          queuedPrompts:
            entry.pendingPromptList.filter((p) => p.state === 'queued').length +
            entry.midTurnMessageQueue.length,
          isWaitingForPermission: summary.isWaitingForPermission === true,
          isWaitingForUserQuestion: summary.isWaitingForUserQuestion === true,
          ...(summary.hasRunningBackgroundTasks !== undefined
            ? { hasRunningBackgroundTasks: summary.hasRunningBackgroundTasks }
            : {}),
        };
      }),
      ...(lastRuntimeStop
        ? { lastStop: copyRuntimeStop(lastRuntimeStop) }
        : {}),
    };
  }

  // 【補足】stopWorkspaceRuntime: ワークスペースランタイム全体の停止（runtimeStop）。新規受付を止め、全チャネルを排出・終了させ、
  // その進捗をスナップショット（runtimeStopSnapshot）として報告できるようにする。マルチワークスペースのデーモンがランタイムを
  // 取り外す際に使う【推測】。
  function stopWorkspaceRuntime(
    request: BridgeRuntimeStopRequest,
    timeoutMs = 60_000,
  ): Promise<BridgeRuntimeStopResult> {
    if (
      lastRuntimeStop?.stopToken === request.expectedStopToken &&
      lastRuntimeStop.channelId === request.expectedChannelId &&
      lastRuntimeStop.runtimeEpoch === request.expectedRuntimeEpoch
    ) {
      return (
        runtimeStop?.promise ??
        Promise.resolve(copyRuntimeStop(lastRuntimeStop))
      );
    }
    const snapshot = runtimeStopSnapshot();
    const ids = snapshot.sessions.map((session) => session.sessionId).sort();
    if (
      request.confirmInterruptions !== true ||
      snapshot.stopToken !== request.expectedStopToken ||
      snapshot.channelId !== request.expectedChannelId ||
      snapshot.runtimeEpoch !== request.expectedRuntimeEpoch ||
      JSON.stringify(ids) !==
        JSON.stringify([...request.expectedSessionIds].sort())
    ) {
      throw new WorkspaceRuntimeStopError('workspace_runtime_stop_stale');
    }
    if (
      snapshot.blockedReasons.length ||
      !Number.isFinite(timeoutMs) ||
      timeoutMs <= 0
    ) {
      throw new WorkspaceRuntimeStopError('workspace_runtime_stop_blocked');
    }
    const channels = runtimeStopTargets();
    const released = Promise.all(
      channels.map((ci) => ci.channel.registryReleased!),
    );
    const receipt: BridgeRuntimeStopResult = {
      channelId: snapshot.channelId!,
      runtimeEpoch: snapshot.runtimeEpoch,
      channels: snapshot.channels.map((channel) => ({ ...channel })),
      stopToken: runtimeStopToken,
      state: 'stopping',
      stopped: false,
      released: false,
      affectedSessionIds: ids,
      closedSessionIds: [],
      interruptedSessionIds: [],
      remainingSessionIds: [...ids],
    };
    lastRuntimeStop = receipt;
    runtimeStopToken = randomUUID();
    harness.cancelIdleTimer();
    const deadline = Date.now() + timeoutMs;
    const operation = {
      channels,
      promise: Promise.resolve(receipt),
      completion: Promise.resolve(receipt),
    };
    runtimeStop = operation;
    void released.then(() => {
      receipt.released = true;
    });
    operation.completion = Promise.resolve().then(async () => {
      try {
        for (const sessionId of ids) {
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) {
            receipt.state = 'incomplete';
            receipt.error =
              'Session close budget exhausted; remaining sessions were not closed.';
            return copyRuntimeStop(receipt);
          }
          receipt.interruptedSessionIds.push(sessionId);
          try {
            await closeSessionImpl(sessionId, undefined, {
              cause: 'workspace_runtime_stop',
              requireAgentClose: true,
              agentCloseTimeoutMs: Math.min(initTimeoutMs, remainingMs),
            });
            receipt.closedSessionIds.push(sessionId);
            receipt.remainingSessionIds = receipt.remainingSessionIds.filter(
              (id) => id !== sessionId,
            );
          } catch (error) {
            receipt.error =
              error instanceof Error ? error.message : String(error);
            const exited = channels.filter(
              (ci) => ci.harness.isDying || !harness.has(ci.harness),
            );
            if (exited.length > 0) {
              // Root exit/transport failure can precede the owned descendants. （訳: ルートの終了/トランスポート障害は、所有する子孫プロセスより先に起きうる）
              await Promise.all(
                exited.map((ci) => ci.channel.registryReleased),
              );
              receipt.remainingSessionIds = ids.filter((id) => byId.has(id));
              receipt.interruptedSessionIds = ids.filter(
                (id) =>
                  receipt.interruptedSessionIds.includes(id) || !byId.has(id),
              );
            }
            receipt.state = 'incomplete';
            return copyRuntimeStop(receipt);
          }
        }
        const failure = (
          await Promise.allSettled(
            channels.map((ci) => harness.stopChannel(ci.harness)),
          )
        ).find((result) => result.status === 'rejected');
        if (failure) {
          receipt.state = 'failed';
          receipt.error =
            failure.reason instanceof Error
              ? failure.reason.message
              : String(failure.reason);
        }
        await released;
        receipt.state = 'stopped';
        receipt.stopped = true;
        return copyRuntimeStop(receipt);
      } finally {
        if (runtimeStop === operation) runtimeStop = undefined;
        // The stop cancelled idle timers; channels it left running return to
        // the idle policy.
        // 日本語: 停止処理はアイドルタイマーを取り消した。停止で動いたまま残ったチャネルはアイドルポリシーに戻る。
        for (const ci of channels) {
          if (!ci.harness.isDying && harness.has(ci.harness)) {
            void harness.startIdleTimer(ci.harness, 'workspace runtime stop');
          }
        }
      }
    });
    let timer: ReturnType<typeof setTimeout>;
    operation.promise = Promise.race([
      operation.completion,
      new Promise<BridgeRuntimeStopResult>((resolve) => {
        timer = setTimeout(() => {
          receipt.state = 'failed';
          receipt.error ??=
            'Workspace stop timed out before cleanup completed.';
          resolve(copyRuntimeStop(receipt));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
    return operation.promise;
  }

  startSessionReaper();

  // 【補足】以下はターン途中メッセージ（mid-turn message）キューの補助関数群。ID のリングバッファ管理、通常 FIFO への昇格、
  // アイドル時の未取り出しメッセージの整合（settle）などを行う。
  const rememberMidTurnId = (ring: string[], messageId: string) => {
    ring.push(messageId);
    if (ring.length > MID_TURN_RECONCILIATION_RING_SIZE) {
      ring.splice(0, ring.length - MID_TURN_RECONCILIATION_RING_SIZE);
    }
  };

  const promoteMidTurnMessage = (
    entry: SessionEntry,
    messageId: string,
    text: string,
    originatorClientId?: string,
    content?: readonly BridgePromptContentBlock[],
    eventDetailMode?: LiveReplayMode,
  ): boolean => {
    // Drop references that are already gone BEFORE admission: the admission
    // check throws on the first dead reference, and the fallback would then
    // replace the ENTIRE prompt with the marker, discarding the siblings the
    // store still holds.
    // 日本語: 受付「前に」すでに消えた参照を取り除く: 受付チェックは最初の死んだ参照で例外を投げ、そのフォールバックは
    // プロンプト「全体」をマーカーで置き換えて、ストアがまだ保持している兄弟ブロックまで捨ててしまうため。
    const resolvableBlocks: BridgePromptContentBlock[] = [];
    let degraded = 0;
    for (const block of content ?? []) {
      try {
        entry.attachments.assertReference(block);
        resolvableBlocks.push(block);
      } catch (error) {
        if (!(error instanceof SessionAttachmentReferenceError)) throw error;
        degraded += 1;
      }
    }
    let prompt: BridgePromptContentBlock[] = [
      ...(text ? [{ type: 'text', text } as ContentBlock] : []),
      ...resolvableBlocks,
    ];
    if (degraded > 0) {
      prompt = withAttachmentDegradationMarker(prompt);
    }
    const context = {
      promptId: messageId,
      promotedMidTurn: { originatorClientId },
      onPromptAdmitted: () => {
        rememberMidTurnId(entry.promotedMidTurnMessageIds, messageId);
      },
    };
    const sendFallback = () =>
      bridgeApi.sendPrompt(
        entry.sessionId,
        {
          sessionId: entry.sessionId,
          eventDetailMode,
          prompt: withAttachmentDegradationMarker(
            text ? [{ type: 'text', text } as ContentBlock] : [],
          ),
        },
        undefined,
        context,
      );
    let result: Promise<PromptResponse>;
    try {
      result = bridgeApi.sendPrompt(
        entry.sessionId,
        {
          sessionId: entry.sessionId,
          eventDetailMode,
          prompt,
        },
        undefined,
        context,
      );
    } catch (error) {
      try {
        if (!(error instanceof SessionAttachmentReferenceError)) throw error;
        result = sendFallback();
      } catch (fallbackError) {
        writeStderrLine(
          `[mid-turn] session=${JSON.stringify(entry.sessionId)} failed to run promoted message ${JSON.stringify(messageId)}: ${JSON.stringify(fallbackError instanceof Error ? fallbackError.message : String(fallbackError))}`,
        );
        return false;
      }
    }
    // SessionAttachmentReferenceError can no longer reject this result
    // asynchronously: admission-time reference checks throw synchronously
    // (handled above) and dispatch degrades in place.
    // 日本語: SessionAttachmentReferenceError はもうこの結果を非同期に拒否できない: 受付時の参照チェックは同期的に例外を投げ
    // （上で処理）、送出処理はその場で劣化して続行する。
    void result.catch((error: unknown) => {
      writeStderrLine(
        `[mid-turn] session=${JSON.stringify(entry.sessionId)} failed to run promoted message ${JSON.stringify(messageId)}: ${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
      );
    });
    return true;
  };

  /**
   * Hand back every mid-turn message the turn that just ended never drained:
   * `queueOnly` callers drive their own follow-through, everything else starts
   * through the normal prompt path.
   *
   * 日本語
   * 終わったばかりのターンが取り出さなかったターン途中メッセージをすべて返す: `queueOnly` の呼び出し元は自分で後続処理を行い、
   * それ以外は通常のプロンプト経路で開始する。
   */
  const settleUndrainedMidTurnMessages = (
    entry: SessionEntry,
    messages: readonly MidTurnQueueEntry[],
  ) => {
    for (const message of messages) {
      if (message.queueOnly) {
        try {
          message.onSettledWithoutDrain?.();
        } catch (error) {
          writeStderrLine(
            `[mid-turn] session=${JSON.stringify(entry.sessionId)} failed to hand undrained queue-only message ${JSON.stringify(message.messageId)} back to its caller: ${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
          );
        }
        continue;
      }
      const promoted = promoteMidTurnMessage(
        entry,
        message.messageId,
        message.text,
        message.originatorClientId,
        message.content,
        message.eventDetailMode,
      );
      // Refused (for example on a quarantined channel): the message left the
      // queue without a turn, so take it out of the queue views that showed
      // it. It is not remembered as settled, so a retry is refused again
      // rather than acknowledged.
      // 日本語: 拒否された（例えば隔離中のチャネル）: メッセージはターン無しでキューを離れたので、それを表示していたキューの
      // ビューから取り除く。決着済みとしては記憶しないので、再試行は受領されず再び拒否される。
      if (!promoted && message.originatorClientId) {
        try {
          entry.events.publish({
            type: 'pending_prompt_completed',
            promptId: message.messageId,
            data: {
              sessionId: entry.sessionId,
              promptId: message.messageId,
              state: 'removed',
            },
            originatorClientId: message.originatorClientId,
          });
        } catch {
          /* bus may be closed during session teardown （訳: セッション破棄中はバスが閉じている可能性がある） */
        }
      }
    }
  };

  /**
   * Close the Goal turn's drain window. A Goal turn drains the mid-turn queue
   * from inside the child, so a message enqueued after its last drain would
   * otherwise sit in the queue with nothing scheduled to consume it — the same
   * race the prompt settle already closes. Promoting is the supported path
   * while a Goal is still active: the child's `claimGoalTurn` makes the
   * promoted prompt wait for the permit and run as the next Goal turn.
   *
   * 日本語
   * Goal ターンの取り出し期間を閉じる。Goal ターンは子の内部からターン途中キューを取り出すので、最後の取り出し後にキューに
   * 入ったメッセージは、さもないと消費する予定のものが何も無いままキューに残る — プロンプトの決着がすでに閉じている競合と同じ。
   * Goal がまだアクティブな間は昇格が正規の経路: 子の `claimGoalTurn` が昇格したプロンプトに許可を待たせ、次の Goal ターンとして実行させる。
   */
  const settleMidTurnQueueAfterAutomaticTurn = (sessionId: string) => {
    const entry = byId.get(sessionId);
    if (!entry) return;
    delete entry.sendNowAfterDrains;
    advanceTurnActivity(entry);
    entry.sessionLastSeenAt = Date.now();
    touchActivity(entry);
    // A prompt owns the queue and settles it on its own terminal; a Goal turn
    // that started again already re-armed the child's drain.
    // 日本語: プロンプトはキューを所有し自分の終端で決着させる。再び開始した Goal ターンはすでに子の取り出しを再設定している。
    if (
      entry.goalTurnActive === true ||
      entry.backgroundTurn !== undefined ||
      entry.pendingPromptCount > 0 ||
      entry.closing
    ) {
      return;
    }
    const undrained = entry.midTurnMessageQueue.splice(0);
    if (undrained.length === 0) return;
    settleUndrainedMidTurnMessages(entry, undrained);
  };

  const trustedStandaloneSpawnRequests = new WeakMap<
    BridgeSpawnRequest,
    { dispatched: boolean }
  >();
  // Runtime-added MCP servers live only in the live child. Keep their names
  // so a paired Bridge can tell that the Managed engine cannot reproduce this
  // runtime's configuration.
  // 日本語: 実行時に追加された MCP サーバーはライブの子の中にしか存在しない。その名前を保持し、ペア構成のブリッジが、
  // Managed エンジンではこのランタイムの設定を再現できないと判断できるようにする。
  const runtimeMcpServerNames = new Set<string>();
  let runtimeMcpServerChannelId: string | undefined;
  // 【補足】startSessionGeneration: セッションに紐付くサイド生成（btw のサイド質問、コンテンツ生成など）を ACP 拡張メソッドで開始し、
  // 結果をストリーム用キュー（generation-stream）で呼び出し元へ流す。中断シグナル（AbortSignal）で取り消され、終了時に
  // endSideRequest() で sideRequestCount を戻す。
  function startSessionGeneration(
    sessionId: string,
    prompt: string,
    signal: AbortSignal,
    context?: BridgeClientRequestContext,
    purpose?: 'btw',
  ): AsyncIterable<BridgeGenerationStreamEvent> {
    const entry = byId.get(sessionId);
    if (!entry) throw new SessionNotFoundError(sessionId);
    const info = channelInfoForEntry(entry);
    if (!info || info.harness.isDying)
      throw new SessionNotFoundError(sessionId);
    resolveTrustedClientId(entry, context?.clientId);
    const endSideRequest = beginSideRequest(entry);

    const requestId = randomUUID();
    const queue = new GenerationStreamQueue<BridgeGenerationStreamEvent>(
      GENERATION_STREAM_QUEUE_CAPACITY,
    );
    const request = {
      sessionId,
      connection: entry.connection,
      queue,
      settled: false,
    };
    generationRequests.set(requestId, request);

    const cancel = () => {
      if (request.settled) return;
      request.settled = true;
      generationRequests.delete(requestId);
      queue.close();
      void entry.connection
        .extMethod(SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel, {
          sessionId,
          requestId,
        })
        .catch(() => undefined);
    };
    signal.addEventListener('abort', cancel, { once: true });

    if (signal.aborted) {
      cancel();
      endSideRequest();
      return queue;
    }

    void raceLongLived(
      withTimeout(
        entry.connection.extMethod(
          SERVE_CONTROL_EXT_METHODS.sessionGenerationStart,
          { sessionId, requestId, prompt, ...(purpose ? { purpose } : {}) },
        ),
        purpose === 'btw'
          ? SESSION_BTW_STREAM_TIMEOUT_MS
          : SESSION_GENERATION_TIMEOUT_MS,
        SERVE_CONTROL_EXT_METHODS.sessionGenerationStart,
      ),
      getTransportClosedReject(entry),
    )
      .then((raw) => {
        if (request.settled) return;
        const response = raw as Record<string, unknown>;
        const model = response['model'];
        const modelSource = response['modelSource'];
        if (
          typeof model !== 'string' ||
          (modelSource !== 'fast' && modelSource !== 'main')
        ) {
          throw new Error('Malformed generation completion');
        }
        const accepted = queue.push({
          type: 'done',
          requestId,
          model,
          modelSource,
          ...(typeof response['inputTokens'] === 'number'
            ? { inputTokens: response['inputTokens'] }
            : {}),
          ...(typeof response['outputTokens'] === 'number'
            ? { outputTokens: response['outputTokens'] }
            : {}),
        });
        if (accepted) queue.close();
        else queue.fail(new Error('Generation stream consumer too slow'));
      })
      .catch((error: unknown) => {
        if (!request.settled) {
          queue.fail(error);
          if (purpose === 'btw' && error instanceof BridgeTimeoutError)
            cancel();
        }
      })
      .finally(() => {
        request.settled = true;
        signal.removeEventListener('abort', cancel);
        generationRequests.delete(requestId);
        endSideRequest();
      });

    return queue;
  }

  // 【補足】bridgeApi: AcpSessionBridge インターフェースの実装本体（オブジェクトリテラル）。ここから下のメソッド群
  // （spawnOrAttach / sendPrompt / cancelSession / closeSession / killSession / subscribeEvents / restore 系 など）が
  // HTTP ルート（packages/cli/src/serve/ 配下）から呼ばれる公開 API。上で定義したクロージャ内の状態とヘルパーを使う。
  const bridgeApi: AcpSessionBridge = {
    // Derived once from the frozen overrides and the configured channel
    // factory; immutable for the bridge's lifetime.
    // 日本語: 凍結した上書きと設定されたチャネルファクトリから 1 回だけ導出し、ブリッジの生涯にわたって不変。
    mandatoryLeaseAttested,
    setLiveScreenContextCaptureHandler(handler) {
      liveScreenContextCaptureHandler = handler;
    },
    setLiveTaskToolRequestHandler(handler) {
      liveTaskToolRequestHandler = handler;
    },
    setLiveSpeakToUserHandler(handler) {
      liveSpeakToUserHandler = handler;
    },
    getDaemonStatusSnapshot(): BridgeDaemonStatusSnapshot {
      return {
        limits: {
          maxSessions: maxSessions === Infinity ? null : maxSessions,
          maxPendingPromptsPerSession:
            maxPendingPromptsPerSession === Infinity
              ? null
              : maxPendingPromptsPerSession,
          eventRingSize,
          eventRingMaxBytes,
          compactedReplayMaxBytes,
          maxJournalEvents,
          maxJournalBytes,
          journalGrowth:
            journalGrowthPoolBytes !== undefined
              ? {
                  poolBytes: journalGrowthPoolBytes,
                  hardCapBytes: JOURNAL_GROWTH_HARD_CAP_BYTES,
                }
              : null,
          channelIdleTimeoutMs: harness.configuredChannelIdleTimeoutMs(),
          sessionIdleTimeoutMs,
          sessionPromptSettledCloseGraceMs,
        },
        sessionCount: byId.size,
        pendingPermissionCount: permissionMediator.pendingCount,
        channelLive: liveChannelInfos().length > 0,
        permissionPolicy: permissionMediator.policy,
        sessions: [...byId.values()].map((entry) => {
          const journalLimits = entry.events.journalLimits();
          const retention = entry.events.retentionSnapshot();
          return {
            sessionId: entry.sessionId,
            workspaceCwd: entry.workspaceCwd,
            createdAt: entry.createdAt,
            ...(entry.displayName ? { displayName: entry.displayName } : {}),
            clientCount: entry.clientIds.size,
            subscriberCount: entry.events.subscriberCount,
            attachCount: entry.attachCount,
            pendingPromptCount: entry.pendingPromptCount,
            pendingPermissionCount: entry.pendingPermissionIds.size,
            hasActivePrompt: hasInFlightPromptActivity(entry),
            hasRunningBackgroundTasks: entry.hasRunningBackgroundTasks,
            ...(entry.backgroundTurn
              ? { backgroundTurn: entry.backgroundTurn }
              : {}),
            lastEventId: entry.events.lastEventId,
            eventRingCount: retention.ringCount,
            eventRingBytes: retention.ringBytes,
            ...(retention.earliestEventId !== undefined
              ? { eventRingEarliestEventId: retention.earliestEventId }
              : {}),
            eventRingEvictedEvents: retention.evictedEvents,
            eventRingEvictedBytes: retention.evictedBytes,
            availableCommandsSnapshotBytes:
              retention.availableCommandsSnapshotBytes,
            ...(entry.sessionLastSeenAt !== undefined
              ? { lastSeenAt: entry.sessionLastSeenAt }
              : {}),
            ...(entry.currentModelId
              ? { currentModelId: entry.currentModelId }
              : {}),
            ...(entry.currentApprovalMode
              ? { currentApprovalMode: entry.currentApprovalMode }
              : {}),
            ...(entry.planExecutionMode
              ? { planExecutionMode: entry.planExecutionMode }
              : {}),
            maxJournalEvents: journalLimits?.maxEvents ?? maxJournalEvents,
            maxJournalBytes: journalLimits?.maxBytes ?? maxJournalBytes,
          };
        }),
      };
    },

    get sessionCount() {
      return byId.size;
    },

    get pendingPromptTotal() {
      // Queue-depth gauge for the Daemon Status "Queued" chart: count only
      // prompts still waiting in the per-session FIFO (`state === 'queued'`),
      // NOT the running one. `pendingPromptCount` bundles running + queued, so
      // summing it would overstate backpressure by the number of in-flight
      // prompts and shadow the separate "Active tasks" line. Cheap: each list
      // is bounded by maxPendingPromptsPerSession.
      // 日本語
      // デーモン状態の「Queued」グラフ用のキュー深さゲージ: セッションごとの FIFO でまだ待っているプロンプト（`state === 'queued'`）
      // だけを数え、実行中のものは数えない。`pendingPromptCount` は実行中 + キュー待ちをまとめているので、それを合計すると
      // 実行中のプロンプト数だけバックプレッシャーを過大に見せ、別の「Active tasks」の線を覆い隠してしまう。各一覧は
      // maxPendingPromptsPerSession で上限があるので軽い。
      let total = 0;
      for (const entry of byId.values()) {
        for (const pending of entry.pendingPromptList) {
          if (pending.state === 'queued') total += 1;
        }
      }
      return total;
    },

    // Daemon Status child-resource: sync cache read for the sampler + the async
    // refresh it fires each tick to update that cache.
    // 日本語: デーモン状態の子リソース: サンプラー用のキャッシュ同期読み取り + そのキャッシュを更新するために毎ティック発火する非同期更新。
    getChildResourceSnapshot,
    refreshChildResource,

    get activePromptCount() {
      return activePromptCounter;
    },

    get activeWork() {
      for (const entry of byId.values()) {
        if (entryHasActiveWork(entry)) return true;
      }
      return false;
    },

    /**
     * Raw coverage counts rather than a pre-collapsed grade.
     *
     * The grade has to be computed over the whole daemon, not per runtime and
     * then combined: a runtime with zero Sessions is vacuously `full`, and
     * folding that in as evidence made a deployment whose only real Sessions
     * were unreported aggregate to `partial`. Counts compose; grades do not.
     *
     * 日本語
     * 事前に畳んだ等級（grade）ではなく、生のカバー件数。
     *
     * 等級はランタイムごとに計算してから合成するのではなく、デーモン全体で計算する必要がある: セッションが 0 のランタイムは
     * 自明に `full` であり、それを根拠として畳み込むと、実在のセッションがすべて未報告のデプロイメントが `partial` に集約されて
     * しまった。件数は合成できるが、等級はできない。
     */
    get activeWorkCoverage() {
      let covered = 0;
      let onNegotiatedChannel = 0;
      let total = 0;
      let oldestCoveredReportAt: number | null = null;
      for (const entry of byId.values()) {
        total++;
        const owner = channelInfoForEntry(entry);
        const capability = owner?.harness.activeWork;
        if (!capability) continue;
        // A child that negotiated but reports late or omits a category still
        // tells us *something*; only a channel that never negotiated at all
        // leaves us with nothing, which is what `none` is reserved for.
        // 日本語: ネゴシエートしたが報告が遅い、あるいはカテゴリを省く子でも「何か」は教えてくれる。何も得られないのは一度も
        // ネゴシエートしなかったチャネルだけで、`none` はそのためにある。
        onNegotiatedChannel++;
        // Missing categories and a stale snapshot are the same kind of defect
        // from a controller's point of view: the boolean does not cover what
        // it claims to. Both land in `partial` rather than being invisible.
        // 日本語: 制御側から見ると、カテゴリの欠落と古いスナップショットは同種の欠陥: boolean が主張する範囲をカバーしていない。
        // どちらも見えなくするのではなく `partial` に分類する。
        if (
          ACTIVE_WORK_HOLD_CATEGORIES.some(
            (category) => !capability.categories.includes(category),
          )
        ) {
          continue;
        }
        if (!childHoldsAreFresh(entry, capability)) continue;
        covered++;
        // Deliberately the oldest *covered* report, not the oldest report of
        // any kind. An uncovered Session already shows up as a downgraded
        // grade; letting it also drag the age down would double-count it, and
        // it would make a positive staleness coexist with a grade saying
        // nothing is covered. Bounded by the stale window by construction.
        // 日本語
        // あらゆる報告の中で最も古いものではなく、意図的に「カバーされた」報告の中で最も古いもの。カバーされていないセッションは
        // すでに格下げされた等級として現れる。それに経過時間まで引き下げさせると二重計上になり、「何もカバーされていない」という等級と
        // 正の古さが共存してしまう。構造上、古さの窓で上限がある。
        if (
          entry.childHoldsAt !== null &&
          (oldestCoveredReportAt === null ||
            entry.childHoldsAt < oldestCoveredReportAt)
        ) {
          oldestCoveredReportAt = entry.childHoldsAt;
        }
      }
      return { total, covered, onNegotiatedChannel, oldestCoveredReportAt };
    },

    get lastActivityAt() {
      return lastActivityTimestamp;
    },

    get idleSinceMs() {
      return lastActivityTimestamp !== null
        ? Date.now() - lastActivityTimestamp
        : null;
    },

    isChannelLive() {
      return liveChannelInfos().length > 0;
    },

    get liveChannelCount() {
      return liveChannelInfos().length;
    },

    getWorkspaceRuntimeLifecycleSnapshot() {
      const channels = liveChannelInfos();
      const runtimeLive = channels.length > 0;
      const sourceRuntimeEpoch = runtimeEpochSource.current();
      if (
        !Number.isSafeInteger(sourceRuntimeEpoch) ||
        sourceRuntimeEpoch < harness.epoch
      ) {
        throw new Error(
          `Runtime epoch source regressed (local=${harness.epoch}, current=${sourceRuntimeEpoch}).`,
        );
      }
      const starting = [...harness.startups()].length > 0;
      const stopping =
        runtimeStop !== undefined ||
        Array.from(channelInfos()).some(
          (candidate) => candidate.harness.isDying,
        );
      const reservedWork =
        harness.runtimeOperationReservations > 0 ||
        inFlightSpawns.size > 0 ||
        inFlightRestores.size > 0 ||
        abandonedNewSessionSettlements.size > 0 ||
        harness.pendingKeepAliveCount > 0;
      const activeWork =
        starting ||
        stopping ||
        reservedWork ||
        channels.some((info) => !harness.hasNoChannelWork(info.harness));
      const control = liveChannelInfo();
      return {
        state: runtimeStop
          ? 'stopping'
          : !runtimeLive
            ? stopping
              ? 'stopping'
              : starting
                ? 'starting'
                : 'cold'
            : activeWork
              ? 'active'
              : 'idle',
        runtimeLive,
        runtimeEpoch: control
          ? control.harness.runtimeEpoch
          : sourceRuntimeEpoch,
        activeWork,
        ...(executionEngines
          ? {
              workspaceControl: control
                ? 'live'
                : runtimeStop || harness.current?.isDying
                  ? 'stopping'
                  : harness.starting
                    ? 'starting'
                    : 'cold',
            }
          : {}),
      };
    },

    isWorkspaceControlLive() {
      return liveChannelInfo() !== undefined;
    },

    getRuntimeStopSnapshot: runtimeStopSnapshot,
    getRuntimeStopCompletion: () => runtimeStop?.completion,
    stopWorkspaceRuntime,

    getIdleChannelCandidate() {
      const info = liveChannelInfos().sort(
        (a, b) => a.harness.lastUsedAt - b.harness.lastUsedAt,
      )[0];
      if (
        shuttingDown ||
        !info ||
        byId.size > 0 ||
        channelShouldReapWhenIdle(info) ||
        bridgeApi.getWorkspaceRuntimeLifecycleSnapshot!().activeWork
      ) {
        return undefined;
      }
      return {
        channelId: info.id,
        runtimeEpoch: info.harness.runtimeEpoch,
        lastUsedAt: info.harness.lastUsedAt,
      };
    },

    async reclaimIdleChannel(candidate, signal) {
      if (signal?.aborted) return false;
      const current = bridgeApi.getIdleChannelCandidate!();
      if (
        !current ||
        current.channelId !== candidate.channelId ||
        current.runtimeEpoch !== candidate.runtimeEpoch ||
        current.lastUsedAt !== candidate.lastUsedAt
      ) {
        return false;
      }
      await harness.reclaimIdleChannel(
        liveChannelInfos().find((info) => info.id === candidate.channelId)!
          .harness,
      );
      return true;
    },

    get pendingPermissionCount() {
      return permissionMediator.pendingCount;
    },

    get permissionPolicy() {
      return permissionMediator.policy;
    },

    async loadSession(req) {
      return restoreSession('load', req, {
        ...(req.deferRestoreAskUserQuestionPrompt
          ? { deferRestorePrompt: true }
          : {}),
      });
    },

    async resumeSession(req) {
      return restoreSession('resume', req, {
        ...(req.deferRestoreAskUserQuestionPrompt
          ? { deferRestorePrompt: true }
          : {}),
      });
    },

    async spawnStandaloneSession(req) {
      const spawnRequest: BridgeSpawnRequest = {
        workspaceCwd: req.workspaceCwd,
        sessionId: req.sessionId,
        sessionScope: 'thread',
        sourceType: STANDALONE_SESSION_SOURCE_TYPE,
        ...(req.parentSessionId !== undefined
          ? { parentSessionId: req.parentSessionId }
          : {}),
        ...(req.modelServiceId !== undefined
          ? { modelServiceId: req.modelServiceId }
          : {}),
        ...(req.approvalMode !== undefined
          ? { approvalMode: req.approvalMode }
          : {}),
      };
      const state = { dispatched: false };
      trustedStandaloneSpawnRequests.set(spawnRequest, state);
      try {
        return await bridgeApi.spawnOrAttach(spawnRequest);
      } catch (error) {
        throw new StandaloneSessionSpawnError(state.dispatched, error);
      }
    },

    async restoreStandaloneSession(action, req) {
      return restoreSession(
        action,
        {
          ...req,
          sourceType: STANDALONE_SESSION_SOURCE_TYPE,
        },
        { daemonOwnedStandaloneRestore: true },
      );
    },

    // 【補足】spawnOrAttach: `POST /session` の本体。single スコープで既存の既定セッションがあればそれにアタッチし
    // （attachCount++、必要ならモデル/承認モード適用）、無ければ doSpawn で新規作成する。並行呼び出しは inFlightSpawns で合流させる。
    async spawnOrAttach(req) {
      if (req.sessionId !== undefined)
        retirementLedger?.assertOpen(req.sessionId);
      if (shuttingDown) {
        // `runQwenServe.close()` calls `bridge.shutdown()` BEFORE
        // `server.close()`. During that window, established HTTP
        // connections can still hit `POST /session`. Refuse here so
        // late-arrivers don't spawn children the shutdown path won't
        // see — they'd otherwise leak past `process.exit(0)`.
        // 日本語: `runQwenServe.close()` は `server.close()` より「前に」`bridge.shutdown()` を呼ぶ。その間も確立済みの HTTP 接続は
        // `POST /session` を叩ける。ここで拒否し、遅れて来た者がシャットダウン経路から見えない子を起動しないようにする — さもないと
        // それらは `process.exit(0)` をすり抜けて漏れてしまう。
        throw new Error('AcpSessionBridge is shutting down');
      }
      // Fast-path the common case: clients pre-flight `caps.workspaceCwd`
      // and post back the exact same string, so the equality check
      // saves a `realpathSync.native` syscall per spawnOrAttach. The
      // omit-cwd path in `server.ts` also synthesizes `cwd =
      // boundWorkspace` before calling here, so it hits this branch
      // too. Falls through to the full canonicalize when the client
      // sent a non-canonical alias (`/work/./bound`, mixed casing on
      // case-insensitive FS, a symlinked aliased path, …) — that
      // still needs the realpath to compare correctly.
      // 日本語
      // よくあるケースの高速経路: クライアントは `caps.workspaceCwd` を事前に取得し、まったく同じ文字列を送り返すので、等価チェックで
      // spawnOrAttach ごとの `realpathSync.native` システムコールを節約できる。`server.ts` の cwd 省略経路もここを呼ぶ前に
      // `cwd = boundWorkspace` を合成するので、この分岐に当たる。クライアントが正規形でない別名（`/work/./bound`、大文字小文字を
      // 区別しない FS での大小混在、シンボリックリンクの別名パスなど）を送った場合は完全な正規化に進む — 正しく比較するには
      // やはり realpath が必要なため。
      const workspaceKey = resolveWorkspaceKey(req.workspaceCwd);
      const trustedStandaloneSpawn = trustedStandaloneSpawnRequests.get(req);
      trustedStandaloneSpawnRequests.delete(req);
      req = {
        ...req,
        ...(req.worktree
          ? { worktree: Object.freeze({ ...req.worktree }) }
          : {}),
        ...(req.branch ? { branch: Object.freeze({ ...req.branch }) } : {}),
      };
      const daemonOwnedStandaloneCreation =
        trustedStandaloneSpawn !== undefined;

      // Resolve the effective scope for THIS call. A per-request
      // `req.sessionScope` overrides the daemon-wide default; omitting
      // it falls back to `defaultSessionScope`. The string-validation
      // happens here (rather than at the route layer alone) so direct
      // callers — tests, embeds, future entry points — can't bypass it.
      // 日本語: この呼び出しの実効スコープを解決する。リクエストごとの `req.sessionScope` はデーモン全体の既定値を上書きし、
      // 省略すれば `defaultSessionScope` にフォールバックする。文字列の検証をルート層だけでなくここでも行うのは、直接の呼び出し元
      // — テスト、組み込み、将来の入口 — が回避できないようにするため。
      if (
        req.sessionScope !== undefined &&
        req.sessionScope !== 'single' &&
        req.sessionScope !== 'thread'
      ) {
        throw new InvalidSessionScopeError(req.sessionScope);
      }
      const startupConfig = parseSessionStartupConfig(req.startupConfig, req);
      const effectiveScope =
        req.sessionId !== undefined || startupConfig !== undefined
          ? 'thread'
          : (req.sessionScope ?? defaultSessionScope);
      const source = parseSessionSource(req.sourceType, req.sourceId);
      if ('error' in source) {
        throw new InvalidSessionMetadataError('sourceType', source.error);
      }
      if (
        isReservedStandaloneSessionSourceType(source.sourceType) &&
        !daemonOwnedStandaloneCreation
      ) {
        throw new InvalidSessionMetadataError(
          'sourceType',
          '`standalone` is reserved for daemon-owned session creation',
        );
      }
      if (
        req.approvalMode !== undefined &&
        !KNOWN_APPROVAL_MODES.has(req.approvalMode)
      ) {
        throw new Error(
          `Invalid approvalMode: ${JSON.stringify(req.approvalMode)}`,
        );
      }

      if (effectiveScope === 'single') {
        const existing = defaultEntry;
        if (existing) {
          assertAttachableSessionEntry(existing.sessionId, existing);
          // BRSCi: bump attach counter BEFORE any await so the
          // spawn-owner's disconnect reaper (server.ts:
          // `requireZeroAttaches: true`) sees this attach even when
          // we yield on the model-switch below. Increment is
          // synchronous → atomic against the killSession
          // sync-prefix check.
          //
          // BVryk + BWGSL: counter is NOT strictly monotonic any
          // more — `detachClient()` decrements it to roll back an
          // attach whose HTTP response couldn't be written
          // The race-guard invariant we still
          // hold is "attachCount reflects the number of attaching
          // clients whose response was written or is about to be
          // written"; decrementing is the symmetric cleanup for
          // attaches that turned out to be fictitious. The
          // ordering guarantee that matters for the killSession
          // race is "bump runs before any await inside this
          // microtask," which is what we get here.
          // 日本語
          // BRSCi: どの await よりも「前に」アタッチカウンターを増やし、下のモデル切替で制御を譲っても、起動元の切断回収処理
          // （server.ts の `requireZeroAttaches: true`）がこのアタッチを観測できるようにする。加算は同期的 → killSession の同期部分の
          // チェックに対して原子的。
          //
          // BVryk + BWGSL: カウンターはもう厳密に単調ではない — `detachClient()` は HTTP 応答を書けなかったアタッチを巻き戻すために
          // 減算する。今も守っている競合ガードの不変条件は「attachCount は、応答が書かれた、または書かれようとしているアタッチ中の
          // クライアント数を表す」であり、減算は架空だったアタッチに対する対称的な後始末。killSession の競合にとって重要な順序保証は
          // 「加算はこのマイクロタスク内のどの await よりも前に実行される」であり、それがここで得られる。
          existing.attachCount++;
          const clientId = registerClient(existing, req.clientId);
          recordAttachRef(existing, clientId);
          // If the caller passed a modelServiceId on attach, the session
          // may currently be running a DIFFERENT model. Honor the request
          // by issuing setSessionModel — same call we'd use on
          // /session/:id/model. Surfaces a `model_switched` event so
          // every attached client sees the change. If the new model is
          // rejected, propagate as a spawn-style error rather than
          // silently returning an attach-with-stale-model.
          // 日本語
          // 呼び出し元がアタッチ時に modelServiceId を渡した場合、セッションは現在「別の」モデルで動いているかもしれない。
          // /session/:id/model と同じ setSessionModel を発行して要求に応える。`model_switched` イベントを出し、アタッチ中の全クライアントが
          // 変更を見られるようにする。新しいモデルが拒否されたら、古いモデルのままのアタッチを黙って返すのではなく、起動時と同様のエラーとして伝える。
          if (req.modelServiceId) {
            // Swallow: matches the create-session catch in `doSpawn`
            // below — a model-switch rejection on an already-running
            // session must NOT 500 the attach (the session is fully
            // operational on its current model; tearing it down or
            // returning an error without the sessionId would deny
            // the caller any way to recover). The
            // `model_switch_failed` SSE event is the visible signal.
            // 日本語
            // 握りつぶす: 下の `doSpawn` での作成時の catch と同じ — すでに動いているセッションでのモデル切替の拒否で、アタッチを 500 に
            // してはならない（セッションは現在のモデルで完全に動作する。破棄したり sessionId 無しでエラーを返したりすると、呼び出し元は
            // 回復する手段を失う）。`model_switch_failed` の SSE イベントが目に見えるシグナルになる。
            await applyModelServiceId(
              existing,
              req.modelServiceId,
              initTimeoutMs,
              clientId,
            ).catch(() => {});
          }
          let previousApprovalMode: ApprovalMode | undefined;
          if (req.approvalMode) {
            previousApprovalMode = await applyApprovalModeForAttach(
              existing,
              req.approvalMode,
              clientId,
            );
          }
          try {
            await refreshGeneratedUiStatus(existing);
            assertAttachableSessionEntry(existing.sessionId, existing);
          } catch (error) {
            if (previousApprovalMode !== undefined) {
              await rollbackApprovalModeForRejectedAttach(
                existing,
                previousApprovalMode,
                clientId,
              );
            }
            await rollbackAttachRegistration(existing, clientId);
            throw error;
          }
          return {
            sessionId: existing.sessionId,
            workspaceCwd: existing.workspaceCwd,
            ...(existing.effectiveCwd !== existing.workspaceCwd
              ? { currentCwd: existing.effectiveCwd }
              : {}),
            attached: true,
            clientId,
            createdAt: existing.createdAt,
            ...(existing.generatedUi
              ? { generatedUi: existing.generatedUi }
              : {}),
            ...(existing.sourceType ? { sourceType: existing.sourceType } : {}),
            ...(existing.sourceId !== undefined
              ? { sourceId: existing.sourceId }
              : {}),
            hasRunningBackgroundTasks: existing.hasRunningBackgroundTasks,
            hasActivePrompt:
              existing.promptActive ||
              existing.goalTurnActive === true ||
              !!existing.backgroundTurn,
            ...(existing.backgroundTurn
              ? { backgroundTurn: existing.backgroundTurn }
              : {}),
          };
        }
        // Coalesce: if another caller is already mid-spawn for this same
        // workspace, await their result. The reporter's call appears as an
        // attach (the spawn was someone else's, not theirs). If the
        // reporter asked for a different modelServiceId than the spawn
        // chose, apply it now.
        // 日本語: 合流: 別の呼び出し元がすでに同じワークスペースで起動途中なら、その結果を待つ。報告者の呼び出しはアタッチとして扱われる
        // （起動したのは自分ではなく他者）。報告者が起動時に選ばれたものと別の modelServiceId を求めていたら、ここで適用する。
        const inFlight = inFlightSpawns.get(workspaceKey);
        if (inFlight) {
          const session = await inFlight;
          // BRSCi: bump attach counter SYNCHRONOUSLY in the same
          // microtask the in-flight spawn resolves to us, BEFORE
          // any further await. The spawn-owner's route handler
          // microtask (which calls `killSession({requireZeroAttaches})`)
          // runs after our spawnOrAttach() resolves; the ordering
          // guarantee is "every attach-bump runs before the
          // matching killSession sync prefix" only if the bump is
          // the first sync step after `await inFlight`. Doing the
          // model-switch await first re-opens the race.
          // 日本語
          // BRSCi: 進行中の起動がこちらに解決したのと同じマイクロタスク内で、さらなる await の「前に」同期的にアタッチカウンターを増やす。
          // 起動元のルートハンドラーのマイクロタスク（`killSession({requireZeroAttaches})` を呼ぶ）は、こちらの spawnOrAttach() の解決後に
          // 実行される。「すべてのアタッチの加算は対応する killSession の同期部分より前に実行される」という順序保証は、加算が
          // `await inFlight` 後の最初の同期ステップである場合にだけ成り立つ。先にモデル切替を await すると競合が再び開いてしまう。
          const attachedEntry = byId.get(session.sessionId);
          // BX9_U: even with the BRSCi bump-before-await ordering,
          // there are still adversarial paths where the entry could
          // be torn down between `await inFlight` resolving and our
          // continuation running (e.g. channel.exited firing during
          // a crash spawn, or a direct bridge.killSession call from
          // outside the route handler). In those cases byId.get()
          // returned undefined. Fail loud with a descriptive error
          // so the caller can distinguish "immediate agent death"
          // from a stale sessionId and retry into a fresh spawn.
          // 日本語
          // BX9_U: BRSCi の「await 前に加算」の順序でも、`await inFlight` の解決からこちらの継続処理の実行までの間にエントリが破棄される
          // 悪条件の経路は残る（例: クラッシュする起動中に channel.exited が発火、ルートハンドラー外からの直接の bridge.killSession 呼び出し）。
          // その場合 byId.get() は undefined を返した。説明的なエラーで大きく失敗し、呼び出し元が「エージェントの即死」と古い sessionId を
          // 区別して、新しい起動で再試行できるようにする。
          if (!attachedEntry) {
            throw new SessionNotFoundError(
              session.sessionId,
              'the agent child likely crashed during initialization — retry to spawn a new session',
            );
          }
          assertAttachableSessionEntry(session.sessionId, attachedEntry);
          attachedEntry.attachCount++;
          const clientId = registerClient(attachedEntry, req.clientId);
          recordAttachRef(attachedEntry, clientId);
          if (req.modelServiceId) {
            // Same swallow as above — we picked up an in-flight
            // spawn, the session is real, model-switch failure
            // shouldn't deny us the sessionId.
            // 日本語: 上と同じ握りつぶし — 進行中の起動を拾っただけでセッションは本物なので、モデル切替の失敗で sessionId を拒まれるべきではない。
            await applyModelServiceId(
              attachedEntry,
              req.modelServiceId,
              initTimeoutMs,
              clientId,
            ).catch(() => {});
          }
          let previousApprovalMode: ApprovalMode | undefined;
          if (req.approvalMode) {
            previousApprovalMode = await applyApprovalModeForAttach(
              attachedEntry,
              req.approvalMode,
              clientId,
            );
          }
          try {
            assertAttachableSessionEntry(session.sessionId, attachedEntry);
          } catch (error) {
            if (previousApprovalMode !== undefined) {
              await rollbackApprovalModeForRejectedAttach(
                attachedEntry,
                previousApprovalMode,
                clientId,
              );
            }
            await rollbackAttachRegistration(attachedEntry, clientId);
            throw error;
          }
          return {
            ...session,
            attached: true,
            clientId,
            hasRunningBackgroundTasks: attachedEntry.hasRunningBackgroundTasks,
            hasActivePrompt:
              attachedEntry.promptActive ||
              attachedEntry.goalTurnActive === true ||
              !!attachedEntry.backgroundTurn,
            ...(attachedEntry.backgroundTurn
              ? { backgroundTurn: attachedEntry.backgroundTurn }
              : {}),
          };
        }
      }

      // A caller-supplied id is used verbatim by the agent, so a fresh spawn
      // can collide with a restore that owns the same id. Admitting it would
      // hand the new session an id the restore lifecycle still controls: the
      // abandoned notification fence would silently swallow its events, and a
      // late `settleAbandonedRestore` would close it out from under its owner.
      // Reject instead — the restore either completes and the caller attaches,
      // or it settles and the id frees up.
      // 日本語
      // 呼び出し元指定の ID はエージェントがそのまま使うので、新規起動が同じ ID を所有する復元と衝突しうる。受け付けると、復元の
      // ライフサイクルがまだ制御している ID を新しいセッションに渡してしまう: 放棄時の通知保護がそのイベントを黙って飲み込み、
      // 遅れた `settleAbandonedRestore` が所有者の足元からそれをクローズしてしまう。代わりに拒否する — 復元が完了すれば呼び出し元は
      // アタッチでき、決着すれば ID は空く。
      if (req.sessionId !== undefined) {
        if (executionEngines) {
          if (!isAddressableSessionId(req.sessionId)) {
            throw new RequestedSessionIdRejectedError('invalid_session_id');
          }
          if (byId.has(req.sessionId)) {
            throw new RequestedSessionIdRejectedError(
              'session_id_conflict',
              req.sessionId,
            );
          }
        }
        const restoreOwner = inFlightRestores.get(req.sessionId);
        if (restoreOwner) {
          const abandoned = restoreOwner.lifecycle.phase === 'abandoned';
          throw new RestoreInProgressError(
            req.sessionId,
            restoreOwner.action,
            'spawn',
            abandoned
              ? {
                  reason: 'awaiting_abandoned_cleanup',
                  retryAfterSeconds: abandonedRestoreRetryAfterSeconds,
                }
              : undefined,
          );
        }
        if (inFlightSessionIdReservations.has(req.sessionId)) {
          const owner = inFlightSessionIdReservations.get(req.sessionId);
          throw new RestoreInProgressError(
            req.sessionId,
            'spawn',
            'spawn',
            owner !== undefined &&
            abandonedSessionIdReservations.has(owner.token)
              ? {
                  reason: 'awaiting_abandoned_cleanup',
                  retryAfterSeconds: abandonedNewSessionRetryAfterSeconds,
                }
              : undefined,
          );
        }
      }
      // Cap check: count both registered sessions and in-flight spawns
      // (a fresh-spawn race that's about to register hasn't hit
      // `byId` yet but should still count toward the limit). Attaches
      // returned above bypass this — only NEW children are gated.
      // 日本語: 上限チェック: 登録済みセッションと進行中の起動の両方を数える（登録直前の新規起動の競合はまだ `byId` に無いが、
      // 上限には数えるべき）。上で返したアタッチはこれを迂回する — ゲートされるのは新しい子だけ。
      assertFreshSessionAdmissionOpen();
      if (
        byId.size +
          inFlightSpawns.size +
          inFlightRestores.size +
          abandonedNewSessionSettlements.size >=
        maxSessions
      ) {
        throw new SessionLimitExceededError(maxSessions);
      }

      const requestedSessionRegistrationOwner =
        req.sessionId !== undefined ? Symbol(req.sessionId) : undefined;
      let resolveRequestedSessionSpawnSettlement: (() => void) | undefined;
      if (
        req.sessionId !== undefined &&
        requestedSessionRegistrationOwner !== undefined
      ) {
        const requestedSessionSpawnSettlement = new Promise<void>((resolve) => {
          resolveRequestedSessionSpawnSettlement = resolve;
        });
        inFlightSessionIdReservations.set(req.sessionId, {
          token: requestedSessionRegistrationOwner,
          settlementPromise: requestedSessionSpawnSettlement,
        });
      }
      const releaseRequestedSessionRegistration = () => {
        if (requestedSessionRegistrationOwner !== undefined) {
          abandonedSessionIdReservations.delete(
            requestedSessionRegistrationOwner,
          );
        }
        if (
          req.sessionId !== undefined &&
          requestedSessionRegistrationOwner !== undefined &&
          inFlightSessionIdReservations.get(req.sessionId)?.token ===
            requestedSessionRegistrationOwner
        ) {
          inFlightSessionIdReservations.delete(req.sessionId);
        }
        if (requestedSessionRegistrationOwner !== undefined) {
          resolveRequestedSessionSpawnSettlement?.();
          resolveRequestedSessionSpawnSettlement = undefined;
        }
      };
      let admission: BridgeFreshSessionReservation | undefined;
      try {
        admission = reserveFreshSession({
          operation: 'spawn',
          workspaceCwd: workspaceKey,
          ...(req.sessionId !== undefined ? { sessionId: req.sessionId } : {}),
        });
      } catch (error) {
        releaseRequestedSessionRegistration();
        throw error;
      }
      let admissionReleased = false;
      const releaseAdmissionOnce = () => {
        if (admissionReleased) return;
        admissionReleased = true;
        releaseFreshSessionReservation(admission);
      };
      let abandonedSettlement: Promise<void> | undefined;
      const promise = doSpawn(
        req.modelServiceId,
        effectiveScope,
        req.approvalMode,
        req.clientId,
        releaseAdmissionOnce,
        req.parentSessionId,
        source.sourceType,
        source.sourceId,
        req.worktree,
        req.branch,
        req.baseCommit,
        req.sessionId,
        daemonOwnedStandaloneCreation,
        trustedStandaloneSpawn
          ? () => {
              trustedStandaloneSpawn.dispatched = true;
            }
          : undefined,
        (settlement) => {
          abandonedSettlement = settlement;
          if (requestedSessionRegistrationOwner !== undefined) {
            abandonedSessionIdReservations.add(
              requestedSessionRegistrationOwner,
            );
          }
        },
        executionEngines
          ? {
              operation: 'spawn',
              request: Object.freeze({
                ...req,
                ...source,
                workspaceCwd: workspaceKey,
                sessionScope: effectiveScope,
              }),
              daemonOwnedStandalone: daemonOwnedStandaloneCreation,
            }
          : undefined,
        startupConfig,
        req.mcpServers,
      );
      // Track in-flight spawns regardless of scope. Under `single`
      // this also serves the coalescing path above (a parallel
      // `spawnOrAttach` finds the entry and waits for the same
      // promise). Under `thread` we don't need coalescing — every
      // call gets its own session — but `shutdown()` snapshots
      // `inFlightSpawns.values()` to know which spawns to await
      // for graceful tear-down. Without this, a `thread`-scope
      // shutdown returns before in-progress spawns finish their
      // child cleanup, surfacing stderr noise after the daemon
      // claimed graceful shutdown. Use a unique key per spawn so
      // simultaneous thread-scope spawns don't collide on the
      // workspace key.
      // 日本語
      // スコープにかかわらず進行中の起動を追跡する。`single` では上の合流経路にも使われる（並行する `spawnOrAttach` がエントリを
      // 見つけて同じ Promise を待つ）。`thread` では合流は不要（呼び出しごとに専用のセッション）だが、`shutdown()` は
      // `inFlightSpawns.values()` をスナップショットして、穏当な破棄のためにどの起動を待つべきかを知る。これが無いと、`thread`
      // スコープのシャットダウンは進行中の起動が子の後始末を終える前に返り、デーモンが穏当なシャットダウンを宣言した後に stderr の
      // ノイズが出る。同時の thread スコープ起動がワークスペースキーで衝突しないよう、起動ごとに一意なキーを使う。
      const tracker =
        effectiveScope === 'single'
          ? workspaceKey
          : `${workspaceKey}#${randomUUID()}`;
      inFlightSpawns.set(tracker, promise);
      try {
        return await promise;
      } finally {
        if (abandonedSettlement) {
          void abandonedSettlement.then(
            () => {
              releaseAdmissionOnce();
              releaseRequestedSessionRegistration();
            },
            () => {
              releaseAdmissionOnce();
              releaseRequestedSessionRegistration();
            },
          );
        } else {
          releaseAdmissionOnce();
          releaseRequestedSessionRegistration();
        }
        // Always clear the in-flight slot whether the spawn resolved
        // or rejected — leaving a rejected promise behind would
        // poison every future coalescing-path call for this
        // workspace (single-scope) or grow unbounded (thread-scope).
        // 日本語: 起動が解決しても拒否されても、常に進行中の枠をクリアする — 拒否された Promise を残すと、このワークスペースへの将来の
        // 合流経路の呼び出しをすべて汚染する（single スコープ）か、無制限に増える（thread スコープ）。
        inFlightSpawns.delete(tracker);
      }
    },

    // Keep this method non-async: admission failures must throw before
    // HTTP routes return 202.
    // 日本語: このメソッドは async にしないこと: 受付の失敗は HTTP ルートが 202 を返す前に例外として投げる必要がある。
    // 【補足】sendPrompt: `POST /session/:id/prompt` の本体。おおまかな流れ:
    // 1) 同期的に受付チェック（セッション存在、閉鎖中でない、キュー上限、worktree リセット障壁など）。失敗はすぐ throw。
    // 2) PendingPromptEntry を作って pendingPromptList に追加し、期限（DAEMON-003）を設定する。
    // 3) entry.promptQueue に連結して FIFO で順番を待ち、先頭に来たら running に昇格し、添付を解決し、_meta を無害化して
    //    ACP の connection.prompt() へ転送（トランスポート切断・期限との race）。
    // 4) 結果に応じて publishPromptTerminal で正式な終端を 1 回だけ発行し、finally で後始末（自動クローズの予約など）。
    // 戻り値は Promise だが、ルートは結果を待たず 202 を返し、終端は SSE で届く。
    sendPrompt(sessionId, req, signal, context) {
      if (
        req.eventDetailMode !== undefined &&
        req.eventDetailMode !== 'full' &&
        req.eventDetailMode !== 'summary'
      ) {
        throw RequestError.invalidParams(
          undefined,
          'Invalid eventDetailMode; expected full or summary',
        );
      }
      const eventDetailMode = req.eventDetailMode ?? 'full';
      opts.onDiagnosticLine?.(
        `qwen serve: bridge sendPrompt for session=${sessionId}`,
        'info',
      );
      const capturedContext = telemetry.captureContext();
      const queuedAt = Date.now();
      const entry = byId.get(sessionId);
      // Admission-phase failures throw SYNCHRONOUSLY (same contract as the
      // worktree-reset barrier below and the continue path's closing check):
      // a rejected promise would let the HTTP route return a phantom 202 for
      // a prompt that was never enqueued, and a channel relay would mark the
      // event delivered and lose it instead of waking the session and
      // retrying.
      // 日本語
      // 受付段階の失敗は「同期的に」投げる（下の worktree リセット障壁や継続経路の閉鎖中チェックと同じ契約）: 拒否された Promise だと、
      // HTTP ルートがキューに入っていないプロンプトに幻の 202 を返し、チャネルのリレーがイベントを配達済みとしてマークして、
      // セッションを起こして再試行する代わりにそれを失ってしまう。
      retirementLedger?.assertOpen(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      if (isClosingOrAuthorizingClose(entry)) {
        throw new SessionNotFoundError(
          sessionId,
          'The session is closing; retry after close completes',
          'session_closing',
        );
      }
      // Worktree-reset barrier: the transfer owns this session's worktree
      // from barrier-arm to outcome, and a prompt admitted in between would
      // write to a checkout whose ownership just moved. Synchronous throw so
      // the prompt route rejects before returning 202 (same admission
      // contract as PromptQueueFullError).
      // 日本語: worktree リセットの障壁: 移譲は障壁設定から結果までこのセッションの worktree を所有し、その間に受理したプロンプトは
      // 所有権が移ったばかりのチェックアウトに書き込んでしまう。プロンプトのルートが 202 を返す前に拒否するよう同期的に throw する
      // （PromptQueueFullError と同じ受付契約）。
      if (resetPendingSessions.has(sessionId)) {
        throw new SessionResetPendingError(sessionId);
      }
      assertChannelAdmitsPrompts(entry);
      if (
        isReservedStandaloneSessionSourceType(entry.sourceType) &&
        entry.managedConversationBinding?.released !== true
      ) {
        // Synchronous like every reachable sibling admission check: a
        // deferred rejection would let the prompt route return a phantom
        // 202 that the channel relay consumes as durable acceptance, losing
        // the event (the route's key-forget cannot un-send the 202).
        // 日本語: 到達可能な兄弟の受付チェックと同様に同期的に: 遅延した拒否だと、プロンプトのルートが幻の 202 を返し、チャネルのリレーが
        // それを確定的な受理として消費してイベントを失う（ルートのキー忘却では送った 202 を取り消せない）。
        throw standaloneWorkingDirectoryMissingError();
      }
      if (!Array.isArray(req.prompt)) {
        return Promise.reject(
          RequestError.invalidParams(undefined, 'Prompt must be an array'),
        );
      }
      const promotedMidTurn = context?.promotedMidTurn;
      const isPromotedMidTurn = promotedMidTurn !== undefined;
      const originatorClientId = promotedMidTurn
        ? promotedMidTurn.originatorClientId
        : resolveTrustedClientId(entry, context?.clientId);
      entry.attachments.assertReferences(req.prompt);
      const modelPrompt = context?.modelPrompt;
      if (
        modelPrompt !== undefined &&
        !isValidTrustedModelPrompt(modelPrompt)
      ) {
        throw new TypeError(
          'Bridge modelPrompt must be a non-empty bounded string.',
        );
      }
      // Pre-aborted: skip the queue entirely. Without this the prompt
      // chains onto promptQueue, waits its turn, and the FIFO worker
      // checks `signal.aborted` only AFTER reaching the head — wasted
      // queue churn on every retry-after-abort, plus a confusing trace
      // where the prompt appears to "run" before erroring.
      // 日本語: 事前に中断済み: キューを完全に飛ばす。これが無いと、プロンプトは promptQueue に連結されて順番を待ち、FIFO ワーカーは
      // 先頭に到達した「後で」初めて `signal.aborted` を確認する — 中断後の再試行ごとに無駄なキューの出入りが起き、エラーの前に
      // プロンプトが「実行された」ように見える紛らわしいトレースになる。
      const dispatchSignal = context?.dispatchSignal;
      dispatchSignal?.throwIfAborted();
      if (signal?.aborted) {
        throw new DOMException('Prompt aborted', 'AbortError');
      }
      if (
        !isPromotedMidTurn &&
        entry.pendingPromptCount >= maxPendingPromptsPerSession
      ) {
        throw new PromptQueueFullError(
          maxPendingPromptsPerSession,
          entry.pendingPromptCount,
          sessionId,
        );
      }
      entry.pendingPromptCount += 1;
      let promptSlotReleased = false;
      const releasePromptSlot = () => {
        if (promptSlotReleased) return;
        promptSlotReleased = true;
        entry.pendingPromptCount = Math.max(0, entry.pendingPromptCount - 1);
      };
      // Track this prompt in the pending queue for observability. Only
      // publish an SSE `pending_prompt_added` event when the prompt is
      // genuinely queued (another prompt is already running/queued) —
      // the first prompt on an idle session starts immediately and
      // doesn't need a queue event.
      // 日本語: 観測のためにこのプロンプトを保留キューで追跡する。SSE の `pending_prompt_added` イベントは、本当にキュー待ちになった場合
      // （別のプロンプトがすでに実行中/キュー待ち）だけ発行する — アイドルなセッションの最初のプロンプトは即座に開始するのでキューイベントは不要。
      const promptId = context?.promptId ?? randomUUID();
      const invocationContext: InvocationContextV1 = Object.freeze({
        version: 1,
        sessionId,
        promptId,
        ...(originatorClientId ? { originatorClientId } : {}),
      });
      const isQueued = entry.pendingPromptCount > 1;
      const pendingAbort = new AbortController();
      const onCallerAbort = () => pendingAbort.abort(signal?.reason);
      const channelDisplayText = getChannelPromptDisplayText(
        entry,
        context?.promptDisplayText,
      );
      const pendingText =
        channelDisplayText === undefined
          ? extractPromptText(req.prompt)
          : channelDisplayText ||
            (req.prompt.some(
              (block) => isRecord(block) && block['type'] === 'image',
            )
              ? IMAGE_ONLY_PROMPT_TEXT
              : '');
      const pendingEntry: PendingPromptEntry = {
        eventDetailMode,
        promptId,
        queuedAt,
        ...(originatorClientId !== undefined ? { originatorClientId } : {}),
        ...(isPromotedMidTurn ? { promotedMidTurn: true } : {}),
        text: pendingText,
        content: extractMediaBlocks(req.prompt),
        abortController: pendingAbort,
        state: isQueued ? 'queued' : 'running',
      };
      entry.pendingPromptList.push(pendingEntry);
      // Dispatch marker: capture the transcript tail uuid before the
      // write-ahead `in_flight` lands so cold-load reconciliation can
      // require visible writes beyond it (identity-based attribution,
      // immune to clock skew). Best-effort: absence degrades reconcile
      // to its marker-less evidence chain, never blocks admission.
      // 日本語
      // 送出マーカー: 先行書き込みの `in_flight` が書かれる前にトランスクリプト末尾の uuid を取得し、コールドロード時の整合処理が
      // それ以降の目に見える書き込みを要求できるようにする（ID ベースの帰属なので時計のずれの影響を受けない）。ベストエフォート:
      // 無ければ整合処理はマーカー無しの証拠チェーンに劣化するだけで、受付を止めることは無い。
      let tailUuid: string | undefined;
      try {
        tailUuid = entry.promptLedger?.transcriptTailUuid?.(sessionId);
      } catch (error) {
        opts.onDiagnosticLine?.(
          `qwen serve: prompt ledger dispatch marker failed for session=${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
          'warn',
        );
      }
      appendPromptLedgerBestEffort(entry, {
        v: 1,
        promptId,
        state: 'in_flight',
        ...(tailUuid !== undefined ? { tailUuid } : {}),
        at: queuedAt,
      });
      try {
        context?.onPromptAdmitted?.();
      } catch (error) {
        opts.onDiagnosticLine?.(
          `qwen serve: prompt admission observer failed for session=${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
          'warn',
        );
      }
      // DAEMON-003: absolute wallclock deadline. Armed at admission (the
      // 202 point) so it covers queue wait AND execution. On expiry the
      // prompt gets its formal `turn_error{code:'prompt_deadline_exceeded'}`
      // terminal, the per-session FIFO is released via `deadlineReject`
      // racing the (possibly wedged) `promptPromise`, and the agent is
      // best-effort cancelled through the existing abort path. The channel
      // is NOT killed — it may be shared by other sessions; reclaiming a
      // wedged agent's channel is a tracked follow-up. Releasing the FIFO
      // while the wedged call is still outstanding also means the next
      // prompt overlaps it on the same ACP session: an agent that ignored
      // `cancel()` but keeps streaming will interleave its stale
      // `session/update`s with the new turn's output. Accepted trade-off —
      // the alternative (poisoning the session until the old call settles)
      // would give up the "follow-up prompt dispatches normally" recovery
      // property the deadline exists to provide.
      // 日本語
      // DAEMON-003: 絶対的な壁時計の期限。受付時（202 の時点）に設定し、キュー待ちと実行の両方をカバーする。期限切れになると、プロンプトは
      // 正式な `turn_error{code:'prompt_deadline_exceeded'}` 終端を受け取り、セッションごとの FIFO は（固まっているかもしれない）
      // `promptPromise` と race する `deadlineReject` で解放され、エージェントは既存の中断経路でベストエフォートにキャンセルされる。
      // チャネルは kill しない — 他セッションと共有されている可能性がある。固まったエージェントのチャネルの回収は追跡中の今後の課題。
      // 固まった呼び出しが残ったまま FIFO を解放するので、次のプロンプトは同じ ACP セッション上でそれと重なる: `cancel()` を無視して
      // ストリーミングを続けるエージェントは、古い `session/update` を新しいターンの出力に混ぜてしまう。これは受け入れたトレードオフ —
      // 代替案（古い呼び出しが決着するまでセッションを汚染する）では、期限が提供するための「後続のプロンプトは通常どおり送出される」という
      // 回復性を失ってしまう。
      const deadlineMs = context?.deadlineMs;
      const hasDeadline =
        typeof deadlineMs === 'number' &&
        Number.isFinite(deadlineMs) &&
        deadlineMs > 0;
      let deadlineReject: ((err: unknown) => void) | undefined;
      let deadlinePromise: Promise<never> | undefined;
      let deadlineTimer: NodeJS.Timeout | undefined;
      if (hasDeadline) {
        deadlinePromise = new Promise<never>((_resolve, reject) => {
          deadlineReject = reject;
        });
        // The race consumer may not be attached yet (or ever, for a queued
        // prompt that never dispatches) — keep the rejection handled.
        // 日本語: race の利用側はまだ付いていないかもしれない（送出されないキュー待ちのプロンプトでは永遠に付かない）— 拒否を処理済みにしておく。
        deadlinePromise.catch(() => {});
        pendingEntry.cancelForwardDeadline = deadlinePromise.then(
          () => undefined,
          () => undefined,
        );
        const onDeadline = () => {
          if (pendingEntry.terminalPublished) return;
          const deadlineErr = new PromptDeadlineExceededError(deadlineMs);
          writeStderrLine(
            `sendPrompt: prompt ${promptId} exceeded ${deadlineMs}ms deadline ` +
              `for session ${sessionId}; agent may still be executing`,
          );
          publishPromptTerminal(entry, pendingEntry, {
            kind: 'error',
            err: {
              code: 'prompt_deadline_exceeded',
              message: deadlineErr.message,
            },
          });
          settleActivePromptState(entry, pendingEntry.promptId);
          // Unlock the dispatch race / FIFO first, then abort so the
          // existing onAbort path (prompt_cancelled UI signal +
          // prompt approval cancellation + best-effort connection.cancel) runs.
          // 日本語: まず送出の race / FIFO のロックを解き、その後で中断し、既存の onAbort 経路（prompt_cancelled の UI シグナル + プロンプトの
          // 承認のキャンセル + ベストエフォートの connection.cancel）を実行させる。
          deadlineReject?.(deadlineErr);
          pendingAbort.abort(deadlineErr);
        };
        deadlineTimer = setTimeout(onDeadline, deadlineMs);
        deadlineTimer.unref();
      }
      const releaseGuardWaitWithoutSuccessor = () => {
        const ownerPromptId =
          entry.todoStopGuardAwaitingQueuedPromptOwnerPromptId;
        if (!ownerPromptId) return;
        const hasSuccessor = entry.pendingPromptList.some(
          (candidate) =>
            candidate.promptId !== ownerPromptId &&
            !candidate.terminalPublished &&
            !candidate.abortController.signal.aborted,
        );
        if (hasSuccessor) return;
        delete entry.todoStopGuardAwaitingQueuedPromptOwnerPromptId;
        void entry.connection
          .extMethod(TODO_STOP_GUARD_QUEUE_RELEASE_METHOD, {
            sessionId,
            promptId: ownerPromptId,
          })
          .catch((error) => {
            writeStderrLine(
              `qwen serve: Todo Stop Guard queued-prompt release failed for ` +
                `${JSON.stringify(sessionId)}: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
      };
      const publishPromptFailure = (err: unknown) => {
        publishPromptTerminal(
          entry,
          pendingEntry,
          err instanceof DOMException && err.name === 'AbortError'
            ? { kind: 'cancelled' }
            : { kind: 'error', err },
        );
      };
      const onQueuedDispatchAbort = () => {
        if (pendingEntry.state === 'queued') {
          pendingAbort.abort(dispatchSignal?.reason);
          publishPromptFailure(dispatchSignal?.reason);
        }
      };
      if (isQueued) {
        pendingAbort.signal.addEventListener(
          'abort',
          () => {
            if (pendingEntry.state === 'queued') {
              releaseGuardWaitWithoutSuccessor();
            }
          },
          { once: true },
        );
        entry.events.publish({
          type: 'pending_prompt_added',
          promptId: pendingEntry.promptId,
          data: {
            sessionId,
            promptId: pendingEntry.promptId,
            text: pendingEntry.text,
            queuedAt: pendingEntry.queuedAt,
          },
          ...(originatorClientId ? { originatorClientId } : {}),
        });
        dispatchSignal?.addEventListener('abort', onQueuedDispatchAbort, {
          once: true,
        });
        if (dispatchSignal?.aborted) onQueuedDispatchAbort();
      }
      // Force the body's sessionId to match the routing id — a client that
      // sent a stale id in the body would otherwise be dispatched to the
      // wrong agent process.
      // 日本語: 本文の sessionId をルーティング用 ID に強制的に合わせる — 本文に古い ID を送ったクライアントは、さもないと
      // 誤ったエージェントプロセスへ送出されてしまう。
      let handoffOwnerPromptId: string | undefined;
      const result = entry.promptQueue.then(() =>
        telemetry.runWithContext(capturedContext, async () => {
          const queueWaitMs = Date.now() - queuedAt;
          telemetry.metrics?.promptQueueWait(queueWaitMs);
          // Check abort BEFORE promoting state — if `removePendingPrompt`
          // already aborted this entry, skip the running transition and
          // the `pending_prompt_started` event entirely.
          // 日本語: 状態を昇格する「前に」中断を確認する — `removePendingPrompt` がすでにこのエントリを中断していたら、running への遷移と
          // `pending_prompt_started` イベントを完全に飛ばす。
          dispatchSignal?.throwIfAborted();
          if (pendingAbort.signal.aborted) {
            // A deadline that expired while this prompt was still queued
            // aborted with the typed error; surface it to the caller so
            // queued and running expiry reject identically.
            // 日本語: このプロンプトがまだキュー待ちの間に期限が切れた場合は型付きエラーで中断されている。呼び出し元にそれを伝え、
            // キュー待ちと実行中の期限切れが同じように拒否されるようにする。
            if (
              pendingAbort.signal.reason instanceof PromptDeadlineExceededError
            ) {
              throw pendingAbort.signal.reason;
            }
            throw new DOMException('Prompt aborted', 'AbortError');
          }
          if (
            isReservedStandaloneSessionSourceType(entry.sourceType) &&
            entry.managedConversationBinding?.released !== true
          ) {
            throw standaloneWorkingDirectoryMissingError();
          }
          // A prompt queued before the quarantine began is still a new turn.
          // 日本語: 隔離開始前にキューに入ったプロンプトも、新しいターンであることに変わりない。
          assertChannelAdmitsPrompts(entry);
          pendingEntry.startedAt = Date.now();
          // If this prompt was queued behind another, promote it to
          // 'running' and publish a started event now that it has reached the
          // head of the FIFO. A promoted mid-turn message that starts
          // immediately (the turn settled while the POST was in flight) never
          // has a queued phase but still needs the started event: the
          // originator suppresses its own stream echo, and a daemon-owned
          // mid-turn message has no client-side row to render.
          // 日本語
          // このプロンプトが他のプロンプトの後ろでキュー待ちだった場合、FIFO の先頭に到達した今、'running' に昇格して開始イベントを発行する。
          // 即座に開始する昇格済みのターン途中メッセージ（POST 中にターンが決着した）はキュー待ちの段階を持たないが、開始イベントは必要:
          // 発信元は自分のストリームのエコーを抑止し、デーモン所有のターン途中メッセージにはクライアント側で描画する行が無いため。
          if (pendingEntry.state === 'queued' || isPromotedMidTurn) {
            if (pendingEntry.state === 'queued') {
              // Promotion can still fail before the child receives the prompt.
              // 日本語: 昇格は、子がプロンプトを受け取る前に失敗することもある。
              handoffOwnerPromptId =
                entry.todoStopGuardAwaitingQueuedPromptOwnerPromptId;
              pendingEntry.state = 'running';
            }
            entry.events.publish({
              type: 'pending_prompt_started',
              promptId: pendingEntry.promptId,
              data: {
                sessionId,
                promptId: pendingEntry.promptId,
                text: pendingEntry.text,
              },
              ...(originatorClientId ? { originatorClientId } : {}),
            });
          }
          const dispatchStartMs = Date.now();
          try {
            return await telemetry.withSpan(
              'prompt.dispatch',
              {
                'qwen-code.daemon.bridge.operation': 'prompt.dispatch',
                'session.id': sessionId,
                'qwen-code.daemon.prompt.queue_wait_ms': queueWaitMs,
                ...(context?.clientId
                  ? { 'qwen-code.client_id': context.clientId }
                  : {}),
              },
              async () => {
                // Degrade in place, never by re-admission: a fallback
                // re-admitted at the FIFO tail would double the terminal
                // for this promptId, transpose the turn behind later
                // prompts, and race the deferred close-on-prompt-complete
                // on a detached session.
                // 日本語: 再受付ではなく、その場で劣化させる: FIFO の末尾に再受付したフォールバックは、この promptId の終端を二重にし、ターンを
                // 後のプロンプトの後ろへ入れ替え、切り離されたセッションでのプロンプト完了時の延期クローズと競合してしまう。
                let dispatchBlocks = req.prompt;
                let resolvedPrompt: ContentBlock[];
                try {
                  resolvedPrompt =
                    await entry.attachments.resolveContent(dispatchBlocks);
                } catch (error) {
                  if (
                    !isPromotedMidTurn ||
                    !(error instanceof SessionAttachmentReferenceError)
                  ) {
                    throw error;
                  }
                  // Degrade per block: one dead reference drops itself and
                  // keeps its resolvable siblings instead of replacing the
                  // whole prompt with the marker.
                  // 日本語: ブロックごとに劣化させる: 1 つの死んだ参照はそれ自身だけを落とし、解決可能な兄弟は残す（プロンプト全体をマーカーで置き換えない）。
                  const perBlock =
                    await entry.attachments.resolveContentDegrading(
                      dispatchBlocks,
                    );
                  dispatchBlocks = perBlock.retainedBlocks;
                  // The batch resolve threw on a dead reference, so the
                  // marker always applies here.
                  // 日本語: 一括解決が死んだ参照で例外を投げたので、ここでは常にマーカーを付ける。
                  resolvedPrompt = withAttachmentDegradationMarker(
                    perBlock.resolvedBlocks,
                  );
                }
                const normalized: PromptRequest = telemetry.injectPromptContext(
                  {
                    ...req,
                    sessionId,
                    prompt: resolvedPrompt,
                  },
                );
                assertLivePromptEntry(sessionId, entry);
                const requestedRetry =
                  (req as unknown as { retry?: unknown }).retry === true;
                const isRetry = requestedRetry && entry.retryAllowed;
                entry.retryAllowed = false;
                // Trusted continuation: only `continueSession` sets this on the
                // context. It re-arms the continuation meta key that the strip
                // below removes from untrusted callers (see IDX-7 / the
                // DAEMON_CONTINUE_META_KEY note), so the continuation runs
                // through this tracked admission path instead of an untracked
                // internal agent prompt.
                // 日本語
                // 信頼済みの継続: これを文脈に設定するのは `continueSession` だけ。下の除去処理が信頼できない呼び出し元から取り除く継続メタキーを
                // 付け直し（IDX-7 / DAEMON_CONTINUE_META_KEY の注記を参照）、継続が追跡されない内部エージェントプロンプトではなく、この
                // 追跡付きの受付経路を通って実行されるようにする。
                const isContinue = context?.continue === true;
                const isRestoreAskUserQuestion =
                  context?.restoreAskUserQuestion === true;
                const promptRequest = (() => {
                  const copy = {
                    ...normalized,
                  } as PromptRequest & {
                    retry?: unknown;
                    delivery?: unknown;
                    eventDetailMode?: LiveReplayMode;
                  };
                  delete copy.retry;
                  delete copy.delivery;
                  delete copy.eventDetailMode;
                  const meta =
                    copy._meta && typeof copy._meta === 'object'
                      ? { ...copy._meta }
                      : {};
                  const promptDisplayText = channelDisplayText;
                  const channelOutputMode = meta[CHANNEL_OUTPUT_MODE_META_KEY];
                  delete meta[DAEMON_RETRY_META_KEY];
                  delete meta[INVOCATION_CONTEXT_META_KEY];
                  delete meta[PRIVATE_PARENT_CAPABILITY_META_KEY];
                  // External prompt callers cannot self-trigger a continuation;
                  // only `continueSession` (via the trusted `isContinue` flag
                  // below) re-arms it after this strip.
                  // 日本語: 外部のプロンプト呼び出し元は自分で継続を起こせない。この除去の後で付け直すのは `continueSession`（下の信頼済み `isContinue` フラグ経由）だけ。
                  delete meta[DAEMON_CONTINUE_META_KEY];
                  delete meta[DAEMON_CONFIRM_CANCELLATION_META_KEY];
                  delete meta[DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY];
                  delete meta[DAEMON_CHANNEL_DELIVERY_META_KEY];
                  delete meta[DAEMON_PROMPT_DISPLAY_TEXT_META_KEY];
                  delete meta[SUBMITTED_PROMPT_META_KEY];
                  delete meta[DAEMON_SUBMITTED_PROMPT_META_KEY];
                  meta[DAEMON_USER_PROMPT_META_KEY] =
                    context?.userPrompt === true || isPromotedMidTurn;
                  delete meta[DAEMON_PROMPT_SOURCE_META_KEY];
                  if (context?.userPrompt === true && context.promptSource) {
                    meta[DAEMON_PROMPT_SOURCE_META_KEY] = {
                      sessionId: context.promptSource.sessionId,
                      workspaceCwd: context.promptSource.workspaceCwd,
                    };
                  }
                  if (
                    typeof context?.submittedPrompt === 'string' &&
                    !isPromotedMidTurn &&
                    context?.channelPrompt !== true
                  ) {
                    meta[DAEMON_SUBMITTED_PROMPT_META_KEY] =
                      context.submittedPrompt;
                  }
                  delete meta[TURN_SKILL_LEASE_META_KEY];
                  if (context?.turnSkillLease)
                    meta[TURN_SKILL_LEASE_META_KEY] = context.turnSkillLease;
                  delete meta[DAEMON_MODEL_PROMPT_META_KEY];
                  delete meta[DAEMON_EXPECTED_APPROVAL_MODE_META_KEY];
                  delete meta[DAEMON_APPROVAL_MODE_BEFORE_START_META_KEY];
                  delete meta[DAEMON_ATTACHMENT_REFERENCES_META_KEY];
                  // Channel classification is authenticated channel-worker
                  // metadata; the daemon prompt route validates the worker
                  // authorization and re-arms it through the trusted
                  // `channelPrompt` context flag below.
                  // 日本語: チャネルの分類は認証済みチャネルワーカーのメタデータ。デーモンのプロンプトルートがワーカーの認可を検証し、下の信頼済み
                  // `channelPrompt` 文脈フラグを通じて付け直す。
                  delete meta[CHANNEL_PROMPT_META_KEY];
                  delete meta[CHANNEL_OUTPUT_MODE_META_KEY];
                  delete meta[CHANNEL_WORKFLOW_ORIGIN_META_KEY];
                  delete meta['qwen.goalProposalApproval'];
                  if (
                    originatorClientId !== undefined &&
                    entry.clientIds.has(originatorClientId) &&
                    !context?.channelPrompt &&
                    !isContinue &&
                    !isRestoreAskUserQuestion
                  ) {
                    meta['qwen.goalProposalApproval'] = true;
                  }
                  if (isRetry) {
                    meta[DAEMON_RETRY_META_KEY] = true;
                  }
                  if (isContinue) {
                    meta[DAEMON_CONTINUE_META_KEY] = true;
                    if (typeof context?.confirmCancellation === 'string')
                      meta[DAEMON_CONFIRM_CANCELLATION_META_KEY] =
                        context.confirmCancellation;
                  }
                  if (isRestoreAskUserQuestion) {
                    meta[DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY] = true;
                  }
                  if (context?.channelDelivery) {
                    meta[DAEMON_CHANNEL_DELIVERY_META_KEY] =
                      context.channelDelivery;
                  }
                  if (promptDisplayText !== undefined) {
                    meta[DAEMON_PROMPT_DISPLAY_TEXT_META_KEY] =
                      promptDisplayText;
                  }
                  if (modelPrompt !== undefined) {
                    meta[DAEMON_MODEL_PROMPT_META_KEY] = modelPrompt;
                  }
                  if (context?.expectedApprovalMode !== undefined) {
                    meta[DAEMON_EXPECTED_APPROVAL_MODE_META_KEY] =
                      context.expectedApprovalMode;
                  }
                  if (context?.approvalModeBeforeStart !== undefined) {
                    meta[DAEMON_APPROVAL_MODE_BEFORE_START_META_KEY] =
                      context.approvalModeBeforeStart;
                  }
                  const attachmentReferences = dispatchBlocks.filter(
                    isSessionAttachmentReference,
                  );
                  if (attachmentReferences.length > 0) {
                    meta[DAEMON_ATTACHMENT_REFERENCES_META_KEY] =
                      attachmentReferences;
                  }
                  if (context?.channelPrompt === true) {
                    meta[CHANNEL_PROMPT_META_KEY] = true;
                    if (channelOutputMode === 'per_task') {
                      meta[CHANNEL_OUTPUT_MODE_META_KEY] = channelOutputMode;
                    }
                    if (context.channelWorkflowOrigin) {
                      meta[CHANNEL_WORKFLOW_ORIGIN_META_KEY] =
                        context.channelWorkflowOrigin;
                    }
                  }
                  meta[INVOCATION_CONTEXT_META_KEY] =
                    opts.isWorkflowModeWriteAllowed
                      ? {
                          ...invocationContext,
                          workflowModeWriteAllowed:
                            opts.isWorkflowModeWriteAllowed(sessionId) === true,
                        }
                      : invocationContext;
                  if (Object.keys(meta).length > 0) {
                    copy._meta = meta;
                  } else {
                    delete copy._meta;
                  }
                  return copy;
                })();
                // Resolving attachments can yield; a quarantine that began
                // meanwhile still refuses the prompt before it is sent.
                // 日本語: 添付の解決は制御を譲ることがある。その間に始まった隔離でも、送信前にプロンプトを拒否する。
                assertChannelAdmitsPrompts(entry);
                if (isPromotedMidTurn && pendingEntry.removed) {
                  throw new DOMException('Prompt aborted', 'AbortError');
                }
                dispatchSignal?.throwIfAborted();
                context?.assertCanDispatch?.();
                entry.events.setEventDetailMode(eventDetailMode);
                entry.backgroundStartsSuspended = false;
                let resolveTerminal!: () => void;
                entry.activePromptTerminal = {
                  promptId: pendingEntry.promptId,
                  promise: new Promise<void>((resolve) => {
                    resolveTerminal = resolve;
                  }),
                  resolve: () => resolveTerminal(),
                };
                // The terminal can already be published bridge-side while
                // this dispatch was resolving attachments (deadline expiry,
                // teardown flush); the terminalPublished latch then
                // suppresses the resolve in publishPromptTerminal, and a
                // background admission awaiting this record would hang.
                // 日本語: この送出が添付を解決している間に、ブリッジ側で終端がすでに発行されていることがある（期限切れ、破棄時の一括終端）。
                // その場合 terminalPublished ラッチが publishPromptTerminal での resolve を抑止するので、この記録を待つバックグラウンドの受付がハングしてしまう。
                if (pendingEntry.terminalPublished) {
                  entry.activePromptTerminal.resolve();
                }
                entry.promptActive = true;
                entry.activePromptId = pendingEntry.promptId;
                delete entry.cancelBroadcastWithoutPrompt;
                delete entry.turnError;
                delete entry.turnErrorEvent;
                activePromptCounter++;
                entry.sessionLastSeenAt = Date.now();
                touchActivity(entry);
                if (originatorClientId === undefined) {
                  delete entry.activePromptOriginatorClientId;
                } else {
                  entry.activePromptOriginatorClientId = originatorClientId;
                }
                try {
                  // Echo the user prompt to the session bus so other SSE-subscribed
                  // clients see the input alongside the agent response.
                  //
                  // The interactive prompt path was the only one not emitting
                  // `user_message_chunk` — `Session#executePrompt` (the agent
                  // side) forwards the prompt directly to the LLM; the cron path
                  // (Session.ts:1402) and `HistoryReplayer` (line 65) emit it
                  // explicitly. Without this echo, multi-client UIs only saw
                  // assistant text from peer prompts — no record of who said what.
                  //
                  // Originator dedup: SDK consumers' `normalizeDaemonEvent` with
                  // `suppressOwnUserEcho: true` filters the echo when
                  // `event.originatorClientId === opts.clientId`. So the
                  // originator's local UI doesn't double-render its own input.
                  //
                  // Multi-modal: one envelope per content block. Non-text blocks
                  // pass through verbatim (the agent's Core multimodal echo is a
                  // for now the common text path is the immediate fix.
                  //
                  // Retry: skip echo — the original user_message_chunk is already
                  // in the transcript from the first attempt.
                  // Continuations carry no user prompt to echo (empty `prompt`);
                  // the original user_message_chunk is already in the transcript.
                  // 日本語
                  // ユーザーのプロンプトをセッションバスへエコーし、SSE を購読している他のクライアントがエージェントの応答と並べて入力を見られるようにする。
                  //
                  // 対話的なプロンプト経路だけが `user_message_chunk` を発行していなかった — `Session#executePrompt`（エージェント側）はプロンプトを
                  // 直接 LLM へ渡し、cron 経路（Session.ts:1402）と `HistoryReplayer`（65 行目）は明示的に発行する。このエコーが無いと、マルチクライアントの
                  // UI は他者のプロンプトに対するアシスタントのテキストしか見えず、誰が何を言ったかの記録が無かった。
                  //
                  // 発信元の重複排除: SDK 利用者の `normalizeDaemonEvent` は `suppressOwnUserEcho: true` のとき、
                  // `event.originatorClientId === opts.clientId` ならエコーを除外する。これにより発信元のローカル UI が自分の入力を二重描画しない。
                  //
                  // マルチモーダル: コンテンツブロックごとに 1 エンベロープ。テキスト以外のブロックはそのまま通す（【注意】原文のこの文は途中で
                  // 切れている: "the agent's Core multimodal echo is a" の後が欠落）。当面は一般的なテキスト経路が即効性のある修正。
                  //
                  // リトライ: エコーしない — 元の user_message_chunk は最初の試行からすでにトランスクリプトにある。
                  // 継続はエコーすべきユーザープロンプトを持たない（`prompt` が空）。元の user_message_chunk はすでにトランスクリプトにある。
                  if (!isRetry && !isContinue && !isRestoreAskUserQuestion) {
                    echoPromptToSessionBus(
                      entry,
                      {
                        ...promptRequest,
                        prompt: dispatchBlocks,
                      },
                      pendingEntry.promptId,
                      originatorClientId,
                      channelDisplayText,
                    );
                  }
                } catch (echoErr) {
                  settleActivePromptState(entry, pendingEntry.promptId);
                  throw echoErr;
                }
                const precedingBackgroundTurnId = entry.backgroundTurn?.turnId;
                const onWriteStarted = context?.onPromptWriteStarted;
                const onDispatched = context?.onPromptDispatched;
                const guardedDispatch =
                  context?.assertCanDispatch !== undefined ||
                  dispatchSignal !== undefined ||
                  onWriteStarted !== undefined ||
                  onDispatched !== undefined;
                const notifyDispatchObserver = (observer?: () => void) => {
                  try {
                    observer?.();
                  } catch (error) {
                    opts.onDiagnosticLine?.(
                      `qwen serve: prompt dispatch observer failed for session=${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
                      'warn',
                    );
                  }
                };
                const markPromptDispatched = () => {
                  pendingEntry.dispatched = true;
                  // A guarded write can still be refused before this point.
                  // Keep the Goal's ID for its terminal, retiring only its
                  // permission ownership once the prompt starts writing.
                  // 日本語: ガード付きの書き込みは、この時点の前でもまだ拒否されうる。終端のために Goal の ID は残し、プロンプトが書き込みを始めたら
                  // 権限の所有だけを退役させる。
                  if (entry.goalTurnId !== undefined) {
                    entry.retiringGoalTurnId = entry.goalTurnId;
                  }
                  clearGoalTurn(entry, permissionMediator);
                };
                if (!guardedDispatch) markPromptDispatched();
                const promptPromise = forwardPrompt(
                  entry.connection,
                  promptRequest,
                  guardedDispatch
                    ? {
                        signal: dispatchSignal,
                        assertCanWrite() {
                          if (pendingAbort.signal.aborted) {
                            throw new DOMException(
                              'Prompt aborted',
                              'AbortError',
                            );
                          }
                          if (
                            byId.get(sessionId) !== entry ||
                            isClosingOrAuthorizingClose(entry)
                          ) {
                            throw new SessionNotFoundError(sessionId);
                          }
                          assertChannelAdmitsPrompts(entry);
                          context?.assertCanDispatch?.();
                        },
                        onWriteStarted() {
                          markPromptDispatched();
                          notifyDispatchObserver(onWriteStarted);
                        },
                        onWritten() {
                          notifyDispatchObserver(onDispatched);
                        },
                      }
                    : undefined,
                )
                  .then((response) => {
                    // A successful RPC response proves the child drained its preceding automatic execution.
                    // 日本語: RPC の成功応答は、子が先行する自動実行を排出し終えたことの証明になる。
                    if (
                      precedingBackgroundTurnId &&
                      byId.get(sessionId) === entry
                    )
                      channelInfoForEntry(entry)?.client.finishBackgroundTurn(
                        sessionId,
                        precedingBackgroundTurnId,
                        'end_turn',
                      );
                    return response;
                  })
                  .finally(() => {
                    // Ownership-gated: a late settle after a deadline
                    // already released the FIFO must not clear the NEXT
                    // prompt's active state. The deferred
                    // close-on-prompt-complete lives in `result.finally`
                    // (after the terminal broadcast), not here.
                    // 日本語: 所有権で判定: 期限がすでに FIFO を解放した後の遅れた決着が、次のプロンプトのアクティブ状態をクリアしてはならない。
                    // プロンプト完了時の延期クローズはここではなく `result.finally`（終端のブロードキャスト後）にある。
                    settleActivePromptState(entry, pendingEntry.promptId);
                  });
                // Race against channel termination: if the underlying transport
                // dies (child crashed, stream torn down) WHILE the prompt is in
                // flight, the SDK's pending-request promise can hang because the
                // wire never delivers a response. Make the prompt fail-fast in
                // that case so the per-session FIFO doesn't poison the next
                // queued prompt with an unbounded await. See
                // `getTransportClosedReject` for the single-listener invariant.
                //
                // The optional `deadlinePromise` (DAEMON-003) joins the same
                // race: a buggy agent that ignores `cancel()` while keeping
                // the channel alive can otherwise hold this race open
                // indefinitely — the deadline rejection settles the raced
                // promise so the FIFO moves on even though the agent-side
                // `promptPromise` never resolves.
                // 日本語
                // チャネル終了と race させる: プロンプト送信中に下層のトランスポートが死ぬ（子のクラッシュ、ストリームの破棄）と、ワイヤが応答を
                // 届けないので SDK の保留リクエストの Promise がハングしうる。その場合にプロンプトを即座に失敗させ、セッションごとの FIFO が
                // 無制限の await で次のキュー待ちプロンプトを汚染しないようにする。単一リスナーの不変条件は `getTransportClosedReject` 参照。
                //
                // 任意の `deadlinePromise`（DAEMON-003）も同じ race に加わる: `cancel()` を無視しつつチャネルを生かし続けるバグのあるエージェントは、
                // さもないとこの race を無期限に開いたままにできる — 期限の拒否が race した Promise を決着させるので、エージェント側の
                // `promptPromise` が決して解決しなくても FIFO は先へ進む。
                const racedPromise = deadlinePromise
                  ? raceLongLived(
                      [promptPromise, deadlinePromise],
                      getTransportClosedReject(entry),
                    )
                  : raceLongLived(
                      promptPromise,
                      getTransportClosedReject(entry),
                    );

                const cancelDispatchedTurnApprovals = () => {
                  if (pendingEntry.dispatched) {
                    permissionMediator.cancelForTurnCancel(sessionId);
                  }
                };
                // The user echo (`echoPromptToSessionBus`) was already published
                // BEFORE the forward. If the forward itself fails (transport died,
                // ACP child error) and it wasn't a user-initiated cancel that
                // already broadcast, peers would be stuck with no terminal signal.
                // Emit a compensating `prompt_cancelled{reason:'forward_failed'}`
                // so the turn visibly ends. The `...Once` latch dedups against
                // the abort path. Side-effect only — the caller's `racedPromise`
                // reference still surfaces the rejection.
                // 日本語
                // ユーザーのエコー（`echoPromptToSessionBus`）は転送の「前に」すでに発行済み。転送自体が失敗し（トランスポートの死、ACP の子のエラー）、
                // それがすでにブロードキャスト済みのユーザー起点のキャンセルでなければ、他の購読者は終端シグナルを受け取れずに取り残される。
                // 補償として `prompt_cancelled{reason:'forward_failed'}` を発行し、ターンが目に見えて終わるようにする。`...Once` ラッチが中断経路との
                // 重複を排除する。副作用のみ — 呼び出し元の `racedPromise` 参照は引き続き拒否を表面化させる。
                void racedPromise
                  .then(
                    () => {},
                    (err) => {
                      if (err instanceof PromptDeadlineExceededError) {
                        // onDeadline already published the terminal and
                        // aborted the prompt — the abort listener (onAbort)
                        // ran synchronously and handled the cancel broadcast
                        // and cancellation handshake. Nothing to compensate.
                        // 日本語: onDeadline がすでに終端を発行しプロンプトを中断した — 中断リスナー（onAbort）が同期的に実行され、キャンセルの
                        // ブロードキャストとキャンセルのハンドシェイクを処理済み。補償するものは無い。
                        return;
                      }
                      if (
                        err instanceof DOMException &&
                        err.name === 'AbortError' &&
                        pendingEntry.state === 'queued'
                      ) {
                        writeStderrLine(
                          `sendPrompt: queued prompt removed before agent forward for session ${sessionId}`,
                        );
                        return;
                      }
                      if (extractJsonRpcErrorField(err, 'errorKind')) {
                        // Structured turn error (e.g. loop_detected): the
                        // forward succeeded and the daemon rejected the turn
                        // after running it. The formal turn_error terminal
                        // already ends the turn visibly; a phantom
                        // forward-failure line and prompt_cancelled broadcast
                        // would misreport it.
                        // 日本語: 構造化されたターンエラー（例: loop_detected）: 転送は成功し、デーモンがターンを実行した後でそれを拒否した。正式な
                        // turn_error 終端がすでにターンを目に見えて終わらせており、幻の転送失敗の行と prompt_cancelled のブロードキャストは誤報になる。
                        cancelDispatchedTurnApprovals();
                        return;
                      }
                      writeStderrLine(
                        `sendPrompt: forward failed for session ${sessionId}: ${extractErrorMessage(err)}`,
                      );
                      broadcastPromptCancelledOnce(
                        entry,
                        sessionId,
                        pendingEntry.promptId,
                        originatorClientId,
                        'forward_failed',
                      );
                      cancelDispatchedTurnApprovals();
                    },
                  )
                  .catch(() => {});

                // Always wire `pendingAbort.signal` (not the caller's
                // `signal` directly) so that `removePendingPrompt` can
                // trigger the cancel path on running prompts too.
                // 日本語: 呼び出し元の `signal` を直接ではなく常に `pendingAbort.signal` を配線し、`removePendingPrompt` が実行中のプロンプトでも
                // キャンセル経路を起動できるようにする。
                const abortSignal = pendingAbort.signal;
                const onAbort = () => {
                  broadcastPromptCancelledOnce(
                    entry,
                    sessionId,
                    pendingEntry.promptId,
                    originatorClientId,
                  );
                  cancelDispatchedTurnApprovals();
                  if (
                    pendingEntry.dispatched &&
                    byId.get(sessionId) === entry
                  ) {
                    void forwardRunningPromptCancel(entry, pendingEntry, {
                      sessionId,
                      _meta: {
                        [PROMPT_CANCEL_REASON_META_KEY]:
                          abortSignal.reason === USER_CANCEL_ABORT_REASON ||
                          pendingEntry.userCancelRequested
                            ? 'user'
                            : 'interrupted',
                      },
                    }).catch((err) => {
                      writeStderrLine(
                        `[pending-prompt] cancel forward failed after removePendingPrompt session=${sessionId}: ${extractErrorMessage(err)}`,
                      );
                    });
                  }
                };
                if (abortSignal.aborted) {
                  onAbort();
                } else {
                  abortSignal.addEventListener('abort', onAbort, {
                    once: true,
                  });
                  if (abortSignal.aborted) onAbort();
                  racedPromise
                    .finally(() =>
                      abortSignal.removeEventListener('abort', onAbort),
                    )
                    .catch(() => {});
                }
                return racedPromise;
              },
            );
          } finally {
            telemetry.metrics?.promptDuration(Date.now() - dispatchStartMs);
          }
        }),
      );
      // Do not reorder — this `result.then` must stay registered before the
      // `result.finally` below: handlers on the same promise run in
      // registration order and the broadcasts are synchronous, which is what
      // guarantees the terminal frame precedes the deferred
      // close-on-prompt-complete in `result.finally`.
      // 日本語
      // 順序を変えないこと — この `result.then` は下の `result.finally` より前に登録されていなければならない: 同じ Promise のハンドラーは
      // 登録順に実行され、ブロードキャストは同期的なので、それによって終端フレームが `result.finally` 内のプロンプト完了時の延期クローズより
      // 先に来ることが保証される。
      result.then(
        (promptResult) => {
          publishPromptTerminal(entry, pendingEntry, {
            kind: 'complete',
            result: promptResult,
          });
          if (promptResult.stopReason === 'cancelled') {
            releaseGuardWaitWithoutSuccessor();
          } else if (
            handoffOwnerPromptId !== undefined &&
            entry.todoStopGuardAwaitingQueuedPromptOwnerPromptId ===
              handoffOwnerPromptId
          ) {
            delete entry.todoStopGuardAwaitingQueuedPromptOwnerPromptId;
          }
        },
        (err) => {
          publishPromptFailure(err);
          releaseGuardWaitWithoutSuccessor();
        },
      );
      // Tail swallows failures so subsequent prompts still run. The caller
      // still sees rejections on its own `result` reference.
      // 日本語: 末尾で失敗を握りつぶし、後続のプロンプトが引き続き実行されるようにする。呼び出し元は自分の `result` 参照で拒否を観測できる。
      const drainCancelForwarding = async (): Promise<void> => {
        try {
          await pendingEntry.cancelForwardDrain;
        } catch {
          // The initiating mutation already reports or logs forwarding
          // failures. The queue only needs to fence any in-flight write.
          // 日本語: 発端となった変更処理がすでに転送の失敗を報告またはログ出力している。キューは送信中の書き込みを保護するだけでよい。
        }
      };
      entry.promptQueue = result.then(
        drainCancelForwarding,
        drainCancelForwarding,
      );
      result
        .finally(() => {
          signal?.removeEventListener('abort', onCallerAbort);
          dispatchSignal?.removeEventListener('abort', onQueuedDispatchAbort);
          if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
          // Remove this prompt from the pending list and publish a
          // completed event so SSE subscribers can update their queue view.
          // A removed RUNNING prompt is still on the list (see
          // `removePendingPrompt`) — splice it now, but skip the `completed`
          // event: its `pending_prompt_completed{state:'removed'}` already
          // announced the queue-view change.
          // 日本語
          // このプロンプトを保留一覧から取り除き、SSE 購読者がキューの表示を更新できるよう completed イベントを発行する。
          // 削除された「実行中」のプロンプトはまだ一覧にある（`removePendingPrompt` 参照）— ここで取り除くが、`completed` イベントは
          // 飛ばす: その `pending_prompt_completed{state:'removed'}` がすでにキュー表示の変化を告知しているため。
          const listIdx = entry.pendingPromptList.indexOf(pendingEntry);
          if (listIdx !== -1) {
            entry.pendingPromptList.splice(listIdx, 1);
            // Only publish `completed` when the prompt was genuinely queued
            // (and thus had an `added` event). The first prompt on an idle
            // session starts immediately without `added`, so publishing
            // `completed` would produce an unpaired event.
            // 日本語: 本当にキュー待ちだった（したがって `added` イベントがあった）場合だけ `completed` を発行する。アイドルなセッションの
            // 最初のプロンプトは `added` 無しで即座に開始するので、`completed` を発行すると対になっていないイベントになる。
            if (isQueued && !pendingEntry.removed) {
              try {
                entry.events.publish({
                  type: 'pending_prompt_completed',
                  promptId: pendingEntry.promptId,
                  data: {
                    sessionId,
                    promptId: pendingEntry.promptId,
                    state: 'completed',
                  },
                  ...(originatorClientId ? { originatorClientId } : {}),
                });
              } catch {
                /* bus may be closed during session teardown （訳: セッション破棄中はバスが閉じている可能性がある） */
              }
            }
          }
          const goalOwnsQueue =
            !pendingEntry.dispatched && entry.goalTurnActive === true;
          const shouldSettleMidTurnQueue =
            !goalOwnsQueue &&
            entry.pendingPromptCount === 1 &&
            !entry.backgroundTurn &&
            !entry.closing &&
            byId.get(entry.sessionId) === entry;
          const undrainedMessages = shouldSettleMidTurnQueue
            ? entry.midTurnMessageQueue.splice(0)
            : [];
          // A refused prompt never took ownership of the active Goal's
          // queue or its held send-now request.
          // 日本語: 拒否されたプロンプトは、アクティブな Goal のキューやその保留中の「今すぐ送信」要求の所有権を取っていない。
          if (!goalOwnsQueue) delete entry.sendNowAfterDrains;
          // An approval this turn asked for can no longer be answered: a
          // send-now interrupt ends the turn from inside the child, which
          // stops waiting on the request without the host's cancel path.
          // 日本語: このターンが求めた承認にはもう答えられない: 「今すぐ送信」の割り込みは子の内部からターンを終わらせ、ホストの
          // キャンセル経路を通らずに要求の待機をやめるため。
          if (pendingEntry.dispatched) {
            permissionMediator.cancelForPrompt(
              sessionId,
              pendingEntry.promptId,
            );
          }
          // Release the old turn before handing back queue-only messages. Its
          // caller synchronously reserves the next FIFO slot, then ordinary
          // promotions follow it without exposing the fallback as queued.
          // 日本語: キュー専用メッセージを返す前に古いターンを解放する。その呼び出し元は同期的に次の FIFO 枠を予約し、通常の昇格は
          // フォールバックをキュー待ちとして見せずにその後に続く。
          releasePromptSlot();
          settleUndrainedMidTurnMessages(entry, undrainedMessages);
          // DAEMON-005: deferred close-on-prompt-complete. Lives here (not
          // in `promptPromise.finally`) so the terminal broadcast — the
          // `result.then` registered above on this same promise — runs
          // before the bus closes. Conditions: nobody attached or
          // subscribed, no other prompt pending (a queued successor keeps
          // the session draining and triggers its own close), and this
          // exact entry is still registered — after killSession's eager
          // delete the same persisted id can be re-registered as a NEW
          // entry by `session/load`, which a late settle must not close.
          // schedulePromptSettledClose defers the close by
          // sessionPromptSettledCloseGraceMs (default 0 = immediate) so
          // poll-based clients can reconnect without a session rebuild.
          // 日本語
          // DAEMON-005: プロンプト完了時の延期クローズ。（`promptPromise.finally` ではなく）ここに置くのは、終端のブロードキャスト — 上で同じ
          // Promise に登録した `result.then` — がバスのクローズ前に実行されるようにするため。条件: 誰もアタッチ/購読しておらず、他に保留中の
          // プロンプトが無く（キュー待ちの後続がいればセッションは排出を続け、自分でクローズを起こす）、このエントリそのものがまだ登録されていること —
          // killSession の即時削除の後、同じ永続化 ID が `session/load` によって「新しい」エントリとして再登録されうるが、遅れた決着がそれを
          // 閉じてはならない。schedulePromptSettledClose はクローズを sessionPromptSettledCloseGraceMs（既定 0 = 即時）だけ延期し、
          // ポーリング型クライアントがセッション再構築なしで再接続できるようにする。
          schedulePromptSettledClose(entry);
          drainQuarantinedChannelFor(entry);
        })
        .catch(() => {});
      // Arm only after synchronous admission succeeds. The signal may have
      // aborted in an admission callback, before the queued work can run.
      // 日本語: 同期的な受付が成功した後でのみ設定する。シグナルは、キュー待ちの作業が実行される前に受付のコールバック内で中断済みかもしれない。
      if (signal?.aborted) {
        onCallerAbort();
      } else {
        signal?.addEventListener('abort', onCallerAbort, {
          once: true,
          signal: pendingAbort.signal,
        });
      }
      return result;
    },

    // 【補足】cancelSession: `POST /session/:id/cancel` の本体。アクティブなプロンプトにだけ ACP の cancel 通知を送る（キュー待ちは対象外）。
    // 先に prompt_cancelled をブロードキャストし、保留中の権限要求を cancelled で解決してから通知を転送する。
    async cancelSession(sessionId, req, context) {
      opts.onDiagnosticLine?.(
        `qwen serve: bridge cancelSession for session=${sessionId}`,
        'info',
      );
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const cancelOriginatorClientId = resolveTrustedClientId(
        entry,
        context?.clientId,
      );
      entry.cancelGeneration += 1;
      entry.backgroundAdmissionEpoch =
        (entry.backgroundAdmissionEpoch ?? 0) + 1;
      entry.backgroundStartsSuspended = true;
      const runningPrompt = entry.pendingPromptList.find(
        (pending) => pending.state === 'running' && !pending.terminalPublished,
      );
      // Broadcast `prompt_cancelled` so other SSE-subscribed clients see
      // the cancel as a first-class event rather than inferring it from
      // the absence of further `agent_message_chunk` frames. Mirrors
      // `session_closed` — same audit gap (cross-client sync audit,
      // 2026-05-24). Published before the ACP cancel forward (see the
      // "cancel requested, not confirmed" semantic in
      // `broadcastPromptCancelled`).
      //
      // Unconditional by design: not gated on `activePromptOriginatorClientId`
      // because that field is only set when the active prompt carried an
      // originator — gating on it would drop the broadcast for anonymous
      // active prompts. A cancel against a genuinely idle session is a
      // harmless no-op that consumers treat idempotently.
      //
      // The pending-permission resolution below intentionally omits the
      // originator stamp (those resolutions are system-initiated, not
      // user-voted); this top-level `prompt_cancelled` carries the
      // cancelling client so peer UIs can attribute it.
      //
      // `...Once` dedups against the `sendPrompt` abort path by prompt id, so
      // a client that POSTs /cancel and then drops its socket doesn't emit two
      // `prompt_cancelled` frames for the same turn.
      // 日本語
      // `prompt_cancelled` をブロードキャストし、SSE を購読している他のクライアントが、以降の `agent_message_chunk` が来ないことから推測する
      // のではなく、キャンセルを第一級のイベントとして見られるようにする。`session_closed` と同じ（クライアント間同期の監査で見つかった同じ
      // 欠落、2026-05-24）。ACP の cancel 転送の前に発行する（`broadcastPromptCancelled` の「キャンセルは要求されたが未確定」の意味を参照）。
      //
      // 設計上、無条件に行う: `activePromptOriginatorClientId` で判定しないのは、そのフィールドはアクティブなプロンプトが発信元を持つ場合にしか
      // 設定されず、判定すると匿名のアクティブプロンプトでブロードキャストが落ちてしまうため。本当にアイドルなセッションへのキャンセルは
      // 無害な no-op で、利用者は冪等に扱う。
      //
      // 下の保留中の権限要求の解決は意図的に発信元を付けない（それらの解決はシステム起点で、ユーザーの投票ではない）。この最上位の
      // `prompt_cancelled` はキャンセルしたクライアントを持つので、他の UI がその帰属を表示できる。
      //
      // `...Once` は prompt ID で `sendPrompt` の中断経路との重複を排除するので、/cancel を POST してからソケットを切ったクライアントが
      // 同じターンに 2 つの `prompt_cancelled` フレームを出すことは無い。
      broadcastPromptCancelledOnce(
        entry,
        sessionId,
        entry.activePromptId ??
          entry.backgroundTurn?.turnId ??
          runningPrompt?.promptId,
        cancelOriginatorClientId,
      );
      // ACP spec: cancelling a prompt MUST resolve outstanding
      // requestPermission calls with outcome.cancelled. Do this *before*
      // forwarding the notification so the agent's wind-down sees the
      // resolutions.
      // 日本語: ACP 仕様: プロンプトのキャンセルは、未解決の requestPermission 呼び出しを outcome.cancelled で解決しなければならない（MUST）。
      // エージェントの終了処理がその解決を見られるよう、通知の転送「前に」行う。
      permissionMediator.cancelForTurnCancel(sessionId);
      // Cancel intentionally bypasses the prompt queue: it's a notification
      // that the agent uses to wind down the *currently active* prompt, not
      // something to wait behind queued work.
      //
      // CONTRACT (multi-prompt clients): cancel affects ONLY the active
      // prompt. Any prompts the client previously POSTed and that are
      // still queued behind the active one will continue to execute
      // after the active prompt resolves with `stopReason: 'cancelled'`.
      // This matches ACP's "cancel is a wind-down notification for the
      // current turn" semantics — multi-prompt queueing is a daemon
      // convenience, not in spec, so we don't extend cancel's reach
      // there. Clients that want a hard stop should stop posting new
      // prompts and call `cancelSession` after their last prompt
      // resolves, or kill the session via the channel-exit path.
      // 日本語
      // キャンセルは意図的にプロンプトキューを迂回する: それはエージェントが「現在アクティブな」プロンプトを終わらせるために使う通知であり、
      // キュー待ちの作業の後ろで待つものではない。
      //
      // 契約（複数プロンプトのクライアント向け）: キャンセルが影響するのはアクティブなプロンプトだけ。クライアントが以前に POST し、
      // アクティブなものの後ろでまだキュー待ちのプロンプトは、アクティブなプロンプトが `stopReason: 'cancelled'` で解決した後も実行され続ける。
      // これは ACP の「cancel は現在のターンを終わらせる通知」という意味に合わせたもの — 複数プロンプトのキューイングは仕様外のデーモンの
      // 便宜機能なので、cancel の効力をそこまで広げない。完全に止めたいクライアントは、新しいプロンプトの送信をやめ、最後のプロンプトが
      // 解決した後に `cancelSession` を呼ぶか、チャネル終了の経路でセッションを kill すること。
      const notif: CancelNotification = req
        ? { ...req, sessionId }
        : { sessionId };
      telemetry.metrics?.cancelled();
      await telemetry.withSpan(
        'session.cancel',
        {
          'qwen-code.daemon.bridge.operation': 'session.cancel',
          'session.id': sessionId,
        },
        async () => {
          if (runningPrompt) {
            const forwarding =
              runningPrompt.dispatched === true &&
              entry.activePromptId === runningPrompt.promptId
                ? forwardRunningPromptCancel(entry, runningPrompt, notif)
                : Promise.resolve();
            // The abort reason, not `notif`, is what `onAbort` translates back
            // into forwarded cancel metadata, so a cancel that lands before
            // dispatch (gate false, no direct forward) must still carry the
            // caller-declared provenance instead of being re-labelled 'user'.
            // A user cancel after an earlier interruption cannot rewrite that
            // immutable reason, so it is latched on the entry for `onAbort`.
            // 日本語
            // `onAbort` が転送用のキャンセルメタデータに変換し戻すのは `notif` ではなく中断理由（abort reason）なので、送出前に届いたキャンセル
            // （ゲートが false で直接転送されない）でも、'user' と付け替えられずに呼び出し元が宣言した由来を持たせる必要がある。先に中断が
            // あった後のユーザーのキャンセルはその不変の理由を書き換えられないので、`onAbort` のためにエントリにラッチしておく。
            if (
              getPromptCancelAbortReason(notif._meta) ===
              USER_CANCEL_ABORT_REASON
            ) {
              runningPrompt.userCancelRequested = true;
            }
            runningPrompt.abortController.abort(
              getPromptCancelAbortReason(notif._meta),
            );
            await forwarding;
            return;
          }
          try {
            await entry.connection.cancel(notif);
          } catch (err) {
            if (isNotCurrentlyGeneratingCancelError(err)) return;
            throw err;
          }
        },
      );
    },

    // 【補足】subscribeEvents: `GET /session/:id/events`（SSE）の本体。セッションの EventBus を購読する非同期イテレーター
    // （AsyncIterable）を返す。Last-Event-ID があればリングバッファから再送（replay）し、snapshot オプション時は合成の
    // session_snapshot フレームを差し込む。
    subscribeEvents(sessionId, subOpts) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const raw = entry.events.subscribe(subOpts);
      // DAEMON-005: a reconnecting poll-based client stops the deferred timer
      // but keeps the grace-hold stamp alive so the session survives the
      // subscribe → drain → detach cycle. `detachClient` re-arms the timer
      // for the remaining window once the last subscriber drops. Only cancel
      // after subscribe succeeds so a failed subscribe preserves the pending
      // close.
      // 日本語: DAEMON-005: 再接続したポーリング型クライアントは延期タイマーを止めるが、猶予保持の記録は残し、セッションが
      // subscribe → drain → detach のサイクルを生き延びるようにする。最後の購読者が去ると `detachClient` が残り時間でタイマーを再設定する。
      // subscribe が成功した後でだけ取り消すので、失敗した subscribe は保留中のクローズを保つ。
      cancelPromptSettledTimer(entry);
      if (!subOpts?.snapshot) return raw;

      // A5: wrap the iterator to inject a synthetic `session_snapshot`
      // frame so a freshly attached / reconnecting client can seed its
      // side-channel reducer without an extra round-trip. Captures cached
      // state synchronously at yield time.
      //
      // The bus only emits `replay_complete` on the `Last-Event-ID`
      // resume path (`eventBus.subscribe` gates the whole replay block on
      // `opts.lastEventId !== undefined`). A fresh connection has no
      // `Last-Event-ID`, so it never sees `replay_complete` — keying the
      // snapshot solely off that sentinel silently no-ops on the primary
      // use case (initial attach). So inject up front when there is no
      // resume cursor, and otherwise after `replay_complete` so the
      // client applies replayed deltas before the snapshot seeds state.
      // 日本語
      // A5: イテレーターをラップして合成の `session_snapshot` フレームを差し込み、新しくアタッチ/再接続したクライアントが追加の往復なしに
      // サイドチャネルのリデューサーを初期化できるようにする。キャッシュ状態は yield 時に同期的に取得する。
      //
      // バスが `replay_complete` を出すのは `Last-Event-ID` による再開経路だけ（`eventBus.subscribe` はリプレイ処理全体を
      // `opts.lastEventId !== undefined` で判定する）。新しい接続には `Last-Event-ID` が無いので `replay_complete` は決して来ない —
      // その番兵だけでスナップショットを判定すると、主な用途（初回アタッチ）で黙って何もしない。そこで再開カーソルが無ければ最初に差し込み、
      // それ以外は `replay_complete` の後に差し込んで、クライアントがリプレイされた差分を適用してからスナップショットで状態を初期化するようにする。
      const snapshotFrame = (): BridgeEvent => ({
        v: EVENT_SCHEMA_VERSION,
        type: 'session_snapshot',
        data: {
          sessionId: entry.sessionId,
          currentModelId: entry.currentModelId ?? null,
          currentApprovalMode: entry.currentApprovalMode ?? null,
          ...(entry.planExecutionMode
            ? { planExecutionMode: entry.planExecutionMode }
            : {}),
          recordingDegraded: entry.recordingDegraded,
        },
      });
      async function* withSnapshot(): AsyncIterable<BridgeEvent> {
        let injected = false;
        if (subOpts?.lastEventId === undefined) {
          yield snapshotFrame();
          injected = true;
        }
        for await (const event of raw) {
          yield event;
          if (!injected && event.type === 'replay_complete') {
            yield snapshotFrame();
            injected = true;
          }
        }
      }
      return withSnapshot();
    },

    getSessionLastEventId(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      return entry.events.lastEventId;
    },

    getSessionPendingPermissionIds(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      return [...entry.pendingPermissionIds];
    },

    getSessionEventEpoch(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      return entry.events.epoch;
    },

    getSessionCurrentCwd(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      return entry.effectiveCwd;
    },

    getSessionReplaySnapshot(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      return entry.events.snapshotReplay();
    },

    // 【補足】respondToPermission / respondToSessionPermission: 権限要求（ツール実行の許可など）へのクライアントの投票を
    // MultiClientPermissionMediator へ渡す。存在の有無が漏れないよう、エラーの優先順位（404 を 400 より先に）に注意している。
    respondToPermission(requestId, response, context) {
      // Legacy workspace-level vote route. Look up the session via
      // mediator's resolved+pending peek, forward to session-scoped
      // handler if both ids agree.
      // 日本語: 旧来のワークスペース単位の投票ルート。mediator の解決済み+保留中の参照（peek）でセッションを探し、両方の ID が一致すれば
      // セッション単位のハンドラーへ転送する。
      const sessionId = permissionMediator.peekSessionFor(requestId);
      // Also check `byId.has(sessionId)`. The mediator's resolved LRU
      // survives session teardown by design; without this guard,
      // `respondToSessionPermission` would throw `SessionNotFoundError`
      // once `byId.delete(sessionId)` ran.
      // 日本語: `byId.has(sessionId)` も確認する。mediator の解決済み LRU は設計上セッション破棄後も残るので、このガードが無いと
      // `byId.delete(sessionId)` の実行後に `respondToSessionPermission` が `SessionNotFoundError` を投げてしまう。
      if (sessionId === undefined || !byId.has(sessionId)) {
        // Short-circuit to false (404) BEFORE clientId validation when
        // the requestId is unknown. Without this, a probe with a
        // fabricated clientId could distinguish "session exists with
        // these clients" (400) from "no such request" (404), creating
        // a cross-session client-registration oracle.
        // 日本語: requestId が未知なら、clientId の検証「前に」false（404）で即座に返す。これが無いと、でっち上げた clientId での探りで
        // 「これらのクライアントを持つセッションが存在する」（400）と「そのようなリクエストは無い」（404）を区別でき、セッションを
        // またいだクライアント登録の神託（oracle。情報漏えいの手がかり）になってしまう。
        writeStderrLine(
          `qwen serve: legacy permission vote ${JSON.stringify(requestId)} ` +
            `has no live session (peek returned ${JSON.stringify(sessionId)}); ` +
            `returning 404.`,
        );
        return false;
      }
      return this.respondToSessionPermission(
        sessionId,
        requestId,
        response,
        context,
      );
    },

    respondToSessionPermission(sessionId, requestId, response, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      // Cross-session reject: a vote whose requestId belongs to a
      // DIFFERENT session must return false (404) WITHOUT validating
      // `context.clientId` against this session's registry.
      // 日本語: セッション横断の拒否: requestId が「別の」セッションに属する投票は、このセッションのレジストリに対して `context.clientId` を
      // 検証せずに false（404）を返さなければならない。
      const actualSessionId = permissionMediator.peekSessionFor(requestId);
      if (actualSessionId !== undefined && actualSessionId !== sessionId) {
        teeServeDebugLine(
          `rejected permission vote ${JSON.stringify(requestId)} ` +
            `for session ${JSON.stringify(sessionId)}; request belongs to ` +
            `session ${JSON.stringify(actualSessionId)}.`,
        );
        return false;
      }
      // Error precedence: when `peekSessionFor` returns `undefined`
      // (timed out / LRU-evicted / never registered), return `false`
      // (404) BEFORE any clientId validation. Without this guard,
      // execution falls through to `resolveTrustedClientId` which
      // throws `InvalidClientIdError` (400), leaking session-exists
      // information. Logged unconditionally so operators can correlate
      // unexpected 404s without debug mode.
      // 日本語
      // エラーの優先順位: `peekSessionFor` が `undefined`（タイムアウト / LRU から追い出し / 未登録）を返したら、clientId の検証「前に」
      // `false`（404）を返す。このガードが無いと処理は `resolveTrustedClientId` に進み、`InvalidClientIdError`（400）を投げて
      // セッションの存在情報を漏らしてしまう。運用者が debug モード無しで予期しない 404 を突き合わせられるよう、無条件にログを出す。
      if (actualSessionId === undefined) {
        writeStderrLine(
          `qwen serve: rejected permission vote ${JSON.stringify(requestId)} ` +
            `for session ${JSON.stringify(sessionId)}; mediator has no ` +
            `pending or resolved record (unknown / timed out / LRU-evicted).`,
        );
        return false;
      }
      // requestId matches THIS session — only now validate clientId.
      // `resolveTrustedClientId` throws `InvalidClientIdError`
      // (mapped to 400 by the route) when the supplied id isn't in
      // `entry.clientIds`.
      // 日本語: requestId がこのセッションに一致した — ここで初めて clientId を検証する。`resolveTrustedClientId` は、渡された ID が
      // `entry.clientIds` に無ければ `InvalidClientIdError`（ルートで 400 に対応付け）を投げる。
      const trustedClientId = resolveTrustedClientId(entry, context?.clientId);
      // Voter cancel sentinel: when the ACP body is
      // `{outcome: 'cancelled'}`, the wire frame doesn't carry an
      // `optionId`. Map it to the mediator-internal sentinel so
      // the mediator can resolve the pending as cancelled
      // regardless of the active policy.
      //
      // The mediator recognizes `CANCEL_VOTE_SENTINEL` BEFORE
      // validating the option against `allowedOptionIds`, so a wire
      // client sending `{outcome: 'selected', optionId: '__cancelled__'}`
      // would short-circuit all policy dispatch. Enforce the
      // precondition here — the collision-defense at request issue
      // time already prevents agents from advertising the sentinel
      // as an option, so this guard closes the only remaining vector.
      // 日本語
      // 投票者のキャンセル番兵: ACP の本文が `{outcome: 'cancelled'}` のとき、ワイヤのフレームは `optionId` を持たない。mediator 内部の番兵に
      // 対応付け、有効なポリシーにかかわらず mediator が保留をキャンセルとして解決できるようにする。
      //
      // mediator は `allowedOptionIds` に対する選択肢の検証「前に」`CANCEL_VOTE_SENTINEL` を認識するので、
      // `{outcome: 'selected', optionId: '__cancelled__'}` を送るワイヤクライアントはすべてのポリシー判定をすり抜けられてしまう。
      // ここで前提条件を強制する — 要求発行時の衝突防御がすでにエージェントによる番兵の選択肢広告を防いでいるので、このガードで
      // 残る唯一の攻撃経路を塞ぐ。
      if (
        response.outcome.outcome === 'selected' &&
        response.outcome.optionId === CANCEL_VOTE_SENTINEL
      ) {
        throw new InvalidPermissionOptionError(requestId, CANCEL_VOTE_SENTINEL);
      }
      const optionId =
        response.outcome.outcome === 'selected'
          ? response.outcome.optionId
          : CANCEL_VOTE_SENTINEL;
      const voterMetadata = extractPermissionResponseMetadata(response);
      const outcome = permissionMediator.vote({
        requestId,
        sessionId,
        clientId: trustedClientId,
        optionId,
        receivedAtMs: Date.now(),
        fromLoopback: context?.fromLoopback ?? false,
        ...(voterMetadata ? { metadata: voterMetadata } : {}),
      });
      switch (outcome.kind) {
        case 'resolved':
        case 'recorded': // consensus-policy intermediate vote （合意ポリシーでの途中の投票）
          return true;
        case 'already_resolved':
          // Mediator already emitted `permission_already_resolved`. （訳: mediator がすでに `permission_already_resolved` を発行済み）
          return false;
        case 'unknown_request':
          teeServeDebugLine(
            `rejected permission vote ${JSON.stringify(requestId)} ` +
              `for session ${JSON.stringify(sessionId)}; mediator has no ` +
              `pending or resolved record.`,
          );
          return false;
        case 'forbidden':
          throw new PermissionForbiddenError(
            requestId,
            sessionId,
            outcome.reason,
          );
        default: {
          const _exhaustive: never = outcome;
          throw new Error(
            `unreachable PermissionVoteOutcome: ${JSON.stringify(_exhaustive)}`,
          );
        }
      }
    },

    // 【補足】branchSession: セッションの履歴を分岐（fork）させて新しいセッションを作る。元セッションのチャネルで分岐を実行し、
    // 永続化された新セッションを restore で開く。ACP は送出後の分岐をキャンセルできないため、実際の結果が分かるまでキューと予約を保持する。
    async branchSession(sessionId, req, context) {
      if (shuttingDown) throw new Error('AcpSessionBridge is shutting down');

      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      if (channelInfoForEntry(entry)?.harness.executionEngine === 'managed') {
        throw new ManagedSessionBranchUnsupportedError(sessionId);
      }
      if (isClosingOrAuthorizingClose(entry)) {
        throw new SessionNotFoundError(sessionId, 'The session is closing');
      }
      if (isReservedStandaloneSessionSourceType(entry.sourceType)) {
        throw new InvalidSessionMetadataError(
          'sourceType',
          'Standalone sessions cannot be branched through the generic session API',
        );
      }
      const source = parseSessionSource(req.sourceType, req.sourceId);
      if ('error' in source) {
        throw new InvalidSessionMetadataError('sourceType', source.error);
      }
      if (isReservedStandaloneSessionSourceType(source.sourceType)) {
        throw new InvalidSessionMetadataError(
          'sourceType',
          '`standalone` is reserved for daemon-owned session creation',
        );
      }
      const isSideTask = source.sourceType === 'side_task';
      const restoreBranch =
        !req.persistOnly && (isSideTask || req.atRecordId === undefined);

      if (context?.clientId !== undefined) {
        resolveTrustedClientId(entry, context.clientId);
      }

      // A branch mutates the superseded session's persisted history and spawns
      // a derivative session while the checkout's ownership is in flux.
      // 日本語: 分岐は、チェックアウトの所有権が流動的な間に、置き換えられるセッションの永続化履歴を変更し派生セッションを起動する。
      assertSessionResetNotPending(sessionId);

      const concurrentSideTask =
        isSideTask && (entry.promptActive || !!entry.backgroundTurn);
      // Admission-time check: pendingPromptCount changes synchronously when a
      // prompt is accepted, before its queue callback sets promptActive. A
      // check inside the branch callback would observe post-prompt state and
      // silently wait instead of rejecting.
      // 日本語: 受付時点のチェック: pendingPromptCount はプロンプト受理時に、そのキューのコールバックが promptActive を立てるより前に
      // 同期的に変わる。分岐のコールバック内でチェックするとプロンプト後の状態を見てしまい、拒否せずに黙って待つことになる。
      if (
        !isSideTask &&
        (entry.pendingPromptCount > 0 ||
          entry.promptActive ||
          !!entry.backgroundTurn)
      ) {
        throw new BranchWhilePromptActiveError(sessionId);
      }
      const branchResult = (
        concurrentSideTask ? Promise.resolve() : entry.promptQueue
      ).then(async () => {
        const sourceCi = assertLivePromptEntry(sessionId, entry);
        if (isClosingOrAuthorizingClose(entry)) {
          throw new SessionNotFoundError(sessionId, 'The session is closing');
        }
        if ((entry.promptActive || entry.backgroundTurn) && !isSideTask) {
          throw new BranchWhilePromptActiveError(sessionId);
        }

        assertFreshSessionsAvailable(sourceCi.harness.executionEngine);
        let admission: ReturnType<typeof reserveFreshSession> | undefined;
        if (restoreBranch || req.persistOnly) {
          if (
            byId.size +
              inFlightSpawns.size +
              inFlightRestores.size +
              abandonedNewSessionSettlements.size >=
            maxSessions
          ) {
            throw new SessionLimitExceededError(maxSessions);
          }
        }
        if (restoreBranch) {
          admission = reserveFreshSession({
            operation: 'branch',
            workspaceCwd: boundWorkspace,
            sourceSessionId: sessionId,
          });
        }
        let admissionReleased = false;
        const releaseAdmissionOnce = () => {
          if (admissionReleased || !admission) return;
          admissionReleased = true;
          releaseFreshSessionReservation(admission);
        };
        harness.reserveRuntimeOperation(sourceCi.harness.executionEngine);
        try {
          // HAZARD: dispatch the source-session mutation on the entry's
          // OWN connection, not `ci.connection` (the current attach
          // target). During the channel-overlap window (A dying, B
          // freshly spawned as `channelInfo`) the source session still
          // lives on A; routing through B reports session-not-found or
          // operates on the wrong runtime state. The NEW session's
          // restore below stays on the intended channel.
          // 日本語
          // 危険（HAZARD）: 元セッションへの変更は `ci.connection`（現在のアタッチ先）ではなく、エントリ「自身の」接続で送出すること。
          // チャネルの重なり期間（A が終了中、B が新しく起動され `channelInfo`）には元セッションはまだ A にあり、B 経由だと session-not-found を
          // 報告するか、誤ったランタイム状態を操作してしまう。下の「新しい」セッションの復元は意図したチャネルに留まる。
          const mutation = entry.connection.extMethod(
            isSideTask
              ? SERVE_CONTROL_EXT_METHODS.sessionSideTask
              : SERVE_CONTROL_EXT_METHODS.sessionBranch,
            {
              sessionId,
              cwd: boundWorkspace,
              name: req.name,
              ...(req.atRecordId !== undefined
                ? { atRecordId: req.atRecordId }
                : {}),
              ...(req.targetSessionId !== undefined
                ? { targetSessionId: req.targetSessionId }
                : {}),
            },
          );
          // ACP cannot cancel a branch after dispatch. Keep the queue and
          // reservation until its real outcome is known so a caller never sees
          // a timeout followed by an unobserved committed session. The
          // transport-closed race rejects only when the channel exits — a
          // branch whose channel died cannot be observed or delivered anyway —
          // so a slow-but-alive fork still waits for its real outcome.
          // 日本語
          // ACP は送出後の分岐をキャンセルできない。実際の結果が分かるまでキューと予約を保持し、呼び出し元がタイムアウトの後に観測されない
          // コミット済みセッションを見ることが無いようにする。トランスポート切断の race はチャネル終了時にだけ拒否する — チャネルが死んだ分岐は
          // どのみち観測も配達もできない — ので、遅いが生きているフォークは実際の結果を待ち続ける。
          const result = await harness.withWorkspaceControl(
            sourceCi.harness,
            async () => {
              let settled: {
                newSessionId: string;
                title?: string;
                displayName?: string;
              };
              try {
                settled = (await raceLongLived(
                  mutation,
                  getTransportClosedReject(entry),
                )) as typeof settled;
              } catch (err) {
                const data = (err as { data?: unknown })?.data;
                if (
                  !isSideTask &&
                  data &&
                  typeof data === 'object' &&
                  (data as { errorKind?: unknown }).errorKind === 'session_busy'
                ) {
                  const msg =
                    (err as { message?: string })?.message ?? 'Branch failed';
                  throw new SessionBusyError(sessionId, msg);
                }
                throw err;
              }
              return settled;
            },
          );

          if (!result || typeof result.newSessionId !== 'string') {
            throw new Error(
              `branchSession: agent returned invalid response: ${JSON.stringify(result)}`,
            );
          }
          if (
            req.targetSessionId !== undefined &&
            result.newSessionId !== req.targetSessionId
          ) {
            throw new Error(
              'branchSession: agent returned a different target session id',
            );
          }
          // The fork is durably committed at this point, including the
          // persisted-only path that never becomes a live session. Mark
          // before any restore attempt so a committed branch is visible to
          // catalog-version watchers even when the restore later fails.
          // 日本語: この時点でフォークは永続的にコミット済み（ライブセッションにならない永続化専用の経路も含む）。どの復元の試行よりも前に
          // 記録し、後で復元が失敗しても、コミット済みの分岐がカタログのバージョン監視者に見えるようにする。
          markSessionCatalogChanged();
          const sourceWarnings: string[] = [];
          const copySources = async (attachments?: SessionAttachmentStore) => {
            try {
              const attachmentIds = attachments
                ? (await attachments.list()).map((item) => item.attachmentId)
                : [];
              // Let the child release the target writer before restore, even
              // if copying sources exceeds the normal request timeout.
              // 日本語: ソースのコピーが通常のリクエストタイムアウトを超えても、復元の前に子が対象の書き込みリースを解放できるようにする。
              const copied = (await raceLongLived(
                entry.connection.extMethod('qwen/session/sources/copy', {
                  sessionId,
                  targetSessionId: result.newSessionId,
                  targetCwd: boundWorkspace,
                  attachmentIds,
                }),
                getTransportClosedReject(entry),
              )) as { warnings?: string[]; sourceError?: unknown };
              if (copied.sourceError) {
                sourceWarnings.push('Session sources could not be copied.');
              } else {
                sourceWarnings.push(...(copied.warnings ?? []));
              }
            } catch {
              sourceWarnings.push('Session sources could not be copied.');
            }
          };
          if (opts.sessionAttachmentsRoot) {
            const branchAttachments = new SessionAttachmentStore(
              opts.sessionAttachmentsRoot,
              result.newSessionId,
              opts.sessionAttachmentsFallbackRoot,
            );
            try {
              await branchAttachments.copyFrom(entry.attachments);
            } catch (error) {
              writeStderrLine(
                `qwen serve: failed to copy attachments for branched session ${result.newSessionId}: ${error instanceof Error ? error.message : String(error)}`,
              );
            } finally {
              await copySources(branchAttachments);
              await branchAttachments.close();
            }
          } else if (!restoreBranch) {
            await copySources();
          }
          const rawBranchName = result.displayName ?? result.title;
          const branchDisplayName =
            typeof rawBranchName === 'string'
              ? rawBranchName
              : result.newSessionId.slice(0, 8);

          if (!restoreBranch) {
            return {
              ...(sourceWarnings.length > 0 ? { sourceWarnings } : {}),
              sessionId: result.newSessionId,
              displayName: branchDisplayName,
              forkedFrom: {
                sessionId,
                displayName: entry.displayName ?? sessionId.slice(0, 8),
              },
            };
          }

          const ci = getChannelInfo(await harness.ensure());
          let restored;
          try {
            const hideInheritedHistory = req.replayInheritedHistory === false;
            restored = await restoreSession(
              'load',
              {
                sessionId: result.newSessionId,
                workspaceCwd: boundWorkspace,
                clientId: context?.clientId,
                ...(hideInheritedHistory
                  ? {
                      historyReplay: 'response',
                      hideInheritedHistory: true,
                    }
                  : {}),
                ...source,
              },
              {
                skipFreshSessionAdmission: true,
                expectedExecutionEngine: sourceCi.harness.executionEngine,
                // A fork inherits the parent's dangling ask_user_question
                // tail, but forks cannot run that tool — never fire a
                // restore prompt into a brand-new branch.
                // 日本語: フォークは親の未回答の ask_user_question の末尾を継承するが、フォークはそのツールを実行できない — 生まれたての分岐に
                // 復元用プロンプトを決して発火しない。
                suppressRestorePrompt: true,
              },
            );
            releaseAdmissionOnce();
          } catch (restoreErr) {
            writeStderrLine(
              `qwen serve: branchSession load failed for ${result.newSessionId}; closing partial live state while preserving the committed session...`,
            );
            try {
              if (!ci.harness.isDying) {
                await harness.withWorkspaceControl(ci.harness, () =>
                  withTimeout(
                    raceChannelUnavailable(
                      ci.channel,
                      ci.connection.extMethod(
                        SERVE_CONTROL_EXT_METHODS.sessionClose,
                        {
                          sessionId: result.newSessionId,
                          cwd: boundWorkspace,
                          drainTimeoutMs:
                            sessionCloseDrainBudgetMs(initTimeoutMs),
                        },
                      ),
                      'during branchSession cleanup',
                    ),
                    initTimeoutMs,
                    'branchSession cleanup',
                  ),
                );
              }
            } catch (cleanupErr) {
              // Same wire-shape hazard as `notifyAgentSessionClose`: a
              // child refusal arrives as a plain JSON-RPC error record.
              // 日本語: `notifyAgentSessionClose` と同じワイヤ形式の危険: 子の拒否は素の JSON-RPC エラーレコードとして届く。
              writeStderrLine(
                `qwen serve: branchSession live-state close for ${result.newSessionId} failed: ${extractErrorMessage(cleanupErr)}`,
              );
            }
            throw restoreErr;
          }

          const newEntry = byId.get(result.newSessionId);
          if (newEntry && !opts.sessionAttachmentsRoot) {
            try {
              await newEntry.attachments.copyFrom(entry.attachments);
            } catch (error) {
              writeStderrLine(
                `qwen serve: failed to copy attachments for branched session ${result.newSessionId}: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
          if (!opts.sessionAttachmentsRoot) {
            await copySources(newEntry?.attachments);
          }
          if (newEntry) newEntry.displayName = branchDisplayName;
          let sourcePersisted: boolean | undefined;
          if (newEntry?.sourceType) {
            try {
              const sourceResult = await withTimeout(
                newEntry.connection.extMethod(
                  SERVE_CONTROL_EXT_METHODS.sessionSource,
                  {
                    sessionId: newEntry.sessionId,
                    sourceType: newEntry.sourceType,
                    ...(newEntry.sourceId !== undefined
                      ? { sourceId: newEntry.sourceId }
                      : {}),
                  },
                ),
                initTimeoutMs,
                'sessionSource',
              );
              sourcePersisted =
                (sourceResult as { persisted?: boolean } | undefined)
                  ?.persisted === true;
            } catch (error) {
              sourcePersisted = false;
              writeStderrLine(
                `qwen serve: source metadata for branched session ${result.newSessionId} was not persisted: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            }
          }

          return {
            ...restored,
            ...(sourceWarnings.length > 0 ? { sourceWarnings } : {}),
            displayName: branchDisplayName,
            forkedFrom: {
              sessionId,
              displayName: entry.displayName ?? sessionId.slice(0, 8),
            },
            ...(sourcePersisted !== undefined ? { sourcePersisted } : {}),
          };
        } finally {
          releaseAdmissionOnce();
          await harness.releaseRuntimeOperationReservation(
            'session branch',
            sourceCi.harness.executionEngine,
          );
        }
      });
      if (!concurrentSideTask) {
        entry.promptQueue = branchResult.then(
          () => undefined,
          () => undefined,
        );
      }
      return branchResult;
    },

    async createSideTaskSession(sessionId, req, context) {
      const result = await this.branchSession(
        sessionId,
        {
          name: req.name,
          sourceType: 'side_task',
          sourceId: sessionId,
          replayInheritedHistory: false,
        },
        context,
      );
      const restoredResult = result as typeof result & BridgeRestoredSession;
      const { forkedFrom: _forkedFrom, ...sideTask } = restoredResult;
      return {
        ...sideTask,
        parentSessionId: sessionId,
      };
    },

    // 【補足】changeSessionCwd: セッションの作業ディレクトリ（cwd）を変更する。プロンプトキューに連結して実行中のプロンプトの完了を待ち、
    // 後続のプロンプトが古い cwd で動かないようにする。
    async changeSessionCwd(
      sessionId: string,
      req: ChangeSessionCwdRequest,
      context?: BridgeClientRequestContext,
    ): Promise<ChangeSessionCwdResult> {
      if (shuttingDown) throw new Error('AcpSessionBridge is shutting down');

      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      if (
        isReservedStandaloneSessionSourceType(entry.sourceType) &&
        (req.managedRelocation !== 'live-conversation' ||
          req.conversationDirectoryExpectation === undefined)
      ) {
        throw standaloneWorkingDirectoryMissingError();
      }

      const originatorClientId = resolveTrustedClientId(
        entry,
        context?.clientId,
      );

      // Relocation moves the session's cwd — including into a subdir of the
      // checkout the transfer is moving. The reset route relocates the
      // *replacement* (never armed), so the superseded id fails closed here.
      // The handoff route arms the barrier on the session it is moving and
      // owns it for the whole transfer; it alone may pass the exemption.
      // 日本語
      // 移設はセッションの cwd を移動させる — 移譲中のチェックアウトのサブディレクトリへの移動も含む。リセットルートは「置き換え先」を
      // 移設する（障壁は設定されない）ので、置き換えられる ID はここで fail-closed になる。引き継ぎ（handoff）ルートは移動するセッションに
      // 障壁を設定し、移譲の間ずっとそれを所有する。例外を通過してよいのはそれだけ。
      if (!req.allowWhileResetPending) {
        assertSessionResetNotPending(sessionId);
      }

      // Chain onto promptQueue and update tail — ensures:
      // 1. cd waits for any in-flight prompt to complete
      // 2. Subsequent prompts wait for cd to complete (prevents stale config.cwd)
      // 日本語: promptQueue に連結して末尾を更新する — これで次が保証される:
      // 1. cd は送信中のプロンプトの完了を待つ
      // 2. 後続のプロンプトは cd の完了を待つ（古い config.cwd を防ぐ）
      const cdPromise = entry.promptQueue.then(async () => {
        const ci = assertLivePromptEntry(sessionId, entry);
        harness.reserveRuntimeOperation(ci.harness.executionEngine);
        entry.cwdChangeEpoch += 1;
        try {
          if (entry.promptActive || entry.backgroundTurn) {
            throw new CdWhilePromptActiveError(sessionId);
          }

          const raw = await harness.withWorkspaceControl(ci.harness, () =>
            raceLongLived(
              harness.changeSessionCwd(ci.harness, sessionId, req),
              getTransportClosedReject(entry),
            ),
          );
          const extResult = raw as {
            previousCwd: string;
            newCwd: string;
            warnings: string[];
          };
          if (
            typeof extResult?.previousCwd !== 'string' ||
            typeof extResult?.newCwd !== 'string' ||
            !Array.isArray(extResult?.warnings)
          ) {
            throw new Error(
              `changeSessionCwd: unexpected response shape from agent: ${JSON.stringify(raw)}`,
            );
          }

          if (
            isReservedStandaloneSessionSourceType(entry.sourceType) &&
            (req.conversationDirectoryExpectation === undefined ||
              extResult.newCwd !==
                req.conversationDirectoryExpectation.child.canonicalPath)
          ) {
            throw standaloneWorkingDirectoryMissingError();
          }

          // State update inside the queue lambda — always executes when
          // the extMethod settles, regardless of caller timeout.
          // 日本語: 状態の更新はキューのラムダ内で行う — 呼び出し元のタイムアウトに関係なく、extMethod が決着すれば常に実行される。
          entry.effectiveCwd = extResult.newCwd;
          if (
            isReservedStandaloneSessionSourceType(entry.sourceType) &&
            req.conversationDirectoryExpectation !== undefined
          ) {
            entry.artifactWorkspaceReady = false;
            entry.managedConversationBinding = {
              expectation: req.conversationDirectoryExpectation,
              released: false,
            };
          }
          if (extResult.previousCwd !== extResult.newCwd) {
            entry.events.publish({
              type: 'session_cwd_changed',
              data: {
                sessionId,
                previousCwd: extResult.previousCwd,
                newCwd: extResult.newCwd,
              },
              ...(originatorClientId ? { originatorClientId } : {}),
            });
          }
          return extResult;
        } finally {
          try {
            await harness.releaseRuntimeOperationReservation(
              'session cwd change',
              ci.harness.executionEngine,
            );
          } finally {
            entry.cwdChangeEpoch += 1;
          }
        }
      });

      // Queue tail follows the physical cd attempt, including its deadline.
      // 日本語: キューの末尾は、期限も含めて物理的な cd の試行に追従する。
      entry.promptQueue = cdPromise.then(
        () => undefined,
        () => undefined,
      );
      entry.cwdChangeQueue = cdPromise.then(
        () => undefined,
        () => undefined,
      );

      // Timeout is caller-facing only: surfaces a deadline exceeded error
      // to the HTTP client without advancing the queue prematurely.
      // 日本語: タイムアウトは呼び出し元向けだけ: キューを早まって進めずに、HTTP クライアントへ期限超過エラーを表面化させる。
      const result = await withTimeout(
        cdPromise,
        Math.max(initTimeoutMs, 30_000),
        'changeSessionCwd',
      );

      writeStderrLine(
        `qwen serve: session ${sessionId} cwd changed: ` +
          `${result.previousCwd} -> ${result.newCwd}` +
          (result.warnings.length > 0
            ? ` (warnings: ${result.warnings.join('; ')})`
            : ''),
      );

      return { sessionId, ...result };
    },

    // 【補足】commit/releaseManagedConversationBinding: Managed エンジン（Conversations ランタイム）のセッションと会話ディレクトリの
    // 紐付けを確定/解除する。expectation（期待するディレクトリの inode など）と一致するかを検証してから操作する【推測】。
    async commitManagedConversationBinding(sessionId, expectation) {
      let entry = byId.get(sessionId);
      if (!entry) throw standaloneWorkingDirectoryMissingError();
      await entry.cwdChangeQueue;
      if (byId.get(sessionId) !== entry) {
        throw standaloneWorkingDirectoryMissingError();
      }
      const binding = entry.managedConversationBinding;
      if (
        !isReservedStandaloneSessionSourceType(entry.sourceType) ||
        !binding ||
        !sameConversationDirectoryExpectation(binding.expectation, expectation)
      ) {
        throw standaloneWorkingDirectoryMissingError();
      }
      const response = (await withTimeout(
        raceLongLived(
          entry.connection.extMethod(
            SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingCommit,
            {
              sessionId,
              conversationDirectoryExpectation: expectation,
            },
          ),
          getTransportClosedReject(entry),
        ),
        initTimeoutMs,
        'commitManagedConversationBinding',
      )) as { committed?: unknown };
      if (response?.committed !== true) {
        throw new Error(
          'commitManagedConversationBinding returned an invalid acknowledgement',
        );
      }
      entry = byId.get(sessionId);
      if (
        !entry ||
        entry.managedConversationBinding !== binding ||
        !sameConversationDirectoryExpectation(binding.expectation, expectation)
      ) {
        throw standaloneWorkingDirectoryMissingError();
      }
      if (entry.artifactWorkspaceCwd !== expectation.child.canonicalPath) {
        const artifacts = new SessionArtifactStore({
          sessionId,
          workspaceCwd: expectation.child.canonicalPath,
          runtimeBaseDir: opts.artifactSnapshotRuntimeBaseDir,
          persistence: createSessionArtifactPersistence(
            entry.connection,
            sessionId,
          ),
          ...(opts.resolveWorktreeRoot !== undefined
            ? { worktreeRoot: opts.resolveWorktreeRoot }
            : {}),
        });
        const pending = entry.pendingArtifactRestore;
        if (pending) {
          const warnings = await artifacts.restore(pending.snapshot, {
            workspaceAccess: 'metadata-only',
          });
          for (const warning of warnings) {
            if (!pending.warnings.includes(warning)) {
              pending.warnings.push(warning);
              writeStderrLine(
                `[artifacts] session=${entry.sessionId} action=restore_warning warning=${JSON.stringify(
                  warning,
                )}`,
              );
            }
          }
        }
        entry.artifacts = artifacts;
        entry.artifactWorkspaceCwd = expectation.child.canonicalPath;
      } else {
        entry.artifacts.resetWorkspaceResolutionCache();
      }
    },

    async releaseManagedConversationBinding(sessionId, expectation) {
      let entry = byId.get(sessionId);
      if (!entry) throw standaloneWorkingDirectoryMissingError();
      await entry.cwdChangeQueue;
      if (byId.get(sessionId) !== entry) {
        throw standaloneWorkingDirectoryMissingError();
      }
      const binding = entry.managedConversationBinding;
      if (
        !isReservedStandaloneSessionSourceType(entry.sourceType) ||
        !binding ||
        !sameConversationDirectoryExpectation(binding.expectation, expectation)
      ) {
        throw standaloneWorkingDirectoryMissingError();
      }
      const response = (await withTimeout(
        raceLongLived(
          entry.connection.extMethod(
            SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingRelease,
            {
              sessionId,
              conversationDirectoryExpectation: expectation,
            },
          ),
          getTransportClosedReject(entry),
        ),
        initTimeoutMs,
        'releaseManagedConversationBinding',
      )) as { released?: unknown };
      if (response?.released !== true) {
        throw new Error(
          'releaseManagedConversationBinding returned an invalid acknowledgement',
        );
      }
      entry = byId.get(sessionId);
      if (
        !entry ||
        entry.managedConversationBinding !== binding ||
        !sameConversationDirectoryExpectation(binding.expectation, expectation)
      ) {
        throw standaloneWorkingDirectoryMissingError();
      }
      binding.released = true;
      entry.artifactWorkspaceReady = true;
    },

    setSessionWorktree(sessionId, worktree) {
      const entry = byId.get(sessionId);
      if (entry) {
        entry.worktree = worktree;
        markSessionCatalogChanged();
      }
    },

    clearSessionWorktree(sessionId) {
      const entry = byId.get(sessionId);
      if (entry?.worktree !== undefined) {
        delete entry.worktree;
        markSessionCatalogChanged();
      }
    },

    setSessionBaseCommit(sessionId, baseCommit) {
      const entry = byId.get(sessionId);
      // Fill-only: the start commit is immutable once recorded at creation.
      // A plain session that visits a worktree already carries its creation
      // start S; promoting the worktree's later creation tip T on hand-back
      // must not overwrite S (that would permanently hide the S..T commits).
      // A branch session records its start on branch.baseCommit and has no
      // top-level value, so the guard must treat that as already recorded too
      // — otherwise hand-back installs T top-level, the summary-first hook
      // composes T..HEAD, and the branch session's window empties (R7-1).
      // Sessions created as a worktree have neither a top-level nor a branch
      // start (only worktree.baseCommit, which is NOT gated here because this
      // runs before clearSessionWorktree), so this still fills their boundary
      // on hand-back (R6-1).
      // 日本語
      // 未設定のときだけ埋める: 開始コミットは作成時に記録されたら不変。worktree を訪れる通常のセッションはすでに作成時の開始 S を持つ。
      // 返却時に worktree の後の作成時の先端 T を昇格させて S を上書きしてはならない（S..T のコミットが恒久的に隠れてしまう）。
      // ブランチセッションは開始を branch.baseCommit に記録し最上位の値を持たないので、ガードはそれも記録済みとして扱う必要がある —
      // さもないと返却時に T が最上位に入り、要約優先のフックが T..HEAD を組み立て、ブランチセッションの範囲が空になる（R7-1）。
      // worktree として作成されたセッションは最上位にもブランチにも開始を持たない（worktree.baseCommit だけで、これは
      // clearSessionWorktree より前に実行されるのでここでは判定しない）ので、返却時に境界が埋められる（R6-1）。
      if (
        entry &&
        baseCommit &&
        entry.baseCommit === undefined &&
        entry.branch?.baseCommit === undefined
      ) {
        entry.baseCommit = baseCommit;
        markSessionCatalogChanged();
      }
    },

    setSessionResetPending(sessionId) {
      // The barrier is id-keyed and survives entry replacement; arming a
      // session with no live entry still counts (a dormant session is
      // quiescent, but a restore racing the transfer must not re-admit it —
      // the reset route holds the worktree-keyed restore lock for that).
      // 日本語: 障壁は ID をキーにしエントリの置き換えを生き延びる。ライブエントリの無いセッションに設定しても数える（休眠中の
      // セッションは静止しているが、移譲と競合する復元に再受付させてはならない — そのためにリセットルートは worktree キーの復元ロックを保持する）。
      resetPendingSessions.add(sessionId);
      return byId.has(sessionId);
    },

    clearSessionResetPending(sessionId) {
      resetPendingSessions.delete(sessionId);
      const entry = byId.get(sessionId);
      if (entry) drainQuarantinedChannelFor(entry);
    },

    async severSessionClients(sessionId) {
      // Detach every registered client. The last detach runs the natural
      // idle-close path (transcript and persisted record survive), which is
      // the desired end state for a superseded session: no client may keep
      // writing through it once its worktree moved to the replacement.
      //
      // Registrations are refcounted and one `detachClient` drops exactly one,
      // so a clientId registered twice (an SDK reconnect whose first detach
      // never arrived) survives a single pass over the key snapshot at count 1
      // — and a non-empty `clientIds` is precisely what holds the idle close
      // off. Re-snapshot the keys each pass, once per remaining registration.
      // 日本語
      // 登録済みのクライアントをすべて切り離す。最後の切り離しは自然なアイドルクローズの経路を実行し（トランスクリプトと永続化記録は残る）、
      // それが置き換えられたセッションの望ましい最終状態: worktree が置き換え先へ移った後は、どのクライアントもそれを通じて書き込み続けてはならない。
      //
      // 登録は参照カウントされ、1 回の `detachClient` はちょうど 1 つを減らすので、2 回登録された clientId（最初の切り離しが届かなかった
      // SDK の再接続）は、キーのスナップショットを 1 回なめただけではカウント 1 で生き残る — そして空でない `clientIds` こそがアイドル
      // クローズを止めているもの。残っている登録ごとに 1 回ずつ、毎回キーを取り直す。
      const entry = byId.get(sessionId);
      if (!entry) return true;
      const registrations = (): number => {
        let total = 0;
        for (const count of entry.clientIds.values()) total += count;
        return total;
      };
      let outstanding = registrations();
      while (outstanding > 0 && byId.get(sessionId) === entry) {
        for (const clientId of [...entry.clientIds.keys()]) {
          await bridgeApi.detachClient(sessionId, clientId);
        }
        // Bail on a pass that made no net progress: a client reconnecting as
        // fast as we detach would otherwise spin this request forever, and the
        // reset route holds the worktree ownership lock while it runs.
        // 日本語: 正味の進捗が無い回で打ち切る: 切り離すのと同じ速さで再接続するクライアントがいると、さもないとこの要求が永遠に回り続け、
        // その間リセットルートは worktree の所有権ロックを保持し続ける。
        const remaining = registrations();
        if (remaining >= outstanding) break;
        outstanding = remaining;
      }
      // The idle close is conditional: a child that holds work (a background
      // shell inside the worktree) refuses it and the close is deferred, so
      // the documented end state above is not reached and the superseded
      // session stays live and re-attachable. Report which happened rather
      // than leaving the caller to assume the entry is gone.
      // 日本語: アイドルクローズは条件付き: 作業を保持する子（worktree 内のバックグラウンドシェル）はそれを拒否しクローズは延期されるので、
      // 上で述べた最終状態に到達せず、置き換えられたセッションはライブのまま再アタッチ可能になる。呼び出し元にエントリが消えたと
      // 思い込ませず、どちらが起きたかを報告する。
      return !byId.has(sessionId);
    },

    fireDeferredRestoreAskUserQuestionPrompt(sessionId, clientId) {
      if (clientId === undefined) return false;
      const entry = byId.get(sessionId);
      const requestedClientId =
        entry?.deferredRestoreAskUserQuestionPrompts?.get(clientId);
      if (!entry || requestedClientId === undefined) return false;
      entry.deferredRestoreAskUserQuestionPrompts?.delete(clientId);
      return maybeFireRestoreAskUserQuestionPrompt(
        entry,
        true,
        requestedClientId,
        clientId,
        {},
      );
    },

    discardDeferredRestoreAskUserQuestionPrompt(sessionId, clientId) {
      if (clientId === undefined) return;
      const entry = byId.get(sessionId);
      entry?.deferredRestoreAskUserQuestionPrompts?.delete(clientId);
    },

    ...(retirementLedger
      ? {
          getSessionRetirement,
          // 【補足】retireSessionIfIdle: セッションの「退役（retirement）」。アイドルであることを確認したうえでネイティブのセッションを閉じ、
          // 結果を SessionRetirementLedger（ディスク上の台帳）に記録する。結果が不明（タイムアウト等）の場合は 'result_unknown' として
          // 保護（fence）を残し、二重実行を防ぐ。
          async retireSessionIfIdle(
            identity: SessionRetirementIdentity,
            context?: BridgeClientRequestContext,
          ): Promise<SessionRetirementReceipt> {
            const { sessionId, eventEpoch, operationId } = identity;
            if (!isRetirementId(operationId) || !isRetirementId(eventEpoch)) {
              throw new TypeError('Invalid session retirement identity');
            }
            const previous = retirementLedger.read(sessionId);
            if (previous) {
              if (
                previous.operationId !== operationId ||
                previous.eventEpoch !== eventEpoch
              ) {
                throw new SessionRetirementError(
                  'session_retire_identity_conflict',
                  'A different retirement already owns this native session',
                  identity,
                );
              }
              if (
                !retirementLedger.canRetryFenceSync(previous) ||
                retiringSessions.get(sessionId) === 'retiring'
              ) {
                return getSessionRetirement(sessionId, operationId)!;
              }
            }
            const entry = byId.get(sessionId);
            if (!entry || entry.events.epoch !== eventEpoch) {
              throw new SessionRetirementError(
                'session_retire_epoch_mismatch',
                'The native session generation has changed',
                identity,
              );
            }
            if (
              isClosingOrAuthorizingClose(entry) ||
              entryActiveWorkState(entry) !== 'idle' ||
              entry.pendingPermissionIds.size > 0 ||
              entry.pendingInteractions.size > 0 ||
              entry.attachments.hasRetirementHold()
            ) {
              throw new SessionRetirementError(
                'session_retire_busy',
                'Native session has active, unconfirmed, or unarchived work',
                identity,
              );
            }
            if (!channelInfoForEntry(entry)?.harness.retirementReceipts)
              throw new SessionRetirementError(
                'session_retire_unavailable',
                'The native owner cannot confirm a strict retirement',
                identity,
              );
            retiringSessions.set(sessionId, 'retiring');

            const observeNativeReceipt =
              async (): Promise<SessionRetirementReceipt> => {
                try {
                  await closeSessionImpl(
                    sessionId,
                    context,
                    {
                      requireIdle: true,
                      requireAgentClose: true,
                      reason: 'retirement',
                      agentCloseTimeoutMs: RETIREMENT_ADMISSION_WAIT_MS,
                    },
                    identity,
                  );
                } catch (error) {
                  if (
                    error instanceof SessionRetirementError &&
                    error.code === 'session_retire_identity_conflict'
                  )
                    throw error;
                  const recorded = retirementLedger.read(sessionId);
                  if (
                    recorded?.operationId !== operationId ||
                    recorded.eventEpoch !== eventEpoch
                  )
                    throw error;
                  if (retirementLedger.canRetryFenceSync(recorded))
                    return { ...recorded, awaitingFenceSync: true };
                  return recorded.state === 'retiring'
                    ? retirementLedger.settle(identity, 'result_unknown')
                    : recorded;
                }
                return retirementLedger.settle(identity, 'retired');
              };
            const observer = observeNativeReceipt().finally(() => {
              retiringSessions.delete(sessionId);
            });
            try {
              return await withTimeout(
                observer,
                RETIREMENT_ADMISSION_WAIT_MS,
                'retirement acknowledgement',
              );
            } catch (error) {
              if (!(error instanceof BridgeTimeoutError)) throw error;
              const recorded = retirementLedger.read(sessionId);
              if (
                recorded?.operationId !== operationId ||
                recorded.eventEpoch !== eventEpoch
              )
                throw error;
              if (retirementLedger.canRetryFenceSync(recorded))
                return { ...recorded, awaitingFenceSync: true };
              if (recorded.state !== 'retiring') return recorded;
              // Keep the durable fence. Only the outstanding native call can
              // later confirm a close or explicitly refuse before starting.
              // 日本語: 永続的な保護は残す。後でクローズを確定したり、開始前に明示的に拒否したりできるのは、未完了のネイティブ呼び出しだけ。
              retiringSessions.set(sessionId, 'result_unknown');
              return { ...recorded, state: 'result_unknown' };
            }
          },
        }
      : {}),
    async closeSession(sessionId, context, closeOpts) {
      const close = closeSessionImpl(sessionId, context, closeOpts);
      // Keep processing a late acknowledgement while blocking new work for
      // this session. Deleting after a timeout requires a fresh request.
      // 日本語: このセッションへの新しい作業は止めつつ、遅れて来る受領確認の処理は続ける。タイムアウト後の削除には新しい要求が必要。
      return closeOpts?.forDeletion
        ? withTimeout(
            close,
            closeOpts.agentCloseTimeoutMs ?? initTimeoutMs,
            'closeSession',
          )
        : close;
    },

    async ensureDefaultSessionPersisted(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const result = (await withTimeout(
        raceLongLived(
          entry.connection.extMethod(SERVE_CONTROL_EXT_METHODS.sessionSource, {
            sessionId,
            sourceType: 'default',
          }),
          getTransportClosedReject(entry),
        ),
        initTimeoutMs,
        'ensureDefaultSessionPersisted',
      )) as { persisted?: unknown };
      if (result?.persisted !== true) {
        throw new Error(`Session '${sessionId}' could not be persisted`);
      }
    },

    initializeSessionTitle(sessionId, displayName, context) {
      validateSessionDisplayName(displayName);
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);
      if (entry.displayName === undefined) {
        // Keep the route's session lease free for admission and renames. （訳: ルートのセッションリースを受付と名前変更のために空けておく）
        void entry.connection
          .extMethod(SERVE_CONTROL_EXT_METHODS.sessionTitle, {
            sessionId,
            initialDisplayName: displayName,
          })
          .then((result: unknown) => {
            const outcome = result as { persisted?: boolean } | undefined;
            if (outcome?.persisted !== true) return;
            markSessionCatalogChanged();
            // A manual rename can already be visible while its write queues
            // behind the automatic title write.
            // 日本語: 手動の名前変更は、その書き込みが自動タイトルの書き込みの後ろでキュー待ちの間にもう見えていることがある。
            if (
              byId.get(sessionId) !== entry ||
              entry.displayName !== undefined
            ) {
              return;
            }
            entry.events.publish({
              type: 'session_metadata_updated',
              data: { sessionId, displayName, titleSource: 'auto' },
            });
          })
          .catch((error: unknown) => {
            writeStderrLine(
              `qwen serve: failed to initialize displayName for ${sessionId}: ${String(error)}`,
            );
          });
      }
      return { displayName: entry.displayName };
    },

    // 【補足】updateSessionMetadata: 表示名（displayName）や GitHub PR の紐付けなど、セッションのメタデータを更新し、
    // session_metadata_updated イベントを発行する。すべての検証を先に行い、部分適用を避けている。
    updateSessionMetadata(sessionId, metadata, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      // Capture the trusted originator so the broadcast envelope can
      // attribute the change to a specific client (parity with
      // `model_switched`, `approval_mode_changed`, etc., which stamp
      // envelope-level `originatorClientId`). Prior to this, the
      // metadata broadcast had no originator stamp at all — UIs
      // couldn't tell which client renamed the session.
      // 日本語
      // 信頼済みの発信元を取得し、ブロードキャストのエンベロープが変更を特定のクライアントに帰属できるようにする（エンベロープの
      // `originatorClientId` を付ける `model_switched`、`approval_mode_changed` などと揃える）。以前はメタデータのブロードキャストに
      // 発信元がまったく付いておらず、UI はどのクライアントがセッション名を変えたか分からなかった。
      const metadataOriginatorClientId =
        context?.clientId !== undefined
          ? resolveTrustedClientId(entry, context.clientId)
          : undefined;
      // Validate everything before mutating anything: a combined
      // displayName+pr request must not partially apply when the pr is
      // invalid.
      // 日本語: 何かを変更する前にすべてを検証する: displayName+pr を組み合わせた要求で pr が不正なら、部分的に適用されてはならない。
      if (metadata.pr !== undefined) {
        const pr = metadata.pr as unknown;
        if (
          pr === null ||
          typeof pr !== 'object' ||
          typeof (pr as SessionPrInfo).number !== 'number' ||
          !Number.isInteger((pr as SessionPrInfo).number) ||
          (pr as SessionPrInfo).number <= 0 ||
          typeof (pr as SessionPrInfo).url !== 'string' ||
          (pr as SessionPrInfo).url.length > SESSION_PR_URL_MAX_LENGTH ||
          !/^https?:\/\//i.test((pr as SessionPrInfo).url) ||
          // The url is interpolated into the stderr audit line — control
          // characters would let a client forge log lines (the displayName
          // branch rejects them for the same reason).
          // 日本語: url は stderr の監査行に埋め込まれる — 制御文字があるとクライアントがログ行を偽造できてしまう（displayName の分岐も
          // 同じ理由でそれを拒否する）。
          hasControlCharacter((pr as SessionPrInfo).url) ||
          ((pr as SessionPrInfo).state !== undefined &&
            (pr as SessionPrInfo).state !== 'open' &&
            (pr as SessionPrInfo).state !== 'merged' &&
            (pr as SessionPrInfo).state !== 'closed') ||
          ((pr as SessionPrInfo).role !== undefined &&
            !isSessionPrRole((pr as SessionPrInfo).role))
        ) {
          throw new InvalidSessionMetadataError(
            'pr',
            `must be an object with a positive integer \`number\` and an http(s) \`url\` of at most ${SESSION_PR_URL_MAX_LENGTH} characters, without control characters, an optional \`state\` that is one of \`open\`, \`merged\`, or \`closed\`, and an optional \`role\` that is one of \`review\`, \`verify\`, or \`fix\``,
          );
        }
      }
      if (metadata.displayName !== undefined) {
        if (
          metadata.titleSource !== undefined &&
          metadata.titleSource !== 'manual' &&
          metadata.titleSource !== 'auto'
        ) {
          throw new InvalidSessionMetadataError(
            'titleSource',
            'must be either `manual` or `auto`',
          );
        }
        // Empty names could clear the live entry without recording a
        // tombstone, allowing the old title to reappear in the catalog.
        // 日本語: 空の名前だと墓標を記録せずにライブエントリをクリアでき、古いタイトルがカタログに再出現しうる。
        validateSessionDisplayName(metadata.displayName);
        const nextDisplayName = metadata.displayName || undefined;
        const titleSource = metadata.titleSource ?? 'manual';
        if (entry.displayName !== nextDisplayName) {
          entry.displayName = nextDisplayName;
          // The catalog exposes display names; an actual rename is a
          // static-metadata change. Mark before the SSE publish so the
          // revision never trails the client-visible event.
          // 日本語: カタログは表示名を公開するので、実際の名前変更は静的メタデータの変更。SSE 発行の前に記録し、revision が
          // クライアントに見えるイベントより遅れないようにする。
          markSessionCatalogChanged();
          writeStderrLine(
            `qwen serve: updated session metadata ${JSON.stringify(sessionId)} ` +
              `displayName=${entry.displayName === undefined ? 'cleared' : 'set'}` +
              (context?.clientId
                ? ` by client ${JSON.stringify(context.clientId)}`
                : ''),
          );
          if (nextDisplayName) {
            entry.connection
              .extMethod(SERVE_CONTROL_EXT_METHODS.sessionTitle, {
                sessionId,
                displayName: nextDisplayName,
                titleSource,
              })
              .then((res: unknown) => {
                const r = res as { persisted?: boolean } | undefined;
                if (r && r.persisted === false) {
                  writeStderrLine(
                    `qwen serve: displayName for ${sessionId} was not persisted`,
                  );
                }
              })
              .catch((err: unknown) => {
                writeStderrLine(
                  `qwen serve: failed to persist displayName for ${sessionId}: ${
                    err instanceof Error ? err.message : String(err)
                  }`,
                );
              });
          }
          try {
            entry.events.publish({
              type: 'session_metadata_updated',
              data: {
                sessionId,
                displayName: entry.displayName,
                ...(entry.displayName ? { titleSource } : {}),
              },
              ...(metadataOriginatorClientId
                ? { originatorClientId: metadataOriginatorClientId }
                : {}),
            });
          } catch {
            /* bus already closed （訳: バスはすでに閉じている） */
          }
        }
      }
      if (metadata.pr !== undefined) {
        // Already validated above, before any mutation. （訳: 変更の前に、上ですでに検証済み）
        const bound = metadata.pr;
        const existing = entry.prs ?? [];
        const latest = existing[existing.length - 1];
        if (
          latest?.number === bound.number &&
          latest.url === bound.url &&
          // A re-bind carrying a new state is a change: the live entry,
          // the metadata event, and the catalog revision must all see it.
          // 日本語: 新しい state を持つ再紐付けは変更: ライブエントリ、メタデータイベント、カタログの revision のすべてがそれを見る必要がある。
          (bound.state === undefined || bound.state === latest.state) &&
          (bound.role === undefined || bound.role === latest.role)
        ) {
          // Same binding repeated — no change, no event. （訳: 同じ紐付けの繰り返し — 変更なし、イベントなし）
        } else {
          // Re-binding a number refreshes it and moves it to latest; an
          // omitted state preserves the known one (mirrors the sidecar) —
          // only for the same PR: a different repository's same-numbered
          // PR is a different PR and must not inherit its state.
          // 日本語: 番号の再紐付けはそれを更新して最新に移す。state を省略すると既知のものを保つ（サイドカーと同じ）— ただし同じ PR に限る:
          // 別リポジトリの同じ番号の PR は別の PR であり、その state を引き継いではならない。
          const known = existing.find(
            (p) =>
              p.number === bound.number &&
              canonicalSessionPrUrl(p.url) === canonicalSessionPrUrl(bound.url),
          );
          entry.prs = [
            ...existing.filter((p) => p.number !== bound.number),
            {
              number: bound.number,
              url: bound.url,
              ...((bound.state ?? known?.state)
                ? {
                    state: (bound.state ??
                      known?.state) as SessionPrInfo['state'],
                  }
                : {}),
              ...((bound.role ?? known?.role)
                ? {
                    role: (bound.role ?? known?.role) as SessionPrInfo['role'],
                  }
                : {}),
              // The issue snapshot is daemon-derived, never client-bound. （訳: issue のスナップショットはデーモンが導出するもので、クライアントが紐付けるものではない）
              ...(known?.issues ? { issues: known.issues } : {}),
            },
          ].slice(-SESSION_PR_LIST_LIMIT);
          markSessionCatalogChanged();
          writeStderrLine(
            `qwen serve: updated session metadata ${JSON.stringify(sessionId)} ` +
              `pr=${bound.number} bound (${bound.url})` +
              (context?.clientId
                ? ` by client ${JSON.stringify(context.clientId)}`
                : ''),
          );
          try {
            entry.events.publish({
              type: 'session_metadata_updated',
              // Echo the current name: SDK folds treat an absent displayName
              // as "cleared", so a pr-only event must not blank the title.
              // 日本語: 現在の名前をエコーする: SDK の畳み込みは displayName が無いと「クリアされた」と扱うので、pr だけのイベントでタイトルを空にしてはならない。
              data: {
                sessionId,
                ...(entry.displayName !== undefined
                  ? { displayName: entry.displayName }
                  : {}),
                prs: entry.prs,
              },
              ...(metadataOriginatorClientId
                ? { originatorClientId: metadataOriginatorClientId }
                : {}),
            });
          } catch {
            /* bus already closed （訳: バスはすでに閉じている） */
          }
        }
      }
      return {
        displayName: entry.displayName,
        ...(entry.prs && entry.prs.length > 0 ? { prs: entry.prs } : {}),
      };
    },

    seedSessionPrs(sessionId, prs) {
      const entry = byId.get(sessionId);
      if (!entry || (entry.prs && entry.prs.length > 0)) return;
      entry.prs = prs.map(toSessionPrInfo).slice(-SESSION_PR_LIST_LIMIT);
    },

    setSessionPrs(sessionId, prs) {
      const entry = byId.get(sessionId);
      if (!entry) return;
      const next = prs.map(toSessionPrInfo).slice(-SESSION_PR_LIST_LIMIT);
      const current = entry.prs ?? [];
      const sameIssueList = (
        left: SessionPrInfo['issues'],
        right: SessionPrInfo['issues'],
      ): boolean =>
        JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
      const unchanged =
        current.length === next.length &&
        current.every(
          (p, index) =>
            p.number === next[index]!.number &&
            p.url === next[index]!.url &&
            p.state === next[index]!.state &&
            sameIssueList(p.issues, next[index]!.issues),
        );
      entry.prs = next;
      if (unchanged) return;
      // The reconciled list DIVERGES from what the caller's mutation
      // already published: past the cap the positional merge above and the
      // sidecar's provenance-ranked cap evict different entries, so the
      // mutation's own `session_metadata_updated` event carried the
      // pre-reconcile list, and a revision-gated refetch landing in the
      // bump→rewrite window cached it with no re-trigger. Publish the
      // authoritative list and advance the catalog so event consumers and
      // refetchers converge now instead of on unrelated churn. The
      // matching-list case above stays silent — reconciliation below the
      // cap is a no-op and must not double the event stream.
      // 日本語
      // 整合後の一覧は、呼び出し元の変更がすでに発行したものと「食い違う」: 上限を超えると上の位置ベースのマージと、サイドカーの由来順位付きの
      // 上限が別々のエントリを追い出すので、その変更自身の `session_metadata_updated` イベントは整合前の一覧を運び、revision で判定する再取得が
      // 増分→書き直しの間に入るとそれを再トリガー無しでキャッシュしてしまった。正式な一覧を発行しカタログを進め、イベントの利用者と再取得者が
      // 無関係な変動を待たずに今すぐ収束するようにする。上の一覧一致のケースは黙ったまま — 上限未満の整合は no-op で、イベントストリームを
      // 二重にしてはならない。
      markSessionCatalogChanged();
      try {
        entry.events.publish({
          type: 'session_metadata_updated',
          data: {
            sessionId,
            // Echo the current name: SDK folds treat an absent displayName
            // as "cleared", so a pr-only event must not blank the title.
            // 日本語: 現在の名前をエコーする: SDK の畳み込みは displayName が無いと「クリアされた」と扱うので、pr だけのイベントでタイトルを空にしてはならない。
            ...(entry.displayName !== undefined
              ? { displayName: entry.displayName }
              : {}),
            prs: entry.prs,
          },
        });
      } catch {
        /* bus already closed （訳: バスはすでに閉じている） */
      }
    },

    async getSessionSources(sessionId, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      if (
        isReservedStandaloneSessionSourceType(entry.sourceType) &&
        entry.managedConversationBinding?.released !== true
      ) {
        throw standaloneWorkingDirectoryMissingError();
      }
      resolveTrustedClientId(entry, context?.clientId);
      return requestSessionSources(sessionId, 'qwen/session/sources/list');
    },

    async upsertSessionSource(sessionId, input, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      if (
        isReservedStandaloneSessionSourceType(entry.sourceType) &&
        entry.managedConversationBinding?.released !== true
      ) {
        throw standaloneWorkingDirectoryMissingError();
      }
      const clientId = resolveTrustedClientId(entry, context.clientId);
      if (!clientId) {
        throw new RequestError(
          -32602,
          'A session-bound client id is required',
          {
            errorKind: 'client_id_required',
          },
        );
      }
      const validated = validateSessionSourceInput(input);
      if (validated.locator.type === 'attachment') {
        const attachmentId = validated.locator.attachmentId;
        const attachments = await entry.attachments.list();
        if (byId.get(sessionId) !== entry) {
          throw new SessionNotFoundError(sessionId);
        }
        resolveTrustedClientId(entry, context.clientId);
        if (!attachments.some((item) => item.attachmentId === attachmentId)) {
          throw new RequestError(-32602, 'Session attachment not found', {
            errorKind: 'source_attachment_not_found',
          });
        }
      }
      return requestSessionSources(sessionId, 'qwen/session/sources/upsert', {
        input: validated,
      });
    },

    async removeSessionSource(sessionId, sourceId, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      if (
        isReservedStandaloneSessionSourceType(entry.sourceType) &&
        entry.managedConversationBinding?.released !== true
      ) {
        throw standaloneWorkingDirectoryMissingError();
      }
      const clientId = resolveTrustedClientId(entry, context.clientId);
      if (!clientId) {
        throw new RequestError(
          -32602,
          'A session-bound client id is required',
          {
            errorKind: 'client_id_required',
          },
        );
      }
      return requestSessionSources(sessionId, 'qwen/session/sources/remove', {
        sourceId,
      });
    },

    async getSessionArtifacts(sessionId, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      if (
        isReservedStandaloneSessionSourceType(entry.sourceType) &&
        entry.managedConversationBinding?.released !== true
      ) {
        throw standaloneWorkingDirectoryMissingError();
      }
      resolveTrustedClientId(entry, context?.clientId);
      await entry.prepareArtifactWorkspace?.();
      return entry.artifacts.list();
    },

    async addSessionArtifact(sessionId, artifact, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      if (
        isReservedStandaloneSessionSourceType(entry.sourceType) &&
        entry.managedConversationBinding?.released !== true
      ) {
        throw standaloneWorkingDirectoryMissingError();
      }
      const clientId = resolveTrustedClientId(entry, context?.clientId);
      await entry.prepareArtifactWorkspace?.();
      const input = makeClientArtifactInput(artifact, clientId);
      const result: SessionArtifactMutationResult =
        await entry.artifacts.upsertMany([input], {
          validationStrict: true,
          persistenceStrict: false,
        });
      publishArtifactChanges(entry, result.changes, clientId);
      const warnings = [...(result.warnings ?? [])];
      return warnings.length > 0 ? { ...result, warnings } : result;
    },

    async removeSessionArtifactForWorkspaceOwner(sessionId, artifactId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      if (
        isReservedStandaloneSessionSourceType(entry.sourceType) &&
        entry.managedConversationBinding?.released !== true
      ) {
        throw standaloneWorkingDirectoryMissingError();
      }
      await entry.prepareArtifactWorkspace?.();
      const result = await entry.artifacts.remove(artifactId, {
        workspaceOwner: true,
      });
      publishArtifactChanges(entry, result.changes, undefined);
      return result;
    },

    async removeSessionArtifact(sessionId, artifactId, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      if (
        isReservedStandaloneSessionSourceType(entry.sourceType) &&
        entry.managedConversationBinding?.released !== true
      ) {
        throw standaloneWorkingDirectoryMissingError();
      }
      const clientId = resolveTrustedClientId(entry, context?.clientId);
      await entry.prepareArtifactWorkspace?.();
      const result = await entry.artifacts.remove(artifactId, { clientId });
      publishArtifactChanges(entry, result.changes, clientId);
      const warnings = [...(result.warnings ?? [])];
      return warnings.length > 0 ? { ...result, warnings } : result;
    },

    listWorkspaceSessions(workspaceCwd) {
      if (!path.isAbsolute(workspaceCwd)) return [];
      const key =
        workspaceCwd === boundWorkspace
          ? boundWorkspace
          : canonicalizeWorkspace(workspaceCwd);
      if (key !== boundWorkspace) return [];
      const out: BridgeSessionSummary[] = [];
      for (const entry of byId.values()) {
        if (entry.workspaceCwd === key) {
          out.push(toSessionSummary(entry));
        }
      }
      return out;
    },

    getSessionCatalogVersion,

    markSessionCatalogChanged,

    getSessionSummary(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      return toSessionSummary(entry);
    },

    hasSessionOrPendingRegistration(sessionId) {
      const id = sessionId.toLowerCase();
      for (const sessions of [
        byId,
        inFlightRestores,
        inFlightSessionIdReservations,
      ]) {
        for (const registeredId of sessions.keys()) {
          if (registeredId.toLowerCase() === id) return true;
        }
      }
      return false;
    },

    getSessionExecutionSnapshot(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      return {
        workspaceCwd: entry.workspaceCwd,
        effectiveCwd: entry.effectiveCwd,
        ...(entry.worktree ? { worktree: { ...entry.worktree } } : {}),
      };
    },

    // 【補足】recordHeartbeat: クライアントからのハートビートを記録する。sessionLastSeenAt / clientLastSeenAt はセッション回収処理の
    // TTL 判定に使われる。
    recordHeartbeat(sessionId, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      // Validate the optional client id BEFORE bumping any timestamp so
      // an unknown client doesn't get to advance the per-session
      // watermark — that would let an attacker with a valid bearer
      // token mask client absence by spamming heartbeats with random
      // ids. `resolveTrustedClientId` throws `InvalidClientIdError`,
      // which the route layer maps to `400 invalid_client_id`.
      // 日本語
      // どのタイムスタンプを進めるよりも前に任意のクライアント ID を検証し、未知のクライアントがセッションごとの水位を進められないようにする —
      // さもないと、有効な Bearer トークンを持つ攻撃者が、ランダムな ID でハートビートを乱発してクライアントの不在を隠せてしまう。
      // `resolveTrustedClientId` は `InvalidClientIdError` を投げ、ルート層はそれを `400 invalid_client_id` に対応付ける。
      const clientId = resolveTrustedClientId(entry, context?.clientId);
      const lastSeenAt = Date.now();
      entry.sessionLastSeenAt = lastSeenAt;
      if (clientId !== undefined) {
        entry.clientLastSeenAt.set(clientId, lastSeenAt);
      }
      return {
        sessionId: entry.sessionId,
        ...(clientId !== undefined ? { clientId } : {}),
        lastSeenAt,
      };
    },

    getHeartbeatState(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) return undefined;
      // Snapshot the client map so callers can't mutate the live one;
      // `sessionLastSeenAt` is undefined for sessions that have never
      // received a heartbeat (the typical state right after spawn).
      // 日本語: 呼び出し元がライブの Map を変更できないよう、クライアントの Map をスナップショットする。ハートビートを一度も受け取って
      // いないセッション（起動直後の典型的な状態）では `sessionLastSeenAt` は undefined。
      return {
        ...(entry.sessionLastSeenAt !== undefined
          ? { sessionLastSeenAt: entry.sessionLastSeenAt }
          : {}),
        clientLastSeenAt: new Map(entry.clientLastSeenAt),
      };
    },

    publishWorkspaceEvent(event) {
      // Workspace-level mutations (memory writes / agent CRUD) need a
      // fan-out path that doesn't require a session id. Iterate every
      // live session's bus best-effort — a closed bus (mid-shutdown,
      // or evicted under load) is silently skipped.
      //
      // The route handler's contract is "read-after-write" and any SSE
      // subscriber that misses the event can re-fetch via the route's
      // GET sibling.
      //
      // Per-entry exceptions go to stderr in normal operation, but
      // are downgraded to the debug channel when `shuttingDown` is
      // true. `EventBus.publish` is documented never to throw, so
      // anything landing here in normal ops is unexpected — silencing
      // via QWEN_SERVE_DEBUG would let a regression succeed at the
      // route layer while SSE subscribers stop seeing events.
      //
      // PR #4255 fold-in 9: track per-session success/fail. A
      // closed-bus return (`undefined` from `EventBus.publish` —
      // see eventBus.ts:195-207) counts as a failure (operator
      // signal), distinct from a thrown exception (regression
      // signal). When zero sessions are active OR every active bus
      // dropped the event, we elevate to unconditional stderr so
      // monitoring catches the all-buses-dropped scenario.
      // Two near-duplicate fan-outs coexist in this file:
      //   - this `publishWorkspaceEvent` member (PR 16) — used by
      //     workspace-mutation routes that have a bridge proxy
      //     reference (memory / agents).
      //   - the local `broadcastWorkspaceEvent` closure declared above
      //     in this factory body (PR 17 mutation surface) — used by
      //     `setSessionApprovalMode`
      //     because its call site runs inside the factory closure
      //     where `this` isn't yet the proxy. The closure also takes
      //     an optional `skipSessionId` for the persisted approval-mode
      //     mirror; this member doesn't.
      // The duplication is acknowledged debt — addressed in #4297
      // fold-in 11 (#3263954688). A future refactor can extract a
      // shared `fanOutToSessions(envelope, sessions, opts?)` helper
      // once the `skipSessionId` semantics stabilize.
      // 日本語
      // ワークスペース単位の変更（メモリの書き込み / エージェントの CRUD）には、セッション ID を必要としない配信経路が要る。すべてのライブセッションの
      // バスをベストエフォートで走査する — 閉じたバス（シャットダウン途中、または負荷で追い出された）は黙ってスキップする。
      //
      // ルートハンドラーの契約は「書いた後に読める（read-after-write）」で、イベントを逃した SSE 購読者はルートの GET 版で再取得できる。
      //
      // エントリごとの例外は通常は stderr に出すが、`shuttingDown` が true のときは debug チャネルに格下げする。`EventBus.publish` は決して
      // 例外を投げないと文書化されているので、通常運用でここに来るものは想定外 — QWEN_SERVE_DEBUG で黙らせると、ルート層では成功したのに
      // SSE 購読者がイベントを見なくなる回帰を見逃してしまう。
      //
      // PR #4255 の取り込み 9: セッションごとの成功/失敗を追跡する。閉じたバスの戻り値（`EventBus.publish` からの `undefined` —
      // eventBus.ts:195-207 参照）は失敗（運用者向けシグナル）として数え、投げられた例外（回帰のシグナル）とは区別する。アクティブな
      // セッションが 0、またはアクティブなバスがすべてイベントを落とした場合は、監視が「全バスが落とした」状況を捉えられるよう無条件の stderr に格上げする。
      // このファイルにはほぼ重複する 2 つの配信処理が共存する:
      //   - この `publishWorkspaceEvent` メンバー（PR 16）— ブリッジのプロキシ参照を持つワークスペース変更ルート（メモリ / エージェント）が使う。
      //   - このファクトリ本体の上で宣言されたローカルクロージャ `broadcastWorkspaceEvent`（PR 17 の変更面）— 呼び出し箇所が `this` がまだ
      //     プロキシでないファクトリのクロージャ内で動くため `setSessionApprovalMode` が使う。クロージャは永続化された承認モードの写し用に
      //     任意の `skipSessionId` も取るが、このメンバーは取らない。
      // この重複は認識済みの負債 — #4297 の取り込み 11（#3263954688）で扱われた。`skipSessionId` の意味が安定したら、将来のリファクタリングで
      // 共有の `fanOutToSessions(envelope, sessions, opts?)` ヘルパーを抽出できる。
      const sessions = Array.from(byId.values());
      let successCount = 0;
      let failureCount = 0;
      for (const entry of sessions) {
        try {
          const published = entry.events.publish(event);
          if (published === undefined) {
            failureCount += 1;
            teeServeDebugLine(
              `publishWorkspaceEvent: publish on session ${entry.sessionId} no-op (bus closed or unserializable)`,
            );
          } else {
            successCount += 1;
          }
        } catch (err) {
          failureCount += 1;
          const detail =
            `publishWorkspaceEvent: bus publish failed for session ` +
            `${JSON.stringify(entry.sessionId)} (type=${event.type}): ` +
            `${err instanceof Error ? err.message : String(err)}`;
          if (shuttingDown) {
            teeServeDebugLine(detail);
          } else {
            writeStderrLine(`qwen serve: ${detail}`);
          }
        }
      }
      if (sessions.length > 0 && successCount === 0 && !shuttingDown) {
        writeStderrLine(
          `qwen serve: publishWorkspaceEvent type=${event.type} dropped on ALL ${failureCount} session bus(es); SSE subscribers will miss this event (GET fallback still authoritative)`,
        );
      }
    },

    knownClientIds() {
      // Snapshot the union of every live session's stamped client ids.
      // Returned as a fresh Set so callers can mutate-safely (the live
      // per-session maps stay private). Workspace-level mutation routes
      // use this to validate `X-Qwen-Client-Id` without owning a
      // session id.
      // 日本語: すべてのライブセッションに記録されたクライアント ID の和集合をスナップショットする。呼び出し元が安全に変更できるよう新しい Set で
      // 返す（セッションごとのライブ Map は非公開のまま）。ワークスペース単位の変更ルートは、セッション ID を持たずに `X-Qwen-Client-Id` を
      // 検証するためにこれを使う。
      const out = new Set<string>();
      for (const entry of byId.values()) {
        for (const id of entry.clientIds.keys()) out.add(id);
      }
      return out;
    },

    // 【補足】queryWorkspaceStatus 以降: ワークスペース単位の状態取得・制御（MCP、メモリ、スキル、拡張機能など）を ACP 拡張メソッドで
    // ワークスペース制御チャネルへ問い合わせるメソッド群。チャネルが無い場合は idle（既定の空状態）を返す。
    async queryWorkspaceStatus(method, idle) {
      return requestWorkspaceStatus(method, idle);
    },

    async invokeWorkspaceCommand<T>(
      method: string,
      params?: Record<string, unknown>,
      invokeOpts?: { timeoutMs?: number },
    ) {
      if (
        method === SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh &&
        params?.['sessionIds'] !== undefined
      ) {
        const rawSessionIds = params['sessionIds'];
        if (
          !Array.isArray(rawSessionIds) ||
          !rawSessionIds.every(
            (id) => typeof id === 'string' && id.trim().length > 0,
          )
        ) {
          throw RequestError.invalidParams(
            undefined,
            'sessionIds must be an array of non-empty strings',
          );
        }
        const reason =
          params['reason'] === undefined ? 'all' : params['reason'];
        if (reason !== 'settings' && reason !== 'content' && reason !== 'all') {
          throw RequestError.invalidParams(
            undefined,
            'reason must be settings, content, or all',
          );
        }
        const sessions = [...new Set(rawSessionIds as string[])].map((id) => {
          const entry = byId.get(id);
          if (!entry) throw new SessionNotFoundError(id);
          return entry;
        });
        assertRuntimeNotStopping();
        const result = {
          sessionsRefreshed: 0,
          sessionsFailed: 0,
          configsRefreshed: 0,
          configsFailed: 0,
          reason,
        };
        const groups = new Map<ChannelInfo, string[]>();
        for (const entry of sessions) {
          const info = channelInfoForEntry(entry);
          if (
            isClosingOrAuthorizingClose(entry) ||
            !info ||
            info.harness.isDying
          ) {
            result.sessionsFailed += 1;
            continue;
          }
          const ids = groups.get(info) ?? [];
          ids.push(entry.sessionId);
          groups.set(info, ids);
        }
        const targets = [...groups];
        const results = await Promise.allSettled(
          targets.map(async ([info, sessionIds]) =>
            harness.withWorkspaceControl(info.harness, async () =>
              withTimeout(
                raceLongLived(
                  info.connection.extMethod(method, { ...params, sessionIds }),
                  getChannelClosedReject(info),
                ),
                invokeOpts?.timeoutMs ?? initTimeoutMs,
                method,
              ),
            ),
          ),
        );
        results.forEach((settled, index) => {
          if (settled.status === 'rejected') {
            result.sessionsFailed += targets[index]![1].length;
            return;
          }
          const counts =
            settled.value as unknown as ServeWorkspaceSkillsRefreshResult;
          result.sessionsRefreshed += counts.sessionsRefreshed;
          result.sessionsFailed += counts.sessionsFailed;
          result.configsRefreshed += counts.configsRefreshed ?? 0;
          result.configsFailed += counts.configsFailed ?? 0;
        });
        return result as T;
      }
      if (
        method === SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh &&
        liveChannelInfos().length === 0
      ) {
        assertRuntimeNotStopping();
        return {
          sessionsRefreshed: 0,
          sessionsFailed: 0,
          configsRefreshed: 0,
          configsFailed: 0,
          reason: params?.['reason'] ?? 'all',
        } as T;
      }
      // Workspace directory management must work before the first session
      // exists: the Settings panel edits it for a freshly opened workspace.
      // 日本語: ワークスペースのディレクトリ管理は最初のセッションが存在する前から動く必要がある: 開いたばかりのワークスペースでも設定パネルがそれを編集するため。
      const startsWorkspaceChannel =
        method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart ||
        method === SERVE_CONTROL_EXT_METHODS.workspaceDirectories ||
        method === SERVE_CONTROL_EXT_METHODS.workspaceMemoryImportPlan;
      const invoke = async (info: ChannelInfo) => {
        const timeout = invokeOpts?.timeoutMs ?? initTimeoutMs;
        const pending = raceLongLived(
          info.connection.extMethod(method, params ?? {}),
          getChannelClosedReject(info),
        );
        const response = await withTimeout(
          method === SERVE_CONTROL_EXT_METHODS.workspaceReload
            ? trackApprovalModeReload(info, pending)
            : pending,
          timeout,
          method,
        );
        if (
          method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart &&
          typeof params?.['serverName'] === 'string'
        ) {
          invalidateWorkspaceMcpDetailCache(params['serverName']);
          await requestWorkspaceStatus<ServeWorkspaceMcpStatus>(
            SERVE_STATUS_EXT_METHODS.workspaceMcp,
            () => {
              throw new BridgeChannelClosedError(
                'workspace MCP restart status refresh',
              );
            },
            {},
            new Set([params['serverName']]),
          );
        }
        return response as T;
      };
      if (startsWorkspaceChannel) {
        return await withEnsuredWorkspaceControl(invoke);
      }
      const info = liveChannelInfo();
      // A stopping runtime refuses workspace control as before, so nothing is
      // propagated and no engine is treated as unacknowledged.
      // 日本語: 停止中のランタイムは従来どおりワークスペース制御を拒否するので、何も伝播されず、どのエンジンも未受領確認として扱われない。
      const change =
        executionEngines && !runtimeStop
          ? sessionAffectingChange(method, params)
          : undefined;
      if (!change || (!info && change.persistedByControl)) {
        if (!info) {
          throw new SessionNotFoundError(`workspace-command:${method}`);
        }
        return await harness.withWorkspaceControl(info.harness, () =>
          invoke(info),
        );
      }
      // Other engines still need a change already on disk when workspace
      // control failed or is not live.
      // 日本語: ワークスペース制御が失敗した、またはライブでない場合でも、他のエンジンにはすでにディスク上にある変更が必要。
      let result: T | undefined;
      let controlError: unknown;
      if (info) {
        try {
          result = await harness.withWorkspaceControl(info.harness, () =>
            invoke(info),
          );
        } catch (error) {
          controlError = error;
        }
      } else {
        controlError = new SessionNotFoundError(`workspace-command:${method}`);
      }
      const { revision, unacknowledged, skillsRefreshFailed } =
        await propagateWorkspaceChange(
          change,
          invokeOpts?.timeoutMs ?? initTimeoutMs,
        );
      if (unacknowledged.length > 0) {
        throw new WorkspaceChangePartiallyAppliedError(
          revision,
          change.kind,
          unacknowledged,
          result,
          controlError,
        );
      }
      if (controlError !== undefined) throw controlError;
      if (skillsRefreshFailed) {
        throw new Error('User Skill settings did not reach every session');
      }
      return result as T;
    },

    async isWorkspaceMemoryRememberAvailable(): Promise<boolean> {
      return await withEnsuredWorkspaceControl(async (info) => {
        const response = await withTimeout(
          raceLongLived(
            info.connection.extMethod(
              SERVE_CONTROL_EXT_METHODS.workspaceMemoryRememberAvailability,
              { cwd: boundWorkspace },
            ),
            getChannelClosedReject(info),
          ),
          initTimeoutMs,
          SERVE_CONTROL_EXT_METHODS.workspaceMemoryRememberAvailability,
        );
        return (
          response !== null &&
          typeof response === 'object' &&
          (response as Record<string, unknown>)['available'] === true
        );
      });
    },

    async runWorkspaceMemoryRemember(
      request: BridgeWorkspaceMemoryRememberRequest,
    ): Promise<BridgeWorkspaceMemoryRememberResult> {
      return await withEnsuredWorkspaceControl(async (info) => {
        const response = await withTimeout(
          raceLongLived(
            info.connection.extMethod(
              SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember,
              { ...request, cwd: boundWorkspace },
            ),
            getChannelClosedReject(info),
          ),
          WORKSPACE_MEMORY_REMEMBER_TIMEOUT_MS,
          SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember,
        );
        return parseWorkspaceMemoryRememberResult(response);
      });
    },

    async runWorkspaceMemoryForget(
      request: BridgeWorkspaceMemoryForgetRequest,
    ): Promise<BridgeWorkspaceMemoryForgetResult> {
      return await withEnsuredWorkspaceControl(async (info) => {
        const response = await withTimeout(
          raceLongLived(
            info.connection.extMethod(
              SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget,
              { ...request, cwd: boundWorkspace },
            ),
            getChannelClosedReject(info),
          ),
          WORKSPACE_MEMORY_REMEMBER_TIMEOUT_MS,
          SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget,
        );
        return parseWorkspaceMemoryForgetResult(response);
      });
    },

    async runWorkspaceMemoryDream(): Promise<BridgeWorkspaceMemoryDreamResult> {
      return await withEnsuredWorkspaceControl(async (info) => {
        const response = await withTimeout(
          raceLongLived(
            info.connection.extMethod(
              SERVE_CONTROL_EXT_METHODS.workspaceMemoryDream,
              { cwd: boundWorkspace },
            ),
            getChannelClosedReject(info),
          ),
          WORKSPACE_MEMORY_REMEMBER_TIMEOUT_MS,
          SERVE_CONTROL_EXT_METHODS.workspaceMemoryDream,
        );
        return parseWorkspaceMemoryDreamResult(response);
      });
    },

    async getWorkspaceMcpToolsStatus(serverName) {
      const result = await requestWorkspaceStatus(
        SERVE_STATUS_EXT_METHODS.workspaceMcpTools,
        () => {
          const cached = workspaceMcpToolsCache.get(serverName);
          return cached
            ? { ...cached, acpChannelLive: false }
            : {
                v: STATUS_SCHEMA_VERSION,
                workspaceCwd: boundWorkspace,
                serverName,
                initialized: false,
                acpChannelLive: false,
                tools: [],
                errors: [
                  {
                    kind: 'mcp_tools' as const,
                    status: 'not_started' as const,
                    hint: 'initialize MCP discovery to populate',
                  },
                ],
              };
        },
        { serverName },
      );
      if (result.acpChannelLive) {
        workspaceMcpToolsCache.set(serverName, result);
      }
      return result;
    },

    async getWorkspaceMcpResourcesStatus(serverName) {
      const result = await requestWorkspaceStatus(
        SERVE_STATUS_EXT_METHODS.workspaceMcpResources,
        () => {
          const cached = workspaceMcpResourcesCache.get(serverName);
          return cached
            ? { ...cached, acpChannelLive: false }
            : {
                v: STATUS_SCHEMA_VERSION,
                workspaceCwd: boundWorkspace,
                serverName,
                initialized: false,
                acpChannelLive: false,
                resources: [],
                errors: [
                  {
                    kind: 'mcp_resources' as const,
                    status: 'not_started' as const,
                    hint: 'initialize MCP discovery to populate',
                  },
                ],
              };
        },
        { serverName },
      );
      if (result.acpChannelLive) {
        workspaceMcpResourcesCache.set(serverName, result);
      }
      return result;
    },

    async getWorkspaceToolsStatus() {
      return requestWorkspaceStatus(
        SERVE_STATUS_EXT_METHODS.workspaceTools,
        () => ({
          v: STATUS_SCHEMA_VERSION,
          workspaceCwd: boundWorkspace,
          initialized: true as const,
          acpChannelLive: false,
          tools: [],
          errors: [
            {
              kind: 'tools',
              status: 'not_started' as const,
              hint: 'spawn a session to populate',
            },
          ],
        }),
      );
    },

    // 【補足】getSession*Status 系: セッション単位の状態（コンテキスト使用量、タスク、エージェント、LSP、リソースなど）を
    // ACP 拡張メソッド（SERVE_STATUS_EXT_METHODS）で子に問い合わせる薄いラッパー群。HTTP の状態取得ルートから呼ばれる。
    async getSessionContextStatus(sessionId) {
      return requestSessionStatus(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionContext,
      );
    },

    captureSessionApprovalModeGuard(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const { approvalModeReload } = assertLivePromptEntry(sessionId, entry);
      const reloadGeneration = approvalModeReload.generation;
      const generation = entry.approvalModePublishGeneration;
      const assertCurrent = () => {
        assertLivePromptEntry(sessionId, entry);
        if (
          entry.approvalModeRoundtripInFlight ||
          entry.approvalModePublishGeneration !== generation ||
          approvalModeReload.inFlight > 0 ||
          approvalModeReload.generation !== reloadGeneration
        ) {
          throw new Error(
            'The session approval mode changed during delegation. Retry the launch.',
          );
        }
      };
      assertCurrent();
      return assertCurrent;
    },

    async getSessionContextUsageStatus(sessionId, opts) {
      return requestSessionStatus(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionContextUsage,
        { detail: opts?.detail === true },
      );
    },

    async getSessionSupportedCommandsStatus(sessionId) {
      return requestSessionStatus(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionSupportedCommands,
      );
    },

    async getSessionTasksStatus(sessionId, opts) {
      return requestSessionStatus<ServeSessionTasksStatus>(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionTasks,
        { includeWorkflows: opts?.includeWorkflows === true },
      );
    },

    async getSessionTaskRuntime(sessionId, taskId) {
      return requestSessionStatus<ServeSessionTaskRuntimeStatus>(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionTaskRuntime,
        { taskId },
      );
    },

    async getSessionAgentsStatus(sessionId) {
      return requestSessionStatus<ServeSessionAgentsStatus>(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionAgents,
      );
    },

    async getSessionAgentTrace(sessionId, rootAgentId) {
      return requestSessionStatus<ServeSessionAgentTrace>(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionAgentTrace,
        rootAgentId === undefined ? undefined : { rootAgentId },
      );
    },

    async getSessionLspStatus(sessionId) {
      return requestSessionStatus<ServeSessionLspStatus>(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionLspStatus,
      );
    },

    async getGeneratedUiState(sessionId, cardId, context) {
      return requestGeneratedUiState(
        sessionId,
        'qwen/session/generated-ui/state/get',
        { cardId },
        context.clientId,
      );
    },

    async setGeneratedUiState(sessionId, cardId, write, context) {
      return requestGeneratedUiState(
        sessionId,
        'qwen/session/generated-ui/state/set',
        { cardId, baseRevision: write.baseRevision, value: write.value },
        context.clientId,
      );
    },

    async callMcpAppTool(sessionId, request, signal, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const clientId = resolveTrustedClientId(entry, context.clientId);
      if (!clientId) throw new Error('A session-bound client id is required');
      if (entry.closing) throw new SessionNotFoundError(sessionId);
      assertSessionResetNotPending(sessionId);
      signal.throwIfAborted();
      const callId = `mcp-app-${randomUUID()}`;
      const calls = (entry.mcpAppCalls ??= new Map());
      const cancel = () => {
        calls.delete(callId);
        permissionMediator.cancelForPrompt(sessionId, callId);
        void entry.connection
          .extMethod('qwen/session/mcp-app/cancel', {
            sessionId,
            callId,
          })
          .catch(() => undefined);
      };
      calls.set(callId, { clientId, cancel });
      signal.addEventListener('abort', cancel, { once: true });
      try {
        return await requestSessionStatus<
          import('./bridgeTypes.js').BridgeMcpAppToolResult
        >(
          sessionId,
          'qwen/session/mcp-app/call',
          { ...request, callId },
          300_000,
        );
      } finally {
        signal.removeEventListener('abort', cancel);
        cancel();
      }
    },

    supportsTurnExtensionStoreLease: true,
    async updateTurnSkillLease(
      sessionId,
      key,
      action,
      expectedDigest,
      expectedExtensionGeneration,
    ) {
      return requestSessionStatus<{
        digest?: string;
        extensionGeneration?: number;
        unsupportedExtensionComponent?: true;
        sessionSkillEffectsCompatible?: boolean;
      }>(sessionId, TURN_SKILL_LEASE_METHOD, {
        key,
        action,
        expectedDigest,
        expectedExtensionGeneration,
      });
    },
    async getSessionResourcesStatus(sessionId) {
      return requestSessionStatus<ServeSessionResourcesStatus>(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionResources,
      );
    },

    async getSessionSavedWorkflow(sessionId, name) {
      return requestSessionStatus<ServeSessionSavedWorkflowStatus>(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionSavedWorkflow,
        { name },
      );
    },

    async getSessionTranscriptPage(req) {
      return requestSessionTranscriptPage(req);
    },

    async flushSessionTranscript(sessionId) {
      // The child flushes before every backward page; a one-record page is the
      // existing read-only barrier without adding another ACP extension.
      // 日本語: 子は後方ページの前に毎回フラッシュする。1 件のページは、別の ACP 拡張を追加せずに済む既存の読み取り専用の障壁になる。
      await requestSessionTranscriptPage({
        sessionId,
        direction: 'backward',
        limit: 1,
      });
    },

    async getSessionTurnIndexPage(req) {
      return requestSessionTurnIndexPage(req);
    },

    async cancelSessionTask(sessionId, taskId, taskKind, context, source) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);
      return requestSessionStatus<{ cancelled: boolean }>(
        sessionId,
        SERVE_CONTROL_EXT_METHODS.sessionTaskCancel,
        { taskId, taskKind, ...(source ? { source } : {}) },
      );
    },

    async controlSessionWorkflowTask(
      sessionId,
      taskId,
      action,
      context,
      input,
    ) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);

      // A workflow action runs a saved workflow, a script the caller supplied,
      // or restarts a live run, through this session's own tool registry in its
      // cwd — the checkout the transfer is moving — and sets none of the busy
      // flags the barrier or the route's quiescence re-check reads.
      // 日本語: ワークフロー操作は、保存済みワークフロー、呼び出し元が渡したスクリプト、またはライブ実行の再開を、このセッション自身の
      // ツールレジストリを通じてその cwd — 移譲中のチェックアウト — で実行し、障壁やルートの静止再確認が読むビジーフラグを何も立てない。
      assertSessionResetNotPending(sessionId);
      const endSideRequest = WORKFLOW_ACTIONS_STARTING_WORK.has(action)
        ? beginSideRequest(entry)
        : undefined;
      try {
        return await requestSessionStatus<{
          changed: boolean;
          status?: ServeSessionWorkflowTaskStatus['status'];
          taskId?: string;
        }>(sessionId, SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
          taskId,
          action,
          // Forwarded only when present, so a control action's request body
          // stays byte-identical to what it was before start input existed.
          // 日本語: 存在する場合だけ転送し、制御操作のリクエスト本文が開始入力の導入前とバイト単位で同一のままになるようにする。
          ...(input?.args !== undefined ? { args: input.args } : {}),
          ...(input?.sourceRef !== undefined
            ? { sourceRef: input.sourceRef }
            : {}),
          ...(input?.script !== undefined ? { script: input.script } : {}),
        });
      } finally {
        endSideRequest?.();
      }
    },

    async controlSessionGoal(sessionId, request, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const info = channelInfoForEntry(entry);
      if (!info || info.harness.isDying)
        throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);

      // A goal `resume` promotes a queued user turn and queues a continuation,
      // so it starts work in this session's cwd without ever passing the
      // fenced `sendPrompt` admission.
      // 日本語: Goal の `resume` はキュー待ちのユーザーターンを昇格させ継続をキューに入れるので、保護された `sendPrompt` の受付を
      // 一度も通らずに、このセッションの cwd で作業を開始する。
      assertSessionResetNotPending(sessionId);
      const endSideRequest = GOAL_ACTIONS_STARTING_WORK.has(request.action)
        ? beginSideRequest(entry)
        : undefined;
      try {
        return await requestSessionStatus(
          sessionId,
          SERVE_CONTROL_EXT_METHODS.sessionGoalControl,
          { request },
        );
      } finally {
        endSideRequest?.();
      }
    },

    async clearSessionGoal(sessionId) {
      return requestSessionStatus<{ cleared: boolean; condition?: string }>(
        sessionId,
        SERVE_CONTROL_EXT_METHODS.sessionGoalClear,
      );
    },

    async getSessionGoal(sessionId) {
      return requestSessionStatus<BridgeSessionGoal>(
        sessionId,
        SERVE_CONTROL_EXT_METHODS.sessionGoalGet,
      );
    },

    // 【補足】continueSession: 中断された最後のターンの「続き」を実行する。まず子に受理/拒否の事前チェックを問い合わせ、
    // 受理されたら信頼済みの isContinue フラグ付きで通常の sendPrompt 受付経路を通してターンを走らせる。
    async continueSession(sessionId, context) {
      // Validate the originator up-front, mirroring POST /session/:id/prompt, so
      // an unknown client id (or a session that vanished) surfaces as an error
      // to the caller instead of a misleading accepted:true whose continuation
      // is then silently dropped at admission.
      // 日本語: POST /session/:id/prompt と同様に発信元を最初に検証し、未知のクライアント ID（または消えたセッション）が、
      // 継続が受付で黙って捨てられる紛らわしい accepted:true ではなく、呼び出し元へのエラーとして表面化するようにする。
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);
      // Refused before the child classifies the last turn. （訳: 子が最後のターンを分類する前に拒否する）
      assertChannelAdmitsPrompts(entry);
      const cancelGeneration = entry.cancelGeneration;

      // Accept/reject pre-check: the agent classifies the last turn (and rejects
      // when one is already in flight) without firing anything.
      // 日本語: 受理/拒否の事前チェック: エージェントは何も発火させずに最後のターンを分類する（すでに実行中のものがあれば拒否する）。
      const decision = await requestSessionStatus<{
        accepted: boolean;
        interruption: 'none' | 'interrupted_prompt' | 'interrupted_turn';
      }>(
        sessionId,
        SERVE_CONTROL_EXT_METHODS.sessionContinue,
        typeof context?.confirmCancellation === 'string'
          ? { confirmCancellation: context.confirmCancellation }
          : undefined,
      );

      if (!decision.accepted) {
        return decision;
      }
      context?.assertCanContinue?.();
      if (
        context?.expectedInterruption !== undefined &&
        context.expectedInterruption !== decision.interruption
      ) {
        return {
          accepted: false,
          interruption: decision.interruption,
          reason: 'interruption_mismatch',
        };
      }

      // Accepted → drive the real turn through the normal prompt-admission path
      // (so pendingPromptCount / promptActive / originator are tracked and
      // turn-complete is broadcast; the agent's Session.prompt() runs it off the
      // trusted continue meta re-armed by `isContinue`). Capture a replay cursor
      // + correlation id BEFORE dispatch — mirroring POST /session/:id/prompt —
      // so a client attaching the SSE stream afterwards can replay missed events
      // and correlate turn_complete / turn_error with this continuation.
      // 日本語
      // 受理 → 実際のターンを通常のプロンプト受付経路で駆動する（pendingPromptCount / promptActive / 発信元が追跡され、turn-complete が
      // ブロードキャストされる。エージェントの Session.prompt() は `isContinue` で付け直された信頼済みの継続メタを見てそれを実行する）。
      // POST /session/:id/prompt と同様に、送出「前に」リプレイカーソルと相関 ID を取得し、後から SSE ストリームにアタッチした
      // クライアントが見逃したイベントを再生し、turn_complete / turn_error をこの継続と対応付けられるようにする。
      const liveEntry = byId.get(sessionId);
      if (!liveEntry) throw new SessionNotFoundError(sessionId);
      // Cancellation or session replacement can overtake the async pre-check.
      // Recheck synchronously with sendPrompt so continuation never queues.
      // 日本語: キャンセルやセッションの置き換えが非同期の事前チェックを追い越すことがある。sendPrompt と一緒に同期的に再確認し、継続が決してキューに入らないようにする。
      if (
        liveEntry !== entry ||
        liveEntry.cancelGeneration !== cancelGeneration ||
        isClosingOrAuthorizingClose(liveEntry) ||
        liveEntry.pendingPromptCount > 0 ||
        liveEntry.promptActive ||
        liveEntry.goalTurnActive
      ) {
        return { accepted: false, interruption: decision.interruption };
      }
      const lastEventId = liveEntry.events.lastEventId;
      // Epoch token paired with the cursor above, mirroring the prompt 202
      // envelope (DAEMON-001): without it a client that seeds its SSE resume
      // position from this response cannot detect a daemon restart.
      // 日本語: 上のカーソルと対になる epoch トークン。プロンプトの 202 エンベロープ（DAEMON-001）と同じ: これが無いと、この応答から
      // SSE の再開位置を初期化したクライアントはデーモンの再起動を検出できない。
      const eventEpoch = liveEntry.events.epoch;
      const promptId = context?.promptId;

      // Admit synchronously: `sendPrompt` throws synchronously for queue-full /
      // pre-aborted, so an admission failure propagates out of here and the
      // caller gets an error instead of a misleading accepted:true whose
      // continuation was never queued. Only failures AFTER the turn is admitted
      // (it then runs async) reach the `.catch` below — those are logged, since
      // the ack already went out and the turn's terminal event covers clients.
      // 日本語
      // 同期的に受け付ける: `sendPrompt` はキュー満杯 / 事前中断で同期的に例外を投げるので、受付の失敗はここから伝播し、呼び出し元は
      // 継続がキューに入らなかったのに紛らわしい accepted:true を受け取るのではなくエラーを受け取る。ターンが受理された「後」の失敗
      // （その後は非同期で動く）だけが下の `.catch` に届く — 確認応答はすでに送られ、ターンの終端イベントがクライアントをカバーするので、ログに出すだけ。
      let firstWrite: Promise<void> | undefined;
      let rejectFirstWrite: ((error: unknown) => void) | undefined;
      let onPromptWriteStarted = context?.onPromptWriteStarted;
      if (context?.requireDispatchAck) {
        let resolveFirstWrite!: () => void;
        firstWrite = new Promise<void>((resolve, reject) => {
          resolveFirstWrite = resolve;
          rejectFirstWrite = reject;
        });
        const observer = onPromptWriteStarted;
        onPromptWriteStarted = () => {
          try {
            observer?.();
          } finally {
            resolveFirstWrite();
          }
        };
      }

      // No caller signal: a continuation is cancelled via the cancelSession
      // route (entry.connection.cancel), not a per-dispatch AbortController.
      // 日本語: 呼び出し元のシグナルは無い: 継続のキャンセルは送出ごとの AbortController ではなく cancelSession ルート（entry.connection.cancel）で行う。
      const promptPromise = bridgeApi.sendPrompt(
        sessionId,
        { sessionId, prompt: [] } as Parameters<
          AcpSessionBridge['sendPrompt']
        >[1],
        undefined,
        {
          ...(context?.clientId !== undefined
            ? { clientId: context.clientId }
            : {}),
          ...(promptId !== undefined ? { promptId } : {}),
          continue: true,
          ...(context?.assertCanDispatch !== undefined
            ? { assertCanDispatch: context.assertCanDispatch }
            : {}),
          ...(onPromptWriteStarted !== undefined
            ? { onPromptWriteStarted }
            : {}),
          ...(typeof context?.confirmCancellation === 'string'
            ? { confirmCancellation: context.confirmCancellation }
            : {}),
        },
      );
      promptPromise.catch((err) => {
        teeServeDebugLine(
          `continueSession: continuation turn failed for ${sessionId}: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
        rejectFirstWrite?.(err);
      });
      if (firstWrite !== undefined) {
        await firstWrite;
      }

      return {
        ...decision,
        ...(promptId !== undefined ? { promptId } : {}),
        lastEventId,
        eventEpoch,
      };
    },

    async getSessionStatsStatus(sessionId) {
      return requestSessionStatus<ServeSessionStatsStatus>(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionStats,
      );
    },

    async getWorkspaceHooksStatus() {
      return requestWorkspaceStatus(
        SERVE_STATUS_EXT_METHODS.workspaceHooks,
        () => createIdleWorkspaceHooksStatus(boundWorkspace),
      );
    },

    async getSessionHooksStatus(sessionId) {
      return requestSessionStatus(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionHooks,
      );
    },

    async getWorkspaceExtensionsStatus() {
      return requestWorkspaceStatus(
        SERVE_STATUS_EXT_METHODS.workspaceExtensions,
        () => createIdleWorkspaceExtensionsStatus(boundWorkspace),
      );
    },

    async refreshExtensionsForAllSessions(data, options) {
      const skillsOnly = options?.skillsOnly === true;
      const selectedIds =
        options?.sessionIds === undefined
          ? undefined
          : [...new Set(options.sessionIds)];
      const sessions =
        selectedIds === undefined
          ? Array.from(byId.values())
          : selectedIds.flatMap((id) => {
              const entry = byId.get(id);
              return entry ? [entry] : [];
            });
      const missing = selectedIds ? selectedIds.length - sessions.length : 0;
      const bootstrapRefreshConnections = new Set<
        (typeof sessions)[number]['connection']
      >();
      const refreshSession = async (
        entry: (typeof sessions)[number],
        refreshBootstrap: boolean,
      ) => {
        const refreshKey = `${entry.sessionId}:${skillsOnly ? 'skills' : 'all'}`;
        let inFlight = inFlightExtensionRefreshes.get(refreshKey);
        let created = false;
        if (
          !inFlight ||
          inFlight.connection !== entry.connection ||
          (refreshBootstrap && !inFlight.refreshBootstrap)
        ) {
          const promise = (async () => {
            await entry.connection.extMethod(
              SERVE_CONTROL_EXT_METHODS.workspaceExtensionsRefresh,
              {
                sessionId: entry.sessionId,
                ...(refreshBootstrap ? {} : { refreshBootstrap: false }),
                ...(skillsOnly ? { skillsOnly: true } : {}),
              },
            );
          })();
          let rejectUnavailable!: () => void;
          const unavailable = new Promise<never>((_resolve, reject) => {
            rejectUnavailable = () =>
              reject(
                new BridgeChannelClosedError('refreshExtensionsForAllSessions'),
              );
          });
          inFlight = {
            connection: entry.connection,
            promise,
            wait: Promise.race([
              withTimeout(
                promise,
                30_000,
                SERVE_CONTROL_EXT_METHODS.workspaceExtensionsRefresh,
              ),
              unavailable,
            ]),
            rejectUnavailable,
            refreshBootstrap,
          };
          inFlightExtensionRefreshes.set(refreshKey, inFlight);
          created = true;
        }
        const clear = () => {
          if (inFlightExtensionRefreshes.get(refreshKey) === inFlight) {
            inFlightExtensionRefreshes.delete(refreshKey);
          }
        };
        if (created) void inFlight.promise.then(clear, clear);
        await inFlight.wait;
      };

      const results = await Promise.all(
        sessions.map(async (entry) => {
          const info = channelInfoForEntry(entry);
          if (!info || info.harness.isDying) {
            return {
              refreshed: 0,
              failed: 0,
              entry,
              refreshBootstrap: false,
            };
          }
          const refreshBootstrap = !bootstrapRefreshConnections.has(
            entry.connection,
          );
          bootstrapRefreshConnections.add(entry.connection);
          try {
            await harness.withWorkspaceControl(info.harness, () =>
              refreshSession(entry, refreshBootstrap),
            );
            return { refreshed: 1, failed: 0, entry, refreshBootstrap };
          } catch (err) {
            writeServeDebugLine(
              `refreshExtensions: session ${entry.sessionId} failed: ` +
                `${err instanceof Error ? err.message : String(err)}`,
            );
            return { refreshed: 0, failed: 1, entry, refreshBootstrap };
          }
        }),
      );

      await Promise.all(
        results
          .filter((result) => result.failed > 0 && result.refreshBootstrap)
          .map(async (failedBootstrap) => {
            const retry = results.find(
              (result) =>
                result.refreshed > 0 &&
                result.entry.connection === failedBootstrap.entry.connection,
            );
            if (!retry) return;
            const info = channelInfoForEntry(retry.entry);
            if (!info || info.harness.isDying) return;
            try {
              await harness.withWorkspaceControl(info.harness, () =>
                refreshSession(retry.entry, true),
              );
            } catch (err) {
              writeServeDebugLine(
                `refreshExtensions: bootstrap retry via session ${retry.entry.sessionId} failed: ` +
                  `${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }),
      );

      const refreshed = results.reduce(
        (sum, result) => sum + result.refreshed,
        0,
      );
      const failed = results.reduce(
        (sum, result) => sum + result.failed,
        missing,
      );

      if (refreshed > 0 || failed > 0 || data?.status !== undefined) {
        broadcastWorkspaceEvent({
          type: 'extensions_changed',
          data: { ...data, refreshed, failed },
        });
      }

      return { refreshed, failed };
    },

    broadcastExtensionsChanged(data) {
      broadcastWorkspaceEvent({
        type: 'extensions_changed',
        data,
      });
    },

    // 【補足】setSessionModel: `POST /session/:id/model` の本体。applyModelServiceId と同様に modelChangeQueue で直列化し、
    // トランスポート切断・タイムアウトと race させて unstable_setSessionModel を呼ぶ。
    async setSessionModel(sessionId, req, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const originatorClientId = resolveTrustedClientId(
        entry,
        context?.clientId,
      );
      const normalized: SetSessionModelRequest = { ...req, sessionId };
      // The ACP SDK marks setSessionModel as unstable (not in spec yet); the
      // method on AgentSideConnection is `unstable_setSessionModel`. Cast
      // through the shape we know rather than couple to the prefix in case
      // it's renamed when the spec stabilizes.
      // 日本語: ACP SDK は setSessionModel を unstable（まだ仕様外）としており、AgentSideConnection のメソッド名は `unstable_setSessionModel`。
      // 仕様が安定して名前が変わる場合に備え、接頭辞に依存せず既知の形へキャストする。
      const conn = entry.connection as unknown as {
        unstable_setSessionModel(
          p: SetSessionModelRequest,
        ): Promise<SetSessionModelResponse>;
      };
      // Serialize through `entry.modelChangeQueue` so a `POST /session/:id/model`
      // can't race with `applyModelServiceId` (e.g. an attach-with-different-
      // modelServiceId) and leave the agent connection in an indeterminate
      // model. `applyModelServiceId` already chains on this queue; without
      // mirroring that here, two concurrent model changes interleave and the
      // last `model_switched` event published may not match the actual model
      // the agent is on.
      //
      // Race the agent call against `transportClosedReject` and a
      // `withTimeout` so a wedged child can't block the HTTP handler
      // forever. Matches `sendPrompt` (transport race) and
      // `applyModelServiceId` (timeout) — the absence of either was an
      // attack surface for "POST /session/:id/model never returns".
      // See `getTransportClosedReject` for the single-listener invariant.
      //
      // FIXME(stage-2): we reuse `initTimeoutMs` (default 10s) as the
      // model-switch deadline because the two values happen to share
      // a sensible order of magnitude today. They're conceptually
      // distinct (cold-start handshake vs in-flight model swap) and
      // a Stage 2 split into `modelSwitchTimeoutMs` would let
      // operators tune them independently — also a good time to
      // remove the no-abort behavior of `withTimeout` (it rejects
      // the promise but leaves the underlying ACP call running, so a
      // late-arriving `model_switched` can race a previously-fired
      // `model_switch_failed`). Both depend on ACP exposing a cancel
      // signal for `unstable_setSessionModel`.
      // 日本語
      // `entry.modelChangeQueue` で直列化し、`POST /session/:id/model` が `applyModelServiceId`（例: 別の modelServiceId でのアタッチ）と
      // 競合してエージェント接続のモデルを不定にしないようにする。`applyModelServiceId` はすでにこのキューに連結しており、ここで同じことを
      // しないと 2 つの並行モデル変更が交錯し、最後に発行された `model_switched` がエージェントの実際のモデルと一致しないかもしれない。
      //
      // 固まった子が HTTP ハンドラーを永遠にブロックできないよう、エージェント呼び出しを `transportClosedReject` および `withTimeout` と
      // race させる。`sendPrompt`（トランスポートの race）と `applyModelServiceId`（タイムアウト）と同じ — どちらかが欠けていると
      // 「POST /session/:id/model が永遠に返らない」攻撃面になっていた。単一リスナーの不変条件は `getTransportClosedReject` 参照。
      //
      // FIXME(stage-2): 2 つの値がたまたま今日では妥当な桁で一致するので、モデル切替の期限に `initTimeoutMs`（既定 10 秒）を再利用している。
      // 概念的には別物（コールドスタートのハンドシェイク vs 実行中のモデル入れ替え）で、Stage 2 で `modelSwitchTimeoutMs` に分ければ運用者が
      // 独立に調整できる — それは `withTimeout` の中断しない挙動（Promise は拒否するが下層の ACP 呼び出しは動き続けるので、遅れて届く
      // `model_switched` が先に発行済みの `model_switch_failed` と競合しうる）を取り除く好機でもある。どちらも ACP が
      // `unstable_setSessionModel` のキャンセルシグナルを公開することが前提。
      const transportClosed = getTransportClosedReject(entry);
      const work = entry.modelChangeQueue.then(async () => {
        // A1: suppress the agent's current_model_update notification (this
        // path drives Session.setModel, which emits it) while the bridge
        // owns the change. Publish the authoritative model_switched INSIDE
        // this callback — i.e. while the flag is still true — mirroring
        // `applyModelServiceId`, so the agent notification can never slip
        // through after the flag clears even if transport ordering changes.
        // 日本語
        // A1: ブリッジが変更を所有している間、エージェントの current_model_update 通知（この経路は Session.setModel を駆動し、それが通知を
        // 発行する）を抑止する。`applyModelServiceId` と同じく、正式な model_switched はこのコールバックの「中」— つまりフラグがまだ true の間 —
        // で発行するので、トランスポートの順序が変わってもフラグ解除後にエージェントの通知がすり抜けることは無い。
        entry.modelRoundtripInFlight = true;
        // Only reconcile after a change that actually landed. If the
        // roundtrip rejects (timeout / transport close) `publishModelSwitched`
        // never ran and the cache is unchanged, so a reconcile would just emit
        // a confusing corrective `model_switched` alongside the
        // `model_switch_failed` the catch block already publishes.
        // 日本語: 変更が実際に反映された後でだけ整合を取る。往復が拒否された（タイムアウト / トランスポート切断）場合、`publishModelSwitched` は
        // 実行されずキャッシュも変わっていないので、整合を取ると catch ブロックがすでに発行する `model_switch_failed` の横に、紛らわしい
        // 訂正の `model_switched` を出すだけになる。
        let succeeded = false;
        try {
          const result = await raceLongLived(
            withTimeout(
              conn.unstable_setSessionModel(normalized),
              initTimeoutMs,
              'setSessionModel',
            ),
            transportClosed,
          );
          // Cache the advertised selector as received from the caller. Any
          // drift is corrected by `reconcileAfterRoundtrip`, which reads the
          // agent's authoritative selector and re-publishes if it differs.
          // 日本語: 呼び出し元から受け取った公開セレクターをそのままキャッシュする。ずれは `reconcileAfterRoundtrip` が訂正する（エージェントの
          // 正式なセレクターを読み、異なれば再発行する）。
          publishModelSwitched(entry, req.modelId, originatorClientId);
          if (
            req._meta?.[SESSION_MODEL_PERSIST_DEFAULT_META_KEY] !== false &&
            !isReservedStandaloneSessionSourceType(entry.sourceType)
          ) {
            broadcastWorkspaceEvent({
              type: 'settings_changed',
              data: {
                key: 'model.name',
                value: getCanonicalModelId(result, req.modelId),
              },
              ...(originatorClientId ? { originatorClientId } : {}),
            });
          }
          succeeded = true;
          return result;
        } finally {
          entry.modelRoundtripInFlight = false;
          if (succeeded) {
            void reconcileAfterRoundtrip(entry, 'model');
          } else {
            writeStderrLine(
              `[reconcile] session=${entry.sessionId} target=model action=skipped reason=roundtrip_failed`,
            );
          }
        }
      });
      // Tail-swallow on the queue so a model-change failure doesn't poison
      // every subsequent change (matches `applyModelServiceId`'s pattern).
      // 日本語: キューの末尾で握りつぶし、1 つのモデル変更の失敗が後続の変更をすべて汚染しないようにする（`applyModelServiceId` と同じパターン）。
      entry.modelChangeQueue = work.then(
        () => undefined,
        () => undefined,
      );
      let response: SetSessionModelResponse;
      try {
        response = await work;
      } catch (err) {
        // Mirror `applyModelServiceId`'s observability contract: surface
        // failed model changes on the SSE bus so subscribers can update
        // their UI / retry. Without this the only signal is the HTTP
        // 5xx, which doesn't reach passive viewers. `publish()` never
        // throws (see `publishModelSwitched`), so no wrapper.
        // 日本語: `applyModelServiceId` の観測性の契約に合わせる: 失敗したモデル変更を SSE バスに出し、購読者が UI 更新や再試行をできるようにする。
        // これが無いと唯一のシグナルは HTTP の 5xx で、受動的な閲覧者には届かない。`publish()` は決して例外を投げない
        // （`publishModelSwitched` 参照）のでラップ不要。
        entry.events.publish({
          type: 'model_switch_failed',
          data: {
            sessionId: entry.sessionId,
            requestedModelId: req.modelId,
            error: extractErrorMessage(err),
          },
          ...(originatorClientId ? { originatorClientId } : {}),
        });
        throw err;
      }
      return response;
    },

    async setSessionConfigOption(sessionId, req, context, assertCanCommit) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const assertCurrentOwner = () => {
        assertCanCommit?.();
        assertAttachableSessionEntry(sessionId, entry);
        resolveTrustedClientId(entry, context?.clientId);
      };
      assertCurrentOwner();
      const normalized: SetSessionConfigOptionRequest = { ...req, sessionId };
      const transportClosed = getTransportClosedReject(entry);
      const work = entry.modelChangeQueue.then(async () => {
        assertCurrentOwner();
        const response = await raceLongLived(
          withTimeout(
            entry.connection.setSessionConfigOption(normalized),
            initTimeoutMs,
            'setSessionConfigOption',
          ),
          transportClosed,
        );
        assertCurrentOwner();
        if (entry.restoreState) {
          entry.restoreState.configOptions = response.configOptions;
        }
        return response;
      });
      entry.modelChangeQueue = work.then(
        () => undefined,
        () => undefined,
      );
      return (await work) as SetSessionConfigOptionResponse;
    },

    async setSessionLanguage(sessionId, params, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const info = channelInfoForEntry(entry);
      if (!info || info.harness.isDying)
        throw new SessionNotFoundError(sessionId);
      const originatorClientId = resolveTrustedClientId(
        entry,
        context?.clientId,
      );

      const result = (await raceLongLived(
        withTimeout(
          entry.connection.extMethod(
            SERVE_CONTROL_EXT_METHODS.sessionLanguage,
            {
              sessionId,
              language: params.language,
              syncOutputLanguage: params.syncOutputLanguage,
            },
          ),
          initTimeoutMs,
          SERVE_CONTROL_EXT_METHODS.sessionLanguage,
        ),
        getTransportClosedReject(entry),
      )) as {
        language: string;
        outputLanguage: string | null;
        refreshed: boolean;
      };

      try {
        entry.events.publish({
          type: 'language_changed',
          data: {
            sessionId: entry.sessionId,
            language: result.language,
            outputLanguage: result.outputLanguage ?? null,
            refreshed: result.refreshed ?? false,
          },
          ...(originatorClientId ? { originatorClientId } : {}),
        });
      } catch (err) {
        writeServeDebugLine(
          `language_changed event publish failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      return {
        language: result.language,
        outputLanguage: result.outputLanguage ?? null,
        refreshed: result.refreshed ?? false,
      };
    },

    async setUserLanguage(params) {
      if (executionEngines) {
        // A user write cannot clear a persisted workspace language override.
        // 日本語: ユーザーの書き込みで、永続化されたワークスペースの言語上書きをクリアすることはできない。
        const workspaceOverride =
          params.scope !== 'workspace' &&
          rememberedUserLanguage?.scope === 'workspace'
            ? rememberedUserLanguage
            : undefined;
        rememberedUserLanguage = {
          language: workspaceOverride?.language ?? params.language,
          syncOutputLanguage: params.syncOutputLanguage,
          ...(params.scope || workspaceOverride ? { scope: 'workspace' } : {}),
        };
      }
      // Sessionless: runs on every channel that is already live — one per
      // engine on a paired Bridge. A runtime without one has no sessions to
      // refresh and re-reads the persisted files when its channel next
      // spawns, so the daemon route treats the SessionNotFoundError as
      // "skipped", not failed.
      // 日本語: セッションに紐付かない: すでにライブなすべてのチャネルで実行する — ペア構成のブリッジではエンジンごとに 1 つ。チャネルの無い
      // ランタイムには更新すべきセッションが無く、次にチャネルが起動したとき永続化ファイルを読み直すので、デーモンのルートは
      // SessionNotFoundError を失敗ではなく「スキップ」として扱う。
      const channels = liveChannelInfos();
      const [first] = channels;
      if (!first) throw new SessionNotFoundError('user-language');
      if (channels.length === 1) return await sendUserLanguage(first, params);
      const results = await Promise.allSettled(
        channels.map((info) => sendUserLanguage(info, params)),
      );
      const applied: Array<{
        language: string;
        sessions: number;
        failed: number;
      }> = [];
      let rejection: unknown;
      results.forEach((settled, index) => {
        if (settled.status === 'fulfilled') {
          applied.push(settled.value);
          return;
        }
        rejection ??= settled.reason;
        writeStderrLine(
          `qwen serve: user language change failed on ACP channel ${channels[index]?.id}: ${extractErrorMessage(settled.reason)}`,
        );
      });
      // A channel that could not apply the change counts as one failure; the
      // call itself fails only when no channel applied it.
      // 日本語: 変更を適用できなかったチャネルは 1 つの失敗として数える。呼び出し自体が失敗するのは、どのチャネルも適用しなかった場合だけ。
      const [answer] = applied;
      if (!answer) throw rejection;
      return {
        language: answer.language,
        sessions: applied.reduce((sum, value) => sum + value.sessions, 0),
        failed:
          applied.reduce((sum, value) => sum + value.failed, 0) +
          (results.length - applied.length),
      };
    },

    async setSessionLiveConversationActive(sessionId, active) {
      await requestSessionStatus<Record<string, unknown>>(
        sessionId,
        SERVE_CONTROL_EXT_METHODS.sessionLiveConversation,
        { active },
      );
    },

    async appendSessionLiveTranscript(sessionId, entries, model) {
      await requestSessionStatus<Record<string, unknown>>(
        sessionId,
        SERVE_CONTROL_EXT_METHODS.sessionLiveTranscript,
        { entries, model },
      );
    },

    async setSessionApprovalMode(sessionId, mode, opts, context) {
      // Forwards through `qwen/control/session/approval_mode` so the
      // change lands inside the ACP child's own `Config` (per-session
      // `setApprovalMode`). The bridge layer adds two things on top:
      // trusted `originatorClientId` resolution and an opt-in persist
      // hook that writes `tools.approvalMode` to the workspace settings
      // file. Persist is OFF by default — see the interface doc.
      // 日本語
      // `qwen/control/session/approval_mode` 経由で転送し、変更が ACP の子自身の `Config`（セッションごとの `setApprovalMode`）に反映されるように
      // する。ブリッジ層はその上に 2 つを追加する: 信頼済みの `originatorClientId` の解決と、`tools.approvalMode` をワークスペース設定ファイルに
      // 書き込むオプトインの永続化フック。永続化は既定で OFF — インターフェースのドキュメント参照。
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      if (
        opts.persist &&
        isReservedStandaloneSessionSourceType(entry.sourceType)
      ) {
        throw new InvalidSessionMetadataError(
          'persist',
          'Standalone approval mode changes are session-scoped',
        );
      }
      const info = channelInfoForEntry(entry);
      if (!info || info.harness.isDying)
        throw new SessionNotFoundError(sessionId);
      const originatorClientId = resolveTrustedClientId(
        entry,
        context?.clientId,
      );
      return await applyApprovalMode(
        entry,
        mode,
        opts.persist,
        originatorClientId,
        opts.planMode,
      );
    },

    async askSessionModRow(sessionId, row, _context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      assertAttachableSessionEntry(sessionId, entry);
      const endSideRequest = beginSideRequest(entry);
      try {
        return (await raceLongLived(
          withTimeout(
            entry.connection.extMethod(
              SERVE_CONTROL_EXT_METHODS.sessionModRow,
              { sessionId, component: row.component, props: row.props },
            ),
            SESSION_MOD_ROW_TIMEOUT_MS,
            SERVE_CONTROL_EXT_METHODS.sessionModRow,
          ),
          getTransportClosedReject(entry),
        )) as BridgeModRowAnswer;
      } finally {
        endSideRequest();
      }
    },

    async generateSessionRecap(sessionId, _context) {
      // Thin pass-through to `qwen/control/session/
      // recap` — the ACP child runs `generateSessionRecap` against the
      // session's LlmClient history and returns `{sessionId, recap}`
      // where `recap` may be `null` for too-short histories or transient
      // model failures. The core helper is documented to never throw,
      // so the only paths that surface as bridge errors are: unknown
      // sessionId (`SessionNotFoundError`), transport closed mid-flight
      // (race against `getTransportClosedReject`), and the backstop
      // `SESSION_RECAP_TIMEOUT_MS` race for a wedged ACP channel.
      //
      // `_context` carries the trusted client id for future event
      // fan-out (e.g. a `session_recap_generated` push event), but
      // recap is informational-only today — no SSE broadcast.
      // 日本語
      // `qwen/control/session/recap` への薄い中継 — ACP の子はセッションの LlmClient の履歴に対して `generateSessionRecap` を実行し
      // `{sessionId, recap}` を返す。履歴が短すぎる場合やモデルの一時的な失敗では `recap` は `null` になりうる。core のヘルパーは決して
      // 例外を投げないと文書化されているので、ブリッジのエラーとして表面化する経路は: 未知の sessionId（`SessionNotFoundError`）、
      // 送信中のトランスポート切断（`getTransportClosedReject` との race）、固まった ACP チャネル用の最終防衛 `SESSION_RECAP_TIMEOUT_MS` の race。
      //
      // `_context` は将来のイベント配信（例: `session_recap_generated` のプッシュイベント）のための信頼済みクライアント ID を運ぶが、
      // 現状 recap は情報提供のみで SSE のブロードキャストは無い。
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const info = channelInfoForEntry(entry);
      if (!info || info.harness.isDying)
        throw new SessionNotFoundError(sessionId);
      opts.onDiagnosticLine?.(
        `qwen serve: bridge generateSessionRecap dispatching ext-method for session=${sessionId}`,
        'info',
      );
      const endSideRequest = beginSideRequest(entry);
      let response: { sessionId: string; recap: string | null };
      try {
        response = (await raceLongLived(
          withTimeout(
            entry.connection.extMethod(SERVE_CONTROL_EXT_METHODS.sessionRecap, {
              sessionId,
            }),
            SESSION_RECAP_TIMEOUT_MS,
            SERVE_CONTROL_EXT_METHODS.sessionRecap,
          ),
          getTransportClosedReject(entry),
        )) as { sessionId: string; recap: string | null };
      } finally {
        endSideRequest();
      }
      opts.onDiagnosticLine?.(
        `qwen serve: bridge generateSessionRecap completed for session=${sessionId} recap=${response.recap ? `len=${response.recap.length}` : 'null'}`,
        'info',
      );
      return {
        sessionId: entry.sessionId,
        recap: response.recap ?? null,
      };
    },

    async rateSessionTurn(sessionId, req, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);
      return await requestSessionStatus<BridgeSessionFeedbackResult>(
        sessionId,
        SERVE_CONTROL_EXT_METHODS.sessionFeedback,
        { promptId: req.promptId, rating: req.rating },
      );
    },

    generateSessionContent(sessionId, prompt, signal, context) {
      return startSessionGeneration(sessionId, prompt, signal, context);
    },

    generateSessionBtwStream(sessionId, question, signal, context) {
      return startSessionGeneration(
        sessionId,
        question,
        signal,
        context,
        'btw',
      );
    },

    getPendingPrompts(sessionId, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      // Authorize the caller against this session — mirrors /prompt.
      // 日本語: このセッションに対して呼び出し元を認可する — /prompt と同じ。
      resolveTrustedClientId(entry, context?.clientId);
      return entry.pendingPromptList
        .filter((p) => !p.removed && !p.terminalPublished)
        .map((p) => ({
          promptId: p.promptId,
          text: p.text,
          ...(p.content ? { content: p.content } : {}),
          queuedAt: p.queuedAt,
          state: p.state,
          ...(p.originatorClientId !== undefined
            ? { originatorClientId: p.originatorClientId }
            : {}),
        }));
    },

    // 【補足】getSessionTurnStatus: promptId 指定のターン状態をポーリングで返す。まずメモリ上のオーバーレイ（terminalTurnStatuses）を見て、
    // 足りなければ子のトランスクリプトを走査して永続化された turn_result で補強し、結果をオーバーレイに書き戻す。
    async getSessionTurnStatus(sessionId, context, promptId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);

      const liveBeforeRead = findLiveTurnStatus(entry, promptId);
      if (liveBeforeRead) return liveBeforeRead;

      // An overlay terminal a previous poll already enriched with the
      // child's persisted record fully answers the query; serving it here
      // spares settled prompts a full child transcript scan on every poll.
      // 日本語: 以前のポーリングが子の永続化記録で補強済みのオーバーレイ終端は、問い合わせに完全に答える。ここでそれを返せば、決着済みの
      // プロンプトについて毎回のポーリングで子のトランスクリプト全体を走査せずに済む。
      if (
        promptId !== undefined &&
        entry.enrichedTerminalPromptIds.has(promptId)
      ) {
        const enrichedTerminal = entry.terminalTurnStatuses.get(promptId);
        if (enrichedTerminal) return enrichedTerminal;
      }

      const rewindGenerationBeforeRead = entry.rewindGeneration;
      let result: {
        v: number;
        sessionId: string;
        turnResult: TurnResultRecordPayload | null;
      };
      try {
        result = await requestSessionStatus(
          sessionId,
          SERVE_CONTROL_EXT_METHODS.sessionTurnStatus,
          { ...(promptId !== undefined ? { promptId } : {}) },
          // Transcript scans of large histories exceed the 10s init default;
          // give the read the same budget as other transcript reads.
          // 日本語: 大きな履歴のトランスクリプト走査は既定の初期化 10 秒を超えるので、他のトランスクリプト読み取りと同じ予算を与える。
          SESSION_TRANSCRIPT_TIMEOUT_MS,
        );
      } catch (error) {
        const liveAfterFailure = findLiveTurnStatus(entry, promptId);
        if (liveAfterFailure) return liveAfterFailure;
        const terminalAfterFailure =
          promptId !== undefined
            ? entry.terminalTurnStatuses.get(promptId)
            : latestTerminalTurnStatus(entry);
        if (terminalAfterFailure) return terminalAfterFailure;
        throw error;
      }
      const liveAfterRead = findLiveTurnStatus(entry, promptId);
      if (liveAfterRead) return liveAfterRead;
      const terminal =
        promptId !== undefined
          ? entry.terminalTurnStatuses.get(promptId)
          : latestTerminalTurnStatus(entry);
      // A rewind that completed while the scan was in flight may have
      // rolled back the scanned outcome; drop it so neither the write-back
      // nor the return below resurrects a rewound-away result. Rewind also
      // cleared the overlay this read falls back to, so the failure path
      // needs no equivalent guard.
      // 日本語: 走査中に完了した巻き戻しが、走査結果を取り消しているかもしれない。書き戻しでも下の戻り値でも、巻き戻しで消えた結果が
      // 復活しないよう捨てる。巻き戻しはこの読み取りがフォールバックするオーバーレイもクリアしたので、失敗経路には同等のガードは不要。
      const persisted =
        result.turnResult &&
        entry.rewindGeneration === rewindGenerationBeforeRead
          ? settledTurnStatus(sessionId, result.turnResult)
          : undefined;
      if (promptId !== undefined) {
        if (terminal && persisted) {
          const merged = mergeTerminalWithPersisted(terminal, persisted);
          rememberEnrichedTerminalTurnStatus(entry, promptId, merged);
          return merged;
        }
        if (terminal) return terminal;
        if (persisted) {
          rememberEnrichedTerminalTurnStatus(entry, promptId, persisted);
          return persisted;
        }
      } else {
        if (terminal && persisted && terminal.promptId === persisted.promptId) {
          return mergeTerminalWithPersisted(terminal, persisted);
        }
        if (terminal && persisted) {
          return (terminal.endedAt ?? 0) >= (persisted.endedAt ?? 0)
            ? terminal
            : persisted;
        }
        if (terminal) return terminal;
        if (persisted) return persisted;
      }
      if (promptId !== undefined) {
        return undefined;
      }
      return { sessionId, state: 'idle' as const };
    },

    createSessionAttachmentUpload(sessionId, metadata, context) {
      retirementLedger?.assertOpen(sessionId);
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const clientId = resolveTrustedClientId(entry, context?.clientId);
      return entry.attachments.createUpload(metadata, clientId);
    },

    appendSessionAttachmentUpload(sessionId, uploadId, offset, data, context) {
      retirementLedger?.assertOpen(sessionId);
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const clientId = resolveTrustedClientId(entry, context?.clientId);
      return entry.attachments.appendUpload(uploadId, offset, data, clientId);
    },

    async completeSessionAttachmentUpload(
      sessionId,
      uploadId,
      context,
      assertCanCommit,
    ) {
      retirementLedger?.assertOpen(sessionId);
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const clientId = resolveTrustedClientId(entry, context?.clientId);
      return entry.attachments.completeUpload(uploadId, clientId, () => {
        assertCanCommit?.();
        if (byId.get(sessionId) !== entry)
          throw new SessionNotFoundError(sessionId);
        resolveTrustedClientId(entry, clientId);
      });
    },

    cancelSessionAttachmentUpload(sessionId, uploadId, context) {
      retirementLedger?.assertOpen(sessionId);
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const clientId = resolveTrustedClientId(entry, context?.clientId);
      entry.attachments.cancelUpload(uploadId, clientId);
    },

    async storeSessionAttachment(sessionId, data, mimeType, context, name) {
      retirementLedger?.assertOpen(sessionId);
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);
      return await entry.attachments.putAttachment(data, mimeType, name);
    },

    async readSessionAttachment(sessionId, attachmentId, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);
      return await entry.attachments.read(attachmentId);
    },

    async listSessionAttachments(sessionId, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);
      return await entry.attachments.list();
    },

    async removeSessionAttachment(sessionId, attachmentId, context) {
      retirementLedger?.assertOpen(sessionId);
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);
      return await entry.attachments.remove(attachmentId);
    },

    async deleteSessionAttachments(sessionId, options) {
      retirementLedger?.assertOpen(sessionId);
      const store =
        byId.get(sessionId)?.attachments ??
        new SessionAttachmentStore(
          opts.sessionAttachmentsRoot,
          sessionId,
          opts.sessionAttachmentsFallbackRoot,
        );
      await store.delete(options);
    },

    // 【補足】removePendingPrompt: 保留中のプロンプト（キュー待ち or 実行中）を promptId 指定で取り除く。キュー待ちなら即座に一覧から外して
    // cancelled の終端を発行し、実行中なら removed フラグを立てて通常のキャンセル経路に任せる。
    removePendingPrompt(sessionId, promptId, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      // Authorize the caller BEFORE performing any mutation.
      // 日本語: 何かを変更する「前に」呼び出し元を認可する。
      resolveTrustedClientId(entry, context?.clientId);
      const idx = entry.pendingPromptList.findIndex(
        (p) => p.promptId === promptId,
      );
      if (idx === -1) return { removed: false };
      const target = entry.pendingPromptList[idx];
      // A running prompt already removed once is invisible to the API —
      // repeat removals are no-ops.
      // 日本語: 一度削除された実行中のプロンプトは API からは見えない — 繰り返しの削除は何もしない。
      if (target.removed) return { removed: false };
      writeStderrLine(
        `[pending-prompt] session=${sessionId} removing promptId=${promptId} state=${target.state}`,
      );
      // Abort the prompt: for 'queued' prompts the FIFO will skip
      // dispatch on the `signal.aborted` check; for 'running' prompts
      // this triggers the cancel path.
      // 日本語: プロンプトを中断する: 'queued' のプロンプトは FIFO が `signal.aborted` のチェックで送出を飛ばし、'running' のプロンプトでは
      // これがキャンセル経路を起動する。
      target.userCancelRequested = true;
      if (
        target.abortController.signal.aborted &&
        target.dispatched === true &&
        entry.activePromptId === target.promptId
      ) {
        void forwardRunningPromptCancel(entry, target, {
          sessionId,
          _meta: { [PROMPT_CANCEL_REASON_META_KEY]: 'user' },
        }).catch((err) => {
          writeStderrLine(
            `[pending-prompt] cancel upgrade failed after removePendingPrompt session=${sessionId}: ${extractErrorMessage(err)}`,
          );
        });
      }
      target.abortController.abort(USER_CANCEL_ABORT_REASON);
      if (target.state === 'queued') {
        // A queued prompt never dispatches once aborted — safe to drop
        // from the list immediately.
        // 日本語: キュー待ちのプロンプトは中断後に決して送出されないので、すぐに一覧から外して安全。
        entry.pendingPromptList.splice(idx, 1);
      } else {
        // A RUNNING prompt must stay on the list (hidden from
        // `getPendingPrompts` via the `removed` flag) until it settles
        // through `result.finally`. Splicing it here would make it
        // invisible to `flushPromptTerminals`: if the session then closes
        // before the agent cooperates with the cancel, the prompt's
        // terminal would be published into an already-closed bus and
        // silently dropped.
        // 日本語
        // 実行中のプロンプトは `result.finally` で決着するまで一覧に残す必要がある（`removed` フラグで `getPendingPrompts` からは隠す）。
        // ここで取り除くと `flushPromptTerminals` から見えなくなる: エージェントがキャンセルに協力する前にセッションが閉じると、
        // そのプロンプトの終端はすでに閉じたバスに発行され、黙って捨てられてしまう。
        target.removed = true;
      }
      // Keep the admission slot until this prompt's FIFO node reaches the head
      // and settles through the original result.finally() path. Otherwise a
      // client could enqueue/delete queued prompts repeatedly while one turn is
      // running and bypass maxPendingPromptsPerSession with hidden backlog nodes.
      // 日本語
      // このプロンプトの FIFO ノードが先頭に達し、元の result.finally() 経路で決着するまで受付枠を保持する。さもないと、1 つのターンの
      // 実行中にクライアントがキュー待ちプロンプトの追加/削除を繰り返し、隠れた滞留ノードで maxPendingPromptsPerSession を迂回できてしまう。
      try {
        entry.events.publish({
          type: 'pending_prompt_completed',
          promptId,
          data: { sessionId, promptId, state: 'removed' },
          ...(target.originatorClientId
            ? { originatorClientId: target.originatorClientId }
            : {}),
        });
      } catch {
        /* bus may be closed during session teardown （訳: セッション破棄中はバスが閉じている可能性がある） */
      }
      // DAEMON-004: a deleted QUEUED prompt never dispatches, so nothing
      // downstream would ever emit its formal terminal — publish the
      // `cancelled` turn_complete now. Running prompts keep the existing
      // cooperative cancel path (agent returns cancelled → turn_complete);
      // the FIFO node's later AbortError is deduped by the latch.
      // 日本語
      // DAEMON-004: 削除されたキュー待ちのプロンプトは決して送出されないので、下流の誰もその正式な終端を出さない — ここで `cancelled` の
      // turn_complete を発行する。実行中のプロンプトは既存の協調的なキャンセル経路（エージェントが cancelled を返す → turn_complete）を保ち、
      // FIFO ノードの後の AbortError はラッチで重複排除される。
      if (target.state === 'queued') {
        publishPromptTerminal(entry, target, { kind: 'cancelled' });
      }
      return { removed: true };
    },

    // 【補足】enqueueMidTurnMessage: ターン途中メッセージ（ターン実行中にユーザーが追加で送るメッセージ）をキューに積む。
    // セッションがアイドルなら通常のプロンプトとして開始し、ビジーなら midTurnMessageQueue に入れて子が次のツール境界で取り出す。
    // 同じ ID の再送は冪等に扱う。
    enqueueMidTurnMessage(
      sessionId,
      message,
      context,
      requestedMessageId,
      options,
    ) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      // Authorize the caller against THIS session before doing anything —
      // mirrors `/prompt` and `/btw`. Throws `InvalidClientIdError` when the
      // client-declared id isn't bound to the session, so a token-holding
      // client attached to another session can't push into this turn. Returns
      // the trusted id (or undefined for anonymous callers) for diagnostics.
      // Queue ownership is session-wide.
      // 日本語
      // 何かをする前に、このセッションに対して呼び出し元を認可する — `/prompt` と `/btw` と同じ。クライアントが宣言した ID がセッションに
      // 紐付いていなければ `InvalidClientIdError` を投げるので、別セッションにアタッチしたトークン保持クライアントがこのターンに押し込むことは
      // できない。診断用に信頼済みの ID（匿名なら undefined）を返す。キューの所有権はセッション全体のもの。
      const originatorClientId = resolveTrustedClientId(
        entry,
        context?.clientId,
      );
      const eventDetailMode = options?.eventDetailMode ?? 'full';
      if (eventDetailMode !== 'full' && eventDetailMode !== 'summary') {
        throw RequestError.invalidParams(
          undefined,
          'Invalid eventDetailMode; expected full or summary',
        );
      }
      const trimmed = message.trim();
      // Attachment blocks travel with the message through drain and promotion;
      // text blocks are dropped so the drain never duplicates the message text.
      // 日本語: 添付ブロックは取り出しと昇格を通じてメッセージと一緒に運ばれる。テキストブロックは捨て、取り出し時にメッセージのテキストが重複しないようにする。
      const mediaBlocks = (options?.content ?? []).filter(
        (block): block is BridgePromptContentBlock =>
          block.type === 'image' || block.type === 'resource',
      );
      if (trimmed.length === 0 && mediaBlocks.length === 0) {
        writeStderrLine(
          `[mid-turn] session=${entry.sessionId} rejected: empty`,
        );
        return { accepted: false };
      }
      if (requestedMessageId !== undefined) {
        const existing = entry.midTurnMessageQueue.find(
          (queued) => queued.messageId === requestedMessageId,
        );
        if (existing) {
          // A retry under the same id is only idempotent when the WHOLE
          // payload matches — accepting different media under an existing id
          // would silently keep the original attachments.
          // 日本語: 同じ ID での再試行が冪等なのは、ペイロード「全体」が一致する場合だけ — 既存の ID で異なるメディアを受け付けると、
          // 元の添付を黙って保持してしまう。
          const sameMedia =
            JSON.stringify(existing.content ?? []) ===
            JSON.stringify(mediaBlocks);
          if (
            existing.text === trimmed &&
            sameMedia &&
            (existing.eventDetailMode ?? 'full') === eventDetailMode
          ) {
            return { accepted: true, messageId: requestedMessageId };
          }
          writeStderrLine(
            `[mid-turn] session=${JSON.stringify(entry.sessionId)} rejected id ${JSON.stringify(requestedMessageId)}: text, content or mode mismatch`,
          );
          return { accepted: false };
        }
        const promoted = entry.pendingPromptList.find(
          (pending) => pending.promptId === requestedMessageId,
        );
        if (promoted) {
          const promotedMedia = (promoted.content ?? []).filter(
            (block) => block.type === 'image' || block.type === 'resource',
          );
          const sameMedia =
            JSON.stringify(promotedMedia) === JSON.stringify(mediaBlocks);
          const promotedText =
            promoted.text === IMAGE_ONLY_PROMPT_TEXT && trimmed.length === 0
              ? ''
              : promoted.text;
          if (
            promotedText === trimmed &&
            sameMedia &&
            (promoted.eventDetailMode ?? 'full') === eventDetailMode
          ) {
            return { accepted: true, messageId: requestedMessageId };
          }
          writeStderrLine(
            `[mid-turn] session=${JSON.stringify(entry.sessionId)} rejected promoted id ${JSON.stringify(requestedMessageId)}: text, content or mode mismatch`,
          );
          return { accepted: false };
        }
        if (entry.settledMidTurnMessageIds.includes(requestedMessageId)) {
          return { accepted: true, messageId: requestedMessageId };
        }
        if (entry.promotedMidTurnMessageIds.includes(requestedMessageId)) {
          return { accepted: true, messageId: requestedMessageId };
        }
      }
      // Answer retries for daemon-owned ids before rejecting genuinely new
      // work during conditional close. Existing ownership remains idempotent;
      // only fresh admission can race the teardown.
      // 日本語: 条件付きクローズ中に本当に新しい作業を拒否する前に、デーモン所有の ID の再試行には応答する。既存の所有は冪等のまま。
      // 破棄と競合しうるのは新規の受付だけ。
      if (isClosingOrAuthorizingClose(entry)) {
        writeStderrLine(
          `[mid-turn] session=${JSON.stringify(entry.sessionId)} rejected: session closing`,
        );
        return { accepted: false };
      }
      // New user input, whether a running turn drains it or it becomes the
      // next prompt: a quarantined channel takes neither.
      // 日本語: 新しいユーザー入力は、実行中のターンが取り出すにせよ次のプロンプトになるにせよ、隔離中のチャネルはどちらも受け付けない。
      assertChannelAdmitsPrompts(entry);
      // Validate only genuinely new admissions, AFTER the retry-ack rings:
      // a same-id retry whose media was already removed (delete racing an
      // in-flight POST, or a refresh re-enqueueing from the snapshot) must
      // settle idempotently instead of failing with session_attachment_gone.
      // 日本語: 本当に新しい受付だけを、再試行の確認応答リングの「後で」検証する: メディアがすでに削除された同一 ID の再試行（送信中の POST と
      // 削除の競合、スナップショットからのリフレッシュでの再投入）は、session_attachment_gone で失敗するのではなく冪等に決着すべき。
      entry.attachments.assertReferences(mediaBlocks);
      const inlineBytes = inlineAttachmentBlockBytes(mediaBlocks);
      if (inlineBytes > 0) {
        const queuedInlineBytes = entry.midTurnMessageQueue.reduce(
          (total, queued) =>
            total + inlineAttachmentBlockBytes(queued.content ?? []),
          0,
        );
        if (
          queuedInlineBytes + inlineBytes >
          MAX_QUEUED_INLINE_ATTACHMENT_BYTES
        ) {
          writeStderrLine(
            `[mid-turn] session=${entry.sessionId} rejected: queued inline attachments exceed the ${MAX_QUEUED_INLINE_ATTACHMENT_BYTES}-byte session budget`,
          );
          return { accepted: false };
        }
      }
      const messageId = requestedMessageId ?? randomUUID();
      // If the turn settled while the POST was in flight, start it through the
      // normal prompt path. A client-supplied id keeps retries idempotent.
      // A child-driven Goal turn never crosses the `session/prompt` RPC
      // boundary, so `pendingPromptCount` stays 0 for its whole duration —
      // but the child drains THIS queue between tool batches from inside that
      // turn, so the session is genuinely busy and the message belongs in the
      // queue. Without `goalTurnActive` here every mid-turn insert during a
      // Goal turn is rejected as idle even though the client enables the
      // affordance (Goal turns are non-idle in `hasActivePrompt` summaries).
      // 日本語
      // POST の送信中にターンが決着していたら、通常のプロンプト経路で開始する。クライアント指定の ID は再試行を冪等に保つ。
      // 子主導の Goal ターンは `session/prompt` RPC の境界を一度も越えないので、その間 `pendingPromptCount` は 0 のまま — しかし子は
      // そのターンの内部からツールバッチの合間に「この」キューを取り出すので、セッションは本当にビジーでメッセージはキューに属する。
      // ここで `goalTurnActive` を見ないと、クライアントが機能を有効にしている（`hasActivePrompt` の要約では Goal ターンは非アイドル）にもかかわらず、
      // Goal ターン中のターン途中の挿入がすべてアイドルとして拒否されてしまう。
      if (
        entry.pendingPromptCount === 0 &&
        entry.goalTurnActive !== true &&
        (!entry.backgroundTurn || options?.queueOnly)
      ) {
        // Both modes refuse new ownership once idle. `queueOnly` callers (live
        // steering) additionally drive the next turn themselves: a promoted
        // message would have no collector forwarding its response or deadline.
        // An automatic background turn has no coordinator collector either, so
        // `queueOnly` steering must still be rejected while one runs; ordinary
        // input belongs in its mid-turn queue.
        // 日本語
        // どちらのモードもアイドルになったら新しい所有を拒否する。`queueOnly` の呼び出し元（ライブ操縦）はさらに次のターンを自分で駆動する:
        // 昇格されたメッセージには、その応答や期限を転送する収集者がいないため。自動のバックグラウンドターンにも調整役の収集者がいないので、
        // その実行中も `queueOnly` の操縦は拒否する必要がある。通常の入力はターン途中キューに属する。
        if (options?.queueOnly || options?.rejectIfIdle) {
          writeStderrLine(
            `[mid-turn] session=${JSON.stringify(entry.sessionId)} rejected id ${JSON.stringify(messageId)}: session idle`,
          );
          return { accepted: false, reason: 'session_idle' };
        }
        const promoted = promoteMidTurnMessage(
          entry,
          messageId,
          trimmed,
          originatorClientId,
          mediaBlocks.length > 0 ? mediaBlocks : undefined,
          eventDetailMode,
        );
        return promoted ? { accepted: true, messageId } : { accepted: false };
      }
      // Bound the drain queue. Rejected requests remain unowned.
      // 日本語: 取り出しキューの長さを制限する。拒否された要求は所有されないまま。
      if (entry.midTurnMessageQueue.length >= MAX_MID_TURN_QUEUE_DEPTH) {
        writeStderrLine(
          `[mid-turn] session=${entry.sessionId} rejected: queue full (depth ${entry.midTurnMessageQueue.length} >= ${MAX_MID_TURN_QUEUE_DEPTH})`,
        );
        return { accepted: false };
      }
      const queuedMessage: MidTurnQueueEntry = {
        eventDetailMode,
        messageId,
        text: trimmed,
        ...(mediaBlocks.length > 0 ? { content: mediaBlocks } : {}),
        originatorClientId,
        ...(options?.queueOnly
          ? {
              queueOnly: true,
              onSettledWithoutDrain: options.onSettledWithoutDrain,
            }
          : {}),
      };
      entry.midTurnMessageQueue.push(queuedMessage);
      // UI enqueues only: an anonymous enqueue (live steering) is an internal
      // delegation prompt — publishing it would surface its raw text in every
      // attached client's queue view and reconciliation snapshot.
      // 日本語: UI からの追加のみ: 匿名の追加（ライブ操縦）は内部の委譲プロンプト — それを発行すると、生のテキストがアタッチ中の全クライアントの
      // キュー表示と整合スナップショットに出てしまう。
      if (originatorClientId) {
        try {
          entry.events.publish({
            type: 'pending_prompt_added',
            promptId: messageId,
            data: {
              sessionId,
              promptId: messageId,
              text: trimmed,
              queuedAt: Date.now(),
            },
            originatorClientId,
          });
        } catch {
          /* bus may be closed during session teardown （訳: セッション破棄中はバスが閉じている可能性がある） */
        }
      }
      return { accepted: true, messageId };
    },

    // 【補足】sendMidTurnMessagesNow: キュー済みのターン途中メッセージを「今すぐ送る」要求。子に MID_TURN_SEND_NOW_METHOD を送って
    // 次のツール境界を待たずに取り出させる（ベストエフォート）。
    sendMidTurnMessagesNow(sessionId, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);
      // Only the user's own messages ask for this; queue-only steering keeps
      // its tool-boundary delivery unless user input travels with it.
      // 日本語: これを求めるのはユーザー自身のメッセージだけ。キュー専用の操縦は、ユーザー入力が一緒でない限りツール境界での配達を保つ。
      const holdsUserInput = () =>
        entry.midTurnMessageQueue.some((message) => !message.queueOnly);
      if (!holdsUserInput()) {
        return { requested: false };
      }
      const turnOwner = () => {
        const { activePromptId, goalTurnId, backgroundTurn } = entry;
        // A guarded RPC claims prompt bookkeeping before the write, while
        // the still-live Goal keeps owning its input queue.
        // 日本語: ガード付きの RPC は書き込みの前にプロンプトの記録を確保し、まだ生きている Goal は自分の入力キューを所有し続ける。
        if (
          goalTurnId !== undefined &&
          !entry.pendingPromptList.some(
            (prompt) => prompt.promptId === activePromptId && prompt.dispatched,
          )
        ) {
          return goalTurnId;
        }
        return activePromptId ?? goalTurnId ?? backgroundTurn?.turnId;
      };
      const owner = turnOwner();
      const request = () => {
        // A drain answered meanwhile may have taken the messages. （訳: その間に応答した drain がメッセージを取ったかもしれない）
        if (
          !holdsUserInput() ||
          byId.get(sessionId) !== entry ||
          turnOwner() !== owner
        ) {
          return;
        }
        // Best-effort: an agent without the method still drains the queue at
        // its next tool boundary.
        // 日本語: ベストエフォート: このメソッドを持たないエージェントも、次のツール境界でキューを取り出す。
        void entry.connection
          .extMethod(MID_TURN_SEND_NOW_METHOD, { sessionId: entry.sessionId })
          .catch((error: unknown) => {
            writeStderrLine(
              `[mid-turn] session=${JSON.stringify(entry.sessionId)} send-now request failed: ${JSON.stringify(extractErrorMessage(error))}`,
            );
          });
      };
      // The child takes a request with no drain out as proof that the host
      // still holds the input, so a drain that is still resolving attachments
      // answers first.
      // 日本語: 子は、取り出し中のものが無い要求を「ホストがまだ入力を保持している」証拠として扱うので、添付をまだ解決中の取り出しが先に応答する。
      if ((entry.midTurnDrainsAnswering ?? 0) > 0) {
        entry.sendNowAfterDrains = request;
      } else {
        delete entry.sendNowAfterDrains;
        request();
      }
      return { requested: true };
    },

    removeMidTurnMessage(sessionId, messageId, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);
      const index = entry.midTurnMessageQueue.findIndex(
        (message) => message.messageId === messageId,
      );
      if (index === -1) {
        const isPromoted = entry.pendingPromptList.some(
          (pending) =>
            pending.promptId === messageId && pending.promotedMidTurn === true,
        );
        if (!isPromoted) {
          writeStderrLine(
            `[mid-turn] session=${JSON.stringify(entry.sessionId)} remove missed messageId=${JSON.stringify(messageId)} (already drained or completed)`,
          );
          return { removed: false };
        }
        const promoted = bridgeApi.removePendingPrompt(
          sessionId,
          messageId,
          context,
        );
        if (promoted.removed) {
          rememberMidTurnId(entry.settledMidTurnMessageIds, messageId);
          return promoted;
        }
        writeStderrLine(
          `[mid-turn] session=${JSON.stringify(entry.sessionId)} remove missed messageId=${JSON.stringify(messageId)} (already drained or completed)`,
        );
        return { removed: false };
      }
      const [removed] = entry.midTurnMessageQueue.splice(index, 1);
      rememberMidTurnId(entry.settledMidTurnMessageIds, messageId);
      if (removed) {
        try {
          entry.events.publish({
            type: 'pending_prompt_completed',
            promptId: messageId,
            data: { sessionId, promptId: messageId, state: 'removed' },
            ...(removed.originatorClientId
              ? { originatorClientId: removed.originatorClientId }
              : {}),
          });
        } catch {
          /* bus may be closed during session teardown （訳: セッション破棄中はバスが閉じている可能性がある） */
        }
      }
      return { removed: true };
    },

    // 【補足】enqueueBackgroundNotification / appendExternalRecord: バックグラウンドタスクの完了通知や外部レコードをセッションへ追加する。
    // 保留作業のホールド（sideRequest）を使い、最後のクライアントが去った後でも書き込み中にアイドルクローズされないようにする。
    async enqueueBackgroundNotification(sessionId, notification) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const info = channelInfoForEntry(entry);
      if (!info || info.harness.isDying)
        throw new SessionNotFoundError(sessionId);
      entry.pendingAgentNotificationCount++;
      try {
        const response = await raceLongLived(
          withTimeout(
            entry.connection.extMethod(
              SERVE_CONTROL_EXT_METHODS.sessionBackgroundNotification,
              { sessionId, ...notification },
            ),
            initTimeoutMs,
            SERVE_CONTROL_EXT_METHODS.sessionBackgroundNotification,
          ),
          getTransportClosedReject(entry),
        );
        return { sessionId, accepted: response['accepted'] === true };
      } finally {
        entry.pendingAgentNotificationCount = Math.max(
          0,
          entry.pendingAgentNotificationCount - 1,
        );
        void maybeCloseIdleSession(entry, 'agent_notification_settled');
        drainQuarantinedChannelFor(entry);
      }
    },

    async appendExternalRecord(sessionId, request) {
      // Same lookup, timeout, transport-closed race and pending-work hold as
      // `enqueueBackgroundNotification`: the hold keeps a session whose last
      // client detached (user closed the tab while an agent ran) from being
      // idle-closed under the write.
      // 日本語: `enqueueBackgroundNotification` と同じ検索・タイムアウト・トランスポート切断の race・保留作業のホールド: ホールドは、最後の
      // クライアントが切り離した（エージェント実行中にユーザーがタブを閉じた）セッションが書き込み中にアイドルクローズされないようにする。
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const info = channelInfoForEntry(entry);
      if (!info || info.harness.isDying)
        throw new SessionNotFoundError(sessionId);
      entry.pendingAgentNotificationCount++;
      try {
        const response = await raceLongLived(
          withTimeout(
            entry.connection.extMethod(
              SERVE_CONTROL_EXT_METHODS.sessionExternalRecord,
              { sessionId, ...request },
            ),
            initTimeoutMs,
            SERVE_CONTROL_EXT_METHODS.sessionExternalRecord,
          ),
          getTransportClosedReject(entry),
        );
        const recordId = response['recordId'];
        if (response['deferred'] === true) {
          // The child holds the record until its running turn settles. （訳: 子は実行中のターンが決着するまで記録を保持する）
          return {
            sessionId,
            recordId: typeof recordId === 'string' ? recordId : '',
            created: response['created'] === true,
            deferred: true,
          };
        }
        if (typeof recordId !== 'string' || recordId.length === 0) {
          throw new Error(
            `${SERVE_CONTROL_EXT_METHODS.sessionExternalRecord} returned no recordId`,
          );
        }
        return { sessionId, recordId, created: response['created'] === true };
      } finally {
        entry.pendingAgentNotificationCount = Math.max(
          0,
          entry.pendingAgentNotificationCount - 1,
        );
        void maybeCloseIdleSession(entry, 'agent_external_record_settled');
        drainQuarantinedChannelFor(entry);
      }
    },

    getMidTurnMessages(sessionId, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      // Authorize the caller against THIS session — mirrors the sibling
      // mid-turn routes and `getPendingPrompts`. The queue is session-global,
      // so a refreshed client with a newly-issued id can still restore and
      // mutate it.
      // 日本語: このセッションに対して呼び出し元を認可する — 兄弟のターン途中ルートや `getPendingPrompts` と同じ。キューはセッション全体の
      // ものなので、新しく発行された ID を持つリフレッシュ後のクライアントでも復元・変更できる。
      resolveTrustedClientId(entry, context?.clientId);
      return {
        // Anonymous enqueues (live steering) stay off the shared surface:
        // their delegation text is not a user message other attached clients
        // should restore into their queue views.
        // 日本語: 匿名の追加（ライブ操縦）は共有の表示面に出さない: その委譲テキストは、アタッチ中の他のクライアントがキュー表示に復元すべき
        // ユーザーメッセージではない。
        messages: entry.midTurnMessageQueue
          .filter((message) => message.originatorClientId !== undefined)
          .map((message) => ({
            messageId: message.messageId,
            text: message.text,
            // Carry the media blocks so a refreshed client can rebuild the
            // queued row with its attachments (the snapshot is the only
            // recovery source once the client's in-memory copy is gone).
            // 日本語: メディアブロックも運び、リフレッシュしたクライアントが添付付きでキュー行を再構築できるようにする（クライアントのメモリ上の
            // コピーが失われたら、スナップショットが唯一の回復源）。
            ...(message.content ? { content: message.content } : {}),
          })),
        settledMessageIds: [...entry.settledMidTurnMessageIds],
        promotedMessageIds: [...entry.promotedMidTurnMessageIds],
      };
    },

    // 【補足】generateSessionBtw: 「btw（ちなみに）」のサイド質問。メインのターンを止めずにセッションの文脈で別の質問に答えさせる。
    async generateSessionBtw(sessionId, question, signal, _context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const info = channelInfoForEntry(entry);
      if (!info || info.harness.isDying)
        throw new SessionNotFoundError(sessionId);
      if (signal?.aborted) return { sessionId, answer: null };
      const endSideRequest = beginSideRequest(entry);
      const races: Array<Promise<unknown>> = [
        withTimeout(
          entry.connection.extMethod(SERVE_CONTROL_EXT_METHODS.sessionBtw, {
            sessionId,
            question,
          }),
          SESSION_BTW_TIMEOUT_MS,
          SERVE_CONTROL_EXT_METHODS.sessionBtw,
        ),
      ];
      let cleanupAbort: (() => void) | undefined;
      if (signal) {
        races.push(
          new Promise<never>((_, reject) => {
            const handler = () =>
              reject(new DOMException('Aborted', 'AbortError'));
            signal.addEventListener('abort', handler, { once: true });
            cleanupAbort = () => signal.removeEventListener('abort', handler);
          }),
        );
      }
      let response: { sessionId: string; answer: string | null };
      try {
        response = (await raceLongLived(
          races,
          getTransportClosedReject(entry),
        )) as {
          sessionId: string;
          answer: string | null;
        };
      } finally {
        cleanupAbort?.();
        endSideRequest();
      }
      return {
        sessionId: entry.sessionId,
        answer: response.answer ?? null,
      };
    },

    // 【補足】launchSessionForkAgent: セッションの文脈を引き継いだフォークエージェントを起動し、指示（directive）を実行させる。
    async launchSessionForkAgent(sessionId, directive, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const info = channelInfoForEntry(entry);
      if (!info || info.harness.isDying)
        throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);

      const trimmed = directive.trim();
      if (!trimmed) {
        throw new Error('Fork directive is required');
      }
      // The fork agent runs its tools in this session's cwd — the checkout the
      // transfer is moving — and it chains onto the same queue a prompt would.
      // 日本語: フォークエージェントはこのセッションの cwd — 移譲中のチェックアウト — でツールを実行し、プロンプトと同じキューに連結する。
      assertSessionResetNotPending(sessionId);
      if (
        entry.pendingPromptCount > 0 ||
        entry.promptActive ||
        !!entry.backgroundTurn
      ) {
        throw new SessionBusyError(
          sessionId,
          'Cannot fork while a response or tool call is in progress',
        );
      }
      const launchForkAgent = async () => {
        if (
          entry.pendingPromptCount > 0 ||
          entry.promptActive ||
          !!entry.backgroundTurn
        ) {
          throw new SessionBusyError(
            sessionId,
            'Cannot fork while a response or tool call is in progress',
          );
        }

        opts.onDiagnosticLine?.(
          `qwen serve: launchSessionForkAgent requested for session=${sessionId}`,
          'info',
        );

        let response: {
          description?: string;
          launched?: boolean;
        };
        try {
          response = (await raceLongLived(
            withTimeout(
              entry.connection.extMethod(
                SERVE_CONTROL_EXT_METHODS.sessionForkAgent,
                {
                  sessionId,
                  directive: trimmed,
                },
              ),
              initTimeoutMs,
              SERVE_CONTROL_EXT_METHODS.sessionForkAgent,
            ),
            getTransportClosedReject(entry),
          )) as {
            description?: string;
            launched?: boolean;
          };
        } catch (error) {
          opts.onDiagnosticLine?.(
            `qwen serve: launchSessionForkAgent failed for session=${sessionId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
            'warn',
          );
          throw error;
        }

        const result = {
          sessionId: entry.sessionId,
          description: response.description ?? trimmed.slice(0, 60),
          launched: response.launched === true,
        };
        opts.onDiagnosticLine?.(
          `qwen serve: launchSessionForkAgent completed for session=${sessionId} launched=${result.launched}`,
          'info',
        );
        return result;
      };
      const endSideRequest = beginSideRequest(entry);
      return entry.promptQueue.then(async () => {
        try {
          assertSessionAdmitsSideRequest(entry);
          return await launchForkAgent();
        } finally {
          endSideRequest();
        }
      });
    },

    // 【補足】executeShellCommand: ユーザーが直接実行するシェルコマンド（`!` コマンド等）をセッションの cwd で実行し、出力を
    // session_update としてストリームする。cwd 変更キュー（cwdChangeQueue）の後ろで待ち、変更中の cwd を追い越さない。
    async executeShellCommand(
      sessionId,
      command,
      signal,
      context,
    ): Promise<ShellCommandResult> {
      opts.onDiagnosticLine?.(
        `qwen serve: bridge executeShellCommand for session=${sessionId}`,
        'info',
      );
      if (opts.sessionShellCommandEnabled !== true) {
        throw new SessionShellDisabledError();
      }
      if (context?.clientId === undefined) {
        throw new SessionShellClientRequiredError();
      }
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const originatorClientId = resolveTrustedClientId(
        entry,
        context.clientId,
      );

      // A shell command runs in `entry.effectiveCwd`, which for a worktree
      // session is the checkout itself — the strongest writer vector on the
      // superseded session, not a workspace-cwd one.
      // 日本語: シェルコマンドは `entry.effectiveCwd` で実行され、worktree セッションではそれがチェックアウトそのもの — 置き換えられる
      // セッションに対する最も強い書き込み経路で、ワークスペースの cwd ではない。
      assertSessionResetNotPending(sessionId);
      assertSessionAdmitsSideRequest(entry);

      if (signal?.aborted) {
        return { exitCode: null, output: '', aborted: true };
      }

      // Race the cwd queue against the caller's abort signal so a shell
      // command cannot park forever on a changeSessionCwd extMethod that
      // never settles (agent crash / deadlock / partitioned ACP channel).
      // 日本語: cwd キューを呼び出し元の中断シグナルと race させ、決して決着しない changeSessionCwd の extMethod（エージェントのクラッシュ /
      // デッドロック / 分断された ACP チャネル）でシェルコマンドが永遠に待たされないようにする。
      let abortResolve: (() => void) | undefined;
      const onAbort = () => abortResolve?.();
      try {
        await Promise.race([
          entry.cwdChangeQueue,
          new Promise<void>((resolve) => {
            abortResolve = resolve;
            if (signal?.aborted) return resolve();
            signal?.addEventListener('abort', onAbort, { once: true });
          }),
        ]);
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
      if (signal?.aborted) {
        return { exitCode: null, output: '', aborted: true };
      }
      assertSessionAdmitsSideRequest(entry);
      const cwd = entry.effectiveCwd;

      entry.events.publish({
        type: 'user_shell_command',
        data: { sessionId, command, cwd },
        ...(originatorClientId ? { originatorClientId } : {}),
      });

      const outputChunks: string[] = [];
      const abort = new AbortController();
      const onSignalAbort = () => abort.abort();
      signal?.addEventListener('abort', onSignalAbort, { once: true });

      try {
        const handle = await harness.executeShell(
          command,
          cwd,
          (event: ShellOutputEvent) => {
            if (event.type === 'data') {
              const chunk =
                typeof event.chunk === 'string'
                  ? event.chunk
                  : event.chunk
                      .map((line: Array<{ text: string }>) =>
                        line.map((t) => t.text).join(''),
                      )
                      .join('\n');
              outputChunks.push(chunk);
              entry.events.publish({
                type: 'session_update',
                data: {
                  sessionId,
                  update: {
                    sessionUpdate: 'shell_output',
                    output: chunk,
                    _meta: {
                      serverTimestamp: Date.now(),
                      source: 'user-shell',
                    },
                  },
                },
                ...(originatorClientId ? { originatorClientId } : {}),
              });
            }
          },
          abort.signal,
        );

        const timeoutId = setTimeout(
          () => abort.abort(),
          SHELL_COMMAND_TIMEOUT_MS,
        );
        timeoutId.unref();

        const result = await handle.result;
        clearTimeout(timeoutId);

        const exitCode = result.exitCode;
        const aborted = result.aborted;
        const output = outputChunks.join('') || result.output;

        entry.events.publish({
          type: 'user_shell_result',
          data: {
            sessionId,
            exitCode,
            signal: result.signal,
            aborted,
            _meta: { serverTimestamp: Date.now() },
          },
          ...(originatorClientId ? { originatorClientId } : {}),
        });

        const historyOutput =
          output.length > MAX_SHELL_OUTPUT_FOR_HISTORY
            ? output.substring(0, MAX_SHELL_OUTPUT_FOR_HISTORY) +
              '\n... (truncated)'
            : output;

        try {
          await withTimeout(
            raceLongLived(
              entry.connection.extMethod(
                SERVE_CONTROL_EXT_METHODS.sessionShellHistory,
                { sessionId, command, output: historyOutput, exitCode },
              ),
              getTransportClosedReject(entry),
            ),
            initTimeoutMs,
            'sessionShellHistory',
          );
        } catch (err) {
          writeServeDebugLine(
            `shell history injection failed for session ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }

        return { exitCode, output, aborted };
      } catch (err) {
        entry.events.publish({
          type: 'user_shell_result',
          data: {
            sessionId,
            exitCode: null,
            signal: null,
            aborted: false,
            error: err instanceof Error ? err.message : String(err),
            _meta: { serverTimestamp: Date.now() },
          },
          ...(originatorClientId ? { originatorClientId } : {}),
        });
        throw err;
      } finally {
        signal?.removeEventListener('abort', onSignalAbort);
      }
    },

    async getMessageGroups(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      await entry.rewindTail;
      return requestSessionStatus(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionMessageGroups,
      );
    },

    // 【補足】deleteMessageGroups: 会話履歴からメッセージグループを削除する。成功後はリプレイとジャーナルをリセットし、
    // 再読み込みするクライアントに正式なトランスクリプトを取り直させる。
    async deleteMessageGroups(sessionId, req, context) {
      const entry = byId.get(sessionId);
      if (!entry || isClosingOrAuthorizingClose(entry))
        throw new SessionNotFoundError(sessionId);
      const info = channelInfoForEntry(entry);
      if (!info || info.harness.isDying)
        throw new SessionNotFoundError(sessionId);
      const originatorClientId = resolveTrustedClientId(
        entry,
        context?.clientId,
      );
      assertSessionResetNotPending(sessionId);
      if (
        entry.pendingPromptCount > 0 ||
        entry.promptActive ||
        entry.backgroundTurn
      ) {
        throw new SessionBusyError(
          sessionId,
          'Cannot delete messages while a prompt is running',
        );
      }
      const result = entry.promptQueue.then(async () => {
        if (entry.closing) throw new SessionNotFoundError(sessionId);
        let response: { deletedGroupIds: string[]; deletedPromptIds: string[] };
        let contextError: unknown;
        try {
          response = (await raceLongLived(
            entry.connection.extMethod(
              SERVE_CONTROL_EXT_METHODS.sessionMessagesDelete,
              { sessionId, ...req },
            ),
            getTransportClosedReject(entry),
          )) as typeof response;
        } catch (error) {
          const data = (
            error as {
              data?: {
                errorKind?: string;
                deletedGroupIds?: string[];
                deletedPromptIds?: string[];
              };
            }
          ).data;
          if (data?.errorKind !== 'message_deletion_context_unavailable')
            throw error;
          contextError = error;
          response = {
            deletedGroupIds: data.deletedGroupIds ?? [],
            deletedPromptIds: data.deletedPromptIds ?? [],
          };
        }
        entry.terminalTurnStatuses.clear();
        entry.enrichedTerminalPromptIds.clear();
        entry.rewindGeneration += 1;
        entry.turnErrorEvent = undefined;
        // Clear both reconnect replay and compacted content before publishing
        // invalidation. Reloading clients fetch the authoritative transcript.
        // 日本語: 無効化を発行する前に、再接続用リプレイと圧縮済みの内容の両方をクリアする。再読み込みするクライアントは正式なトランスクリプトを取得する。
        entry.events.resetReplay();
        const replayStartEventId = entry.events.lastEventId;
        try {
          const replay = (await raceLongLived(
            entry.connection.extMethod('qwen/session/loadUpdates', {
              sessionId,
            }),
            getTransportClosedReject(entry),
          )) as {
            updates?: SessionUpdate[];
            partial?: boolean;
            replayError?: string;
          };
          if (entry.events.lastEventId !== replayStartEventId)
            throw new Error(
              'Session changed while rebuilding deleted-message replay',
            );
          await info.client.seedSessionUpdates(entry, replay.updates ?? [], {
            ingestArtifacts: false,
          });
          entry.restoreReplayPartial =
            replay.partial === true ? true : undefined;
          entry.restoreReplayError = replay.replayError;
        } catch (error) {
          entry.restoreReplayPartial = true;
          entry.restoreReplayError = extractErrorMessage(error);
        }
        entry.restoreHistoryHasMore = undefined;
        entry.restoreHistoryAnchorRecordId = undefined;
        entry.events.publish({
          type: 'session_messages_deleted',
          data: { sessionId, ...response },
          ...(originatorClientId ? { originatorClientId } : {}),
        });
        if (contextError) throw contextError;
        return response;
      });
      const settled = result.then(
        () => undefined,
        () => undefined,
      );
      entry.promptQueue = settled;
      entry.rewindTail = settled;
      return result;
    },

    async getRewindSnapshots(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      // Answer after any rewind admitted before this call has run: a caller
      // asking whether a rewind landed must not be told the turn is still
      // there while the bridge is holding that very rewind in its queue.
      // 日本語: この呼び出しより前に受理された巻き戻しが実行された後で答える: 巻き戻しが反映されたかを尋ねる呼び出し元に、ブリッジがまさにその
      // 巻き戻しをキューに保持している間に「ターンはまだある」と答えてはならない。
      await entry.rewindTail;
      return requestSessionStatus(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots,
      );
    },

    // 【補足】rewindSession: 会話を指定ターンまで巻き戻す（履歴の切り詰め + ファイルの復元）。プロンプトキューに連結して直列化し、
    // 成功したら rewindGeneration を進め、オーバーレイを消し、リプレイを再シードする。
    async rewindSession(sessionId, req, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      if (isClosingOrAuthorizingClose(entry)) {
        throw new SessionNotFoundError(
          sessionId,
          'The session is closing; retry after close completes',
          'session_closing',
        );
      }
      const info = channelInfoForEntry(entry);
      if (!info || info.harness.isDying)
        throw new SessionNotFoundError(sessionId);
      const originatorClientId = resolveTrustedClientId(
        entry,
        context?.clientId,
      );

      // A rewind restores files relative to the session cwd, so it writes into
      // the checkout the transfer is moving — and it is admitted precisely in
      // the idle state the transfer requires, setting none of the flags the
      // barrier or the route's re-check reads.
      // 日本語: 巻き戻しはセッションの cwd 相対でファイルを復元するので、移譲中のチェックアウトに書き込む — しかも移譲が必要とするアイドル状態で
      // 正確に受理され、障壁やルートの再確認が読むフラグを何も立てない。
      assertSessionResetNotPending(sessionId);

      // Admission-time check: a rewind queued behind an active prompt runs
      // after the prompt's `finally` clears the busy flags, and client-side
      // timeouts cannot cancel queued work — the rewind would truncate
      // history after the caller was told it failed. The agent-side
      // `isTurnIdle()` guard never fires because the queue guarantees the turn
      // is over before the rewind reaches the agent. Reject synchronously,
      // matching branchSession and launchSessionForkAgent.
      // 日本語
      // 受付時点のチェック: アクティブなプロンプトの後ろでキュー待ちになった巻き戻しは、プロンプトの `finally` がビジーフラグをクリアした後に
      // 実行され、クライアント側のタイムアウトではキュー待ちの作業をキャンセルできない — 呼び出し元に失敗と伝えた後で履歴を切り詰めてしまう。
      // キューがエージェントに届く前にターンの終了を保証するので、エージェント側の `isTurnIdle()` ガードは決して発火しない。
      // branchSession や launchSessionForkAgent と同じく同期的に拒否する。
      if (
        entry.pendingPromptCount > 0 ||
        entry.promptActive ||
        !!entry.backgroundTurn
      ) {
        throw new SessionBusyError(
          sessionId,
          'Cannot rewind while a prompt is running',
        );
      }

      const rewindResult = entry.promptQueue.then(async () => {
        if (entry.closing) {
          throw new SessionNotFoundError(sessionId, 'The session is closing');
        }
        const directory = await requestSessionStatus<{
          snapshots: Array<{ promptId: string; daemonPromptId?: string }>;
        }>(sessionId, SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots);
        const snapshots = Array.isArray(directory.snapshots)
          ? directory.snapshots
          : [];
        const targets = snapshots.filter(
          (snapshot) => snapshot.promptId === req.promptId,
        );
        const daemonPromptId = targets[0]?.daemonPromptId;
        const snapshot = entry.events.snapshotReplay('full');
        if (
          targets.length !== 1 ||
          !daemonPromptId ||
          snapshots.filter(
            (candidate) => candidate.daemonPromptId === daemonPromptId,
          ).length !== 1 ||
          !snapshot ||
          snapshot.degraded ||
          entry.restoreReplayPartial ||
          entry.restoreReplayError
        ) {
          throw new InvalidRewindTargetError(
            sessionId,
            'Cannot prove the surviving transcript; reload the session before retrying rewind',
          );
        }
        let replay = [...snapshot.compactedTurns, ...snapshot.liveJournal];
        if (entry.restoreHistoryHasMore) {
          const lastEventId = entry.events.lastEventId;
          const eventEpoch = entry.events.epoch;
          const seenCursors = new Set<string>();
          let cursor: string | undefined;
          let replayBytes = 0;
          let emptyPages = 0;
          replay = [];
          do {
            const page = await requestSessionTranscriptPage({
              sessionId,
              ...(cursor !== undefined ? { cursor } : {}),
              limit: SESSION_TRANSCRIPT_MAX_LIMIT,
            });
            if (
              page.v !== 1 ||
              page.sessionId !== sessionId ||
              !Array.isArray(page.events) ||
              typeof page.hasMore !== 'boolean' ||
              page.partial ||
              page.replayError !== undefined ||
              (page.hasMore &&
                (!page.nextCursor || seenCursors.has(page.nextCursor)))
            ) {
              throw new InvalidRewindTargetError(
                sessionId,
                'Cannot prove a complete persisted transcript for rewind',
              );
            }
            const pageReplay = page.events.map((event) => {
              if (
                event.type !== 'session_update' ||
                !isRecord(event.data) ||
                isRecord(event.data['update'])
              )
                return event;
              return { ...event, data: { sessionId, update: event.data } };
            });
            // Reserve the IDs and timestamps assigned when replay is reseeded. （訳: リプレイ再シード時に割り当てられる ID とタイムスタンプの分を確保しておく）
            replayBytes += Buffer.byteLength(
              JSON.stringify(
                pageReplay.map((event) => ({
                  ...event,
                  id: Number.MAX_SAFE_INTEGER,
                  _meta: {
                    ...event._meta,
                    serverTimestamp: Number.MAX_SAFE_INTEGER,
                  },
                })),
              ),
              'utf8',
            );
            if (
              replayBytes > compactedReplayMaxBytes ||
              (page.events.length === 0 &&
                ++emptyPages >= MAX_EMPTY_TRANSCRIPT_PAGES)
            ) {
              throw new InvalidRewindTargetError(
                sessionId,
                'Persisted rewind replay exceeds the bounded replay budget',
              );
            }
            replay.push(...pageReplay);
            cursor = page.hasMore ? page.nextCursor : undefined;
            if (cursor !== undefined) seenCursors.add(cursor);
          } while (cursor !== undefined);
          if (
            entry.events.lastEventId !== lastEventId ||
            entry.events.epoch !== eventEpoch
          ) {
            throw new InvalidRewindTargetError(
              sessionId,
              'Session changed while recovering the rewind transcript; retry rewind',
            );
          }
        }
        const boundaries: number[] = [];
        let previousTargetChunk = false;
        for (const [index, event] of replay.entries()) {
          if (event.type === 'history_truncated') {
            throw new InvalidRewindTargetError(
              sessionId,
              'Cannot rewind from an incomplete transcript replay',
            );
          }
          const data = isRecord(event.data) ? event.data : undefined;
          const update = isRecord(data?.['update'])
            ? data['update']
            : undefined;
          const meta = isRecord(update?.['_meta'])
            ? update['_meta']
            : undefined;
          const isOrdinaryUserChunk =
            event.type === 'session_update' &&
            update?.['sessionUpdate'] === 'user_message_chunk' &&
            meta?.['source'] !== 'background_notification' &&
            meta?.['source'] !== 'mid_turn_message_injected' &&
            meta?.['backgroundTurn'] === undefined;
          const isTargetChunk =
            isOrdinaryUserChunk &&
            (event.promptId ?? meta?.['promptId']) === daemonPromptId;
          if (isTargetChunk && !previousTargetChunk) boundaries.push(index);
          if (
            isOrdinaryUserChunk ||
            event.type === 'turn_complete' ||
            event.type === 'turn_error' ||
            (event.type === 'session_update' &&
              update?.['sessionUpdate'] !== 'user_message_chunk')
          ) {
            previousTargetChunk = isTargetChunk;
          }
        }
        if (boundaries.length !== 1) {
          throw new InvalidRewindTargetError(
            sessionId,
            'Rewind target does not uniquely match the cached transcript',
          );
        }
        const prefix = replay.slice(0, boundaries[0]);
        let response: Record<string, unknown>;
        try {
          // ACP cannot cancel a rewind after dispatch. Keep the queue until
          // its real outcome is known so a caller never sees a timeout
          // followed by an unobserved history truncation + file restores —
          // same hazard the branch path documents.
          // 日本語: ACP は送出後の巻き戻しをキャンセルできない。実際の結果が分かるまでキューを保持し、呼び出し元がタイムアウトの後に観測されない
          // 履歴の切り詰め + ファイル復元を見ることが無いようにする — 分岐経路が記している危険と同じ。
          response = (await raceLongLived(
            entry.connection.extMethod(
              SERVE_CONTROL_EXT_METHODS.sessionRewind,
              {
                sessionId,
                promptId: req.promptId,
                rewindFiles: req.rewindFiles !== false,
              },
            ),
            getTransportClosedReject(entry),
          )) as Record<string, unknown>;
        } catch (err) {
          const data = (err as { data?: unknown })?.data;
          if (data && typeof data === 'object' && 'errorKind' in data) {
            const kind = (data as { errorKind: string }).errorKind;
            const msg =
              (err as { message?: string })?.message ?? 'Rewind failed';
            if (kind === 'session_busy') {
              throw new SessionBusyError(sessionId, msg);
            }
            if (kind === 'invalid_rewind_target') {
              throw new InvalidRewindTargetError(sessionId, msg);
            }
          }
          throw err;
        }

        entry.events.resetReplay();
        const survivingReplay = entry.events.seedReplayEvents(
          prefix.map(({ id: _id, v: _v, ...event }) => event),
        );
        entry.restoreReplayPartial = undefined;
        entry.restoreReplayError = undefined;
        entry.restoreHistoryHasMore = undefined;
        entry.restoreHistoryAnchorRecordId = undefined;
        entry.terminalTurnStatuses.clear();
        entry.enrichedTerminalPromptIds.clear();
        entry.rewindGeneration += 1;

        const targetTurnIndex = (response['targetTurnIndex'] as number) ?? 0;
        const filesChanged = (response['filesChanged'] as string[]) ?? [];
        const filesFailed = (response['filesFailed'] as string[]) ?? [];
        const artifactSnapshot = restoredArtifactSnapshotFromState(
          response as BridgeSessionState,
        );
        const artifactSnapshotUnavailable = artifactSnapshotUnavailableReason(
          response as BridgeSessionState,
        );
        const beforeArtifacts = (await entry.artifacts.list()).artifacts;
        const shouldRestoreArtifactSnapshot =
          artifactSnapshot !== undefined &&
          artifactSnapshotUnavailable === undefined;
        // Rewind restores into a live entry across awaits; mark the
        // session pending so summaries withhold the partial count (the
        // same marker the load path uses) instead of publishing it.
        // 日本語: 巻き戻しは await をまたいでライブエントリへ復元するので、セッションを保留としてマークし、要約が部分的な件数を発行せずに
        // 保留する（ロード経路と同じマーカー）ようにする。
        const rewindChannel = channelInfoForEntry(entry);
        rewindChannel?.pendingRestoreIds.add(entry.sessionId);
        let artifactRestoreWarnings: string[];
        try {
          artifactRestoreWarnings =
            artifactSnapshotUnavailable !== undefined
              ? [
                  `artifact snapshot rebuild unavailable during rewind: ${artifactSnapshotUnavailable}`,
                ]
              : shouldRestoreArtifactSnapshot
                ? await entry.artifacts.restore(artifactSnapshot, {
                    preserveLiveEphemeral: true,
                  })
                : [];
        } finally {
          rewindChannel?.pendingRestoreIds.delete(entry.sessionId);
        }
        const artifactRestoreFailed =
          entry.artifacts.consumeLegacyOnlyRestore() ||
          artifactRestoreWarnings.some(isArtifactRestoreFailureWarning);
        const shouldRecordArtifactSnapshot =
          shouldRestoreArtifactSnapshot && !artifactRestoreFailed;
        const artifactSnapshotWarnings = shouldRecordArtifactSnapshot
          ? await entry.artifacts.recordSnapshot()
          : [];
        const artifactWarnings = [
          ...artifactRestoreWarnings,
          ...artifactSnapshotWarnings,
        ];
        for (const warning of artifactRestoreWarnings) {
          writeStderrLine(
            `[artifacts] session=${entry.sessionId} action=rewind_restore_warning warning=${JSON.stringify(
              warning,
            )}`,
          );
        }
        for (const warning of artifactSnapshotWarnings) {
          writeStderrLine(
            `[artifacts] session=${entry.sessionId} action=rewind_snapshot_warning warning=${JSON.stringify(
              warning,
            )}`,
          );
        }
        const afterArtifacts = (await entry.artifacts.list()).artifacts;
        publishArtifactChanges(
          entry,
          artifactReseedChanges(beforeArtifacts, afterArtifacts),
          originatorClientId,
        );
        try {
          entry.events.publish({
            type: 'session_rewound',
            data: {
              sessionId,
              promptId: req.promptId,
              targetTurnIndex,
              replay: survivingReplay,
              ...(daemonPromptId ? { daemonPromptId } : {}),
              filesChanged,
              filesFailed,
              ...(artifactWarnings.length > 0
                ? { warnings: artifactWarnings }
                : {}),
            },
            ...(originatorClientId ? { originatorClientId } : {}),
          });
        } catch {
          /* bus closed （訳: バスは閉じている） */
        }

        return {
          rewound: filesFailed.length === 0,
          targetTurnIndex,
          filesChanged,
          filesFailed,
          ...(artifactWarnings.length > 0
            ? { warnings: artifactWarnings }
            : {}),
        };
      });
      const rewindSettled = rewindResult.then(
        () => undefined,
        () => undefined,
      );
      entry.promptQueue = rewindSettled;
      entry.rewindTail = rewindSettled;
      return rewindResult;
    },

    // 【補足】manageMcpServer / addRuntimeMcpServer / removeRuntimeMcpServer: ワークスペースの MCP（Model Context Protocol）サーバーの
    // 有効化・再起動・実行時追加/削除を、ライブの ACP の子へ拡張メソッドで依頼し、成功時に mcp_server_* イベントをブロードキャストする。
    async manageMcpServer(serverName, action, originatorClientId) {
      let releaseAuthentication =
        action === 'authenticate'
          ? opts.acquireMcpAuthentication?.(boundWorkspace, serverName)
          : undefined;
      if (
        action === 'authenticate' &&
        opts.acquireMcpAuthentication &&
        !releaseAuthentication
      ) {
        throw new McpAuthenticationInProgressError();
      }
      try {
        return await withEnsuredWorkspaceControl(async (info) => {
          if (releaseAuthentication) {
            info.workspaceMcpAuthenticationReleases.set(
              serverName,
              releaseAuthentication,
            );
            releaseAuthentication = undefined;
          }
          const timeout =
            action === 'authenticate'
              ? MCP_OAUTH_TIMEOUT_MS
              : MCP_RESTART_TIMEOUT_MS;
          let response: {
            serverName: string;
            action:
              | 'approve'
              | 'enable'
              | 'disable'
              | 'authenticate'
              | 'clear-auth';
            ok: true;
            changed?: boolean;
            messages?: string[];
            authUrl?: string;
            pending?: boolean;
          };
          try {
            response = (await raceLongLived(
              withTimeout(
                info.connection.extMethod(
                  SERVE_CONTROL_EXT_METHODS.workspaceMcpManage,
                  { serverName, action, originatorClientId },
                ),
                timeout,
                SERVE_CONTROL_EXT_METHODS.workspaceMcpManage,
              ),
              getChannelClosedReject(info),
            )) as typeof response;
          } catch (error) {
            if (
              action === 'authenticate' &&
              !(error instanceof BridgeTimeoutError) &&
              !(error instanceof BridgeChannelClosedError)
            ) {
              info.workspaceMcpAuthenticationReleases.get(serverName)?.();
              info.workspaceMcpAuthenticationReleases.delete(serverName);
            }
            throw error;
          }
          if (action === 'authenticate' && response.pending) {
            info.workspaceMcpAuthenticationServerNames.add(serverName);
            const previousTimer =
              info.workspaceMcpAuthenticationTimers.get(serverName);
            if (previousTimer) clearTimeout(previousTimer);
            const timer = setTimeout(() => {
              void expireWorkspaceMcpAuthentication(info, serverName, timer);
            }, MCP_OAUTH_TIMEOUT_MS);
            timer.unref();
            info.workspaceMcpAuthenticationTimers.set(serverName, timer);
          } else if (action === 'authenticate') {
            info.workspaceMcpAuthenticationReleases.get(serverName)?.();
            info.workspaceMcpAuthenticationReleases.delete(serverName);
          }
          invalidateWorkspaceMcpDetailCache(serverName);
          await requestWorkspaceStatus<ServeWorkspaceMcpStatus>(
            SERVE_STATUS_EXT_METHODS.workspaceMcp,
            () => {
              throw new BridgeChannelClosedError(
                'workspace MCP management status refresh',
              );
            },
            {},
            new Set([serverName]),
          );
          broadcastWorkspaceEvent({
            type: 'mcp_server_changed',
            data: {
              serverName: response.serverName,
              action: response.action,
              originatorClientId,
            },
            ...(originatorClientId ? { originatorClientId } : {}),
          });
          return response;
        });
      } finally {
        releaseAuthentication?.();
      }
    },

    async initializeWorkspaceMcp() {
      return await withEnsuredWorkspaceControl(async (info) => {
        info.workspaceMcpDiscoveryRequested = true;
        const result = (await raceLongLived(
          withTimeout(
            info.connection.extMethod(
              SERVE_CONTROL_EXT_METHODS.workspaceMcpInitialize,
              { cwd: boundWorkspace },
            ),
            initTimeoutMs,
            SERVE_CONTROL_EXT_METHODS.workspaceMcpInitialize,
          ),
          getChannelClosedReject(info),
        )) as { accepted: boolean };
        if (result.accepted) {
          beginWorkspaceMcpDiscovery(info);
        }
        return result;
      });
    },

    async reloadWorkspaceMcp(options) {
      return await withEnsuredWorkspaceControl(async (info) => {
        info.workspaceMcpDiscoveryRequested = true;
        const result = (await raceLongLived(
          withTimeout(
            info.connection.extMethod(
              SERVE_CONTROL_EXT_METHODS.workspaceMcpReload,
              { cwd: boundWorkspace, ...options },
            ),
            initTimeoutMs,
            SERVE_CONTROL_EXT_METHODS.workspaceMcpReload,
          ),
          getChannelClosedReject(info),
        )) as { accepted: boolean };
        if (result.accepted) {
          beginWorkspaceMcpDiscovery(info);
        }
        return result;
      });
    },

    async generateWorkspaceAgent(description, _originatorClientId) {
      const info = liveChannelInfo();
      if (!info) {
        throw new SessionNotFoundError('agents:generate');
      }
      return await harness.withWorkspaceControl(
        info.harness,
        async () =>
          (await raceLongLived(
            withTimeout(
              info.connection.extMethod(
                SERVE_CONTROL_EXT_METHODS.workspaceAgentGenerate,
                { description },
              ),
              MCP_RESTART_TIMEOUT_MS,
              SERVE_CONTROL_EXT_METHODS.workspaceAgentGenerate,
            ),
            getChannelClosedReject(info),
          )) as {
            name: string;
            description: string;
            systemPrompt: string;
          },
      );
    },

    generateWorkspaceContent(prompt, signal, _originatorClientId) {
      const requestId = randomUUID();
      const queue =
        new GenerationStreamQueue<BridgeWorkspaceGenerationStreamEvent>(
          GENERATION_STREAM_QUEUE_CAPACITY,
        );
      const request = {
        connection: undefined as ClientSideConnection | undefined,
        queue,
        settled: false,
      };

      const cancel = () => {
        if (request.settled) return;
        request.settled = true;
        workspaceGenerationRequests.delete(requestId);
        queue.close();
        void request.connection
          ?.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceGenerationCancel, {
            requestId,
          })
          .catch(() => undefined);
      };
      signal.addEventListener('abort', cancel, { once: true });

      if (signal.aborted) {
        cancel();
        return queue;
      }

      harness.reserveRuntimeOperation();
      void (async () => {
        try {
          const channelInfo = getChannelInfo(await harness.ensure());
          request.connection = channelInfo.connection;
          await harness.withWorkspaceControl(channelInfo.harness, async () => {
            if (request.settled) return;
            workspaceGenerationRequests.set(requestId, request);
            const raw = await raceLongLived(
              withTimeout(
                channelInfo.connection.extMethod(
                  SERVE_CONTROL_EXT_METHODS.workspaceGenerationStart,
                  {
                    requestId,
                    prompt,
                    purpose: 'text',
                  },
                ),
                SESSION_GENERATION_TIMEOUT_MS,
                SERVE_CONTROL_EXT_METHODS.workspaceGenerationStart,
              ),
              getChannelClosedReject(channelInfo),
            );
            if (request.settled) return;
            const response = raw as Record<string, unknown>;
            const model = response['model'];
            const modelSource = response['modelSource'];
            if (
              typeof model !== 'string' ||
              (modelSource !== 'fast' && modelSource !== 'main')
            ) {
              throw new Error('Malformed workspace generation completion');
            }
            const accepted = queue.push({
              type: 'done',
              requestId,
              model,
              modelSource,
              ...(typeof response['inputTokens'] === 'number'
                ? { inputTokens: response['inputTokens'] }
                : {}),
              ...(typeof response['outputTokens'] === 'number'
                ? { outputTokens: response['outputTokens'] }
                : {}),
            });
            if (accepted) queue.close();
            else queue.fail(new Error('Generation stream consumer too slow'));
          });
        } catch (error: unknown) {
          if (!request.settled) queue.fail(error);
        } finally {
          request.settled = true;
          signal.removeEventListener('abort', cancel);
          workspaceGenerationRequests.delete(requestId);
          await harness.releaseRuntimeOperationReservation(
            'workspace generation',
          );
        }
      })().catch(() => undefined);

      return queue;
    },

    hasRuntimeMcpServers: () => {
      // The servers live only in the child that recorded them. A replaced or
      // retired channel no longer holds any, so a stale set must not keep
      // every later session on Legacy.
      // 日本語: サーバーはそれを記録した子の中にしか存在しない。置き換えられた、または退役したチャネルはもう何も保持していないので、
      // 古い集合のせいで以後のすべてのセッションを Legacy に留めてはならない。
      if (
        runtimeMcpServerNames.size > 0 &&
        liveChannelInfo()?.id !== runtimeMcpServerChannelId
      ) {
        runtimeMcpServerNames.clear();
        runtimeMcpServerChannelId = undefined;
      }
      return runtimeMcpServerNames.size > 0;
    },

    async addRuntimeMcpServer(name, config, originatorClientId) {
      // Round-trip the runtime-add ext-method through the
      // live ACP child and broadcast an `mcp_server_added` event on
      // success. Soft-refuse (`budget_warning_only`) returns the skip
      // shape without emitting — the caller (HTTP route) decides how to
      // surface the skip to the SDK consumer.
      // 日本語: 実行時追加の拡張メソッドをライブの ACP の子と往復させ、成功したら `mcp_server_added` イベントをブロードキャストする。
      // ソフトな拒否（`budget_warning_only`）は発行せずにスキップの形を返す — 呼び出し元（HTTP ルート）がそのスキップを SDK 利用者にどう見せるかを決める。
      const info = liveChannelInfo();
      if (!info) {
        throw Object.assign(
          new Error(`No live ACP channel for runtime MCP add: ${name}`),
          { data: { errorKind: 'acp_channel_unavailable' } },
        );
      }
      type AddOk = {
        name: string;
        transport: 'stdio' | 'sse' | 'http' | 'tcp' | 'sdk';
        replaced: boolean;
        shadowedSettings: boolean;
        toolCount: number;
        originatorClientId: string;
      };
      type AddSkip = {
        name: string;
        skipped: true;
        reason: 'budget_warning_only' | 'runtime_name_conflict';
      };
      return await harness.withWorkspaceControl(info.harness, async () => {
        const response = (await raceLongLived(
          withTimeout(
            info.connection.extMethod(
              SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd,
              { name, config, originatorClientId },
            ),
            MCP_RESTART_SERVER_DEADLINE_MS,
            SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd,
          ),
          getChannelClosedReject(info),
        )) as AddOk | AddSkip;
        const addSkipped = (response as { skipped?: boolean }).skipped === true;
        if (!addSkipped) {
          const ok = response as AddOk;
          // Names recorded on a replaced child are gone with it; do not let
          // a later add on the new child inherit them.
          // 日本語: 置き換えられた子に記録された名前はそれと共に消えた。新しい子での後の追加にそれらを引き継がせない。
          if (runtimeMcpServerChannelId !== info.id) {
            runtimeMcpServerNames.clear();
            runtimeMcpServerChannelId = info.id;
          }
          runtimeMcpServerNames.add(ok.name);
          broadcastWorkspaceEvent({
            type: 'mcp_server_added',
            data: {
              name: ok.name,
              transport: ok.transport,
              replaced: ok.replaced,
              shadowedSettings: ok.shadowedSettings,
              toolCount: ok.toolCount,
              originatorClientId: ok.originatorClientId,
            },
            ...(originatorClientId ? { originatorClientId } : {}),
          });
        }
        return response;
      });
    },

    async removeRuntimeMcpServer(name, originatorClientId) {
      // Round-trip the runtime-remove ext-method through
      // the live ACP child and broadcast `mcp_server_removed` on success.
      // Idempotent skip (`not_present`) returns without emitting.
      // 日本語: 実行時削除の拡張メソッドをライブの ACP の子と往復させ、成功したら `mcp_server_removed` をブロードキャストする。
      // 冪等なスキップ（`not_present`）は発行せずに返る。
      const info = liveChannelInfo();
      if (!info) {
        throw Object.assign(
          new Error(`No live ACP channel for runtime MCP remove: ${name}`),
          { data: { errorKind: 'acp_channel_unavailable' } },
        );
      }
      type RemoveOk = {
        name: string;
        removed: true;
        wasShadowingSettings: boolean;
        originatorClientId: string;
      };
      type RemoveSkip = { name: string; skipped: true; reason: 'not_present' };
      return await harness.withWorkspaceControl(info.harness, async () => {
        const response = (await raceLongLived(
          withTimeout(
            info.connection.extMethod(
              SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove,
              { name, originatorClientId },
            ),
            MCP_RESTART_SERVER_DEADLINE_MS,
            SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove,
          ),
          getChannelClosedReject(info),
        )) as RemoveOk | RemoveSkip;
        const removeSkipped =
          (response as { skipped?: boolean }).skipped === true;
        if (!removeSkipped) {
          const ok = response as RemoveOk;
          runtimeMcpServerNames.delete(ok.name);
          if (runtimeMcpServerNames.size === 0) {
            runtimeMcpServerChannelId = undefined;
          }
          broadcastWorkspaceEvent({
            type: 'mcp_server_removed',
            data: {
              name: ok.name,
              wasShadowingSettings: ok.wasShadowingSettings,
              originatorClientId: ok.originatorClientId,
            },
            ...(originatorClientId ? { originatorClientId } : {}),
          });
        }
        return response;
      });
    },

    async addSessionRuntimeMcpServer(
      sessionId,
      name,
      config,
      originatorClientId,
    ) {
      return requestSessionStatus<RuntimeMcpServerAddResult>(
        sessionId,
        SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd,
        { name, config, originatorClientId },
        MCP_RESTART_SERVER_DEADLINE_MS,
      );
    },

    async removeSessionRuntimeMcpServer(sessionId, name, originatorClientId) {
      return requestSessionStatus<RuntimeMcpServerRemoveResult>(
        sessionId,
        SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove,
        { name, originatorClientId },
        MCP_RESTART_SERVER_DEADLINE_MS,
      );
    },

    // 【補足】killSession: セッションの強制終了。closeSession と違い、子のクローズ拒否以外では即座に byId から除去し、session_died を
    // 発行してバスを閉じる。そのチャネルに他のセッションも進行中の復元も無ければ、チャネル（子プロセス）も回収する。
    // requireZeroAttaches は server.ts の切断回収処理が使うオプション（他のクライアントがアタッチ済みなら kill しない）。
    async killSession(sessionId, opts) {
      const entry = byId.get(sessionId);
      if (!entry) return false;
      // BQ9tV race guard: skip the reap if any other client already
      // attached to this entry. The disconnect-reaper in server.ts
      // sets `requireZeroAttaches: true` because it only wants to
      // reap when the spawn-owner that disconnected truly was the
      // sole client. Counter increment + this check both run
      // synchronously, so no microtask boundary lets a race slip
      // through.
      // BkwQP: when bailing because of an attach, set the tombstone
      // so a later `detachClient` (that brings attachCount back to
      // 0) can complete the deferred reap. Without this, both
      // spawn-owner-and-attach disconnecting leaves the session
      // orphaned forever (spawn owner's reap bails here, attach's
      // detach does nothing structural).
      // 日本語
      // BQ9tV 競合ガード: 他のクライアントがすでにこのエントリにアタッチしていれば回収をスキップする。server.ts の切断回収処理は、切断した起動元が
      // 本当に唯一のクライアントだった場合だけ回収したいので `requireZeroAttaches: true` を設定する。カウンターの加算とこのチェックはどちらも
      // 同期的に実行されるので、マイクロタスク境界から競合がすり抜けることは無い。
      // BkwQP: アタッチのせいで中止するときは墓標を立て、後で `detachClient`（attachCount を 0 に戻す）が延期された回収を完了できるようにする。
      // これが無いと、起動元とアタッチ者の両方が切断した場合にセッションが永遠に孤立する（起動元の回収はここで中止し、アタッチ者の切り離しは
      // 構造的には何もしない）。
      if (opts?.requireZeroAttaches && entry.attachCount > 0) {
        entry.spawnOwnerWantedKill = true;
        return false;
      }
      // Record the intent exactly like the bail above: the stop owns
      // teardown for now, but if it ends incomplete and this session
      // survives, the tombstone lets the next detach/settle complete the
      // deferred reap.
      // 日本語: 上の中止とまったく同じように意図を記録する: 当面は停止処理が破棄を所有するが、停止が不完全に終わってこのセッションが
      // 生き残った場合、墓標によって次の切り離し/決着で延期された回収を完了できる。
      if (runtimeStop) {
        entry.spawnOwnerWantedKill = true;
        return false;
      }
      if (entry.closing) {
        const closingChannel = channelInfoForEntry(entry);
        if (!closingChannel) return false;
        await harness.killChannelWithLog(
          closingChannel.harness,
          `force kill closing session ${JSON.stringify(sessionId)}`,
        );
        await entry.attachments.close().catch((releaseError) => {
          writeStderrLine(
            `qwen serve: failed to close attachments for killed session ${JSON.stringify(sessionId)}: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`,
          );
        });
        return true;
      }
      entry.closing = true;
      // DAEMON-005: remember the deferred-close stamp before clearing it. If the
      // child refuses the kill, the session is still alive and may need the
      // grace window again once the prompt settles and no subscriber remains.
      // 日本語: DAEMON-005: クリアする前に延期クローズの記録を覚えておく。子が kill を拒否した場合、セッションはまだ生きており、
      // プロンプトが決着して購読者がいなくなったら再び猶予期間が必要になるかもしれない。
      const deferredCloseStamp = entry.promptSettledAt;
      clearPromptSettledClose(entry);
      const ci = channelInfoForEntry(entry);
      if (!ci) {
        writeStderrLine(
          `qwen serve: killSession channelInfoForEntry returned undefined ` +
            `for session ${JSON.stringify(sessionId)} — channel cleanup skipped (entry's channel already torn down)`,
        );
      }
      // Resolve permission waits before asking the agent to drain active turns;
      // otherwise a turn blocked in requestPermission can deadlock kill.
      // 日本語: エージェントにアクティブなターンの排出を依頼する前に権限待ちを解決する。さもないと requestPermission でブロックされたターンが kill をデッドロックさせうる。
      permissionMediator.forgetSession(sessionId);
      entry.pendingPermissionIds.clear();
      entry.pendingInteractions.clear();
      try {
        await notifyAgentSessionClose(entry, ci, 'killSession', {
          throwOnFailure: true,
          timeoutMs: initTimeoutMs,
        });
      } catch (error) {
        // A definitive refusal means the child is alive and kept the session:
        // it already holds its own close gate (a cd or restore in progress —
        // child-side state the daemon cannot see). Escalating that to a
        // channel kill would take every sibling session down for a close
        // that is already proceeding. Leave the kill pending instead; the
        // deferred tombstone completes it on the next settle event.
        // 日本語
        // 確定的な拒否は、子が生きていてセッションを保持したことを意味する: 子はすでに自身のクローズゲートを保持している（cd や復元が進行中 —
        // デーモンからは見えない子側の状態）。それをチャネルの kill に格上げすると、すでに進行中のクローズのために兄弟セッションをすべて
        // 巻き込んでしまう。代わりに kill を保留のままにし、延期された墓標が次の決着イベントでそれを完了する。
        if (isDefinitiveAcpRequestError(error)) {
          entry.closing = false;
          // DAEMON-005: the child refused the kill and the session remains live.
          // Restore the prompt-settled grace stamp so the grace window continues
          // to hold the session open and a reconnecting poll-based client can
          // still cancel the deferred close. Do not re-arm the timer here: the
          // deferred-close path would just call killSession again and be
          // refused again. The idle reaper closes the session once the grace
          // window expires.
          // 日本語
          // DAEMON-005: 子が kill を拒否し、セッションは生きたまま。プロンプト決着後の猶予の記録を元に戻し、猶予期間が引き続きセッションを
          // 開いたままにし、再接続するポーリング型クライアントが延期クローズを取り消せるようにする。ここでタイマーは再設定しない: 延期クローズの
          // 経路は killSession を再び呼んで、また拒否されるだけ。猶予期間が切れたらアイドル回収処理がセッションを閉じる。
          if (deferredCloseStamp !== null) {
            entry.promptSettledAt = deferredCloseStamp;
          }
          return false;
        }
        if (ci) {
          await harness.killChannelWithLog(
            ci.harness,
            `force kill session ${JSON.stringify(sessionId)}`,
          );
          return true;
        }
        entry.closing = false;
        throw error;
      }
      if (entry.promptActive) {
        entry.promptActive = false;
        activePromptCounter--;
        touchActivity(entry);
      }
      // Remove from the state eagerly so concurrent `spawnOrAttach`
      // can't reattach to a session we're tearing down.
      // 日本語: 並行する `spawnOrAttach` が破棄中のセッションに再アタッチできないよう、状態から即座に取り除く。
      if (defaultEntry === entry) defaultEntry = undefined;
      byId.delete(sessionId);
      telemetry.metrics?.sessionLifecycle('die');
      emitSessionLifecycle({
        type: 'removed',
        sessionId,
        workspaceCwd: entry.workspaceCwd,
        reason: 'killed',
      });
      // Detach from the channel. The channel dies only when its LAST
      // session leaves — other sessions on the same channel keep
      // running.
      //
      // HAZARD: Same channel-overlap fix as in `closeSession` above.
      // `channelInfoForEntry(entry)` returns the entry's actual
      // channel rather than the module-scoped `channelInfo` (current
      // attach target), preventing the "kill operates on the freshly-
      // spawned channel B instead of the dying channel A" cascade
      // during the overlap window. The regression test is single-channel
      // smoke only and WILL NOT fail if this reverts to module-scoped
      // channelInfo. Keep `channelInfoForEntry(entry)` until a
      // deterministic overlap test lands.
      // 日本語
      // チャネルから切り離す。チャネルが死ぬのは最後のセッションが去ったときだけ — 同じチャネル上の他のセッションは動き続ける。
      //
      // 危険（HAZARD）: 上の `closeSession` と同じチャネル重なりの修正。`channelInfoForEntry(entry)` はモジュールスコープの `channelInfo`
      // （現在のアタッチ先）ではなくエントリの実際のチャネルを返し、重なり期間中に「kill が終了中のチャネル A ではなく新しく起動したチャネル B に
      // 作用する」連鎖を防ぐ。回帰テストは単一チャネルの疎通確認だけなので、これがモジュールスコープの channelInfo に戻っても失敗しない。
      // 決定的な重なりテストができるまで `channelInfoForEntry(entry)` を維持すること。
      if (ci && ci.channel === entry.channel) {
        ci.sessionIds.delete(sessionId);
      }
      // Tombstone the killed sessionId so any in-flight
      // `extNotification` from the (about-to-be-killed) child can't
      // seed the early-event buffer for a subsequent load/resume of
      // the same persisted id.
      // 日本語: kill した sessionId に墓標を付け、（これから kill される）子から送信中の `extNotification` が、同じ永続化 ID の後続の
      // load/resume 用の早期イベントバッファに入り込まないようにする。
      ci?.client.markSessionClosed(sessionId);
      // Publish `session_died` BEFORE closing the bus. After the eager
      // `byId.delete` above, the channel.exited handler's
      // `byId.get(...)` returns undefined so the automatic publish
      // at crash time wouldn't fire. SSE subscribers need this
      // terminal frame to know the session is gone.
      // DAEMON-002/005: pending prompts owe their formal terminal first.
      // 日本語
      // バスを閉じる「前に」`session_died` を発行する。上の即時の `byId.delete` の後では、channel.exited ハンドラーの `byId.get(...)` が
      // undefined を返すので、クラッシュ時の自動発行は起きない。SSE 購読者はセッションが消えたことを知るためにこの終端フレームを必要とする。
      // DAEMON-002/005: 保留中のプロンプトはまず正式な終端を出さなければならない。
      flushPromptTerminals(
        entry,
        'session_killed',
        'session killed before the prompt completed',
      );
      try {
        entry.events.publish({
          type: 'session_died',
          data: { sessionId, reason: 'killed' },
        });
      } catch {
        /* bus already closed （訳: バスはすでに閉じている） */
      }
      entry.events.close();
      await entry.attachments.close().catch((error) => {
        writeStderrLine(
          `qwen serve: failed to close attachments for killed session ${JSON.stringify(sessionId)}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      // Only kill the channel when no other sessions remain AND no
      // restore is in flight.
      // `pendingRestoreIds` covers in-flight `session/load` and
      // `session/resume` calls that haven't yet registered into
      // `sessionIds`. Killing the channel out from under them would
      // SIGTERM the restore mid-flight and 500 the caller for a
      // failure orthogonal to their request.
      // 日本語
      // 他のセッションが残っておらず、かつ復元が進行中でない場合だけチャネルを kill する。`pendingRestoreIds` は、まだ `sessionIds` に
      // 登録されていない進行中の `session/load` と `session/resume` 呼び出しをカバーする。その足元でチャネルを kill すると、復元の途中で
      // SIGTERM を送り、呼び出し元の要求と無関係な失敗で 500 を返してしまう。
      if (ci) {
        await harness.reapPendingEmptyChannel(ci.harness);
        if (!ci.harness.isDying) {
          await harness.startIdleTimer(
            ci.harness,
            `killSession "${sessionId}"`,
          );
        }
      }
      return true;
    },

    suspendClientWorkflowApprovals(sessionId, clientId) {
      if (permissionMediator.policy !== 'designated') return undefined;
      const entry = byId.get(sessionId);
      if (!entry?.clientIds.has(clientId)) return undefined;
      const clients = (entry.suspendedWorkflowApprovalRefs ??= new Map());
      let refs = clients.get(clientId);
      if (!refs) {
        refs = new Set();
        clients.set(clientId, refs);
      }
      const token = Symbol();
      refs.add(token);
      cancelUnavailableWorkflowApprovals(entry, clientId);
      return () => {
        if (refs.delete(token) && refs.size === 0) clients.delete(clientId);
      };
    },

    // 【補足】detachClient: クライアントがセッションから離れたとき（`POST /session/:id/detach` やタブを閉じたとき）に呼ばれる。
    // アタッチ参照を解放し、最後のクライアントなら maybeCloseIdleSession で自動クローズを検討する。
    async detachClient(sessionId, clientId) {
      // The `attachCount` race guard is monotonic — once any attach
      // bumps it, the spawn-owner's disconnect-reaper becomes a
      // permanent no-op even if the attaching client itself
      // disconnected. This is the symmetric rollback the server's
      // `!res.writable && session.attached` path calls into.
      //
      // BkwQP: detachClient decrements attachCount and unregisters the
      // client. Two close paths:
      // 1. spawnOwnerWantedKill tombstone → killSession (deferred reap
      //    from the spawn-handshake disconnect race).
      // 2. clientIds.size === 0 → closeSessionImpl (last registered
      //    client left; session closed immediately, JSONL preserved).
      // The idle reaper serves as a backstop for clients that crash
      // without sending a detach request.
      // 日本語
      // `attachCount` の競合ガードは単調 — いずれかのアタッチが増やすと、アタッチしたクライアント自身が切断しても、起動元の切断回収処理は
      // 恒久的に no-op になる。これは server.ts の `!res.writable && session.attached` 経路が呼び出す対称的な巻き戻し。
      //
      // BkwQP: detachClient は attachCount を減らしクライアントの登録を解除する。2 つのクローズ経路:
      // 1. spawnOwnerWantedKill の墓標 → killSession（起動ハンドシェイク中の切断競合による延期された回収）。
      // 2. clientIds.size === 0 → closeSessionImpl（最後の登録クライアントが去った。セッションは即座にクローズ、JSONL は保持）。
      // アイドル回収処理は、切り離し要求を送らずにクラッシュしたクライアントのための最終防衛として働く。
      const entry = byId.get(sessionId);
      if (!entry) return;
      // Only a detach that releases a recorded attach-ref may decrement
      // `attachCount`. Duplicate detaches, unknown/anonymous clientIds
      // and owner-style registrations (spawn owner, restore initiator)
      // carry no ledger ref, so they can no longer steal another
      // attacher's count and trigger a premature kill. The
      // registration ref is still dropped unconditionally below —
      // unregisterClient is idempotent and an owner's explicit goodbye
      // must keep the close-on-last-detach path reachable.
      // 日本語
      // 記録済みのアタッチ参照を解放する切り離しだけが `attachCount` を減らせる。重複した切り離し、未知/匿名の clientId、所有者型の登録
      // （起動元、復元の開始者）は台帳の参照を持たないので、他のアタッチ者のカウントを奪って早まった kill を起こすことはもうできない。
      // 登録参照は下で無条件に破棄する — unregisterClient は冪等で、所有者の明示的な別れの挨拶でも「最後の切り離しでクローズ」の経路に
      // 到達できる必要がある。
      if (clientId !== undefined && releaseAttachRef(entry, clientId)) {
        if (entry.attachCount > 0) entry.attachCount--;
      }
      unregisterClient(entry, clientId);
      // Last registered client left. Whether that means close, kill, or
      // nothing at all lives in one place now: a pending prompt (active OR
      // queued — `pendingPromptCount` covers the FIFO hand-off gap), an
      // unsettled Agent, or a child that has not confirmed it is unheld all
      // hold the session open, and the deferred close fires from whichever
      // path settles last. The JSONL transcript on disk survives either way,
      // so session/load can restore it later.
      // 日本語
      // 最後の登録クライアントが去った。それがクローズ・kill・何もしないのどれを意味するかは、今では 1 箇所で決まる: 保留中のプロンプト
      // （アクティブまたはキュー待ち — `pendingPromptCount` は FIFO の受け渡しの隙間もカバーする）、決着していないエージェント、保持なしを
      // 確認していない子のいずれもセッションを開いたままにし、最後に決着した経路から延期クローズが発火する。ディスク上の JSONL トランスクリプトは
      // どちらにせよ残るので、後で session/load で復元できる。
      await maybeCloseIdleSession(entry, 'last_client_detached');
      // DAEMON-005: if a poll-based client subscribed and then dropped (timer
      // was cancelled via cancelPromptSettledTimer but stamp is still set),
      // re-arm the grace timer for the remaining window so the session closes
      // on schedule rather than waiting for the idle reaper.
      // 日本語: DAEMON-005: ポーリング型クライアントが購読してから切断した場合（タイマーは cancelPromptSettledTimer で取り消されたが記録は
      // まだ残っている）、残りの期間で猶予タイマーを再設定し、アイドル回収処理を待たずに予定どおりセッションが閉じるようにする。
      rearmPromptSettledClose(entry);
    },

    killAllSync() {
      // Synchronous best-effort SIGKILL on EVERY alive channel
      // (typically 1, but during a `killSession`-then-`spawnOrAttach`
      // overlap there can be 2). Set `shuttingDown` so any racing
      // async path fails fast.
      //
      // BkUyD: iterate `aliveChannels` (the OS-level "still alive"
      // source of truth) — `channelInfo` only points at the CURRENT
      // attach target, missing any dying channel whose
      // `channel.exited` hasn't fired yet.
      // 日本語
      // 生きているすべてのチャネルへ同期的にベストエフォートの SIGKILL を送る（通常は 1 つだが、`killSession` の後に `spawnOrAttach` が
      // 重なる間は 2 つありうる）。`shuttingDown` を立て、競合する非同期経路が即座に失敗するようにする。
      //
      // BkUyD: `aliveChannels`（OS レベルで「まだ生きている」ことの正）を走査する — `channelInfo` は現在のアタッチ先しか指さないので、
      // `channel.exited` がまだ発火していない終了中のチャネルを見落とす。
      shuttingDown = true;
      harness.cancelIdleTimer();
      stopSessionReaper();
      const channels = Array.from(harness.values());
      const entries = Array.from(byId.values());
      defaultEntry = undefined;
      byId.clear();
      for (const entry of entries) {
        emitSessionLifecycle({
          type: 'removed',
          sessionId: entry.sessionId,
          workspaceCwd: entry.workspaceCwd,
          reason: 'kill_all',
        });
      }
      harness.killAllSync(channels);
    },

    // 【補足】shutdown: デーモン停止時の穏当なシャットダウン。新規受付を止め、全セッションの権限待ちを解決し、session_died を発行して
    // バスを閉じ、全チャネルの終了・進行中の起動/復元の決着を Promise.allSettled で待つ。失敗が複数あれば AggregateError にまとめる。
    shutdown(options) {
      if (shutdownPromise) return shutdownPromise;
      const shutdownReason = options?.reason ?? 'daemon_shutdown';
      let resolveShutdown: (() => void) | undefined;
      let rejectShutdown: ((reason?: unknown) => void) | undefined;
      shutdownPromise = new Promise<void>((resolve, reject) => {
        resolveShutdown = resolve;
        rejectShutdown = reject;
      });
      void (async () => {
        // Set BEFORE the snapshot so any racing `spawnOrAttach` triggered
        // by an in-flight HTTP connection after `runQwenServe.close()`
        // entered the bridge.shutdown() phase fails fast instead of
        // spawning a child this teardown won't see.
        // 日本語: スナップショットの「前に」設定し、`runQwenServe.close()` が bridge.shutdown() 段階に入った後の送信中の HTTP 接続が起こす
        // 競合する `spawnOrAttach` が、この破棄から見えない子を起動せずに即座に失敗するようにする。
        shuttingDown = true;
        unregisterJournalGrowthSessionLimits?.();
        harness.cancelIdleTimer();
        stopSessionReaper();
        const entries = Array.from(byId.values());
        // Snapshot every alive channel (typically 1; up to 2 during a
        // `killSession`-then-`spawnOrAttach` overlap) — entries are
        // intentionally NOT removed from `aliveChannels` here; their
        // `channel.exited` handlers clear them once the OS has reaped
        // each child. That preserves the BkUyD invariant: a
        // double-Ctrl+C arriving mid-SIGTERM-grace can still find every
        // alive channel via `killAllSync`. Marking each `isDying` makes
        // them invisible to any racing `ensureChannel` call — but
        // `shuttingDown` already blocks new `spawnOrAttach` upstream,
        // so this is mostly belt-and-suspenders (a direct internal
        // `ensureChannel` past the gate would still see the dying
        // state and not attach).
        // 日本語
        // 生きているすべてのチャネルをスナップショットする（通常は 1 つ。`killSession` の後に `spawnOrAttach` が重なる間は最大 2 つ）—
        // エントリはここでは意図的に `aliveChannels` から取り除かない。OS が各子を回収したら `channel.exited` ハンドラーがクリアする。これで
        // BkUyD 不変条件が保たれる: SIGTERM の猶予中に来た 2 回目の Ctrl+C でも `killAllSync` で生きているすべてのチャネルを見つけられる。
        // 各チャネルを `isDying` にマークすると、競合する `ensureChannel` 呼び出しから見えなくなる — ただし `shuttingDown` がすでに上流で新しい
        // `spawnOrAttach` を止めているので、これはほぼ念のための二重対策（ゲートを越えた内部の直接の `ensureChannel` でも終了中の状態を見て
        // アタッチしない）。
        const channels = Array.from(harness.values());
        harness.markDying(channels);
        // Drain mediator pending state before clearing byId so awaiting
        // `requestPermission` callers unwind. Each `forgetSession`
        // settles all matching pending as session_closed; the bridge's
        // per-entry index gets cleared alongside.
        // 日本語: byId をクリアする前に mediator の保留状態を排出し、待機中の `requestPermission` 呼び出し元がほどけるようにする。各
        // `forgetSession` は一致する保留をすべて session_closed として決着させ、ブリッジのエントリごとのインデックスも一緒にクリアされる。
        for (const e of entries) {
          permissionMediator.forgetSession(e.sessionId);
          e.pendingPermissionIds.clear();
          e.pendingInteractions.clear();
        }
        defaultEntry = undefined;
        byId.clear();
        // Publish a terminal `session_died` BEFORE closing each bus so SSE
        // subscribers can distinguish "daemon shut down" from a transient
        // network error and don't sit indefinitely retrying. The
        // channel.exited handler also publishes this on a child crash,
        // but at shutdown time the entry has already been removed from
        // `byId` (above), so the handler's `byId.get(...)` is undefined
        // and the automatic publish wouldn't fire.
        // 日本語
        // 各バスを閉じる「前に」終端の `session_died` を発行し、SSE 購読者が「デーモンが停止した」と一時的なネットワークエラーを区別して、
        // 無期限に再試行し続けないようにする。channel.exited ハンドラーも子のクラッシュ時にこれを発行するが、シャットダウン時にはエントリが
        // すでに（上で）`byId` から除去されているので、ハンドラーの `byId.get(...)` は undefined になり自動発行は起きない。
        for (const e of entries) {
          telemetry.metrics?.sessionLifecycle('die');
          emitSessionLifecycle({
            type: 'removed',
            sessionId: e.sessionId,
            workspaceCwd: e.workspaceCwd,
            reason: shutdownReason,
          });
          // DAEMON-002/005: pending prompts owe their formal terminal
          // before the bus closes.
          // 日本語: DAEMON-002/005: 保留中のプロンプトは、バスが閉じる前に正式な終端を出さなければならない。
          flushPromptTerminals(
            e,
            'daemon_shutdown',
            'daemon shut down before the prompt completed',
          );
          try {
            e.events.publish({
              type: 'session_died',
              data: { sessionId: e.sessionId, reason: shutdownReason },
            });
          } catch {
            /* bus already closed （訳: バスはすでに閉じている） */
          }
          e.events.close();
        }
        // Wait for in-flight channel + session spawns. The snapshot
        // above only sees what's already registered; a doSpawn past
        // `newSession()` but pre-`byId.set` is missed, as is an
        // `ensureChannel` past `channelFactory()` but pre-`channelInfo
        // = info`. The late-shutdown re-checks at doSpawn/ensureChannel
        // catch both — but without these awaits, `bridge.shutdown()`
        // would resolve before they finish, and the orphan stderr
        // error from a half-built child would fire AFTER the daemon
        // claimed graceful shutdown (log-confusing).
        // 日本語
        // 進行中のチャネルとセッションの起動を待つ。上のスナップショットは登録済みのものしか見ないので、`newSession()` を過ぎたが `byId.set` 前の
        // doSpawn や、`channelFactory()` を過ぎたが `channelInfo = info` 前の `ensureChannel` を見落とす。doSpawn/ensureChannel での遅い
        // シャットダウンの再確認が両方を捕まえる — しかしこれらを待たないと `bridge.shutdown()` がそれらの完了前に解決し、作りかけの子からの
        // 孤児の stderr エラーが、デーモンが穏当なシャットダウンを宣言した「後」に出てしまう（ログが紛らわしい）。
        const inFlightSessionAwaits = Array.from(inFlightSpawns.values()).map(
          (p): Promise<void> =>
            p.then(
              () => undefined,
              () => undefined,
            ),
        );
        const inFlightRestoreAwaits = Array.from(inFlightRestores.values()).map(
          (restore): Promise<void> =>
            restore.settlementPromise.then(
              () => undefined,
              () => undefined,
            ),
        );
        const abandonedNewSessionAwaits = Array.from(
          abandonedNewSessionSettlements,
        );
        const inFlightChannelAwaits = [...harness.startups()].map((starting) =>
          starting.then(
            () => undefined,
            () => undefined,
          ),
        );
        const teardownResults = await Promise.allSettled([
          ...channels.map((ci) => harness.terminate(ci)),
          ...entries.map((entry) => entry.attachments.close()),
          ...inFlightSessionAwaits,
          ...inFlightRestoreAwaits,
          ...abandonedNewSessionAwaits,
          ...inFlightChannelAwaits,
        ]);
        const teardownFailures = teardownResults.flatMap((result) =>
          result.status === 'rejected' ? [result.reason] : [],
        );
        if (teardownFailures.length === 1) throw teardownFailures[0];
        if (teardownFailures.length > 1) {
          throw new AggregateError(
            teardownFailures,
            'ACP bridge shutdown failed',
          );
        }
      })().then(resolveShutdown, rejectShutdown);
      return shutdownPromise;
    },

    preheat: harness.preheat,
  };

  // 【補足】sendTrackedPrompt.fn に sendPrompt を後から束縛する（bind で this を bridgeApi に固定）。bridgeApi より前に定義された
  // maybeFireRestoreAskUserQuestionPrompt（復元時の質問プロンプト再発火）が、追跡付きのプロンプト受付経路を呼べるようにするための前方参照。
  sendTrackedPrompt.fn = bridgeApi.sendPrompt.bind(bridgeApi);

  return bridgeApi;
}
