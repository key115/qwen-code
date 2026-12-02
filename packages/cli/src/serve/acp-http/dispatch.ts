/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンの ACP-over-HTTP（`/acp` エンドポイント）で
// 受信した JSON-RPC メッセージを解釈し、`HttpAcpBridge`（ACP 子プロセスとの橋渡し役）や
// ワークスペースサービスの呼び出しへ振り分ける「ディスパッチャ」本体。
// - 中心は `AcpDispatcher` クラス。`handle()` → `handleInRuntime()` の巨大な switch で
//   ACP 標準メソッド（session/new, session/prompt など）と Qwen 独自拡張（`_qwen/...`）を処理する。
// - 応答は POST の HTTP レスポンスではなく、接続単位/セッション単位の長寿命ストリーム
//   （SSE または WebSocket）へ非同期に送られる（POST 自体は 202 を返すだけ）。
// - `pumpSessionEvents()` / `translateEvent()` はブリッジ側のイベント（BridgeEvent）を
//   JSON-RPC 通知/リクエストに変換してセッションストリームへ流す逆方向の処理。
// - `toRpcError()` は例外を JSON-RPC エラー（code + message + data.httpStatus）へ写像する。
// 主な呼び出し元: packages/cli/src/serve/acp-http/index.ts（`new AcpDispatcher(...)` を生成し
// POST /acp と GET /acp のルートから handle()/pumpSessionEvents() を呼ぶ）。
// 関連: ./connection-registry.ts（接続・保留中リクエスト管理）、./json-rpc.ts（フレーム生成）、
// REST 版の同等ルート（packages/cli/src/serve/routes/*, server.ts）と挙動を揃える「パリティ」が随所で意識されている。

import {
  parseSessionStartupConfig,
  isSessionStartupConfigError,
} from '@qwen-code/acp-bridge/sessionStartupConfig';
import {
  isValidCronTaskRoutingId,
  MAX_CRON_TASK_ROUTING_ID_LENGTH,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  APPROVAL_MODES,
  type ApprovalMode,
  BTW_MAX_INPUT_LENGTH,
  createDebugLogger,
  GROUP_COLOR_OPTIONS,
  Storage,
  SessionService,
  SessionOrganizationError,
  SessionIdCaseConflictError,
  SESSION_WRITER_RPC_CODES,
  type SessionGroupColor,
  type SessionGroupPresetColor,
  BuiltinAgentRegistry,
  SubagentError,
  WorkspaceMemoryFileTooLargeError,
  WorkspaceMemoryWriteTimeoutError,
  writeWorkspaceContextFile,
  readSessionPrs,
  toSessionPrInfo,
  upsertSessionPr,
  isSessionPrRole,
  type SessionArchiveState,
  type SubagentLevel,
  IMAGE_CAPABILITY,
} from '@qwen-code/qwen-code-core';
// Import the permission error classes from the same module REST's
// `sendPermissionVoteError` uses, so `instanceof` matches the class the bridge
// actually throws (the core re-export is a distinct identity at runtime).
// 権限関連のエラークラスは、REST の `sendPermissionVoteError` が使うのと同じモジュールから
// import する。こうすることで `instanceof` 判定が、ブリッジが実際に throw するクラスと一致する
// （core パッケージからの再エクスポートは実行時に別のクラス実体になってしまうため）。
// 【補足】Java と違い JS の instanceof はクラスの「実体（コンストラクタ関数）」の同一性で判定するので、
// 同名クラスでも別の実体（別モジュール経由の定義など）だと false になる点への対策。
import {
  CancelSentinelCollisionError,
  InvalidPermissionOptionError,
  PermissionForbiddenError,
  PermissionPolicyNotImplementedError,
  SessionArchivingError,
} from '../acp-session-bridge.js';
import type {
  BridgeChannelQuarantinedError,
  BridgeTimeoutError,
  RestoreInProgressError,
  SessionRestoreTimeoutError,
} from '../acp-session-bridge.js';
import { FsError } from '../fs/errors.js';
import { workflowRequestErrorStatus } from '../workflow-errors.js';
import { WorkspaceRuntimeInitializationError } from '../workspace-runtime-coordinator.js';
import {
  TooManyActiveDeviceFlowsError,
  UnsupportedDeviceFlowProviderError,
  UpstreamDeviceFlowError,
} from '../auth/device-flow.js';
import {
  REQUESTED_SESSION_ID_META_KEY,
  SUBMITTED_PROMPT_META_KEY,
  CHANNEL_PROMPT_META_KEY,
  DAEMON_PROMPT_DISPLAY_TEXT_META_KEY,
  getPromptCancelAbortReason,
  type BridgeBranchedSession,
  type BridgeRestoredSession,
  type HttpAcpBridge,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY } from '../channel-worker-prompt-authorization.js';
import { resolveWorkspaceWorktreeRootSetting } from '../server/worktree-root.js';
import { parseSessionSource } from '@qwen-code/acp-bridge';
import {
  AGENT_HOST_SESSION_SOURCE_TYPE,
  AGENT_SESSION_SOURCE_TYPE,
} from '../../runtime/agent-session-source.js';

import { readServeWorkflowActionInput } from '@qwen-code/acp-bridge/status';
import { restoreRetryAfterSeconds } from '@qwen-code/acp-bridge/sessionRestoreTimeout';
import {
  isReservedLiveSessionSource,
  isReservedStandaloneSessionSource,
  readLoadableConversationSession,
  readLoadableLiveConversationMetadata,
} from '../../runtime/live-session-source.js';
import {
  translateAndCheckAbsoluteWorkspacePath,
  canonicalizeWorkspace,
} from '@qwen-code/acp-bridge/workspacePaths';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import {
  AcpChildCapacityExceededError,
  ManagedSessionBranchUnsupportedError,
  RequestedSessionIdRejectedError,
  SessionNotFoundError,
  SessionShellClientRequiredError,
  SessionShellDisabledError,
  WorkspaceMismatchError,
} from '@qwen-code/acp-bridge/bridgeErrors';
import { SessionExecutionEngineError } from '@qwen-code/qwen-code-core/services/session-execution-engine.js';
import { SessionTranscriptSnapshotUnavailableError } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import {
  SessionArtifactAuthorizationError,
  SessionArtifactValidationError,
} from '@qwen-code/acp-bridge/sessionArtifacts';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { MAX_WORKSPACE_PATH_LENGTH } from '../fs/paths.js';
import {
  MAX_READ_BYTES,
  MAX_TEXT_CURSOR_CHARS,
  type WorkspaceFileSystemFactory,
} from '../fs/index.js';
import {
  isPermissionRuleType,
  normalizePermissionRules,
  PermissionRulesValidationError,
  readPermissionRuleSet,
} from '../../config/permission-settings.js';
import { loadSettings } from '../../config/settings.js';
import {
  isValidSessionId,
  normalizeSessionIdForLookup,
  parseCallerSuppliedSessionId,
} from '../../config/session-id.js';
import { WorkspaceVoiceError } from '../../services/voice-service.js';
import { SetupGithubError, setupGithub } from '../../services/setup-github.js';
import {
  createSetupGithubFileOps,
  resolveSetupGithubProxy,
  sanitizeSetupGithubMessage,
  sanitizeSetupGithubResult,
  setupGithubEventData,
} from '../routes/workspace-setup-github.js';
import { parseWorkspaceVoiceUpdateParams } from '../routes/workspace-voice.js';
import {
  redactWorkflowModeFromConfigOptions,
  redactWorkflowModeFromSessionState,
  redactWorkflowsFromAvailableCommandsEvent,
  redactWorkflowsFromSupportedCommands,
} from '../workflow-session-gate.js';
import { MAX_TRUST_REASON_LENGTH } from '../validation-limits.js';
import {
  publicErrorMessage,
  publicErrorStatus,
  type WorkspaceRememberTaskLane,
} from '../workspace-remember.js';
import { extractRememberErrorCode } from '../../runtime/workspace-remember-errors.js';
import {
  RequestedSessionIdAdmissionError,
  type RequestedSessionIdAdmission,
} from '../session-id-admission.js';
import { MAX_REMEMBER_CONTENT_BYTES } from '../../runtime/workspace-memory-remember-constants.js';
import type { DeviceFlowRegistry } from '../auth/device-flow.js';
import {
  StandaloneSessionServiceError,
  type StandaloneSessionService,
} from '../conversations/standalone-session-service.js';
import { collectWorkspaceMemoryStatus } from '../workspace-memory.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';
import {
  createDaemonSubagentManager,
  toSummary as agentToSummary,
  toDetail as agentToDetail,
} from '../workspace-agents.js';
import {
  InvalidCursorError,
  invalidateWorkspaceSessionListCache,
  listWorkspaceSessionsForResponse,
} from '../server.js';
import { createSessionOrganizationService } from '../session-organization-helpers.js';
import {
  archiveDaemonSessions,
  assertSessionRestorable,
  deleteDaemonSessionIfOrphan,
  deleteDaemonSessions,
  DaemonDrainingError,
  logSessionArchiveWarning,
  resolveSessionIdForRestore,
  SessionArchiveCoordinator,
  unarchiveDaemonSessions,
} from '../server/session-archive.js';
import type {
  DaemonWorkspaceService,
  WorkspaceRequestContext,
} from '../workspace-service/types.js';
import {
  WorkspacePermissionRulesSessionRequiredError,
  WorkspaceSettingsPartialPersistError,
} from '../workspace-service/types.js';
import type {
  AcpConnection,
  ConnectionRegistry,
  DeliveryReceipt,
  PendingClientRequest,
  PendingClientRequestRef,
} from './connection-registry.js';
import type { DeliveryResult } from './transport-stream.js';
import {
  QWEN_META_KEY,
  QWEN_METHOD_NS,
  RPC,
  error,
  isNotification,
  isObject,
  isRequest,
  isResponse,
  logSafe,
  notification,
  request,
  success,
  type JsonRpcId,
  type JsonRpcInbound,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from './json-rpc.js';

/**
 * Sources only the daemon itself may create a session under: `agent` sessions
 * are spawned in-process by the session-agents orchestrator, and acpAgent
 * additionally requires a persisted session-agents binding for them.
 *
 * 日本語
 * デーモン自身だけがセッションを作成できる source（作成元種別）か判定する。`agent` セッションは
 * session-agents オーケストレーターがプロセス内で起動するもので、さらに acpAgent 側は
 * 永続化された session-agents バインディングを要求する。
 * 【補足】session/new でクライアントがこれらの source を指定してきた場合に拒否するために使う。
 */
function isAgentSessionSourceType(sourceType: unknown): boolean {
  return (
    sourceType === AGENT_HOST_SESSION_SOURCE_TYPE ||
    sourceType === AGENT_SESSION_SOURCE_TYPE
  );
}

function errMsg(err: unknown): string {
  if (err instanceof Error) return err.message;
  // The ACP SDK rejects with the child's JSON-RPC error object, not an Error.
  // ACP SDK は Error インスタンスではなく、子プロセスが返した JSON-RPC エラーオブジェクトで reject する。
  if (isObject(err) && typeof err['message'] === 'string')
    return err['message'];
  return String(err);
}

// 【補足】セッショントランスクリプトの「書き込み所有権（writer）」に関するエラー種別と、
// クライアントへ返す固定メッセージの対応表。`as const` によりキーと値がリテラル型として固定され、
// `keyof typeof SESSION_WRITER_RPC_ERRORS` で許可されたキーだけを型レベルで表現できる。
const SESSION_WRITER_RPC_ERRORS = {
  session_writer_conflict: {
    code: SESSION_WRITER_RPC_CODES.session_writer_conflict,
    message: 'This session is already open in another Qwen process.',
  },
  session_writer_lost: {
    code: SESSION_WRITER_RPC_CODES.session_writer_lost,
    message: 'Write ownership for this session was lost.',
  },
  session_transcript_changed: {
    code: SESSION_WRITER_RPC_CODES.session_transcript_changed,
    message: 'The session transcript changed outside its active writer.',
  },
  session_writer_unavailable: {
    code: SESSION_WRITER_RPC_CODES.session_writer_unavailable,
    message: 'Session write ownership could not be verified.',
  },
} as const;

// 【補足】任意のエラーが writer 系エラーかを判定し、該当すれば JSON-RPC エラー形式に正規化する。
// errorKind は `data.errorKind` か直下の `errorKind`、コードは `code` か `rpcCode` から拾い、
// 表の期待コードと一致した場合だけ採用する（偶然 errorKind 名が同じ別エラーを誤判定しないため）。
// メッセージは元エラーのものではなく表の固定文言に差し替える。該当しなければ undefined。
function sessionWriterRpcError(err: unknown):
  | {
      code: number;
      message: string;
      data: { errorKind: keyof typeof SESSION_WRITER_RPC_ERRORS };
    }
  | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const candidate = err as Record<string, unknown>;
  const data = isObject(candidate['data']) ? candidate['data'] : undefined;
  const errorKind = data?.['errorKind'] ?? candidate['errorKind'];
  if (
    typeof errorKind !== 'string' ||
    !(errorKind in SESSION_WRITER_RPC_ERRORS)
  ) {
    return undefined;
  }
  const typedKind = errorKind as keyof typeof SESSION_WRITER_RPC_ERRORS;
  const expected = SESSION_WRITER_RPC_ERRORS[typedKind];
  const code = candidate['code'] ?? candidate['rpcCode'];
  if (code !== expected.code) return undefined;
  return {
    code: expected.code,
    message: expected.message,
    data: { errorKind: typedKind },
  };
}

// 【補足】セッション復元結果の state から `generatedUi` をトップレベルと `_meta` の両方から一旦取り除き、
// ブリッジが返した正規の generatedUi だけを両方の位置に入れ直して返す（クライアント由来・古い値の混入防止）。
// `{ generatedUi: _x, ...rest }` は分割代入で特定キーを除外する TypeScript/JS の定番イディオム。
function withGeneratedUiReceipt(
  generatedUi: BridgeRestoredSession['generatedUi'],
  state: Record<string, unknown> = {},
): Record<string, unknown> {
  const { generatedUi: _stateGeneratedUi, ...response } = state;
  const meta = isObject(response['_meta']) ? response['_meta'] : undefined;
  const { generatedUi: _stateGeneratedUiMeta, ...publicMeta } = meta ?? {};
  return {
    ...response,
    ...(generatedUi ? { generatedUi } : {}),
    ...(meta || generatedUi
      ? {
          _meta: {
            ...publicMeta,
            ...(generatedUi ? { generatedUi } : {}),
          },
        }
      : {}),
  };
}

const debugLogger = createDebugLogger('ACP_HTTP_DISPATCH');

// 【補足】`Parameters<F>[n]` は関数型 F の n 番目の引数型を取り出すユーティリティ型。
// ブリッジのメソッドシグネチャから型を導出することで、型定義の重複を避けている。
type PermissionResponse = Parameters<
  HttpAcpBridge['respondToSessionPermission']
>[2];
type AddSessionArtifactInput = Parameters<
  HttpAcpBridge['addSessionArtifact']
>[1];

const SESSION_SHELL_METHOD = `${QWEN_METHOD_NS}session/shell`;
// 【補足】SSH ワークスペース（`fsFactory.sshWorkspace` が真＝リモートホスト上のワークスペース）で
// 許可されるメソッドの一覧。ここに無いメソッドは handleInRuntime() 冒頭で
// METHOD_NOT_FOUND（httpStatus 501）として拒否され、initialize の広告対象からも外される。
// 詳細は dispatch-ssh.test.ts を参照。
const SSH_METHODS = new Set([
  'authenticate',
  'session/new',
  'session/load',
  'session/resume',
  'session/list',
  'session/close',
  'session/cancel',
  'session/prompt',
  'session/permission',
  'session/set_config_option',
  'session/set_mode',
  'session/set_model',
  ...[
    'session/heartbeat',
    'session/context',
    'session/supported_commands',
    'session/update_metadata',
    'session/update_organization',
    'session/recap',
    'session/detach',
    'session/context_usage',
    'session/tasks',
    'session/task_runtime',
    'session/agents',
    'session/agent_trace',
    'session/attachments',
    'session/artifacts',
    'workspace/session_groups/list',
    'workspace/session_groups/create',
    'workspace/session_groups/update',
    'workspace/session_groups/delete',
    'workspace/trust',
    'workspace/trust/request',
    'workspace/trust/grant',
    'workspace/providers',
    'workspace/tools',
    'workspace/voice',
    'workspace/voice/set',
    'workspace/permissions',
    'workspace/permissions/set',
    'workspace/auth/status',
    'workspace/auth/device_flow/start',
    'workspace/auth/device_flow/get',
    'workspace/auth/device_flow/cancel',
    'file/read',
    'file/read_bytes',
    'file/stat',
    'file/list',
    'file/glob',
    'file/write',
    'file/edit',
    'sessions/delete',
    'sessions/archive',
    'sessions/unarchive',
  ].map((method) => `${QWEN_METHOD_NS}${method}`),
]);
const INVALID_PERMISSION_OUTCOME_ERROR =
  '`outcome` must be `{ outcome: "cancelled" }` or `{ outcome: "selected", optionId: string }`';

// 【補足】Qwen 独自拡張メソッド（`_qwen/` 名前空間）の全一覧。initialize の応答で
// クライアントへ「使えるメソッド」として広告され（advertisedQwenVendorMethods）、
// 応答の送り先を接続スコープのストリームに固定する CONN_ROUTED_METHODS にも含まれる。
const ALL_QWEN_VENDOR_METHODS: readonly string[] = [
  `${QWEN_METHOD_NS}session/heartbeat`,
  `${QWEN_METHOD_NS}session/context`,
  `${QWEN_METHOD_NS}session/supported_commands`,
  `${QWEN_METHOD_NS}session/update_metadata`,
  `${QWEN_METHOD_NS}session/update_organization`,
  `${QWEN_METHOD_NS}workspace/session_groups/list`,
  `${QWEN_METHOD_NS}workspace/session_groups/create`,
  `${QWEN_METHOD_NS}workspace/session_groups/update`,
  `${QWEN_METHOD_NS}workspace/session_groups/delete`,
  `${QWEN_METHOD_NS}workspace/mcp`,
  `${QWEN_METHOD_NS}workspace/skills`,
  `${QWEN_METHOD_NS}workspace/providers`,
  `${QWEN_METHOD_NS}workspace/env`,
  `${QWEN_METHOD_NS}workspace/preflight`,
  `${QWEN_METHOD_NS}workspace/init`,
  `${QWEN_METHOD_NS}workspace/trust`,
  `${QWEN_METHOD_NS}workspace/trust/request`,
  `${QWEN_METHOD_NS}workspace/trust/grant`,
  `${QWEN_METHOD_NS}workspace/permissions`,
  `${QWEN_METHOD_NS}workspace/permissions/set`,
  `${QWEN_METHOD_NS}workspace/voice`,
  `${QWEN_METHOD_NS}workspace/voice/set`,
  `${QWEN_METHOD_NS}workspace/setup-github`,
  `${QWEN_METHOD_NS}workspace/set_tool_enabled`,
  `${QWEN_METHOD_NS}workspace/restart_mcp_server`,
  // Wave 1: session extensions
  // 第 1 弾: セッション拡張
  `${QWEN_METHOD_NS}session/recap`,
  `${QWEN_METHOD_NS}session/btw`,
  SESSION_SHELL_METHOD,
  `${QWEN_METHOD_NS}session/detach`,
  `${QWEN_METHOD_NS}session/context_usage`,
  `${QWEN_METHOD_NS}session/tasks`,
  `${QWEN_METHOD_NS}session/task_runtime`,
  `${QWEN_METHOD_NS}session/agents`,
  `${QWEN_METHOD_NS}session/agent_trace`,
  `${QWEN_METHOD_NS}session/attachments`,
  `${QWEN_METHOD_NS}session/tasks/cancel`,
  `${QWEN_METHOD_NS}session/tasks/workflow_action`,
  `${QWEN_METHOD_NS}session/lsp`,
  `${QWEN_METHOD_NS}session/saved_workflow`,
  `${QWEN_METHOD_NS}session/artifacts`,
  `${QWEN_METHOD_NS}session/artifacts/add`,
  `${QWEN_METHOD_NS}session/artifacts/remove`,
  // Wave 1: memory
  // 第 1 弾: メモリ
  `${QWEN_METHOD_NS}workspace/memory`,
  `${QWEN_METHOD_NS}workspace/memory/write`,
  `${QWEN_METHOD_NS}workspace/memory/remember`,
  `${QWEN_METHOD_NS}workspace/memory/remember/get`,
  `${QWEN_METHOD_NS}workspace/memory/forget`,
  `${QWEN_METHOD_NS}workspace/memory/forget/get`,
  `${QWEN_METHOD_NS}workspace/memory/dream`,
  `${QWEN_METHOD_NS}workspace/memory/dream/get`,
  // Wave 1: files
  // 第 1 弾: ファイル操作
  `${QWEN_METHOD_NS}file/read`,
  `${QWEN_METHOD_NS}file/read_bytes`,
  `${QWEN_METHOD_NS}file/stat`,
  `${QWEN_METHOD_NS}file/list`,
  `${QWEN_METHOD_NS}file/glob`,
  `${QWEN_METHOD_NS}file/write`,
  `${QWEN_METHOD_NS}file/edit`,
  // Wave 1: auth
  // 第 1 弾: 認証まわり
  `${QWEN_METHOD_NS}workspace/auth/status`,
  `${QWEN_METHOD_NS}workspace/auth/device_flow/start`,
  `${QWEN_METHOD_NS}workspace/auth/device_flow/get`,
  `${QWEN_METHOD_NS}workspace/auth/device_flow/cancel`,
  // Wave 1: remaining workspace
  // 第 1 弾: 残りのワークスペース系
  `${QWEN_METHOD_NS}workspace/tools`,
  `${QWEN_METHOD_NS}workspace/mcp/tools`,
  `${QWEN_METHOD_NS}workspace/mcp/resources`,
  `${QWEN_METHOD_NS}workspace/mcp/servers/add`,
  `${QWEN_METHOD_NS}workspace/mcp/servers/remove`,
  `${QWEN_METHOD_NS}sessions/delete`,
  `${QWEN_METHOD_NS}sessions/archive`,
  `${QWEN_METHOD_NS}sessions/unarchive`,
  // Wave 2: agents
  // 第 2 弾: エージェント（サブエージェント定義）管理
  `${QWEN_METHOD_NS}workspace/agents/list`,
  `${QWEN_METHOD_NS}workspace/agents/get`,
  `${QWEN_METHOD_NS}workspace/agents/create`,
  `${QWEN_METHOD_NS}workspace/agents/update`,
  `${QWEN_METHOD_NS}workspace/agents/delete`,
];

// 【補足】信頼済み（trusted）ワークスペースでのみ実行できるメソッド。未信頼のワークスペースでは
// handleInRuntime() で -32003 / httpStatus 403（errorKind: untrusted_workspace）として拒否される。
// 設定・MCP・メモリ・ファイル書き込みなど、悪意あるリポジトリに悪用され得る操作が対象。
const TRUSTED_WORKSPACE_METHODS = new Set<string>([
  `${QWEN_METHOD_NS}workspace/mcp`,
  `${QWEN_METHOD_NS}workspace/skills`,
  `${QWEN_METHOD_NS}workspace/providers`,
  `${QWEN_METHOD_NS}workspace/env`,
  `${QWEN_METHOD_NS}workspace/preflight`,
  `${QWEN_METHOD_NS}workspace/init`,
  `${QWEN_METHOD_NS}workspace/permissions`,
  `${QWEN_METHOD_NS}workspace/permissions/set`,
  `${QWEN_METHOD_NS}workspace/voice`,
  `${QWEN_METHOD_NS}workspace/voice/set`,
  `${QWEN_METHOD_NS}workspace/setup-github`,
  `${QWEN_METHOD_NS}workspace/set_tool_enabled`,
  `${QWEN_METHOD_NS}workspace/restart_mcp_server`,
  `${QWEN_METHOD_NS}workspace/memory`,
  `${QWEN_METHOD_NS}workspace/memory/write`,
  `${QWEN_METHOD_NS}workspace/memory/remember`,
  `${QWEN_METHOD_NS}workspace/memory/remember/get`,
  `${QWEN_METHOD_NS}workspace/memory/forget`,
  `${QWEN_METHOD_NS}workspace/memory/forget/get`,
  `${QWEN_METHOD_NS}workspace/memory/dream`,
  `${QWEN_METHOD_NS}workspace/memory/dream/get`,
  `${QWEN_METHOD_NS}file/write`,
  `${QWEN_METHOD_NS}file/edit`,
  `${QWEN_METHOD_NS}workspace/tools`,
  `${QWEN_METHOD_NS}workspace/mcp/tools`,
  `${QWEN_METHOD_NS}workspace/mcp/resources`,
  `${QWEN_METHOD_NS}workspace/mcp/servers/add`,
  `${QWEN_METHOD_NS}workspace/mcp/servers/remove`,
  `${QWEN_METHOD_NS}sessions/delete`,
  `${QWEN_METHOD_NS}sessions/archive`,
  `${QWEN_METHOD_NS}sessions/unarchive`,
  `${QWEN_METHOD_NS}workspace/agents/list`,
  `${QWEN_METHOD_NS}workspace/agents/get`,
  `${QWEN_METHOD_NS}workspace/agents/create`,
  `${QWEN_METHOD_NS}workspace/agents/update`,
  `${QWEN_METHOD_NS}workspace/agents/delete`,
  `${QWEN_METHOD_NS}workspace/session_groups/create`,
  `${QWEN_METHOD_NS}workspace/session_groups/update`,
  `${QWEN_METHOD_NS}workspace/session_groups/delete`,
]);

// 【補足】ワークスペースの「世代（generation）」を変更し得るメソッド。TRUSTED_WORKSPACE_METHODS と
// 合わせて「世代スコープ」とみなされ、handleInRuntime() は処理開始時に captureGenerationAssertion()
// で世代が開いていることを確認する（ランタイムが閉じ/差し替え中なら即エラー）。
const WORKSPACE_GENERATION_MUTATION_METHODS = new Set<string>([
  'session/set_config_option',
  'session/new',
  'session/load',
  'session/resume',
  'session/fork',
  `${QWEN_METHOD_NS}workspace/init`,
  `${QWEN_METHOD_NS}workspace/trust/request`,
  `${QWEN_METHOD_NS}workspace/trust/grant`,
  `${QWEN_METHOD_NS}workspace/permissions/set`,
  `${QWEN_METHOD_NS}workspace/voice/set`,
  `${QWEN_METHOD_NS}workspace/setup-github`,
  `${QWEN_METHOD_NS}workspace/set_tool_enabled`,
  `${QWEN_METHOD_NS}workspace/restart_mcp_server`,
  `${QWEN_METHOD_NS}workspace/memory/write`,
  `${QWEN_METHOD_NS}workspace/memory/remember`,
  `${QWEN_METHOD_NS}workspace/memory/forget`,
  `${QWEN_METHOD_NS}workspace/memory/dream`,
  `${QWEN_METHOD_NS}file/write`,
  `${QWEN_METHOD_NS}file/edit`,
  `${QWEN_METHOD_NS}workspace/mcp/servers/add`,
  `${QWEN_METHOD_NS}workspace/mcp/servers/remove`,
  `${QWEN_METHOD_NS}sessions/delete`,
  `${QWEN_METHOD_NS}sessions/archive`,
  `${QWEN_METHOD_NS}sessions/unarchive`,
  `${QWEN_METHOD_NS}workspace/agents/create`,
  `${QWEN_METHOD_NS}workspace/agents/update`,
  `${QWEN_METHOD_NS}workspace/agents/delete`,
  `${QWEN_METHOD_NS}workspace/session_groups/create`,
  `${QWEN_METHOD_NS}workspace/session_groups/update`,
  `${QWEN_METHOD_NS}workspace/session_groups/delete`,
]);

// 【補足】initialize で広告する `_qwen/` メソッド一覧を返す。セッションシェル機能が無効なら
// `_qwen/session/shell` を除外する。
function advertisedQwenVendorMethods(
  sessionShellCommandEnabled: boolean,
): string[] {
  return ALL_QWEN_VENDOR_METHODS.filter(
    (method) => sessionShellCommandEnabled || method !== SESSION_SHELL_METHOD,
  );
}

/**
 * Method names whose responses ride the CONNECTION-scoped stream (the
 * session stream may not exist yet / ownership not granted on failure).
 * Error frames must route the same way as their success path.
 *
 * 日本語
 * 応答が「接続（CONNECTION）スコープ」のストリームで返るメソッド名の集合（セッション用ストリームは
 * まだ存在しないかもしれないし、失敗時には所有権が付与されていないため）。
 * エラーフレームも成功時と同じ経路で返さなければならない。
 * 【補足】handleInRuntime() の catch 節で、エラー応答を sendConn / sendSession のどちらで送るかの判定に使う。
 */
const CONN_ROUTED_METHODS = new Set<string>([
  'authenticate',
  'session/new',
  'session/load',
  'session/resume',
  'session/list',
  'session/close',
  'session/fork',
  'session/permission',
  ...ALL_QWEN_VENDOR_METHODS,
]);

// SYNC: server.ts MAX_TOOL_NAME_LENGTH / MAX_SERVER_NAME_LENGTH (both 256).
// Keep in lockstep with the REST surface — a divergence means ACP clients get
// INVALID_PARAMS for names REST accepts (or vice versa). (Not extracted to a
// shared module to avoid churning the 2987-line server.ts near merge; a
// follow-up may lift all three to a `serve/limits.ts`.)
//
// 日本語
// 同期必須: server.ts の MAX_TOOL_NAME_LENGTH / MAX_SERVER_NAME_LENGTH（どちらも 256）。
// REST 側と常に同じ値に保つこと。ずれると、REST では受け付ける名前に対して ACP クライアントだけが
// INVALID_PARAMS を受ける（あるいはその逆）。（マージ直前に 2987 行の server.ts を大きく動かさないため
// 共有モジュールには切り出していない。後続対応で 3 つまとめて `serve/limits.ts` に移すかもしれない。）
const MAX_NAME_LENGTH = 256;
const DEFAULT_FILE_GLOB_MAX_RESULTS = 5000;
const MAX_FILE_GLOB_MAX_RESULTS = 50_000;
const MAX_FILE_LINE_LIMIT = 2000;

/**
 * Config-option ids this HTTP transport's `session/set_config_option` can
 * route. Shared by `configOptionsFor`'s advertisement filter and the
 * setter's rejection message so the advertised set and the set reported as
 * supported cannot drift apart.
 *
 * 日本語
 * この HTTP トランスポートの `session/set_config_option` が処理（ルーティング）できる設定項目 ID。
 * `configOptionsFor` の広告フィルタと、セッターの拒否メッセージの両方で共有しているので、
 * 「広告している集合」と「サポートしていると報告する集合」がずれることはない。
 */
const HTTP_ACP_CONFIG_OPTION_IDS: readonly string[] = [
  'model',
  'mode',
  'workflow_mode',
];

// 【補足】クライアントのパラメータ不正を表す内部エラー。toRpcError() で INVALID_PARAMS（-32602）に変換され、
// メッセージはそのままクライアントへ返る（クライアント自身の入力ミスの説明なので漏えいの心配がない）。
class AcpParamError extends Error {}

// 【補足】session/new の `_meta` で指定された希望セッション ID が UUID 形式でない場合のエラー（400 相当）。
class InvalidRequestedSessionIdError extends Error {}

// 【補足】希望セッション ID を指定したのに ACP エージェントが別 ID でセッションを作った場合のエラー（500 相当）。
// コンストラクタ引数の `readonly` はパラメータプロパティ構文で、同名の読み取り専用フィールドを自動定義する。
class RequestedSessionIdNotHonoredError extends Error {
  constructor(
    readonly requestedSessionId: string,
    readonly actualSessionId: string,
  ) {
    super(
      `The ACP agent returned session "${actualSessionId}" instead of requested session "${requestedSessionId}".`,
    );
  }
}

// 【補足】省略可能な正の整数パラメータを検証する。undefined → fallback、範囲外/非整数 → null（呼び出し側でエラー化）。
function parseOptionalPositiveInteger(
  value: unknown,
  fallback: number,
  max: number,
): number | null {
  if (value === undefined) return fallback;
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > max
  ) {
    return null;
  }
  return value;
}

// 【補足】省略可能な整数を [min, max] で検証する。戻り値は 3 状態: undefined（未指定）/ null（不正）/ 数値。
function parseOptionalSafeIntegerInRange(
  value: unknown,
  min: number,
  max: number,
): number | null | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    return null;
  }
  return value;
}

/**
 * Validate an optional `cwd` param the same way the REST `POST /session`
 * route does: when present it must be a string, ≤ PATH_MAX, and absolute.
 * Closes the body-amplification DoS the REST code documents. Returns the
 * bound workspace when omitted.
 *
 * 日本語
 * 省略可能な `cwd` パラメータを REST の `POST /session` ルートと同じ方法で検証する。指定された場合は
 * 文字列であり、PATH_MAX 以下の長さで、絶対パスでなければならない。REST 側のコードに記載されている
 * 「リクエストボディ増幅による DoS」を防ぐ。省略時はバインド済みワークスペースを返す。
 */
// Exported for the sandbox-translation wiring test — this is the entry
// point for every ACP JSON-RPC `cwd` (#7139).
// サンドボックス用パス変換の配線テストのために export している。ACP JSON-RPC の
// あらゆる `cwd` の入口となる関数（#7139）。
export function parseOptionalWorkspaceCwd(
  params: Record<string, unknown>,
  boundWorkspace: string,
): string {
  if (!('cwd' in params) || params['cwd'] === undefined) return boundWorkspace;
  const cwd = params['cwd'];
  if (typeof cwd !== 'string') {
    throw new AcpParamError(
      '`cwd` must be a string absolute path when provided',
    );
  }
  if (cwd.length > MAX_WORKSPACE_PATH_LENGTH) {
    throw new AcpParamError(
      `\`cwd\` exceeds the ${MAX_WORKSPACE_PATH_LENGTH}-character limit`,
    );
  }
  // #7139: the shared helper maps a Windows-shaped cwd to its container
  // bind mount before the (platform-aware) absolute-path check — same as
  // the REST route.
  // #7139: 共有ヘルパーが、Windows 形式の cwd をコンテナのバインドマウント先パスへ変換してから
  // （プラットフォームを考慮した）絶対パス判定を行う。REST ルートと同じ処理。
  const sandboxCwd = translateAndCheckAbsoluteWorkspacePath(cwd);
  if (sandboxCwd === null) {
    throw new AcpParamError('`cwd` must be an absolute path when provided');
  }
  return sandboxCwd;
}

/** Validate a `session/prompt` body before it reaches the bridge/agent. （`session/prompt` の本文を、ブリッジ/エージェントに届く前に検証する。prompt は空でないオブジェクト配列＝コンテンツブロック列であること。） */
function validatePrompt(params: Record<string, unknown>): void {
  const prompt = params['prompt'];
  if (!Array.isArray(prompt) || prompt.length === 0) {
    throw new AcpParamError(
      '`prompt` is required and must be a non-empty array of content blocks',
    );
  }
  if (
    !prompt.every(
      (b) => typeof b === 'object' && b !== null && !Array.isArray(b),
    )
  ) {
    throw new AcpParamError('each `prompt` element must be an object');
  }
}

