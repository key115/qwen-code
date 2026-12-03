/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Barrel export for the attachments module.
 *
 * The attachment pipeline provides per-request context injection for the
 * LLM. Generators produce attachments at turn boundaries, and transcript
 * persistence retains them so resume and fork preserve ordered session state.
 * Provider normalization decides which attachment types contribute model
 * context.
 *
 * Primary API:
 *   - getAttachmentMessages() — collects AttachmentMessage array per turn
 *   - normalizeAttachmentsForAPI() — converts attachments to provider messages
 *   - createAttachmentMessage() — factory for AttachmentMessage
 *   - createAttachmentContext() — factory for AttachmentToolUseContext
 *
 * Types:
 *   - Attachment — discriminated union of all ~66 attachment variants
 *   - AttachmentMessage — transcript-level container (uuid + timestamp)
 *   - AttachmentToolUseContext — dependency injection for generators
 *
 * 日本語
 * attachments モジュールのバレル（barrel）エクスポート。
 *
 * 添付パイプラインは、LLM へのリクエストごとに文脈を注入する仕組みを提供する。
 * ジェネレーターがターンの境界で添付を生成し、トランスクリプトの永続化がそれを保持するので、
 * 再開（resume）やフォーク（fork）でもセッション状態が順序どおりに保たれる。
 * どの種類の添付がモデルの文脈に寄与するかは、プロバイダー向け正規化（normalize）が決める。
 *
 * 主要 API:
 *   - getAttachmentMessages() — ターンごとに AttachmentMessage の配列を集める
 *   - normalizeAttachmentsForAPI() — 添付をプロバイダー向けメッセージに変換する
 *   - createAttachmentMessage() — AttachmentMessage のファクトリー
 *   - createAttachmentContext() — AttachmentToolUseContext のファクトリー
 *
 * 型:
 *   - Attachment — 約 66 種類の添付をまとめた判別共用体（discriminated union）
 *   - AttachmentMessage — トランスクリプト上の入れ物（uuid ＋ タイムスタンプ）
 *   - AttachmentToolUseContext — ジェネレーターへの依存性注入（dependency injection）用コンテキスト
 */

// 【補足】このファイルの役割:
// - attachments/ 配下の公開 API をまとめて再エクスポートする入口（バレルファイル）。
//   外部からは `.../attachments/index.js` だけを import すれば済むようにしている。
// - 実装は持たない。`export type { ... }` は型だけの再エクスポートで、コンパイル後の
//   JavaScript からは消える（verbatimModuleSyntax 下では型と値の export を区別する必要がある）。
// - 「判別共用体」とは、共通の `type` プロパティ（例: 'file'、'plan_mode'）の値で
//   どの添付クラスかを判別できるユニオン型のこと。Java の sealed interface ＋ switch に近い。

// Core types
// コアとなる型
export type {
  Attachment,
  AttachmentMessage,
  AttachmentToolUseContext,
  AttachmentExternalContext,
  QueuedCommand,
  // Hook sub-union (precise)
  // フック関連の部分ユニオン型（精密な型の絞り込み用）
  HookAttachment,
  // Agent swarms
  // エージェント群（スウォーム）
  SubagentProgressEntry,
} from './types.js';
export {
  // File & Content
  // ファイルとコンテンツ
  FileAttachment,
  ImageFileAttachment,
  InvalidImageFileAttachment,
  AlreadyReadFileAttachment,
  CompactFileReferenceAttachment,
  PDFReferenceAttachment,
  PDFFileAttachment,
  EditedTextFileAttachment,
  EditedImageFileAttachment,
  DirectoryAttachment,
  // Memory system
  // メモリシステム
  RelevantMemoriesAttachment,
  CurrentSessionMemoryAttachment,
  PlanFileReferenceAttachment,
  // Skills
  // スキル
  SkillListingAttachment,
  InvokedSkillsAttachment,
  // Mode & State
  // モードと状態
  PlanModeAttachment,
  PlanModeReentryAttachment,
  PlanModeExitAttachment,
  GoalStateAttachment,
  TurnBudgetGuidanceAttachment,
  TurnBudgetExhaustedAttachment,
  RemainingTurnsAttachment,
  AdditionalTurnsAttachment,
  AutoModeAttachment,
  AutoModeExitAttachment,
  VerifyPlanReminderAttachment,
  // System & State
  // システムと状態
  EnvironmentAttachment,
  SessionContextAttachment,
  DateChangeAttachment,
  CriticalSystemReminderAttachment,
  StreamInterruptionAttachment,
  WorkflowKeywordRequestAttachment,
  UltraEffortEnterAttachment,
  UltraEffortExitAttachment,
  TokenUsageAttachment,
  CompactionReminderAttachment,
  // Queue & Commands
  // キューとコマンド
  QueuedCommandAttachment,
  // Task & Agent
  // タスクとエージェント
  TaskReminderAttachment,
  TodoReminderAttachment,
  AgentMentionAttachment,
  PeerMentionAttachment,
  AgentListingDeltaAttachment,
  // System Deltas
  // システムの差分通知
  McpInstructionsDeltaAttachment,
  McpLazyToolsDeltaAttachment,
  McpResourceAttachment,
  // Hook outputs (simplified)
  // フックの出力（簡略版）
  HookOutputAttachment,
  HookBlockingErrorAttachment,
  HookNonBlockingErrorAttachment,
  HookErrorDuringExecutionAttachment,
  HookSuccessAttachment,
  HookCancelledAttachment,
  HookStoppedContinuationAttachment,
  HookSystemMessageAttachment,
  HookPermissionDecisionAttachment,
  TeamContextAttachment,
  // Post-compact restore
  // コンパクション後の復元
  PostCompactRestoredFilesAttachment,
} from './types.js';
export { BaseAttachment } from './models/base-attachment.js';
export type {
  SessionContext,
  SessionContextInput,
  SessionContextReason,
} from './models/session-context-attachment.js';
export { restoreAttachment } from './transcript-conversion.js';

