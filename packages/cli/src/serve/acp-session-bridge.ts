/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Stage 1 HTTP→ACP bridge — backward-compat re-export shim.
 *
 * #4175 PR F1 lifted the bridge core (`BridgeClient`,
 * `defaultSpawnChannelFactory`, `createAcpSessionBridge` factory closure,
 * plus the supporting types/errors/options/status) to
 * `@qwen-code/acp-bridge`. This shim preserves the CLI-local bridge import
 * surface so `server.ts`, `run-qwen-serve.ts`, `workspace-agents.ts`,
 * `workspace-memory.ts`, `index.ts`, plus the bridge test suite, keep resolving
 * through one module.
 *
 * The implementation now lives at:
 *   - `@qwen-code/acp-bridge/bridge` — `createAcpSessionBridge` factory
 *   - `@qwen-code/acp-bridge/bridgeClient` — `BridgeClient` class +
 *     permission record types
 *   - `@qwen-code/acp-bridge/spawnChannel` — `defaultSpawnChannelFactory`
 *   - `@qwen-code/acp-bridge/bridgeOptions` — `BridgeOptions` +
 *     `DaemonStatusProvider` interfaces
 *   - `@qwen-code/acp-bridge/bridgeTypes` — bridge session + heartbeat
 *     types + `AcpSessionBridge` interface
 *   - `@qwen-code/acp-bridge/bridgeErrors` — typed bridge error classes
 *   - `@qwen-code/acp-bridge/workspacePaths` — `canonicalizeWorkspace`
 *     + `MAX_WORKSPACE_PATH_LENGTH`
 *   - `@qwen-code/acp-bridge/status` — protocol-versioned status types
 *     + idle envelope helpers
 *   - `@qwen-code/acp-bridge/channel` — `AcpChannel` + `ChannelFactory`
 *
 * The bridge is bound to a single canonical workspace
 * (`BridgeOptions.boundWorkspace`); multi-workspace deployments use
 * multiple daemon processes. See the module docstring on `bridge.ts`
 * in the lifted package for the full Stage 1/Stage 2 contract.
 *
 * 日本語
 * Stage 1 の HTTP→ACP ブリッジ — 後方互換のための再エクスポート用シム（shim）。
 *
 * #4175 PR F1 でブリッジ本体（`BridgeClient`、`defaultSpawnChannelFactory`、
 * `createAcpSessionBridge` ファクトリクロージャ、および関連する型・エラー・オプション・ステータス）は
 * `@qwen-code/acp-bridge` パッケージへ移された。このシムは CLI ローカルのブリッジ import 経路を維持し、
 * `server.ts`、`run-qwen-serve.ts`、`workspace-agents.ts`、`workspace-memory.ts`、`index.ts`、
 * およびブリッジのテストスイートが引き続き 1 つのモジュール経由で解決できるようにする。
 *
 * 実装の現在の所在:
 *   - `@qwen-code/acp-bridge/bridge` — `createAcpSessionBridge` ファクトリ
 *   - `@qwen-code/acp-bridge/bridgeClient` — `BridgeClient` クラスと権限レコードの型
 *   - `@qwen-code/acp-bridge/spawnChannel` — `defaultSpawnChannelFactory`
 *   - `@qwen-code/acp-bridge/bridgeOptions` — `BridgeOptions` と `DaemonStatusProvider` インターフェース
 *   - `@qwen-code/acp-bridge/bridgeTypes` — ブリッジのセッション・ハートビートの型と
 *     `AcpSessionBridge` インターフェース
 *   - `@qwen-code/acp-bridge/bridgeErrors` — 型付きのブリッジエラークラス群
 *   - `@qwen-code/acp-bridge/workspacePaths` — `canonicalizeWorkspace` と `MAX_WORKSPACE_PATH_LENGTH`
 *   - `@qwen-code/acp-bridge/status` — プロトコルバージョン付きのステータス型とアイドル時エンベロープのヘルパー
 *   - `@qwen-code/acp-bridge/channel` — `AcpChannel` と `ChannelFactory`
 *
 * ブリッジは 1 つの正規化済みワークスペース（`BridgeOptions.boundWorkspace`）に束縛される。
 * 複数ワークスペースを扱う構成では複数のデーモンプロセスを使う。Stage 1/Stage 2 の契約の詳細は
 * 移設先パッケージの `bridge.ts` のモジュール docstring を参照。
 */

// 【補足】このファイルの役割: `qwen serve`（HTTP デーモン）が使う ACP（Agent Client Protocol）
// ブリッジ関連の値・型を `@qwen-code/acp-bridge` から再エクスポートするだけの窓口ファイル。
// 実行ロジックは持たない。主な利用元は packages/cli/src/serve/server.ts、run-qwen-serve.ts、
// index.ts など。パッケージ分割後も既存の import パスを壊さないために残されている。
// 【補足】`export { X } from '...'` は ESM の再エクスポート構文で、Java には直接の対応がない
// （自モジュールで import せずに外部へ公開だけする）。`export type` は型のみを再エクスポートし、
// コンパイル後の JavaScript からは消える（verbatimModuleSyntax 下では型と値を区別して書く必要がある）。