// 【補足】権限要求（ツール実行許可など）に対するクライアントの回答を検証し、ブリッジに渡す形へ整形する。
// 受理する outcome は `{ outcome: 'cancelled' }` か `{ outcome: 'selected', optionId: 非空文字列 }` のみ。
// 呼び出し元: handleInRuntime() の 'session/permission' と resolveClientResponse()（同じ検証を共有）。
function parsePermissionResponse(
  params: Record<string, unknown>,
): PermissionResponse {
  const outcome = params['outcome'];
  if (!isObject(outcome)) {
    throw new AcpParamError(INVALID_PERMISSION_OUTCOME_ERROR);
  }
  if (outcome['outcome'] !== 'cancelled') {
    if (
      outcome['outcome'] !== 'selected' ||
      typeof outcome['optionId'] !== 'string' ||
      outcome['optionId'].length === 0
    ) {
      throw new AcpParamError(INVALID_PERMISSION_OUTCOME_ERROR);
    }
  }

  // Whitelist only the fields the bridge contract defines — a rebuilt `outcome`
  // carrying just its validated keys, plus the ACP-reserved `_meta` passthrough
  // — rather than forwarding client-supplied keys. The previous copy-all let a
  // client inject arbitrary top-level args AND extra `outcome` sub-fields (e.g.
  // `{ outcome: { outcome: 'selected', optionId: 'allow', force: true } }`) into
  // the server-side bridge call; harmless today since the bridge reads only the
  // discriminant + optionId, but a needless client-controlled surface.
  //
  // 日本語
  // クライアントが送ってきたキーをそのまま転送せず、ブリッジ契約で定義されたフィールドだけを
  // ホワイトリスト方式で通す（検証済みキーだけで組み直した `outcome` と、ACP 予約の `_meta` の素通し）。
  // 以前の「全部コピー」方式では、クライアントが任意のトップレベル引数や `outcome` の余分なサブフィールド
  // （例: `{ outcome: { outcome: 'selected', optionId: 'allow', force: true } }`）をサーバー側の
  // ブリッジ呼び出しに注入できた。現状ブリッジは判別子と optionId しか読まないので無害だが、
  // クライアントが制御できる不要な攻撃面になっていた。
  const cleanOutcome =
    outcome['outcome'] === 'cancelled'
      ? { outcome: 'cancelled' as const }
      : { outcome: 'selected' as const, optionId: outcome['optionId'] };
  const response: Record<string, unknown> = { outcome: cleanOutcome };
  // `answers` is the one non-ACP permission-response field the bridge honours
  // (AskUserQuestion). Forward it under the same shape the bridge validates —
  // an object map of string values — so dropping it doesn't silently leave the
  // agent with no submitted answers.
  // `answers` は、ブリッジが受け付ける唯一の ACP 非標準の権限応答フィールド（AskUserQuestion 用）。
  // ブリッジが検証するのと同じ形（文字列値のオブジェクトマップ）のときだけ転送する。
  // これを落としてしまうと、エージェントは回答が何も提出されなかったと黙って扱ってしまう。
  const answers = params['answers'];
  if (answers !== undefined) {
    if (
      isObject(answers) &&
      Object.values(answers).every((value) => typeof value === 'string')
    ) {
      response['answers'] = answers;
    } else {
      // Present but malformed: the bridge would reject it anyway, so it is
      // dropped — but log it, otherwise a client whose answers silently
      // vanished (agent sees none) has no server-side signal to chase.
      // 存在するが形式不正: どうせブリッジが拒否するので破棄する。ただしログは残す。
      // そうしないと、回答が黙って消えた（エージェントには何も届かない）クライアントについて、
      // サーバー側に追跡の手がかりが何も残らない。
      writeStderrLine(
        'qwen serve: /acp session/permission dropping invalid `answers` (expected an object map of string values)',
      );
    }
  }
  if (isObject(params['_meta'])) {
    response['_meta'] = params['_meta'];
  }
  return response as PermissionResponse;
}

// 【補足】`_qwen/session/artifacts/add` のパラメータから、成果物（artifact）登録に必要な既知フィールドだけを
// 分割代入で抜き出してブリッジへ渡す（sessionId など余計なキーを混ぜないためのホワイトリスト）。
// 型の妥当性検証はブリッジ側（SessionArtifactValidationError）に任せている。
function pickSessionArtifactInput(
  params: Record<string, unknown>,
): AddSessionArtifactInput {
  const {
    title,
    kind,
    storage,
    description,
    workspacePath,
    managedId,
    url,
    mimeType,
    sizeBytes,
    metadata,
    retention,
    clientRetained,
  } = params;

  return {
    title,
    kind,
    storage,
    description,
    workspacePath,
    managedId,
    url,
    mimeType,
    sizeBytes,
    metadata,
    retention,
    clientRetained,
  } as AddSessionArtifactInput;
}

/**
 * Map a thrown error to a JSON-RPC error code + a client-safe message.
 * Param-validation errors are echoed (they describe the client's own bad
 * input); bridge/internal errors are coded by class name with their
 * message preserved (the daemon's trust boundary is the bearer token, so
 * the operator-facing message is not a cross-tenant leak), and anything
 * unrecognized collapses to a generic INTERNAL_ERROR string.
 *
 * 日本語
 * throw されたエラーを JSON-RPC のエラーコードと、クライアントに見せても安全なメッセージへ写像する。
 * パラメータ検証エラーはそのまま返す（クライアント自身の不正入力の説明だから）。ブリッジ/内部エラーは
 * クラス名でコード化し、メッセージは保持する（デーモンの信頼境界は Bearer トークンなので、運用者向け
 * メッセージを返しても他テナントへの情報漏えいにはならない）。認識できないものは汎用の INTERNAL_ERROR
 * 文字列にまとめる。
 * 【補足】判定は上から順に instanceof / errorKind / クラス名（err.name の switch）で行う。多くの分岐で
 * `data.httpStatus` に REST 相当の HTTP ステータスを入れており、SDK はこれで REST と同様にエラーを分類する。
 * 呼び出し元: rpcErrorFrame()（同ファイル）、dispatch-error.test.ts で個別に検証されている。
 */
export function toRpcError(err: unknown): {
  code: number;
  message: string;
  data?: Record<string, unknown>;
} {
  // 【補足】ワークスペースランタイム初期化エラーに包まれている場合は cause（原因）を取り出し、
  // ACP 子プロセス数の上限超過なら 503（retry 可能な容量不足）として返す。
  const capacityError =
    err instanceof WorkspaceRuntimeInitializationError ? err.cause : err;
  if (capacityError instanceof AcpChildCapacityExceededError) {
    return {
      code: RPC.INTERNAL_ERROR,
      message: capacityError.message,
      data: {
        errorKind: capacityError.code,
        httpStatus: 503,
        maxConcurrentChildren: capacityError.maxConcurrentChildren,
        committedAcpChildren: capacityError.committedAcpChildren,
      },
    };
  }
  if (isSessionStartupConfigError(err)) {
    // Both kinds are caller-input rejections — a malformed config and a
    // selection the provider refused alike — so both map to the JSON-RPC
    // client-fault code. `data.httpStatus` keeps the REST-equivalent
    // status, and SDK transports key on it rather than on this code.
    // どちらの種類も呼び出し側の入力に対する拒否（不正な設定と、プロバイダーが拒否した選択）なので、
    // どちらも JSON-RPC のクライアント起因コードに写像する。`data.httpStatus` には REST 相当の
    // ステータスを入れ、SDK のトランスポートはこのコードではなくそちらを見て判断する。
    return {
      code: RPC.INVALID_PARAMS,
      message: err.message,
      data: {
        errorKind: err.code,
        httpStatus: err.code === 'invalid_startup_config' ? 400 : 422,
      },
    };
  }
  if (err instanceof InvalidRequestedSessionIdError) {
    return {
      code: RPC.INVALID_PARAMS,
      message: err.message,
      data: { httpStatus: 400, errorKind: 'invalid_session_id' },
    };
  }
  if (err instanceof RequestedSessionIdAdmissionError) {
    const unavailable = err.code === 'session_id_admission_unavailable';
    return {
      code: unavailable ? RPC.INTERNAL_ERROR : RPC.INVALID_PARAMS,
      message: err.message,
      data: {
        httpStatus: unavailable ? 503 : 409,
        errorKind: err.code,
        sessionId: err.sessionId,
        ...err.details,
      },
    };
  }
  if (err instanceof RequestedSessionIdRejectedError) {
    return {
      code: RPC.INVALID_PARAMS,
      message: err.message,
      data:
        err.errorKind === 'invalid_session_id'
          ? { httpStatus: 400, errorKind: err.errorKind }
          : {
              httpStatus: 409,
              errorKind: err.errorKind,
              sessionId: err.sessionId,
              conflict: 'live',
            },
    };
  }
  if (err instanceof ManagedSessionBranchUnsupportedError) {
    return {
      code: RPC.INVALID_PARAMS,
      message: err.message,
      data: {
        httpStatus: 409,
        errorKind: 'managed_session_branch_unsupported',
        sessionId: err.sessionId,
      },
    };
  }
  // Raised by the ACP child while its Managed engine is quarantined: a
  // temporary refusal, with the quarantine reason kept in the message,
  // never the resume-conflict shape the engine selector's errors take.
  // ACP 子プロセスの Managed エンジンが隔離（quarantine）中に発生するエラー。一時的な拒否であり、
  // 隔離理由はメッセージに残す。エンジン選択側のエラーが取る「再開時の競合」形式にはしない。
  if (
    isObject(err) &&
    isObject(err['data']) &&
    err['data']['errorKind'] === 'managed_engine_quarantined'
  ) {
    return {
      code: typeof err['code'] === 'number' ? err['code'] : -32024,
      message: errMsg(err),
      data: {
        httpStatus: 503,
        errorKind: 'managed_engine_quarantined',
      },
    };
  }
  // Raised by a paired host's owner selection or by the ACP child's check.
  // ペアになったホスト側のオーナー選択、または ACP 子プロセス側のチェックで発生するエラー。
  if (
    err instanceof SessionExecutionEngineError ||
    (isObject(err) &&
      isObject(err['data']) &&
      err['data']['errorKind'] === 'session_execution_engine_unavailable')
  ) {
    return {
      code: RPC.INVALID_PARAMS,
      message:
        'This session cannot be resumed with the current execution engine.',
      data: {
        httpStatus: 409,
        errorKind: 'session_execution_engine_unavailable',
      },
    };
  }
  if (
    err instanceof SessionTranscriptSnapshotUnavailableError ||
    (isObject(err) &&
      isObject(err['data']) &&
      err['data']['errorKind'] === 'transcript_snapshot_unavailable')
  ) {
    return {
      code: RPC.INTERNAL_ERROR,
      message: errMsg(err),
      data: { httpStatus: 409, errorKind: 'transcript_snapshot_unavailable' },
    };
  }
  if (err instanceof RequestedSessionIdNotHonoredError) {
    return {
      code: RPC.INTERNAL_ERROR,
      message: err.message,
      data: {
        httpStatus: 500,
        errorKind: 'session_id_not_honored',
        requestedSessionId: err.requestedSessionId,
        actualSessionId: err.actualSessionId,
      },
    };
  }
  if (err instanceof DaemonDrainingError) {
    return {
      code: RPC.INTERNAL_ERROR,
      message: err.message,
      data: { errorKind: 'daemon_draining' },
    };
  }
  if (err instanceof StandaloneSessionServiceError) {
    const httpStatus = err.capacity
      ? 503
      : err.code === 'managed_engine_quarantined'
        ? 503
        : err.code === 'invalid_request'
          ? 400
          : err.code === 'standalone_session_not_found'
            ? 404
            : err.code === 'standalone_creation_outcome_unknown' ||
                err.code === 'standalone_creation_rolled_back'
              ? 500
              : 409;
    return {
      code:
        httpStatus >= 500 || err.retryable
          ? RPC.INTERNAL_ERROR
          : RPC.INVALID_PARAMS,
      message: err.message,
      data: {
        code: err.code,
        errorKind: err.code,
        httpStatus,
        retryable: err.retryable,
        ...(err.capacity ? { capacity: err.capacity } : {}),
        ...(err.sessionId !== undefined ? { sessionId: err.sessionId } : {}),
      },
    };
  }
  const writerError = sessionWriterRpcError(err);
  if (writerError) return writerError;
  if (
    isObject(err) &&
    err['code'] === RPC.INTERNAL_ERROR &&
    isObject(err['data']) &&
    err['data']['errorKind'] === 'repetitive_tool_calls' &&
    typeof err['message'] === 'string' &&
    err['data']['details'] === err['message']
  ) {
    return {
      code: RPC.INTERNAL_ERROR,
      message: err['message'],
      data: {
        errorKind: err['data']['errorKind'],
        details: err['message'],
      },
    };
  }
  const workflowStatus =
    isObject(err) && isObject(err['data'])
      ? workflowRequestErrorStatus(err['data']['errorKind'])
      : undefined;
  if (
    workflowStatus !== undefined &&
    isObject(err) &&
    isObject(err['data']) &&
    typeof err['message'] === 'string'
  ) {
    return {
      code: RPC.INVALID_PARAMS,
      message: err['message'],
      data: { errorKind: err['data']['errorKind'], httpStatus: workflowStatus },
    };
  }
  if (err instanceof AcpParamError || err instanceof InvalidCursorError) {
    return { code: RPC.INVALID_PARAMS, message: err.message };
  }
  if (err instanceof SessionOrganizationError) {
    const isServerSide = err.code === 'session_organization_store_unreadable';
    return {
      code: isServerSide ? RPC.INTERNAL_ERROR : RPC.INVALID_PARAMS,
      message: err.message,
      data: {
        errorKind: err.code,
        ...(err.field ? { field: err.field } : {}),
      },
    };
  }
  if (err instanceof SubagentError) {
    return { code: RPC.INVALID_PARAMS, message: err.message };
  }
  if (err instanceof FsError) {
    return {
      code: RPC.INVALID_PARAMS,
      message: err.message,
      data: { errorKind: err.kind, hint: err.hint },
    };
  }
  if (err instanceof WorkspaceMemoryFileTooLargeError) {
    return {
      code: RPC.INVALID_PARAMS,
      message: err.message,
      data: { errorKind: 'memory_file_too_large' },
    };
  }
  if (err instanceof WorkspaceMemoryWriteTimeoutError) {
    return {
      code: RPC.INTERNAL_ERROR,
      message: err.message,
      data: { errorKind: 'memory_write_timeout' },
    };
  }
  if (err instanceof WorkspaceVoiceError) {
    return {
      code:
        err.status >= 400 && err.status < 500
          ? RPC.INVALID_PARAMS
          : RPC.INTERNAL_ERROR,
      message: err.message,
      data: { errorKind: err.code },
    };
  }
  if (err instanceof WorkspaceSettingsPartialPersistError) {
    return {
      code: RPC.INTERNAL_ERROR,
      message: err.message,
      data: {
        errorKind: 'partial_persist_error',
        committedKeys: err.committedWrites.map((write) => write.key),
      },
    };
  }
  if (err instanceof TooManyActiveDeviceFlowsError) {
    return {
      code: RPC.INTERNAL_ERROR,
      message: err.message,
      data: { errorKind: 'too_many_active_flows' },
    };
  }
  if (err instanceof UnsupportedDeviceFlowProviderError) {
    return {
      code: RPC.INVALID_PARAMS,
      message: err.message,
      data: { errorKind: 'unsupported_provider' },
    };
  }
  if (err instanceof UpstreamDeviceFlowError) {
    return {
      code: RPC.INTERNAL_ERROR,
      message: err.message,
      data: { errorKind: 'upstream_error' },
    };
  }
  if (err instanceof SessionShellDisabledError) {
    return {
      code: RPC.INVALID_PARAMS,
      message: errMsg(err),
      data: { errorKind: 'session_shell_disabled' },
    };
  }
  if (err instanceof SessionShellClientRequiredError) {
    return {
      code: RPC.INVALID_PARAMS,
      message: errMsg(err),
      data: { errorKind: 'client_id_required' },
    };
  }
  if (err instanceof SessionArtifactAuthorizationError) {
    return {
      code: RPC.INVALID_REQUEST,
      message: err.message,
      data: {
        errorKind: 'artifact_forbidden',
        sessionId: err.sessionId,
        artifactId: err.artifactId,
      },
    };
  }
  if (err instanceof SessionArtifactValidationError) {
    return {
      code: RPC.INVALID_PARAMS,
      message: err.message,
      data: {
        errorKind: 'artifact_validation_failed',
        ...(err.field ? { field: err.field } : {}),
      },
    };
  }
  // 【補足】ここから先は err.name（クラス名文字列）で判定する。BridgeTimeoutError や RestoreInProgressError などは
  // このファイルでは `import type` で型だけ参照している（型だけの import は実行時に消えるので instanceof が使えない）。
  // SessionArchivingError・WorkspaceMismatchError のように値として import しているクラスも名前で判定しており、
  // 【推測】名前判定に統一しているのは、クラス実体が別（別モジュール経由など）でも一致させるため。
  // 必要に応じて `as` で型を絞り込んでいる。
  const name = err instanceof Error ? err.name : '';
  switch (name) {
    case 'SessionRestoreTimeoutError': {
      const restoreError = err as SessionRestoreTimeoutError;
      return {
        code: RPC.INTERNAL_ERROR,
        message: restoreError.message,
        data: {
          code: 'session_restore_timeout',
          errorKind: 'restore_timeout',
          httpStatus: 504,
          retryable: true,
          retryAfterSeconds: restoreRetryAfterSeconds(restoreError.timeoutMs),
          sessionId: restoreError.sessionId,
          action: restoreError.action,
          timeoutMs: restoreError.timeoutMs,
        },
      };
    }
    case 'BridgeTimeoutError': {
      const timeoutError = err as BridgeTimeoutError;
      if (timeoutError.label !== 'newSession') {
        return {
          code: RPC.INTERNAL_ERROR,
          message: 'Internal error',
          data: { errorKind: 'internal' },
        };
      }
      return {
        code: RPC.INTERNAL_ERROR,
        message: timeoutError.message,
        data: {
          code: 'init_timeout',
          errorKind: 'init_timeout',
          httpStatus: 504,
          retryable: true,
          retryAfterSeconds: restoreRetryAfterSeconds(timeoutError.timeoutMs),
          timeoutMs: timeoutError.timeoutMs,
        },
      };
    }
    case 'RestoreInProgressError': {
      // Without this case the fence degrades to the default arm — an opaque
      // `internal` 500 with no code, reason, or hint. SDK transport
      // negotiation prefers acp-ws and acp-http over REST, so unpinned
      // clients land exactly here: they cannot distinguish a retryable fence
      // from a genuine internal error, and cannot honor the longer backoff
      // the protocol reference tells them to.
      // この case が無いと、このフェンス（復元処理中の排他）はデフォルト分岐に落ち、コードも理由もヒントも無い
      // 不透明な `internal` 500 になってしまう。SDK のトランスポート選択は REST より acp-ws / acp-http を
      // 優先するので、トランスポートを固定していないクライアントはまさにここに来る。そうなると、再試行可能な
      // フェンスと本物の内部エラーを区別できず、プロトコル仕様が指示する長めのバックオフにも従えない。
      const fenceError = err as RestoreInProgressError;
      return {
        code: RPC.INTERNAL_ERROR,
        message: fenceError.message,
        data: {
          code: 'restore_in_progress',
          errorKind: 'restore_in_progress',
          httpStatus: 409,
          retryable: true,
          reason: fenceError.reason,
          retryAfterSeconds: fenceError.retryAfterSeconds,
          sessionId: fenceError.sessionId,
          activeAction: fenceError.activeAction,
          requestedAction: fenceError.requestedAction,
        },
      };
    }
    case 'WorkspaceTrustGrantIneffectiveError':
      // The REST twin answers this refusal 409 `trust_grant_ineffective`
      // (routes/workspace-trust.ts); without this arm ACP clients get the
      // opaque default frame and cannot branch on the refusal.
      // REST 側の対応ルート（routes/workspace-trust.ts）はこの拒否に 409 `trust_grant_ineffective` で答える。
      // この分岐が無いと ACP クライアントは不透明なデフォルトのフレームを受け取り、拒否理由で分岐できない。
      return {
        code: RPC.INVALID_PARAMS,
        message: errMsg(err),
        data: { errorKind: 'trust_grant_ineffective', httpStatus: 409 },
      };
    case 'BridgeChannelQuarantinedError': {
      const unavailableError = err as BridgeChannelQuarantinedError;
      return {
        code: RPC.INTERNAL_ERROR,
        message: unavailableError.message,
        data: {
          code: 'acp_channel_unavailable',
          errorKind: 'acp_channel_unavailable',
          httpStatus: 503,
          retryable: true,
          reason: unavailableError.reason,
          retryAfterSeconds: unavailableError.retryAfterSeconds,
        },
      };
    }
    case 'SessionArchivedError':
      return {
        code: RPC.INTERNAL_ERROR,
        message: errMsg(err),
        data: {
          errorKind: 'session_archived',
          sessionId: (err as { sessionId?: unknown }).sessionId,
        },
      };
    case 'SessionConflictError':
      return {
        code: RPC.INTERNAL_ERROR,
        message: errMsg(err),
        data: {
          errorKind: 'session_conflict',
          sessionId: (err as { sessionId?: unknown }).sessionId,
        },
      };
    case 'SessionIdCaseConflictError':
      return {
        code: RPC.INTERNAL_ERROR,
        message: errMsg(err),
        data: {
          errorKind: 'session_conflict',
          sessionId: (err as { sessionId?: unknown }).sessionId,
        },
      };
    case 'SessionArchivingError':
      return {
        code: RPC.INTERNAL_ERROR,
        message: errMsg(err),
        data: {
          errorKind: 'session_archiving',
          sessionId: (err as { sessionId?: unknown }).sessionId,
        },
      };
    case 'InvalidSessionMetadataError':
      return {
        code: RPC.INVALID_PARAMS,
        message: errMsg(err),
        data: {
          httpStatus: 400,
          errorKind: 'invalid_metadata',
          field: (err as { field?: unknown }).field,
        },
      };
    case 'SessionNotFoundError':
    case 'InvalidSessionScopeError':
    case 'WorkspaceMismatchError':
    case 'InvalidClientIdError':
      return { code: RPC.INVALID_PARAMS, message: errMsg(err) };
    case 'SessionLimitExceededError':
      return {
        code: RPC.INTERNAL_ERROR,
        message: errMsg(err),
        data: {
          errorKind: 'session_limit_exceeded',
          limit: (err as { limit?: unknown }).limit,
          scope: 'workspace',
          retryable: true,
        },
      };
    case 'WorkspaceGenerationClosedError':
      return {
        code: RPC.INTERNAL_ERROR,
        message: 'Workspace runtime is not active.',
        data: {
          errorKind: 'workspace_runtime_unavailable',
          httpStatus: 503,
          retryable: true,
        },
      };
    case 'TotalSessionLimitExceededError':
      return {
        code: RPC.INTERNAL_ERROR,
        message: errMsg(err),
        data: {
          errorKind: 'session_limit_exceeded',
          limit: (err as { limit?: unknown }).limit,
          scope: (err as { scope?: unknown }).scope,
          retryable: true,
        },
      };
    case 'SystemOverloadedError': {
      const loadErr = err as {
        reason?: unknown;
        loadRatio?: unknown;
        eventLoopLagP99Ms?: unknown;
      };
      return {
        code: RPC.INTERNAL_ERROR,
        message: errMsg(err),
        data: {
          errorKind: 'system_overloaded',
          httpStatus: 503,
          retryable: true,
          reason: loadErr.reason,
          loadRatio: loadErr.loadRatio,
          eventLoopLagP99Ms: loadErr.eventLoopLagP99Ms,
        },
      };
    }
    case 'PromptQueueFullError': {
      const promptErr = err as {
        sessionId?: unknown;
        limit?: unknown;
        pendingCount?: unknown;
      };
      return {
        code: RPC.INTERNAL_ERROR,
        message: errMsg(err),
        data: {
          errorKind: 'prompt_queue_full',
          sessionId: promptErr.sessionId,
          limit: promptErr.limit,
          pendingCount: promptErr.pendingCount,
        },
      };
    }
    default:
      // 【補足】未知のエラーは内部情報（スタックやパス）を漏らさないよう、固定文言の汎用エラーにする。
      return {
        code: RPC.INTERNAL_ERROR,
        message: 'Internal error',
        data: { errorKind: 'internal' },
      };
  }
}

// 【補足】リクエスト id と例外から、そのまま送信できる JSON-RPC エラーフレームを作る小ヘルパー。
function rpcErrorFrame(id: JsonRpcId, err: unknown) {
  const { code, message, data } = toRpcError(err);
  return error(id, code, message, data);
}

/**
 * The ACP protocol version this transport speaks (ACP stable = 1).
 *
 * 日本語
 * このトランスポートが話す ACP プロトコルのバージョン（ACP 安定版 = 1）。
 */
export const ACP_PROTOCOL_VERSION = 1;

// 【補足】Live Voice 用「Conversations」ワークスペースのセッション隔離機能。指定されている場合、
// 通常の session/new は拒否され、復元時はセッション専用ディレクトリを materialize（実体化）する。
// `isSessionActive?(...)` の `?` はメソッド自体が省略可能（オプショナル）であることを示す。
export interface LiveSessionIsolation {
  materializeConversationDirectory(sessionId: string): Promise<string>;
  isSessionActive?(sessionId: string): boolean;
}

// 【補足】`Pick<T, K>` は型 T から K のプロパティだけを抜き出す型。ここでは旧形式 standalone セッションの
// 互換復元メソッドだけを要求し、テストで差し替えやすくしている。
export type LegacyStandaloneSessionRestorer = Pick<
  StandaloneSessionService,
  'restoreLegacyForCompatibility'
>;

// 【補足】セッション操作に使うランタイム一式（ブリッジ・ランタイム基底ディレクトリ・ワークスペース ID）。
// マルチワークスペース構成では getSessionRuntimeContext() が「選択中のランタイム」を返す。
interface AcpSessionRuntimeContext {
  readonly bridge: HttpAcpBridge;
  readonly sessionRuntimeBaseDir: string;
  readonly workspaceId?: string;
}

// 【補足】session/new の approvalMode を検証する。undefined（未指定）/ null（不正値）/ 有効な ApprovalMode の 3 状態。
function parseRequestedApprovalMode(
  value: unknown,
): ApprovalMode | null | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'string' ||
    !APPROVAL_MODES.includes(value as ApprovalMode)
  ) {
    return null;
  }
  return value as ApprovalMode;
}

/**
 * Routes JSON-RPC messages between the HTTP transport and the
 * `HttpAcpBridge`. Inbound client messages map to bridge calls; the
 * bridge's `BridgeEvent`s map back to JSON-RPC frames on the matching
 * session stream (see the design doc §4 translation table).
 *
 * 日本語
 * HTTP トランスポートと `HttpAcpBridge` の間で JSON-RPC メッセージを中継する。クライアントからの
 * 受信メッセージはブリッジ呼び出しに対応付けられ、ブリッジの `BridgeEvent` は対応するセッション
 * ストリーム上の JSON-RPC フレームへ戻される（設計ドキュメント §4 の変換表を参照）。
 * 【補足】設計ドキュメントは docs/design/daemon-acp-http/README.md（§4 が変換表）。
 * コンストラクタはすべて「パラメータプロパティ」（`private readonly x: T` を引数に書くとフィールド定義と
 * 代入を同時に行う TS 構文）。主な依存:
 * - bridge: ACP 子プロセスとの橋渡し（セッション作成・プロンプト送信・イベント購読など）
 * - workspace: ワークスペース単位の設定/MCP/権限などのサービス
 * - registry: 接続（AcpConnection）と保留中のクライアント要求の管理
 * - isWorkspaceTrusted / captureGenerationAssertion: 信頼判定とワークスペース世代のガード
 * 生成元: packages/cli/src/serve/acp-http/index.ts。
 */
export class AcpDispatcher {
  private readonly agentManager;

  constructor(
    private readonly bridge: HttpAcpBridge,
    private readonly boundWorkspace: string,
    private readonly getEnv: () => Readonly<NodeJS.ProcessEnv>,
    private readonly workspace: DaemonWorkspaceService,
    private readonly workspaceRememberLane: WorkspaceRememberTaskLane,
    private readonly requestedSessionIdAdmission: RequestedSessionIdAdmission,
    private readonly fsFactory?: WorkspaceFileSystemFactory,
    private readonly deviceFlowRegistry?: DeviceFlowRegistry,
    private readonly sessionShellCommandEnabled: boolean = false,
    private readonly registry?: ConnectionRegistry,
    private readonly archiveCoordinator: SessionArchiveCoordinator = new SessionArchiveCoordinator(),
    private readonly isWorkspaceTrusted: () => boolean = () => true,
    private readonly captureGenerationAssertion: () =>
      | (() => void)
      | undefined = () => undefined,
    private readonly liveSessionIsolation?: LiveSessionIsolation,
    private readonly sessionRuntimeBaseDir: string = Storage.getRuntimeBaseDir(),
    private readonly getSessionRuntimeContext: () => AcpSessionRuntimeContext = () => ({
      bridge,
      sessionRuntimeBaseDir,
    }),
    private readonly standaloneSessionService?: LegacyStandaloneSessionRestorer,
  ) {
    this.agentManager = createDaemonSubagentManager(boundWorkspace);
  }

  // 【補足】ワークスペースのセッション一覧キャッシュ（server/session-list.ts。server.ts 経由で import）を、指定したアーカイブ状態分だけ無効化する。
  private invalidateSessionLists(
    archiveStates: readonly SessionArchiveState[],
  ): void {
    invalidateWorkspaceSessionListCache({
      runtimeBaseDir: this.sessionRuntimeBaseDir,
      workspaceCwd: this.boundWorkspace,
      archiveStates,
    });
  }

  // Combined invalidate-and-mark for catalog mutations whose conservative
  // finally-semantics match (delete/archive/unarchive). The revision advance
  // always follows the cache invalidation so a newly exposed version never
  // precedes it. Exact no-op paths (e.g. metadata rename) gate the mark on
  // an actual change via the bridge instead of using this helper.
  // 保守的な finally 方式のセマンティクスが合うカタログ変更（delete/archive/unarchive）向けに、
  // キャッシュ無効化とカタログ変更マークをまとめて行う。リビジョンを進めるのは常にキャッシュ無効化の後なので、
  // 新しく公開されるバージョンが無効化より先に見えることはない。厳密な no-op になり得る経路
  // （例: メタデータの名前変更）はこのヘルパーを使わず、ブリッジ経由で実際に変化があったときだけマークする。
  private invalidateSessionListsAndMarkCatalog(
    archiveStates: readonly SessionArchiveState[],
  ): void {
    this.invalidateSessionLists(archiveStates);
    this.bridge.markSessionCatalogChanged();
  }

  // 【補足】mutation（非同期の変更処理）を実行し、成功・失敗にかかわらず finally で一覧キャッシュを無効化する。
  // 失敗しても一部だけ反映された可能性があるため、常に無効化するのが安全側。
  private async runWithSessionListInvalidation<T>(
    archiveStates: readonly SessionArchiveState[],
    mutation: () => Promise<T>,
  ): Promise<T> {
    try {
      return await mutation();
    } finally {
      this.invalidateSessionListsAndMarkCatalog(archiveStates);
    }
  }

  // 【補足】ワークスペースの worktree ルート設定（環境変数・信頼状態を考慮）を解決する。SessionService 生成時に使う。
  private getWorktreeRootSetting(workspaceCwd = this.boundWorkspace): string {
    return resolveWorkspaceWorktreeRootSetting(workspaceCwd, {
      environment: this.getEnv(),
      workspaceTrusted: this.isWorkspaceTrusted(),
    });
  }

  // 【補足】応答をクライアントへ届けられず「孤児」になったセッションを片付ける。
  // removePersistedSession=true なら永続化済みの記録ごと削除（誰も参照していない場合のみ）、
  // false ならアタッチ数 0 を条件にライブセッションを kill するだけ。失敗はログのみで握りつぶす（ベストエフォート）。
  private removeOrphanSession(
    sessionId: string,
    removePersistedSession = false,
    runtime: AcpSessionRuntimeContext = this.getSessionRuntimeContext(),
  ): Promise<unknown> {
    const cleanup = removePersistedSession
      ? deleteDaemonSessionIfOrphan({
          sessionId,
          service: new SessionService(this.boundWorkspace, {
            runtimeBaseDir: runtime.sessionRuntimeBaseDir,
            worktreeRoot: this.getWorktreeRootSetting(),
          }),
          bridge: runtime.bridge,
          coordinator: this.archiveCoordinator,
        })
      : runtime.bridge.killSession(sessionId, { requireZeroAttaches: true });
    return cleanup.catch((err) => {
      writeStderrLine(
        `qwen serve: /acp orphan killSession(${logSafe(sessionId)}) failed: ${logSafe(errMsg(err))}`,
      );
      return undefined;
    });
  }

  // 【補足】session/new・load・resume・fork の成功応答に付ける「配送レシート（DeliveryReceipt）」を作る。
  // 応答フレームが実際にクライアントへ届いたかどうかで、セッション所有権を確定するか巻き戻すかを決める仕組み:
  // - delivered: 届いた → 接続がまだ所有権を確定できる状態なら commit（binding に clientId を記録し ownSession）。
  //   できない（別の所有者に置き換わった等）なら、セッションは消さずにクライアントだけ detach する。
  // - outcomeUnknown: 届いたか不明 → 接続が生きていれば commit、そうでなければ detach のみ。
  // - discarded: 届かなかった → rollback。既存セッションへのアタッチなら detach、新規作成なら孤児として削除。
  // armInitialReplay: 初回リプレイ（読み込んだ履歴の再送）を予約する。`settled` フラグで二重確定を防ぐ。
  private ownershipReceipt(
    conn: AcpConnection,
    sessionId: string,
    clientId: string | undefined,
    attached: boolean,
    runtime: AcpSessionRuntimeContext,
    options: { initialReplayPending?: boolean; removePersisted?: boolean } = {},
  ): DeliveryReceipt & { armInitialReplay(): boolean } {
    let settled = false;
    const ownershipIdentity = conn.captureSessionOwnershipIdentity(sessionId);
    const releaseIdentity = () =>
      conn.releaseSessionOwnershipIdentity(sessionId, ownershipIdentity);
    const detachWithoutDeleting = () => {
      try {
        void runtime.bridge.detachClient(sessionId, clientId).catch(() => {});
      } catch {
        // Best-effort settlement; teardown must continue settling receipts.
        // ベストエフォートの確定処理。ここで失敗しても、後片付け（teardown）は他のレシートの確定を続けなければならない。
      }
    };
    const commit = () => {
      settled = true;
      const binding = conn.getOrCreateSession(sessionId);
      binding.clientId = clientId;
      if (options.initialReplayPending) {
        conn.markInitialReplayPending(sessionId);
      }
      conn.ownSession(sessionId);
      releaseIdentity();
    };
    const rollback = () => {
      if (settled) return;
      settled = true;
      if (attached) {
        try {
          void runtime.bridge.detachClient(sessionId, clientId).catch(() => {});
        } catch {
          // Best-effort rollback; teardown must continue settling other receipts.
          // ベストエフォートの巻き戻し。失敗しても teardown は他のレシートの確定を続けなければならない。
        }
      } else {
        try {
          void this.removeOrphanSession(
            sessionId,
            options.removePersisted === true,
            runtime,
          );
        } catch {
          // Best-effort rollback; teardown must continue settling other receipts.
          // ベストエフォートの巻き戻し。失敗しても teardown は他のレシートの確定を続けなければならない。
        }
      }
      releaseIdentity();
    };
    return {
      armInitialReplay: () => {
        if (
          settled ||
          !conn.canCommitSessionOwnership(sessionId, ownershipIdentity)
        ) {
          return false;
        }
        conn.markInitialReplayPending(sessionId);
        return true;
      },
      delivered: () => {
        if (settled) return;
        if (!conn.canCommitSessionOwnership(sessionId, ownershipIdentity)) {
          settled = true;
          detachWithoutDeleting();
          releaseIdentity();
          return;
        }
        commit();
      },
      outcomeUnknown: () => {
        if (settled) return;
        if (
          !conn.destroyed &&
          conn.canCommitSessionOwnership(sessionId, ownershipIdentity)
        ) {
          commit();
        } else {
          settled = true;
          detachWithoutDeleting();
          releaseIdentity();
        }
      },
      discarded: rollback,
    };
  }

