/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: telemetry モジュールの公開窓口（バレルファイル / barrel file）。
// telemetry/ 配下の各ファイル（loggers.ts: イベントログ送信、metrics.ts: メトリクス、
// session-tracing.ts: スパン、sdk.ts: OpenTelemetry SDK の初期化・終了、daemon-*.ts: デーモン用計装、
// detailed-span-attributes.ts: 機密を含みうる詳細スパン属性 など）から、外部に見せる API だけを再エクスポートする。
// packages/core/src/index.ts が `export * from './telemetry/index.js'` で丸ごと公開し、
// config/config.ts・agents/arena/ArenaManager.ts・tools/agent/agent.ts などもここから import する。
// 【補足】Java の package 単位の public API に相当するが、ESM では明示的な再エクスポート（export { ... } from）で表現する。

// 【補足】テレメトリの送信先。LOCAL はローカルの OTLP コレクター等、GCP は Google Cloud（Cloud Trace /
// Monitoring / Logging）への直接送信。値は settings や環境変数の文字列と対応する
// （telemetry/config.ts の parseTelemetryTargetValue() で正規化される）。
export enum TelemetryTarget {
  GCP = 'gcp',
  LOCAL = 'local',
}

// 【補足】既定値: 送信先は LOCAL、OTLP エンドポイントは localhost の gRPC 標準ポート 4317。
const DEFAULT_TELEMETRY_TARGET = TelemetryTarget.LOCAL;
const DEFAULT_OTLP_ENDPOINT = 'http://localhost:4317';

