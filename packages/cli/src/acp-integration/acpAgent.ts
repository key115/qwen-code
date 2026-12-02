/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// ACP（Agent Client Protocol）モードで動く Qwen Code の「エージェント側」本体。
// 標準入出力（stdio）上の JSON-RPC 接続を受け、セッションの作成・読み込み（load/resume）・
// プロンプト実行・キャンセル・モデル/承認モード切替・MCP サーバー管理・設定編集・
// ワークフロー/ゴール制御・ワークスペースメモリなどの ACP 標準メソッドと独自拡張メソッド
// （`qwen/...` 名前空間）を処理する。
// - エントリポイントは runAcpAgent()（packages/cli/src/llm.tsx から ACP モード時（config.getExperimentalZedIntegration() が真）に
//   動的 import されて呼ばれる）。
// - リクエスト処理の中心は QwenAgent クラス（ACP SDK の `Agent` インターフェースの実装）で、
//   個々のセッションは ./session/ 配下の Session クラスに委譲する。
// - 上位のデーモン/ブリッジ（packages/acp-bridge, packages/cli/src/serve 等）から子プロセスとして
//   起動されることが多く、bridgeTypes の独自メタキー（`_meta`）やタイムアウト値と整合させている。
// 【補足】約 1.9 万行の巨大ファイルで、前半はヘルパー関数・設定正規化、後半が QwenAgent クラス。

import { QWEN_SUBSCRIPTION_BASE_URL } from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import { isSubscriptionSessionExpired } from '@qwen-code/qwen-code-core/qwen/subscription-errors.js';
import { filterModelEntriesForDisplay } from '../utils/model-display-order.js';
import {
  proposeMemoryImport,
  type MemoryImportModelInput,
} from '@qwen-code/qwen-code-core/memory/import-model.js';

import { prepareFileWatchersForProcessExit } from '@qwen-code/qwen-code-core/utils/file-watcher-cleanup.js';
import {
  findSessionAgentBinding,
  type SessionAgentNativeBinding,
} from '@qwen-code/qwen-code-core/agents/session-agents/binding-store.js';
import {
  buildHooksListing,
  type ContentGeneratorConfig,
  APPROVAL_MODE_INFO,
  APPROVAL_MODES,
  AuthType,
  type ModelWireApi,
  resolveModelProtocol,
  tryResolveModelProtocol,
  resolveModelSelectionAuthType,
  hasVertexProjectConfigured,
  BTW_MAX_INPUT_LENGTH,
  ALL_PROVIDERS,
  applyProviderInstallPlan,
  buildInstallPlan,
  getModelsForProviderProtocol,
  clearCachedCredentialFile,
  createDebugLogger,
  generateSessionRecap,
  findProviderById,
  getAllMemoryFilenames,
  getAutoMemoryRoot,
  getUserAutoMemoryRoot,
  getDefaultBaseUrlForProtocol,
  getDefaultModelIds,
  getScopedEnvContents,
  QwenOAuth2Event,
  qwenOAuth2Events,
  resolveBaseUrl,
  MCP_BUDGET_WARN_FRACTION,
  MCPServerConfig,
  SessionIdCaseConflictError,
  SessionService,
  SESSION_WRITER_RPC_CODES,
  SessionWriterUnavailableError,
  SESSION_TITLE_MAX_LENGTH,
  Storage,
  readAgentTrace,
  tokenLimit,
  getMCPDiscoveryState,
  getMCPServerStatus,
  initializeTelemetry,
  preloadContentGenerator,
  MCPDiscoveryState,
  MCPServerStatus,
  McpTransportPool,
  POOLED_TRANSPORTS_DEFAULT,
  INVOCATION_CONTEXT_META_KEY,
  PRIVATE_ACP_CAPABILITY_ENV,
  PRIVATE_PARENT_CAPABILITY_META_KEY,
  parseInvocationContext,
  findExistingProviderModels,
  resolveOwnsModel,
  ExtensionManager,
  ExtensionSettingScope,
  HookEventName,
  updateSetting,
  SessionEndReason,
  WorkspaceMcpBudget,
  DiscoveredMCPTool,
  restoreWorktreeContext,
  uiTelemetryService,
  McpBudgetWouldExceedError,
  McpServerSpawnFailedError,
  InvalidMcpConfigError,
  isGatedMcpScope,
  MCPOAuthProvider,
  MCPOAuthTokenStorage,
  InvalidSessionTranscriptCursorError,
  InvalidSessionTranscriptTurnAnchorError,
  SESSION_TRANSCRIPT_MAX_LIMIT,
  SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
  SessionTranscriptReader,
  SessionTranscriptPageTooLargeError,
  SessionTranscriptSnapshotUnavailableError,
  SessionTranscriptTooLargeError,
  encodeSessionTranscriptCursor,
  isTurnResultRecordPayload,
  subagentGenerator,
  redactUrlCredentials,
  computeUniqueBranchTitle,
  normalizeDerivedBranchTitle,
  BranchPointInvalidError,
  SessionForkSourceUnavailableError,
  parseGoalSnapshotV2,
  parseGoalStateCause,
  ToolNames,
  ToolErrorType,
  FORK_SUBAGENT_TYPE,
  runManagedAutoMemoryDream,
  runManagedRememberByAgent,
  matchesAnyServerPattern,
  mcpServerRequiresOAuth,
  IMAGE_CAPABILITY,
  registerAcpEventLoopLagGauge,
  SESSION_ARTIFACT_PERSISTENCE_VERSION,
  normalizeEventPayload,
  normalizeSnapshotPayload,
  startEventLoopLagMonitor,
  refreshMemoryInstruction,
  REASONING_EFFORT_TIERS,
  addDaemonRequestAttribute,
  extractDaemonTraceContext,
  withDaemonSpan,
  emptyGoalSnapshot,
  GoalConflictError,
  GoalInvalidTransitionError,
  GoalPersistenceUnavailableError,
  parseGoalControlRequest,
  type GoalControlRequest,
  type GoalRuntime,
  type GoalSnapshotV2,
  type GoalStateResponse,
  type AgentParams,
  ApprovalMode,
  type Config,
  type ConfigParameters,
  type ConfigInitializeOptions,
  type DeviceAuthorizationData,
  type DiscoveredMCPPrompt,
  type DiscoveredMCPResource,
  type HookConfig,
  type McpBudgetEvent,
  type McpBudgetMode,
  type McpClientManager,
  type McpTransportKind,
  type ProviderConfig,
  type ProviderModelConfig,
  type ProviderSetupInputs,
  type ResumedSessionData,
  type SelectiveSessionRestoreOptions,
  type SendSdkMcpMessage,
  type SessionLiveRestoreProjection,
  type SessionRestoreProjection,
  type SessionArtifactEventRecordPayload,
  type SessionArtifactSnapshotRecordPayload,
  type WorkspaceRememberContextMode,
  type ChatRecord,
  type ToolInvocationGuard,
  type WorkflowParams,
  type WorkflowSourceRef,
  type WorkflowToolResult,
  type WorkflowRunRegistry,
  getWorkflowTaskMutationKey,
  isTerminalWorkflowStatus,
  tryWithWorkflowTaskMutation,
  listSavedWorkflows,
  resolveSavedWorkflowScript,
  extractAndStripMeta,
  claimInterruptedWorkflowRuns,
  claimInterruptedWorkflowRun,
  isWorkflowRunId,
  readWorkflowCheckpoint,
  readWorkflowSnapshot,
  snapshotArgsUnavailable,
  WorkflowCheckpointUnwritableError,
  WorkflowJournalUnavailableError,
  type WorkflowStatus,
  type TurnResultRecordPayload,
  qualifySkillName,
  sessionIdContext,
  resolveAgentPersona,
  buildRemoteSessionAgentSystemPrompt,
  resolveModelId,
  buildModelIdContext,
  registerSession,
  getLastPeerInboxFailure,
  type InboundPolicy,
  SessionSourceService,
  SessionSourceError,
} from '@qwen-code/qwen-code-core';
import { getApiHistoryPromptId } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import {
  GeneratedUiStateError,
  GeneratedUiStateService,
} from '@qwen-code/qwen-code-core/services/generated-ui-state.js';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  AgentSideConnection,
  RequestError,
  PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk';
import { isNotCurrentlyGeneratingCancelError } from '@qwen-code/acp-bridge/bridgeErrors';
import type { Content } from '@google/genai';
import type {
  Agent,
  AuthenticateRequest,
  CancelNotification,
  ClientCapabilities,
  InitializeRequest,
  InitializeResponse,
  ListSessionsRequest,
  ListSessionsResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  McpServer,
  McpServerHttp,
  McpServerSse,
  McpServerStdio,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SessionConfigOption,
  SessionInfo,
  SessionUpdate,
  SessionModeState,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SetSessionModelRequest,
  SetSessionModelResponse,
  SetSessionModeRequest,
  SetSessionModeResponse,
} from '@agentclientprotocol/sdk';
import { pickAuthMethodsForAuthRequired } from './authMethods.js';
import { AcpFileSystemService } from './service/filesystem.js';
import {
  DAEMON_ACP_NDJSON_LIMITS,
  ndJsonStream,
} from '@qwen-code/acp-bridge/ndJsonStream';
import { createAcpOutput } from './acp-output.js';
import {
  ACP_EVENT_LOOP_STALL_RESTART_MS,
  CHANNEL_PROMPT_META_KEY,
  CHANNEL_OUTPUT_MODE_META_KEY,
  CHANNEL_WORKFLOW_ORIGIN_META_KEY,
} from '@qwen-code/channel-base';
import { observeAcpToolResultWire } from '../nonInteractive/tool-result-boundary-diagnostics.js';
import { Readable } from 'node:stream';
import { normalizeDisabledToolList } from '../config/normalizeDisabledTools.js';
import {
  SESSION_EXECUTION_ENGINE_META_KEY,
  SessionExecutionEngineError,
  type SessionExecutionEngine,
} from '@qwen-code/qwen-code-core/services/session-execution-engine.js';
import { readBackgroundShellOutputTail } from '@qwen-code/qwen-code-core/services/backgroundShellRegistry.js';
import { sampleProcessTreeRssBytes } from '@qwen-code/qwen-code-core/utils/process-resources.js';
import { expandHomeDir } from '@qwen-code/qwen-code-core/utils/paths.js';
import { getBtwSession } from '@qwen-code/qwen-code-core/agents/btw-session.js';
import { logUserFeedback } from '@qwen-code/qwen-code-core/telemetry/loggers.js';
import {
  UserFeedbackEvent,
  UserFeedbackRating,
} from '@qwen-code/qwen-code-core/telemetry/types.js';
import { formatBtwToolCallNotice } from '../ui/utils/btw-view.js';
import { persistSessionUsageOnClose } from '../utils/usage-persistence.js';
import type { Stats } from 'node:fs';
import { realpathSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { LoadedSettings } from '../config/settings.js';
import { getSubscriptionStartupFallbackModel } from '../config/modelProvidersScope.js';
import {
  getOperatorTrustSettings,
  loadSettings,
  reloadEnvironment,
  SettingScope,
} from '../config/settings.js';
import { loadSettingsCached } from '../config/settings-cache.js';
import {
  normalizeSessionIdForLookup,
  parseCallerSuppliedSessionId,
} from '../config/session-id.js';
import { loadMcpApprovals } from '../config/mcpApprovals.js';
import { normalizeProjectRoot } from '../config/approval-project-root.js';
import {
  getProjectHooksForApproval,
  getProjectHooksForApprovalFromRawWorkspace,
  getProjectHooksApprovalState,
  getSeparatedHookSettings,
  hashProjectHooks,
  summarizeProjectHooks,
} from '../config/hook-approvals.js';
import { assembleMcpServers } from '../config/mcpServers.js';
import { recomputeMcpGating } from '../config/hot-reload.js';
import {
  REDACTED_MCP_SECRET,
  redactMcpServerSecrets,
  restoreRedactedMcpSecrets,
} from '../config/mcp-server-secrets.js';
import {
  buildPermissionSettings,
  normalizePermissionRules,
  PermissionRulesValidationError,
  PERMISSION_RULE_TYPES,
  readPermissionRuleSet,
  type PermissionRuleSet,
} from '../config/permission-settings.js';
import { createLoadedSettingsAdapter } from '../config/loadedSettingsAdapter.js';
import { isCompatibleLiveSessionSource } from '../runtime/live-session-source.js';
import { isUnprovenSweepReport } from '../runtime/managed-quarantine-report.js';
import {
  getConversationDirectoryName,
  hasVerifiableInode,
  isSameConversationPath,
  isSameDirectoryIdentity,
} from '../utils/conversation-directory-identity.js';
import type { ApprovalModeValue } from './session/types.js';
import { z } from 'zod';
import type { CliArgs } from '../config/config.js';
import {
  buildDisabledSkillNamesProvider,
  buildEnabledSkillNamesProvider,
  loadCliConfig,
  parseApprovalModeValue,
  SessionIdConflictError,
} from '../config/config.js';
import { resolveSkillSettings } from '../config/skill-settings.js';
import {
  createWorkspaceMemoryExtractionErrorLogger,
  shouldSuppressRememberErrorDetails,
  workspaceMemoryFailureCode,
  workspaceMemoryFailureDiagnostics,
} from '../runtime/workspace-remember-errors.js';
import { formatWorkspaceMemoryForgetSummary } from '../runtime/workspace-memory-summaries.js';
import { mapSkillConfigToStatus } from '../runtime/workspace-skills-mapping.js';
import {
  inactiveExtensionSkillRefs,
  isInactiveExtensionSkill,
} from './extension-skills.js';
import { Session, registerCreateSubSessionTool } from './session/Session.js';
import { acpModRowSites } from './session/acp-mod-session.js';
import { restoreSessionModelThenAuthenticate } from './session-model-persistence.js';
import { copyModelPreferences } from '@qwen-code/qwen-code-core/models/model-preferences.js';
import { applyRestoredSessionApprovalMode } from './session-approval-mode-persistence.js';
import { HistoryReplayer } from './session/history-replayer.js';
import { renderPreparedGoalUpdate } from './session/recovered-goal-update.js';
import { TurnSkillLeases } from './session/turn-skill-leases.js';
import {
  prepareTurnSkillSnapshot,
  hasTurnResourceWork,
  UnsupportedTurnExtensionComponentError,
  runWithTurnSkillSnapshot,
} from '@qwen-code/qwen-code-core';
import { ActiveWorkReporter } from './active-work-reporter.js';
import {
  shouldProbeChildHeap,
  startChildHeapProbe,
  type ChildHeapProbe,
} from './child-heap-probe.js';
import {
  captureReasoningSnapshot,
  resolveReasoningForModel,
} from '@qwen-code/qwen-code-core/core/reasoning-overrides.js';
import { getDeepSeekReasoningState } from '@qwen-code/qwen-code-core/core/deepseek-reasoning.js';
import { getRequestModel } from '@qwen-code/qwen-code-core/core/request-model.js';
import {
  applyReasoningSelection,
  buildModelReasoningConfigOption,
  buildModelReasoningRoutePreview,
  clearReasoningRequestOverrides,
  getConfiguredModelReasoning,
  getDefaultReasoningConfig,
  getGptReasoningOverrideState,
  getModelConfiguration,
  hasTieredManifestReasoning,
  isReasoningSelectionSupported,
  PERSIST_REASONING_SELECTION_META_KEY,
  parseReasoningSelection,
  REASONING_SELECTION_PERSISTED_META_KEY,
  REASONING_EFFORT_DEFAULT,
  REASONING_EFFORT_NAMES,
  REASONING_EFFORT_NONE,
  type ModelReasoningConfiguration,
  type ReasoningSelection,
} from './model-configuration.js';
import {
  deleteManagedSkill,
  installManagedSkill,
  setManagedSkillEnabled,
} from './skill-management.js';
import {
  buildSessionAgentsStatus,
  buildSessionTasksStatus,
} from './session/tasksSnapshot.js';
import {
  collectHistoryReplayUpdates,
  copyCumulativeUsage,
  createReplayCumulativeUsage,
  degradeReplayEnvelopeAppHtml,
  HistoryReplayLimitError,
  replayTranscriptRecordPage,
} from './session/history-replay-page.js';
import {
  ACP_ROUTE_ID_PREFIX,
  buildAcpModelOptions,
  getCurrentAcpModelId,
  parseAcpBaseModelId,
  sanitizeProviderBaseUrl,
} from '../utils/acpModelUtils.js';
import {
  isAuxModelSelectorSettingKey,
  publicAuxModelSelectorValue,
} from '../utils/aux-model-selector.js';
import {
  updateOutputLanguageFile,
  resolveOutputLanguageOrPreserveAuto,
  getOutputLanguageFilePath,
  writeOutputLanguageAndRegisterPath,
} from '../i18n/languageUtils.js';
import { runWithAcpRuntimeOutputDir } from './runtimeOutputDirContext.js';
import {
  MAX_EXTERNAL_RECORD_TEXT_LENGTH,
  parseSessionExternalRecordParams,
} from './session-external-record-params.js';
import { ACP_ERROR_CODES } from './errorCodes.js';
import { registerCleanup, runExitCleanup } from '../utils/cleanup.js';
import { QWEN_CODE_SERVE_ENV } from '../config/acp-channel-fallback.js';
import { isSshWorkspaceExtMethodAllowed } from './ssh-workspace-guards.js';
import {
  PeerMessaging,
  type PeerQueuedDelivery,
} from '../peerMessaging/peer-messaging.js';
import { isCrossSessionMessagingActive } from '../peerMessaging/enabled.js';
import { startNonInteractiveOpenAILogHousekeeping } from '../services/housekeeping/scheduler.js';
import { appEvents, AppEvent } from '../utils/events.js';
import {
  setLanguageAsync,
  getCurrentLanguage,
  SUPPORTED_LANGUAGES,
} from '../i18n/index.js';
import {
  createLocalWorkflowAncestorTrustProvider,
  isWorkspaceTrusted,
  loadTrustedFolders,
} from '../config/trustedFolders.js';
import { createParentWorkflowAncestorTrustProvider } from './workflow-ancestor-trust.js';
import {
  ACP_PREFLIGHT_KINDS,
  STATUS_SCHEMA_VERSION,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
  mapDomainErrorToErrorKind,
  type AcpPreflightKind,
  type ServeErrorKind,
  type ServeMcpBudgetMode,
  type ServeMcpBudgetStatusCell,
  type ServeMcpDiscoveryState,
  type ServeMcpServerRuntimeStatus,
  type ServeMcpTransport,
  type ServeWorkspaceMcpToolStatus,
  type ServeWorkspaceMcpToolsStatus,
  type ServeWorkspaceMcpResourceStatus,
  type ServeWorkspaceMcpResourcesStatus,
  type ServePreflightCell,
  type ServePreflightKind,
  type ServeSessionContextStatus,
  type ServeSessionSupportedCommandsStatus,
  type ServeSessionLspStatus,
  type ServeSessionAgentsStatus,
  type ServeSessionAgentTrace,
  type ServeSessionResourcesStatus,
  type ServeSessionSavedWorkflowDetail,
  type ServeSessionSavedWorkflowStatus,
  type ServeSessionShellTaskRuntime,
  type ServeSessionTaskRuntimeStatus,
  type ServeSessionTasksStatus,
  type ServeStatus,
  type ServeStatusCell,
  type ServeWorkspaceMcpServerStatus,
  type ServeWorkspaceMcpStatus,
  type ServeWorkspaceProviderModel,
  type ServeWorkspaceProviderStatus,
  type ServeWorkspaceProvidersStatus,
  type ServeWorkspaceSkillsStatus,
  type ServeWorkspaceToolStatus,
  type ServeWorkspaceToolsStatus,
  type ServeSessionContextUsageStatus,
  type ServeSessionStatsStatus,
  type ServeHookConfig,
  type ServeHookEntry,
  type ServeHookSource,
  type ServeSessionHooksStatus,
  type ServeWorkspaceHooksStatus,
  type ServeExtensionEntry,
  type ServeExtensionCapabilities,
  type ServeWorkspaceExtensionsStatus,
  IDLE_HOOK_EVENTS,
} from '@qwen-code/acp-bridge/status';
import {
  EXTERNAL_TOOL_GUARD_READY_META_KEY,
  EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
  EXTERNAL_TOOL_GUARD_TOKEN_ENV,
  isValidExternalToolGuardDenialReason,
  PRIVATE_EXTERNAL_TOOL_GUARD_ENV,
  PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV,
  SHELL_EXECUTING_TOOL_NAMES,
} from '@qwen-code/acp-bridge/externalToolGuard';
import {
  DAEMON_OWNED_STANDALONE_CREATION_KEY,
  isReservedStandaloneSessionSourceType,
  parseSessionSource,
  SESSION_SOURCE_META_KEY,
} from '@qwen-code/acp-bridge/sessionSource';
import {
  AGENT_HOST_SESSION_SOURCE_TYPE,
  AGENT_SESSION_SOURCE_TYPE,
} from '../runtime/agent-session-source.js';
import {
  ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM,
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_LEGACY_HOLD_CATEGORIES,
  CHANNEL_LIVENESS_META_KEY,
  CHANNEL_LIVENESS_VERSION,
  clampActiveWorkIntervalMs,
  type ActiveWorkHoldV1,
  CHANNEL_STARTUP_PROFILE_META_KEY,
  CHANNEL_STARTUP_PROFILE_VERSION,
  CLIENT_MCP_OVER_WS_CONFIG_FLAG,
  DAEMON_CHANNEL_DELIVERY_META_KEY,
  DAEMON_EXPECTED_APPROVAL_MODE_META_KEY,
  DAEMON_APPROVAL_MODE_BEFORE_START_META_KEY,
  TURN_SKILL_LEASE_META_KEY,
  TURN_SKILL_LEASE_METHOD,
  SESSION_RETIREMENT_RECEIPT_META_KEY,
  DAEMON_MODEL_PROMPT_META_KEY,
  DAEMON_PROMPT_DISPLAY_TEXT_META_KEY,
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
  LOAD_REPLAY_MAX_BYTES,
  LOAD_REPLAY_MAX_UPDATES,
  LOAD_REPLAY_META_KEY,
  LOAD_REPLAY_MODE_META_KEY,
  LOAD_REPLAY_PAGE_SIZE_META_KEY,
  LOAD_REPLAY_VERSION,
  MID_TURN_SEND_NOW_METHOD,
  PROMPT_CANCEL_METHOD,
  PROMPT_CANCEL_REASON_META_KEY,
  getPromptCancelAbortReason,
  REQUESTED_SESSION_ID_META_KEY,
  SESSION_INITIALIZATION_DEADLINE_META_KEY,
  SESSION_INITIALIZATION_TIMEOUT_ERROR_KIND,
  SESSION_STARTUP_SUBSCRIPTION_MODEL_META_KEY,
  SESSION_MODEL_PERSIST_DEFAULT_META_KEY,
  TODO_STOP_GUARD_QUEUE_RELEASE_METHOD,
  isValidTrustedModelPrompt,
  WORKTREE_MCP_DEFER_META_KEY,
  type ClientMcpOverWsRuntimeConfig,
  type BridgeConversationDirectoryExpectation,
  type BridgeLoadReplayEnvelope,
} from '@qwen-code/acp-bridge/bridgeTypes';
import {
  beginAcpBootstrapConfigProfiling,
  buildAndFreezeAcpStartupProfile,
  endAcpBootstrapConfigProfiling,
  markAcpStartup,
} from '../utils/acp-startup-profiler.js';
import { isValidServerName } from '../runtime/validate-server-name.js';
import { MAX_REMEMBER_CONTENT_BYTES } from '../runtime/workspace-memory-remember-constants.js';
import { computeCpuPercent } from '../runtime/cpu-percent.js';
import {
  collectContextData,
  formatContextUsageText,
} from '../ui/commands/contextCommand.js';
import type { HistoryItemContextUsage } from '../ui/types.js';
import { fireSessionDeleteHook } from '../hooks/session-delete-hook.js';
import { writeStderrLineSafe } from '../utils/stdioHelpers.js';
import {
  executeGeneration,
  GENERATION_MAX_PROMPT_BYTES,
  GENERATION_TIMEOUT_MS,
  type GenerationEvent,
} from './generation.js';
import {
  executeBtwGeneration,
  BTW_STREAM_TIMEOUT_MS,
} from './btw-generation.js';

type SessionOwnedWorkflowTool = {
  buildSessionOwnedBackground(
    params: Omit<WorkflowParams, 'run_in_background'>,
    workflowName?: string,
  ): {
    execute(signal: AbortSignal): Promise<WorkflowToolResult>;
  };
};

function isSessionOwnedWorkflowTool(
  value: unknown,
): value is SessionOwnedWorkflowTool {
  return (
    typeof value === 'object' &&
    value !== null &&
    'buildSessionOwnedBackground' in value &&
    typeof value.buildSessionOwnedBackground === 'function'
  );
}

/** What a `workflow-action` answers. （`workflow-action` リクエストが返す結果の形） */
type WorkflowActionResult = {
  changed: boolean;
  status?: WorkflowStatus;
  taskId?: string;
};

/**
 * The run a `retry` or `rerun` starts from: a live registry entry, or the
 * snapshot of a run no registry holds any more.
 *
 * 日本語
 * `retry`（再開）や `rerun`（再実行）の起点となる実行（run）。レジストリにまだ登録されている
 * 実行中エントリか、もはやどのレジストリにも保持されていない過去の実行のスナップショットのどちらか。
 */
interface WorkflowRestartSource {
  runId: string;
  status: WorkflowStatus;
  script: string;
  scriptPath?: string;
  args: unknown;
  sourceRef?: WorkflowSourceRef;
  workflowName?: string;
}

/**
 * Start a session-owned run, reporting a rejected parameter as one.
 *
 * `buildSessionOwnedBackground` validates the call the way the tool would for
 * the model — a `sourceRef` that is not `{id, revision}`, an empty script —
 * and throws a plain `Error`. Left alone that reaches the caller as an
 * internal error, which reads as a daemon fault rather than the request
 * problem it is.
 *
 * 日本語
 * セッション所有のワークフロー実行を開始し、パラメータ不正はパラメータ不正として報告する。
 *
 * `buildSessionOwnedBackground` は、モデルがツールを呼ぶときと同じ検証（`{id, revision}` 形式でない
 * `sourceRef` や空のスクリプトなど）を行い、素の `Error` を投げる。そのままだと呼び出し元には内部エラー
 * として届き、本来はリクエスト側の問題なのにデーモンの障害のように見えてしまう。
 * 【補足】そのため例外を RequestError.invalidParams（JSON-RPC の Invalid params エラー）に変換している。
 * 実行自体は `new AbortController().signal`（誰も abort しない新規シグナル）で開始する点にも注意。
 */
async function startSessionOwnedWorkflow(
  tool: SessionOwnedWorkflowTool,
  params: Omit<WorkflowParams, 'run_in_background'>,
  workflowName: string | undefined,
): Promise<WorkflowToolResult> {
  let invocation;
  try {
    invocation = tool.buildSessionOwnedBackground(params, workflowName);
  } catch (error) {
    throw RequestError.invalidParams(
      { errorKind: 'workflow_invalid_params' },
      error instanceof Error ? error.message : String(error),
    );
  }
  let result: WorkflowToolResult;
  try {
    result = await invocation.execute(new AbortController().signal);
  } catch (error) {
    // A retry resumes its run's journal, and the runner refuses one with no
    // journal to replay. That is the run's state, not a fault here, and a
    // rerun is what answers it.
    // 日本語
    // retry は実行のジャーナル（journal：途中経過の記録）を再生して再開するため、再生すべき
    // ジャーナルが無い実行はランナーが拒否する。これはここでの障害ではなく実行の状態であり、
    // 対処法は rerun（最初からの再実行）である。
    if (error instanceof WorkflowJournalUnavailableError) {
      debugLogger.debug(error.message);
      throw RequestError.invalidParams(
        { errorKind: 'workflow_journal_unavailable' },
        error.reason === 'missing'
          ? `Workflow run ${error.runId} has no journal on disk, so a retry has nothing to resume; rerun it to start it from the beginning.`
          : `The journal of workflow run ${error.runId} could not be read, so a retry cannot resume it; rerun it to start it from the beginning.`,
      );
    }
    // The run is recorded as running again before it registers, because a
    // retry from history refuses a run whose checkpoint is still there. When
    // that record cannot be written the resume does not start, and the
    // caller is told so rather than being handed a daemon fault.
    // 日本語
    // 履歴からの retry はチェックポイントが残っている実行を拒否するため、実行はレジストリ登録の前に
    // 「再び実行中」として記録される。その記録が書き込めない場合は再開を開始せず、デーモン障害を
    // 返すのではなく、その旨を呼び出し元に伝える。
    if (error instanceof WorkflowCheckpointUnwritableError) {
      debugLogger.debug(error.message);
      throw RequestError.invalidParams(
        { errorKind: 'workflow_not_recorded' },
        error.message,
      );
    }
    throw error;
  }
  if (result.error?.type === ToolErrorType.INVALID_TOOL_PARAMS) {
    throw RequestError.invalidParams(
      { errorKind: 'workflow_invalid_params' },
      result.error.message,
    );
  }
  return result;
}

const debugLogger = createDebugLogger('ACP_AGENT');
const QWEN_ACP_LOCAL_READ_ROOTS_ENV = 'QWEN_ACP_LOCAL_READ_ROOTS';
const POSIX_TMP_LOCAL_READ_ROOT = '/tmp';
// Must be less than SESSION_BTW_TIMEOUT_MS (60s) in bridge.ts so the child
// aborts before the bridge's backstop timer fires.
// 日本語
// bridge.ts の SESSION_BTW_TIMEOUT_MS（60 秒）より短くする必要がある。ブリッジ側の
// 最終防衛（backstop）タイマーが発火する前に、子プロセス側で先に中断させるため。
// 【補足】BTW は「by the way」＝本筋の会話を邪魔しない横道の質問（/btw）用の生成。
const BTW_CHILD_TIMEOUT_MS = 55_000;
const MCP_OAUTH_START_TIMEOUT_MS = 30_000;
const SESSION_DRAIN_TIMEOUT_MS = 30_000;
const SESSION_ID_RE = /^[0-9a-fA-F-]{32,36}$/;
const GENERATED_UI_STATE_GET_METHOD = 'qwen/session/generated-ui/state/get';
const GENERATED_UI_STATE_SET_METHOD = 'qwen/session/generated-ui/state/set';
// Must be less than WORKSPACE_MEMORY_REMEMBER_TIMEOUT_MS (300s) in bridge.ts.
// 日本語: bridge.ts の WORKSPACE_MEMORY_REMEMBER_TIMEOUT_MS（300 秒）より短くする必要がある。
const WORKSPACE_MEMORY_REMEMBER_CHILD_TIMEOUT_MS = 295_000;

function currentGoalSnapshot(
  config: Config,
  runtime?: GoalRuntime,
): GoalSnapshotV2 {
  try {
    return (runtime ?? config.getGoalRuntime()).getSnapshot();
  } catch {
    return emptyGoalSnapshot();
  }
}

function mapGoalControlError(
  error: unknown,
  config: Config,
  runtime?: GoalRuntime,
): RequestError {
  if (error instanceof GoalConflictError) {
    return new RequestError(-32009, error.message, {
      errorKind: 'goal_conflict',
      current: error.current,
    });
  }
  if (error instanceof GoalInvalidTransitionError) {
    return new RequestError(-32009, error.message, {
      errorKind: 'goal_invalid_transition',
      current: error.current,
    });
  }
  return new RequestError(
    -32603,
    error instanceof Error ? error.message : 'Goal persistence failed',
    {
      errorKind: 'goal_persist_failed',
      current: currentGoalSnapshot(config, runtime),
    },
  );
}

async function dispatchGoalControl(
  config: Config,
  request: GoalControlRequest,
): Promise<GoalStateResponse> {
  const requiresTrustedWorkspace =
    request.action === 'create' ||
    request.action === 'replace' ||
    request.action === 'edit' ||
    request.action === 'resume';
  if (requiresTrustedWorkspace && !config.isTrustedFolder()) {
    throw new RequestError(-32003, 'Workspace is not trusted.', {
      errorKind: 'untrusted_workspace',
      httpStatus: 403,
    });
  }
  let runtime: GoalRuntime | undefined;
  try {
    runtime = await config.getGoalRuntimeReady();
    return await runtime.dispatch(request);
  } catch (error) {
    throw mapGoalControlError(error, config, runtime);
  }
}

const TURN_STATUS_SCAN_PAGE_LIMIT = 500;
const TURN_STATUS_SCAN_MAX_PAGES = 10;

async function findSettledTurnResult(
  reader: SessionTranscriptReader,
  sessionId: string,
  promptId: string | undefined,
  workspaceCwd: string,
): Promise<TurnResultRecordPayload | undefined> {
  let cursor: string | undefined;
  for (let page = 0; page < TURN_STATUS_SCAN_MAX_PAGES; page++) {
    const result = await reader.readPage(sessionId, {
      ...(cursor !== undefined
        ? { cursor }
        : { direction: 'backward' as const }),
      limit: TURN_STATUS_SCAN_PAGE_LIMIT,
      maxBytes: SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
    });
    for (let i = result.records.length - 1; i >= 0; i--) {
      const record = result.records[i]!;
      if (record.type !== 'system' || record.subtype !== 'turn_result') {
        continue;
      }
      const payload = record.systemPayload;
      if (!isTurnResultRecordPayload(payload)) continue;
      if (promptId === undefined || payload.promptId === promptId) {
        return payload;
      }
    }
    if (!result.hasMore || result.nextCursorState === undefined) {
      return undefined;
    }
    cursor = encodeSessionTranscriptCursor(
      result.nextCursorState,
      workspaceCwd,
    );
  }
  return undefined;
}

type AcpSessionProfileStage =
  | 'settings_load'
  | 'live_restore'
  | 'existence_check'
  | 'config_setup'
  | 'restore_approval_mode'
  | 'restore_session_model'
  | 'auth'
  | 'file_system_setup'
  | 'session_register'
  | 'runtime_initialize'
  | 'response_build'
  | 'history_replay'
  | 'post_replay_services';

interface AcpSessionProfileSpan {
  setAttribute(name: string, value: string | number | boolean): unknown;
}

function createAcpSessionProfiler(
  span: AcpSessionProfileSpan | undefined,
  attributePrefix: 'session_start' | 'session_restore',
) {
  let failedStage: AcpSessionProfileStage | undefined;
  const setAttribute = (
    name: string,
    value: string | number | boolean,
  ): void => {
    try {
      span?.setAttribute(name, value);
    } catch {
      // Telemetry must not affect session creation or restore.
      // 日本語: テレメトリ（計測）の失敗がセッション作成・復元に影響してはならない。
    }
  };
  const recordStage = (stage: AcpSessionProfileStage, start: number): void => {
    const durationMs = Math.round((performance.now() - start) * 100) / 100;
    if (Number.isFinite(durationMs) && durationMs >= 0) {
      setAttribute(
        `qwen-code.daemon.${attributePrefix}.${stage}_ms`,
        durationMs,
      );
    }
  };
  const recordFailure = (stage: AcpSessionProfileStage): void => {
    if (failedStage !== undefined) return;
    failedStage = stage;
    setAttribute(`qwen-code.daemon.${attributePrefix}.failed_stage`, stage);
  };

  return {
    fail(stage: AcpSessionProfileStage): void {
      recordFailure(stage);
    },
    async time<T>(
      stage: AcpSessionProfileStage,
      fn: () => T | Promise<T>,
    ): Promise<T> {
      if (!span) return await fn();
      const start = performance.now();
      try {
        return await fn();
      } catch (error) {
        recordFailure(stage);
        throw error;
      } finally {
        recordStage(stage, start);
      }
    },
    timeSync<T>(stage: AcpSessionProfileStage, fn: () => T): T {
      if (!span) return fn();
      const start = performance.now();
      try {
        return fn();
      } catch (error) {
        recordFailure(stage);
        throw error;
      } finally {
        recordStage(stage, start);
      }
    },
    setSessionId(sessionId: string): void {
      setAttribute('session.id', sessionId);
    },
  };
}

function createAcpSessionStartProfiler(
  span: AcpSessionProfileSpan | undefined,
) {
  return createAcpSessionProfiler(span, 'session_start');
}

function createAcpSessionRestoreProfiler(
  span: AcpSessionProfileSpan | undefined,
) {
  return createAcpSessionProfiler(span, 'session_restore');
}

type AcpSessionRestoreProfiler = ReturnType<
  typeof createAcpSessionRestoreProfiler
>;

function workspaceMemoryErrorData(
  code: string,
  diagnostics: { details?: string },
): { errorKind: string; details?: string } {
  return {
    errorKind: code,
    ...(diagnostics.details ? { details: diagnostics.details } : {}),
  };
}

const SESSION_WRITER_MESSAGES = {
  session_writer_conflict:
    'This session is already open in another Qwen process.',
  session_writer_lost: 'Write ownership for this session was lost.',
  session_transcript_changed:
    'The session transcript changed outside its active writer.',
  session_writer_unavailable: 'Session write ownership could not be verified.',
} as const;

/**
 * The client-safe shape of a quarantine reason: a sweep error's own message
 * carries absolute server paths and live pgids, neither of which belongs on
 * the daemon's error surface, so the refusal names the ledger's basename and
 * the count it could not prove. The full reason stays in the daemon log.
 *
 * 日本語
 * 隔離（quarantine）理由をクライアントに見せても安全な形にする。スイープ（掃除処理）のエラー
 * メッセージ自体にはサーバー上の絶対パスや生きているプロセスグループ ID（pgid）が含まれ、どちらも
 * デーモンのエラー応答に載せるべきではない。そのため拒否メッセージには台帳（ledger）ファイルの
 * ベース名と、停止を証明できなかった件数だけを載せる。完全な理由はデーモンのログに残る。
 */
function managedQuarantineSummary(reason: Error): string {
  const failures = reason instanceof AggregateError ? reason.errors : [reason];
  const named = failures.filter(isUnprovenSweepReport);
  if (named.length === 0) {
    // Nothing named a ledger or a group: a sweep-level condition (an
    // unlistable directory, a transient carry), not a ledger the client
    // could look at.
    // 日本語
    // 台帳もプロセスグループも特定されていない＝スイープ全体の状態（一覧できないディレクトリ、
    // 一時的な持ち越しなど）であり、クライアントが確認できる台帳ではない。
    return 'a sweep of its Runtime ledgers did not prove the stop';
  }
  const entries = named
    .filter((failure) => failure.remaining.length > 0)
    .map(
      (failure) =>
        `${path.basename(failure.workFile)}: ${failure.remaining.length} process group(s) not proven stopped`,
    );
  if (named.some((failure) => failure.remaining.length === 0)) {
    // An unreadable ledger in the same batch erases nothing: the entries
    // the sweep did name still carry their basename and count.
    // 日本語
    // 同じバッチに読めない台帳があっても他の情報は消さない。スイープが特定できたエントリは
    // 引き続きベース名と件数を表示する。
    entries.push('a ledger it could not read held the unproven stop');
  }
  return entries.join('; ');
}

function getSessionWriterError(error: unknown):
  | {
      rpcCode: number;
      errorKind: keyof typeof SESSION_WRITER_RPC_CODES;
      message: string;
    }
  | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as Record<string, unknown>;
  const errorKind = candidate['errorKind'];
  if (
    typeof errorKind !== 'string' ||
    !(errorKind in SESSION_WRITER_RPC_CODES)
  ) {
    return undefined;
  }
  const typedKind = errorKind as keyof typeof SESSION_WRITER_RPC_CODES;
  if (candidate['rpcCode'] !== SESSION_WRITER_RPC_CODES[typedKind]) {
    return undefined;
  }
  return {
    rpcCode: SESSION_WRITER_RPC_CODES[typedKind],
    errorKind: typedKind,
    message: SESSION_WRITER_MESSAGES[typedKind],
  };
}

function mapSessionWriterRequestError(error: unknown): unknown {
  const writerError = getSessionWriterError(error);
  return writerError
    ? new RequestError(writerError.rpcCode, writerError.message, {
        errorKind: writerError.errorKind,
      })
    : error;
}

async function shutdownSessionConfig(config: Config): Promise<void> {
  await config.shutdown({ shutdownTelemetry: false });
  if (config.hasSessionWriteOwnership()) {
    throw new SessionWriterUnavailableError();
  }
}

async function waitForSessionDrain(
  operation: Promise<void>,
  timeoutMs: number,
  kind: 'close' | 'restore',
  displayTimeoutMs?: number,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            `Session ${kind} timed out after ${displayTimeoutMs ?? timeoutMs}ms`,
          ),
        ),
      timeoutMs,
    );
    timer.unref();
  });
  try {
    await Promise.race([operation, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function beginSessionCloseAfterCurrentGate(
  session: Session,
  timeoutMs: number,
): Promise<() => void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const releaseGate = session.beginCloseIfAvailable();
    if (releaseGate) return releaseGate;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(`Session close timed out after ${timeoutMs}ms`);
    }
    await waitForSessionDrain(
      session.waitForCloseGateToRelease(),
      remainingMs,
      'close',
    );
  }
}

const logWorkspaceMemoryExtractionError =
  createWorkspaceMemoryExtractionErrorLogger(debugLogger);

function parseAcpLocalReadRootsEnv(
  raw = process.env[QWEN_ACP_LOCAL_READ_ROOTS_ENV],
): string[] {
  if (!raw) return [];

  return raw
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && path.isAbsolute(entry));
}

function defaultAcpOnlyLocalReadRoots(): string[] {
  return process.platform === 'win32' ? [] : [POSIX_TMP_LOCAL_READ_ROOT];
}

function buildAcpLocalReadRoots(config: Config): string[] {
  return [
    // SYNC: The first group mirrors ReadFileTool's default allowed local roots,
    // including auto-memory roots. The ACP-only additions below expand only
    // local read fallback, not read_file's default permission.
    // 日本語
    // 同期必須（SYNC）: 最初のグループは ReadFileTool のデフォルト許可ローカルルート（自動メモリの
    // ルートを含む）と一致させている。下の ACP 専用の追加分はローカル読み取りのフォールバック範囲を
    // 広げるだけで、read_file ツールのデフォルト権限は広げない。
    config.storage.getProjectTempDir(),
    path.join(config.storage.getProjectDir(), 'subagents'),
    path.join(config.getSessionRuntimeBaseDir(), 'tmp'),
    config.getProjectAutoMemoryRoot?.() ??
      getAutoMemoryRoot(config.getTargetDir()),
    getUserAutoMemoryRoot(),
    ...config.storage.getUserSkillsDirs(),
    Storage.getUserExtensionsDir(),
    // Saved plan files (see ReadFileTool.getDefaultPermission for why the
    // plans dir must be readable without a confirmation prompt).
    // 日本語: 保存済みのプランファイル（plans ディレクトリが確認プロンプトなしで読める必要がある理由は
    // ReadFileTool.getDefaultPermission を参照）。
    config.getPlansDir(),
    Storage.getUserWorkflowsDir(),
    // Workflow run artifacts: resume journals, run snapshots, and persisted
    // inline scripts named by workflow results and notifications.
    // 日本語: ワークフロー実行の成果物（再開用ジャーナル、実行スナップショット、ワークフローの結果や
    // 通知に名前が出てくる永続化済みインラインスクリプト）。
    config.storage.getWorkflowRunsDir(),
    ...defaultAcpOnlyLocalReadRoots(),
    ...parseAcpLocalReadRootsEnv(),
  ];
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseSessionArtifactEventPayload(
  payload: unknown,
  expectedSessionId: string,
): SessionArtifactEventRecordPayload {
  const record = parseSessionArtifactBasePayload(payload, expectedSessionId);
  const warnings: string[] = [];
  const normalized = normalizeEventPayload(record, warnings);
  if (
    !normalized ||
    warnings.length > 0 ||
    normalized.changes.length !== (record['changes'] as unknown[]).length
  ) {
    throw invalidArtifactPersistPayload();
  }
  return normalized;
}

function parseSessionArtifactSnapshotPayload(
  payload: unknown,
  expectedSessionId: string,
): SessionArtifactSnapshotRecordPayload {
  const record = parseSessionArtifactBasePayload(payload, expectedSessionId);
  const warnings: string[] = [];
  const normalized = normalizeSnapshotPayload(record, warnings);
  if (
    !normalized ||
    warnings.length > 0 ||
    normalized.artifacts.length !== (record['artifacts'] as unknown[]).length
  ) {
    throw invalidArtifactPersistPayload();
  }
  return normalized;
}

function parseSessionArtifactBasePayload(
  payload: unknown,
  expectedSessionId: string,
): Record<string, unknown> {
  if (!isObjectRecord(payload)) {
    throw invalidArtifactPersistPayload();
  }
  if (
    payload['v'] !== SESSION_ARTIFACT_PERSISTENCE_VERSION ||
    payload['sessionId'] !== expectedSessionId ||
    !Number.isSafeInteger(payload['sequence']) ||
    (payload['sequence'] as number) < 0 ||
    typeof payload['recordedAt'] !== 'string' ||
    payload['recordedAt'].length === 0
  ) {
    throw invalidArtifactPersistPayload();
  }
  return payload;
}

function invalidArtifactPersistPayload(): Error {
  return RequestError.invalidParams(
    undefined,
    'Invalid or missing artifact persist payload',
  );
}

function isBulkLoadReplayRequest(params: LoadSessionRequest): boolean {
  const meta = isObjectRecord(params._meta) ? params._meta : undefined;
  return meta?.[LOAD_REPLAY_MODE_META_KEY] === LOAD_REPLAY_BULK_MODE;
}

function shouldHideInheritedHistory(params: LoadSessionRequest): boolean {
  const meta = isObjectRecord(params._meta) ? params._meta : undefined;
  return meta?.[LOAD_REPLAY_HIDE_INHERITED_META_KEY] === true;
}

function loadRestoreOptions(
  params: LoadSessionRequest,
): SelectiveSessionRestoreOptions {
  const hideInheritedHistory = shouldHideInheritedHistory(params);
  if (!isBulkLoadReplayRequest(params)) {
    return { replay: { kind: 'all', hideInheritedHistory } };
  }
  const limit = getLoadReplayPageSize(params);
  return limit === undefined
    ? { replay: { kind: 'all', hideInheritedHistory } }
    : { replay: { kind: 'recent', limit, hideInheritedHistory } };
}

const RESUME_RESTORE_OPTIONS: SelectiveSessionRestoreOptions = {
  replay: { kind: 'none' },
};

async function resolvePersistedSessionIdForRestore(
  sessionService: SessionService,
  sessionId: string,
): Promise<string | undefined> {
  try {
    return await sessionService.findSessionIdIgnoringCase(sessionId);
  } catch (error) {
    if (
      error instanceof SessionIdCaseConflictError &&
      error.reason === 'case_conflict' &&
      error.candidateSessionId === sessionId
    ) {
      return sessionId;
    }
    if (error instanceof SessionIdCaseConflictError) {
      throw RequestError.internalError(
        { errorKind: 'session_conflict', sessionId },
        error.message,
      );
    }
    throw error;
  }
}

/**
 * A paired Bridge names the engine it selected; a host executes only its own
 * engine, so any other selection is refused before session work. A Managed
 * host serves only its paired Bridge, which always names the engine.
 *
 * 日本語
 * ペアになったブリッジ（Bridge）は自分が選んだ実行エンジンを名乗る。ホストは自身のエンジンしか
 * 実行しないので、それ以外が選ばれていればセッション処理の前に拒否する。Managed ホストはペアの
 * ブリッジにしか応答せず、そのブリッジは必ずエンジンを指定する。
 * 【補足】エンジンは 'legacy'（従来のインプロセス実行）と 'managed'（Runtime ワーカーで実行）。
 */
function requestedExecutionEngine(
  meta: Record<string, unknown> | null | undefined,
  sessionId: string | undefined,
  hostEngine: SessionExecutionEngine,
): SessionExecutionEngine | undefined {
  const engine = meta?.[SESSION_EXECUTION_ENGINE_META_KEY];
  if (engine === hostEngine) return hostEngine;
  if (hostEngine === 'legacy' && engine === undefined) return undefined;
  throw new RequestError(
    -32024,
    `This ACP host only executes ${hostEngine} sessions.`,
    {
      errorKind: 'session_execution_engine_unavailable',
      ...(sessionId !== undefined ? { sessionId } : {}),
    },
  );
}

function withExecutionEngineReceipt<
  T extends { _meta?: Record<string, unknown> | null },
>(response: T, engine: SessionExecutionEngine | undefined): T {
  if (engine === undefined) return response;
  return {
    ...response,
    _meta: { ...response._meta, [SESSION_EXECUTION_ENGINE_META_KEY]: engine },
  };
}

function mapSessionExecutionEngineRequestError(
  error: SessionExecutionEngineError,
  sessionId: string | undefined,
): RequestError {
  return new RequestError(-32024, error.message, {
    errorKind: error.errorKind,
    ...(sessionId !== undefined ? { sessionId } : {}),
  });
}

function mapSessionRestoreRequestError(
  error: unknown,
  sessionId: string,
): unknown {
  const mappedWriterError = mapSessionWriterRequestError(error);
  if (mappedWriterError !== error) return mappedWriterError;
  if (error instanceof SessionExecutionEngineError) {
    return mapSessionExecutionEngineRequestError(error, sessionId);
  }
  if (error instanceof SessionTranscriptSnapshotUnavailableError) {
    return new RequestError(-32010, error.message, {
      errorKind: 'transcript_snapshot_unavailable',
      sessionId,
    });
  }
  if (error instanceof SessionTranscriptTooLargeError) {
    return new RequestError(-32011, error.message, {
      errorKind: 'transcript_too_large',
      sessionId,
      snapshotSize: error.snapshotSize,
      maxBytes: error.maxBytes,
      ...(error.dimension !== 'snapshot' ? { dimension: error.dimension } : {}),
      ...(error.measuredBytes !== undefined
        ? { measuredBytes: error.measuredBytes }
        : {}),
      ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
    });
  }
  if (error instanceof SessionTranscriptPageTooLargeError) {
    addDaemonRequestAttribute(
      'qwen-code.daemon.session_restore.envelope_limit_reason',
      'bytes',
    );
    return new RequestError(-32012, error.message, {
      errorKind: 'transcript_page_too_large',
      sessionId,
      pageBytes: error.pageBytes,
      maxBytes: error.maxBytes,
    });
  }
  if (error instanceof HistoryReplayLimitError) {
    addDaemonRequestAttribute(
      'qwen-code.daemon.session_restore.envelope_limit_reason',
      error.reason,
    );
    return new RequestError(-32012, error.message, {
      errorKind: 'transcript_page_too_large',
      sessionId,
      reason: error.reason,
      observed: error.observed,
      limit: error.limit,
    });
  }
  return error;
}

// Unpaged bulk session/load envelopes (`replay.kind === 'all'`) have no page
// size and historically relied on the 64 MiB NDJSON frame ceiling
// (`DAEMON_ACP_NDJSON_LIMITS.maxFrameBytes`). Keep only a small wrapper margin
// here; the complete response (including artifactSnapshot and config data) is
// checked against the same frame ceiling before it is returned.
// 日本語
// ページ分割しない一括の session/load エンベロープ（`replay.kind === 'all'`）にはページサイズが無く、
// 従来は 64 MiB の NDJSON フレーム上限（`DAEMON_ACP_NDJSON_LIMITS.maxFrameBytes`）に頼っていた。
// ここでは包み（wrapper）分の小さな余白だけを差し引く。レスポンス全体（artifactSnapshot や設定データを
// 含む）は返却前に同じフレーム上限と照合される。
// 【補足】NDJSON = 改行区切り JSON。1 メッセージ（1 フレーム）がこの上限を超えると接続側で受け取れない。
const LOAD_RESPONSE_FRAME_MARGIN_BYTES = 4 * 1024;
export const UNPAGED_BULK_LOAD_REPLAY_MAX_BYTES =
  DAEMON_ACP_NDJSON_LIMITS.maxFrameBytes - LOAD_RESPONSE_FRAME_MARGIN_BYTES;

function assertLoadResponseFitsFrame(
  sessionId: string,
  response: LoadSessionResponse,
): void {
  const frameBytes = Buffer.byteLength(JSON.stringify(response), 'utf8');
  const limit =
    DAEMON_ACP_NDJSON_LIMITS.maxFrameBytes - LOAD_RESPONSE_FRAME_MARGIN_BYTES;
  if (frameBytes > limit) {
    throw new HistoryReplayLimitError(sessionId, 'bytes', frameBytes, limit);
  }
}

function validateLoadReplayEnvelope(
  sessionId: string,
  envelope: BridgeLoadReplayEnvelope,
  maxBytes: number = LOAD_REPLAY_MAX_BYTES,
): void {
  if (envelope.updates.length > LOAD_REPLAY_MAX_UPDATES) {
    throw new HistoryReplayLimitError(
      sessionId,
      'updates',
      envelope.updates.length,
      LOAD_REPLAY_MAX_UPDATES,
    );
  }
  const pageBytes = Buffer.byteLength(JSON.stringify(envelope), 'utf8');
  if (pageBytes > maxBytes) {
    throw new HistoryReplayLimitError(sessionId, 'bytes', pageBytes, maxBytes);
  }
}

/**
 * Append the Goal updates a load publishes after its replayed page, unless
 * that would take the page over the limits it was cut to. Returns whether
 * they were appended: a page already at a limit ships without them rather
 * than failing the load, and the caller delivers them another way.
 *
 * 日本語
 * load（セッション読み込み）が再生ページの後に送るゴール（Goal）更新を追記する。ただし、ページを
 * 切り出したときの上限を超える場合は追記しない。追記したかどうかを返す。既に上限に達したページは
 * load を失敗させる代わりに更新なしで送り、呼び出し元が別の方法で更新を届ける。
 */
function appendGoalUpdatesWithinLimits(
  sessionId: string,
  envelope: BridgeLoadReplayEnvelope,
  goalUpdates: readonly SessionUpdate[],
  maxBytes: number = LOAD_REPLAY_MAX_BYTES,
): boolean {
  if (goalUpdates.length === 0) return true;
  const withGoal = {
    ...envelope,
    updates: [...envelope.updates, ...goalUpdates],
  };
  try {
    validateLoadReplayEnvelope(sessionId, withGoal, maxBytes);
  } catch (error) {
    if (!(error instanceof HistoryReplayLimitError)) throw error;
    debugLogger.debug(
      `Kept ${goalUpdates.length} Goal update(s) off a full replay page: ${error.message}`,
    );
    return false;
  }
  envelope.updates = withGoal.updates;
  return true;
}

function replayGoalBootstrap(
  projection:
    | SessionRestoreProjection
    | SessionLiveRestoreProjection
    | undefined,
): ReturnType<typeof HistoryReplayer.v2GoalBootstrap> {
  if (projection && !('runtime' in projection)) {
    const sourceUuid = projection.goalRecoverySourceUuid;
    if (!sourceUuid) return undefined;
    if (
      projection.replay?.records.some((record) => record.uuid === sourceUuid)
    ) {
      return undefined;
    }
    const replay = projection.replay?.replay;
    if (isObjectRecord(replay)) {
      const bootstrap = HistoryReplayer.v2GoalBootstrap(
        replay['goalState'],
        replay['goalCause'],
      );
      if (bootstrap) return bootstrap;
    }
    const sourceRecord = projection.goalRecords?.find(
      (record) => record.uuid === sourceUuid,
    );
    if (sourceRecord?.subtype === 'goal_state') {
      const payload = isObjectRecord(sourceRecord.systemPayload)
        ? sourceRecord.systemPayload
        : undefined;
      return HistoryReplayer.v2GoalBootstrap(
        payload?.['snapshot'],
        payload?.['cause'],
      );
    }
    return undefined;
  }
  const sourceUuid = projection?.replay?.goalRecoverySourceUuid;
  if (!projection?.replay || !sourceUuid) return undefined;
  if (projection.replay.records.some((record) => record.uuid === sourceUuid)) {
    return undefined;
  }
  const goalBootstrapRecords = projection.replay.goalBootstrapRecords ?? [];
  const sourceRecord = goalBootstrapRecords.find(
    (record) => record.uuid === sourceUuid,
  );
  if (sourceRecord?.subtype === 'goal_state') {
    const payload = isObjectRecord(sourceRecord.systemPayload)
      ? sourceRecord.systemPayload
      : undefined;
    return HistoryReplayer.v2GoalBootstrap(
      payload?.['snapshot'],
      payload?.['cause'],
    );
  }
  return undefined;
}

function replayInitialGoalState(
  projection: SessionRestoreProjection | undefined,
): {
  initialGoalState?: NonNullable<
    Parameters<HistoryReplayer['replay']>[2]
  >['initialGoalState'];
  initialGoalCause?: NonNullable<
    Parameters<HistoryReplayer['replay']>[2]
  >['initialGoalCause'];
} {
  const replay = projection?.replay?.replay;
  if (!isObjectRecord(replay)) return {};
  const initialGoalState = parseGoalSnapshotV2(replay['goalState']);
  const initialGoalCause = parseGoalStateCause(replay['goalCause']);
  return {
    ...(initialGoalState ? { initialGoalState } : {}),
    ...(initialGoalCause ? { initialGoalCause } : {}),
  };
}

// 【補足】再生時にクライアントへ見せるチャット記録を選ぶ。サイドタスク（side_task）の起点を示す system レコードが
// あればそこから後ろだけを使い、親から継承（fork）した記録（`forkedFrom` 付き）を除く。起点が無ければ
// hideInheritedHistory が true のときだけ継承記録を除く。
// 【補足】現時点でこのファイル内に呼び出し元は無く、export して acpAgent.test.ts から直接テストされている。
export function selectVisibleHistoryRecords(
  records: ChatRecord[],
  hideInheritedHistory: boolean,
): ChatRecord[] {
  const sourceBoundary = records.findIndex(
    (record) =>
      record.type === 'system' &&
      record.subtype === 'session_source' &&
      isObjectRecord(record.systemPayload) &&
      record.systemPayload['sourceType'] === 'side_task',
  );
  // A persisted side-task source boundary is authoritative for every replay;
  // callers cannot opt inherited parent history back into that child session.
  // 日本語
  // 永続化されたサイドタスク（side task）の起点境界は、どの再生でも絶対的に優先される。呼び出し元が
  // 親から継承した履歴をその子セッションに戻して表示させることはできない。
  if (sourceBoundary >= 0) {
    return records
      .slice(sourceBoundary)
      .filter((record) => record.forkedFrom === undefined);
  }
  return hideInheritedHistory
    ? records.filter((record) => record.forkedFrom === undefined)
    : records;
}

interface SessionSource {
  sourceType: string;
  sourceId?: string;
  daemonOwnedStandaloneCreation?: true;
}

function getSessionSource(params: {
  _meta?: unknown;
}): SessionSource | undefined {
  const meta = isObjectRecord(params._meta) ? params._meta : undefined;
  const value = meta?.[SESSION_SOURCE_META_KEY];
  if (!isObjectRecord(value) || typeof value['sourceType'] !== 'string') {
    return undefined;
  }
  return {
    sourceType: value['sourceType'],
    ...(typeof value['sourceId'] === 'string'
      ? { sourceId: value['sourceId'] }
      : {}),
    ...(value[DAEMON_OWNED_STANDALONE_CREATION_KEY] === true
      ? { daemonOwnedStandaloneCreation: true }
      : {}),
  };
}

function shouldDeferMcpDiscovery(params: { _meta?: unknown }): boolean {
  const meta = isObjectRecord(params._meta) ? params._meta : undefined;
  return meta?.[WORKTREE_MCP_DEFER_META_KEY] === true;
}

function getLoadReplayPageSize(params: LoadSessionRequest): number | undefined {
  const meta = isObjectRecord(params._meta) ? params._meta : undefined;
  const value = meta?.[LOAD_REPLAY_PAGE_SIZE_META_KEY];
  if (value === undefined) return undefined;
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 1 ||
    (value as number) > SESSION_TRANSCRIPT_MAX_LIMIT
  ) {
    throw RequestError.invalidParams(
      undefined,
      `Invalid load replay page size; expected 1..${SESSION_TRANSCRIPT_MAX_LIMIT}`,
    );
  }
  return value as number;
}

function normalizeRequestedBranchName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return normalized || undefined;
}
function createHiddenWorkspaceMemoryConfig(config: Config): Config {
  return new Proxy(config, {
    get(target, prop) {
      if (prop === 'getChatRecordingService') {
        return () => undefined;
      }
      if (prop === 'getTranscriptPath') {
        return () => '';
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function collapseForkDirective(directive: string, maxLength: number): string {
  const oneLine = directive.replace(/\s+/g, ' ').trim();
  return oneLine.length > maxLength
    ? `${oneLine.slice(0, maxLength - 3)}…`
    : oneLine;
}

function deriveForkDescription(directive: string): string {
  return collapseForkDirective(directive, 60);
}

function truncateForkDirectiveForHistory(directive: string): string {
  return collapseForkDirective(directive, 200);
}

function hasFailedDisplayStatus(
  display: unknown,
): display is { status: 'failed' } {
  return (
    display !== null &&
    typeof display === 'object' &&
    'status' in display &&
    (display as { status?: unknown }).status === 'failed'
  );
}
/**
 * Env-var candidates per auth method, used by `buildAuthPreflightCell` for
 * a side-effect-free presence check. Mirrors `AUTH_ENV_MAPPINGS` from
 * `core/src/models/constants.ts` (which isn't on the public package
 * surface). Keep in sync if a new provider is added there. Any auth method
 * not listed here surfaces as `status: 'unknown'` on the cell rather than
 * a false `auth_env_error` — full validation happens at session start.
 *
 * Drift detection: `AUTH_PREFLIGHT_AUDITED_AUTH_TYPES` below lists every
 * `AuthType` enum value that has been triaged for this map (either keyed
 * here, or explicitly waived for non-env-based auth like qwen-oauth). The
 * paired test `AUTH_PREFLIGHT_AUDITED_AUTH_TYPES covers every AuthType`
 * walks the public enum and fails CI when core adds a new auth method
 * without a deliberate decision here.
 *
 * 日本語
 * 認証方式ごとの環境変数候補。`buildAuthPreflightCell` が副作用なしで「設定されているか」を確認する
 * ために使う。`core/src/models/constants.ts` の `AUTH_ENV_MAPPINGS`（パッケージ公開面に無い）を写した
 * もので、そちらに新しいプロバイダーが追加されたら同期すること。ここに無い認証方式は、誤った
 * `auth_env_error` ではなく `status: 'unknown'` として表示される（完全な検証はセッション開始時）。
 *
 * ずれ（drift）検出: 下の `AUTH_PREFLIGHT_AUDITED_AUTH_TYPES` が、このマップについて確認済みの
 * `AuthType` 列挙値（ここにキーがあるか、qwen-oauth のような環境変数ベースでない認証として明示的に
 * 免除されたもの）をすべて列挙する。対になるテストが公開列挙型を走査し、core が新しい認証方式を
 * 追加したのにここで判断されていなければ CI を失敗させる。
 * 【注意: 実装との差異】`AUTH_PREFLIGHT_AUDITED_AUTH_TYPES` という定数は存在しない。実際には
 * 下の `AUTH_PREFLIGHT_WAIVED_AUTH_TYPES`（免除リスト）と本マップのキーの和で網羅性を判定しており、
 * そのテストは packages/cli/src/acp-integration/authPreflight.test.ts にある。
 */
export const AUTH_PREFLIGHT_ENV_KEYS: Readonly<
  Record<string, readonly string[]>
> = {
  openai: ['OPENAI_API_KEY'],
  'openai-responses': ['OPENAI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  gemini: ['GEMINI_API_KEY'],
  'vertex-ai': ['GOOGLE_API_KEY'],
};

/**
 * Auth methods deliberately not env-keyed (e.g. OAuth-based, credential
 * file). Listed here so the drift test recognizes them as triaged-but-
 * waived rather than a missing entry.
 *
 * 日本語
 * 意図的に環境変数と結び付けていない認証方式（OAuth ベースや認証情報ファイルなど）。ずれ検出テストが
 * これらを「確認済みだが免除」と認識し、登録漏れと誤判定しないようにここに列挙する。
 */
export const AUTH_PREFLIGHT_WAIVED_AUTH_TYPES: ReadonlySet<string> = new Set([
  'qwen-oauth',
  'qwen-subscription',
]);

type QwenMemorySettings = {
  enableManagedAutoMemory: boolean;
  enableManagedAutoDream: boolean;
  enableAutoSkill: boolean;
  autoSkillConfirm: boolean;
  enableTeamMemory: boolean;
  enableTeamMemorySync: boolean;
};

type QwenMemoryPaths = {
  userMemoryFile: string;
  projectMemoryFile: string;
  autoMemoryDir: string;
};

type QwenSettingsScope = 'user' | 'workspace';
type QwenSettingValue = string | number | boolean | string[] | undefined;
type QwenMcpTransport = 'stdio' | 'http' | 'sse';
type QwenHookEvent = HookEventName;

type QwenCoreSettingKey =
  | 'model.name'
  | 'fastModel'
  | 'general.outputLanguage'
  | 'general.language'
  | 'tools.approvalMode'
  | 'general.vimMode'
  | 'general.enableAutoUpdate'
  | 'general.showSessionRecap'
  | 'general.sessionRecapAwayThresholdMinutes'
  | 'general.terminalBell'
  | 'general.notificationMode'
  | 'general.gitCoAuthor.commit'
  | 'general.gitCoAuthor.pr'
  | 'general.defaultFileEncoding'
  | 'context.fileFiltering.respectGitIgnore'
  | 'context.fileFiltering.respectQwenIgnore'
  | 'context.fileFiltering.enableFuzzySearch'
  | 'memory.enableManagedAutoMemory'
  | 'memory.enableManagedAutoDream'
  | 'memory.enableAutoSkill'
  | 'memory.autoSkillConfirm'
  | 'memory.enableTeamMemory'
  | 'memory.enableTeamMemorySync'
  | 'disableAllHooks';

type QwenMcpServerConfig = {
  transport: QwenMcpTransport;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  httpUrl?: string;
  url?: string;
  headers?: Record<string, string>;
  timeout?: number;
  versionNegotiation?: 'auto' | 'legacy';
  appResourceMaxBytes?: number;
  appResourceTimeoutMs?: number;
  trust?: boolean;
  description?: string;
  includeTools?: string[];
  excludeTools?: string[];
  extensionName?: string;
};

type QwenHookConfig = {
  type: 'command' | 'http';
  command?: string;
  url?: string;
  headers?: Record<string, string>;
  allowedEnvVars?: string[];
  name?: string;
  description?: string;
  timeout?: number;
  env?: Record<string, string>;
  async?: boolean;
  once?: boolean;
  statusMessage?: string;
  shell?: 'bash' | 'powershell';
};

type QwenHookDefinition = {
  matcher?: string;
  sequential?: boolean;
  hooks: QwenHookConfig[];
};

const QWEN_CORE_SETTING_DEFINITIONS = {
  'model.name': { type: 'string' },
  fastModel: { type: 'string' },
  'general.outputLanguage': { type: 'string' },
  'general.language': { type: 'string' },
  'tools.approvalMode': {
    type: 'enum',
    values: APPROVAL_MODES,
  },
  'general.vimMode': { type: 'boolean' },
  'general.enableAutoUpdate': { type: 'boolean' },
  'general.showSessionRecap': { type: 'boolean' },
  'general.sessionRecapAwayThresholdMinutes': { type: 'number', min: 1 },
  'general.terminalBell': { type: 'boolean' },
  'general.notificationMode': {
    type: 'enum',
    values: ['all', 'task-complete'],
  },
  'general.gitCoAuthor.commit': { type: 'boolean' },
  'general.gitCoAuthor.pr': { type: 'boolean' },
  'general.defaultFileEncoding': {
    type: 'enum',
    values: ['utf-8', 'utf-8-bom'],
  },
  'context.fileFiltering.respectGitIgnore': { type: 'boolean' },
  'context.fileFiltering.respectQwenIgnore': { type: 'boolean' },
  'context.fileFiltering.enableFuzzySearch': { type: 'boolean' },
  'memory.enableManagedAutoMemory': { type: 'boolean' },
  'memory.enableManagedAutoDream': { type: 'boolean' },
  'memory.enableAutoSkill': { type: 'boolean' },
  'memory.autoSkillConfirm': { type: 'boolean' },
  'memory.enableTeamMemory': { type: 'boolean' },
  'memory.enableTeamMemorySync': { type: 'boolean' },
  disableAllHooks: { type: 'boolean' },
} as const satisfies Record<
  QwenCoreSettingKey,
  {
    type: 'string' | 'number' | 'boolean' | 'enum';
    min?: number;
    values?: readonly string[];
  }
>;

const QWEN_CORE_SETTING_KEYS = Object.keys(
  QWEN_CORE_SETTING_DEFINITIONS,
) as QwenCoreSettingKey[];

const QWEN_HOOK_EVENTS = Object.values(HookEventName) as QwenHookEvent[];

const DEFAULT_QWEN_MEMORY_SETTINGS: QwenMemorySettings = {
  enableManagedAutoMemory: true,
  enableManagedAutoDream: true,
  enableAutoSkill: false,
  autoSkillConfirm: true,
  enableTeamMemory: false,
  enableTeamMemorySync: false,
};

const QWEN_MEMORY_SETTING_KEYS = [
  'enableManagedAutoMemory',
  'enableManagedAutoDream',
  'enableAutoSkill',
  'autoSkillConfirm',
  'enableTeamMemory',
  'enableTeamMemorySync',
] as const satisfies ReadonlyArray<keyof QwenMemorySettings>;

function normalizeQwenMemorySettings(value: unknown): QwenMemorySettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ...DEFAULT_QWEN_MEMORY_SETTINGS };
  }

  const record = value as Record<string, unknown>;
  return {
    enableManagedAutoMemory:
      typeof record['enableManagedAutoMemory'] === 'boolean'
        ? record['enableManagedAutoMemory']
        : DEFAULT_QWEN_MEMORY_SETTINGS.enableManagedAutoMemory,
    enableManagedAutoDream:
      typeof record['enableManagedAutoDream'] === 'boolean'
        ? record['enableManagedAutoDream']
        : DEFAULT_QWEN_MEMORY_SETTINGS.enableManagedAutoDream,
    enableAutoSkill:
      typeof record['enableAutoSkill'] === 'boolean'
        ? record['enableAutoSkill']
        : DEFAULT_QWEN_MEMORY_SETTINGS.enableAutoSkill,
    autoSkillConfirm:
      typeof record['autoSkillConfirm'] === 'boolean'
        ? record['autoSkillConfirm']
        : DEFAULT_QWEN_MEMORY_SETTINGS.autoSkillConfirm,
    enableTeamMemory:
      typeof record['enableTeamMemory'] === 'boolean'
        ? record['enableTeamMemory']
        : DEFAULT_QWEN_MEMORY_SETTINGS.enableTeamMemory,
    enableTeamMemorySync:
      typeof record['enableTeamMemorySync'] === 'boolean'
        ? record['enableTeamMemorySync']
        : DEFAULT_QWEN_MEMORY_SETTINGS.enableTeamMemorySync,
  };
}

function toRecord(value: unknown): Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readOptionalString(
  value: unknown,
  fieldName: string,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw RequestError.invalidParams(
      undefined,
      `Invalid ${fieldName}: expected string`,
    );
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readRequiredString(value: unknown, fieldName: string): string {
  const stringValue = readOptionalString(value, fieldName);
  if (!stringValue) {
    throw RequestError.invalidParams(
      undefined,
      `Invalid or missing ${fieldName}`,
    );
  }
  return stringValue;
}

function readStringArray(value: unknown, fieldName: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw RequestError.invalidParams(
      undefined,
      `Invalid ${fieldName}: expected string[]`,
    );
  }
  return Array.from(
    new Set(
      value
        .map((item) => {
          if (typeof item !== 'string') {
            throw RequestError.invalidParams(
              undefined,
              `Invalid ${fieldName}: expected string[]`,
            );
          }
          return item.trim();
        })
        .filter(Boolean),
    ),
  );
}

function readPositiveNumber(
  value: unknown,
  fieldName: string,
): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw RequestError.invalidParams(
      undefined,
      `Invalid ${fieldName}: expected positive number`,
    );
  }
  return value;
}

function readProviderAdvancedConfig(
  value: unknown,
): ProviderSetupInputs['advancedConfig'] | undefined {
  if (value === undefined || value === null) return undefined;
  const record = toRecord(value);
  if (
    record['enableThinking'] !== undefined &&
    typeof record['enableThinking'] !== 'boolean'
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid advancedConfig.enableThinking: expected boolean',
    );
  }
  const multimodalRecord = toRecord(record['multimodal']);
  const multimodal: NonNullable<
    ProviderSetupInputs['advancedConfig']
  >['multimodal'] = {};
  for (const key of ['image', 'video', 'audio', 'pdf'] as const) {
    const flag = multimodalRecord[key];
    if (flag !== undefined) {
      if (typeof flag !== 'boolean') {
        throw RequestError.invalidParams(
          undefined,
          `Invalid advancedConfig.multimodal.${key}: expected boolean`,
        );
      }
      multimodal[key] = flag;
    }
  }
  const contextWindowSize = readPositiveNumber(
    record['contextWindowSize'],
    'advancedConfig.contextWindowSize',
  );
  const maxTokens = readPositiveNumber(
    record['maxTokens'],
    'advancedConfig.maxTokens',
  );

  const advancedConfig: NonNullable<ProviderSetupInputs['advancedConfig']> = {
    ...(typeof record['enableThinking'] === 'boolean'
      ? { enableThinking: record['enableThinking'] }
      : {}),
    ...(Object.keys(multimodal).length > 0 ? { multimodal } : {}),
    ...(contextWindowSize ? { contextWindowSize } : {}),
    ...(maxTokens ? { maxTokens } : {}),
  };

  return Object.keys(advancedConfig).length > 0 ? advancedConfig : undefined;
}

function resolveProviderDocumentationUrl(
  config: ProviderConfig,
  baseUrl: string,
): string | undefined {
  if (typeof config.documentationUrl === 'string') {
    return config.documentationUrl;
  }
  if (typeof config.documentationUrl === 'function') {
    try {
      return config.documentationUrl(baseUrl);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function readSettingsEnv(
  settings: LoadedSettings,
  envKey: string | undefined,
): string | undefined {
  if (!envKey) return undefined;
  const env = toRecord((settings.merged as Record<string, unknown>)['env']);
  const value = env[envKey];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function resolveProviderEnvKey(
  config: ProviderConfig,
  protocol: ProviderConfig['protocol'],
  baseUrl: string,
): string | undefined {
  try {
    return typeof config.envKey === 'function'
      ? config.envKey(protocol, baseUrl)
      : config.envKey;
  } catch {
    return undefined;
  }
}

function readExistingAdvancedConfig(
  model: ProviderModelConfig | undefined,
): Record<string, unknown> | undefined {
  const generationConfig = toRecord(model?.generationConfig);
  const extraBody = toRecord(generationConfig['extra_body']);
  const advancedConfig: Record<string, unknown> = {};
  if (typeof extraBody['enable_thinking'] === 'boolean') {
    advancedConfig['enableThinking'] = extraBody['enable_thinking'];
  }
  if (typeof generationConfig['contextWindowSize'] === 'number') {
    advancedConfig['contextWindowSize'] = generationConfig['contextWindowSize'];
  }
  return Object.keys(advancedConfig).length > 0 ? advancedConfig : undefined;
}

function readExistingProviderConfig(
  config: ProviderConfig,
  settings: LoadedSettings,
): Record<string, unknown> | undefined {
  const existing = findExistingProviderModels(
    config,
    (settings.merged as Record<string, unknown>)['modelProviders'] as
      | Record<string, unknown>
      | undefined,
    settings.merged.providerProtocol,
    {
      authType: settings.merged.security?.auth?.selectedType,
      id: settings.merged.model?.name,
      baseUrl: settings.merged.model?.baseUrl,
    },
  );
  const firstModel = existing?.models[0];
  const protocol = existing?.protocol ?? config.protocol;
  const baseUrl =
    typeof firstModel?.baseUrl === 'string'
      ? firstModel.baseUrl
      : resolveBaseUrl(config);
  const envKey =
    typeof firstModel?.envKey === 'string'
      ? firstModel.envKey
      : resolveProviderEnvKey(config, protocol, baseUrl);
  const apiKey = readSettingsEnv(settings, envKey);
  const hasExistingConfig = !!apiKey || !!existing;

  if (!hasExistingConfig) return undefined;

  const advancedConfig = readExistingAdvancedConfig(firstModel);

  return {
    protocol:
      protocol === AuthType.USE_OPENAI_RESPONSES
        ? AuthType.USE_OPENAI
        : protocol,
    ...(protocol === AuthType.USE_OPENAI ||
    protocol === AuthType.USE_OPENAI_RESPONSES
      ? {
          wireApi:
            firstModel?.wireApi ??
            (protocol === AuthType.USE_OPENAI_RESPONSES
              ? 'responses'
              : 'chat-completions'),
        }
      : {}),
    baseUrl: sanitizeProviderBaseUrl(baseUrl),
    // Never serialize the raw secret over the ACP wire. Expose only whether a
    // key is stored; the client can omit `apiKey` on connect to keep it.
    // 日本語
    // 生の秘密情報（API キー）を ACP の通信路に絶対に載せない。キーが保存済みかどうかだけを公開し、
    // クライアントは connect 時に `apiKey` を省略すれば既存のキーを維持できる。
    ...(apiKey ? { hasApiKey: true } : {}),
    ...(existing
      ? {
          modelIds: existing.models
            .filter(
              (model) =>
                model.baseUrl === firstModel?.baseUrl &&
                model.envKey === firstModel?.envKey,
            )
            .map((model) => model.id),
        }
      : {}),
    ...(advancedConfig ? { advancedConfig } : {}),
  };
}

// Resolves the raw, stored API key for a provider for server-side use only
// (never serialized to the client). Used so `qwen/providers/connect` can keep
// the existing key when the client updates other fields without resubmitting it.
// 日本語
// プロバイダーの保存済み API キー（生の値）をサーバー側専用で解決する（クライアントには決して
// シリアライズしない）。クライアントがキーを再送せずに他の項目だけ更新したとき、
// `qwen/providers/connect` が既存キーを維持できるようにするために使う。
function resolveExistingProviderApiKey(
  config: ProviderConfig,
  settings: LoadedSettings,
  protocol: ProviderConfig['protocol'],
  baseUrl: string,
  modelIds: string[],
): string | undefined {
  const ownsModel = resolveOwnsModel(config);
  const canonicalProtocol =
    protocol === AuthType.USE_OPENAI_RESPONSES ? AuthType.USE_OPENAI : protocol;
  const candidates = getModelsForProviderProtocol(
    settings.merged.modelProviders,
    canonicalProtocol,
    settings.merged.providerProtocol,
  ).filter(
    (model) =>
      model.baseUrl === baseUrl &&
      model.envKey &&
      (ownsModel?.(model) || config.mergeModelsByIdentity) &&
      modelIds.includes(model.id) &&
      tryResolveModelProtocol(canonicalProtocol, model) === protocol,
  );
  // Keep the first entry per model id (scan order) so this resolver agrees
  // with buildInstallPlan's first-wins identity match.
  // 日本語: モデル ID ごとに（走査順で）最初のエントリだけを残す。buildInstallPlan の
  // 「先勝ち」の同一性判定とこのリゾルバーの結果を一致させるため。
  const matched = candidates.filter(
    (model, index) =>
      candidates.findIndex((entry) => entry.id === model.id) === index,
  );
  // Service-role models (imageOnly/voiceOnly) carry their own suffixed env key,
  // so a reconnect reads the key of the conversation model being connected and
  // only falls back to service entries when no conversation model matched.
  // 日本語
  // サービス用途のモデル（imageOnly/voiceOnly）は接尾辞付きの独自の環境変数キーを持つ。そのため
  // 再接続では接続対象の会話用モデルのキーを読み、会話用モデルが一致しないときだけサービス用
  // エントリにフォールバックする。
  const conversation = matched.filter(
    (model) => !model.imageOnly && !model.voiceOnly && !model.realtimeOnly,
  );
  if (
    !conversation.length &&
    modelIds.some((id) => !matched.some((model) => model.id === id))
  ) {
    return readSettingsEnv(
      settings,
      resolveProviderEnvKey(config, canonicalProtocol, baseUrl),
    );
  }
  const keys = new Set(
    (conversation.length ? conversation : matched).map((model) => model.envKey),
  );
  if (keys.size === 1) return readSettingsEnv(settings, [...keys][0]);
  if (keys.size > 1) return undefined;
  return readSettingsEnv(
    settings,
    resolveProviderEnvKey(config, canonicalProtocol, baseUrl),
  );
}

function serializeProviderConfig(
  config: ProviderConfig,
  settings: LoadedSettings,
): Record<string, unknown> {
  const defaultProtocol = config.protocolOptions?.[0] ?? config.protocol;
  const defaultBaseUrl =
    config.baseUrl === undefined
      ? getDefaultBaseUrlForProtocol(defaultProtocol)
      : resolveBaseUrl(config);
  const existingConfig = readExistingProviderConfig(config, settings);

  return {
    id: config.id,
    label: config.label,
    description: config.description,
    protocol: config.protocol,
    protocolOptions: config.protocolOptions ?? [],
    baseUrl: config.baseUrl,
    baseUrlPlaceholder:
      config.baseUrl === undefined ? defaultBaseUrl : undefined,
    defaultModelIds: getDefaultModelIds(config),
    models: config.models ?? [],
    modelsEditable: config.modelsEditable === true || !config.models,
    showAdvancedConfig: config.showAdvancedConfig === true,
    apiKeyPlaceholder: config.apiKeyPlaceholder,
    documentationUrl: resolveProviderDocumentationUrl(config, defaultBaseUrl),
    uiGroup: config.uiGroup ?? 'third-party',
    uiLabels: config.uiLabels,
    ...(existingConfig ? { existingConfig } : {}),
  };
}

function readProviderSetupInputs(
  config: ProviderConfig,
  params: Record<string, unknown>,
  resolveExistingApiKey?: (
    protocol: ProviderConfig['protocol'],
    baseUrl: string,
    modelIds: string[],
  ) => string | undefined,
): ProviderSetupInputs {
  const protocol = readOptionalString(params['protocol'], 'protocol') as
    | AuthType
    | undefined;
  if (
    protocol &&
    protocol !== config.protocol &&
    !config.protocolOptions?.includes(protocol)
  ) {
    throw RequestError.invalidParams(
      undefined,
      `Invalid protocol for provider "${config.id}"`,
    );
  }

  const wireApi = params['wireApi'] as ModelWireApi | undefined;
  let effectiveProtocol: AuthType;
  try {
    effectiveProtocol = resolveModelProtocol(protocol ?? config.protocol, {
      wireApi,
    })!;
  } catch (error) {
    throw RequestError.invalidParams(
      undefined,
      error instanceof Error ? error.message : String(error),
    );
  }

  let baseUrl = resolveBaseUrl(
    config,
    readOptionalString(params['baseUrl'], 'baseUrl'),
  ).trim();
  if (!baseUrl && config.baseUrl === undefined) {
    // Default to the EFFECTIVE route's endpoint: a Responses selection dials
    // the /v1-less default, so deriving from the raw bucket protocol would
    // persist the Chat Completions endpoint on the Responses wire.
    // 日本語
    // 既定値は「実際に使う経路」のエンドポイントにする。Responses API を選んだ場合は /v1 なしの
    // 既定 URL に接続するので、生のバケットのプロトコルから導くと Responses 通信に Chat Completions
    // 用のエンドポイントを保存してしまう。
    baseUrl = getDefaultBaseUrlForProtocol(effectiveProtocol);
  }
  if (!baseUrl) {
    throw RequestError.invalidParams(
      undefined,
      `Invalid or missing baseUrl for provider "${config.id}"`,
    );
  }

  const defaultModelIds = getDefaultModelIds(config);
  const modelIds = readStringArray(params['modelIds'], 'modelIds');
  const resolvedModelIds = modelIds.length > 0 ? modelIds : defaultModelIds;
  if (resolvedModelIds.length === 0) {
    throw RequestError.invalidParams(
      undefined,
      `Invalid or missing modelIds for provider "${config.id}"`,
    );
  }

  // `apiKey` is optional on update: when the client omits it (e.g. it only
  // received `hasApiKey` from the list response), fall back to the stored key.
  // 日本語
  // 更新時の `apiKey` は任意。クライアントが省略した場合（一覧レスポンスで `hasApiKey` しか受け取って
  // いない等）は保存済みのキーにフォールバックする。
  // 【補足】`??`（Null 合体演算子）は左辺が null/undefined のときだけ右辺を評価する。
  const apiKey =
    readOptionalString(params['apiKey'], 'apiKey') ??
    resolveExistingApiKey?.(effectiveProtocol, baseUrl, resolvedModelIds);
  if (!apiKey) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing apiKey');
  }
  const apiKeyError = config.validateApiKey?.(apiKey, baseUrl);
  if (apiKeyError) {
    throw RequestError.invalidParams(undefined, apiKeyError);
  }

  const advancedConfig = readProviderAdvancedConfig(params['advancedConfig']);

  return {
    ...(protocol ? { protocol } : {}),
    ...(wireApi ? { wireApi } : {}),
    baseUrl,
    apiKey,
    modelIds: resolvedModelIds,
    ...(advancedConfig ? { advancedConfig } : {}),
  };
}

function readProviderConnectScope(value: unknown): SettingScope | undefined {
  if (value === undefined) return undefined;
  if (value === 'user') return SettingScope.User;
  if (value === 'workspace') return SettingScope.Workspace;
  throw RequestError.invalidParams(
    undefined,
    'Invalid scope for provider connect',
  );
}

function getNestedSettingValue(
  source: Record<string, unknown>,
  key: QwenCoreSettingKey,
): QwenSettingValue {
  let current: unknown = source;
  for (const segment of key.split('.')) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  if (
    typeof current === 'string' ||
    typeof current === 'number' ||
    typeof current === 'boolean' ||
    Array.isArray(current)
  ) {
    return current as QwenSettingValue;
  }
  return undefined;
}

function readCoreSettingValues(
  source: Record<string, unknown>,
): Partial<Record<QwenCoreSettingKey, QwenSettingValue>> {
  const values: Partial<Record<QwenCoreSettingKey, QwenSettingValue>> = {};
  for (const key of QWEN_CORE_SETTING_KEYS) {
    const value = getNestedSettingValue(source, key);
    if (value !== undefined) {
      // Aux-model selectors persist as `authType:id\0baseUrl`; the suffix
      // can embed userinfo credentials and must not reach the ACP client.
      // 日本語
      // 補助モデル（aux model）の選択値は `authType:id\0baseUrl` 形式で保存される。後半の baseUrl には
      // userinfo（`user:pass@host` 形式）の認証情報が含まれ得るので、ACP クライアントに渡してはならない。
      values[key] =
        typeof value === 'string' && isAuxModelSelectorSettingKey(key)
          ? publicAuxModelSelectorValue(value)
          : value;
    }
  }
  return values;
}

/**
 * Folds a raw `tools.approvalMode` settings value into the mode
 * unrestricted live sessions must converge on. Parseable values are
 * normalized exactly the way boot accepts them (parseApprovalModeValue
 * trims, lowercases, and maps the legacy `auto_edit`/`autoedit` aliases), so
 * reload convergence agrees with the settings file for every boot-accepted
 * spelling. A MISSING or falsy key folds to AUTO — the same default
 * loadCliConfig derives in either case — so a key deletion reaches live
 * sessions on reload instead of pinning a stale privileged mode until daemon
 * restart.
 * A PRESENT but unparseable value returns undefined: boot rejects that file
 * outright (loadCliConfig has no catch around parseApprovalModeValue), so
 * folding it to AUTO would silently escalate the approval gate for every
 * live session; the reload loop keeps sessions on their current modes until
 * the file is corrected. Restricted (safe/bare) sessions ignore the file at
 * boot entirely; the reload loop converges them on DEFAULT separately.
 *
 * 日本語
 * 設定ファイルの生の `tools.approvalMode` 値を、制限なしの稼働中セッションが収束すべき承認モードに
 * 畳み込む（fold）。解析可能な値は起動時と全く同じ方法で正規化する（parseApprovalModeValue が
 * 前後空白の除去・小文字化・旧エイリアス `auto_edit`/`autoedit` の変換を行う）ので、起動時に受理される
 * あらゆる表記について、再読み込み時の収束結果が設定ファイルと一致する。
 * キーが「無い」または falsy の場合は AUTO に畳み込む（loadCliConfig がどちらの場合も導く既定値と
 * 同じ）。これにより、キーを削除したことが再読み込みで稼働中セッションに反映され、デーモン再起動まで
 * 古い特権モードが残り続けることを防ぐ。
 * キーが「有る」が解析できない値の場合は undefined を返す。起動時はそのファイルを丸ごと拒否する
 * （loadCliConfig は parseApprovalModeValue を catch していない）ので、それを AUTO に畳み込むと
 * すべての稼働中セッションの承認ゲートを黙って緩めてしまう。再読み込みループはファイルが直るまで
 * 各セッションを現在のモードのままにする。制限付き（safe/bare）セッションは起動時にファイルを
 * 完全に無視し、再読み込みループが別途 DEFAULT に収束させる。
 * 【補足】承認モード（ApprovalMode）はツール実行前にユーザー確認を求めるかを決める権限設定。
 */
function foldReloadApprovalMode(raw: unknown): ApprovalMode | undefined {
  if (!raw) {
    return ApprovalMode.AUTO;
  }
  if (typeof raw === 'string') {
    try {
      return parseApprovalModeValue(raw);
    } catch {
      // Present but unparseable: boot would reject the file (see above).
      // 日本語: 値はあるが解析不能。起動時ならこのファイルは拒否される（上記参照）。
    }
  }
  return undefined;
}

/**
 * True when a session's config derives from a restricted mode: safe/bare
 * sessions ignore `tools.approvalMode` at boot (loadCliConfig pins them to
 * DEFAULT), so reload must never converge them on a file-derived mode.
 *
 * 日本語
 * セッションの設定が制限モード由来なら true。safe/bare セッションは起動時に `tools.approvalMode` を
 * 無視する（loadCliConfig が DEFAULT に固定する）ので、再読み込みでファイル由来のモードに収束させては
 * ならない。
 * 【補足】`config.isSafeMode?.()` はオプショナルチェーンによるメソッド呼び出しで、メソッドが未定義
 * （テスト用のモック等）なら呼ばずに undefined になる。
 */
function isRestrictedApprovalModeConfig(config: Config): boolean {
  return config.isSafeMode?.() === true || config.getBareMode?.() === true;
}

export function normalizeCoreSettingValue(
  key: QwenCoreSettingKey,
  value: unknown,
): QwenSettingValue {
  const definition = QWEN_CORE_SETTING_DEFINITIONS[key];
  switch (definition.type) {
    case 'boolean':
      if (typeof value !== 'boolean') {
        throw RequestError.invalidParams(undefined, `${key} must be a boolean`);
      }
      return value;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw RequestError.invalidParams(undefined, `${key} must be a number`);
      }
      if (definition.min !== undefined && value < definition.min) {
        throw RequestError.invalidParams(
          undefined,
          `${key} must be at least ${definition.min}`,
        );
      }
      return value;
    case 'enum': {
      const values = definition.values as readonly string[] | undefined;
      if (typeof value !== 'string' || !values?.includes(value)) {
        throw RequestError.invalidParams(
          undefined,
          `${key} must be one of ${values?.join(', ')}`,
        );
      }
      return value;
    }
    case 'string': {
      if (value === undefined) return undefined;
      if (typeof value !== 'string') {
        throw RequestError.invalidParams(undefined, `${key} must be a string`);
      }
      // Strip control characters (incl. newlines) from string settings. Some
      // are embedded verbatim into instruction files / prompts — e.g.
      // general.outputLanguage is written into output-language.md, loaded as a
      // system instruction — where an embedded newline could forge a new
      // instruction line (persistent prompt injection).
      // 日本語
      // 文字列設定から制御文字（改行を含む）を除去する。一部の設定は指示ファイルやプロンプトに
      // そのまま埋め込まれる（例: general.outputLanguage は output-language.md に書かれ、システム指示
      // として読み込まれる）。そこに改行が入ると新しい指示行を偽造できてしまう（永続的な
      // プロンプトインジェクション）。
      // eslint-disable-next-line no-control-regex
      const controlChars = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
      const sanitized = value.replace(controlChars, ' ').trim();
      // An input that is entirely control/whitespace chars (e.g. '\n') trims to
      // ''. For settings like model.name an empty string has different
      // semantics from undefined (a literal empty value vs. falling back to the
      // default), so collapse the empty result to undefined.
      // 日本語
      // 制御文字・空白だけの入力（例: '\n'）は trim すると '' になる。model.name のような設定では
      // 空文字列と undefined の意味が異なる（文字どおり空の値か、既定値へのフォールバックか）ので、
      // 空の結果は undefined にまとめる。
      return sanitized || undefined;
    }
    default:
      throw RequestError.invalidParams(
        undefined,
        `${key} has an unsupported setting type`,
      );
  }
}

function normalizeStringArray(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw RequestError.invalidParams(undefined, 'Expected an array of strings');
  }
  return value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean);
}

function normalizeStringRecord(
  value: unknown,
): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const record = toRecord(value);
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(record)) {
    if (typeof item === 'string' && key.trim()) {
      result[key.trim()] = item;
    }
  }
  return result;
}

function normalizeOptionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  let numberValue: number;
  if (typeof value === 'number') {
    numberValue = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    numberValue = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  } else {
    numberValue = Number.NaN;
  }
  if (!Number.isInteger(numberValue) || numberValue <= 0) {
    throw RequestError.invalidParams(undefined, 'Expected a positive integer');
  }
  return numberValue;
}

function toMcpAppResourceLimit(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function normalizeMcpServerConfig(value: unknown): QwenMcpServerConfig {
  const input = toRecord(value);
  const transport = input['transport'];
  if (transport !== 'stdio' && transport !== 'http' && transport !== 'sse') {
    throw RequestError.invalidParams(
      undefined,
      'MCP transport must be stdio, http, or sse',
    );
  }

  const server: QwenMcpServerConfig = { transport };
  const description = input['description'];
  if (typeof description === 'string' && description.trim()) {
    server.description = description.trim();
  }
  const cwd = input['cwd'];
  if (typeof cwd === 'string' && cwd.trim()) server.cwd = cwd.trim();
  const timeout = normalizeOptionalNumber(input['timeout']);
  if (timeout !== undefined) server.timeout = timeout;
  const versionNegotiation = toMcpVersionNegotiation(
    input['versionNegotiation'],
  );
  if (
    input['versionNegotiation'] !== undefined &&
    versionNegotiation === undefined
  ) {
    throw RequestError.invalidParams(
      undefined,
      'MCP versionNegotiation must be auto or legacy',
    );
  }
  server.versionNegotiation = versionNegotiation;
  server.appResourceMaxBytes = toMcpAppResourceLimit(
    input['appResourceMaxBytes'],
  );
  server.appResourceTimeoutMs = toMcpAppResourceLimit(
    input['appResourceTimeoutMs'],
  );
  if (typeof input['trust'] === 'boolean') server.trust = input['trust'];
  server.includeTools = normalizeStringArray(input['includeTools']);
  server.excludeTools = normalizeStringArray(input['excludeTools']);

  if (transport === 'stdio') {
    const command = input['command'];
    if (typeof command !== 'string' || !command.trim()) {
      throw RequestError.invalidParams(
        undefined,
        'Stdio MCP servers require a command',
      );
    }
    server.command = command.trim();
    server.args = normalizeStringArray(input['args']);
    server.env = normalizeStringRecord(input['env']);
    return server;
  }

  const urlKey = transport === 'http' ? 'httpUrl' : 'url';
  const url = input[urlKey];
  if (typeof url !== 'string' || !url.trim()) {
    throw RequestError.invalidParams(
      undefined,
      `${transport.toUpperCase()} MCP servers require a URL`,
    );
  }
  if (transport === 'http') server.httpUrl = url.trim();
  else server.url = url.trim();
  server.headers = normalizeStringRecord(input['headers']);
  return server;
}

function toStoredMcpServerConfig(
  server: QwenMcpServerConfig,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of [
    'timeout',
    'versionNegotiation',
    'appResourceMaxBytes',
    'appResourceTimeoutMs',
    'trust',
    'description',
    'includeTools',
    'excludeTools',
  ] as const) {
    if (server[key] !== undefined) result[key] = server[key];
  }
  if (server.transport === 'stdio') {
    result['command'] = server.command;
    if (server.args !== undefined) result['args'] = server.args;
    if (server.cwd !== undefined) result['cwd'] = server.cwd;
    if (server.env !== undefined) result['env'] = server.env;
  } else if (server.transport === 'http') {
    result['httpUrl'] = server.httpUrl;
    if (server.headers !== undefined) result['headers'] = server.headers;
  } else {
    result['url'] = server.url;
    if (server.headers !== undefined) result['headers'] = server.headers;
  }
  return result;
}

function toMcpServerConfig(value: unknown): QwenMcpServerConfig | undefined {
  const server = toRecord(value);
  if (typeof server['httpUrl'] === 'string') {
    return {
      transport: 'http',
      httpUrl: server['httpUrl'],
      headers: normalizeStringRecord(server['headers']),
      timeout: normalizeOptionalNumber(server['timeout']),
      versionNegotiation: toMcpVersionNegotiation(server['versionNegotiation']),
      appResourceMaxBytes: toMcpAppResourceLimit(server['appResourceMaxBytes']),
      appResourceTimeoutMs: toMcpAppResourceLimit(
        server['appResourceTimeoutMs'],
      ),
      trust: typeof server['trust'] === 'boolean' ? server['trust'] : undefined,
      description:
        typeof server['description'] === 'string'
          ? server['description']
          : undefined,
      includeTools: normalizeStringArray(server['includeTools']),
      excludeTools: normalizeStringArray(server['excludeTools']),
      extensionName:
        typeof server['extensionName'] === 'string'
          ? server['extensionName']
          : undefined,
    };
  }
  if (typeof server['url'] === 'string') {
    return {
      transport: 'sse',
      url: server['url'],
      headers: normalizeStringRecord(server['headers']),
      timeout: normalizeOptionalNumber(server['timeout']),
      versionNegotiation: toMcpVersionNegotiation(server['versionNegotiation']),
      appResourceMaxBytes: toMcpAppResourceLimit(server['appResourceMaxBytes']),
      appResourceTimeoutMs: toMcpAppResourceLimit(
        server['appResourceTimeoutMs'],
      ),
      trust: typeof server['trust'] === 'boolean' ? server['trust'] : undefined,
      description:
        typeof server['description'] === 'string'
          ? server['description']
          : undefined,
      includeTools: normalizeStringArray(server['includeTools']),
      excludeTools: normalizeStringArray(server['excludeTools']),
      extensionName:
        typeof server['extensionName'] === 'string'
          ? server['extensionName']
          : undefined,
    };
  }
  if (typeof server['command'] === 'string') {
    return {
      transport: 'stdio',
      command: server['command'],
      args: normalizeStringArray(server['args']),
      cwd: typeof server['cwd'] === 'string' ? server['cwd'] : undefined,
      env: normalizeStringRecord(server['env']),
      timeout: normalizeOptionalNumber(server['timeout']),
      versionNegotiation: toMcpVersionNegotiation(server['versionNegotiation']),
      appResourceMaxBytes: toMcpAppResourceLimit(server['appResourceMaxBytes']),
      appResourceTimeoutMs: toMcpAppResourceLimit(
        server['appResourceTimeoutMs'],
      ),
      trust: typeof server['trust'] === 'boolean' ? server['trust'] : undefined,
      description:
        typeof server['description'] === 'string'
          ? server['description']
          : undefined,
      includeTools: normalizeStringArray(server['includeTools']),
      excludeTools: normalizeStringArray(server['excludeTools']),
      extensionName:
        typeof server['extensionName'] === 'string'
          ? server['extensionName']
          : undefined,
    };
  }
  return undefined;
}

function toMcpVersionNegotiation(
  value: unknown,
): 'auto' | 'legacy' | undefined {
  return value === 'auto' || value === 'legacy' ? value : undefined;
}

function redactSecretRecord(
  record: Record<string, string> | undefined,
): Record<string, string> | undefined {
  return record
    ? Object.fromEntries(
        Object.keys(record).map((key) => [key, REDACTED_MCP_SECRET]),
      )
    : record;
}

function restoreSecretRecord(
  incoming: Record<string, string> | undefined,
  prior: unknown,
): Record<string, string> | undefined {
  if (!incoming) return incoming;
  const priorRecord = toRecord(prior);
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value !== REDACTED_MCP_SECRET) {
      result[key] = value;
      continue;
    }
    const priorValue = priorRecord[key];
    if (typeof priorValue === 'string') result[key] = priorValue;
  }
  return result;
}

// Hooks carry the same secret classes as MCP servers — command-hook `env`
// (tokens passed to scripts) and http-hook `headers` (auth). Mask them in the
// settings response and restore them on write, mirroring the MCP scheme.
// 日本語
// フック（hooks）も MCP サーバーと同種の秘密情報を持つ。command フックの `env`（スクリプトに渡す
// トークン）と http フックの `headers`（認証）。設定レスポンスではこれらをマスクし、書き込み時に
// 元の値へ復元する（MCP の方式と同じ）。
function redactHookSecrets(hook: QwenHookDefinition): QwenHookDefinition {
  return {
    ...hook,
    hooks: hook.hooks.map((config) => ({
      ...config,
      ...(config.env ? { env: redactSecretRecord(config.env) } : {}),
      ...(config.headers
        ? { headers: redactSecretRecord(config.headers) }
        : {}),
    })),
  };
}

function restoreRedactedHookSecrets(
  hook: QwenHookDefinition,
  prior: Record<string, unknown>,
): QwenHookDefinition {
  const priorHooks = Array.isArray(prior['hooks'])
    ? (prior['hooks'] as unknown[])
    : [];
  return {
    ...hook,
    hooks: hook.hooks.map((config, i) => {
      const priorConfig = toRecord(priorHooks[i]);
      return {
        ...config,
        ...(config.env
          ? { env: restoreSecretRecord(config.env, priorConfig['env']) }
          : {}),
        ...(config.headers
          ? {
              headers: restoreSecretRecord(
                config.headers,
                priorConfig['headers'],
              ),
            }
          : {}),
      };
    }),
  };
}

function readMcpServers(
  source: Record<string, unknown>,
  scope: QwenSettingsScope | 'extension',
): Array<{
  name: string;
  scope: QwenSettingsScope | 'extension';
  server: QwenMcpServerConfig;
}> {
  const servers = toRecord(source['mcpServers']);
  return Object.entries(servers)
    .map(([name, value]) => {
      try {
        const server = toMcpServerConfig(value);
        // Never expose stdio env or http/sse auth headers in plaintext in the
        // settings response — they routinely hold API keys / tokens.
        // 日本語: stdio の env や http/sse の認証ヘッダーを設定レスポンスに平文で出さない。
        // これらには API キーやトークンが入っていることが多い。
        return server
          ? { name, scope, server: redactMcpServerSecrets(server) }
          : undefined;
      } catch (error) {
        debugLogger.warn(
          `Skipping malformed MCP server config [${scope}:${name}]:`,
          error,
        );
        return undefined;
      }
    })
    .filter(
      (
        entry,
      ): entry is {
        name: string;
        scope: QwenSettingsScope | 'extension';
        server: QwenMcpServerConfig;
      } => !!entry,
    );
}

function isHookEvent(value: unknown): value is QwenHookEvent {
  return (
    typeof value === 'string' &&
    QWEN_HOOK_EVENTS.includes(value as QwenHookEvent)
  );
}

function normalizeHookConfig(value: unknown): QwenHookConfig {
  const input = toRecord(value);
  const type = input['type'];
  if (type !== 'command' && type !== 'http') {
    throw RequestError.invalidParams(
      undefined,
      'Hook type must be command or http',
    );
  }
  const config: QwenHookConfig = { type };
  if (type === 'command') {
    const command = input['command'];
    if (typeof command !== 'string' || !command.trim()) {
      throw RequestError.invalidParams(
        undefined,
        'Command hooks require a command',
      );
    }
    config.command = command.trim();
    config.env = normalizeStringRecord(input['env']);
    if (typeof input['async'] === 'boolean') config.async = input['async'];
    const shell = input['shell'];
    if (shell === 'bash' || shell === 'powershell') config.shell = shell;
  } else {
    const url = input['url'];
    if (typeof url !== 'string' || !url.trim()) {
      throw RequestError.invalidParams(undefined, 'HTTP hooks require a URL');
    }
    config.url = url.trim();
    config.headers = normalizeStringRecord(input['headers']);
    config.allowedEnvVars = normalizeStringArray(input['allowedEnvVars']);
    if (typeof input['once'] === 'boolean') config.once = input['once'];
  }
  const timeout = normalizeOptionalNumber(input['timeout']);
  if (timeout !== undefined) config.timeout = timeout;
  for (const key of ['name', 'description', 'statusMessage'] as const) {
    const item = input[key];
    if (typeof item === 'string' && item.trim()) {
      config[key] = item.trim();
    }
  }
  return config;
}

function normalizeHookDefinition(value: unknown): QwenHookDefinition {
  const input = toRecord(value);
  const hooks = input['hooks'];
  if (!Array.isArray(hooks) || hooks.length === 0) {
    throw RequestError.invalidParams(
      undefined,
      'Hook definition requires at least one hook',
    );
  }
  const definition: QwenHookDefinition = {
    hooks: hooks.map(normalizeHookConfig),
  };
  if (typeof input['matcher'] === 'string') {
    definition.matcher = input['matcher'];
  }
  if (typeof input['sequential'] === 'boolean') {
    definition.sequential = input['sequential'];
  }
  return definition;
}

function readHooks(
  source: Record<string, unknown>,
  scope: QwenSettingsScope | 'extension',
  extensionName?: string,
): Array<{
  event: QwenHookEvent;
  scope: QwenSettingsScope | 'extension';
  index: number;
  hook: QwenHookDefinition;
  extensionName?: string;
}> {
  const hooksRoot = toRecord(source['hooks']);
  const entries: Array<{
    event: QwenHookEvent;
    scope: QwenSettingsScope | 'extension';
    index: number;
    hook: QwenHookDefinition;
    extensionName?: string;
  }> = [];
  for (const event of QWEN_HOOK_EVENTS) {
    const eventHooks = hooksRoot[event];
    if (!Array.isArray(eventHooks)) continue;
    eventHooks.forEach((hookValue, index) => {
      try {
        entries.push({
          event,
          scope,
          index,
          hook: redactHookSecrets(normalizeHookDefinition(hookValue)),
          extensionName,
        });
      } catch (error) {
        debugLogger.warn(
          `Skipping malformed hook entry [${scope}:${event}:${index}]:`,
          error,
        );
      }
    });
  }
  return entries;
}

function toSettingsScope(scope: unknown): SettingScope {
  if (scope === 'workspace') return SettingScope.Workspace;
  if (scope === 'user') return SettingScope.User;
  throw RequestError.invalidParams(
    undefined,
    'scope must be user or workspace',
  );
}

function readScopeSettings(
  settings: LoadedSettings,
  scope: QwenSettingsScope,
): Record<string, unknown> {
  return settings.forScope(toSettingsScope(scope)).settings as Record<
    string,
    unknown
  >;
}

async function resolvePreferredMemoryFile(
  dir: string,
  fallbackFilename: string,
): Promise<string> {
  for (const filename of getAllMemoryFilenames()) {
    const filePath = path.join(dir, filename);
    try {
      await fs.access(filePath);
      return filePath;
    } catch {
      // Try the next configured file name.
      // 日本語: 次に設定されているファイル名を試す。
    }
  }

  return path.join(dir, fallbackFilename);
}

async function resolveQwenMemoryPaths(params: {
  cwd: string;
  autoMemoryDir: string;
}): Promise<QwenMemoryPaths> {
  const fallbackFilename = getAllMemoryFilenames()[0] ?? 'QWEN.md';
  const userMemoryFile = await resolvePreferredMemoryFile(
    Storage.getGlobalQwenDir(),
    fallbackFilename,
  );
  const projectMemoryFile = await resolvePreferredMemoryFile(
    params.cwd,
    fallbackFilename,
  );
  // Resolve-only: `getMemoryPaths` is a read query, so it must not create
  // files or directories as a side effect (the old code ran ensureMemoryFile
  // + fs.mkdir on every call, including against a client-controlled
  // projectRoot). Callers that write memory are responsible for ensuring the
  // target exists.
  // 日本語
  // 解決のみ: `getMemoryPaths` は読み取り系の問い合わせなので、副作用としてファイルやディレクトリを
  // 作ってはならない（旧コードは呼ばれるたびに ensureMemoryFile と fs.mkdir を実行しており、
  // クライアントが指定した projectRoot に対しても行っていた）。メモリを書き込む側の呼び出し元が
  // 対象の存在を保証する責任を持つ。
  return {
    userMemoryFile,
    projectMemoryFile,
    autoMemoryDir: params.autoMemoryDir,
  };
}

/**
 * Reverse tool channel (issue #5626, Phase 2). Deliver one JSON-RPC MCP frame
 * for a client-hosted (extension) MCP server UP to the parent serve process
 * over the `qwen/control/client_mcp/message` ext-method, returning the
 * client-hosted server's correlated reply. Shared by the bootstrap
 * (workspace-level) sender in `runAcpAgent` and the per-session sender
 * (`buildClientMcpSender`).
 *
 * The parent's `BridgeClient.extMethod` wraps the reply in `{ payload }`
 * (notifications resolve with a synthetic ack in the same envelope). A missing
 * `connection` (frame arrived before the ACP connection was wired) or a missing
 * `payload` (contract break / older parent) surfaces as a transport error so
 * the agent's MCP client fails fast instead of hanging.
 *
 * 日本語
 * 逆方向のツールチャネル（issue #5626, フェーズ 2）。クライアント側（拡張機能）でホストされている
 * MCP サーバー宛ての JSON-RPC MCP フレームを 1 つ、ext メソッド `qwen/control/client_mcp/message`
 * 経由で親の serve プロセスへ「上向きに」送り、そのサーバーからの対応する返信を返す。
 * `runAcpAgent` 内のブートストラップ（ワークスペース単位）の送信器と、セッション単位の送信器
 * （`buildClientMcpSender`）の両方から共有される。
 *
 * 親の `BridgeClient.extMethod` は返信を `{ payload }` で包む（通知の場合も同じ包みで合成の ack を
 * 返す）。`connection` が無い（ACP 接続の配線前にフレームが届いた）場合や `payload` が無い（契約違反・
 * 古い親）場合はトランスポートエラーとして表面化させ、エージェントの MCP クライアントがハングせず
 * 即座に失敗するようにする。
 */
// Exported for unit tests (error branches); not part of the public agent API.
// 日本語: ユニットテスト（エラー分岐）のために export しているだけで、エージェントの公開 API ではない。
export async function deliverClientMcpMessage(
  connection: AgentSideConnection | undefined,
  serverName: string,
  message: JSONRPCMessage,
  sessionId?: string,
): Promise<JSONRPCMessage> {
  if (!connection) {
    throw new Error(
      `client MCP server '${serverName}' has no ACP connection yet`,
    );
  }
  const response = await connection.extMethod(
    SERVE_CONTROL_EXT_METHODS.clientMcpMessage,
    {
      server: serverName,
      payload: message,
      ...(sessionId ? { sessionId } : {}),
    },
  );
  const payload = (response as { payload?: unknown })['payload'];
  if (payload === undefined || payload === null) {
    throw new Error(
      `client_mcp/message returned no payload for server '${serverName}'`,
    );
  }
  return payload as JSONRPCMessage;
}

/**
 * Build the ACP child's side of the managed guard. It carries no provider
 * endpoint or credential; those remain in the daemon. The private parent
 * validates the session and active prompt before calling its provider.
 *
 * 日本語
 * Managed ガード（外部ツールガード）の ACP 子プロセス側を構築する。ここにはプロバイダーの
 * エンドポイントも認証情報も持たせず、それらはデーモン側に留まる。プライベートな親プロセスが、
 * セッションと実行中プロンプトを検証してからプロバイダーを呼ぶ。
 * 【補足】戻り値の ToolInvocationGuard は、ツール実行前に毎回呼ばれる非同期関数（許可/拒否を判定）。
 */
export function createManagedExternalToolGuard(
  connection: AgentSideConnection,
  options: { externalProviderAttached: boolean } = {
    externalProviderAttached: false,
  },
): ToolInvocationGuard {
  return async (context) => {
    // With only the daemon's built-in policy attached there is no external
    // provider to consult: every non-shell tool is structurally allowed,
    // so resolve locally instead of paying a serialized child-daemon-child
    // round trip on every tool call. The shell-executing tools still go to
    // the daemon because they are the only ones the built-in policy inspects.
    // 日本語
    // デーモン組み込みのポリシーしか付いていない場合、問い合わせるべき外部プロバイダーは無い。
    // シェル以外のツールは構造上すべて許可なので、ツール呼び出しのたびに「子→デーモン→子」の
    // 直列往復をするのではなくローカルで判定する。シェルを実行するツールだけは、組み込みポリシーが
    // 検査する唯一の対象なので引き続きデーモンへ送る。
    if (
      !options.externalProviderAttached &&
      !SHELL_EXECUTING_TOOL_NAMES.has(context.toolName)
    ) {
      return { allowed: true };
    }
    const invocation = context.invocationContext;
    if (!invocation && options.externalProviderAttached) {
      throw new Error(
        'Managed external tool guard requires a runtime invocation context.',
      );
    }
    // Subagent reasoning loops, cron turns, background notifications, and
    // resumed background agents run without an invocation context by design.
    // Under the built-in policy alone the daemon only needs the session
    // identity, so fall back to the scheduler-owned session id and skip the
    // prompt binding instead of denying every shell call those paths make.
    // 日本語
    // サブエージェントの推論ループ、cron のターン、バックグラウンド通知、再開されたバックグラウンド
    // エージェントは、設計上「呼び出しコンテキスト」なしで動く。組み込みポリシーだけならデーモンが
    // 必要とするのはセッションの識別情報だけなので、スケジューラ所有のセッション ID にフォールバック
    // し、プロンプトとの紐付けは省略する（そうしないと、それらの経路のシェル呼び出しがすべて拒否される）。
    const sessionId = invocation?.sessionId ?? context.sessionId;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new Error(
        'Managed external tool guard requires a session identity.',
      );
    }
    if (context.signal.aborted) {
      throw new DOMException('Tool invocation aborted', 'AbortError');
    }
    let rejectOnAbort: ((error: Error) => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectOnAbort = reject;
    });
    const onAbort = () =>
      rejectOnAbort?.(
        new DOMException('Tool invocation aborted', 'AbortError'),
      );
    context.signal.addEventListener('abort', onAbort, { once: true });
    // Close the check-to-listener race: AbortSignal does not replay an abort
    // event to a listener added after the signal has already transitioned.
    // 日本語
    // 「確認してからリスナー登録」の間の競合を塞ぐ。AbortSignal は、既に中断状態になった後に
    // 追加されたリスナーには abort イベントを再送しないため、登録直後に aborted を自分で確認する。
    if (context.signal.aborted) onAbort();
    try {
      const response = await Promise.race([
        connection.extMethod(
          SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare,
          {
            sessionId,
            ...(invocation ? { promptId: invocation.promptId } : {}),
            toolCallId: context.callId,
            toolName: context.toolName,
            arguments: context.args,
            ...(context.permissionChecked === true
              ? { permissionChecked: true }
              : {}),
            // A sub-agent pinned to a worktree executes here, not in the
            // session's own directory; the host validates this before use.
            // 日本語: worktree に固定されたサブエージェントはセッション自身のディレクトリではなく
            // ここで実行される。ホストは使用前にこの値を検証する。
            ...(typeof context.cwd === 'string' && context.cwd.length > 0
              ? { invocationCwd: context.cwd }
              : {}),
          },
        ),
        aborted,
      ]);
      const keys = Object.keys(response);
      if (
        typeof response['allowed'] !== 'boolean' ||
        keys.some((key) => key !== 'allowed' && key !== 'reason')
      ) {
        throw new Error(
          'Managed external tool guard returned an invalid reply.',
        );
      }
      if (response['allowed']) {
        if (Object.hasOwn(response, 'reason')) {
          throw new Error(
            'Managed external tool guard allow reply contains a reason.',
          );
        }
        return { allowed: true };
      }
      const reason = response['reason'];
      if (reason === undefined) return { allowed: false };
      if (!isValidExternalToolGuardDenialReason(reason)) {
        throw new Error(
          'Managed external tool guard denial reason is invalid.',
        );
      }
      return { allowed: false, reason };
    } finally {
      context.signal.removeEventListener('abort', onAbort);
    }
  };
}

interface RuntimeMcpRequest {
  name: string;
  runtimeClientId: string;
}

interface RuntimeMcpAddRequest extends RuntimeMcpRequest {
  config: MCPServerConfig;
}

function readRuntimeMcpRequest(
  params: Record<string, unknown>,
): RuntimeMcpRequest {
  const name = params['name'];
  if (typeof name !== 'string' || name.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing name');
  }
  if (!isValidServerName(name)) {
    throw RequestError.invalidParams(
      undefined,
      'Server name must be ≤256 chars, alphanumeric + underscore/hyphen, and not a reserved JS property name',
    );
  }
  const originatorClientId = params['originatorClientId'];
  return {
    name,
    runtimeClientId:
      typeof originatorClientId === 'string' && originatorClientId.length > 0
        ? originatorClientId
        : 'daemon',
  };
}

function readRuntimeMcpAddRequest(
  params: Record<string, unknown>,
): RuntimeMcpAddRequest {
  const request = readRuntimeMcpRequest(params);
  const config = params['config'];
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing config');
  }
  // Runtime callers cannot grant trust, inject credentials, change tool
  // filters, or choose a process working directory.
  // 日本語
  // ランタイム経由の呼び出し元は、信頼（trust）の付与、認証情報の注入、ツールフィルタの変更、
  // プロセスの作業ディレクトリの選択をできない。
  // 【補足】分割代入で `trust: _trust` のように取り出して捨てることで、残り（rest）から危険な項目を除外している。
  const {
    trust: _trust,
    authProviderType: _auth,
    includeTools: _inc,
    excludeTools: _exc,
    cwd: _cwd,
    env: _env,
    oauth: _oauth,
    headers: _headers,
    type: _type,
    [CLIENT_MCP_OVER_WS_CONFIG_FLAG]: clientMcpOverWs,
    ...safeConfig
  } = config as ClientMcpOverWsRuntimeConfig;
  if (clientMcpOverWs === true) {
    (safeConfig as Record<string, unknown>)['type'] = 'sdk';
  }
  return {
    ...request,
    config: safeConfig as MCPServerConfig,
  };
}

function getRuntimeMcpManager(config: Config): McpClientManager {
  const manager = config.getToolRegistry()?.getMcpClientManager();
  if (!manager) {
    throw RequestError.internalError(
      undefined,
      'McpClientManager unavailable on this Config',
    );
  }
  return manager;
}

async function addRuntimeMcpServer(
  manager: McpClientManager,
  request: RuntimeMcpAddRequest,
): Promise<Record<string, unknown>> {
  try {
    return (await manager.addRuntimeMcpServer(
      request.name,
      request.config,
      request.runtimeClientId,
    )) as unknown as Record<string, unknown>;
  } catch (err) {
    if (err instanceof McpBudgetWouldExceedError) {
      throw new RequestError(-32099, err.message, {
        errorKind: err.code,
        serverName: err.serverName,
      });
    }
    if (err instanceof McpServerSpawnFailedError) {
      throw new RequestError(-32099, err.message, {
        errorKind: err.code,
        serverName: err.serverName,
        ...err.details,
      });
    }
    if (err instanceof InvalidMcpConfigError) {
      throw new RequestError(-32099, err.message, {
        errorKind: err.code,
        serverName: err.serverName,
        reason: err.reason,
      });
    }
    throw err;
  }
}

// 【補足】ACP モードのエントリポイント（packages/cli/src/llm.tsx から呼ばれる）。大まかな流れ:
// 1. 起動時に固定すべきフラグ（書き込みリース方式、実行エンジン、プライベート親の能力）を同期的に確定し、
//    機密の環境変数を process.env から消す。
// 2. ブートストラップ用（ワークスペース単位）の Config を初期化する（LLM 初期化や MCP 検出は省略）。
// 3. stdin/stdout を Web Streams に変換し、console 出力を stderr に逃がした上で `AgentSideConnection` を作り、
//    そのコールバックで QwenAgent を生成する（以降の JSON-RPC 要求は QwenAgent のメソッドに振り分けられる）。
// 4. SIGTERM/SIGINT や接続クローズ時に、SessionEnd フック → セッション破棄 → MCP プール排出 → runExitCleanup の順で
//    後片付けしてプロセスを終了する。
export async function runAcpAgent(
  config: Config,
  settings: LoadedSettings,
  argv: CliArgs,
  options?: {
    privateParentCapability?: string;
    conversationsRuntimeProvenance?: boolean;
    /** Accepted by the CLI entry point only from a private ACP parent. （CLI エントリポイントは、プライベートな ACP 親プロセスから起動された場合にのみ受け付ける） */
    executionEngine?: 'managed';
    /** Where a Managed host's sessions execute their tools. （Managed ホストのセッションがツールを実行する場所） */
    managedRuntimeEnvironment?: ConfigParameters['managedRuntimeEnvironment'];
    externalToolGuardRequired?: boolean;
    externalToolGuardProviderAttached?: boolean;
  },
) {
  if (config.getShellExecutionSandbox?.()) {
    throw new Error(
      'Tool execution sandbox does not support ACP sessions yet.',
    );
  }
  // Conversations-runtime provenance, accepted by the CLI entry point only in
  // ACP mode with the private parent capability present. Frozen for the
  // process lifetime alongside the writer-lease snapshot.
  // 日本語
  // Conversations ランタイムの出自（provenance）フラグ。CLI エントリポイントは、ACP モードかつ
  // プライベート親の能力（capability）がある場合にのみ受け付ける。書き込みリース（writer lease）の
  // スナップショットと同様、プロセスの生存期間中は固定される。
  const conversationsRuntimeProvenance =
    options?.conversationsRuntimeProvenance === true;
  const hostExecutionEngine: SessionExecutionEngine =
    options?.executionEngine ?? 'legacy';
  // Freeze the restart-required writer protocol before the first await.
  // Per-request settings reloads must not mix leased and legacy writers
  // within one ACP process lifetime. A Managed Session log requires the lease.
  // 日本語
  // 再起動が必要な書き込みプロトコルの選択を、最初の await より前に固定する。リクエスト単位の
  // 設定再読み込みで、1 つの ACP プロセスの生存期間内にリース方式と従来方式の書き込み器が
  // 混在してはならない。Managed セッションのログはリースを必須とする。
  // 【補足】await の後だと他のリクエスト処理が割り込み得るため、同期的に読み取って確定させている。
  const sessionWriterLeaseEnabledAtStartup =
    conversationsRuntimeProvenance ||
    hostExecutionEngine === 'managed' ||
    (typeof config.isSessionWriterLeaseEnabled === 'function'
      ? config.isSessionWriterLeaseEnabled()
      : settings.merged.experimental?.sessionWriterLease === true);
  const privateParentCapability =
    options === undefined
      ? process.env[PRIVATE_ACP_CAPABILITY_ENV]
      : options.privateParentCapability;
  delete process.env[PRIVATE_ACP_CAPABILITY_ENV];
  delete process.env[PRIVATE_EXTERNAL_TOOL_GUARD_ENV];
  delete process.env[PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV];
  delete process.env[EXTERNAL_TOOL_GUARD_TOKEN_ENV];
  const externalToolGuardRequired = options?.externalToolGuardRequired === true;
  const externalToolGuardProviderAttached =
    options?.externalToolGuardProviderAttached === true;
  if (externalToolGuardRequired && privateParentCapability === undefined) {
    throw new Error(
      'Required external tool guard is available only to a private managed ACP parent.',
    );
  }
  if (
    hostExecutionEngine === 'managed' &&
    privateParentCapability === undefined
  ) {
    throw new Error(
      'A Managed ACP host is available only to a private managed ACP parent.',
    );
  }

  // Reverse tool channel (issue #5626, Phase 2). Runtime-MCP-add targets the
  // BOOTSTRAP (workspace-level) config's `McpClientManager` — `this.config` in
  // the `workspaceMcpRuntimeAdd` handler — so a client-hosted MCP server's SDK
  // callback must be bound HERE, not only on per-session configs. The ACP
  // `connection` doesn't exist until `new AgentSideConnection` runs below, so
  // the sender is late-bound: it reads the connection lazily when the agent
  // first drives the client-hosted server. Filled synchronously by the
  // `AgentSideConnection` callback before any MCP frame can flow.
  // 日本語
  // 逆方向ツールチャネル（issue #5626, フェーズ 2）。ランタイムでの MCP 追加は、ブートストラップ
  // （ワークスペース単位）設定の `McpClientManager`（`workspaceMcpRuntimeAdd` ハンドラ内の
  // `this.config`）を対象とする。そのため、クライアントホスト型 MCP サーバーの SDK コールバックは
  // セッション単位の設定だけでなく「ここ」でも結び付ける必要がある。ACP の `connection` は下の
  // `new AgentSideConnection` が走るまで存在しないので、送信器は遅延束縛（late-bound）にして、
  // エージェントが初めてそのサーバーを駆動する時点で接続を参照する。MCP フレームが流れる前に
  // `AgentSideConnection` のコールバック内で同期的に代入される。
  let acpConnection: AgentSideConnection | undefined;
  const bootstrapClientMcpSender: SendSdkMcpMessage = (serverName, message) =>
    deliverClientMcpMessage(acpConnection, serverName, message);

  beginAcpBootstrapConfigProfiling();
  try {
    await config.initialize({
      skipLlmInitialization: true,
      skipFileWatching: true,
      // Bootstrap skips MCP discovery — each session runs its own
      // pool-routed discovery, so bootstrap-level spawns would be
      // redundant subprocess leaks (W119).
      // 日本語: ブートストラップでは MCP の検出（discovery）を省く。各セッションがプール経由の
      // 独自の検出を行うので、ブートストラップ段階での起動は冗長なサブプロセスのリークになる（W119）。
      skipMcpDiscovery: true,
      disableBundledGeneratedUi: true,
      // Bind the workspace-level manager's SDK callback so a runtime-added
      // client-hosted MCP server (#5626) round-trips over the parent WS.
      // 日本語: ワークスペース単位のマネージャーに SDK コールバックを結び付け、ランタイムで追加された
      // クライアントホスト型 MCP サーバー（#5626）が親の WebSocket 経由で往復できるようにする。
      sendSdkMcpMessage: bootstrapClientMcpSender,
    });
  } finally {
    endAcpBootstrapConfigProfiling();
  }
  // The ACP path exits llm.tsx before its startup-warning printing runs,
  // so config warnings (including initialize-time ones like the WebSearch
  // enablement notice) would otherwise vanish. stderr lands in the client's
  // logs without interfering with the ACP protocol on stdout.
  // Defensive `typeof` for tests that stub Config without getWarnings.
  // 日本語
  // ACP 経路は llm.tsx の起動時警告の表示処理より前に抜けるため、設定の警告（WebSearch 有効化の
  // 通知など初期化時のものを含む）がそのままでは消えてしまう。stderr に出せば ACP プロトコルが
  // 使う stdout を邪魔せずにクライアントのログへ残る。
  // `typeof` チェックは、getWarnings を持たない Config スタブを使うテストへの防御。
  const startupWarnings =
    typeof config.getWarnings === 'function' ? config.getWarnings() : [];
  for (const warning of startupWarnings) {
    process.stderr.write(`${warning}\n`);
  }
  const eventLoopMonitor = startEventLoopLagMonitor({
    suspendThresholdMs: ACP_EVENT_LOOP_STALL_RESTART_MS,
    onNewMaxStall: (maxMs) => {
      console.error(`[perf] acp agent event loop stall: max=${maxMs}ms`);
    },
  });

  let agentInstance: QwenAgent | undefined;
  let connection: AgentSideConnection;
  let output: ReturnType<typeof createAcpOutput>;
  markAcpStartup('transportSetupStart');
  try {
    output = createAcpOutput(process.stdout);
    const stdin = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;

    // Stdout is used to send messages to the client, so console.log/console.info
    // messages to stderr so that they don't interfere with ACP.
    // 日本語
    // stdout はクライアントへのメッセージ送信に使うので、console.log/console.info 等の出力は
    // ACP を妨げないよう stderr に回す。
    // 【補足】stdout に余計な文字が混ざると JSON-RPC（NDJSON）のフレームが壊れるため必須の処置。
    console.log = console.error;
    console.info = console.error;
    console.debug = console.error;

    let initializeRequestId: string | number | null | undefined;
    const pendingNewSessionRequestIds = new Set<string | number | null>();
    const stream = ndJsonStream(output.stream, stdin, {
      onMessageObserved: ({ direction, bytes, message }) => {
        if (direction === 'sent') {
          observeAcpToolResultWire(message, bytes);
        }
        if (
          direction === 'received' &&
          'id' in message &&
          'method' in message
        ) {
          if (message.method === 'session/new') {
            pendingNewSessionRequestIds.add(message.id);
          } else if (message.method === 'initialize') {
            initializeRequestId = message.id;
          }
          return;
        }
        if (
          direction === 'sent' &&
          'id' in message &&
          !('method' in message) &&
          pendingNewSessionRequestIds.delete(message.id) &&
          'result' in message &&
          typeof message.result === 'object' &&
          message.result !== null &&
          'sessionId' in message.result &&
          typeof message.result.sessionId === 'string'
        ) {
          const sessionId = message.result.sessionId;
          setImmediate(() => {
            const session = agentInstance
              ?.getActiveSessions()
              .find((candidate) => candidate.getId() === sessionId);
            const generator = session
              ?.getConfig()
              .getContentGenerator({ allowUninitialized: true });
            if (!generator) return;
            void preloadContentGenerator(generator).catch((error: unknown) => {
              debugLogger.debug(
                `[ACP] Session provider preload failed for ${sessionId}: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            });
          }).unref();
        }
        if (
          direction !== 'sent' ||
          initializeRequestId === undefined ||
          !('id' in message) ||
          'method' in message ||
          message.id !== initializeRequestId
        ) {
          return;
        }
        initializeRequestId = undefined;
        if ('result' in message) {
          void initializeTelemetry(config).then(() => {
            registerAcpEventLoopLagGauge(() => eventLoopMonitor.snapshot());
          });
        }
      },
    });
    connection = new AgentSideConnection((conn) => {
      acpConnection = conn;
      const managedToolInvocationGuard = externalToolGuardRequired
        ? createManagedExternalToolGuard(conn, {
            externalProviderAttached: externalToolGuardProviderAttached,
          })
        : undefined;
      agentInstance = new QwenAgent(
        config,
        settings,
        argv,
        conn,
        privateParentCapability,
        sessionWriterLeaseEnabledAtStartup,
        managedToolInvocationGuard,
        externalToolGuardProviderAttached,
        conversationsRuntimeProvenance,
        hostExecutionEngine,
        options?.managedRuntimeEnvironment,
      );
      return agentInstance;
    }, stream);
    markAcpStartup('transportSetupEnd');
    // Read at call time rather than captured: the connection sets
    // `agentInstance` when it builds the agent, and this runs first. The
    // inbox is bound by the first hosted session, but it has to be closed
    // on every path out — including a bare signal, which reaches neither
    // `disposeSessions` nor `finishManagedShutdown`.
    // 日本語
    // 値はキャプチャせず呼び出し時に読む。接続はエージェント構築時に `agentInstance` を設定するが、
    // この行の方が先に実行されるため。受信箱（inbox）は最初にホストされたセッションが結び付けるが、
    // あらゆる終了経路で閉じる必要がある（`disposeSessions` にも `finishManagedShutdown` にも
    // 到達しない素のシグナル終了も含む）。
    registerCleanup(() => agentInstance?.closePeerMessaging());
  } catch (err) {
    eventLoopMonitor.dispose();
    throw err;
  }

  // Both the SIGTERM handler and the IDE-initiated close path need
  // to drain the MCP pool before runExitCleanup. Single helper
  // closure keeps the timeout + log labels consistent.
  // 日本語
  // SIGTERM ハンドラと IDE 起点のクローズ経路の両方が、runExitCleanup の前に MCP プールを
  // 排出（drain）する必要がある。1 つのヘルパークロージャにまとめてタイムアウトとログのラベルを揃える。
  let drainPoolPromise: Promise<void> | undefined;
  const drainPoolBeforeExit = async (
    label: string,
    strict = false,
  ): Promise<void> => {
    if (!agentInstance) return;
    try {
      drainPoolPromise ??= agentInstance.shutdownMcpPool(8_000);
      await drainPoolPromise;
    } catch (err) {
      debugLogger.error(`[ACP] MCP pool drain (${label}) error:`, err);
      if (strict) throw err;
    }
  };

  let disposeSessionsPromise: Promise<void> | undefined;
  const disposeSessionsOnce = (): Promise<void> => {
    if (!agentInstance) return Promise.resolve();
    disposeSessionsPromise ??= agentInstance.disposeSessions();
    return disposeSessionsPromise;
  };

  // Handle SIGTERM/SIGINT for graceful shutdown.
  // Without this, signal handlers registered elsewhere in the CLI
  // (e.g., stdin raw mode restoration) override the default exit behavior,
  // causing the ACP process to ignore termination signals.
  // 日本語
  // SIGTERM/SIGINT を処理して正常終了（graceful shutdown）する。これが無いと、CLI の他所で登録された
  // シグナルハンドラ（stdin の raw モード復元など）が既定の終了動作を上書きし、ACP プロセスが
  // 終了シグナルを無視してしまう。
  let shuttingDown = false;
  let managedShutdownPromise: Promise<void> | undefined;
  let sessionEndPromise: Promise<void> | undefined;

  // Helper to fire SessionEnd hook once, preventing double-fire from both
  // shutdown handler path and connection.closed path.
  // 日本語: SessionEnd フックを一度だけ発火させるヘルパー。シャットダウンハンドラ経路と
  // connection.closed 経路の両方から二重に発火するのを防ぐ（Promise を保持して再利用する）。
  const fireSessionEndOnce = (
    reason: SessionEndReason,
    managedConfigs?: Config[],
  ): Promise<void> => {
    if (sessionEndPromise) return sessionEndPromise;

    sessionEndPromise = (async () => {
      const configs = new Set<Config>(managedConfigs ?? [config]);
      if (!managedConfigs) {
        const sessions = agentInstance?.getActiveSessions();
        if (sessions) {
          for (const session of sessions) {
            const sessionConfig = session.getConfig?.();
            if (sessionConfig) {
              configs.add(sessionConfig);
            }
          }
        }
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 30_000);
      timeout.unref();
      try {
        const results = await Promise.allSettled(
          [...configs].flatMap((cfg) => {
            const hookSystem = cfg.getHookSystem?.();
            if (
              cfg.getDisableAllHooks?.() ||
              !hookSystem ||
              typeof hookSystem.fireSessionEndEvent !== 'function' ||
              !cfg.hasHooksForEvent?.('SessionEnd')
            ) {
              return [];
            }
            return [
              Promise.resolve().then(() =>
                hookSystem.fireSessionEndEvent(reason, controller.signal),
              ),
            ];
          }),
        );
        const failures = results
          .filter(
            (result): result is PromiseRejectedResult =>
              result.status === 'rejected',
          )
          .map((result) => result.reason);
        // A SessionEnd hook that outlives the 30s budget is cancelled rather
        // than rejected: `fireSessionEndEvent` resolves to `undefined` for a
        // cancelled hook (the `{ success: false, outcome: 'cancelled' }`
        // result never rejects), so `Promise.allSettled` cannot observe it and
        // `failures` above stays empty. Detect the abort directly so the
        // cancellation is recorded at all, instead of the CLI exiting 0 as
        // though every hook had run. What recording it buys depends on the
        // caller: the throw below is gated on `managedConfigs`, so a managed
        // shutdown turns it into a non-zero exit while an unmanaged one gets
        // the warning line only.
        // 日本語
        // 30 秒の予算を超えた SessionEnd フックは reject ではなく「キャンセル」になる。
        // `fireSessionEndEvent` はキャンセルされたフックに対して `undefined` で resolve する
        // （`{ success: false, outcome: 'cancelled' }` は reject しない）ので、`Promise.allSettled` では
        // 検知できず上の `failures` は空のままになる。そこで中断を直接検出し、全フックが実行されたかの
        // ように CLI が終了コード 0 で終わるのではなく、キャンセルを記録する。記録の効果は呼び出し元次第で、
        // 下の throw は `managedConfigs` がある場合に限るため、managed のシャットダウンでは非ゼロ終了に
        // なり、非 managed では警告行が出るだけになる。
        if (controller.signal.aborted) {
          failures.push(
            new Error(
              'SessionEnd hook did not complete within 30s (cancelled)',
            ),
          );
        }
        for (const failure of failures) {
          debugLogger.warn(
            `SessionEnd hook failed: ${failure instanceof Error ? failure.message : String(failure)}`,
          );
        }
        if (managedConfigs && failures.length > 0) {
          throw new AggregateError(failures, 'SessionEnd hook shutdown failed');
        }
      } finally {
        clearTimeout(timeout);
      }
    })();
    return sessionEndPromise;
  };

  const shutdownManagedAgent = (
    reason: SessionEndReason,
    label: string,
  ): Promise<void> => {
    if (managedShutdownPromise) return managedShutdownPromise;
    const agent = agentInstance;
    if (!agent?.isTrustedManagedParent()) {
      return Promise.reject(
        new Error('Managed shutdown requires a trusted private parent'),
      );
    }
    const terminal = agent.beginManagedShutdown();
    managedShutdownPromise = (async () => {
      const failures: unknown[] = [];
      try {
        await terminal.writerShutdown;
      } catch (error) {
        failures.push(error);
        debugLogger.error('[ACP] Managed writer shutdown error:', error);
        const retainedLockPaths = terminal.configs.flatMap((config) => {
          if (
            typeof config.getSessionRuntimeBaseDir !== 'function' ||
            typeof config.getSessionId !== 'function'
          ) {
            return [];
          }
          return [
            path.join(
              config.getSessionRuntimeBaseDir(),
              'tmp',
              'session-writer-locks',
              `${encodeURIComponent(config.getSessionId())}.lock`,
            ),
          ];
        });
        writeStderrLineSafe(
          'qwen --acp: managed session writer shutdown failed; a writer lock may be retained for safety. ' +
            'Verify that no previous writer is running before manual cleanup.' +
            (retainedLockPaths.length > 0
              ? ` Candidate lock paths: ${retainedLockPaths.join(', ')}`
              : ''),
        );
      }
      try {
        await fireSessionEndOnce(reason, terminal.configs);
      } catch (error) {
        failures.push(error);
      }
      try {
        await agent.finishManagedShutdown(terminal.configs);
      } catch (error) {
        failures.push(error);
        debugLogger.error('[ACP] Managed resource shutdown error:', error);
      }
      try {
        await drainPoolBeforeExit(label, true);
      } catch (error) {
        failures.push(error);
      }
      try {
        await runExitCleanup();
      } catch (error) {
        failures.push(error);
        debugLogger.error('[ACP] Cleanup error:', error);
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, 'Managed ACP shutdown failed');
      }
    })();
    return managedShutdownPromise;
  };

  const shutdownHandler = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    prepareFileWatchersForProcessExit();
    debugLogger.debug('[ACP] Shutdown signal received, closing streams');

    if (agentInstance?.isTrustedManagedParent()) {
      let exitCode = 0;
      try {
        await shutdownManagedAgent(SessionEndReason.Other, 'signal');
      } catch (err) {
        exitCode = 1;
        debugLogger.error('[ACP] Managed shutdown error:', err);
      } finally {
        eventLoopMonitor.dispose();
      }
      try {
        process.stdin.destroy();
        process.stdout.destroy();
      } catch {
        // streams may already be closed
        // 日本語: ストリームは既に閉じている可能性がある
      }
      process.exit(exitCode);
      return;
    }

    try {
      // Fire SessionEnd hook for all active sessions (aligned with core path)
      // 日本語: すべての稼働中セッションに対して SessionEnd フックを発火する（core 側の経路と揃える）
      await fireSessionEndOnce(SessionEndReason.Other);
      await disposeSessionsOnce();

      try {
        process.stdin.destroy();
      } catch {
        // stdin may already be closed
        // 日本語: stdin は既に閉じている可能性がある
      }
      try {
        process.stdout.destroy();
      } catch {
        // stdout may already be closed
        // 日本語: stdout は既に閉じている可能性がある
      }
      // Drain the workspace MCP pool BEFORE runExitCleanup so the
      // descendant pid sweep can SIGTERM wrapper grandchildren.
      // 日本語: runExitCleanup の「前に」ワークスペースの MCP プールを排出し、子孫 PID の掃除で
      // ラッパーの孫プロセスに SIGTERM を送れるようにする。
      await drainPoolBeforeExit('signal');
    } catch (err) {
      debugLogger.error('[ACP] Shutdown error:', err);
    } finally {
      eventLoopMonitor.dispose();
    }
    // Clean up child processes (MCP servers, etc.) and force exit.
    // Without this, orphan subprocesses keep the Node.js event loop alive
    // and the CLI process never terminates after the IDE disconnects.
    // 日本語
    // 子プロセス（MCP サーバーなど）を片付けて強制終了する。これが無いと孤児サブプロセスが
    // Node.js のイベントループを生かし続け、IDE 切断後も CLI プロセスが終了しない。
    runExitCleanup()
      .catch((err) => {
        debugLogger.error('[ACP] Cleanup error:', err);
      })
      .finally(() => {
        process.exit(0);
      });
  };
  process.on('SIGTERM', shutdownHandler);
  process.on('SIGINT', shutdownHandler);

  const shutdownFailures: unknown[] = [];
  try {
    await connection.closed;
    prepareFileWatchersForProcessExit();
    if (agentInstance?.isTrustedManagedParent()) {
      try {
        await shutdownManagedAgent(
          SessionEndReason.PromptInputExit,
          'ide_close',
        );
      } catch (error) {
        process.exitCode = 1;
        throw error;
      }
    } else {
      // Connection closed by IDE - fire SessionEnd hook (aligned with core path)
      // 日本語: IDE 側が接続を閉じた場合も SessionEnd フックを発火する（core 側の経路と揃える）
      await fireSessionEndOnce(SessionEndReason.PromptInputExit);
      // Mirror the SIGTERM handler's pool drain on the IDE-initiated
      // normal close path to avoid leaking shared MCP entries.
      // 日本語: IDE 起点の通常クローズ経路でも SIGTERM ハンドラと同じプール排出を行い、
      // 共有 MCP エントリのリークを防ぐ。
      await drainPoolBeforeExit('ide_close');
      await disposeSessionsOnce();
    }
  } catch (error) {
    shutdownFailures.push(error);
  } finally {
    try {
      if (!shuttingDown) await output.close();
    } catch (error) {
      if (!shuttingDown) shutdownFailures.push(error);
    }
    process.off('SIGTERM', shutdownHandler);
    process.off('SIGINT', shutdownHandler);
    eventLoopMonitor.dispose();
  }
  if (shutdownFailures.length === 1) throw shutdownFailures[0];
  if (shutdownFailures.length > 1) {
    throw new AggregateError(shutdownFailures, 'ACP EOF shutdown failed');
  }
}

export function toStdioServer(server: McpServer): McpServerStdio | undefined {
  if ('command' in server && 'args' in server && 'env' in server) {
    return server as McpServerStdio;
  }
  return undefined;
}

export function toSseServer(
  server: McpServer,
): (McpServerSse & { type: 'sse' }) | undefined {
  if ('type' in server && server.type === 'sse') {
    return server as McpServerSse & { type: 'sse' };
  }
  return undefined;
}

export function toHttpServer(
  server: McpServer,
): (McpServerHttp & { type: 'http' }) | undefined {
  if ('type' in server && server.type === 'http') {
    return server as McpServerHttp & { type: 'http' };
  }
  return undefined;
}

/**
 * Parse `QWEN_SERVE_MCP_POOL_TRANSPORTS` env var. Comma-separated list
 * e.g. "stdio,websocket,http". Falls back to `POOLED_TRANSPORTS_DEFAULT`
 * on missing / malformed input. Unknown transport names are silently dropped.
 *
 * 日本語
 * 環境変数 `QWEN_SERVE_MCP_POOL_TRANSPORTS` を解析する。カンマ区切りのリスト（例: "stdio,websocket,http"）。
 * 未設定・不正な入力では `POOLED_TRANSPORTS_DEFAULT` にフォールバックする。未知のトランスポート名は
 * 黙って無視する。
 * 【補足】ここで列挙されたトランスポートの MCP サーバーだけが、セッション間で共有するプールの対象になる。
 */
function parsePooledTransports(
  envValue: string | undefined,
): ReadonlySet<McpTransportKind> {
  if (!envValue || !envValue.trim()) return POOLED_TRANSPORTS_DEFAULT;
  const KNOWN: ReadonlySet<McpTransportKind> = new Set([
    'stdio',
    'websocket',
    'http',
    'sse',
  ]);
  const out = new Set<McpTransportKind>();
  for (const raw of envValue.split(',')) {
    const trimmed = raw.trim().toLowerCase();
    if (KNOWN.has(trimmed as McpTransportKind)) {
      out.add(trimmed as McpTransportKind);
    }
  }
  // Empty after parsing (all unknown) → fall back to defaults so an
  // operator typo doesn't silently disable the pool entirely.
  // 日本語: 解析後に空（すべて未知）なら既定値に戻す。運用者のタイプミスでプール全体が
  // 黙って無効化されるのを防ぐ。
  return out.size > 0 ? out : POOLED_TRANSPORTS_DEFAULT;
}

/**
 * Parse `QWEN_SERVE_MCP_POOL_DRAIN_MS` env var. Default 30000ms.
 * Bounded to [1000, 600000] (1s-10min).
 *
 * 日本語
 * 環境変数 `QWEN_SERVE_MCP_POOL_DRAIN_MS` を解析する。既定値は 30000ms。
 * 範囲は [1000, 600000]（1 秒〜10 分）に制限する。
 */
function parsePoolDrainMs(envValue: string | undefined): number {
  if (!envValue) return 30_000;
  // Reject input that contains anything other than digits. A unit
  // suffix or typo would silently truncate; strict regex prevents this.
  // 日本語: 数字以外を含む入力は拒否する。単位の接尾辞（"30s" 等）やタイプミスが黙って
  // 切り捨てられる（parseInt の挙動）のを、厳密な正規表現で防ぐ。
  const trimmed = envValue.trim();
  if (!/^\d+$/.test(trimmed)) {
    process.stderr.write(
      `qwen serve: QWEN_SERVE_MCP_POOL_DRAIN_MS=${JSON.stringify(envValue)} ` +
        `is not a valid integer; using default 30000ms.\n`,
    );
    return 30_000;
  }
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(n)) return 30_000;
  return Math.min(600_000, Math.max(1_000, n));
}

/**
 * Construct the workspace-scoped MCP budget controller from env vars.
 * Returns `undefined` when budget is unset or `off` mode. The pool
 * invokes `tryReserve`/`release`; this helper produces the controller
 * and wires the event callback.
 *
 * 日本語
 * 環境変数から、ワークスペース単位の MCP 予算（budget）コントローラーを構築する。予算が未設定、
 * またはモードが `off` の場合は `undefined` を返す。プールが `tryReserve`/`release` を呼び、
 * このヘルパーはコントローラーの生成とイベントコールバックの配線を行う。
 * 【補足】予算 = 同時に起動できる MCP クライアント（サブプロセス）数の上限。
 */
export function createWorkspaceMcpBudget(
  onEvent: (event: McpBudgetEvent) => void,
): WorkspaceMcpBudget | undefined {
  const rawBudget = process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'];
  const rawMode = process.env['QWEN_SERVE_MCP_BUDGET_MODE'];
  // Match `McpClientManager.readBudgetFromEnv`'s parsing exactly: only plain
  // decimal digits set a budget. A loose `Number(...)` would silently accept
  // `0x10`=16, `1e2`=100, and `1.0`=1 (all pass `isInteger`); the strict
  // `/^\d+$/` + `isSafeInteger` check rejects them so the pool and the manager
  // honor the same env values.
  // 日本語
  // `McpClientManager.readBudgetFromEnv` の解析と完全に一致させる。素の 10 進数字だけが予算を設定
  // する。緩い `Number(...)` だと `0x10`=16、`1e2`=100、`1.0`=1（いずれも `isInteger` を通る）を黙って
  // 受け入れてしまうので、厳密な `/^\d+$/` と `isSafeInteger` で弾き、プールとマネージャーが同じ
  // 環境変数値を同じように解釈するようにする。
  let budget: number | undefined;
  if (rawBudget !== undefined && rawBudget !== '') {
    const trimmed = rawBudget.trim();
    const parsed = Number(trimmed);
    if (/^\d+$/.test(trimmed) && Number.isSafeInteger(parsed) && parsed > 0) {
      budget = parsed;
    } else {
      process.stderr.write(
        `qwen serve: ignoring invalid QWEN_SERVE_MCP_CLIENT_BUDGET=` +
          `'${rawBudget}' (expected positive integer); ` +
          `MCP budget enforcement disabled for this child.\n`,
      );
    }
  }
  const mode: McpBudgetMode = (() => {
    if (rawMode === 'enforce' || rawMode === 'warn' || rawMode === 'off') {
      return rawMode;
    }
    return budget !== undefined ? 'warn' : 'off';
  })();
  if (mode === 'off' || budget === undefined) {
    return undefined;
  }
  return new WorkspaceMcpBudget({
    clientBudget: budget,
    mode,
    onEvent,
  });
}

const MAX_ACP_SESSION_PAGE_SIZE = 100;

function normalizeAcpSessionListSize(value: unknown): number | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    return undefined;
  }
  return Math.min(Math.max(value, 1), MAX_ACP_SESSION_PAGE_SIZE);
}

function parseAcpSessionListCursor(
  value: string | null | undefined,
): number | string | undefined {
  if (value == null || value === '') return undefined;
  const trimmed = value.trim();
  // Composite cursors ("<mtime>|<name>") are minted by listSessions when a page
  // ends inside a group of files sharing an mtime; they must survive the round
  // trip or the client cannot fetch page 2.
  // 日本語
  // 複合カーソル（"<mtime>|<name>"）は、同じ更新時刻（mtime）を持つファイル群の途中でページが
  // 終わったときに listSessions が発行する。往復で壊れずに残らないと、クライアントは 2 ページ目を
  // 取得できない。
  const separator = trimmed.indexOf('|');
  if (separator > 0 && separator < trimmed.length - 1) {
    const mtime = Number(trimmed.slice(0, separator));
    if (Number.isFinite(mtime) && mtime >= 0) return trimmed;
  }
  const parsedCursor = Number(trimmed);
  if (
    trimmed === '' ||
    !Number.isFinite(parsedCursor) ||
    parsedCursor < 0 ||
    parsedCursor > Number.MAX_SAFE_INTEGER
  ) {
    throw RequestError.invalidParams(
      undefined,
      `Invalid cursor: "${value}" is not a valid cursor`,
    );
  }
  return parsedCursor;
}

interface TranscriptReplayConfigCacheEntry {
  settings: LoadedSettings;
  config?: Config;
  pending?: Promise<Config>;
}

interface PendingMcpAuthentication {
  started: Promise<{
    authUrl: string;
    messages: string[];
  }>;
}

interface ActivePromptCall {
  controller: AbortController;
  settled: Promise<void>;
}

function isOwnerOnlyDirectory(stats: Stats): boolean {
  if (stats.isSymbolicLink() || !stats.isDirectory()) return false;
  if (process.platform === 'win32') {
    // Node's fs.Stats exposes no ownership or permission bits on Windows, so
    // the POSIX mode/uid check has no equivalent here. Containment then rests
    // on the structural checks around this predicate — symlink rejection and
    // dev/ino identity across the realpath round trip — the same trade-off
    // serve/live/discovery.ts already makes on this platform.
    // 日本語
    // Windows では Node の fs.Stats に所有者やパーミッションのビットが無いので、POSIX の mode/uid
    // チェックに相当するものが無い。その場合の封じ込めは、この判定の周囲にある構造的チェック
    // （シンボリックリンクの拒否と、realpath 往復前後での dev/ino の一致）に依存する。
    // serve/live/discovery.ts がこのプラットフォームで既に採っているのと同じトレードオフ。
    return true;
  }
  if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) {
    return false;
  }
  return (stats.mode & 0o077) === 0;
}

/**
 * Deliberately local, NOT the module's `hasRootIdentity`: the wire
 * expectation payload `{ device, inode }` carries no `inodeVerifiable`
 * field, so verifiability must keep being derived from `inode !== 0` here
 * (the parser admits only safe integers >= 0, so the two derivations
 * coincide). The comparison itself must stay in lockstep with
 * `hasRootIdentity` in utils/conversation-directory-identity.ts.
 *
 * 日本語
 * あえてモジュール側の `hasRootIdentity` を使わずローカルに実装している。通信で届く期待値ペイロード
 * `{ device, inode }` には `inodeVerifiable` フィールドが無いので、検証可能かどうかはここでは引き続き
 * `inode !== 0` から導く必要がある（パーサーは 0 以上の安全な整数しか受け付けないので、2 つの導出は
 * 一致する）。比較処理そのものは utils/conversation-directory-identity.ts の `hasRootIdentity` と
 * 歩調を合わせて保つこと。
 */
function hasExpectedManagedDirectoryIdentity(
  stats: Stats,
  expected: { device: number; inode: number },
): boolean {
  const inodeVerifiable = hasVerifiableInode(stats.ino);
  return (
    stats.dev === expected.device &&
    inodeVerifiable === (expected.inode !== 0) &&
    (!inodeVerifiable || stats.ino === expected.inode)
  );
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return (
    actual.length === expected.length &&
    actual.every((key, index) => key === expected[index])
  );
}

function isManagedConversationPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !value.includes('\0') &&
    path.isAbsolute(value)
  );
}

function isManagedConversationIdentityNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseConversationDirectoryExpectation(
  value: unknown,
): BridgeConversationDirectoryExpectation | undefined {
  if (value === undefined) return undefined;
  if (
    !isObjectRecord(value) ||
    !hasOnlyKeys(value, ['canonicalSessionId', 'root', 'child'])
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid managed conversation directory expectation',
    );
  }
  const canonicalSessionId = value['canonicalSessionId'];
  const root = value['root'];
  const child = value['child'];
  const parsedSessionId = parseCallerSuppliedSessionId(canonicalSessionId);
  if (
    parsedSessionId.kind !== 'valid' ||
    parsedSessionId.sessionId !== canonicalSessionId ||
    !isObjectRecord(root) ||
    !hasOnlyKeys(root, ['canonicalPath', 'device', 'inode']) ||
    !isManagedConversationPath(root['canonicalPath']) ||
    !isManagedConversationIdentityNumber(root['device']) ||
    !isManagedConversationIdentityNumber(root['inode']) ||
    !isObjectRecord(child) ||
    !hasOnlyKeys(child, ['name', 'canonicalPath', 'device', 'inode']) ||
    typeof child['name'] !== 'string' ||
    child['name'] !== getConversationDirectoryName(canonicalSessionId) ||
    !isManagedConversationPath(child['canonicalPath']) ||
    !isManagedConversationIdentityNumber(child['device']) ||
    !isManagedConversationIdentityNumber(child['inode']) ||
    !isSameConversationPath(
      path.dirname(child['canonicalPath']),
      root['canonicalPath'],
    ) ||
    path.basename(child['canonicalPath']) !== child['name']
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid managed conversation directory expectation',
    );
  }
  return {
    canonicalSessionId,
    root: {
      canonicalPath: root['canonicalPath'],
      device: root['device'],
      inode: root['inode'],
    },
    child: {
      name: child['name'],
      canonicalPath: child['canonicalPath'],
      device: child['device'],
      inode: child['inode'],
    },
  };
}

function managedConversationDirectoryError(missing: boolean): RequestError {
  return new RequestError(
    -32004,
    missing
      ? 'The standalone working directory is missing.'
      : 'The standalone working directory identity is compromised.',
    {
      errorKind: missing
        ? 'working_directory_missing'
        : 'working_directory_compromised',
    },
  );
}

async function assertManagedConversationDirectoryIdentity(
  expectation: BridgeConversationDirectoryExpectation,
): Promise<void> {
  let rootBefore: Stats;
  let canonicalRoot: string;
  let rootAfter: Stats;
  try {
    rootBefore = await fs.lstat(expectation.root.canonicalPath);
    canonicalRoot = await fs.realpath(expectation.root.canonicalPath);
    rootAfter = await fs.lstat(canonicalRoot);
  } catch (error) {
    throw managedConversationDirectoryError(
      (error as NodeJS.ErrnoException).code === 'ENOENT',
    );
  }
  if (
    !isOwnerOnlyDirectory(rootBefore) ||
    !isOwnerOnlyDirectory(rootAfter) ||
    !isSameConversationPath(canonicalRoot, expectation.root.canonicalPath) ||
    !hasExpectedManagedDirectoryIdentity(rootBefore, expectation.root) ||
    !hasExpectedManagedDirectoryIdentity(rootAfter, expectation.root)
  ) {
    throw managedConversationDirectoryError(false);
  }

  let childBefore: Stats;
  let canonicalChild: string;
  let childAfter: Stats;
  try {
    childBefore = await fs.lstat(expectation.child.canonicalPath);
    canonicalChild = await fs.realpath(expectation.child.canonicalPath);
    childAfter = await fs.lstat(canonicalChild);
  } catch (error) {
    throw managedConversationDirectoryError(
      (error as NodeJS.ErrnoException).code === 'ENOENT',
    );
  }
  if (
    !isOwnerOnlyDirectory(childBefore) ||
    !isOwnerOnlyDirectory(childAfter) ||
    !isSameConversationPath(canonicalChild, expectation.child.canonicalPath) ||
    !hasExpectedManagedDirectoryIdentity(childBefore, expectation.child) ||
    !hasExpectedManagedDirectoryIdentity(childAfter, expectation.child)
  ) {
    throw managedConversationDirectoryError(false);
  }
}

// 【補足】QwenAgent: ACP SDK の `Agent` インターフェース（initialize / newSession / loadSession /
// prompt / cancel / setSessionMode / extMethod など）を実装する中心クラス。runAcpAgent() 内の
// `new AgentSideConnection(...)` のコールバックで 1 プロセスにつき 1 つ生成される。
// - `sessions` に sessionId → Session を保持し、プロンプト実行などは Session に委譲する。
// - `extMethod` / `extNotification` で `qwen/...` 系の独自メソッド（設定・MCP・ワークフロー・
//   メモリ・ゴール等）を振り分ける。
// - Java でいえば「全 RPC を受けるサービス層のファサード＋セッションレジストリ」に相当する。
class QwenAgent implements Agent {
  private readonly workspaceSettings: LoadedSettings;
  private readonly turnSkillLeases = new TurnSkillLeases();
  private sessions: Map<string, Session> = new Map();
  /**
   * Cross-session messaging for every session this process hosts.
   *
   * One inbox, not one per session: the address is a socket, the sessions
   * are told apart by the `toSessionId` every sender pins on its frame,
   * and binding a socket per session would multiply file descriptors by
   * the session count for no added reach.
   *
   * Inbound messages the gate would hold are refused immediately. ACP
   * clients have no hold list to present to the user.
   *
   * 日本語
   * このプロセスがホストするすべてのセッションのためのセッション間メッセージング。
   *
   * 受信箱はセッションごとではなく 1 つだけ。宛先はソケットであり、各セッションは送信者がフレームに
   * 付ける `toSessionId` で区別される。セッションごとにソケットを張るとファイルディスクリプタが
   * セッション数倍に増えるだけで、到達範囲は何も広がらない。
   *
   * ゲートが保留するはずの受信メッセージは即座に拒否する。ACP クライアントにはユーザーへ提示する
   * 保留リストが無いため。
   */
  private peerMessagingStart: Promise<PeerMessaging | null> | null = null;
  // Set by closePeerMessaging: a retry must not resurrect an inbox after
  // teardown ran.
  // 日本語: closePeerMessaging が設定する。後片付けが済んだ後に、再試行で受信箱を復活させてはならない。
  private peerMessagingClosed = false;
  private peerMessagingClose: Promise<void> | undefined;
  private readonly pendingPeerExpiries = new Set<Promise<void>>();
  /**
   * Sessions already given a record. A session is published once, but a
   * reload can hand the same id back through the same path, and two
   * records for one session would be two names for it in every listing.
   *
   * 日本語
   * 既にレコードを発行したセッション。セッションの公開は 1 回だが、再読み込みで同じ ID が同じ経路から
   * 戻ってくることがあり、1 セッションに 2 つのレコードがあると、どの一覧でも 2 つの名前を持つことになる。
   */
  private readonly registeredSessions = new Set<string>();
  private inboxAddress: { ipcPath: string; ipcToken: string } | null = null;
  private modelProviderReloadRevision = 0;
  private readonly historyMutationTails = new Map<string, Promise<void>>();
  private readonly startingSessionIds = new Set<string>();
  /**
   * R7-10: workflow registries of sessions already removed from
   * `this.sessions` whose runs have not finished settling. Consulted by
   * `isWorkflowRunLiveOutsideSession` so a delete-history cannot delete
   * an orphaned live run out from under itself. Pruned as they drain.
   *
   * 日本語
   * R7-10: 既に `this.sessions` から外されたが、実行（run）がまだ決着していないセッションの
   * ワークフローレジストリ。`isWorkflowRunLiveOutsideSession` が参照し、履歴削除（delete-history）が
   * 孤立した実行中の run を足元から削除してしまわないようにする。排出が終わったものから取り除かれる。
   */
  private readonly detachedWorkflowRegistries = new Set<WorkflowRunRegistry>();
  private readonly workflowRecoveryCompleted = new WeakSet<Session>();
  private readonly workflowRecoveryInFlight = new Map<
    string,
    ReturnType<typeof claimInterruptedWorkflowRuns>
  >();
  private activePromptCalls = new Map<string, Set<ActivePromptCall>>();
  private workspaceMcpDiscoveryConfig: Config | undefined;
  private workspaceMcpDiscoveryPromise: Promise<void> | undefined;
  private workspaceMcpDiscoveryError: string | undefined;
  private readonly workspaceExtensionStatusRefreshes = new Map<
    boolean,
    Promise<void>
  >();
  private readonly pendingMcpAuthentications = new Map<
    string,
    PendingMcpAuthentication
  >();
  private readonly mcpAuthenticationResults = new Map<
    string,
    { state: 'succeeded' | 'failed'; error?: string }
  >();
  private readonly generationControllers = new Map<
    string,
    { sessionId: string; controller: AbortController }
  >();
  private readonly workspaceGenerationControllers = new Map<
    string,
    AbortController
  >();
  private readonly transcriptReplayConfigCache = new Map<
    string,
    TranscriptReplayConfigCacheEntry
  >();
  private readonly pendingConfigCleanup = new Map<string, Set<Config>>();
  private readonly initializingConfigs = new Set<Config>();
  private sessionWorkflowEnabledOverride: boolean | undefined;
  /**
   * The last file-derived approval mode each live session actually
   * converged on, seeded with the session's boot-derived mode at
   * publication. `workspaceReload` compares the reloaded disk value against
   * this — not against each session's live mode — because approval mode has
   * writers (`ExitPlanModeTool` approved plan exits, ACP `session/set_mode`,
   * the `sessionApprovalMode` ext) that do not update workspace settings,
   * so a live session legitimately diverges from the file mid-workflow and
   * an unchanged file must not clobber those transitions. The record lives
   * on the daemon so it survives a `this.settings` cache swap, and per
   * session because one daemon-wide baseline cannot represent a partially
   * applied convergence: while a session skipped mid-flip still waits for
   * its value, the file can round-trip back to the old baseline and strand
   * the already-flipped sessions on the intermediate mode. An entry advances
   * only when that session successfully converges, so skipped sessions and
   * failed applies retry on the next reload, and an unparseable file value
   * (undefined fold) is never recorded.
   *
   * 日本語
   * 稼働中の各セッションが実際に収束した「ファイル由来の」承認モードの最新値。セッション公開時に、
   * 起動時に導かれたモードで初期化される。`workspaceReload` は再読み込みしたディスク上の値を、各セッションの
   * 現在のモードではなく「これ」と比較する。承認モードには、ワークスペース設定を更新しない書き込み元
   * （`ExitPlanModeTool` によるプラン承認後の離脱、ACP の `session/set_mode`、`sessionApprovalMode` ext）が
   * あり、稼働中セッションがワークフロー途中でファイルと正当に食い違うことがあるため、ファイルが変わって
   * いないのにそれらの遷移を上書きしてはならない。
   * この記録はデーモン側に持たせることで `this.settings` のキャッシュ差し替えを越えて残り、またセッション
   * ごとに持つ。デーモン全体で 1 つの基準値では「部分的に適用された収束」を表現できないため
   * （切り替え途中でスキップされたセッションがまだ値を待っている間に、ファイルが元の基準値へ戻ると、
   * 既に切り替わったセッションが中間のモードに取り残される）。エントリはそのセッションの収束が成功した
   * ときだけ進むので、スキップされたセッションや適用失敗は次回の再読み込みで再試行され、解析不能な
   * ファイル値（fold 結果が undefined）は決して記録されない。
   */
  private readonly sessionApprovalModeConverged = new Map<
    string,
    ApprovalMode
  >();
  private managedShuttingDown = false;
  private workflowAncestorTrustConnected = true;
  private readonly workflowAncestorTrustCwdEpochs = new WeakMap<
    Config,
    number
  >();
  /**
   * A workspace change is being applied. New prompts wait for it, so no turn
   * is admitted under the revision the change replaces.
   *
   * 日本語
   * ワークスペースの変更を適用中であることを示すカウンタ。新しいプロンプトはこれを待つので、
   * 置き換えられる前のリビジョンのままターンが受け付けられることはない。
   */
  private workspaceChangeInFlight = 0;
  /**
   * The reasons this Managed engine admits no new work: one per Runtime
   * worker stop nobody could prove, lifted by the same reason once the
   * group's death is proven.
   *
   * 日本語
   * この Managed エンジンが新しい仕事を受け付けない理由の集合。誰も停止を証明できなかった Runtime
   * ワーカーごとに 1 つ入り、そのプロセスグループの終了が証明されたら同じ理由オブジェクトで解除される。
   * 【補足】集合が空でなければ隔離（quarantine）状態。
   */
  private readonly managedEngineQuarantineReasons = new Set<Error>();

  private setManagedEngineQuarantine(
    quarantined: boolean,
    reason: Error,
  ): void {
    if (quarantined) {
      this.managedEngineQuarantineReasons.add(reason);
      debugLogger.error(
        '[ACP] Managed engine quarantined; no new Managed sessions:',
        reason,
      );
    } else if (this.managedEngineQuarantineReasons.delete(reason)) {
      debugLogger.debug(
        `[ACP] Managed engine quarantine lifted: ${reason.message}`,
      );
    }
  }
  private clientCapabilities: ClientCapabilities | undefined;
  /** Set once the daemon negotiates active-work reporting; one per channel. （デーモンが稼働中作業の報告をネゴシエートした時点で設定される。チャネルごとに 1 つ） */
  private activeWorkReporter: ActiveWorkReporter | undefined;
  private privateParentState:
    | 'uninitialized'
    | 'trusted'
    | 'untrusted'
    | 'rejected' = 'uninitialized';
  // CPU-usage delta baseline for the daemon's `workspaceResource` extMethod
  // (Daemon Status child-resource chart). The daemon polls this at a fixed
  // cadence, so successive calls form a clean delta window independent of tool
  // activity. Init is guarded — `process.cpuUsage()` can throw in restricted
  // containers.
  // 日本語
  // デーモンの `workspaceResource` ext メソッド（デーモン状態画面の子プロセス資源グラフ）用の
  // CPU 使用量差分の基準値。デーモンは一定間隔でポーリングするので、連続する呼び出しがツールの
  // 活動とは無関係なきれいな差分区間を作る。制限付きコンテナでは `process.cpuUsage()` が throw し得るため
  // 初期化は try で守っている。
  private readonly childCpuCoreCount =
    os.availableParallelism?.() ?? os.cpus().length ?? 1;
  private prevChildCpu: NodeJS.CpuUsage | null = (() => {
    try {
      return process.cpuUsage();
    } catch {
      // null (not {0,0}) so the first successful poll skips the delta instead
      // of billing the since-start total as one window — mirrors the daemon's
      // own safeCpuUsage() null-on-failure contract.
      // 日本語: {0,0} ではなく null にする。こうすると最初に成功したポーリングは差分計算を飛ばし、
      // 起動以来の合計を 1 区間分として計上しない（デーモン側 safeCpuUsage() の「失敗時 null」契約と同じ）。
      return null;
    }
  })();
  private prevChildCpuAt = Date.now();
  /**
   * Lifetime old-generation high-water marks, for the daemon's
   * `workspaceResource` poll. `undefined` outside a daemon-spawned child — see
   * {@link shouldProbeChildHeap} for why the gate is where it is.
   *
   * Started at construction rather than on the first poll: the peaks that
   * matter include the ones reached before anyone asks.
   *
   * 日本語
   * デーモンの `workspaceResource` ポーリング用の、プロセス生存期間中の old 世代ヒープの最高水位。
   * デーモンが起動した子プロセス以外では `undefined`（その判定場所の理由は {@link shouldProbeChildHeap} 参照）。
   *
   * 最初のポーリング時ではなくコンストラクト時に開始する。重要なピークには、誰かが問い合わせる前に
   * 達したものも含まれるため。
   */
  private readonly childHeapProbe: ChildHeapProbe | undefined =
    shouldProbeChildHeap(process.env) ? startChildHeapProbe() : undefined;

  /**
   * Workspace-shared MCP transport pool. Eagerly constructed; lazy
   * w.r.t. actual MCP work — spawns nothing until `pool.acquire`.
   *
   * `undefined` when `QWEN_SERVE_NO_MCP_POOL=1` (kill switch); sessions
   * then fall back to per-session McpClient spawn.
   *
   * 日本語
   * ワークスペース共有の MCP トランスポートプール。インスタンスは即座に作るが、実際の MCP 処理に対しては
   * 遅延的で、`pool.acquire` されるまで何も起動しない。
   *
   * `QWEN_SERVE_NO_MCP_POOL=1`（緊急停止スイッチ）のときは `undefined` で、各セッションは
   * セッションごとに McpClient を起動する方式にフォールバックする。
   */
  private readonly mcpPool?: McpTransportPool;

  /**
   * Workspace-scoped MCP budget controller. Constructed alongside
   * `mcpPool` when `--mcp-client-budget=N` is configured. `undefined`
   * when no budget is configured or pool kill switch is on.
   *
   * 日本語
   * ワークスペース単位の MCP 予算コントローラー。`--mcp-client-budget=N` が設定されているとき
   * `mcpPool` と一緒に構築される。予算未設定、またはプールの緊急停止スイッチが有効なら `undefined`。
   */
  private readonly workspaceMcpBudget?: WorkspaceMcpBudget;

  getActiveSessions(): Session[] {
    return [...this.sessions.values()];
  }

  isTrustedManagedParent(): boolean {
    return this.privateParentState === 'trusted';
  }

  private assertManagedSessionAdmission(engine?: SessionExecutionEngine): void {
    if (
      this.expectedPrivateParentCapability !== undefined &&
      !this.isTrustedManagedParent()
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Private ACP parent is not initialized',
      );
    }
    if (this.managedShuttingDown) {
      throw new SessionWriterUnavailableError();
    }
    if (engine === 'managed') {
      const quarantine = this.managedEngineQuarantineReasons
        .values()
        .next().value;
      if (quarantine !== undefined) {
        const extra =
          this.managedEngineQuarantineReasons.size > 1
            ? `; ${this.managedEngineQuarantineReasons.size - 1} more reason(s) awaiting proof`
            : '';
        throw new RequestError(
          -32024,
          `The Managed engine is quarantined: a Runtime worker's stop could not be proven (${managedQuarantineSummary(quarantine)}${extra}).`,
          { errorKind: 'managed_engine_quarantined' },
        );
      }
    }
  }

  private async runExclusiveHistoryMutation<T>(
    sessionId: string,
    operation: () => Promise<T>,
    waitTimeoutMs?: number,
    waitDisplayTimeoutMs?: number,
  ): Promise<T> {
    const previous =
      this.historyMutationTails.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const current = previous.then(() => gate);
    this.historyMutationTails.set(sessionId, current);
    try {
      if (waitTimeoutMs === undefined) {
        await previous;
      } else {
        await waitForSessionDrain(
          previous,
          waitTimeoutMs,
          'close',
          waitDisplayTimeoutMs,
        );
      }
    } catch (error) {
      release();
      void current.then(() => {
        if (this.historyMutationTails.get(sessionId) === current) {
          this.historyMutationTails.delete(sessionId);
        }
      });
      throw error;
    }
    try {
      return await operation();
    } finally {
      release();
      if (this.historyMutationTails.get(sessionId) === current) {
        this.historyMutationTails.delete(sessionId);
      }
    }
  }

  private rejectUnsupportedGuardedHiddenAgent(operation: string): void {
    if (
      this.managedToolInvocationGuard &&
      this.externalToolGuardProviderAttached
    ) {
      throw RequestError.invalidParams(
        undefined,
        `Managed external tool guard v1 does not support ${operation}.`,
      );
    }
  }

  // 【補足】Managed ホストのシャットダウン第 1 段階（同期）。runAcpAgent() 内の shutdownManagedAgent() から呼ばれ、
  // 信頼されたプライベート親でなければ throw する。新規作業の受け付けを止め（managedShuttingDown）、実行中の生成と
  // 各セッションのプロンプトを中断し、全 Config のセッション書き込み器（Managed なら先に Runtime ワーカー）の停止を
  // 開始する。戻り値は後片付け対象の Config 一覧と、その停止を待つ Promise。第 2 段階は finishManagedShutdown()。
  beginManagedShutdown(): {
    configs: Config[];
    writerShutdown: Promise<void>;
  } {
    if (!this.isTrustedManagedParent()) {
      throw new Error('Managed shutdown requires a trusted private parent');
    }
    this.managedShuttingDown = true;
    for (const generation of this.generationControllers.values()) {
      generation.controller.abort();
    }
    this.generationControllers.clear();
    for (const controller of this.workspaceGenerationControllers.values()) {
      controller.abort();
    }
    this.workspaceGenerationControllers.clear();

    const configs = new Set<Config>([this.config, ...this.initializingConfigs]);
    for (const session of this.sessions.values()) {
      try {
        session.beginCloseIfAvailable();
      } catch (error) {
        debugLogger.debug(
          `Session ${session.getId()} admission close during managed shutdown failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      session.cancelMcpAppCalls();
      void session.cancelPendingPrompt().catch((error) => {
        debugLogger.debug(
          `Session ${session.getId()} cancel during managed shutdown failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
      configs.add(session.getConfig());
    }
    for (const pending of this.pendingConfigCleanup.values()) {
      for (const config of pending) configs.add(config);
    }

    const configList = [...configs];
    const writerTerminals: Array<Promise<void>> = [];
    for (const config of configList) {
      // A Managed session's Runtime worker stops before its log is handed
      // off, so no call outlives the log; other writers close at once.
      // 日本語: Managed セッションの Runtime ワーカーはログを引き渡す前に停止するので、ログより長生き
      // する呼び出しは無い。それ以外の書き込み器は即座に閉じる。
      if (config.getSessionExecutionEngine?.() === 'managed') {
        writerTerminals.push(
          Promise.resolve()
            .then(() => config.closeManagedRuntime())
            .catch((error: unknown) => {
              debugLogger.error(
                '[ACP] Managed Runtime worker shutdown error:',
                error,
              );
            })
            .then(() => config.closeSessionWriter({ handoff: true })),
        );
        continue;
      }
      try {
        writerTerminals.push(config.closeSessionWriter({ handoff: true }));
      } catch (error) {
        writerTerminals.push(Promise.reject(error));
      }
    }
    const writerShutdown = Promise.allSettled(writerTerminals).then(
      (results) => {
        const failures = results.flatMap((result) =>
          result.status === 'rejected' ? [result.reason] : [],
        );
        if (failures.length > 0) {
          throw new AggregateError(
            failures,
            'Managed session writer shutdown failed',
          );
        }
      },
    );
    return { configs: configList, writerShutdown };
  }

  // 【補足】Managed シャットダウンの第 2 段階。beginManagedShutdown() が返した Config 群について、受信箱を閉じてから
  // 全セッションのエントリを removeStoredSessionEntry() で片付ける（runAcpAgent() 内の shutdownManagedAgent() から呼ばれる）。
  async finishManagedShutdown(configs: Config[]): Promise<void> {
    const failures: unknown[] = [];
    // Ahead of the session teardown below: the expiry receipts an inbox
    // owes its senders travel over the socket, and its own record clear
    // is a patch the records must still be there for.
    // 日本語
    // 下のセッション後片付けより先に行う。受信箱が送信者に返すべき期限切れ通知（receipt）はソケット経由で
    // 届けられ、受信箱自身のレコード消去もレコードがまだ存在していることを前提とするパッチだから。
    await this.closePeerMessaging();
    for (const [sessionId, session] of [...this.sessions]) {
      await this.removeStoredSessionEntry(sessionId, session, failures, {
        shutdownConfig: false,
      });
    }
    await Promise.all(this.pendingPeerExpiries);
    const results = await Promise.allSettled(
      configs.map((config) =>
        config.shutdown({
          shutdownTelemetry: false,
          skipSessionWriter: true,
          strictResourceCleanup: true,
        }),
      ),
    );
    for (const result of results) {
      if (result.status === 'rejected') failures.push(result.reason);
    }
    this.initializingConfigs.clear();
    this.pendingConfigCleanup.clear();
    this.disposeTranscriptReplayConfigs();
    if (failures.length > 0) {
      throw new AggregateError(failures, 'Managed session cleanup failed');
    }
  }

  private getWorkspaceMcpConfig(serverName?: string): Config {
    if (
      serverName &&
      this.config.getRuntimeMcpServers?.()[serverName] !== undefined
    ) {
      return this.config;
    }
    return this.workspaceMcpDiscoveryConfig ?? this.config;
  }

  private refreshBootstrapExtensionStatus(skillsOnly = false): Promise<void> {
    const inFlight = this.workspaceExtensionStatusRefreshes.get(skillsOnly);
    if (inFlight) return inFlight;

    const promise = (async () => {
      const errors: unknown[] = [];
      if (skillsOnly) {
        try {
          if (
            !this.workspaceSettings.reloadScopeFromDisk(SettingScope.Workspace)
          ) {
            throw new Error('Failed to reload workspace skill settings');
          }
        } catch (error) {
          errors.push(error);
        }
      }
      try {
        await this.config.getExtensionManager().refreshCache();
      } catch (error) {
        errors.push(error);
      }
      try {
        await this.config
          .getSkillManager()
          ?.refreshCache(skillsOnly ? { throwOnError: true } : undefined);
      } catch (error) {
        errors.push(error);
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) {
        throw new AggregateError(
          errors,
          'Bootstrap extension status refresh failed',
        );
      }
    })();
    this.workspaceExtensionStatusRefreshes.set(skillsOnly, promise);
    const clear = () => {
      if (this.workspaceExtensionStatusRefreshes.get(skillsOnly) === promise) {
        this.workspaceExtensionStatusRefreshes.delete(skillsOnly);
      }
    };
    void promise.then(clear, clear);
    return promise;
  }

  private getLiveMcpConfigs(serverName: string): Config[] {
    return [
      ...new Set([
        this.getWorkspaceMcpConfig(serverName),
        this.config,
        ...this.getActiveSessions().map((session) => session.getConfig()),
      ]),
    ].filter((config) => Boolean(config.getMcpServers()?.[serverName]));
  }

  private async reconcileMcpServerAcrossLiveConfigs(
    serverName: string,
    operation: 'discover' | 'disable' | 'disconnect',
  ): Promise<void> {
    const errors: unknown[] = [];
    for (const config of this.getLiveMcpConfigs(serverName)) {
      try {
        const registry = config.getToolRegistry();
        if (operation === 'discover') {
          await registry?.discoverToolsForServer(serverName);
          const llmClient = config.getLlmClient?.();
          if (llmClient?.isInitialized?.()) {
            await llmClient.setTools?.();
          }
        } else if (operation === 'disable') {
          await registry?.disableMcpServer(serverName);
        } else {
          await registry?.disconnectServer(serverName);
        }
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      const details = errors
        .map((error) =>
          error instanceof Error ? error.message : String(error),
        )
        .join('; ');
      throw new AggregateError(
        errors,
        `Failed to synchronize MCP server ${JSON.stringify(serverName)}: ${details}`,
      );
    }
  }

  private getMcpServerStatus(config: Config, serverName: string) {
    const manager = config.getToolRegistry()?.getMcpClientManager() as
      | { getServerStatus?: (name: string) => MCPServerStatus }
      | undefined;
    return (
      manager?.getServerStatus?.(serverName) ?? getMCPServerStatus(serverName)
    );
  }

  private enqueueWorkspaceMcpDiscovery(
    label: string,
    run: () => Promise<void>,
  ): { accepted: boolean } {
    const previous = this.workspaceMcpDiscoveryPromise ?? Promise.resolve();
    const tracked = previous
      .then(async () => {
        this.workspaceMcpDiscoveryError = undefined;
        await run();
      })
      .catch((err: unknown) => {
        this.workspaceMcpDiscoveryError =
          err instanceof Error ? err.message : String(err);
        debugLogger.error(
          `Workspace MCP ${label} failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      })
      .finally(() => {
        if (this.workspaceMcpDiscoveryPromise === tracked) {
          this.workspaceMcpDiscoveryPromise = undefined;
        }
      });
    this.workspaceMcpDiscoveryPromise = tracked;
    return { accepted: true };
  }

  private async createWorkspaceMcpDiscoveryConfig(
    settings: LoadedSettings,
  ): Promise<void> {
    if (this.workspaceMcpDiscoveryConfig) return;
    return sessionIdContext.run('workspace-mcp-discovery', async () => {
      const cwd = this.config.getTargetDir();
      const config = await this.runWithPinnedRuntimeBaseDir(settings, cwd, () =>
        loadCliConfig(
          settings.merged,
          {
            ...this.argv,
            sessionId: 'workspace-mcp-discovery',
            experimentalLsp: false,
            resume: undefined,
            continue: false,
            chatRecording: false,
          },
          cwd,
          undefined,
          getSeparatedHookSettings(settings),
          buildDisabledSkillNamesProvider(settings),
          undefined,
          undefined,
          undefined,
          {
            lspDisabled: true,
            ...(this.expectedPrivateParentCapability === undefined
              ? {
                  workflowAncestorTrustProvider:
                    createLocalWorkflowAncestorTrustProvider(
                      getOperatorTrustSettings(settings),
                    ),
                }
              : {}),
          },
          buildEnabledSkillNamesProvider(settings),
        ),
      );
      config.setMcpTransportPool(this.mcpPool);
      try {
        await config.initialize({
          skipLlmInitialization: true,
          skipFileCheckpointing: true,
          skipHooks: true,
          skipSkillManager: true,
          skipMcpDiscovery: true,
          lenientToolWarmup: true,
        });
        const manager = config.getToolRegistry()?.getMcpClientManager();
        if (!manager) {
          throw new Error('MCP client manager is unavailable');
        }
        await manager.discoverAllMcpToolsIncremental(config);
        if (manager.getDiscoveryState() === MCPDiscoveryState.NOT_STARTED) {
          throw new Error(
            'MCP discovery did not start. The workspace may not be trusted.',
          );
        }
        this.workspaceMcpDiscoveryConfig = config;
      } catch (error) {
        try {
          await config.getToolRegistry()?.stop();
        } catch {
          // Preserve the initialization failure that made this config unusable.
          // 日本語: この config を使用不能にした初期化失敗の方を（後片付けのエラーで上書きせず）保持する。
        }
        throw error;
      }
    });
  }

  private initializeWorkspaceMcpDiscovery(): { accepted: boolean } {
    if (this.workspaceMcpDiscoveryConfig || this.workspaceMcpDiscoveryPromise) {
      return { accepted: false };
    }
    return this.enqueueWorkspaceMcpDiscovery('initialization', async () => {
      const settings = loadSettings(this.config.getTargetDir());
      await this.createWorkspaceMcpDiscoveryConfig(settings);
    });
  }

  private reloadWorkspaceMcpDiscovery(
    options: {
      forceReconnectAll?: boolean;
      forceReconnectWhich?: string[];
    } = {},
  ): {
    accepted: boolean;
  } {
    return this.enqueueWorkspaceMcpDiscovery('reload', async () => {
      const settings = loadSettings(this.config.getTargetDir());
      const discoveryConfig = this.workspaceMcpDiscoveryConfig;
      const sessions = this.getActiveSessions();
      const sessionConfigs = new Set(
        sessions.map((session) => session.getConfig()),
      );
      const liveConfigs = new Set([
        this.config,
        ...sessionConfigs,
        ...(discoveryConfig ? [discoveryConfig] : []),
      ]);
      const syncErrors: unknown[] = [];
      for (const config of liveConfigs) {
        try {
          // MCP settings and approvals belong to the workspace that admitted
          // the session. A session/cd only moves its working directory.
          // 日本語: MCP 設定と承認は、そのセッションを受け入れたワークスペースに属する。
          // session/cd は作業ディレクトリを移動するだけ。
          const workspaceRoot = sessionConfigs.has(config)
            ? this.sessionWorkspaceRoot(config)
            : config.getTargetDir();
          // Same bare/safe guard as registerMcpHotReload (config/hot-reload.ts)
          // — each live Config in this Set may independently be bare/safe or
          // not, so the check is per-config, not hoisted outside the loop.
          // Without it, this control-endpoint reload path (workspaceMcpReload)
          // would fold settings.merged.mcpServers/mcp.allowed/excluded — LOCAL
          // state safe/bare mode is supposed to distrust — back into an
          // already-running safe/bare session, silently stranding or
          // filtering out the caller's own top-tier server. Same bug class as
          // the loadCliConfig (boot) and registerMcpHotReload (settings-file
          // watcher) fixes earlier in this PR, found here in the third
          // reload path.
          // 日本語
          // registerMcpHotReload（config/hot-reload.ts）と同じ bare/safe ガード。この Set 内の各 Config は
          // それぞれ独立に bare/safe であり得るので、判定はループの外に出さず config ごとに行う。これが
          // 無いと、この制御エンドポイント経由の再読み込み経路（workspaceMcpReload）が、safe/bare モードでは
          // 信用しないはずのローカル状態（settings.merged.mcpServers / mcp.allowed / excluded）を、既に稼働中の
          // safe/bare セッションに戻し入れてしまい、呼び出し元自身の最上位サーバーが黙って取り残されたり
          // 除外されたりする。この PR で先に直した loadCliConfig（起動時）と registerMcpHotReload
          // （設定ファイル監視）と同じ種類のバグで、3 つ目の再読み込み経路で見つかったもの。
          const isBareOrSafe = config.getBareMode() || config.isSafeMode();
          const mcpServers = isBareOrSafe
            ? { ...config.getTopTierMcpServers() }
            : assembleMcpServers(
                settings.merged.mcpServers,
                workspaceRoot,
                config.getTopTierMcpServers(),
              );
          const bootAllowed = config.getCliAllowedMcpServerNames();
          const gating = isBareOrSafe
            ? { allowed: bootAllowed ? [...bootAllowed] : undefined }
            : recomputeMcpGating(
                settings,
                mcpServers,
                workspaceRoot,
                bootAllowed,
                config.getApprovalMode() === ApprovalMode.YOLO,
              );
          config.setExcludedMcpServers(gating.excluded ?? []);
          config.setAllowedMcpServers(gating.allowed);
          config.setPendingMcpServers(gating.pending);
          await config.reinitializeMcpServers(mcpServers);
          const llmClient = config.getLlmClient?.();
          if (llmClient?.isInitialized?.()) {
            await llmClient.setTools?.();
          }
        } catch (error) {
          syncErrors.push(error);
        } finally {
          // Policy can change even when reconnecting fails.
          // 日本語: 再接続に失敗してもポリシーは変わり得るので、finally で必ず変更通知を送る。
          for (const session of sessions) {
            if (session.getConfig() !== config) continue;
            void this.connection
              .extNotification('qwen/notify/session/mcp-changed', {
                sessionId: session.getId(),
              })
              .catch((error: unknown) => {
                debugLogger.debug(
                  `MCP reload notification failed for session ${session.getId()}: ${error instanceof Error ? error.message : String(error)}`,
                );
              });
          }
        }
      }
      if (!discoveryConfig) {
        try {
          await this.createWorkspaceMcpDiscoveryConfig(settings);
        } catch (error) {
          syncErrors.push(error);
        }
      }
      if (syncErrors.length > 0) {
        throw new AggregateError(
          syncErrors,
          'Failed to synchronize MCP settings with live sessions',
        );
      }
      if (
        options.forceReconnectAll === true ||
        options.forceReconnectWhich !== undefined
      ) {
        await this.forceReconnectWorkspaceMcp(options.forceReconnectWhich);
      }
    });
  }

  private async forceReconnectWorkspaceMcp(
    requestedServerNames?: readonly string[],
  ): Promise<void> {
    const serverNames = new Set<string>();
    for (const config of [
      this.workspaceMcpDiscoveryConfig,
      this.config,
      ...this.getActiveSessions().map((session) => session.getConfig()),
    ]) {
      for (const name of Object.keys(config?.getMcpServers() ?? {})) {
        serverNames.add(name);
      }
    }

    const selectedServerNames = requestedServerNames
      ? [...new Set(requestedServerNames)].filter((name) =>
          serverNames.has(name),
        )
      : [...serverNames];
    const errors: unknown[] = [];
    for (const serverName of selectedServerNames) {
      try {
        const poolHasEntries =
          (this.mcpPool?.getSnapshot().byName[serverName]?.entryCount ?? 0) > 0;
        if (this.mcpPool && poolHasEntries) {
          const results = await this.mcpPool.restartByName(serverName);
          const failed = results.find((result) => !result.restarted);
          if (failed) {
            throw new Error(
              `MCP server ${JSON.stringify(serverName)} failed to reconnect: ${failed.reason ?? 'unknown error'}`,
            );
          }
          await Promise.all(
            this.getLiveMcpConfigs(serverName).map(async (config) => {
              const llmClient = config.getLlmClient?.();
              if (llmClient?.isInitialized?.()) {
                await llmClient.setTools?.();
              }
            }),
          );
        } else {
          await this.reconcileMcpServerAcrossLiveConfigs(
            serverName,
            'discover',
          );
        }
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        'Failed to force reconnect one or more MCP servers',
      );
    }
  }

  /**
   * Drain the workspace MCP transport pool. Called on shutdown so all
   * pool entries get a coordinated SIGTERM before process.exit. No-op
   * when pool is undefined (kill-switch mode).
   *
   * 日本語
   * ワークスペースの MCP トランスポートプールを排出する。シャットダウン時に呼ばれ、process.exit の前に
   * 全プールエントリへ協調的に SIGTERM を送る。プールが undefined（緊急停止スイッチのモード）なら何もしない。
   */
  async shutdownMcpPool(timeoutMs = 10_000): Promise<void> {
    if (!this.mcpPool) return;
    try {
      const result = await this.mcpPool.drainAll({ force: true, timeoutMs });
      if (result.forced > 0 || result.errors.length > 0) {
        debugLogger.warn(
          `MCP pool drain: ${result.drained} clean, ${result.forced} timed out, ` +
            `${result.errors.length} errors`,
        );
        throw new Error(
          `MCP pool drain incomplete: ${result.forced} forced, ${result.errors.length} errors`,
        );
      }
    } catch (err) {
      debugLogger.error(
        `MCP pool drainAll failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
    }
  }

  private finalizeSessionUsageOnTeardown(
    sessionId: string,
    session: Session,
    cleanupErrors?: unknown[],
  ): void {
    let sessionConfig: ReturnType<Session['getConfig']> | undefined;
    try {
      sessionConfig =
        typeof session?.getConfig === 'function'
          ? session.getConfig()
          : undefined;
    } catch (error) {
      cleanupErrors?.push(error);
    }
    let activeSessionId: string | undefined;
    try {
      activeSessionId = sessionConfig?.getSessionId?.();
    } catch (error) {
      cleanupErrors?.push(error);
    }
    const sessionIdsToFinalize =
      activeSessionId && activeSessionId !== sessionId
        ? [sessionId, activeSessionId]
        : [sessionId];
    for (const id of sessionIdsToFinalize) {
      if (sessionConfig) {
        try {
          persistSessionUsageOnClose(sessionConfig, id);
        } catch (error) {
          cleanupErrors?.push(error);
        }
      }
      try {
        uiTelemetryService.removeSession(id);
      } catch (error) {
        cleanupErrors?.push(error);
      }
    }
  }

  private async removeStoredSessionEntry(
    sessionId: string,
    session: Session,
    cleanupErrors: unknown[] = [],
    options: { shutdownConfig?: boolean } = {},
  ): Promise<void> {
    if (this.sessions.get(sessionId) !== session) return;
    const unreadPeerMessages = session.takeQueuedPeerDeliveries();
    try {
      session.dispose();
    } catch (error) {
      cleanupErrors.push(error);
    }
    // The Mods' session.end runs while the Config still answers.
    // 日本語: Mods（拡張）の session.end は、Config がまだ応答できる間に実行させる。
    try {
      await session.modsClosed;
    } catch (error) {
      cleanupErrors.push(error);
    }
    // Before the Config shuts down, which does not touch the registry:
    // a record left behind advertises a session that is gone, and peers
    // would keep addressing it until this process exits.
    // 日本語
    // Config のシャットダウン（レジストリには触れない）より前に行う。レコードが残ると既に存在しない
    // セッションを宣伝し続けることになり、他のピアはこのプロセスが終了するまでそこ宛てに送り続けてしまう。
    this.registeredSessions.delete(sessionId);
    this.expireHostedPeerDeliveries(unreadPeerMessages);
    try {
      await session.getConfig().unregisterSessionRegistry();
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (options.shutdownConfig !== false) {
      try {
        await session.getConfig().shutdown({ shutdownTelemetry: false });
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    try {
      this.mcpPool?.releaseSession(sessionId);
    } catch (error) {
      cleanupErrors.push(error);
    }
    this.finalizeSessionUsageOnTeardown(sessionId, session, cleanupErrors);
    try {
      await this.turnSkillLeases.collect(sessionId, true);
    } catch (error) {
      cleanupErrors.push(error);
    }
    this.sessions.delete(sessionId);
    this.sessionApprovalModeConverged.delete(sessionId);
    // R7-10: the registry outlives the session map entry while its runs
    // settle. Keep it reachable so the liveness gate still sees them.
    // Retention is bookkeeping, not cleanup: a Config that cannot answer
    // must not turn a successful close into a shutdown failure.
    // 日本語
    // R7-10: 実行（run）が決着するまで、レジストリはセッションマップのエントリより長く生きる。生存判定
    // ゲートが引き続き run を見られるよう参照可能に保つ。この保持は後片付けではなく記帳なので、応答できない
    // Config があっても、成功したクローズをシャットダウン失敗に変えてはならない（だから try で囲む）。
    try {
      // Prune here as well as on the delete-history path: a daemon that
      // closes sessions mid-run but never deletes history would otherwise
      // retain every one of their registries for its whole lifetime.
      // 日本語: 履歴削除の経路だけでなくここでも刈り込む。実行中にセッションを閉じるが履歴は削除しない
      // デーモンだと、そうしないと全セッションのレジストリを生存期間中ずっと保持してしまう。
      this.pruneDrainedWorkflowRegistries();
      const registry = session.getConfig().getWorkflowRunRegistry?.();
      if (registry && QwenAgent.isWorkflowRegistryDraining(registry)) {
        this.detachedWorkflowRegistries.add(registry);
      }
    } catch (error) {
      debugLogger.warn(
        `Session ${sessionId}: could not retain its workflow registry for liveness checks:`,
        error,
      );
    }
    // A Session missing from the next snapshot is how the daemon learns the
    // child released it — including when it never saw our close response.
    // 日本語: 次のスナップショットにセッションが無いことが、子プロセスがそれを解放したとデーモンが
    // 知る手段になる（デーモンがこちらのクローズ応答を受け取れなかった場合も含む）。
    this.activeWorkReporter?.notifyChanged();
    if (cleanupErrors.length > 0) {
      debugLogger.warn(
        `Session ${sessionId} closed after ${cleanupErrors.length} cleanup failure(s): ${cleanupErrors
          .map((error) =>
            error instanceof Error ? error.message : String(error),
          )
          .join('; ')}`,
      );
    }
  }

  private async withLiveSessionRestore<T>(
    sessionId: string,
    session: Session,
    options: SelectiveSessionRestoreOptions,
    operation: (
      config: Config,
      projection: SessionLiveRestoreProjection | undefined,
    ) => Promise<T>,
  ): Promise<T> {
    await session.recoverMessageDeletionContext();
    await session.assertCanStartTurn();
    const config = session.getConfig();
    const releaseGate = session.beginClose();
    try {
      await waitForSessionDrain(
        session.waitForActiveTurnsToSettle(),
        SESSION_DRAIN_TIMEOUT_MS,
        'restore',
      );
      const recorder = config.getChatRecordingService();
      const readProjection = () =>
        config
          .getSessionService()
          .readLiveRestoreProjection(sessionId, options);
      const projection = recorder
        ? await recorder.runWithWriteBarrier(readProjection)
        : await readProjection();
      if (!projection) throw new SessionWriterUnavailableError();
      return await operation(config, projection);
    } catch (error) {
      throw mapSessionRestoreRequestError(error, sessionId);
    } finally {
      releaseGate();
    }
  }

  private async cleanupUnstoredConfig(config: Config): Promise<void> {
    const sessionId = config.getSessionId();
    const cleanupKey = this.pendingConfigCleanupKey(
      config.getSessionRuntimeBaseDir(),
      sessionId,
    );
    try {
      await shutdownSessionConfig(config);
    } catch (error) {
      this.initializingConfigs.delete(config);
      const pending = this.pendingConfigCleanup.get(cleanupKey) ?? new Set();
      pending.add(config);
      this.pendingConfigCleanup.set(cleanupKey, pending);
      throw mapSessionWriterRequestError(error);
    }
    this.initializingConfigs.delete(config);
    const pending = this.pendingConfigCleanup.get(cleanupKey);
    pending?.delete(config);
    if (pending?.size === 0) {
      this.pendingConfigCleanup.delete(cleanupKey);
    }
  }

  private async cleanupAfterRequestFailure(
    error: unknown,
    cleanup: () => Promise<void>,
    sessionId?: string,
  ): Promise<never> {
    try {
      await cleanup();
    } catch (cleanupError) {
      debugLogger.warn(
        `Session cleanup failed while preserving the original request error: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      );
    }
    throw sessionId
      ? mapSessionRestoreRequestError(error, sessionId)
      : mapSessionWriterRequestError(error);
  }

  private pendingConfigCleanupKey(
    runtimeBaseDir: string,
    sessionId: string,
  ): string {
    return `${path.resolve(runtimeBaseDir)}\0${sessionId}`;
  }

  private withSessionRestoreMeta<
    T extends { _meta?: Record<string, unknown> | null },
  >(
    session: Session | undefined,
    response: T,
    suppressQuestionHint: boolean,
  ): T {
    const backgroundTurn = session?.getBackgroundTurn?.();
    const hasRunningBackgroundTasks = session?.hasRunningBackgroundTasks?.();
    const generatedUi = session?.getConfig().getBundledGeneratedUiStatus?.();
    if (
      backgroundTurn ||
      hasRunningBackgroundTasks !== undefined ||
      generatedUi
    ) {
      response = {
        ...response,
        _meta: {
          ...response._meta,
          ...(generatedUi ? { generatedUi } : {}),
          ...(backgroundTurn ? { backgroundTurn } : {}),
          ...(hasRunningBackgroundTasks !== undefined
            ? { hasRunningBackgroundTasks }
            : {}),
        },
      };
    }
    if (suppressQuestionHint || this.argv.restoreAskUserQuestion !== true) {
      return response;
    }
    if (!session?.shouldHintAskUserQuestionRestore()) {
      return response;
    }
    return {
      ...response,
      _meta: {
        ...(response._meta && typeof response._meta === 'object'
          ? response._meta
          : {}),
        [DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY]: true,
      },
    };
  }

  private deferAutomaticWorkForRestore(
    meta: Record<string, unknown> | null | undefined,
  ): boolean {
    if (
      meta?.[DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY] !== true
    ) {
      return false;
    }
    if (!this.isTrustedManagedParent()) {
      throw RequestError.invalidParams(
        undefined,
        'Deferred worktree restoration requires a trusted private ACP parent',
      );
    }
    return true;
  }

  private async retryPendingConfigCleanup(
    runtimeBaseDir: string,
    requiredSessionId?: string,
  ): Promise<void> {
    const resolvedRuntimeBaseDir = path.resolve(runtimeBaseDir);
    const configs = new Set<Config>();
    for (const pending of this.pendingConfigCleanup.values()) {
      for (const config of pending) {
        if (
          path.resolve(config.getSessionRuntimeBaseDir()) ===
          resolvedRuntimeBaseDir
        ) {
          configs.add(config);
        }
      }
    }
    for (const config of configs) {
      try {
        await this.cleanupUnstoredConfig(config);
      } catch (error) {
        if (config.getSessionId() === requiredSessionId) throw error;
        debugLogger.warn(
          `Deferred Config cleanup retry failed for session ${config.getSessionId()}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  private async closeStoredSession(
    sessionId: string,
    opts?: {
      requireFlush?: boolean;
      retirement?: boolean;
      drainTimeoutMs?: number;
      shutdownConfig?: boolean;
      waitForCloseGate?: boolean;
      /**
       * Close only if the Session holds no active work — the daemon's
       * automatic-cleanup path. Explicit close, kill, and shutdown leave this
       * unset and keep their force semantics.
       *
       * 日本語
       * セッションが稼働中の作業を何も保持していない場合だけ閉じる（デーモンの自動クリーンアップ経路）。
       * 明示的なクローズ・kill・シャットダウンはこれを未設定のままにし、強制的な意味を保つ。
       */
      onlyIfUnheld?: boolean;
      /**
       * Skip the #13004 memory flush — process teardown, where the design
       * record already counts skipped turns as lost. The generation aborts
       * below make the gate and drain return at once, so the flush would
       * otherwise spend almost the whole drain budget and hold exit open for it.
       *
       * 日本語
       * #13004 のメモリフラッシュを省略する（プロセス終了時用。設計記録では省略されたターンは失われるものと
       * 既に扱っている）。下の生成中断によりゲートと排出は即座に戻るので、そうしないとフラッシュが排出予算の
       * ほぼ全部を使い、その間ずっと終了を引き止めてしまう。
       */
      skipMemoryFlush?: boolean;
      cancelReason?: 'user';
    },
  ): Promise<{
    closed: boolean;
    holds: ActiveWorkHoldV1[];
    retirementUnavailable?: true;
  }> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      if (opts?.retirement)
        throw new Error('Retirement requires a live native session');
      this.mcpPool?.releaseSession(sessionId);
      // Already gone is the outcome the caller wanted, not a refusal.
      // 日本語: 既に存在しないのは呼び出し元が望んだ結果そのものであり、拒否ではない。
      return { closed: true, holds: [] };
    }

    const recorder = session.getConfig().getChatRecordingService();
    if (opts?.retirement && !recorder)
      return { closed: false, holds: [], retirementUnavailable: true };
    const requireFlush = opts?.requireFlush === true;
    if (requireFlush) {
      try {
        await recorder?.flush();
      } catch (error) {
        if (!opts?.retirement) throw error;
        debugLogger.warn(
          'Native retirement refused before close: recorder flush failed',
          error,
        );
        return { closed: false, holds: [], retirementUnavailable: true };
      }
    }
    const drainTimeoutMs = opts?.drainTimeoutMs ?? SESSION_DRAIN_TIMEOUT_MS;
    // The memory flush below spends only what the close budget has left: the
    // bridge sizes drainTimeoutMs under its own outer wait.
    // 日本語: 下のメモリフラッシュはクローズ予算の残りしか使わない。ブリッジは自分の外側の待ち時間より
    // 小さくなるよう drainTimeoutMs を決めている。
    const closeDeadline = Date.now() + drainTimeoutMs;
    const cancelClose = opts?.waitForCloseGate
      ? await beginSessionCloseAfterCurrentGate(session, drainTimeoutMs)
      : opts?.cancelReason === 'user'
        ? session.beginClose('user')
        : session.beginClose();
    const conditionalDrainDeadline = opts?.onlyIfUnheld
      ? Date.now() + drainTimeoutMs
      : undefined;
    // Reject known work before disturbing any active turn. The close gate
    // prevents new turns, but a turn that was already running can still settle
    // into a new hold while the drain below is in progress, so this early read
    // is an optimization rather than the final authorization.
    // 日本語
    // 実行中のターンを乱す前に、既知の作業があれば拒否する。クローズゲートは新しいターンを防ぐが、既に
    // 走っていたターンは下の排出中に新しい保持（hold）へ落ち着くことがあるので、この早期チェックは
    // 最終的な許可判定ではなく最適化にすぎない。
    if (opts?.onlyIfUnheld) {
      const holds = session.collectActiveWorkHolds({
        includeScheduledTasks: true,
      });
      if (holds.length > 0) {
        cancelClose();
        return { closed: false, holds };
      }
    }
    let removedFromStore = false;
    try {
      if (opts?.onlyIfUnheld) {
        // Let the turn that already owned the gate settle without cancelling
        // queues or stopping schedulers. It may create a hold while settling;
        // a refusal must leave the retained Session untouched.
        // 日本語: 既にゲートを持っていたターンは、キューの取り消しやスケジューラ停止をせずに決着させる。
        // 決着中に保持（hold）が生まれることがあり、その場合の拒否では保持中の Session に一切手を
        // 付けてはならない。
        await waitForSessionDrain(
          session.waitForActiveTurnsToSettle(),
          drainTimeoutMs,
          'close',
        );
        const holds = session.collectActiveWorkHolds({
          includeScheduledTasks: true,
        });
        if (holds.length > 0) {
          return { closed: false, holds };
        }
      }

      const abortReason = getPromptCancelAbortReason({
        [PROMPT_CANCEL_REASON_META_KEY]: opts?.cancelReason ?? 'interrupted',
      });
      for (const call of this.activePromptCalls.get(sessionId) ?? []) {
        session.cancelPromptAdmission(call.controller, abortReason);
      }
      for (const [requestId, generation] of this.generationControllers) {
        if (generation.sessionId !== sessionId) continue;
        generation.controller.abort(abortReason);
        this.generationControllers.delete(requestId);
      }
      await waitForSessionDrain(
        (async () => {
          try {
            session.cancelMcpAppCalls();
            await session.cancelPendingPrompt();
          } catch (err) {
            debugLogger.debug(
              `Session ${sessionId} cancel during close failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
          await session.waitForActiveTurnsToSettle();
        })(),
        conditionalDrainDeadline === undefined
          ? drainTimeoutMs
          : Math.max(1, conditionalDrainDeadline - Date.now()),
        'close',
        // Report the shared budget, not the phase-2 residue — a residue like
        // "1ms" hides that the settle phase consumed the budget and sends
        // oncall grepping for a timeout setting that does not exist.
        // 日本語: フェーズ 2 の残り時間ではなく共有予算の値を報告する。"1ms" のような残りを出すと、
        // 決着フェーズが予算を使い切ったことが隠れ、当番担当者が存在しないタイムアウト設定を探し回ることになる。
        drainTimeoutMs,
      );

      // Turns are settled; extract any the #13004 cadence skipped before the
      // session (and its cache-safe params) goes away, within what remains of
      // the close budget. No-op unless pending.
      // 日本語: ターンは決着済み。セッション（とそのキャッシュ安全なパラメータ）が消える前に、#13004 の
      // 実行間隔によりスキップされていたターンのメモリ抽出を、クローズ予算の残りの範囲で行う。
      // 保留が無ければ何もしない。
      const flushBudgetMs = closeDeadline - Date.now();
      if (!opts?.skipMemoryFlush) {
        const closingConfig = session.getConfig();
        const closingSessionId = closingConfig.getSessionId();
        const memoryManager = closingConfig.getMemoryManager?.();
        if (flushBudgetMs > 0) {
          await memoryManager?.flushPendingExtract?.(
            closingSessionId,
            flushBudgetMs,
          );
        } else {
          // A close has no later boundary to retry at, so parked turns are
          // lost here. Report the drop with its owed count instead of letting
          // it vanish behind an exhausted budget.
          // 日本語: クローズには後で再試行できる区切りが無いので、保留中のターンはここで失われる。
          // 予算切れの陰で黙って消えるのではなく、失われた件数とともに報告する。
          const owedTurns =
            memoryManager?.pendingExtractTurns?.(closingSessionId) ?? 0;
          if (owedTurns > 0) {
            debugLogger.warn(
              `#13004: dropped the close auto-memory flush because the close budget was exhausted; ${owedTurns} skipped turn(s) are lost at this boundary.`,
              {
                sessionId: closingSessionId,
                reason: 'close_budget_exhausted',
                owedTurns,
                flushBudgetMs,
              },
            );
          }
        }
      }

      const blockedByHolds = await this.runExclusiveHistoryMutation(
        sessionId,
        async () => {
          if (this.sessions.get(sessionId) !== session) {
            if (opts?.retirement)
              throw new Error('Native session changed during retirement');
            removedFromStore = true;
            return undefined;
          }

          // Existing out-of-scope work such as a cron turn may have
          // registered a background shell while it drained. Re-check after
          // every active turn has settled, while both the close gate and the
          // history-mutation gate still block destructive races.
          // 日本語: cron のターンなど対象外の既存作業が、排出中にバックグラウンドシェルを登録した
          // かもしれない。すべての実行中ターンが決着した後、クローズゲートと履歴変更ゲートの両方が
          // 破壊的な競合をまだ防いでいる間に再確認する。
          if (opts?.onlyIfUnheld) {
            const holds = session.collectActiveWorkHolds({
              includeScheduledTasks: true,
            });
            if (holds.length > 0) {
              return { closed: false, holds };
            }
          }

          // A Managed session's Runtime worker stops before its log is
          // finished, so nothing it runs outlives the log.
          // 日本語: Managed セッションの Runtime ワーカーはログが完了する前に停止するので、
          // そこで実行されるものがログより長生きすることはない。
          try {
            await session.getConfig().closeManagedRuntime?.();
          } catch (error) {
            debugLogger.error(
              `Session ${sessionId} Managed Runtime worker shutdown error:`,
              error,
            );
          }
          // Session multi-agent records deferred behind the turn that just
          // settled land now, while the recorder still accepts writes.
          // 日本語: 決着したばかりのターンの後ろに先送りされていたマルチエージェント記録を、
          // レコーダーがまだ書き込みを受け付けている今のうちに書き込む。
          await session.flushDeferredExternalRecords?.();
          recorder?.finalize();
          let flushError: unknown;
          try {
            await recorder?.flush();
          } catch (error) {
            flushError = error;
          }
          if (flushError !== undefined && requireFlush) {
            throw flushError;
          }

          let closeError: unknown;
          try {
            await recorder?.close();
          } catch (error) {
            closeError = error;
          }
          if (opts?.retirement && closeError !== undefined) throw closeError;
          if (recorder?.hasWriteOwnership()) {
            throw closeError ?? new SessionWriterUnavailableError();
          }

          const cleanupErrors: unknown[] = [];
          if (flushError !== undefined) cleanupErrors.push(flushError);
          if (closeError !== undefined) cleanupErrors.push(closeError);
          await this.removeStoredSessionEntry(
            sessionId,
            session,
            cleanupErrors,
            {
              shutdownConfig: opts?.shutdownConfig,
            },
          );
          removedFromStore = true;
          return undefined;
        },
        // The mutation wait shares the conditional close's budget too, or
        // the whole round trip can outlast the daemon's outer wait — the
        // coupling the drain budget exists to keep. The mutation body
        // itself stays untimed, so the guarantee remains approximate. The
        // message reports the shared budget, not the residue.
        // 日本語: 履歴変更の待ちも条件付きクローズと予算を共有する。そうしないと往復全体がデーモンの
        // 外側の待ち時間を超え得る（排出予算はまさにこの結合を保つためにある）。変更処理の本体自体は
        // 時間制限しないので、保証はあくまで近似。メッセージには残りではなく共有予算を出す。
        conditionalDrainDeadline === undefined
          ? drainTimeoutMs
          : Math.max(1, conditionalDrainDeadline - Date.now()),
        drainTimeoutMs,
      );
      if (blockedByHolds) return blockedByHolds;
    } finally {
      if (!removedFromStore) cancelClose();
    }
    return { closed: true, holds: [] };
  }

  private async discardStoredSessionIfCurrent(
    sessionId: string,
    session: Session,
    opts?: {
      requireFlush?: boolean;
      drainTimeoutMs?: number;
      shutdownConfig?: boolean;
      waitForCloseGate?: boolean;
      skipMemoryFlush?: boolean;
    },
  ): Promise<void> {
    if (this.sessions.get(sessionId) !== session) {
      return;
    }
    await this.closeStoredSession(sessionId, opts);
  }

  /**
   * Bind the one inbox every session this process hosts shares.
   *
   * Not awaited: binding a socket must not delay the first prompt, and a
   * session published before it resolves still registers — the address
   * is patched into every record when it arrives (`publishInboxAddress`).
   *
   * 日本語
   * このプロセスがホストする全セッションで共有する 1 つの受信箱をバインドする。
   *
   * await しない: ソケットのバインドが最初のプロンプトを遅らせてはならない。完了前に公開された
   * セッションも登録はされ、アドレスが届いた時点で全レコードに書き込まれる（`publishInboxAddress`）。
   */
  private startPeerMessaging(): void {
    if (this.peerMessagingStart) return;
    // A closed inbox stays closed: teardown runs on every exit path, and
    // a session registered after it must not resurrect the socket.
    // 日本語: 閉じた受信箱は閉じたまま。後片付けはあらゆる終了経路で走り、その後に登録された
    // セッションがソケットを復活させてはならない。
    if (this.peerMessagingClosed) return;
    // Imported statically on purpose. The transport's own imports are all
    // inside this file's existing static closure, so lazy-loading it buys
    // nothing — and a dynamic import of the core barrel turns it into a
    // code-splitting entry, which re-partitions the shared chunks and can
    // land modules the ACP fast path must not load (iconv-lite's tables)
    // in a chunk this file then imports statically.
    // 日本語
    // 意図的に静的 import している。トランスポート自身の import はすべてこのファイルの既存の静的な依存閉包に
    // 含まれるので、遅延ロードしても得るものが無い。さらに core のバレル（index）を動的 import すると
    // それがコード分割のエントリになり、共有チャンクが再分割されて、ACP の高速経路で読み込んではならない
    // モジュール（iconv-lite のテーブル）が、このファイルが静的に import するチャンクに入り込みかねない。
    this.peerMessagingStart = (async () => {
      try {
        const messaging = await PeerMessaging.start({
          // Every reader answers for the session the message is addressed
          // to: one process can host sessions from several workspaces.
          // 日本語: 各読み取り関数は、メッセージの宛先セッションについて答える。1 プロセスが複数の
          // ワークスペースのセッションをホストし得るため。
          getApprovalMode: (id) =>
            this.peerAddressedSession(id)?.getConfig().getApprovalMode() ??
            null,
          getPolicySetting: (id) =>
            this.peerAddressedSession(id)?.getSettings().merged.agents
              ?.crossSessionInbound as InboundPolicy | undefined,
          // Nobody watches a hold list for a session a program drives, so
          // a message that would wait for a review is refused instead.
          // 日本語: プログラムが駆動するセッションの保留リストを見る人はいないので、レビュー待ちに
          // なるはずのメッセージは代わりに拒否する。
          presentsHolds: false,
          updateSessionRegistryIpcPath: (ipcPath, ipcToken) =>
            this.publishInboxAddress(ipcPath, ipcToken),
          ownsSessionId: (id) => this.peerAddressedSession(id) !== undefined,
          submit: (modelText, displayText, delivery) =>
            !this.peerMessagingClosed &&
            delivery !== undefined &&
            (this.peerAddressedSession(
              delivery.toSessionId,
            )?.enqueuePeerMessage(modelText, displayText, delivery) ??
              false),
        });
        // A bind that could not start is not "started": the next hosted
        // session retries rather than the process staying dark until exit.
        // Except for a platform with no inbox transport. That refusal is
        // decided before any filesystem call and holds for every candidate
        // path, so no later session in this process can succeed; keep the
        // settled null so the attempt, and its log line, happen once.
        // 日本語
        // 開始できなかったバインドは「開始済み」ではない。プロセスが終了まで沈黙し続けるのではなく、
        // 次にホストされるセッションが再試行する。ただし受信箱のトランスポートが無いプラットフォームは例外。
        // その拒否はファイルシステム呼び出しより前に決まり、どの候補パスでも同じなので、このプロセスの
        // 後のセッションが成功することはない。決着済みの null を保持して、試行とそのログ行を 1 回で済ませる。
        if (
          messaging === null &&
          getLastPeerInboxFailure()?.cause !== 'unsupported_platform'
        ) {
          this.peerMessagingStart = null;
        }
        return messaging;
      } catch (error) {
        debugLogger.error(
          '[ACP] cross-session messaging failed to start:',
          error,
        );
        this.peerMessagingStart = null;
        return null;
      }
    })();
  }

  /**
   * The hosted session a cross-session message addressed to `id` is for.
   *
   * The map key froze when the session was published, while the record a
   * sender reads follows the Config's live id — /clear swaps the id under
   * a running session — so either spelling finds it. Only a session that
   * registered counts: one whose settings leave messaging off has no
   * record and is not addressable.
   *
   * 日本語
   * `id` 宛てのセッション間メッセージが対象とする、ホスト中のセッションを返す。
   *
   * マップのキーはセッション公開時に固定されるが、送信者が読むレコードは Config の現在の ID に追従する
   * （/clear は実行中セッションの下で ID を差し替える）ので、どちらの表記でも見つかるようにする。
   * 登録済みのセッションだけが対象で、設定でメッセージングを無効にしているセッションはレコードが無く宛先にできない。
   */
  private peerAddressedSession(id: string | undefined): Session | undefined {
    if (id === undefined) return undefined;
    const wanted = normalizeSessionIdForLookup(id);
    let addressed: Session | undefined;
    for (const [key, session] of this.sessions) {
      if (
        this.registeredSessions.has(key) &&
        (key === wanted ||
          normalizeSessionIdForLookup(session.getConfig().getSessionId()) ===
            wanted)
      ) {
        if (addressed !== undefined) return undefined;
        addressed = session;
      }
    }
    return addressed;
  }

  // 【補足】下の `??=` は左辺が null/undefined のときだけ代入する演算子。最初の呼び出しの Promise を保存し、
  // 2 回目以降は同じ Promise を返すことで後片付けを 1 回に限定している。
  /** Close the inbox and stop advertising it. Safe to call more than once. （受信箱を閉じて宣伝をやめる。複数回呼んでも安全） */
  closePeerMessaging(): Promise<void> {
    return (this.peerMessagingClose ??= this.finishPeerMessagingClose());
  }

  private expireHostedPeerDeliveries(
    deliveries: readonly PeerQueuedDelivery[],
  ): void {
    if (deliveries.length === 0 || !this.peerMessagingStart) return;
    const expiry = this.peerMessagingStart
      .then((messaging) => messaging?.expireQueued(deliveries))
      .catch((error: unknown) => {
        debugLogger.debug('[ACP] sending peer expiry receipts failed:', error);
      });
    this.pendingPeerExpiries.add(expiry);
    void expiry.then(() => this.pendingPeerExpiries.delete(expiry));
  }

  private async finishPeerMessagingClose(): Promise<void> {
    this.peerMessagingClosed = true;
    const pending = this.peerMessagingStart;
    if (!pending) return;
    // Detach before the first await. An active turn can finish while the
    // socket closes, and nothing we expire should still be runnable.
    // 日本語: 最初の await より前に切り離す。ソケットを閉じている間に実行中のターンが終わることがあり、
    // 期限切れにするものがまだ実行可能であってはならない。
    const unread = [...this.sessions.values()].flatMap((session) =>
      session.takeQueuedPeerDeliveries(),
    );
    try {
      await (await pending)?.close(unread);
    } catch (error) {
      debugLogger.debug(
        `[ACP] closing cross-session messaging failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    this.inboxAddress = null;
    await Promise.all(this.pendingPeerExpiries);
  }

  /**
   * Give a newly published session a registry record of its own.
   *
   * Only when that session itself takes part in messaging. A record
   * with no inbox behind it would put a name in every peer's listing
   * that can be addressed and never answered, which is worse than not
   * appearing at all — the interactive UI registers unconditionally
   * because its record also answers "what is running right now", a
   * question nobody asks of a session a daemon is driving.
   *
   * 日本語
   * 新しく公開されたセッションに、そのセッション専用のレジストリレコードを与える。
   *
   * ただしそのセッション自身がメッセージングに参加する場合に限る。背後に受信箱が無いレコードは、
   * 宛先指定はできるのに決して応答しない名前をすべてのピアの一覧に載せることになり、載らないより悪い。
   * 対話型 UI が無条件に登録するのは、そのレコードが「今何が動いているか」にも答えるからで、
   * デーモンが駆動するセッションについてはそれを問う者はいない。
   */
  private registerHostedSession(
    sessionId: string,
    config: Config,
    settings: LoadedSettings,
  ): void {
    // Each session decides for itself: one process can host sessions from
    // more than one workspace, and a record exists to be addressed, so it
    // is written only when that session takes part. Read off this session's
    // own `config`, never a process-startup one. The suppressions count
    // here exactly as they do in the interactive UI: without them a hosted
    // safe-mode or bare session binds an inbox and publishes its `ipcPath`,
    // advertising itself as reachable from the mode that exists to close
    // that surface — and, having an `ipcPath`, is also allowed to send.
    // 日本語
    // 各セッションが自分で判断する。1 プロセスが複数ワークスペースのセッションをホストし得て、レコードは
    // 宛先にされるために存在するので、そのセッションが参加する場合にのみ書き込む。判定はプロセス起動時の
    // ものではなく、このセッション自身の `config` から読む。抑止条件は対話型 UI と全く同じに数える。
    // それが無いと、ホストされた safe モードや bare のセッションが受信箱をバインドして `ipcPath` を公開し、
    // その窓口を閉じるために存在するモードなのに到達可能だと宣伝し、さらに `ipcPath` を持つことで送信まで
    // 許されてしまう。
    if (!isCrossSessionMessagingActive(settings.merged, config)) return;
    // Bound by the first session that needs it rather than at startup: an
    // ACP process with no session has nothing to advertise and nobody to
    // receive for, and this is also the first moment the agent exists.
    // 日本語: 起動時ではなく、それを必要とする最初のセッションでバインドする。セッションの無い ACP
    // プロセスには宣伝するものも受信する相手も無く、またここはエージェントが存在する最初の時点でもある。
    this.startPeerMessaging();
    if (this.registeredSessions.has(sessionId)) return;
    this.registeredSessions.add(sessionId);
    config.trackSessionRegistration(
      registerSession({
        sessionId,
        cwd: config.getTargetDir(),
        qwenVersion: config.getCliVersion() ?? null,
        // What spawned this process, as far as it can tell: the daemon
        // marks the children it starts, and anything else running
        // `qwen --acp` is a client driving it directly.
        // 日本語: このプロセスを起動したものが（分かる範囲で）何か。デーモンは自分が起動した子プロセスに
        // 印を付けており、それ以外で `qwen --acp` を実行しているのはクライアントが直接駆動している場合。
        kind: process.env[QWEN_CODE_SERVE_ENV] === '1' ? 'serve' : 'headless',
        // One record per session rather than one per process: they have
        // separate ids, names and working directories.
        // 日本語: レコードはプロセスごとではなくセッションごとに 1 つ。ID・名前・作業ディレクトリが別々だから。
        slot: 'own',
      }),
    );
    if (this.inboxAddress) {
      void config.updateSessionRegistryIpcPath(
        this.inboxAddress.ipcPath,
        this.inboxAddress.ipcToken,
      );
    }
  }

  /**
   * Write the inbox address into every hosted session's record.
   *
   * They share one address, so this runs once per bind rather than once
   * per session, and again with `undefined` at close so no record
   * advertises a socket that is gone.
   *
   * 日本語
   * 受信箱のアドレスを、ホスト中の全セッションのレコードに書き込む。
   *
   * 全セッションが 1 つのアドレスを共有するので、セッションごとではなくバインドごとに 1 回実行し、
   * クローズ時には `undefined` で再度実行して、もう存在しないソケットを宣伝するレコードが残らないようにする。
   */
  private async publishInboxAddress(
    ipcPath: string | undefined,
    ipcToken?: string,
  ): Promise<void> {
    this.inboxAddress =
      ipcPath !== undefined && ipcToken !== undefined
        ? { ipcPath, ipcToken }
        : null;
    await Promise.allSettled(
      [...this.sessions.values()].map((session) =>
        session.getConfig().updateSessionRegistryIpcPath(ipcPath, ipcToken),
      ),
    );
  }

  // 【補足】非 Managed の終了経路（SIGTERM/SIGINT、IDE 切断）で全セッションを破棄する。runAcpAgent() 内の
  // disposeSessionsOnce() から 1 回だけ呼ばれる。稼働中作業の報告を止め、生成処理を中断し、受信箱を閉じてから
  // 各セッションをメモリフラッシュ無しでクローズする。
  async disposeSessions(): Promise<void> {
    this.activeWorkReporter?.dispose();
    this.activeWorkReporter = undefined;
    for (const generation of this.generationControllers.values()) {
      generation.controller.abort();
    }
    this.generationControllers.clear();
    for (const controller of this.workspaceGenerationControllers.values()) {
      controller.abort();
    }
    this.workspaceGenerationControllers.clear();
    // After the aborts, so a slow inbox drain cannot keep a running turn
    // executing tools after the client is gone; ahead of the record
    // teardown below, because the close's address clear is a patch the
    // records must still be there for (the ordering
    // finishManagedShutdown states).
    // 日本語: 中断（abort）の後に行う。遅い受信箱の排出のせいで、クライアントが去った後も実行中の
    // ターンがツールを実行し続けることがないように。また下のレコード後片付けより前に行う。クローズ時の
    // アドレス消去はレコードがまだ存在することを前提としたパッチだから（finishManagedShutdown と同じ順序）。
    await this.closePeerMessaging();
    await Promise.allSettled(
      [...this.sessions.entries()].map(([sessionId, session]) =>
        this.discardStoredSessionIfCurrent(sessionId, session, {
          waitForCloseGate: true,
          // SIGTERM/SIGINT and IDE disconnect both land here: no outer bridge
          // timeout bounds this drain, so the flush must not size it.
          // 日本語: SIGTERM/SIGINT と IDE 切断はどちらもここに来る。この排出を制限する外側のブリッジの
          // タイムアウトが無いので、メモリフラッシュに排出時間を左右させてはならない。
          skipMemoryFlush: true,
        }),
      ),
    );
    // Any session whose budgeted close/drain threw before reaching
    // removeStoredSessionEntry is still in `this.sessions`; sweep its live
    // telemetry bucket per session so its delta is not lost on process exit.
    // 日本語: 予算付きのクローズ/排出が removeStoredSessionEntry に到達する前に throw したセッションは
    // まだ `this.sessions` に残っている。プロセス終了時に差分が失われないよう、セッションごとに
    // 稼働中のテレメトリ集計を確定させる。
    for (const [sessionId, session] of [...this.sessions.entries()]) {
      this.finalizeSessionUsageOnTeardown(sessionId, session);
    }
    // Turn admission can return a peer item to the queue after the inbox's
    // first snapshot. Session disposal detaches those items as well.
    // 日本語: ターンの受け入れ処理が、受信箱の最初のスナップショットの後にピアの項目をキューへ戻すことが
    // ある。セッションの破棄はそれらの項目も切り離す。
    await Promise.all(this.pendingPeerExpiries);
    await Promise.allSettled(
      [...this.pendingConfigCleanup.values()]
        .flatMap((configs) => [...configs])
        .map((config) => this.cleanupUnstoredConfig(config)),
    );
    this.disposeTranscriptReplayConfigs();
  }

  constructor(
    private config: Config,
    private settings: LoadedSettings,
    private argv: CliArgs,
    private connection: AgentSideConnection,
    private readonly expectedPrivateParentCapability?: string,
    private readonly sessionWriterLeaseEnabledAtStartup = false,
    private readonly managedToolInvocationGuard?: ToolInvocationGuard,
    private readonly externalToolGuardProviderAttached = false,
    private readonly conversationsRuntimeProvenance = false,
    private readonly hostExecutionEngine: SessionExecutionEngine = 'legacy',
    private readonly managedRuntimeEnvironment?: ConfigParameters['managedRuntimeEnvironment'],
  ) {
    this.workspaceSettings = settings;
    if (expectedPrivateParentCapability !== undefined) {
      const onClosed = () => {
        this.workflowAncestorTrustConnected = false;
      };
      // ACP initializes the connection after its agent factory returns.
      // 日本語: ACP はエージェントのファクトリが返った後に接続を初期化するので、`Promise.resolve().then`
      // で 1 ティック遅らせてから `connection.closed` を参照する。
      void Promise.resolve()
        .then(() => connection.closed)
        .then(onClosed, onClosed);
    }
    if (config.getShellExecutionSandbox?.()) {
      throw new Error(
        'Tool execution sandbox does not support ACP sessions yet.',
      );
    }
    // Pool kill switch via env var so operators can A/B compare or
    // roll back without rebuilding. `run-qwen-serve.ts` sets this when
    // `--no-mcp-pool` is passed at daemon startup.
    // 日本語: 運用者が再ビルドなしで A/B 比較やロールバックできるよう、環境変数でプールを停止できる。
    // デーモン起動時に `--no-mcp-pool` が渡されると `run-qwen-serve.ts` がこれを設定する。
    if (process.env['QWEN_SERVE_NO_MCP_POOL'] === '1') {
      this.mcpPool = undefined;
      this.workspaceMcpBudget = undefined;
    } else {
      // Construct the workspace-scoped budget controller when
      // `--mcp-client-budget=N` was set at boot. With the pool active,
      // this controller's accounting REPLACES per-session copies.
      // 日本語: 起動時に `--mcp-client-budget=N` が設定されていれば、ワークスペース単位の予算コントローラーを
      // 構築する。プールが有効な間は、このコントローラーの集計がセッションごとの集計を「置き換える」。
      this.workspaceMcpBudget = createWorkspaceMcpBudget((event) => {
        this.broadcastBudgetEvent(event);
      });
      this.mcpPool = new McpTransportPool(this.config, {
        workspaceContext: this.config.getWorkspaceContext(),
        debugMode: this.config.getDebugMode(),
        // sendSdkMcpMessage left undefined: SDK MCP servers always
        // bypass the pool via createUnpooledConnection (per-session
        // routing through ACP control plane). The legacy
        // McpClientManager path retains its own per-session SDK
        // wiring; pool-mode discoverAllMcpToolsViaPool delegates SDK
        // MCP to that bypass.
        // 日本語: sendSdkMcpMessage はあえて未指定。SDK MCP サーバーは常に createUnpooledConnection で
        // プールを迂回する（ACP 制御プレーン経由のセッション単位ルーティング）。従来の McpClientManager 経路は
        // 独自のセッション単位 SDK 配線を持ち、プールモードの discoverAllMcpToolsViaPool は SDK MCP を
        // その迂回経路に委ねる。
        pooledTransports: parsePooledTransports(
          process.env['QWEN_SERVE_MCP_POOL_TRANSPORTS'],
        ),
        drainDelayMs: parsePoolDrainMs(
          process.env['QWEN_SERVE_MCP_POOL_DRAIN_MS'],
        ),
        budget: this.workspaceMcpBudget,
      });
    }
  }

  /**
   * Single choke point for pinning the runtime root of an operation to a
   * settings object and a cwd. Every caller in this class goes through here
   * rather than calling `runWithAcpRuntimeOutputDir` directly, so the routing
   * is composed in exactly one place. Which settings to pin with is still the
   * caller's decision at this level: callers that already hold deliberately
   * scoped settings (workspace MCP discovery, live-session scope checks,
   * session creation) pass them in. Per-request session-management handlers
   * (list, delete, rename, transcript page, transcript turn index, settled
   * turn status, and the non-live branch of loadUpdates) must not make that
   * decision themselves — they use `runWithPinnedRuntimeBaseDirForRequest`
   * below. Session load and
   * resume resolve the request's settings at the call site deliberately,
   * under profiler instrumentation, because they adopt those settings for
   * the session afterwards.
   *
   * 日本語
   * 処理のランタイムルートを、ある設定オブジェクトと cwd に固定（pin）するための唯一の関所。このクラスの
   * 呼び出し元はすべて `runWithAcpRuntimeOutputDir` を直接呼ばずにここを通るので、ルーティングの組み立ては
   * 1 箇所だけで行われる。どの設定で固定するかは、この層では依然として呼び出し元が決める。意図的に
   * スコープを絞った設定を既に持つ呼び出し元（ワークスペース MCP の検出、稼働中セッションのスコープ確認、
   * セッション作成）はそれを渡す。リクエスト単位のセッション管理ハンドラ（一覧・削除・改名・トランスクリプト
   * のページ、ターン索引、決着済みターン状態、loadUpdates の非稼働分岐）は自分で判断してはならず、下の
   * `runWithPinnedRuntimeBaseDirForRequest` を使う。セッションの load と resume は、後でその設定をセッションに
   * 採用するため、プロファイラ計測下の呼び出し箇所で意図的にリクエストの設定を解決する。
   * 【補足】「ランタイムルート」はセッションの一時ファイルや出力の置き場所。ワークスペースごとに異なるため、
   * 別ワークスペースの設定で固定すると他のワークスペースに書き込んでしまう。
   */
  private runWithPinnedRuntimeBaseDir<T>(
    settings: LoadedSettings,
    cwd: string,
    operation: () => T,
  ): T {
    return runWithAcpRuntimeOutputDir(settings, cwd, operation);
  }

  /**
   * Per-request form of `runWithPinnedRuntimeBaseDir` for handlers that act
   * on a caller-supplied cwd. It resolves the settings for THAT cwd itself,
   * so the "which settings pin this operation" decision is made here, once,
   * and a handler cannot reach the pin with the process-wide `this.settings`
   * cache — the bug class fixed in #10095 (three handlers composed the
   * routing by hand and pinned another workspace's runtime root). The
   * operation receives the resolved settings for handlers that also need
   * them inside the pinned scope.
   *
   * 日本語
   * 呼び出し元が指定した cwd に対して動くハンドラ向けの、`runWithPinnedRuntimeBaseDir` のリクエスト単位版。
   * その cwd 用の設定を自分で解決するので、「どの設定でこの処理を固定するか」の判断はここで 1 回だけ行われ、
   * ハンドラがプロセス全体の `this.settings` キャッシュで固定してしまうことはない（#10095 で直したバグの種類:
   * 3 つのハンドラが手作業でルーティングを組み立て、別ワークスペースのランタイムルートで固定していた）。
   * 固定したスコープ内でも設定を必要とするハンドラのために、処理関数には解決済みの設定が渡される。
   */
  private runWithPinnedRuntimeBaseDirForRequest<T>(
    cwd: string,
    operation: (settings: LoadedSettings) => T,
  ): T {
    const settings = loadSettingsCached(cwd);
    return this.runWithPinnedRuntimeBaseDir(settings, cwd, () =>
      operation(settings),
    );
  }

  /**
   * Whether an ungated restore replay (qwen/session/loadUpdates) may
   * finalize dangling tool calls. A session with an active turn — a client
   * prompt or an autonomous goal/cron/notification turn — may still owe the
   * trailing call's result, so the replay keeps it pending and lets the
   * live stream deliver it (#9704). Samples the turn state before the
   * transcript read and again at replay time so a turn that starts or
   * settles inside the read window is seen. Not for the live loadSession
   * path: that restore runs under the close gate, which drains active
   * turns, blocks new ones, and reports closing=true — so isTurnIdle()
   * there is structurally false and would keep genuinely abandoned calls
   * pending forever.
   *
   * 日本語
   * ゲートを通さない復元再生（qwen/session/loadUpdates）が、宙ぶらりんのツール呼び出し（結果の無い呼び出し）を
   * 確定させてよいかどうか。実行中のターン（クライアントのプロンプト、または自律的なゴール/cron/通知の
   * ターン）があるセッションは、末尾の呼び出しの結果をまだ返す途中かもしれないので、再生ではそれを
   * 保留のままにし、ライブストリームに届けさせる（#9704）。トランスクリプト読み込みの前と再生時の 2 回
   * ターン状態を採取し、読み込み中に開始・決着したターンも見逃さない。
   * 稼働中の loadSession 経路には使わない。そちらの復元はクローズゲートの下で行われ、実行中ターンを排出し、
   * 新規ターンを阻止し、closing=true を報告する。そのため isTurnIdle() は構造的に false になり、本当に
   * 放棄された呼び出しを永久に保留のままにしてしまう。
   */
  private finalizeDanglingForRestore(
    session: Session | undefined,
    turnIdleBeforeRead: boolean,
  ): boolean {
    const idleAtReplay = session?.isTurnIdle() ?? true;
    const finalize = turnIdleBeforeRead && idleAtReplay;
    // Template literal, not printf-style placeholders: createDebugLogger's
    // formatArgs does no util.format substitution, it space-joins the args.
    // 日本語: printf 形式のプレースホルダ（%s 等）ではなくテンプレートリテラルを使う。createDebugLogger の
    // formatArgs は util.format の置換をせず、引数を空白で連結するだけだから。
    debugLogger.debug(
      `[ACP] restore replay finalizeDangling=${finalize} (idleBeforeRead=${turnIdleBeforeRead}, idleAtReplay=${idleAtReplay}) session=${session?.getId() ?? '(non-live)'}`,
    );
    return finalize;
  }

  private async assertLiveSessionScope(
    config: Config,
    settings: LoadedSettings,
    cwd: string,
  ): Promise<void> {
    if (path.resolve(config.storage.getProjectRoot()) !== path.resolve(cwd)) {
      throw RequestError.invalidParams(
        undefined,
        'The live session belongs to another workspace.',
      );
    }
    const requestedRuntimeBaseDir = await this.runWithPinnedRuntimeBaseDir(
      settings,
      cwd,
      () => Storage.getRuntimeBaseDir(),
    );
    if (
      path.resolve(config.getSessionRuntimeBaseDir()) !==
      path.resolve(requestedRuntimeBaseDir)
    ) {
      throw mapSessionWriterRequestError(new SessionWriterUnavailableError());
    }
  }

  /** Expose the pool's workspace-scoped budget controller for snapshot builders. （スナップショット構築処理向けに、プールのワークスペース単位予算コントローラーを公開する） */
  getWorkspaceMcpBudget(): WorkspaceMcpBudget | undefined {
    return this.workspaceMcpBudget;
  }

  /**
   * Fan-out a workspace-scoped MCP budget event to every active
   * session's SSE bus. Each notification is independently
   * fire-and-forget.
   *
   * 日本語
   * ワークスペース単位の MCP 予算イベントを、稼働中の全セッションの SSE バスへ一斉配信（fan-out）する。
   * 各通知は独立した「投げっぱなし（fire-and-forget）」。
   */
  private broadcastBudgetEvent(event: McpBudgetEvent): void {
    // The QwenAgent's `this.connection` is the single ACP channel to
    // the daemon. The daemon's bridge `bridgeClient.extNotification`
    // resolves the per-session SSE bus from the `sessionId` field of
    // each notification — so we send N notifications (one per active
    // session id) over the same connection. Each notification is
    // independently fire-and-forget; a mid-flight ACP disconnect
    // shouldn't sink delivery to siblings.
    //
    // Snapshot the session id list before the async fan-out so a
    // concurrent `killSession` can't corrupt the iterator.
    //
    // 日本語
    // QwenAgent の `this.connection` はデーモンへの唯一の ACP チャネル。デーモン側ブリッジの
    // `bridgeClient.extNotification` は各通知の `sessionId` フィールドからセッションごとの SSE バスを
    // 解決するので、同じ接続上で N 個（稼働中セッション ID ごとに 1 つ）の通知を送る。各通知は独立に
    // 投げっぱなしで、途中で ACP が切断されても他のセッションへの配信を巻き込まない。
    //
    // 非同期の一斉配信の前にセッション ID の一覧をスナップショットし、並行する `killSession` が
    // イテレータを壊せないようにする。
    // 【補足】`void promise` は「戻り値の Promise を意図的に待たない」ことを示す書き方（lint 対策も兼ねる）。
    const sessionIds = Array.from(this.sessions.keys());
    for (const sid of sessionIds) {
      void this.connection
        .extNotification('qwen/notify/session/mcp-budget-event', {
          v: 1,
          sessionId: sid,
          // Tag workspace-scoped events so SDK reducers can branch.
          // 日本語: SDK のリデューサーが分岐できるよう、ワークスペース単位のイベントであることを示すタグを付ける。
          // 【補足】`as const` はリテラル型 'workspace' に固定する（string に広げない）TypeScript の構文。
          scope: 'workspace' as const,
          ...event,
        })
        .catch((err: unknown) => {
          debugLogger.debug(
            `MCP workspace budget event delivery to session ${sid} failed ` +
              `(kind=${event.kind}): ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    }
  }

  // 【補足】ACP の `initialize` 要求（接続直後に 1 回）。クライアントの能力（clientCapabilities）を受け取り、
  // プライベート親（デーモン）かどうかの信頼判定、稼働中作業報告（active-work）のネゴシエーションなどを行って、
  // エージェント側の能力・認証方式を返す。
  async initialize(args: InitializeRequest): Promise<InitializeResponse> {
    markAcpStartup('initializeHandlerStart');
    if (this.privateParentState === 'rejected') {
      throw RequestError.invalidParams(
        undefined,
        'Invalid private ACP parent capability',
      );
    }
    if (this.privateParentState === 'uninitialized') {
      const expectedCapability = this.expectedPrivateParentCapability;
      if (expectedCapability === undefined) {
        this.privateParentState = 'untrusted';
      } else {
        const suppliedCapability =
          args._meta?.[PRIVATE_PARENT_CAPABILITY_META_KEY];
        const suppliedBuffer =
          typeof suppliedCapability === 'string'
            ? Buffer.from(suppliedCapability)
            : undefined;
        const expectedBuffer = Buffer.from(expectedCapability);
        if (
          suppliedBuffer !== undefined &&
          suppliedBuffer.length === expectedBuffer.length &&
          timingSafeEqual(suppliedBuffer, expectedBuffer)
        ) {
          this.privateParentState = 'trusted';
        } else {
          this.privateParentState = 'rejected';
          throw RequestError.invalidParams(
            undefined,
            'Invalid private ACP parent capability',
          );
        }
      }
    }
    this.clientCapabilities = args.clientCapabilities;
    const authMethods = pickAuthMethodsForAuthRequired(
      this.config.getCurrentAuthType?.() ?? this.config.getAuthType?.(),
    );
    const version = process.env['CLI_VERSION'] || process.version;

    const response: InitializeResponse = {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: {
        name: 'qwen-code',
        title: 'Qwen Code',
        version,
      },
      authMethods,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: true,
          audio: true,
          embeddedContext: true,
        },
        sessionCapabilities: {
          list: {},
          resume: {},
        },
        mcpCapabilities: {
          sse: true,
          http: true,
        },
        _meta: {
          imageCapability: IMAGE_CAPABILITY,
        },
      },
    };
    markAcpStartup('initializeHandlerEnd');
    markAcpStartup('responseBuilt');
    let startupProfile;
    try {
      startupProfile = buildAndFreezeAcpStartupProfile();
    } catch {
      startupProfile = undefined;
    }
    const requestedProfile = args._meta?.[CHANNEL_STARTUP_PROFILE_META_KEY];
    const profileRequested =
      requestedProfile !== null &&
      typeof requestedProfile === 'object' &&
      !Array.isArray(requestedProfile) &&
      (requestedProfile as Record<string, unknown>)['v'] ===
        CHANNEL_STARTUP_PROFILE_VERSION;
    const requestedActiveWork = args._meta?.[ACTIVE_WORK_HEARTBEAT_META_KEY];
    const activeWorkRequested =
      requestedActiveWork !== null &&
      typeof requestedActiveWork === 'object' &&
      !Array.isArray(requestedActiveWork) &&
      (requestedActiveWork as Record<string, unknown>)['v'] ===
        ACTIVE_WORK_HEARTBEAT_VERSION;
    // The daemon proposes a cadence; we answer with the one we will actually
    // use, clamped into the range both sides agree on. The daemon clamps the
    // echo again — neither side trusts the other to pick a sane number, and a
    // flood or a multi-hour interval would each break freshness in its own way.
    // 日本語: デーモンが通知間隔を提案し、こちらは実際に使う値を双方合意の範囲に丸めて返す。デーモンも
    // 返された値を再度丸める。どちらも相手が妥当な数値を選ぶとは信用していない。通知の洪水も数時間間隔も、
    // それぞれ別の形で情報の鮮度を損なうから。
    const activeWorkIntervalMs = activeWorkRequested
      ? clampActiveWorkIntervalMs(
          (requestedActiveWork as Record<string, unknown>)['intervalMs'],
        )
      : undefined;
    const requestedActiveWorkCategories = activeWorkRequested
      ? (requestedActiveWork as Record<string, unknown>)['categories']
      : undefined;
    const activeWorkCategories = activeWorkRequested
      ? Array.isArray(requestedActiveWorkCategories)
        ? ACTIVE_WORK_HOLD_CATEGORIES.filter((category) =>
            requestedActiveWorkCategories.includes(category),
          )
        : ACTIVE_WORK_LEGACY_HOLD_CATEGORIES
      : undefined;
    const requestedChannelLiveness = args._meta?.[CHANNEL_LIVENESS_META_KEY];
    const channelLivenessRequested =
      requestedChannelLiveness !== null &&
      typeof requestedChannelLiveness === 'object' &&
      !Array.isArray(requestedChannelLiveness) &&
      (requestedChannelLiveness as Record<string, unknown>)['v'] ===
        CHANNEL_LIVENESS_VERSION;
    if (activeWorkIntervalMs !== undefined) {
      this.activeWorkReporter?.dispose();
      this.activeWorkReporter = new ActiveWorkReporter(
        (method, params) => this.connection.extNotification(method, params),
        () => this.sessions.values(),
        activeWorkIntervalMs,
        activeWorkCategories ?? [],
      );
    }

    const responseMeta: Record<string, unknown> = {
      ...(args._meta?.[SESSION_RETIREMENT_RECEIPT_META_KEY] === 1
        ? { [SESSION_RETIREMENT_RECEIPT_META_KEY]: 1 }
        : {}),
      ...(this.managedToolInvocationGuard
        ? {
            [EXTERNAL_TOOL_GUARD_READY_META_KEY]:
              EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
          }
        : {}),
      ...(profileRequested && startupProfile
        ? { [CHANNEL_STARTUP_PROFILE_META_KEY]: startupProfile }
        : {}),
      ...(activeWorkIntervalMs !== undefined
        ? {
            [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
              v: ACTIVE_WORK_HEARTBEAT_VERSION,
              intervalMs: activeWorkIntervalMs,
              categories: [...(activeWorkCategories ?? [])],
            },
          }
        : {}),
      ...(channelLivenessRequested
        ? {
            [CHANNEL_LIVENESS_META_KEY]: {
              v: CHANNEL_LIVENESS_VERSION,
            },
          }
        : {}),
    };
    return Object.keys(responseMeta).length > 0
      ? { ...response, _meta: responseMeta }
      : response;
  }

  // 【補足】ACP の `authenticate` 要求。methodId を zod で AuthType 列挙値として検証し、キャッシュ済み認証情報を消して
  // から refreshAuthWithPersistedReasoning() で認証をやり直す。Qwen OAuth のデバイス認可では、認可 URL を
  // `authenticate/update` 拡張通知でクライアントへ送る。
  async authenticate({ methodId }: AuthenticateRequest): Promise<void> {
    const method = z.nativeEnum(AuthType).parse(methodId);
    const currentAuthType =
      this.config.getCurrentAuthType?.() ?? this.config.getAuthType?.();
    // The wire resolver throws on a hand-edited invalid `wireApi` anywhere in
    // modelProviders; re-authentication is the repair path, so tolerate the
    // failure instead of rejecting it outright. The fallback must preserve
    // the wire the session is actually on — falling back to the requested
    // method could re-authenticate onto a wire that holds no models.
    // 日本語
    // ワイヤ（通信方式）リゾルバーは、modelProviders 内のどこかに手編集された不正な `wireApi` があると throw
    // する。再認証こそがその修復手段なので、ここで即座に拒否せず失敗を許容する。フォールバックはセッションが
    // 実際に使っているワイヤを保たなければならない。要求された方式にフォールバックすると、モデルを 1 つも
    // 持たないワイヤへ再認証してしまう可能性がある。
    let authType = method;
    if (method === AuthType.USE_OPENAI) {
      const seeded =
        currentAuthType === AuthType.USE_OPENAI_RESPONSES
          ? currentAuthType
          : method;
      try {
        authType = resolveModelSelectionAuthType(
          seeded,
          this.config.getModel(),
          this.settings.merged.modelProviders,
          this.settings.merged.providerProtocol,
          this.config.getCurrentModelRegistryBaseUrl?.(),
        );
      } catch {
        authType = seeded;
      }
    }

    let authUri: string | undefined;
    const authUriHandler = (deviceAuth: DeviceAuthorizationData) => {
      authUri = deviceAuth.verification_uri_complete;
      void this.connection.extNotification('authenticate/update', {
        _meta: { authUri },
      });
    };

    if (method === AuthType.QWEN_OAUTH) {
      qwenOAuth2Events.once(QwenOAuth2Event.AuthUri, authUriHandler);
    }

    await clearCachedCredentialFile();
    try {
      await this.refreshAuthWithPersistedReasoning(
        this.config,
        this.settings,
        authType,
      );
      this.settings.setValue(
        SettingScope.User,
        'security.auth.selectedType',
        method === AuthType.USE_OPENAI &&
          this.settings.forScope(SettingScope.User).settings.security?.auth
            ?.selectedType === AuthType.USE_OPENAI_RESPONSES
          ? AuthType.USE_OPENAI_RESPONSES
          : method,
      );
    } finally {
      if (method === AuthType.QWEN_OAUTH) {
        qwenOAuth2Events.off(QwenOAuth2Event.AuthUri, authUriHandler);
      }
    }
  }

  private hasHostedSessionId(sessionId: string): boolean {
    return (
      this.sessions.has(sessionId) ||
      [...this.sessions.values()].some(
        (session) =>
          normalizeSessionIdForLookup(session.getConfig().getSessionId()) ===
          sessionId,
      )
    );
  }

  private assertHostedSessionIdAvailable(sessionId: string): void {
    if (this.hasHostedSessionId(sessionId)) {
      throw new RequestError(
        ACP_ERROR_CODES.INVALID_PARAMS,
        `Session ${sessionId} is already active.`,
        { errorKind: 'session_id_conflict', sessionId },
      );
    }
  }

  private reserveStartingSessionId(sessionId: string): () => void {
    if (
      this.hasHostedSessionId(sessionId) ||
      this.startingSessionIds.has(sessionId)
    ) {
      throw new RequestError(
        ACP_ERROR_CODES.INVALID_PARAMS,
        `Session ${sessionId} is already active or starting.`,
        { errorKind: 'session_id_conflict', sessionId },
      );
    }
    this.startingSessionIds.add(sessionId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.startingSessionIds.delete(sessionId);
    };
  }

  private createSessionInitializationDeadline(raw: unknown):
    | {
        signal: AbortSignal;
        dispose: () => void;
      }
    | undefined {
    if (raw === undefined || !this.isTrustedManagedParent()) return undefined;
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) {
      throw RequestError.invalidParams(
        { errorKind: 'invalid_session_initialization_deadline' },
        `\`_meta["${SESSION_INITIALIZATION_DEADLINE_META_KEY}"]\` must be a positive safe integer`,
      );
    }

    const remainingMs = raw - Date.now();
    if (remainingMs > 2_147_483_647) {
      throw RequestError.invalidParams(
        { errorKind: 'invalid_session_initialization_deadline' },
        `\`_meta["${SESSION_INITIALIZATION_DEADLINE_META_KEY}"]\` exceeds the supported timer range`,
      );
    }

    const controller = new AbortController();
    const timeoutError = new RequestError(
      ACP_ERROR_CODES.INTERNAL_ERROR,
      'Session initialization deadline exceeded',
      { errorKind: SESSION_INITIALIZATION_TIMEOUT_ERROR_KIND },
    );
    let timer: NodeJS.Timeout | undefined;
    if (remainingMs <= 0) {
      controller.abort(timeoutError);
    } else {
      timer = setTimeout(() => controller.abort(timeoutError), remainingMs);
      timer.unref();
    }
    return {
      signal: controller.signal,
      dispose: () => {
        if (timer) clearTimeout(timer);
      },
    };
  }

  // 【補足】ACP の `session/new` 要求。cwd 用の設定をリクエスト単位で読み込み、newSessionConfig() でセッション専用の
  // Config を作って初期化し、Session を生成して `this.sessions` に公開する。応答にはセッション ID と、利用可能な
  // モード/モデル/設定オプションが入る。
  async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    const { cwd, mcpServers } = params;
    const parsedSessionId = parseCallerSuppliedSessionId(
      params._meta?.[REQUESTED_SESSION_ID_META_KEY],
    );
    if (parsedSessionId.kind === 'invalid') {
      throw new RequestError(
        ACP_ERROR_CODES.INVALID_PARAMS,
        `\`_meta["${REQUESTED_SESSION_ID_META_KEY}"]\` must be an RFC UUID v1-v5`,
        { errorKind: 'invalid_session_id', httpStatus: 400 },
      );
    }
    const requestedSessionId =
      parsedSessionId.kind === 'valid' ? parsedSessionId.sessionId : undefined;
    const executionEngine = requestedExecutionEngine(
      params._meta,
      requestedSessionId,
      this.hostExecutionEngine,
    );
    const releaseStartingSessionId = requestedSessionId
      ? this.reserveStartingSessionId(requestedSessionId)
      : undefined;
    let initializationDeadline:
      | { signal: AbortSignal; dispose: () => void }
      | undefined;
    try {
      initializationDeadline = this.createSessionInitializationDeadline(
        params._meta?.[SESSION_INITIALIZATION_DEADLINE_META_KEY],
      );
      initializationDeadline?.signal.throwIfAborted();
      const sessionSource = getSessionSource(params);
      if (
        sessionSource?.sourceType === AGENT_SESSION_SOURCE_TYPE &&
        !this.isTrustedManagedParent()
      ) {
        throw RequestError.invalidParams(
          undefined,
          '`agent` is reserved for daemon-owned workspace agent creation',
        );
      }
      if (
        sessionSource?.sourceType === AGENT_HOST_SESSION_SOURCE_TYPE &&
        !this.isTrustedManagedParent()
      ) {
        throw RequestError.invalidParams(
          undefined,
          '`agent-host` is reserved for daemon-owned host creation',
        );
      }
      const provisionalStandalone = isReservedStandaloneSessionSourceType(
        sessionSource?.sourceType,
      );
      if (
        sessionSource &&
        isReservedStandaloneSessionSourceType(sessionSource.sourceType) &&
        (sessionSource.daemonOwnedStandaloneCreation !== true ||
          !this.isTrustedManagedParent())
      ) {
        throw RequestError.invalidParams(
          undefined,
          '`standalone` is reserved for daemon-owned session creation',
        );
      }
      const parentContext = extractDaemonTraceContext(params);
      return await withDaemonSpan(
        'qwen-code.daemon.session_start',
        { 'qwen-code.daemon.operation': 'acp_session_new' },
        async (span) => {
          const profiler = createAcpSessionStartProfiler(span);
          // Per-request settings: session handlers run concurrently, and
          // `this.settings` is only a "latest loaded" cache for agent-level
          // readers. Threading the instance explicitly keeps a slow session
          // creation from picking up whichever workspace loaded last — Session
          // persists model changes through this instance, so a mix-up writes to
          // another workspace's settings.json.
          // 日本語
          // リクエスト単位の設定: セッションのハンドラは並行に走り、`this.settings` はエージェント全体の読み取り用の
          // 「最後に読み込んだもの」キャッシュにすぎない。インスタンスを明示的に引き回すことで、時間のかかる
          // セッション作成が最後に読み込まれた別ワークスペースの設定を拾うのを防ぐ。Session はこのインスタンス
          // 経由でモデル変更を永続化するので、取り違えると別ワークスペースの settings.json に書き込んでしまう。
          const settings = profiler.timeSync('settings_load', () =>
            loadSettingsCached(cwd),
          );
          const startupModel =
            params._meta?.[SESSION_STARTUP_SUBSCRIPTION_MODEL_META_KEY];
          const allowSubscriptionStartupFallback =
            this.canUseSubscriptionStartupFallback(
              executionEngine,
              sessionSource,
            );
          const startupSubscriptionModel =
            typeof startupModel === 'string' &&
            this.isTrustedManagedParent() &&
            settings.isTrusted &&
            allowSubscriptionStartupFallback
              ? startupModel
              : undefined;
          const enforcedAuth = settings.merged.security?.auth?.enforcedType;
          if (
            startupSubscriptionModel &&
            enforcedAuth &&
            enforcedAuth !== AuthType.QWEN_SUBSCRIPTION
          ) {
            throw RequestError.invalidParams(
              { errorKind: 'auth_type_enforced' },
              'Authentication is restricted by policy.',
            );
          }
          this.settings = settings;
          const deferMcpDiscovery = shouldDeferMcpDiscovery(params);
          const configProviderRevision = this.modelProviderReloadRevision;
          const config = await profiler.time('config_setup', () =>
            this.newSessionConfig(
              cwd,
              mcpServers,
              settings,
              sessionSource,
              requestedSessionId,
              undefined,
              initializationDeadline || deferMcpDiscovery
                ? {
                    ...(initializationDeadline
                      ? { signal: initializationDeadline.signal }
                      : {}),
                    ...(deferMcpDiscovery ? { skipMcpDiscovery: true } : {}),
                  }
                : undefined,
              undefined,
              undefined,
              executionEngine,
              startupSubscriptionModel,
            ),
          );
          let session: Session;
          try {
            initializationDeadline?.signal.throwIfAborted();
            if (!provisionalStandalone) {
              await profiler.time('auth', () =>
                this.ensureAuthenticated(
                  config,
                  settings,
                  !startupSubscriptionModel && allowSubscriptionStartupFallback,
                ),
              );
              initializationDeadline?.signal.throwIfAborted();
              profiler.timeSync('file_system_setup', () =>
                this.setupFileSystem(config),
              );
            }
            session = await profiler.time('session_register', () =>
              this.createAndStoreSession(config, settings, undefined, {
                deferWorkspaceActivation: provisionalStandalone,
                ...(initializationDeadline
                  ? { signal: initializationDeadline.signal }
                  : {}),
                configProviderRevision,
              }),
            );
          } catch (error) {
            return this.cleanupAfterRequestFailure(error, async () => {
              if (
                this.sessions
                  .get(normalizeSessionIdForLookup(config.getSessionId()))
                  ?.getConfig() !== config
              ) {
                await this.cleanupUnstoredConfig(config);
              }
            });
          }
          profiler.setSessionId(session.getId());
          return profiler.timeSync('response_build', () =>
            withExecutionEngineReceipt<NewSessionResponse>(
              {
                sessionId: session.getId(),
                ...(config.getBundledGeneratedUiStatus?.()
                  ? {
                      _meta: {
                        generatedUi: config.getBundledGeneratedUiStatus(),
                      },
                    }
                  : {}),
                models: this.buildAvailableModels(config),
                modes: this.buildModesData(config),
                configOptions: this.buildConfigOptions(
                  config,
                  session.getDefaultReasoningConfig(),
                ),
              },
              executionEngine,
            ),
          );
        },
        parentContext ? { parentContext } : {},
      );
    } finally {
      initializationDeadline?.dispose();
      releaseStartingSessionId?.();
    }
  }

  // 【補足】ACP の `session/load` 要求。既存セッションの履歴を読み込み、クライアントへ再生（replay）する。
  // 既にこのプロセスで稼働中なら稼働中セッションを使い（ライブ load）、そうでなければディスク上のトランスクリプトから
  // 復元する（コールド load）。再生はストリーミング（session/update 通知）または一括エンベロープ（NDJSON の
  // 1 フレーム上限に注意）で返す。
  async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    const sessionId = normalizeSessionIdForLookup(params.sessionId);
    const executionEngine = requestedExecutionEngine(
      params._meta,
      sessionId,
      this.hostExecutionEngine,
    );
    const parentContext = extractDaemonTraceContext(params);
    return withExecutionEngineReceipt(
      await withDaemonSpan(
        'qwen-code.daemon.session_restore',
        {
          'qwen-code.daemon.operation': 'acp_session_load',
          'qwen-code.daemon.session_restore.action': 'load',
          'session.id': sessionId,
        },
        async (span) =>
          this.loadSessionWithProfiler(
            params,
            sessionId,
            createAcpSessionRestoreProfiler(span),
            executionEngine,
          ),
        parentContext ? { parentContext } : {},
      ),
      executionEngine,
    );
  }

  private async loadSessionWithProfiler(
    params: LoadSessionRequest,
    initialSessionId: string,
    profiler: AcpSessionRestoreProfiler,
    executionEngine: SessionExecutionEngine | undefined,
  ): Promise<LoadSessionResponse> {
    let sessionId = initialSessionId;
    const sessionSource = getSessionSource(params);
    if (
      sessionSource?.sourceType === AGENT_SESSION_SOURCE_TYPE &&
      !this.isTrustedManagedParent()
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`agent` is reserved for daemon-owned workspace agent restore',
      );
    }
    if (
      sessionSource?.sourceType === AGENT_HOST_SESSION_SOURCE_TYPE &&
      !this.isTrustedManagedParent()
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`agent-host` is reserved for daemon-owned host restore',
      );
    }
    const provisionalStandalone = isReservedStandaloneSessionSourceType(
      sessionSource?.sourceType,
    );
    if (
      provisionalStandalone &&
      (sessionSource?.daemonOwnedStandaloneCreation !== true ||
        !this.isTrustedManagedParent())
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`standalone` is reserved for daemon-owned session restore',
      );
    }
    const restoreOptions = loadRestoreOptions(params);
    // The daemon already knows it will decline the re-hang (no attached
    // client, fork restore): emit no hint and don't skip finalizing the
    // trailing ask_user_question during replay, so skip and re-hang stay
    // in lockstep.
    // 日本語
    // デーモンが再提示（re-hang）を断ると既に分かっている場合（接続中のクライアントが無い、フォーク復元）は、
    // ヒントを出さず、再生中に末尾の ask_user_question を確定させるのも省略しない。こうして「省略」と
    // 「再提示」の判断を常に一致させる。
    const suppressRestoreAskUserQuestion =
      (params._meta as Record<string, unknown> | null | undefined)?.[
        DAEMON_SUPPRESS_RESTORE_ASK_USER_QUESTION_META_KEY
      ] === true;
    const suppressWorktreeContextRestore =
      (params._meta as Record<string, unknown> | null | undefined)?.[
        DAEMON_SUPPRESS_WORKTREE_CONTEXT_RESTORE_META_KEY
      ] === true;
    const deferAutomaticWorkUntilCwdRestore = this.deferAutomaticWorkForRestore(
      params._meta,
    );
    const withRestoreHint = <
      T extends { _meta?: Record<string, unknown> | null },
    >(
      session: Session | undefined,
      response: T,
    ): T =>
      this.withSessionRestoreMeta(
        session,
        response,
        suppressRestoreAskUserQuestion,
      );
    const liveSession = this.sessions.get(sessionId);
    if (liveSession) {
      const settings = profiler.timeSync('settings_load', () =>
        loadSettingsCached(params.cwd),
      );
      const liveConfig = liveSession.getConfig();
      return profiler.time('live_restore', async () => {
        await this.assertLiveSessionScope(liveConfig, settings, params.cwd);
        return this.withLiveSessionRestore(
          sessionId,
          liveSession,
          restoreOptions,
          async (config, projection) => {
            const response = profiler.timeSync(
              'response_build',
              () =>
                ({
                  modes: this.buildModesData(config),
                  models: this.buildAvailableModels(config),
                  configOptions: this.buildConfigOptions(
                    config,
                    liveSession.getDefaultReasoningConfig(),
                  ),
                  ...(projection?.artifactSnapshot
                    ? { artifactSnapshot: projection.artifactSnapshot }
                    : {}),
                }) as LoadSessionResponse,
            );
            const replayPage = projection?.replay;
            if (!replayPage || replayPage.records.length === 0) {
              const loadResponse = withRestoreHint(liveSession, response);
              assertLoadResponseFitsFrame(sessionId, loadResponse);
              return loadResponse;
            }

            const bulkReplay = isBulkLoadReplayRequest(params);
            const maxReplayBytes =
              restoreOptions.replay.kind === 'recent'
                ? LOAD_REPLAY_MAX_BYTES
                : UNPAGED_BULK_LOAD_REPLAY_MAX_BYTES;
            const replay = await profiler.time('history_replay', () =>
              collectHistoryReplayUpdates({
                sessionId,
                config,
                records: replayPage.records,
                gaps: replayPage.gaps,
                cumulativeUsage: createReplayCumulativeUsage(),
                replayState: replayPage.replay,
                goalBootstrap: replayGoalBootstrap(projection),
                suppressRestoreAskUserQuestion,
                ...(replayPage.branchPointsByAssistantUuid
                  ? {
                      branchPointsByAssistantUuid:
                        replayPage.branchPointsByAssistantUuid,
                    }
                  : {}),
                // The restore gate already drained active turns and blocks
                // new ones (and a drain timeout rejects before replay), so
                // a trailing unmatched call here is genuinely abandoned —
                // finalize it. The turn-activity guard cannot be sampled
                // under the gate: isTurnIdle() is structurally false while
                // the close gate is held (#9704).
                // 日本語: 復元ゲートが既に実行中ターンを排出して新規ターンを阻止している（排出タイムアウトなら
                // 再生前に reject される）ので、ここで末尾に対応の無い呼び出しがあれば本当に放棄されたもの。
                // 確定させる。ターン活動ガードはゲート下では採取できない（クローズゲート保持中は
                // isTurnIdle() が構造的に false になる。#9704）。
                finalizeDangling: true,
                ...(bulkReplay
                  ? {
                      limits: {
                        maxBytes: maxReplayBytes,
                        maxUpdates: LOAD_REPLAY_MAX_UPDATES,
                      },
                    }
                  : {}),
                logger: debugLogger,
              }),
            );
            addDaemonRequestAttribute(
              'qwen-code.daemon.session_restore.partial_replay',
              replay.replayError !== undefined,
            );
            // A cold load publishes the recovered Goal after the replay; a
            // live session's Goal is already published, so the only thing
            // to append is the card that supersedes a running legacy card
            // the page ended on. Nothing, for any transcript this build
            // wrote. A partial replay gets nothing either: the page did not
            // end where the transcript does. The card is presentation, so
            // failing to render it is logged, never a failed load. Rendered
            // once the page is delivered, so it reads the Goal as it stands
            // then, not as it stood before the replay's awaits.
            // 日本語
            // コールド load（未稼働セッションの読み込み）は再生の後に復元したゴールを公開する。稼働中セッションの
            // ゴールは既に公開済みなので、追記すべきなのは、ページの最後にある実行中の旧形式カードを置き換える
            // カードだけ。このビルドが書いたトランスクリプトなら何も無い。部分再生にも何も付けない（ページが
            // トランスクリプトの終わりで終わっていないため）。カードは表示上のものなので、描画失敗はログに残すだけで
            // load の失敗にはしない。ページ配信後に描画するので、再生中の await より前ではなく、その時点の
            // ゴール状態を読む。
            const renderGoalUpdates = (): SessionUpdate[] => {
              if (replay.replayError !== undefined) return [];
              try {
                return liveSession.renderLegacyGoalSupersession(
                  replayPage.records,
                );
              } catch (error) {
                debugLogger.debug(
                  `Failed to render the legacy Goal supersession: ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                );
                return [];
              }
            };
            if (!bulkReplay) {
              try {
                for (const update of replay.updates) {
                  await liveSession.sendUpdate(update);
                }
              } finally {
                // Replayed plan updates re-stamp the revision via sendUpdate;
                // drop it so a replayed snapshot cannot bind a later approval
                // (same rule Session.replayHistory applies to cold loads),
                // even if delivery fails part-way. The bulk path keeps a live
                // binding on purpose: it hands the updates to the client
                // instead of replaying them through this session.
                // 日本語: 再生されたプラン更新は sendUpdate 経由でリビジョンを付け直す。それを破棄して、再生された
                // スナップショットが後の承認に結び付かないようにする（Session.replayHistory がコールド load に
                // 適用するのと同じ規則）。配信が途中で失敗しても同様。一括（bulk）経路は意図的に稼働中の
                // 結び付きを残す。更新をこのセッション経由で再生せず、クライアントに直接渡すから。
                liveSession.clearActiveTodoPlanRevision();
              }
              if (replay.replayError !== undefined) {
                throw RequestError.internalError(undefined, replay.replayError);
              }
              for (const update of renderGoalUpdates()) {
                try {
                  await liveSession.sendUpdate(update);
                } catch (error) {
                  debugLogger.debug(
                    `Failed to send the legacy Goal supersession: ${
                      error instanceof Error ? error.message : String(error)
                    }`,
                  );
                }
              }
              // Paginated live loads already streamed their replay updates;
              // this response carries only bounded modes/models/configOptions
              // plus the statically capped artifactSnapshot, so it cannot
              // exceed the frame ceiling and must not throw after streaming.
              // 日本語: ページ分割された稼働中 load は再生更新を既にストリーミング済み。このレスポンスは上限付きの
              // modes/models/configOptions と、静的に上限のある artifactSnapshot しか含まないので、フレーム上限を
              // 超えることはなく、ストリーミング後に throw してはならない。
              return withRestoreHint(liveSession, response);
            }

            // Every bulk load replay travels in a single NDJSON response frame
            // that the bridge validates against LOAD_REPLAY_MAX_UPDATES and
            // DAEMON_ACP_NDJSON_LIMITS.maxFrameBytes, so enforce envelope limits
            // even when the caller omitted `historyPageSize`.
            // 日本語: 一括 load の再生はすべて 1 つの NDJSON レスポンスフレームで運ばれ、ブリッジがそれを
            // LOAD_REPLAY_MAX_UPDATES と DAEMON_ACP_NDJSON_LIMITS.maxFrameBytes で検証する。そのため
            // 呼び出し元が `historyPageSize` を省略していてもエンベロープの上限を強制する。
            const envelope: BridgeLoadReplayEnvelope = {
              v: LOAD_REPLAY_VERSION,
              updates: replay.updates,
              ...(replayPage.anchorRecordId
                ? { anchorRecordId: replayPage.anchorRecordId }
                : {}),
              ...(replay.replayError !== undefined
                ? {
                    partial: true,
                    replayError: replay.replayError,
                  }
                : {}),
              ...(replayPage.hasMore ? { hasMore: true } : {}),
            };
            degradeReplayEnvelopeAppHtml(envelope, maxReplayBytes);
            validateLoadReplayEnvelope(sessionId, envelope, maxReplayBytes);
            // The card is presentation: a full page simply goes without it.
            // 日本語: カードは表示用。満杯のページは単にカード無しで送る。
            appendGoalUpdatesWithinLimits(
              sessionId,
              envelope,
              renderGoalUpdates(),
              maxReplayBytes,
            );
            const loadResponse = withRestoreHint(liveSession, {
              ...response,
              _meta: {
                [LOAD_REPLAY_META_KEY]: envelope,
              },
            });
            assertLoadResponseFitsFrame(sessionId, loadResponse);
            return loadResponse;
          },
        );
      });
    }
    const releaseStartingSessionId = this.reserveStartingSessionId(sessionId);
    try {
      // Load per-request settings only after reserving a non-live id. The check
      // must resolve `advanced.runtimeOutputDir` from this request's cwd.
      // 日本語: 稼働中でない ID を予約してから、リクエスト単位の設定を読み込む。このチェックは
      // `advanced.runtimeOutputDir` をこのリクエストの cwd から解決しなければならない。
      const settings = profiler.timeSync('settings_load', () =>
        loadSettingsCached(params.cwd),
      );
      const persistedSessionId = await profiler.time('existence_check', () =>
        this.runWithPinnedRuntimeBaseDir(settings, params.cwd, async () => {
          const worktreeRoot = settings?.merged?.worktree?.root;
          const sessionService =
            worktreeRoot !== undefined
              ? new SessionService(params.cwd, { worktreeRoot })
              : new SessionService(params.cwd);
          return resolvePersistedSessionIdForRestore(sessionService, sessionId);
        }),
      );
      if (!persistedSessionId) {
        profiler.fail('existence_check');
        throw RequestError.resourceNotFound(`session:${sessionId}`);
      }
      sessionId = persistedSessionId;
      profiler.setSessionId(sessionId);
      // Adopt into the "latest loaded" cache only once the session is
      // confirmed — a failed probe for a stale id must not repoint
      // agent-level readers at this request's workspace.
      // 日本語: セッションが確認できてから「最後に読み込んだもの」キャッシュに採用する。古い ID に対する
      // 失敗した探索で、エージェント全体の読み取り側がこのリクエストのワークスペースを指してはならない。
      this.settings = settings;

      const configProviderRevision = this.modelProviderReloadRevision;
      const config = await profiler.time('config_setup', () =>
        this.newSessionConfig(
          params.cwd,
          // `LoadSessionRequest.mcpServers` is required in today's ACP
          // schema, but mirror `unstable_resumeSession` and tolerate a
          // future loosening — `newSessionConfig` iterates the list, so
          // a `null`/`undefined` would otherwise throw `TypeError`.
          // 日本語: 現行の ACP スキーマでは `LoadSessionRequest.mcpServers` は必須だが、`unstable_resumeSession`
          // に合わせて将来の緩和にも耐えるようにする。`newSessionConfig` は一覧を走査するので、
          // `null`/`undefined` だと `TypeError` になってしまう。
          params.mcpServers ?? [],
          settings,
          sessionSource,
          sessionId,
          true,
          // Restore token counts only after the model route is authenticated.
          // 日本語: トークン数の復元は、モデル経路の認証が済んでから行う（ここでは LLM 初期化を省略）。
          { skipLlmInitialization: true },
          undefined,
          restoreOptions,
          executionEngine,
        ),
      );
      if (suppressRestoreAskUserQuestion) {
        config.suppressRestorableAskUserQuestionPreservation();
      }
      const projection = config.consumeSessionRestoreProjection?.();
      const allowSubscriptionStartupFallback =
        this.canUseSubscriptionStartupFallback(executionEngine, sessionSource);
      const restoreModel = () =>
        profiler.time('restore_session_model', () =>
          this.restoreSessionModel(
            config,
            settings,
            projection,
            () =>
              profiler.time('auth', () =>
                this.ensureAuthenticated(
                  config,
                  settings,
                  allowSubscriptionStartupFallback,
                ),
              ),
            allowSubscriptionStartupFallback,
          ),
        );
      const fileDerivedApprovalMode = config.getApprovalMode();
      profiler.timeSync('restore_approval_mode', () =>
        applyRestoredSessionApprovalMode(config, projection),
      );
      const suppressRecoveredGoalPresentation =
        projection?.runtime.goalRecoverySourceUuid !== undefined &&
        projection.runtime.goalRecoverySourceUuid !==
          projection.replay?.goalRecoverySourceUuid;
      const bulkReplay = isBulkLoadReplayRequest(params);
      let replayEnvelope: BridgeLoadReplayEnvelope | undefined;
      const replayUsage = createReplayCumulativeUsage();
      let recoveredGoalPublicationKey: string | undefined;
      let suppressedRecoveredGoalId: string | undefined;
      let streamGoalUpdates: SessionUpdate[] = [];
      let response: LoadSessionResponse | undefined;
      const buildResponse = () =>
        profiler.timeSync('response_build', () => {
          const result = {
            modes: this.buildModesData(config),
            models: this.buildAvailableModels(config),
            configOptions: this.buildConfigOptions(
              config,
              getDefaultReasoningConfig(config, settings),
            ),
            ...(projection?.runtime.artifactSnapshot
              ? { artifactSnapshot: projection.runtime.artifactSnapshot }
              : {}),
            ...(replayEnvelope
              ? {
                  _meta: {
                    [LOAD_REPLAY_META_KEY]: replayEnvelope,
                  },
                }
              : {}),
          } as LoadSessionResponse;
          assertLoadResponseFitsFrame(sessionId, result);
          return result;
        });
      try {
        if (!provisionalStandalone) {
          await restoreModel();
          profiler.timeSync('file_system_setup', () =>
            this.setupFileSystem(config),
          );
        }
        await profiler.time('session_register', () =>
          this.createAndStoreSession(config, settings, undefined, {
            deferWorkspaceActivation: provisionalStandalone,
            deferAutomaticWorkUntilCwdRestore,
            configProviderRevision,
            fileDerivedApprovalMode,
            ...(provisionalStandalone
              ? { beforeDeferredWorkspaceActivation: restoreModel }
              : {}),
            enableLiveScreenContext: isCompatibleLiveSessionSource(
              sessionSource ?? {},
            ),
            replayHistory: false,
            prepareBeforeSessionCreate: async () => {
              const maxReplayBytes =
                restoreOptions.replay.kind === 'recent'
                  ? LOAD_REPLAY_MAX_BYTES
                  : UNPAGED_BULK_LOAD_REPLAY_MAX_BYTES;
              if (bulkReplay && projection?.replay) {
                const replay = await profiler.time('history_replay', () =>
                  collectHistoryReplayUpdates({
                    sessionId,
                    config,
                    records: projection.replay!.records,
                    gaps: projection.replay!.gaps,
                    cumulativeUsage: replayUsage,
                    replayState: projection.replay!.replay,
                    goalBootstrap: replayGoalBootstrap(projection),
                    suppressRestoreAskUserQuestion,
                    ...(projection.replay!.branchPointsByAssistantUuid
                      ? {
                          branchPointsByAssistantUuid:
                            projection.replay!.branchPointsByAssistantUuid,
                        }
                      : {}),
                    limits: {
                      maxBytes: maxReplayBytes,
                      maxUpdates: LOAD_REPLAY_MAX_UPDATES,
                    },
                    logger: debugLogger,
                  }),
                );
                addDaemonRequestAttribute(
                  'qwen-code.daemon.session_restore.partial_replay',
                  replay.replayError !== undefined,
                );
                replayEnvelope = {
                  v: LOAD_REPLAY_VERSION,
                  updates: replay.updates,
                  ...(projection.replay.anchorRecordId
                    ? { anchorRecordId: projection.replay.anchorRecordId }
                    : {}),
                  ...(replay.replayError !== undefined
                    ? {
                        partial: true,
                        replayError: replay.replayError,
                      }
                    : {}),
                  ...(projection.replay.hasMore ? { hasMore: true } : {}),
                };
                degradeReplayEnvelopeAppHtml(replayEnvelope, maxReplayBytes);
                validateLoadReplayEnvelope(
                  sessionId,
                  replayEnvelope,
                  maxReplayBytes,
                );
              }
              const goalBootstrap = replayGoalBootstrap(projection);
              const rendered = await renderPreparedGoalUpdate(
                () => config.getGoalRuntimePrepared(),
                {
                  ...(projection?.replay?.records
                    ? { replayedRecords: projection.replay.records }
                    : {}),
                  ...(suppressRecoveredGoalPresentation
                    ? { hideRuntimeGoal: true }
                    : {}),
                  ...(goalBootstrap ? { bootstrap: goalBootstrap } : {}),
                  ...(replayEnvelope?.partial ? { partialReplay: true } : {}),
                },
              ).catch((error) => {
                if (suppressRecoveredGoalPresentation) throw error;
                debugLogger.debug(
                  `Failed to render recovered Goal state: ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                );
                return {
                  publicationKey: undefined,
                  suppressedGoalId: undefined,
                  updates: [],
                };
              });
              recoveredGoalPublicationKey = rendered.publicationKey;
              suppressedRecoveredGoalId = rendered.suppressedGoalId;
              if (!bulkReplay) {
                streamGoalUpdates = rendered.updates;
                return;
              }
              if (rendered.updates.length > 0) {
                replayEnvelope ??= {
                  v: LOAD_REPLAY_VERSION,
                  updates: [],
                };
                const appended = appendGoalUpdatesWithinLimits(
                  sessionId,
                  replayEnvelope,
                  rendered.updates,
                  maxReplayBytes,
                );
                // What a full page cannot carry is the recovered Goal
                // state, which the client must still get: it is sent as
                // live updates once the session is up, as a streamed load
                // sends it. The publication key is primed either way, so
                // the subscription does not publish the same state twice.
                // 日本語: 満杯のページに載せられないのは復元したゴール状態で、これはクライアントに必ず届ける
                // 必要がある。ストリーミング型 load と同様、セッション起動後にライブ更新として送る。公開キーは
                // どちらの場合も事前に設定されるので、購読が同じ状態を 2 回公開することはない。
                if (!appended) streamGoalUpdates = rendered.updates;
              }
            },
            beforeSessionPublish: () => {
              response = buildResponse();
            },
            primeSession: (createdSession) => {
              profiler.timeSync('runtime_initialize', () => {
                if (!projection) return;
                createdSession.primeTurnState(
                  projection.runtime.initialTurn,
                  projection.runtime.backgroundNotificationTaskIds,
                );
                copyCumulativeUsage(
                  createdSession.cumulativeUsage,
                  replayUsage,
                );
                createdSession.primeRecoveredGoalPublication(
                  recoveredGoalPublicationKey,
                  suppressedRecoveredGoalId,
                );
              });
            },
            beforeStartPostReplayServices: async (createdSession) => {
              if (!bulkReplay && projection?.replay) {
                await profiler.time('history_replay', async () => {
                  const goalBootstrap = replayGoalBootstrap(projection);
                  const initialGoalState = replayInitialGoalState(projection);
                  const hasGoalReplayState =
                    goalBootstrap !== undefined ||
                    initialGoalState.initialGoalState !== undefined ||
                    initialGoalState.initialGoalCause !== undefined;
                  if (hasGoalReplayState) {
                    await createdSession.replayHistory(
                      projection.replay!.records,
                      projection.replay!.gaps,
                      {
                        ...(goalBootstrap ? { goalBootstrap } : {}),
                        ...initialGoalState,
                        ...(suppressRestoreAskUserQuestion
                          ? { skipFinalizeCallIds: undefined }
                          : {}),
                      },
                    );
                  } else if (suppressRestoreAskUserQuestion) {
                    await createdSession.replayHistory(
                      projection.replay!.records,
                      projection.replay!.gaps,
                      { skipFinalizeCallIds: undefined },
                    );
                  } else {
                    await createdSession.replayHistory(
                      projection.replay!.records,
                      projection.replay!.gaps,
                    );
                  }
                });
              }
              try {
                for (const update of streamGoalUpdates) {
                  await createdSession.sendUpdate(update);
                }
              } catch (error) {
                debugLogger.debug(
                  `Failed to publish recovered Goal state: ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                );
              }
              await profiler.time('post_replay_services', async () => {
                if (!provisionalStandalone && !suppressWorktreeContextRestore) {
                  await this.#restoreWorktreeOnResume(config, createdSession);
                }
                await this.#restoreBackgroundAgentsOnResume(
                  config,
                  createdSession,
                );
              });
            },
          }),
        );
      } catch (error) {
        return this.cleanupAfterRequestFailure(
          error,
          async () => {
            if (
              this.sessions
                .get(normalizeSessionIdForLookup(config.getSessionId()))
                ?.getConfig() !== config
            ) {
              await this.cleanupUnstoredConfig(config);
            }
          },
          sessionId,
        );
      }
      return withRestoreHint(
        this.sessions.get(normalizeSessionIdForLookup(sessionId)),
        response!,
      );
    } finally {
      releaseStartingSessionId();
    }
  }

  // 【補足】ACP の `session/resume`（unstable）要求。loadSession と同様に保存済みセッションを復元するが、
  // 履歴をクライアントへ再生しない（resumeSessionWithProfiler 内で `replayHistory: false`）。実行エンジンの検証と
  // デーモンのトレース span（withDaemonSpan）で包んで処理する。
  async unstable_resumeSession(
    params: ResumeSessionRequest,
  ): Promise<ResumeSessionResponse> {
    const sessionId = normalizeSessionIdForLookup(params.sessionId);
    const executionEngine = requestedExecutionEngine(
      params._meta,
      sessionId,
      this.hostExecutionEngine,
    );
    const parentContext = extractDaemonTraceContext(params);
    return withExecutionEngineReceipt(
      await withDaemonSpan(
        'qwen-code.daemon.session_restore',
        {
          'qwen-code.daemon.operation': 'acp_session_resume',
          'qwen-code.daemon.session_restore.action': 'resume',
          'session.id': sessionId,
        },
        async (span) =>
          this.resumeSessionWithProfiler(
            params,
            sessionId,
            createAcpSessionRestoreProfiler(span),
            executionEngine,
          ),
        parentContext ? { parentContext } : {},
      ),
      executionEngine,
    );
  }

  private async resumeSessionWithProfiler(
    params: ResumeSessionRequest,
    initialSessionId: string,
    profiler: AcpSessionRestoreProfiler,
    executionEngine: SessionExecutionEngine | undefined,
  ): Promise<ResumeSessionResponse> {
    let sessionId = initialSessionId;
    const sessionSource = getSessionSource(params);
    if (
      sessionSource?.sourceType === AGENT_SESSION_SOURCE_TYPE &&
      !this.isTrustedManagedParent()
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`agent` is reserved for daemon-owned workspace agent restore',
      );
    }
    if (
      sessionSource?.sourceType === AGENT_HOST_SESSION_SOURCE_TYPE &&
      !this.isTrustedManagedParent()
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`agent-host` is reserved for daemon-owned host restore',
      );
    }
    const provisionalStandalone = isReservedStandaloneSessionSourceType(
      sessionSource?.sourceType,
    );
    if (
      provisionalStandalone &&
      (sessionSource?.daemonOwnedStandaloneCreation !== true ||
        !this.isTrustedManagedParent())
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`standalone` is reserved for daemon-owned session restore',
      );
    }
    // Same daemon-decline suppression as loadSessionWithProfiler: no hint,
    // and the replay finalize-skip stays aligned with the re-hang decision.
    // 日本語: loadSessionWithProfiler と同じ、デーモンが断る場合の抑止。ヒントは出さず、再生時の
    // 確定スキップは再提示の判断と一致させたままにする。
    const suppressRestoreAskUserQuestion =
      (params._meta as Record<string, unknown> | null | undefined)?.[
        DAEMON_SUPPRESS_RESTORE_ASK_USER_QUESTION_META_KEY
      ] === true;
    const suppressWorktreeContextRestore =
      (params._meta as Record<string, unknown> | null | undefined)?.[
        DAEMON_SUPPRESS_WORKTREE_CONTEXT_RESTORE_META_KEY
      ] === true;
    const deferAutomaticWorkUntilCwdRestore = this.deferAutomaticWorkForRestore(
      params._meta,
    );
    const withRestoreHint = <
      T extends { _meta?: Record<string, unknown> | null },
    >(
      session: Session | undefined,
      response: T,
    ): T =>
      this.withSessionRestoreMeta(
        session,
        response,
        suppressRestoreAskUserQuestion,
      );
    const liveSession = this.sessions.get(sessionId);
    if (liveSession) {
      const settings = profiler.timeSync('settings_load', () =>
        loadSettingsCached(params.cwd),
      );
      const liveConfig = liveSession.getConfig();
      return profiler.time('live_restore', async () => {
        await this.assertLiveSessionScope(liveConfig, settings, params.cwd);
        return this.withLiveSessionRestore(
          sessionId,
          liveSession,
          RESUME_RESTORE_OPTIONS,
          async (config, projection) =>
            withRestoreHint(
              liveSession,
              profiler.timeSync(
                'response_build',
                () =>
                  ({
                    modes: this.buildModesData(config),
                    models: this.buildAvailableModels(config),
                    configOptions: this.buildConfigOptions(
                      config,
                      liveSession.getDefaultReasoningConfig(),
                    ),
                    ...(projection?.artifactSnapshot
                      ? { artifactSnapshot: projection.artifactSnapshot }
                      : {}),
                  }) as ResumeSessionResponse,
              ),
            ),
        );
      });
    }
    const releaseStartingSessionId = this.reserveStartingSessionId(sessionId);
    try {
      // Same per-request settings discipline as `loadSession`.
      // 日本語: `loadSession` と同じ、リクエスト単位の設定の扱い。
      const settings = profiler.timeSync('settings_load', () =>
        loadSettingsCached(params.cwd),
      );
      const persistedSessionId = await profiler.time('existence_check', () =>
        this.runWithPinnedRuntimeBaseDir(settings, params.cwd, async () => {
          const worktreeRoot = settings?.merged?.worktree?.root;
          const sessionService =
            worktreeRoot !== undefined
              ? new SessionService(params.cwd, { worktreeRoot })
              : new SessionService(params.cwd);
          return resolvePersistedSessionIdForRestore(sessionService, sessionId);
        }),
      );
      if (!persistedSessionId) {
        profiler.fail('existence_check');
        throw RequestError.resourceNotFound(`session:${sessionId}`);
      }
      sessionId = persistedSessionId;
      profiler.setSessionId(sessionId);
      this.settings = settings;

      const configProviderRevision = this.modelProviderReloadRevision;
      const config = await profiler.time('config_setup', () =>
        this.newSessionConfig(
          params.cwd,
          params.mcpServers ?? [],
          settings,
          sessionSource,
          sessionId,
          true,
          // Restore token counts only after the model route is authenticated.
          // 日本語: トークン数の復元は、モデル経路の認証が済んでから行う。
          { skipLlmInitialization: true },
          undefined,
          RESUME_RESTORE_OPTIONS,
          executionEngine,
        ),
      );
      if (suppressRestoreAskUserQuestion) {
        config.suppressRestorableAskUserQuestionPreservation();
      }
      const projection = config.consumeSessionRestoreProjection?.();
      const allowSubscriptionStartupFallback =
        this.canUseSubscriptionStartupFallback(executionEngine, sessionSource);
      const restoreModel = () =>
        profiler.time('restore_session_model', () =>
          this.restoreSessionModel(
            config,
            settings,
            projection,
            () =>
              profiler.time('auth', () =>
                this.ensureAuthenticated(
                  config,
                  settings,
                  allowSubscriptionStartupFallback,
                ),
              ),
            allowSubscriptionStartupFallback,
          ),
        );
      const fileDerivedApprovalMode = config.getApprovalMode();
      profiler.timeSync('restore_approval_mode', () =>
        applyRestoredSessionApprovalMode(config, projection),
      );
      let response: ResumeSessionResponse | undefined;
      try {
        if (!provisionalStandalone) {
          await restoreModel();
          profiler.timeSync('file_system_setup', () =>
            this.setupFileSystem(config),
          );
        }
        await profiler.time('session_register', () =>
          this.createAndStoreSession(config, settings, undefined, {
            deferWorkspaceActivation: provisionalStandalone,
            deferAutomaticWorkUntilCwdRestore,
            configProviderRevision,
            fileDerivedApprovalMode,
            ...(provisionalStandalone
              ? { beforeDeferredWorkspaceActivation: restoreModel }
              : {}),
            enableLiveScreenContext: isCompatibleLiveSessionSource(
              sessionSource ?? {},
            ),
            replayHistory: false,
            beforeSessionPublish: () => {
              response = profiler.timeSync('response_build', () => ({
                modes: this.buildModesData(config),
                models: this.buildAvailableModels(config),
                configOptions: this.buildConfigOptions(
                  config,
                  getDefaultReasoningConfig(config, settings),
                ),
                ...(projection?.runtime.artifactSnapshot
                  ? { artifactSnapshot: projection.runtime.artifactSnapshot }
                  : {}),
              })) as ResumeSessionResponse;
            },
            primeSession: (createdSession) => {
              profiler.timeSync('runtime_initialize', () => {
                if (!projection) return;
                createdSession.primeTurnState(
                  projection.runtime.initialTurn,
                  projection.runtime.backgroundNotificationTaskIds,
                );
              });
            },
            beforeStartPostReplayServices: async (createdSession) => {
              await profiler.time('post_replay_services', async () => {
                if (!provisionalStandalone && !suppressWorktreeContextRestore) {
                  await this.#restoreWorktreeOnResume(config, createdSession);
                }
                await this.#restoreBackgroundAgentsOnResume(
                  config,
                  createdSession,
                );
              });
            },
          }),
        );
      } catch (error) {
        return this.cleanupAfterRequestFailure(
          error,
          async () => {
            if (
              this.sessions
                .get(normalizeSessionIdForLookup(config.getSessionId()))
                ?.getConfig() !== config
            ) {
              await this.cleanupUnstoredConfig(config);
            }
          },
          sessionId,
        );
      }

      return withRestoreHint(
        this.sessions.get(normalizeSessionIdForLookup(sessionId)),
        response!,
      );
    } finally {
      releaseStartingSessionId();
    }
  }

  /**
   * Shared worktree restore for both ACP entry points (`loadSession` and
   * `unstable_resumeSession`). Best-effort: failures don't block session
   * load — worktree context is a hint to the model, not a correctness
   * requirement.
   *
   * 日本語
   * 2 つの ACP エントリポイント（`loadSession` と `unstable_resumeSession`）で共有する worktree の復元。
   * ベストエフォート: 失敗してもセッションの読み込みは止めない。worktree の文脈はモデルへのヒントであって、
   * 正しさの要件ではないため。
   * 【補足】`#` で始まるメソッド名は JavaScript の真のプライベートメンバー（Java の private に近く、実行時にも
   * 外部から参照できない）。TypeScript の `private` 修飾子はコンパイル時だけのチェック。
   */
  async #restoreWorktreeOnResume(
    config: Config,
    session: Session,
  ): Promise<void> {
    try {
      const sessionPath = config
        .getSessionService()
        .getWorktreeSessionPath(config.getSessionId());
      const worktreeRoot = config.getWorktreeRoot?.();
      const onWarn = (error: unknown) => {
        debugLogger.warn(`ACP worktree restore warning: ${error}`);
        if (
          error instanceof Error &&
          error.name === 'WorktreeRestoreRefusedError'
        ) {
          process.stderr.write(`⚠ ${error.message}\n`);
        }
      };
      const restored =
        worktreeRoot !== undefined
          ? await restoreWorktreeContext(
              sessionPath,
              onWarn,
              config.getSessionId(),
              worktreeRoot,
            )
          : await restoreWorktreeContext(
              sessionPath,
              onWarn,
              config.getSessionId(),
            );
      if (restored.contextMessage) {
        session.pendingWorktreeNotice = restored.contextMessage;
      }
    } catch (error) {
      debugLogger.warn(`ACP worktree restore failed: ${error}`);
    }
  }

  async #restoreBackgroundAgentsOnResume(
    config: Config,
    session: Session,
  ): Promise<void> {
    await config.loadPausedBackgroundAgents(config.getSessionId());
    session.pendingRecoveredAgentsNotice =
      config.consumePendingRecoveredAgentsNotice();
  }

  async unstable_listSessions(
    params: ListSessionsRequest,
  ): Promise<ListSessionsResponse> {
    const cwd = params.cwd || process.cwd();
    const numericCursor = parseAcpSessionListCursor(params.cursor);

    // The ACP spec's ListSessionsRequest doesn't include a page-size field,
    // so the SDK's zod validator strips any top-level `size` the client sends
    // before it reaches this handler. Carry page size through `_meta.size`
    // (same pattern filesystem.ts uses for `_meta.bom` / `_meta.encoding`).
    // 日本語: ACP 仕様の ListSessionsRequest にはページサイズの項目が無く、SDK の zod バリデータは
    // クライアントが送ったトップレベルの `size` をこのハンドラに届く前に取り除いてしまう。そこでページ
    // サイズは `_meta.size` で運ぶ（filesystem.ts が `_meta.bom` / `_meta.encoding` で使うのと同じ方式）。
    const size = normalizeAcpSessionListSize(params._meta?.['size']);

    // Per-request settings: `this.settings` is a "latest loaded" cache, so in
    // a multi-workspace daemon it may hold another workspace's
    // advanced.runtimeOutputDir and this listing would scan the wrong runtime
    // root (returning an empty/foreign list for this cwd).
    // 日本語: リクエスト単位の設定: `this.settings` は「最後に読み込んだもの」キャッシュなので、複数
    // ワークスペースを扱うデーモンでは別ワークスペースの advanced.runtimeOutputDir を持っている可能性があり、
    // この一覧が誤ったランタイムルートを走査する（この cwd に対して空や他人の一覧を返す）ことになる。
    const result = await this.runWithPinnedRuntimeBaseDirForRequest(
      cwd,
      (requestSettings) => {
        const worktreeRoot = requestSettings?.merged?.worktree?.root;
        const sessionService =
          worktreeRoot !== undefined
            ? new SessionService(cwd, { worktreeRoot })
            : new SessionService(cwd);
        return sessionService.listSessions({
          cursor: numericCursor,
          size,
          excludeSourceTypes: [
            AGENT_HOST_SESSION_SOURCE_TYPE,
            AGENT_SESSION_SOURCE_TYPE,
          ],
        });
      },
    );

    const sessions: SessionInfo[] = result.items.map((item) => ({
      _meta: {
        createdAt: item.startTime,
        startTime: item.startTime,
        preview: item.prompt,
        ...(item.gitBranch ? { gitBranch: item.gitBranch } : {}),
        ...(item.titleSource ? { titleSource: item.titleSource } : {}),
      },
      cwd: item.cwd,
      sessionId: item.sessionId,
      title: item.customTitle || item.prompt || '(session)',
      updatedAt: new Date(item.mtime).toISOString(),
    }));

    return {
      sessions,
      nextCursor:
        result.nextCursor != null ? String(result.nextCursor) : undefined,
    };
  }

  // 【補足】以下 setSessionMode / unstable_setSessionModel / setSessionConfigOption は、ACP のセッション設定変更要求を
  // 対象の Session（承認モード・モデル等）へ委譲する薄いラッパー。未知の sessionId は invalidParams で拒否する。
  async setSessionMode(
    params: SetSessionModeRequest,
  ): Promise<SetSessionModeResponse | void> {
    const sessionId = normalizeSessionIdForLookup(params.sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw RequestError.invalidParams(
        undefined,
        `Session not found for id: ${sessionId}`,
      );
    }
    return this.runInSessionContext(session, () =>
      session.setMode({ ...params, sessionId }),
    );
  }

  async unstable_setSessionModel(
    params: SetSessionModelRequest,
  ): Promise<SetSessionModelResponse | void> {
    const sessionId = normalizeSessionIdForLookup(params.sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw RequestError.invalidParams(
        undefined,
        `Session not found for id: ${sessionId}`,
      );
    }
    return await this.runInSessionContext(session, () =>
      params._meta?.[SESSION_MODEL_PERSIST_DEFAULT_META_KEY] === false
        ? session.setModel({ ...params, sessionId }, { persistDefault: false })
        : session.setModel({ ...params, sessionId }),
    );
  }

  async setSessionConfigOption(
    params: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse> {
    const sessionId = normalizeSessionIdForLookup(params.sessionId);
    const { configId, value } = params;

    const session = this.sessions.get(sessionId);
    if (!session) {
      throw RequestError.invalidParams(
        undefined,
        `Session not found for id: ${sessionId}`,
      );
    }

    return this.runInSessionContext(session, async () => {
      switch (configId) {
        case 'mode': {
          await this.setSessionMode({
            sessionId,
            modeId: value as string,
          });
          break;
        }
        case 'model': {
          await session.setModel(
            {
              sessionId,
              modelId: value as string,
            },
            { persistDefault: false },
          );
          break;
        }
        case 'workflow_mode': {
          if (value !== 'on' && value !== 'off') {
            throw RequestError.invalidParams(
              undefined,
              'Workflow mode must be on or off',
            );
          }
          if (
            params._meta?.[PERSIST_REASONING_SELECTION_META_KEY] !== undefined
          ) {
            throw RequestError.invalidParams(
              undefined,
              'Workflow mode always persists to the session',
            );
          }
          if (!session.getConfig().isWorkflowModeSupported()) {
            throw RequestError.invalidParams(
              undefined,
              'Session Workflow mode is unsupported',
            );
          }
          await session.assertCanStartTurn();
          if (this.sessions.get(sessionId) !== session) {
            throw RequestError.invalidParams(undefined, 'Session changed');
          }
          await session.getConfig().setWorkflowMode(value === 'on');
          await session.assertCanStartTurn();
          if (this.sessions.get(sessionId) !== session) {
            throw RequestError.invalidParams(undefined, 'Session changed');
          }
          break;
        }
        case 'reasoning_effort': {
          const config = session.getConfig();
          const generation = config.getContentGeneratorConfig();
          const defaultReasoning = session.getDefaultReasoningConfig();
          const option = this.buildConfigOptions(config, defaultReasoning).find(
            (candidate) => candidate.id === 'reasoning_effort',
          );
          const modelReasoning = this.getModelReasoningConfiguration(config);
          const selected = parseReasoningSelection(value);
          const choices =
            option?.options.flatMap((choice) =>
              'value' in choice
                ? [choice.value]
                : choice.options.map((nested) => nested.value),
            ) ?? [];
          if (
            !option ||
            !selected ||
            (selected !== REASONING_EFFORT_DEFAULT &&
              !choices.includes(selected))
          ) {
            const allowedChoices = modelReasoning
              ? choices
              : [
                  REASONING_EFFORT_DEFAULT,
                  ...choices.filter(
                    (choice) => choice !== REASONING_EFFORT_DEFAULT,
                  ),
                ];
            throw RequestError.invalidParams(
              undefined,
              option
                ? `Unknown reasoning effort: ${String(value)}. Choose one of: ${allowedChoices.join(', ')}`
                : 'Reasoning is not supported by the current model',
            );
          }

          const persist =
            params._meta?.[PERSIST_REASONING_SELECTION_META_KEY] === true;
          const tierSelected =
            selected !== REASONING_EFFORT_NONE &&
            selected !== REASONING_EFFORT_DEFAULT;
          if (
            !modelReasoning &&
            tierSelected &&
            generation.reasoning === false
          ) {
            throw RequestError.invalidParams(
              undefined,
              'Reasoning effort cannot be applied while thinking is disabled',
            );
          }
          const previous = {
            reasoning: generation.reasoning,
            extra_body: generation.extra_body,
            samplingParams: generation.samplingParams,
          };
          const rebuildable = config
            .getModelsConfig?.()
            ?.getGenerationConfig?.();
          const previousRebuildableReasoning = rebuildable?.reasoning;
          const previousReasoningSources = [
            config.getContentGeneratorConfigSources?.(),
            config.getModelsConfig?.()?.getGenerationConfigSources?.(),
          ].map((sources) => [sources, sources?.['reasoning']] as const);
          try {
            if (modelReasoning && !modelReasoning.toggleOnly) {
              clearReasoningRequestOverrides(generation, config);
            }
            applyReasoningSelection(config, selected, defaultReasoning);
            if (!modelReasoning && selected !== REASONING_EFFORT_NONE) {
              config.setReasoningEffort?.(
                selected === REASONING_EFFORT_DEFAULT
                  ? defaultReasoning
                    ? defaultReasoning.effort
                    : undefined
                  : selected,
              );
            }
            const configOptions = this.buildConfigOptions(
              config,
              defaultReasoning,
            );
            const confirmedValue = configOptions.find(
              (candidate) => candidate.id === 'reasoning_effort',
            )?.currentValue;
            const confirmed =
              selected === REASONING_EFFORT_DEFAULT
                ? confirmedValue !== undefined
                : confirmedValue === selected;
            if (
              !confirmed ||
              (tierSelected &&
                getGptReasoningOverrideState(generation, modelReasoning, config)
                  ?.blocksTierChange)
            ) {
              throw RequestError.invalidParams(
                undefined,
                modelReasoning
                  ? `Reasoning selection was not applied: ${selected}`
                  : 'Reasoning effort cannot be applied while thinking is disabled',
              );
            }
            if (persist) {
              session.persistReasoningSelection(selected);
            }
            session.setSessionReasoningSelection(
              persist ? undefined : selected,
            );
            return {
              configOptions,
              ...(persist
                ? { _meta: { [REASONING_SELECTION_PERSISTED_META_KEY]: true } }
                : {}),
            };
          } catch (error) {
            Object.assign(generation, previous);
            if (rebuildable)
              rebuildable.reasoning = previousRebuildableReasoning;
            for (const [sources, previousSource] of previousReasoningSources) {
              if (!sources) continue;
              if (previousSource) sources['reasoning'] = previousSource;
              else delete sources['reasoning'];
            }
            throw error;
          }
        }
        default:
          throw RequestError.invalidParams(
            undefined,
            `Unsupported configId: ${configId}`,
          );
      }

      return {
        configOptions: this.buildConfigOptions(
          session.getConfig(),
          session.getDefaultReasoningConfig(),
        ),
      };
    });
  }

  // 【補足】ACP の `session/prompt` 要求（ユーザーの 1 ターン）。`_meta` の独自キーのうち、信頼された親
  // （privateParentState === 'trusted'）から来たものだけを採用し、それ以外は削除してから Session.prompt() に委譲する。
  // LLM とのストリーミング通信やツール呼び出しは Session 側で行われ、途中経過は session/update 通知で送られる。
  // 応答（stopReason など）はターン終了時に返る。
  async prompt(params: PromptRequest): Promise<PromptResponse> {
    if (this.workspaceChangeInFlight > 0) {
      throw new RequestError(
        -32000,
        'A workspace change is being applied; retry the prompt.',
        { errorKind: 'workspace_change_in_progress' },
      );
    }
    const sessionId = normalizeSessionIdForLookup(params.sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    const sanitizedParams = { ...params, sessionId };
    const meta =
      params._meta && typeof params._meta === 'object'
        ? { ...params._meta }
        : {};
    const suppliedContext = meta[INVOCATION_CONTEXT_META_KEY];
    const skillLeaseKey =
      this.privateParentState === 'trusted' &&
      typeof meta[TURN_SKILL_LEASE_META_KEY] === 'string'
        ? (meta[TURN_SKILL_LEASE_META_KEY] as string)
        : undefined;
    delete meta[TURN_SKILL_LEASE_META_KEY];
    const suppliedModelPrompt = meta[DAEMON_MODEL_PROMPT_META_KEY];
    const suppliedApprovalMode = meta[DAEMON_EXPECTED_APPROVAL_MODE_META_KEY];
    const suppliedModeBeforeStart =
      meta[DAEMON_APPROVAL_MODE_BEFORE_START_META_KEY];
    const suppliedPromptDisplayText = meta[DAEMON_PROMPT_DISPLAY_TEXT_META_KEY];
    const submittedPrompt =
      this.privateParentState === 'trusted'
        ? meta[DAEMON_SUBMITTED_PROMPT_META_KEY]
        : meta[SUBMITTED_PROMPT_META_KEY];
    const userPrompt = meta[DAEMON_USER_PROMPT_META_KEY];
    const promptSource = meta[DAEMON_PROMPT_SOURCE_META_KEY];
    const suppliedChannelPrompt = meta[CHANNEL_PROMPT_META_KEY];
    const suppliedChannelOutputMode = meta[CHANNEL_OUTPUT_MODE_META_KEY];
    const suppliedChannelWorkflowOrigin =
      meta[CHANNEL_WORKFLOW_ORIGIN_META_KEY];
    const suppliedGoalProposalApproval = meta['qwen.goalProposalApproval'];
    const suppliedChannelDelivery = meta[DAEMON_CHANNEL_DELIVERY_META_KEY];
    delete meta[INVOCATION_CONTEXT_META_KEY];
    delete meta[DAEMON_MODEL_PROMPT_META_KEY];
    delete meta[DAEMON_EXPECTED_APPROVAL_MODE_META_KEY];
    delete meta[DAEMON_APPROVAL_MODE_BEFORE_START_META_KEY];
    delete meta[PRIVATE_PARENT_CAPABILITY_META_KEY];
    delete meta[DAEMON_PROMPT_DISPLAY_TEXT_META_KEY];
    delete meta[SUBMITTED_PROMPT_META_KEY];
    delete meta[DAEMON_SUBMITTED_PROMPT_META_KEY];
    delete meta[DAEMON_USER_PROMPT_META_KEY];
    delete meta[DAEMON_PROMPT_SOURCE_META_KEY];
    if (this.privateParentState === 'trusted' && userPrompt === false) {
      meta[DAEMON_USER_PROMPT_META_KEY] = false;
    }
    if (this.privateParentState === 'trusted' && promptSource !== undefined) {
      meta[DAEMON_PROMPT_SOURCE_META_KEY] = promptSource;
    }
    if (typeof submittedPrompt === 'string' && suppliedChannelPrompt !== true) {
      meta[DAEMON_SUBMITTED_PROMPT_META_KEY] = submittedPrompt;
    }
    delete meta[CHANNEL_PROMPT_META_KEY];
    delete meta[CHANNEL_OUTPUT_MODE_META_KEY];
    delete meta[CHANNEL_WORKFLOW_ORIGIN_META_KEY];
    delete meta['qwen.goalProposalApproval'];
    if (
      this.privateParentState === 'trusted' &&
      suppliedGoalProposalApproval === true
    ) {
      meta['qwen.goalProposalApproval'] = true;
    }
    delete meta[DAEMON_CHANNEL_DELIVERY_META_KEY];
    // The user-facing display projection is caller-controlled metadata; honor
    // it only for trusted parents (the daemon bridge re-injects the trusted
    // channel-worker value here). A plain delete would drop that re-injection.
    // 日本語: ユーザー向けの表示用テキストは呼び出し元が制御するメタデータなので、信頼された親の場合だけ
    // 受け入れる（デーモンのブリッジは信頼済みのチャネルワーカーの値をここに再注入する）。単純に delete すると
    // その再注入まで落としてしまう。
    if (
      this.privateParentState === 'trusted' &&
      typeof suppliedPromptDisplayText === 'string'
    ) {
      meta[DAEMON_PROMPT_DISPLAY_TEXT_META_KEY] = suppliedPromptDisplayText;
    }
    // Channel classification is trusted-parent metadata: only the channel
    // bridges and the daemon bridge hold the private parent capability. An
    // untrusted caller must not be able to mark its own prompt as a channel
    // turn — that opts the turn out of loop-detected rejection and the
    // repeated-failure guard.
    // 日本語: チャネル分類は信頼された親のメタデータ。プライベート親の能力を持つのはチャネルブリッジと
    // デーモンのブリッジだけ。信頼されない呼び出し元が自分のプロンプトをチャネルのターンと偽れてはならない
    // （そうするとループ検出による拒否や、繰り返し失敗ガードの対象外になってしまう）。
    if (
      this.privateParentState === 'trusted' &&
      suppliedChannelPrompt === true
    ) {
      meta[CHANNEL_PROMPT_META_KEY] = true;
      if (suppliedChannelOutputMode === 'per_task') {
        meta[CHANNEL_OUTPUT_MODE_META_KEY] = suppliedChannelOutputMode;
      }
      if (suppliedChannelWorkflowOrigin !== undefined) {
        meta[CHANNEL_WORKFLOW_ORIGIN_META_KEY] = suppliedChannelWorkflowOrigin;
      }
    }
    // Channel delivery is a daemon-managed side effect (the prompt route
    // injects it from the trusted context); an untrusted direct-ACP caller
    // must not self-schedule its own response delivery through the key.
    // 日本語: チャネル配信はデーモンが管理する副作用（プロンプトのルートが信頼済みコンテキストから注入する）。
    // 信頼されない直接 ACP の呼び出し元が、このキーで自分の応答配信を勝手に予約できてはならない。
    if (
      this.privateParentState === 'trusted' &&
      suppliedChannelDelivery !== undefined
    ) {
      meta[DAEMON_CHANNEL_DELIVERY_META_KEY] = suppliedChannelDelivery;
    }
    if (
      this.privateParentState === 'trusted' &&
      suppliedApprovalMode !== undefined
    ) {
      const expectedMode = APPROVAL_MODES.find(
        (mode) => mode === suppliedApprovalMode,
      );
      if (expectedMode === undefined) {
        throw RequestError.invalidParams(
          undefined,
          'Invalid trusted ACP approval mode',
        );
      }
      meta[DAEMON_EXPECTED_APPROVAL_MODE_META_KEY] = expectedMode;
    }
    if (
      this.privateParentState === 'trusted' &&
      suppliedModeBeforeStart !== undefined
    ) {
      const modeBeforeStart = APPROVAL_MODES.find(
        (mode) => mode === suppliedModeBeforeStart,
      );
      if (modeBeforeStart === undefined || suppliedApprovalMode === undefined) {
        throw RequestError.invalidParams(
          undefined,
          'Invalid trusted ACP approval mode before turn start',
        );
      }
      meta[DAEMON_APPROVAL_MODE_BEFORE_START_META_KEY] = modeBeforeStart;
    }
    if (Object.keys(meta).length > 0) {
      sanitizedParams._meta = meta;
    } else {
      delete sanitizedParams._meta;
    }

    const invocationContext =
      this.privateParentState === 'trusted' && suppliedContext !== undefined
        ? parseInvocationContext(suppliedContext)
        : undefined;
    if (
      this.privateParentState === 'trusted' &&
      suppliedContext !== undefined &&
      invocationContext === undefined
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid trusted ACP invocation context',
      );
    }
    const modelPrompt =
      this.privateParentState === 'trusted' &&
      suppliedModelPrompt !== undefined &&
      isValidTrustedModelPrompt(suppliedModelPrompt)
        ? suppliedModelPrompt
        : undefined;
    if (
      this.privateParentState === 'trusted' &&
      suppliedModelPrompt !== undefined &&
      modelPrompt === undefined
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid trusted ACP model prompt',
      );
    }
    let settleCall = () => {};
    const call: ActivePromptCall = {
      controller: new AbortController(),
      settled: new Promise<void>((resolve) => {
        settleCall = resolve;
      }),
    };
    let calls = this.activePromptCalls.get(sessionId);
    if (!calls) {
      calls = new Set();
      this.activePromptCalls.set(sessionId, calls);
    }
    calls.add(call);
    try {
      const execute = () =>
        session.prompt(
          sanitizedParams,
          invocationContext,
          call.controller.signal,
          modelPrompt,
        );
      if (!skillLeaseKey) return await execute();
      const lease = this.turnSkillLeases.claim(sessionId, skillLeaseKey);
      try {
        return await runWithTurnSkillSnapshot(lease.snapshot, execute);
      } finally {
        this.turnSkillLeases.settle(
          sessionId,
          skillLeaseKey,
          () =>
            !hasTurnResourceWork(lease.snapshot) &&
            session.collectActiveWorkHolds(true).length === 0,
        );
      }
    } finally {
      calls.delete(call);
      if (calls.size === 0) {
        this.activePromptCalls.delete(sessionId);
      }
      settleCall();
      // Order a fresh snapshot ahead of this response on the same stream. The
      // daemon drops its own pending-prompt count the instant the response
      // lands, so any hold this prompt left behind — a background agent it
      // started, a background shell, or a terminal notification — has to
      // already be on the wire or the daemon sees an idle Session for as long
      // as the next report takes.
      // 日本語: 同じストリーム上で、このレスポンスより先に最新のスナップショットを送る。デーモンはレスポンスが
      // 届いた瞬間に保留プロンプト数を減らすので、このプロンプトが残した保持（起動したバックグラウンド
      // エージェント、バックグラウンドシェル、ターミナル通知）は既に送信済みでなければならない。そうでないと
      // 次の報告までの間、デーモンからはセッションがアイドルに見えてしまう。
      await this.activeWorkReporter?.flush();
    }
  }

  // 【補足】ACP の `session/cancel` 通知。実行中のプロンプトは session.cancelPendingPrompt() で、Session の受け入れ待ちの
  // プロンプトは activePromptCalls の各 AbortController を session.cancelPromptAdmission() に渡して中断する。
  async cancel(params: CancelNotification): Promise<void> {
    const sessionId = normalizeSessionIdForLookup(params.sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    await this.runInSessionContext(session, async () => {
      const abortReason = getPromptCancelAbortReason(params._meta);
      try {
        await session.cancelPendingPrompt(abortReason, true);
      } catch (error) {
        if (!isNotCurrentlyGeneratingCancelError(error)) {
          throw error;
        }
      }
      // Prompt calls still waiting at Session admission are tracked in
      // activePromptCalls but have no session pendingPrompt yet, so
      // cancelPendingPrompt cannot see them. Abort their controllers too, or a
      // cancelled prompt would run in full once admission frees.
      // 日本語: セッションの受け入れ待ちのプロンプト呼び出しは activePromptCalls で追跡されているが、まだ
      // セッションの pendingPrompt を持たないので cancelPendingPrompt からは見えない。それらのコントローラーも
      // 中断する。そうしないと、キャンセルされたプロンプトが受け入れ枠が空いた時点で最後まで実行されてしまう。
      for (const call of this.activePromptCalls.get(sessionId) ?? []) {
        session.cancelPromptAdmission(call.controller, abortReason);
      }
    });
  }

  private loadPermissionSettings(cwd: string): LoadedSettings {
    return this.adoptRequestSettings(this.loadRequestSettings(cwd), cwd);
  }

  /**
   * Publish a freshly loaded `LoadedSettings` into the process-wide
   * `this.settings` cache only when it was loaded for the daemon's own
   * workspace. `this.settings` is the "latest loaded" cache read by the
   * daemon-global control handlers (`workspaceReload`,
   * `workspaceModelProvidersReload`, `qwen/settings/getPath`, workspace
   * status): a session-scoped load for a foreign workspace (worktree) must
   * stay request-local, or that workspace's settings, approval mode, MCP
   * servers, hooks and permission rules would bleed into every other live
   * session. The load still returns the caller's instance either way.
   *
   * 日本語
   * 新たに読み込んだ `LoadedSettings` を、デーモン自身のワークスペース用に読み込まれた場合に限って
   * プロセス全体の `this.settings` キャッシュに公開する。`this.settings` はデーモン全体の制御ハンドラ
   * （`workspaceReload`、`workspaceModelProvidersReload`、`qwen/settings/getPath`、ワークスペース状態）が
   * 読む「最後に読み込んだもの」キャッシュである。別ワークスペース（worktree）のためのセッション単位の
   * 読み込みはリクエスト内に留めなければならない。そうしないと、そのワークスペースの設定・承認モード・
   * MCP サーバー・フック・権限ルールが、他のすべての稼働中セッションに漏れ出す。いずれの場合も、
   * 読み込み自体は呼び出し元のインスタンスを返す。
   */
  private adoptRequestSettings(
    settings: LoadedSettings,
    settingsCwd: string,
  ): LoadedSettings {
    if (
      this.canonicalWorkspacePath(settingsCwd) ===
      this.canonicalWorkspacePath(this.config.getTargetDir())
    ) {
      this.settings = settings;
    }
    return settings;
  }

  /**
   * Canonical spelling for workspace-coordinate comparisons. A session's
   * admission root and a request's settings cwd can name the same directory
   * through a symlink (`/tmp` vs `/private/tmp` on macOS) or a different case
   * on a case-insensitive volume; a plain string compare then turns a
   * workspace grant's *revocation* into a no-op on the live session while the
   * caller is told it saved (fail-open). `realpathSync.native()` resolves
   * both through the filesystem — including the on-disk casing on macOS and
   * Windows — and deliberately does NOT fold case itself: on a case-sensitive
   * volume `proj` and `PROJ` are genuinely different workspaces, and folding
   * would silently authorise one under a rule written for the other.
   *
   * 日本語
   * ワークスペースの位置を比較するための正規化された表記。セッションの受け入れルートとリクエストの設定 cwd は、
   * シンボリックリンク（macOS の `/tmp` と `/private/tmp`）や大文字小文字を区別しないボリューム上の別表記で
   * 同じディレクトリを指すことがある。単純な文字列比較だと、ワークスペースの許可の「取り消し」が稼働中
   * セッションでは何も起きず、呼び出し元には保存できたと伝わってしまう（fail-open：安全でない側に倒れる）。
   * `realpathSync.native()` はファイルシステムを通じて両方を解決し（macOS と Windows ではディスク上の
   * 大文字小文字も含む）、意図的に自前で大文字小文字を畳み込まない。大文字小文字を区別するボリュームでは
   * `proj` と `PROJ` は本当に別のワークスペースであり、畳み込むと一方のために書いたルールでもう一方を
   * 黙って許可してしまうから。
   */
  private canonicalWorkspacePath(workspacePath: string): string {
    const resolved = path.resolve(workspacePath);
    try {
      return realpathSync.native(resolved);
    } catch {
      // The path does not exist (yet); compare the resolved spelling.
      // 日本語: パスが（まだ）存在しない。path.resolve した表記で比較する。
      return resolved;
    }
  }

  private reloadWorkspaceModelPreferences(): {
    sessionsRefreshed: string[];
    sessionsSkipped: string[];
  } {
    const sessionsRefreshed: string[] = [];
    const sessionsSkipped: string[] = [];
    const workspaceModels = new Map<
      string,
      LoadedSettings['merged']['model']
    >();
    for (const [id, session] of this.sessions) {
      const config = session.getConfig();
      if (!config.usesWorkspaceModelPreferences?.()) continue;
      const workspace = this.sessionWorkspaceRoot(config);
      try {
        if (!workspaceModels.has(workspace)) {
          workspaceModels.set(
            workspace,
            this.loadRequestSettings(workspace).merged.model,
          );
        }
        if (
          session.reloadWorkspaceModelPreferences(
            workspaceModels.get(workspace),
          )
        ) {
          sessionsRefreshed.push(id);
        } else {
          sessionsSkipped.push(id);
        }
      } catch (error) {
        debugLogger.warn(
          `Model preferences reload failed for session ${id}: ${error}`,
        );
        sessionsSkipped.push(id);
      }
    }
    return { sessionsRefreshed, sessionsSkipped };
  }

  /**
   * Load settings for a single `qwen/settings/*` / `qwen/permissions/*`
   * request. `skipLoadEnvironment` is set because a per-request read — and, for
   * session-scoped calls, a foreign-workspace read — must not inject that
   * workspace's `.env` into the daemon's process-wide `process.env`; env
   * application stays with the daemon-global reload handlers that call
   * `reloadEnvironment` deliberately. `consumeCorruptionEnvVars` is stated
   * explicitly because passing an options object replaces `loadSettings`'s
   * `= true` default.
   *
   * 日本語
   * 1 件の `qwen/settings/*` / `qwen/permissions/*` リクエスト用に設定を読み込む。`skipLoadEnvironment` を
   * 設定するのは、リクエスト単位の読み込み（セッション単位の呼び出しでは別ワークスペースの読み込みにも
   * なる）が、そのワークスペースの `.env` をデーモンのプロセス全体の `process.env` に注入してはならない
   * ため。環境変数の適用は、意図的に `reloadEnvironment` を呼ぶデーモン全体の再読み込みハンドラに任せる。
   * `consumeCorruptionEnvVars` を明示しているのは、オプションオブジェクトを渡すと `loadSettings` の
   * `= true` という既定値が置き換わってしまうから。
   */
  private loadRequestSettings(settingsCwd: string): LoadedSettings {
    return loadSettings(settingsCwd, {
      consumeCorruptionEnvVars: true,
      skipLoadEnvironment: true,
    });
  }

  /**
   * Resolve the workspace root for the session-aware `qwen/settings/*` +
   * `qwen/permissions/*` handlers — the ones whose write and read-back share
   * the resolved coordinate. The handlers whose status/apply routes are
   * workspace-global (`setMcpServer`, `removeMcpServer`, `setHook`,
   * `removeHook`, `setExtensionSetting`) deliberately do NOT resolve
   * `sessionId`: their write would land in the session's worktree while the
   * status and reload routes keep reading the bootstrap workspace, so the
   * handler would answer "saved" for a server no route ever lists or applies.
   * Those five resolve `requestedCwd || this.config.getTargetDir()` instead
   * (`||`, not `??`: a present-but-empty `cwd` is not a workspace and falls to
   * the bootstrap dir like an absent one).
   *
   * `sessionId` names the requesting session, whose own Config is
   * relocated to its worktree; without one the daemon's bootstrap
   * `this.config` is used — nothing relocates the agent-level Config, so that
   * is the boot workspace and swapping `process.cwd()` for
   * `this.config.getTargetDir()` is a no-op there. An unresolvable `sessionId`
   * is rejected rather than silently retargeting the read/write to the
   * bootstrap workspace, whose trust decision and settings the caller never
   * selected.
   *
   * 日本語
   * セッションを考慮する `qwen/settings/*` と `qwen/permissions/*` のハンドラ（書き込みと読み戻しが同じ解決済み
   * 位置を共有するもの）向けに、ワークスペースルートを解決する。状態取得や適用のルートがワークスペース
   * 全体であるハンドラ（`setMcpServer`、`removeMcpServer`、`setHook`、`removeHook`、`setExtensionSetting`）は
   * 意図的に `sessionId` を解決しない。そうすると書き込みはセッションの worktree に入るのに、状態や
   * 再読み込みのルートはブートストラップのワークスペースを読み続けるので、どのルートにも一覧・適用されない
   * サーバーについて「保存した」と答えてしまうから。この 5 つは代わりに `requestedCwd || this.config.getTargetDir()`
   * を使う（`??` ではなく `||`：存在するが空の `cwd` はワークスペースではないので、未指定と同様に
   * ブートストラップのディレクトリにフォールバックする）。
   *
   * `sessionId` は要求元セッションを指し、その Config は worktree に移されている。指定が無ければデーモンの
   * ブートストラップ用 `this.config` を使う。エージェント全体の Config は誰も移動しないので、それは起動時の
   * ワークスペースであり、そこで `process.cwd()` を `this.config.getTargetDir()` に替えても何も変わらない。
   * 解決できない `sessionId` は拒否する。呼び出し元が選んでいないブートストラップのワークスペース（その
   * 信頼判断や設定）に黙って読み書き先を切り替えないため。
   */
  private settingsCwdFor(
    requestedCwd: string | undefined,
    params: Record<string, unknown>,
  ): string {
    // An explicit `cwd` from the request wins outright: the `sessionId` lookup
    // below only exists to resolve the session's own workspace root when the
    // caller did not name one, so a well-targeted request must not be rejected
    // over a field the resolver will not use.
    // 日本語: リクエストで明示された `cwd` が無条件に優先される。下の `sessionId` の検索は、呼び出し元が
    // 指定しなかった場合にセッション自身のワークスペースルートを解決するためだけにあるので、正しく対象を
    // 指定したリクエストを、使われない項目を理由に拒否してはならない。
    if (requestedCwd) {
      return requestedCwd;
    }
    const sessionId = params['sessionId'];
    if (sessionId !== undefined && sessionId !== null) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        // A present-but-malformed `sessionId` (a number, an object, an empty
        // string) is a caller error, not "absent": falling through would
        // silently read/write the bootstrap workspace the caller never
        // selected.
        // 日本語: 存在するが不正な `sessionId`（数値、オブジェクト、空文字列）は「未指定」ではなく呼び出し元の
        // 誤り。素通りさせると、呼び出し元が選んでいないブートストラップのワークスペースを黙って読み書きしてしまう。
        throw RequestError.invalidParams(
          undefined,
          'Invalid sessionId: expected a non-empty string',
        );
      }
      const session = this.sessions.get(sessionId);
      if (!session) {
        throw new RequestError(-32004, `Session not found: ${sessionId}`, {
          errorKind: 'session_not_found',
          sessionId,
        });
      }
      // Resolve the session's stable workspace root, not its live cwd:
      // `session/cd` relocates `config.targetDir` into a subdirectory that
      // carries no `.qwen/settings.json`, while `storage` stays bound to the
      // admission workspace (`relocateWorkingDirectory` runs with
      // `skipArtifactMigration: true`, so it never replaces `storage`). The
      // live cwd would make all twelve handlers read/write a stray
      // `<subdir>/.qwen/settings.json` after a single cd.
      // 日本語: セッションの現在の cwd ではなく、安定したワークスペースルートを解決する。`session/cd` は
      // `config.targetDir` を `.qwen/settings.json` を持たないサブディレクトリへ移すが、`storage` は受け入れ時の
      // ワークスペースに結び付いたまま（`relocateWorkingDirectory` は `skipArtifactMigration: true` で動くので
      // `storage` を置き換えない）。現在の cwd を使うと、1 回 cd しただけで 12 個のハンドラすべてが迷子の
      // `<subdir>/.qwen/settings.json` を読み書きしてしまう。
      return this.sessionWorkspaceRoot(session.getConfig());
    }
    return this.config.getTargetDir();
  }

  private async buildCoreSettings(
    settings: LoadedSettings,
    cwd: string,
  ): Promise<Record<string, unknown>> {
    const userSettings = settings.user.settings as Record<string, unknown>;
    const workspaceSettings = settings.workspace.settings as Record<
      string,
      unknown
    >;
    const mergedSettings = settings.merged as Record<string, unknown>;

    let extensions: ReturnType<ExtensionManager['getLoadedExtensions']> = [];
    try {
      const extensionManager = new ExtensionManager({
        workspaceDir: cwd,
        isWorkspaceTrusted: settings.isTrusted,
        locale: getCurrentLanguage(),
      });
      await extensionManager.refreshCache();
      extensions = extensionManager.getLoadedExtensions();
    } catch (error) {
      debugLogger.warn(
        'Extension loading failed, continuing without extensions:',
        error,
      );
    }

    const extensionEntries = await Promise.all(
      extensions.map(async (extension) => {
        const userEnv = await getScopedEnvContents(
          extension.config,
          extension.id,
          ExtensionSettingScope.USER,
        );
        const workspaceEnv = await getScopedEnvContents(
          extension.config,
          extension.id,
          ExtensionSettingScope.WORKSPACE,
        );
        const settingDefs = extension.settings ?? [];
        return {
          id: extension.id,
          name: extension.name,
          displayName: extension.displayName,
          version: extension.version,
          isActive: extension.isActive,
          path: extension.path,
          commands: extension.commands ?? [],
          skills: (extension.skills ?? []).map((skill) => skill.name),
          mcpServers: Object.keys(extension.config.mcpServers ?? {}),
          settings: settingDefs.map((setting) => {
            const userValue = userEnv[setting.envVar];
            const workspaceValue = workspaceEnv[setting.envVar];
            const hasWorkspaceValue = workspaceValue !== undefined;
            const hasUserValue = userValue !== undefined;
            const effectiveValue = hasWorkspaceValue
              ? workspaceValue
              : userValue;
            const effectiveScope = hasWorkspaceValue
              ? 'workspace'
              : hasUserValue
                ? 'user'
                : undefined;
            return {
              name: setting.name,
              description: setting.description,
              envVar: setting.envVar,
              sensitive: !!setting.sensitive,
              userValue: setting.sensitive ? undefined : userValue,
              workspaceValue: setting.sensitive ? undefined : workspaceValue,
              effectiveValue: setting.sensitive ? undefined : effectiveValue,
              effectiveScope,
              hasUserValue,
              hasWorkspaceValue,
            };
          }),
        };
      }),
    );

    const activeExtensions = extensions.filter(
      (extension) => extension.isActive,
    );
    const extensionMcpServers = activeExtensions.flatMap((extension) =>
      readMcpServers(
        { mcpServers: extension.config.mcpServers ?? {} },
        'extension',
      ).map((entry) => ({
        ...entry,
        server: {
          ...entry.server,
          extensionName: extension.displayName ?? extension.name,
        },
      })),
    );
    const extensionHooks = activeExtensions.flatMap((extension) =>
      readHooks(
        { hooks: extension.hooks ?? {} },
        'extension',
        extension.displayName ?? extension.name,
      ),
    );

    // Build the merged MCP/hook lists from the user and workspace settings
    // separately so each entry keeps its real scope label. Reading
    // mergedSettings with a single 'workspace' label mislabeled user-scope
    // servers/hooks. MCP servers are keyed by name, so dedupe with workspace
    // overriding user (matching the merged/effective semantics); hooks stack
    // across scopes, so they are concatenated.
    // 日本語: 各エントリが本当のスコープのラベルを保てるよう、MCP/フックの統合一覧はユーザー設定と
    // ワークスペース設定から別々に組み立てる。mergedSettings を 'workspace' という 1 つのラベルで読むと、
    // ユーザースコープのサーバーやフックに誤ったラベルが付いていた。MCP サーバーは名前がキーなので、
    // ワークスペースがユーザーを上書きする形で重複排除する（統合後＝実効値の意味と同じ）。フックは
    // スコープをまたいで積み重なるので連結する。
    const mergedMcpByName = new Map<
      string,
      ReturnType<typeof readMcpServers>[number]
    >();
    for (const entry of readMcpServers(userSettings, 'user')) {
      mergedMcpByName.set(entry.name, entry);
    }
    if (settings.isTrusted) {
      for (const entry of readMcpServers(workspaceSettings, 'workspace')) {
        mergedMcpByName.set(entry.name, entry);
      }
    }
    const mergedHooks = [
      ...readHooks(userSettings, 'user'),
      ...(settings.isTrusted ? readHooks(workspaceSettings, 'workspace') : []),
    ];

    return {
      user: {
        path: settings.user.path,
        values: readCoreSettingValues(userSettings),
        mcpServers: readMcpServers(userSettings, 'user'),
        hooks: readHooks(userSettings, 'user'),
      },
      workspace: {
        path: settings.workspace.path,
        values: readCoreSettingValues(workspaceSettings),
        mcpServers: readMcpServers(workspaceSettings, 'workspace'),
        hooks: readHooks(workspaceSettings, 'workspace'),
      },
      merged: {
        values: readCoreSettingValues(mergedSettings),
        mcpServers: [...mergedMcpByName.values(), ...extensionMcpServers],
        hooks: [...mergedHooks, ...extensionHooks],
      },
      extensions: extensionEntries,
      isTrusted: settings.isTrusted,
    };
  }

  private syncLivePermissionManagers(
    before: PermissionRuleSet,
    after: PermissionRuleSet,
    settingScope: SettingScope,
    settingsCwd: string,
    strict = false,
  ): void {
    for (const ruleType of PERMISSION_RULE_TYPES) {
      const oldRules = new Set(before[ruleType]);
      const newRules = new Set(after[ruleType]);
      const removed = before[ruleType].filter((rule) => !newRules.has(rule));
      const added = after[ruleType].filter((rule) => !oldRules.has(rule));

      if (removed.length === 0 && added.length === 0) continue;

      for (const session of this.sessions.values()) {
        if (settingScope === SettingScope.Workspace) {
          // A workspace-scoped write only applies to sessions bound to the
          // workspace it landed in. `settingsCwd` is the requesting session's
          // stable workspace root; skip sessions in other workspaces so a
          // worktree's grant/deny doesn't fan out to every live session with
          // no record in their own settings files.
          // 日本語: ワークスペーススコープの書き込みは、それが書かれたワークスペースに結び付いたセッションにだけ
          // 適用する。`settingsCwd` は要求元セッションの安定したワークスペースルート。他のワークスペースの
          // セッションは飛ばし、worktree での許可/拒否が、自分の設定ファイルに記録の無い全稼働中セッションへ
          // 広がらないようにする。
          const sessionWorkspace = this.sessionWorkspaceRoot(
            session.getConfig(),
          );
          if (
            this.canonicalWorkspacePath(sessionWorkspace) !==
            this.canonicalWorkspacePath(settingsCwd)
          ) {
            continue;
          }
        }
        const pm = session.getConfig().getPermissionManager?.();
        if (!pm) continue;
        // Isolate per-session failures: a stale/broken permission manager for
        // one session must not abort syncing the rest (settings are already
        // persisted, so the in-memory sync is best-effort).
        // 日本語: セッションごとの失敗を隔離する。あるセッションの古い/壊れた権限マネージャーが、残りの同期を
        // 中断させてはならない（設定は既に永続化済みなので、メモリ上の同期はベストエフォート）。
        try {
          for (const rule of removed) {
            pm.removePersistentRule(rule, ruleType);
          }
          for (const rule of added) {
            pm.addPersistentRule(rule, ruleType);
          }
        } catch (error) {
          debugLogger.warn(
            `Failed to sync permission rules to a live session: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          if (strict) throw error;
        }
      }
    }
  }

  private workspaceCwd(config: Config): string {
    return config.getTargetDir();
  }

  /**
   * The stable workspace root a session was admitted under. Unlike
   * `workspaceCwd` (the live `getTargetDir()`) and `Config.getProjectRoot()`
   * (also live `targetDir`), this reads the admission-bound `storage`, which
   * `relocateWorkingDirectory` leaves untouched when `session/cd` moves a
   * session into a subdirectory (`skipArtifactMigration: true`). Keying the
   * twelve `qwen/settings/*` / `qwen/permissions/*` handlers and the
   * workspace-scoped permission fan-out on this root — rather than the live
   * cwd — is what keeps a post-`cd` request from reading/writing a stray
   * `<subdir>/.qwen/settings.json`.
   *
   * 日本語
   * セッションが受け入れられたときの安定したワークスペースルート。`workspaceCwd`（現在の `getTargetDir()`）や
   * `Config.getProjectRoot()`（これも現在の `targetDir`）と異なり、受け入れ時に結び付いた `storage` を読む。
   * `session/cd` でセッションがサブディレクトリへ移っても、`relocateWorkingDirectory` は `storage` に触れない
   * （`skipArtifactMigration: true`）。12 個の `qwen/settings/*` / `qwen/permissions/*` ハンドラと、ワークスペース
   * スコープの権限の一斉適用を、現在の cwd ではなくこのルートで判定することが、cd 後のリクエストが迷子の
   * `<subdir>/.qwen/settings.json` を読み書きしないための要となる。
   */
  private sessionWorkspaceRoot(config: Config): string {
    return config.storage.getProjectRoot();
  }

  private safeWorkspaceCwd(config: Config): string {
    try {
      return this.workspaceCwd(config);
    } catch {
      return '';
    }
  }

  private mcpTransport(server: unknown): ServeMcpTransport {
    if (!server || typeof server !== 'object') return 'unknown';
    const s = server as Record<string, unknown>;
    if (s['type'] === 'sdk') return 'sdk';
    if (typeof s['httpUrl'] === 'string') return 'http';
    if (typeof s['url'] === 'string') return 'sse';
    if (typeof s['tcp'] === 'string') return 'websocket';
    if (typeof s['command'] === 'string') return 'stdio';
    return 'unknown';
  }

  private mcpStatus(status: MCPServerStatus): ServeMcpServerRuntimeStatus {
    switch (status) {
      case MCPServerStatus.CONNECTED:
        return 'connected';
      case MCPServerStatus.CONNECTING:
        return 'connecting';
      case MCPServerStatus.DISCONNECTED:
      default:
        return 'disconnected';
    }
  }

  private mcpCellStatus(
    status: MCPServerStatus,
    disabled: boolean,
  ): ServeStatus {
    if (disabled) return 'disabled';
    switch (status) {
      case MCPServerStatus.CONNECTED:
        return 'ok';
      case MCPServerStatus.CONNECTING:
        return 'warning';
      case MCPServerStatus.DISCONNECTED:
      default:
        return 'error';
    }
  }

  private discoveryState(config?: Config): ServeMcpDiscoveryState {
    if (
      this.workspaceMcpDiscoveryPromise &&
      (config === this.config || config === this.workspaceMcpDiscoveryConfig)
    ) {
      return 'in_progress';
    }
    let state = getMCPDiscoveryState();
    try {
      state =
        config?.getToolRegistry()?.getMcpClientManager().getDiscoveryState() ??
        state;
    } catch {
      // A discovery Config can still be constructing its tool registry.
      // 日本語: 検出用の Config はまだツールレジストリを構築中の場合がある（その間の例外は無視する）。
    }
    switch (state) {
      case MCPDiscoveryState.IN_PROGRESS:
        return 'in_progress';
      case MCPDiscoveryState.COMPLETED:
        return 'completed';
      case MCPDiscoveryState.NOT_STARTED:
      default:
        return 'not_started';
    }
  }

  private async buildWorkspaceMcpStatus(
    config: Config,
    scope: 'workspace' | 'session' = 'workspace',
    sessionSettings?: LoadedSettings,
  ): Promise<ServeWorkspaceMcpStatus> {
    try {
      const workspaceCwd = this.workspaceCwd(config);
      const settings = sessionSettings ?? loadSettings(config.getTargetDir());
      const userServers = settings.user?.settings.mcpServers ?? {};
      const systemDefaultServers =
        settings.systemDefaults?.settings.mcpServers ?? {};
      const servers = config.getMcpServers() ?? {};
      const approvals = loadMcpApprovals();

      // Pool snapshot for per-server `entryCount` + `entrySummary`.
      // Captured once outside the per-server loop. Absent when the
      // pool is disabled. Session snapshots intentionally omit these
      // workspace aggregates so another session cannot affect the result.
      // 日本語: サーバーごとの `entryCount` と `entrySummary` のためのプールのスナップショット。サーバーごとの
      // ループの外で 1 回だけ取得する。プール無効時は無い。セッション単位のスナップショットでは、他のセッションが
      // 結果に影響しないよう、これらのワークスペース集計を意図的に省く。
      let poolByName: Record<
        string,
        {
          entryCount: number;
          entrySummary: ReadonlyArray<{
            entryIndex: number;
            refs: number;
            status: MCPServerStatus;
          }>;
        }
      > = {};
      if (scope === 'workspace') {
        try {
          const snap = this.mcpPool?.getSnapshot();
          if (snap) poolByName = snap.byName;
        } catch (err) {
          // Pool snapshot failures must not crash the wider status —
          // surface to stderr so silent regressions are visible without
          // depending on `debugLogger.debug` operator opt-in (matches
          // the budget-accounting fail-loud pattern below).
          // 日本語: プールのスナップショット失敗で状態全体を壊してはならない。運用者が `debugLogger.debug` を
          // 有効にしなくても黙った退行が見えるよう、stderr に出す（下の予算集計の「失敗を大きく知らせる」方式と同じ）。
          process.stderr.write(
            `qwen serve: pool snapshot for workspace MCP status failed: ` +
              `${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }

      // Pull live accounting + budget config. When the workspace-scoped
      // budget controller is active, prefer its accounting. Manager
      // fall-back keeps the legacy per-session cell shape. Session snapshots
      // always use their Config's manager rather than workspace accounting.
      // 日本語: 稼働中の集計と予算設定を取得する。ワークスペース単位の予算コントローラーが有効ならその集計を
      // 優先し、マネージャーへのフォールバックは従来のセッション単位のセル形状を保つ。セッション単位の
      // スナップショットは、ワークスペースの集計ではなく常にその Config のマネージャーを使う。
      let clientCount: number | undefined;
      let clientBudget: number | undefined;
      let budgetMode: ServeMcpBudgetMode | undefined;
      let refusedSet: ReadonlySet<string> = new Set<string>();
      let budgetCellScope: 'workspace' | 'session' = 'session';
      const wsBudget = this.workspaceMcpBudget;
      if (scope === 'workspace' && wsBudget !== undefined) {
        budgetCellScope = 'workspace';
        clientCount = wsBudget.getReservedCount();
        clientBudget = wsBudget.getBudget();
        budgetMode = this.coerceBudgetMode(wsBudget.getMode());
        refusedSet = new Set(wsBudget.getRefusedServerNames());
      } else {
        try {
          const manager = config.getToolRegistry()?.getMcpClientManager();
          if (manager) {
            const accounting = manager.getMcpClientAccounting();
            clientCount = accounting.total;
            clientBudget = manager.getMcpClientBudget();
            budgetMode = manager.getMcpBudgetMode();
            refusedSet = new Set(accounting.refusedServerNames);
          }
        } catch (err) {
          // Accounting failure must not crash the snapshot — the per-
          // server data is still useful even without budget overlay.
          // 日本語: 集計の失敗でスナップショットを壊してはならない。予算情報を重ねなくても、サーバーごとの
          // データはそれだけで有用。
          process.stderr.write(
            `qwen serve: getMcpClientAccounting failed: ` +
              `${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }

      const sharedTokenStorage =
        scope === 'workspace' ? new MCPOAuthTokenStorage() : undefined;

      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd,
        initialized: true,
        discoveryState: this.discoveryState(config),
        servers: await Promise.all(
          Object.entries(servers).map(async ([name, server]) => {
            const disabled = config.isMcpServerDisabled(name);
            let hasOAuthTokens: boolean | undefined;
            if (sharedTokenStorage) {
              hasOAuthTokens = false;
              try {
                const credentials =
                  await sharedTokenStorage.getCredentials(name);
                hasOAuthTokens = credentials !== null;
              } catch {
                // Match CLI: token lookup errors should not break /mcp status.
                // 日本語: CLI と同じく、トークン検索のエラーで /mcp の状態表示を壊さない。
              }
            }
            const poolRow = poolByName[name];
            const rawStatus = poolRow
              ? poolRow.entrySummary.some(
                  (entry) => entry.status === MCPServerStatus.CONNECTED,
                )
                ? MCPServerStatus.CONNECTED
                : poolRow.entrySummary.some(
                      (entry) => entry.status === MCPServerStatus.CONNECTING,
                    )
                  ? MCPServerStatus.CONNECTING
                  : MCPServerStatus.DISCONNECTED
              : this.getMcpServerStatus(config, name);
            const requiresAuth =
              scope === 'workspace' &&
              rawStatus !== MCPServerStatus.CONNECTED &&
              (mcpServerRequiresOAuth.get(name) === true ||
                (server.oauth?.enabled === true && !hasOAuthTokens));
            const refusedByBudget = refusedSet.has(name);
            // Config-disable takes precedence over budget-refusal.
            // 日本語: 設定による無効化は、予算による拒否より優先される。
            const effectivelyRefused = refusedByBudget && !disabled;
            const out: ServeWorkspaceMcpServerStatus = {
              kind: 'mcp_server',
              // Refused-by-budget shadows the raw status: the rawStatus
              // is `DISCONNECTED` (we never tried to connect), but the
              // operator-facing severity is `error` with an explanatory
              // errorKind rather than the generic disconnected `error`.
              // 日本語: 予算による拒否は生の状態を覆い隠す。rawStatus は `DISCONNECTED`（接続を試みていない）だが、
              // 運用者向けの深刻度は、一般的な切断の `error` ではなく、説明的な errorKind を伴う `error` にする。
              status: effectivelyRefused
                ? 'error'
                : this.mcpCellStatus(rawStatus, disabled),
              name,
              mcpStatus: this.mcpStatus(rawStatus),
              transport: this.mcpTransport(server),
              disabled,
              ...(hasOAuthTokens !== undefined ? { hasOAuthTokens } : {}),
              ...(requiresAuth ? { requiresAuth: true } : {}),
            };
            if (isGatedMcpScope(server.scope)) {
              const approvalState = approvals.getState(
                scope === 'session'
                  ? this.sessionWorkspaceRoot(config)
                  : config.getWorkingDir(),
                name,
                server,
              );
              if (approvalState !== 'approved') {
                out.approvalState = approvalState;
                if (!disabled) {
                  out.status = 'warning';
                  out.mcpStatus = 'disconnected';
                }
              }
            }
            if (scope === 'workspace') {
              if (this.pendingMcpAuthentications.has(name)) {
                out.authenticationState = 'pending';
              } else {
                const authentication = this.mcpAuthenticationResults.get(name);
                if (authentication) {
                  out.authenticationState = authentication.state;
                  if (authentication.error) {
                    out.authenticationError = authentication.error;
                  }
                }
              }
            }
            if (effectivelyRefused) {
              out.errorKind = 'budget_exhausted';
              out.disabledReason = 'budget';
              out.hint =
                'Raise --mcp-client-budget or remove servers from mcpServers config.';
            } else if (disabled) {
              out.disabledReason = 'config';
            }
            const description =
              server && typeof server === 'object'
                ? (server as { description?: unknown }).description
                : undefined;
            const extensionName =
              server && typeof server === 'object'
                ? (server as { extensionName?: unknown }).extensionName
                : undefined;
            if (typeof description === 'string') {
              out.description = description;
            }
            if (typeof extensionName === 'string') {
              out.extensionName = extensionName;
            }
            const transient =
              config.getTopTierMcpServers?.()?.[name] !== undefined ||
              config.getRuntimeMcpServers?.()[name] !== undefined;
            const configOrigin: NonNullable<
              ServeWorkspaceMcpServerStatus['configOrigin']
            > = out.extensionName
              ? 'extension'
              : transient
                ? 'runtime'
                : server.scope === 'workspace'
                  ? 'workspace_settings'
                  : server.scope === 'project'
                    ? 'project_mcp_json'
                    : server.scope === 'system'
                      ? 'system_settings'
                      : userServers[name] !== undefined
                        ? 'user_settings'
                        : systemDefaultServers[name] !== undefined
                          ? 'system_settings'
                          : 'user_settings';
            out.configOrigin = configOrigin;
            out.source = out.extensionName
              ? 'extension'
              : configOrigin === 'workspace_settings'
                ? 'project'
                : 'user';
            out.removable =
              configOrigin === 'user_settings' ||
              configOrigin === 'workspace_settings';
            if (server && typeof server === 'object') {
              const candidate = server as {
                command?: unknown;
                args?: unknown;
                httpUrl?: unknown;
                url?: unknown;
                cwd?: unknown;
              };
              const serverConfig: NonNullable<
                ServeWorkspaceMcpServerStatus['config']
              > = {};
              if (typeof candidate.command === 'string') {
                serverConfig.command = candidate.command;
              }
              if (Array.isArray(candidate.args)) {
                const args = candidate.args.filter(
                  (arg): arg is string => typeof arg === 'string',
                );
                if (args.length > 0) {
                  serverConfig.args = args;
                }
              }
              if (typeof candidate.httpUrl === 'string') {
                serverConfig.httpUrl = candidate.httpUrl;
              }
              if (typeof candidate.url === 'string') {
                serverConfig.url = candidate.url;
              }
              if (typeof candidate.cwd === 'string') {
                serverConfig.cwd = candidate.cwd;
              }
              if (Object.keys(serverConfig).length > 0) {
                out.config = serverConfig;
              }
            }
            // Pool entries enrichment.
            // 日本語: プールエントリの情報を付け足す。
            if (poolRow) {
              out.entryCount = poolRow.entryCount;
              out.entrySummary = poolRow.entrySummary.map((e) => ({
                entryIndex: e.entryIndex,
                refs: e.refs,
                status: this.mcpStatus(e.status),
              }));
            }
            // Resource / prompt counts ride the base status so the /mcp
            // dialog can render "Resources: N" / "Prompts: N" and gate the
            // resource-browser affordance without a separate round-trip.
            // Disabled servers are not discovered, so leave their counts
            // absent — mirrors the TUI ServerDetailStep gating.
            // 日本語: リソース数/プロンプト数を基本の状態に載せ、/mcp ダイアログが別の往復なしに "Resources: N" /
            // "Prompts: N" を描画し、リソースブラウザの表示可否を判断できるようにする。無効なサーバーは検出され
            // ないので件数は付けない（TUI の ServerDetailStep の判定と同じ）。
            if (!disabled) {
              out.resourceCount = this.resolveServerMcpResources(
                config,
                name,
                scope === 'workspace',
              ).length;
              out.promptCount = this.resolveServerMcpPrompts(
                config,
                name,
                scope === 'workspace',
              ).length;
            }
            return out;
          }),
        ),
        ...(clientCount !== undefined ? { clientCount } : {}),
        ...(clientBudget !== undefined ? { clientBudget } : {}),
        ...(budgetMode !== undefined ? { budgetMode } : {}),
        ...(budgetMode !== undefined
          ? {
              // Filter out config-disabled servers so the workspace
              // cell matches the per-server cell precedence.
              // 日本語: 設定で無効化されたサーバーを除外し、ワークスペースのセルがサーバーごとのセルの
              // 優先順位と一致するようにする。
              budgets: this.buildBudgetCells(
                clientCount ?? 0,
                clientBudget,
                budgetMode,
                Array.from(refusedSet).filter(
                  (n) => !config.isMcpServerDisabled(n),
                ).length,
                budgetCellScope,
              ),
            }
          : {}),
        ...(scope === 'workspace' && this.workspaceMcpDiscoveryError
          ? {
              errors: [
                this.errorCell(
                  'mcp',
                  new Error(this.workspaceMcpDiscoveryError),
                ),
              ],
            }
          : {}),
      };
    } catch (error) {
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd: this.safeWorkspaceCwd(config),
        initialized: true,
        servers: [],
        errors: [this.errorCell('mcp', error)],
      };
    }
  }

  private async buildManagedWorkspaceMcpStatus(): Promise<ServeWorkspaceMcpStatus> {
    const config = this.getWorkspaceMcpConfig();
    const status = await this.buildWorkspaceMcpStatus(config);
    if (config === this.config) return status;
    const runtimeNames = new Set(
      Object.keys(this.config.getRuntimeMcpServers?.() ?? {}),
    );
    if (runtimeNames.size === 0) return status;
    const runtimeStatus = await this.buildWorkspaceMcpStatus(this.config);
    const errors = [
      ...(status.errors ?? []),
      ...(runtimeStatus.errors ?? []).filter(
        (candidate) =>
          !status.errors?.some(
            (existing) =>
              existing.kind === candidate.kind &&
              existing.status === candidate.status &&
              existing.error === candidate.error,
          ),
      ),
    ];
    return {
      ...status,
      servers: [
        ...status.servers.filter((server) => !runtimeNames.has(server.name)),
        ...runtimeStatus.servers.filter((server) =>
          runtimeNames.has(server.name),
        ),
      ],
      ...(errors.length > 0 ? { errors } : {}),
    };
  }

  private buildWorkspaceMcpToolsStatus(
    config: Config,
    serverName: string,
  ): ServeWorkspaceMcpToolsStatus {
    const workspaceCwd = this.safeWorkspaceCwd(config);
    try {
      const servers = config.getMcpServers() ?? {};
      if (!Object.prototype.hasOwnProperty.call(servers, serverName)) {
        return {
          v: STATUS_SCHEMA_VERSION,
          workspaceCwd,
          serverName,
          initialized: true,
          acpChannelLive: true,
          tools: [],
          errors: [
            {
              kind: 'mcp_tools',
              status: 'error',
              error: `MCP server not configured: ${serverName}`,
            },
          ],
        };
      }

      let registry = config.getToolRegistry();
      let allTools = registry?.getAllTools() ?? [];
      if (
        allTools.filter(
          (t) => t instanceof DiscoveredMCPTool && t.serverName === serverName,
        ).length === 0
      ) {
        for (const session of this.getActiveSessions()) {
          const sessionRegistry = session.getConfig().getToolRegistry();
          const sessionTools = sessionRegistry?.getAllTools() ?? [];
          if (
            sessionTools.some(
              (t) =>
                t instanceof DiscoveredMCPTool && t.serverName === serverName,
            )
          ) {
            registry = sessionRegistry;
            allTools = sessionTools;
            break;
          }
        }
      }
      const tools: ServeWorkspaceMcpToolStatus[] = allTools
        .filter(
          (tool): tool is DiscoveredMCPTool =>
            tool instanceof DiscoveredMCPTool && tool.serverName === serverName,
        )
        .map((tool) => {
          const invalidReasons: string[] = [];
          if (!tool.name) invalidReasons.push('missing name');
          if (!tool.description) invalidReasons.push('missing description');
          const schema =
            tool.parameterSchema &&
            typeof tool.parameterSchema === 'object' &&
            !Array.isArray(tool.parameterSchema)
              ? (tool.parameterSchema as Record<string, unknown>)
              : undefined;
          const annotations =
            tool.annotations &&
            typeof tool.annotations === 'object' &&
            !Array.isArray(tool.annotations)
              ? (tool.annotations as Record<string, unknown>)
              : undefined;
          return {
            name: tool.name || '(unnamed)',
            serverToolName: tool.serverToolName,
            description: tool.description,
            ...(schema ? { schema } : {}),
            ...(annotations ? { annotations } : {}),
            isValid: invalidReasons.length === 0,
            ...(invalidReasons.length > 0
              ? { invalidReason: invalidReasons.join(', ') }
              : {}),
          };
        });

      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd,
        serverName,
        initialized: true,
        acpChannelLive: true,
        tools,
      };
    } catch (error) {
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd,
        serverName,
        initialized: true,
        acpChannelLive: true,
        tools: [],
        errors: [this.errorCell('mcp_tools', error)],
      };
    }
  }

  /**
   * Resolve the resources discovered for one server, with the same
   * pool-mode fallback `buildWorkspaceMcpToolsStatus` uses for tools: the
   * workspace `Config`'s `ResourceRegistry` is authoritative in
   * single-session mode, but in pool mode resources are registered into
   * per-session registries (`SessionMcpView.applyResources`), leaving the
   * workspace registry empty. Workspace snapshots may fall back to the first
   * active session that has this server's resources; exact session snapshots
   * disable that fallback.
   *
   * 日本語
   * 1 つのサーバーについて検出されたリソースを解決する。ツールについて `buildWorkspaceMcpToolsStatus` が使うのと
   * 同じプールモード用フォールバックを持つ。単一セッションモードではワークスペースの `Config` の
   * `ResourceRegistry` が正だが、プールモードではリソースはセッション単位のレジストリに登録され
   * （`SessionMcpView.applyResources`）、ワークスペースのレジストリは空のままになる。ワークスペースの
   * スナップショットは、このサーバーのリソースを持つ最初の稼働中セッションにフォールバックしてよいが、
   * 特定セッションのスナップショットではそのフォールバックを無効にする。
   */
  private resolveServerMcpResources(
    config: Config,
    serverName: string,
    allowSessionFallback = true,
  ): DiscoveredMCPResource[] {
    // Defensive optional-call mirrors useAtCompletion.ts: a partial Config
    // (older snapshot or a test stub) may not expose the registry accessor,
    // and a missing registry must degrade to "no resources" rather than
    // throwing and collapsing the whole /mcp status into an error cell.
    // 日本語: 防御的なオプショナル呼び出しは useAtCompletion.ts と同じ。部分的な Config（古いスナップショットや
    // テスト用スタブ）はレジストリのアクセサを持たない場合があり、レジストリが無ければ throw して /mcp 状態全体を
    // エラーセルにするのではなく、「リソース無し」に縮退させる。
    const resources =
      config.getResourceRegistry?.()?.getResourcesByServer(serverName) ?? [];
    if (resources.length > 0) {
      return resources;
    }
    if (!allowSessionFallback) {
      return resources;
    }
    for (const session of this.getActiveSessions()) {
      try {
        const sessionResources =
          session
            .getConfig()
            .getResourceRegistry?.()
            ?.getResourcesByServer(serverName) ?? [];
        if (sessionResources.length > 0) {
          return sessionResources;
        }
      } catch {
        // A degraded session must not collapse the base /workspace/mcp
        // status — skip it and keep scanning. (The counts ride that status,
        // so one bad session shouldn't blank out every server's row.)
        // 日本語: 劣化したセッションのせいで基本の /workspace/mcp 状態を崩してはならない。そのセッションは飛ばして
        // 走査を続ける（件数はその状態に載るので、1 つの不良セッションで全サーバーの行を空にすべきではない）。
      }
    }
    return resources;
  }

  /**
   * Resolve the prompts discovered for one server, mirroring
   * {@link resolveServerMcpResources}. Used only for the per-server
   * `promptCount` on the base status — prompts have no drill-down
   * endpoint (they surface as slash commands).
   *
   * 日本語
   * 1 つのサーバーについて検出されたプロンプトを解決する（{@link resolveServerMcpResources} と同じ方式）。
   * 基本の状態に載せるサーバーごとの `promptCount` にだけ使う。プロンプトには詳細表示のエンドポイントが無い
   * （スラッシュコマンドとして現れる）。
   */
  private resolveServerMcpPrompts(
    config: Config,
    serverName: string,
    allowSessionFallback = true,
  ): DiscoveredMCPPrompt[] {
    // Defensive optional-call — see resolveServerMcpResources.
    // 日本語: 防御的なオプショナル呼び出し（resolveServerMcpResources を参照）。
    const prompts =
      config.getPromptRegistry?.()?.getPromptsByServer(serverName) ?? [];
    if (prompts.length > 0) {
      return prompts;
    }
    if (!allowSessionFallback) {
      return prompts;
    }
    for (const session of this.getActiveSessions()) {
      try {
        const sessionPrompts =
          session
            .getConfig()
            .getPromptRegistry?.()
            ?.getPromptsByServer(serverName) ?? [];
        if (sessionPrompts.length > 0) {
          return sessionPrompts;
        }
      } catch {
        // See resolveServerMcpResources — skip a degraded session.
        // 日本語: resolveServerMcpResources と同様、劣化したセッションは飛ばす。
      }
    }
    return prompts;
  }

  private buildWorkspaceMcpResourcesStatus(
    config: Config,
    serverName: string,
  ): ServeWorkspaceMcpResourcesStatus {
    const workspaceCwd = this.safeWorkspaceCwd(config);
    try {
      const servers = config.getMcpServers() ?? {};
      if (!Object.prototype.hasOwnProperty.call(servers, serverName)) {
        return {
          v: STATUS_SCHEMA_VERSION,
          workspaceCwd,
          serverName,
          initialized: true,
          acpChannelLive: true,
          resources: [],
          errors: [
            {
              kind: 'mcp_resources',
              status: 'error',
              error: `MCP server not configured: ${serverName}`,
            },
          ],
        };
      }

      const resources: ServeWorkspaceMcpResourceStatus[] =
        this.resolveServerMcpResources(config, serverName).map((resource) => ({
          uri: resource.uri,
          ...(typeof resource.name === 'string' ? { name: resource.name } : {}),
          ...(typeof resource.title === 'string'
            ? { title: resource.title }
            : {}),
          ...(typeof resource.description === 'string'
            ? { description: resource.description }
            : {}),
          ...(typeof resource.mimeType === 'string'
            ? { mimeType: resource.mimeType }
            : {}),
          ...(typeof resource.size === 'number' ? { size: resource.size } : {}),
        }));

      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd,
        serverName,
        initialized: true,
        acpChannelLive: true,
        resources,
      };
    } catch (error) {
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd,
        serverName,
        initialized: true,
        acpChannelLive: true,
        resources: [],
        errors: [this.errorCell('mcp_resources', error)],
      };
    }
  }

  /**
   * Build the MCP budget status cells exposed on `GET /workspace/mcp`.
   *
   * Cell `status` semantics:
   *   - `error`   — refusals happened this pass (enforce mode only)
   *   - `warning` — live count crossed 75% of budget
   *   - `ok`      — under threshold (or `off` mode)
   *
   * `liveCount` is the connected-client count (for operator
   * observability), while enforcement uses `reservedSlots.size` to
   * prevent capacity races.
   *
   * 日本語
   * `GET /workspace/mcp` で公開する MCP 予算の状態セルを組み立てる。
   *
   * セルの `status` の意味:
   *   - `error`   — 今回の処理で拒否が発生した（enforce モードのみ）
   *   - `warning` — 稼働数が予算の 75% を超えた
   *   - `ok`      — しきい値未満（または `off` モード）
   *
   * `liveCount` は接続中クライアント数（運用者の観測用）で、強制判定のほうは容量の競合を防ぐため
   * `reservedSlots.size`（予約済み枠数）を使う。
   */
  private buildBudgetCells(
    liveCount: number,
    budget: number | undefined,
    mode: ServeMcpBudgetMode,
    refusedCount: number,
    scope: 'workspace' | 'session' = 'session',
  ): ServeMcpBudgetStatusCell[] {
    // When mode is 'off', return empty — no budget surface to show.
    // 日本語: モードが 'off' なら空を返す（表示すべき予算情報が無い）。
    if (mode === 'off') return [];
    let status: ServeStatus = 'ok';
    let errorKind: ServeErrorKind | undefined;
    let hint: string | undefined;
    if (refusedCount > 0) {
      status = 'error';
      errorKind = 'budget_exhausted';
      hint =
        'Raise --mcp-client-budget or remove servers from mcpServers config.';
    } else if (
      budget !== undefined &&
      budget > 0 &&
      liveCount >= MCP_BUDGET_WARN_FRACTION * budget
    ) {
      status = 'warning';
      hint = `Live MCP clients are above ${Math.round(
        MCP_BUDGET_WARN_FRACTION * 100,
      )}% of the configured budget.`;
    }
    const cell: ServeMcpBudgetStatusCell = {
      kind: 'mcp_budget',
      // `scope` is 'workspace' when the workspace budget controller is
      // active, otherwise 'session' for legacy per-session caps.
      // 日本語: ワークスペース予算コントローラーが有効なら `scope` は 'workspace'、そうでなければ従来の
      // セッション単位上限を表す 'session'。
      scope,
      status,
      liveCount,
      mode,
      refusedCount,
    };
    if (budget !== undefined) cell.budget = budget;
    if (errorKind) cell.errorKind = errorKind;
    if (hint) cell.hint = hint;
    return [cell];
  }

  /** Map core `McpBudgetMode` to protocol `ServeMcpBudgetMode`. （core の `McpBudgetMode` をプロトコルの `ServeMcpBudgetMode` に対応付ける） */
  private coerceBudgetMode(mode: McpBudgetMode): ServeMcpBudgetMode {
    return mode;
  }

  private errorCell(
    kind: string,
    error: unknown,
    errorKind?: ServeErrorKind,
  ): ServeStatusCell {
    const inferred = errorKind ?? mapDomainErrorToErrorKind(error);
    return {
      kind,
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
      ...(inferred ? { errorKind: inferred } : {}),
    };
  }

  /**
   * Keeps the extension-derived half of the skill snapshot self-healing.
   *
   * Skills have a watcher (`SkillManager.startWatching`); extensions do not, so
   * without this the child would never notice an extension installed, removed,
   * enabled, or disabled outside the daemon — and extension-level skills are
   * derived from that set, so a skill-watcher tick alone cannot recover it.
   *
   * The check is one `readdir` plus a bounded number of `stat`s, and refreshes
   * only when the sources actually moved, so a steady-state read still parses
   * no manifest and no `SKILL.md`. Failures are logged and swallowed: a status
   * read must not fail because revalidation could not run.
   *
   * Skipped in safe and bare mode. Those modes deliberately never populate the
   * extension cache (`Config.initialize` omits the refresh), and the snapshot
   * derives extension skills from `getExtensions()` — so revalidating here
   * would load the extensions those modes exist to exclude.
   *
   * 日本語
   * スキルのスナップショットのうち、拡張機能（extension）由来の部分を自己修復させ続ける。
   *
   * スキルには監視機構（`SkillManager.startWatching`）があるが、拡張機能には無い。これが無いと、デーモンの
   * 外で拡張機能がインストール・削除・有効化・無効化されても子プロセスは気付かない。拡張機能レベルの
   * スキルはその集合から導かれるので、スキル監視の通知だけでは回復できない。
   *
   * チェックは `readdir` 1 回と上限付きの `stat` 数回で、ソースが実際に変わった場合にだけ再読み込みするので、
   * 定常状態の読み取りではマニフェストも `SKILL.md` も解析しない。失敗はログに残して握りつぶす。再検証が
   * 動かなかったことを理由に状態取得を失敗させてはならない。
   *
   * safe モードと bare モードでは省略する。これらのモードは意図的に拡張機能キャッシュを一切埋めず
   * （`Config.initialize` が再読み込みを省く）、スナップショットは拡張スキルを `getExtensions()` から導くので、
   * ここで再検証すると、それらのモードが除外するために存在する拡張機能を読み込んでしまう。
   */
  private async revalidateExtensionSources(config: Config): Promise<void> {
    // Everything here is inside the boundary, mode check included: this must not
    // be able to fail a status read no matter which accessor misbehaves.
    // 日本語: モード判定も含め、ここではすべてを try の境界内に置く。どのアクセサが異常動作しても、
    // 状態取得を失敗させられないようにするため。
    try {
      if (config.isSafeMode() || config.getBareMode()) return;
      const changed = await config
        .getExtensionManager()
        .refreshCacheIfSourcesChanged();
      if (!changed) return;
      await config.getSkillManager()?.refreshCache();
    } catch (error) {
      debugLogger.warn('Extension source revalidation failed:', error);
    }
  }

  private async buildWorkspaceSkillsStatus(
    config: Config,
    settings: LoadedSettings,
  ): Promise<ServeWorkspaceSkillsStatus> {
    const skillManager = config.getSkillManager();
    if (!skillManager) {
      // No manager means nothing has been enumerated and nothing ever will be
      // on this config — report that rather than an empty "initialized" list,
      // which the daemon would latch as a valid snapshot and then keep serving
      // in preference to its own local enumeration.
      // 日本語: マネージャーが無いのは、この config では何も列挙されておらず今後もされないということ。空の
      // 「初期化済み」一覧ではなくそれを報告する。空一覧を返すと、デーモンはそれを有効なスナップショットとして
      // 保持し、自身のローカル列挙より優先して返し続けてしまう。
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd: this.workspaceCwd(config),
        initialized: false,
        skills: [],
      };
    }

    await this.revalidateExtensionSources(config);

    try {
      const skills = skillManager.getCachedSkills();
      if (skills === null) {
        return {
          v: STATUS_SCHEMA_VERSION,
          workspaceCwd: this.workspaceCwd(config),
          initialized: false,
          skills: [],
        };
      }
      const resolved = resolveSkillSettings(settings);
      const disablements = new Map(
        Array.from(config.getDisabledSkillNames(), (name) => {
          const normalizedName = name.trim().toLowerCase();
          return [
            normalizedName,
            resolved.disablements.get(normalizedName) ??
              ({ reason: 'hard' } as const),
          ] as const;
        }),
      );
      const inactiveSkillRefs = inactiveExtensionSkillRefs(config);
      const skillsByKey = new Map(
        skills.map((skill) => [
          `${skill.level}:${skill.extensionName ?? ''}:${skill.name}`,
          mapSkillConfigToStatus(skill, disablements, {
            disabled: isInactiveExtensionSkill(skill, inactiveSkillRefs),
            enabled: config.isSkillEnabled(skill),
          }),
        ]),
      );
      for (const extension of config.getExtensions()) {
        if (extension.isActive) continue;
        for (const skill of extension.skills ?? []) {
          const extensionName = extension.name;
          // The registry rows above key on the qualified name; the manifest
          // still holds the authored spelling. Qualify it here or the two keys
          // never meet, and a stale registry row plus its manifest entry emit
          // the same skill twice under two names.
          // 日本語: 上のレジストリ行は修飾名（qualified name）をキーにしているが、マニフェストは作者が書いた表記の
          // まま。ここで修飾しないと 2 つのキーが一致せず、古いレジストリ行とそのマニフェストのエントリが、
          // 同じスキルを 2 つの名前で 2 回出力してしまう。
          const key = `extension:${extensionName}:${qualifySkillName(
            extensionName,
            skill.name,
          )}`;
          if (skillsByKey.has(key)) continue;
          skillsByKey.set(
            key,
            mapSkillConfigToStatus(
              {
                ...skill,
                // Carry the qualified name like the registry rows do: a
                // surface that persists this row's name verbatim (the web
                // shell's Enable toggle) would otherwise write a bare entry
                // that can never grant once the extension activates.
                // 日本語: レジストリ行と同じく修飾名を持たせる。この行の名前をそのまま保存する画面（Web シェルの
                // 有効化トグル）が、拡張機能が有効になっても決して許可に結び付かない素の名前を書いてしまうのを防ぐ。
                name: qualifySkillName(extensionName, skill.name),
                authoredName: skill.name,
                level: 'extension',
                extensionName,
                extensionDisplayName: extension.displayName,
              },
              disablements,
              { disabled: true },
            ),
          );
        }
      }
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd: this.workspaceCwd(config),
        initialized: true,
        skills: Array.from(skillsByKey.values()).sort((a, b) =>
          a.name.localeCompare(b.name),
        ),
      };
    } catch (error) {
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd: this.workspaceCwd(config),
        initialized: false,
        skills: [],
        errors: [this.errorCell('skills', error)],
      };
    }
  }

  private async buildSessionResourcesStatus(
    sessionId: string,
  ): Promise<ServeSessionResourcesStatus> {
    const session = this.sessionOrThrow(sessionId);
    const config = session.getConfig();
    const settings = session.getSettings();
    const [skills, mcp] = await Promise.all([
      this.buildWorkspaceSkillsStatus(config, settings),
      this.buildWorkspaceMcpStatus(config, 'session', settings),
    ]);
    return {
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      workspaceCwd: this.workspaceCwd(config),
      skills,
      mcp,
    };
  }

  private buildWorkspaceProvidersStatus(
    config: Config,
  ): ServeWorkspaceProvidersStatus {
    try {
      const workspaceCwd = this.workspaceCwd(config);
      const settings = loadSettingsCached(workspaceCwd);
      const currentAuthType = config.getAuthType?.();
      const activeRuntimeSnapshot = config.getActiveRuntimeModelSnapshot?.();
      const currentModelId = activeRuntimeSnapshot
        ? activeRuntimeSnapshot.id
        : (config.getModel() || '').trim();
      const hasCurrentModel = currentModelId.length > 0;
      const currentAuth = activeRuntimeSnapshot?.authType ?? currentAuthType;
      const models = config.getAllConfiguredModels();
      const resolvedModels = new Map(
        models.map((model) => [
          model,
          !model.isRuntimeModel
            ? config.getResolvedModelConfig?.(
                model.authType,
                model.id,
                model.registryBaseUrl,
              )
            : undefined,
        ]),
      );
      const modelOptions = buildAcpModelOptions(models);
      const reasoningSnapshot = captureReasoningSnapshot(
        models.map((model) => ({
          ...model,
          baseUrl: resolvedModels.get(model)?.baseUrl ?? model.baseUrl,
          capabilities: {
            ...model.capabilities,
            reasoning:
              model.capabilities?.reasoning ??
              resolvedModels.get(model)?.capabilities?.reasoning,
          },
        })),
      );
      const currentAcpModelId = hasCurrentModel
        ? getCurrentAcpModelId(
            modelOptions,
            currentModelId,
            currentAuth,
            activeRuntimeSnapshot
              ? undefined
              : config.getCurrentModelRegistryBaseUrl?.(),
          )
        : undefined;
      const providers = new Map<string, ServeWorkspaceProviderStatus>();

      for (const option of filterModelEntriesForDisplay(modelOptions)) {
        const { model, effectiveModelId, modelId } = option;
        const authType = String(model.authType);
        let provider = providers.get(authType);
        if (!provider) {
          provider = {
            kind: 'model_provider',
            status: 'ok',
            authType,
            current: false,
            models: [],
          };
          providers.set(authType, provider);
        }

        const isCurrent =
          currentAuth === model.authType && currentAcpModelId === modelId;
        const resolved = resolvedModels.get(model);
        const generation: ContentGeneratorConfig = {
          ...resolved?.generationConfig,
          model: model.id,
          authType: model.authType,
          baseUrl: resolved?.baseUrl,
          reasoningSnapshot,
          reasoningRouteBaseUrl: model.registryBaseUrl ?? null,
        };
        const configOptions = model.isRuntimeModel
          ? undefined
          : buildModelReasoningRoutePreview(
              generation,
              resolveReasoningForModel(undefined, generation),
              settings.merged.model?.reasoningEffort,
              modelId.startsWith(ACP_ROUTE_ID_PREFIX),
            );
        const providerModel: ServeWorkspaceProviderModel = {
          modelId,
          baseModelId: parseAcpBaseModelId(effectiveModelId),
          name: model.label,
          ...(model.description !== undefined
            ? { description: model.description }
            : {}),
          contextLimit: model.contextWindowSize ?? tokenLimit(effectiveModelId),
          ...(model.modalities !== undefined
            ? { modalities: model.modalities }
            : {}),
          ...(model.baseUrl !== undefined
            ? { baseUrl: sanitizeProviderBaseUrl(model.baseUrl) }
            : {}),
          ...(model.envKey !== undefined ? { envKey: model.envKey } : {}),
          isCurrent,
          isRuntime: model.isRuntimeModel === true,
          ...(configOptions ? { configOptions } : {}),
        };
        provider.models.push(providerModel);
        if (isCurrent) provider.current = true;
      }

      const cgConfig = config.getContentGeneratorConfig?.();
      const baseUrl = cgConfig?.baseUrl || undefined;
      const fastModelId = this.settings.merged?.fastModel || undefined;

      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd,
        initialized: true,
        ...(currentAuth || currentAcpModelId
          ? {
              current: {
                ...(currentAuth ? { authType: String(currentAuth) } : {}),
                ...(currentAcpModelId ? { modelId: currentAcpModelId } : {}),
                ...(baseUrl
                  ? { baseUrl: sanitizeProviderBaseUrl(baseUrl) }
                  : {}),
                // The persisted selector can carry a userinfo-bearing
                // baseUrl suffix; publish the credential-stripped form.
                // 日本語: 永続化された選択値は userinfo 付きの baseUrl を末尾に含み得るので、認証情報を
                // 取り除いた形で公開する。
                ...(fastModelId
                  ? { fastModelId: publicAuxModelSelectorValue(fastModelId) }
                  : {}),
              },
            }
          : {}),
        providers: [...providers.values()],
      };
    } catch (error) {
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd: this.safeWorkspaceCwd(config),
        initialized: true,
        providers: [],
        errors: [this.errorCell('providers', error)],
      };
    }
  }

  private async buildAcpPreflightCells(
    config: Config,
  ): Promise<{ cells: ServePreflightCell[]; errors?: ServeStatusCell[] }> {
    // Drive emission order from the shared `ACP_PREFLIGHT_KINDS` constant
    // (also consumed by `createIdleAcpPreflightCells` from
    // `@qwen-code/acp-bridge/status`)
    // so the idle-placeholder list and the live builder cannot drift —
    // adding a new ACP kind in the constant flags any builder dispatch
    // gap as a TS exhaustiveness error in the switch below, instead of
    // silently dropping the cell from one path or the other.
    // 日本語: 出力順は共有定数 `ACP_PREFLIGHT_KINDS`（`@qwen-code/acp-bridge/status` の
    // `createIdleAcpPreflightCells` も使う）で決める。これでアイドル時のプレースホルダ一覧と実際の構築処理が
    // ずれない。定数に新しい ACP 種別を足すと、下の switch で TypeScript の網羅性エラーとして構築処理の
    // 抜けが検出され、どちらかの経路からセルが黙って消えることを防ぐ。
    // 【補足】`Record<AcpPreflightKind, ...>` 型により、全種別のキーが揃っていないとコンパイルエラーになる。
    const builders: Record<
      AcpPreflightKind,
      () => ServePreflightCell | Promise<ServePreflightCell>
    > = {
      auth: () => this.buildAuthPreflightCell(config),
      mcp_discovery: () => this.buildMcpDiscoveryPreflightCell(config),
      skills: () => this.buildSkillsPreflightCell(config),
      providers: () => this.buildProvidersPreflightCell(config),
      tool_registry: () => this.buildToolRegistryPreflightCell(config),
      egress: () => ({
        kind: 'egress',
        status: 'not_started',
        locality: 'acp',
        hint: 'egress probing not yet implemented',
      }),
    };
    const cells: ServePreflightCell[] = [];
    for (const kind of ACP_PREFLIGHT_KINDS) {
      cells.push(await builders[kind]());
    }
    return { cells };
  }

  private acpCell(
    kind: ServePreflightKind,
    spec: Omit<ServePreflightCell, 'kind' | 'locality'>,
  ): ServePreflightCell {
    return { kind, locality: 'acp', ...spec };
  }

  /**
   * Pure auth preflight check. First looks up the well-known env var keys
   * for the configured auth method, then falls back to the API key already
   * resolved into the generation config (which folds settings.security.auth.apiKey,
   * provider envKey from settings.env, and CLI flags into a single value).
   *
   * Deliberately does NOT call `validateAuthMethod` from `cli/config/auth.ts`:
   * that helper has side effects (reloads `.env` from disk via
   * `loadEnvironment`, writes `process.env['GOOGLE_GENAI_USE_VERTEXAI']` for
   * Vertex auth) which would let a read-only `GET /workspace/preflight`
   * mutate daemon state and produce torn snapshots when racing
   * `GET /workspace/env`. Full validation still happens at session start.
   *
   * 日本語
   * 副作用の無い認証の事前チェック（preflight）。まず設定された認証方式に対応する既知の環境変数キーを調べ、
   * 次に生成設定へ既に解決済みの API キー（settings.security.auth.apiKey、settings.env 由来のプロバイダー
   * envKey、CLI フラグを 1 つの値にまとめたもの）にフォールバックする。
   *
   * `cli/config/auth.ts` の `validateAuthMethod` は意図的に呼ばない。そのヘルパーには副作用がある
   * （`loadEnvironment` でディスクから `.env` を再読み込みし、Vertex 認証では
   * `process.env['GOOGLE_GENAI_USE_VERTEXAI']` を書き込む）ので、読み取り専用の `GET /workspace/preflight` が
   * デーモンの状態を変更し、`GET /workspace/env` と競合したときに不整合なスナップショットを生んでしまう。
   * 完全な検証はセッション開始時に行われる。
   */
  private buildAuthPreflightCell(config: Config): ServePreflightCell {
    try {
      const authType = config.getAuthType?.();
      if (!authType) {
        return this.acpCell('auth', {
          status: 'warning',
          errorKind: 'auth_env_error',
          error: 'No auth method configured.',
          hint: 'Run `qwen` and complete the auth flow, or set a provider env var.',
          detail: { source: 'none', hasToken: false },
        });
      }
      const apiKeyVars = AUTH_PREFLIGHT_ENV_KEYS[String(authType)] ?? [];
      const presentVar = apiKeyVars.find((name: string) =>
        Boolean(process.env[name]),
      );
      let hasToken = Boolean(presentVar);
      if (
        !hasToken &&
        !AUTH_PREFLIGHT_WAIVED_AUTH_TYPES.has(String(authType))
      ) {
        const resolvedApiKey = config
          .getModelsConfig()
          .getGenerationConfig()?.apiKey;
        if (resolvedApiKey) {
          hasToken = true;
        }
      }
      // Keyless Vertex: a configured project selects the ADC path, but it is
      // routing configuration, not evidence that a usable credential exists.
      // Report indeterminate rather than a confirmed token and let the session
      // boot settle it.
      // 日本語: キー無しの Vertex: プロジェクトが設定されていれば ADC（Application Default Credentials）経路が
      // 選ばれるが、それはルーティング設定であって、使える認証情報が存在する証拠ではない。確定したトークンとは
      // せず「判定不能」と報告し、セッション起動時に決着させる。
      if (
        !hasToken &&
        authType === AuthType.USE_VERTEX_AI &&
        hasVertexProjectConfigured()
      ) {
        return this.acpCell('auth', {
          status: 'unknown',
          hint: 'Vertex AI is configured for Application Default Credentials; whether they resolve is only known at session start.',
          detail: {
            source: String(authType),
            hasToken: 'unknown' as const,
            envVarCandidates: apiKeyVars,
          },
        });
      }
      // No env-var registration → either OAuth-style auth (qwen-oauth) or
      // a custom provider whose key is sourced from settings rather than
      // env. If the resolved generation config already contains an apiKey
      // we can report 'ok'; otherwise surface 'unknown' so the SDK
      // consumer defers to the `/session` boot for definitive validation.
      // 日本語: 環境変数の登録が無い → OAuth 型の認証（qwen-oauth）か、キーを環境変数ではなく設定から得る
      // カスタムプロバイダー。解決済みの生成設定に apiKey が既にあれば 'ok' を報告でき、無ければ 'unknown' を
      // 返して、SDK 利用側が確定的な検証を `/session` の起動に委ねるようにする。
      if (apiKeyVars.length === 0) {
        return this.acpCell('auth', {
          status: hasToken ? 'ok' : 'unknown',
          ...(hasToken
            ? {}
            : {
                hint: 'Auth credentials for this provider are not env-keyed; full validation runs at session start.',
              }),
          detail: {
            source: String(authType),
            hasToken: hasToken || ('unknown' as const),
            envVarCandidates: [],
          },
        });
      }
      return this.acpCell('auth', {
        status: hasToken ? 'ok' : 'warning',
        ...(hasToken
          ? {}
          : {
              errorKind: 'auth_env_error' as const,
              error: `None of the env vars [${apiKeyVars.join(', ')}] is set for authType '${String(authType)}'.`,
              hint: `Set one of: ${apiKeyVars.join(' / ')}.`,
            }),
        detail: {
          source: String(authType),
          hasToken,
          envVarCandidates: apiKeyVars,
          ...(presentVar ? { presentVar } : {}),
        },
      });
    } catch (err) {
      const errorKind = mapDomainErrorToErrorKind(err) ?? 'auth_env_error';
      return this.acpCell('auth', {
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        errorKind,
      });
    }
  }

  private buildMcpDiscoveryPreflightCell(config: Config): ServePreflightCell {
    try {
      const discovery = this.discoveryState(config);
      const servers = config.getMcpServers() ?? {};
      const total = Object.keys(servers).length;
      // Today `MCPServerStatus` is `{CONNECTED, CONNECTING, DISCONNECTED}`,
      // but a future state (e.g. `ERROR`, `NEEDS_AUTH`) could be added.
      // Bucketing it as `disconnected` would silently lose the distinction
      // between "credential failed" and "idle, will spawn on demand".
      // Track an explicit `unknown` count so unrecognized states surface in
      // the cell `detail` rather than disappearing.
      // 日本語: 現在 `MCPServerStatus` は `{CONNECTED, CONNECTING, DISCONNECTED}` だが、将来の状態（`ERROR`、
      // `NEEDS_AUTH` など）が追加され得る。それを `disconnected` に入れると「認証失敗」と「アイドル（必要時に
      // 起動）」の区別が黙って失われる。明示的な `unknown` 件数を数え、未知の状態が消えずにセルの `detail` に
      // 現れるようにする。
      const counts = {
        connected: 0,
        connecting: 0,
        disconnected: 0,
        unknown: 0,
      };
      for (const name of Object.keys(servers)) {
        const raw = getMCPServerStatus(name);
        switch (raw) {
          case MCPServerStatus.CONNECTED:
            counts.connected += 1;
            break;
          case MCPServerStatus.CONNECTING:
            counts.connecting += 1;
            break;
          case MCPServerStatus.DISCONNECTED:
            counts.disconnected += 1;
            break;
          default:
            counts.unknown += 1;
            break;
        }
      }
      const detail = { discoveryState: discovery, total, ...counts };

      if (total === 0) {
        return this.acpCell('mcp_discovery', {
          status: 'ok',
          detail,
          hint: 'No MCP servers configured.',
        });
      }
      if (counts.unknown > 0) {
        return this.acpCell('mcp_discovery', {
          status: 'warning',
          errorKind: 'protocol_error',
          error: `${counts.unknown}/${total} MCP server(s) in an unrecognized state.`,
          detail,
        });
      }
      if (counts.disconnected > 0 && discovery === 'completed') {
        return this.acpCell('mcp_discovery', {
          status: 'error',
          errorKind: 'protocol_error',
          error: `${counts.disconnected}/${total} MCP server(s) disconnected after discovery.`,
          detail,
        });
      }
      if (counts.connecting > 0 || discovery === 'in_progress') {
        // No `errorKind`: this is a normal transitional state (just-spawned
        // MCP servers haven't completed their handshake yet), not an
        // `init_timeout`. The latter would push SDK consumers to render
        // timeout-specific remediation ("increase init timeout") when the
        // correct user action is simply "wait or retry shortly". A real
        // timeout surfaces via `BridgeTimeoutError` from the bridge's
        // `withTimeout`, mapped through `mapDomainErrorToErrorKind`.
        // 日本語: `errorKind` は付けない。これは通常の過渡状態（起動直後の MCP サーバーがまだハンドシェイクを
        // 終えていない）であって `init_timeout` ではない。後者を付けると SDK 利用側がタイムアウト専用の対処
        // （「初期化タイムアウトを延ばす」）を表示してしまうが、正しい対処は「待つか少し後で再試行」。本当の
        // タイムアウトはブリッジの `withTimeout` から `BridgeTimeoutError` として現れ、
        // `mapDomainErrorToErrorKind` で対応付けられる。
        return this.acpCell('mcp_discovery', {
          status: 'warning',
          error: `${counts.connecting}/${total} MCP server(s) still connecting.`,
          detail,
        });
      }
      return this.acpCell('mcp_discovery', { status: 'ok', detail });
    } catch (err) {
      const errorKind = mapDomainErrorToErrorKind(err);
      return this.acpCell('mcp_discovery', {
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        ...(errorKind ? { errorKind } : {}),
      });
    }
  }

  private async buildSkillsPreflightCell(
    config: Config,
  ): Promise<ServePreflightCell> {
    // Whole body wrapped in try so a Config getter that throws
    // synchronously (mock-style or future Config refactor) doesn't escape
    // out of `buildAcpPreflightCells` and 500 the whole envelope.
    // 日本語: 本体全体を try で包む。Config のゲッターが同期的に throw しても（モック風の実装や将来の Config
    // リファクタ）、`buildAcpPreflightCells` の外へ漏れてエンベロープ全体を 500 エラーにしないため。
    try {
      const skillManager = config.getSkillManager();
      if (!skillManager) {
        return this.acpCell('skills', {
          status: 'disabled',
          // `disabled` here is the structural state — Config has no
          // SkillManager attached. That can mean the user opted out OR a
          // mis-config silently dropped the manager; preflight cannot
          // distinguish the two without settings introspection. Hint
          // surfaces the ambiguity so operators investigate when
          // unexpected.
          // 日本語: ここでの `disabled` は構造上の状態（Config に SkillManager が付いていない）。ユーザーが
          // 無効にした場合も、設定ミスで黙ってマネージャーが落ちた場合もあり得るが、事前チェックでは設定を
          // 調べない限り両者を区別できない。予期しない場合に運用者が調べられるよう、ヒントでその曖昧さを示す。
          hint: 'No SkillManager attached to Config; verify settings if you expected skills to load.',
          detail: { configured: false },
        });
      }
      const skills = await skillManager.listSkills();
      return this.acpCell('skills', {
        status: 'ok',
        detail: { count: skills.length },
      });
    } catch (err) {
      const errorKind = mapDomainErrorToErrorKind(err);
      return this.acpCell('skills', {
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        ...(errorKind ? { errorKind } : {}),
      });
    }
  }

  private buildProvidersPreflightCell(config: Config): ServePreflightCell {
    try {
      const models = config
        .getAllConfiguredModels()
        .filter((model) => !model.imageOnly);
      const authType = config.getAuthType?.();
      if (models.length === 0) {
        // `authType` set but zero models = the next `POST /session` will
        // fail. Report `error`, not `warning`: the daemon literally cannot
        // serve a prompt in this state.
        // 日本語: `authType` は設定済みなのにモデルが 0 個 = 次の `POST /session` は失敗する。`warning` ではなく
        // `error` を報告する。この状態のデーモンは文字どおりプロンプトを処理できない。
        return this.acpCell('providers', {
          status: authType ? 'error' : 'disabled',
          ...(authType ? { errorKind: 'auth_env_error' } : {}),
          ...(authType
            ? {
                error: `No model configured for authType ${String(authType)}.`,
              }
            : {}),
          detail: { count: 0, authType: authType ? String(authType) : null },
        });
      }
      const authTypes = new Set(models.map((m) => String(m.authType)));
      return this.acpCell('providers', {
        status: 'ok',
        detail: {
          count: models.length,
          providers: [...authTypes],
        },
      });
    } catch (err) {
      const errorKind = mapDomainErrorToErrorKind(err) ?? 'auth_env_error';
      return this.acpCell('providers', {
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        errorKind,
      });
    }
  }

  private buildToolRegistryPreflightCell(config: Config): ServePreflightCell {
    try {
      const registry = config.getToolRegistry();
      if (!registry) {
        return this.acpCell('tool_registry', {
          status: 'error',
          errorKind: 'protocol_error',
          error: 'Tool registry is not initialized.',
        });
      }
      const tools = registry.getAllTools();
      return this.acpCell('tool_registry', {
        status: 'ok',
        detail: { count: tools.length },
      });
    } catch (err) {
      const errorKind = mapDomainErrorToErrorKind(err) ?? 'protocol_error';
      return this.acpCell('tool_registry', {
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        errorKind,
      });
    }
  }

  private buildWorkspaceToolsStatus(config: Config): ServeWorkspaceToolsStatus {
    const workspaceCwd = this.safeWorkspaceCwd(config);
    try {
      const registry = config.getToolRegistry();
      if (!registry) {
        return {
          v: STATUS_SCHEMA_VERSION,
          workspaceCwd,
          initialized: true,
          acpChannelLive: true,
          tools: [],
          errors: [
            {
              kind: 'tools',
              status: 'error',
              errorKind: 'protocol_error',
              error: 'Tool registry is not initialized.',
            },
          ],
        };
      }

      const disabled = config.getDisabledTools();
      const tools: ServeWorkspaceToolStatus[] = registry
        .getAllToolNames()
        .flatMap((name) => {
          const tool = registry.getTool(name);
          if (tool && 'serverName' in tool) return [];
          return [
            {
              name,
              ...(tool
                ? {
                    displayName: tool.displayName,
                    description: tool.description,
                  }
                : {}),
              enabled: !disabled.has(name),
            },
          ];
        })
        .sort((left, right) => left.name.localeCompare(right.name));

      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd,
        initialized: true,
        acpChannelLive: true,
        tools,
      };
    } catch (err) {
      const errorKind = mapDomainErrorToErrorKind(err) ?? 'protocol_error';
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd,
        initialized: true,
        acpChannelLive: true,
        tools: [],
        errors: [
          {
            kind: 'tools',
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
            errorKind,
          },
        ],
      };
    }
  }

  private sessionOrThrow(sessionId: string): Session {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw RequestError.invalidParams(
        undefined,
        `Session not found for id: ${sessionId}`,
      );
    }
    return session;
  }

  private async refreshLiveSessionMemoryInstructions(
    logContext: string,
  ): Promise<void> {
    const sessions = [...this.sessions.values()];
    if (sessions.length === 0) {
      return;
    }
    await Promise.all(
      sessions.map((session) =>
        refreshMemoryInstruction(session.getConfig(), {
          logContext: `${logContext} session ${session.getId()}`,
        }),
      ),
    );
  }

  private async buildSessionContextStatus(
    sessionId: string,
  ): Promise<ServeSessionContextStatus> {
    const session = this.sessionOrThrow(sessionId);
    const config = session.getConfig();
    const recovery = await session.getRecoveryStatusForClient();
    const generatedUi = config.getBundledGeneratedUiStatus?.();
    return {
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      workspaceCwd: this.workspaceCwd(config),
      canAcceptBackgroundNotifications:
        config.getChatRecordingService() !== undefined,
      recovery,
      state: {
        _meta: {
          ...(generatedUi ? { generatedUi } : {}),
          authType: config.getAuthType(),
        },
        models: this.buildAvailableModels(config),
        modes: this.buildModesData(config),
        configOptions: this.buildConfigOptions(
          config,
          session.getDefaultReasoningConfig(),
        ),
      },
    };
  }

  private async buildSessionContextUsageStatus(
    sessionId: string,
    showDetails: boolean,
  ): Promise<ServeSessionContextUsageStatus> {
    const session = this.sessionOrThrow(sessionId);
    const config = session.getConfig();
    let usage;
    try {
      usage = await collectContextData(config, showDetails);
    } catch (err) {
      console.warn('[context-usage] collectContextData failed:', err);
      usage = {
        type: 'context_usage' as const,
        modelName: config.getModel() || 'unknown',
        totalTokens: 0,
        contextWindowSize: 0,
        breakdown: {
          systemPrompt: 0,
          builtinTools: 0,
          mcpTools: 0,
          instructionFiles: 0,
          memoryFiles: 0,
          skills: 0,
          messages: 0,
          freeSpace: 0,
          autocompactBuffer: 0,
        },
        builtinTools: [] as Array<{ name: string; tokens: number }>,
        mcpTools: [] as Array<{ name: string; tokens: number }>,
        instructionFiles: [] as Array<{ path: string; tokens: number }>,
        memoryFiles: [] as Array<{ path: string; tokens: number }>,
        skills: [] as Array<{
          name: string;
          tokens: number;
          loaded?: boolean;
          bodyTokens?: number;
        }>,
        isEstimated: true,
        showDetails,
      };
    }
    return {
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      workspaceCwd: this.workspaceCwd(config),
      workspaceRoot: this.sessionWorkspaceRoot(config),
      usage: {
        modelName: usage.modelName,
        totalTokens: usage.totalTokens,
        contextWindowSize: usage.contextWindowSize,
        breakdown: usage.breakdown,
        builtinTools: usage.builtinTools,
        mcpTools: usage.mcpTools,
        instructionFiles: usage.instructionFiles,
        memoryFiles: usage.memoryFiles,
        skills: usage.skills,
        isEstimated: usage.isEstimated,
        showDetails: usage.showDetails,
      },
      formattedText: formatContextUsageText(usage as HistoryItemContextUsage),
    };
  }

  private async buildSessionSupportedCommandsStatus(
    sessionId: string,
  ): Promise<ServeSessionSupportedCommandsStatus> {
    const session = this.sessionOrThrow(sessionId);
    const config = session.getConfig();
    const { availableCommands, availableSkills } =
      await session.buildAvailableCommandsSnapshot();
    const workflowsEnabled = this.canUseWorkflowControls(config);
    const savedWorkflows = workflowsEnabled
      ? (
          await listSavedWorkflows(config).catch((error: unknown) => {
            debugLogger.warn(
              'Saved workflow discovery failed while listing session commands:',
              error,
            );
            return [];
          })
        ).map(({ name, source }) => ({
          name,
          source,
        }))
      : [];
    return {
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      availableCommands:
        workflowsEnabled || !config.isWorkflowsEnabled()
          ? availableCommands
          : availableCommands.filter((command) => command.name !== 'workflows'),
      availableSkills: availableSkills ?? [],
      workflowsEnabled,
      workflowToolFeatures: {
        sourceRef: true,
        agentStepId: true,
        workflowStepId: true,
        runSavedArgs: true,
        runScript: true,
        nameOnly: config.isWorkflowNameOnly?.() === true,
        retryHistorical: true,
      },
      savedWorkflows,
    };
  }

  private canUseWorkflowControls(config: Config): boolean {
    return (
      config.isWorkflowsEnabled() &&
      !config.getBareMode() &&
      (!config.getFolderTrustFeature() || config.getFolderTrust())
    );
  }

  private async buildSessionTasksStatus(
    sessionId: string,
    includeWorkflows = false,
  ): Promise<ServeSessionTasksStatus> {
    const session = this.sessionOrThrow(sessionId);
    if (includeWorkflows) await this.recoverInterruptedWorkflows(session);
    return buildSessionTasksStatus(
      sessionId,
      session.getConfig(),
      Date.now(),
      includeWorkflows ? await session.refreshWorkflowHistory() : [],
      { includeWorkflows },
    );
  }

  private async recoverInterruptedWorkflows(session: Session): Promise<void> {
    if (this.workflowRecoveryCompleted.has(session)) return;
    const config = session.getConfig();
    const directory = config.storage.getWorkflowRunsDir();
    const recovery =
      this.workflowRecoveryInFlight.get(directory) ??
      claimInterruptedWorkflowRuns(config).finally(() => {
        this.workflowRecoveryInFlight.delete(directory);
      });
    this.workflowRecoveryInFlight.set(directory, recovery);
    try {
      await recovery;
      this.workflowRecoveryCompleted.add(session);
    } catch (error) {
      debugLogger.debug(`Claiming interrupted workflow runs failed: ${error}`);
    }
  }

  /**
   * On-demand detail for one shell task. Kept separate from the tasks list
   * because both parts cost more than a snapshot read: the output tail reads
   * the captured file, and the memory number spawns a platform process probe.
   * Only an open detail panel asks for it, and only while it is visible.
   *
   * 日本語
   * 1 つのシェルタスクの詳細をオンデマンドで返す。タスク一覧とは分けている。どちらの情報もスナップショットの
   * 読み取りより高くつくため（出力末尾は記録ファイルを読み、メモリ量はプラットフォーム依存のプロセス調査を
   * 起動する）。開いている詳細パネルだけが、表示されている間に限って要求する。
   */
  private async buildSessionTaskRuntimeStatus(
    sessionId: string,
    taskId: string,
  ): Promise<ServeSessionTaskRuntimeStatus> {
    const session = this.sessionOrThrow(sessionId);
    const entry = session.getConfig().getBackgroundShellRegistry().get(taskId);
    if (!entry) {
      return {
        v: STATUS_SCHEMA_VERSION,
        sessionId,
        taskId,
        runtime: null,
      };
    }

    const runtime: ServeSessionShellTaskRuntime = {};
    if (entry.status === 'running' && entry.pid !== undefined) {
      const memoryBytes = await sampleProcessTreeRssBytes(entry.pid);
      if (memoryBytes !== undefined) runtime.memoryBytes = memoryBytes;
    }

    try {
      const stat = await fs.lstat(entry.outputFile);
      if (stat.isFile()) {
        runtime.outputBytes = stat.size;
        runtime.outputModifiedAt = stat.mtimeMs;
      }
    } catch (error) {
      // A missing file is the normal state before the first write; anything
      // else is worth surfacing instead of pretending there is no output.
      // 日本語: ファイルが無いのは最初の書き込み前の正常な状態（ENOENT）。それ以外のエラーは、出力が無いふりを
      // せずに表面化させる価値がある。
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        runtime.outputError =
          error instanceof Error ? error.message : String(error);
      }
    }

    const tail = readBackgroundShellOutputTail(entry.outputFile);
    if (tail) {
      if ('error' in tail) {
        runtime.outputError ??= tail.error;
      } else {
        runtime.outputTail = tail.text;
        if (tail.truncated) runtime.outputTailTruncated = true;
      }
    }

    return {
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      taskId,
      runtime,
    };
  }

  private async buildSessionAgentsStatus(
    sessionId: string,
  ): Promise<ServeSessionAgentsStatus> {
    const session = this.sessionOrThrow(sessionId);
    const status = await buildSessionAgentsStatus(
      session.getConfig().getSessionId(),
      session.getConfig(),
    );
    return { ...status, sessionId };
  }

  private async buildSessionAgentTrace(
    sessionId: string,
    rootAgentId?: string,
  ): Promise<ServeSessionAgentTrace> {
    const session = this.sessionOrThrow(sessionId);
    const persistedSessionId = session.getConfig().getSessionId();
    const trace = await readAgentTrace(
      session.getConfig().storage.getProjectDir(),
      persistedSessionId,
      rootAgentId,
    );
    return { v: STATUS_SCHEMA_VERSION, sessionId, ...trace };
  }

  /**
   * Resolve one saved workflow for display. Fails closed to `workflow: null`
   * on every miss — unknown name, illegal name, unreadable file, or Workflow
   * controls unavailable — so the daemon never has to distinguish them and
   * cannot be used to probe the filesystem by name.
   *
   * 日本語
   * 保存済みワークフローを 1 つ、表示用に解決する。名前が未知・不正、ファイルが読めない、ワークフロー操作が
   * 使えない、のいずれでも安全側に倒して `workflow: null` を返す。デーモンはこれらを区別する必要が無く、
   * 名前を使ってファイルシステムを探る手段にもならない。
   */
  private async buildSessionSavedWorkflowStatus(
    sessionId: string,
    name: string,
  ): Promise<ServeSessionSavedWorkflowStatus> {
    const session = this.sessionOrThrow(sessionId);
    const config = session.getConfig();
    const envelope = (
      workflow: ServeSessionSavedWorkflowDetail | null,
    ): ServeSessionSavedWorkflowStatus => ({
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      name,
      workflow,
    });
    if (!this.canUseWorkflowControls(config)) return envelope(null);
    let resolved: Awaited<ReturnType<typeof resolveSavedWorkflowScript>>;
    try {
      resolved = await resolveSavedWorkflowScript(name, config);
    } catch {
      return envelope(null);
    }
    if (!resolved.source) return envelope(null);
    const { script } = resolved;
    let meta: ServeSessionSavedWorkflowDetail['meta'] = null;
    let metaError: string | undefined;
    try {
      meta = extractAndStripMeta(script).meta;
    } catch (error) {
      metaError = error instanceof Error ? error.message : String(error);
    }
    return envelope({
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      name: resolved.name,
      source: resolved.source,
      scriptPath: resolved.scriptPath,
      script,
      meta,
      ...(metaError !== undefined ? { metaError } : {}),
    });
  }

  private buildSessionLspStatus(sessionId: string): ServeSessionLspStatus {
    const session = this.sessionOrThrow(sessionId);
    const config = session.getConfig();
    const snapshot = config.getLspStatusSnapshot();
    return {
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      workspaceCwd: this.workspaceCwd(config),
      enabled: snapshot.enabled,
      configuredServers: snapshot.configuredServers,
      readyServers: snapshot.readyServers,
      failedServers: snapshot.failedServers,
      inProgressServers: snapshot.inProgressServers,
      notStartedServers: snapshot.notStartedServers,
      ...(snapshot.statusUnavailable ? { statusUnavailable: true } : {}),
      ...(snapshot.initializationError
        ? { initializationError: snapshot.initializationError }
        : {}),
      servers: snapshot.servers.map((server) => ({
        name: server.name,
        status: server.status,
        languages: server.languages,
        ...(server.transport ? { transport: server.transport } : {}),
        ...(server.command ? { command: server.command } : {}),
        ...(server.error ? { error: server.error } : {}),
      })),
    };
  }

  private buildSessionStatsStatus(sessionId: string): ServeSessionStatsStatus {
    const session = this.sessionOrThrow(sessionId);
    const config = session.getConfig();
    const metrics = uiTelemetryService.getMetricsForSession(sessionId);
    const now = Date.now();
    const createdAt = session.getCreatedAt();

    const models: ServeSessionStatsStatus['models'] = {};
    // Per-instance subagent token totals (keyed by unique invocation id), so
    // repeated calls of the same agent type stay distinguishable. Output as a
    // structured array with readable type/name labels from sourceMeta.
    // 日本語: サブエージェントのトークン合計を（一意な呼び出し ID をキーとして）インスタンスごとに集計し、同じ
    // 種類のエージェントを繰り返し呼んでも区別できるようにする。sourceMeta から読みやすい種類/名前のラベルを
    // 付けた構造化配列として出力する。
    for (const [name, rawMetrics] of Object.entries(metrics.models)) {
      const statsModel = metrics.statsModels?.[name];
      const m = statsModel ?? rawMetrics;
      const generation = statsModel?.generation;
      models[name] = {
        api: { ...m.api },
        tokens: { ...m.tokens },
        ...(generation
          ? {
              generation: {
                timedRequests: generation.timedRequests,
                totalTtftMs: generation.totalTtftMs,
                totalGenerationDurationMs: generation.totalGenerationDurationMs,
                totalThroughputOutputTokens:
                  generation.totalThroughputOutputTokens,
                totalTimedGenerationDurationMs:
                  generation.totalTimedGenerationDurationMs,
                totalOutputSpeedTokens: generation.totalOutputSpeedTokens,
                totalOutputSpeedDurationMs:
                  generation.totalOutputSpeedDurationMs,
              },
            }
          : {}),
        ...(statsModel?.timingSamples?.length
          ? {
              timingSamples: statsModel.timingSamples.map((sample) => ({
                ...sample,
              })),
            }
          : {}),
        ...(statsModel?.failures
          ? {
              failures: {
                byKind: { ...statsModel.failures.byKind },
                recent: statsModel.failures.recent.map((failure) => ({
                  ...failure,
                })),
              },
            }
          : {}),
      };
    }
    const sources: ServeSessionStatsStatus['sources'] = [];
    for (const [id, source] of Object.entries(metrics.sourceMetrics ?? {})) {
      const meta = metrics.sourceMeta?.[id];
      sources.push({
        id,
        type: meta?.type ?? '',
        name: meta?.name ?? id,
        tokens: { ...source.tokens },
      });
    }
    sources.sort(
      (a, b) => b.tokens.total - a.tokens.total || a.id.localeCompare(b.id),
    );

    const byName: ServeSessionStatsStatus['tools']['byName'] = {};
    for (const [name, t] of Object.entries(metrics.tools.byName)) {
      byName[name] = {
        count: t.count,
        success: t.success,
        fail: t.fail,
        durationMs: t.durationMs,
        decisions: {
          accept: t.decisions.accept,
          reject: t.decisions.reject,
          modify: t.decisions.modify,
          auto_accept: t.decisions.auto_accept,
        },
      };
    }

    const skillMetrics = metrics.skills ?? {
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      byName: {},
    };
    const skillsByName: ServeSessionStatsStatus['skills']['byName'] = {};
    for (const [name, skill] of Object.entries(skillMetrics.byName)) {
      Object.defineProperty(skillsByName, name, {
        value: {
          count: skill.count,
          success: skill.success,
          fail: skill.fail,
        },
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }

    return {
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      workspaceCwd: this.workspaceCwd(config),
      sessionStartTimeMs: createdAt,
      durationMs: now - createdAt,
      promptCount: session.getTurnCount(),
      models,
      sources,
      tools: {
        totalCalls: metrics.tools.totalCalls,
        totalSuccess: metrics.tools.totalSuccess,
        totalFail: metrics.tools.totalFail,
        totalDurationMs: metrics.tools.totalDurationMs,
        byName,
      },
      files: {
        totalLinesAdded: metrics.files.totalLinesAdded,
        totalLinesRemoved: metrics.files.totalLinesRemoved,
      },
      skills: {
        totalCalls: skillMetrics.totalCalls,
        totalSuccess: skillMetrics.totalSuccess,
        totalFail: skillMetrics.totalFail,
        byName: skillsByName,
      },
    };
  }

  private serializeHookConfig(config: HookConfig): ServeHookConfig {
    switch (config.type) {
      case 'command':
        return {
          type: 'command',
          command: config.command,
          ...(config.name !== undefined ? { name: config.name } : {}),
          ...(config.description !== undefined
            ? { description: config.description }
            : {}),
          ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
          ...(config.env ? { env: config.env } : {}),
          ...(config.async !== undefined ? { async: config.async } : {}),
          ...(config.shell ? { shell: config.shell } : {}),
          ...(config.statusMessage !== undefined
            ? { statusMessage: config.statusMessage }
            : {}),
        };
      case 'http':
        return {
          type: 'http',
          url: config.url,
          ...(config.name !== undefined ? { name: config.name } : {}),
          ...(config.description !== undefined
            ? { description: config.description }
            : {}),
          ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
          ...(config.headers ? { headers: config.headers } : {}),
          ...(config.allowedEnvVars
            ? { allowedEnvVars: config.allowedEnvVars }
            : {}),
          ...(config.if !== undefined ? { if: config.if } : {}),
          ...(config.statusMessage !== undefined
            ? { statusMessage: config.statusMessage }
            : {}),
          ...(config.once !== undefined ? { once: config.once } : {}),
        };
      case 'function':
        return {
          type: 'function',
          ...(config.id !== undefined ? { id: config.id } : {}),
          ...(config.name !== undefined ? { name: config.name } : {}),
          ...(config.description !== undefined
            ? { description: config.description }
            : {}),
          ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
          ...(config.errorMessage !== undefined
            ? { errorMessage: config.errorMessage }
            : {}),
          ...(config.statusMessage !== undefined
            ? { statusMessage: config.statusMessage }
            : {}),
        };
      case 'prompt':
        return {
          type: 'prompt',
          prompt: config.prompt,
          ...(config.name !== undefined ? { name: config.name } : {}),
          ...(config.description !== undefined
            ? { description: config.description }
            : {}),
          ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
          ...(config.model ? { model: config.model } : {}),
          ...(config.statusMessage !== undefined
            ? { statusMessage: config.statusMessage }
            : {}),
        };
      default:
        return { type: (config as { type: string }).type };
    }
  }

  private buildWorkspaceHooksStatus(config: Config): ServeWorkspaceHooksStatus {
    try {
      const workspaceCwd = this.workspaceCwd(config);
      const listing = buildHooksListing(config);
      // The workspace view lists the registry only; session hooks have their
      // own per-session status method. Entries a subagent attached while it
      // runs sit in the registry too, but they are not workspace
      // configuration.
      // 日本語: ワークスペースの表示ではレジストリだけを列挙する。セッションのフックにはセッション単位の状態
      // メソッドが別にある。サブエージェントが実行中に付けたエントリもレジストリにあるが、それらは
      // ワークスペースの設定ではない。
      const hooks: ServeHookEntry[] = listing.rows
        .filter(
          (row) => row.origin === 'registry' && row.agentScope === undefined,
        )
        .map(
          (row): ServeHookEntry => ({
            kind: 'hook',
            eventName: row.eventName,
            config: this.serializeHookConfig(row.config),
            source: row.source as ServeHookSource,
            ...(row.matcher ? { matcher: row.matcher } : {}),
            ...(row.sequential !== undefined
              ? { sequential: row.sequential }
              : {}),
            enabled: row.enabled,
            ...(row.disabledReason
              ? { disabledReason: row.disabledReason }
              : {}),
          }),
        );
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd,
        initialized: true,
        disabled: listing.allDisabled,
        hooks,
        events: IDLE_HOOK_EVENTS,
        ...this.projectHooksApprovalCell(),
      };
    } catch (error) {
      let disabled = false;
      try {
        disabled = config.getDisableAllHooks();
      } catch {
        // config may be in a broken state; fall back to false
        // 日本語: config が壊れた状態の可能性がある。false にフォールバックする
      }
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd: this.safeWorkspaceCwd(config),
        initialized: false,
        disabled,
        hooks: [],
        events: IDLE_HOOK_EVENTS,
        errors: [this.errorCell('hooks', error)],
      };
    }
  }

  /**
   * The pending project-hooks decision for daemon clients. Reads the stored
   * decision fresh so a cold ACP child (or one whose in-memory flag predates
   * a decision made elsewhere) reports the same truth the gate will apply.
   * Falls back to the raw workspace block when the trust gate withheld the
   * whole workspace scope; approving there does not bypass folder trust.
   *
   * 日本語
   * デーモンのクライアント向けに、保留中のプロジェクトフック承認の判断状態を返す。保存された判断を毎回
   * 読み直すので、起動直後の ACP 子プロセス（あるいはメモリ上のフラグが他所でなされた判断より古いもの）も、
   * ゲートが実際に適用するのと同じ事実を報告する。信頼ゲートがワークスペーススコープ全体を差し止めている
   * 場合は生のワークスペースのブロックにフォールバックする。そこで承認してもフォルダ信頼は迂回しない。
   * 【補足】プロジェクトフック = ワークスペースの .qwen/settings.json に書かれたフック。任意コマンドを実行
   * できるため、ユーザーの明示的な承認があるまで実行しない。
   */
  private projectHooksApprovalCell(): {
    pendingApproval?: boolean;
    pendingApprovalHooks?: string[];
    pendingApprovalHash?: string;
  } {
    try {
      // The prompt exists for hooks the gate actually withholds. A block
      // the execution accessor serves (stored approval, or explicit folder
      // trust) must not render a card claiming it stays disabled — and a
      // "keep disabled" click there would stop hooks that are running.
      // 日本語: 承認プロンプトは、ゲートが実際に差し止めているフックのためにある。実行用アクセサが提供している
      // ブロック（保存済みの承認、または明示的なフォルダ信頼）について「無効のまま」と主張するカードを出しては
      // ならず、そこで「無効のままにする」を押すと実行中のフックを止めてしまう。
      if (
        this.config.isExplicitlyTrustedFolder() ||
        this.config.getProjectHooks() !== undefined
      ) {
        return {};
      }
      const approval =
        getProjectHooksForApproval(this.settings) ??
        getProjectHooksForApprovalFromRawWorkspace(this.settings);
      if (!approval || getProjectHooksApprovalState(approval) !== 'pending') {
        return {};
      }
      return {
        pendingApproval: true,
        pendingApprovalHooks: summarizeProjectHooks(
          approval.resolved,
          approval.hooks,
        ),
        pendingApprovalHash: hashProjectHooks(approval),
      };
    } catch {
      // A settings read failure must not take the whole status cell down.
      // 日本語: 設定の読み取り失敗で状態セル全体を落としてはならない。
      return {};
    }
  }

  private buildSessionHooksStatus(sessionId: string): ServeSessionHooksStatus {
    const session = this.sessionOrThrow(sessionId);
    const config = session.getConfig();
    try {
      const workspaceCwd = this.workspaceCwd(config);
      const disabled = config.getDisableAllHooks();
      const hookSystem = config.getHookSystem();
      if (!hookSystem) {
        return {
          v: STATUS_SCHEMA_VERSION,
          sessionId,
          workspaceCwd,
          disabled,
          hooks: [],
        };
      }
      const sessionHooks = hookSystem
        .getSessionHooksManager()
        .getAllSessionHooks(sessionId);
      const hooks: ServeHookEntry[] = sessionHooks.map(
        (entry): ServeHookEntry => ({
          kind: 'hook',
          eventName: entry.eventName,
          config: this.serializeHookConfig(entry.config),
          source: 'session',
          ...(entry.matcher ? { matcher: entry.matcher } : {}),
          ...(entry.sequential !== undefined
            ? { sequential: entry.sequential }
            : {}),
          enabled: true,
          hookId: entry.hookId,
          ...(entry.skillRoot ? { skillRoot: entry.skillRoot } : {}),
        }),
      );
      return {
        v: STATUS_SCHEMA_VERSION,
        sessionId,
        workspaceCwd,
        disabled,
        hooks,
      };
    } catch (error) {
      let disabled = false;
      try {
        disabled = config.getDisableAllHooks();
      } catch {
        // config may be in a broken state; fall back to false
        // 日本語: config が壊れた状態の可能性がある。false にフォールバックする
      }
      return {
        v: STATUS_SCHEMA_VERSION,
        sessionId,
        workspaceCwd: this.safeWorkspaceCwd(config),
        disabled,
        hooks: [],
        errors: [this.errorCell('session_hooks', error)],
      };
    }
  }

  private buildWorkspaceExtensionsStatus(
    config: Config,
  ): ServeWorkspaceExtensionsStatus {
    try {
      const workspaceCwd = this.workspaceCwd(config);
      const extensions = config.getExtensions();
      const entries: ServeExtensionEntry[] = extensions.map(
        (ext): ServeExtensionEntry => {
          const capabilities: ServeExtensionCapabilities = {
            mcpServerCount: ext.mcpServers
              ? Object.keys(ext.mcpServers).length
              : 0,
            skillCount: ext.skills?.length ?? 0,
            agentCount: ext.agents?.length ?? 0,
            hookCount: ext.hooks
              ? Object.values(ext.hooks).reduce(
                  (sum, defs) => sum + (defs?.length ?? 0),
                  0,
                )
              : 0,
            commandCount: ext.commands?.length ?? 0,
            contextFileCount: ext.contextFiles.length,
            channelCount: ext.channels ? Object.keys(ext.channels).length : 0,
            hasSettings: (ext.settings?.length ?? 0) > 0,
          };
          return {
            kind: 'extension',
            id: ext.id,
            name: ext.name,
            displayName: ext.displayName,
            ...(ext.config.description
              ? { description: ext.config.description }
              : {}),
            version: ext.version,
            isActive: ext.isActive,
            path: ext.path,
            ...(ext.installMetadata?.source
              ? { source: redactUrlCredentials(ext.installMetadata.source) }
              : {}),
            ...(ext.installMetadata?.type
              ? { installType: ext.installMetadata.type }
              : {}),
            ...(ext.installMetadata?.originSource
              ? { originSource: ext.installMetadata.originSource }
              : {}),
            ...(ext.installMetadata?.ref
              ? { ref: ext.installMetadata.ref }
              : {}),
            ...(ext.installMetadata?.autoUpdate !== undefined
              ? { autoUpdate: ext.installMetadata.autoUpdate }
              : {}),
            capabilities,
            updateState: ext.installMetadata ? 'unknown' : 'not updatable',
            details: {
              mcpServers: ext.mcpServers ? Object.keys(ext.mcpServers) : [],
              commands: ext.commands ?? [],
              skills: ext.skills?.map((skill) => skill.name) ?? [],
              agents: ext.agents?.map((agent) => agent.name) ?? [],
              contextFiles: ext.contextFiles,
              settings:
                ext.resolvedSettings?.map((setting) => setting.name) ?? [],
            },
          };
        },
      );
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd,
        initialized: true,
        extensions: entries,
      };
    } catch (error) {
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd: this.safeWorkspaceCwd(config),
        initialized: false,
        extensions: [],
        errors: [this.errorCell('extensions', error)],
      };
    }
  }

  private runInSessionContext<T>(session: Session, fn: () => T): T {
    // Use the Config's session id spelling (not the lowercased lookup form
    // stored on the Session object) so the context matches the binding in
    // Session.ts and the debug log filename on disk.
    // 日本語: Session オブジェクトに保存された小文字化済みの検索用表記ではなく、Config のセッション ID 表記を
    // 使う。こうするとコンテキストが Session.ts での紐付けやディスク上のデバッグログのファイル名と一致する。
    // 【補足】sessionIdContext は AsyncLocalStorage 系の仕組みで、fn 内の非同期処理全体に「現在のセッション ID」を
    // 暗黙に伝播させる（Java の ThreadLocal に近いが、async/await をまたいで引き継がれる）。
    return sessionIdContext.run(session.getConfig().getSessionId(), fn);
  }

  private isSessionScopedExtMethod(method: string): boolean {
    return (
      method === PROMPT_CANCEL_METHOD ||
      method === MID_TURN_SEND_NOW_METHOD ||
      method === TODO_STOP_GUARD_QUEUE_RELEASE_METHOD ||
      method.startsWith('qwen/control/session/') ||
      method.startsWith('qwen/status/session/') ||
      method.startsWith('qwen/session/') ||
      method === 'deleteSession' ||
      method === 'renameSession' ||
      method === 'rewindSession' ||
      method === 'restoreSessionHistory'
    );
  }

  // 【補足】ACP の拡張メソッド（ext method）の入口。`qwen/...` 系の独自 RPC（設定・権限・MCP・ワークフロー・ゴール・
  // 状態取得など）はすべてここに届く。sessionId を正規化し、信頼された親専用の操作を検査した上で、セッション単位の
  // メソッドなら sessionIdContext（AsyncLocalStorage）にセッション ID を載せて extMethodInternal() の巨大な
  // switch 文へ振り分ける。
  async extMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    try {
      const rawSessionId = params['sessionId'];
      const normalizedParams =
        typeof rawSessionId === 'string'
          ? {
              ...params,
              sessionId: normalizeSessionIdForLookup(rawSessionId),
            }
          : params;
      if (
        (method === SERVE_CONTROL_EXT_METHODS.sessionBackgroundNotification ||
          method === SERVE_CONTROL_EXT_METHODS.sessionExternalRecord) &&
        this.privateParentState !== 'trusted'
      ) {
        throw RequestError.invalidParams(
          undefined,
          'This operation requires a trusted private ACP parent',
        );
      }
      const sessionId = normalizedParams['sessionId'];
      const session =
        typeof sessionId === 'string' && sessionId.length > 0
          ? this.sessions.get(sessionId)
          : undefined;
      if (
        typeof sessionId === 'string' &&
        sessionId.length > 0 &&
        this.isSessionScopedExtMethod(method) &&
        (session !== undefined || SESSION_ID_RE.test(sessionId))
      ) {
        return await sessionIdContext.run(
          session?.getConfig().getSessionId() ?? sessionId,
          () => this.extMethodInternal(method, normalizedParams),
        );
      }

      return await this.extMethodInternal(method, normalizedParams);
    } catch (error) {
      if (
        method === GENERATED_UI_STATE_GET_METHOD ||
        method === GENERATED_UI_STATE_SET_METHOD
      ) {
        if (!(error instanceof GeneratedUiStateError)) {
          debugLogger.error(
            '[ACP] Generated UI state ext-method error:',
            error,
          );
        }
        return {
          stateError:
            error instanceof GeneratedUiStateError
              ? { code: error.code, message: error.message }
              : {
                  code: 'state_unavailable',
                  message: 'View state operation failed',
                },
        };
      }
      if (
        [
          'qwen/session/sources/list',
          'qwen/session/sources/upsert',
          'qwen/session/sources/remove',
          'qwen/session/sources/copy',
        ].includes(method)
      ) {
        if (!(error instanceof SessionSourceError)) {
          debugLogger.error('[ACP] Session source ext-method error:', error);
        }
        return {
          sourceError:
            error instanceof SessionSourceError
              ? { code: error.code, message: error.message }
              : {
                  code: 'source_persistence_unavailable',
                  message: 'Session source operation failed',
                },
        };
      }
      const writerError = getSessionWriterError(error);
      if (writerError) {
        throw new RequestError(writerError.rpcCode, writerError.message, {
          errorKind: writerError.errorKind,
        });
      }
      throw error;
    }
  }

  // 【補足】extMethod() から呼ばれる実処理。`method`（`qwen/...` 等のメソッド名）ごとの巨大な switch で各ハンドラに
  // 振り分け、結果をプレーンなオブジェクト（JSON-RPC の result）として返す。未知のメソッドや不正なパラメータは
  // RequestError（JSON-RPC エラー）として投げる。
  private async extMethodInternal(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const sessionId = params['sessionId'];
    const sessionConfig =
      typeof sessionId === 'string'
        ? this.sessions.get(sessionId)?.getConfig()
        : undefined;
    const guardedMethod =
      method === SERVE_CONTROL_EXT_METHODS.sessionGenerationStart &&
      params['purpose'] === 'btw'
        ? SERVE_CONTROL_EXT_METHODS.sessionBtw
        : method;
    if (
      (this.config.getExecutionEnvironment?.() ||
        sessionConfig?.getExecutionEnvironment?.()) &&
      !isSshWorkspaceExtMethodAllowed(guardedMethod)
    ) {
      throw RequestError.invalidParams(
        { errorKind: 'unsupported_operation' },
        'This operation is unavailable for SSH workspaces.',
      );
    }
    const requestedCwd =
      typeof params['cwd'] === 'string' ? params['cwd'] : undefined;
    const cwd = requestedCwd || process.cwd();
    const UUID_V4_RE =
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    switch (method) {
      case TURN_SKILL_LEASE_METHOD: {
        const key = params['key'];
        if (
          this.privateParentState !== 'trusted' ||
          typeof key !== 'string' ||
          !UUID_V4_RE.test(key) ||
          typeof sessionId !== 'string' ||
          !sessionConfig
        )
          throw RequestError.invalidParams(
            undefined,
            'Invalid turn skill reservation',
          );
        if (params['action'] === 'release') {
          await this.turnSkillLeases.releaseQueued(sessionId, key);
        } else if (params['action'] === 'prepare') {
          const session = this.sessions.get(sessionId)!;
          if (!session.collectActiveWorkHolds().length)
            await this.turnSkillLeases.collect(sessionId);
          const expectedDigest = params['expectedDigest'];
          if (
            expectedDigest !== undefined &&
            (typeof expectedDigest !== 'string' ||
              !/^[a-f0-9]{64}$/.test(expectedDigest))
          )
            throw RequestError.invalidParams(
              undefined,
              'Invalid expected skill digest',
            );
          const expectedGeneration = params['expectedExtensionGeneration'];
          if (
            expectedGeneration !== undefined &&
            (typeof expectedGeneration !== 'number' ||
              !Number.isSafeInteger(expectedGeneration) ||
              expectedGeneration < 0)
          ) {
            throw RequestError.invalidParams(
              undefined,
              'Invalid expected extension generation',
            );
          }
          let unavailable = false;
          let unsupportedComponent = false;
          let sessionSkillEffectsCompatible: boolean | undefined;
          try {
            const digest = await this.turnSkillLeases.prepare(
              sessionId,
              key,
              async () => {
                let releaseExtensions: (() => Promise<void>) | undefined;
                if (typeof expectedGeneration === 'number') {
                  try {
                    releaseExtensions = await sessionConfig
                      .getExtensionManager()
                      .acquireTurnExtensionLease(expectedGeneration);
                  } catch (error) {
                    unavailable = true;
                    unsupportedComponent =
                      error instanceof UnsupportedTurnExtensionComponentError;
                    throw error;
                  }
                }
                try {
                  const manager = sessionConfig.getSkillManager();
                  if (!manager) throw new Error('Skill manager unavailable');
                  const skills = await manager.listSkills({ force: true });
                  if (manager.hasDiscoveryReadErrors())
                    throw new Error('Skill discovery incomplete');
                  const enabled = skills.filter(
                    (skill) =>
                      skill.level !== 'bundled' &&
                      sessionConfig.isSkillEnabled(skill),
                  );
                  const lease = await prepareTurnSkillSnapshot(enabled, {
                    baseDirectory: sessionConfig.storage.getProjectTempDir(),
                    skillManager: manager,
                    expectedDigest,
                  });
                  // Check the material actually reserved by this admission. Trust
                  // can change while a turn waits for permission.
                  // 日本語: この受け入れ処理で実際に予約した内容を確認する。ターンが権限待ちの間に信頼状態が
                  // 変わり得るため。
                  sessionSkillEffectsCompatible = lease.snapshot.skills.every(
                    (skill) =>
                      !skill.allowedTools?.length &&
                      !Object.keys(skill.hooks ?? {}).length,
                  );
                  if (!releaseExtensions) return lease;
                  const releaseStore = releaseExtensions;
                  return {
                    snapshot: lease.snapshot,
                    dispose: async () => {
                      try {
                        await lease.dispose();
                      } finally {
                        await releaseStore();
                      }
                    },
                  };
                } catch (error) {
                  await releaseExtensions?.();
                  throw error;
                }
              },
            );
            return {
              digest,
              extensionGeneration: expectedGeneration,
              sessionSkillEffectsCompatible,
            };
          } catch (error) {
            if (unavailable)
              return unsupportedComponent
                ? { unsupportedExtensionComponent: true }
                : {};
            throw error;
          }
        } else
          throw RequestError.invalidParams(
            undefined,
            'Invalid turn skill reservation action',
          );
        return {};
      }
      case SERVE_STATUS_EXT_METHODS.channelPing: {
        const nonce = params['nonce'];
        if (
          params['v'] !== CHANNEL_LIVENESS_VERSION ||
          typeof nonce !== 'number' ||
          !Number.isSafeInteger(nonce) ||
          nonce < 0
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid channel liveness ping',
          );
        }
        return { v: CHANNEL_LIVENESS_VERSION, nonce };
      }
      case PROMPT_CANCEL_METHOD: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const session = this.sessions.get(sessionId);
        if (!session) {
          throw RequestError.invalidParams(
            undefined,
            `Session not found for id: ${sessionId}`,
          );
        }
        const targetedCalls = new Set(
          this.activePromptCalls.get(sessionId) ?? [],
        );
        if (targetedCalls.size === 0) {
          return { cancelled: false };
        }
        const abortReason = getPromptCancelAbortReason(params['_meta']);
        targetedCalls.forEach((call) =>
          session.cancelPromptAdmission(call.controller, abortReason),
        );
        await Promise.all(Array.from(targetedCalls, (call) => call.settled));
        return { cancelled: true };
      }
      case MID_TURN_SEND_NOW_METHOD: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        this.sessions.get(sessionId)?.sendMidTurnInputNow();
        return {};
      }
      case TODO_STOP_GUARD_QUEUE_RELEASE_METHOD: {
        const sessionId = params['sessionId'];
        const promptId = params['promptId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        if (typeof promptId !== 'string' || promptId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing promptId',
          );
        }
        const session = this.sessions.get(sessionId);
        if (!session) {
          throw RequestError.invalidParams(
            undefined,
            `Session not found for id: ${sessionId}`,
          );
        }
        return {
          released: session.releaseTodoStopGuardQueuedPromptWait(promptId),
        };
      }
      case 'qwen/providers/list': {
        return {
          providers: ALL_PROVIDERS.map((provider) =>
            serializeProviderConfig(provider, this.settings),
          ),
        };
      }
      case 'qwen/providers/connect': {
        const providerId = readRequiredString(
          params['providerId'],
          'providerId',
        );
        const providerConfig = findProviderById(providerId);
        if (!providerConfig) {
          throw RequestError.invalidParams(
            undefined,
            `Unknown provider: ${providerId}`,
          );
        }

        const inputs = readProviderSetupInputs(
          providerConfig,
          params,
          (protocol, baseUrl, modelIds) =>
            resolveExistingProviderApiKey(
              providerConfig,
              this.settings,
              protocol,
              baseUrl,
              modelIds,
            ),
        );
        const persistScope = readProviderConnectScope(params['scope']);
        const plan = buildInstallPlan(
          providerConfig,
          inputs,
          getModelsForProviderProtocol(
            this.settings.merged.modelProviders,
            inputs.protocol ?? providerConfig.protocol,
            this.settings.merged.providerProtocol,
          ),
          {
            authType: this.settings.merged.security?.auth?.selectedType,
            id: this.settings.merged.model?.name,
            baseUrl: this.settings.merged.model?.baseUrl,
          },
        );
        const adapter = createLoadedSettingsAdapter(
          this.settings,
          persistScope,
        );
        await applyProviderInstallPlan(plan, {
          settings: adapter,
          reloadModelProviders: (modelProviders) =>
            this.config.reloadModelProvidersConfig(modelProviders),
          syncAuthState: (authType, modelId, baseUrl) =>
            this.config.syncModelSelection(authType, modelId, baseUrl),
          refreshAuth: (authType) =>
            this.refreshAuthWithPersistedReasoning(
              this.config,
              this.settings,
              authType,
            ),
        });
        const effectiveModelId =
          (adapter.getValue('model.name') as string | undefined) ??
          plan.modelSelection?.modelId;
        const effectiveBaseUrl =
          (adapter.getValue('model.baseUrl') as string | undefined) ??
          plan.modelSelection?.baseUrl;
        return {
          success: true,
          providerId: providerConfig.id,
          providerLabel: providerConfig.label,
          authType: plan.authType,
          ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
          ...(effectiveBaseUrl ? { baseUrl: effectiveBaseUrl } : {}),
        };
      }
      case 'qwen/skills/install': {
        return installManagedSkill(this.config, params);
      }
      case 'qwen/skills/delete': {
        return deleteManagedSkill(this.config, params);
      }
      case 'qwen/skills/setEnabled': {
        return setManagedSkillEnabled(this.config, params, requestedCwd);
      }
      case 'qwen/settings/getMemory': {
        const settingsCwd = this.settingsCwdFor(requestedCwd, params);
        const settings = this.loadRequestSettings(settingsCwd);
        this.adoptRequestSettings(settings, settingsCwd);
        return {
          settings: normalizeQwenMemorySettings(settings.merged.memory),
        };
      }
      case 'qwen/settings/setMemory': {
        const updates = toRecord(params['updates']);
        // Mutate a freshly loaded settings object and adopt it, mirroring the
        // other settings mutation handlers, instead of writing through the
        // possibly-stale cached `this.settings` and reading it back.
        // 日本語: 古いかもしれないキャッシュ `this.settings` 経由で書いて読み戻すのではなく、新たに読み込んだ
        // 設定オブジェクトを変更して採用する（他の設定変更ハンドラと同じ方式）。
        const settingsCwd = this.settingsCwdFor(requestedCwd, params);
        const settings = this.loadRequestSettings(settingsCwd);
        for (const key of QWEN_MEMORY_SETTING_KEYS) {
          if (updates[key] === undefined) continue;
          if (typeof updates[key] !== 'boolean') {
            throw RequestError.invalidParams(
              undefined,
              `Invalid memory setting '${key}': expected boolean`,
            );
          }
          settings.setValue(SettingScope.User, `memory.${key}`, updates[key]);
        }
        this.adoptRequestSettings(settings, settingsCwd);
        return {
          settings: normalizeQwenMemorySettings(settings.merged.memory),
        };
      }
      case 'qwen/settings/getPath': {
        return { path: this.settings.user.path };
      }
      case 'qwen/settings/getMemoryPaths': {
        const settingsCwd = this.settingsCwdFor(requestedCwd, params);
        const sessionConfig =
          !requestedCwd && typeof params['sessionId'] === 'string'
            ? this.sessions.get(params['sessionId'])?.getConfig()
            : undefined;
        const memoryConfig =
          sessionConfig ??
          (this.isTrustedManagedParent() &&
          process.env[QWEN_CODE_SERVE_ENV] === '1'
            ? this.config
            : undefined);
        const projectRoot =
          !this.isTrustedManagedParent() &&
          typeof params['projectRoot'] === 'string'
            ? params['projectRoot']
            : settingsCwd;
        return {
          paths: await this.runWithPinnedRuntimeBaseDirForRequest(
            settingsCwd,
            () =>
              resolveQwenMemoryPaths({
                cwd: settingsCwd,
                autoMemoryDir:
                  memoryConfig?.getProjectAutoMemoryRoot?.() ??
                  getAutoMemoryRoot(
                    memoryConfig?.getProjectRoot() ?? projectRoot,
                  ),
              }),
          ),
        };
      }
      case SERVE_STATUS_EXT_METHODS.workspaceMcp:
        return (await this.buildManagedWorkspaceMcpStatus()) as unknown as Record<
          string,
          unknown
        >;
      case SERVE_STATUS_EXT_METHODS.workspaceMcpTools: {
        const serverName = params['serverName'];
        if (typeof serverName !== 'string' || serverName.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing serverName',
          );
        }
        return this.buildWorkspaceMcpToolsStatus(
          this.getWorkspaceMcpConfig(serverName),
          serverName,
        ) as unknown as Record<string, unknown>;
      }
      case SERVE_STATUS_EXT_METHODS.workspaceMcpResources: {
        const serverName = params['serverName'];
        if (typeof serverName !== 'string' || serverName.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing serverName',
          );
        }
        return this.buildWorkspaceMcpResourcesStatus(
          this.getWorkspaceMcpConfig(serverName),
          serverName,
        ) as unknown as Record<string, unknown>;
      }
      case SERVE_STATUS_EXT_METHODS.workspaceSkills:
        return (await this.buildWorkspaceSkillsStatus(
          this.config,
          this.workspaceSettings,
        )) as unknown as Record<string, unknown>;
      case SERVE_STATUS_EXT_METHODS.workspaceTools:
        return this.buildWorkspaceToolsStatus(this.config) as unknown as Record<
          string,
          unknown
        >;
      case SERVE_STATUS_EXT_METHODS.workspaceProviders:
        return this.buildWorkspaceProvidersStatus(
          this.config,
        ) as unknown as Record<string, unknown>;
      case SERVE_STATUS_EXT_METHODS.workspacePreflight:
        return (await this.buildAcpPreflightCells(
          this.config,
        )) as unknown as Record<string, unknown>;
      case SERVE_STATUS_EXT_METHODS.workspaceResource: {
        // Process-wide rss/cpu of this ACP child, for the Daemon Status
        // child-resource chart. cpuPercent is a delta since the previous poll
        // (mirrors the daemon's own self-sampler), normalized by core count and
        // clamped to [0,100].
        // 日本語: デーモン状態画面の子プロセス資源グラフ用の、この ACP 子プロセス全体の rss/cpu。cpuPercent は
        // 前回ポーリングからの差分（デーモン自身の自己サンプラーと同じ）で、コア数で正規化し [0,100] に丸める。
        const now = Date.now();
        let cpu: NodeJS.CpuUsage | null = null;
        try {
          cpu = process.cpuUsage();
        } catch {
          /* keep prev baseline on failure → this window reads 0, and the next
             successful poll still measures a correct delta window */
          // 日本語: 失敗時は前回の基準値を保つ → この区間は 0 となり、次に成功したポーリングでも正しい差分区間を測れる
        }
        // Shared delta math: returns 0 when either sample is null (init-time or
        // read failure) or the window is non-positive, so no phantom spike.
        // 日本語: 共通の差分計算。どちらかのサンプルが null（初期化時または読み取り失敗）か、区間が正でなければ
        // 0 を返すので、見せかけの急上昇（phantom spike）は生じない。
        const cpuPercent = computeCpuPercent(
          this.prevChildCpu,
          cpu,
          now - this.prevChildCpuAt,
          this.childCpuCoreCount,
        );
        // Advance the baseline ONLY on a successful read (this also seeds it
        // after an init-time null). Advancing prevAt after a throw would pair a
        // full since-last-success cpuUs with a short since-last-failure
        // elapsedMs on the next poll → a ~2x phantom spike.
        // 日本語: 基準値は読み取りに成功したときだけ進める（初期化時に null だった場合の初期値設定も兼ねる）。
        // throw の後に prevAt を進めると、次回のポーリングで「前回成功以降の cpuUs 全量」と「前回失敗以降の短い
        // elapsedMs」が組み合わさり、約 2 倍の見せかけの急上昇になる。
        if (cpu) {
          this.prevChildCpu = cpu;
          this.prevChildCpuAt = now;
        }
        // Guard memoryUsage too (same restricted-container risk as cpuUsage): on
        // failure report 0 rss but keep the already-computed cpuPercent rather
        // than throwing the whole handler.
        // 日本語: memoryUsage も保護する（cpuUsage と同じく制限付きコンテナで失敗し得る）。失敗時はハンドラ全体を
        // throw させず、rss を 0 と報告し、計算済みの cpuPercent は保つ。
        let rssBytes = 0;
        try {
          rssBytes = process.memoryUsage().rss;
        } catch {
          /* restricted container — report 0 rss */
          // 日本語: 制限付きコンテナ — rss は 0 と報告する
        }
        // Spread rather than always-present fields: a child without the probe
        // (no daemon marker) omits them entirely, so the daemon can tell "not
        // measured" from a measured zero. Reporting 0 here would read as "this
        // child needs no heap", which is the one wrong answer. The probe
        // itself returns undefined until its first successful read, so a child
        // whose every V8 call throws (restricted container) omits heap the
        // same way instead of publishing a zeroed, coverage-complete report.
        // 日本語: 常に存在するフィールドではなくスプレッド構文で付ける。プローブの無い子プロセス（デーモンの印が
        // 無い）はこれらを完全に省くので、デーモンは「未計測」と「計測して 0」を区別できる。ここで 0 を報告すると
        // 「この子プロセスはヒープを必要としない」と読まれ、それこそが唯一の誤答になる。プローブ自体も最初の読み取りに
        // 成功するまで undefined を返すので、V8 の呼び出しがすべて throw する子プロセス（制限付きコンテナ）も、
        // ゼロ埋めの「網羅済み」報告を出さず同じようにヒープ情報を省く。
        const childHeap = this.childHeapProbe?.snapshot();
        return {
          rssBytes,
          cpuPercent,
          ...(childHeap ? { heap: childHeap } : {}),
        };
      }
      case SERVE_STATUS_EXT_METHODS.sessionContext: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        return (await this.buildSessionContextStatus(
          sessionId,
        )) as unknown as Record<string, unknown>;
      }
      case SERVE_STATUS_EXT_METHODS.sessionContextUsage: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        return (await this.buildSessionContextUsageStatus(
          sessionId,
          params['detail'] === true,
        )) as unknown as Record<string, unknown>;
      }
      case SERVE_STATUS_EXT_METHODS.sessionSupportedCommands: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        return (await this.buildSessionSupportedCommandsStatus(
          sessionId,
        )) as unknown as Record<string, unknown>;
      }
      case SERVE_STATUS_EXT_METHODS.sessionTasks: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        return (await this.buildSessionTasksStatus(
          sessionId,
          params['includeWorkflows'] === true &&
            this.canUseWorkflowControls(session.getConfig()),
        )) as unknown as Record<string, unknown>;
      }
      case SERVE_STATUS_EXT_METHODS.sessionTaskRuntime: {
        const sessionId = params['sessionId'];
        const taskId = params['taskId'];
        if (
          typeof sessionId !== 'string' ||
          sessionId.length === 0 ||
          typeof taskId !== 'string' ||
          taskId.length === 0
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId/taskId',
          );
        }
        return (await this.buildSessionTaskRuntimeStatus(
          sessionId,
          taskId,
        )) as unknown as Record<string, unknown>;
      }
      case SERVE_STATUS_EXT_METHODS.sessionAgents: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        return (await this.buildSessionAgentsStatus(
          sessionId,
        )) as unknown as Record<string, unknown>;
      }
      case SERVE_STATUS_EXT_METHODS.sessionAgentTrace: {
        const sessionId = params['sessionId'];
        const rootAgentId = params['rootAgentId'];
        if (
          typeof sessionId !== 'string' ||
          sessionId.length === 0 ||
          (rootAgentId !== undefined &&
            (typeof rootAgentId !== 'string' ||
              rootAgentId.length === 0 ||
              rootAgentId.length > 500))
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid sessionId or rootAgentId',
          );
        }
        return (await this.buildSessionAgentTrace(
          sessionId,
          rootAgentId,
        )) as unknown as Record<string, unknown>;
      }
      case SERVE_STATUS_EXT_METHODS.sessionLspStatus: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        return this.buildSessionLspStatus(sessionId) as unknown as Record<
          string,
          unknown
        >;
      }
      case SERVE_STATUS_EXT_METHODS.sessionResources: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        return (await this.buildSessionResourcesStatus(
          sessionId,
        )) as unknown as Record<string, unknown>;
      }
      case SERVE_STATUS_EXT_METHODS.sessionSavedWorkflow: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const name = params['name'];
        if (typeof name !== 'string' || name.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing name',
          );
        }
        return (await this.buildSessionSavedWorkflowStatus(
          sessionId,
          name,
        )) as unknown as Record<string, unknown>;
      }
      case SERVE_STATUS_EXT_METHODS.sessionTranscript: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const rawCursor = params['cursor'];
        if (rawCursor !== undefined && typeof rawCursor !== 'string') {
          throw RequestError.invalidParams(
            undefined,
            'Invalid transcript cursor',
          );
        }
        const rawAtRecordId = params['atRecordId'];
        if (
          rawAtRecordId !== undefined &&
          (typeof rawAtRecordId !== 'string' || rawAtRecordId.length === 0)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid transcript turn anchor',
          );
        }
        const rawSnapshot = params['snapshot'];
        if (
          rawSnapshot !== undefined &&
          (typeof rawSnapshot !== 'string' || rawSnapshot.length === 0)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid transcript snapshot',
          );
        }
        const rawBeforeRecordId = params['beforeRecordId'];
        if (
          rawBeforeRecordId !== undefined &&
          (typeof rawBeforeRecordId !== 'string' ||
            rawBeforeRecordId.length === 0)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid transcript record boundary',
          );
        }
        if (
          rawCursor !== undefined &&
          (rawBeforeRecordId !== undefined ||
            rawAtRecordId !== undefined ||
            rawSnapshot !== undefined)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Transcript cursor and record boundary are mutually exclusive',
          );
        }
        const rawDirection = params['direction'];
        if (rawDirection !== undefined && rawDirection !== 'backward') {
          throw RequestError.invalidParams(
            undefined,
            'Invalid transcript direction',
          );
        }
        if (rawCursor !== undefined && rawDirection !== undefined) {
          throw RequestError.invalidParams(
            undefined,
            'Transcript cursor and direction are mutually exclusive',
          );
        }
        if (rawBeforeRecordId !== undefined && rawDirection !== undefined) {
          throw RequestError.invalidParams(
            undefined,
            'Transcript record boundary and direction are mutually exclusive',
          );
        }
        if (
          rawAtRecordId !== undefined &&
          (rawBeforeRecordId !== undefined ||
            rawDirection !== undefined ||
            rawSnapshot === undefined)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Transcript turn anchor requires its snapshot and no other anchor',
          );
        }
        if (
          rawSnapshot !== undefined &&
          rawAtRecordId === undefined &&
          rawBeforeRecordId === undefined
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Transcript snapshot requires a record anchor',
          );
        }
        const rawLimit = params['limit'];
        if (
          rawLimit !== undefined &&
          (!Number.isSafeInteger(rawLimit) ||
            (rawLimit as number) < 1 ||
            (rawLimit as number) > SESSION_TRANSCRIPT_MAX_LIMIT)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid transcript limit',
          );
        }

        try {
          const readTranscriptPage = async (settings: LoadedSettings) => {
            if (rawDirection === 'backward') {
              await this.sessions
                .get(sessionId)
                ?.getConfig()
                .getChatRecordingService()
                ?.flush();
            }
            const reader = new SessionTranscriptReader(cwd);
            const activePromptBeforeRead =
              this.activePromptCalls.has(sessionId);
            const page = await reader.readPage(sessionId, {
              ...(typeof rawCursor === 'string' ? { cursor: rawCursor } : {}),
              ...(typeof rawBeforeRecordId === 'string'
                ? { beforeRecordId: rawBeforeRecordId }
                : {}),
              ...(typeof rawAtRecordId === 'string'
                ? { atRecordId: rawAtRecordId }
                : {}),
              ...(typeof rawSnapshot === 'string'
                ? { snapshot: rawSnapshot }
                : {}),
              ...(rawDirection === 'backward'
                ? { direction: rawDirection }
                : {}),
              ...(typeof rawLimit === 'number' ? { limit: rawLimit } : {}),
              maxBytes: SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
            });
            const config = await this.getTranscriptReplayConfig(cwd, settings);
            const replay = await replayTranscriptRecordPage({
              sessionId,
              page,
              config,
              finalizeDangling:
                !activePromptBeforeRead &&
                !this.activePromptCalls.has(sessionId),
              encodeCursor: (state) =>
                encodeSessionTranscriptCursor(state, cwd),
              logger: debugLogger,
            });
            return {
              v: 1,
              sessionId,
              events: replay.updates.map((update) => ({
                v: 1,
                type: 'session_update',
                data: update,
              })),
              ...(replay.nextCursor !== undefined
                ? { nextCursor: replay.nextCursor }
                : {}),
              hasMore: replay.hasMore,
              startTime: replay.startTime,
              lastUpdated: replay.lastUpdated,
              ...(replay.replayError !== undefined
                ? { partial: true, replayError: replay.replayError }
                : {}),
              ...(page.targetRecordId
                ? { targetRecordId: page.targetRecordId }
                : {}),
              ...(page.hasOlder !== undefined
                ? { hasOlder: page.hasOlder }
                : {}),
            } as Record<string, unknown>;
          };
          return await this.runWithPinnedRuntimeBaseDirForRequest(
            cwd,
            readTranscriptPage,
          );
        } catch (error) {
          if (
            error instanceof InvalidSessionTranscriptCursorError ||
            error instanceof InvalidSessionTranscriptTurnAnchorError ||
            error instanceof RangeError
          ) {
            throw new RequestError(
              -32602,
              error instanceof Error ? error.message : 'Invalid transcript',
              {
                errorKind:
                  error instanceof InvalidSessionTranscriptCursorError
                    ? 'invalid_transcript_cursor'
                    : error instanceof InvalidSessionTranscriptTurnAnchorError
                      ? 'invalid_turn_anchor'
                      : 'invalid_transcript_limit',
              },
            );
          }
          if (error instanceof SessionTranscriptSnapshotUnavailableError) {
            throw new RequestError(-32010, error.message, {
              errorKind: 'transcript_snapshot_unavailable',
              sessionId,
            });
          }
          if (error instanceof SessionTranscriptTooLargeError) {
            throw new RequestError(-32011, error.message, {
              errorKind: 'transcript_too_large',
              sessionId,
              snapshotSize: error.snapshotSize,
              maxBytes: error.maxBytes,
              ...(error.dimension !== 'snapshot'
                ? { dimension: error.dimension }
                : {}),
              ...(error.measuredBytes !== undefined
                ? { measuredBytes: error.measuredBytes }
                : {}),
              ...(error.retryable !== undefined
                ? { retryable: error.retryable }
                : {}),
            });
          }
          if (error instanceof SessionTranscriptPageTooLargeError) {
            throw new RequestError(-32012, error.message, {
              errorKind: 'transcript_page_too_large',
              sessionId,
              pageBytes: error.pageBytes,
              maxBytes: error.maxBytes,
            });
          }
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            if (
              typeof rawCursor === 'string' ||
              typeof rawSnapshot === 'string'
            ) {
              throw new RequestError(
                -32010,
                `Transcript snapshot is unavailable for session ${sessionId}`,
                {
                  errorKind: 'transcript_snapshot_unavailable',
                  sessionId,
                },
              );
            }
            throw RequestError.resourceNotFound(`session:${sessionId}`);
          }
          throw error;
        }
      }
      case SERVE_STATUS_EXT_METHODS.sessionTurnIndex: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const rawSnapshot = params['snapshot'];
        if (
          rawSnapshot !== undefined &&
          (typeof rawSnapshot !== 'string' || rawSnapshot.length === 0)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid transcript snapshot',
          );
        }
        const rawStart = params['start'];
        if (
          rawStart !== undefined &&
          (!Number.isSafeInteger(rawStart) ||
            (rawStart as number) < 0 ||
            rawSnapshot === undefined)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid transcript turn index start',
          );
        }
        const rawLimit = params['limit'];
        if (
          rawLimit !== undefined &&
          (!Number.isSafeInteger(rawLimit) ||
            (rawLimit as number) < 1 ||
            (rawLimit as number) > SESSION_TRANSCRIPT_MAX_LIMIT)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid transcript limit',
          );
        }

        try {
          const readTurnIndexPage = async () => {
            if (rawSnapshot === undefined) {
              await this.sessions
                .get(sessionId)
                ?.getConfig()
                .getChatRecordingService()
                ?.flush();
            }
            return (await new SessionTranscriptReader(cwd).readTurnIndexPage(
              sessionId,
              {
                ...(typeof rawSnapshot === 'string'
                  ? { snapshot: rawSnapshot }
                  : {}),
                ...(typeof rawStart === 'number' ? { start: rawStart } : {}),
                ...(typeof rawLimit === 'number' ? { limit: rawLimit } : {}),
              },
            )) as unknown as Record<string, unknown>;
          };
          return await this.runWithPinnedRuntimeBaseDirForRequest(
            cwd,
            readTurnIndexPage,
          );
        } catch (error) {
          if (
            error instanceof InvalidSessionTranscriptCursorError ||
            error instanceof RangeError
          ) {
            throw new RequestError(-32602, error.message, {
              errorKind:
                error instanceof InvalidSessionTranscriptCursorError
                  ? 'invalid_transcript_cursor'
                  : 'invalid_transcript_limit',
            });
          }
          if (error instanceof SessionTranscriptSnapshotUnavailableError) {
            throw new RequestError(-32010, error.message, {
              errorKind: 'transcript_snapshot_unavailable',
              sessionId,
            });
          }
          if (error instanceof SessionTranscriptTooLargeError) {
            throw new RequestError(-32011, error.message, {
              errorKind: 'transcript_too_large',
              sessionId,
              snapshotSize: error.snapshotSize,
              maxBytes: error.maxBytes,
              ...(error.dimension !== 'snapshot'
                ? { dimension: error.dimension }
                : {}),
              ...(error.measuredBytes !== undefined
                ? { measuredBytes: error.measuredBytes }
                : {}),
              ...(error.retryable !== undefined
                ? { retryable: error.retryable }
                : {}),
            });
          }
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            if (typeof rawSnapshot === 'string') {
              throw new RequestError(
                -32010,
                `Transcript snapshot is unavailable for session ${sessionId}`,
                {
                  errorKind: 'transcript_snapshot_unavailable',
                  sessionId,
                },
              );
            }
            throw RequestError.resourceNotFound(`session:${sessionId}`);
          }
          throw error;
        }
      }
      case SERVE_STATUS_EXT_METHODS.sessionStats: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        return this.buildSessionStatsStatus(sessionId) as unknown as Record<
          string,
          unknown
        >;
      }
      case SERVE_STATUS_EXT_METHODS.sessionMessageGroups: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId))
          throw RequestError.invalidParams(undefined, 'Invalid sessionId');
        const session = this.sessions.get(sessionId);
        if (!session)
          throw RequestError.resourceNotFound(`session:${sessionId}`);
        if (this.hostExecutionEngine === 'managed')
          throw new RequestError(
            -32602,
            'Message deletion is unavailable for Managed sessions',
            { errorKind: 'session_message_deletion_unsupported' },
          );
        const recording = session.getConfig().getChatRecordingService();
        if (!recording?.supportsMessageGroupDeletion())
          throw new RequestError(-32602, 'History recording is unavailable', {
            errorKind: 'session_message_deletion_unsupported',
          });
        return await this.runExclusiveHistoryMutation(
          sessionId,
          async () =>
            (await recording.getMessageGroups()) as unknown as Record<
              string,
              unknown
            >,
        );
      }
      case SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const session = this.sessions.get(sessionId as string);
        if (!session) {
          throw RequestError.invalidParams(
            undefined,
            `Session not found for id: ${sessionId}`,
          );
        }
        const fhs = session.getConfig().getFileHistoryService();
        const snapshots = fhs.getSnapshots();
        const prefix = (sessionId as string) + '########';
        const results = await Promise.all(
          snapshots
            .map((s, idx) => ({ s, idx }))
            .filter(
              ({ s }) =>
                s.promptId.startsWith(prefix) &&
                /^\d+$/.test(s.promptId.slice(prefix.length)),
            )
            .filter(({ s }) => session.getRewindCutPoint(s.promptId) >= 0)
            .map(async ({ s, idx }) => {
              const stats = await fhs.getDiffStats(s.promptId);
              const daemonPromptId = session.getRewindDaemonPromptId(
                s.promptId,
              );
              return {
                promptId: s.promptId,
                ...(daemonPromptId ? { daemonPromptId } : {}),
                turnIndex: idx,
                timestamp: s.timestamp.toISOString(),
                diffStats: {
                  filesChanged: stats?.filesChanged?.length ?? 0,
                  insertions: stats?.insertions ?? 0,
                  deletions: stats?.deletions ?? 0,
                },
              };
            }),
        );
        return { snapshots: results } as unknown as Record<string, unknown>;
      }
      case SERVE_STATUS_EXT_METHODS.workspaceHooks:
        return this.buildWorkspaceHooksStatus(this.config) as unknown as Record<
          string,
          unknown
        >;
      case SERVE_CONTROL_EXT_METHODS.projectHooksApprove: {
        // Dedicated approval route, NOT session/request_permission: permission
        // requests are auto-answered by automation clients, a trust decision
        // must be an explicit user act. The daemon already persisted the
        // hash-bound decision for the exact block the user reviewed; this
        // child only applies it, and only to the block the daemon persisted:
        // a workspace file that changed since the decision keeps its
        // in-memory hooks pending instead of running a block nobody
        // reviewed.
        // 日本語: session/request_permission ではなく専用の承認ルートを使う。権限リクエストは自動化クライアントが
        // 自動応答してしまうが、信頼の判断はユーザーの明示的な行為でなければならない。デーモンはユーザーが確認した
        // ブロックそのものについて、ハッシュに結び付いた判断を既に永続化している。この子プロセスはそれを適用する
        // だけで、しかもデーモンが永続化したブロックにのみ適用する。判断の後にワークスペースのファイルが変わって
        // いれば、誰も確認していないブロックを実行するのではなく、メモリ上のフックを保留のままにする。
        const decision = params['decision'];
        if (decision !== 'approve' && decision !== 'reject') {
          throw RequestError.invalidParams(
            undefined,
            'decision must be approve or reject.',
          );
        }
        const decisionHash = params['hash'];
        if (decisionHash !== undefined && typeof decisionHash !== 'string') {
          throw RequestError.invalidParams(
            undefined,
            'hash must be the hash string from the approval status.',
          );
        }
        // Apply to every live config, not just the bootstrap one: each
        // session holds its own Config and the registry reads its flags.
        // Scope by the admission-bound workspace root, not the live cwd:
        // session/cd moves getTargetDir() into subdirectories (or out of
        // the workspace), and the decision belongs to the workspace the
        // daemon recorded it for.
        // 日本語: ブートストラップの config だけでなく全稼働中 config に適用する。各セッションが自分の Config を持ち、
        // レジストリはそのフラグを読むため。範囲は現在の cwd ではなく受け入れ時のワークスペースルートで決める。
        // session/cd は getTargetDir() をサブディレクトリ（またはワークスペース外）へ動かすが、判断はデーモンが
        // 記録したワークスペースに属する。
        const decisionRoot = normalizeProjectRoot(cwd);
        const configs = new Set(
          [
            this.config,
            ...this.getActiveSessions().map((session) => session.getConfig()),
          ].filter(
            (config) =>
              normalizeProjectRoot(this.sessionWorkspaceRoot(config)) ===
              decisionRoot,
          ),
        );
        // Fail closed when the persisted hash names a different block than
        // the one this child holds: the decision was made for hooks that are
        // no longer current, so the card stays up for the new block.
        // 日本語: 永続化されたハッシュがこの子プロセスの持つブロックと違うブロックを指すなら安全側に倒す。判断は
        // もう最新でないフックに対してなされたものなので、新しいブロックのためにカードを表示したままにする。
        for (const config of configs) {
          const subject = config.getProjectHooksApprovalSubject();
          if (decisionHash !== undefined) {
            // A hash-bound decision applies only to a config holding the
            // exact block it names; anything else stays pending for the
            // block it actually has.
            // 日本語: ハッシュに結び付いた判断は、それが指すブロックそのものを持つ config にだけ適用する。それ以外は
            // 実際に持っているブロックについて保留のままにする。
            if (
              subject === undefined ||
              hashProjectHooks(subject) !== decisionHash
            ) {
              continue;
            }
          }
          config.setProjectHooksPendingApproval(
            decision !== 'approve',
            decision === 'reject',
          );
          await config.getHookSystem()?.reload();
        }
        return { decision, reloaded: true } as unknown as Record<
          string,
          unknown
        >;
      }
      case SERVE_STATUS_EXT_METHODS.sessionHooks: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        return this.buildSessionHooksStatus(sessionId) as unknown as Record<
          string,
          unknown
        >;
      }
      case SERVE_STATUS_EXT_METHODS.workspaceExtensions:
        return this.buildWorkspaceExtensionsStatus(
          this.config,
        ) as unknown as Record<string, unknown>;
      case SERVE_CONTROL_EXT_METHODS.workspaceMemoryImportPlan: {
        if (
          !this.config.isManagedMemoryAvailable() ||
          !this.config.isTrustedFolder()
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Managed memory import is unavailable.',
          );
        }
        const proposal = await proposeMemoryImport(
          this.config,
          params as unknown as MemoryImportModelInput,
          AbortSignal.timeout(120_000),
        );
        return proposal as unknown as Record<string, unknown>;
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceChange: {
        const revision = params['revision'];
        const kind = params['kind'];
        if (
          params['v'] !== 1 ||
          typeof revision !== 'number' ||
          !Number.isSafeInteger(revision) ||
          typeof kind !== 'string'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid workspace change',
          );
        }
        const changeCwd =
          typeof params['cwd'] === 'string' ? params['cwd'] : cwd;
        this.workspaceChangeInFlight += 1;
        try {
          // A tightening change asks a turn that cannot be revalidated to
          // cancel, so the idle-only reload paths below reach it.
          // 日本語: 制限を強める変更は、再検証できないターンにキャンセルを求める。そうすれば、アイドル時にしか
          // 動かない下の再読み込み経路がそのセッションにも届く。
          if (
            params['tightening'] === true &&
            params['subscriptionSignedOut'] !== true
          ) {
            await Promise.allSettled(
              [...this.sessions.values()]
                .filter((session) => !session.isIdle())
                .map((session) => session.cancelPendingPrompt()),
            );
          }
          switch (kind) {
            case 'permissions': {
              // The live manager holds the scopes' rules merged, without
              // provenance, so diff the effective set: a rule another scope
              // still provides must never be removed. The workspace filter
              // stays on the apply.
              // 日本語: 稼働中のマネージャーは各スコープのルールを出所情報なしで統合して持っているので、実効的な
              // 集合で差分を取る。別のスコープがまだ提供しているルールを削除してはならない。ワークスペースの
              // フィルタは適用時に掛ける。
              const before = readPermissionRuleSet(this.settings.merged);
              if (
                !this.settings.reloadScopesFromDiskAtomically([
                  SettingScope.User,
                  SettingScope.Workspace,
                ])
              ) {
                throw new Error(
                  'The permission rules could not be reloaded for a workspace change.',
                );
              }
              const scope =
                params['scope'] === 'user'
                  ? SettingScope.User
                  : SettingScope.Workspace;
              this.syncLivePermissionManagers(
                before,
                readPermissionRuleSet(this.settings.merged),
                scope,
                changeCwd,
                true,
              );
              break;
            }
            case 'settings': {
              const reloaded = await this.extMethodInternal(
                SERVE_CONTROL_EXT_METHODS.workspaceReload,
                { cwd: changeCwd },
              );
              // A tightening change that skipped a live session has not
              // reached it: acknowledge nothing, so the Bridge keeps the
              // channel quarantined instead of lifting the fence.
              // 日本語: 稼働中セッションを飛ばした「制限を強める変更」はまだそこに届いていない。何も確認応答
              // しないことで、ブリッジは柵を外さずにチャネルを隔離したままにする。
              const skipped = reloaded['sessionsSkipped'];
              if (
                params['tightening'] === true &&
                Array.isArray(skipped) &&
                skipped.length > 0
              ) {
                throw new Error(
                  `The settings change did not reach ${skipped.length} live session(s).`,
                );
              }
              break;
            }
            case 'sessionWorkflow':
              await this.extMethodInternal(
                SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow,
                { cwd: changeCwd, enabled: params['enabled'] === true },
              );
              break;
            case 'modelProviders': {
              const result = await this.extMethodInternal(
                SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
                {
                  cwd: changeCwd,
                  ...(params['subscriptionSignedOut'] === true
                    ? { subscriptionSignedOut: true }
                    : {}),
                },
              );
              if (
                params['subscriptionSignedOut'] === true &&
                Number(result['configsFailed']) > 0
              ) {
                throw new Error(
                  'Subscription logout did not reach every connection.',
                );
              }
              break;
            }
            case 'skills': {
              const result = await this.extMethodInternal(
                SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
                {
                  cwd: changeCwd,
                  reason: params['reason'] ?? 'all',
                  ...(params['includeUserSettings'] !== undefined
                    ? { includeUserSettings: params['includeUserSettings'] }
                    : {}),
                },
              );
              return { ...result, v: 1, revision, acknowledged: true };
            }
            default:
              throw RequestError.invalidParams(
                undefined,
                `Unknown workspace change kind: ${String(kind)}`,
              );
          }
          return { v: 1, revision, acknowledged: true };
        } finally {
          this.workspaceChangeInFlight -= 1;
        }
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceMemoryRememberAvailability:
        return {
          available:
            !(
              this.managedToolInvocationGuard &&
              this.externalToolGuardProviderAttached
            ) && this.config.isManagedMemoryAvailable(),
        };
      case SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember: {
        this.rejectUnsupportedGuardedHiddenAgent(
          'agent-backed workspace memory remember',
        );
        const content = params['content'];
        if (typeof content !== 'string' || !content.trim()) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing content',
          );
        }
        if (Buffer.byteLength(content, 'utf8') > MAX_REMEMBER_CONTENT_BYTES) {
          throw RequestError.invalidParams(
            undefined,
            'Content exceeds maximum size',
          );
        }
        const rawContextMode = params['contextMode'] ?? 'workspace';
        if (rawContextMode !== 'workspace' && rawContextMode !== 'clean') {
          throw RequestError.invalidParams(undefined, 'Invalid contextMode');
        }
        const contextMode: WorkspaceRememberContextMode = rawContextMode;
        const rawScope = params['scope'];
        if (
          rawScope !== undefined &&
          rawScope !== 'project' &&
          rawScope !== 'user'
        ) {
          throw RequestError.invalidParams(undefined, 'Invalid scope');
        }
        if (!this.config.isManagedMemoryAvailable()) {
          throw new RequestError(
            -32009,
            'Managed memory is unavailable for this daemon workspace',
            { errorKind: 'managed_memory_unavailable' },
          );
        }

        const childSignal = AbortSignal.timeout(
          WORKSPACE_MEMORY_REMEMBER_CHILD_TIMEOUT_MS,
        );
        let projectRoot = '<unknown>';
        try {
          projectRoot = this.config.getProjectRoot();
          const result = await runManagedRememberByAgent({
            config: this.config,
            projectRoot,
            content: content.trim(),
            contextMode,
            ...(rawScope ? { scope: rawScope } : {}),
            abortSignal: childSignal,
          });
          if (result.filesTouched.length > 0) {
            await this.refreshLiveSessionMemoryInstructions(
              'workspace memory remember',
            );
          }
          return result as unknown as Record<string, unknown>;
        } catch (err) {
          if (err instanceof RequestError) {
            throw err;
          }
          const diagnostics = workspaceMemoryFailureDiagnostics(
            err,
            logWorkspaceMemoryExtractionError,
          );
          const code = workspaceMemoryFailureCode(
            err,
            'remember_failed',
            logWorkspaceMemoryExtractionError,
          );
          if (childSignal.aborted) {
            const timeoutCode = 'remember_timeout';
            debugLogger.error('Workspace memory remember timed out:', {
              projectRoot,
              code: timeoutCode,
              details: diagnostics.debugDetails,
              ...(diagnostics.stack ? { stack: diagnostics.stack } : {}),
            });
            throw new RequestError(
              -32099,
              'Workspace memory remember timed out',
              workspaceMemoryErrorData(timeoutCode, diagnostics),
            );
          }
          debugLogger.error('Workspace memory remember failed:', {
            projectRoot,
            code,
            details: diagnostics.debugDetails,
            ...(diagnostics.stack ? { stack: diagnostics.stack } : {}),
          });
          if (shouldSuppressRememberErrorDetails(code)) {
            throw new RequestError(
              -32009,
              'Managed memory is unavailable for this daemon workspace',
              { errorKind: 'managed_memory_unavailable' },
            );
          }
          throw new RequestError(
            -32099,
            'Workspace memory remember failed',
            workspaceMemoryErrorData(code, diagnostics),
          );
        }
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget: {
        const query = params['query'];
        if (typeof query !== 'string' || !query.trim()) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing query',
          );
        }
        const trimmedQuery = query.trim();
        if (
          Buffer.byteLength(trimmedQuery, 'utf8') > MAX_REMEMBER_CONTENT_BYTES
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Query exceeds maximum size',
          );
        }
        const rawScope = params['scope'];
        if (
          rawScope !== undefined &&
          rawScope !== 'project' &&
          rawScope !== 'user'
        ) {
          throw RequestError.invalidParams(undefined, 'Invalid scope');
        }
        if (
          this.config.getBareMode() ||
          this.config.getShellExecutionSandbox() ||
          (this.managedToolInvocationGuard &&
            this.externalToolGuardProviderAttached)
        ) {
          throw new RequestError(
            -32009,
            'Managed memory is unavailable for this daemon workspace',
            { errorKind: 'managed_memory_unavailable' },
          );
        }

        const childSignal = AbortSignal.timeout(
          WORKSPACE_MEMORY_REMEMBER_CHILD_TIMEOUT_MS,
        );
        let projectRoot = '<unknown>';
        try {
          projectRoot = this.config.getProjectRoot();
          const hiddenConfig = createHiddenWorkspaceMemoryConfig(this.config);
          const result = await this.config
            .getMemoryManager()
            .forget(projectRoot, trimmedQuery, {
              config: hiddenConfig,
              abortSignal: childSignal,
              ...(rawScope ? { scope: rawScope } : {}),
            });
          return {
            summary:
              result.systemMessage ??
              formatWorkspaceMemoryForgetSummary(result.removedEntries.length),
            removedEntries: result.removedEntries,
            touchedTopics: result.touchedTopics,
            touchedScopes: result.touchedScopes,
          } as unknown as Record<string, unknown>;
        } catch (err) {
          if (err instanceof RequestError) {
            throw err;
          }
          const diagnostics = workspaceMemoryFailureDiagnostics(
            err,
            logWorkspaceMemoryExtractionError,
          );
          const code = workspaceMemoryFailureCode(
            err,
            'forget_failed',
            logWorkspaceMemoryExtractionError,
          );
          if (childSignal.aborted) {
            const timeoutCode = 'forget_timeout';
            debugLogger.error('Workspace memory forget timed out:', {
              projectRoot,
              code: timeoutCode,
              details: diagnostics.debugDetails,
              ...(diagnostics.stack ? { stack: diagnostics.stack } : {}),
            });
            throw new RequestError(
              -32099,
              'Workspace memory forget timed out',
              workspaceMemoryErrorData(timeoutCode, diagnostics),
            );
          }
          debugLogger.error('Workspace memory forget failed:', {
            projectRoot,
            code,
            details: diagnostics.debugDetails,
            ...(diagnostics.stack ? { stack: diagnostics.stack } : {}),
          });
          if (shouldSuppressRememberErrorDetails(code)) {
            throw new RequestError(
              -32009,
              'Managed memory is unavailable for this daemon workspace',
              { errorKind: 'managed_memory_unavailable' },
            );
          }
          throw new RequestError(
            -32099,
            'Workspace memory forget failed',
            workspaceMemoryErrorData(code, diagnostics),
          );
        }
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceMemoryDream: {
        this.rejectUnsupportedGuardedHiddenAgent(
          'agent-backed workspace memory dream',
        );
        if (!this.config.isManagedMemoryAvailable()) {
          throw new RequestError(
            -32009,
            'Managed memory is unavailable for this daemon workspace',
            { errorKind: 'managed_memory_unavailable' },
          );
        }

        const childSignal = AbortSignal.timeout(
          WORKSPACE_MEMORY_REMEMBER_CHILD_TIMEOUT_MS,
        );
        let projectRoot = '<unknown>';
        try {
          projectRoot = this.config.getProjectRoot();
          const result = await runManagedAutoMemoryDream(
            projectRoot,
            new Date(),
            createHiddenWorkspaceMemoryConfig(this.config),
            childSignal,
            {
              trigger: 'manual',
              recordMetadata: true,
              suppressChatRecording: true,
            },
          );
          return {
            summary: result.systemMessage,
            touchedTopics: result.touchedTopics,
            dedupedEntries: result.dedupedEntries,
          } as unknown as Record<string, unknown>;
        } catch (err) {
          if (err instanceof RequestError) {
            throw err;
          }
          const diagnostics = workspaceMemoryFailureDiagnostics(
            err,
            logWorkspaceMemoryExtractionError,
          );
          const code = workspaceMemoryFailureCode(
            err,
            'dream_failed',
            logWorkspaceMemoryExtractionError,
          );
          if (childSignal.aborted) {
            const timeoutCode = 'dream_timeout';
            debugLogger.error('Workspace memory dream timed out:', {
              projectRoot,
              code: timeoutCode,
              details: diagnostics.debugDetails,
              ...(diagnostics.stack ? { stack: diagnostics.stack } : {}),
            });
            throw new RequestError(
              -32099,
              'Workspace memory dream timed out',
              workspaceMemoryErrorData(timeoutCode, diagnostics),
            );
          }
          debugLogger.error('Workspace memory dream failed:', {
            projectRoot,
            code,
            details: diagnostics.debugDetails,
            ...(diagnostics.stack ? { stack: diagnostics.stack } : {}),
          });
          if (shouldSuppressRememberErrorDetails(code)) {
            throw new RequestError(
              -32009,
              'Managed memory is unavailable for this daemon workspace',
              { errorKind: 'managed_memory_unavailable' },
            );
          }
          throw new RequestError(
            -32099,
            'Workspace memory dream failed',
            workspaceMemoryErrorData(code, diagnostics),
          );
        }
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart: {
        // Single-server MCP restart with budget pre-check. Soft skips
        // return structured 200 responses; hard errors propagate as
        // JSON-RPC errors. Pool-mode routing when available.
        // 日本語: 予算の事前チェック付きで単一の MCP サーバーを再起動する。軽微なスキップは構造化された 200 応答を
        // 返し、深刻なエラーは JSON-RPC エラーとして伝播する。可能ならプールモードのルーティングを使う。
        const serverName = params['serverName'];
        if (typeof serverName !== 'string' || serverName.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing serverName',
          );
        }
        const config = this.getWorkspaceMcpConfig(serverName);
        // Optional `entryIndex` selector for pool-mode targeted restarts.
        // 日本語: プールモードで特定のエントリだけ再起動するための、任意の `entryIndex` 指定。
        let entryIndex: number | undefined;
        const rawEntryIndex = params['entryIndex'];
        if (rawEntryIndex !== undefined && rawEntryIndex !== '*') {
          if (
            typeof rawEntryIndex !== 'number' ||
            !Number.isInteger(rawEntryIndex) ||
            rawEntryIndex < 0
          ) {
            throw RequestError.invalidParams(
              undefined,
              'entryIndex must be a non-negative integer or "*"',
            );
          }
          entryIndex = rawEntryIndex;
        }
        const servers = config.getMcpServers() ?? {};
        if (!Object.prototype.hasOwnProperty.call(servers, serverName)) {
          // Structured payload so the bridge can map to a typed
          // `McpServerNotFoundError` and HTTP 404.
          // 日本語: ブリッジが型付きの `McpServerNotFoundError` と HTTP 404 に対応付けられるよう、構造化した
          // ペイロード（独自エラーコード -32004）で返す。
          throw new RequestError(
            -32004,
            `MCP server not configured: ${JSON.stringify(serverName)}`,
            { errorKind: 'mcp_server_not_found', serverName },
          );
        }
        if (config.isMcpServerDisabled(serverName)) {
          return {
            serverName,
            restarted: false,
            skipped: true,
            reason: 'disabled' as const,
          };
        }
        const server = servers[serverName]!;
        let requiresAuth = mcpServerRequiresOAuth.get(serverName) === true;
        if (!requiresAuth && server.oauth?.enabled === true) {
          try {
            requiresAuth =
              (await new MCPOAuthTokenStorage().getCredentials(serverName)) ===
              null;
          } catch {
            // A token-storage read failure is not proof that authentication is
            // required; let reconnect surface the underlying connection error.
            // 日本語: トークン保存領域の読み取り失敗は、認証が必要だという証拠ではない。再接続に根本の接続エラーを
            // 表面化させる。
          }
        }
        if (
          requiresAuth &&
          this.getMcpServerStatus(config, serverName) !==
            MCPServerStatus.CONNECTED
        ) {
          return {
            serverName,
            restarted: false,
            skipped: true,
            reason: 'authentication_required' as const,
          };
        }
        const manager = config.getToolRegistry()?.getMcpClientManager();
        if (!manager) {
          throw RequestError.internalError(
            undefined,
            'McpClientManager unavailable on this Config',
          );
        }
        if (manager.isServerDiscovering(serverName)) {
          return {
            serverName,
            restarted: false,
            skipped: true,
            reason: 'in_flight' as const,
          };
        }
        const accounting = manager.getMcpClientAccounting();
        const budget = manager.getMcpClientBudget();
        const mode = manager.getMcpBudgetMode();
        // Check `reservedSlots.length` (not `total`) to mirror the
        // manager's enforce-mode capacity policy.
        // 日本語: マネージャーの enforce モードの容量方針に合わせ、`total` ではなく `reservedSlots.length` を確認する。
        if (
          mode === 'enforce' &&
          budget !== undefined &&
          !accounting.reservedSlots.includes(serverName) &&
          accounting.reservedSlots.length >= budget
        ) {
          return {
            serverName,
            restarted: false,
            skipped: true,
            reason: 'budget_would_exceed' as const,
          };
        }
        // Re-read MERGED settings to pick up any `tools.disabled`
        // toggles applied since this ACP child booted. Reads need the
        // union (User + System + Workspace); writes target Workspace only.
        // 日本語: この ACP 子プロセス起動後に適用された `tools.disabled` の切り替えを拾うため、統合（MERGED）設定を
        // 読み直す。読み取りは和集合（User + System + Workspace）が必要で、書き込みは Workspace のみが対象。
        try {
          const fresh = loadSettings(config.getTargetDir());
          const mergedDisabled = fresh.merged.tools?.disabled;
          // Detect and stderr-log malformed `tools.disabled` before
          // clearing so a misconfigured settings file is loud.
          // 日本語: クリアする前に不正な形式の `tools.disabled` を検出して stderr に記録し、設定ファイルの誤りを
          // 目立たせる。
          if (mergedDisabled !== undefined && !Array.isArray(mergedDisabled)) {
            process.stderr.write(
              `qwen serve: MCP restart for ${JSON.stringify(serverName)}: ` +
                `tools.disabled has unexpected type ${typeof mergedDisabled}; ` +
                `clearing disabled set — check settings.json. ` +
                `Expected an array of strings.\n`,
            );
          }
          // Use the shared `normalizeDisabledToolList` helper so
          // boot and restart paths agree on what counts as "disabled".
          // 日本語: 共通ヘルパー `normalizeDisabledToolList` を使い、起動時と再起動時で「無効」の判定を一致させる。
          const disabledList = normalizeDisabledToolList(mergedDisabled);
          config.setDisabledTools(new Set(disabledList));
        } catch (err) {
          // Settings load failures are non-fatal — fall through with
          // the existing in-memory snapshot.
          // 日本語: 設定読み込みの失敗は致命的ではない。既存のメモリ上のスナップショットのまま続行する。
          process.stderr.write(
            `qwen serve: MCP restart for ${JSON.stringify(serverName)} ` +
              `could not refresh disabledTools from merged settings ` +
              `(${err instanceof Error ? err.message : String(err)}); ` +
              `proceeding with the bootstrap snapshot — recently toggled ` +
              `tools may not take effect until daemon restart.\n`,
          );
        }
        // Pool-mode routing: when the pool holds entries for this name,
        // route through the pool. Legacy path stays as fallback.
        // 日本語: プールモードのルーティング: プールがこの名前のエントリを持っていればプール経由で再起動する。
        // 従来の経路はフォールバックとして残す。
        const poolSnapshot = this.mcpPool?.getSnapshot();
        const poolHasEntries =
          poolSnapshot !== undefined &&
          (poolSnapshot.byName[serverName]?.entryCount ?? 0) > 0;
        if (this.mcpPool && poolHasEntries) {
          const restartResults = await this.mcpPool.restartByName(serverName, {
            ...(entryIndex !== undefined ? { entryIndex } : {}),
          });
          await Promise.all(
            this.getLiveMcpConfigs(serverName).map(async (liveConfig) => {
              const llmClient = liveConfig.getLlmClient?.();
              if (llmClient?.isInitialized?.()) {
                await llmClient.setTools?.();
              }
            }),
          );
          // When `entryIndex` doesn't match any current pool entry,
          // return an empty `entries` array (soft signal).
          // 日本語: `entryIndex` が現在のどのプールエントリとも一致しない場合は、空の `entries` 配列を返す（軽い合図）。
          return {
            serverName,
            entries: restartResults,
          };
        }
        // Route through `ToolRegistry.discoverToolsForServer` (not the
        // manager directly) so existing tools are purged before
        // rediscovery — ensures toggle-disable-then-restart works.
        // An explicit `entryIndex` against the legacy (no-pool) path
        // is invalid unless it's 0.
        // 日本語: マネージャーを直接ではなく `ToolRegistry.discoverToolsForServer` 経由で呼び、再検出の前に既存の
        // ツールを消去する（無効化を切り替えてから再起動する操作が正しく効くようにする）。従来（プール無し）の経路に
        // 対する明示的な `entryIndex` は 0 以外なら不正。
        if (entryIndex !== undefined && entryIndex !== 0) {
          throw RequestError.invalidParams(
            undefined,
            `entryIndex=${entryIndex} requested but pool not active for ` +
              `${JSON.stringify(serverName)} — legacy single-entry path ` +
              `only supports entryIndex=0 or undefined`,
          );
        }
        const start = Date.now();
        await this.reconcileMcpServerAcrossLiveConfigs(serverName, 'discover');
        const disconnectedRuntime = this.getLiveMcpConfigs(serverName).find(
          (liveConfig) =>
            this.getMcpServerStatus(liveConfig, serverName) !==
            MCPServerStatus.CONNECTED,
        );
        if (disconnectedRuntime) {
          const postStatus = this.getMcpServerStatus(
            disconnectedRuntime,
            serverName,
          );
          throw new RequestError(
            -32099,
            `MCP server ${JSON.stringify(serverName)} did not reach a ` +
              `connected state in every live runtime after restart ` +
              `(status: ${postStatus}).`,
            {
              errorKind: 'mcp_restart_failed',
              serverName,
              mcpStatus: postStatus,
            },
          );
        }
        return {
          serverName,
          restarted: true,
          durationMs: Date.now() - start,
        };
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceMcpInitialize:
        return this.initializeWorkspaceMcpDiscovery();
      case SERVE_CONTROL_EXT_METHODS.workspaceMcpReload: {
        const forceReconnectAll = params['forceReconnectAll'];
        const forceReconnectWhich = params['forceReconnectWhich'];
        if (
          forceReconnectAll !== undefined &&
          typeof forceReconnectAll !== 'boolean'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'forceReconnectAll must be a boolean',
          );
        }
        if (
          forceReconnectWhich !== undefined &&
          (!Array.isArray(forceReconnectWhich) ||
            forceReconnectWhich.some(
              (serverName) =>
                typeof serverName !== 'string' || serverName.length === 0,
            ))
        ) {
          throw RequestError.invalidParams(
            undefined,
            'forceReconnectWhich must be an array of server names',
          );
        }
        if (forceReconnectAll === true && forceReconnectWhich !== undefined) {
          throw RequestError.invalidParams(
            undefined,
            'forceReconnectAll and forceReconnectWhich cannot be used together',
          );
        }
        return this.reloadWorkspaceMcpDiscovery({
          forceReconnectAll: forceReconnectAll === true,
          forceReconnectWhich: forceReconnectWhich as string[] | undefined,
        });
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceMcpManage: {
        const serverName = params['serverName'];
        const action = params['action'];
        if (typeof serverName !== 'string' || serverName.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing serverName',
          );
        }
        if (
          action !== 'approve' &&
          action !== 'enable' &&
          action !== 'disable' &&
          action !== 'authenticate' &&
          action !== 'clear-auth'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing MCP manage action',
          );
        }
        const config = this.getWorkspaceMcpConfig(serverName);
        const servers = config.getMcpServers() ?? {};
        const server = servers[serverName];
        if (!server) {
          throw new RequestError(
            -32004,
            `MCP server not configured: ${JSON.stringify(serverName)}`,
            { errorKind: 'mcp_server_not_found', serverName },
          );
        }
        const toolRegistry = config.getToolRegistry();
        if (!toolRegistry) {
          throw RequestError.internalError(
            undefined,
            'ToolRegistry unavailable on this Config',
          );
        }

        if (action === 'approve') {
          if (!isGatedMcpScope(server.scope)) {
            throw RequestError.invalidParams(
              undefined,
              `MCP server is not approval-gated: ${serverName}`,
            );
          }
          const approvals = loadMcpApprovals();
          await approvals.setState(
            config.getWorkingDir(),
            serverName,
            server,
            'approved',
          );
          for (const liveConfig of this.getLiveMcpConfigs(serverName)) {
            liveConfig.approveMcpServerForSession(serverName);
          }
          await this.reconcileMcpServerAcrossLiveConfigs(
            serverName,
            'discover',
          );
          return { serverName, action, ok: true, changed: true };
        }

        if (action === 'enable') {
          const settings = loadSettings(config.getTargetDir());
          let settingsChanged = false;
          for (const scope of [SettingScope.User, SettingScope.Workspace]) {
            const scopeSettings = settings.forScope(scope).settings;
            const currentExcluded = scopeSettings.mcp?.excluded || [];
            const filtered = currentExcluded.filter(
              (pattern: string) => pattern !== serverName,
            );
            if (filtered.length !== currentExcluded.length) {
              settings.setValue(scope, 'mcp.excluded', filtered);
              settingsChanged = true;
            }
          }
          let runtimeChanged = false;
          for (const liveConfig of this.getLiveMcpConfigs(serverName)) {
            const currentExcluded = liveConfig.getExcludedMcpServers() || [];
            const runtimeFiltered = currentExcluded.filter(
              (pattern: string) => pattern !== serverName,
            );
            if (runtimeFiltered.length !== currentExcluded.length) {
              liveConfig.setExcludedMcpServers(runtimeFiltered);
              runtimeChanged = true;
            }
          }
          await this.reconcileMcpServerAcrossLiveConfigs(
            serverName,
            'discover',
          );
          return {
            serverName,
            action,
            ok: true,
            changed: settingsChanged || runtimeChanged,
          };
        }

        if (action === 'disable') {
          const settings = loadSettings(config.getTargetDir());
          const userSettings = settings.forScope(SettingScope.User).settings;
          const workspaceSettings = settings.forScope(
            SettingScope.Workspace,
          ).settings;
          let targetScope = SettingScope.User;
          if (server.extensionName) {
            throw RequestError.invalidParams(
              undefined,
              `Cannot disable extension MCP server: ${serverName}`,
            );
          }
          if (
            server.scope === 'project' ||
            server.scope === 'workspace' ||
            workspaceSettings.mcpServers?.[serverName]
          ) {
            targetScope = SettingScope.Workspace;
          } else if (userSettings.mcpServers?.[serverName]) {
            targetScope = SettingScope.User;
          }
          const scopeSettings = settings.forScope(targetScope).settings;
          const currentExcluded = scopeSettings.mcp?.excluded || [];
          let settingsChanged = false;
          if (!matchesAnyServerPattern(serverName, currentExcluded)) {
            settings.setValue(targetScope, 'mcp.excluded', [
              ...currentExcluded,
              serverName,
            ]);
            settingsChanged = true;
          }
          let runtimeChanged = false;
          const liveConfigs = this.getLiveMcpConfigs(serverName);
          for (const liveConfig of liveConfigs) {
            const runtimeExcluded = liveConfig.getExcludedMcpServers() || [];
            if (!matchesAnyServerPattern(serverName, runtimeExcluded)) {
              liveConfig.setExcludedMcpServers([
                ...runtimeExcluded,
                serverName,
              ]);
              runtimeChanged = true;
            }
          }
          await this.reconcileMcpServerAcrossLiveConfigs(serverName, 'disable');
          return {
            serverName,
            action,
            ok: true,
            changed: settingsChanged || runtimeChanged,
          };
        }

        if (action === 'clear-auth') {
          const tokenStorage = new MCPOAuthTokenStorage();
          await tokenStorage.deleteCredentials(serverName);
          await this.reconcileMcpServerAcrossLiveConfigs(
            serverName,
            'disconnect',
          );
          return { serverName, action, ok: true, changed: true };
        }

        let pending = this.pendingMcpAuthentications.get(serverName);
        if (!pending) {
          this.mcpAuthenticationResults.delete(serverName);
          const messages: string[] = [];
          let resolveStarted!: (value: {
            authUrl: string;
            messages: string[];
          }) => void;
          let rejectStarted!: (reason: unknown) => void;
          let startedTimer!: NodeJS.Timeout;
          const started = new Promise<{
            authUrl: string;
            messages: string[];
          }>((resolve, reject) => {
            resolveStarted = (value) => {
              clearTimeout(startedTimer);
              resolve(value);
            };
            rejectStarted = (reason) => {
              clearTimeout(startedTimer);
              reject(reason);
            };
            startedTimer = setTimeout(
              () =>
                rejectStarted(
                  new Error(
                    `MCP OAuth authentication did not provide a URL within ${MCP_OAUTH_START_TIMEOUT_MS / 1000} seconds`,
                  ),
                ),
              MCP_OAUTH_START_TIMEOUT_MS,
            );
            startedTimer.unref();
          });
          pending = { started };
          this.pendingMcpAuthentications.set(serverName, pending);

          const displayListener = (message: unknown) => {
            if (typeof message === 'string') {
              messages.push(message);
            } else if (message && typeof message === 'object') {
              const key = (message as { key?: unknown }).key;
              if (typeof key === 'string') messages.push(key);
            }
          };
          const authUrlListener = (url: unknown) => {
            if (typeof url === 'string') {
              resolveStarted({ authUrl: url, messages: [...messages] });
            }
          };
          appEvents.on(AppEvent.OauthDisplayMessage, displayListener);
          appEvents.on(AppEvent.OauthAuthUrl, authUrlListener);
          void (async () => {
            try {
              try {
                const oauthConfig = server.oauth ?? { enabled: false };
                const mcpServerUrl = server.httpUrl || server.url;
                const authProvider = new MCPOAuthProvider(
                  new MCPOAuthTokenStorage(),
                );
                await authProvider.authenticate(
                  serverName,
                  oauthConfig,
                  mcpServerUrl,
                  appEvents,
                );
                this.mcpAuthenticationResults.set(serverName, {
                  state: 'succeeded',
                });
              } catch (error) {
                this.mcpAuthenticationResults.set(serverName, {
                  state: 'failed',
                  error: error instanceof Error ? error.message : String(error),
                });
                rejectStarted(error);
                debugLogger.warn(
                  `MCP OAuth authentication failed for ${serverName}:`,
                  error,
                );
                return;
              }
              try {
                await this.reconcileMcpServerAcrossLiveConfigs(
                  serverName,
                  'discover',
                );
              } catch (error) {
                debugLogger.warn(
                  `MCP OAuth authenticated for ${serverName}, but tool synchronization failed:`,
                  error,
                );
              }
            } finally {
              appEvents.removeListener(
                AppEvent.OauthDisplayMessage,
                displayListener,
              );
              appEvents.removeListener(AppEvent.OauthAuthUrl, authUrlListener);
              this.pendingMcpAuthentications.delete(serverName);
            }
          })();
        }

        const { authUrl, messages } = await pending.started;
        return {
          serverName,
          action,
          ok: true,
          pending: true,
          messages,
          authUrl,
        };
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceGenerationStart: {
        const requestId = params['requestId'];
        const prompt = params['prompt'];
        if (typeof requestId !== 'string' || requestId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing requestId',
          );
        }
        if (
          typeof prompt !== 'string' ||
          !prompt.trim() ||
          Buffer.byteLength(prompt, 'utf8') > GENERATION_MAX_PROMPT_BYTES ||
          params['purpose'] !== 'text'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid workspace generation request',
          );
        }
        if (this.workspaceGenerationControllers.has(requestId)) {
          throw RequestError.invalidParams(
            undefined,
            'Duplicate workspace generation requestId',
          );
        }
        const controller = new AbortController();
        this.workspaceGenerationControllers.set(requestId, controller);
        const signal = AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(GENERATION_TIMEOUT_MS),
        ]);
        try {
          const emit = async (event: GenerationEvent) => {
            await this.connection.extNotification(
              'qwen/notify/workspace/generation/event',
              { v: 1, requestId, event },
            );
          };
          const result = await executeGeneration(
            this.config,
            requestId,
            prompt.trim(),
            signal,
            emit,
          );
          return { requestId, ...result };
        } finally {
          this.workspaceGenerationControllers.delete(requestId);
        }
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceAgentGenerate: {
        const description = params['description'];
        if (
          typeof description !== 'string' ||
          !description.trim() ||
          description.length > 4096
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing description (max 4096 chars)',
          );
        }
        // No end-to-end AbortSignal from the bridge ext-method yet.
        // The bridge may time out via Promise.race, but that only
        // rejects the caller — this generator keeps running until it
        // finishes naturally. A real fix requires wiring an abort
        // signal through the ext-method protocol.
        // 日本語: ブリッジの ext メソッドからはまだ端から端までの AbortSignal が無い。ブリッジは Promise.race で
        // タイムアウトし得るが、それは呼び出し元を reject するだけで、このジェネレーターは自然に終わるまで走り続ける。
        // 本当の修正には、ext メソッドのプロトコルを通して中断シグナルを配線する必要がある。
        // 【補足】既知の制限（TODO 相当）を述べたコメント。
        return (await subagentGenerator(
          description.trim(),
          this.config,
          AbortSignal.timeout(5 * 60_000),
        )) as unknown as Record<string, unknown>;
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceGenerationCancel: {
        const requestId = params['requestId'];
        if (typeof requestId !== 'string' || requestId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing requestId',
          );
        }
        const controller = this.workspaceGenerationControllers.get(requestId);
        const cancelled = controller !== undefined;
        if (cancelled) {
          controller.abort();
          this.workspaceGenerationControllers.delete(requestId);
        }
        return { requestId, cancelled };
      }
      case 'qwen/session/mcp-app/call':
      case 'qwen/session/mcp-app/cancel': {
        if (!this.isTrustedManagedParent()) {
          throw RequestError.invalidParams(
            undefined,
            'MCP App calls require a trusted private ACP parent',
          );
        }
        const { sessionId, callId } = params;
        if (
          typeof sessionId !== 'string' ||
          typeof callId !== 'string' ||
          !callId.startsWith('mcp-app-')
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid MCP App session or call id',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        if (method === 'qwen/session/mcp-app/cancel') {
          session.cancelMcpAppCall(callId);
          return {};
        }
        const { serverName, resourceUri, name, arguments: args } = params;
        if (
          typeof serverName !== 'string' ||
          typeof resourceUri !== 'string' ||
          typeof name !== 'string' ||
          !args ||
          typeof args !== 'object' ||
          Array.isArray(args)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid MCP App tool call',
          );
        }
        return session.callMcpAppTool(callId, {
          serverName,
          resourceUri,
          name,
          arguments: args as Record<string, unknown>,
        });
      }
      case GENERATED_UI_STATE_GET_METHOD:
      case GENERATED_UI_STATE_SET_METHOD: {
        if (!this.isTrustedManagedParent()) {
          throw RequestError.invalidParams(
            undefined,
            'View state requires a trusted private ACP parent',
          );
        }
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || !sessionId) {
          throw RequestError.invalidParams(undefined, 'Invalid sessionId');
        }
        const service = this.sessionOrThrow(sessionId)
          .getConfig()
          .getGeneratedUiStateService();
        if (!service)
          throw new GeneratedUiStateError(
            'state_unavailable',
            'View state is unavailable without chat recording',
          );
        if (method === GENERATED_UI_STATE_GET_METHOD)
          return { ...(await service.get(params['cardId'])) };
        return {
          ...(await service.set(
            params['cardId'],
            params['baseRevision'],
            params['value'],
          )),
        };
      }
      case 'qwen/session/sources/list':
      case 'qwen/session/sources/upsert':
      case 'qwen/session/sources/remove':
      case 'qwen/session/sources/copy': {
        if (!this.isTrustedManagedParent()) {
          throw RequestError.invalidParams(
            undefined,
            'Sources require a trusted private ACP parent',
          );
        }
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || !sessionId) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid source sessionId',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const sourceConfig = session.getConfig();
        const service = sourceConfig.getSessionSourceService();
        if (
          method === 'qwen/session/sources/copy' &&
          !service &&
          !sourceConfig.getChatRecordingService()
        ) {
          return { warnings: [] };
        }
        if (!service)
          throw new SessionSourceError(
            'source_persistence_unavailable',
            'Session sources unavailable',
          );
        if (method === 'qwen/session/sources/list')
          return { ...(await service.list()) };
        if (method === 'qwen/session/sources/upsert')
          return { ...(await service.upsert(params['input'])) };
        if (method === 'qwen/session/sources/remove') {
          const sourceId = params['sourceId'];
          if (
            typeof sourceId !== 'string' ||
            !sourceId ||
            sourceId.length > 200
          )
            throw new SessionSourceError('invalid_source', 'Invalid source ID');
          return { ...(await service.remove(sourceId)) };
        }
        const targetSessionId = params['targetSessionId'];
        const targetCwd = params['targetCwd'];
        const attachmentIds = params['attachmentIds'];
        if (
          typeof targetSessionId !== 'string' ||
          !SESSION_ID_RE.test(targetSessionId) ||
          targetSessionId === sessionId ||
          typeof targetCwd !== 'string' ||
          path.resolve(targetCwd) !==
            path.resolve(sourceConfig.storage.getProjectRoot()) ||
          !Array.isArray(attachmentIds) ||
          attachmentIds.some((id) => typeof id !== 'string')
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid source copy target',
          );
        }
        const sources = (await service.list()).sources;
        if (!sources.length) return { warnings: [] };
        const targetData = await sourceConfig
          .getSessionService()
          .loadSession(targetSessionId);
        if (
          !targetData?.conversation.messages.some(
            (record) => record.forkedFrom?.sessionId === sessionId,
          )
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Source copy target is not a fork of this session',
          );
        }
        let temporaryConfig: Config | undefined;
        try {
          const targetConfig =
            this.sessions.get(targetSessionId)?.getConfig() ??
            (temporaryConfig = await this.newSessionConfig(
              targetCwd,
              [],
              loadSettings(targetCwd),
              undefined,
              targetSessionId,
              true,
              {
                skipMcpDiscovery: true,
                skipHooks: true,
                skipSkillManager: true,
                skipFileCheckpointing: true,
                lenientToolWarmup: true,
              },
            ));
          const targetService = targetConfig.getSessionSourceService();
          if (!targetService)
            throw new SessionSourceError(
              'source_persistence_unavailable',
              'Target sources unavailable',
            );
          return await targetService.copyFrom(
            sources,
            attachmentIds as string[],
          );
        } finally {
          if (temporaryConfig) {
            try {
              await this.cleanupUnstoredConfig(temporaryConfig);
            } catch (error) {
              debugLogger.warn('Failed to clean up source copy config:', error);
            }
          }
        }
      }
      case SERVE_CONTROL_EXT_METHODS.sessionArtifactsPersist: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const kind = params['kind'];
        if (kind !== 'event' && kind !== 'snapshot') {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing artifact persist kind',
          );
        }
        const payload = params['payload'];
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing artifact persist payload',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const recording = session.getConfig().getChatRecordingService();
        if (!recording) {
          throw RequestError.internalError(
            undefined,
            'Chat recording service unavailable',
          );
        }
        if (kind === 'event') {
          await recording.recordSessionArtifactEvent(
            parseSessionArtifactEventPayload(payload, sessionId),
          );
        } else {
          await recording.recordSessionArtifactSnapshot(
            parseSessionArtifactSnapshotPayload(payload, sessionId),
          );
        }
        return { sessionId, persisted: true, kind };
      }
      case 'qwen/session/recordTextElements': {
        const sessionId = params['sessionId'];
        const content = params['content'];
        const textElements = params['textElements'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        if (typeof content !== 'string' || !Array.isArray(textElements)) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid user text elements payload',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        await session.assertCanStartTurn();
        const recording = session.getConfig().getChatRecordingService();
        if (!recording) {
          throw RequestError.internalError(
            undefined,
            'Chat recording service unavailable',
          );
        }
        await recording.recordUserTextElements({ content, textElements });
        return { sessionId, persisted: true };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionTitle: {
        const sessionId = params['sessionId'];
        const initial =
          params['displayName'] === undefined &&
          params['initialDisplayName'] !== undefined;
        const displayName =
          params[initial ? 'initialDisplayName' : 'displayName'];
        const titleSource = params['titleSource'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        if (typeof displayName !== 'string') {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing displayName',
          );
        }
        if (displayName.length > SESSION_TITLE_MAX_LENGTH) {
          throw RequestError.invalidParams(
            undefined,
            `Title too long (max ${SESSION_TITLE_MAX_LENGTH} chars)`,
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const source =
          initial || titleSource === 'auto'
            ? ('auto' as const)
            : ('manual' as const);
        const recording = session.getConfig().getChatRecordingService();
        let ok = false;
        if (recording) {
          ok = initial
            ? await recording.recordInitialTitle(displayName)
            : await recording.recordCustomTitle(displayName, source);
        }
        return { sessionId, displayName, titleSource: source, persisted: ok };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionParent: {
        const sessionId = params['sessionId'];
        const parentSessionId = params['parentSessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        if (
          typeof parentSessionId !== 'string' ||
          parentSessionId.length === 0
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing parentSessionId',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const recording = session.getConfig().getChatRecordingService();
        let ok = false;
        if (recording) {
          // Awaited: `recordParentSession` resolves only once the record is
          // durably written, so `persisted` never claims success for a write
          // that silently failed.
          // 日本語: await する。`recordParentSession` は記録が確実に書き込まれた時点でのみ resolve するので、
          // `persisted` が黙って失敗した書き込みについて成功を主張することはない。
          ok = await recording.recordParentSession(parentSessionId);
        }
        return { sessionId, parentSessionId, persisted: ok };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionSource: {
        const sessionId = params['sessionId'];
        const sourceType = params['sourceType'];
        const sourceId = params['sourceId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const source = parseSessionSource(sourceType, sourceId);
        if ('error' in source || source.sourceType === undefined) {
          throw RequestError.invalidParams(
            undefined,
            'error' in source ? source.error : 'Invalid or missing sourceType',
          );
        }
        if (isReservedStandaloneSessionSourceType(source.sourceType)) {
          const standaloneSession = this.sessionOrThrow(sessionId);
          if (
            params[DAEMON_OWNED_STANDALONE_CREATION_KEY] !== true ||
            this.privateParentState !== 'trusted' ||
            !isReservedStandaloneSessionSourceType(
              standaloneSession.getConfig().getSessionSourceType(),
            )
          ) {
            throw RequestError.invalidParams(
              undefined,
              '`standalone` is reserved for daemon-owned session creation',
            );
          }
        }
        const session = this.sessionOrThrow(sessionId);
        if (
          source.sourceType === AGENT_HOST_SESSION_SOURCE_TYPE &&
          (!this.isTrustedManagedParent() ||
            session.getConfig().getSessionSourceType() !==
              AGENT_HOST_SESSION_SOURCE_TYPE)
        ) {
          throw RequestError.invalidParams(
            undefined,
            '`agent-host` is reserved for daemon-owned host creation',
          );
        }
        if (isCompatibleLiveSessionSource(source)) {
          await session.enableLiveScreenContext();
        }
        const recording = session.getConfig().getChatRecordingService();
        let ok = false;
        if (recording) {
          ok = await recording.recordSessionSource(
            source.sourceType,
            source.sourceId,
          );
        }
        return {
          sessionId,
          sourceType: source.sourceType,
          ...(source.sourceId !== undefined
            ? { sourceId: source.sourceId }
            : {}),
          persisted: ok,
          ...(!ok
            ? {
                reason: recording
                  ? 'write_not_confirmed'
                  : 'recording_unavailable',
              }
            : {}),
        };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionLiveConversation: {
        const sessionId = params['sessionId'];
        const active = params['active'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        if (typeof active !== 'boolean') {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing active state',
          );
        }
        await this.sessionOrThrow(sessionId).setLiveConversationActive(active);
        return { sessionId, active };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionLiveTranscript: {
        const sessionId = params['sessionId'];
        const entries = params['entries'];
        const model = params['model'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        if (
          typeof model !== 'string' ||
          model.length === 0 ||
          model.length > 256
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing realtime model',
          );
        }
        if (!Array.isArray(entries) || entries.length > 128) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid realtime transcript entries',
          );
        }
        const transcript: Array<{
          role: 'user' | 'assistant';
          text: string;
        }> = [];
        let totalLength = 0;
        for (const entry of entries) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            throw RequestError.invalidParams(
              undefined,
              'Invalid realtime transcript entry',
            );
          }
          const role = (entry as Record<string, unknown>)['role'];
          const text = (entry as Record<string, unknown>)['text'];
          if (
            (role !== 'user' && role !== 'assistant') ||
            typeof text !== 'string' ||
            text.length === 0 ||
            text.length > 32_768
          ) {
            throw RequestError.invalidParams(
              undefined,
              'Invalid realtime transcript entry',
            );
          }
          totalLength += text.length;
          if (totalLength > 131_072) {
            throw RequestError.invalidParams(
              undefined,
              'Realtime transcript is too large',
            );
          }
          transcript.push({ role, text });
        }
        await this.sessionOrThrow(sessionId).appendLiveConversationTranscript(
          transcript,
          model,
        );
        return { sessionId, persisted: transcript.length };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionBackgroundNotification: {
        const sessionId = params['sessionId'];
        const displayText = params['displayText'];
        const modelText = params['modelText'];
        const taskId = params['taskId'];
        const status = params['status'];
        const kind = params['kind'];
        const toolUseId = params['toolUseId'];
        const label = params['label'];
        const fromSession = params['fromSession'];
        const sourceSessionId = isObjectRecord(fromSession)
          ? fromSession['sessionId']
          : undefined;
        const sourceWorkspaceCwd = isObjectRecord(fromSession)
          ? fromSession['workspaceCwd']
          : undefined;
        const sentMessageContext = params['sentMessageContext'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        if (
          typeof displayText !== 'string' ||
          displayText.length === 0 ||
          displayText.length > 8_192
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing background notification displayText',
          );
        }
        if (
          typeof modelText !== 'string' ||
          modelText.length === 0 ||
          modelText.length > 32_768
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing background notification modelText',
          );
        }
        if (
          typeof taskId !== 'string' ||
          taskId.length === 0 ||
          taskId.length > 256
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing background notification taskId',
          );
        }
        if (
          status !== 'completed' &&
          status !== 'failed' &&
          status !== 'cancelled'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid background notification status',
          );
        }
        if (kind !== 'agent') {
          throw RequestError.invalidParams(
            undefined,
            'Invalid background notification kind',
          );
        }
        if (
          toolUseId !== undefined &&
          (typeof toolUseId !== 'string' ||
            toolUseId.length === 0 ||
            toolUseId.length > 256)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid background notification toolUseId',
          );
        }
        if (
          label !== undefined &&
          (typeof label !== 'string' ||
            label.trim().length === 0 ||
            label.length > 256)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid background notification label',
          );
        }
        if (
          fromSession !== undefined &&
          (typeof sourceSessionId !== 'string' ||
            !sourceSessionId ||
            sourceSessionId.length > 256 ||
            typeof sourceWorkspaceCwd !== 'string' ||
            !sourceWorkspaceCwd ||
            sourceWorkspaceCwd.length > 4_096)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid background notification source session',
          );
        }
        const closingTag = '</task-notification>';
        if (
          sentMessageContext !== undefined &&
          (fromSession === undefined ||
            typeof sentMessageContext !== 'string' ||
            sentMessageContext.length > MAX_EXTERNAL_RECORD_TEXT_LENGTH ||
            !modelText.startsWith('<task-notification>') ||
            !modelText.endsWith(closingTag))
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid background notification sent message context',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const result = await session.enqueueBackgroundNotification({
          displayText,
          modelText,
          ...(typeof sentMessageContext === 'string'
            ? { sentMessageContext }
            : {}),
          taskId,
          status,
          kind,
          ...(typeof toolUseId === 'string' ? { toolUseId } : {}),
          ...(typeof label === 'string' ? { label } : {}),
          ...(typeof sourceSessionId === 'string' &&
          typeof sourceWorkspaceCwd === 'string'
            ? {
                structured: {
                  fromSession: {
                    sessionId: sourceSessionId,
                    workspaceCwd: sourceWorkspaceCwd,
                  },
                },
              }
            : {}),
        });
        return { sessionId, accepted: result.accepted };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionExternalRecord: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const request = parseSessionExternalRecordParams(params);
        if (typeof request === 'string') {
          throw RequestError.invalidParams(undefined, request);
        }
        const session = this.sessionOrThrow(sessionId);
        try {
          const result = await session.appendExternalRecord(request);
          return {
            sessionId,
            recordId: result.recordId,
            created: result.created,
            ...(result.deferred ? { deferred: true } : {}),
          };
        } catch (error) {
          // A Managed session's log has no mapping for these records
          // (`ManagedSessionRecordSink.canCarry`); say so in a form the
          // daemon can branch on instead of an opaque internal error.
          // 日本語: Managed セッションのログにはこれらの記録の対応付けが無い（`ManagedSessionRecordSink.canCarry`）。
          // 不透明な内部エラーではなく、デーモンが分岐できる形でそれを伝える。
          if (
            error instanceof Error &&
            (error as { code?: unknown }).code ===
              'managed_session_record_refused'
          ) {
            throw RequestError.invalidParams(
              { errorKind: 'managed_session_unsupported' },
              'Session agents are not supported in managed sessions.',
            );
          }
          throw error;
        }
      }
      case SERVE_CONTROL_EXT_METHODS.sessionClose: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const rawDrainTimeoutMs = params['drainTimeoutMs'];
        if (
          rawDrainTimeoutMs !== undefined &&
          (typeof rawDrainTimeoutMs !== 'number' ||
            !Number.isSafeInteger(rawDrainTimeoutMs) ||
            rawDrainTimeoutMs < 1 ||
            rawDrainTimeoutMs > 2_147_483_647)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid session close drain timeout',
          );
        }
        const cancelReason = params['cancelReason'];
        if (cancelReason !== undefined && cancelReason !== 'user') {
          throw RequestError.invalidParams(
            undefined,
            'Invalid session close cancellation reason',
          );
        }
        const operationId = params['retirementOperationId'];
        if (
          operationId !== undefined &&
          (typeof operationId !== 'string' ||
            operationId.length !== 36 ||
            params['requireFlush'] !== true ||
            params[ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM] !== true ||
            cancelReason !== undefined)
        )
          throw RequestError.invalidParams(
            undefined,
            'Invalid strict retirement request',
          );
        const outcome = await this.closeStoredSession(sessionId, {
          retirement: operationId !== undefined,
          ...(cancelReason === 'user' ? { cancelReason } : {}),
          requireFlush: params['requireFlush'] === true,
          onlyIfUnheld: params[ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM] === true,
          ...(typeof rawDrainTimeoutMs === 'number'
            ? { drainTimeoutMs: rawDrainTimeoutMs }
            : {}),
        });
        // `holds` rides along only on a refusal, so the response every existing
        // caller already parses keeps its exact shape.
        // 日本語: `holds` は拒否時にだけ付けるので、既存の呼び出し元が解析しているレスポンスの形はそのまま保たれる。
        return {
          sessionId,
          closed: outcome.closed,
          ...(outcome.closed ? {} : { holds: outcome.holds }),
          ...(outcome.retirementUnavailable
            ? { retirementUnavailable: true }
            : {}),
          ...(operationId === undefined
            ? {}
            : { retirementOperationId: operationId }),
        };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionCd: {
        const sessionId = params['sessionId'];
        const targetPath = params['path'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        if (
          typeof targetPath !== 'string' ||
          targetPath.length === 0 ||
          !path.isAbsolute(targetPath) ||
          targetPath.includes('\0')
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing path (must be an absolute path)',
          );
        }
        const managedRelocation = params['managedRelocation'];
        if (
          managedRelocation !== undefined &&
          managedRelocation !== 'live-conversation'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid managed relocation capability',
          );
        }
        const conversationDirectoryExpectation =
          parseConversationDirectoryExpectation(
            params['conversationDirectoryExpectation'],
          );
        if (
          conversationDirectoryExpectation !== undefined &&
          managedRelocation !== 'live-conversation'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Managed conversation directory expectation requires managed relocation',
          );
        }
        const allowedRoots = params['allowedRoots'];

        const session = this.sessionOrThrow(sessionId);
        const config = session.getConfig();
        // A Managed session's Runtime worker is bound to the directory the
        // session was admitted in, where M3 judged it.
        // 日本語: Managed セッションの Runtime ワーカーは、セッションが受け入れられたディレクトリ（M3 が判定した
        // 場所）に結び付いているので、cd は未対応として拒否する。
        if (config.getSessionExecutionEngine?.() === 'managed') {
          throw RequestError.invalidParams(
            { errorKind: 'unsupported_operation' },
            'A Managed session cannot change its directory.',
          );
        }
        const standalone = isReservedStandaloneSessionSourceType(
          config.getSessionSourceType(),
        );
        if (
          standalone &&
          (managedRelocation !== 'live-conversation' ||
            conversationDirectoryExpectation === undefined)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Standalone relocation requires an exact managed directory expectation',
          );
        }
        if (conversationDirectoryExpectation !== undefined) {
          if (
            this.privateParentState !== 'trusted' ||
            conversationDirectoryExpectation.canonicalSessionId !==
              normalizeSessionIdForLookup(sessionId) ||
            !Array.isArray(allowedRoots) ||
            allowedRoots.length !== 1 ||
            typeof allowedRoots[0] !== 'string' ||
            !isSameConversationPath(
              allowedRoots[0],
              conversationDirectoryExpectation.root.canonicalPath,
            ) ||
            !isSameConversationPath(
              targetPath,
              conversationDirectoryExpectation.child.canonicalPath,
            )
          ) {
            throw managedConversationDirectoryError(false);
          }
          await assertManagedConversationDirectoryIdentity(
            conversationDirectoryExpectation,
          );
        }

        // Restrictive sandbox check
        // 日本語: 制限付きサンドボックスかどうかの確認
        if (config.isRestrictiveSandbox()) {
          throw new RequestError(-32003, 'Restrictive sandbox mode active', {
            errorKind: 'restrictive_sandbox',
          });
        }

        // Verify directory exists
        // 日本語: ディレクトリが存在するか確認する
        let stats;
        try {
          stats = await fs.stat(targetPath);
        } catch {
          if (conversationDirectoryExpectation !== undefined) {
            throw managedConversationDirectoryError(true);
          }
          throw new RequestError(-32002, `Directory not found: ${targetPath}`, {
            errorKind: 'directory_not_found',
            path: targetPath,
          });
        }
        if (!stats.isDirectory()) {
          if (conversationDirectoryExpectation !== undefined) {
            throw managedConversationDirectoryError(false);
          }
          throw new RequestError(-32002, `Not a directory: ${targetPath}`, {
            errorKind: 'directory_not_found',
            path: targetPath,
          });
        }

        // Canonicalize path
        // 日本語: パスを正規化する（シンボリックリンクを解決した実パスにする）
        let canonicalPath: string;
        try {
          canonicalPath = await fs.realpath(targetPath);
        } catch (error) {
          if (conversationDirectoryExpectation !== undefined) {
            throw managedConversationDirectoryError(
              (error as NodeJS.ErrnoException).code === 'ENOENT',
            );
          }
          throw error;
        }

        let containmentRoots = allowedRoots;
        let managedTrustAllowed = false;
        if (managedRelocation === 'live-conversation') {
          if (this.privateParentState !== 'trusted') {
            throw RequestError.invalidParams(
              undefined,
              'Live managed relocation requires a trusted private ACP parent',
            );
          }
          if (
            !Array.isArray(allowedRoots) ||
            allowedRoots.length !== 1 ||
            typeof allowedRoots[0] !== 'string' ||
            !path.isAbsolute(allowedRoots[0]) ||
            allowedRoots[0].includes('\0')
          ) {
            throw RequestError.invalidParams(
              undefined,
              'Live managed relocation requires one absolute allowed root',
            );
          }

          const rootPath = allowedRoots[0];
          let rootBefore: Stats;
          let canonicalRoot: string;
          let rootAfter: Stats;
          try {
            rootBefore = await fs.lstat(rootPath);
            canonicalRoot = await fs.realpath(rootPath);
            rootAfter = await fs.lstat(canonicalRoot);
          } catch {
            if (conversationDirectoryExpectation !== undefined) {
              throw managedConversationDirectoryError(false);
            }
            throw new RequestError(
              -32004,
              'Live managed relocation requires an owner-only allowed root',
              { errorKind: 'containment_violation', path: rootPath },
            );
          }
          if (
            !isOwnerOnlyDirectory(rootBefore) ||
            !isOwnerOnlyDirectory(rootAfter) ||
            !isSameDirectoryIdentity(rootBefore, rootAfter) ||
            (conversationDirectoryExpectation !== undefined &&
              (!isSameConversationPath(
                canonicalRoot,
                conversationDirectoryExpectation.root.canonicalPath,
              ) ||
                !hasExpectedManagedDirectoryIdentity(
                  rootAfter,
                  conversationDirectoryExpectation.root,
                )))
          ) {
            if (conversationDirectoryExpectation !== undefined) {
              throw managedConversationDirectoryError(false);
            }
            throw new RequestError(
              -32004,
              'Live managed relocation requires an owner-only allowed root',
              { errorKind: 'containment_violation', path: rootPath },
            );
          }

          let targetBefore: Stats;
          let targetAfter: Stats;
          try {
            targetBefore = await fs.lstat(targetPath);
            targetAfter = await fs.lstat(canonicalPath);
          } catch (error) {
            if (conversationDirectoryExpectation !== undefined) {
              throw managedConversationDirectoryError(
                (error as NodeJS.ErrnoException).code === 'ENOENT',
              );
            }
            throw new RequestError(
              -32004,
              'Live managed relocation requires an owner-only direct child',
              { errorKind: 'containment_violation', path: canonicalPath },
            );
          }
          const relativeTarget = path.relative(canonicalRoot, canonicalPath);
          if (
            !isOwnerOnlyDirectory(targetBefore) ||
            !isOwnerOnlyDirectory(targetAfter) ||
            !isSameDirectoryIdentity(targetBefore, targetAfter) ||
            (conversationDirectoryExpectation !== undefined &&
              (!isSameConversationPath(
                canonicalPath,
                conversationDirectoryExpectation.child.canonicalPath,
              ) ||
                !hasExpectedManagedDirectoryIdentity(
                  targetAfter,
                  conversationDirectoryExpectation.child,
                ))) ||
            relativeTarget.length === 0 ||
            relativeTarget.startsWith('..') ||
            path.isAbsolute(relativeTarget) ||
            relativeTarget.includes(path.sep)
          ) {
            if (conversationDirectoryExpectation !== undefined) {
              throw managedConversationDirectoryError(false);
            }
            throw new RequestError(
              -32004,
              'Live managed relocation requires an owner-only direct child',
              { errorKind: 'containment_violation', path: canonicalPath },
            );
          }

          let rootFinal: Stats;
          try {
            rootFinal = await fs.lstat(canonicalRoot);
          } catch {
            if (conversationDirectoryExpectation !== undefined) {
              throw managedConversationDirectoryError(false);
            }
            throw new RequestError(
              -32004,
              'Live managed relocation allowed root changed during validation',
              { errorKind: 'containment_violation', path: canonicalRoot },
            );
          }
          if (
            !isOwnerOnlyDirectory(rootFinal) ||
            !isSameDirectoryIdentity(rootFinal, rootAfter) ||
            (conversationDirectoryExpectation !== undefined &&
              !hasExpectedManagedDirectoryIdentity(
                rootFinal,
                conversationDirectoryExpectation.root,
              ))
          ) {
            if (conversationDirectoryExpectation !== undefined) {
              throw managedConversationDirectoryError(false);
            }
            throw new RequestError(
              -32004,
              'Live managed relocation allowed root changed during validation',
              { errorKind: 'containment_violation', path: canonicalRoot },
            );
          }
          containmentRoots = [canonicalRoot];
          managedTrustAllowed = true;
        }

        // Server-controlled containment check (worktree create/restore).
        // Must run BEFORE the no-op check: a no-op cd to a directory
        // outside the allowed roots must still be rejected.
        // 日本語: サーバー側が制御する封じ込めチェック（worktree の作成/復元時）。何もしない cd の判定より「前に」
        // 実行する必要がある。許可されたルートの外への無操作 cd も拒否しなければならないため。
        if (Array.isArray(containmentRoots) && containmentRoots.length > 0) {
          const contained = containmentRoots.some((root: unknown) => {
            if (typeof root !== 'string') return false;
            const rel = path.relative(root, canonicalPath);
            return !rel.startsWith('..') && !path.isAbsolute(rel);
          });
          if (!contained) {
            if (conversationDirectoryExpectation !== undefined) {
              throw managedConversationDirectoryError(false);
            }
            throw new RequestError(
              -32004,
              `Path outside allowed roots: ${canonicalPath}`,
              { errorKind: 'containment_violation', path: canonicalPath },
            );
          }
        }

        const previousCwd = config.getTargetDir();
        let trustValidated = false;
        const validateTrust = () => {
          if (
            managedTrustAllowed ||
            // Folder-trust enablement is bound to the workspace this session
            // was admitted under: `config.getFolderTrust()` is
            // `security.folderTrust.enabled` from that workspace, set once at
            // construction and never moved by `relocateWorkingDirectory`.
            // Deliberately NOT the process-wide `this.settings` cache (holds
            // another workspace's value in a multi-workspace daemon — the bug
            // this fixes), and deliberately NOT a live re-read keyed on the
            // current cwd: a cd moves `targetDir` into a subdirectory that
            // carries no `.qwen/settings.json`, so a cwd-keyed read resolves
            // disabled after the first cd and disarms the gate for the rest of
            // the session. `security.folderTrust.enabled` is `requiresRestart`,
            // so binding it at admission matches its declared semantics.
            // 日本語: フォルダ信頼の有効/無効は、このセッションが受け入れられたワークスペースに結び付く。
            // `config.getFolderTrust()` はそのワークスペースの `security.folderTrust.enabled` で、構築時に 1 回
            // 設定され、`relocateWorkingDirectory` でも変わらない。意図的にプロセス全体の `this.settings` キャッシュ
            // （複数ワークスペースのデーモンでは別ワークスペースの値を持つ — これが直したバグ）は使わず、また現在の
            // cwd をキーに読み直すこともしない。cd は `targetDir` を `.qwen/settings.json` の無いサブディレクトリへ
            // 移すので、cwd キーの読み取りは最初の cd の後に「無効」と解決され、セッションの残りの間ゲートを
            // 無力化してしまう。`security.folderTrust.enabled` は `requiresRestart`（再起動が必要な設定）なので、
            // 受け入れ時に結び付けるのは宣言された意味と一致する。
            !config.getFolderTrust()
          ) {
            trustValidated = true;
            return;
          }
          const trustedFolders = loadTrustedFolders();
          if (trustedFolders.isPathTrusted(canonicalPath) !== true) {
            throw new RequestError(
              -32001,
              `Directory not trusted: ${canonicalPath}`,
              { errorKind: 'directory_not_trusted', path: canonicalPath },
            );
          }
          trustValidated = true;
        };
        if (canonicalPath !== previousCwd) {
          validateTrust();
        }

        const releaseGate = await beginSessionCloseAfterCurrentGate(
          session,
          SESSION_DRAIN_TIMEOUT_MS,
        );
        const cwdEpoch = this.workflowAncestorTrustCwdEpochs.get(config) ?? 0;
        this.workflowAncestorTrustCwdEpochs.set(config, cwdEpoch + 1);
        let cwdRestored = false;
        try {
          const settledPreviousCwd = config.getTargetDir();
          if (
            canonicalPath === settledPreviousCwd &&
            conversationDirectoryExpectation === undefined
          ) {
            cwdRestored = true;
            return {
              previousCwd: settledPreviousCwd,
              newCwd: canonicalPath,
              warnings: [],
            };
          }
          if (!trustValidated) {
            validateTrust();
          }

          session.hardSuspendTodoStopGuard();
          await waitForSessionDrain(
            session.waitForActiveTurnsToSettle(),
            SESSION_DRAIN_TIMEOUT_MS,
            'close',
          );
          if (
            conversationDirectoryExpectation !== undefined &&
            session.hasStandaloneRelocationBlockers()
          ) {
            throw new RequestError(
              -32602,
              'Cannot relocate while standalone background work is active',
              { errorKind: 'session_busy' },
            );
          }

          // Relocate working directory (skip process.chdir and artifact
          // migration for ACP — storage stays at the bound workspace so
          // branch/load/lifecycle paths remain consistent).
          // 日本語: 作業ディレクトリを移動する（ACP では process.chdir と成果物の移行は省く。storage は結び付いた
          // ワークスペースのまま残り、branch/load/ライフサイクルの各経路の整合が保たれる）。
          // 【補足】1 プロセスに複数セッションがあるため、プロセス全体の cwd（process.chdir）は変えない。
          const warnings: string[] = [];
          const relocation = await config.relocateWorkingDirectory(
            canonicalPath,
            canonicalPath,
            { skipProcessChdir: true, skipArtifactMigration: true },
          );
          if (conversationDirectoryExpectation !== undefined) {
            await assertManagedConversationDirectoryIdentity(
              conversationDirectoryExpectation,
            );
            session.installPendingManagedConversationBinding(
              conversationDirectoryExpectation,
              () =>
                assertManagedConversationDirectoryIdentity(
                  conversationDirectoryExpectation,
                ),
            );
          }
          if (relocation.memoryRefreshError) {
            warnings.push(
              `Memory refresh failed: ${
                relocation.memoryRefreshError instanceof Error
                  ? relocation.memoryRefreshError.message
                  : String(relocation.memoryRefreshError)
              }`,
            );
          }
          if (relocation.mcpRefreshError) {
            warnings.push(
              `MCP refresh failed: ${
                relocation.mcpRefreshError instanceof Error
                  ? relocation.mcpRefreshError.message
                  : String(relocation.mcpRefreshError)
              }`,
            );
          }

          try {
            await config
              .getLlmClient()
              ?.addWorkingDirectoryChangedContext(
                settledPreviousCwd,
                canonicalPath,
              );
          } catch (error) {
            warnings.push(
              `Model context refresh failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }

          cwdRestored = true;
          return {
            previousCwd: settledPreviousCwd,
            newCwd: canonicalPath,
            warnings,
          };
        } finally {
          this.workflowAncestorTrustCwdEpochs.set(config, cwdEpoch + 2);
          releaseGate();
          if (cwdRestored) session.releaseAutomaticWorkAfterCwdRestore();
        }
      }
      case SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingCommit:
      case SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingRelease: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        if (this.privateParentState !== 'trusted') {
          throw RequestError.invalidParams(
            undefined,
            'Managed conversation binding requires a trusted private ACP parent',
          );
        }
        const expectation = parseConversationDirectoryExpectation(
          params['conversationDirectoryExpectation'],
        );
        if (
          expectation === undefined ||
          expectation.canonicalSessionId !==
            normalizeSessionIdForLookup(sessionId)
        ) {
          throw managedConversationDirectoryError(false);
        }
        const session = this.sessionOrThrow(sessionId);
        if (
          !isReservedStandaloneSessionSourceType(
            session.getConfig().getSessionSourceType(),
          )
        ) {
          throw managedConversationDirectoryError(false);
        }
        await assertManagedConversationDirectoryIdentity(expectation);
        if (
          method ===
          SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingCommit
        ) {
          await session.commitManagedConversationBinding(expectation);
          return { sessionId, committed: true };
        }
        await session.releaseManagedConversationBinding(expectation);
        return { sessionId, released: true };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionApprovalMode: {
        const sessionId = params['sessionId'];
        const mode = params['mode'];
        const planMode = params['planMode'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        if (
          typeof mode !== 'string' ||
          !APPROVAL_MODES.includes(mode as ApprovalMode)
        ) {
          throw RequestError.invalidParams(
            undefined,
            `Invalid approval mode; allowed: ${APPROVAL_MODES.join(', ')}`,
          );
        }
        if (
          planMode !== undefined &&
          (typeof planMode !== 'boolean' || mode === ApprovalMode.PLAN)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'planMode must be a boolean with a non-plan execution mode',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const config = session.getConfig();
        const previous = config.getApprovalMode();
        try {
          if (typeof planMode === 'boolean') {
            config.setPlanMode(planMode, mode as ApprovalMode);
          } else {
            config.setApprovalMode(mode as ApprovalMode);
          }
        } catch (err) {
          // `TrustGateError` is the core's structured rejection for
          // untrusted-folder + privileged-mode. We re-raise it as a
          // JSON-RPC error whose `data.errorKind` is the literal the
          // bridge looks for to reconstruct a typed `TrustGateError` on
          // the daemon side (JSON-RPC strips the class name across the
          // wire). Other errors propagate unchanged.
          // 日本語: `TrustGateError` は「信頼されていないフォルダ＋特権モード」に対する core の構造化された拒否。
          // JSON-RPC はクラス名を通信路の向こうへ運べないので、ブリッジがデーモン側で型付きの `TrustGateError` を
          // 復元するために探すリテラルを `data.errorKind` に入れた JSON-RPC エラーとして投げ直す。他のエラーは
          // そのまま伝播させる。
          if (err instanceof Error && err.name === 'TrustGateError') {
            throw new RequestError(-32003, err.message, {
              errorKind: 'trust_gate',
            });
          }
          throw err;
        }
        const current = config.getApprovalMode();
        if (current === 'plan') {
          if (previous !== 'plan') {
            session.clearActiveTodoPlanRevision();
          }
          session.clearTodoStopGuardTrust();
        } else if (previous === 'plan') {
          session.clearActiveTodoPlanRevision();
        }
        return {
          previous,
          current,
          ...(current === ApprovalMode.PLAN
            ? {
                planExecutionMode:
                  config.getPlanExecutionMode?.() ?? config.getPrePlanMode?.(),
              }
            : {}),
        };
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow: {
        const enabled = params['enabled'];
        if (typeof enabled !== 'boolean') {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing Session Workflow setting',
          );
        }
        // Same-value guard: the settings POST routes push the post-write
        // *effective* value, and a system-scope settings file can shadow a
        // workspace write, so the effective value can equal the override
        // already pinned here. Re-applying would clear every live session's
        // active plan revision even though the gate never changed (the
        // workspaceReload twin above guards its no-op case the same way).
        // This only covers the already-pinned case: on the first write the
        // override is still `undefined`, so the per-session no-op decision
        // inside applySessionWorkflowOverrideToLiveSessions catches a first
        // write whose pushed value matches what live sessions already derive
        // from settings.
        // 日本語: 同値ガード: 設定の POST ルートは書き込み後の「実効」値を送ってくるが、システムスコープの設定
        // ファイルがワークスペースの書き込みを覆い隠すことがあるので、実効値がここで既に固定済みの上書き値と等しい
        // 場合がある。再適用すると、ゲートが変わっていないのに全稼働中セッションの実行中プランのリビジョンを
        // 消してしまう（上の workspaceReload の対になる処理も、無操作の場合を同じ方法でガードしている）。これが
        // 扱うのは既に固定済みの場合だけ。最初の書き込みでは上書き値はまだ `undefined` なので、送られた値が
        // 稼働中セッションが設定から導く値と同じ最初の書き込みは、applySessionWorkflowOverrideToLiveSessions 内の
        // セッションごとの無操作判定が捕まえる。
        if (this.sessionWorkflowEnabledOverride === enabled) {
          return { enabled, sessionsUpdated: 0 };
        }
        const sessionsUpdated =
          this.applySessionWorkflowOverrideToLiveSessions(enabled);
        return { enabled, sessionsUpdated };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionLanguage: {
        const sessionId = params['sessionId'];
        const language = params['language'];
        const syncOutputLanguage = params['syncOutputLanguage'] === true;

        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const allowedLanguages = [
          ...SUPPORTED_LANGUAGES.map((l) => l.code),
          'auto',
        ];
        if (
          typeof language !== 'string' ||
          !allowedLanguages.includes(language)
        ) {
          throw RequestError.invalidParams(
            undefined,
            `Invalid language; must be one of: ${allowedLanguages.join(', ')}`,
          );
        }

        const session = this.sessionOrThrow(sessionId);

        try {
          await setLanguageAsync(language);
        } catch (err) {
          debugLogger.warn('setLanguageAsync failed:', err);
          throw new RequestError(
            -32603,
            `Failed to switch UI language: ${err instanceof Error ? err.message : String(err)}`,
          );
        }

        const resolvedLanguage = getCurrentLanguage();

        try {
          this.settings.setValue(
            SettingScope.User,
            'general.language',
            language,
          );
        } catch (err) {
          debugLogger.warn('Failed to persist UI language setting:', err);
        }

        let outputLanguage: string | null = null;
        let refreshed = false;

        if (syncOutputLanguage) {
          const settingValue = resolveOutputLanguageOrPreserveAuto(language);

          let fileWriteOk = false;
          try {
            writeOutputLanguageAndRegisterPath(
              settingValue,
              session.getConfig(),
            );
            fileWriteOk = true;
          } catch (err) {
            debugLogger.warn('Failed to write output-language.md:', err);
          }

          if (fileWriteOk) {
            try {
              this.settings.setValue(
                SettingScope.User,
                'general.outputLanguage',
                settingValue,
              );
            } catch (err) {
              debugLogger.warn(
                'Failed to persist output language setting:',
                err,
              );
            }
            const writtenPath =
              session.getConfig().getOutputLanguageFilePath() ??
              getOutputLanguageFilePath();
            const allSessions = [...this.sessions.values()];
            const results = await Promise.allSettled(
              allSessions.map(async (s) => {
                const cfg = s.getConfig();
                let sessionPath: string | undefined;
                try {
                  sessionPath = cfg.getOutputLanguageFilePath();
                  if (sessionPath && sessionPath !== writtenPath) {
                    updateOutputLanguageFile(settingValue, sessionPath);
                  }
                  if (!sessionPath) {
                    writeOutputLanguageAndRegisterPath(settingValue, cfg);
                  }
                } catch (err) {
                  debugLogger.warn(
                    `Failed to write output-language.md for session ${s.getId()} (path=${sessionPath ?? 'global-default'}):`,
                    err,
                  );
                }
                await cfg.refreshHierarchicalMemory();
                await cfg.getLlmClient()?.refreshSystemInstruction();
              }),
            );
            const failedCount = results.filter(
              (r) => r.status === 'rejected',
            ).length;
            if (failedCount > 0) {
              debugLogger.warn(
                `Language refresh failed for ${failedCount}/${results.length} session(s)`,
              );
            }
            refreshed = results.length === 0 || failedCount === 0;
          }
          outputLanguage = fileWriteOk ? settingValue : null;
        }

        return { language: resolvedLanguage, outputLanguage, refreshed };
      }
      case SERVE_CONTROL_EXT_METHODS.userLanguage: {
        // Sessionless counterpart of `sessionLanguage`. The daemon process
        // already persisted `general.language` / `general.outputLanguage`
        // and the global output-language.md before fanning out, so this
        // handler performs no settings or file writes — doing them here
        // would race the daemon and sibling runtimes on the shared user
        // settings file. Project-bound output-language files are left
        // alone: those sessions keep their override.
        // 日本語: `sessionLanguage` のセッション無し版。デーモンプロセスは一斉通知の前に `general.language` /
        // `general.outputLanguage` とグローバルの output-language.md を既に永続化しているので、このハンドラは設定や
        // ファイルの書き込みを一切しない（ここで書くと、共有のユーザー設定ファイルをめぐってデーモンや兄弟の
        // ランタイムと競合する）。プロジェクトに結び付いた output-language ファイルには触れず、それらのセッションは
        // 自分の上書き値を保つ。
        const language = params['language'];
        const syncOutputLanguage = params['syncOutputLanguage'] === true;

        const allowedLanguages = [
          ...SUPPORTED_LANGUAGES.map((l) => l.code),
          'auto',
        ];
        if (
          typeof language !== 'string' ||
          !allowedLanguages.includes(language)
        ) {
          throw RequestError.invalidParams(
            undefined,
            `Invalid language; must be one of: ${allowedLanguages.join(', ')}`,
          );
        }

        try {
          await setLanguageAsync(language);
        } catch (err) {
          debugLogger.warn('setLanguageAsync failed:', err);
          throw new RequestError(
            -32603,
            `Failed to switch UI language: ${err instanceof Error ? err.message : String(err)}`,
          );
        }

        const resolvedLanguage = getCurrentLanguage();

        // Pick up what the daemon just persisted so this process stops
        // serving a stale merged view.
        // 日本語: デーモンが今永続化した内容を取り込み、このプロセスが古い統合ビューを返し続けないようにする。
        this.settings.reloadScopeFromDisk(SettingScope.User);
        if (params['scope'] === 'workspace') {
          this.settings.reloadScopeFromDisk(SettingScope.Workspace);
        }

        // UI-language-only switches do not change the system instruction;
        // refresh sessions only when the output language moved.
        // 日本語: UI 言語だけの切り替えはシステム指示を変えないので、出力言語が変わったときだけセッションを更新する。
        let sessions = 0;
        let failed = 0;
        if (syncOutputLanguage) {
          const allSessions = [...this.sessions.values()];
          const results = await Promise.allSettled(
            allSessions.map(async (s) => {
              const cfg = s.getConfig();
              await cfg.refreshHierarchicalMemory();
              await cfg.getLlmClient()?.refreshSystemInstruction();
            }),
          );
          sessions = results.length;
          failed = results.filter((r) => r.status === 'rejected').length;
          if (failed > 0) {
            debugLogger.warn(
              `User language refresh failed for ${failed}/${results.length} session(s)`,
            );
          }
        }

        return { language: resolvedLanguage, sessions, failed };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionRecap: {
        // Generate a one-sentence "where did I leave off" summary.
        // Best-effort: returns `null` on short history or model failure.
        // 日本語: 「どこまでやったか」を 1 文で要約する（リキャップ）。ベストエフォートで、履歴が短いか
        // モデルが失敗したら `null` を返す。
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        debugLogger.debug(`recap ext-method received for session=${sessionId}`);
        const session = this.sessionOrThrow(sessionId);
        session.assertHistoryContextAvailable();
        const config = session.getConfig();
        // v1: no cross-process abort plumbing. The bridge does not listen
        // for HTTP client disconnect and no AbortSignal is threaded through
        // the ext-method, so the LLM call in this child always runs to
        // completion. The only ceilings are the bridge's 60s
        // `SESSION_RECAP_TIMEOUT_MS` backstop and the transport-closed race
        // against ACP channel death. Acceptable because recap is short
        // (single-attempt side-query, `maxOutputTokens: 300`). A future
        // request-id-based cancel ext-method can plumb a real signal
        // end-to-end if the bandwidth cost ever becomes an issue.
        // 日本語: v1: プロセスをまたぐ中断の配線は無い。ブリッジは HTTP クライアントの切断を監視せず、ext メソッドにも
        // AbortSignal が通っていないので、この子プロセスでの LLM 呼び出しは必ず最後まで走る。上限はブリッジの 60 秒の
        // `SESSION_RECAP_TIMEOUT_MS` という最終防衛と、ACP チャネル終了に伴う「トランスポート切断」との競合だけ。
        // リキャップは短い（1 回限りのサイドクエリ、`maxOutputTokens: 300`）ので許容できる。帯域のコストが問題に
        // なれば、将来リクエスト ID ベースのキャンセル用 ext メソッドで本物のシグナルを端から端まで通せる。
        const recap = await generateSessionRecap(
          config,
          new AbortController().signal,
        );
        debugLogger.debug(
          `recap ext-method completed for session=${sessionId} result=${recap ? `len=${recap.length}` : 'null'}`,
        );
        return { sessionId, recap };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionGenerationStart: {
        const sessionId = params['sessionId'];
        const requestId = params['requestId'];
        const prompt = params['prompt'];
        const purpose = params['purpose'];
        if (
          typeof sessionId !== 'string' ||
          typeof requestId !== 'string' ||
          typeof prompt !== 'string' ||
          prompt.trim().length === 0 ||
          Buffer.byteLength(prompt, 'utf8') > GENERATION_MAX_PROMPT_BYTES ||
          (purpose !== undefined && purpose !== 'btw') ||
          (purpose === 'btw' && prompt.length > BTW_MAX_INPUT_LENGTH)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid generation request',
          );
        }
        if (this.generationControllers.has(requestId)) {
          throw RequestError.invalidParams(
            undefined,
            'Duplicate generation requestId',
          );
        }

        const session = this.sessionOrThrow(sessionId);
        const controller = new AbortController();
        this.generationControllers.set(requestId, { sessionId, controller });
        const signal = AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(
            purpose === 'btw' ? BTW_STREAM_TIMEOUT_MS : GENERATION_TIMEOUT_MS,
          ),
        ]);
        try {
          const emit = async (event: GenerationEvent) => {
            await this.connection.extNotification(
              'qwen/notify/session/generation/event',
              { v: 1, sessionId, requestId, event },
            );
          };
          const result =
            purpose === 'btw'
              ? await executeBtwGeneration(
                  session.getConfig(),
                  prompt,
                  signal,
                  emit,
                )
              : await executeGeneration(
                  session.getConfig(),
                  requestId,
                  prompt,
                  signal,
                  emit,
                );
          return { sessionId, requestId, ...result };
        } finally {
          this.generationControllers.delete(requestId);
        }
      }
      case SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel: {
        const sessionId = params['sessionId'];
        const requestId = params['requestId'];
        if (typeof sessionId !== 'string' || typeof requestId !== 'string') {
          throw RequestError.invalidParams(
            undefined,
            'Invalid generation cancellation request',
          );
        }
        const generation = this.generationControllers.get(requestId);
        const cancelled = generation?.sessionId === sessionId;
        if (cancelled) {
          generation.controller.abort();
          this.generationControllers.delete(requestId);
        }
        return { sessionId, requestId, cancelled };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionBtw: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const question = params['question'];
        if (
          typeof question !== 'string' ||
          !question.trim() ||
          question.length > BTW_MAX_INPUT_LENGTH
        ) {
          throw RequestError.invalidParams(
            undefined,
            `Invalid or missing question (max ${BTW_MAX_INPUT_LENGTH} chars)`,
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const childSignal = AbortSignal.timeout(BTW_CHILD_TIMEOUT_MS);
        const result = await getBtwSession(session.getConfig()).ask(
          question.trim(),
          { signal: childSignal },
        ).done;
        if (result.kind === 'cancelled' && childSignal.aborted) {
          throw RequestError.internalError(
            undefined,
            'Side question timed out after 55s',
          );
        }
        if (result.kind === 'failed') throw result.cause;
        if (result.kind === 'unavailable') {
          debugLogger.debug(`btw: no cacheSafeParams for session=${sessionId}`);
        }
        return {
          sessionId,
          answer:
            result.kind === 'answered'
              ? result.response
              : result.kind === 'tool-call'
                ? formatBtwToolCallNotice(result.toolName)
                : null,
        };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionForkAgent: {
        if (
          this.managedToolInvocationGuard &&
          this.externalToolGuardProviderAttached
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Managed external tool guard v1 does not support /fork.',
          );
        }
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const directive =
          typeof params['directive'] === 'string' ? params['directive'] : '';
        const trimmed = directive.trim();
        if (!trimmed) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing directive',
          );
        }

        const session = this.sessionOrThrow(sessionId);
        const config = session.getConfig();
        if (!config.getModel()) {
          throw RequestError.invalidParams(undefined, 'No model configured.');
        }

        let hasHistory = false;
        try {
          hasHistory =
            (config.getLlmClient().getHistoryShallow() ?? []).length > 0;
        } catch (error) {
          debugLogger.debug('Failed to read history before /fork:', error);
        }
        if (!hasHistory) {
          throw RequestError.invalidParams(
            undefined,
            'Cannot fork before the first conversation turn.',
          );
        }

        const agentTool = config.getToolRegistry().getTool(ToolNames.AGENT);
        if (!agentTool) {
          throw RequestError.invalidParams(
            undefined,
            'The agent tool is unavailable; cannot fork.',
          );
        }

        const description = deriveForkDescription(trimmed);
        const agentParams: AgentParams = {
          description,
          prompt: trimmed,
          subagent_type: FORK_SUBAGENT_TYPE,
          run_in_background: true,
        };
        const result = await agentTool
          .build(agentParams)
          .execute(new AbortController().signal);
        if (hasFailedDisplayStatus(result?.returnDisplay)) {
          const reason =
            typeof result.llmContent === 'string' && result.llmContent.trim()
              ? result.llmContent.trim()
              : 'the background agent could not be started.';
          throw RequestError.invalidParams(
            undefined,
            `Failed to launch fork: ${reason}`,
          );
        }

        try {
          config.getLlmClient().addHistory({
            role: 'user',
            parts: [
              {
                text: `User launched a background fork via /fork. Directive (truncated): ${truncateForkDirectiveForHistory(
                  trimmed,
                )}`,
              },
            ],
          });
        } catch (error) {
          debugLogger.debug('Failed to record fork event in history:', error);
        }

        return { sessionId, description, launched: true };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionModRow: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        return await this.sessionOrThrow(sessionId).askModRow(
          params['component'],
          params['props'],
        );
      }
      case SERVE_CONTROL_EXT_METHODS.sessionShellHistory: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const command = params['command'];
        if (typeof command !== 'string') {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing command',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const config = session.getConfig();
        const llmClient = config.getLlmClient()!;
        const outputText =
          typeof params['output'] === 'string' ? params['output'] : '';
        llmClient.addHistory({
          role: 'user',
          parts: [
            {
              text: `I ran the following shell command:\n\`\`\`sh\n${command}\n\`\`\`\n\nThis produced the following result:\n\`\`\`\n${outputText}\n\`\`\``,
            },
          ],
        });
        return { sessionId, injected: true };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionTaskCancel: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const taskId = params['taskId'];
        if (typeof taskId !== 'string' || taskId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing taskId',
          );
        }
        const source = params['source'];
        if (source !== undefined && source !== 'cron' && source !== 'wakeup') {
          throw RequestError.invalidParams(
            undefined,
            'source must be "cron" or "wakeup"',
          );
        }
        const taskKind = params['taskKind'];
        if (
          taskKind !== 'agent' &&
          taskKind !== 'shell' &&
          taskKind !== 'monitor' &&
          taskKind !== 'workflow' &&
          taskKind !== 'cron'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'taskKind must be "agent", "shell", "monitor", "workflow", or "cron"',
          );
        }
        if (taskKind !== 'cron' && source !== undefined) {
          throw RequestError.invalidParams(
            undefined,
            'source is valid only for taskKind "cron"',
          );
        }
        debugLogger.info(
          `sessionTaskCancel requested sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind}`,
        );
        const session = this.sessionOrThrow(sessionId);
        const config = session.getConfig();
        switch (taskKind) {
          case 'agent': {
            const task = config.getBackgroundTaskRegistry().get(taskId);
            if (
              !task ||
              (task.status !== 'running' && task.status !== 'paused')
            ) {
              const reason = task ? 'not_running' : 'not_found';
              debugLogger.info(
                `sessionTaskCancel skipped sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} reason=${reason} status=${task?.status ?? 'missing'}`,
              );
              return { cancelled: false, reason, status: task?.status };
            }
            if (task.status === 'paused') {
              config.getBackgroundTaskRegistry().abandon(taskId);
            } else {
              config.getBackgroundTaskRegistry().cancel(taskId);
            }
            debugLogger.info(
              `sessionTaskCancel completed sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} status=${task.status}`,
            );
            return { cancelled: true, status: task.status };
          }
          case 'shell': {
            const task = config.getBackgroundShellRegistry().get(taskId);
            if (!task || task.status !== 'running') {
              const reason = task ? 'not_running' : 'not_found';
              debugLogger.info(
                `sessionTaskCancel skipped sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} reason=${reason} status=${task?.status ?? 'missing'}`,
              );
              return { cancelled: false, reason, status: task?.status };
            }
            config.getBackgroundShellRegistry().requestCancel(taskId);
            debugLogger.info(
              `sessionTaskCancel completed sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} status=${task.status}`,
            );
            return { cancelled: true, status: task.status };
          }
          case 'monitor': {
            const task = config.getMonitorRegistry().get(taskId);
            if (!task || task.status !== 'running') {
              const reason = task ? 'not_running' : 'not_found';
              debugLogger.info(
                `sessionTaskCancel skipped sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} reason=${reason} status=${task?.status ?? 'missing'}`,
              );
              return { cancelled: false, reason, status: task?.status };
            }
            config.getMonitorRegistry().cancel(taskId);
            debugLogger.info(
              `sessionTaskCancel completed sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} status=${task.status}`,
            );
            return { cancelled: true, status: task.status };
          }
          case 'workflow': {
            if (!this.canUseWorkflowControls(config)) {
              return { cancelled: false, reason: 'disabled' };
            }
            const registry = config.getWorkflowRunRegistry();
            const task = registry.get(taskId);
            // A reserved-but-unregistered run has no entry yet: the runner
            // is still loading its script or replaying its journal. The
            // liveness gate already treats that window as live; cancel
            // must too, or the client is told "not_found" about a run it
            // can see starting, and cannot stop it until it registers.
            // A retry reuses its runId, so during ITS starting window the
            // old terminal entry is still there — a live reservation
            // shadowed by a terminal entry is the same starting run, not
            // a "not_running" one.
            // 日本語: 予約済みだが未登録の実行にはまだエントリが無い（ランナーがスクリプトを読み込み中か、ジャーナルを
            // 再生中）。生存判定ゲートはその期間を既に「生存中」と扱っているので、キャンセルも同様に扱う必要がある。
            // そうしないとクライアントは開始しつつあるのが見えている実行について "not_found" と言われ、登録されるまで
            // 止められない。retry は runId を再利用するので、その開始期間中は古い終了済みエントリがまだ残っている。
            // 終了済みエントリに隠れた生存中の予約は、同じ開始中の実行であって "not_running" ではない。
            if (
              (!task || isTerminalWorkflowStatus(task.status)) &&
              registry.isStarting?.(taskId)
            ) {
              registry.cancelStarting(taskId);
              debugLogger.info(
                `sessionTaskCancel completed sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} status=starting`,
              );
              return { cancelled: true, status: 'cancelled' };
            }
            if (
              !task ||
              (task.status !== 'running' &&
                task.status !== 'pausing' &&
                task.status !== 'paused')
            ) {
              const reason = task ? 'not_running' : 'not_found';
              debugLogger.info(
                `sessionTaskCancel skipped sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} reason=${reason} status=${task?.status ?? 'missing'}`,
              );
              return { cancelled: false, reason, status: task?.status };
            }
            const handle = registry.getHandle(taskId);
            registry.cancel(taskId, Date.now());
            if (handle) await handle.completion;
            debugLogger.info(
              `sessionTaskCancel completed sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} status=${task.status}`,
            );
            return { cancelled: true, status: task.status };
          }
          case 'cron': {
            if (!config.isCronEnabled?.()) {
              return { cancelled: false, reason: 'disabled' };
            }
            const scheduler = config.getCronScheduler?.();
            const candidates =
              scheduler
                ?.list?.()
                .filter(
                  (item) =>
                    item.id === taskId &&
                    (source === undefined ||
                      (source === 'wakeup'
                        ? item.cronExpr === '@wakeup'
                        : item.cronExpr !== '@wakeup')),
                ) ?? [];
            const job =
              candidates.find((item) => !item.durable) ??
              candidates.find((item) => item.durable);
            if (!job) {
              debugLogger.info(
                `sessionTaskCancel skipped sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} source=${source ?? 'legacy'} reason=not_found`,
              );
              return { cancelled: false, reason: 'not_found' };
            }
            if (job.durable) {
              debugLogger.info(
                `sessionTaskCancel skipped sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} source=${source ?? 'legacy'} reason=not_session_scoped`,
              );
              return { cancelled: false, reason: 'not_session_scoped' };
            }
            if (
              source === undefined &&
              candidates.filter((item) => !item.durable).length > 1
            ) {
              return { cancelled: false, reason: 'ambiguous' };
            }
            const deleted =
              job.cronExpr === '@wakeup'
                ? scheduler!.cancelWakeup(taskId)
                : scheduler!.cancelSessionCron(taskId);
            debugLogger.info(
              `sessionTaskCancel completed sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} deleted=${deleted}`,
            );
            return { cancelled: deleted };
          }
          default: {
            const exhaustive: never = taskKind;
            throw new Error(`Unhandled task kind: ${exhaustive}`);
          }
        }
      }
      case SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const taskId = params['taskId'];
        if (typeof taskId !== 'string' || taskId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing taskId',
          );
        }
        const action = params['action'];
        if (
          action !== 'pause' &&
          action !== 'resume' &&
          action !== 'retry' &&
          action !== 'rerun' &&
          action !== 'delete-history' &&
          action !== 'run-saved' &&
          action !== 'run-script'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'action must be "pause", "resume", "retry", "rerun", "delete-history", "run-saved", or "run-script"',
          );
        }
        // What the two start actions run with. A retry or rerun replays the
        // original run's own args and `sourceRef` — that is what keeps it the
        // same run — so anything sent alongside those actions is ignored.
        // 日本語: 2 つの開始アクション（run-saved / run-script）が使う入力。retry と rerun は元の実行自身の args と
        // `sourceRef` を再利用する（それが「同じ実行」であり続ける理由）ので、それらのアクションと一緒に送られた値は無視する。
        const startInput: Omit<WorkflowParams, 'run_in_background'> = {
          // `args` is any JSON value, `null` included, so presence decides.
          // 日本語: `args` は `null` を含む任意の JSON 値なので、キーの有無で判定する。
          // 【補足】`Omit<T, K>` は型 T からプロパティ K を除いた型を作るユーティリティ型。
          ...(Object.hasOwn(params, 'args') ? { args: params['args'] } : {}),
          ...(params['sourceRef'] !== undefined
            ? { sourceRef: params['sourceRef'] as WorkflowSourceRef }
            : {}),
        };
        const session = this.sessionOrThrow(sessionId);
        const config = session.getConfig();
        if (!this.canUseWorkflowControls(config)) {
          return { changed: false };
        }
        // `taskId` is a run id for the control actions, a definition name for
        // `run-saved` and the caller's own start key for `run-script`. Each
        // namespace claims separately, so one cannot block another; within a
        // namespace, a second concurrent start of the same key is refused.
        // 日本語: `taskId` は、制御アクションでは実行 ID、`run-saved` では定義名、`run-script` では呼び出し元自身の開始キー。
        // 名前空間ごとに別々に排他権を取るので互いをブロックせず、同じ名前空間内では同じキーの並行した 2 回目の開始を拒否する。
        const mutationClaim =
          action === 'run-saved'
            ? getWorkflowTaskMutationKey(config, taskId, 'saved')
            : action === 'run-script'
              ? getWorkflowTaskMutationKey(config, taskId, 'script')
              : getWorkflowTaskMutationKey(config, taskId);
        if (action === 'delete-history') {
          // Recovery treats a held mutation lock as a live run.
          // 日本語: 復旧処理は、保持中の変更ロックを生存中の実行とみなす。
          await claimInterruptedWorkflowRun(config, taskId);
          const attempt = await tryWithWorkflowTaskMutation(
            mutationClaim,
            async () => {
              const changed = await session.deleteWorkflowHistory(taskId);
              if (changed) {
                // Every session shares the one store: drop the sibling
                // registries' terminal entries too, or a retry from a
                // sibling re-persists the just-deleted run — and mark the
                // deletion in each sibling's history, or a sibling refresh
                // that began reading the directory before this delete
                // landed merges the stale listing and republishes the run.
                // 日本語: 全セッションが 1 つのストアを共有している。兄弟セッションのレジストリの終了済みエントリも消す
                // （そうしないと兄弟からの retry が削除したばかりの実行を再び永続化する）。さらに各兄弟の履歴に削除を
                // 記録する（そうしないと、この削除の前にディレクトリを読み始めた兄弟の再読み込みが古い一覧を統合し、
                // 実行を再公開してしまう）。
                for (const [siblingId, sibling] of this.sessions) {
                  if (siblingId === sessionId) continue;
                  sibling
                    .getConfig()
                    .getWorkflowRunRegistry()
                    .removeTerminal(taskId);
                  sibling.noteExternalWorkflowDeletion(taskId);
                }
              }
              return { changed };
            },
          );
          if (!attempt.acquired) {
            return { changed: false };
          }
          return attempt.value;
        }
        const registry = config.getWorkflowRunRegistry();
        if (action === 'run-saved') {
          const attempt = await tryWithWorkflowTaskMutation(
            mutationClaim,
            async () => {
              const savedWorkflow = (
                await listSavedWorkflows(config).catch((error: unknown) => {
                  debugLogger.warn(
                    'Saved workflow discovery failed while starting a saved workflow:',
                    error,
                  );
                  return [];
                })
              ).find((entry) => entry.name === taskId);
              if (!savedWorkflow) return { changed: false };
              const workflowTool = config
                .getToolRegistry()
                .getTool(ToolNames.WORKFLOW);
              if (!isSessionOwnedWorkflowTool(workflowTool)) {
                throw RequestError.invalidParams(
                  undefined,
                  'The workflow tool is unavailable; cannot run this saved workflow.',
                );
              }
              const result = await startSessionOwnedWorkflow(
                workflowTool,
                { ...startInput, scriptPath: savedWorkflow.scriptPath },
                savedWorkflow.name,
              );
              const startedTask = result.workflowRunId
                ? registry.get(result.workflowRunId)
                : undefined;
              return startedTask
                ? {
                    changed: true,
                    status: startedTask.status,
                    taskId: startedTask.runId,
                  }
                : { changed: false };
            },
          );
          if (!attempt.acquired) {
            return { changed: false };
          }
          return attempt.value;
        }
        if (action === 'run-script') {
          const script = params['script'];
          if (typeof script !== 'string' || script.length === 0) {
            throw RequestError.invalidParams(
              { errorKind: 'workflow_invalid_params' },
              '`script` is required for the "run-script" action',
            );
          }
          const attempt = await tryWithWorkflowTaskMutation(
            mutationClaim,
            async () => {
              const workflowTool = config
                .getToolRegistry()
                .getTool(ToolNames.WORKFLOW);
              if (!isSessionOwnedWorkflowTool(workflowTool)) {
                throw RequestError.invalidParams(
                  undefined,
                  'The workflow tool is unavailable; cannot run this script.',
                );
              }
              const result = await startSessionOwnedWorkflow(
                workflowTool,
                { ...startInput, script },
                // No definition name: a caller-supplied script is named by its
                // own `export const meta`, which is where the run's label
                // comes from when no saved workflow backs it.
                // 日本語: 定義名は渡さない。呼び出し元が渡したスクリプトは自身の `export const meta` で名前が付き、
                // 保存済みワークフローが背後に無い場合の実行ラベルはそこから取られる。
                undefined,
              );
              const startedTask = result.workflowRunId
                ? registry.get(result.workflowRunId)
                : undefined;
              return startedTask
                ? {
                    changed: true,
                    status: startedTask.status,
                    taskId: startedTask.runId,
                  }
                : { changed: false };
            },
          );
          if (!attempt.acquired) {
            return { changed: false };
          }
          return attempt.value;
        }
        const task = registry.get(taskId);
        if (!task && (action === 'retry' || action === 'rerun')) {
          return this.restartWorkflowRunFromHistory(
            sessionId,
            config,
            action,
            taskId,
            mutationClaim,
          );
        }
        if (!task) return { changed: false };
        if (action === 'retry' || action === 'rerun') {
          // A retry reuses its runId over the one journal/snapshot store
          // every session shares, so "failed with no handle" in THIS
          // session's registry is not enough: a sibling may have retried
          // it already and be running it now — the task-global claim is
          // released as soon as the background start returns, while the
          // run is still live. Two runners on one runId interleave the
          // journal and race the snapshot write. Checked synchronously
          // beside canStart — no await precedes the claim — so the answer
          // cannot go stale before the claim is taken.
          // 日本語: retry は全セッションが共有する 1 つのジャーナル/スナップショットのストア上で runId を再利用する。
          // だから「このセッションのレジストリでハンドル無しで失敗」だけでは不十分で、兄弟セッションが既に retry して
          // 今まさに実行中かもしれない（タスク全体の排他権はバックグラウンド開始が返った時点で解放されるが、実行は
          // まだ生きている）。1 つの runId に 2 つのランナーが走るとジャーナルが混ざり、スナップショットの書き込みが
          // 競合する。canStart の隣で同期的に確認する（排他権の取得前に await が無い）ので、権利を取る前に答えが
          // 古くなることはない。
          // 【補足】JavaScript はシングルスレッドで、await を挟まない限り他の処理が割り込まないことを利用している。
          const liveElsewhere =
            action === 'retry' &&
            (registry.isStarting?.(taskId) === true ||
              this.isWorkflowRunLiveOutsideSession(sessionId, taskId));
          const canStart =
            action === 'retry'
              ? task.status === 'failed' &&
                !registry.getHandle(taskId) &&
                !liveElsewhere
              : task.status === 'completed' ||
                task.status === 'failed' ||
                task.status === 'cancelled';
          const savedScriptPath = task.scriptPath;
          if (!canStart || (!task.script && !savedScriptPath)) {
            return { changed: false, status: task.status };
          }
          const attempt = await tryWithWorkflowTaskMutation(mutationClaim, () =>
            this.startWorkflowRestart(config, action, {
              runId: task.runId,
              status: task.status,
              script: task.script,
              ...(savedScriptPath ? { scriptPath: savedScriptPath } : {}),
              args: task.args,
              ...(task.sourceRef ? { sourceRef: task.sourceRef } : {}),
              ...(task.workflowName ? { workflowName: task.workflowName } : {}),
            }),
          );
          if (!attempt.acquired) {
            return { changed: false, status: task.status };
          }
          return attempt.value;
        }
        const changed =
          action === 'pause' ? registry.pause(taskId) : registry.resume(taskId);
        return { changed, status: task.status };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionGoalClear: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const config = session.getConfig();
        let runtime;
        try {
          runtime = await config.getGoalRuntimeReady();
        } catch (error) {
          if (!(error instanceof GoalPersistenceUnavailableError)) throw error;
          // No persistence means no goal to clear. Answering honestly beats
          // failing the request: `general.chatRecording: false` is a config
          // choice, and a sticky `recoveryError` from a malformed transcript
          // record would otherwise break clear for this session forever.
          // 日本語: 永続化が無ければ消すべきゴールも無い。リクエストを失敗させるより正直に答える方がよい。
          // `general.chatRecording: false` は設定上の選択であり、壊れたトランスクリプト記録による消えない
          // `recoveryError` があると、そうしなければこのセッションのクリアが永久に失敗し続けてしまう。
          debugLogger.info(
            `sessionGoalClear sessionId=${sessionId} cleared=false (goal persistence unavailable)`,
          );
          return {
            cleared: false,
            condition: undefined,
            snapshot: emptyGoalSnapshot(),
          };
        }
        const before = runtime.getSnapshot();
        const goal = before.goal;
        const response = goal
          ? await runtime.dispatch({
              action: 'clear',
              expectedGoalId: goal.goalId,
              expectedRevision: goal.revision,
            })
          : { snapshot: before };
        debugLogger.info(
          `sessionGoalClear sessionId=${sessionId} cleared=${!!goal} objective=${goal?.objective ?? '(none)'}`,
        );
        return {
          cleared: !!goal,
          condition: goal?.objective,
          snapshot: response.snapshot,
        };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionGoalControl: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const request = parseGoalControlRequest(params['request']);
        if (!request) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing Goal control request',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const response = await dispatchGoalControl(
          session.getConfig(),
          request,
        );
        return { snapshot: response.snapshot };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionGoalGet: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        let snapshot: GoalSnapshotV2;
        try {
          snapshot = (
            await session.getConfig().getGoalRuntimeReady()
          ).getSnapshot();
        } catch (error) {
          if (!(error instanceof GoalPersistenceUnavailableError)) throw error;
          // A session that cannot persist goals has no goal, which is a
          // perfectly describable state. Rejecting instead would make
          // `GET /goals` drop this session on every poll and report it as
          // unreachable, which reads as a wedged child rather than a config.
          // 日本語: ゴールを永続化できないセッションはゴールを持たない、というのは十分に説明可能な状態。代わりに拒否すると、
          // `GET /goals` がポーリングのたびにこのセッションを落として到達不能と報告し、設定の問題ではなく子プロセスが
          // 固まったように見えてしまう。
          snapshot = emptyGoalSnapshot();
        }
        const activeGoal =
          snapshot.goal?.status === 'active' ? snapshot.goal : null;
        return {
          snapshot,
          active: activeGoal
            ? {
                condition: activeGoal.objective,
                iterations: activeGoal.turnCount,
                setAt: activeGoal.createdAt,
                ...(activeGoal.lastReason !== undefined
                  ? { lastReason: activeGoal.lastReason }
                  : {}),
              }
            : null,
        };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionTurnStatus: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const rawPromptId = params['promptId'];
        if (
          rawPromptId !== undefined &&
          (typeof rawPromptId !== 'string' || rawPromptId.length === 0)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing promptId',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const readSettledTurnResult = async () => {
          try {
            await session.getConfig().getChatRecordingService()?.flush();
          } catch {
            // Read the last durable snapshot after a best-effort flush.
            // 日本語: ベストエフォートでフラッシュした後、最後に永続化されたスナップショットを読む。
          }
          let reader: SessionTranscriptReader | undefined;
          try {
            reader = new SessionTranscriptReader(cwd);
            const turnResult = await findSettledTurnResult(
              reader,
              sessionId,
              typeof rawPromptId === 'string' ? rawPromptId : undefined,
              cwd,
            );
            return {
              v: 1,
              sessionId,
              turnResult: turnResult ?? null,
            };
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
              // Transcript file not written yet (no settled turn
              // persisted). Scoped to the read so an unrelated ENOENT
              // (settings/runtime resolution) still surfaces.
              // 日本語: トランスクリプトファイルがまだ書かれていない（決着したターンが永続化されていない）。判定は
              // 読み取り処理に限定しているので、無関係な ENOENT（設定/ランタイムの解決）は引き続き表面化する。
              return { v: 1, sessionId, turnResult: null };
            }
            if (
              error instanceof SessionTranscriptSnapshotUnavailableError &&
              reader
            ) {
              try {
                const transcript = await fs.stat(
                  reader.getSessionFilePath(sessionId),
                );
                if (transcript.size === 0) {
                  return { v: 1, sessionId, turnResult: null };
                }
              } catch (statError) {
                if ((statError as NodeJS.ErrnoException).code === 'ENOENT') {
                  return { v: 1, sessionId, turnResult: null };
                }
              }
            }
            if (error instanceof InvalidSessionTranscriptCursorError) {
              throw new RequestError(-32602, error.message, {
                errorKind: 'invalid_transcript_cursor',
              });
            }
            if (error instanceof SessionTranscriptSnapshotUnavailableError) {
              throw new RequestError(-32010, error.message, {
                errorKind: 'transcript_snapshot_unavailable',
                sessionId,
              });
            }
            if (error instanceof SessionTranscriptTooLargeError) {
              throw new RequestError(-32011, error.message, {
                errorKind: 'transcript_too_large',
                sessionId,
                snapshotSize: error.snapshotSize,
                maxBytes: error.maxBytes,
                ...(error.dimension !== 'snapshot'
                  ? { dimension: error.dimension }
                  : {}),
                ...(error.measuredBytes !== undefined
                  ? { measuredBytes: error.measuredBytes }
                  : {}),
                ...(error.retryable !== undefined
                  ? { retryable: error.retryable }
                  : {}),
              });
            }
            if (error instanceof SessionTranscriptPageTooLargeError) {
              throw new RequestError(-32012, error.message, {
                errorKind: 'transcript_page_too_large',
                sessionId,
                pageBytes: error.pageBytes,
                maxBytes: error.maxBytes,
              });
            }
            throw error;
          }
        };
        return await this.runWithPinnedRuntimeBaseDirForRequest(
          cwd,
          readSettledTurnResult,
        );
      }
      case SERVE_CONTROL_EXT_METHODS.sessionFeedback: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const promptId = params['promptId'];
        if (typeof promptId !== 'string' || promptId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing promptId',
          );
        }
        const rating = params['rating'];
        if (rating !== 'up' && rating !== 'down') {
          throw RequestError.invalidParams(
            undefined,
            "`rating` must be 'up' or 'down'",
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const config = session.getConfig();
        const settings = loadSettingsCached(this.sessionWorkspaceRoot(config));
        if (settings.merged.ui?.enableUserFeedback === false) {
          return { recorded: false };
        }
        // Explicit enum mapping: the TUI dialog casts its option ordinals
        // (GOOD:1, BAD:2, FINE:3) straight into this BAD=1/FINE=2/GOOD=3
        // enum, rotating every rating. Never reuse that cast here.
        // 日本語: 列挙値は明示的に対応付ける。TUI のダイアログは選択肢の序数（GOOD:1, BAD:2, FINE:3）をそのまま
        // BAD=1/FINE=2/GOOD=3 の列挙型にキャストしており、評価がすべてずれている。ここでそのキャストを流用してはならない。
        // 【補足】指摘されている TUI 側のキャストは packages/cli/src/ui/hooks/useFeedbackDialog.ts の submitFeedback()
        // にある `rating as UserFeedbackRating`（FEEDBACK_OPTIONS の GOOD=1 をそのまま渡すので core の BAD=1 になる）。
        // 本ファイルの実装はこのコメントどおり明示的に対応付けており、差異は無い。
        const mappedRating =
          rating === 'up' ? UserFeedbackRating.GOOD : UserFeedbackRating.BAD;
        logUserFeedback(
          config,
          new UserFeedbackEvent(
            config.getSessionId(),
            mappedRating,
            config.getModel(),
            config.getApprovalMode(),
            promptId,
          ),
        );
        return { recorded: true };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionContinue: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const result = await session.continueLastTurn(
          typeof params['confirmCancellation'] === 'string'
            ? params['confirmCancellation']
            : undefined,
        );
        debugLogger.info(
          `sessionContinue sessionId=${sessionId} accepted=${result.accepted} interruption=${result.interruption}`,
        );
        return result;
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd: {
        const request = readRuntimeMcpAddRequest(params);
        const result = await addRuntimeMcpServer(
          getRuntimeMcpManager(this.config),
          request,
        );
        await Promise.all(
          this.getActiveSessions().map(async (session) => {
            const sessionManager = session
              .getConfig()
              .getToolRegistry()
              ?.getMcpClientManager();
            if (!sessionManager) return;
            try {
              await sessionManager.addRuntimeMcpServer(
                request.name,
                request.config,
                request.runtimeClientId,
              );
            } catch (sessionErr) {
              debugLogger.warn(
                `workspaceMcpRuntimeAdd: failed to add runtime MCP server ` +
                  `'${request.name}' to active session ${session.getConfig().getSessionId()}: ` +
                  `${
                    sessionErr instanceof Error
                      ? sessionErr.message
                      : String(sessionErr)
                  }`,
              );
            }
          }),
        );
        return result;
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove: {
        const request = readRuntimeMcpRequest(params);
        const result = await getRuntimeMcpManager(
          this.config,
        ).removeRuntimeMcpServer(request.name, request.runtimeClientId);
        // Mirror of the add fan-out (#5626): the runtime server was also
        // registered on each active session's manager, so deregistering it
        // must tear it down there too — otherwise an active session keeps a
        // stale client-hosted server (and its WS-bound SDK transport) alive
        // after the extension is gone. Best-effort + additive: per-session
        // failures are logged, never failing the deregistration; no active
        // sessions ⇒ no-op.
        // 日本語: 追加時の一斉適用（#5626）の対になる処理。ランタイムサーバーは稼働中の各セッションのマネージャーにも
        // 登録されたので、登録解除時もそこで停止させる必要がある。そうしないと、拡張機能が消えた後も稼働中セッションが
        // 古いクライアントホスト型サーバー（と WebSocket に結び付いた SDK トランスポート）を生かし続ける。ベストエフォート
        // かつ追加的: セッションごとの失敗はログに残すだけで登録解除は失敗させず、稼働中セッションが無ければ何もしない。
        await Promise.all(
          this.getActiveSessions().map(async (session) => {
            const sessionManager = session
              .getConfig()
              .getToolRegistry()
              ?.getMcpClientManager();
            if (!sessionManager) return;
            try {
              await sessionManager.removeRuntimeMcpServer(
                request.name,
                request.runtimeClientId,
              );
            } catch (sessionErr) {
              debugLogger.warn(
                `workspaceMcpRuntimeRemove: failed to remove runtime MCP server ` +
                  `'${request.name}' from active session ${session.getConfig().getSessionId()}: ` +
                  `${
                    sessionErr instanceof Error
                      ? sessionErr.message
                      : String(sessionErr)
                  }`,
              );
            }
          }),
        );
        return result as unknown as Record<string, unknown>;
      }
      case SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        return addRuntimeMcpServer(
          getRuntimeMcpManager(session.getConfig()),
          readRuntimeMcpAddRequest(params),
        );
      }
      case SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const request = readRuntimeMcpRequest(params);
        const result = await getRuntimeMcpManager(
          session.getConfig(),
        ).removeRuntimeMcpServer(request.name, request.runtimeClientId);
        return result as unknown as Record<string, unknown>;
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceExtensionsRefresh: {
        const sessionId = params['sessionId'] as string;
        const rawRefreshBootstrap = params['refreshBootstrap'];
        const rawSkillsOnly = params['skillsOnly'];
        if (rawSkillsOnly !== undefined && typeof rawSkillsOnly !== 'boolean') {
          throw RequestError.invalidParams(
            undefined,
            'skillsOnly must be a boolean',
          );
        }
        const skillsOnly = rawSkillsOnly === true;
        if (
          rawRefreshBootstrap !== undefined &&
          typeof rawRefreshBootstrap !== 'boolean'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'refreshBootstrap must be a boolean',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const config = session.getConfig();
        const extensionManager = config.getExtensionManager();
        const errors: unknown[] = [];
        const runRefresh = async (refresh: () => Promise<unknown>) => {
          try {
            await refresh();
          } catch (error) {
            errors.push(error);
          }
        };
        if (skillsOnly) {
          await runRefresh(async () => session.reloadSkillSettings());
        }
        await runRefresh(async () => await extensionManager.refreshCache());
        if (skillsOnly) {
          await runRefresh(
            async () =>
              await config
                .getSkillManager()
                ?.refreshCache({ throwOnError: true }),
          );
        } else {
          await runRefresh(async () => await extensionManager.refreshTools());
        }
        const bootstrapConfig = this.config;
        if (rawRefreshBootstrap !== false && bootstrapConfig !== config) {
          await runRefresh(
            async () => await this.refreshBootstrapExtensionStatus(skillsOnly),
          );
        }
        const discoveryConfig = this.workspaceMcpDiscoveryConfig;
        if (!skillsOnly && discoveryConfig && discoveryConfig !== config) {
          const discoveryExtensionManager =
            discoveryConfig.getExtensionManager();
          await runRefresh(
            async () => await discoveryExtensionManager.refreshCache(),
          );
          await runRefresh(
            async () => await discoveryExtensionManager.refreshTools(),
          );
        }
        await runRefresh(
          async () => await config.getLlmClient()?.refreshSystemInstruction(),
        );
        await runRefresh(async () =>
          skillsOnly
            ? await session.refreshSkillsFromSettings({
                reloadSettings: false,
                notifyConfigChanged: false,
              })
            : await session.sendAvailableCommandsUpdate(),
        );
        if (errors.length > 0) {
          const details = errors
            .map((error) =>
              error instanceof Error ? error.message : String(error),
            )
            .join('; ');
          throw new AggregateError(
            errors,
            `Extension runtime refresh failed: ${details}`,
          );
        }
        return { ok: true };
      }
      case 'deleteSession': {
        const sessionId = params['sessionId'] as string;
        if (!sessionId || !SESSION_ID_RE.test(sessionId)) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        // Per-request settings, not the "latest loaded" this.settings cache:
        // another workspace's advanced.runtimeOutputDir would point this
        // destructive lookup at the wrong runtime root — silently returning
        // success:false for a session that exists, or deleting a stale
        // same-id copy under the wrong root.
        // 日本語: 「最後に読み込んだもの」キャッシュの this.settings ではなく、リクエスト単位の設定を使う。別ワークスペースの
        // advanced.runtimeOutputDir だと、この破壊的な検索が誤ったランタイムルートを指し、存在するセッションに対して黙って
        // success:false を返したり、誤ったルート下の同じ ID の古いコピーを削除したりしてしまう。
        const success = await this.runWithPinnedRuntimeBaseDirForRequest(
          cwd,
          async (requestSettings) => {
            const worktreeRoot = requestSettings?.merged?.worktree?.root;
            const sessionService =
              worktreeRoot !== undefined
                ? new SessionService(cwd, { worktreeRoot })
                : new SessionService(cwd);
            return sessionService.removeSession(sessionId);
          },
        );
        if (success) {
          fireSessionDeleteHook(this.config, sessionId, debugLogger);
        }
        return { success };
      }
      case 'renameSession': {
        const sessionId = params['sessionId'] as string;
        const title = params['title'] as string;
        if (!sessionId || !SESSION_ID_RE.test(sessionId)) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        if (!title || typeof title !== 'string') {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing title',
          );
        }
        if (title.length > SESSION_TITLE_MAX_LENGTH) {
          throw RequestError.invalidParams(
            undefined,
            `Title too long (max ${SESSION_TITLE_MAX_LENGTH} chars)`,
          );
        }
        // When the target session is currently live in this process, route
        // through its ChatRecordingService so the in-memory `currentCustomTitle`
        // stays in sync. Writing directly to disk via SessionService here
        // would leave the live recording's cache stale; the next title
        // re-anchor (every 32KB of writes) or finalize() would re-emit the
        // old title and silently revert the rename. The disk-only path
        // remains for the dead-session case (e.g., another client renaming
        // a session that isn't active in this process).
        // 日本語: 対象セッションがこのプロセスで稼働中なら、その ChatRecordingService 経由で処理し、メモリ上の
        // `currentCustomTitle` を同期させる。ここで SessionService から直接ディスクに書くと稼働中の記録のキャッシュが
        // 古いまま残り、次のタイトル再固定（書き込み 32KB ごと）や finalize() が古いタイトルを再出力して、改名を黙って
        // 元に戻してしまう。ディスクのみの経路は、稼働していないセッションの場合（別のクライアントが、このプロセスで
        // 稼働中でないセッションを改名するなど）のために残す。
        const liveRecording = this.sessions
          .get(sessionId)
          ?.getConfig()
          .getChatRecordingService();
        if (liveRecording) {
          const ok = await liveRecording.recordCustomTitle(title, 'manual');
          return { success: ok };
        }
        // Per-request settings for the same reason as deleteSession above.
        // 日本語: 上の deleteSession と同じ理由でリクエスト単位の設定を使う。
        const success = await this.runWithPinnedRuntimeBaseDirForRequest(
          cwd,
          async (requestSettings) => {
            const worktreeRoot = requestSettings?.merged?.worktree?.root;
            const sessionService =
              worktreeRoot !== undefined
                ? new SessionService(cwd, { worktreeRoot })
                : new SessionService(cwd);
            return sessionService.renameSession(sessionId, title);
          },
        );
        return { success };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionMessagesDelete: {
        const sessionId = params['sessionId'];
        const snapshot = params['snapshot'];
        const groupIds = params['groupIds'];
        if (
          typeof sessionId !== 'string' ||
          !SESSION_ID_RE.test(sessionId) ||
          typeof snapshot !== 'string' ||
          snapshot.length === 0 ||
          !Array.isArray(groupIds) ||
          groupIds.length === 0 ||
          !groupIds.every((id) => typeof id === 'string' && id.length > 0) ||
          new Set(groupIds).size !== groupIds.length
        )
          throw new RequestError(-32602, 'Invalid message group selection', {
            errorKind: 'invalid_message_groups',
          });
        const session = this.sessions.get(sessionId);
        if (!session)
          throw RequestError.resourceNotFound(`session:${sessionId}`);
        if (this.hostExecutionEngine === 'managed')
          throw new RequestError(
            -32602,
            'Message deletion is unavailable for Managed sessions',
            { errorKind: 'session_message_deletion_unsupported' },
          );
        session.assertHistoryContextAvailable();
        if (!session.isTurnIdle())
          throw new RequestError(-32602, 'Session is busy processing a turn', {
            errorKind: 'session_busy',
          });
        return await this.runExclusiveHistoryMutation(sessionId, async () => {
          try {
            return await session.deleteMessageGroups({ snapshot, groupIds });
          } catch (error) {
            if (
              error instanceof Error &&
              'code' in error &&
              (error.code === 'conflict' ||
                error.code === 'invalid_groups' ||
                error.code === 'invalid_history' ||
                error.code === 'unsupported')
            )
              throw new RequestError(-32602, error.message, {
                errorKind:
                  error.code === 'conflict'
                    ? 'message_groups_conflict'
                    : error.code === 'unsupported'
                      ? 'session_message_deletion_unsupported'
                      : error.code === 'invalid_history'
                        ? 'message_history_invalid'
                        : 'invalid_message_groups',
              });
            throw error;
          }
        });
      }
      case 'rewindSession':
      case SERVE_CONTROL_EXT_METHODS.sessionRewind: {
        const sessionId = params['sessionId'] as string;
        if (!sessionId || !SESSION_ID_RE.test(sessionId)) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const session = this.sessions.get(sessionId);
        if (!session) {
          throw RequestError.invalidParams(
            undefined,
            `Session not found for id: ${sessionId}`,
          );
        }

        // Fail fast like branch admission: the bridge bounds this RPC with a
        // timeout that races but cannot cancel queued work, so a rewind
        // admitted behind an active turn would still truncate history after
        // the client was told it failed. rewindToTurn re-checks inside the
        // gate.
        // 日本語: ブランチの受け入れと同様に即座に失敗させる。ブリッジはこの RPC をタイムアウトで制限するが、それは
        // 競争するだけでキューに入った処理を取り消せない。実行中ターンの後ろに受け入れられた巻き戻し（rewind）は、
        // クライアントに失敗と伝えた後でも履歴を切り詰めてしまう。rewindToTurn はゲート内で再確認する。
        if (!session.isTurnIdle()) {
          throw new RequestError(
            -32602,
            'Cannot rewind while a prompt is running',
            {
              errorKind: 'session_busy',
            },
          );
        }

        // Validate request FORMAT synchronously at RPC entry so a malformed
        // rewind fails with a deterministic invalid_rewind_target instead of
        // queueing behind an active mutation and surfacing as a bridge
        // timeout (which for a destructive op means "may have executed").
        // Only the snapshot-index resolution needs the gate.
        // 日本語: リクエストの「形式」は RPC の入口で同期的に検証する。不正な巻き戻しが実行中の変更処理の後ろに並んで
        // ブリッジのタイムアウト（破壊的操作では「実行されたかもしれない」を意味する）として表面化するのではなく、
        // 決定的な invalid_rewind_target で失敗するようにするため。ゲートが必要なのはスナップショット索引の解決だけ。
        const rawPromptId = params['promptId'];
        if (rawPromptId !== undefined && typeof rawPromptId !== 'string') {
          throw new RequestError(-32602, 'Invalid promptId format', {
            errorKind: 'invalid_rewind_target',
          });
        }
        const promptId =
          typeof rawPromptId === 'string' ? rawPromptId : undefined;
        let turnIndex: number | undefined = params['targetTurnIndex'] as
          | number
          | undefined;
        const resolveFromPromptId =
          promptId !== undefined &&
          (turnIndex === undefined || turnIndex === null);
        if (resolveFromPromptId) {
          const prefix = sessionId + '########';
          if (!promptId.startsWith(prefix)) {
            throw new RequestError(-32602, 'Invalid promptId format', {
              errorKind: 'invalid_rewind_target',
            });
          }
          const suffix = promptId.slice(prefix.length);
          if (!/^\d+$/.test(suffix)) {
            throw new RequestError(
              -32602,
              'Invalid promptId: non-numeric turn suffix',
              { errorKind: 'invalid_rewind_target' },
            );
          }
        } else if (!Number.isInteger(turnIndex) || (turnIndex as number) < 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing targetTurnIndex',
          );
        }

        return await this.runExclusiveHistoryMutation(sessionId, async () => {
          if (resolveFromPromptId) {
            // Derive turnIndex from the snapshot's position in the array,
            // NOT from the promptId suffix. Session.turn is monotonic and
            // does not reset on rewind, so after a rewind cycle the suffix
            // no longer matches the turn's position in the current history.
            // 日本語: turnIndex は promptId の接尾辞ではなく、配列中のスナップショットの位置から導く。Session.turn は
            // 単調増加で巻き戻しでもリセットされないので、巻き戻しを一度経ると、接尾辞は現在の履歴内でのターン位置と
            // 一致しなくなる。
            const fhs = session.getConfig().getFileHistoryService();
            const snapshots = fhs.getSnapshots();
            const snapshotIdx = snapshots.findIndex(
              (s) => s.promptId === promptId,
            );
            if (snapshotIdx < 0) {
              throw new RequestError(
                -32602,
                'Snapshot not found for the given promptId',
                { errorKind: 'invalid_rewind_target' },
              );
            }
            turnIndex = snapshotIdx;
          }

          const rewindFiles = params['rewindFiles'] !== false;
          const historyBeforeRewind = session
            .captureHistorySnapshot()
            .map((content) => ({
              ...content,
              rewindId: getApiHistoryPromptId(content),
            }));
          let rewindResult;
          let releaseHistoryMutation: () => void;
          try {
            rewindResult = session.rewindToTurn(turnIndex as number, {
              rewindFiles,
            });
            releaseHistoryMutation = session.beginHistoryMutation();
          } catch (err) {
            if (err instanceof RequestError) {
              const msg = err.message;
              if (
                msg.includes('Cannot rewind while a prompt is running') ||
                msg.includes('Session is busy processing a turn')
              ) {
                throw new RequestError(err.code, msg, {
                  errorKind: 'session_busy',
                });
              }
              if (msg.includes('compressed or does not exist')) {
                throw new RequestError(err.code, msg, {
                  errorKind: 'invalid_rewind_target',
                });
              }
            }
            throw err;
          }

          try {
            let filesChanged: string[] = [];
            let filesFailed: string[] = [];
            if (rewindFiles && promptId) {
              const fhs = session.getConfig().getFileHistoryService();
              try {
                const fileResult = await fhs.rewind(promptId, true);
                filesChanged = fileResult.filesChanged;
                filesFailed = fileResult.filesFailed;
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                debugLogger.error(
                  `[ACP] File-history rewind failed for session=${sessionId} promptId=${promptId}: ${reason}`,
                );
                filesFailed = [`file-history-rewind: ${reason}`];
              }
            }
            let artifactSnapshot: unknown;
            let artifactSnapshotUnavailable: string | undefined;
            try {
              const config = session.getConfig();
              const recording = config.getChatRecordingService();
              await recording?.flush();
              const loadAuthoritative = () =>
                config.getSessionService().loadSession(sessionId);
              const sessionData = recording
                ? await recording.runWithWriteBarrier(loadAuthoritative)
                : await loadAuthoritative();
              if (sessionData === undefined) {
                artifactSnapshotUnavailable =
                  'session data unavailable after rewind';
              } else if (sessionData.artifactSnapshot) {
                artifactSnapshot = sessionData.artifactSnapshot;
              } else {
                // A successful reload with no artifact records is a valid empty
                // artifact timeline, distinct from an unavailable reload.
                // 日本語: アーティファクト記録の無い再読み込み成功は、有効な「空の」アーティファクト時系列であり、
                // 再読み込みできなかった場合とは区別する。
                artifactSnapshot = {
                  v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
                  sessionId,
                  sequence: 0,
                  artifacts: [],
                  tombstonedIds: [],
                  stickyEphemeralIds: [],
                  warnings: [],
                };
              }
            } catch (err) {
              const reason = err instanceof Error ? err.message : String(err);
              artifactSnapshotUnavailable =
                'artifact snapshot unavailable after rewind';
              debugLogger.warn(
                `[ACP] Failed to rebuild artifact snapshot after rewind for session=${sessionId}: ${reason}`,
              );
            }

            return {
              success: true,
              historyBeforeRewind,
              ...rewindResult,
              filesChanged,
              filesFailed,
              ...(artifactSnapshot ? { artifactSnapshot } : {}),
              ...(artifactSnapshotUnavailable
                ? { artifactSnapshotUnavailable }
                : {}),
            };
          } finally {
            releaseHistoryMutation();
          }
        });
      }
      case 'qwen/session/loadUpdates': {
        const sessionId = params['sessionId'] as string;
        if (!sessionId || !SESSION_ID_RE.test(sessionId)) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }

        const liveSession = this.sessions.get(sessionId);
        const turnIdleBeforeRead = liveSession?.isTurnIdle() ?? true;
        let replayConfig = this.config;
        let sessionData: ResumedSessionData | undefined;
        if (liveSession) {
          const config = liveSession.getConfig();
          await this.assertLiveSessionScope(
            config,
            loadSettingsCached(cwd),
            cwd,
          );
          const recording = config.getChatRecordingService();
          const loadAuthoritative = () =>
            config.getSessionService().loadSession(sessionId);
          sessionData = recording
            ? await recording.runWithWriteBarrier(loadAuthoritative)
            : await loadAuthoritative();
          replayConfig = config;
        } else {
          sessionData = await this.runWithPinnedRuntimeBaseDirForRequest(
            cwd,
            async (requestSettings) => {
              const worktreeRoot = requestSettings?.merged?.worktree?.root;
              const sessionService =
                worktreeRoot !== undefined
                  ? new SessionService(cwd, { worktreeRoot })
                  : new SessionService(cwd);
              return sessionService.loadSession(sessionId);
            },
          );
        }
        if (!sessionData?.conversation) {
          return { updates: [] };
        }

        const replay = await collectHistoryReplayUpdates({
          sessionId,
          config: replayConfig,
          records: sessionData.conversation.messages,
          gaps: sessionData.historyGaps,
          cumulativeUsage: createReplayCumulativeUsage(),
          logger: debugLogger,
          // Read-only history dump never re-hangs the question. Skip
          // finalize only on load/resume that will actually restore.
          // 日本語: 読み取り専用の履歴ダンプが質問を再提示することは無い。確定（finalize）の省略は、実際に復元する
          // load/resume のときだけ行う。
          suppressRestoreAskUserQuestion: true,
          // Ungated read: unlike the live loadSession restore (whose gate
          // drains turns), a turn may still be running here, so guard on
          // turn activity instead of finalizing unconditionally (#9704).
          // 日本語: ゲートを通さない読み取り: ゲートがターンを排出する稼働中の loadSession の復元と違い、ここでは
          // ターンがまだ走っているかもしれないので、無条件に確定させずターンの活動状態で判定する（#9704）。
          finalizeDangling: this.finalizeDanglingForRestore(
            liveSession,
            turnIdleBeforeRead,
          ),
        });

        return {
          updates: replay.updates,
          startTime: sessionData.conversation.startTime,
          lastUpdated: sessionData.conversation.lastUpdated,
          // Signal to the client that replay aborted partway so it doesn't
          // render a truncated replay as the full conversation.
          // 日本語: 再生が途中で中断したことをクライアントに知らせ、切り詰められた再生を会話全体として描画しないようにする。
          ...(replay.replayError !== undefined
            ? { partial: true, replayError: replay.replayError }
            : {}),
        };
      }
      case 'restoreSessionHistory': {
        const sessionId = params['sessionId'] as string;
        const history = params['history'];
        if (!sessionId || !SESSION_ID_RE.test(sessionId)) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        if (!Array.isArray(history)) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing history',
          );
        }
        const session = this.sessions.get(sessionId);
        if (!session) {
          throw RequestError.invalidParams(
            undefined,
            `Session not found for id: ${sessionId}`,
          );
        }

        session.restoreHistory(history as Content[]);
        return { success: true };
      }
      case 'getAccountInfo': {
        const sessionId = params['sessionId'] as string | undefined;
        const session = sessionId ? this.sessions.get(sessionId) : undefined;
        const config = session ? session.getConfig() : this.config;
        const cfg = config.getContentGeneratorConfig();
        return {
          authType: cfg?.authType ?? config.getAuthType() ?? null,
          model: cfg?.model ?? config.getModel() ?? null,
          baseUrl: cfg?.baseUrl ? sanitizeProviderBaseUrl(cfg.baseUrl) : null,
          apiKeyEnvKey: cfg?.apiKeyEnvKey ?? null,
        };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionBranch:
      case SERVE_CONTROL_EXT_METHODS.sessionSideTask: {
        const isSideTask = method === SERVE_CONTROL_EXT_METHODS.sessionSideTask;
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const name = params['name'];
        const atRecordId = params['atRecordId'];
        const targetSessionId = params['targetSessionId'];
        if (atRecordId !== undefined && typeof atRecordId !== 'string') {
          throw RequestError.invalidParams(undefined, 'Invalid atRecordId');
        }
        if (
          targetSessionId !== undefined &&
          (typeof targetSessionId !== 'string' ||
            !UUID_V4_RE.test(targetSessionId))
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid targetSessionId',
          );
        }
        if (isSideTask && atRecordId !== undefined) {
          throw RequestError.invalidParams(
            undefined,
            'atRecordId is not supported for side tasks',
          );
        }
        if (isSideTask && targetSessionId !== undefined) {
          throw RequestError.invalidParams(
            undefined,
            'targetSessionId is not supported for side tasks',
          );
        }

        const sourceSession = this.sessions.get(sessionId);
        if (!sourceSession) {
          throw new RequestError(-32004, `Session not found: ${sessionId}`, {
            errorKind: 'session_not_found',
            sessionId,
          });
        }

        if (!isSideTask) {
          if (!sourceSession.isTurnIdle()) {
            throw new RequestError(
              -32602,
              'Cannot branch while a prompt is running',
              { errorKind: 'session_busy' },
            );
          }
          try {
            return await this.runExclusiveHistoryMutation(
              sessionId,
              async () => {
                await sourceSession.assertCanStartTurn();
                const releaseHistoryMutation =
                  sourceSession.beginHistoryMutation();
                try {
                  const sourceConfig = sourceSession.getConfig();
                  const recording = sourceConfig.getChatRecordingService();
                  const sessionService = sourceConfig.getSessionService();

                  const requestedName = normalizeRequestedBranchName(name);
                  const sourceCustomTitle =
                    requestedName === undefined
                      ? recording?.getCurrentCustomTitle()
                      : undefined;
                  const persistedDisplayName =
                    requestedName === undefined &&
                    sourceCustomTitle === undefined
                      ? await sessionService.getSessionDisplayName(sessionId)
                      : undefined;
                  const sourceDisplayName =
                    sourceCustomTitle ?? persistedDisplayName;
                  const derivedBaseName = sourceCustomTitle
                    ? normalizeDerivedBranchTitle(sourceCustomTitle)
                    : sourceDisplayName;
                  // A base that is empty, whitespace-only, or exactly a
                  // legacy `(Branch)`/`(Branch N)` token falls back to the
                  // session-id prefix here, while CLI /branch falls back to
                  // the first prompt. Deliberate: no picker name survives to
                  // anchor the family to, and one shared fallback would need
                  // a prompt-only display-name read on this route.
                  // 日本語: 空、空白のみ、またはちょうど旧形式の `(Branch)`/`(Branch N)` トークンだけの元名は、ここでは
                  // セッション ID の先頭部分にフォールバックする（CLI の /branch は最初のプロンプトにフォールバックする）。
                  // 意図的: 系統を結び付けるピッカー上の名前が残っておらず、共通のフォールバックにするとこのルートで
                  // プロンプト専用の表示名読み取りが必要になるため。
                  const baseName =
                    requestedName ??
                    (derivedBaseName?.trim() || undefined) ??
                    sessionId.slice(0, 8);

                  const title = await computeUniqueBranchTitle(
                    baseName,
                    sessionService,
                  );
                  const newSessionId = targetSessionId ?? randomUUID();
                  const fork = () =>
                    sessionService.forkSession(sessionId, newSessionId, {
                      title,
                      ...(atRecordId !== undefined ? { atRecordId } : {}),
                    });
                  if (recording) {
                    await recording.runWithWriteBarrier(fork);
                  } else {
                    await fork();
                  }
                  return { newSessionId, title, displayName: title };
                } finally {
                  releaseHistoryMutation();
                }
              },
            );
          } catch (error) {
            if (error instanceof BranchPointInvalidError) {
              throw new RequestError(-32009, error.message, {
                errorKind: 'branch_point_invalid',
                recordId: error.recordId,
              });
            }
            if (error instanceof SessionForkSourceUnavailableError) {
              throw new RequestError(-32004, error.message, {
                errorKind: 'session_not_found',
                sessionId: error.sessionId,
              });
            }
            throw error;
          }
        }

        const sourceConfig = sourceSession.getConfig();
        const recording = sourceConfig.getChatRecordingService();
        if (recording) await recording.flush();
        const sessionService = sourceConfig.getSessionService();
        const requestedName = normalizeRequestedBranchName(name);
        let title = requestedName;
        if (title === undefined) {
          const sourceCustomTitle = recording?.getCurrentCustomTitle();
          title = sourceCustomTitle
            ? (normalizeDerivedBranchTitle(sourceCustomTitle) ??
              sessionId.slice(0, 8))
            : sessionId.slice(0, 8);
        }
        const newSessionId = randomUUID();
        const fork = () =>
          sessionService.forkSession(sessionId, newSessionId, {
            source: {
              sourceType: 'side_task',
              sourceId: sessionId,
            },
            title,
          });
        if (recording) {
          await recording.runWithWriteBarrier(fork);
        } else {
          await fork();
        }
        return { newSessionId, title, displayName: title };
      }
      case 'qwen/settings/getCore': {
        const settingsCwd = this.settingsCwdFor(requestedCwd, params);
        const settings = this.loadRequestSettings(settingsCwd);
        this.adoptRequestSettings(settings, settingsCwd);
        return this.buildCoreSettings(settings, settingsCwd);
      }
      case 'qwen/settings/setCoreValue': {
        const key = params['key'];
        if (
          typeof key !== 'string' ||
          !QWEN_CORE_SETTING_KEYS.includes(key as QwenCoreSettingKey)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Unsupported Qwen setting key',
          );
        }
        const settingsCwd = this.settingsCwdFor(requestedCwd, params);
        const settings = this.loadRequestSettings(settingsCwd);
        const settingKey = key as QwenCoreSettingKey;
        const normalizedValue = normalizeCoreSettingValue(
          settingKey,
          params['value'],
        );
        const scope = toSettingsScope(params['scope']);
        settings.setValue(scope, key, normalizedValue);
        if (settingKey === 'model.name') {
          // Selecting a model by id here can't disambiguate providers that
          // share that id, so clear the paired baseUrl disambiguator left by a
          // previous model-picker selection. Empty-string tombstone overrides a
          // lower-scope value on merge (undefined would be dropped from JSON).
          // 日本語: ここで ID によりモデルを選んでも、同じ ID を持つプロバイダー同士を区別できないので、以前のモデル
          // ピッカー選択が残した対の baseUrl 識別子を消す。空文字列の「墓標（tombstone）」は統合時に下位スコープの値を
          // 上書きする（undefined だと JSON から落ちて上書きにならない）。
          settings.setValue(scope, 'model.baseUrl', '');
        }
        if (
          settingKey === 'general.outputLanguage' &&
          typeof normalizedValue === 'string' &&
          scope === SettingScope.User
        ) {
          // output-language.md is a single global instruction file. Only a
          // user-scoped change should rewrite it; a workspace-scoped change is
          // persisted to the workspace settings file and must not clobber the
          // global file (which would silently affect every other workspace and
          // session).
          // The rule file is a best-effort mirror of the setting that
          // `setValue` already persisted above, so a filesystem failure here
          // must not fail the route and discard a change that did land.
          // 日本語: output-language.md はグローバルな単一の指示ファイル。書き換えてよいのはユーザースコープの変更だけで、
          // ワークスペーススコープの変更はワークスペースの設定ファイルに永続化され、グローバルファイルを上書きしては
          // ならない（他のすべてのワークスペースとセッションに黙って影響してしまう）。
          // このルールファイルは上の `setValue` が既に永続化した設定のベストエフォートな写しなので、ここでの
          // ファイルシステムの失敗でルートを失敗させ、実際に反映された変更を捨ててはならない。
          try {
            updateOutputLanguageFile(normalizedValue);
          } catch (err) {
            debugLogger.warn('Failed to write output-language.md:', err);
          }
        }
        // `setValue` already persisted to disk and recomputed the in-memory
        // merged view, so reloading from disk here is redundant I/O.
        // 日本語: `setValue` が既にディスクへ永続化し、メモリ上の統合ビューも再計算済みなので、ここでディスクから
        // 再読み込みするのは冗長な I/O になる。
        this.adoptRequestSettings(settings, settingsCwd);
        return this.buildCoreSettings(settings, settingsCwd);
      }
      case 'qwen/settings/setMcpServer': {
        const name = params['name'];
        if (typeof name !== 'string' || !name.trim()) {
          throw RequestError.invalidParams(
            undefined,
            'MCP server name is required',
          );
        }
        // Workspace-global write: the MCP status/apply routes
        // (`buildManagedWorkspaceMcpStatus`, `reloadWorkspaceMcpDiscovery`)
        // resolve only the bootstrap workspace, so a session-scoped write
        // here would be listed nowhere and applied never. Session-aware
        // resolution returns only once those routes share the coordinate.
        // 日本語: ワークスペース全体への書き込み: MCP の状態/適用ルート（`buildManagedWorkspaceMcpStatus`、
        // `reloadWorkspaceMcpDiscovery`）はブートストラップのワークスペースしか解決しないので、ここでセッション単位に
        // 書くとどこにも一覧されず、決して適用されない。それらのルートが同じ位置を共有するようになって初めて、
        // セッションを考慮した解決に戻す。
        const settingsCwd = requestedCwd || this.config.getTargetDir();
        const settings = this.loadRequestSettings(settingsCwd);
        const settingScope = toSettingsScope(params['scope']);
        const scope =
          settingScope === SettingScope.Workspace ? 'workspace' : 'user';
        const existing = readScopeSettings(settings, scope);
        const existingServers = toRecord(existing['mcpServers']);
        const mcpServers = {
          ...existingServers,
          [name.trim()]: toStoredMcpServerConfig(
            restoreRedactedMcpSecrets(
              normalizeMcpServerConfig(params['server']),
              toRecord(existingServers[name.trim()]),
            ),
          ),
        };
        settings.setValue(settingScope, 'mcpServers', mcpServers);
        // `setValue` already persisted to disk and recomputed the in-memory
        // merged view, so reloading from disk here is redundant I/O.
        // 日本語: `setValue` が既にディスクへ永続化し、メモリ上の統合ビューも再計算済みなので、ここでディスクから
        // 再読み込みするのは冗長な I/O になる。
        this.adoptRequestSettings(settings, settingsCwd);
        return this.buildCoreSettings(settings, settingsCwd);
      }
      case 'qwen/settings/removeMcpServer': {
        const name = params['name'];
        if (typeof name !== 'string' || !name.trim()) {
          throw RequestError.invalidParams(
            undefined,
            'MCP server name is required',
          );
        }
        // Workspace-global write, same contract as setMcpServer above.
        // 日本語: ワークスペース全体への書き込み。上の setMcpServer と同じ取り決め。
        const settingsCwd = requestedCwd || this.config.getTargetDir();
        const settings = this.loadRequestSettings(settingsCwd);
        const settingScope = toSettingsScope(params['scope']);
        const scope =
          settingScope === SettingScope.Workspace ? 'workspace' : 'user';
        const existing = readScopeSettings(settings, scope);
        const mcpServers = { ...toRecord(existing['mcpServers']) };
        delete mcpServers[name.trim()];
        settings.setValue(settingScope, 'mcpServers', mcpServers);
        // `setValue` already persisted to disk and recomputed the in-memory
        // merged view, so reloading from disk here is redundant I/O.
        // 日本語: `setValue` が既にディスクへ永続化し、メモリ上の統合ビューも再計算済みなので、ここでディスクから
        // 再読み込みするのは冗長な I/O になる。
        this.adoptRequestSettings(settings, settingsCwd);
        return this.buildCoreSettings(settings, settingsCwd);
      }
      case 'qwen/settings/setHook': {
        const event = params['event'];
        if (!isHookEvent(event)) {
          throw RequestError.invalidParams(undefined, 'Invalid hook event');
        }
        // Workspace-global write: the workspaceHooks status route reports the
        // bootstrap Config's live hook registry, so a session-scoped write
        // would diverge from what is reported and applied.
        // 日本語: ワークスペース全体への書き込み: workspaceHooks の状態ルートはブートストラップの Config の稼働中
        // フックレジストリを報告するので、セッション単位に書くと報告・適用される内容と食い違ってしまう。
        const settingsCwd = requestedCwd || this.config.getTargetDir();
        const settings = this.loadRequestSettings(settingsCwd);
        const settingScope = toSettingsScope(params['scope']);
        const scope =
          settingScope === SettingScope.Workspace ? 'workspace' : 'user';
        const existing = readScopeSettings(settings, scope);
        const hooksRoot = { ...toRecord(existing['hooks']) };
        const eventHooks = Array.isArray(hooksRoot[event])
          ? [...(hooksRoot[event] as unknown[])]
          : [];
        const incomingHook = normalizeHookDefinition(params['hook']);
        const index = params['index'];
        // Only replace when the index points at an existing entry. An
        // out-of-range index would create sparse-array holes that serialize to
        // `null` in settings.json and corrupt hook loading, so treat it (and a
        // missing/negative index) as an append.
        // 日本語: インデックスが既存のエントリを指す場合だけ置き換える。範囲外のインデックスは配列に穴（sparse）を作り、
        // settings.json では `null` としてシリアライズされてフックの読み込みを壊すので、それ（と未指定/負のインデックス）は
        // 追加として扱う。
        const isReplace =
          typeof index === 'number' &&
          Number.isInteger(index) &&
          index >= 0 &&
          index < eventHooks.length;
        // Restore any `__redacted__` env/header values the client echoed back
        // from getCore against the hook being replaced, so masking on read
        // never persists the sentinel over a real secret.
        // 日本語: クライアントが getCore から受け取ってそのまま送り返した `__redacted__` の env/header 値を、置き換え対象の
        // フックの値から復元する。こうして読み取り時のマスクが、本物の秘密情報の上に番兵値（sentinel）を保存してしまうことを防ぐ。
        const hook = restoreRedactedHookSecrets(
          incomingHook,
          isReplace ? toRecord(eventHooks[index as number]) : {},
        );
        if (isReplace) {
          eventHooks[index as number] = hook;
        } else {
          // Missing/negative/non-integer index → append. (A non-integer like
          // 1.5 would otherwise create a sparse, non-integer array property
          // that JSON.stringify silently drops, corrupting the hook list.)
          // 日本語: 未指定/負/非整数のインデックス → 追加。（1.5 のような非整数だと、JSON.stringify が黙って落とす
          // 非整数の配列プロパティができ、フック一覧が壊れてしまう。）
          eventHooks.push(hook);
        }
        hooksRoot[event] = eventHooks;
        settings.setValue(settingScope, 'hooks', hooksRoot);
        // `setValue` already persisted to disk and recomputed the in-memory
        // merged view, so reloading from disk here is redundant I/O.
        // 日本語: `setValue` が既にディスクへ永続化し、メモリ上の統合ビューも再計算済みなので、ここでディスクから
        // 再読み込みするのは冗長な I/O になる。
        this.adoptRequestSettings(settings, settingsCwd);
        return this.buildCoreSettings(settings, settingsCwd);
      }
      case 'qwen/settings/removeHook': {
        const event = params['event'];
        if (!isHookEvent(event)) {
          throw RequestError.invalidParams(undefined, 'Invalid hook event');
        }
        const index = params['index'];
        if (
          typeof index !== 'number' ||
          !Number.isInteger(index) ||
          index < 0
        ) {
          throw RequestError.invalidParams(undefined, 'Invalid hook index');
        }
        // Workspace-global write, same contract as setHook above.
        // 日本語: ワークスペース全体への書き込み。上の setHook と同じ取り決め。
        const settingsCwd = requestedCwd || this.config.getTargetDir();
        const settings = this.loadRequestSettings(settingsCwd);
        const settingScope = toSettingsScope(params['scope']);
        const scope =
          settingScope === SettingScope.Workspace ? 'workspace' : 'user';
        const existing = readScopeSettings(settings, scope);
        const hooksRoot = { ...toRecord(existing['hooks']) };
        const eventHooks = Array.isArray(hooksRoot[event])
          ? [...(hooksRoot[event] as unknown[])]
          : [];
        if (index >= eventHooks.length) {
          throw RequestError.invalidParams(
            undefined,
            `Hook index ${index} out of range (event has ${eventHooks.length} hooks)`,
          );
        }
        eventHooks.splice(index, 1);
        hooksRoot[event] = eventHooks;
        settings.setValue(settingScope, 'hooks', hooksRoot);
        // `setValue` already persisted to disk and recomputed the in-memory
        // merged view, so reloading from disk here is redundant I/O.
        // 日本語: `setValue` が既にディスクへ永続化し、メモリ上の統合ビューも再計算済みなので、ここでディスクから
        // 再読み込みするのは冗長な I/O になる。
        this.adoptRequestSettings(settings, settingsCwd);
        return this.buildCoreSettings(settings, settingsCwd);
      }
      case 'qwen/settings/setExtensionSetting': {
        const extensionId = params['extensionId'];
        const settingKey = params['settingKey'];
        const value = params['value'];
        if (typeof extensionId !== 'string' || !extensionId) {
          throw RequestError.invalidParams(
            undefined,
            'extensionId is required',
          );
        }
        if (typeof settingKey !== 'string' || !settingKey) {
          throw RequestError.invalidParams(undefined, 'settingKey is required');
        }
        if (typeof value !== 'string') {
          throw RequestError.invalidParams(undefined, 'value must be a string');
        }
        // Workspace-global write: the workspaceExtensions status route
        // reports the bootstrap workspace, same contract as setMcpServer.
        // 日本語: ワークスペース全体への書き込み: workspaceExtensions の状態ルートはブートストラップのワークスペースを
        // 報告する。setMcpServer と同じ取り決め。
        const settingsCwd = requestedCwd || this.config.getTargetDir();
        const settings = this.loadRequestSettings(settingsCwd);
        const extensionManager = new ExtensionManager({
          workspaceDir: settingsCwd,
          isWorkspaceTrusted:
            isWorkspaceTrusted(settings.merged).isTrusted ?? true,
          locale: getCurrentLanguage(),
        });
        await extensionManager.refreshCache();
        const extension = extensionManager
          .getLoadedExtensions()
          .find((item) => item.id === extensionId || item.name === extensionId);
        if (!extension) {
          throw RequestError.invalidParams(undefined, 'Extension not found');
        }
        const extScope =
          toSettingsScope(params['scope']) === SettingScope.Workspace
            ? ExtensionSettingScope.WORKSPACE
            : ExtensionSettingScope.USER;
        await updateSetting(
          extension.config,
          extension.id,
          settingKey,
          async () => value,
          extScope,
        );
        // Unlike the sibling core-setting handlers, this persists through
        // `updateSetting` (extension settings store), not `settings.setValue`,
        // so `settings` here is just the snapshot loaded above and is reused to
        // build the response.
        // 日本語: 兄弟のコア設定ハンドラと違い、これは `settings.setValue` ではなく `updateSetting`（拡張機能の設定ストア）で
        // 永続化する。そのためここでの `settings` は上で読み込んだスナップショットにすぎず、レスポンスの構築に再利用する。
        this.adoptRequestSettings(settings, settingsCwd);
        return this.buildCoreSettings(settings, settingsCwd);
      }
      case 'qwen/permissions/getSettings': {
        const settingsCwd = this.settingsCwdFor(requestedCwd, params);
        const settings = this.loadPermissionSettings(settingsCwd);
        return buildPermissionSettings(settings) as unknown as Record<
          string,
          unknown
        >;
      }
      case 'qwen/permissions/setRules': {
        const scope = params['scope'];
        const ruleType = params['ruleType'];
        if (scope !== 'user' && scope !== 'workspace') {
          throw RequestError.invalidParams(
            undefined,
            'scope must be "user" or "workspace"',
          );
        }
        if (ruleType !== 'allow' && ruleType !== 'ask' && ruleType !== 'deny') {
          throw RequestError.invalidParams(
            undefined,
            'ruleType must be "allow", "ask", or "deny"',
          );
        }

        const settingsCwd = this.settingsCwdFor(requestedCwd, params);
        const settings = this.loadPermissionSettings(settingsCwd);
        const before = readPermissionRuleSet(settings.merged);
        const settingScope =
          scope === 'workspace' ? SettingScope.Workspace : SettingScope.User;
        const scopeSettings =
          scope === 'workspace'
            ? settings.workspace.settings
            : settings.user.settings;
        const existingRules = readPermissionRuleSet(scopeSettings)[ruleType];
        let rules: string[];
        try {
          rules = normalizePermissionRules(params['rules'], {
            existingRules,
          });
        } catch (error) {
          if (error instanceof PermissionRulesValidationError) {
            throw RequestError.invalidParams(undefined, error.message);
          }
          throw error;
        }

        settings.setValue(settingScope, `permissions.${ruleType}`, rules);
        // `setValue` already recomputed the in-memory merged view, so read the
        // "after" state from the same instance instead of reloading from disk
        // (avoids redundant I/O and a concurrency window where another handler
        // could mutate settings between the two loads).
        // 日本語: `setValue` がメモリ上の統合ビューを再計算済みなので、「変更後」の状態はディスクから再読み込みせず同じ
        // インスタンスから読む（冗長な I/O と、2 回の読み込みの間に別のハンドラが設定を変更し得る並行性の隙を避ける）。
        const after = readPermissionRuleSet(settings.merged);
        this.syncLivePermissionManagers(
          before,
          after,
          settingScope,
          settingsCwd,
        );
        return buildPermissionSettings(settings) as unknown as Record<
          string,
          unknown
        >;
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload: {
        if (
          !this.settings.reloadScopesFromDiskAtomically([
            SettingScope.User,
            SettingScope.Workspace,
          ])
        ) {
          debugLogger.warn('Model-provider settings reload failed');
          return { configsRefreshed: 0, configsFailed: 1 };
        }
        const reloadRevision = ++this.modelProviderReloadRevision;
        const merged = this.settings.merged;
        if (params['subscriptionSignedOut'] === true) {
          let configsRefreshed = 0;
          let configsFailed = 0;
          if (
            this.config.getAuthType() === AuthType.QWEN_SUBSCRIPTION ||
            merged.security?.auth?.selectedType === AuthType.QWEN_SUBSCRIPTION
          ) {
            this.config.setSubscriptionPlan(undefined);
            configsRefreshed++;
          }
          for (const config of this.initializingConfigs) {
            if (
              config !== this.config &&
              config.getAuthType() === AuthType.QWEN_SUBSCRIPTION
            ) {
              config.setSubscriptionPlan(undefined);
              configsRefreshed++;
            }
          }
          for (const session of this.sessions.values()) {
            if (
              session.getConfig().getAuthType() !== AuthType.QWEN_SUBSCRIPTION
            )
              continue;
            try {
              if (!session.isTurnIdle()) await session.cancelPendingPrompt();
              await session.reloadModelProvidersFromDisk({
                subscriptionSignedOut: true,
              });
              configsRefreshed++;
            } catch {
              configsFailed++;
            }
          }
          return { configsRefreshed, configsFailed };
        }
        let subscriptionModels: string[] | undefined;
        if (
          merged.security?.auth?.selectedType === AuthType.QWEN_SUBSCRIPTION ||
          [
            this.config,
            ...this.initializingConfigs,
            ...Array.from(this.sessions.values(), (session) =>
              session.getConfig(),
            ),
          ].some(
            (config) =>
              config.getModelsConfig().getCurrentAuthType() ===
              AuthType.QWEN_SUBSCRIPTION,
          )
        ) {
          try {
            const catalog = await this.config.refreshSubscriptionModels();
            subscriptionModels = catalog.models;
          } catch {
            debugLogger.debug(
              'Subscription catalog refresh failed during provider reload',
            );
          }
          if (reloadRevision !== this.modelProviderReloadRevision)
            return { configsRefreshed: 0, configsFailed: 0 };
        }
        reloadEnvironment(merged, cwd);
        const providerProtocol = merged.providerProtocol ?? {};
        let configsRefreshed = 0;
        let configsFailed = 0;

        const reloadConfig = async (config: Config, id: string) => {
          if (reloadRevision !== this.modelProviderReloadRevision) return;
          try {
            config.reloadModelProvidersConfig(
              merged.modelProviders,
              providerProtocol,
            );
            await config.setImageModel(merged.imageModel);
            configsRefreshed += 1;
          } catch {
            configsFailed += 1;
            debugLogger.warn(`Model-provider reload failed for ${id}`);
          }
        };

        await reloadConfig(this.config, 'bootstrap');
        if (
          reloadRevision === this.modelProviderReloadRevision &&
          merged.security?.auth?.selectedType === AuthType.QWEN_SUBSCRIPTION &&
          subscriptionModels?.includes(
            merged.model?.name ?? this.config.getModel(),
          ) &&
          (!merged.security.auth.enforcedType ||
            merged.security.auth.enforcedType === AuthType.QWEN_SUBSCRIPTION)
        ) {
          try {
            this.config.syncModelSelection(
              AuthType.QWEN_SUBSCRIPTION,
              merged.model?.name ?? this.config.getModel(),
              QWEN_SUBSCRIPTION_BASE_URL,
            );
            await this.config.refreshAuth(AuthType.QWEN_SUBSCRIPTION);
          } catch {
            configsFailed += 1;
            debugLogger.warn('Subscription bootstrap activation failed');
          }
        }
        for (const config of this.initializingConfigs) {
          if (config !== this.config) {
            await reloadConfig(config, `initializing:${config.getSessionId()}`);
          }
        }
        for (const [id, session] of this.sessions) {
          try {
            await session.reloadModelProvidersFromDisk();
            configsRefreshed += 1;
          } catch {
            configsFailed += 1;
            debugLogger.warn(`Model-provider reload failed for session ${id}`);
          }
        }

        return {
          configsRefreshed,
          configsFailed,
        };
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceReload: {
        if (params['modelPreferencesOnly'] === true) {
          return this.reloadWorkspaceModelPreferences();
        }
        const oldMerged = structuredClone(this.settings.merged);

        this.settings.reloadScopeFromDisk(SettingScope.User);
        this.settings.reloadScopeFromDisk(SettingScope.Workspace);
        const newMerged = this.settings.merged;

        const envResult = reloadEnvironment(newMerged, cwd);

        const changed = diffSettingsKeys(oldMerged, newMerged);
        if (
          !isDeepStrictEqual(
            oldMerged.model?.preferences,
            newMerged.model?.preferences,
          )
        ) {
          this.reloadWorkspaceModelPreferences();
          const { preferences: _old, ...oldModel } = oldMerged.model ?? {};
          const { preferences: _new, ...newModel } = newMerged.model ?? {};
          if (isDeepStrictEqual(oldModel, newModel)) changed.delete('model');
        }
        const envChanged =
          envResult.updatedKeys.length > 0 || envResult.removedKeys.length > 0;
        const providersChanged =
          changed.has('modelProviders') || changed.has('providerProtocol');
        if (providersChanged) {
          this.modelProviderReloadRevision += 1;
        }

        // A settings-file edit to the Session Workflow gate must reach live
        // sessions too. The UI ext method pins every Session's provider to the
        // daemon-held override, so without re-deriving it here a disk change
        // (hand edit, dotfile sync) would stay masked until daemon restart.
        // 日本語: Session Workflow ゲートに対する設定ファイルの編集も稼働中セッションに届ける必要がある。UI の ext メソッドは
        // 全セッションのプロバイダーをデーモンが持つ上書き値に固定するので、ここで導き直さないと、ディスク上の変更
        // （手編集、dotfile の同期）がデーモン再起動まで覆い隠されたままになる。
        const readSessionWorkflow = (merged: Record<string, unknown>) =>
          (merged as { experimental?: { sessionWorkflow?: unknown } })
            .experimental?.sessionWorkflow === true;
        const reloadedSessionWorkflow = readSessionWorkflow(newMerged);
        // Apply the reloaded gate to live sessions unconditionally. A
        // merged↔merged diff against `oldMerged` is unreliable here:
        // `this.settings` is a replaceable "latest loaded" cache that many
        // handlers swap for a fresh loadSettings instance, and after such a
        // swap the diff compares two fresh views of the same disk state and
        // misses a flip the live sessions (which still hold their own,
        // now-stale LoadedSettings) never saw. The helper makes the no-op
        // decision per live session — comparing the reloaded disk value
        // against each session's effective gate — so calling it on every
        // reload is idempotent, re-pins only the sessions that actually
        // change, and keeps the daemon-held override equal to the disk
        // truth (which also covers a disk state that contradicts a
        // UI-pinned override).
        // 日本語: 再読み込みしたゲートを稼働中セッションに無条件で適用する。`oldMerged` との統合ビュー同士の差分は
        // ここでは信頼できない。`this.settings` は差し替え可能な「最後に読み込んだもの」キャッシュで、多くのハンドラが
        // 新しい loadSettings のインスタンスと入れ替えるため、入れ替え後の差分は同じディスク状態の新しいビュー 2 つを
        // 比べることになり、稼働中セッション（自分の古い LoadedSettings を持ったまま）が見ていない切り替えを見逃す。
        // ヘルパーは稼働中セッションごとに無操作かを判断する（再読み込みしたディスク値と各セッションの実効ゲートを比較）
        // ので、毎回の再読み込みで呼んでも冪等で、実際に変わるセッションだけを再固定し、デーモンが持つ上書き値をディスクの
        // 真実と等しく保つ（UI で固定された上書き値とディスク状態が矛盾する場合もこれで扱える）。
        this.applySessionWorkflowOverrideToLiveSessions(
          reloadedSessionWorkflow,
        );

        // Fold a missing key to the fresh-session default (AUTO for
        // unrestricted sessions; restricted sessions converge on DEFAULT per
        // session below) so a key deletion reaches live sessions too. A
        // present-but-invalid value folds to undefined instead: boot rejects
        // that file, so reload must not converge live sessions on it either
        // (folding it to AUTO would silently escalate the approval gate),
        // and the undefined is never recorded as converged.
        // 日本語: キーが無ければ新規セッションの既定値（制限なしセッションは AUTO。制限付きセッションは下でセッションごとに
        // DEFAULT へ収束）に畳み込み、キーの削除も稼働中セッションに届くようにする。値はあるが不正な場合は undefined に
        // 畳み込む。起動時はそのファイルを拒否するので、再読み込みでも稼働中セッションをそれに収束させてはならない
        // （AUTO に畳み込むと承認ゲートを黙って緩めてしまう）。undefined が「収束済み」として記録されることはない。
        const reloadedApprovalMode = foldReloadApprovalMode(
          newMerged.tools?.approvalMode,
        );
        if (reloadedApprovalMode === undefined) {
          debugLogger.warn(
            'reload: tools.approvalMode holds a value boot would reject; live sessions keep their current modes until the file is corrected',
          );
        }

        const sessions = [...this.sessions.entries()];
        const refreshed: string[] = [];
        const skipped: string[] = [];

        const results = await Promise.allSettled(
          sessions.map(async ([id, session]) => {
            const config = session.getConfig();
            // Workflow admission and controls follow the live flag even
            // while a turn or a detached workflow is running.
            // 日本語: ワークフローの受け入れと操作は、ターンや切り離されたワークフローの実行中でも、稼働中のフラグに従う。
            const workflowsWereEnabled = config.isWorkflowsEnabled();
            config.applyWorkflowsEnabledSetting(
              newMerged.tools?.workflowsEnabled,
            );
            if (config.isWorkflowsEnabled() !== workflowsWereEnabled) {
              if (!config.isWorkflowsEnabled()) {
                // With the controls off, the tasks view hides a background
                // run and cancel answers `disabled`; one admitted before
                // the reload would keep running unseen, so end it here.
                // 日本語: 操作が無効になると、タスク一覧はバックグラウンド実行を隠し、キャンセルは `disabled` を返す。
                // 再読み込み前に受け入れられた実行は見えないまま走り続けてしまうので、ここで終了させる。
                const cancelled = config
                  .getWorkflowRunRegistry()
                  .cancelBackgroundRuns(Date.now());
                if (cancelled.length > 0) {
                  debugLogger.info(
                    `reload: workflows turned off; cancelled background workflow runs ${cancelled.join(', ')} in session ${id}`,
                  );
                }
              }
              try {
                await session.sendAvailableCommandsUpdate();
              } catch (err) {
                debugLogger.warn(
                  `reload: sendAvailableCommandsUpdate failed for session ${id}: ${err}`,
                );
              }
            }

            const reasoningError = config.stageReasoningOverrides?.(
              newMerged.modelProviders,
              newMerged.providerProtocol ?? {},
            );
            if (reasoningError)
              await session
                .sendUpdate({
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: reasoningError },
                  _meta: { qwenDiscreteMessage: true },
                })
                .catch((error) =>
                  debugLogger.warn('Reasoning notice delivery failed', error),
                );
            if (!session.isIdle()) {
              skipped.push(id);
              return;
            }
            const authType = config.getAuthType();

            const sessionProvidersChanged =
              JSON.stringify(config.getModelProvidersConfig()) !==
                JSON.stringify(newMerged.modelProviders) ||
              JSON.stringify(config.getProviderProtocolConfig()) !==
                JSON.stringify(newMerged.providerProtocol ?? {});

            // Long-lived ACP sessions never restart, so honor providerProtocol
            // changes here too (its requiresRestart only gates the TUI path) and
            // always pass the current map so a modelProviders-only reload doesn't
            // re-register against a stale protocol mapping.
            // 日本語: 長寿命の ACP セッションは再起動しないので、providerProtocol の変更もここで反映する（その
            // requiresRestart は TUI 経路にしか効かない）。常に現在のマップを渡し、modelProviders だけの再読み込みが
            // 古いプロトコル対応表で再登録しないようにする。
            if (sessionProvidersChanged) {
              try {
                config.reloadModelProvidersConfig(
                  newMerged.modelProviders,
                  newMerged.providerProtocol ?? {},
                );
              } catch (err) {
                debugLogger.warn(
                  `reload: reloadModelProvidersConfig failed for session ${id}: ${err}`,
                );
              }
            }

            try {
              await config.setImageModel(newMerged.imageModel);
            } catch (err) {
              debugLogger.warn(
                `reload: setImageModel failed for session ${id}: ${err}`,
              );
            }

            const newModelName = newMerged.model?.name;
            if (
              changed.has('model') &&
              newModelName &&
              newModelName !== config.getModel() &&
              authType
            ) {
              try {
                await config.switchModel(authType, newModelName);
                session.reloadReasoningSelection();
              } catch (err) {
                debugLogger.warn(
                  `reload: switchModel failed for session ${id}: ${err}`,
                );
              }
            } else if ((sessionProvidersChanged || envChanged) && authType) {
              try {
                await this.refreshAuthWithPersistedReasoning(
                  config,
                  this.settings,
                  authType,
                  undefined,
                  session.getSessionReasoningSelection(),
                );
                session.reloadReasoningSelection();
              } catch (err) {
                debugLogger.warn(
                  `reload: refreshAuth failed for session ${id}: ${err}`,
                );
              }
            } else if (changed.has('model')) {
              session.reloadReasoningSelection();
            }

            if (changed.has('tools')) {
              const disabled = normalizeDisabledToolList(
                newMerged.tools?.disabled,
              );
              config.setDisabledTools(new Set(disabled));
            }

            config.setWorkflowKeywordTriggerEnabled(
              newMerged.ui?.disableWorkflowKeywordTrigger !== true,
            );

            // Apply the reloaded approval mode only when it differs from
            // what this session last converged on (see the record's
            // derivation above); the `!== previousMode` guard keeps the
            // apply idempotent for sessions already at the disk value while
            // the record still advances, so a later round-trip of the file
            // re-converges exactly the sessions that moved. An undefined
            // fold (present-but-invalid file value) is neither applied nor
            // recorded, so no session converges on a value boot would
            // reject. Restricted sessions ignore the file at boot
            // (loadCliConfig pins them to DEFAULT), so reload must converge
            // them on DEFAULT too — pushing the file value (or the AUTO fold
            // of a missing key) into a safe-mode session would silently
            // strip its approval restriction.
            // Session-agent sessions are pinned to DEFAULT too: every write
            // they make asks in the chat session (Config refuses other modes).
            // 日本語
            // 再読み込みした承認モードは、このセッションが最後に収束した値（上のレコードの導出を参照）と異なる場合だけ
            // 適用する。`!== previousMode` のガードにより、既にディスクの値になっているセッションへの適用は冪等のまま
            // レコードだけが進むので、後でファイルが往復したときに、実際に動いたセッションだけがちょうど再収束する。
            // undefined への畳み込み（値はあるが不正なファイル値）は適用も記録もしないので、起動時なら拒否される値に
            // 収束するセッションは無い。制限付きセッションは起動時にファイルを無視する（loadCliConfig が DEFAULT に固定）
            // ので、再読み込みでも DEFAULT に収束させる必要がある。safe モードのセッションにファイルの値（あるいはキーが
            // 無い場合の AUTO）を押し込むと、承認の制限を黙って外してしまう。
            // セッションエージェントのセッションも DEFAULT に固定する。それらの書き込みはすべてチャットセッションで確認を
            // 求める（Config は他のモードを拒否する）。
            const reloadedSessionMode =
              isRestrictedApprovalModeConfig(config) ||
              config.isSessionAgentSession?.() === true
                ? ApprovalMode.DEFAULT
                : reloadedApprovalMode;
            const previousMode = config.getApprovalMode();
            const convergedMode = this.sessionApprovalModeConverged.get(id);
            if (
              reloadedSessionMode !== undefined &&
              reloadedSessionMode !== convergedMode
            ) {
              if (reloadedSessionMode !== previousMode) {
                try {
                  config.setApprovalMode(reloadedSessionMode);
                  if (reloadedSessionMode === 'plan') {
                    session.clearActiveTodoPlanRevision();
                    session.clearTodoStopGuardTrust();
                  } else if (previousMode === 'plan') {
                    session.clearActiveTodoPlanRevision();
                  }
                  this.sessionApprovalModeConverged.set(
                    id,
                    reloadedSessionMode,
                  );
                } catch (err) {
                  debugLogger.warn(
                    `reload: setApprovalMode failed for session ${id}: ${err}`,
                  );
                }
              } else {
                this.sessionApprovalModeConverged.set(id, reloadedSessionMode);
              }
            }

            try {
              await config.refreshHierarchicalMemory();
            } catch (err) {
              debugLogger.warn(
                `reload: refreshHierarchicalMemory failed for session ${id}: ${err}`,
              );
            }
            try {
              await config.getLlmClient()?.refreshSystemInstruction();
            } catch (err) {
              debugLogger.warn(
                `reload: refreshSystemInstruction failed for session ${id}: ${err}`,
              );
            }

            refreshed.push(id);
          }),
        );
        for (let i = 0; i < results.length; i++) {
          if (results[i]!.status === 'rejected') {
            const reason = (results[i] as PromiseRejectedResult).reason;
            debugLogger.warn(
              `Session ${sessions[i]![0]} reload failed: ${reason}`,
            );
            skipped.push(sessions[i]![0]);
          }
        }

        return {
          env: envResult,
          changedKeys: [...changed],
          sessionsRefreshed: refreshed,
          sessionsSkipped: skipped,
        };
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh: {
        const rawReason = params['reason'];
        const rawSessionIds = params['sessionIds'];
        const includeUserSettings = params['includeUserSettings'];
        if (
          includeUserSettings !== undefined &&
          typeof includeUserSettings !== 'boolean'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'includeUserSettings must be a boolean',
          );
        }
        if (includeUserSettings && rawReason === 'content') {
          throw RequestError.invalidParams(
            undefined,
            'includeUserSettings requires a settings refresh',
          );
        }
        if (
          rawSessionIds !== undefined &&
          (!Array.isArray(rawSessionIds) ||
            !rawSessionIds.every(
              (id) => typeof id === 'string' && id.trim().length > 0,
            ))
        ) {
          throw RequestError.invalidParams(
            undefined,
            'sessionIds must be an array of non-empty strings',
          );
        }
        if (
          rawReason !== undefined &&
          rawReason !== 'settings' &&
          rawReason !== 'content' &&
          rawReason !== 'all'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'reason must be settings, content, or all',
          );
        }
        const reason = rawReason ?? 'all';
        const selectedSessions =
          rawSessionIds === undefined
            ? undefined
            : [
                ...new Set(
                  (rawSessionIds as string[]).map(normalizeSessionIdForLookup),
                ),
              ].map((id) => this.sessionOrThrow(id));
        if (selectedSessions?.length === 0) {
          return {
            sessionsRefreshed: 0,
            sessionsFailed: 0,
            configsRefreshed: 0,
            configsFailed: 0,
            reason,
          };
        }
        const refreshSettings = reason !== 'content';
        const refreshContent = reason !== 'settings';
        if (refreshSettings) {
          const reloaded = includeUserSettings
            ? this.workspaceSettings.reloadScopesFromDiskAtomically([
                SettingScope.Workspace,
                SettingScope.User,
              ])
            : this.workspaceSettings.reloadScopeFromDisk(
                SettingScope.Workspace,
              );
          if (!reloaded) {
            throw new Error('Failed to reload workspace skill settings');
          }
        }
        const sessions = selectedSessions ?? this.getActiveSessions();
        const settingsReloadResults = refreshSettings
          ? await Promise.allSettled(
              sessions.map((session) =>
                Promise.resolve().then(() =>
                  includeUserSettings
                    ? session.reloadSkillSettings(true)
                    : session.reloadSkillSettings(),
                ),
              ),
            )
          : undefined;
        let configResults: Array<PromiseSettledResult<void>> = [];
        if (refreshContent) {
          const skillManagers = new Set(
            [this.config, ...sessions.map((session) => session.getConfig())]
              .map((config) => config.getSkillManager())
              .filter(
                (manager): manager is NonNullable<typeof manager> =>
                  manager !== undefined,
              ),
          );
          configResults = await Promise.allSettled(
            [...skillManagers].map((manager) => manager.refreshCache()),
          );
          for (const result of configResults) {
            if (result.status === 'rejected') {
              debugLogger.warn(`Skill config refresh failed: ${result.reason}`);
            }
          }
        }
        const results = await Promise.allSettled(
          sessions.map((session, index) => {
            const settingsReload = settingsReloadResults?.[index];
            if (settingsReload?.status === 'rejected') {
              return Promise.reject(settingsReload.reason);
            }
            return session.refreshSkillsFromSettings({
              reloadSettings: false,
              notifyConfigChanged: !refreshContent,
            });
          }),
        );
        for (let i = 0; i < results.length; i++) {
          if (results[i]!.status === 'rejected') {
            const reason = (results[i] as PromiseRejectedResult).reason;
            debugLogger.warn(
              `Session ${sessions[i]!.getId()} skill refresh failed: ${reason}`,
            );
          }
        }
        return {
          sessionsRefreshed: results.filter(
            (result) => result.status === 'fulfilled',
          ).length,
          sessionsFailed: results.filter(
            (result) => result.status === 'rejected',
          ).length,
          configsRefreshed: configResults.filter(
            (result) => result.status === 'fulfilled',
          ).length,
          configsFailed: configResults.filter(
            (result) => result.status === 'rejected',
          ).length,
          reason,
        };
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceDirectories: {
        const action = params['action'];
        const rawPath = params['path'];
        if (action !== 'add' && action !== 'remove') {
          throw RequestError.invalidParams(
            undefined,
            "action must be 'add' or 'remove'",
          );
        }
        if (
          typeof rawPath !== 'string' ||
          rawPath.length === 0 ||
          rawPath.includes('\0')
        ) {
          throw RequestError.invalidParams(undefined, 'path is required');
        }
        if (action === 'add' && !path.isAbsolute(rawPath)) {
          throw RequestError.invalidParams(
            undefined,
            'path must be an absolute directory path',
          );
        }
        if (this.config.isRestrictiveSandbox()) {
          throw new RequestError(-32003, 'Restrictive sandbox mode active', {
            errorKind: 'restrictive_sandbox',
          });
        }
        if (
          isReservedStandaloneSessionSourceType(
            this.config.getSessionSourceType(),
          ) ||
          this.config.getSessionExecutionEngine?.() === 'managed'
        ) {
          throw new RequestError(
            -32004,
            'This workspace cannot manage extra directories',
            { errorKind: 'directory_management_unsupported' },
          );
        }
        // `workspaceSettingsActive` is false for two unrelated states: an
        // untrusted workspace, and a trusted workspace rooted at `$HOME`
        // (whose `~/.qwen/settings.json` must not be read twice). Only the
        // first is a trust failure; telling a home-rooted workspace it is
        // untrusted points at a grant that cannot fix it.
        // 日本語: `workspaceSettingsActive` が false になるのは無関係な 2 つの状態: 信頼されていないワークスペースと、
        // `$HOME` をルートとする信頼済みワークスペース（`~/.qwen/settings.json` を 2 回読んではならない）。信頼の失敗は
        // 前者だけで、ホスト直下のワークスペースに「信頼されていない」と伝えると、それを直せない許可操作を案内してしまう。
        if (!this.config.isTrustedFolder()) {
          throw new RequestError(-32005, 'Workspace is not trusted.', {
            errorKind: 'untrusted_workspace',
          });
        }
        if (!this.workspaceSettings.workspaceSettingsActive) {
          throw new RequestError(
            -32004,
            'A workspace rooted at the home directory cannot manage extra directories',
            { errorKind: 'directory_management_unsupported' },
          );
        }

        // Resolve an entry the same way runtime configuration does: expand
        // `~`, resolve relative entries against the workspace root, then
        // canonicalize. A missing path keeps its resolved absolute form so a
        // stale entry can still be matched and removed.
        // 日本語: エントリはランタイム設定と同じ方法で解決する。`~` を展開し、相対エントリはワークスペースルート基準で
        // 解決してから正規化する。存在しないパスは解決済みの絶対パスのまま保ち、古いエントリでも照合・削除できるようにする。
        const resolveDirectoryEntry = async (
          entry: string,
        ): Promise<string> => {
          const expanded = expandHomeDir(entry);
          const absolute = path.isAbsolute(expanded)
            ? expanded
            : path.resolve(this.config.getTargetDir(), expanded);
          try {
            return await fs.realpath(absolute);
          } catch {
            return absolute;
          }
        };

        let canonicalPath: string;
        if (action === 'add') {
          try {
            const stats = await fs.stat(rawPath);
            if (!stats.isDirectory()) {
              throw new Error('not a directory');
            }
            canonicalPath = await fs.realpath(rawPath);
          } catch {
            throw new RequestError(-32002, `Directory not found: ${rawPath}`, {
              errorKind: 'directory_not_found',
              path: rawPath,
            });
          }
        } else {
          // Removal must still work for relative or `~` entries and after the
          // directory disappears from disk; otherwise a supported entry could
          // never leave the workspace list.
          // 日本語: 削除は、相対や `~` のエントリでも、ディレクトリがディスクから消えた後でも動く必要がある。そうでないと
          // サポートされているエントリなのにワークスペース一覧から永久に外せなくなる。
          canonicalPath = await resolveDirectoryEntry(rawPath);
        }

        const configs: Config[] = [this.config];
        for (const session of this.getActiveSessions()) {
          const sessionConfig = session.getConfig();
          if (!configs.includes(sessionConfig)) {
            configs.push(sessionConfig);
          }
        }

        const canonicalPrimary = await resolveDirectoryEntry(
          this.config.getTargetDir(),
        );
        if (action === 'remove' && canonicalPath === canonicalPrimary) {
          throw new RequestError(
            -32602,
            'The primary workspace directory cannot be removed',
            { errorKind: 'initial_directory' },
          );
        }
        if (action === 'add' && canonicalPath === canonicalPrimary) {
          throw new RequestError(
            -32602,
            'The primary workspace directory is already part of the workspace',
            { errorKind: 'primary_directory' },
          );
        }

        // The child's LoadedSettings snapshot can lag a write made by another
        // owner (for example a session's `/directory add`). Re-read the
        // workspace layer before deriving the next list so an add or remove
        // does not overwrite or miss entries already saved on disk.
        // 日本語: 子プロセスの LoadedSettings スナップショットは、別の所有者による書き込み（例: セッションの
        // `/directory add`）より遅れていることがある。次の一覧を導く前にワークスペース層を読み直し、追加や削除が
        // ディスクに保存済みのエントリを上書きしたり見落としたりしないようにする。
        if (
          !this.workspaceSettings.reloadScopeFromDisk(SettingScope.Workspace)
        ) {
          throw new RequestError(
            -32603,
            'Failed to reload workspace settings',
            { errorKind: 'settings_reload_failed' },
          );
        }
        const workspaceFile = this.workspaceSettings.workspace;
        const configured =
          workspaceFile.originalSettings.context?.includeDirectories;
        const existing = Array.isArray(configured)
          ? configured.filter(
              (entry): entry is string => typeof entry === 'string',
            )
          : [];
        // `workspaceFile.settings` is the MERGED layer, and
        // `context.includeDirectories` merges with `MergeStrategy.CONCAT`, so
        // a user-scope value would land ahead of the workspace entries. Pairing
        // the two arrays by index would therefore resolve a workspace entry
        // with an unrelated user entry. Position them instead by removing this
        // layer's own leading entries and taking the next `existing.length`.
        // 日本語: `workspaceFile.settings` は統合済み（MERGED）の層で、`context.includeDirectories` は
        // `MergeStrategy.CONCAT`（連結）で統合されるので、ユーザースコープの値がワークスペースのエントリより前に来る。
        // 2 つの配列をインデックスで対応させると、ワークスペースのエントリを無関係なユーザーのエントリで解決してしまう。
        // 代わりにこの層自身の先頭エントリを除き、続く `existing.length` 個を取ることで位置を合わせる。
        const resolvedConfigured =
          workspaceFile.settings.context?.includeDirectories;
        const mergedResolved = Array.isArray(resolvedConfigured)
          ? resolvedConfigured.filter(
              (entry): entry is string => typeof entry === 'string',
            )
          : [];
        // `existing` (unresolved, workspace scope) sits at the END of the
        // merged array, after every other scope's entries. Locate that tail by
        // its unresolved spelling: an entry resolved from another scope cannot
        // equal a workspace spelling unless it is that same entry.
        // 日本語: `existing`（未解決、ワークスペーススコープ）は統合配列の「末尾」、他のすべてのスコープのエントリの後ろに
        // ある。その末尾部分を未解決の表記で特定する。別スコープから解決されたエントリは、同じエントリでない限り
        // ワークスペースの表記と等しくなり得ない。
        const resolvedForExisting =
          mergedResolved.length === existing.length
            ? mergedResolved
            : mergedResolved.slice(mergedResolved.length - existing.length);
        // Existing entries may be relative, use `~`, contain environment
        // variables, be non-canonical, or already be deleted. Resolve the
        // runtime value for matching and display while persisting the original
        // spelling.
        // 日本語: 既存のエントリは相対パス、`~` 使用、環境変数を含む、正規化されていない、既に削除済み、のいずれも
        // あり得る。照合と表示にはランタイムで解決した値を使い、永続化には元の表記を保つ。
        const entries = await Promise.all(
          existing.map(async (entry, index) => {
            const resolved = resolvedForExisting[index] ?? entry;
            return {
              entry,
              resolved,
              canonical: await resolveDirectoryEntry(resolved),
            };
          }),
        );
        const normalizedRawPath = path.resolve(rawPath);
        const nextEntries =
          action === 'add'
            ? entries.some(({ canonical }) => canonical === canonicalPath)
              ? entries
              : [
                  ...entries,
                  {
                    entry: canonicalPath,
                    resolved: canonicalPath,
                    canonical: canonicalPath,
                  },
                ]
            : entries.filter(
                ({ entry, canonical }) =>
                  canonical !== canonicalPath &&
                  entry !== rawPath &&
                  entry !== normalizedRawPath,
              );
        const next = nextEntries.map(({ entry }) => entry);
        const listChanged =
          next.length !== existing.length ||
          next.some((entry, index) => entry !== existing[index]);

        if (listChanged) {
          this.workspaceSettings.setValue(
            SettingScope.Workspace,
            'context.includeDirectories',
            next,
            undefined,
            { throwOnWriteFailure: true },
          );
        }

        const warnings: string[] = [];
        for (const config of configs) {
          const workspaceContext = config.getWorkspaceContext();
          if (action === 'add') {
            const before = workspaceContext.getDirectories().length;
            workspaceContext.addDirectory(canonicalPath);
            if (workspaceContext.getDirectories().length === before) continue;
          } else if (workspaceContext.isInitialDirectory(canonicalPath)) {
            // A session that /cd'd into this directory uses it as its working
            // directory. The workspace list still drops it; this session keeps
            // it as its root, so report that instead of failing the whole
            // workspace-level removal.
            // 日本語: このディレクトリに /cd したセッションは、そこを作業ディレクトリとして使っている。ワークスペース一覧からは
            // 外すが、このセッションはそれをルートとして保持し続けるので、ワークスペース単位の削除全体を失敗させず、その旨を報告する。
            warnings.push(
              `A session keeps ${canonicalPath} as its working directory`,
            );
            continue;
          } else if (!workspaceContext.removeDirectory(canonicalPath)) {
            continue;
          }
          try {
            if (config.shouldLoadMemoryFromIncludeDirectories()) {
              await config.refreshHierarchicalMemory();
            }
          } catch (error) {
            warnings.push(
              `Memory refresh failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
          try {
            const llmClient = config.getLlmClient();
            if (llmClient) {
              await llmClient.addDirectoryContext();
            }
          } catch (error) {
            warnings.push(
              `Model context refresh failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }

        return {
          primaryDirectory: this.config.getTargetDir(),
          directories: await Promise.all(
            nextEntries.map(({ resolved }) => resolveDirectoryEntry(resolved)),
          ),
          changed: listChanged,
          warnings,
        };
      }
      default:
        throw RequestError.methodNotFound(method);
    }
  }

  // --- private helpers ---
  // 日本語: --- 以下、private のヘルパー ---

  /**
   * Reverse tool channel (issue #5626, Phase 2). Build the session
   * `McpClientManager`'s `sendSdkMcpMessage` callback. Client-hosted
   * (extension) MCP servers are registered SDK-type, so the manager routes
   * their JSON-RPC through this callback. We forward each frame UP to the
   * parent serve process via the `qwen/control/client_mcp/message` ext-method;
   * the parent's `BridgeClient.extMethod` hands it to the per-WS-connection
   * `ClientMcpRegistrar`, which carries it down the daemon WS to the extension
   * and returns the correlated response (the `payload` field). All SDK-type
   * servers in this session share one callback — the `serverName` argument
   * routes to the right client-hosted server in the parent.
   *
   * 日本語
   * 逆方向ツールチャネル（issue #5626, フェーズ 2）。セッションの `McpClientManager` 用の `sendSdkMcpMessage`
   * コールバックを作る。クライアントホスト型（拡張機能）の MCP サーバーは SDK 型として登録されるので、マネージャーは
   * その JSON-RPC をこのコールバック経由で送る。各フレームは `qwen/control/client_mcp/message` ext メソッドで親の
   * serve プロセスへ「上向きに」転送され、親の `BridgeClient.extMethod` が WebSocket 接続ごとの
   * `ClientMcpRegistrar` に渡し、それがデーモンの WebSocket を下って拡張機能へ届け、対応する応答（`payload`
   * フィールド）を返す。このセッションの SDK 型サーバーはすべて 1 つのコールバックを共有し、`serverName` 引数で
   * 親側の正しいクライアントホスト型サーバーへ振り分ける。
   */
  private buildClientMcpSender(sessionId?: string): SendSdkMcpMessage {
    return (serverName: string, message: JSONRPCMessage) =>
      deliverClientMcpMessage(this.connection, serverName, message, sessionId);
  }

  private disposeTranscriptReplayConfig(config: Config): void {
    try {
      void Promise.resolve(config.getToolRegistry()?.stop()).catch((err) => {
        debugLogger.debug(
          `Transcript replay config tool registry stop failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    } catch (err) {
      debugLogger.debug(
        `Transcript replay config tool registry stop failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private disposeTranscriptReplayConfigs(): void {
    for (const entry of this.transcriptReplayConfigCache.values()) {
      if (entry.config) {
        this.disposeTranscriptReplayConfig(entry.config);
      }
    }
    this.transcriptReplayConfigCache.clear();
  }

  private async getTranscriptReplayConfig(
    cwd: string,
    settings: LoadedSettings,
  ): Promise<Config> {
    const key = path.resolve(cwd);
    const cached = this.transcriptReplayConfigCache.get(key);
    if (cached?.settings === settings) {
      if (cached.config) {
        return cached.config;
      }
      if (cached.pending) {
        return cached.pending;
      }
    } else if (cached?.config) {
      this.disposeTranscriptReplayConfig(cached.config);
    }

    const entry: TranscriptReplayConfigCacheEntry = { settings };
    const pending = this.newSessionConfig(
      cwd,
      [],
      settings,
      undefined,
      undefined,
      false,
      {
        skipMcpDiscovery: true,
        skipHooks: true,
        skipSkillManager: true,
        skipFileCheckpointing: true,
        // Read-only replay: tolerate tools that cannot construct without the
        // subsystems skipped above (e.g. SkillTool needs the SkillManager). The
        // registry is only consulted for optional tool_call metadata during
        // replay, and ToolCallEmitter falls back to the recorded tool name.
        // 日本語: 読み取り専用の再生: 上で省いたサブシステム無しでは構築できないツール（例: SkillTool は SkillManager が
        // 必要）を許容する。再生中、レジストリは任意の tool_call メタデータのためにしか参照されず、ToolCallEmitter は
        // 記録されたツール名にフォールバックする。
        lenientToolWarmup: true,
      },
      false,
    );
    entry.pending = pending;
    this.transcriptReplayConfigCache.set(key, entry);
    try {
      const config = await pending;
      const current = this.transcriptReplayConfigCache.get(key);
      if (current !== entry) {
        this.disposeTranscriptReplayConfig(config);
        if (current?.config) {
          return current.config;
        }
        if (current?.pending) {
          return current.pending;
        }
        throw new Error(
          'Transcript replay config was invalidated while loading',
        );
      }
      entry.config = config;
      entry.pending = undefined;
      return config;
    } catch (error) {
      if (this.transcriptReplayConfigCache.get(key) === entry) {
        this.transcriptReplayConfigCache.delete(key);
      }
      throw error;
    }
  }

  // 【補足】セッション専用の Config を作る入口。newSession / loadSession / unstable_resumeSession などから呼ばれる。
  // セッション ID を決め（未指定なら randomUUID() で生成）、sessionIdContext とランタイムルートの固定
  // （runWithPinnedRuntimeBaseDir）の中で newSessionConfigInRuntimeContext() に委譲し、そこで loadCliConfig() を呼ぶ。
  // ID 衝突などの core の例外は RequestError に変換する。
  private async newSessionConfig(
    cwd: string,
    mcpServers: McpServer[],
    settings: LoadedSettings,
    sessionSource?: SessionSource,
    sessionId?: string,
    resume?: boolean,
    initializeOptions: ConfigInitializeOptions = {},
    chatRecording?: boolean,
    restoreOptions?: SelectiveSessionRestoreOptions,
    executionEngine?: SessionExecutionEngine,
    startupSubscriptionModel?: string,
  ): Promise<Config> {
    // Transcript replay is the only recording-disabled Config and must remain
    // id-less; it borrows the validated target session context from extMethod.
    // 日本語: 記録無効の Config はトランスクリプト再生用だけで、ID 無しのままでなければならない。検証済みの対象
    // セッションのコンテキストは extMethod から借りる。
    const preserveIdlessSession =
      sessionId === undefined && chatRecording === false;
    const inheritedSessionId = preserveIdlessSession
      ? sessionIdContext.getStore()
      : undefined;
    // A generated id exists only to bind the debug-log context before Config
    // construction; loadCliConfig must not treat it as caller-supplied (the
    // occupancy check is for caller-chosen ids that may have a case-twin).
    // 日本語: 生成した ID は Config 構築前にデバッグログのコンテキストを結び付けるためだけのもの。loadCliConfig は
    // これを呼び出し元指定の ID として扱ってはならない（使用中チェックは、大文字小文字違いの双子があり得る
    // 呼び出し元指定 ID のためのもの）。
    const sessionIdGenerated =
      sessionId === undefined && !preserveIdlessSession;
    const effectiveSessionId =
      sessionId ?? (sessionIdGenerated ? randomUUID() : undefined);
    const debugSessionId =
      effectiveSessionId ?? inheritedSessionId ?? 'transcript-replay';
    try {
      this.assertManagedSessionAdmission(executionEngine);
      return await sessionIdContext.run(debugSessionId, () =>
        this.runWithPinnedRuntimeBaseDir(settings, cwd, async () => {
          await this.retryPendingConfigCleanup(
            Storage.getRuntimeBaseDir(),
            effectiveSessionId,
          );
          return this.newSessionConfigInRuntimeContext(
            cwd,
            mcpServers,
            settings,
            sessionSource,
            effectiveSessionId,
            resume,
            initializeOptions,
            chatRecording,
            restoreOptions,
            sessionIdGenerated,
            executionEngine,
            startupSubscriptionModel,
          );
        }),
      );
    } catch (error) {
      if (error instanceof SessionIdConflictError) {
        throw new RequestError(ACP_ERROR_CODES.INVALID_PARAMS, error.message, {
          errorKind: 'session_id_conflict',
          sessionId: error.sessionId,
        });
      }
      const writerError = getSessionWriterError(error);
      if (writerError) {
        throw new RequestError(writerError.rpcCode, writerError.message, {
          errorKind: writerError.errorKind,
        });
      }
      if (sessionId && restoreOptions) {
        throw mapSessionRestoreRequestError(error, sessionId);
      }
      // A session the host's engine cannot record or own, such as a Managed
      // one without chat recording, is refused rather than degraded.
      // 日本語: ホストのエンジンが記録・所有できないセッション（チャット記録の無い Managed セッションなど）は、
      // 機能を落として続行せず拒否する。
      if (error instanceof SessionExecutionEngineError) {
        throw mapSessionExecutionEngineRequestError(error, sessionId);
      }
      throw error;
    }
  }

  private async newSessionConfigInRuntimeContext(
    cwd: string,
    mcpServers: McpServer[],
    settings: LoadedSettings,
    sessionSource?: SessionSource,
    sessionId?: string,
    resume?: boolean,
    initializeOptions: ConfigInitializeOptions = {},
    chatRecording?: boolean,
    restoreOptions?: SelectiveSessionRestoreOptions,
    sessionIdGenerated?: boolean,
    executionEngine?: SessionExecutionEngine,
    startupSubscriptionModel?: string,
  ): Promise<Config> {
    const provisionalWorkspace = isReservedStandaloneSessionSourceType(
      sessionSource?.sourceType,
    );
    const agentHostReadOnly =
      sessionSource?.sourceType === AGENT_HOST_SESSION_SOURCE_TYPE;
    const useModelPreferences =
      this.isTrustedManagedParent() &&
      !this.conversationsRuntimeProvenance &&
      settings.isTrusted &&
      !provisionalWorkspace &&
      !agentHostReadOnly &&
      executionEngine !== 'managed' &&
      this.hostExecutionEngine !== 'managed';
    // ACP/IDE-injected servers are session-level: they must outrank a project
    // `.mcp.json` and stay un-gated. Collect them separately and pass them as
    // `sessionMcpServers` (top precedence tier) rather than merging into
    // `settings.mcpServers`, where `assembleMcpServers` would demote them below
    // `.mcp.json` (#4615).
    // 日本語: ACP/IDE から注入されたサーバーはセッションレベル。プロジェクトの `.mcp.json` より優先され、ゲートを
    // 通さない必要がある。`settings.mcpServers` に統合すると `assembleMcpServers` が `.mcp.json` より下位に格下げして
    // しまうので、別に集めて `sessionMcpServers`（最上位の優先層）として渡す（#4615）。
    const sessionMcpServers: Record<string, MCPServerConfig> = {};

    for (const server of agentHostReadOnly ? [] : mcpServers) {
      const stdioServer = toStdioServer(server);
      if (stdioServer) {
        const env: Record<string, string> = {};
        for (const { name: envName, value } of stdioServer.env) {
          env[envName] = value;
        }
        sessionMcpServers[stdioServer.name] = new MCPServerConfig(
          stdioServer.command,
          stdioServer.args,
          env,
        );
        continue;
      }

      const sseServer = toSseServer(server);
      if (sseServer) {
        const headers: Record<string, string> = {};
        for (const { name: headerName, value } of sseServer.headers) {
          headers[headerName] = value;
        }
        sessionMcpServers[sseServer.name] = new MCPServerConfig(
          undefined,
          undefined,
          undefined,
          undefined,
          sseServer.url,
          undefined,
          Object.keys(headers).length > 0 ? headers : undefined,
        );
        continue;
      }

      const httpServer = toHttpServer(server);
      if (httpServer) {
        const headers: Record<string, string> = {};
        for (const { name: headerName, value } of httpServer.headers) {
          headers[headerName] = value;
        }
        sessionMcpServers[httpServer.name] = new MCPServerConfig(
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          httpServer.url,
          Object.keys(headers).length > 0 ? headers : undefined,
        );
        continue;
      }
    }

    const mergedSettings = {
      ...settings.merged,
      experimental: {
        ...settings.merged.experimental,
        sessionWriterLease: this.sessionWriterLeaseEnabledAtStartup,
        ...(sessionSource?.sourceType === 'channel' || agentHostReadOnly
          ? { cron: false }
          : {}),
      },
    };

    const sessionArg =
      resume === true
        ? { resume: sessionId, sessionId: undefined }
        : {
            sessionId,
            sessionIdGenerated: sessionIdGenerated === true || undefined,
            resume: undefined,
          };
    const argvForSession = {
      ...this.argv,
      ...(startupSubscriptionModel
        ? {
            authType: AuthType.QWEN_SUBSCRIPTION,
            model: startupSubscriptionModel,
          }
        : {}),
      ...(provisionalWorkspace || agentHostReadOnly
        ? { experimentalLsp: false }
        : {}),
      ...(agentHostReadOnly ? { mcpConfig: undefined } : {}),
      // Docker sandbox relaunch injects a fixed --sandbox-session-id into
      // the ACP process argv. Without clearing it, every newSession()
      // inherits the same ID and the second session collides with the
      // first's writer lease (#7435).
      // 日本語: Docker サンドボックスでの再起動は、ACP プロセスの argv に固定の --sandbox-session-id を注入する。
      // これをクリアしないと、すべての newSession() が同じ ID を継承し、2 つ目のセッションが 1 つ目の書き込みリースと
      // 衝突する（#7435）。
      sandboxSessionId: undefined,
      ...sessionArg,
      continue: false,
      ...(chatRecording !== undefined ? { chatRecording } : {}),
    };

    const workflowAncestorTrustSession: {
      config: Config | undefined;
      sessionId: string | undefined;
    } = {
      config: undefined,
      sessionId: undefined,
    };
    const workflowAncestorTrustProvider =
      this.expectedPrivateParentCapability === undefined
        ? createLocalWorkflowAncestorTrustProvider(
            getOperatorTrustSettings(settings),
          )
        : this.hostExecutionEngine === 'legacy' && executionEngine !== 'managed'
          ? createParentWorkflowAncestorTrustProvider(this.connection, {
              isParentTrusted: () =>
                this.isTrustedManagedParent() &&
                this.workflowAncestorTrustConnected &&
                !this.managedShuttingDown,
              getSessionId: () => workflowAncestorTrustSession.sessionId,
              getCwdState: () => {
                const config = workflowAncestorTrustSession.config;
                if (!config) return undefined;
                try {
                  return {
                    canonicalTargetDir: realpathSync.native(
                      config.getTargetDir(),
                    ),
                    epoch: this.workflowAncestorTrustCwdEpochs.get(config) ?? 0,
                  };
                } catch {
                  return undefined;
                }
              },
            })
          : undefined;
    const config = await loadCliConfig(
      mergedSettings,
      argvForSession,
      cwd,
      // Ordinary ACP sessions preserve normal extension behavior. Agent Host
      // sessions pass [] because their workspace is a read-only capability.
      // 日本語: 通常の ACP セッションは拡張機能の通常動作を保つ。Agent Host のセッションはワークスペースが読み取り専用の
      // 能力なので [] を渡す。
      // 【補足】以下は loadCliConfig への位置引数の並び。各引数の意味は直前のコメントで示されている。
      agentHostReadOnly ? [] : undefined,
      // Pass separated hooks for proper source attribution
      // 日本語: 出所を正しく帰属させるため、スコープごとに分けたフック設定を渡す
      agentHostReadOnly ? {} : getSeparatedHookSettings(settings),
      // CRITICAL: close over the per-request `settings` (LoadedSettings
      // instance), NOT over the `mergedSettings` snapshot built above.
      // `LoadedSettings.setValue` replaces `_merged`, so a closure over the
      // snapshot would never see workspace toggles applied during the
      // session. ACP/Zed sessions otherwise leak persisted disabled skills
      // into the first <available_skills> at cold start.
      // 日本語: 重要: 上で作った `mergedSettings` のスナップショットではなく、リクエスト単位の `settings`
      // （LoadedSettings インスタンス）をクロージャで捕捉すること。`LoadedSettings.setValue` は `_merged` を置き換えるので、
      // スナップショットを捕捉するとセッション中に適用されたワークスペースの切り替えが見えない。そうでなければ
      // ACP/Zed セッションは、コールドスタート時の最初の <available_skills> に永続化済みの無効スキルを漏らしてしまう。
      agentHostReadOnly ? undefined : buildDisabledSkillNamesProvider(settings),
      agentHostReadOnly ? undefined : sessionMcpServers,
      // The daemon owns the settings watcher lifecycle.
      // 日本語: 設定ファイル監視のライフサイクルはデーモンが持つ（ここでは渡さない）。
      undefined,
      // A duplicate caller-supplied session id must fail this one request,
      // not process.exit(1) the shared ACP child and every session on its
      // channel. newSessionConfig maps the throw to a RequestError.
      // 日本語: 呼び出し元指定のセッション ID が重複したら、このリクエストだけを失敗させるべきで、共有の ACP 子プロセスと
      // そのチャネル上の全セッションを process.exit(1) で落としてはならない。newSessionConfig がその throw を
      // RequestError に変換する。
      true,
      this.managedToolInvocationGuard ||
        restoreOptions ||
        provisionalWorkspace ||
        agentHostReadOnly ||
        executionEngine ||
        workflowAncestorTrustProvider ||
        useModelPreferences
        ? {
            ...(useModelPreferences
              ? {
                  workspaceModelPreferences: true,
                  modelPreferences: copyModelPreferences(
                    settings.merged.model?.preferences,
                  ),
                }
              : {}),
            ...(workflowAncestorTrustProvider
              ? { workflowAncestorTrustProvider }
              : {}),
            ...(provisionalWorkspace
              ? { provisionalWorkspace: true as const }
              : {}),
            ...(executionEngine ? { executionEngine } : {}),
            ...(agentHostReadOnly ? { agentHostReadOnly: true as const } : {}),
            // Only the Managed host accepts `managed`: its tools run in the
            // session's Runtime worker.
            // 日本語: `managed` を受け付けるのは Managed ホストだけ。そのツールはセッションの Runtime ワーカーで実行される。
            ...(executionEngine === 'managed' && this.managedRuntimeEnvironment
              ? {
                  managedRuntimeEnvironment: this.managedRuntimeEnvironment,
                  onManagedEngineQuarantine: (
                    quarantined: boolean,
                    reason: Error,
                  ) => this.setManagedEngineQuarantine(quarantined, reason),
                }
              : {}),
            ...(this.managedToolInvocationGuard
              ? { toolInvocationGuard: this.managedToolInvocationGuard }
              : {}),
            ...(restoreOptions && sessionId
              ? {
                  sessionRestore: {
                    projectionSource: (restoreSessionId) => {
                      const worktreeRoot = settings?.merged?.worktree?.root;
                      return new SessionService(cwd, {
                        runtimeBaseDir: Storage.getRuntimeBaseDir(),
                        ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
                      }).readRestoreProjection(
                        restoreSessionId,
                        restoreOptions,
                      );
                    },
                  },
                }
              : {}),
          }
        : undefined,
      agentHostReadOnly ? undefined : buildEnabledSkillNamesProvider(settings),
      // Live per-request settings, for the same reason as the skill provider
      // above: the YOLO-exit re-gate reads the block the session holds now.
      // 日本語: 上のスキルのプロバイダーと同じ理由で、稼働中のリクエスト単位設定を使う。YOLO モード離脱時の再ゲートは、
      // セッションが「今」保持しているブロックを読む。
      agentHostReadOnly
        ? undefined
        : () => getProjectHooksForApproval(settings),
    );
    if (
      this.isTrustedManagedParent() &&
      process.env[QWEN_CODE_SERVE_ENV] === '1' &&
      !provisionalWorkspace &&
      !agentHostReadOnly
    ) {
      config.bindProjectMemoryToWorkspace(
        this.config.getProjectMemoryOwner().memoryBaseDir,
      );
    }
    workflowAncestorTrustSession.config = config;
    // /clear rotates the recording ID while the ACP transport keeps its ID.
    // 日本語: /clear は記録用 ID を入れ替えるが、ACP トランスポート側は元の ID のまま保つ。
    workflowAncestorTrustSession.sessionId = normalizeSessionIdForLookup(
      config.getSessionId(),
    );
    if (sessionSource) {
      config.setSessionSource(sessionSource.sourceType, sessionSource.sourceId);
    }
    config.setArtifactSnapshotsEnabled(
      !agentHostReadOnly && this.isTrustedManagedParent(),
    );
    if (
      !agentHostReadOnly &&
      this.clientCapabilities?._meta?.['qwen.goalProposals'] === true
    ) {
      config.setGoalProposalHostSupported(true);
    }
    // Only the daemon bridge, whose Web Shell renders MCP Apps, declares this;
    // TUI, headless, editor and channel clients never receive Generated UI.
    // 日本語: これを宣言するのは MCP Apps を描画できる Web Shell を持つデーモンのブリッジだけ。TUI、ヘッドレス、エディタ、
    // チャネルのクライアントが Generated UI を受け取ることはない。
    if (this.clientCapabilities?._meta?.['qwen.mcpAppHost'] === true) {
      config.setMcpAppHostSupported(true);
    }
    if (chatRecording !== false) {
      this.initializingConfigs.add(config);
    }
    try {
      this.assertManagedSessionAdmission(executionEngine);
      if (this.isTrustedManagedParent()) {
        // A child carrying the Conversations provenance marker writes through
        // the mandatory session writer lease and may reclaim a provably dead
        // same-domain writer; ordinary managed children keep the container
        // contract.
        // 日本語: Conversations の出自マーカーを持つ子プロセスは、必須のセッション書き込みリースを通じて書き込み、
        // 確実に死んでいる同一ドメインの書き込み器を回収（reclaim）できる。通常の managed 子プロセスはコンテナの
        // 取り決めを保つ（回収しない）。
        config.setSessionWriterReclaimPolicy(
          this.conversationsRuntimeProvenance ? 'local' : 'never',
        );
        config.setSessionWriterTakeoverPolicy('certified');
      }
    } catch (error) {
      return this.cleanupAfterRequestFailure(error, () =>
        this.cleanupUnstoredConfig(config),
      );
    }
    // Ordinary ACP sessions explicitly enable checkpoints so /rewind works
    // across daemon resume. Agent Host sessions must remain workspace-read-only.
    // 日本語: 通常の ACP セッションはデーモンの再開をまたいで /rewind が動くよう、チェックポイントを明示的に有効にする。
    // Agent Host のセッションはワークスペースを読み取り専用のまま保つ必要がある。
    const effectiveInitializeOptions: ConfigInitializeOptions =
      agentHostReadOnly
        ? {
            ...initializeOptions,
            skipHooks: true,
            skipMcpDiscovery: true,
            skipSkillManager: true,
            skipFileCheckpointing: true,
            lenientToolWarmup: true,
          }
        : initializeOptions;
    if (
      !effectiveInitializeOptions.skipFileCheckpointing &&
      typeof config.enableFileCheckpointing === 'function'
    ) {
      config.enableFileCheckpointing();
    }
    // Reverse tool channel (issue #5626, Phase 2). Runtime-added MCP servers
    // (notably client-hosted/extension SDK servers registered via
    // `workspaceMcpRuntimeAdd`) live in a private per-Config map that
    // `loadCliConfig` does NOT re-read — it only reloads the settings layer.
    // A session created AFTER a client MCP server was registered would
    // therefore start with an empty runtime overlay and never discover the
    // client-hosted tools, so a model-driven `tools/call` for them would fail
    // with "not found in registry". Copy the bootstrap/workspace Config's
    // runtime servers onto the new session Config BEFORE `config.initialize()`
    // so its discovery pass picks them up and binds THIS session's
    // `sendSdkMcpMessage` (SDK servers route through the per-session callback).
    // Guarded + additive: no runtime servers ⇒ no-op, and settings-based MCP
    // servers (already re-read by `loadCliConfig`) are untouched.
    // 日本語: 逆方向ツールチャネル（issue #5626, フェーズ 2）。ランタイムで追加された MCP サーバー（特に
    // `workspaceMcpRuntimeAdd` で登録されたクライアントホスト型/拡張機能の SDK サーバー）は、Config ごとの非公開マップに
    // あり、`loadCliConfig` はそれを読み直さない（設定層だけを再読み込みする）。そのため、クライアント MCP サーバーの
    // 登録「後」に作られたセッションは空のランタイム上書き層で始まってクライアントホスト型ツールを検出できず、モデルが
    // それらを `tools/call` すると "not found in registry" で失敗してしまう。そこで `config.initialize()` の「前に」
    // ブートストラップ/ワークスペースの Config のランタイムサーバーを新しいセッションの Config へコピーし、検出処理が
    // それらを拾ってこのセッションの `sendSdkMcpMessage` を結び付けるようにする（SDK サーバーはセッション単位の
    // コールバックを通る）。ガード付きかつ追加的: ランタイムサーバーが無ければ何もせず、設定ベースの MCP サーバー
    // （`loadCliConfig` が既に読み直している）には触れない。
    if (
      !agentHostReadOnly &&
      typeof this.config.getRuntimeMcpServers === 'function' &&
      typeof config.addRuntimeMcpServer === 'function'
    ) {
      const bootstrapRuntimeMcpServers = this.config.getRuntimeMcpServers();
      for (const [runtimeServerName, runtimeServerConfig] of Object.entries(
        bootstrapRuntimeMcpServers,
      )) {
        config.addRuntimeMcpServer(runtimeServerName, runtimeServerConfig);
      }
    }
    // Inject the workspace-shared MCP transport pool BEFORE
    // `config.initialize()` so the ToolRegistry picks it up.
    // 日本語: ワークスペース共有の MCP トランスポートプールを `config.initialize()` の「前に」注入し、
    // ToolRegistry がそれを使うようにする。
    if (
      !agentHostReadOnly &&
      this.mcpPool !== undefined &&
      typeof config.setMcpTransportPool === 'function'
    ) {
      config.setMcpTransportPool(this.mcpPool);
    }
    // Register the MCP budget-event callback BEFORE `config.initialize()`
    // so it catches events from both synchronous and background discovery.
    // 日本語: MCP 予算イベントのコールバックを `config.initialize()` の「前に」登録し、同期的な検出とバックグラウンドの
    // 検出の両方のイベントを捕まえる。
    const wiredSessionId =
      typeof config.getSessionId === 'function'
        ? config.getSessionId()
        : undefined;
    // When the workspace-scoped budget controller is active, skip the
    // per-session callback to prevent double-firing. Daemons without
    // a configured budget keep the per-session callback.
    // 日本語: ワークスペース単位の予算コントローラーが有効なら、二重発火を防ぐためセッション単位のコールバックは省く。
    // 予算が設定されていないデーモンはセッション単位のコールバックを維持する。
    const skipPerSessionBudgetCallback = this.workspaceMcpBudget !== undefined;
    if (
      !agentHostReadOnly &&
      !skipPerSessionBudgetCallback &&
      typeof config.setMcpBudgetEventCallback === 'function' &&
      wiredSessionId !== undefined
    ) {
      const acpSessionId = wiredSessionId;
      config.setMcpBudgetEventCallback((event) => {
        sessionIdContext.run(config.getSessionId(), () => {
          // Fire-and-forget. `.catch` suppresses unhandled rejections
          // and logs at debug level for operator visibility.
          // 日本語: 投げっぱなし。`.catch` で未処理の reject を抑え、運用者が見られるよう debug レベルでログに残す。
          void this.connection
            .extNotification('qwen/notify/session/mcp-budget-event', {
              v: 1,
              sessionId: acpSessionId,
              ...event,
            })
            .catch((err: unknown) => {
              debugLogger.debug(
                `MCP budget extNotification dropped ` +
                  `(session=${acpSessionId}, kind=${event.kind}): ` +
                  `${err instanceof Error ? err.message : String(err)}`,
              );
            });
        });
      });
    }
    if (!provisionalWorkspace && chatRecording !== false) {
      this.bindSessionSourceService(config);
      this.bindGeneratedUiStateService(config);
    }
    // A hidden agent session the session-agents orchestrator planned. Looked
    // up before `initialize()` so the session is marked before its tools are
    // built (see Config.markSessionAgentSession). A plain read of
    // daemon-written state; the claim itself is still only `sourceType`.
    // 日本語: session-agents のオーケストレーターが計画した隠しエージェントセッション。ツールが構築される前に
    // セッションへ印を付けるため、`initialize()` の前に検索する（Config.markSessionAgentSession を参照）。デーモンが
    // 書いた状態を素直に読むだけで、主張そのものは依然として `sourceType` だけ。
    let sessionAgentBinding: SessionAgentNativeBinding | undefined;
    try {
      if (
        sessionSource?.sourceType === AGENT_SESSION_SOURCE_TYPE &&
        sessionSource.sourceId
      ) {
        sessionAgentBinding = await findSessionAgentBinding(
          cwd,
          wiredSessionId,
          sessionSource.sourceId,
        );
        if (
          sessionAgentBinding &&
          typeof config.markSessionAgentSession === 'function'
        ) {
          config.markSessionAgentSession();
        }
      }
      await config.initialize({
        ...effectiveInitializeOptions,
        // Reverse tool channel (issue #5626, Phase 2): bind the session
        // manager's SDK MCP callback to the `client_mcp/message` ext-method so a
        // client-hosted (extension) MCP server added at runtime reaches the
        // daemon WS. Servers that aren't client-hosted never use this callback
        // (the daemon only adds SDK-type runtime servers for client MCP).
        // 日本語: 逆方向ツールチャネル（issue #5626, フェーズ 2）: セッションのマネージャーの SDK MCP コールバックを
        // `client_mcp/message` ext メソッドに結び付け、ランタイムで追加されたクライアントホスト型（拡張機能）の MCP
        // サーバーがデーモンの WebSocket に届くようにする。クライアントホスト型でないサーバーはこのコールバックを使わない
        // （デーモンはクライアント MCP 用にしか SDK 型のランタイムサーバーを追加しない）。
        sendSdkMcpMessage: agentHostReadOnly
          ? undefined
          : this.buildClientMcpSender(wiredSessionId),
      });
      // initialize() creates the definition manager. Resolve the identity
      // afterwards, but before publishing or prompting this session.
      // 日本語: initialize() が定義マネージャーを作る。識別情報の解決はその後、ただしこのセッションを公開したり
      // プロンプトを処理したりする前に行う。
      if (sessionSource?.sourceType === AGENT_SESSION_SOURCE_TYPE) {
        if (!sessionSource.sourceId) {
          throw RequestError.invalidParams(
            undefined,
            'An agent session must name the agent it is',
          );
        }
        // Refuse, rather than silently continuing as an ordinary session. A
        // downgrade would hand the client a session it believes is an agent's:
        // it would carry the agent's name and be resumed as that agent later,
        // with none of the persona or tools that make the claim true.
        // Guarded like the other optional Config reads in this file. Absent
        // means not enabled, which refuses — the safe direction here, since the
        // alternative is granting an agent persona on a Config that cannot say
        // whether the operator opted in.
        // A remote Host runs a coordinator's turn under a binding its daemon
        // wrote for that turn (`remotePersona`); being a runtime does not
        // require this workspace to run collaboration itself (session-multi-agent design §8-5).
        // 日本語
        // 普通のセッションとして黙って続行せず拒否する。格下げすると、クライアントはエージェントのセッションだと
        // 信じているセッションを受け取る。それはエージェントの名前を持ち、後でそのエージェントとして再開されるのに、
        // その主張を真にするペルソナもツールも持たない。
        // このファイルの他の任意の Config 読み取りと同様にガードする。存在しなければ「無効」を意味し拒否する。これは
        // ここでは安全な方向で、もう一方は運用者がオプトインしたかを答えられない Config にエージェントのペルソナを
        // 与えることになるから。
        // リモートホストは、コーディネーターのターンを、そのデーモンがそのターン用に書いた結び付け（`remotePersona`）の
        // 下で実行する。ランタイムであることは、このワークスペース自身が協調機能を実行することを要求しない
        // （session-multi-agent 設計 §8-5）。
        const remotePersona = sessionAgentBinding?.remotePersona;
        const collaborationEnabled =
          remotePersona !== undefined ||
          (typeof config.isAgentCollaborationEnabled === 'function' &&
            config.isAgentCollaborationEnabled());
        if (!collaborationEnabled) {
          throw RequestError.invalidParams(
            undefined,
            'Agent collaboration is disabled on this daemon (experimental.agentCollaboration)',
          );
        }
        // Server binding. `sourceType` and `sourceId` both arrive from the
        // client, so on their own they are a claim, not a credential — without
        // this check any caller with daemon access could ask for an agent's
        // persona. What makes the claim true is a session-agents binding,
        // persisted by the orchestrator, that planned this very session id
        // for a live run of that agent (looked up above). Deliberately not
        // gated on the opt-in: with collaboration on is exactly when the
        // check has to hold.
        // 日本語: サーバー側の結び付け確認。`sourceType` と `sourceId` はどちらもクライアントから届くので、それだけでは
        // 主張であって資格情報ではない。このチェックが無いと、デーモンにアクセスできる誰もがエージェントのペルソナを
        // 要求できてしまう。主張を真にするのは、オーケストレーターが永続化した session-agents の結び付けで、そのエージェントの
        // 稼働中の実行のためにまさにこのセッション ID を計画したもの（上で検索済み）。意図的にオプトインの有無では
        // ゲートしない。協調機能が有効なときこそ、このチェックが成り立たなければならないから。
        // 【補足】認可（authorization）の要点: クライアント申告値を信用せず、サーバー側に保存された記録で裏付ける。
        if (!sessionAgentBinding) {
          throw RequestError.invalidParams(
            undefined,
            'No dispatched run claims this session for that agent',
          );
        }
        let personaModel: string | undefined;
        if (remotePersona) {
          // Not in this Host's roster: the coordinator sent the persona. No
          // tool allowlist — every tool stays behind approval, which round-
          // trips to the coordinator's session.
          // 日本語: このホストの名簿（roster）には無く、コーディネーターがペルソナを送ってきた。ツールの許可リストは無い。
          // すべてのツールは承認の後ろに置かれ、承認はコーディネーターのセッションへ往復する。
          config.applyWorkspaceAgentPersona(
            buildRemoteSessionAgentSystemPrompt(remotePersona),
            remotePersona.name,
            undefined,
          );
          personaModel = remotePersona.model;
        } else {
          const persona = await resolveAgentPersona(
            config,
            sessionSource.sourceId,
          );
          if (persona.status !== 'resolved') {
            throw RequestError.invalidParams(undefined, persona.error);
          }
          config.applyWorkspaceAgentPersona(
            persona.systemPrompt,
            persona.agent.name,
            persona.toolConfig.executionAllowedTools,
            persona.toolConfig.disallowedTools,
          );
          personaModel = persona.model;
        }
        const currentAuthType = config.getModelsConfig().getCurrentAuthType();
        const model = resolveModelId(personaModel, {
          ...buildModelIdContext(config),
          currentModel: undefined,
          currentAuthType,
        });
        if (model?.authType && model.authType !== currentAuthType) {
          await config.switchModel(model.authType, model.modelId, {
            requireCachedCredentials:
              model.authType === AuthType.QWEN_OAUTH &&
              model.authType !== currentAuthType,
          });
        } else if (model) {
          await config.setModel(model.modelId, { reason: 'workspace-agent' });
        }
        await config.getLlmClient().refreshSystemInstruction();
      }
      this.assertManagedSessionAdmission(executionEngine);
    } catch (error) {
      return this.cleanupAfterRequestFailure(error, () =>
        this.cleanupUnstoredConfig(config),
      );
    }
    if (!provisionalWorkspace && !agentHostReadOnly) {
      startNonInteractiveOpenAILogHousekeeping(config, settings);
    }
    // ACP sessions served to browser clients are interactive: MCP tools can
    // arrive progressively, but session creation/loading must not wait for a
    // slow or wedged server discovery.
    // 日本語: ブラウザクライアントに提供される ACP セッションは対話型。MCP ツールは段階的に届いてよいが、セッションの
    // 作成/読み込みが遅い・固まったサーバー検出を待ってはならない（だから `void` で待たずに走らせる）。
    if (!provisionalWorkspace && !agentHostReadOnly) {
      void this.surfaceMcpFailuresWhenReady(config);
    }
    return config;
  }

  private bindGeneratedUiStateService(config: Config): void {
    if (!this.isTrustedManagedParent() || !config.getChatRecordingService())
      return;
    config.setGeneratedUiStateServiceFactory(() => {
      const sessionId = config.getSessionId();
      const recording = config.getChatRecordingService();
      const sessions = config.getSessionService();
      return new GeneratedUiStateService({
        load: async () => {
          if (!recording) return { unavailable: true };
          await recording.flush();
          return sessions.readGeneratedUiStates(sessionId);
        },
        persist: async (payload, generation) => {
          if (!recording) throw new Error('Chat recording unavailable');
          await recording.recordGeneratedUiState(payload, generation);
        },
        branchGeneration: () => recording?.getBranchGeneration() ?? 0,
      });
    });
  }

  private bindSessionSourceService(config: Config): void {
    if (this.isTrustedManagedParent() && config.getChatRecordingService()) {
      config.setSessionSourceServiceFactory(() => {
        const sourceSessionId = config.getSessionId();
        const recording = config.getChatRecordingService();
        const sourceSessions = config.getSessionService();
        const workspaceCwd = config.storage.getProjectRoot();
        return new SessionSourceService({
          sessionId: sourceSessionId,
          workspaceCwd: () => workspaceCwd,
          load: async () => {
            if (!recording)
              throw new SessionSourceError(
                'source_persistence_unavailable',
                'Chat recording service unavailable',
              );
            await recording.flush();
            return sourceSessions.readSessionSources(sourceSessionId);
          },
          persist: async (snapshot) => {
            if (!recording)
              throw new SessionSourceError(
                'source_persistence_unavailable',
                'Chat recording service unavailable',
              );
            await recording.recordSessionSourcesSnapshot(snapshot);
          },
          notify: (revision) =>
            this.connection.extNotification(
              'qwen/notify/session/sources-changed',
              { sessionId: sourceSessionId, revision },
            ),
        });
      });
    }
  }

  private async surfaceMcpFailuresWhenReady(config: Config): Promise<void> {
    try {
      await config.waitForMcpReady();
    } catch (err) {
      debugLogger.error(
        `MCP discovery readiness failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }

    const failedMcpServers =
      typeof config.getFailedMcpServerNames === 'function'
        ? config.getFailedMcpServerNames()
        : [];
    if (failedMcpServers.length > 0) {
      process.stderr.write(
        `Warning: MCP server(s) failed to start: ${failedMcpServers.join(', ')}. ` +
          `Continuing with built-in tools and any servers that did connect.\n`,
      );
    }
  }

  private async refreshAuthWithPersistedReasoning(
    config: Config,
    settings: LoadedSettings,
    authType: AuthType,
    isInitialAuth?: boolean,
    sessionSelection?: ReasoningSelection,
    subscriptionFallbackModel?: string,
  ): Promise<void> {
    if (subscriptionFallbackModel === undefined) {
      await config.refreshAuth(authType, isInitialAuth);
    } else {
      await config.refreshAuth(
        authType,
        isInitialAuth,
        subscriptionFallbackModel,
      );
    }
    const selection =
      sessionSelection ??
      (config.hasWorkspaceModelReasoningPreference?.()
        ? undefined
        : parseReasoningSelection(settings.merged.model?.reasoningEffort));
    if (!selection || selection === REASONING_EFFORT_DEFAULT) {
      return;
    }
    const generation = config.getContentGeneratorConfig?.();
    const modelId = generation?.model ?? config.getModel();
    const requestModel = getRequestModel(generation ?? {}, modelId);
    const modelReasoning = getConfiguredModelReasoning(config, modelId);
    if (
      !isReasoningSelectionSupported(
        requestModel,
        selection,
        requestModel === modelId && generation?.thinkingMandatory === true,
        modelReasoning,
      )
    ) {
      return;
    }
    if (generation && modelReasoning && !modelReasoning.toggleOnly) {
      clearReasoningRequestOverrides(generation, config);
    }
    if (
      selection === REASONING_EFFORT_NONE ||
      (generation &&
        getDeepSeekReasoningState(
          generation,
          resolveReasoningForModel(config, generation),
        ))
    ) {
      applyReasoningSelection(config, selection);
    }
  }

  private async restoreSessionModel(
    config: Config,
    settings: LoadedSettings,
    projection: SessionRestoreProjection | undefined,
    authenticate: () => Promise<void>,
    allowSubscriptionStartupFallback = false,
  ): Promise<void> {
    const subscriptionFallbackModel = allowSubscriptionStartupFallback
      ? getSubscriptionStartupFallbackModel(
          settings,
          config.getModelsConfig().getCurrentAuthType(),
          config,
        )
      : undefined;
    try {
      await restoreSessionModelThenAuthenticate(
        config,
        projection,
        authenticate,
        subscriptionFallbackModel,
      );
    } catch (error) {
      const auth = settings.merged.security?.auth;
      if (
        auth?.selectedType !== AuthType.QWEN_SUBSCRIPTION ||
        !(error instanceof Error && isSubscriptionSessionExpired(error.cause))
      ) {
        throw error;
      }

      // A signed-out workspace subscription can shadow a saved user model.
      // Only recover with that selection if the workspace can still use its route.
      // 日本語: サインアウトしたワークスペースのサブスクリプションが、保存済みのユーザーモデルを覆い隠すことがある。
      // その選択で回復するのは、ワークスペースがまだその経路を使える場合だけ。
      const user = settings.user.settings;
      const selectedType = user.security?.auth?.selectedType;
      const modelId = user.model?.name;
      const baseUrl = user.model?.baseUrl;
      if (
        !selectedType ||
        selectedType === AuthType.QWEN_SUBSCRIPTION ||
        selectedType === AuthType.QWEN_OAUTH ||
        !modelId
      ) {
        throw error;
      }
      try {
        const authType = resolveModelSelectionAuthType(
          selectedType,
          modelId,
          settings.merged.modelProviders,
          settings.merged.providerProtocol,
          baseUrl,
        );
        if (
          (!auth.enforcedType || auth.enforcedType === authType) &&
          config.getResolvedModelConfig(authType, modelId, baseUrl)
        ) {
          await config.switchModel(authType, modelId, { baseUrl });
          await authenticate();
          return;
        }
      } catch (fallbackError) {
        debugLogger.debug(
          'Could not restore with saved user model',
          fallbackError,
        );
      }
      throw error;
    }
  }

  private canUseSubscriptionStartupFallback(
    executionEngine: SessionExecutionEngine | undefined,
    sessionSource: SessionSource | undefined,
  ): boolean {
    return (
      executionEngine !== 'managed' &&
      sessionSource?.sourceType !== AGENT_SESSION_SOURCE_TYPE &&
      sessionSource?.sourceType !== AGENT_HOST_SESSION_SOURCE_TYPE &&
      !isReservedStandaloneSessionSourceType(sessionSource?.sourceType) &&
      this.argv.model === undefined &&
      this.argv.authType === undefined
    );
  }

  private async ensureAuthenticated(
    config: Config,
    settings: LoadedSettings,
    allowSubscriptionStartupFallback = false,
  ): Promise<void> {
    const selectedType = config.getModelsConfig().getCurrentAuthType();
    if (!selectedType) {
      throw RequestError.authRequired(
        { authMethods: pickAuthMethodsForAuthRequired() },
        'Use /auth to sign in or configure a model first.',
      );
    }

    try {
      await this.refreshAuthWithPersistedReasoning(
        config,
        settings,
        selectedType,
        true,
        undefined,
        allowSubscriptionStartupFallback
          ? getSubscriptionStartupFallbackModel(settings, selectedType, config)
          : undefined,
      );
    } catch (e) {
      debugLogger.error(`Authentication failed: ${e}`);
      const error = RequestError.authRequired(
        {
          authMethods: pickAuthMethodsForAuthRequired(selectedType),
        },
        'Authentication failed: ' + (e as Error).message,
      );
      error.cause = e;
      throw error;
    }
  }

  /**
   * Pins the workflow gate of every live Session whose effective gate
   * actually changes to `enabled`, dropping the bound plan revision on those
   * sessions, then records `enabled` as the daemon-held override. The no-op
   * decision is per-session because neither caller's own state can answer it:
   * on a first UI write the override is still `undefined` although sessions
   * already derive the pushed value from settings (a shadowed workspace
   * write), and a reload diff can fire against a stale settings view that the
   * UI write path never updated. Each session's live value is read BEFORE the
   * field reassignment below so a pinned provider cannot report the new value
   * as its "before" state. The provider reads the field rather than capturing
   * a value so a later re-derivation (a settings-file reload) reaches
   * sessions that were pinned earlier. Returns the number of sessions whose
   * gate changed.
   *
   * 日本語
   * 実効ゲートが実際に `enabled` へ変わる稼働中の各 Session についてワークフローゲートを固定し、それらのセッションの
   * 結び付いたプランのリビジョンを破棄した後、`enabled` をデーモンが持つ上書き値として記録する。無操作かどうかの判断は
   * セッションごとに行う。どちらの呼び出し元の状態でも答えられないから: UI からの最初の書き込みでは上書き値はまだ
   * `undefined` だが、セッションは既に送られた値を設定から導いている（覆い隠されたワークスペースの書き込み）ことがあり、
   * 再読み込みの差分は UI の書き込み経路が更新しなかった古い設定ビューに対して発火し得る。各セッションの現在値は下の
   * フィールド再代入の「前に」読むので、固定済みのプロバイダーが新しい値を「変更前」として報告することはない。
   * プロバイダーは値を捕捉せずフィールドを読むので、後の再導出（設定ファイルの再読み込み）が以前に固定された
   * セッションにも届く。ゲートが変わったセッション数を返す。
   */
  private applySessionWorkflowOverrideToLiveSessions(enabled: boolean): number {
    let sessionsUpdated = 0;
    for (const session of this.sessions.values()) {
      const config = session.getConfig();
      if (config.isSessionWorkflowEnabled?.() === enabled) {
        continue;
      }
      config.setSessionWorkflowEnabledProvider?.(
        () => this.sessionWorkflowEnabledOverride === true,
      );
      session.clearActiveTodoPlanRevision();
      sessionsUpdated++;
    }
    this.sessionWorkflowEnabledOverride = enabled;
    return sessionsUpdated;
  }

  private setupFileSystem(config: Config): void {
    if (!this.clientCapabilities?.fs) return;

    const acpFileSystemService = new AcpFileSystemService(
      this.connection,
      config.getSessionId(),
      this.clientCapabilities.fs,
      config.getFileSystemService(),
      {
        localReadRoots: () =>
          Storage.runWithResolvedRuntimeBaseDir(
            config.getSessionRuntimeBaseDir(),
            () => buildAcpLocalReadRoots(config),
          ),
      },
    );
    config.setFileSystemService(acpFileSystemService);
  }

  /**
   * `retry` or `rerun` of a run no registry here holds: one a previous daemon
   * process ran, or one this session's registry has evicted. Its snapshot is
   * the only record left of what it ran and with what.
   *
   * 日本語
   * ここのどのレジストリにも無い実行（以前のデーモンプロセスが実行したもの、またはこのセッションのレジストリから
   * 追い出されたもの）の `retry` または `rerun`。何を何の引数で実行したかの記録は、そのスナップショットしか残っていない。
   */
  private async restartWorkflowRunFromHistory(
    sessionId: string,
    config: Config,
    action: 'retry' | 'rerun',
    runId: string,
    mutationClaim: string,
  ): Promise<WorkflowActionResult> {
    // The id is joined into paths under the runs directory. A live registry
    // entry vouched for it until now; a client's `taskId` does not.
    // 日本語: この ID は runs ディレクトリ配下のパスに連結される。これまでは稼働中のレジストリエントリがその正当性を
    // 保証していたが、クライアントの `taskId` は保証しない（パストラバーサル対策として形式を検証する）。
    if (!isWorkflowRunId(runId)) return { changed: false };
    const registry = config.getWorkflowRunRegistry();
    // A run whose process exited mid-run has only the snapshot of an earlier
    // attempt until its checkpoint is claimed. Claimed before the lock below,
    // which the claim takes too.
    // 日本語: 実行途中でプロセスが終了した実行は、そのチェックポイントが回収されるまで以前の試行のスナップショットしか
    // 持たない。下のロックより前に回収する（回収処理自体も同じロックを取る）。
    await claimInterruptedWorkflowRun(config, runId);
    const attempt = await tryWithWorkflowTaskMutation(
      mutationClaim,
      async (): Promise<WorkflowActionResult> => {
        // Under this lock no start of the run can begin in this process —
        // the runner takes the same lock to resume — so nothing read below
        // goes stale before the retry registers.
        // 日本語: このロックの下では、このプロセス内でこの実行の開始は始まり得ない（ランナーは再開時に同じロックを取る）ので、
        // 下で読むものは retry の登録前に古くならない。
        const current = registry.get(runId);
        if (current) return { changed: false, status: current.status };
        // A run that is live is not history, whatever its snapshot says:
        // starting here, settling here under a handle its evicted entry no
        // longer shows (terminal entries are capped), or running in a
        // sibling session. A rerun takes a new run id and so cannot corrupt
        // the live run, but it would spend a second run's worth of tokens
        // on work already in flight — and the live path refuses it too,
        // because a live entry is not in a terminal state.
        // 日本語: 稼働中の実行は、スナップショットが何と言おうと履歴ではない（ここで開始中、追い出されたエントリでは
        // もう見えないハンドルの下でここで決着中（終了済みエントリは件数上限がある）、または兄弟セッションで実行中）。
        // rerun は新しい run ID を取るので稼働中の実行を壊すことはないが、既に進行中の作業に 2 回分のトークンを使うことになり、
        // 稼働中エントリは終了状態ではないので稼働中の経路もそれを拒否する。
        if (
          QwenAgent.isWorkflowRunLiveInRegistry(registry, runId) ||
          this.isWorkflowRunLiveOutsideSession(sessionId, runId)
        ) {
          return { changed: false };
        }
        const snapshot = await readWorkflowSnapshot(config, runId);
        if (!snapshot) return { changed: false };
        if (
          (action === 'retry' && snapshot.status !== 'failed') ||
          (!snapshot.script && !snapshot.scriptPath)
        ) {
          return { changed: false, status: snapshot.status };
        }
        // A checkpoint the claim above left in place records a process that
        // has not been seen to exit: one still running here, one on another
        // machine (never claimed, because its liveness cannot be observed),
        // or one whose pid a live process has since reused. Resuming under
        // its run id would put a second runner on its journal, so the retry
        // is refused — and named, because from the run's history alone a
        // client cannot tell this from an unknown run id, and because the
        // way forward is a rerun, which takes a new run id and leaves this
        // journal alone.
        // 日本語: 上の回収で残されたチェックポイントは、終了が確認されていないプロセスを記録している（ここでまだ実行中、
        // 別マシン上（生存を観測できないので回収されない）、または PID がその後別の生存プロセスに再利用された）。その
        // run ID のまま再開すると 1 つのジャーナルに 2 つ目のランナーが乗るので retry は拒否する。しかも理由を明示する。
        // 実行の履歴だけではクライアントはこれを未知の run ID と区別できず、進む道は新しい run ID を取ってこのジャーナルに
        // 触れない rerun だから。
        const checkpoint =
          action === 'retry'
            ? await readWorkflowCheckpoint(config, runId)
            : undefined;
        if (checkpoint) {
          throw RequestError.invalidParams(
            { errorKind: 'workflow_run_live_elsewhere' },
            `Workflow run ${runId} is recorded as running in another process (host ${checkpoint.hostname}, pid ${checkpoint.pid}), so retrying it here would run two copies against its journal. Rerun it instead: that starts a new run id and leaves this one alone.`,
          );
        }
        // Starting a run from history with the wrong args is worse than
        // refusing it: the journal's key chain is rooted in a hash of the
        // args, so a retry that supplies none replays nothing and
        // re-dispatches every agent under the old run id, while the script
        // reads `args` as undefined. A snapshot written before args were
        // kept cannot say whether the run had any, so it is refused for the
        // same reason as one whose args were too large — the cost is a
        // legacy run that truly had none, which a relaunch covers.
        // The same answer the task projection reports as `argsUnavailable`,
        // so a client is never offered an action this refuses.
        // 日本語: 誤った args で履歴から実行を開始するのは、拒否するより悪い。ジャーナルのキー連鎖は args のハッシュを
        // 起点にしているので、args を渡さない retry は何も再生せず、古い run ID の下で全エージェントを再ディスパッチし、
        // しかもスクリプトは `args` を undefined として読む。args を保存する前に書かれたスナップショットは、実行に args が
        // あったかどうか分からないので、args が大きすぎた場合と同じ理由で拒否する。その代償は本当に args が無かった旧来の
        // 実行だが、それは再起動（relaunch）で対応できる。タスクの投影（projection）が `argsUnavailable` として報告するのと
        // 同じ答えなので、クライアントにここで拒否される操作が提示されることはない。
        const unavailable = snapshotArgsUnavailable(snapshot);
        const startedWith =
          unavailable === 'omitted'
            ? 'args too large to keep in its history'
            : unavailable === 'unrecorded'
              ? 'args this daemon recorded before it kept them, so its history cannot say what they were'
              : undefined;
        if (startedWith) {
          throw RequestError.invalidParams(
            { errorKind: 'workflow_args_unavailable' },
            `Workflow run ${runId} was launched with ${startedWith}, so it cannot be ${action === 'retry' ? 'retried' : 'rerun'} from there. Start it again with run-saved or run-script and the args it should have.`,
          );
        }
        return this.startWorkflowRestart(config, action, {
          runId,
          status: snapshot.status,
          script: snapshot.script,
          ...(snapshot.scriptPath ? { scriptPath: snapshot.scriptPath } : {}),
          args: snapshot.args,
          ...(snapshot.sourceRef ? { sourceRef: snapshot.sourceRef } : {}),
          ...(snapshot.workflowName
            ? { workflowName: snapshot.workflowName }
            : {}),
        });
      },
    );
    return attempt.acquired ? attempt.value : { changed: false };
  }

  /**
   * Start a `retry` (same run id, resuming its journal) or `rerun` (new run
   * id) of `source`. The caller holds the run's mutation lock and has
   * checked that the action applies.
   *
   * 日本語
   * `source` の `retry`（同じ run ID でジャーナルから再開）または `rerun`（新しい run ID）を開始する。呼び出し元は
   * その実行の変更ロックを保持し、操作が適用可能であることを確認済み。
   */
  private async startWorkflowRestart(
    config: Config,
    action: 'retry' | 'rerun',
    source: WorkflowRestartSource,
  ): Promise<WorkflowActionResult> {
    const registry = config.getWorkflowRunRegistry();
    const workflowTool = config.getToolRegistry().getTool(ToolNames.WORKFLOW);
    if (!isSessionOwnedWorkflowTool(workflowTool)) {
      throw RequestError.invalidParams(
        undefined,
        `The workflow tool is unavailable; cannot ${action} this run.`,
      );
    }
    let readableScriptPath: string | undefined;
    if (source.scriptPath) {
      try {
        await resolveSavedWorkflowScript(
          { scriptPath: source.scriptPath },
          config,
        );
        readableScriptPath = source.scriptPath;
      } catch {
        readableScriptPath = undefined;
      }
    }
    if (!readableScriptPath && !source.script) {
      return { changed: false, status: source.status };
    }
    const startParams: Omit<WorkflowParams, 'run_in_background'> = {
      ...(readableScriptPath
        ? { scriptPath: readableScriptPath }
        : { script: source.script }),
      args: source.args,
      ...(source.sourceRef ? { sourceRef: source.sourceRef } : {}),
      ...(action === 'retry' ? { resumeFromRunId: source.runId } : {}),
    };
    const result = await startSessionOwnedWorkflow(
      workflowTool,
      startParams,
      readableScriptPath ? source.workflowName : undefined,
    );
    if (action === 'rerun') {
      const rerunTask = result.workflowRunId
        ? registry.get(result.workflowRunId)
        : undefined;
      if (rerunTask) {
        registry.setLineage(rerunTask.runId, source.runId, 'rerun');
      }
      return rerunTask
        ? {
            changed: true,
            status: rerunTask.status,
            taskId: rerunTask.runId,
          }
        : { changed: false, status: source.status };
    }
    // `execute()` reports a start that never registered — a cancel landing
    // in the retry's starting window, whether from `cancelStarting` or a
    // session dispose — by omitting `workflowRunId`, the same shape the
    // rerun and run-saved branches gate on. Answering `changed: true` there
    // tells the client a run exists that nothing will ever progress.
    // 日本語: 登録されなかった開始（retry の開始期間中に `cancelStarting` やセッション破棄によるキャンセルが入った）を、
    // `execute()` は `workflowRunId` を省くことで報告する。rerun と run-saved の分岐が判定に使うのと同じ形。そこで
    // `changed: true` と答えると、決して進まない実行が存在するとクライアントに伝えてしまう。
    return result.workflowRunId
      ? {
          changed: true,
          status: registry.get(result.workflowRunId)?.status,
        }
      : { changed: false, status: source.status };
  }

  /**
   * All sessions in this child share one workflow snapshot store but each
   * keeps a private run registry, so one session's history deletion must
   * see every sibling registry — or it can delete a run another session
   * is still executing or settling. A handle outlives the terminal
   * transition until the snapshot write lands, so it blocks too.
   *
   * R7-10: iterating `this.sessions` alone left a blind spot the width of
   * a whole run. A workflow can outlive its owning session's removal —
   * explicit close/kill/shutdown use force semantics, and a background
   * run owns a detached controller — so once `removeStoredSessionEntry`
   * deleted the session, a still-settling run became invisible here and
   * unreachable by the delete handler's sibling `removeTerminal` loop. A
   * sibling `delete-history` then passed every check, removed the LIVE
   * run's journal directory and snapshot, and answered `{changed: true}`;
   * the orphan kept going and its settlement `writeWorkflowSnapshot`
   * recreated the file — resurrection, plus a run whose journal was rm'd
   * under it.
   *
   * The repair has two halves. `Session.dispose()` now aborts its
   * workflow registry the way it already aborts the agent registry, so an
   * orphan settles instead of running on; and the registry of a removed
   * session stays reachable here until its runs drain, so the gate keeps
   * answering for the settlement window that abort cannot compress to
   * zero (the handle is released only after the snapshot write lands).
   *
   * 日本語
   * この子プロセスの全セッションは 1 つのワークフロースナップショットストアを共有するが、実行レジストリは
   * セッションごとに非公開で持つ。そのため、あるセッションの履歴削除はすべての兄弟レジストリを見る必要があり、
   * そうしないと別のセッションがまだ実行中・決着中の実行を削除してしまう。ハンドルは終了状態への遷移後も
   * スナップショットの書き込みが終わるまで残るので、それも削除をブロックする。
   *
   * R7-10: `this.sessions` だけを走査すると、実行 1 つ分の幅の死角が残っていた。ワークフローは所有セッションの
   * 削除より長生きし得る（明示的な close/kill/shutdown は強制の意味を持ち、バックグラウンド実行は切り離された
   * コントローラーを持つ）。そのため `removeStoredSessionEntry` がセッションを消すと、まだ決着中の実行はここから
   * 見えなくなり、削除ハンドラの兄弟 `removeTerminal` ループからも届かなくなった。すると兄弟の `delete-history` が
   * すべてのチェックを通過し、「稼働中」の実行のジャーナルディレクトリとスナップショットを削除して
   * `{changed: true}` を返し、孤児の実行は走り続けて決着時の `writeWorkflowSnapshot` がファイルを再作成した。
   * つまり削除したものの復活と、足元でジャーナルを rm された実行が生まれた。
   *
   * 修正は 2 つ。`Session.dispose()` がエージェントレジストリと同様にワークフローレジストリも中断するようになり、
   * 孤児は走り続けずに決着する。そして削除されたセッションのレジストリは実行が排出されるまでここから参照可能に
   * 保たれ、中断ではゼロにできない決着期間（ハンドルはスナップショット書き込み後にしか解放されない）の間も、
   * ゲートが答え続ける。
   */
  private isWorkflowRunLiveOutsideSession(
    excludeSessionId: string,
    runId: string,
  ): boolean {
    for (const [sessionId, session] of this.sessions) {
      if (sessionId === excludeSessionId) continue;
      if (
        QwenAgent.isWorkflowRunLiveInRegistry(
          session.getConfig().getWorkflowRunRegistry(),
          runId,
        )
      ) {
        return true;
      }
    }
    this.pruneDrainedWorkflowRegistries();
    for (const registry of this.detachedWorkflowRegistries) {
      if (QwenAgent.isWorkflowRunLiveInRegistry(registry, runId)) return true;
    }
    return false;
  }

  private static isWorkflowRunLiveInRegistry(
    registry: WorkflowRunRegistry,
    runId: string,
  ): boolean {
    if (registry.isStarting?.(runId)) return true;
    const entry = registry.get(runId);
    if (entry && !isTerminalWorkflowStatus(entry.status)) return true;
    return registry.getHandle(runId) !== undefined;
  }

  /**
   * Registries of removed sessions are retained only while they still
   * hold work — an aborted run keeps its handle until settlement releases
   * it. Dropping drained ones keeps this from becoming a leak that grows
   * with every closed session.
   *
   * 日本語
   * 削除されたセッションのレジストリは、まだ作業を保持している間だけ保持する（中断された実行は決着で解放されるまで
   * ハンドルを持つ）。排出し終えたものを捨てることで、閉じたセッションごとに増え続けるリークになるのを防ぐ。
   */
  private pruneDrainedWorkflowRegistries(): void {
    for (const registry of this.detachedWorkflowRegistries) {
      if (!QwenAgent.isWorkflowRegistryDraining(registry)) {
        this.detachedWorkflowRegistries.delete(registry);
      }
    }
  }

  /** Still holding work: an active entry, or a handle awaiting settlement. （まだ作業を保持している: 稼働中のエントリか、決着待ちのハンドルがある） */
  private static isWorkflowRegistryDraining(
    registry: WorkflowRunRegistry,
  ): boolean {
    if (registry.hasRunningEntries?.()) return true;
    return (
      registry.list?.().some((entry) => registry.getHandle(entry.runId)) ??
      false
    );
  }

  private async createAndStoreSession(
    config: Config,
    settings: LoadedSettings,
    sessionData?: ResumedSessionData,
    options: {
      replayHistory?: boolean;
      enableLiveScreenContext?: boolean;
      deferWorkspaceActivation?: boolean;
      deferAutomaticWorkUntilCwdRestore?: boolean;
      configProviderRevision?: number;
      fileDerivedApprovalMode?: ApprovalMode;
      beforeDeferredWorkspaceActivation?: () => Promise<void>;
      prepareBeforeSessionCreate?: () => Promise<void>;
      beforeSessionPublish?: () => void;
      primeSession?: (session: Session) => void;
      beforeStartPostReplayServices?: (session: Session) => Promise<void>;
      signal?: AbortSignal;
    } = {},
  ): Promise<Session> {
    options.signal?.throwIfAborted();
    this.assertManagedSessionAdmission(this.hostExecutionEngine);
    const sessionId = normalizeSessionIdForLookup(config.getSessionId());
    const llmClient = config.getLlmClient();
    const needsInitialize = !llmClient.isInitialized();

    if (needsInitialize && options.deferWorkspaceActivation !== true) {
      await llmClient.initialize(undefined, options.signal);
    }
    options.signal?.throwIfAborted();
    this.assertManagedSessionAdmission(this.hostExecutionEngine);

    this.assertHostedSessionIdAvailable(sessionId);

    await options.prepareBeforeSessionCreate?.();
    options.signal?.throwIfAborted();
    this.assertManagedSessionAdmission(this.hostExecutionEngine);
    this.assertHostedSessionIdAvailable(sessionId);
    const session = new Session(
      sessionId,
      config,
      this.connection,
      settings,
      (operation) => this.runExclusiveHistoryMutation(sessionId, operation),
      () => this.activeWorkReporter?.notifyChanged(),
      undefined,
      (runId) => this.isWorkflowRunLiveOutsideSession(sessionId, runId),
      (deliveries) => this.expireHostedPeerDeliveries(deliveries),
      acpModRowSites(this.clientCapabilities),
    );
    if (options.deferAutomaticWorkUntilCwdRestore) {
      session.deferAutomaticWorkUntilCwdRestore();
    }
    const replaySessionHistory = async () => {
      if (
        options.replayHistory === false ||
        !sessionData?.conversation.messages
      ) {
        return;
      }
      await session.replayHistory(
        sessionData.conversation.messages,
        sessionData.historyGaps,
      );
      try {
        await session.publishRecoveredGoalState(
          sessionData.conversation.messages,
        );
      } catch (error) {
        debugLogger.debug(
          `Failed to publish recovered Goal state: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    };
    if (options.deferWorkspaceActivation === true) {
      session.installManagedConversationActivation(
        async () => {
          this.assertManagedSessionAdmission(this.hostExecutionEngine);
          const settingsReloaded =
            settings.reloadScopesFromDiskAtomically?.([
              SettingScope.User,
              SettingScope.Workspace,
            ]) !== false;
          if (settingsReloaded) {
            reloadEnvironment(settings.merged, config.getTargetDir());
          } else {
            debugLogger.warn(
              'Deferred session settings reload failed; keeping current environment',
            );
          }
          if (options.beforeDeferredWorkspaceActivation) {
            await options.beforeDeferredWorkspaceActivation();
          } else {
            await this.ensureAuthenticated(config, settings);
          }
          this.assertManagedSessionAdmission(this.hostExecutionEngine);
          await config.activateProvisionalWorkspace();
          this.assertManagedSessionAdmission(this.hostExecutionEngine);
          this.bindSessionSourceService(config);
          this.bindGeneratedUiStateService(config);
          await config.registerSessionSourceTool();
          await config.getLlmClient().setTools();
          this.setupFileSystem(config);
          config.hydrateSessionRestoreFileHistory?.();
          if (sessionData?.fileHistorySnapshots?.length) {
            config
              .getFileHistoryService()
              .restoreFromSnapshots(sessionData.fileHistorySnapshots);
          }
          await replaySessionHistory();
          await options.beforeStartPostReplayServices?.(session);
          await config.getLlmClient().refreshStartupContextReminder();
          session.installMods();
          config.finalizeSessionRestore?.();
          startNonInteractiveOpenAILogHousekeeping(config, settings);
        },
        () => {
          void this.surfaceMcpFailuresWhenReady(config);
        },
      );
    }
    let published = false;
    try {
      // After `new Session` (which wires the spawner the tool needs) and before
      // the session is published: the permission check is async, and the tool
      // must be declared before the first prompt can be served.
      // 日本語: `new Session`（ツールが必要とする生成器を配線する）の後、かつセッション公開の前に行う。権限チェックは
      // 非同期で、ツールは最初のプロンプトを処理できるようになる前に宣言されていなければならない。
      await registerCreateSubSessionTool(config);
      options.signal?.throwIfAborted();
      let forceAuthenticationRefresh =
        options.deferWorkspaceActivation !== true &&
        options.configProviderRevision !== this.modelProviderReloadRevision;
      while (true) {
        const providerReloadRevision = this.modelProviderReloadRevision;
        const previousModelProviders = settings.merged.modelProviders;
        const previousProviderProtocol = settings.merged.providerProtocol;
        const settingsReloaded =
          settings.reloadScopesFromDiskAtomically?.([
            SettingScope.User,
            SettingScope.Workspace,
          ]) !== false;
        if (!settingsReloaded) {
          if (providerReloadRevision !== options.configProviderRevision) {
            throw new Error(
              'Unable to reload model-provider settings from disk.',
            );
          }
          debugLogger.warn(
            'Final model-provider settings reload failed; keeping current settings',
          );
        }
        config.reloadModelProvidersConfig?.(
          settings.merged.modelProviders,
          settings.merged.providerProtocol ?? {},
        );
        await config.setImageModel(settings.merged.imageModel);
        if (options.deferWorkspaceActivation !== true) {
          const envReload = reloadEnvironment(
            settings.merged,
            config.getTargetDir(),
          );
          const providerSettingsChanged =
            !isDeepStrictEqual(
              previousModelProviders,
              settings.merged.modelProviders,
            ) ||
            !isDeepStrictEqual(
              previousProviderProtocol,
              settings.merged.providerProtocol,
            );
          if (
            forceAuthenticationRefresh ||
            providerSettingsChanged ||
            envReload.updatedKeys.length > 0 ||
            envReload.removedKeys.length > 0
          ) {
            await this.ensureAuthenticated(config, settings);
          }
        }
        if (providerReloadRevision === this.modelProviderReloadRevision) break;
        forceAuthenticationRefresh = true;
      }
      options.beforeSessionPublish?.();
      options.primeSession?.(session);
      if (options.deferWorkspaceActivation !== true) {
        config.hydrateSessionRestoreFileHistory?.();
      }
      // Pin the workflow gate synchronously adjacent to publication. A write
      // that lands while `registerCreateSubSessionTool` is suspended finds
      // the session in neither the construction-time view nor the ext
      // handler's live-session loop (it is not in `this.sessions` yet), so
      // the recorded override must be applied here; from `sessions.set`
      // onward concurrent writes reach the session through that loop. No
      // await sits between the pin and the publication, so no write can land
      // in between.
      // 日本語: ワークフローゲートを、公開と同期的に隣接して固定する。`registerCreateSubSessionTool` が中断（await）している
      // 間に届いた書き込みは、構築時のビューにも ext ハンドラの稼働中セッションループにも（まだ `this.sessions` に無いので）
      // このセッションを見つけられない。そのため記録済みの上書き値をここで適用する必要がある。`sessions.set` 以降の並行
      // 書き込みはそのループ経由でセッションに届く。固定と公開の間に await は無いので、その間に書き込みが割り込むことはない。
      if (this.sessionWorkflowEnabledOverride !== undefined) {
        config.setSessionWorkflowEnabledProvider?.(
          () => this.sessionWorkflowEnabledOverride === true,
        );
      }
      if (config.usesWorkspaceModelPreferences?.()) {
        const model = this.loadRequestSettings(
          this.sessionWorkspaceRoot(config),
        ).merged.model;
        session.reloadWorkspaceModelPreferences(model);
      }
      this.assertHostedSessionIdAvailable(sessionId);
      this.sessions.set(sessionId, session);
      session.bindWorkflowModeUpdates?.(
        () =>
          this.buildConfigOptions(config, session.getDefaultReasoningConfig()),
        () => this.sessions.get(sessionId) === session,
      );
      this.registerHostedSession(sessionId, config, settings);
      // Track the file-derived mode, not a mode restored from the transcript.
      // An unchanged settings reload must not overwrite session-local state.
      // 日本語: トランスクリプトから復元したモードではなく、ファイル由来のモードを追跡する。変化の無い設定再読み込みが
      // セッション固有の状態を上書きしてはならない。
      this.sessionApprovalModeConverged.set(
        sessionId,
        options.fileDerivedApprovalMode ?? config.getApprovalMode(),
      );
      published = true;
      // The Session set itself is part of the snapshot: publish so the daemon
      // learns about this Session from a report rather than inferring it.
      // 日本語: Session の集合自体がスナップショットの一部。通知して、デーモンがこの Session を推測ではなく報告から知るようにする。
      this.activeWorkReporter?.notifyChanged();
      this.initializingConfigs.delete(config);
      if (options.enableLiveScreenContext) {
        await session.enableLiveScreenContext();
      }

      if (
        options.deferWorkspaceActivation !== true &&
        sessionData?.fileHistorySnapshots?.length
      ) {
        config
          .getFileHistoryService()
          .restoreFromSnapshots(sessionData.fileHistorySnapshots);
      }

      if (sessionData?.conversation.messages) {
        config
          .getChatRecordingService()
          ?.rebuildTurnBoundaries(sessionData.conversation.messages);
      }

      // An agent session belongs in the ordinary session list, so it has to be
      // legible there. Left alone its display name would be the first prompt —
      // a turn envelope, which is machine text no one asked to read. Write the
      // agent's own name instead, once, and only when nothing has named this
      // session already: a person's `/rename` outranks us, and so does the
      // title a previous attach wrote, which is why an attach does not repeat
      // this. `auto` rather than `manual` keeps `/rename` free to replace it.
      // Guarded like `getWarnings`, `getSessionId` and `getFailedMcpServerNames`
      // above: this layer is handed Config-shaped objects that are not always a
      // full Config — derived configs, shims and test doubles among them — and
      // an unguarded call turns a missing method into a failed session
      // creation rather than a session with no agent title.
      // 日本語: エージェントのセッションは普通のセッション一覧に載るので、そこで読める必要がある。放置すると表示名は最初の
      // プロンプト＝ターンの封筒（誰も読みたくない機械向けテキスト）になってしまう。代わりにエージェント自身の名前を 1 回だけ、
      // まだ誰もこのセッションに名前を付けていない場合に限って書く。人による `/rename` が優先され、以前の接続（attach）が
      // 書いたタイトルも優先される（だから attach ではこれを繰り返さない）。`manual` ではなく `auto` にすることで、
      // `/rename` が自由に置き換えられる。上の `getWarnings`、`getSessionId`、`getFailedMcpServerNames` と同様にガードする。
      // この層には完全な Config とは限らない Config 風のオブジェクト（派生 config、シム、テストダブルなど）が渡され、
      // ガードしない呼び出しはメソッドの欠落を「エージェントのタイトルが無いセッション」ではなく「セッション作成失敗」に
      // してしまうから。
      const agentSessionTitle =
        typeof config.getWorkspaceAgentName === 'function'
          ? config.getWorkspaceAgentName()
          : undefined;
      if (agentSessionTitle) {
        const recording = config.getChatRecordingService();
        if (recording && !recording.getCurrentCustomTitle()) {
          await recording.recordCustomTitle(agentSessionTitle, 'auto');
        }
      }

      if (options.deferWorkspaceActivation !== true) {
        await replaySessionHistory();
      }

      if (options.deferWorkspaceActivation !== true) {
        await options.beforeStartPostReplayServices?.(session);
      }

      // Install Mods AFTER history replay so they do not hear historical messages
      // 日本語: Mods は履歴の再生「後」にインストールし、過去のメッセージを受け取らないようにする
      if (options.deferWorkspaceActivation !== true) {
        session.installMods();
      }

      if (options.deferWorkspaceActivation !== true) {
        config.finalizeSessionRestore?.();
      }

      // After replay and resume-state restoration so a durable cron fire can't
      // interleave with either.
      // 日本語: 再生と再開状態の復元の後に行い、永続的な cron の発火がそのどちらとも入り混じらないようにする。
      if (this.conversationsRuntimeProvenance) {
        // A Conversations session never fires an unbound durable task; the
        // daemon keepalive commits exactly one controller binding through the
        // cross-process task-file transaction first.
        // 日本語: Conversations セッションは、結び付け先の無い永続タスクを決して発火しない。デーモンのキープアライブが
        // プロセス間のタスクファイルのトランザクションを通じて、ちょうど 1 つのコントローラーの結び付けを先に確定させる。
        config
          .getCronScheduler()
          .setSkipDurableFire((job) => job.boundSessionId === undefined);
      }
      session.startCronScheduler();

      setTimeout(() => {
        void session.sendAvailableCommandsUpdate();
      }, 0);
      return session;
    } catch (error) {
      if (!published) {
        try {
          session.dispose();
        } catch (disposeError) {
          debugLogger.warn(
            `Failed to dispose unpublished session ${sessionId}: ${disposeError instanceof Error ? disposeError.message : String(disposeError)}`,
          );
        }
        throw error;
      }
      try {
        await this.discardStoredSessionIfCurrent(sessionId, session, {
          shutdownConfig: false,
        });
      } catch (cleanupError) {
        await this.removeStoredSessionEntry(
          sessionId,
          session,
          [cleanupError],
          { shutdownConfig: false },
        );
      }
      throw error;
    }
  }

  private buildAvailableModels(config: Config): NewSessionResponse['models'] {
    const rawCurrentModelId = (
      config.getModel() ||
      this.config.getModel() ||
      ''
    ).trim();
    const currentAuthType = config.getAuthType();
    const modelOptions = this.buildSelectableModelOptions(config);

    const activeRuntimeSnapshot = config.getActiveRuntimeModelSnapshot?.();
    const currentModelId = getCurrentAcpModelId(
      modelOptions,
      activeRuntimeSnapshot?.id ?? rawCurrentModelId,
      activeRuntimeSnapshot?.authType ?? currentAuthType,
      activeRuntimeSnapshot
        ? undefined
        : config.getCurrentModelRegistryBaseUrl?.(),
    );

    const mappedAvailableModels = filterModelEntriesForDisplay(
      modelOptions,
    ).map(({ model, modelId }) => ({
      modelId,
      name: model.label,
      description: model.description ?? null,
      _meta: {
        contextLimit: model.contextWindowSize ?? tokenLimit(model.id),
        authType: model.authType,
        baseModelId: model.id,
        ...(model.modalities !== undefined
          ? { modalities: model.modalities }
          : {}),
        ...(model.baseUrl !== undefined
          ? { baseUrl: sanitizeProviderBaseUrl(model.baseUrl) }
          : {}),
        ...(model.envKey !== undefined ? { envKey: model.envKey } : {}),
        isRuntime: model.isRuntimeModel === true,
      },
    }));

    return {
      currentModelId,
      availableModels: mappedAvailableModels,
    };
  }

  private buildModesData(config: Config): SessionModeState {
    const currentApprovalMode = config.getApprovalMode();

    const availableModes = APPROVAL_MODES.map((mode) => ({
      id: mode as ApprovalModeValue,
      name: APPROVAL_MODE_INFO[mode].name,
      description: APPROVAL_MODE_INFO[mode].description,
    }));

    return {
      currentModeId: currentApprovalMode as ApprovalModeValue,
      ...(currentApprovalMode === ApprovalMode.PLAN
        ? {
            _meta: {
              planExecutionMode:
                config.getPlanExecutionMode?.() ?? config.getPrePlanMode?.(),
            },
          }
        : {}),
      availableModes,
    };
  }

  private buildConfigOptions(
    config: Config,
    defaultReasoning: ContentGeneratorConfig['reasoning'],
  ): SessionConfigOption[] {
    const currentApprovalMode = config.getApprovalMode();
    const modelOptions = this.buildSelectableModelOptions(config);
    const rawCurrentModelId = (config.getModel() || '').trim();
    const currentAuthType = config.getAuthType?.();

    const activeRuntimeSnapshot = config.getActiveRuntimeModelSnapshot?.();
    const currentModelId = getCurrentAcpModelId(
      modelOptions,
      activeRuntimeSnapshot?.id ?? rawCurrentModelId,
      activeRuntimeSnapshot?.authType ?? currentAuthType,
      activeRuntimeSnapshot
        ? undefined
        : config.getCurrentModelRegistryBaseUrl?.(),
    );

    const modeOptions = APPROVAL_MODES.map((mode) => ({
      value: mode,
      name: APPROVAL_MODE_INFO[mode].name,
      description: APPROVAL_MODE_INFO[mode].description,
    }));

    const modeConfigOption: SessionConfigOption = {
      id: 'mode',
      name: 'Mode',
      description: 'Session permission mode',
      category: 'mode',
      type: 'select' as const,
      currentValue: currentApprovalMode,
      options: modeOptions,
    };

    const configModelOptions = filterModelEntriesForDisplay(modelOptions).map(
      ({ model, modelId }) => ({
        value: modelId,
        name: model.label,
        description: model.description ?? '',
      }),
    );

    const modelConfigOption: SessionConfigOption = {
      id: 'model',
      name: 'Model',
      description: 'AI model to use',
      category: 'model',
      type: 'select' as const,
      currentValue: currentModelId,
      options: configModelOptions,
    };

    const baseOptions = [modeConfigOption, modelConfigOption];
    if (config.isWorkflowModeSupported?.()) {
      const { requested, available, effective, reason } =
        config.getWorkflowMode();
      baseOptions.push({
        id: 'workflow_mode',
        name: 'Workflow mode',
        description: 'Prefer Workflow orchestration for this session',
        type: 'select',
        currentValue: requested ? 'on' : 'off',
        options: [
          { value: 'off', name: 'Off' },
          { value: 'on', name: 'On' },
        ],
        _meta: {
          'qwen.workflowMode': {
            available,
            effective,
            ...(reason ? { reason } : {}),
          },
        },
      });
    }

    const modelReasoning = this.getModelReasoningConfiguration(
      config,
      currentModelId,
    );

    const generation = config.getContentGeneratorConfig?.();
    const reasoningModel = getRequestModel(generation ?? {}, rawCurrentModelId);
    const thinkingMandatory =
      reasoningModel === (generation?.model ?? rawCurrentModelId) &&
      generation?.thinkingMandatory === true;
    const deepSeekState =
      generation &&
      getDeepSeekReasoningState(
        generation,
        resolveReasoningForModel(config, generation),
      );
    if (
      activeRuntimeSnapshot ||
      (currentModelId.startsWith(ACP_ROUTE_ID_PREFIX) &&
        currentAuthType !== AuthType.QWEN_SUBSCRIPTION &&
        !modelReasoning?.profile &&
        !deepSeekState &&
        !hasTieredManifestReasoning(reasoningModel)) ||
      !isReasoningSelectionSupported(
        reasoningModel,
        REASONING_EFFORT_DEFAULT,
        false,
        modelReasoning,
      )
    ) {
      return baseOptions;
    }

    if (!generation) {
      return baseOptions;
    }
    const currentModelEffort = config.getReasoningEffort?.();
    const reasoningOverride = config.getReasoningEffortOverride?.();
    const reasoningOverrideValue = reasoningOverride
      ? generation[reasoningOverride.source]?.[reasoningOverride.field]
      : undefined;
    const normalizedEffortOverride =
      reasoningOverride?.field === 'reasoning_effort' &&
      typeof reasoningOverrideValue === 'string'
        ? reasoningOverrideValue === 'minimal'
          ? 'low'
          : REASONING_EFFORT_TIERS.find(
              (effort) => effort === reasoningOverrideValue,
            )
        : undefined;
    const normalizedBudgetOverride =
      reasoningOverride?.field === 'thinking_budget' &&
      typeof reasoningOverrideValue === 'number' &&
      Number.isFinite(reasoningOverrideValue) &&
      reasoningOverrideValue >= 0 &&
      reasoningOverrideValue <= 262_144
        ? reasoningOverrideValue <= 4_096
          ? 'low'
          : reasoningOverrideValue <= 16_384
            ? 'medium'
            : 'xhigh'
        : undefined;
    const normalizedOverrideEffort =
      normalizedEffortOverride ?? normalizedBudgetOverride;
    const overrideDisablesReasoning =
      (reasoningOverride?.field === 'enable_thinking' &&
        reasoningOverrideValue === false) ||
      (reasoningOverride?.field === 'reasoning_effort' &&
        reasoningOverrideValue === REASONING_EFFORT_NONE);
    const gptOverride = getGptReasoningOverrideState(
      generation,
      modelReasoning,
      config,
    );
    if (
      modelReasoning?.profile &&
      gptOverride?.enabled &&
      gptOverride.useDefaultEffort
    ) {
      return baseOptions;
    }
    const gptEnableOverride =
      generation.reasoning === false
        ? getGptReasoningOverrideState(
            { ...generation, reasoning: undefined },
            modelReasoning,
            config,
          )
        : gptOverride;
    const mandatoryUsesDefaultEffort =
      thinkingMandatory &&
      (overrideDisablesReasoning ||
        (generation.reasoning === false &&
          reasoningOverride?.field === 'reasoning_effort'));
    const effectiveModelEffort =
      modelReasoning && !modelReasoning.toggleOnly
        ? mandatoryUsesDefaultEffort || gptOverride?.useDefaultEffort
          ? modelReasoning.defaultEffort
          : normalizedOverrideEffort
            ? (modelReasoning.efforts?.find(
                (effort) => effort === normalizedOverrideEffort,
              ) ?? modelReasoning.defaultEffort)
            : (gptOverride?.effort ?? currentModelEffort)
        : currentModelEffort;
    const reasoningEnabled =
      generation.reasoning === undefined &&
      !reasoningOverride &&
      gptOverride?.enabled === undefined
        ? undefined
        : generation.reasoning !== false &&
          (!reasoningOverride || !overrideDisablesReasoning) &&
          gptOverride?.enabled !== false;
    const canDisableReasoning = !thinkingMandatory;
    const reasoningEffortConfigOption: SessionConfigOption = (modelReasoning
      ? buildModelReasoningConfigOption(
          reasoningModel,
          {
            enabled: reasoningEnabled,
            effort: effectiveModelEffort,
            ...deepSeekState,
            ...(gptEnableOverride?.blocksTierChange
              ? gptEnableOverride.enabled && defaultReasoning !== false
                ? { enableValue: REASONING_EFFORT_DEFAULT }
                : { canEnable: false }
              : {}),
            thinkingMandatory,
          },
          modelReasoning,
        )
      : undefined) ?? {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      description: 'How hard reasoning-capable models should think',
      category: 'thought_level',
      type: 'select' as const,
      currentValue:
        generation.reasoning === false && canDisableReasoning
          ? REASONING_EFFORT_NONE
          : (currentModelEffort ?? REASONING_EFFORT_DEFAULT),
      options: [
        ...(canDisableReasoning
          ? [
              {
                value: REASONING_EFFORT_NONE,
                name: 'Thinking off',
                description: 'Disable thinking for this session',
              },
            ]
          : []),
        {
          value: REASONING_EFFORT_DEFAULT,
          name: 'Default',
          description: 'Use the model or provider default',
        },
        ...REASONING_EFFORT_TIERS.map((effort) => ({
          value: effort,
          name: REASONING_EFFORT_NAMES[effort],
          description:
            'Providers map or clamp the requested tier for the active model',
        })),
      ],
    };

    return [...baseOptions, reasoningEffortConfigOption];
  }

  private getModelReasoningConfiguration(
    config: Config,
    currentAcpModelId?: string,
  ): ModelReasoningConfiguration | undefined {
    if (config.getActiveRuntimeModelSnapshot?.()) {
      return undefined;
    }
    const completeModelId =
      currentAcpModelId ??
      getCurrentAcpModelId(
        this.buildSelectableModelOptions(config),
        (config.getModel() || '').trim(),
        config.getAuthType?.(),
        config.getCurrentModelRegistryBaseUrl?.(),
      );
    const reasoning = getConfiguredModelReasoning(config);
    const generation = config.getContentGeneratorConfig?.();
    const deepSeekState =
      generation &&
      getDeepSeekReasoningState(
        generation,
        resolveReasoningForModel(config, generation),
      );
    if (
      completeModelId.startsWith(ACP_ROUTE_ID_PREFIX) &&
      !reasoning?.profile &&
      !deepSeekState
    ) {
      // Keep an already-resolved declaration; the new tiered Qwen families
      // fall back to their manifest only when nothing resolved, so routed
      // selectors neither hide the controls nor replace a declaration.
      // 日本語: 既に解決済みの宣言はそのまま使う。新しい段階型 Qwen ファミリーは何も解決されなかった場合だけマニフェストに
      // フォールバックするので、ルーティングされたセレクターが操作 UI を隠すことも、宣言を置き換えることもない。
      if (reasoning) return reasoning;
      const wireModel = getRequestModel(generation ?? {});
      return hasTieredManifestReasoning(wireModel)
        ? getModelConfiguration(wireModel)?.reasoning
        : undefined;
    }
    return reasoning;
  }

  private buildSelectableModelOptions(config: Config) {
    const currentAuthType = config.getAuthType();
    return buildAcpModelOptions(
      config
        .getAllConfiguredModels()
        .filter(
          (model) =>
            model.authType !== AuthType.QWEN_OAUTH ||
            currentAuthType === AuthType.QWEN_OAUTH,
        ),
    );
  }
}

function diffSettingsKeys(
  oldMerged: Record<string, unknown>,
  newMerged: Record<string, unknown>,
): Set<string> {
  const changed = new Set<string>();
  const allKeys = new Set([
    ...Object.keys(oldMerged),
    ...Object.keys(newMerged),
  ]);
  for (const key of allKeys) {
    if (JSON.stringify(oldMerged[key]) !== JSON.stringify(newMerged[key])) {
      changed.add(key);
    }
  }
  return changed;
}
