/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: protocol/ モジュールの公開窓口（barrel file）。CLI と SDK / 外部ホストが
// やり取りするメッセージ形式（wire protocol: 1 行 1 JSON の JSONL）の型・スキーマ、会話記録（transcript）の型と
// 変換関数、プロバイダー向けリクエスト変換をまとめて再エクスポートする。
// packages/harness/core/src/index.ts が `export * from './protocol/index.js'` で丸ごと公開している。
// 「Schema」で終わる名前は実行時の検証スキーマ（zod ライブラリ）、`type X` は型のみのエクスポート
// （コンパイル後の JS には残らない。Java には無い区別）。

// CLI's current JSONL wire protocol declaration.
// CLI が現在対応している JSONL ワイヤープロトコルのバージョン宣言。
// 【補足】SDK など接続相手との互換性確認に使う。プロトコルを変更したらここを上げる。
export const WIRE_PROTOCOL_VERSION = '1.5.0' as const;

export type { WireProtocolVersion } from './wire/version.js';
export type { SlashCommand } from './wire/index.js';

// MCP wire types
// MCP（Model Context Protocol: 外部ツールサーバー接続の標準）関連のワイヤー型
export type {
  McpStdioServerConfig,
  McpSSEServerConfig,
  McpHttpServerConfig,
  McpSdkServerConfig,
  McpClaudeAIProxyServerConfig,
  McpServerConfigForProcessTransport,
  McpServerStatus,
  McpServerStatusConfig,
  McpSetServersResult,
  OAuthToken,
} from './wire/index.js';

// MCP status schema
// MCP サーバー状態のスキーマ（と、トークン使用量を公開してよいかの判定関数）
export { mcpServerStatusSchema } from './schemas/mcp-status.js';
export { shouldExposeTokenUsage } from './token-usage-visibility.js';

// Control protocol envelope schemas
// 制御プロトコルのエンベロープ（外枠）スキーマ
// 【補足】制御プロトコル = SDK ⇔ CLI 間の「リクエスト/レスポンス」型のやり取り（初期化、権限確認、
// モデル変更、中断など）。通常の会話メッセージとは別系統で、request_id で対応付けられる。
export {
  SDKControlRequestEnvelopeSchema,
  SDKControlResponseEnvelopeSchema,
  SDKControlCancelRequestSchema,
  SDKKeepAliveSchema,
} from './schemas/control.js';

// Control protocol types
// 制御プロトコルの各リクエスト/レスポンス型
export type {
  SDKControlRequest,
  SDKControlResponse,
  SDKControlCancelRequest,
  SDKControlInterruptRequest,
  SDKControlPermissionRequest,
  SDKControlInitializeRequest,
  SDKControlSetPermissionModeRequest,
  SDKControlSetModelRequest,
  QoderModelPurpose,
  SDKControlSetMaxThinkingTokensRequest,
  SDKControlMcpStatusRequest,
  SDKControlGetContextUsageRequest,
  SDKControlAccountInfoRequest,
  SDKHookCallbackRequest,
  SDKControlMcpMessageRequest,
  SDKControlRewindFilesRequest,
  SDKControlCancelAsyncMessageRequest,
  SDKControlSeedReadStateRequest,
  SDKControlMcpSetServersRequest,
  SDKControlReloadPluginsRequest,
  SDKControlMcpReconnectRequest,
  SDKControlMcpToggleRequest,
  SDKControlApplyFlagSettingsRequest,
  SDKControlGetSettingsRequest,
  SDKControlElicitationRequest,
  SDKControlStopTaskRequest,
  SDKControlEndSessionRequest,
  SDKControlChannelEnableRequest,
  SDKControlMcpInjectTokenRequest,
  SDKControlMcpAuthenticateRequest,
  SDKControlMcpAuthenticateResponse,
  SDKControlMcpOAuthCallbackUrlRequest,
  SDKControlMcpClearAuthRequest,
  SDKControlRequestInner,
  SDKControlInitializeResponse,
  SDKControlGetContextUsageResponse,
  SDKControlReloadPluginsResponse,
  SDKControlMcpStatusResponse,
  SDKControlMcpSetServersResponse,
  SDKKeepAliveMessage,
  StdoutMessage,
  ControlMcpServerConfig,
  // Hooks (core has its own HookInput interface — don't re-export
  // protocol's HookInput here to avoid name collision; wire type lives
  // in ./wire/hooks.ts)
  // Hooks（core には独自の HookInput インターフェースがあるので、名前の衝突を避けるため protocol 側の
  // HookInput はここでは再エクスポートしない。ワイヤー型は ./wire/hooks.ts にある）
  HookEvent,
  HookJSONOutput,
  SyncHookJSONOutput,
  AsyncHookJSONOutput,
  // Agents (core has its own AgentDefinition / AgentMcpServerSpec —
  // intentionally not re-exported; AgentInfo is wire-only and unique)
  // Agents（core には独自の AgentDefinition / AgentMcpServerSpec があるため意図的に再エクスポートしない。
  // AgentInfo はワイヤー専用で名前の重複もない）
  AgentInfo,
} from './wire/index.js';

