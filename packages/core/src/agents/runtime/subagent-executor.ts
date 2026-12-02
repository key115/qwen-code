/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../../config/config.js';
import type { SubagentExecutorSpec } from '../../subagents/types.js';
import type { RuntimeContentGeneratorView } from './agent-context.js';
import type { AgentEventEmitter, AgentHooks } from './agent-events.js';
import type { ContextState } from './agent-headless.js';
import type { AgentStatsSummary } from './agent-statistics.js';
import type {
  AgentExternalInput,
  AgentTerminateMode,
  ModelConfig,
  PromptConfig,
  RunConfig,
  ToolConfig,
} from './agent-types.js';

export interface SubagentExecutorCore {
  getEventEmitter(): AgentEventEmitter;
  readonly modelConfig: ModelConfig;
  readonly runtimeView?: RuntimeContentGeneratorView;
}

export interface SubagentExecutor {
  readonly continuationBlockedReason?: string;

  execute(
    context: ContextState,
    externalSignal?: AbortSignal,
    options?: {
      resetStats?: boolean;
      /**
       * Internal: enforce the agent time limit during retry backoff sleeps
       * (see `ReasoningLoopOptions.enforceTimeLimitDuringRetryWait`). Set by
       * workflow dispatches only.
       *
       * 日本語
       * リトライ待機中にもエージェントの実行時間上限を適用する内部設定です。ReasoningLoopOptions.enforceTimeLimitDuringRetryWait を参照してください。ワークフローから起動する場合だけ設定します。
       */
      enforceTimeLimitDuringRetryWait?: boolean;
    },
  ): Promise<void>;

  executeExternalInputs(
    inputs: AgentExternalInput[],
    externalSignal?: AbortSignal,
    options?: { resetStats?: boolean },
  ): Promise<void>;

  getFinalText(): string;
  getTerminateMode(): AgentTerminateMode;
  /**
   * Best-effort message of the failure that ended the run. May be `undefined`
   * even when `getTerminateMode()` is ERROR — not every ERROR route records one
   * — and is never present on external executors (ACP, Codex), which own their
   * own failure reporting and do not implement this.
   *
   * 日本語
   * 実行を終了させた失敗について、取得できた場合のメッセージです。ERROR の経路が常にメッセージを記録するわけではないため、getTerminateMode() が ERROR でも undefined の場合があります。ACP や Codex などの外部の実行装置は独自に失敗を報告し、このメソッドは実装しません。
   */
  getLastError?(): string | undefined;
  getExecutionSummary(): AgentStatsSummary;
  getCore(): SubagentExecutorCore;

  setExternalMessageProvider(provider: () => AgentExternalInput[]): void;
  setExternalMessageWaiter?(
    waiter: (signal: AbortSignal) => Promise<AgentExternalInput[]>,
  ): void;
  setExternalMessageWaitPredicate?(predicate: () => boolean): void;

  /** Resolves after owned resources have been released. （所有するリソースを解放した後に完了します。） */
  dispose?(): void | Promise<void>;
}

export interface ExternalAgentExecutorParams {
  spec: SubagentExecutorSpec;
  name: string;
  approvalMode?: string;
  permissionMode?: string;
  promptConfig: PromptConfig;
  modelConfig: ModelConfig;
  runConfig: RunConfig;
  toolConfig?: ToolConfig;
  eventEmitter?: AgentEventEmitter;
  hooks?: AgentHooks;
  taskName?: string;
  subagentId?: string;
  runtimeContext: Config;
}

export interface ExternalAgentExecutor {
  create(params: ExternalAgentExecutorParams): Promise<SubagentExecutor>;
}
