/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve`（HTTP/WebSocket デーモン）の起動処理本体。
// - エントリーポイントは runQwenServe()。packages/cli/src/commands/serve.ts、
//   packages/cli/src/serve/fast-path.ts（起動高速化パス）、packages/cli/src/serve/managed-local-serve.ts
//   から動的/静的 import で直接呼ばれ（serve/index.ts からも再 export）、RunHandle（URL・close() など）を返す。
// - 実装の大半は runQwenServeImpl() にあり、(1) 引数・環境変数・settings の検証、(2) ワークスペース
//   ランタイム（ACP ブリッジ = エージェント子プロセスとの橋渡し）の構築、(3) Express アプリと HTTP(S)
//   サーバーの listen、(4) チャネルワーカー（Slack 等の外部チャネル連携プロセス）の起動、
//   (5) シグナル受信時のグレースフルシャットダウン、を順に行う。
// - 起動直後は /health 等だけ応答する「ブートストラップ用アプリ」で listen し、重いランタイムは
//   遅延 import（dynamic import）で後から読み込む（起動を速く見せるための設計）。
// - 前半にはチャネルワーカー用 URL の生成、TLS 証明書チェーンの自前検証（DER パース）など、
//   起動時の安全確認用ヘルパー関数が並ぶ。

import {
  assertExecutionSandboxSupported,
  readOperatorSandboxSettings,
  InvalidExecutionSandboxConfigError,
} from '../config/execution-sandbox-settings.js';
import { QWEN_CODE_MANAGED_RUNTIME_ENV } from '../config/acp-channel-fallback.js';
import { X509Certificate, createHash, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import * as fs from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { ManagedLocalWebOptions } from './managed-local-web.js';
import * as https from 'node:https';
import { isIP } from 'node:net';
import * as path from 'node:path';
import * as os from 'node:os';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import type { Duplex } from 'node:stream';
import express, {
  type Application,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { resolveChannelLocale } from '../utils/channel-locale.js';
import { writeStderrLine, writeStdoutLine } from '../utils/stdioHelpers.js';
import { validateHostedHarnessProfile } from './hosted-harness-profile.js';
import { HOSTED_HARNESS_CAPABILITY_DIGEST_ENV } from './hosted-harness-contract.js';
import { isWithinRoot } from '../config/path-comparison.js';
import { readSshWorkspace } from './ssh-workspace-store.js';
import {
  acquireInheritedLoaderEnvScrub,
  clearLoaderKeyRejectionReporterIfCurrent,
  scrubInheritedLoaderEnv,
  setLoaderKeyRejectionReporter,
  type LoaderKeyRejectionReporter,
} from '../config/shared-env-keys.js';
import {
  DEFAULT_COMPACTED_REPLAY_MAX_BYTES,
  DEFAULT_MAX_JOURNAL_BYTES,
  DEFAULT_MAX_JOURNAL_EVENTS,
  JOURNAL_GROWTH_HARD_CAP_BYTES,
  normalizeCompactedReplayMaxBytes,
  normalizeMaxJournalBytes,
  normalizeMaxJournalEvents,
  type JournalGrowthSessionLimit,
} from '@qwen-code/acp-bridge/replayWindowLimits';
import {
  DEFAULT_RING_SIZE,
  normalizeMaxRingBytes,
  type BridgeEvent,
} from '@qwen-code/acp-bridge/eventBus';
import { resolveSessionRestoreTimeoutMs } from '@qwen-code/acp-bridge/sessionRestoreTimeout';
import { MAX_CHANNEL_CONTROL_WORKSPACES } from '@qwen-code/acp-bridge/channelControlTimeouts';
import { assertChannelControlWorkspaceCapacity } from './channel-control-capacity.js';
import type { IdleAcpReclaimer } from './idle-acp-reclamation.js';
import type {
  NdJsonMessageObservation,
  NdJsonQueueSaturationInfo,
} from '@qwen-code/acp-bridge/ndJsonStream';
import { redactLogCredentials } from '@qwen-code/acp-bridge/logRedaction';
import { getDeviceFlowRegistry } from './auth/device-flow.js';
import { getEnvironmentBeforeLoad } from '../config/environment-snapshot.js';
import {
  consumeServeFastPathRejectedLoaderKeys,
  loadServeFastPathSettings,
  preResolveServeFastPathHomeEnvOverrides,
  type ServeFastPathSettings,
} from './fast-path-settings.js';
import {
  resolveMaxRegisteredWorkspaces,
  resolveWorkspaceInputs,
} from './workspace-inputs.js';
import type { AcpSessionBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import {
  formatMemoryBudgetStderr,
  resolveDaemonMemoryBudget,
  serveJournalGrowthPoolMb,
} from '@qwen-code/acp-bridge/daemonMemoryBudget';
import {
  createChildHeapPolicy,
  type ChildHeapPolicy,
} from '@qwen-code/acp-bridge/childHeapPolicy';
import {
  canonicalizeWorkspace,
  translateAndCheckAbsoluteWorkspacePath,
} from '@qwen-code/acp-bridge/workspacePaths';
import type {
  AuthType,
  ProviderSetupInputs,
  TelemetryRuntimeConfig,
  TelemetrySettings,
} from '@qwen-code/qwen-code-core';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
// Named subpath: the core barrel pulls shell/glob/chokidar into the serve
// pre-listen static closure.
//
// 日本語
// 名前付きサブパス（subpath export）から import している: core のバレル（index.ts で全 export を
// まとめたもの）を使うと shell/glob/chokidar まで serve の listen 前の静的依存に含まれてしまうため。
import {
  PRIVATE_CONVERSATIONS_RUNTIME_ENABLE,
  PRIVATE_CONVERSATIONS_RUNTIME_ENV,
} from '@qwen-code/qwen-code-core/conversationsRuntimeMarker';
import { MEMORY_PROJECT_SCOPES } from '@qwen-code/qwen-code-core/memoryScopes';
import { createBridgeFileSystemAdapter } from './bridge-file-system-adapter.js';
// Dynamic-imported below (not at module scope) so the serve fast-path bundle
// closure check doesn't trace create-sub-session's transitive deps through
// the run-qwen-serve chunk. The launcher is only needed after listen().
//
// 日本語
// 下で動的 import（モジュールスコープではなく）にしているのは、serve の fast-path バンドルの
// 依存閉包チェックが run-qwen-serve チャンク経由で create-sub-session の推移的依存を辿らないようにするため。
// ランチャーは listen() 後にしか必要ない。
// 【注意: 実装との差異】このコメントの直下は PathMutexRegistry の静的 import であり、
// 説明対象の create-sub-session は別の場所で動的 import されている（コメント位置がずれている）。
import { PathMutexRegistry } from './fs/path-mutex-registry.js';
import { isDeepHealthQuery } from './health-query.js';
import {
  hostAssignsIpv6Loopback,
  isOwnInterfaceAddress,
} from './local-bind-addresses.js';
import { isLoopbackAddress, isLoopbackBind } from './loopback-binds.js';
import { RUNTIME_STARTUP_CANCELLED_MESSAGE } from './runtime-startup-errors.js';
import {
  installSelfOriginStripMiddleware,
  installRemoteSelfOriginMiddleware,
} from './server/self-origin.js';
import { resolveWebShellDir } from './web-shell-resolver.js';
import { resolveRemoteServeToken } from './serve-token.js';
import { createDaemonUpdateRestarter } from './daemon-update-restart.js';
import {
  printRemoteQuickstart,
  tokenQrNoEffectReason,
} from './remote-quickstart.js';
import { acpChildExtraArgs } from './acp-child-extra-args.js';
import {
  allowOriginCors,
  bearerAuth,
  denyBrowserOriginCors,
  findNonLoopbackHttpOrigin,
  hostAllowlist,
  isTrustedLoopbackMode,
  parseAllowOriginPatterns,
} from './auth.js';
import type { LocalControlService } from './local-control/index.js';
import type { RemoteAccessService } from './remote-access.js';
import {
  createPermissionAuditPublisher,
  PermissionAuditRing,
} from './permission-audit.js';
import { ClientMcpSenderRegistry } from './acp-http/client-mcp-sender-registry.js';
import {
  initDaemonLogger,
  resolveDaemonLogBaseDir,
  type DaemonLogger,
} from './daemon-logger.js';
import {
  getAdvertisedServeFeatures,
  getServeProtocolVersions,
  SERVE_CAPABILITY_REGISTRY,
} from './capabilities.js';
import { isNativeDirectoryPickerAvailable } from './native-directory-picker.js';
import { isGitAvailable } from './git-availability.js';
import {
  isLocalPathOpenAvailable,
  isLocalTerminalAvailable,
} from './local-path-open.js';
import {
  EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE,
  EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
  EXTERNAL_TOOL_GUARD_TOKEN_ENV,
  PRIVATE_EXTERNAL_TOOL_GUARD_ENV,
  PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV,
} from '@qwen-code/acp-bridge/externalToolGuard';
import {
  CAPABILITIES_SCHEMA_VERSION,
  type CapabilitiesEnvelope,
  type ServeAuthProviderInstallRequest,
  type ServeAuthProviderInstallResult,
  type ServeOptions,
  type ServeChannelSelection,
  type ChannelWebhookConfigSource,
} from './types.js';
import type { LoadAdmissionMonitor } from './load-admission.js';
import type { WorkspaceFileSystemFactory } from './fs/index.js';
import type {
  WorkspaceGenerationGuard,
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';
import type { SessionArchiveCoordinator } from './server/session-archive.js';
import type { ConversationRuntimeActivityGate } from './conversations/conversation-runtime-activity.js';
import type { RequestedSessionIdAdmission } from './session-id-admission.js';
import type {
  DaemonTrustPolicySnapshot,
  DaemonWorkspaceTrustDecision,
} from '../config/daemon-trust-policy.js';
import type {
  WorkflowTrustAdmission,
  WorkflowTrustPolicyPublication,
} from './workflow-ancestor-trust.js';
import {
  isManagedScratchChild,
  prepareManagedScratchRoot,
  type ManagedScratchRoot,
  type WorkspaceRuntimeProvenance,
} from './managed-scratch-workspace.js';
import { ConversationRuntimeOwnershipError } from './conversations/conversation-runtime-errors.js';
import { ConversationWorkspace } from './conversations/conversation-workspace.js';
import { readEnvironmentVariable } from '../config/storage-paths-lite.js';
import { LIVE_HOST_PROTOCOL_VERSION } from './live/types.js';
import { ServeAppLifecycleController } from './serve-app-lifecycle.js';
import {
  workspaceRegistrationId,
  type WorkspaceRegistrationStore,
} from './workspace-registration-store.js';
import type { PermissionPolicy } from '@qwen-code/acp-bridge';
import type {
  ChannelDeliveryHandler,
  ChannelDeliveryHostResult,
  CurrentSessionScheduledTaskCreateHandler,
  ExternalToolGuardHandler,
} from '@qwen-code/acp-bridge/bridgeOptions';
import { getCliVersion } from '../utils/version.js';
import { getRateLimiter } from './rate-limit.js';
import { enableSocketKeepalive } from './socket-keepalive.js';
import type { AcpHttpHandle } from './acp-http/index.js';
import { resolveAcpHttpEnabled } from './acp-http-enabled.js';
import { recoverBranchWorktreePreparations } from './branch-worktree-preparation.js';
import type { ChannelManagementService } from './channel-management-service.js';
import type { WorkspaceRuntimeRemovalController } from './routes/workspace-management.js';
import {
  allowOriginMode,
  listenerMaxConnections,
  parseDaemonStatusDetail,
  positiveFiniteOrNull,
  pushChannelRestoreIssues,
  resolveWriterIdleBudgetMs,
  sseListenerCapsForStatus,
  sseMaxConnections,
  toDaemonStatusMemoryLimits,
  type DaemonStatusIssue,
  type DaemonPerfSnapshot,
  type DaemonStartupSnapshot,
  type DaemonStatusResponse,
} from './daemon-status.js';
import { getSseOccupancy } from './sse-occupancy.js';
import { DaemonMetricsRing } from './daemon-metrics-ring.js';
import { computeCpuPercent } from '../runtime/cpu-percent.js';
import { createLargePipeFrameObserver } from './large-pipe-frame-observer.js';
import type {
  ChannelStartupAttemptFailure,
  ChannelWorkerSupervisor,
  ChannelWorkerSnapshot,
  CreateChannelWorkerSupervisorOptions,
} from './channel-worker-supervisor.js';
import {
  ExtraCaInspectionError,
  loadableCertificates,
} from './pem-certificate-blocks.js';
import { QWEN_SERVER_TOKEN_ENV } from './channel-worker-env.js';
import { ChannelWebhookEnqueueError } from './channel-webhook-ipc.js';
import {
  ChannelDeliveryError,
  isChannelDeliveryError,
} from '../runtime/channel-delivery-ipc.js';
import { ChannelDeliveryAuthorizationStore } from './channel-delivery-authorization.js';
import {
  normalizeWorkerDiagnostic,
  sanitizeWorkerDiagnostic,
  type WorkerDiagnosticRedactionOptions,
} from './channel-worker-diagnostics.js';
import { channelSelectionNames } from './channel-selection.js';
import {
  createChannelRestoreFailures,
  type ChannelRestoreFailure,
  type ChannelRestoreFailureInput,
} from './channel-restore-failures.js';
import {
  resolveChannelWorkspaceGroups,
  type ChannelWorkspaceGroup,
  type ChannelWorkspaceGroupingSkip,
} from './channel-workspace-grouping.js';
import {
  resolveStartupChannelSelection,
  type StartupChannelDiagnostic,
} from './channel-startup-restore.js';
import { type ChannelWorkerGroupSnapshot } from './channel-worker-group.js';
import type {
  ChannelWorkerControlState,
  ChannelWorkerManager,
  ChannelWorkerSetResult,
  ChannelWorkerStopResult,
  CreateChannelWorkerManagerOptions,
} from './channel-worker-manager.js';
import {
  finalizeStartupProfile,
  profileCheckpoint,
} from '../utils/startupProfiler.js';
import type {
  ServiceInfo,
  ServiceInfoWorker,
} from '../commands/channel/pidfile.js';
import { sanitizeLogText } from '@qwen-code/channel-base';
import { isBrowserAutomationMcpAvailable } from './cdp-mcp-command.js';
import { WorkspaceVoiceCoordinator } from './voice/workspace-voice-coordinator.js';
import {
  ACCESS_LOG_CONTROLLER_LOCAL,
  type AccessLogAppLocals,
} from './server/access-log.js';
import {
  setDeferredRuntimeRequestTiming,
  type DeferredRuntimeRequestTiming,
} from './server/request-helpers.js';
import {
  DAEMON_DISCOVERY_VERSION,
  currentPidNamespace,
  daemonDiscoveryUrl,
  removeDaemonDiscovery,
  removeDaemonToken,
  writeDaemonDiscovery,
} from './daemon-discovery.js';

// Reverse MCP channel; enabled only by explicit option or env opt-in.
// 逆方向 MCP チャネル（クライアント側の MCP サーバーを WebSocket 経由で使う）。明示オプションか環境変数で有効化した場合のみ。
const QWEN_SERVE_CLIENT_MCP_OVER_WS_ENV = 'QWEN_SERVE_CLIENT_MCP_OVER_WS';
// CDP tunnel; default-on for Chrome-extension origins or explicit env opt-in.
// CDP（Chrome DevTools Protocol）トンネル。Chrome 拡張オリジンがあるとデフォルト有効、または環境変数で明示的に有効化。
const QWEN_SERVE_CDP_TUNNEL_OVER_WS_ENV = 'QWEN_SERVE_CDP_TUNNEL_OVER_WS';
const QWEN_SERVE_PROMPT_DEADLINE_MS_ENV = 'QWEN_SERVE_PROMPT_DEADLINE_MS';
const QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS_ENV =
  'QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS';
const SHUTDOWN_FORCE_CLOSE_MS = 5_000;
const DAEMON_LOG_FORCED_FLUSH_BUDGET_MS = 250;
const DEFAULT_LIVE_DISCOVERY_RETRY_MS = 5_000;
// Must match workspace-runtime-coordinator ENSURE_KEEP_ALIVE_MS. Defined
// here so the serve pre-listen graph does not statically import that module.
//
// 日本語
// workspace-runtime-coordinator の ENSURE_KEEP_ALIVE_MS と一致させること。ここで別定義しているのは、
// serve の listen 前の依存グラフがそのモジュールを静的 import しないようにするため。
const ENSURE_KEEP_ALIVE_MS = 10 * 60_000;

// 【補足】Error の cause チェーン（`new Error(msg, { cause })` で連結された原因）を最も深い所まで辿り、
// 根本原因のメッセージを返す。
function deepestErrorMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  let deepest: Error = err;
  while (deepest.cause instanceof Error) {
    deepest = deepest.cause;
  }
  return deepest.message;
}

// 【補足】チャネル配信エラーコードを、外部（API 応答）に返してよい定型メッセージへ変換する。
// 内部の詳細（宛先 ID など）を漏らさないため、メッセージは固定文言にしている。
function channelDeliveryPublicError(
  code: Extract<ChannelDeliveryHostResult, { status: 'failed' }>['code'],
): string {
  switch (code) {
    case 'channel_worker_unavailable':
      return 'Channel worker is unavailable.';
    case 'channel_delivery_timeout':
      return 'Channel delivery timed out.';
    case 'channel_delivery_invalid':
      return 'Channel delivery is invalid.';
    case 'channel_delivery_rejected':
      return 'Channel delivery was rejected.';
    case 'channel_delivery_queue_full':
      return 'Channel delivery queue is full.';
    case 'channel_delivery_failed':
      return 'Channel delivery failed.';
    default:
      return 'Channel delivery failed.';
  }
}

// 【補足】ワークスペースに束縛（bound）されたチャネル配信ハンドラーを作る。セッション側から
// 「このメッセージを Slack 等のチャネルへ送って」という要求が来たときに呼ばれる関数を返す。
// 処理順: (1) 認可ストア（authorizations）で 1 回限りの配信許可を消費、(2) 空文字はスキップ、
// (3) チャネルワーカーマネージャー未起動なら失敗、(4) manager.deliverChannelMessage() で送信。
// 失敗時は failed() で診断情報をサニタイズ（宛先 ID を <redacted> に置換）してデーモンログへ警告を残す。
export function createBoundChannelDeliveryHandler(
  boundWorkspace: string,
  getManager: () => ChannelWorkerManager | undefined,
  authorizations: ChannelDeliveryAuthorizationStore,
  daemonLog?: Pick<DaemonLogger, 'warn'>,
  diagnosticRedaction: WorkerDiagnosticRedactionOptions = {
    workerEnv: {},
  },
): ChannelDeliveryHandler {
  return async (info): Promise<ChannelDeliveryHostResult> => {
    const failed = (
      code: Extract<ChannelDeliveryHostResult, { status: 'failed' }>['code'],
      error: string,
      diagnostic?: unknown,
    ): ChannelDeliveryHostResult => {
      writeDaemonLifecycleBestEffort(() => {
        if (!daemonLog) return;
        let diagnosticText: string | undefined;
        if (diagnostic !== undefined) {
          const message =
            diagnostic instanceof Error
              ? diagnostic.message
              : String(diagnostic);
          const sanitized = sanitizeWorkerDiagnostic(
            message,
            512,
            diagnosticRedaction,
          );
          const targetId = normalizeWorkerDiagnostic(info.target.id);
          diagnosticText = sanitizeLogText(
            targetId.length > 0
              ? sanitized.replaceAll(targetId, '<redacted>')
              : sanitized,
            512,
          );
        }
        daemonLog.warn('channel delivery failed', {
          sessionId: info.sessionId,
          deliveryId: info.deliveryId,
          source: info.source,
          channelName: info.target.channelName,
          code,
          ...(diagnosticText ? { diagnostic: diagnosticText } : {}),
        });
      });
      return { status: 'failed', code, error };
    };
    if (!authorizations.consume(boundWorkspace, info)) {
      return failed(
        'channel_delivery_invalid',
        'Channel delivery is not authorized.',
      );
    }
    if (info.text.trim().length === 0) {
      return { status: 'skipped' };
    }
    const manager = getManager();
    if (!manager) {
      return failed(
        'channel_worker_unavailable',
        'Channel worker is not running.',
      );
    }
    try {
      await manager.deliverChannelMessage(boundWorkspace, {
        deliveryId: info.deliveryId,
        channelName: info.target.channelName,
        target: { type: info.target.type, id: info.target.id },
        text: info.text,
      });
      return { status: 'delivered' };
    } catch (err) {
      if (isChannelDeliveryError(err)) {
        return failed(err.code, channelDeliveryPublicError(err.code), err);
      }
      return failed('channel_delivery_failed', 'Channel delivery failed.', err);
    }
  };
}

// 【補足】デーモンログの flush を「最大 budgetMs ミリ秒まで」待つ。Promise.race でタイマーと競争させ、
// ログ出力が詰まってもシャットダウンが止まらないようにする。timer.unref() はこのタイマーだけで
// Node プロセスを生かし続けないための指定（Java のデーモンスレッドに近い感覚）。
async function flushDaemonLogBounded(
  daemonLog: DaemonLogger,
  budgetMs: number,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      daemonLog.flush().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, budgetMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function writeDaemonLifecycleBestEffort(write: () => void): void {
  try {
    write();
  } catch {
    // Best-effort lifecycle diagnostics must not make shutdown throw.
    // ベストエフォートのライフサイクル診断が原因でシャットダウンが例外を投げてはならない。
  }
}

// 【補足】NDJSON ストリームの方向（sent/received）をログ用の outbound/inbound に変換する。
// default 節の `const exhaustive: never = direction` は網羅性チェックの定石: ユニオン型に新しい値が
// 追加されると never に代入できずコンパイルエラーになる（Java の switch 式の網羅性チェックに相当）。
function daemonPipeDirection(
  direction: NdJsonMessageObservation['direction'],
): 'inbound' | 'outbound' {
  switch (direction) {
    case 'sent':
      return 'outbound';
    case 'received':
      return 'inbound';
    default: {
      const exhaustive: never = direction;
      return exhaustive;
    }
  }
}

// Daemon Status metrics ring: seal one bucket every SAMPLE_MS and retain
// CAPACITY of them (5s × 180 ≈ 15 min of history), matching the dashboard's
// own 5s poll so each poll surfaces roughly one fresh bucket.
//
// 日本語
// Daemon Status 用メトリクスのリングバッファ: SAMPLE_MS ごとに 1 バケットを確定し、CAPACITY 個保持する
// （5 秒 × 180 ≈ 15 分の履歴）。ダッシュボード自身の 5 秒ポーリングと合わせ、各ポーリングで
// 新しいバケットがおよそ 1 つ見えるようにしている。
const DAEMON_METRICS_SAMPLE_MS = 5_000;
const DAEMON_METRICS_CAPACITY = 180;

// `process.cpuUsage()` can throw in restricted containers that lack the
// syscall; return null so the sampler can skip the delta (and leave its
// baseline untouched) rather than treating a failed read as zero usage —
// which would turn the next successful read's since-start total into a spike.
//
// 日本語
// `process.cpuUsage()` はそのシステムコールがない制限付きコンテナでは例外を投げうる。その場合は null を返し、
// サンプラーが差分計算をスキップ（基準値もそのまま）できるようにする。読み取り失敗を使用量 0 と
// 扱うと、次に成功した読み取りの「起動からの累計」が急増（スパイク）に見えてしまうため。
function safeCpuUsage(): NodeJS.CpuUsage | null {
  try {
    return process.cpuUsage();
  } catch {
    return null;
  }
}
const DEFAULT_RUNTIME_STARTUP_TIMEOUT_MS = 120_000;
// Let the first /health response flush before evaluating the runtime graph.
// 最初の /health 応答が送出されるのを待ってから、ランタイムの依存グラフの評価（読み込み）を始める。
const FAST_PATH_RUNTIME_START_AFTER_HEALTH_MS = 50;
// Keep manual/non-probed starts moving; health probes cancel this fallback.
// 手動起動やヘルスプローブのない起動でも進むようにするフォールバック。ヘルスプローブが来ればこれは取り消される。
const FAST_PATH_RUNTIME_START_FALLBACK_MS = 1_000;
// Cap parked pre-transport upgrades: the park is pre-auth, so without a cap
// an unauthenticated peer could hold one connection slot per upgrade for the
// whole boot window.
//
// 日本語
// トランスポート準備前に保留（park）する WebSocket アップグレード要求の上限。保留は認証前に行われるため、
// 上限がないと未認証の相手が起動期間中ずっと、アップグレード 1 回につき接続枠を 1 つ占有できてしまう。
const PRE_TRANSPORT_UPGRADE_HOLD_MAX = 32;
// Cap the bytes accumulated from a parked upgrade socket into its replay
// head. A pipelined first frame must survive the park, but a peer flooding
// the held socket is dropped instead of buffered without bound.
//
// 日本語
// 保留中のアップグレードソケットから蓄積して再生用ヘッドに溜めるバイト数の上限。パイプライン化された
// 最初のフレームは保留を越えて保持する必要があるが、保留中ソケットに大量送信する相手は
// 無制限にバッファせず切断する。
const PRE_TRANSPORT_UPGRADE_HEAD_MAX = 64 * 1024;
const RUNTIME_STARTUP_TIMEOUT_ENV = 'QWEN_SERVE_RUNTIME_STARTUP_TIMEOUT_MS';
const MAX_EVENT_RING_SIZE = 1_000_000;
const DEFAULT_MAX_SESSIONS = 32;
const DEFAULT_MAX_PENDING_PROMPTS_PER_SESSION = 5;
const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_SESSION_PROMPT_SETTLED_CLOSE_GRACE_MS = 0;
const WORKSPACE_SETTING_SCOPE =
  'Workspace' as import('../config/settings.js').SettingScope;

// 【補足】runQwenServe の引数型。`Omit<A, K> & {...}` は「ServeOptions から token/workspace を除き、
// 型を変えて再定義する」TypeScript の型合成（Java の継承ではなく構造的な型の組み立て）。
// workspace は単一パスまたは複数パスの配列を受け付ける。
type RunQwenServeOptions = Omit<ServeOptions, 'token' | 'workspace'> & {
  token?: string;
  workspace?: string | string[];
  requireWebShell?: boolean;
};
type WorkspaceSettingsWrites =
  import('./workspace-service/types.js').WorkspaceSettingsWrites;
type PersistDisabledSkillsBatchResult =
  import('./workspace-service/types.js').PersistDisabledSkillsBatchResult;
type PersistUserSkillsActivationResult =
  import('./workspace-service/types.js').PersistUserSkillsActivationResult;
type ServeWorkspaceSkillStatus =
  import('@qwen-code/acp-bridge/status').ServeWorkspaceSkillStatus;
type ChannelWebhookConfigRuntime = {
  loadChannelsConfig: typeof import('../commands/channel/runtime.js').loadChannelsConfig;
  parseChannelWebhookConfig: typeof import('../commands/channel/config-utils.js').parseChannelWebhookConfig;
};

function isPositiveIntegerMs(value: number): boolean {
  return Number.isFinite(value) && Number.isInteger(value) && value > 0;
}

function isNonNegativeIntegerOrInfinity(value: number): boolean {
  return (
    value === Number.POSITIVE_INFINITY ||
    (Number.isFinite(value) && Number.isInteger(value) && value >= 0)
  );
}

// 【補足】デーモン全体のセッション総数上限の既定値を導出する。複数ワークスペース時は
// 「ワークスペースあたり上限 × ワークスペース数」、上限なし（0/Infinity）や単一ワークスペースなら undefined（総数制限なし）。
function deriveDefaultMaxTotalSessions(
  maxSessionsPerWorkspace: number | undefined,
  workspaceCount: number,
  maxRegisteredWorkspaces: number,
): number | undefined {
  // Keep the legacy session-policy threshold independent of registration defaults.
  // 従来のセッションポリシーのしきい値を、登録数の既定値とは独立に保つ。
  if (maxRegisteredWorkspaces > 25) return 800;
  if (workspaceCount <= 1) return undefined;
  const perWorkspace = maxSessionsPerWorkspace ?? DEFAULT_MAX_SESSIONS;
  if (perWorkspace === 0 || perWorkspace === Number.POSITIVE_INFINITY) {
    return undefined;
  }
  return perWorkspace * workspaceCount;
}

function isNonNegativeIntegerMs(value: number): boolean {
  return Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

// 【補足】setTimeout が受け付ける最大遅延（2^31-1 ms ≈ 24.8 日）。これを超えると Node は黙って 1ms に丸める。
const MAX_TIMEOUT_MS = 2_147_483_647;

// 【補足】ポートが使用中（EADDRINUSE）のとき +1 ずつずらして listen を試す、初回を含めた最大試行回数
// （runQwenServeImpl 内の tryListen で使用）。
const MAX_PORT_ATTEMPTS = 10;

function assertTimerDelayInRange(name: string, value: number): void {
  if (value > MAX_TIMEOUT_MS) {
    throw new TypeError(
      `Invalid ${name}: ${value}. Exceeds maximum JS timer delay of ` +
        `${MAX_TIMEOUT_MS} ms (~24.8 days); Node would silently ` +
        `compress longer delays to 1ms.`,
    );
  }
}

/**
 * Resolve a positive-integer millisecond value from an env var.
 * Returns `undefined` when the var is absent (caller falls back to the
 * CLI option / `ServeOptions` field), throws when the var is present
 * but malformed so a typo fails the boot loudly instead of silently
 * disabling the deadline.
 *
 * 日本語
 * 環境変数から正の整数のミリ秒値を解決する。
 * 変数が無ければ `undefined` を返し（呼び出し側は CLI オプション / `ServeOptions` の値にフォールバック）、
 * 変数があるのに不正な形式なら例外を投げる。タイプミスでデッドラインが黙って無効化されるのではなく、
 * 起動時に明確に失敗させるため。
 */
function parseDeadlineEnv(
  envName: string,
  raw: string | undefined,
): number | undefined {
  if (raw === undefined) return undefined;
  // Don't early-return on empty/whitespace: `Number('')` and
  // `Number(' ')` both yield `0`, which the positive-integer check
  // below rejects with the standard error message. Silently treating
  // `QWEN_SERVE_PROMPT_DEADLINE_MS=" "` as "not set" would let a
  // shell-substitution typo slip past.
  //
  // 日本語
  // 空文字や空白のみでも早期 return しない: `Number('')` も `Number(' ')` も `0` になり、
  // 下の正の整数チェックが標準のエラーメッセージで拒否する。
  // `QWEN_SERVE_PROMPT_DEADLINE_MS=" "` を「未設定」と黙って扱うと、シェル置換のタイプミスを見逃してしまう。
  const trimmed = raw.trim();
  const parsed = Number(trimmed);
  if (!isPositiveIntegerMs(parsed)) {
    throw new Error(
      `Invalid ${envName}="${raw}": must be a positive integer (milliseconds).`,
    );
  }
  return parsed;
}

// 【補足】環境変数フラグが明示的に無効（"0" または "false"、大小文字・前後空白は無視）かを判定する。
function envFlagDisabled(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '0' || normalized === 'false';
}

function hasChromeExtensionOrigin(origins: readonly string[] | undefined) {
  return (
    origins?.some((origin) =>
      origin.trim().toLowerCase().startsWith('chrome-extension://'),
    ) === true
  );
}

// 【補足】settings の telemetry 設定から、core のテレメトリ初期化が要求するゲッター群
// （TelemetryRuntimeConfig）を組み立てる。デーモンは非対話（isInteractive: false）で、
// service.instance.id にデーモンのセッション ID を入れて OpenTelemetry 上で区別できるようにする。
function createDaemonTelemetryRuntimeConfig(
  telemetry: TelemetrySettings,
  cliVersion: string,
  daemonSessionId: string,
  defaults: {
    otlpEndpoint: string;
    telemetryTarget: NonNullable<TelemetrySettings['target']>;
  },
): TelemetryRuntimeConfig {
  return {
    getTelemetryEnabled: () => telemetry.enabled ?? false,
    getTelemetryOtlpEndpoint: () =>
      telemetry.otlpEndpoint ?? defaults.otlpEndpoint,
    getTelemetryOtlpProtocol: () => telemetry.otlpProtocol ?? 'grpc',
    getTelemetryOtlpTracesEndpoint: () => telemetry.otlpTracesEndpoint,
    getTelemetryOtlpLogsEndpoint: () => telemetry.otlpLogsEndpoint,
    getTelemetryOtlpMetricsEndpoint: () => telemetry.otlpMetricsEndpoint,
    getTelemetryTarget: () => telemetry.target ?? defaults.telemetryTarget,
    getTelemetryOutfile: () => telemetry.outfile,
    getTelemetryIncludeSensitiveSpanAttributes: () =>
      telemetry.includeSensitiveSpanAttributes ?? false,
    getTelemetryResourceAttributes: () => ({
      'service.instance.id': daemonSessionId,
      ...(telemetry.resourceAttributes ?? {}),
    }),
    getTelemetryMetricsIncludeSessionId: () =>
      telemetry.metrics?.includeSessionId ?? false,
    getTelemetryResourceAttributeWarnings: () =>
      telemetry.resourceAttributeWarnings ?? [],
    getCliVersion: () => cliVersion,
    getSessionId: () => daemonSessionId,
    isInteractive: () => false,
    getOutboundCorrelationPropagateTraceContext: () => false,
  };
}

/**
 * Boot-time policy validation error. The catch block in `runQwenServe`
 * matches with `instanceof InvalidPolicyConfigError` to distinguish
 * operator-misconfiguration (rethrow → fail boot loudly) from
 * settings-read failures (fall back to defaults).
 *
 * 日本語
 * 起動時のポリシー検証エラー。`runQwenServe` の catch 節は `instanceof InvalidPolicyConfigError` で判定し、
 * 運用者の設定ミス（再スロー → 起動を明確に失敗させる）と、
 * settings 読み込み失敗（デフォルト値にフォールバック）を区別する。
 */
export class InvalidPolicyConfigError extends Error {
  override readonly name = 'InvalidPolicyConfigError';
  constructor(message: string) {
    super(message);
  }
}

/**
 * Parse + validate the `policy.*` section of merged daemon settings.
 * Returns the resolved `permissionPolicy` /
 * `permissionConsensusQuorum` for `BridgeOptions`, or throws
 * `InvalidPolicyConfigError` for operator misconfiguration.
 *
 * - `permissionStrategy` must be one of the four `PermissionPolicy`
 *   literals if present.
 * - `consensusQuorum` must be a positive integer if present.
 * - When `consensusQuorum` is set but `permissionStrategy` is not
 *   `'consensus'`, the override is silently ignored — emit a
 *   stderr warning so the operator notices.
 *
 * The mismatch warning runs through `onWarning` so tests can
 * capture it; production passes `writeStderrLine`.
 *
 * The runtime valid-policy set is derived from
 * `SERVE_CAPABILITY_REGISTRY.permission_mediation.modes` (single
 * source of truth) instead of repeating the four literals.
 *
 * 日本語
 * マージ済みデーモン settings の `policy.*` セクションを解析・検証する。
 * `BridgeOptions` 用に解決済みの `permissionPolicy` / `permissionConsensusQuorum` を返すか、
 * 運用者の設定ミスなら `InvalidPolicyConfigError` を投げる。
 *
 * - `permissionStrategy` が指定されていれば、4 つの `PermissionPolicy` リテラルのいずれかでなければならない。
 * - `consensusQuorum` が指定されていれば、正の整数でなければならない。
 * - `consensusQuorum` が指定されているのに `permissionStrategy` が `'consensus'` でない場合、
 *   その上書きは無視される。運用者が気付けるよう stderr に警告を出す。
 *
 * 不一致の警告は `onWarning` を通すので、テストで捕捉できる。本番では `writeStderrLine` を渡す。
 *
 * 実行時の有効ポリシー集合は、4 つのリテラルを繰り返し書く代わりに
 * `SERVE_CAPABILITY_REGISTRY.permission_mediation.modes`（唯一の情報源）から導出する。
 * 【補足】permissionStrategy は複数クライアント接続時のツール実行許可（パーミッション）の決め方。
 * consensus は複数クライアントの合意（quorum 数の承認）で許可するモード。
 */
export function validatePolicyConfig(
  policyConfig: {
    permissionStrategy?: unknown;
    consensusQuorum?: unknown;
  } = {},
  onWarning: (message: string) => void = writeStderrLine,
): {
  permissionPolicy: PermissionPolicy | undefined;
  permissionConsensusQuorum: number | undefined;
} {
  // Derive from the capability registry so the runtime set, the
  // settings schema enum, the `PermissionPolicy` union, and the
  // capability advertisement all stay aligned through a single
  // edit point. The cast asserts every `modes` entry is a
  // `PermissionPolicy` — TypeScript's `satisfies Record<string,
  // ServeCapabilityDescriptor>` on the registry doesn't narrow
  // `modes` to the union, so the assertion is necessary here. The
  // `permissionMediation.test.ts` capability-suite asserts the
  // modes list is exhaustive over `PermissionPolicy`, providing
  // the runtime guarantee.
  //
  // 日本語
  // ケーパビリティレジストリから導出することで、実行時の集合、settings スキーマの enum、
  // `PermissionPolicy` ユニオン型、ケーパビリティ広告（capabilities 応答）を 1 か所の編集で揃えられる。
  // キャストは `modes` の各要素が `PermissionPolicy` であることを表明するもの。レジストリに付けた
  // `satisfies Record<string, ServeCapabilityDescriptor>` では `modes` がユニオン型まで絞り込まれない
  // ため、ここでの型表明が必要。`permissionMediation.test.ts` のケーパビリティテストが modes の一覧が
  // `PermissionPolicy` を網羅していることを検証しており、実行時の保証になっている。
  // 【注意: 実装との差異】実際のコードには `as` キャストは無く、`Set<string>` として扱っている。
  const validSet: ReadonlySet<string> = new Set<string>(
    SERVE_CAPABILITY_REGISTRY.permission_mediation.modes,
  );
  const permissionStrategy = policyConfig.permissionStrategy;
  const consensusQuorum = policyConfig.consensusQuorum;
  if (
    permissionStrategy !== undefined &&
    (typeof permissionStrategy !== 'string' ||
      !validSet.has(permissionStrategy))
  ) {
    throw new InvalidPolicyConfigError(
      `qwen serve: invalid policy.permissionStrategy ` +
        `"${String(permissionStrategy)}"; must be one of ` +
        `${Array.from(validSet).join(', ')}`,
    );
  }
  if (
    consensusQuorum !== undefined &&
    (typeof consensusQuorum !== 'number' ||
      !Number.isInteger(consensusQuorum) ||
      consensusQuorum < 1)
  ) {
    throw new InvalidPolicyConfigError(
      `qwen serve: invalid policy.consensusQuorum ` +
        `${String(consensusQuorum)}; must be a positive integer`,
    );
  }
  // When consensusQuorum is set but the active strategy doesn't
  // use it, drop the value so the public contract matches the
  // warning. Operators reading the warning at boot now see
  // consistent behavior all the way down.
  //
  // 日本語
  // consensusQuorum が指定されていても有効な戦略がそれを使わない場合は、その値を捨てる。
  // こうして公開される挙動が警告内容と一致し、起動時に警告を読んだ運用者が見る挙動が末端まで一貫する。
  const consensusQuorumActive =
    consensusQuorum !== undefined && permissionStrategy === 'consensus';
  if (consensusQuorum !== undefined && permissionStrategy !== 'consensus') {
    onWarning(
      'qwen serve: policy.consensusQuorum is set but ' +
        'policy.permissionStrategy is not "consensus"; the override will ' +
        'be ignored.',
    );
  }
  return {
    permissionPolicy: permissionStrategy as PermissionPolicy | undefined,
    permissionConsensusQuorum: consensusQuorumActive
      ? consensusQuorum
      : undefined,
  };
}

/**
 * Wrap raw IPv6 literals in brackets so the printed URL is a valid RFC 3986
 * authority. `host:port` is ambiguous when host contains `:`, so the URL
 * form requires `[host]:port` for IPv6. Pass-through for IPv4 and DNS
 * names. Already-bracketed input is left alone.
 *
 * RFC 6874 also requires the `%` in an IPv6 zone identifier (e.g.
 * `fe80::1%lo0`) to be percent-encoded as `%25` so the printed URL is
 * copy-paste-valid. We do that on raw IPv6 only — already-bracketed
 * input is the operator's responsibility (don't double-encode if they
 * pre-formed the URL part themselves).
 *
 * 日本語
 * 生の IPv6 リテラルを角括弧で囲み、表示する URL を RFC 3986 の正しい authority 形式にする。
 * ホストに `:` を含むと `host:port` が曖昧になるため、IPv6 の URL 形式では `[host]:port` が必須。
 * IPv4 と DNS 名はそのまま通す。既に角括弧付きの入力も変更しない。
 *
 * RFC 6874 では IPv6 のゾーン識別子（例: `fe80::1%lo0`）中の `%` を `%25` にパーセントエンコードする
 * 必要もあり、表示 URL をそのままコピー&ペーストで使えるようにする。これは生の IPv6 のみに行う。
 * 既に角括弧付きの入力は運用者の責任とする（運用者が自分で URL 部分を組み立てた場合に二重エンコードしない）。
 */
function formatHostForUrl(host: string): string {
  if (host.startsWith('[')) return host;
  if (host.includes(':')) {
    const encoded = host.includes('%') ? host.replace(/%/g, '%25') : host;
    return `[${encoded}]`;
  }
  return host;
}

// 【補足】ワークスペースランタイムが実際に使う環境変数を返す。runtime-overlay モードでは
// ランタイム独自の環境のみ（デーモン環境は継承しない）、それ以外は未設定ならデーモン環境にフォールバック。
function workspaceRuntimeEffectiveEnv(
  runtime: WorkspaceRuntime,
  daemonEnv: Readonly<NodeJS.ProcessEnv>,
): Readonly<NodeJS.ProcessEnv> {
  if (runtime.env.mode === 'runtime-overlay') {
    return runtime.env.effectiveEnv ?? {};
  }
  return runtime.env.effectiveEnv ?? daemonEnv;
}

// 【補足】ホスト文字列が IP リテラルなら WHATWG URL で正規化した形（例: IPv6 の短縮表記）を返し、
// DNS 名など IP でなければ undefined を返す。
function canonicalIpLiteral(host: string): string | undefined {
  const inner =
    host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  try {
    const hostname = new URL(
      `http://${inner.includes(':') ? `[${inner}]` : inner}`,
    ).hostname;
    const canonical =
      hostname.startsWith('[') && hostname.endsWith(']')
        ? hostname.slice(1, -1)
        : hostname;
    return isIP(canonical) === 0 ? undefined : canonical;
  } catch {
    return undefined;
  }
}

// 【補足】チャネルワーカー（子プロセス）がデーモンへ接続し直すための URL を作る。
// ワイルドカード bind（0.0.0.0 / ::）はそのままでは接続先にならないため、ループバックアドレスに読み替える。
export function formatChannelWorkerDaemonUrl(
  host: string,
  port: number,
  tls = false,
  ipv6LoopbackAssigned: boolean = hostAssignsIpv6Loopback(),
): string {
  const scheme = tls ? 'https' : 'http';
  const normalized = host.trim().toLowerCase();
  const canonicalIp = canonicalIpLiteral(normalized);
  // R7-7: the loopback an IPv6 wildcard bind is dialled back on follows what
  // the host ASSIGNS, not the bind spelling. Node keeps such sockets
  // dual-stack (libuv pins `IPV6_V6ONLY=0` unless `ipv6Only` is requested,
  // so `net.ipv6.bindv6only` never reaches this listener), so both loopbacks
  // usually reach it — but an IPv4-less host has only `::1`, and a host that
  // binds `::` while its loopback carries no `::1` (e.g.
  // `net.ipv6.conf.lo.disable_ipv6=1`) has only `127.0.0.1`. The old
  // spelling-based rule handed the latter `[::1]`, and the first worker's
  // `fetch failed` exited the daemon. Explicit `::`/`[::]` and
  // `0.0.0.0` keep their spelling-based family mapping: those binds fail
  // loud when their family is unavailable, so the spelling cannot lie about
  // them. An EMPTY --hostname never reaches here: runQwenServe refuses it as
  // operator error before any listener exists, so there is no empty-host
  // branch to keep in sync with the socket family.
  //
  // 日本語
  // R7-7: IPv6 ワイルドカード bind に対して折り返し接続するループバックは、bind の書き方ではなく、
  // ホストが実際に「割り当てている」ものに従う。Node はこの種のソケットをデュアルスタックに保つ
  // （`ipv6Only` を要求しない限り libuv が `IPV6_V6ONLY=0` を固定するので、`net.ipv6.bindv6only` は
  // このリスナーに影響しない）。そのため通常は両方のループバックで到達できるが、IPv4 のないホストには
  // `::1` しかなく、`::` に bind しつつループバックに `::1` が無いホスト（例:
  // `net.ipv6.conf.lo.disable_ipv6=1`）には `127.0.0.1` しかない。旧来の書き方ベースの規則は後者に
  // `[::1]` を渡してしまい、最初のワーカーの `fetch failed` でデーモンが終了していた。明示的な
  // `::`/`[::]` と `0.0.0.0` は書き方ベースのアドレスファミリー対応を維持する: それらの bind は
  // ファミリーが使えないと明確に失敗するので、書き方が実態と食い違うことはない。空の --hostname は
  // ここには来ない: runQwenServe がリスナー作成前に運用者のミスとして拒否するため、ソケットの
  // ファミリーと同期させるべき空ホストの分岐は存在しない。
  const v6Loopback = ipv6LoopbackAssigned
    ? `${scheme}://[::1]:${port}`
    : `${scheme}://127.0.0.1:${port}`;
  if (canonicalIp === '::') {
    return v6Loopback;
  }
  // The v4 wildcard's IPv4-mapped spelling `::ffff:0.0.0.0` canonicalizes to
  // `::ffff:0:0` (WHATWG URL serializes the mapped form by dropping the
  // dotted quad), so it matches neither wildcard above. Node binds it as a
  // WORKING wildcard (R14-2): measured on this Node, the socket reports
  // family IPv6 yet serves v4 loopback — `dial 127.0.0.1` -> ok while
  // `dial ::1` -> ECONNREFUSED — so it maps to v4 loopback, NOT `[::1]`,
  // and an operator who copied the address from `ss`/`netstat` (which render
  // v4 connections on dual-stack sockets as `::ffff:...`) gets channels
  // that start instead of a boot refusal.
  //
  // 日本語
  // v4 ワイルドカードの IPv4 射影表記 `::ffff:0.0.0.0` は `::ffff:0:0` に正規化される（WHATWG URL は
  // 射影形式をドット区切り 4 つ組を落としてシリアライズする）ため、上のどちらのワイルドカードにも一致しない。
  // Node はこれを「機能する」ワイルドカードとして bind する（R14-2）: この Node で実測すると、ソケットは
  // ファミリー IPv6 を報告するが v4 ループバックで応答する（`dial 127.0.0.1` -> ok、`dial ::1` -> ECONNREFUSED）。
  // よって `[::1]` ではなく v4 ループバックに対応付ける。`ss`/`netstat`（デュアルスタックソケット上の
  // v4 接続を `::ffff:...` と表示する）からアドレスをコピーした運用者でも、起動拒否ではなく
  // チャネルが起動するようになる。
  if (canonicalIp === '0.0.0.0' || canonicalIp === '::ffff:0:0') {
    return `${scheme}://127.0.0.1:${port}`;
  }
  return `${scheme}://${formatHostForUrl(host)}:${port}`;
}

/**
 * Refuse a channel boot whose worker URL this host cannot answer.
 *
 * Workers run on the daemon's own machine and dial the address it actually
 * bound. Loopback is not a fallback: `--hostname 192.168.1.100` binds that
 * socket ONLY, so a worker sent to `127.0.0.1` gets `ECONNREFUSED`. A bind
 * this host cannot certify as its own — a DNS name, or a literal on no local
 * interface — passes every other boot check and then throws inside each
 * worker: the first one's failure exits the daemon, and channels added later
 * restart-loop while `/health` stays green. Name it once, at boot.
 *
 * 日本語
 * このホストが応答できないワーカー URL でのチャネル起動を拒否する。
 *
 * ワーカーはデーモンと同じマシン上で動き、デーモンが実際に bind したアドレスへ接続する。
 * ループバックはフォールバックにならない: `--hostname 192.168.1.100` はそのソケット「のみ」を bind するので、
 * `127.0.0.1` に向けられたワーカーは `ECONNREFUSED` になる。このホストが自分のものと確認できない bind
 * （DNS 名や、どのローカルインターフェースにも無いリテラル）は他の起動チェックをすべて通過し、その後
 * 各ワーカー内で例外になる: 最初のワーカーの失敗でデーモンが終了し、後から追加したチャネルは
 * `/health` が正常のまま再起動ループに陥る。だから起動時に一度だけ明示的に指摘する。
 */
export function assertChannelWorkerDaemonUrlIsLocal(
  workerDaemonUrl: string,
  hostname: string,
): void {
  let host: string;
  try {
    host = new URL(workerDaemonUrl).hostname;
  } catch {
    // A zone-scoped bind (`fe80::1%eth0`) arrives percent-encoded and WHATWG
    // URL rejects zone IDs outright, so the worker pipeline cannot carry it
    // even though this host answers on the address — refuse with the named
    // boot diagnostic instead of a raw ERR_INVALID_URL.
    //
    // 日本語
    // ゾーン指定付きの bind（`fe80::1%eth0`）はパーセントエンコードされて届き、WHATWG URL はゾーン ID を
    // そもそも拒否する。このホストがそのアドレスで応答するとしても、ワーカーのパイプラインでは運べない。
    // 生の ERR_INVALID_URL ではなく、名前付きの起動診断メッセージで拒否する。
    throw new Error(
      `Channels cannot start: --hostname "${hostname}" cannot be carried in ` +
        `a worker URL (a zone-scoped address has no spelling the URL parser ` +
        `accepts). Bind to loopback, to the wildcard (0.0.0.0 / ::), or to ` +
        `a zone-less literal address of one of this machine's interfaces.`,
    );
  }
  if (isLoopbackBind(host)) return;
  if (isOwnInterfaceAddress(host)) return;
  throw new Error(
    `Channels cannot start: --hostname "${hostname}" is not a loopback bind ` +
      `and does not name an address on this host, so channel workers have no ` +
      `local URL to reach the daemon on. Bind to loopback, to the wildcard ` +
      `(0.0.0.0 / ::), or to a literal address of one of this machine's ` +
      `interfaces.`,
  );
}

// 【補足】ワーカー側 TLS 検証プローブの失敗結果（エラーコードとメッセージ）。
export interface WorkerTlsTrustFailure {
  code: string;
  message: string;
}

// 【補足】別プロセス（node --eval）で実行する TLS 接続テスト用スクリプト（文字列）。
// ワーカーと同じ条件（NODE_EXTRA_CA_CERTS 指定、rejectUnauthorized: true）でデーモンへ TLS 接続し、
// 結果を JSON で標準出力へ書く。NODE_EXTRA_CA_CERTS はプロセス起動時にしか読まれないため、
// 子プロセスとして実行する必要がある。
const WORKER_TLS_TRUST_PROBE = `
import { isIP } from 'node:net';
import * as tls from 'node:tls';
const url = new URL(process.argv[1]);
const timeoutMs = Number(process.argv[2]);
const hostname = url.hostname.replace(/^\\[|\\]$/g, '');
let socket;
let settled = false;
const finish = (result) => {
  if (settled) return;
  settled = true;
  process.stdout.write(JSON.stringify(result));
  socket?.destroy();
};
try {
  socket = tls.connect({
    host: hostname,
    port: Number(url.port || '443'),
    rejectUnauthorized: true,
    ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
  }, () => finish({ ok: true }));
  socket.once('error', (error) => finish({
    ok: false,
    code: error.code ?? 'WORKER_TLS_VERIFY_FAILED',
    message: error.message,
  }));
  socket.setTimeout(timeoutMs, () => finish({
    ok: false,
    code: 'WORKER_TLS_VERIFY_TIMEOUT',
    message: 'TLS verification probe timed out.',
  }));
} catch (error) {
  finish({
    ok: false,
    code: error.code ?? 'WORKER_TLS_VERIFY_FAILED',
    message: error.message,
  });
}
`;

// 【補足】WORKER_TLS_TRUST_PROBE を子プロセス（execFile）で実行し、チャネルワーカーが
// デーモンの TLS 証明書を信頼できるかを実際の接続で確かめる。成功なら undefined、
// 失敗なら WorkerTlsTrustFailure を返す（Promise は reject せず、常に resolve する設計）。
export async function verifyWorkerTlsTrust(opts: {
  daemonUrl: string;
  caCertPath: string;
  timeoutMs?: number;
}): Promise<WorkerTlsTrustFailure | undefined> {
  const timeoutMs = opts.timeoutMs ?? 5_000;
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        WORKER_TLS_TRUST_PROBE,
        opts.daemonUrl,
        String(timeoutMs),
      ],
      {
        env: {
          ...process.env,
          NODE_EXTRA_CA_CERTS: opts.caCertPath,
        },
        encoding: 'utf8',
        timeout: timeoutMs + 1_000,
      },
      (error, stdout) => {
        try {
          const result = JSON.parse(stdout) as
            | { ok: true }
            | { ok: false; code: string; message: string };
          resolve(result.ok ? undefined : result);
        } catch {
          const failure = error as NodeJS.ErrnoException | null;
          resolve({
            code:
              failure?.code != null
                ? String(failure.code)
                : 'WORKER_TLS_VERIFY_FAILED',
            message: failure?.message ?? 'TLS verification probe failed.',
          });
        }
      },
    );
  });
}

/**
 * Two TLS misconfigurations boot green and break only the channel workers:
 * a serving cert that is not its own trust anchor (workers fail
 * `UNABLE_TO_VERIFY_LEAF_SIGNATURE`) and one whose SANs do not cover the
 * loopback host workers dial (`ERR_TLS_CERT_ALTNAME_INVALID`). In both cases
 * the daemon listens, browsers connect and `/health` stays green while every
 * worker restart-loops, so name them at boot the way the expiry guard does.
 *
 * 日本語
 * TLS の設定ミスのうち 2 種類は、起動は正常に見えてチャネルワーカーだけを壊す:
 * 自分自身が信頼アンカーになっていないサーバー証明書（ワーカーは `UNABLE_TO_VERIFY_LEAF_SIGNATURE` で失敗）と、
 * SAN（Subject Alternative Name）がワーカーの接続先ループバックホストを含まない証明書
 * （`ERR_TLS_CERT_ALTNAME_INVALID`）。どちらもデーモンは listen し、ブラウザーは接続でき、`/health` は
 * 正常のままなのに全ワーカーが再起動ループする。だから期限切れチェックと同様に起動時に明示する。
 * 【補足】戻り値は「ギャップ（問題点）」の説明文字列の配列。証明書チェーンを自前で辿り
 * （walkWorkerAnchorPath）、ワーカーの CA ストアで信頼アンカーまで到達できるかを判定する。
 */
export function describeWorkerTlsTrustGaps(opts: {
  cert: Buffer;
  certPath: string;
  /** Existing source file for loader inspection; omit for in-memory callers. （ローダー検査用の既存ソースファイル。メモリ上の証明書を渡す呼び出し元では省略） */
  certSourcePath?: string;
  daemonUrl: string;
  operatorCaCertPath?: string;
  /** Existing operator source file for loader inspection. （ローダー検査用の、運用者が指定した既存ソースファイル） */
  operatorCaCertSourcePath?: string;
  /**
   * Contents of `operatorCaCertPath`, when it was readable. A path alone says
   * nothing — a typo'd, unrelated or unloadable NODE_EXTRA_CA_CERTS anchors
   * exactly as little as no CA at all, and treating "the variable is set" as
   * coverage is what silenced the warning in the cases it was written for.
   *
   * 日本語
   * 読み取れた場合の `operatorCaCertPath` の内容。パスだけでは何も分からない: タイプミスや無関係、
   * あるいは読み込めない NODE_EXTRA_CA_CERTS は、CA が無いのと同じく何もアンカーしない。
   * 「変数が設定されている」ことをカバー済みとみなしたことが、本来警告すべきケースで警告を黙らせていた。
   */
  operatorCaCert?: Buffer;
  /**
   * The error code from reading `operatorCaCertPath`, when the read failed.
   * Passing the path through as if its contents had been inspected is how the
   * gap below came to assert an unknowable content fact ("does not carry a
   * certificate that anchors it") and prescribe an action the operator had
   * already taken, when the file holds exactly the issuing CA and only its
   * permissions are wrong.
   *
   * 日本語
   * `operatorCaCertPath` の読み取りに失敗した場合のエラーコード。
   * 内容を検査したかのようにパスだけを渡していたことで、下のギャップ判定が知り得ない内容上の事実
   * （「アンカーとなる証明書を含まない」）を断言し、運用者がすでに行った対処を勧めてしまっていた。
   * 実際にはファイルには発行元 CA がちょうど含まれていて、パーミッションが誤っているだけだった。
   */
  operatorCaCertReadError?: string;
}): string[] {
  // A serving file is routinely a fullchain (leaf + issuing CA in one PEM),
  // and the supervisor injects the whole file as the workers'
  // NODE_EXTRA_CA_CERTS — so the trust question is about the file, not about
  // its first block alone.
  //
  // 日本語
  // サーバー証明書ファイルはふつう fullchain（リーフ + 発行元 CA を 1 つの PEM にしたもの）であり、
  // スーパーバイザーはファイル全体をワーカーの NODE_EXTRA_CA_CERTS として注入する。
  // よって信頼の判定は先頭ブロック単体ではなく、ファイル全体についての問題になる。
  const chain = parseCertChain(opts.cert);
  // The leaf is whatever BOOT parsed, not whatever the loose split matched
  // first. `parseCertChain`'s regex is unanchored, so an indented leading
  // block — prose to the column-0 readers, i.e. to `new X509Certificate` here
  // and to the workers' loader — still matched it, and every leaf-dependent
  // check below (SAN gap, expiry skip, issuer message) then judged a
  // certificate the daemon never serves: measured `gaps: []` at boot against
  // ERR_TLS_CERT_ALTNAME_INVALID on every worker handshake.
  //
  // 日本語
  // リーフ証明書は、緩い分割で最初に一致したものではなく、起動時（BOOT）にパースしたもの。
  // `parseCertChain` の正規表現は行頭に固定されていないため、インデントされた先頭ブロック
  // （列 0 から読むパーサー、つまりここでの `new X509Certificate` やワーカーのローダーにとっては単なる文章）
  // にも一致してしまい、下のリーフ依存のチェック（SAN ギャップ、期限切れスキップ、発行者メッセージ）が
  // デーモンが実際には提供しない証明書を判定していた: 起動時は `gaps: []` なのに、ワーカーの
  // ハンドシェイクは毎回 ERR_TLS_CERT_ALTNAME_INVALID になると実測された。
  const x509 = bootParsedLeaf(opts.cert);
  if (!x509) {
    // Boot validation already rejected unparseable certs with a better message.
    // パースできない証明書は、起動時の検証がより分かりやすいメッセージで既に拒否している。
    return [];
  }
  const gaps: string[] = [];
  // Exactly what a worker gets: the serving file merged with the operator's
  // CA file (see resolveWorkerCaCertPath in channel-worker-supervisor.ts).
  //
  // The merge is all-or-nothing, and judges both files with the loader's own
  // rules — so an operator file Node cannot load contributes NOTHING to the
  // workers' trust and makes the merge hand them the daemon cert alone.
  // Judging it here with the looser `parseCertChain` (which also falls back to
  // DER, a format NODE_EXTRA_CA_CERTS never reads) is how a fused or DER
  // operator bundle got counted as an anchor at boot: the daemon log stayed
  // clean while every worker handshake failed UNABLE_TO_VERIFY_LEAF_SIGNATURE.
  //
  // 日本語
  // ワーカーが受け取るものそのもの: サーバー証明書ファイルと運用者の CA ファイルをマージしたもの
  // （channel-worker-supervisor.ts の resolveWorkerCaCertPath を参照）。
  //
  // マージは全部か無しか（all-or-nothing）で、両ファイルをローダー自身の規則で判定する。
  // そのため Node が読み込めない運用者ファイルはワーカーの信頼に何も寄与せず、マージ結果は
  // デーモン証明書だけをワーカーに渡すことになる。ここで緩い `parseCertChain`（NODE_EXTRA_CA_CERTS が
  // 決して読まない DER 形式へのフォールバックもする）で判定していたことが、連結された・あるいは DER の
  // 運用者バンドルを起動時にアンカーとして数えてしまう原因だった: デーモンログは綺麗なまま、
  // ワーカーのハンドシェイクはすべて UNABLE_TO_VERIFY_LEAF_SIGNATURE で失敗していた。
  const operatorChain = opts.operatorCaCert
    ? loadableCertificates(
        opts.operatorCaCert.toString('utf8'),
        opts.operatorCaCertSourcePath,
      )
    : undefined;
  // Same rule for the serving file — and when it fails, the merge does NOT
  // merge. `resolveWorkerCaCertPath` finds `daemonBlocks === undefined`,
  // discards the operator CA and hands workers the serving file alone, so
  // modelling a merged store here would report no gap while every worker
  // handshake fails. (A serving file that fails extraction can still serve:
  // `createSecureContext` accepts shapes the loader's framing rejects, so the
  // "it would have thrown at boot" premise this fallback used to carry was
  // false.)
  //
  // 日本語
  // サーバー証明書ファイルにも同じ規則を適用する。そして失敗した場合、マージはマージ「しない」。
  // `resolveWorkerCaCertPath` は `daemonBlocks === undefined` を検出すると運用者 CA を捨て、
  // サーバー証明書ファイルだけをワーカーに渡す。ここでマージ済みストアを想定すると、ギャップなしと
  // 報告しつつ全ワーカーのハンドシェイクが失敗することになる。（抽出に失敗するサーバー証明書ファイルでも
  // サーバーとしては使える: `createSecureContext` はローダーの枠組みが拒否する形も受け入れるので、
  // このフォールバックが以前前提にしていた「それなら起動時に例外が出ていたはず」は誤りだった。）
  const servingBlocks = loadableCertificates(
    opts.cert.toString('utf8'),
    opts.certSourcePath,
  );
  // An unreadable serving file is a gap on its own terms: the workers receive
  // it as their whole bundle and their loader takes NOTHING from it, whether
  // or not an operator CA was set. Gating this on `operatorChain` reported
  // zero gaps on the no-operator path while every worker restart-looped —
  // the same hole that was closed, and tested, only for the with-operator case.
  //
  // 日本語
  // 読み取れないサーバー証明書ファイルは、それ自体がギャップになる: ワーカーはそれを CA バンドル全体として
  // 受け取り、運用者 CA の有無にかかわらず、ローダーはそこから何も取り込まない。これを `operatorChain` で
  // 条件付けていたため、運用者 CA なしの経路ではギャップ 0 と報告しつつ全ワーカーが再起動ループしていた。
  // 運用者 CA ありの場合についてだけ塞がれて（テストされて）いたのと同じ穴である。
  const operatorDiscarded = !servingBlocks && operatorChain !== undefined;
  // The fallback keeps a leaf to reason about rather than reporting phantom
  // gaps, but it must not pretend the operator CA reached the workers — and it
  // must reason from the SAME leaf boot parsed, so the loose split only ever
  // supplies the rest of the chain.
  //
  // 日本語
  // フォールバックは架空のギャップを報告しないよう判定用のリーフを保持するが、運用者 CA がワーカーに
  // 届いたふりをしてはならない。また起動時にパースしたのと「同じ」リーフから判定しなければならず、
  // 緩い分割はチェーンの残り部分を供給するためだけに使う。
  const servingChain =
    servingBlocks === undefined
      ? [
          x509,
          ...chain.filter(
            (member) => member.fingerprint256 !== x509.fingerprint256,
          ),
        ]
      : // The loader can read blocks out of the file and still not read the
        // block the daemon SERVES — a leaf exported by `openssl x509
        // -trustout` carries the `TRUSTED CERTIFICATE` label, which is not one
        // the loader takes a certificate from, so a `trusted leaf + plain root`
        // serving file yields `servingBlocks = [root]`. Starting the walk at
        // that root put it at depth 0, where the leaf-depth exemption below
        // waives the CA-capability check, and the walk returned anchored with
        // zero gaps: measured `gaps: []` at boot for a CA:FALSE root
        // (handshake INVALID_PURPOSE) and for a CA:TRUE root without
        // keyCertSign (handshake UNSPECIFIED), while `createSecureContext`
        // accepts the file and the daemon boots green and silent.
        //
        // So anchor the walk at the certificate boot parsed, the way the
        // `servingBlocks === undefined` fallback above already does; the
        // remaining blocks supply the rest of the chain.
        //
        // 日本語
        // ローダーがファイルからブロックを読めても、デーモンが「提供する」ブロックは読めないことがある。
        // `openssl x509 -trustout` で出力したリーフは `TRUSTED CERTIFICATE` ラベルを持ち、ローダーは
        // このラベルから証明書を取り込まない。そのため「trusted リーフ + 通常のルート」のファイルでは
        // `servingBlocks = [root]` となる。そのルートから探索を始めると深さ 0 に置かれ、下のリーフ深さの
        // 免除により CA 能力チェックが省かれ、ギャップ 0 でアンカー到達と判定していた: CA:FALSE のルート
        // （ハンドシェイクは INVALID_PURPOSE）や keyCertSign の無い CA:TRUE ルート（ハンドシェイクは
        // UNSPECIFIED）で起動時に `gaps: []` と実測された。一方 `createSecureContext` はファイルを受け入れ、
        // デーモンは正常に、何の警告もなく起動してしまう。
        //
        // そこで上の `servingBlocks === undefined` フォールバックと同様に、起動時にパースした証明書を
        // 探索の起点にする。残りのブロックはチェーンの残りを供給する。
        servingBlocks.some(
            (block) => block.fingerprint256 === x509.fingerprint256,
          )
        ? servingBlocks
        : [x509, ...servingBlocks];
  // Whether the leaf the walk starts from is one the workers' loader actually
  // gives them. It is not when the block the daemon serves is a block the
  // loader skips and the leaf had to be prepended above — a distinction that
  // only bites a SELF-SIGNED leaf, which anchors nothing it is absent from.
  //
  // 日本語
  // 探索の起点となるリーフが、ワーカーのローダーが実際に渡すものかどうか。デーモンが提供するブロックを
  // ローダーが読み飛ばし、上でリーフを先頭に追加した場合はそうならない。この区別が問題になるのは
  // 自己署名（SELF-SIGNED）リーフの場合のみ: 自己署名リーフは、それが含まれないストアでは何もアンカーしない。
  const leafHeldByWorkers =
    servingBlocks !== undefined &&
    servingBlocks.some((block) => block.fingerprint256 === x509.fingerprint256);
  const workerTrustStore =
    operatorChain && servingBlocks
      ? [...operatorChain, ...servingChain]
      : servingChain;
  // A leaf in NODE_EXTRA_CA_CERTS is a usable trust anchor only when it signed
  // itself: chain verification has no PARTIAL_CHAIN flag here, so a CA-issued
  // leaf (what the `mkcert` flow this project documents produces) never
  // terminates the chain — unless something else in the worker's bundle
  // carries the issuer that does.
  // One clock for the whole report: the walk's issuer preference and the
  // per-member validity flags below must judge the same sampled instant, or
  // the walk can anchor through a certificate the report then contradicts.
  //
  // 日本語
  // NODE_EXTRA_CA_CERTS 内のリーフが使える信頼アンカーになるのは、それが自己署名の場合だけ:
  // ここでのチェーン検証には PARTIAL_CHAIN フラグが無いため、CA 発行のリーフ（このプロジェクトが
  // ドキュメントで案内する `mkcert` の手順で作られるもの）ではチェーンが終端しない。
  // ただしワーカーのバンドル内の別の何かが、終端となる発行者を持っている場合は別。
  // レポート全体で時計は 1 つにする: 探索の発行者優先順位と下のメンバーごとの有効性フラグが同じ瞬間を
  // 判定しないと、探索がアンカーに到達した証明書をレポートが否定するという矛盾が起こりうる。
  const now = Date.now();
  const anchorPath = walkWorkerAnchorPath(
    x509,
    workerTrustStore,
    now,
    // The `servingBlocks === undefined` fallback prepends the leaf too, but
    // that file already reports its own gap below and the workers receive it
    // verbatim; only the partial-read case needs the distinction.
    //
    // 日本語
    // `servingBlocks === undefined` のフォールバックもリーフを先頭に追加するが、そのファイルは下で
    // 自身のギャップを報告し、ワーカーもそれをそのまま受け取る。この区別が必要なのは部分読み取りの場合だけ。
    servingBlocks === undefined || leafHeldByWorkers,
  );
  // R7-2: this gap is pushed only after the anchor walk, because the read
  // error alone does not decide the outcome. `resolveWorkerCaCertPath`'s catch
  // hands the workers the SERVING file as their extra-CA store, and a
  // fullchain (certbot/mkcert's normal shape) anchors itself through it — the
  // walk above returns `anchored: true` for exactly that shape while this
  // message used to announce a certain UNABLE_TO_VERIFY_LEAF_SIGNATURE outage
  // that never happens.
  //
  // 日本語
  // R7-2: このギャップはアンカー探索の後でのみ追加する。読み取りエラーだけでは結果が決まらないため。
  // `resolveWorkerCaCertPath` の catch はサーバー証明書ファイルをワーカーの追加 CA ストアとして渡し、
  // fullchain（certbot/mkcert の通常の形）はそれ自身を通してアンカーに到達する。上の探索はまさにその形で
  // `anchored: true` を返すのに、このメッセージは以前、実際には起きない UNABLE_TO_VERIFY_LEAF_SIGNATURE の
  // 障害を確実に起きるかのように告知していた。
  if (opts.operatorCaCertReadError !== undefined) {
    // The reassurance is only true when the fallback the workers get is
    // loadable: with `servingBlocks === undefined` the merge hands them the
    // serving file itself, their loader takes nothing from it, and
    // `anchored: true` above judged a certificate they never receive.
    //
    // 日本語
    // この「安心してよい」というメッセージが正しいのは、ワーカーが受け取るフォールバックが読み込み可能な場合だけ:
    // `servingBlocks === undefined` ではマージはサーバー証明書ファイル自体を渡し、ローダーはそこから何も取り込まず、
    // 上の `anchored: true` はワーカーが決して受け取らない証明書を判定したことになる。
    const servingFallbackAnchors =
      anchorPath.anchored && servingBlocks !== undefined;
    gaps.push(
      `NODE_EXTRA_CA_CERTS "${opts.operatorCaCertPath}" could not be read by ` +
        `the daemon (${opts.operatorCaCertReadError}), so channel workers ` +
        `receive no CA from it — a root-owned or mode-600 file is the usual ` +
        `cause, and its contents are not the problem. ` +
        (servingFallbackAnchors
          ? `--tls-cert "${opts.certPath}" carries an anchor of its own, and ` +
            `that file is what the workers fall back to, so their trust does ` +
            `not rest on this one today — whatever it was meant to add ` +
            `reaches nobody. Fix that file's permissions or path and restart.`
          : servingBlocks === undefined
            ? `--tls-cert "${opts.certPath}" itself holds no block the ` +
              `workers' loader can read, so their fallback bundle is that ` +
              `file alone and it anchors nothing — fixing this CA file's ` +
              `permissions changes nothing; re-export the serving file as ` +
              `the gap below describes and restart.`
            : `Every worker handshake to the daemon will fail ` +
              `UNABLE_TO_VERIFY_LEAF_SIGNATURE unless the issuing CA is ` +
              `already in the workers' default trust store. Fix that file's ` +
              `permissions or path and restart.`),
    );
  } else if (opts.operatorCaCert && !operatorChain) {
    gaps.push(
      `NODE_EXTRA_CA_CERTS "${opts.operatorCaCertPath}" holds no PEM ` +
        `certificate block Node's loader can read — every ` +
        `-----BEGIN/END CERTIFICATE----- marker must sit alone on its own ` +
        `line and every block must decode, and a DER file is never read at ` +
        `all. Channel workers therefore receive the daemon cert alone and ` +
        `anchor nothing through this file. Re-export it as PEM and restart.`,
    );
  }
  if (!servingBlocks) {
    gaps.push(
      `--tls-cert "${opts.certPath}" holds no PEM certificate block Node's ` +
        `loader can read, so ` +
        (operatorDiscarded
          ? `the channel workers' bundle cannot be merged: they receive that ` +
            `file alone and NODE_EXTRA_CA_CERTS "${opts.operatorCaCertPath}" ` +
            `is discarded. `
          : `the channel workers receive a bundle their loader takes nothing ` +
            `from. `) +
        `Every worker handshake to the daemon will fail ` +
        `UNABLE_TO_VERIFY_LEAF_SIGNATURE. Re-export --tls-cert as PEM with ` +
        `every -----BEGIN/END CERTIFICATE----- marker alone on its own line ` +
        `and restart.`,
    );
  }
  const leafPurposeDefect = tlsServerPurposeDefect(x509);
  if (leafPurposeDefect) {
    gaps.push(
      `--tls-cert "${opts.certPath}" cannot be used as a TLS server ` +
        `certificate because ${leafPurposeDefect}. Every worker handshake ` +
        `to the daemon will fail INVALID_PURPOSE. Reissue the leaf with a ` +
        `TLS-server keyUsage and serverAuth extendedKeyUsage, then restart.`,
    );
  }
  if (anchorPath.nonCaTerminator) {
    // `cannotIssueCertificates` refuses a terminator for THREE independent
    // reasons, and naming only the basicConstraints one sent the operator of a
    // CA:TRUE root whose keyUsage omits keyCertSign round a reissue/restart
    // loop: it was told its root "carries basicConstraints CA:FALSE" (false),
    // that handshakes fail INVALID_PURPOSE (measured: "key usage does not
    // include certificate signing"), and to reissue with CA:TRUE — which it
    // already is. Same split the sibling `incapableIssuer` branch makes.
    //
    // 日本語
    // `cannotIssueCertificates` は終端証明書を 3 つの独立した理由で拒否する。basicConstraints の理由だけを
    // 挙げていたため、keyUsage に keyCertSign が無い CA:TRUE ルートの運用者は再発行・再起動のループに陥った:
    // そのルートが「basicConstraints CA:FALSE を持つ」（誤り）、ハンドシェイクが INVALID_PURPOSE で失敗する
    // （実測は "key usage does not include certificate signing"）、CA:TRUE で再発行せよ（既にそうなっている）
    // と伝えられていた。兄弟の `incapableIssuer` 分岐と同じ切り分けをここでも行う。
    const terminatorSubject = anchorPath.nonCaTerminator.subject.replace(
      /\r?\n/g,
      ', ',
    );
    gaps.push(
      issuerRefusedForKeyUsage(anchorPath.nonCaTerminator)
        ? `--tls-cert "${opts.certPath}" chains up to ` +
            `"${terminatorSubject}", which is self-signed but whose keyUsage ` +
            `does not include keyCertSign, so OpenSSL refuses to let it issue ` +
            `the certificates below it however its basicConstraints reads. ` +
            `Every worker handshake to the daemon will fail "key usage does ` +
            `not include certificate signing" even though the chain terminates ` +
            `on a self-signed certificate. Reissue that certificate with ` +
            `keyCertSign in its keyUsage and restart — CA:TRUE alone does not ` +
            `fix it, and no NODE_EXTRA_CA_CERTS can anchor a self-signed ` +
            `certificate through anything but itself.`
        : `--tls-cert "${opts.certPath}" chains up to ` +
            `"${terminatorSubject}", which is self-signed but is not a CA — it ` +
            `carries basicConstraints CA:FALSE or, as an X.509 v3 certificate, ` +
            `no basicConstraints at all, and OpenSSL refuses to let it issue ` +
            `the certificates below it, so every worker handshake to the ` +
            `daemon will fail INVALID_PURPOSE ("unsuitable certificate ` +
            `purpose"). Reissue that certificate with CA:TRUE, or point ` +
            `NODE_EXTRA_CA_CERTS at a real CA that anchors the chain, and ` +
            `restart.`,
    );
  } else if (anchorPath.incapableIssuer) {
    const keyUsageIsTheCause = issuerRefusedForKeyUsage(
      anchorPath.incapableIssuer,
    );
    gaps.push(
      `--tls-cert "${opts.certPath}" chains through ` +
        `"${anchorPath.incapableIssuer.subject.replace(/\r?\n/g, ', ')}", ` +
        (keyUsageIsTheCause
          ? `whose keyUsage does not include keyCertSign, so OpenSSL refuses ` +
            `to let it issue the certificate below it however its ` +
            `basicConstraints reads. Every worker handshake to the daemon ` +
            `will fail with an invalid-CA error even though the chain looks ` +
            `complete, and the issuing CA IS in their bundle. Reissue that ` +
            `intermediate with keyCertSign in its keyUsage and restart — ` +
            `pointing NODE_EXTRA_CA_CERTS elsewhere cannot fix it.`
          : `which is not a CA — it carries basicConstraints CA:FALSE or, as ` +
            `an X.509 v3 certificate, no basicConstraints at all, and ` +
            `OpenSSL refuses to let it issue the certificate below it. Every ` +
            `worker handshake to the daemon will fail INVALID_PURPOSE or ` +
            `INVALID_CA even though the chain looks complete. Reissue that ` +
            `intermediate with CA:TRUE, or point NODE_EXTRA_CA_CERTS at a ` +
            `chain whose intermediates are real CAs, and restart.`),
    );
  } else if (anchorPath.pathLengthViolation) {
    const { cert, constraint } = anchorPath.pathLengthViolation;
    gaps.push(
      `--tls-cert "${opts.certPath}" chains through ` +
        `"${cert.subject.replace(/\r?\n/g, ', ')}", whose basicConstraints ` +
        `carries pathlen:${constraint} — it permits at most ${constraint} ` +
        `intermediate CA${constraint === 1 ? '' : 's'} below it, and this ` +
        `chain has more. Every worker handshake to the daemon will fail ` +
        `PATH_LENGTH_EXCEEDED even though every certificate in the bundle ` +
        `verifies. Reissue that CA with a pathlen that covers the chain, or ` +
        `shorten the chain, and restart.`,
    );
  } else if (anchorPath.unheldSelfSignedLeaf) {
    gaps.push(
      `--tls-cert "${opts.certPath}" serves a self-signed certificate whose ` +
        `own PEM block is not one Node's NODE_EXTRA_CA_CERTS loader takes ` +
        `(a -----BEGIN TRUSTED CERTIFICATE----- block, as \`openssl x509 ` +
        `-trustout\` writes, is the usual cause), so the channel workers ` +
        `never receive that certificate — and a self-signed certificate ` +
        `verifies only when it is itself in the trust store. The daemon ` +
        `serves it fine, but every worker handshake will fail ` +
        `DEPTH_ZERO_SELF_SIGNED_CERT with nothing logged. Re-export ` +
        `--tls-cert with a plain -----BEGIN CERTIFICATE----- block and ` +
        `restart.`,
    );
  } else if (!anchorPath.anchored) {
    gaps.push(
      `--tls-cert "${opts.certPath}" is issued by another CA ` +
        `(${x509.issuer.replace(/\r?\n/g, ', ')}), not self-signed, and ` +
        `${
          !opts.operatorCaCertPath
            ? `no NODE_EXTRA_CA_CERTS is set`
            : opts.operatorCaCertReadError !== undefined
              ? `NODE_EXTRA_CA_CERTS "${opts.operatorCaCertPath}" could not ` +
                `be read, so whatever it carries reached nobody`
              : operatorDiscarded
                ? `NODE_EXTRA_CA_CERTS "${opts.operatorCaCertPath}" was ` +
                  `discarded together with the unloadable serving file ` +
                  `above, whatever it carries`
                : `NODE_EXTRA_CA_CERTS "${opts.operatorCaCertPath}" does not ` +
                  `carry a certificate that anchors it`
        }, so nothing in the channel workers' bundle anchors their trust — ` +
        `every worker handshake to the daemon will fail ` +
        `UNABLE_TO_VERIFY_LEAF_SIGNATURE unless the issuing CA is already in ` +
        `the workers' default trust store. ` +
        (operatorDiscarded
          ? `Re-export --tls-cert as described above and restart; ` +
            `NODE_EXTRA_CA_CERTS is not the file to change.`
          : opts.operatorCaCertReadError !== undefined
            ? `Make NODE_EXTRA_CA_CERTS readable by the daemon as described ` +
              `above and restart.`
            : `Point NODE_EXTRA_CA_CERTS at the issuing CA (for mkcert: ` +
              `"$(mkcert -CAROOT)/rootCA.pem") and restart.`),
    );
  }
  // `X509Certificate.verify` checks signatures only and never consults dates,
  // so an expired root or intermediate anchors "fine" here while every worker
  // handshake fails CERT_HAS_EXPIRED. Boot validation covers the leaf alone.
  //
  // 日本語
  // `X509Certificate.verify` は署名だけを検査し日付は一切見ないため、期限切れのルートや中間証明書もここでは
  // 「問題なく」アンカーになるが、ワーカーのハンドシェイクはすべて CERT_HAS_EXPIRED で失敗する。
  // 起動時の検証はリーフしか対象にしていない。
  for (const member of anchorPath.path) {
    if (member.fingerprint256 === x509.fingerprint256) continue;
    const subject = member.subject.replace(/\r?\n/g, ', ');
    // OpenSSL applies the server-purpose test to EVERY chain member, not
    // just the leaf (`check_purpose_ssl_server`), and `anyExtendedKeyUsage`
    // does not satisfy it in-chain — measured on Node v22.23.2: a CA:TRUE
    // keyCertSign intermediate carrying only clientAuth walks to anchored
    // here while every worker handshake fails INVALID_PURPOSE. `keyUsage`
    // is undefined when the certificate carries no extendedKeyUsage at all,
    // which OpenSSL accepts in a CA.
    //
    // 日本語
    // OpenSSL はサーバー用途チェック（`check_purpose_ssl_server`）をリーフだけでなくチェーンの「全」メンバーに
    // 適用し、チェーン内では `anyExtendedKeyUsage` ではその条件を満たさない。Node v22.23.2 での実測:
    // clientAuth しか持たない CA:TRUE・keyCertSign の中間証明書は、ここではアンカー到達と判定されるのに
    // ワーカーのハンドシェイクはすべて INVALID_PURPOSE で失敗する。extendedKeyUsage を全く持たない証明書では
    // `keyUsage` が undefined になり、OpenSSL は CA としてそれを受け入れる。
    if (member.keyUsage && !member.keyUsage.includes(TLS_SERVER_AUTH_OID)) {
      gaps.push(
        `--tls-cert "${opts.certPath}" chains through "${subject}", whose ` +
          `extendedKeyUsage does not include serverAuth — every worker ` +
          `handshake to the daemon will fail INVALID_PURPOSE. Reissue that ` +
          `chain member with serverAuth in its extendedKeyUsage and ` +
          `restart.`,
      );
      continue;
    }
    if (!certValidAt(member, now)) {
      if (new Date(member.validTo).getTime() < now) {
        gaps.push(
          `--tls-cert "${opts.certPath}" chains through "${subject}", which ` +
            `expired on ${member.validTo} — every worker handshake to the ` +
            `daemon will fail CERT_HAS_EXPIRED. Renew that chain member and ` +
            `restart.`,
        );
      } else {
        gaps.push(
          `--tls-cert "${opts.certPath}" chains through "${subject}", which is ` +
            `not yet valid (validFrom: ${member.validFrom}) — every worker ` +
            `handshake to the daemon will fail CERT_NOT_YET_VALID. Check that ` +
            `chain member's notBefore date or the system clock.`,
        );
      }
    }
  }
  const host = workerDialHost(opts.daemonUrl);
  if (host && !certCoversHost(x509, host)) {
    gaps.push(
      `--tls-cert "${opts.certPath}" has no subjectAltName covering ` +
        `"${host}", the host channel workers dial — every worker handshake ` +
        `will fail ERR_TLS_CERT_ALTNAME_INVALID. Reissue the certificate ` +
        `with that host in its SANs and restart.`,
    );
  }
  return gaps;
}

// 【補足】ここから下は X.509 証明書の DER（ASN.1 のバイナリ符号化）を自前で読む低レベル処理。
// Node の X509Certificate API では basicConstraints や keyUsage の詳細（pathLen など）を取得できないため。
/** basicConstraints, 2.5.29.19, as the contents of its OBJECT IDENTIFIER. （basicConstraints 拡張（OID 2.5.29.19）を、OBJECT IDENTIFIER の内容バイト列として表したもの） */
const BASIC_CONSTRAINTS_OID = Buffer.from([0x55, 0x1d, 0x13]);
/** keyUsage, 2.5.29.15, likewise. （keyUsage 拡張（OID 2.5.29.15）。同様に内容バイト列） */
const KEY_USAGE_OID = Buffer.from([0x55, 0x1d, 0x0f]);
/** `keyCertSign` is bit 5 of the keyUsage BIT STRING, counted from the MSB. （`keyCertSign` は keyUsage の BIT STRING の MSB から数えて第 5 ビット） */
const KEY_CERT_SIGN_MASK = 0x04;
/** TLS server key usages: digitalSignature, keyEncipherment, keyAgreement. （TLS サーバー向けの鍵用途: digitalSignature・keyEncipherment・keyAgreement） */
const TLS_SERVER_KEY_USAGE_MASK = 0xa8;
const TLS_SERVER_AUTH_OID = '1.3.6.1.5.5.7.3.1';
/** `[0] EXPLICIT Version DEFAULT v1` — the first TBSCertificate member. （`[0] EXPLICIT Version DEFAULT v1` — TBSCertificate の最初のメンバー） */
const VERSION_TAG = 0xa0;
/** `[3] EXPLICIT Extensions OPTIONAL` — the last one. （`[3] EXPLICIT Extensions OPTIONAL` — 最後のメンバー） */
const EXTENSIONS_TAG = 0xa3;
const SEQUENCE_TAG = 0x30;
const BOOLEAN_TAG = 0x01;
const INTEGER_TAG = 0x02;

/** The tag of the DER element at `at`, and the `[start, end)` of its contents. （位置 `at` にある DER 要素のタグと、その内容の `[start, end)` 範囲を返す） */
function derElementAt(
  der: Buffer,
  at: number,
): { tag: number; start: number; end: number } | undefined {
  const tag = der[at];
  const header = der[at + 1];
  if (tag === undefined || header === undefined) return undefined;
  let start = at + 2;
  let length = header & 0x7f;
  if ((header & 0x80) !== 0) {
    // Long form: the low bits count the length's own bytes. Certificates use
    // neither the indefinite form (zero bytes) nor more than four.
    //
    // 日本語
    // 長形式: 下位ビットは長さフィールド自体のバイト数を表す。証明書は不定長形式（0 バイト）も、
    // 4 バイトを超える長さも使わない。
    if (length === 0 || length > 4) return undefined;
    let value = 0;
    for (let index = 0; index < length; index += 1) {
      const byte = der[start + index];
      if (byte === undefined) return undefined;
      value = value * 0x100 + byte;
    }
    start += length;
    length = value;
  }
  const end = start + length;
  return end <= der.length ? { tag, start, end } : undefined;
}

/** The TBSCertificate of `cert`: the first member of the outer SEQUENCE. （`cert` の TBSCertificate、つまり外側 SEQUENCE の最初のメンバー） */
function tbsCertificateOf(
  cert: X509Certificate,
): { tag: number; start: number; end: number } | undefined {
  const certificate = derElementAt(cert.raw, 0);
  if (certificate?.tag !== SEQUENCE_TAG) return undefined;
  const tbs = derElementAt(cert.raw, certificate.start);
  return tbs?.tag === SEQUENCE_TAG ? tbs : undefined;
}

/**
 * The value bytes of `cert`'s `oid` extension, or `undefined` when it carries
 * none. Searching `cert.raw` for the OID bytes instead — what this file did
 * for basicConstraints — also matches them inside a signature or a key.
 *
 * 日本語
 * `cert` の `oid` 拡張の値バイト列。その拡張が無ければ `undefined`。代わりに `cert.raw` から OID の
 * バイト列を検索する方法（以前このファイルが basicConstraints に対してしていたこと）は、署名や公開鍵の
 * 中の同じバイト列にも一致してしまう。
 */
function certificateExtension(
  cert: X509Certificate,
  oid: Buffer,
): Buffer | undefined {
  const der = cert.raw;
  const tbs = tbsCertificateOf(cert);
  if (!tbs) return undefined;
  let at = tbs.start;
  while (at < tbs.end) {
    const member = derElementAt(der, at);
    if (!member) return undefined;
    if (member.tag !== EXTENSIONS_TAG) {
      at = member.end;
      continue;
    }
    const list = derElementAt(der, member.start);
    if (list?.tag !== SEQUENCE_TAG) return undefined;
    let entry = list.start;
    while (entry < list.end) {
      // Extension ::= SEQUENCE { extnID OID, critical BOOLEAN DEFAULT FALSE,
      // extnValue OCTET STRING }.
      //
      // 日本語
      // Extension ::= SEQUENCE { extnID OID, critical BOOLEAN DEFAULT FALSE, extnValue OCTET STRING }（ASN.1 での拡張の定義）。
      const extension = derElementAt(der, entry);
      if (extension?.tag !== SEQUENCE_TAG) return undefined;
      const id = derElementAt(der, extension.start);
      if (!id) return undefined;
      let valueAt = id.end;
      const critical = derElementAt(der, valueAt);
      if (critical?.tag === BOOLEAN_TAG) valueAt = critical.end;
      const value = derElementAt(der, valueAt);
      if (!value) return undefined;
      if (der.subarray(id.start, id.end).equals(oid)) {
        return der.subarray(value.start, value.end);
      }
      entry = extension.end;
    }
    return undefined;
  }
  return undefined;
}

/**
 * Whether a keyUsage extension whose value is `der` allows `keyCertSign`.
 * The value wraps `BIT STRING { unusedBits, bits… }`; a certificate that
 * encodes no bit at all cannot allow it.
 *
 * 日本語
 * 値が `der` である keyUsage 拡張が `keyCertSign` を許可しているか。値は
 * `BIT STRING { unusedBits, bits… }` を包んでおり、ビットを 1 つも符号化していない証明書は許可しえない。
 */
function keyUsageAllowsCertSign(der: Buffer): boolean {
  const bits = derElementAt(der, 0);
  if (!bits) return false;
  const first = der[bits.start + 1];
  return first !== undefined && (first & KEY_CERT_SIGN_MASK) !== 0;
}

// 【補足】証明書が TLS サーバー証明書として使えない理由（keyUsage / extendedKeyUsage の不足）を
// 文字列で返す。問題なければ undefined。
function tlsServerPurposeDefect(cert: X509Certificate): string | undefined {
  const keyUsage = certificateExtension(cert, KEY_USAGE_OID);
  if (keyUsage !== undefined) {
    const bits = derElementAt(keyUsage, 0);
    const first = bits ? keyUsage[bits.start + 1] : undefined;
    if (first === undefined || (first & TLS_SERVER_KEY_USAGE_MASK) === 0) {
      return 'its keyUsage permits none of digitalSignature, keyEncipherment, or keyAgreement';
    }
  }
  if (cert.keyUsage && !cert.keyUsage.includes(TLS_SERVER_AUTH_OID)) {
    return 'its extendedKeyUsage does not include serverAuth';
  }
  return undefined;
}

/**
 * Whether `cert` is an X.509 v1 certificate. `version` is `[0] EXPLICIT …
 * DEFAULT v1`, and DER omits a member at its default, so a v1 certificate's
 * TBSCertificate opens straight on the serial number.
 *
 * 日本語
 * `cert` が X.509 v1 証明書かどうか。`version` は `[0] EXPLICIT … DEFAULT v1` であり、DER は既定値の
 * メンバーを省略するので、v1 証明書の TBSCertificate はいきなりシリアル番号から始まる。
 */
function isV1Certificate(cert: X509Certificate): boolean {
  const tbs = tbsCertificateOf(cert);
  return tbs !== undefined && cert.raw[tbs.start] !== VERSION_TAG;
}

/**
 * Whether OpenSSL would refuse to let the SELF-SIGNED `cert` issue the
 * certificate below it — `check_ca()` in `v3_purp.c`, in the same order.
 *
 * `X509Certificate.ca` alone is not that answer: it is `false` for an explicit
 * `basicConstraints CA:FALSE`, for an X.509 v1 / no-extension root (old
 * internal PKIs, `openssl x509 -req -signkey`) that OpenSSL accepts, and for a
 * v3 root carrying only `keyUsage keyCertSign` that OpenSSL also accepts.
 * Reading basicConstraints' presence alone is not it either: a v3 root with
 * other extensions but no basicConstraints and no keyCertSign is one OpenSSL
 * refuses, and this diagnostic reported it anchored.
 *
 * Every branch is measured on Node v22.23.0 / OpenSSL 3.0.13 as a real
 * `tls.connect` against a server holding a leaf the root signed, with the
 * fullchain as the trust store — the shape a channel worker gets:
 *
 * - v3, subjectKeyIdentifier only …………………… INVALID_PURPOSE  (refused)
 * - v3, keyUsage keyCertSign, no basicConstraints … authorized (accepted)
 * - v3, basicConstraints CA:TRUE + keyCertSign …… authorized (accepted)
 * - v1, no extensions ……………………………………… authorized (accepted)
 * - v3, CA:TRUE but keyUsage WITHOUT keyCertSign … refused (keyUsage first)
 * - v3, CA:FALSE but keyUsage WITH keyCertSign …… INVALID_PURPOSE (refused)
 *
 * 日本語
 * 自己署名（SELF-SIGNED）の `cert` が、その下の証明書を発行することを OpenSSL が拒否するかどうか
 * （`v3_purp.c` の `check_ca()` と同じ順序で判定する）。
 *
 * `X509Certificate.ca` だけではその答えにならない: 明示的な `basicConstraints CA:FALSE` でも、OpenSSL が
 * 受け入れる X.509 v1 / 拡張なしのルート（古い社内 PKI、`openssl x509 -req -signkey`）でも、同じく
 * OpenSSL が受け入れる `keyUsage keyCertSign` だけを持つ v3 ルートでも `false` になる。
 * basicConstraints の有無だけを見るのも不十分: 他の拡張はあるが basicConstraints も keyCertSign も無い
 * v3 ルートは OpenSSL が拒否するのに、この診断はアンカー到達と報告していた。
 *
 * 各分岐は Node v22.23.0 / OpenSSL 3.0.13 で、ルートが署名したリーフを持つサーバーに対し、fullchain を
 * 信頼ストアにした実際の `tls.connect` で実測した（チャネルワーカーが受け取る形そのもの）:
 *
 * - v3、subjectKeyIdentifier のみ …………………… INVALID_PURPOSE（拒否）
 * - v3、keyUsage keyCertSign、basicConstraints なし … 認可（受理）
 * - v3、basicConstraints CA:TRUE + keyCertSign …… 認可（受理）
 * - v1、拡張なし ……………………………………… 認可（受理）
 * - v3、CA:TRUE だが keyUsage に keyCertSign なし … 拒否（keyUsage が先に判定される）
 * - v3、CA:FALSE だが keyUsage に keyCertSign あり …… INVALID_PURPOSE（拒否）
 */
function cannotIssueCertificates(cert: X509Certificate): boolean {
  const keyUsage = certificateExtension(cert, KEY_USAGE_OID);
  // keyUsage, where present, must allow certificate signing whatever
  // basicConstraints goes on to say.
  //
  // 日本語
  // keyUsage がある場合は、basicConstraints が何と言おうと証明書署名を許可していなければならない。
  if (keyUsage !== undefined && !keyUsageAllowsCertSign(keyUsage)) return true;
  if (certificateExtension(cert, BASIC_CONSTRAINTS_OID) !== undefined) {
    return !cert.ca;
  }
  // No basicConstraints: a self-signed v1 root is still a CA (`X509_check_ca`
  // returns 3), and so is a certificate whose keyUsage allows certificate
  // signing (4). Nothing else is.
  //
  // 日本語
  // basicConstraints なし: 自己署名の v1 ルートはそれでも CA であり（`X509_check_ca` が 3 を返す）、
  // keyUsage が証明書署名を許可する証明書も CA である（4）。それ以外は CA ではない。
  return !isV1Certificate(cert) && keyUsage === undefined;
}

/** Whether `cert`'s validity window contains `now`. （`cert` の有効期間が `now` を含むかどうか） */
function certValidAt(cert: X509Certificate, now: number): boolean {
  return (
    new Date(cert.validFrom).getTime() <= now &&
    new Date(cert.validTo).getTime() >= now
  );
}

// 【補足】subject と issuer が同じで、かつ自分の公開鍵で署名検証できれば自己署名とみなす。
function isSelfSignedCert(x509: X509Certificate): boolean {
  if (x509.subject !== x509.issuer) return false;
  try {
    return x509.verify(x509.publicKey);
  } catch {
    // Unsupported key type: assume self-signed rather than warn on a guess.
    // 未対応の鍵種別: 推測で警告するより、自己署名とみなす。
    return true;
  }
}

// Base64 never contains `-`, so the body match cannot run past its own
// end marker and cannot backtrack.
//
// 日本語
// Base64 には `-` が含まれないので、本体部分のマッチが自分の終了マーカーを越えて進むことも、
// バックトラックすることもない（正規表現の性能・安全性の説明）。
const PEM_CERTIFICATE_BLOCK =
  /-----BEGIN CERTIFICATE-----[^-]*-----END CERTIFICATE-----/g;

/**
 * Every certificate in a PEM serving file, leaf first. `X509Certificate` reads
 * only the first block of a bundle, so a fullchain file has to be split before
 * any of it past the leaf can be reasoned about. A non-PEM (DER) buffer has no
 * blocks to split and is handed over whole.
 *
 * 日本語
 * PEM 形式のサーバー証明書ファイル内のすべての証明書（リーフが先頭）。`X509Certificate` はバンドルの
 * 最初のブロックしか読まないため、fullchain ファイルはリーフ以降を判定する前に分割する必要がある。
 * PEM でない（DER）バッファには分割するブロックが無いので、丸ごと渡す。
 */
function parseCertChain(cert: Buffer): X509Certificate[] {
  const blocks = cert.toString('utf8').match(PEM_CERTIFICATE_BLOCK);
  if (!blocks) {
    try {
      return [new X509Certificate(cert)];
    } catch {
      return [];
    }
  }
  const chain: X509Certificate[] = [];
  for (const block of blocks) {
    try {
      chain.push(new X509Certificate(block));
    } catch {
      // One malformed block does not make the rest of the file unusable.
      // 1 つの壊れたブロックがあっても、ファイルの残りが使えなくなるわけではない。
    }
  }
  return chain;
}

/**
 * The leaf boot validation and the workers' loader both read out of a serving
 * file: `X509Certificate` takes the FIRST column-0 block and nothing else.
 * `parseCertChain` deliberately reads more loosely so the rest of the chain can
 * be reasoned about; only this is the certificate the daemon actually serves.
 *
 * 日本語
 * 起動時の検証とワーカーのローダーの両方がサーバー証明書ファイルから読み取るリーフ:
 * `X509Certificate` は「列 0 から始まる最初の」ブロックだけを取り、他は読まない。
 * `parseCertChain` はチェーンの残りを判定できるよう意図的に緩く読む。デーモンが実際に提供する証明書は
 * この関数が返すものだけ。
 */
function bootParsedLeaf(cert: Buffer): X509Certificate | undefined {
  try {
    return new X509Certificate(cert);
  } catch {
    return undefined;
  }
}

/**
 * Whether `issuer` signed `cert` — name match plus signature, the two questions
 * OpenSSL asks before it asks whether the issuer is ALLOWED to issue.
 *
 * `X509Certificate.checkIssued` folds the third question in: it enforces the
 * issuer's keyUsage and returns false for an issuer whose keyUsage lacks
 * `keyCertSign`. Using it as the search predicate meant such an issuer was
 * never FOUND, so the walk fell through to the generic unanchored gap, whose
 * cause, predicted error code and remedy are all wrong for that shape (the
 * issuing chain IS in the bundle, the handshake fails `key usage does not
 * include certificate signing`, and no NODE_EXTRA_CA_CERTS change can fix it).
 * Splitting the questions lets `cannotIssueAsIntermediate` name it instead.
 *
 * 日本語
 * `issuer` が `cert` に署名したかどうか — 名前の一致と署名検証。OpenSSL が「その発行者に発行が
 * 許されているか」を問う前に問う 2 つの質問。
 *
 * `X509Certificate.checkIssued` は 3 つ目の質問まで含めてしまう: 発行者の keyUsage を強制し、keyUsage に
 * `keyCertSign` の無い発行者に対して false を返す。それを探索の判定に使うと、そのような発行者は決して
 * 「見つからず」、探索は汎用の「アンカーなし」ギャップに落ちていた。その原因・予測エラーコード・対処法は
 * どれもその形には誤り（発行チェーンはバンドル内に「ある」し、ハンドシェイクは `key usage does not include
 * certificate signing` で失敗し、NODE_EXTRA_CA_CERTS をどう変えても直らない）。
 * 質問を分けることで、代わりに `cannotIssueAsIntermediate` がそれを名指しできる。
 */
function certIssuedBy(cert: X509Certificate, issuer: X509Certificate): boolean {
  try {
    return cert.issuer === issuer.subject && cert.verify(issuer.publicKey);
  } catch {
    return false;
  }
}

/**
 * Why OpenSSL refuses to let `cert` issue the certificate below it — the two
 * causes `X509Certificate.ca === false` folds together, which the gap message
 * has to tell apart because they take different fixes.
 *
 * Measured on Node v22.23.0 / OpenSSL 3.0.13 as real worker-shape handshakes:
 * a CA:TRUE intermediate whose keyUsage omits `keyCertSign` reports
 * `ca === false` and fails `invalid CA certificate` — reissuing it "with
 * CA:TRUE", what this message used to advise, changes nothing.
 *
 * 日本語
 * OpenSSL が `cert` にその下の証明書の発行を拒否する理由 — `X509Certificate.ca === false` がひとまとめに
 * してしまう 2 つの原因。対処法が異なるため、ギャップのメッセージでは区別する必要がある。
 *
 * Node v22.23.0 / OpenSSL 3.0.13 で実際のワーカー形式のハンドシェイクで実測: keyUsage に `keyCertSign` の
 * 無い CA:TRUE 中間証明書は `ca === false` を報告し `invalid CA certificate` で失敗する。
 * このメッセージが以前勧めていた「CA:TRUE で」再発行しても何も変わらない。
 */
function issuerRefusedForKeyUsage(cert: X509Certificate): boolean {
  const keyUsage = certificateExtension(cert, KEY_USAGE_OID);
  return keyUsage !== undefined && !keyUsageAllowsCertSign(keyUsage);
}

/**
 * The `pathLenConstraint` of `cert`'s basicConstraints, or `undefined` when it
 * carries none. `BasicConstraints ::= SEQUENCE { cA BOOLEAN DEFAULT FALSE,
 * pathLenConstraint INTEGER (0..MAX) OPTIONAL }`, and DER omits `cA` at its
 * default — so the INTEGER is either the first member or the second.
 *
 * 日本語
 * `cert` の basicConstraints の `pathLenConstraint`。無ければ `undefined`。
 * `BasicConstraints ::= SEQUENCE { cA BOOLEAN DEFAULT FALSE, pathLenConstraint INTEGER (0..MAX) OPTIONAL }`
 * であり、DER は既定値の `cA` を省略するので、INTEGER は 1 番目か 2 番目のメンバーになる。
 */
function pathLengthConstraint(cert: X509Certificate): number | undefined {
  const value = certificateExtension(cert, BASIC_CONSTRAINTS_OID);
  if (!value) return undefined;
  const sequence = derElementAt(value, 0);
  if (sequence?.tag !== SEQUENCE_TAG) return undefined;
  let at = sequence.start;
  const first = derElementAt(value, at);
  if (!first) return undefined;
  if (first.tag === BOOLEAN_TAG) at = first.end;
  const integer = derElementAt(value, at);
  if (integer?.tag !== INTEGER_TAG) return undefined;
  let length = 0;
  for (let index = integer.start; index < integer.end; index += 1) {
    const byte = value[index];
    if (byte === undefined) return undefined;
    length = length * 0x100 + byte;
  }
  return length;
}

/**
 * Walks the leaf up through the certificates the workers actually hold, and
 * reports both whether the walk terminated on a self-signed anchor and the
 * certificates it relied on. Workers get the whole bundle as their trust
 * store, so a fullchain that walks up to a self-signed root anchors fine even
 * though the leaf never could alone — and every member the walk leaned on is
 * a member whose own validity window the handshake will enforce.
 *
 * 日本語
 * ワーカーが実際に持つ証明書を使ってリーフから上へ辿り、自己署名のアンカーで終端したかどうかと、
 * 頼った証明書の一覧の両方を報告する。ワーカーはバンドル全体を信頼ストアとして受け取るので、
 * 自己署名ルートまで辿れる fullchain は、リーフ単体では決してアンカーになれなくても問題なくアンカーになる。
 * そして探索が頼ったメンバーはすべて、ハンドシェイクが自身の有効期間を検査するメンバーでもある。
 * 【補足】処理の流れ: (1) 現在の証明書を path に積む、(2) pathLenConstraint 違反を記録、
 * (3) 自己署名なら終端（CA 能力・ワーカー保持の有無を確認して結果を返す）、(4) そうでなければ chain から
 * 発行者を探し（現在有効なものを優先）、発行能力が無ければ incapableIssuer で打ち切る、(5) 発行者が
 * 見つからなければ anchored: false で終了。
 */
function walkWorkerAnchorPath(
  leaf: X509Certificate,
  chain: readonly X509Certificate[],
  /**
   * The instant the report samples trust at. The issuer preference must judge
   * the same clock the caller's per-member validity flags do, or the walk can
   * anchor through a certificate the report then contradicts.
   *
   * 日本語
   * レポートが信頼を判定する時点。発行者の優先順位は、呼び出し元のメンバーごとの有効性フラグと同じ時計で
   * 判定しなければならない。さもないと、探索がアンカー到達に使った証明書をレポートが否定しかねない。
   */
  now: number,
  /**
   * Whether `leaf` is a certificate the workers' loader actually hands them.
   * It is not when the caller had to PREPEND the boot-parsed leaf because the
   * serving file's own block is not one the loader takes.
   *
   * 日本語
   * `leaf` が、ワーカーのローダーが実際に渡す証明書かどうか。サーバー証明書ファイル自身のブロックを
   * ローダーが取り込まないため、呼び出し元が起動時にパースしたリーフを先頭に追加（PREPEND）した場合は false。
   */
  leafHeldByWorkers = true,
): {
  anchored: boolean;
  path: readonly X509Certificate[];
  /** Set when the walk terminated on a self-signed cert that is not a CA. （自己署名だが CA ではない証明書で探索が終端した場合に設定される） */
  nonCaTerminator?: X509Certificate;
  /** Set when the walk reached an issuer OpenSSL will not let issue. （OpenSSL が発行を許さない発行者に探索が到達した場合に設定される） */
  incapableIssuer?: X509Certificate;
  /** Set when a CA's basicConstraints pathLenConstraint is exceeded. （CA の basicConstraints の pathLenConstraint を超えた場合に設定される） */
  pathLengthViolation?: { cert: X509Certificate; constraint: number };
  /**
   * Set when the walk would have terminated on a self-signed LEAF the workers
   * do not hold — an anchor that exists only in this model.
   *
   * 日本語
   * ワーカーが保持していない自己署名リーフで探索が終端していたはずの場合に設定される
   * — このモデルの中にしか存在しないアンカー。
   */
  unheldSelfSignedLeaf?: X509Certificate;
} {
  let next: X509Certificate | undefined = leaf;
  const walked = new Set<string>();
  const path: X509Certificate[] = [];
  let pathLengthViolation:
    | { cert: X509Certificate; constraint: number }
    | undefined;
  while (next) {
    const current: X509Certificate = next;
    path.push(current);
    // `pathLenConstraint` caps how many intermediates may sit BELOW this CA.
    // It rides inside the same basicConstraints value the capability checks
    // already read, and went unread: a `pathlen:0` root over one intermediate
    // walked to `anchored: true` with zero gaps while every worker handshake
    // failed PATH_LENGTH_EXCEEDED (measured, exact worker shape).
    //
    // 日本語
    // `pathLenConstraint` は、この CA の「下」に置ける中間証明書の数を制限する。能力チェックが既に読んでいる
    // basicConstraints の値の中に含まれているのに読まれていなかった: 中間証明書 1 つを従える `pathlen:0` の
    // ルートが、ギャップ 0 で `anchored: true` と判定される一方、ワーカーのハンドシェイクはすべて
    // PATH_LENGTH_EXCEEDED で失敗していた（ワーカーと全く同じ形で実測）。
    if (path.length > 1 && pathLengthViolation === undefined) {
      const constraint = pathLengthConstraint(current);
      const intermediatesBelow = path.length - 2;
      if (constraint !== undefined && intermediatesBelow > constraint) {
        pathLengthViolation = { cert: current, constraint };
      }
    }
    if (isSelfSignedCert(current)) {
      // OpenSSL applies its CA test to certificates that sign OTHER
      // certificates, not to a self-signed leaf trusted at depth 0. Measured
      // on Node 22: a CA:FALSE self-signed leaf in its own trust store
      // handshakes fine, while the same shape used as an issuer fails
      // INVALID_PURPOSE — so the constraint binds only past the leaf.
      //
      // 日本語
      // OpenSSL の CA テストは「他の」証明書に署名する証明書に適用され、深さ 0 で信頼される自己署名リーフには
      // 適用されない。Node 22 での実測: 自身を信頼ストアに入れた CA:FALSE の自己署名リーフはハンドシェイクに
      // 成功するが、同じ形を発行者として使うと INVALID_PURPOSE で失敗する。よってこの制約はリーフより上でのみ効く。
      if (path.length > 1 && cannotIssueCertificates(current)) {
        return { anchored: false, path, nonCaTerminator: current };
      }
      // R8-1: a self-signed certificate verifies only when it is ITSELF in
      // the trust store, so a leaf the workers never receive cannot terminate
      // their walk — however completely it terminates this one. The
      // fingerprint check upstream only decides whether to prepend it; once
      // prepended it self-anchored at path length 1 and boot reported zero
      // gaps. Measured on Node v22.23.0: a self-signed loopback leaf exported
      // with `openssl x509 -trustout` (a `TRUSTED CERTIFICATE` block, which
      // `createSecureContext` accepts and the loader skips) plus an unrelated
      // root is served green while every worker handshake fails
      // DEPTH_ZERO_SELF_SIGNED_CERT with an EMPTY stderr — the silent-green
      // outage this diagnostic exists to catch.
      //
      // 日本語
      // R8-1: 自己署名証明書は、それ「自身」が信頼ストアにあるときだけ検証に通る。よってワーカーが受け取らない
      // リーフは、この探索をどれほど完全に終端させても、ワーカーの探索は終端させられない。上流の
      // フィンガープリントチェックは先頭に追加するかどうかを決めるだけで、追加されるとパス長 1 で自己アンカーし、
      // 起動時はギャップ 0 と報告していた。Node v22.23.0 での実測: `openssl x509 -trustout` で出力した
      // 自己署名ループバックリーフ（`TRUSTED CERTIFICATE` ブロック。`createSecureContext` は受け入れ、ローダーは
      // 読み飛ばす）に無関係なルートを加えたものは正常に提供されるが、ワーカーのハンドシェイクはすべて
      // stderr が「空」のまま DEPTH_ZERO_SELF_SIGNED_CERT で失敗する — この診断が捕まえるために存在する、
      // 表面上は正常に見える無音の障害である。
      if (path.length === 1 && !leafHeldByWorkers) {
        return { anchored: false, path, unheldSelfSignedLeaf: current };
      }
      return pathLengthViolation
        ? { anchored: false, path, pathLengthViolation }
        : { anchored: true, path };
    }
    walked.add(current.fingerprint256);
    const issuers = chain.filter(
      (candidate) =>
        !walked.has(candidate.fingerprint256) &&
        certIssuedBy(current, candidate),
    );
    // A renewed CA leaves two certificates in the bundle that share a subject
    // AND a key, so both verify what they issued. Taking whichever one came
    // first reported the expired copy as the path the handshake depends on and
    // told the operator to renew a CA they had already renewed, while the
    // merged bundle authorizes through the renewed copy. OpenSSL may use
    // either, so prefer the copy that is usable now.
    //
    // 日本語
    // 更新（renew）された CA は、subject も鍵も同じ証明書 2 つをバンドルに残すので、どちらも自分が発行したものを
    // 検証できる。先に出てきた方を採ると、期限切れの方をハンドシェイクが依存するパスとして報告し、既に更新済みの
    // CA を更新するよう運用者に告げてしまう（マージ済みバンドルは更新後の方で認可されるのに）。
    // OpenSSL はどちらを使う可能性もあるので、現在使える方を優先する。
    const issuer: X509Certificate | undefined =
      issuers.find((candidate) => certValidAt(candidate, now)) ?? issuers[0];
    // `certIssuedBy` asks only "did this sign that": name match plus signature.
    // OpenSSL asks a second question of every certificate it uses AS an issuer,
    // and answering only the first is how a chain that walks THROUGH an
    // incapable intermediate got reported anchored while every worker
    // handshake failed. Measured on Node 22 / OpenSSL 3 with real handshakes:
    // an explicit CA:FALSE intermediate and a v3 intermediate with no
    // basicConstraints both fail INVALID_PURPOSE, and a keyCertSign-only v3
    // intermediate fails INVALID_CA.
    //
    // 日本語
    // `certIssuedBy` は「これがあれに署名したか」（名前一致と署名）しか問わない。OpenSSL は発行者「として」使う
    // すべての証明書に 2 つ目の質問をする。1 つ目しか答えなかったせいで、発行能力の無い中間証明書を「経由」する
    // チェーンがアンカー到達と報告され、ワーカーのハンドシェイクはすべて失敗していた。Node 22 / OpenSSL 3 で
    // 実際のハンドシェイクで実測: 明示的な CA:FALSE の中間証明書と basicConstraints の無い v3 中間証明書は
    // どちらも INVALID_PURPOSE で、keyCertSign のみの v3 中間証明書は INVALID_CA で失敗する。
    if (issuer && !isSelfSignedCert(issuer) && !issuer.ca) {
      return { anchored: false, path, incapableIssuer: issuer };
    }
    next = issuer;
  }
  return pathLengthViolation
    ? { anchored: false, path, pathLengthViolation }
    : { anchored: false, path };
}

/**
 * WHATWG `URL.hostname` keeps the brackets on an IPv6 literal (`[::1]`), and
 * `isIP` does not recognise the bracketed form — so an unstripped host falls
 * through to the DNS-name branch of the SAN check, where it can never match
 * the iPAddress SAN such a certificate actually carries.
 *
 * 日本語
 * WHATWG の `URL.hostname` は IPv6 リテラルの角括弧を残し（`[::1]`）、`isIP` は角括弧付きの形を認識しない。
 * そのため角括弧を外さないホストは SAN チェックの DNS 名の分岐に落ち、そのような証明書が実際に持つ
 * iPAddress SAN とは決して一致しなくなる。
 */
function workerDialHost(daemonUrl: string): string | undefined {
  try {
    const hostname = new URL(daemonUrl).hostname;
    if (!hostname) return undefined;
    return hostname.startsWith('[') && hostname.endsWith(']')
      ? hostname.slice(1, -1)
      : hostname;
  } catch {
    return undefined;
  }
}

// 【補足】証明書の SAN（Subject Alternative Name）が、ワーカーの接続先ホストをカバーしているか判定する。
// IP なら x509.checkIP()、ホスト名なら x509.checkHost() を使う。判定自体が例外になった場合は
// 誤警告を避けるため「カバーしている」（true）とみなす。
function certCoversHost(x509: X509Certificate, host: string): boolean {
  try {
    // IP literals need an iPAddress SAN — checkServerIdentity has no CN
    // fallback for them — while names go through the normal host match.
    //
    // 日本語
    // IP リテラルには iPAddress SAN が必要（checkServerIdentity は IP に対して CN へのフォールバックをしない）。
    // ホスト名は通常のホスト照合を通す。
    return isIP(host)
      ? Boolean(x509.checkIP(host))
      : Boolean(x509.checkHost(host));
  } catch {
    return true;
  }
}

/**
 * Pull the `context.fileName` snapshot out of merged settings into a
 * typed string, falling back to `undefined` when the value is missing
 * or malformed.
 *
 * Validation contract:
 *   - non-empty string after trim → returned trimmed
 *   - array → first non-empty string element after trim, or undefined
 *   - anything else (object, number, boolean, undefined) → undefined
 *
 * Returning `undefined` leaves the workspace on the daemon's init-default
 * chain — the primary workspace's configured `context.fileName` snapshot
 * (`contextFilenameForInit`), then the hard-coded `QWEN.md` — so a malformed
 * value keeps the daemon alive rather than producing a garbage filename.
 *
 * 日本語
 * マージ済み settings から `context.fileName`（コンテキストファイル名。既定は QWEN.md）のスナップショットを
 * 取り出して型付きの文字列にする。値が無い・不正な場合は `undefined` にフォールバックする。
 *
 * 検証の約束:
 *   - trim 後に空でない文字列 → trim した値を返す
 *   - 配列 → trim 後に空でない最初の文字列要素、無ければ undefined
 *   - それ以外（オブジェクト、数値、真偽値、undefined）→ undefined
 *
 * `undefined` を返すと、そのワークスペースはデーモンの初期化時の既定チェーン（プライマリワークスペースで
 * 設定された `context.fileName` のスナップショット（`contextFilenameForInit`）、次にハードコードの `QWEN.md`）
 * に従う。不正な値でもゴミのファイル名を作らず、デーモンを動かし続けるため。
 */
export function extractContextFilename(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (typeof entry === 'string') {
        const trimmed = entry.trim();
        if (trimmed !== '') return trimmed;
      }
    }
    return undefined;
  }
  return undefined;
}

// 【補足】セッション成果物（session artifacts）を永続化できるか: general.chatRecording が明示的に false でなければ true。
function sessionArtifactsPersistenceAvailableFromSettings(
  settings: { general?: { chatRecording?: unknown } } | undefined,
): boolean {
  return settings?.general?.chatRecording !== false;
}

/**
 * Reads the optional `serve.maxConcurrentSubSessions*` overrides. Only
 * positive integers are honored; anything else falls back to the launcher's
 * built-in defaults. A present-but-invalid value is reported through
 * `onWarning` (matching the other settings-load fallback sites in this file)
 * so an operator who mistypes a cap sees the fallback instead of silently
 * running on the default. Caps are a daemon-resource control, so an untrusted
 * workspace's settings (skipped at load time) must not raise them — the
 * caller passes the already trust-filtered merged settings.
 *
 * 日本語
 * 任意設定の `serve.maxConcurrentSubSessions*`（サブセッションの同時実行数上限）の上書きを読む。正の整数だけを
 * 採用し、それ以外はランチャー組み込みの既定値にフォールバックする。値があるが不正な場合は（このファイル内の
 * 他の settings 読み込みフォールバック箇所と同様に）`onWarning` で報告し、上限をタイプミスした運用者が
 * 黙って既定値で動くのではなくフォールバックに気付けるようにする。上限はデーモンのリソース制御なので、
 * 信頼されていないワークスペースの settings（読み込み時にスキップされる）で引き上げられてはならない。
 * 呼び出し元は信頼フィルター済みのマージ済み settings を渡す。
 */
export function subSessionConcurrencyCapsFromSettings(
  serve: {
    maxConcurrentSubSessionsPerCaller?: unknown;
    maxConcurrentSubSessionsTotal?: unknown;
  },
  onWarning: (message: string) => void = writeStderrLine,
): {
  maxConcurrentPerCaller?: number;
  maxConcurrentTotal?: number;
} {
  const asCap = (key: string, value: unknown): number | undefined => {
    if (value === undefined) return undefined;
    if (typeof value === 'number' && Number.isInteger(value) && value >= 1) {
      return value;
    }
    onWarning(
      `qwen serve: ignoring invalid ${key} (${JSON.stringify(value)}); ` +
        `expected a positive integer, falling back to the built-in default.`,
    );
    return undefined;
  };
  const maxConcurrentPerCaller = asCap(
    'maxConcurrentSubSessionsPerCaller',
    serve.maxConcurrentSubSessionsPerCaller,
  );
  const maxConcurrentTotal = asCap(
    'maxConcurrentSubSessionsTotal',
    serve.maxConcurrentSubSessionsTotal,
  );
  return {
    ...(maxConcurrentPerCaller !== undefined ? { maxConcurrentPerCaller } : {}),
    ...(maxConcurrentTotal !== undefined ? { maxConcurrentTotal } : {}),
  };
}

/**
 * Reads the optional `serve.maxSessions` override. A non-negative integer or
 * `Infinity` is honored; anything else is reported and ignored so a mistyped
 * cap falls back to the built-in default instead of failing boot or silently
 * disabling backpressure. Workspace settings never reach here: the key is
 * workspace-restricted, and the serve fast path skips it structurally.
 *
 * 日本語
 * 任意設定の `serve.maxSessions` の上書きを読む。非負整数か `Infinity` を採用し、それ以外は報告して無視する。
 * タイプミスした上限で起動が失敗したりバックプレッシャー（負荷制御）が黙って無効になったりせず、
 * 組み込みの既定値にフォールバックするように。ワークスペース settings はここに届かない: このキーは
 * ワークスペースでの設定が制限されており、serve の fast path は構造的にそれを読み飛ばす。
 */
export function maxSessionsFromSettings(
  serve: { maxSessions?: unknown } | undefined,
  onWarning: (message: string) => void = writeStderrLine,
): number | undefined {
  const value = serve?.maxSessions;
  if (value === undefined) return undefined;
  if (
    value === Number.POSITIVE_INFINITY ||
    (typeof value === 'number' && Number.isInteger(value) && value >= 0)
  ) {
    return value;
  }
  onWarning(
    `qwen serve: ignoring invalid serve.maxSessions (${JSON.stringify(value)}); ` +
      `expected a non-negative integer (0 = unlimited), falling back to the built-in default.`,
  );
  return undefined;
}

/**
 * Per-workspace promise chain that serializes settings read-modify-write
 * cycles inside this process.
 *
 * Both `persistApprovalMode` and `persistDisabledTools` re-read
 * `tools.disabled` (or `tools.approvalMode`) from disk before writing
 * the merged result back, which is a textbook lost-update window if
 * two concurrent HTTP requests land at the same workspace. Threading
 * each call through this lock collapses the window.
 *
 * Scope is INTRA-process: per-workspace single-daemon is the supported
 * deployment shape. Errors propagate to the caller; the chain advances
 * to the next waiter regardless via the `.then(fn, fn)` pattern, so a
 * single failed write doesn't permanently stall persistence.
 *
 * 日本語
 * settings の読み取り→変更→書き込み（read-modify-write）のサイクルを、このプロセス内でワークスペースごとに
 * 直列化する Promise チェーン。
 *
 * `persistApprovalMode` と `persistDisabledTools` はどちらも、マージ結果を書き戻す前に `tools.disabled`
 * （または `tools.approvalMode`）をディスクから再読込する。同じワークスペースに 2 つの HTTP リクエストが
 * 同時に来ると、典型的な「更新の消失（lost update）」が起こりうる。各呼び出しをこのロックに通すことで、
 * その時間窓をなくす。
 *
 * 範囲はプロセス「内」: ワークスペースごとに 1 デーモンがサポートされる配置形態。エラーは呼び出し元へ伝播する。
 * `.then(fn, fn)` パターンにより、前の処理が成功しても失敗してもチェーンは次の待機者へ進むので、
 * 1 回の書き込み失敗で永続化が永久に止まることはない。
 * 【補足】Java の synchronized / ReentrantLock の代わりに、「直前の Promise の後に繋ぐ」ことで
 * 非同期処理を順番待ちさせる JavaScript の定番手法（シングルスレッドのイベントループ上での排他）。
 */
const settingsWriteLocks = new Map<string, Promise<unknown>>();
function withSettingsLock<T>(
  workspace: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = settingsWriteLocks.get(workspace) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  settingsWriteLocks.set(workspace, next);
  return next;
}

/**
 * Per-workspace promise chain that keeps Skill toggle requests in arrival
 * order. A toggle resolves its catalog identity before taking the settings
 * lock; without this chain a later toggle could enqueue first and then be
 * overwritten by the earlier one. It is separate from `withSettingsLock` so
 * the identity read never blocks unrelated settings writes.
 *
 * 日本語
 * スキルの有効/無効切り替え（toggle）要求を到着順に保つ、ワークスペースごとの Promise チェーン。
 * 切り替えは settings ロックを取る前にカタログ上の識別子を解決するので、このチェーンが無いと後の切り替えが
 * 先にキューに入り、前の切り替えに上書きされうる。`withSettingsLock` と分けているのは、識別子の読み取りが
 * 無関係な settings 書き込みをブロックしないようにするため。
 */
const skillToggleChains = new Map<string, Promise<unknown>>();
function withSkillToggleOrder<T>(
  workspace: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = skillToggleChains.get(workspace) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  skillToggleChains.set(workspace, next);
  return next;
}

// 【補足】runQwenServe() の戻り値。呼び出し元（commands/serve.ts、fast-path.ts、組み込み利用者）が
// サーバー・URL・ブリッジへアクセスしたり、close() で停止したりするためのハンドル。
export interface RunHandle {
  server: Server;
  url: string;
  bridge: AcpSessionBridge;
  /**
   * Whether the Web Shell UI was actually mounted (assets resolved and
   * `serveWebShell !== false`). The `--open` launcher checks this so it never
   * points a browser at an API-only daemon.
   *
   * 日本語
   * Web Shell UI が実際にマウントされたか（アセットが解決でき、かつ `serveWebShell !== false`）。
   * `--open` ランチャーはこれを確認し、API 専用デーモンをブラウザーで開かないようにする。
   */
  webShellMounted: boolean;
  /**
   * The bearer token the daemon actually authenticates against (already
   * trimmed), or undefined when none is configured. `--open` reads this so the
   * URL it hands the browser always matches the server's value instead of
   * re-deriving it from argv/env.
   *
   * 日本語
   * デーモンが実際に認証に使うベアラートークン（trim 済み）。未設定なら undefined。
   * `--open` はこれを読むので、ブラウザーに渡す URL は argv/env から再導出するのではなく、
   * 常にサーバーの値と一致する。
   */
  resolvedToken?: string;
  /** Resolves when the full REST/Web/ACP runtime has been mounted. （REST/Web/ACP のランタイム全体がマウントされたら解決される Promise） */
  runtimeReady: Promise<void>;
  /** Current primary runtime for callers that must inherit its trust lifetime. （そのトラストの有効期間を引き継ぐ必要がある呼び出し元向けの、現在のプライマリランタイム） */
  getPrimaryWorkspaceRuntime(): WorkspaceRuntime | undefined;
  /**
   * The Local Control service, once the runtime app exists.
   *
   * A getter rather than a field because the runtime app is mounted after the
   * listener is up: at the moment this handle is constructed there is nothing
   * to hand back. Callers await `runtimeReady` first — before that it is
   * undefined, which is also what an API-only daemon returns forever.
   *
   * 日本語
   * ランタイムアプリが存在するようになった後の Local Control サービス。
   *
   * フィールドではなくゲッターなのは、ランタイムアプリがリスナー起動後にマウントされるため: このハンドルを
   * 構築する時点では返すものが無い。呼び出し元は先に `runtimeReady` を await する — それ以前は undefined で、
   * API 専用デーモンでは永遠に undefined を返す。
   */
  getLocalControl(): LocalControlService | undefined;
  /** Resolves when the listener has fully closed and the bridge is drained. （リスナーが完全に閉じ、ブリッジのドレイン（後始末）が終わったら解決される） */
  close(): Promise<void>;
}

// 【補足】「再試行可能な」チャネルワーカー停止エラーを識別するための目印集合。WeakSet なので
// エラーオブジェクトが不要になれば GC で自動的に消える（メモリリークしない）。
const retryableChannelWorkerShutdownErrors = new WeakSet<Error>();

function hasRetryableChannelWorkerShutdownError(error: unknown): boolean {
  if (error instanceof AggregateError) {
    return error.errors.some(hasRetryableChannelWorkerShutdownError);
  }
  return (
    error instanceof Error && retryableChannelWorkerShutdownErrors.has(error)
  );
}

// 【補足】`typeof import('./x.js')` は「そのモジュールの型」だけを取り出す型クエリ。実行時には import せず、
// 遅延読み込み（dynamic import）するモジュールの型を事前に宣言するために使う。
type CoreRuntime = typeof import('./core-runtime.js');
type LiveDiscoveryRuntime = typeof import('./live/discovery.js');
type ProviderConfig = NonNullable<ReturnType<CoreRuntime['findProviderById']>>;
type SettingsRuntime = typeof import('../config/settings.js');
type EnvironmentRuntime = typeof import('../config/environment.js');
type LoadedSettingsAdapterRuntime =
  typeof import('../config/loadedSettingsAdapter.js');
type TrustedFoldersRuntime = typeof import('../config/trustedFolders.js');
type ChannelServicePidfile = {
  readServiceInfo(): ServiceInfo | null;
  writeServeServiceInfo(opts: {
    channels: string[];
    servePid?: number;
    workerPid?: number;
    workers?: ServiceInfoWorker[];
  }): void;
  reserveServeServiceInfo(opts: {
    channels: string[];
    servePid?: number;
  }): void;
  removeServiceInfo(): void;
  removeServeServiceInfo?(servePid?: number): boolean;
};
type ChannelWorkerRuntime = {
  createChannelWorkerSupervisor(
    opts: CreateChannelWorkerSupervisorOptions,
  ): ChannelWorkerSupervisor;
  channelServicePidfile: ChannelServicePidfile;
  loadChannelsConfig: (typeof import('../commands/channel/runtime.js'))['loadChannelsConfig'];
  createChannelWorkerGroup: (typeof import('./channel-worker-group.js'))['createChannelWorkerGroup'];
  createChannelWorkerManager: (
    opts: CreateChannelWorkerManagerOptions,
  ) => ChannelWorkerManager;
  findCliEntryPath(): string;
  resolveWorkerCaCertPath(
    daemonCertPath: string,
    existing: string | undefined,
  ): string;
};

let channelWorkerRuntimePromise: Promise<ChannelWorkerRuntime> | undefined;
// 【補足】チャネルワーカー関連モジュールをまとめて遅延 import する。`??=` は「未設定なら代入」で、
// 2 回目以降は同じ Promise を再利用する（シングルトン的なキャッシュ）。失敗時は undefined に戻して再試行可能にする。
async function loadChannelWorkerRuntime(): Promise<ChannelWorkerRuntime> {
  channelWorkerRuntimePromise ??= Promise.all([
    import('./channel-worker-supervisor.js'),
    import('../commands/channel/pidfile.js'),
    import('../commands/channel/runtime.js'),
    import('../commands/channel/cli-entry-path.js'),
    import('./channel-worker-group.js'),
    import('./channel-worker-manager.js'),
  ])
    .then(
      ([
        supervisor,
        pidfile,
        channelRuntime,
        cliEntryPath,
        workerGroup,
        workerManager,
      ]) => ({
        createChannelWorkerSupervisor: supervisor.createChannelWorkerSupervisor,
        resolveWorkerCaCertPath: supervisor.resolveWorkerCaCertPath,
        channelServicePidfile: pidfile,
        loadChannelsConfig: channelRuntime.loadChannelsConfig,
        createChannelWorkerGroup: workerGroup.createChannelWorkerGroup,
        createChannelWorkerManager: workerManager.createChannelWorkerManager,
        findCliEntryPath: cliEntryPath.findCliEntryPath,
      }),
    )
    .catch((err: unknown) => {
      channelWorkerRuntimePromise = undefined;
      throw err;
    });
  return channelWorkerRuntimePromise;
}

// 【補足】チャネル機能を使わない場合のダミー（Null Object パターン）のスーパーバイザー。
// 何もしない start/stop を持ち、Webhook の受付だけは「ワーカー未起動」エラーにする。
export function createDisabledChannelWorkerSupervisor(): ChannelWorkerSupervisor {
  const snapshot = {
    enabled: false,
    state: 'disabled' as const,
    channels: [],
  };
  return {
    async start() {},
    async stop() {},
    async restart() {
      return { ...snapshot, channels: [] };
    },
    killAllSync() {},
    snapshot: () => ({ ...snapshot, channels: [] }),
    async enqueueWebhookTask() {
      throw new ChannelWebhookEnqueueError(
        'channel_worker_unavailable',
        'Channel worker is not running.',
      );
    },
  };
}

function writeServeChannelReservation(
  channelServicePidfile: ChannelServicePidfile,
  channels: string[],
): void {
  channelServicePidfile.reserveServeServiceInfo({
    channels,
    servePid: process.pid,
  });
}

function channelServicePidfileConflictError(info: ServiceInfo): Error {
  const owner = info.owner === 'serve' ? 'qwen serve' : 'qwen channel start';
  return Object.assign(
    new Error(
      `Channel service is already running under ${owner} (PID ${info.pid}). Stop it before enabling daemon-managed channels.`,
    ),
    { code: 'channel_service_conflict', owner: info.owner, pid: info.pid },
  );
}

function channelServiceStartingConflictError(): Error {
  return Object.assign(
    new Error(
      'Channel service is already starting. Retry after the current startup finishes.',
    ),
    // `starting` distinguishes the transient exclusive-create race (no holder
    // record was ever read) from a real holder conflict, so the boot decline
    // gate does not latch on it — the runtime lease re-check handles the race.
    //
    // 日本語
    // `starting` は、排他的作成の一時的な競合（保持者のレコードを一度も読めていない）と本物の保持者との
    // 競合を区別する。これにより起動時の辞退ゲートがこの状態にラッチ（固定）されない — 競合は
    // ランタイムのリース再確認が処理する。
    { code: 'channel_service_conflict', starting: true },
  );
}

function normalizeInstallModelIds(
  req: ServeAuthProviderInstallRequest,
  provider: ProviderConfig,
  getDefaultModelIds: CoreRuntime['getDefaultModelIds'],
): string[] {
  const fromRequest = req.modelIds
    ?.map((id) => id.trim())
    .filter((id) => id.length > 0);
  const modelIds =
    fromRequest && fromRequest.length > 0
      ? fromRequest
      : getDefaultModelIds(provider);
  return [...new Set(modelIds)];
}

// 【補足】Web UI からの「プロバイダー（LLM の API 提供元）をインストール」要求を、core の
// ProviderSetupInputs（baseUrl・apiKey・モデル ID 一覧など）に変換する。
function buildProviderSetupInputs(
  req: ServeAuthProviderInstallRequest,
  provider: ProviderConfig,
  helpers: {
    getDefaultModelIds: CoreRuntime['getDefaultModelIds'];
    resolveBaseUrl: CoreRuntime['resolveBaseUrl'];
  },
): ProviderSetupInputs {
  const protocol = (req.protocol ?? provider.protocol) as AuthType;
  const baseUrl = helpers.resolveBaseUrl(provider, req.baseUrl);
  return {
    ...(provider.protocolOptions ? { protocol } : {}),
    ...(req.wireApi ? { wireApi: req.wireApi } : {}),
    baseUrl,
    apiKey: req.apiKey.trim(),
    modelIds: normalizeInstallModelIds(
      req,
      provider,
      helpers.getDefaultModelIds,
    ),
    ...(req.advancedConfig ? { advancedConfig: req.advancedConfig } : {}),
  };
}

// 【補足】runQwenServe の依存注入（DI）用オプション。ほぼすべてがテストや組み込み利用者向けの上書きで、
// 省略すると本番用の実装が使われる（Java の DI コンテナではなく、引数オブジェクトで差し替える方式）。
export interface RunQwenServeDeps {
  /** The application launcher owns signals when it supervises other services. （他のサービスも監督するアプリケーションランチャーの場合は、ランチャーがシグナル処理を担う） */
  installSignalHandlers?: boolean;
  managedLocalWeb?: ManagedLocalWebOptions;
  /** Only CLI entrypoints opt into replacing their own daemon process. （自身のデーモンプロセスの置き換え（更新後の再起動）に参加するのは CLI のエントリーポイントだけ） */
  updateRestartArgv?: readonly string[];
  /** Bridge instance; tests inject a fake. Defaults to a fresh real one. （ブリッジのインスタンス。テストは偽物を注入する。既定は新しい本物） */
  bridge?: AcpSessionBridge;
  /** Test/embed override for the plain HTTP server constructor. （素の HTTP サーバーのコンストラクターをテスト/組み込み用に上書きする） */
  httpServerFactory?: (app: Application) => Server;
  /** Test override for resolving `localhost` before authority is derived. （authority を導出する前に `localhost` を名前解決する処理のテスト用上書き） */
  bindHostnameLookup?: (
    hostname: string,
  ) => Promise<{ address: string; family: number }>;
  /**
   * Whether to start the real ACP child eagerly after listen. The ordinary
   * CLI keeps this on; the Managed application starts Local ACP on demand.
   * Tests can disable it to avoid waiting on a real child bridge.
   *
   * 日本語
   * listen 後に本物の ACP 子プロセスを先行起動（eager）するかどうか。通常の CLI はこれを有効にし、
   * Managed アプリケーションは Local ACP を必要時に起動する。テストは本物の子ブリッジを待たないよう無効化できる。
   */
  preheatBridge?: boolean;
  /**
   * Workspace filesystem factory. When omitted, `runQwenServe`
   * constructs one using `boundWorkspace`, `trustedWorkspace`, and a
   * default warning-emit hook. Tests inject a real factory + custom
   * emit to capture audit events.
   *
   * 日本語
   * ワークスペースのファイルシステムのファクトリー。省略時は `runQwenServe` が `boundWorkspace`、
   * `trustedWorkspace`、既定の警告出力フックを使って構築する。テストは本物のファクトリーと独自の emit を
   * 注入して監査イベントを捕捉する。
   */
  fsFactory?: WorkspaceFileSystemFactory;
  /**
   * Trust snapshot for the bound workspace at boot. Drives the
   * `WorkspaceFileSystem`'s `assertTrustedForIntent` gate — read
   * intents always pass; mutating intents (`write`, `edit`) throw
   * `untrusted_workspace` when this is false. Defaults to true:
   * the daemon binds at boot to a workspace the operator
   * explicitly chose, and the trust dialog flow that ungates write
   * permissions in the interactive CLI is not used by the daemon.
   * When omitted, the daemon evaluates the current trust policy and
   * hot-reloads runtime generations as that policy changes. Tests can pin
   * this value to disable hot reload and assert a fixed trust state.
   *
   * 日本語
   * 起動時の対象ワークスペースのトラスト（信頼）スナップショット。`WorkspaceFileSystem` の
   * `assertTrustedForIntent` ゲートを制御する — 読み取り意図は常に通り、変更を伴う意図（`write`、`edit`）は
   * これが false だと `untrusted_workspace` を投げる。既定は true: デーモンは起動時に運用者が明示的に
   * 選んだワークスペースに束縛され、対話型 CLI で書き込み権限を解放するトラストダイアログの流れは
   * デーモンでは使われない。
   * 省略時、デーモンは現在のトラストポリシーを評価し、ポリシーの変化に応じてランタイムの世代（generation）を
   * ホットリロードする。テストはこの値を固定してホットリロードを無効化し、一定のトラスト状態を検証できる。
   * 【注意: 実装との差異】前半の「既定は true」と後半の「省略時はトラストポリシーを評価」が一見矛盾する。
   * 実装上は省略時にポリシー評価＋ホットリロードの経路を通る。
   */
  trustedWorkspace?: boolean;
  /**
   * Audit-emit hook for `fs.access` / `fs.denied`. Defaults to a
   * stderr warning every 100 events so a regression that drops
   * audit emission stays visible in the operator log.
   *
   * 日本語
   * `fs.access` / `fs.denied` 監査イベントの出力フック。既定では 100 イベントごとに stderr へ警告を出し、
   * 監査出力が抜け落ちる退行（regression）が運用ログで目に見えるようにする。
   */
  fsAuditEmit?: (event: BridgeEvent) => void;
  /**
   * Lightweight settings summary already loaded by the serve fast path.
   * Reusing it avoids a second pre-listen settings/env scan.
   *
   * 日本語
   * serve の fast path が既に読み込んだ軽量な settings の要約。
   * 再利用することで、listen 前に settings/env をもう一度走査せずに済む。
   */
  bootSettings?: ServeFastPathSettings;
  /**
   * Pre-resolved daemon debug directory. The full CLI/exported API can pass
   * Storage.getGlobalDebugDir(); the serve fast path intentionally avoids
   * importing core before listen and instead derives this from bootSettings.
   *
   * 日本語
   * 事前に解決済みのデーモンのデバッグディレクトリ。通常の CLI やエクスポートされた API は
   * Storage.getGlobalDebugDir() を渡せる。serve の fast path は listen 前に core を import するのを意図的に避け、
   * 代わりに bootSettings からこれを導出する。
   */
  daemonLogBaseDir?: string;
  /**
   * Internal CLI fast-path mode: resolve once the TCP listener is ready.
   * The default preserves the embedded API contract by resolving only after
   * the runtime bridge and routes are mounted.
   *
   * 日本語
   * CLI 内部の fast-path モード: TCP リスナーの準備ができた時点で解決（resolve）する。
   * 既定では、ランタイムのブリッジとルートがマウントされた後にのみ解決し、組み込み API の契約を保つ。
   */
  resolveOnListen?: boolean;
  /**
   * Internal serve fast-path mode: keep bootstrap /health responsive before
   * starting the heavier runtime graph. A fallback timer still starts runtime
   * when no health probe arrives. Only applies with resolveOnListen.
   *
   * This also moves the failure surface: the discovery record exists before
   * the runtime is built, so a runtime startup failure after this point exits
   * non-zero instead of leaving a listener that never serves. A launcher that
   * waits on the child (`qwen daemon start`) relies on that to fail loud
   * rather than reporting a daemon that is gone.
   *
   * 日本語
   * serve 内部の fast-path モード: 重いランタイムの依存グラフを起動する前に、ブートストラップの /health を
   * 応答可能に保つ。ヘルスプローブが来なくても、フォールバックタイマーがランタイムを起動する。
   * resolveOnListen と併用した場合のみ有効。
   *
   * これは失敗の現れ方も変える: ランタイム構築前にディスカバリーレコード（起動中デーモンの情報ファイル）が
   * 存在するので、この時点以降のランタイム起動失敗は、永遠に応答しないリスナーを残すのではなく
   * 非ゼロ終了になる。子プロセスを待つランチャー（`qwen daemon start`）は、もう存在しないデーモンを
   * 報告するのではなく明確に失敗するために、この挙動に依存している。
   */
  deferRuntimeUntilFirstHealth?: boolean;
  /**
   * Bounds background runtime mounting after the listener is ready. Defaults to
   * QWEN_SERVE_RUNTIME_STARTUP_TIMEOUT_MS, then 120s. Use 0 to disable.
   *
   * 日本語
   * リスナー準備後のバックグラウンドでのランタイムマウントにかける時間の上限。既定は
   * QWEN_SERVE_RUNTIME_STARTUP_TIMEOUT_MS、無ければ 120 秒。0 で無効化。
   */
  runtimeStartupTimeoutMs?: number;
  channelWorkerSupervisorFactory?: (
    opts: CreateChannelWorkerSupervisorOptions,
  ) => ChannelWorkerSupervisor;
  workerTlsTrustVerifier?: typeof verifyWorkerTlsTrust;
  /**
   * Test/embed override for the boot-time certification that the channel
   * worker daemon URL is local to this host. Production refuses a bind the
   * host cannot answer through `assertChannelWorkerDaemonUrlIsLocal`; tests
   * inject a recorder to pin that boot runs the certification before
   * starting workers.
   *
   * 日本語
   * チャネルワーカーのデーモン URL がこのホストのローカルであることを起動時に確認する処理の、テスト/組み込み用上書き。
   * 本番では `assertChannelWorkerDaemonUrlIsLocal` により、このホストが応答できない bind を拒否する。
   * テストは記録用の関数を注入し、ワーカー起動前に起動処理がこの確認を行うことを固定（pin）する。
   */
  channelWorkerUrlCertifier?: typeof assertChannelWorkerDaemonUrlIsLocal;
  channelServicePidfile?: ChannelServicePidfile;
  workspaceRegistrationStore?: WorkspaceRegistrationStore;
  /** Test/embed override; production uses the private user Conversations root. （テスト/組み込み用上書き。本番ではユーザー専用の Conversations ルートを使う） */
  liveConversationWorkspace?: ConversationWorkspace;
  /** Test/embed override; production uses ~/.qwen for the Live Host locator. （テスト/組み込み用上書き。本番では Live Host のロケーターに ~/.qwen を使う） */
  liveDiscoveryStableBaseDir?: string;
  /** Test/embed override for stable Live locator ownership handoff. （安定した Live ロケーターの所有権引き継ぎ（handoff）用のテスト/組み込み上書き） */
  liveDiscoveryRetryDelayMs?: number;
  /** Test/embed override; production uses process.platform. （テスト/組み込み用上書き。本番では process.platform を使う） */
  runtimePlatform?: NodeJS.Platform;
}

// 【補足】listen 後に ACP ブリッジ（エージェント子プロセス）を先行起動するか。明示指定が無ければ、
// vitest 実行中（VITEST_WORKER_ID あり）以外は true。
function shouldPreheatBridge(deps: RunQwenServeDeps): boolean {
  if (deps.preheatBridge !== undefined) return deps.preheatBridge;
  return process.env['VITEST_WORKER_ID'] === undefined;
}

let coreRuntimePromise: Promise<CoreRuntime> | undefined;
function loadCoreRuntime(): Promise<CoreRuntime> {
  coreRuntimePromise ??= import('./core-runtime.js');
  return coreRuntimePromise;
}

let liveDiscoveryRuntimePromise: Promise<LiveDiscoveryRuntime> | undefined;
function loadLiveDiscoveryRuntime(): Promise<LiveDiscoveryRuntime> {
  liveDiscoveryRuntimePromise ??= import('./live/discovery.js');
  return liveDiscoveryRuntimePromise;
}

// 【補足】デーモンログの出力先ディレクトリを決める。優先順位: (1) deps.daemonLogBaseDir の明示指定 →
// (2) 通常経路で runtime ベースディレクトリが既定（~/.qwen）から変更されていれば Storage.getGlobalDebugDir() →
// (3) settings の advanced.runtimeOutputDir → (4) fast path なら resolveDaemonLogBaseDir の既定 →
// (5) core の Storage.getGlobalDebugDir()。fast path（deps.bootSettings あり）では core を import しないよう分岐している。
async function resolveDaemonLogBaseDirForRun(input: {
  deps: RunQwenServeDeps;
  bootSettings: ServeFastPathSettings | undefined;
  boundWorkspace: string;
}): Promise<string> {
  if (input.deps.daemonLogBaseDir) {
    return input.deps.daemonLogBaseDir;
  }
  if (input.deps.bootSettings === undefined) {
    const core = await loadCoreRuntime();
    if (core.Storage.getRuntimeBaseDir() !== core.Storage.getGlobalQwenDir()) {
      return core.Storage.getGlobalDebugDir();
    }
  }
  if (input.bootSettings?.advanced?.runtimeOutputDir !== undefined) {
    return resolveDaemonLogBaseDir(
      input.bootSettings.advanced.runtimeOutputDir,
      input.boundWorkspace,
    );
  }
  if (input.deps.bootSettings !== undefined) {
    return resolveDaemonLogBaseDir(undefined, input.boundWorkspace);
  }
  const core = await loadCoreRuntime();
  return core.Storage.getGlobalDebugDir();
}

let settingsRuntimePromise:
  | Promise<{
      settings: SettingsRuntime;
      environment: EnvironmentRuntime;
      loadedSettingsAdapter: LoadedSettingsAdapterRuntime;
      trustedFolders: TrustedFoldersRuntime;
    }>
  | undefined;
function loadSettingsRuntimeModules(): Promise<{
  settings: SettingsRuntime;
  environment: EnvironmentRuntime;
  loadedSettingsAdapter: LoadedSettingsAdapterRuntime;
  trustedFolders: TrustedFoldersRuntime;
}> {
  settingsRuntimePromise ??= Promise.all([
    import('../config/settings.js'),
    import('../config/environment.js'),
    import('../config/loadedSettingsAdapter.js'),
    import('../config/trustedFolders.js'),
  ]).then(([settings, environment, loadedSettingsAdapter, trustedFolders]) => ({
    settings,
    environment,
    loadedSettingsAdapter,
    trustedFolders,
  }));
  return settingsRuntimePromise;
}

let channelWebhookConfigRuntimePromise:
  | Promise<ChannelWebhookConfigRuntime>
  | undefined;
function loadChannelWebhookConfigRuntime(): Promise<ChannelWebhookConfigRuntime> {
  channelWebhookConfigRuntimePromise ??= Promise.all([
    import('../commands/channel/runtime.js'),
    import('../commands/channel/config-utils.js'),
  ])
    .then(([channelRuntime, configUtils]) => ({
      loadChannelsConfig: channelRuntime.loadChannelsConfig,
      parseChannelWebhookConfig: configUtils.parseChannelWebhookConfig,
    }))
    .catch((err: unknown) => {
      channelWebhookConfigRuntimePromise = undefined;
      throw err;
    });
  return channelWebhookConfigRuntimePromise;
}

// 【補足】listen 後に必要になる重いモジュール群（server.js = Express ルート定義、acp-bridge など）を
// Promise.all で並列に動的 import し、使う関数だけを取り出して返す。起動を速くするための遅延読み込み。
async function loadServeRuntimeModules() {
  const [
    serverModule,
    bridgeModule,
    spawnChannelModule,
    processRegistryModule,
    workspaceModule,
    workspaceTypesModule,
    daemonStatusProviderModule,
    workspaceProvidersStatusModule,
    workspaceSkillsStatusModule,
    totalSessionAdmissionModule,
    loadAdmissionModule,
    workspaceRegistryModule,
    workspaceRuntimeCoordinatorModule,
    promptLedgerModule,
    sessionExecutionEngineSelectorModule,
    managedExecutionEngineModule,
  ] = await Promise.all([
    import('./server.js'),
    import('@qwen-code/acp-bridge/bridge'),
    import('@qwen-code/acp-bridge/spawnChannel'),
    import('@qwen-code/acp-bridge/processRegistry'),
    import('./workspace-service/index.js'),
    import('./workspace-service/types.js'),
    import('./daemon-status-provider.js'),
    import('./workspace-providers-status.js'),
    import('./workspace-skills-status.js'),
    import('./total-session-admission.js'),
    import('./load-admission.js'),
    import('./workspace-registry.js'),
    import('./workspace-runtime-coordinator.js'),
    import('./prompt-terminal-ledger.js'),
    import('./session-execution-engine-selector.js'),
    import('./managed-execution-engine.js'),
  ]);
  return {
    createServeApp: serverModule.createServeApp,
    getActiveSseCount: serverModule.getActiveSseCount,
    resolveBoundWorkspacesFromIdeEnv:
      serverModule.resolveBoundWorkspacesFromIdeEnv,
    resolveBridgeFsFactory: serverModule.resolveBridgeFsFactory,
    createAcpSessionBridge: bridgeModule.createAcpSessionBridge,
    createSpawnChannelFactory: spawnChannelModule.createSpawnChannelFactory,
    daemonAcpNdJsonLimits: spawnChannelModule.DAEMON_ACP_NDJSON_LIMITS,
    ProcessRegistry: processRegistryModule.ProcessRegistry,
    createDaemonWorkspaceService: workspaceModule.createDaemonWorkspaceService,
    WorkspaceSettingsPartialPersistError:
      workspaceTypesModule.WorkspaceSettingsPartialPersistError,
    createDaemonStatusProvider:
      daemonStatusProviderModule.createDaemonStatusProvider,
    createWorkspaceProvidersStatusProvider:
      workspaceProvidersStatusModule.createWorkspaceProvidersStatusProvider,
    createWorkspaceSkillsStatusProvider:
      workspaceSkillsStatusModule.createWorkspaceSkillsStatusProvider,
    createTotalSessionAdmissionController:
      totalSessionAdmissionModule.createTotalSessionAdmissionController,
    createLoadAdmissionMonitor: loadAdmissionModule.createLoadAdmissionMonitor,
    DISABLED_LOAD_ADMISSION_SNAPSHOT:
      loadAdmissionModule.DISABLED_LOAD_ADMISSION_SNAPSHOT,
    createWorkspaceRegistry: workspaceRegistryModule.createWorkspaceRegistry,
    createWorkspaceSessionOwnerIndex:
      workspaceRegistryModule.createWorkspaceSessionOwnerIndex,
    createWorkspaceGenerationGuard:
      workspaceRegistryModule.createWorkspaceGenerationGuard,
    getWorkspaceRuntimeCoordinatorIfSupported:
      workspaceRuntimeCoordinatorModule.getWorkspaceRuntimeCoordinatorIfSupported,
    createPromptLedgerSink: promptLedgerModule.createPromptLedgerSink,
    createPairedExecutionEngines:
      sessionExecutionEngineSelectorModule.createPairedExecutionEngines,
    createManagedExecutionEngine:
      managedExecutionEngineModule.createManagedExecutionEngine,
  };
}

// 【補足】capabilities で広告するセッション上限。未指定なら既定値、0/Infinity は「無制限」を表す null。
function advertisedMaxSessions(value: number | undefined): number | null {
  if (value === undefined) return DEFAULT_MAX_SESSIONS;
  if (value === 0 || value === Number.POSITIVE_INFINITY) return null;
  return value;
}

function advertisedMaxPendingPromptsPerSession(
  value: number | undefined,
): number | null {
  if (value === undefined) return DEFAULT_MAX_PENDING_PROMPTS_PER_SESSION;
  if (value === 0 || value === Number.POSITIVE_INFINITY) return null;
  return value;
}

// 【補足】タイムアウト値の正規化。正の有限値なら setTimeout の上限で丸め、それ以外は 0（無効）。
function channelIdleTimeoutMs(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.min(value, MAX_TIMEOUT_MS)
    : 0;
}

function sessionIdleTimeoutMs(value: number | undefined): number {
  return value !== undefined
    ? channelIdleTimeoutMs(value)
    : DEFAULT_SESSION_IDLE_TIMEOUT_MS;
}

function sessionPromptSettledCloseGraceMs(value: number | undefined): number {
  return value !== undefined
    ? channelIdleTimeoutMs(value)
    : DEFAULT_SESSION_PROMPT_SETTLED_CLOSE_GRACE_MS;
}

// 【補足】クライアントに広告する機能フラグ（features）一覧を作る。/capabilities 応答で使われ、
// Web UI などはこれを見て使える機能を判断する。
function currentServeFeaturesForRunQwenServe(
  opts: ServeOptions,
  sessionShellCommandEnabled: boolean,
  sessionArtifactsPersistenceAvailable: boolean,
  workspaceRuntimeAvailable: boolean,
  currentSessionSchedulingAvailable: boolean,
  env: Readonly<Record<string, string | undefined>>,
  nativeDirectoryPickerAvailable: boolean,
  localPathOpenAvailable: boolean,
  localTerminalOpenAvailable: boolean,
): string[] {
  return getAdvertisedServeFeatures(undefined, {
    requireAuth: opts.requireAuth === true,
    mcpPoolActive: opts.mcpPoolActive !== false,
    externalToolGuardActive: opts.externalToolGuard?.mode === 'required',
    allowOriginActive:
      opts.allowOrigins !== undefined && opts.allowOrigins.length > 0,
    ...(opts.promptDeadlineMs !== undefined
      ? { promptDeadlineMs: opts.promptDeadlineMs }
      : {}),
    ...(opts.writerIdleTimeoutMs !== undefined
      ? { writerIdleTimeoutMs: opts.writerIdleTimeoutMs }
      : {}),
    persistSettingAvailable: true,
    modelPreferencesAvailable:
      opts.profile !== 'hosted-harness' && !opts.experimentalPairedEngines,
    userSkillActivationAvailable: true,
    sessionShellCommandEnabled,
    sessionArtifactsPersistenceAvailable,
    sessionGenerationAvailable: true,
    sessionBtwStreamAvailable: true,
    currentSessionSchedulingAvailable,
    workspaceGenerationAvailable: true,
    rateLimit: opts.rateLimit === true,
    reloadAvailable: true,
    channelReloadAvailable: opts.channelSelection !== undefined,
    channelControlAvailable: true,
    channelManagementAvailable: true,
    persistentWorkspaceRegistrationAvailable: true,
    workspaceRuntimeRemovalAvailable: true,
    workspaceDirectoriesAvailable: opts.experimentalPairedEngines !== true,
    // Advertise the same host-conditional and WS feature flags as the runtime
    // path (serve-features.ts) so the bootstrap `/capabilities` window doesn't
    // briefly under-report them.
    //
    // 日本語
    // ランタイム側の経路（serve-features.ts）と同じホスト依存・WS 関連の機能フラグを広告し、
    // ブートストラップ中の `/capabilities` が一時的に過少報告しないようにする。
    nativeDirectoryPickerAvailable,
    workspaceRuntimeAvailable,
    localPathOpenAvailable,
    localTerminalOpenAvailable,
    // The production wiring below always registers these, so the bootstrap
    // envelope must not under-report them either — the runtime envelope
    // serves all five once the app is up.
    //
    // 日本語
    // 下の本番配線では常にこれらを登録するので、ブートストラップの応答もそれらを過少報告してはならない
    // — アプリが起動すればランタイム側の応答は 5 つすべてを提供する。
    dynamicWorkspaceRegistrationAvailable: true,
    scratchWorkspaceRegistrationAvailable: true,
    gitWorkspaceCloneAvailable: isGitAvailable(),
    standaloneSessionsAvailable: true,
    workspaceTrustHotReloadAvailable: true,
    acpHttpEnabled:
      opts.profile !== 'hosted-harness' &&
      resolveAcpHttpEnabled(env as NodeJS.ProcessEnv),
    clientMcpOverWsEnabled: opts.clientMcpOverWs === true,
    cdpTunnelOverWsEnabled: opts.cdpTunnelOverWs === true,
    browserAutomationMcpAvailable: isBrowserAutomationMcpAvailable(opts, env),
  });
}

// 【補足】ランタイム準備前（ブートストラップ中）に /capabilities で返す応答（CapabilitiesEnvelope）を作る。
// プロトコルバージョン、機能フラグ、パーミッションポリシー、各種上限値などを含む。
function createBootstrapCapabilities(input: {
  opts: ServeOptions;
  boundWorkspace: string;
  qwenCodeVersion?: string;
  sessionShellCommandEnabled: boolean;
  sessionArtifactsPersistenceAvailable: boolean;
  workspaceRuntimeAvailable: boolean;
  currentSessionSchedulingAvailable: boolean;
  permissionPolicy: PermissionPolicy | undefined;
  env: Readonly<Record<string, string | undefined>>;
  nativeDirectoryPickerAvailable: boolean;
  localPathOpenAvailable: boolean;
  localTerminalOpenAvailable: boolean;
}): CapabilitiesEnvelope {
  return {
    v: CAPABILITIES_SCHEMA_VERSION,
    protocolVersions: getServeProtocolVersions(),
    ...(input.qwenCodeVersion
      ? { qwenCodeVersion: input.qwenCodeVersion }
      : {}),
    mode: input.opts.mode,
    features: currentServeFeaturesForRunQwenServe(
      input.opts,
      input.sessionShellCommandEnabled,
      input.sessionArtifactsPersistenceAvailable,
      input.workspaceRuntimeAvailable,
      input.currentSessionSchedulingAvailable,
      input.env,
      input.nativeDirectoryPickerAvailable,
      input.localPathOpenAvailable,
      input.localTerminalOpenAvailable,
    ),
    modelServices: [],
    workspaceCwd: input.boundWorkspace,
    transports: ['rest'],
    policy: { permission: input.permissionPolicy ?? 'first-responder' },
    limits: {
      maxRegisteredWorkspaces: input.opts.maxRegisteredWorkspaces,
      maxChannelControlWorkspaces: MAX_CHANNEL_CONTROL_WORKSPACES,
      ...(input.opts.maxTotalSessions !== undefined
        ? {
            maxSessionsPerWorkspace: advertisedMaxSessions(
              input.opts.maxSessions,
            ),
            maxTotalSessions: positiveFiniteOrNull(input.opts.maxTotalSessions),
          }
        : {}),
      maxPendingPromptsPerSession: advertisedMaxPendingPromptsPerSession(
        input.opts.maxPendingPromptsPerSession,
      ),
      sessionRestoreTimeoutMs: resolveSessionRestoreTimeoutMs(input.opts),
    },
  };
}

// 【補足】--rate-limit 有効時に、各レート上限（prompt/mutation/read）が正の整数か、ウィンドウ幅が
// 1000ms 以上の整数かを起動時に検証する。不正なら TypeError で起動を失敗させる。
function validateRateLimitOptions(opts: ServeOptions): void {
  if (opts.rateLimit !== true) return;
  for (const [name, value] of [
    ['rateLimitPrompt', opts.rateLimitPrompt],
    ['rateLimitMutation', opts.rateLimitMutation],
    ['rateLimitRead', opts.rateLimitRead],
  ] as const) {
    if (
      value !== undefined &&
      (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0)
    ) {
      throw new TypeError(
        `Invalid ${name}: ${value}. Must be a positive integer.`,
      );
    }
  }
  if (
    opts.rateLimitWindowMs !== undefined &&
    (!Number.isFinite(opts.rateLimitWindowMs) ||
      !Number.isInteger(opts.rateLimitWindowMs) ||
      opts.rateLimitWindowMs < 1000)
  ) {
    throw new TypeError(
      `Invalid rateLimitWindowMs: ${opts.rateLimitWindowMs}. Must be an integer >= 1000.`,
    );
  }
}

// 【補足】ブリッジ本体がまだ無い（起動中）段階でも参照を渡せるよう、Proxy（JavaScript の動的プロキシ。
// Java の java.lang.reflect.Proxy に近い）で包んだ AcpSessionBridge を返す。プロパティアクセスのたびに
// getBridge() で本物を取り出し、まだ無ければ「起動中」または起動失敗のエラーを投げる。
// メソッドは bind(bridge) して this が本物を指すようにしている。
export function createLazyBridgeProxy(
  getBridge: () => AcpSessionBridge | undefined,
  getStartupError: () => string | undefined = () => undefined,
): AcpSessionBridge {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        const bridge = getBridge();
        if (!bridge) {
          const startupError = getStartupError();
          if (startupError) {
            throw new Error(
              `Daemon bridge runtime is not available: ${startupError}`,
            );
          }
          throw new Error('Daemon bridge runtime is still starting.');
        }
        const value = Reflect.get(bridge, prop, bridge) as unknown;
        return typeof value === 'function' ? value.bind(bridge) : value;
      },
    },
  ) as AcpSessionBridge;
}

// 【補足】ランタイム起動タイムアウトの解決。優先順位: 引数の上書き → 環境変数
// QWEN_SERVE_RUNTIME_STARTUP_TIMEOUT_MS → 既定 120 秒。"0" は無効化、不正値は既定値に戻す。
export function resolveRuntimeStartupTimeoutMs(
  override: number | undefined,
): number {
  if (override !== undefined) {
    return Number.isFinite(override) && override > 0 ? override : 0;
  }
  const raw = process.env[RUNTIME_STARTUP_TIMEOUT_ENV];
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_RUNTIME_STARTUP_TIMEOUT_MS;
  }
  const trimmed = raw.trim();
  if (trimmed === '0') return 0;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? parsed
    : DEFAULT_RUNTIME_STARTUP_TIMEOUT_MS;
}

// 【補足】シャットダウン時に、進行中のランタイム起動（runtimeStarting）の完了を最大 timeoutMs まで待つ。
// 時間切れなら警告を出して先へ進み、リスナーのクローズが永久に止まらないようにする。
export async function waitForRuntimeStartingForShutdown(
  runtimeStarting: Promise<void> | undefined,
  daemonLog: Pick<DaemonLogger, 'warn'>,
  timeoutMs = SHUTDOWN_FORCE_CLOSE_MS,
): Promise<void> {
  if (!runtimeStarting) return;

  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    runtimeStarting,
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        daemonLog.warn(
          `${timeoutMs}ms runtime-startup wait reached during shutdown; continuing listener close`,
        );
        resolve();
      }, timeoutMs);
      timer.unref();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// 【補足】ブートストラップ（ランタイム準備前）の段階でも応答するパス。それ以外のパスは
// ランタイム準備完了まで 503（起動中）を返すか、ランタイム起動を待つ。
const BOOTSTRAP_HEALTH_PATH = '/health';
const BOOTSTRAP_CAPABILITIES_PATH = '/capabilities';
const BOOTSTRAP_DAEMON_STATUS_PATH = '/daemon/status';
const BOOTSTRAP_SERVE_PATHS = new Set([
  BOOTSTRAP_HEALTH_PATH,
  BOOTSTRAP_CAPABILITIES_PATH,
  BOOTSTRAP_DAEMON_STATUS_PATH,
]);

const RUNTIME_STARTUP_FAILED_ENVELOPE = {
  error: 'Daemon runtime failed to start',
  code: 'daemon_runtime_failed',
} as const;
const RUNTIME_STARTUP_STARTING_ENVELOPE = {
  error: 'Daemon runtime is still starting',
  code: 'daemon_runtime_starting',
} as const;

function runtimeStartupEnvelope(runtimeError: string | undefined) {
  return runtimeError
    ? RUNTIME_STARTUP_FAILED_ENVELOPE
    : RUNTIME_STARTUP_STARTING_ENVELOPE;
}

// 【補足】ランタイム準備前に使う最小限の Express アプリを作る。/health・/capabilities・/daemon/status
// だけを応答し、それ以外は 503（起動中/起動失敗）を返す。ミドルウェアの順序（Host 許可リスト →
// 同一オリジン確認 → CORS → ベアラー認証）は本番アプリ（server.ts の createServeApp）と揃えている。
// ループバック bind かつ認証必須でない場合のみ、/health を認証前に公開する。
function createBootstrapServeApp(input: {
  opts: ServeOptions;
  getPort: () => number;
  boundWorkspace: string;
  startup: DaemonStartupSnapshot;
  daemonLog: DaemonLogger;
  qwenCodeVersion?: string;
  sessionShellCommandEnabled: boolean;
  sessionArtifactsPersistenceAvailable: boolean;
  workspaceRuntimeAvailable: boolean;
  currentSessionSchedulingAvailable: boolean;
  permissionPolicy: PermissionPolicy | undefined;
  multiWorkspaceCapabilitiesRequireRuntime: boolean;
  getRuntimeError: () => string | undefined;
  getChannelWorkerSnapshot: () => ReturnType<
    ChannelWorkerSupervisor['snapshot']
  >;
  getChannelWorkerSnapshots: () => ChannelWorkerGroupSnapshot[];
  getChannelRestoreFailures: () => readonly ChannelRestoreFailure[];
  onHealthServed?: () => void;
}): Application {
  const {
    opts,
    getPort,
    boundWorkspace,
    startup,
    daemonLog,
    qwenCodeVersion,
    sessionShellCommandEnabled,
    sessionArtifactsPersistenceAvailable,
    workspaceRuntimeAvailable,
    currentSessionSchedulingAvailable,
    permissionPolicy,
    multiWorkspaceCapabilitiesRequireRuntime,
    getRuntimeError,
    getChannelWorkerSnapshot,
    getChannelWorkerSnapshots,
    getChannelRestoreFailures,
    onHealthServed,
  } = input;
  const app = express();
  // The probe stats `/dev/console` (macOS) or scans `PATH` for `zenity`
  // (Linux), and both bootstrap endpoints below rebuild their envelope per
  // request, so evaluate it once here — the runtime path likewise probes once,
  // at `createApp` time (server.ts).
  //
  // 日本語
  // このプローブは `/dev/console` を stat（macOS）するか、`PATH` から `zenity` を探す（Linux）。下の 2 つの
  // ブートストラップ用エンドポイントはリクエストごとに応答を作り直すので、ここで一度だけ評価する —
  // ランタイム側の経路も同様に、`createApp` 時（server.ts）に一度だけプローブする。
  const nativeDirectoryPickerAvailable = isNativeDirectoryPickerAvailable();
  const localPathOpenAvailable = isLocalPathOpenAvailable();
  const localTerminalOpenAvailable = isLocalTerminalAvailable();

  installSelfOriginStripMiddleware(app, getPort, opts.hostname);
  // Same admission order as the runtime app (createServeApp): Host gate, then
  // the remote same-origin check, then the CORS wall — so a request gets the
  // same reject body in every boot phase.
  //
  // 日本語
  // ランタイムアプリ（createServeApp）と同じ受け入れ順序: Host ゲート、次にリモートの同一オリジン確認、
  // 次に CORS の壁 — これにより、どの起動段階でもリクエストは同じ拒否レスポンスを受け取る。
  app.use(hostAllowlist(opts.hostname, getPort));
  installRemoteSelfOriginMiddleware(app, opts.hostname, opts.token);
  if (opts.allowOrigins && opts.allowOrigins.length > 0) {
    app.use(allowOriginCors(parseAllowOriginPatterns(opts.allowOrigins)));
  } else {
    app.use(denyBrowserOriginCors);
  }
  if (opts.profile === 'hosted-harness') {
    app.use((req, res, next) => {
      if (req.path === '/health' || req.path === '/capabilities') next();
      else res.sendStatus(404);
    });
  }

  const healthHandler = (req: Request, res: Response): void => {
    const runtimeError = getRuntimeError();
    if (runtimeError !== undefined) {
      res.status(503).json({
        status: 'degraded',
        error: runtimeError,
      });
      return;
    }

    if (onHealthServed) {
      res.once('finish', onHealthServed);
    }
    if (isDeepHealthQuery(req.query['deep'])) {
      res.setHeader('Retry-After', '1');
      res.status(503).json({ status: 'degraded', reason: 'bootstrap' });
      return;
    }
    res.status(200).json({ status: 'ok' });
  };
  const loopback = isLoopbackBind(opts.hostname);
  const exposeHealthPreAuth = loopback && !opts.requireAuth;
  if (exposeHealthPreAuth) {
    app.get(BOOTSTRAP_HEALTH_PATH, healthHandler);
  }

  app.use(bearerAuth(opts.token));

  if (!exposeHealthPreAuth) {
    app.get(BOOTSTRAP_HEALTH_PATH, healthHandler);
  }

  app.get(BOOTSTRAP_CAPABILITIES_PATH, (_req: Request, res: Response): void => {
    if (opts.profile === 'hosted-harness') {
      res.setHeader('Retry-After', '1');
      res.status(503).json({ error: 'Hosted Harness is starting.' });
      return;
    }
    if (multiWorkspaceCapabilitiesRequireRuntime) {
      const runtimeError = getRuntimeError();
      if (runtimeError === undefined) {
        res.setHeader('Retry-After', '1');
      }
      res.status(503).json(runtimeStartupEnvelope(runtimeError));
      return;
    }
    res.status(200).json(
      createBootstrapCapabilities({
        opts,
        boundWorkspace,
        qwenCodeVersion,
        sessionShellCommandEnabled,
        sessionArtifactsPersistenceAvailable,
        workspaceRuntimeAvailable,
        currentSessionSchedulingAvailable,
        permissionPolicy,
        env: process.env,
        nativeDirectoryPickerAvailable,
        localPathOpenAvailable,
        localTerminalOpenAvailable,
      }),
    );
  });

  app.get(BOOTSTRAP_DAEMON_STATUS_PATH, (req: Request, res: Response): void => {
    const detail = parseDaemonStatusDetail(req.query['detail']);
    if (!detail.ok || !detail.detail) {
      res.status(400).json({
        error: 'detail must be one of: summary, full',
        code: 'invalid_detail',
      });
      return;
    }
    const runtimeError = getRuntimeError();
    // Same gate the runtime applies (see runQwenServeImpl): pinned journal
    // flags or a budget with no usable pool disable growth, so the
    // bootstrap response matches what the runtime will wire.
    //
    // 日本語
    // ランタイムが適用するのと同じゲート（runQwenServeImpl を参照）: ジャーナルのフラグが固定されているか、
    // 使えるプールの無い予算の場合は伸長（growth）を無効にする。これでブートストラップの応答がランタイムの
    // 配線と一致する。
    const bootstrapJournalGrowthPoolMb =
      opts.daemonMemoryBudget !== undefined
        ? serveJournalGrowthPoolMb({
            budget: opts.daemonMemoryBudget,
            maxJournalEvents: opts.maxJournalEvents,
            maxJournalBytes: opts.maxJournalBytes,
          })
        : 0;
    const channelWorker = getChannelWorkerSnapshot();
    const channelWorkers = getChannelWorkerSnapshots();
    const runtimeFailed = runtimeError !== undefined;
    const issue: DaemonStatusIssue = runtimeError
      ? {
          code: 'daemon_runtime_failed',
          severity: 'error',
          message: runtimeError,
        }
      : {
          code: 'daemon_runtime_starting',
          severity: 'warning',
          message: 'Daemon runtime is still starting.',
        };
    const daemonLogStatus = daemonLog.getStatus();
    const issues: DaemonStatusIssue[] = [issue];
    // Boot restore records are written before the runtime app exists, and
    // this route never waits for it, so this is the only response that can
    // carry them during the cold window.
    //
    // 日本語
    // 起動時の復元レコードはランタイムアプリができる前に書かれ、このルートはランタイムを待たないので、
    // コールドスタート中にそれらを運べるのはこの応答だけ。
    pushChannelRestoreIssues(issues, getChannelRestoreFailures());
    if (daemonLogStatus.health === 'degraded') {
      issues.push({
        code: 'daemon_log_degraded',
        severity: 'warning',
        message:
          'Daemon file logging is degraded; inspect full status for details.',
      });
    }
    const response: DaemonStatusResponse = {
      v: 1,
      detail: detail.detail,
      generatedAt: new Date().toISOString(),
      status: runtimeFailed ? 'error' : 'warning',
      issues,
      daemon: {
        pid: process.pid,
        uptimeMs: Math.round(process.uptime() * 1000),
        mode: opts.mode,
        workspaceCwd: boundWorkspace,
        startup: {
          ...startup,
          preheat: { ...startup.preheat },
        },
        ...(qwenCodeVersion ? { qwenCodeVersion } : {}),
        ...(daemonLog.getDaemonId()
          ? { daemonId: daemonLog.getDaemonId() }
          : {}),
        runId: daemonLogStatus.runId,
        logMode: daemonLogStatus.mode,
        logHealth: daemonLogStatus.health,
        ...(detail.detail === 'full' && daemonLog.getLogPath()
          ? { logPath: daemonLog.getLogPath() }
          : {}),
        ...(detail.detail === 'full'
          ? {
              logIssues: daemonLogStatus.issues,
              logDroppedRecords: daemonLogStatus.droppedRecords,
              logDroppedBytes: daemonLogStatus.droppedBytes,
            }
          : {}),
      },
      security: {
        tokenConfigured: Boolean(opts.token),
        requireAuth: opts.requireAuth === true,
        loopbackBind: loopback,
        allowOriginConfigured:
          opts.allowOrigins !== undefined && opts.allowOrigins.length > 0,
        allowOriginMode: allowOriginMode(opts.allowOrigins),
        sessionShellCommandEnabled,
      },
      limits: {
        maxRegisteredWorkspaces: opts.maxRegisteredWorkspaces!,
        maxChannelControlWorkspaces: MAX_CHANNEL_CONTROL_WORKSPACES,
        maxSessions: advertisedMaxSessions(opts.maxSessions),
        maxTotalSessions: positiveFiniteOrNull(opts.maxTotalSessions),
        maxPendingPromptsPerSession: advertisedMaxPendingPromptsPerSession(
          opts.maxPendingPromptsPerSession,
        ),
        listenerMaxConnections: listenerMaxConnections(opts.maxConnections),
        maxSseConnections: sseMaxConnections(
          opts.maxConnections,
          opts.maxSseConnections,
        ),
        maxSseConnectionsPerListener: sseListenerCapsForStatus(
          opts.maxConnections,
          opts.maxSseConnections,
        ),
        eventRingSize: opts.eventRingSize ?? DEFAULT_RING_SIZE,
        eventRingMaxBytes: opts.eventRingMaxBytes!,
        compactedReplayMaxBytes:
          opts.compactedReplayMaxBytes ?? DEFAULT_COMPACTED_REPLAY_MAX_BYTES,
        maxJournalEvents: opts.maxJournalEvents ?? DEFAULT_MAX_JOURNAL_EVENTS,
        maxJournalBytes: opts.maxJournalBytes ?? DEFAULT_MAX_JOURNAL_BYTES,
        promptDeadlineMs: positiveFiniteOrNull(opts.promptDeadlineMs),
        writerIdleTimeoutMs: positiveFiniteOrNull(
          resolveWriterIdleBudgetMs(opts.writerIdleTimeoutMs),
        ),
        channelIdleTimeoutMs: channelIdleTimeoutMs(opts.channelIdleTimeoutMs),
        sessionIdleTimeoutMs: sessionIdleTimeoutMs(opts.sessionIdleTimeoutMs),
        sessionPromptSettledCloseGraceMs: sessionPromptSettledCloseGraceMs(
          opts.sessionPromptSettledCloseGraceMs,
        ),
        acpConnectionCap: null,
        acpPreAttachMaxFramesPerStream: null,
        acpPreAttachMaxFramesPerConnection: null,
        acpPreAttachMaxFramesGlobal: null,
        acpPreAttachMaxPayloadBytesPerConnection: null,
        acpPreAttachMaxPayloadBytesGlobal: null,
        // No child-heap policy during bootstrap: it is built with the
        // runtime, so `enforced` is correctly false and `childHeap` null in
        // this window even when the flag says `enforce`.
        //
        // 日本語
        // ブートストラップ中は子プロセスのヒープポリシーが無い: それはランタイムと一緒に作られるので、
        // フラグが `enforce` でも、この期間は `enforced` が正しく false、`childHeap` は null になる。
        memory: toDaemonStatusMemoryLimits(
          opts.daemonMemoryBudget,
          undefined,
          bootstrapJournalGrowthPoolMb > 0
            ? {
                poolBytes: bootstrapJournalGrowthPoolMb * 1024 * 1024,
                hardCapBytes: JOURNAL_GROWTH_HARD_CAP_BYTES,
                baselineMaxEvents:
                  opts.maxJournalEvents ?? DEFAULT_MAX_JOURNAL_EVENTS,
                baselineMaxBytes:
                  opts.maxJournalBytes ?? DEFAULT_MAX_JOURNAL_BYTES,
              }
            : null,
        ),
      },
      capabilities: {
        protocolVersions: getServeProtocolVersions(),
        features: currentServeFeaturesForRunQwenServe(
          opts,
          sessionShellCommandEnabled,
          sessionArtifactsPersistenceAvailable,
          workspaceRuntimeAvailable,
          currentSessionSchedulingAvailable,
          process.env,
          nativeDirectoryPickerAvailable,
          localPathOpenAvailable,
          localTerminalOpenAvailable,
        ),
      },
      runtime: {
        loading: runtimeError === undefined,
        ...(runtimeError ? { error: runtimeError } : {}),
        sessions: { active: 0 },
        permissions: {
          pending: 0,
          policy: permissionPolicy ?? 'first-responder',
        },
        channel: { live: false },
        channelWorker,
        ...(channelWorkers.length > 0 ? { channelWorkers } : {}),
        transport: {
          restSseActive: 0,
          streamOccupancy: getSseOccupancy(),
          acp: {
            enabled: false,
            connections: 0,
            connectionStreams: 0,
            sessionStreams: 0,
            sseStreams: 0,
            wsStreams: 0,
            pendingClientRequests: 0,
            preAttach: {
              bufferedConnectionFrames: 0,
              bufferedSessionFrames: 0,
              pendingDeliveryFrames: 0,
              usedFrames: 0,
              usedBytes: 0,
              highWaterFrames: 0,
              highWaterBytes: 0,
              guardFailures: 0,
            },
          },
        },
        rateLimit: {
          enabled: opts.rateLimit === true,
          rejectedSinceStart: {
            prompt: 0,
            mutation: 0,
            read: 0,
          },
        },
        activity: {
          activePrompts: 0,
          pendingPrompts: 0,
          queuedPrompts: 0,
          lastActivityAt: null,
          idleSinceMs: null,
        },
        process: process.memoryUsage(),
      },
      ...(detail.detail === 'full'
        ? {
            full: {
              sessions: [],
              acpMounts: [],
              acpConnections: [],
              workspace: {},
              auth: {
                supportedDeviceFlowProviders: [],
                pendingDeviceFlowCount: 0,
              },
            },
          }
        : {}),
    };

    res.status(200).json(response);
  });

  app.use((_req: Request, res: Response): void => {
    res.status(503).json(runtimeStartupEnvelope(getRuntimeError()));
  });

  return app;
}

// 【補足】外側の Express アプリ。各リクエストを「ランタイムアプリがあればそちら、無ければブートストラップアプリ」
// へ振り分ける。waitForDeferredRuntimeRoutes 有効時は、ブートストラップ外のルートへのリクエストで
// ランタイム起動を開始（startRuntime）し、runtimeReady を待ってからランタイムアプリへ渡す。
// 待つ前に認証ゲート（通常はベアラー、Webhook は Webhook 用シークレット）を通し、未認証の相手が
// 重いランタイム起動を引き起こせないようにしている。
function createDelegatingServeApp(
  bootstrapApp: Application,
  getRuntimeApp: () => Application | undefined,
  options: {
    waitForDeferredRuntimeRoutes?: boolean;
    startRuntime?: () => boolean;
    runtimeReady?: Promise<void>;
    authenticateDeferredRuntimeRequest?: RequestHandler;
    authenticateDeferredChannelWebhookRequest?: RequestHandler;
    isPreAuthRequest?: (req: Request) => boolean | Promise<boolean>;
  } = {},
): Application {
  const app = express();
  app.use((req: Request, res: Response, next: NextFunction) => {
    const dispatch = async (): Promise<void> => {
      let target = getRuntimeApp();
      if (
        !target &&
        options.waitForDeferredRuntimeRoutes === true &&
        !isBootstrapServeRoute(req) &&
        !isCorsPreflightRequest(req) &&
        options.startRuntime &&
        options.runtimeReady
      ) {
        const waitStartedAt = performance.now();
        const timing: DeferredRuntimeRequestTiming = {
          startedAt: new Date(),
          path: 'joined',
        };
        const webhookRequest = isChannelWebhookRequest(req);
        const authGate = webhookRequest
          ? (options.authenticateDeferredChannelWebhookRequest ??
            options.authenticateDeferredRuntimeRequest)
          : options.authenticateDeferredRuntimeRequest;
        // A rejecting predicate must not 500 every deferred request —
        // fail closed to the bearer gate instead.
        //
        // 日本語
        // 判定関数が reject しても、遅延中のリクエストすべてを 500 にしてはならない —
        // 代わりにベアラー認証ゲートへ安全側（fail closed）で倒す。
        const preAuthExempted =
          authGate !== undefined &&
          (await Promise.resolve(options.isPreAuthRequest?.(req)).catch(
            () => false,
          )) === true;
        if (authGate && !preAuthExempted) {
          if (!runSynchronousRequestGate(authGate, req, res, next)) {
            return;
          }
        }
        setDeferredRuntimeRequestTiming(req, timing);
        if (options.startRuntime()) {
          timing.path = 'started_on_request';
        }
        try {
          await options.runtimeReady;
        } catch {
          if (preAuthExempted) {
            // The bootstrap app serves the failure envelope only behind its
            // bearer gate, which a pre-auth navigation cannot pass — answer
            // here so the browser sees the startup failure, not a 401.
            //
            // 日本語
            // ブートストラップアプリは失敗の応答をベアラー認証ゲートの後ろでしか返さず、認証前のナビゲーションは
            // そのゲートを通れない — ここで応答し、ブラウザーに 401 ではなく起動失敗を見せる。
            res.status(503).json(RUNTIME_STARTUP_FAILED_ENVELOPE);
            return;
          }
          // Fall through to the bootstrap app so it can report the startup error.
          // ブートストラップアプリにフォールスルーし、そちらで起動エラーを報告させる。
        } finally {
          timing.waitMs =
            Math.round((performance.now() - waitStartedAt) * 100) / 100;
        }
        target = getRuntimeApp();
      }
      const handler = (target ?? bootstrapApp) as unknown as (
        req: Request,
        res: Response,
        next: NextFunction,
      ) => void;
      handler(req, res, next);
    };
    void dispatch().catch(next);
  });
  return app;
}

function isBootstrapServeRoute(req: Request): boolean {
  const path =
    req.path.length > 1 && req.path.endsWith('/')
      ? req.path.slice(0, -1)
      : req.path;
  return BOOTSTRAP_SERVE_PATHS.has(path);
}

function isChannelWebhookRequest(req: Request): boolean {
  return (
    req.method === 'POST' &&
    /^\/channels\/[^/]+\/webhooks\/[^/]+\/?$/u.test(req.path)
  );
}

// 【補足】ランタイム準備前に届いたチャネル Webhook（POST /channels/:name/webhooks/:source）を認証する
// ミドルウェア。チャネル設定から Webhook シークレットを読み、`x-qwen-webhook-secret` ヘッダーと照合する。
function createDeferredChannelWebhookAuth(
  resolveSource: (channelName: string) => ChannelWebhookConfigSource,
  runtime: ChannelWebhookConfigRuntime,
  daemonLog: Pick<DaemonLogger, 'warn'>,
): RequestHandler {
  return (req, res, next) => {
    const match = /^\/channels\/([^/]+)\/webhooks\/([^/]+)\/?$/u.exec(req.path);
    const channelName = decodeDeferredWebhookPathSegment(match?.[1]);
    const source = decodeDeferredWebhookPathSegment(match?.[2]);
    if (!channelName || !source) {
      daemonLog.warn('deferred webhook auth failed', {
        channelName: channelName ?? 'unknown',
        source: source ?? 'unknown',
        reason: 'invalid webhook path',
      });
      res.status(401).json({ error: 'Invalid webhook secret' });
      return;
    }

    const configSource = resolveSource(channelName);
    const secret = readDeferredWebhookSecret(
      runtime,
      configSource.workspaceCwd,
      channelName,
      source,
      configSource.env,
    );
    if (!matchesWebhookSecret(req.get('x-qwen-webhook-secret'), secret)) {
      daemonLog.warn('deferred webhook auth failed', {
        channelName,
        source,
        reason: secret ? 'secret mismatch' : 'source not configured',
      });
      res.status(401).json({ error: 'Invalid webhook secret' });
      return;
    }

    next();
  };
}

function decodeDeferredWebhookPathSegment(
  segment: string | undefined,
): string | undefined {
  if (segment === undefined) return undefined;
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

function readDeferredWebhookSecret(
  runtime: ChannelWebhookConfigRuntime,
  workspace: string,
  channelName: string,
  source: string,
  env?: Readonly<Record<string, string | undefined>>,
): string | undefined {
  try {
    const rawConfig = runtime.loadChannelsConfig(workspace)[channelName];
    if (typeof rawConfig !== 'object' || rawConfig === null) {
      return undefined;
    }
    return runtime.parseChannelWebhookConfig(
      channelName,
      rawConfig as Record<string, unknown>,
      env,
    )?.sources[source]?.secret;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    writeStderrLine(
      `[webhook-secret] failed to read deferred webhook secret for ${sanitizeLogText(channelName, 128)}/${sanitizeLogText(source, 128)}: ${sanitizeLogText(reason, 512)}`,
    );
    return undefined;
  }
}

// 【補足】Webhook シークレットの比較。両方を SHA-256 にしてから timingSafeEqual で比較することで、
// 長さの違いでも例外にならず、比較時間から秘密を推測するタイミング攻撃も防ぐ。
function matchesWebhookSecret(
  candidate: string | undefined,
  expected: string | undefined,
): boolean {
  if (
    typeof candidate !== 'string' ||
    typeof expected !== 'string' ||
    expected.length === 0
  ) {
    return false;
  }

  const expectedDigest = createHash('sha256').update(expected).digest();
  const candidateDigest = createHash('sha256').update(candidate).digest();
  return timingSafeEqual(expectedDigest, candidateDigest);
}

function isCorsPreflightRequest(req: Request): boolean {
  return (
    req.method === 'OPTIONS' &&
    Boolean(req.headers.origin) &&
    Boolean(
      req.headers['access-control-request-method'] ||
        req.headers['access-control-request-headers'],
    )
  );
}

// 【補足】Express のミドルウェアを同期的に実行し、next() が呼ばれた（＝通過した）かを返す。
// 認証ミドルウェアが同期的に応答（401 など）または next() することを前提にした小道具。
function runSynchronousRequestGate(
  handler: RequestHandler,
  req: Request,
  res: Response,
  next: NextFunction,
): boolean {
  let passed = false;
  handler(req, res, (err?: unknown) => {
    if (err) {
      next(err);
      return;
    }
    passed = true;
  });
  return passed;
}

/**
 * Validate options + start the listener. Resolves once the server is ready
 * to accept connections.
 *
 * Token resolution order:
 *   1. explicit `opts.token`
 *   2. `QWEN_SERVER_TOKEN` env var
 *   3. a generated ephemeral bearer when neither source is present and the
 *      bind is non-loopback (printed once at startup; loopback binds never
 *      generate and keep the trusted tokenless mode)
 *
 * Boot refuses to start when a supplied token source is explicitly empty;
 * that is a hard rule, not a warning, per the threat model in the design
 * issue. A non-loopback bind with no source at all generates instead of
 * refusing.
 *
 * 日本語
 * オプションを検証してリスナーを起動する。サーバーが接続を受け付けられるようになったら解決する。
 *
 * トークンの解決順序:
 *   1. 明示的な `opts.token`
 *   2. 環境変数 `QWEN_SERVER_TOKEN`
 *   3. どちらも無く、bind がループバック以外の場合は、一時的なベアラートークンを生成する（起動時に 1 回表示。
 *      ループバック bind では生成せず、信頼されたトークンなしモードのまま）
 *
 * 指定されたトークンの供給元が明示的に空の場合は起動を拒否する。設計 issue の脅威モデルに従い、
 * これは警告ではなく厳格な規則。供給元が全く無いループバック以外の bind は、拒否する代わりにトークンを生成する。
 * 【注意: 実装との差異】この JSDoc は runQwenServe の説明だが、直後にあるのは
 * DaemonLoggerLifecycleCallbacks インターフェース（位置がずれている）。
 */
// 【補足】runQwenServeImpl から runQwenServe へ、起動の進捗を知らせるコールバック群。
// 起動失敗時に runQwenServe の catch が「ログを閉じる」「環境変数を元に戻す」などの後始末を
// 正しく行えるよう、どこまで進んだかを外側に伝える。
interface DaemonLoggerLifecycleCallbacks {
  initialized(logger: DaemonLogger): void;
  published(): void;
  signalOwned(): void;
  // Called once the startup scrub has mutated the host process.env, with
  // the restore close() would run. runQwenServe's catch invokes it when
  // startup fails after the scrub — the close() path is unreachable then,
  // and an embedded caller must not keep a permanently scrubbed env.
  //
  // 日本語
  // 起動時のスクラブ（ローダー関連環境変数の除去）がホストの process.env を変更した時点で、close() が実行する
  // はずの復元処理を引数にして呼ばれる。スクラブ後に起動が失敗すると runQwenServe の catch がこれを呼ぶ —
  // そのときは close() の経路に到達しないので、組み込み利用者の環境が恒久的にスクラブされたままにならないように。
  scrubApplied(restoreScrubbedLoaderEnv: () => void): void;
  // Called with the loader-key rejection reporter this run installed, so the
  // startup-failure catch can clear it only when it is still the active one —
  // a co-resident daemon that installed after us must keep its own reporter.
  //
  // 日本語
  // この実行がインストールしたローダーキー拒否レポーターを引数に呼ばれる。起動失敗時の catch は、それがまだ
  // 有効なものである場合にだけ解除できる — 後からインストールした同居デーモンは自分のレポーターを保たねばならない。
  reporterInstalled(reporter: LoaderKeyRejectionReporter): void;
}

/**
 * Validates and canonicalizes a `--workspace` boot argument. Extracted to
 * module scope (from the runQwenServe closure) so the #7139 sandbox path
 * translation ahead of the absolute-path guard is testable — this is the
 * primary reproduction path of that issue.
 *
 * 日本語
 * `--workspace` 起動引数を検証して正規化する。モジュールスコープに（runQwenServe のクロージャから）
 * 切り出したのは、絶対パスチェックより前に行う #7139 のサンドボックス用パス変換をテスト可能にするため —
 * これがその issue の主な再現経路。
 */
export function validateAndCanonicalizeWorkspaceInput(
  rawWorkspace: string,
): string {
  // #7139: inside a Linux container sandbox a Windows host forwards
  // `--workspace C:\…` in host shape; translate to the bind-mount
  // location BEFORE the absolute-path guard, which would otherwise
  // reject it (`path.isAbsolute('C:\…')` is false on POSIX).
  //
  // 日本語
  // #7139: Linux コンテナのサンドボックス内では、Windows ホストが `--workspace C:\…` をホスト側の形で渡してくる。
  // 絶対パスチェックの「前に」bind マウント先の場所へ変換する。そうしないと
  // （POSIX では `path.isAbsolute('C:\…')` が false なので）拒否されてしまう。
  const workspace = translateAndCheckAbsoluteWorkspacePath(rawWorkspace);
  if (workspace === null) {
    throw new Error(
      `Invalid --workspace "${rawWorkspace}": must be an absolute path.`,
    );
  }
  try {
    const stats = fs.statSync(workspace);
    if (!stats.isDirectory()) {
      throw new Error(
        `Invalid --workspace "${workspace}": exists but is not a directory.`,
      );
    }
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err) {
      const code = (err as { code?: unknown }).code;
      if (code === 'ENOENT') {
        throw new Error(
          `Invalid --workspace "${workspace}": directory does not exist.`,
        );
      }
      // EACCES / EPERM: the path exists but the current user can't
      // stat it (typical for SIP-protected paths on macOS, root-owned
      // dirs the daemon's user can't traverse, etc.). The raw Node
      // SystemError has the path AND the syscall but no operator-
      // facing breadcrumb that this came from `--workspace`. Wrap
      // both codes so the boot failure points at the flag the
      // operator actually set.
      //
      // 日本語
      // EACCES / EPERM: パスは存在するが現在のユーザーが stat できない（macOS の SIP 保護パスや、デーモンの
      // ユーザーが辿れない root 所有ディレクトリなどが典型）。Node の生の SystemError にはパスとシステムコールが
      // 含まれるが、それが `--workspace` 由来だという運用者向けの手がかりが無い。両方のコードを包み、起動失敗が
      // 運用者が実際に設定したフラグを指し示すようにする。
      if (code === 'EACCES' || code === 'EPERM') {
        throw new Error(
          `Invalid --workspace "${workspace}": permission denied ` +
            `(${String(code)}). The path exists but cannot be stat'd ` +
            `by the current user.`,
        );
      }
    }
    throw err;
  }
  return canonicalizeWorkspace(workspace);
}

// 【補足】`qwen serve` 起動の公開エントリーポイント。実処理は runQwenServeImpl に委譲し、ここでは
// 起動失敗時の後始末（ローダーキー拒否レポーターの解除、デーモンログへの失敗記録とクローズ、
// スクラブした環境変数の復元）だけを担う。owner は「起動失敗のログを誰が書くか」を表し、
// ハンドル公開後やシグナル処理後は二重に書かないようにしている。
export async function runQwenServe(
  optsIn: RunQwenServeOptions,
  deps: RunQwenServeDeps = {},
): Promise<RunHandle> {
  let daemonLog: DaemonLogger | undefined;
  let owner: 'startup' | 'handle' | 'signal' = 'startup';
  let restoreScrubbedLoaderEnv: (() => void) | undefined;
  let installedLoaderRejectionReporter: LoaderKeyRejectionReporter | undefined;
  try {
    return await runQwenServeImpl(optsIn, deps, {
      initialized: (logger) => {
        daemonLog = logger;
      },
      published: () => {
        if (owner === 'startup') owner = 'handle';
      },
      signalOwned: () => {
        if (owner === 'startup') owner = 'signal';
      },
      scrubApplied: (restore) => {
        restoreScrubbedLoaderEnv = restore;
      },
      reporterInstalled: (reporter) => {
        installedLoaderRejectionReporter = reporter;
      },
    });
  } catch (error) {
    // Startup failed after the scrub and (when the logger was up) the
    // reporter install; the close() path that reverts both is unreachable.
    // Clear only our own reporter so a co-resident daemon keeps its own.
    //
    // 日本語
    // スクラブの後、（ロガーが起動済みなら）レポーターのインストールの後に起動が失敗した。両方を元に戻す
    // close() の経路には到達しない。同居デーモンが自分のものを保てるよう、自分のレポーターだけを解除する。
    if (installedLoaderRejectionReporter) {
      clearLoaderKeyRejectionReporterIfCurrent(
        installedLoaderRejectionReporter,
      );
    }
    if (daemonLog && owner === 'startup') {
      const startupLog = daemonLog;
      writeDaemonLifecycleBestEffort(() =>
        startupLog.error(
          'daemon startup failed',
          error instanceof Error ? error : new Error(String(error)),
        ),
      );
      await startupLog.close();
    }
    restoreScrubbedLoaderEnv?.();
    throw error;
  }
}

// 【補足】指定ワークツリー配下を実効 cwd にしているライブセッションが存在するか。スナップショット取得で
// 例外が出た場合は安全側に倒して「存在する」（true）とみなす（ワークツリー削除の誤実行を防ぐため【推測】）。
function bridgeHasLiveSessionWithin(
  bridge: AcpSessionBridge,
  workspaceCwd: string,
  worktreePath: string,
): boolean {
  return bridge.listWorkspaceSessions(workspaceCwd).some((session) => {
    try {
      return isWithinRoot(
        path.resolve(
          bridge.getSessionExecutionSnapshot(session.sessionId).effectiveCwd,
        ),
        path.resolve(worktreePath),
      );
    } catch {
      return true;
    }
  });
}

async function createBranchRecoverySessionService(
  runtime: WorkspaceRuntime,
  worktreeRoot?: string,
): Promise<SessionService> {
  const { SessionService } = await import(
    '@qwen-code/qwen-code-core/services/sessionService.js'
  );
  return new SessionService(runtime.workspaceCwd, {
    runtimeBaseDir: runtime.sessionRuntimeBaseDir,
    ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
  });
}

async function loadRuntimeWorktreeRootSetting(
  runtime: WorkspaceRuntime,
): Promise<string> {
  const { resolveRuntimeWorktreeRootSetting } = await import(
    './server/worktree-root.js'
  );
  return resolveRuntimeWorktreeRootSetting(runtime);
}

async function loadOptionalWorkspaceWorktreeRoot(
  workspaceCwd: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  workspaceTrusted: boolean,
): Promise<string | undefined> {
  const { readWorkspaceWorktreeRoot } = await import(
    './server/worktree-root.js'
  );
  try {
    return readWorkspaceWorktreeRoot(workspaceCwd, {
      environment,
      workspaceTrusted,
    }).normalized;
  } catch {
    return undefined;
  }
}

let brokenPipeGuardInstalled = false;

/**
 * stdout/stderr may be pipes whose reader leaves (`qwen serve | head -n 1`,
 * a log shipper closing its end). Node reports EPIPE as an asynchronous
 * 'error' event that no try/catch around write() can see; without a listener
 * it becomes an uncaught exception and kills the already-listening daemon
 * together with its sessions and channel workers. The daemon's job is
 * serving; a vanished log reader is not a reason to stop it. Non-EPIPE
 * stream errors are re-thrown so real faults still surface.
 *
 * 日本語
 * stdout/stderr は、読み手が去ってしまうパイプかもしれない（`qwen serve | head -n 1` や、自分の側を閉じた
 * ログ転送プロセス）。Node は EPIPE を非同期の 'error' イベントとして報告し、write() を囲む try/catch では
 * 捕まえられない。リスナーが無いと未捕捉例外となり、既に listen 中のデーモンをセッションやチャネルワーカー
 * ごと落としてしまう。デーモンの仕事は応答することであり、ログの読み手が消えたことは停止の理由にならない。
 * EPIPE 以外のストリームエラーは再スローし、本物の障害は表面化させる。
 */
function installServeBrokenPipeGuard(): void {
  if (brokenPipeGuardInstalled) return;
  brokenPipeGuardInstalled = true;
  const ignoreEpipe = (err: NodeJS.ErrnoException): void => {
    if (err.code !== 'EPIPE') throw err;
  };
  process.stdout.on('error', ignoreEpipe);
  process.stderr.on('error', ignoreEpipe);
}

// Refcount of co-resident hosted-harness daemons in this process; the shared
// process.env marker is restored to the ambient value only at last release.
//
// 日本語
// このプロセス内に同居する hosted-harness デーモンの参照カウント。共有される process.env のマーカーは、
// 最後の解放時にだけ元の（周囲の）値へ戻す。
let managedMarkerDepth = 0;
let managedMarkerAmbient: string | undefined;

// 【補足】`qwen serve` 起動処理の本体（約 8,700 行の巨大関数）。大まかな流れ:
// (1) 環境変数のスクラブ・プロファイル（hosted-harness 等）の確定・--hostname/トークン/各種上限の検証、
// (2) settings 読み込み・ポリシー検証・デーモンログ初期化、
// (3) ブートストラップアプリで HTTP(S) サーバーを listen（ポート競合時は次のポートを試す）し、ディスカバリー情報を書き出す、
// (4) 重いランタイム（ACP ブリッジ、ワークスペースレジストリ、Express ルート群）をバックグラウンドで構築して
//     createDelegatingServeApp の振り分け先を差し替える、
// (5) チャネルワーカーの起動、(6) SIGINT/SIGTERM/SIGHUP でのグレースフルシャットダウンと RunHandle の返却。
async function runQwenServeImpl(
  optsIn: RunQwenServeOptions,
  deps: RunQwenServeDeps,
  loggerLifecycle: DaemonLoggerLifecycleCallbacks,
): Promise<RunHandle> {
  installServeBrokenPipeGuard();
  const runStartedAt = performance.now();
  // Embedded callers pass the credential through `optsIn`. Remove any ambient
  // copy before freezing runtime environments or starting auxiliary workers.
  //
  // 日本語
  // 組み込み利用者は資格情報を `optsIn` 経由で渡す。ランタイム環境を凍結（freeze）したり補助ワーカーを
  // 起動したりする前に、周囲の環境に残るコピーを削除する。
  delete process.env[EXTERNAL_TOOL_GUARD_TOKEN_ENV];
  const channelDeliveryAuthorizations = new ChannelDeliveryAuthorizationStore();
  let shouldPreheat =
    optsIn.profile !== 'hosted-harness' &&
    !deps.bridge &&
    shouldPreheatBridge(deps);
  const startup: DaemonStartupSnapshot = {
    processStartedAt: new Date(
      Date.now() - Math.round(process.uptime() * 1000),
    ).toISOString(),
    preheat: {
      status: deps.bridge
        ? 'external_bridge'
        : shouldPreheat
          ? 'scheduled'
          : 'not_scheduled',
    },
  };
  // Validate before freezing the value into the immutable daemon base env so a
  // bad scope can never be baked into a runtime, even transiently.
  //
  // 日本語
  // 不変のデーモン基本環境（base env）へ値を凍結する前に検証し、不正なスコープが一時的にでも
  // ランタイムに焼き込まれないようにする。
  if (
    optsIn.memoryProjectScope !== undefined &&
    !(MEMORY_PROJECT_SCOPES as readonly string[]).includes(
      optsIn.memoryProjectScope,
    )
  ) {
    throw new TypeError(
      `Invalid memoryProjectScope: ${String(optsIn.memoryProjectScope)}. ` +
        'Must be "git-root" or "workspace".',
    );
  }
  const eventRingMaxBytes = normalizeMaxRingBytes(optsIn.eventRingMaxBytes);
  preResolveServeFastPathHomeEnvOverrides();
  assertExecutionSandboxSupported(
    readOperatorSandboxSettings(),
    'serve / ACP / web terminals',
  );
  assertExecutionSandboxSupported(
    deps.bootSettings ?? {},
    'serve / ACP / web terminals',
  );

  const { token, generated: generatedToken } = resolveRemoteServeToken(
    optsIn.token,
    isLoopbackBind(optsIn.hostname),
  );
  const hostedHarnessCapabilityDigest =
    optsIn.hostedHarnessCapabilityDigest ??
    (optsIn.profile === 'hosted-harness'
      ? process.env[HOSTED_HARNESS_CAPABILITY_DIGEST_ENV]
      : undefined);
  validateHostedHarnessProfile({
    ...optsIn,
    token,
    requireAuth:
      optsIn.profile === 'hosted-harness' ? true : optsIn.requireAuth,
    hostedHarnessCapabilityDigest,
  });
  // The Hosted Harness is the Managed Agent's session host. Stamp the
  // attribution marker before the base env freeze so the in-process Hosted
  // turns (loadCliConfig's ACP fallback reads process.env) and every spawned
  // child inherit it. The stamp is refcounted: co-resident embedded daemons
  // share process.env, so the ambient value is restored only when the last
  // hosted harness closes. Other profiles never touch the shared slot; they
  // drop an inherited marker from their own base env copy only, so an
  // independent daemon's children do not inherit a co-resident harness's (or
  // the launcher's) marker while the harness keeps its attribution (same
  // rule as `qwen daemon start`'s START_ENV_DROP, applied per daemon).
  // Registered with the lifecycle immediately so a startup failure before
  // the loader scrub still restores an embedded caller's env. scrubApplied
  // is a single-slot setter, so the later combined registration replaces
  // this one for the startup-failure catch; the shutdown handler calls this
  // restore explicitly next to the loader restore, so a successful close
  // releases the refcount exactly once.
  //
  // 日本語
  // Hosted Harness は Managed Agent のセッションホスト。基本環境の凍結前に帰属マーカー（attribution marker）を
  // 付けることで、プロセス内で動く Hosted のターン（loadCliConfig の ACP フォールバックが process.env を読む）と、
  // 起動されるすべての子プロセスがそれを継承する。このマーカーは参照カウントされる: 同居する組み込みデーモンは
  // process.env を共有するため、元の値に戻すのは最後の hosted harness が閉じたときだけ。他のプロファイルは
  // 共有スロットに一切触れない。継承したマーカーを自分の基本環境のコピーからだけ取り除くので、独立した
  // デーモンの子プロセスは同居する harness の（あるいはランチャーの）マーカーを継承せず、harness は
  // 自分の帰属を保つ（`qwen daemon start` の START_ENV_DROP と同じ規則をデーモンごとに適用）。
  // ローダーのスクラブ前に起動が失敗しても組み込み利用者の環境が復元されるよう、すぐにライフサイクルへ登録する。
  // scrubApplied は 1 枠だけのセッターなので、起動失敗時の catch 用には後でまとめて登録したものがこれを置き換える。
  // シャットダウン処理はローダーの復元と並べてこの復元を明示的に呼ぶので、正常終了時に参照カウントは
  // ちょうど 1 回だけ解放される。
  const previousManagedRuntimeMarker =
    process.env[QWEN_CODE_MANAGED_RUNTIME_ENV];
  if (optsIn.profile === 'hosted-harness') {
    if (managedMarkerDepth === 0) {
      managedMarkerAmbient = previousManagedRuntimeMarker;
    }
    managedMarkerDepth += 1;
    process.env[QWEN_CODE_MANAGED_RUNTIME_ENV] = '1';
  }
  // One-shot per boot: the shutdown block and the startup-failure catch are
  // independent callers (a runtimeReady rejection closes the handle and then
  // rejects into the catch), so a second call must not decrement again.
  //
  // 日本語
  // 起動 1 回につき 1 度だけ: シャットダウン処理と起動失敗時の catch は独立した呼び出し元であり
  // （runtimeReady の reject はハンドルを閉じた後に catch へ reject を伝える）、2 回目の呼び出しで再びデクリメントしてはならない。
  let managedMarkerReleased = false;
  const restoreManagedRuntimeMarker = (): void => {
    if (optsIn.profile !== 'hosted-harness') return;
    if (managedMarkerReleased) return;
    managedMarkerReleased = true;
    managedMarkerDepth -= 1;
    if (managedMarkerDepth > 0) return;
    if (managedMarkerAmbient === undefined) {
      delete process.env[QWEN_CODE_MANAGED_RUNTIME_ENV];
    } else {
      process.env[QWEN_CODE_MANAGED_RUNTIME_ENV] = managedMarkerAmbient;
    }
  };
  loggerLifecycle.scrubApplied(restoreManagedRuntimeMarker);
  const baseEnv: NodeJS.ProcessEnv = { ...process.env };
  if (optsIn.profile !== 'hosted-harness') {
    delete baseEnv[QWEN_CODE_MANAGED_RUNTIME_ENV];
  }
  const liveConversationWorkspace =
    deps.liveConversationWorkspace ??
    new ConversationWorkspace({
      rootPath:
        optsIn.conversationsDir !== undefined
          ? optsIn.conversationsDir
          : readEnvironmentVariable(baseEnv, 'QWEN_CONVERSATIONS_DIR'),
    });
  // The dev harness (scripts/dev.js) stamps DEV=true into the same env that
  // carries the tsx loader's NODE_OPTIONS, so only then does the base env
  // keep loader vars — dev-mode ACP children and channel workers need the
  // loader to boot their .ts entries. DEV is hardcoded-excluded from
  // project .env/settings.env (shared-env-keys.ts), so this consults the
  // launch environment only. Every other launch scrubs them here, before
  // the freeze: the base env is what session-hosting children (the ACP
  // child, channel daemon workers) spawn with, and a loader var that
  // reaches them runs during Node bootstrap — before the child's own
  // post-boot scrub could ever remove it.
  //
  // 日本語
  // 開発用ハーネス（scripts/dev.js）は、tsx ローダーの NODE_OPTIONS を持つのと同じ環境に DEV=true を付ける。
  // そのときだけ基本環境はローダー変数を保持する — 開発モードの ACP 子プロセスやチャネルワーカーは .ts の
  // エントリーを起動するのにローダーが必要なため。DEV はプロジェクトの .env/settings.env から固定的に除外される
  // （shared-env-keys.ts）ので、ここで参照するのは起動時の環境だけ。それ以外の起動では、凍結前にここで
  // ローダー変数をスクラブする: 基本環境はセッションをホストする子プロセス（ACP 子プロセス、チャネルデーモンの
  // ワーカー）の起動環境であり、そこに届いたローダー変数は Node のブートストラップ中に実行される —
  // 子プロセス自身の起動後スクラブが取り除くよりも前に。
  // 【補足】ローダー変数 = NODE_OPTIONS の --import/--require など、プロセス起動時に任意コードを読み込ませる変数。
  if (process.env['DEV'] !== 'true') {
    scrubInheritedLoaderEnv(baseEnv);
  }
  const daemonRuntimeBaseEnv: Readonly<NodeJS.ProcessEnv> =
    Object.freeze(baseEnv);
  // The daemon process itself is done with loader vars either way:
  // session-shell subprocesses run here with process.env while their cwd is
  // another workspace. The scrub is reference-counted (see
  // acquireInheritedLoaderEnvScrub) so overlapping embedded daemons in one
  // process do not restore each other's loader vars mid-flight, and reverted
  // on close() so an embedded caller reusing the host process gets its launch
  // environment back.
  //
  // 日本語
  // いずれにせよデーモンプロセス自身はもうローダー変数を必要としない: セッションシェルのサブプロセスは
  // cwd が別のワークスペースでも、ここで process.env を使って実行される。スクラブは参照カウント方式
  // （acquireInheritedLoaderEnvScrub を参照）なので、同じプロセス内で重なって動く組み込みデーモン同士が
  // 処理の途中で互いのローダー変数を復元してしまうことはない。また close() で元に戻されるので、ホストプロセスを
  // 再利用する組み込み利用者は起動時の環境を取り戻せる。
  const loaderEnvScrub = acquireInheritedLoaderEnvScrub(
    process.env,
    'qwen serve',
    'daemon',
  );
  const scrubbedLoaderEnvKeys = loaderEnvScrub.removedKeys;
  const restoreScrubbedLoaderEnv = (): void => {
    loaderEnvScrub.release();
  };
  loggerLifecycle.scrubApplied(() => {
    restoreScrubbedLoaderEnv();
    restoreManagedRuntimeMarker();
  });

  // An empty --hostname (an unset variable in an alias or compose file) makes
  // Node bind every interface; treat it as operator error rather than an
  // intentional wildcard, so a config mistake can never silently produce a
  // remote-listening daemon.
  //
  // 日本語
  // 空の --hostname（alias や compose ファイル内の未設定変数）では Node がすべてのインターフェースに bind する。
  // これを意図的なワイルドカードではなく運用者のミスとして扱い、設定ミスが黙ってリモートから接続可能な
  // デーモンを作り出すことが決してないようにする。
  if (!optsIn.hostname.trim()) {
    throw new Error(
      'Invalid --hostname: empty value binds every interface. Pass an ' +
        'explicit address (e.g. --hostname 0.0.0.0) or omit the flag.',
    );
  }

  const bindHostname =
    optsIn.hostname.toLowerCase() === 'localhost'
      ? (await (deps.bindHostnameLookup ?? lookup)(optsIn.hostname)).address
      : optsIn.hostname;
  if (optsIn.profile === 'hosted-harness' && !isLoopbackAddress(bindHostname)) {
    throw new Error(
      '--profile hosted-harness resolved outside the loopback interface.',
    );
  }
  // Generation keys on the operator's spelling (with the literal `localhost`
  // resolved once). The fail-closed backstop for a spelling that resolves
  // off-loopback is the resolved-address refusal further below — it must not
  // be folded into this operand, which by construction never sees it.
  //
  // 日本語
  // トークン生成の判定は運用者の書き方（リテラルの `localhost` は一度だけ名前解決済み）に基づく。
  // ループバック外に解決される書き方に対する安全側の最終防衛線は、さらに下の「解決済みアドレスによる拒否」であり、
  // 構造上それを見ることのないこの判定に混ぜてはならない。
  const trustedLoopbackMode = isTrustedLoopbackMode({
    loopbackBind: isLoopbackAddress(bindHostname),
    tokenConfigured: token !== undefined,
    requireAuth: optsIn.requireAuth === true,
  });
  const channelDeliveryDiagnosticRedaction: WorkerDiagnosticRedactionOptions = {
    workerEnv: daemonRuntimeBaseEnv,
    ...(token ? { daemonToken: token } : {}),
  };
  const sessionShellCommandEnabled =
    optsIn.enableSessionShell === true &&
    (token !== undefined || trustedLoopbackMode);
  if (
    optsIn.enableSessionShell === true &&
    token === undefined &&
    !trustedLoopbackMode
  ) {
    writeStderrLine(
      `qwen serve: --enable-session-shell ignored because no bearer token ` +
        `is configured. Set ${QWEN_SERVER_TOKEN_ENV} or pass --token to ` +
        `enable direct session shell.`,
    );
  }
  // Env-var fallback for the deadline options. Explicit option
  // beats the env beats unset (= unlimited). `parseDeadlineEnv` throws
  // on malformed values so an `export QWEN_SERVE_PROMPT_DEADLINE_MS=abc`
  // typo fails boot loudly instead of silently disabling the cap.
  //
  // 日本語
  // デッドライン系オプションの環境変数フォールバック。明示オプション > 環境変数 > 未設定（= 無制限）の順。
  // `parseDeadlineEnv` は不正な値で例外を投げるので、`export QWEN_SERVE_PROMPT_DEADLINE_MS=abc` のような
  // タイプミスは上限を黙って無効にするのではなく、起動を明確に失敗させる。
  const promptDeadlineMs =
    optsIn.promptDeadlineMs ??
    parseDeadlineEnv(
      QWEN_SERVE_PROMPT_DEADLINE_MS_ENV,
      process.env[QWEN_SERVE_PROMPT_DEADLINE_MS_ENV],
    );
  const writerIdleTimeoutMs =
    optsIn.writerIdleTimeoutMs ??
    parseDeadlineEnv(
      QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS_ENV,
      process.env[QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS_ENV],
    );
  const clientMcpOverWsEnv = process.env[QWEN_SERVE_CLIENT_MCP_OVER_WS_ENV];
  const cdpTunnelOverWsEnv = process.env[QWEN_SERVE_CDP_TUNNEL_OVER_WS_ENV];
  const chromeExtensionOriginAllowed = hasChromeExtensionOrigin(
    optsIn.allowOrigins,
  );
  const rawWorkspaces = resolveWorkspaceInputs(optsIn.workspace);
  const rawWorkspace = rawWorkspaces[0]!;
  // daemonMemoryBudget is assigned after construction, once the budget is
  // resolved below.
  //
  // 日本語
  // daemonMemoryBudget は構築後、下で予算が解決された時点で代入される。
  // 【補足】ここで作る opts が以降の処理全体で使う「正規化済みオプション」。
  const opts: ServeOptions = {
    ...optsIn,
    eventRingMaxBytes,
    hostname: bindHostname,
    requireAuth:
      optsIn.profile === 'hosted-harness' ? true : optsIn.requireAuth,
    maxRegisteredWorkspaces: resolveMaxRegisteredWorkspaces(
      optsIn.maxRegisteredWorkspaces,
      daemonRuntimeBaseEnv,
    ),
    token,
    hostedHarnessCapabilityDigest,
    promptDeadlineMs,
    writerIdleTimeoutMs,
    workspace: rawWorkspace,
    clientMcpOverWs:
      optsIn.profile === 'hosted-harness'
        ? false
        : (optsIn.clientMcpOverWs ??
          (!envFlagDisabled(clientMcpOverWsEnv) &&
            clientMcpOverWsEnv !== undefined)),
    cdpTunnelOverWs:
      optsIn.profile === 'hosted-harness'
        ? false
        : (optsIn.cdpTunnelOverWs ??
          (!envFlagDisabled(cdpTunnelOverWsEnv) &&
            (cdpTunnelOverWsEnv !== undefined ||
              chromeExtensionOriginAllowed))),
  };
  let channelRuntime = opts.channelSelection
    ? await loadChannelWorkerRuntime()
    : undefined;
  let channelServicePidfile =
    deps.channelServicePidfile ?? channelRuntime?.channelServicePidfile;
  const ensureChannelRuntime = async (): Promise<ChannelWorkerRuntime> => {
    channelRuntime ??= await loadChannelWorkerRuntime();
    channelServicePidfile ??= channelRuntime.channelServicePidfile;
    return channelRuntime;
  };
  let channelPidfileReserved = false;
  // 【補足】チャネルサービスの pidfile（同時に 1 つのプロセスだけがチャネルを運用するための排他用ファイル）
  // から、自分（このデーモン）の予約レコードだけを削除する。他プロセスのレコードは消さない。
  const removeCurrentServePidfile = (): void => {
    if (!channelServicePidfile) return;
    if (!channelPidfileReserved) return;
    if (channelServicePidfile.removeServeServiceInfo) {
      if (channelServicePidfile.removeServeServiceInfo(process.pid)) {
        channelPidfileReserved = false;
      } else {
        const info = channelServicePidfile.readServiceInfo();
        if (
          !info ||
          info.owner !== 'serve' ||
          info.pid !== process.pid ||
          info.servePid !== process.pid
        ) {
          channelPidfileReserved = false;
        }
      }
      return;
    }
    const info = channelServicePidfile.readServiceInfo();
    if (
      info?.owner === 'serve' &&
      info.pid === process.pid &&
      info.servePid === process.pid
    ) {
      channelServicePidfile.removeServiceInfo();
      const remaining = channelServicePidfile.readServiceInfo();
      channelPidfileReserved =
        remaining?.owner === 'serve' &&
        remaining.pid === process.pid &&
        remaining.servePid === process.pid;
    } else {
      channelPidfileReserved = false;
    }
  };
  // 【補足】チャネル運用のために pidfile を予約する。既存の保持者がいれば競合エラー。排他的作成（EEXIST）で
  // 競合した場合は、保持者を特定できれば「競合」、特定できなければ「起動中の一時的競合」として区別する。
  const reserveChannelServicePidfile = (
    selection: ServeChannelSelection,
  ): void => {
    if (!channelServicePidfile) {
      throw new Error('Channel service pidfile runtime is not available.');
    }
    const channelPidfileNames = channelSelectionNames(selection);
    const existingChannelService = channelServicePidfile.readServiceInfo();
    if (existingChannelService) {
      throw channelServicePidfileConflictError(existingChannelService);
    }
    try {
      writeServeChannelReservation(channelServicePidfile, channelPidfileNames);
      channelPidfileReserved = true;
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err) {
        const code = (err as { code?: unknown }).code;
        if (code === 'EEXIST') {
          const info = channelServicePidfile.readServiceInfo();
          if (info) {
            throw channelServicePidfileConflictError(info);
          }
          try {
            writeServeChannelReservation(
              channelServicePidfile,
              channelPidfileNames,
            );
            channelPidfileReserved = true;
            return;
          } catch (retryErr) {
            if (
              retryErr &&
              typeof retryErr === 'object' &&
              'code' in retryErr &&
              (retryErr as { code?: unknown }).code === 'EEXIST'
            ) {
              // The locked exclusive-create check rethrows EEXIST for a live
              // holder that acquired the lease after the last read, carrying
              // that record out. Recover the holder identity so the boot gate
              // latches on a real holder; only an unidentifiable owner is the
              // transient starting race. Re-read as a fallback in case the
              // carrier was lost in transit.
              //
              // 日本語
              // ロック付きの排他的作成チェックは、最後の読み取りの後にリースを取得した生きている保持者に対して
              // EEXIST を再スローし、そのレコードを外へ運ぶ。保持者の身元を復元して、起動ゲートが本物の保持者に
              // ラッチするようにする。身元を特定できない所有者だけが一時的な起動中の競合。運搬中にレコードが
              // 失われた場合に備えて、フォールバックとして再読込する。
              const holder =
                (retryErr as { channelServiceHolder?: ServiceInfo })
                  .channelServiceHolder ??
                channelServicePidfile.readServiceInfo();
              if (holder) {
                throw channelServicePidfileConflictError(holder);
              }
              throw channelServiceStartingConflictError();
            }
            throw retryErr;
          }
        }
      }
      throw err;
    }
  };
  validateRateLimitOptions(opts);

  // Catch the `--hostname localhost:4170` / `127.0.0.1:4170`
  // typo BEFORE the loopback / token check so the operator sees a
  // useful "did you mean --port?" message instead of "Refusing to
  // bind localhost:4170:0 without a bearer token". Unbracketed input
  // with exactly one `:` is the unambiguous host:port shape — raw
  // IPv6 literals always have two-or-more `:` (the shortest is `::`),
  // and bracketed IPv6 is handled by its own form check below.
  //
  // 日本語
  // `--hostname localhost:4170` / `127.0.0.1:4170` のタイプミスを、ループバック/トークンのチェックより「前に」
  // 捕まえる。運用者は "Refusing to bind localhost:4170:0 without a bearer token" ではなく、役に立つ
  // 「--port のことでは？」というメッセージを見られる。角括弧なしで `:` がちょうど 1 つの入力は曖昧さのない
  // host:port の形 — 生の IPv6 リテラルは必ず `:` を 2 つ以上含み（最短は `::`）、角括弧付き IPv6 は下の
  // 専用の形式チェックで扱う。
  if (!opts.hostname.startsWith('[') && opts.hostname.split(':').length === 2) {
    const [host, port] = opts.hostname.split(':');
    throw new Error(
      `Invalid --hostname "${opts.hostname}": looks like a "host:port" ` +
        `combination. Use --port for the port, e.g. ` +
        `"--hostname ${host} --port ${port}".`,
    );
  }

  // TLS is both-or-nothing: a cert without a key (or vice versa) can't
  // start an HTTPS listener, so fail loud at boot instead of silently
  // falling back to plain HTTP — the operator asked for TLS and a silent
  // downgrade would serve the web shell over an insecure transport they
  // believe is encrypted.
  //
  // 日本語
  // TLS は両方指定か両方なしか: 鍵のない証明書（またはその逆）では HTTPS リスナーを起動できないので、
  // 黙って平文 HTTP にフォールバックせず、起動時に明確に失敗させる — 運用者は TLS を求めたのであり、
  // 黙ったダウングレードは、暗号化されていると信じている安全でない通信路で Web シェルを提供してしまう。
  let tlsOptions: { cert: Buffer; key: Buffer } | undefined;
  let tlsCertPath: string | undefined;
  if ((opts.tlsCert && !opts.tlsKey) || (!opts.tlsCert && opts.tlsKey)) {
    throw new Error(
      `--tls-cert and --tls-key must be provided together (got only ` +
        `--tls-${opts.tlsCert ? 'cert' : 'key'}).`,
    );
  }
  if (opts.tlsCert && opts.tlsKey) {
    let cert: Buffer;
    let key: Buffer;
    try {
      cert = fs.readFileSync(opts.tlsCert);
    } catch (err) {
      throw new Error(
        `Failed to read --tls-cert "${opts.tlsCert}": ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      key = fs.readFileSync(opts.tlsKey);
    } catch (err) {
      throw new Error(
        `Failed to read --tls-key "${opts.tlsKey}": ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
    // Fail loud at boot on an expired (or unparseable) certificate. Node's
    // https.createServer happily starts with an expired cert, then every TLS
    // handshake is rejected client-side (NET::ERR_CERT_DATE_INVALID) while
    // /health stays green — a silent outage that's hard to diagnose. Surface
    // it here with an actionable message instead.
    //
    // 日本語
    // 期限切れ（またはパースできない）証明書なら起動時に明確に失敗させる。Node の https.createServer は
    // 期限切れ証明書でも平然と起動し、その後すべての TLS ハンドシェイクがクライアント側で拒否される
    // （NET::ERR_CERT_DATE_INVALID）一方、/health は正常のまま — 診断しにくい無音の障害になる。
    // 代わりにここで対処可能なメッセージとして表面化させる。
    let x509: X509Certificate;
    try {
      x509 = new X509Certificate(cert);
    } catch (err) {
      throw new Error(
        `--tls-cert "${opts.tlsCert}" is not a valid certificate: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const now = Date.now();
    if (new Date(x509.validTo).getTime() < now) {
      throw new Error(
        `--tls-cert "${opts.tlsCert}" expired on ${x509.validTo}. ` +
          `Renew the certificate and restart.`,
      );
    }
    // Symmetric to the expiry guard: a cert whose validity window hasn't
    // started yet (notBefore > now, e.g. clock skew or a freshly minted
    // cert) also boots cleanly but fails every handshake client-side with
    // NET::ERR_CERT_DATE_INVALID. Fail loud here too.
    //
    // 日本語
    // 期限切れチェックと対になるもの: 有効期間がまだ始まっていない証明書（notBefore > now。時計のずれや
    // 発行直後の証明書など）も起動は正常に見えるが、すべてのハンドシェイクがクライアント側で
    // NET::ERR_CERT_DATE_INVALID で失敗する。ここでも明確に失敗させる。
    if (new Date(x509.validFrom).getTime() > now) {
      throw new Error(
        `--tls-cert "${opts.tlsCert}" is not yet valid (validFrom: ` +
          `${x509.validFrom}). Check the certificate's notBefore date or ` +
          `the system clock.`,
      );
    }
    tlsOptions = { cert, key };
    // Workers are forked with `cwd: opts.workspace`, so a relative --tls-cert
    // would resolve against the worker's cwd instead of the daemon's and load
    // nothing. Resolve once here, against the cwd the daemon just read it with.
    //
    // 日本語
    // ワーカーは `cwd: opts.workspace` で fork されるため、相対パスの --tls-cert はデーモンではなくワーカーの
    // cwd を基準に解決されて何も読み込めない。デーモンが読み込んだときの cwd を基準に、ここで一度だけ解決する。
    tlsCertPath = path.resolve(opts.tlsCert);
  }

  if (!isLoopbackBind(opts.hostname) && !token) {
    throw new Error(
      `Refusing to bind ${opts.hostname}:${opts.port} without a bearer ` +
        `token (an explicitly empty --token or ${QWEN_SERVER_TOKEN_ENV} ` +
        `counts as none, since a blank source never generates one). Set ` +
        `${QWEN_SERVER_TOKEN_ENV} or pass --token, or rebind to loopback ` +
        `(127.0.0.0/8, localhost, ::1, or [::1]).`,
    );
  }
  // `--require-auth` extends the "must have a token" rule to loopback
  // as well. Boot-loud, like the non-loopback check
  // above: silently dropping the flag when no token is configured
  // would leave the operator believing the deployment is hardened
  // when it isn't. Mention both the env var and the flag so log
  // readers don't have to read the source to learn the fix.
  //
  // 日本語
  // `--require-auth` は「トークン必須」の規則をループバックにも拡張する。上のループバック外のチェックと同様に
  // 起動時に明確に失敗させる: トークン未設定時にこのフラグを黙って捨てると、実際は堅牢化されていないのに
  // 運用者はされていると思い込んでしまう。ログの読者がソースを読まずに対処法が分かるよう、
  // 環境変数とフラグの両方に言及する。
  if (opts.requireAuth && !token) {
    throw new Error(
      `Refusing to start with --require-auth set but no bearer token ` +
        `configured. Set ${QWEN_SERVER_TOKEN_ENV} or pass --token, or omit ` +
        `--require-auth to keep the loopback developer default.`,
    );
  }

  // Validate `--allow-origin` patterns at boot so
  // operators discover typos before the daemon advertises
  // `allow_origin` to clients. Each entry must be either `*` or a value
  // that round-trips through `new URL(...).origin` — see
  // `parseAllowOriginPatterns` JSDoc for the strict-by-intent rationale.
  // The parsed `ParsedAllowOriginPatterns` is then re-derived in
  // `createServeApp` to avoid threading an extra option shape through;
  // re-parsing is O(n) over operator-listed patterns and only happens
  // once at boot.
  //
  // 日本語
  // `--allow-origin` のパターンを起動時に検証し、デーモンがクライアントに `allow_origin` を広告する前に
  // 運用者がタイプミスに気付けるようにする。各要素は `*` か、`new URL(...).origin` で往復変換できる値で
  // なければならない — 意図的に厳格にしている理由は `parseAllowOriginPatterns` の JSDoc を参照。
  // パース結果の `ParsedAllowOriginPatterns` は、追加のオプション形を引き回さずに済むよう `createServeApp` で
  // 再導出する。再パースは運用者が列挙したパターンに対して O(n) で、起動時に一度だけ行われる。
  if (opts.allowOrigins && opts.allowOrigins.length > 0) {
    // `InvalidAllowOriginPatternError` already names the bad pattern
    // and the canonical form; surface it verbatim.
    //
    // 日本語
    // `InvalidAllowOriginPatternError` は不正なパターンと正規形を既に示しているので、そのまま表面化させる。
    const parsed = parseAllowOriginPatterns(opts.allowOrigins);
    // A token (any source: --token, env, --require-auth) makes the bearer the
    // security boundary for wildcard and remotely hosted browser origins.
    //
    // 日本語
    // トークン（--token、環境変数、--require-auth のいずれの供給元でも）があると、ワイルドカードや
    // リモートでホストされたブラウザーオリジンに対しては、ベアラー認証がセキュリティ境界になる。
    if (parsed.allowAny && !token) {
      throw new Error(
        `Refusing to start with --allow-origin '*' but no bearer token ` +
          `configured. '*' admits any cross-origin browser to the API; ` +
          `without a token, any local page can drive the daemon. Set ` +
          `${QWEN_SERVER_TOKEN_ENV} or pass --token, or list specific ` +
          `origins instead of '*'.`,
      );
    }
    if (
      parsed.loopbackPortWildcards &&
      parsed.loopbackPortWildcards.length > 0 &&
      !token
    ) {
      throw new Error(
        `Refusing to start with a loopback port wildcard in --allow-origin ` +
          `but no bearer token configured. A port wildcard admits any page ` +
          `served from that loopback host, on any port; without a token, any ` +
          `local page can drive the daemon. Set ${QWEN_SERVER_TOKEN_ENV} or ` +
          `pass --token, or list specific origins instead.`,
      );
    }
    const nonLoopbackHttpOrigin = findNonLoopbackHttpOrigin(parsed);
    if (nonLoopbackHttpOrigin && !token) {
      throw new Error(
        `Refusing to start with --allow-origin ${JSON.stringify(
          nonLoopbackHttpOrigin,
        )} but no bearer token configured. Non-loopback HTTP(S) browser ` +
          `origins can drive the full operator API, including code execution ` +
          `as the daemon user. Set ${QWEN_SERVER_TOKEN_ENV} or pass --token, ` +
          `or use a loopback origin.`,
      );
    }
    writeStderrLine(
      `qwen serve: --allow-origin: ${opts.allowOrigins.join(', ')}` +
        (parsed.allowAny
          ? ' (WARNING: `*` admits any cross-origin browser — bearer ' +
            'token gates API routes; the Web Shell static assets stay ' +
            'pre-auth in every mode unless --no-web, and /health stays ' +
            'pre-auth on loopback unless --require-auth is set)'
          : trustedLoopbackMode
            ? ' (WARNING: these browser origins receive full API authority ' +
              'without a bearer token in trusted loopback mode and can ' +
              'execute code as the daemon user)'
            : parsed.loopbackPortWildcards &&
                parsed.loopbackPortWildcards.length > 0
              ? ' (WARNING: a loopback port wildcard admits any page served ' +
                'from that loopback host, on any port; the bearer token still ' +
                'gates API routes)'
              : ''),
    );
  }
  if (opts.allowPrivateAuthBaseUrl) {
    writeStderrLine(
      'qwen serve: --allow-private-auth-base-url enabled; ' +
        '/workspace/auth/provider may install localhost/private-network ' +
        'model endpoints. Use only for local development with trusted clients.',
    );
  }

  const validateAndCanonicalizeWorkspace =
    validateAndCanonicalizeWorkspaceInput;

  // Resolve the bound workspace list. The first explicit workspace remains the
  // primary workspace for legacy APIs; later workspaces are isolated secondary
  // runtimes.
  //
  // 日本語
  // 束縛するワークスペースの一覧を解決する。最初に明示されたワークスペースは従来 API 用のプライマリ
  // ワークスペースのままで、以降のワークスペースは分離されたセカンダリのランタイムになる。
  const isReservedConversationWorkspace = (candidate: string): boolean => {
    const resolvedCandidate = path.resolve(candidate);
    const resolvedRoot = path.resolve(liveConversationWorkspace.rootPath);
    let canonicalRoot = resolvedRoot;
    try {
      canonicalRoot = fs.realpathSync.native(resolvedRoot);
    } catch {
      // The reserved root is intentionally not materialized during startup.
      // 予約されたルートは、起動中には意図的に実体化しない。
    }
    return (
      resolvedCandidate === resolvedRoot ||
      isWithinRoot(resolvedCandidate, resolvedRoot) ||
      resolvedCandidate === canonicalRoot ||
      isWithinRoot(resolvedCandidate, canonicalRoot)
    );
  };
  const reservedRawWorkspace = rawWorkspaces.find((workspace) =>
    isReservedConversationWorkspace(workspace),
  );
  if (reservedRawWorkspace) {
    throw new Error(
      `Workspace ${JSON.stringify(
        reservedRawWorkspace,
      )} is reserved for Conversations.`,
    );
  }
  const workspaceInputs = rawWorkspaces.map((workspace) => ({
    raw: workspace,
    cwd: validateAndCanonicalizeWorkspace(workspace),
    displayName: undefined as string | undefined,
    removable: false,
    registrationIds: [] as string[],
  }));
  const boundWorkspace = workspaceInputs[0]!.cwd;

  // Keep duplicate/nested rejection after realpath canonicalization so symlink
  // aliases cannot create two runtimes for one physical workspace.
  //
  // 日本語
  // 重複・入れ子の拒否は realpath による正規化の後に行い、シンボリックリンクの別名で
  // 1 つの物理ワークスペースに 2 つのランタイムを作れないようにする。
  const seenCanonicalWorkspaces = new Set<string>();
  for (const workspace of workspaceInputs) {
    if (seenCanonicalWorkspaces.has(workspace.cwd)) {
      throw new Error(
        `Duplicate --workspace value resolves to ${JSON.stringify(
          workspace.cwd,
        )}.`,
      );
    }
    seenCanonicalWorkspaces.add(workspace.cwd);
  }
  for (let i = 0; i < workspaceInputs.length; i++) {
    for (let j = i + 1; j < workspaceInputs.length; j++) {
      const first = workspaceInputs[i]!.cwd;
      const second = workspaceInputs[j]!.cwd;
      const firstRel = path.relative(first, second);
      const secondRel = path.relative(second, first);
      if (
        firstRel &&
        !firstRel.startsWith('..') &&
        !path.isAbsolute(firstRel)
      ) {
        throw new Error(
          `Nested --workspace values are not supported: ` +
            `${JSON.stringify(second)} is inside ${JSON.stringify(first)}.`,
        );
      }
      if (
        secondRel &&
        !secondRel.startsWith('..') &&
        !path.isAbsolute(secondRel)
      ) {
        throw new Error(
          `Nested --workspace values are not supported: ` +
            `${JSON.stringify(first)} is inside ${JSON.stringify(second)}.`,
        );
      }
    }
  }
  if (workspaceInputs.length > opts.maxRegisteredWorkspaces!) {
    throw new Error(
      `At most ${opts.maxRegisteredWorkspaces} --workspace values may be registered.`,
    );
  }
  // Resolve one budget for journal growth and the fixed child partition.
  // ジャーナルの伸長と固定の子プロセス用区画の両方に使う、1 つのメモリ予算を解決する。
  opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
    budgetMb: opts.memoryBudgetMb,
  });
  if (
    (opts.childHeapMode === 'admit' || opts.childHeapMode === 'enforce') &&
    deps.bridge
  ) {
    throw new TypeError(
      'ACP admission cannot be combined with an injected bridge.',
    );
  }
  const admissionPolicy =
    opts.childHeapMode === 'admit' || opts.childHeapMode === 'enforce'
      ? createChildHeapPolicy({
          budget: opts.daemonMemoryBudget,
          mode: opts.childHeapMode,
        })
      : undefined;
  if (
    opts.daemonMemoryBudget.budgetSource === 'flag' ||
    opts.daemonMemoryBudget.insufficientMemory
  ) {
    writeStderrLine(formatMemoryBudgetStderr(opts.daemonMemoryBudget));
  }
  // Adaptive live-journal growth: sessions whose in-flight turn outgrows
  // the journal caps can grow into a daemon-wide pool (derived once from
  // the memory budget and shared by every bridge), instead of silently
  // truncating the live replay window (the canonical case: one turn fanning
  // out many concurrent subagents). An operator-pinned journal flag
  // disables growth — explicit config wins — as does a budget with no
  // usable pool (insufficient host, no headroom after the root reserve).
  //
  // 日本語
  // 適応的なライブジャーナルの伸長: 進行中のターンがジャーナル上限を超えたセッションは、ライブ再生ウィンドウを
  // 黙って切り詰める代わりに、デーモン全体のプール（メモリ予算から一度だけ導出し、全ブリッジで共有）へ伸長できる
  // （典型例: 1 ターンで多数のサブエージェントを並行に展開する場合）。運用者がジャーナルフラグを固定すると
  // 伸長は無効になる（明示的な設定が優先）。使えるプールの無い予算（ホストの性能不足、ルート用予約の後に
  // 余裕が無い）の場合も同様。
  // 【補足】ジャーナル = セッションのイベント履歴。クライアント再接続時の再生（replay）に使われる。
  const journalGrowthPoolMbValue =
    opts.daemonMemoryBudget !== undefined
      ? serveJournalGrowthPoolMb({
          budget: opts.daemonMemoryBudget,
          maxJournalEvents: opts.maxJournalEvents,
          maxJournalBytes: opts.maxJournalBytes,
        })
      : 0;
  const journalGrowthPoolBytes =
    journalGrowthPoolMbValue > 0
      ? journalGrowthPoolMbValue * 1024 * 1024
      : undefined;
  // ONE aggregate pool for the whole daemon: every bridge registers its
  // live-session cap enumerator here and receives the aggregator, so each
  // bridge's growth advisor accounts every sharing session — across all
  // workspaces — against the same pool instead of holding its own copy.
  //
  // 日本語
  // デーモン全体で「1 つ」の集約プール: 各ブリッジはライブセッションの上限を列挙する関数をここに登録して
  // 集約器を受け取る。これにより各ブリッジの伸長アドバイザーは、自分専用のコピーを持つのではなく、
  // 全ワークスペースにわたって共有しているすべてのセッションを同じプールに対して計上する。
  const journalGrowthSessionLimitProviders = new Set<
    () => readonly JournalGrowthSessionLimit[]
  >();
  const journalGrowthSessionLimits =
    (): readonly JournalGrowthSessionLimit[] => {
      const limits: JournalGrowthSessionLimit[] = [];
      for (const provider of journalGrowthSessionLimitProviders) {
        limits.push(...provider());
      }
      return limits;
    };
  const registerJournalGrowthSessionLimits = (
    provider: () => readonly JournalGrowthSessionLimit[],
  ): (() => void) => {
    journalGrowthSessionLimitProviders.add(provider);
    return () => {
      journalGrowthSessionLimitProviders.delete(provider);
    };
  };
  const reservedStartupWorkspace = workspaceInputs.find((workspace) =>
    isReservedConversationWorkspace(workspace.cwd),
  );
  if (reservedStartupWorkspace) {
    throw new Error(
      `Workspace ${JSON.stringify(
        reservedStartupWorkspace.raw,
      )} is reserved for Conversations.`,
    );
  }
  let workspaceRegistrationStore = deps.workspaceRegistrationStore;
  // Snapshot before the restore loop below pushes persisted records into
  // `workspaceInputs`, so the overflow diagnostic can tell the operator which
  // component they can actually shrink.
  //
  // 日本語
  // 下の復元ループが永続化済みレコードを `workspaceInputs` に追加する前にスナップショットを取る。
  // これにより上限超過時の診断で、運用者が実際に減らせる要素がどれかを伝えられる。
  const explicitWorkspaceCount = workspaceInputs.length;
  if (
    workspaceRegistrationStore === undefined &&
    process.env['QWEN_SERVE_NO_PERSISTENT_REGISTRATION'] !== '1'
  ) {
    const { WorkspaceRegistrationStore } = await import(
      './workspace-registration-store.js'
    );
    workspaceRegistrationStore = new WorkspaceRegistrationStore(boundWorkspace);
  }
  if (workspaceRegistrationStore) {
    try {
      const stored = await workspaceRegistrationStore.read();
      for (const storedWorkspace of stored.workspaces) {
        const registrationId = workspaceRegistrationId(storedWorkspace);
        const displayName = stored.displayNames?.[registrationId];
        if (isReservedConversationWorkspace(storedWorkspace)) {
          writeStderrLine(
            `qwen serve: skipping persisted workspace registration ${JSON.stringify(
              storedWorkspace,
            )}: path is reserved for Conversations`,
          );
          continue;
        }
        let cwd: string;
        try {
          cwd = validateAndCanonicalizeWorkspace(storedWorkspace);
          readSshWorkspace(cwd);
        } catch (err) {
          writeStderrLine(
            `qwen serve: skipping persisted workspace registration ${JSON.stringify(
              storedWorkspace,
            )}: ${err instanceof Error ? err.message : String(err)}`,
          );
          continue;
        }
        if (isReservedConversationWorkspace(cwd)) {
          writeStderrLine(
            `qwen serve: skipping persisted workspace registration ${JSON.stringify(
              storedWorkspace,
            )}: path is reserved for Conversations`,
          );
          continue;
        }
        const existingInput = workspaceInputs.find(
          (workspace) => workspace.cwd === cwd,
        );
        if (existingInput) {
          existingInput.registrationIds.push(registrationId);
          existingInput.displayName ??= displayName;
          continue;
        }
        const nested = workspaceInputs.some(
          (workspace) =>
            isWithinRoot(cwd, workspace.cwd) ||
            isWithinRoot(workspace.cwd, cwd),
        );
        if (nested) {
          writeStderrLine(
            `qwen serve: skipping persisted workspace registration ${JSON.stringify(
              storedWorkspace,
            )}: path nests with an explicit or earlier restored workspace`,
          );
          continue;
        }
        workspaceInputs.push({
          raw: storedWorkspace,
          cwd,
          displayName,
          removable: true,
          registrationIds: [registrationId],
        });
      }
    } catch (err) {
      writeStderrLine(
        `qwen serve: failed to read persisted workspace registrations: ${
          err instanceof Error ? err.message : String(err)
        }; continuing with explicit workspaces only`,
      );
    }
  }
  if (workspaceInputs.length > opts.maxRegisteredWorkspaces!) {
    throw new Error(
      `${explicitWorkspaceCount} explicit + ${
        workspaceInputs.length - explicitWorkspaceCount
      } restored workspaces exceed the configured limit of ${opts.maxRegisteredWorkspaces}. ` +
        'Restart with the previous capacity, forget registrations and reduce explicit --workspace values before lowering the limit. The registration store was not changed.',
    );
  }
  if (workspaceInputs.length > 1 && deps.bridge) {
    throw new Error(
      'Injected bridge dependencies are only supported with a single workspace; ' +
        'multiple --workspace values require runQwenServe to construct one bridge per workspace.',
    );
  }
  // Canonicalize ONCE here so `/capabilities` and the POST /session
  // fallback (both via server.ts) AND the bridge agree on the same
  // path. Without this, server.ts and the bridge each compute
  // `boundWorkspace` independently; on symlinks or case-insensitive
  // filesystems the bridge's `realpathSync.native` form diverges from
  // server.ts's raw `opts.workspace` and clients see one path on
  // `/capabilities` but another on `POST /session` responses.
  //
  // 日本語
  // ここで「一度だけ」正規化することで、`/capabilities` と POST /session のフォールバック（どちらも server.ts 経由）、
  // そしてブリッジが同じパスで一致する。これが無いと server.ts とブリッジがそれぞれ独自に `boundWorkspace` を
  // 計算し、シンボリックリンクや大文字小文字を区別しないファイルシステムでは、ブリッジの `realpathSync.native` 形式が
  // server.ts の生の `opts.workspace` と食い違い、クライアントは `/capabilities` と `POST /session` の応答で
  // 異なるパスを見ることになる。
  // 【注意: 実装との差異】このコメントの直後に正規化処理は無い。実際の正規化は上の workspaceInputs 構築時
  // （validateAndCanonicalizeWorkspaceInput など）に行われ、boundWorkspace は上で
  // `workspaceInputs[0]!.cwd` として確定している。

  // Read a lightweight settings summary once at boot for startup-time fields
  // used before the full runtime settings loader is allowed onto the hot path.
  //
  // 日本語
  // 起動時に軽量な settings の要約を一度だけ読み込む。完全なランタイム用 settings ローダーをホットパスに
  // 載せてよくなる前に使う、起動時のフィールド用。
  let contextFilenameForInit: string | undefined;
  let permissionPolicy: PermissionPolicy | undefined;
  let permissionConsensusQuorum: number | undefined;
  let bootSettings: ServeFastPathSettings | undefined;
  let sessionArtifactsPersistenceAvailable = true;
  try {
    bootSettings =
      deps.bootSettings ??
      loadServeFastPathSettings(boundWorkspace, {
        onWorkspaceSettingsError: (error) => {
          writeStderrLine(
            `qwen serve: ignoring unreadable workspace settings for ${boundWorkspace} ` +
              `(${error.message}); operator settings are still applied.`,
          );
        },
      });
    sessionArtifactsPersistenceAvailable =
      sessionArtifactsPersistenceAvailableFromSettings(bootSettings);
    contextFilenameForInit = extractContextFilename(
      bootSettings.context?.fileName,
    );
    const policyConfig = bootSettings.policy ?? {};
    const resolved = validatePolicyConfig(policyConfig);
    permissionPolicy = resolved.permissionPolicy;
    permissionConsensusQuorum = resolved.permissionConsensusQuorum;
  } catch (err) {
    // Invalid policy values must fail startup loudly. Discriminate by
    // error class rather than substring-matching the message.
    //
    // 日本語
    // 不正なポリシー値は起動を明確に失敗させなければならない。メッセージの部分文字列一致ではなく、
    // エラーのクラスで判別する。
    if (
      err instanceof InvalidPolicyConfigError ||
      err instanceof InvalidExecutionSandboxConfigError
    ) {
      throw err;
    }
    // All other settings-read failures (corrupted JSON, transient
    // disk IO) fall back to defaults so the daemon stays bootable.
    //
    // 日本語
    // それ以外の settings 読み込み失敗（壊れた JSON、一時的なディスク IO エラー）はデフォルト値に
    // フォールバックし、デーモンを起動可能に保つ。
    writeStderrLine(
      `qwen serve: could not read settings for context.fileName / ` +
        `policy.* / serve.channels / serve.tokenQr / serve.maxSessions ` +
        `(${err instanceof Error ? err.message : String(err)}); ` +
        `falling back to defaults. Restart with a valid settings.json ` +
        `to apply context.fileName / policy.* / serve.channels / ` +
        `serve.tokenQr / serve.maxSessions overrides.`,
    );
  }
  if (opts.maxSessions === undefined) {
    const settingsMaxSessions = maxSessionsFromSettings(bootSettings?.serve);
    if (settingsMaxSessions !== undefined) {
      opts.maxSessions = settingsMaxSessions;
    }
  }
  assertExecutionSandboxSupported(
    bootSettings ?? {},
    'serve / ACP / web terminals',
  );
  // Resolved here, outside the settings try/catch, so an invalid action
  // template refuses startup the way an invalid policy does: a typo that
  // silently disabled delivery would be worse than a loud failure. The
  // module is imported dynamically to stay out of the fast path's pre-listen
  // closure, like every other runtime server module.
  //
  // 日本語
  // settings の try/catch の外でここで解決するので、不正なアクションテンプレートは不正なポリシーと同様に
  // 起動を拒否する: 配信を黙って無効化するタイプミスは、明確な失敗より悪い。このモジュールは他のすべての
  // ランタイム用サーバーモジュールと同様、fast path の listen 前の依存閉包に入らないよう動的 import する。
  // 【補足】PR watch = セッションに紐づく GitHub PR の状態（open → merged 等）を監視して通知する機能。
  const prWatchConfigMod = await import('./server/pr-watch-config.js');
  const sessionPrWatchConfig = prWatchConfigMod.resolveSessionPrWatchConfig(
    bootSettings?.serve?.sessionPrWatch,
    process.env,
    writeStderrLine,
  );
  // One locale for both PR-watch seams, read once at boot like the channel
  // worker reads it at startup. The resolver is import-free so it stays out of
  // the channel runtime's dependency chain.
  //
  // 日本語
  // 両方の PR-watch の接点で使うロケールを 1 つ、チャネルワーカーが起動時に読むのと同じく起動時に一度だけ読む。
  // リゾルバーは import を持たないので、チャネルランタイムの依存チェーンに入らない。
  const sessionPrWatchLanguage = resolveChannelLocale(
    bootSettings?.general?.language,
  );
  // Init daemon logger early so all subsequent lifecycle events
  // (bridge spawn diagnostics, shutdown errors) are captured to file.
  //
  // 日本語
  // デーモンロガーを早めに初期化し、以降のライフサイクルイベント（ブリッジ起動時の診断、
  // シャットダウン時のエラー）をすべてファイルに記録する。
  const daemonLogBaseDir = await resolveDaemonLogBaseDirForRun({
    deps,
    bootSettings,
    boundWorkspace,
  });
  const daemonLog: DaemonLogger = await initDaemonLogger({
    boundWorkspace,
    baseDir: daemonLogBaseDir,
  });
  loggerLifecycle.initialized(daemonLog);
  let channelSelectionFromSettings = false;
  // An explicit `--channel` selection bounds what this daemon hosts, at boot
  // and afterwards, so it has to be remembered before the settings restore
  // below can overwrite `opts.channelSelection` with its own.
  //
  // 日本語
  // 明示的な `--channel` 指定は、このデーモンがホストするもの（起動時もその後も）の範囲を決めるので、
  // 下の settings 復元が `opts.channelSelection` を自分の値で上書きする前に記憶しておく必要がある。
  const channelSelectionFromFlag = opts.channelSelection !== undefined;
  // Which workspace a channel name belongs to when ownership is otherwise
  // ambiguous. Two layers: the boot hints record the workspace that listed the
  // name in its own `serve.channels` and never change, and the committed groups
  // layer over them so a later runtime change resolves the way the running
  // groups do. A commit only overrides the names it carries, so a channel
  // toggled off and back on still resolves the way it did at boot instead of
  // turning ambiguous until the next restart. A boot hint naming a workspace
  // that is no longer registered is inert: `resolveChannelWorkspaceGroups` only
  // takes a hint that matches one of the live owners.
  //
  // 日本語
  // 所有者が曖昧な場合に、あるチャネル名がどのワークスペースに属するか。2 層構造: 起動時ヒントは、自身の
  // `serve.channels` にその名前を列挙したワークスペースを記録し、決して変わらない。確定済みグループはその上に
  // 重なり、後のランタイム変更が稼働中のグループと同じように解決されるようにする。確定は自分が持つ名前だけを
  // 上書きするので、いったんオフにして再びオンにしたチャネルも、次の再起動まで曖昧になるのではなく、起動時と
  // 同じように解決される。もう登録されていないワークスペースを指す起動時ヒントは効力を持たない:
  // `resolveChannelWorkspaceGroups` は、生きている所有者のいずれかと一致するヒントだけを採用する。
  const bootChannelOwnerHints = new Map<string, string>();
  let channelOwnerHints: ReadonlyMap<string, string> = new Map();
  // Names a non-primary workspace contributed, which may be dropped instead of
  // stranding the other workspaces. Empty for an explicit `--channel`
  // selection and for every runtime change, both of which stay fail-fast.
  //
  // 日本語
  // プライマリ以外のワークスペースが提供した名前。他のワークスペースを巻き添えにする代わりに、これらは
  // 捨ててもよい。明示的な `--channel` 指定とすべてのランタイム変更では空で、どちらも即時失敗（fail-fast）のまま。
  let channelStartupTolerantNames: ReadonlySet<string> = new Set();
  // Workspaces whose own `serve.channels` this daemon has already restored
  // after boot. A workspace is restored once per daemon: activation fires
  // again when a workspace is removed and registered again, or when its trust
  // is re-materialized, and repeating the restore there would undo an operator
  // who stopped one of those channels in between.
  //
  // 日本語
  // このデーモンが起動後に自身の `serve.channels` を既に復元したワークスペース。復元はデーモンにつき
  // ワークスペースごとに 1 回: ワークスペースが削除されて再登録されたときや、トラストが再実体化されたときにも
  // アクティベーションは再び発火するが、そこで復元を繰り返すと、その間にそのチャネルの一部を停止した
  // 運用者の操作を取り消してしまう。
  const lateRestoredWorkspaces = new Set<string>();
  // Every workspace that listed each boot name in its own `serve.channels`, so
  // a name the boot restore drops is reported against the workspaces that
  // asked for it.
  //
  // 日本語
  // 各起動時チャネル名を自身の `serve.channels` に列挙したすべてのワークスペース。起動時の復元で落とされた
  // 名前を、それを求めたワークスペースに対して報告できるようにする。
  let bootChannelClaimants: ReadonlyMap<string, readonly string[]> = new Map();
  // `serve.channels` names this daemon did not bring up, for the workspace
  // channel list and daemon status: a name that failed to restore never joins
  // the committed selection, so neither would otherwise see it.
  //
  // A record retires by itself once the state it describes is no longer true,
  // rather than on an event: the name can be committed later by another
  // workspace's restore, and the workspace can be disposed while its own
  // restore is still queued on the channel-control lane, so there is no one
  // event to hook. An unavailable registry means the daemon is still coming
  // up, which is not evidence that a workspace has gone.
  //
  // 日本語
  // このデーモンが起動できなかった `serve.channels` の名前（ワークスペースのチャネル一覧とデーモン状態用）:
  // 復元に失敗した名前は確定済みの選択に加わらないので、そうしないとどちらからも見えない。
  //
  // 記録はイベントではなく、それが表す状態がもう真でなくなった時点で自然に消える: その名前は後で別の
  // ワークスペースの復元によって確定されうるし、ワークスペースは自身の復元がまだチャネル制御レーンで
  // 待機中のうちに破棄されうるので、フックすべき単一のイベントが無い。レジストリが利用不可というのは
  // デーモンがまだ起動途中ということであり、ワークスペースが消えた証拠ではない。
  const channelRestoreFailures = createChannelRestoreFailures({
    isStale: (failure) => {
      if (
        channelWorkerManager?.committedChannelNames().includes(failure.channel)
      ) {
        return true;
      }
      const registry = (runtimeApp ?? runtimeAppForCleanup)?.locals?.[
        'workspaceRegistry'
      ] as WorkspaceRegistry | undefined;
      return registry
        ? !registry.getByWorkspaceCwd(failure.workspaceCwd)
        : false;
    },
  });
  // Whether an operator stopped channel hosting through `DELETE
  // /workspace/channel`. The manager cannot say so on its own: one created by
  // a read — listing channels creates it — and one whose hosting was stopped
  // both report `enabled: false, selection: null`, and so does one whose own
  // late restore failed. So the stop is recorded where it happens, only when
  // it actually stopped something, and cleared only by a selection that
  // commits.
  //
  // 日本語
  // 運用者が `DELETE /workspace/channel` でチャネルのホストを停止したかどうか。マネージャー自身はそれを判別できない:
  // 読み取り（チャネル一覧の取得で生成される）で作られたものも、ホストを停止したものも、自身の遅延復元に
  // 失敗したものも、すべて `enabled: false, selection: null` を報告する。そこで停止は発生した場所で、
  // 実際に何かを停止した場合だけ記録し、確定した選択によってのみ解除する。
  let channelHostingStoppedByOperator = false;
  // A boot restore declined because another instance held the channel-service
  // lease must bind late restores for the whole run: the runtime lease re-check
  // only sees the pidfile's current state, so once the holder's record is gone
  // (holder exit, stale sweep) a registering workspace would otherwise re-admit
  // the very channels boot refused (#17479). Cleared only by a selection that
  // commits, like the operator stop above.
  //
  // 日本語
  // 別インスタンスがチャネルサービスのリースを保持していたために起動時の復元を辞退した場合、その実行の間は
  // 遅延復元もずっと拘束しなければならない: ランタイムのリース再確認は pidfile の現在の状態しか見ないので、
  // 保持者のレコードが消えると（保持者の終了、古いレコードの掃除）、登録中のワークスペースが起動時に拒否した
  // チャネルを再び受け入れてしまう（#17479）。上の運用者による停止と同様、確定した選択によってのみ解除する。
  let channelHostingDeclinedByConflict = false;
  // The boot warn naming the conflicting holder rotates out on a long-running
  // daemon; keep the sanitized reason so every later skip restates it instead
  // of leaving the operator unable to tell a recorded decision from a bug.
  //
  // 日本語
  // 競合した保持者を名指しする起動時の警告は、長時間動くデーモンではログのローテーションで消えてしまう。
  // サニタイズ済みの理由を保持し、以後のスキップのたびにそれを再掲する。そうしないと運用者は記録済みの
  // 判断とバグを区別できない。
  let channelDeclineReason: string | undefined;
  const reportConfiguredChannelStartupFailure = (error: unknown): void => {
    const message = sanitizeLogText(
      redactLogCredentials(
        error instanceof Error ? error.message : String(error),
      ),
      512,
    );
    const detail = /[.!?]$/.test(message) ? message : `${message}.`;
    writeStderrLine(
      `qwen serve: workspace serve.channels was not restored: ${detail} ` +
        `Continuing without channels.`,
    );
    daemonLog.warn(
      `workspace serve.channels was not restored: ${detail} Continuing without channels`,
    );
  };
  const reportStartupChannelDiagnostic = (
    diagnostic: StartupChannelDiagnostic,
  ): void => {
    const detail = sanitizeLogText(
      redactLogCredentials(diagnostic.message),
      512,
    );
    if (diagnostic.code === 'invalid_entry') {
      // Matches the pre-multi-workspace behavior: a single unusable entry is
      // an operator typo, not something worth a boot banner.
      //
      // 日本語
      // マルチワークスペース以前の挙動に合わせる: 使えないエントリが 1 つあるのは運用者のタイプミスであり、
      // 起動時のバナーに出すほどのことではない。
      daemonLog.warn(detail, { workspaceCwd: diagnostic.workspaceCwd });
      return;
    }
    if (diagnostic.code === 'claimed_by_multiple_workspaces') {
      // Two workspaces listing the same name is what the per-workspace toggle
      // produces, and ownership still resolves from the channel config alone,
      // so the channel usually starts exactly as configured. Only a resolution
      // that actually fails costs the operator a channel, and that reports
      // itself; this one stays out of the boot banner.
      //
      // 日本語
      // 2 つのワークスペースが同じ名前を列挙するのはワークスペースごとの切り替えで生じることで、所有者は
      // チャネル設定だけから解決できるので、チャネルはたいてい設定どおりに起動する。運用者がチャネルを失うのは
      // 解決が実際に失敗した場合だけで、それは自ら報告される。このケースは起動時のバナーには出さない。
      daemonLog.warn(detail, {
        code: diagnostic.code,
        workspaceCwd: diagnostic.workspaceCwd,
        ...(diagnostic.channel ? { channel: diagnostic.channel } : {}),
      });
      return;
    }
    writeStderrLine(
      `qwen serve: workspace ${JSON.stringify(
        diagnostic.workspaceCwd,
      )} serve.channels: ${detail}`,
    );
    daemonLog.warn(`workspace serve.channels not fully restored: ${detail}`, {
      code: diagnostic.code,
      workspaceCwd: diagnostic.workspaceCwd,
      ...(diagnostic.channel ? { channel: diagnostic.channel } : {}),
    });
  };
  const startupChannelWorkspaces = workspaceInputs
    .filter((workspace) => !readSshWorkspace(workspace.cwd))
    .map((workspace, index) => ({
      workspaceCwd: workspace.cwd,
      primary: index === 0,
    }));
  const loadStartupChannelsFor = (workspaceCwd: string): unknown =>
    (workspaceCwd === boundWorkspace
      ? bootSettings
      : loadServeFastPathSettings(workspaceCwd)
    )?.serve?.channels;
  /**
   * One workspace's own startup channels, for a workspace whose runtime was
   * activated after boot. `primary` is passed through rather than assumed:
   * activation also fires for the primary workspace when its trust is
   * re-materialized, and a primary `all` must not be reported as a workspace
   * that "was not restored".
   *
   * 日本語
   * 起動後にランタイムがアクティベートされたワークスペースについて、そのワークスペース自身の起動時チャネル。
   * `primary` は決め打ちせず引き渡す: アクティベーションはトラストが再実体化されたときにプライマリ
   * ワークスペースでも発火し、プライマリの `all` を「復元されなかった」ワークスペースとして報告してはならない。
   */
  const startupChannelsForWorkspace = (workspaceCwd: string): string[] => {
    if (opts.profile === 'hosted-harness') return [];
    const restored = resolveStartupChannelSelection({
      // Never the primary workspace, and read from disk rather than from the
      // boot snapshot: this runs long after boot, and the file may have been
      // edited since — through the management API among other things.
      //
      // 日本語
      // 決してプライマリワークスペースではなく、起動時のスナップショットではなくディスクから読む:
      // これは起動よりずっと後に実行され、ファイルはその間に（管理 API 経由なども含め）編集されているかもしれない。
      workspaces: [{ workspaceCwd, primary: false }],
      loadStartupChannels: (cwd) =>
        loadServeFastPathSettings(cwd)?.serve?.channels,
    });
    for (const diagnostic of restored.diagnostics) {
      reportStartupChannelDiagnostic(diagnostic);
    }
    return restored.selection?.mode === 'names' ? restored.selection.names : [];
  };
  if (
    opts.profile !== 'hosted-harness' &&
    !opts.channelSelection &&
    (bootSettings?.serve?.channels !== undefined ||
      startupChannelWorkspaces.length > 1)
  ) {
    try {
      const restored = resolveStartupChannelSelection({
        workspaces: startupChannelWorkspaces,
        // The fast path already read the primary workspace; every other
        // registered workspace is read here, through the same loader, so a
        // secondary workspace contributes exactly what it would contribute if
        // it were the one the daemon bound to.
        //
        // 日本語
        // fast path が既にプライマリワークスペースを読んでいる。他のすべての登録済みワークスペースはここで同じ
        // ローダーを通して読むので、セカンダリワークスペースは、それがデーモンの束縛先だった場合と全く同じものを提供する。
        loadStartupChannels: loadStartupChannelsFor,
      });
      for (const diagnostic of restored.diagnostics) {
        reportStartupChannelDiagnostic(diagnostic);
      }
      opts.channelSelection = restored.selection;
      if (opts.channelSelection) {
        channelSelectionFromSettings = true;
        for (const [name, owner] of restored.ownerHints) {
          bootChannelOwnerHints.set(name, owner);
        }
        channelOwnerHints = new Map(bootChannelOwnerHints);
        channelStartupTolerantNames = restored.tolerantNames;
        bootChannelClaimants = restored.claimants;
        channelRuntime = await ensureChannelRuntime();
        daemonLog.info('restoring channels from workspace serve.channels', {
          channels: channelSelectionNames(opts.channelSelection),
          workspaceCwd: boundWorkspace,
          ...(restored.ownerHints.size > 0
            ? {
                // The daemon log renders each field with String(), so an
                // object here would print as "[object Object]".
                //
                // 日本語
                // デーモンログは各フィールドを String() で描画するので、ここにオブジェクトを置くと
                // "[object Object]" と表示されてしまう。
                requestedByWorkspace: [...restored.ownerHints]
                  .map(([name, owner]) => `${name}@${owner}`)
                  .join(','),
              }
            : {}),
        });
      }
    } catch (error) {
      opts.channelSelection = undefined;
      reportConfiguredChannelStartupFailure(error);
    }
  }
  // Per-workspace .env loads keep running after boot (skill status, voice
  // capability checks, settings reloads); boot stderr is long gone by then,
  // so fresh loader-key rejections must land in the durable daemon log or
  // they vanish without a diagnostic.
  //
  // 日本語
  // ワークスペースごとの .env 読み込みは起動後も続く（スキル状態、音声機能のチェック、settings の再読込）。
  // その頃には起動時の stderr はとうに失われているので、新たなローダーキーの拒否は永続的なデーモンログに
  // 残さないと、診断情報なしに消えてしまう。
  const loaderRejectionReporter: LoaderKeyRejectionReporter = (
    source,
    freshKeys,
  ) => {
    daemonLog.warn(
      'rejected loader-affecting env keys; they were not applied',
      {
        source,
        rejectedKeys: freshKeys,
      },
    );
  };
  setLoaderKeyRejectionReporter(loaderRejectionReporter);
  loggerLifecycle.reporterInstalled(loaderRejectionReporter);
  // Boot stderr rarely survives desktop/systemd daemon launches, so persist
  // the scrub decision in the durable daemon log as well.
  //
  // 日本語
  // デスクトップ/systemd 経由のデーモン起動では起動時の stderr はめったに残らないので、
  // スクラブの判断も永続的なデーモンログに記録する。
  if (scrubbedLoaderEnvKeys.length > 0) {
    daemonLog.info(
      'scrubbed inherited loader env vars from the daemon process; ' +
        'session subprocesses will not inherit them',
      { removedKeys: scrubbedLoaderEnvKeys },
    );
  }
  // The serve fast path rejects loader keys before this logger exists, and
  // its stderr warnings rarely survive desktop/systemd launches either.
  //
  // 日本語
  // serve の fast path はこのロガーができる前にローダーキーを拒否しており、その stderr 警告も
  // デスクトップ/systemd 起動ではめったに残らない。
  const fastPathRejectedLoaderKeys = consumeServeFastPathRejectedLoaderKeys();
  if (fastPathRejectedLoaderKeys.length > 0) {
    daemonLog.info(
      'rejected loader-affecting env keys during serve fast-path boot; ' +
        'they were not applied to the daemon process',
      { rejectedKeys: fastPathRejectedLoaderKeys },
    );
  }
  let loggerPublished = false;
  let loggerSignalOwned = false;
  writeStderrLine(
    `qwen serve: daemon log → ${daemonLog.getLogPath() || '(disabled)'}`,
  );

  // The MCP client guardrails enforce in the ACP child process (where
  // `McpClientManager` lives), not the daemon. Forward the budget
  // config via env vars so the child's `readBudgetFromEnv()` picks
  // them up. Use per-handle env overrides via
  // `BridgeOptions.childEnvOverrides` instead of mutating global
  // `process.env`, so concurrent embedded daemons don't race.
  //
  // 日本語
  // MCP クライアントのガードレールはデーモンではなく ACP 子プロセス（`McpClientManager` がいる場所）で強制される。
  // 予算設定を環境変数で転送し、子プロセスの `readBudgetFromEnv()` が拾えるようにする。グローバルな
  // `process.env` を変更する代わりに `BridgeOptions.childEnvOverrides` によるハンドルごとの環境上書きを使い、
  // 同時に動く組み込みデーモン同士が競合しないようにする。
  if (opts.mcpClientBudget !== undefined) {
    if (
      !Number.isFinite(opts.mcpClientBudget) ||
      !Number.isInteger(opts.mcpClientBudget) ||
      opts.mcpClientBudget <= 0
    ) {
      throw new TypeError(
        `Invalid mcpClientBudget: ${opts.mcpClientBudget}. Must be a positive integer.`,
      );
    }
  }
  if (opts.mcpBudgetMode === 'enforce' && opts.mcpClientBudget === undefined) {
    throw new Error(
      'mcpBudgetMode="enforce" requires a positive mcpClientBudget. ' +
        'Pass mcpClientBudget=N, or set mcpBudgetMode to "warn" or "off".',
    );
  }
  // Validate the deadline options on the explicit option path.
  // The env path is already validated inside `parseDeadlineEnv`. Boot-
  // loud so an embedded caller passing `{ promptDeadlineMs: -5 }`
  // doesn't end up with a daemon that silently fails to enforce the
  // cap, leaving the operator believing the timeout is active.
  //
  // 日本語
  // 明示オプションの経路でデッドライン系オプションを検証する。環境変数の経路は `parseDeadlineEnv` 内で既に検証済み。
  // 起動時に明確に失敗させるので、`{ promptDeadlineMs: -5 }` を渡した組み込み利用者が、上限を黙って
  // 強制しないデーモンを得て、運用者がタイムアウトが有効だと思い込むことはない。
  if (opts.promptDeadlineMs !== undefined) {
    if (!isPositiveIntegerMs(opts.promptDeadlineMs)) {
      throw new TypeError(
        `Invalid promptDeadlineMs: ${opts.promptDeadlineMs}. Must be a positive integer (milliseconds).`,
      );
    }
    assertTimerDelayInRange('promptDeadlineMs', opts.promptDeadlineMs);
  }
  if (opts.maxSessions !== undefined) {
    if (Number.isNaN(opts.maxSessions) || opts.maxSessions < 0) {
      throw new TypeError(
        `Invalid maxSessions: ${opts.maxSessions}. Must be a number >= 0 ` +
          `(0 / Infinity = unlimited).`,
      );
    }
  }
  if (opts.maxTotalSessions !== undefined) {
    if (!isNonNegativeIntegerOrInfinity(opts.maxTotalSessions)) {
      throw new TypeError(
        `Invalid maxTotalSessions: ${opts.maxTotalSessions}. Must be a non-negative integer ` +
          `(0 / Infinity = unlimited).`,
      );
    }
  }
  if (opts.maxPendingPromptsPerSession !== undefined) {
    if (!isNonNegativeIntegerOrInfinity(opts.maxPendingPromptsPerSession)) {
      throw new TypeError(
        `Invalid maxPendingPromptsPerSession: ${opts.maxPendingPromptsPerSession}. Must be a non-negative integer (0 / Infinity = unlimited).`,
      );
    }
  }
  if (opts.eventRingSize !== undefined) {
    if (
      !Number.isInteger(opts.eventRingSize) ||
      opts.eventRingSize < 1 ||
      opts.eventRingSize > MAX_EVENT_RING_SIZE
    ) {
      throw new TypeError(
        `Invalid eventRingSize: ${opts.eventRingSize}. ` +
          `Must be a positive integer in [1, ${MAX_EVENT_RING_SIZE}].`,
      );
    }
  }
  if (opts.compactedReplayMaxBytes !== undefined) {
    normalizeCompactedReplayMaxBytes(opts.compactedReplayMaxBytes);
  }
  if (opts.maxJournalEvents !== undefined) {
    normalizeMaxJournalEvents(opts.maxJournalEvents);
  }
  if (opts.maxJournalBytes !== undefined) {
    normalizeMaxJournalBytes(opts.maxJournalBytes);
  }
  if (opts.writerIdleTimeoutMs !== undefined) {
    if (!isPositiveIntegerMs(opts.writerIdleTimeoutMs)) {
      throw new TypeError(
        `Invalid writerIdleTimeoutMs: ${opts.writerIdleTimeoutMs}. Must be a positive integer (milliseconds).`,
      );
    }
  }
  if (opts.channelIdleTimeoutMs !== undefined) {
    if (
      !Number.isFinite(opts.channelIdleTimeoutMs) ||
      !Number.isInteger(opts.channelIdleTimeoutMs) ||
      opts.channelIdleTimeoutMs < 0
    ) {
      throw new TypeError(
        `Invalid channelIdleTimeoutMs: ${opts.channelIdleTimeoutMs}. Must be a non-negative integer (milliseconds, 0 = immediate kill).`,
      );
    }
  }
  if (opts.sessionReapIntervalMs !== undefined) {
    if (!isNonNegativeIntegerMs(opts.sessionReapIntervalMs)) {
      throw new TypeError(
        `Invalid sessionReapIntervalMs: ${opts.sessionReapIntervalMs}. Must be a non-negative integer (milliseconds, 0 = disabled).`,
      );
    }
  }
  if (opts.sessionIdleTimeoutMs !== undefined) {
    if (!isNonNegativeIntegerMs(opts.sessionIdleTimeoutMs)) {
      throw new TypeError(
        `Invalid sessionIdleTimeoutMs: ${opts.sessionIdleTimeoutMs}. Must be a non-negative integer (milliseconds, 0 = disabled).`,
      );
    }
  }
  if (opts.sessionPromptSettledCloseGraceMs !== undefined) {
    if (!isNonNegativeIntegerMs(opts.sessionPromptSettledCloseGraceMs)) {
      throw new TypeError(
        `Invalid sessionPromptSettledCloseGraceMs: ${opts.sessionPromptSettledCloseGraceMs}. Must be a non-negative integer (milliseconds, 0 = disabled).`,
      );
    }
  }
  if (opts.initializeTimeoutMs !== undefined) {
    if (!isPositiveIntegerMs(opts.initializeTimeoutMs)) {
      throw new TypeError(
        `Invalid initializeTimeoutMs: ${opts.initializeTimeoutMs}. Must be a positive integer (milliseconds).`,
      );
    }
    assertTimerDelayInRange('initializeTimeoutMs', opts.initializeTimeoutMs);
  }
  const sessionRestoreTimeoutMs = resolveSessionRestoreTimeoutMs(opts);
  opts.sessionRestoreTimeoutMs = sessionRestoreTimeoutMs;
  // Validate here (not just in the yargs handler) so embedded callers of
  // `runQwenServe({ permissionResponseTimeoutMs })` also fail loud: the
  // bridge treats a non-finite / negative value as the "disabled"
  // sentinel, which would silently drop the permission deadline. Mirrors
  // `channelIdleTimeoutMs`; out-of-range values are clamped by the bridge.
  //
  // 日本語
  // ここで（yargs のハンドラーだけでなく）検証するので、`runQwenServe({ permissionResponseTimeoutMs })` を呼ぶ
  // 組み込み利用者も明確に失敗する: ブリッジは非有限値・負の値を「無効」の番兵値として扱うため、パーミッションの
  // 期限が黙って外れてしまう。`channelIdleTimeoutMs` と同様。範囲外の値はブリッジが丸める。
  if (opts.permissionResponseTimeoutMs !== undefined) {
    if (
      !Number.isFinite(opts.permissionResponseTimeoutMs) ||
      !Number.isInteger(opts.permissionResponseTimeoutMs) ||
      opts.permissionResponseTimeoutMs < 0
    ) {
      throw new TypeError(
        `Invalid permissionResponseTimeoutMs: ${opts.permissionResponseTimeoutMs}. Must be a non-negative integer (milliseconds, 0 = disabled / wait forever).`,
      );
    }
  }
  const rawExternalToolGuard = (opts as { externalToolGuard?: unknown })
    .externalToolGuard;
  if (
    rawExternalToolGuard !== undefined &&
    (typeof rawExternalToolGuard !== 'object' ||
      rawExternalToolGuard === null ||
      (rawExternalToolGuard as { mode?: unknown }).mode !== 'required')
  ) {
    throw new TypeError(
      "Invalid externalToolGuard: omit it for off mode or set mode to 'required'.",
    );
  }
  opts.maxTotalSessions ??= deriveDefaultMaxTotalSessions(
    opts.maxSessions,
    workspaceInputs.length,
    opts.maxRegisteredWorkspaces!,
  );
  // Per-handle env overrides: `undefined` value means "scrub this
  // var from the child env" — important when a different daemon
  // in the same process set the var globally previously. Always
  // set both keys explicitly (to value or `undefined`) so each
  // child's MCP budget env is fully determined by this handle's
  // options, with no inheritance from process.env's current state.
  //
  // If the daemon parent process has the pool kill switch
  // (`QWEN_SERVE_NO_MCP_POOL=1`) in its own env, infer
  // `mcpPoolActive: false` so the capabilities envelope drops the
  // `mcp_workspace_pool` + `mcp_pool_restart` tags.
  //
  // 日本語
  // ハンドルごとの環境上書き: 値が `undefined` は「子プロセスの環境からこの変数を消す」を意味する — 同じプロセス内の
  // 別のデーモンが以前にその変数をグローバルに設定していた場合に重要。両方のキーを常に明示的に（値か `undefined` に）
  // 設定し、各子プロセスの MCP 予算の環境が、process.env の現在の状態から継承されることなく、このハンドルの
  // オプションだけで完全に決まるようにする。
  //
  // デーモンの親プロセス自身の環境にプールの停止スイッチ（`QWEN_SERVE_NO_MCP_POOL=1`）があれば、
  // `mcpPoolActive: false` と推論し、capabilities の応答から `mcp_workspace_pool` と `mcp_pool_restart` のタグを落とす。
  const inheritedNoPool = process.env['QWEN_SERVE_NO_MCP_POOL'] === '1';
  if (opts.mcpPoolActive === undefined && inheritedNoPool) {
    opts.mcpPoolActive = false;
  }
  let externalToolGuardHandler: ExternalToolGuardHandler | undefined;
  if (opts.externalToolGuard?.mode === 'required') {
    if (deps.bridge) {
      throw new Error(
        'Required external tool guarding cannot be combined with an injected bridge.',
      );
    }
    const { RequiredExternalToolGuard } = await import(
      './external-tool-guard-provider.js'
    );
    const provider = new RequiredExternalToolGuard({
      endpoint: opts.externalToolGuard.endpoint,
      token: opts.externalToolGuard.token,
      ...(opts.externalToolGuard.timeoutMs !== undefined
        ? { timeoutMs: opts.externalToolGuard.timeoutMs }
        : {}),
    });
    await provider.initialize();
    externalToolGuardHandler = provider.prepare;
    writeStderrLine(
      'qwen serve: required external tool guard handshake succeeded.',
    );
  }
  // Keep the guard's core helper imports out of the serve fast-path bundle.
  // ガードのコア側ヘルパーの import を serve の fast-path バンドルに含めない。
  const { createDaemonToolGuard } = await import(
    './daemon-git-worktree-guard.js'
  );
  const daemonToolGuardHandler = createDaemonToolGuard(
    externalToolGuardHandler,
  );
  const childEnvOverrides: Record<string, string | undefined> = {
    QWEN_SERVE_MCP_CLIENT_BUDGET:
      opts.mcpClientBudget !== undefined
        ? String(opts.mcpClientBudget)
        : undefined,
    QWEN_SERVE_MCP_BUDGET_MODE: opts.mcpBudgetMode,
    QWEN_SERVE_CDP_TUNNEL_OVER_WS: opts.cdpTunnelOverWs ? '1' : undefined,
    // The Conversations marker is enable-only and scoped to the
    // live-conversation bridge below; every other runtime's child must not
    // inherit it from the daemon's own environment.
    //
    // 日本語
    // Conversations マーカーは有効化専用で、下のライブ会話用ブリッジに限定される。他のすべてのランタイムの
    // 子プロセスは、デーモン自身の環境からそれを継承してはならない。
    [PRIVATE_CONVERSATIONS_RUNTIME_ENV]: undefined,
    [PRIVATE_EXTERNAL_TOOL_GUARD_ENV]: EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
    [PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV]: externalToolGuardHandler
      ? EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE
      : undefined,
  };

  const cliVersionPromise = getCliVersion();
  let cliVersion: string | undefined;

  const diagnosticSink = (line: string, level?: 'info' | 'warn' | 'error') =>
    daemonLog.raw(line, level);

  let actualPort = opts.port;
  let discoveryRecordPath: string | undefined;
  const removeDiscoveryRecord = (): void => {
    if (!discoveryRecordPath) return;
    discoveryRecordPath = undefined;
    try {
      removeDaemonDiscovery(actualPort, { expectedPid: process.pid });
      removeDaemonToken(actualPort, process.pid);
    } catch {
      // Best-effort: a stale record is pruned by `qwen daemon status`.
      // ベストエフォート: 古いレコードは `qwen daemon status` が掃除する。
    }
  };

  // Resolve the built Web Shell SPA so createServeApp can mount the UI at the
  // daemon root. --no-web (serveWebShell=false) skips it. Absent assets (e.g.
  // a --cli-only build that omits packages/web-shell) degrade to API-only
  // with a breadcrumb rather than failing the boot.
  //
  // 日本語
  // ビルド済みの Web Shell SPA を解決し、createServeApp がデーモンのルートに UI をマウントできるようにする。
  // --no-web（serveWebShell=false）ならスキップ。アセットが無い場合（例: packages/web-shell を含まない
  // --cli-only ビルド）は起動を失敗させず、目印のメッセージを残して API 専用に縮退する。
  const webShellDir =
    opts.serveWebShell === false ? undefined : resolveWebShellDir();
  if (optsIn.requireWebShell && !webShellDir) {
    throw new Error('--open-with-auth requires built Web Shell assets.');
  }
  if (opts.serveWebShell !== false) {
    if (!webShellDir) {
      writeStderrLine(
        'qwen serve: Web Shell assets not found; serving API only. ' +
          'Build the web-shell workspace (npm run build) or pass --no-web to silence this.',
      );
    } else {
      // Positive happy-path breadcrumb so operators can confirm the UI is live
      // (the only other lines are negative-path warnings).
      //
      // 日本語
      // 正常系の目印メッセージ。運用者が UI が有効なことを確認できるように（他の出力は異常系の警告だけ）。
      writeStderrLine(`qwen serve: Web Shell UI served from ${webShellDir}`);
      if (!isLoopbackBind(opts.hostname)) {
        writeStderrLine(
          'qwen serve: Web Shell UI is served WITHOUT auth on a non-loopback ' +
            'bind (the static shell has no secrets; the API stays token-gated). ' +
            'Pass --no-web to disable the UI.',
        );
        // The remote same-origin exception matches the browser's Origin
        // against the scheme and Host the daemon's own socket sees, so it
        // covers direct HTTP and WebSocket requests. ANY intermediary
        // that terminates TLS or rewrites the Host header (nginx's default
        // proxy_set_header, k8s Ingress) presents an Origin this daemon
        // cannot match — name them so the operator is not left with a
        // silently read-only shell. Port translation alone forwards Host
        // verbatim and needs nothing.
        //
        // 日本語
        // リモートの同一オリジン例外は、ブラウザーの Origin を、デーモン自身のソケットが見るスキームと Host に
        // 照合するので、直接の HTTP と WebSocket のリクエストはカバーされる。TLS を終端したり Host ヘッダーを
        // 書き換えたりする中継（nginx のデフォルトの proxy_set_header、k8s Ingress）はすべて、このデーモンが
        // 照合できない Origin を提示する — 運用者が黙って読み取り専用になったシェルに取り残されないよう、
        // それらを名指しする。ポート変換だけなら Host はそのまま転送されるので何も必要ない。
        if (!opts.allowOrigins || opts.allowOrigins.length === 0) {
          writeStderrLine(
            'qwen serve: same-origin Web Shell HTTP and WebSocket requests work ' +
              'without --allow-origin. Browsers reaching the daemon through a ' +
              'TLS-terminating proxy still need --allow-origin <origin>. A plain-HTTP ' +
              'intermediary that rewrites the Host header (nginx default ' +
              'proxy_set_header, k8s Ingress) needs --allow-origin <origin> ' +
              'for the origin the browser sees, unless it forwards Host ' +
              'verbatim; port translation alone (ssh -L, docker -p) is fine.',
          );
        }
      }
    }
  }
  // webShellDir is already undefined whenever serveWebShell === false, so this
  // collapses to "did we resolve real assets".
  //
  // 日本語
  // serveWebShell === false のときは webShellDir が既に undefined なので、これは「実際のアセットを
  // 解決できたか」に帰着する。
  const webShellMounted = !!webShellDir;
  const serveAppLifecycle = new ServeAppLifecycleController();
  const restartForUpdate = deps.updateRestartArgv
    ? createDaemonUpdateRestarter({
        argv: deps.updateRestartArgv,
        env: {
          ...daemonRuntimeBaseEnv,
          QWEN_CONVERSATIONS_DIR: liveConversationWorkspace.rootPath,
        },
        token,
        externalToolGuardToken: optsIn.externalToolGuard?.token,
        managedRuntimeBrokerUrl: opts.managedRuntimeBrokerUrl,
        managedRuntimeBrokerToken: opts.managedRuntimeBrokerToken,
        getPort: () => actualPort,
        close: () => serveAppLifecycle.close(),
      })
    : undefined;
  const liveDiscoveryStableBaseDir = path.resolve(
    deps.liveDiscoveryStableBaseDir ?? path.join(os.homedir(), '.qwen'),
  );
  let resolveServeAppStartup!: () => void;
  let rejectServeAppStartup!: (error: Error) => void;
  let serveAppStartupSettled = false;
  const serveAppStartupReady = new Promise<void>((resolve, reject) => {
    resolveServeAppStartup = resolve;
    rejectServeAppStartup = reject;
  });
  void serveAppStartupReady.catch(() => undefined);
  const markServeAppStartupReady = (): void => {
    if (serveAppStartupSettled) return;
    serveAppStartupSettled = true;
    resolveServeAppStartup();
  };
  const markServeAppStartupFailed = (error: Error): void => {
    if (serveAppStartupSettled) return;
    serveAppStartupSettled = true;
    rejectServeAppStartup(error);
  };
  let runtimeApp: Application | undefined;
  let runtimeAppForCleanup: Application | undefined;
  let getWorkspaceRuntimeCoordinatorIfSupported:
    | (typeof import('./workspace-runtime-coordinator.js'))['getWorkspaceRuntimeCoordinatorIfSupported']
    | undefined;
  let bridgeRef: AcpSessionBridge | undefined = deps.bridge;
  let managedProcessRegistry:
    | {
        shutdown(): Promise<void>;
        killAllSync(): void;
      }
    | undefined;
  // Held for daemon status: `observe` mode's whole product is the would-be
  // refusal count, which is useless unless it can be read back out.
  //
  // 日本語
  // デーモン状態の表示用に保持する: `observe` モードの成果物は「拒否していたはずの回数」そのものであり、
  // それを読み出せなければ役に立たない。
  let managedChildHeapPolicy: ChildHeapPolicy | undefined;
  const internalRuntimeBridgesForCleanup: AcpSessionBridge[] = [];
  let daemonEventLoopMonitor:
    | ReturnType<CoreRuntime['startEventLoopLagMonitor']>
    | undefined;
  // Daemon Status metrics-ring sampler: a fixed-cadence timer that seals a
  // bucket plus the window-scoped event-loop histogram it resets each seal.
  // Torn down together with the event-loop monitor on runtime restart/stop.
  //
  // 日本語
  // デーモン状態のメトリクスリング用サンプラー: 一定間隔のタイマーで、バケットと、確定のたびにリセットする
  // ウィンドウ単位のイベントループ遅延ヒストグラムを確定する。ランタイムの再起動/停止時にイベントループ
  // モニターと一緒に破棄される。
  let daemonMetricsSampler: { dispose(): void } | undefined;
  // Load-based fresh-session admission monitor: same teardown group as the
  // metrics sampler, recreated per buildRuntime next to the admission
  // controller it feeds.
  //
  // 日本語
  // 負荷に基づく新規セッションの受け入れ（admission）モニター: メトリクスサンプラーと同じ破棄グループで、
  // buildRuntime のたびに、値を供給する受け入れコントローラーの隣で作り直される。
  let loadAdmissionMonitor: LoadAdmissionMonitor | undefined;
  // Low-frequency sweep refreshing bound-PR state snapshots (open → merged).
  // The refresh module loads via dynamic import (see start site) because it
  // pulls the SessionService chain, which must stay out of the pre-listen
  // static closure; the generation guards dispose-vs-async-start races.
  //
  // 日本語
  // 束縛された PR の状態スナップショット（open → merged）を更新する低頻度の掃引。更新モジュールは
  // SessionService の依存チェーンを引き込み、それは listen 前の静的依存閉包の外に置く必要があるため、
  // 動的 import で読み込む（起動箇所を参照）。世代ガードが破棄と非同期起動の競合を防ぐ。
  let sessionPrRefreshTimer:
    | {
        dispose(): void;
        stopWatch(): Promise<void>;
        drainNow(workspaceCwd: string, sessionId?: string): Promise<void>;
      }
    | undefined;
  let sessionPrRefreshGeneration = 0;
  // Deferred until the timer handle exists AND the hosted channels committed:
  // the timer is created before listen and the alias needs the channel groups,
  // so checking either earlier reports the wrong thing. One-shot.
  //
  // 日本語
  // タイマーのハンドルが存在し、かつホストするチャネルが確定するまで遅延させる: タイマーは listen 前に作られ、
  // 別名（alias）はチャネルグループを必要とするので、どちらかより早く確認すると誤った報告になる。1 回限り。
  let warnPrWatchWithoutTimer: (() => void) | undefined;
  // Kept separately from the timer handle: the event-loop-monitor cleanup
  // disposes and clears that handle before the lifecycle close runs its drains,
  // but the watch still has to stop in order (timer, in-flight work, owner
  // record). The disposed handle's closure stays valid, and disposing twice is
  // a no-op, so the drain can call it afterwards.
  //
  // A buildRuntime re-entry takes the other path — the monitor cleanup disposes
  // the timer without an ordered stop, so the owner record is left behind. That
  // is safe, not a hole in the ordering: the claim returns `retained` for a
  // record whose pid is this process and whose process token verifies, so the
  // restarted timer re-adopts it and no second process can overlap.
  //
  // 日本語
  // タイマーのハンドルとは別に保持する: イベントループモニターの後始末は、ライフサイクルのクローズが
  // ドレイン処理を実行する前にそのハンドルを破棄・クリアしてしまうが、watch は順序どおり（タイマー、
  // 実行中の処理、所有者レコード）に停止する必要がある。破棄済みハンドルのクロージャは有効なままで、
  // 二重の破棄は何もしないので、ドレイン処理は後からそれを呼べる。
  //
  // buildRuntime の再入時は別の経路をとる — モニターの後始末が順序立った停止なしにタイマーを破棄するので、
  // 所有者レコードが残る。これは順序の穴ではなく安全: pid がこのプロセスでプロセストークンが検証できる
  // レコードに対しては、取得処理が `retained` を返すので、再起動したタイマーがそれを引き取り、
  // 2 つ目のプロセスが重なることはない。
  let stopPrWatchOnShutdown: (() => Promise<void>) | undefined;
  serveAppLifecycle.addAppDrain(async () => {
    await stopPrWatchOnShutdown?.();
  });
  let runtimeStartupError: string | undefined;
  let runtimeStarting: Promise<void> | undefined;
  let markRuntimeReady!: () => void;
  let markRuntimeFailed!: (err: Error) => void;
  let runtimeStartupSettled = false;
  let startRuntimeAfterHealth: (() => void) | undefined;
  let startRuntimeForRequest: (() => boolean) | undefined;
  const deferRuntimeUntilFirstHealth =
    deps.resolveOnListen === true && deps.deferRuntimeUntilFirstHealth === true;
  const runtimeReady = new Promise<void>((resolve, reject) => {
    markRuntimeReady = resolve;
    markRuntimeFailed = reject;
  });
  void runtimeReady.catch(() => {});
  const disposeDaemonEventLoopMonitor = (): void => {
    const eventLoopMonitor = daemonEventLoopMonitor;
    daemonEventLoopMonitor = undefined;
    const metricsSampler = daemonMetricsSampler;
    daemonMetricsSampler = undefined;
    const loadMonitor = loadAdmissionMonitor;
    loadAdmissionMonitor = undefined;
    const prRefreshTimer = sessionPrRefreshTimer;
    sessionPrRefreshTimer = undefined;
    sessionPrRefreshGeneration += 1;
    prRefreshTimer?.dispose();
    try {
      eventLoopMonitor?.dispose();
    } catch (err) {
      daemonLog.warn(
        `event loop monitor dispose error: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    try {
      metricsSampler?.dispose();
    } catch (err) {
      daemonLog.warn(
        `metrics sampler dispose error: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    try {
      loadMonitor?.dispose();
    } catch (err) {
      daemonLog.warn(
        `load admission monitor dispose error: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  };
  let channelWorkerManager: ChannelWorkerManager | undefined;
  let channelWorkerManagerStarting: Promise<ChannelWorkerManager> | undefined;
  let channelControlDraining = false;
  let channelWorkspaceGroups: readonly ChannelWorkspaceGroup[] | undefined;
  const channelWebhookEnvByWorkspace = new Map<
    string,
    Readonly<Record<string, string | undefined>>
  >();
  let channelWebhookConfigVersion = 0;
  let refreshChannelWebhookConfigs: (() => void) | undefined;
  let ensureChannelWorkerManager:
    | (() => Promise<ChannelWorkerManager>)
    | undefined;
  const getChannelWebhookConfigSources = (): ChannelWebhookConfigSource[] => {
    const app = runtimeApp ?? runtimeAppForCleanup;
    const registry = app?.locals?.['workspaceRegistry'] as
      | WorkspaceRegistry
      | undefined;
    return (channelWorkspaceGroups ?? []).map((group) => {
      const env =
        registry?.getByWorkspaceCwd(group.workspaceCwd)?.env.effectiveEnv ??
        channelWebhookEnvByWorkspace.get(group.workspaceCwd);
      return {
        workspaceCwd: group.workspaceCwd,
        ...(group.selection.mode === 'names'
          ? { channelNames: group.selection.names }
          : {}),
        ...(env ? { env } : {}),
      };
    });
  };
  const resolveChannelWebhookConfigSource = (
    channelName: string,
  ): ChannelWebhookConfigSource => {
    const source = getChannelWebhookConfigSources().find(
      (source) =>
        !source.channelNames || source.channelNames.includes(channelName),
    );
    if (source) return source;
    const env = channelWebhookEnvByWorkspace.get(boundWorkspace);
    return {
      workspaceCwd: boundWorkspace,
      ...(env ? { env } : {}),
    };
  };
  let closeServerAfterChannelWorkerStartupFailure = false;
  const getChannelWorkerSnapshot = (): ChannelWorkerSnapshot =>
    channelWorkerManager?.primarySnapshot() ?? {
      enabled: false,
      state: 'disabled',
      channels: [],
    };
  const getChannelWorkerSnapshots = (): ChannelWorkerGroupSnapshot[] =>
    channelWorkerManager?.snapshots() ?? [];
  const getChannelWorkerControl = (): ChannelWorkerControlState =>
    channelWorkerManager?.state() ?? {
      enabled: false,
      selection: null,
      transition: 'idle',
      workers: [],
    };
  const daemonDrainingError = () =>
    Object.assign(new Error('Daemon is shutting down.'), {
      code: 'daemon_draining',
    });
  // 【補足】チャネルの選択（どのチャネルをホストするか）を丸ごと置き換える。REST のチャネル管理 API から
  // 呼ばれる。シャットダウン中（channelControlDraining）なら daemon_draining エラーで拒否する。
  const setChannelWorkerSelection = async (
    selection: ServeChannelSelection,
  ): Promise<ChannelWorkerSetResult> => {
    if (channelControlDraining) throw daemonDrainingError();
    const manager = await ensureChannelWorkerManager?.();
    if (!manager) throw new Error('Channel worker manager is unavailable.');
    if (channelControlDraining) {
      await manager.shutdown().catch(() => undefined);
      throw daemonDrainingError();
    }
    const result = await manager.setSelection(selection);
    // Cleared after the commit, not before: a selection that fails leaves
    // hosting exactly as stopped as it was.
    //
    // 日本語
    // 確定の前ではなく後で解除する: 選択が失敗した場合、ホストの状態は停止されたときのまま残る。
    channelHostingStoppedByOperator = false;
    channelHostingDeclinedByConflict = false;
    // The operator chose the whole selection; what the restores did before it
    // is no longer the state anyone needs to act on.
    //
    // 日本語
    // 運用者が選択全体を選んだので、それ以前に復元処理がしたことは、もはや誰かが対処すべき状態ではない。
    channelRestoreFailures.clearAll();
    return result;
  };
  // What a failed late restore left unhosted. A name the worker itself
  // reported gets its own error; every other requested name was rolled back
  // with it (or never started) and carries the restore's error. A name that
  // is committed anyway — hosted before this restore — did not fail.
  // The adapter's own error for each channel a failed startup reported, by
  // channel name. Read structurally: the manager module is loaded lazily, and
  // these run for errors raised before it exists too.
  //
  // 日本語
  // 失敗した遅延復元がホストされないまま残したもの。ワーカー自身が報告した名前にはそれ自身のエラーが付き、
  // 他の要求された名前はすべて一緒にロールバックされた（または起動されなかった）ので、復元のエラーを持つ。
  // いずれにせよ確定された名前（この復元の前からホストされていたもの）は失敗していない。
  // 失敗した起動が報告した各チャネルについて、アダプター自身のエラーをチャネル名をキーにして返す。
  // 構造的に（型に依存せず）読む: マネージャーモジュールは遅延読み込みされ、これらはそれが存在する前に
  // 発生したエラーに対しても実行されるため。
  // 【注意: 実装との差異】前半（「失敗した遅延復元が…」から「…失敗していない。」まで）は直下の
  // channelStartupMessages ではなく、その下の lateRestoreFailures の説明。
  const channelStartupMessages = (err: unknown): Map<string, string> => {
    const startupFailures = (err as { startupFailures?: unknown } | null)
      ?.startupFailures;
    // Keyed by channel alone. The failures belong to one startup attempt, and
    // the supervisor stamps each with the workspace whose settings define the
    // channel — which is not the workspace that listed it when a workspace
    // lists a name another one configures, so matching on that would throw
    // away exactly the adapter error this record exists to carry.
    //
    // 日本語
    // チャネル名だけをキーにする。失敗は 1 回の起動試行に属し、スーパーバイザーは各失敗に、そのチャネルを定義する
    // settings を持つワークスペースを刻印する — あるワークスペースが別のワークスペースで設定された名前を列挙した
    // 場合、それは列挙したワークスペースとは異なるので、ワークスペースで照合すると、まさにこの記録が運ぶべき
    // アダプターのエラーを捨ててしまう。
    return new Map(
      (Array.isArray(startupFailures)
        ? (startupFailures as ChannelStartupAttemptFailure[])
        : []
      ).map((failure) => [failure.channel, failure.message] as const),
    );
  };
  const lateRestoreFailures = (
    workspaceCwd: string,
    requested: readonly string[],
    err: unknown,
  ): ChannelRestoreFailureInput[] => {
    const committed = new Set(channelWorkerManager?.committedChannelNames());
    const reported = channelStartupMessages(err);
    const message = err instanceof Error ? err.message : String(err);
    return requested
      .filter((channel) => !committed.has(channel))
      .map((channel) => ({
        workspaceCwd,
        channel,
        message: reported.get(channel) ?? message,
      }));
  };
  // The same entry checks as `setChannelWorkerSelection` plus the boot-conflict
  // gate, for a change that adds names instead of replacing the selection: the
  // manager computes the delta inside its lane, and an operator's recorded stop
  // is honored there. The gate is deliberately NOT in `setChannelWorkerSelection`:
  // an explicit selection commit is the escape hatch that clears it.
  //
  // 日本語
  // `setChannelWorkerSelection` と同じ入口チェックに起動時競合ゲートを加えたもので、選択を置き換えるのではなく
  // 名前を追加する変更用: マネージャーは自身のレーン内で差分を計算し、運用者の記録済みの停止もそこで尊重される。
  // ゲートは意図的に `setChannelWorkerSelection` には「入れない」: 明示的な選択の確定が、それを解除する逃げ道だから。
  const addChannelsToSelection = async (
    names: readonly string[],
  ): Promise<void> => {
    if (channelControlDraining) throw daemonDrainingError();
    // Backstop, currently redundant: the sole caller (the registration hook)
    // already skips before its once-per-run mark while the decline stands, so
    // this branch is unreachable today. It is kept intentionally so a future
    // second caller cannot re-admit what boot refused; the hook's skip — not
    // this throw — is the enforcement point the tests pin.
    //
    // 日本語
    // 最終防衛線で、現時点では冗長: 唯一の呼び出し元（登録フック）は、辞退が有効な間は 1 回限りの印を付ける前に
    // 既にスキップするので、この分岐は今は到達不能。将来 2 つ目の呼び出し元ができても起動時に拒否したものを
    // 再受け入れできないよう、意図的に残している。テストが固定している強制ポイントはフックのスキップであって、
    // この throw ではない。
    if (channelHostingDeclinedByConflict) {
      throw Object.assign(
        new Error(
          `Channel service hosting was declined at boot because another instance held the channel-service lease.${
            channelDeclineReason ? ` ${channelDeclineReason}` : ''
          } Commit an explicit channel selection or restart the daemon to host channels here.`,
        ),
        { code: 'channel_service_conflict' },
      );
    }
    const manager = await ensureChannelWorkerManager?.();
    if (!manager) throw new Error('Channel worker manager is unavailable.');
    if (channelControlDraining) {
      await manager.shutdown().catch(() => undefined);
      throw daemonDrainingError();
    }
    await manager.addChannels(names, {
      precondition: () => !channelHostingStoppedByOperator,
    });
  };
  const stopChannelWorker = async (): Promise<ChannelWorkerStopResult> => {
    if (channelControlDraining) throw daemonDrainingError();
    const manager =
      channelWorkerManager ?? (await channelWorkerManagerStarting);
    if (channelControlDraining) {
      await manager?.shutdown().catch(() => undefined);
      throw daemonDrainingError();
    }
    if (!manager) {
      return { changed: false, state: getChannelWorkerControl() };
    }
    const result = await manager.stopSelection();
    // Only a stop that stopped something is a decision to remember; an
    // idempotent `DELETE` against hosting that was never on is not.
    // Both lines read the same result: a stop that stopped nothing is not an
    // operator decision to remember, and not one that supersedes what the
    // restores reported either.
    //
    // 日本語
    // 何かを停止した停止だけが記憶すべき判断。もともと有効でなかったホストに対する冪等な `DELETE` はそうではない。
    // 2 行とも同じ結果を読む: 何も停止しなかった停止は、記憶すべき運用者の判断ではなく、復元処理が報告した内容を
    // 置き換えるものでもない。
    if (result.changed) {
      channelHostingStoppedByOperator = true;
      channelRestoreFailures.clearAll();
    }
    return result;
  };
  const reloadChannelWorker = async (): Promise<ChannelWorkerSnapshot> => {
    if (channelControlDraining) throw daemonDrainingError();
    const manager =
      channelWorkerManager ?? (await channelWorkerManagerStarting);
    if (channelControlDraining) {
      await manager?.shutdown().catch(() => undefined);
      throw daemonDrainingError();
    }
    if (!manager) {
      return { enabled: false, state: 'disabled' as const, channels: [] };
    }
    try {
      return await manager.reload();
    } finally {
      writeChannelWorkerPidfile();
    }
  };
  // Rewrite the full worker list from the current group snapshots on every
  // ready/exit. A synchronous full rewrite (rather than a read-modify-write of
  // a single entry) keeps concurrent per-worker updates from losing each other.
  //
  // 日本語
  // ready/exit のたびに、現在のグループのスナップショットからワーカー一覧全体を書き直す。1 エントリの
  // 読み取り→変更→書き込みではなく、同期的に全体を書き直すことで、ワーカーごとの並行更新が互いを失わせない。
  const isLiveWorker = (snapshot: ChannelWorkerGroupSnapshot): boolean =>
    snapshot.state === 'running' || snapshot.state === 'starting';
  let channelWorkerPidfileUsesWorkers = workspaceInputs.length > 1;
  const writeChannelWorkerPidfile = (): void => {
    if (runtimeStartupError !== undefined) return;
    if (!channelPidfileReserved || !channelServicePidfile) return;
    const snapshots = getChannelWorkerSnapshots();
    const workers: ServiceInfoWorker[] = snapshots.map((snapshot) => ({
      workspaceId: snapshot.workspaceId,
      workspaceCwd: snapshot.workspaceCwd,
      channels: snapshot.channels,
      // Drop a stale pid (worker exited/failed/stopped) so readers never signal
      // a dead process — mirrors the pre-4b clear-on-exit behavior.
      //
      // 日本語
      // 古い pid（終了/失敗/停止したワーカー）は落とし、読み手が死んだプロセスにシグナルを送らないようにする
      // — 4b 以前の「終了時にクリア」する挙動と同じ。
      ...(isLiveWorker(snapshot) && snapshot.pid !== undefined
        ? { workerPid: snapshot.pid }
        : {}),
    }));
    const channels = [
      ...new Set(snapshots.flatMap((snapshot) => snapshot.channels)),
    ];
    const primary = snapshots.find((snapshot) => snapshot.primary);
    // Only surface the per-workspace worker list in multi-workspace mode; a
    // single-workspace daemon keeps the byte-identical channels/workerPid shape.
    //
    // 日本語
    // ワークスペースごとのワーカー一覧はマルチワークスペースモードでのみ表に出す。単一ワークスペースのデーモンは
    // バイト単位で同一の channels/workerPid の形を保つ（後方互換）。
    if (workers.length > 1 || snapshots.some((snapshot) => !snapshot.primary)) {
      channelWorkerPidfileUsesWorkers = true;
    }
    const includeWorkers =
      channelWorkerPidfileUsesWorkers && workers.length > 0;
    try {
      channelServicePidfile.writeServeServiceInfo({
        channels,
        servePid: process.pid,
        ...(primary && isLiveWorker(primary) && primary.pid !== undefined
          ? { workerPid: primary.pid }
          : {}),
        ...(includeWorkers ? { workers } : {}),
      });
    } catch (err) {
      daemonLog.warn(
        `failed to write channel worker pidfile metadata: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  };

  const handleBridge =
    deps.bridge ??
    createLazyBridgeProxy(
      () => bridgeRef,
      () => runtimeStartupError,
    );
  const shutdownBridges = new WeakSet<AcpSessionBridge>();
  const disposedRuntimeApps = new WeakSet<Application>();
  const stoppedRuntimeAppProducers = new WeakSet<Application>();
  const stoppedExtensionReconcilers = new WeakSet<Application>();
  const stoppedTrustPolicyMonitors = new WeakSet<Application>();
  // 【補足】ここから下の stop*/dispose* 関数群は、ランタイムアプリ（Express アプリ）が app.locals に保持する
  // バックグラウンド処理（タイマー、監視、WebSocket など）を停止する。WeakSet で「停止済み」を記録し、
  // 同じアプリに対して二重に停止しないようにしている（冪等性の確保）。
  const stopTrustPolicyMonitor = (app: Application | undefined): void => {
    if (!app || stoppedTrustPolicyMonitors.has(app)) return;
    stoppedTrustPolicyMonitors.add(app);
    const stop = app.locals?.['stopTrustPolicyMonitor'] as
      | (() => void)
      | undefined;
    try {
      stop?.();
    } catch (err) {
      daemonLog.warn(
        `trust policy monitor dispose error: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  };
  const stopExtensionReconciler = (app: Application | undefined): void => {
    if (!app || stoppedExtensionReconcilers.has(app)) return;
    stoppedExtensionReconcilers.add(app);
    const stopExtensionGenerationReconciler = app.locals?.[
      'stopExtensionGenerationReconciler'
    ] as (() => void) | undefined;
    try {
      stopExtensionGenerationReconciler?.();
    } catch (err) {
      daemonLog.warn(
        `extension generation reconciler dispose error: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  };
  const stopRuntimeAppProducers = (app: Application | undefined): void => {
    if (!app || stoppedRuntimeAppProducers.has(app)) return;
    stoppedRuntimeAppProducers.add(app);
    const locals = app.locals as {
      stopMcpAppSandbox?: () => void;
      stopScheduledTaskKeepalive?: () => void;
      stopWorkspaceGitState?: () => void;
      stopLiveCoordinator?: () => void;
      stopAgentHostRestore?: () => void;
      stopWebTerminalRegistry?: () => void;
      stopHostedMountHandbacks?: () => void;
      stopHostedWorkPoll?: () => void;
      stopSubscriptionAuth?: () => void;
      stopWeixinAuth?: () => void;
      subSessionStoppers?: Array<() => void>;
    };
    const stopSafely = (name: string, stop: (() => void) | undefined) => {
      try {
        stop?.();
      } catch (err) {
        daemonLog.warn(
          `${name} dispose error: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    };
    stopSafely('MCP App sandbox', locals.stopMcpAppSandbox);
    stopSafely('scheduled-task keepalive', locals.stopScheduledTaskKeepalive);
    stopSafely('workspace git state', locals.stopWorkspaceGitState);
    stopSafely('Live Host coordinator', locals.stopLiveCoordinator);
    stopSafely('Agent Host reconnect', locals.stopAgentHostRestore);
    stopSafely('web terminal registry', locals.stopWebTerminalRegistry);
    stopSafely('Hosted mount handbacks', locals.stopHostedMountHandbacks);
    stopSafely('Hosted work poll', locals.stopHostedWorkPoll);
    stopSafely('Subscription authorization', locals.stopSubscriptionAuth);
    stopSafely('WeChat authorization', locals.stopWeixinAuth);
    stopTrustPolicyMonitor(app);
    for (const stop of locals.subSessionStoppers ?? []) {
      stopSafely('sub-session launcher', stop);
    }
    stopExtensionReconciler(app);
  };
  const disposeRuntimeAppResources = (app: Application | undefined): void => {
    if (!app || disposedRuntimeApps.has(app)) return;
    disposedRuntimeApps.add(app);
    stopRuntimeAppProducers(app);

    // Cancel IdP polling before disposing transports that may share its HTTP
    // agents.
    //
    // 日本語
    // HTTP エージェントを共有している可能性のあるトランスポートを破棄する前に、IdP（認証プロバイダー）への
    // ポーリングを取り消す。
    const deviceFlowRegistry = getDeviceFlowRegistry(app);
    if (deviceFlowRegistry) {
      try {
        deviceFlowRegistry.dispose();
      } catch (err) {
        daemonLog.warn(
          `device-flow registry dispose error: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    // Queue Local Control teardown before disposing the ACP handle. The
    // serialized disable runs on the next microtask and wins before further IO;
    // ACP disposal below also removes the upgrade listeners while the daemon
    // mount is being torn down.
    // Contract: pairing teardown is fire-and-forget from the drain's point of
    // view. Both services' close() destroys tracked survivors (including
    // upgraded sockets closeAllConnections() cannot reach), so dispose settles
    // promptly even over a non-answering paired peer; awaiting it here would
    // let a future wedged dispose hang the whole drain, while process exit
    // remains the final backstop for any socket that outlives it.
    //
    // 日本語
    // ACP ハンドルを破棄する前に Local Control の後始末をキューに入れる。直列化された無効化処理は次の
    // マイクロタスクで実行され、それ以降の IO より先に完了する。下の ACP 破棄は、デーモンのマウントを
    // 取り外している間にアップグレード（WebSocket）リスナーも取り除く。
    // 約束: ペアリングの後始末は、ドレイン処理から見て撃ちっぱなし（fire-and-forget）。両サービスの close() は
    // 追跡中の生き残り（closeAllConnections() が届かないアップグレード済みソケットを含む）を破棄するので、
    // 応答しないペア相手がいても破棄はすぐに完了する。ここで await すると、将来破棄が詰まったときにドレイン全体が
    // 止まりうる。破棄後も生き残るソケットに対しては、プロセスの終了が最後の安全策になる。
    const remoteAccessService = app.locals?.['remoteAccessService'] as
      | RemoteAccessService
      | undefined;
    if (remoteAccessService) {
      void remoteAccessService.dispose().catch((error: unknown) => {
        daemonLog.warn(`Remote access dispose error: ${String(error)}`);
      });
    }

    const localControlService = app.locals?.['localControlService'] as
      | LocalControlService
      | undefined;
    if (localControlService) {
      void localControlService.dispose().catch((err: unknown) => {
        daemonLog.warn(
          `Local Control dispose error: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    }

    const acpHandle = app.locals?.['acpHandle'] as AcpHttpHandle | undefined;
    if (acpHandle?.dispose) {
      try {
        acpHandle.dispose();
      } catch (err) {
        daemonLog.warn(
          `ACP handle dispose error: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    const rateLimiter = getRateLimiter(app);
    if (rateLimiter) {
      try {
        rateLimiter.setDraining(true);
        rateLimiter.dispose();
      } catch (err) {
        daemonLog.warn(
          `rate limiter dispose error: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    disposeDaemonEventLoopMonitor();
  };
  const getRuntimeBridgesForCleanup = (): AcpSessionBridge[] => {
    const appForCleanup = runtimeApp ?? runtimeAppForCleanup;
    const registry = appForCleanup?.locals?.['workspaceRegistry'] as
      | WorkspaceRegistry
      | undefined;
    const bridges = [
      ...(registry
        ? registry.listManaged().map((runtime) => runtime.bridge)
        : []),
      ...(bridgeRef ? [bridgeRef] : []),
      ...internalRuntimeBridgesForCleanup,
    ];
    return [...new Set(bridges)];
  };

  // 【補足】重いランタイムを構築する中核関数（数千行）。主な処理:
  // (1) server.js・acp-bridge・core・settings 等のモジュールを並列に動的 import、
  // (2) トラストポリシー・テレメトリ・メトリクスリングの初期化、
  // (3) ワークスペースごとに ACP セッションブリッジ（エージェント子プロセスとの通信路）を作り
  //     ワークスペースレジストリに登録（プライマリ + セカンダリ + 動的追加分）、
  // (4) settings 永続化関数やチャネル管理などのサービスを束ねて createServeApp() で Express アプリを作る。
  // 戻り値の app がデリゲーティングアプリの振り分け先（runtimeApp）になる。
  const buildRuntime = async (): Promise<{
    app: Application;
    bridge: AcpSessionBridge | undefined;
  }> => {
    const [
      runtime,
      core,
      settingsRuntime,
      resolvedCliVersion,
      trustPolicy,
      workflowTrust,
    ] = await Promise.all([
      loadServeRuntimeModules(),
      loadCoreRuntime(),
      loadSettingsRuntimeModules(),
      cliVersionPromise,
      import('../config/daemon-trust-policy.js'),
      import('./workflow-ancestor-trust.js'),
    ]);
    getWorkspaceRuntimeCoordinatorIfSupported =
      runtime.getWorkspaceRuntimeCoordinatorIfSupported;
    cliVersion = resolvedCliVersion;
    settingsRuntime.environment.preResolveHomeEnvOverrides();
    const bootTrustSnapshot = await trustPolicy.readDaemonTrustPolicySnapshot();
    let latestTrustPolicySnapshot = bootTrustSnapshot;
    let publishedWorkflowTrustPolicy: WorkflowTrustPolicyPublication = {
      publication: 0,
      snapshot: bootTrustSnapshot,
    };
    const bootWorkflowTrustAdmission: WorkflowTrustAdmission = {
      publication: 0,
      snapshot: bootTrustSnapshot,
    };
    const workflowTrustAdmissions = new WeakMap<
      DaemonTrustPolicySnapshot,
      WorkflowTrustAdmission
    >();
    workflowTrustAdmissions.set(bootTrustSnapshot, bootWorkflowTrustAdmission);
    const readWorkflowTrustAdmission = async () => {
      const admission = await workflowTrust.readWorkflowTrustAdmission(
        trustPolicy.readDaemonTrustPolicySnapshot,
        () => publishedWorkflowTrustPolicy,
      );
      // Preserve the read's publication when reconciliation retries a build.
      // ビルドの再試行（リコンシリエーション）時にも、読み取りのパブリケーション番号を保つ。
      workflowTrustAdmissions.set(admission.snapshot, admission);
      return admission;
    };
    const workflowTrustIdeScopeCwd = process.cwd();
    const bootPrimaryTrustDecision = trustPolicy.evaluateDaemonWorkspaceTrust(
      bootTrustSnapshot,
      boundWorkspace,
    );
    const trustedWorkspace =
      deps.trustedWorkspace ?? bootPrimaryTrustDecision.targetTrusted;
    if (shouldPreheat && !trustedWorkspace) {
      shouldPreheat = false;
      startup.preheat.status = 'not_scheduled';
    }
    const workspaceTrustHotReloadAvailable =
      deps.trustedWorkspace === undefined &&
      deps.bridge === undefined &&
      deps.fsFactory === undefined;
    let managedScratchRoot: ManagedScratchRoot | undefined;
    try {
      // Root acceptance is fail-closed and happens only after every startup
      // workspace (including restored registrations) has been resolved.
      //
      // 日本語
      // ルートの受け入れは安全側（fail-closed）で、すべての起動時ワークスペース（復元された登録を含む）が
      // 解決された後にのみ行う。
      managedScratchRoot = prepareManagedScratchRoot(
        path.join(core.Storage.getGlobalQwenDir(), 'scratch-workspaces'),
        workspaceInputs.map((workspace) => workspace.cwd),
      );
    } catch (err) {
      writeStderrLine(
        `qwen serve: managed scratch workspaces are unavailable: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    let runtimeBootSettings:
      | ReturnType<SettingsRuntime['loadSettings']>
      | undefined;
    try {
      runtimeBootSettings = settingsRuntime.settings.loadSettings(
        boundWorkspace,
        {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: !trustedWorkspace,
          workspaceTrusted: trustedWorkspace,
        },
      );
    } catch (err) {
      if (err instanceof InvalidExecutionSandboxConfigError) throw err;
      writeStderrLine(
        `qwen serve: could not read full settings for runtime startup ` +
          `(${err instanceof Error ? err.message : String(err)}); falling back to defaults.`,
      );
    }
    assertExecutionSandboxSupported(
      runtimeBootSettings?.merged ?? {},
      'serve workspace runtimes',
    );
    if (
      deps.trustedWorkspace === undefined &&
      runtimeBootSettings &&
      !trustedWorkspace
    ) {
      daemonLog.warn(
        'workspace file writes are disabled because the bound workspace is not trusted',
        { workspace: boundWorkspace },
      );
    }
    const runtimeEnvSnapshot = runtimeBootSettings
      ? settingsRuntime.environment.buildRuntimeEnvironment(
          runtimeBootSettings.merged,
          boundWorkspace,
          daemonRuntimeBaseEnv,
          trustedWorkspace,
        )
      : {
          effectiveEnv: { ...daemonRuntimeBaseEnv },
          overlayKeys: Object.freeze([] as string[]),
          envFilePaths: Object.freeze([] as string[]),
          envFileReadFailed: false,
          envFileReadFailures: Object.freeze([]),
        };
    const resolveSessionRuntimeBaseDir = (
      workspace: string,
      settings: ReturnType<SettingsRuntime['loadSettings']> | undefined,
      effectiveEnv: Readonly<NodeJS.ProcessEnv>,
    ): string => {
      const resolveConfiguredPath = (
        configuredPath: string,
        relativeTo: string,
      ): string => {
        const expanded =
          configuredPath === '~'
            ? os.homedir()
            : configuredPath.startsWith('~/') ||
                configuredPath.startsWith('~\\')
              ? path.join(
                  os.homedir(),
                  ...configuredPath
                    .slice(2)
                    .split(/[/\\]+/)
                    .filter(Boolean),
                )
              : configuredPath;
        return path.resolve(relativeTo, expanded);
      };
      const runtimeDir = effectiveEnv['QWEN_RUNTIME_DIR'];
      if (runtimeDir) {
        return resolveConfiguredPath(runtimeDir, process.cwd());
      }
      const settingsDir = settings?.merged.advanced?.runtimeOutputDir;
      if (settingsDir) {
        return resolveConfiguredPath(settingsDir, workspace);
      }
      const qwenHome = effectiveEnv['QWEN_HOME'];
      if (qwenHome) {
        return resolveConfiguredPath(qwenHome, process.cwd());
      }
      const homeDir = os.homedir();
      return homeDir
        ? path.join(homeDir, '.qwen')
        : path.join(os.tmpdir(), '.qwen');
    };
    const logRuntimeEnvFileReadFailures = (
      workspace: string,
      snapshot: {
        readonly envFileReadFailed: boolean;
        readonly envFileReadFailures?: ReadonlyArray<{
          readonly path: string;
          readonly error: string;
        }>;
      },
    ): void => {
      if (!snapshot.envFileReadFailed) return;
      const failedFiles = snapshot.envFileReadFailures ?? [];
      daemonLog.warn('one or more runtime env files could not be read', {
        workspace,
        ...(failedFiles.length > 0 ? { failedFiles } : {}),
      });
    };
    logRuntimeEnvFileReadFailures(boundWorkspace, runtimeEnvSnapshot);
    const bindRuntimeEffectiveEnv = (
      workspace: string,
      runtimeBaseDir: string,
      initialEnv: Readonly<NodeJS.ProcessEnv>,
    ) => {
      const memoryBaseKey = 'QWEN_CODE_MEMORY_BASE_DIR';
      const memoryBaseOverride = readEnvironmentVariable(
        initialEnv,
        memoryBaseKey,
      );
      const pinnedMemoryBase = memoryBaseOverride
        ? core.getMemoryBaseDir(
            runtimeBaseDir,
            { [memoryBaseKey]: memoryBaseOverride },
            workspace,
          )
        : memoryBaseOverride;
      const effectiveEnv: NodeJS.ProcessEnv = {};
      const replace = (nextEnv: Readonly<NodeJS.ProcessEnv>): void => {
        for (const key of Object.keys(effectiveEnv)) {
          delete effectiveEnv[key];
        }
        for (const [key, value] of Object.entries(nextEnv)) {
          const envKey = process.platform === 'win32' ? key.toUpperCase() : key;
          if (envKey !== memoryBaseKey) effectiveEnv[key] = value;
        }
        effectiveEnv['QWEN_RUNTIME_DIR'] = runtimeBaseDir;
        if (pinnedMemoryBase !== undefined) {
          effectiveEnv[memoryBaseKey] = pinnedMemoryBase;
        }
      };
      replace(initialEnv);
      return { effectiveEnv, replace };
    };
    const primarySessionRuntimeBaseDir = resolveSessionRuntimeBaseDir(
      boundWorkspace,
      runtimeBootSettings,
      runtimeEnvSnapshot.effectiveEnv,
    );
    const {
      effectiveEnv: runtimeEffectiveEnv,
      replace: replaceRuntimeEffectiveEnv,
    } = bindRuntimeEffectiveEnv(
      boundWorkspace,
      primarySessionRuntimeBaseDir,
      runtimeEnvSnapshot.effectiveEnv,
    );
    const primaryRuntimeEnv: {
      mode: 'runtime-overlay';
      overlayKeys: string[];
      envFilePaths: string[];
      effectiveEnv: NodeJS.ProcessEnv;
      workflowsEnabledBySettings: boolean;
      envFileReadFailed: boolean;
      envFileReadFailures: Array<{ path: string; error: string }>;
      fallbackReason?: string;
    } = {
      mode: 'runtime-overlay' as const,
      overlayKeys: [...runtimeEnvSnapshot.overlayKeys],
      effectiveEnv: runtimeEffectiveEnv,
      workflowsEnabledBySettings:
        runtimeBootSettings?.merged.tools?.workflowsEnabled === true,
      envFilePaths: [...runtimeEnvSnapshot.envFilePaths],
      envFileReadFailed: runtimeEnvSnapshot.envFileReadFailed,
      envFileReadFailures: [...runtimeEnvSnapshot.envFileReadFailures],
    };
    const daemonWorkspaceHash = core.hashDaemonWorkspace(boundWorkspace);
    let daemonTelemetrySettings: TelemetrySettings;
    try {
      daemonTelemetrySettings = await core.resolveTelemetrySettings({
        env: process.env,
        settings: runtimeBootSettings?.merged.telemetry,
      });
    } catch (err) {
      if (err instanceof core.FatalConfigError) {
        throw new core.FatalConfigError(
          `Invalid telemetry configuration: ${err.message}.`,
        );
      }
      throw err;
    }
    // Must settle before initializeDaemonMetrics(): metrics.getMeter() caches
    // a noop meter permanently if called before the SDK registers the global
    // MeterProvider. This runs in the deferred runtime load, off the fast path.
    //
    // 日本語
    // initializeDaemonMetrics() より前に完了していなければならない: SDK がグローバルな MeterProvider を
    // 登録する前に metrics.getMeter() を呼ぶと、何もしない（noop）メーターを恒久的にキャッシュしてしまう。
    // これは fast path から外れた、遅延ランタイム読み込みの中で実行される。
    await core.initializeTelemetry(
      createDaemonTelemetryRuntimeConfig(
        daemonTelemetrySettings,
        resolvedCliVersion,
        `daemon:${process.pid}`,
        {
          otlpEndpoint: core.DEFAULT_OTLP_ENDPOINT,
          telemetryTarget: core.DEFAULT_TELEMETRY_TARGET,
        },
      ),
    );
    core.initializeDaemonMetrics();
    daemonEventLoopMonitor?.dispose();
    daemonEventLoopMonitor = core.startEventLoopLagMonitor({
      onNewMaxStall: (maxMs) => {
        daemonLog.warn('daemon event loop stall detected', { maxMs });
      },
    });
    const currentDaemonEventLoopMonitor = daemonEventLoopMonitor;
    core.registerDaemonEventLoopLagGauge(() =>
      currentDaemonEventLoopMonitor.snapshot(),
    );
    // Daemon Status metrics ring (time-series charts). Bounded so ~15 min of
    // per-interval history survives dialog close / page reload — the point of
    // doing this in the daemon rather than accumulating in the browser. Fed from
    // the telemetry middleware (request rate/latency), the bridge telemetry
    // hooks (queue-wait/duration, token burn, LLM round-trip), the pipe recorder
    // (IPC bytes), and the sampler's gauge reads (CPU / memory / connections /
    // pending prompts / event-loop lag). Declared before `recordPipeMessage` so
    // that recorder can fold pipe bytes straight in.
    //
    // 日本語
    // デーモン状態のメトリクスリング（時系列チャート用）。上限付きなので、約 15 分間の区間ごとの履歴が
    // ダイアログを閉じたりページを再読み込みしたりしても残る — ブラウザーで蓄積するのではなくデーモンで行う理由。
    // 供給元: テレメトリミドルウェア（リクエストレート/レイテンシ）、ブリッジのテレメトリフック（キュー待ち/所要時間、
    // トークン消費、LLM 往復時間）、パイプレコーダー（IPC バイト数）、サンプラーのゲージ読み取り（CPU / メモリ /
    // 接続数 / 保留中プロンプト / イベントループ遅延）。`recordPipeMessage` がパイプのバイト数を直接取り込めるよう、
    // それより前に宣言している。
    const metricsRing = new DaemonMetricsRing({
      capacity: DAEMON_METRICS_CAPACITY,
    });
    const pipeStats: DaemonPerfSnapshot['pipe'] = {
      inbound: { count: 0, totalBytes: 0, maxBytes: 0 },
      outbound: { count: 0, totalBytes: 0, maxBytes: 0 },
    };
    const promptQueueWaitStats = {
      count: 0,
      totalMs: 0,
      maxMs: 0,
      lastMs: null as number | null,
    };
    const recordPipeMessage = (
      direction: keyof DaemonPerfSnapshot['pipe'],
      bytes: number,
    ): void => {
      const stats = pipeStats[direction];
      stats.count += 1;
      stats.totalBytes += bytes;
      stats.maxBytes = Math.max(stats.maxBytes, bytes);
      core.recordDaemonPipeMessage(direction, bytes);
      metricsRing.recordPipe(direction, bytes);
    };
    const observeLargePipeFrame = createLargePipeFrameObserver({
      daemonLog,
      emitTelemetryLog: core.emitDaemonLog,
    });
    // Saturation now backpressures the agent pipe for a bounded grace
    // window instead of tearing the channel down immediately (#10162).
    // Warn at episode start so field diagnosis doesn't begin at the
    // `channel exited` breadcrumb.
    // `callHook` in ndJsonStream already isolates hook throws from the
    // transport, so this needs no guard of its own.
    //
    // 日本語
    // 飽和（saturation）時は、すぐにチャネルを切断する代わりに、上限付きの猶予期間だけエージェントのパイプに
    // バックプレッシャーをかけるようになった（#10162）。現場での診断が `channel exited` の目印から始まらないよう、
    // 飽和エピソードの開始時に警告する。ndJsonStream の `callHook` は既にフックの例外をトランスポートから
    // 隔離しているので、ここに独自のガードは要らない。
    const warnAcpQueueSaturated = (info: NdJsonQueueSaturationInfo): void => {
      daemonLog.warn('ACP NDJSON decoded queue saturated', {
        requiredBytes: info.requiredBytes,
        availableBytes: info.availableBytes,
        maxQueuedMessages: info.maxQueuedMessages,
        maxQueuedBytes: info.maxQueuedBytes,
        queueSaturationGraceMs: info.graceMs,
      });
    };
    const recordPromptQueueWait = (durationMs: number): void => {
      promptQueueWaitStats.count += 1;
      promptQueueWaitStats.totalMs += durationMs;
      promptQueueWaitStats.maxMs = Math.max(
        promptQueueWaitStats.maxMs,
        durationMs,
      );
      promptQueueWaitStats.lastMs = durationMs;
      core.recordDaemonPromptQueueWait(durationMs);
    };
    const createRuntimeBridgeTelemetry = (workspaceHash: string) => {
      const telemetry = core.createDaemonBridgeTelemetry();
      telemetry.metrics = {
        sessionLifecycle(action) {
          core.recordDaemonSessionLifecycle(action);
          core.emitDaemonLog(
            `Session ${action}.`,
            {
              'qwen-code.workspace.hash': workspaceHash,
            },
            {
              eventName: `qwen-code.daemon.session.${action}`,
            },
          );
        },
        channelLifecycle(action, expected) {
          core.recordDaemonChannelLifecycle(action, expected);
          core.emitDaemonLog(
            action === 'spawn'
              ? 'ACP channel spawned.'
              : `ACP channel exited (expected=${expected ?? true}).`,
            {
              ...(action === 'exit'
                ? { 'qwen-code.daemon.channel.expected': expected ?? true }
                : {}),
            },
            {
              eventName: `qwen-code.daemon.channel.${action}`,
              ...(expected === false && action === 'exit'
                ? { severityNumber: 13 }
                : {}),
            },
          );
        },
        promptQueueWait(durationMs) {
          recordPromptQueueWait(durationMs);
          metricsRing.recordPromptQueueWait(durationMs);
        },
        promptDuration(durationMs) {
          core.recordDaemonPromptDuration(durationMs);
          metricsRing.recordPromptDuration(durationMs);
        },
        cancelled: core.recordDaemonCancel,
        // Per-round model token usage + LLM round-trip time sniffed off
        // `agent_message_chunk._meta` (`usage` + `durationMs`) at the bridge's
        // single session/update fan-in. Increments (not cumulative), so the ring
        // sums tokens per window (token-burn chart) and pools the round-trip times
        // for the LLM-latency percentiles. `apiErrors` / `apiRetries` ride the
        // same frame (per-round increments, 0 when none) and window into the
        // model-API-health chart.
        //
        // 日本語
        // ラウンドごとのモデルのトークン使用量と LLM 往復時間を、ブリッジの単一の session/update 集約点で
        // `agent_message_chunk._meta`（`usage` + `durationMs`）から読み取る。累計ではなく増分なので、リングは
        // ウィンドウごとにトークンを合計し（トークン消費チャート）、往復時間をまとめて LLM レイテンシの
        // パーセンタイルに使う。`apiErrors` / `apiRetries` も同じフレームに乗り（ラウンドごとの増分、無ければ 0）、
        // モデル API の健全性チャートにウィンドウ集計される。
        tokenUsage(
          inputTokens,
          outputTokens,
          durationMs,
          apiErrors,
          apiRetries,
        ) {
          metricsRing.recordTokens(inputTokens, outputTokens);
          if (typeof durationMs === 'number') {
            metricsRing.recordLlmDuration(durationMs);
          }
          metricsRing.recordApiActivity(apiErrors ?? 0, apiRetries ?? 0);
        },
      };
      return telemetry;
    };
    const daemonTelemetry = createRuntimeBridgeTelemetry(daemonWorkspaceHash);
    // Allocate the audit ring + publisher in the daemon host (here)
    // rather than inside the bridge factory, because the ring is the
    // seam for exposing `GET /workspace/permission/audit` in the future.
    //
    // 日本語
    // 監査リングとパブリッシャーはブリッジのファクトリー内ではなく、デーモンホスト（ここ）で確保する。
    // このリングが将来 `GET /workspace/permission/audit` を公開するための接点だから。
    const permissionAuditRing = new PermissionAuditRing();
    const permissionAuditPublisher = createPermissionAuditPublisher({
      ring: permissionAuditRing,
    });
    const customIgnoreFiles =
      runtimeBootSettings?.merged.context?.fileFiltering?.customIgnoreFiles;
    const boundWorkspaces = runtime.resolveBoundWorkspacesFromIdeEnv(
      boundWorkspace,
      undefined,
      (workspace: string, index: number) => {
        if (index === 0) return true;
        const trustedSecondary = trustPolicy.evaluateDaemonWorkspaceTrust(
          bootTrustSnapshot,
          workspace,
        ).targetTrusted;
        if (!trustedSecondary) {
          daemonLog.warn(
            'excluding untrusted secondary workspace root from file-system access',
            { workspace },
          );
        }
        return trustedSecondary;
      },
    );
    daemonLog.info('daemon workspace roots initialized', {
      primary: boundWorkspaces[0],
      secondary: boundWorkspaces.slice(1),
      ideEnvPresent: !!process.env['QWEN_CODE_IDE_WORKSPACE_PATH'],
    });
    const primaryGenerationGuard = runtime.createWorkspaceGenerationGuard();
    const primaryTrustMaterialization = JSON.stringify({
      trusted: trustedWorkspace,
      boundWorkspaces: [...boundWorkspaces].sort(),
    });
    const sharedPathLocks = new PathMutexRegistry();
    const workspaceTrustOperationGate = new PathMutexRegistry();
    const runWorkspaceTrustOperation = <T>(operation: () => Promise<T>) =>
      workspaceTrustOperationGate.runExclusive('runtime-topology', operation);
    const idleReclaimerRef: { current?: IdleAcpReclaimer } = {};
    const processRegistry = new runtime.ProcessRegistry();
    managedProcessRegistry = processRegistry;
    // One policy for the whole daemon, beside the one registry it reads. Both
    // must be shared: a per-factory registry would report a concurrent count
    // of 1 on every spawn and hand each child the entire pool.
    // Not built for an injected bridge: `deps.bridge` brings its own channel
    // and never goes through the factory this policy rides on, so a policy
    // here would size nothing while `limits.memory.enforced` claimed
    // otherwise — a status field asserting enforcement that is not happening.
    //
    // 日本語
    // デーモン全体で 1 つのポリシーを、それが読む 1 つのレジストリの隣に置く。両方とも共有でなければならない:
    // ファクトリーごとのレジストリだと、起動のたびに同時実行数を 1 と報告し、各子プロセスにプール全体を渡してしまう。
    // 注入されたブリッジ用には作らない: `deps.bridge` は独自のチャネルを持ち、このポリシーが乗るファクトリーを
    // 決して通らないので、ここでポリシーを作っても何も制限しないのに `limits.memory.enforced` は強制していると
    // 主張することになる — 実際には行われていない強制を表明する状態フィールドになってしまう。
    const childHeapPolicy: ChildHeapPolicy | undefined =
      opts.daemonMemoryBudget && !deps.bridge
        ? (admissionPolicy ??
          createChildHeapPolicy({
            budget: opts.daemonMemoryBudget,
            mode: opts.childHeapMode ?? 'observe',
          }))
        : undefined;
    managedChildHeapPolicy = childHeapPolicy;
    const fsFactory = runtime.resolveBridgeFsFactory({
      // Secondary roots share a write-capable factory only after their own
      // folder trust check passes; untrusted secondary roots stay outside.
      //
      // 日本語
      // セカンダリのルートは、自身のフォルダートラストチェックに合格した後でのみ書き込み可能なファクトリーを共有する。
      // 信頼されていないセカンダリのルートは外に置かれる。
      boundWorkspaces,
      injected: deps.fsFactory,
      trusted: trustedWorkspace,
      emit: deps.fsAuditEmit,
      pathLocks: sharedPathLocks,
      generationGuard: primaryGenerationGuard,
      ...(customIgnoreFiles !== undefined ? { customIgnoreFiles } : {}),
    });
    const routeFsFactory = runtime.resolveBridgeFsFactory({
      // REST routes still return primary-relative paths, so keep their
      // filesystem boundary primary-only until responses carry root IDs.
      //
      // 日本語
      // REST ルートは依然としてプライマリ基準の相対パスを返すので、応答がルート ID を持つようになるまで、
      // そのファイルシステム境界はプライマリのみに保つ。
      boundWorkspaces: [boundWorkspace],
      trusted: trustedWorkspace,
      emit: deps.fsAuditEmit,
      pathLocks: sharedPathLocks,
      generationGuard: primaryGenerationGuard,
      ...(customIgnoreFiles !== undefined ? { customIgnoreFiles } : {}),
    });
    const channelFactoryOptions: NonNullable<
      Parameters<typeof runtime.createSpawnChannelFactory>[0]
    > = {
      processRegistry,
      childHeapPolicy,
      reclaimIdleChild: async (signal) => {
        await idleReclaimerRef.current?.(daemonWorkspaceHash, signal);
      },
      pipeLimits: runtime.daemonAcpNdJsonLimits,
      sourceEnv: runtimeEffectiveEnv,
      onDiagnosticLine: diagnosticSink,
      pipeHooks: {
        onMessageSent: (bytes) => recordPipeMessage('outbound', bytes),
        onMessageReceived: (bytes) => recordPipeMessage('inbound', bytes),
        onMessageObserved: ({ direction, bytes, message }) =>
          observeLargePipeFrame({
            direction: daemonPipeDirection(direction),
            bytes,
            message,
          }),
        onQueueSaturated: warnAcpQueueSaturated,
      },
      ...(acpChildExtraArgs(opts)
        ? { extraArgs: acpChildExtraArgs(opts) }
        : {}),
    };
    const channelFactory = runtime.createSpawnChannelFactory(
      channelFactoryOptions,
    );
    const statusProvider = runtime.createDaemonStatusProvider({
      env: runtimeEffectiveEnv,
    });
    const workspaceProvidersStatusProvider =
      runtime.createWorkspaceProvidersStatusProvider({
        env: runtimeEffectiveEnv,
        workspaceTrusted: trustedWorkspace,
      });
    const workspaceSkillsStatusProvider =
      runtime.createWorkspaceSkillsStatusProvider({
        workspaceTrusted: trustedWorkspace,
      });
    // Reverse tool channel (issue #5626, Phase 2). ONE sender registry shared
    // between the bridge (which answers the ACP child's `client_mcp/message`
    // ext-method via `clientMcpSender`) and the WS provider in `createServeApp`
    // (which registers a per-connection `ClientMcpRegistrar`'s sender on
    // `mcp_register`). Inert unless `opts.clientMcpOverWs` is on.
    //
    // 日本語
    // 逆方向ツールチャネル（issue #5626, Phase 2）。ブリッジ（ACP 子プロセスの `client_mcp/message` 拡張メソッドに
    // `clientMcpSender` 経由で応答する）と、`createServeApp` 内の WS プロバイダー（`mcp_register` 時に接続ごとの
    // `ClientMcpRegistrar` の送信者を登録する）が共有する「1 つの」送信者レジストリ。`opts.clientMcpOverWs` が
    // 有効でなければ何もしない。
    const clientMcpSenderRegistry = new ClientMcpSenderRegistry();
    const runtimeBridges: AcpSessionBridge[] = [];
    // Epoch sources are deliberately never evicted: a removed workspace
    // that is re-registered under the same cwd must continue from its
    // last epoch, otherwise clients holding the old epoch would observe
    // a regression.
    //
    // 日本語
    // エポック（世代番号）の供給元は意図的に決して削除しない: 削除されたワークスペースが同じ cwd で再登録された場合、
    // 最後のエポックから続けなければならない。そうしないと古いエポックを持つクライアントが逆行を観測してしまう。
    const runtimeEpochSources = new Map<
      string,
      { current(): number; allocate(): number }
    >();
    const runtimeEpochSourceFor = (workspaceCwd: string) => {
      let source = runtimeEpochSources.get(workspaceCwd);
      if (!source) {
        let epoch = 0;
        source = {
          current: () => epoch,
          allocate: () => ++epoch,
        };
        runtimeEpochSources.set(workspaceCwd, source);
      }
      return source;
    };
    let mcpAuthenticationActive = false;
    const acquireMcpAuthentication = () => {
      if (mcpAuthenticationActive) return undefined;
      mcpAuthenticationActive = true;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        mcpAuthenticationActive = false;
      };
    };
    // Retire any prior monitor before building a new one so a runtime
    // rebuild (buildRuntime re-entry) can't leak the old interval +
    // histogram — symmetric with the metrics sampler below.
    //
    // 日本語
    // 新しいモニターを作る前に以前のものを退役させ、ランタイムの再構築（buildRuntime の再入）で古いインターバルと
    // ヒストグラムがリークしないようにする — 下のメトリクスサンプラーと対称。
    loadAdmissionMonitor?.dispose();
    // An injected bridge never receives freshSessionAdmission, so a monitor
    // there would report enabled:true for a gate that never runs.
    //
    // 日本語
    // 注入されたブリッジは freshSessionAdmission を受け取らないので、そこでモニターを作ると、決して実行されない
    // ゲートについて enabled:true と報告してしまう。
    loadAdmissionMonitor =
      opts.loadAdmission !== false && deps.bridge === undefined
        ? runtime.createLoadAdmissionMonitor()
        : undefined;
    const totalSessionAdmission = runtime.createTotalSessionAdmissionController(
      {
        maxTotalSessions: opts.maxTotalSessions,
        getBridges: () =>
          runtimeBridges.length > 0
            ? runtimeBridges
            : bridgeRef
              ? [bridgeRef]
              : [],
        ...(loadAdmissionMonitor
          ? { loadAdmission: loadAdmissionMonitor }
          : {}),
      },
    );
    const sessionOwnerIndex = runtime.createWorkspaceSessionOwnerIndex();
    const workspaceRegistryForPersistence: {
      current: WorkspaceRegistry | undefined;
    } = { current: undefined };
    const createRuntimeWorkflowOwnerCheck =
      (
        workspaceCwd: string,
        getBridge: () => AcpSessionBridge | undefined,
        generationGuard: WorkspaceGenerationGuard,
      ) =>
      (sessionId: string): boolean => {
        const registry = workspaceRegistryForPersistence.current;
        if (!registry || generationGuard.closed) return false;
        const owner = registry.resolveLiveSessionOwner(sessionId);
        const entry = registry.getManagedEntryByWorkspaceCwd(workspaceCwd);
        return (
          owner.kind === 'found' &&
          owner.runtime.trusted &&
          owner.runtime.workspaceCwd === workspaceCwd &&
          owner.runtime.bridge === getBridge() &&
          entry?.state === 'active' &&
          entry.current?.runtime === owner.runtime &&
          entry.current.guard === generationGuard
        );
      };
    const createRuntimeWorkflowAncestorTrustHandler = (
      workspaceCwd: string,
      getBridge: () => AcpSessionBridge | undefined,
      generationGuard: WorkspaceGenerationGuard,
      admissionPolicy: WorkflowTrustAdmission,
    ) =>
      workflowTrust.createWorkflowAncestorTrustHandler({
        generationGuard,
        admissionPolicy,
        getPublished: () => publishedWorkflowTrustPolicy,
        ideScopeCwd: workflowTrustIdeScopeCwd,
        isCurrentOwner: createRuntimeWorkflowOwnerCheck(
          workspaceCwd,
          getBridge,
          generationGuard,
        ),
      });
    const isWorkspaceTrustedForPersistence = (workspace: string): boolean =>
      workspaceRegistryForPersistence.current?.getByWorkspaceCwd(workspace)
        ?.trusted ??
      (workspaceRegistryForPersistence.current === undefined &&
        workspace === boundWorkspace &&
        trustedWorkspace);
    const loadSettingsForPersistence = (
      workspace: string,
      snapshotEnvironment?: Readonly<NodeJS.ProcessEnv>,
    ) => {
      const trusted = isWorkspaceTrustedForPersistence(workspace);
      if (snapshotEnvironment !== undefined) {
        return settingsRuntime.settings.readSettingsSnapshot(workspace, {
          environment: snapshotEnvironment,
          workspaceTrusted: trusted,
        });
      }
      return settingsRuntime.settings.loadSettings(workspace, {
        skipLoadEnvironment: true,
        skipWorkspaceSettings: !trusted,
        workspaceTrusted: trusted,
      });
    };
    const resolveSkillToggleIdentities = async (
      workspace: string,
      skillNames: readonly string[],
    ) => {
      let skills: ServeWorkspaceSkillStatus[] | undefined;
      try {
        const workspaceRuntime =
          workspaceRegistryForPersistence.current?.getByWorkspaceCwd(workspace);
        const status =
          await workspaceRuntime?.workspaceService.getWorkspaceSkillsStatus(
            {
              route: 'skill settings persistence',
              workspaceCwd: workspace,
            },
            { requireFresh: true },
          );
        if (status?.initialized) skills = status.skills;
      } catch {
        // Preserve the legacy name heuristic when the catalog is unavailable.
        // カタログが利用できない場合は、従来の名前ベースの推定を維持する。
      }
      const skillsByName = new Map(
        skills?.map((skill) => [skill.name.trim().toLowerCase(), skill]),
      );
      return skillNames.map((skillName) => {
        const skill = skillsByName.get(skillName.trim().toLowerCase());
        if (!skill) {
          const prefixEnd = skillName.indexOf(':');
          return {
            name: skillName,
            ...(prefixEnd > 0
              ? { authoredName: skillName.slice(prefixEnd + 1) }
              : {}),
          };
        }
        if (skill.level !== 'extension' || !skill.extensionName) {
          return { name: skillName };
        }
        return {
          name: skillName,
          authoredName: skillName.slice(skill.extensionName.length + 1),
        };
      });
    };
    const persistDisabledToolsFn = (
      workspace: string,
      toolName: string,
      enabled: boolean,
      assertGenerationOpen?: () => void,
    ): Promise<void> =>
      withSettingsLock(workspace, async () => {
        assertGenerationOpen?.();
        const fresh = loadSettingsForPersistence(workspace);
        const wsScope = fresh.forScope(WORKSPACE_SETTING_SCOPE).settings;
        const wsDisabled = wsScope.tools?.disabled;
        const current = Array.isArray(wsDisabled)
          ? wsDisabled.filter((v): v is string => typeof v === 'string')
          : [];
        const next = new Set(current);
        if (enabled) next.delete(toolName);
        else next.add(toolName);
        assertGenerationOpen?.();
        fresh.setValue(
          WORKSPACE_SETTING_SCOPE,
          'tools.disabled',
          [...next].sort(),
          assertGenerationOpen,
        );
      });
    const persistDisabledSkillsFn = (
      workspace: string,
      skillName: string,
      enabled: boolean,
      assertGenerationOpen?: () => void,
    ) =>
      withSkillToggleOrder(workspace, async () => {
        // Resolving a catalog identity can block on ACP. Do it before taking
        // the settings write lock so an enable does not serialize every other
        // settings write for this workspace behind a cold read.
        //
        // 日本語
        // カタログ上の識別子の解決は ACP 上でブロックしうる。有効化がこのワークスペースの他のすべての settings 書き込みを
        // コールドな読み取りの後ろに直列化してしまわないよう、settings の書き込みロックを取る前に行う。
        const [skillIdentity] = enabled
          ? await resolveSkillToggleIdentities(workspace, [skillName])
          : [{ name: skillName }];
        return withSettingsLock(workspace, async () => {
          assertGenerationOpen?.();
          const {
            skillSettingStrings,
            skillToggleBlockForName,
            updateWorkspaceSkillSettingLists,
          } = await import('../config/skill-settings.js');
          const fresh = loadSettingsForPersistence(workspace);
          const workspaceDisabled = skillSettingStrings(
            fresh,
            WORKSPACE_SETTING_SCOPE,
            'disabled',
          );
          const workspaceEnabled = skillSettingStrings(
            fresh,
            WORKSPACE_SETTING_SCOPE,
            'enabled',
          );
          // A grant a standing entry still forbids is not a write: the picker
          // locks such rows, and a route that persists anyway reports an
          // enable the merged config still denies.
          //
          // 日本語
          // 常設のエントリがまだ禁止している許可は書き込みではない: ピッカーはそのような行をロックしており、
          // それでも永続化するルートは、マージ後の設定がなお拒否する有効化を報告することになる。
          if (enabled) {
            const block = skillToggleBlockForName(fresh, skillIdentity);
            if (block) {
              return { changed: false, disabled: workspaceDisabled, block };
            }
          }
          const next = updateWorkspaceSkillSettingLists(
            { disabled: workspaceDisabled, enabled: workspaceEnabled },
            skillName,
            enabled,
          );
          const settingsChanges: Array<{
            key: 'skills.disabled' | 'skills.enabled';
            value: string[] | undefined;
          }> = [];
          if (
            JSON.stringify(next.disabled) !== JSON.stringify(workspaceDisabled)
          ) {
            settingsChanges.push({
              key: 'skills.disabled',
              value: next.disabled.length > 0 ? next.disabled : undefined,
            });
          }
          if (
            JSON.stringify(next.enabled) !== JSON.stringify(workspaceEnabled)
          ) {
            settingsChanges.push({
              key: 'skills.enabled',
              value: next.enabled.length > 0 ? next.enabled : undefined,
            });
          }
          if (settingsChanges.length === 0) {
            return { changed: false, disabled: workspaceDisabled };
          }

          assertGenerationOpen?.();
          fresh.setValues(
            settingsChanges.map((change) => ({
              scope: WORKSPACE_SETTING_SCOPE,
              ...change,
            })),
            undefined,
            assertGenerationOpen,
          );
          return {
            changed: true,
            disabled: next.disabled,
            settingsChanges,
          };
        });
      });
    const persistDisabledSkillsBatchFn = (
      workspace: string,
      skillNames: readonly string[],
      enabled: boolean,
      assertGenerationOpen?: () => void,
    ): Promise<PersistDisabledSkillsBatchResult> =>
      withSkillToggleOrder(workspace, async () => {
        // Resolve catalog identities before the lock for the same reason as
        // the single toggle above.
        //
        // 日本語
        // 上の単一の切り替えと同じ理由で、ロックの前にカタログ上の識別子を解決する。
        const skillIdentities = enabled
          ? await resolveSkillToggleIdentities(workspace, skillNames)
          : skillNames.map((name) => ({ name }));
        return withSettingsLock(workspace, async () => {
          assertGenerationOpen?.();
          const {
            skillSettingStrings,
            skillToggleBlockForName,
            updateWorkspaceSkillSettingLists,
          } = await import('../config/skill-settings.js');
          const fresh = loadSettingsForPersistence(workspace);
          const initialDisabled = skillSettingStrings(
            fresh,
            WORKSPACE_SETTING_SCOPE,
            'disabled',
          );
          const initialEnabled = skillSettingStrings(
            fresh,
            WORKSPACE_SETTING_SCOPE,
            'enabled',
          );
          let next = { disabled: initialDisabled, enabled: initialEnabled };
          const outcomes: PersistDisabledSkillsBatchResult['outcomes'] =
            skillNames.map((skillName) => ({ skillName, changed: false }));
          let pending = skillNames.map((_, index) => index);

          for (let pass = 0; pass < skillNames.length; pass += 1) {
            const refused: number[] = [];
            let listChanged = false;
            for (const index of pending) {
              const skillName = skillNames[index];
              if (enabled) {
                const block = skillToggleBlockForName(
                  fresh,
                  skillIdentities[index],
                );
                if (
                  block &&
                  !(
                    block.scope === 'Workspace' &&
                    block.list === 'disabled' &&
                    !next.disabled.some(
                      (name) => name.trim().toLowerCase() === block.entry,
                    )
                  )
                ) {
                  refused.push(index);
                  continue;
                }
              }
              const updated = updateWorkspaceSkillSettingLists(
                next,
                skillName,
                enabled,
              );
              const changed =
                JSON.stringify(updated.disabled) !==
                  JSON.stringify(next.disabled) ||
                JSON.stringify(updated.enabled) !==
                  JSON.stringify(next.enabled);
              next = updated;
              outcomes[index] = { skillName, changed };
              listChanged ||= changed;
            }
            pending = refused;
            if (pending.length === 0 || !listChanged) break;
          }

          const settingsChanges: PersistDisabledSkillsBatchResult['settingsChanges'] =
            [];
          if (
            JSON.stringify(next.disabled) !== JSON.stringify(initialDisabled)
          ) {
            settingsChanges.push({
              key: 'skills.disabled',
              value: next.disabled.length > 0 ? next.disabled : undefined,
            });
          }
          if (JSON.stringify(next.enabled) !== JSON.stringify(initialEnabled)) {
            settingsChanges.push({
              key: 'skills.enabled',
              value: next.enabled.length > 0 ? next.enabled : undefined,
            });
          }
          if (settingsChanges.length > 0) {
            assertGenerationOpen?.();
            fresh.setValues(
              settingsChanges.map((change) => ({
                scope: WORKSPACE_SETTING_SCOPE,
                ...change,
              })),
              undefined,
              assertGenerationOpen,
            );
          }
          return { outcomes, settingsChanges };
        });
      });
    const persistUserSkillsActivationFn = (
      workspace: string,
      skillNames: readonly string[],
      activation: import('../config/skill-settings.js').UserSkillActivation,
      assertGenerationOpen?: () => void,
    ): Promise<PersistUserSkillsActivationResult> =>
      withSettingsLock(workspace, async () => {
        assertGenerationOpen?.();
        const { updateUserSkillSettingLists } = await import(
          '../config/skill-settings.js'
        );
        const { SettingScope } = settingsRuntime.settings;
        const fresh = loadSettingsForPersistence(workspace);
        const userSkills = fresh.user.originalSettings.skills;
        const asList = (value: unknown): string[] =>
          Array.isArray(value)
            ? value.filter((name): name is string => typeof name === 'string')
            : [];
        const initial = {
          disabled: asList(userSkills?.disabled),
          defaultDisabled: asList(userSkills?.defaultDisabled),
          enabled: asList(userSkills?.enabled),
        };
        let next = initial;
        const outcomes = skillNames.map((skillName) => {
          const updated = updateUserSkillSettingLists(
            next,
            skillName,
            activation,
          );
          const changed = JSON.stringify(updated) !== JSON.stringify(next);
          next = updated;
          return { skillName, changed };
        });
        const settingsChanges: PersistUserSkillsActivationResult['settingsChanges'] =
          [];
        for (const key of ['disabled', 'defaultDisabled', 'enabled'] as const) {
          if (JSON.stringify(next[key]) !== JSON.stringify(initial[key])) {
            settingsChanges.push({
              key: `skills.${key}`,
              value: next[key].length ? next[key] : undefined,
            });
          }
        }
        if (settingsChanges.length) {
          fresh.setValues(
            settingsChanges.map((change) => ({
              scope: SettingScope.User,
              ...change,
            })),
            undefined,
            assertGenerationOpen,
          );
        }
        return { outcomes, settingsChanges };
      });
    const persistSettingFn = (
      workspace: string,
      scope: import('../config/settings.js').SettingScope,
      key: string,
      value: unknown,
      assertGenerationOpen?: () => void,
    ) =>
      withSettingsLock(workspace, async () => {
        assertGenerationOpen?.();
        const fresh = loadSettingsForPersistence(workspace);
        assertGenerationOpen?.();
        fresh.setValue(scope, key, value, assertGenerationOpen);
        return fresh;
      });
    const persistSettingsFn = (
      workspace: string,
      requestedWrites: WorkspaceSettingsWrites,
      assertGenerationOpen?: () => void,
      snapshotEnvironment?: Readonly<NodeJS.ProcessEnv>,
    ): Promise<void> =>
      withSettingsLock(workspace, async () => {
        assertGenerationOpen?.();
        const fresh = loadSettingsForPersistence(
          workspace,
          snapshotEnvironment,
        );
        const writes =
          typeof requestedWrites === 'function'
            ? requestedWrites(fresh)
            : requestedWrites;
        const writesByScope = new Map<
          import('../config/settings.js').SettingScope,
          number
        >();
        for (const write of writes) {
          writesByScope.set(
            write.scope,
            (writesByScope.get(write.scope) ?? 0) + 1,
          );
        }
        const committedScopes = new Set<
          import('../config/settings.js').SettingScope
        >();
        let committed = 0;
        try {
          assertGenerationOpen?.();
          fresh.setValues(
            writes,
            (scope) => {
              committedScopes.add(scope);
              committed += writesByScope.get(scope) ?? 0;
            },
            assertGenerationOpen,
          );
        } catch (err) {
          const failedWrite =
            writes.find((write) => !committedScopes.has(write.scope)) ??
            writes[committed];
          const message = `persistSettings partial failure (workspace=${workspace}, committed=${committed}/${writes.length}, failedKey=${failedWrite?.key ?? '<unknown>'}, failedScope=${failedWrite?.scope ?? '<unknown>'}): ${
            err instanceof Error ? err.message : String(err)
          }`;
          if (snapshotEnvironment === undefined) {
            writeStderrLine(`qwen serve: ${message}`);
          }
          throw new runtime.WorkspaceSettingsPartialPersistError(
            message,
            writes.filter((write) => committedScopes.has(write.scope)),
            err,
          );
        }
      });
    // `create_sub_session` tool: spawn a fresh top-level sub-session on request
    // from a child's agent turn and (for 'first-turn') return its result.
    // Dynamic-imported (not at module scope) so the serve fast-path bundle
    // closure check doesn't trace create-sub-session's transitive deps.
    //
    // 日本語
    // `create_sub_session` ツール: 子プロセスのエージェントのターンからの要求に応じて新しいトップレベルの
    // サブセッションを起動し、（'first-turn' の場合は）その結果を返す。
    // （モジュールスコープではなく）動的 import にしているのは、serve の fast-path バンドルの依存閉包チェックが
    // create-sub-session の推移的依存を辿らないようにするため。
    const [
      { createSubSessionLauncher, createSubSessionWorkspaceIndex },
      scheduledTaskRoutes,
    ] = await Promise.all([
      import('./create-sub-session.js'),
      import('./routes/scheduled-tasks.js'),
    ]);
    // Lets a session's sub-session run in another registered workspace.
    // セッションのサブセッションを、別の登録済みワークスペースで実行できるようにする。
    const subSessionWorkspaces = createSubSessionWorkspaceIndex(
      () => workspaceRegistryForPersistence.current,
    );
    const getSubSessionArchiveCoordinator = () =>
      (
        (runtimeApp ?? runtimeAppForCleanup)?.locals as
          | { sessionArchiveCoordinator?: SessionArchiveCoordinator }
          | undefined
      )?.sessionArchiveCoordinator;
    const { sessionAttachmentsRoots } = await import(
      './session-attachments-root.js'
    );
    const createCurrentSessionScheduledTaskHandler =
      (
        workspaceCwd: string,
        runtimeBaseDir: string,
        getBridge: () => AcpSessionBridge | undefined,
        assertGenerationOpen: () => void,
      ): CurrentSessionScheduledTaskCreateHandler =>
      async ({
        callerSessionId,
        cron,
        prompt,
        recurring,
        gate,
        assertCallerPromptActive,
      }) => {
        const targetBridge = getBridge();
        if (!targetBridge) {
          throw new Error(
            'Current-session scheduling is unavailable while the workspace runtime is starting.',
          );
        }
        const task =
          await scheduledTaskRoutes.createScheduledTaskWithExistingSession(
            {
              workspaceCwd,
              runtimeBaseDir,
              bridge: targetBridge,
              assertGenerationOpen,
              resolveLiveSessionOwner: (sessionId) =>
                workspaceRegistryForPersistence.current === undefined
                  ? { kind: 'unavailable' }
                  : workspaceRegistryForPersistence.current.resolveLiveSessionOwner(
                      sessionId,
                    ),
            },
            {
              sessionId: callerSessionId,
              cron,
              prompt,
              recurring,
              ...(gate !== undefined ? { gate } : {}),
            },
            { source: 'cron-tool', assertCallerPromptActive },
          );
        return { id: task.id, cron: task.cron, gate: task.gate ?? null };
      };
    // Late-binds the bridge (constructed just below) via `() => bridgeRef`. Only
    // wired on the daemon-created bridge — an injected `deps.bridge` (embed/test)
    // brings its own options.
    //
    // 日本語
    // ブリッジ（すぐ下で構築される）を `() => bridgeRef` で遅延束縛する。デーモンが作成したブリッジにのみ配線する —
    // 注入された `deps.bridge`（組み込み/テスト用）は自前のオプションを持ち込む。
    const subSessionLauncher = createSubSessionLauncher({
      getBridge: () => bridgeRef,
      getArchiveCoordinator: getSubSessionArchiveCoordinator,
      boundWorkspace,
      runtimeBaseDir: primarySessionRuntimeBaseDir,
      ...subSessionConcurrencyCapsFromSettings(
        runtimeBootSettings?.merged.serve ?? {},
      ),
      resolveWorkspace: subSessionWorkspaces.resolve,
      isTrusted: (bridge) =>
        subSessionWorkspaces.isTrusted(boundWorkspace, bridge),
      getWorktreeRoot: () =>
        loadOptionalWorkspaceWorktreeRoot(
          boundWorkspace,
          runtimeEffectiveEnv,
          trustedWorkspace,
        ),
    });
    const attachmentsRoots = sessionAttachmentsRoots(
      boundWorkspace,
      primarySessionRuntimeBaseDir,
    );
    const bridge =
      deps.bridge ??
      runtime.createAcpSessionBridge({
        isWorkflowModeWriteAllowed: createRuntimeWorkflowOwnerCheck(
          boundWorkspace,
          () => bridgeRef,
          primaryGenerationGuard,
        ),
        onWorkflowAncestorTrust: createRuntimeWorkflowAncestorTrustHandler(
          boundWorkspace,
          () => bridgeRef,
          primaryGenerationGuard,
          bootWorkflowTrustAdmission,
        ),
        artifactSnapshotRuntimeBaseDir: primarySessionRuntimeBaseDir,
        resolveWorktreeRoot: () =>
          loadOptionalWorkspaceWorktreeRoot(
            boundWorkspace,
            runtimeEffectiveEnv,
            trustedWorkspace,
          ),
        sessionAttachmentsRoot: attachmentsRoots.root,
        sessionAttachmentsFallbackRoot: attachmentsRoots.fallback,
        // Reverse tool channel: let `BridgeClient.extMethod` reach the WS
        // connection that hosts a named client MCP server (#5626).
        //
        // 日本語
        // 逆方向ツールチャネル: `BridgeClient.extMethod` が、指定された名前のクライアント MCP サーバーを
        // ホストしている WS 接続に到達できるようにする（#5626）。
        clientMcpSender: clientMcpSenderRegistry.lookup,
        onCreateSubSession: subSessionLauncher.launch,
        onResolveSubSessionWorkspace: subSessionLauncher.resolveDestination,
        onCreateCurrentSessionScheduledTask:
          createCurrentSessionScheduledTaskHandler(
            boundWorkspace,
            primarySessionRuntimeBaseDir,
            () => bridgeRef,
            () => primaryGenerationGuard.assertOpen(),
          ),
        onChannelDelivery: createBoundChannelDeliveryHandler(
          boundWorkspace,
          () => channelWorkerManager,
          channelDeliveryAuthorizations,
          daemonLog,
          channelDeliveryDiagnosticRedaction,
        ),
        maxSessions: opts.maxSessions,
        ...(opts.restoreAskUserQuestion === true
          ? { restoreAskUserQuestion: true }
          : {}),
        freshSessionAdmission: totalSessionAdmission.admit,
        sessionLifecycle: (event) => {
          if (event.type === 'registered' && primaryGenerationGuard.closed) {
            return;
          }
          sessionOwnerIndex.handleBridgeSessionLifecycle(event);
        },
        ...(opts.maxPendingPromptsPerSession !== undefined
          ? { maxPendingPromptsPerSession: opts.maxPendingPromptsPerSession }
          : {}),
        ...(opts.eventRingSize !== undefined
          ? { eventRingSize: opts.eventRingSize }
          : {}),
        eventRingMaxBytes,
        ...(opts.compactedReplayMaxBytes !== undefined
          ? { compactedReplayMaxBytes: opts.compactedReplayMaxBytes }
          : {}),
        ...(opts.maxJournalEvents !== undefined
          ? { maxJournalEvents: opts.maxJournalEvents }
          : {}),
        ...(opts.maxJournalBytes !== undefined
          ? { maxJournalBytes: opts.maxJournalBytes }
          : {}),
        ...(journalGrowthPoolBytes !== undefined
          ? {
              journalGrowthPoolBytes,
              journalGrowthSessionLimits,
              registerJournalGrowthSessionLimits,
            }
          : {}),
        ...(opts.channelIdleTimeoutMs !== undefined
          ? { channelIdleTimeoutMs: opts.channelIdleTimeoutMs }
          : {}),
        ...(opts.initializeTimeoutMs !== undefined
          ? { initializeTimeoutMs: opts.initializeTimeoutMs }
          : {}),
        sessionRestoreTimeoutMs,
        ...(opts.sessionReapIntervalMs !== undefined
          ? { sessionReapIntervalMs: opts.sessionReapIntervalMs }
          : {}),
        ...(opts.sessionIdleTimeoutMs !== undefined
          ? { sessionIdleTimeoutMs: opts.sessionIdleTimeoutMs }
          : {}),
        ...(opts.sessionPromptSettledCloseGraceMs !== undefined
          ? {
              sessionPromptSettledCloseGraceMs:
                opts.sessionPromptSettledCloseGraceMs,
            }
          : {}),
        ...(opts.permissionResponseTimeoutMs !== undefined
          ? { permissionResponseTimeoutMs: opts.permissionResponseTimeoutMs }
          : {}),
        boundWorkspace,
        runtimeEpochSource: runtimeEpochSourceFor(boundWorkspace),
        acquireMcpAuthentication,
        // Prompt terminal ledger: persisted beside the transcript so a
        // restarted daemon can reconcile dangling prompts on cold load.
        //
        // 日本語
        // プロンプト終端台帳（ledger）: トランスクリプトの隣に永続化し、再起動したデーモンがコールドロード時に
        // 宙に浮いたプロンプトを整合（reconcile）できるようにする。
        promptLedger: runtime.createPromptLedgerSink(
          boundWorkspace,
          primarySessionRuntimeBaseDir,
        ),
        sessionShellCommandEnabled,
        childEnvOverrides,
        ...(opts.experimentalPairedEngines
          ? {
              executionEngines: runtime.createPairedExecutionEngines({
                legacy: channelFactory,
                managed: runtime.createManagedExecutionEngine({
                  legacy: channelFactoryOptions,
                  host: {
                    workspaceCwd: boundWorkspace,
                    workspaceTrusted: trustedWorkspace,
                    environment: runtimeEffectiveEnv,
                    forwardedArgs: acpChildExtraArgs(opts) ?? [],
                    hasLiveMcpServers: () =>
                      bridgeRef?.hasRuntimeMcpServers() === true,
                  },
                }),
                runtimeBaseDir: primarySessionRuntimeBaseDir,
                getWorktreeRoot: () =>
                  loadOptionalWorkspaceWorktreeRoot(
                    boundWorkspace,
                    runtimeEffectiveEnv,
                    trustedWorkspace,
                  ),
              }),
            }
          : { channelFactory }),
        externalToolGuard: daemonToolGuardHandler,
        onDiagnosticLine: diagnosticSink,
        telemetry: daemonTelemetry,
        ...(permissionPolicy !== undefined ? { permissionPolicy } : {}),
        ...(permissionConsensusQuorum !== undefined
          ? { permissionConsensusQuorum }
          : {}),
        permissionAudit: permissionAuditPublisher,
        statusProvider,
        delegateReadTextFileToClient: false,
        fileSystem: createBridgeFileSystemAdapter(fsFactory, {
          allowSameHostToolWritesOutsideWorkspace: deps.fsFactory === undefined,
        }),
        persistApprovalMode: (workspace, mode) =>
          withSettingsLock(workspace, async () => {
            primaryGenerationGuard.assertOpen();
            if (!trustedWorkspace) {
              throw new Error(
                'Cannot persist approval mode for an untrusted workspace.',
              );
            }
            const fresh = settingsRuntime.settings.loadSettings(workspace, {
              skipLoadEnvironment: true,
              workspaceTrusted: trustedWorkspace,
            });
            primaryGenerationGuard.assertOpen();
            fresh.setValue(
              WORKSPACE_SETTING_SCOPE,
              'tools.approvalMode',
              mode,
              () => primaryGenerationGuard.assertOpen(),
            );
          }),
      });
    if (!deps.bridge) {
      bridgeRef = bridge;
      internalRuntimeBridgesForCleanup.push(bridge);
    }
    runtimeBridges.push(bridge);
    let invalidatePrimaryServeFeaturesCache = () => {};
    const reloadPrimaryDaemonEnv = (
      workspace: string,
      assertGenerationOpen?: () => void,
    ) =>
      withSettingsLock(workspace, async () => {
        assertGenerationOpen?.();
        const fresh = settingsRuntime.settings.loadSettings(workspace, {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: !trustedWorkspace,
          workspaceTrusted: trustedWorkspace,
        });
        assertGenerationOpen?.();
        let refreshedRuntimeEnv: ReturnType<
          EnvironmentRuntime['buildRuntimeEnvironment']
        >;
        try {
          refreshedRuntimeEnv =
            settingsRuntime.environment.buildRuntimeEnvironment(
              fresh.merged,
              workspace,
              daemonRuntimeBaseEnv,
              trustedWorkspace,
            );
        } catch (err) {
          const fallbackReason =
            err instanceof Error ? err.message : String(err);
          primaryRuntimeEnv.fallbackReason = fallbackReason;
          daemonLog.warn(
            'failed to rebuild runtime env snapshot before daemon env reload; preserving previous runtime env',
            {
              error: fallbackReason,
            },
          );
          return {
            updatedKeys: [],
            removedKeys: [],
            runtimeEnvironmentApplied: false,
          };
        }
        logRuntimeEnvFileReadFailures(workspace, refreshedRuntimeEnv);
        if (refreshedRuntimeEnv.envFileReadFailed) {
          return {
            updatedKeys: [],
            removedKeys: [],
            runtimeEnvironmentApplied: false,
          };
        }
        const result = settingsRuntime.settings.reloadEnvironment(
          fresh.merged,
          workspace,
          trustedWorkspace,
          { failClosedOnEnvFileReadError: true },
        );
        if (result.envFileReadFailed) {
          return {
            updatedKeys: [],
            removedKeys: [],
            runtimeEnvironmentApplied: false,
          };
        }
        replaceRuntimeEffectiveEnv(refreshedRuntimeEnv.effectiveEnv);
        primaryRuntimeEnv.workflowsEnabledBySettings =
          fresh.merged.tools?.workflowsEnabled === true;
        delete primaryRuntimeEnv.fallbackReason;
        primaryRuntimeEnv.envFileReadFailed =
          refreshedRuntimeEnv.envFileReadFailed;
        primaryRuntimeEnv.envFileReadFailures.splice(
          0,
          primaryRuntimeEnv.envFileReadFailures.length,
          ...refreshedRuntimeEnv.envFileReadFailures,
        );
        primaryRuntimeEnv.overlayKeys.splice(
          0,
          primaryRuntimeEnv.overlayKeys.length,
          ...refreshedRuntimeEnv.overlayKeys,
        );
        primaryRuntimeEnv.envFilePaths.splice(
          0,
          primaryRuntimeEnv.envFilePaths.length,
          ...refreshedRuntimeEnv.envFilePaths,
        );
        return {
          ...result,
          runtimeEnvironmentApplied: true,
        };
      });
    const workspaceService = runtime.createDaemonWorkspaceService({
      boundWorkspace,
      isWorkspaceTrusted: () => trustedWorkspace,
      assertGenerationOpen: () => primaryGenerationGuard.assertOpen(),
      contextFilename: contextFilenameForInit ?? 'QWEN.md',
      statusProvider,
      workspaceProvidersStatusProvider,
      workspaceSkillsStatusProvider,
      skillInstallEnv: runtimeEffectiveEnv,
      voiceEnv: runtimeEffectiveEnv,
      isChannelLive: () =>
        bridge.isWorkspaceControlLive?.() ?? bridge.isChannelLive(),
      persistDisabledTools: persistDisabledToolsFn,
      persistDisabledSkills: persistDisabledSkillsFn,
      persistDisabledSkillsBatch: persistDisabledSkillsBatchFn,
      persistSetting: persistSettingFn,
      persistSettings: persistSettingsFn,
      preheatAcpChild: () => bridge.preheat(),
      reloadDaemonEnv: reloadPrimaryDaemonEnv,
      reloadModelProvidersDaemonEnv: (workspace, assertGenerationOpen) =>
        reloadRuntimeOverlaySnapshotForModelProviders(
          workspace,
          trustedWorkspace,
          { metadata: primaryRuntimeEnv, replace: replaceRuntimeEffectiveEnv },
          assertGenerationOpen,
        ),
      queryWorkspaceStatus: (method, idle) =>
        bridge.queryWorkspaceStatus(method, idle),
      invokeWorkspaceCommand: (method, params, invokeOpts) =>
        bridge.invokeWorkspaceCommand(method, params, invokeOpts),
      refreshExtensionsForAllSessions: (sessionIds) =>
        sessionIds === undefined
          ? bridge.refreshExtensionsForAllSessions()
          : bridge.refreshExtensionsForAllSessions(undefined, { sessionIds }),
      publishWorkspaceEvent: (event) => {
        if (
          event.type === 'settings_changed' ||
          event.type === 'settings_reloaded'
        ) {
          invalidatePrimaryServeFeaturesCache();
        }
        bridge.publishWorkspaceEvent(event);
      },
    });

    const workspaceRuntimes: WorkspaceRuntime[] = [
      {
        workspaceId: daemonWorkspaceHash,
        workspaceCwd: boundWorkspace,
        sessionRuntimeBaseDir: primarySessionRuntimeBaseDir,
        ...(workspaceInputs[0]?.displayName
          ? { displayName: workspaceInputs[0].displayName }
          : {}),
        primary: true,
        trusted: trustedWorkspace,
        removable: false,
        registrationIds: workspaceInputs[0]?.registrationIds ?? [],
        env: primaryRuntimeEnv,
        bridge,
        workspaceService,
        routeFileSystemFactory: routeFsFactory,
        clientMcpSenderRegistry,
        generationGuard: primaryGenerationGuard,
        trustMaterialization: primaryTrustMaterialization,
      },
    ];
    if (trustedWorkspace && opts.profile !== 'hosted-harness') {
      const recoveryWorktreeRoot = await loadRuntimeWorktreeRootSetting(
        workspaceRuntimes[0],
      );
      await recoverBranchWorktreePreparations({
        workspaceCwd: boundWorkspace,
        sessionService: await createBranchRecoverySessionService(
          workspaceRuntimes[0],
          recoveryWorktreeRoot,
        ),
        worktreeRoot: recoveryWorktreeRoot,
        assertGenerationOpen: () => primaryGenerationGuard.assertOpen(),
        isWorktreeOccupied: (worktreePath) =>
          bridgeHasLiveSessionWithin(bridge, boundWorkspace, worktreePath),
        warn: (message, fields) => daemonLog.warn(message, fields),
      }).catch((error: unknown) => {
        daemonLog.warn('branch worktree recovery sweep failed', {
          workspace: boundWorkspace,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }

    const createRuntimeEnvMetadata = (
      workspace: string,
      settings: ReturnType<SettingsRuntime['loadSettings']> | undefined,
      trusted: boolean,
    ): {
      metadata: {
        mode: 'runtime-overlay';
        overlayKeys: string[];
        envFilePaths: string[];
        effectiveEnv: NodeJS.ProcessEnv;
        workflowsEnabledBySettings: boolean;
        envFileReadFailed: boolean;
        envFileReadFailures: Array<{ path: string; error: string }>;
        fallbackReason?: string;
      };
      effectiveEnv: NodeJS.ProcessEnv;
      sessionRuntimeBaseDir: string;
      replace: (nextEnv: Readonly<NodeJS.ProcessEnv>) => void;
    } => {
      const snapshot = settings
        ? settingsRuntime.environment.buildRuntimeEnvironment(
            settings.merged,
            workspace,
            daemonRuntimeBaseEnv,
            trusted,
          )
        : {
            effectiveEnv: { ...daemonRuntimeBaseEnv },
            overlayKeys: Object.freeze([] as string[]),
            envFilePaths: Object.freeze([] as string[]),
            envFileReadFailed: false,
            envFileReadFailures: Object.freeze([]),
          };
      logRuntimeEnvFileReadFailures(workspace, snapshot);
      const sessionRuntimeBaseDir = resolveSessionRuntimeBaseDir(
        workspace,
        settings,
        snapshot.effectiveEnv,
      );
      const { effectiveEnv, replace } = bindRuntimeEffectiveEnv(
        workspace,
        sessionRuntimeBaseDir,
        snapshot.effectiveEnv,
      );
      const metadata: {
        mode: 'runtime-overlay';
        overlayKeys: string[];
        envFilePaths: string[];
        effectiveEnv: NodeJS.ProcessEnv;
        workflowsEnabledBySettings: boolean;
        envFileReadFailed: boolean;
        envFileReadFailures: Array<{ path: string; error: string }>;
        fallbackReason?: string;
      } = {
        mode: 'runtime-overlay',
        overlayKeys: [...snapshot.overlayKeys],
        effectiveEnv,
        workflowsEnabledBySettings:
          settings?.merged.tools?.workflowsEnabled === true,
        envFilePaths: [...snapshot.envFilePaths],
        envFileReadFailed: snapshot.envFileReadFailed,
        envFileReadFailures: [...snapshot.envFileReadFailures],
      };
      return {
        metadata,
        effectiveEnv,
        sessionRuntimeBaseDir,
        replace,
      };
    };

    const reloadRuntimeOverlaySnapshotForModelProviders = (
      workspace: string,
      trusted: boolean,
      env: Pick<
        ReturnType<typeof createRuntimeEnvMetadata>,
        'metadata' | 'replace'
      >,
      assertGenerationOpen?: () => void,
    ) =>
      withSettingsLock(workspace, async () => {
        assertGenerationOpen?.();
        const fresh = settingsRuntime.settings.loadSettings(workspace, {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: !trusted,
          workspaceTrusted: trusted,
        });
        assertGenerationOpen?.();
        let refreshedRuntimeEnv: ReturnType<
          EnvironmentRuntime['buildRuntimeEnvironment']
        >;
        try {
          refreshedRuntimeEnv =
            settingsRuntime.environment.buildRuntimeEnvironment(
              fresh.merged,
              workspace,
              daemonRuntimeBaseEnv,
              trusted,
            );
        } catch (err) {
          env.metadata.fallbackReason =
            err instanceof Error ? err.message : String(err);
          daemonLog.warn(
            'failed to rebuild runtime overlay for model-provider reload; preserving previous runtime env',
            { workspace, error: env.metadata.fallbackReason },
          );
          return {
            updatedKeys: [],
            removedKeys: [],
            runtimeEnvironmentApplied: false,
          };
        }
        logRuntimeEnvFileReadFailures(workspace, refreshedRuntimeEnv);
        if (refreshedRuntimeEnv.envFileReadFailed) {
          return {
            updatedKeys: [],
            removedKeys: [],
            runtimeEnvironmentApplied: false,
          };
        }
        assertGenerationOpen?.();
        try {
          env.replace(refreshedRuntimeEnv.effectiveEnv);
          env.metadata.envFileReadFailed =
            refreshedRuntimeEnv.envFileReadFailed;
          env.metadata.envFileReadFailures.splice(
            0,
            env.metadata.envFileReadFailures.length,
            ...refreshedRuntimeEnv.envFileReadFailures,
          );
          env.metadata.overlayKeys.splice(
            0,
            env.metadata.overlayKeys.length,
            ...refreshedRuntimeEnv.overlayKeys,
          );
          env.metadata.envFilePaths.splice(
            0,
            env.metadata.envFilePaths.length,
            ...refreshedRuntimeEnv.envFilePaths,
          );
          delete env.metadata.fallbackReason;
          return {
            updatedKeys: [],
            removedKeys: [],
            runtimeEnvironmentApplied: true,
          };
        } catch (err) {
          env.metadata.fallbackReason =
            err instanceof Error ? err.message : String(err);
          daemonLog.warn(
            'failed to apply runtime overlay for model-provider reload; preserving previous runtime env',
            { workspace, error: env.metadata.fallbackReason },
          );
          return {
            updatedKeys: [],
            removedKeys: [],
            runtimeEnvironmentApplied: false,
          };
        }
      });

    const readLiveConversationScheduledTasks = async () => {
      if (!fs.existsSync(liveConversationWorkspace.rootPath)) return [];
      const { canonicalRoot } = await liveConversationWorkspace.revalidate();
      let settings: ReturnType<SettingsRuntime['loadSettings']> | undefined;
      try {
        settings = settingsRuntime.settings.loadSettings(canonicalRoot, {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: false,
          workspaceTrusted: true,
        });
      } catch (err) {
        writeStderrLine(
          `qwen serve: could not read full settings for Conversations ` +
            `(${err instanceof Error ? err.message : String(err)}); falling back to defaults.`,
        );
      }
      const env = createRuntimeEnvMetadata(canonicalRoot, settings, true);
      return core.Storage.runWithResolvedRuntimeBaseDir(
        env.sessionRuntimeBaseDir,
        () => core.readCronTasks(canonicalRoot),
      );
    };

    // Collects stop() callbacks from every per-workspace sub-session launcher
    // (primary + secondaries). Called during shutdown so no new sub-sessions
    // are admitted while bridges are being torn down.
    //
    // 日本語
    // ワークスペースごとのサブセッションランチャー（プライマリ + セカンダリ）すべての stop() コールバックを集める。
    // シャットダウン中に呼ばれ、ブリッジの破棄中に新しいサブセッションが受け入れられないようにする。
    const subSessionStoppers: Array<() => void> = [];
    const runtimeCleanupPromises = new WeakMap<
      WorkspaceRuntime,
      Promise<void>
    >();
    const removeArrayValue = <T>(values: T[], value: T): void => {
      const index = values.indexOf(value);
      if (index >= 0) values.splice(index, 1);
    };

    for (const workspaceInput of workspaceInputs.slice(1)) {
      assertExecutionSandboxSupported(
        readOperatorSandboxSettings(),
        'serve workspace runtimes',
      );
      const secondaryDecision = trustPolicy.evaluateDaemonWorkspaceTrust(
        bootTrustSnapshot,
        workspaceInput.cwd,
      );
      const secondaryTrusted = secondaryDecision.targetTrusted;
      let secondarySettings:
        | ReturnType<SettingsRuntime['loadSettings']>
        | undefined;
      try {
        secondarySettings = settingsRuntime.settings.loadSettings(
          workspaceInput.cwd,
          {
            skipLoadEnvironment: true,
            skipWorkspaceSettings: !secondaryTrusted,
            workspaceTrusted: secondaryTrusted,
          },
        );
      } catch (err) {
        if (err instanceof InvalidExecutionSandboxConfigError) throw err;
        writeStderrLine(
          `qwen serve: could not read full settings for secondary workspace ` +
            `${workspaceInput.cwd} (${err instanceof Error ? err.message : String(err)}); ` +
            `falling back to defaults.`,
        );
      }
      assertExecutionSandboxSupported(
        secondarySettings?.merged ?? {},
        'serve workspace runtimes',
      );
      if (!secondaryTrusted) {
        daemonLog.warn('secondary workspace is not trusted', {
          workspace: workspaceInput.cwd,
          trustSettingsAvailable: secondarySettings !== undefined,
        });
      }
      const secondaryEnv = createRuntimeEnvMetadata(
        workspaceInput.cwd,
        secondarySettings,
        secondaryTrusted,
      );
      const secondaryCustomIgnoreFiles =
        secondarySettings?.merged.context?.fileFiltering?.customIgnoreFiles;
      const secondaryContextFilename =
        extractContextFilename(secondarySettings?.merged.context?.fileName) ??
        contextFilenameForInit ??
        'QWEN.md';
      const secondaryWorkspaceHash = core.hashDaemonWorkspace(
        workspaceInput.cwd,
      );
      const secondaryGenerationGuard = runtime.createWorkspaceGenerationGuard();
      const secondaryStatusProvider = runtime.createDaemonStatusProvider({
        env: secondaryEnv.effectiveEnv,
      });
      const secondaryBridgeFsFactory = runtime.resolveBridgeFsFactory({
        boundWorkspaces: [workspaceInput.cwd],
        trusted: secondaryTrusted,
        emit: deps.fsAuditEmit,
        pathLocks: sharedPathLocks,
        generationGuard: secondaryGenerationGuard,
        ...(secondaryCustomIgnoreFiles !== undefined
          ? { customIgnoreFiles: secondaryCustomIgnoreFiles }
          : {}),
      });
      const secondaryChannelFactoryOptions: NonNullable<
        Parameters<typeof runtime.createSpawnChannelFactory>[0]
      > = {
        processRegistry,
        childHeapPolicy,
        reclaimIdleChild: async (signal) => {
          await idleReclaimerRef.current?.(secondaryWorkspaceHash, signal);
        },
        pipeLimits: runtime.daemonAcpNdJsonLimits,
        sourceEnv: secondaryEnv.effectiveEnv,
        onDiagnosticLine: diagnosticSink,
        pipeHooks: {
          onMessageSent: (bytes) => recordPipeMessage('outbound', bytes),
          onMessageReceived: (bytes) => recordPipeMessage('inbound', bytes),
          onMessageObserved: ({ direction, bytes, message }) =>
            observeLargePipeFrame({
              direction: daemonPipeDirection(direction),
              bytes,
              message,
            }),
          onQueueSaturated: warnAcpQueueSaturated,
        },
        ...(acpChildExtraArgs(opts)
          ? { extraArgs: acpChildExtraArgs(opts) }
          : {}),
      };
      const secondaryChannelFactory = runtime.createSpawnChannelFactory(
        secondaryChannelFactoryOptions,
      );
      const secondaryClientMcpSenderRegistry = new ClientMcpSenderRegistry();
      // Wire sub-session support for the secondary workspace too — without
      // this, create_sub_session calls from sessions bound to a secondary
      // workspace hit methodNotFound.
      //
      // 日本語
      // セカンダリワークスペースにもサブセッションのサポートを配線する — これが無いと、セカンダリワークスペースに
      // 束縛されたセッションからの create_sub_session 呼び出しは methodNotFound になる。
      // 【補足】直下の eslint-disable は「let を const にせよ」という規則の抑制。ランチャーのクロージャが代入前に
      // この変数を捕捉するため let が必要（Java のラムダは実質的 final な変数しか捕捉できないが、
      // JS のクロージャは後から代入される let 変数も参照でき、呼び出し時点の値を読む）。
      // eslint-disable-next-line prefer-const -- assigned once after bridge creation; `let` required because the launcher closure captures it before the assignment.
      let secondaryBridgeRef:
        | ReturnType<typeof runtime.createAcpSessionBridge>
        | undefined;
      const secondarySubSessionLauncher = createSubSessionLauncher({
        getBridge: () => secondaryBridgeRef,
        getArchiveCoordinator: getSubSessionArchiveCoordinator,
        boundWorkspace: workspaceInput.cwd,
        runtimeBaseDir: secondaryEnv.sessionRuntimeBaseDir,
        ...subSessionConcurrencyCapsFromSettings(
          secondarySettings?.merged.serve ?? {},
        ),
        resolveWorkspace: subSessionWorkspaces.resolve,
        isTrusted: (bridge) =>
          subSessionWorkspaces.isTrusted(workspaceInput.cwd, bridge),
        getWorktreeRoot: () =>
          loadOptionalWorkspaceWorktreeRoot(
            workspaceInput.cwd,
            secondaryEnv.effectiveEnv,
            secondaryTrusted,
          ),
      });
      const secondaryAttachmentsRoots = sessionAttachmentsRoots(
        workspaceInput.cwd,
        secondaryEnv.sessionRuntimeBaseDir,
      );
      const secondaryBridge = runtime.createAcpSessionBridge({
        isWorkflowModeWriteAllowed: createRuntimeWorkflowOwnerCheck(
          workspaceInput.cwd,
          () => secondaryBridgeRef,
          secondaryGenerationGuard,
        ),
        onWorkflowAncestorTrust: createRuntimeWorkflowAncestorTrustHandler(
          workspaceInput.cwd,
          () => secondaryBridgeRef,
          secondaryGenerationGuard,
          bootWorkflowTrustAdmission,
        ),
        artifactSnapshotRuntimeBaseDir: secondaryEnv.sessionRuntimeBaseDir,
        resolveWorktreeRoot: () =>
          loadOptionalWorkspaceWorktreeRoot(
            workspaceInput.cwd,
            secondaryEnv.effectiveEnv,
            secondaryTrusted,
          ),
        sessionAttachmentsRoot: secondaryAttachmentsRoots.root,
        sessionAttachmentsFallbackRoot: secondaryAttachmentsRoots.fallback,
        clientMcpSender: secondaryClientMcpSenderRegistry.lookup,
        onCreateSubSession: secondarySubSessionLauncher.launch,
        onResolveSubSessionWorkspace:
          secondarySubSessionLauncher.resolveDestination,
        onCreateCurrentSessionScheduledTask:
          createCurrentSessionScheduledTaskHandler(
            workspaceInput.cwd,
            secondaryEnv.sessionRuntimeBaseDir,
            () => secondaryBridgeRef,
            () => secondaryGenerationGuard.assertOpen(),
          ),
        onChannelDelivery: createBoundChannelDeliveryHandler(
          workspaceInput.cwd,
          () => channelWorkerManager,
          channelDeliveryAuthorizations,
          daemonLog,
          channelDeliveryDiagnosticRedaction,
        ),
        maxSessions: opts.maxSessions,
        ...(opts.restoreAskUserQuestion === true
          ? { restoreAskUserQuestion: true }
          : {}),
        freshSessionAdmission: totalSessionAdmission.admit,
        sessionLifecycle: (event) => {
          if (event.type === 'registered' && secondaryGenerationGuard.closed) {
            return;
          }
          sessionOwnerIndex.handleBridgeSessionLifecycle(event);
        },
        ...(opts.maxPendingPromptsPerSession !== undefined
          ? { maxPendingPromptsPerSession: opts.maxPendingPromptsPerSession }
          : {}),
        ...(opts.eventRingSize !== undefined
          ? { eventRingSize: opts.eventRingSize }
          : {}),
        eventRingMaxBytes,
        ...(opts.compactedReplayMaxBytes !== undefined
          ? { compactedReplayMaxBytes: opts.compactedReplayMaxBytes }
          : {}),
        ...(opts.maxJournalEvents !== undefined
          ? { maxJournalEvents: opts.maxJournalEvents }
          : {}),
        ...(opts.maxJournalBytes !== undefined
          ? { maxJournalBytes: opts.maxJournalBytes }
          : {}),
        ...(journalGrowthPoolBytes !== undefined
          ? {
              journalGrowthPoolBytes,
              journalGrowthSessionLimits,
              registerJournalGrowthSessionLimits,
            }
          : {}),
        ...(opts.channelIdleTimeoutMs !== undefined
          ? { channelIdleTimeoutMs: opts.channelIdleTimeoutMs }
          : {}),
        ...(opts.initializeTimeoutMs !== undefined
          ? { initializeTimeoutMs: opts.initializeTimeoutMs }
          : {}),
        sessionRestoreTimeoutMs,
        ...(opts.sessionReapIntervalMs !== undefined
          ? { sessionReapIntervalMs: opts.sessionReapIntervalMs }
          : {}),
        ...(opts.sessionIdleTimeoutMs !== undefined
          ? { sessionIdleTimeoutMs: opts.sessionIdleTimeoutMs }
          : {}),
        ...(opts.sessionPromptSettledCloseGraceMs !== undefined
          ? {
              sessionPromptSettledCloseGraceMs:
                opts.sessionPromptSettledCloseGraceMs,
            }
          : {}),
        ...(opts.permissionResponseTimeoutMs !== undefined
          ? { permissionResponseTimeoutMs: opts.permissionResponseTimeoutMs }
          : {}),
        boundWorkspace: workspaceInput.cwd,
        runtimeEpochSource: runtimeEpochSourceFor(workspaceInput.cwd),
        acquireMcpAuthentication,
        promptLedger: runtime.createPromptLedgerSink(
          workspaceInput.cwd,
          secondaryEnv.sessionRuntimeBaseDir,
        ),
        sessionShellCommandEnabled,
        childEnvOverrides,
        ...(opts.experimentalPairedEngines
          ? {
              executionEngines: runtime.createPairedExecutionEngines({
                legacy: secondaryChannelFactory,
                managed: runtime.createManagedExecutionEngine({
                  legacy: secondaryChannelFactoryOptions,
                  host: {
                    workspaceCwd: workspaceInput.cwd,
                    workspaceTrusted: secondaryTrusted,
                    environment: secondaryEnv.effectiveEnv,
                    forwardedArgs: acpChildExtraArgs(opts) ?? [],
                    hasLiveMcpServers: () =>
                      secondaryBridgeRef?.hasRuntimeMcpServers() === true,
                  },
                }),
                runtimeBaseDir: secondaryEnv.sessionRuntimeBaseDir,
                getWorktreeRoot: () =>
                  loadOptionalWorkspaceWorktreeRoot(
                    workspaceInput.cwd,
                    secondaryEnv.effectiveEnv,
                    secondaryTrusted,
                  ),
              }),
            }
          : { channelFactory: secondaryChannelFactory }),
        externalToolGuard: daemonToolGuardHandler,
        onDiagnosticLine: diagnosticSink,
        telemetry: createRuntimeBridgeTelemetry(secondaryWorkspaceHash),
        ...(permissionPolicy !== undefined ? { permissionPolicy } : {}),
        ...(permissionConsensusQuorum !== undefined
          ? {
              permissionConsensusQuorum,
            }
          : {}),
        permissionAudit: permissionAuditPublisher,
        statusProvider: secondaryStatusProvider,
        delegateReadTextFileToClient: false,
        fileSystem: createBridgeFileSystemAdapter(secondaryBridgeFsFactory, {
          allowSameHostToolWritesOutsideWorkspace: true,
        }),
        persistApprovalMode: (workspace, mode) =>
          withSettingsLock(workspace, async () => {
            secondaryGenerationGuard.assertOpen();
            if (!secondaryTrusted) {
              throw new Error(
                'Cannot persist approval mode for an untrusted workspace.',
              );
            }
            const fresh = settingsRuntime.settings.loadSettings(workspace, {
              skipLoadEnvironment: true,
              workspaceTrusted: secondaryTrusted,
            });
            secondaryGenerationGuard.assertOpen();
            fresh.setValue(
              WORKSPACE_SETTING_SCOPE,
              'tools.approvalMode',
              mode,
              () => secondaryGenerationGuard.assertOpen(),
            );
          }),
      });
      secondaryBridgeRef = secondaryBridge;
      runtimeBridges.push(secondaryBridge);
      internalRuntimeBridgesForCleanup.push(secondaryBridge);
      subSessionStoppers.push(secondarySubSessionLauncher.stop);
      const secondaryWorkspaceService = runtime.createDaemonWorkspaceService({
        boundWorkspace: workspaceInput.cwd,
        isWorkspaceTrusted: () => secondaryTrusted,
        assertGenerationOpen: () => secondaryGenerationGuard.assertOpen(),
        contextFilename: secondaryContextFilename,
        statusProvider: secondaryStatusProvider,
        workspaceProvidersStatusProvider:
          runtime.createWorkspaceProvidersStatusProvider({
            env: secondaryEnv.effectiveEnv,
            workspaceTrusted: secondaryTrusted,
          }),
        workspaceSkillsStatusProvider:
          runtime.createWorkspaceSkillsStatusProvider({
            workspaceTrusted: secondaryTrusted,
          }),
        skillInstallEnv: secondaryEnv.effectiveEnv,
        voiceEnv: secondaryEnv.effectiveEnv,
        voiceSettingsScope: WORKSPACE_SETTING_SCOPE,
        isChannelLive: () =>
          secondaryBridge.isWorkspaceControlLive?.() ??
          secondaryBridge.isChannelLive(),
        preheatAcpChild: () => secondaryBridge.preheat(),
        persistDisabledTools: persistDisabledToolsFn,
        persistDisabledSkills: persistDisabledSkillsFn,
        persistDisabledSkillsBatch: persistDisabledSkillsBatchFn,
        persistSetting: persistSettingFn,
        persistSettings: persistSettingsFn,
        reloadDaemonEnv: (workspace, assertGenerationOpen) =>
          withSettingsLock(workspace, async () => {
            assertGenerationOpen?.();
            const fresh = settingsRuntime.settings.loadSettings(workspace, {
              skipLoadEnvironment: true,
              skipWorkspaceSettings: !secondaryTrusted,
              workspaceTrusted: secondaryTrusted,
            });
            assertGenerationOpen?.();
            let runtimeEnvironmentApplied = false;
            let refreshedRuntimeEnv: ReturnType<
              EnvironmentRuntime['buildRuntimeEnvironment']
            >;
            try {
              refreshedRuntimeEnv =
                settingsRuntime.environment.buildRuntimeEnvironment(
                  fresh.merged,
                  workspace,
                  daemonRuntimeBaseEnv,
                  secondaryTrusted,
                );
            } catch (err) {
              secondaryEnv.metadata.fallbackReason =
                err instanceof Error ? err.message : String(err);
              daemonLog.warn(
                'failed to rebuild secondary runtime env snapshot before daemon env reload; preserving previous runtime env',
                {
                  workspace,
                  error: secondaryEnv.metadata.fallbackReason,
                },
              );
              return {
                updatedKeys: [],
                removedKeys: [],
                runtimeEnvironmentApplied,
              };
            }
            logRuntimeEnvFileReadFailures(workspace, refreshedRuntimeEnv);
            if (refreshedRuntimeEnv.envFileReadFailed) {
              return {
                updatedKeys: [],
                removedKeys: [],
                runtimeEnvironmentApplied: false,
              };
            }
            const result = settingsRuntime.settings.reloadEnvironment(
              fresh.merged,
              workspace,
              secondaryTrusted,
              { failClosedOnEnvFileReadError: true },
            );
            if (result.envFileReadFailed) {
              return {
                updatedKeys: [],
                removedKeys: [],
                runtimeEnvironmentApplied: false,
              };
            }
            try {
              secondaryEnv.replace(refreshedRuntimeEnv.effectiveEnv);
              secondaryEnv.metadata.workflowsEnabledBySettings =
                fresh.merged.tools?.workflowsEnabled === true;
              secondaryEnv.metadata.envFileReadFailed =
                refreshedRuntimeEnv.envFileReadFailed;
              secondaryEnv.metadata.envFileReadFailures.splice(
                0,
                secondaryEnv.metadata.envFileReadFailures.length,
                ...refreshedRuntimeEnv.envFileReadFailures,
              );
              secondaryEnv.metadata.overlayKeys.splice(
                0,
                secondaryEnv.metadata.overlayKeys.length,
                ...refreshedRuntimeEnv.overlayKeys,
              );
              secondaryEnv.metadata.envFilePaths.splice(
                0,
                secondaryEnv.metadata.envFilePaths.length,
                ...refreshedRuntimeEnv.envFilePaths,
              );
              delete secondaryEnv.metadata.fallbackReason;
              runtimeEnvironmentApplied = true;
              return { ...result, runtimeEnvironmentApplied };
            } catch (err) {
              secondaryEnv.metadata.fallbackReason =
                err instanceof Error ? err.message : String(err);
              daemonLog.warn(
                'failed to apply secondary runtime env snapshot after daemon env reload; preserving previous runtime env',
                {
                  workspace,
                  error: secondaryEnv.metadata.fallbackReason,
                },
              );
              return { ...result, runtimeEnvironmentApplied };
            }
          }),
        reloadModelProvidersDaemonEnv: (workspace, assertGenerationOpen) =>
          reloadRuntimeOverlaySnapshotForModelProviders(
            workspace,
            secondaryTrusted,
            secondaryEnv,
            assertGenerationOpen,
          ),
        queryWorkspaceStatus: (method, idle) =>
          secondaryBridge.queryWorkspaceStatus(method, idle),
        invokeWorkspaceCommand: (method, params, invokeOpts) =>
          secondaryBridge.invokeWorkspaceCommand(method, params, invokeOpts),
        refreshExtensionsForAllSessions: (sessionIds) =>
          sessionIds === undefined
            ? secondaryBridge.refreshExtensionsForAllSessions()
            : secondaryBridge.refreshExtensionsForAllSessions(undefined, {
                sessionIds,
              }),
        publishWorkspaceEvent: (event) =>
          secondaryBridge.publishWorkspaceEvent(event),
      });
      const secondaryRuntime: WorkspaceRuntime = {
        workspaceId: secondaryWorkspaceHash,
        workspaceCwd: workspaceInput.cwd,
        sessionRuntimeBaseDir: secondaryEnv.sessionRuntimeBaseDir,
        ...(workspaceInput.displayName
          ? { displayName: workspaceInput.displayName }
          : {}),
        primary: false,
        trusted: secondaryTrusted,
        removable: workspaceInput.removable,
        registrationIds: workspaceInput.registrationIds,
        env: secondaryEnv.metadata,
        bridge: secondaryBridge,
        workspaceService: secondaryWorkspaceService,
        routeFileSystemFactory: secondaryBridgeFsFactory,
        clientMcpSenderRegistry: secondaryClientMcpSenderRegistry,
        generationGuard: secondaryGenerationGuard,
        trustMaterialization: JSON.stringify({
          trusted: secondaryTrusted,
          boundWorkspaces: [workspaceInput.cwd],
        }),
      };
      subSessionWorkspaces.register(
        secondaryRuntime,
        secondarySubSessionLauncher,
      );
      workspaceRuntimes.push(secondaryRuntime);
    }

    const workspaceRegistry: WorkspaceRegistry =
      runtime.createWorkspaceRegistry(workspaceRuntimes, {
        sessionOwnerIndex,
        scanUnindexedOwners: deps.bridge !== undefined,
      });
    workspaceRegistryForPersistence.current = workspaceRegistry;
    subSessionWorkspaces.register(
      workspaceRegistry.primary,
      subSessionLauncher,
    );
    const workspaceVoiceCoordinator = new WorkspaceVoiceCoordinator();

    core.registerDaemonGaugeCallbacks({
      sessionCount: () =>
        workspaceRegistry
          .listAll()
          .reduce((sum, item) => sum + item.bridge.sessionCount, 0),
      sseCount: () => runtime.getActiveSseCount(),
      heapUsed: () => process.memoryUsage().heapUsed,
    });

    // Start the metrics-ring sampler now that `bridge` exists: seal a bucket
    // every DAEMON_METRICS_SAMPLE_MS, reading memory / active sessions+prompts
    // and a window-scoped event-loop lag p99 (its own histogram, reset each
    // seal so the charted lag is per-interval, not the since-start average the
    // shared monitor reports). `unref()` so sampling never keeps the process
    // alive; torn down by `disposeDaemonEventLoopMonitor`.
    // Retire any prior sampler before building a new one so a runtime rebuild
    // (buildRuntime re-entry) can't leak the old interval + histogram —
    // symmetric with the `daemonEventLoopMonitor?.dispose()` above.
    //
    // 日本語
    // `bridge` が存在するようになったので、メトリクスリングのサンプラーを開始する: DAEMON_METRICS_SAMPLE_MS ごとに
    // バケットを確定し、メモリ / アクティブなセッション・プロンプト数と、ウィンドウ単位のイベントループ遅延 p99 を読む
    // （独自のヒストグラムを持ち、確定ごとにリセットするので、チャートの遅延は共有モニターが報告する起動時からの
    // 平均ではなく区間ごとの値になる）。`unref()` によりサンプリングがプロセスを生かし続けることはなく、
    // `disposeDaemonEventLoopMonitor` で破棄される。
    // 新しいサンプラーを作る前に以前のものを退役させ、ランタイムの再構築（buildRuntime の再入）で古いインターバルと
    // ヒストグラムがリークしないようにする — 上の `daemonEventLoopMonitor?.dispose()` と対称。
    daemonMetricsSampler?.dispose();
    const metricsLoopDelay = monitorEventLoopDelay({ resolution: 20 });
    metricsLoopDelay.enable();
    // Delta state for the cumulative counters. CPU% = delta CPU-µs over delta
    // wall-ms, normalized by core count (same formula as memoryPressureMonitor);
    // clamped to [0,100] to absorb non-monotonic cpuUsage on some VMs and
    // CPU-bursting. Rate-limit rejects are diffed against the prior total.
    //
    // 日本語
    // 累積カウンター用の差分状態。CPU% = CPU マイクロ秒の差分 ÷ 実時間ミリ秒の差分を、コア数で正規化したもの
    // （memoryPressureMonitor と同じ式）。一部の VM での cpuUsage の非単調性や CPU バーストを吸収するため
    // [0,100] に丸める。レート制限による拒否数は前回の合計との差分をとる。
    const cpuCoreCount = os.availableParallelism?.() ?? os.cpus().length ?? 1;
    let prevCpu = safeCpuUsage();
    let prevCpuAt = Date.now();
    // undefined until the first tick sets the baseline, so the first sealed
    // window reports 0 rejects instead of the entire since-start backlog as a
    // y-axis-flattening spike.
    //
    // 日本語
    // 最初のティックが基準値を設定するまでは undefined。最初に確定するウィンドウが、起動時からの蓄積全体を
    // y 軸を平坦にしてしまうスパイクとして報告するのではなく、拒否数 0 を報告するように。
    let prevRateRejected: number | undefined;
    const metricsSamplerTimer = setInterval(() => {
      const nowMs = Date.now();
      // Read the window lag BEFORE the try: a tick that throws is exactly when
      // the daemon is overloaded and lag is most diagnostic, so the catch path
      // must chart the real accumulated lag, not a misleading 0.
      //
      // 日本語
      // ウィンドウの遅延は try の「前」に読む: 例外を投げるティックはまさにデーモンが過負荷のときで、遅延が
      // 最も診断に役立つので、catch の経路でも誤解を招く 0 ではなく、実際に蓄積した遅延をチャートに出す必要がある。
      const eventLoopLagP99Ms = metricsLoopDelay.percentile(99) / 1_000_000;
      try {
        const mem = process.memoryUsage();
        // CPU%: computeCpuPercent returns 0 (and we leave the baseline
        // untouched) when cpuUsage() throws, so a transient failure can't turn
        // the next successful read's since-start total into one giant spike.
        //
        // 日本語
        // CPU%: cpuUsage() が例外を投げると computeCpuPercent は 0 を返し（基準値はそのまま）、一時的な失敗が
        // 次に成功した読み取りの起動時からの累計を 1 つの巨大なスパイクに変えることはない。
        const cpu = safeCpuUsage();
        const cpuPercent = computeCpuPercent(
          prevCpu,
          cpu,
          nowMs - prevCpuAt,
          cpuCoreCount,
        );
        if (cpu) {
          prevCpu = cpu;
          prevCpuAt = nowMs;
        }
        // Connections + rate limiter live on `app` (the createServeApp const
        // just below); read lazily — the first tick is ≥5s out, so the forward
        // reference is assigned by call time. Guard with `?.` (ACP HTTP and the
        // limiter are both toggleable).
        //
        // 日本語
        // 接続数とレートリミッターは `app`（すぐ下の createServeApp の const）にある。遅延して読む — 最初のティックは
        // 5 秒以上先なので、前方参照は呼び出し時までに代入されている。`?.` でガードする（ACP HTTP もリミッターも
        // 有効/無効を切り替えられる）。
        const acp = (
          app.locals?.['acpHandle'] as AcpHttpHandle | undefined
        )?.getSnapshot();
        const hits = getRateLimiter(app)?.getHitCounts();
        const rejectedTotal = hits
          ? hits.prompt + hits.mutation + hits.read
          : 0;
        const rateLimitRejected =
          prevRateRejected === undefined
            ? 0
            : Math.max(0, rejectedTotal - prevRateRejected);
        prevRateRejected = rejectedTotal;
        // ACP child resource: read this tick's cached snapshot synchronously
        // and kick an async refresh for the next tick, keeping the sampler
        // sync. Optional-chained: an injected bridge (RunQwenServeDeps.bridge)
        // built against the older contract may not implement these hooks.
        //
        // 日本語
        // ACP 子プロセスのリソース: このティックのキャッシュ済みスナップショットを同期的に読み、次のティック用に
        // 非同期の更新を起動して、サンプラーを同期のまま保つ。オプショナルチェーンにしているのは、古い契約に
        // 基づいて作られた注入ブリッジ（RunQwenServeDeps.bridge）がこれらのフックを実装していない可能性があるため。
        const primaryEntry = workspaceRegistry.primaryEntry;
        const primaryRuntimeBridge =
          primaryEntry.state === 'active'
            ? primaryEntry.current?.runtime.bridge
            : undefined;
        // The ring's `childRssBytes` gauge stays the PRIMARY workspace's
        // reading — its published meaning is "ACP child process RSS", which on
        // a paired Bridge is the sum of its engines' children. The aggregate
        // across every workspace is reported separately, under
        // `runtime.memory.children` in daemon status.
        //
        // 日本語
        // リングの `childRssBytes` ゲージは「プライマリ」ワークスペースの値のままにする — その公表された意味は
        // 「ACP 子プロセスの RSS」であり、ペアになったブリッジではそのエンジンの子プロセスの合計になる。
        // 全ワークスペースにわたる合計は、デーモン状態の `runtime.memory.children` に別途報告される。
        const child = primaryRuntimeBridge?.getChildResourceSnapshot?.();
        // Only poll the child's resources when someone is watching: the
        // staleness guard already drops the reading to 0 when idle, so gating
        // avoids a 5s RPC round-trip (pipe + child CPU) for a chart nobody has
        // open.
        //
        // 日本語
        // 誰かが見ているときだけ子プロセスのリソースをポーリングする: アイドル時は鮮度ガードが既に値を 0 にするので、
        // ゲートすることで、誰も開いていないチャートのための 5 秒ごとの RPC 往復（パイプ + 子プロセスの CPU）を避ける。
        if (runtime.getActiveSseCount() > 0 || (acp?.wsStreams ?? 0) > 0) {
          // Refresh EVERY managed workspace, not just the primary: the caches
          // this warms are what `runtime.memory.children` sums, and a child
          // nobody refreshed reads as unmeasured there. No `isChannelLive`
          // filter is needed — `refreshChildResource` already no-ops without a
          // live channel and is single-flight per child.
          //
          // 日本語
          // プライマリだけでなく、管理下の「すべての」ワークスペースを更新する: ここで温めるキャッシュは
          // `runtime.memory.children` が合計するもので、誰も更新しなかった子プロセスはそこで未計測として読まれる。
          // `isChannelLive` のフィルターは不要 — `refreshChildResource` は生きたチャネルが無ければ既に何もせず、
          // 子プロセスごとに同時に 1 つしか実行されない（single-flight）。
          for (const managed of workspaceRegistry.listManaged()) {
            // The shipped bridge's `refreshChildResource` never rejects: it
            // catches the RPC failure itself, keeps the last good cache, and
            // tees the reason to the serve debug log — which is why this
            // handler has never fired and why the fan-out cannot turn it into
            // 25 warnings a tick. It stays as a backstop rather than being
            // deleted, because the method is an optional interface member and
            // an `async` one, so any other implementation throwing before its
            // own try block would surface here as an unhandled rejection and
            // take the daemon down.
            //
            // Carrying the workspace matters for exactly that case: an
            // unattributable warning repeated across a 25-workspace fan-out is
            // the shape that is impossible to act on.
            //
            // 日本語
            // 同梱のブリッジの `refreshChildResource` は決して reject しない: RPC の失敗を自分で捕捉し、最後の正常な
            // キャッシュを保持し、理由を serve のデバッグログに書き出す — だからこのハンドラーは一度も発火したことがなく、
            // 一斉実行（fan-out）がティックごとに 25 件の警告に化けることもない。それでも削除せず最後の安全策として
            // 残しているのは、このメソッドが省略可能なインターフェースメンバーかつ `async` なので、他の実装が自身の
            // try ブロックより前で例外を投げると、ここで未処理の reject として表面化しデーモンを落としうるため。
            //
            // まさにそのケースでワークスペースを付けておくことが重要: 25 ワークスペースへの一斉実行で、どこのものか
            // 分からない警告が繰り返されても、対処しようがない。
            void managed.bridge.refreshChildResource?.().catch((err) => {
              daemonLog.warn('ACP child resource refresh failed', {
                workspaceId: managed.workspaceId,
                error: err instanceof Error ? err.message : String(err),
              });
            });
          }
        }
        metricsRing.sample(nowMs, {
          cpuPercent,
          rssBytes: mem.rss,
          heapUsedBytes: mem.heapUsed,
          activeSessions: workspaceRegistry
            .listAll()
            .reduce((sum, item) => sum + item.bridge.sessionCount, 0),
          activePrompts: workspaceRegistry
            .listAll()
            .reduce(
              (sum, item) => sum + (item.bridge.activePromptCount ?? 0),
              0,
            ),
          queuedPrompts: workspaceRegistry
            .listAll()
            .reduce(
              (sum, item) => sum + (item.bridge.pendingPromptTotal ?? 0),
              0,
            ),
          eventLoopLagP99Ms,
          sseConnections: runtime.getActiveSseCount(),
          wsConnections: acp?.wsStreams ?? 0,
          acpConnections: acp?.connectionCount ?? 0,
          rateLimitRejected,
          childCpuPercent: child?.cpuPercent ?? 0,
          childRssBytes: child?.rssBytes ?? 0,
        });
      } catch (err) {
        // A gauge getter threw (e.g. process.memoryUsage() in a restricted
        // container, or a bridge getter mid-teardown). Never let it surface as
        // an uncaughtException that takes down the daemon; seal a zeroed bucket
        // so the timeline stays contiguous rather than silently gapping.
        //
        // 日本語
        // ゲージのゲッターが例外を投げた（例: 制限付きコンテナでの process.memoryUsage()、あるいは破棄途中のブリッジの
        // ゲッター）。デーモンを落とす uncaughtException として表面化させてはならない。タイムラインが黙って欠けるのではなく
        // 連続するよう、値を 0 にしたバケットを確定する。
        daemonLog.warn(
          `metrics sampler tick failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        try {
          metricsRing.sample(nowMs, {
            cpuPercent: 0,
            rssBytes: 0,
            heapUsedBytes: 0,
            activeSessions: 0,
            activePrompts: 0,
            queuedPrompts: 0,
            eventLoopLagP99Ms,
            sseConnections: 0,
            wsConnections: 0,
            acpConnections: 0,
            rateLimitRejected: 0,
            childCpuPercent: 0,
            childRssBytes: 0,
          });
        } catch {
          // The ring is pure data; a throw here is unexpected, but never let
          // the fallback path crash the timer either.
          //
          // 日本語
          // リングは純粋なデータ構造なのでここでの例外は想定外だが、フォールバック経路でもタイマーを落とさせない。
        }
      } finally {
        // Reset the window histogram AFTER sampling (or after a failed tick) so
        // a thrown tick can't permanently discard event-loop lag — which would
        // otherwise leave the chart reading a healthy 0ms while the daemon was
        // actually stalling.
        //
        // 日本語
        // ウィンドウのヒストグラムはサンプリングの「後」（または失敗したティックの後）にリセットする。例外を投げた
        // ティックでイベントループ遅延が恒久的に捨てられないように — さもないと、デーモンが実際には詰まっていたのに
        // チャートは健全な 0ms を示し続けてしまう。
        metricsLoopDelay.reset();
      }
    }, DAEMON_METRICS_SAMPLE_MS);
    metricsSamplerTimer.unref();
    daemonMetricsSampler = {
      dispose(): void {
        clearInterval(metricsSamplerTimer);
        metricsLoopDelay.disable();
      },
    };

    // Same lifecycle as the metrics sampler above: retire any prior timer
    // before starting a new one (buildRuntime re-entry), unref'd inside.
    // Dynamic import on purpose: session-pr-refresh statically pulls the
    // SessionService chain (glob et al.), which the serve fast-path bundle
    // closure check forbids in this pre-listen root's static closure.
    //
    // 日本語
    // 上のメトリクスサンプラーと同じライフサイクル: 新しいタイマーを開始する前に以前のものを退役させる
    // （buildRuntime の再入）。unref は内部で行う。
    // 動的 import は意図的: session-pr-refresh は SessionService の依存チェーン（glob など）を静的に引き込み、
    // serve の fast-path バンドルの依存閉包チェックは、この listen 前のルートの静的閉包にそれを含めることを禁じている。
    sessionPrRefreshTimer?.dispose();
    const refreshGeneration = ++sessionPrRefreshGeneration;
    if (opts.profile !== 'hosted-harness') {
      void import('./server/session-pr-refresh.js')
        .then(async (mod) => {
          if (refreshGeneration !== sessionPrRefreshGeneration) return;
          // The module and the channel-config loader are async and loaded
          // once; the deps are rebuilt whenever the hosted channels change.
          // Building them only once would freeze the allowed set before the
          // channels commit at listen — this load usually wins that race — and
          // would never pick up a channel added later.
          //
          // 日本語
          // モジュールとチャネル設定ローダーは非同期で一度だけ読み込む。依存（deps）はホストするチャネルが変わるたびに
          // 作り直す。一度しか作らないと、listen 時にチャネルが確定する前に許可集合が固定されてしまい（この読み込みは
          // たいていその競争に勝つ）、後から追加されたチャネルを決して拾わなくなる。
          let prWatchDeps:
            | import('./server/pr-watch-deps.js').PrWatchDeps
            | undefined;
          let prWatchHostsSignature: string | undefined;
          let prWatchBuildResolved = false;
          let prWatchSources:
            | Omit<
                import('./server/pr-watch-deps.js').PrWatchDepsSources,
                'hostedGithubChannels' | 'subscription'
              >
            | undefined;
          let createPrWatchDeps:
            | typeof import('./server/pr-watch-deps.js').createPrWatchDeps
            | undefined;
          let readHostedGithubChannels:
            | (() => ReadonlyArray<
                import('./server/pr-watch-config.js').HostedGithubChannel
              >)
            | undefined;
          let resolvePrWatchSubscription:
            | typeof import('./server/pr-watch-config.js').resolvePrWatchSubscription
            | undefined;
          let prWatchChannelsSignature:
            | typeof import('./server/pr-watch-config.js').prWatchChannelsSignature
            | undefined;
          const resolvePrWatchDeps = () => {
            if (
              !createPrWatchDeps ||
              !prWatchSources ||
              !readHostedGithubChannels ||
              !resolvePrWatchSubscription ||
              !prWatchChannelsSignature
            ) {
              return undefined;
            }
            const channels = readHostedGithubChannels();
            // The whole alias input, not only its hosts: editing a channel's
            // PR Watch Events, its Bound Session Actions or its bound-delivery
            // switch while the daemon runs must rebuild the subscription, or
            // the read would be frozen at startup.
            //
            // 日本語
            // ホストだけでなく別名（alias）の入力全体: デーモン稼働中にチャネルの PR Watch Events、Bound Session
            // Actions、あるいは束縛配信のスイッチを編集したらサブスクリプションを作り直さなければならない。
            // さもないと読み取りが起動時の状態で固定されてしまう。
            const signature = prWatchChannelsSignature(channels);
            // One build shared by both getters: two builds would hand the
            // observation and the drain different lock registries. A cached
            // build with no events is a result too, so an unchanged channel
            // list is not parsed again every tick.
            //
            // 日本語
            // 両方のゲッターで 1 つのビルドを共有する: 2 回ビルドすると、観測とドレインに別々のロックレジストリを
            // 渡してしまう。イベントの無いキャッシュ済みビルドも 1 つの結果なので、変化の無いチャネル一覧を
            // ティックのたびに再パースすることはない。
            if (prWatchBuildResolved && signature === prWatchHostsSignature) {
              return prWatchDeps;
            }
            prWatchBuildResolved = true;
            prWatchHostsSignature = signature;
            // createPrWatchDeps returns undefined when the subscription has
            // no event; deps presence is the single gate both the tick and
            // the on-demand drain read, so an operator who configures nothing
            // gets no view, no watch file and no ownership claim.
            //
            // 日本語
            // createPrWatchDeps はサブスクリプションにイベントが無いと undefined を返す。deps の有無が、ティックと
            // オンデマンドのドレインの両方が読む唯一のゲートなので、何も設定しない運用者には、ビューも watch
            // ファイルも所有権の主張も生じない。
            const subscription = resolvePrWatchSubscription(
              sessionPrWatchConfig,
              channels,
              (message) => daemonLog.warn(message),
            );
            prWatchDeps = createPrWatchDeps({
              ...prWatchSources,
              subscription,
              hostedGithubChannels: () => channels,
              // Keep the registry across rebuilds: a channel committing
              // between the observation's and the drain's read must not hand
              // them different locks for the same files.
              //
              // 日本語
              // 再ビルドをまたいでレジストリを保持する: 観測の読み取りとドレインの読み取りの間にチャネルが確定しても、
              // 同じファイルに対して別々のロックを渡してはならない。
              ...(prWatchDeps ? { locks: prWatchDeps.watch.locks } : {}),
            });
            return prWatchDeps;
          };
          void (async () => {
            try {
              const [depsMod, webhookRuntime, settingsRuntime, configMod] =
                await Promise.all([
                  import('./server/pr-watch-deps.js'),
                  loadChannelWebhookConfigRuntime(),
                  loadSettingsRuntimeModules(),
                  import('./server/pr-watch-config.js'),
                ]);
              if (refreshGeneration !== sessionPrRefreshGeneration) return;
              createPrWatchDeps = depsMod.createPrWatchDeps;
              resolvePrWatchSubscription = configMod.resolvePrWatchSubscription;
              prWatchChannelsSignature = configMod.prWatchChannelsSignature;
              const resolveChannelWatchHost =
                depsMod.resolveGithubChannelWatchHost;
              prWatchSources = {
                workspaceRegistry,
                wakeDormant: sessionPrWatchConfig.wakeDormant,
                language: sessionPrWatchLanguage,
                archiveCoordinator: () =>
                  (
                    app.locals as {
                      sessionArchiveCoordinator?: SessionArchiveCoordinator;
                    }
                  ).sessionArchiveCoordinator,
                conversationRuntimeActivity: () =>
                  (
                    app.locals as {
                      conversationRuntimeActivity?: ConversationRuntimeActivityGate;
                    }
                  ).conversationRuntimeActivity,
                restore: async (input) => {
                  const admission = (
                    app.locals as {
                      requestedSessionIdAdmission?: RequestedSessionIdAdmission;
                    }
                  ).requestedSessionIdAdmission;
                  if (!admission) {
                    throw new Error('PR watch: no session-id admission');
                  }
                  const restoreMod = await import(
                    './server/session-restore.js'
                  );
                  return restoreMod.restoreSessionCore({
                    action: 'resume',
                    ...input,
                    requestedSessionIdAdmission: admission,
                    assertRuntimeGenerationOpen: () =>
                      input.runtime.generationGuard?.assertOpen(),
                    daemonLog,
                    materializeLiveConversationDirectory: (
                      app.locals as {
                        materializeLiveConversationDirectory?: (
                          sessionId: string,
                        ) => Promise<string>;
                      }
                    ).materializeLiveConversationDirectory,
                    historyPageSize: undefined,
                    liveReplayMode: undefined,
                    compactedReplayMode: undefined,
                    clientId: undefined,
                    approvalMode: undefined,
                    restoreSource: {},
                    isCancelled: () => false,
                  });
                },
                daemonLog,
                log: (message) => daemonLog.warn(message),
                // The same operator cap the routes pass to their admissions, so
                // a relayed prompt cannot outlive a route-admitted one.
                //
                // 日本語
                // ルートが自身の受け入れ（admission）に渡すのと同じ運用者設定の上限。中継されたプロンプトが
                // ルート経由で受け入れられたプロンプトより長生きしないように。
                ...(opts.promptDeadlineMs !== undefined
                  ? { promptDeadlineMs: opts.promptDeadlineMs }
                  : {}),
              };
              // Only the groups the channel grouping already attributed to a
              // trusted workspace, so an untrusted workspace's settings never
              // widen the allowed set or contribute to the alias.
              //
              // 日本語
              // チャネルのグループ化が既に信頼済みワークスペースに帰属させたグループだけ。信頼されていない
              // ワークスペースの settings が許可集合を広げたり、別名に寄与したりすることは決してない。
              readHostedGithubChannels = () => {
                const channels: Array<
                  import('./server/pr-watch-config.js').HostedGithubChannel
                > = [];
                const runtimes = workspaceRegistry.listAll();
                for (const group of channelWorkspaceGroups ?? []) {
                  const runtime = runtimes.find(
                    (candidate) =>
                      candidate.workspaceCwd === group.workspaceCwd,
                  );
                  if (!runtime) continue;
                  let merged: Record<string, unknown>;
                  try {
                    // loadChannelsConfig defaults its second argument to
                    // loadSettings(cwd), which loads that workspace's .env
                    // into process.env — daemon-wide. A GH_CONFIG_DIR there
                    // would redirect every gh read this daemon makes and so
                    // widen the watch's allowed hosts. Load settings the way
                    // the channel grouping does: no env injection, and no
                    // workspace settings for an untrusted workspace.
                    //
                    // 日本語
                    // loadChannelsConfig の第 2 引数の既定値は loadSettings(cwd) で、これはそのワークスペースの .env を
                    // process.env に読み込む — デーモン全体に影響する。そこに GH_CONFIG_DIR があると、このデーモンが行う
                    // すべての gh の読み取りがリダイレクトされ、watch の許可ホストが広がってしまう。チャネルのグループ化と
                    // 同じ方法で settings を読む: 環境変数の注入はせず、信頼されていないワークスペースの settings は読まない。
                    const settings = settingsRuntime.settings.loadSettings(
                      group.workspaceCwd,
                      {
                        skipLoadEnvironment: true,
                        skipWorkspaceSettings: !runtime.trusted,
                        workspaceTrusted: runtime.trusted,
                        // This runs on a background timer, so it must never
                        // rewrite the user's file: without this an invalid
                        // settings.json takes the corruption-recovery path and
                        // is moved aside. Every other read-only load in the
                        // daemon passes it too.
                        //
                        // 日本語
                        // これはバックグラウンドのタイマーで実行されるので、ユーザーのファイルを決して書き換えてはならない:
                        // これが無いと、不正な settings.json は破損回復の経路に入り、脇へ移動されてしまう。
                        // デーモン内の他の読み取り専用の読み込みもすべてこれを渡している。
                        preserveInvalidWorkspaceSettings: true,
                      },
                    );
                    merged = webhookRuntime.loadChannelsConfig(
                      group.workspaceCwd,
                      settings,
                    );
                  } catch {
                    continue;
                  }
                  // Only the channels this group actually hosts. The grouping
                  // keys the merged config by channel name, so the selection
                  // names are the same keys; without this every github entry
                  // in the workspace would widen the allowed set, including
                  // channels this daemon was never asked to host.
                  //
                  // 日本語
                  // このグループが実際にホストするチャネルだけ。グループ化はマージ済み設定をチャネル名をキーにしているので、
                  // 選択されている名前が同じキーになる。これが無いと、ワークスペース内のすべての github エントリが、
                  // このデーモンがホストを依頼されていないチャネルも含めて許可集合を広げてしまう。
                  const selected =
                    group.selection.mode === 'all'
                      ? undefined
                      : new Set(group.selection.names);
                  for (const [name, entry] of Object.entries(merged)) {
                    if (selected && !selected.has(name)) continue;
                    if (!entry || typeof entry !== 'object') continue;
                    const config = entry as Record<string, unknown>;
                    if (config['type'] !== 'github') continue;
                    const host = resolveChannelWatchHost(config['baseUrl']);
                    if (host === undefined) continue;
                    channels.push({
                      name,
                      host,
                      prWatchEvents: config['prWatchEvents'],
                      boundSessionActions: config['boundSessionActions'],
                      deliverToBoundSessions: config['deliverToBoundSessions'],
                    });
                  }
                }
                return channels;
              };
              // Resolve once here so the subscription is warm and the alias
              // is logged. The "configured but unobservable" warning cannot
              // run at this point: the timer handle is assigned after this
              // block, and the hosted channels commit even later, so the check
              // is deferred to the listen path below.
              //
              // 日本語
              // サブスクリプションを温め、別名をログに出すため、ここで一度解決する。「設定されているが観測できない」
              // 警告はこの時点では実行できない: タイマーのハンドルはこのブロックの後で代入され、ホストするチャネルは
              // さらに後で確定するので、そのチェックは下の listen の経路まで遅らせる。
              warnPrWatchWithoutTimer = () => {
                if (sessionPrRefreshTimer) {
                  // The timer observes; there is nothing to warn about.
                  // タイマーが観測しているので、警告すべきことは何も無い。
                  warnPrWatchWithoutTimer = undefined;
                  return;
                }
                let deps: ReturnType<typeof resolvePrWatchDeps>;
                try {
                  deps = resolvePrWatchDeps();
                } catch (error) {
                  daemonLog.warn(
                    `PR watch deps unavailable: ${
                      error instanceof Error ? error.message : String(error)
                    }`,
                  );
                  warnPrWatchWithoutTimer = undefined;
                  return;
                }
                if (!deps) {
                  // No subscription yet. The alias needs the worker's
                  // committed groups, which land after listen; keep the check
                  // armed for that callback instead of consuming it here.
                  //
                  // 日本語
                  // まだサブスクリプションが無い。別名にはワーカーの確定済みグループが必要で、それは listen 後に届く。
                  // ここで消費せず、そのコールバックのためにチェックを有効なまま残す。
                  if ((channelWorkspaceGroups?.length ?? 0) > 0) {
                    warnPrWatchWithoutTimer = undefined;
                  }
                  return;
                }
                warnPrWatchWithoutTimer = undefined;
                daemonLog.warn(
                  'PR watch: an effective subscription exists but the session PR refresh timer is not running (QWEN_SESSION_PR_REFRESH_MINUTES=0); no PR-state transition will be observed.',
                );
              };
              // The timer handle exists by now, and the channels may already
              // have committed before this import finished; run the one-shot
              // check for that ordering instead of waiting for a callback that
              // has already fired.
              //
              // 日本語
              // この時点でタイマーのハンドルは存在し、この import が終わる前にチャネルが既に確定しているかもしれない。
              // 既に発火したコールバックを待つのではなく、その順序のために 1 回限りのチェックをここで実行する。
              warnPrWatchWithoutTimer();
            } catch (error) {
              daemonLog.warn(
                `PR watch deps unavailable: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            }
          })();
          sessionPrRefreshTimer = mod.startSessionPrRefreshTimer({
            workspaceRegistry,
            // The coordinator lives on the serve app (createServeApp below),
            // which is built after this timer starts; read it per tick like
            // the metrics sampler reads `acpHandle`.
            //
            // 日本語
            // コーディネーターは serve アプリ（下の createServeApp）上にあり、それはこのタイマーの開始後に作られる。
            // メトリクスサンプラーが `acpHandle` を読むのと同様、ティックごとに読む。
            getArchiveCoordinator: () =>
              (
                app.locals as {
                  sessionArchiveCoordinator?: SessionArchiveCoordinator;
                }
              ).sessionArchiveCoordinator,
            getPrWatchDeps: () => resolvePrWatchDeps()?.watch,
            getPrDrainDeps: () => resolvePrWatchDeps()?.drain,
          });
          const handle = sessionPrRefreshTimer;
          stopPrWatchOnShutdown = handle ? () => handle.stopWatch() : undefined;
          // Design §2: a user's resume delivers the session's pending
          // transitions now instead of at the next tick. Read the timer at call
          // time so a re-entry that replaced it is honoured, and never await —
          // the watch's per-PR lock is not re-entrant.
          //
          // 日本語
          // 設計書 §2: ユーザーが再開（resume）したら、次のティックを待たずにセッションの保留中の遷移を今すぐ届ける。
          // 再入で置き換えられたタイマーが尊重されるよう呼び出し時にタイマーを読み、決して await しない —
          // watch の PR ごとのロックは再入可能ではない。
          (
            app.locals as {
              prWatchDrainNow?: (cwd: string, sessionId?: string) => void;
            }
          ).prWatchDrainNow = (workspaceCwd, sessionId) => {
            void sessionPrRefreshTimer
              ?.drainNow(workspaceCwd, sessionId)
              .catch((error: unknown) => {
                daemonLog.warn(
                  `PR watch resume drain failed: ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                );
              });
          };
        })
        .catch((error) => {
          // Degrade to "no PR-state sweep" instead of leaking an unhandled
          // rejection: the serve fast path installs no process-level
          // unhandledRejection handler before this runs, and Node's default
          // for one is to exit — a failed chunk load (e.g. an in-place
          // upgrade replacing dist/ under the running daemon) would take
          // down every runtime, session, and connection the daemon serves.
          //
          // 日本語
          // 未処理の reject を漏らすのではなく「PR 状態の掃引なし」に縮退する: serve の fast path は、これが実行される
          // 前にプロセスレベルの unhandledRejection ハンドラーを登録しておらず、Node の既定の挙動は終了である —
          // チャンクの読み込み失敗（例: 稼働中のデーモンの下で dist/ を置き換えるインプレースアップグレード）が、
          // デーモンが提供するすべてのランタイム・セッション・接続を落としてしまう。
          daemonLog.warn(
            `session-pr-refresh load failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
    }

    // Factory for dynamically creating workspace runtimes (POST /workspaces).
    // ワークスペースランタイムを動的に作成するためのファクトリー（POST /workspaces）。
    // 【補足】interface を関数内で宣言している（TypeScript では型宣言をブロックスコープに置ける）。
    interface WorkspaceRuntimeBuildOptions {
      readonly provenance?: WorkspaceRuntimeProvenance;
      readonly trusted?: boolean;
      readonly snapshot?: DaemonTrustPolicySnapshot;
      readonly decision?: DaemonWorkspaceTrustDecision;
      readonly generationGuard?: WorkspaceGenerationGuard;
      readonly primary?: boolean;
      readonly removable?: boolean;
      readonly displayName?: string;
      readonly registrationIds?: readonly string[];
      readonly boundWorkspaces?: readonly string[];
      readonly trustMaterialization?: string;
      readonly validationAttempt?: number;
    }
    // 【補足】POST /workspaces（動的なワークスペース登録）などから、新しいワークスペース用のランタイム
    // （ACP ブリッジ・ワークスペースサービス・設定スナップショット）を構築する。provenance は
    // そのワークスペースの由来（既存ディレクトリ / 管理スクラッチ / git クローン / ライブ会話など）を表す。
    const createDynamicWorkspaceRuntime = async (
      cwd: string,
      buildOptions?: WorkspaceRuntimeBuildOptions,
    ): Promise<import('./workspace-registry.js').WorkspaceRuntime> => {
      const provenance = buildOptions?.provenance ?? 'existing';
      // HTTP clients cannot choose provenance. This second boundary prevents a
      // future caller from granting managed trust to an arbitrary directory.
      //
      // 日本語
      // HTTP クライアントは provenance（由来）を選べない。この 2 つ目の境界は、将来の呼び出し元が任意の
      // ディレクトリに管理下（managed）のトラストを与えてしまうのを防ぐ。
      if (
        provenance === 'managed-scratch' &&
        (!managedScratchRoot ||
          !isManagedScratchChild(cwd, managedScratchRoot.canonicalRoot))
      ) {
        throw new Error(
          'Managed scratch runtime must use an accepted direct child directory',
        );
      }
      if (provenance === 'live-conversation') {
        await liveConversationWorkspace.assertExactRoot(cwd);
      }
      const workflowTrustAdmission: WorkflowTrustAdmission =
        buildOptions?.snapshot
          ? (workflowTrustAdmissions.get(buildOptions.snapshot) ?? {
              snapshot: buildOptions.snapshot,
              publication: -1,
            })
          : await readWorkflowTrustAdmission();
      const snapshot = workflowTrustAdmission.snapshot;
      const decision =
        buildOptions?.decision ??
        trustPolicy.evaluateDaemonWorkspaceTrust(snapshot, cwd);
      const trusted =
        provenance === 'managed-scratch' || provenance === 'live-conversation'
          ? true
          : (buildOptions?.trusted ?? decision.targetTrusted);
      assertExecutionSandboxSupported(
        readOperatorSandboxSettings(),
        'serve workspace runtimes',
      );
      let wsSettings: ReturnType<SettingsRuntime['loadSettings']> | undefined;
      try {
        wsSettings = settingsRuntime.settings.loadSettings(cwd, {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: !trusted,
          workspaceTrusted: trusted,
        });
      } catch (err) {
        if (err instanceof InvalidExecutionSandboxConfigError) throw err;
        // Match the startup secondary-workspace path: surface why full settings
        // couldn't be read instead of silently falling back to defaults.
        //
        // 日本語
        // 起動時のセカンダリワークスペースの経路に合わせる: 黙ってデフォルトにフォールバックするのではなく、
        // 完全な settings を読めなかった理由を表に出す。
        writeStderrLine(
          `qwen serve: could not read full settings for dynamic workspace ` +
            `${cwd} (${err instanceof Error ? err.message : String(err)}); ` +
            `falling back to defaults.`,
        );
      }
      assertExecutionSandboxSupported(
        wsSettings?.merged ?? {},
        'serve workspace runtimes',
      );
      const wsEnv = createRuntimeEnvMetadata(cwd, wsSettings, trusted);
      const wsCustomIgnoreFiles =
        wsSettings?.merged.context?.fileFiltering?.customIgnoreFiles;
      const wsContextFilename =
        extractContextFilename(wsSettings?.merged.context?.fileName) ??
        contextFilenameForInit ??
        'QWEN.md';
      const wsHash = core.hashDaemonWorkspace(cwd);
      const generationGuard =
        buildOptions?.generationGuard ??
        runtime.createWorkspaceGenerationGuard();
      const runtimeBoundWorkspaces = buildOptions?.boundWorkspaces ?? [cwd];
      const wsFsFactory = runtime.resolveBridgeFsFactory({
        boundWorkspaces: runtimeBoundWorkspaces,
        trusted,
        emit: deps.fsAuditEmit,
        pathLocks: sharedPathLocks,
        generationGuard,
        ...(wsCustomIgnoreFiles !== undefined
          ? { customIgnoreFiles: wsCustomIgnoreFiles }
          : {}),
      });
      const wsRouteFsFactory =
        buildOptions?.primary === true && runtimeBoundWorkspaces.length > 1
          ? runtime.resolveBridgeFsFactory({
              boundWorkspaces: [cwd],
              trusted,
              emit: deps.fsAuditEmit,
              pathLocks: sharedPathLocks,
              generationGuard,
              ...(wsCustomIgnoreFiles !== undefined
                ? { customIgnoreFiles: wsCustomIgnoreFiles }
                : {}),
            })
          : wsFsFactory;
      const wsChannelFactoryOptions: NonNullable<
        Parameters<typeof runtime.createSpawnChannelFactory>[0]
      > = {
        processRegistry,
        childHeapPolicy,
        reclaimIdleChild: async (signal) => {
          await idleReclaimerRef.current?.(wsHash, signal);
        },
        pipeLimits: runtime.daemonAcpNdJsonLimits,
        sourceEnv: wsEnv.effectiveEnv,
        onDiagnosticLine: diagnosticSink,
        pipeHooks: {
          onMessageSent: (bytes) => recordPipeMessage('outbound', bytes),
          onMessageReceived: (bytes) => recordPipeMessage('inbound', bytes),
          onMessageObserved: ({ direction, bytes, message }) =>
            observeLargePipeFrame({
              direction: daemonPipeDirection(direction),
              bytes,
              message,
            }),
          onQueueSaturated: warnAcpQueueSaturated,
        },
        ...(acpChildExtraArgs(opts)
          ? { extraArgs: acpChildExtraArgs(opts) }
          : {}),
      };
      const wsChannelFactory = runtime.createSpawnChannelFactory(
        wsChannelFactoryOptions,
      );
      const wsClientMcpRegistry = new ClientMcpSenderRegistry();
      // eslint-disable-next-line prefer-const
      let wsBridgeRef:
        | ReturnType<typeof runtime.createAcpSessionBridge>
        | undefined;
      const wsSubSessionLauncher = createSubSessionLauncher({
        getBridge: () => wsBridgeRef,
        getArchiveCoordinator: getSubSessionArchiveCoordinator,
        getWorktreeRoot: () =>
          loadOptionalWorkspaceWorktreeRoot(cwd, wsEnv.effectiveEnv, trusted),
        boundWorkspace: cwd,
        runtimeBaseDir: wsEnv.sessionRuntimeBaseDir,
        ...(provenance === 'live-conversation'
          ? {
              notifySentCompletion: true,
              getStandaloneSessionService: () =>
                (runtimeApp ?? runtimeAppForCleanup)?.locals?.[
                  'standaloneSessionService'
                ],
              isolatedWorkspace: {
                materializeDirectory: (sessionId: string) =>
                  liveConversationWorkspace.materializeConversationDirectory(
                    sessionId,
                  ),
                discardEmptyDirectory: (sessionId: string) =>
                  liveConversationWorkspace.discardEmptyConversationDirectory(
                    sessionId,
                  ),
              },
            }
          : {}),
        ...subSessionConcurrencyCapsFromSettings(
          wsSettings?.merged.serve ?? {},
        ),
        resolveWorkspace: subSessionWorkspaces.resolve,
        isTrusted: (bridge) => subSessionWorkspaces.isTrusted(cwd, bridge),
      });
      let wsBridge: ReturnType<typeof runtime.createAcpSessionBridge>;
      try {
        const wsAttachmentsRoots = sessionAttachmentsRoots(
          cwd,
          wsEnv.sessionRuntimeBaseDir,
        );
        wsBridge = runtime.createAcpSessionBridge({
          isWorkflowModeWriteAllowed: createRuntimeWorkflowOwnerCheck(
            cwd,
            () => wsBridgeRef,
            generationGuard,
          ),
          onWorkflowAncestorTrust: createRuntimeWorkflowAncestorTrustHandler(
            cwd,
            () => wsBridgeRef,
            generationGuard,
            workflowTrustAdmission,
          ),
          artifactSnapshotRuntimeBaseDir: wsEnv.sessionRuntimeBaseDir,
          resolveWorktreeRoot: () =>
            loadOptionalWorkspaceWorktreeRoot(cwd, wsEnv.effectiveEnv, trusted),
          sessionAttachmentsRoot: wsAttachmentsRoots.root,
          sessionAttachmentsFallbackRoot: wsAttachmentsRoots.fallback,
          clientMcpSender: wsClientMcpRegistry.lookup,
          onCreateSubSession: wsSubSessionLauncher.launch,
          onResolveSubSessionWorkspace: wsSubSessionLauncher.resolveDestination,
          onCreateCurrentSessionScheduledTask:
            createCurrentSessionScheduledTaskHandler(
              cwd,
              wsEnv.sessionRuntimeBaseDir,
              () => wsBridgeRef,
              () => generationGuard.assertOpen(),
            ),
          onChannelDelivery: createBoundChannelDeliveryHandler(
            cwd,
            () => channelWorkerManager,
            channelDeliveryAuthorizations,
            daemonLog,
            channelDeliveryDiagnosticRedaction,
          ),
          maxSessions: opts.maxSessions,
          ...(opts.restoreAskUserQuestion === true
            ? { restoreAskUserQuestion: true }
            : {}),
          freshSessionAdmission: totalSessionAdmission.admit,
          sessionLifecycle: (event) => {
            if (event.type === 'registered' && generationGuard.closed) return;
            sessionOwnerIndex.handleBridgeSessionLifecycle(event);
          },
          ...(opts.maxPendingPromptsPerSession !== undefined
            ? { maxPendingPromptsPerSession: opts.maxPendingPromptsPerSession }
            : {}),
          ...(opts.eventRingSize !== undefined
            ? { eventRingSize: opts.eventRingSize }
            : {}),
          eventRingMaxBytes,
          ...(opts.compactedReplayMaxBytes !== undefined
            ? { compactedReplayMaxBytes: opts.compactedReplayMaxBytes }
            : {}),
          ...(opts.maxJournalEvents !== undefined
            ? { maxJournalEvents: opts.maxJournalEvents }
            : {}),
          ...(opts.maxJournalBytes !== undefined
            ? { maxJournalBytes: opts.maxJournalBytes }
            : {}),
          ...(journalGrowthPoolBytes !== undefined
            ? {
                journalGrowthPoolBytes,
                journalGrowthSessionLimits,
                registerJournalGrowthSessionLimits,
              }
            : {}),
          ...(opts.channelIdleTimeoutMs !== undefined
            ? { channelIdleTimeoutMs: opts.channelIdleTimeoutMs }
            : {}),
          ...(opts.initializeTimeoutMs !== undefined
            ? { initializeTimeoutMs: opts.initializeTimeoutMs }
            : {}),
          sessionRestoreTimeoutMs,
          ...(opts.sessionReapIntervalMs !== undefined
            ? { sessionReapIntervalMs: opts.sessionReapIntervalMs }
            : {}),
          ...(opts.sessionIdleTimeoutMs !== undefined
            ? { sessionIdleTimeoutMs: opts.sessionIdleTimeoutMs }
            : {}),
          ...(opts.sessionPromptSettledCloseGraceMs !== undefined
            ? {
                sessionPromptSettledCloseGraceMs:
                  opts.sessionPromptSettledCloseGraceMs,
              }
            : {}),
          ...(opts.permissionResponseTimeoutMs !== undefined
            ? { permissionResponseTimeoutMs: opts.permissionResponseTimeoutMs }
            : {}),
          boundWorkspace: cwd,
          runtimeEpochSource: runtimeEpochSourceFor(cwd),
          acquireMcpAuthentication,
          // Live-conversation workspaces keep transcripts outside the
          // runtime storage layout, so no ledger sink is wired there.
          //
          // 日本語
          // ライブ会話のワークスペースはトランスクリプトをランタイムのストレージ配置の外に保持するので、
          // そこには台帳（ledger）のシンクを配線しない。
          ...(provenance === 'live-conversation'
            ? {}
            : {
                promptLedger: runtime.createPromptLedgerSink(
                  cwd,
                  wsEnv.sessionRuntimeBaseDir,
                ),
              }),
          sessionShellCommandEnabled,
          // Only the Conversations runtime's children carry the private
          // provenance marker; every other workspace keeps the shared
          // overrides' explicit removal.
          //
          // 日本語
          // プライベートな由来マーカーを持つのは Conversations ランタイムの子プロセスだけ。他のすべての
          // ワークスペースは、共有の上書きによる明示的な削除を保つ。
          childEnvOverrides:
            provenance === 'live-conversation'
              ? {
                  ...childEnvOverrides,
                  [PRIVATE_CONVERSATIONS_RUNTIME_ENV]:
                    PRIVATE_CONVERSATIONS_RUNTIME_ENABLE,
                }
              : childEnvOverrides,
          // The Conversations runtime hosts only daemon-owned standalone
          // conversations and the sessions they start, which stay on Legacy,
          // so it keeps a single factory.
          //
          // 日本語
          // Conversations ランタイムはデーモン所有の独立した会話と、それらが開始するセッション（Legacy のまま）しか
          // ホストしないので、単一のファクトリーのままにする。
          ...(opts.experimentalPairedEngines &&
          provenance !== 'live-conversation'
            ? {
                executionEngines: runtime.createPairedExecutionEngines({
                  legacy: wsChannelFactory,
                  managed: runtime.createManagedExecutionEngine({
                    legacy: wsChannelFactoryOptions,
                    host: {
                      workspaceCwd: cwd,
                      workspaceTrusted: trusted,
                      environment: wsEnv.effectiveEnv,
                      forwardedArgs: acpChildExtraArgs(opts) ?? [],
                      hasLiveMcpServers: () =>
                        wsBridgeRef?.hasRuntimeMcpServers() === true,
                    },
                  }),
                  runtimeBaseDir: wsEnv.sessionRuntimeBaseDir,
                  getWorktreeRoot: () =>
                    loadOptionalWorkspaceWorktreeRoot(
                      cwd,
                      wsEnv.effectiveEnv,
                      trusted,
                    ),
                }),
              }
            : { channelFactory: wsChannelFactory }),
          externalToolGuard: daemonToolGuardHandler,
          onDiagnosticLine: diagnosticSink,
          telemetry: createRuntimeBridgeTelemetry(wsHash),
          ...(permissionPolicy !== undefined ? { permissionPolicy } : {}),
          ...(permissionConsensusQuorum !== undefined
            ? {
                permissionConsensusQuorum,
              }
            : {}),
          permissionAudit: permissionAuditPublisher,
          statusProvider: runtime.createDaemonStatusProvider({
            env: wsEnv.effectiveEnv,
          }),
          delegateReadTextFileToClient: false,
          fileSystem: createBridgeFileSystemAdapter(wsFsFactory, {
            allowSameHostToolWritesOutsideWorkspace: true,
          }),
          persistApprovalMode: (workspace, mode) =>
            withSettingsLock(workspace, async () => {
              generationGuard.assertOpen();
              if (!trusted) {
                throw new Error(
                  'Cannot persist approval mode for an untrusted workspace.',
                );
              }
              const fresh = settingsRuntime.settings.loadSettings(workspace, {
                skipLoadEnvironment: true,
                workspaceTrusted: trusted,
              });
              generationGuard.assertOpen();
              fresh.setValue(
                WORKSPACE_SETTING_SCOPE,
                'tools.approvalMode',
                mode,
                () => generationGuard.assertOpen(),
              );
            }),
        });
      } catch (err) {
        wsSubSessionLauncher.stop();
        throw err;
      }
      wsBridgeRef = wsBridge;
      let wsService: ReturnType<typeof runtime.createDaemonWorkspaceService>;
      try {
        wsService = runtime.createDaemonWorkspaceService({
          boundWorkspace: cwd,
          isWorkspaceTrusted: () => trusted,
          assertGenerationOpen: () => generationGuard.assertOpen(),
          contextFilename: wsContextFilename,
          statusProvider: runtime.createDaemonStatusProvider({
            env: wsEnv.effectiveEnv,
          }),
          workspaceProvidersStatusProvider:
            runtime.createWorkspaceProvidersStatusProvider({
              env: wsEnv.effectiveEnv,
              workspaceTrusted: trusted,
            }),
          workspaceSkillsStatusProvider:
            runtime.createWorkspaceSkillsStatusProvider({
              workspaceTrusted: trusted,
            }),
          skillInstallEnv: wsEnv.effectiveEnv,
          voiceEnv: wsEnv.effectiveEnv,
          ...(buildOptions?.primary === true
            ? {}
            : { voiceSettingsScope: WORKSPACE_SETTING_SCOPE }),
          isChannelLive: () =>
            wsBridge.isWorkspaceControlLive?.() ?? wsBridge.isChannelLive(),
          preheatAcpChild: () => wsBridge.preheat(),
          persistDisabledTools: persistDisabledToolsFn,
          persistDisabledSkills: persistDisabledSkillsFn,
          persistDisabledSkillsBatch: persistDisabledSkillsBatchFn,
          persistSetting: persistSettingFn,
          persistSettings: persistSettingsFn,
          reloadDaemonEnv: (workspace, assertGenerationOpen) =>
            withSettingsLock(workspace, async () => {
              assertGenerationOpen?.();
              const fresh = settingsRuntime.settings.loadSettings(workspace, {
                skipLoadEnvironment: true,
                skipWorkspaceSettings: !trusted,
                workspaceTrusted: trusted,
              });
              assertGenerationOpen?.();
              // Mirror the startup secondary-workspace path: rebuild the runtime
              // env snapshot and update the metadata so `.env` changes actually
              // propagate to child processes spawned by this workspace's bridge.
              //
              // 日本語
              // 起動時のセカンダリワークスペースの経路と同じ: ランタイムの環境スナップショットを作り直してメタデータを
              // 更新し、`.env` の変更がこのワークスペースのブリッジが起動する子プロセスに実際に伝わるようにする。
              let runtimeEnvironmentApplied = false;
              let refreshedRuntimeEnv: ReturnType<
                EnvironmentRuntime['buildRuntimeEnvironment']
              >;
              try {
                refreshedRuntimeEnv =
                  settingsRuntime.environment.buildRuntimeEnvironment(
                    fresh.merged,
                    workspace,
                    daemonRuntimeBaseEnv,
                    trusted,
                  );
              } catch (err) {
                wsEnv.metadata.fallbackReason =
                  err instanceof Error ? err.message : String(err);
                daemonLog.warn(
                  'failed to rebuild dynamic runtime env snapshot before daemon env reload; preserving previous runtime env',
                  {
                    workspace,
                    error: wsEnv.metadata.fallbackReason,
                  },
                );
                return {
                  updatedKeys: [],
                  removedKeys: [],
                  runtimeEnvironmentApplied,
                };
              }
              logRuntimeEnvFileReadFailures(workspace, refreshedRuntimeEnv);
              if (refreshedRuntimeEnv.envFileReadFailed) {
                return {
                  updatedKeys: [],
                  removedKeys: [],
                  runtimeEnvironmentApplied: false,
                };
              }
              const result = settingsRuntime.settings.reloadEnvironment(
                fresh.merged,
                workspace,
                trusted,
                { failClosedOnEnvFileReadError: true },
              );
              if (result.envFileReadFailed) {
                return {
                  updatedKeys: [],
                  removedKeys: [],
                  runtimeEnvironmentApplied: false,
                };
              }
              try {
                wsEnv.replace(refreshedRuntimeEnv.effectiveEnv);
                wsEnv.metadata.workflowsEnabledBySettings =
                  fresh.merged.tools?.workflowsEnabled === true;
                wsEnv.metadata.envFileReadFailed =
                  refreshedRuntimeEnv.envFileReadFailed;
                wsEnv.metadata.envFileReadFailures.splice(
                  0,
                  wsEnv.metadata.envFileReadFailures.length,
                  ...refreshedRuntimeEnv.envFileReadFailures,
                );
                wsEnv.metadata.overlayKeys.splice(
                  0,
                  wsEnv.metadata.overlayKeys.length,
                  ...refreshedRuntimeEnv.overlayKeys,
                );
                wsEnv.metadata.envFilePaths.splice(
                  0,
                  wsEnv.metadata.envFilePaths.length,
                  ...refreshedRuntimeEnv.envFilePaths,
                );
                delete wsEnv.metadata.fallbackReason;
                runtimeEnvironmentApplied = true;
                return { ...result, runtimeEnvironmentApplied };
              } catch (err) {
                wsEnv.metadata.fallbackReason =
                  err instanceof Error ? err.message : String(err);
                daemonLog.warn(
                  'failed to apply dynamic runtime env snapshot after daemon env reload; preserving previous runtime env',
                  {
                    workspace,
                    error: wsEnv.metadata.fallbackReason,
                  },
                );
                return { ...result, runtimeEnvironmentApplied };
              }
            }),
          reloadModelProvidersDaemonEnv: (workspace, assertGenerationOpen) =>
            reloadRuntimeOverlaySnapshotForModelProviders(
              workspace,
              trusted,
              wsEnv,
              assertGenerationOpen,
            ),
          queryWorkspaceStatus: (method, idle) =>
            wsBridge.queryWorkspaceStatus(method, idle),
          invokeWorkspaceCommand: (method, params, invokeOpts) =>
            wsBridge.invokeWorkspaceCommand(method, params, invokeOpts),
          refreshExtensionsForAllSessions: (sessionIds) =>
            sessionIds === undefined
              ? wsBridge.refreshExtensionsForAllSessions()
              : wsBridge.refreshExtensionsForAllSessions(undefined, {
                  sessionIds,
                }),
          publishWorkspaceEvent: (event) => {
            if (
              buildOptions?.primary === true &&
              (event.type === 'settings_changed' ||
                event.type === 'settings_reloaded')
            ) {
              invalidatePrimaryServeFeaturesCache();
            }
            wsBridge.publishWorkspaceEvent(event);
          },
        });
      } catch (err) {
        wsSubSessionLauncher.stop();
        await wsBridge.shutdown().catch(() => {
          try {
            wsBridge.killAllSync();
          } catch {
            // Preserve the workspace-service construction error.
            // ワークスペースサービス構築時のエラーを保持する。
          }
        });
        throw err;
      }
      // Register shared-array cleanup only after the runtime is fully built, so
      // a throw during createDaemonWorkspaceService (or any later step) can't
      // leave an orphaned bridge/channel in the shutdown arrays.
      //
      // 日本語
      // 共有配列への後始末の登録は、ランタイムが完全に構築された後でのみ行う。createDaemonWorkspaceService
      // （あるいはその後のどのステップ）で例外が出ても、孤立したブリッジ/チャネルがシャットダウン用配列に残らないように。
      runtimeBridges.push(wsBridge);
      internalRuntimeBridgesForCleanup.push(wsBridge);
      subSessionStoppers.push(wsSubSessionLauncher.stop);
      const wsRuntime: WorkspaceRuntime = {
        workspaceId: wsHash,
        workspaceCwd: cwd,
        sessionRuntimeBaseDir: wsEnv.sessionRuntimeBaseDir,
        ...(buildOptions?.displayName !== undefined
          ? { displayName: buildOptions.displayName }
          : provenance === 'live-conversation'
            ? { displayName: 'Conversations' }
            : {}),
        primary: buildOptions?.primary ?? false,
        trusted,
        provenance,
        removable:
          buildOptions?.removable ?? provenance !== 'live-conversation',
        registrationIds: [...(buildOptions?.registrationIds ?? [])],
        env: wsEnv.metadata,
        bridge: wsBridge,
        workspaceService: wsService,
        routeFileSystemFactory: wsRouteFsFactory,
        clientMcpSenderRegistry: wsClientMcpRegistry,
        generationGuard,
        trustMaterialization:
          buildOptions?.trustMaterialization ??
          JSON.stringify({
            trusted,
            boundWorkspaces: [...runtimeBoundWorkspaces].sort(),
          }),
      };
      subSessionWorkspaces.register(wsRuntime, wsSubSessionLauncher);
      if (provenance === 'existing' && !buildOptions?.snapshot) {
        const latest = await trustPolicy.readDaemonTrustPolicySnapshot();
        if (latest.revision !== snapshot.revision) {
          generationGuard.close();
          wsSubSessionLauncher.stop();
          await wsBridge
            .shutdown({ reason: 'trust_reconfigured' })
            .catch(() => {
              try {
                wsBridge.killAllSync();
              } catch {
                // Continue removing the stale unpublished runtime.
                // 古い未公開のランタイムの削除を続ける。
              }
            });
          removeArrayValue(subSessionStoppers, wsSubSessionLauncher.stop);
          removeArrayValue(runtimeBridges, wsBridge);
          removeArrayValue(internalRuntimeBridgesForCleanup, wsBridge);
          if ((buildOptions?.validationAttempt ?? 0) >= 2) {
            throw new Error(
              'Workspace trust policy kept changing during runtime creation.',
            );
          }
          const { generationGuard: _staleGuard, ...retryOptions } =
            buildOptions ?? {};
          return createDynamicWorkspaceRuntime(cwd, {
            ...retryOptions,
            validationAttempt: (buildOptions?.validationAttempt ?? 0) + 1,
          });
        }
      }
      if (
        wsRuntime.primary &&
        wsRuntime.trusted &&
        opts.profile !== 'hosted-harness'
      ) {
        const recoveryWorktreeRoot =
          await loadRuntimeWorktreeRootSetting(wsRuntime);
        await recoverBranchWorktreePreparations({
          workspaceCwd: cwd,
          sessionService: await createBranchRecoverySessionService(
            wsRuntime,
            recoveryWorktreeRoot,
          ),
          worktreeRoot: recoveryWorktreeRoot,
          assertGenerationOpen: () => generationGuard.assertOpen(),
          isWorktreeOccupied: (worktreePath) =>
            bridgeHasLiveSessionWithin(wsBridge, cwd, worktreePath),
          warn: (message, fields) => daemonLog.warn(message, fields),
        }).catch((error: unknown) => {
          daemonLog.warn('branch worktree recovery sweep failed', {
            workspace: cwd,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
      return wsRuntime;
    };

    const serveAppForRuntimeLifecycle: {
      current: Application | undefined;
    } = { current: undefined };
    // 【補足】ワークスペースランタイムの追加/削除時に呼ばれるフック群（ワークスペースレジストリから呼ばれる）。
    // runtimeAdded ではスケジュールタスクの keepalive 開始、Webhook 設定の更新、そのワークスペースの
    // serve.channels の遅延復元などを行う。
    const workspaceRuntimeRemoval = {
      async runtimeAdded(runtimeAdded: WorkspaceRuntime): Promise<void> {
        const app =
          serveAppForRuntimeLifecycle.current ??
          runtimeApp ??
          runtimeAppForCleanup;
        const startScheduledTaskKeepaliveForWorkspace = app?.locals?.[
          'startScheduledTaskKeepaliveForWorkspace'
        ] as ((runtime: WorkspaceRuntime) => void) | undefined;
        startScheduledTaskKeepaliveForWorkspace?.(runtimeAdded);
        if (runtimeAdded.provenance === 'live-conversation') return;
        channelWebhookEnvByWorkspace.set(
          runtimeAdded.workspaceCwd,
          workspaceRuntimeEffectiveEnv(runtimeAdded, daemonRuntimeBaseEnv),
        );
        channelWebhookConfigVersion += 1;
        refreshChannelWebhookConfigs?.();
        // Nothing below waits on the channel-control lane. This hook runs under
        // the daemon-wide runtime-topology gate, and the lane can be occupied
        // for up to the channel startup budget by a worker that never becomes
        // ready — another workspace's, for all this registration knows. Waiting
        // there would hold every registration and trust reconcile behind it,
        // including workspaces that configure no channels at all. The lane
        // keeps these operations in order on its own.
        //
        // 日本語
        // 以下ではチャネル制御レーンを待たない。このフックはデーモン全体のランタイムトポロジーのゲートの下で実行され、
        // レーンは、決して準備完了にならないワーカー（この登録から見れば別のワークスペースのものかもしれない）によって
        // チャネル起動の予算時間いっぱいまで占有されうる。そこで待つと、チャネルを全く設定していないワークスペースも
        // 含めて、すべての登録とトラストの整合処理がその後ろで止まってしまう。レーンはこれらの操作の順序を自分で保つ。
        if (channelWorkerManager) {
          const manager = channelWorkerManager;
          const activatedCwd = runtimeAdded.workspaceCwd;
          const activatedTrusted = runtimeAdded.trusted;
          void (async () => {
            try {
              if (activatedTrusted) {
                await manager.restoreWorkspace(activatedCwd);
              }
              await manager.refreshWorkspaces();
            } catch (err) {
              daemonLog.error(
                'workspace channel worker startup error',
                err instanceof Error ? err : null,
              );
            } finally {
              writeChannelWorkerPidfile();
            }
          })();
        }
        // A workspace that registers after boot brings up its own
        // `serve.channels`, once. Activation fires again when a workspace is
        // removed and registered again, or when its trust is re-materialized,
        // and restoring there would undo an operator who stopped one of those
        // channels in between — which is the one thing #11452 asks this not to
        // do. An explicit `--channel` selection bounds what this daemon hosts
        // at boot, so it bounds this too, and the primary workspace is boot's
        // business rather than this path's.
        //
        // 日本語
        // 起動後に登録されたワークスペースは、自身の `serve.channels` を 1 回だけ起動する。ワークスペースが削除されて
        // 再登録されたときや、トラストが再実体化されたときにもアクティベーションは再び発火し、そこで復元すると、その間に
        // 運用者がそのチャネルの一部を停止した操作を取り消してしまう — それこそ #11452 がしないよう求めていること。
        // 明示的な `--channel` 指定はこのデーモンが起動時にホストするものの範囲を決めるので、これの範囲も決める。
        // そしてプライマリワークスペースはこの経路ではなく起動処理の担当である。
        const workspaceCwd = runtimeAdded.workspaceCwd;
        if (
          !runtimeAdded.trusted ||
          runtimeAdded.primary ||
          channelSelectionFromFlag ||
          lateRestoredWorkspaces.has(workspaceCwd) ||
          // A remote workspace's `serve.channels` is not this daemon's to
          // host, the same exclusion boot applies.
          //
          // 日本語
          // リモートワークスペースの `serve.channels` は、このデーモンがホストするものではない（起動時と同じ除外）。
          readSshWorkspace(workspaceCwd)
        ) {
          return;
        }
        if (channelHostingStoppedByOperator) {
          // Registering a workspace is not an instruction to turn hosting back
          // on after an operator stopped it; that waits for a
          // `PUT /workspace/channel`, or the next boot reading the settings.
          //
          // 日本語
          // ワークスペースの登録は、運用者が停止したホストを再び有効にする指示ではない。それは
          // `PUT /workspace/channel` か、settings を読む次回の起動を待つ。
          daemonLog.info(
            'skipping serve.channels for a workspace registered after boot: channel hosting was stopped',
            { workspaceCwd },
          );
          return;
        }
        if (channelHostingDeclinedByConflict) {
          // Skipped before the once-per-run mark below, like the operator
          // stop: a workspace refused while the boot decline stands must get
          // its restore back when an explicit commit clears the gate and it
          // registers again (#17479).
          //
          // 日本語
          // 運用者の停止と同様、下の「実行につき 1 回」の印を付ける前にスキップする: 起動時の辞退が有効な間に拒否された
          // ワークスペースは、明示的な確定がゲートを解除して再登録されたときに、復元の機会を取り戻せなければならない（#17479）。
          daemonLog.info(
            'skipping serve.channels for a workspace registered after boot: channel hosting was declined at boot',
            { workspaceCwd, reason: channelDeclineReason },
          );
          return;
        }
        if (channelWorkerManager?.state().selection?.mode === 'all') {
          // One flat selection cannot say "everything the primary workspace
          // has, plus these two"; `all` stays what it is.
          //
          // 日本語
          // 1 つのフラットな選択では「プライマリワークスペースが持つものすべてに加えてこの 2 つ」とは表現できない。
          // `all` はそのままにする。
          return;
        }
        const requested = startupChannelsForWorkspace(workspaceCwd);
        if (requested.length === 0) return;
        // Recorded before the hosted names are filtered out: a workspace whose
        // every name was already hosted has had its restore, and coming back
        // later must not bring up a name an operator stopped in between.
        //
        // 日本語
        // ホスト済みの名前を除外する前に記録する: すべての名前が既にホストされていたワークスペースも復元を
        // 済ませたことになり、後で戻ってきても、その間に運用者が停止した名前を起動してはならない。
        lateRestoredWorkspaces.add(workspaceCwd);
        // The names join the committed selection inside the channel-control
        // lane, which is what orders this restore behind every change queued
        // before it: the committed selection is read there, not here, because
        // an earlier restore may still be starting its workers and each commit
        // replaces the whole selection. The recorded stop is checked there too,
        // so a `DELETE` queued ahead of this restore binds it.
        //
        // 日本語
        // 名前はチャネル制御レーンの中で確定済みの選択に加わる。それによって、この復元はそれより前にキューに
        // 入ったすべての変更の後ろに並ぶ: 確定済みの選択はここではなくそこで読む。以前の復元がまだワーカーを起動中かも
        // しれず、各確定は選択全体を置き換えるからだ。記録された停止もそこで確認されるので、この復元より前に
        // キューに入った `DELETE` がこれを拘束する。
        daemonLog.info(
          'restoring serve.channels for a workspace registered after boot',
          { workspaceCwd, channels: requested },
        );
        void addChannelsToSelection(requested)
          .catch((err: unknown) => {
            // Redacted the way the boot restore's failures are: this message
            // can carry an adapter's own error text, and adapters hold tokens.
            //
            // 日本語
            // 起動時の復元の失敗と同様に秘匿化（redact）する: このメッセージはアダプター自身のエラーテキストを含みうり、
            // アダプターはトークンを保持している。
            daemonLog.error(
              `serve.channels for a workspace registered after boot were not restored: ${sanitizeLogText(
                redactLogCredentials(
                  err instanceof Error ? err.message : String(err),
                ),
                512,
              )}`,
              null,
              { workspaceCwd },
            );
            // Shutting down is not a restore failure to report.
            // シャットダウン中であることは、報告すべき復元失敗ではない。
            if (channelControlDraining) return;
            channelRestoreFailures.record(
              lateRestoreFailures(workspaceCwd, requested, err),
            );
          })
          .finally(() => {
            writeChannelWorkerPidfile();
          });
      },
      beginDrain(runtimeToDrain: WorkspaceRuntime): void {
        if (runtimeToDrain.primary) {
          if (bridgeRef === runtimeToDrain.bridge) bridgeRef = undefined;
          invalidatePrimaryServeFeaturesCache();
        }
        totalSessionAdmission.beginWorkspaceDrain(runtimeToDrain.workspaceCwd);
        if (runtimeToDrain.provenance !== 'live-conversation') {
          channelWorkerManager?.beginWorkspaceDrain(
            runtimeToDrain.workspaceCwd,
          );
        }
        workspaceVoiceCoordinator.beginWorkspaceDrain(runtimeToDrain);
        channelWebhookEnvByWorkspace.delete(runtimeToDrain.workspaceCwd);
        channelWebhookConfigVersion += 1;
        refreshChannelWebhookConfigs?.();
        const app =
          serveAppForRuntimeLifecycle.current ??
          runtimeApp ??
          runtimeAppForCleanup;
        const stopScheduledTaskKeepaliveForWorkspace = app?.locals?.[
          'stopScheduledTaskKeepaliveForWorkspace'
        ] as ((workspaceCwd: string) => Promise<void> | undefined) | undefined;
        try {
          stopScheduledTaskKeepaliveForWorkspace?.(runtimeToDrain.workspaceCwd);
        } catch (err) {
          daemonLog.error(
            'workspace scheduled-task drain error',
            err instanceof Error ? err : null,
          );
        }
      },
      cancelDrain(runtimeToDrain: WorkspaceRuntime): void {
        if (runtimeToDrain.primary && bridgeRef === undefined) {
          bridgeRef = runtimeToDrain.bridge;
          invalidatePrimaryServeFeaturesCache();
        }
        if (runtimeToDrain.provenance !== 'live-conversation') {
          channelWorkerManager?.cancelWorkspaceDrain(
            runtimeToDrain.workspaceCwd,
          );
        }
        totalSessionAdmission.cancelWorkspaceDrain(runtimeToDrain.workspaceCwd);
        workspaceVoiceCoordinator.cancelWorkspaceDrain(runtimeToDrain);
        if (runtimeToDrain.provenance !== 'live-conversation') {
          channelWebhookEnvByWorkspace.set(
            runtimeToDrain.workspaceCwd,
            workspaceRuntimeEffectiveEnv(runtimeToDrain, daemonRuntimeBaseEnv),
          );
          channelWebhookConfigVersion += 1;
          refreshChannelWebhookConfigs?.();
        }
        const app =
          serveAppForRuntimeLifecycle.current ??
          runtimeApp ??
          runtimeAppForCleanup;
        const startScheduledTaskKeepaliveForWorkspace = app?.locals?.[
          'startScheduledTaskKeepaliveForWorkspace'
        ] as ((runtime: WorkspaceRuntime) => void) | undefined;
        try {
          startScheduledTaskKeepaliveForWorkspace?.(runtimeToDrain);
        } catch (err) {
          daemonLog.error(
            'workspace scheduled-task drain rollback error',
            err instanceof Error ? err : null,
          );
        }
      },
      completeDrain(runtimeToDrain: WorkspaceRuntime): void {
        totalSessionAdmission.completeWorkspaceDrain(
          runtimeToDrain.workspaceCwd,
        );
        workspaceVoiceCoordinator.completeWorkspaceDrain(runtimeToDrain);
      },
      getActivity(runtimeToDrain: WorkspaceRuntime) {
        return {
          pendingSessionStarts: totalSessionAdmission.snapshotForWorkspace(
            runtimeToDrain.workspaceCwd,
          ).inFlight,
          channelWorkers:
            runtimeToDrain.provenance === 'live-conversation'
              ? 0
              : (channelWorkerManager?.workspaceActivity(
                  runtimeToDrain.workspaceCwd,
                ) ?? 0),
          voiceSessions:
            workspaceVoiceCoordinator.getWorkspaceActivity(runtimeToDrain),
        };
      },
      disposeRuntime(
        runtimeToDrain: WorkspaceRuntime,
        reason:
          | 'daemon_shutdown'
          | 'workspace_removed'
          | 'trust_reconfigured' = 'workspace_removed',
      ): Promise<void> {
        const existing = runtimeCleanupPromises.get(runtimeToDrain);
        if (existing) return existing;
        const cleanup = (async () => {
          runtime
            .getWorkspaceRuntimeCoordinatorIfSupported(runtimeToDrain)
            ?.dispose();
          const containmentErrors: Error[] = [];
          try {
            await workspaceVoiceCoordinator.disposeRuntime(
              runtimeToDrain,
              reason,
            );
          } catch (err) {
            daemonLog.error(
              'workspace voice cleanup error',
              err instanceof Error ? err : null,
            );
          }
          if (
            reason === 'trust_reconfigured' &&
            workspaceVoiceCoordinator.getWorkspaceActivity(runtimeToDrain) > 0
          ) {
            containmentErrors.push(
              new Error('Workspace voice sessions are still active.'),
            );
          }
          const stopSubSessions =
            subSessionWorkspaces.getLauncher(runtimeToDrain)?.stop;
          try {
            stopSubSessions?.(
              reason === 'daemon_shutdown' ? undefined : 'workspace_stopped',
            );
          } catch {
            // Continue to bridge teardown.
            // ブリッジの後始末へ続ける。
          }
          if (
            reason !== 'daemon_shutdown' &&
            channelWorkerManager &&
            runtimeToDrain.provenance !== 'live-conversation'
          ) {
            await channelWorkerManager
              .removeWorkspace(runtimeToDrain.workspaceCwd, {
                permanent: reason === 'workspace_removed',
              })
              .catch((err) => {
                daemonLog.error(
                  'workspace channel worker cleanup error',
                  err instanceof Error ? err : null,
                );
              });
            try {
              await channelWorkerManager.refreshWorkspaces();
            } catch (err) {
              channelWorkspaceGroups = (channelWorkspaceGroups ?? []).filter(
                (group) => group.workspaceCwd !== runtimeToDrain.workspaceCwd,
              );
              channelWebhookConfigVersion += 1;
              refreshChannelWebhookConfigs?.();
              daemonLog.error(
                'workspace channel worker topology refresh error',
                err instanceof Error ? err : null,
              );
            }
            writeChannelWorkerPidfile();
            if (
              reason === 'trust_reconfigured' &&
              channelWorkerManager.workspaceActivity(
                runtimeToDrain.workspaceCwd,
              ) > 0
            ) {
              containmentErrors.push(
                new Error('Workspace channel workers are still active.'),
              );
            }
          }
          if (reason !== 'daemon_shutdown') {
            const app =
              serveAppForRuntimeLifecycle.current ??
              runtimeApp ??
              runtimeAppForCleanup;
            const stopWorkspaceGitStateForWorkspace = app?.locals?.[
              'stopWorkspaceGitStateForWorkspace'
            ] as
              | ((workspaceCwd: string) => Promise<void> | undefined)
              | undefined;
            const stopScheduledTaskKeepaliveForWorkspace = app?.locals?.[
              'stopScheduledTaskKeepaliveForWorkspace'
            ] as
              | ((workspaceCwd: string) => Promise<void> | undefined)
              | undefined;
            const releaseWebTerminalsForWorkspace = app?.locals?.[
              'releaseWebTerminalsForWorkspace'
            ] as
              | ((workspaceCwd: string) => Promise<void> | undefined)
              | undefined;
            try {
              stopWorkspaceGitStateForWorkspace?.(runtimeToDrain.workspaceCwd);
            } catch (err) {
              daemonLog.error(
                'workspace git-state cleanup error',
                err instanceof Error ? err : null,
              );
            }
            try {
              await stopScheduledTaskKeepaliveForWorkspace?.(
                runtimeToDrain.workspaceCwd,
              );
            } catch (err) {
              daemonLog.error(
                'workspace scheduled-task cleanup error',
                err instanceof Error ? err : null,
              );
            }
            try {
              releaseWebTerminalsForWorkspace?.(runtimeToDrain.workspaceCwd);
            } catch (err) {
              daemonLog.error(
                'workspace web-terminal cleanup error',
                err instanceof Error ? err : null,
              );
            }
          }
          let bridgeStopped = false;
          try {
            if (!shutdownBridges.has(runtimeToDrain.bridge)) {
              try {
                await runtimeToDrain.bridge.shutdown({ reason });
              } catch (shutdownError) {
                try {
                  runtimeToDrain.bridge.killAllSync();
                  daemonLog.warn(
                    'workspace bridge required forceful shutdown',
                    {
                      workspace: runtimeToDrain.workspaceCwd,
                      reason,
                      error:
                        shutdownError instanceof Error
                          ? shutdownError.message
                          : String(shutdownError),
                    },
                  );
                } catch (killError) {
                  throw new AggregateError(
                    [shutdownError, killError],
                    'Workspace bridge shutdown could not be confirmed.',
                  );
                }
              }
            }
            bridgeStopped = true;
          } finally {
            if (bridgeStopped) {
              if (stopSubSessions) {
                removeArrayValue(subSessionStoppers, stopSubSessions);
              }
              removeArrayValue(runtimeBridges, runtimeToDrain.bridge);
              removeArrayValue(
                internalRuntimeBridgesForCleanup,
                runtimeToDrain.bridge,
              );
              shutdownBridges.add(runtimeToDrain.bridge);
            }
          }
          if (containmentErrors.length > 0) {
            throw new AggregateError(
              containmentErrors,
              'Workspace runtime containment could not be confirmed.',
            );
          }
        })();
        runtimeCleanupPromises.set(runtimeToDrain, cleanup);
        void cleanup.catch(() => {
          if (runtimeCleanupPromises.get(runtimeToDrain) === cleanup) {
            runtimeCleanupPromises.delete(runtimeToDrain);
          }
        });
        return cleanup;
      },
    };

    const channelManagementServices = new WeakMap<
      WorkspaceRuntime,
      Promise<ChannelManagementService>
    >();
    const channelManagementService = (
      targetRuntime: WorkspaceRuntime,
    ): Promise<ChannelManagementService> => {
      const existing = channelManagementServices.get(targetRuntime);
      if (existing) return existing;
      const pending = (async () => {
        if (!ensureChannelWorkerManager) {
          throw Object.assign(
            new Error('Channel worker manager is unavailable.'),
            { code: 'channel_worker_unavailable' },
          );
        }
        const [
          { createChannelManagementService },
          { WorkspaceChannelSettingsStore },
        ] = await Promise.all([
          import('./channel-management-service.js'),
          import('./channel-settings-store.js'),
        ]);
        const manager = await ensureChannelWorkerManager();
        const workerRuntime = await ensureChannelRuntime();
        const settingsRuntime = await loadSettingsRuntimeModules();
        return createChannelManagementService({
          workspaceCwd: targetRuntime.workspaceCwd,
          store: new WorkspaceChannelSettingsStore(targetRuntime.workspaceCwd),
          manager,
          loadChannelsConfig: (cwd) =>
            workerRuntime.loadChannelsConfig(
              cwd,
              settingsRuntime.settings.loadSettings(cwd, {
                skipLoadEnvironment: true,
                skipWorkspaceSettings: !targetRuntime.trusted,
                workspaceTrusted: targetRuntime.trusted,
              }),
            ),
          restoreFailures: channelRestoreFailures,
        });
      })();
      channelManagementServices.set(targetRuntime, pending);
      void pending.catch(() => {
        if (channelManagementServices.get(targetRuntime) === pending) {
          channelManagementServices.delete(targetRuntime);
        }
      });
      return pending;
    };

    // 【補足】動的に作ったワークスペースランタイムを公開する前に、最新のトラストポリシーと照合する。
    // 構築中にトラスト判定が変わっていたら、そのランタイムを破棄して作り直す（最大 3 回試行し、収束しなければ例外）。
    const validateWorkspaceRuntimeForPublication = async (
      runtimeForPublication: WorkspaceRuntime,
    ): Promise<WorkspaceRuntime> => {
      let candidate = runtimeForPublication;
      for (let attempt = 0; attempt < 3; attempt++) {
        const snapshot = await trustPolicy.readDaemonTrustPolicySnapshot();
        const decision = trustPolicy.evaluateDaemonWorkspaceTrust(
          snapshot,
          candidate.workspaceCwd,
        );
        const materialization = JSON.stringify({
          trusted: decision.targetTrusted,
          boundWorkspaces: [candidate.workspaceCwd],
        });
        if (candidate.trustMaterialization === materialization) {
          return candidate;
        }

        candidate.generationGuard?.close();
        await workspaceRuntimeRemoval.disposeRuntime(
          candidate,
          'trust_reconfigured',
        );
        if (attempt === 2) {
          throw new Error(
            'Workspace trust policy kept changing before runtime publication.',
          );
        }
        candidate = await createDynamicWorkspaceRuntime(
          runtimeForPublication.workspaceCwd,
          {
            primary: runtimeForPublication.primary,
            removable: runtimeForPublication.removable,
            displayName: runtimeForPublication.displayName,
            registrationIds: runtimeForPublication.registrationIds,
          },
        );
      }
      throw new Error('Workspace runtime publication validation failed.');
    };

    const app = runtime.createServeApp(opts, () => actualPort, {
      managedLocalWeb: deps.managedLocalWeb,
      restartForUpdate,
      maxChannelControlWorkspaces: MAX_CHANNEL_CONTROL_WORKSPACES,
      serveAppLifecycle,
      liveDiscoveryStableBaseDir,
      workspaceRegistry,
      getSessionBridges: () => runtimeBridges,
      createWorkspaceRuntime: createDynamicWorkspaceRuntime,
      ...(workspaceTrustHotReloadAvailable
        ? {
            validateWorkspaceRuntimeForPublication,
            runWorkspaceTrustOperation,
            getWorkspaceTrustPolicySnapshot: () => latestTrustPolicySnapshot,
          }
        : {}),
      managedScratchRoot,
      liveConversationWorkspace,
      readLiveConversationScheduledTasks,
      workspaceRegistrationStore,
      workspaceRuntimeRemoval,
      workspaceTrustHotReloadAvailable,
      voiceCoordinator: workspaceVoiceCoordinator,
      bridge,
      webShellDir,
      boundWorkspace,
      qwenCodeVersion: resolvedCliVersion,
      startup,
      // The real long-running daemon keeps scheduled-task sessions resident
      // (keepalive) and reloads them on boot (rehydration). Off by default so
      // direct createServeApp embeds/tests don't spawn sessions.
      //
      // 日本語
      // 実際に長時間動くデーモンは、スケジュールタスクのセッションを常駐させ（keepalive）、起動時に再読込する
      // （rehydration）。createServeApp を直接組み込む利用やテストがセッションを起動しないよう、既定では無効。
      manageScheduledTaskSessions: opts.profile !== 'hosted-harness',
      currentSessionSchedulingAvailable: deps.bridge === undefined,
      fsFactory: routeFsFactory,
      primaryWorkspaceTrusted: trustedWorkspace,
      primaryRuntimeEnv,
      daemonEnv: daemonRuntimeBaseEnv,
      modelSelectionBaseEnv: getEnvironmentBeforeLoad() ?? daemonRuntimeBaseEnv,
      runtimePlatform: deps.runtimePlatform,
      daemonLog,
      getChannelWorkerSnapshot,
      getChannelWorkerSnapshots,
      getChannelRestoreFailures: () => channelRestoreFailures.list(),
      getChannelWorkerControl,
      isChannelControlDraining: () => channelControlDraining,
      isChannelControlInitializing: () =>
        channelWorkerManagerStarting !== undefined,
      setChannelWorkerSelection,
      stopChannelWorker,
      getChannelWebhookConfigSources,
      getChannelWebhookConfigVersion: () => channelWebhookConfigVersion,
      registerChannelWebhookConfigRefresh: (refresh) => {
        refreshChannelWebhookConfigs = refresh;
      },
      enqueueChannelWebhookTask: async (task) => {
        if (!channelWorkerManager) {
          throw new ChannelWebhookEnqueueError(
            'channel_worker_unavailable',
            'Channel worker is not running.',
          );
        }
        return channelWorkerManager.enqueueWebhookTask(task);
      },
      deliverChannelMessage: async (workspaceCwd, request) => {
        if (!channelWorkerManager) {
          throw new ChannelDeliveryError(
            'channel_worker_unavailable',
            'Channel worker is not running.',
          );
        }
        return channelWorkerManager.deliverChannelMessage(
          workspaceCwd,
          request,
        );
      },
      channelDeliveryAuthorizations,
      reloadChannelWorker,
      channelManagementService,
      getPerfSnapshot: () => ({
        eventLoop: currentDaemonEventLoopMonitor.snapshot(),
        promptQueueWait: {
          count: promptQueueWaitStats.count,
          meanMs:
            promptQueueWaitStats.count === 0
              ? 0
              : promptQueueWaitStats.totalMs / promptQueueWaitStats.count,
          maxMs: promptQueueWaitStats.maxMs,
          lastMs: promptQueueWaitStats.lastMs,
        },
        pipe: {
          inbound: { ...pipeStats.inbound },
          outbound: { ...pipeStats.outbound },
        },
      }),
      getMetricsSeries: () => metricsRing.snapshot(),
      getTotalSessionAdmissionSnapshot: totalSessionAdmission.snapshot,
      getLoadAdmissionSnapshot: () =>
        loadAdmissionMonitor?.snapshot() ??
        runtime.DISABLED_LOAD_ADMISSION_SNAPSHOT,
      getChildHeapPolicySnapshot: () => managedChildHeapPolicy?.snapshot(),
      ...(childHeapPolicy
        ? {
            managedChildProcesses: {
              registry: processRegistry,
              policy: childHeapPolicy,
              ownsBridge: (candidate: AcpSessionBridge) =>
                runtimeBridges.includes(candidate),
            },
          }
        : {}),
      recordDaemonRequest: (durationMs, statusCode) =>
        metricsRing.recordRequest(durationMs, statusCode),
      workspace: workspaceService,
      // Reverse tool channel (#5626): the SAME registry wired into `bridge` above,
      // so the WS provider and the child-answering bridge share one sender map.
      //
      // 日本語
      // 逆方向ツールチャネル（#5626）: 上で `bridge` に配線したのと「同じ」レジストリなので、WS プロバイダーと
      // 子プロセスに応答するブリッジが 1 つの送信者マップを共有する。
      clientMcpSenderRegistry,
      persistDisabledTools: persistDisabledToolsFn,
      persistDisabledSkills: persistDisabledSkillsFn,
      persistDisabledSkillsBatch: persistDisabledSkillsBatchFn,
      persistUserSkillsActivation: persistUserSkillsActivationFn,
      persistSetting: persistSettingFn,
      persistSettings: persistSettingsFn,
      sessionArtifactsPersistenceAvailable:
        sessionArtifactsPersistenceAvailableFromSettings(
          runtimeBootSettings?.merged,
        ),
      updateModelContextWindow: (workspace, key, size, assertGenerationOpen) =>
        withSettingsLock(workspace, async () => {
          assertGenerationOpen();
          const { updateModelContextWindow } = await import(
            './model-configuration.js'
          );
          return updateModelContextWindow(
            loadSettingsForPersistence(workspace),
            key,
            size,
            assertGenerationOpen,
          );
        }),
      installAuthProvider: (req, assertGenerationOpen) =>
        withSettingsLock(
          boundWorkspace,
          async (): Promise<ServeAuthProviderInstallResult> => {
            assertGenerationOpen?.();
            const provider = core.findProviderById(req.providerId);
            if (!provider) {
              throw new Error(`Unsupported auth provider: ${req.providerId}`);
            }
            const inputs = buildProviderSetupInputs(req, provider, {
              getDefaultModelIds: core.getDefaultModelIds,
              resolveBaseUrl: core.resolveBaseUrl,
            });
            const fresh = loadSettingsForPersistence(boundWorkspace);
            const plan = core.buildInstallPlan(
              provider,
              inputs,
              core.getModelsForProviderProtocol(
                fresh.merged.modelProviders,
                inputs.protocol ?? provider.protocol,
                fresh.merged.providerProtocol,
              ),
              {
                authType: fresh.merged.security?.auth?.selectedType,
                id: fresh.merged.model?.name,
                baseUrl: fresh.merged.model?.baseUrl,
              },
            );
            const adapter =
              settingsRuntime.loadedSettingsAdapter.createLoadedSettingsAdapter(
                fresh,
              );
            const { getAuthTypeFromEnv } = await import(
              '../utils/modelConfigUtils.js'
            );
            const hasConversationAuth =
              adapter.getValue('security.auth.selectedType') ||
              getAuthTypeFromEnv(primaryRuntimeEnv.effectiveEnv);
            await core.applyProviderInstallPlan(plan, {
              settings: adapter,
              doRefreshAuth: false,
            });
            assertGenerationOpen?.();
            core.emitDaemonLog('Auth provider installed.', {
              'qwen-code.daemon.auth.provider_id': provider.id,
              'qwen-code.daemon.auth.auth_type': plan.authType,
            });
            const effectiveModelId =
              (adapter.getValue('model.name') as string | undefined) ??
              plan.modelSelection?.modelId;
            const effectiveBaseUrl =
              (adapter.getValue('model.baseUrl') as string | undefined) ??
              plan.modelSelection?.baseUrl ??
              inputs.baseUrl;
            return {
              v: 1,
              providerId: provider.id,
              providerLabel: provider.label,
              authType: plan.authType,
              ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
              ...(effectiveBaseUrl ? { baseUrl: effectiveBaseUrl } : {}),
              message: !plan.modelSelection
                ? hasConversationAuth
                  ? 'Service models saved.'
                  : 'Service models saved. Configure a conversation model to start chatting.'
                : `Successfully configured ${provider.label}. Use /model to switch models.`,
            };
          },
        ),
    });
    idleReclaimerRef.current = app.locals['reclaimIdleAcp'] as
      | IdleAcpReclaimer
      | undefined;
    serveAppForRuntimeLifecycle.current = app;
    invalidatePrimaryServeFeaturesCache =
      (
        app.locals as {
          invalidateServeFeaturesCache?: () => void;
        }
      ).invalidateServeFeaturesCache ?? invalidatePrimaryServeFeaturesCache;
    // Park the sub-session launcher's stop on app.locals so the close handler
    // can flip it off before tearing down the bridge it spawns into (symmetric
    // with stopScheduledTaskKeepalive). Defensive: a launch during drain would
    // otherwise just fail its spawnOrAttach against the shutting-down bridge.
    //
    // 日本語
    // サブセッションランチャーの停止関数を app.locals に置き、close ハンドラーが、ランチャーの起動先となる
    // ブリッジを取り外す前にそれを無効化できるようにする（stopScheduledTaskKeepalive と対称）。防御的な措置:
    // そうしなくても、ドレイン中の起動はシャットダウン中のブリッジに対する spawnOrAttach で失敗するだけ。
    (
      app.locals as { subSessionStoppers?: Array<() => void> }
    ).subSessionStoppers = subSessionStoppers;
    // `POST /session/:id/sub-sessions` runs a person's send on the launcher of
    // the caller's workspace.
    //
    // 日本語
    // `POST /session/:id/sub-sessions` は、人による送信を呼び出し元のワークスペースのランチャーで実行する。
    (
      app.locals as {
        subSessionLauncherFor?: typeof subSessionWorkspaces.getLauncher;
      }
    ).subSessionLauncherFor = subSessionWorkspaces.getLauncher;
    subSessionStoppers.push(subSessionLauncher.stop);
    if (workspaceTrustHotReloadAvailable) {
      const [
        { createWorkspaceTrustReconciler },
        { createDaemonTrustPolicyMonitor },
      ] = await Promise.all([
        import('./workspace-trust-reconciler.js'),
        import('../config/daemon-trust-policy-monitor.js'),
      ]);
      const materializationFor = (
        entry: import('./workspace-registry.js').WorkspaceEntry,
        snapshot: DaemonTrustPolicySnapshot,
        decision: DaemonWorkspaceTrustDecision,
      ): { key: string; boundWorkspaces: readonly string[] } => {
        const boundWorkspaces =
          entry.primary && decision.targetTrusted
            ? runtime.resolveBoundWorkspacesFromIdeEnv(
                entry.workspaceCwd,
                undefined,
                (workspace: string, index: number) =>
                  index === 0 ||
                  trustPolicy.evaluateDaemonWorkspaceTrust(snapshot, workspace)
                    .targetTrusted,
              )
            : [entry.workspaceCwd];
        return {
          key: JSON.stringify({
            trusted: decision.targetTrusted,
            boundWorkspaces: [...boundWorkspaces].sort(),
          }),
          boundWorkspaces,
        };
      };
      const acpHandle = () =>
        app.locals?.['acpHandle'] as AcpHttpHandle | undefined;
      const trustReconciler = createWorkspaceTrustReconciler({
        registry: workspaceRegistry,
        readLatestSnapshot: async () =>
          (await readWorkflowTrustAdmission()).snapshot,
        materializationKey: ({ entry, snapshot, decision }) =>
          materializationFor(entry, snapshot, decision).key,
        isTrustDecrease: ({
          runtime: current,
          nextMaterialization,
          decision,
        }) => {
          if (current.trusted && !decision.targetTrusted) return true;
          if (!current.primary || !current.trusted) return false;
          try {
            const previous = JSON.parse(
              current.trustMaterialization ?? '{}',
            ) as {
              boundWorkspaces?: unknown;
            };
            const next = JSON.parse(nextMaterialization) as {
              boundWorkspaces?: unknown;
            };
            if (
              !Array.isArray(previous.boundWorkspaces) ||
              !Array.isArray(next.boundWorkspaces)
            ) {
              return true;
            }
            const nextRoots = new Set(
              next.boundWorkspaces.filter(
                (value): value is string => typeof value === 'string',
              ),
            );
            return previous.boundWorkspaces.some(
              (value) => typeof value !== 'string' || !nextRoots.has(value),
            );
          } catch {
            return true;
          }
        },
        buildRuntime: async ({
          entry,
          trusted,
          snapshot,
          decision,
          generationGuard,
        }) => {
          const materialized = materializationFor(
            entry,
            snapshot,
            trusted === decision.targetTrusted
              ? decision
              : { ...decision, targetTrusted: trusted },
          );
          return createDynamicWorkspaceRuntime(entry.workspaceCwd, {
            trusted,
            snapshot,
            decision,
            generationGuard,
            primary: entry.primary,
            removable: entry.removable,
            displayName: entry.displayName,
            registrationIds: entry.registrationIds,
            boundWorkspaces: materialized.boundWorkspaces,
            trustMaterialization: materialized.key,
          });
        },
        drainRuntime: async (runtimeToDrain) => {
          const invalidateSkillsConfigStatus = app.locals[
            'invalidateSkillsConfigStatus'
          ] as (workspaceCwd: string) => void;
          invalidateSkillsConfigStatus(runtimeToDrain.workspaceCwd);
          workspaceRuntimeRemoval.beginDrain(runtimeToDrain);
          acpHandle()?.beginWorkspaceDrain(runtimeToDrain.workspaceId);
        },
        disposeRuntime: async (runtimeToDispose, reason) => {
          const errors: unknown[] = [];
          try {
            await workspaceRuntimeRemoval.disposeRuntime(
              runtimeToDispose,
              reason,
            );
          } catch (error) {
            errors.push(error);
          }
          try {
            const handle = acpHandle();
            if (!runtimeToDispose.primary) {
              handle?.commitWorkspaceRemoval(runtimeToDispose.workspaceId);
            }
            handle?.disposeWorkspace(runtimeToDispose.workspaceId);
            const deadline = Date.now() + 1000;
            while (
              (handle?.getWorkspaceActivity(runtimeToDispose.workspaceId)
                .memoryTasks ?? 0) > 0 &&
              Date.now() < deadline
            ) {
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
            if (
              (handle?.getWorkspaceActivity(runtimeToDispose.workspaceId)
                .memoryTasks ?? 0) > 0
            ) {
              throw new Error(
                'Workspace memory tasks did not stop after runtime disposal.',
              );
            }
          } catch (error) {
            errors.push(error);
          }
          if (errors.length === 1) throw errors[0];
          if (errors.length > 1) {
            throw new AggregateError(
              errors,
              'Workspace runtime and ACP cleanup failed.',
            );
          }
        },
        runtimeActivated: async (runtimeAdded) => {
          workspaceRuntimeRemoval.cancelDrain(runtimeAdded);
          acpHandle()?.cancelWorkspaceDrain(runtimeAdded.workspaceId);
          if (runtimeAdded.primary) {
            bridgeRef = runtimeAdded.bridge;
            invalidatePrimaryServeFeaturesCache();
          }
          await workspaceRuntimeRemoval.runtimeAdded(runtimeAdded);
        },
        onError: (entry, error) => {
          daemonLog.error(
            `workspace trust reconciliation failed for ${entry.workspaceCwd}`,
            error instanceof Error ? error : null,
          );
        },
      });
      const trustMonitor = createDaemonTrustPolicyMonitor({
        onSnapshot: (snapshot) => {
          latestTrustPolicySnapshot = snapshot;
          publishedWorkflowTrustPolicy = {
            publication: publishedWorkflowTrustPolicy.publication + 1,
            snapshot,
          };
          workflowTrustAdmissions.set(snapshot, {
            publication: publishedWorkflowTrustPolicy.publication,
            snapshot,
          });
          return runWorkspaceTrustOperation(() =>
            trustReconciler.reconcile(snapshot),
          );
        },
        onError: (error) => {
          publishedWorkflowTrustPolicy = {
            publication: publishedWorkflowTrustPolicy.publication + 1,
          };
          daemonLog.error(
            'workspace trust policy monitor failed',
            error instanceof Error ? error : null,
          );
        },
      });
      (
        app.locals as {
          stopTrustPolicyMonitor?: () => void;
          requestTrustReconcile?: () => Promise<void>;
          waitForTrustPolicyIdle?: () => Promise<void>;
        }
      ).stopTrustPolicyMonitor = () => trustMonitor.stop();
      (
        app.locals as {
          requestTrustReconcile?: () => Promise<void>;
        }
      ).requestTrustReconcile = () => trustMonitor.requestReconcile('manual');
      (
        app.locals as {
          waitForTrustPolicyIdle?: () => Promise<void>;
        }
      ).waitForTrustPolicyIdle = () =>
        runWorkspaceTrustOperation(async () => undefined);
      await trustMonitor.start();
    }
    const activePrimaryBridge =
      workspaceRegistry.primaryEntry.current?.runtime.bridge;
    bridgeRef = activePrimaryBridge;
    return { app, bridge: activePrimaryBridge };
  };

  if (deps.bridge) {
    const runtime = await buildRuntime();
    runtimeAppForCleanup = runtime.app;
    bridgeRef = runtime.bridge;
    if (!opts.channelSelection) {
      runtimeApp = runtime.app;
      runtimeStartupSettled = true;
      markRuntimeReady();
    }
  }

  cliVersion ??= await cliVersionPromise;

  const bootstrapApp = createBootstrapServeApp({
    opts,
    getPort: () => actualPort,
    boundWorkspace,
    startup,
    daemonLog,
    qwenCodeVersion: cliVersion,
    sessionShellCommandEnabled,
    sessionArtifactsPersistenceAvailable,
    workspaceRuntimeAvailable:
      deps.bridge === undefined ||
      typeof deps.bridge.getWorkspaceRuntimeLifecycleSnapshot === 'function',
    currentSessionSchedulingAvailable: false,
    permissionPolicy,
    multiWorkspaceCapabilitiesRequireRuntime: workspaceInputs.length > 1,
    getRuntimeError: () => runtimeStartupError,
    getChannelWorkerSnapshot,
    getChannelWorkerSnapshots,
    getChannelRestoreFailures: () => channelRestoreFailures.list(),
    onHealthServed: deferRuntimeUntilFirstHealth
      ? () => startRuntimeAfterHealth?.()
      : undefined,
  });
  const deferredChannelWebhookAuth = deferRuntimeUntilFirstHealth
    ? createDeferredChannelWebhookAuth(
        resolveChannelWebhookConfigSource,
        await loadChannelWebhookConfigRuntime(),
        daemonLog,
      )
    : undefined;
  // 【補足】HTTP サーバーに渡す最上位アプリ。ランタイムが既に構築済みならそれを直接使い、まだなら
  // createDelegatingServeApp でブートストラップアプリとランタイムアプリを振り分ける。
  const app =
    runtimeApp ??
    createDelegatingServeApp(bootstrapApp, () => runtimeApp, {
      waitForDeferredRuntimeRoutes: deferRuntimeUntilFirstHealth,
      startRuntime: () => startRuntimeForRequest?.() ?? false,
      runtimeReady,
      authenticateDeferredRuntimeRequest: bearerAuth(opts.token),
      authenticateDeferredChannelWebhookRequest: deferredChannelWebhookAuth,
      // The runtime app serves these before bearerAuth; a browser navigation
      // cannot attach the bearer header, so the cold gate must let them
      // through (and start the runtime) exactly like the warm app would.
      // Dynamic import keeps web-shell-static out of the serve fast-path
      // static closure (see the import-boundary guards in fast-path.test.ts).
      // Agent Host transport routes authenticate with their own scoped
      // credential on the mounted route; during a coordinator restart the
      // bearer gate would answer a 401 the Host could misread as revocation,
      // so those requests instead wait for the runtime like the warm path.
      //
      // 日本語
      // ランタイムアプリはこれらを bearerAuth より前に提供する。ブラウザーのナビゲーションはベアラーヘッダーを
      // 付けられないので、コールド状態のゲートもウォーム状態のアプリと全く同じようにそれらを通す（そしてランタイムを
      // 起動する）必要がある。動的 import により web-shell-static を serve の fast-path の静的閉包の外に置く
      // （fast-path.test.ts の import 境界ガードを参照）。
      // Agent Host のトランスポートルートは、マウント済みルート上で自身のスコープ付き資格情報で認証する。コーディネーターの
      // 再起動中にベアラーゲートが 401 を返すと Host がそれを失効と誤解しかねないので、それらのリクエストは
      // ウォーム経路と同様にランタイムを待つ。
      isPreAuthRequest: async (req) => {
        if (req.path.startsWith('/agent-hosts/')) {
          return true;
        }
        if (!webShellMounted) {
          return false;
        }
        const webShellStatic = await import('./web-shell-static.js');
        return webShellStatic.isPreAuthWebShellRequest(req);
      },
    });

  // Node's `app.listen()` wants the unbracketed IPv6 literal (`::1`) but
  // operators conventionally type `[::1]` (or copy/paste from URLs that
  // need the brackets to disambiguate the port). Strip brackets at
  // bind-time, keep them for the printed URL — without this fixup
  // `qwen serve --hostname [::1]` would pass the loopback/token check
  // and then fail to start with ENOTFOUND.
  //
  // Only accept *pure* bracketed forms: `[…]` with no trailing `:port`
  // suffix. `[2001:db8::1]:8080` is operator-error (port goes through
  // `--port`, not the hostname) — fail loudly with a useful error
  // instead of silently stripping to a malformed `2001:db8::1]:8080`.
  //
  // 日本語
  // Node の `app.listen()` は角括弧なしの IPv6 リテラル（`::1`）を求めるが、運用者は慣習的に `[::1]` と入力する
  // （あるいはポートとの区別に角括弧が必要な URL からコピー&ペーストする）。bind 時には角括弧を外し、表示用 URL では
  // 残す — この補正が無いと、`qwen serve --hostname [::1]` はループバック/トークンのチェックを通過した後、
  // ENOTFOUND で起動に失敗してしまう。
  //
  // 「純粋な」角括弧形式だけを受け付ける: 後ろに `:port` の無い `[…]`。`[2001:db8::1]:8080` は運用者のミス
  // （ポートは hostname ではなく `--port` で指定する）— 黙って不正な `2001:db8::1]:8080` に剥がすのではなく、
  // 役に立つエラーで明確に失敗させる。
  let listenHostname = opts.hostname;
  if (opts.hostname.startsWith('[')) {
    const inner = opts.hostname.slice(1, -1);
    if (
      !opts.hostname.endsWith(']') ||
      inner.length === 0 ||
      inner.includes(']')
    ) {
      throw new Error(
        `Invalid --hostname "${opts.hostname}": brackets indicate an ` +
          `IPv6 literal but the value isn't a clean [addr] form. Pass the ` +
          `address without a trailing :port (use --port for that), e.g. ` +
          `"--hostname [::1] --port 4170".`,
      );
    }
    // Empty brackets `[]` would have stripped to `''`, which Node treats
    // as "bind to all interfaces" — the operator's intent was specific,
    // not wildcard. The check above (`inner.length === 0`) rejects.
    //
    // 日本語
    // 空の角括弧 `[]` を剥がすと `''` になり、Node はそれを「全インターフェースに bind」と扱う — 運用者の意図は
    // ワイルドカードではなく特定のアドレスだった。上のチェック（`inner.length === 0`）がこれを拒否する。
    listenHostname = inner;
  }

  // Validate maxConnections BEFORE binding so a typo fails the
  // promise instead of escaping as an uncaught exception inside the
  // listen callback (which fires from the `listening` event after the
  // outer promise has already resolved). Silent fail-OPEN on NaN /
  // negative would weaken the DoS/FD-exhaustion guard the cap exists
  // for.
  //
  // 日本語
  // maxConnections は bind の「前」に検証する。タイプミスが、listen コールバック（外側の Promise が既に解決した後に
  // `listening` イベントから発火する）内の未捕捉例外として漏れるのではなく、Promise を reject させるように。
  // NaN や負の値で黙って制限なし（fail-OPEN）になると、この上限が存在する目的である DoS/FD 枯渇対策が弱まる。
  if (
    opts.maxConnections !== undefined &&
    (Number.isNaN(opts.maxConnections) || opts.maxConnections < 0)
  ) {
    throw new TypeError(
      `Invalid maxConnections: ${opts.maxConnections}. Must be >= 0 ` +
        `(0 / Infinity = unlimited).`,
    );
  }
  // Same fail-loud contract as maxConnections: a typo must reject the
  // boot promise, not silently disable the SSE admission cap.
  //
  // 日本語
  // maxConnections と同じく明確に失敗させる約束: タイプミスは起動の Promise を reject させるべきで、
  // SSE の受け入れ上限を黙って無効にしてはならない。
  if (
    opts.maxSseConnections !== undefined &&
    (Number.isNaN(opts.maxSseConnections) || opts.maxSseConnections < 0)
  ) {
    throw new TypeError(
      `Invalid maxSseConnections: ${opts.maxSseConnections}. Must be >= 0 ` +
        `(0 / Infinity = unlimited).`,
    );
  }

  let channelValidationSettingsRuntime:
    | Awaited<ReturnType<typeof loadSettingsRuntimeModules>>
    | undefined;
  let channelValidationTrustPolicy:
    | typeof import('../config/daemon-trust-policy.js')
    | undefined;
  let channelValidationTrustSnapshot: DaemonTrustPolicySnapshot | undefined;
  const resolveChannelWorkspaceGroupsAtListen = ():
    | {
        groups: readonly ChannelWorkspaceGroup[];
        skipped: readonly ChannelWorkspaceGroupingSkip[];
      }
    | undefined => {
    const validationSettingsRuntime = channelValidationSettingsRuntime;
    if (
      !opts.channelSelection ||
      !validationSettingsRuntime ||
      !channelRuntime
    ) {
      return undefined;
    }
    const registry = (runtimeApp ?? runtimeAppForCleanup)?.locals?.[
      'workspaceRegistry'
    ] as WorkspaceRegistry | undefined;
    const resolveRuntime = (workspaceCwd: string) => {
      const runtime = registry?.getByWorkspaceCwd(workspaceCwd);
      if (registry && !runtime) {
        throw Object.assign(
          new Error(`Workspace "${workspaceCwd}" is unavailable.`),
          { code: 'workspace_unavailable' },
        );
      }
      return runtime;
    };
    const resolveTrusted = (
      workspaceCwd: string,
      primary: boolean,
      runtime: WorkspaceRuntime | undefined,
    ): boolean => {
      if (runtime) return runtime.trusted;
      if (primary && deps.trustedWorkspace !== undefined) {
        return deps.trustedWorkspace;
      }
      if (!channelValidationTrustPolicy || !channelValidationTrustSnapshot) {
        return false;
      }
      return channelValidationTrustPolicy.evaluateDaemonWorkspaceTrust(
        channelValidationTrustSnapshot,
        workspaceCwd,
      ).targetTrusted;
    };
    const settingsByWorkspace = new Map<
      string,
      ReturnType<SettingsRuntime['loadSettings']>
    >();
    if (workspaceInputs.length === 1) {
      const workspace = workspaceInputs[0]!;
      const runtime = resolveRuntime(workspace.cwd);
      const trusted = resolveTrusted(workspace.cwd, true, runtime);
      if (!trusted) {
        throw Object.assign(
          new Error(
            `Primary workspace "${workspace.cwd}" is not trusted; cannot host channels.`,
          ),
          { code: 'untrusted_workspace' },
        );
      }
      const effectiveEnv = runtime
        ? workspaceRuntimeEffectiveEnv(runtime, daemonRuntimeBaseEnv)
        : validationSettingsRuntime.environment.buildRuntimeEnvironment(
            validationSettingsRuntime.settings.loadSettings(workspace.cwd, {
              skipLoadEnvironment: true,
              skipWorkspaceSettings: false,
              workspaceTrusted: true,
            }).merged,
            workspace.cwd,
            daemonRuntimeBaseEnv,
            trusted,
          ).effectiveEnv;
      channelWebhookEnvByWorkspace.set(workspace.cwd, effectiveEnv);
      return undefined;
    }
    const channelWorkspaces = workspaceInputs.filter(
      (workspace) => !readSshWorkspace(workspace.cwd),
    );
    const workspaces = channelWorkspaces.map((workspace, index) => {
      const runtime = resolveRuntime(workspace.cwd);
      const trusted = resolveTrusted(workspace.cwd, index === 0, runtime);
      const settings = validationSettingsRuntime.settings.loadSettings(
        workspace.cwd,
        {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: !trusted,
          workspaceTrusted: trusted,
        },
      );
      settingsByWorkspace.set(workspace.cwd, settings);
      channelWebhookEnvByWorkspace.set(
        workspace.cwd,
        runtime
          ? workspaceRuntimeEffectiveEnv(runtime, daemonRuntimeBaseEnv)
          : validationSettingsRuntime.environment.buildRuntimeEnvironment(
              settings.merged,
              workspace.cwd,
              daemonRuntimeBaseEnv,
              trusted,
            ).effectiveEnv,
      );
      return {
        workspaceCwd: workspace.cwd,
        primary: runtime?.primary ?? index === 0,
        trusted,
      };
    });
    const grouping = resolveChannelWorkspaceGroups({
      workspaces,
      selection: opts.channelSelection,
      loadChannelsConfig: (cwd) => {
        const settings = settingsByWorkspace.get(cwd);
        if (!settings) return {};
        return channelRuntime!.loadChannelsConfig(cwd, settings);
      },
      preferredOwners: channelOwnerHints,
      tolerant: channelStartupTolerantNames,
    });
    if (!grouping.ok) {
      throw Object.assign(new Error(grouping.error.message), {
        code: grouping.error.code,
        ...(grouping.error.channel ? { channel: grouping.error.channel } : {}),
      });
    }
    // A selection that owns more workspaces than channel control supports
    // still fails loudly through assertChannelControlWorkspaceCapacity; the
    // restore is dropped whole rather than silently hosting a subset.
    //
    // 日本語
    // チャネル制御がサポートする数より多くのワークスペースを所有する選択は、assertChannelControlWorkspaceCapacity で
    // 依然として明確に失敗する。一部だけを黙ってホストするのではなく、復元全体を落とす。
    return { groups: grouping.groups, skipped: grouping.skipped ?? [] };
  };

  if (opts.channelSelection) {
    try {
      channelValidationSettingsRuntime = await loadSettingsRuntimeModules();
      channelValidationTrustPolicy = await import(
        '../config/daemon-trust-policy.js'
      );
      channelValidationTrustSnapshot =
        await channelValidationTrustPolicy.readDaemonTrustPolicySnapshot();
      if (
        opts.channelSelection.mode === 'names' &&
        workspaceInputs.length > MAX_CHANNEL_CONTROL_WORKSPACES
      ) {
        const resolved = resolveChannelWorkspaceGroupsAtListen();
        assertChannelControlWorkspaceCapacity(
          resolved?.groups.map((group) => group.workspaceCwd) ?? [],
        );
      }
      reserveChannelServicePidfile(opts.channelSelection);
    } catch (error) {
      if (!channelSelectionFromSettings) throw error;
      if (
        error &&
        typeof error === 'object' &&
        (error as { code?: unknown }).code === 'channel_service_conflict' &&
        !(error as { starting?: unknown }).starting
      ) {
        channelHostingDeclinedByConflict = true;
        channelDeclineReason = sanitizeLogText(
          redactLogCredentials(
            error instanceof Error ? error.message : String(error),
          ),
          512,
        );
      }
      removeCurrentServePidfile();
      opts.channelSelection = undefined;
      reportConfiguredChannelStartupFailure(error);
    }
  }

  // 【補足】ここから listen 処理。Promise を返し、listen 成功（またはランタイム準備完了）で RunHandle を resolve、
  // ポート競合が上限回数を超えた場合などは reject する。Promise コンストラクター内で
  // コールバック形式の server.listen() を Promise に橋渡ししている。
  return await new Promise<RunHandle>((resolve, reject) => {
    // When TLS is configured, wrap the Express app in an HTTPS listener
    // (`https.Server extends http.Server`, so everything downstream —
    // `server.maxConnections`, `server.address()`, `attachServer(server)`,
    // graceful close — is unchanged). Plain HTTP uses the same explicitly
    // lifecycle-bound server shape.
    //
    // 日本語
    // TLS が設定されていれば、Express アプリを HTTPS リスナーで包む（`https.Server extends http.Server` なので、
    // 下流のすべて — `server.maxConnections`、`server.address()`、`attachServer(server)`、グレースフルクローズ —
    // は変わらない）。平文 HTTP も、ライフサイクルに明示的に束縛された同じ形のサーバーを使う。
    let closeHost: (() => Promise<void>) | undefined;
    const onListening = (error?: Error) => {
      // Error handling (retry/reject) is owned by tryListen's
      // server.once('error') handler.
      //
      // 日本語
      // エラー処理（再試行/reject）は tryListen の server.once('error') ハンドラーが担う。
      if (error) return;

      startup.listenerReadyAt = new Date().toISOString();
      startup.processToListenMs = Math.round(process.uptime() * 1000);
      startup.runQwenServeToListenMs = Math.round(
        performance.now() - runStartedAt,
      );
      profileCheckpoint('serve_listener_ready');
      finalizeStartupProfile(`serve-${process.pid}`);

      // Listener-level connection cap, set inside the listen callback after
      // Node has opened the underlying `Server`. Each session's `EventBus`
      // already refuses to admit more than `DEFAULT_MAX_SUBSCRIBERS` (64), but
      // an attacker can still open *connections* that never finish
      // their headers, never reach the bus, and just sit consuming
      // socket descriptors. The default of 256 leaves room for many
      // sessions × many legitimate clients while keeping the FD count
      // bounded; operators with high-concurrency deployments raise it
      // via `--max-connections`.
      //
      // `0` and `Infinity` are operator-visible
      // "disable the cap" sentinels — but on Node 22 setting
      // `server.maxConnections = 0` causes the listener to refuse
      // EVERY connection (verified on v22.15.0: every fetch fails
      // with `SocketError: other side closed`). Treat 0 / Infinity
      // as "leave the property unset" so the documented disable
      // path actually disables instead of silently bricking the
      // daemon. NaN / negative are rejected upstream so
      // they never reach here.
      //
      // 日本語
      // リスナーレベルの接続数上限。Node が内部の `Server` を開いた後、listen コールバックの中で設定する。各セッションの
      // `EventBus` は既に `DEFAULT_MAX_SUBSCRIBERS`（64）を超える購読者を受け入れないが、攻撃者はヘッダーを最後まで
      // 送らず、バスに到達せず、ソケットのファイルディスクリプター（FD）を消費して居座るだけの「接続」を開けてしまう。
      // 既定値 256 は、多数のセッション × 多数の正当なクライアントに余裕を残しつつ FD 数を有界に保つ。
      // 高い同時接続数が必要な運用者は `--max-connections` で引き上げる。
      //
      // `0` と `Infinity` は運用者向けの「上限を無効化」の番兵値 — だが Node 22 では `server.maxConnections = 0` に
      // するとリスナーが「すべての」接続を拒否する（v22.15.0 で確認: すべての fetch が `SocketError: other side closed`
      // で失敗）。0 / Infinity は「プロパティを設定しない」と扱い、ドキュメント化された無効化の手順が、デーモンを黙って
      // 使用不能にするのではなく実際に無効化するようにする。NaN / 負の値は上流で拒否されるので、ここには来ない。
      const cap = opts.maxConnections ?? 256;
      if (cap > 0 && Number.isFinite(cap)) {
        server.maxConnections = cap;
      }
      // else: leave unset (Node's default = unlimited at this layer). （そうでなければ未設定のまま: この層での Node の既定は無制限）
      const addr = server.address();
      actualPort = typeof addr === 'object' && addr ? addr.port : opts.port;
      daemonLog.setPort(actualPort);
      const scheme = tlsOptions ? 'https' : 'http';
      const url = `${scheme}://${formatHostForUrl(optsIn.hostname)}:${actualPort}`;
      const liveRuntimeBaseDir = path.dirname(daemonLogBaseDir);
      const liveDiscoveryOwners: Array<{
        runtimeBaseDir: string;
        instanceNonce: string;
        pid: number;
      }> = [];
      const rememberLiveDiscoveryOwner = (owner: {
        runtimeBaseDir: string;
        instanceNonce: string;
        pid: number;
      }): void => {
        if (
          liveDiscoveryOwners.some(
            (candidate) =>
              candidate.runtimeBaseDir === owner.runtimeBaseDir &&
              candidate.instanceNonce === owner.instanceNonce &&
              candidate.pid === owner.pid,
          )
        ) {
          return;
        }
        liveDiscoveryOwners.push(owner);
      };
      let liveDiscoveryPublish: Promise<void> | undefined;
      let liveDiscoveryRetryTimer: NodeJS.Timeout | undefined;
      let liveDiscoveryRetryTask: Promise<void> | undefined;
      let liveDiscoveryBootRetryApp: Application | undefined;
      let liveDiscoveryEnabled = false;
      let liveDiscoveryShuttingDown = false;
      let liveDiscoveryToggle: Promise<void> = Promise.resolve();
      let attemptPendingLiveDiscovery: (() => Promise<void>) | undefined;
      const pendingLiveDiscoveryBaseDirs = new Set<string>();
      const warnedLiveDiscoveryOwners = new Set<string>();
      let warnedLiveDiscoveryBootFailure = false;
      const liveDiscoveryRetryDelayMs =
        deps.liveDiscoveryRetryDelayMs !== undefined &&
        Number.isFinite(deps.liveDiscoveryRetryDelayMs) &&
        deps.liveDiscoveryRetryDelayMs >= 10
          ? Math.min(deps.liveDiscoveryRetryDelayMs, 60_000)
          : DEFAULT_LIVE_DISCOVERY_RETRY_MS;
      const scheduleLiveDiscoveryRetry = (): void => {
        if (
          liveDiscoveryShuttingDown ||
          !liveDiscoveryEnabled ||
          liveDiscoveryRetryTimer ||
          liveDiscoveryRetryTask ||
          (!liveDiscoveryBootRetryApp &&
            (pendingLiveDiscoveryBaseDirs.size === 0 ||
              !attemptPendingLiveDiscovery))
        ) {
          return;
        }
        liveDiscoveryRetryTimer = setTimeout(() => {
          liveDiscoveryRetryTimer = undefined;
          if (liveDiscoveryShuttingDown || !liveDiscoveryEnabled) {
            return;
          }
          const retryApp = liveDiscoveryBootRetryApp;
          liveDiscoveryBootRetryApp = undefined;
          const retryOperation = retryApp
            ? publishLiveDiscovery(retryApp)
            : attemptPendingLiveDiscovery?.();
          if (!retryOperation) return;
          const retry = retryOperation.finally(() => {
            if (liveDiscoveryRetryTask === retry) {
              liveDiscoveryRetryTask = undefined;
            }
            scheduleLiveDiscoveryRetry();
          });
          liveDiscoveryRetryTask = retry;
        }, liveDiscoveryRetryDelayMs);
        liveDiscoveryRetryTimer.unref();
      };
      const cancelLiveDiscoveryRetry = (): void => {
        if (!liveDiscoveryRetryTimer) return;
        clearTimeout(liveDiscoveryRetryTimer);
        liveDiscoveryRetryTimer = undefined;
      };
      const publishLiveDiscovery = (
        candidateApp: Application,
      ): Promise<void> => {
        if (liveDiscoveryShuttingDown) return Promise.resolve();
        if (!resolveAcpHttpEnabled()) return Promise.resolve();
        if (candidateApp.locals?.['liveVoiceEnabled'] !== true)
          return Promise.resolve();
        liveDiscoveryEnabled = true;
        if (liveDiscoveryPublish) return liveDiscoveryPublish;
        const coordinator = candidateApp.locals?.['liveCoordinator'] as
          | { daemonInstanceNonce?: unknown }
          | undefined;
        const instanceNonce = coordinator?.daemonInstanceNonce;
        if (typeof instanceNonce !== 'string') return Promise.resolve();
        let publicationFailed = false;
        let publicationRetryable = false;
        const publication = serveAppLifecycle
          .startBoot()
          .then(() => loadLiveDiscoveryRuntime())
          .then(
            async ({
              handoffLiveDiscoveryOwner,
              LiveDiscoveryOwnerActiveError,
              LiveDiscoveryPublicationError,
              removeLiveDiscoveryFile,
              writeLiveDiscoveryFile,
            }) => {
              if (liveDiscoveryShuttingDown || !liveDiscoveryEnabled) return;
              liveDiscoveryBootRetryApp = undefined;
              warnedLiveDiscoveryBootFailure = false;
              const stableBaseDir = liveDiscoveryStableBaseDir;
              const runtimeBaseDir = path.resolve(liveRuntimeBaseDir);
              const targetBaseDirs = new Set<string>();
              if (runtimeBaseDir !== stableBaseDir) {
                targetBaseDirs.add(runtimeBaseDir);
              }
              targetBaseDirs.add(stableBaseDir);
              for (const baseDir of targetBaseDirs) {
                pendingLiveDiscoveryBaseDirs.add(baseDir);
              }
              const record = {
                url,
                ...(token ? { token } : {}),
                protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
                pid: process.pid,
                instanceNonce,
              };
              attemptPendingLiveDiscovery = async () => {
                const targets = [...pendingLiveDiscoveryBaseDirs];
                const published: Array<{
                  runtimeBaseDir: string;
                  instanceNonce: string;
                  pid: number;
                }> = [];
                const rollbackPublished = async (): Promise<void> => {
                  for (const owner of published.splice(0)) {
                    try {
                      await removeLiveDiscoveryFile(
                        owner.runtimeBaseDir,
                        owner,
                      );
                    } catch (cleanupError) {
                      rememberLiveDiscoveryOwner(owner);
                      daemonLog.warn(
                        `failed to roll back Live Host discovery at ${owner.runtimeBaseDir}: ${
                          cleanupError instanceof Error
                            ? cleanupError.message
                            : String(cleanupError)
                        }`,
                      );
                    }
                  }
                };
                for (const runtimeBaseDir of targets) {
                  if (liveDiscoveryShuttingDown || !liveDiscoveryEnabled) {
                    await rollbackPublished();
                    return;
                  }
                  try {
                    await handoffLiveDiscoveryOwner(
                      runtimeBaseDir,
                      record,
                      async () => undefined,
                    );
                    await writeLiveDiscoveryFile(runtimeBaseDir, record);
                    published.push({
                      runtimeBaseDir,
                      instanceNonce,
                      pid: process.pid,
                    });
                  } catch (err) {
                    if (
                      err instanceof LiveDiscoveryPublicationError &&
                      err.published
                    ) {
                      published.push({
                        runtimeBaseDir,
                        instanceNonce,
                        pid: process.pid,
                      });
                    }
                    await rollbackPublished();
                    if (err instanceof LiveDiscoveryOwnerActiveError) {
                      if (!warnedLiveDiscoveryOwners.has(runtimeBaseDir)) {
                        warnedLiveDiscoveryOwners.add(runtimeBaseDir);
                        daemonLog.warn(
                          `failed to publish Live Host discovery at ${runtimeBaseDir}: ${err.message}`,
                        );
                      }
                      return;
                    }
                    daemonLog.warn(
                      `failed to publish Live Host discovery at ${runtimeBaseDir}: ${
                        err instanceof Error ? err.message : String(err)
                      }`,
                    );
                    return;
                  }
                }
                for (const owner of published) {
                  pendingLiveDiscoveryBaseDirs.delete(owner.runtimeBaseDir);
                  warnedLiveDiscoveryOwners.delete(owner.runtimeBaseDir);
                  rememberLiveDiscoveryOwner(owner);
                }
              };
              await attemptPendingLiveDiscovery();
              scheduleLiveDiscoveryRetry();
            },
          )
          .catch((err) => {
            publicationFailed = true;
            publicationRetryable =
              err instanceof ConversationRuntimeOwnershipError && err.retryable;
            if (!publicationRetryable || !warnedLiveDiscoveryBootFailure) {
              warnedLiveDiscoveryBootFailure = publicationRetryable;
              daemonLog.warn(
                `failed to publish Live Host discovery: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            }
          });
        const trackedPublication = publication.finally(() => {
          if (
            publicationFailed &&
            liveDiscoveryPublish === trackedPublication
          ) {
            liveDiscoveryPublish = undefined;
            if (
              publicationRetryable &&
              !liveDiscoveryShuttingDown &&
              liveDiscoveryEnabled
            ) {
              liveDiscoveryBootRetryApp = candidateApp;
              scheduleLiveDiscoveryRetry();
            }
          }
        });
        liveDiscoveryPublish = trackedPublication;
        return liveDiscoveryPublish;
      };
      const removeLiveDiscoveryOwners = async (): Promise<void> => {
        const owners = [...liveDiscoveryOwners];
        if (owners.length === 0) return;
        let removeLiveDiscoveryFile: LiveDiscoveryRuntime['removeLiveDiscoveryFile'];
        try {
          ({ removeLiveDiscoveryFile } = await loadLiveDiscoveryRuntime());
        } catch (err) {
          throw new Error('Failed to load Live discovery cleanup support.', {
            cause: err,
          });
        }
        const errors: unknown[] = [];
        for (const owner of owners) {
          try {
            await removeLiveDiscoveryFile(owner.runtimeBaseDir, owner);
            const index = liveDiscoveryOwners.indexOf(owner);
            if (index >= 0) liveDiscoveryOwners.splice(index, 1);
          } catch (err) {
            errors.push(err);
          }
        }
        if (errors.length > 0) {
          throw new AggregateError(
            errors,
            'Live Host discovery cleanup is incomplete.',
          );
        }
      };
      const unpublishLiveDiscovery = async (): Promise<void> => {
        liveDiscoveryEnabled = false;
        liveDiscoveryBootRetryApp = undefined;
        warnedLiveDiscoveryBootFailure = false;
        cancelLiveDiscoveryRetry();
        pendingLiveDiscoveryBaseDirs.clear();
        attemptPendingLiveDiscovery = undefined;
        await liveDiscoveryPublish;
        await liveDiscoveryRetryTask;
        liveDiscoveryPublish = undefined;
        liveDiscoveryRetryTask = undefined;
        await removeLiveDiscoveryOwners();
      };
      const attachLiveDiscoveryControl = (candidateApp: Application): void => {
        (
          candidateApp.locals as {
            setLiveDiscoveryEnabled?: (enabled: boolean) => Promise<void>;
            onConversationRuntimeReady?: () => void;
          }
        ).setLiveDiscoveryEnabled = (enabled) => {
          const operation = liveDiscoveryToggle.then(() =>
            enabled
              ? publishLiveDiscovery(candidateApp)
              : unpublishLiveDiscovery(),
          );
          liveDiscoveryToggle = operation.catch(() => undefined);
          return operation;
        };
        (
          candidateApp.locals as {
            onConversationRuntimeReady?: () => void;
          }
        ).onConversationRuntimeReady = () => {
          void publishLiveDiscovery(candidateApp);
        };
      };
      const cleanupLiveDiscovery = async (): Promise<void> => {
        liveDiscoveryShuttingDown = true;
        cancelLiveDiscoveryRetry();
        await liveDiscoveryToggle;
        await unpublishLiveDiscovery();
      };
      let shuttingDown = false;
      let closePromise: Promise<void> | undefined;
      let runtimeStartupTimer: NodeJS.Timeout | undefined;
      let runtimeStartAfterHealthTimer: NodeJS.Timeout | undefined;
      let runtimeStartFallbackTimer: NodeJS.Timeout | undefined;
      const runtimeStartupTimeoutMs = resolveRuntimeStartupTimeoutMs(
        deps.runtimeStartupTimeoutMs,
      );
      const clearRuntimeStartupTimer = (): void => {
        if (!runtimeStartupTimer) return;
        clearTimeout(runtimeStartupTimer);
        runtimeStartupTimer = undefined;
      };
      const clearRuntimeStartFallbackTimer = (): void => {
        if (!runtimeStartFallbackTimer) return;
        clearTimeout(runtimeStartFallbackTimer);
        runtimeStartFallbackTimer = undefined;
      };
      const clearRuntimeStartAfterHealthTimer = (): void => {
        if (!runtimeStartAfterHealthTimer) return;
        clearTimeout(runtimeStartAfterHealthTimer);
        runtimeStartAfterHealthTimer = undefined;
      };
      const cancelDeferredRuntimeStartup = (): void => {
        if (
          !deferRuntimeUntilFirstHealth ||
          runtimeStarting ||
          runtimeStartupSettled
        )
          return;
        daemonLog.info(
          'deferred runtime: cancelled, server closed before startup',
        );
        runtimeStartupSettled = true;
        const error = new Error(RUNTIME_STARTUP_CANCELLED_MESSAGE);
        runtimeStartupError = error.message;
        markRuntimeFailed(error);
      };
      const shutdownBridgeAfterFailedStartup = async (
        bridge: AcpSessionBridge | undefined,
      ): Promise<void> => {
        if (!bridge || deps.bridge) return;
        if (shutdownBridges.has(bridge)) return;
        shutdownBridges.add(bridge);
        try {
          await bridge.shutdown();
        } catch (shutdownErr) {
          daemonLog.error(
            'bridge shutdown after runtime startup error failed',
            shutdownErr instanceof Error ? shutdownErr : null,
          );
        } finally {
          if (bridgeRef === bridge) {
            bridgeRef = undefined;
          }
        }
      };
      const stopChannelWorkerAfterFailedStartup =
        async (): Promise<boolean> => {
          if (!channelWorkerManager) return true;
          try {
            await channelWorkerManager.shutdown();
            return true;
          } catch (stopErr) {
            daemonLog.error(
              'channel worker stop after runtime startup error failed',
              stopErr instanceof Error ? stopErr : null,
            );
            return false;
          }
        };
      const failRuntimeStartup = async (
        err: unknown,
        bridgeForCleanup?: AcpSessionBridge,
      ): Promise<void> => {
        const error = err instanceof Error ? err : new Error(String(err));
        markServeAppStartupFailed(error);
        if (runtimeStartupSettled) {
          disposeRuntimeAppResources(runtimeApp ?? runtimeAppForCleanup);
          await shutdownBridgeAfterFailedStartup(bridgeForCleanup);
          return;
        }
        runtimeStartupSettled = true;
        disposeRuntimeAppResources(runtimeApp ?? runtimeAppForCleanup);
        runtimeApp = undefined;
        clearRuntimeStartupTimer();
        const message = error.message;
        runtimeStartupError = message;
        if (
          startup.preheat.status === 'scheduled' ||
          startup.preheat.status === 'running'
        ) {
          startup.preheat.status = 'failed';
          startup.preheat.error = message;
        }
        writeStderrLine(`qwen serve: runtime startup failed: ${message}`);
        daemonLog.error('runtime startup failed', error);
        markRuntimeFailed(error);
        if (closeServerAfterChannelWorkerStartupFailure && server.listening) {
          server.close((closeErr) => {
            if (closeErr) {
              daemonLog.error(
                'server close after runtime startup error failed',
                closeErr,
              );
            }
          });
          server.closeAllConnections();
        }
        const channelWorkerStopped =
          await stopChannelWorkerAfterFailedStartup();
        disposeDaemonEventLoopMonitor();
        if (channelWorkerStopped) removeCurrentServePidfile();
        const bridgesForCleanup = bridgeForCleanup
          ? [bridgeForCleanup, ...getRuntimeBridgesForCleanup()]
          : getRuntimeBridgesForCleanup();
        for (const bridge of [...new Set(bridgesForCleanup)]) {
          await shutdownBridgeAfterFailedStartup(bridge);
        }
      };
      const armRuntimeStartupTimer = (): void => {
        if (runtimeStartupTimeoutMs <= 0 || runtimeStartupTimer) return;
        runtimeStartupTimer = setTimeout(() => {
          const timeoutError = new Error(
            `Daemon runtime startup timed out after ${runtimeStartupTimeoutMs}ms.`,
          );
          void failRuntimeStartup(timeoutError);
        }, runtimeStartupTimeoutMs);
        runtimeStartupTimer.unref();
      };
      const resolveRuntimeChannelGroups = async (
        channelSelection: ServeChannelSelection,
        candidateApp: Application,
        operation: 'initial' | 'set' | 'reload',
      ): Promise<readonly ChannelWorkspaceGroup[]> => {
        const registry = candidateApp.locals?.['workspaceRegistry'] as
          | WorkspaceRegistry
          | undefined;
        if (!registry) {
          throw new Error(
            'Workspace registry is not available for channel workers.',
          );
        }
        const runtimes = registry
          .list()
          .filter((runtime) => runtime.provenance !== 'live-conversation');
        if (runtimes.length <= 1 && operation === 'initial') {
          const primary = registry.primary;
          if (!primary.trusted) {
            throw Object.assign(
              new Error(
                `Primary workspace "${primary.workspaceCwd}" is not trusted; cannot host channels.`,
              ),
              { code: 'untrusted_workspace' },
            );
          }
          return [
            {
              workspaceCwd: primary.workspaceCwd,
              selection: channelSelection,
            },
          ];
        }
        const workerRuntime = await ensureChannelRuntime();
        const settingsRuntime = await loadSettingsRuntimeModules();
        const settingsByWorkspace = new Map<
          string,
          ReturnType<SettingsRuntime['loadSettings']>
        >();
        const channelRuntimes = runtimes.filter(
          (runtime) => !runtime.routeFileSystemFactory.sshWorkspace,
        );
        const grouping = resolveChannelWorkspaceGroups({
          workspaces: channelRuntimes.map((runtime) => {
            const settings = settingsRuntime.settings.loadSettings(
              runtime.workspaceCwd,
              {
                skipLoadEnvironment: true,
                skipWorkspaceSettings: !runtime.trusted,
                workspaceTrusted: runtime.trusted,
              },
            );
            settingsByWorkspace.set(runtime.workspaceCwd, settings);
            return {
              workspaceCwd: runtime.workspaceCwd,
              primary: runtime.primary,
              trusted: runtime.trusted,
              provenance: runtime.provenance,
            };
          }),
          selection: channelSelection,
          loadChannelsConfig: (cwd) => {
            const settings = settingsByWorkspace.get(cwd);
            return settings
              ? workerRuntime.loadChannelsConfig(cwd, settings)
              : {};
          },
          // A runtime change must resolve ownership the way this daemon
          // already resolved it; without the hint a name that only boot could
          // disambiguate would start failing every PUT as ambiguous. Runtime
          // changes stay fail-fast, so no name is tolerated here.
          //
          // 日本語
          // ランタイムの変更は、このデーモンが既に解決したのと同じ方法で所有者を解決しなければならない。ヒントが無いと、
          // 起動時にしか曖昧さを解消できなかった名前で、すべての PUT が曖昧として失敗し始める。ランタイムの変更は
          // 即時失敗のままなので、ここでは許容される名前は無い。
          preferredOwners: channelOwnerHints,
        });
        if (!grouping.ok) {
          throw Object.assign(new Error(grouping.error.message), {
            code: grouping.error.code,
            ...(grouping.error.channel
              ? { channel: grouping.error.channel }
              : {}),
          });
        }
        return grouping.groups;
      };

      ensureChannelWorkerManager = (): Promise<ChannelWorkerManager> => {
        if (channelWorkerManager) return Promise.resolve(channelWorkerManager);
        if (channelWorkerManagerStarting) return channelWorkerManagerStarting;
        const starting = (async () => {
          const candidateApp = runtimeApp ?? runtimeAppForCleanup;
          const registry = candidateApp?.locals?.['workspaceRegistry'] as
            | WorkspaceRegistry
            | undefined;
          if (!candidateApp || !registry) {
            throw new Error(
              'Workspace registry is not available for channels.',
            );
          }
          const workerRuntime = await ensureChannelRuntime();
          // TLS needs the operator spelling for SNI/SAN matching; plain HTTP
          // keeps the DNS-pinned bind address so workers do not resolve again.
          //
          // 日本語
          // TLS では SNI/SAN 照合のために運用者の書き方が必要。平文 HTTP では、ワーカーが再び名前解決しないよう、
          // DNS 解決済みの bind アドレスを使う。
          const workerHostname = tlsOptions ? optsIn.hostname : opts.hostname;
          const workerDaemonUrl = formatChannelWorkerDaemonUrl(
            workerHostname,
            actualPort,
            tlsOptions !== undefined,
          );

          (
            deps.channelWorkerUrlCertifier ??
            assertChannelWorkerDaemonUrlIsLocal
          )(workerDaemonUrl, workerHostname);
          if (
            tlsOptions &&
            tlsCertPath &&
            process.env['NODE_TLS_REJECT_UNAUTHORIZED'] === '0'
          ) {
            // Workers inherit this variable unscrubbed and dial via fetch,
            // which honors it — but the handshake probe hardcodes strict
            // verification, so under ='0' it would fail while every worker
            // connects fine: a certain-outage log for an outage that never
            // happens.
            //
            // 日本語
            // ワーカーはこの変数（NODE_TLS_REJECT_UNAUTHORIZED）をスクラブされずに継承し、それを尊重する
            // fetch で接続する — だがハンドシェイクのプローブは厳格な検証を固定しているので、='0' の下ではプローブが失敗する
            // 一方で全ワーカーは問題なく接続する: 起きない障害について「確実に障害になる」とログに出すことになる。
            daemonLog.warn(
              `NODE_TLS_REJECT_UNAUTHORIZED=0 disables certificate ` +
                `verification for channel workers; skipping the worker TLS ` +
                `trust check.`,
            );
          } else if (tlsOptions && tlsCertPath) {
            const operatorCaCertPath = process.env['NODE_EXTRA_CA_CERTS'];
            let operatorCaCert: Buffer | undefined;
            let operatorCaCertReadError: string | undefined;
            if (operatorCaCertPath) {
              try {
                operatorCaCert = fs.readFileSync(operatorCaCertPath);
              } catch (error) {
                // Unreadable anchors nothing — but WHY it anchors nothing is
                // not something the contents can say. Swallowing the error
                // sent the operator after a file that already holds exactly
                // the issuing CA and is only unreadable (root-owned, mode
                // 600), with a remedy they had already applied.
                //
                // 日本語
                // 読めないファイルは何もアンカーしない — だが「なぜ」何もアンカーしないかは内容からは分からない。
                // エラーを握りつぶしていたため、運用者は、発行元 CA をちょうど含み読めないだけ（root 所有、mode 600）の
                // ファイルを追いかけさせられ、既に実施済みの対処を勧められていた。
                operatorCaCertReadError =
                  (error as NodeJS.ErrnoException)?.code ?? 'read failed';
              }
            }
            let predictedGaps: string[] = [];
            try {
              predictedGaps = describeWorkerTlsTrustGaps({
                cert: tlsOptions.cert,
                certPath: tlsCertPath,
                certSourcePath: tlsCertPath,
                daemonUrl: workerDaemonUrl,
                ...(operatorCaCertPath ? { operatorCaCertPath } : {}),
                ...(operatorCaCert
                  ? {
                      operatorCaCert,
                      operatorCaCertSourcePath: operatorCaCertPath,
                    }
                  : {}),
                ...(operatorCaCertReadError ? { operatorCaCertReadError } : {}),
              });
            } catch (error) {
              if (!(error instanceof ExtraCaInspectionError)) throw error;
              // A verdict the inspection cannot reach must not become a boot
              // failure: the live handshake probe below and the supervisor's
              // warned fallback still run; only the static prediction is lost.
              //
              // 日本語
              // 検査で結論を出せなかった判定を起動失敗にしてはならない: 下の実際のハンドシェイクプローブと、
              // スーパーバイザーの警告付きフォールバックは依然として実行される。失われるのは静的な予測だけ。
              daemonLog.warn(
                `Channel worker TLS trust-gap inspection could not run: ` +
                  `${error.message} Continuing with the live handshake ` +
                  `probe only.`,
              );
            }
            const workerCaCertPath = workerRuntime.resolveWorkerCaCertPath(
              tlsCertPath,
              operatorCaCertPath,
            );
            const trustFailure = await (
              deps.workerTlsTrustVerifier ?? verifyWorkerTlsTrust
            )({
              daemonUrl: workerDaemonUrl,
              caCertPath: workerCaCertPath,
            });
            if (shuttingDown || runtimeStartupError !== undefined) {
              throw new Error(
                'Daemon stopped while the channel worker TLS trust check was running.',
              );
            }
            if (trustFailure) {
              if (predictedGaps.length > 0) {
                for (const gap of predictedGaps) daemonLog.warn(gap);
              } else {
                daemonLog.warn(
                  `Channel worker TLS verification failed against the exact ` +
                    `CA bundle workers receive (${sanitizeLogText(normalizeWorkerDiagnostic(trustFailure.code), 80)}): ` +
                    `${sanitizeLogText(normalizeWorkerDiagnostic(trustFailure.message), 300)}`,
                );
              }
            }
          }
          const createSupervisor =
            deps.channelWorkerSupervisorFactory ??
            workerRuntime.createChannelWorkerSupervisor;
          const createGroup = (groups: readonly ChannelWorkspaceGroup[]) =>
            workerRuntime.createChannelWorkerGroup({
              groups,
              registry,
              createSupervisor,
              shared: {
                cliEntryPath: workerRuntime.findCliEntryPath(),
                daemonUrl: workerDaemonUrl,
                ...(token ? { daemonToken: token } : {}),
                ...(tlsCertPath ? { workerTlsCaCertPath: tlsCertPath } : {}),
              },
              onReady: (snapshot) => {
                if (runtimeStartupError !== undefined) return;
                if (workspaceInputs.length > 1) {
                  daemonLog.info('channel worker ready', {
                    workspace: snapshot.workspaceCwd,
                    childPid: snapshot.pid,
                    channels: snapshot.channels,
                  });
                }
                channelWorkerManager?.workerChanged();
                if (!runtimeStartupSettled) writeChannelWorkerPidfile();
              },
              onExit: (snapshot) => {
                const workspacePrefix =
                  workspaceInputs.length > 1
                    ? `workspace=${snapshot.workspaceCwd}, `
                    : '';
                daemonLog.warn(
                  `channel worker exited (${workspacePrefix}state=${snapshot.state}, childPid=${snapshot.pid ?? 'unknown'}, ` +
                    `code=${snapshot.exitCode ?? 'null'}, signal=${snapshot.signal ?? 'null'}, ` +
                    `error=${snapshot.error ?? 'none'}, restartCount=${snapshot.restartCount ?? 0}, ` +
                    `nextRestartAt=${snapshot.nextRestartAt ?? 'none'}, ` +
                    `staleHeartbeatAt=${snapshot.staleHeartbeatAt ?? 'none'})`,
                );
                channelWorkerManager?.workerChanged();
                if (!runtimeStartupSettled) writeChannelWorkerPidfile();
              },
              onStateChange: () => {
                channelWorkerManager?.workerChanged();
                if (!runtimeStartupSettled) writeChannelWorkerPidfile();
              },
              onLog: ({ stream, line, workspaceCwd }) => {
                const message =
                  workspaceInputs.length > 1
                    ? `channel worker [${workspaceCwd}] ${stream}: ${line}`
                    : `channel worker ${stream}: ${line}`;
                if (stream === 'stderr') daemonLog.warn(message);
                else daemonLog.info(message);
              },
            });
          channelWorkerManager = workerRuntime.createChannelWorkerManager({
            resolveGroups: (selection, operation) =>
              resolveRuntimeChannelGroups(selection, candidateApp, operation),
            createGroup,
            reserveLease: reserveChannelServicePidfile,
            releaseLease: () => {
              removeCurrentServePidfile();
              if (channelPidfileReserved) {
                throw new Error('Failed to release the channel service lease.');
              }
            },
            initialLeaseReserved: channelPidfileReserved,
            onCommittedSelection: (_selection, groups) => {
              channelWorkspaceGroups = groups;
              // The hosted channels are readable only after this commit, so
              // the alias-without-timer check has its first real chance here.
              //
              // 日本語
              // ホストするチャネルはこの確定の後でしか読めないので、「タイマーなしの別名」チェックが最初に本当に
              // 実行できる機会はここ。
              warnPrWatchWithoutTimer?.();
              channelOwnerHints = new Map([
                ...bootChannelOwnerHints,
                ...groups.flatMap((group) =>
                  group.selection.mode === 'names'
                    ? group.selection.names.map(
                        (name) => [name, group.workspaceCwd] as const,
                      )
                    : [],
                ),
              ]);
              channelWebhookConfigVersion += 1;
              refreshChannelWebhookConfigs?.();
            },
            onStateChange: () => {
              if (runtimeStartupSettled) writeChannelWorkerPidfile();
            },
          });
          return channelWorkerManager;
        })();
        channelWorkerManagerStarting = starting;
        void starting.then(
          () => {
            if (channelWorkerManagerStarting === starting) {
              channelWorkerManagerStarting = undefined;
            }
          },
          () => {
            if (channelWorkerManagerStarting === starting) {
              channelWorkerManagerStarting = undefined;
            }
          },
        );
        return starting;
      };
      const completeRuntimeStartup = async (
        candidateApp: Application,
      ): Promise<void> => {
        if (runtimeStartupSettled) return;
        runtimeApp = candidateApp;
        attachLiveDiscoveryControl(candidateApp);
        const acpHandle = candidateApp.locals?.['acpHandle'] as
          | AcpHttpHandle
          | undefined;
        attachAcpWsTransport(acpHandle);
        if (opts.channelSelection) {
          closeServerAfterChannelWorkerStartupFailure = true;
          let manager: ChannelWorkerManager | undefined;
          try {
            manager = await ensureChannelWorkerManager!();
            await manager.startInitial(opts.channelSelection);
          } catch (error) {
            if (!channelSelectionFromSettings || runtimeStartupSettled) {
              throw error;
            }
            closeServerAfterChannelWorkerStartupFailure = false;
            // Recorded before the names are discarded on the next line. This
            // branch keeps the daemon serving without the channels it was
            // configured to host, which is the shape a single-workspace
            // daemon fails in, so leaving it to the log alone is the gap this
            // record exists to close. An `all` selection carries no names to
            // attribute and stays log-only.
            //
            // 日本語
            // 次の行で名前が捨てられる前に記録する。この分岐では、デーモンはホストするよう設定されたチャネル無しで
            // 応答を続ける。これは単一ワークスペースのデーモンなら失敗していた形なので、ログだけに任せることこそ、
            // この記録が埋めるために存在する穴である。`all` 選択には帰属させる名前が無いので、ログのみのまま。
            if (opts.channelSelection?.mode === 'names') {
              const reported = channelStartupMessages(error);
              const message =
                error instanceof Error ? error.message : String(error);
              channelRestoreFailures.record(
                opts.channelSelection.names.flatMap((channel) => {
                  const owners = bootChannelClaimants.get(channel) ?? [
                    boundWorkspace,
                  ];
                  return owners.map((workspaceCwd) => ({
                    workspaceCwd,
                    channel,
                    message: reported.get(channel) ?? message,
                  }));
                }),
              );
            }
            opts.channelSelection = undefined;
            reportConfiguredChannelStartupFailure(error);
            try {
              if (manager) {
                await manager.stopSelection();
              } else {
                removeCurrentServePidfile();
                if (channelPidfileReserved) {
                  throw new Error(
                    'Failed to release the channel service lease.',
                  );
                }
              }
            } catch (cleanupError) {
              reportConfiguredChannelStartupFailure(cleanupError);
            }
          }
          if (runtimeStartupSettled) return;
        }
        if (runtimeStartupSettled) return;
        markServeAppStartupReady();
        await publishLiveDiscovery(candidateApp);
        runtimeStartupSettled = true;
        clearRuntimeStartupTimer();
        markRuntimeReady();
      };
      const scheduleWorkspaceMcpDiscoveryAfterPreheat = (
        app: Application,
      ): void => {
        if (runtimeStartupError !== undefined) {
          daemonLog.info(
            'workspace runtime ensure after preheat skipped: runtime startup failed',
          );
          return;
        }
        if (shuttingDown) {
          daemonLog.info(
            'workspace runtime ensure after preheat skipped: shutting down',
          );
          return;
        }
        const registry = app.locals?.['workspaceRegistry'] as
          | WorkspaceRegistry
          | undefined;
        const primaryEntry = registry?.primaryEntry;
        const runtime =
          primaryEntry?.state === 'active'
            ? primaryEntry.current?.runtime
            : undefined;
        if (!runtime) {
          daemonLog.info(
            'workspace runtime ensure after preheat skipped: no primary runtime',
          );
          return;
        }
        const coordinator =
          getWorkspaceRuntimeCoordinatorIfSupported?.(runtime);
        if (!coordinator) {
          daemonLog.info(
            'workspace runtime ensure after preheat skipped: ' +
              'workspace runtime lifecycle is not supported',
          );
          return;
        }
        void coordinator
          .ensure({ keepAliveMs: ENSURE_KEEP_ALIVE_MS })
          .catch((err) => {
            if (shuttingDown || runtimeStartupError !== undefined) {
              return;
            }
            daemonLog.warn(
              `workspace runtime ensure after preheat failed: ${deepestErrorMessage(err)}`,
            );
          });
      };
      const startBridgePreheat = (
        bridge: AcpSessionBridge,
        app: Application,
      ): void => {
        startup.preheat.status = 'running';
        const preheatStartedAt = performance.now();
        bridge
          .preheat()
          .then(() => {
            startup.preheat.status = 'succeeded';
            startup.preheat.durationMs = Math.round(
              performance.now() - preheatStartedAt,
            );
            scheduleWorkspaceMcpDiscoveryAfterPreheat(app);
          })
          .catch((err) => {
            const message = err instanceof Error ? err.message : String(err);
            startup.preheat.status = 'failed';
            startup.preheat.durationMs = Math.round(
              performance.now() - preheatStartedAt,
            );
            startup.preheat.error = message;
            writeStderrLine(
              `qwen serve: ACP preheat failed, will retry on first session: ${message}`,
            );
          });
      };
      const startRuntime = (): boolean => {
        if (runtimeStarting) return false;
        armRuntimeStartupTimer();
        clearRuntimeStartAfterHealthTimer();
        clearRuntimeStartFallbackTimer();
        runtimeStarting = buildRuntime()
          .then(async (runtime) => {
            if (runtimeStartupSettled) {
              disposeRuntimeAppResources(runtime.app);
              await shutdownBridgeAfterFailedStartup(runtime.bridge);
              return;
            }
            bridgeRef = runtime.bridge;
            runtimeAppForCleanup = runtime.app;
            if (shuttingDown) {
              await failRuntimeStartup(
                new Error('Daemon runtime stopped before mounting.'),
                runtime.bridge,
              );
              return;
            }
            if (shouldPreheat && runtime.bridge) {
              startBridgePreheat(runtime.bridge, runtime.app);
            }
            await completeRuntimeStartup(runtime.app);
          })
          .catch((err) => failRuntimeStartup(err));
        return true;
      };
      startRuntimeForRequest = startRuntime;
      const scheduleRuntimeStartFallback = (): void => {
        if (shuttingDown || runtimeStarting || runtimeStartFallbackTimer)
          return;
        daemonLog.info(
          `deferred runtime: scheduling fallback start in ${FAST_PATH_RUNTIME_START_FALLBACK_MS}ms`,
        );
        runtimeStartFallbackTimer = setTimeout(() => {
          runtimeStartFallbackTimer = undefined;
          if (shuttingDown) return;
          daemonLog.info('deferred runtime: fallback timer fired, starting');
          startRuntime();
        }, FAST_PATH_RUNTIME_START_FALLBACK_MS);
        runtimeStartFallbackTimer.unref();
      };
      startRuntimeAfterHealth = (): void => {
        if (shuttingDown || runtimeStarting || runtimeStartAfterHealthTimer) {
          return;
        }
        clearRuntimeStartFallbackTimer();
        daemonLog.info(
          `deferred runtime: health served, scheduling start in ${FAST_PATH_RUNTIME_START_AFTER_HEALTH_MS}ms`,
        );
        runtimeStartAfterHealthTimer = setTimeout(() => {
          runtimeStartAfterHealthTimer = undefined;
          if (shuttingDown) return;
          daemonLog.info('deferred runtime: health timer fired, starting');
          startRuntime();
        }, FAST_PATH_RUNTIME_START_AFTER_HEALTH_MS);
        runtimeStartAfterHealthTimer.unref();
      };

      // Forward declaration so handle.close can detach the listener after
      // drain completes. The handler is registered just before `resolve()`.
      //
      // 日本語
      // 前方宣言: handle.close がドレイン完了後にリスナーを外せるようにする。ハンドラーは `resolve()` の直前に登録される。
      // 【補足】SIGINT/SIGTERM/SIGHUP 受信時の処理。1 回目はグレースフルなドレイン（close()）、ドレイン中の 2 回目は強制終了。
      const onSignal = async (signal: NodeJS.Signals) => {
        if (shuttingDown) {
          // Second signal forces exit. During drain (up to
          // ~15s for a stuck child + the 5s force-close timer) an
          // operator's reflexive `^C^C` would otherwise be dropped.
          // Match standard daemon behavior (nginx, redis, etc.):
          // first signal = graceful drain; second = hard exit.
          //
          // Synchronously SIGKILL every live `qwen --acp`
          // child BEFORE `process.exit(1)`. Otherwise the daemon
          // vanishes but its child processes keep running with
          // dangling stdin/stdout pipes — visible as orphan
          // `qwen` processes in the operator's `ps` output.
          //
          // 日本語
          // 2 回目のシグナルで強制終了する。ドレイン中（詰まった子プロセスに最大約 15 秒 + 5 秒の強制クローズタイマー）は、
          // 運用者が反射的に押す `^C^C` が無視されてしまうので。標準的なデーモンの挙動（nginx、redis など）に合わせる:
          // 1 回目のシグナル = グレースフルなドレイン、2 回目 = 強制終了。
          //
          // `process.exit(1)` の「前に」、生きているすべての `qwen --acp` 子プロセスに同期的に SIGKILL を送る。
          // そうしないとデーモンは消えるのに、子プロセスは宙ぶらりんの stdin/stdout パイプを抱えたまま動き続け、
          // 運用者の `ps` 出力に孤児の `qwen` プロセスとして現れる。
          daemonLog.warn(`received ${signal} during drain — forcing exit`);
          removeDiscoveryRecord();
          try {
            managedProcessRegistry?.killAllSync();
            channelWorkerManager?.killAllSync();
            for (const runtimeBridge of getRuntimeBridgesForCleanup()) {
              runtimeBridge.killAllSync();
            }
          } catch (err) {
            daemonLog.error(
              'force-kill error',
              err instanceof Error ? err : null,
            );
          }
          await flushDaemonLogBounded(
            daemonLog,
            DAEMON_LOG_FORCED_FLUSH_BUDGET_MS,
          );
          process.exit(1);
          return;
        }
        if (!loggerPublished) {
          loggerSignalOwned = true;
          loggerLifecycle.signalOwned();
        }
        daemonLog.warn(`received ${signal}, draining`);
        try {
          await handle.close();
          process.exit(runtimeStartupError === undefined ? 0 : 1);
        } catch (err) {
          daemonLog.error('shutdown error', err instanceof Error ? err : null);
          if (hasRetryableChannelWorkerShutdownError(err)) {
            daemonLog.error(
              'refusing to exit while a channel worker or service lease remains; signal again to retry after the child exits (another signal during that retry forces exit)',
            );
            return;
          }
          await flushDaemonLogBounded(
            daemonLog,
            DAEMON_LOG_FORCED_FLUSH_BUDGET_MS,
          );
          process.exit(1);
        }
      };
      const onUncaughtExceptionMonitor = () => {
        if (
          process.listenerCount('uncaughtException') === 0 &&
          !channelWorkerManager?.state().enabled
        ) {
          removeCurrentServePidfile();
        }
      };

      const handle: RunHandle = {
        server,
        url,
        bridge: handleBridge,
        webShellMounted,
        resolvedToken: token,
        runtimeReady,
        getPrimaryWorkspaceRuntime: () => {
          const registry = runtimeApp?.locals?.['workspaceRegistry'] as
            | WorkspaceRegistry
            | undefined;
          const entry = registry?.primaryEntry;
          return entry?.state === 'active' ? entry.current?.runtime : undefined;
        },
        getLocalControl: () =>
          (runtimeApp ?? runtimeAppForCleanup)?.locals?.[
            'localControlService'
          ] as LocalControlService | undefined,
        close: () => {
          // Idempotent: cache the in-flight (or settled) close promise so
          // overlapping calls (e.g. test harness + signal handler firing
          // simultaneously) all observe the same drain cycle. Without this
          // each caller would arm its own force-close timer + invoke
          // bridge.shutdown / server.close redundantly.
          //
          // 日本語
          // 冪等性: 実行中（または完了済み）の close の Promise をキャッシュし、重なった呼び出し（例: テストハーネスと
          // シグナルハンドラーが同時に発火）がすべて同じドレインのサイクルを観測するようにする。これが無いと、
          // 呼び出し元ごとに強制クローズタイマーを仕掛け、bridge.shutdown / server.close を重複して呼んでしまう。
          if (closePromise) return closePromise;
          closePromise = new Promise<void>((res, rej) => {
            shuttingDown = true;
            liveDiscoveryShuttingDown = true;
            cancelLiveDiscoveryRetry();
            channelControlDraining = true;
            const initiallyMountedApp = runtimeApp ?? runtimeAppForCleanup;
            const beginRuntimeCoordinatorDrains = (
              app: typeof initiallyMountedApp,
            ): void => {
              const registry = app?.locals?.['workspaceRegistry'] as
                | WorkspaceRegistry
                | undefined;
              for (const workspaceRuntime of registry?.list() ?? []) {
                getWorkspaceRuntimeCoordinatorIfSupported?.(
                  workspaceRuntime,
                )?.beginDrain();
              }
            };
            beginRuntimeCoordinatorDrains(initiallyMountedApp);
            const initiallyMountedManagement = initiallyMountedApp?.locals?.[
              'workspaceManagementHandle'
            ] as { sealAndWait?: () => Promise<void> } | undefined;
            const initiallyMountedSessionMaintenance = initiallyMountedApp
              ?.locals?.['sessionArchiveCoordinator'] as
              | { sealMaintenanceAndWait?: () => Promise<void> }
              | undefined;
            const initiallyMountedConversationActivity = initiallyMountedApp
              ?.locals?.['conversationRuntimeActivity'] as
              | { sealAndWait?: () => Promise<void> }
              | undefined;
            // Calling an async function runs through its first await
            // synchronously. Seal an already-mounted runtime before close()
            // yields so no management request can enter the shutdown window.
            //
            // 日本語
            // async 関数の呼び出しは、最初の await までは同期的に実行される。close() が制御を手放す前に、既にマウント済みの
            // ランタイムを封印し、管理系リクエストがシャットダウンの時間窓に入り込めないようにする。
            const initialManagementWait =
              initiallyMountedManagement?.sealAndWait?.();
            const initiallyMountedLive = initiallyMountedApp?.locals as
              | { sealAndWaitLiveCoordinator?: () => Promise<void> }
              | undefined;
            const initialLiveWait =
              initiallyMountedLive?.sealAndWaitLiveCoordinator?.();
            const initialSessionMaintenanceWait =
              initiallyMountedSessionMaintenance?.sealMaintenanceAndWait?.();
            const initialConversationActivityWait =
              initiallyMountedConversationActivity?.sealAndWait?.();
            let processRegistryShutdown: Promise<Error | undefined> | undefined;
            const startProcessRegistryShutdown = () => {
              processRegistryShutdown ??= managedProcessRegistry
                ?.shutdown()
                .then(
                  () => undefined,
                  (error: unknown) =>
                    error instanceof Error ? error : new Error(String(error)),
                );
            };
            startProcessRegistryShutdown();
            clearRuntimeStartAfterHealthTimer();
            clearRuntimeStartFallbackTimer();
            cancelDeferredRuntimeStartup();
            drainPreTransportUpgrades?.();
            // NOTE: the shutdown signal handlers stay attached during the
            // drain so a second signal can take the explicit force-exit path
            // above. Detaching them up front would leave Node's default signal
            // behavior in charge and could orphan agent children. We detach
            // AFTER drain completes (`finish` below).
            //
            // 日本語
            // 注意: シャットダウン用のシグナルハンドラーはドレイン中も付けたままにし、2 回目のシグナルで上の明示的な
            // 強制終了経路をとれるようにする。最初に外してしまうと Node の既定のシグナル挙動に任されることになり、
            // エージェントの子プロセスを孤児にしかねない。外すのはドレイン完了「後」（下の `finish`）。

            // The shared lifecycle closes the listener in parallel with this
            // host drain, then releases Conversations ownership only after both
            // the listener callback and every child/bridge drain are proven.
            //
            // 日本語
            // 共有のライフサイクルは、このホストのドレインと並行してリスナーを閉じ、リスナーのコールバックと、すべての
            // 子プロセス/ブリッジのドレインの両方が完了したと確認できてから、Conversations の所有権を解放する。
            let settled = false;
            // Track bridge.shutdown failures so close()
            // doesn't silently report success when the bridge
            // teardown itself failed. The contract says "resolves
            // when the listener has fully closed and the bridge is
            // drained" — propagating the failure lets `onSignal`
            // exit 1 instead of 0, and lets embedders react.
            //
            // 日本語
            // bridge.shutdown の失敗を追跡し、ブリッジの後始末自体が失敗したのに close() が黙って成功を報告しないようにする。
            // 契約は「リスナーが完全に閉じ、ブリッジがドレインされたら解決する」— 失敗を伝播させることで、`onSignal` は
            // 0 ではなく 1 で終了でき、組み込み利用者も対応できる。
            let bridgeShutdownError: Error | undefined;
            let channelWorkerShutdownError: Error | undefined;
            const finish = (err?: Error | null) => {
              if (settled) return;
              settled = true;
              const accessLogController = (
                (runtimeApp ?? runtimeAppForCleanup)?.locals as
                  | AccessLogAppLocals
                  | undefined
              )?.[ACCESS_LOG_CONTROLLER_LOCAL];
              accessLogController?.sealAndFlushSuppressed();
              const preserveSignalHandlers =
                channelWorkerShutdownError !== undefined &&
                channelWorkerManager?.state().enabled === true;
              if (!preserveSignalHandlers) {
                process.removeListener('SIGINT', onSignal);
                process.removeListener('SIGTERM', onSignal);
                process.removeListener('SIGHUP', onSignal);
              }
              process.removeListener(
                'uncaughtExceptionMonitor',
                onUncaughtExceptionMonitor,
              );
              void (
                coreRuntimePromise
                  ? coreRuntimePromise.then((core) => core.shutdownTelemetry())
                  : Promise.resolve()
              )
                .catch((telemetryErr) => {
                  writeStderrLine(
                    `qwen serve: telemetry shutdown error: ${
                      telemetryErr instanceof Error
                        ? telemetryErr.message
                        : String(telemetryErr)
                    }`,
                  );
                })
                .finally(async () => {
                  // Server.close error takes precedence (operator-visible
                  // listener problem); fall back to the bridge error
                  // captured during shutdown if any.
                  //
                  // 日本語
                  // Server.close のエラーを優先する（運用者から見えるリスナーの問題）。無ければシャットダウン中に
                  // 捕捉したブリッジのエラーにフォールバックする。
                  let finalErr =
                    err ?? bridgeShutdownError ?? channelWorkerShutdownError;
                  const retryableChannelClose =
                    channelWorkerShutdownError !== undefined &&
                    channelWorkerManager?.state().enabled === true;
                  if (retryableChannelClose) {
                    const retryableError = channelWorkerShutdownError!;
                    await flushDaemonLogBounded(
                      daemonLog,
                      DAEMON_LOG_FORCED_FLUSH_BUDGET_MS,
                    );
                    closePromise = undefined;
                    shuttingDown = false;
                    channelControlDraining = false;
                    retryableChannelWorkerShutdownErrors.add(retryableError);
                    rej(retryableError);
                    return;
                  }
                  try {
                    await cleanupLiveDiscovery();
                  } catch (cleanupError) {
                    const normalizedCleanupError =
                      cleanupError instanceof Error
                        ? cleanupError
                        : new Error(String(cleanupError));
                    if (finalErr) {
                      writeDaemonLifecycleBestEffort(() => {
                        daemonLog.error(
                          'Live Host discovery cleanup failed during shutdown',
                          normalizedCleanupError,
                        );
                      });
                    }
                    finalErr ??= normalizedCleanupError;
                  }
                  if (loggerPublished || loggerSignalOwned) {
                    writeDaemonLifecycleBestEffort(() => {
                      if (finalErr) {
                        daemonLog.error('daemon shutdown incomplete', finalErr);
                      } else {
                        daemonLog.info('daemon stopped');
                      }
                    });
                    clearLoaderKeyRejectionReporterIfCurrent(
                      loaderRejectionReporter,
                    );
                    await daemonLog.close();
                  }
                  restoreScrubbedLoaderEnv();
                  restoreManagedRuntimeMarker();
                  if (finalErr) rej(finalErr);
                  else res();
                });
            };

            void (
              coreRuntimePromise
                ? coreRuntimePromise.then((core) => core.forceFlushMetrics())
                : Promise.resolve()
            ).catch((flushErr) => {
              daemonLog.warn(
                `pre-shutdown metrics flush failed: ${
                  flushErr instanceof Error
                    ? flushErr.message
                    : String(flushErr)
                }`,
              );
            });

            Promise.resolve()
              .then(async () => {
                await waitForRuntimeStartingForShutdown(
                  runtimeStarting,
                  daemonLog,
                );
                const appForCleanup = runtimeApp ?? runtimeAppForCleanup;
                await (
                  appForCleanup?.locals?.['cleanupDaemonUpdate'] as
                    | (() => Promise<void>)
                    | undefined
                )?.();
                const workspaceManagementHandle = appForCleanup?.locals?.[
                  'workspaceManagementHandle'
                ] as { sealAndWait?: () => Promise<void> } | undefined;
                const sessionMaintenance = appForCleanup?.locals?.[
                  'sessionArchiveCoordinator'
                ] as
                  | { sealMaintenanceAndWait?: () => Promise<void> }
                  | undefined;
                const conversationActivity = appForCleanup?.locals?.[
                  'conversationRuntimeActivity'
                ] as { sealAndWait?: () => Promise<void> } | undefined;
                await initialManagementWait;
                if (workspaceManagementHandle !== initiallyMountedManagement) {
                  await workspaceManagementHandle?.sealAndWait?.();
                }
                const liveLifecycleHandle = appForCleanup?.locals as
                  | { sealAndWaitLiveCoordinator?: () => Promise<void> }
                  | undefined;
                await initialLiveWait;
                if (liveLifecycleHandle !== initiallyMountedLive) {
                  await liveLifecycleHandle?.sealAndWaitLiveCoordinator?.();
                }
                await initialSessionMaintenanceWait;
                if (sessionMaintenance !== initiallyMountedSessionMaintenance) {
                  await sessionMaintenance?.sealMaintenanceAndWait?.();
                }
                await initialConversationActivityWait;
                if (
                  conversationActivity !== initiallyMountedConversationActivity
                ) {
                  await conversationActivity?.sealAndWait?.();
                }
                stopTrustPolicyMonitor(appForCleanup);
                const waitForTrustPolicyIdle = appForCleanup?.locals?.[
                  'waitForTrustPolicyIdle'
                ] as (() => Promise<void>) | undefined;
                await waitForTrustPolicyIdle?.().catch((err) => {
                  daemonLog.error(
                    'workspace trust reconciliation shutdown wait failed',
                    err instanceof Error ? err : null,
                  );
                });
                beginRuntimeCoordinatorDrains(appForCleanup);
                startProcessRegistryShutdown();
                disposeRuntimeAppResources(appForCleanup);
                disposeDaemonEventLoopMonitor();
                // Writer terminals are already in flight. Stop the worker
                // before tearing down the bridge state it is attached to.
                //
                // 日本語
                // ライター側の終端処理は既に進行中。ワーカーが接続しているブリッジの状態を取り壊す前に、ワーカーを停止する。
                if (channelWorkerManager) {
                  await channelWorkerManager.shutdown().catch((err) => {
                    daemonLog.error(
                      'channel worker stop error',
                      err instanceof Error ? err : null,
                    );
                    channelWorkerShutdownError =
                      err instanceof Error ? err : new Error(String(err));
                  });
                } else {
                  removeCurrentServePidfile();
                }
                const runtimeRemoval = appForCleanup?.locals?.[
                  'workspaceRuntimeRemoval'
                ] as WorkspaceRuntimeRemovalController | undefined;
                const workspaceRegistry = appForCleanup?.locals?.[
                  'workspaceRegistry'
                ] as WorkspaceRegistry | undefined;
                const managedRuntimeBridges = new Set<AcpSessionBridge>();
                if (runtimeRemoval && workspaceRegistry) {
                  const managedRuntimes = workspaceRegistry.listManaged();
                  for (const workspaceRuntime of managedRuntimes) {
                    managedRuntimeBridges.add(workspaceRuntime.bridge);
                  }
                  await Promise.all(
                    managedRuntimes.map((workspaceRuntime) =>
                      runtimeRemoval
                        .disposeRuntime(workspaceRuntime, 'daemon_shutdown')
                        .catch((err) => {
                          daemonLog.error(
                            'workspace runtime shutdown error',
                            err instanceof Error ? err : null,
                          );
                          bridgeShutdownError =
                            err instanceof Error ? err : new Error(String(err));
                          try {
                            workspaceRuntime.bridge.killAllSync();
                          } catch {
                            // Continue shutting down the remaining runtimes.
                            // 残りのランタイムのシャットダウンを続ける。
                          }
                        }),
                    ),
                  );
                }
                for (const bridgeForShutdown of getRuntimeBridgesForCleanup()) {
                  if (managedRuntimeBridges.has(bridgeForShutdown)) continue;
                  if (shutdownBridges.has(bridgeForShutdown)) continue;
                  shutdownBridges.add(bridgeForShutdown);
                  await bridgeForShutdown.shutdown().catch((err) => {
                    shutdownBridges.delete(bridgeForShutdown);
                    daemonLog.error(
                      'bridge shutdown error',
                      err instanceof Error ? err : null,
                    );
                    bridgeShutdownError =
                      err instanceof Error ? err : new Error(String(err));
                  });
                }
                const processRegistryError = await processRegistryShutdown;
                if (processRegistryError) {
                  daemonLog.error(
                    'ACP process registry shutdown error',
                    processRegistryError,
                  );
                  bridgeShutdownError ??= processRegistryError;
                }
              })
              .then(
                () => finish(),
                (error: unknown) =>
                  finish(
                    error instanceof Error ? error : new Error(String(error)),
                  ),
              );
          });
          return closePromise;
        },
      };
      closeHost = handle.close;
      handle.close = async () => {
        await serveAppLifecycle.close();
        removeDiscoveryRecord();
      };

      try {
        const resolved = resolveChannelWorkspaceGroupsAtListen();
        channelWorkspaceGroups = resolved?.groups;
        // Deferred-runtime listens commit the groups before this point; the
        // worker path commits later and re-runs the same one-shot check from
        // its callback.
        //
        // 日本語
        // 遅延ランタイムの listen では、この時点より前にグループが確定する。ワーカーの経路は後で確定し、
        // 自身のコールバックから同じ 1 回限りのチェックを再実行する。
        warnPrWatchWithoutTimer?.();
        if (resolved) {
          for (const skip of resolved.skipped) {
            const detail = sanitizeLogText(
              redactLogCredentials(skip.message),
              512,
            );
            writeStderrLine(
              `qwen serve: channel "${skip.channel}" was not restored: ${detail}`,
            );
            daemonLog.warn(`channel was not restored: ${detail}`, {
              code: skip.code,
              channel: skip.channel,
            });
            channelRestoreFailures.record(
              (bootChannelClaimants.get(skip.channel) ?? []).map(
                (workspaceCwd) => ({
                  workspaceCwd,
                  channel: skip.channel,
                  message: skip.message,
                }),
              ),
            );
          }
          if (resolved.skipped.length > 0) {
            // The committed selection has to name exactly what the groups
            // host: the worker manager, the service lease and
            // `/workspace/channel` all read it back, and a name nothing hosts
            // would report itself as enabled forever.
            //
            // 日本語
            // 確定済みの選択は、グループがホストするものをちょうど列挙していなければならない: ワーカーマネージャー、
            // サービスのリース、`/workspace/channel` はすべてそれを読み返すので、何もホストしていない名前は
            // 永遠に有効と報告され続けてしまう。
            const hosted = new Set(
              resolved.groups.flatMap((group) =>
                group.selection.mode === 'names' ? group.selection.names : [],
              ),
            );
            const remaining =
              opts.channelSelection?.mode === 'names'
                ? opts.channelSelection.names.filter((name) => hosted.has(name))
                : [];
            opts.channelSelection =
              remaining.length > 0
                ? { mode: 'names', names: remaining }
                : undefined;
            if (!opts.channelSelection) {
              channelWorkspaceGroups = undefined;
              removeCurrentServePidfile();
              reportConfiguredChannelStartupFailure(
                new Error('No configured channel could be hosted.'),
              );
            }
          }
        }
      } catch (err) {
        removeCurrentServePidfile();
        const error = err instanceof Error ? err : new Error(String(err));
        if (channelSelectionFromSettings) {
          opts.channelSelection = undefined;
          reportConfiguredChannelStartupFailure(error);
        } else {
          markServeAppStartupFailed(error);
          void serveAppLifecycle.close().then(
            () => reject(error),
            (closeError: unknown) =>
              reject(
                closeError instanceof Error
                  ? new AggregateError([error, closeError], error.message)
                  : error,
              ),
          );
          return;
        }
      }
      if (channelWorkspaceGroups) {
        for (const group of channelWorkspaceGroups) {
          daemonLog.info('channel worker group assigned', {
            workspace: group.workspaceCwd,
            channels:
              group.selection.mode === 'all' ? ['all'] : group.selection.names,
          });
        }
        if (opts.channelSelection?.mode === 'all') {
          writeStderrLine(
            channelSelectionFromSettings
              ? 'qwen serve: workspace serve.channels selection "all" is primary-workspace only; non-primary workspace channels are not hosted.'
              : 'qwen serve: --channel all is primary-workspace only; non-primary workspace channels are not hosted.',
          );
        }
      }
      writeStdoutLine(
        `qwen serve listening on ${url} (mode=${opts.mode}, ` +
          `workspace=${boundWorkspace})`,
      );
      try {
        const discoveryLogPath = daemonLog.getLogPath();
        discoveryRecordPath = writeDaemonDiscovery({
          v: DAEMON_DISCOVERY_VERSION,
          pid: process.pid,
          port: actualPort,
          hostname: opts.hostname,
          url: daemonDiscoveryUrl(url),
          workspaces: workspaceInputs.map((workspace) => workspace.cwd),
          startupWorkspaces: workspaceInputs
            .filter((workspace) => !workspace.removable)
            .map((workspace) => workspace.cwd),
          primaryWorkspace: boundWorkspace,
          conversationsDir: liveConversationWorkspace.rootPath,
          startedAt: new Date().toISOString(),
          auth: token ? 'bearer' : 'none',
          ...(generatedToken ? { tokenGenerated: true } : {}),
          web: opts.serveWebShell !== false,
          requireAuth: opts.requireAuth === true,
          ...(discoveryLogPath ? { logPath: discoveryLogPath } : {}),
          pidNamespace: currentPidNamespace(),
        });
        process.once('exit', removeDiscoveryRecord);
      } catch (err) {
        writeStderrLine(
          `qwen serve: could not write the daemon discovery record: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      // The quickstart block keys off the address the socket actually bound:
      // a DNS name that resolves to loopback binds loopback only, so its
      // addresses and QR would be undialable from anywhere else, while a
      // generated bearer is still printed because it is the operator's only
      // way in.
      //
      // 日本語
      // クイックスタート表示（接続方法の案内）は、ソケットが実際に bind したアドレスに基づく: ループバックに解決される
      // DNS 名はループバックにしか bind しないので、そのアドレスや QR コードは他のどこからも接続できない。一方、
      // 生成されたベアラートークンは運用者にとって唯一の入り口なので、それでも表示する。
      const boundAddress =
        typeof addr === 'object' && addr ? addr.address : opts.hostname;
      // The settings source is resolved here rather than in the yargs
      // command layer so the serve fast path (which never runs that
      // handler) honors serve.tokenQr identically. An explicit flag
      // (either polarity) wins over the setting; the setting applies
      // only when the flag was omitted.
      //
      // 日本語
      // settings の参照元は yargs のコマンド層ではなくここで解決するので、serve の fast path（そのハンドラーを
      // 決して実行しない）も serve.tokenQr を同じように尊重する。明示的なフラグ（どちらの極性でも）が設定より優先し、
      // 設定はフラグが省略された場合にのみ適用される。
      const settingTokenQr = bootSettings?.serve?.tokenQr;
      if (
        opts.tokenQr === undefined &&
        settingTokenQr !== undefined &&
        typeof settingTokenQr !== 'boolean'
      ) {
        // Validated here rather than in the shared settings reader:
        // throwing there would discard the whole summary — policy.* and
        // serve.channels with it, silently downgrading permission
        // mediation to its default — because of a display knob. Name the
        // field and its type, never the value: a malformed value may be a
        // literal token pasted into the setting, and a `${VAR}` placeholder
        // outside INTERNAL_SECRET_ENV_VARS is substituted before it reaches
        // here — echoing either would re-publish a live bearer into
        // captured stderr on every boot.
        //
        // 日本語
        // 共有の settings リーダーではなくここで検証する: そこで例外を投げると、表示用の設定項目 1 つのために要約全体
        // — policy.* や serve.channels も一緒に — が捨てられ、パーミッションの仲裁が黙って既定値に格下げされてしまう。
        // フィールド名と型は示すが、値は決して示さない: 不正な値は設定に貼り付けられたトークンそのものかもしれず、
        // INTERNAL_SECRET_ENV_VARS 以外の `${VAR}` プレースホルダーはここに届く前に置換される — どちらを出力しても、
        // 起動のたびに有効なベアラートークンを捕捉される stderr に再公開することになる。
        writeStderrLine(
          `qwen serve: serve.tokenQr must be a boolean; ignoring a ${typeof settingTokenQr} value.`,
        );
      }
      // A workspace settings file may carry serve.tokenQr, but only
      // operator-owned scopes may set it. The interactive CLI warns about
      // the drop via getSettingsWarnings; the serve fast path has no
      // LoadedSettings, so the one path that reads the key names it itself.
      //
      // 日本語
      // ワークスペースの settings ファイルが serve.tokenQr を含むことはあるが、それを設定できるのは運用者所有の
      // スコープだけ。対話型 CLI は getSettingsWarnings でその破棄を警告する。serve の fast path には LoadedSettings が
      // 無いので、このキーを読む唯一の経路が自らそれを名指しする。
      for (const ignoredKey of bootSettings?.ignoredWorkspaceKeys ?? []) {
        writeStderrLine(
          `qwen serve: ${ignoredKey} in workspace settings ` +
            `(${path.join(boundWorkspace, '.qwen', 'settings.json')}) is ` +
            'ignored; it is honored from user, system, and system-defaults ' +
            'scopes only.',
        );
      }
      // One resolved posture, not a requested/vetoed boolean pair whose two
      // falses mean opposite things: the veto is derived from the flag
      // alone, so a settings-level `false` only declines the opt-in and
      // leaves the default policy suppression in charge.
      //
      // 日本語
      // 要求/拒否の真偽値ペア（2 つの false が逆の意味を持つ）ではなく、解決済みの方針を 1 つにする: 拒否はフラグだけから
      // 導出されるので、settings レベルの `false` はオプトインを断るだけで、既定の抑制方針がそのまま有効になる。
      const tokenQrMode =
        opts.tokenQr === false
          ? ('veto' as const)
          : opts.tokenQr === true || settingTokenQr === true
            ? ('force' as const)
            : ('policy' as const);
      // Name why a requested QR cannot print instead of discarding the
      // request silently — the same silent-no-op shape this flag exists to
      // remove. Outside the `if (token)` block on purpose: a loopback bind
      // with no bearer is the commonest inert case, and it must be reported
      // too.
      //
      // 日本語
      // 要求された QR を表示できない理由を、要求を黙って捨てるのではなく名指しする — 黙って何もしない形こそ、
      // このフラグがなくすために存在するもの。意図的に `if (token)` ブロックの外にある: ベアラーの無いループバック bind が
      // 最もよくある無効なケースで、それも報告しなければならない。
      const tokenQrNoEffect = tokenQrNoEffectReason({
        requested: tokenQrMode === 'force',
        webShellMounted,
        boundAddress,
        generated: generatedToken,
      });
      if (tokenQrNoEffect) writeStderrLine(tokenQrNoEffect);
      if (token) {
        void printRemoteQuickstart({
          bind: opts.hostname,
          boundAddress,
          port: actualPort,
          tls: Boolean(tlsOptions),
          token,
          generated: generatedToken,
          web: webShellMounted,
          tokenQrMode,
        });
      }
      // Operator log on stderr too (systemd/docker/k8s default
      // captures only stderr for service diagnostics, and the
      // workspace= breadcrumb is the single piece of information
      // operators need most when triaging migration issues —
      // "did the daemon bind to the right workspace?"). The stdout
      // line above stays put so integration tests + scripts that
      // parse stdout for the listening URL keep working;
      // `JSON.stringify(boundWorkspace)` quotes the value
      // symmetrically with the workspace_mismatch log (defends
      // against control-char log injection if `boundWorkspace`
      // somehow contained one — operator-controlled today, but
      // cheap defense-in-depth).
      //
      // 日本語
      // 運用ログを stderr にも出す（systemd/docker/k8s は既定でサービス診断用に stderr しか捕捉せず、workspace= の
      // 目印は、移行時の問題を切り分ける運用者が最も必要とする 1 つの情報 —「デーモンは正しいワークスペースに
      // bind したか？」）。上の stdout の行はそのまま残し、stdout から listen 中の URL をパースする統合テストや
      // スクリプトが動き続けるようにする。`JSON.stringify(boundWorkspace)` は workspace_mismatch のログと対称に値を
      // 引用符で囲む（`boundWorkspace` に万一制御文字が含まれていた場合のログインジェクション対策 —
      // 現状は運用者が制御する値だが、安価な多層防御）。
      writeStderrLine(
        `qwen serve: bound to workspace ${JSON.stringify(boundWorkspace)}`,
      );
      writeStderrLine(
        `qwen serve: startup timing: processToListenMs=${startup.processToListenMs} ` +
          `runQwenServeToListenMs=${startup.runQwenServeToListenMs}`,
      );
      if (!token) {
        writeStderrLine(
          `qwen serve: trusted loopback mode; local callers have full API ` +
            `access without bearer authentication, including code execution ` +
            `as the daemon user. Use --require-auth with ` +
            `${QWEN_SERVER_TOKEN_ENV} on shared or untrusted hosts.`,
        );
        if (opts.clientMcpOverWs === true) {
          writeStderrLine(
            `qwen serve: client-hosted MCP tools are accepted over the WebSocket without auth. ` +
              `Set ${QWEN_SERVE_CLIENT_MCP_OVER_WS_ENV}=0 to disable.`,
          );
        }
      } else if (opts.requireAuth) {
        // The boot check above guarantees `token` is set whenever
        // `--require-auth` is on, so this branch only fires alongside
        // a successfully-authenticated daemon. The log line lets
        // operators confirm the hardening is active without parsing
        // `/capabilities` (and is a useful breadcrumb when triaging
        // "why is loopback returning 401" tickets).
        //
        // 日本語
        // 上の起動時チェックにより、`--require-auth` が有効なら必ず `token` が設定されているので、この分岐は認証が
        // 正しく機能するデーモンでのみ実行される。このログ行により、運用者は `/capabilities` をパースせずに
        // 堅牢化が有効なことを確認でき、「なぜループバックが 401 を返すのか」という問い合わせの切り分けにも役立つ。
        writeStderrLine(
          'qwen serve: --require-auth enabled (bearer token mandatory ' +
            'on every route, including loopback /health).',
        );
      }
      writeStderrLine(
        `qwen serve: manage this daemon with \`qwen daemon status\`, ` +
          `\`qwen daemon logs --port ${actualPort} --follow\`, or ` +
          `\`qwen daemon stop --port ${actualPort}\`.`,
      );

      if (deps.installSignalHandlers !== false) {
        process.on('SIGINT', onSignal);
        process.on('SIGTERM', onSignal);
        process.on('SIGHUP', onSignal);
      }
      process.on('uncaughtExceptionMonitor', onUncaughtExceptionMonitor);

      // The per-attempt boot-error listener was removed by handleListening.
      // Keep the lifecycle listener and add persistent runtime diagnostics.
      //
      // 日本語
      // 試行ごとの起動エラー用リスナーは handleListening が取り除いた。ライフサイクル用のリスナーは残し、
      // 永続的なランタイム診断を追加する。
      server.on('error', (err) => {
        daemonLog.error('server error', err instanceof Error ? err : null);
      });
      // A failed runtime start is terminal either way. A launcher waiting for
      // the child (the deferred fast path, `qwen daemon start`) learns it from
      // this marker; without one it would only see the published listener and
      // report a daemon that is already past the point of serving.
      //
      // 日本語
      // ランタイムの起動失敗はどちらにせよ終端的。子プロセスを待つランチャー（遅延 fast path、`qwen daemon start`）は
      // このマーカーでそれを知る。マーカーが無いと、公開済みのリスナーだけを見て、もう応答できる段階を過ぎた
      // デーモンを報告してしまう。
      process.on('exit', () => {
        if (runtimeStartupError !== undefined && !process.exitCode) {
          process.exitCode = 1;
        }
      });
      const preparedRuntimeApp = runtimeApp ?? runtimeAppForCleanup;
      if (preparedRuntimeApp && bridgeRef && deps.bridge) {
        runtimeApp ??= preparedRuntimeApp;
        attachLiveDiscoveryControl(preparedRuntimeApp);
        if (shouldPreheat) {
          startBridgePreheat(bridgeRef, preparedRuntimeApp);
        }
        if (opts.channelSelection && !runtimeStartupSettled) {
          armRuntimeStartupTimer();
          runtimeStarting = completeRuntimeStartup(preparedRuntimeApp).catch(
            (err) => failRuntimeStartup(err, bridgeRef),
          );
        } else {
          const acpHandle = preparedRuntimeApp.locals?.['acpHandle'] as
            | AcpHttpHandle
            | undefined;
          attachAcpWsTransport(acpHandle);
          markServeAppStartupReady();
          void publishLiveDiscovery(preparedRuntimeApp);
          if (!runtimeStartupSettled) {
            runtimeStartupSettled = true;
            clearRuntimeStartupTimer();
            markRuntimeReady();
          }
        }
      } else if (deferRuntimeUntilFirstHealth) {
        scheduleRuntimeStartFallback();
      } else {
        startRuntime();
      }

      if (deps.resolveOnListen) {
        loggerPublished = true;
        loggerLifecycle.published();
        void (liveDiscoveryPublish ?? Promise.resolve()).then(() =>
          resolve(handle),
        );
      } else {
        void runtimeReady.then(
          async () => {
            await liveDiscoveryPublish;
            loggerPublished = true;
            loggerLifecycle.published();
            resolve(handle);
          },
          (err) => {
            void handle.close().then(
              () => {
                reject(err instanceof Error ? err : new Error(String(err)));
              },
              (closeErr) => {
                writeDaemonLifecycleBestEffort(() =>
                  daemonLog.error(
                    'shutdown after runtime startup error failed',
                    closeErr instanceof Error ? closeErr : null,
                  ),
                );
                if (hasRetryableChannelWorkerShutdownError(closeErr)) {
                  writeDaemonLifecycleBestEffort(() =>
                    daemonLog.error(
                      'runtime startup failed, but qwen serve remains alive to retain the channel service lease until worker exit is confirmed',
                    ),
                  );
                  return;
                }
                reject(err instanceof Error ? err : new Error(String(err)));
              },
            );
          },
        );
      }
    };
    // Late-assigned where the pre-transport upgrade park is set up below
    // (close() is defined on the handle first): close() drains the park so an
    // upgrade-detached socket cannot hold the listener open.
    //
    // 日本語
    // 下でトランスポート前のアップグレード保留を設定する箇所で後から代入される（close() はハンドル上に先に定義される）。
    // close() は保留を排出し、アップグレードで切り離されたソケットがリスナーを開いたままにしないようにする。
    let drainPreTransportUpgrades: (() => void) | undefined = undefined;
    let server: Server;
    if (tlsOptions) {
      try {
        server = https.createServer(tlsOptions, app);
      } catch (err) {
        // createSecureContext throws a raw OpenSSL string (e.g.
        // "error:0B080074:...key values mismatch") when cert/key don't pair.
        // Wrap it so the operator gets the same actionable framing as the
        // --tls-cert/--tls-key read errors above.
        //
        // 日本語
        // 証明書と鍵が対応しないと、createSecureContext は生の OpenSSL の文字列（例:
        // "error:0B080074:...key values mismatch"）を投げる。それを包み、上の --tls-cert/--tls-key の読み取りエラーと
        // 同じ対処可能な形のメッセージを運用者に示す。
        reject(
          new Error(
            `--tls-cert "${opts.tlsCert}" and --tls-key "${opts.tlsKey}" ` +
              `could not be loaded (do they match?): ` +
              `${err instanceof Error ? err.message : String(err)}`,
          ),
        );
        return;
      }
    } else {
      server = deps.httpServerFactory?.(app) ?? createServer(app);
    }
    // TCP keepalive on every accepted socket; the LAN listeners register
    // the same helper. Boundary with the SSE writer-stall reaper: see
    // socket-keepalive.ts.
    //
    // 日本語
    // 受け付けたすべてのソケットで TCP keepalive を有効にする。LAN 用リスナーも同じヘルパーを登録する。
    // SSE ライターの停滞回収（stall reaper）との境界については socket-keepalive.ts を参照。
    enableSocketKeepalive(server);
    serveAppLifecycle.bindServer(server, {
      startupReady: serveAppStartupReady,
      drainHost: () => {
        if (closeHost) return closeHost();
        if (!server.listening) return Promise.resolve();
        return new Promise<void>((resolve, rejectClose) => {
          server.close((error) => {
            if (error) rejectClose(error);
            else resolve();
          });
        });
      },
    });

    // A deferred boot (deferRuntimeUntilFirstHealth) listens before the
    // runtime app — and its ACP WebSocket transport — exists. With no
    // 'upgrade' listener registered yet, Node routes an upgrade request to
    // Express as a plain GET, which the delegating app holds until the
    // runtime is ready and then forwards to the SSE GET handler: the client
    // sees a misleading 406 instead of a socket. Park early upgrades here
    // and replay them once the runtime settles with a transport attached —
    // the same settle boundary the delegating app's REST hold waits on.
    // Unlike the REST hold this parks pre-auth (the replayed handshake
    // re-authenticates in the acp-http listener), so the queue is capped and
    // sockets whose peer went away are evicted. Once startup settles or
    // fails without a transport the answer is a terminal 503, and a runtime
    // that settles without a transport (handle-less app) restores the
    // Express fall-through for later upgrades.
    //
    // 日本語
    // 遅延起動（deferRuntimeUntilFirstHealth）では、ランタイムアプリ — とその ACP WebSocket トランスポート — が存在する
    // 前に listen する。'upgrade' リスナーがまだ登録されていないと、Node はアップグレード要求を通常の GET として
    // Express に回し、デリゲーティングアプリはランタイムの準備ができるまでそれを保持してから SSE の GET ハンドラーへ
    // 転送する: クライアントはソケットではなく誤解を招く 406 を受け取ることになる。早すぎるアップグレードはここで保留し、
    // トランスポートが付いた状態でランタイムが落ち着いたら再生する — デリゲーティングアプリの REST 保留が待つのと
    // 同じ確定境界。REST 保留と違い、これは認証前に保留する（再生されたハンドシェイクは acp-http リスナーで再認証される）
    // ので、キューには上限があり、相手がいなくなったソケットは追い出される。トランスポートなしで起動が確定または失敗
    // したら応答は終端的な 503 で、トランスポートなしで落ち着いたランタイム（ハンドルを持たないアプリ）は、以後の
    // アップグレードのために Express へのフォールスルーを元に戻す。
    // 【補足】WebSocket は HTTP の Upgrade ヘッダーで開始するため、Node では 'upgrade' イベントで扱う。
    const preTransportUpgrades: Array<{
      req: IncomingMessage;
      socket: Duplex;
      head: Buffer;
      detach: () => void;
    }> = [];
    let acpWsTransportAttached = false;
    let preTransportUpgradeGateClosed = false;
    const dropPreTransportUpgrade = (socket: Duplex): void => {
      const index = preTransportUpgrades.findIndex(
        (queued) => queued.socket === socket,
      );
      if (index !== -1) preTransportUpgrades.splice(index, 1);
    };
    const answerPreTransportUpgrade503 = (
      socket: Duplex,
      retryable: boolean,
    ): void => {
      // Retry-After only while the daemon may still finish booting (queue
      // overflow); the settle/failure flushes are terminal — this process
      // never retries the runtime startup.
      // Gate-closed and overflow answers reach sockets that never entered
      // the park, so they carry no error sink; attach one before writing so
      // a peer that resets instead of reading the answer cannot surface an
      // uncaught ECONNRESET (a TLS socket's write flushes asynchronously, so
      // the window is real there even though a plain-HTTP same-tick
      // write+destroy does not reproduce it).
      //
      // 日本語
      // Retry-After は、デーモンがまだ起動を完了しうる間（キューのあふれ）だけ付ける。確定/失敗時の一斉応答は終端的 —
      // このプロセスはランタイムの起動を決して再試行しない。
      // ゲートが閉じた後やあふれ時の応答は、保留に一度も入らなかったソケットに届くので、エラーの受け口を持たない。
      // 書き込む前にそれを付け、応答を読まずにリセットする相手が未捕捉の ECONNRESET を発生させないようにする
      // （TLS ソケットの書き込みは非同期に送出されるので、平文 HTTP の同一ティックでの write+destroy では再現しなくても、
      // そこでは時間窓が実在する）。
      socket.once('error', () => {});
      socket.write(
        retryable
          ? 'HTTP/1.1 503 Service Unavailable\r\nRetry-After: 1\r\n\r\n'
          : 'HTTP/1.1 503 Service Unavailable\r\n\r\n',
      );
      socket.destroy();
    };
    const releasePreTransportUpgrades = (): void => {
      const queued = preTransportUpgrades.splice(0);
      let rejected = 0;
      for (const { req, socket, head, detach } of queued) {
        detach();
        if (socket.destroyed) continue;
        if (acpWsTransportAttached) {
          // 'upgrade' listeners run in registration order: this guard is
          // first and returns immediately once the transport is attached,
          // so the acp-http listener performs the real upgrade (auth, path
          // routing, handshake) exactly as for a direct arrival.
          //
          // 日本語
          // 'upgrade' リスナーは登録順に実行される: このガードが最初で、トランスポートが付いた後はすぐに return するので、
          // 直接届いた場合と全く同じように acp-http リスナーが本当のアップグレード（認証、パスのルーティング、
          // ハンドシェイク）を行う。
          server.emit('upgrade', req, socket, head);
        } else {
          rejected += 1;
          answerPreTransportUpgrade503(socket, false);
        }
      }
      if (rejected > 0) {
        daemonLog.warn(
          `deferred runtime: answered ${rejected} parked upgrade(s) with ` +
            '503 (no ACP transport attached)',
        );
      }
    };
    const attachAcpWsTransport = (
      acpHandle: AcpHttpHandle | undefined,
    ): void => {
      if (!acpHandle || acpWsTransportAttached) return;
      acpHandle.attachServer(server);
      acpWsTransportAttached = true;
      // Parked upgrades are deliberately not released here: attach precedes
      // channel-worker startup in completeRuntimeStartup, and the REST hold
      // ends only when runtimeReady settles. The runtimeReady handlers below
      // release the queue, keeping WS clients on the same settle boundary.
      //
      // 日本語
      // 保留中のアップグレードは意図的にここでは解放しない: completeRuntimeStartup ではトランスポートの接続が
      // チャネルワーカーの起動より先に行われ、REST の保留は runtimeReady が確定したときにのみ終わる。下の runtimeReady の
      // ハンドラーがキューを解放し、WS クライアントを同じ確定境界に保つ。
    };
    const preTransportUpgradeGuard = (
      req: IncomingMessage,
      socket: Duplex,
      head: Buffer,
    ): void => {
      if (acpWsTransportAttached) return;
      if (preTransportUpgradeGateClosed) {
        answerPreTransportUpgrade503(socket, false);
        return;
      }
      if (preTransportUpgrades.length >= PRE_TRANSPORT_UPGRADE_HOLD_MAX) {
        answerPreTransportUpgrade503(socket, true);
        return;
      }
      // Node detaches its own error handling before emitting 'upgrade', so
      // without these sinks a peer that resets or abandons a parked socket
      // would surface as an uncaught ECONNRESET and take the daemon down.
      //
      // 日本語
      // Node は 'upgrade' を発行する前に自身のエラー処理を外すので、これらの受け口が無いと、保留中のソケットを
      // リセットまたは放棄した相手が未捕捉の ECONNRESET として表面化し、デーモンを落としてしまう。
      const dropAndDestroy = (): void => {
        dropPreTransportUpgrade(socket);
        socket.destroy();
      };
      const drop = (): void => dropPreTransportUpgrade(socket);
      const entry = { req, socket, head, detach: (): void => {} };
      // The upgrade path leaves the socket neither flowing nor paused, so an
      // unread byte would stall FIN/RST delivery and the eviction above would
      // never fire. Keep reading while parked: bytes accumulate into the
      // entry's head (they are a pipelined first frame, replayed in order),
      // and a peer that floods past the cap is dropped.
      //
      // 日本語
      // アップグレードの経路ではソケットは流れて（flowing）も一時停止（paused）してもいない状態になるので、読まれない
      // バイトがあると FIN/RST の配送が止まり、上の追い出しが発火しなくなる。保留中も読み続ける: バイトはエントリの
      // head に蓄積され（パイプライン化された最初のフレームとして順に再生される）、上限を超えて大量送信する相手は落とす。
      const accumulate = (chunk: Buffer): void => {
        if (
          entry.head.byteLength + chunk.byteLength <=
          PRE_TRANSPORT_UPGRADE_HEAD_MAX
        ) {
          entry.head = Buffer.concat([entry.head, chunk]);
        } else {
          dropAndDestroy();
        }
      };
      const detach = (): void => {
        socket.removeListener('data', accumulate);
        socket.removeListener('error', dropAndDestroy);
        socket.removeListener('end', dropAndDestroy);
        socket.removeListener('close', drop);
      };
      entry.detach = detach;
      socket.on('data', accumulate);
      socket.once('error', dropAndDestroy);
      socket.once('end', dropAndDestroy);
      socket.once('close', drop);
      preTransportUpgrades.push(entry);
      daemonLog.info(
        `deferred runtime: parked pre-transport upgrade ${
          req.url?.split('?', 1)[0] ?? '/'
        } from ${
          (socket as { remoteAddress?: string }).remoteAddress ?? 'unknown'
        } (${preTransportUpgrades.length} held)`,
      );
      // A socket opened before any REST request must still force the
      // deferred runtime up, same as the delegating app's start-on-request.
      //
      // 日本語
      // REST リクエストより前に開かれたソケットでも、デリゲーティングアプリの「リクエスト時に起動」と同様に、
      // 遅延ランタイムの起動を促さなければならない。
      if (!runtimeStartupSettled) startRuntimeForRequest?.();
    };
    server.on('upgrade', preTransportUpgradeGuard);
    drainPreTransportUpgrades = () => {
      preTransportUpgradeGateClosed = true;
      const queued = preTransportUpgrades.splice(0);
      for (const { socket, detach } of queued) {
        detach();
        if (socket.destroyed) continue;
        answerPreTransportUpgrade503(socket, false);
      }
    };
    void runtimeReady.then(
      () => {
        // A runtime that settles without a transport (handle-less app:
        // hosted-harness profile, QWEN_SERVE_ACP_HTTP=0) must keep the
        // Express fall-through its routes already expose (hidden 404, SSE
        // 406), so the guard steps aside for later upgrades. Upgrades that
        // raced the startup window still get the gate's terminal 503.
        //
        // 日本語
        // トランスポートなしで落ち着いたランタイム（ハンドルを持たないアプリ: hosted-harness プロファイル、
        // QWEN_SERVE_ACP_HTTP=0）は、そのルートが既に公開している Express へのフォールスルー（隠しの 404、SSE の 406）を
        // 保たねばならないので、以後のアップグレードではガードは脇に退く。起動の時間窓と競合したアップグレードには、
        // 引き続きゲートの終端的な 503 を返す。
        const acpHandle = (runtimeApp ?? runtimeAppForCleanup)?.locals?.[
          'acpHandle'
        ] as AcpHttpHandle | undefined;
        if (!acpHandle) {
          server.removeListener('upgrade', preTransportUpgradeGuard);
          daemonLog.info(
            'deferred runtime: settled without an ACP transport, ' +
              'restoring Express upgrade fall-through',
          );
        }
        preTransportUpgradeGateClosed = true;
        releasePreTransportUpgrades();
      },
      () => {
        // failRuntimeStartup has already disposed the runtime app, which
        // removes the transport listener the latch vouches for. Re-derive
        // the latch from the actual listener count — this server also hosts
        // the guard, so an attached transport means more than one 'upgrade'
        // listener — so the release below answers parked upgrades instead of
        // emitting them into a void, and the guard's attached-check stops
        // swallowing later upgrades.
        //
        // 日本語
        // failRuntimeStartup は既にランタイムアプリを破棄しており、それはラッチ（acpWsTransportAttached）が保証する
        // トランスポートのリスナーを取り除く。実際のリスナー数からラッチを導き直す — このサーバーはガードもホストして
        // いるので、トランスポートが付いていれば 'upgrade' リスナーは 2 つ以上ある — これにより下の解放は、保留中の
        // アップグレードを虚空に発行するのではなく応答し、ガードの接続チェックが以後のアップグレードを飲み込むのをやめる。
        if (acpWsTransportAttached && server.listenerCount('upgrade') < 2) {
          acpWsTransportAttached = false;
        }
        // A failed startup never retries (runtimeStarting is never reset),
        // so a handle-less configuration must not keep the raw gate: it
        // would answer every upgrade pre-auth for the rest of the process
        // lifetime. The app-local handle cannot decide here — a failed
        // buildRuntime leaves both runtimeApp and runtimeAppForCleanup
        // undefined — so mirror the boot-time mount condition instead.
        //
        // 日本語
        // 失敗した起動は決して再試行されない（runtimeStarting は決してリセットされない）ので、ハンドルを持たない構成が
        // 生のゲートを保ち続けてはならない: プロセスの残りの寿命の間、すべてのアップグレードに認証前に応答してしまう。
        // アプリ固有のハンドルではここで判断できない — 失敗した buildRuntime は runtimeApp と runtimeAppForCleanup の
        // 両方を undefined のままにする — ので、代わりに起動時のマウント条件を再現する。
        if (
          opts.profile === 'hosted-harness' ||
          !resolveAcpHttpEnabled(daemonRuntimeBaseEnv)
        ) {
          server.removeListener('upgrade', preTransportUpgradeGuard);
          daemonLog.info(
            'deferred runtime: startup failed without an ACP transport, ' +
              'restoring Express upgrade fall-through',
          );
        }
        preTransportUpgradeGateClosed = true;
        releasePreTransportUpgrades();
      },
    );

    // 【補足】指定ポートで listen を試みる。EADDRINUSE（ポート使用中）なら次のポート（+1）で再試行し、
    // MAX_PORT_ATTEMPTS を超えたら reject。ただし --port 0（OS に任せる）や hosted-harness プロファイルでは
    // ポートを移動しない。信頼ループバックモードで実際の bind 先がループバック外なら起動を拒否する。
    const tryListen = (attemptPort: number, attempt: number): void => {
      const handleListening = (): void => {
        server.removeListener('error', handleError);
        const address = server.address();
        if (
          trustedLoopbackMode &&
          (typeof address !== 'object' ||
            address === null ||
            !isLoopbackAddress(address.address))
        ) {
          const resolvedAddress =
            typeof address === 'object' && address !== null
              ? address.address
              : String(address);
          const error = new Error(
            `Refusing trusted-loopback mode because ${opts.hostname} ` +
              `bound to non-loopback address ${resolvedAddress}. Set ` +
              `${QWEN_SERVER_TOKEN_ENV} or pass --token, or bind to an ` +
              `explicit loopback address.`,
          );
          removeCurrentServePidfile();
          markServeAppStartupFailed(error);
          void serveAppLifecycle.close().then(
            () => reject(error),
            (closeError: unknown) =>
              reject(
                closeError instanceof Error
                  ? new AggregateError([error, closeError], error.message)
                  : error,
              ),
          );
          return;
        }
        onListening();
      };
      const handleError = (err: NodeJS.ErrnoException): void => {
        server.removeListener('listening', handleListening);
        const nextPort = attemptPort + 1;
        // The control plane names the Hosted Harness by its exact port, so a
        // moved Harness would start while no Session could reach it.
        //
        // 日本語
        // コントロールプレーンは Hosted Harness を正確なポート番号で指定するので、ポートが移動した Harness は
        // 起動しても、どのセッションからも到達できなくなる。
        if (err.code === 'EADDRINUSE' && opts.profile === 'hosted-harness') {
          writeStderrLine(
            `qwen serve: port ${attemptPort} is in use; --profile hosted-harness does not move to another port`,
          );
        } else if (
          err.code === 'EADDRINUSE' &&
          opts.port !== 0 &&
          nextPort <= 65535 &&
          attempt < MAX_PORT_ATTEMPTS - 1
        ) {
          writeStderrLine(
            `qwen serve: port ${attemptPort} is in use, trying ${nextPort}...`,
          );
          tryListen(nextPort, attempt + 1);
          return;
        }
        if (err.code === 'EADDRINUSE' && attempt > 0) {
          writeStderrLine(
            `qwen serve: all ports ${opts.port}–${attemptPort} are in use`,
          );
        }
        removeCurrentServePidfile();
        markServeAppStartupFailed(err);
        void serveAppLifecycle.close().then(
          () => reject(err),
          (closeError: unknown) =>
            reject(
              closeError instanceof Error
                ? new AggregateError([err, closeError], err.message)
                : err,
            ),
        );
      };
      try {
        server.once('listening', handleListening);
        server.once('error', handleError);
        server.listen(attemptPort, listenHostname);
      } catch (err) {
        // Synchronous listen failure (e.g. invalid address) — not
        // recoverable via port bump.
        //
        // 日本語
        // 同期的な listen の失敗（例: 不正なアドレス）— ポート番号を上げても回復できない。
        removeCurrentServePidfile();
        server.removeListener('listening', handleListening);
        server.removeListener('error', handleError);
        const error = err instanceof Error ? err : new Error(String(err));
        markServeAppStartupFailed(error);
        void serveAppLifecycle.close().then(
          () => reject(error),
          (closeError: unknown) =>
            reject(
              closeError instanceof Error
                ? new AggregateError([error, closeError], error.message)
                : error,
            ),
        );
        return;
      }
    };

    tryListen(opts.port, 0);
  });
}
