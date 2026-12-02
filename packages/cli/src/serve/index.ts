/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve`（HTTP/SSE でエージェントを提供するデーモン）機能の公開窓口
// （バレル: barrel ファイル）。server.ts / run-qwen-serve.ts / capabilities.ts / auth.ts などの主要 API と、
// acp-bridge パッケージ側の型・定数をまとめて再エクスポートする。外部の組み込み利用者やテストは
// 個々の内部ファイルを深く import せず、ここから取り込める。
// `export { ... } from '...'` は Java にはない ESM の再エクスポート構文で、`type X` 付きの項目は
// 型のみ（実行時には消える）の再エクスポートを意味する。
export { createServeApp, type ServeAppDeps } from './server.js';
export {
  getServeAppLifecycle,
  type ServeAppLifecycle,
  type ServeAppLifecycleBindingOptions,
} from './serve-app-lifecycle.js';
export {
  runQwenServe,
  type RunHandle,
  type RunQwenServeDeps,
} from './run-qwen-serve.js';
export {
  CAPABILITIES_SCHEMA_VERSION,
  STAGE1_FEATURES,
  type CapabilitiesEnvelope,
  type ServeMode,
  type ServeOptions,
  type Stage1Feature,
} from './types.js';
export {
  CONDITIONAL_SERVE_FEATURES,
  SERVE_CAPABILITY_REGISTRY,
  SERVE_FEATURES,
  SERVE_PROTOCOL_VERSION,
  SUPPORTED_SERVE_PROTOCOL_VERSIONS,
  getAdvertisedServeFeatures,
  getRegisteredServeFeatures,
  getServeFeatures,
  getServeProtocolVersions,
  type AdvertiseFeatureToggles,
  type ServeCapabilityDescriptor,
  type ServeFeature,
  type ServeProtocolVersion,
  type ServeProtocolVersions,
} from './capabilities.js';
export {
  ACP_PREFLIGHT_KINDS,
  BridgeTimeoutError,
  SessionRestoreTimeoutError,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_ERROR_KINDS,
  SERVE_STATUS_EXT_METHODS,
  STATUS_SCHEMA_VERSION,
  createIdleAcpPreflightCells,
  createIdleWorkspaceExtensionsStatus,
  createIdleWorkspaceHooksStatus,
  createIdleWorkspaceMcpStatus,
  createIdleWorkspaceProvidersStatus,
  createIdleWorkspaceSkillsStatus,
  IDLE_HOOK_EVENTS,
  mapDomainErrorToErrorKind,
  type AcpPreflightKind,
  type ServeEnvCell,
  type ServeEnvKind,
  type ServeErrorKind,
  type ServeMcpDiscoveryState,
  type ServeMcpServerRuntimeStatus,
  type ServeMcpTransport,
  type ServePreflightCell,
  type ServePreflightKind,
  type ServeSessionContextStatus,
  type ServeSessionResourcesStatus,
  type ServeSessionAgentTaskStatus,
  type ServeSessionMonitorTaskStatus,
  type ServeSessionProcessTaskLifecycleStatus,
  type ServeSessionShellTaskStatus,
  type ServeSessionSupportedCommandsStatus,
  type ServeSessionTaskLifecycleStatus,
  type ServeSessionTaskStatus,
  type ServeSessionTasksStatus,
  type ServeSkillLevel,
  type ServeStatus,
  type ServeStatusCell,
  type ServeWorkspaceEnvStatus,
  type ServeWorkspaceMcpServerStatus,
  type ServeWorkspaceMcpStatus,
  type ServeWorkspacePreflightStatus,
  type ServeWorkspaceProviderCurrent,
  type ServeWorkspaceProviderModel,
  type ServeWorkspaceProviderStatus,
  type ServeWorkspaceProvidersStatus,
  type ServeWorkspaceSkillStatus,
  type ServeWorkspaceSkillsStatus,
  type ServeHookConfig,
  type ServeHookEntry,
  type ServeHookEventMeta,
  type ServeHookMatcherKind,
  type ServeHookSource,
  type ServeSessionHooksStatus,
  type ServeWorkspaceHooksStatus,
  type ServeExtensionCapabilities,
  type ServeExtensionEntry,
  type ServeExtensionInstallType,
  type ServeExtensionOriginSource,
  type ServeWorkspaceExtensionsStatus,
} from '@qwen-code/acp-bridge/status';
export {
  ENV_NONSECRET_VARS,
  ENV_PROXY_VARS,
  ENV_SECRET_VARS,
  buildEnvStatusFromProcess,
} from './env-snapshot.js';
export {
  bearerAuth,
  createMutationGate,
  denyBrowserOriginCors,
  hostAllowlist,
  type CreateMutationGateDeps,
  type MutationGateOptions,
} from './auth.js';
export {
  createAcpSessionBridge,
  createHttpAcpBridge,
  defaultSpawnChannelFactory,
  // #4297 fold-in 1 (16:32:44-round S2): export every typed error
  // class that `sendBridgeError` matches via `instanceof`. External
  // embeds that want to recognize these errors (parallel to how
  // they already match `WorkspaceInitConflictError` /
  // `SessionNotFoundError`) need them on the public barrel; without
  // this they have to deep-import `./acp-session-bridge.js`.
  //
  // 日本語
  // #4297 の取り込み 1（16:32:44 ラウンドの S2）: `sendBridgeError` が `instanceof` で照合する
  // 型付きエラークラスをすべてエクスポートする。これらのエラーを識別したい外部の組み込み利用者
  // （既に `WorkspaceInitConflictError` / `SessionNotFoundError` を照合しているのと同様に）には
  // 公開バレル上にこれらが必要で、無いと `./acp-session-bridge.js` を直接深く import しなければならない。
  McpServerNotFoundError,
  McpServerRestartFailedError,
  SessionNotFoundError,
  SessionShellClientRequiredError,
  SessionShellDisabledError,
  WorkspaceInitConflictError,
  WorkspaceInitPathEscapeError,
  WorkspaceInitSymlinkError,
  WorkspaceInitRaceError,
  type AcpChannel,
  type AcpSessionBridge,
  type BridgeOptions,
  type BridgeSession,
  type BridgeSpawnRequest,
  type ChannelFactory,
  type HttpAcpBridge,
} from './acp-session-bridge.js';
export {
  EventBus,
  EVENT_SCHEMA_VERSION,
  type BridgeEvent,
  type SubscribeOptions,
} from '@qwen-code/acp-bridge/eventBus';
export { createInMemoryChannel } from '@qwen-code/acp-bridge/inMemoryChannel';
