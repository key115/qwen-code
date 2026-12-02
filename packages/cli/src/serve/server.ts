/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve`（デーモン / HTTP サーバー）の Express アプリを組み立てる
// 中心ファイル。createServeApp() が認証（bearerAuth）・CORS・ホスト許可リスト・レート制限・
// JSON ボディパーサー・各種 REST ルート（routes/*.ts）・ACP over HTTP/WebSocket（acp-http/）・
// Web Shell 静的配信・SSE イベントなどを「ミドルウェア順」に登録する。
// - 主な呼び出し元: packages/cli/src/serve/run-qwen-serve.ts（runtime.createServeApp(...)、listen とシグナル処理は向こう側）
//   と packages/cli/src/serve/index.ts（再エクスポート）、および多数の *.test.ts。
// - ルートの実装本体は routes/ や server/ 配下に分割されており、このファイルは「配線（依存注入と登録順）」を担う。
// - Java でいえば Spring の @Configuration クラスで Bean を組み立て、FilterChain の順序を決めている場所に近い。

import { mountMemoryImportRoutes } from './memory-import.js';

import express from 'express';
import { registerWorkspaceRuntimeStopRoutes } from './routes/workspace-runtime-stop.js';
import type { Application } from 'express';
import * as path from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { TLSSocket } from 'node:tls';
import type { DaemonStatusProvider } from '@qwen-code/acp-bridge';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import {
  hashDaemonWorkspace,
  supportsLocalExtensionTurnStore,
  readCronTasks,
  Storage,
  WebTerminalRegistry,
  type DurableCronTask,
} from '@qwen-code/qwen-code-core';
import type { DaemonLogger } from './daemon-logger.js';
import type { DaemonTrustPolicySnapshot } from '../config/daemon-trust-policy.js';
import { resolveDaemonExportChannel } from '../config/acp-channel-fallback.js';
import type {
  DaemonMetricsBucket,
  DaemonPerfSnapshot,
  DaemonStartupSnapshot,
} from './daemon-status.js';
import { resolveSseAdmissionCaps } from './daemon-status.js';
import { getSseOccupancy } from './sse-occupancy.js';
import type {
  ChannelWorkerSnapshot,
  ChannelWorkerSupervisor,
} from './channel-worker-supervisor.js';
import type { ChannelRestoreFailure } from './channel-restore-failures.js';
import type { ChannelWorkerGroupSnapshot } from './channel-worker-group.js';
import type {
  ChannelWorkerControlState,
  ChannelWorkerSetResult,
  ChannelWorkerStopResult,
} from './channel-worker-manager.js';
import {
  allowOriginCors,
  bearerAuth,
  createMutationGate,
  findNonLoopbackHttpOrigin,
  hostAllowlist,
  isTrustedLoopbackMode,
  MutableOriginAllowlist,
  parseAllowOriginPatterns,
} from './auth.js';
import { gzipJsonResponses } from './gzip-response.js';
import { formatHostForAuthority, isLoopbackBind } from './loopback-binds.js';
import {
  CredentialStore,
  listenerIdentityOf,
  LocalControlService,
} from './local-control/index.js';
import { registerWorkspaceLocalControlRoutes } from './routes/workspace-local-control.js';
import { RemoteAccessService } from './remote-access.js';
import { registerRemoteAccessRoutes } from './routes/remote-access.js';
import { registerWebShellPairingRoutes } from './routes/web-shell-pairing.js';
import type {
  DeviceFlowProvider,
  DeviceFlowRegistry,
} from './auth/device-flow.js';
import { createBridgeFileSystemAdapter } from './bridge-file-system-adapter.js';
import { createDaemonStatusProvider } from './daemon-status-provider.js';
import { createWorkspaceProvidersStatusProvider } from './workspace-providers-status.js';
import { createWorkspaceSkillsStatusProvider } from './workspace-skills-status.js';
import {
  deleteWorkspaceSkill,
  installWorkspaceSkill,
} from './workspace-skill-management.js';
import {
  mountAcpHttp,
  type AcpHttpHandle,
  type ExtraWsRoute,
} from './acp-http/index.js';
import { createVoiceWsConnectionHandler } from './voice/voice-ws.js';
import { createTerminalWsHandler } from './routes/terminal.js';
import { registerSshWorkspaceBoundary } from './routes/ssh-workspace.js';
import {
  sshCommand,
  quoteSshArgument,
} from '@qwen-code/qwen-code-core/services/ssh-workspace.js';
import {
  ClientMcpSenderRegistry,
  createClientMcpServerProvider,
} from './acp-http/client-mcp-sender-registry.js';
import { CdpTunnelRegistry } from './cdp-tunnel/cdp-tunnel-registry.js';
import {
  canonicalizeWorkspace,
  createAcpSessionBridge,
  createSpawnChannelFactory,
  defaultSpawnChannelFactory,
  MAX_SESSION_RESTORE_TIMEOUT_MS,
  resolveSessionRestoreTimeoutMs,
  SessionNotFoundError,
  type AcpSessionBridge,
} from './acp-session-bridge.js';
import {
  type ServeAuthProviderInstallRequest,
  type ServeAuthProviderInstallResult,
  type ServeChannelSelection,
  type ChannelWebhookConfigSource,
  type ServeModelProviderRuntimeSyncResult,
  type ServeOptions,
} from './types.js';
import { acpChildExtraArgs } from './acp-child-extra-args.js';
import {
  mountWebShellAssets,
  mountWebShellSpaFallback,
} from './web-shell-static.js';
import { mountMcpAppSandbox } from './mcp-app-sandbox.js';
import {
  forwardManagedTerminalUpgrade,
  isManagedTerminalUpgradePath,
  mountManagedLocalWeb,
  parseManagedLocalJavaUrl,
  type ManagedLocalWebOptions,
} from './managed-local-web.js';
import {
  mountWorkspaceMemoryRoutes,
  mountWorkspaceQualifiedMemoryRoutes,
} from './workspace-memory.js';
import {
  mountWorkspaceMemoryRememberRoutes,
  mountWorkspaceQualifiedMemoryRememberRoutes,
  WorkspaceRememberTaskLane,
} from './workspace-remember.js';
import {
  mountWorkspaceAgentsRoutes,
  mountWorkspaceQualifiedAgentsRoutes,
} from './workspace-agents.js';
import { mountWorkspaceGenerationRoutes } from './workspace-generation.js';
import { registerDaemonStatusRoutes } from './routes/daemon-status.js';
import { registerDaemonUpdateRoutes } from './routes/daemon-update.js';
import { createHealthRoutes } from './routes/health.js';
import { registerWorkspaceAuthRoutes } from './routes/workspace-auth.js';
import { registerWorkspaceSubscriptionRoutes } from './routes/workspace-subscription.js';
import { registerSubscriptionAuthRoutes } from './routes/subscription-auth.js';
import { registerWeixinAuthRoutes } from './routes/weixin-auth.js';
import { registerWorkspaceExtensionRoutes } from './routes/workspace-extensions.js';
import type { WorkspaceFileSystemFactory } from './fs/index.js';
import {
  registerWorkspaceFileReadRoutes,
  registerWorkspaceQualifiedFileReadRoutes,
} from './routes/workspace-file-read.js';
import {
  createUploadConcurrencyGate,
  registerWorkspaceFileWriteRoutes,
  registerWorkspaceFileUploadRoutes,
  registerWorkspaceQualifiedFileWriteRoutes,
  registerWorkspaceQualifiedFileUploadRoutes,
} from './routes/workspace-file-write.js';
import { registerWorkspaceSetupGithubRoutes } from './routes/workspace-setup-github.js';
import {
  registerWorkspaceQualifiedTrustRoutes,
  registerWorkspaceTrustRoutes,
} from './routes/workspace-trust.js';
import { registerPermissionRoutes } from './routes/permission.js';
import { registerSessionRoutes } from './routes/session.js';
import {
  resolveRuntimeWorktreeRootSetting,
  resolveWorkspaceWorktreeRootSetting,
  tryReadRuntimeWorktreeRoot,
} from './server/worktree-root.js';
import { registerSessionCatalogRoutes } from './routes/session-catalog.js';
import { registerSessionPrBackfillRoutes } from './routes/session-pr-backfill.js';
import { registerSessionPrBindingsRoutes } from './routes/session-pr-bindings.js';
import { registerSessionPostedCommentsRoutes } from './routes/session-posted-comments.js';
import { registerStandaloneSessionRoutes } from './routes/standalone-sessions.js';
import {
  createRequestedSessionIdAdmission,
  requestedSessionIdPersistenceExists,
  type RequestedSessionIdAdmission,
} from './session-id-admission.js';
import { sessionAttachmentsRoots } from './session-attachments-root.js';
import {
  createPairedExecutionEngines,
  type ManagedExecutionEngine,
} from './session-execution-engine-selector.js';
import {
  registerScheduledTasksRoutes,
  registerWorkspaceQualifiedScheduledTasksRoutes,
} from './routes/scheduled-tasks.js';
import { registerChannelNotifyRoutes } from './routes/channel-notify.js';
import {
  registerGoalsRoutes,
  registerWorkspaceQualifiedGoalsRoutes,
} from './routes/goals.js';
import { registerWorkspaceAgentRoutes } from './routes/workspace-agents.js';
import { registerSessionAgentSquadRoutes } from './routes/session-agent-squads.js';
import {
  registerSessionAgentRoutes,
  registerSessionAgentSendRoute,
} from './routes/session-agents.js';
import {
  normalizeAgentChainLimit,
  normalizeAgentTokenBudget,
} from '@qwen-code/qwen-code-core/agents/session-agents/chain.js';
import { registerUsageStatsRoutes } from './routes/usage-stats.js';
import {
  collectBoundSessionIds,
  startScheduledTaskKeepalive,
  rehydrateScheduledTaskSessions,
  type KeepaliveSessionResumeRequest,
} from './scheduled-task-keepalive.js';
import {
  startWorktreeRetention,
  type WorktreeRetentionController,
} from './server/worktree-retention.js';
import {
  registerWorkspaceDiagnosticStatusRoutes,
  registerWorkspaceQualifiedDiagnosticStatusRoutes,
  registerWorkspaceQualifiedStatusRoutes,
  registerWorkspaceStatusRoutes,
} from './routes/workspace-status.js';
import {
  registerWorkspaceQualifiedRuntimeRoutes,
  registerWorkspaceRuntimeRoutes,
} from './routes/workspace-runtime.js';
import {
  createDaemonWorkspaceService,
  type DaemonWorkspaceService,
  type DaemonWorkspaceServiceDeps,
} from './workspace-service/index.js';
import { registerBrandRoutes } from './routes/brand.js';
import { registerCapabilitiesRoutes } from './routes/capabilities.js';
import {
  createHostedHarnessContract,
  HOSTED_HARNESS_WORK_URL_ENV,
  installHostedHarnessContractMiddleware,
} from './hosted-harness-contract.js';
import {
  hostedHarnessMaxSessions,
  validateHostedHarnessProfile,
} from './hosted-harness-profile.js';
import { registerHostedHarnessSessionRoutes } from './hosted-harness-session.js';
import {
  resolveHostedHarnessWorkUrl,
  startHostedHarnessWorkPoll,
} from './hosted-harness-work-poll.js';
import { registerHostedSideQueryRoutes } from './hosted-side-query.js';
import {
  registerHostedPackagePreparation,
  HOSTED_PACKAGE_PREPARATION_PREFIX,
} from './hosted-package-preparation.js';
import {
  registerWorkspacePermissionsRoutes,
  registerWorkspaceQualifiedPermissionsRoutes,
} from './routes/workspace-permissions.js';
import { registerWorkspaceInputHistoryRoutes } from './routes/workspace-input-history.js';
import {
  readEffectiveSessionWorkflow,
  registerWorkspaceQualifiedSettingsRoutes,
  registerWorkspaceSettingsRoutes,
  withSessionWorkflowWriteLock,
} from './routes/workspace-settings.js';
import { registerWorkspaceDirectoriesRoutes } from './routes/workspace-directories.js';
import { registerUserLanguageRoutes } from './routes/user-language.js';
import {
  getActiveSseCount,
  registerSseEventsRoutes,
} from './routes/sse-events.js';
import {
  registerWorkspaceQualifiedVoiceRoutes,
  registerWorkspaceVoiceRoutes,
  type WorkspaceVoiceRouteDeps,
} from './routes/workspace-voice.js';
import { registerWorkspaceModelsRoutes } from './routes/workspace-models.js';
import { registerWorkspaceModelPreferencesRoutes } from './routes/workspace-model-preferences.js';
import { WorkspaceVoiceCoordinator } from './voice/workspace-voice-coordinator.js';
import { registerA2uiActionRoutes } from './routes/a2ui-action.js';
import {
  createRateLimiter,
  setRateLimiter,
  type RateLimiterInstance,
} from './rate-limit.js';
import { resolveAcpHttpEnabled } from './acp-http-enabled.js';
import { VirtualSubagentSessions } from './virtual-subagent-sessions.js';
import {
  createTotalSessionAdmissionController,
  type TotalSessionAdmissionSnapshot,
} from './total-session-admission.js';
import {
  createLoadAdmissionMonitor,
  DISABLED_LOAD_ADMISSION_SNAPSHOT,
  type LoadAdmissionMonitor,
  type LoadAdmissionSnapshot,
} from './load-admission.js';
import {
  sendBridgeError as sendBridgeErrorResponse,
  sendPermissionVoteError as sendPermissionVoteErrorResponse,
  type SendBridgeError,
} from './server/error-response.js';
import { resolveBridgeFsFactory } from './server/fs-factory.js';
import { readSshWorkspace } from './ssh-workspace-store.js';
import {
  createBuildWorkspaceCtx,
  parseAndValidateWorkspaceClientId,
  parseClientIdHeader,
  safeBody,
} from './server/request-helpers.js';
import {
  daemonInboundTraceIdCaptureMiddleware,
  daemonTelemetryMiddleware,
} from './server/telemetry.js';
import { installAccessLogMiddleware } from './server/access-log.js';
import { setupDeviceFlowRegistry } from './server/device-flow-registry.js';
import {
  installFinalErrorHandler,
  installJsonBodyParser,
} from './server/error-handlers.js';
import { installRateLimiter } from './server/rate-limiter-setup.js';
import { createServeFeatures } from './server/serve-features.js';
import {
  deleteDaemonSessionIfOrphan,
  SessionArchiveCoordinator,
} from './server/session-archive.js';
import { restoreSessionCore } from './server/session-restore.js';
import {
  installSelfOriginStripMiddleware,
  installRemoteSelfOriginMiddleware,
} from './server/self-origin.js';
import {
  createSingleWorkspaceRegistry,
  createWorkspaceSessionOwnerIndex,
  WorkspaceGenerationClosedError,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
  type WorkspaceRuntimeEnvMetadata,
} from './workspace-registry.js';
import { supportsWorkspaceRuntimeLifecycle } from './workspace-runtime-coordinator.js';
import { isInternalWorkspaceRuntime } from './workspace-runtime-visibility.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from './workspace-runtime-storage.js';
import {
  isScratchRootCompatible,
  type ManagedScratchRoot,
  type WorkspaceRuntimeProvenance,
} from './managed-scratch-workspace.js';
import {
  isPortableAbsolutePath,
  requireTrustedWorkspaceRuntime,
  resolveRegisteredWorkspaceRuntimeByPathSelector,
  resolveWorkspaceRuntimeFromParam,
  sendWorkspaceRuntimeUnavailable,
} from './workspace-route-runtime.js';
import {
  registerWorkspaceLifecycleRoutes,
  registerWorkspaceQualifiedLifecycleRoutes,
} from './routes/workspace-lifecycle.js';
import { resolveMaxRegisteredWorkspaces } from './workspace-inputs.js';
import {
  registerWorkspaceManagementRoutes,
  type WorkspaceManagementHandle,
  type WorkspaceRuntimeRemovalController,
} from './routes/workspace-management.js';
import { isNativeDirectoryPickerAvailable } from './native-directory-picker.js';
import { isGitAvailable } from './git-availability.js';
import { createWorkspaceGitCloner } from './workspace-git-clone.js';
import {
  isLocalPathOpenAvailable,
  isLocalTerminalAvailable,
} from './local-path-open.js';
import type { WorkspaceRegistrationStore } from './workspace-registration-store.js';
import {
  registerWorkspaceGitRoutes,
  registerWorkspaceQualifiedGitRoutes,
} from './routes/workspace-git.js';
import {
  registerWorkspaceGitDiffRoutes,
  registerWorkspaceQualifiedGitDiffRoutes,
} from './routes/workspace-git-diff.js';
import {
  registerWorkspaceGitLogRoutes,
  registerWorkspaceQualifiedGitLogRoutes,
} from './routes/workspace-git-log.js';
import {
  registerWorkspaceGitBranchRoutes,
  registerWorkspaceQualifiedGitBranchRoutes,
} from './routes/workspace-git-branches.js';
import { registerWorkspaceQualifiedGitRemotesRoutes } from './routes/workspace-git-remotes.js';
import { registerWorkspaceQualifiedGitHubPrsRoutes } from './routes/workspace-github-prs.js';
import {
  registerAutofixPrWatchesRoutes,
  registerWorkspaceQualifiedAutofixPrWatchesRoutes,
} from './routes/autofix-pr-watches.js';
import { registerWorkspaceQualifiedGitWorktreeRoutes } from './routes/workspace-git-worktrees.js';
import { registerWorkspaceLocalOpenRoutes } from './routes/workspace-local-open.js';
import { WorkspaceGitState } from './workspace-git-state.js';
import {
  registerWorkspaceMcpControlRoutes,
  registerWorkspaceQualifiedMcpControlRoutes,
} from './routes/workspace-mcp-control.js';
import { registerWorkspaceMcpConfigRoutes } from './routes/workspace-mcp-config.js';
import { registerWorkspaceRuntimeMcpRoutes } from './routes/workspace-runtime-mcp.js';
import { registerWorkspaceChannelControlRoutes } from './routes/workspace-channel-control.js';
import { registerWorkspaceChannelManagementRoutes } from './routes/workspace-channel-management.js';
import { registerWorkspaceChannelObservedContactRoutes } from './routes/workspace-channel-observed-contacts.js';
import type { ChannelManagementService } from './channel-management-service.js';
import {
  registerWorkspaceQualifiedToolsRoutes,
  registerWorkspaceToolsRoutes,
} from './routes/workspace-tools.js';
import {
  registerWorkspaceQualifiedSkillsRoutes,
  registerWorkspaceSkillsRoutes,
} from './routes/workspace-skills.js';
import { SkillInstallAttemptStore } from './skill-install-attempts.js';
import { registerChannelWebhookRoutes } from './routes/channel-webhooks.js';
import {
  AGENT_HOST_RATE_LIMIT,
  registerAgentHostTransportRoutes,
} from './routes/agent-hosts.js';
import { registerAgentHostRuntimeRoutes } from './routes/agent-host-connection.js';
import {
  registerAgentHostRelayRoutes,
  relayBaseUrl,
} from './agent-host-relay.js';
import { registerA2ATransportRoutes } from './routes/a2a.js';
import type {
  ChannelDeliveryAccepted,
  ChannelDeliveryRequest,
} from '../runtime/channel-delivery-ipc.js';
import type { ChannelDeliveryAuthorizationStore } from './channel-delivery-authorization.js';
import {
  parseChannelWebhookConfigLenient,
  type parseChannelWebhookConfig,
} from '../commands/channel/config-utils.js';
import { loadChannelsConfig } from '../commands/channel/runtime.js';
import { writeStderrLine, writeStderrLineSafe } from '../utils/stdioHelpers.js';
import { loadSettings, SettingScope } from '../config/settings.js';
import { runWithoutDebugLogSession } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { getModelProvidersOwnerScope } from '../config/modelProvidersScope.js';
import { registerLiveRoutes } from './routes/live.js';
import { registerLiveSetupRoutes } from './routes/live-setup.js';
import { LiveHostCoordinator } from './live/live-host-coordinator.js';
import { LiveHostInstaller } from './live/live-host-installer.js';
import { LiveSessionCoordinator } from './live/live-session-coordinator.js';
import { LiveSetupController } from './live/live-setup-controller.js';
import { LiveTaskService } from './live/live-task-service.js';
import { resolveLiveNativeHostEnabled } from './live/native-host-enabled.js';
import type { ConversationWorkspace } from './conversations/conversation-workspace.js';
import { ConversationRuntimeActivityGate } from './conversations/conversation-runtime-activity.js';
import {
  conversationRootCompromisedError,
  conversationRuntimeUnavailableError,
} from './conversations/conversation-runtime-errors.js';
import { ConversationRuntimeManager } from './conversations/conversation-runtime-manager.js';
import { StandaloneSessionService } from './conversations/standalone-session-service.js';
import { StandaloneDeletionJournal } from './conversations/standalone-deletion-journal.js';
import { checkLegacyConversationRuntimeOwner } from './conversations/conversation-runtime-ownership.js';
import {
  assertLiveDiscoveryPublisher,
  getStableLiveDiscoveryBaseDir,
} from './live/discovery.js';
import {
  installServeAppLifecycle,
  type ServeAppLifecycleController,
} from './serve-app-lifecycle.js';
import {
  LiveProviderConfigError,
  readLiveVoiceConfiguration,
  resolveLiveProviderCredential,
  type LiveProviderCredential,
} from './live/provider-credentials.js';
import type {
  ChildHeapPolicy,
  ChildHeapPolicySnapshot,
} from '@qwen-code/acp-bridge/childHeapPolicy';
import type { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import {
  createIdleAcpReclaimer,
  type IdleAcpReclaimer,
} from './idle-acp-reclamation.js';
import { readWorkspaceActivity } from './workspace-activity.js';
import { invalidateWorkspaceSessionListCache } from './server/session-list.js';

export {
  createDefaultFsAuditEmit,
  resolveBoundWorkspacesFromIdeEnv,
  resolveBridgeFsFactory,
} from './server/fs-factory.js';
export { PromptDeadlineExceededError } from './acp-session-bridge.js';
export { resolvePromptDeadlineMs } from './server/prompt-deadline.js';
export { detectFromLoopback } from './server/request-helpers.js';
export {
  InvalidCursorError,
  getWorkspaceSessionInfoForResponse,
  invalidateWorkspaceSessionListCache,
  listWorkspaceSessionsForResponse,
} from './server/session-list.js';
export type {
  ListWorkspaceSessionsOptions,
  ListWorkspaceSessionsReadOptions,
  ListWorkspaceSessionsResult,
  WorkspaceSessionInfoResult,
} from './server/session-list.js';
export { getActiveSseCount } from './routes/sse-events.js';
// 【補足】上の export 群は、分割前にこのファイルが公開していたシンボルを互換のため再エクスポートしている
// （既存の import 先 `./server.js` を壊さないため）。【推測】

/**
 * Module-scoped once-per-process guard for the `createServeApp`
 * default-trust stderr warning. Without this, tests calling
 * `createServeApp` repeatedly would flood stderr with identical lines.
 *
 * 日本語
 * `createServeApp` の「デフォルト信頼（default-trust）」に関する stderr 警告を、
 * プロセスにつき 1 回だけ出すためのモジュールスコープのガード。これが無いと、
 * `createServeApp` を何度も呼ぶテストで同じ行が stderr に大量に出てしまう。
 */
let warnedDefaultTrust = false;

// 【補足】チャネル（Slack/DingTalk 等の外部メッセージ連携）ごとの webhook 設定を、複数の
// ワークスペース設定ソースから読み込んで { チャネル名: { webhooks } } に集約する。
// 1. ソースごとに loadChannelsConfig(workspaceCwd) で settings 内の channels 設定を読む（失敗したらそのソースをスキップ）。
// 2. source.channelNames が指定されていれば、その名前のチャネルだけに絞る。
// 3. parseChannelWebhookConfigLenient で寛容（lenient）に解析し、壊れた個別ソースは警告してスキップ、
//    チャネル全体が壊れていてもデーモン起動は止めない（stderr に記録して continue）。
// 後でワークスペースの channel webhook ルート（registerChannelWebhookRoutes）が使う。
function loadServeChannelWebhookConfigs(
  sources: readonly ChannelWebhookConfigSource[],
): Record<string, { webhooks?: ReturnType<typeof parseChannelWebhookConfig> }> {
  const parsed: Record<
    string,
    { webhooks?: ReturnType<typeof parseChannelWebhookConfig> }
  > = {};

  for (const source of sources) {
    let channelsConfig: ReturnType<typeof loadChannelsConfig>;
    try {
      channelsConfig = loadChannelsConfig(source.workspaceCwd);
    } catch (error) {
      writeStderrLine(
        `[daemon] Skipping webhook config source ${JSON.stringify(source.workspaceCwd)}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      continue;
    }
    const selectedChannels = source.channelNames
      ? new Set(source.channelNames)
      : undefined;
    for (const [channelName, rawConfig] of Object.entries(channelsConfig)) {
      if (
        (selectedChannels && !selectedChannels.has(channelName)) ||
        typeof rawConfig !== 'object' ||
        rawConfig === null
      ) {
        continue;
      }
      let webhooks: ReturnType<typeof parseChannelWebhookConfig>;
      try {
        webhooks = parseChannelWebhookConfigLenient(
          channelName,
          rawConfig as Record<string, unknown>,
          (webhookSource, sourceError) => {
            const sourceMessage =
              sourceError instanceof Error
                ? sourceError.message
                : String(sourceError);
            writeStderrLine(
              `[daemon] Skipping malformed webhook source "${webhookSource}" for channel "${channelName}": ${sourceMessage}`,
            );
          },
          source.env,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        writeStderrLine(
          `[daemon] Skipping malformed webhook config for channel "${channelName}": ${message}`,
        );
        continue;
      }
      if (webhooks) {
        parsed[channelName] = { webhooks };
      }
    }
  }

  return parsed;
}

// 【補足】ワークスペースレジストリの「プライマリ（primary: デーモン起動時に結び付いた既定ワークスペース）」を
// エラーメッセージ用の文字列に整形する。注入された bridge/registry の不整合を報告する際に使う。
function describeRegistryPrimaryForConflict(
  registry: WorkspaceRegistry,
): string {
  return (
    `registry primary cwd=${JSON.stringify(registry.primary.workspaceCwd)}, ` +
    `workspaceId=${JSON.stringify(registry.primary.workspaceId)}`
  );
}

// 【補足】ワークスペースランタイムの「実効環境変数（effectiveEnv）」を取り出す。
// - metadata が無い、または mode が 'parent-process'（親プロセスの環境をそのまま使う）なら、
//   effectiveEnv をそのまま返す（undefined もあり得る = 呼び出し側で process.env にフォールバック）。
// - それ以外（独立した環境を持つランタイム）は、未設定でも空オブジェクトを返し、
//   デーモン自身の環境変数が漏れて使われないようにする。【推測】
function getRuntimeEffectiveEnv(
  metadata: WorkspaceRuntimeEnvMetadata | undefined,
): Readonly<Record<string, string | undefined>> | undefined {
  if (!metadata || metadata.mode === 'parent-process') {
    return metadata?.effectiveEnv;
  }
  return metadata.effectiveEnv ?? {};
}