// Factory
// ファクトリー
export { createAttachmentMessage } from './factory.js';
export {
  restoreAttachmentTranscriptState,
  restoreInvokedSkillsFromTranscript,
  snapshotAttachmentDeltaState,
} from './transcript-state.js';

// Error isolation
// エラーの隔離
export { maybe, withTimeout } from './maybe.js';

// Normalization
// 正規化（プロバイダー向けメッセージへの変換）
export {
  normalizeAttachmentForAPI,
  normalizeAttachmentsForAPI,
} from './normalize.js';

// Main aggregators
// メインの集約関数
export {
  getAttachments,
  getAttachmentMessages,
  createAttachmentContext,
  type GetAttachmentsOptions,
} from './get-attachments.js';

// Individual generators (exported for testing and advanced use)
// 個別のジェネレーター（テストや高度な用途向けに公開）
export {
  processAtMentionedFiles,
  getChangedFiles,
  generateFileAttachment,
  parseAtMentionedPaths,
} from './generators/file-generators.js';

export {
  getSkillListingConfig,
  getSkillListingAttachments,
  resetSkillListingState,
  buildInvokedSkillsAttachment,
  type SkillListingConfig,
} from './generators/skill-generators.js';

export {
  getDateChangeAttachments,
  getCriticalSystemReminderAttachment,
  getTokenUsageAttachment,
  getCompactionReminderAttachment,
} from './generators/system-generators.js';
export { getEnvironmentAttachments } from './generators/environment-generators.js';
export { getSessionContextAttachments } from './generators/session-context-generators.js';

export {
  containsStandaloneUltracode,
  findStandaloneUltracodeRanges,
  getWorkflowKeywordReminderAttachments,
  type UltracodeKeywordRange,
} from './generators/workflow-generators.js';

export {
  getUltraEffortAttachments,
  ULTRA_EFFORT_ATTACHMENT_CONFIG,
} from './generators/auto-mode-generators.js';

// Memory generators
// メモリのジェネレーター
export {
  seedStaticMemoryPaths,
  getRelevantMemoriesAttachments,
} from './generators/memory-generators.js';
export { seedStartupStaticMemoryFileReadState } from './startup-memory-read-state.js';

// Plan mode generators
// プランモードのジェネレーター
export {
  getPlanModeAttachments,
  getPlanModeReentryAttachment,
  getPlanModeExitAttachment,
  getPlanModeInterTurnAttachment,
  getVerifyPlanReminderAttachment,
  PLAN_MODE_ATTACHMENT_CONFIG,
} from './generators/plan-generators.js';

// Hook output generator
// フック出力のジェネレーター
export {
  drainHookOutputAttachments,
  enqueueHookOutput,
} from './generators/hook-generators.js';

// Team / agent swarm generators
// チーム／エージェント群のジェネレーター
export { getTeamContextAttachment } from './generators/team-generators.js';

// Post-compact restore generator
// コンパクション後の復元ジェネレーター
export {
  drainPostCompactRestoreAttachments,
  drainPostCompactPlanAttachment,
} from './generators/restore-generators.js';

// MCP instructions delta generator
// MCP instructions の差分ジェネレーター
export {
  getMcpInstructionsDeltaAttachments,
  resetMcpInstructionsDeltaState,
} from './generators/mcp-generators.js';

// Lazy MCP system-reminder generator
// MCP 遅延読み込み用 system-reminder のジェネレーター
export {
  getLazyMcpReminderAttachments,
  resetLazyMcpReminderState,
} from './generators/mcp-lazy-generator.js';

// Agent listing delta generator
// エージェント一覧の差分ジェネレーター
export {
  getAvailableAgentTypeNames,
  getAgentListingDeltaAttachments,
  resetAgentListingDeltaState,
} from './generators/agent-generators.js';

// Compact recovery generators
// コンパクションからの回復用ジェネレーター
export {
  createPlanAttachmentIfNeeded,
  createSkillAttachmentIfNeeded,
} from './generators/compact-generators.js';
export type { InvokedSkillRecord } from './generators/compact-generators.js';