  /**
   * Build the `WorkspaceRequestContext` for workspace-scoped operations
   * routed through the workspace service. The ACP dispatch has no session
   * context, so `sessionId` is omitted.
   *
   * 日本語
   * ワークスペースサービス経由で処理するワークスペーススコープの操作用に `WorkspaceRequestContext` を組み立てる。
   * ACP のディスパッチにはセッション文脈が無いので `sessionId` は省略する。
   */
  private wsCtx(conn: AcpConnection, method: string): WorkspaceRequestContext {
    return {
      originatorClientId: conn.clientId,
      route: `ACP ${method}`,
      workspaceCwd: this.boundWorkspace,
    };
  }

  // 【補足】任意の `workspaceCwd` パラメータを検証する。指定があっても、正規化後にこのディスパッチャが
  // バインドされたワークスペースと一致しなければ WorkspaceMismatchError（別ワークスペースの操作は不可）。
  private parseBoundWorkspaceParam(params: Record<string, unknown>): string {
    const rawWorkspace =
      typeof params['workspaceCwd'] === 'string'
        ? params['workspaceCwd']
        : undefined;
    if (rawWorkspace === undefined) {
      return this.boundWorkspace;
    }
    const requestedWorkspace = canonicalizeWorkspace(
      parseOptionalWorkspaceCwd({ cwd: rawWorkspace }, this.boundWorkspace),
    );
    if (requestedWorkspace !== this.boundWorkspace) {
      throw new WorkspaceMismatchError(this.boundWorkspace, requestedWorkspace);
    }
    return requestedWorkspace;
  }

  // 【補足】セッション作成/復元時の `cwd` を検証する。通常は検証済みの cwd をそのまま返すが、
  // Live セッション隔離が有効なときは、バインド済みワークスペース以外を指す cwd を拒否する。
  private parseSessionWorkspaceCwd(params: Record<string, unknown>): string {
    const requestedWorkspace = parseOptionalWorkspaceCwd(
      params,
      this.boundWorkspace,
    );
    if (
      !this.liveSessionIsolation ||
      requestedWorkspace === this.boundWorkspace
    ) {
      return requestedWorkspace;
    }
    const canonicalWorkspace = canonicalizeWorkspace(requestedWorkspace);
    if (canonicalWorkspace !== this.boundWorkspace) {
      throw new WorkspaceMismatchError(this.boundWorkspace, canonicalWorkspace);
    }
    return this.boundWorkspace;
  }

  // 【補足】一括操作（sessions/delete・archive・unarchive）用の sessionIds を検証し、Set で重複除去して返す（最大 100 件）。
  private parseSessionIds(params: Record<string, unknown>): string[] {
    const sessionIds = params['sessionIds'];
    if (
      !Array.isArray(sessionIds) ||
      sessionIds.length === 0 ||
      sessionIds.length > 100 ||
      !sessionIds.every((s) => typeof s === 'string')
    ) {
      throw new AcpParamError(
        '`sessionIds` must be non-empty string array (max 100)',
      );
    }
    return [...new Set(sessionIds as string[])];
  }

  private parseResolveConflicts(params: Record<string, unknown>): boolean {
    const value = params['resolveConflicts'];
    if (value === undefined) return false;
    if (typeof value !== 'boolean') {
      throw new AcpParamError('`resolveConflicts` must be a boolean');
    }
    return value;
  }

  private parseRequireIdle(params: Record<string, unknown>): boolean {
    const value = params['requireIdle'];
    if (value === undefined) return false;
    if (typeof value !== 'boolean') {
      throw new AcpParamError('`requireIdle` must be a boolean');
    }
    return value;
  }

  // 【補足】通話中（アクティブ）の Live Voice セッションを close/delete/archive しようとした場合に
  // 409 相当のエラーを送り true を返す。呼び出し側は true なら処理を中断する。
  private rejectActiveLiveSessionMutation(
    conn: AcpConnection,
    id: JsonRpcId | undefined,
    sessionIds: readonly string[],
  ): boolean {
    const activeSessionId = sessionIds.find((sessionId) =>
      this.liveSessionIsolation?.isSessionActive?.(sessionId),
    );
    if (!activeSessionId) return false;
    if (id !== undefined) {
      conn.sendConn(
        error(
          id,
          RPC.INVALID_REQUEST,
          'An active Live Voice session cannot be closed, deleted, or archived. Stop or replace the Live call first.',
          {
            errorKind: 'live_session_active',
            httpStatus: 409,
            sessionId: activeSessionId,
          },
        ),
      );
    }
    return true;
  }

  private serializeSessionErrors(
    errors: Array<{ sessionId: string; error: unknown }>,
  ): Array<{ sessionId: string; error: string }> {
    return errors.map((e) => ({
      sessionId: e.sessionId,
      error: errMsg(e.error),
    }));
  }

  /**
   * Build the bridge context for a per-session call. Echoes the clientId the
   * bridge STAMPED at create/attach (the connection's own id is unregistered
   * and would be rejected) and threads `fromLoopback` so the `local-only`
   * permission policy can gate votes by transport — symmetric with the REST
   * surface's `detectFromLoopback(req)`.
   *
   * Throws when no stamped clientId is present: the only callers reach here
   * AFTER `requireOwned`, so the binding must exist and carry the bridge's
   * id. A missing id means an invariant broke (a `session/new`/`load` that
   * didn't record it) — fail loud rather than silently send an unregistered
   * id whose rejection surfaces asynchronously, far from the cause.
   *
   * 日本語
   * セッション単位のブリッジ呼び出し用コンテキストを組み立てる。ブリッジが作成/アタッチ時に刻印（STAMP）した
   * clientId をそのまま返す（接続自身の id はブリッジに登録されていないので拒否される）。また `fromLoopback`
   * を受け渡し、`local-only` 権限ポリシーがトランスポートごとに投票を制限できるようにする
   * （REST 側の `detectFromLoopback(req)` と対称）。
   *
   * 刻印済み clientId が無ければ throw する: 呼び出し元は必ず `requireOwned` の後にここへ来るので、
   * バインディングが存在しブリッジの id を持っているはずである。id が無いのは不変条件が壊れた
   * （それを記録しなかった `session/new`/`load` がある）ことを意味する。登録されていない id を黙って送り、
   * 原因から遠く離れた場所で非同期に拒否が表面化するよりも、ここで大きな音を立てて失敗させる。
   */
  private sessionCtx(
    conn: AcpConnection,
    sessionId: string,
    fromLoopback: boolean,
  ): { clientId: string; fromLoopback: boolean } {
    const clientId = conn.sessions.get(sessionId)?.clientId;
    if (!clientId) {
      throw new Error(
        `no bridge-stamped clientId for session ${sessionId} (ownership invariant violated)`,
      );
    }
    return { clientId, fromLoopback };
  }

  /**
   * The session's ACP-shaped config options supported by this HTTP transport
   * (model, mode, and workflow_mode), read from the child's own session state.
   * Every response built from this helper (`session/new`,
   * `session/load`/`session/resume`, `session/fork`, and the
   * `session/set_config_option` result) is gated to the ids the transport
   * can route. Raw-state surfaces (context status, REST load/resume state)
   * retain other child options but omit Workflow mode for untrusted workspaces.
   * Best-effort — `undefined` on error.
   *
   * 日本語
   * この HTTP トランスポートがサポートする、セッションの ACP 形式の設定項目（model, mode, workflow_mode）を、
   * 子プロセス自身のセッション状態から読み取って返す。このヘルパーから作られるすべての応答
   * （`session/new`、`session/load`/`session/resume`、`session/fork`、`session/set_config_option` の結果）は、
   * トランスポートがルーティングできる id に絞り込まれる。生の状態を返す経路（コンテキスト状態、REST の
   * load/resume の state）は子プロセスの他の項目も残すが、未信頼ワークスペースでは Workflow モードを除く。
   * ベストエフォートで、エラー時は `undefined`。
   */
  private async configOptionsFor(
    sessionId: string,
    bridge: HttpAcpBridge = this.bridge,
  ): Promise<unknown[] | undefined> {
    try {
      const ctx = (await bridge.getSessionContextStatus(sessionId)) as {
        state?: { configOptions?: unknown };
      };
      return this.filterConfigOptions(ctx?.state?.configOptions);
    } catch (err) {
      writeStderrLine(
        `qwen serve: /acp configOptionsFor(${logSafe(sessionId)}) failed: ${logSafe(errMsg(err))}`,
      );
      return undefined;
    }
  }

  // 【補足】設定項目配列を HTTP_ACP_CONFIG_OPTION_IDS に含まれる id だけに絞る。さらに workflow_mode は
  // SSH ワークスペースまたは未信頼ワークスペースでは除外する（ワークフロー機能を使わせない fail-closed）。
  private filterConfigOptions(options: unknown): unknown[] | undefined {
    return Array.isArray(options)
      ? options.filter(
          (option) =>
            isObject(option) &&
            HTTP_ACP_CONFIG_OPTION_IDS.includes(option['id'] as string) &&
            !(
              option['id'] === 'workflow_mode' &&
              (this.fsFactory?.sshWorkspace || !this.isWorkspaceTrusted())
            ),
        )
      : undefined;
  }

  /**
   * Extract ACP-standard `SessionModelState` from configOptions.
   * ConfigOptions carry model info as `{ category: 'model', type: 'select',
   * currentValue, options }`. Maps to `{ currentModelId, availableModels }`.
   *
   * 日本語
   * configOptions から ACP 標準の `SessionModelState` を取り出す。configOptions はモデル情報を
   * `{ category: 'model', type: 'select', currentValue, options }` の形で持っているので、
   * それを `{ currentModelId, availableModels }` に変換する。
   */
  private extractModelState(
    configOptions: unknown[] | undefined,
  ): { currentModelId: string; availableModels: unknown[] } | undefined {
    if (!configOptions) return undefined;
    const modelOpt = configOptions.find(
      (o) =>
        typeof o === 'object' &&
        o !== null &&
        (o as Record<string, unknown>)['category'] === 'model',
    ) as Record<string, unknown> | undefined;
    if (!modelOpt) return undefined;
    const currentModelId = String(modelOpt['currentValue'] ?? '');
    const options = Array.isArray(modelOpt['options'])
      ? modelOpt['options']
      : [];
    return {
      currentModelId,
      availableModels: options.map((opt: unknown) => {
        const o = opt as Record<string, unknown>;
        return { id: String(o['value'] ?? o['id'] ?? '') };
      }),
    };
  }

  /**
   * Extract ACP-standard `SessionModeState` from configOptions.
   * ConfigOptions carry mode info as `{ category: 'mode', type: 'select',
   * currentValue, options }`. Maps to `{ currentModeId, availableModes }`.
   *
   * 日本語
   * configOptions から ACP 標準の `SessionModeState` を取り出す。configOptions はモード情報を
   * `{ category: 'mode', type: 'select', currentValue, options }` の形で持っているので、
   * それを `{ currentModeId, availableModes }` に変換する。
   */
  private extractModeState(
    configOptions: unknown[] | undefined,
  ): { currentModeId: string; availableModes: unknown[] } | undefined {
    if (!configOptions) return undefined;
    const modeOpt = configOptions.find(
      (o) =>
        typeof o === 'object' &&
        o !== null &&
        (o as Record<string, unknown>)['category'] === 'mode',
    ) as Record<string, unknown> | undefined;
    if (!modeOpt) return undefined;
    const currentModeId = String(modeOpt['currentValue'] ?? '');
    const options = Array.isArray(modeOpt['options']) ? modeOpt['options'] : [];
    return {
      currentModeId,
      availableModes: options.map((opt: unknown) => {
        const o = opt as Record<string, unknown>;
        return { id: String(o['value'] ?? o['id'] ?? '') };
      }),
    };
  }

  /**
   * Release a delivery copy. A workflow-owned request can outlive this
   * binding and is settled by the bridge when the workflow or owner ends.
   *
   * 日本語
   * 配送用のコピー（放棄された権限要求）を解放する。ワークフローが所有する要求はこのバインディングより
   * 長生きし得るため、ワークフローまたは所有者が終了したときにブリッジ側で決着させる。
   * 【補足】通常の要求は「cancelled」で回答してブリッジの仲介役（mediator）を解放する。戻り値 true は
   * 「解放済み（または不要）」、false は「失敗したので保留エントリを残して後で再試行すべき」を意味する。
   * 呼び出し元: index.ts が ConnectionRegistry のコンストラクタに渡すコールバック（registry の teardown＝
   * abandonPendingForSession 等から呼ばれる）と、本ファイル内の各フォールバック（session/permission・
   * translateEvent・resolveClientResponse）。
   */
  cancelAbandonedPermission(
    req: Pick<
      PendingClientRequest,
      'sessionId' | 'bridgeRequestId' | 'backgroundWorkflowApproval'
    >,
    clientId: string | undefined,
  ): boolean {
    if (req.backgroundWorkflowApproval) return true;
    try {
      this.bridge.respondToSessionPermission(
        req.sessionId,
        req.bridgeRequestId,
        { outcome: { outcome: 'cancelled' } } as unknown as Parameters<
          HttpAcpBridge['respondToSessionPermission']
        >[2],
        clientId !== undefined ? { clientId } : undefined,
      );
      return true;
    } catch (err) {
      // "Session already gone" is the common, expected path (treat as done).
      // Any OTHER failure means the mediator may still be stuck — log it AND
      // report failure so a caller can keep the pending entry for a later
      // teardown retry rather than dropping it.
      // 「セッションは既に無い」はよくある想定内の経路（完了扱いにする）。それ以外の失敗は、仲介役（mediator）が
      // まだ詰まったままかもしれないことを意味する。ログを出したうえで失敗を報告し、呼び出し側が保留エントリを
      // 捨てずに残して、後の teardown で再試行できるようにする。
      const msg = errMsg(err);
      if (/not found|unknown session/i.test(msg)) return true;
      writeStderrLine(
        `qwen serve: /acp cancelAbandonedPermission(${logSafe(req.sessionId)}) failed: ${logSafe(msg)}`,
      );
      return false;
    }
  }

  /**
   * Build the `initialize` result advertising standard + `_qwen` caps.
   * Negotiates the protocol version: we only implement stable V1, so we
   * clamp to `[1, ACP_PROTOCOL_VERSION]` — a client asking for 0/negative
   * (ACP marks V0 a pre-release fallback) or a future version gets `1`
   * rather than an echoed version we don't actually implement.
   *
   * 日本語
   * 標準機能と `_qwen` 拡張機能を広告する `initialize` の結果を組み立てる。プロトコルバージョンの交渉も行う:
   * 実装しているのは安定版 V1 だけなので `[1, ACP_PROTOCOL_VERSION]` の範囲に丸める。0 や負の値
   * （ACP は V0 をプレリリースのフォールバックと位置づけている）や将来のバージョンを求めたクライアントには、
   * 実装していないバージョンをオウム返しするのではなく `1` を返す。
   * 【補足】呼び出し元は index.ts の initialize 処理（接続を発行するのはそちら側）。
   */
  buildInitializeResult(
    connectionId: string,
    requestedVersion?: unknown,
  ): Record<string, unknown> {
    const requested =
      typeof requestedVersion === 'number' && Number.isFinite(requestedVersion)
        ? requestedVersion
        : ACP_PROTOCOL_VERSION;
    const negotiated = Math.max(1, Math.min(requested, ACP_PROTOCOL_VERSION));
    return {
      protocolVersion: negotiated,
      agentCapabilities: {
        loadSession: true,
        // Mirror acpAgent.ts promptCapabilities: #resolvePrompt handles audio
        // blocks identically to image (both become inlineData Parts).
        // acpAgent.ts の promptCapabilities に合わせる: #resolvePrompt は audio ブロックを image と同じように
        // 扱う（どちらも inlineData の Part になる）。
        promptCapabilities: {
          image: true,
          audio: true,
          embeddedContext: true,
        },
        // Model + mode are exposed via the STANDARD `session/set_config_option`
        // (categories `model`/`mode`); advertise that here.
        // モデルとモードは標準の `session/set_config_option`（カテゴリ `model`/`mode`）で公開するので、ここで広告する。
        configOptions: true,
        // Vendor extensions are advertised under `_meta` keyed by domain
        // (ACP convention, e.g. `_meta: { "zed.dev": … }`). Clients
        // feature-detect before calling `_qwen/…` methods.
        // ベンダー拡張は、ドメインをキーとした `_meta` の下で広告する（ACP の慣習。例: `_meta: { "zed.dev": … }`）。
        // クライアントは `_qwen/…` メソッドを呼ぶ前に機能検出を行う。
        _meta: {
          [QWEN_META_KEY]: {
            connectionId,
            workspaceCwd: this.boundWorkspace,
            methods: advertisedQwenVendorMethods(
              this.sessionShellCommandEnabled,
            ).filter(
              (method) =>
                !this.fsFactory?.sshWorkspace || SSH_METHODS.has(method),
            ),
          },
          imageCapability: IMAGE_CAPABILITY,
        },
      },
    };
  }

  /**
   * Gate a per-session operation on connection ownership. Sends a JSON-RPC
   * error and returns false when this connection never created/attached
   * the session (prevents driving or eavesdropping on another
   * connection's session). `session/new|load|resume` are the
   * ownership-GRANTING ops and skip this.
   *
   * 日本語
   * セッション単位の操作を、接続がそのセッションを所有しているかどうかでゲートする。この接続がセッションを
   * 作成/アタッチしたことが無ければ JSON-RPC エラーを送って false を返す（他の接続のセッションを操作したり
   * 盗聴したりするのを防ぐ）。`session/new|load|resume` は所有権を「付与する」操作なのでこのチェックを通らない。
   */
  private requireOwned(
    conn: AcpConnection,
    sessionId: string,
    id: JsonRpcId | undefined,
  ): boolean {
    if (conn.ownsSession(sessionId)) return true;
    if (id === undefined) {
      // Notification (no id) for an unowned session: no wire response to
      // send, so log it — otherwise "my cancel did nothing" is undebuggable.
      // 所有していないセッションへの通知（id 無し）: 返すべき応答が無いのでログに残す。そうしないと
      // 「cancel が効かなかった」という問題をデバッグできない。
      writeStderrLine(
        `qwen serve: /acp notification for unowned session ${logSafe(sessionId)} (dropped)`,
      );
      return false;
    }
    conn.sendConn(
      error(
        id,
        RPC.INVALID_PARAMS,
        `Session ${sessionId} is not owned by this connection`,
      ),
    );
    return false;
  }

  // 【補足】所有権チェックに通ったうえで、アーカイブ調整役（SessionArchiveCoordinator）の「共有ロック」下で fn を実行する。
  // 共有ロック中は同じセッションの archive/delete（排他ロック）と並行しないので、変更途中に消される心配がない。
  private async withMutableOwned(
    conn: AcpConnection,
    sessionId: string,
    id: JsonRpcId | undefined,
    fn: () => Promise<void> | void,
  ): Promise<void> {
    if (!this.requireOwned(conn, sessionId, id)) return;
    await this.archiveCoordinator.runSharedMany([sessionId], async () => {
      await fn();
    });
  }

  // 【補足】エージェント→クライアント方向の保留中リクエスト（主に権限要求）を、まず自接続から、
  // 無ければレジストリ全体（同じセッションを共有する兄弟接続）から探す。
  private findPendingClientRequest(
    conn: AcpConnection,
    id: string,
  ): PendingClientRequestRef | undefined {
    const req = conn.pending.get(id);
    if (req) return { conn, id, req };
    return this.registry?.findPendingClientRequest(id);
  }

  private dropResolvedPermission(conn: AcpConnection, id: string): void {
    // Delete the exact resolved entry by its `conn.pending` map key. Under
    // multi-client attach, sibling connections can hold their own pending
    // entries sharing this one's `bridgeRequestId` (see
    // ConnectionRegistry.findPendingPermission), so re-matching by
    // `bridgeRequestId` could delete a sibling's entry and orphan the one we
    // just resolved. The siblings' now-moot entries are reaped at teardown.
    // 解決済みのエントリを、`conn.pending` マップのキーで正確に削除する。複数クライアントがアタッチしている場合、
    // 兄弟接続が同じ `bridgeRequestId` を共有する自分用の保留エントリを持つことがある
    // （ConnectionRegistry.findPendingPermission 参照）。`bridgeRequestId` で照合し直すと兄弟のエントリを
    // 消してしまい、今解決したばかりのエントリが孤児になり得る。兄弟側の不要になったエントリは teardown で回収される。
    conn.pending.delete(id);
  }

  /**
   * Drop ONLY the calling connection's own pending permission entry for
   * `requestId`, never a sibling co-owner's. Under the consensus policy a vote
   * (or an unexpected vote error) from connection B must not delete connection
   * A's still-needed entry, which would stall the quorum. A connection that
   * never streamed the request holds no entry, so this is a no-op for it.
   *
   * 日本語
   * `requestId` に対する保留中の権限エントリのうち、呼び出し元接続「自身の」ものだけを削除する。兄弟の共同所有者の
   * エントリは決して消さない。合意（consensus）ポリシーでは、接続 B の投票（や想定外の投票エラー）で、まだ必要な
   * 接続 A のエントリを消してはならない（定足数＝quorum が揃わず停止してしまう）。要求をストリームで受け取って
   * いない接続はエントリを持たないので、その場合は何もしない。
   * 【補足】workflowOnly=true のときはバックグラウンドワークフローの承認エントリだけを対象にする。
   */
  private dropOwnPendingPermission(
    conn: AcpConnection,
    requestId: string,
    workflowOnly = false,
  ): void {
    for (const [pid, preq] of conn.pending) {
      if (
        preq.bridgeRequestId === requestId &&
        (!workflowOnly || preq.backgroundWorkflowApproval)
      ) {
        conn.pending.delete(pid);
        return;
      }
    }
  }

  /**
   * Handle one inbound POST message. Returns nothing — every reply is
   * delivered asynchronously on a long-lived SSE stream per the RFD
   * (`POST` itself answers `202`). `initialize` is handled by the caller
   * (it mints the connection) and never reaches here.
   *
   * 日本語
   * 受信した POST メッセージを 1 件処理する。戻り値は無い。RFD に従い、すべての応答は長寿命の SSE ストリーム上で
   * 非同期に届けられる（`POST` 自体は `202` を返す）。`initialize` は呼び出し側（接続を発行する側）で処理されるので
   * ここには来ない。
   * 【補足】Storage.runWithResolvedRuntimeBaseDir() で「このワークスペースのランタイム基底ディレクトリ」を
   * 非同期コンテキスト（AsyncLocalStorage 相当）に設定してから handleInRuntime() を実行する。
   * こうすると、処理中に await を挟んでも内部の Storage 呼び出しが正しいディレクトリを参照できる。
   */
  async handle(
    conn: AcpConnection,
    msg: JsonRpcInbound,
    sessionHeader?: string,
    reqLoopback?: boolean,
  ): Promise<void> {
    return Storage.runWithResolvedRuntimeBaseDir(
      this.sessionRuntimeBaseDir,
      () => this.handleInRuntime(conn, msg, sessionHeader, reqLoopback),
    );
  }