// 【補足】createServeApp() の第 3 引数で渡す「依存（dependencies）」の束。
// 本番では run-qwen-serve.ts の runQwenServe() が実体を注入し、テストでは必要な部分だけ
// フェイクを渡す（いわゆるコンストラクタインジェクションを 1 つのオブジェクトにまとめた形）。
// ほぼ全フィールドが省略可能（`?:`）で、省略時は createServeApp 内でデフォルト実装を作るか、
// 該当機能（ルート/ケイパビリティ）を無効化する。
export interface ServeAppDeps {
  managedLocalWeb?: ManagedLocalWebOptions;
  restartForUpdate?: (launcher: string) => Promise<void>;
  /** Bridge instance; tests inject a fake. Defaults to a fresh real one. （ブリッジのインスタンス。テストはフェイクを注入する。省略時は新しい実物を作る） */
  bridge?: AcpSessionBridge;
  /**
   * Load-monitor factory; tests inject a stub so constructing an app does
   * not leak a real host sampler (histogram + interval) per test app.
   *
   * 日本語
   * 負荷モニターのファクトリ。テストはスタブを注入し、テスト用アプリを作るたびに
   * 本物のホストサンプラー（ヒストグラム + インターバルタイマー）がリークしないようにする。
   */
  createLoadAdmissionMonitor?: () => LoadAdmissionMonitor;
  /**
   * Enables resident management of scheduled-task-owned sessions: a periodic
   * keepalive (so their schedulers aren't idle-reaped) and a boot-time
   * rehydration (so they re-arm after a restart). Opt-in — only the real
   * long-running daemon (`runQwenServe`) sets it. Tests and direct embeds
   * leave it off so `createServeApp` neither spawns sessions on boot nor holds
   * a heartbeat timer.
   *
   * 日本語
   * スケジュールタスク（定期実行タスク）が所有するセッションを常駐管理する機能を有効化する:
   * 定期的なキープアライブ（スケジューラーがアイドル回収（idle-reap）されないように）と、
   * 起動時の再水和（rehydration: 再起動後にタスクを再設定する）。オプトイン方式で、
   * 実際に長時間動く本番デーモン（`runQwenServe`）だけが設定する。テストや直接埋め込みでは
   * オフのままにし、`createServeApp` が起動時にセッションを生成したりハートビートタイマーを
   * 保持したりしないようにする。
   */
  manageScheduledTaskSessions?: boolean;
  /** Advertise current-session task binding only when every managed daemon
   * runtime installs the private cron-tool callback.
   * （管理下のすべてのデーモンランタイムが非公開の cron ツール用コールバックを導入している場合に限り、
   * 「現在のセッションへのタスク紐付け」機能を公開（advertise）する） */
  currentSessionSchedulingAvailable?: boolean;
  /**
   * Directory of the built Web Shell SPA (`index.html` + `assets/`). When
   * set (and `opts.serveWebShell !== false`), `createServeApp` mounts the
   * UI at the daemon root before `bearerAuth`. Production `runQwenServe`
   * resolves this via `resolveWebShellDir()` and injects it here; direct
   * embeds / tests opt in by passing a fixture dir, so the default
   * `createServeApp` (no injection) stays API-only and existing route tests
   * are unaffected.
   *
   * 日本語
   * ビルド済み Web Shell SPA（`index.html` + `assets/`）のディレクトリ。設定されていて
   * （かつ `opts.serveWebShell !== false` なら）、`createServeApp` は `bearerAuth` より前に
   * デーモンのルートパスへ UI をマウントする。本番の `runQwenServe` は `resolveWebShellDir()` で
   * 解決してここに注入する。直接埋め込み / テストはフィクスチャのディレクトリを渡すことで
   * オプトインするため、注入なしのデフォルト `createServeApp` は API 専用のままで、
   * 既存のルートテストに影響しない。
   */
  webShellDir?: string;
  /**
   * Qwen Code version advertised to web/SDK clients. Production passes the
   * resolved CLI package version; tests/direct embeds may omit it.
   *
   * 日本語
   * Web/SDK クライアントに公開する Qwen Code のバージョン。本番は解決済みの CLI パッケージの
   * バージョンを渡す。テスト / 直接埋め込みでは省略してよい。
   */
  qwenCodeVersion?: string;
  /**
   * Pre-canonicalized workspace path. When supplied, `createServeApp`
   * skips its own `canonicalizeWorkspace` call (which would issue a
   * redundant `realpathSync.native` syscall — idempotent, but a hot
   * boot-time stat we can avoid). `runQwenServe` passes this after
   * its own boot-time canonicalize so the value used by
   * `/capabilities`, the `POST /session` cwd fallback, and the
   * bridge are all the SAME canonical form. Callers that haven't
   * canonicalized yet (tests, direct embeds) omit this and
   * `createServeApp` falls back to canonicalizing `opts.workspace ??
   * process.cwd()` itself.
   *
   * 日本語
   * 正規化（canonicalize）済みのワークスペースパス。渡された場合 `createServeApp` は自前の
   * `canonicalizeWorkspace` 呼び出しを省略する（冗長な `realpathSync.native` システムコール —
   * 冪等だが起動時に避けられる stat — を省くため）。`runQwenServe` は起動時に自分で正規化した後に
   * これを渡すので、`/capabilities`・`POST /session` の cwd フォールバック・ブリッジが使う値が
   * すべて「同じ」正規形になる。まだ正規化していない呼び出し元（テスト、直接埋め込み）は省略し、
   * `createServeApp` が `opts.workspace ?? process.cwd()` を自分で正規化する。
   */
  boundWorkspace?: string;
  /**
   * Workspace filesystem boundary factory. When supplied, file routes
   * pull a per-request `WorkspaceFileSystem` off it; when omitted,
   * `createServeApp` builds a strict default (`trusted: false`,
   * warn-once no-op `emit`) so an upstream refactor that forgets to
   * inject `fsFactory` never silently allows writes against an
   * untrusted workspace.
   *
   * 日本語
   * ワークスペースのファイルシステム境界（boundary）を作るファクトリ。渡されればファイル系ルートは
   * リクエストごとに `WorkspaceFileSystem` をここから取得する。省略時は `createServeApp` が厳格な
   * デフォルト（`trusted: false`、1 回だけ警告する何もしない `emit`）を作る。これにより、上流の
   * リファクタリングで `fsFactory` の注入を忘れても、信頼されていないワークスペースへの書き込みが
   * 黙って許可されることはない（安全側に倒す設計）。
   */
  fsFactory?: WorkspaceFileSystemFactory;
  /**
   * Device-flow auth registry. Tests inject a fake; production callers
   * omit this and `createServeApp` constructs a default wired to the
   * shipped Qwen provider, the bridge's `publishWorkspaceEvent`,
   * and a stderr audit sink.
   *
   * 日本語
   * デバイスフロー認証（OAuth Device Authorization Grant）のレジストリ。テストはフェイクを注入する。
   * 本番の呼び出し元は省略し、`createServeApp` が同梱の Qwen プロバイダー・ブリッジの
   * `publishWorkspaceEvent`・stderr 監査出力先（audit sink）に接続したデフォルトを構築する。
   */
  deviceFlowRegistry?: DeviceFlowRegistry;
  maxExtensionOperationHistory?: number;
  /**
   * Extra device-flow providers for tests / future extensions.
   * Production builds register only `QwenOAuthDeviceFlowProvider`;
   * passing extra entries here registers them in addition.
   *
   * 日本語
   * テスト / 将来の拡張向けの追加デバイスフロープロバイダー。本番ビルドは
   * `QwenOAuthDeviceFlowProvider` だけを登録する。ここに追加すると、それに加えて登録される。
   */
  deviceFlowProviders?: DeviceFlowProvider[];
  /**
   * Installs an LLM auth provider by applying the same provider install plan
   * used by interactive `/auth`. Production `runQwenServe` injects a
   * settings-backed implementation; tests/direct embeds may omit it, in which
   * case the route reports `not_implemented`.
   *
   * 日本語
   * 対話モードの `/auth` と同じ「プロバイダー導入計画（install plan）」を適用して、
   * LLM 認証プロバイダーを導入する。本番の `runQwenServe` は settings に保存する実装を注入する。
   * テスト / 直接埋め込みでは省略してよく、その場合ルートは `not_implemented` を返す。
   */
  installAuthProvider?: (
    req: ServeAuthProviderInstallRequest,
    assertGenerationOpen?: () => void,
  ) => Promise<ServeAuthProviderInstallResult>;
  /**
   * Optional daemon logger. When provided, `sendBridgeError` routes
   * each 5xx error through `daemonLog.error(...)` (which tees to stderr +
   * the daemon log file). When omitted, falls back to existing
   * stderr-only behavior.
   *
   * 日本語
   * 任意のデーモンロガー。渡されると `sendBridgeError` は各 5xx エラーを
   * `daemonLog.error(...)`（stderr とデーモンのログファイルの両方に出力（tee）する）経由で記録する。
   * 省略時は従来どおり stderr のみに出力する。
   */
  daemonLog?: DaemonLogger;
  startup?: DaemonStartupSnapshot;
  /** Advertise only when the injected channel controller enforces this limit. （注入されたチャネルコントローラーがこの上限を実際に強制する場合だけ公開する） */
  maxChannelControlWorkspaces?: number;
  getChannelWorkerSnapshot?: () => ChannelWorkerSnapshot;
  getChannelWorkerSnapshots?: () => ChannelWorkerGroupSnapshot[];
  getChannelRestoreFailures?: () => readonly ChannelRestoreFailure[];
  getChannelWorkerControl?: () => ChannelWorkerControlState;
  isChannelControlDraining?: () => boolean;
  isChannelControlInitializing?: () => boolean;
  setChannelWorkerSelection?: (
    selection: ServeChannelSelection,
  ) => Promise<ChannelWorkerSetResult>;
  stopChannelWorker?: () => Promise<ChannelWorkerStopResult>;
  enqueueChannelWebhookTask?: ChannelWorkerSupervisor['enqueueWebhookTask'];
  deliverChannelMessage?: (
    workspaceCwd: string,
    request: ChannelDeliveryRequest,
  ) => Promise<ChannelDeliveryAccepted>;
  channelDeliveryAuthorizations?: ChannelDeliveryAuthorizationStore;
  channelWebhookConfigSources?: readonly ChannelWebhookConfigSource[];
  getChannelWebhookConfigSources?: () => readonly ChannelWebhookConfigSource[];
  getChannelWebhookConfigVersion?: () => number;
  registerChannelWebhookConfigRefresh?: (refresh: () => void) => void;
  /**
   * Stop and relaunch the daemon-managed channel worker so it re-reads
   * settings.json. Its presence mounts the compatibility reload route;
   * `channel_reload` is advertised only while the control state is enabled.
   *
   * 日本語
   * デーモン管理下のチャネルワーカーを停止・再起動し、settings.json を読み直させる。
   * これが渡されていると互換用のリロードルートがマウントされる。`channel_reload` ケイパビリティは
   * 制御状態が有効な間だけ公開される。
   */
  reloadChannelWorker?: () => Promise<ChannelWorkerSnapshot>;
  channelManagementService?: (
    runtime: WorkspaceRuntime,
  ) =>
    | ChannelManagementService
    | undefined
    | Promise<ChannelManagementService | undefined>;
  getPerfSnapshot?: () => DaemonPerfSnapshot;
  /** Rolling metrics series for the Daemon Status charts (oldest→newest). （Daemon Status 画面のグラフ用の、ローリングなメトリクス系列（古い→新しい順）） */
  getMetricsSeries?: () => DaemonMetricsBucket[];
  getTotalSessionAdmissionSnapshot?: () => TotalSessionAdmissionSnapshot;
  getLoadAdmissionSnapshot?: () => LoadAdmissionSnapshot;
  getChildHeapPolicySnapshot?: () => ChildHeapPolicySnapshot | undefined;
  managedChildProcesses?: {
    registry: ProcessRegistry;
    policy: ChildHeapPolicy;
    ownsBridge?: (bridge: AcpSessionBridge) => boolean;
  };
  /**
   * Managed engine for the default Bridge when `experimentalPairedEngines`
   * pairs it. Without one, paired sessions run on Legacy and Managed owners
   * are refused on restore.
   *
   * 日本語
   * `experimentalPairedEngines` がデフォルトのブリッジとペアにする場合の Managed 実行エンジン。
   * これが無いと、ペア対象のセッションは Legacy エンジンで動き、Managed が所有者のセッションは
   * 復元（restore）時に拒否される。
   */
  managedExecutionEngine?: ManagedExecutionEngine;
  /**
   * Sink fed one (durationMs, statusCode) per matched daemon HTTP request, so
   * the metrics ring can bucket request rate and latency for the charts.
   *
   * 日本語
   * ルートにマッチしたデーモンの HTTP リクエストごとに (処理時間ms, ステータスコード) を 1 件受け取る
   * 出力先（sink）。メトリクスのリングバッファがグラフ用にリクエスト数とレイテンシを集計できるようにする。
   */
  recordDaemonRequest?: (durationMs: number, statusCode: number) => void;
  workspace?: DaemonWorkspaceService;
  statusProvider?: DaemonStatusProvider;
  persistDisabledTools?: (
    workspace: string,
    toolName: string,
    enabled: boolean,
  ) => Promise<void>;
  persistDisabledSkills?: DaemonWorkspaceServiceDeps['persistDisabledSkills'];
  persistDisabledSkillsBatch?: DaemonWorkspaceServiceDeps['persistDisabledSkillsBatch'];
  persistUserSkillsActivation?: (
    workspace: string,
    skillNames: readonly string[],
    activation: import('../config/skill-settings.js').UserSkillActivation,
    assertGenerationOpen?: () => void,
  ) => Promise<
    import('./workspace-service/types.js').PersistUserSkillsActivationResult
  >;
  contextFilename?: string;
  persistSetting?: (
    workspace: string,
    scope: import('../config/settings.js').SettingScope,
    key: string,
    value: unknown,
    assertGenerationOpen?: () => void,
  ) => Promise<void | import('../config/settings.js').LoadedSettings>;
  persistSettings?: (
    workspace: string,
    writes: import('./workspace-service/types.js').WorkspaceSettingsWrites,
    assertGenerationOpen?: () => void,
    snapshotEnvironment?: Readonly<NodeJS.ProcessEnv>,
  ) => Promise<void>;
  updateModelContextWindow?: import('./routes/workspace-models.js').WorkspaceModelsRouteDeps['updateModelContextWindow'];
  sessionArtifactsPersistenceAvailable?: boolean;
  /**
   * Test/embed override for the native directory picker probe. Production
   * evaluates `isNativeDirectoryPickerAvailable()`; tests pin this so the
   * capability wiring is assertable on headless hosts too.
   *
   * 日本語
   * ネイティブのディレクトリ選択ダイアログが使えるかの判定（probe）をテスト/埋め込み用に上書きする値。
   * 本番は `isNativeDirectoryPickerAvailable()` を評価する。テストはこれを固定し、
   * GUI の無いホストでもケイパビリティの配線を検証できるようにする。
   */
  nativeDirectoryPickerAvailable?: boolean;
  /**
   * Test/embed override for the local path open probe. Production evaluates
   * `isLocalPathOpenAvailable()`; tests pin this so the capability wiring is
   * assertable on headless hosts too.
   *
   * 日本語
   * 「ローカルパスを開く」機能の判定をテスト/埋め込み用に上書きする値。本番は
   * `isLocalPathOpenAvailable()` を評価する。テストは固定値にしてヘッドレス環境でも検証可能にする。
   */
  localPathOpenAvailable?: boolean;
  /**
   * Test/embed override for the local terminal open probe. Production
   * evaluates `isLocalTerminalAvailable()`; tests pin this so the capability
   * wiring is assertable on headless hosts too.
   *
   * 日本語
   * 「ローカルターミナルを開く」機能の判定をテスト/埋め込み用に上書きする値。本番は
   * `isLocalTerminalAvailable()` を評価する。テストは固定値にしてヘッドレス環境でも検証可能にする。
   */
  localTerminalOpenAvailable?: boolean;
  /**
   * Reverse tool channel (issue #5626, Phase 2). Shared sender registry that
   * bridges the daemon WS (per-connection `ClientMcpRegistrar`) and the ACP
   * child's `client_mcp/message` ext-method. `runQwenServe` constructs ONE and
   * passes the SAME instance here AND to its `createAcpSessionBridge` call (as
   * `clientMcpSender: registry.lookup`) so the bridge that answers the child
   * and the WS provider that registers senders agree. When omitted (the
   * standalone `createServeApp` path with no injected bridge), `createServeApp`
   * builds its own registry and wires it into the bridge it creates.
   *
   * 日本語
   * 逆方向ツールチャネル（issue #5626, Phase 2）。デーモンの WebSocket（接続ごとの
   * `ClientMcpRegistrar`）と、ACP 子プロセスの `client_mcp/message` 拡張メソッドを橋渡しする
   * 共有の送信者レジストリ。`runQwenServe` はこれを 1 つだけ作り、「同じ」インスタンスをここと
   * `createAcpSessionBridge` 呼び出し（`clientMcpSender: registry.lookup` として）の両方に渡す。
   * これで子プロセスに応答するブリッジと、送信者を登録する WS プロバイダーの認識が一致する。
   * 省略時（ブリッジ注入なしの単体 `createServeApp` 経路）は、`createServeApp` が自前の
   * レジストリを作り、自分が生成するブリッジに配線する。
   * 【補足】「クライアント側 MCP」= ブラウザ等のクライアントが提供する MCP ツールを、
   * エージェント（子プロセス）から呼べるようにする仕組み。
   */
  clientMcpSenderRegistry?: ClientMcpSenderRegistry;
  workspaceRegistry?: WorkspaceRegistry;
  /**
   * Returns every bridge generation that is still alive, including draining
   * generations no longer exposed by the workspace registry.
   *
   * 日本語
   * まだ生きているすべてのブリッジ世代（generation）を返す。ワークスペースレジストリからは
   * もう見えないが排出中（draining）の世代も含む。
   */
  getSessionBridges?: () => readonly AcpSessionBridge[];
  workspaceTrustHotReloadAvailable?: boolean;
  getWorkspaceTrustPolicySnapshot?: () =>
    | DaemonTrustPolicySnapshot
    | Promise<DaemonTrustPolicySnapshot>;
  createWorkspaceRuntime?: (
    cwd: string,
    options: { provenance: WorkspaceRuntimeProvenance },
  ) => Promise<WorkspaceRuntime>;
  managedScratchRoot?: ManagedScratchRoot;
  validateWorkspaceRuntimeForPublication?: (
    runtime: WorkspaceRuntime,
  ) => Promise<WorkspaceRuntime>;
  runWorkspaceTrustOperation?: <T>(operation: () => Promise<T>) => Promise<T>;
  workspaceRegistrationStore?: WorkspaceRegistrationStore;
  workspaceRuntimeRemoval?: WorkspaceRuntimeRemovalController;
  primaryWorkspaceTrusted?: boolean;
  primaryRuntimeEnv?: WorkspaceRuntimeEnvMetadata;
  daemonEnv?: Readonly<NodeJS.ProcessEnv>;
  modelSelectionBaseEnv?: Readonly<NodeJS.ProcessEnv>;
  runtimePlatform?: NodeJS.Platform;
  voiceTranscriber?: WorkspaceVoiceRouteDeps['transcribe'];
  voiceCoordinator?: WorkspaceVoiceCoordinator;
  liveCoordinator?: LiveHostCoordinator;
  liveHostInstaller?: LiveHostInstaller;
  liveSessionCoordinator?: LiveSessionCoordinator;
  liveConversationWorkspace?: ConversationWorkspace;
  readLiveConversationScheduledTasks?: () => Promise<
    readonly DurableCronTask[]
  >;
  liveDiscoveryStableBaseDir?: string;
  checkLegacyConversationOwner?: () => Promise<void>;
  serveAppLifecycle?: ServeAppLifecycleController;
  validateLiveProviderCredential?: (
    credential: LiveProviderCredential,
  ) => Promise<void>;
}

/**
 * Build the Express app for `qwen serve`. Pure function — no side effects on
 * the network or process; `runQwenServe` does the listen/signal handling.
 *
 * `getPort` is invoked lazily by the host-allowlist middleware so callers
 * binding to port 0 (ephemeral) can supply the actual port after `listen()`
 * resolves. Defaults to `opts.port` for callers (e.g. tests) that pin a port
 * up front.
 *
 * Route modules are registered below in middleware order. Keep this file as
 * the assembly point so auth/rate-limit/body-parser/REST/ACP/Web Shell order
 * stays reviewable in one place.
 *
 * **Workspace validation contract.** `createServeApp` itself does NOT
 * verify that `opts.workspace` exists or is a directory — it
 * canonicalizes via `canonicalizeWorkspace`, which falls back to
 * `path.resolve` on ENOENT so the app boots even against a missing
 * path. `runQwenServe` is the production entry point and DOES
 * perform the `fs.statSync` + `isDirectory()` boot-loud check before
 * calling this function. Tests inject synthetic paths (`/work/bound`
 * etc.) on purpose: they want to exercise the route layer's
 * canonicalization and `workspace_mismatch` translation without
 * needing a real directory on disk. If a future entry point binds
 * `createServeApp` directly to user input, it MUST replicate the
 * `runQwenServe` validation (or call into a shared helper if one is
 * extracted) — otherwise a non-existent `--workspace` would boot
 * a "healthy"-looking daemon whose every spawn fails with cryptic
 * child-process ENOENT.
 *
 * 日本語
 * `qwen serve` 用の Express アプリを構築する。純粋関数 — ネットワークやプロセスへの副作用は無く、
 * listen やシグナル処理は `runQwenServe` が行う。
 *
 * `getPort` はホスト許可リスト（host-allowlist）ミドルウェアから遅延評価で呼ばれるので、
 * ポート 0（エフェメラルポート）で bind する呼び出し元は `listen()` 完了後に実際のポートを
 * 返せる。デフォルトは `opts.port`（テストなど、最初からポートを固定する呼び出し元向け）。
 *
 * ルートモジュールは以下でミドルウェアの順序どおりに登録される。このファイルを組み立て地点として
 * 維持し、認証/レート制限/ボディパーサー/REST/ACP/Web Shell の順序を 1 か所でレビューできるようにする。
 *
 * **ワークスペース検証の契約。** `createServeApp` 自体は `opts.workspace` が存在するか、
 * ディレクトリかを検証「しない」— `canonicalizeWorkspace` で正規化するが、これは ENOENT 時に
 * `path.resolve` にフォールバックするので、存在しないパスでもアプリは起動する。本番のエントリポイント
 * `runQwenServe` は、この関数を呼ぶ前に `fs.statSync` + `isDirectory()` による起動時の明示的な
 * チェックを「行う」。テストは意図的に架空のパス（`/work/bound` など）を注入する: 実ディレクトリ無しで
 * ルート層の正規化と `workspace_mismatch` への変換を検証したいため。将来、別のエントリポイントが
 * ユーザー入力を直接 `createServeApp` に渡すなら、`runQwenServe` の検証を必ず複製すること
 * （または共通ヘルパーが切り出されていればそれを呼ぶこと）— さもないと、存在しない `--workspace` で
 * 一見「正常」に見えるデーモンが起動し、子プロセス起動のたびに不可解な ENOENT で失敗する。
 * 【補足】この JSDoc は位置的には直下の定数に付いているように見えるが、内容は下方の
 * createServeApp() の説明である（コメントの配置が関数宣言と離れている点に注意）。
 */
// Mirrors the bridge's session-idle reaper default (30 min). Used only to
// size the scheduled-task keepalive interval when no explicit timeout is set.
// 日本語
// ブリッジのセッションアイドル回収（idle reaper）のデフォルト（30 分）に合わせた値。
// 明示的なタイムアウト指定が無いとき、スケジュールタスクのキープアライブ間隔を決めるためだけに使う。
const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 30 * 60_000;
// 【補足】スケジュールタスク用セッション復元時のタイムアウトに上乗せする余裕時間（10 秒）。【推測】
const SCHEDULED_TASK_RESTORE_HEADROOM_MS = 10_000;
// Bounds for the keepalive interval: ≥30s (avoid busy-looping on a tiny custom
// timeout) and ≤10min (stay well inside the 30-min default reaper window).
// 日本語
// キープアライブ間隔の上下限: 30 秒以上（小さすぎるカスタムタイムアウトでビジーループしないため）、
// 10 分以下（デフォルトの 30 分の回収ウィンドウに十分余裕をもって収まるため）。
const KEEPALIVE_MIN_INTERVAL_MS = 30_000;
const KEEPALIVE_MAX_INTERVAL_MS = 10 * 60_000;

/**
 * Sizes the keepalive heartbeat interval so a resident task session is beaten
 * BEFORE the idle reaper closes it. Targets a third of the reaper window, but
 * never exceeds HALF of it — so at least one heartbeat lands in time even for a
 * small custom timeout, where the 30s floor would otherwise overshoot the whole
 * window and let the session be reaped before the first beat. When the reaper is
 * disabled (idle timeout ≤ 0) sessions are never reaped, so heartbeats aren't
 * needed — the loop still runs (to revive re-enabled bound sessions) but at the
 * relaxed max cadence.
 *
 * 日本語
 * 常駐タスクセッションがアイドル回収で閉じられる「前に」ハートビートが届くよう、
 * キープアライブ間隔を決める。回収ウィンドウの 1/3 を目標にするが、決してその「半分」を超えない —
 * そうすれば小さなカスタムタイムアウトでも少なくとも 1 回は間に合う（30 秒の下限だけだと、
 * ウィンドウ全体を超えてしまい最初の拍動前に回収されかねない）。回収が無効（idle timeout ≤ 0）なら
 * セッションは回収されないのでハートビートは不要だが、ループ自体は（再有効化された紐付き
 * セッションを復活させるため）緩い最大間隔で回り続ける。
 * 【補足】例: idleTimeoutMs=30 分 → 10 分。idleTimeoutMs=40 秒 → min(30 秒, 20 秒)=20 秒。
 */
export function computeKeepaliveIntervalMs(idleTimeoutMs: number): number {
  if (idleTimeoutMs <= 0) return KEEPALIVE_MAX_INTERVAL_MS;
  const target = Math.min(
    Math.max(KEEPALIVE_MIN_INTERVAL_MS, Math.floor(idleTimeoutMs / 3)),
    KEEPALIVE_MAX_INTERVAL_MS,
  );
  return Math.max(1, Math.min(target, Math.floor(idleTimeoutMs / 2)));
}