// Utility
// ユーティリティ（スキーマを初回利用時に遅延生成するヘルパー）
export { lazySchema } from './utils/lazySchema.js';

// Common schemas & types
// 共通のスキーマと型
export {
  // Placeholder schemas
  // プレースホルダー（中身を厳密に検証しない仮置きの）スキーマ
  APIUserMessagePlaceholder,
  APIAssistantMessagePlaceholder,
  RawMessageStreamEventPlaceholder,
  UUIDPlaceholder,
  NonNullableUsagePlaceholder,
  // Value schemas
  // 値のスキーマ
  ModelUsageSchema,
  ApiKeySourceSchema,
  PermissionModeSchema,
  FastModeStateSchema,
  SDKAssistantMessageErrorSchema,
  SDKStatusSchema,
  SDKPermissionDenialSchema,
  SDKPermissionDeniedReasonTypeSchema,
  SDKToolDenialKindSchema,
  SDKToolNonExecutionKindSchema,
  SDKToolResultMetaSchema,
  PluginInfoSchema,
  // Inferred types
  // スキーマから推論（infer）された型
  type ModelUsage,
  type ApiKeySource,
  type PermissionMode,
  type FastModeState,
  type SDKAssistantMessageError,
  type SDKStatus,
  type SDKPermissionDenial,
  type SDKPermissionDeniedReasonType,
  type SDKToolDenialKind,
  type SDKToolNonExecutionKind,
  type SDKToolResultMeta,
  type PluginInfo,
  type NonNullableUsage,
  // Re-exported SDK types
  // 外部 SDK（Anthropic SDK の Beta 型）から再エクスポートする型
  type BetaRawMessageStreamEvent,
  type BetaMessage,
  type BetaUsage,
  type BetaStopReason,
} from './schemas/common.js';