  // 【補足】ディスパッチ本体。処理の流れ:
  //  1. クライアントからの JSON-RPC「応答」（エージェント→クライアント要求への返事）なら resolveClientResponse() へ。
  //  2. params を浅くコピーし、sessionId とヘッダーのセッション ID を検索用に正規化（大文字小文字など）。
  //  3. 事前ゲート: SSH ワークスペースで未対応のメソッド → 501、世代スコープのメソッド → 世代が開いているか確認、
  //     信頼必須メソッド × 未信頼ワークスペース → 403、ヘッダーと params の sessionId 不一致 → INVALID_PARAMS。
  //  4. method ごとの switch で処理。応答は replyConn（接続ストリーム）/ replySession（セッションストリーム）で送る。
  //  5. 例外は末尾の catch で toRpcError() によりエラーフレーム化し、成功時と同じ経路（CONN_ROUTED_METHODS で判定）で送る。
  // id が undefined のものは JSON-RPC の「通知」（応答不要）なので、エラーでも返信せずログに留める箇所が多い。
  private async handleInRuntime(
    conn: AcpConnection,
    msg: JsonRpcInbound,
    sessionHeader?: string,
    reqLoopback?: boolean,
  ): Promise<void> {
    // Loopback is evaluated PER REQUEST (the permission-vote POST may arrive
    // from a different peer than `initialize`), falling back to the
    // connection's initialize-time value when the caller didn't supply it.
    // ループバック（127.0.0.1 などローカルからの接続か）はリクエストごとに判定する（権限投票の POST は
    // `initialize` とは別のピアから届くことがある）。呼び出し側が値を渡さなかった場合は、接続の
    // initialize 時点の値にフォールバックする。
    const loopback = reqLoopback ?? conn.fromLoopback;

    // A client's JSON-RPC RESPONSE (to an agent→client request) — wrapped
    // so a throwing bridge call can't reject this promise after index.ts
    // already sent `202` (which would surface as an unhandled rejection).
    // クライアントからの JSON-RPC「応答」（エージェント→クライアント要求への返事）。try で包むことで、
    // index.ts が既に `202` を送った後にブリッジ呼び出しが throw しても、この Promise が reject されない
    // ようにしている（reject されると未処理の Promise 拒否＝unhandled rejection として表面化してしまう）。
    if (isResponse(msg)) {
      try {
        this.resolveClientResponse(conn, msg, loopback);
      } catch (err) {
        writeStderrLine(
          `qwen serve: /acp response handling error: ${logSafe(errMsg(err))}`,
        );
      }
      return;
    }
    if (!isRequest(msg) && !isNotification(msg)) return;

    const method = msg.method;
    const params = {
      ...((isObject(msg.params) ? msg.params : {}) as Record<string, unknown>),
    };
    if (typeof params['sessionId'] === 'string') {
      params['sessionId'] = normalizeSessionIdForLookup(params['sessionId']);
    }
    const normalizedSessionHeader = sessionHeader
      ? normalizeSessionIdForLookup(sessionHeader)
      : undefined;
    const id = isRequest(msg) ? msg.id : undefined;

    if (this.fsFactory?.sshWorkspace && !SSH_METHODS.has(method)) {
      if (id !== undefined) {
        conn.sendConn(
          error(
            id,
            RPC.METHOD_NOT_FOUND,
            'This operation is not supported for SSH workspaces.',
            {
              errorKind: 'ssh_workspace_operation_unsupported',
              httpStatus: 501,
            },
          ),
        );
      }
      return;
    }

    const generationScoped =
      TRUSTED_WORKSPACE_METHODS.has(method) ||
      WORKSPACE_GENERATION_MUTATION_METHODS.has(method);
    const assertGenerationOpen = generationScoped
      ? this.captureGenerationAssertion()
      : undefined;
    try {
      assertGenerationOpen?.();
    } catch (error) {
      if (id !== undefined) {
        conn.sendConn(rpcErrorFrame(id, error));
      }
      return;
    }
    if (TRUSTED_WORKSPACE_METHODS.has(method) && !this.isWorkspaceTrusted()) {
      if (id !== undefined) {
        conn.sendConn(
          error(id, -32003, 'Workspace is not trusted.', {
            errorKind: 'untrusted_workspace',
            httpStatus: 403,
          }),
        );
      }
      return;
    }

    // RFD §2.3: when both are present the `Acp-Session-Id` header and the
    // `sessionId` param MUST agree — reject divergence rather than let a
    // POST act on a session other than the one the header names.
    // RFD §2.3: `Acp-Session-Id` ヘッダーと `sessionId` パラメータの両方がある場合は一致しなければならない。
    // ヘッダーが示すのと別のセッションに POST が作用するのを許さず、不一致は拒否する。
    if (
      normalizedSessionHeader &&
      typeof params['sessionId'] === 'string' &&
      params['sessionId'] !== normalizedSessionHeader
    ) {
      if (id !== undefined) {
        conn.sendConn(
          error(
            id,
            RPC.INVALID_PARAMS,
            'Acp-Session-Id header does not match params.sessionId',
          ),
        );
      }
      return;
    }

    try {
      switch (method) {
        case 'authenticate':
          // HTTP transport authenticates via the daemon's bearer token
          // middleware; the ACP-level method is a success no-op.
          // HTTP トランスポートはデーモンの Bearer トークンミドルウェアで認証済みなので、ACP レベルの
          // authenticate メソッドは何もせず成功を返すだけ。
          this.replyConn(conn, id, {});
          return;

        case 'session/new': {
          // 【補足】新規セッション作成。手順:
          //  1. startupConfig / approvalMode / modelServiceId / `_meta` の希望セッション ID を検証。
          //  2. Live 隔離ワークスペース・デーモン専用 source（agent / standalone / live）を拒否。
          //  3. 希望 ID があれば admission（ID の予約）を取ってから bridge.spawnOrAttach() で子セッションを起動。
          //  4. 所有権レシート付きで応答（configOptions/models/modes を含む）。配送結果に応じて所有権確定/巻き戻し。
          //  5. finally で ID 予約を解放。
          // 通知形式（id 無し）は応答で sessionId を返せないので拒否する。
          if (id === undefined) {
            writeStderrLine(
              'qwen serve: /acp session/new notification rejected',
            );
            return;
          }
          const startupConfig = parseSessionStartupConfig(
            params['startupConfig'],
            params,
          );
          const approvalMode = parseRequestedApprovalMode(
            params['approvalMode'],
          );
          if (approvalMode === null) {
            conn.sendConn(
              error(
                id,
                RPC.INVALID_PARAMS,
                `invalid approvalMode ${JSON.stringify(params['approvalMode'])} (expected one of: ${APPROVAL_MODES.join(', ')})`,
              ),
            );
            return;
          }
          const modelServiceId = params['modelServiceId'];
          if (
            modelServiceId !== undefined &&
            (!isValidCronTaskRoutingId(modelServiceId) ||
              !modelServiceId.trim())
          ) {
            conn.sendConn(
              error(
                id,
                RPC.INVALID_PARAMS,
                `invalid modelServiceId (expected a non-empty string of 1-${MAX_CRON_TASK_ROUTING_ID_LENGTH} characters without control characters)`,
              ),
            );
            return;
          }
          const meta = isObject(params['_meta']) ? params['_meta'] : undefined;
          const parsedSessionId = parseCallerSuppliedSessionId(
            meta?.[REQUESTED_SESSION_ID_META_KEY],
          );
          if (parsedSessionId.kind === 'invalid') {
            throw new InvalidRequestedSessionIdError(
              `\`_meta["${REQUESTED_SESSION_ID_META_KEY}"]\` must be an RFC UUID v1-v5`,
            );
          }
          const requestedSessionId =
            parsedSessionId.kind === 'valid'
              ? parsedSessionId.sessionId
              : undefined;
          const cwd = this.parseSessionWorkspaceCwd(params);
          if (this.liveSessionIsolation) {
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  'Sessions in the Conversations workspace can only be created by Live Voice.',
                  { errorKind: 'live_session_creation_reserved' },
                ),
              );
            }
            return;
          }
          const sessionRuntime = this.getSessionRuntimeContext();
          // Same reservation as the REST route: only the daemon creates
          // agent-host and agent sessions.
          // REST ルートと同じ予約: agent-host セッションと agent セッションを作れるのはデーモンだけ。
          if (isAgentSessionSourceType(params['sourceType'])) {
            conn.sendConn(
              error(
                id,
                RPC.INVALID_PARAMS,
                'The requested session source is reserved for daemon-owned agent sessions.',
                { errorKind: 'reserved_session_source' },
              ),
            );
            return;
          }
          if (
            isReservedStandaloneSessionSource({
              sourceType:
                typeof params['sourceType'] === 'string'
                  ? params['sourceType']
                  : undefined,
            })
          ) {
            conn.sendConn(
              error(
                id,
                RPC.INVALID_PARAMS,
                'The requested session source is reserved for daemon-owned standalone sessions.',
                { errorKind: 'reserved_session_source' },
              ),
            );
            return;
          }
          const source = parseSessionSource(
            params['sourceType'],
            params['sourceId'],
          );
          if ('error' in source) {
            if (id !== undefined) {
              conn.sendConn(error(id, RPC.INVALID_PARAMS, source.error));
            }
            return;
          }
          if (isReservedLiveSessionSource(source)) {
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  'The requested session source is reserved for daemon-owned Live Voice sessions.',
                ),
              );
            }
            return;
          }
          const reservation = requestedSessionId
            ? await this.requestedSessionIdAdmission.reserveCreate(
                requestedSessionId,
                {
                  bridge: sessionRuntime.bridge,
                  workspaceCwd: cwd,
                  ...(sessionRuntime.workspaceId
                    ? { workspaceId: sessionRuntime.workspaceId }
                    : {}),
                },
              )
            : undefined;
          try {
            assertGenerationOpen?.();
            // ACP standard: session/new MUST create a new isolated session.
            // Always use sessionScope 'thread' regardless of client params.
            // The REST surface (POST /session) supports 'single' for
            // backward compat, but the ACP endpoint follows the standard.
            // ACP 標準: session/new は必ず新しい独立したセッションを作らなければならない。
            // クライアントのパラメータに関係なく常に sessionScope 'thread' を使う。
            // REST 側（POST /session）は後方互換のため 'single' もサポートするが、ACP エンドポイントは標準に従う。
            const session = await sessionRuntime.bridge
              .spawnOrAttach({
                workspaceCwd: cwd,
                clientId: conn.clientId,
                sessionScope: 'thread',
                ...(startupConfig ? { startupConfig } : {}),
                ...(modelServiceId !== undefined ? { modelServiceId } : {}),
                ...(approvalMode !== undefined ? { approvalMode } : {}),
                ...source,
                ...(requestedSessionId
                  ? { sessionId: requestedSessionId }
                  : {}),
              })
              .catch(async (error: unknown) => {
                // Mirror the REST route: a definite startup rejection
                // already closed the live session, but the recording the
                // spawn persisted survives — roll it back so the id stays
                // retryable, naming the session the rejection was actually
                // applied to (a daemon-generated id otherwise leaves a
                // listed, resumable phantom). Uncertain outcomes keep it:
                // the close result is unknown.
                // REST ルートに合わせる: 起動設定が確定的に拒否された場合、ライブセッションは既に閉じられているが、
                // 起動時に永続化された記録は残っている。それを巻き戻して ID を再試行可能に保つ。その際、拒否が
                // 実際に適用されたセッションを指定する（デーモンが生成した ID の場合、巻き戻さないと一覧に載って
                // 再開もできる「幽霊」セッションが残る）。結果が不確実な場合は残す（close の結果が不明なため）。
                const rejectedSessionId =
                  (isSessionStartupConfigError(error)
                    ? error.sessionId
                    : undefined) ?? requestedSessionId;
                if (
                  rejectedSessionId !== undefined &&
                  isSessionStartupConfigError(error) &&
                  error.code === 'startup_config_rejected'
                ) {
                  const removed = await this.removeOrphanSession(
                    rejectedSessionId,
                    true,
                    sessionRuntime,
                  );
                  if (!removed) {
                    // Matches the REST route: the definite rejection still
                    // owes the caller its error, so a refused rollback (the
                    // session stayed live) is a log line, not a throw —
                    // otherwise a permanently occupied id has no
                    // diagnostic at all.
                    // REST ルートと同じ: 確定的な拒否でも呼び出し元にはそのエラーを返す義務があるので、巻き戻しが
                    // 拒否された（セッションが生きたままだった）ことは throw せずログ 1 行に留める。ログすら無いと、
                    // ID が永久に使用中になってしまった場合に診断の手がかりがまったく無い。
                    writeStderrLine(
                      `qwen serve: startup rejection recording rollback was inconclusive; the session id may stay occupied (${logSafe(rejectedSessionId)})`,
                    );
                  }
                }
                throw error;
              });
            const ownership = this.ownershipReceipt(
              conn,
              session.sessionId,
              session.clientId,
              session.attached,
              sessionRuntime,
              { removePersisted: true },
            );
            try {
              assertGenerationOpen?.();
              if (
                requestedSessionId !== undefined &&
                session.sessionId !== requestedSessionId
              ) {
                throw new RequestedSessionIdNotHonoredError(
                  requestedSessionId,
                  session.sessionId,
                );
              }
              if (conn.destroyed) {
                ownership.discarded();
                return;
              }
              const configOptions = await this.configOptionsFor(
                session.sessionId,
                sessionRuntime.bridge,
              );
              assertGenerationOpen?.();
              if (conn.destroyed) {
                ownership.discarded();
                return;
              }
              // Build ACP-standard models/modes from configOptions.
              // configOptions carry model/mode as category-tagged entries;
              // the standard also expects top-level models/modes objects.
              // configOptions から ACP 標準の models/modes を組み立てる。configOptions はモデル/モードを
              // カテゴリ付きのエントリとして持つが、標準はトップレベルの models/modes オブジェクトも期待している。
              const models = this.extractModelState(configOptions);
              const modes = this.extractModeState(configOptions);
              this.replyOwnership(
                conn,
                id,
                {
                  sessionId: session.sessionId,
                  workspaceCwd: session.workspaceCwd,
                  attached: session.attached,
                  ...(session.clientId !== undefined
                    ? { clientId: session.clientId }
                    : {}),
                  ...(session.modelApplied !== undefined
                    ? { modelApplied: session.modelApplied }
                    : {}),
                  ...withGeneratedUiReceipt(session.generatedUi),
                  ...(session.startupConfigApplied
                    ? {
                        modelApplied: true,
                        startupConfigApplied: session.startupConfigApplied,
                      }
                    : {}),
                  ...(session.sourceType
                    ? { sourceType: session.sourceType }
                    : {}),
                  ...(session.sourceId !== undefined
                    ? { sourceId: session.sourceId }
                    : {}),
                  ...(session.sourcePersisted !== undefined
                    ? { sourcePersisted: session.sourcePersisted }
                    : {}),
                  ...(configOptions ? { configOptions } : {}),
                  ...(models ? { models } : {}),
                  ...(modes ? { modes } : {}),
                },
                ownership,
              );
            } catch (error) {
              ownership.discarded();
              throw error;
            }
            return;
          } finally {
            reservation?.release();
          }
        }

        case 'session/load':
        case 'session/resume': {
          // 【補足】既存セッションの読み込み（load: 履歴をリプレイ）/ 再開（resume）。
          // 旧形式 standalone セッションなら standaloneSessionService の互換復元を使い、それ以外は
          // ID 予約 → アーカイブ調整役の共有ロック下で永続化済みセッションを検証・復元する。
          // close 中のセッション、接続破棄、所有権の差し替えなど多数の競合（race）を個別に処理している。
          if (id === undefined) {
            writeStderrLine(`qwen serve: /acp ${method} notification rejected`);
            return;
          }
          const approvalMode = parseRequestedApprovalMode(
            params['approvalMode'],
          );
          if (approvalMode === null) {
            conn.sendConn(
              error(
                id,
                RPC.INVALID_PARAMS,
                `invalid approvalMode ${JSON.stringify(params['approvalMode'])} (expected one of: ${APPROVAL_MODES.join(', ')})`,
              ),
            );
            return;
          }
          const sessionId = normalizeSessionIdForLookup(
            String(params['sessionId'] ?? ''),
          );
          if (!sessionId) {
            if (id !== undefined) {
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, '`sessionId` is required'),
              );
            }
            return;
          }
          // Reject if a session/close for this id is in flight — otherwise the
          // close's `finally` teardown would destroy the session we're about
          // to load (TOCTOU). Client should retry after the close settles.
          // この id に対する session/close が実行中なら拒否する。そうしないと close の `finally` での後片付けが、
          // これから読み込むセッションを破棄してしまう（TOCTOU: チェック時点と使用時点の不一致）。
          // クライアントは close が終わってから再試行すべき。
          if (conn.closingSessions.has(sessionId)) {
            if (id !== undefined) {
              // The client's params are valid — the rejection is a server-side
              // timing race against an in-flight close, so use INTERNAL_ERROR
              // (-32603), not INVALID_PARAMS, to signal a transient/retryable
              // condition rather than a permanent parameter fault.
              // クライアントのパラメータは正しく、拒否の理由は実行中の close とのサーバー側のタイミング競合である。
              // そのため INVALID_PARAMS ではなく INTERNAL_ERROR（-32603）を使い、恒久的なパラメータ不正ではなく
              // 一時的で再試行可能な状態であることを示す。
              conn.sendConn(
                error(
                  id,
                  RPC.INTERNAL_ERROR,
                  `session ${sessionId} is being closed; retry`,
                ),
              );
            }
            return;
          }
          const cwd = this.parseSessionWorkspaceCwd(params);
          const sessionRuntime = this.getSessionRuntimeContext();
          let reservation:
            | ReturnType<RequestedSessionIdAdmission['reserveRestore']>
            | undefined;
          try {
            let restored: BridgeRestoredSession | undefined;
            if (
              this.standaloneSessionService &&
              parseCallerSuppliedSessionId(sessionId).kind === 'valid'
            ) {
              const sessionService = new SessionService(cwd, {
                runtimeBaseDir: sessionRuntime.sessionRuntimeBaseDir,
                worktreeRoot: this.getWorktreeRootSetting(cwd),
              });
              let storageSessionId: string | undefined;
              try {
                storageSessionId =
                  await sessionService.findSessionIdIgnoringCase(sessionId);
              } catch (error) {
                if (
                  !(
                    error instanceof SessionIdCaseConflictError &&
                    error.candidateSessionId === sessionId
                  )
                ) {
                  throw error;
                }
              }
              const source = storageSessionId
                ? await readLoadableConversationSession(
                    storageSessionId,
                    sessionService,
                  )
                : undefined;
              if (
                source?.kind === 'standalone' &&
                source.persistence === 'legacy'
              ) {
                try {
                  restored =
                    await this.standaloneSessionService.restoreLegacyForCompatibility(
                      method === 'session/load' ? 'load' : 'resume',
                      sessionId,
                      {
                        ...(conn.clientId ? { clientId: conn.clientId } : {}),
                        ...(approvalMode !== undefined ? { approvalMode } : {}),
                      },
                    );
                } catch (error) {
                  if (
                    !(
                      error instanceof StandaloneSessionServiceError &&
                      error.code === 'standalone_session_not_found'
                    )
                  ) {
                    throw error;
                  }
                }
              }
            }
            reservation = restored
              ? undefined
              : this.requestedSessionIdAdmission.reserveRestore(sessionId, {
                  bridge: sessionRuntime.bridge,
                  workspaceCwd: cwd,
                  ...(sessionRuntime.workspaceId
                    ? { workspaceId: sessionRuntime.workspaceId }
                    : {}),
                });
            // The coordinator canonicalizes lock keys (every case variant
            // of a caller id contends on one key), so the request spelling
            // alone covers the raw-spelled batch delete/archive/unarchive
            // locks (parity with the REST restore handler).
            // 調整役（coordinator）はロックキーを正規化する（呼び出し元 ID の大文字小文字違いはすべて同じキーで競合する）。
            // そのためリクエストの綴りだけで、生の綴りで取られる一括 delete/archive/unarchive のロックもカバーできる
            // （REST の復元ハンドラーと同等）。
            const restoreInRuntime = () =>
              this.archiveCoordinator.runSharedMany([sessionId], async () => {
                assertGenerationOpen?.();
                const worktreeRoot = this.getWorktreeRootSetting(cwd);
                const sessionService = new SessionService(cwd, {
                  runtimeBaseDir: sessionRuntime.sessionRuntimeBaseDir,
                  worktreeRoot,
                });
                let storageSessionId = sessionId;
                const persistedSessionId = await resolveSessionIdForRestore(
                  sessionService,
                  sessionId,
                );
                if (persistedSessionId) {
                  storageSessionId = persistedSessionId;
                } else if (this.liveSessionIsolation) {
                  throw new SessionNotFoundError(sessionId);
                }
                await assertSessionRestorable(
                  cwd,
                  storageSessionId,
                  sessionId,
                  sessionRuntime.sessionRuntimeBaseDir,
                  worktreeRoot,
                );
                // Re-seed the persisted parent lineage so a restored sub-session
                // still reports its parent over the ACP transport (parity with the
                // REST restore handler); the bridge creates the entry without it.
                // 永続化された親子関係（lineage）を再投入し、復元したサブセッションが ACP トランスポート上でも
                // 親を報告できるようにする（REST の復元ハンドラーと同等）。ブリッジはこれ抜きでエントリを作るため。
                const metadata = this.liveSessionIsolation
                  ? await readLoadableLiveConversationMetadata(
                      storageSessionId,
                      sessionService,
                    )
                  : await sessionService.readCreationMetadata(storageSessionId);
                // The reserved standalone source is hidden only on the
                // isolated Conversations surface (parity with the REST
                // restore handler); generic restores keep loading legacy
                // transcripts that carry the reserved source string.
                // 予約済みの standalone source は、隔離された Conversations 画面でのみ隠す（REST の復元ハンドラーと同等）。
                // 汎用の復元では、予約 source 文字列を持つ旧形式のトランスクリプトも引き続き読み込む。
                if (
                  metadata === undefined ||
                  (this.liveSessionIsolation !== undefined &&
                    isReservedStandaloneSessionSource(metadata))
                ) {
                  throw new SessionNotFoundError(sessionId);
                }
                const {
                  sourceType: _reservedSourceType,
                  sourceId: _reservedSourceId,
                  ...metadataWithoutSource
                } = metadata;
                // Agent-source sessions strip their source as the REST restore
                // does: a restore is a person reading history, and keeping the
                // source would let the load stand in for a dispatched run.
                // agent source のセッションは、REST の復元と同様に source を取り除く。復元とは人が履歴を読む行為であり、
                // source を残すと、その load がディスパッチされた実行の代わりとして扱われてしまう。
                const restoreMetadata =
                  (this.liveSessionIsolation === undefined &&
                    isReservedStandaloneSessionSource(metadata)) ||
                  metadata.sourceType === AGENT_SESSION_SOURCE_TYPE
                    ? metadataWithoutSource
                    : metadata;
                // The private directory belongs to the live entry, which the
                // bridge registers under the canonical id, so every other
                // materialize/discard call site keys it the same way. Hashing
                // the persisted spelling here would strand a restored
                // mixed-case session in a directory no later call can find.
                // 専用ディレクトリはライブエントリに属し、ブリッジはそれを正規化済み ID で登録する。そのため他の
                // materialize/discard 呼び出しもすべて同じキーを使う。ここで永続化時の綴りでハッシュを取ると、
                // 大文字小文字が混在する復元セッションが、後の呼び出しから見つけられないディレクトリに取り残される。
                const liveConversationCwd = this.liveSessionIsolation
                  ? await this.liveSessionIsolation.materializeConversationDirectory(
                      sessionId,
                    )
                  : undefined;
                assertGenerationOpen?.();
                const session =
                  method === 'session/load'
                    ? await sessionRuntime.bridge.loadSession({
                        sessionId,
                        workspaceCwd: cwd,
                        clientId: conn.clientId,
                        historyReplay: 'response',
                        ...(approvalMode !== undefined ? { approvalMode } : {}),
                        ...restoreMetadata,
                      })
                    : await sessionRuntime.bridge.resumeSession({
                        sessionId,
                        workspaceCwd: cwd,
                        clientId: conn.clientId,
                        ...(approvalMode !== undefined ? { approvalMode } : {}),
                        ...restoreMetadata,
                      });
                // Live creation and cold restore reserve this relocation before
                // returning an id that can be prompted. An active entry has
                // therefore already crossed the same isolation boundary.
                // ライブ作成とコールドリストアは、プロンプト可能な ID を返す前にこの移設（relocation）を確保する。
                // したがって、アクティブなエントリは既に同じ隔離境界を越えている。
                // 【補足】以下、プロンプト実行中なら cwd が隔離ディレクトリであることだけ確認し、そうでなければ
                // changeSessionCwd() で隔離ディレクトリへ移す。失敗時は detach/kill で後始末してからエラーを再送出する。
                if (liveConversationCwd === undefined) {
                  return session;
                }
                if (session.hasActivePrompt) {
                  if (session.currentCwd === liveConversationCwd)
                    return session;
                  try {
                    if (session.clientId) {
                      await sessionRuntime.bridge.detachClient(
                        session.sessionId,
                        session.clientId,
                      );
                    }
                  } catch {
                    // Preserve the isolation error. Never kill an active owner.
                    // 隔離エラーのほうを優先して残す。アクティブな所有者を kill してはならない。
                  }
                  throw new Error(
                    'Active Live session is outside its isolated conversation directory.',
                  );
                }
                try {
                  const changed = await sessionRuntime.bridge.changeSessionCwd(
                    sessionId,
                    {
                      path: liveConversationCwd,
                      allowedRoots: [cwd],
                      managedRelocation: 'live-conversation',
                    },
                  );
                  if (changed.newCwd !== liveConversationCwd) {
                    throw new Error(
                      'Live conversation directory relocation was rejected.',
                    );
                  }
                  session.currentCwd = changed.newCwd;
                } catch (error) {
                  try {
                    if (session.attached && session.clientId) {
                      await sessionRuntime.bridge.detachClient(
                        session.sessionId,
                        session.clientId,
                      );
                    } else if (!session.attached) {
                      await sessionRuntime.bridge.killSession(
                        session.sessionId,
                        {
                          requireZeroAttaches: true,
                        },
                      );
                    }
                  } catch {
                    // Preserve the relocation error.
                    // 移設エラーのほうを優先して残す（後始末の失敗は無視する）。
                  }
                  throw error;
                }
                return session;
              });
            // 【補足】`??=` は「左辺が null/undefined のときだけ代入」する演算子。旧形式 standalone の互換復元で
            // 既に restored が得られていれば、通常の復元処理は実行しない。
            restored ??= await runWithWorkspaceRuntimeStorage(
              sessionRuntime,
              restoreInRuntime,
            );
            const initialReplayOnDelivery =
              method === 'session/load' && !conn.ownsSession(sessionId);
            const ownership = this.ownershipReceipt(
              conn,
              sessionId,
              restored.clientId,
              restored.attached,
              sessionRuntime,
              { initialReplayPending: initialReplayOnDelivery },
            );
            try {
              assertGenerationOpen?.();
              // ACP standard: load/resume response includes configOptions + models + modes
              // ACP 標準: load/resume の応答には configOptions・models・modes を含める。
              const loadConfigOptions = await this.configOptionsFor(
                sessionId,
                sessionRuntime.bridge,
              );
              const loadModels = this.extractModelState(loadConfigOptions);
              const loadModes = this.extractModeState(loadConfigOptions);
              const loadState =
                this.fsFactory?.sshWorkspace || !this.isWorkspaceTrusted()
                  ? redactWorkflowModeFromConfigOptions(restored.state ?? {})
                  : (restored.state ?? {});
              const loadMeta = isObject(loadState._meta)
                ? loadState._meta
                : undefined;
              const loadQwenMeta = isObject(loadMeta?.[QWEN_META_KEY])
                ? loadMeta[QWEN_META_KEY]
                : undefined;
              const replayStatus =
                method === 'session/load' && restored.partial === true
                  ? {
                      partial: true as const,
                      ...(typeof restored.replayError === 'string'
                        ? { replayError: restored.replayError }
                        : {}),
                    }
                  : undefined;
              assertGenerationOpen?.();
              // Teardown raced the restore — the connection was destroyed, a
              // close is in flight, or the previously-owned binding was
              // replaced while the restore response was being assembled.
              // 後片付け（teardown）が復元と競合した: 復元応答を組み立てている間に、接続が破棄された、
              // close が実行中になった、または以前所有していたバインディングが置き換えられた。
              const closeRaced = conn.closingSessions.has(sessionId);
              const replayArmRaced =
                !conn.destroyed &&
                !closeRaced &&
                method === 'session/load' &&
                !initialReplayOnDelivery &&
                !ownership.armInitialReplay();
              if (conn.destroyed || closeRaced || replayArmRaced) {
                ownership.discarded();
                // Connection-still-alive close race → tell the client to retry.
                // Same rationale as the pre-await guard: a transient server-side
                // race, so INTERNAL_ERROR (-32603), not INVALID_PARAMS.
                // 接続はまだ生きているが close と競合した → クライアントに再試行を促す。await 前のガードと同じ理由で、
                // 一時的なサーバー側の競合なので INVALID_PARAMS ではなく INTERNAL_ERROR（-32603）を使う。
                if ((closeRaced || replayArmRaced) && !conn.destroyed) {
                  conn.sendConn(
                    error(
                      id,
                      RPC.INTERNAL_ERROR,
                      `session ${sessionId} was closed during load; retry`,
                    ),
                  );
                }
                return;
              }
              this.replyOwnership(
                conn,
                id,
                {
                  ...withGeneratedUiReceipt(restored.generatedUi, {
                    ...loadState,
                    ...(replayStatus
                      ? {
                          _meta: {
                            ...(loadMeta ?? {}),
                            [QWEN_META_KEY]: {
                              ...(loadQwenMeta ?? {}),
                              sessionLoadReplay: replayStatus,
                            },
                          },
                        }
                      : {}),
                  }),
                  sessionId: restored.sessionId,
                  workspaceCwd: restored.workspaceCwd,
                  attached: restored.attached,
                  ...(restored.clientId !== undefined
                    ? { clientId: restored.clientId }
                    : {}),
                  ...(restored.sourceType !== undefined
                    ? { sourceType: restored.sourceType }
                    : {}),
                  ...(restored.sourceId !== undefined
                    ? { sourceId: restored.sourceId }
                    : {}),
                  ...(restored.sourcePersisted !== undefined
                    ? { sourcePersisted: restored.sourcePersisted }
                    : {}),
                  ...(restored.parentSessionPersisted !== undefined
                    ? {
                        parentSessionPersisted: restored.parentSessionPersisted,
                      }
                    : {}),
                  ...(loadConfigOptions
                    ? { configOptions: loadConfigOptions }
                    : {}),
                  ...(loadModels ? { models: loadModels } : {}),
                  ...(loadModes ? { modes: loadModes } : {}),
                },
                ownership,
              );
            } catch (error) {
              ownership.discarded();
              throw error;
            }
            return;
          } finally {
            reservation?.release();
          }
        }

        case 'session/list': {
          // 【補足】ワークスペースのセッション一覧（ページング対応）。view/group/archiveState/parentSessionId/source で
          // 絞り込み、listWorkspaceSessionsForResponse()（server/session-list.ts。server.ts 経由で import）に委譲する
          // （REST の一覧と同じ実装を共有）。
          // 接続の abortSignal を渡し、接続が切れたら応答せずに終了する。
          const workspaceCwd = this.parseBoundWorkspaceParam(params);
          const cursor =
            typeof params['cursor'] === 'string' ? params['cursor'] : undefined;
          const rawView =
            typeof params['view'] === 'string' ? params['view'] : undefined;
          let view: 'organized' | undefined;
          if (rawView !== undefined) {
            if (rawView !== 'organized') {
              throw new AcpParamError('`view` must be "organized"');
            }
            view = rawView;
          }
          const group =
            typeof params['group'] === 'string' ? params['group'] : undefined;
          if (group !== undefined && view !== 'organized') {
            throw new AcpParamError(
              '`group` requires `view` to be "organized"',
            );
          }
          const meta = isObject(params['_meta']) ? params['_meta'] : undefined;
          const metaSize =
            typeof meta?.['size'] === 'number'
              ? (meta['size'] as number)
              : undefined;
          const rawArchiveState =
            typeof params['archiveState'] === 'string'
              ? params['archiveState']
              : typeof meta?.['archiveState'] === 'string'
                ? meta['archiveState']
                : undefined;
          let archiveState: SessionArchiveState | undefined;
          if (rawArchiveState !== undefined) {
            if (
              rawArchiveState !== 'active' &&
              rawArchiveState !== 'archived'
            ) {
              throw new AcpParamError(
                '`archiveState` must be "active" or "archived"',
              );
            }
            archiveState = rawArchiveState;
          }
          const parentSessionId =
            typeof params['parentSessionId'] === 'string'
              ? params['parentSessionId']
              : undefined;
          if (parentSessionId !== undefined) {
            if (parentSessionId.length === 0) {
              throw new AcpParamError(
                '`parentSessionId` must be a non-empty string',
              );
            }
            if (view === 'organized') {
              throw new AcpParamError(
                '`parentSessionId` is not supported with `view` "organized"',
              );
            }
          }
          const parsedSource = parseSessionSource(
            params['sourceType'],
            params['sourceId'],
          );
          if ('error' in parsedSource) {
            throw new AcpParamError(parsedSource.error);
          }
          let result: Awaited<
            ReturnType<typeof listWorkspaceSessionsForResponse>
          >;
          try {
            conn.abortSignal.throwIfAborted();
            result = await listWorkspaceSessionsForResponse(
              this.bridge,
              workspaceCwd,
              {
                cursor,
                size: metaSize,
                archiveState,
                view,
                group,
                parentSessionId,
                ...parsedSource,
              },
              {
                runtimeBaseDir: this.sessionRuntimeBaseDir,
                worktreeRoot: this.getWorktreeRootSetting(workspaceCwd),
                ...(!this.isWorkspaceTrusted()
                  ? { allowSidecarWrite: false }
                  : {}),
                signal: conn.abortSignal,
              },
            );
            conn.abortSignal.throwIfAborted();
          } catch (error) {
            if (conn.abortSignal.aborted) return;
            throw error;
          }
          this.replyConn(conn, id, {
            sessions: result.sessions.map((s) => ({
              sessionId: s.sessionId,
              workspaceCwd: s.workspaceCwd,
              cwd: s.workspaceCwd,
              createdAt: s.createdAt,
              updatedAt: s.updatedAt,
              displayName: s.displayName,
              title: s.displayName,
              ...(s.parentSessionId !== undefined
                ? { parentSessionId: s.parentSessionId }
                : {}),
              ...(s.sourceType !== undefined
                ? { sourceType: s.sourceType }
                : {}),
              ...(s.sourceId !== undefined ? { sourceId: s.sourceId } : {}),
              clientCount: s.clientCount,
              hasActivePrompt: s.hasActivePrompt,
              ...(s.activeWorkState !== undefined
                ? { activeWorkState: s.activeWorkState }
                : {}),
              hasRunningBackgroundTasks: s.hasRunningBackgroundTasks,
              ...(s.backgroundTurn ? { backgroundTurn: s.backgroundTurn } : {}),
              isArchived: s.isArchived === true,
              ...(s.isPinned !== undefined ? { isPinned: s.isPinned } : {}),
              ...(s.pinnedAt !== undefined ? { pinnedAt: s.pinnedAt } : {}),
              ...(s.groupId !== undefined ? { groupId: s.groupId } : {}),
              ...(s.color !== undefined ? { color: s.color } : {}),
              ...(s.artifactCount !== undefined
                ? { artifactCount: s.artifactCount }
                : {}),
              ...(s.artifactCountPending !== undefined
                ? { artifactCountPending: s.artifactCountPending }
                : {}),
            })),
            ...(result.nextCursor != null
              ? { nextCursor: result.nextCursor }
              : {}),
            ...(result.liveMergeFailed ? { liveMergeFailed: true } : {}),
            ...(result.truncated ? { truncated: true } : {}),
          });
          return;
        }

        case 'session/close': {
          const sessionId = String(params['sessionId'] ?? '');
          if (!this.requireOwned(conn, sessionId, id)) return;
          if (this.rejectActiveLiveSessionMutation(conn, id, [sessionId])) {
            return;
          }
          // Close the ownership gate before the coordinator await so
          // concurrent closes from this connection cannot both reach the bridge.
          // 調整役（coordinator）の await より前に所有権ゲートを閉じ、この接続からの同時 close が両方とも
          // ブリッジに到達しないようにする。
          // 【補足】close はまず排他ロックで試み、プロンプト実行中で共有ロックと衝突した場合は共有ロックで再試行する。
          // 失敗時は、close が始まっていなければ所有権を戻し、始まっていたらセッションがまだ存在するかで判断する。
          conn.ownedSessions.delete(sessionId);
          conn.closingSessions.add(sessionId);
          let closeStarted = false;
          const closeLocalSessionStream = () => {
            try {
              conn.closeSessionStream(sessionId);
            } catch (teardownErr) {
              writeStderrLine(
                `qwen serve: /acp session/close local teardown failed (${logSafe(sessionId)}): ${logSafe(errMsg(teardownErr))}`,
              );
            }
          };
          const closeSession = async () => {
            closeStarted = true;
            await this.bridge.closeSession(
              sessionId,
              this.sessionCtx(conn, sessionId, loopback),
              { cancelReason: 'user' },
            );
          };
          try {
            try {
              await this.archiveCoordinator.runExclusiveMany(
                [sessionId],
                closeSession,
              );
            } catch (err) {
              const promptAbort = conn.sessions.get(sessionId)?.promptAbort;
              if (
                err instanceof SessionArchivingError &&
                err.lockKind === 'shared' &&
                promptAbort !== undefined
              ) {
                await this.archiveCoordinator.runSharedMany(
                  [sessionId],
                  closeSession,
                );
              } else {
                throw err;
              }
            }
          } catch (err) {
            if (!closeStarted) {
              conn.ownedSessions.add(sessionId);
            } else {
              try {
                this.bridge.getSessionSummary(sessionId);
                conn.ownedSessions.add(sessionId);
              } catch {
                closeLocalSessionStream();
              }
            }
            throw err;
          } finally {
            conn.closingSessions.delete(sessionId);
            this.invalidateSessionLists(['active']);
          }
          closeLocalSessionStream();
          this.replyConn(conn, id, {});
          return;
        }

        // ACP standard: session/fork — create a branched copy of an existing
        // session. Maps to bridge.branchSession().
        // ACP 標準: session/fork — 既存セッションを分岐したコピーを作る。bridge.branchSession() に対応する。
        case 'session/fork': {
          if (id === undefined) {
            writeStderrLine(
              'qwen serve: /acp session/fork notification rejected',
            );
            return;
          }
          if (this.liveSessionIsolation) {
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  'Sessions in the Conversations workspace can only be created by Live Voice.',
                  { errorKind: 'live_session_creation_reserved' },
                ),
              );
            }
            return;
          }
          const sessionId = String(params['sessionId'] ?? '');
          if (!sessionId) {
            if (id !== undefined) {
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, '`sessionId` is required'),
              );
            }
            return;
          }
          await this.withMutableOwned(conn, sessionId, id, async () => {
            const sessionRuntime = this.getSessionRuntimeContext();
            const ctx = this.sessionCtx(conn, sessionId, loopback);
            assertGenerationOpen?.();
            const result = (await sessionRuntime.bridge.branchSession(
              sessionId,
              {
                name:
                  typeof params['name'] === 'string'
                    ? params['name']
                    : undefined,
              },
              ctx,
            )) as BridgeBranchedSession;
            const ownership = this.ownershipReceipt(
              conn,
              result.sessionId,
              result.clientId,
              result.attached,
              sessionRuntime,
              { removePersisted: true },
            );
            try {
              assertGenerationOpen?.();
              if (conn.destroyed) {
                ownership.discarded();
                return;
              }
              const configOptions = await this.configOptionsFor(
                result.sessionId,
                sessionRuntime.bridge,
              );
              assertGenerationOpen?.();
              const models = this.extractModelState(configOptions);
              const modes = this.extractModeState(configOptions);
              this.replyOwnership(
                conn,
                id,
                {
                  sessionId: result.sessionId,
                  ...withGeneratedUiReceipt(result.generatedUi),
                  ...(configOptions ? { configOptions } : {}),
                  ...(models ? { models } : {}),
                  ...(modes ? { modes } : {}),
                },
                ownership,
              );
            } catch (error) {
              ownership.discarded();
              throw error;
            }
          });
          return;
        }

        case 'session/cancel': {
          const sessionId = String(params['sessionId'] ?? '');
          await this.withMutableOwned(conn, sessionId, id, async () => {
            // Abort our local in-flight prompt controller too — cancelSession
            // tells the agent to wind down, but the HTTP-side `sendPrompt`
            // await must also be released so the session FIFO unblocks.
            // ローカルで実行中のプロンプト用 AbortController も中断する。cancelSession はエージェントに終了を指示するが、
            // HTTP 側の `sendPrompt` の await も解放しないと、セッションの FIFO（先入れ先出しキュー）が詰まったままになる。
            conn.sessions
              .get(sessionId)
              ?.promptAbort?.abort(getPromptCancelAbortReason(params['_meta']));
            await this.bridge.cancelSession(
              sessionId,
              // Forward client-supplied cancel fields (reason/context) while
              // force-stamping sessionId — mirrors the REST surface.
              // クライアントが指定した cancel 用フィールド（reason/context）は転送しつつ、sessionId は強制的に上書きする
              // （REST 側と同じ）。
              { ...params, sessionId } as Parameters<
                HttpAcpBridge['cancelSession']
              >[1],
              this.sessionCtx(conn, sessionId, loopback),
            );
            // `session/cancel` is normally a notification (no id), but answer
            // the request-form so a client that sent an id isn't left hanging.
            // `session/cancel` は通常は通知（id 無し）だが、id 付きのリクエスト形式にも応答し、
            // id を送ったクライアントが待たされ続けないようにする。
            if (id !== undefined) this.replySession(conn, sessionId, id, {});
          });
          return;
        }

        case 'session/prompt': {
          // 【補足】ユーザー入力（プロンプト）を LLM エージェントへ送る中心的なメソッド。所有権確認・共有ロック・
          // 入力検証の後、handlePrompt() でブリッジの sendPrompt() を呼ぶ。応答（stopReason 等）は
          // セッションストリームへ、途中経過（ストリーミング出力）は pumpSessionEvents() 経由で届く。
          const sessionId = String(params['sessionId'] ?? '');
          await this.withMutableOwned(conn, sessionId, id, async () => {
            validatePrompt(params);
            await this.handlePrompt(conn, sessionId, id, params, loopback);
          });
          return;
        }

        case 'session/permission': {
          // 【補足】権限要求（ツール実行の許可など）への投票を、Qwen のスコープ付きメソッドとして受け付ける。
          // （JSON-RPC 応答として返す旧経路は resolveClientResponse()。）手順:
          //  1. requestId と outcome を検証（400）。
          //  2. レジストリから保留エントリを requestId で検索し、sessionId の不一致（409）や未登録（404）を判定。
          //  3. この接続がセッションを所有しているか確認（403）。
          //  4. bridge.respondToSessionPermission() で投票。権限系の例外は REST と同じ HTTP ステータスに写像。
          //  5. 成功したら投票した接続自身の保留エントリだけを削除する。
          const requestId =
            typeof params['requestId'] === 'string' ? params['requestId'] : '';
          if (!requestId) {
            // Every failure mode below logs to stderr: a stuck permission
            // prompt is otherwise undebuggable from the server side (the
            // legacy `resolveClientResponse` path logs its vote/cancel
            // failures the same way).
            // 以下の失敗パターンはすべて stderr にログを出す。そうしないと、止まったままの権限プロンプトをサーバー側から
            // デバッグできない（旧来の `resolveClientResponse` 経路も投票/キャンセルの失敗を同様にログしている）。
            writeStderrLine(
              `qwen serve: /acp session/permission rejected: \`requestId\` is required`,
            );
            if (id !== undefined) {
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, '`requestId` is required', {
                  httpStatus: 400,
                  requestId,
                }),
              );
            }
            return;
          }
          let response: PermissionResponse;
          try {
            response = parsePermissionResponse(params);
          } catch (err) {
            // Map the validation throw to a structured 400 here so it carries
            // the same `{ httpStatus }` envelope as every other error path in
            // this handler — the outer dispatcher catch would otherwise emit a
            // plain INVALID_PARAMS with no httpStatus for SDK callers.
            // 検証時の throw をここで構造化された 400 に写像し、このハンドラーの他のエラー経路と同じ `{ httpStatus }`
            // の形にする。そうしないと外側のディスパッチャの catch が、SDK 呼び出し元向けの httpStatus を持たない
            // ただの INVALID_PARAMS を出してしまう。
            if (err instanceof AcpParamError) {
              writeStderrLine(
                `qwen serve: /acp session/permission invalid params (requestId ${logSafe(requestId)}): ${logSafe(err.message)}`,
              );
              if (id !== undefined) {
                conn.sendConn(
                  error(id, RPC.INVALID_PARAMS, err.message, {
                    httpStatus: 400,
                    requestId,
                  }),
                );
              }
              return;
            }
            throw err;
          }
          const sessionIdParam =
            typeof params['sessionId'] === 'string' &&
            params['sessionId'].length > 0
              ? params['sessionId']
              : undefined;
          // Look up by the globally-unique `requestId` alone, then validate
          // the client's `sessionId` against the pending entry instead of
          // trusting it for routing. A mismatched `sessionId` previously fell
          // through to `sessionIdParam`, which (a) routed `requireOwned` and
          // the bridge vote at the wrong session and (b) left the real pending
          // entry to leak until teardown. Reject the mismatch explicitly.
          // グローバルに一意な `requestId` だけで検索し、クライアントの `sessionId` はルーティングに信用せず、保留エントリと
          // 突き合わせて検証する。以前は `sessionId` が一致しないと `sessionIdParam` にフォールスルーし、(a) `requireOwned`
          // とブリッジへの投票が誤ったセッションに向かい、(b) 本物の保留エントリが teardown までリークしていた。
          // 不一致は明示的に拒否する。
          const pendingRef = this.registry?.findPendingPermission(requestId);
          if (
            sessionIdParam &&
            pendingRef &&
            sessionIdParam !== pendingRef.req.sessionId
          ) {
            writeStderrLine(
              `qwen serve: /acp session/permission vote rejected: requestId ${logSafe(requestId)} does not belong to session ${logSafe(sessionIdParam)}`,
            );
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  'requestId does not belong to the specified session',
                  { httpStatus: 409, sessionId: sessionIdParam, requestId },
                ),
              );
            }
            return;
          }
          // Require a registry hit before voting when the registry is
          // available. In the scoped `session/permission` route `sessionIdParam`
          // is always set, so a miss (unknown/stale/already-resolved request)
          // must NOT fall through to `sessionIdParam` and the bridge — that
          // reports the bridge's `false` as a thrown 409, whereas
          // DaemonClient/REST treat a missing request as `404 → false` (not an
          // exception). Reserve 409 for a present entry the bridge still rejects.
          // レジストリが使える場合は、投票の前にレジストリでのヒットを必須とする。スコープ付きの `session/permission` ルートでは
          // `sessionIdParam` が常に設定されているので、ヒットしなかった場合（不明/古い/解決済みの要求）に `sessionIdParam` と
          // ブリッジへフォールスルーしてはならない。そうするとブリッジの `false` が throw された 409 として報告されるが、
          // DaemonClient/REST は要求が無い場合を `404 → false`（例外ではない）として扱う。409 は「エントリは存在するが
          // ブリッジがそれでも拒否した」場合のために取っておく。
          if (this.registry && !pendingRef) {
            writeStderrLine(
              `qwen serve: /acp session/permission vote dropped: no pending request for requestId ${logSafe(requestId)}`,
            );
            if (id !== undefined) {
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, 'No pending permission request', {
                  httpStatus: 404,
                  requestId,
                }),
              );
            }
            return;
          }
          // The pending entry's own session is authoritative; fall back to the
          // client's `sessionId` only when there is no registry to consult.
          // 保留エントリ自身のセッションを正とする。参照できるレジストリが無いときだけクライアントの `sessionId` を使う。
          const sessionId = pendingRef?.req.sessionId ?? sessionIdParam;
          if (!sessionId) {
            writeStderrLine(
              `qwen serve: /acp session/permission vote dropped: no pending request for requestId ${logSafe(requestId)}`,
            );
            if (id !== undefined) {
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, 'No pending permission request', {
                  httpStatus: 404,
                  requestId,
                }),
              );
            }
            return;
          }
          // Inline ownership check (not the shared `requireOwned`) so the
          // rejection carries the same `{ httpStatus }` envelope as every other
          // error path in this handler — SDK callers classify permission-vote
          // failures by `error.data.httpStatus`, and this is the likeliest
          // cross-connection failure (right session header, no `session/new` on
          // this connection).
          // 共通の `requireOwned` ではなくインラインで所有権を確認し、拒否時にもこのハンドラーの他のエラー経路と同じ
          // `{ httpStatus }` の形を付ける。SDK 呼び出し元は権限投票の失敗を `error.data.httpStatus` で分類しており、
          // これは接続をまたいだ失敗として最も起こりやすいケース（セッションヘッダーは正しいが、この接続で
          // `session/new` をしていない）だからである。
          if (!conn.ownsSession(sessionId)) {
            writeStderrLine(
              `qwen serve: /acp session/permission vote rejected: session ${logSafe(sessionId)} not owned by this connection (requestId ${logSafe(requestId)})`,
            );
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  'Session not owned by this connection',
                  { httpStatus: 403, sessionId, requestId },
                ),
              );
            }
            return;
          }
          let accepted: boolean;
          try {
            accepted = this.bridge.respondToSessionPermission(
              sessionId,
              requestId,
              response,
              this.sessionCtx(conn, sessionId, loopback),
            );
          } catch (err) {
            // Mirror REST's `sendPermissionVoteError` so ACP SDK callers get the
            // same shapes for normal permission outcomes instead of a generic
            // internal error from the outer dispatcher catch: a forged optionId
            // is a 400 (the requestId is known, the option isn't), a
            // policy-denied vote is a 403 (well-formed, authenticated, refused).
            // REST の `sendPermissionVoteError` に合わせ、ACP SDK の呼び出し元が通常の権限結果について、外側の
            // ディスパッチャ catch による汎用の内部エラーではなく同じ形を受け取れるようにする。偽造された optionId は
            // 400（requestId は既知だが option が不明）、ポリシーで拒否された投票は 403（形式も認証も正しいが拒否）。
            if (err instanceof InvalidPermissionOptionError) {
              writeStderrLine(
                `qwen serve: /acp session/permission invalid option (${logSafe(sessionId)}, requestId ${logSafe(requestId)}): ${logSafe(err.message)}`,
              );
              if (id !== undefined) {
                conn.sendConn(
                  error(id, RPC.INVALID_PARAMS, err.message, {
                    httpStatus: 400,
                    code: 'invalid_option_id',
                    requestId: err.requestId,
                    optionId: err.optionId,
                  }),
                );
              }
              return;
            }
            if (err instanceof PermissionForbiddenError) {
              writeStderrLine(
                `qwen serve: /acp session/permission forbidden (${logSafe(sessionId)}, requestId ${logSafe(requestId)}): ${logSafe(err.message)}`,
              );
              if (id !== undefined) {
                conn.sendConn(
                  error(id, RPC.INVALID_PARAMS, err.message, {
                    httpStatus: 403,
                    code: 'permission_forbidden',
                    requestId: err.requestId,
                    sessionId: err.sessionId,
                    reason: err.reason,
                  }),
                );
              }
              return;
            }
            if (err instanceof PermissionPolicyNotImplementedError) {
              // Operator's settings name a policy whose mediator hasn't landed
              // in this build. 501 (not 500) so the SDK can say "daemon older
              // than your settings expect; upgrade".
              // 運用者の設定が、このビルドにはまだ仲介役（mediator）が入っていないポリシーを指定している。500 ではなく
              // 501 にすることで、SDK が「デーモンが設定の想定より古いのでアップグレードして」と伝えられる。
              writeStderrLine(
                `qwen serve: /acp session/permission policy not implemented (${logSafe(sessionId)}, requestId ${logSafe(requestId)}): ${logSafe(err.message)}`,
              );
              if (id !== undefined) {
                conn.sendConn(
                  error(id, RPC.INTERNAL_ERROR, err.message, {
                    httpStatus: 501,
                    code: 'permission_policy_not_implemented',
                    policy: err.policy,
                  }),
                );
              }
              return;
            }
            if (err instanceof CancelSentinelCollisionError) {
              // Agent/daemon contract violation (agent's option set includes
              // the cancel sentinel), not a client mistake — 500 with a stable
              // code so the SDK can distinguish it from unrelated internals.
              // エージェントとデーモンの契約違反（エージェントの選択肢にキャンセル用の番兵値＝sentinel が含まれている）であり、
              // クライアントのミスではない。安定したコード付きの 500 にして、SDK が無関係な内部エラーと区別できるようにする。
              writeStderrLine(
                `qwen serve: /acp session/permission cancel-sentinel collision (${logSafe(sessionId)}, requestId ${logSafe(requestId)}): ${logSafe(err.message)}`,
              );
              if (id !== undefined) {
                conn.sendConn(
                  error(id, RPC.INTERNAL_ERROR, err.message, {
                    httpStatus: 500,
                    code: 'cancel_sentinel_collision',
                    requestId: err.requestId,
                    sentinel: err.sentinel,
                  }),
                );
              }
              return;
            }
            // Truly unexpected bridge/sessionCtx failure: the mediator may be
            // left blocking the agent's prompt. Mirror the legacy
            // `resolveClientResponse` path — cancel as a fallback (dropping the
            // entry only if the cancel landed, else keep it for teardown to
            // retry) — then rethrow so the outer dispatcher catch maps the
            // error for the wire.
            // 本当に想定外のブリッジ/sessionCtx の失敗: 仲介役（mediator）がエージェントのプロンプトをブロックしたまま
            // 残っているかもしれない。旧来の `resolveClientResponse` 経路と同様に、フォールバックとしてキャンセルし
            // （キャンセルが通った場合だけエントリを削除し、そうでなければ teardown での再試行のために残す）、
            // その後エラーを再 throw して外側のディスパッチャ catch で通信用のエラーに写像させる。
            writeStderrLine(
              `qwen serve: /acp session/permission vote failed (${logSafe(sessionId)}, requestId ${logSafe(requestId)}): ${logSafe(errMsg(err))}`,
            );
            // Drop only the VOTING connection's own entry (consistent with the
            // success path) — never `pendingRef`, which may be a sibling/the
            // originator. Deleting the originator's entry would stall a quorum
            // still waiting on its vote. If the voter has no own entry, leave
            // everything for teardown.
            // 投票した接続自身のエントリだけを削除する（成功時の経路と一貫させる）。`pendingRef` は兄弟や発行元の
            // エントリかもしれないので決して消さない。発行元のエントリを消すと、その投票をまだ待っている quorum が
            // 止まってしまう。投票者が自分のエントリを持っていなければ、すべて teardown に任せる。
            if (
              !pendingRef?.req.backgroundWorkflowApproval &&
              this.cancelAbandonedPermission(
                { sessionId, bridgeRequestId: requestId },
                pendingRef?.conn.sessions.get(sessionId)?.clientId,
              )
            ) {
              this.dropOwnPendingPermission(conn, requestId);
            }
            throw err;
          }
          if (!accepted) {
            // The bridge mediator had no outstanding request to resolve
            // (already voted/cancelled — e.g. a duplicate or racing vote).
            // Do NOT delete the registry entry here: matching the legacy
            // `resolveClientResponse` contract, keep it until teardown's
            // `abandonPendingForSession` releases the mediator. Deleting now
            // would (a) conflate "no pending entry" with "bridge rejected a
            // present vote" and (b) make a legitimate retry on another
            // connection fail with a misleading "no pending" error.
            // ブリッジの仲介役には解決すべき未処理の要求が無かった（既に投票/キャンセル済み。例: 重複投票や競合する投票）。
            // ここでレジストリのエントリを削除してはならない。旧来の `resolveClientResponse` の契約に合わせ、teardown の
            // `abandonPendingForSession` が仲介役を解放するまで残す。今削除すると、(a)「保留エントリが無い」と
            // 「存在する投票をブリッジが拒否した」を混同し、(b) 別の接続からの正当な再試行が「保留が無い」という
            // 誤解を招くエラーで失敗してしまう。
            writeStderrLine(
              `qwen serve: /acp session/permission vote not accepted by bridge (${logSafe(sessionId)}, requestId ${logSafe(requestId)})`,
            );
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  'Permission vote not accepted (request already resolved)',
                  {
                    httpStatus: 409,
                    sessionId,
                    requestId,
                  },
                ),
              );
            }
            return;
          }
          // Drop ONLY the voting connection's own pending entry for this
          // request — never the first registry-wide match (`pendingRef`), which
          // may belong to a sibling connection. Under the consensus policy
          // `respondToSessionPermission` returns true for an intermediate
          // "recorded" vote, so deleting a sibling's entry here would drop a
          // co-owner's still-needed outbound request and could stall the quorum
          // until timeout/teardown. A cross-connection voter that never streamed
          // the request has no own entry — leave the originator's for teardown.
          // この要求について、投票した接続「自身の」保留エントリだけを削除する。レジストリ全体での最初の一致
          // （`pendingRef`）は兄弟接続のものかもしれないので消さない。合意ポリシーでは `respondToSessionPermission`
          // が途中経過の「記録済み」投票でも true を返すので、ここで兄弟のエントリを消すと共同所有者のまだ必要な
          // 送信要求が失われ、タイムアウト/teardown まで quorum が止まり得る。要求をストリームで受け取っていない
          // 別接続からの投票者は自分のエントリを持たないので、発行元のエントリは teardown に任せる。
          this.dropOwnPendingPermission(conn, requestId);
          // Log the success too (every failure branch logs): an operator
          // grepping a stuck prompt can then tell "vote accepted here" apart
          // from "vote never arrived" or "vote landed on another connection".
          // 成功もログに残す（失敗の分岐はすべてログしている）。止まったプロンプトを grep する運用者が、
          // 「ここで投票が受理された」と「投票が届かなかった」「別の接続で投票された」を区別できる。
          writeStderrLine(
            `qwen serve: /acp session/permission vote accepted (${logSafe(sessionId)}, requestId ${logSafe(requestId)}, connection ${logSafe(conn.connectionId.slice(0, 8))})`,
          );
          this.replyConn(conn, id, {});
          return;
        }

        // STANDARD method (SDK 0.14.1, non-`unstable_`): model + mode live
        // here under categories `model`/`mode`, routed to the existing bridge
        // setters. Replaces the old vendor `_qwen/session/set_model`.
        // 標準メソッド（SDK 0.14.1、`unstable_` ではない）: モデルとモードはここでカテゴリ `model`/`mode` として扱い、
        // 既存のブリッジのセッターへ振り分ける。旧来のベンダー拡張 `_qwen/session/set_model` を置き換えるもの。
        // 【補足】configId ごとに model → setSessionModel、mode → setSessionApprovalMode（承認モード）、
        // workflow_mode → ワークフローモードの on/off に振り分ける。それ以外の id は明示的にエラーにする。
        case 'session/set_config_option': {
          const sessionId = String(params['sessionId'] ?? '');
          await this.withMutableOwned(conn, sessionId, id, async () => {
            const configId = String(params['configId'] ?? '');
            const rawValue = params['value'];
            const ctx = this.sessionCtx(conn, sessionId, loopback);
            // Validate value at the boundary like REST (empty/null is rejected
            // rather than forwarded as "" to the bridge).
            // REST と同様に境界で値を検証する（空や null は "" としてブリッジへ転送せずに拒否する）。
            if (typeof rawValue !== 'string' || rawValue.length === 0) {
              if (id !== undefined) {
                this.replySession(
                  conn,
                  sessionId,
                  id,
                  undefined,
                  error(
                    id,
                    RPC.INVALID_PARAMS,
                    '`value` must be a non-empty string',
                  ),
                );
              }
              return;
            }
            if (configId === 'model') {
              await this.bridge.setSessionModel(
                sessionId,
                { modelId: rawValue } as unknown as Parameters<
                  HttpAcpBridge['setSessionModel']
                >[1],
                ctx,
              );
            } else if (configId === 'mode') {
              if (!APPROVAL_MODES.includes(rawValue as ApprovalMode)) {
                if (id !== undefined) {
                  this.replySession(
                    conn,
                    sessionId,
                    id,
                    undefined,
                    error(
                      id,
                      RPC.INVALID_PARAMS,
                      `invalid mode "${rawValue}" (expected one of: ${APPROVAL_MODES.join(', ')})`,
                    ),
                  );
                }
                return;
              }
              await this.bridge.setSessionApprovalMode(
                sessionId,
                rawValue as ApprovalMode,
                { persist: params['persist'] === true },
                ctx,
              );
            } else if (configId === 'workflow_mode') {
              if (
                (rawValue !== 'on' && rawValue !== 'off') ||
                params['persist'] !== undefined ||
                this.fsFactory?.sshWorkspace
              ) {
                if (id !== undefined) {
                  this.replySession(
                    conn,
                    sessionId,
                    id,
                    undefined,
                    error(
                      id,
                      RPC.INVALID_PARAMS,
                      'Workflow mode requires on/off on a supported local session and does not accept persist',
                    ),
                  );
                }
                return;
              }
              if (!this.isWorkspaceTrusted()) {
                if (id !== undefined) {
                  this.replySession(
                    conn,
                    sessionId,
                    id,
                    undefined,
                    error(id, -32003, 'Workspace is not trusted.', {
                      errorKind: 'untrusted_workspace',
                      httpStatus: 403,
                    }),
                  );
                }
                return;
              }
              await this.bridge.setSessionConfigOption(
                sessionId,
                { sessionId, configId, value: rawValue },
                ctx,
                assertGenerationOpen,
              );
            } else {
              // Ids advertised by raw-state surfaces but unroutable here
              // (e.g. reasoning_effort) must fail loud, not fall into mode.
              // 生の状態を返す経路では広告されるが、ここではルーティングできない id（例: reasoning_effort）は、
              // mode として扱ってしまわずに明確にエラーにしなければならない。
              if (id !== undefined) {
                this.replySession(
                  conn,
                  sessionId,
                  id,
                  undefined,
                  error(
                    id,
                    RPC.INVALID_PARAMS,
                    `ConfigId not supported by this transport: ${configId} (supported: ${HTTP_ACP_CONFIG_OPTION_IDS.join(', ')})`,
                  ),
                );
              }
              return;
            }
            // Response returns the updated config option set (per ACP).
            // 応答では更新後の設定項目一式を返す（ACP 仕様どおり）。
            const configOptions = await this.configOptionsFor(sessionId);
            assertGenerationOpen?.();
            this.replySession(conn, sessionId, id, { configOptions });
          });
          return;
        }

        // ACP standard: session/set_mode — dedicated method for mode changes.
        // Maps to the same bridge call as set_config_option with configId='mode'.
        // ACP 標準: session/set_mode — モード変更専用のメソッド。configId='mode' の set_config_option と同じ
        // ブリッジ呼び出しに対応する（ただしこちらは persist しない）。
        case 'session/set_mode': {
          const sessionId = String(params['sessionId'] ?? '');
          if (!sessionId) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, '`sessionId` is required'),
              );
            return;
          }
          await this.withMutableOwned(conn, sessionId, id, async () => {
            const modeId = String(params['modeId'] ?? '');
            if (!modeId || !APPROVAL_MODES.includes(modeId as ApprovalMode)) {
              if (id !== undefined) {
                this.replySession(
                  conn,
                  sessionId,
                  id,
                  undefined,
                  error(
                    id,
                    RPC.INVALID_PARAMS,
                    `invalid modeId "${modeId}" (expected one of: ${APPROVAL_MODES.join(', ')})`,
                  ),
                );
              }
              return;
            }
            const ctx = this.sessionCtx(conn, sessionId, loopback);
            await this.bridge.setSessionApprovalMode(
              sessionId,
              modeId as ApprovalMode,
              { persist: false },
              ctx,
            );
            this.replySession(conn, sessionId, id, {});
          });
          return;
        }

        // ACP standard (unstable): session/set_model — dedicated method for
        // model changes. Maps to the same bridge call as set_config_option
        // with configId='model'.
        // ACP 標準（unstable）: session/set_model — モデル変更専用のメソッド。configId='model' の
        // set_config_option と同じブリッジ呼び出しに対応する。
        case 'session/set_model': {
          const sessionId = String(params['sessionId'] ?? '');
          if (!sessionId) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, '`sessionId` is required'),
              );
            return;
          }
          await this.withMutableOwned(conn, sessionId, id, async () => {
            const modelId = String(params['modelId'] ?? '');
            if (!modelId) {
              if (id !== undefined) {
                this.replySession(
                  conn,
                  sessionId,
                  id,
                  undefined,
                  error(id, RPC.INVALID_PARAMS, '`modelId` is required'),
                );
              }
              return;
            }
            const ctx = this.sessionCtx(conn, sessionId, loopback);
            await this.bridge.setSessionModel(
              sessionId,
              { modelId, sessionId },
              ctx,
            );
            this.replySession(conn, sessionId, id, {});
          });
          return;
        }

        // 【補足】ここから `_qwen/session/*` の独自拡張。heartbeat はクライアントの生存通知をブリッジに記録する
        // （bridge.recordHeartbeat()。最終確認時刻 lastSeenAt を更新）。context は SSH または未信頼ワークスペースで、
        // supported_commands は未信頼ワークスペースで、ワークフロー関連情報を伏せて（redact）返す。
        case `${QWEN_METHOD_NS}session/heartbeat`: {
          const sessionId = String(params['sessionId'] ?? '');
          if (!this.requireOwned(conn, sessionId, id)) return;
          const result = this.bridge.recordHeartbeat(
            sessionId,
            this.sessionCtx(conn, sessionId, loopback),
          );
          this.replyConn(conn, id, result as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}session/context`: {
          const sessionId = String(params['sessionId'] ?? '');
          if (!this.requireOwned(conn, sessionId, id)) return;
          const status = await this.bridge.getSessionContextStatus(sessionId);
          this.replyConn(
            conn,
            id,
            this.fsFactory?.sshWorkspace || !this.isWorkspaceTrusted()
              ? redactWorkflowModeFromSessionState(status)
              : status,
          );
          return;
        }

        case `${QWEN_METHOD_NS}session/supported_commands`: {
          const sessionId = String(params['sessionId'] ?? '');
          if (!this.requireOwned(conn, sessionId, id)) return;
          const status =
            await this.bridge.getSessionSupportedCommandsStatus(sessionId);
          this.replyConn(
            conn,
            id,
            this.isWorkspaceTrusted()
              ? status
              : redactWorkflowsFromSupportedCommands(status),
          );
          return;
        }

        case `${QWEN_METHOD_NS}session/update_metadata`: {
          const sessionId = String(params['sessionId'] ?? '');
          // Same gate as the REST metadata routes: the id becomes a sidecar
          // path component (upsertSessionPr's mkdir + JSON write), so reject
          // separator-bearing spellings before any sidecar I/O.
          // REST のメタデータルートと同じゲート: id はサイドカーファイルのパス要素になる（upsertSessionPr の mkdir と
          // JSON 書き込み）ので、サイドカーの I/O より前に、パス区切り文字を含む綴りを拒否する（パストラバーサル対策）。
          if (!isValidSessionId(sessionId)) {
            throw new AcpParamError('`sessionId` must be a valid session id');
          }
          await this.withMutableOwned(conn, sessionId, id, async () => {
            const metadata = isObject(params['metadata'])
              ? (params['metadata'] as Record<string, unknown>)
              : {};
            const service = new SessionService(this.boundWorkspace, {
              runtimeBaseDir: this.sessionRuntimeBaseDir,
              worktreeRoot: this.getWorktreeRootSetting(),
            });
            // Bridge entries are re-created without prs on daemon restart,
            // close/reload, and archive/restore, and the bridge itself is
            // storage-agnostic — so hydrate the persisted binding history
            // before the mutation. Otherwise the reply AND the
            // `session_metadata_updated` event echo only this daemon
            // lifetime's bindings, silently dropping earlier ones. The read
            // is best-effort: readSessionPrs rethrows non-ENOENT I/O errors
            // (EISDIR/EACCES/EIO), and an unreadable sidecar must degrade the
            // event's history, not block a pr-less rename.
            // ブリッジのエントリはデーモン再起動、close/reload、archive/restore のたびに prs（PR 紐付け）無しで作り直され、
            // ブリッジ自体はストレージを知らない。そのため変更の前に、永続化された紐付け履歴を読み込んで反映（hydrate）する。
            // そうしないと応答と `session_metadata_updated` イベントの両方が、このデーモン稼働中の紐付けだけを返し、
            // それ以前のものを黙って落としてしまう。読み込みはベストエフォート: readSessionPrs は ENOENT 以外の I/O エラー
            // （EISDIR/EACCES/EIO）を再 throw するが、読めないサイドカーはイベントの履歴を劣化させるだけにとどめ、
            // PR を伴わない名前変更を妨げてはならない。
            let hydratedPrs: Awaited<ReturnType<typeof readSessionPrs>>;
            try {
              hydratedPrs = await readSessionPrs(
                service.getPrSessionPathForArchiveState(sessionId, 'active'),
              );
            } catch {
              hydratedPrs = null;
            }
            if (hydratedPrs && hydratedPrs.length > 0) {
              this.bridge.seedSessionPrs?.(sessionId, hydratedPrs);
            }
            let result: ReturnType<HttpAcpBridge['updateSessionMetadata']>;
            try {
              result = this.bridge.updateSessionMetadata(
                sessionId,
                metadata as unknown as Parameters<
                  HttpAcpBridge['updateSessionMetadata']
                >[1],
                this.sessionCtx(conn, sessionId, loopback),
              );
              // The bridge keeps the binding in live memory only; persist it
              // as a sidecar so it survives daemon restarts, matching the
              // REST metadata routes. Gate on this call actually binding a
              // PR — the bridge echoes `prs` whenever any binding exists, so
              // a displayName-only rename must not re-upsert (it would
              // refresh createdAt and could evict an older entry early).
              // ブリッジは紐付けをライブメモリにしか保持しないので、デーモン再起動後も残るようサイドカーとして永続化する
              // （REST のメタデータルートと同じ）。この呼び出しが実際に PR を紐付けた場合だけ実行する。ブリッジは何らかの
              // 紐付けがあれば常に `prs` を返すので、displayName だけの名前変更で再 upsert してはならない
              // （createdAt が更新され、古いエントリが早く追い出され得る）。
              const boundPr = metadata['pr'];
              if (
                isObject(boundPr) &&
                typeof boundPr['number'] === 'number' &&
                typeof boundPr['url'] === 'string'
              ) {
                const boundState = boundPr['state'];
                // The bridge validated the shape above; a role it accepted
                // persists, an absent one preserves the known role.
                // 形式は上でブリッジが検証済み。ブリッジが受け入れた role は永続化し、無ければ既知の role を保持する。
                const boundRole = boundPr['role'];
                const persistedPrs = (
                  await upsertSessionPr(
                    service.getPrSessionPathForArchiveState(
                      sessionId,
                      'active',
                    ),
                    {
                      number: boundPr['number'],
                      url: boundPr['url'],
                      source: 'create',
                      ...(boundState === 'open' ||
                      boundState === 'merged' ||
                      boundState === 'closed'
                        ? { state: boundState }
                        : {}),
                      ...(isSessionPrRole(boundRole)
                        ? { role: boundRole }
                        : {}),
                    },
                  )
                ).map(toSessionPrInfo);
                // Reconcile the live entry to the authoritative persisted
                // list: the bridge merge capped positionally while the
                // sidecar caps by provenance authority — past the cap the
                // two stores evict different entries, and every later
                // event would serve the diverged list.
                // ライブエントリを、正となる永続化済みリストに合わせる。ブリッジのマージは位置で上限を切るが、サイドカーは
                // 出所の権威（provenance authority）で上限を切る。上限を超えると 2 つのストアが別々のエントリを追い出し、
                // 以後のすべてのイベントが食い違ったリストを返すことになる。
                this.bridge.setSessionPrs?.(sessionId, persistedPrs);
                // Reply with the authoritative persisted list, mirroring the
                // REST metadata routes.
                // REST のメタデータルートと同様に、正となる永続化済みリストで応答する。
                result = { ...result, prs: persistedPrs };
              }
            } finally {
              this.invalidateSessionLists(['active']);
            }
            this.replyConn(conn, id, result as unknown);
          });
          return;
        }

        case `${QWEN_METHOD_NS}session/update_organization`: {
          const sessionId = String(params['sessionId'] ?? '');
          if (!sessionId) {
            throw new AcpParamError('`sessionId` is required');
          }
          // Organization is workspace-scoped UI state. It can target persisted or
          // archived sessions without a live ACP owner, matching the REST route.
          // 整理情報（ピン留め・グループ・色）はワークスペース単位の UI 状態である。REST ルートと同様に、ライブな ACP 所有者が
          // いない永続化済み/アーカイブ済みのセッションも対象にできる（そのため requireOwned は使わない）。
          if ('isPinned' in params && typeof params['isPinned'] !== 'boolean') {
            throw new AcpParamError('`isPinned` must be a boolean');
          }
          if (
            'groupId' in params &&
            params['groupId'] !== null &&
            typeof params['groupId'] !== 'string'
          ) {
            throw new AcpParamError('`groupId` must be a string or null');
          }
          if (
            'color' in params &&
            params['color'] !== null &&
            (typeof params['color'] !== 'string' ||
              !GROUP_COLOR_OPTIONS.includes(
                params['color'] as SessionGroupPresetColor,
              ))
          ) {
            throw new AcpParamError(
              '`color` must be a supported color or null',
            );
          }
          await this.archiveCoordinator.runSharedMany([sessionId], async () => {
            const sessionService = new SessionService(this.boundWorkspace, {
              runtimeBaseDir: this.sessionRuntimeBaseDir,
              worktreeRoot: this.getWorktreeRootSetting(),
            });
            let exists =
              await sessionService.sessionExistsInAnyState(sessionId);
            if (!exists) {
              try {
                const liveSummary = this.bridge.getSessionSummary(sessionId);
                exists = liveSummary.workspaceCwd === this.boundWorkspace;
              } catch {
                exists = false;
              }
            }
            if (!exists) {
              throw new AcpParamError(`Session not found: ${sessionId}`);
            }
            const organization = await createSessionOrganizationService(
              this.boundWorkspace,
            ).updateSessionOrganization(sessionId, {
              ...(typeof params['isPinned'] === 'boolean'
                ? { isPinned: params['isPinned'] }
                : {}),
              ...('groupId' in params
                ? { groupId: params['groupId'] as string | null }
                : {}),
              ...('color' in params
                ? { color: params['color'] as SessionGroupPresetColor | null }
                : {}),
            });
            this.invalidateSessionListsAndMarkCatalog(['active', 'archived']);
            this.replyConn(conn, id, { sessionId, ...organization });
          });
          return;
        }

        // 【補足】セッショングループ（サイドバー等でセッションをまとめる単位）の CRUD。変更系は一覧キャッシュを
        // 無効化し、カタログのリビジョンを進めてクライアントに再取得を促す。
        case `${QWEN_METHOD_NS}workspace/session_groups/list`: {
          const workspaceCwd = this.parseBoundWorkspaceParam(params);
          const groups =
            await createSessionOrganizationService(workspaceCwd).listGroups();
          this.replyConn(conn, id, groups);
          return;
        }

        case `${QWEN_METHOD_NS}workspace/session_groups/create`: {
          const workspaceCwd = this.parseBoundWorkspaceParam(params);
          const group = await createSessionOrganizationService(
            workspaceCwd,
          ).createGroup({
            name: params['name'] as string,
            color: params['color'] as SessionGroupColor,
          });
          this.invalidateSessionListsAndMarkCatalog(['active', 'archived']);
          assertGenerationOpen?.();
          this.replyConn(conn, id, { group });
          return;
        }

        case `${QWEN_METHOD_NS}workspace/session_groups/update`: {
          const workspaceCwd = this.parseBoundWorkspaceParam(params);
          const groupId = String(params['groupId'] ?? '');
          if (!groupId) {
            throw new AcpParamError('`groupId` is required');
          }
          const group = await createSessionOrganizationService(
            workspaceCwd,
          ).updateGroup(groupId, {
            ...('name' in params ? { name: params['name'] as string } : {}),
            ...('color' in params
              ? { color: params['color'] as SessionGroupColor }
              : {}),
            ...('order' in params ? { order: params['order'] as number } : {}),
          });
          this.invalidateSessionListsAndMarkCatalog(['active', 'archived']);
          assertGenerationOpen?.();
          this.replyConn(conn, id, { group });
          return;
        }

        case `${QWEN_METHOD_NS}workspace/session_groups/delete`: {
          const workspaceCwd = this.parseBoundWorkspaceParam(params);
          const groupId = String(params['groupId'] ?? '');
          if (!groupId) {
            throw new AcpParamError('`groupId` is required');
          }
          const deleted =
            await createSessionOrganizationService(workspaceCwd).deleteGroup(
              groupId,
            );
          // A delete that reports `deleted: false` changed nothing and must
          // not advance the catalog version.
          // `deleted: false` を報告した削除は何も変えていないので、カタログのバージョンを進めてはならない。
          if (deleted) {
            this.invalidateSessionListsAndMarkCatalog(['active', 'archived']);
          }
          assertGenerationOpen?.();
          this.replyConn(conn, id, { deleted });
          return;
        }

        // 【補足】以下 5 つはワークスペース状態の読み取り（MCP/スキル/プロバイダー/環境/事前チェック）。
        // DaemonWorkspaceService に委譲し、await 後に assertGenerationOpen() で世代が変わっていないことを
        // 確認してから応答する（応答中にランタイムが差し替わった場合の古いデータ返却を防ぐ）。
        case `${QWEN_METHOD_NS}workspace/mcp`:
          {
            const result = await this.workspace.getWorkspaceMcpStatus(
              this.wsCtx(conn, method),
            );
            assertGenerationOpen?.();
            this.replyConn(conn, id, result);
          }
          return;
        case `${QWEN_METHOD_NS}workspace/skills`:
          {
            const result = await this.workspace.getWorkspaceSkillsStatus(
              this.wsCtx(conn, method),
            );
            assertGenerationOpen?.();
            this.replyConn(conn, id, result);
          }
          return;
        case `${QWEN_METHOD_NS}workspace/providers`:
          {
            const result = await this.workspace.getWorkspaceProvidersStatus(
              this.wsCtx(conn, method),
            );
            assertGenerationOpen?.();
            this.replyConn(conn, id, result);
          }
          return;
        case `${QWEN_METHOD_NS}workspace/env`:
          {
            const result = await this.workspace.getWorkspaceEnvStatus(
              this.wsCtx(conn, method),
            );
            assertGenerationOpen?.();
            this.replyConn(conn, id, result);
          }
          return;
        case `${QWEN_METHOD_NS}workspace/preflight`:
          {
            const result = await this.workspace.getWorkspacePreflightStatus(
              this.wsCtx(conn, method),
            );
            assertGenerationOpen?.();
            this.replyConn(conn, id, result);
          }
          return;

        case `${QWEN_METHOD_NS}workspace/init`: {
          const rawForce = params['force'];
          if (rawForce !== undefined && typeof rawForce !== 'boolean') {
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  '`force` must be a boolean when provided',
                ),
              );
            }
            return;
          }
          const force = rawForce === true;
          const result = await this.workspace.initWorkspace(
            this.wsCtx(conn, method),
            { force },
          );
          assertGenerationOpen?.();
          this.replyConn(conn, id, result as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}workspace/trust`: {
          const result = await this.workspace.getWorkspaceTrustStatus(
            this.wsCtx(conn, method),
          );
          this.replyConn(conn, id, result as unknown);
          return;
        }

        // 【補足】ワークスペース信頼（folder trust）の変更要求。desiredState と reason を検証し、
        // folder trust 機能自体が無効なら INVALID_REQUEST。実際の変更はワークスペースサービス側が行う。
        case `${QWEN_METHOD_NS}workspace/trust/request`: {
          const desiredState = params['desiredState'];
          if (desiredState !== 'trusted' && desiredState !== 'untrusted') {
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  '`desiredState` must be "trusted" or "untrusted"',
                ),
              );
            }
            return;
          }
          const reason = params['reason'];
          if (
            reason !== undefined &&
            (typeof reason !== 'string' ||
              reason.length > MAX_TRUST_REASON_LENGTH)
          ) {
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  `\`reason\` must be a string up to ${MAX_TRUST_REASON_LENGTH} chars`,
                ),
              );
            }
            return;
          }
          const ctx = this.wsCtx(conn, method);
          const status = await this.workspace.getWorkspaceTrustStatus(ctx);
          if (!status.folderTrustEnabled) {
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_REQUEST,
                  'Folder trust is disabled for this workspace',
                ),
              );
            }
            return;
          }
          assertGenerationOpen?.();
          const result = await this.workspace.requestWorkspaceTrustChange(ctx, {
            desiredState,
            ...(reason !== undefined ? { reason } : {}),
          });
          assertGenerationOpen?.();
          this.replyConn(conn, id, result as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}workspace/trust/grant`: {
          const ctx = this.wsCtx(conn, method);
          const status = await this.workspace.getWorkspaceTrustStatus(ctx);
          if (!status.folderTrustEnabled) {
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_REQUEST,
                  'Folder trust is disabled for this workspace',
                ),
              );
            }
            return;
          }
          assertGenerationOpen?.();
          // No post-write assert: a grant that lands replaces this very
          // generation, so the guard closing is the success signal.
          // 書き込み後の assert は行わない。信頼付与が反映されるとまさにこの世代が置き換わるので、ガードが閉じること
          // 自体が成功のシグナルになる（ここで assert すると成功時に必ずエラーになってしまう）。
          const result = await this.workspace.grantWorkspaceTrust(ctx);
          this.replyConn(conn, id, result as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}workspace/permissions`: {
          const result = await this.workspace.getWorkspacePermissionsStatus(
            this.wsCtx(conn, method),
          );
          assertGenerationOpen?.();
          this.replyConn(conn, id, result as unknown);
          return;
        }

        // 【補足】権限ルール（allow/ask/deny）の設定。scope（user/workspace）と ruleType を検証し、
        // 既存ルールを読み込んだうえで normalizePermissionRules() で正規化・検証してから保存する。
        // 未信頼ワークスペースではワークスペース設定を読み込まない（skipWorkspaceSettings）。
        case `${QWEN_METHOD_NS}workspace/permissions/set`: {
          const scope = params['scope'];
          if (scope !== 'user' && scope !== 'workspace') {
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  '`scope` must be "user" or "workspace"',
                ),
              );
            }
            return;
          }

          const ruleType = params['ruleType'];
          if (!isPermissionRuleType(ruleType)) {
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  '`ruleType` must be "allow", "ask", or "deny"',
                ),
              );
            }
            return;
          }

          let rules: string[];
          try {
            const workspaceTrusted = this.isWorkspaceTrusted();
            const settings = loadSettings(this.boundWorkspace, {
              skipLoadEnvironment: true,
              skipWorkspaceSettings: !workspaceTrusted,
              workspaceTrusted,
            });
            const scopeSettings =
              scope === 'workspace'
                ? settings.workspace.settings
                : settings.user.settings;
            const existingRules =
              readPermissionRuleSet(scopeSettings)[ruleType];
            rules = normalizePermissionRules(params['rules'], {
              existingRules,
            });
          } catch (err) {
            if (err instanceof PermissionRulesValidationError) {
              if (id !== undefined) {
                conn.sendConn(error(id, RPC.INVALID_PARAMS, err.message));
              }
              return;
            }
            throw err;
          }

          let result: unknown;
          try {
            result = await this.workspace.setWorkspacePermissionRules(
              this.wsCtx(conn, method),
              { scope, ruleType, rules },
            );
          } catch (err) {
            if (
              err instanceof WorkspacePermissionRulesSessionRequiredError &&
              id !== undefined
            ) {
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, err.message, {
                  errorKind: 'permission_session_required',
                }),
              );
              return;
            }
            throw err;
          }
          assertGenerationOpen?.();
          this.replyConn(conn, id, result as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}workspace/voice`: {
          const result = await this.workspace.getWorkspaceVoiceStatus(
            this.wsCtx(conn, method),
          );
          assertGenerationOpen?.();
          this.replyConn(conn, id, result as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}workspace/voice/set`: {
          const update = parseWorkspaceVoiceUpdateParams(params);
          if ('error' in update) {
            if (id !== undefined) {
              conn.sendConn(error(id, RPC.INVALID_PARAMS, update.error));
            }
            return;
          }

          const result = await this.workspace.setWorkspaceVoiceSettings(
            this.wsCtx(conn, method),
            update,
          );
          assertGenerationOpen?.();
          this.replyConn(conn, id, result as unknown);
          return;
        }

        // 【補足】GitHub 連携（ワークフローファイル等）のセットアップ。ユーザーの明示的同意（consent: true）が必須。
        // ファイル書き込みは世代ガード付きの fileOps 経由で行い、完了したらワークスペースイベントを publish する。
        // エラーメッセージや部分結果は sanitize（ワークスペースの絶対パス等を除去）してから返す。
        case `${QWEN_METHOD_NS}workspace/setup-github`: {
          if (params['consent'] !== true) {
            if (id !== undefined) {
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, '`consent` must be true', {
                  errorKind: 'github_setup_consent_required',
                }),
              );
            }
            return;
          }
          if (!this.fsFactory) {
            if (id !== undefined) {
              conn.sendConn(
                error(id, RPC.INTERNAL_ERROR, 'File system not configured', {
                  errorKind: 'internal_error',
                }),
              );
            }
            return;
          }
          try {
            const fileOps = createSetupGithubFileOps(
              this.fsFactory,
              `ACP ${method}`,
              conn.clientId,
              assertGenerationOpen,
            );
            fileOps.assertCanWrite();
            const result = await setupGithub({
              cwd: this.boundWorkspace,
              workspaceRoot: this.boundWorkspace,
              proxy: resolveSetupGithubProxy(
                this.boundWorkspace,
                this.getEnv(),
                true,
              ),
              abortSignal: conn.abortSignal,
              fileOps,
            });
            assertGenerationOpen?.();
            this.bridge.publishWorkspaceEvent({
              type: 'github_setup_completed',
              data: setupGithubEventData(result),
              ...(conn.clientId ? { originatorClientId: conn.clientId } : {}),
            } as BridgeEvent);
            this.replyConn(conn, id, result as unknown);
          } catch (err) {
            if (err instanceof SetupGithubError && id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  err.status >= 500 ? RPC.INTERNAL_ERROR : RPC.INVALID_PARAMS,
                  sanitizeSetupGithubMessage(err.message, this.boundWorkspace),
                  {
                    errorKind: err.code,
                    ...(err.partial
                      ? {
                          partial: true,
                          result: err.partialResult
                            ? sanitizeSetupGithubResult(
                                err.partialResult,
                                this.boundWorkspace,
                              )
                            : null,
                        }
                      : {}),
                  },
                ),
              );
              return;
            }
            throw err;
          }
          return;
        }

        case `${QWEN_METHOD_NS}workspace/set_tool_enabled`: {
          const toolName = String(params['toolName'] ?? '');
          if (!toolName || toolName.length > MAX_NAME_LENGTH) {
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  `\`toolName\` is required and must be ≤ ${MAX_NAME_LENGTH} chars`,
                ),
              );
            }
            return;
          }
          const result = await this.workspace.setWorkspaceToolEnabled(
            this.wsCtx(conn, method),
            toolName,
            params['enabled'] === true,
          );
          assertGenerationOpen?.();
          this.replyConn(conn, id, result as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}workspace/restart_mcp_server`: {
          const serverName = String(params['serverName'] ?? '');
          if (!serverName || serverName.length > MAX_NAME_LENGTH) {
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  `\`serverName\` is required and must be ≤ ${MAX_NAME_LENGTH} chars`,
                ),
              );
            }
            return;
          }
          const rawIdx = params['entryIndex'];
          if (
            rawIdx !== undefined &&
            (typeof rawIdx !== 'number' ||
              !Number.isInteger(rawIdx) ||
              rawIdx < 0)
          ) {
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  '`entryIndex` must be a non-negative integer',
                ),
              );
            }
            return;
          }
          const result = await this.workspace.restartMcpServer(
            this.wsCtx(conn, method),
            serverName,
            rawIdx !== undefined ? { entryIndex: rawIdx } : undefined,
          );
          assertGenerationOpen?.();
          this.replyConn(conn, id, result as unknown);
          return;
        }

        // ── Wave 1+2: ACP/REST parity methods ───────────────────────
        // ── 第 1 弾 + 第 2 弾: REST と同等の機能を ACP でも提供するメソッド群 ──

        case `${QWEN_METHOD_NS}session/recap`: {
          const sessionId = String(params['sessionId'] ?? '');
          await this.withMutableOwned(conn, sessionId, id, async () => {
            const result = await this.bridge.generateSessionRecap(
              sessionId,
              this.sessionCtx(conn, sessionId, loopback),
            );
            this.replyConn(conn, id, result as unknown);
          });
          return;
        }

        // 【補足】btw（"by the way"）: 進行中の会話とは別に、セッション文脈を使って脇道の質問に答えさせる機能【推測】。
        case `${QWEN_METHOD_NS}session/btw`: {
          const sessionId = String(params['sessionId'] ?? '');
          await this.withMutableOwned(conn, sessionId, id, async () => {
            const rawQ = params['question'];
            if (
              typeof rawQ !== 'string' ||
              rawQ.trim().length === 0 ||
              rawQ.length > BTW_MAX_INPUT_LENGTH
            ) {
              if (id !== undefined)
                conn.sendConn(
                  error(
                    id,
                    RPC.INVALID_PARAMS,
                    `\`question\` required, non-empty, max ${BTW_MAX_INPUT_LENGTH} chars`,
                  ),
                );
              return;
            }
            const result = await this.bridge.generateSessionBtw(
              sessionId,
              rawQ.trim(),
              undefined,
              this.sessionCtx(conn, sessionId, loopback),
            );
            this.replyConn(conn, id, result as unknown);
          });
          return;
        }

        // 【補足】セッションの作業ディレクトリでシェルコマンドを直接実行する。デーモン設定で有効化されている場合のみ使え、
        // 実行内容（先頭 120 文字）は監査用に stderr へ記録する。中断にはバインディングの AbortSignal を使う。
        case `${QWEN_METHOD_NS}session/shell`: {
          const sessionId = String(params['sessionId'] ?? '');
          if (!this.sessionShellCommandEnabled) {
            if (id !== undefined) {
              conn.sendConn(rpcErrorFrame(id, new SessionShellDisabledError()));
            }
            return;
          }
          await this.withMutableOwned(conn, sessionId, id, async () => {
            const binding = conn.sessions.get(sessionId);
            const clientId = binding?.clientId;
            if (!clientId) {
              if (id !== undefined) {
                conn.sendConn(
                  rpcErrorFrame(id, new SessionShellClientRequiredError()),
                );
              }
              return;
            }
            const rawCmd = params['command'];
            if (typeof rawCmd !== 'string' || rawCmd.trim().length === 0) {
              if (id !== undefined)
                conn.sendConn(
                  error(
                    id,
                    RPC.INVALID_PARAMS,
                    '`command` required and must be non-empty',
                  ),
                );
              return;
            }

            const logSessionId = logSafe(sessionId.slice(0, 8));
            const logClientId = logSafe(String(conn.clientId?.slice(0, 8)));
            const logCommand = logSafe(rawCmd.slice(0, 120));
            writeStderrLine(
              `qwen serve: /acp session/shell session=${logSessionId} client=${logClientId} cmd=${logCommand}`,
            );
            const result = await this.bridge.executeShellCommand(
              sessionId,
              rawCmd,
              binding.abort.signal,
              this.sessionCtx(conn, sessionId, loopback),
            );
            this.replyConn(conn, id, result as unknown);
          });
          return;
        }

        case `${QWEN_METHOD_NS}session/detach`: {
          const sessionId = String(params['sessionId'] ?? '');
          await this.withMutableOwned(conn, sessionId, id, async () => {
            const ctx = this.sessionCtx(conn, sessionId, loopback);
            await this.bridge.detachClient(sessionId, ctx.clientId);
            this.replyConn(conn, id, { ok: true });
          });
          return;
        }

        case `${QWEN_METHOD_NS}session/context_usage`: {
          const sessionId = String(params['sessionId'] ?? '');
          if (!this.requireOwned(conn, sessionId, id)) return;
          const result = await this.bridge.getSessionContextUsageStatus(
            sessionId,
            { detail: params['detail'] === true },
          );
          this.replyConn(conn, id, result as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}session/tasks`: {
          const sessionId = String(params['sessionId'] ?? '');
          if (!this.requireOwned(conn, sessionId, id)) return;
          const result = await this.bridge.getSessionTasksStatus(sessionId, {
            // Same fail-closed shape as the workflow control surfaces:
            // opting in here leaks strictly more than the redacted
            // supported-commands surface on an untrusted workspace.
            // ワークフロー制御系と同じ fail-closed（疑わしいときは閉じる）の形。未信頼ワークスペースでここをオプトイン
            // させると、伏せ字済みの supported-commands より厳密に多くの情報が漏れてしまう。
            includeWorkflows:
              this.isWorkspaceTrusted() && params['includeWorkflows'] === true,
          });
          this.replyConn(conn, id, result as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}session/task_runtime`: {
          const sessionId = String(params['sessionId'] ?? '');
          if (!this.requireOwned(conn, sessionId, id)) return;
          const taskId = params['taskId'];
          if (typeof taskId !== 'string' || taskId.length === 0) {
            if (id !== undefined) {
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, '`taskId` is required'),
              );
            }
            return;
          }
          const result = await this.bridge.getSessionTaskRuntime(
            sessionId,
            taskId,
          );
          this.replyConn(conn, id, result as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}session/agents`: {
          const sessionId = String(params['sessionId'] ?? '');
          if (!this.requireOwned(conn, sessionId, id)) return;
          const result = await this.bridge.getSessionAgentsStatus(sessionId);
          this.replyConn(conn, id, result as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}session/agent_trace`: {
          const sessionId = String(params['sessionId'] ?? '');
          if (!this.requireOwned(conn, sessionId, id)) return;
          const rootAgentId = params['rootAgentId'];
          if (
            rootAgentId !== undefined &&
            (typeof rootAgentId !== 'string' ||
              rootAgentId.length === 0 ||
              rootAgentId.length > 500)
          ) {
            if (id !== undefined) {
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, 'Invalid rootAgentId'),
              );
            }
            return;
          }
          const result = await this.bridge.getSessionAgentTrace(
            sessionId,
            rootAgentId,
          );
          this.replyConn(conn, id, result as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}session/attachments`: {
          const sessionId = String(params['sessionId'] ?? '');
          if (!this.requireOwned(conn, sessionId, id)) return;
          const attachments = await this.bridge.listSessionAttachments(
            sessionId,
            this.sessionCtx(conn, sessionId, loopback),
          );
          this.replyConn(conn, id, { attachments });
          return;
        }

        // 【補足】バックグラウンドタスク（サブエージェント/シェル/モニター/ワークフロー/cron）の取り消し。
        // source は kind=cron のときだけ有効。未信頼ワークスペースのワークフローは操作させず reason: 'disabled' を返す。
        case `${QWEN_METHOD_NS}session/tasks/cancel`: {
          const sessionId = String(params['sessionId'] ?? '');
          await this.withMutableOwned(conn, sessionId, id, async () => {
            const taskId = String(params['taskId'] ?? '');
            if (!taskId) {
              if (id !== undefined) {
                conn.sendConn(
                  error(id, RPC.INVALID_PARAMS, '`taskId` is required'),
                );
              }
              return;
            }
            const source = params['source'];
            if (
              source !== undefined &&
              source !== 'cron' &&
              source !== 'wakeup'
            ) {
              if (id !== undefined) {
                conn.sendConn(
                  error(
                    id,
                    RPC.INVALID_PARAMS,
                    '`source` must be "cron" or "wakeup"',
                  ),
                );
              }
              return;
            }
            const kind = params['kind'];
            if (
              kind !== 'agent' &&
              kind !== 'shell' &&
              kind !== 'monitor' &&
              kind !== 'workflow' &&
              kind !== 'cron'
            ) {
              if (id !== undefined) {
                conn.sendConn(
                  error(
                    id,
                    RPC.INVALID_PARAMS,
                    '`kind` must be "agent", "shell", "monitor", "workflow", or "cron"',
                  ),
                );
              }
              return;
            }
            if (kind !== 'cron' && source !== undefined) {
              if (id !== undefined) {
                conn.sendConn(
                  error(
                    id,
                    RPC.INVALID_PARAMS,
                    '`source` is valid only for kind "cron"',
                  ),
                );
              }
              return;
            }
            if (kind === 'workflow' && !this.isWorkspaceTrusted()) {
              this.replyConn(conn, id, {
                cancelled: false,
                reason: 'disabled',
              });
              return;
            }
            const result = await this.bridge.cancelSessionTask(
              sessionId,
              taskId,
              kind,
              this.sessionCtx(conn, sessionId, loopback),
              source,
            );
            this.replyConn(conn, id, result as unknown);
          });
          return;
        }

        case `${QWEN_METHOD_NS}session/tasks/workflow_action`: {
          const sessionId = String(params['sessionId'] ?? '');
          await this.withMutableOwned(conn, sessionId, id, async () => {
            const taskId = String(params['taskId'] ?? '');
            if (!taskId) {
              if (id !== undefined) {
                conn.sendConn(
                  error(id, RPC.INVALID_PARAMS, '`taskId` is required'),
                );
              }
              return;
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
              if (id !== undefined) {
                conn.sendConn(
                  error(
                    id,
                    RPC.INVALID_PARAMS,
                    '`action` must be "pause", "resume", "retry", "rerun", "delete-history", "run-saved", or "run-script"',
                  ),
                );
              }
              return;
            }
            if (!this.isWorkspaceTrusted()) {
              this.replyConn(conn, id, { changed: false });
              return;
            }
            const result = await this.bridge.controlSessionWorkflowTask(
              sessionId,
              taskId,
              action,
              this.sessionCtx(conn, sessionId, loopback),
              readServeWorkflowActionInput(params),
            );
            this.replyConn(conn, id, result as unknown);
          });
          return;
        }

        case `${QWEN_METHOD_NS}session/lsp`: {
          const sessionId = String(params['sessionId'] ?? '');
          if (!this.requireOwned(conn, sessionId, id)) return;
          const result = await this.bridge.getSessionLspStatus(sessionId);
          this.replyConn(conn, id, result as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}session/saved_workflow`: {
          const sessionId = String(params['sessionId'] ?? '');
          if (!this.requireOwned(conn, sessionId, id)) return;
          const name = String(params['name'] ?? '');
          if (!name) {
            if (id !== undefined) {
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, '`name` is required'),
              );
            }
            return;
          }
          // Same fail-closed shape as the redacted supported-commands list:
          // an untrusted workspace never reads workflow scripts.
          // 伏せ字済みの supported-commands 一覧と同じ fail-closed の形: 未信頼ワークスペースではワークフロースクリプトを
          // 一切読まない（workflow: null を返す）。
          const result = this.isWorkspaceTrusted()
            ? await this.bridge.getSessionSavedWorkflow(sessionId, name)
            : { v: 1, sessionId, name, workflow: null };
          this.replyConn(conn, id, result as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}session/artifacts`: {
          const sessionId = String(params['sessionId'] ?? '');
          if (!this.requireOwned(conn, sessionId, id)) return;
          const result = await this.bridge.getSessionArtifacts(
            sessionId,
            this.sessionCtx(conn, sessionId, loopback),
          );
          this.replyConn(conn, id, result as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}session/artifacts/add`: {
          const sessionId = String(params['sessionId'] ?? '');
          await this.withMutableOwned(conn, sessionId, id, async () => {
            const result = await this.bridge.addSessionArtifact(
              sessionId,
              pickSessionArtifactInput(params),
              this.sessionCtx(conn, sessionId, loopback),
            );
            this.replyConn(conn, id, result as unknown);
          });
          return;
        }

        case `${QWEN_METHOD_NS}session/artifacts/remove`: {
          const sessionId = String(params['sessionId'] ?? '');
          await this.withMutableOwned(conn, sessionId, id, async () => {
            const artifactId = String(params['artifactId'] ?? '');
            if (!artifactId) {
              if (id !== undefined) {
                conn.sendConn(
                  error(id, RPC.INVALID_PARAMS, '`artifactId` is required'),
                );
              }
              return;
            }
            const result = await this.bridge.removeSessionArtifact(
              sessionId,
              artifactId,
              this.sessionCtx(conn, sessionId, loopback),
            );
            this.replyConn(conn, id, result as unknown);
          });
          return;
        }

        case `${QWEN_METHOD_NS}workspace/memory`: {
          const result = await collectWorkspaceMemoryStatus(
            this.boundWorkspace,
            { includeContent: params['content'] === true },
          );
          assertGenerationOpen?.();
          this.replyConn(conn, id, result as unknown);
          return;
        }

        // 【補足】ワークスペースのメモリ（コンテキストファイル。例: QWEN.md）への書き込み。上限 1MB、
        // scope は workspace/global、mode は append/replace。内容が変わった場合だけ memory_changed イベントを配信する。
        case `${QWEN_METHOD_NS}workspace/memory/write`: {
          const content = params['content'];
          if (typeof content !== 'string') {
            if (id !== undefined)
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  '`content` required, must be string',
                ),
              );
            return;
          }
          if (Buffer.byteLength(content, 'utf8') > 1024 * 1024) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, '`content` exceeds 1MB limit'),
              );
            return;
          }
          const rawScope = params['scope'];
          if (
            rawScope !== undefined &&
            rawScope !== 'workspace' &&
            rawScope !== 'global'
          ) {
            if (id !== undefined)
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  '`scope` must be "workspace" or "global"',
                ),
              );
            return;
          }
          const scope = (rawScope as 'workspace' | 'global') ?? 'workspace';
          const rawMode = params['mode'];
          if (
            rawMode !== undefined &&
            rawMode !== 'append' &&
            rawMode !== 'replace'
          ) {
            if (id !== undefined)
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  '`mode` must be "append" or "replace"',
                ),
              );
            return;
          }
          const mode = (rawMode as 'append' | 'replace') ?? 'append';
          writeStderrLine(
            `qwen serve: /acp workspace/memory/write scope=${scope} mode=${mode} client=${conn.clientId?.slice(0, 8)} bytes=${Buffer.byteLength(content, 'utf8')}`,
          );
          const wr = await writeWorkspaceContextFile({
            scope,
            mode,
            content,
            projectRoot: this.boundWorkspace,
            assertCanCommit: assertGenerationOpen,
          });
          assertGenerationOpen?.();
          this.replyConn(conn, id, {
            ok: true,
            filePath: wr.filePath,
            bytesWritten: wr.bytesWritten,
            changed: wr.changed,
          });
          if (wr.changed) {
            try {
              this.bridge.publishWorkspaceEvent({
                type: 'memory_changed',
                data: {
                  scope,
                  filePath: wr.filePath,
                  mode,
                  bytesWritten: wr.bytesWritten,
                },
                originatorClientId: conn.clientId,
              });
            } catch {
              /* best-effort */
              // ベストエフォート: イベント配信に失敗しても、本体の処理結果（既に応答済み）には影響させない。
            }
          }
          return;
        }

        // 【補足】managed memory（LLM が管理する長期記憶）への remember / forget / dream は、いずれも
        // workspaceRememberLane（非同期タスクレーン）にタスクとして積み、即座にタスク情報を返す「非同期ジョブ」方式。
        // クライアントは対応する `.../get` メソッドで taskId を指定して進捗・結果をポーリングする。
        // dream は記憶の整理・統合処理【推測】。エラーは extractRememberErrorCode() で公開用コードに変換して返す。
        case `${QWEN_METHOD_NS}workspace/memory/remember`: {
          const content = params['content'];
          if (typeof content !== 'string' || !content.trim()) {
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  '`content` must be a non-empty string',
                ),
              );
            }
            return;
          }
          if (Buffer.byteLength(content, 'utf8') > MAX_REMEMBER_CONTENT_BYTES) {
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  `\`content\` exceeds the ${MAX_REMEMBER_CONTENT_BYTES}-byte limit`,
                ),
              );
            }
            return;
          }
          const rawContextMode = params['contextMode'] ?? 'workspace';
          if (rawContextMode !== 'workspace' && rawContextMode !== 'clean') {
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  '`contextMode` must be "workspace", "clean", or omitted',
                ),
              );
            }
            return;
          }
          const rawScope = params['scope'];
          if (
            rawScope !== undefined &&
            rawScope !== 'project' &&
            rawScope !== 'user'
          ) {
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  '`scope` must be "project", "user", or omitted',
                ),
              );
            }
            return;
          }
          try {
            const available =
              await this.bridge.isWorkspaceMemoryRememberAvailable();
            assertGenerationOpen?.();
            if (!available) {
              if (id !== undefined) {
                conn.sendConn(
                  error(
                    id,
                    -32009,
                    'Managed memory is unavailable for this daemon workspace',
                    {
                      errorKind: 'managed_memory_unavailable',
                      httpStatus: 409,
                    },
                  ),
                );
              }
              return;
            }
            const task = this.workspaceRememberLane.enqueue({
              content: content.trim(),
              contextMode: rawContextMode,
              ...(rawScope ? { scope: rawScope } : {}),
              ...(conn.clientId ? { originatorClientId: conn.clientId } : {}),
              ...(assertGenerationOpen ? { assertGenerationOpen } : {}),
            });
            this.replyConn(conn, id, task);
          } catch (err) {
            const code = extractRememberErrorCode(err);
            if (id !== undefined) {
              conn.sendConn(
                error(id, -32099, publicErrorMessage(code, 'remember'), {
                  errorKind: code,
                  httpStatus: publicErrorStatus(code),
                }),
              );
            } else {
              debugLogger.warn(
                'workspace memory remember notification failed:',
                err,
              );
            }
          }
          return;
        }

        case `${QWEN_METHOD_NS}workspace/memory/remember/get`: {
          const taskId = params['taskId'];
          if (typeof taskId !== 'string' || taskId.length === 0) {
            if (id !== undefined) {
              conn.sendConn(error(id, RPC.INVALID_PARAMS, '`taskId` required'));
            }
            return;
          }
          const task = this.workspaceRememberLane.get(
            taskId,
            conn.clientId,
            'remember',
          );
          if (!task) {
            if (id !== undefined) {
              conn.sendConn(
                error(id, -32004, 'Workspace memory remember task not found', {
                  errorKind: 'remember_task_not_found',
                  httpStatus: 404,
                }),
              );
            }
            return;
          }
          this.replyConn(conn, id, task);
          return;
        }

        case `${QWEN_METHOD_NS}workspace/memory/forget`: {
          const query = params['query'];
          const trimmedQuery = typeof query === 'string' ? query.trim() : '';
          if (!trimmedQuery) {
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  '`query` must be a non-empty string',
                ),
              );
            }
            return;
          }
          if (
            Buffer.byteLength(trimmedQuery, 'utf8') > MAX_REMEMBER_CONTENT_BYTES
          ) {
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  `\`query\` exceeds the ${MAX_REMEMBER_CONTENT_BYTES}-byte limit`,
                ),
              );
            }
            return;
          }
          const rawScope = params['scope'];
          if (
            rawScope !== undefined &&
            rawScope !== 'project' &&
            rawScope !== 'user'
          ) {
            if (id !== undefined) {
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  '`scope` must be "project", "user", or omitted',
                ),
              );
            }
            return;
          }
          try {
            assertGenerationOpen?.();
            const task = this.workspaceRememberLane.enqueueForget({
              query: trimmedQuery,
              ...(rawScope ? { scope: rawScope } : {}),
              ...(conn.clientId ? { originatorClientId: conn.clientId } : {}),
              ...(assertGenerationOpen ? { assertGenerationOpen } : {}),
            });
            this.replyConn(conn, id, task);
          } catch (err) {
            const code = extractRememberErrorCode(err, 'forget_failed');
            if (id !== undefined) {
              conn.sendConn(
                error(id, -32099, publicErrorMessage(code, 'forget'), {
                  errorKind: code,
                  httpStatus: publicErrorStatus(code),
                }),
              );
            } else {
              debugLogger.warn(
                'workspace memory forget notification failed:',
                err,
              );
            }
          }
          return;
        }

        case `${QWEN_METHOD_NS}workspace/memory/forget/get`: {
          const taskId = params['taskId'];
          if (typeof taskId !== 'string' || taskId.length === 0) {
            if (id !== undefined) {
              conn.sendConn(error(id, RPC.INVALID_PARAMS, '`taskId` required'));
            }
            return;
          }
          const task = this.workspaceRememberLane.get(
            taskId,
            conn.clientId,
            'forget',
          );
          if (!task) {
            if (id !== undefined) {
              conn.sendConn(
                error(id, -32004, 'Workspace memory forget task not found', {
                  errorKind: 'forget_task_not_found',
                  httpStatus: 404,
                }),
              );
            }
            return;
          }
          this.replyConn(conn, id, task);
          return;
        }

        case `${QWEN_METHOD_NS}workspace/memory/dream`: {
          try {
            const available =
              await this.bridge.isWorkspaceMemoryRememberAvailable();
            assertGenerationOpen?.();
            if (!available) {
              if (id !== undefined) {
                conn.sendConn(
                  error(
                    id,
                    -32009,
                    'Managed memory is unavailable for this daemon workspace',
                    {
                      errorKind: 'managed_memory_unavailable',
                      httpStatus: 409,
                    },
                  ),
                );
              }
              return;
            }
            const task = this.workspaceRememberLane.enqueueDream({
              ...(conn.clientId ? { originatorClientId: conn.clientId } : {}),
              ...(assertGenerationOpen ? { assertGenerationOpen } : {}),
            });
            this.replyConn(conn, id, task);
          } catch (err) {
            const code = extractRememberErrorCode(err, 'dream_failed');
            if (id !== undefined) {
              conn.sendConn(
                error(id, -32099, publicErrorMessage(code, 'dream'), {
                  errorKind: code,
                  httpStatus: publicErrorStatus(code),
                }),
              );
            } else {
              debugLogger.warn(
                'workspace memory dream notification failed:',
                err,
              );
            }
          }
          return;
        }

        case `${QWEN_METHOD_NS}workspace/memory/dream/get`: {
          const taskId = params['taskId'];
          if (typeof taskId !== 'string' || taskId.length === 0) {
            if (id !== undefined) {
              conn.sendConn(error(id, RPC.INVALID_PARAMS, '`taskId` required'));
            }
            return;
          }
          const task = this.workspaceRememberLane.get(
            taskId,
            conn.clientId,
            'dream',
          );
          if (!task) {
            if (id !== undefined) {
              conn.sendConn(
                error(id, -32004, 'Workspace memory dream task not found', {
                  errorKind: 'dream_task_not_found',
                  httpStatus: 404,
                }),
              );
            }
            return;
          }
          this.replyConn(conn, id, task);
          return;
        }

        // 【補足】ここから `_qwen/file/*`（ワークスペース内ファイル操作）。共通パターン:
        //  1. fsFactory.forRequest() でリクエスト単位のファイルシステム（監査用に route/clientId を記録）を得る。
        //  2. fs.resolve(path, 'read'|'write') でワークスペース外へのパス脱出（パストラバーサル）等を検査して解決する。
        //     失敗は FsError として throw され、toRpcError() で INVALID_PARAMS + errorKind/hint になる。
        //  3. 読み取り系は件数/バイト数の上限を設け、超過分は truncated として切り詰める。
        //  4. 書き込み系（write/edit）は TRUSTED_WORKSPACE_METHODS に属し、書き込み後に世代ガードを確認する。
        case `${QWEN_METHOD_NS}file/read`: {
          const p = String(params['path'] ?? '');
          if (!p) {
            if (id !== undefined)
              conn.sendConn(error(id, RPC.INVALID_PARAMS, '`path` required'));
            return;
          }
          if (!this.fsFactory) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INTERNAL_ERROR, 'File system not configured'),
              );
            return;
          }
          const fs = this.fsFactory.forRequest({
            originatorClientId: conn.clientId,
            route: `ACP ${method}`,
          });
          const maxBytes = parseOptionalSafeIntegerInRange(
            params['maxBytes'],
            1,
            MAX_READ_BYTES,
          );
          if (maxBytes === null) {
            if (id !== undefined)
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  `\`maxBytes\` must be a positive integer in [1, ${MAX_READ_BYTES}]`,
                ),
              );
            return;
          }
          const line = parseOptionalSafeIntegerInRange(
            params['line'],
            1,
            Number.MAX_SAFE_INTEGER,
          );
          if (line === null) {
            if (id !== undefined)
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  '`line` must be a positive integer',
                ),
              );
            return;
          }
          const limit = parseOptionalSafeIntegerInRange(
            params['limit'],
            1,
            MAX_FILE_LINE_LIMIT,
          );
          if (limit === null) {
            if (id !== undefined)
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  `\`limit\` must be a positive integer in [1, ${MAX_FILE_LINE_LIMIT}]`,
                ),
              );
            return;
          }
          const rawCursor = params['cursor'];
          if (
            rawCursor !== undefined &&
            (typeof rawCursor !== 'string' ||
              rawCursor.length === 0 ||
              rawCursor.length > MAX_TEXT_CURSOR_CHARS)
          ) {
            if (id !== undefined)
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  `\`cursor\` must be a non-empty string of at most ${MAX_TEXT_CURSOR_CHARS} characters`,
                ),
              );
            return;
          }
          const cursor = rawCursor as string | undefined;
          const resolved = await fs.resolve(p, 'read');
          const out = await fs.readText(resolved, {
            maxBytes,
            line,
            limit,
            cursor,
          });
          this.replyConn(conn, id, {
            path: p,
            content: out.content,
            ...out.meta,
          } as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}file/read_bytes`: {
          if (!this.fsFactory) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INTERNAL_ERROR, 'File system not configured'),
              );
            return;
          }
          const p = String(params['path'] ?? '');
          if (!p) {
            if (id !== undefined)
              conn.sendConn(error(id, RPC.INVALID_PARAMS, '`path` required'));
            return;
          }
          const fs = this.fsFactory.forRequest({
            originatorClientId: conn.clientId,
            route: `ACP ${method}`,
          });
          const offset = parseOptionalSafeIntegerInRange(
            params['offset'],
            0,
            Number.MAX_SAFE_INTEGER,
          );
          if (offset === null) {
            if (id !== undefined)
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  '`offset` must be a non-negative safe integer',
                ),
              );
            return;
          }
          const maxBytes = parseOptionalSafeIntegerInRange(
            params['maxBytes'],
            1,
            MAX_READ_BYTES,
          );
          if (maxBytes === null) {
            if (id !== undefined)
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  `\`maxBytes\` must be a positive integer in [1, ${MAX_READ_BYTES}]`,
                ),
              );
            return;
          }
          const resolved = await fs.resolve(p, 'read');
          const buf = await fs.readBytesWindow(resolved, { offset, maxBytes });
          this.replyConn(conn, id, { path: p, ...buf } as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}file/stat`: {
          if (!this.fsFactory) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INTERNAL_ERROR, 'File system not configured'),
              );
            return;
          }
          const p = String(params['path'] ?? '');
          if (!p) {
            if (id !== undefined)
              conn.sendConn(error(id, RPC.INVALID_PARAMS, '`path` required'));
            return;
          }
          const fs = this.fsFactory.forRequest({
            originatorClientId: conn.clientId,
            route: `ACP ${method}`,
          });
          const resolved = await fs.resolve(p, 'read');
          const result = await fs.stat(resolved);
          this.replyConn(conn, id, { path: p, ...result } as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}file/list`: {
          if (!this.fsFactory) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INTERNAL_ERROR, 'File system not configured'),
              );
            return;
          }
          const p = String(params['path'] ?? '');
          if (!p) {
            if (id !== undefined)
              conn.sendConn(error(id, RPC.INVALID_PARAMS, '`path` required'));
            return;
          }
          const fs = this.fsFactory.forRequest({
            originatorClientId: conn.clientId,
            route: `ACP ${method}`,
          });
          const resolved = await fs.resolve(p, 'read');
          const MAX_LIST = 2000;
          // 【補足】上限 + 1 件を要求し、1 件多く返ってきたら「まだある（truncated）」と判定する定番テクニック。
          const entries = await fs.list(resolved, { maxEntries: MAX_LIST + 1 });
          const truncated = entries.length > MAX_LIST;
          this.replyConn(conn, id, {
            path: p,
            entries: truncated ? entries.slice(0, MAX_LIST) : entries,
            truncated,
          } as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}file/glob`: {
          const pattern = String(params['pattern'] ?? '');
          if (!pattern) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, '`pattern` required'),
              );
            return;
          }
          if (!this.fsFactory) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INTERNAL_ERROR, 'File system not configured'),
              );
            return;
          }
          const fs = this.fsFactory.forRequest({
            originatorClientId: conn.clientId,
            route: `ACP ${method}`,
          });
          const maxResults = parseOptionalPositiveInteger(
            params['maxResults'],
            DEFAULT_FILE_GLOB_MAX_RESULTS,
            MAX_FILE_GLOB_MAX_RESULTS,
          );
          if (maxResults === null) {
            if (id !== undefined)
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  '`maxResults` must be an integer between 1 and 50000',
                ),
              );
            return;
          }
          const matches = await fs.glob(pattern, {
            maxResults: maxResults + 1,
          });
          const truncated =
            matches.truncated === true || matches.length > maxResults;
          this.replyConn(conn, id, {
            pattern,
            matches: truncated ? matches.slice(0, maxResults) : matches,
            truncated,
          } as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}file/write`: {
          const p = String(params['path'] ?? '');
          if (!p) {
            if (id !== undefined)
              conn.sendConn(error(id, RPC.INVALID_PARAMS, '`path` required'));
            return;
          }
          if (typeof params['content'] !== 'string') {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, '`content` must be string'),
              );
            return;
          }
          if (!this.fsFactory) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INTERNAL_ERROR, 'File system not configured'),
              );
            return;
          }
          const fs = this.fsFactory.forRequest({
            originatorClientId: conn.clientId,
            route: `ACP ${method}`,
          });
          const resolved = await fs.resolve(p, 'write');
          if (
            Buffer.byteLength(params['content'] as string, 'utf8') >
            10 * 1024 * 1024
          ) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, 'content exceeds 10MB limit'),
              );
            return;
          }
          await fs.writeTextOverwrite(resolved, params['content'] as string);
          assertGenerationOpen?.();
          this.replyConn(conn, id, { ok: true, path: p });
          return;
        }

        case `${QWEN_METHOD_NS}file/edit`: {
          const p = String(params['path'] ?? '');
          if (!p) {
            if (id !== undefined)
              conn.sendConn(error(id, RPC.INVALID_PARAMS, '`path` required'));
            return;
          }
          if (
            typeof params['oldText'] !== 'string' ||
            typeof params['newText'] !== 'string'
          ) {
            if (id !== undefined)
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  '`oldText` and `newText` must be strings',
                ),
              );
            return;
          }
          if (!this.fsFactory) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INTERNAL_ERROR, 'File system not configured'),
              );
            return;
          }
          const fs = this.fsFactory.forRequest({
            originatorClientId: conn.clientId,
            route: `ACP ${method}`,
          });
          const resolved = await fs.resolve(p, 'write');
          const result = await fs.edit(
            resolved,
            params['oldText'] as string,
            params['newText'] as string,
          );
          assertGenerationOpen?.();
          this.replyConn(conn, id, { ok: true, path: p, ...result } as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}workspace/auth/status`: {
          if (!this.deviceFlowRegistry) {
            this.replyConn(conn, id, { pendingDeviceFlows: [] });
            return;
          }
          const pending = this.deviceFlowRegistry.listPending();
          const projected = pending.map((v) => ({
            deviceFlowId: v.deviceFlowId,
            providerId: v.providerId,
            expiresAt: v.expiresAt,
          }));
          this.replyConn(conn, id, { pendingDeviceFlows: projected });
          return;
        }

        // 【補足】OAuth デバイスフロー（ブラウザで表示コードを入力して認証する方式）の開始/状態取得/取り消し。
        // ユーザーコードや検証 URL などの機微な情報は、フローを開始した本人（initiatorClientId が一致する接続）にだけ
        // 返し、それ以外の接続には id・プロバイダー・状態・期限だけに絞った「gated」ビューを返す。
        // 取り消しも開始者本人に限る。
        case `${QWEN_METHOD_NS}workspace/auth/device_flow/start`: {
          if (!this.deviceFlowRegistry) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INTERNAL_ERROR, 'Device flow not configured'),
              );
            return;
          }
          const providerId = String(params['providerId'] ?? '');
          if (!providerId) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, '`providerId` required'),
              );
            return;
          }
          const startResult = await this.deviceFlowRegistry.start({
            providerId:
              providerId as import('../auth/device-flow.js').DeviceFlowProviderId,
            initiatorClientId: conn.clientId,
          });
          const { view, attached } = startResult;
          const gated =
            view.initiatorClientId === conn.clientId
              ? view
              : {
                  deviceFlowId: view.deviceFlowId,
                  providerId: view.providerId,
                  status: view.status,
                  expiresAt: view.expiresAt,
                };
          this.replyConn(conn, id, { view: gated, attached } as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}workspace/auth/device_flow/get`: {
          if (!this.deviceFlowRegistry) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INTERNAL_ERROR, 'Device flow not configured'),
              );
            return;
          }
          const flowId = String(params['id'] ?? '');
          if (!flowId) {
            if (id !== undefined)
              conn.sendConn(error(id, RPC.INVALID_PARAMS, '`id` required'));
            return;
          }
          const view = this.deviceFlowRegistry.get(flowId);
          if (!view) {
            if (id !== undefined)
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  `Device flow "${flowId}" not found`,
                ),
              );
            return;
          }
          const gated =
            view.initiatorClientId === conn.clientId
              ? view
              : {
                  deviceFlowId: view.deviceFlowId,
                  providerId: view.providerId,
                  status: view.status,
                  expiresAt: view.expiresAt,
                };
          this.replyConn(conn, id, gated as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}workspace/auth/device_flow/cancel`: {
          if (!this.deviceFlowRegistry) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INTERNAL_ERROR, 'Device flow not configured'),
              );
            return;
          }
          const flowId = String(params['id'] ?? '');
          if (!flowId) {
            if (id !== undefined)
              conn.sendConn(error(id, RPC.INVALID_PARAMS, '`id` required'));
            return;
          }
          const flowView = this.deviceFlowRegistry.get(flowId);
          if (
            flowView &&
            flowView.initiatorClientId &&
            flowView.initiatorClientId !== conn.clientId
          ) {
            if (id !== undefined)
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  'Only the flow initiator can cancel',
                ),
              );
            return;
          }
          const cancelResult = this.deviceFlowRegistry.cancel(
            flowId,
            conn.clientId,
          );
          if (!cancelResult) {
            if (id !== undefined)
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  `Device flow "${flowId}" not found`,
                ),
              );
            return;
          }
          this.replyConn(conn, id, {
            ok: true,
            alreadyTerminal: cancelResult.alreadyTerminal,
          });
          return;
        }

        case `${QWEN_METHOD_NS}workspace/tools`: {
          const result = await this.bridge.getWorkspaceToolsStatus();
          assertGenerationOpen?.();
          this.replyConn(conn, id, result as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}workspace/mcp/tools`: {
          const serverName = String(params['serverName'] ?? '');
          if (!serverName) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, '`serverName` required'),
              );
            return;
          }
          const result =
            await this.bridge.getWorkspaceMcpToolsStatus(serverName);
          assertGenerationOpen?.();
          this.replyConn(conn, id, result as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}workspace/mcp/resources`: {
          const serverName = String(params['serverName'] ?? '');
          if (!serverName) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, '`serverName` required'),
              );
            return;
          }
          const result =
            await this.bridge.getWorkspaceMcpResourcesStatus(serverName);
          assertGenerationOpen?.();
          this.replyConn(conn, id, result as unknown);
          return;
        }

        // 【補足】ランタイムでの MCP（Model Context Protocol）サーバー追加/削除。設定ファイルではなく、
        // 稼働中のワークスペースランタイムに対して動的に登録・解除する【推測】。
        case `${QWEN_METHOD_NS}workspace/mcp/servers/add`: {
          const name = String(params['name'] ?? '');
          if (!name || name.length > MAX_NAME_LENGTH) {
            if (id !== undefined)
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  `\`name\` required, max ${MAX_NAME_LENGTH} chars`,
                ),
              );
            return;
          }
          const config = params['config'];
          if (!config || typeof config !== 'object' || Array.isArray(config)) {
            if (id !== undefined)
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  '`config` required, must be object',
                ),
              );
            return;
          }
          const result = await this.bridge.addRuntimeMcpServer(
            name,
            config as Record<string, unknown>,
            conn.clientId,
          );
          assertGenerationOpen?.();
          this.replyConn(conn, id, result as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}workspace/mcp/servers/remove`: {
          const name = String(params['name'] ?? '');
          if (!name || name.length > MAX_NAME_LENGTH) {
            if (id !== undefined)
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  `\`name\` required, max ${MAX_NAME_LENGTH} chars`,
                ),
              );
            return;
          }
          const result = await this.bridge.removeRuntimeMcpServer(
            name,
            conn.clientId,
          );
          assertGenerationOpen?.();
          this.replyConn(conn, id, result as unknown);
          return;
        }

        // 【補足】セッションの一括 delete / archive / unarchive。所有権は不要（ワークスペース単位の管理操作）だが、
        // TRUSTED_WORKSPACE_METHODS に含まれ信頼済みワークスペースでのみ可能。処理本体は server/session-archive.ts に
        // 委譲し、runWithSessionListInvalidation() で成否にかかわらず一覧キャッシュを無効化する。
        case `${QWEN_METHOD_NS}sessions/delete`: {
          const ids = this.parseSessionIds(params);
          if (this.rejectActiveLiveSessionMutation(conn, id, ids)) return;
          const svc = new SessionService(this.boundWorkspace, {
            onWarning: logSessionArchiveWarning,
            worktreeRoot: this.getWorktreeRootSetting(),
          });
          const result = await this.runWithSessionListInvalidation(
            ['active', 'archived'],
            () =>
              deleteDaemonSessions({
                sessionIds: ids,
                service: svc,
                bridge: this.bridge,
                coordinator: this.archiveCoordinator,
                assertCanMutate: assertGenerationOpen,
                runtimeWorkspaceCwd: this.boundWorkspace,
                onError: ({ phase, sessionId, error }) => {
                  const safeSessionId = logSafe(sessionId.slice(0, 8));
                  const safeMessage = logSafe(error);
                  writeStderrLine(
                    `qwen serve: /acp sessions/delete ${phase}Session(${safeSessionId}) failed: ${safeMessage}`,
                  );
                },
              }),
          );
          assertGenerationOpen?.();
          this.replyConn(conn, id, result as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}sessions/archive`: {
          const ids = this.parseSessionIds(params);
          const resolveConflicts = this.parseResolveConflicts(params);
          const requireIdle = this.parseRequireIdle(params);
          if (this.rejectActiveLiveSessionMutation(conn, id, ids)) return;
          const svc = new SessionService(this.boundWorkspace, {
            onWarning: logSessionArchiveWarning,
            worktreeRoot: this.getWorktreeRootSetting(),
          });
          const result = await this.runWithSessionListInvalidation(
            ['active', 'archived'],
            () =>
              archiveDaemonSessions({
                sessionIds: ids,
                service: svc,
                bridge: this.bridge,
                coordinator: this.archiveCoordinator,
                resolveConflicts,
                requireIdle,
                assertCanMutate: assertGenerationOpen,
              }),
          );
          assertGenerationOpen?.();
          this.replyConn(conn, id, {
            archived: result.archived,
            alreadyArchived: result.alreadyArchived,
            resolvedConflicts: result.resolvedConflicts,
            notFound: result.notFound,
            errors: this.serializeSessionErrors(result.errors),
          } as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}sessions/unarchive`: {
          const ids = this.parseSessionIds(params);
          const resolveConflicts = this.parseResolveConflicts(params);
          const svc = new SessionService(this.boundWorkspace, {
            onWarning: logSessionArchiveWarning,
            worktreeRoot: this.getWorktreeRootSetting(),
          });
          const result = await this.runWithSessionListInvalidation(
            ['active', 'archived'],
            () =>
              unarchiveDaemonSessions({
                sessionIds: ids,
                service: svc,
                coordinator: this.archiveCoordinator,
                resolveConflicts,
                assertCanMutate: assertGenerationOpen,
              }),
          );
          assertGenerationOpen?.();
          this.replyConn(conn, id, {
            unarchived: result.unarchived,
            alreadyActive: result.alreadyActive,
            resolvedConflicts: result.resolvedConflicts,
            notFound: result.notFound,
            errors: this.serializeSessionErrors(result.errors),
          } as unknown);
          return;
        }

        // 【補足】ここから `_qwen/workspace/agents/*`: サブエージェント定義（名前・説明・システムプロンプト・ツール・モデル）の
        // CRUD。scope の workspace は SubagentLevel 'project'、global は 'user' に対応する。組み込みエージェント名の上書きや
        // 既存名との衝突は拒否し、更新時は各フィールドのサイズ上限（256KB / ツール 256 件）を検証する。
        // 変更後は agent_changed イベントをワークスペースに配信する。
        case `${QWEN_METHOD_NS}workspace/agents/list`: {
          const agents = await this.agentManager.listSubagents({ force: true });
          assertGenerationOpen?.();
          this.replyConn(conn, id, {
            v: 1,
            workspaceCwd: this.boundWorkspace,
            agents: agents.map(agentToSummary),
          });
          return;
        }

        case `${QWEN_METHOD_NS}workspace/agents/get`: {
          const agentType = String(params['agentType'] ?? '');
          if (!agentType) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, '`agentType` required'),
              );
            return;
          }
          const config = await this.agentManager.loadSubagent(agentType);
          assertGenerationOpen?.();
          if (!config) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, `Agent "${agentType}" not found`),
              );
            return;
          }
          this.replyConn(conn, id, agentToDetail(config) as unknown);
          return;
        }

        case `${QWEN_METHOD_NS}workspace/agents/create`: {
          if ('executionBackend' in params) {
            throw new AcpParamError(
              'Daemon agents do not support executionBackend.',
            );
          }
          const scope = params['scope'];
          if (scope !== 'workspace' && scope !== 'global') {
            if (id !== undefined)
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  '`scope` must be "workspace" or "global"',
                ),
              );
            return;
          }
          const name = params['name'];
          if (typeof name !== 'string' || !name.trim()) {
            if (id !== undefined)
              conn.sendConn(error(id, RPC.INVALID_PARAMS, '`name` required'));
            return;
          }
          const level: SubagentLevel =
            scope === 'workspace' ? 'project' : 'user';
          if (BuiltinAgentRegistry.isBuiltinAgent(name)) {
            if (id !== undefined)
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  `Cannot shadow built-in agent "${name}"`,
                ),
              );
            return;
          }
          const collision = await this.agentManager.loadSubagent(name, level);
          if (collision) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, `Agent "${name}" already exists`),
              );
            return;
          }
          assertGenerationOpen?.();
          await this.agentManager.createSubagent(
            {
              name,
              level,
              description:
                typeof params['description'] === 'string'
                  ? params['description']
                  : '',
              systemPrompt:
                typeof params['systemPrompt'] === 'string'
                  ? params['systemPrompt']
                  : '',
              tools: Array.isArray(params['tools'])
                ? (params['tools'] as string[])
                : undefined,
              model:
                typeof params['model'] === 'string'
                  ? params['model']
                  : undefined,
            },
            { level, assertCanCommit: assertGenerationOpen },
          );
          assertGenerationOpen?.();
          const created = await this.agentManager.loadSubagent(name, level);
          assertGenerationOpen?.();
          this.replyConn(conn, id, {
            ok: true,
            agent: created ? agentToDetail(created) : null,
          } as unknown);
          try {
            this.bridge.publishWorkspaceEvent({
              type: 'agent_changed',
              data: { change: 'created', name, level },
              originatorClientId: conn.clientId,
            });
          } catch {
            /* best-effort */
            // ベストエフォート: イベント配信に失敗しても、本体の処理結果（既に応答済み）には影響させない。
          }
          return;
        }

        case `${QWEN_METHOD_NS}workspace/agents/update`: {
          if ('executionBackend' in params) {
            throw new AcpParamError(
              'Daemon agents do not support executionBackend.',
            );
          }
          const agentType = String(params['agentType'] ?? '');
          if (!agentType) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, '`agentType` required'),
              );
            return;
          }
          const existing = await this.agentManager.loadSubagent(agentType);
          if (!existing) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, `Agent "${agentType}" not found`),
              );
            return;
          }
          const MAX_FIELD_BYTES = 256 * 1024;
          const updates: Record<string, unknown> = {};
          if (typeof params['description'] === 'string') {
            if (
              Buffer.byteLength(params['description'], 'utf8') > MAX_FIELD_BYTES
            ) {
              if (id !== undefined)
                conn.sendConn(
                  error(
                    id,
                    RPC.INVALID_PARAMS,
                    '`description` exceeds 256KB limit',
                  ),
                );
              return;
            }
            updates['description'] = params['description'];
          }
          if (typeof params['systemPrompt'] === 'string') {
            if (
              Buffer.byteLength(params['systemPrompt'], 'utf8') >
              MAX_FIELD_BYTES
            ) {
              if (id !== undefined)
                conn.sendConn(
                  error(
                    id,
                    RPC.INVALID_PARAMS,
                    '`systemPrompt` exceeds 256KB limit',
                  ),
                );
              return;
            }
            updates['systemPrompt'] = params['systemPrompt'];
          }
          if (Array.isArray(params['tools'])) {
            if (params['tools'].length > 256) {
              if (id !== undefined)
                conn.sendConn(
                  error(
                    id,
                    RPC.INVALID_PARAMS,
                    '`tools` exceeds 256-entry limit',
                  ),
                );
              return;
            }
            if (
              !params['tools'].every(
                (t: unknown) =>
                  typeof t === 'string' && (t as string).length <= 256,
              )
            ) {
              if (id !== undefined)
                conn.sendConn(
                  error(
                    id,
                    RPC.INVALID_PARAMS,
                    '`tools` elements must be strings ≤256 chars',
                  ),
                );
              return;
            }
            updates['tools'] = params['tools'];
          }
          if (typeof params['model'] === 'string')
            updates['model'] = params['model'];
          if (Object.keys(updates).length === 0) {
            if (id !== undefined)
              conn.sendConn(
                error(
                  id,
                  RPC.INVALID_PARAMS,
                  'at least one updatable field required',
                ),
              );
            return;
          }
          assertGenerationOpen?.();
          await this.agentManager.updateSubagent(
            agentType,
            updates,
            existing.level,
            { assertCanCommit: assertGenerationOpen },
          );
          assertGenerationOpen?.();
          const updated = await this.agentManager.loadSubagent(
            agentType,
            existing.level,
          );
          assertGenerationOpen?.();
          this.replyConn(conn, id, {
            ok: true,
            agent: updated ? agentToDetail(updated) : null,
          } as unknown);
          try {
            this.bridge.publishWorkspaceEvent({
              type: 'agent_changed',
              data: {
                change: 'updated',
                name: agentType,
                level: existing.level,
              },
              originatorClientId: conn.clientId,
            });
          } catch {
            /* best-effort */
            // ベストエフォート: イベント配信に失敗しても、本体の処理結果（既に応答済み）には影響させない。
          }
          return;
        }

        case `${QWEN_METHOD_NS}workspace/agents/delete`: {
          const agentType = String(params['agentType'] ?? '');
          if (!agentType) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, '`agentType` required'),
              );
            return;
          }
          const scope =
            typeof params['scope'] === 'string' ? params['scope'] : undefined;
          const level: SubagentLevel | undefined =
            scope === 'workspace'
              ? 'project'
              : scope === 'global'
                ? 'user'
                : undefined;
          const existing = await this.agentManager.loadSubagent(
            agentType,
            level,
          );
          if (!existing) {
            if (id !== undefined)
              conn.sendConn(
                error(id, RPC.INVALID_PARAMS, `Agent "${agentType}" not found`),
              );
            return;
          }
          assertGenerationOpen?.();
          await this.agentManager.deleteSubagent(
            agentType,
            existing.level,
            undefined,
            { assertCanCommit: assertGenerationOpen },
          );
          assertGenerationOpen?.();
          this.replyConn(conn, id, { ok: true });
          try {
            this.bridge.publishWorkspaceEvent({
              type: 'agent_changed',
              data: {
                change: 'deleted',
                name: agentType,
                level: existing.level,
              },
              originatorClientId: conn.clientId,
            });
          } catch {
            /* best-effort */
            // ベストエフォート: イベント配信に失敗しても、本体の処理結果（既に応答済み）には影響させない。
          }
          return;
        }

        default:
          if (id !== undefined) {
            conn.sendConn(
              error(id, RPC.METHOD_NOT_FOUND, `Unknown method: ${method}`),
            );
          }
          return;
      }
    } catch (err) {
      // Full detail to stderr for the operator; a coded, client-safe shape
      // on the wire (raw bridge messages may carry internal paths/details).
      // 運用者向けには詳細をすべて stderr に出し、通信路にはコード化されたクライアント安全な形で返す
      // （ブリッジの生メッセージには内部パスや詳細が含まれ得るため）。
      writeStderrLine(
        `qwen serve: /acp dispatch error (${logSafe(method)}): ${logSafe(errMsg(err))}`,
      );
      if (id !== undefined) {
        const { code, message, data } = toRpcError(err);
        const frame = error(id, code, message, data);
        // Route the error the SAME way as the method's success path. Inferring
        // from `params.sessionId` would misroute conn-scoped method failures
        // (session/load|resume|close|…) to a session stream that doesn't exist
        // yet — the client waiting on the connection stream never sees them.
        // エラーはそのメソッドの成功時と「同じ経路」で返す。`params.sessionId` から推測すると、接続スコープの
        // メソッド（session/load|resume|close|…）の失敗を、まだ存在しないセッションストリームへ誤配送してしまい、
        // 接続ストリームで待っているクライアントには届かない。
        const sessionId =
          typeof params['sessionId'] === 'string'
            ? (params['sessionId'] as string)
            : undefined;
        if (sessionId && !CONN_ROUTED_METHODS.has(method)) {
          this.replySession(conn, sessionId, id, undefined, frame);
        } else {
          conn.sendConn(frame);
        }
      }
    }
  }

  /**
   * Current epoch token of the session's event bus, or `undefined` when
   * the session is unknown (torn down between ownership check and header
   * write). The `/acp` GET route advertises it as `X-Qwen-Event-Epoch`
   * BEFORE `stream.open()` flushes headers (DAEMON-001).
   *
   * 日本語
   * セッションのイベントバスの現在のエポック（epoch）トークンを返す。セッションが不明な場合（所有権チェックから
   * ヘッダー書き込みまでの間に破棄された場合）は `undefined`。`/acp` の GET ルートは、`stream.open()` がヘッダーを
   * 送出する前に、これを `X-Qwen-Event-Epoch` として通知する（DAEMON-001）。
   * 【補足】エポックはイベント ID 系列の「世代」。再接続時にエポックが変わっていれば、Last-Event-ID による
   * 差分リプレイは成立しないので、クライアントは状態を再同期する必要がある。
   */
  getSessionEventEpoch(sessionId: string): string | undefined {
    try {
      return this.bridge.getSessionEventEpoch(sessionId);
    } catch {
      return undefined;
    }
  }

  /**
   * Bind a session-scoped SSE stream to the bridge's event stream,
   * translating each `BridgeEvent` into a JSON-RPC frame (design §4.2).
   *
   * 日本語
   * セッションスコープの SSE ストリームをブリッジのイベントストリームに結び付け、各 `BridgeEvent` を
   * JSON-RPC フレームに変換して流す（設計 §4.2）。
   * 【補足】呼び出し元は index.ts の GET /acp（セッションストリームを開くルート）。処理の流れ:
   *  1. 初回リプレイ待ち（session/load 直後）なら、ブリッジのリプレイスナップショット（履歴）を先に送る。
   *  2. bridge.subscribeEvents() を `for await` で購読（lastEventId 以降のリング内イベントを再送してからライブへ）。
   *  3. 各イベントを translateEvent() で JSON-RPC フレームに変換して送信し、遅延中の応答（deferred reply）を
   *     配送済み ID に追いついた分だけ解放する。
   *  4. 終了・エラー時は残った遅延応答を条件付きで吐き出し（flush）、エラー時は stream_error を送って再 throw する。
   * signal（AbortSignal）が abort されるとストリームの切り離し（detach）を意味する。
   */
  async pumpSessionEvents(
    conn: AcpConnection,
    sessionId: string,
    signal: AbortSignal,
    lastEventId?: number,
    epoch?: string,
  ): Promise<void> {
    try {
      // On resume, `attachSessionStream` defers id-less buffered replies (e.g. a
      // `session/prompt` result produced during the detach gap) so they land
      // AFTER the content chunks that preceded them. Each deferred reply carries
      // a WATERMARK (`anchorId` = the bus head id when it was produced); release
      // it only once the pump has DELIVERED through that id. We track the highest
      // delivered id and, after each content frame, release replies the pump has
      // now caught up to (`releaseDeferredSessionReplies`).
      //
      // `replay_complete` is the boundary for the REPLAY range only: it releases
      // replies anchored within the replayed frames and stops gating new replies
      // on the replay window. Replies anchored ABOVE the replay range (the turn
      // was still running at reconnect, so the tail arrives as LIVE events after
      // `replay_complete`) keep deferring until the per-event release below
      // delivers their content — a result produced during a slow replay must not
      // jump ahead of that tail (§1.8 W1, MsyIt).
      //
      // NOT released on `state_resync_required`: the EventBus emits that frame
      // FIRST, before the replay frames (both the `epoch_reset` and
      // `ring_evicted` paths fall through to the replay loop + `replay_complete`).
      // It is id-less, so the per-event release skips it anyway.
      //
      // 日本語
      // 再開（resume）時、`attachSessionStream` は id を持たないバッファ済みの応答（例: 切断中に生成された
      // `session/prompt` の結果）を遅延させ、それより前に出たコンテンツのチャンクの「後」に届くようにする。
      // 遅延された各応答はウォーターマーク（`anchorId` = 生成時点のバス先頭 ID）を持ち、ポンプがその ID まで
      // 配送し終えてから初めて解放する。配送済みの最大 ID を追跡し、コンテンツフレームを送るたびに、ポンプが
      // 追いついた分の応答を解放する（`releaseDeferredSessionReplies`）。
      //
      // `replay_complete` はリプレイ範囲だけの境界である: リプレイしたフレーム内にアンカーを持つ応答を解放し、
      // 以降の新しい応答をリプレイ窓で止めるのをやめる。リプレイ範囲より「上」にアンカーを持つ応答（再接続時点で
      // ターンがまだ実行中で、末尾が `replay_complete` の後にライブイベントとして届く場合）は、下のイベントごとの
      // 解放処理がそのコンテンツを配送するまで遅延し続ける。遅いリプレイ中に生成された結果が、その末尾より先に
      // 飛び出してはならない（§1.8 W1, MsyIt）。
      //
      // `state_resync_required` では解放しない: EventBus はこのフレームをリプレイフレームより「先に」出す
      // （`epoch_reset` と `ring_evicted` のどちらの経路も、リプレイのループと `replay_complete` に進む）。
      // このフレームは id を持たないので、いずれにせよイベントごとの解放処理はこれを飛ばす。
      let lastDeliveredId = lastEventId ?? 0;
      // A `state_resync_required` means the ring evicted frames (overflow /
      // epoch reset), so an anchor event a deferred reply is waiting on may
      // never be delivered. Track it so `endReplayDeferral` can release ALL
      // deferred replies (anchor guarantee void) instead of stranding them
      // behind an unreachable watermark — the cascading-freeze fix.
      // `state_resync_required` は、リングバッファがフレームを追い出した（あふれ/エポックのリセット）ことを意味するので、
      // 遅延応答が待っているアンカーイベントは二度と配送されないかもしれない。これを記録しておき、`endReplayDeferral` が
      // 到達不能なウォーターマークの後ろに応答を取り残すのではなく、遅延中の応答を「すべて」解放できるようにする
      // （アンカーの保証は無効になる）。連鎖的なフリーズ（cascading-freeze）への修正。
      let sawEviction = false;
      let subscribeFromEventId = lastEventId;
      if (conn.hasInitialReplayPending(sessionId)) {
        const snapshot = this.bridge.getSessionReplaySnapshot(sessionId);
        if (snapshot) {
          if (snapshot.degraded) {
            // Compaction failed at least once for this session, so the
            // snapshot may lag behind live events. Same operator breadcrumb
            // the REST surface gets via the bus-level log (DAEMON-008).
            // このセッションでコンパクション（圧縮）が少なくとも 1 回失敗しているので、スナップショットがライブイベントより
            // 遅れている可能性がある。REST 側がバスレベルのログで得るのと同じ、運用者向けの手がかりを残す（DAEMON-008）。
            writeStderrLine(
              `qwen serve: /acp initial replay used a DEGRADED snapshot (compaction failure) session=${logSafe(sessionId)}; replay may be incomplete`,
            );
          }
          // 【補足】スナップショット = 圧縮済みのターン（compactedTurns）+ 圧縮前の生ジャーナル（liveJournal）。
          // 既に配送済みの ID 以下は飛ばし、送るたびに遅延応答の解放を試みる。最後に購読開始位置を
          // スナップショットの最終 ID に進め、ライブ購読でイベントを重複送信しないようにする。
          const snapshotEvents = [
            ...snapshot.compactedTurns,
            ...snapshot.liveJournal,
          ];
          for (const event of snapshotEvents) {
            if (signal.aborted) return;
            if (typeof event.id === 'number' && event.id <= lastDeliveredId) {
              continue;
            }
            conn.touch();
            this.translateEvent(conn, sessionId, event);
            if (typeof event.id === 'number') {
              lastDeliveredId = event.id;
              conn.releaseDeferredSessionReplies(sessionId, event.id);
            }
          }
          if (signal.aborted) return;
          lastDeliveredId = Math.max(lastDeliveredId, snapshot.lastEventId);
          subscribeFromEventId = Math.max(
            subscribeFromEventId ?? 0,
            snapshot.lastEventId,
          );
        } else {
          writeStderrLine(
            `qwen serve: /acp initial replay skipped (no snapshot) session=${logSafe(sessionId)}`,
          );
          conn.markInitialReplayComplete(sessionId);
          conn.endReplayDeferral(sessionId, lastDeliveredId, false);
        }
      }

      // `lastEventId` (from the `Last-Event-ID` reconnect header) drives the
      // EventBus ring replay: events with `id > lastEventId` still buffered
      // are replayed before live events flow, recovering content frames lost
      // in a mid-turn proxy gap (§1.8). `undefined` ⇒ live-only, as before.
      // For initial response-mode load replay, snapshot frames are emitted
      // above and EventBus subscribes from the snapshot high-water mark, so
      // events published between snapshot read and subscribe are still replayed.
      // `lastEventId`（再接続時の `Last-Event-ID` ヘッダー由来）が EventBus のリングリプレイを駆動する: まだバッファに残って
      // いる `id > lastEventId` のイベントを、ライブイベントが流れる前に再送し、ターン途中のプロキシ断で失われた
      // コンテンツフレームを回復する（§1.8）。`undefined` ならこれまでどおりライブのみ。
      // 初回のレスポンスモードの load リプレイでは、スナップショットのフレームを上で送ってあり、EventBus はスナップショットの
      // 最高到達点（high-water mark）から購読するので、スナップショット読み取りから購読までの間に発行されたイベントも
      // 取りこぼさずリプレイされる。
      const iterable = this.bridge.subscribeEvents(sessionId, {
        signal,
        ...(subscribeFromEventId !== undefined
          ? { lastEventId: subscribeFromEventId }
          : {}),
        ...(epoch !== undefined ? { epoch } : {}),
      });
      // 【補足】`for await ... of` は非同期イテラブル（AsyncIterable）を 1 件ずつ await しながら回す構文。
      // Java の BlockingQueue を take() し続けるループに近いが、スレッドをブロックせずイベントループに制御を返す。
      for await (const event of iterable) {
        if (signal.aborted) break;
        // Count event delivery as connection activity so a long, quiet prompt
        // (no inbound HTTP) isn't reaped by the idle-TTL sweep.
        // イベントの配送も接続のアクティビティとして数え、長く静かなプロンプト（受信 HTTP が無い）が
        // アイドル TTL の掃除処理で回収されないようにする。
        conn.touch();
        this.translateEvent(conn, sessionId, event);
        if (event.type === 'state_resync_required') sawEviction = true;
        if (typeof event.id === 'number') {
          lastDeliveredId = event.id;
          conn.releaseDeferredSessionReplies(sessionId, event.id);
        }
        if (event.type === 'replay_complete') {
          conn.endReplayDeferral(sessionId, lastDeliveredId, sawEviction);
          conn.markInitialReplayComplete(sessionId);
          // Operator breadcrumb for "did resume recover the gap?": one line per
          // resumed stream stating the cursor it resumed from, how far delivery
          // reached, the bus-reported replayed count, and whether the ring had
          // evicted frames (a gap the replay could not fully backfill).
          // 「再開で欠落を回復できたか？」を判断するための運用者向けの手がかり: 再開したストリームごとに 1 行、
          // 再開元のカーソル、どこまで配送したか、バスが報告したリプレイ件数、リングがフレームを追い出していたか
          // （リプレイで完全には埋められなかった欠落）を出力する。
          const replayedCount = (event.data as { replayedCount?: number })
            ?.replayedCount;
          writeStderrLine(
            `qwen serve: /acp replay complete (${logSafe(sessionId)}) ` +
              `from=${lastEventId ?? 'none'} delivered_through=${lastDeliveredId} ` +
              `count=${replayedCount ?? 'n/a'} evicted=${sawEviction}`,
          );
        }
      }
      // Safety: a live-only subscription (no cursor → no replay boundary) or a
      // clean end without a boundary frame still releases anything STILL deferred
      // (its anchored content will never arrive now) — but NOT if this pump was
      // aborted. An abort means the stream was detached/reclaimed; flushing here
      // could drain the deferred reply onto a RECLAIMING stream ahead of its own
      // replay (reintroducing the very out-of-order delivery the deferral
      // prevents). The reclaiming pump owns the buffer then and will release
      // after its replay boundary. On an iterator error mid-replay the catch
      // below performs the SAME flush (a re-throw with the stream still open
      // closes it outright rather than detaching with grace, so the buffered
      // replies must be released there too — otherwise they are lost).
      // 安全策: ライブのみの購読（カーソル無し → リプレイ境界が無い）や、境界フレーム無しの正常終了でも、まだ遅延中の
      // ものはすべて解放する（アンカー先のコンテンツはもう届かない）。ただしこのポンプが abort された場合は除く。
      // abort はストリームが切り離された/回収された（reclaim）ことを意味し、ここで吐き出すと、回収する側のストリームの
      // リプレイより先に遅延応答が流れてしまう（遅延処理が防いでいる順序逆転そのものを再発させる）。その場合は回収する
      // 側のポンプがバッファを所有し、自分のリプレイ境界の後で解放する。リプレイ途中でイテレーターがエラーになった場合は
      // 下の catch が同じ吐き出しを行う（ストリームが開いたまま再 throw すると、猶予付きの切り離しではなく即座に閉じられる
      // ので、そこでもバッファ済みの応答を解放しなければ失われてしまう）。
      if (!signal.aborted) conn.flushBufferedSessionFrames(sessionId);
    } catch (err) {
      // Symmetric for the SYNC `subscribeEvents` throw and a MID-STREAM
      // iterator error: surface a `stream_error` to the client, then re-throw
      // so the caller's `.catch()` closes the stream. Returning would leave a
      // zombie SSE stream (heartbeats, no events, no reconnect signal).
      // `subscribeEvents` の同期的な throw と、ストリーム途中のイテレーターエラーを対称に扱う: クライアントに
      // `stream_error` を通知してから再 throw し、呼び出し側の `.catch()` にストリームを閉じさせる。return してしまうと、
      // ゾンビ化した SSE ストリーム（ハートビートだけ流れ、イベントも再接続の合図も無い）が残る。
      if (!signal.aborted) {
        // The iterator has terminated (errored), so no more content frames will
        // arrive through this pump and the ordering constraint the deferral
        // protected against no longer applies. Flush any still-deferred session
        // replies onto the (still-open) stream BEFORE signalling stream_error:
        // the re-throw drives `onPumpSettled`, and while the stream is still
        // open that takes the `closeSessionStream` branch (full teardown, NOT a
        // detach-with-grace), which would otherwise DROP the buffered replies
        // instead of preserving them for a reconnect. Same safety flush as the
        // happy-path completion above.
        // イテレーターは（エラーで）終了したので、このポンプからコンテンツフレームはもう届かず、遅延処理が守っていた
        // 順序の制約はもはや意味を持たない。stream_error を通知する「前に」、まだ遅延中のセッション応答を（まだ開いている）
        // ストリームへ吐き出す: 再 throw は `onPumpSettled` を駆動し、ストリームが開いている間は `closeSessionStream` の
        // 分岐（猶予付きの切り離しではなく完全な後片付け）に進むため、そうしないとバッファ済みの応答は再接続用に
        // 保持されずに破棄されてしまう。上の正常終了時と同じ安全のための吐き出し。
        conn.flushBufferedSessionFrames(sessionId);
        conn.sendSession(
          sessionId,
          notification(`${QWEN_METHOD_NS}notify`, {
            kind: 'stream_error',
            error: errMsg(err),
          }),
        );
      }
      throw err;
    }
    // Normal completion (iterator returned `done` — e.g. the subprocess ended
    // cleanly). The caller's `.then` closes the stream so it isn't left as a
    // zombie heartbeating with nothing more to deliver.
    // 正常終了（イテレーターが `done` を返した。例: サブプロセスが正常終了した）。呼び出し側の `.then` がストリームを閉じるので、
    // もう配送するものが無いのにハートビートだけ流し続けるゾンビにはならない。
  }

  // 【補足】ブリッジのイベント 1 件を、イベント種別に応じた JSON-RPC フレームに変換して送る（設計 §4 の変換表）。
  // - session_update → ACP 標準の `session/update` 通知（未信頼時はワークフロー系コマンドを伏せ、config_option_update は
  //   この転送路で扱える設定 id だけに絞る）
  // - permission_request → エージェント→クライアント方向の JSON-RPC「リクエスト」`session/request_permission`
  //   （保留エントリを conn.pending に登録し、クライアントの応答または session/permission で解決される）
  // - permission_resolved / stream_error / その他 → Qwen 独自の `_qwen/notify` 通知
  // pumpSessionEvents() から同期的に呼ばれる（途中に await を挟まない前提の不変条件がある。下記 INVARIANT 参照）。
  private translateEvent(
    conn: AcpConnection,
    sessionId: string,
    event: BridgeEvent,
  ): void {
    switch (event.type) {
      case 'session_update': {
        // `event.data` is the ACP `SessionNotification` (params shape).
        // `event.id` is the bus cursor → SSE `id:` line for `Last-Event-ID`
        // resume (the content frames §1.8 recovers all flow through here).
        // `event.data` は ACP の `SessionNotification`（params の形）。`event.id` はバスのカーソルで、`Last-Event-ID` による
        // 再開のための SSE `id:` 行になる（§1.8 で回復するコンテンツフレームはすべてここを通る）。
        const shaped = this.isWorkspaceTrusted()
          ? event
          : redactWorkflowsFromAvailableCommandsEvent(event);
        let data = shaped.data;
        if (
          isObject(data) &&
          isObject(data['update']) &&
          data['update']['sessionUpdate'] === 'config_option_update'
        ) {
          data = {
            ...data,
            update: {
              ...data['update'],
              configOptions: this.filterConfigOptions(
                data['update']['configOptions'],
              ),
            },
          };
        }
        conn.sendSession(
          sessionId,
          notification('session/update', data),
          event.id,
        );
        return;
      }
      case 'permission_request': {
        const data = event.data as {
          requestId: string;
          sessionId: string;
          toolCall: unknown;
          options: unknown;
        };
        const toolMeta = isObject(data.toolCall)
          ? data.toolCall['_meta']
          : undefined;
        const pending: PendingClientRequest = {
          sessionId,
          bridgeRequestId: data.requestId,
          kind: 'permission',
          ...(isObject(toolMeta) &&
          toolMeta['workflowApproval'] === true &&
          toolMeta['backgroundWorkflowApproval'] === true
            ? {
                backgroundWorkflowApproval: {
                  originatorClientId: event.originatorClientId,
                },
              }
            : {}),
        };
        // A prompt-scoped permission request must reach a live session stream. Going
        // through `sendSession` would (a) silently drop the frame if the
        // session was torn down (lookup-only), or (b) put it behind the
        // pre-attach resource guard, where owner teardown cannot preserve a
        // newly registered pending vote. Either way the `pending` entry could
        // outlive its delivery path and block the agent forever. So deliver
        // DIRECTLY to a live stream, and if there is none, cancel (deny-safe)
        // rather than register+stall.
        // プロンプトに紐づく権限要求は、生きているセッションストリームに必ず届かなければならない。`sendSession` 経由にすると、
        // (a) セッションが破棄されていればフレームを黙って捨て（検索のみのため）、(b) あるいはアタッチ前のリソースガードの
        // 後ろに置かれ、所有者の後片付けが新しく登録された保留中の投票を保持できない。どちらの場合も `pending` エントリが
        // 配送経路より長生きし、エージェントを永久にブロックし得る。だから生きているストリームへ「直接」配送し、それが
        // 無ければ登録して止まるのではなくキャンセルする（拒否側に倒す安全策＝deny-safe）。
        const binding = conn.sessions.get(sessionId);
        if (!binding?.stream || binding.stream.isClosed) {
          // Another binding can still receive the workflow's approval.
          // バックグラウンドワークフローの承認は、別のバインディングがまだ受け取れるのでキャンセルしない。
          if (pending.backgroundWorkflowApproval) return;
          // KNOWN GAP (tracked as the §1.7 cross-connection permission
          // follow-up): when this fires DURING a reconnect grace window
          // (`binding.graceTimer` set), the prompt is intentionally kept alive,
          // but the permission is still cancel-denied here — so a client
          // reconnecting within grace can't vote on it (ring replay re-delivers
          // the request, but the mediator already resolved it cancelled). Log a
          // breadcrumb so an operator can correlate an auto-denied permission
          // with a transient disconnect. The structural fix (defer the
          // permission across grace) belongs with the permission-coordination
          // follow-up, not this content-stream PR.
          // 既知の欠落（§1.7 の接続横断の権限に関する後続対応で追跡中）: 再接続の猶予期間中（`binding.graceTimer` が
          // 設定されている）にここが発火した場合、プロンプトは意図的に生かしたままだが、権限はここでキャンセル拒否される。
          // そのため猶予期間内に再接続したクライアントは投票できない（リングリプレイで要求は再配送されるが、仲介役は既に
          // cancelled で解決済み）。自動拒否された権限と一時的な切断を運用者が関連づけられるよう手がかりをログに残す。
          // 構造的な修正（猶予期間をまたいで権限を保留する）は、このコンテンツストリームの PR ではなく権限調整の後続対応で行う。
          if (binding?.graceTimer) {
            writeStderrLine(
              `qwen serve: /acp permission cancel during reconnect grace ` +
                `(${logSafe(sessionId)}); vote not deferred (see §1.7 follow-up)`,
            );
          }
          const cancelled = this.cancelAbandonedPermission(
            pending,
            // Pass the bridge-stamped clientId when the binding still exists
            // (stream closed but session live) — only `undefined` when the
            // session is fully gone.
            // バインディングがまだ存在する（ストリームは閉じたがセッションは生きている）なら、ブリッジが刻印した clientId を
            // 渡す。`undefined` になるのはセッションが完全に消えた場合だけ。
            binding?.clientId,
          );
          // Unlike resolveClientResponse (where the pending entry exists and
          // teardown can retry), this path returns BEFORE `conn.pending.set` —
          // so `abandonPendingForSession` will NOT find it. A failed cancel
          // here means the mediator is stuck permanently, not just until
          // teardown. Log clearly so the operator knows there is no automatic
          // recovery; manual intervention (restart the agent session) is needed.
          // resolveClientResponse（保留エントリが存在し teardown が再試行できる）とは違い、この経路は `conn.pending.set` の
          // 「前に」return するので、`abandonPendingForSession` はこれを見つけられない。ここでキャンセルに失敗すると、
          // 仲介役は teardown までではなく恒久的に詰まる。自動回復手段が無く手動対応（エージェントセッションの再起動）が
          // 必要であることを運用者が分かるよう、明確にログを出す。
          if (!cancelled) {
            writeStderrLine(
              `qwen serve: /acp permission cancel FAILED for ${logSafe(sessionId)} (mediator stuck; no automatic recovery)`,
            );
          }
          return;
        }
        // Idempotent under ring replay: a `permission_request` is an
        // id-bearing ring event, so a reconnect whose `Last-Event-ID` precedes
        // a still-unanswered request replays it here. Reuse the existing
        // pending entry for this bridge requestId (re-send the SAME outbound id
        // for catch-up) instead of minting a second id + entry — which would
        // orphan one until teardown and double-prompt a client that doesn't
        // dedupe on `_meta.requestId`.
        //
        // KNOWN LIMITATION (already-resolved replay): if the client ALREADY
        // voted, the vote handler consumed the pending entry, so the scan below
        // finds no match and mints a fresh entry + re-sends the prompt. The
        // re-sent prompt carries the SAME `_meta.requestId`, so a conformant
        // client (the dedupe contract this whole replay path already relies on)
        // recognises and drops it; the only residual is a transient orphan
        // pending entry, reaped by `abandonPendingForSession` at teardown — the
        // agent does NOT stall, since its permission was resolved by the prior
        // vote. Full response-replay idempotency for non-deduping clients (an
        // LRU of resolved requestIds re-sending the recorded outcome) belongs
        // with the permission-coordination follow-up (§1.7), not this
        // content-stream PR, as it would add resolved-permission state to the
        // vote path.
        //
        // 日本語
        // リングリプレイに対して冪等（idempotent）にする: `permission_request` は id を持つリングイベントなので、まだ回答されて
        // いない要求より前の `Last-Event-ID` で再接続すると、ここで再送される。2 つ目の id とエントリを発行する代わりに、この
        // ブリッジ requestId の既存の保留エントリを再利用する（追いつきのために同じ送信 id で再送する）。新たに発行すると
        // 片方が teardown まで孤児になり、`_meta.requestId` で重複排除しないクライアントには 2 回プロンプトが出てしまう。
        //
        // 既知の制限（解決済み要求のリプレイ）: クライアントが既に投票済みなら、投票処理が保留エントリを消費しているので、下の
        // 走査では一致が見つからず、新しいエントリを発行してプロンプトを再送する。再送されたプロンプトは同じ
        // `_meta.requestId` を持つので、仕様に従うクライアント（このリプレイ経路全体が前提にしている重複排除の契約）は
        // それと認識して捨てる。残るのは一時的な孤児の保留エントリだけで、teardown 時に `abandonPendingForSession` が回収する。
        // 権限は前回の投票で解決済みなので、エージェントは止まらない。重複排除しないクライアント向けの完全な応答リプレイの
        // 冪等性（解決済み requestId の LRU を持ち、記録した結果を再送する）は、投票経路に解決済み権限の状態を追加することに
        // なるので、このコンテンツストリームの PR ではなく権限調整の後続対応（§1.7）で扱う。
        let id: string | undefined;
        for (const [existingId, p] of conn.pending) {
          if (
            p.kind === 'permission' &&
            p.sessionId === sessionId &&
            p.bridgeRequestId === data.requestId
          ) {
            id = existingId;
            break;
          }
        }
        if (id === undefined) {
          id = conn.nextId();
          conn.pending.set(id, pending);
        }
        // INVARIANT: this sends straight to `binding.stream` (not via
        // `conn.sendSession`) and is safe ONLY because `translateEvent` runs
        // synchronously from the pump — `binding.stream` was checked non-null
        // above and cannot be detached mid-call. Do NOT introduce an `await`
        // between that check and this send: a detach during the gap would set
        // `binding.stream = undefined` and this would throw `TypeError`.
        // 不変条件: ここでは（`conn.sendSession` 経由ではなく）`binding.stream` に直接送っている。これが安全なのは、
        // `translateEvent` がポンプから同期的に実行されるからに限られる。`binding.stream` は上で非 null を確認済みで、
        // 呼び出しの途中で切り離されることはない。その確認とこの送信の間に `await` を入れてはならない。その隙間で切り離しが
        // 起きると `binding.stream = undefined` になり、ここで `TypeError` が throw される。
        // 【補足】`void` は戻り値の Promise を意図的に待たない（fire-and-forget）ことを示す演算子。
        void binding.stream.send(
          request(id, 'session/request_permission', {
            sessionId: data.sessionId,
            toolCall: data.toolCall,
            options: data.options,
            _meta: { [QWEN_META_KEY]: { requestId: data.requestId } },
          }),
          // Carry the bus cursor: a permission request is a real sequenced
          // event, so the client must resume past it.
          // バスのカーソルを付ける: 権限要求は順序付けされた本物のイベントなので、クライアントはそれより後から再開しなければならない。
          event.id,
        );
        return;
      }
      case 'permission_resolved': {
        // 【補足】権限が（他の接続での投票などで）解決された通知。バックグラウンドワークフロー承認のエントリだけを
        // この接続の保留から消し（workflowOnly=true）、クライアントにも通知する。
        if (
          isObject(event.data) &&
          typeof event.data['requestId'] === 'string'
        ) {
          this.dropOwnPendingPermission(conn, event.data['requestId'], true);
        }
        conn.sendSession(
          sessionId,
          notification(`${QWEN_METHOD_NS}notify`, {
            kind: event.type,
            data: event.data,
          }),
          event.id,
        );
        return;
      }
      case 'stream_error': {
        conn.sendSession(
          sessionId,
          notification(`${QWEN_METHOD_NS}notify`, {
            // Spread first so a stray `kind` in event.data can't shadow the
            // discriminator the client's error handler keys on.
            // 先にスプレッドしてから kind を書くことで、event.data に紛れ込んだ `kind` が、クライアントのエラー処理が
            // 判別に使う値を上書きできないようにする（オブジェクトリテラルでは後に書いたキーが勝つ）。
            ...(event.data as object),
            kind: 'stream_error',
          }),
          // Pass the bus cursor through if present; a synthetic terminal frame
          // has no bus id (event.id undefined) so no SSE `id:` line is written.
          // バスのカーソルがあればそのまま渡す。合成された終端フレームはバス id を持たない（event.id が undefined）ので、
          // SSE の `id:` 行は書かれない。
          event.id,
        );
        return;
      }
      default: {
        // client_evicted / slow_client_warning / state_resync_required /
        // model_switched / approval_mode_changed / … → opaque qwen notify.
        // `event.id` is undefined for the synthetic control frames (no SSE
        // `id:` line, so they don't burn a slot in the resume sequence) and
        // set for ring-backed daemon events.
        // client_evicted / slow_client_warning / state_resync_required / model_switched / approval_mode_changed / …
        // → 中身を解釈しない（opaque）Qwen の notify 通知にする。合成された制御フレームでは `event.id` が undefined
        // （SSE の `id:` 行が無いので、再開用の連番の枠を消費しない）、リングに載るデーモンイベントでは設定されている。
        conn.sendSession(
          sessionId,
          notification(`${QWEN_METHOD_NS}notify`, {
            kind: event.type,
            data: event.data,
          }),
          event.id,
        );
      }
    }
  }

  /**
   * Resolve a client's JSON-RPC response to an agent→client request.
   * `fromLoopback` is the CURRENT request's loopback bit (the vote POST may
   * arrive from a different peer than `initialize`).
   *
   * 日本語
   * エージェント→クライアント方向の要求に対する、クライアントの JSON-RPC 応答を解決する。`fromLoopback` は「現在の」
   * リクエストのループバック判定（投票の POST は `initialize` とは別のピアから届くことがある）。
   * 【補足】translateEvent() が送った `session/request_permission` リクエストへの返事がここに来る（旧経路。新経路は
   * handleInRuntime() の 'session/permission'）。error 応答なら cancelled として、result なら parsePermissionResponse()
   * で検証してからブリッジへ投票し、成功したら保留エントリを消す。失敗時はキャンセルにフォールバックする。
   */
  private resolveClientResponse(
    conn: AcpConnection,
    msg: JsonRpcResponse,
    fromLoopback: boolean,
  ): void {
    // Our outbound request ids are strings (`_qwen_perm_<conn>_N`); a client echoes
    // the same id verbatim. Anything else can't match a pending entry.
    // こちらが送る要求の id は文字列（`_qwen_perm_<conn>_N`）で、クライアントは同じ id をそのまま返す。
    // それ以外の id は保留エントリと一致し得ない。
    const id = msg.id;
    if (typeof id !== 'string') return;
    const pendingRef = this.findPendingClientRequest(conn, id);
    if (!pendingRef) return;
    const pendingConn = pendingRef.conn;
    const pending = pendingRef.req;
    if (pendingConn !== conn && !conn.ownsSession(pending.sessionId)) {
      // Mirror the `session/permission` handler: never drop a cross-connection
      // vote silently. The POST already returned 202, so without a log line the
      // operator has no grep-friendly signal to correlate against a permission
      // prompt that stays blocked until teardown's `abandonPendingForSession`.
      // `session/permission` ハンドラーと同様に、接続をまたぐ投票を黙って捨てることはしない。POST は既に 202 を返して
      // いるので、ログ行が無いと、teardown の `abandonPendingForSession` までブロックされ続ける権限プロンプトと
      // 突き合わせるための grep しやすい手がかりが運用者に残らない。
      writeStderrLine(
        `qwen serve: /acp permission vote dropped: responding connection ${logSafe(
          conn.connectionId.slice(0, 8),
        )} does not own session ${logSafe(pending.sessionId)} (requestId ${logSafe(
          pending.bridgeRequestId,
        )})`,
      );
      return;
    }
    if (pending.backgroundWorkflowApproval && 'error' in msg) {
      const originator = pending.backgroundWorkflowApproval.originatorClientId;
      // An observer's transport error leaves the approval retryable. The
      // originator's own ACP error ends its request and releases the workflow.
      // A run launched by a turn with no originator (cron, a runtime goal, a
      // background report) has no observers: like a turn's own approval, the
      // error of the connection holding the request ends it, or nothing would.
      // 観察者（他の接続）の通信エラーでは、承認は再試行可能なまま残す。発行元自身の ACP エラーはその要求を終わらせ、
      // ワークフローを解放する。発行元の無いターン（cron、ランタイムのゴール、バックグラウンドレポート）から起動された
      // 実行には観察者がいない: ターン自身の承認と同様に、要求を保持している接続のエラーで終わらせる。そうしないと
      // 何もそれを終わらせられない。
      if (
        pendingConn !== conn ||
        (originator !== undefined &&
          conn.sessions.get(pending.sessionId)?.clientId !== originator)
      ) {
        writeStderrLine(
          `qwen serve: /acp background workflow approval error ignored: connection ${logSafe(
            conn.connectionId.slice(0, 8),
          )} is not its launching client (requestId ${logSafe(
            pending.bridgeRequestId,
          )})`,
        );
        return;
      }
    }
    // NOTE: do NOT delete the pending entry yet. Keep it until either the
    // bridge vote OR the cancel fallback runs — if both somehow fail, the
    // entry survives so a later session/connection teardown
    // (`abandonPendingForSession`) can still release the mediator.
    // 注意: 保留エントリはまだ削除しない。ブリッジへの投票かキャンセルのフォールバックのどちらかが実行されるまで残す。
    // 万一両方失敗しても、エントリが残っていれば、後のセッション/接続の teardown（`abandonPendingForSession`）が
    // 仲介役を解放できる。

    try {
      // A client error response that reaches here cancels the request. Otherwise validate +
      // whitelist the result through the SAME `parsePermissionResponse` the
      // `session/permission` handler uses. This PR widened this path to any
      // co-owning connection (via `findPendingClientRequest`), so without the
      // shared validator a co-owner could inject arbitrary top-level args and
      // extra `outcome` sub-fields straight to the bridge. A malformed result
      // throws here (as the old direct cast made the bridge throw) and is
      // caught below, where the fallback releases prompt-scoped requests.
      // ここに届いたクライアントのエラー応答は要求のキャンセルとして扱う。それ以外は、`session/permission` ハンドラーが使うのと
      // 「同じ」`parsePermissionResponse` で結果を検証・ホワイトリスト化する。この PR でこの経路は（`findPendingClientRequest`
      // により）共同所有するあらゆる接続に広がったので、共通の検証が無いと共同所有者が任意のトップレベル引数や余分な
      // `outcome` のサブフィールドをブリッジへ直接注入できてしまう。形式不正な結果はここで throw され（以前は直接キャストで
      // ブリッジ側が throw していた）、下の catch で捕まり、フォールバックがプロンプトに紐づく要求を解放する。
      const vote =
        'error' in msg
          ? { outcome: { outcome: 'cancelled' } }
          : parsePermissionResponse(
              isObject((msg as { result: unknown }).result)
                ? (msg as { result: Record<string, unknown> }).result
                : {},
            );
      this.bridge.respondToSessionPermission(
        pending.sessionId,
        pending.bridgeRequestId,
        vote as unknown as Parameters<
          HttpAcpBridge['respondToSessionPermission']
        >[2],
        this.sessionCtx(conn, pending.sessionId, fromLoopback),
      );
      if (pending.backgroundWorkflowApproval) {
        this.dropOwnPendingPermission(conn, pending.bridgeRequestId);
      } else {
        this.dropResolvedPermission(pendingConn, id);
      }
    } catch (err) {
      writeStderrLine(
        `qwen serve: /acp permission vote failed (${logSafe(pending.sessionId)}): ${logSafe(errMsg(err))}`,
      );
      if (pending.backgroundWorkflowApproval) return;
      // Cancel BEFORE deleting, and ONLY drop the entry if the cancel
      // landed. If it also failed, keep the entry so teardown's
      // `abandonPendingForSession` can retry — otherwise the mediator is
      // permanently stuck with no recovery path.
      // 削除する「前に」キャンセルし、キャンセルが通った場合に「だけ」エントリを消す。キャンセルも失敗したらエントリを残し、
      // teardown の `abandonPendingForSession` が再試行できるようにする。そうしないと仲介役は回復手段の無いまま恒久的に詰まる。
      const cancelled = this.cancelAbandonedPermission(
        pending,
        pendingConn.sessions.get(pending.sessionId)?.clientId,
      );
      if (cancelled) this.dropResolvedPermission(pendingConn, id);
    }
  }

  // 【補足】session/prompt の実処理。ブリッジの sendPrompt() を await し、ターン終了時の結果（stopReason など）を
  // セッションストリームで返す。LLM の応答トークンやツール呼び出しの途中経過はこの戻り値ではなく、
  // ブリッジのイベント（session_update）として pumpSessionEvents() 経由で別途ストリーミングされる。
  private async handlePrompt(
    conn: AcpConnection,
    sessionId: string,
    id: JsonRpcId | undefined,
    params: Record<string, unknown>,
    fromLoopback: boolean,
  ): Promise<void> {
    // Park the controller on the binding so `session/cancel` and
    // session/connection teardown can abort an in-flight prompt — otherwise
    // a disconnecting client leaves the agent running, burning model quota
    // and holding the session's prompt FIFO.
    // AbortController をバインディングに置いておき、`session/cancel` やセッション/接続の teardown が実行中のプロンプトを
    // 中断できるようにする。そうしないと、切断したクライアントがエージェントを走らせたままにし、モデルの利用枠を浪費し、
    // セッションのプロンプト FIFO を占有し続ける。
    const binding = conn.getOrCreateSession(sessionId);
    // Abort any prior in-flight prompt for this session before replacing the
    // controller — two concurrent `session/prompt`s would otherwise orphan
    // the first (it runs to completion in the bridge FIFO, burning quota,
    // and `session/cancel` could only reach the latest controller).
    // コントローラーを置き換える前に、このセッションで実行中の以前のプロンプトを中断する。そうしないと同時に 2 つの
    // `session/prompt` が来たとき最初のものが孤児になる（ブリッジの FIFO で最後まで実行されて利用枠を浪費し、
    // `session/cancel` は最新のコントローラーにしか届かない）。
    binding.promptAbort?.abort();
    const abort = new AbortController();
    binding.promptAbort = abort;
    const { clientId } = binding;
    if (conn.preserveRunningPromptsOnDisconnect && clientId !== undefined) {
      binding.suspendWorkflowApprovals = () =>
        this.bridge.suspendClientWorkflowApprovals?.(sessionId, clientId);
    }
    const metadata = params['_meta'] as Record<string, unknown> | undefined;
    const submittedPrompt = metadata?.[SUBMITTED_PROMPT_META_KEY];
    try {
      const result = await this.bridge.sendPrompt(
        sessionId,
        // SECURITY NOTE: `params.sessionId` already equals the routing
        // `sessionId` (both from the same params), so there's no routing
        // divergence today. eventDetailMode is an intentional daemon extension:
        // like REST prompt, it controls this turn's shared retention/delivery.
        // If the bridge ever trusts an additional privileged
        // `sendPrompt` field by name (e.g. a priority/temperature override),
        // force-stamp it here like the REST surface does (`{ ...body,
        // sessionId, prompt }`) so it can't become client-controlled.
        // セキュリティ上の注意: `params.sessionId` は既にルーティング用の `sessionId` と等しい（どちらも同じ params 由来）ので、
        // 現状ルーティングの食い違いは無い。eventDetailMode は意図的なデーモン拡張で、REST の prompt と同様にこのターンの
        // 共有の保持/配送を制御する。将来ブリッジが特権的な `sendPrompt` フィールド（例: 優先度や temperature の上書き）を
        // 名前で信頼するようになったら、REST 側（`{ ...body, sessionId, prompt }`）と同様にここで強制的に上書きし、
        // クライアントが制御できないようにすること。
        params as unknown as Parameters<HttpAcpBridge['sendPrompt']>[1],
        abort.signal,
        {
          ...this.sessionCtx(conn, sessionId, fromLoopback),
          userPrompt: true,
          ...(typeof submittedPrompt === 'string' &&
          metadata?.[CHANNEL_PROMPT_META_KEY] === undefined &&
          metadata?.[DAEMON_PROMPT_DISPLAY_TEXT_META_KEY] === undefined &&
          metadata?.[CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY] === undefined
            ? { submittedPrompt }
            : {}),
        },
      );
      if (id !== undefined) this.replySession(conn, sessionId, id, result);
    } catch (err) {
      const { code, message, data } = toRpcError(err);
      if (id !== undefined) {
        this.replySession(
          conn,
          sessionId,
          id,
          undefined,
          error(id, code, message, data),
        );
      } else {
        // Notification-form prompt (no id): no response frame to send, so a
        // failure would vanish silently — log it for the operator.
        // 通知形式（id 無し）のプロンプト: 返す応答フレームが無いので、失敗が黙って消えてしまう。運用者向けにログを残す。
        writeStderrLine(
          `qwen serve: /acp prompt error (${logSafe(sessionId)}, notification): ${logSafe(errMsg(err))}`,
        );
      }
    } finally {
      // 【補足】後続のプロンプトがコントローラーを差し替えていない場合だけ片付ける（自分のものだけ消す）。
      if (binding.promptAbort === abort) {
        binding.promptAbort = undefined;
        conn.promptSettled(sessionId);
      }
    }
  }

  // 【補足】接続スコープのストリームへ成功応答を送る。id が無い（通知）場合は送らず、レシートは discarded 扱い。
  // 配送が 'failed' になったら、接続が生きていれば同じ id で INTERNAL_ERROR を送り直し、クライアントが応答を
  // 永久に待たないようにする。戻り値の Promise<DeliveryResult> は配送結果（呼び出し側で無視されることが多い）。
  private replyConn(
    conn: AcpConnection,
    id: JsonRpcId | undefined,
    result: unknown,
    receipt?: DeliveryReceipt,
  ): Promise<DeliveryResult> {
    if (id === undefined) {
      receipt?.discarded();
      return Promise.resolve('closed');
    }
    const delivery = conn.sendConn(success(id, result), receipt);
    void delivery.then(
      (outcome) => {
        if (outcome === 'failed' && !conn.destroyed) {
          void conn.sendConn(
            error(id, RPC.INTERNAL_ERROR, 'Response delivery failed'),
          );
        }
      },
      () => undefined,
    );
    return delivery;
  }

  // 【補足】所有権レシート付きの応答（session/new・load・resume・fork 用）。配送結果がレシートに通知される。
  private replyOwnership(
    conn: AcpConnection,
    id: JsonRpcId,
    result: unknown,
    receipt: DeliveryReceipt,
  ): void {
    void this.replyConn(conn, id, result, receipt);
  }

  // 【補足】セッションスコープのストリームへ応答（成功、または errorFrame 指定時はエラー）を送る。
  // バインディングが既に無ければ接続ストリームへフォールバックする。
  private replySession(
    conn: AcpConnection,
    sessionId: string,
    id: JsonRpcId | undefined,
    result: unknown,
    errorFrame?: ReturnType<typeof error>,
  ): void {
    if (id === undefined) return;
    const frame = errorFrame ?? success(id, result);
    // If the session was torn down mid-flight (e.g. a concurrent
    // `session/close`), the binding + session stream are gone and
    // `sendSession` is lookup-only — it would SILENTLY DROP this frame,
    // violating the JSON-RPC one-response-per-request contract. Fall back to
    // the connection-scoped stream so an id'd request always gets its reply.
    // 処理中にセッションが破棄された場合（例: 同時に `session/close` された）、バインディングとセッションストリームは消えており、
    // `sendSession` は検索のみなのでこのフレームを「黙って捨てて」しまい、JSON-RPC の「1 リクエストに 1 応答」の契約に
    // 反する。id 付きのリクエストが必ず応答を受け取れるよう、接続スコープのストリームにフォールバックする。
    if (conn.sessions.has(sessionId)) {
      // Out-of-band reply: `sendSessionReply` defers it behind an in-flight ring
      // replay so a prompt finishing mid-replay can't overtake not-yet-sent
      // content frames (§1.8 W1). Anchor the reply to the bus head id NOW —
      // every content event that should precede it has id ≤ this — so the pump
      // releases it only after delivering through that id, even when the tail
      // content is still flowing as live events behind `replay_complete`.
      //
      // The ACP binding can outlive the bridge session for a beat (concurrent
      // teardown); `getSessionLastEventId` throws then. Fall back to an
      // unanchored defer (released at the next boundary) — never let a missing
      // watermark turn a reply into a thrown error.
      //
      // 日本語
      // 帯域外（out-of-band）の応答: `sendSessionReply` は、実行中のリングリプレイの後ろにこれを遅延させ、リプレイ途中で
      // 終わったプロンプトの結果が、まだ送られていないコンテンツフレームを追い越さないようにする（§1.8 W1）。応答を「今の」
      // バス先頭 id にアンカーする（これより前に来るべきコンテンツイベントはすべて id ≤ これ）。そうすればポンプはその id まで
      // 配送してから解放するので、末尾のコンテンツが `replay_complete` の後ろでライブイベントとしてまだ流れていても正しい順序になる。
      //
      // ACP のバインディングは、ブリッジのセッションより一瞬長く生き残ることがある（同時進行の teardown）。その場合
      // `getSessionLastEventId` は throw する。その際はアンカー無しの遅延（次の境界で解放）にフォールバックする。
      // ウォーターマークが無いことで応答が throw されたエラーに化けることがあってはならない。
      let anchorId: number | undefined;
      try {
        anchorId = this.bridge.getSessionLastEventId(sessionId);
      } catch (err) {
        // Expected on the teardown race; log a breadcrumb so an operator can
        // tell that benign case apart from an unexpected bridge regression that
        // starts exercising this fallback (which would otherwise be invisible).
        // teardown との競合では想定内。ただし手がかりをログに残し、運用者がこの無害なケースと、このフォールバックを
        // 通り始めるような想定外のブリッジのリグレッション（ログが無ければ見えない）を区別できるようにする。
        anchorId = undefined;
        writeStderrLine(
          `qwen serve: /acp replySession(${logSafe(sessionId)}) ` +
            `anchor unavailable, deferring unanchored: ` +
            logSafe(err instanceof Error ? err.message : String(err)),
        );
      }
      const delivery = conn.sendSessionReply(sessionId, frame, anchorId);
      void delivery.then(
        (outcome) => {
          if (
            (outcome === 'failed' || outcome === 'closed') &&
            !conn.destroyed
          ) {
            void conn.sendConn(
              error(id, RPC.INTERNAL_ERROR, 'Response delivery failed'),
            );
          }
        },
        () => undefined,
      );
    } else {
      // Fallback fired — log it so an operator can correlate "reply arrived on
      // the connection stream, not the session stream" with a mid-flight
      // session teardown.
      // フォールバックが発動した。運用者が「応答がセッションストリームではなく接続ストリームに届いた」ことを、
      // 処理中のセッション破棄と関連づけられるようにログを残す。
      writeStderrLine(
        `qwen serve: /acp replySession(${logSafe(sessionId)}) binding gone mid-flight, ` +
          `reply routed to connection stream ${conn.connectionId.slice(0, 8)}`,
      );
      conn.sendConn(frame);
    }
  }
}

// Re-export so tests can reference the request type without the json-rpc path.
// テストが json-rpc のパスを経由せずにリクエスト型を参照できるよう再エクスポートする（`export type` なので実行時には消える）。
export type { JsonRpcRequest };