export { DEFAULT_TELEMETRY_TARGET, DEFAULT_OTLP_ENDPOINT };
export {
  DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH,
  SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH_LIMIT,
  isValidSensitiveSpanAttributeMaxLength,
} from './constants.js';
export {
  initializeTelemetry,
  shutdownTelemetry,
  forceFlushMetrics,
  refreshSessionContext,
  isTelemetrySdkInitialized,
} from './sdk.js';
export {
  resolveTelemetrySettings,
  parseBooleanEnvFlag,
  parseTelemetryTargetValue,
  resolveUsageStatisticsEnabled,
  resolveExtensionTelemetryProxy,
} from './config.js';
export {
  logStartSession,
  logSessionEnd,
  logUserPrompt,
  logUserRetry,
  logToolCall,
  logApiRequest,
  logApiError,
  logApiCancel,
  logApiResponse,
  logFlashFallback,
  logGoalState,
  logSlashCommand,
  logConversationFinishedEvent,
  logKittySequenceOverflow,
  logChatCompression,
  logToolOutputTruncated,
  logExtensionEnable,
  logExtensionInstallEvent,
  logExtensionUninstall,
  logExtensionDisable,
  logExtensionUpdateEvent,
  logRipgrepFallback,
  logRipgrepRuntimeRecovery,
  logNextSpeakerCheck,
  logAuth,
  logSkillLaunch,
  recordSkillInvocation,
  logUserFeedback,
  logArenaSessionStarted,
  logArenaAgentCompleted,
  logArenaSessionEnded,
  logMemoryExtract,
  logMemoryDream,
  logMemoryRecall,
  logMemoryRecallDelivery,
  logMemorySearch,
  logMemoryMigration,
  logMemoryRecallModeTransition,
} from './loggers.js';
export type {
  SlashCommandEvent,
  ChatCompressionEvent,
  GoalStateEvent,
  GoalStateEventCause,
} from './types.js';
export {
  SlashCommandStatus,
  EndSessionEvent,
  UserPromptEvent,
  UserRetryEvent,
  ApiRequestEvent,
  ApiErrorEvent,
  ApiResponseEvent,
  ApiCancelEvent,
  FlashFallbackEvent,
  StartSessionEvent,
  ToolCallEvent,
  ConversationFinishedEvent,
  KittySequenceOverflowEvent,
  ToolOutputTruncatedEvent,
  RipgrepFallbackEvent,
  RipgrepRuntimeRecoveryEvent,
  NextSpeakerCheckEvent,
  AuthEvent,
  SkillLaunchEvent,
  UserFeedbackEvent,
  UserFeedbackRating,
  makeArenaSessionStartedEvent,
  makeArenaAgentCompletedEvent,
  makeArenaSessionEndedEvent,
  MemoryExtractEvent,
  MemoryDreamEvent,
  MemoryRecallEvent,
  MemoryRecallDeliveryEvent,
  MemorySearchEvent,
  MemoryMigrationEvent,
  MemoryRecallModeTransitionEvent,
} from './types.js';
export {
  makeSlashCommandEvent,
  makeChatCompressionEvent,
  makeGoalStateEvent,
  GOAL_STATE_EVENT_CAUSES,
} from './types.js';
export {
  goalStateEventFromSnapshot,
  isGoalStateEventCause,
} from './goal-events.js';
export type {
  ArenaSessionStartedEvent,
  ArenaAgentCompletedEvent,
  ArenaSessionEndedEvent,
  ArenaSessionEndedStatus,
  ArenaAgentCompletedStatus,
} from './types.js';
export type { TelemetryEvent } from './types.js';
export { SpanStatusCode, ValueType } from '@opentelemetry/api';
export { SemanticAttributes } from '@opentelemetry/semantic-conventions';
export * from './uiTelemetry.js';
export * from './api-activity-tracker.js';
export {
  // Core metrics functions
  // 基本メトリクスの記録関数
  recordToolCallMetrics,
  recordToolExecutionMetrics,
  recordTokenUsageMetrics,
  recordApiResponseMetrics,
  recordApiErrorMetrics,
  recordFileOperationMetric,
  recordInvalidChunk,
  recordContentRetry,
  recordContentRetryFailure,
  recordApiRetry,
  // Performance monitoring functions
  // パフォーマンス監視の関数
  recordStartupPerformance,
  recordMemoryUsage,
  recordCpuUsage,
  recordToolQueueDepth,
  recordToolExecutionBreakdown,
  recordTokenEfficiency,
  recordApiRequestBreakdown,
  recordPerformanceScore,
  recordPerformanceRegression,
  recordBaselineComparison,
  isPerformanceMonitoringActive,
  // Arena metrics functions
  // Arena（複数モデルを並行実行して結果を比較する機能）のメトリクス関数
  recordArenaSessionStartedMetrics,
  recordArenaAgentCompletedMetrics,
  recordArenaSessionEndedMetrics,
  recordGoalStateMetrics,
  // Auto-Memory metrics functions
  // 自動メモリ（Auto-Memory）機能のメトリクス関数
  recordMemoryExtractMetrics,
  recordMemoryDreamMetrics,
  recordMemoryRecallMetrics,
  recordChannelMemoryRecallMetrics,
  recordMemoryRecallDeliveryMetrics,
  // Performance monitoring types
  // パフォーマンス監視用の型（列挙）
  PerformanceMetricType,
  MemoryMetricType,
  ToolExecutionPhase,
  ApiRequestPhase,
  FileOperation,
} from './metrics.js';
export { QwenLogger } from './qwen-logger/qwen-logger.js';
export { sanitizeHookName } from './sanitize.js';
export {
  startInteractionSpan,
  endInteractionSpan,
  withInteractionSpan,
  startLLMRequestSpan,
  endLLMRequestSpan,
  startToolSpan,
  endToolSpan,
  runInToolSpanContext,
  startToolExecutionSpan,
  endToolExecutionSpan,
  startToolBlockedOnUserSpan,
  endToolBlockedOnUserSpan,
  startHookSpan,
  endHookSpan,
  startSubagentSpan,
  endSubagentSpan,
  runInSubagentSpanContext,
  getActiveInteractionSpan,
  recordInteractionActivity,
  truncateSpanError,
} from './session-tracing.js';
export type {
  StartInteractionOptions,
  StartLLMRequestSpanOptions,
  EndInteractionOptions,
  InteractionSpanResultStatus,
  LLMRequestMetadata,
  ToolSpanMetadata,
  ToolBlockedDecision,
  ToolBlockedSource,
  HookEvent,
  StartHookSpanOptions,
  HookSpanMetadata,
  SubagentInvocationKind,
  SubagentStatus,
  StartSubagentSpanOptions,
  SubagentSpanMetadata,
} from './session-tracing.js';
export type { TelemetryRuntimeConfig } from './runtime-config.js';
export {
  DAEMON_TRACEPARENT_META_KEY,
  DAEMON_TRACESTATE_META_KEY,
  addDaemonRequestAttribute,
  captureDaemonTelemetryContext,
  createDaemonBridgeTelemetry,
  emitDaemonLog,
  extractDaemonHttpTraceContext,
  extractDaemonTraceContext,
  extractInboundTraceId,
  hashDaemonWorkspace,
  injectDaemonTraceContext,
  recordDaemonError,
  recordDaemonHttpResponse,
  runWithDaemonTelemetryContext,
  withDaemonBridgeSpan,
  withDaemonRequestSpan,
  withDaemonSpan,
  type DaemonBridgeTelemetryMetrics,
  type DaemonRequestSpanOptions,
} from './daemon-tracing.js';
export {
  initializeDaemonMetrics,
  registerDaemonGaugeCallbacks,
  recordDaemonHttpRequest,
  recordDaemonSessionLifecycle,
  recordDaemonChannelLifecycle,
  recordDaemonPromptQueueWait,
  recordDaemonPromptDuration,
  recordDaemonBridgeError,
  recordDaemonCancel,
  recordDaemonPipeMessage,
} from './daemon-metrics.js';
export type {
  DaemonGaugeCallbacks,
  DaemonPipeDirection,
} from './daemon-metrics.js';
export {
  startEventLoopLagMonitor,
  type EventLoopLagMonitor,
  type EventLoopLagMonitorOptions,
  type EventLoopLagSnapshot,
} from './event-loop-lag.js';
export {
  registerDaemonEventLoopLagGauge,
  registerAcpEventLoopLagGauge,
} from './event-loop-lag-metrics.js';
export {
  addAgentInputMessageAttributes,
  addAgentOutputMessageAttributes,
  AgentOutputMessageCapture,
  addUserPromptAttributes,
  addSystemPromptAttributes,
  addToolSchemaAttributes,
  addModelOutputAttributes,
  addToolInputAttributes,
  addToolResultAttributes,
  addToolArgumentsAttributes,
  addToolCallResultAttributes,
  areSensitiveSpanAttributesEnabled,
  truncateContent,
} from './detailed-span-attributes.js';
export { getTraceContext, formatTraceparent } from './trace-context.js';
export type { TraceContext } from './trace-context.js';