// SDKMessage schemas & types
// SDKMessage（CLI が SDK へストリーム出力するメッセージ）のスキーマと型
export {
  // Core agentic loop schemas
  // エージェントループの中核（ユーザー/アシスタント発言、部分ストリーム、最終結果）のスキーマ
  SDKUserMessageSchema,
  SDKUserMessageReplaySchema,
  SDKAssistantMessageSchema,
  SDKPartialAssistantMessageSchema,
  SDKResultSuccessSchema,
  SDKResultErrorSchema,
  SDKResultMessageSchema,
  HostActionEventSchema,
  // System message schemas
  // システムメッセージ（状態変化・圧縮境界・API 再試行・hook・タスク進捗などの通知）のスキーマ
  SDKSystemMessageSchema,
  SDKArtifactUpdateMessageSchema,
  SDKAvailableModelsUpdateMessageSchema,
  SDKCommandsChangedMessageSchema,
  SDKStatusMessageSchema,
  SDKPermissionDeniedMessageSchema,
  SDKSessionStateChangedMessageSchema,
  SDKPlanModeSnapshotSchema,
  SDKPlanModeChangedMessageSchema,
  SDKSessionTitleChangedMessageSchema,
  SDKCompactBoundaryMessageSchema,
  SDKAPIRetryMessageSchema,
  SDKLocalCommandOutputMessageSchema,
  SDKHookStartedMessageSchema,
  SDKHookProgressMessageSchema,
  SDKHookResponseMessageSchema,
  SDKTaskNotificationMessageSchema,
  SDKTaskStartedMessageSchema,
  SDKTaskProgressMessageSchema,
  SDKTaskUpdatedMessageSchema,
  SDKBridgeStateMessageSchema,
  SDKFilesPersistedEventSchema,
  SDKElicitationCompleteMessageSchema,
  SDKSkillEvolutionMessageSchema,
  // Non-system message schemas
  // システム以外のメッセージのスキーマ
  SDKPromptSuggestionMessageSchema,
  SDKCommandLifecycleMessageSchema,
  SDKControlRequestProgressMessageSchema,
  // Union schema
  // 上記すべてをまとめたユニオンスキーマ
  SDKMessageSchema,
  // Inferred types
  // スキーマから推論された型
  type SDKUserMessage,
  type SDKUserMessageReplay,
  type SDKAssistantMessage,
  type SDKPartialAssistantMessage,
  type SDKResultSuccess,
  type SDKResultError,
  type SDKMessageOrigin,
  type SDKResultOrigin,
  type SDKResultMessage,
  type HostAction,
  type HostActionEvent,
  HOST_ACTIONS,
  type SDKSystemMessage,
  type SDKArtifactInfo,
  type SDKArtifactUpdateMessage,
  type SDKAvailableModelInfo,
  type SDKAvailableModelsUpdateMessage,
  type SDKCommandInfo,
  type SDKCommandsChangedMessage,
  type SDKStatusMessage,
  type SDKPermissionDeniedMessage,
  type SDKSessionStateChangedMessage,
  type SDKPlanModeSnapshot,
  type SDKPlanModeChangedMessage,
  type SDKGoalStatus,
  SDK_GOAL_STATUSES,
  type SDKGoalSnapshot,
  type SDKGoalUpdatedMessage,
  type SDKGoalClearedMessage,
  type SDKSessionTitleChangedMessage,
  type SDKCompactBoundaryMessage,
  type SDKAPIRetryMessage,
  type SDKLocalCommandOutputMessage,
  type SDKHookStartedMessage,
  type SDKHookProgressMessage,
  type SDKHookResponseMessage,
  type SDKTaskNotificationMessage,
  type SDKTaskStartedMessage,
  type SDKTaskProgressMessage,
  type SDKTaskUpdatedMessage,
  type SDKBridgeStateMessage,
  type SDKFilesPersistedEvent,
  type SDKElicitationCompleteMessage,
  type SDKSkillEvolutionMessage,
  type SDKAgentsMdSizeWarningMessage,
  SDKAgentsMdSizeWarningMessageSchema,
  type SDKPromptSuggestionMessage,
  type SDKCommandLifecycleMessage,
  type SDKControlRequestProgressMessage,
  type SDKMessage,
} from './schemas/sdk-message.js';

// Transcript runtime message types
// 会話記録（transcript）の実行時メッセージ型
// 【補足】AttachmentMessage は他モジュールの同名型と区別するため TranscriptAttachmentMessage という別名で公開する。
export {
  type Message,
  type MessageType,
  type MessageBase,
  type UserMessage,
  type AssistantMessage,
  type AssistantMessagePayload,
  type ThinkingBlock,
  type SystemMessage,
  type SystemSubtype,
  type ProgressMessage,
  type AttachmentMessage as TranscriptAttachmentMessage,
  type AttachmentType,
  type ToolUseSummaryMessage,
  type TombstoneMessage,
  type ContentBlockParam,
  type ToolResultBlockParam,
} from './transcript/message.js';

// Transcript JSONL entry types
// 会話記録ファイル（JSONL）の各行エントリの型（メッセージ、要約、タイトル、タグ、モード等）
export {
  type TranscriptMessage,
  type SummaryMessage,
  type CustomTitleEntry,
  type AiTitleEntry,
  type LastPromptEntry,
  type TagEntry,
  type SessionMode,
  type ModeEntry,
  type RuntimeConfigEntry,
  type ContentReplacementEntry,
  type TranscriptWorktreeSession,
  type Entry,
  isTranscriptMessage,
} from './transcript/entry.js';

// Transcript conversion helpers
// 会話記録メッセージとモデル入出力形式を相互変換するヘルパー
export {
  createAssistantMessage,
  modelMessageToAssistantPayload,
  modelInputToTranscriptBlock,
  transcriptInputToModelBlock,
  toolResultPartToTranscriptBlock,
  createUserMessage,
  createSyntheticUserCaveatMessage,
  createToolResultMessage,
  createSystemMessage,
  transcriptToMessage,
} from './transcript/conversions.js';

// Provider adapter — Anthropic runtime messages → provider-neutral requests
// プロバイダーアダプター — Anthropic 形式の実行時メッセージ → プロバイダー非依存のリクエストへ変換
export { normalizeMessagesForAPI, cloneUsage } from './provider/index.js';
