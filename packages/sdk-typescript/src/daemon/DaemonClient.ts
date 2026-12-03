/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` で起動したデーモン（daemon、常駐 HTTP サーバー）を
// 外部から操作するための、SDK 側の HTTP クライアント本体。
// - `DaemonClient`: デーモン全体（主ワークスペース = primary workspace）向けの API。
//   セッション作成・プロンプト送信・SSE イベント購読・権限（permission）応答・MCP / スキル /
//   拡張機能 / 設定 / Git / ファイル操作など、デーモンの REST ルート 1 つにつき 1 メソッドを持つ
//   巨大なファサード（facade）クラス。
// - `WorkspaceDaemonClient`: `client.workspaceById()` / `workspaceByCwd()` で得られる、
//   特定ワークスペースに限定した（`/workspaces/:id/...` 形式の）API 群。
// - 実際の通信は `DaemonTransport`（既定は `RestSseTransport`。ACP の WebSocket / HTTP 版もある）に
//   委譲し、タイムアウト・中断（AbortSignal）・エラー変換（`DaemonHttpError`）は
//   このファイルの `fetchWithTimeout()` / `failOnError()` / `jsonRequest()` に集約している。
// - 主な利用者: packages/sdk-typescript/src/daemon/DaemonSessionClient.ts（セッション単位のラッパー）、
//   negotiateTransport.ts、packages/web-shell/client/daemon/（Web Shell UI）、daemon-mcp/serve-bridge など。
// - Java でいえば「OkHttp で書いた API クライアントクラス」に近いが、戻り値はすべて Promise（非同期）で、
//   リクエスト/レスポンスの形は interface（構造的型付け）で表している。
// - 新しいデーモンの機能は `capabilities().features` の文字列タグで告知される。古いデーモンとの
//   互換性のため、多くのメソッドは「呼ぶ前に該当タグを確認（pre-flight）せよ」と注記している。
import type {
  ManagedPackagePreparationRequest,
  ManagedPackagePreparation,
} from './managed-extension-package-types.js';
import {
  validateStartupConfigRequest,
  assertStartupConfigApplied,
} from './session-startup-config.js';
import {
  MCP_RESTART_SERVER_DEADLINE_MS,
  MCP_RESTART_CLIENT_HEADROOM_MS,
} from '@qwen-code/acp-bridge/mcpTimeouts';
import { CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS } from '@qwen-code/acp-bridge/channelControlTimeouts';
import { SESSION_MODEL_PERSIST_DEFAULT_META_KEY } from '@qwen-code/acp-bridge/bridgeTypes';
import { DaemonAuthFlow } from './DaemonAuthFlow.js';
import { isDaemonSessionPrInfo } from './session-pr.js';
import { DaemonHttpError } from './DaemonHttpError.js';
import { DaemonSkillInstallError } from './DaemonSkillInstallError.js';
import { DaemonAttachmentUploadError } from './DaemonAttachmentUploadError.js';
import type {
  DaemonSseConnectReason,
  DaemonTransport,
} from './DaemonTransport.js';
export type { DaemonSseConnectReason } from './DaemonTransport.js';
import { RestSseTransport } from './RestSseTransport.js';
import { DaemonCapabilityMissingError } from './types.js';
import type {
  DaemonAgentMutationResult,
  DaemonMemoryImportPreview,
  DaemonMemoryImportRequest,
  DaemonMemoryImportSection,
  DaemonMemoryImportSource,
  DaemonMemoryImportTask,
  DaemonMcpAppToolCall,
  DaemonGeneratedUiState,
  DaemonGeneratedUiStateWriteResult,
  DaemonMcpAppToolResult,
  DaemonAuthProviderId,
  DaemonAuthProviderCatalog,
  DaemonAuthProviderInstallRequest,
  DaemonAuthProviderInstallResult,
  DaemonAuthStatusSnapshot,
  DaemonSubscriptionActivation,
  DaemonSubscriptionConfig,
  DaemonSubscriptionUserInfo,
  DaemonSubscriptionFlow,
  DaemonBrand,
  DaemonCapabilities,
  DaemonCreateAgentRequest,
  DaemonArchiveSessionsResult,
  DaemonWorkspaceGenerationEvent,
  DaemonGeneratedAgentContent,
  DaemonDeviceFlowStartResult,
  DaemonDeviceFlowState,
  DaemonEvent,
  DaemonSessionAgentsStatus,
  DaemonAgentTrace,
  DaemonSessionContextStatus,
  DaemonContinueSessionResult,
  DaemonSessionContextUsageStatus,
  DaemonSessionConfigOptionResult,
  ReasoningSelection,
  SessionStartupConfig,
  BranchSessionRequest,
  DaemonBranchSessionRequest,
  DaemonBranchSessionResult,
  DaemonBranchedSession,
  HistoricalBranchSessionRequest,
  WorktreeBranchSessionRequest,
  DaemonPersistedBranchedSession,
  DaemonSideTaskSession,
  DaemonForkSessionResult,
  DaemonRestoredSession,
  DaemonSession,
  DaemonWorktreeBranchResult,
  DaemonWorktreeHandoffResult,
  DaemonSessionArchiveState,
  DaemonSessionExportFormat,
  DaemonSessionExportResult,
  DaemonSessionToolCalls,
  DaemonSessionTranscriptPage,
  DaemonSessionTranscriptPageOptions,
  DaemonSessionTurnIndexPage,
  DaemonSessionTurnIndexPageOptions,
  DaemonSessionTurnHooksPageOptions,
  DaemonSessionTurnHooksPage,
  SideTaskSessionRequest,
  DaemonSubagentSessionResolution,
  DaemonSessionGroup,
  DaemonSessionGroupCatalog,
  DaemonSessionGroupInput,
  DaemonSessionGroupUpdate,
  DaemonSessionLspStatus,
  DaemonSessionResourcesStatus,
  DaemonSessionSavedWorkflowStatus,
  DaemonSessionListPage,
  DaemonSessionListPageOptions,
  DaemonSessionCatalogRequest,
  DaemonSessionCatalogResult,
  DaemonSessionLiveStateBatchRequest,
  DaemonSessionLiveStateBatchResult,
  DaemonRestartRecoveryBatchRequest,
  DaemonRestartRecoveryBatchResult,
  DaemonRestartRecoveryContinueRequest,
  DaemonRestartRecoveryContinueBatchResult,
  DaemonSessionSearchOptions,
  DaemonSessionSearchResult,
  DaemonWorkspaceSessionInfo,
  DaemonWorkspaceSessionLiveState,
  DaemonSessionOrganizationResult,
  DaemonSessionOrganizationUpdate,
  DaemonSessionSummary,
  DaemonSessionPrInfo,
  DaemonSessionSupportedCommandsStatus,
  DaemonSessionStatsStatus,
  DaemonUsageDashboard,
  DaemonUsageRange,
  DaemonStatusReport,
  DaemonUpdateStatus,
  DaemonStatusReportDetail,
  DaemonSessionCancelableTaskKind,
  DaemonSessionTaskRuntimeStatus,
  DaemonSessionTasksStatus,
  DaemonSessionWorkflowTaskStatus,
  DaemonWorkflowActionInput,
  DaemonSessionWorkflowTasksStatus,
  DaemonUpdateAgentRequest,
  DaemonWorkspaceFile,
  DaemonWorkspaceFileBytes,
  DaemonWorkspaceFileEditRequest,
  DaemonWorkspaceFileEditResult,
  DaemonWorkspaceFileUploadRequest,
  DaemonWorkspaceFileUploadResult,
  DaemonWorkspaceFileWriteRequest,
  DaemonWorkspaceFileWriteResult,
  DaemonWorkspaceAgentDetail,
  DaemonWorkspaceAgentsStatus,
  DaemonWorkspaceEnvStatus,
  DaemonWorkspaceGitStatus,
  DaemonWorkspaceGitIgnoredPaths,
  DaemonWorkspaceGitDiff,
  DaemonWorkspaceGitDiffHunks,
  DaemonGitLog,
  DaemonGitLogOptions,
  DaemonGitCommitDetail,
  DaemonGitBranchesResult,
  DaemonGitCheckoutResult,
  DaemonGitWorktreesResult,
  DaemonGitWorktreeStatus,
  DaemonGitWorktreeRemoveResult,
  DaemonGitPushResult,
  DaemonGitPullResult,
  DaemonGitCommitResult,
  DaemonGitRemotesResult,
  DaemonGitRemoteMutationResult,
  DaemonGitHubPullRequestList,
  DaemonGitHubPullRequestFiles,
  DaemonGitHubPullRequestCreateResult,
  DaemonWorkspaceMcpStatus,
  DaemonWorkspaceDirectories,
  DaemonWorkspaceDirectoriesMutation,
  DaemonWorkspaceMcpConfigStatus,
  DaemonMcpConfigMutationResult,
  DaemonWorkspaceMcpInitializeResult,
  DaemonWorkspaceMcpReloadResult,
  DaemonWorkspaceMcpReloadOptions,
  DaemonWorkspaceMcpToolsStatus,
  DaemonWorkspaceMcpResourcesStatus,
  DaemonWorkspaceMemoryStatus,
  DaemonWorkspacePreflightStatus,
  DaemonWorkspaceProvidersStatus,
  DaemonWorkspaceAcpStatusResult,
  DaemonWorkspaceAcpPreheatResult,
  DaemonWorkspaceRuntimeStatus,
  DaemonRuntimeStopRequest,
  DaemonRuntimeStopOptions,
  DaemonWorkspaceRuntimeStopResult,
  DaemonWorkspaceSkillsStatus,
  DaemonWorkspaceSkillsSnapshot,
  DaemonWorkspaceToolsStatus,
  DaemonWriteMemoryRequest,
  DaemonWriteMemoryResult,
  DaemonWorkspaceMemoryDreamOptions,
  DaemonWorkspaceMemoryDreamTask,
  DaemonWorkspaceMemoryForgetOptions,
  DaemonWorkspaceMemoryForgetTask,
  DaemonWorkspaceMemoryRememberOptions,
  DaemonWorkspaceMemoryRememberTask,
  DaemonWorkspaceCapability,
  DaemonWorkspaceRemovalResult,
  DaemonWorkspaceUpdate,
  DaemonGitCloneJob,
  HeartbeatResult,
  GoalControlRequest,
  GoalStateResponse,
  PermissionResponse,
  PromptContentBlock,
  PromptResult,
  RateSessionTurnResult,
  SetModelResult,
  SetSessionLanguageResult,
  SetUserLanguageResult,
  SessionMetadataResult,
  DaemonApprovalMode,
  DaemonApprovalModeResult,
  DaemonGithubSetupRequest,
  DaemonGithubSetupResult,
  DaemonInitWorkspaceResult,
  DaemonMcpRestartResult,
  DaemonReloadResponse,
  DaemonChannelDelivery,
  DaemonChannelNotifyRequest,
  DaemonChannelNotifyResult,
  DaemonChannelReloadResult,
  DaemonChannelManagementOptions,
  DaemonChannelMutationResult,
  DaemonChannelPairingApprovalRequest,
  DaemonChannelPairingApprovalResult,
  DaemonChannelPairingApprovalsSnapshot,
  DaemonChannelPairingRequestsSnapshot,
  DaemonChannelQrLoginStartResult,
  DaemonChannelQrLoginView,
  DaemonChannelPairingRevocationRequest,
  DaemonChannelPairingRevocationResult,
  DaemonChannelEventsQuery,
  DaemonChannelEventsSnapshot,
  DaemonChannelsSnapshot,
  DaemonChannelStartupRequest,
  DaemonChannelTypeCatalog,
  DaemonChannelUpsertRequest,
  DaemonRevisionRequest,
  DaemonChannelControlState,
  DaemonChannelSelection,
  DaemonChannelSetResult,
  DaemonChannelStopResult,
  DaemonMcpManageAction,
  DaemonMcpManageResult,
  DaemonSessionBtwResult,
  DaemonSessionBtwStreamEvent,
  DaemonSessionAttachmentData,
  DaemonSessionAttachmentReference,
  DaemonSessionGenerationEvent,
  DaemonMidTurnMessageResult,
  DaemonMidTurnMessagesResult,
  DaemonRemoveMidTurnMessageResult,
  DaemonSendMidTurnMessagesNowResult,
  DaemonPendingPromptsResult,
  DaemonRemovePendingPromptResult,
  DaemonSessionRecapResult,
  DaemonModRow,
  DaemonModRowAnswer,
  DaemonShellCommandResult,
  DaemonRuntimeMcpAddRequest,
  DaemonRuntimeMcpAddResult,
  DaemonRuntimeMcpRemoveResult,
  DaemonToolToggleResult,
  DaemonSkillBatchToggleResult,
  DaemonUserSkillActivation,
  DaemonUserSkillsActivationResult,
  DaemonSkillToggleResult,
  DaemonSkillRefreshResult,
  DaemonSkillInstallRequest,
  DaemonSkillConfigInstallRequest,
  DaemonSkillArchiveInstallRequest,
  DaemonSkillArchiveInstallResult,
  DaemonSkillInstallAttempt,
  DaemonSkillInstallOptions,
  DaemonSkillMutationResult,
  DaemonSkillScope,
  DaemonSessionArtifactInput,
  DaemonSessionArtifactMutationResult,
  DaemonSessionArtifactsEnvelope,
  DaemonArtifactLibrarySessionEnvelope,
  DaemonArtifactLibrarySessionMetadata,
  DaemonWorkspaceArtifactLibraryResult,
  DaemonWorkspaceArtifactLibraryStreamEvent,
  SessionSourceInput,
  SessionSourcesResult,
  SessionSourceUpsertResult,
  SessionSourceRemoveResult,
  DaemonRewindSnapshotInfo,
  DaemonMessageGroupsSnapshot,
  DaemonDeleteMessageGroupsResult,
  DaemonRewindResult,
  ForkSessionRequest,
  SendToSubSessionRequest,
  DaemonSubSessionSendResult,
  DaemonSessionHooksStatus,
  DaemonWorkspaceExtensionsStatus,
  DaemonWorkspaceExtensionSummaries,
  DaemonExtensionEntry,
  ExtensionMutationResponse,
  ExtensionInstallRequest,
  ExtensionArchiveInstallRequest,
  ExtensionManagementInstallRequest,
  ExtensionActivationState,
  ExtensionWorkspaceBatchActivationState,
  ExtensionCatalog,
  ExtensionInstallResponse,
  ExtensionInteractionResponse,
  ExtensionInteractionResponseResult,
  ExtensionActiveOperations,
  ExtensionOperationStatus,
  ExtensionScopeRequest,
  ExtensionRefreshResponse,
  ExtensionUpdateCheckResponse,
  WorkspaceExtensionProjection,
  WorkspaceExtensionState,
  ExtensionStateUpdate,
  DaemonWorkspaceHooksStatus,
  DaemonPermissionRuleType,
  DaemonPermissionScope,
  DaemonWorkspaceSettingsStatus,
  DaemonWorkspacePermissionsStatus,
  DaemonSettingUpdateResult,
  DaemonModelConfiguration,
  DaemonModelPreferences,
  DaemonModelPreferencesPatch,
  DaemonModelProviderRuntimeSyncResult,
  DaemonModelConfigurationUpdateResult,
  DaemonModelDeleteRequest,
  DaemonModelDeleteResult,
  DaemonVoiceAudioInput,
  DaemonWorkspaceVoiceStatus,
  DaemonWorkspaceVoiceTranscribeOptions,
  DaemonWorkspaceVoiceTranscriptionResult,
  DaemonWorkspaceVoiceUpdate,
  DaemonLiveMuteUpdate,
  DaemonLiveSetupStatus,
  DaemonLiveSetupUpdate,
  DaemonLiveStatus,
  DaemonWorkspaceTrustChangeRequest,
  DaemonWorkspaceTrustChangeResult,
  DaemonWorkspaceTrustStatus,
  DaemonWorkspaceTrustStatusResponse,
  DaemonWorkspaceTrustStatusV2,
  DaemonUnarchiveSessionsResult,
} from './types.js';
import { parseNamedSseStream, parseSseStream, SseFramingError } from './sse.js';
import {
  DaemonStandaloneCreationOutcomeUnknownError,
  STANDALONE_SESSION_OPTIONS_CAPABILITY,
  STANDALONE_SESSIONS_CAPABILITY,
  isStandaloneCreationOutcomeUnknown,
  isStandaloneSessionNotFoundError,
  parseArchiveStandaloneSessionsResult,
  parseDeleteStandaloneSessionsResult,
  parseRestoredStandaloneSession,
  parseStandaloneDirectoryResult,
  parseStandaloneListPage,
  parseStandaloneLookup,
  parseStandaloneMetadataResult,
  parseStandaloneSession,
  parseStandaloneSessionOptions,
  parseUnarchiveStandaloneSessionsResult,
  type CreateStandaloneSessionOptions,
  type DaemonArchiveStandaloneSessionsResult,
  type DaemonDeleteStandaloneSessionsResult,
  type DaemonRestoredStandaloneSession,
  type DaemonStandaloneCreationRecovery,
  type DaemonStandaloneDirectoryResult,
  type DaemonStandaloneMetadataResult,
  type DaemonStandaloneSession,
  type DaemonStandaloneSessionOptions,
  type DaemonStandaloneSessionListOptions,
  type DaemonStandaloneSessionListPage,
  type DaemonStandaloneSessionLookup,
  type DaemonStandaloneSessionSummary,
  type DaemonUnarchiveStandaloneSessionsResult,
  type RestoreStandaloneSessionRequest,
} from './standalone-sessions.js';

const WORKSPACE_MEMORY_REMEMBER_PATH = '/workspace/memory/remember';
const WORKSPACE_MEMORY_FORGET_PATH = '/workspace/memory/forget';
const WORKSPACE_MEMORY_DREAM_PATH = '/workspace/memory/dream';

// 【補足】ワークスペースの成果物ライブラリ（artifact library）ストリームの SSE イベント 1 件を検証して
// 型付きイベントに変換する。`workspaceArtifactLibraryStream()` から呼ばれる。
// バージョン `v` が 1 でない・必須フィールドの型が違うなど、想定外の形なら undefined を返して捨てる
// （デーモンが不正なデータを返しても UI 側に壊れた値を流さないための防御）。
function parseArtifactLibraryStreamEvent(
  eventName: string | undefined,
  data: Record<string, unknown>,
): DaemonWorkspaceArtifactLibraryStreamEvent | undefined {
  if (data['v'] !== 1) return undefined;
  switch (eventName) {
    case 'start':
      if (
        typeof data['total'] !== 'number' ||
        !Number.isSafeInteger(data['total']) ||
        data['total'] < 0
      ) {
        return undefined;
      }
      return { type: 'start', v: 1, total: data['total'] };
    case 'session': {
      const session = data['session'];
      const limits = data['limits'];
      if (
        typeof data['sessionId'] !== 'string' ||
        !Array.isArray(data['artifacts']) ||
        typeof data['generatedAt'] !== 'string' ||
        typeof session !== 'object' ||
        session === null ||
        Array.isArray(session) ||
        typeof limits !== 'object' ||
        limits === null
      ) {
        return undefined;
      }
      const meta = session as Record<string, unknown>;
      if (
        typeof meta['createdAt'] !== 'string' ||
        (meta['archiveState'] !== 'active' &&
          meta['archiveState'] !== 'archived') ||
        typeof meta['sourceType'] !== 'string'
      ) {
        return undefined;
      }
      return {
        type: 'session',
        v: 1,
        sessionId: data['sessionId'],
        artifacts: data[
          'artifacts'
        ] as DaemonArtifactLibrarySessionEnvelope['artifacts'],
        generatedAt: data['generatedAt'],
        limits: limits as DaemonArtifactLibrarySessionEnvelope['limits'],
        session: meta as unknown as DaemonArtifactLibrarySessionMetadata,
        ...(Array.isArray(data['warnings'])
          ? { warnings: data['warnings'] as string[] }
          : {}),
        ...(Array.isArray(data['warningDetails'])
          ? {
              warningDetails: data[
                'warningDetails'
              ] as DaemonArtifactLibrarySessionEnvelope['warningDetails'],
            }
          : {}),
      };
    }
    case 'session_error':
      if (
        typeof data['sessionId'] !== 'string' ||
        typeof data['status'] !== 'number' ||
        typeof data['code'] !== 'string' ||
        typeof data['message'] !== 'string'
      ) {
        return undefined;
      }
      return {
        type: 'session_error',
        v: 1,
        sessionId: data['sessionId'],
        status: data['status'],
        code: data['code'],
        message: data['message'],
      };
    case 'complete':
      if (
        typeof data['total'] !== 'number' ||
        typeof data['succeeded'] !== 'number' ||
        typeof data['failed'] !== 'number' ||
        typeof data['skipped'] !== 'number'
      ) {
        return undefined;
      }
      return {
        type: 'complete',
        v: 1,
        total: data['total'],
        succeeded: data['succeeded'],
        failed: data['failed'],
        skipped: data['skipped'],
      };
    case 'error':
      if (
        typeof data['status'] !== 'number' ||
        typeof data['code'] !== 'string' ||
        typeof data['message'] !== 'string'
      ) {
        return undefined;
      }
      return {
        type: 'error',
        v: 1,
        status: data['status'],
        code: data['code'],
        message: data['message'],
      };
    default:
      return undefined;
  }
}

// 【補足】セッション内コンテンツ生成（generateSessionContent 等）のストリームイベント 1 件を検証する。
// `started` / 途中経過 / 完了などの種類ごとに必須フィールド（requestId, model, トークン数など）を
// チェックし、形が合わなければ undefined を返して無視する。
function parseSessionGenerationEvent(
  value: unknown,
): DaemonSessionGenerationEvent | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const event = value as Record<string, unknown>;
  if (event['v'] !== 1 || typeof event['type'] !== 'string') return undefined;

  const requestId = event['requestId'];
  const modelSource = event['modelSource'];
  const validRequestId = typeof requestId === 'string' && requestId.length > 0;
  const validModelSource = modelSource === 'fast' || modelSource === 'main';
  const validTokenCount = (count: unknown) =>
    count === undefined ||
    (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0);

  if (event['type'] === 'started') {
    if (
      !validRequestId ||
      typeof event['model'] !== 'string' ||
      !validModelSource
    ) {
      return undefined;
    }
  } else if (event['type'] === 'thinking') {
    if (!validRequestId) return undefined;
  } else if (event['type'] === 'delta') {
    if (
      !validRequestId ||
      !Number.isSafeInteger(event['seq']) ||
      (event['seq'] as number) < 0 ||
      typeof event['text'] !== 'string' ||
      event['text'].length === 0
    ) {
      return undefined;
    }
  } else if (event['type'] === 'done') {
    if (
      !validRequestId ||
      typeof event['model'] !== 'string' ||
      !validModelSource ||
      !validTokenCount(event['inputTokens']) ||
      !validTokenCount(event['outputTokens'])
    ) {
      return undefined;
    }
  } else if (event['type'] === 'error') {
    if (
      typeof event['code'] !== 'string' ||
      typeof event['message'] !== 'string'
    ) {
      return undefined;
    }
  } else {
    return undefined;
  }

  return event as unknown as DaemonSessionGenerationEvent;
}

/**
 * SDK-side HTTP client for the `qwen serve` daemon. Sibling to
 * `ProcessTransport`: ProcessTransport drives a stdio child running
 * `qwen --input-format stream-json`; DaemonClient hits the daemon's HTTP
 * routes (POST /session, POST /session/:id/prompt, GET /session/:id/events,
 * etc.) and yields ACP-flavored events.
 *
 * The two surfaces are NOT interchangeable — they speak different protocols
 * (stream-json vs ACP NDJSON). DaemonClient lives alongside ProcessTransport
 * so applications that want daemon-mode (cross-client attach, shared MCP
 * pool, network reachability) can opt in without disturbing the existing
 * `query()` flow that subprocess-mode users rely on.
 *
 * 日本語
 * `qwen serve` デーモン向けの SDK 側 HTTP クライアント。`ProcessTransport` の兄弟にあたる。
 * ProcessTransport は `qwen --input-format stream-json` を実行する子プロセスを標準入出力（stdio）で
 * 操作するのに対し、DaemonClient はデーモンの HTTP ルート（POST /session、
 * POST /session/:id/prompt、GET /session/:id/events など）を呼び出し、ACP 形式のイベントを返す。
 *
 * 両者は互換ではない — 話すプロトコルが異なる（stream-json と ACP NDJSON）。DaemonClient を
 * ProcessTransport の隣に置くことで、デーモンモード（複数クライアントからの同一セッション接続、
 * 共有 MCP プール、ネットワーク越しの到達性）を使いたいアプリはそれを選べ、サブプロセスモードの
 * 利用者が依存している既存の `query()` の流れは乱さない。
 * 【補足】ここで定義している `DaemonClientOptions` は `new DaemonClient(opts)` に渡す設定オブジェクト。
 */
export interface DaemonClientOptions {
  /** Daemon base URL (e.g. `http://127.0.0.1:4170`). Trailing slash is stripped. （デーモンのベース URL（例: `http://127.0.0.1:4170`）。末尾のスラッシュは取り除かれる） */
  baseUrl: string;
  /** Bearer token; required for non-loopback daemon binds. （Bearer トークン。ループバック以外のアドレスで待ち受けるデーモンでは必須） */
  token?: string;
  /** Attribution for Qwen subscription browser links. Defaults to desktop on the daemon. （Qwen サブスクリプションのブラウザリンクに付ける流入元の属性。デーモン側の既定は desktop） */
  subscriptionPaywallScene?: 'cli' | 'desktop' | 'plugin';
  /**
   * Override the global `fetch` for tests. Defaults to `globalThis.fetch`.
   * Note: AbortController/AbortSignal must be Node-native for the default
   * to work (jsdom's polyfill is incompatible with undici).
   *
   * 日本語
   * テスト用にグローバルの `fetch` を差し替える。既定は `globalThis.fetch`。
   * 注意: 既定の fetch を使う場合、AbortController / AbortSignal は Node ネイティブのものである必要がある
   * （jsdom のポリフィル（polyfill）は undici と互換性がない）。
   */
  fetch?: typeof globalThis.fetch;
  /**
   * Per-call request timeout in milliseconds. Applied to short-lived
   * methods (`health`, `capabilities`, `listWorkspaceSessions`, read-only
   * status routes, `setSessionModel`, `cancel`, `respondToPermission`) so an
   * unresponsive daemon doesn't block callers indefinitely. **NOT** applied
   * to `prompt()` — model + tool turns can take minutes, so prompt explicitly
   * bypasses `fetchTimeoutMs`; cancellation is via the optional `signal` arg.
   * Streaming (`subscribeEvents`) is similarly excluded for the
   * long-lived SSE body, though it does apply `fetchTimeoutMs` to the
   * initial connect phase (request → headers received).
   * Routes that wait on an ACP child handshake (`createOrAttachSession`,
   * `resetWorktreeSession`, session restore) size themselves from the
   * daemon's advertised session budget instead, and use this value only when
   * it is set explicitly.
   * Defaults to 30s. Set to `0` or `Infinity` to disable.
   *
   * 日本語
   * 1 回のリクエストごとのタイムアウト（ミリ秒）。短時間で終わるメソッド（`health`、`capabilities`、
   * `listWorkspaceSessions`、読み取り専用のステータス系ルート、`setSessionModel`、`cancel`、
   * `respondToPermission`）に適用され、応答しないデーモンが呼び出し側を無期限にブロックしないようにする。
   * `prompt()` には **適用しない** — モデル呼び出しとツール実行のターンは数分かかり得るため、prompt は
   * 明示的に `fetchTimeoutMs` を迂回する。キャンセルは任意引数の `signal` で行う。
   * ストリーミング（`subscribeEvents`）も、長時間開きっぱなしの SSE 本体には適用しないが、
   * 最初の接続フェーズ（リクエスト送信 → ヘッダー受信まで）には `fetchTimeoutMs` を適用する。
   * ACP 子プロセスのハンドシェイクを待つルート（`createOrAttachSession`、`resetWorktreeSession`、
   * セッション復元）は、デーモンが告知するセッション予算（session budget）から自分でタイムアウトを決め、
   * この値は明示的に設定された場合にだけ使う。
   * 既定は 30 秒。`0` または `Infinity` で無効化。
   */
  fetchTimeoutMs?: number;
  /**
   * Per-session cap on local `prompt()` calls that have been admitted but
   * not completed. For 202 daemons the slot is held until the temporary
   * SSE wait finishes. Defaults to 5. Set to `0` or `Infinity` to
   * disable; `null` is accepted for direct
   * `/capabilities.limits` passthrough.
   *
   * 日本語
   * セッションごとに、受け付け済みだが未完了のローカル `prompt()` 呼び出し数の上限。
   * 202 を返すデーモンでは、一時的な SSE 待ちが終わるまで枠（slot）を保持し続ける。
   * 既定は 5。`0` または `Infinity` で無効化。`/capabilities.limits` の値をそのまま渡せるよう
   * `null` も受け付ける。
   * 【補足】上限超過時は `DaemonPendingPromptLimitError` を投げる（`reservePromptSlot()` 参照）。
   */
  maxPendingPromptsPerSession?: number | null;
  /**
   * Pluggable transport. When omitted, a `RestSseTransport` is created
   * automatically — this preserves the existing REST+SSE behavior with
   * zero caller-side changes. Pass an `AcpWsTransport` or
   * `AcpHttpTransport` to use JSON-RPC over WebSocket or HTTP. Rewind APIs
   * intentionally use direct REST even when an ACP transport is configured so
   * owner routing and strict mutation authentication remain authoritative.
   *
   * 日本語
   * 差し替え可能なトランスポート（transport、通信層）。省略すると `RestSseTransport` が自動生成される —
   * これにより既存の REST + SSE の挙動を呼び出し側の変更なしで維持する。`AcpWsTransport` や
   * `AcpHttpTransport` を渡すと WebSocket / HTTP 上の JSON-RPC を使う。巻き戻し（rewind）API は、
   * ACP トランスポートが設定されていても意図的に直接 REST を使う。これはオーナー（owner）への
   * ルーティングと厳格な変更系認証（strict mutation authentication）を確実に効かせるため。
   */
  transport?: DaemonTransport;
}

// 【補足】以下はタイムアウトなどの定数群。値の多くはデーモン側（packages/cli/src/serve/ や
// acp-bridge）の期限と揃えてあり、「サーバー側の期限 + 余裕（headroom）」にすることで、
// デーモンがまだ処理中なのにクライアントが先に諦めてしまう競合を防いでいる。
const DEFAULT_SESSION_LIST_PAGE_SIZE = 20;

const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const CAPABILITY_PREFLIGHT_TTL_MS = 60_000;
// Provider mutations persist before their bounded runtime sync. A default
// client deadline could report failure while the daemon still completes it.
//
// 日本語
// プロバイダー（provider）の変更は、上限付きのランタイム同期より前に永続化される。
// クライアント側に既定の期限を設けると、デーモンは処理を完了させているのにクライアントは失敗と
// 報告してしまう可能性がある（そのため既定は 0 = タイムアウトなし）。
const DEFAULT_PROVIDER_MUTATION_TIMEOUT_MS = 0;
const SUBSCRIPTION_ACTIVATION_TIMEOUT_MS = 65_000;
const DEFAULT_SESSION_RESTORE_TIMEOUT_MS = 70_000;
const SESSION_RESTORE_TIMEOUT_HEADROOM_MS = 10_000;
const VOICE_TRANSCRIPTION_DEFAULT_TIMEOUT_MS = 65_000;
const GITHUB_SETUP_DEFAULT_TIMEOUT_MS = 90_000;
const CHANNEL_NOTIFY_DEFAULT_TIMEOUT_MS = 35_000;
// Keep in sync with DEFAULT_ENSURE_TIMEOUT_MS in
// packages/cli/src/serve/workspace-runtime-coordinator.ts.
// packages/cli/src/serve/workspace-runtime-coordinator.ts の DEFAULT_ENSURE_TIMEOUT_MS と値を揃えること。
const WORKSPACE_RUNTIME_ENSURE_SERVER_DEADLINE_MS = 60_000;
const WORKSPACE_RUNTIME_ENSURE_CLIENT_HEADROOM_MS = 2_000;
const WORKSPACE_RUNTIME_ENSURE_TIMEOUT_MS =
  WORKSPACE_RUNTIME_ENSURE_SERVER_DEADLINE_MS +
  WORKSPACE_RUNTIME_ENSURE_CLIENT_HEADROOM_MS;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
// Keep in sync with acp-bridge bridge.ts and CLI serve/server.ts. （acp-bridge の bridge.ts と CLI の serve/server.ts と値を揃えること）
const DEFAULT_MAX_PENDING_PROMPTS_PER_SESSION = 5;
// Server deadline + headroom so the client never races the daemon's own budget. （サーバー側の期限 + 余裕時間にして、クライアントがデーモン自身の予算と競合しないようにする）
const MCP_RESTART_DEFAULT_TIMEOUT_MS =
  MCP_RESTART_SERVER_DEADLINE_MS + MCP_RESTART_CLIENT_HEADROOM_MS;
const CLIENT_ID_HEADER = 'X-Qwen-Client-Id';
const urlEncode = encodeURIComponent;

function channelEventsQuerySuffix(
  query: DaemonChannelEventsQuery | undefined,
): string {
  const params = new URLSearchParams();
  if (query?.limit !== undefined) params.set('limit', String(query.limit));
  if (query?.types?.length) params.set('type', query.types.join(','));
  // One parameter per name: a Channel name may contain a comma, so a joined
  // list could not be split back into the names the caller asked for.
  // 名前ごとに 1 つのクエリパラメータにする: チャネル（Channel）名にはカンマが含まれ得るので、
  // カンマ区切りで連結すると、呼び出し側が指定した名前に分割し直せなくなる。
  for (const channel of query?.channels ?? [])
    params.append('channel', channel);
  if (query?.since !== undefined) params.set('since', query.since);
  const encoded = params.toString();
  return encoded ? `?${encoded}` : '';
}

function transcriptPageSuffix(
  opts: DaemonSessionTranscriptPageOptions,
): string {
  const query = new URLSearchParams();
  if (opts.compactedReplayMode !== undefined)
    query.set('compactedReplayMode', opts.compactedReplayMode);
  if (opts.cursor !== undefined) query.set('cursor', opts.cursor);
  if (opts.direction !== undefined) query.set('direction', opts.direction);
  if (opts.atRecordId !== undefined) query.set('atRecordId', opts.atRecordId);
  if (opts.snapshot !== undefined) query.set('snapshot', opts.snapshot);
  if (opts.beforeRecordId !== undefined) {
    query.set('beforeRecordId', opts.beforeRecordId);
  }
  if (opts.limit !== undefined) query.set('limit', String(opts.limit));
  const value = query.toString();
  return value ? `?${value}` : '';
}

function turnIndexPageSuffix(opts: DaemonSessionTurnIndexPageOptions): string {
  const query = new URLSearchParams();
  if (opts.snapshot !== undefined) query.set('snapshot', opts.snapshot);
  if (opts.start !== undefined) query.set('start', String(opts.start));
  if (opts.limit !== undefined) query.set('limit', String(opts.limit));
  const value = query.toString();
  return value ? `?${value}` : '';
}

function normalizePermissionRuleInput(rule: string): string {
  const trimmed = rule.trim();
  if (!trimmed) {
    throw new Error('rule must be a non-empty string');
  }
  return trimmed;
}

// 【補足】`maxPendingPromptsPerSession` オプションを正規化する。undefined → 既定値 5、
// null / 0 / Infinity → Infinity（上限なし）、負数や小数 → TypeError。
// コンストラクタと、DaemonSessionClient 等が `/capabilities.limits` の値を渡すときに使われる。
export function normalizePendingPromptLimit(
  value: number | null | undefined,
): number {
  if (value === undefined) return DEFAULT_MAX_PENDING_PROMPTS_PER_SESSION;
  if (value === null || value === 0 || value === Infinity) {
    return Infinity;
  }
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError('bad maxPendingPromptsPerSession');
  }
  return value;
}

/**
 * Strip any trailing slashes from a base URL via plain string ops. The
 * obvious `replace(/\/+$/, '')` is technically linear here (the regex is
 * end-anchored), but CodeQL's ReDoS detector flags any `\/+$` pattern as a
 * polynomial-regex risk on attacker-controlled input. Hand-rolling the loop
 * sidesteps the rule entirely.
 *
 * 日本語
 * ベース URL 末尾のスラッシュを、正規表現を使わず単純な文字列操作で取り除く。素直に書けば
 * `replace(/\/+$/, '')` だが、これは末尾アンカー付きなので実際は線形時間で動く。しかし CodeQL の
 * ReDoS 検出器は `\/+$` というパターンを「攻撃者が制御できる入力に対する多項式時間の正規表現リスク」として
 * 一律に警告する。ループを手書きすることでこのルール自体を回避している。
 */
function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 0x2f /* '/' */) end--;
  return end === url.length ? url : url.slice(0, end);
}

// 【補足】リクエスト ID（UUID v4 形式）を生成する。`crypto.randomUUID()` は安全なコンテキスト
// （HTTPS や localhost）でしか使えないため、無い場合は乱数バイトから UUID v4 を組み立てる。
function createDaemonRequestId(): string {
  if (typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  // HTTP origins can expose getRandomValues without the secure-context-only randomUUID.
  // HTTP のオリジンでは、セキュアコンテキスト専用の randomUUID は無くても getRandomValues は使えることがある。
  // 【補足】bytes[6] と bytes[8] のビット操作は、UUID v4 の「バージョン 4」「バリアント」ビットを立てるため。
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const SKILL_ARCHIVE_INSTALL_TIMEOUT_MS = 130_000;

function parseSkillArchiveResult(
  body: unknown,
  attemptId: string,
): DaemonSkillArchiveInstallResult {
  const result = body as Partial<DaemonSkillArchiveInstallResult> | undefined;
  if (
    !result ||
    typeof result !== 'object' ||
    result.attemptId !== attemptId ||
    typeof result.archiveSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(result.archiveSha256) ||
    typeof result.skillName !== 'string' ||
    (result.scope !== 'workspace' && result.scope !== 'global')
  ) {
    throw new Error('Skill archive installation returned an invalid result');
  }
  return result as DaemonSkillArchiveInstallResult;
}

/**
 * SDK env fallback for the daemon bearer token. Mirrors the daemon-side
 * `--token` CLI fallback to `QWEN_SERVER_TOKEN` so a developer with
 * `export QWEN_SERVER_TOKEN=...` in their shell never has to thread the
 * value through every `DaemonClient` construction.
 *
 * Defensive on three axes:
 *   1. **Browser-safe**: `globalThis.process` indirection. The SDK is
 *      imported by `@qwen-code/web-shell`; a literal
 *      `process.env[...]` would explode at module load on browser
 *      bundles. Browser globals don't expose `process` so this returns
 *      `undefined` cleanly there.
 *   2. **Whitespace stripped**: matches the daemon-side trim behavior
 *      documented in the `qwen-serve` user guide under the CLI flags
 *      section — handy for `$(cat token.txt)` that produces a trailing
 *      newline.
 *   3. **Empty / whitespace-only treated as unset**: a stale
 *      `export QWEN_SERVER_TOKEN=""` would otherwise let the
 *      Authorization header through as `Bearer ` (no token), which
 *      the daemon rejects but is confusing to debug. Returning
 *      `undefined` here means the constructor's `?? readTokenFromEnv()`
 *      fallback chain treats both "unset" and "set-but-empty"
 *      identically — no header sent.
 *
 * 日本語
 * デーモンの Bearer トークンを SDK 側で環境変数から補完する。デーモン側の `--token` CLI オプションが
 * `QWEN_SERVER_TOKEN` にフォールバックするのと同じ挙動にし、シェルで
 * `export QWEN_SERVER_TOKEN=...` している開発者が `DaemonClient` を作るたびに値を渡さなくて済むようにする。
 *
 * 3 つの観点で防御的に作っている:
 *   1. **ブラウザで安全**: `globalThis.process` を経由して参照する。この SDK は `@qwen-code/web-shell` から
 *      import されるため、`process.env[...]` と直接書くとブラウザ用バンドルではモジュール読み込み時に
 *      例外になる。ブラウザのグローバルには `process` が無いので、ここでは素直に `undefined` を返す。
 *   2. **前後の空白を除去**: `qwen-serve` ユーザーガイドの CLI フラグ節に書かれたデーモン側の trim 挙動と合わせる。
 *      `$(cat token.txt)` で末尾に改行が付く場合に便利。
 *   3. **空文字 / 空白のみは未設定扱い**: 古い `export QWEN_SERVER_TOKEN=""` が残っていると、
 *      Authorization ヘッダーがトークン無しの `Bearer ` として送られてしまう。デーモンは拒否するが
 *      原因が分かりにくい。ここで `undefined` を返すことで、コンストラクタの `?? readTokenFromEnv()`
 *      というフォールバック連鎖が「未設定」と「設定済みだが空」を同じに扱う — ヘッダーは送られない。
 */
function readTokenFromEnv(): string | undefined {
  try {
    const proc = (
      globalThis as {
        process?: { env?: Record<string, string | undefined> };
      }
    ).process;
    const raw = proc?.env?.['QWEN_SERVER_TOKEN'];
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    return trimmed.length === 0 ? undefined : trimmed;
  } catch {
    return undefined;
  }
}

// Re-export DaemonHttpError from its dedicated module so existing
// `import { DaemonHttpError } from './DaemonClient.js'` continues to
// work. The class itself lives in DaemonHttpError.ts to break the
// import chain from RestSseTransport → DaemonClient (browser bundle).
//
// 日本語
// DaemonHttpError を専用モジュールから再エクスポート（re-export）し、既存の
// `import { DaemonHttpError } from './DaemonClient.js'` が引き続き動くようにする。クラス本体は
// DaemonHttpError.ts にあり、RestSseTransport → DaemonClient という import の連鎖
// （ブラウザ用バンドルで問題になる）を断ち切っている。
export { DaemonHttpError } from './DaemonHttpError.js';

/**
 * SDK-side representation of the daemon's `prompt_queue_full` condition.
 * Mirrors the bridge-side `PromptQueueFullError` wire data.
 *
 * 日本語
 * デーモンの `prompt_queue_full`（プロンプト待ち行列が満杯）状態の SDK 側表現。
 * ブリッジ側の `PromptQueueFullError` が送るデータと同じ形を持つ。
 * 【補足】ローカルの `reservePromptSlot()` で上限超過した場合と、デーモンが 503 で拒否した場合
 * （`failOnError()` で変換）の両方で投げられる。
 */
export class DaemonPendingPromptLimitError extends Error {
  declare readonly sessionId: string;
  declare readonly limit: number;
  declare readonly pendingCount: number;

  constructor(sessionId: string, limit: number, pendingCount: number) {
    super(`Pending prompts full: "${sessionId}" (${pendingCount}/${limit})`);
    this.name = 'DaemonPendingPromptLimitError';
    this.sessionId = sessionId;
    this.limit = limit;
    this.pendingCount = pendingCount;
  }
}

// 【補足】要求したセッション ID と異なる ID をデーモンが返したときのプロトコル違反エラー。
export class DaemonSessionIdProtocolError extends Error {
  constructor(
    readonly requestedSessionId: string,
    readonly actualSessionId: string,
  ) {
    super(
      `Daemon returned session "${actualSessionId}" instead of requested session "${requestedSessionId}".`,
    );
    this.name = 'DaemonSessionIdProtocolError';
  }
}

export interface DaemonTurnError extends DaemonHttpError {
  _daemonTurnError: true;
}

export const EXTENSION_ARCHIVE_UPLOAD_TIMEOUT_MS = 120_000;

// 【補足】型ガード（type guard、戻り値型 `error is DaemonTurnError`）。true を返すと、呼び出し側の
// if ブロック内で TypeScript が `error` を DaemonTurnError 型として扱える（Java の instanceof + キャストに相当）。
// ターン実行中のエラー（SSE の turn_error 由来）かどうかを `_daemonTurnError` マーカーで判定する。
export function isDaemonTurnError(error: unknown): error is DaemonTurnError {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { _daemonTurnError?: unknown })._daemonTurnError === true
  );
}

export { isDaemonSessionPrInfo } from './session-pr.js';

/**
 * The daemon rejected a session branch because the requested checkpoint is
 * no longer on the session's active history path. Daemon action layers and
 * UI shells both recover from this contract, so the predicate lives here to
 * keep the copies from drifting.
 *
 * 日本語
 * 要求されたチェックポイントがセッションの現在の履歴パス上に無くなったため、デーモンがセッションの
 * 分岐（branch）を拒否したことを表す。デーモンのアクション層と UI シェルの両方がこの取り決めを使って
 * 回復処理をするので、両者のコピーがずれないよう判定関数をここに置いている。
 */
export function isStaleBranchPointError(
  error: unknown,
): error is DaemonHttpError {
  return (
    error instanceof DaemonHttpError &&
    error.status === 409 &&
    (error.body as { code?: unknown } | null)?.code === 'branch_point_invalid'
  );
}

export interface CreateSessionRequest {
  startupConfig?: SessionStartupConfig;
  /**
   * Workspace path the daemon must have registered. When
   * omitted, the SDK sends no `cwd` field and the daemon route falls
   * back to its primary workspace. Pass `caps.workspaceCwd` to be
   * explicit, pass a trusted `caps.workspaces[].cwd` when
   * `multi_workspace_sessions` is advertised, or omit it for the
   * daemon-knows-best path. A non-empty `workspaceCwd` that doesn't
   * canonicalize to a registered workspace yields a
   * `400 workspace_mismatch` `DaemonHttpError`.
   *
   * 日本語
   * デーモンに登録済みでなければならないワークスペースのパス。省略すると SDK は `cwd` フィールドを送らず、
   * デーモンのルートは主ワークスペース（primary workspace）にフォールバックする。明示したいなら
   * `caps.workspaceCwd` を、`multi_workspace_sessions` が告知されていれば信頼済みの
   * `caps.workspaces[].cwd` を渡す。デーモンに任せるなら省略する。空でない `workspaceCwd` が
   * 登録済みワークスペースに正規化（canonicalize）できない場合は `400 workspace_mismatch` の
   * `DaemonHttpError` になる。
   */
  workspaceCwd?: string;
  /**
   * UUID v1-v5 to assign to a new thread session. This is creation, not an
   * idempotent attach; use load/resume after an ambiguous response.
   *
   * 日本語
   * 新しいスレッドセッションに割り当てる UUID（v1〜v5）。これは新規作成であって冪等な接続（attach）ではない。
   * 応答が曖昧だった場合（成功したか分からない場合）は load / resume を使うこと。
   */
  sessionId?: string;
  modelServiceId?: string;
  /**
   * Per-request session-scope override. The production daemon defaults
   * to `'single'`, which coalesces same-workspace `POST /session` calls
   * into one shared session; passing `sessionScope: 'thread'` here
   * forces a distinct session for this call. The reverse override
   * (per-request `'single'` against a daemon defaulting to `'thread'`)
   * is also supported, though the daemon's default is hardcoded to
   * `'single'` today. Omit
   * to inherit the daemon-wide default.
   *
   * Only `'single'` and `'thread'` are accepted; anything else yields
   * `400 invalid_session_scope`. Old daemons silently
   * ignore the field — clients should pre-flight
   * `caps.features.session_scope_override` before sending.
   *
   * 日本語
   * リクエスト単位のセッションスコープ（session scope）指定。本番のデーモンの既定は `'single'` で、
   * 同じワークスペースへの `POST /session` 呼び出しを 1 つの共有セッションにまとめる。ここで
   * `sessionScope: 'thread'` を渡すと、この呼び出し専用の別セッションを強制的に作る。逆向きの指定
   * （既定が `'thread'` のデーモンに対してリクエスト単位で `'single'`）もサポートされているが、
   * 現状デーモンの既定は `'single'` に固定されている。省略するとデーモン全体の既定を引き継ぐ。
   *
   * 受け付けるのは `'single'` と `'thread'` のみで、それ以外は `400 invalid_session_scope` になる。
   * 古いデーモンはこのフィールドを黙って無視するので、送る前に
   * `caps.features.session_scope_override` を確認（pre-flight）すべき。
   */
  sessionScope?: 'single' | 'thread';
  approvalMode?: string;
  /** Immutable creator attribution stored with a newly created session. （新規作成されたセッションと一緒に保存される、変更不可の作成元情報） */
  sourceType?: string;
  /** Optional source-specific identifier. Requires `sourceType`. （作成元ごとの任意の識別子。`sourceType` が必要） */
  sourceId?: string;
  /**
   * Create the session in an isolated git worktree. The daemon creates
   * a worktree under `<repoRoot>/.qwen/worktrees/<slug>` and relocates
   * the session's working directory into it. Pass `{}` for an
   * auto-generated slug, or `{ slug: 'my-task' }` for a named one.
   * Requires the workspace to be a git repository. Worktree sessions
   * are always created with `sessionScope: 'thread'`.
   *
   * 日本語
   * 隔離された git ワークツリー（worktree）内にセッションを作る。デーモンは
   * `<repoRoot>/.qwen/worktrees/<slug>` にワークツリーを作成し、セッションの作業ディレクトリをそこへ移す。
   * `{}` を渡すとスラッグ（slug、識別名）は自動生成、`{ slug: 'my-task' }` なら名前付き。
   * ワークスペースが git リポジトリである必要がある。ワークツリーセッションは常に
   * `sessionScope: 'thread'` で作られる。
   */
  worktree?: { slug?: string };
  /**
   * Create a new git branch and check it out before starting the
   * session. The session runs in the same working directory but on
   * the new branch. Mutually exclusive with `worktree`. Branch
   * sessions are always created with `sessionScope: 'thread'`.
   *
   * 日本語
   * セッション開始前に新しい git ブランチを作成してチェックアウトする。セッションは同じ作業ディレクトリで、
   * ただし新しいブランチ上で動く。`worktree` とは同時指定できない。ブランチセッションは常に
   * `sessionScope: 'thread'` で作られる。
   */
  branch?: { name: string };
}

/**
 * Fields accepted by `POST /session/:id/resume`. Resume restores the full
 * journal without history replay, so the load-only replay fields are not
 * part of this request — the daemon neither uses nor validates them there.
 *
 * 日本語
 * `POST /session/:id/resume` が受け付けるフィールド。resume は履歴の再生（replay）なしで
 * ジャーナル（journal、セッション記録）全体を復元するので、load 専用の再生関連フィールドは
 * このリクエストには含まれない — デーモンはそこではそれらを使いも検証もしない。
 */
export interface ResumeSessionRequest {
  /**
   * Workspace path the daemon must have registered. Omit to let the daemon use
   * its advertised primary workspace, mirroring `createOrAttachSession`.
   *
   * 日本語
   * デーモンに登録済みでなければならないワークスペースのパス。省略するとデーモンが告知している
   * 主ワークスペースを使う（`createOrAttachSession` と同じ挙動）。
   */
  workspaceCwd?: string;
  approvalMode?: string;
  /** Restore-time attribution for legacy/unattributed sessions. （旧来の / 作成元情報を持たないセッションに、復元時に付ける作成元情報） */
  sourceType?: string;
  /** Optional source-specific identifier. Requires `sourceType`. （作成元ごとの任意の識別子。`sourceType` が必要） */
  sourceId?: string;
  /**
   * Client-side deadline for this restore request. `0` disables the client
   * timer and relies on the daemon's own restore deadline.
   *
   * 日本語
   * この復元リクエストに対するクライアント側の期限。`0` でクライアントのタイマーを無効にし、
   * デーモン自身の復元期限に任せる。
   */
  timeoutMs?: number;
  /** Aborts the restore and, for load, replay attachment hydration. （復元を中断する。load の場合は再生中の添付ファイル読み込みも中断する） */
  signal?: AbortSignal;
}

/**
 * Fields accepted by `POST /session/:id/load`: the shared restore fields
 * plus the replay-shaping fields below, which only load consumes.
 *
 * 日本語
 * `POST /session/:id/load` が受け付けるフィールド: 共通の復元フィールドに加え、load だけが使う
 * 以下の再生（replay）形状指定フィールドを持つ。
 * 【補足】`extends ResumeSessionRequest` は Java のインターフェース継承と同じで、親のフィールドをすべて含む。
 */
export interface RestoreSessionRequest extends ResumeSessionRequest {
  /** Latest persisted records to include in the initial load replay. （最初の load 再生に含める、永続化済みレコードの最新件数） */
  historyPageSize?: number;
  /** Load-only live-turn replay projection. Omit for the complete journal. （load 専用: 実行中ターンの再生の詳細度。省略するとジャーナル全体） */
  liveReplayMode?: 'full' | 'summary';
  /** Load-only response projection for durable replay; defaults to full. （load 専用: 永続化済み再生のレスポンス詳細度。既定は full） */
  compactedReplayMode?: 'full' | 'summary';
}

export type RestoreWorktreeSessionRequest = RestoreSessionRequest;

export interface WorktreeResetSessionRequest {
  /**
   * Workspace path the daemon must have registered. Omit to let the daemon use
   * its advertised primary workspace, mirroring restores — pass the session's
   * workspace path for sessions on other workspaces.
   *
   * 日本語
   * デーモンに登録済みでなければならないワークスペースのパス。省略するとデーモンが告知している
   * 主ワークスペースを使う（復元系と同じ）。他のワークスペースのセッションでは、そのセッションの
   * ワークスペースパスを渡すこと。
   */
  workspaceCwd?: string;
  modelServiceId?: string;
  approvalMode?: string;
  /** Attribution stamped on the replacement session. （置き換え後のセッションに付ける作成元情報） */
  sourceType?: string;
  /** Optional source-specific identifier. Requires `sourceType`. （作成元ごとの任意の識別子。`sourceType` が必要） */
  sourceId?: string;
}

export interface PromptRequest {
  /** Per-prompt projection for all subscribers and ring replay; defaults to full. （このプロンプトについて全購読者とリングバッファ再生に流すイベントの詳細度。既定は full） */
  eventDetailMode?: 'full' | 'summary';
  prompt: PromptContentBlock[];
  /** Opt in when the daemon advertises `turn_skill_file_snapshot`. （デーモンが `turn_skill_file_snapshot` を告知している場合に有効化する（スキルファイルをターン開始時点で固定する）） */
  pinSkills?: boolean;
  /** Decline before admission if a captured skill could require unsupported session effects. Requires pinSkills. （取り込んだスキルが未対応のセッション効果を要求し得るなら、受け付け前に拒否する。pinSkills が必要） */
  requireSessionSkillEffects?: boolean;
  /** Lowercase SHA-256 of the intended skill material. Requires pinSkills. （意図したスキル素材の SHA-256（小文字 16 進）。pinSkills が必要） */
  expectedSkillDigest?: string;
  pinExtensions?: boolean;
  expectedExtensionGeneration?: number;
  /** Deliver the successful final answer directly through a channel worker. （成功した最終回答を、チャネルワーカー経由で直接配信する） */
  delivery?: DaemonChannelDelivery;
  /** Optional ACP _meta passthrough. （任意の ACP `_meta` をそのまま転送する） */
  _meta?: Record<string, unknown> | null;
  /**
   * Per-prompt wallclock cap (positive integer ms).
   * The effective deadline is `min(server flag, this)` — the request
   * can shorten, never extend. When omitted, the server's
   * `--prompt-deadline-ms` flag governs alone (unlimited when both
   * are unset). On expiry the daemon returns 504 +
   * `errorKind: 'prompt_deadline_exceeded'`.
   *
   * Daemons without `prompt_absolute_deadline` capability
   * tag) silently ignore the field — pre-flight
   * `caps.features.includes('prompt_absolute_deadline')` before
   * relying on it.
   *
   * 日本語
   * プロンプト 1 回あたりの実時間（wallclock）上限（正の整数、ミリ秒）。
   * 実際の期限は `min(サーバーのフラグ, この値)` — リクエストで短くはできるが延ばすことはできない。
   * 省略時はサーバーの `--prompt-deadline-ms` フラグだけが効く（両方未設定なら無制限）。
   * 期限切れになるとデーモンは 504 + `errorKind: 'prompt_deadline_exceeded'` を返す。
   *
   * `prompt_absolute_deadline` 機能を持たないデーモンはこのフィールドを黙って無視するので、
   * 頼る前に `caps.features.includes('prompt_absolute_deadline')` を確認すること。
   */
  deadlineMs?: number;
  /**
   * Caller-supplied deduplication key (1–200 chars). Retries with the same
   * key after an uncertain admission return the original prompt admission
   * instead of enqueueing a duplicate turn.
   *
   * 日本語
   * 呼び出し側が指定する重複排除キー（1〜200 文字）。受け付けられたかどうか不明な状態の後に
   * 同じキーで再試行すると、重複したターンを積む代わりに最初のプロンプト受け付け結果が返る。
   * 【補足】ネットワーク断などで「送れたか分からない」ときに安全に再送するための冪等キー（idempotency key）。
   */
  idempotencyKey?: string;
  [key: string]: unknown;
}

/**
 * 202 Accepted envelope returned by non-blocking
 * `POST /session/:id/prompt`.
 *
 * 日本語
 * ノンブロッキングの `POST /session/:id/prompt` が返す 202 Accepted のレスポンス本体。
 * 【補足】202 は「受け付けたが処理は未完了」の意味。実際の結果は SSE の turn_complete / turn_error
 * イベントで後から届くので、`promptId` で対応付け、`lastEventId` から購読を再開する。
 */
export interface NonBlockingPromptAccepted {
  promptId: string;
  /** The admitted skill-file digest, present when pinSkills was accepted. （受け付けられたスキルファイルのダイジェスト。pinSkills が受理された場合に存在する） */
  skillDigest?: string;
  sessionSkillEffectsChecked?: true;
  extensionGeneration?: number;
  lastEventId: number;
  /**
   * Epoch token of the bus that produced `lastEventId`. Clients that seed
   * an SSE resume cursor from this envelope should pass it back via
   * {@link SubscribeOptions.epoch} so a daemon restart in between is
   * detected (`state_resync_required` reason `epoch_reset`). Absent on
   * older daemons.
   *
   * 日本語
   * `lastEventId` を生成したイベントバスのエポック（epoch）トークン。このレスポンスから SSE の再開位置を
   * 決めるクライアントは、これを {@link SubscribeOptions.epoch} で返送し、間にデーモンが再起動していたら
   * 検知できるようにすべき（理由 `epoch_reset` の `state_resync_required` になる）。古いデーモンでは無い。
   */
  eventEpoch?: string;
  /** True when the daemon deduplicated this request via `idempotencyKey`. （`idempotencyKey` によりデーモンがこのリクエストを重複排除した場合に true） */
  deduplicated?: boolean;
}

export interface SubscribeOptions {
  /** Resume from after this event id (`Last-Event-ID` header). （このイベント ID の次から再開する（`Last-Event-ID` ヘッダー）） */
  lastEventId?: number;
  /**
   * Epoch token of the bus that produced {@link lastEventId}, learned from
   * a load/resume response (`eventEpoch`), a 202 prompt envelope, or a
   * previous subscription's `X-Qwen-Event-Epoch` response header. Sent
   * alongside `Last-Event-ID`; a daemon whose bus epoch differs forces a
   * resync instead of guessing from event-id arithmetic. Ignored without
   * {@link lastEventId}; old daemons ignore the header entirely.
   *
   * 日本語
   * {@link lastEventId} を生成したイベントバスのエポックトークン。load / resume のレスポンス
   * （`eventEpoch`）、202 のプロンプト応答、または前回の購読の `X-Qwen-Event-Epoch` レスポンスヘッダーから
   * 得られる。`Last-Event-ID` と一緒に送られ、バスのエポックが異なるデーモンはイベント ID の計算から
   * 推測する代わりに再同期（resync）を強制する。{@link lastEventId} が無ければ無視され、
   * 古いデーモンはこのヘッダー自体を無視する。
   * 【補足】デーモン再起動でイベント ID が 0 から振り直されると、古い ID で再開すると取りこぼしや
   * 重複が起きる。エポックはそれを見分けるための「バスの世代番号」。
   */
  epoch?: string;
  /**
   * Receives the daemon's current bus epoch when the subscription learns
   * it from the `X-Qwen-Event-Epoch` response header. Persist it and pass
   * it back via {@link epoch} on reconnect.
   *
   * 日本語
   * 購読が `X-Qwen-Event-Epoch` レスポンスヘッダーからデーモンの現在のバスエポックを知ったときに呼ばれる。
   * これを保存し、再接続時に {@link epoch} で返送すること。
   */
  onEpoch?: (epoch: string) => void;
  /** Aborts the subscription cleanly. （購読をきれいに中断する） */
  signal?: AbortSignal;
  /**
   * Per-subscriber backlog cap requested from the daemon. Forwarded as
   * `?maxQueued=N` on `GET /session/:id/events`. Daemon-side range is
   * `[16, 2048]` (default 256); out-of-range or non-decimal values get
   * a `400 invalid_max_queued` response. Old daemons without the
   * `slow_client_warning` capability silently ignore the param — SDK
   * clients should pre-flight `caps.features.slow_client_warning`
   * before opting in. Useful for cold reconnects with a large
   * `Last-Event-ID: 0` replay backlog so the force-pushed replay
   * frames don't trip the warn / eviction path on the first publish.
   *
   * 日本語
   * デーモンに要求する、購読者ごとの未送信イベントの上限（backlog cap）。`GET /session/:id/events` に
   * `?maxQueued=N` として転送される。デーモン側の範囲は `[16, 2048]`（既定 256）で、範囲外や
   * 10 進数以外の値は `400 invalid_max_queued` になる。`slow_client_warning` 機能を持たない古いデーモンは
   * このパラメータを黙って無視するので、使う前に `caps.features.slow_client_warning` を確認すべき。
   * `Last-Event-ID: 0` で大量の再生が発生するコールド再接続（cold reconnect）のときに有用で、
   * 強制送信される再生フレームが最初の配信で警告 / 切断（eviction）経路に引っかからないようにできる。
   */
  maxQueued?: number;
  /** Client identity forwarded on REST/SSE subscriptions. （REST/SSE 購読で転送されるクライアント識別子） */
  clientId?: string;
  /** Diagnostic-only reason for opening this REST/SSE connection. （診断専用: この REST/SSE 接続を開いた理由） */
  sseConnectReason?: DaemonSseConnectReason;
  /** Diagnostic-only predecessor of this REST/SSE connection. （診断専用: この REST/SSE 接続の前身の接続 ID） */
  previousSseStreamId?: string;
  /**
   * Called after a REST/SSE handshake is accepted. The id is undefined when
   * an older daemon or intermediary omits a valid stream-id response header.
   *
   * 日本語
   * REST/SSE のハンドシェイクが受理された後に呼ばれる。古いデーモンや中継サーバーが有効な
   * ストリーム ID レスポンスヘッダーを付けなかった場合、ID は undefined になる。
   */
  onSseStreamAccepted?: (streamId: string | undefined) => void;
  /** Called when the subscription is ready to receive session events. （購読がセッションイベントを受け取れる状態になったときに呼ばれる） */
  onEventStreamReady?: () => void;
}

// 【補足】デーモン操作 API の本体クラス。状態として持つのは主に次のもの:
// - 接続情報（baseUrl, token, _fetch, transport）とタイムアウト設定（fetchTimeoutMs）
// - capabilities のキャッシュ（capabilityFeatures, 有効期限 CAPABILITY_PREFLIGHT_TTL_MS）と、
//   古い応答で新しいキャッシュを上書きしないための世代カウンター（*Generation）
// - プロンプト同時実行数のローカル計数（promptCounts）、添付ファイルアップロードの同時実行制御（最大 2 本）
// メソッドの大半は「URL を組み立て → fetchWithTimeout() で送信 → 失敗なら failOnError() で例外化 →
// JSON を型付きで返す」という同じ形をしている。
export class DaemonClient {
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly _fetch: typeof globalThis.fetch;
  private readonly fetchTimeoutMs: number;
  private readonly hasExplicitFetchTimeout: boolean;
  private cachedSessionRestoreTimeoutMs: number | undefined;
  private capabilityFeatures?: { features: Set<string>; expiresAt: number };
  private capabilitiesRequest?: Promise<DaemonCapabilities>;
  private attachmentCapabilities?: { chunked: boolean; expiresAt: number };
  private attachmentCapabilitiesRequest?: Promise<boolean>;
  private attachmentCapabilitiesGeneration = 0;
  private activeAttachmentUploads = 0;
  private readonly attachmentUploadQueue: Array<() => void> = [];
  private capabilitiesGeneration = 0;
  private restoreBudgetGeneration = 0;
  // In-flight dedup for workspace-providers reads, keyed on the
  // fully-resolved request URL so root and per-workspace scopes never alias
  // (#11604). Entries exist only while a request is pending: this is not a
  // cache, and once the shared promise settles the next caller issues a
  // fresh request. A caller arriving while one is still pending shares that
  // read, so a reload racing an in-flight request is not authoritative.
  //
  // 日本語
  // workspace-providers 読み取りの「実行中リクエストの重複排除（in-flight dedup）」用マップ。キーは
  // 完全に解決済みのリクエスト URL なので、ルート（主ワークスペース）とワークスペース別のスコープが
  // 混同されることはない（#11604）。エントリはリクエストが保留中の間だけ存在する: これはキャッシュではなく、
  // 共有 Promise が確定（settle）したら次の呼び出しは新しいリクエストを出す。保留中に来た呼び出しは
  // その読み取りを共有するので、実行中のリクエストと競合したリロードの結果は最新を保証しない。
  private readonly workspaceProvidersInFlight = new Map<
    string,
    Promise<DaemonWorkspaceProvidersStatus>
  >();
  private readonly promptLimit: number;
  private readonly subscriptionPaywallQuery: string;
  private readonly promptCounts: Record<string, number> = Object.create(null);
  /**
   * Pluggable transport layer. Defaults to `RestSseTransport` when
   * no explicit transport is supplied — preserving the pre-abstraction
   * REST+SSE behavior with zero breaking changes.
   *
   * 日本語
   * 差し替え可能なトランスポート層。明示的に渡されなければ `RestSseTransport` が既定 —
   * 抽象化される前の REST + SSE の挙動を、互換性を壊さずに維持する。
   */
  readonly transport: DaemonTransport;
  // Lazy singleton so clients that never touch auth pay no allocation cost.
  // Exposed via the readonly `auth` accessor below.
  // 遅延生成のシングルトン（lazy singleton）にして、認証を使わないクライアントは生成コストを払わない。
  // 下の読み取り専用アクセサ `auth` から公開する。
  private _authFlow?: DaemonAuthFlow;

  /**
   * High-level auth helper. Wraps the four
   * `*DeviceFlow*` methods with a `start(...).awaitCompletion()` shape
   * for the common "log in remotely" UX. Lazy-constructed.
   *
   * 日本語
   * 高レベルの認証ヘルパー。4 つの `*DeviceFlow*` メソッドをまとめ、「リモートからログインする」という
   * よくある UX 向けに `start(...).awaitCompletion()` という形で提供する。初回アクセス時に生成される。
   * 【補足】`get auth()` は TypeScript のゲッター（getter）。呼び出し側は `client.auth` とプロパティのように使う。
   */
  get auth(): DaemonAuthFlow {
    if (!this._authFlow) {
      this._authFlow = new DaemonAuthFlow(this);
    }
    return this._authFlow;
  }

  // 【補足】コンストラクタ: オプションを正規化して保存するだけで、ネットワーク通信はしない
  // （デーモンへの接続確認が必要なら health() / capabilities() を呼ぶ）。
  constructor(opts: DaemonClientOptions) {
    this.baseUrl = stripTrailingSlashes(opts.baseUrl);
    this.subscriptionPaywallQuery = opts.subscriptionPaywallScene
      ? `?paywallScene=${encodeURIComponent(opts.subscriptionPaywallScene)}`
      : '';
    // When no explicit token is passed, fall back to
    // QWEN_SERVER_TOKEN env var so clients with
    // `export QWEN_SERVER_TOKEN=...` in their shell don't have to
    // thread the value through every construction. See
    // `readTokenFromEnv` above for browser-safety + trim semantics.
    // トークンが明示的に渡されなければ環境変数 QWEN_SERVER_TOKEN にフォールバックする。
    // シェルで `export QWEN_SERVER_TOKEN=...` しているクライアントが、生成のたびに値を渡さなくて済むようにするため。
    // ブラウザでの安全性と trim の扱いは上の `readTokenFromEnv` を参照。
    this.token = opts.token ?? readTokenFromEnv();
    this._fetch =
      opts.fetch ??
      opts.transport?.restFetch ??
      globalThis.fetch.bind(globalThis);
    // Coerce non-positive / non-finite to 0 (= disabled). Without this
    // a caller passing `-1` or `NaN` would slip past the
    // `Number.isFinite` check inside `fetchWithTimeout` (NaN fails
    // isFinite, negatives pass) and either short-circuit timeout entirely
    // or fire `setTimeout(-1)` → immediate abort, killing every request
    // before it could complete. The `0` sentinel is the documented
    // disable value, so we collapse all "doesn't make sense" inputs onto
    // it instead of defending the math at every call site.
    //
    // 日本語
    // 0 以下や有限でない値は 0（= 無効）に丸める。これが無いと、`-1` や `NaN` を渡した呼び出し側が
    // `fetchWithTimeout` 内の `Number.isFinite` チェックをすり抜け（NaN は isFinite で弾かれるが負数は通る）、
    // タイムアウトが丸ごと無効になるか、`setTimeout(-1)` → 即座に中断となって全リクエストが完了前に
    // 殺されてしまう。`0` は文書化された「無効」値なので、意味をなさない入力はすべてそこに寄せ、
    // 呼び出し箇所ごとに計算を防御しなくて済むようにしている。
    this.hasExplicitFetchTimeout = opts.fetchTimeoutMs !== undefined;
    const raw = opts.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    this.fetchTimeoutMs = Number.isFinite(raw) && raw > 0 ? raw : 0;
    this.promptLimit = normalizePendingPromptLimit(
      opts.maxPendingPromptsPerSession,
    );
    this.transport =
      opts.transport ??
      new RestSseTransport(this.baseUrl, this.token, this._fetch);
  }

  get maxPendingPromptsPerSession(): number {
    return this.promptLimit;
  }

  // 【補足】セッションごとのローカルなプロンプト枠（slot）を 1 つ確保し、解放用の関数を返す。
  // - 上限（limit）に達していれば DaemonPendingPromptLimitError を投げ、デーモンへ送る前に早期失敗させる。
  // - 返す関数は何度呼んでも 1 回分しか減らさない（`released` フラグで二重解放を防ぐ）。
  // - 主な呼び出し元: このクラスの prompt()、DaemonSessionClient.ts（promptNonBlocking の前に枠を確保）。
  /** @internal （内部用 API。SDK 内部からのみ使う想定） */
  reservePromptSlot(sessionId: string, limit = this.promptLimit): () => void {
    if (limit === Infinity) return () => {};
    const promptCounts = this.promptCounts;
    const pendingCount = promptCounts[sessionId] ?? 0;
    if (pendingCount >= limit) {
      throw new DaemonPendingPromptLimitError(sessionId, limit, pendingCount);
    }
    promptCounts[sessionId] = pendingCount + 1;
    let released: boolean | undefined;
    return () => {
      if (released) return;
      released = true;
      if ((promptCounts[sessionId] ?? 0) <= 1) {
        delete promptCounts[sessionId];
      } else {
        --promptCounts[sessionId]!;
      }
    };
  }

  /**
   * Wrap a fetch call with the per-client `fetchTimeoutMs`. If the caller
   * passes their own `signal`, both signals abort the request via
   * `AbortSignal.any`, so caller cancellation and the per-call timeout
   * compose. Streaming endpoints (subscribeEvents) call `_fetch` directly
   * to skip the timeout — long-lived SSE connections must not be killed
   * by it.
   *
   * 日本語
   * fetch 呼び出しをクライアント単位の `fetchTimeoutMs` で包む。呼び出し側が自前の `signal` を渡した場合は
   * `AbortSignal.any` で両方のシグナルがリクエストを中断できるようにし、呼び出し側のキャンセルと
   * 呼び出しごとのタイムアウトを合成する。ストリーミング系のエンドポイント（subscribeEvents）は
   * タイムアウトを避けるため `_fetch` を直接呼ぶ — 長時間続く SSE 接続をこのタイムアウトで殺してはならない。
   * 【補足】引数の意味:
   *   - consume: レスポンス本体を読む処理。これを渡すと本体の読み取り中もタイマーが有効なまま。
   *   - perCallTimeoutMs: この呼び出しだけのタイムアウト（0 なら無効）。
   *   - mode: 'transport' なら差し替え可能なトランスポート経由、'rest' なら常に素の REST（_fetch）。
   */
  private async fetchWithTimeout<T = Response>(
    url: string,
    init: RequestInit = {},
    consume?: (res: Response) => Promise<T>,
    perCallTimeoutMs?: number,
    mode: 'transport' | 'rest' = 'transport',
  ): Promise<T> {
    // When `consume` is provided, the timer must remain
    // armed through the entire callback (body read + parse). The
    // previous `Response`-returning shape cleared the timer the
    // moment headers arrived, so `await res.json()` against a
    // proxy that stalled mid-body could hang indefinitely past
    // `fetchTimeoutMs`. Pass the body-reading code as a callback
    // so its execution is included in the timer scope; the
    // composed abort signal still flows through to fetch's body
    // stream, so an in-progress `res.json()` rejects cleanly when
    // the timer fires.
    //
    // `perCallTimeoutMs` lets a single call (e.g. `restartMcpServer`,
    // where the daemon waits up to 300s for MCP rediscovery) override
    // the client-wide default.
    //
    // Accept finite, non-negative values -- including `0`, which the
    // `restartMcpServer` JSDoc documents as "disable the timeout
    // entirely". Zero falls through to the no-timeout branch below
    // via the `!effectiveTimeoutMs` truthiness check. NaN / negative
    // inputs still coerce back to the client-wide default so callers
    // can pass a derived expression without defending the math at
    // every site.
    //
    // 日本語
    // `consume` が渡された場合、タイマーはコールバック全体（本体の読み取り + パース）の間ずっと有効でなければ
    // ならない。以前の `Response` を返す形では、ヘッダーが届いた瞬間にタイマーを解除していたため、
    // 本体の途中で止まったプロキシに対して `await res.json()` すると `fetchTimeoutMs` を過ぎても
    // 無期限に固まり得た。本体を読むコードをコールバックとして渡せば、その実行もタイマーの範囲に入る。
    // 合成した中断シグナルは fetch の本体ストリームにも伝わるので、タイマーが発火すれば読み取り中の
    // `res.json()` もきれいに reject される。
    //
    // `perCallTimeoutMs` は、1 回の呼び出し（例: デーモンが MCP の再探索を最大 300 秒待つ
    // `restartMcpServer`）がクライアント全体の既定値を上書きできるようにするもの。
    //
    // 有限で 0 以上の値を受け付ける — `0` も含む。`restartMcpServer` の JSDoc で「タイムアウトを完全に無効化」
    // と文書化しているためで、0 は下の `!effectiveTimeoutMs` の真偽判定でタイムアウト無しの分岐に入る。
    // NaN や負数はクライアント全体の既定値に戻すので、呼び出し側は計算で求めた値をそのまま渡してよく、
    // 呼び出し箇所ごとに防御しなくて済む。
    let effectiveTimeoutMs = this.fetchTimeoutMs;
    if (
      perCallTimeoutMs !== undefined &&
      Number.isFinite(perCallTimeoutMs) &&
      perCallTimeoutMs >= 0
    ) {
      effectiveTimeoutMs = perCallTimeoutMs;
    }
    if (!effectiveTimeoutMs || !Number.isFinite(effectiveTimeoutMs)) {
      const res =
        mode === 'rest'
          ? await this._fetch(url, init)
          : await this.transport.fetch(url, init);
      if (consume) return consume(res);
      return res as unknown as T;
    }
    // Use AbortController + cancellable setTimeout instead of
    // `AbortSignal.timeout()` (the polyfill `abortTimeout` is the
    // same shape — fires once, never disarms). On a fast-resolving
    // request with a long `fetchTimeoutMs` (e.g. 30s default), the
    // pending timer keeps the event loop registration alive even
    // after the fetch already returned. High request volume × long
    // timeout = accumulating timers + retained closures. Clearing
    // in `finally` releases each timer the moment its fetch (and
    // body consume callback, if any) settles.
    //
    // 日本語
    // `AbortSignal.timeout()` ではなく、AbortController + 解除可能な setTimeout を使う
    // （ポリフィルの `abortTimeout` も同じ形で、一度発火するだけで解除できない）。素早く完了するリクエストに
    // 長い `fetchTimeoutMs`（例: 既定の 30 秒）を付けると、fetch が返った後も保留中のタイマーが
    // イベントループに登録されたまま残る。リクエスト数が多い × タイムアウトが長い = タイマーとクロージャが
    // 溜まっていく。`finally` で解除すれば、fetch（と本体読み取りのコールバック）が確定した瞬間に
    // 各タイマーが解放される。
    // 【補足】`unref()` は Node.js のタイマーが「プロセス終了を引き止めない」ようにする指定。ブラウザには無いので
    // 存在チェックしてから呼んでいる。
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      ctrl.abort(new DOMException('timeout', 'TimeoutError'));
    }, effectiveTimeoutMs);
    if (typeof timer === 'object' && timer && 'unref' in timer) {
      (timer as { unref: () => void }).unref();
    }
    const callerSignal = init.signal ?? undefined;
    const signal = callerSignal
      ? composeAbortSignals([callerSignal, ctrl.signal])
      : ctrl.signal;
    try {
      const res =
        mode === 'rest'
          ? await this._fetch(url, { ...init, signal })
          : await this.transport.fetch(url, { ...init, signal });
      if (consume) return await consume(res);
      return res as unknown as T;
    } finally {
      clearTimeout(timer as Parameters<typeof clearTimeout>[0]);
    }
  }

  // -- Plumbing ----------------------------------------------------------- （内部の共通処理）

  // 【補足】リクエストヘッダーを組み立てる。トークンがあれば `Authorization: Bearer ...`、
  // クライアント ID があれば `X-Qwen-Client-Id` を付ける（デーモン側でどのクライアントからの要求かを識別する）。
  private headers(
    extra: Record<string, string> = {},
    clientId?: string,
  ): Record<string, string> {
    const out: Record<string, string> = { ...extra };
    if (this.token) out['Authorization'] = `Bearer ${this.token}`;
    if (clientId) out[CLIENT_ID_HEADER] = clientId;
    return out;
  }

  // 【補足】エラーレスポンス（2xx 以外）を例外オブジェクトに変換する。投げずに「返す」ので、
  // 呼び出し側は `throw await this.failOnError(res, label)` と書く。
  // - 同じ名前の宣言が 3 つ並んでいるのは TypeScript のオーバーロード（overload）。最初の 2 つは型の宣言だけで、
  //   3 つ目が実装。sessionId を渡したときだけ戻り値に DaemonPendingPromptLimitError が含まれ得る。
  // - 処理: 本体を 1 回だけ読む → JSON なら error / data から表示用メッセージを取り出す →
  //   503 + `prompt_queue_full` なら専用エラー、それ以外は DaemonHttpError（Retry-After ヘッダーも保持）。
  private async failOnError(
    res: Response,
    label: string,
  ): Promise<DaemonHttpError>;
  private async failOnError(
    res: Response,
    label: string,
    sessionId: string,
  ): Promise<DaemonHttpError | DaemonPendingPromptLimitError>;
  private async failOnError(
    res: Response,
    label: string,
    sessionId?: string,
  ): Promise<DaemonHttpError | DaemonPendingPromptLimitError> {
    // Read the body exactly once. `res.json()` consumes the stream even on
    // parse-failure, leaving a subsequent `res.text()` empty — so go via
    // text() and attempt JSON parsing ourselves; raw text is a useful
    // fallback (the daemon may surface text/plain on upstream errors).
    //
    // 日本語
    // 本体は 1 回だけ読む。`res.json()` はパースに失敗してもストリームを消費してしまい、その後の
    // `res.text()` は空になる — そのため text() で読み、JSON パースは自前で試みる。生のテキストも
    // フォールバックとして有用（デーモンは上流のエラーで text/plain を返すことがある）。
    let body: unknown = undefined;
    try {
      const text = await res.text();
      if (text.length > 0) {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }
    } catch {
      /* body unreadable （本体を読めなかった） */
    }
    const errorBody =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : undefined;
    let detail =
      errorBody && 'error' in errorBody
        ? String(errorBody['error'])
        : `HTTP ${res.status}`;
    // Only unwrap opaque JSON-RPC 5xx responses. Specific top-level errors may
    // intentionally hide diagnostic data that should not become display text.
    // 中身の見えない JSON-RPC の 5xx レスポンスだけを展開する。個別のトップレベルエラーは、
    // 表示用テキストにすべきでない診断情報を意図的に隠している場合がある。
    if (
      res.status >= 500 &&
      errorBody?.['error'] === 'Internal error' &&
      typeof errorBody['code'] === 'number'
    ) {
      const data = errorBody['data'];
      if (typeof data === 'string' && data.length > 0) {
        detail = data;
      } else if (data && typeof data === 'object' && !Array.isArray(data)) {
        const record = data as Record<string, unknown>;
        const details = record['details'];
        const message = record['message'];
        if (typeof details === 'string' && details.length > 0) {
          detail = details;
        } else if (typeof message === 'string' && message.length > 0) {
          detail = message;
        }
      }
    }
    if (sessionId && res.status === 503 && body && typeof body === 'object') {
      const data = body as {
        code?: unknown;
        limit?: unknown;
        pendingCount?: unknown;
        sessionId?: unknown;
      };
      if (data.code === 'prompt_queue_full') {
        return new DaemonPendingPromptLimitError(
          typeof data.sessionId === 'string' ? data.sessionId : sessionId,
          typeof data.limit === 'number' ? data.limit : 0,
          typeof data.pendingCount === 'number' ? data.pendingCount : 0,
        );
      }
    }
    return new DaemonHttpError(
      res.status,
      body,
      `${label}: ${detail}`,
      res.headers.get('Retry-After') ?? undefined,
    );
  }

  // 【補足】JSON を返す一般的なルート用の共通ヘルパー。body があれば JSON 化して Content-Type を付け、
  // 2xx 以外なら failOnError() で例外化、成功ならレスポンス JSON を型 T として返す。
  // ジェネリクス `<T>` は Java と同様に、呼び出し側が期待する戻り値の型を指定するためのもの
  // （ただし実行時に型チェックはされない点に注意: `as T` は単なる型の宣言）。
  private async jsonRequest<T>(
    path: string,
    label: string,
    opts: {
      method?: string;
      body?: unknown;
      clientId?: string;
      timeoutMs?: number;
      mode?: 'transport' | 'rest';
      signal?: AbortSignal;
    } = {},
  ): Promise<T> {
    const hasBody = opts.body !== undefined;
    return await this.fetchWithTimeout(
      `${this.baseUrl}${path}`,
      {
        ...(opts.method ? { method: opts.method } : {}),
        headers: this.headers(
          hasBody ? { 'Content-Type': 'application/json' } : {},
          opts.clientId,
        ),
        ...(hasBody ? { body: JSON.stringify(opts.body) } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, label);
        return (await res.json()) as T;
      },
      opts.timeoutMs,
      opts.mode,
    );
  }

  /** @internal （内部用 API。WorkspaceDaemonClient から使う） */
  async workspaceJsonRequest<T>(
    workspaceSelector: string,
    path: string,
    label: string,
    opts: {
      method?: string;
      body?: unknown;
      clientId?: string;
      timeoutMs?: number;
      mode?: 'transport' | 'rest';
      signal?: AbortSignal;
    } = {},
  ): Promise<T> {
    return await this.jsonRequest<T>(
      `/workspaces/${workspaceSelector}${path}`,
      label,
      opts,
    );
  }

  /** @internal （内部用 API。WorkspaceDaemonClient から使う） */
  async *workspaceArtifactLibraryStream(
    workspaceSelector: string,
    opts: { signal?: AbortSignal; clientId?: string } = {},
  ): AsyncGenerator<DaemonWorkspaceArtifactLibraryStreamEvent> {
    const label = 'GET /workspaces/:workspace/artifact-library';
    const res = await this._fetch(
      `${this.baseUrl}/workspaces/${workspaceSelector}/artifact-library`,
      {
        headers: this.headers({ Accept: 'text/event-stream' }, opts.clientId),
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
    );
    if (!res.ok) throw await this.failOnError(res, label);
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.includes('text/event-stream')) {
      throw new SseFramingError(
        `${label}: expected text/event-stream response, got ${res.headers.get('content-type') ?? '(missing)'}`,
      );
    }
    if (!res.body) {
      throw new SseFramingError(`${label}: response body is missing`);
    }
    for await (const frame of parseNamedSseStream(res.body, opts.signal)) {
      const event = parseArtifactLibraryStreamEvent(frame.event, frame.data);
      if (event) yield event;
    }
  }

  /** @internal （内部用の API） */
  async sessionExportRequest(
    path: string,
    label: string,
    opts: {
      format?: DaemonSessionExportFormat;
      clientId?: string;
    } = {},
  ): Promise<DaemonSessionExportResult> {
    const format = opts.format ?? 'html';
    const query = opts.format ? `?format=${urlEncode(opts.format)}` : '';
    return await this.fetchWithTimeout(
      `${this.baseUrl}${path}${query}`,
      { headers: this.headers({}, opts.clientId) },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, label);
        }
        const content = await res.text();
        const mimeType = res.headers.get('content-type') ?? '';
        const filename =
          /filename="([^"]+)"/i.exec(
            res.headers.get('content-disposition') ?? '',
          )?.[1] ?? `export.${format}`;
        return {
          content,
          filename,
          mimeType,
          format,
        };
      },
      undefined,
      'rest',
    );
  }

  /** @internal （内部用 API。WorkspaceDaemonClient から使う） */
  async workspaceNoContentRequest(
    workspaceSelector: string,
    path: string,
    label: string,
    opts: {
      method?: string;
      clientId?: string;
      timeoutMs?: number;
      okNotFoundCode?: string;
    } = {},
  ): Promise<void> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspaces/${workspaceSelector}${path}`,
      {
        ...(opts.method ? { method: opts.method } : {}),
        headers: this.headers({}, opts.clientId),
      },
      async (res) => {
        if (res.status === 204) {
          try {
            await res.body?.cancel();
          } catch {
            /* body already consumed or no body （本体は消費済みか、本体が無い） */
          }
          return;
        }
        if (res.status === 404 && opts.okNotFoundCode) {
          const err = await this.failOnError(res, label);
          const body = err.body as { code?: unknown } | undefined;
          if (body?.code === opts.okNotFoundCode) return;
          throw err;
        }
        throw await this.failOnError(res, label);
      },
      opts.timeoutMs,
    );
  }

  // 【補足】特定ワークスペース向けのクライアントを作る。ID またはパス（cwd）を URL エンコードして保持し、
  // `/workspaces/<selector>/...` 形式のルートを呼ぶ WorkspaceDaemonClient を返す（通信自体はこの DaemonClient を共有）。
  workspaceById(workspaceId: string): WorkspaceDaemonClient {
    return new WorkspaceDaemonClient(this, urlEncode(workspaceId));
  }

  workspaceByCwd(workspaceCwd: string): WorkspaceDaemonClient {
    return new WorkspaceDaemonClient(this, urlEncode(workspaceCwd));
  }

  /**
   * Issue a native REST request for a daemon route without ACP translation.
   * HTTP status and response-body handling belong to the caller. The timeout
   * covers the connection through response headers, not a streaming body;
   * pass a signal to cancel body consumption, or `0` to disable the timer.
   *
   * 日本語
   * ACP への変換をせず、デーモンのルートにネイティブの REST リクエストを送る。HTTP ステータスと
   * レスポンス本体の扱いは呼び出し側の責任。タイムアウトはレスポンスヘッダー受信までの接続を対象とし、
   * ストリーミングの本体は対象外。本体の読み取りを取り消すには signal を渡し、タイマーを無効にするなら `0` を渡す。
   * 【補足】path は `/` で始まる相対パスでなければならず、別オリジンへ飛ぶような値は拒否される（SSRF 対策）。
   */
  async requestRest(
    path: string,
    init: RequestInit = {},
    timeoutMs?: number,
  ): Promise<Response> {
    if (
      !/^\/(?![/\\\t\r\n])/.test(path) ||
      new URL(path, 'http://daemon.invalid').origin !== 'http://daemon.invalid'
    ) {
      throw new Error('Daemon REST requests require an absolute route path');
    }
    const base = new URL(`${this.baseUrl}/`, 'http://daemon.invalid');
    if (
      !new URL(
        `${this.baseUrl}${path}`,
        'http://daemon.invalid',
      ).pathname.startsWith(base.pathname)
    ) {
      throw new Error('Daemon REST requests must stay within the base path');
    }
    const headers = new Headers(this.headers());
    new Headers(init.headers).forEach((value, name) =>
      headers.set(name, value),
    );
    return this.fetchWithTimeout(
      `${this.baseUrl}${path}`,
      { ...init, headers },
      undefined,
      timeoutMs,
      'rest',
    );
  }

  // -- Lifecycle / discovery --------------------------------------------- （ライフサイクル / 機能の検出）

  async health(): Promise<{ status: string }> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/health`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'GET /health');
        return (await res.json()) as { status: string };
      },
    );
  }

  // 【補足】`GET /capabilities` でデーモンが対応している機能（features タグ）や上限値（limits）を取得する。
  // 副作用として次の 2 つをキャッシュする:
  //   1. features の集合（CAPABILITY_PREFLIGHT_TTL_MS = 60 秒有効）— requireCapability() の一部で使う。
  //   2. limits.sessionRestoreTimeoutMs — セッション作成 / 復元のタイムアウト計算に使う。
  // `generation`（世代番号）を比較しているのは、並行して複数回呼ばれたとき、古いリクエストの結果が
  // 後から届いて新しいキャッシュを上書きしないようにするため。
  async capabilities(): Promise<DaemonCapabilities> {
    const generation = ++this.capabilitiesGeneration;
    this.capabilityFeatures = undefined;
    const request = this.fetchWithTimeout(
      `${this.baseUrl}/capabilities`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'GET /capabilities');
        return (await res.json()) as DaemonCapabilities;
      },
    );
    this.capabilitiesRequest = request;
    try {
      const capabilities = await request;
      if (generation === this.capabilitiesGeneration) {
        this.capabilityFeatures = {
          features: new Set(
            Array.isArray(capabilities.features) ? capabilities.features : [],
          ),
          expiresAt: Date.now() + CAPABILITY_PREFLIGHT_TTL_MS,
        };
      }
      if (generation > this.restoreBudgetGeneration) {
        this.restoreBudgetGeneration = generation;
        const restoreTimeoutMs = capabilities.limits?.sessionRestoreTimeoutMs;
        this.cachedSessionRestoreTimeoutMs =
          typeof restoreTimeoutMs === 'number' &&
          Number.isInteger(restoreTimeoutMs) &&
          restoreTimeoutMs > 0 &&
          restoreTimeoutMs <= MAX_TIMER_DELAY_MS
            ? restoreTimeoutMs
            : undefined;
      }
      return capabilities;
    } finally {
      if (generation === this.capabilitiesGeneration) {
        this.capabilitiesRequest = undefined;
      }
    }
  }

  /**
   * The Web Shell's product name and logo, resolved by the daemon from the
   * operator settings scopes (system defaults, user, system). Workspace
   * settings never contribute. An empty object means the client should use its
   * built-in brand.
   *
   * Separate from `capabilities()` because that envelope's contract is that
   * clients probe by connecting rather than reading ambient settings into it.
   * A daemon that supports it advertises the `web_shell_brand` feature tag, so
   * callers can preflight instead of relying on the 404 an older daemon returns;
   * either way, treat branding as optional and fall back rather than fail.
   *
   * 日本語
   * Web Shell の製品名とロゴ。デーモンが運用者向け設定スコープ（システム既定・ユーザー・システム）から解決する。
   * ワークスペース設定は一切関与しない。空オブジェクトなら、クライアントは組み込みのブランドを使うべき。
   *
   * `capabilities()` と分けているのは、あちらのレスポンスの取り決めが「クライアントは接続して試すことで
   * 機能を調べる」ものであり、周辺の設定値を入れるものではないため。対応するデーモンは `web_shell_brand`
   * 機能タグを告知するので、古いデーモンが返す 404 に頼らず事前確認できる。いずれにせよブランド表示は
   * 任意の機能として扱い、失敗させずにフォールバックすること。
   */
  async brand(): Promise<DaemonBrand> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/brand`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'GET /brand');
        return (await res.json()) as DaemonBrand;
      },
    );
  }

  /**
   * Send text directly through the primary workspace's channel worker.
   * This does not create or prompt an Agent session. Pre-flight the
   * `channel_delivery` capability before calling across mixed daemon versions.
   * A successful capability check does not guarantee worker liveness; callers
   * must treat 503 `channel_worker_unavailable` as an expected outcome.
   *
   * 日本語
   * 主ワークスペースのチャネルワーカー（channel worker）を通じて、テキストを直接送信する。
   * エージェントのセッションを作ったりプロンプトを送ったりはしない。バージョンの混在したデーモンに対して
   * 呼ぶ前に `channel_delivery` 機能を確認すること。機能確認が成功してもワーカーが生きている保証はないので、
   * 呼び出し側は 503 `channel_worker_unavailable` を想定内の結果として扱う必要がある。
   */
  async notify(
    req: DaemonChannelNotifyRequest,
    opts?: { timeoutMs?: number },
  ): Promise<DaemonChannelNotifyResult> {
    return await this.jsonRequest<DaemonChannelNotifyResult>(
      '/workspace/notify',
      'POST /workspace/notify',
      {
        method: 'POST',
        body: req,
        timeoutMs: opts?.timeoutMs ?? CHANNEL_NOTIFY_DEFAULT_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  // 【補足】指定した機能タグをデーモンが告知していなければ DaemonCapabilityMissingError を投げる。
  // 「古いデーモンが未知のオプションを黙って無視し、意図と違う動作をする」事故を防ぐための事前確認（pre-flight）。
  // 一部のタグ（session_source_metadata など）は TTL 付きキャッシュを使い、実行中の capabilities()
  // リクエストがあればその完了を待つ。それ以外は毎回新しく capabilities() を取得する。
  async requireCapability(capability: string): Promise<void> {
    let supported: boolean;
    if (
      capability === 'session_source_metadata' ||
      capability === 'session_last_user_prompt_sort'
    ) {
      while (
        this.capabilitiesRequest ||
        !this.capabilityFeatures ||
        this.capabilityFeatures.expiresAt <= Date.now()
      ) {
        const request = this.capabilitiesRequest ?? this.capabilities();
        const generation = this.capabilitiesGeneration;
        try {
          await request;
        } catch (error) {
          if (generation === this.capabilitiesGeneration) throw error;
        }
      }
      supported = this.capabilityFeatures.features.has(capability);
    } else {
      // Scope-sensitive writes rely on a fresh check to reject older daemons
      // that silently ignore unsupported options (for example memory scope).
      // スコープに依存する書き込みは、未対応のオプション（例: メモリのスコープ）を黙って無視する古いデーモンを
      // 弾くため、毎回最新の確認に頼る。
      const caps = await this.capabilities();
      supported =
        Array.isArray(caps.features) && caps.features.includes(capability);
    }
    if (!supported) {
      throw new DaemonCapabilityMissingError(
        capability,
        `daemon does not advertise the ${capability} feature`,
      );
    }
  }

  /**
   * Consolidated daemon status report (`GET /daemon/status`). The default
   * `summary` detail reads cheap in-memory counters; `full` adds per-session,
   * ACP-connection, auth, and workspace diagnostics sections.
   *
   * 日本語
   * デーモンの状態をまとめたレポート（`GET /daemon/status`）。既定の `summary` はメモリ上の軽いカウンターを読む。
   * `full` ではセッション別・ACP 接続・認証・ワークスペースの診断セクションが加わる。
   */
  async daemonStatus(
    detail: DaemonStatusReportDetail = 'summary',
  ): Promise<DaemonStatusReport> {
    const query = detail === 'summary' ? '' : `?detail=${detail}`;
    return await this.jsonRequest<DaemonStatusReport>(
      `/daemon/status${query}`,
      'GET /daemon/status',
    );
  }

  /** Check the daemon installation; refresh bypasses its cached release check. （デーモンのインストール状態を確認する。refresh はキャッシュ済みのリリース確認を無視する） */
  async daemonUpdateStatus(refresh = false): Promise<DaemonUpdateStatus> {
    return await this.jsonRequest<DaemonUpdateStatus>(
      `/daemon/update${refresh ? '?refresh=true' : ''}`,
      'GET /daemon/update',
      { mode: 'rest' },
    );
  }

  /** Download and verify the checked release without activating it. （確認済みのリリースをダウンロード・検証する（まだ有効化はしない）） */
  async prepareDaemonUpdate(): Promise<DaemonUpdateStatus> {
    return await this.jsonRequest<DaemonUpdateStatus>(
      '/daemon/update/prepare',
      'POST /daemon/update/prepare',
      { method: 'POST', body: {}, mode: 'rest' },
    );
  }

  /** Activate a prepared release and restart the daemon after responding. （準備済みのリリースを有効化し、応答後にデーモンを再起動する） */
  async restartDaemonForUpdate(): Promise<DaemonUpdateStatus> {
    return await this.jsonRequest<DaemonUpdateStatus>(
      '/daemon/update/restart',
      'POST /daemon/update/restart',
      { method: 'POST', body: {}, mode: 'rest' },
    );
  }

  /**
   * Aggregate local token-usage dashboard (`GET /usage/dashboard`): the
   * selected range's flattened totals plus a trailing per-day heatmap, read
   * from the durable local usage history (global, cross-project). `range`
   * scopes the summary (default `today`); `heatmapDays` sets the heatmap
   * window (default ~6 months, server-clamped to 1..366).
   *
   * 日本語
   * ローカルのトークン使用量ダッシュボード（`GET /usage/dashboard`）を集計して取得する: 選択した期間の
   * 合計値と、直近の日別ヒートマップ。永続化されたローカルの使用履歴（全体・プロジェクト横断）から読む。
   * `range` は集計期間（既定 `today`）、`heatmapDays` はヒートマップの期間（既定 約 6 か月、
   * サーバー側で 1..366 に丸められる）。
   */
  async usageDashboard(
    opts: { range?: DaemonUsageRange; heatmapDays?: number } = {},
  ): Promise<DaemonUsageDashboard> {
    const params = new URLSearchParams();
    if (opts.range !== undefined) params.set('range', opts.range);
    if (opts.heatmapDays !== undefined) {
      params.set('heatmapDays', String(opts.heatmapDays));
    }
    const query = params.toString();
    return await this.jsonRequest<DaemonUsageDashboard>(
      `/usage/dashboard${query ? `?${query}` : ''}`,
      'GET /usage/dashboard',
    );
  }

  async workspaceMcp(): Promise<DaemonWorkspaceMcpStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/mcp`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'GET /workspace/mcp');
        return (await res.json()) as DaemonWorkspaceMcpStatus;
      },
    );
  }

  async setUserMcpServer(
    name: string,
    config: Record<string, unknown>,
  ): Promise<DaemonMcpConfigMutationResult> {
    return await this.jsonRequest<DaemonMcpConfigMutationResult>(
      `/workspace/config/mcp/servers/${urlEncode(name)}`,
      'PUT /workspace/config/mcp/servers/:name',
      {
        method: 'PUT',
        body: { scope: 'user', config },
        mode: 'rest',
      },
    );
  }

  async removeUserMcpServer(
    name: string,
  ): Promise<DaemonMcpConfigMutationResult> {
    return await this.jsonRequest<DaemonMcpConfigMutationResult>(
      `/workspace/config/mcp/servers/${urlEncode(name)}?scope=user`,
      'DELETE /workspace/config/mcp/servers/:name',
      { method: 'DELETE', mode: 'rest' },
    );
  }

  async setUserMcpServerEnabled(
    name: string,
    enabled: boolean,
  ): Promise<DaemonMcpConfigMutationResult> {
    return await this.jsonRequest<DaemonMcpConfigMutationResult>(
      `/workspace/config/mcp/${urlEncode(name)}/${enabled ? 'enable' : 'disable'}`,
      'POST /workspace/config/mcp/:server/:action',
      { method: 'POST', body: {}, mode: 'rest' },
    );
  }

  async initializeWorkspaceMcp(): Promise<DaemonWorkspaceMcpInitializeResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/mcp/initialize`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: '{}',
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/mcp/initialize');
        }
        return (await res.json()) as DaemonWorkspaceMcpInitializeResult;
      },
    );
  }

  async reloadWorkspaceMcp(
    options: DaemonWorkspaceMcpReloadOptions = {},
  ): Promise<DaemonWorkspaceMcpInitializeResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/mcp/reload`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(options),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/mcp/reload');
        }
        return (await res.json()) as DaemonWorkspaceMcpInitializeResult;
      },
    );
  }

  async workspaceGit(opts?: {
    wait?: boolean;
  }): Promise<DaemonWorkspaceGitStatus> {
    return await this.jsonRequest<DaemonWorkspaceGitStatus>(
      `/workspace/git${opts?.wait ? '?wait=1' : ''}`,
      'GET /workspace/git',
      { mode: 'rest' },
    );
  }

  async workspaceGitDiff(): Promise<DaemonWorkspaceGitDiff> {
    return await this.jsonRequest<DaemonWorkspaceGitDiff>(
      '/workspace/git/diff',
      'GET /workspace/git/diff',
      { mode: 'rest' },
    );
  }

  async workspaceGitDiffFile(
    path: string,
    oldPath?: string,
  ): Promise<DaemonWorkspaceGitDiffHunks> {
    const query =
      `/workspace/git/diff/file?path=${urlEncode(path)}` +
      (oldPath != null ? `&oldPath=${urlEncode(oldPath)}` : '');
    return await this.jsonRequest<DaemonWorkspaceGitDiffHunks>(
      query,
      'GET /workspace/git/diff/file',
      { mode: 'rest' },
    );
  }

  async workspaceGitLog(
    limit?: number,
    skip?: number,
    range?: string,
    options?: DaemonGitLogOptions,
  ): Promise<DaemonGitLog> {
    const params = new URLSearchParams();
    if (limit != null) params.set('limit', String(limit));
    if (skip != null) params.set('skip', String(skip));
    if (range) params.set('range', range);
    if (options?.all) params.set('all', '1');
    if (options?.search) params.set('search', options.search);
    if (options?.excludeRefs?.length)
      params.set('exclude', options.excludeRefs.join(','));
    const qs = params.toString();
    return await this.jsonRequest<DaemonGitLog>(
      `/workspace/git/log${qs ? `?${qs}` : ''}`,
      'GET /workspace/git/log',
      { mode: 'rest' },
    );
  }

  async workspaceGitCommitDetail(sha: string): Promise<DaemonGitCommitDetail> {
    return await this.jsonRequest<DaemonGitCommitDetail>(
      `/workspace/git/log/commit?sha=${urlEncode(sha)}`,
      'GET /workspace/git/log/commit',
      { mode: 'rest' },
    );
  }

  async workspaceGitBranches(): Promise<DaemonGitBranchesResult> {
    return await this.jsonRequest<DaemonGitBranchesResult>(
      '/workspace/git/branches',
      'GET /workspace/git/branches',
      { mode: 'rest' },
    );
  }

  async workspaceGitCheckout(
    ref: string,
    opts?: { stash?: boolean; force?: boolean },
    // The stash/force flows chain several git commands server-side, each
    // with its own budget, so callers can outsize the client's default
    // fetch timeout instead of aborting mid-flow while the daemon runs on.
    //
    // 日本語
    // stash / force の処理はサーバー側で複数の git コマンドをそれぞれの予算で連続実行するので、
    // 呼び出し側はクライアントの既定の fetch タイムアウトより長い値を指定でき、デーモンがまだ処理中なのに
    // 途中で中断してしまうことを避けられる。
    timeoutMs?: number,
  ): Promise<DaemonGitCheckoutResult> {
    return await this.jsonRequest<DaemonGitCheckoutResult>(
      '/workspace/git/checkout',
      'POST /workspace/git/checkout',
      { method: 'POST', body: { ref, ...opts }, mode: 'rest', timeoutMs },
    );
  }

  async workspaceGitCreateBranch(
    name: string,
    startPoint?: string,
  ): Promise<DaemonGitCheckoutResult> {
    return await this.jsonRequest<DaemonGitCheckoutResult>(
      '/workspace/git/branch',
      'POST /workspace/git/branch',
      { method: 'POST', body: { name, startPoint }, mode: 'rest' },
    );
  }

  async workspaceGitPush(opts?: {
    setUpstream?: boolean;
    force?: boolean;
  }): Promise<DaemonGitPushResult> {
    return await this.jsonRequest<DaemonGitPushResult>(
      '/workspace/git/push',
      'POST /workspace/git/push',
      { method: 'POST', body: opts ?? {}, mode: 'rest' },
    );
  }

  async workspaceGitPull(
    opts?: {
      rebase?: boolean;
      fetchOnly?: boolean;
      stash?: boolean;
      force?: boolean;
    },
    // The stash/force flows chain several git commands server-side, each
    // with its own budget, so callers can outsize the client's default
    // fetch timeout instead of aborting mid-flow while the daemon runs on.
    //
    // 日本語
    // stash / force の処理はサーバー側で複数の git コマンドをそれぞれの予算で連続実行するので、
    // 呼び出し側はクライアントの既定の fetch タイムアウトより長い値を指定でき、デーモンがまだ処理中なのに
    // 途中で中断してしまうことを避けられる。
    timeoutMs?: number,
  ): Promise<DaemonGitPullResult> {
    return await this.jsonRequest<DaemonGitPullResult>(
      '/workspace/git/pull',
      'POST /workspace/git/pull',
      { method: 'POST', body: opts ?? {}, mode: 'rest', timeoutMs },
    );
  }

  async workspaceGitCommit(
    message: string,
    opts?: { all?: boolean },
  ): Promise<DaemonGitCommitResult> {
    return await this.jsonRequest<DaemonGitCommitResult>(
      '/workspace/git/commit',
      'POST /workspace/git/commit',
      { method: 'POST', body: { message, ...opts }, mode: 'rest' },
    );
  }

  async workspaceMcpTools(
    serverName: string,
  ): Promise<DaemonWorkspaceMcpToolsStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/mcp/${urlEncode(serverName)}/tools`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/mcp/:server/tools');
        }
        return (await res.json()) as DaemonWorkspaceMcpToolsStatus;
      },
    );
  }

  async workspaceMcpResources(
    serverName: string,
  ): Promise<DaemonWorkspaceMcpResourcesStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/mcp/${urlEncode(serverName)}/resources`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'GET /workspace/mcp/:server/resources',
          );
        }
        return (await res.json()) as DaemonWorkspaceMcpResourcesStatus;
      },
    );
  }

  async workspaceSkills(): Promise<DaemonWorkspaceSkillsStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/skills`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/skills');
        }
        return (await res.json()) as DaemonWorkspaceSkillsStatus;
      },
    );
  }

  workspaceConfigSkills(): Promise<DaemonWorkspaceSkillsStatus> {
    return this.jsonRequest('/workspace/config/skills', 'Skills config', {
      mode: 'rest',
    });
  }

  workspaceRuntimeSkills(): Promise<DaemonWorkspaceSkillsStatus> {
    return this.jsonRequest('/workspace/runtime/skills', 'Skills runtime', {
      mode: 'rest',
    });
  }

  async workspaceAcpPreheat(
    timeoutMs?: number,
  ): Promise<DaemonWorkspaceAcpPreheatResult> {
    const serverBudgetMs = timeoutMs ?? 5_000;
    const suffix =
      timeoutMs !== undefined
        ? `?timeoutMs=${encodeURIComponent(timeoutMs)}`
        : '';
    return await this.jsonRequest<DaemonWorkspaceAcpPreheatResult>(
      `/workspace/acp/preheat${suffix}`,
      'POST /workspace/acp/preheat',
      {
        method: 'POST',
        timeoutMs: serverBudgetMs + 2_000,
        mode: 'rest',
      },
    );
  }

  async workspaceAcpStatus(): Promise<DaemonWorkspaceAcpStatusResult> {
    return await this.jsonRequest<DaemonWorkspaceAcpStatusResult>(
      '/workspace/acp/status',
      'GET /workspace/acp/status',
      { mode: 'rest' },
    );
  }

  runtimeStopOptions(): Promise<DaemonRuntimeStopOptions> {
    return this.jsonRequest<DaemonRuntimeStopOptions>(
      '/workspaces/runtime-stop-options',
      'GET /workspaces/runtime-stop-options',
      { mode: 'rest' },
    );
  }

  async ensureWorkspaceRuntime(): Promise<DaemonWorkspaceRuntimeStatus> {
    return await this.jsonRequest<DaemonWorkspaceRuntimeStatus>(
      '/workspace/runtime/ensure',
      'POST /workspace/runtime/ensure',
      {
        method: 'POST',
        timeoutMs: WORKSPACE_RUNTIME_ENSURE_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  async workspaceRuntimeStatus(): Promise<DaemonWorkspaceRuntimeStatus> {
    return await this.jsonRequest<DaemonWorkspaceRuntimeStatus>(
      '/workspace/runtime/status',
      'GET /workspace/runtime/status',
      { mode: 'rest' },
    );
  }

  async workspaceProviders(): Promise<DaemonWorkspaceProvidersStatus> {
    return await this.requestWorkspaceProviders(
      '/workspace/providers',
      'GET /workspace/providers',
    );
  }

  /**
   * @internal
   * Idempotent workspace-providers GET deduped per resolved URL while a
   * request is pending. Concurrent callers of the same resource share one
   * request and observe the same value (or the same rejection); a caller
   * arriving after the shared promise settles always triggers a fresh
   * fetch, while a caller arriving while one is pending shares that read
   * (a reload racing an in-flight request is not authoritative). Dedup is
   * skipped entirely when the fetch timeout is disabled, because a
   * consumer-supplied fetch that never settles would otherwise pin the
   * URL to a dead promise for this client's lifetime.
   *
   * 日本語
   * 冪等な workspace-providers の GET を、リクエスト保留中は解決済み URL ごとに重複排除する。
   * 同じリソースを同時に呼んだ呼び出し側は 1 つのリクエストを共有し、同じ値（または同じ reject）を受け取る。
   * 共有 Promise の確定後に来た呼び出しは必ず新しく取得し、保留中に来た呼び出しはその読み取りを共有する
   * （実行中リクエストと競合したリロードの結果は最新を保証しない）。fetch のタイムアウトが無効なときは
   * 重複排除を丸ごと行わない。利用者が差し替えた fetch が永遠に確定しないと、その URL がこのクライアントの
   * 寿命の間ずっと死んだ Promise に固定されてしまうため。
   */
  requestWorkspaceProviders(
    path: string,
    label: string,
  ): Promise<DaemonWorkspaceProvidersStatus> {
    const url = `${this.baseUrl}${path}`;
    const pending = this.workspaceProvidersInFlight.get(url);
    if (pending) return pending;
    const request = this.fetchWithTimeout(
      url,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, label);
        }
        return (await res.json()) as DaemonWorkspaceProvidersStatus;
      },
    );
    // `fetchTimeoutMs: 0` (or Infinity) is the documented "no request
    // deadline" sentinel: with no bound on the request, an entry whose
    // promise never settles could never be reclaimed, so fall back to one
    // request per caller.
    //
    // 日本語
    // `fetchTimeoutMs: 0`（または Infinity）は文書化された「リクエスト期限なし」の値。リクエストに上限が無いと、
    // Promise が確定しないエントリを二度と回収できないので、呼び出しごとに 1 リクエストに戻す。
    if (!this.fetchTimeoutMs) return request;
    this.workspaceProvidersInFlight.set(url, request);
    // Drop the entry on settle (single microtask, both outcomes) so a
    // settled request never poisons or delays the next caller. The cleanup
    // handler swallows the rejection for this chain only — every real
    // caller still observes it.
    //
    // 日本語
    // 確定したら（成功・失敗とも 1 マイクロタスクで）エントリを消し、確定済みのリクエストが次の呼び出しを
    // 汚染したり遅らせたりしないようにする。後始末ハンドラはこのチェーン上でだけ reject を握りつぶす —
    // 実際の呼び出し側はすべて reject を受け取る。
    const forget = () => {
      if (this.workspaceProvidersInFlight.get(url) === request) {
        this.workspaceProvidersInFlight.delete(url);
      }
    };
    // Safety net for a transport that ignores the abort signal: the armed
    // timeout aborts the fetch but cannot force the promise to settle, so
    // drop a still-pending entry once the deadline has clearly passed
    // instead of letting a dead request shadow later callers. Identity-
    // guarded and never aborts anything on its own.
    //
    // 日本語
    // 中断シグナルを無視するトランスポートへの安全策: 設定したタイムアウトは fetch を中断するが、
    // Promise を強制的に確定させることはできない。そこで期限を明らかに過ぎたら保留中のエントリを消し、
    // 死んだリクエストが後続の呼び出しを覆い隠さないようにする。ID（同一オブジェクトか）を確認したうえで消し、
    // それ自体は何も中断しない。
    const watchdog = setTimeout(forget, this.fetchTimeoutMs + 1_000);
    if (typeof watchdog === 'object' && watchdog && 'unref' in watchdog) {
      (watchdog as { unref: () => void }).unref();
    }
    request.then(
      () => {
        clearTimeout(watchdog);
        forget();
      },
      () => {
        clearTimeout(watchdog);
        forget();
      },
    );
    return request;
  }

  async workspaceHooks(): Promise<DaemonWorkspaceHooksStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/hooks`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'GET /workspace/hooks');
        return (await res.json()) as DaemonWorkspaceHooksStatus;
      },
    );
  }

  async approveWorkspaceHooks(
    decision: 'approve' | 'reject',
    hash?: string,
  ): Promise<{ decision: 'approve' | 'reject'; reloaded: boolean }> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/hooks/approve`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(
          hash === undefined ? { decision } : { decision, hash },
        ),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/hooks/approve');
        }
        return (await res.json()) as {
          decision: 'approve' | 'reject';
          reloaded: boolean;
        };
      },
    );
  }

  async sessionHooks(sessionId: string): Promise<DaemonSessionHooksStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/hooks`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok)
          throw await this.failOnError(res, 'GET /session/:id/hooks');
        return (await res.json()) as DaemonSessionHooksStatus;
      },
    );
  }

  async sessionResources(
    sessionId: string,
    clientId?: string,
  ): Promise<DaemonSessionResourcesStatus> {
    return await this.jsonRequest<DaemonSessionResourcesStatus>(
      `/session/${urlEncode(sessionId)}/resources`,
      'GET /session/:id/resources',
      { clientId, mode: 'rest' },
    );
  }

  async prepareManagedPackage(
    request: ManagedPackagePreparationRequest,
    options?: { clientId?: string; signal?: AbortSignal },
  ): Promise<ManagedPackagePreparation> {
    return this.jsonRequest(
      '/workspace/extensions/managed-packages/prepare',
      'Prepare Managed extension package',
      {
        method: 'POST',
        body: request,
        clientId: options?.clientId,
        signal: options?.signal,
        timeoutMs: 10 * 60_000,
        mode: 'rest',
      },
    );
  }

  async readPreparedManagedPackage(
    archiveUrl: string,
    signal?: AbortSignal,
  ): Promise<Blob> {
    if (
      !/^\/workspace\/extensions\/managed-packages\/[0-9a-f-]{36}\/archive$/.test(
        archiveUrl,
      )
    )
      throw new Error('Invalid Managed package preparation reference');
    return this.fetchWithTimeout(
      `${this.baseUrl}${archiveUrl}`,
      { method: 'GET', headers: this.headers({}), signal },
      async (response) => {
        if (!response.ok)
          throw await this.failOnError(
            response,
            'Read prepared Managed package',
          );
        const limit = 100 * 1024 * 1024;
        const reader = response.body?.getReader();
        if (!reader) throw new Error('Managed package stream is missing');
        const chunks: Array<Uint8Array<ArrayBuffer>> = [];
        let length = 0;
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            length += value.length;
            if (length > limit)
              throw new Error('Managed package exceeds 100 MiB');
            chunks.push(new Uint8Array(value));
          }
        } finally {
          await reader.cancel();
        }
        return new Blob(chunks, { type: 'application/octet-stream' });
      },
      undefined,
      'rest',
    );
  }

  async workspaceExtensions(): Promise<DaemonWorkspaceExtensionsStatus> {
    return await this.jsonRequest<DaemonWorkspaceExtensionsStatus>(
      '/workspace/extensions',
      'GET /workspace/extensions',
      { mode: 'rest' },
    );
  }

  async workspaceExtensionSummaries(): Promise<DaemonWorkspaceExtensionSummaries> {
    return await this.jsonRequest<DaemonWorkspaceExtensionSummaries>(
      '/workspace/extensions/summary',
      'GET /workspace/extensions/summary',
      { mode: 'rest' },
    );
  }

  async workspaceExtensionDetails(name: string): Promise<DaemonExtensionEntry> {
    return await this.jsonRequest<DaemonExtensionEntry>(
      `/workspace/extensions/${urlEncode(name)}/details`,
      'GET /workspace/extensions/:name/details',
      { mode: 'rest' },
    );
  }

  async installExtension(
    params: ExtensionInstallRequest,
    clientId?: string,
  ): Promise<ExtensionInstallResponse> {
    return await this.jsonRequest<ExtensionInstallResponse>(
      '/workspace/extensions/install',
      'POST /workspace/extensions/install',
      { method: 'POST', body: params, clientId, mode: 'rest' },
    );
  }

  async installExtensionArchive(
    params: ExtensionArchiveInstallRequest,
    clientId?: string,
  ): Promise<ExtensionInstallResponse> {
    const query = new URLSearchParams({
      filename: params.filename,
      consent: String(params.consent === true),
    });
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/extensions/install-archive?${query}`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/octet-stream' },
          clientId,
        ),
        body: params.archive,
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'POST /workspace/extensions/install-archive',
          );
        }
        return (await res.json()) as ExtensionInstallResponse;
      },
      EXTENSION_ARCHIVE_UPLOAD_TIMEOUT_MS,
      'rest',
    );
  }

  async extensionOperationStatus(
    operationId: string,
  ): Promise<ExtensionOperationStatus> {
    return await this.jsonRequest<ExtensionOperationStatus>(
      `/workspace/extensions/operations/${urlEncode(operationId)}`,
      'GET /workspace/extensions/operations/:operationId',
      { mode: 'rest' },
    );
  }

  async activeExtensionOperations(): Promise<ExtensionActiveOperations> {
    return await this.jsonRequest<ExtensionActiveOperations>(
      '/workspace/extensions/operations',
      'GET /workspace/extensions/operations',
      { mode: 'rest' },
    );
  }

  async respondToExtensionInteraction(
    operationId: string,
    interactionId: string,
    response: ExtensionInteractionResponse,
    clientId?: string,
  ): Promise<ExtensionInteractionResponseResult> {
    return await this.jsonRequest<ExtensionInteractionResponseResult>(
      `/workspace/extensions/operations/${urlEncode(operationId)}/interactions/${urlEncode(interactionId)}`,
      'POST /workspace/extensions/operations/:operationId/interactions/:interactionId',
      { method: 'POST', body: response, clientId, mode: 'rest' },
    );
  }

  async checkExtensionUpdates(
    clientId?: string,
  ): Promise<ExtensionUpdateCheckResponse> {
    return await this.jsonRequest<ExtensionUpdateCheckResponse>(
      '/workspace/extensions/check-updates',
      'POST /workspace/extensions/check-updates',
      { method: 'POST', body: {}, clientId, mode: 'rest' },
    );
  }

  async refreshExtensions(
    clientId?: string,
    options?: { sessionIds?: string[] },
  ): Promise<ExtensionRefreshResponse> {
    if (options?.sessionIds !== undefined) {
      await this.requireCapability('workspace_session_refresh');
    }
    return await this.jsonRequest<ExtensionRefreshResponse>(
      '/workspace/extensions/refresh',
      'POST /workspace/extensions/refresh',
      { method: 'POST', body: options ?? {}, clientId, mode: 'rest' },
    );
  }

  async enableExtension(
    name: string,
    params: ExtensionScopeRequest,
    clientId?: string,
  ): Promise<ExtensionMutationResponse> {
    return await this.jsonRequest<ExtensionMutationResponse>(
      `/workspace/extensions/${urlEncode(name)}/enable`,
      'POST /workspace/extensions/:name/enable',
      { method: 'POST', body: params, clientId, mode: 'rest' },
    );
  }

  async disableExtension(
    name: string,
    params: ExtensionScopeRequest,
    clientId?: string,
  ): Promise<ExtensionMutationResponse> {
    return await this.jsonRequest<ExtensionMutationResponse>(
      `/workspace/extensions/${urlEncode(name)}/disable`,
      'POST /workspace/extensions/:name/disable',
      { method: 'POST', body: params, clientId, mode: 'rest' },
    );
  }

  async updateExtension(
    name: string,
    clientId?: string,
  ): Promise<ExtensionMutationResponse> {
    return await this.jsonRequest<ExtensionMutationResponse>(
      `/workspace/extensions/${urlEncode(name)}/update`,
      'POST /workspace/extensions/:name/update',
      { method: 'POST', body: {}, clientId, mode: 'rest' },
    );
  }

  async uninstallExtension(
    name: string,
    clientId?: string,
  ): Promise<ExtensionMutationResponse> {
    return await this.jsonRequest<ExtensionMutationResponse>(
      `/workspace/extensions/${urlEncode(name)}`,
      'DELETE /workspace/extensions/:name',
      { method: 'DELETE', clientId, mode: 'rest' },
    );
  }

  async extensionCatalog(): Promise<ExtensionCatalog> {
    return await this.jsonRequest<ExtensionCatalog>(
      '/extensions',
      'GET /extensions',
      { mode: 'rest' },
    );
  }

  async installUserExtension(
    params: ExtensionManagementInstallRequest,
    clientId?: string,
  ): Promise<ExtensionInstallResponse> {
    return await this.jsonRequest<ExtensionInstallResponse>(
      '/extensions/install',
      'POST /extensions/install',
      { method: 'POST', body: params, clientId, mode: 'rest' },
    );
  }

  async checkUserExtensionUpdates(
    clientId?: string,
  ): Promise<ExtensionInstallResponse> {
    return await this.jsonRequest<ExtensionInstallResponse>(
      '/extensions/check-updates',
      'POST /extensions/check-updates',
      { method: 'POST', body: {}, clientId, mode: 'rest' },
    );
  }

  async updateUserExtension(
    extensionId: string,
    clientId?: string,
  ): Promise<ExtensionMutationResponse> {
    return await this.jsonRequest<ExtensionMutationResponse>(
      `/extensions/${urlEncode(extensionId)}/update`,
      'POST /extensions/:extensionId/update',
      { method: 'POST', body: {}, clientId, mode: 'rest' },
    );
  }

  async uninstallUserExtension(
    extensionId: string,
    clientId?: string,
  ): Promise<ExtensionMutationResponse | undefined> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/extensions/${urlEncode(extensionId)}`,
      {
        method: 'DELETE',
        headers: this.headers({}, clientId),
      },
      async (res) => {
        if (res.status === 204) {
          await res.body?.cancel().catch(() => undefined);
          return undefined;
        }
        if (!res.ok) {
          throw await this.failOnError(res, 'DELETE /extensions/:extensionId');
        }
        return (await res.json()) as ExtensionMutationResponse;
      },
      undefined,
      'rest',
    );
  }

  async setExtensionDefaultActivation(
    extensionId: string,
    state: ExtensionActivationState,
    clientId?: string,
  ): Promise<ExtensionMutationResponse> {
    return await this.jsonRequest<ExtensionMutationResponse>(
      `/extensions/${urlEncode(extensionId)}/activation`,
      'PUT /extensions/:extensionId/activation',
      { method: 'PUT', body: { state }, clientId, mode: 'rest' },
    );
  }

  async setExtensionDefaultActivations(
    extensionNames: readonly string[],
    state: ExtensionActivationState,
    clientId?: string,
  ): Promise<ExtensionMutationResponse> {
    return await this.jsonRequest<ExtensionMutationResponse>(
      '/extensions/activation',
      'PUT /extensions/activation',
      {
        method: 'PUT',
        body: { extensionNames: [...extensionNames], state },
        clientId,
        mode: 'rest',
      },
    );
  }

  async extensionOperation(
    operationId: string,
    signal?: AbortSignal,
  ): Promise<ExtensionOperationStatus> {
    return await this.jsonRequest<ExtensionOperationStatus>(
      `/extensions/operations/${urlEncode(operationId)}`,
      'GET /extensions/operations/:operationId',
      signal ? { signal, mode: 'rest' } : { mode: 'rest' },
    );
  }

  async waitForExtensionOperation(
    handle: ExtensionInstallResponse,
    options: {
      pollIntervalMs?: number;
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<ExtensionOperationStatus> {
    const pollIntervalMs = options.pollIntervalMs ?? 1_000;
    const timeoutMs = options.timeoutMs ?? 10 * 60_000;
    const hasDeadline = timeoutMs !== Number.POSITIVE_INFINITY;
    const deadline = Date.now() + timeoutMs;
    const timeoutError = () =>
      new Error(
        `Timed out waiting for extension operation ${handle.operationId}. The server operation was not cancelled.`,
      );
    for (;;) {
      options.signal?.throwIfAborted();
      const pollBudgetMs = deadline - Date.now();
      if (pollBudgetMs <= 0 || Number.isNaN(pollBudgetMs)) {
        throw timeoutError();
      }
      let operation: ExtensionOperationStatus;
      if (!hasDeadline) {
        operation = await this.extensionOperation(
          handle.operationId,
          options.signal,
        );
      } else {
        const deadlineController = new AbortController();
        const pollSignal = options.signal
          ? composeAbortSignals([options.signal, deadlineController.signal])
          : deadlineController.signal;
        let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
        const deadlinePromise = new Promise<never>((_, reject) => {
          const expire = () => {
            const error = timeoutError();
            reject(error);
            deadlineController.abort(error);
          };
          const schedule = () => {
            const remainingMs = deadline - Date.now();
            if (remainingMs <= 0) {
              expire();
              return;
            }
            deadlineTimer = setTimeout(
              () => {
                if (Date.now() >= deadline) {
                  expire();
                } else {
                  schedule();
                }
              },
              Math.min(remainingMs, MAX_TIMER_DELAY_MS),
            );
          };
          schedule();
        });
        try {
          operation = await Promise.race([
            this.extensionOperation(handle.operationId, pollSignal),
            deadlinePromise,
          ]);
        } finally {
          if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
          deadlineController.abort();
        }
      }
      if (operation.status !== 'queued' && operation.status !== 'running') {
        return operation;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw timeoutError();
      }
      await new Promise<void>((resolve, reject) => {
        const finish = () => {
          options.signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const timer = setTimeout(
          finish,
          Math.min(pollIntervalMs, remainingMs, MAX_TIMER_DELAY_MS),
        );
        const onAbort = () => {
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', onAbort);
          reject(
            options.signal?.reason ?? new DOMException('Aborted', 'AbortError'),
          );
        };
        options.signal?.addEventListener('abort', onAbort, { once: true });
        if (options.signal?.aborted) onAbort();
      });
    }
  }

  // -- Workspace files (workspace files) ------------------------------- （ワークスペースのファイル操作）

  async readWorkspaceFile(
    filePath: string,
    opts: {
      maxBytes?: number;
      line?: number;
      limit?: number;
      cursor?: string;
    } = {},
    clientId?: string,
  ): Promise<DaemonWorkspaceFile> {
    const query = new URLSearchParams({ path: filePath });
    if (opts.maxBytes !== undefined) {
      query.set('maxBytes', String(opts.maxBytes));
    }
    if (opts.line !== undefined) {
      query.set('line', String(opts.line));
    }
    if (opts.limit !== undefined) {
      query.set('limit', String(opts.limit));
    }
    if (opts.cursor !== undefined) {
      query.set('cursor', opts.cursor);
    }
    return await this.fetchWithTimeout(
      `${this.baseUrl}/file?${query.toString()}`,
      { headers: this.headers({}, clientId) },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'GET /file');
        return (await res.json()) as DaemonWorkspaceFile;
      },
    );
  }

  async readWorkspaceFileBytes(
    filePath: string,
    opts: { offset?: number; maxBytes?: number } = {},
    clientId?: string,
  ): Promise<DaemonWorkspaceFileBytes> {
    const query = new URLSearchParams({ path: filePath });
    if (opts.offset !== undefined) {
      query.set('offset', String(opts.offset));
    }
    if (opts.maxBytes !== undefined) {
      query.set('maxBytes', String(opts.maxBytes));
    }
    return await this.fetchWithTimeout(
      `${this.baseUrl}/file/bytes?${query.toString()}`,
      { headers: this.headers({}, clientId) },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'GET /file/bytes');
        return (await res.json()) as DaemonWorkspaceFileBytes;
      },
    );
  }

  async fileStat(filePath: string): Promise<unknown> {
    const query = new URLSearchParams({ path: filePath });
    return await this.fetchWithTimeout(
      `${this.baseUrl}/stat?${query.toString()}`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'GET /stat');
        return (await res.json()) as unknown;
      },
    );
  }

  async dirList(dirPath: string): Promise<unknown> {
    const query = new URLSearchParams({ path: dirPath });
    return await this.fetchWithTimeout(
      `${this.baseUrl}/list?${query.toString()}`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'GET /list');
        return (await res.json()) as unknown;
      },
    );
  }

  /**
   * Directory-name suggestions for an absolute path prefix, for flows that
   * pick a path outside any registered workspace (e.g. "Add workspace").
   *
   * 日本語
   * 絶対パスの接頭辞に対するディレクトリ名の候補。登録済みワークスペースの外にあるパスを選ぶ操作
   * （例: 「ワークスペースを追加」）向け。
   */
  async workspacePathSuggestions(prefix: string): Promise<unknown> {
    const query = new URLSearchParams({ prefix });
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace-path-suggestions?${query.toString()}`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace-path-suggestions');
        }
        return (await res.json()) as unknown;
      },
    );
  }

  async workspaceDirectoryPicker(): Promise<unknown> {
    return await this.jsonRequest<unknown>(
      '/workspace-directory-picker',
      'POST /workspace-directory-picker',
      {
        method: 'POST',
        body: {},
        timeoutMs: 310_000,
        mode: 'rest',
      },
    );
  }

  async glob(pattern: string): Promise<unknown> {
    const query = new URLSearchParams({ pattern });
    return await this.fetchWithTimeout(
      `${this.baseUrl}/glob?${query.toString()}`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'GET /glob');
        return (await res.json()) as unknown;
      },
    );
  }

  async writeWorkspaceFile(
    req: DaemonWorkspaceFileWriteRequest,
    clientId?: string,
  ): Promise<DaemonWorkspaceFileWriteResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/file/write`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(req),
      },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'POST /file/write');
        return (await res.json()) as DaemonWorkspaceFileWriteResult;
      },
    );
  }

  async editWorkspaceFile(
    req: DaemonWorkspaceFileEditRequest,
    clientId?: string,
  ): Promise<DaemonWorkspaceFileEditResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/file/edit`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(req),
      },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'POST /file/edit');
        return (await res.json()) as DaemonWorkspaceFileEditResult;
      },
    );
  }

  /**
   * Upload binary bytes to the workspace. Shared raw-POST core used by both
   * the legacy-primary `uploadWorkspaceFile` and the workspace-qualified
   * variant, parameterized by URL path + route label. Keeps auth headers,
   * timeout/abort composition, progress transport, and `DaemonHttpError`
   * construction in one place.
   *
   * Uses `XMLHttpRequest` when `req.onProgress` is provided (`fetch` exposes
   * no upload progress); plain `fetch` otherwise. Progress is browser-only:
   * requesting it where `XMLHttpRequest` is unavailable fails before sending.
   *
   * 日本語
   * バイナリをワークスペースにアップロードする。旧来の主ワークスペース向け `uploadWorkspaceFile` と
   * ワークスペース指定版の両方が使う、生の POST の共通処理で、URL パスとルート名を引数で受け取る。
   * 認証ヘッダー、タイムアウト / 中断の合成、進捗通知の通信手段、`DaemonHttpError` の生成を 1 か所にまとめる。
   *
   * `req.onProgress` が渡されたら `XMLHttpRequest` を使い（`fetch` はアップロードの進捗を取れない）、
   * そうでなければ素の `fetch` を使う。進捗はブラウザ専用: `XMLHttpRequest` が無い環境で要求すると
   * 送信前に失敗する。
   *
   * @internal
   */
  async uploadFileToPath(
    uploadPath: string,
    label: string,
    req: DaemonWorkspaceFileUploadRequest,
    clientId?: string,
  ): Promise<DaemonWorkspaceFileUploadResult> {
    const query = new URLSearchParams({ path: req.path });
    return this.binaryPost(
      `${uploadPath}?${query.toString()}`,
      label,
      req,
      (body) => {
        if (!body || typeof body !== 'object' || !('path' in body)) {
          throw new Error(`${label}: invalid upload response body`);
        }
        return body as DaemonWorkspaceFileUploadResult;
      },
      clientId,
    );
  }

  private async binaryPost<T>(
    uploadPath: string,
    label: string,
    req: Omit<DaemonWorkspaceFileUploadRequest, 'path'>,
    parse: (body: unknown) => T,
    clientId?: string,
  ): Promise<T> {
    const url = `${this.baseUrl}${uploadPath}`;
    const headers = this.headers(
      { 'Content-Type': 'application/octet-stream' },
      clientId,
    );
    if (req.onProgress) {
      return await this.uploadWithProgress(url, label, req, headers, parse);
    }
    return await this.fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers,
        body: req.data as BodyInit,
        ...(req.signal ? { signal: req.signal } : {}),
      },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, label);
        const text = await res.text();
        let body: unknown;
        try {
          body = text ? JSON.parse(text) : undefined;
        } catch {
          body = text;
        }
        // Match the XHR path's parse-then-shape-check so the two transports
        // fail identically on malformed 2xx bodies.
        // XHR 側の「パースしてから形を確認」と同じ処理にして、2xx なのに本体が壊れている場合に
        // 2 つの通信手段が同じように失敗するようにする。
        return parse(body);
      },
      req.timeoutMs,
      'rest',
    );
  }

  private async uploadWithProgress<T>(
    url: string,
    label: string,
    req: Omit<DaemonWorkspaceFileUploadRequest, 'path'>,
    headers: Record<string, string>,
    parse: (body: unknown) => T,
  ): Promise<T> {
    if (typeof XMLHttpRequest === 'undefined') {
      throw new Error(
        `${label}: upload progress requires XMLHttpRequest (browser only)`,
      );
    }
    let effectiveTimeoutMs = this.fetchTimeoutMs;
    if (
      req.timeoutMs !== undefined &&
      Number.isFinite(req.timeoutMs) &&
      req.timeoutMs >= 0
    ) {
      effectiveTimeoutMs = req.timeoutMs;
    }
    const onProgress = req.onProgress;
    return await new Promise<T>((resolve, reject) => {
      if (req.signal?.aborted) {
        reject(
          req.signal.reason ??
            new DOMException('The operation was aborted.', 'AbortError'),
        );
        return;
      }
      const xhr = new XMLHttpRequest();
      let abortListener: (() => void) | undefined;
      // Detach the abort listener once the request settles so a long-lived
      // signal does not retain a reference to this XHR after completion.
      // リクエストが確定したら中断リスナーを外し、長寿命のシグナルが完了後もこの XHR への参照を
      // 保持し続けないようにする。
      const cleanup = () => {
        if (abortListener && req.signal) {
          req.signal.removeEventListener('abort', abortListener);
        }
      };
      xhr.open('POST', url);
      for (const [name, value] of Object.entries(headers)) {
        xhr.setRequestHeader(name, value);
      }
      if (effectiveTimeoutMs > 0) xhr.timeout = effectiveTimeoutMs;
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && onProgress) {
          onProgress({ loaded: event.loaded, total: event.total });
        }
      };
      xhr.onload = () => {
        cleanup();
        let body: unknown;
        try {
          body = xhr.responseText ? JSON.parse(xhr.responseText) : undefined;
        } catch {
          body = xhr.responseText;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          // Validate successful bodies consistently with fetch.
          // 成功時の本体を fetch 側と同じ基準で検証する。
          try {
            resolve(parse(body));
          } catch (error) {
            reject(error);
          }
          return;
        }
        const detail =
          body && typeof body === 'object' && 'error' in body
            ? String((body as { error: unknown }).error)
            : `HTTP ${xhr.status}`;
        reject(new DaemonHttpError(xhr.status, body, `${label}: ${detail}`));
      };
      xhr.onerror = () => {
        cleanup();
        reject(new Error(`${label}: network request failed`));
      };
      xhr.ontimeout = () => {
        cleanup();
        reject(new DOMException('timeout', 'TimeoutError'));
      };
      xhr.onabort = () => {
        cleanup();
        reject(
          req.signal?.reason ??
            new DOMException('The operation was aborted.', 'AbortError'),
        );
      };
      if (req.signal) {
        abortListener = () => xhr.abort();
        req.signal.addEventListener('abort', abortListener, { once: true });
      }
      try {
        xhr.send(req.data as XMLHttpRequestBodyInit);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  async uploadWorkspaceFile(
    req: DaemonWorkspaceFileUploadRequest,
    clientId?: string,
  ): Promise<DaemonWorkspaceFileUploadResult> {
    return await this.uploadFileToPath(
      '/file/upload',
      'POST /file/upload',
      req,
      clientId,
    );
  }

  // -- Workspace memory (workspace memory/agents) ------------------------------ （ワークスペースのメモリ（QWEN.md 等）とエージェント）

  /**
   * Fetch the daemon's `QWEN.md` / `AGENTS.md` snapshot. Read-only;
   * pre-flight `caps.features.workspace_memory` before calling
   * against an unknown daemon. Returns `initialized: false` and an
   * empty `files` array when no memory files exist at the bound
   * workspace root or `~/.qwen`.
   *
   * v1 discovers files at the bound workspace ROOT only, plus the
   * user's global `~/.qwen` directory — it does NOT walk parent
   * directories or recurse into the workspace tree. The route's
   * companion helper `walkWorkspaceForMemory` keeps a guarded
   * upward-walk loop body for a future hierarchical mode but breaks
   * after iteration 1 in this release.
   *
   * `includeContent` also returns each file's text. It is the only way
   * to read the global file, which sits outside the bound workspace and
   * so is refused by `readWorkspaceFile`. Daemons that predate it ignore
   * the flag and return metadata only.
   *
   * 日本語
   * デーモンの `QWEN.md` / `AGENTS.md` のスナップショットを取得する。読み取り専用。未知のデーモンに対して
   * 呼ぶ前に `caps.features.workspace_memory` を確認すること。紐付いたワークスペースのルートにも
   * `~/.qwen` にもメモリファイルが無ければ、`initialized: false` と空の `files` 配列を返す。
   *
   * v1 が探すのは紐付いたワークスペースのルートと、ユーザーのグローバル `~/.qwen` ディレクトリだけ —
   * 親ディレクトリをたどったり、ワークスペース配下を再帰的に探したりはしない。ルートの補助関数
   * `walkWorkspaceForMemory` は将来の階層モード用に上方向へたどるループ本体を残しているが、
   * このリリースでは 1 回目で break する。
   *
   * `includeContent` を指定すると各ファイルの本文も返す。グローバルのファイルはワークスペースの外にあり
   * `readWorkspaceFile` では拒否されるので、これが唯一の読み取り手段。この機能より古いデーモンは
   * フラグを無視してメタデータだけを返す。
   */
  async workspaceMemory(options?: {
    includeContent?: boolean;
  }): Promise<DaemonWorkspaceMemoryStatus> {
    const query = options?.includeContent ? '?content=true' : '';
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/memory${query}`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/memory');
        }
        return (await res.json()) as DaemonWorkspaceMemoryStatus;
      },
    );
  }

  /**
   * Append to or replace `QWEN.md` at workspace or global scope.
   * The strict mutation gate accepts trusted-loopback callers without a token;
   * older daemons and non-trusted embeds can still return `token_required`.
   * When the daemon advertises `workspace_memory`, expect 200 with
   * `{ ok, filePath, bytesWritten, mode }`; older daemons without the
   * capability return 404.
   *
   * 日本語
   * ワークスペースまたはグローバルのスコープで `QWEN.md` に追記、または置き換える。
   * 厳格な変更系ゲート（strict mutation gate）は、信頼されたループバックからの呼び出しならトークン無しでも通すが、
   * 古いデーモンや信頼されていない埋め込み環境では `token_required` を返すことがある。
   * デーモンが `workspace_memory` を告知していれば `{ ok, filePath, bytesWritten, mode }` 付きの 200 を期待できる。
   * その機能が無い古いデーモンは 404 を返す。
   */
  async writeWorkspaceMemory(
    req: DaemonWriteMemoryRequest,
    clientId?: string,
  ): Promise<DaemonWriteMemoryResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/memory`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(req),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/memory');
        }
        return (await res.json()) as DaemonWriteMemoryResult;
      },
    );
  }

  /**
   * Queue a hidden managed-memory remember task for the daemon's bound
   * workspace. This does not require an existing session; callers should
   * poll `getWorkspaceMemoryRememberTask()` until the task is terminal.
   *
   * 日本語
   * デーモンに紐付いたワークスペースに対し、非表示の managed-memory「記憶（remember）」タスクを積む。
   * 既存のセッションは不要。呼び出し側はタスクが終了状態になるまで `getWorkspaceMemoryRememberTask()` を
   * ポーリングすること。
   */
  async rememberWorkspaceMemory(
    content: string,
    opts: DaemonWorkspaceMemoryRememberOptions = {},
  ): Promise<DaemonWorkspaceMemoryRememberTask> {
    if (opts.scope) {
      // An old daemon silently ignores `scope` and auto-routes the write;
      // pre-flight so the degradation is a loud capability error instead.
      // 古いデーモンは `scope` を黙って無視して書き込み先を自動で決めてしまうので、事前確認して
      // 「静かな劣化」ではなく、目に見える機能不足エラーにする。
      await this.requireCapability(
        opts.scope === 'project'
          ? 'workspace_memory_remember_project_scope'
          : 'workspace_memory_remember_user_scope',
      );
    }
    return await this.jsonRequest<DaemonWorkspaceMemoryRememberTask>(
      WORKSPACE_MEMORY_REMEMBER_PATH,
      `POST ${WORKSPACE_MEMORY_REMEMBER_PATH}`,
      {
        method: 'POST',
        body: {
          content,
          contextMode: opts.contextMode ?? 'workspace',
          ...(opts.scope ? { scope: opts.scope } : {}),
        },
        clientId: opts.clientId,
      },
    );
  }

  async getWorkspaceMemoryRememberTask(
    taskId: string,
    opts?: { clientId?: string },
  ): Promise<DaemonWorkspaceMemoryRememberTask> {
    return await this.jsonRequest(
      `${WORKSPACE_MEMORY_REMEMBER_PATH}/${urlEncode(taskId)}`,
      `GET ${WORKSPACE_MEMORY_REMEMBER_PATH}/:taskId`,
      { clientId: opts?.clientId },
    );
  }

  async forgetWorkspaceMemory(
    query: string,
    opts: DaemonWorkspaceMemoryForgetOptions = {},
  ): Promise<DaemonWorkspaceMemoryForgetTask> {
    if (opts.scope) {
      // Without the tag an old daemon runs an UNSCOPED forget that can
      // delete entries from both stores — pre-flight instead of degrading.
      // このタグが無い古いデーモンはスコープ指定なしの forget を実行し、両方のストアから項目を消しかねない —
      // 劣化させずに事前確認する。
      await this.requireCapability('workspace_memory_forget_scope');
    }
    return await this.jsonRequest<DaemonWorkspaceMemoryForgetTask>(
      WORKSPACE_MEMORY_FORGET_PATH,
      `POST ${WORKSPACE_MEMORY_FORGET_PATH}`,
      {
        method: 'POST',
        body: {
          query,
          ...(opts.scope ? { scope: opts.scope } : {}),
        },
        clientId: opts.clientId,
      },
    );
  }

  async getWorkspaceMemoryForgetTask(
    taskId: string,
    opts?: { clientId?: string },
  ): Promise<DaemonWorkspaceMemoryForgetTask> {
    return await this.jsonRequest(
      `${WORKSPACE_MEMORY_FORGET_PATH}/${urlEncode(taskId)}`,
      `GET ${WORKSPACE_MEMORY_FORGET_PATH}/:taskId`,
      { clientId: opts?.clientId },
    );
  }

  async dreamWorkspaceMemory(
    opts: DaemonWorkspaceMemoryDreamOptions = {},
  ): Promise<DaemonWorkspaceMemoryDreamTask> {
    return await this.jsonRequest<DaemonWorkspaceMemoryDreamTask>(
      WORKSPACE_MEMORY_DREAM_PATH,
      `POST ${WORKSPACE_MEMORY_DREAM_PATH}`,
      {
        method: 'POST',
        body: {},
        clientId: opts.clientId,
      },
    );
  }

  async getWorkspaceMemoryDreamTask(
    taskId: string,
    opts?: { clientId?: string },
  ): Promise<DaemonWorkspaceMemoryDreamTask> {
    return await this.jsonRequest(
      `${WORKSPACE_MEMORY_DREAM_PATH}/${urlEncode(taskId)}`,
      `GET ${WORKSPACE_MEMORY_DREAM_PATH}/:taskId`,
      { clientId: opts?.clientId },
    );
  }

  // -- Workspace agents (workspace memory/agents) ------------------------------ （ワークスペースのエージェント（サブエージェント定義））

  async listWorkspaceAgents(): Promise<DaemonWorkspaceAgentsStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/agents`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/agents');
        }
        return (await res.json()) as DaemonWorkspaceAgentsStatus;
      },
    );
  }

  /**
   * Create a project- or user-level subagent. 409 `agent_already_exists`
   * when a same-name agent is already registered at the chosen level;
   * 422 `invalid_config` for validation failures.
   *
   * 日本語
   * プロジェクトレベルまたはユーザーレベルのサブエージェント（subagent）を作成する。選んだレベルに
   * 同名のエージェントが既に登録されていれば 409 `agent_already_exists`、検証エラーなら 422 `invalid_config`。
   */
  async createWorkspaceAgent(
    req: DaemonCreateAgentRequest,
    clientId?: string,
  ): Promise<DaemonAgentMutationResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/agents`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(req),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/agents');
        }
        return (await res.json()) as DaemonAgentMutationResult;
      },
    );
  }

  async generateWorkspaceAgent(
    description: string,
    clientId?: string,
  ): Promise<DaemonGeneratedAgentContent> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/agents/generate`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({ description }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/agents/generate');
        }
        return (await res.json()) as DaemonGeneratedAgentContent;
      },
      MCP_RESTART_DEFAULT_TIMEOUT_MS,
    );
  }

  private async *generateContentEvents<T extends { type: string }>(
    path: string,
    label: string,
    body: Record<string, string>,
    opts: { signal?: AbortSignal; clientId?: string } | undefined,
    parse: (value: unknown) => T | undefined,
    requireTerminal: boolean,
  ): AsyncGenerator<T> {
    const res = await this.transport.fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: this.headers(
        {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        opts?.clientId,
      ),
      body: JSON.stringify(body),
      signal: opts?.signal,
    });
    if (!res.ok) throw await this.failOnError(res, label);
    if (!res.body) throw new Error('Generation response body is missing');
    let sawTerminal = false;
    for await (const event of parseSseStream(res.body, opts?.signal)) {
      const generationEvent = parse(event);
      if (!generationEvent) continue;
      sawTerminal =
        generationEvent.type === 'done' || generationEvent.type === 'error';
      yield generationEvent;
      if (requireTerminal && sawTerminal) return;
    }
    if (requireTerminal && !opts?.signal?.aborted && !sawTerminal) {
      throw new Error('Stream ended without terminal event');
    }
  }

  async *generateWorkspaceContent(
    prompt: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): AsyncGenerator<DaemonWorkspaceGenerationEvent> {
    yield* this.generateContentEvents(
      '/workspace/generate',
      'POST /workspace/generate',
      { prompt },
      opts,
      parseSessionGenerationEvent,
      true,
    );
  }

  async getWorkspaceAgent(
    agentType: string,
    opts: { scope?: 'workspace' | 'global' } = {},
  ): Promise<DaemonWorkspaceAgentDetail> {
    const url = opts.scope
      ? `${this.baseUrl}/workspace/agents/${urlEncode(agentType)}?scope=${urlEncode(opts.scope)}`
      : `${this.baseUrl}/workspace/agents/${urlEncode(agentType)}`;
    return await this.fetchWithTimeout(
      url,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/agents/:agentType');
        }
        return (await res.json()) as DaemonWorkspaceAgentDetail;
      },
    );
  }

  /**
   * Update a project- or user-level subagent definition. Built-in /
   * extension / session-level agents are read-only and return 403
   * `agent_readonly`; missing agents return 404 `agent_not_found`.
   *
   * Optional `scope` mirrors the delete helper: when a project agent
   * shadows a user-level agent of the same name, pass
   * `{ scope: 'global' }` to update the user-level definition
   * specifically. Without the scope the daemon resolves through the
   * default precedence (project > user) and updates the project entry.
   *
   * 日本語
   * プロジェクトレベルまたはユーザーレベルのサブエージェント定義を更新する。組み込み / 拡張機能 /
   * セッションレベルのエージェントは読み取り専用で 403 `agent_readonly`、存在しなければ 404 `agent_not_found`。
   *
   * 任意の `scope` は削除ヘルパーと同じ扱い: プロジェクトのエージェントが同名のユーザーレベルの
   * エージェントを覆い隠している場合、`{ scope: 'global' }` を渡すとユーザーレベルの定義を明示的に更新できる。
   * scope が無ければデーモンは既定の優先順位（プロジェクト > ユーザー）で解決し、プロジェクトの方を更新する。
   */
  async updateWorkspaceAgent(
    agentType: string,
    req: DaemonUpdateAgentRequest,
    opts: { scope?: 'workspace' | 'global' } = {},
    clientId?: string,
  ): Promise<DaemonAgentMutationResult> {
    const url = opts.scope
      ? `${this.baseUrl}/workspace/agents/${urlEncode(agentType)}?scope=${urlEncode(opts.scope)}`
      : `${this.baseUrl}/workspace/agents/${urlEncode(agentType)}`;
    return await this.fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(req),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'POST /workspace/agents/:agentType',
          );
        }
        return (await res.json()) as DaemonAgentMutationResult;
      },
    );
  }

  /**
   * Delete a project- or user-level subagent definition. Optional
   * `scope` query narrows deletion to one level when the same name
   * exists at both. Idempotent for SDK callers — both 204 (deleted)
   * and 404 (already gone) resolve successfully.
   *
   * 日本語
   * プロジェクトレベルまたはユーザーレベルのサブエージェント定義を削除する。同じ名前が両方のレベルに
   * ある場合、任意の `scope` クエリで削除対象を一方に絞れる。SDK の呼び出し側から見て冪等 —
   * 204（削除した）と 404（既に無い）のどちらも成功として resolve する。
   */
  async deleteWorkspaceAgent(
    agentType: string,
    opts: { scope?: 'workspace' | 'global' } = {},
    clientId?: string,
  ): Promise<void> {
    const url = opts.scope
      ? `${this.baseUrl}/workspace/agents/${urlEncode(agentType)}?scope=${urlEncode(opts.scope)}`
      : `${this.baseUrl}/workspace/agents/${urlEncode(agentType)}`;
    return await this.fetchWithTimeout(
      url,
      {
        method: 'DELETE',
        headers: this.headers({}, clientId),
      },
      async (res) => {
        if (res.status === 204) {
          try {
            await res.body?.cancel();
          } catch {
            /* body already consumed or no body （本体は消費済みか、本体が無い） */
          }
          return;
        }
        // Treat as idempotent ONLY when the daemon explicitly says
        // `agent_not_found`. A bare 404 (e.g. an HTTP proxy returning
        // a generic page, an older daemon that doesn't know the
        // route, a misrouted load balancer) would otherwise be
        // silently swallowed and the SDK caller would believe the
        // agent was deleted when the request never reached a route
        // that understands workspace agents. Failing on non-
        // structured 404s makes routing errors visible.
        //
        // 日本語
        // デーモンが明示的に `agent_not_found` と言った場合に限り冪等として扱う。素の 404（例: HTTP プロキシが
        // 返す汎用ページ、ルートを知らない古いデーモン、誤ったロードバランサーの振り分け）まで握りつぶすと、
        // ワークスペースのエージェントを理解するルートにリクエストが届いていないのに、SDK の呼び出し側は
        // 削除できたと思い込んでしまう。構造化されていない 404 は失敗させ、ルーティングの誤りを見えるようにする。
        if (res.status === 404) {
          const err = await this.failOnError(
            res,
            'DELETE /workspace/agents/:agentType',
          );
          const body = err.body as { code?: unknown } | undefined;
          if (body && body.code === 'agent_not_found') return;
          throw err;
        }
        throw await this.failOnError(
          res,
          'DELETE /workspace/agents/:agentType',
        );
      },
    );
  }

  async workspaceEnv(): Promise<DaemonWorkspaceEnvStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/env`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'GET /workspace/env');
        return (await res.json()) as DaemonWorkspaceEnvStatus;
      },
    );
  }

  async workspacePreflight(): Promise<DaemonWorkspacePreflightStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/preflight`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/preflight');
        }
        return (await res.json()) as DaemonWorkspacePreflightStatus;
      },
    );
  }

  async workspaceTools(): Promise<DaemonWorkspaceToolsStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/tools`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/tools');
        }
        return (await res.json()) as DaemonWorkspaceToolsStatus;
      },
    );
  }

  // -- Sessions ---------------------------------------------------------- （セッション）

  async getStandaloneSessionOptions(): Promise<DaemonStandaloneSessionOptions> {
    await this.requireCapability(STANDALONE_SESSION_OPTIONS_CAPABILITY);
    const route = 'GET /standalone/session-options';
    const response = await this.jsonRequest<unknown>(
      '/standalone/session-options',
      route,
      { mode: 'rest' },
    );
    return parseStandaloneSessionOptions(response, route);
  }

  async createStandaloneSession(
    options: CreateStandaloneSessionOptions = {},
  ): Promise<DaemonStandaloneSession> {
    validateStartupConfigRequest(options);
    await this.requireCapability(STANDALONE_SESSIONS_CAPABILITY);
    if (options.startupConfig !== undefined) {
      await this.requireCapability('session_startup_config');
    }
    const { sessionId: requestedSessionId, ...request } = options;
    const sessionId = (
      requestedSessionId ?? createDaemonRequestId()
    ).toLowerCase();
    let session: DaemonStandaloneSession;
    try {
      const response = await this.jsonRequest<unknown>(
        '/standalone/sessions',
        'POST /standalone/sessions',
        {
          method: 'POST',
          body: { sessionId, ...request },
          mode: 'rest',
        },
      );
      session = parseStandaloneSession(
        response,
        'POST /standalone/sessions',
        sessionId,
      );
    } catch (error) {
      if (
        error instanceof DaemonHttpError &&
        !isStandaloneCreationOutcomeUnknown(error)
      ) {
        throw error;
      }
      const recovery = await this.recoverStandaloneCreation(sessionId);
      throw new DaemonStandaloneCreationOutcomeUnknownError(
        sessionId,
        recovery,
        error,
      );
    }
    assertStartupConfigApplied(session, options.startupConfig);
    return session;
  }

  async listStandaloneSessions(
    options: DaemonStandaloneSessionListOptions = {},
  ): Promise<DaemonStandaloneSessionSummary[]> {
    return (await this.listStandaloneSessionsPage(options)).sessions;
  }

  async listStandaloneSessionsPage(
    options: DaemonStandaloneSessionListOptions = {},
  ): Promise<DaemonStandaloneSessionListPage> {
    if (options?.sortBy !== undefined)
      await this.requireCapability('session_last_user_prompt_sort');
    const query = new URLSearchParams();
    if (options?.sortBy !== undefined) query.set('sortBy', options.sortBy);
    if (options.cursor !== undefined) query.set('cursor', options.cursor);
    if (options.pageSize !== undefined) {
      query.set('size', String(options.pageSize));
    }
    if (options.archiveState !== undefined) {
      query.set('archiveState', options.archiveState);
    }
    const queryString = query.toString();
    const suffix = queryString ? `?${queryString}` : '';
    return await this.standaloneJsonRequest(
      `/standalone/sessions${suffix}`,
      'GET /standalone/sessions',
      parseStandaloneListPage,
    );
  }

  async getStandaloneSession(
    sessionId: string,
  ): Promise<DaemonStandaloneSessionLookup> {
    await this.requireCapability(STANDALONE_SESSIONS_CAPABILITY);
    return await this.getStandaloneSessionUnchecked(sessionId.toLowerCase());
  }

  async loadStandaloneSession(
    sessionId: string,
    request: RestoreStandaloneSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonRestoredStandaloneSession> {
    return await this.restoreStandaloneSession(
      'load',
      sessionId,
      request,
      clientId,
    );
  }

  async resumeStandaloneSession(
    sessionId: string,
    request: RestoreStandaloneSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonRestoredStandaloneSession> {
    return await this.restoreStandaloneSession(
      'resume',
      sessionId,
      request,
      clientId,
    );
  }

  async repairStandaloneSessionDirectory(
    sessionId: string,
  ): Promise<DaemonStandaloneDirectoryResult> {
    const normalized = sessionId.toLowerCase();
    const route = 'POST /standalone/sessions/:id/repair-directory';
    return await this.standaloneJsonRequest(
      `/standalone/sessions/${urlEncode(normalized)}/repair-directory`,
      route,
      (response) => parseStandaloneDirectoryResult(response, route, normalized),
      { method: 'POST', body: {} },
    );
  }

  async renameStandaloneSession(
    sessionId: string,
    displayName: string,
    clientId?: string,
  ): Promise<DaemonStandaloneMetadataResult> {
    const normalized = sessionId.toLowerCase();
    const route = 'PATCH /standalone/sessions/:id/metadata';
    return await this.standaloneJsonRequest(
      `/standalone/sessions/${urlEncode(normalized)}/metadata`,
      route,
      (response) => parseStandaloneMetadataResult(response, route, normalized),
      {
        method: 'PATCH',
        body: { displayName },
        clientId,
      },
    );
  }

  async exportStandaloneSession(
    sessionId: string,
    options: { format?: DaemonSessionExportFormat } = {},
  ): Promise<DaemonSessionExportResult> {
    await this.requireCapability(STANDALONE_SESSIONS_CAPABILITY);
    return await this.sessionExportRequest(
      `/standalone/sessions/${urlEncode(sessionId.toLowerCase())}/export`,
      'GET /standalone/sessions/:id/export',
      options,
    );
  }

  async archiveStandaloneSessions(
    sessionIds: string[],
  ): Promise<DaemonArchiveStandaloneSessionsResult> {
    return await this.standaloneBatchRequest(
      'archive',
      sessionIds,
      parseArchiveStandaloneSessionsResult,
    );
  }

  async unarchiveStandaloneSessions(
    sessionIds: string[],
  ): Promise<DaemonUnarchiveStandaloneSessionsResult> {
    return await this.standaloneBatchRequest(
      'unarchive',
      sessionIds,
      parseUnarchiveStandaloneSessionsResult,
    );
  }

  async deleteStandaloneSessions(
    sessionIds: string[],
  ): Promise<DaemonDeleteStandaloneSessionsResult> {
    return await this.standaloneBatchRequest(
      'delete',
      sessionIds,
      parseDeleteStandaloneSessionsResult,
    );
  }

  private async standaloneJsonRequest<T>(
    path: string,
    route: string,
    parse: (value: unknown, route: string) => T,
    options: {
      method?: string;
      body?: unknown;
      clientId?: string;
      timeoutMs?: number;
    } = {},
  ): Promise<T> {
    await this.requireCapability(STANDALONE_SESSIONS_CAPABILITY);
    const response = await this.jsonRequest<unknown>(path, route, {
      ...options,
      mode: 'rest',
    });
    return parse(response, route);
  }

  private async standaloneBatchRequest<T>(
    action: 'archive' | 'unarchive' | 'delete',
    sessionIds: string[],
    parse: (value: unknown, route: string) => T,
  ): Promise<T> {
    const route = `POST /standalone/sessions/${action}`;
    return await this.standaloneJsonRequest(
      `/standalone/sessions/${action}`,
      route,
      parse,
      {
        method: 'POST',
        body: {
          sessionIds: sessionIds.map((sessionId) => sessionId.toLowerCase()),
        },
      },
    );
  }

  private async restoreStandaloneSession(
    action: 'load' | 'resume',
    sessionId: string,
    request: RestoreStandaloneSessionRequest,
    clientId?: string,
  ): Promise<DaemonRestoredStandaloneSession> {
    const normalized = sessionId.toLowerCase();
    const route = `POST /standalone/sessions/:id/${action}`;
    const { timeoutMs, ...body } = request;
    return await this.standaloneJsonRequest(
      `/standalone/sessions/${urlEncode(normalized)}/${action}`,
      route,
      (response) => parseRestoredStandaloneSession(response, route, normalized),
      {
        method: 'POST',
        body,
        clientId,
        timeoutMs: this.resolveRestoreTimeoutMs(timeoutMs),
      },
    );
  }

  private async getStandaloneSessionUnchecked(
    sessionId: string,
  ): Promise<DaemonStandaloneSessionLookup> {
    const route = 'GET /standalone/sessions/:id';
    const response = await this.jsonRequest<unknown>(
      `/standalone/sessions/${urlEncode(sessionId)}`,
      route,
      { mode: 'rest' },
    );
    return parseStandaloneLookup(response, route, sessionId);
  }

  private async recoverStandaloneCreation(
    sessionId: string,
  ): Promise<DaemonStandaloneCreationRecovery> {
    try {
      const lookup = await this.getStandaloneSessionUnchecked(sessionId);
      return 'state' in lookup
        ? { state: 'creating', sessionId }
        : { state: 'existing', session: lookup };
    } catch (error) {
      return isStandaloneSessionNotFoundError(error)
        ? { state: 'absent', sessionId }
        : { state: 'unknown', sessionId, error };
    }
  }

  async createOrAttachSession(
    req: CreateSessionRequest,
    clientId?: string,
  ): Promise<DaemonSession> {
    validateStartupConfigRequest(req);
    if (req.startupConfig !== undefined) {
      await this.requireCapability('session_startup_config');
    }
    if (req.sessionId !== undefined && req.sessionId !== null) {
      await this.requireCapability('session_id_override');
    }
    if (req.sourceType !== undefined || req.sourceId !== undefined) {
      await this.requireCapability('session_source_metadata');
    }
    // Omitting `cwd` lets the daemon fall back to its
    // primary workspace. JSON.stringify strips `undefined` values, so
    // `cwd: undefined` becomes "no `cwd` key" on the wire — and the
    // server then takes the documented fallback path.
    //
    // Send EVERY defined `workspaceCwd` value through as-is, including
    // the empty string. A truthy guard would silently swallow
    // `workspaceCwd: ""` (a likely client-side bug) and let the server
    // fall back instead of returning a clear 400 for the malformed
    // input. The SDK should be a transparent layer here: passing the
    // caller's value verbatim lets the server's validation surface
    // bugs that would otherwise hide as "wrong workspace bound".
    //
    // 日本語
    // `cwd` を省略すると、デーモンは主ワークスペースにフォールバックする。JSON.stringify は値が `undefined` の
    // プロパティを取り除くので、`cwd: undefined` は通信上「`cwd` キーなし」になり、サーバーは文書化された
    // フォールバックの経路を通る。
    //
    // 定義済みの `workspaceCwd` は空文字も含めてすべてそのまま送る。真偽値で判定すると
    // `workspaceCwd: ""`（クライアント側のバグの可能性が高い）を黙って捨ててしまい、不正な入力に対して
    // 明確な 400 を返す代わりにサーバーがフォールバックしてしまう。ここでは SDK を透過的な層にすべきで、
    // 呼び出し側の値をそのまま渡すことで、「違うワークスペースに紐付いた」という形で隠れてしまうバグを
    // サーバーの検証で表面化させる。
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({
          cwd: req.workspaceCwd,
          ...(req.startupConfig !== undefined
            ? { startupConfig: req.startupConfig }
            : {}),
          ...(req.sessionId !== undefined ? { sessionId: req.sessionId } : {}),
          ...(req.modelServiceId ? { modelServiceId: req.modelServiceId } : {}),
          // `!== undefined` (not truthy) so a buggy caller passing
          // `sessionScope: '' | null` doesn't get the field silently
          // erased on the wire — let the daemon's `400
          // invalid_session_scope` surface the bug. Same shape the
          // bridge's own validation uses (`httpAcpBridge.ts:
          // spawnOrAttach`); SDK should be a transparent layer here.
          //
          // 日本語
          // （真偽値判定ではなく）`!== undefined` で判定し、バグのある呼び出し側が `sessionScope: '' | null` を
          // 渡したときにフィールドが黙って消されないようにする — デーモンの `400 invalid_session_scope` で
          // バグを表面化させる。ブリッジ自身の検証（`httpAcpBridge.ts: spawnOrAttach`）と同じ形で、
          // SDK はここで透過的な層であるべき。
          // 【補足】`...(条件 ? { key: value } : {})` は「条件が真のときだけプロパティを足す」TypeScript/JavaScript の
          // 定番イディオム（スプレッド構文）。
          ...(req.sessionScope !== undefined
            ? { sessionScope: req.sessionScope }
            : {}),
          ...(req.approvalMode !== undefined
            ? { approvalMode: req.approvalMode }
            : {}),
          ...(req.sourceType !== undefined
            ? { sourceType: req.sourceType }
            : {}),
          ...(req.sourceId !== undefined ? { sourceId: req.sourceId } : {}),
          ...(req.worktree !== undefined ? { worktree: req.worktree } : {}),
          ...(req.branch !== undefined ? { branch: req.branch } : {}),
        }),
      },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'POST /session');
        const session = (await res.json()) as DaemonSession;
        assertStartupConfigApplied(session, req.startupConfig);
        if (
          typeof req.sessionId === 'string' &&
          session.sessionId !== req.sessionId.toLowerCase()
        ) {
          throw new DaemonSessionIdProtocolError(
            req.sessionId.toLowerCase(),
            session.sessionId,
          );
        }
        return session;
      },
      // Creating a session waits for the ACP child handshake: charging it to
      // the generic request deadline abandons a spawn the daemon still
      // completes. Floored, unlike a restore, whose budget an operator may
      // deliberately pin below the spawn cost.
      //
      // 日本語
      // セッション作成は ACP 子プロセスのハンドシェイクを待つ: これを汎用のリクエスト期限で計ると、
      // デーモンは完了させる起動（spawn）をクライアントが見捨ててしまう。復元とは違って下限を設ける。
      // 復元の予算は運用者が意図的に起動コストより低く固定している可能性があるため。
      this.resolveSessionSpawnTimeoutMs(),
    );
  }

  /**
   * Enumerate the session catalog for a workspace. Used by session-picker UIs.
   * Returns an empty list (not 404) when the workspace has no sessions.
   *
   * 日本語
   * ワークスペースのセッション一覧（session catalog）を列挙する。セッション選択 UI で使われる。
   * ワークスペースにセッションが無いときは（404 ではなく）空のリストを返す。
   */
  async listWorkspaceSessions(
    workspaceCwd: string,
    options?: {
      sortBy?: 'updatedAt' | 'lastUserPromptAt';
      pageSize?: number;
      archiveState?: DaemonSessionArchiveState;
      parentSessionId?: string;
      sourceType?: string;
      sourceId?: string;
    },
  ): Promise<DaemonSessionSummary[]> {
    const page = await this.listWorkspaceSessionsPage(workspaceCwd, options);
    return page.sessions;
  }

  async listWorkspaceSessionsPage(
    workspaceCwd: string,
    options?: DaemonSessionListPageOptions,
  ): Promise<DaemonSessionListPage> {
    if (options?.sortBy !== undefined)
      await this.requireCapability('session_last_user_prompt_sort');
    if (options?.sourceType !== undefined || options?.sourceId !== undefined) {
      await this.requireCapability('session_source_metadata');
    }
    const requestedPageSize =
      options?.pageSize ?? DEFAULT_SESSION_LIST_PAGE_SIZE;
    const pageSize = Math.max(
      1,
      Math.min(
        1000,
        Math.round(
          Number.isFinite(requestedPageSize)
            ? requestedPageSize
            : DEFAULT_SESSION_LIST_PAGE_SIZE,
        ),
      ),
    );
    const query = new URLSearchParams({ size: String(pageSize) });
    if (options?.sortBy !== undefined) query.set('sortBy', options.sortBy);
    if (options?.cursor !== undefined) {
      query.set('cursor', options.cursor);
    }
    if (options?.archiveState !== undefined) {
      query.set('archiveState', options.archiveState);
    }
    if (options?.view !== undefined) {
      query.set('view', options.view);
    }
    if (options?.group !== undefined) {
      query.set('group', options.group);
    }
    if (options?.parentSessionId !== undefined) {
      query.set('parentSessionId', options.parentSessionId);
    }
    if (options?.sourceType !== undefined) {
      query.set('sourceType', options.sourceType);
    }
    if (options?.sourceId !== undefined) {
      query.set('sourceId', options.sourceId);
    }
    if (options?.liveOnly === true) {
      query.set('liveOnly', '1');
    }
    // The ACP session/list mapping carries neither liveOnly nor sortBy; force
    // native REST rather than silently serving a different result.
    // ACP の session/list への対応付けは liveOnly も sortBy も運ばないので、別の結果を黙って返すことのないよう
    // ネイティブの REST を強制する。
    return await this.jsonRequest<DaemonSessionListPage>(
      `/workspace/${urlEncode(workspaceCwd)}/sessions?${query.toString()}`,
      'GET /workspace/sessions',
      options?.liveOnly === true || options?.sortBy !== undefined
        ? { mode: 'rest' }
        : {},
    );
  }

  /**
   * Read independent workspace pages in one native REST request. Callers
   * pre-flight `session_catalog_batch` once and use qualified session lists
   * on older daemons. Continue each workspace with its own returned cursor;
   * default batch cursors differ from legacy numeric list cursors.
   *
   * 日本語
   * 独立した複数のワークスペースのページを、1 回のネイティブ REST リクエストで読む。呼び出し側は
   * `session_catalog_batch` を一度だけ事前確認し、古いデーモンではワークスペース指定のセッション一覧を使う。
   * 各ワークスペースは、それぞれ返されたカーソルで続きを読むこと。バッチの既定カーソルは
   * 旧来の数値の一覧カーソルとは形式が異なる。
   */
  async listSessionsCatalog(
    request: DaemonSessionCatalogRequest,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<DaemonSessionCatalogResult> {
    if (request.options?.sortBy !== undefined)
      await this.requireCapability('session_last_user_prompt_sort');
    const { pageSize, ...options } = request.options ?? {};
    return await this.jsonRequest<DaemonSessionCatalogResult>(
      '/sessions/catalog',
      'POST /sessions/catalog',
      {
        method: 'POST',
        body: {
          ...request,
          options:
            request.options === undefined
              ? undefined
              : { ...options, size: pageSize },
        },
        mode: 'rest',
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs,
      },
    );
  }

  /**
   * Search user/assistant message content across a workspace's persisted
   * sessions via `GET /workspace/:id/sessions/search`. Returns one summary +
   * snippet per matching session, most recently modified first. Requires a
   * daemon new enough to serve the route — older daemons answer 404.
   *
   * 日本語
   * `GET /workspace/:id/sessions/search` で、ワークスペースの永続化済みセッション全体からユーザー /
   * アシスタントのメッセージ内容を検索する。一致したセッションごとに要約 1 件 + 抜粋を、更新が新しい順に返す。
   * このルートを提供できる新しいデーモンが必要 — 古いデーモンは 404 を返す。
   */
  async searchWorkspaceSessions(
    workspaceCwd: string,
    queryText: string,
    options: DaemonSessionSearchOptions = {},
  ): Promise<DaemonSessionSearchResult> {
    const query = new URLSearchParams({ q: queryText });
    if (options.maxResults !== undefined) {
      query.set('maxResults', String(options.maxResults));
    }
    return await this.jsonRequest<DaemonSessionSearchResult>(
      `/workspace/${urlEncode(workspaceCwd)}/sessions/search?${query.toString()}`,
      'GET /workspace/sessions/search',
      { ...(options.signal ? { signal: options.signal } : {}) },
    );
  }

  /**
   * Read the memory-only live-state snapshot for a workspace via
   * `GET /workspaces/:workspace/sessions/live-state`: the complete set of
   * live sessions with volatile state plus the in-memory catalog version
   * equality token. Always uses native REST transport (never the pluggable
   * ACP transport).
   *
   * This method deliberately does not pre-flight
   * `requireCapability('workspace_session_live_state')` — a capability
   * probe on every poll would double request volume. Consumers preflight
   * the capability once from their already-loaded capabilities and fall
   * back to the full session catalog when it is absent.
   *
   * 日本語
   * `GET /workspaces/:workspace/sessions/live-state` で、ワークスペースのメモリ上だけの
   * ライブ状態スナップショットを読む: 揮発性の状態を持つ稼働中セッションの完全な集合と、
   * メモリ上のセッション一覧のバージョン（等価比較用トークン）。常にネイティブの REST を使い、
   * 差し替え可能な ACP トランスポートは使わない。
   *
   * このメソッドは意図的に `requireCapability('workspace_session_live_state')` で事前確認しない —
   * ポーリングのたびに機能確認するとリクエスト数が倍になるため。利用側は読み込み済みの capabilities で
   * 一度だけ確認し、無ければ完全なセッション一覧にフォールバックする。
   */
  getWorkspaceSessionLiveState(
    workspaceCwd: string,
    opts: { clientId?: string; timeoutMs?: number } = {},
  ): Promise<DaemonWorkspaceSessionLiveState> {
    return this.workspaceByCwd(workspaceCwd).getSessionLiveState(opts);
  }

  /**
   * Read complete memory-only snapshots for selected workspaces in one native
   * REST request. Callers pre-flight `workspace_session_live_state_batch` once
   * and use the single-workspace route on older daemons.
   *
   * 日本語
   * 選択した複数ワークスペースの、メモリ上だけの完全なスナップショットを 1 回のネイティブ REST リクエストで読む。
   * 呼び出し側は `workspace_session_live_state_batch` を一度だけ事前確認し、古いデーモンでは
   * 単一ワークスペース用のルートを使う。
   */
  getSessionsLiveState(
    request: DaemonSessionLiveStateBatchRequest,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<DaemonSessionLiveStateBatchResult> {
    return this.jsonRequest<DaemonSessionLiveStateBatchResult>(
      '/sessions/live-state',
      'POST /sessions/live-state',
      {
        method: 'POST',
        body: request,
        mode: 'rest',
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs,
      },
    );
  }

  /** Deadline for the whole recovery batch. Explicit per-request/global values
   * win. Otherwise each member gets the restore budget, capped by the platform
   * timer limit; zero means no deadline.
   *
   * 日本語
   * 復旧バッチ全体の期限。リクエスト単位 / クライアント全体の明示的な値が優先される。
   * そうでなければ各メンバーに復元予算を割り当て、プラットフォームのタイマー上限で頭打ちにする。0 は期限なし。
   */
  private resolveRestartRecoveryTimeoutMs(
    perRequestTimeoutMs: number | undefined,
    memberCount: number,
  ): number {
    if (perRequestTimeoutMs !== undefined || this.hasExplicitFetchTimeout) {
      return this.resolveRestoreTimeoutMs(perRequestTimeoutMs);
    }
    const perMember = this.resolveRestoreTimeoutMs(undefined);
    if (perMember === 0) return 0;
    const deadline = perMember * Math.max(1, memberCount);
    return Math.min(MAX_TIMER_DELAY_MS, deadline);
  }

  /**
   * List sessions whose newest prompt did not settle, via
   * `POST /sessions/recovery`. Read-only: no session is loaded and the
   * response carries no prompt content. Requires a daemon new enough to
   * serve the route.
   *
   * 日本語
   * `POST /sessions/recovery` で、最新のプロンプトが確定しなかった（デーモン再起動などで中断された）
   * セッションを一覧する。読み取り専用: セッションを読み込むことはなく、レスポンスにプロンプトの内容は含まれない。
   * このルートを提供できる新しいデーモンが必要。
   */
  getRestartRecoveries(
    request: DaemonRestartRecoveryBatchRequest,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<DaemonRestartRecoveryBatchResult> {
    return this.jsonRequest<DaemonRestartRecoveryBatchResult>(
      '/sessions/recovery',
      'POST /sessions/recovery',
      {
        method: 'POST',
        body: request,
        mode: 'rest',
        signal: opts?.signal,
        timeoutMs: this.resolveRestartRecoveryTimeoutMs(
          opts?.timeoutMs,
          request.workspaces.length,
        ),
      },
    );
  }

  /**
   * Continue selected restart-interrupted sessions via
   * `POST /sessions/recovery/continue`. The daemon serializes the batch,
   * loads each session when needed, and returns one result per session.
   *
   * 日本語
   * `POST /sessions/recovery/continue` で、再起動により中断された選択済みセッションを続行する。
   * デーモンはバッチを順番に処理し、必要なら各セッションを読み込み、セッションごとに 1 件の結果を返す。
   */
  continueRestartRecoveries(
    request: DaemonRestartRecoveryContinueRequest,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<DaemonRestartRecoveryContinueBatchResult> {
    return this.jsonRequest<DaemonRestartRecoveryContinueBatchResult>(
      '/sessions/recovery/continue',
      'POST /sessions/recovery/continue',
      {
        method: 'POST',
        body: request,
        mode: 'rest',
        signal: opts?.signal,
        timeoutMs: this.resolveRestartRecoveryTimeoutMs(
          opts?.timeoutMs,
          request.sessions.length,
        ),
      },
    );
  }

  async listSessionGroups(
    workspaceCwd: string,
  ): Promise<DaemonSessionGroupCatalog> {
    return await this.jsonRequest<DaemonSessionGroupCatalog>(
      `/workspace/${urlEncode(workspaceCwd)}/session-groups`,
      'GET /workspace/session-groups',
    );
  }

  async createSessionGroup(
    workspaceCwd: string,
    input: DaemonSessionGroupInput,
  ): Promise<DaemonSessionGroup> {
    const body = await this.jsonRequest<{ group: DaemonSessionGroup }>(
      `/workspace/${urlEncode(workspaceCwd)}/session-groups`,
      'POST /workspace/session-groups',
      { method: 'POST', body: input },
    );
    return body.group;
  }

  async updateSessionGroup(
    workspaceCwd: string,
    groupId: string,
    update: DaemonSessionGroupUpdate,
  ): Promise<DaemonSessionGroup> {
    const body = await this.jsonRequest<{ group: DaemonSessionGroup }>(
      `/workspace/${urlEncode(workspaceCwd)}/session-groups/${urlEncode(groupId)}`,
      'PATCH /workspace/session-groups/:groupId',
      { method: 'PATCH', body: update },
    );
    return body.group;
  }

  async deleteSessionGroup(
    workspaceCwd: string,
    groupId: string,
  ): Promise<{ deleted: boolean }> {
    return await this.jsonRequest<{ deleted: boolean }>(
      `/workspace/${urlEncode(workspaceCwd)}/session-groups/${urlEncode(groupId)}`,
      'DELETE /workspace/session-groups/:groupId',
      { method: 'DELETE' },
    );
  }

  async updateSessionOrganization(
    sessionId: string,
    update: DaemonSessionOrganizationUpdate,
    clientId?: string,
  ): Promise<DaemonSessionOrganizationResult> {
    return await this.jsonRequest<DaemonSessionOrganizationResult>(
      `/session/${urlEncode(sessionId)}/organization`,
      'PATCH /session/:id/organization',
      { method: 'PATCH', body: update, clientId },
    );
  }

  async loadSession(
    sessionId: string,
    req: RestoreSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonRestoredSession> {
    return this.restoreSession('load', sessionId, req, clientId);
  }

  async exportSession(
    sessionId: string,
    opts: {
      format?: DaemonSessionExportFormat;
      clientId?: string;
    } = {},
  ): Promise<DaemonSessionExportResult> {
    return await this.sessionExportRequest(
      `/session/${urlEncode(sessionId)}/export`,
      'GET /session/:id/export',
      opts,
    );
  }

  async getSessionTranscriptPage(
    sessionId: string,
    opts: DaemonSessionTranscriptPageOptions = {},
  ): Promise<DaemonSessionTranscriptPage> {
    return await this.jsonRequest<DaemonSessionTranscriptPage>(
      `/session/${urlEncode(sessionId)}/transcript${transcriptPageSuffix(opts)}`,
      'GET /session/:id/transcript',
      {
        clientId: opts.clientId,
        mode: 'rest',
      },
    );
  }

  async getSessionTurnHooksPage(
    sessionId: string,
    promptId: string,
    opts: DaemonSessionTurnHooksPageOptions = {},
  ): Promise<DaemonSessionTurnHooksPage> {
    return this.jsonRequest<DaemonSessionTurnHooksPage>(
      `/session/${urlEncode(sessionId)}/turns/${urlEncode(promptId)}/hooks${turnIndexPageSuffix(opts)}`,
      'GET /session/:id/turns/:promptId/hooks',
      { clientId: opts.clientId, mode: 'rest' },
    );
  }

  async getSessionTurnIndexPage(
    sessionId: string,
    opts: DaemonSessionTurnIndexPageOptions = {},
  ): Promise<DaemonSessionTurnIndexPage> {
    return await this.jsonRequest<DaemonSessionTurnIndexPage>(
      `/session/${urlEncode(sessionId)}/turn-index${turnIndexPageSuffix(opts)}`,
      'GET /session/:id/turn-index',
      { clientId: opts.clientId, mode: 'rest' },
    );
  }

  async resolveSubagentSession(
    sessionId: string,
    subagentRef: string,
    clientId?: string,
  ): Promise<DaemonSubagentSessionResolution> {
    return await this.jsonRequest<DaemonSubagentSessionResolution>(
      `/session/${urlEncode(sessionId)}/subagents/${urlEncode(subagentRef)}`,
      'GET /session/:id/subagents/:subagentRef',
      { clientId, mode: 'rest' },
    );
  }

  async cancelSubagentSession(
    sessionId: string,
    subagentRef: string,
    clientId?: string,
  ): Promise<{ cancelled: boolean }> {
    return await this.jsonRequest<{ cancelled: boolean }>(
      `/session/${urlEncode(sessionId)}/subagents/${urlEncode(subagentRef)}/cancel`,
      'POST /session/:id/subagents/:subagentRef/cancel',
      { clientId, mode: 'rest', method: 'POST' },
    );
  }

  /** Admit an interrupted turn without adding a user message. （ユーザーメッセージを追加せずに、中断されたターンを受け付けて再開させる） */
  async continueSession(
    sessionId: string,
    opts: {
      clientId?: string;
      signal?: AbortSignal;
      confirmCancellation?: string;
    } = {},
  ): Promise<DaemonContinueSessionResult> {
    opts.signal?.throwIfAborted();
    return await this.jsonRequest<DaemonContinueSessionResult>(
      `/session/${urlEncode(sessionId)}/continue`,
      'POST /session/:id/continue',
      {
        method: 'POST',
        ...(typeof opts.confirmCancellation === 'string'
          ? { body: { confirmCancellation: opts.confirmCancellation } }
          : {}),
        clientId: opts.clientId,
        signal: opts.signal,
        mode: 'rest',
      },
    );
  }

  async resumeSession(
    sessionId: string,
    req: ResumeSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonRestoredSession> {
    return this.restoreSession('resume', sessionId, req, clientId);
  }

  /**
   * Transfer a worktree session's checkout ownership to a fresh replacement
   * session (`POST /session/:id/worktree-reset`, capability
   * `session_worktree_reset_v1`). Resolves 200 with the replacement
   * session's create-shape response. The route never reads a caller-supplied
   * client id, so this method takes none — but the response is not
   * registration-free: a fresh transfer mints an owner-style `clientId` for
   * the spawn it performs, registers it on the replacement, and returns it in
   * the body, while an idempotent resume of a committed transfer returns
   * none. That registration is not an attachment (the replacement's attach
   * count is unaffected), and nothing detaches it for you — pass a minted id
   * you do not keep using to `detachSession`, or the replacement never
   * reaches the daemon's idle cleanup. Typed 409 bodies carry the reset
   * taxonomy: `worktree_reset_unsupported` (not a worktree session),
   * `worktree_reset_active` (a session involved is busy), and
   * `worktree_reset_invalid_state` (corrupt or ambiguous ownership state; a
   * partial transfer this request started is rolled back, while a
   * pre-existing interrupted state is left untouched for operator repair).
   * A crashed transfer whose sidecar links agree is self-healed here: a
   * pre-commit one (the marker still names this session, or is absent while
   * the replacement is dormant) is rolled back and re-run in the same
   * request, and a committed one (the marker names the replacement) is
   * finished idempotently. Every other interrupted shape — disagreeing links,
   * an invalid marker, a marker naming a third session, a replacement still
   * live with no marker — is reported as `worktree_reset_invalid_state` (or
   * `worktree_reset_active` when the committed replacement is busy) and left
   * untouched: a retry re-reads the same state and returns the same 409, so
   * it does not converge and needs operator repair rather than a retry loop.
   * `worktree_reset_interrupted`, `worktree_session_superseded`, and
   * `worktree_marker_missing` belong to the restore surface (`loadSession` /
   * `resumeSession`) instead; for `worktree_reset_interrupted` — the
   * agreeing-links shape — retrying this reset against the superseded session
   * is the repair.
   *
   * 日本語
   * ワークツリーセッションのチェックアウトの所有権を、新しい置き換え用セッションへ移す
   * （`POST /session/:id/worktree-reset`、機能 `session_worktree_reset_v1`）。成功すると 200 で、
   * 置き換え後セッションの作成時と同じ形のレスポンスを返す。このルートは呼び出し側のクライアント ID を
   * 一切読まないので、このメソッドも受け取らない — ただしレスポンスは登録と無縁ではない: 新規の移譲では、
   * 実行する起動用にオーナー形式の `clientId` を発行して置き換え後セッションに登録し、本体で返す。
   * 確定済みの移譲を冪等に再開した場合は返さない。この登録は接続（attach）ではなく（置き換え後セッションの
   * 接続数には影響しない）、自動で切り離されることもない — 発行された ID を使い続けないなら
   * `detachSession` に渡すこと。そうしないと置き換え後セッションはデーモンのアイドル時の後片付けに到達しない。
   * 409 の型付き本体はリセットのエラー分類を表す: `worktree_reset_unsupported`（ワークツリーセッションではない）、
   * `worktree_reset_active`（関係するセッションが処理中）、`worktree_reset_invalid_state`（所有権の状態が
   * 壊れているか曖昧。このリクエストが始めた途中の移譲はロールバックされるが、以前から中断していた状態は
   * 運用者の修復用にそのまま残す）。
   * サイドカー（sidecar）のリンクが一致している、クラッシュした移譲はここで自己修復される: 確定前のもの
   * （マーカーがまだこのセッションを指す、またはマーカーが無く置き換え後セッションが休眠中）はロールバックして
   * 同じリクエスト内でやり直し、確定済みのもの（マーカーが置き換え後セッションを指す）は冪等に完了させる。
   * それ以外の中断した形 — リンクの不一致、無効なマーカー、第三のセッションを指すマーカー、
   * マーカー無しで置き換え後セッションがまだ稼働中 — は `worktree_reset_invalid_state`（確定済みの
   * 置き換え後セッションが処理中なら `worktree_reset_active`）として報告し、手を付けない: 再試行しても
   * 同じ状態を読んで同じ 409 を返すだけなので収束せず、再試行ループではなく運用者による修復が必要。
   * `worktree_reset_interrupted`、`worktree_session_superseded`、`worktree_marker_missing` は
   * 代わりに復元系（`loadSession` / `resumeSession`）に属する。`worktree_reset_interrupted`
   * （リンクが一致している形）の場合は、置き換えられた側のセッションに対してこのリセットを再試行することが修復になる。
   */
  async resetWorktreeSession(
    sessionId: string,
    req: WorktreeResetSessionRequest = {},
  ): Promise<DaemonSession> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/worktree-reset`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          ...(req.workspaceCwd !== undefined ? { cwd: req.workspaceCwd } : {}),
          ...(req.modelServiceId !== undefined
            ? { modelServiceId: req.modelServiceId }
            : {}),
          ...(req.approvalMode !== undefined
            ? { approvalMode: req.approvalMode }
            : {}),
          ...(req.sourceType !== undefined
            ? { sourceType: req.sourceType }
            : {}),
          ...(req.sourceId !== undefined ? { sourceId: req.sourceId } : {}),
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/worktree-reset');
        }
        return (await res.json()) as DaemonSession;
      },
      this.resolveSessionSpawnTimeoutMs(),
    );
  }

  /**
   * Reconstruct a registered worktree from its managed snapshot. The server
   * owns archive selection; callers provide the owning workspace, never a
   * raw archive path or restore target. Secondary workspaces require cwd.
   *
   * 日本語
   * 登録済みのワークツリーを、管理されたスナップショットから再構築する。どのアーカイブを使うかはサーバーが決める。
   * 呼び出し側が渡すのは所属するワークスペースだけで、生のアーカイブパスや復元先は決して渡さない。
   * 主ワークスペース以外では cwd が必要。
   */
  async restoreWorktreeSession(
    sessionId: string,
    req: RestoreWorktreeSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonRestoredSession> {
    const timeoutMs = this.resolveRestoreTimeoutMs(req.timeoutMs);
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/worktree-restore`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({
          ...(req.workspaceCwd !== undefined ? { cwd: req.workspaceCwd } : {}),
          ...(req.approvalMode !== undefined
            ? { approvalMode: req.approvalMode }
            : {}),
          ...(req.historyPageSize !== undefined
            ? { historyPageSize: req.historyPageSize }
            : {}),
          ...(req.compactedReplayMode !== undefined
            ? { compactedReplayMode: req.compactedReplayMode }
            : {}),
          ...(req.liveReplayMode !== undefined
            ? { liveReplayMode: req.liveReplayMode }
            : {}),
          ...(req.sourceType !== undefined
            ? { sourceType: req.sourceType }
            : {}),
          ...(req.sourceId !== undefined ? { sourceId: req.sourceId } : {}),
        }),
        signal: req.signal,
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'POST /session/:id/worktree-restore',
          );
        }
        return (await res.json()) as DaemonRestoredSession;
      },
      timeoutMs,
    );
  }

  /**
   * Turn a detached managed worktree into a named branch at its current HEAD
   * ("Create branch here", `POST /session/:id/worktree-branch`, capability
   * `session_worktree_branch_v1`). The session, checkout, and marker owner
   * stay; only the branch metadata changes. Typed 409 bodies:
   * `worktree_branch_unsupported` (not a managed worktree session),
   * `worktree_already_branched` (the worktree already has a branch), and
   * `branch_already_exists` (the requested name is taken).
   *
   * 日本語
   * 切り離された（detached HEAD の）管理ワークツリーを、現在の HEAD の位置で名前付きブランチにする
   * （「ここでブランチを作成」、`POST /session/:id/worktree-branch`、機能 `session_worktree_branch_v1`）。
   * セッション・チェックアウト・マーカーのオーナーはそのままで、ブランチのメタデータだけが変わる。
   * 409 の型付き本体: `worktree_branch_unsupported`（管理ワークツリーのセッションではない）、
   * `worktree_already_branched`（ワークツリーが既にブランチを持つ）、`branch_already_exists`（指定名が使用済み）。
   */
  async createWorktreeBranch(
    sessionId: string,
    name: string,
    req: { workspaceCwd?: string } = {},
  ): Promise<DaemonWorktreeBranchResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/worktree-branch`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          name,
          ...(req.workspaceCwd !== undefined ? { cwd: req.workspaceCwd } : {}),
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'POST /session/:id/worktree-branch',
          );
        }
        return (await res.json()) as DaemonWorktreeBranchResult;
      },
      this.resolveSessionSpawnTimeoutMs(),
    );
  }

  /**
   * Move the same session between its managed worktree and the local
   * checkout, carrying the work ("Hand off",
   * `POST /session/:id/worktree-handoff`, capability
   * `session_worktree_handoff_v1`). `to: 'local'` checks the worktree's
   * branch out in the local checkout (creating one first for a detached
   * worktree with commits; `name` overrides the auto-name) and applies its
   * tracked dirty changes; the local checkout must be clean
   * (`local_checkout_dirty`). `to: 'worktree'` creates a detached managed
   * worktree from the session's current checkout with its dirty state.
   * Refuses while a prompt is active.
   *
   * 日本語
   * 同じセッションを、管理ワークツリーとローカルのチェックアウトの間で、作業内容ごと移動する
   * （「引き継ぎ（Hand off）」、`POST /session/:id/worktree-handoff`、機能 `session_worktree_handoff_v1`）。
   * `to: 'local'` はワークツリーのブランチをローカルのチェックアウトでチェックアウトし（コミットのある
   * detached なワークツリーなら先にブランチを作る。`name` で自動命名を上書き）、追跡中ファイルの未コミット変更を
   * 適用する。ローカルのチェックアウトはクリーンでなければならない（`local_checkout_dirty`）。
   * `to: 'worktree'` はセッションの現在のチェックアウトから、未コミット状態ごと detached な管理ワークツリーを作る。
   * プロンプトが実行中のときは拒否する。
   */
  async handoffWorktreeSession(
    sessionId: string,
    to: 'local' | 'worktree',
    req: { name?: string; workspaceCwd?: string } = {},
  ): Promise<DaemonWorktreeHandoffResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/worktree-handoff`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          to,
          ...(req.name !== undefined ? { name: req.name } : {}),
          ...(req.workspaceCwd !== undefined ? { cwd: req.workspaceCwd } : {}),
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'POST /session/:id/worktree-handoff',
          );
        }
        return (await res.json()) as DaemonWorktreeHandoffResult;
      },
      this.resolveSessionSpawnTimeoutMs(),
    );
  }

  async branchSession(
    sessionId: string,
    req: WorktreeBranchSessionRequest,
    clientId?: string,
  ): Promise<DaemonBranchedSession>;
  async branchSession(
    sessionId: string,
    req: HistoricalBranchSessionRequest,
    clientId?: string,
  ): Promise<DaemonPersistedBranchedSession>;
  async branchSession(
    sessionId: string,
    req?: BranchSessionRequest,
    clientId?: string,
  ): Promise<DaemonBranchedSession>;
  async branchSession(
    sessionId: string,
    req: DaemonBranchSessionRequest,
    clientId?: string,
  ): Promise<DaemonBranchSessionResult>;
  async branchSession(
    sessionId: string,
    req: DaemonBranchSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonBranchSessionResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/branch`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({
          name: req.name,
          ...('atRecordId' in req ? { atRecordId: req.atRecordId } : {}),
          ...('worktree' in req && req.worktree !== undefined
            ? { worktree: req.worktree }
            : {}),
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/branch');
        }
        return (await res.json()) as DaemonBranchSessionResult;
      },
      120_000,
    );
  }

  async createSideTaskSession(
    sessionId: string,
    req: SideTaskSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonSideTaskSession> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/side-task`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({
          ...(req.name !== undefined ? { name: req.name } : {}),
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/side-task');
        }
        return (await res.json()) as DaemonSideTaskSession;
      },
    );
  }

  async forkSession(
    sessionId: string,
    req: ForkSessionRequest,
    clientId?: string,
  ): Promise<DaemonForkSessionResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/fork`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({ directive: req.directive }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/fork');
        }
        return (await res.json()) as DaemonForkSessionResult;
      },
    );
  }

  /**
   * Send a prompt from `sessionId` to another session: a new one, in its own
   * workspace or another registered one, or any other active session there.
   * The target reports back to `sessionId` when its turn finishes.
   *
   * 日本語
   * `sessionId` から別のセッションへプロンプトを送る: 新しいセッション（自分のワークスペースまたは
   * 他の登録済みワークスペース）か、そこにある他の稼働中セッション。送り先はターンが終わると
   * `sessionId` に結果を報告する。
   */
  async sendToSubSession(
    sessionId: string,
    req: SendToSubSessionRequest,
    clientId?: string,
  ): Promise<DaemonSubSessionSendResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/sub-sessions`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({
          prompt: req.prompt,
          ...(req.workspace !== undefined ? { workspace: req.workspace } : {}),
          ...(req.targetSessionId !== undefined
            ? { targetSessionId: req.targetSessionId }
            : {}),
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/sub-sessions');
        }
        return (await res.json()) as DaemonSubSessionSendResult;
      },
      // The daemon may spawn or restore the session before answering.
      // デーモンは応答する前にセッションを起動または復元することがある（そのため起動用のタイムアウトを使う）。
      this.resolveSessionSpawnTimeoutMs(),
    );
  }

  async sessionContext(
    sessionId: string,
    clientId?: string,
  ): Promise<DaemonSessionContextStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/context`,
      { headers: this.headers({}, clientId) },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /session/:id/context');
        }
        return (await res.json()) as DaemonSessionContextStatus;
      },
    );
  }

  /**
   * Read one live session's runtime status and optional persisted
   * summary metadata.
   *
   * 日本語
   * 稼働中セッション 1 件の実行時ステータスと、任意で永続化済みの要約メタデータを読む。
   */
  async sessionStatus(
    sessionId: string,
    clientId?: string,
  ): Promise<DaemonSessionSummary> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/status`,
      { headers: this.headers({}, clientId) },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /session/:id/status');
        }
        return (await res.json()) as DaemonSessionSummary;
      },
    );
  }

  async sessionContextUsage(
    sessionId: string,
    opts: { detail?: boolean } = {},
    clientId?: string,
  ): Promise<DaemonSessionContextUsageStatus> {
    const params = new URLSearchParams();
    if (opts.detail === true) params.set('detail', 'true');
    const query = params.toString();
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/context-usage${
        query ? `?${query}` : ''
      }`,
      { headers: this.headers({}, clientId) },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /session/:id/context-usage');
        }
        return (await res.json()) as DaemonSessionContextUsageStatus;
      },
    );
  }

  async sessionSupportedCommands(
    sessionId: string,
    clientId?: string,
  ): Promise<DaemonSessionSupportedCommandsStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/supported-commands`,
      { headers: this.headers({}, clientId) },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'GET /session/:id/supported-commands',
          );
        }
        return (await res.json()) as DaemonSessionSupportedCommandsStatus;
      },
    );
  }

  async sessionTasks(
    sessionId: string,
    clientId?: string,
    opts: { includeSubSessions?: boolean } = {},
  ): Promise<DaemonSessionTasksStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/tasks${opts.includeSubSessions ? '?includeSubSessions=true' : ''}`,
      { headers: this.headers({}, clientId) },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /session/:id/tasks');
        }
        return (await res.json()) as DaemonSessionTasksStatus;
      },
    );
  }

  async sessionTaskRuntime(
    sessionId: string,
    taskId: string,
    clientId?: string,
  ): Promise<DaemonSessionTaskRuntimeStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/tasks/${urlEncode(taskId)}/runtime`,
      { headers: this.headers({}, clientId) },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'GET /session/:id/tasks/:taskId/runtime',
          );
        }
        return (await res.json()) as DaemonSessionTaskRuntimeStatus;
      },
    );
  }

  async sessionAgents(
    sessionId: string,
    clientId?: string,
    signal?: AbortSignal,
  ): Promise<DaemonSessionAgentsStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/agents`,
      { headers: this.headers({}, clientId), signal },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /session/:id/agents');
        }
        return (await res.json()) as DaemonSessionAgentsStatus;
      },
    );
  }

  async sessionAgentTrace(
    sessionId: string,
    opts: {
      rootAgentId?: string;
      clientId?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<DaemonAgentTrace> {
    const query = new URLSearchParams();
    if (opts.rootAgentId) {
      query.set('rootAgentId', opts.rootAgentId);
    }
    const suffix = query.size > 0 ? `?${query}` : '';
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/agent-trace${suffix}`,
      { headers: this.headers({}, opts.clientId), signal: opts.signal },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /session/:id/agent-trace');
        }
        return (await res.json()) as DaemonAgentTrace;
      },
    );
  }

  async sessionWorkflowTasks(
    sessionId: string,
    clientId?: string,
  ): Promise<DaemonSessionWorkflowTasksStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/tasks?includeWorkflows=true`,
      { headers: this.headers({}, clientId) },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /session/:id/tasks');
        }
        return (await res.json()) as DaemonSessionWorkflowTasksStatus;
      },
    );
  }

  async sessionSavedWorkflow(
    sessionId: string,
    name: string,
    clientId?: string,
  ): Promise<DaemonSessionSavedWorkflowStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/saved-workflows/${urlEncode(name)}`,
      { headers: this.headers({}, clientId) },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'GET /session/:id/saved-workflows/:name',
          );
        }
        return (await res.json()) as DaemonSessionSavedWorkflowStatus;
      },
    );
  }

  async sessionLspStatus(
    sessionId: string,
    clientId?: string,
  ): Promise<DaemonSessionLspStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/lsp`,
      { headers: this.headers({}, clientId) },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /session/:id/lsp');
        }
        return (await res.json()) as DaemonSessionLspStatus;
      },
    );
  }

  async sessionTaskCancel(
    sessionId: string,
    taskId: string,
    kind: DaemonSessionCancelableTaskKind,
    clientId?: string,
    source?: 'cron' | 'wakeup',
  ): Promise<{ cancelled: boolean }> {
    return await this.sessionTaskMutation<{ cancelled: boolean }>(
      sessionId,
      taskId,
      'cancel',
      { kind, ...(source ? { source } : {}) },
      clientId,
    );
  }

  /**
   * Control a workflow run, or start a new one. `taskId` is the run id for the
   * control actions, the definition name for `run-saved`, and the caller's own
   * start key for `run-script` — two concurrent starts under one key start one
   * run. `input` is read by the two start actions only.
   *
   * 日本語
   * ワークフロー（workflow）の実行を制御する、または新しく開始する。`taskId` の意味はアクションで異なる:
   * 制御系アクションでは実行 ID、`run-saved` では定義名、`run-script` では呼び出し側が決める開始キー
   * （同じキーで同時に 2 回開始しても実行は 1 つだけ）。`input` を読むのは 2 つの開始アクションだけ。
   */
  async sessionWorkflowTaskAction(
    sessionId: string,
    taskId: string,
    action:
      | 'pause'
      | 'resume'
      | 'retry'
      | 'rerun'
      | 'delete-history'
      | 'run-saved'
      | 'run-script',
    clientId?: string,
    input?: DaemonWorkflowActionInput,
  ): Promise<{
    changed: boolean;
    status?: DaemonSessionWorkflowTaskStatus['status'];
    taskId?: string;
  }> {
    return await this.sessionTaskMutation<{
      changed: boolean;
      status?: DaemonSessionWorkflowTaskStatus['status'];
      taskId?: string;
    }>(
      sessionId,
      taskId,
      'workflow-action',
      {
        action,
        // Sent only when supplied, so a control action's body is what it was
        // before start input existed.
        // 指定されたときだけ送る。こうすれば制御系アクションの本体は、開始入力が導入される前と同じになる。
        ...(input?.args !== undefined ? { args: input.args } : {}),
        ...(input?.sourceRef !== undefined
          ? { sourceRef: input.sourceRef }
          : {}),
        ...(input?.script !== undefined ? { script: input.script } : {}),
      },
      clientId,
    );
  }

  private async sessionTaskMutation<T>(
    sessionId: string,
    taskId: string,
    route: 'cancel' | 'workflow-action',
    body: object,
    clientId?: string,
  ): Promise<T> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/tasks/${urlEncode(taskId)}/${route}`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(body),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            `POST /session/:id/tasks/:taskId/${route}`,
          );
        }
        return (await res.json()) as T;
      },
    );
  }

  sessionGoalClear(
    sessionId: string,
    clientId?: string,
  ): Promise<{ cleared: boolean; condition?: string }> {
    return this.jsonRequest<{ cleared: boolean; condition?: string }>(
      `/session/${urlEncode(sessionId)}/goal/clear`,
      'POST /session/:id/goal/clear',
      { method: 'POST', body: {}, clientId },
    );
  }

  sessionGoal(
    sessionId: string,
    clientId?: string,
  ): Promise<GoalStateResponse> {
    return this.jsonRequest<GoalStateResponse>(
      `/session/${urlEncode(sessionId)}/goal`,
      'GET /session/:id/goal',
      { clientId },
    );
  }

  sessionGoalControl(
    sessionId: string,
    request: GoalControlRequest,
    clientId?: string,
  ): Promise<GoalStateResponse> {
    return this.jsonRequest<GoalStateResponse>(
      `/session/${urlEncode(sessionId)}/goal`,
      'POST /session/:id/goal',
      { method: 'POST', body: request, clientId },
    );
  }

  async sessionStats(
    sessionId: string,
    clientId?: string,
  ): Promise<DaemonSessionStatsStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/stats`,
      { headers: this.headers({}, clientId) },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /session/:id/stats');
        }
        return (await res.json()) as DaemonSessionStatsStatus;
      },
    );
  }

  /**
   * Shared transport for `loadSession` / `resumeSession`. Both routes
   * share an identical wire shape (POST /session/:id/{load|resume}
   * with optional `cwd` body) and identical error envelopes from the
   * daemon, so they collapse into a single fetch path that only
   * differs in the URL suffix and the route name reported on errors.
   *
   * 日本語
   * `loadSession` / `resumeSession` の共通の通信処理。両ルートは通信上の形（POST /session/:id/{load|resume}、
   * 任意の `cwd` を含む本体）もデーモンからのエラー形式も同一なので、URL の末尾とエラー時に報告する
   * ルート名だけが異なる 1 つの fetch 経路にまとめている。
   * 【補足】load は過去の履歴を再生（replay）してクライアントに流し直し、resume は再生せずに状態だけを復元する。
   */
  private async restoreSession(
    action: 'load' | 'resume',
    sessionId: string,
    req: RestoreSessionRequest,
    clientId?: string,
  ): Promise<DaemonRestoredSession> {
    let sourceType = req.sourceType;
    let sourceId = req.sourceId;
    if (req.sourceType !== undefined || req.sourceId !== undefined) {
      try {
        await this.requireCapability('session_source_metadata');
      } catch (error) {
        if (!(error instanceof DaemonCapabilityMissingError)) {
          throw error;
        }
        sourceType = undefined;
        sourceId = undefined;
      }
    }
    const timeoutMs = this.resolveRestoreTimeoutMs(req.timeoutMs);
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/${action}`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({
          cwd: req.workspaceCwd,
          ...(req.approvalMode !== undefined
            ? { approvalMode: req.approvalMode }
            : {}),
          ...(action === 'load' && req.historyPageSize !== undefined
            ? { historyPageSize: req.historyPageSize }
            : {}),
          ...(action === 'load' && req.compactedReplayMode !== undefined
            ? { compactedReplayMode: req.compactedReplayMode }
            : {}),
          ...(action === 'load' && req.liveReplayMode !== undefined
            ? { liveReplayMode: req.liveReplayMode }
            : {}),
          ...(sourceType !== undefined ? { sourceType } : {}),
          ...(sourceId !== undefined ? { sourceId } : {}),
        }),
        signal: req.signal,
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, `POST /session/:id/${action}`);
        }
        return (await res.json()) as DaemonRestoredSession;
      },
      timeoutMs,
    );
  }

  private resolveRestoreTimeoutMs(
    perRequestTimeoutMs: number | undefined,
  ): number {
    if (perRequestTimeoutMs !== undefined) {
      if (
        !Number.isFinite(perRequestTimeoutMs) ||
        !Number.isInteger(perRequestTimeoutMs) ||
        perRequestTimeoutMs < 0
      ) {
        throw new TypeError(
          'RestoreSessionRequest.timeoutMs must be a non-negative integer',
        );
      }
      return perRequestTimeoutMs > MAX_TIMER_DELAY_MS ? 0 : perRequestTimeoutMs;
    }
    return this.resolveSessionOperationTimeoutMs();
  }

  /**
   * Deadline for a request the daemon answers only after an ACP child
   * handshake, sized from `limits.sessionRestoreTimeoutMs`. That field is the
   * restore knob: the daemon derives it from its initialize timeout, but an
   * operator may pin it lower, so for a spawn it hints at the handshake cost
   * rather than bounding it. A client that creates before ever reading
   * capabilities has no advertised value to size from and falls back to
   * `DEFAULT_SESSION_RESTORE_TIMEOUT_MS`. Restore uses the result as-is;
   * create and worktree reset go through `resolveSessionSpawnTimeoutMs`, which
   * floors it.
   *
   * 日本語
   * ACP 子プロセスのハンドシェイク後にしかデーモンが応答しないリクエストの期限。
   * `limits.sessionRestoreTimeoutMs` から決める。この値は本来「復元」用の設定値: デーモンは初期化タイムアウトから
   * 導出するが、運用者が低く固定することもあるので、起動（spawn）にとってはハンドシェイクのコストの目安であって
   * 上限ではない。capabilities を一度も読まずに作成するクライアントには導出元の値が無いので、
   * `DEFAULT_SESSION_RESTORE_TIMEOUT_MS` にフォールバックする。復元はこの結果をそのまま使い、
   * 作成とワークツリーリセットは下限を設ける `resolveSessionSpawnTimeoutMs` を経由する。
   */
  private resolveSessionOperationTimeoutMs(): number {
    if (this.hasExplicitFetchTimeout) {
      return this.fetchTimeoutMs > MAX_TIMER_DELAY_MS ? 0 : this.fetchTimeoutMs;
    }
    const derived = this.cachedSessionRestoreTimeoutMs
      ? this.cachedSessionRestoreTimeoutMs + SESSION_RESTORE_TIMEOUT_HEADROOM_MS
      : DEFAULT_SESSION_RESTORE_TIMEOUT_MS;
    return derived > MAX_TIMER_DELAY_MS ? 0 : derived;
  }

  /**
   * Deadline for the two routes that spawn an ACP child: create and worktree
   * reset. An operator may pin `--session-restore-timeout-ms` well below the
   * spawn cost `--initialize-timeout-ms` allows, and that restore knob measures
   * different work, so floor the derived budget at the generic request deadline
   * these routes used before: a short restore budget must not shorten a create.
   * Restore keeps the unfloored budget, where pinning it low is deliberate.
   *
   * An explicit client deadline is returned verbatim, so the operator's own
   * value reaches `fetchWithTimeout` unchanged — an explicit `0` asks for no
   * deadline. (`resolveSessionOperationTimeoutMs` also maps an explicit value
   * above `MAX_TIMER_DELAY_MS` onto `0`, so that over-ceiling case stays
   * unbounded; it is pre-existing and out of scope here.) A *derived* `0`
   * means something else:
   * `resolveSessionOperationTimeoutMs` returns it when the advertised budget
   * plus headroom overflowed `MAX_TIMER_DELAY_MS`, and `fetchWithTimeout` reads
   * it as the same "no deadline", so the spawn would arm no timer and attach no
   * AbortSignal, leaving a stalled daemon free to retain the create or worktree
   * reset for the process lifetime. Clamp that overflow to `MAX_TIMER_DELAY_MS`
   * — the largest delay a timer can express — so a derived deadline is bounded
   * on these two routes. Restore is deliberately exempt: `resolveRestoreTimeoutMs`
   * forwards the same derived `0` into `fetchWithTimeout`, so `loadSession` and
   * `resumeSession` stay unbounded under an over-ceiling
   * `--session-restore-timeout-ms`, which #14622 requires ("Restore must keep
   * its `0` pass-through"). The bound below covers the spawn routes only.
   *
   * 日本語
   * ACP 子プロセスを起動する 2 つのルート（作成とワークツリーリセット）の期限。運用者は
   * `--session-restore-timeout-ms` を、`--initialize-timeout-ms` が許す起動コストよりずっと低く固定することがあり、
   * しかもこの復元用の設定は別の作業を計るものなので、導出した予算に、これらのルートが以前使っていた
   * 汎用のリクエスト期限という下限を設ける: 短い復元予算で作成が短くなってはならない。
   * 復元は下限なしの予算を使う。そこで低く固定するのは意図的だから。
   *
   * 明示されたクライアント期限はそのまま返すので、運用者自身の値が変更されずに `fetchWithTimeout` に届く —
   * 明示的な `0` は期限なしを意味する。（`resolveSessionOperationTimeoutMs` は `MAX_TIMER_DELAY_MS` を超える
   * 明示値も `0` に変換するので、上限超えの場合も無制限のまま。これは以前からの挙動で、ここでは対象外。）
   * 一方、*導出された* `0` は別の意味を持つ: `resolveSessionOperationTimeoutMs` は、告知された予算 + 余裕が
   * `MAX_TIMER_DELAY_MS` を溢れたときにこれを返し、`fetchWithTimeout` はそれを同じく「期限なし」と読む。
   * すると起動はタイマーも AbortSignal も付けずに行われ、止まったデーモンが作成やワークツリーリセットを
   * プロセスの寿命いっぱい握り続け得る。そこで溢れた分は `MAX_TIMER_DELAY_MS`（タイマーで表せる最大の遅延）に
   * 丸め、この 2 ルートでは導出された期限が必ず有限になるようにする。復元は意図的に例外:
   * `resolveRestoreTimeoutMs` は同じ導出 `0` を `fetchWithTimeout` に渡すので、上限超えの
   * `--session-restore-timeout-ms` の下では `loadSession` と `resumeSession` は無制限のまま。これは #14622 の
   * 要件（「復元は `0` の素通しを維持すること」）。下の上限処理は起動系ルートだけが対象。
   * 【補足】MAX_TIMER_DELAY_MS = 2^31-1 ミリ秒（約 24.8 日）。これを超える値を setTimeout に渡すと
   * Node.js/ブラウザでは即時発火してしまうため、この値が実質的な上限になる。
   */
  private resolveSessionSpawnTimeoutMs(): number {
    const timeoutMs = this.resolveSessionOperationTimeoutMs();
    if (this.hasExplicitFetchTimeout) {
      return timeoutMs;
    }
    if (timeoutMs === 0) {
      return MAX_TIMER_DELAY_MS;
    }
    return Math.max(timeoutMs, DEFAULT_FETCH_TIMEOUT_MS);
  }

  /**
   * Change the approval mode of a live session.
   * The daemon applies the change in the ACP child's per-session
   * `Config` and publishes an `approval_mode_changed` event. Pass
   * `opts.persist: true` to also write `tools.approvalMode` to the
   * workspace settings file. Without it, the change remains session-local
   * and is restored from that session's transcript when recording is
   * available, without polluting the user's host settings.
   *
   * Pre-flight `caps.features.session_approval_mode_control` before
   * calling — older daemons reject the route with 404.
   *
   * The trust-folder gate inside core's `setApprovalMode` rejects
   * privileged modes in untrusted folders; the route surfaces that
   * with HTTP 403 + `errorKind: 'auth_env_error'`.
   *
   * 日本語
   * 稼働中セッションの承認モード（approval mode）を変更する。
   * デーモンは ACP 子プロセスのセッション単位の `Config` に変更を適用し、`approval_mode_changed` イベントを配信する。
   * `opts.persist: true` を渡すと、ワークスペースの設定ファイルにも `tools.approvalMode` を書き込む。
   * 指定しなければ変更はセッション内だけに留まり、記録が有効ならそのセッションのトランスクリプトから
   * 復元される。ユーザーのホスト設定は汚さない。
   *
   * 呼ぶ前に `caps.features.session_approval_mode_control` を確認すること — 古いデーモンはこのルートを 404 で拒否する。
   *
   * core の `setApprovalMode` にある信頼フォルダ（trust folder）のゲートは、信頼されていないフォルダでの
   * 特権モードを拒否する。ルートはそれを HTTP 403 + `errorKind: 'auth_env_error'` として返す。
   */
  async setSessionApprovalMode(
    sessionId: string,
    mode: DaemonApprovalMode,
    opts?: { persist?: boolean; clientId?: string; planMode?: boolean },
  ): Promise<DaemonApprovalModeResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/approval-mode`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify({
          mode,
          ...(opts?.planMode !== undefined ? { planMode: opts.planMode } : {}),
          ...(opts?.persist === true ? { persist: true } : {}),
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/approval-mode');
        }
        return (await res.json()) as DaemonApprovalModeResult;
      },
    );
  }

  async getMessageGroups(
    sessionId: string,
  ): Promise<DaemonMessageGroupsSnapshot> {
    return this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/message-groups`,
      { method: 'GET', headers: this.headers() },
      async (res) => {
        if (!res.ok)
          throw await this.failOnError(res, 'GET /session/:id/message-groups');
        return (await res.json()) as DaemonMessageGroupsSnapshot;
      },
      undefined,
      'rest',
    );
  }

  async deleteMessageGroups(
    sessionId: string,
    snapshot: string,
    groupIds: string[],
    clientId?: string,
  ): Promise<DaemonDeleteMessageGroupsResult> {
    return this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/messages/delete`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({ snapshot, groupIds }),
      },
      async (res) => {
        if (!res.ok)
          throw await this.failOnError(
            res,
            'POST /session/:id/messages/delete',
          );
        return (await res.json()) as DaemonDeleteMessageGroupsResult;
      },
      undefined,
      'rest',
    );
  }

  async getRewindSnapshots(
    sessionId: string,
  ): Promise<{ snapshots: DaemonRewindSnapshotInfo[] }> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/rewind/snapshots`,
      { method: 'GET', headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'GET /session/:id/rewind/snapshots',
          );
        }
        return (await res.json()) as { snapshots: DaemonRewindSnapshotInfo[] };
      },
      undefined,
      'rest',
    );
  }

  async rewindSession(
    sessionId: string,
    promptId: string,
    opts?: { clientId?: string; rewindFiles?: boolean },
  ): Promise<DaemonRewindResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/rewind`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify({
          promptId,
          ...(opts?.rewindFiles !== undefined
            ? { rewindFiles: opts.rewindFiles }
            : {}),
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/rewind');
        }
        return (await res.json()) as DaemonRewindResult;
      },
      undefined,
      'rest',
    );
  }

  /**
   * Generate a one-sentence "where did I leave off"
   * recap of the session. Wraps `generateSessionRecap` (core/services/
   * sessionRecap.ts) via an ACP control-channel ext-method, so the
   * summary is computed against the active LlmClient chat history
   * inside the daemon's ACP child.
   *
   * Non-strict mutation gate — posture matches `/session/:id/prompt`
   * (the route costs tokens but mutates no state). Calls `_fetch`
   * directly without the per-call `fetchTimeoutMs` wrapper because the
   * underlying side-query can take longer than the default 30s under
   * a slow model. Older daemons (pre-recap support) return 404 —
   * pre-flight `caps.features.session_recap` before calling.
   *
   * Cancellation: the optional `signal` aborts only the LOCAL HTTP
   * fetch. It does NOT propagate to the daemon — the bridge-side wait
   * continues until the 60s `SESSION_RECAP_TIMEOUT_MS` backstop, and
   * the side-query inside the ACP child always runs to completion (no
   * cross-process abort plumbing in v1). A future request-id-based
   * cancel ext-method will plumb a real signal end-to-end if/when the
   * bandwidth cost justifies it.
   *
   * `recap` may be `null` on too-short histories or transient model
   * failures (a 200 response with `recap: null`), per the best-effort
   * contract of the core helper.
   *
   * 日本語
   * セッションの「どこまでやったか」を 1 文で要約（recap）させる。`generateSessionRecap`
   * （core/services/sessionRecap.ts）を ACP の制御チャネルの拡張メソッド経由で呼ぶので、要約は
   * デーモンの ACP 子プロセス内で、稼働中の LlmClient のチャット履歴をもとに計算される。
   *
   * 変更系ゲートは非厳格 — 姿勢は `/session/:id/prompt` と同じ（トークンを消費するが状態は変えない）。
   * 遅いモデルでは裏のサイドクエリが既定の 30 秒より長くかかり得るので、呼び出しごとの `fetchTimeoutMs`
   * ラッパーを使わずに `_fetch` を直接呼ぶ。recap 非対応の古いデーモンは 404 を返す —
   * 呼ぶ前に `caps.features.session_recap` を確認すること。
   *
   * キャンセル: 任意の `signal` が中断するのはローカルの HTTP fetch だけ。デーモンには伝わらない —
   * ブリッジ側の待機は 60 秒の `SESSION_RECAP_TIMEOUT_MS` という安全策まで続き、ACP 子プロセス内の
   * サイドクエリは常に最後まで実行される（v1 ではプロセスをまたぐ中断の仕組みが無い）。将来、帯域コストに
   * 見合うならリクエスト ID ベースのキャンセル用拡張メソッドで、端から端まで本物のシグナルを通す予定。
   *
   * 履歴が短すぎる場合やモデルの一時的な失敗では、core ヘルパーのベストエフォートの取り決めに従い、
   * `recap` が `null` になり得る（`recap: null` の 200 レスポンス）。
   */
  async recapSession(
    sessionId: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): Promise<DaemonSessionRecapResult> {
    const res = await this.transport.fetch(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/recap`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: '{}',
        signal: opts?.signal,
      },
    );
    if (!res.ok) throw await this.failOnError(res, 'POST /session/:id/recap');
    return (await res.json()) as DaemonSessionRecapResult;
  }

  /**
   * Ask a live session's Mods for a transcript row over REST. Check for
   * `session_mod_rows` in `capabilities.features` before calling. The daemon
   * waits for the row's `ui.render` hooks, which can take as long as a model
   * call. `signal` aborts only the local fetch.
   *
   * 日本語
   * 稼働中セッションの Mod に、REST でトランスクリプトの 1 行（row）を問い合わせる。呼ぶ前に
   * `capabilities.features` に `session_mod_rows` があるか確認すること。デーモンはその行の `ui.render` フックを待つので、
   * モデル呼び出しと同じくらい時間がかかることがある。`signal` が中断するのはローカルの fetch だけ。
   */
  async askSessionModRow(
    sessionId: string,
    row: DaemonModRow,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): Promise<DaemonModRowAnswer> {
    const res = await this._fetch(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/mod-row`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify(row),
        signal: opts?.signal,
      },
    );
    if (!res.ok) throw await this.failOnError(res, 'POST /session/:id/mod-row');
    return (await res.json()) as DaemonModRowAnswer;
  }

  async *generateSessionContent(
    sessionId: string,
    prompt: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): AsyncGenerator<DaemonSessionGenerationEvent> {
    yield* this.generateContentEvents(
      `/session/${urlEncode(sessionId)}/generate`,
      'POST /session/:id/generate',
      { prompt },
      opts,
      parseSessionGenerationEvent,
      false,
    );
  }

  /**
   * Stream answer snapshots; reconnects resume the same model request.
   * Callers must preflight `capabilities.features` for `session_btw_stream`.
   *
   * 日本語
   * 回答のスナップショットをストリームで受け取る。再接続すると同じモデルリクエストの続きから再開する。
   * 呼び出し側は `capabilities.features` に `session_btw_stream` があるか事前確認する必要がある。
   * 【補足】`async *` は非同期ジェネレーター（async generator）。呼び出し側は `for await (const x of ...)` で
   * 値を 1 つずつ受け取る（Java の Iterator を非同期にしたようなもの）。
   */
  async *streamSessionBtw(
    sessionId: string,
    question: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): AsyncGenerator<DaemonSessionBtwStreamEvent> {
    opts?.signal?.throwIfAborted();
    const requestId = createDaemonRequestId();
    const url = `${this.baseUrl}/session/${urlEncode(sessionId)}/btw/stream`;
    let resume = false;
    let terminal = false;
    let retryDelay = 1_000;
    let reconnectDeadline: number | undefined;
    let lastReconnectError: unknown;
    try {
      while (true) {
        opts?.signal?.throwIfAborted();
        if (reconnectDeadline !== undefined && Date.now() >= reconnectDeadline)
          throw lastReconnectError;
        const connection = new AbortController();
        const signal = opts?.signal
          ? composeAbortSignals([opts.signal, connection.signal])
          : connection.signal;
        let timer: ReturnType<typeof setTimeout>;
        const armTimeout = () => {
          clearTimeout(timer);
          timer = setTimeout(
            () => {
              connection.abort(
                new DOMException('BTW connection timed out', 'TimeoutError'),
              );
            },
            Math.min(
              45_000,
              reconnectDeadline === undefined
                ? 45_000
                : Math.max(1, reconnectDeadline - Date.now()),
            ),
          );
        };
        armTimeout();
        try {
          const res = await this._fetch(url, {
            method: 'POST',
            headers: this.headers(
              {
                'Content-Type': 'application/json',
                Accept: 'text/event-stream',
              },
              opts?.clientId,
            ),
            body: JSON.stringify({
              question,
              requestId,
              ...(resume ? { resume: true } : {}),
            }),
            signal,
          });
          if (!res.ok)
            throw await this.failOnError(res, 'POST /session/:id/btw/stream');
          resume = true;
          if (!res.body)
            throw new SseFramingError('BTW response body is missing');
          const body = res.body.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              transform(chunk, controller) {
                armTimeout();
                controller.enqueue(chunk);
              },
            }),
          );
          for await (const raw of parseSseStream(body, signal)) {
            const event = raw as unknown as Record<string, unknown>;
            if (
              !event ||
              typeof event !== 'object' ||
              Array.isArray(event) ||
              event['v'] !== 1 ||
              event['requestId'] !== requestId ||
              !(
                ((event['type'] === 'answer' || event['type'] === 'done') &&
                  typeof event['answer'] === 'string') ||
                (event['type'] === 'error' &&
                  typeof event['code'] === 'string' &&
                  typeof event['message'] === 'string')
              )
            ) {
              throw new SseFramingError('Invalid BTW stream event');
            }
            reconnectDeadline = undefined;
            armTimeout();
            retryDelay = 1_000;
            terminal = event['type'] === 'done' || event['type'] === 'error';
            yield event as unknown as DaemonSessionBtwStreamEvent;
            if (terminal) return;
          }
          throw new Error('BTW stream ended before completion');
        } catch (error) {
          opts?.signal?.throwIfAborted();
          if (
            error instanceof SseFramingError ||
            (error instanceof DaemonHttpError &&
              error.status !== 408 &&
              error.status !== 429 &&
              error.status < 500) ||
            (reconnectDeadline !== undefined && Date.now() >= reconnectDeadline)
          )
            throw error;
          lastReconnectError = error;
          reconnectDeadline ??= Date.now() + 60_000;
        } finally {
          clearTimeout(timer!);
          connection.abort();
        }
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            clearTimeout(timer);
            reject(opts?.signal?.reason);
          };
          const timer = setTimeout(
            () => {
              opts?.signal?.removeEventListener('abort', onAbort);
              resolve();
            },
            Math.min(retryDelay, Math.max(0, reconnectDeadline! - Date.now())),
          );
          opts?.signal?.addEventListener('abort', onAbort, { once: true });
          if (opts?.signal?.aborted) onAbort();
        });
        retryDelay = Math.min(retryDelay * 2, 5_000);
      }
    } finally {
      if (!terminal) {
        void this._fetch(`${url}/${urlEncode(requestId)}`, {
          method: 'DELETE',
          headers: this.headers({}, opts?.clientId),
          signal: abortTimeout(5_000),
        }).catch(() => undefined);
      }
    }
  }

  async btwSession(
    sessionId: string,
    question: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): Promise<DaemonSessionBtwResult> {
    const res = await this.transport.fetch(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/btw`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify({ question }),
        signal: opts?.signal,
      },
    );
    if (!res.ok) throw await this.failOnError(res, 'POST /session/:id/btw');
    return (await res.json()) as DaemonSessionBtwResult;
  }

  // 【補足】セッションに添付ファイル（最大 8 MiB）をアップロードする。512 KiB を超え、かつデーモンが
  // `session_attachment_chunk_upload` に対応していれば、分割（chunk）アップロード（uploadAttachmentChunks）を使う。
  async uploadSessionAttachment(
    sessionId: string,
    data: Blob,
    name: string,
    mimeType: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): Promise<DaemonSessionAttachmentReference> {
    opts?.signal?.throwIfAborted();
    if (data.size > 8 * 1024 * 1024) {
      throw new RangeError('Session attachments must not exceed 8 MiB');
    }
    if (data.size > 512 * 1024) {
      let chunked: boolean;
      try {
        chunked = await this.supportsAttachmentChunks(opts?.signal);
      } catch (error) {
        opts?.signal?.throwIfAborted();
        throw new DaemonAttachmentUploadError(error);
      }
      if (chunked)
        return this.uploadAttachmentChunks(
          sessionId,
          data,
          name,
          mimeType,
          opts,
        );
    }
    opts?.signal?.throwIfAborted();
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/attachments?name=${urlEncode(name)}`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': mimeType }, opts?.clientId),
        body: data,
        signal: opts?.signal,
      },
      async (res) => {
        if (!res.ok) {
          const error = await this.failOnError(
            res,
            'POST /session/:id/attachments',
          );
          if (
            error.status === 413 &&
            (typeof error.body !== 'object' || error.body === null)
          ) {
            error.message +=
              '; a reverse proxy request-body limit may be rejecting this attachment';
          }
          throw error;
        }
        return (await res.json()) as DaemonSessionAttachmentReference;
      },
      undefined,
      'rest',
    );
  }

  // 【補足】デーモンが分割アップロードに対応しているかを判定する。結果は 60 秒キャッシュし、
  // 同時に複数呼ばれても `/capabilities` へのリクエストは 1 本だけにまとめる（attachmentCapabilitiesRequest を共有）。
  private async supportsAttachmentChunks(
    signal?: AbortSignal,
  ): Promise<boolean> {
    signal?.throwIfAborted();
    if (
      this.attachmentCapabilities &&
      this.attachmentCapabilities.expiresAt > Date.now()
    ) {
      return this.attachmentCapabilities.chunked;
    }
    if (!this.attachmentCapabilitiesRequest) {
      const generation = this.attachmentCapabilitiesGeneration;
      const request = this.fetchWithTimeout(
        `${this.baseUrl}/capabilities`,
        { headers: this.headers() },
        async (res) => {
          if (!res.ok) throw await this.failOnError(res, 'GET /capabilities');
          const body: unknown = await res.json();
          if (
            !body ||
            typeof body !== 'object' ||
            !('features' in body) ||
            !Array.isArray(body.features) ||
            !body.features.every(
              (feature: unknown) => typeof feature === 'string',
            )
          ) {
            throw new Error('Invalid attachment capabilities response');
          }
          const chunked = body.features.includes(
            'session_attachment_chunk_upload',
          );
          if (generation === this.attachmentCapabilitiesGeneration) {
            this.attachmentCapabilities = {
              chunked,
              expiresAt: Date.now() + CAPABILITY_PREFLIGHT_TTL_MS,
            };
          }
          return chunked;
        },
        undefined,
        'rest',
      );
      this.attachmentCapabilitiesRequest = request;
      const clearRequest = () => {
        if (this.attachmentCapabilitiesRequest === request) {
          this.attachmentCapabilitiesRequest = undefined;
        }
      };
      void request.then(clearRequest, clearRequest);
    }
    return waitForAttachmentRequest(this.attachmentCapabilitiesRequest, signal);
  }

  // 【補足】添付ファイルのアップロードの同時実行数を最大 2 本に制限する簡易セマフォ（semaphore）。
  // 空きが無ければ attachmentUploadQueue に並んで待ち、解放（releaseAttachmentUpload）時に先頭を起こす。
  // 待機中に中断された場合はキューから自分を取り除く（既に起こされていた場合は枠を返す）。
  private async acquireAttachmentUpload(
    signal?: AbortSignal,
  ): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.activeAttachmentUploads >= 2) {
      let enter!: () => void;
      const ready = new Promise<void>((resolve) => {
        enter = resolve;
      });
      this.attachmentUploadQueue.push(enter);
      try {
        await waitForAttachmentRequest(ready, signal);
      } catch (error) {
        const index = this.attachmentUploadQueue.indexOf(enter);
        if (index >= 0) this.attachmentUploadQueue.splice(index, 1);
        else this.releaseAttachmentUpload();
        throw error;
      }
    } else {
      this.activeAttachmentUploads++;
    }
    return () => this.releaseAttachmentUpload();
  }

  private releaseAttachmentUpload(): void {
    const next = this.attachmentUploadQueue.shift();
    if (next) next();
    else this.activeAttachmentUploads--;
  }

  // 【補足】分割アップロードの本体。おおまかな流れ:
  //   1. アップロードを作成し uploadId と有効期限を得る。
  //   2. データを分割して順に送る（Retry-After 付きの失敗などは再試行する）。
  //   3. 完了を通知して添付ファイルの参照を得る。
  // 途中で失敗・中断した場合は後始末を試み、デーモンに届かなければ有効期限切れで自然に掃除される。
  private async uploadAttachmentChunks(
    sessionId: string,
    data: Blob,
    name: string,
    mimeType: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): Promise<DaemonSessionAttachmentReference> {
    let release: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let uploadId: string | undefined;
    let expiresAt = 0;
    const base = `${this.baseUrl}/session/${urlEncode(sessionId)}/attachment-uploads`;
    const deadline = new AbortController();
    const signal = opts?.signal
      ? composeAbortSignals([opts.signal, deadline.signal])
      : deadline.signal;
    const request = async (
      url: string,
      body?: BodyInit,
      create = false,
    ): Promise<unknown> => {
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        let retryAfter: number | undefined;
        try {
          return await this.fetchWithTimeout(
            url,
            {
              method: 'POST',
              headers: this.headers(
                {
                  'Content-Type': create
                    ? 'application/json'
                    : 'application/octet-stream',
                },
                opts?.clientId,
              ),
              body,
              signal,
            },
            async (res) => {
              if (!res.ok) {
                const error = await this.failOnError(
                  res,
                  'POST attachment upload',
                );
                if (
                  error.status === 413 &&
                  (typeof error.body !== 'object' || error.body === null)
                ) {
                  error.message +=
                    '; a reverse proxy request-body limit may be rejecting this attachment';
                }
                if (
                  error.status === 429 &&
                  !(
                    error.body &&
                    typeof error.body === 'object' &&
                    'code' in error.body &&
                    error.body.code === 'attachment_upload_capacity_exceeded'
                  )
                ) {
                  const value = res.headers.get('Retry-After');
                  if (value !== null && value.trim()) {
                    const delay = /^\d+(?:\.\d+)?$/.test(value.trim())
                      ? Number(value) * 1000
                      : Date.parse(value) - Date.now();
                    if (Number.isFinite(delay) && delay >= 0)
                      retryAfter = delay;
                  }
                }
                throw error;
              }
              return res.json();
            },
            undefined,
            'rest',
          );
        } catch (error) {
          signal.throwIfAborted();
          const transient =
            error instanceof DaemonHttpError
              ? [502, 503, 504].includes(error.status)
              : error instanceof TypeError ||
                (error instanceof Error &&
                  ['TimeoutError', 'AbortError'].includes(error.name));
          if (
            attempt >= 2 ||
            (retryAfter === undefined && (create || !transient))
          )
            throw error;
          const delay = retryAfter ?? 200 * (attempt + 1);
          if (delay >= expiresAt - Date.now()) throw error;
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              clearTimeout(wait);
              reject(signal.reason);
            };
            const wait = setTimeout(() => {
              signal.removeEventListener('abort', onAbort);
              resolve();
            }, delay);
            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted) {
              signal.removeEventListener('abort', onAbort);
              onAbort();
            }
          });
        }
      }
    };
    try {
      release = await this.acquireAttachmentUpload(opts?.signal);
      signal.throwIfAborted();
      expiresAt = Date.now() + 5 * 60 * 1000;
      timer = setTimeout(
        () =>
          deadline.abort(
            new DOMException(
              'Attachment upload deadline exceeded',
              'TimeoutError',
            ),
          ),
        5 * 60 * 1000,
      );
      const created = await request(
        base,
        JSON.stringify({ name, mimeType, size: data.size }),
        true,
      );
      if (
        !created ||
        typeof created !== 'object' ||
        !('uploadId' in created) ||
        typeof created.uploadId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          created.uploadId,
        )
      ) {
        throw new Error('Invalid attachment upload ID');
      }
      uploadId = created.uploadId;
      const url = `${base}/${urlEncode(uploadId)}`;
      for (let offset = 0; offset < data.size; offset += 512 * 1024) {
        const end = Math.min(offset + 512 * 1024, data.size);
        const acknowledged = await request(
          `${url}/chunks?offset=${offset}`,
          data.slice(offset, end),
        );
        if (
          !acknowledged ||
          typeof acknowledged !== 'object' ||
          !('offset' in acknowledged) ||
          acknowledged.offset !== end
        ) {
          throw new Error('Invalid attachment upload offset');
        }
      }
      const reference = await request(`${url}/complete`);
      if (
        !reference ||
        typeof reference !== 'object' ||
        !('size' in reference) ||
        reference.size !== data.size ||
        !('attachmentId' in reference) ||
        typeof reference.attachmentId !== 'string' ||
        !reference.attachmentId ||
        !('type' in reference) ||
        (reference.type !== 'image' && reference.type !== 'resource') ||
        !('mimeType' in reference) ||
        typeof reference.mimeType !== 'string'
      ) {
        throw new Error('Invalid completed attachment reference');
      }
      return reference as DaemonSessionAttachmentReference;
    } catch (error) {
      if (uploadId) {
        try {
          await this.fetchWithTimeout(
            `${base}/${urlEncode(uploadId)}`,
            {
              method: 'DELETE',
              headers: this.headers({}, opts?.clientId),
            },
            async (res) => {
              await res.body?.cancel();
            },
            2000,
            'rest',
          );
        } catch {
          /* Expiry cleans up when the daemon is unreachable. （デーモンに到達できない場合は、有効期限切れで後始末される） */
        }
      }
      opts?.signal?.throwIfAborted();
      if (
        !uploadId &&
        error instanceof DaemonHttpError &&
        error.status === 400 &&
        error.body &&
        typeof error.body === 'object' &&
        'code' in error.body &&
        error.body.code === 'invalid_client_id'
      ) {
        throw error;
      }
      throw new DaemonAttachmentUploadError(error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      release?.();
    }
  }

  async readSessionArtifactContent(
    sessionId: string,
    artifactId: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): Promise<string> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/artifacts/${urlEncode(artifactId)}/content`,
      {
        method: 'GET',
        headers: this.headers({}, opts?.clientId),
        signal: opts?.signal,
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'GET /session/:id/artifacts/:artifactId/content',
          );
        }
        return await res.text();
      },
    );
  }

  async readSessionAttachment(
    sessionId: string,
    attachmentId: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): Promise<DaemonSessionAttachmentData> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/attachments/${urlEncode(attachmentId)}`,
      {
        method: 'GET',
        headers: this.headers({}, opts?.clientId),
        signal: opts?.signal,
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'GET /session/:id/attachments/:attachmentId',
          );
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        // This package also targets browsers, where Node's Buffer is absent.
        // Chunking keeps the spread call below the engine's argument limit.
        // このパッケージはブラウザも対象で、ブラウザには Node の Buffer が無い（そのため Base64 化を自前で行う）。
        // 分割することで、下のスプレッド呼び出しがエンジンの引数の個数上限を超えないようにする。
        let binary = '';
        for (let offset = 0; offset < bytes.length; offset += 0x8000) {
          binary += String.fromCharCode(
            ...bytes.subarray(offset, offset + 0x8000),
          );
        }
        return {
          data: btoa(binary),
          mimeType:
            res.headers.get('content-type') ?? 'application/octet-stream',
        };
      },
    );
  }

  async listSessionAttachments(
    sessionId: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): Promise<DaemonSessionAttachmentReference[]> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/attachments`,
      {
        method: 'GET',
        headers: this.headers({}, opts?.clientId),
        signal: opts?.signal,
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /session/:id/attachments');
        }
        const body = (await res.json()) as { attachments?: unknown };
        return Array.isArray(body.attachments)
          ? (body.attachments as DaemonSessionAttachmentReference[])
          : [];
      },
    );
  }

  async removeSessionAttachment(
    sessionId: string,
    attachmentId: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): Promise<boolean> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/attachments/${urlEncode(attachmentId)}`,
      {
        method: 'DELETE',
        headers: this.headers({}, opts?.clientId),
        signal: opts?.signal,
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'DELETE /session/:id/attachments/:attachmentId',
          );
        }
        return ((await res.json()) as { removed?: unknown }).removed === true;
      },
    );
  }

  /**
   * Queue a user message typed while the session's turn is still running. The
   * ACP child drains it between tool batches so the model sees it before the
   * turn ends. Every accepted request is daemon-owned; a caller-supplied id
   * makes ambiguous retries idempotent. `opts.content` carries media content
   * image blocks alongside the text — pre-flight the
   * `session_attachments` capability; older daemons ignore the
   * field and drop the media.
   *
   * 日本語
   * セッションのターンがまだ実行中の間に入力されたユーザーメッセージを待ち行列に積む（mid-turn message）。
   * ACP 子プロセスはツールの実行の合間にこれを取り出すので、モデルはターンが終わる前にそれを見られる。
   * 受け付けたリクエストはすべてデーモンが所有する。呼び出し側が ID を指定すれば、曖昧な状況での再試行が冪等になる。
   * `opts.content` はテキストと一緒に画像などのメディアのコンテンツブロックを運ぶ —
   * `session_attachments` 機能を事前確認すること。古いデーモンはこのフィールドを無視してメディアを捨てる。
   */
  async enqueueMidTurnMessage(
    sessionId: string,
    message: string,
    opts?: {
      signal?: AbortSignal;
      eventDetailMode?: 'full' | 'summary';
      clientId?: string;
      messageId?: string;
      content?: PromptContentBlock[];
    },
  ): Promise<DaemonMidTurnMessageResult> {
    // Route through `fetchWithTimeout` like every other method so a hung daemon
    // can't wedge this promise forever (the caller in `actions.ts` awaits it).
    // The helper composes any caller signal with its timeout controller. Legacy
    // callers use this to cancel a push when the active turn settles.
    //
    // 日本語
    // 他のメソッドと同様に `fetchWithTimeout` を通し、止まったデーモンがこの Promise を永遠に固めないようにする
    // （`actions.ts` の呼び出し側がこれを await している）。このヘルパーは呼び出し側のシグナルとタイムアウト用の
    // コントローラーを合成する。旧来の呼び出し側は、実行中のターンが確定したときの送信取り消しにこれを使う。
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/mid-turn-message`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify({
          message,
          messageId: opts?.messageId,
          ...(opts?.eventDetailMode !== undefined
            ? { eventDetailMode: opts.eventDetailMode }
            : {}),
          ...(opts?.content && opts.content.length > 0
            ? { content: opts.content }
            : {}),
        }),
        signal: opts?.signal,
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'POST /session/:id/mid-turn-message',
          );
        }
        return (await res.json()) as DaemonMidTurnMessageResult;
      },
    );
  }

  /**
   * Ask the daemon to deliver the session's queued mid-turn messages now
   * instead of at the agent's next tool boundary: a model response that a
   * foreground turn is streaming is cut short, and once that response has
   * started a tool call, or while its tools run, the turn ends as `cancelled`
   * and the daemon promotes the messages when the prompt FIFO permits it.
   * An earlier queued prompt can take the messages at a tool boundary, or
   * they can be promoted when that prompt settles. Otherwise, as in a channel,
   * cron or background turn, the messages are delivered as without the
   * request, at a tool boundary or by promotion when the turn ends; the
   * protocol reference lists the narrow windows where neither happens.
   * `requested: true` means user messages were waiting and the agent was
   * asked, not that a response was cut. Only available when the daemon
   * advertises `session_mid_turn_send_now`.
   *
   * 日本語
   * セッションの待ち行列にあるターン中メッセージを、エージェントの次のツール境界ではなく「今すぐ」届けるよう
   * デーモンに依頼する: フォアグラウンドのターンがストリーミング中のモデル応答は打ち切られ、その応答が
   * ツール呼び出しを始めていた場合やツール実行中の場合は、ターンは `cancelled` で終わり、プロンプトの
   * FIFO が許すときにデーモンがメッセージを昇格（promote、通常のプロンプト化）させる。
   * 先に積まれたプロンプトがツール境界でメッセージを受け取ることもあるし、そのプロンプトが確定したときに
   * 昇格されることもある。それ以外（チャネル・cron・バックグラウンドのターンなど）では、このリクエストが
   * 無い場合と同じく、ツール境界で、またはターン終了時の昇格で届けられる。どちらも起きない狭い時間帯は
   * プロトコルのリファレンスに列挙されている。
   * `requested: true` は「ユーザーメッセージが待っていてエージェントに依頼した」という意味で、
   * 応答を打ち切ったことを意味しない。デーモンが `session_mid_turn_send_now` を告知している場合のみ利用可能。
   */
  async sendMidTurnMessagesNow(
    sessionId: string,
    opts?: { clientId?: string },
  ): Promise<DaemonSendMidTurnMessagesNowResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/mid-turn-messages/send-now`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: '{}',
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'POST /session/:id/mid-turn-messages/send-now',
          );
        }
        return (await res.json()) as DaemonSendMidTurnMessagesNowResult;
      },
    );
  }

  async removeMidTurnMessage(
    sessionId: string,
    messageId: string,
    opts?: { clientId?: string },
  ): Promise<DaemonRemoveMidTurnMessageResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/mid-turn-messages/${urlEncode(messageId)}`,
      {
        method: 'DELETE',
        headers: this.headers({}, opts?.clientId),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'DELETE /session/:id/mid-turn-messages/:messageId',
          );
        }
        return (await res.json()) as DaemonRemoveMidTurnMessageResult;
      },
    );
  }

  /**
   * Fetch the mid-turn reconciliation snapshot for a session: messages still
   * waiting in the daemon queue plus bounded terminal id rings.
   * Callers reconcile against this
   * instead of resending accepted messages at the idle boundary. Only available
   * when the daemon advertises `session_mid_turn_message_query` — older
   * daemons answer 404 and callers keep the legacy behavior.
   *
   * 日本語
   * セッションのターン中メッセージの照合用スナップショットを取得する: デーモンの待ち行列にまだ残っている
   * メッセージと、上限付きの終了済み ID のリング（ring buffer）。呼び出し側はアイドル境界で受け付け済みの
   * メッセージを再送する代わりに、これと突き合わせる。デーモンが `session_mid_turn_message_query` を
   * 告知している場合のみ利用可能 — 古いデーモンは 404 を返し、呼び出し側は旧来の挙動を続ける。
   */
  async getMidTurnMessages(
    sessionId: string,
    opts?: { clientId?: string; signal?: AbortSignal },
  ): Promise<DaemonMidTurnMessagesResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/mid-turn-messages`,
      {
        method: 'GET',
        headers: this.headers({}, opts?.clientId),
        signal: opts?.signal,
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'GET /session/:id/mid-turn-messages',
          );
        }
        return (await res.json()) as DaemonMidTurnMessagesResult;
      },
    );
  }

  /**
   * List prompts in the daemon's per-session pending queue. Includes the
   * currently running prompt (`state: 'running'`) and any FIFO-waiting
   * prompts (`state: 'queued'`). Returns an empty array when no prompts
   * are pending.
   *
   * 日本語
   * デーモンのセッション単位の保留中プロンプトの待ち行列を一覧する。現在実行中のプロンプト（`state: 'running'`）と、
   * FIFO で待っているプロンプト（`state: 'queued'`）を含む。保留中のプロンプトが無ければ空配列を返す。
   */
  async getPendingPrompts(
    sessionId: string,
    opts?: { clientId?: string },
  ): Promise<DaemonPendingPromptsResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/pending-prompts`,
      {
        method: 'GET',
        headers: this.headers({}, opts?.clientId),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /session/:id/pending-prompts');
        }
        return (await res.json()) as DaemonPendingPromptsResult;
      },
    );
  }

  /**
   * Remove a specific prompt from the daemon's pending queue. For queued
   * prompts this aborts them so the FIFO skips dispatch; for the running
   * prompt this triggers a cancel. Returns `{ removed: false }` when the
   * promptId is not found.
   *
   * 日本語
   * デーモンの保留中の待ち行列から特定のプロンプトを取り除く。待機中のプロンプトなら中断して FIFO が
   * 実行を飛ばすようにし、実行中のプロンプトならキャンセルを発生させる。promptId が見つからなければ
   * `{ removed: false }` を返す。
   */
  async removePendingPrompt(
    sessionId: string,
    promptId: string,
    opts?: { clientId?: string },
  ): Promise<DaemonRemovePendingPromptResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/pending-prompts/${urlEncode(promptId)}`,
      {
        method: 'DELETE',
        headers: this.headers({}, opts?.clientId),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'DELETE /session/:id/pending-prompts/:promptId',
          );
        }
        return (await res.json()) as DaemonRemovePendingPromptResult;
      },
    );
  }

  /**
   * Execute a direct daemon-side shell command for a session. The daemon must
   * be started with direct session shell enabled and either bearer auth or
   * trusted-loopback operator authority; callers must also provide a client id
   * already bound to this session.
   * Prefer `DaemonSessionClient.shellCommand()` when available because it
   * forwards the session-bound client id automatically.
   *
   * 日本語
   * セッションに対して、デーモン側で直接シェルコマンドを実行する。デーモンは「セッションの直接シェル」を
   * 有効にして起動され、かつ Bearer 認証か信頼されたループバックの運用者権限を持っている必要がある。
   * 呼び出し側も、このセッションに紐付いたクライアント ID を指定しなければならない。
   * 利用できるなら `DaemonSessionClient.shellCommand()` を優先すること。セッションに紐付いたクライアント ID を
   * 自動で転送してくれるため。
   */
  async shellCommand(
    sessionId: string,
    command: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): Promise<DaemonShellCommandResult> {
    const res = await this.transport.fetch(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/shell`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify({ command }),
        signal: opts?.signal,
      },
    );
    if (!res.ok) throw await this.failOnError(res, 'POST /session/:id/shell');
    return (await res.json()) as DaemonShellCommandResult;
  }

  /**
   * Toggle a tool name in the workspace's
   * `tools.disabled` settings list. The strict mutation gate accepts
   * trusted-loopback operator authority or listener credentials. The daemon
   * writes the settings file directly and fan-outs a `tool_toggled` event to
   * every live session SSE bus.
   *
   * Already-registered tools in active sessions are NOT retroactively
   * unregistered. The toggle takes effect on the next ACP child spawn
   * — listeners that need the live tool list to reflect the change
   * should also `POST /workspace/mcp/:server/restart` (when the tool
   * is MCP-discovered) or open a new session.
   *
   * Pre-flight `caps.features.workspace_tool_toggle` before calling.
   *
   * 日本語
   * ワークスペースの `tools.disabled` 設定リストで、ツール名の有効 / 無効を切り替える。厳格な変更系ゲートは、
   * 信頼されたループバックの運用者権限か、リスナーの認証情報を受け付ける。デーモンは設定ファイルを直接書き換え、
   * 稼働中の全セッションの SSE バスに `tool_toggled` イベントを配信する。
   *
   * 稼働中セッションで既に登録済みのツールは、さかのぼって登録解除されることは **ない**。切り替えは次に
   * ACP 子プロセスを起動したときに効く — 稼働中のツール一覧に変更を反映したいリスナーは、
   * （ツールが MCP 由来なら）`POST /workspace/mcp/:server/restart` も呼ぶか、新しいセッションを開くこと。
   *
   * 呼ぶ前に `caps.features.workspace_tool_toggle` を確認すること。
   */
  async setWorkspaceToolEnabled(
    toolName: string,
    enabled: boolean,
    opts?: { clientId?: string },
  ): Promise<DaemonToolToggleResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/tools/${urlEncode(toolName)}/enable`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify({ enabled }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'POST /workspace/tools/:name/enable',
          );
        }
        return (await res.json()) as DaemonToolToggleResult;
      },
    );
  }

  async refreshWorkspaceSkills(
    options?: { sessionIds?: string[] },
    clientId?: string,
  ): Promise<DaemonSkillRefreshResult> {
    await this.requireCapability('workspace_session_refresh');
    return this.jsonRequest<DaemonSkillRefreshResult>(
      '/workspace/skills/refresh',
      'POST /workspace/skills/refresh',
      { method: 'POST', body: options ?? {}, clientId, mode: 'rest' },
    );
  }

  /**
   * Update workspace Skill settings by name without requiring a loaded Skill.
   * Active ACP sessions refresh their skill validation and command lists before
   * the response returns; `activation` reports deferred or partial refreshes.
   *
   * Pre-flight
   * `caps.features.includes('workspace_skill_settings_toggle')` before calling.
   *
   * 日本語
   * スキル（Skill）を読み込まずに、名前でワークスペースのスキル設定を更新する。稼働中の ACP セッションは
   * レスポンスが返る前にスキルの検証とコマンド一覧を更新する。`activation` は更新が遅延したか部分的だったかを報告する。
   *
   * 呼ぶ前に `caps.features.includes('workspace_skill_settings_toggle')` を確認すること。
   */
  async setWorkspaceSkillEnabled(
    skillName: string,
    enabled: boolean,
    opts?: { clientId?: string },
  ): Promise<DaemonSkillToggleResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/skills/${urlEncode(skillName)}/enable`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify({ enabled }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'POST /workspace/skills/:name/enable',
          );
        }
        return (await res.json()) as DaemonSkillToggleResult;
      },
      undefined,
      'rest',
    );
  }

  /**
   * Update workspace Skill settings for up to 100 names in one write.
   *
   * Pre-flight
   * `caps.features.includes('workspace_skill_settings_batch_toggle')` before
   * calling.
   *
   * 日本語
   * 最大 100 個の名前について、ワークスペースのスキル設定を 1 回の書き込みで更新する。
   *
   * 呼ぶ前に `caps.features.includes('workspace_skill_settings_batch_toggle')` を確認すること。
   */
  async setWorkspaceSkillsEnabled(
    skillNames: readonly string[],
    enabled: boolean,
    opts?: { clientId?: string },
  ): Promise<DaemonSkillBatchToggleResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/skills/enable`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify({ skillNames, enabled }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/skills/enable');
        }
        return (await res.json()) as DaemonSkillBatchToggleResult;
      },
      undefined,
      'rest',
    );
  }

  /** Save User Skill preferences by exact name; runtime propagation is asynchronous. （ユーザーのスキル設定を正確な名前で保存する。実行時への反映は非同期） */
  setUserSkillsActivation(
    skillNames: readonly string[],
    activation: DaemonUserSkillActivation,
    opts?: { clientId?: string },
  ): Promise<DaemonUserSkillsActivationResult> {
    return this.jsonRequest('/skills/activation', 'PUT /skills/activation', {
      method: 'PUT',
      body: { skillNames, ...activation },
      clientId: opts?.clientId,
      mode: 'rest',
    });
  }

  installWorkspaceSkill(
    request: DaemonSkillInstallRequest,
  ): Promise<DaemonSkillMutationResult> {
    return this.jsonRequest('/workspace/skills/install', 'Skill', {
      method: 'POST',
      body: request,
      mode: 'rest',
    });
  }

  deleteWorkspaceSkill(
    skillName: string,
    scope: DaemonSkillScope,
  ): Promise<DaemonSkillMutationResult> {
    return this.jsonRequest(
      `/workspace/skills/${urlEncode(skillName)}?scope=${scope}`,
      'Skill',
      { method: 'DELETE', mode: 'rest' },
    );
  }

  installWorkspaceConfigSkill(
    request: DaemonSkillConfigInstallRequest & { scope: 'global' },
    options?: DaemonSkillInstallOptions,
  ): Promise<DaemonSkillMutationResult> {
    return this.installConfigSkillToPath(
      '/workspace/config/skills/install',
      request,
      options,
    );
  }

  installWorkspaceConfigSkillArchive(
    request: DaemonSkillArchiveInstallRequest,
  ): Promise<DaemonSkillArchiveInstallResult> {
    return this.installSkillArchiveToPath(
      '/workspace/config/skills/install-archive',
      request,
    );
  }

  getWorkspaceSkillInstallAttempt(
    attemptId: string,
    options?: DaemonSkillInstallOptions,
  ): Promise<DaemonSkillInstallAttempt | undefined> {
    return this.skillInstallAttemptAtPath(
      `/workspace/config/skills/install-attempts/${urlEncode(attemptId)}`,
      options,
    );
  }

  /** @internal （内部用の API） */
  async installConfigSkillToPath(
    path: string,
    request: DaemonSkillConfigInstallRequest,
    options?: DaemonSkillInstallOptions,
  ): Promise<DaemonSkillMutationResult> {
    if (request.source.type !== 'zip-file') {
      return this.jsonRequest(path, 'Skill', {
        ...options,
        method: 'POST',
        body: request,
        mode: 'rest',
      });
    }
    const attemptId = (
      ('attemptId' in request ? request.attemptId : undefined) ??
      createDaemonRequestId()
    ).toLowerCase();
    try {
      const body = await this.jsonRequest(path, 'Skill archive', {
        ...options,
        timeoutMs: options?.timeoutMs ?? SKILL_ARCHIVE_INSTALL_TIMEOUT_MS,
        method: 'POST',
        body: { ...request, attemptId },
        mode: 'rest',
      });
      return parseSkillArchiveResult(body, attemptId);
    } catch (error) {
      throw new DaemonSkillInstallError(attemptId, error);
    }
  }

  /** @internal （内部用の API） */
  async installSkillArchiveToPath(
    path: string,
    request: DaemonSkillArchiveInstallRequest,
  ): Promise<DaemonSkillArchiveInstallResult> {
    const attemptId = (
      request.attemptId ?? createDaemonRequestId()
    ).toLowerCase();
    const query = new URLSearchParams({ name: request.name, attemptId });
    try {
      return await this.binaryPost(
        `${path}?${query}`,
        `POST ${path}`,
        {
          ...request,
          timeoutMs: request.timeoutMs ?? SKILL_ARCHIVE_INSTALL_TIMEOUT_MS,
        },
        (body) => parseSkillArchiveResult(body, attemptId),
      );
    } catch (error) {
      throw new DaemonSkillInstallError(attemptId, error);
    }
  }

  /** @internal （内部用の API） */
  async skillInstallAttemptAtPath(
    path: string,
    options?: DaemonSkillInstallOptions,
  ): Promise<DaemonSkillInstallAttempt | undefined> {
    try {
      return await this.jsonRequest(path, 'Skill installation receipt', {
        ...options,
        mode: 'rest',
      });
    } catch (error) {
      if (
        error instanceof DaemonHttpError &&
        error.status === 404 &&
        error.body &&
        typeof error.body === 'object' &&
        'code' in error.body &&
        error.body.code === 'skill_install_attempt_unknown'
      )
        return undefined;
      throw error;
    }
  }

  deleteWorkspaceConfigSkill(
    skillName: string,
    scope: 'global',
  ): Promise<DaemonSkillMutationResult> {
    return this.jsonRequest(
      `/workspace/config/skills/${urlEncode(skillName)}?scope=${scope}`,
      'Skill',
      { method: 'DELETE', mode: 'rest' },
    );
  }

  async workspaceSettings(opts?: {
    clientId?: string;
  }): Promise<DaemonWorkspaceSettingsStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/settings`,
      {
        method: 'GET',
        headers: this.headers({}, opts?.clientId),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/settings');
        }
        return (await res.json()) as DaemonWorkspaceSettingsStatus;
      },
    );
  }

  async setWorkspaceSetting(
    scope: 'workspace' | 'user',
    key: string,
    value: unknown,
    opts?: {
      clientId?: string;
      mcpServerMutation?: { operation: 'set' | 'remove'; name: string };
    },
  ): Promise<DaemonSettingUpdateResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/settings`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify({
          scope,
          key,
          value,
          ...(opts?.mcpServerMutation
            ? { mcpServerMutation: opts.mcpServerMutation }
            : {}),
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/settings');
        }
        return (await res.json()) as DaemonSettingUpdateResult;
      },
    );
  }

  modelPreferences(): Promise<DaemonModelPreferences> {
    return this.jsonRequest(
      '/workspace/model-preferences',
      'GET /workspace/model-preferences',
      { mode: 'rest' },
    );
  }

  updateModelPreferences(
    patch: DaemonModelPreferencesPatch,
  ): Promise<DaemonModelPreferences> {
    return this.jsonRequest(
      '/workspace/model-preferences',
      'PATCH /workspace/model-preferences',
      {
        method: 'PATCH',
        body: patch,
        mode: 'rest',
      },
    );
  }

  async modelConfigurations(): Promise<{ models: DaemonModelConfiguration[] }> {
    return this.jsonRequest('/workspace/models', 'GET /workspace/models');
  }

  async updateModelContextWindow(
    key: string,
    contextWindowSize: number | null,
  ): Promise<DaemonModelConfigurationUpdateResult> {
    return this.fetchWithTimeout(
      `${this.baseUrl}/workspace/models`,
      {
        method: 'PATCH',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ key, contextWindowSize }),
      },
      async (res) => {
        if (!res.ok)
          throw await this.failOnError(res, 'PATCH /workspace/models');
        return (await res.json()) as DaemonModelConfigurationUpdateResult;
      },
      this.hasExplicitFetchTimeout
        ? undefined
        : DEFAULT_PROVIDER_MUTATION_TIMEOUT_MS,
    );
  }

  async deleteModel(
    target: DaemonModelDeleteRequest,
    opts?: { clientId?: string },
  ): Promise<DaemonModelDeleteResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/models`,
      {
        method: 'DELETE',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify(target),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'DELETE /workspace/models');
        }
        return (await res.json()) as DaemonModelDeleteResult;
      },
      this.hasExplicitFetchTimeout
        ? undefined
        : DEFAULT_PROVIDER_MUTATION_TIMEOUT_MS,
    );
  }

  async workspaceVoice(clientId?: string): Promise<DaemonWorkspaceVoiceStatus> {
    return await this.jsonRequest<DaemonWorkspaceVoiceStatus>(
      '/workspace/voice',
      'GET /workspace/voice',
      { clientId },
    );
  }

  async setWorkspaceVoice(
    update: DaemonWorkspaceVoiceUpdate,
    clientId?: string,
  ): Promise<DaemonWorkspaceVoiceStatus> {
    return await this.jsonRequest<DaemonWorkspaceVoiceStatus>(
      '/workspace/voice',
      'POST /workspace/voice',
      { method: 'POST', body: update, clientId },
    );
  }

  async transcribeWorkspaceVoice(
    audio: DaemonVoiceAudioInput,
    opts: DaemonWorkspaceVoiceTranscribeOptions,
  ): Promise<DaemonWorkspaceVoiceTranscriptionResult> {
    return await this.voiceTranscriptionRequest(
      '/workspace/voice/transcribe',
      'POST /workspace/voice/transcribe',
      audio,
      opts,
    );
  }

  async liveStatus(clientId?: string): Promise<DaemonLiveStatus> {
    return await this.jsonRequest<DaemonLiveStatus>(
      '/live/status',
      'GET /live/status',
      {
        clientId,
      },
    );
  }

  async liveSetupStatus(clientId?: string): Promise<DaemonLiveSetupStatus> {
    return await this.jsonRequest<DaemonLiveSetupStatus>(
      '/live/setup',
      'GET /live/setup',
      { clientId },
    );
  }

  async updateLiveSetup(
    update: DaemonLiveSetupUpdate,
    clientId?: string,
  ): Promise<DaemonLiveSetupStatus> {
    return await this.jsonRequest<DaemonLiveSetupStatus>(
      '/live/setup',
      'POST /live/setup',
      { method: 'POST', body: update, clientId },
    );
  }

  async retryLiveHostInstall(
    clientId?: string,
  ): Promise<DaemonLiveSetupStatus> {
    return await this.jsonRequest<DaemonLiveSetupStatus>(
      '/live/setup/install',
      'POST /live/setup/install',
      { method: 'POST', body: {}, clientId },
    );
  }

  async launchLiveHost(clientId?: string): Promise<DaemonLiveSetupStatus> {
    return await this.jsonRequest<DaemonLiveSetupStatus>(
      '/live/setup/launch',
      'POST /live/setup/launch',
      { method: 'POST', body: {}, clientId },
    );
  }

  async startLive(
    mode: 'resume' | 'new' = 'resume',
    clientId?: string,
  ): Promise<DaemonLiveStatus> {
    const path = mode === 'new' ? '/live/new' : '/live/start';
    return await this.jsonRequest<DaemonLiveStatus>(
      path,
      mode === 'new' ? 'POST /live/new' : 'POST /live/start',
      { method: 'POST', body: {}, clientId },
    );
  }

  async stopLive(clientId?: string): Promise<DaemonLiveStatus> {
    return await this.jsonRequest<DaemonLiveStatus>(
      '/live/stop',
      'POST /live/stop',
      { method: 'POST', body: {}, clientId },
    );
  }

  async setLiveMute(
    update: DaemonLiveMuteUpdate,
    clientId?: string,
  ): Promise<DaemonLiveStatus> {
    return await this.jsonRequest<DaemonLiveStatus>(
      '/live/mute',
      'POST /live/mute',
      { method: 'POST', body: update, clientId },
    );
  }

  async setLiveShortcut(
    shortcut: string,
    clientId?: string,
  ): Promise<DaemonLiveStatus> {
    return await this.jsonRequest<DaemonLiveStatus>(
      '/live/shortcut',
      'POST /live/shortcut',
      { method: 'POST', body: { shortcut }, clientId },
    );
  }

  /** @internal （内部用 API。WorkspaceDaemonClient から使う） */
  async workspaceVoiceTranscriptionRequest(
    workspaceSelector: string,
    audio: DaemonVoiceAudioInput,
    opts: DaemonWorkspaceVoiceTranscribeOptions,
  ): Promise<DaemonWorkspaceVoiceTranscriptionResult> {
    return await this.voiceTranscriptionRequest(
      `/workspaces/${workspaceSelector}/voice/transcribe`,
      'POST /workspaces/:workspace/voice/transcribe',
      audio,
      opts,
    );
  }

  private async voiceTranscriptionRequest(
    path: string,
    label: string,
    audio: DaemonVoiceAudioInput,
    opts: DaemonWorkspaceVoiceTranscribeOptions,
  ): Promise<DaemonWorkspaceVoiceTranscriptionResult> {
    const query = opts.voiceModel
      ? `?${new URLSearchParams({ voiceModel: opts.voiceModel }).toString()}`
      : '';
    return await this.fetchWithTimeout(
      `${this.baseUrl}${path}${query}`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': opts.mimeType }, opts.clientId),
        body: audio as BodyInit,
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, label);
        }
        return (await res.json()) as DaemonWorkspaceVoiceTranscriptionResult;
      },
      opts.timeoutMs ?? VOICE_TRANSCRIPTION_DEFAULT_TIMEOUT_MS,
      'rest',
    );
  }

  async workspaceTrust(opts?: {
    clientId?: string;
    statusVersion?: 1;
  }): Promise<DaemonWorkspaceTrustStatus>;
  async workspaceTrust(opts: {
    clientId?: string;
    statusVersion: 2;
  }): Promise<DaemonWorkspaceTrustStatus | DaemonWorkspaceTrustStatusV2>;
  async workspaceTrust(opts?: {
    clientId?: string;
    statusVersion?: 1 | 2;
  }): Promise<DaemonWorkspaceTrustStatusResponse> {
    const query = opts?.statusVersion === 2 ? '?statusVersion=2' : '';
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/trust${query}`,
      {
        method: 'GET',
        headers: this.headers({}, opts?.clientId),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/trust');
        }
        return (await res.json()) as DaemonWorkspaceTrustStatusResponse;
      },
    );
  }

  async requestWorkspaceTrustChange(
    request: DaemonWorkspaceTrustChangeRequest,
    clientId?: string,
  ): Promise<DaemonWorkspaceTrustChangeResult> {
    return await this.jsonRequest<DaemonWorkspaceTrustChangeResult>(
      '/workspace/trust/request',
      'POST /workspace/trust/request',
      { method: 'POST', body: request, clientId },
    );
  }

  /**
   * Record the primary workspace as trusted in the daemon host's
   * trusted-folders file. Requires operator authority over the daemon (the
   * loopback primary listener or a real bearer credential).
   *
   * 日本語
   * 主ワークスペースを、デーモンホストの trusted-folders ファイルに「信頼済み」として記録する。
   * デーモンに対する運用者権限（ループバックの主リスナー、または本物の Bearer 認証情報）が必要。
   */
  async grantWorkspaceTrust(opts?: {
    clientId?: string;
  }): Promise<DaemonWorkspaceTrustStatus> {
    return await this.jsonRequest<DaemonWorkspaceTrustStatus>(
      '/workspace/trust/grant',
      'POST /workspace/trust/grant',
      { method: 'POST', clientId: opts?.clientId },
    );
  }

  async workspacePermissions(opts?: {
    clientId?: string;
  }): Promise<DaemonWorkspacePermissionsStatus> {
    return await this.jsonRequest<DaemonWorkspacePermissionsStatus>(
      '/workspace/permissions',
      'GET /workspace/permissions',
      { clientId: opts?.clientId },
    );
  }

  /**
   * Replace one permission rule list.
   *
   * `capabilities.features` including `workspace_permissions` means the
   * daemon exposes the permissions surface. A write still needs a live ACP
   * session so the active child can receive the update; without one the
   * daemon rejects the request with `permission_session_required`.
   *
   * 日本語
   * 権限ルールのリストを 1 つ丸ごと置き換える。
   *
   * `capabilities.features` に `workspace_permissions` が含まれていれば、デーモンは権限（permissions）の API を
   * 公開している。ただし書き込みには、稼働中の子プロセスが更新を受け取れるよう稼働中の ACP セッションが必要で、
   * 無ければデーモンは `permission_session_required` で拒否する。
   */
  async setWorkspacePermissionRules(
    scope: DaemonPermissionScope,
    ruleType: DaemonPermissionRuleType,
    rules: readonly string[],
    opts?: { clientId?: string },
  ): Promise<DaemonWorkspacePermissionsStatus> {
    return await this.jsonRequest<DaemonWorkspacePermissionsStatus>(
      '/workspace/permissions',
      'POST /workspace/permissions',
      {
        method: 'POST',
        body: { scope, ruleType, rules: [...rules] },
        clientId: opts?.clientId,
      },
    );
  }

  /**
   * Convenience helper that appends a single rule to the specified scope/type
   * list. Performs a non-atomic read-modify-write: GETs the current rules,
   * appends the new rule locally, then POSTs the full replacement list.
   *
   * 日本語
   * 指定した scope / type のリストにルールを 1 件追加する便利ヘルパー。アトミックではない
   * 読み取り→変更→書き込み（read-modify-write）を行う: 現在のルールを GET し、ローカルで追加し、
   * 置き換え後の完全なリストを POST する。
   * （remarks の訳）並行利用には安全ではない — GET と POST の間に他から変更されると、その変更は黙って上書きされる
   * （更新の消失 / TOCTOU）。
   *
   * @remarks Not safe for concurrent use — a concurrent modification between
   * the GET and POST will be silently overwritten (lost-update / TOCTOU).
   */
  async addWorkspacePermissionRule(
    scope: DaemonPermissionScope,
    ruleType: DaemonPermissionRuleType,
    rule: string,
    opts?: { clientId?: string },
  ): Promise<DaemonWorkspacePermissionsStatus> {
    const normalized = normalizePermissionRuleInput(rule);
    const current = await this.workspacePermissions(opts);
    const rules = current[scope].rules[ruleType];
    if (rules.includes(normalized)) return current;
    return await this.setWorkspacePermissionRules(
      scope,
      ruleType,
      [...rules, normalized],
      opts,
    );
  }

  /**
   * Convenience helper that removes a single rule from the specified scope/type
   * list. Performs a non-atomic read-modify-write: GETs the current rules,
   * removes the rule locally, then POSTs the full replacement list.
   *
   * 日本語
   * 指定した scope / type のリストからルールを 1 件削除する便利ヘルパー。アトミックではない
   * 読み取り→変更→書き込みを行う: 現在のルールを GET し、ローカルで削除し、置き換え後の完全なリストを POST する。
   * （remarks の訳）並行利用には安全ではない — GET と POST の間に他から変更されると、その変更は黙って上書きされる
   * （更新の消失 / TOCTOU）。
   *
   * @remarks Not safe for concurrent use — a concurrent modification between
   * the GET and POST will be silently overwritten (lost-update / TOCTOU).
   */
  async removeWorkspacePermissionRule(
    scope: DaemonPermissionScope,
    ruleType: DaemonPermissionRuleType,
    rule: string,
    opts?: { clientId?: string },
  ): Promise<DaemonWorkspacePermissionsStatus> {
    const normalized = normalizePermissionRuleInput(rule);
    const current = await this.workspacePermissions(opts);
    const rules = current[scope].rules[ruleType];
    if (!rules.includes(normalized)) return current;
    return await this.setWorkspacePermissionRules(
      scope,
      ruleType,
      rules.filter((item) => item !== normalized),
      opts,
    );
  }

  /**
   * Restart a configured MCP server through the ACP child's
   * `McpClientManager`. The daemon pre-checks the live budget
   * snapshot; soft refusals (in-flight discovery,
   * disabled server, budget would exceed under `enforce` mode) come
   * back as 200 OK with `{restarted: false, skipped: true, reason}`.
   * Only hard errors (unknown server name, no live ACP channel)
   * surface as non-2xx.
   *
   * The daemon-side restart waits up to 5 minutes for stdio MCP
   * discovery; the SDK default allows that budget plus 30s headroom
   * so a slow but valid restart isn't
   * aborted client-side while the daemon continues working. Callers can pass a custom
   * `timeoutMs` when their threat model needs a tighter cap, or `0`
   * to disable the timeout entirely.
   *
   * `entryIndex` targets one pooled entry by index. Use `'*'` to
   * restart all entries for a pooled server.
   *
   * Pre-flight `caps.features.workspace_mcp_restart` before calling.
   *
   * 日本語
   * 設定済みの MCP サーバーを、ACP 子プロセスの `McpClientManager` を通じて再起動する。デーモンは稼働中の
   * 予算（budget）スナップショットを事前に確認する。ソフトな拒否（探索中、無効化されたサーバー、
   * `enforce` モードで予算超過になる場合）は `{restarted: false, skipped: true, reason}` 付きの 200 OK で返る。
   * ハードなエラー（不明なサーバー名、稼働中の ACP チャネルが無い）だけが 2xx 以外になる。
   *
   * デーモン側の再起動は stdio MCP の探索を最大 5 分待つ。SDK の既定値はその予算に 30 秒の余裕を足したもので、
   * 遅いが正常な再起動を、デーモンが作業中なのにクライアント側で中断しないようにしている。
   * 脅威モデル上もっと短い上限が必要なら `timeoutMs` を指定でき、`0` でタイムアウトを完全に無効化できる。
   *
   * `entryIndex` はプールされたエントリの 1 つをインデックスで指定する。`'*'` でプールされたサーバーの
   * 全エントリを再起動する。
   *
   * 呼ぶ前に `caps.features.workspace_mcp_restart` を確認すること。
   */
  async restartMcpServer(
    serverName: string,
    opts?: { clientId?: string; entryIndex?: number | '*'; timeoutMs?: number },
  ): Promise<DaemonMcpRestartResult> {
    const query =
      opts?.entryIndex === undefined
        ? ''
        : `?entryIndex=${urlEncode(String(opts.entryIndex))}`;
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/mcp/${urlEncode(serverName)}/restart${query}`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: '{}',
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'POST /workspace/mcp/:server/restart',
          );
        }
        return (await res.json()) as DaemonMcpRestartResult;
      },
      opts?.timeoutMs ?? MCP_RESTART_DEFAULT_TIMEOUT_MS,
    );
  }

  async reload(opts?: {
    clientId?: string;
    timeoutMs?: number;
  }): Promise<DaemonReloadResponse> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/reload`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: '{}',
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/reload');
        }
        return (await res.json()) as DaemonReloadResponse;
      },
      opts?.timeoutMs,
    );
  }

  /**
   * Reload the daemon-managed channel worker: the daemon stops and relaunches
   * it so it re-reads settings.json (channels / proxy / per-channel model).
   * Requires an enabled runtime selection; otherwise the route responds 409.
   * Pre-flight the dynamic `channel_reload` capability.
   *
   * 日本語
   * デーモンが管理するチャネルワーカーを再読み込みする: デーモンはワーカーを停止・再起動し、
   * settings.json（channels / proxy / チャネルごとのモデル）を読み直させる。ランタイムの選択が有効になっている
   * 必要があり、そうでなければルートは 409 を返す。動的な `channel_reload` 機能を事前確認すること。
   */
  async reloadChannelWorker(opts?: {
    clientId?: string;
    timeoutMs?: number;
  }): Promise<DaemonChannelReloadResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/channel/reload`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: '{}',
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/channel/reload');
        }
        return (await res.json()) as DaemonChannelReloadResult;
      },
      opts?.timeoutMs ?? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
    );
  }

  async getChannelWorkerControl(opts?: {
    clientId?: string;
    timeoutMs?: number;
  }): Promise<DaemonChannelControlState> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/channel`,
      {
        method: 'GET',
        headers: this.headers({}, opts?.clientId),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/channel');
        }
        return (await res.json()) as DaemonChannelControlState;
      },
      opts?.timeoutMs,
    );
  }

  async setChannelWorkerSelection(
    selection: DaemonChannelSelection,
    opts?: { clientId?: string; timeoutMs?: number },
  ): Promise<DaemonChannelSetResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/channel`,
      {
        method: 'PUT',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify({ selection }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'PUT /workspace/channel');
        }
        return (await res.json()) as DaemonChannelSetResult;
      },
      opts?.timeoutMs ?? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
    );
  }

  async stopChannelWorker(opts?: {
    clientId?: string;
    timeoutMs?: number;
  }): Promise<DaemonChannelStopResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/channel`,
      {
        method: 'DELETE',
        headers: this.headers({}, opts?.clientId),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'DELETE /workspace/channel');
        }
        return (await res.json()) as DaemonChannelStopResult;
      },
      opts?.timeoutMs ?? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
    );
  }

  workspaceChannelTypes(
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelTypeCatalog> {
    return this.jsonRequest<DaemonChannelTypeCatalog>(
      '/workspace/channel-types',
      'GET /workspace/channel-types',
      { clientId: opts?.clientId, timeoutMs: opts?.timeoutMs, mode: 'rest' },
    );
  }

  workspaceChannels(
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelsSnapshot> {
    return this.jsonRequest<DaemonChannelsSnapshot>(
      '/workspace/channels',
      'GET /workspace/channels',
      { clientId: opts?.clientId, timeoutMs: opts?.timeoutMs, mode: 'rest' },
    );
  }

  workspaceChannelEvents(
    query?: DaemonChannelEventsQuery,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelEventsSnapshot> {
    return this.jsonRequest<DaemonChannelEventsSnapshot>(
      `/workspace/channels/events${channelEventsQuerySuffix(query)}`,
      'GET /workspace/channels/events',
      { clientId: opts?.clientId, timeoutMs: opts?.timeoutMs, mode: 'rest' },
    );
  }

  upsertWorkspaceChannel(
    name: string,
    request: DaemonChannelUpsertRequest,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.jsonRequest<DaemonChannelMutationResult>(
      `/workspace/channels/${urlEncode(name)}`,
      'PUT /workspace/channels/:name',
      {
        method: 'PUT',
        body: request,
        clientId: opts?.clientId,
        timeoutMs: opts?.timeoutMs ?? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  deleteWorkspaceChannel(
    name: string,
    request: DaemonRevisionRequest,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.jsonRequest<DaemonChannelMutationResult>(
      `/workspace/channels/${urlEncode(name)}`,
      'DELETE /workspace/channels/:name',
      {
        method: 'DELETE',
        body: request,
        clientId: opts?.clientId,
        timeoutMs: opts?.timeoutMs ?? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  setWorkspaceChannelStartup(
    name: string,
    request: DaemonChannelStartupRequest,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.jsonRequest<DaemonChannelMutationResult>(
      `/workspace/channels/${urlEncode(name)}/startup`,
      'PUT /workspace/channels/:name/startup',
      {
        method: 'PUT',
        body: request,
        clientId: opts?.clientId,
        timeoutMs: opts?.timeoutMs ?? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  startWorkspaceChannel(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.workspaceChannelAction(name, 'start', opts);
  }

  stopWorkspaceChannel(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.workspaceChannelAction(name, 'stop', opts);
  }

  restartWorkspaceChannel(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.workspaceChannelAction(name, 'restart', opts);
  }

  workspaceChannelPairingRequests(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelPairingRequestsSnapshot> {
    return this.jsonRequest<DaemonChannelPairingRequestsSnapshot>(
      `/workspace/channels/${urlEncode(name)}/pairing-requests`,
      'GET /workspace/channels/:name/pairing-requests',
      { clientId: opts?.clientId, timeoutMs: opts?.timeoutMs, mode: 'rest' },
    );
  }

  approveWorkspaceChannelPairing(
    name: string,
    request: DaemonChannelPairingApprovalRequest,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelPairingApprovalResult> {
    return this.jsonRequest<DaemonChannelPairingApprovalResult>(
      `/workspace/channels/${urlEncode(name)}/pairing-requests/approve`,
      'POST /workspace/channels/:name/pairing-requests/approve',
      {
        method: 'POST',
        body: request,
        clientId: opts?.clientId,
        timeoutMs: opts?.timeoutMs ?? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  workspaceChannelPairingApprovals(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelPairingApprovalsSnapshot> {
    return this.jsonRequest<DaemonChannelPairingApprovalsSnapshot>(
      `/workspace/channels/${urlEncode(name)}/pairing-approvals`,
      'GET /workspace/channels/:name/pairing-approvals',
      { clientId: opts?.clientId, timeoutMs: opts?.timeoutMs, mode: 'rest' },
    );
  }

  revokeWorkspaceChannelPairingApproval(
    name: string,
    request: DaemonChannelPairingRevocationRequest,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelPairingRevocationResult> {
    return this.jsonRequest<DaemonChannelPairingRevocationResult>(
      `/workspace/channels/${urlEncode(name)}/pairing-approvals`,
      'DELETE /workspace/channels/:name/pairing-approvals',
      {
        method: 'DELETE',
        body: request,
        clientId: opts?.clientId,
        timeoutMs: opts?.timeoutMs ?? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  startWorkspaceChannelQrLogin(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelQrLoginStartResult> {
    return this.jsonRequest<DaemonChannelQrLoginStartResult>(
      `/workspace/channels/${urlEncode(name)}/qr-login`,
      'POST /workspace/channels/:name/qr-login',
      {
        method: 'POST',
        clientId: opts?.clientId,
        timeoutMs: opts?.timeoutMs ?? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  workspaceChannelQrLogin(
    loginId: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelQrLoginView> {
    return this.jsonRequest<DaemonChannelQrLoginView>(
      `/workspace/channel-qr-logins/${urlEncode(loginId)}`,
      'GET /workspace/channel-qr-logins/:loginId',
      { clientId: opts?.clientId, timeoutMs: opts?.timeoutMs, mode: 'rest' },
    );
  }

  cancelWorkspaceChannelQrLogin(
    loginId: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelQrLoginView> {
    return this.jsonRequest<DaemonChannelQrLoginView>(
      `/workspace/channel-qr-logins/${urlEncode(loginId)}`,
      'DELETE /workspace/channel-qr-logins/:loginId',
      {
        method: 'DELETE',
        clientId: opts?.clientId,
        timeoutMs: opts?.timeoutMs ?? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  private workspaceChannelAction(
    name: string,
    action: 'start' | 'stop' | 'restart',
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.jsonRequest<DaemonChannelMutationResult>(
      `/workspace/channels/${urlEncode(name)}/${action}`,
      `POST /workspace/channels/:name/${action}`,
      {
        method: 'POST',
        body: {},
        clientId: opts?.clientId,
        timeoutMs: opts?.timeoutMs ?? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  async manageMcpServer(
    serverName: string,
    action: DaemonMcpManageAction,
    opts?: { clientId?: string; timeoutMs?: number },
  ): Promise<DaemonMcpManageResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/mcp/${urlEncode(serverName)}/${urlEncode(action)}`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: '{}',
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'POST /workspace/mcp/:server/:action',
          );
        }
        return (await res.json()) as DaemonMcpManageResult;
      },
      opts?.timeoutMs ?? MCP_RESTART_DEFAULT_TIMEOUT_MS,
    );
  }

  /**
   * Add (or replace) a runtime MCP server. The daemon
   * validates the config, starts the server, and emits an
   * `mcp_server_added` SSE event to all live sessions. Callers
   * pre-flight `caps.features.mcp_server_runtime_mutation` before
   * calling — older daemons return 404.
   *
   * 日本語
   * 実行時の MCP サーバーを追加（または置き換え）する。デーモンは設定を検証してサーバーを起動し、
   * 稼働中の全セッションに `mcp_server_added` SSE イベントを送る。呼び出し側は呼ぶ前に
   * `caps.features.mcp_server_runtime_mutation` を確認すること — 古いデーモンは 404 を返す。
   */
  async addRuntimeMcpServer(
    request: DaemonRuntimeMcpAddRequest,
    opts?: { clientId?: string; timeoutMs?: number },
  ): Promise<DaemonRuntimeMcpAddResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/mcp/servers`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify(request),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/mcp/servers');
        }
        return (await res.json()) as DaemonRuntimeMcpAddResult;
      },
      opts?.timeoutMs ?? MCP_RESTART_DEFAULT_TIMEOUT_MS,
    );
  }

  /**
   * Remove a runtime MCP server by name. The daemon
   * tears down the server process, removes it from the runtime
   * overlay, and emits an `mcp_server_removed` SSE event. Idempotent
   * at the HTTP level: if the server was never present the daemon
   * returns 200 with `{ skipped: true, reason: 'not_present' }`.
   * Pre-flight `caps.features.mcp_server_runtime_mutation` before
   * calling.
   *
   * 日本語
   * 実行時の MCP サーバーを名前で削除する。デーモンはサーバープロセスを終了し、ランタイムの上書き設定（overlay）から
   * 取り除き、`mcp_server_removed` SSE イベントを送る。HTTP レベルでは冪等: サーバーが最初から無ければ
   * デーモンは `{ skipped: true, reason: 'not_present' }` 付きの 200 を返す。
   * 呼ぶ前に `caps.features.mcp_server_runtime_mutation` を確認すること。
   */
  async removeRuntimeMcpServer(
    name: string,
    opts?: { clientId?: string; timeoutMs?: number },
  ): Promise<DaemonRuntimeMcpRemoveResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/mcp/servers/${urlEncode(name)}`,
      {
        method: 'DELETE',
        headers: this.headers({}, opts?.clientId),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'DELETE /workspace/mcp/servers/:name',
          );
        }
        return (await res.json()) as DaemonRuntimeMcpRemoveResult;
      },
      opts?.timeoutMs ?? MCP_RESTART_DEFAULT_TIMEOUT_MS,
    );
  }

  /**
   * Scaffold a `QWEN.md` at the daemon's bound
   * workspace root. Mechanical only — does NOT invoke the LLM. The
   * daemon writes an empty file; clients that want AI-driven content
   * fill should follow up with `POST /session/:id/prompt`.
   *
   * Default refuses to overwrite — when the file exists with non-
   * whitespace content the daemon returns 409
   * `workspace_init_conflict` with the existing path and size in the
   * body. Pass `opts.force: true` to overwrite unconditionally.
   *
   * Pre-flight `caps.features.workspace_init` before calling.
   *
   * 日本語
   * デーモンに紐付いたワークスペースのルートに `QWEN.md` のひな形を作る。機械的な処理だけ — LLM は呼ばない。
   * デーモンは空ファイルを書く。AI に内容を埋めさせたいクライアントは、続けて `POST /session/:id/prompt` を呼ぶこと。
   *
   * 既定では上書きを拒否する — ファイルが存在し空白以外の内容を持つ場合、デーモンは既存のパスとサイズを
   * 本体に含めて 409 `workspace_init_conflict` を返す。`opts.force: true` を渡すと無条件に上書きする。
   *
   * 呼ぶ前に `caps.features.workspace_init` を確認すること。
   */
  async initWorkspace(opts?: {
    force?: boolean;
    clientId?: string;
  }): Promise<DaemonInitWorkspaceResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/init`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify(opts?.force === true ? { force: true } : {}),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/init');
        }
        return (await res.json()) as DaemonInitWorkspaceResult;
      },
    );
  }

  async setupGithub(
    params: DaemonGithubSetupRequest,
    clientId?: string,
  ): Promise<DaemonGithubSetupResult> {
    return await this.jsonRequest<DaemonGithubSetupResult>(
      '/workspace/setup-github',
      'POST /workspace/setup-github',
      {
        method: 'POST',
        body: params,
        clientId,
        timeoutMs: GITHUB_SETUP_DEFAULT_TIMEOUT_MS,
      },
    );
  }

  /**
   * Switch the active model for a session. Backed by ACP's currently-unstable
   * `unstable_setSessionModel`; the daemon also publishes a `model_switched`
   * event so cross-client UIs can update.
   *
   * 日本語
   * セッションで使うモデルを切り替える。ACP の現時点では不安定版（unstable）の `unstable_setSessionModel` を使う。
   * デーモンは `model_switched` イベントも配信するので、他のクライアントの UI も更新できる。
   */
  async setSessionModel(
    sessionId: string,
    modelId: string,
    clientId?: string,
    options?: { persistDefault: false },
  ): Promise<SetModelResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/model`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({
          modelId,
          ...(options?.persistDefault === false
            ? { _meta: { [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false } }
            : {}),
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/model');
        }
        return (await res.json()) as SetModelResult;
      },
    );
  }

  /**
   * Record a per-turn satisfied/not-satisfied mark into the session's
   * telemetry pipeline as a `user_feedback` event. The daemon fills model
   * and approval mode from the live session Config; the caller supplies
   * only the turn's admitted prompt id and the mark direction. Clearing a
   * mark is client-local and has no wire call.
   *
   * 日本語
   * ターンごとの「満足 / 不満足」の評価を、セッションのテレメトリ（telemetry）に `user_feedback` イベントとして記録する。
   * モデルと承認モードはデーモンが稼働中セッションの Config から埋める。呼び出し側が渡すのは、
   * ターンの受け付け済みプロンプト ID と評価の向きだけ。評価の取り消しはクライアント内だけの処理で、通信は発生しない。
   */
  async rateSessionTurn(
    sessionId: string,
    promptId: string,
    rating: 'up' | 'down',
    clientId?: string,
  ): Promise<RateSessionTurnResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/feedback`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({ promptId, rating }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/feedback');
        }
        return (await res.json()) as RateSessionTurnResult;
      },
    );
  }

  setSessionConfigOption(
    sessionId: string,
    configId: 'reasoning_effort',
    value: ReasoningSelection,
    clientOrOptions?: string | { clientId?: string; persist?: boolean },
  ): Promise<DaemonSessionConfigOptionResult>;
  setSessionConfigOption(
    sessionId: string,
    configId: 'workflow_mode',
    value: 'on' | 'off',
    clientOrOptions?: string | { clientId?: string },
  ): Promise<DaemonSessionConfigOptionResult>;
  async setSessionConfigOption(
    sessionId: string,
    configId: 'reasoning_effort' | 'workflow_mode',
    value: ReasoningSelection | 'on' | 'off',
    clientOrOptions?: string | { clientId?: string; persist?: boolean },
  ): Promise<DaemonSessionConfigOptionResult> {
    const options =
      typeof clientOrOptions === 'string'
        ? { clientId: clientOrOptions }
        : clientOrOptions;
    if (
      configId === 'workflow_mode' &&
      ((value !== 'on' && value !== 'off') || options?.persist !== undefined)
    ) {
      throw new Error(
        'Workflow mode requires on/off and does not accept persist',
      );
    }
    const result = await this.jsonRequest<DaemonSessionConfigOptionResult>(
      `/session/${urlEncode(sessionId)}/config-option`,
      'POST /session/:id/config-option',
      {
        method: 'POST',
        body: {
          configId,
          value,
          ...(options?.persist !== undefined
            ? { persist: options.persist }
            : {}),
        },
        clientId: options?.clientId,
      },
    );
    // ACP returns configOptions only; a successful Workflow mode write has
    // already committed the session state before acknowledging the request.
    // ACP は configOptions しか返さない。Workflow モードの書き込みが成功した場合、リクエストに応答する前に
    // セッション状態は既に確定済み（そのため persisted を true とみなす）。
    return configId === 'workflow_mode' && this.transport.type !== 'rest'
      ? { ...result, persisted: result.persisted ?? true }
      : result;
  }

  async setSessionLanguage(
    sessionId: string,
    language: string,
    opts?: { syncOutputLanguage?: boolean; clientId?: string },
  ): Promise<SetSessionLanguageResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/language`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify({
          language,
          syncOutputLanguage: opts?.syncOutputLanguage ?? false,
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/language');
        }
        return (await res.json()) as SetSessionLanguageResult;
      },
    );
  }

  /**
   * Sessionless user-level language sync (`POST /language`). Succeeds with
   * zero sessions, so hosts can switch language before creating one.
   * Pre-flight `caps.features.includes('user_language_sync')` — daemons that
   * predate the route or were built without settings persistence 404.
   *
   * 日本語
   * セッションを必要としない、ユーザーレベルの言語設定の同期（`POST /language`）。セッションが 0 個でも成功するので、
   * ホストはセッション作成前に言語を切り替えられる。`caps.features.includes('user_language_sync')` を事前確認すること —
   * このルートより古いデーモンや、設定の永続化なしでビルドされたデーモンは 404 を返す。
   */
  async setUserLanguage(
    language: string,
    opts?: { syncOutputLanguage?: boolean; clientId?: string },
  ): Promise<SetUserLanguageResult> {
    return await this.jsonRequest<SetUserLanguageResult>(
      '/language',
      'POST /language',
      {
        method: 'POST',
        mode: 'rest',
        body: {
          language,
          syncOutputLanguage: opts?.syncOutputLanguage ?? false,
        },
        clientId: opts?.clientId,
      },
    );
  }

  /**
   * Send a prompt to the agent. Supports both blocking (legacy 200)
   * and non-blocking (202 + SSE `turn_complete`) daemon responses.
   *
   * For 202 daemons this opens a **temporary** SSE subscription to
   * await the matching `turn_complete`/`turn_error`. Callers that
   * already manage a long-lived SSE subscription (e.g.
   * `DaemonSessionClient`) should prefer {@link promptNonBlocking}
   * and correlate via their existing event stream to avoid the extra
   * connection.
   *
   * 日本語
   * エージェントにプロンプトを送る。ブロッキング（旧来の 200）とノンブロッキング（202 + SSE の `turn_complete`）の
   * 両方のデーモン応答に対応する。
   *
   * 202 を返すデーモンでは、対応する `turn_complete` / `turn_error` を待つために **一時的な** SSE 購読を開く。
   * 既に長寿命の SSE 購読を管理している呼び出し側（例: `DaemonSessionClient`）は、余分な接続を避けるため
   * {@link promptNonBlocking} を使い、既存のイベントストリームで対応付けるべき。
   * 【補足】処理の流れ:
   *   1. pinSkills 等が指定されていれば必要な機能タグを事前確認する。
   *   2. reservePromptSlot() でローカルの同時実行枠を確保（超過なら即エラー）。
   *   3. POST /session/:id/prompt を送る（fetchTimeoutMs は適用しない。中断は signal で）。
   *   4. 202 なら _awaitTurnComplete() で SSE を購読し、同じ promptId の turn_complete を待って結果を返す。
   *      200 なら本体をそのまま PromptResult として返す。
   *   5. どの経路でも最後に枠を解放する（try/finally）。
   */
  async prompt(
    sessionId: string,
    req: PromptRequest,
    signal?: AbortSignal,
    clientId?: string,
  ): Promise<PromptResult> {
    const capabilityCheck = this.requirePinnedPromptCapability(req, signal);
    if (capabilityCheck) await capabilityCheck;
    const releasePromptSlot = this.reservePromptSlot(sessionId);
    let releaseOnExit = true;
    try {
      const res = await this.transport.fetch(
        `${this.baseUrl}/session/${urlEncode(sessionId)}/prompt`,
        {
          method: 'POST',
          headers: this.headers(
            { 'Content-Type': 'application/json' },
            clientId,
          ),
          body: JSON.stringify(req),
          signal,
        },
      );

      if (res.status === 202) {
        const accept = await this.readPromptAcceptance(res, req);
        releaseOnExit = false;
        try {
          return await this._awaitTurnComplete(
            sessionId,
            accept.promptId,
            accept.lastEventId,
            signal,
            clientId,
            accept.eventEpoch,
          );
        } finally {
          releasePromptSlot();
        }
      }

      if (!res.ok) {
        throw await this.failOnError(
          res,
          'POST /session/:id/prompt',
          sessionId,
        );
      }
      if (req.pinSkills)
        throw new Error('Expected a skill snapshot admission receipt');
      return (await res.json()) as PromptResult;
    } finally {
      if (releaseOnExit) releasePromptSlot();
    }
  }

  /**
   * Fire-and-forget prompt trigger. Returns the 202 acceptance
   * envelope (`{ promptId, lastEventId }`) without waiting for the
   * turn to complete. The caller is responsible for observing
   * `turn_complete` / `turn_error` on the session's SSE stream,
   * matching by `promptId`.
   *
   * This is the recommended path for callers that already maintain a
   * long-lived SSE subscription (like `DaemonSessionClient`) —
   * avoids the extra SSE connection that {@link prompt} opens for
   * the temporary 202 fallback.
   *
   * Falls back to `prompt()` for legacy 200 daemons.
   *
   * Note: this method does not enforce the local pending-prompt cap.
   * Callers that need early-fail behavior should use {@link prompt} or
   * reserve a slot before calling this method.
   *
   * 日本語
   * 投げっぱなし（fire-and-forget）のプロンプト送信。ターンの完了を待たずに 202 の受け付け応答
   * （`{ promptId, lastEventId }`）を返す。呼び出し側は、セッションの SSE ストリーム上で `promptId` が一致する
   * `turn_complete` / `turn_error` を観測する責任を負う。
   *
   * 既に長寿命の SSE 購読を維持している呼び出し側（`DaemonSessionClient` など）に推奨される経路 —
   * {@link prompt} が 202 時の一時的なフォールバックのために開く余分な SSE 接続を避けられる。
   *
   * 旧来の 200 を返すデーモンでは `prompt()` にフォールバックする。
   *
   * 注意: このメソッドはローカルの保留中プロンプト数の上限を強制しない。早期に失敗させたい呼び出し側は
   * {@link prompt} を使うか、このメソッドを呼ぶ前に枠を確保すること。
   */
  async promptNonBlocking(
    sessionId: string,
    req: PromptRequest,
    signal?: AbortSignal,
    clientId?: string,
  ): Promise<NonBlockingPromptAccepted | PromptResult> {
    const capabilityCheck = this.requirePinnedPromptCapability(req, signal);
    if (capabilityCheck) await capabilityCheck;
    const res = await this.transport.fetch(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/prompt`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(req),
        signal,
      },
    );

    if (res.status === 202) {
      return this.readPromptAcceptance(res, req);
    }

    if (!res.ok) {
      throw await this.failOnError(res, 'POST /session/:id/prompt', sessionId);
    }
    if (req.pinSkills)
      throw new Error('Expected a skill snapshot admission receipt');
    return (await res.json()) as PromptResult;
  }

  // 【補足】PromptRequest に pinSkills / pinExtensions / requireSessionSkillEffects が付いている場合、
  // それに必要な機能タグ（turn_skill_file_snapshot など）をデーモンが告知しているか確認する。
  // 不要なら undefined を返し、余計な capabilities() 呼び出しを避ける（呼び出し側は `if (check) await check`）。
  private requirePinnedPromptCapability(
    req: PromptRequest,
    signal?: AbortSignal,
  ): Promise<void> | undefined {
    signal?.throwIfAborted();
    if (
      req.expectedSkillDigest !== undefined &&
      (!req.pinSkills ||
        typeof req.expectedSkillDigest !== 'string' ||
        !/^[a-f0-9]{64}$/.test(req.expectedSkillDigest))
    )
      throw new Error(
        'expectedSkillDigest requires pinSkills and a lowercase SHA-256 digest',
      );
    const generation = req.expectedExtensionGeneration;
    if (
      req.pinExtensions
        ? !req.pinSkills ||
          typeof generation !== 'number' ||
          !Number.isSafeInteger(generation) ||
          generation < 0
        : generation !== undefined
    )
      throw new Error(
        'pinExtensions requires pinSkills and a nonnegative safe expectedExtensionGeneration',
      );
    if (req.requireSessionSkillEffects && !req.pinSkills)
      throw new Error('requireSessionSkillEffects requires pinSkills');
    if (!req.pinSkills) return undefined;
    const features = ['turn_skill_file_snapshot'];
    if (req.pinExtensions) features.push('turn_extension_store_lease');
    if (req.requireSessionSkillEffects)
      features.push('turn_skill_session_effects_check');
    return this.capabilities().then((caps) => {
      signal?.throwIfAborted();
      for (const feature of features) {
        if (!Array.isArray(caps.features) || !caps.features.includes(feature)) {
          throw new DaemonCapabilityMissingError(
            feature,
            `daemon does not advertise the ${feature} feature`,
          );
        }
      }
    });
  }

  private async readPromptAcceptance(
    res: Response,
    req: PromptRequest,
  ): Promise<NonBlockingPromptAccepted> {
    const accepted = (await res.json()) as NonBlockingPromptAccepted;
    if (
      req.pinSkills &&
      (!accepted ||
        typeof accepted.promptId !== 'string' ||
        !accepted.promptId ||
        !Number.isSafeInteger(accepted.lastEventId) ||
        accepted.lastEventId < 0)
    )
      throw new Error('Daemon did not return a usable pinned prompt receipt');
    if (
      req.requireSessionSkillEffects &&
      accepted.sessionSkillEffectsChecked !== true
    )
      throw new Error(
        'Daemon did not confirm the requested skill session effects check',
      );
    if (
      req.pinSkills &&
      (typeof accepted.skillDigest !== 'string' ||
        !/^[a-f0-9]{64}$/.test(accepted.skillDigest) ||
        (req.expectedSkillDigest &&
          accepted.skillDigest !== req.expectedSkillDigest))
    ) {
      throw new Error('Daemon did not confirm the requested skill snapshot');
    }
    if (
      req.pinExtensions &&
      (req.expectedExtensionGeneration === undefined ||
        accepted.extensionGeneration !== req.expectedExtensionGeneration)
    )
      throw new Error(
        'Daemon did not confirm the requested extension generation',
      );
    return accepted;
  }

  // 【補足】202 で受け付けられたプロンプトの完了を、一時的な SSE 購読で待つ。
  // - lastEventId（と eventEpoch）から購読を再開するので、202 応答から購読開始までの間に出たイベントも取りこぼさない。
  // - matchTurnEvent() で同じ promptId の turn_complete を見つけたら結果を返し、turn_error なら例外を投げる。
  // - 呼び出し側の signal で中断された場合は、デーモン側のターンも cancel()（interrupted）で止めに行く。
  // - finally で sseAbort を中断し、一時的な SSE 接続を必ず閉じる。
  private async _awaitTurnComplete(
    sessionId: string,
    promptId: string,
    lastEventId: number,
    signal?: AbortSignal,
    clientId?: string,
    eventEpoch?: string,
  ): Promise<PromptResult> {
    const sseAbort = new AbortController();
    const composedSignal = signal
      ? composeAbortSignals([signal, sseAbort.signal])
      : sseAbort.signal;

    try {
      const events = this.subscribeEvents(sessionId, {
        lastEventId,
        // Cursor and epoch both come from the 202 envelope: a daemon
        // restart between the 202 and this subscribe is detected as an
        // epoch mismatch instead of silently mis-resuming (DAEMON-001).
        // カーソルとエポックはどちらも 202 応答から取る: 202 とこの購読の間にデーモンが再起動していれば、
        // 黙って誤った位置から再開する代わりにエポック不一致として検知される（DAEMON-001）。
        ...(eventEpoch !== undefined ? { epoch: eventEpoch } : {}),
        signal: composedSignal,
      });
      for await (const event of events) {
        const result = matchTurnEvent(event, promptId);
        if (result !== undefined) return result;
      }
      signal?.throwIfAborted();
      throw new Error('SSE stream ended');
    } catch (err) {
      if (
        signal?.aborted &&
        (err === signal.reason ||
          (err instanceof DOMException && err.name === 'AbortError'))
      ) {
        this.cancel(sessionId, clientId, {
          cancelReason: 'interrupted',
        }).catch(() => {});
        throw err instanceof Error
          ? err
          : new DOMException('The operation was aborted.', 'AbortError');
      }
      throw err;
    } finally {
      if (!sseAbort.signal.aborted) sseAbort.abort();
    }
  }

  /**
   * Bump the daemon's last-seen bookkeeping for this session. The
   * route is short-lived — drives diagnostics and future revocation
   * policy -- so it goes through the standard
   * `fetchTimeoutMs`. Older daemons return 404 for
   * `/heartbeat`; clients should pre-flight
   * `caps.features.client_heartbeat` before calling.
   *
   * 日本語
   * このセッションについて、デーモンの「最終確認時刻」の記録を更新する（ハートビート）。このルートは短時間で終わる —
   * 診断と将来の失効（revocation）ポリシーのためのもの — ので、標準の `fetchTimeoutMs` を通す。
   * 古いデーモンは `/heartbeat` に 404 を返す。クライアントは呼ぶ前に `caps.features.client_heartbeat` を確認すべき。
   */
  async heartbeat(
    sessionId: string,
    clientId?: string,
  ): Promise<HeartbeatResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/heartbeat`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: '{}',
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/heartbeat');
        }
        return (await res.json()) as HeartbeatResult;
      },
    );
  }

  async cancel(
    sessionId: string,
    clientId?: string,
    options?: { cancelReason?: 'user' | 'interrupted' },
  ): Promise<void> {
    await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/cancel`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(
          options?.cancelReason
            ? { _meta: { 'qwen.cancelReason': options.cancelReason } }
            : {},
        ),
      },
      async (res) => {
        if (!res.ok && res.status !== 204) {
          throw await this.failOnError(res, 'POST /session/:id/cancel');
        }
        // Drain so undici doesn't keep the socket pinned waiting for
        // the consumer (matches the respondToPermission rationale).
        // 本体を捨てて（drain）、undici が利用者を待ってソケットを保持し続けないようにする（respondToPermission と同じ理由）。
        try {
          await res.body?.cancel();
        } catch {
          /* body already consumed or no body （本体は消費済みか、本体が無い） */
        }
      },
    );
  }

  // -- Events stream ----------------------------------------------------- （イベントストリーム）

  // 【補足】セッションのイベント（SSE）を購読する非同期ジェネレーター。`for await (const ev of client.subscribeEvents(id))`
  // の形で使い、メッセージ本文の差分・ツール呼び出し・権限要求・ターン完了などのイベントを順に受け取る。
  // 接続が切れたら opts.lastEventId / epoch を指定して呼び直せば続きから再開できる。
  async *subscribeEvents(
    sessionId: string,
    opts: SubscribeOptions = {},
  ): AsyncGenerator<DaemonEvent> {
    // Delegate entirely to the transport. The transport handles
    // connect-phase timeout, Last-Event-ID, epoch pairing, maxQueued,
    // content-type validation, and SSE parsing (for REST) or JSON-RPC
    // notification filtering (for ACP transports).
    //
    // 日本語
    // 処理はすべてトランスポートに委譲する。トランスポートは接続フェーズのタイムアウト、Last-Event-ID、
    // エポックの対応付け、maxQueued、Content-Type の検証、そして SSE のパース（REST の場合）または
    // JSON-RPC 通知の絞り込み（ACP トランスポートの場合）を担当する。
    // 【補足】`yield*` は別のジェネレーターが出す値をそのまま自分の値として流す構文（委譲）。
    yield* this.transport.subscribeEvents(sessionId, {
      lastEventId: opts.lastEventId,
      epoch: opts.epoch,
      onEpoch: opts.onEpoch,
      maxQueued: opts.maxQueued,
      clientId: opts.clientId,
      sseConnectReason: opts.sseConnectReason,
      previousSseStreamId: opts.previousSseStreamId,
      onSseStreamAccepted: opts.onSseStreamAccepted,
      onEventStreamReady: opts.onEventStreamReady,
      signal: opts.signal,
      connectTimeoutMs: this.fetchTimeoutMs || undefined,
    });
  }

  // -- Permissions ------------------------------------------------------- （権限（permission）の応答）

  /**
   * Cast a permission vote. Returns true when the daemon accepted the vote,
   * false on 404 (request unknown or already resolved by another client —
   * the typical "lost the race" outcome under multi-client fan-out).
   *
   * 日本語
   * 権限要求に投票する（許可 / 拒否を返す）。デーモンが投票を受け付けたら true、404（不明な要求、または
   * 別のクライアントが既に解決済み — 複数クライアントへ同時配信したときの典型的な「競争に負けた」結果）なら false を返す。
   */
  async respondToPermission(
    requestId: string,
    response: PermissionResponse,
    clientId?: string,
  ): Promise<boolean> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/permission/${urlEncode(requestId)}`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(response),
      },
      async (res) => {
        if (res.status === 200) {
          // Drain the body so undici doesn't keep the underlying socket
          // pinned waiting for the consumer. On long-running clients with
          // frequent permission votes this would exhaust the connection
          // pool. Use `res.body?.cancel()` rather than `await res.json()`
          // because the daemon returns `{}` (no useful payload here) and
          // cancel is cheaper than a parse round-trip.
          //
          // 日本語
          // 本体を捨てて、undici が利用者を待って下層のソケットを保持し続けないようにする。権限投票が頻繁な
          // 長時間稼働のクライアントでは、これをしないとコネクションプールを使い果たす。デーモンは `{}`（ここでは
          // 有用な中身なし）を返すので、`await res.json()` ではなく `res.body?.cancel()` を使う。パースするより安い。
          try {
            await res.body?.cancel();
          } catch {
            /* body already consumed or no body （本体は消費済みか、本体が無い） */
          }
          return true;
        }
        if (res.status === 404) {
          try {
            await res.body?.cancel();
          } catch {
            /* body already consumed or no body （本体は消費済みか、本体が無い） */
          }
          return false;
        }
        throw await this.failOnError(res, 'POST /permission/:requestId');
      },
    );
  }

  /**
   * Cast a permission vote against an explicit daemon session. New clients
   * should prefer this once `capabilities.features` includes
   * `session_permission_vote`; the legacy request-id-only route remains for
   * older daemons.
   *
   * 日本語
   * 明示的なデーモンセッションに対して権限の投票をする。`capabilities.features` に `session_permission_vote` が
   * 含まれるようになったら、新しいクライアントはこちらを優先すべき。リクエスト ID だけを使う旧来のルートは
   * 古いデーモン向けに残っている。
   */
  async respondToSessionPermission(
    sessionId: string,
    requestId: string,
    response: PermissionResponse,
    clientId?: string,
  ): Promise<boolean> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/permission/${urlEncode(requestId)}`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(response),
      },
      async (res) => {
        if (res.status === 200) {
          try {
            await res.body?.cancel();
          } catch {
            /* body already consumed or no body （本体は消費済みか、本体が無い） */
          }
          return true;
        }
        if (res.status === 404) {
          try {
            await res.body?.cancel();
          } catch {
            /* body already consumed or no body （本体は消費済みか、本体が無い） */
          }
          return false;
        }
        throw await this.failOnError(
          res,
          'POST /session/:id/permission/:requestId',
        );
      },
    );
  }

  // -- Session lifecycle --------------------------------------------------- （セッションのライフサイクル）

  /**
   * Close a daemon session. The daemon treats DELETE as idempotent for SDK
   * callers: both 204 (closed) and 404 (already gone) resolve successfully.
   *
   * 日本語
   * デーモンのセッションを閉じる。デーモンは SDK の呼び出し側に対して DELETE を冪等に扱う:
   * 204（閉じた）と 404（既に無い）のどちらも成功として resolve する。
   */
  async closeSession(sessionId: string, clientId?: string): Promise<void> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}`,
      {
        method: 'DELETE',
        headers: this.headers({}, clientId),
      },
      async (res) => {
        if (res.status === 204 || res.status === 404) {
          try {
            await res.body?.cancel();
          } catch {
            /* body already consumed or no body （本体は消費済みか、本体が無い） */
          }
          return;
        }
        throw await this.failOnError(res, 'DELETE /session/:id');
      },
    );
  }

  async detachSession(sessionId: string, clientId?: string): Promise<void> {
    if (!clientId) return;
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/detach`,
      {
        method: 'POST',
        headers: this.headers({}, clientId),
      },
      async (res) => {
        if (res.status === 204 || res.status === 404) {
          try {
            await res.body?.cancel();
          } catch {
            /* body already consumed or no body （本体は消費済みか、本体が無い） */
          }
          return;
        }
        throw await this.failOnError(res, 'POST /session/:id/detach');
      },
    );
  }

  async deleteSessionsData(
    sessionIds: string[],
    clientId?: string,
  ): Promise<{
    removed: string[];
    notFound: string[];
    errors: Array<{ sessionId: string; error: string }>;
  }> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/sessions/delete`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({ sessionIds }),
      },
      async (res) => {
        if (res.ok) {
          return (await res.json()) as {
            removed: string[];
            notFound: string[];
            errors: Array<{ sessionId: string; error: string }>;
          };
        }
        throw await this.failOnError(res, 'POST /sessions/delete');
      },
    );
  }

  async archiveSessionsData(
    sessionIds: string[],
    clientIdOrOptions?:
      | string
      | { resolveConflicts?: boolean; requireIdle?: boolean },
    clientId?: string,
  ): Promise<DaemonArchiveSessionsResult> {
    const options =
      typeof clientIdOrOptions === 'object' ? clientIdOrOptions : undefined;
    return await this.fetchWithTimeout(
      `${this.baseUrl}/sessions/archive`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          typeof clientIdOrOptions === 'string' ? clientIdOrOptions : clientId,
        ),
        body: JSON.stringify({
          sessionIds,
          ...(options?.resolveConflicts !== undefined
            ? { resolveConflicts: options.resolveConflicts }
            : {}),
          ...(options?.requireIdle !== undefined
            ? { requireIdle: options.requireIdle }
            : {}),
        }),
      },
      async (res) => {
        if (res.ok) {
          return (await res.json()) as DaemonArchiveSessionsResult;
        }
        throw await this.failOnError(res, 'POST /sessions/archive');
      },
    );
  }

  async unarchiveSessionsData(
    sessionIds: string[],
    clientIdOrOptions?: string | { resolveConflicts?: boolean },
    clientId?: string,
  ): Promise<DaemonUnarchiveSessionsResult> {
    const options =
      typeof clientIdOrOptions === 'object' ? clientIdOrOptions : undefined;
    return await this.fetchWithTimeout(
      `${this.baseUrl}/sessions/unarchive`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          typeof clientIdOrOptions === 'string' ? clientIdOrOptions : clientId,
        ),
        body: JSON.stringify({
          sessionIds,
          ...(options?.resolveConflicts !== undefined
            ? { resolveConflicts: options.resolveConflicts }
            : {}),
        }),
      },
      async (res) => {
        if (res.ok) {
          return (await res.json()) as DaemonUnarchiveSessionsResult;
        }
        throw await this.failOnError(res, 'POST /sessions/unarchive');
      },
    );
  }

  // -- Auth device-flow --------------------------------------------------- （認証のデバイスフロー（device flow））

  async getSubscriptionConfig(
    opts: { signal?: AbortSignal } = {},
  ): Promise<DaemonSubscriptionConfig> {
    return this.fetchWithTimeout(
      `${this.baseUrl}/auth/subscription${this.subscriptionPaywallQuery}`,
      { headers: this.headers({}), signal: opts.signal },
      async (res) => {
        if (!res.ok)
          throw await this.failOnError(res, 'GET /auth/subscription');
        return (await res.json()) as DaemonSubscriptionConfig;
      },
    );
  }

  async startSubscriptionLogin(): Promise<DaemonSubscriptionFlow> {
    return this.fetchWithTimeout(
      `${this.baseUrl}/auth/subscription/flows${this.subscriptionPaywallQuery}`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: '{}',
      },
      async (res) => {
        if (!res.ok)
          throw await this.failOnError(res, 'POST /auth/subscription/flows');
        return (await res.json()) as DaemonSubscriptionFlow;
      },
    );
  }

  async getSubscriptionLogin(
    id: string,
    opts: { signal?: AbortSignal } = {},
  ): Promise<DaemonSubscriptionFlow> {
    return this.fetchWithTimeout(
      `${this.baseUrl}/auth/subscription/flows/${urlEncode(id)}`,
      { headers: this.headers({}), signal: opts.signal },
      async (res) => {
        if (!res.ok)
          throw await this.failOnError(res, 'GET /auth/subscription/flows/:id');
        return (await res.json()) as DaemonSubscriptionFlow;
      },
    );
  }

  async cancelSubscriptionLogin(id: string): Promise<void> {
    return this.fetchWithTimeout(
      `${this.baseUrl}/auth/subscription/flows/${urlEncode(id)}`,
      { method: 'DELETE', headers: this.headers({}) },
      async (res) => {
        if (res.status !== 204 && res.status !== 404)
          throw await this.failOnError(
            res,
            'DELETE /auth/subscription/flows/:id',
          );
      },
    );
  }

  async getSubscriptionUserInfo(
    opts: { signal?: AbortSignal } = {},
  ): Promise<DaemonSubscriptionUserInfo | null> {
    return this.fetchWithTimeout(
      `${this.baseUrl}/auth/subscription/userinfo`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: '{}',
        signal: opts.signal,
      },
      async (res) => {
        if (!res.ok)
          throw await this.failOnError(res, 'POST /auth/subscription/userinfo');
        return (await res.json()) as DaemonSubscriptionUserInfo | null;
      },
    );
  }

  async getSubscriptionDefaultModel(
    opts: { signal?: AbortSignal; settingsScope?: 'provider' } = {},
  ): Promise<{
    modelId: string;
    runtimeSync?: DaemonModelProviderRuntimeSyncResult;
  }> {
    const route = '/auth/subscription/model';
    return this.fetchWithTimeout(
      `${this.baseUrl}${route}`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ settingsScope: opts.settingsScope }),
        signal: opts.signal,
      },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, `POST ${route}`);
        return (await res.json()) as {
          modelId: string;
          runtimeSync?: DaemonModelProviderRuntimeSyncResult;
        };
      },
      opts.settingsScope === 'provider' && !this.hasExplicitFetchTimeout
        ? SUBSCRIPTION_ACTIVATION_TIMEOUT_MS
        : undefined,
    );
  }

  async signOutSubscription(): Promise<void> {
    return this.fetchWithTimeout(
      `${this.baseUrl}/auth/subscription/revoke`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: '{}',
      },
      async (res) => {
        if (!res.ok)
          throw await this.failOnError(res, 'POST /auth/subscription/revoke');
      },
    );
  }

  /**
   * Start an OAuth device-flow login for the given provider. The daemon
   * polls the IdP in the background and emits typed `auth_device_flow_*`
   * SSE events; callers can also poll `getDeviceFlow(...)`.
   *
   * Per-provider singleton: a repeat call while a flow is already pending
   * for the same provider is an idempotent take-over and returns the
   * existing entry rather than starting a fresh IdP request. The
   * `attached` field on the result distinguishes the two cases.
   *
   * 日本語
   * 指定したプロバイダーで OAuth のデバイスフロー（device flow）ログインを開始する。デーモンはバックグラウンドで
   * IdP（認証サーバー）をポーリングし、型付きの `auth_device_flow_*` SSE イベントを送る。呼び出し側は
   * `getDeviceFlow(...)` でポーリングすることもできる。
   *
   * プロバイダーごとのシングルトン: 同じプロバイダーのフローが保留中のときに再度呼ぶと、冪等な引き継ぎとなり、
   * 新しい IdP リクエストを始めずに既存のエントリを返す。結果の `attached` フィールドで 2 つの場合を区別できる。
   * 【補足】デバイスフロー = 画面に表示されたコードを別の端末のブラウザで入力してログインする方式
   * （入力手段の乏しい CLI やリモート環境向け）。
   */
  async startDeviceFlow(opts: {
    providerId: DaemonAuthProviderId;
    clientId?: string;
  }): Promise<DaemonDeviceFlowStartResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/auth/device-flow`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts.clientId,
        ),
        body: JSON.stringify({ providerId: opts.providerId }),
      },
      async (res) => {
        if (res.status !== 200 && res.status !== 201) {
          throw await this.failOnError(res, 'POST /workspace/auth/device-flow');
        }
        return (await res.json()) as DaemonDeviceFlowStartResult;
      },
    );
  }

  async getDeviceFlow(
    deviceFlowId: string,
    opts: { clientId?: string; signal?: AbortSignal } = {},
  ): Promise<DaemonDeviceFlowState> {
    // Forward `signal` into `fetchWithTimeout`, which composes it
    // with the per-request `fetchTimeoutMs` controller. Without this,
    // an `awaitCompletion` caller that aborts mid-poll could not cancel
    // the in-flight GET -- only the post-await guard would notice, but
    // that runs only after the body is already settled (or the
    // daemon-side `fetchTimeoutMs` fires, which can be 30s+).
    //
    // 日本語
    // `signal` を `fetchWithTimeout` に渡し、リクエストごとの `fetchTimeoutMs` のコントローラーと合成させる。
    // これが無いと、ポーリング中に中断した `awaitCompletion` の呼び出し側は実行中の GET を取り消せない —
    // await 後のガードでしか気付けないが、それは本体が確定した後（またはデーモン側の `fetchTimeoutMs`
    // （30 秒以上になり得る）が発火した後）にしか実行されない。
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/auth/device-flow/${urlEncode(deviceFlowId)}`,
      { headers: this.headers({}, opts.clientId), signal: opts.signal },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'GET /workspace/auth/device-flow/:id',
          );
        }
        return (await res.json()) as DaemonDeviceFlowState;
      },
    );
  }

  /**
   * Cancel a pending device-flow. Idempotent: terminal entries return
   * 204 (no-op); unknown ids return 404 — both resolve here, matching
   * the SDK's `closeSession` shape.
   *
   * 日本語
   * 保留中のデバイスフローを取り消す。冪等: 終了済みのエントリは 204（何もしない）、不明な ID は 404 を返す —
   * どちらもここでは resolve し、SDK の `closeSession` と同じ形にしている。
   */
  async cancelDeviceFlow(
    deviceFlowId: string,
    opts: { clientId?: string } = {},
  ): Promise<void> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/auth/device-flow/${urlEncode(deviceFlowId)}`,
      {
        method: 'DELETE',
        headers: this.headers({}, opts.clientId),
      },
      async (res) => {
        if (res.status === 204 || res.status === 404) {
          try {
            await res.body?.cancel();
          } catch {
            /* body already consumed or no body （本体は消費済みか、本体が無い） */
          }
          return;
        }
        throw await this.failOnError(
          res,
          'DELETE /workspace/auth/device-flow/:id',
        );
      },
    );
  }

  /** Snapshot of persisted auth credentials + currently pending device-flows. （永続化済みの認証情報と、現在保留中のデバイスフローのスナップショット） */
  async getAuthStatus(
    opts: { clientId?: string } = {},
  ): Promise<DaemonAuthStatusSnapshot> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/auth/status`,
      { headers: this.headers({}, opts.clientId) },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/auth/status');
        }
        return (await res.json()) as DaemonAuthStatusSnapshot;
      },
    );
  }

  async getAuthProviders(): Promise<DaemonAuthProviderCatalog> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/auth/providers`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/auth/providers');
        }
        return (await res.json()) as DaemonAuthProviderCatalog;
      },
    );
  }

  async installAuthProvider(
    req: DaemonAuthProviderInstallRequest,
  ): Promise<DaemonAuthProviderInstallResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/auth/provider`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(req),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/auth/provider');
        }
        return (await res.json()) as DaemonAuthProviderInstallResult;
      },
      this.hasExplicitFetchTimeout
        ? undefined
        : DEFAULT_PROVIDER_MUTATION_TIMEOUT_MS,
    );
  }

  async addWorkspace(
    cwd: string,
    options: { persist?: boolean; displayName?: string } = {},
  ): Promise<{
    id: string;
    cwd: string;
    displayName?: string;
    primary: boolean;
    trusted: boolean;
    persisted?: boolean;
  }> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspaces`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          cwd,
          ...(options.persist ? { persist: true } : {}),
          ...(options.displayName !== undefined
            ? { displayName: options.displayName }
            : {}),
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspaces');
        }
        return (await res.json()) as {
          id: string;
          cwd: string;
          displayName?: string;
          primary: boolean;
          trusted: boolean;
          persisted?: boolean;
        };
      },
    );
  }

  async getWorkspaceOrder(): Promise<{ cwds: string[] }> {
    return this.jsonRequest('/workspace-order', 'GET /workspace-order', {
      mode: 'rest',
    });
  }

  async setWorkspaceOrder(
    cwds: readonly string[],
  ): Promise<{ cwds: string[] }> {
    return this.jsonRequest('/workspace-order', 'POST /workspace-order', {
      method: 'POST',
      body: { cwds },
      mode: 'rest',
    });
  }

  async updateWorkspace(
    workspaceSelector: string,
    update: DaemonWorkspaceUpdate,
  ): Promise<DaemonWorkspaceCapability> {
    return await this.workspaceJsonRequest<DaemonWorkspaceCapability>(
      urlEncode(workspaceSelector),
      '',
      'PATCH /workspaces/:workspace',
      { method: 'PATCH', body: update, mode: 'rest' },
    );
  }

  /** Requests a process-local workspace in a daemon-managed empty directory. （デーモンが管理する空ディレクトリに、プロセス内だけのワークスペースを作るよう要求する） */
  async addScratchWorkspace(): Promise<{
    id: string;
    cwd: string;
    primary: boolean;
    trusted: boolean;
    persisted: false;
  }> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspaces`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ kind: 'scratch' }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspaces');
        }
        return (await res.json()) as {
          id: string;
          cwd: string;
          primary: boolean;
          trusted: boolean;
          persisted: false;
        };
      },
    );
  }

  /** Starts an asynchronous clone of `url` into a new `target` directory. （`url` を新しい `target` ディレクトリへ非同期に clone し始める） */
  async startGitWorkspaceClone(input: {
    url: string;
    target: string;
  }): Promise<{ jobId: string }> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspaces`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ kind: 'git', ...input }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspaces { kind: "git" }');
        }
        return (await res.json()) as { jobId: string };
      },
    );
  }

  async getGitWorkspaceCloneJob(jobId: string): Promise<DaemonGitCloneJob> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace-git-clone-jobs/${urlEncode(jobId)}`,
      { method: 'GET', headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'GET /workspace-git-clone-jobs/:jobId',
          );
        }
        return (await res.json()) as DaemonGitCloneJob;
      },
    );
  }

  async cancelGitWorkspaceClone(jobId: string): Promise<DaemonGitCloneJob> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace-git-clone-jobs/${urlEncode(jobId)}`,
      { method: 'DELETE', headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'DELETE /workspace-git-clone-jobs/:jobId',
          );
        }
        return (await res.json()) as DaemonGitCloneJob;
      },
    );
  }

  // -- Lifecycle / disposal ------------------------------------------------ （ライフサイクル / 破棄）

  /**
   * Release transport resources (WS close, etc.). Idempotent.
   * After `dispose()`, further calls to `fetch` / `subscribeEvents`
   * on the underlying transport throw `DaemonTransportClosedError`.
   *
   * 日本語
   * トランスポートの資源（WebSocket の接続など）を解放する。冪等。
   * `dispose()` 後に下層のトランスポートで `fetch` / `subscribeEvents` を呼ぶと `DaemonTransportClosedError` を投げる。
   * 【補足】世代カウンターを進めることで、dispose 前に始まった capabilities() の結果が後から届いても
   * キャッシュに書き込まれないようにしている。
   */
  dispose(): void {
    this.restoreBudgetGeneration = ++this.capabilitiesGeneration;
    this.capabilitiesRequest = undefined;
    this.capabilityFeatures = undefined;
    this.attachmentCapabilitiesGeneration += 1;
    this.attachmentCapabilitiesRequest = undefined;
    this.attachmentCapabilities = undefined;
    // Dropping in-flight entries makes the next workspace-providers call
    // start a fresh request, which the disposed transport rejects with
    // DaemonTransportClosedError — matching how every other post-dispose
    // request behaves. The settle handlers' identity guard keeps a late
    // settle from deleting a newer entry after this clear.
    //
    // 日本語
    // 実行中のエントリを捨てると、次の workspace-providers 呼び出しは新しいリクエストを始め、破棄済みの
    // トランスポートが DaemonTransportClosedError で拒否する — 他の dispose 後のリクエストと同じ挙動になる。
    // 確定ハンドラーの同一性チェックにより、この clear の後に遅れて確定したものが新しいエントリを消すことはない。
    this.workspaceProvidersInFlight.clear();
    this.transport.dispose();
  }

  callMcpAppTool(
    sessionId: string,
    request: DaemonMcpAppToolCall,
    clientId: string,
    signal?: AbortSignal,
  ): Promise<DaemonMcpAppToolResult> {
    return this.jsonRequest(
      `/session/${encodeURIComponent(sessionId)}/mcp-app/tools/call`,
      'MCP App tool call failed',
      {
        method: 'POST',
        body: request,
        clientId,
        signal,
        timeoutMs: 310_000,
        mode: 'rest',
      },
    );
  }

  getGeneratedUiState(
    sessionId: string,
    cardId: string,
    clientId: string,
  ): Promise<DaemonGeneratedUiState> {
    return this.jsonRequest(
      `/session/${urlEncode(sessionId)}/generated-ui/state/${urlEncode(cardId)}`,
      'GET /session/:id/generated-ui/state/:cardId',
      { clientId, mode: 'rest' },
    );
  }

  /** Stale and oversized writes resolve with their outcome; other failures throw. （古い書き込みや大きすぎる書き込みは結果を伴って resolve し、それ以外の失敗は例外を投げる） */
  async setGeneratedUiState(
    sessionId: string,
    cardId: string,
    write: { baseRevision: number; value: unknown },
    clientId: string,
  ): Promise<DaemonGeneratedUiStateWriteResult> {
    const label = 'PUT /session/:id/generated-ui/state/:cardId';
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/generated-ui/state/${urlEncode(cardId)}`,
      {
        method: 'PUT',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(write),
      },
      async (res) => {
        // 409 also covers the card limit, which is an error without an outcome. （409 はカード数の上限にも使われ、これは結果を伴わないエラー）
        if (res.status !== 409 && res.status !== 413 && !res.ok)
          throw await this.failOnError(res, label);
        const body = (await res.json()) as {
          outcome?: unknown;
          error?: unknown;
        };
        if (
          body.outcome === 'saved' ||
          body.outcome === 'stale' ||
          body.outcome === 'too_large'
        )
          return body as DaemonGeneratedUiStateWriteResult;
        throw new DaemonHttpError(
          res.status,
          body,
          `${label}: ${typeof body.error === 'string' ? body.error : `HTTP ${res.status}`}`,
        );
      },
      undefined,
      'rest',
    );
  }

  listSessionSources(
    sessionId: string,
    clientId?: string,
  ): Promise<SessionSourcesResult> {
    return this.jsonRequest(
      `/session/${urlEncode(sessionId)}/sources`,
      'GET /session/:id/sources',
      { clientId, mode: 'rest' },
    );
  }

  upsertSessionSource(
    sessionId: string,
    source: SessionSourceInput,
    clientId?: string,
  ): Promise<SessionSourceUpsertResult> {
    return this.jsonRequest(
      `/session/${urlEncode(sessionId)}/sources`,
      'POST /session/:id/sources',
      { method: 'POST', body: source, clientId, mode: 'rest' },
    );
  }

  removeSessionSource(
    sessionId: string,
    sourceId: string,
    clientId?: string,
  ): Promise<SessionSourceRemoveResult> {
    return this.jsonRequest(
      `/session/${urlEncode(sessionId)}/sources/${urlEncode(sourceId)}`,
      'DELETE /session/:id/sources/:sourceId',
      { method: 'DELETE', clientId, mode: 'rest' },
    );
  }

  // -- Session artifacts --------------------------------------------------- （セッションの成果物（artifact））

  async listSessionArtifacts(
    sessionId: string,
    clientId?: string,
  ): Promise<DaemonSessionArtifactsEnvelope> {
    return await this.jsonRequest<DaemonSessionArtifactsEnvelope>(
      `/session/${urlEncode(sessionId)}/artifacts`,
      'GET /session/:id/artifacts',
      { clientId },
    );
  }

  async addSessionArtifact(
    sessionId: string,
    artifact: DaemonSessionArtifactInput,
    clientId?: string,
  ): Promise<DaemonSessionArtifactMutationResult> {
    return await this.jsonRequest<DaemonSessionArtifactMutationResult>(
      `/session/${urlEncode(sessionId)}/artifacts`,
      'POST /session/:id/artifacts',
      {
        method: 'POST',
        body: artifact,
        clientId,
      },
    );
  }

  async removeSessionArtifact(
    sessionId: string,
    artifactId: string,
    clientId?: string,
  ): Promise<DaemonSessionArtifactMutationResult> {
    return await this.jsonRequest<DaemonSessionArtifactMutationResult>(
      `/session/${urlEncode(sessionId)}/artifacts/${urlEncode(artifactId)}`,
      'DELETE /session/:id/artifacts/:artifactId',
      {
        method: 'DELETE',
        clientId,
      },
    );
  }

  // -- Session metadata ---------------------------------------------------- （セッションのメタデータ）

  /**
   * Patch mutable session metadata and return the effective stored metadata
   * reported by the daemon.
   *
   * 日本語
   * セッションの変更可能なメタデータを部分更新し、デーモンが報告する実際に保存されたメタデータを返す。
   */
  async updateSessionMetadata(
    sessionId: string,
    metadata: {
      displayName?: string;
      /** Best-effort initial title for a session without a custom title. （独自タイトルを持たないセッション向けの、ベストエフォートの初期タイトル） */
      initialDisplayName?: string;
      pr?: Omit<DaemonSessionPrInfo, 'issues'>;
    },
    clientId?: string,
  ): Promise<SessionMetadataResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/metadata`,
      {
        method: 'PATCH',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(metadata),
      },
      async (res) => {
        if (res.status === 200) {
          const body = (await res.json()) as {
            displayName?: unknown;
            prs?: unknown;
          };
          const result: SessionMetadataResult = {};
          if (typeof body.displayName === 'string') {
            result.displayName = body.displayName;
          }
          if (Array.isArray(body.prs)) {
            // Per-entry gate: a buggy or hostile daemon response cannot
            // surface a non-http(s) url or malformed number downstream (the
            // tooltip renders these as links). Valid entries survive.
            // エントリごとの検査: バグのある、または悪意あるデーモンの応答が、http(s) 以外の URL や不正な番号を
            // 下流に流せないようにする（ツールチップはこれらをリンクとして描画する）。正しいエントリは残す。
            const valid = body.prs.filter(isDaemonSessionPrInfo);
            if (valid.length > 0) result.prs = valid;
          }
          return result;
        }
        throw await this.failOnError(res, 'PATCH /session/:id/metadata');
      },
    );
  }
}

// 【補足】特定のワークスペースに限定したクライアント。DaemonClient.workspaceById() / workspaceByCwd() で生成される。
// - `workspaceSelector` は URL エンコード済みのワークスペース ID またはパスで、多くのメソッドは
//   `/workspaces/<selector>/...` 形式のルートを `client.workspaceJsonRequest()` 経由で呼ぶ。
// - 通信・認証・タイムアウトは親の DaemonClient のものをそのまま共有する（自分では状態を持たない）。
// - コンストラクタ引数に `private readonly` を付けると、その引数が同名のフィールドとして自動的に定義される
//   （TypeScript のパラメータプロパティ。Java でいう「フィールド宣言 + コンストラクタでの代入」を 1 行で書く記法）。
export class WorkspaceDaemonClient {
  constructor(
    private readonly client: DaemonClient,
    private readonly workspaceSelector: string,
  ) {}

  async restoreWorktreeSession(
    sessionId: string,
    req: RestoreWorktreeSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonRestoredSession> {
    // workspaceByCwd stores an encoded URL selector, not a filesystem path.
    // workspaceByCwd が保存しているのはファイルシステムのパスではなく、URL エンコードされたセレクター（そのためデコードする）。
    const selector = decodeURIComponent(this.workspaceSelector);
    const workspaceCwd =
      req.workspaceCwd ??
      (selector.startsWith('/') ||
      /^[A-Za-z]:[\\/]/.test(selector) ||
      selector.startsWith('\\\\')
        ? selector
        : undefined);
    if (workspaceCwd === undefined) {
      throw new Error('Worktree restore requires a registered workspace cwd');
    }
    return await this.client.restoreWorktreeSession(
      sessionId,
      { ...req, workspaceCwd },
      clientId,
    );
  }

  modelPreferences(): Promise<DaemonModelPreferences> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/model-preferences',
      'GET /workspaces/:workspace/model-preferences',
      { mode: 'rest' },
    );
  }

  updateModelPreferences(
    patch: DaemonModelPreferencesPatch,
  ): Promise<DaemonModelPreferences> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/model-preferences',
      'PATCH /workspaces/:workspace/model-preferences',
      { method: 'PATCH', body: patch, mode: 'rest' },
    );
  }

  workspaceMcp(): Promise<DaemonWorkspaceMcpStatus> {
    return this.get('/mcp', 'GET /workspaces/:workspace/mcp');
  }

  directories(): Promise<DaemonWorkspaceDirectories> {
    return this.get('/directories', 'GET /workspaces/:workspace/directories');
  }

  addDirectory(path: string): Promise<DaemonWorkspaceDirectoriesMutation> {
    return this.post(
      '/directories',
      'POST /workspaces/:workspace/directories',
      { path },
    );
  }

  removeDirectory(path: string): Promise<DaemonWorkspaceDirectoriesMutation> {
    const query = new URLSearchParams({ path });
    return this.client.workspaceJsonRequest<DaemonWorkspaceDirectoriesMutation>(
      this.workspaceSelector,
      `/directories?${query.toString()}`,
      'DELETE /workspaces/:workspace/directories',
      { method: 'DELETE', mode: 'rest' },
    );
  }

  mcpConfig(): Promise<DaemonWorkspaceMcpConfigStatus> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceMcpConfigStatus>(
      this.workspaceSelector,
      '/config/mcp/servers',
      'GET /workspaces/:workspace/config/mcp/servers',
      { mode: 'rest' },
    );
  }

  setMcpServer(
    name: string,
    config: Record<string, unknown>,
  ): Promise<DaemonMcpConfigMutationResult> {
    return this.client.workspaceJsonRequest<DaemonMcpConfigMutationResult>(
      this.workspaceSelector,
      `/config/mcp/servers/${urlEncode(name)}`,
      'PUT /workspaces/:workspace/config/mcp/servers/:name',
      {
        method: 'PUT',
        body: { scope: 'workspace', config },
        mode: 'rest',
      },
    );
  }

  removeMcpServer(name: string): Promise<DaemonMcpConfigMutationResult> {
    return this.client.workspaceJsonRequest<DaemonMcpConfigMutationResult>(
      this.workspaceSelector,
      `/config/mcp/servers/${urlEncode(name)}?scope=workspace`,
      'DELETE /workspaces/:workspace/config/mcp/servers/:name',
      { method: 'DELETE', mode: 'rest' },
    );
  }

  setMcpServerEnabled(
    name: string,
    enabled: boolean,
  ): Promise<DaemonMcpConfigMutationResult> {
    return this.client.workspaceJsonRequest<DaemonMcpConfigMutationResult>(
      this.workspaceSelector,
      `/config/mcp/${urlEncode(name)}/${enabled ? 'enable' : 'disable'}`,
      'POST /workspaces/:workspace/config/mcp/:server/:action',
      { method: 'POST', body: {}, mode: 'rest' },
    );
  }

  runtimeMcp(): Promise<DaemonWorkspaceMcpStatus> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceMcpStatus>(
      this.workspaceSelector,
      '/runtime/mcp',
      'GET /workspaces/:workspace/runtime/mcp',
      { mode: 'rest' },
    );
  }

  runtimeMcpTools(serverName: string): Promise<DaemonWorkspaceMcpToolsStatus> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceMcpToolsStatus>(
      this.workspaceSelector,
      `/runtime/mcp/${urlEncode(serverName)}/tools`,
      'GET /workspaces/:workspace/runtime/mcp/:server/tools',
      { mode: 'rest' },
    );
  }

  runtimeMcpResources(
    serverName: string,
  ): Promise<DaemonWorkspaceMcpResourcesStatus> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceMcpResourcesStatus>(
      this.workspaceSelector,
      `/runtime/mcp/${urlEncode(serverName)}/resources`,
      'GET /workspaces/:workspace/runtime/mcp/:server/resources',
      { mode: 'rest' },
    );
  }

  reloadRuntimeMcp(
    options: DaemonWorkspaceMcpReloadOptions = {},
  ): Promise<DaemonWorkspaceMcpReloadResult> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceMcpReloadResult>(
      this.workspaceSelector,
      '/runtime/mcp/reload',
      'POST /workspaces/:workspace/runtime/mcp/reload',
      {
        method: 'POST',
        body: options,
        mode: 'rest',
        timeoutMs: MCP_RESTART_DEFAULT_TIMEOUT_MS,
      },
    );
  }

  restartRuntimeMcpServer(serverName: string): Promise<DaemonMcpRestartResult> {
    return this.client.workspaceJsonRequest<DaemonMcpRestartResult>(
      this.workspaceSelector,
      `/runtime/mcp/${urlEncode(serverName)}/restart`,
      'POST /workspaces/:workspace/runtime/mcp/:server/restart',
      {
        method: 'POST',
        body: {},
        mode: 'rest',
        timeoutMs: MCP_RESTART_DEFAULT_TIMEOUT_MS,
      },
    );
  }

  manageRuntimeMcpServer(
    serverName: string,
    action: 'approve' | 'authenticate' | 'clear-auth',
  ): Promise<DaemonMcpManageResult> {
    return this.client.workspaceJsonRequest<DaemonMcpManageResult>(
      this.workspaceSelector,
      `/runtime/mcp/${urlEncode(serverName)}/${action}`,
      'POST /workspaces/:workspace/runtime/mcp/:server/:action',
      {
        method: 'POST',
        body: {},
        mode: 'rest',
        timeoutMs: MCP_RESTART_DEFAULT_TIMEOUT_MS,
      },
    );
  }

  stopRuntime(
    confirmation: DaemonRuntimeStopRequest,
  ): Promise<DaemonWorkspaceRuntimeStopResult> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceRuntimeStopResult>(
      this.workspaceSelector,
      '/runtime/stop',
      'POST /workspaces/:workspace/runtime/stop',
      {
        method: 'POST',
        body: confirmation,
        timeoutMs: WORKSPACE_RUNTIME_ENSURE_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  ensureRuntime(): Promise<DaemonWorkspaceRuntimeStatus> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceRuntimeStatus>(
      this.workspaceSelector,
      '/runtime/ensure',
      'POST /workspaces/:workspace/runtime/ensure',
      {
        method: 'POST',
        timeoutMs: WORKSPACE_RUNTIME_ENSURE_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  runtimeStatus(): Promise<DaemonWorkspaceRuntimeStatus> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceRuntimeStatus>(
      this.workspaceSelector,
      '/runtime/status',
      'GET /workspaces/:workspace/runtime/status',
      { mode: 'rest' },
    );
  }

  /**
   * Ask the daemon host to open this workspace's directory in the host's OS
   * file manager (Finder/Explorer/xdg-open). Only advertised via the
   * `workspace_local_open` capability; on a headless host the daemon answers
   * 501 `local_path_open_unavailable`.
   *
   * 日本語
   * このワークスペースのディレクトリを、デーモンホストの OS のファイルマネージャー（Finder / Explorer / xdg-open）で
   * 開くよう依頼する。`workspace_local_open` 機能でのみ告知される。ヘッドレスなホストではデーモンは
   * 501 `local_path_open_unavailable` を返す。
   */
  async openLocally(): Promise<void> {
    await this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/open',
      'POST /workspaces/:workspace/open',
      { method: 'POST', body: {}, mode: 'rest' },
    );
  }

  /**
   * Ask the daemon host to open a terminal window in this workspace's
   * directory (Terminal.app/wt.exe/a Linux terminal emulator). Only
   * advertised via the `workspace_local_terminal` capability; on a headless
   * host the daemon answers 501 `local_path_open_unavailable`.
   *
   * 日本語
   * このワークスペースのディレクトリでターミナルウィンドウ（Terminal.app / wt.exe / Linux の端末エミュレーター）を
   * 開くよう、デーモンホストに依頼する。`workspace_local_terminal` 機能でのみ告知される。ヘッドレスなホストでは
   * デーモンは 501 `local_path_open_unavailable` を返す。
   */
  async openTerminalLocally(): Promise<void> {
    await this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/open',
      'POST /workspaces/:workspace/open',
      { method: 'POST', body: { target: 'terminal' }, mode: 'rest' },
    );
  }

  /**
   * Send text directly through this exact workspace's channel worker.
   * A successful capability pre-flight does not guarantee worker liveness;
   * callers must treat 503 `channel_worker_unavailable` as an expected outcome.
   *
   * 日本語
   * まさにこのワークスペースのチャネルワーカーを通じて、テキストを直接送信する。
   * 機能の事前確認が成功してもワーカーが生きている保証はないので、呼び出し側は 503 `channel_worker_unavailable` を
   * 想定内の結果として扱う必要がある。
   */
  notify(
    req: DaemonChannelNotifyRequest,
    opts?: { timeoutMs?: number },
  ): Promise<DaemonChannelNotifyResult> {
    return this.client.workspaceJsonRequest<DaemonChannelNotifyResult>(
      this.workspaceSelector,
      '/notify',
      'POST /workspaces/:workspace/notify',
      {
        method: 'POST',
        body: req,
        timeoutMs: opts?.timeoutMs ?? CHANNEL_NOTIFY_DEFAULT_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  workspaceChannelTypes(
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelTypeCatalog> {
    return this.channelRequest(
      '/channel-types',
      'GET /workspaces/:workspace/channel-types',
      undefined,
      opts,
    );
  }

  workspaceChannels(
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelsSnapshot> {
    return this.channelRequest(
      '/channels',
      'GET /workspaces/:workspace/channels',
      undefined,
      opts,
    );
  }

  workspaceChannelEvents(
    query?: DaemonChannelEventsQuery,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelEventsSnapshot> {
    return this.channelRequest(
      `/channels/events${channelEventsQuerySuffix(query)}`,
      'GET /workspaces/:workspace/channels/events',
      undefined,
      opts,
    );
  }

  upsertWorkspaceChannel(
    name: string,
    request: DaemonChannelUpsertRequest,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.channelRequest(
      `/channels/${urlEncode(name)}`,
      'PUT /workspaces/:workspace/channels/:name',
      { method: 'PUT', body: request },
      opts,
    );
  }

  deleteWorkspaceChannel(
    name: string,
    request: DaemonRevisionRequest,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.channelRequest(
      `/channels/${urlEncode(name)}`,
      'DELETE /workspaces/:workspace/channels/:name',
      { method: 'DELETE', body: request },
      opts,
    );
  }

  setWorkspaceChannelStartup(
    name: string,
    request: DaemonChannelStartupRequest,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.channelRequest(
      `/channels/${urlEncode(name)}/startup`,
      'PUT /workspaces/:workspace/channels/:name/startup',
      { method: 'PUT', body: request },
      opts,
    );
  }

  startWorkspaceChannel(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.channelAction(name, 'start', opts);
  }

  stopWorkspaceChannel(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.channelAction(name, 'stop', opts);
  }

  restartWorkspaceChannel(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.channelAction(name, 'restart', opts);
  }

  workspaceChannelPairingRequests(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelPairingRequestsSnapshot> {
    return this.channelRequest(
      `/channels/${urlEncode(name)}/pairing-requests`,
      'GET /workspaces/:workspace/channels/:name/pairing-requests',
      undefined,
      opts,
    );
  }

  approveWorkspaceChannelPairing(
    name: string,
    request: DaemonChannelPairingApprovalRequest,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelPairingApprovalResult> {
    return this.channelRequest(
      `/channels/${urlEncode(name)}/pairing-requests/approve`,
      'POST /workspaces/:workspace/channels/:name/pairing-requests/approve',
      { method: 'POST', body: request },
      opts,
    );
  }

  workspaceChannelPairingApprovals(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelPairingApprovalsSnapshot> {
    return this.channelRequest(
      `/channels/${urlEncode(name)}/pairing-approvals`,
      'GET /workspaces/:workspace/channels/:name/pairing-approvals',
      undefined,
      opts,
    );
  }

  revokeWorkspaceChannelPairingApproval(
    name: string,
    request: DaemonChannelPairingRevocationRequest,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelPairingRevocationResult> {
    return this.channelRequest(
      `/channels/${urlEncode(name)}/pairing-approvals`,
      'DELETE /workspaces/:workspace/channels/:name/pairing-approvals',
      { method: 'DELETE', body: request },
      opts,
    );
  }

  startWorkspaceChannelQrLogin(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelQrLoginStartResult> {
    return this.channelRequest<DaemonChannelQrLoginStartResult>(
      `/channels/${urlEncode(name)}/qr-login`,
      'POST /workspaces/:workspace/channels/:name/qr-login',
      { method: 'POST', body: undefined },
      opts,
    );
  }

  workspaceChannelQrLogin(
    loginId: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelQrLoginView> {
    return this.channelRequest<DaemonChannelQrLoginView>(
      `/channel-qr-logins/${urlEncode(loginId)}`,
      'GET /workspaces/:workspace/channel-qr-logins/:loginId',
      undefined,
      opts,
    );
  }

  cancelWorkspaceChannelQrLogin(
    loginId: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelQrLoginView> {
    return this.channelRequest<DaemonChannelQrLoginView>(
      `/channel-qr-logins/${urlEncode(loginId)}`,
      'DELETE /workspaces/:workspace/channel-qr-logins/:loginId',
      { method: 'DELETE', body: undefined },
      opts,
    );
  }

  private channelAction(
    name: string,
    action: 'start' | 'stop' | 'restart',
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.channelRequest(
      `/channels/${urlEncode(name)}/${action}`,
      `POST /workspaces/:workspace/channels/:name/${action}`,
      { method: 'POST', body: {} },
      opts,
    );
  }

  private channelRequest<T>(
    path: string,
    label: string,
    request: { method: 'PUT' | 'POST' | 'DELETE'; body: unknown } | undefined,
    opts?: DaemonChannelManagementOptions,
  ): Promise<T> {
    return this.client.workspaceJsonRequest<T>(
      this.workspaceSelector,
      path,
      label,
      {
        ...(request ?? {}),
        clientId: opts?.clientId,
        timeoutMs:
          opts?.timeoutMs ??
          (request ? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS : undefined),
        mode: 'rest',
      },
    );
  }

  initializeWorkspaceMcp(): Promise<DaemonWorkspaceMcpInitializeResult> {
    return this.post(
      '/mcp/initialize',
      'POST /workspaces/:workspace/mcp/initialize',
      {},
    );
  }

  reloadWorkspaceMcp(
    options: DaemonWorkspaceMcpReloadOptions = {},
  ): Promise<DaemonWorkspaceMcpInitializeResult> {
    return this.post(
      '/mcp/reload',
      'POST /workspaces/:workspace/mcp/reload',
      options,
    );
  }

  workspaceVoice(clientId?: string): Promise<DaemonWorkspaceVoiceStatus> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceVoiceStatus>(
      this.workspaceSelector,
      '/voice',
      'GET /workspaces/:workspace/voice',
      { clientId, mode: 'rest' },
    );
  }

  setWorkspaceVoice(
    update: DaemonWorkspaceVoiceUpdate,
    clientId?: string,
  ): Promise<DaemonWorkspaceVoiceStatus> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceVoiceStatus>(
      this.workspaceSelector,
      '/voice',
      'POST /workspaces/:workspace/voice',
      { method: 'POST', body: update, clientId, mode: 'rest' },
    );
  }

  transcribeWorkspaceVoice(
    audio: DaemonVoiceAudioInput,
    opts: DaemonWorkspaceVoiceTranscribeOptions,
  ): Promise<DaemonWorkspaceVoiceTranscriptionResult> {
    return this.client.workspaceVoiceTranscriptionRequest(
      this.workspaceSelector,
      audio,
      opts,
    );
  }

  liveStatus(clientId?: string): Promise<DaemonLiveStatus> {
    return this.client.liveStatus(clientId);
  }

  liveSetupStatus(clientId?: string): Promise<DaemonLiveSetupStatus> {
    return this.client.liveSetupStatus(clientId);
  }

  updateLiveSetup(
    update: DaemonLiveSetupUpdate,
    clientId?: string,
  ): Promise<DaemonLiveSetupStatus> {
    return this.client.updateLiveSetup(update, clientId);
  }

  retryLiveHostInstall(clientId?: string): Promise<DaemonLiveSetupStatus> {
    return this.client.retryLiveHostInstall(clientId);
  }

  launchLiveHost(clientId?: string): Promise<DaemonLiveSetupStatus> {
    return this.client.launchLiveHost(clientId);
  }

  startLive(
    mode: 'resume' | 'new' = 'resume',
    clientId?: string,
  ): Promise<DaemonLiveStatus> {
    return this.client.startLive(mode, clientId);
  }

  stopLive(clientId?: string): Promise<DaemonLiveStatus> {
    return this.client.stopLive(clientId);
  }

  setLiveMute(
    update: DaemonLiveMuteUpdate,
    clientId?: string,
  ): Promise<DaemonLiveStatus> {
    return this.client.setLiveMute(update, clientId);
  }

  setLiveShortcut(
    shortcut: string,
    clientId?: string,
  ): Promise<DaemonLiveStatus> {
    return this.client.setLiveShortcut(shortcut, clientId);
  }

  workspaceGit(opts?: {
    cwd?: string;
    wait?: boolean;
    sessionId?: string;
  }): Promise<DaemonWorkspaceGitStatus> {
    const params = new URLSearchParams();
    if (opts?.cwd) params.set('cwd', opts.cwd);
    if (opts?.wait) params.set('wait', '1');
    if (opts?.sessionId) params.set('sessionId', opts.sessionId);
    const query = params.toString();
    const suffix = query ? `/git?${query}` : '/git';
    return this.client.workspaceJsonRequest<DaemonWorkspaceGitStatus>(
      this.workspaceSelector,
      suffix,
      'GET /workspaces/:workspace/git',
      { mode: 'rest' },
    );
  }

  /**
   * Return confirmed Git-ignored paths for at most 256 inputs.
   * Paths are relative to cwd, or the workspace root when cwd is omitted.
   *
   * 日本語
   * 最大 256 個の入力パスのうち、Git で無視（ignore）されることが確認されたパスを返す。
   * パスは cwd からの相対、cwd 省略時はワークスペースのルートからの相対。
   */
  workspaceGitIgnoredPaths(
    paths: readonly string[],
    cwd?: string,
    sessionId?: string,
  ): Promise<DaemonWorkspaceGitIgnoredPaths> {
    const params = new URLSearchParams();
    if (cwd != null) params.set('cwd', cwd);
    if (sessionId != null) params.set('sessionId', sessionId);
    const query = params.toString();
    return this.client.workspaceJsonRequest<DaemonWorkspaceGitIgnoredPaths>(
      this.workspaceSelector,
      `/git/check-ignore${query ? `?${query}` : ''}`,
      'POST /workspaces/:workspace/git/check-ignore',
      { method: 'POST', body: { paths }, mode: 'rest' },
    );
  }

  workspaceGitDiff(
    cwd?: string,
    sessionId?: string,
  ): Promise<DaemonWorkspaceGitDiff> {
    const params = new URLSearchParams();
    if (cwd != null) params.set('cwd', cwd);
    if (sessionId != null) params.set('sessionId', sessionId);
    const query = params.toString();
    const suffix = `/git/diff${query ? `?${query}` : ''}`;
    return this.client.workspaceJsonRequest<DaemonWorkspaceGitDiff>(
      this.workspaceSelector,
      suffix,
      'GET /workspaces/:workspace/git/diff',
      { mode: 'rest' },
    );
  }

  workspaceGitDiffFile(
    path: string,
    oldPath?: string,
    cwd?: string,
    sessionId?: string,
  ): Promise<DaemonWorkspaceGitDiffHunks> {
    const query =
      `/git/diff/file?path=${urlEncode(path)}` +
      (oldPath != null ? `&oldPath=${urlEncode(oldPath)}` : '') +
      (cwd != null ? `&cwd=${urlEncode(cwd)}` : '') +
      (sessionId != null ? `&sessionId=${urlEncode(sessionId)}` : '');
    return this.client.workspaceJsonRequest<DaemonWorkspaceGitDiffHunks>(
      this.workspaceSelector,
      query,
      'GET /workspaces/:workspace/git/diff/file',
      { mode: 'rest' },
    );
  }

  workspaceGitLog(
    limit?: number,
    skip?: number,
    cwd?: string,
    range?: string,
    options?: DaemonGitLogOptions & { sessionId?: string },
  ): Promise<DaemonGitLog> {
    const params = new URLSearchParams();
    if (limit != null) params.set('limit', String(limit));
    if (skip != null) params.set('skip', String(skip));
    if (cwd != null) params.set('cwd', cwd);
    if (range) params.set('range', range);
    if (options?.all) params.set('all', '1');
    if (options?.search) params.set('search', options.search);
    if (options?.excludeRefs?.length)
      params.set('exclude', options.excludeRefs.join(','));
    if (options?.sessionId != null) params.set('sessionId', options.sessionId);
    const qs = params.toString();
    return this.client.workspaceJsonRequest<DaemonGitLog>(
      this.workspaceSelector,
      `/git/log${qs ? `?${qs}` : ''}`,
      'GET /workspaces/:workspace/git/log',
      { mode: 'rest' },
    );
  }

  workspaceGitCommitDetail(
    sha: string,
    cwd?: string,
    sessionId?: string,
  ): Promise<DaemonGitCommitDetail> {
    const query =
      `/git/log/commit?sha=${urlEncode(sha)}` +
      (cwd != null ? `&cwd=${urlEncode(cwd)}` : '') +
      (sessionId != null ? `&sessionId=${urlEncode(sessionId)}` : '');
    return this.client.workspaceJsonRequest<DaemonGitCommitDetail>(
      this.workspaceSelector,
      query,
      'GET /workspaces/:workspace/git/log/commit',
      { mode: 'rest' },
    );
  }

  workspaceGitBranches(
    cwd?: string,
    sessionId?: string,
  ): Promise<DaemonGitBranchesResult> {
    const params = new URLSearchParams();
    if (cwd != null) params.set('cwd', cwd);
    if (sessionId != null) params.set('sessionId', sessionId);
    const query = params.toString();
    const suffix = `/git/branches${query ? `?${query}` : ''}`;
    return this.client.workspaceJsonRequest<DaemonGitBranchesResult>(
      this.workspaceSelector,
      suffix,
      'GET /workspaces/:workspace/git/branches',
      { mode: 'rest' },
    );
  }

  workspaceGitCheckout(
    ref: string,
    cwd?: string,
    sessionId?: string,
    opts?: { stash?: boolean; force?: boolean },
    // The stash/force flows chain several git commands server-side, each
    // with its own budget, so callers can outsize the client's default
    // fetch timeout instead of aborting mid-flow while the daemon runs on.
    //
    // 日本語
    // stash / force の処理はサーバー側で複数の git コマンドをそれぞれの予算で連続実行するので、
    // 呼び出し側はクライアントの既定の fetch タイムアウトより長い値を指定でき、デーモンがまだ処理中なのに
    // 途中で中断してしまうことを避けられる。
    timeoutMs?: number,
  ): Promise<DaemonGitCheckoutResult> {
    const params = new URLSearchParams();
    if (cwd != null) params.set('cwd', cwd);
    if (sessionId != null) params.set('sessionId', sessionId);
    const query = params.toString();
    const suffix = `/git/checkout${query ? `?${query}` : ''}`;
    return this.client.workspaceJsonRequest<DaemonGitCheckoutResult>(
      this.workspaceSelector,
      suffix,
      'POST /workspaces/:workspace/git/checkout',
      {
        method: 'POST',
        body: { ref, ...opts },
        mode: 'rest',
        timeoutMs,
      },
    );
  }

  workspaceGitCreateBranch(
    name: string,
    startPoint?: string,
    cwd?: string,
    sessionId?: string,
  ): Promise<DaemonGitCheckoutResult> {
    const params = new URLSearchParams();
    if (cwd != null) params.set('cwd', cwd);
    if (sessionId != null) params.set('sessionId', sessionId);
    const query = params.toString();
    const suffix = `/git/branch${query ? `?${query}` : ''}`;
    return this.client.workspaceJsonRequest<DaemonGitCheckoutResult>(
      this.workspaceSelector,
      suffix,
      'POST /workspaces/:workspace/git/branch',
      { method: 'POST', body: { name, startPoint }, mode: 'rest' },
    );
  }

  workspaceGitWorktrees(): Promise<DaemonGitWorktreesResult> {
    return this.client.workspaceJsonRequest<DaemonGitWorktreesResult>(
      this.workspaceSelector,
      '/git/worktrees',
      'GET /workspaces/:workspace/git/worktrees',
      { mode: 'rest' },
    );
  }

  workspaceGitWorktreeStatus(path: string): Promise<DaemonGitWorktreeStatus> {
    return this.client.workspaceJsonRequest<DaemonGitWorktreeStatus>(
      this.workspaceSelector,
      `/git/worktrees/status?path=${urlEncode(path)}`,
      'GET /workspaces/:workspace/git/worktrees/status',
      { mode: 'rest' },
    );
  }

  workspaceGitRemoveWorktree(
    path: string,
    opts?: { force?: boolean },
  ): Promise<DaemonGitWorktreeRemoveResult> {
    return this.client.workspaceJsonRequest<DaemonGitWorktreeRemoveResult>(
      this.workspaceSelector,
      '/git/worktrees/remove',
      'POST /workspaces/:workspace/git/worktrees/remove',
      {
        method: 'POST',
        body: { path, force: opts?.force === true },
        mode: 'rest',
      },
    );
  }

  workspaceGitPush(
    opts?: {
      setUpstream?: boolean;
      force?: boolean;
    },
    cwd?: string,
    sessionId?: string,
  ): Promise<DaemonGitPushResult> {
    const params = new URLSearchParams();
    if (cwd != null) params.set('cwd', cwd);
    if (sessionId != null) params.set('sessionId', sessionId);
    const query = params.toString();
    const suffix = `/git/push${query ? `?${query}` : ''}`;
    return this.client.workspaceJsonRequest<DaemonGitPushResult>(
      this.workspaceSelector,
      suffix,
      'POST /workspaces/:workspace/git/push',
      { method: 'POST', body: opts ?? {}, mode: 'rest' },
    );
  }

  workspaceGitPull(
    opts?: {
      rebase?: boolean;
      fetchOnly?: boolean;
      stash?: boolean;
      force?: boolean;
    },
    cwd?: string,
    // The stash/force flows chain several git commands server-side, each
    // with its own budget, so callers can outsize the client's default
    // fetch timeout. A string binds a managed worktree to its owning session;
    // a number preserves the existing per-call timeout position.
    //
    // 日本語
    // stash / force の処理はサーバー側で複数の git コマンドをそれぞれの予算で連続実行するので、
    // 呼び出し側はクライアントの既定の fetch タイムアウトより長い値を指定できる。文字列を渡すと管理ワークツリーを
    // 所有セッションに結び付け、数値を渡すと従来の「呼び出しごとのタイムアウト」の引数位置を保つ。
    // 【補足】1 つの引数が string と number の両方を受け付けるユニオン型（`string | number`）。
    // 後方互換のため、実行時に typeof で判定して意味を切り替えている。
    sessionIdOrTimeout?: string | number,
    timeoutMs?: number,
  ): Promise<DaemonGitPullResult> {
    const sessionId =
      typeof sessionIdOrTimeout === 'string' ? sessionIdOrTimeout : undefined;
    const requestTimeoutMs =
      typeof sessionIdOrTimeout === 'number' ? sessionIdOrTimeout : timeoutMs;
    const params = new URLSearchParams();
    if (cwd != null) params.set('cwd', cwd);
    if (sessionId != null) params.set('sessionId', sessionId);
    const query = params.toString();
    const suffix = `/git/pull${query ? `?${query}` : ''}`;
    return this.client.workspaceJsonRequest<DaemonGitPullResult>(
      this.workspaceSelector,
      suffix,
      'POST /workspaces/:workspace/git/pull',
      {
        method: 'POST',
        body: opts ?? {},
        mode: 'rest',
        timeoutMs: requestTimeoutMs,
      },
    );
  }

  workspaceGitCommit(
    message: string,
    opts?: { all?: boolean },
    cwd?: string,
    sessionId?: string,
  ): Promise<DaemonGitCommitResult> {
    const params = new URLSearchParams();
    if (cwd != null) params.set('cwd', cwd);
    if (sessionId != null) params.set('sessionId', sessionId);
    const query = params.toString();
    const suffix = `/git/commit${query ? `?${query}` : ''}`;
    return this.client.workspaceJsonRequest<DaemonGitCommitResult>(
      this.workspaceSelector,
      suffix,
      'POST /workspaces/:workspace/git/commit',
      { method: 'POST', body: { message, ...opts }, mode: 'rest' },
    );
  }

  workspaceGitRemotes(cwd?: string): Promise<DaemonGitRemotesResult> {
    const suffix =
      cwd != null ? `/git/remotes?cwd=${urlEncode(cwd)}` : '/git/remotes';
    return this.client.workspaceJsonRequest<DaemonGitRemotesResult>(
      this.workspaceSelector,
      suffix,
      'GET /workspaces/:workspace/git/remotes',
      { mode: 'rest' },
    );
  }

  workspaceGitRemoteAdd(
    name: string,
    url: string,
    cwd?: string,
    timeoutMs?: number,
  ): Promise<DaemonGitRemoteMutationResult> {
    const suffix =
      cwd != null ? `/git/remote?cwd=${urlEncode(cwd)}` : '/git/remote';
    return this.client.workspaceJsonRequest<DaemonGitRemoteMutationResult>(
      this.workspaceSelector,
      suffix,
      'POST /workspaces/:workspace/git/remote',
      { method: 'POST', body: { name, url }, mode: 'rest', timeoutMs },
    );
  }

  workspaceGitRemoteRemove(
    name: string,
    cwd?: string,
    timeoutMs?: number,
  ): Promise<DaemonGitRemoteMutationResult> {
    const suffix =
      cwd != null
        ? `/git/remote/remove?cwd=${urlEncode(cwd)}`
        : '/git/remote/remove';
    return this.client.workspaceJsonRequest<DaemonGitRemoteMutationResult>(
      this.workspaceSelector,
      suffix,
      'POST /workspaces/:workspace/git/remote/remove',
      { method: 'POST', body: { name }, mode: 'rest', timeoutMs },
    );
  }

  workspaceGitHubPullRequests(): Promise<DaemonGitHubPullRequestList> {
    return this.client.workspaceJsonRequest<DaemonGitHubPullRequestList>(
      this.workspaceSelector,
      '/github/prs',
      'GET /workspaces/:workspace/github/prs',
      { mode: 'rest' },
    );
  }

  workspaceGitHubPullRequestFiles(
    number: number,
    cwd?: string,
    sessionId?: string,
    repo?: string,
  ): Promise<DaemonGitHubPullRequestFiles> {
    const params = new URLSearchParams();
    if (cwd != null) params.set('cwd', cwd);
    if (sessionId != null) params.set('sessionId', sessionId);
    // An empty repo means "not supplied" (resolve locally); omit it so the
    // route never sees a supplied-but-empty value it must reject.
    // 空の repo は「指定なし」（ローカルで解決する）を意味する。省略して、ルートが「指定されたが空」という
    // 拒否すべき値を受け取らないようにする。
    if (repo != null && repo !== '') params.set('repo', repo);
    const query = params.toString();
    const suffix = `/github/prs/${number}/files${query ? `?${query}` : ''}`;
    return this.client.workspaceJsonRequest<DaemonGitHubPullRequestFiles>(
      this.workspaceSelector,
      suffix,
      'GET /workspaces/:workspace/github/prs/:number/files',
      { mode: 'rest' },
    );
  }

  workspaceGitHubCreatePullRequest(
    opts: {
      title: string;
      body?: string;
      base?: string;
      head?: string;
    },
    cwd?: string,
    sessionId?: string,
  ): Promise<DaemonGitHubPullRequestCreateResult> {
    const params = new URLSearchParams();
    if (cwd != null) params.set('cwd', cwd);
    if (sessionId != null) params.set('sessionId', sessionId);
    const query = params.toString();
    const suffix = `/github/prs/create${query ? `?${query}` : ''}`;
    return this.client.workspaceJsonRequest<DaemonGitHubPullRequestCreateResult>(
      this.workspaceSelector,
      suffix,
      'POST /workspaces/:workspace/github/prs/create',
      { method: 'POST', body: opts, mode: 'rest' },
    );
  }

  workspaceGitHubDefaultBranch(): Promise<{ branch: string }> {
    return this.client.workspaceJsonRequest<{ branch: string }>(
      this.workspaceSelector,
      '/github/default-branch',
      'GET /workspaces/:workspace/github/default-branch',
      { mode: 'rest' },
    );
  }

  workspaceSkills(): Promise<DaemonWorkspaceSkillsStatus> {
    return this.get('/skills', 'GET /workspaces/:workspace/skills');
  }

  async refreshSkillRuntime(
    options?: { sessionIds?: string[] },
    clientId?: string,
  ): Promise<DaemonSkillRefreshResult> {
    await this.client.requireCapability('workspace_session_refresh');
    return this.client.workspaceJsonRequest<DaemonSkillRefreshResult>(
      this.workspaceSelector,
      '/skills/refresh',
      'POST /workspaces/:workspace/skills/refresh',
      { method: 'POST', body: options ?? {}, clientId, mode: 'rest' },
    );
  }

  workspaceSkillsSnapshot(
    signal?: AbortSignal,
  ): Promise<DaemonWorkspaceSkillsSnapshot> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/config/skills/snapshot',
      'GET /workspaces/:workspace/config/skills/snapshot',
      { mode: 'rest', signal },
    );
  }

  workspaceConfigSkills(): Promise<DaemonWorkspaceSkillsStatus> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/config/skills',
      'GET /workspaces/:workspace/config/skills',
      { mode: 'rest' },
    );
  }

  workspaceRuntimeSkills(): Promise<DaemonWorkspaceSkillsStatus> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/runtime/skills',
      'GET /workspaces/:workspace/runtime/skills',
      { mode: 'rest' },
    );
  }

  setWorkspaceConfigSkillEnabled(
    skillName: string,
    enabled: boolean,
    opts?: { clientId?: string },
  ): Promise<DaemonSkillToggleResult> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      `/config/skills/${urlEncode(skillName)}/enable`,
      'POST /workspaces/:workspace/config/skills/:name/enable',
      {
        method: 'POST',
        body: { enabled },
        clientId: opts?.clientId,
        mode: 'rest',
      },
    );
  }

  installWorkspaceConfigSkill(
    request: DaemonSkillConfigInstallRequest & { scope: 'workspace' },
    options?: DaemonSkillInstallOptions,
  ): Promise<DaemonSkillMutationResult> {
    return this.client.installConfigSkillToPath(
      `/workspaces/${this.workspaceSelector}/config/skills/install`,
      request,
      options,
    );
  }

  installWorkspaceConfigSkillArchive(
    request: DaemonSkillArchiveInstallRequest,
  ): Promise<DaemonSkillArchiveInstallResult> {
    return this.client.installSkillArchiveToPath(
      `/workspaces/${this.workspaceSelector}/config/skills/install-archive`,
      request,
    );
  }

  getWorkspaceSkillInstallAttempt(
    attemptId: string,
    options?: DaemonSkillInstallOptions,
  ): Promise<DaemonSkillInstallAttempt | undefined> {
    return this.client.skillInstallAttemptAtPath(
      `/workspaces/${this.workspaceSelector}/config/skills/install-attempts/${urlEncode(attemptId)}`,
      options,
    );
  }

  deleteWorkspaceConfigSkill(
    skillName: string,
    scope: 'workspace',
  ): Promise<DaemonSkillMutationResult> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      `/config/skills/${urlEncode(skillName)}?scope=${scope}`,
      'DELETE /workspaces/:workspace/config/skills/:name',
      { method: 'DELETE', mode: 'rest' },
    );
  }

  workspaceProviders(): Promise<DaemonWorkspaceProvidersStatus> {
    return this.client.requestWorkspaceProviders(
      `/workspaces/${this.workspaceSelector}/providers`,
      'GET /workspaces/:workspace/providers',
    );
  }

  workspaceHooks(): Promise<DaemonWorkspaceHooksStatus> {
    return this.get('/hooks', 'GET /workspaces/:workspace/hooks');
  }

  approveWorkspaceHooks(
    decision: 'approve' | 'reject',
    hash?: string,
  ): Promise<{ decision: 'approve' | 'reject'; reloaded: boolean }> {
    return this.post(
      '/hooks/approve',
      'POST /workspaces/:workspace/hooks/approve',
      hash === undefined ? { decision } : { decision, hash },
    );
  }

  workspaceEnv(): Promise<DaemonWorkspaceEnvStatus> {
    return this.get('/env', 'GET /workspaces/:workspace/env');
  }

  workspacePreflight(): Promise<DaemonWorkspacePreflightStatus> {
    return this.get('/preflight', 'GET /workspaces/:workspace/preflight');
  }

  workspaceTools(): Promise<DaemonWorkspaceToolsStatus> {
    return this.get('/tools', 'GET /workspaces/:workspace/tools');
  }

  workspaceMemory(options?: {
    includeContent?: boolean;
  }): Promise<DaemonWorkspaceMemoryStatus> {
    const query = options?.includeContent ? '?content=true' : '';
    return this.get(`/memory${query}`, 'GET /workspaces/:workspace/memory');
  }

  previewMemoryImport(
    source: DaemonMemoryImportSource,
    clientId?: string,
  ): Promise<DaemonMemoryImportPreview> {
    return this.memoryImportRequest('/preview', 'POST', source, clientId);
  }

  /** A successful submission is a durable receipt, not a completed import. （送信の成功は「受け付けの永続的な受領証」であって、取り込み完了ではない） */
  submitMemoryImport(
    request: DaemonMemoryImportRequest,
    clientId?: string,
  ): Promise<DaemonMemoryImportTask> {
    return this.memoryImportRequest('/batches', 'POST', request, clientId);
  }

  listMemoryImports(): Promise<DaemonMemoryImportTask[]> {
    return this.memoryImportRequest('/batches', 'GET');
  }

  getMemoryImport(batchId: string): Promise<DaemonMemoryImportTask> {
    return this.memoryImportRequest(`/batches/${urlEncode(batchId)}`, 'GET');
  }

  getMemoryImportSource(
    batchId: string,
    sectionId: string,
  ): Promise<DaemonMemoryImportSection> {
    return this.memoryImportRequest(
      `/batches/${urlEncode(batchId)}/sources/${urlEncode(sectionId)}`,
      'GET',
    );
  }

  cancelMemoryImport(
    batchId: string,
    clientId?: string,
  ): Promise<DaemonMemoryImportTask> {
    return this.memoryImportRequest(
      `/batches/${urlEncode(batchId)}/cancel`,
      'POST',
      undefined,
      clientId,
    );
  }

  retryMemoryImport(
    batchId: string,
    clientId?: string,
  ): Promise<DaemonMemoryImportTask> {
    return this.memoryImportRequest(
      `/batches/${urlEncode(batchId)}/retry`,
      'POST',
      undefined,
      clientId,
    );
  }

  private async memoryImportRequest<T>(
    path: string,
    method: 'GET' | 'POST',
    body?: unknown,
    clientId?: string,
  ): Promise<T> {
    await this.client.requireCapability('memory_import_v1');
    return this.client.workspaceJsonRequest<T>(
      this.workspaceSelector,
      `/memory/import${path}`,
      `${method} /workspaces/:workspace/memory/import${path}`,
      { method, body, clientId, mode: 'rest' },
    );
  }

  remove(options?: {
    force?: boolean;
    timeoutMs?: number;
  }): Promise<DaemonWorkspaceRemovalResult> {
    const body =
      options?.force === undefined
        ? undefined
        : {
            force: options.force,
          };
    return this.client.workspaceJsonRequest<DaemonWorkspaceRemovalResult>(
      this.workspaceSelector,
      '',
      'DELETE /workspaces/:workspace',
      {
        method: 'DELETE',
        ...(body ? { body } : {}),
        ...(options?.timeoutMs !== undefined
          ? { timeoutMs: options.timeoutMs }
          : {}),
        mode: 'rest',
      },
    );
  }

  writeWorkspaceMemory(
    req: Omit<DaemonWriteMemoryRequest, 'scope'> & { scope?: 'workspace' },
    clientId?: string,
  ): Promise<DaemonWriteMemoryResult> {
    return this.post(
      '/memory',
      'POST /workspaces/:workspace/memory',
      { ...req, scope: 'workspace' },
      clientId,
    );
  }

  setUiLanguage(
    language: string,
    clientId?: string,
  ): Promise<SetUserLanguageResult> {
    return this.client.workspaceJsonRequest<SetUserLanguageResult>(
      this.workspaceSelector,
      '/language',
      'POST /workspaces/:workspace/language',
      { method: 'POST', body: { language }, clientId, mode: 'rest' },
    );
  }

  listWorkspaceAgents(): Promise<DaemonWorkspaceAgentsStatus> {
    return this.get('/agents', 'GET /workspaces/:workspace/agents');
  }

  createWorkspaceAgent(
    req: Omit<DaemonCreateAgentRequest, 'scope'> & {
      scope?: 'workspace' | 'project';
    },
    clientId?: string,
  ): Promise<DaemonAgentMutationResult> {
    return this.post(
      '/agents',
      'POST /workspaces/:workspace/agents',
      { ...req, scope: req.scope ?? 'workspace' },
      clientId,
    );
  }

  getWorkspaceAgent(agentType: string): Promise<DaemonWorkspaceAgentDetail> {
    return this.get(
      `/agents/${urlEncode(agentType)}`,
      'GET /workspaces/:workspace/agents/:agentType',
    );
  }

  updateWorkspaceAgent(
    agentType: string,
    req: DaemonUpdateAgentRequest,
    opts: { scope?: 'workspace' | 'project'; clientId?: string } = {},
  ): Promise<DaemonAgentMutationResult> {
    const query = opts.scope ? `?scope=${urlEncode(opts.scope)}` : '';
    return this.post(
      `/agents/${urlEncode(agentType)}${query}`,
      'POST /workspaces/:workspace/agents/:agentType',
      req,
      opts.clientId,
    );
  }

  async deleteWorkspaceAgent(
    agentType: string,
    opts: { scope?: 'workspace' | 'project'; clientId?: string } = {},
  ): Promise<void> {
    const query = opts.scope ? `?scope=${urlEncode(opts.scope)}` : '';
    return await this.client.workspaceNoContentRequest(
      this.workspaceSelector,
      `/agents/${urlEncode(agentType)}${query}`,
      'DELETE /workspaces/:workspace/agents/:agentType',
      {
        method: 'DELETE',
        clientId: opts.clientId,
        okNotFoundCode: 'agent_not_found',
      },
    );
  }

  async listWorkspaceSessionsPage(
    options?: DaemonSessionListPageOptions,
  ): Promise<DaemonSessionListPage> {
    if (options?.sortBy !== undefined)
      await this.client.requireCapability('session_last_user_prompt_sort');
    if (options?.sourceType !== undefined || options?.sourceId !== undefined) {
      await this.client.requireCapability('session_source_metadata');
    }
    const requestedPageSize =
      options?.pageSize ?? DEFAULT_SESSION_LIST_PAGE_SIZE;
    const pageSize = Math.max(
      1,
      Math.min(
        1000,
        Math.round(
          Number.isFinite(requestedPageSize)
            ? requestedPageSize
            : DEFAULT_SESSION_LIST_PAGE_SIZE,
        ),
      ),
    );
    const query = new URLSearchParams({ size: String(pageSize) });
    if (options?.sortBy !== undefined) query.set('sortBy', options.sortBy);
    if (options?.cursor !== undefined) query.set('cursor', options.cursor);
    if (options?.archiveState !== undefined) {
      query.set('archiveState', options.archiveState);
    }
    if (options?.view !== undefined) query.set('view', options.view);
    if (options?.group !== undefined) query.set('group', options.group);
    if (options?.parentSessionId !== undefined) {
      query.set('parentSessionId', options.parentSessionId);
    }
    if (options?.sourceType !== undefined) {
      query.set('sourceType', options.sourceType);
    }
    if (options?.sourceId !== undefined) {
      query.set('sourceId', options.sourceId);
    }
    if (options?.liveOnly === true) {
      query.set('liveOnly', '1');
    }
    // The ACP session/list mapping carries neither liveOnly nor sortBy; force
    // native REST rather than silently serving a different result.
    // ACP の session/list への対応付けは liveOnly も sortBy も運ばないので、別の結果を黙って返すことのないよう
    // ネイティブの REST を強制する。
    return await this.client.workspaceJsonRequest<DaemonSessionListPage>(
      this.workspaceSelector,
      `/sessions?${query.toString()}`,
      'GET /workspaces/:workspace/sessions',
      options?.liveOnly === true || options?.sortBy !== undefined
        ? { mode: 'rest' }
        : {},
    );
  }

  async listWorkspaceSessions(
    options?: DaemonSessionListPageOptions,
  ): Promise<DaemonSessionSummary[]> {
    const page = await this.listWorkspaceSessionsPage(options);
    return page.sessions;
  }

  getWorkspaceSessionInfo(): Promise<DaemonWorkspaceSessionInfo> {
    return this.get('/session-info', 'GET /workspaces/:workspace/session-info');
  }

  /**
   * Read the memory-only live-state snapshot for this workspace: the
   * complete set of live sessions with volatile state plus the in-memory
   * catalog version equality token. Always uses native REST transport
   * (never the pluggable ACP transport).
   *
   * This method deliberately does not pre-flight
   * `requireCapability('workspace_session_live_state')` — a capability
   * probe on every poll would double request volume. Consumers preflight
   * the capability once from their already-loaded capabilities and fall
   * back to the full session catalog when it is absent.
   *
   * 日本語
   * このワークスペースの、メモリ上だけのライブ状態スナップショットを読む: 揮発性の状態を持つ稼働中セッションの
   * 完全な集合と、メモリ上のセッション一覧のバージョン（等価比較用トークン）。常にネイティブの REST を使い、
   * 差し替え可能な ACP トランスポートは使わない。
   *
   * このメソッドは意図的に `requireCapability('workspace_session_live_state')` で事前確認しない —
   * ポーリングのたびに機能確認するとリクエスト数が倍になるため。利用側は読み込み済みの capabilities で
   * 一度だけ確認し、無ければ完全なセッション一覧にフォールバックする。
   */
  getSessionLiveState(
    opts: { clientId?: string; timeoutMs?: number } = {},
  ): Promise<DaemonWorkspaceSessionLiveState> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceSessionLiveState>(
      this.workspaceSelector,
      '/sessions/live-state',
      'GET /workspaces/:workspace/sessions/live-state',
      { clientId: opts.clientId, timeoutMs: opts.timeoutMs, mode: 'rest' },
    );
  }

  /**
   * Read one page from an active persisted session transcript in this
   * workspace.
   * The daemon performs replay locally without attaching to the session or
   * starting ACP. This method always uses native REST transport.
   *
   * 日本語
   * このワークスペースの、稼働中（アーカイブされていない）の永続化済みセッションのトランスクリプトを 1 ページ読む。
   * デーモンはセッションに接続したり ACP を起動したりせず、ローカルで再生を行う。このメソッドは常にネイティブの REST を使う。
   */
  getSessionTranscriptPage(
    sessionId: string,
    opts: DaemonSessionTranscriptPageOptions = {},
  ): Promise<DaemonSessionTranscriptPage> {
    return this.client.workspaceJsonRequest<DaemonSessionTranscriptPage>(
      this.workspaceSelector,
      `/session/${urlEncode(sessionId)}/transcript${transcriptPageSuffix(opts)}`,
      'GET /workspaces/:workspace/session/:id/transcript',
      { clientId: opts.clientId, mode: 'rest' },
    );
  }

  /** Read all persisted calls in one turn without loading or attaching a session. （セッションを読み込んだり接続したりせずに、1 ターン分の永続化済みツール呼び出しをすべて読む） */
  getSessionToolCalls(
    sessionId: string,
    turnId: string,
  ): Promise<DaemonSessionToolCalls> {
    const query = new URLSearchParams({ turnId });
    return this.client.workspaceJsonRequest<DaemonSessionToolCalls>(
      this.workspaceSelector,
      `/session/${urlEncode(sessionId)}/tool-calls?${query.toString()}`,
      'GET /workspaces/:workspace/session/:id/tool-calls',
      { mode: 'rest' },
    );
  }

  getSessionTurnHooksPage(
    sessionId: string,
    promptId: string,
    opts: DaemonSessionTurnHooksPageOptions = {},
  ): Promise<DaemonSessionTurnHooksPage> {
    return this.client.workspaceJsonRequest<DaemonSessionTurnHooksPage>(
      this.workspaceSelector,
      `/session/${urlEncode(sessionId)}/turns/${urlEncode(promptId)}/hooks${turnIndexPageSuffix(opts)}`,
      'GET /workspaces/:workspace/session/:id/turns/:promptId/hooks',
      { clientId: opts.clientId, mode: 'rest' },
    );
  }

  /** Read one sparse page of persisted navigation turns in this workspace. （このワークスペースの、永続化済みのナビゲーション用ターン一覧を疎な 1 ページ分読む） */
  getSessionTurnIndexPage(
    sessionId: string,
    opts: DaemonSessionTurnIndexPageOptions = {},
  ): Promise<DaemonSessionTurnIndexPage> {
    return this.client.workspaceJsonRequest<DaemonSessionTurnIndexPage>(
      this.workspaceSelector,
      `/session/${urlEncode(sessionId)}/turn-index${turnIndexPageSuffix(opts)}`,
      'GET /workspaces/:workspace/session/:id/turn-index',
      { clientId: opts.clientId, mode: 'rest' },
    );
  }

  /** Export an active persisted session from this registered workspace. （この登録済みワークスペースから、稼働中の永続化済みセッションをエクスポートする） */
  exportSession(
    sessionId: string,
    opts: {
      format?: DaemonSessionExportFormat;
      clientId?: string;
    } = {},
  ): Promise<DaemonSessionExportResult> {
    return this.client.sessionExportRequest(
      `/workspaces/${this.workspaceSelector}/session/${urlEncode(sessionId)}/export`,
      'GET /workspaces/:workspace/session/:id/export',
      opts,
    );
  }

  /** Export an archived persisted session from this registered workspace. （この登録済みワークスペースから、アーカイブ済みの永続化セッションをエクスポートする） */
  exportArchivedSession(
    sessionId: string,
    opts: {
      format?: DaemonSessionExportFormat;
      clientId?: string;
    } = {},
  ): Promise<DaemonSessionExportResult> {
    return this.client.sessionExportRequest(
      `/workspaces/${this.workspaceSelector}/session/${urlEncode(sessionId)}/archive/export`,
      'GET /workspaces/:workspace/session/:id/archive/export',
      opts,
    );
  }

  updateSessionMetadata(
    sessionId: string,
    metadata: {
      displayName?: string;
      pr?: Omit<DaemonSessionPrInfo, 'issues'>;
    },
    clientId?: string,
  ): Promise<SessionMetadataResult> {
    return this.client.workspaceJsonRequest<SessionMetadataResult>(
      this.workspaceSelector,
      `/session/${urlEncode(sessionId)}/metadata`,
      'PATCH /workspaces/:workspace/session/:id/metadata',
      { method: 'PATCH', body: metadata, clientId, mode: 'rest' },
    );
  }

  listSessionGroups(): Promise<DaemonSessionGroupCatalog> {
    return this.get(
      '/session-groups',
      'GET /workspaces/:workspace/session-groups',
    );
  }

  async createSessionGroup(
    input: DaemonSessionGroupInput,
  ): Promise<DaemonSessionGroup> {
    const body = await this.post<{ group: DaemonSessionGroup }>(
      '/session-groups',
      'POST /workspaces/:workspace/session-groups',
      input,
    );
    return body.group;
  }

  async updateSessionGroup(
    groupId: string,
    update: DaemonSessionGroupUpdate,
  ): Promise<DaemonSessionGroup> {
    const body = await this.client.workspaceJsonRequest<{
      group: DaemonSessionGroup;
    }>(
      this.workspaceSelector,
      `/session-groups/${urlEncode(groupId)}`,
      'PATCH /workspaces/:workspace/session-groups/:groupId',
      { method: 'PATCH', body: update },
    );
    return body.group;
  }

  deleteSessionGroup(groupId: string): Promise<{ deleted: boolean }> {
    return this.client.workspaceJsonRequest<{ deleted: boolean }>(
      this.workspaceSelector,
      `/session-groups/${urlEncode(groupId)}`,
      'DELETE /workspaces/:workspace/session-groups/:groupId',
      { method: 'DELETE' },
    );
  }

  updateSessionOrganization(
    sessionId: string,
    update: DaemonSessionOrganizationUpdate,
    clientId?: string,
  ): Promise<DaemonSessionOrganizationResult> {
    return this.client.workspaceJsonRequest<DaemonSessionOrganizationResult>(
      this.workspaceSelector,
      `/session/${urlEncode(sessionId)}/organization`,
      'PATCH /workspaces/:workspace/session/:id/organization',
      { method: 'PATCH', body: update, clientId },
    );
  }

  deleteSessionsData(
    sessionIds: string[],
    clientId?: string,
  ): Promise<{
    removed: string[];
    notFound: string[];
    errors: Array<{ sessionId: string; error: string }>;
  }> {
    return this.post(
      '/sessions/delete',
      'POST /workspaces/:workspace/sessions/delete',
      { sessionIds },
      clientId,
    );
  }

  archiveSessionsData(
    sessionIds: string[],
    clientIdOrOptions?:
      | string
      | { resolveConflicts?: boolean; requireIdle?: boolean },
    clientId?: string,
  ): Promise<DaemonArchiveSessionsResult> {
    const options =
      typeof clientIdOrOptions === 'object' ? clientIdOrOptions : undefined;
    return this.post(
      '/sessions/archive',
      'POST /workspaces/:workspace/sessions/archive',
      {
        sessionIds,
        ...(options?.resolveConflicts !== undefined
          ? { resolveConflicts: options.resolveConflicts }
          : {}),
        ...(options?.requireIdle !== undefined
          ? { requireIdle: options.requireIdle }
          : {}),
      },
      typeof clientIdOrOptions === 'string' ? clientIdOrOptions : clientId,
    );
  }

  unarchiveSessionsData(
    sessionIds: string[],
    clientIdOrOptions?: string | { resolveConflicts?: boolean },
    clientId?: string,
  ): Promise<DaemonUnarchiveSessionsResult> {
    const options =
      typeof clientIdOrOptions === 'object' ? clientIdOrOptions : undefined;
    return this.post(
      '/sessions/unarchive',
      'POST /workspaces/:workspace/sessions/unarchive',
      {
        sessionIds,
        ...(options?.resolveConflicts !== undefined
          ? { resolveConflicts: options.resolveConflicts }
          : {}),
      },
      typeof clientIdOrOptions === 'string' ? clientIdOrOptions : clientId,
    );
  }

  readWorkspaceFile(
    filePath: string,
    opts: {
      maxBytes?: number;
      line?: number;
      limit?: number;
      cursor?: string;
    } = {},
    clientId?: string,
  ): Promise<DaemonWorkspaceFile> {
    const query = new URLSearchParams({ path: filePath });
    if (opts.maxBytes !== undefined)
      query.set('maxBytes', String(opts.maxBytes));
    if (opts.line !== undefined) query.set('line', String(opts.line));
    if (opts.limit !== undefined) query.set('limit', String(opts.limit));
    if (opts.cursor !== undefined) query.set('cursor', opts.cursor);
    return this.get(
      `/file?${query.toString()}`,
      'GET /workspaces/:workspace/file',
      clientId,
    );
  }

  readWorkspaceFileBytes(
    filePath: string,
    opts: { offset?: number; maxBytes?: number } = {},
    clientId?: string,
  ): Promise<DaemonWorkspaceFileBytes> {
    const query = new URLSearchParams({ path: filePath });
    if (opts.offset !== undefined) query.set('offset', String(opts.offset));
    if (opts.maxBytes !== undefined)
      query.set('maxBytes', String(opts.maxBytes));
    return this.get(
      `/file/bytes?${query.toString()}`,
      'GET /workspaces/:workspace/file/bytes',
      clientId,
    );
  }

  fileStat(filePath: string): Promise<unknown> {
    const query = new URLSearchParams({ path: filePath });
    return this.get(
      `/stat?${query.toString()}`,
      'GET /workspaces/:workspace/stat',
    );
  }

  dirList(dirPath: string): Promise<unknown> {
    const query = new URLSearchParams({ path: dirPath });
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      `/list?${query.toString()}`,
      'GET /workspaces/:workspace/list',
      { mode: 'rest' },
    );
  }

  async createWorkspaceDirectory(
    path: string,
    clientId?: string,
  ): Promise<void> {
    await this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/directory/create',
      'POST /workspaces/:workspace/directory/create',
      { method: 'POST', body: { path }, clientId, mode: 'rest' },
    );
  }

  async deleteWorkspaceDirectory(
    path: string,
    clientId?: string,
  ): Promise<void> {
    await this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/directory/delete',
      'POST /workspaces/:workspace/directory/delete',
      { method: 'POST', body: { path }, clientId, mode: 'rest' },
    );
  }

  glob(
    pattern: string,
    opts: { maxResults?: number; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    const query = new URLSearchParams({ pattern });
    if (opts.maxResults !== undefined) {
      query.set('maxResults', String(opts.maxResults));
    }
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      `/glob?${query.toString()}`,
      'GET /workspaces/:workspace/glob',
      { signal: opts.signal },
    );
  }

  writeWorkspaceFile(
    req: DaemonWorkspaceFileWriteRequest,
    clientId?: string,
  ): Promise<DaemonWorkspaceFileWriteResult> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/file/write',
      'POST /workspaces/:workspace/file/write',
      { method: 'POST', body: req, clientId, mode: 'rest' },
    );
  }

  editWorkspaceFile(
    req: DaemonWorkspaceFileEditRequest,
    clientId?: string,
  ): Promise<DaemonWorkspaceFileEditResult> {
    return this.post(
      '/file/edit',
      'POST /workspaces/:workspace/file/edit',
      req,
      clientId,
    );
  }

  uploadWorkspaceFile(
    req: DaemonWorkspaceFileUploadRequest,
    clientId?: string,
  ): Promise<DaemonWorkspaceFileUploadResult> {
    return this.client.uploadFileToPath(
      `/workspaces/${this.workspaceSelector}/file/upload`,
      'POST /workspaces/:workspace/file/upload',
      req,
      clientId,
    );
  }

  workspaceSettings(opts?: {
    clientId?: string;
  }): Promise<DaemonWorkspaceSettingsStatus> {
    return this.get(
      '/settings',
      'GET /workspaces/:workspace/settings',
      opts?.clientId,
    );
  }

  setWorkspaceSetting(
    // The workspace-qualified settings route is workspace-only (see
    // QUALIFIED_WRITE_SCOPES); only the primary DaemonClient writes user scope.
    // ワークスペース指定の設定ルートはワークスペーススコープ専用（QUALIFIED_WRITE_SCOPES を参照）。
    // ユーザースコープに書き込むのは主の DaemonClient だけ。
    scope: 'workspace',
    key: string,
    value: unknown,
    opts?: {
      clientId?: string;
      mcpServerMutation?: { operation: 'set' | 'remove'; name: string };
    },
  ): Promise<DaemonSettingUpdateResult> {
    return this.post(
      '/settings',
      'POST /workspaces/:workspace/settings',
      {
        scope,
        key,
        value,
        ...(opts?.mcpServerMutation
          ? { mcpServerMutation: opts.mcpServerMutation }
          : {}),
      },
      opts?.clientId,
    );
  }

  setVisionBridgeSettings(
    model: string,
    timeoutMs: number,
  ): Promise<DaemonSettingUpdateResult> {
    return this.post(
      '/settings/vision-bridge',
      'POST /workspaces/:workspace/settings/vision-bridge',
      { model, timeoutMs },
    );
  }

  workspaceTrust(opts?: {
    clientId?: string;
    statusVersion?: 1;
  }): Promise<DaemonWorkspaceTrustStatus>;
  workspaceTrust(opts: {
    clientId?: string;
    statusVersion: 2;
  }): Promise<DaemonWorkspaceTrustStatus | DaemonWorkspaceTrustStatusV2>;
  workspaceTrust(opts?: {
    clientId?: string;
    statusVersion?: 1 | 2;
  }): Promise<DaemonWorkspaceTrustStatusResponse> {
    return this.get<DaemonWorkspaceTrustStatusResponse>(
      opts?.statusVersion === 2 ? '/trust?statusVersion=2' : '/trust',
      'GET /workspaces/:workspace/trust',
      opts?.clientId,
    );
  }

  requestWorkspaceTrustChange(
    request: DaemonWorkspaceTrustChangeRequest,
    clientId?: string,
  ): Promise<DaemonWorkspaceTrustChangeResult> {
    return this.post(
      '/trust/request',
      'POST /workspaces/:workspace/trust/request',
      request,
      clientId,
    );
  }

  /**
   * Record this workspace as trusted in the daemon host's trusted-folders
   * file. Requires operator authority over the daemon.
   *
   * 日本語
   * このワークスペースを、デーモンホストの trusted-folders ファイルに「信頼済み」として記録する。
   * デーモンに対する運用者権限が必要。
   */
  grantWorkspaceTrust(opts?: {
    clientId?: string;
  }): Promise<DaemonWorkspaceTrustStatus> {
    return this.post(
      '/trust/grant',
      'POST /workspaces/:workspace/trust/grant',
      {},
      opts?.clientId,
    );
  }

  workspacePermissions(opts?: {
    clientId?: string;
  }): Promise<DaemonWorkspacePermissionsStatus> {
    return this.get(
      '/permissions',
      'GET /workspaces/:workspace/permissions',
      opts?.clientId,
    );
  }

  setWorkspacePermissionRules(
    ruleType: DaemonPermissionRuleType,
    rules: readonly string[],
    opts?: { clientId?: string },
  ): Promise<DaemonWorkspacePermissionsStatus> {
    return this.post(
      '/permissions',
      'POST /workspaces/:workspace/permissions',
      { scope: 'workspace', ruleType, rules: [...rules] },
      opts?.clientId,
    );
  }

  setWorkspaceToolEnabled(
    toolName: string,
    enabled: boolean,
    opts?: { clientId?: string },
  ): Promise<DaemonToolToggleResult> {
    return this.post(
      `/tools/${urlEncode(toolName)}/enable`,
      'POST /workspaces/:workspace/tools/:name/enable',
      { enabled },
      opts?.clientId,
    );
  }

  setWorkspaceSkillEnabled(
    skillName: string,
    enabled: boolean,
    opts?: { clientId?: string },
  ): Promise<DaemonSkillToggleResult> {
    return this.client.workspaceJsonRequest<DaemonSkillToggleResult>(
      this.workspaceSelector,
      `/skills/${urlEncode(skillName)}/enable`,
      'POST /workspaces/:workspace/skills/:name/enable',
      {
        method: 'POST',
        body: { enabled },
        clientId: opts?.clientId,
        mode: 'rest',
      },
    );
  }

  setWorkspaceSkillsEnabled(
    skillNames: readonly string[],
    enabled: boolean,
    opts?: { clientId?: string },
  ): Promise<DaemonSkillBatchToggleResult> {
    return this.client.workspaceJsonRequest<DaemonSkillBatchToggleResult>(
      this.workspaceSelector,
      '/skills/enable',
      'POST /workspaces/:workspace/skills/enable',
      {
        method: 'POST',
        body: { skillNames, enabled },
        clientId: opts?.clientId,
        mode: 'rest',
      },
    );
  }

  restartMcpServer(
    serverName: string,
    opts?: { clientId?: string; entryIndex?: number | '*'; timeoutMs?: number },
  ): Promise<DaemonMcpRestartResult> {
    const query =
      opts?.entryIndex === undefined
        ? ''
        : `?entryIndex=${urlEncode(String(opts.entryIndex))}`;
    return this.post(
      `/mcp/${urlEncode(serverName)}/restart${query}`,
      'POST /workspaces/:workspace/mcp/:server/restart',
      {},
      opts?.clientId,
      opts?.timeoutMs ?? MCP_RESTART_DEFAULT_TIMEOUT_MS,
    );
  }

  activateSubscription(
    opts: { signal?: AbortSignal; settingsScope?: 'provider' | 'user' } = {},
  ): Promise<DaemonSubscriptionActivation> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/auth/subscription',
      'POST /workspaces/:workspace/auth/subscription',
      {
        method: 'POST',
        body: { settingsScope: opts.settingsScope },
        signal: opts.signal,
        mode: 'rest',
        timeoutMs: SUBSCRIPTION_ACTIVATION_TIMEOUT_MS,
      },
    );
  }

  reloadModelProviders(opts?: {
    clientId?: string;
  }): Promise<DaemonModelProviderRuntimeSyncResult> {
    return this.post(
      '/models/reload',
      'POST /workspaces/:workspace/models/reload',
      {},
      opts?.clientId,
      35_000,
    );
  }

  reload(opts?: {
    clientId?: string;
    timeoutMs?: number;
  }): Promise<DaemonReloadResponse> {
    return this.post(
      '/reload',
      'POST /workspaces/:workspace/reload',
      {},
      opts?.clientId,
      opts?.timeoutMs,
    );
  }

  initWorkspace(opts?: {
    force?: boolean;
    clientId?: string;
  }): Promise<DaemonInitWorkspaceResult> {
    return this.post(
      '/init',
      'POST /workspaces/:workspace/init',
      opts?.force === true ? { force: true } : {},
      opts?.clientId,
    );
  }

  workspaceExtensions(): Promise<WorkspaceExtensionProjection> {
    return this.client.workspaceJsonRequest<WorkspaceExtensionProjection>(
      this.workspaceSelector,
      '/extensions',
      'GET /workspaces/:workspace/extensions',
      { mode: 'rest' },
    );
  }

  extensionState(extensionId: string): Promise<WorkspaceExtensionState> {
    return this.client.workspaceJsonRequest<WorkspaceExtensionState>(
      this.workspaceSelector,
      `/extensions/${urlEncode(extensionId)}/state`,
      'GET /workspaces/:workspace/extensions/:extensionId/state',
      { mode: 'rest' },
    );
  }

  setExtensionState(
    extensionId: string,
    update: ExtensionStateUpdate,
    clientId?: string,
  ): Promise<ExtensionMutationResponse> {
    return this.client.workspaceJsonRequest<ExtensionMutationResponse>(
      this.workspaceSelector,
      `/extensions/${urlEncode(extensionId)}/state`,
      'PUT /workspaces/:workspace/extensions/:extensionId/state',
      { method: 'PUT', body: update, clientId, mode: 'rest' },
    );
  }

  setExtensionActivation(
    extensionId: string,
    state: ExtensionActivationState,
    clientId?: string,
  ): Promise<ExtensionMutationResponse> {
    return this.client.workspaceJsonRequest<ExtensionMutationResponse>(
      this.workspaceSelector,
      `/extensions/${urlEncode(extensionId)}/activation`,
      'PUT /workspaces/:workspace/extensions/:extensionId/activation',
      { method: 'PUT', body: { state }, clientId, mode: 'rest' },
    );
  }

  setExtensionActivations(
    extensionNames: readonly string[],
    state: ExtensionWorkspaceBatchActivationState,
    clientId?: string,
  ): Promise<ExtensionMutationResponse> {
    return this.client.workspaceJsonRequest<ExtensionMutationResponse>(
      this.workspaceSelector,
      '/extensions/activation',
      'PUT /workspaces/:workspace/extensions/activation',
      {
        method: 'PUT',
        body: { extensionNames: [...extensionNames], state },
        clientId,
        mode: 'rest',
      },
    );
  }

  clearExtensionActivation(
    extensionId: string,
    clientId?: string,
  ): Promise<ExtensionMutationResponse> {
    return this.client.workspaceJsonRequest<ExtensionMutationResponse>(
      this.workspaceSelector,
      `/extensions/${urlEncode(extensionId)}/activation`,
      'DELETE /workspaces/:workspace/extensions/:extensionId/activation',
      { method: 'DELETE', clientId, mode: 'rest' },
    );
  }

  async refreshExtensionRuntime(
    clientId?: string,
    options?: { sessionIds?: string[] },
  ): Promise<ExtensionMutationResponse> {
    if (options?.sessionIds !== undefined) {
      await this.client.requireCapability('workspace_session_refresh');
    }
    return this.client.workspaceJsonRequest<ExtensionMutationResponse>(
      this.workspaceSelector,
      '/extensions/refresh',
      'POST /workspaces/:workspace/extensions/refresh',
      { method: 'POST', body: options ?? {}, clientId, mode: 'rest' },
    );
  }

  async deleteWorkspaceFile(
    filePath: string,
    clientId?: string,
  ): Promise<void> {
    await this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/file/delete',
      'POST /workspaces/:workspace/file/delete',
      { method: 'POST', body: { path: filePath }, clientId, mode: 'rest' },
    );
  }

  artifactLibrary(opts?: {
    signal?: AbortSignal;
    clientId?: string;
  }): Promise<DaemonWorkspaceArtifactLibraryResult> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceArtifactLibraryResult>(
      this.workspaceSelector,
      '/artifact-library',
      'GET /workspaces/:workspace/artifact-library',
      { mode: 'rest', signal: opts?.signal, clientId: opts?.clientId },
    );
  }

  artifactLibraryStream(opts?: {
    signal?: AbortSignal;
    clientId?: string;
  }): AsyncGenerator<DaemonWorkspaceArtifactLibraryStreamEvent> {
    return this.client.workspaceArtifactLibraryStream(
      this.workspaceSelector,
      opts,
    );
  }

  private get<T>(path: string, label: string, clientId?: string): Promise<T> {
    return this.client.workspaceJsonRequest<T>(
      this.workspaceSelector,
      path,
      label,
      { clientId },
    );
  }

  private post<T>(
    path: string,
    label: string,
    body: unknown,
    clientId?: string,
    timeoutMs?: number,
  ): Promise<T> {
    return this.client.workspaceJsonRequest<T>(
      this.workspaceSelector,
      path,
      label,
      { method: 'POST', body, clientId, timeoutMs },
    );
  }
}

/**
 * `AbortSignal.timeout` is in every Node version this package supports
 * (`engines.node >=22.0.0` ships it natively). The feature-detect below
 * is defensive against non-Node runtimes — browsers / edge workers /
 * stripped-down V8 hosts that may consume the SDK and ship an
 * incomplete `AbortSignal` shape.
 *
 * 日本語
 * `AbortSignal.timeout` は、このパッケージが対応するすべての Node バージョンにある
 * （`engines.node >=22.0.0` はネイティブで持つ）。下の機能検出は、Node 以外のランタイム —
 * ブラウザ / エッジワーカー / 機能を削った V8 ホストなど、SDK を使うが `AbortSignal` の実装が不完全な環境 —
 * に対する防御。
 */
// Exported solely for direct unit testing — production callers go
// through `fetchWithTimeout` above. The polyfill branch only fires on
// runtimes where `AbortSignal.timeout` isn't natively available
// (non-Node hosts), which can't easily be exercised from the public
// API surface in unit tests.
//
// 日本語
// 直接ユニットテストするためだけに export している — 本番の呼び出しは上の `fetchWithTimeout` を通る。
// ポリフィル側の分岐は `AbortSignal.timeout` がネイティブに無いランタイム（Node 以外のホスト）でしか動かず、
// ユニットテストで公開 API から再現するのは難しいため。
export function abortTimeout(ms: number): AbortSignal {
  const tFn = (
    AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal }
  ).timeout;
  if (typeof tFn === 'function') return tFn.call(AbortSignal, ms);
  const ctrl = new AbortController();
  // `.unref()` so a fast-resolving fetch doesn't keep the event loop
  // alive waiting for this timer to fire (the call is `await`-ed so
  // a long-lived event loop is the caller's problem, not ours).
  // Also clear the timer when the controller aborts via another path
  // (the composed callerSignal aborts first) so we don't accumulate
  // pending timers across many fast calls in the polyfill path.
  // Native `AbortSignal.timeout()` aborts with a DOMException whose
  // `name === 'TimeoutError'` (per WHATWG). Constructor signature is
  // `new DOMException(message, name)` — calling `new DOMException(
  // 'TimeoutError')` would set the *message* to "TimeoutError" and
  // leave `name` at its default ("Error"), so callers doing
  // `if (err.name === 'TimeoutError')` would see the polyfill
  // differently from the native runtime.
  //
  // 日本語
  // `.unref()` で、素早く完了する fetch の後にこのタイマーの発火を待ってイベントループが生き続けることを防ぐ
  // （呼び出しは `await` されているので、イベントループが長生きするのは呼び出し側の問題でありここの責任ではない）。
  // また、別の経路（合成した callerSignal が先に中断する）でコントローラーが中断したときもタイマーを解除し、
  // ポリフィル経路で大量の短い呼び出しを行ってもタイマーが溜まらないようにする。
  // ネイティブの `AbortSignal.timeout()` は `name === 'TimeoutError'` の DOMException で中断する（WHATWG 仕様）。
  // コンストラクタのシグネチャは `new DOMException(message, name)` — `new DOMException('TimeoutError')` と
  // 書くと *message* が "TimeoutError" になり `name` は既定の "Error" のままなので、
  // `if (err.name === 'TimeoutError')` と判定する呼び出し側から見て、ポリフィルとネイティブで挙動が変わってしまう。
  const handle = setTimeout(
    () => ctrl.abort(new DOMException('timeout', 'TimeoutError')),
    ms,
  );
  if (typeof handle === 'object' && handle && 'unref' in handle) {
    (handle as { unref: () => void }).unref();
  }
  ctrl.signal.addEventListener(
    'abort',
    () => clearTimeout(handle as Parameters<typeof clearTimeout>[0]),
    { once: true },
  );
  return ctrl.signal;
}

/**
 * `AbortSignal.any` is available natively in every Node version this
 * package supports (`engines.node >=22.0.0` ships it). The polyfill
 * branch below is defensive against non-Node runtimes (browsers /
 * edge workers / stripped-down V8 hosts) that may consume the SDK
 * and lack `AbortSignal.any` — without it those callers would throw
 * `TypeError: AbortSignal.any is not a function` on every
 * non-streaming method.
 *
 * The polyfill creates a fresh controller and forwards the first abort
 * from any input signal, including any that are already aborted at call
 * time. It does NOT support every native edge-case (cleanup of remaining
 * listeners after the first fire is best-effort), but for `fetch`-style
 * single-shot use the difference is invisible.
 *
 * 日本語
 * `AbortSignal.any` は、このパッケージが対応するすべての Node バージョンにネイティブで存在する
 * （`engines.node >=22.0.0` が持つ）。下のポリフィル側の分岐は、`AbortSignal.any` を持たない Node 以外の
 * ランタイム（ブラウザ / エッジワーカー / 機能を削った V8 ホスト）に対する防御 — それが無いと、
 * そうした呼び出し側はストリーミング以外のすべてのメソッドで
 * `TypeError: AbortSignal.any is not a function` を投げてしまう。
 *
 * ポリフィルは新しいコントローラーを作り、入力シグナルのどれかで最初に起きた中断（呼び出し時点で既に
 * 中断済みのものを含む）を転送する。ネイティブのあらゆる境界ケースを再現するわけではない（最初の発火後の
 * 残りのリスナーの後始末はベストエフォート）が、`fetch` のような 1 回きりの用途では違いは見えない。
 * 【補足】「複数の中断シグナルのどれか 1 つでも中断されたら中断される」合成シグナルを作る。
 * 呼び出し側のキャンセルとタイムアウトを同時に効かせるために fetchWithTimeout() などで使う。
 */
// Exported solely for direct unit testing — see note on `abortTimeout`.
// 直接ユニットテストするためだけに export している — `abortTimeout` の注記を参照。
export function composeAbortSignals(signals: AbortSignal[]): AbortSignal {
  const anyFn = (
    AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }
  ).any;
  if (typeof anyFn === 'function') return anyFn.call(AbortSignal, signals);
  const ctrl = new AbortController();
  // Track per-input listener so we can detach them all on the FIRST
  // abort (whichever input fires). Without this, callers who reuse a
  // long-lived AbortSignal (e.g. a session-scope cancel signal that
  // never fires for the lifetime of the SDK client) accumulate one
  // listener per SDK call — slow leak that retains the closure +
  // controller of every prior call.
  //
  // 日本語
  // 入力ごとのリスナーを記録しておき、最初の中断（どの入力が発火しても）ですべて外せるようにする。これが無いと、
  // 長寿命の AbortSignal を使い回す呼び出し側（例: SDK クライアントの寿命の間ずっと発火しない
  // セッション単位のキャンセルシグナル）は、SDK の呼び出しごとにリスナーが 1 つずつ溜まる —
  // 過去のすべての呼び出しのクロージャとコントローラーを保持し続ける、ゆっくりしたメモリリークになる。
  const cleanups: Array<() => void> = [];
  const detachAll = () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      try {
        fn?.();
      } catch {
        /* swallow （例外は握りつぶす） */
      }
    }
  };
  for (const s of signals) {
    if (s.aborted) {
      ctrl.abort(s.reason);
      detachAll();
      return ctrl.signal;
    }
    const onAbort = () => {
      ctrl.abort(s.reason);
      detachAll();
    };
    s.addEventListener('abort', onAbort, { once: true });
    cleanups.push(() => s.removeEventListener('abort', onAbort));
  }
  // Also detach if our composed controller aborts via some other path
  // (e.g. its consumer aborted independently — defense-in-depth).
  // 合成したコントローラーが別の経路で中断された場合（例: 利用者が独自に中断した）にも外す — 多層防御。
  ctrl.signal.addEventListener('abort', detachAll, { once: true });
  return ctrl.signal;
}

/**
 * Check whether a daemon SSE event is a `turn_complete` or
 * `turn_error` matching `promptId`. Returns `PromptResult` on
 * `turn_complete`, throws `DaemonHttpError` on `turn_error`,
 * returns `undefined` for non-matching / unrelated events.
 *
 * Extracted so both `DaemonClient._awaitTurnComplete` (temporary SSE
 * fallback) and `DaemonSessionClient.prompt` (existing subscription
 * path) share the same matching logic.
 *
 * 日本語
 * デーモンの SSE イベントが、`promptId` に一致する `turn_complete` または `turn_error` かどうかを調べる。
 * `turn_complete` なら `PromptResult` を返し、`turn_error` なら `DaemonHttpError` を投げ、
 * 一致しない / 無関係なイベントなら `undefined` を返す。
 *
 * `DaemonClient._awaitTurnComplete`（一時的な SSE によるフォールバック）と `DaemonSessionClient.prompt`
 * （既存の購読を使う経路）が同じ照合ロジックを共有するために切り出している。
 */
export function matchTurnEvent(
  event: DaemonEvent,
  promptId: string,
): PromptResult | undefined {
  if (event.type === 'turn_complete') {
    const data = event.data as {
      promptId?: string;
      stopReason?: string;
      branchPoint?: {
        assistantRecordUuid?: unknown;
        checkpointUuid?: unknown;
      };
    };
    if (data.promptId === promptId) {
      const stopReason = data.stopReason ?? 'end_turn';
      const candidate = data.branchPoint;
      const recordUuidPattern =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      const branchPoint =
        stopReason === 'end_turn' &&
        typeof candidate?.assistantRecordUuid === 'string' &&
        recordUuidPattern.test(candidate.assistantRecordUuid) &&
        typeof candidate.checkpointUuid === 'string' &&
        recordUuidPattern.test(candidate.checkpointUuid)
          ? {
              assistantRecordUuid: candidate.assistantRecordUuid,
              checkpointUuid: candidate.checkpointUuid,
            }
          : undefined;
      return {
        stopReason,
        ...(branchPoint ? { branchPoint } : {}),
      };
    }
  }
  if (event.type === 'turn_error') {
    const data = event.data as {
      promptId?: string;
      message?: string;
      code?: string;
    };
    if (data.promptId === promptId) {
      throw Object.assign(
        new DaemonHttpError(
          500,
          data.code ?? 'turn_error',
          data.message ?? 'Prompt failed',
        ),
        { _daemonTurnError: true as const },
      );
    }
  }
  return undefined;
}

// 【補足】prompt 系の戻り値が 202 の受け付け応答（NonBlockingPromptAccepted）か、完了済みの PromptResult かを
// 判別する型ガード。`promptId` と `lastEventId` の両方を持てば受け付け応答とみなす。
export function isNonBlockingAccepted(
  result: NonBlockingPromptAccepted | PromptResult,
): result is NonBlockingPromptAccepted {
  return 'promptId' in result && 'lastEventId' in result;
}

// 【補足】Promise を AbortSignal で「待つのをやめられる」ようにするヘルパー。元のリクエスト自体は止めずに、
// 呼び出し側だけが中断理由（signal.reason）で reject される。共有中の capabilities リクエストやアップロード枠待ちを、
// 1 人の呼び出し側の中断で巻き添えにしないために使う。
function waitForAttachmentRequest<T>(
  request: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return request;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    request
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort));
    if (signal.aborted) {
      signal.removeEventListener('abort', onAbort);
      onAbort();
    }
  });
}