// 【補足】getTarget() が返す「その時点の」オブジェクトにすべての操作を委譲する Proxy を作る。
// 参照を保持した側から見ると固定オブジェクトだが、実体は呼ぶたびに最新のターゲットに解決される
// （ワークスペースランタイムが差し替わっても古い参照が残らないようにする）。
// メソッドは bind(target) して this を実体に固定する。Java の動的プロキシ（java.lang.reflect.Proxy）に近い。
function createLiveWorkspaceDelegate<T extends object>(getTarget: () => T): T {
  return new Proxy({} as T, {
    get(_target, property) {
      const target = getTarget();
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set(_target, property, value) {
      return Reflect.set(getTarget(), property, value);
    },
    has(_target, property) {
      return Reflect.has(getTarget(), property);
    },
    ownKeys() {
      return Reflect.ownKeys(getTarget());
    },
    getOwnPropertyDescriptor(_target, property) {
      const descriptor = Reflect.getOwnPropertyDescriptor(
        getTarget(),
        property,
      );
      return descriptor ? { ...descriptor, configurable: true } : undefined;
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(getTarget());
    },
  });
}

export function createServeApp(
  opts: ServeOptions,
  getPort: () => number = () => opts.port,
  deps: ServeAppDeps = {},
): Application {
  // 【補足】ここから先は起動前の整合性チェック。矛盾した設定（hosted-harness プロファイルと
  // スケジュールタスク管理の併用、子プロセスのヒープ制御モードと実際の配線の不一致など）は、
  // 誤動作するデーモンを起動するより早期に例外で落とす（fail fast）。
  // hosted-harness プロファイルでは認証を強制する（requireAuth: true）。
  validateHostedHarnessProfile(opts);
  if (opts.profile === 'hosted-harness' && deps.manageScheduledTaskSessions) {
    throw new Error(
      '--profile hosted-harness cannot manage scheduled task sessions.',
    );
  }
  if (opts.profile === 'hosted-harness') opts = { ...opts, requireAuth: true };
  if (
    (opts.childHeapMode === 'admit' || opts.childHeapMode === 'enforce') &&
    deps.managedChildProcesses?.policy.snapshot().mode !== opts.childHeapMode
  ) {
    throw new TypeError('ACP admission requires managed child process wiring.');
  }
  if (
    opts.childHeapMode === 'enforce' &&
    ((deps.bridge && !deps.managedChildProcesses?.ownsBridge?.(deps.bridge)) ||
      deps.workspaceRegistry
        ?.listManaged()
        .some(
          (runtime) =>
            !deps.managedChildProcesses?.ownsBridge?.(runtime.bridge),
        ))
  ) {
    throw new TypeError(
      'ACP heap enforcement requires managed bridge ownership.',
    );
  }
  const daemonEnv = deps.daemonEnv ?? process.env;
  const daemonEnvAtBoot = Object.freeze({ ...daemonEnv });
  // Resolved once per daemon from the frozen launch env; both transcript
  // export surfaces (workspace sessions and standalone conversations) share
  // it so a co-resident daemon cannot relabel either.
  // 日本語
  // 凍結した起動時環境変数からデーモンごとに 1 回だけ解決する。トランスクリプト出力の 2 つの経路
  // （ワークスペースのセッションと単独会話）で共有し、同居する別デーモンがどちらのラベルも
  // 書き換えられないようにする。
  const exportChannel = resolveDaemonExportChannel(
    opts.profile,
    daemonEnvAtBoot,
  );
  const maxRegisteredWorkspaces = resolveMaxRegisteredWorkspaces(
    opts.maxRegisteredWorkspaces,
    daemonEnvAtBoot,
  );
  opts = { ...opts, maxRegisteredWorkspaces };
  if (
    deps.workspaceRegistry &&
    deps.workspaceRegistry.listAllEntries().filter((entry) => !entry.internal)
      .length > maxRegisteredWorkspaces
  ) {
    throw new Error(
      `Initial workspace registry exceeds the configured limit of ${maxRegisteredWorkspaces}.`,
    );
  }
  const tokenConfigured =
    typeof opts.token === 'string' && opts.token.length > 0;
  if (opts.requireAuth === true && !tokenConfigured) {
    throw new Error(
      'createServeApp: requireAuth requires a non-empty bearer token.',
    );
  }
  const trustedLoopbackMode = isTrustedLoopbackMode({
    loopbackBind: isLoopbackBind(opts.hostname),
    tokenConfigured,
    requireAuth: opts.requireAuth === true,
  });
  // Unified admission caps for every long-lived stream surface
  // (issue #17554): one aggregate budget plus per-listener clamps, resolved
  // once and threaded through each surface's route deps.
  // 日本語
  // 長時間つながり続けるすべてのストリーム経路（SSE / WebSocket 等）に共通の受け入れ上限
  // （issue #17554）: 全体で 1 つの予算と、リスナーごとの上限。1 回だけ解決し、各経路のルート依存に渡す。
  const sseAdmissionCaps = resolveSseAdmissionCaps(opts);
  // 【補足】以下はアプリ全体で共有する可変状態（クロージャ変数）。Java のフィールドに相当し、
  // 後方で登録されるルートや停止処理から参照・更新される。
  let runtimeStopReady = false;
  let runtimeStopsClosing = false;
  const scheduledActivity = new WeakMap<WorkspaceRuntime, () => boolean>();
  const retentionStops = new Set<Promise<void>>();
  const retentionStopFailures = new Set<unknown>();
  const rehydratingWorkspaces = new Set<WorkspaceRuntime>();
  const sessionRestoreTimeoutMs = resolveSessionRestoreTimeoutMs(opts);
  // The scheduled-task helpers retain an outer watchdog for injected bridges.
  // A value above the timer ceiling is their explicit no-watchdog sentinel.
  // 日本語
  // スケジュールタスク用ヘルパーは、注入されたブリッジに対して外側のウォッチドッグ（監視タイマー）を持つ。
  // タイマー上限を超える値（上限 + 1）は「ウォッチドッグなし」を明示する番兵値（sentinel）。
  const scheduledTaskRestoreTimeoutMs =
    sessionRestoreTimeoutMs + SCHEDULED_TASK_RESTORE_HEADROOM_MS >
    MAX_SESSION_RESTORE_TIMEOUT_MS
      ? MAX_SESSION_RESTORE_TIMEOUT_MS + 1
      : sessionRestoreTimeoutMs + SCHEDULED_TASK_RESTORE_HEADROOM_MS;
  if (deps.workspaceRuntimeRemoval && !deps.voiceCoordinator) {
    throw new Error(
      'createServeApp: deps.workspaceRuntimeRemoval requires the matching deps.voiceCoordinator.',
    );
  }
  if (
    (deps.workspaceTrustHotReloadAvailable === true ||
      deps.workspaceRuntimeRemoval !== undefined) &&
    deps.getSessionBridges === undefined
  ) {
    throw new Error(
      'createServeApp: runtime replacement/removal requires deps.getSessionBridges so session-id admission can inspect draining generations.',
    );
  }
  const app = express();
  const serveAppLifecycle = installServeAppLifecycle(
    app,
    deps.serveAppLifecycle,
  );
  // Forward `maxSessions` into the default-constructed bridge so
  // direct callers of `createServeApp` (tests, embeds) get the same
  // cap they configured via `ServeOptions`. Previously the default
  // bridge silently fell back to `DEFAULT_MAX_SESSIONS` (32) and
  // only the `runQwenServe` path piped the option through.
  //
  // The primary workspace value advertised on `/capabilities`, used for the
  // `POST /session` cwd fallback, AND passed into the primary bridge must be
  // the SAME canonical form.
  // `deps.boundWorkspace` is the pre-canonicalized fast-path from
  // `runQwenServe`; when omitted we canonicalize ourselves.
  //
  // 日本語
  // `maxSessions` をデフォルト構築のブリッジに渡し、`createServeApp` を直接呼ぶ側（テスト、埋め込み）も
  // `ServeOptions` で設定したのと同じ上限が効くようにする。以前はデフォルトのブリッジが黙って
  // `DEFAULT_MAX_SESSIONS`（32）にフォールバックし、`runQwenServe` 経路だけがオプションを渡していた。
  //
  // `/capabilities` で公開し、`POST /session` の cwd フォールバックに使い、さらにプライマリブリッジに
  // 渡すプライマリワークスペースの値は、すべて「同じ」正規形でなければならない。
  // `deps.boundWorkspace` は `runQwenServe` からの正規化済み高速経路で、省略時はここで正規化する。
  // 【補足】優先順位: 注入レジストリのプライマリ cwd → deps.boundWorkspace → opts.workspace / process.cwd() の正規化。
  const injectedWorkspaceRegistry = deps.workspaceRegistry;
  const boundWorkspace =
    injectedWorkspaceRegistry?.primary.workspaceCwd ??
    deps.boundWorkspace ??
    canonicalizeWorkspace(opts.workspace ?? process.cwd());
  if (
    readSshWorkspace(boundWorkspace) ||
    injectedWorkspaceRegistry?.primary.routeFileSystemFactory.sshWorkspace
  ) {
    throw new Error(
      'Start qwen serve in a local workspace, then add the SSH workspace in the workspace picker.',
    );
  }
  // 【補足】ワークスペースレジストリが注入された場合、個別に注入された依存（boundWorkspace / bridge /
  // workspace / fsFactory / clientMcpSenderRegistry）がレジストリのプライマリと「同一オブジェクト」かを確認する。
  // 食い違うと、ルートごとに別の実体を見る「スプリットブレイン」状態になるため、起動時に例外にする。
  if (injectedWorkspaceRegistry) {
    const primary = injectedWorkspaceRegistry.primary;
    const registryConflictCandidates = [
      {
        depName: 'deps.boundWorkspace',
        depValue: deps.boundWorkspace,
        registryValue: primary.workspaceCwd,
        detail: `deps.boundWorkspace=${JSON.stringify(deps.boundWorkspace)}`,
      },
      {
        depName: 'deps.bridge',
        depValue: deps.bridge,
        registryValue: primary.bridge,
        detail: 'deps.bridge is a different object',
      },
      {
        depName: 'deps.workspace',
        depValue: deps.workspace,
        registryValue: primary.workspaceService,
        detail: 'deps.workspace is a different object',
      },
      {
        depName: 'deps.fsFactory',
        depValue: deps.fsFactory,
        registryValue: primary.routeFileSystemFactory,
        detail: 'deps.fsFactory is a different object',
      },
      {
        depName: 'deps.clientMcpSenderRegistry',
        depValue: deps.clientMcpSenderRegistry,
        registryValue: primary.clientMcpSenderRegistry,
        detail: 'deps.clientMcpSenderRegistry is a different object',
      },
    ];
    for (const candidate of registryConflictCandidates) {
      if (
        candidate.depValue === undefined ||
        candidate.depValue === candidate.registryValue
      ) {
        continue;
      }
      throw new Error(
        'createServeApp: workspaceRegistry conflicts with ' +
          `${candidate.depName}: ${describeRegistryPrimaryForConflict(
            injectedWorkspaceRegistry,
          )}; ${candidate.detail}.`,
      );
    }
  }
  // Construct `fsFactory` BEFORE the bridge so the bridge can wire it
  // through `BridgeFileSystem` for ACP-side writeTextFile/readTextFile.
  // Default trust is `false` (test-safe). Embeds without `deps.fsFactory`
  // or `deps.bridge` will see agent writes rejected with
  // `untrusted_workspace` — warn once so the asymmetry is visible.
  // 日本語
  // ブリッジより「前に」`fsFactory` を構築し、ブリッジが ACP 側の writeTextFile/readTextFile 用に
  // `BridgeFileSystem` 経由で配線できるようにする。デフォルトの信頼は `false`（テストで安全）。
  // `deps.fsFactory` も `deps.bridge` も渡さない埋め込みでは、エージェントの書き込みが
  // `untrusted_workspace` で拒否される — この非対称性が見えるよう 1 回だけ警告する。
  if (
    !injectedWorkspaceRegistry &&
    !deps.fsFactory &&
    !deps.bridge &&
    !warnedDefaultTrust
  ) {
    warnedDefaultTrust = true;
    process.stderr.write(
      'qwen serve: createServeApp default fsFactory uses trusted=false ' +
        '— agent ACP writeTextFile calls will reject with untrusted_workspace. ' +
        'Inject deps.fsFactory (with explicit trust) or deps.bridge to override.\n',
    );
  }
  const fsFactory =
    injectedWorkspaceRegistry?.primary.routeFileSystemFactory ??
    resolveBridgeFsFactory({
      boundWorkspaces: [boundWorkspace],
      injected: deps.fsFactory,
      trusted: false,
    });
  const sessionShellCommandEnabled =
    opts.enableSessionShell === true &&
    (tokenConfigured || trustedLoopbackMode);
  // Reverse tool channel (issue #5626, Phase 2). Process-scoped registry that
  // bridges the daemon WS (per-connection `ClientMcpRegistrar`) and the ACP
  // child's `client_mcp/message` ext-method. Prefer the registry `runQwenServe`
  // already wired into its injected bridge (`deps.clientMcpSenderRegistry`) so
  // the bridge that answers the child and the WS provider share ONE map.
  // Standalone `createServeApp` (no injected bridge) builds its own and wires
  // it into the bridge it creates below. Inert until a WS client sends
  // `mcp_register` (gated by `clientMcpOverWs`).
  // Guard the split-brain case: an injected `deps.bridge` was already wired to
  // its own sender, so building a fresh registry here would leave the bridge
  // and this registry pointing at different maps. A caller injecting the bridge
  // must inject the matching registry too. Only enforced when `clientMcpOverWs`
  // is active — that's the only path that processes `mcp_*` frames, so without
  // it the registry is inert and a mismatch can't manifest (and the vast
  // majority of tests inject a fake bridge without ever touching client-MCP).
  // 日本語
  // 逆方向ツールチャネル（issue #5626, Phase 2）。デーモンの WS（接続ごとの `ClientMcpRegistrar`）と
  // ACP 子プロセスの `client_mcp/message` 拡張メソッドを橋渡しする、プロセス単位のレジストリ。
  // `runQwenServe` が注入済みブリッジに配線したレジストリ（`deps.clientMcpSenderRegistry`）を優先し、
  // 子プロセスに応答するブリッジと WS プロバイダーが「1 つの」マップを共有するようにする。
  // 単体の `createServeApp`（ブリッジ注入なし）は自前のものを作り、下で生成するブリッジに配線する。
  // WS クライアントが `mcp_register` を送るまでは何もしない（`clientMcpOverWs` で有効化が制御される）。
  // スプリットブレインの防止: 注入された `deps.bridge` は既に自分の送信者に配線済みなので、ここで新しい
  // レジストリを作るとブリッジとこのレジストリが別々のマップを指してしまう。ブリッジを注入する呼び出し元は
  // 対応するレジストリも注入しなければならない。この検査は `clientMcpOverWs` 有効時のみ行う — `mcp_*`
  // フレームを処理するのはその経路だけなので、無効ならレジストリは何もせず不一致も表面化しない
  // （大多数のテストは client-MCP に触れずにフェイクブリッジを注入している）。
  if (
    opts.clientMcpOverWs === true &&
    deps.bridge &&
    !injectedWorkspaceRegistry &&
    !deps.clientMcpSenderRegistry
  ) {
    throw new Error(
      'createServeApp: deps.bridge requires deps.clientMcpSenderRegistry ' +
        'when clientMcpOverWs is enabled (the bridge is already wired to its ' +
        'own sender; a fresh registry here would be an orphan).',
    );
  }
  const clientMcpSenderRegistry =
    injectedWorkspaceRegistry?.primary.clientMcpSenderRegistry ??
    deps.clientMcpSenderRegistry ??
    new ClientMcpSenderRegistry();
  const primaryRuntimeEnvMetadata =
    injectedWorkspaceRegistry?.primary.env ?? deps.primaryRuntimeEnv;
  const primaryEffectiveEnv = getRuntimeEffectiveEnv(primaryRuntimeEnvMetadata);
  const trustedSkillsConfigStatus = createWorkspaceSkillsStatusProvider({
    workspaceTrusted: true,
    autoDiscover: true,
  });
  const untrustedSkillsConfigStatus = createWorkspaceSkillsStatusProvider({
    workspaceTrusted: false,
    includeUntrustedSkills: true,
    autoDiscover: true,
  });
  // 【補足】スキル設定ステータスは「信頼済み」「未信頼」の 2 系統のプロバイダーでキャッシュする。
  // 問い合わせ時に、現在の信頼状態ではない側（obsolete）のキャッシュを無効化してから正しい側を使う
  // ことで、信頼状態が切り替わった直後に古い結果を返さないようにしている。
  const getSkillsConfigStatus = (workspaceCwd: string, trusted: boolean) => {
    const obsolete = trusted
      ? untrustedSkillsConfigStatus
      : trustedSkillsConfigStatus;
    obsolete.invalidate?.(workspaceCwd);
    const provider = trusted
      ? trustedSkillsConfigStatus
      : untrustedSkillsConfigStatus;
    return provider(workspaceCwd);
  };
  const invalidateSkillsConfigStatus = (workspaceCwd: string) => {
    trustedSkillsConfigStatus.invalidate?.(workspaceCwd);
    untrustedSkillsConfigStatus.invalidate?.(workspaceCwd);
  };
  app.locals['invalidateSkillsConfigStatus'] = invalidateSkillsConfigStatus;
  // 【補足】app.locals は Express アプリに紐づく任意の共有領域。ここに関数を置くことで、
  // このファイルの外（run-qwen-serve.ts の停止処理や各ルート）からも呼べるようにしている。
  // 以下は Web ターミナル（ブラウザ上の端末）のレジストリと、その破棄・ワークスペース単位の解放関数。
  const webTerminalRegistry = new WebTerminalRegistry();
  const webTerminalLocals = app.locals as {
    stopWebTerminalRegistry?: () => void;
    releaseWebTerminalsForWorkspace?: (workspaceCwd: string) => void;
  };
  webTerminalLocals.stopWebTerminalRegistry = () =>
    webTerminalRegistry.dispose();
  webTerminalLocals.releaseWebTerminalsForWorkspace = (workspaceCwd) =>
    webTerminalRegistry.releaseWorkspace(workspaceCwd);
  const acpHttpEnabledAtBoot =
    opts.profile !== 'hosted-harness' && resolveAcpHttpEnabled(daemonEnvAtBoot);
  if (deps.managedLocalWeb && !acpHttpEnabledAtBoot) {
    throw new Error(
      'Managed local Web Terminal requires the ACP WebSocket dispatcher; unset QWEN_SERVE_ACP_HTTP=0.',
    );
  }
  const runtimePlatform = deps.runtimePlatform ?? process.platform;
  // Live Voice needs a Web Shell to control it. The audio endpoint is the Web
  // Shell page itself (`/live/web`) on every platform; the native macOS Host
  // (`/live/host`) is opt-in through QWEN_SERVE_LIVE_NATIVE_HOST=1.
  // 日本語
  // Live Voice（リアルタイム音声）を操作するには Web Shell が必要。音声エンドポイントはどの
  // プラットフォームでも Web Shell のページ自体（`/live/web`）。macOS のネイティブ Host
  // （`/live/host`）は QWEN_SERVE_LIVE_NATIVE_HOST=1 でオプトインする。
  const liveVoiceSurfaceAvailable =
    opts.serveWebShell !== false &&
    typeof deps.webShellDir === 'string' &&
    acpHttpEnabledAtBoot;
  const liveNativeHostAvailable =
    liveVoiceSurfaceAvailable &&
    runtimePlatform === 'darwin' &&
    resolveLiveNativeHostEnabled(daemonEnvAtBoot);
  const primaryRuntimeTrustAuthoritative =
    deps.workspaceTrustHotReloadAvailable === true ||
    deps.primaryWorkspaceTrusted !== undefined ||
    injectedWorkspaceRegistry !== undefined;
  // 【補足】プライマリワークスペースが「信頼済み（trusted）」かを判定する。
  // - 信頼情報の権威（ホットリロード対応 / 明示値 / 注入レジストリ）が無い旧来構成では常に true。
  // - レジストリがあれば、プライマリエントリが active かつ現在のランタイムが trusted のときだけ true。
  // - それ以外は deps.primaryWorkspaceTrusted（未指定なら false = 安全側）。
  let primaryTrustRegistry = injectedWorkspaceRegistry;
  const isPrimaryWorkspaceTrusted = (): boolean => {
    if (!primaryRuntimeTrustAuthoritative) return true;
    const entry = primaryTrustRegistry?.primaryEntry;
    if (entry) {
      return (
        entry.state === 'active' && entry.current?.runtime.trusted === true
      );
    }
    return deps.primaryWorkspaceTrusted ?? false;
  };
  // 【補足】「今のプライマリ世代（generation）がまだ開いているか」を後で検査する関数を取得する。
  // 設定の永続化など非同期処理の途中でランタイムが差し替わった（世代が閉じた）場合に、
  // 古い世代への書き込みを WorkspaceGenerationClosedError で止めるためのガード。
  const capturePrimaryGenerationAssertion = (): (() => void) | undefined => {
    const registry = primaryTrustRegistry;
    if (!registry) return undefined;
    const guard = registry.primaryEntry.current?.guard;
    if (!guard) {
      return () => {
        throw new WorkspaceGenerationClosedError();
      };
    }
    return () => guard.assertOpen();
  };
  // The collaboration flag is resolved per workspace at request time (see
  // `isAgentCollaborationEnabledFor` below). One boot-time decision remains:
  // when no registered workspace has it on, the routes and recovery are never
  // registered, so enabling it for the first time still needs a
  // daemon restart — the setting keeps `requiresRestart: true` for that case.
  // 日本語
  // 協調（collaboration）フラグはリクエスト時にワークスペースごとに解決される（下の
  // `isAgentCollaborationEnabledFor` を参照）。起動時の判断が 1 つだけ残る: 登録済みワークスペースの
  // どれも有効でなければ、ルートと復旧処理は登録されない。そのため初めて有効化する場合は
  // デーモンの再起動が必要で、この設定はそのケースのために `requiresRestart: true` のままにしている。
  let standaloneSessionsAvailable = false;
  // 【補足】createServeFeatures() は `/capabilities` で公開する「機能フラグ一覧」を組み立てる。
  // 多くの値が関数（() => boolean）になっているのは、ワークスペースの追加・削除や信頼状態の変化に
  // 応じてリクエスト時に再評価するため（起動時に 1 回だけ決まる値は boolean のまま渡している）。
  const { languageCodes, currentServeFeatures, invalidateServeFeaturesCache } =
    createServeFeatures({
      opts,
      boundWorkspace,
      persistSettingAvailable: deps.persistSetting !== undefined,
      modelPreferencesAvailable:
        deps.persistSettings !== undefined &&
        opts.profile !== 'hosted-harness' &&
        !opts.experimentalPairedEngines,
      sessionRetireIfIdleAvailable: () =>
        workspaceRegistry
          .listAll()
          .some(
            (runtime) =>
              runtime.trusted &&
              runtime.provenance !== 'live-conversation' &&
              !runtime.routeFileSystemFactory.sshWorkspace &&
              runtime.bridge.retireSessionIfIdle !== undefined,
          ),
      turnSkillFileSnapshotAvailable: () =>
        workspaceRegistry
          .listAll()
          .some(
            (runtime) =>
              runtime.trusted &&
              !runtime.routeFileSystemFactory.sshWorkspace &&
              typeof runtime.bridge.updateTurnSkillLease === 'function',
          ),
      turnExtensionStoreLeaseAvailable: () =>
        supportsLocalExtensionTurnStore(
          path.join(Storage.getGlobalQwenDir(), 'extension-store'),
        ) &&
        workspaceRegistry
          .listAll()
          .some(
            (runtime) =>
              runtime.trusted &&
              !runtime.routeFileSystemFactory.sshWorkspace &&
              runtime.bridge.supportsTurnExtensionStoreLease === true,
          ),
      userSkillActivationAvailable:
        deps.persistUserSkillsActivation !== undefined,
      sessionArtifactsPersistenceAvailable:
        deps.sessionArtifactsPersistenceAvailable !== false,
      sessionGenerationAvailable: () => {
        const runtimes = workspaceRegistry.listAll();
        return (
          runtimes.length > 0 &&
          runtimes.every(
            (runtime) => runtime.bridge.generateSessionContent !== undefined,
          )
        );
      },
      sessionBtwStreamAvailable: () => {
        const runtimes = workspaceRegistry.listAll();
        return (
          runtimes.length > 0 &&
          runtimes.every(
            (runtime) => runtime.bridge.generateSessionBtwStream !== undefined,
          )
        );
      },
      currentSessionSchedulingAvailable:
        deps.manageScheduledTaskSessions === true &&
        deps.currentSessionSchedulingAvailable === true,
      workspaceGenerationAvailable: () => {
        const entry = workspaceRegistry.primaryEntry;
        const runtime =
          entry.state === 'active' ? entry.current?.runtime : undefined;
        return runtime?.bridge.generateWorkspaceContent !== undefined;
      },
      // Registry injection supplies the primary workspace service through the
      // runtime, so it has the same reload surface as legacy deps.workspace.
      // 日本語
      // レジストリ注入時はプライマリのワークスペースサービスがランタイム経由で供給されるので、
      // 旧来の deps.workspace と同じリロード機能を持つ。
      reloadAvailable:
        deps.workspace !== undefined || injectedWorkspaceRegistry !== undefined,
      channelControlAvailable:
        deps.getChannelWorkerControl !== undefined &&
        deps.setChannelWorkerSelection !== undefined &&
        deps.stopChannelWorker !== undefined,
      channelManagementAvailable: deps.channelManagementService !== undefined,
      channelReloadAvailable: () => {
        if (deps.reloadChannelWorker === undefined) return false;
        const control = deps.getChannelWorkerControl?.();
        if (control) {
          return (
            control.enabled &&
            control.selection !== null &&
            control.workers.length > 0
          );
        }
        return (
          deps.getChannelWorkerSnapshots?.().some((worker) => worker.enabled) ||
          deps.getChannelWorkerSnapshot?.().enabled ||
          false
        );
      },
      sessionShellCommandEnabled,
      multiWorkspaceSessionsEnabled: () =>
        workspaceRegistry.listEntries().length > 1,
      // Present only while the routes are: a workspace opted in after boot
      // does not mount them until the daemon restarts.
      // 日本語
      // ルートが存在する間だけ公開する: 起動後にオプトインしたワークスペースは、デーモン再起動まで
      // ルートをマウントしない。
      agentCollaborationEnabled: () =>
        agentCollaborationRoutesMounted && anyAgentCollaborationEnabled(),
      dynamicWorkspaceRegistrationAvailable:
        deps.createWorkspaceRuntime !== undefined,
      persistentWorkspaceRegistrationAvailable:
        deps.workspaceRegistrationStore !== undefined,
      // Scratch creation is advertised only while every managed runtime still
      // respects the root boundary and a complete disposal owner is present.
      // 日本語
      // スクラッチ（使い捨て）ワークスペースの作成は、管理下のすべてのランタイムが依然としてルート境界を
      // 守っており、かつ破棄を完全に担う所有者（workspaceRuntimeRemoval）がいる間だけ公開する。
      scratchWorkspaceRegistrationAvailable: () =>
        deps.createWorkspaceRuntime !== undefined &&
        deps.managedScratchRoot !== undefined &&
        deps.workspaceRuntimeRemoval !== undefined &&
        workspaceRegistry
          .listManaged()
          .filter((runtime) => !isInternalWorkspaceRuntime(runtime))
          .every((runtime) =>
            isScratchRootCompatible(
              runtime.workspaceCwd,
              deps.managedScratchRoot!.canonicalRoot,
            ),
          ),
      gitWorkspaceCloneAvailable:
        deps.createWorkspaceRuntime !== undefined && isGitAvailable(),
      // `realtime_voice` keeps meaning "a native Host can attach": shipped
      // clients answer it with a macOS install prompt.
      // 日本語
      // `realtime_voice` は引き続き「ネイティブ Host が接続できる」を意味する: 出荷済みクライアントは
      // これを見て macOS 用のインストール案内を出す。
      realtimeVoiceEnabled: () =>
        liveNativeHostAvailable &&
        (app.locals as { liveVoiceEnabled?: boolean }).liveVoiceEnabled ===
          true,
      realtimeVoiceWebEnabled: () =>
        (app.locals as { liveVoiceEnabled?: boolean }).liveVoiceEnabled ===
        true,
      standaloneSessionsAvailable: () => standaloneSessionsAvailable,
      acpHttpEnabled: acpHttpEnabledAtBoot,
      workspaceRuntimeRemovalAvailable:
        deps.workspaceRuntimeRemoval !== undefined,
      workspaceDirectoriesAvailable:
        deps.persistSetting !== undefined &&
        opts.experimentalPairedEngines !== true,
      nativeDirectoryPickerAvailable:
        deps.nativeDirectoryPickerAvailable ??
        isNativeDirectoryPickerAvailable(),
      workspaceRuntimeStopAvailable: () =>
        runtimeStopReady && !runtimeStopsClosing,
      workspaceRuntimeAvailable: () => {
        const runtimes = workspaceRegistry.list();
        return (
          runtimes.length > 0 &&
          runtimes.every((runtime) =>
            supportsWorkspaceRuntimeLifecycle(runtime.bridge),
          )
        );
      },
      localPathOpenAvailable:
        deps.localPathOpenAvailable ?? isLocalPathOpenAvailable(),
      localTerminalOpenAvailable:
        deps.localTerminalOpenAvailable ?? isLocalTerminalAvailable(),
      workspaceTrustHotReloadAvailable:
        deps.workspaceTrustHotReloadAvailable === true,
      isPrimaryWorkspaceTrusted: () => isPrimaryWorkspaceTrusted(),
      ...(deps.workspaceTrustHotReloadAvailable === true
        ? {
            getEnv: () => {
              const entry = primaryTrustRegistry?.primaryEntry;
              const runtimeEnv =
                entry?.state === 'active'
                  ? entry.current?.runtime.env
                  : undefined;
              return getRuntimeEffectiveEnv(runtimeEnv) ?? daemonEnv;
            },
          }
        : primaryEffectiveEnv
          ? { env: primaryEffectiveEnv }
          : {}),
    });
  (
    app.locals as {
      invalidateServeFeaturesCache?: () => void;
    }
  ).invalidateServeFeaturesCache = invalidateServeFeaturesCache;
  const statusProvider =
    deps.statusProvider ??
    createDaemonStatusProvider(
      primaryEffectiveEnv ? { env: primaryEffectiveEnv } : {},
    );
  let reclaimIdleAcp: IdleAcpReclaimer | undefined;
  let defaultBridgeForAdmission: AcpSessionBridge | undefined;
  // Embedded callers have no earlier CLI validation. Reject unsafe origins
  // before creating the monitor or bridge so failed apps own no resources.
  // 日本語
  // 埋め込み呼び出し元には事前の CLI 検証が無い。モニターやブリッジを作る「前に」危険なオリジン設定を
  // 拒否し、失敗したアプリがリソースを抱えたままにならないようにする。
  // 【補足】セキュリティ上の要点: CORS の許可オリジン（--allow-origin）を広げる設定
  // （'*'、ループバックのポートワイルドカード、非ループバックの HTTP(S) オリジン）は、ブラウザ上の
  // 任意ページからデーモン API（= デーモンユーザー権限でのコード実行）を操作できてしまうため、
  // bearer トークンが無い場合は起動自体を拒否する。
  const parsedAllowOrigins = parseAllowOriginPatterns(opts.allowOrigins ?? []);
  if (parsedAllowOrigins.allowAny && !opts.token) {
    throw new Error(
      `Refusing to start with --allow-origin '*' but no bearer token ` +
        `configured. '*' admits any cross-origin browser to the API; ` +
        `without a token, any local page can drive the daemon. Set a ` +
        `token or list specific origins instead of '*'.`,
    );
  }
  if (
    parsedAllowOrigins.loopbackPortWildcards &&
    parsedAllowOrigins.loopbackPortWildcards.length > 0 &&
    !opts.token
  ) {
    throw new Error(
      `Refusing to start with a loopback port wildcard in --allow-origin ` +
        `but no bearer token configured. A port wildcard admits any page ` +
        `served from that loopback host, on any port; without a token, any ` +
        `local page can drive the daemon. Set a token or list specific ` +
        `origins instead.`,
    );
  }
  const nonLoopbackHttpOrigin = findNonLoopbackHttpOrigin(parsedAllowOrigins);
  if (nonLoopbackHttpOrigin && !opts.token) {
    throw new Error(
      `Refusing to start with --allow-origin ${JSON.stringify(
        nonLoopbackHttpOrigin,
      )} but no bearer token configured. Non-loopback HTTP(S) browser ` +
        `origins can drive the full operator API, including code execution ` +
        `as the daemon user. Set a token or use a loopback origin.`,
    );
  }
  if (deps.managedLocalWeb) {
    if (
      opts.hostname !== '127.0.0.1' ||
      !opts.requireAuth ||
      !opts.token ||
      opts.profile === 'hosted-harness'
    ) {
      throw new Error(
        'Managed local WebShell requires an authenticated loopback daemon.',
      );
    }
  }
  const managedLocalJava = deps.managedLocalWeb
    ? parseManagedLocalJavaUrl(deps.managedLocalWeb.javaUrl)
    : undefined;
  // 【補足】受け入れ制御（admission control）: ブリッジもレジストリも注入されていない
  // （= このファイルがデフォルトブリッジを自作する）場合に限り、ホスト負荷モニターと
  // 「全セッション数の上限」コントローラーを作り、新規セッション作成時の可否判定に使う。
  // 注入された場合は注入側（run-qwen-serve.ts）が同等の制御を持つ。【推測】
  const loadAdmissionMonitor =
    !deps.bridge && !injectedWorkspaceRegistry && opts.loadAdmission !== false
      ? (deps.createLoadAdmissionMonitor ?? createLoadAdmissionMonitor)()
      : undefined;
  const totalSessionAdmission =
    !deps.bridge && !injectedWorkspaceRegistry
      ? createTotalSessionAdmissionController({
          maxTotalSessions: opts.maxTotalSessions,
          getBridges: () =>
            defaultBridgeForAdmission ? [defaultBridgeForAdmission] : [],
          ...(loadAdmissionMonitor
            ? { loadAdmission: loadAdmissionMonitor }
            : {}),
        })
      : undefined;
  const defaultSessionOwnerIndex = !injectedWorkspaceRegistry
    ? createWorkspaceSessionOwnerIndex()
    : undefined;
  const acpChildArgs = acpChildExtraArgs(opts);
  const attachmentsRoots = sessionAttachmentsRoots(
    boundWorkspace,
    Storage.getRuntimeBaseDir(),
  );
  // 【補足】デフォルトブリッジが ACP 子プロセス（エージェント本体の qwen プロセス）を起動するための
  // 「チャネル」設定を作る。
  // - 追加引数や子プロセス管理（ヒープ上限・アイドル回収）があれば専用の spawn ファクトリを作る。
  // - experimentalPairedEngines が無効ならそのファクトリ（または何も指定しない）を返す。
  // - 有効なら Legacy と Managed の 2 つの実行エンジンをペアで返す（worktree のルートは
  //   プライマリランタイムの設定、無ければワークスペース設定から解決）。
  const defaultBridgeChannels = () => {
    const channelFactory =
      acpChildArgs || deps.managedChildProcesses
        ? createSpawnChannelFactory({
            processRegistry: deps.managedChildProcesses?.registry,
            childHeapPolicy: deps.managedChildProcesses?.policy,
            ...(deps.managedChildProcesses
              ? {
                  reclaimIdleChild: async (signal?: AbortSignal) => {
                    await reclaimIdleAcp?.(
                      hashDaemonWorkspace(boundWorkspace),
                      signal,
                    );
                  },
                }
              : {}),
            extraArgs: acpChildArgs,
          })
        : undefined;
    if (!opts.experimentalPairedEngines) {
      return channelFactory ? { channelFactory } : {};
    }
    return {
      executionEngines: createPairedExecutionEngines({
        legacy: channelFactory ?? defaultSpawnChannelFactory,
        runtimeBaseDir: Storage.getRuntimeBaseDir(),
        getWorktreeRoot: () => {
          const primaryRuntime =
            primaryTrustRegistry?.primaryEntry.current?.runtime;
          if (primaryRuntime) {
            return resolveRuntimeWorktreeRootSetting(primaryRuntime);
          }
          return resolveWorkspaceWorktreeRootSetting(boundWorkspace, {
            environment: daemonEnv,
            workspaceTrusted: isPrimaryWorkspaceTrusted(),
          });
        },
        managed: deps.managedExecutionEngine,
      }),
    };
  };
  // 【補足】ACP セッションブリッジ（HTTP/WS の世界と ACP 子プロセスの世界をつなぐ中核オブジェクト）を決める。
  // 優先順位: 注入レジストリのプライマリブリッジ → deps.bridge → ここで createAcpSessionBridge() を新規作成。
  // 作成に失敗した場合は、先に作った負荷モニターを dispose() してから再 throw し、リソースリークを防ぐ。
  let bridge: AcpSessionBridge;
  try {
    bridge =
      injectedWorkspaceRegistry?.primary.bridge ??
      deps.bridge ??
      createAcpSessionBridge({
        // 【補足】ワークフローモードの設定書き込みを許可するのは、セッションの所有ランタイムが
        // 信頼済みで、このデフォルトブリッジに属し、かつ現在アクティブで世代が閉じていない
        // プライマリランタイムである場合だけ（それ以外は false = 安全側）。
        isWorkflowModeWriteAllowed: (sessionId): boolean => {
          const registry = primaryTrustRegistry;
          if (!registry) return false;
          const owner = registry.resolveLiveSessionOwner(sessionId);
          const entry = registry.primaryEntry;
          return (
            owner.kind === 'found' &&
            owner.runtime.trusted &&
            owner.runtime.bridge === defaultBridgeForAdmission &&
            entry.state === 'active' &&
            entry.current?.runtime === owner.runtime &&
            !entry.current.guard.closed
          );
        },
        artifactSnapshotRuntimeBaseDir: Storage.getRuntimeBaseDir(),
        resolveWorktreeRoot: () => {
          const primaryRuntime =
            primaryTrustRegistry?.primaryEntry.current?.runtime;
          if (primaryRuntime) {
            return tryReadRuntimeWorktreeRoot(primaryRuntime)?.normalized;
          }
          const raw = resolveWorkspaceWorktreeRootSetting(boundWorkspace, {
            environment: daemonEnv,
            workspaceTrusted: isPrimaryWorkspaceTrusted(),
          });
          // 【補足】先頭が '\0' の値は server/worktree-root.ts の INVALID_WORKTREE_ROOT_SENTINEL
          // （worktree ルート設定が不正で解決できなかったことを示す番兵）なので undefined にする。
          return raw.startsWith('\0') ? undefined : raw;
        },
        sessionAttachmentsRoot: attachmentsRoots.root,
        sessionAttachmentsFallbackRoot: attachmentsRoots.fallback,
        maxSessions: opts.maxSessions,
        ...(totalSessionAdmission
          ? { freshSessionAdmission: totalSessionAdmission.admit }
          : {}),
        ...(defaultSessionOwnerIndex
          ? {
              sessionLifecycle:
                defaultSessionOwnerIndex.handleBridgeSessionLifecycle,
            }
          : {}),
        maxPendingPromptsPerSession: opts.maxPendingPromptsPerSession,
        eventRingSize: opts.eventRingSize,
        eventRingMaxBytes: opts.eventRingMaxBytes,
        compactedReplayMaxBytes: opts.compactedReplayMaxBytes,
        maxJournalEvents: opts.maxJournalEvents,
        maxJournalBytes: opts.maxJournalBytes,
        initializeTimeoutMs: opts.initializeTimeoutMs,
        sessionRestoreTimeoutMs,
        permissionResponseTimeoutMs: opts.permissionResponseTimeoutMs,
        ...(opts.restoreAskUserQuestion === true
          ? { restoreAskUserQuestion: true }
          : {}),
        ...defaultBridgeChannels(),
        boundWorkspace,
        sessionShellCommandEnabled,
        // Wire the production status provider so direct embeds / tests
        // that don't inject `deps.bridge` get daemon env + preflight cells.
        // 日本語
        // 本番のステータスプロバイダーを配線し、`deps.bridge` を注入しない直接埋め込み / テストでも
        // デーモンの環境情報と事前チェック（preflight）の項目が得られるようにする。
        statusProvider,
        delegateReadTextFileToClient: false,
        // Final ACP text writes remain delegated. Workspace writes use WFS;
        // marked same-host tool writes may use the factory's host writer.
        // Unexpected delegated reads still fail closed at the WFS boundary.
        // 日本語
        // ACP の最終的なテキスト書き込みは引き続き委譲される。ワークスペースへの書き込みは
        // WFS（WorkspaceFileSystem）を使い、印の付いた同一ホスト上のツール書き込みはファクトリの
        // ホストライターを使ってよい。想定外の委譲読み取りは WFS 境界で「閉じる側」（拒否）に失敗する。
        fileSystem: createBridgeFileSystemAdapter(fsFactory, {
          allowSameHostToolWritesOutsideWorkspace: deps.fsFactory === undefined,
        }),
        // Reverse tool channel: answer the child's `client_mcp/message`
        // ext-method by reaching the WS connection that hosts the named server.
        // 日本語
        // 逆方向ツールチャネル: 子プロセスの `client_mcp/message` 拡張メソッドに対し、
        // 指定されたサーバーをホストしている WS 接続へ到達して応答する。
        clientMcpSender: clientMcpSenderRegistry.lookup,
      });
  } catch (error) {
    loadAdmissionMonitor?.dispose();
    throw error;
  }
  if (!injectedWorkspaceRegistry && !deps.bridge) {
    defaultBridgeForAdmission = bridge;
  }
  const archiveCoordinator = new SessionArchiveCoordinator();
  const conversationRuntimeActivity =
    deps.liveConversationWorkspace ||
    injectedWorkspaceRegistry?.listAll().some(isInternalWorkspaceRuntime)
      ? new ConversationRuntimeActivityGate()
      : undefined;
  (
    app.locals as {
      sessionArchiveCoordinator?: SessionArchiveCoordinator;
    }
  ).sessionArchiveCoordinator = archiveCoordinator;
  if (conversationRuntimeActivity) {
    (
      app.locals as {
        conversationRuntimeActivity?: ConversationRuntimeActivityGate;
      }
    ).conversationRuntimeActivity = conversationRuntimeActivity;
  }

  // 【補足】セッション終了後の後片付け: そのセッションがどこからも参照されていない（孤児 orphan）なら、
  // ランタイム固有のストレージ文脈（runWithWorkspaceRuntimeStorage）の中でデーモン側の記録を削除する。
  const cleanupSession = (runtime: WorkspaceRuntime, sessionId: string) =>
    runWithWorkspaceRuntimeStorage(runtime, () =>
      deleteDaemonSessionIfOrphan({
        sessionId,
        service: createWorkspaceRuntimeSessionService(runtime),
        bridge: runtime.bridge,
        coordinator: archiveCoordinator,
      }),
    );

  // 【補足】ここから Express ミドルウェアの登録が始まる（登録順 = 実行順）。
  // 最初に、自分自身のオリジン（127.0.0.1 / localhost / [::1] / host.docker.internal とループバックの
  // バインドホストの、デーモン自身のポート）からのリクエストの Origin ヘッダーを取り除くミドルウェアを置く。
  // ブラウザは同一オリジンの POST/fetch にも Origin を付けるため、そのままだと後段の
  // ブラウザオリジン防壁に拒否されてしまう（server/self-origin.ts 参照）。
  installSelfOriginStripMiddleware(app, getPort, opts.hostname);

  // Park the factory on `app.locals` so route handlers can pick it up
  // via `req.app.locals.fsFactory` without re-threading the value
  // through every handler signature.
  // 日本語
  // ファクトリを `app.locals` に置いておき、ルートハンドラーが `req.app.locals.fsFactory` で
  // 取得できるようにする（すべてのハンドラーのシグネチャに値を通し直さずに済む）。
  (app.locals as { fsFactory?: WorkspaceFileSystemFactory }).fsFactory =
    fsFactory;
  // Surface the bound workspace on `app.locals` so file routes can
  // compute workspace-relative response paths without re-resolving.
  // 日本語
  // 結び付いたワークスペースを `app.locals` に公開し、ファイル系ルートが再解決せずに
  // ワークスペース相対のレスポンスパスを計算できるようにする。
  (app.locals as { boundWorkspace?: string }).boundWorkspace = boundWorkspace;

  const { deviceFlowRegistry, getSupportedDeviceFlowProviders } =
    setupDeviceFlowRegistry({
      app,
      bridge,
      registry: deps.deviceFlowRegistry,
      providers: deps.deviceFlowProviders,
      // Phase 4: fan device-flow events out to the primary and every trusted
      // secondary runtime bridge, so workspace-qualified ACP clients receive
      // their own flow's events. Resolved lazily: the registry is created
      // before the workspace registry exists, but by the time a flow emits,
      // `app.locals` holds the populated registry.
      // 日本語
      // Phase 4: デバイスフローのイベントを、プライマリと信頼済みのすべてのセカンダリランタイムの
      // ブリッジへ配信（fan-out）し、ワークスペース指定の ACP クライアントが自分のフローのイベントを
      // 受け取れるようにする。遅延解決する: このレジストリはワークスペースレジストリより前に作られるが、
      // フローがイベントを出す時点では `app.locals` に構築済みのレジストリが入っている。
      resolveEventBridges: () => {
        const reg = (app.locals as { workspaceRegistry?: WorkspaceRegistry })
          .workspaceRegistry;
        if (!reg) return [bridge];
        return reg
          .listAll()
          .filter((rt) => rt.trusted)
          .map((rt) => rt.bridge);
      },
    });

  const { daemonLog } = deps;

  const sendBridgeError: SendBridgeError = (res, err, ctx) =>
    sendBridgeErrorResponse(res, err, ctx, daemonLog);
  const sendPermissionVoteError = (
    res: import('express').Response,
    err: unknown,
    ctx: { route: string; sessionId?: string },
  ) => sendPermissionVoteErrorResponse(res, err, ctx, daemonLog);

  // 【補足】プライマリワークスペースの「ワークスペースサービス」（ツール/スキルの有効化、設定の永続化、
  // ステータス照会、ワークスペースコマンド実行などをまとめたファサード）を決める。
  // 注入が無ければ createDaemonWorkspaceService() で作り、永続化関数が未注入の操作は
  // 呼ばれた時点で明示的なエラーを投げる（黙って無視しない）。
  // 設定変更イベント（settings_changed / settings_reloaded）では機能フラグのキャッシュも無効化する。
  const workspace: DaemonWorkspaceService =
    injectedWorkspaceRegistry?.primary.workspaceService ??
    deps.workspace ??
    createDaemonWorkspaceService({
      boundWorkspace,
      isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
      contextFilename: deps.contextFilename ?? 'QWEN.md',
      statusProvider,
      workspaceProvidersStatusProvider: createWorkspaceProvidersStatusProvider({
        ...(primaryEffectiveEnv ? { env: primaryEffectiveEnv } : {}),
        workspaceTrusted: isPrimaryWorkspaceTrusted(),
      }),
      workspaceSkillsStatusProvider: createWorkspaceSkillsStatusProvider({
        workspaceTrusted: isPrimaryWorkspaceTrusted(),
      }),
      ...(primaryEffectiveEnv ? { skillInstallEnv: primaryEffectiveEnv } : {}),
      ...(primaryEffectiveEnv ? { voiceEnv: primaryEffectiveEnv } : {}),
      isChannelLive: () =>
        bridge.isWorkspaceControlLive?.() ?? bridge.isChannelLive(),
      persistDisabledTools:
        deps.persistDisabledTools ??
        (async () => {
          throw new Error(
            'setWorkspaceToolEnabled requires persistDisabledTools in ServeAppDeps',
          );
        }),
      persistDisabledSkills:
        deps.persistDisabledSkills ??
        (async () => {
          throw new Error(
            'setWorkspaceSkillEnabled requires persistDisabledSkills in ServeAppDeps',
          );
        }),
      persistDisabledSkillsBatch:
        deps.persistDisabledSkillsBatch ??
        (async () => {
          throw new Error(
            'setWorkspaceSkillsEnabled requires persistDisabledSkillsBatch in ServeAppDeps',
          );
        }),
      queryWorkspaceStatus: (method, idle) =>
        bridge.queryWorkspaceStatus(method, idle),
      invokeWorkspaceCommand: (method, params, invokeOpts) =>
        bridge.invokeWorkspaceCommand(method, params, invokeOpts),
      preheatAcpChild: () => bridge.preheat(),
      refreshExtensionsForAllSessions: (sessionIds) =>
        sessionIds === undefined
          ? bridge.refreshExtensionsForAllSessions()
          : bridge.refreshExtensionsForAllSessions(undefined, { sessionIds }),
      ...(deps.persistSetting ? { persistSetting: deps.persistSetting } : {}),
      ...(deps.persistSettings
        ? { persistSettings: deps.persistSettings }
        : {}),
      publishWorkspaceEvent: (event) => {
        if (
          event.type === 'settings_changed' ||
          event.type === 'settings_reloaded'
        ) {
          invalidateServeFeaturesCache();
        }
        bridge.publishWorkspaceEvent(event);
      },
    });
  // 【補足】ワークスペースレジストリ（登録済みワークスペースとそのランタイムの一覧）。注入されなければ、
  // プライマリ 1 件だけを持つ単一ワークスペースのレジストリを作る（旧来の単一ワークスペースモード）。
  const workspaceRegistry =
    injectedWorkspaceRegistry ??
    createSingleWorkspaceRegistry(
      {
        workspaceId: hashDaemonWorkspace(boundWorkspace),
        workspaceCwd: boundWorkspace,
        sessionRuntimeBaseDir: Storage.getRuntimeBaseDir(),
        primary: true,
        trusted: deps.primaryWorkspaceTrusted ?? false,
        env: primaryRuntimeEnvMetadata ?? {
          mode: 'parent-process',
          overlayKeys: [],
          effectiveEnv: daemonEnv,
        },
        bridge,
        workspaceService: workspace,
        routeFileSystemFactory: fsFactory,
        clientMcpSenderRegistry,
      },
      defaultSessionOwnerIndex
        ? {
            sessionOwnerIndex: defaultSessionOwnerIndex,
            scanUnindexedOwners: deps.bridge !== undefined,
          }
        : {},
    );
  (app.locals as { workspaceRegistry?: WorkspaceRegistry }).workspaceRegistry =
    workspaceRegistry;
  const getSessionBridges =
    deps.getSessionBridges ??
    (() => workspaceRegistry.listManaged().map((runtime) => runtime.bridge));
  // 【補足】クライアントがセッション ID を指定して新規作成する場合の受け入れ判定。
  // 生きている全ブリッジ（排出中の世代も含む）・アーカイブ処理中のもの・ディスク上の永続化データを
  // 調べ、既存 ID との衝突を防ぐ。
  const requestedSessionIdAdmission = createRequestedSessionIdAdmission({
    archiveCoordinator,
    getBridges: getSessionBridges,
    getPersistenceTargets: () =>
      workspaceRegistry.listManaged().map((runtime) => ({
        workspaceCwd: runtime.workspaceCwd,
        runtimeBaseDir: runtime.sessionRuntimeBaseDir,
      })),
    getBridgeWorkspaceId: (bridge) =>
      workspaceRegistry
        .listAllEntries()
        .find((entry) => entry.current?.runtime.bridge === bridge)?.workspaceId,
  });
  primaryTrustRegistry = workspaceRegistry;
  // 【補足】以下の primary* 系は「常に現在のプライマリ」を指す Proxy（createLiveWorkspaceDelegate）。
  // 信頼状態のホットリロード等でプライマリランタイムが差し替わっても、ルート側が保持した参照は
  // 自動的に新しい実体へ委譲される。
  const primaryRuntime = createLiveWorkspaceDelegate(
    () => workspaceRegistry.primary,
  );
  const primaryRuntimeEffectiveEnv = createLiveWorkspaceDelegate(
    () => getRuntimeEffectiveEnv(workspaceRegistry.primary.env) ?? daemonEnv,
  );
  const voiceCoordinator =
    deps.voiceCoordinator ?? new WorkspaceVoiceCoordinator();
  // 【補足】プライマリワークスペースで音声機能を使う権利（リース lease）を取得する。
  // プライマリが active でなければ（排出中など）'draining' として拒否する。
  const acquirePrimaryVoiceLease = () => {
    const entry = workspaceRegistry.primaryEntry;
    const runtime =
      entry.state === 'active' ? entry.current?.runtime : undefined;
    return runtime
      ? voiceCoordinator.acquire(runtime)
      : ({ kind: 'rejected', reason: 'draining' } as const);
  };
  const primaryBoundWorkspace = primaryRuntime.workspaceCwd;
  const primaryBridge = createLiveWorkspaceDelegate(
    () => workspaceRegistry.primary.bridge,
  );
  const primaryWorkspace = createLiveWorkspaceDelegate(
    () => workspaceRegistry.primary.workspaceService,
  );
  const primaryRouteFileSystemFactory = createLiveWorkspaceDelegate(
    () => workspaceRegistry.primary.routeFileSystemFactory,
  );
  // 【補足】Live Voice 用の設定読み込み。ワークスペース設定は読まず（skipWorkspaceSettings）、
  // ユーザー/システム設定のみを使う（ワークスペース側の設定でプロバイダー資格情報を差し替えられないようにする意図と思われる【推測】）。
  const loadLiveSettings = () =>
    loadSettings(primaryBoundWorkspace, {
      skipLoadEnvironment: true,
      skipWorkspaceSettings: true,
      workspaceTrusted: false,
    }).merged;
  const liveSettingsAtBoot = (() => {
    try {
      return loadLiveSettings();
    } catch {
      return undefined;
    }
  })();
  // The collaboration opt-in is workspace-scoped like the feature itself:
  // every surface resolves it from the same per-workspace merge a hosted
  // session sees (workspace scope wins), and the env var stays the
  // operator's process-wide override. The predicate is consulted at request
  // time, so a workspace registered or reconfigured after boot is seen
  // without a daemon restart. A daemon that joined another coordinator as an
  // Agent Host may still coordinate its own workspace when that workspace
  // opts in (plan decision 5: being a runtime is independent of the flag).
  // A settings file caught mid-edit (half-written JSON) keeps the last answer
  // read for that workspace: reading it as "off" would strand every live run
  // there within one recovery tick. The load asks the loader to report a
  // broken workspace file rather than recover it — recovery rewrites the file
  // to `{}`, which this predicate could not tell from a real opt-out, and the
  // rewrite would make the opt-out permanent. User and system scopes already
  // throw on a parse error.
  // 日本語
  // 協調（collaboration）機能のオプトインは、機能自体と同様にワークスペース単位: どの経路も、ホストされた
  // セッションが見るのと同じワークスペースごとのマージ結果（ワークスペーススコープが優先）から解決し、
  // 環境変数はオペレーターによるプロセス全体の上書きとして残る。判定はリクエスト時に参照されるので、
  // 起動後に登録・再設定されたワークスペースもデーモン再起動なしで反映される。別のコーディネーターに
  // Agent Host として参加したデーモンでも、自分のワークスペースがオプトインしていればそのワークスペースを
  // 調整してよい（計画上の決定 5: ランタイムであることはフラグと独立）。
  // 編集途中（JSON が書きかけ）の設定ファイルを読んだ場合は、そのワークスペースで最後に読めた値を保つ:
  // 「オフ」とみなすと、そこで動いている全実行が 1 回の復旧ティックで取り残されてしまうため。
  // 読み込みでは、壊れたワークスペースファイルを復旧させず報告するようローダーに依頼する — 復旧は
  // ファイルを `{}` に書き換えるが、この判定はそれを本物のオプトアウトと区別できず、しかも書き換えで
  // オプトアウトが恒久化してしまう。ユーザー/システムスコープは元々パースエラーで例外を投げる。
  const lastAgentCollaborationSetting = new Map<string, boolean>();
  const isAgentCollaborationEnabledFor = (workspaceCwd: string): boolean => {
    if (process.env['QWEN_CODE_ENABLE_AGENT_COLLABORATION'] === '1')
      return true;
    try {
      // A daemon-level probe, evaluated at boot and per request: its settings
      // diagnostics belong to no session, and writing them into whichever one
      // is ambient breaks untrusted-read log isolation.
      // 日本語
      // これはデーモンレベルの判定で、起動時とリクエストごとに評価される。その設定診断ログはどの
      // セッションにも属さず、たまたま現在の文脈にあるセッションのログに書くと、未信頼読み取りの
      // ログ分離が壊れる。そのため runWithoutDebugLogSession で包む。
      const settings = runWithoutDebugLogSession(() =>
        loadSettings(workspaceCwd, {
          preserveInvalidWorkspaceSettings: true,
        }),
      );
      const enabled = settings.merged.experimental?.agentCollaboration === true;
      lastAgentCollaborationSetting.set(workspaceCwd, enabled);
      return enabled;
    } catch {
      return lastAgentCollaborationSetting.get(workspaceCwd) ?? false;
    }
  };
  // `experimental.agentChainLimit` for session agents, read per use like the
  // opt-in above. Unreadable settings fall back to the default (unlimited).
  // 日本語
  // セッションエージェント用の `experimental.agentChainLimit`（エージェント同士の連鎖呼び出し上限）。
  // 上のオプトインと同様に使うたびに読む。読めない設定はデフォルト（無制限）にフォールバックする。
  const agentChainLimitFor = (workspaceCwd: string): number => {
    try {
      const settings = runWithoutDebugLogSession(() =>
        loadSettings(workspaceCwd, {
          preserveInvalidWorkspaceSettings: true,
        }),
      );
      return normalizeAgentChainLimit(
        settings.merged.experimental?.agentChainLimit,
      );
    } catch {
      return normalizeAgentChainLimit(undefined);
    }
  };
  // `experimental.agentTokenBudget`: tokens agents may spend in a chat
  // session between two human messages before they stop waking each other.
  // 日本語
  // `experimental.agentTokenBudget`: チャットセッションで、人間のメッセージ 2 つの間にエージェントが
  // 消費してよいトークン数。これを超えるとエージェント同士が互いを起こすのをやめる（暴走防止）。
  const agentTokenBudgetFor = (workspaceCwd: string): number => {
    try {
      const settings = runWithoutDebugLogSession(() =>
        loadSettings(workspaceCwd, {
          preserveInvalidWorkspaceSettings: true,
        }),
      );
      return normalizeAgentTokenBudget(
        settings.merged.experimental?.agentTokenBudget,
      );
    } catch {
      return normalizeAgentTokenBudget(undefined);
    }
  };
  // Whether the routes and recovery exist at all. Evaluated at call time over
  // the registry rather than snapshotted at boot.
  // 日本語
  // ルートと復旧処理がそもそも存在するか。起動時のスナップショットではなく、呼び出し時にレジストリを見て評価する。
  let agentCollaborationRoutesMounted = false;
  // Only trusted workspaces count: an untrusted one cannot use collaboration,
  // and reading its settings is itself something untrusted access must not do
  // (the loader writes debug logs).
  // 日本語
  // 数えるのは信頼済みワークスペースだけ: 未信頼のものは協調機能を使えないし、その設定を読むこと自体が
  // 未信頼アクセスでしてはならない操作である（ローダーがデバッグログを書くため）。
  const anyAgentCollaborationEnabled = () =>
    workspaceRegistry
      .listAll()
      .some(
        (runtime) =>
          runtime.trusted &&
          isAgentCollaborationEnabledFor(runtime.workspaceCwd),
      );

  // 【補足】ここから Live Voice（リアルタイム音声会話）関連の初期化。
  // 起動時の設定から有効/無効とショートカットを読み、app.locals に公開する。
  // LiveHostCoordinator はネイティブ Host / Web ページとの接続を調整し、プロバイダー資格情報が
  // 揃っているか（readiness）を問い合わせ時に判定する。
  const liveConfigAtBoot = liveSettingsAtBoot
    ? readLiveVoiceConfiguration(liveSettingsAtBoot)
    : undefined;
  let liveVoiceEnabled =
    liveVoiceSurfaceAvailable && liveConfigAtBoot?.enabled === true;
  (
    app.locals as {
      liveVoiceEnabled?: boolean;
      liveVoiceSurfaceAvailable?: boolean;
    }
  ).liveVoiceEnabled = liveVoiceEnabled;
  (
    app.locals as {
      liveVoiceEnabled?: boolean;
      liveVoiceSurfaceAvailable?: boolean;
    }
  ).liveVoiceSurfaceAvailable = liveVoiceSurfaceAvailable;
  const resolveLiveCredential = () => {
    let settings;
    try {
      settings = loadLiveSettings();
    } catch {
      throw new LiveProviderConfigError(
        'Live provider settings could not be loaded.',
      );
    }
    return resolveLiveProviderCredential(settings, { env: daemonEnv });
  };
  const liveCoordinator =
    deps.liveCoordinator ??
    new LiveHostCoordinator({
      shortcut: liveConfigAtBoot?.shortcut,
      getProviderReadiness: () => {
        try {
          resolveLiveCredential();
          return { state: 'ready' };
        } catch (error) {
          return {
            state: 'unavailable',
            blocker: 'provider_config',
            message:
              error instanceof LiveProviderConfigError &&
              error.message === 'Live Voice is disabled.'
                ? 'Live Voice is disabled in settings.'
                : 'Live provider configuration is incomplete.',
          };
        }
      },
    });
  const stableLiveDiscoveryBaseDir = path.resolve(
    deps.liveDiscoveryStableBaseDir ?? getStableLiveDiscoveryBaseDir(),
  );
  liveCoordinator.setAppshotReadiness(
    liveVoiceEnabled && deps.liveConversationWorkspace
      ? {
          state: 'checking',
          message: 'Checking the dedicated Live Appshot channel.',
        }
      : {
          state: 'unavailable',
          message: 'The Live Appshot channel is unavailable.',
        },
  );
  let standaloneSessionService: StandaloneSessionService | undefined;
  // 【補足】「会話（Conversations）ランタイム」= Live Voice や単独セッション用に、通常のワークスペースとは
  // 別に確保される専用ワークスペースのランタイム。ConversationRuntimeManager がその生成（publishRuntime）と、
  // ルートが侵害された疑いがある場合の隔離（quarantineRuntime: Live を封印して停止）を担う。
  const conversationRuntimeManager = deps.liveConversationWorkspace
    ? new ConversationRuntimeManager({
        checkLegacyOwner:
          deps.checkLegacyConversationOwner ??
          (() =>
            checkLegacyConversationRuntimeOwner({
              stableBaseDir: stableLiveDiscoveryBaseDir,
            })),
        workspace: deps.liveConversationWorkspace,
        registry: workspaceRegistry,
        publishRuntime: async (canonicalRoot, validate) => {
          const runtime = await workspaceManagementHandle.publishOwnedRuntime(
            canonicalRoot,
            'live-conversation',
            async (candidate) => {
              await validate(candidate);
              try {
                await deps.liveConversationWorkspace!.revalidate();
              } catch (error) {
                throw conversationRootCompromisedError(error);
              }
            },
          );
          invalidateServeFeaturesCache();
          return runtime;
        },
        quarantineRuntime: async (runtime) => {
          liveCoordinatorSealed = true;
          liveVoiceEnabled = false;
          (app.locals as { liveVoiceEnabled?: boolean }).liveVoiceEnabled =
            false;
          liveCoordinator.setAppshotReadiness({
            state: 'unavailable',
            message: 'The Live Appshot channel is unavailable.',
          });
          invalidateServeFeaturesCache();
          await Promise.all([
            (
              app.locals as {
                sealAndWaitLiveCoordinator?: () => Promise<void>;
              }
            ).sealAndWaitLiveCoordinator?.() ?? Promise.resolve(),
            conversationRuntimeActivity!.sealAndWait(),
            publishLiveVoiceEnabled(false),
          ]);
          await workspaceManagementHandle.quarantineOwnedRuntime(runtime);
        },
        onTerminalQuarantine: (runtime) => {
          standaloneSessionService?.freezeForTerminalQuarantine(runtime);
        },
      })
    : undefined;
  let liveBoundRuntime: WorkspaceRuntime | undefined;
  let liveBindingPromise: Promise<WorkspaceRuntime> | undefined;
  let liveRuntimeBootPromise: Promise<void> | undefined;
  let liveRuntimeBootResult: WorkspaceRuntime | undefined;
  let liveRuntimeBootWarned = false;
  let liveAppshotChannelPromise: Promise<void> | undefined;
  let liveCoordinatorSealed = false;
  // 【補足】会話ランタイムのブリッジに設定した Live 用ハンドラー（画面コンテキスト取得・タスクツール・
  // ユーザーへの発話）を外す。個別の解除に失敗しても残りは必ず解除する（continue）。
  const clearLiveRuntimeHandlers = (runtime: WorkspaceRuntime): void => {
    const handlers: Array<((handler: undefined) => void) | undefined> = [
      runtime.bridge.setLiveScreenContextCaptureHandler,
      runtime.bridge.setLiveTaskToolRequestHandler,
      runtime.bridge.setLiveSpeakToUserHandler,
    ];
    for (const clear of handlers) {
      try {
        clear?.call(runtime.bridge, undefined);
      } catch {
        continue;
      }
    }
  };
  // 【補足】会話ランタイムのブリッジに Live 用の 3 つのハンドラーを設定する。エージェント（子プロセス）が
  // Appshot（画面キャプチャ）・タスクツール・発話を要求すると、ここで登録した関数が LiveHostCoordinator /
  // LiveTaskService / LiveSessionCoordinator に処理を回す。途中で失敗したら設定済みのものを解除して再 throw。
  const bindLiveRuntimeHandlers = (runtime: WorkspaceRuntime): void => {
    if (liveCoordinatorSealed) {
      throw new Error('Live Voice is shutting down.');
    }
    const setScreenHandler = runtime.bridge.setLiveScreenContextCaptureHandler;
    const setTaskHandler = runtime.bridge.setLiveTaskToolRequestHandler;
    const setSpeakHandler = runtime.bridge.setLiveSpeakToUserHandler;
    if (!setScreenHandler) {
      throw new Error('Live conversation runtime has no Appshot channel.');
    }
    if (!setTaskHandler) {
      throw new Error('Live conversation runtime has no task-tool channel.');
    }
    if (!setSpeakHandler) {
      throw new Error('Live conversation runtime has no speech channel.');
    }
    liveBoundRuntime = runtime;
    try {
      setScreenHandler.call(runtime.bridge, ({ callerSessionId }) =>
        liveCoordinator.captureVisualContext(callerSessionId),
      );
      setTaskHandler.call(runtime.bridge, (info) =>
        liveTaskService.handle(info),
      );
      setSpeakHandler.call(runtime.bridge, ({ callerSessionId, message }) =>
        liveSessionCoordinator.speakToUser(callerSessionId, message),
      );
    } catch (error) {
      clearLiveRuntimeHandlers(runtime);
      throw error;
    }
  };
  // 【補足】会話ランタイムを確保してハンドラーを紐付ける（シングルフライト: 実行中の Promise があれば
  // それを共有し、同時呼び出しで二重生成しない）。完了・失敗後に finally で Promise をクリアするので、
  // 失敗した場合は次の呼び出しで再試行される。起動受け入れ（awaitBootAdmission）を待ってから開始する。
  const ensureLiveConversationRuntime = (): Promise<WorkspaceRuntime> => {
    if (liveCoordinatorSealed) {
      return Promise.reject(new Error('Live Voice is shutting down.'));
    }
    if (liveBindingPromise) return liveBindingPromise;
    const pending = (async (): Promise<WorkspaceRuntime> => {
      await serveAppLifecycle.awaitBootAdmission();
      if (!conversationRuntimeManager) {
        throw new Error('Live conversation runtime is unavailable.');
      }
      const runtime = await conversationRuntimeManager.ensure();
      if (liveCoordinatorSealed) {
        throw new Error('Live Voice is shutting down.');
      }
      bindLiveRuntimeHandlers(runtime);
      const notifyRuntimeReady = (
        app.locals as {
          onConversationRuntimeReady?: () => void;
        }
      ).onConversationRuntimeReady;
      if (notifyRuntimeReady) {
        void Promise.resolve()
          .then(notifyRuntimeReady)
          .catch(() => undefined);
      }
      return runtime;
    })().finally(() => {
      if (liveBindingPromise === pending) liveBindingPromise = undefined;
    });
    liveBindingPromise = pending;
    return pending;
  };
  const describeConversationBootError = (error: unknown): string => {
    // Boot errors wrap the real failure in generic ownership messages; walk
    // the cause chain so the log names the innermost root cause.
    // 日本語
    // 起動エラーは本当の失敗を一般的な「所有権」メッセージで包んでいる。cause（原因）チェーンを辿り、
    // ログに最も内側の根本原因が出るようにする（循環参照対策の seen と、最大 8 段の上限付き）。
    const messages: string[] = [];
    const seen = new Set<unknown>();
    let current: unknown = error;
    while (
      current instanceof Error &&
      !seen.has(current) &&
      messages.length < 8
    ) {
      seen.add(current);
      messages.push(current.message);
      current = current.cause;
    }
    return messages.length > 0 ? messages.join(' <- ') : String(error);
  };
  const startConversationRuntimeBoot = (): Promise<void> => {
    if (liveRuntimeBootPromise) return liveRuntimeBootPromise;
    const pending = ensureLiveConversationRuntime()
      .then((runtime) => {
        liveRuntimeBootResult = runtime;
        liveRuntimeBootWarned = false;
      })
      .catch((error) => {
        // Boot failures surface to clients only as a generic 503; log the
        // root cause once per failure episode so stalls are diagnosable.
        // 日本語
        // 起動失敗はクライアントには一般的な 503 としてしか見えない。失敗エピソードごとに 1 回だけ
        // 根本原因をログに出し、停滞を診断できるようにする（成功すると liveRuntimeBootWarned はリセット）。
        if (!liveRuntimeBootWarned) {
          liveRuntimeBootWarned = true;
          // writeStderrLineSafe must not throw even on a dead stderr; the
          // latch stays set so a lost line cannot spin per retry either.
          // 日本語
          // writeStderrLineSafe は stderr が死んでいても例外を投げてはならない。ラッチ（フラグ）は
          // 立ったままなので、出力に失敗しても再試行のたびにループすることもない。
          writeStderrLineSafe(
            `qwen serve: Conversations runtime boot failed: ${describeConversationBootError(error)}`,
          );
        }
        throw error;
      })
      .finally(() => {
        if (liveRuntimeBootPromise === pending) {
          liveRuntimeBootPromise = undefined;
        }
      });
    liveRuntimeBootPromise = pending;
    return pending;
  };
  // 【補足】Live Voice が有効なら、アプリのライフサイクル（serve-app-lifecycle.ts）に起動処理として
  // 会話ランタイムのブートを登録する。また、会話ワークスペースにスケジュールタスクが紐付いた
  // セッションがあれば、タスクを再開できるよう起動直後にランタイムを立ち上げる（失敗は stderr に記録のみ）。
  if (liveVoiceEnabled) {
    serveAppLifecycle.setBootStarter(startConversationRuntimeBoot);
  }
  if (deps.manageScheduledTaskSessions && deps.liveConversationWorkspace) {
    const readTasks =
      deps.readLiveConversationScheduledTasks ??
      (() => readCronTasks(deps.liveConversationWorkspace!.rootPath));
    void readTasks()
      .then((tasks) => {
        if (collectBoundSessionIds(tasks).length > 0) {
          return startConversationRuntimeBoot();
        }
        return undefined;
      })
      .catch((error) => {
        process.stderr.write(
          `qwen serve: failed to restore the Conversations runtime for scheduled tasks: ${
            error instanceof Error ? error.message : String(error)
          }\n`,
        );
      });
  }
  const ensureConversationRuntimeWithLifecycle = async () => {
    await serveAppLifecycle.startBoot(startConversationRuntimeBoot);
    if (!liveRuntimeBootResult) {
      throw conversationRuntimeUnavailableError();
    }
    return liveRuntimeBootResult;
  };
  // 【補足】単独セッション（standalone session: 特定ワークスペースに属さない会話）のサービスを構築する。
  // 会話ランタイム上でセッションを作成・削除し、削除ジャーナル（途中で落ちても削除を完了できるようにする記録）を持つ。
  // hasForeignSessionOwner は、同じセッション ID を他のブリッジや他ワークスペースの永続化データが
  // 既に所有していないかを確認する（ID 衝突・他者セッションの誤操作を防ぐ）。
  if (
    conversationRuntimeManager &&
    conversationRuntimeActivity &&
    deps.liveConversationWorkspace
  ) {
    const deletionJournal = new StandaloneDeletionJournal(
      path.resolve(
        deps.liveDiscoveryStableBaseDir ?? getStableLiveDiscoveryBaseDir(),
      ),
    );
    standaloneSessionService = new StandaloneSessionService({
      daemonLog,
      exportChannel,
      ensureRuntime: ensureConversationRuntimeWithLifecycle,
      assertRuntimeCurrent: (runtime) => {
        conversationRuntimeManager.assertCurrent(runtime);
      },
      quarantineRuntime: (runtime) =>
        conversationRuntimeManager.quarantine(
          runtime,
          'standalone_session_containment_failed',
        ),
      runRuntimeActivity: (_runtime, operation) =>
        conversationRuntimeActivity.run(operation),
      workspace: deps.liveConversationWorkspace,
      deletionJournal,
      lifecycle: archiveCoordinator,
      requestedSessionIdAdmission,
      hasForeignSessionOwner: async (runtime, sessionId) => {
        for (const candidate of new Set(getSessionBridges())) {
          if (candidate === runtime.bridge) continue;
          try {
            candidate.getSessionSummary(sessionId);
            return true;
          } catch (error) {
            if (error instanceof SessionNotFoundError) continue;
            throw error;
          }
        }
        for (const candidate of workspaceRegistry.listManaged()) {
          if (candidate === runtime) continue;
          if (
            await requestedSessionIdPersistenceExists(
              createWorkspaceRuntimeSessionService(candidate),
              sessionId,
            )
          ) {
            return true;
          }
        }
        return false;
      },
      invalidateSessionListCache: (runtime) =>
        invalidateWorkspaceSessionListCache({
          runtimeBaseDir: runtime.sessionRuntimeBaseDir,
          workspaceCwd: runtime.workspaceCwd,
          archiveStates: ['active', 'archived'],
        }),
    });
    (
      app.locals as {
        standaloneSessionService?: StandaloneSessionService;
      }
    ).standaloneSessionService = standaloneSessionService;
  }
  // 【補足】Live 専用の Appshot（画面キャプチャ）チャネルが使えるかを確認し、結果を LiveHostCoordinator の
  // readiness に反映する（シングルフライト。封印（sealed）後は状態を更新しない）。
  const verifyLiveAppshotChannel = (): Promise<void> => {
    if (liveAppshotChannelPromise) return liveAppshotChannelPromise;
    const pending = ensureConversationRuntimeWithLifecycle()
      .then(() => {
        if (!liveCoordinatorSealed) {
          liveCoordinator.setAppshotReadiness({ state: 'ready' });
        }
      })
      .catch(() => {
        if (!liveCoordinatorSealed) {
          liveCoordinator.setAppshotReadiness({
            state: 'unavailable',
            message: 'The dedicated Live Appshot channel is unavailable.',
          });
        }
      })
      .finally(() => {
        if (liveAppshotChannelPromise === pending) {
          liveAppshotChannelPromise = undefined;
        }
      });
    liveAppshotChannelPromise = pending;
    return pending;
  };
  const liveTaskService = new LiveTaskService({
    workspaceRegistry,
    ensureConversationRuntime: ensureConversationRuntimeWithLifecycle,
    ...(standaloneSessionService ? { standaloneSessionService } : {}),
    materializeConversationDirectory: async (sessionId) => {
      const conversationWorkspace = deps.liveConversationWorkspace;
      if (!conversationWorkspace) {
        throw new Error('Live conversation workspace is unavailable.');
      }
      return conversationWorkspace.materializeConversationDirectory(sessionId);
    },
  });
  const liveSessionCoordinator =
    deps.liveSessionCoordinator ??
    new LiveSessionCoordinator({
      host: liveCoordinator,
      ensureConversationRuntime: ensureConversationRuntimeWithLifecycle,
      workspaceRegistry,
      getProviderCredential: resolveLiveCredential,
      materializeConversationDirectory: async (sessionId) => {
        const conversationWorkspace = deps.liveConversationWorkspace;
        if (!conversationWorkspace) {
          throw new Error('Live conversation workspace is unavailable.');
        }
        return conversationWorkspace.materializeConversationDirectory(
          sessionId,
        );
      },
      discardEmptyConversationDirectory: async (sessionId) => {
        const conversationWorkspace = deps.liveConversationWorkspace;
        if (!conversationWorkspace) return false;
        return conversationWorkspace.discardEmptyConversationDirectory(
          sessionId,
        );
      },
      interruptTaskWaits: (callerSessionId) =>
        liveTaskService.interruptWait(callerSessionId),
    });
  // 【補足】LiveHostCoordinator が受け取るイベント（開始前・Host 準備完了・開始/停止・音声入力・画面フィード）を
  // LiveSessionCoordinator 等の処理に結び付ける。開始前には会話ランタイムの確保、discovery 情報の公開、
  // 自プロセスが discovery の正当な発行者であることの確認を行う。
  liveCoordinator.setHandlers({
    beforeStart: async () => {
      await ensureConversationRuntimeWithLifecycle();
      await publishLiveVoiceEnabled(true);
      await assertLiveDiscoveryPublisher(stableLiveDiscoveryBaseDir, {
        pid: process.pid,
        instanceNonce: liveCoordinator.daemonInstanceNonce,
      });
    },
    onHostReady: () => {
      if (!liveVoiceEnabled) return;
      void verifyLiveAppshotChannel();
    },
    onStart: (call) => liveSessionCoordinator.start(call),
    onStop: (call) => liveSessionCoordinator.stop(call),
    onInputAudio: (call) => liveSessionCoordinator.pushAudio(call),
    onScreenFeed: (message) => liveSessionCoordinator.handleScreenFeed(message),
  });
  const publishLiveVoiceEnabled = async (enabled: boolean): Promise<void> => {
    const updateDiscovery = (
      app.locals as {
        setLiveDiscoveryEnabled?: (enabled: boolean) => Promise<void>;
      }
    ).setLiveDiscoveryEnabled;
    if (!updateDiscovery) return;
    await updateDiscovery(enabled).catch((error) => {
      daemonLog?.warn(
        `failed to update Live Host discovery: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  };
  // 【補足】Live Voice の有効/無効を実行時に切り替える（下方で LiveSetupController の setEnabled として渡され、
  // live/live-setup-controller.ts から呼ばれる。app.locals にも公開される）。
  // 有効化: 会話ランタイムを確保 → フラグ更新 → 機能キャッシュ無効化 → discovery 公開 → Appshot 確認。
  // 無効化: 先にフラグを下げ、coordinator の停止（deactivate）に失敗したらフラグを元に戻して再 throw する
  // （状態とフラグの不整合を残さないためのロールバック）。
  const setLiveVoiceEnabled = async (enabled: boolean): Promise<void> => {
    if (enabled && !liveVoiceSurfaceAvailable) {
      throw new Error('Live Voice is available only in WebShell on macOS.');
    }
    if (enabled === liveVoiceEnabled) return;
    if (enabled) {
      await ensureConversationRuntimeWithLifecycle();
      liveVoiceEnabled = true;
      (app.locals as { liveVoiceEnabled?: boolean }).liveVoiceEnabled = true;
      liveCoordinator.setAppshotReadiness({
        state: 'checking',
        message: 'Checking the dedicated Live Appshot channel.',
      });
      invalidateServeFeaturesCache();
      await publishLiveVoiceEnabled(true);
      void verifyLiveAppshotChannel();
      return;
    }
    liveVoiceEnabled = false;
    (app.locals as { liveVoiceEnabled?: boolean }).liveVoiceEnabled = false;
    invalidateServeFeaturesCache();
    try {
      await liveCoordinator.deactivate();
    } catch (error) {
      liveVoiceEnabled = true;
      (app.locals as { liveVoiceEnabled?: boolean }).liveVoiceEnabled = true;
      invalidateServeFeaturesCache();
      throw error;
    }
    liveCoordinator.setAppshotReadiness({
      state: 'unavailable',
      message: 'The Live Appshot channel is unavailable.',
    });
    await publishLiveVoiceEnabled(false);
  };
  (
    app.locals as {
      setLiveVoiceEnabled?: (enabled: boolean) => Promise<void>;
    }
  ).setLiveVoiceEnabled = setLiveVoiceEnabled;
  (
    app.locals as {
      liveCoordinator?: LiveHostCoordinator;
      liveSessionCoordinator?: LiveSessionCoordinator;
      stopLiveCoordinator?: () => void;
      sealAndWaitLiveCoordinator?: () => Promise<void>;
    }
  ).liveCoordinator = liveCoordinator;
  (
    app.locals as {
      liveCoordinator?: LiveHostCoordinator;
      liveSessionCoordinator?: LiveSessionCoordinator;
      stopLiveCoordinator?: () => void;
      sealAndWaitLiveCoordinator?: () => Promise<void>;
    }
  ).liveSessionCoordinator = liveSessionCoordinator;
  let liveCoordinatorStopped = false;
  // 【補足】Live 関連の停止処理（冪等: 2 回目以降は何もしない）。封印フラグを立て、ハンドラーを外し、
  // コーディネーターを破棄する。sealAndWaitLiveCoordinator はさらに進行中の Promise の完了を待つ版。
  const stopLiveCoordinator = () => {
    liveCoordinatorSealed = true;
    if (liveCoordinatorStopped) return;
    liveCoordinatorStopped = true;
    if (liveBoundRuntime) clearLiveRuntimeHandlers(liveBoundRuntime);
    liveSessionCoordinator.dispose();
    liveCoordinator.dispose();
  };
  (
    app.locals as {
      stopLiveCoordinator?: () => void;
    }
  ).stopLiveCoordinator = stopLiveCoordinator;
  (
    app.locals as {
      sealAndWaitLiveCoordinator?: () => Promise<void>;
    }
  ).sealAndWaitLiveCoordinator = async () => {
    stopLiveCoordinator();
    await Promise.all([
      liveBindingPromise?.catch(() => undefined),
      liveAppshotChannelPromise?.catch(() => undefined),
    ]);
  };
  if (deps.workspaceTrustHotReloadAvailable === true) {
    (app.locals as { fsFactory?: WorkspaceFileSystemFactory }).fsFactory =
      primaryRouteFileSystemFactory;
  }
  const workspaceGitState = new WorkspaceGitState();
  (app.locals as { stopWorkspaceGitState?: () => void }).stopWorkspaceGitState =
    () => workspaceGitState.dispose();
  (
    app.locals as {
      stopWorkspaceGitStateForWorkspace?: (workspaceCwd: string) => void;
    }
  ).stopWorkspaceGitStateForWorkspace = (workspaceCwd) =>
    workspaceGitState.disposeWorkspace(workspaceCwd);
  const workspaceQualifiedAcpEnabled = acpHttpEnabledAtBoot;

  // Order matters: rejection guards (CORS / Host allowlist / bearer auth)
  // run BEFORE the JSON body parser. Otherwise an unauthenticated POST
  // gets a full 10MB `JSON.parse` before the 401 fires — a trivially
  // amplified CPU/memory cost from any wrong-token client.
  //
  // The allowlist middleware owns both halves of the policy (matched → CORS
  // headers + pass-through or 204 preflight; unmatched → 403). It is now
  // installed unconditionally: with an empty allowlist every Origin-bearing
  // request gets the same 403 envelope the `denyBrowserOriginCors` wall
  // returned, so the no-`--allow-origin` posture is unchanged, and there is
  // one middleware to reason about instead of two interchangeable ones.
  // Pattern parsing and tokenless embedded-caller restrictions run before
  // bridge construction so invalid origins reject before allocating a monitor.
  // One CORS middleware for both deployments, over a set that can change.
  // With no `--allow-origin` the behavior is byte-for-byte the
  // `denyBrowserOriginCors` wall this replaces — every Origin-bearing request
  // gets the same `Vary: Origin` + 403 body — but the set behind it can now
  // gain the LAN origin while Local Control is on and lose it again on
  // disable. Re-registering middleware at that point is not an option:
  // Express fixes middleware order when the app is built.
  //
  // 日本語
  // 順序が重要: 拒否ガード（CORS / Host 許可リスト / bearer 認証）は JSON ボディパーサーより「前に」走る。
  // そうしないと、未認証の POST でも 401 を返す前に最大 10MB の `JSON.parse` が行われ、
  // 間違ったトークンのクライアントから簡単に CPU/メモリ負荷を増幅されてしまう。
  //
  // 許可リストミドルウェアはポリシーの両面を担う（一致 → CORS ヘッダーを付けて通過、または 204 の
  // プリフライト応答。不一致 → 403）。現在は無条件に導入される: 許可リストが空なら、Origin 付きの
  // リクエストはすべて従来の `denyBrowserOriginCors` 防壁と同じ 403 エンベロープを受け取るので、
  // `--allow-origin` なしの挙動は変わらず、しかも交換可能な 2 つのミドルウェアではなく 1 つだけを
  // 考えればよい。パターン解析とトークン無し埋め込み呼び出し元への制限はブリッジ構築前に行われ、
  // 不正なオリジンはモニターを確保する前に拒否される。
  // 両方のデプロイ形態に対して 1 つの CORS ミドルウェアを、変更可能な集合の上で使う。
  // `--allow-origin` なしの挙動は、置き換え前の `denyBrowserOriginCors` 防壁とバイト単位で同一
  // （Origin 付きリクエストはすべて同じ `Vary: Origin` + 403 本文を受け取る）だが、背後の集合は
  // Local Control がオンの間だけ LAN のオリジンを加え、無効化時に再び取り除ける。その時点で
  // ミドルウェアを登録し直すことはできない: Express はアプリ構築時にミドルウェア順序が固定されるため。
  // 【補足】CredentialStore はリスナー（primary / Local Control の LAN リスナー）ごとの資格情報集合。
  // bearerAuth(credentials) が認証ミドルウェア本体、installRateLimiter は mount: false で生成だけ行い、
  // 実際の app.use は認証の後に行う（下方）。
  const originAllowlist = new MutableOriginAllowlist(parsedAllowOrigins);
  const credentials = new CredentialStore(opts.token);
  const authenticate = bearerAuth(credentials);
  const rateLimiter = installRateLimiter(app, opts, daemonLog, {
    mount: false,
    workspaceQualifiedAcpEnabled,
  });

  // Access logging and trace-id capture sit ahead of the origin wall and the
  // same-origin credential check so their 403/401 short-circuits are recorded
  // like every other reject (the pre-change chain logged them because
  // bearerAuth ran below the access log). The access log excludes the exact
  // paths GET /health and POST */heartbeat before attaching its finish
  // logger, so those liveness probes stay unlogged at any mount position
  // (HEAD /health and GET /health/ are logged like any request); wall
  // rejects on those exempt paths are likewise not logged. Capture the
  // caller trace id BEFORE authenticate / rate limiter / body parser: those
  // layers short-circuit (401/429/400) before the telemetry middleware ever
  // runs, and the access log still needs the captured id to join their log
  // lines (and 404s) with the caller's trace.
  // 日本語
  // アクセスログとトレース ID の取得は、オリジン防壁と同一オリジン資格情報チェックより前に置き、
  // それらの 403/401 の短絡応答も他の拒否と同様に記録されるようにする（変更前のチェーンでは
  // bearerAuth がアクセスログより下にあったので記録されていた）。アクセスログは終了時ロガーを付ける前に
  // GET /health と POST */heartbeat という正確なパスを除外するので、これらの死活監視プローブは
  // どのマウント位置でも記録されない（HEAD /health や GET /health/ は通常どおり記録される）。
  // 除外パスに対する防壁の拒否も同様に記録されない。呼び出し元のトレース ID は authenticate /
  // レート制限 / ボディパーサーより「前に」取得する: これらの層はテレメトリミドルウェアが動く前に
  // 短絡（401/429/400）するが、アクセスログはそのログ行（と 404）を呼び出し元のトレースと結び付ける
  // ために取得済みの ID を必要とする。
  installAccessLogMiddleware(app, daemonLog);
  app.use(daemonInboundTraceIdCaptureMiddleware);

  // The loopback Host allowlist stays ahead of the pre-auth health routes so
  // the DNS-rebinding defense covers them. On non-loopback binds only the
  // PRIMARY gate is a pass-through (the bearer gate authenticates there);
  // the Local Control listener keeps its own Host gate whatever the primary
  // bind is.
  // 日本語
  // ループバックの Host 許可リストは認証前の health ルートより前に置き、DNS リバインディング
  // （DNS rebinding）防御がそれらも守るようにする。非ループバックの bind では「プライマリ」のゲートだけが
  // 素通し（そこでは bearer ゲートが認証する）になり、Local Control のリスナーはプライマリの bind に
  // 関係なく独自の Host ゲートを保つ。
  app.use(hostAllowlist(opts.hostname, getPort));

  // 【補足】リモート（非ループバック）からの同一オリジンリクエストの扱い（server/self-origin.ts）と、
  // CORS 許可リストの判定ミドルウェアを登録する。
  installRemoteSelfOriginMiddleware(
    app,
    opts.hostname,
    opts.token ? credentials : undefined,
  );
  app.use(allowOriginCors(originAllowlist));
  // 【補足】hosted-harness プロファイルでは公開するパスを最小限（health / capabilities / session /
  // side-queries / パッケージ準備 / プール用内部 API）に絞り、それ以外は 404 にする（攻撃面の縮小）。
  if (opts.profile === 'hosted-harness') {
    const poolEnabled =
      process.env['QWEN_HOSTED_HARNESS_INSTANCE_ID'] !== undefined;
    app.use((req, res, next) => {
      if (
        req.path === '/health' ||
        req.path === '/capabilities' ||
        req.path === '/session' ||
        req.path === '/side-queries' ||
        req.path.startsWith('/side-queries/') ||
        req.path.startsWith(`${HOSTED_PACKAGE_PREPARATION_PREFIX}/`) ||
        (poolEnabled && req.path.startsWith('/internal/hosted-harness/v1/')) ||
        req.path.startsWith('/session/')
      )
        next();
      else res.sendStatus(404);
    });
  }

  // Pre-auth health sits below the origin wall so matched cross-origin health
  // probes carry CORS headers. It stays unlogged (path-exempt above), so the
  // position costs nothing in log volume.
  // 日本語
  // 認証前の health はオリジン防壁の下に置き、一致したクロスオリジンの health プローブに CORS ヘッダーが
  // 付くようにする。（上記のパス除外により）記録されないので、この位置でもログ量は増えない。
  // 【補足】exposeHealthPreAuth が true（ループバックで認証必須でない等）の場合だけここで登録し、
  // プライマリ以外のリスナー（Local Control の LAN 側）からの /health には認証を要求する。
  const healthRoutes = createHealthRoutes({
    opts,
    workspaceRegistry,
    getStreamOccupancy: getSseOccupancy,
    sseAdmissionCaps,
    getRateLimiter: () => rateLimiter,
  });
  if (healthRoutes.exposeHealthPreAuth) {
    app.use('/health', (req, res, next) => {
      if (listenerIdentityOf(req).kind !== 'primary') {
        authenticate(req, res, next);
        return;
      }
      next();
    });
    healthRoutes.register(app);
  }

  // Serve the Web Shell static assets (/ and /assets) BEFORE bearerAuth. The
  // static shell carries no secrets and a browser cannot attach an
  // Authorization header to a `<script src>` subresource or an address-bar
  // navigation, so gating it would just break the UI. The front end attaches
  // a configured bearer via getDaemonAuthHeaders; token-less trusted-loopback
  // calls use listener authority. The SPA deep-link fallback is registered
  // LATER (after all API routes, see mountWebShellSpaFallback) so API routes
  // win over the shell. Exact `/session/:id` document navigations are
  // mounted here too because a browser refresh cannot attach the bearer header
  // before the shell loads. The assets dir is resolved by the caller
  // (runQwenServe) and injected via deps.webShellDir; `--no-web` sets
  // opts.serveWebShell=false to opt out.
  // 日本語
  // Web Shell の静的アセット（/ と /assets）は bearerAuth より「前に」配信する。静的なシェルは秘密情報を
  // 含まず、ブラウザは `<script src>` のサブリソースやアドレスバーからの遷移に Authorization ヘッダーを
  // 付けられないので、ゲートすると UI が壊れるだけ。フロントエンドは設定済みの bearer を
  // getDaemonAuthHeaders で付与し、トークン無しの信頼済みループバック呼び出しはリスナーの権限を使う。
  // SPA のディープリンク用フォールバックは「後で」（全 API ルートの後、mountWebShellSpaFallback 参照）
  // 登録し、API ルートがシェルより優先されるようにする。正確な `/session/:id` へのドキュメント遷移も
  // ここでマウントする: ブラウザの再読み込みではシェルが読み込まれる前に bearer ヘッダーを付けられないため。
  // アセットのディレクトリは呼び出し元（runQwenServe）が解決して deps.webShellDir で注入する。
  // `--no-web` は opts.serveWebShell=false にしてオプトアウトする。
  const webShellDir =
    opts.serveWebShell !== false ? deps.webShellDir : undefined;
  // Extension origins (chrome-extension://…) explicitly allowed via
  // --allow-origin may frame the Web Shell so the extension can host the UI in
  // a Chrome side panel (issue #5626). All other origins still get
  // frame-ancestors 'none' + X-Frame-Options: DENY.
  // 日本語
  // --allow-origin で明示的に許可された拡張機能のオリジン（chrome-extension://…）は Web Shell を
  // iframe に埋め込める（拡張機能が Chrome のサイドパネルで UI をホストできるように。issue #5626）。
  // それ以外のオリジンには引き続き frame-ancestors 'none' + X-Frame-Options: DENY を返す
  // （クリックジャッキング対策）。
  const webShellFrameAncestors =
    opts.allowOrigins && opts.allowOrigins.length > 0
      ? [...parseAllowOriginPatterns(opts.allowOrigins).origins].filter(
          (o) =>
            o.startsWith('chrome-extension://') ||
            o.startsWith('moz-extension://'),
        )
      : [];
  if (webShellDir) {
    mountWebShellAssets(
      app,
      webShellDir,
      webShellFrameAncestors,
      opts.clientMcpOverWs === true,
      deps.managedLocalWeb !== undefined,
    );
    (app.locals as { stopMcpAppSandbox?: () => void }).stopMcpAppSandbox =
      mountMcpAppSandbox(app, (origin, req) => {
        if (originAllowlist.allows(origin)) return true;
        if (!opts.token || listenerIdentityOf(req).kind !== 'primary')
          return false;
        const scheme =
          req.socket instanceof TLSSocket && req.socket.encrypted
            ? 'https'
            : 'http';
        // Match the existing self-origin rule; forwarded headers are not authority.
        // 日本語
        // 既存の自己オリジン規則に合わせる。X-Forwarded-* などの転送ヘッダーは根拠として扱わない。
        return origin === new URL(`${scheme}://${req.headers.host}`).origin;
      });
  }

  // 【補足】チャネル webhook ルート（外部サービスからのコールバック受信）。bearer 認証より前に登録する
  // （外部サービスはデーモンのトークンを持たないため、webhook 側の署名/シークレットで検証する【推測】）。
  // 設定はバージョン番号でキャッシュし、バージョンが変わったときだけ再読み込みする。
  if (deps.enqueueChannelWebhookTask) {
    let channelWebhookConfigVersion = -1;
    let channelWebhookConfigs: Record<
      string,
      { webhooks?: ReturnType<typeof parseChannelWebhookConfig> }
    > = {};
    const refreshChannelWebhookConfigs = () => {
      const version = deps.getChannelWebhookConfigVersion?.() ?? 0;
      try {
        // A mutable manager must provide committed routing explicitly;
        // falling back to every primary-workspace webhook would keep old
        // secrets active after DELETE or a failed replacement.
        // 日本語
        // 可変なマネージャー（チャネル制御あり）はコミット済みのルーティングを明示的に提供しなければならない。
        // プライマリワークスペースの全 webhook にフォールバックすると、DELETE や置き換え失敗の後も
        // 古いシークレットが有効なまま残ってしまう（そのため制御ありの場合は空配列にする）。
        const sources =
          deps.getChannelWebhookConfigSources?.() ??
          (deps.getChannelWorkerControl
            ? []
            : (deps.channelWebhookConfigSources ?? [
                { workspaceCwd: primaryBoundWorkspace },
              ]));
        channelWebhookConfigs = loadServeChannelWebhookConfigs(sources);
        channelWebhookConfigVersion = version;
      } catch (error) {
        channelWebhookConfigs = {};
        daemonLog?.warn(
          `failed to refresh channel webhook configuration: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    };
    deps.registerChannelWebhookConfigRefresh?.(refreshChannelWebhookConfigs);
    registerChannelWebhookRoutes(app, {
      getChannelsConfig: () => {
        const version = deps.getChannelWebhookConfigVersion?.() ?? 0;
        if (channelWebhookConfigVersion !== version) {
          refreshChannelWebhookConfigs();
        }
        return channelWebhookConfigs;
      },
      safeBody,
      enqueueWebhookTask: deps.enqueueChannelWebhookTask,
      rateLimiter,
      daemonLog,
    });
  }

  let agentHostRateLimiter: RateLimiterInstance | undefined;
  // `session_send` relay for agent turns this daemon runs as a Host. Before
  // the bearer gate: the MCP child holds only a per-run token, and the route
  // answers loopback peers only. Mounted whatever the collaboration flag
  // says, like the rest of being a runtime.
  // 日本語
  // このデーモンが Host として実行するエージェントターンのための `session_send` リレー。bearer ゲートより
  // 前に置く: MCP 子プロセスは実行ごとのトークンしか持たず、ルートはループバックのピアにしか応答しない。
  // ランタイムであることの他の部分と同様に、協調フラグの値に関係なくマウントする。
  registerAgentHostRelayRoutes(app, {
    hostname: opts.hostname,
    getPort,
    tls: Boolean(opts.tlsCert && opts.tlsKey),
  });
  // The URL this daemon's own loopback-only routes are reached on, for the
  // `session_send` MCP child of an agent this daemon runs (read lazily: the
  // port is 0 until `listen()` resolves).
  // 日本語
  // このデーモン自身のループバック専用ルートに到達する URL。このデーモンが動かすエージェントの
  // `session_send` MCP 子プロセス向け（遅延評価: `listen()` が完了するまでポートは 0 のため）。
  const daemonLoopbackBaseUrl = () =>
    relayBaseUrl({
      hostname: opts.hostname,
      port: getPort(),
      tls: Boolean(opts.tlsCert && opts.tlsKey),
    });

  // 【補足】エージェント協調機能がどこかの信頼済みワークスペースで有効な場合だけ、A2A（Agent-to-Agent）
  // トランスポート・Agent Host 用ルート・セッションエージェントの session_send ルートを登録する。
  if (anyAgentCollaborationEnabled()) {
    registerA2ATransportRoutes(
      app,
      workspaceRegistry,
      rateLimiter,
      isAgentCollaborationEnabledFor,
    );
    // Host traffic (events every 250 ms per turn, heartbeats, polls) gets
    // its own budget per authenticated Host instead of the general `read`
    // tier; same opt-in as the general limiter.
    // 日本語
    // Host のトラフィック（ターンごとに 250ms 間隔のイベント、ハートビート、ポーリング）には、一般の
    // `read` 区分ではなく、認証済み Host ごとの専用予算を与える。一般のレート制限と同じくオプトイン。
    agentHostRateLimiter = rateLimiter
      ? createRateLimiter({
          tiers: {
            prompt: AGENT_HOST_RATE_LIMIT,
            mutation: AGENT_HOST_RATE_LIMIT,
            read: AGENT_HOST_RATE_LIMIT,
          },
          hostname: opts.hostname,
        })
      : undefined;
    registerAgentHostTransportRoutes(
      app,
      workspaceRegistry,
      rateLimiter,
      isAgentCollaborationEnabledFor,
      agentHostRateLimiter,
    );
    // `session_send` from a local session agent's MCP child: per-binding
    // token, loopback peers only, so it sits before the daemon bearer gate.
    // 日本語
    // ローカルのセッションエージェントの MCP 子プロセスからの `session_send`: 紐付けごとのトークンを使い、
    // ループバックのピアのみ受け付けるので、デーモンの bearer ゲートより前に置く。
    registerSessionAgentSendRoute(app, {
      workspaceRegistry,
      isAgentCollaborationEnabledFor,
      ...(rateLimiter ? { rateLimiter } : {}),
    });
  }

  // Credentials are a listener-scoped set, not one token: while Local Control
  // is on, the LAN listener accepts a revocable pairing token and rejects the
  // runtime token, and the primary listener does the reverse. With no Local
  // Control session this behaves exactly as `bearerAuth(opts.token)` did.
  // 日本語
  // 資格情報は 1 つのトークンではなく、リスナー単位の集合: Local Control がオンの間、LAN のリスナーは
  // 失効可能なペアリングトークンを受け入れてランタイムトークンを拒否し、プライマリのリスナーはその逆を行う。
  // Local Control のセッションが無ければ、以前の `bearerAuth(opts.token)` と全く同じ挙動になる。
  // 【補足】ここ（app.use(authenticate)）が認証の境界線。これより上に登録されたルートは認証不要、
  // 下に登録されたルートはすべて認証ミドルウェア（bearerAuth）を通過したリクエストだけが到達する
  // （トークン未設定の信頼済みループバックなど、トークン無しで通過できる構成もある）。
  if (webShellDir) {
    registerWebShellPairingRoutes(app, credentials, opts.hostname, rateLimiter);
  }
  app.use(authenticate);

  // Rate limiter: after auth (only count authenticated requests), except
  // webhook and pairing routes which mount their limiter before returning.
  // 日本語
  // レート制限: 認証の後に置く（認証済みリクエストだけを数える）。ただし webhook とペアリングのルートは
  // 自分で応答する前に独自にリミッターを適用する。
  if (rateLimiter) {
    app.use(rateLimiter.middleware);
  }

  if (!healthRoutes.exposeHealthPreAuth) {
    // Non-loopback OR loopback with `--require-auth`: register
    // `/health` AFTER `bearerAuth` so probes must carry the token.
    // Otherwise unauthenticated callers can ping any reachable
    // address:port to confirm a daemon exists.
    // 日本語
    // 非ループバック、または `--require-auth` 付きのループバック: `/health` を `bearerAuth` の「後に」
    // 登録し、プローブにもトークンを要求する。さもないと未認証の呼び出し元が到達可能な任意の
    // アドレス:ポートに ping してデーモンの存在を確認できてしまう。
    healthRoutes.register(app);
  }

  // 【補足】Managed Local Web（Java 側のローカル Web 管理機能との連携）用のルートはプライマリリスナー限定。
  if (deps.managedLocalWeb) {
    app.use(['/managed/boot', '/api/agent', '/v1/agents'], (req, res, next) => {
      if (listenerIdentityOf(req).kind !== 'primary') {
        res.status(403).json({ error: 'primary_listener_required' });
        return;
      }
      next();
    });
    mountManagedLocalWeb(app, deps.managedLocalWeb);
  }

  // 【補足】ここで初めて JSON ボディパーサーを入れる（認証・レート制限の後）。
  installJsonBodyParser(app);

  // Gzip JSON API responses for clients that negotiate it (#6181). Mounted
  // after authenticate + rate limiter on purpose: auth/rate-limit rejections
  // are tiny bodies from (possibly unauthenticated) callers and must not pay
  // a compression tax. Web Shell session loads stream multi-megabyte
  // transcript JSON — the wrapper compresses those while leaving SSE, static
  // assets, and attachment downloads untouched (see gzip-response.ts).
  // 日本語
  // 対応を交渉（Accept-Encoding）したクライアントには JSON API レスポンスを gzip 圧縮する（#6181）。
  // 意図的に authenticate + レート制限の後に置く: 認証/レート制限による拒否は（未認証かもしれない）
  // 呼び出し元への小さな本文であり、圧縮コストを払うべきではない。Web Shell のセッション読み込みは
  // 数 MB のトランスクリプト JSON を送るので、ラッパーはそれを圧縮し、SSE・静的アセット・添付ファイルの
  // ダウンロードはそのままにする（gzip-response.ts 参照）。
  app.use(gzipJsonResponses());

  // 【補足】hosted-harness プロファイル（外部のホスティング基盤から管理される実行形態）の場合、
  // 専用のセッションルート・パッケージ準備・サイドクエリを登録し、作業キューのポーリング
  // （startHostedHarnessWorkPoll）を開始する。最後の app.use で /capabilities と /health 以外は 404 にし、
  // 以降に登録される通常ルートへ到達させない。
  const hostedHarness =
    opts.profile === 'hosted-harness'
      ? createHostedHarnessContract(opts.hostedHarnessCapabilityDigest!)
      : undefined;
  installHostedHarnessContractMiddleware(app, hostedHarness);
  let stopHostedPackagePreparation: (() => Promise<void>) | undefined;
  let stopHostedWorkPoll: (() => Promise<void>) | undefined;
  if (hostedHarness) {
    const broker =
      opts.managedRuntimeBrokerUrl && opts.managedRuntimeBrokerToken
        ? {
            baseUrl: opts.managedRuntimeBrokerUrl,
            token: opts.managedRuntimeBrokerToken,
          }
        : undefined;
    const ordinary = registerHostedHarnessSessionRoutes(
      app,
      hostedHarness,
      primaryBoundWorkspace,
      broker,
      { sseAdmissionCaps, daemonLog, maxSessions: hostedHarnessMaxSessions() },
    );
    stopHostedPackagePreparation = registerHostedPackagePreparation(
      app,
      hostedHarness,
      ordinary,
    );
    registerHostedSideQueryRoutes(app, hostedHarness, ordinary);
    const workUrl = process.env[HOSTED_HARNESS_WORK_URL_ENV];
    const { instanceId } = hostedHarness;
    if (workUrl !== undefined && instanceId !== undefined) {
      const host = formatHostForAuthority(opts.hostname);
      const stop = startHostedHarnessWorkPoll({
        workUrl: resolveHostedHarnessWorkUrl(workUrl),
        selfUrl: () => `http://${host}:${getPort()}`,
        token: opts.token!,
        contract: { ...hostedHarness, instanceId },
        freeSlots: ordinary.freeClaimSlots,
        owns: ordinary.owns,
        stopWriterRenewal: ordinary.stopWriterRenewal,
      });
      stopHostedWorkPoll = stop;
      // A runtime app disposed without its app drain stops here.
      // 日本語
      // アプリのドレイン（排出）処理を経ずに破棄されたランタイムアプリは、ここで停止される。
      (app.locals as { stopHostedWorkPoll?: () => void }).stopHostedWorkPoll =
        () => void stop();
    }
    app.use((req, res, next) => {
      if (req.path === '/capabilities' || req.path === '/health') next();
      else res.sendStatus(404);
    });
  }

  // 【補足】POST /desktop-relay/credential: デスクトップ側リレーが ACP WebSocket（/acp または
  // /workspaces/:id/acp）に接続するための、セッション限定の一時資格情報を発行する。
  // プライマリリスナー限定。入力（sessionId、workspace セレクター）の型と長さ（最大 4096）を検証し、
  // 発行数の上限に達していれば 429。資格情報なので Cache-Control: no-store を付ける。
  if (opts.clientMcpOverWs === true) {
    app.post('/desktop-relay/credential', (req, res) => {
      if (listenerIdentityOf(req).kind !== 'primary') {
        res.status(403).json({ error: 'primary_listener_required' });
        return;
      }
      const body = req.body as unknown;
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ error: 'invalid_request' });
        return;
      }
      const { sessionId, workspace } = body as Record<string, unknown>;
      if (
        typeof sessionId !== 'string' ||
        sessionId.length === 0 ||
        sessionId.length > 4_096
      ) {
        res.status(400).json({ error: 'invalid_session_id' });
        return;
      }

      let acpPath = '/acp';
      if (workspace !== undefined) {
        if (
          workspace === null ||
          typeof workspace !== 'object' ||
          Array.isArray(workspace)
        ) {
          res.status(400).json({ error: 'invalid_workspace' });
          return;
        }
        const selector = workspace as Record<string, unknown>;
        if (
          (selector['kind'] !== 'id' && selector['kind'] !== 'cwd') ||
          typeof selector['value'] !== 'string' ||
          selector['value'].length === 0 ||
          selector['value'].length > 4_096
        ) {
          res.status(400).json({ error: 'invalid_workspace' });
          return;
        }
        acpPath = `/workspaces/${encodeURIComponent(selector['value'])}/acp`;
      }

      const credential = credentials.createDesktopRelayCredential({
        acpPath,
        sessionId,
      });
      res.setHeader('Cache-Control', 'no-store');
      if (!credential) {
        res.status(429).json({ error: 'credential_limit' });
        return;
      }
      res.json({ credential });
    });
  }

  // Mutation-route gate factory. Trusted primary loopback requests have
  // operator authority; strict routes otherwise require verified credentials.
  // 日本語
  // 変更系（mutation）ルート用のゲートを作るファクトリ。信頼済みのプライマリ・ループバックからの
  // リクエストはオペレーター権限を持つ。それ以外では、厳格なルートは検証済みの資格情報を要求する。
  // 【補足】以降の register*Routes に `mutate` として渡され、状態を変える POST/PUT/DELETE に適用される。
  const mutate = createMutationGate({
    tokenConfigured,
    requireAuth: opts.requireAuth === true,
    trustedLoopbackMode,
  });

  // 【補足】テレメトリ（トレース/メトリクス）ミドルウェア。リクエストパスから対象ワークスペースを推定する:
  // `/workspaces/:selector/...` または `/workspace/:selector/sessions|session-info` なら、セレクター
  // （ワークスペース ID または絶対パス）を登録済みランタイムに解決して cwd を返す。解決できなければ
  // undefined（属性なし）、ワークスペース指定の無いパスはプライマリとみなす。
  app.use(
    daemonTelemetryMiddleware((req) => {
      const pluralMatch = req.path.match(/^\/workspaces\/([^/]+)/);
      const singularCatalogMatch = req.path.match(
        /^\/workspace\/([^/]+)\/(?:sessions|session-info)(?:\/|$)/,
      );
      const rawSelector = pluralMatch?.[1] ?? singularCatalogMatch?.[1];
      if (rawSelector) {
        try {
          const selector = decodeURIComponent(rawSelector);
          const byId = workspaceRegistry.getByWorkspaceId(selector);
          if (byId) return byId.workspaceCwd;
          if (isPortableAbsolutePath(selector)) {
            const runtime = resolveRegisteredWorkspaceRuntimeByPathSelector(
              workspaceRegistry,
              selector,
            );
            if (runtime) return runtime.workspaceCwd;
          }
        } catch {
          return undefined;
        }
        return undefined;
      }
      return primaryBoundWorkspace;
    }, deps.recordDaemonRequest),
  );

  const buildWorkspaceCtx = createBuildWorkspaceCtx(primaryBoundWorkspace);
  registerSshWorkspaceBoundary(app, workspaceRegistry);
  // 【補足】モデルプロバイダー設定が変わった後、実行中のランタイムへ反映（reload）する。
  // 1. 書き込み先スコープ（指定が無ければ設定の所有スコープ、無ければ User）を決める。
  // 2. User スコープならプライマリ以外の全ランタイムにも反映する（ユーザー設定は全ワークスペース共通のため）。
  // 3. Promise.allSettled で並行実行し、1 つでも失敗なら 'failed'、1 つでも適用なら 'applied'、
  //    それ以外（次回セッションから反映など）は 'deferred' を返す。プライマリが例外ならそのまま再 throw。
  const syncModelProvidersRuntime = async (
    route: string,
    writeScope?: SettingScope,
  ): Promise<ServeModelProviderRuntimeSyncResult> => {
    const trusted = isPrimaryWorkspaceTrusted();
    const settings = loadSettings(primaryBoundWorkspace, {
      skipLoadEnvironment: true,
      skipWorkspaceSettings: !trusted,
      workspaceTrusted: trusted,
    });
    const scope =
      writeScope ?? getModelProvidersOwnerScope(settings) ?? SettingScope.User;
    const primaryContext = buildWorkspaceCtx(route);
    const secondaryRuntimes =
      scope === SettingScope.User
        ? workspaceRegistry.listAll().filter((runtime) => !runtime.primary)
        : [];
    const [primaryResult, ...secondaryResults] = await Promise.allSettled([
      primaryWorkspace.reloadModelProviders(primaryContext),
      ...secondaryRuntimes.map((runtime) =>
        runtime.workspaceService.reloadModelProviders({
          ...primaryContext,
          workspaceCwd: runtime.workspaceCwd,
        }),
      ),
    ]);

    if (primaryResult.status === 'rejected') throw primaryResult.reason;
    if (
      primaryResult.value.status === 'failed' ||
      secondaryResults.some(
        (result) =>
          result.status === 'rejected' || result.value.status === 'failed',
      )
    ) {
      return { status: 'failed' };
    }
    if (
      primaryResult.value.status === 'applied' ||
      secondaryResults.some(
        (result) =>
          result.status === 'fulfilled' && result.value.status === 'applied',
      )
    ) {
      return { status: 'applied' };
    }
    return { status: 'deferred' };
  };

  // 【補足】acpHandleRef は後方で mountAcpHttp() が返すハンドルを入れる「参照箱」（React の useRef 風）。
  // ルート登録時点ではまだ存在しないため、関数で遅延参照する（getAcpHandle: () => acpHandleRef.current）。
  const acpHandleRef: { current?: AcpHttpHandle } = {};
  const workspaceRememberLane = new WorkspaceRememberTaskLane(
    primaryBridge,
    primaryBoundWorkspace,
  );

  // Plan C CDP tunnel (issue #5626): process-scoped registry pairing the
  // extension `/acp` connection with the `/cdp` puppeteer endpoint. Inert until
  // both ends connect (gated by `cdpTunnelOverWs`).
  // 日本語
  // Plan C の CDP トンネル（issue #5626）: ブラウザ拡張機能の `/acp` 接続と、puppeteer 用の `/cdp`
  // エンドポイントを対にするプロセス単位のレジストリ。両端が接続するまでは何もしない
  // （`cdpTunnelOverWs` で有効化を制御）。CDP = Chrome DevTools Protocol。
  const cdpTunnelRegistry =
    opts.cdpTunnelOverWs === true ? new CdpTunnelRegistry() : undefined;

  // 【補足】ここから認証済みの REST ルート群を登録する。多くのルートは 2 種類ある:
  // - register*Routes: プライマリワークスペース向けの旧来ルート（`/workspace/...` 等）
  // - registerWorkspaceQualified*Routes: `/workspaces/:id/...` のようにワークスペースを指定するルート
  //   （マルチワークスペース対応。workspaceRegistry からランタイムを解決する）
  registerDaemonUpdateRoutes(app, {
    currentVersion: deps.qwenCodeVersion,
    runtimeToken: opts.token,
    restartForUpdate: deps.restartForUpdate,
    mutate,
  });

  registerDaemonStatusRoutes(app, {
    opts,
    boundWorkspace: primaryBoundWorkspace,
    bridge: primaryBridge,
    workspaceRegistry,
    workspace: primaryWorkspace,
    daemonLog,
    startup: deps.startup,
    qwenCodeVersion: deps.qwenCodeVersion,
    getAcpHandle: () => acpHandleRef.current,
    getRateLimiter: () => rateLimiter,
    getRestSseActive: getActiveSseCount,
    getStreamOccupancy: getSseOccupancy,
    currentServeFeatures,
    getSupportedDeviceFlowProviders,
    deviceFlowRegistry,
    sessionShellCommandEnabled,
    getChannelWorkerSnapshot: deps.getChannelWorkerSnapshot,
    getChannelWorkerSnapshots: deps.getChannelWorkerSnapshots,
    getChannelRestoreFailures: deps.getChannelRestoreFailures,
    maxChannelControlWorkspaces: deps.maxChannelControlWorkspaces,
    getPerfSnapshot: deps.getPerfSnapshot,
    getMetricsSeries: deps.getMetricsSeries,
    getTotalSessionAdmissionSnapshot:
      deps.getTotalSessionAdmissionSnapshot ?? totalSessionAdmission?.snapshot,
    getLoadAdmissionSnapshot:
      deps.getLoadAdmissionSnapshot ??
      (() =>
        loadAdmissionMonitor?.snapshot() ?? DISABLED_LOAD_ADMISSION_SNAPSHOT),
    getChildHeapPolicySnapshot: deps.managedChildProcesses
      ? () => deps.managedChildProcesses!.policy.snapshot()
      : deps.getChildHeapPolicySnapshot,
    getCommittedAcpChildCount: deps.managedChildProcesses
      ? () => deps.managedChildProcesses!.registry.committedProcessCount
      : undefined,
    childAdmissionEnforced:
      deps.managedChildProcesses?.policy.snapshot().mode === 'admit' ||
      deps.managedChildProcesses?.policy.snapshot().mode === 'enforce',
  });

  // 【補足】会話ランタイムの起動中は /capabilities の応答を起動完了（成否問わず）まで遅らせ、
  // 起動途中の不完全な機能フラグをクライアントに返さないようにする。
  if (conversationRuntimeManager) {
    app.use('/capabilities', (_req, _res, next) => {
      const boot = serveAppLifecycle.getBootPromise();
      if (!boot) {
        next();
        return;
      }
      void boot.then(
        () => next(),
        () => next(),
      );
    });
  }
  registerCapabilitiesRoutes(app, {
    hostedHarness,
    qwenCodeVersion: deps.qwenCodeVersion,
    mode: opts.mode,
    currentServeFeatures,
    boundWorkspace: primaryBoundWorkspace,
    workspaceRegistry,
    permissionPolicy: primaryBridge.permissionPolicy,
    maxRegisteredWorkspaces,
    maxChannelControlWorkspaces: deps.maxChannelControlWorkspaces,
    maxSessionsPerWorkspace: opts.maxSessions,
    maxTotalSessions: opts.maxTotalSessions,
    maxPendingPromptsPerSession: opts.maxPendingPromptsPerSession,
    sessionRestoreTimeoutMs,
    languageCodes,
    daemonEnv: daemonEnvAtBoot,
    agentCollaborationEnabledFor: (workspaceCwd) =>
      agentCollaborationRoutesMounted &&
      isAgentCollaborationEnabledFor(workspaceCwd),
  });
  registerBrandRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
  });

  if (liveVoiceSurfaceAvailable) {
    registerLiveRoutes(app, {
      coordinator: liveCoordinator,
      mutate,
      ...(deps.persistSetting
        ? {
            persistShortcut: async (shortcut: string) => {
              const assertGenerationOpen =
                capturePrimaryGenerationAssertion?.() ?? (() => {});
              await deps.persistSetting!(
                primaryBoundWorkspace,
                SettingScope.User,
                'experimental.liveVoice.shortcut',
                shortcut,
                assertGenerationOpen,
              );
            },
          }
        : {}),
    });
    const liveHostInstaller =
      deps.liveHostInstaller ??
      new LiveHostInstaller({ platform: runtimePlatform });
    const liveSetupController = new LiveSetupController({
      loadSettings: loadLiveSettings,
      coordinator: liveCoordinator,
      installer: liveHostInstaller,
      getEnabled: () => liveVoiceEnabled,
      setEnabled: setLiveVoiceEnabled,
      env: daemonEnv,
      nativeHost: liveNativeHostAvailable,
      ...(deps.persistSettings
        ? {
            persistSettings: async (writes) => {
              const assertGenerationOpen =
                capturePrimaryGenerationAssertion?.() ?? (() => {});
              await deps.persistSettings!(
                primaryBoundWorkspace,
                writes,
                assertGenerationOpen,
              );
            },
          }
        : {}),
      ...(deps.validateLiveProviderCredential
        ? {
            validateCredential: deps.validateLiveProviderCredential,
          }
        : {}),
    });
    (
      app.locals as { liveSetupController?: LiveSetupController }
    ).liveSetupController = liveSetupController;
    registerLiveSetupRoutes(app, {
      controller: liveSetupController,
      mutate,
    });
  }

  registerChannelNotifyRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    workspaceRegistry,
    mutate,
    safeBody,
    deliverChannelMessage: deps.deliverChannelMessage,
  });

  registerWorkspaceStatusRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    bridge: primaryBridge,
    workspace: primaryWorkspace,
    mutate,
    sendBridgeError,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
  });
  registerWorkspaceQualifiedStatusRoutes(app, {
    workspaceRegistry,
    mutate,
    sendBridgeError,
  });
  // 【補足】ワークスペースランタイム（ACP 子プロセス）の停止ルート。停止してよいかの判断材料として、
  // ブリッジの所有関係・子プロセスの容量・アクティビティ・スケジュールタスクの稼働状況を渡し、
  // 停止/再開時にはスケジュールタスクのキープアライブを止める/再開する（関数は app.locals 経由で後から設定される）。
  registerWorkspaceRuntimeStopRoutes(app, {
    workspaceRegistry,
    mutate,
    safeBody,
    sendBridgeError,
    available: () => runtimeStopReady && !runtimeStopsClosing,
    ownsBridge: (runtime) =>
      deps.managedChildProcesses?.ownsBridge?.(runtime.bridge) ??
      runtime.bridge === defaultBridgeForAdmission,
    getCapacity: () => ({
      committedAcpChildren:
        deps.managedChildProcesses?.registry.committedProcessCount ?? 0,
      maxConcurrentChildren:
        deps.managedChildProcesses?.policy.snapshot().maxConcurrentChildren ??
        null,
    }),
    getActivity: (runtime) =>
      deps.workspaceRuntimeRemoval && acpHandleRef.current
        ? readWorkspaceActivity(
            runtime,
            deps.workspaceRuntimeRemoval.getActivity(runtime),
            acpHandleRef.current.getWorkspaceActivity(runtime.workspaceId),
          )
        : undefined,
    scheduledWorkActive: (runtime) =>
      rehydratingWorkspaces.has(runtime) ||
      scheduledActivity.get(runtime)?.() === true,
    stopKeepalive: (runtime) => {
      (
        app.locals['stopScheduledTaskKeepaliveForWorkspace'] as
          | ((cwd: string) => void)
          | undefined
      )?.(runtime.workspaceCwd);
    },
    startKeepalive: (runtime) => {
      if (!runtimeStopsClosing)
        (
          app.locals['startScheduledTaskKeepaliveForWorkspace'] as
            | ((runtime: WorkspaceRuntime) => void)
            | undefined
        )?.(runtime);
    },
  });
  registerWorkspaceRuntimeRoutes(app, {
    workspaceRegistry,
    mutate,
    safeBody,
    sendBridgeError,
  });
  registerWorkspaceQualifiedRuntimeRoutes(app, {
    workspaceRegistry,
    mutate,
    safeBody,
    sendBridgeError,
  });
  registerWorkspaceGitRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    bridge: primaryBridge,
    gitState: workspaceGitState,
    sendBridgeError,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
  });
  registerWorkspaceQualifiedGitRoutes(app, {
    workspaceRegistry,
    gitState: workspaceGitState,
    sendBridgeError,
    daemonEnv: daemonEnvAtBoot,
  });
  registerWorkspaceLocalOpenRoutes(app, {
    workspaceRegistry,
    mutate,
  });
  registerWorkspaceGitDiffRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    sendBridgeError,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
  });
  registerWorkspaceQualifiedGitDiffRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
  });
  registerWorkspaceGitLogRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    sendBridgeError,
  });
  registerWorkspaceQualifiedGitLogRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
  });
  registerWorkspaceGitBranchRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    sendBridgeError,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
    mutate,
  });
  registerWorkspaceQualifiedGitBranchRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
    mutate,
  });
  registerWorkspaceQualifiedGitRemotesRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
    mutate,
  });
  registerWorkspaceQualifiedGitHubPrsRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
    mutate,
  });
  // The /autofix-pr watches of a registered workspace's clone (the Web
  // Shell's "PR watches" page and scheduled-task cards). Read-only.
  // 日本語
  // 登録済みワークスペースのクローンに対する /autofix-pr の監視一覧（Web Shell の「PR watches」ページと
  // スケジュールタスクのカード用）。読み取り専用。
  registerWorkspaceQualifiedAutofixPrWatchesRoutes(app, { workspaceRegistry });
  registerWorkspaceQualifiedGitWorktreeRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
    mutate,
  });
  registerSessionPrBackfillRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
    mutate,
    archiveCoordinator,
  });
  // Read-only reverse lookup (PR bindings → sessions) for channel workers
  // that deliver GitHub events into the session following a PR.
  // 日本語
  // 読み取り専用の逆引き（PR の紐付け → セッション）。PR を追跡しているセッションへ GitHub イベントを
  // 届けるチャネルワーカー向け。
  registerSessionPrBindingsRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
  });
  // Read-only authorship lookup (which comments a session posted) for the
  // bound PR comment watch, so a bound session receives every other author's
  // comments but not its own.
  // 日本語
  // 読み取り専用の投稿者照会（あるセッションがどのコメントを投稿したか）。紐付けられた PR コメント監視が、
  // 紐付きセッションに他の投稿者のコメントはすべて届け、自分自身のコメントは届けないようにするため。
  registerSessionPostedCommentsRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
  });

  // Workspace memory + agents CRUD routes.
  // 日本語
  // ワークスペースのメモリ（QWEN.md 等の記憶）とエージェント定義の CRUD ルート。
  mountMemoryImportRoutes(app, { workspaceRegistry, mutate });
  mountWorkspaceMemoryRoutes(app, {
    bridge: primaryBridge,
    boundWorkspace: primaryBoundWorkspace,
    mutate,
    parseClientId: parseClientIdHeader,
    safeBody,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
  });
  mountWorkspaceQualifiedMemoryRoutes(app, {
    workspaceRegistry,
    mutate,
    parseClientId: parseClientIdHeader,
    safeBody,
  });
  mountWorkspaceMemoryRememberRoutes(app, {
    bridge: primaryBridge,
    lane: workspaceRememberLane,
    mutate,
    parseClientId: parseClientIdHeader,
    safeBody,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
  });
  mountWorkspaceQualifiedMemoryRememberRoutes(app, {
    mutate,
    resolveRouteDeps: (req, res, { creating, kind }) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res))
        return null;
      // The primary lane is owned locally (the same instance the ACP handle
      // uses), so the qualified route stays available for the primary even when
      // ACP HTTP is disabled. Secondary lanes live inside the ACP handle; reads
      // use a non-creating lookup so a status poll never allocates a mount.
      // 日本語
      // プライマリのレーン（lane: remember タスクを直列に処理する実行列）はローカルが所有する（ACP ハンドルが
      // 使うのと同じインスタンス）ので、ACP HTTP が無効でもプライマリ向けのワークスペース指定ルートは
      // 使える。セカンダリのレーンは ACP ハンドル内にあり、読み取りは「作成しない」検索を使うので、
      // ステータスのポーリングでマウントが確保されることはない。
      const handle = acpHandleRef.current;
      const lane = runtime.primary
        ? workspaceRememberLane
        : creating
          ? handle?.ensureWorkspaceRememberLane(runtime.workspaceId)
          : handle?.getWorkspaceRememberLane(runtime.workspaceId);
      if (!lane) {
        if (!handle) {
          // ACP HTTP disabled: no secondary lane can ever exist, so report a
          // permanent failure instead of a retryable 503 + Retry-After.
          // 日本語
          // ACP HTTP が無効: セカンダリのレーンは決して存在し得ないので、再試行可能な 503 + Retry-After
          // ではなく恒久的な失敗（501）を返す。
          res.status(501).json({
            error: 'Workspace-qualified memory is not enabled on this daemon.',
            code: 'workspace_memory_unavailable',
            workspaceCwd: runtime.workspaceCwd,
            workspaceId: runtime.workspaceId,
          });
        } else if (!creating) {
          // No mount means no tasks: answer like the per-kind GET handler.
          // 日本語
          // マウントが無い = タスクも無い: 種類別の GET ハンドラーと同じ形（404）で応答する。
          res.status(404).json({
            error: `Workspace memory ${kind} task not found`,
            code: `${kind}_task_not_found`,
          });
        } else {
          // Handle present but the lane is unavailable (disposed/draining):
          // a retry may succeed.
          // 日本語
          // ハンドルはあるがレーンが使えない（破棄済み/排出中）: 再試行すれば成功する可能性がある（503）。
          sendWorkspaceRuntimeUnavailable(res, runtime);
        }
        return null;
      }
      return {
        bridge: runtime.bridge,
        lane,
        parseClientId: parseClientIdHeader,
        safeBody,
        isWorkspaceTrusted: () => runtime.trusted,
        captureGenerationAssertion: () => {
          const guard = runtime.generationGuard;
          return guard ? () => guard.assertOpen() : undefined;
        },
      };
    },
  });
  mountWorkspaceAgentsRoutes(app, {
    bridge: primaryBridge,
    boundWorkspace: primaryBoundWorkspace,
    mutate,
    parseClientId: parseClientIdHeader,
    safeBody,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
  });
  mountWorkspaceGenerationRoutes(app, {
    bridge: primaryBridge,
    mutate,
    parseClientId: parseClientIdHeader,
    safeBody,
    sseAdmissionCaps,
    daemonLog,
  });
  mountWorkspaceQualifiedAgentsRoutes(app, {
    workspaceRegistry,
    mutate,
    parseClientId: parseClientIdHeader,
    safeBody,
  });

  registerWorkspaceDiagnosticStatusRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    bridge: primaryBridge,
    workspace: primaryWorkspace,
    mutate,
    sendBridgeError,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
  });
  registerWorkspaceQualifiedDiagnosticStatusRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
  });

  registerWorkspaceExtensionRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    bridge: primaryBridge,
    workspace: primaryWorkspace,
    // The primary runtime's own resolved env, so extension telemetry consent
    // and proxy resolve per workspace instead of off the daemon's shared
    // `process.env` (same carrier `registerWorkspaceSetupGithubRoutes` uses).
    // 日本語
    // プライマリランタイム自身の解決済み環境変数を渡す。拡張機能のテレメトリ同意やプロキシ設定が、
    // デーモン共有の `process.env` ではなくワークスペースごとに解決されるようにするため
    // （`registerWorkspaceSetupGithubRoutes` と同じ渡し方）。
    env: primaryRuntimeEffectiveEnv,
    mutate,
    safeBody,
    sendBridgeError,
    workspaceRegistry,
    conversationRuntimeActivity,
    ...(primaryRuntimeTrustAuthoritative
      ? { isWorkspaceTrusted: isPrimaryWorkspaceTrusted }
      : {}),
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
    ...(deps.maxExtensionOperationHistory === undefined
      ? {}
      : { maxExtensionOperationHistory: deps.maxExtensionOperationHistory }),
  });

  // Workspace file routes (read-only + mutation).
  // 日本語
  // ワークスペースのファイル系ルート（読み取り専用 + 変更系）。
  registerWorkspaceFileReadRoutes(app, {
    parseClientId: parseClientIdHeader,
  });
  registerWorkspaceQualifiedFileReadRoutes(app, {
    parseClientId: parseClientIdHeader,
    workspaceRegistry,
  });
  registerWorkspaceFileWriteRoutes(app, {
    bridge: primaryBridge,
    mutate,
    parseClientId: parseClientIdHeader,
    safeBody,
  });
  registerWorkspaceQualifiedFileWriteRoutes(app, {
    bridge: primaryBridge,
    mutate,
    parseClientId: parseClientIdHeader,
    safeBody,
    workspaceRegistry,
  });
  // One shared four-slot gate bounds upload-body buffering across both the
  // legacy and workspace-qualified upload routes.
  // 日本語
  // 4 スロットの共有ゲート 1 つで、旧来ルートとワークスペース指定ルートの両方のアップロード本文の
  // バッファリング（同時実行数 = メモリ使用量）に上限をかける。
  const uploadGate = createUploadConcurrencyGate();
  registerWorkspaceFileUploadRoutes(app, {
    bridge: primaryBridge,
    mutate,
    parseClientId: parseClientIdHeader,
    safeBody,
    uploadGate,
    ...(primaryRuntimeTrustAuthoritative
      ? { isWorkspaceTrusted: isPrimaryWorkspaceTrusted }
      : {}),
  });
  registerWorkspaceQualifiedFileUploadRoutes(app, {
    bridge: primaryBridge,
    mutate,
    parseClientId: parseClientIdHeader,
    safeBody,
    uploadGate,
    workspaceRegistry,
  });
  registerWorkspaceSetupGithubRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    bridge: primaryBridge,
    env: primaryRuntimeEffectiveEnv,
    ...(primaryRuntimeTrustAuthoritative
      ? { isWorkspaceTrusted: isPrimaryWorkspaceTrusted }
      : {}),
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
    mutate,
    parseClientId: parseClientIdHeader,
    safeBody,
  });
  registerWorkspaceTrustRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    workspace: primaryWorkspace,
    workspaceRegistry,
    workspaceTrustHotReloadAvailable:
      deps.workspaceTrustHotReloadAvailable === true,
    ...(deps.getWorkspaceTrustPolicySnapshot
      ? {
          getWorkspaceTrustPolicySnapshot: deps.getWorkspaceTrustPolicySnapshot,
        }
      : {}),
    mutate,
    safeBody,
    parseAndValidateClientId: (req, res) =>
      parseAndValidateWorkspaceClientId(req, res, primaryBridge),
  });
  registerWorkspaceQualifiedTrustRoutes(app, {
    workspaceRegistry,
    workspaceTrustHotReloadAvailable:
      deps.workspaceTrustHotReloadAvailable === true,
    ...(deps.getWorkspaceTrustPolicySnapshot
      ? {
          getWorkspaceTrustPolicySnapshot: deps.getWorkspaceTrustPolicySnapshot,
        }
      : {}),
    mutate,
    safeBody,
  });

  // Dynamic workspace registration.
  // 日本語
  // ワークスペースの動的登録（実行中のデーモンにワークスペースを追加・削除する）。
  // 【補足】registerWorkspaceManagementRoutes はハンドル（workspaceManagementHandle）を返し、
  // 上の ConversationRuntimeManager がこれを使って会話ランタイムを公開・隔離する（const だがクロージャ内で
  // 遅延参照されるので、宣言より前のコードから使っても実行時には初期化済み）。
  const workspaceGitCloner =
    deps.createWorkspaceRuntime !== undefined && isGitAvailable()
      ? createWorkspaceGitCloner()
      : undefined;
  const workspaceManagementHandle = registerWorkspaceManagementRoutes(app, {
    maxRegisteredWorkspaces,
    workspaceRegistry,
    mutate,
    safeBody,
    createWorkspaceRuntime: deps.createWorkspaceRuntime,
    managedScratchRoot: deps.managedScratchRoot,
    workspaceGitCloner,
    validateWorkspaceRuntimeForPublication:
      deps.validateWorkspaceRuntimeForPublication,
    runWorkspaceTrustOperation: deps.runWorkspaceTrustOperation,
    workspaceRegistrationStore: deps.workspaceRegistrationStore,
    getAcpHandle: () => acpHandleRef.current,
    runtimeRemoval: deps.workspaceRuntimeRemoval,
    onWorkspaceRemoved: invalidateSkillsConfigStatus,
    ...(deps.liveConversationWorkspace
      ? { reservedWorkspaceRoots: [deps.liveConversationWorkspace.rootPath] }
      : {}),
  });
  (
    app.locals as { workspaceManagementHandle?: WorkspaceManagementHandle }
  ).workspaceManagementHandle = workspaceManagementHandle;
  (
    app.locals as {
      workspaceRuntimeRemoval?: WorkspaceRuntimeRemovalController;
    }
  ).workspaceRuntimeRemoval = deps.workspaceRuntimeRemoval;

  // 【補足】設定変更を接続中のクライアントへ通知する（settings_changed イベント）。
  // プライマリには変更元クライアント ID（originatorClientId: 自分の変更のエコーを無視するため）付きで送り、
  // ユーザースコープの変更ならプライマリ以外の全ワークスペースにも配信する。配信失敗は stderr に記録するのみ。
  const broadcastSettingsChanged = (
    key: string,
    value: unknown,
    scope: string,
    clientId: string | undefined,
  ) => {
    invalidateServeFeaturesCache();
    const event = {
      type: 'settings_changed',
      data: { key, value, scope },
    } as const;
    const publish = (
      bridge: AcpSessionBridge,
      workspace: string,
      originatorClientId?: string,
    ) => {
      try {
        bridge.publishWorkspaceEvent({
          ...event,
          ...(originatorClientId ? { originatorClientId } : {}),
        });
      } catch (err) {
        writeStderrLine(
          `qwen serve: settings_changed broadcast to workspace ${workspace} failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    };

    publish(primaryBridge, primaryBoundWorkspace, clientId);
    if (scope !== 'user') return;
    for (const runtime of workspaceRegistry.listAll()) {
      if (runtime.primary) continue;
      publish(runtime.bridge, runtime.workspaceCwd);
    }
  };

  // 【補足】設定を永続化する手段（persistSetting）が注入されている場合だけ、設定系ルート
  // （ワークスペース設定・ディレクトリ・ユーザー言語・MCP 設定）を登録する。
  if (deps.persistSetting) {
    const persistSetting = deps.persistSetting;
    registerWorkspaceSettingsRoutes(app, {
      boundWorkspace: primaryBoundWorkspace,
      isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
      captureGenerationAssertion: capturePrimaryGenerationAssertion,
      mutate,
      safeBody,
      persistSetting: async (...args) => {
        await persistSetting(...args);
      },
      syncImageModel: (scope) =>
        syncModelProvidersRuntime('POST /workspace/settings imageModel', scope),
      updateSessionWorkflow: (enabled) =>
        primaryBridge.invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow,
          { enabled },
        ),
      updateSiblingSessionWorkflows: async () => {
        for (const runtime of workspaceRegistry.listAll()) {
          if (runtime.primary) continue;
          try {
            // Each sibling re-derives its OWN post-write effective value: a
            // workspace-scope file can shadow the user write differently per
            // workspace, so the primary's value is not generally correct for
            // them.
            // 日本語
            // 各兄弟ワークスペースは書き込み後の「自分自身の」実効値を導き直す: ワークスペーススコープの
            // ファイルがユーザーの書き込みをワークスペースごとに異なる形で上書き（shadow）し得るので、
            // プライマリの値が一般には正しくないため。
            await withSessionWorkflowWriteLock(runtime.workspaceCwd, () =>
              runtime.bridge.invokeWorkspaceCommand(
                SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow,
                {
                  enabled: readEffectiveSessionWorkflow(
                    runtime.workspaceCwd,
                    runtime.trusted,
                  ),
                },
              ),
            );
          } catch (err) {
            // A draining or dead sibling must not fail the write; its
            // sessions converge on daemon restart (no production caller
            // re-triggers workspaceReload on sibling runtimes).
            // 日本語
            // 排出中や停止済みの兄弟ランタイムがあっても書き込み自体は失敗させない。そのセッションは
            // デーモン再起動時に収束する（本番の呼び出し元で兄弟ランタイムの workspaceReload を
            // 再実行するものは無い）。
            writeStderrLine(
              `qwen serve: Session Workflow push to sibling workspace ${runtime.workspaceCwd} failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }
      },
      broadcastSettingsChanged,
      parseAndValidateClientId: (req, res) =>
        parseAndValidateWorkspaceClientId(req, res, primaryBridge),
      // Listed wherever Live Voice exists. The bundled Web Shell trims its
      // setup card to what applies (`/live/setup` reports `nativeHost`), so
      // off macOS it never offers to install the native Host.
      // 日本語
      // Live Voice が存在する環境ならどこでも一覧に含める。同梱の Web Shell はセットアップカードを
      // 該当するものだけに絞る（`/live/setup` が `nativeHost` を報告する）ので、macOS 以外では
      // ネイティブ Host のインストールを勧めることはない。
      includeLiveVoice: liveVoiceSurfaceAvailable,
    });
    registerWorkspaceQualifiedSettingsRoutes(app, {
      workspaceRegistry,
      mutate,
      safeBody,
      persistSetting: async (...args) => {
        await persistSetting(...args);
      },
      persistSettings: deps.persistSettings,
      invalidateServeFeaturesCache,
    });
    // Experimental paired engines put managed sessions on a second ACP child
    // this workspace-scoped mutation cannot reach; omit the route (and the
    // capability below) rather than apply it to one engine only.
    // 日本語
    // 実験的なペアエンジンでは Managed セッションが 2 つ目の ACP 子プロセス上で動き、このワークスペース単位の
    // 変更はそこへ届かない。片方のエンジンだけに適用するより、ルート（と下のケイパビリティ）を省く。
    if (!opts.experimentalPairedEngines) {
      registerWorkspaceDirectoriesRoutes(app, {
        workspaceRegistry,
        mutate,
        sendBridgeError,
      });
    }
    // Process-global user-level language sync (issue #10234). Registered
    // under the same `persistSetting` availability gate as the workspace
    // settings routes and advertised as the conditional
    // `user_language_sync` capability.
    // 日本語
    // プロセス全体のユーザーレベル言語設定の同期（issue #10234）。ワークスペース設定ルートと同じ
    // `persistSetting` の有無で登録を制御し、条件付きケイパビリティ `user_language_sync` として公開する。
    registerUserLanguageRoutes(app, {
      boundWorkspace: primaryBoundWorkspace,
      mutate,
      safeBody,
      languageCodes,
      persistSetting: async (...args) => {
        await persistSetting(...args);
      },
      workspaceRegistry,
      parseAndValidateClientId: (req, res) =>
        parseAndValidateWorkspaceClientId(req, res, [
          primaryBridge,
          ...workspaceRegistry.list().map((runtime) => runtime.bridge),
        ]),
    });
    registerWorkspaceMcpConfigRoutes(app, {
      workspaceRegistry,
      mutate,
      safeBody,
      persistSetting: async (...args) => {
        await persistSetting(...args);
      },
      sendBridgeError,
      invalidateServeFeaturesCache,
      broadcastSettingsChanged,
    });
  }
  registerWorkspacePermissionsRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
    mutate,
    safeBody,
    workspace: primaryWorkspace,
    parseAndValidateClientId: (req, res) =>
      parseAndValidateWorkspaceClientId(req, res, primaryBridge),
  });
  registerWorkspaceQualifiedPermissionsRoutes(app, {
    workspaceRegistry,
    mutate,
    safeBody,
  });
  registerWorkspaceInputHistoryRoutes(app, {
    mutate,
    safeBody,
    boundWorkspace: primaryBoundWorkspace,
    workspaceRegistry,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
  });
  registerWorkspaceVoiceRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    mutate,
    safeBody,
    persistSetting: deps.persistSetting,
    persistSettings: deps.persistSettings,
    transcribe: deps.voiceTranscriber,
    env: primaryRuntimeEffectiveEnv,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
    acquireVoiceLease: acquirePrimaryVoiceLease,
    ...(primaryRuntimeTrustAuthoritative
      ? { isWorkspaceTrusted: isPrimaryWorkspaceTrusted }
      : {}),
    broadcastSettingsChanged,
    parseAndValidateClientId: (req, res) =>
      parseAndValidateWorkspaceClientId(req, res, primaryBridge),
  });
  registerWorkspaceQualifiedVoiceRoutes(app, {
    workspaceRegistry,
    mutate,
    safeBody,
    persistSetting: deps.persistSetting,
    persistSettings: deps.persistSettings,
    transcribe: deps.voiceTranscriber,
    acquireVoiceLease: (runtime) => voiceCoordinator.acquire(runtime),
    parseAndValidateClientId: (req, res, runtime) =>
      parseAndValidateWorkspaceClientId(req, res, runtime.bridge),
    invalidateServeFeaturesCache,
  });
  if (deps.persistSettings) {
    registerWorkspaceModelsRoutes(app, {
      boundWorkspace: primaryBoundWorkspace,
      env: primaryRuntimeEffectiveEnv,
      baseEnv: deps.modelSelectionBaseEnv ?? daemonEnvAtBoot,
      isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
      captureGenerationAssertion: capturePrimaryGenerationAssertion,
      mutate,
      safeBody,
      persistSettings: deps.persistSettings,
      updateModelContextWindow: deps.updateModelContextWindow,
      broadcastSettingsChanged,
      parseAndValidateClientId: (req, res) =>
        parseAndValidateWorkspaceClientId(req, res, primaryBridge),
      syncModelProvidersRuntime: (writeScope, method) =>
        syncModelProvidersRuntime(`${method} /workspace/models`, writeScope),
    });
  }

  if (
    deps.persistSettings &&
    opts.profile !== 'hosted-harness' &&
    !opts.experimentalPairedEngines
  ) {
    registerWorkspaceModelPreferencesRoutes(app, {
      workspaceRegistry,
      mutate,
      getEnv: (runtime) =>
        getRuntimeEffectiveEnv(runtime.env) ?? daemonEnvAtBoot,
      persistSettings: deps.persistSettings,
    });
  }

  // A2UI action inbound (the upstream half of A2UI-over-MCP): user
  // interactions from web clients are proxied to the UI MCP server's
  // standard `action` tool.
  // 日本語
  // A2UI アクションの受信（A2UI-over-MCP の上り方向）: Web クライアントでのユーザー操作を、
  // UI 用 MCP サーバーの標準 `action` ツールへ中継する。
  registerA2uiActionRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    mutate,
    safeBody,
    env: primaryRuntimeEffectiveEnv,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
    // UI-server discovery uses the daemon's workspace MCP status, which
    // includes servers registered at runtime.
    // 日本語
    // UI サーバーの検出にはデーモンのワークスペース MCP ステータスを使う（実行時に登録されたサーバーも含むため）。
    getMcpServers: async () => {
      const ctx = buildWorkspaceCtx('POST /session/:id/a2ui-action');
      const status = await primaryWorkspace.getWorkspaceMcpStatus(ctx);
      return (status.servers ?? []) as Array<{
        name: string;
        mcpStatus?: string;
        config?: Record<string, unknown>;
      }>;
    },
  });

  registerWorkspaceSubscriptionRoutes(app, {
    workspaceRegistry,
    qwenCodeVersion: deps.qwenCodeVersion,
    mutate,
    persistSettings: deps.persistSettings,
    syncModelProvidersRuntime,
    sendBridgeError,
  });
  // 【補足】サブスクリプション認証ルート。サインアウト（revoke）時のコールバックでは、世代が開いている
  // 全ランタイムのモデルプロバイダーを再読み込みし、1 つでも適用できなければエラーにする。
  // 戻り値の停止関数は app.locals に置き、デーモン終了時に呼ばれる。
  const stopSubscriptionAuth = registerSubscriptionAuthRoutes(
    app,
    mutate,
    async () => {
      let failed = false;
      for (const runtime of workspaceRegistry.listAll()) {
        if (runtime.generationGuard?.closed) continue;
        try {
          runtime.generationGuard?.assertOpen();
          const result = await runtime.workspaceService.reloadModelProviders(
            createBuildWorkspaceCtx(runtime.workspaceCwd)(
              'POST /auth/subscription/revoke',
            ),
            { subscriptionSignedOut: true },
          );
          if (result.status !== 'applied') failed = true;
        } catch {
          failed = true;
        }
      }
      if (failed)
        throw new Error('Unable to restore model connections after sign-out.');
    },
  );
  app.locals['stopSubscriptionAuth'] = stopSubscriptionAuth;

  const stopWeixinAuth = registerWeixinAuthRoutes(app, mutate);
  app.locals['stopWeixinAuth'] = stopWeixinAuth;

  registerWorkspaceAuthRoutes(app, {
    mutate,
    deviceFlowRegistry,
    getSupportedDeviceFlowProviders,
    sendBridgeError,
    boundWorkspace: primaryBoundWorkspace,
    allowPrivateAuthBaseUrl: opts.allowPrivateAuthBaseUrl === true,
    installAuthProvider: deps.installAuthProvider,
    syncModelProvidersRuntime: () =>
      syncModelProvidersRuntime('POST /workspace/auth/provider'),
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
  });

  const virtualSubagentSessions = new VirtualSubagentSessions();
  const liveConversationWorkspaceForRoutes = deps.liveConversationWorkspace;

  registerSessionCatalogRoutes(app, workspaceRegistry);
  // 【補足】セッション系ルート（POST /session、/session/:id/prompt、SSE イベント購読など、エージェントとの
  // 対話の中核）を登録する。戻り値の resolveSubagentSessionRuntime は、サブエージェントの仮想セッションが
  // どのランタイムに属するかを解決する関数で、後段の registerSseEventsRoutes() に渡される。
  const { resolveSubagentSessionRuntime } = registerSessionRoutes(app, {
    sessionArtifactsPersistenceAvailable:
      deps.sessionArtifactsPersistenceAvailable !== false,
    boundWorkspace: primaryBoundWorkspace,
    bridge: primaryBridge,
    workspaceRegistry,
    archiveCoordinator,
    requestedSessionIdAdmission,
    exportChannel,
    // Late-bound: the refresh timer is started before this app exists, so the
    // serve root installs the hook on locals and it is read per restore.
    // 日本語
    // 遅延バインド: 更新タイマーはこのアプリより前に開始されるので、serve のルート（run-qwen-serve.ts）が
    // フックを locals に設定し、復元のたびにそれを読む。
    onSessionRestored: ({ workspaceCwd, sessionId }) => {
      (
        app.locals as {
          prWatchDrainNow?: (cwd: string, sessionId?: string) => void;
        }
      ).prWatchDrainNow?.(workspaceCwd, sessionId);
    },
    mutate,
    sendBridgeError,
    getLoadAdmissionSnapshot:
      deps.getLoadAdmissionSnapshot ??
      (() =>
        loadAdmissionMonitor?.snapshot() ?? DISABLED_LOAD_ADMISSION_SNAPSHOT),
    daemonLog,
    sseAdmissionCaps,
    channelDeliveryAuthorizations: deps.channelDeliveryAuthorizations,
    promptDeadlineMs: opts.promptDeadlineMs,
    sessionShellCommandEnabled,
    languageCodes,
    virtualSubagentSessions,
    conversationRuntimeActivity,
    ...(standaloneSessionService ? { standaloneSessionService } : {}),
    isLiveSessionActive: (sessionId: string) =>
      liveCoordinator.isActiveSession(sessionId),
    ...(liveConversationWorkspaceForRoutes
      ? {
          ensureConversationRuntime: ensureConversationRuntimeWithLifecycle,
          liveConversationRootPath: liveConversationWorkspaceForRoutes.rootPath,
          materializeLiveConversationDirectory: (sessionId: string) =>
            liveConversationWorkspaceForRoutes.materializeConversationDirectory(
              sessionId,
            ),
        }
      : {}),
  });
  // The PR watch's in-process wake shares this instance with the routes: a
  // second tracker would not see these reservations and could restore over one.
  // 日本語
  // PR 監視によるプロセス内の起床（wake）処理はこのインスタンスをルートと共有する: 別のトラッカーを
  // 作ると、ここでの予約（reservation）が見えず、予約済みのセッションに重ねて復元してしまう恐れがある。
  (
    app.locals as {
      requestedSessionIdAdmission?: RequestedSessionIdAdmission;
    }
  ).requestedSessionIdAdmission = requestedSessionIdAdmission;
  // Same reason: a live-conversation restore throws without this, so the wake
  // would report every session in such a workspace unavailable.
  // 日本語
  // 同じ理由: これが無いと会話（live-conversation）セッションの復元が例外を投げ、起床処理は
  // そのワークスペースの全セッションを利用不可と報告してしまう。
  if (liveConversationWorkspaceForRoutes) {
    (
      app.locals as {
        materializeLiveConversationDirectory?: (
          sessionId: string,
        ) => Promise<string>;
      }
    ).materializeLiveConversationDirectory = (sessionId: string) =>
      liveConversationWorkspaceForRoutes.materializeConversationDirectory(
        sessionId,
      );
  }

  if (standaloneSessionService) {
    registerStandaloneSessionRoutes(app, {
      service: standaloneSessionService,
      mutate,
      sendBridgeError,
      isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    });
    standaloneSessionsAvailable = true;
  }

  registerWorkspaceMcpControlRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    bridge: primaryBridge,
    workspace: primaryWorkspace,
    mutate,
    safeBody,
    sendBridgeError,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
    parseAndValidateClientId: (req, res) =>
      parseAndValidateWorkspaceClientId(req, res, primaryBridge),
  });
  registerWorkspaceQualifiedMcpControlRoutes(app, {
    workspaceRegistry,
    mutate,
    safeBody,
    sendBridgeError,
  });
  registerWorkspaceRuntimeMcpRoutes(app, {
    workspaceRegistry,
    mutate,
    safeBody,
    sendBridgeError,
  });
  // 【補足】チャネルワーカーの制御状態を取得する関数。新しい API（getChannelWorkerControl）が無ければ、
  // 旧来のスナップショット API から互換の制御状態（selection: null、transition: 'idle'）を合成する。
  // 制御手段（reload または set+stop）がある場合だけチャネル制御ルートを登録する。
  const channelWorkerControl =
    deps.getChannelWorkerControl ??
    (deps.getChannelWorkerSnapshot
      ? () => {
          const workers = deps.getChannelWorkerSnapshots?.() ?? [];
          const primary = deps.getChannelWorkerSnapshot!();
          return {
            enabled:
              workers.length > 0
                ? workers.some((worker) => worker.enabled)
                : primary.enabled,
            selection: null,
            transition: 'idle' as const,
            workers,
          };
        }
      : undefined);
  if (
    channelWorkerControl &&
    (deps.reloadChannelWorker ||
      (deps.setChannelWorkerSelection && deps.stopChannelWorker))
  ) {
    registerWorkspaceChannelControlRoutes(app, {
      getChannelWorkerControl: channelWorkerControl,
      ...(deps.isChannelControlDraining
        ? { isDaemonDraining: deps.isChannelControlDraining }
        : {}),
      ...(deps.isChannelControlInitializing
        ? { isManagerInitializing: deps.isChannelControlInitializing }
        : {}),
      ...(deps.setChannelWorkerSelection
        ? { setChannelWorkerSelection: deps.setChannelWorkerSelection }
        : {}),
      ...(deps.stopChannelWorker
        ? { stopChannelWorker: deps.stopChannelWorker }
        : {}),
      ...(deps.reloadChannelWorker
        ? { reloadChannelWorker: deps.reloadChannelWorker }
        : {}),
      mutate,
      safeBody,
      sendBridgeError,
      parseAndValidateClientId: (req, res) =>
        parseAndValidateWorkspaceClientId(req, res, primaryBridge),
    });
  }
  if (deps.channelManagementService) {
    registerWorkspaceChannelManagementRoutes(app, {
      primaryRuntime,
      workspaceRegistry,
      resolveService: deps.channelManagementService,
      mutate,
      safeBody,
      parseAndValidateClientId: (req, res, runtime) =>
        parseAndValidateWorkspaceClientId(req, res, runtime.bridge),
      daemonEnv: daemonEnvAtBoot,
      conversationRuntimeActivity,
    });
  }
  registerWorkspaceChannelObservedContactRoutes(app, {
    primaryWorkspace: primaryBoundWorkspace,
    workspaceRegistry,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
    conversationRuntimeActivity,
  });
  registerWorkspaceLifecycleRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    workspace: primaryWorkspace,
    mutate,
    safeBody,
    sendBridgeError,
    invalidateServeFeaturesCache,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
    parseAndValidateClientId: (req, res) =>
      parseAndValidateWorkspaceClientId(req, res, primaryBridge),
  });
  registerWorkspaceQualifiedLifecycleRoutes(app, {
    workspaceRegistry,
    mutate,
    safeBody,
    sendBridgeError,
    invalidateServeFeaturesCache,
  });
  registerWorkspaceToolsRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    workspace: primaryWorkspace,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
    mutate,
    safeBody,
    sendBridgeError,
    parseAndValidateClientId: (req, res) =>
      parseAndValidateWorkspaceClientId(req, res, primaryBridge),
  });
  registerWorkspaceQualifiedToolsRoutes(app, {
    workspaceRegistry,
    mutate,
    safeBody,
    sendBridgeError,
  });
  // 【補足】スキル系ルート。スキルのインストールでは GitHub からの取得に使うトークンを
  // プライマリランタイムの環境 → デーモン起動時の環境の順に GH_TOKEN / GITHUB_TOKEN から探す。
  // archiveInstalls はアーカイブ形式インストールの試行状態を、旧来ルートとワークスペース指定ルートで共有する。
  const archiveInstalls = new SkillInstallAttemptStore();
  registerWorkspaceSkillsRoutes(app, {
    archiveInstalls,
    getWorkspaceTrustPolicySnapshot: deps.getWorkspaceTrustPolicySnapshot,
    workspaceRuntime: primaryRuntime,
    workspaceRegistry,
    mutate,
    safeBody,
    sendBridgeError,
    getSkillsConfigStatus,
    invalidateSkillsConfigStatus,
    ...(deps.persistUserSkillsActivation
      ? {
          persistUserSkillsActivation: (skillNames, activation) =>
            deps.persistUserSkillsActivation!(
              primaryBoundWorkspace,
              skillNames,
              activation,
              capturePrimaryGenerationAssertion(),
            ),
        }
      : {}),
    installSkillConfig: (workspaceCwd, request, options) =>
      installWorkspaceSkill(
        workspaceCwd,
        request,
        primaryEffectiveEnv?.['GH_TOKEN'] ??
          primaryEffectiveEnv?.['GITHUB_TOKEN'] ??
          daemonEnvAtBoot['GH_TOKEN'] ??
          daemonEnvAtBoot['GITHUB_TOKEN'],
        capturePrimaryGenerationAssertion(),
        options,
      ),
    deleteSkillConfig: (workspaceCwd, scope, skillName, installedPath) =>
      deleteWorkspaceSkill(
        workspaceCwd,
        scope,
        skillName,
        installedPath,
        capturePrimaryGenerationAssertion(),
      ),
    parseAndValidateClientId: (req, res) =>
      parseAndValidateWorkspaceClientId(req, res, primaryBridge),
  });
  registerWorkspaceQualifiedSkillsRoutes(app, {
    archiveInstalls,
    getWorkspaceTrustPolicySnapshot: deps.getWorkspaceTrustPolicySnapshot,
    getSkillsSnapshot: (workspaceCwd) =>
      trustedSkillsConfigStatus.snapshot(workspaceCwd),
    workspaceRegistry,
    mutate,
    safeBody,
    sendBridgeError,
    getSkillsConfigStatus,
    invalidateSkillsConfigStatus,
  });

  // Durable scheduled-tasks CRUD (the Web Shell "Scheduled tasks" page).
  // Reads/writes the per-project cron file only; firing stays with the
  // session-side scheduler. Non-strict mutate: creating a scheduled prompt
  // is the same capability class as POST /session/:id/prompt.
  //
  // The bridge is passed ONLY when resident task-session management is enabled.
  // Binding a task to a dedicated session is only safe when something keeps that
  // session resident and reloads it after a restart (the keepalive + rehydration
  // below); without it, a bound task would fire only inside a session nothing
  // revives and silently go dormant. So embedders that leave the manager off
  // get UNBOUND tasks (shared-owner firing) instead.
  // 日本語
  // 永続的なスケジュールタスクの CRUD（Web Shell の「Scheduled tasks」ページ）。プロジェクトごとの cron
  // ファイルを読み書きするだけで、実際の発火はセッション側のスケジューラーが担う。mutate は非厳格:
  // 予約プロンプトの作成は POST /session/:id/prompt と同じ権限クラスであるため。
  //
  // ブリッジは常駐タスクセッション管理が有効な場合に「のみ」渡す。タスクを専用セッションに紐付けるのは、
  // そのセッションを常駐させ再起動後に再読み込みする仕組み（下のキープアライブ + 再水和）がある場合に
  // 限り安全。それが無いと、紐付きタスクは誰も復活させないセッションの中でしか発火せず、黙って休眠して
  // しまう。そのため管理機能をオフにした埋め込みでは、代わりに「紐付けなし」のタスク（共有所有者による発火）になる。
  registerScheduledTasksRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    mutate,
    safeBody,
    bridge: deps.manageScheduledTaskSessions ? primaryBridge : undefined,
    getRuntime: () =>
      workspaceRegistry.primaryEntry.state === 'active'
        ? workspaceRegistry.primaryEntry.current?.runtime
        : undefined,
    cleanupSession,
    workspaceRegistry,
    channelDeliveryAuthorizations: deps.channelDeliveryAuthorizations,
  });

  // Workspace-wide active-goal listing (the Web Shell "Goals" page). Read-only
  // GET like /daemon/status: it fans out to the live sessions and reports what
  // their in-memory goal stores hold.
  // 日本語
  // ワークスペース全体のアクティブなゴール一覧（Web Shell の「Goals」ページ）。/daemon/status と同様の
  // 読み取り専用 GET: 生きているセッションへ問い合わせを広げ、各セッションのメモリ上のゴールストアの内容を報告する。
  registerGoalsRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    bridge: primaryBridge,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
  });
  // The qualified listing lets a multi-workspace Web Shell aggregate every
  // registered project's goals, not just the primary's.
  // 日本語
  // ワークスペース指定版の一覧により、マルチワークスペースの Web Shell はプライマリだけでなく
  // 登録済み全プロジェクトのゴールを集約できる。
  registerWorkspaceQualifiedGoalsRoutes(app, {
    workspaceRegistry,
    conversationRuntimeActivity,
  });

  // The primary workspace's /autofix-pr watches, read from the clone's files
  // (as `qwen autofix-pr status` lists them). Read-only.
  // 日本語
  // プライマリワークスペースの /autofix-pr 監視一覧。クローン内のファイルから読む
  // （`qwen autofix-pr status` が列挙するのと同じ）。読み取り専用。
  registerAutofixPrWatchesRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
  });

  // Being joined as a runtime (`hosts/service`, `hosts/connect`) needs only
  // the bearer gate, a trusted workspace and the mutation gate — not the
  // collaboration opt-in, so a running daemon can join without a restart.
  // 日本語
  // ランタイムとして参加される（`hosts/service`, `hosts/connect`）には、bearer ゲート・信頼済み
  // ワークスペース・変更ゲートだけが必要で、協調機能のオプトインは不要。そのため稼働中のデーモンが
  // 再起動なしに参加できる。
  registerAgentHostRuntimeRoutes(
    app,
    '/workspaces/:workspace/agent',
    (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) {
        return undefined;
      }
      return runtime;
    },
    () => mutate(),
  );

  // Reconnect, in the background, every saved Host connection (`qwen agents
  // join`, `hosts/connect`) of every trusted workspace, including ones
  // registered or trusted after boot. The real daemon only, like
  // scheduled-task residency below: tests and embeds that call
  // createServeApp must not dial out on the strength of ~/.qwen.
  // 日本語
  // 信頼済みの全ワークスペース（起動後に登録・信頼されたものも含む）について、保存済みの Host 接続
  // （`qwen agents join`, `hosts/connect`）をバックグラウンドで再接続する。下のスケジュールタスク常駐と同様に
  // 本番デーモンのみ: createServeApp を呼ぶテストや埋め込みが ~/.qwen の内容を根拠に外部へ接続してはならない。
  // 【補足】AbortController で停止可能にし（app.locals.stopAgentHostRestore）、モジュールは動的 import で
  // 必要時にだけ読み込む。世代が閉じた/未信頼のランタイムには再接続しない。
  if (deps.manageScheduledTaskSessions) {
    const agentHostRestore = new AbortController();
    (app.locals as { stopAgentHostRestore?: () => void }).stopAgentHostRestore =
      () => agentHostRestore.abort();
    void import('./agent-host-connections.js')
      .then(({ restoreAgentHostConnections }) =>
        restoreAgentHostConnections({
          signal: agentHostRestore.signal,
          runtimeFor: (workspaceCwd) => {
            const runtime = workspaceRegistry.getByWorkspaceCwd(workspaceCwd);
            if (!runtime?.generationGuard || runtime.generationGuard.closed) {
              return undefined;
            }
            const trusted = runtime.primary
              ? isPrimaryWorkspaceTrusted()
              : runtime.trusted;
            return trusted ? runtime : undefined;
          },
        }),
      )
      .catch((error: unknown) =>
        writeStderrLine(
          `qwen serve: could not restore Agent Host connections: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
  }

  // Gated on the opt-in, and gated by *not registering* rather than by
  // refusing inside the handlers. Skipping the call leaves the routes 404,
  // which is also what the absent `agent_collaboration_v1` capability tells
  // clients.
  // 日本語
  // オプトインで制御し、しかもハンドラー内で拒否するのではなく「登録しない」ことで制御する。呼び出しを
  // 省けばルートは 404 になり、それは `agent_collaboration_v1` ケイパビリティが無いことがクライアントに
  // 伝える内容とも一致する。
  if (anyAgentCollaborationEnabled()) {
    registerWorkspaceAgentRoutes(app, {
      workspaceRegistry,
      mutate,
      isAgentCollaborationEnabledFor,
    });
    // Session multi-agent: agents answering @-mentions in a chat session.
    // 日本語
    // セッション内マルチエージェント: チャットセッションで @メンションに応答するエージェント。
    registerSessionAgentRoutes(app, {
      workspaceRegistry,
      mutate,
      isAgentCollaborationEnabledFor,
      agentChainLimitFor,
      agentTokenBudgetFor,
      daemonLoopbackBaseUrl,
      standaloneSessionService: () => standaloneSessionService,
      sseAdmissionCaps,
      daemonLog,
    });
    // Squads: a leader agent that coordinates member agents in a session.
    // 日本語
    // スクワッド（Squads）: セッション内でリーダーエージェントがメンバーエージェントを取りまとめる。
    registerSessionAgentSquadRoutes(app, {
      workspaceRegistry,
      mutate,
      isAgentCollaborationEnabledFor,
    });
    agentCollaborationRoutesMounted = true;
  }

  // The same CRUD surface, workspace-qualified, so a multi-workspace Web Shell
  // manages every registered project's schedule against that project's own cron
  // file (and its own session bridge) rather than always the primary's. Each
  // request resolves + trust-checks `:workspace` before any read/write.
  // 日本語
  // 同じ CRUD 機能のワークスペース指定版。マルチワークスペースの Web Shell が、常にプライマリのものではなく、
  // 登録済み各プロジェクト自身の cron ファイル（と自身のセッションブリッジ）に対してスケジュールを管理できる。
  // 各リクエストは読み書きの前に `:workspace` を解決し、信頼チェックを行う。
  registerWorkspaceQualifiedScheduledTasksRoutes(app, {
    workspaceRegistry,
    mutate,
    safeBody,
    manageScheduledTaskSessions: deps.manageScheduledTaskSessions === true,
    channelDeliveryAuthorizations: deps.channelDeliveryAuthorizations,
    cleanupSession,
    conversationRuntimeActivity,
  });

  // Read-only token-usage dashboard (Daemon Status "统计" tab). Aggregate local
  // usage only; open GET like /daemon/status, with its own short TTL cache.
  // 日本語
  // 読み取り専用のトークン使用量ダッシュボード（Daemon Status の「统计（統計）」タブ）。ローカルの使用量のみを
  // 集計する。/daemon/status と同様の GET で、独自の短い TTL キャッシュを持つ。
  registerUsageStatsRoutes(app, {
    getLedgerRuntimeBaseDirs: () => [
      ...workspaceRegistry
        .listManaged()
        .filter((runtime) => runtime.trusted)
        .map((runtime) => runtime.sessionRuntimeBaseDir),
      // This is the default CLI's shared ledger, not whichever runtime root
      // happens to be ambient in this daemon process.
      // 日本語
      // これはデフォルトの CLI が共有する台帳（ledger）であり、このデーモンプロセスでたまたま
      // 現在有効なランタイムルートではない。
      Storage.getGlobalQwenDir(),
    ],
  });

  // Resident management of scheduled-task-owned sessions — opt-in, so tests and
  // embeds that call createServeApp neither spawn sessions on boot nor hold a
  // heartbeat timer (both would read the bound workspace's real tasks file).
  // 日本語
  // スケジュールタスクが所有するセッションの常駐管理 — オプトイン。createServeApp を呼ぶテストや埋め込みが
  // 起動時にセッションを生成したりハートビートタイマーを保持したりしないようにする（どちらも結び付いた
  // ワークスペースの実際のタスクファイルを読んでしまうため）。
  if (deps.manageScheduledTaskSessions) {
    // 【補足】スケジュールタスク用セッションを「resume」として復元する。対象ランタイムが現在の世代で
    // あることを確認し（違えば WorkspaceGenerationClosedError）、restoreSessionCore() に委譲する。
    // クライアント由来のオプションは無いので多くの引数は undefined。
    const restoreScheduledSession = async (
      runtime: WorkspaceRuntime,
      request: KeepaliveSessionResumeRequest,
    ) => {
      const generation = workspaceRegistry.getManagedEntryByWorkspaceId(
        runtime.workspaceId,
      )?.current;
      if (generation?.runtime !== runtime) {
        throw new WorkspaceGenerationClosedError();
      }
      const assertOpen = () => generation.guard.assertOpen();
      assertOpen();
      const result = await restoreSessionCore({
        action: 'resume',
        runtime,
        workspaceCwd: runtime.workspaceCwd,
        sessionId: request.sessionId,
        archiveCoordinator,
        requestedSessionIdAdmission,
        assertRuntimeGenerationOpen: assertOpen,
        daemonLog,
        materializeLiveConversationDirectory: undefined,
        historyPageSize: undefined,
        liveReplayMode: undefined,
        compactedReplayMode: undefined,
        clientId: undefined,
        approvalMode: undefined,
        restoreSource: {
          sourceType: request.sourceType,
          sourceId: request.sourceId,
        },
        isCancelled: () => runtimeStopsClosing,
      });
      if (result.kind !== 'restored') {
        throw new Error('Scheduled session restore was cancelled');
      }
      return result.session;
    };
    // 【補足】配信先（delivery）付きでセッションに紐付いたスケジュールタスクについて、チャネルへの配信許可を
    // 登録する（タスク発火時にそのセッションが外部チャネルへメッセージを送ってよいことを記録する）。
    const registerScheduledTaskAuthorizations = (
      workspaceCwd: string,
      tasks: readonly DurableCronTask[],
    ) => {
      const authorizations = deps.channelDeliveryAuthorizations;
      if (!authorizations) return;
      for (const task of tasks) {
        if (!task.delivery || !task.sessionId) continue;
        authorizations.registerScheduledTask(workspaceCwd, {
          sessionId: task.sessionId,
          taskId: task.id,
          target: task.delivery.target,
          recurring: task.recurring,
          ...(typeof task.lastFiredAt === 'number'
            ? { lastFiredAt: task.lastFiredAt }
            : {}),
        });
      }
    };
    // Keepalive: keep task sessions resident so their in-child schedulers keep
    // ticking rather than being idle-reaped, AND revive a re-enabled bound
    // session the reaper already let go. The revive loop is needed even when the
    // reaper is disabled (idle timeout ≤ 0), because archiving a task closes its
    // session — so this always runs when task sessions are managed, not only
    // when a reaper is active.
    // 日本語
    // キープアライブ: タスク用セッションを常駐させ、子プロセス内のスケジューラーがアイドル回収されずに
    // 動き続けるようにし、さらに回収済みの紐付きセッションが再有効化されたら復活させる。復活ループは
    // 回収が無効（idle timeout ≤ 0）でも必要: タスクをアーカイブするとそのセッションが閉じられるため。
    // よって回収が有効な場合に限らず、タスクセッションを管理するときは常に動かす。
    const idleTimeoutMs =
      opts.sessionIdleTimeoutMs ?? DEFAULT_SESSION_IDLE_TIMEOUT_MS;
    const keepaliveIntervalMs = computeKeepaliveIntervalMs(idleTimeoutMs);

    // Rehydrate task-owned sessions on boot so their schedulers re-arm after a
    // restart (a bound task fires only in its own session, which nothing else
    // reloads). Fire-and-forget so it never delays the server coming up; a
    // no-op when there are no bound tasks. Deliberately not awaited.
    // 日本語
    // 起動時にタスク所有のセッションを再水和し、再起動後にスケジューラーを再設定する（紐付きタスクは
    // 自分のセッション内でしか発火せず、それを再読み込みするものは他に無いため）。サーバーの起動を
    // 遅らせないよう投げっぱなし（fire-and-forget）にし、紐付きタスクが無ければ何もしない。意図的に await しない。
    // 【補足】実行中は rehydratingWorkspaces に入れておき、ランタイム停止ルートが「作業中」と判断できるようにする。
    const rehydrateWorkspace = (runtime: WorkspaceRuntime) => {
      rehydratingWorkspaces.add(runtime);
      void runWithWorkspaceRuntimeStorage(runtime, () =>
        rehydrateScheduledTaskSessions({
          bridge: runtime.bridge,
          restoreSession: (request) =>
            restoreScheduledSession(runtime, request),
          boundWorkspace: runtime.workspaceCwd,
          getWorktreeRoot: () => resolveRuntimeWorktreeRootSetting(runtime),
          loadTimeoutMs: scheduledTaskRestoreTimeoutMs,
          onTasksRead: (tasks) =>
            registerScheduledTaskAuthorizations(runtime.workspaceCwd, tasks),
          onError: (sessionId, err) => {
            process.stderr.write(
              `qwen serve: failed to rehydrate scheduled-task session ${sessionId}: ${
                err instanceof Error ? err.message : String(err)
              }\n`,
            );
          },
          // Outer catch is defense-in-depth: rehydrateScheduledTaskSessions already
          // catches readCronTasks failures and per-session load errors internally
          // (returning { loaded, failed }), so this only guards an unexpected throw
          // from the function entry itself. Log rather than swallow it — a silent
          // failure here leaves every bound task dormant with no diagnostic.
          // 日本語
          // 外側の catch は多層防御: rehydrateScheduledTaskSessions は readCronTasks の失敗もセッションごとの
          // 読み込みエラーも内部で捕捉する（{ loaded, failed } を返す）ので、これは関数の入口自体からの
          // 想定外の例外だけを守る。握りつぶさずログに出す — ここで黙って失敗すると、紐付きタスクがすべて
          // 診断情報なしに休眠してしまう。
        }),
      )
        .catch((err) => {
          process.stderr.write(
            `qwen serve: unexpected scheduled-task rehydration failure: ${
              err instanceof Error ? err.message : String(err)
            }\n`,
          );
        })
        .finally(() => {
          rehydratingWorkspaces.delete(runtime);
        });
    };

    // Every trusted workspace gets its own keepalive + rehydration against its
    // own cron file + bridge.
    // 日本語
    // 信頼済みの各ワークスペースは、自分の cron ファイル + ブリッジに対して独自のキープアライブと再水和を持つ。
    // 【補足】keepaliveStops / retentions はワークスペースの cwd をキーにした停止関数・worktree 保持
    // コントローラーの表。worktree retention = セッション用 git worktree の保持・掃除を担う処理。
    const keepaliveStops = new Map<string, () => void>();
    const retentions = new Map<string, WorktreeRetentionController>();
    // 【補足】worktree 保持処理を停止する。停止 Promise を retentionStops に登録してドレイン時に待てるようにし、
    // 失敗は retentionStopFailures に集める（ドレインで AggregateError として報告される）。
    const stopRetentionForWorkspace = (
      workspaceCwd: string,
    ): Promise<void> | undefined => {
      const controller = retentions.get(workspaceCwd);
      if (!controller) return undefined;
      const stopped = controller.stop();
      retentionStops.add(stopped);
      void stopped
        .finally(() => retentionStops.delete(stopped))
        .catch((error: unknown) => {
          retentionStopFailures.add(error);
        });
      const remove = () => {
        if (retentions.get(workspaceCwd) === controller) {
          retentions.delete(workspaceCwd);
        }
      };
      void stopped.then(remove, remove);
      return stopped;
    };
    // 【補足】1 ワークスペース分の常駐管理を開始する（停止処理中・未信頼・開始済みなら何もしない）:
    // キープアライブ開始 → worktree 保持開始 → 「作業中か」判定関数の登録 → 再水和の開始。
    const startKeepaliveForWorkspace = (runtime: WorkspaceRuntime) => {
      if (runtimeStopsClosing) return;
      const trusted = runtime.primary
        ? isPrimaryWorkspaceTrusted()
        : runtime.trusted;
      if (!trusted) return;
      if (keepaliveStops.has(runtime.workspaceCwd)) return;
      const keepalive = startScheduledTaskKeepalive({
        bridge: runtime.bridge,
        restoreSession: (request) => restoreScheduledSession(runtime, request),
        boundWorkspace: runtime.workspaceCwd,
        intervalMs: keepaliveIntervalMs,
        reviveTimeoutMs: scheduledTaskRestoreTimeoutMs,
        runtimeBaseDir: runtime.sessionRuntimeBaseDir,
        getWorktreeRoot: () => resolveRuntimeWorktreeRootSetting(runtime),
        cleanupSession: (sessionId) => cleanupSession(runtime, sessionId),
        onTasksRead: (tasks) =>
          registerScheduledTaskAuthorizations(runtime.workspaceCwd, tasks),
      });
      retentions.set(
        runtime.workspaceCwd,
        startWorktreeRetention(runtime, workspaceRegistry, archiveCoordinator),
      );
      scheduledActivity.set(
        runtime,
        () =>
          keepalive.activeWork ||
          retentions.get(runtime.workspaceCwd)?.activeWork === true,
      );
      rehydrateWorkspace(runtime);
      keepaliveStops.set(runtime.workspaceCwd, keepalive.stop);
    };
    for (const runtime of workspaceRegistry.list()) {
      startKeepaliveForWorkspace(runtime);
    }

    // Park a combined stop fn on `app.locals` (same pattern as `fsFactory` /
    // `boundWorkspace` / `acpHandle` above) so the shutdown sequence in
    // run-qwen-serve.ts can invoke it without threading it back through the
    // createServeApp return type. Stopping all is idempotent per keepalive.
    // 日本語
    // まとめて停止する関数を `app.locals` に置く（上の `fsFactory` / `boundWorkspace` / `acpHandle` と同じ
    // パターン）。これで run-qwen-serve.ts の終了処理が、createServeApp の戻り値の型を経由せずに呼べる。
    // 全停止は各キープアライブについて冪等。
    (
      app.locals as { stopScheduledTaskKeepalive?: () => void }
    ).stopScheduledTaskKeepalive = () => {
      runtimeStopsClosing = true;
      for (const workspaceCwd of retentions.keys()) {
        void stopRetentionForWorkspace(workspaceCwd);
      }
      for (const stop of keepaliveStops.values()) stop();
      keepaliveStops.clear();
    };
    (
      app.locals as {
        stopScheduledTaskKeepaliveForWorkspace?: (
          workspaceCwd: string,
        ) => Promise<void> | undefined;
      }
    ).stopScheduledTaskKeepaliveForWorkspace = (workspaceCwd) => {
      const stopped = stopRetentionForWorkspace(workspaceCwd);
      keepaliveStops.get(workspaceCwd)?.();
      keepaliveStops.delete(workspaceCwd);
      return stopped;
    };
    (
      app.locals as {
        startScheduledTaskKeepaliveForWorkspace?: (
          runtime: WorkspaceRuntime,
        ) => void;
      }
    ).startScheduledTaskKeepaliveForWorkspace = startKeepaliveForWorkspace;
  }

  registerPermissionRoutes(app, {
    bridge: primaryBridge,
    workspaceRegistry,
    daemonLog,
    mutate,
    sendPermissionVoteError,
    conversationRuntimeActivity,
  });

  registerSseEventsRoutes(app, {
    bridge: primaryBridge,
    workspaceRegistry,
    daemonLog,
    writerIdleTimeoutMs: opts.writerIdleTimeoutMs,
    admissionCaps: sseAdmissionCaps,
    sendBridgeError,
    virtualSubagentSessions,
    resolveSubagentSessionRuntime,
    conversationRuntimeActivity,
  });

  // Official ACP Streamable HTTP transport (RFD #721) mounted at `/acp`
  // alongside the REST surface, sharing this same `bridge` instance.
  // Additive + toggleable (`QWEN_SERVE_ACP_HTTP=0` opts out).
  // See `docs/design/daemon-acp-http/README.md` for the dual-transport
  // decision. Mounted AFTER the REST routes (distinct path, no overlap)
  // and BEFORE the final error handler so malformed `/acp` bodies still
  // route through the JSON error contract below.
  // 日本語
  // 公式の ACP Streamable HTTP トランスポート（RFD #721）を、REST と並べて `/acp` にマウントし、同じ
  // `bridge` インスタンスを共有する。追加的かつ切り替え可能（`QWEN_SERVE_ACP_HTTP=0` でオプトアウト）。
  // 2 系統トランスポートの判断は `docs/design/daemon-acp-http/README.md` を参照。REST ルートの「後に」
  // （別パスなので重複なし）、最終エラーハンドラーの「前に」マウントし、不正な `/acp` 本文も下の JSON
  // エラー規約を通るようにする。
  // 【補足】戻り値のハンドルは acpHandleRef.current に入り、前方で登録済みのルートが遅延参照する。
  // WebSocket のアップグレード（/acp、/workspaces/:id/acp、/live/*、/voice/stream、ターミナル等）もここで扱う。
  acpHandleRef.current = mountAcpHttp(app, primaryBridge, {
    enabled: acpHttpEnabledAtBoot,
    boundWorkspace: primaryBoundWorkspace,
    daemonEnv: daemonEnvAtBoot,
    sseAdmissionCaps,
    // Phase 4 (issue #6378): pass the registry so `/workspaces/:workspace/acp`
    // mounts a per-runtime ACP dispatcher for each registered workspace.
    // 日本語
    // Phase 4（issue #6378）: レジストリを渡し、`/workspaces/:workspace/acp` が登録済みワークスペースごとに
    // ランタイム単位の ACP ディスパッチャーをマウントするようにする。
    workspaceRegistry,
    isPrimaryWorkspaceTrusted,
    archiveCoordinator,
    requestedSessionIdAdmission,
    workspace: primaryWorkspace,
    fsFactory: primaryRouteFileSystemFactory,
    deviceFlowRegistry,
    token: opts.token,
    // The WS upgrade bypasses Express middleware, so it needs the same
    // listener-scoped credentials the REST gate uses — otherwise the
    // `qwen-bearer.*` subprotocol would be a way around the scoping.
    // 日本語
    // WS のアップグレードは Express ミドルウェアを通らないので、REST ゲートと同じリスナー単位の資格情報が
    // 必要 — さもないと `qwen-bearer.*` サブプロトコルがスコープ制限の抜け道になってしまう。
    credentials,
    // Mirror the REST CORS allowlist onto the WS CSRF wall so an
    // explicitly permitted origin (e.g. the extension's
    // `chrome-extension://<id>`) can open the reverse tool channel.
    // 日本語
    // REST の CORS 許可リストを WS の CSRF 防壁にも反映し、明示的に許可されたオリジン（例: 拡張機能の
    // `chrome-extension://<id>`）が逆方向ツールチャネルを開けるようにする。
    allowedOrigins:
      opts.allowOrigins && opts.allowOrigins.length > 0
        ? parseAllowOriginPatterns(opts.allowOrigins)
        : undefined,
    hostname: opts.hostname,
    sessionShellCommandEnabled,
    workspaceRememberLane,
    ...(liveConversationWorkspaceForRoutes
      ? {
          liveSessionIsolation: {
            materializeConversationDirectory: (sessionId: string) =>
              liveConversationWorkspaceForRoutes.materializeConversationDirectory(
                sessionId,
              ),
            isSessionActive: (sessionId: string) =>
              liveCoordinator.isActiveSession(sessionId),
          },
        }
      : {}),
    ...(standaloneSessionService ? { standaloneSessionService } : {}),
    checkRate: rateLimiter?.checkRate,
    clientMcpOverWs: opts.clientMcpOverWs === true,
    // Reverse tool channel (issue #5626, Phase 2). Per-connection provider:
    // on `mcp_register` it records the WS registrar's sender in the shared
    // registry and adds an SDK-type runtime MCP server in the ACP child
    // (originator = the connection id). Only meaningful when
    // `clientMcpOverWs` is on; the WS layer never builds a provider otherwise.
    // 日本語
    // 逆方向ツールチャネル（issue #5626, Phase 2）。接続ごとのプロバイダー: `mcp_register` を受けると、
    // WS 側登録者の送信者を共有レジストリに記録し、ACP 子プロセスに SDK 型のランタイム MCP サーバーを
    // 追加する（originator = 接続 ID）。`clientMcpOverWs` がオンのときだけ意味を持ち、それ以外では
    // WS 層がプロバイダーを作ることはない。
    ...(opts.clientMcpOverWs === true
      ? {
          clientMcpProviderFactory: (connectionId: string) =>
            createClientMcpServerProvider(
              primaryRuntime.clientMcpSenderRegistry,
              primaryBridge,
              connectionId,
            ),
        }
      : {}),
    // Plan C CDP tunnel (issue #5626): the `/cdp` branch + `cdp_*` routing
    // activate only when the flag is on and a registry is supplied.
    // 日本語
    // Plan C の CDP トンネル（issue #5626）: `/cdp` の分岐と `cdp_*` のルーティングは、フラグがオンで
    // レジストリが渡された場合にのみ有効になる。
    cdpTunnelOverWs: opts.cdpTunnelOverWs === true,
    ...(cdpTunnelRegistry ? { cdpTunnelRegistry } : {}),
    ...(managedLocalJava
      ? {
          managedTerminalUpgrade: {
            matches: isManagedTerminalUpgradePath,
            forward: (
              req: IncomingMessage,
              socket: Duplex,
              head: Buffer,
              tracked: Set<Duplex>,
            ) =>
              forwardManagedTerminalUpgrade(
                managedLocalJava,
                req,
                socket,
                head,
                tracked,
              ),
          },
        }
      : {}),
    // Browser captures audio and streams raw PCM here; the daemon transcribes
    // server-side via the reused CLI voice pipeline. Shares the ACP upgrade
    // listener's loopback/CSRF/bearer checks.
    // 日本語
    // ブラウザが音声をキャプチャして生の PCM をここへストリームし、デーモンが再利用した CLI の音声パイプラインで
    // サーバー側で文字起こしする。ACP のアップグレードリスナーと同じループバック/CSRF/bearer チェックを共有する。
    // 【補足】`satisfies ExtraWsRoute` は「型として適合するか検査するが、推論された具体的な型は保つ」
    // TypeScript の構文（`as` と違い型を無理に変換しない）。
    extraWsRoutes: [
      ...(liveVoiceSurfaceAvailable
        ? [
            {
              path: '/live/web',
              onConnection: (ws, req) => {
                if (!liveVoiceEnabled) {
                  ws.close(4003, 'Live Voice is disabled.');
                  return;
                }
                // Same bar as `/voice/stream`: an untrusted workspace never
                // gets a microphone channel into the daemon.
                // 日本語
                // `/voice/stream` と同じ基準: 未信頼のワークスペースにはデーモンへのマイク経路を決して与えない。
                if (!isPrimaryWorkspaceTrusted()) {
                  ws.close(4003, 'Workspace is not trusted.');
                  return;
                }
                liveCoordinator.attachBrowserHost(ws, {
                  takeover:
                    new URL(
                      req.url ?? '/',
                      'http://localhost',
                    ).searchParams.get('takeover') === '1',
                });
              },
            } satisfies ExtraWsRoute,
          ]
        : []),
      ...(liveNativeHostAvailable
        ? [
            {
              path: '/live/host',
              onConnection: (ws, req) => {
                if (!liveVoiceEnabled) {
                  ws.close(4003, 'Live Voice is disabled.');
                  return;
                }
                const header = req.headers['x-qwen-live-nonce'];
                liveCoordinator.attachHost(
                  ws,
                  typeof header === 'string' ? header : undefined,
                );
              },
            } satisfies ExtraWsRoute,
          ]
        : []),
      {
        path: '/voice/stream',
        onConnection: createVoiceWsConnectionHandler(primaryBoundWorkspace, {
          env: primaryRuntimeEffectiveEnv,
          isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
          acquireVoiceLease: acquirePrimaryVoiceLease,
        }),
      },
      // 【補足】Web ターミナルの WS ルート。セレクターから登録済みかつ信頼済みのランタイムを解決し、
      // その cwd と環境変数でシェルを起動する。SSH ワークスペースなら ssh 経由でリモートのディレクトリに
      // cd してログインシェルを exec するコマンドに置き換える。
      createTerminalWsHandler(webTerminalRegistry, (selector) => {
        const runtime = resolveRegisteredWorkspaceRuntimeByPathSelector(
          workspaceRegistry,
          selector,
        );
        if (
          !runtime ||
          (runtime.primary ? !isPrimaryWorkspaceTrusted() : !runtime.trusted)
        ) {
          return undefined;
        }
        return {
          workspaceCwd: runtime.workspaceCwd,
          env: getRuntimeEffectiveEnv(runtime.env) ?? daemonEnvAtBoot,
          ...(runtime.routeFileSystemFactory.sshWorkspace
            ? {
                command: sshCommand(
                  runtime.routeFileSystemFactory.sshWorkspace,
                  `cd ${quoteSshArgument(runtime.routeFileSystemFactory.sshWorkspace.directory)} && exec "\${SHELL:-/bin/sh}" -l`,
                  true,
                ),
              }
            : {}),
        };
      }),
    ],
    workspaceVoiceConnection: (runtime, ws, req) =>
      createVoiceWsConnectionHandler(runtime.workspaceCwd, {
        env: getRuntimeEffectiveEnv(runtime.env),
        isWorkspaceTrusted: () => runtime.trusted,
        acquireVoiceLease: () => voiceCoordinator.acquire(runtime),
      })(ws, req),
  });
  if (acpHandleRef.current) {
    app.locals['acpHandle'] = acpHandleRef.current;
  }
  // 【補足】ランタイム停止機能は、子プロセス管理・ランタイム削除コントローラー・ACP ハンドル・
  // スケジュールタスク管理がすべて揃い、かつ停止 API を実装したブリッジが少なくとも 1 つある場合だけ有効。
  runtimeStopReady = !!(
    deps.managedChildProcesses &&
    deps.workspaceRuntimeRemoval &&
    acpHandleRef.current &&
    deps.manageScheduledTaskSessions &&
    workspaceRegistry
      .listManaged()
      .some(
        (runtime) =>
          typeof runtime.bridge.stopWorkspaceRuntime === 'function' &&
          typeof runtime.bridge.getRuntimeStopCompletion === 'function' &&
          typeof runtime.bridge.getRuntimeStopSnapshot === 'function',
      )
  );
  // 【補足】子プロセス管理がある場合、アイドルな ACP 子プロセスを回収する仕組みを作る。前方の
  // defaultBridgeChannels() の reclaimIdleChild がこの変数（let）を遅延参照し、新しい子プロセスを起動する
  // 余地が無いときに使われていない子を止めて枠を空ける。
  if (deps.managedChildProcesses) {
    reclaimIdleAcp = createIdleAcpReclaimer({
      registry: workspaceRegistry,
      processes: deps.managedChildProcesses.registry,
      policy: deps.managedChildProcesses.policy,
      ownsBridge:
        deps.managedChildProcesses.ownsBridge ??
        ((candidate) => candidate === defaultBridgeForAdmission),
      getActivity: (runtime) => {
        if (
          !deps.workspaceRuntimeRemoval ||
          !acpHandleRef.current ||
          !supportsWorkspaceRuntimeLifecycle(runtime.bridge)
        )
          return undefined;
        return readWorkspaceActivity(
          runtime,
          deps.workspaceRuntimeRemoval.getActivity(runtime),
          acpHandleRef.current.getWorkspaceActivity(runtime.workspaceId),
        );
      },
    });
    app.locals['reclaimIdleAcp'] = reclaimIdleAcp;
  }

  // Local Control: the LAN listener serves THIS app, so the service is built
  // here where the credential store and the CORS allowlist it has to mutate
  // both live. Published on `app.locals` alongside `acpHandle` — the same
  // channel `runQwenServe` already uses to reach into the constructed app for
  // lifecycle work (drain, dispose).
  // 日本語
  // Local Control: LAN 側のリスナーは「この」アプリを配信するので、サービスは、変更対象となる資格情報ストアと
  // CORS 許可リストの両方が存在するここで構築する。`acpHandle` と並べて `app.locals` に公開する —
  // `runQwenServe` が構築済みアプリに手を入れてライフサイクル処理（ドレイン、破棄）を行うのと同じ経路。
  const localControlService = new LocalControlService({
    app,
    credentials,
    originAllowlist,
    daemonLog,
    // Resolved through the ref on each call rather than captured so Local
    // Control cannot attach to a stale ACP mount.
    // 日本語
    // 値を捕捉せず呼び出しのたびに ref 経由で解決し、Local Control が古い ACP マウントに接続しないようにする。
    attachWebSocket: (server) => acpHandleRef.current?.attachServer(server),
    detachWebSocket: (server) => acpHandleRef.current?.detachServer(server),
    getPort,
    tlsPaths:
      opts.tlsCert && opts.tlsKey
        ? { cert: opts.tlsCert, key: opts.tlsKey }
        : undefined,
  });
  app.locals['localControlService'] = localControlService;

  // 【補足】リモートアクセス（外部から到達可能な追加リスナー等）のサービスとその制御ルート。
  // Local Control と同様に ACP の WebSocket を ref 経由で接続/切断する。
  const remoteAccessService = new RemoteAccessService({
    app,
    credentials,
    getPort,
    attachWebSocket: (server) => acpHandleRef.current?.attachServer(server),
    detachWebSocket: (server) => acpHandleRef.current?.detachServer(server),
    tlsPaths:
      opts.tlsCert && opts.tlsKey
        ? { cert: opts.tlsCert, key: opts.tlsKey }
        : undefined,
  });
  app.locals['remoteAccessService'] = remoteAccessService;
  registerRemoteAccessRoutes(app, {
    service: remoteAccessService,
    primaryHostname: opts.hostname,
    trustedLoopbackMode,
    mutate,
    isDraining: deps.isChannelControlDraining,
  });

  registerWorkspaceLocalControlRoutes(app, {
    service: localControlService,
    daemonLog,
    mutate,
    safeBody,
    isDaemonDraining: deps.isChannelControlDraining,
    webShellAvailable: Boolean(webShellDir),
    primaryBindHostname: opts.hostname,
    trustedLoopbackMode,
  });

  // Web Shell SPA deep-link fallback — registered AFTER every API route (and
  // just before the error handler) so real routes, including their bearerAuth
  // 401s, always win; only genuine 404 misses fall through to the shell. This
  // is what keeps an attacker-controlled `Accept: text/html` from coaxing the
  // 200 shell out of an authed route.
  // 日本語
  // Web Shell SPA のディープリンク用フォールバック — すべての API ルートの「後」（エラーハンドラーの直前）に
  // 登録し、実ルート（その bearerAuth の 401 を含む）が常に優先され、本当に 404 になるものだけがシェルに
  // 落ちるようにする。これにより、攻撃者が `Accept: text/html` を付けて認証付きルートから 200 のシェルを
  // 引き出すことを防いでいる。
  if (webShellDir) {
    mountWebShellSpaFallback(
      app,
      webShellDir,
      webShellFrameAncestors,
      opts.clientMcpOverWs === true,
      deps.managedLocalWeb !== undefined,
    );
  }

  // 【補足】最終エラーハンドラー（Express の 4 引数ミドルウェア）。すべてのルートの最後に置き、
  // 未処理の例外やボディパースエラーを JSON エラー形式で返す。
  installFinalErrorHandler(app);

  if (rateLimiter) {
    setRateLimiter(app, rateLimiter);
  }

  // 【補足】ここから終了時のドレイン（drain: 新規受付を止め、進行中の処理を片付ける）処理の登録。
  // addAppDrain は複数登録できる個別の後片付け、setAppDrain はアプリ本体のドレイン（1 つ）。
  // どの後片付けも失敗を集めて最後に AggregateError で報告し、1 つの失敗で他の片付けが止まらないようにしている。
  let appDrainComplete = false;
  const disposeSkillsConfigStatus = async () => {
    await Promise.all([
      trustedSkillsConfigStatus.dispose?.(),
      untrustedSkillsConfigStatus.dispose?.(),
    ]);
  };
  serveAppLifecycle.addAppDrain(disposeSkillsConfigStatus);
  if (loadAdmissionMonitor) {
    const monitor = loadAdmissionMonitor;
    serveAppLifecycle.addAppDrain(async () => {
      monitor.dispose();
    });
  }
  if (stopHostedPackagePreparation)
    serveAppLifecycle.addAppDrain(stopHostedPackagePreparation);
  if (stopHostedWorkPoll) serveAppLifecycle.addAppDrain(stopHostedWorkPoll);
  serveAppLifecycle.addAppDrain(async () => {
    (
      app.locals as { stopScheduledTaskKeepalive?: () => void }
    ).stopScheduledTaskKeepalive?.();
    const drains = await Promise.allSettled([...retentionStops]);
    const errors = [
      ...new Set([
        ...retentionStopFailures,
        ...drains
          .filter(
            (result): result is PromiseRejectedResult =>
              result.status === 'rejected',
          )
          .map((result) => result.reason as unknown),
      ]),
    ];
    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        'Worktree retention drain is incomplete.',
      );
    }
  });
  // 【補足】ライフサイクルが外部から注入されていない場合のアプリ本体ドレイン（冪等: 完了後は何もしない）。
  // 1. 進行中の処理の封印と完了待ち（更新処理、ワークスペース管理、Live、アーカイブ保守、会話ランタイム）を開始。
  // 2. 同期的な停止関数を順に呼ぶ（stopAppResource が例外を集める）。
  // 3. 1 の Promise と worktree 保持の停止を allSettled で待つ。
  // 4. ACP ハンドルを破棄し、全ブリッジを shutdown()（ACP 子プロセスの終了）。
  // 5. エラーが 1 つでもあれば AggregateError を投げ、無ければ完了フラグを立てる。
  if (!deps.serveAppLifecycle)
    serveAppLifecycle.setAppDrain(async () => {
      if (appDrainComplete) return;
      const pendingDrains = [
        (app.locals['cleanupDaemonUpdate'] as () => Promise<void>)(),
        workspaceManagementHandle.sealAndWait(),
        (
          app.locals as {
            sealAndWaitLiveCoordinator?: () => Promise<void>;
          }
        ).sealAndWaitLiveCoordinator?.() ?? Promise.resolve(),
        archiveCoordinator.sealMaintenanceAndWait(),
        conversationRuntimeActivity?.sealAndWait() ?? Promise.resolve(),
      ];
      const cleanupErrors: unknown[] = [];
      const stopAppResource = (stop: (() => void) | undefined) => {
        try {
          stop?.();
        } catch (error) {
          cleanupErrors.push(error);
        }
      };
      const locals = app.locals as {
        stopMcpAppSandbox?: () => void;
        stopScheduledTaskKeepalive?: () => void;
        stopWorkspaceGitState?: () => void;
        stopExtensionGenerationReconciler?: () => void;
        stopSessionAgentOrchestrators?: () => void;
        stopHostedMountHandbacks?: () => void;
      };
      stopAppResource(locals.stopMcpAppSandbox);
      stopAppResource(locals.stopScheduledTaskKeepalive);
      stopAppResource(locals.stopWorkspaceGitState);
      stopAppResource(locals.stopExtensionGenerationReconciler);
      stopAppResource(locals.stopSessionAgentOrchestrators);
      stopAppResource(locals.stopHostedMountHandbacks);
      stopAppResource(stopSubscriptionAuth);
      stopAppResource(stopWeixinAuth);
      stopAppResource(() => deviceFlowRegistry.dispose());
      stopAppResource(() => rateLimiter?.setDraining(true));
      stopAppResource(() => rateLimiter?.dispose());
      stopAppResource(() => agentHostRateLimiter?.dispose());
      stopAppResource(
        (app.locals as { stopAgentHostRestore?: () => void })
          .stopAgentHostRestore,
      );
      stopAppResource(() => webTerminalRegistry.dispose());
      pendingDrains.push(...retentionStops);
      const drains = await Promise.allSettled(pendingDrains);
      stopAppResource(() => acpHandleRef.current?.dispose());
      const bridgeDrains = await Promise.allSettled(
        workspaceRegistry
          .listManaged()
          .map((runtime) => runtime.bridge.shutdown()),
      );
      const errors = [
        ...cleanupErrors,
        ...[...drains, ...bridgeDrains]
          .filter(
            (result): result is PromiseRejectedResult =>
              result.status === 'rejected',
          )
          .map((result) => result.reason as unknown),
      ];
      if (errors.length > 0) {
        throw new AggregateError(errors, 'Serve app drain is incomplete.');
      }
      appDrainComplete = true;
    });

  return app;
}
