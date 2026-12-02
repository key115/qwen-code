/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サブエージェント実行ランタイムの公開 API を集めた「バレル（barrel）」
// モジュール。実装は持たず、agents/runtime/* などからの再エクスポートだけを行う。
// - packages/core/package.json の exports で `@qwen-code/qwen-code-core/subagentRuntime` として
//   公開されるサブパスのエントリポイント。
// - packages/cli/src/external-agents/codex-subagent-executor.ts や acp-subagent-executor.ts が、
//   core 全体（パッケージルート）を読み込まずに必要な型・値だけを import するために使う。
// - `export type { ... }` は型だけを再エクスポートする構文で、実行時の JS には何も残らない
//   （verbatimModuleSyntax 有効時は型と値の区別を明示する必要がある）。
export type {
  ExternalAgentExecutor,
  ExternalAgentExecutorParams,
  SubagentExecutor,
  SubagentExecutorCore,
} from './agents/runtime/subagent-executor.js';
export { renderSubagentSystemPrompt } from './agents/runtime/agent-core.js';
export { ContextState } from './agents/runtime/agent-headless.js';
export { AgentTerminateMode } from './agents/runtime/agent-types.js';
export type {
  AgentExternalInput,
  ModelConfig,
  PromptConfig,
  RunConfig,
  ToolConfig,
} from './agents/runtime/agent-types.js';
export type { SubagentExecutorSpec } from './subagents/types.js';
export { ToolConfirmationOutcome } from './tools/tools.js';
export type { ToolCallConfirmationDetails } from './tools/tools.js';
export type {
  AgentStatsSummary,
  ToolUsageStats,
} from './agents/runtime/agent-statistics.js';
export {
  AgentEventEmitter,
  AgentEventType,
} from './agents/runtime/agent-events.js';
export type {
  AgentApprovalRequestEvent,
  AgentApprovalResolvedEvent,
  AgentConfirmationDetails,
  AgentErrorEvent,
  AgentEvent,
  AgentEventMap,
  AgentExternalMessageEvent,
  AgentFinishEvent,
  AgentHooks,
  AgentRetryWaitEvent,
  AgentRoundEvent,
  AgentRoundTextEvent,
  AgentStartEvent,
  AgentStatusChangeEvent,
  AgentStreamTextEvent,
  AgentToolCallEvent,
  AgentToolOutputUpdateEvent,
  AgentToolResponsesFinalizedEvent,
  AgentToolResultEvent,
  AgentUsageEvent,
} from './agents/runtime/agent-events.js';