export {
  createAcpSessionBridge,
  createHttpAcpBridge,
} from '@qwen-code/acp-bridge/bridge';
export {
  DEFAULT_SESSION_RESTORE_TIMEOUT_MS,
  MAX_SESSION_RESTORE_TIMEOUT_MS,
  resolveSessionRestoreTimeoutMs,
} from '@qwen-code/acp-bridge/sessionRestoreTimeout';
export {
  defaultSpawnChannelFactory,
  createSpawnChannelFactory,
} from '@qwen-code/acp-bridge/spawnChannel';
// `MAX_RESOLVED_PERMISSION_RECORDS`, `PendingPermission`,
// `PermissionResolutionRecord` re-exports were removed alongside the
// source definitions — the mediator now owns pending+resolved state.
// `MAX_RESOLVED_PERMISSION_RECORDS`、`PendingPermission`、`PermissionResolutionRecord` の
// 再エクスポートは、元の定義とともに削除された。保留中・解決済みの権限状態は現在メディエーター
// （mediator）が管理している。
export { BridgeClient } from '@qwen-code/acp-bridge/bridgeClient';
export type { BridgeClientSessionEntry } from '@qwen-code/acp-bridge/bridgeClient';

export type {
  AcpChannel,
  AcpChannelExitInfo,
  ChannelFactory,
} from '@qwen-code/acp-bridge';

export type {
  BridgeFreshSessionAdmission,
  BridgeFreshSessionAdmissionContext,
  BridgeFreshSessionReservation,
  BridgeSessionLifecycle,
  BridgeSessionLifecycleEvent,
  BridgeOptions,
  BridgeRuntimeEpochSource,
  DaemonStatusProvider,
} from '@qwen-code/acp-bridge/bridgeOptions';

export type { BridgeFileSystem } from '@qwen-code/acp-bridge/bridgeFileSystem';

export type {
  BridgeSpawnRequest,
  BridgeSession,
  BridgeRestoreSessionRequest,
  BridgeSessionState,
  BridgeRestoredSession,
  BridgeSessionTranscriptPage,
  BridgeSessionTranscriptPageRequest,
  BridgeGenerationModelSource,
  BridgeGenerationStreamEvent,
  BridgeWorkspaceGenerationStreamEvent,
  BridgePromptContentBlock,
  BridgeSessionSummary,
  BridgeTurnStatus,
  BridgeSessionCatalogVersion,
  SessionMetadataUpdate,
  BridgeClientRequestContext,
  BridgeHeartbeatResult,
  BridgeHeartbeatState,
  BridgeWorkspaceMemoryRememberContextMode,
  BridgeWorkspaceMemoryRememberTargetScope,
  BridgeWorkspaceMemoryRememberRequest,
  BridgeWorkspaceMemoryRememberResult,
  BridgeAutoMemoryTopic,
  BridgeWorkspaceMemoryForgetRequest,
  BridgeWorkspaceMemoryForgetMatch,
  BridgeWorkspaceMemoryForgetResult,
  BridgeWorkspaceMemoryDreamResult,
  BridgeDaemonStatusLimits,
  BridgeDaemonSessionDiagnostic,
  BridgeDaemonStatusSnapshot,
  BridgeWorkspaceRuntimeLifecycleSnapshot,
  BridgeShutdownOptions,
  WorkspaceEventPublisher,
  WorkspaceEventBridge,
  AcpSessionBridge,
  HttpAcpBridge,
} from '@qwen-code/acp-bridge/bridgeTypes';

export {
  AcpChildCapacityExceededError,
  BranchWhilePromptActiveError,
  CdWhilePromptActiveError,
  ManagedSessionBranchUnsupportedError,
  RequestedSessionIdRejectedError,
  SessionNotFoundError,
  RestoreInProgressError,
  SessionArchivedError,
  SessionNotArchivedError,
  SessionConflictError,
  SessionArchivingError,
  InvalidSessionScopeError,
  SessionLimitExceededError,
  PromptQueueFullError,
  PromptDeadlineExceededError,
  WorkspaceMismatchError,
  InvalidClientIdError,
  InvalidPermissionOptionError,
  InvalidSessionMetadataError,
  WorkspaceInitConflictError,
  WorkspaceInitPathEscapeError,
  WorkspaceInitSymlinkError,
  WorkspaceInitRaceError,
  McpAuthenticationInProgressError,
  McpServerNotFoundError,
  McpServerRestartFailedError,
  SessionBusyError,
  SessionResetPendingError,
  WorkspaceDrainingError,
  BridgeChannelQuarantinedError,
  InvalidRewindTargetError,
  TotalSessionLimitExceededError,
  SystemOverloadedError,
  NOT_CURRENTLY_GENERATING_CANCEL_MESSAGE,
  // Multi-client permission coordination errors.
  // 複数クライアント間での権限（permission）調停に関するエラー。
  CancelSentinelCollisionError,
  PermissionForbiddenError,
  PermissionPolicyNotImplementedError,
  SessionShellClientRequiredError,
  SessionShellDisabledError,
} from '@qwen-code/acp-bridge/bridgeErrors';

export {
  BridgeTimeoutError,
  SessionRestoreTimeoutError,
} from '@qwen-code/acp-bridge/status';

export {
  MAX_WORKSPACE_PATH_LENGTH,
  canonicalizeWorkspace,
} from '@qwen-code/acp-bridge/workspacePaths';

export {
  SessionArtifactAuthorizationError,
  SessionArtifactValidationError,
} from '@qwen-code/acp-bridge/sessionArtifacts';
