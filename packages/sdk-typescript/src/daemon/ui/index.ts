/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// daemon/ui/ 配下の機能（デーモンイベントを UI 向けに正規化する normalizer、トランスクリプトの
// 状態管理 transcript/store、ツール表示 toolPreview、各種レンダラー render/terminal、
// 適合性テスト conformance、フック/実行/ツールのライフサイクル集計など）をまとめて
// 再エクスポートするバレル（barrel）ファイル。ロジックは持たない。
// SDK 利用者（web-shell など）は個々のファイルではなくここ（さらに上位の daemon/index.ts）から import する。
// `isSensitiveKey as isDaemonUiSensitiveKey` のように `as` で公開名を変えているものがある
// （汎用的な名前が他の export と衝突しないよう接頭辞を付けている）。
// `export type { ... }` は型だけの再エクスポートで、実行時の JavaScript には出力されない。
export {
  extractServerTimestamp,
  normalizeDaemonEvent,
  getSessionUpdatePayload,
} from './normalizer.js';
export {
  createDaemonToolPreview,
  createDaemonToolResultPreview,
} from './toolPreview.js';
export {
  appendLocalUserTranscriptMessage,
  createDaemonTranscriptState,
  estimateDaemonTranscriptBlockBytes,
  formatBlockTimestamp,
  findDaemonRewindUserBlock,
  isDaemonRewindUserBlock,
  isSubagentChildBlock,
  isTaskExecutionMode,
  isTrimmedPermissionBlockId,
  isTrimmedToolBlockId,
  rebuildDaemonTranscriptBlockIndex,
  reduceDaemonTranscriptEvents,
  selectApprovalMode,
  selectCurrentTool,
  selectLastFollowupSuggestion,
  selectPendingPermissionBlocks,
  selectSubagentChildBlocks,
  selectToolProgress,
  selectTranscriptBlocks,
  selectTranscriptBlocksOrderedByEventId,
  selectUnrecognizedDiagnostics,
  UNRECOGNIZED_DIAGNOSTICS_LIMIT,
} from './transcript.js';
export { createDaemonTranscriptStore } from './store.js';
export { DAEMON_GOAL_STATUS_SENTINEL_PREFIX } from './sentinels.js';
export {
  daemonUiEventToTerminalText,
  transcriptBlockToTerminalText,
} from './terminal.js';
export {
  daemonBlockToHtml,
  daemonBlockToMarkdown,
  daemonBlockToPlainText,
  daemonToolPreviewToMarkdown,
} from './render.js';
export type { DaemonHtmlRenderOptions, DaemonRenderOptions } from './render.js';
export {
  DAEMON_UI_CONFORMANCE_FIXTURES,
  runAdapterConformanceSuite,
} from './conformance.js';
export type {
  ConformanceFailure,
  ConformanceSuiteResult,
  DaemonUiAdapterUnderTest,
  DaemonUiConformanceFixture,
  RunConformanceOptions,
} from './conformance.js';
export {
  extractContentPart,
  extractTranscriptTiming,
  getOutputText,
  isSensitiveKey as isDaemonUiSensitiveKey,
  redactSensitiveFields as redactDaemonUiSensitiveFields,
  sanitizeTerminalText,
  stringifyJson,
  stripOscSequences,
} from './utils.js';
export {
  DAEMON_PLAN_TOOL_CALL_ID,
  DAEMON_UI_DEBUG_REASONS,
  DAEMON_UI_UNRECOGNIZED_DIAGNOSTIC_REASONS,
  isUnrecognizedDiagnosticReason,
} from './types.js';
export type { DaemonUiContentPart } from './utils.js';
export type {
  DaemonLoopStop,
  DaemonShellTranscriptBlock,
  DaemonTranscriptTimingMeta,
  DaemonUserShellTranscriptBlock,
  DaemonPermissionTranscriptBlock,
  DaemonStatusTranscriptBlock,
  DaemonInputAnnotation,
  DaemonInputReference,
  DaemonInputReferenceAnnotation,
  DaemonInputSourceAnnotation,
  DaemonResourceLink,
  DaemonTextTranscriptBlock,
  DaemonTextDeltaMeta,
  DaemonToolPreview,
  DaemonToolResultPreview,
  DaemonTodoListPreview,
  DaemonTranscriptTodoItem,
  DaemonToolTranscriptBlock,
  DaemonTranscriptBlock,
  DaemonTranscriptBlockChangeSummary,
  DaemonTranscriptBlockKind,
  DaemonTranscriptQuestion,
  DaemonTranscriptQuestionOption,
  DaemonTranscriptReducerOptions,
  DaemonTranscriptSidechannelState,
  DaemonTranscriptState,
  DaemonTranscriptStore,
  DaemonTranscriptTruncationDetail,
  DaemonTurnUsage,
  DaemonUnrecognizedDiagnostic,
  DaemonUnrecognizedDiagnosticReason,
  // Chat-stream events
  // チャットストリームのイベント（テキスト・ツール更新・許可要求など、会話本体の流れ）
  DaemonUiAssistantDoneEvent,
  DaemonUiDebugReason,
  DaemonUiErrorEvent,
  DaemonUiEvent,
  DaemonUiEventBase,
  DaemonUiEventType,
  DaemonUiModelChangedEvent,
  DaemonUiPermissionOption,
  DaemonUiPermissionRequestEvent,
  DaemonUiPermissionResolvedEvent,
  DaemonUiSessionActions,
  DaemonUiShellOutputEvent,
  DaemonUiStatusEvent,
  DaemonUiTextEvent,
  DaemonUiUserResourceLinkEvent,
  DaemonUiToolUpdateEvent,
  DaemonUiToolProvenance,
  // Session-meta events
  // セッションのメタ情報に関するイベント（タイトル・承認モード・利用可能コマンドの変更など）
  DaemonUiSessionMetadataChangedEvent,
  DaemonUiSessionSourceChangedEvent,
  DaemonUiSessionSubSessionTaskChangedEvent,
  DaemonUiSessionApprovalModeChangedEvent,
  DaemonUiSessionAvailableCommandsEvent,
  DaemonUiStateResyncRequiredEvent,
  DaemonUiReplayCompleteEvent,
  DaemonUiPromptCancelledEvent,
  // Daemon assist push (server-side ghost-text suggestion)
  // デーモンからのアシスト通知（サーバー側で生成する、入力欄の薄字の候補 ghost-text）
  DaemonUiFollowupSuggestionEvent,
  // Workspace events
  // ワークスペース全体のイベント（メモリ・エージェント・設定・MCP サーバーの変更など）
  DaemonUiWorkspaceMemoryChangedEvent,
  DaemonUiWorkspaceAgentChangedEvent,
  DaemonUiWorkspaceToolToggledEvent,
  DaemonUiWorkspaceSettingsChangedEvent,
  DaemonUiTrustChangeRequestedEvent,
  DaemonUiWorkspaceInitializedEvent,
  DaemonUiGithubSetupCompletedEvent,
  DaemonUiMcpBudgetWarningEvent,
  DaemonUiMcpChildRefusedEvent,
  DaemonUiMcpServerRestartedEvent,
  DaemonUiMcpServerRestartRefusedEvent,
  DaemonUiMcpServerChangedEvent,
  // Auth device-flow events
  // 認証のデバイスフロー（別端末のブラウザでコードを入力して認可する OAuth 方式）のイベント
  DaemonUiAuthDeviceFlowEvent,
  DaemonUiAuthDeviceFlowStartedEvent,
  DaemonUiAuthDeviceFlowThrottledEvent,
  DaemonUiAuthDeviceFlowAuthorizedEvent,
  DaemonUiAuthDeviceFlowFailedEvent,
  DaemonUiAuthDeviceFlowCancelledEvent,
  NormalizeDaemonEventOptions,
} from './types.js';

export {
  parseHookLifecycle,
  extractHookLifecycle,
  createHookLifecycleState,
  reduceHookLifecycle,
  summarizeHookExecutions,
} from './hook-lifecycle.js';
export type {
  HookLifecycleOutcome,
  HookLifecycleSource,
  HookLifecycleBase,
  HookLifecycleEvent,
  HookExecutionEntry,
  HookLifecycleState,
  HookLifecycleSummary,
  HookTurnPage,
} from './hook-lifecycle.js';

export {
  createExecutionLifecycleState,
  extractExecutionLifecycle,
  reduceExecutionLifecycle,
} from './execution-lifecycle.js';
export type {
  DaemonExecutionLifecycle,
  ExecutionLifecycleEntry,
  ExecutionLifecycleState,
} from './execution-lifecycle.js';

export {
  createToolLifecycleState,
  extractToolLifecycle,
  reduceToolLifecycle,
} from './tool-lifecycle.js';
export type {
  DaemonToolLifecycle,
  ToolLifecycleEntry,
  ToolLifecycleState,
} from './tool-lifecycle.js';
