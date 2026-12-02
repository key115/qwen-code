/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * AgentCore はサブエージェントの共通実行エンジンです。
 * モデルの推論ループ、ツールのスケジューリング、統計、イベント通知をまとめます。単発タスクの AgentHeadless と、継続的な対話エージェントの AgentInteractive が利用します。
 * 呼び出し間のライフサイクルや終了処理は、AgentCore 自体では管理しません。実行器や協調処理などの呼び出し側が、開始・停止と結果の解釈を担当します。
 * @fileoverview AgentCore — the shared execution engine for subagents.
 *
 * AgentCore encapsulates the model reasoning loop, tool scheduling, stats,
 * and event emission. It is composed by both AgentHeadless (one-shot tasks)
 * and AgentInteractive (persistent interactive agents).
 *
 * AgentCore is stateless per-call: it does not own lifecycle or termination
 * logic. The caller (executor/collaborator) controls when to start, stop,
 * and how to interpret the results.
 */

import {
  createToolLifecycle,
  type ToolLifecycleEvent,
  type ToolExecutionStatus,
} from '../../telemetry/tool-lifecycle.js';
import {
  captureHookExecutionOwner,
  runWithHookExecutionOwner,
  type HookExecutionOwner,
} from '../../hooks/hook-execution-context.js';
import { runWithAgentChat } from './agent-context.js';
import { randomUUID } from 'node:crypto';
import { createChildAbortController } from '../../utils/abortController.js';
import { reportError } from '../../utils/errorReporting.js';
import {
  subagentIdentityContext,
  subagentNameContext,
} from '../../utils/subagentNameContext.js';
import { runWithInvocationContext } from '../../utils/invocation-context.js';
import type { Config } from '../../config/config.js';
import { logAgentLoopEntry } from '../../config/agent-loop-rollout.js';
import {
  getCurrentAgentDepth,
  getCurrentAgentId,
  getRuntimeContentGenerator,
  runWithAgentConfiguredToolAllowlist,
  runWithAgentContext,
  runWithAgentDisallowedTools,
  runWithRuntimeContentGenerator,
  type RuntimeContentGeneratorView,
} from './agent-context.js';
import {
  createDuplicateProviderToolCallResponse,
  findRepeatedDuplicateProviderToolCall,
  LlmEventType,
  markDuplicateProviderToolCallResponseSent,
  type ServerLlmStreamEvent,
  type ToolCallRequestInfo,
  type Turn,
} from '../../core/turn.js';
import {
  runAgentLoop,
  turnModelRound,
  type AgentLoopDuplicateState,
  type AgentLoopHost,
  type AgentLoopOptions,
  type AgentLoopResult,
  type AgentLoopSettledCall,
  type AgentLoopStopReason,
  type ModelRoundSource,
} from '../../core/agent-loop.js';
import { SendMessageType } from '../../core/client.js';
import { TurnToolCallCap } from '../../services/turn-tool-call-cap.js';
import { LoopType } from '../../telemetry/types.js';
import {
  CoreToolScheduler,
  type ToolCall,
  type ExecutingToolCall,
  type WaitingToolCall,
} from '../../core/coreToolScheduler.js';
import type {
  ToolConfirmationOutcome,
  ToolCallConfirmationDetails,
  ToolArtifact,
  ToolResultDisplay,
} from '../../tools/tools.js';
import { isShellProgressData } from '../../tools/tools.js';
import { buildAdvisorReminder } from '../../core/advisor-policy.js';
import { getInitialChatHistory } from '../../core/environmentContext.js';
import {
  finalizeToolResponses,
  type ToolResponseBudgetEntry,
} from '../../tools/tool-response-finalizer.js';
import {
  isToolResultBoundaryDiagnosticsEnabled,
  observeToolResultBoundary,
  toolResultBoundaryArtifact,
  toolResultPartDiagnosticValues,
} from '../../tools/tool-result-boundary-diagnostics.js';
import { FinishReason } from '../../core/genai-compat.js';
import type {
  Content,
  Part,
  FunctionCall,
  GenerateContentConfig,
  FunctionDeclaration,
  GenerateContentResponseUsageMetadata,
} from '@google/genai';
import { LlmChat, type StreamEvent } from '../../core/llm-chat.js';
import { toolCallArgumentsWereIncomplete } from '../../core/incomplete-tool-call-args.js';
import { assembleSystemPrompt } from '../../core/prompts.js';
import {
  dedupeToolCallsById,
  getFunctionCallFingerprint,
  getProviderToolCallId,
  isReplayOfHandledToolCall,
  recordHandledToolCall,
} from '../../core/toolCallIdUtils.js';
import type {
  PromptConfig,
  ModelConfig,
  RunConfig,
  ToolConfig,
  AgentMessage,
  AgentExternalInput,
} from './agent-types.js';
import { AgentTerminateMode } from './agent-types.js';
import type {
  AgentRoundEvent,
  AgentRoundTextEvent,
  AgentToolCallEvent,
  AgentToolResultEvent,
  AgentToolOutputUpdateEvent,
  AgentUsageEvent,
  AgentHooks,
  AgentExternalMessageEvent,
  AgentApprovalRequestEvent,
  AgentEventListener,
} from './agent-events.js';
import { AgentEventEmitter, AgentEventType } from './agent-events.js';
import { AgentStatistics, type AgentStatsSummary } from './agent-statistics.js';
import { canonicalToolName, ToolNames } from '../../tools/tool-names.js';
import type { ToolRegistry } from '../../tools/tool-registry.js';
import { getToolExposure, ToolMode } from '../../tools/code-mode.js';
import { DEFAULT_QWEN_MODEL } from '../../config/models.js';
import { type ContextState, templateString } from './agent-headless.js';
import { getResponseText } from '../../utils/partUtils.js';
import { getThoughtSummary } from '../../utils/thoughtUtils.js';
import {
  bindRetryWaitObserver,
  runWithRetryWaitObserver,
  type RetryWaitEvent,
} from '../../utils/retry-wait.js';
import {
  getTeammateContext,
  runWithTeammateIdentity,
} from '../team/identity.js';
import type { TeammateIdentity } from '../team/types.js';
import {
  EXCLUDED_TOOLS_FOR_SUBAGENTS,
  EXCLUDED_TOOLS_FOR_TEAMMATES,
  getExcludedToolsForCurrentContext,
  getLeaderOnlyToolUnavailableMessage,
  getSubagentPlanToolUnavailableMessage,
  isLeaderOnlyToolUnavailableInSubagent,
  isPlanLifecycleToolUnavailableInSubagent,
  isToolExcludedForCurrentContext,
  matchesAgentToolBlocklist,
  toolConfigAllowsSkill,
} from './subagent-plan-tool-policy.js';

// The tool-exclusion sets and the context-aware selector now live in
// subagent-plan-tool-policy.ts so the tool_call bridge (tools/tool-call.ts)
// can enforce the same exclusion without a circular import. Re-exported here
// so existing consumers keep importing them from this module.
//
// 日本語
// ツールの除外集合とコンテキストに応じて選ぶ処理は、subagent-plan-tool-policy.ts に移しました。
// tool_call の橋渡し（tools/tool-call.ts）でも、
// 循環インポートなしに同じ除外ルールを適用できるためです。
// 従来の利用側が引き続きこのモジュールから読み込めるよう、ここで再エクスポートします。
export {
  EXCLUDED_TOOLS_FOR_SUBAGENTS,
  EXCLUDED_TOOLS_FOR_TEAMMATES,
  getExcludedToolsForCurrentContext,
};

const EXECUTION_ALLOWLIST_ERROR_MAX_ITEMS = 8;
const EXECUTION_ALLOWLIST_ERROR_MAX_CHARS = 240;
const APPROVAL_DELIVERY_MAX_ATTEMPTS = 3;

interface ApprovalDeliveryState {
  readonly callId: string;
  readonly confirmationDetails: ToolCallConfirmationDetails;
  event: AgentApprovalRequestEvent;
  attempts: number;
  delivered: boolean;
  responded: boolean;
  active: boolean;
  failedListeners?: Array<
    AgentEventListener<AgentEventType.TOOL_WAITING_APPROVAL>
  >;
  retryTimer?: ReturnType<typeof setTimeout>;
}

function summarizeExecutionAllowlist(
  executionAllowedTools: readonly string[],
): string | undefined {
  if (executionAllowedTools.length === 0) {
    return undefined;
  }

  const visibleTools = executionAllowedTools.slice(
    0,
    EXECUTION_ALLOWLIST_ERROR_MAX_ITEMS,
  );
  let summary = visibleTools
    .map((toolName) => JSON.stringify(toolName))
    .join(', ');
  const wasClipped = summary.length > EXECUTION_ALLOWLIST_ERROR_MAX_CHARS;
  if (wasClipped) {
    summary = `${summary.slice(0, EXECUTION_ALLOWLIST_ERROR_MAX_CHARS - 3)}...`;
  }
  const omittedCount = executionAllowedTools.length - visibleTools.length;
  if (omittedCount > 0) {
    return `${summary} (+${omittedCount} more)`;
  }
  return wasClipped ? `${summary} (truncated)` : summary;
}

/**
 * Result of a single reasoning loop invocation.
 *
 * 日本語
 * 推論ループ1回分の実行結果です。
 */
/**
 * Extract the parent session's advertised tool names from its generation
 * config: flatten every function declaration, drop tools a subagent must
 * never inherit (EXCLUDED_TOOLS_FOR_SUBAGENTS), and deduplicate. Shared by
 * fork launch (the Agent tool) and fork resume (background-agent-resume) so
 * both derive the inherited tool surface identically — a single source of
 * truth prevents the two paths from silently diverging when the exclusion or
 * extraction logic changes.
 *
 * 日本語
 * 親セッションの生成設定から、モデルに公開されたツール名を取り出します。
 * 関数宣言をすべて平坦化して、サブエージェントが継承できない EXCLUDED_TOOLS_FOR_SUBAGENTS の項目を外し、重複を取り除きます。
 * 分岐の起動（Agent ツール）と再開（background-agent-resume）でこの処理を共有します。除外や抽出の規則が変わっても、両方の経路で同じツールを継承します。
 */
export function extractParentToolNames(
  generationConfig: GenerateContentConfig | undefined,
): string[] {
  return Array.from(
    new Set(
      (
        generationConfig?.tools as
          | Array<{ functionDeclarations?: FunctionDeclaration[] }>
          | undefined
      )
        ?.flatMap((tool) => tool.functionDeclarations ?? [])
        .map((declaration) => declaration.name)
        .filter(
          (name): name is string =>
            typeof name === 'string' &&
            name.length > 0 &&
            !EXCLUDED_TOOLS_FOR_SUBAGENTS.has(name),
        ) ?? [],
    ),
  );
}

/**
 * Build the executable fork surface shared by launch and resume. Deferred
 * tools are absent from the parent's declarations but remain reachable
 * through tool_search/tool_call, so the live registry is part of this
 * surface. A configured positive allowlist remains the outer bound.
 *
 * 日本語
 * 分岐の起動と再開で共有する、実行可能なツール一覧を作ります。
 * 遅延ツールは親の宣言にはありませんが、tool_search と tool_call から使える場合があるため、現在のレジストリも対象です。
 * 明示された許可リストがあれば、その範囲を上限とします。
 */
export function buildInheritedForkExecutionToolNames(
  advertisedToolNames: readonly string[],
  registeredToolNames: readonly string[],
  configuredToolAllowlist: readonly string[] | undefined,
): string[] {
  return Array.from(
    new Set([...advertisedToolNames, ...registeredToolNames]),
  ).filter(
    (toolName) =>
      !EXCLUDED_TOOLS_FOR_SUBAGENTS.has(toolName) &&
      (configuredToolAllowlist === undefined ||
        configuredToolAllowlist.includes(toolName)),
  );
}

/**
 * Prefix applied to each external message injected into a background agent's
 * reasoning loop via getExternalMessages. Kept here so tests and any future
 * parsers can import the same literal.
 *
 * 日本語
 * getExternalMessages 経由でバックグラウンドエージェントの推論ループに入れる外部メッセージごとに付ける接頭辞です。
 * テストや将来のパーサーが同じ値をインポートできるよう、ここに定義します。
 */
export const EXTERNAL_MESSAGE_PREFIX = '[Message from parent agent]:';

export interface ReasoningLoopResult {
  /**
   * The final model text response (empty if terminated by abort/limits), or
   * for HOOK_STOPPED the hook's reason, for the parent.
   *
   * 日本語
   * 親に返す最終的なモデル応答のテキストです。中断や上限で終了した場合は空です。
   * HOOK_STOPPED の場合は、フックが示した理由を返します。
   */
  text: string;
  /** Why the loop ended. null = normal text completion (no tool calls). （ループが終了した理由です。ツール呼び出しを伴わない通常のテキスト完了は null で表します。） */
  terminateMode: AgentTerminateMode | null;
  /** Number of model round-trips completed. （完了したモデルとの往復回数です。） */
  turnsUsed: number;
  /**
   * Which loop stop fired, when terminateMode is LOOP_DETECTED (issue
   * #9450 — attribution for stops that all render as one generic message
   * otherwise). null otherwise.
   *
   * 日本語
   * terminateMode が LOOP_DETECTED のときに、どの停止判定が作動したかを示します。
   * すべてが同じ汎用メッセージになる場合でも停止判定を識別できます（issue #9450）。ほかの場合は null です。
   */
  loopType?: LoopType | null;
}

/** What the agent's tool step leaves for the next round. （エージェントのツールステップが次のラウンドに渡す内容です。） */
interface ToolStepResult {
  messages: Content[];
  repeatedDuplicateProviderToolCall: boolean;
  /** A tool hook returned `continue: false`: the run ends with this reason. （ツールのフックが continue: false を返した場合、この理由で実行を終了します。） */
  hookStopReason?: string;
}

/** A call of a batch that settled, or that an abort cut off. （完了したバッチ、または中断で打ち切られたバッチに含まれる呼び出しです。） */
type SettledToolCall = AgentLoopSettledCall & { durationMs: number };

/** What a round on the shared agent loop leaves for the agent's turn. （共有エージェントループのラウンドが、エージェントのターンに渡す内容です。） */
interface SharedRoundResult {
  /** The loop's stop; none when the round completed or its batch ran. （ループの停止理由です。ラウンドが完了した場合や、ツールバッチを実行した場合は設定しません。） */
  stop?: AgentLoopStopReason;
  /** The time limit passed after the model round. （モデルのラウンドの後で制限時間を過ぎました。） */
  timedOut: boolean;
  text: string;
  /** The batch's results, when it ran. （ツールのバッチを実行した場合の結果です。） */
  toolStep?: ToolStepResult;
}

/** A round's tool batch on the agent's scheduler; see `sharedToolStep`. （エージェントのスケジューラー上で処理するラウンドのツールバッチです。sharedToolStep を参照してください。） */
interface SharedToolStep {
  /** The request for a call; none for a repeat of a call id. （ツール呼び出しの要求です。同じ呼び出し ID の繰り返しなら要求しません。） */
  request(fc: FunctionCall): ToolCallRequestInfo | undefined;
  /** Drops the requests of an attempt a retry or fallback replaced. （再試行やフォールバックで置き換えた試行の要求を破棄します。） */
  reset(): void;
  /** Gives the requests the round's final response id and truncation. （ラウンドの最終応答 ID と打ち切り情報を各要求に設定します。） */
  settle(round: { responseId?: string; wasOutputTruncated: boolean }): void;
  requestCount(): number;
  options: Pick<
    AgentLoopOptions,
    | 'duplicates'
    | 'duplicateStateForCall'
    | 'keepCancelledResults'
    | 'deferRecording'
    | 'executor'
  >;
  host: Pick<AgentLoopHost, 'endsOnTerminateTurn' | 'onToolResult'>;
  finish(batch: AgentLoopResult): ToolStepResult;
}

/**
 * A round's stream with the agent's request in place of the `Turn`'s for each
 * call, one per call id, settled with the round's final state at its end.
 *
 * 日本語
 * 呼び出しごとに Turn の要求をエージェントの要求へ置き換えたラウンドのストリームです。
 * 呼び出し ID ごとに1つ持ち、ラウンド終了時の最終状態で確定します。
 */
async function* withAgentRequests(
  stream: AsyncIterator<ServerLlmStreamEvent, Turn | undefined>,
  step: SharedToolStep,
  round: () => { responseId?: string; wasOutputTruncated: boolean },
): AsyncGenerator<ServerLlmStreamEvent, Turn | undefined> {
  let done = false;
  try {
    for (;;) {
      const next = await stream.next();
      if (next.done) {
        done = true;
        step.settle(round());
        return next.value;
      }
      const event = next.value;
      if (
        event.type === LlmEventType.Retry ||
        event.type === LlmEventType.ModelFallback
      ) {
        step.reset();
      }
      if (event.type !== LlmEventType.ToolCallRequest) {
        yield event;
        continue;
      }
      const request = step.request(
        event.functionCall ?? {
          id: event.value.callId,
          name: event.value.name,
          args: event.value.args,
        },
      );
      if (request) yield { ...event, value: request };
    }
  } finally {
    if (!done) await stream.return?.(undefined);
  }
}

/**
 * Options for configuring a reasoning loop invocation.
 *
 * 日本語
 * 推論ループ1回分の実行を設定するオプションです。
 */
export interface ReasoningLoopOptions {
  /** Maximum number of turns before stopping. （停止するまでの最大ターン数です。） */
  maxTurns?: number;
  /** Maximum wall-clock time in minutes before stopping. （停止するまでの実時間の上限です。分単位で指定します。） */
  maxTimeMinutes?: number;
  /** Start time in ms (for timeout calculation). Defaults to Date.now(). （タイムアウトの計算に使う開始時刻です。ミリ秒単位で、既定は Date.now() です。） */
  startTimeMs?: number;
  /** Rounds already completed in the same logical turn. （同じ論理ターンですでに完了したラウンド数です。） */
  roundOffset?: number;
  /**
   * Optional callback to drain external messages between model rounds.
   * Returned inputs are appended to the next model request as user-role
   * content.
   *
   * 日本語
   * モデルのラウンドの間に、外部メッセージのキューを読み出す任意のコールバックです。
   * 返った入力を、次のモデル要求にユーザーのコンテンツとして追加します。
   */
  getExternalMessages?: () => AgentExternalInput[];
  /**
   * Optional callback to wait for external messages while the agent is idle.
   * The callback must resolve with any queued inputs or [] when the signal is
   * aborted.
   *
   * 日本語
   * エージェントが待機中に外部メッセージを待つ、任意のコールバックです。
   * キューにある入力を返し、シグナルが中断された場合は [] で解決する必要があります。
   */
  waitForExternalMessages?: (
    signal: AbortSignal,
  ) => Promise<AgentExternalInput[]>;
  /**
   * Optional predicate controlling whether a no-tool response should wait for
   * future external inputs instead of finalizing immediately.
   *
   * 日本語
   * ツールを呼び出さない応答が、すぐに完了せず後続の外部入力を待つか決める任意の判定関数です。
   */
  shouldWaitForExternalMessages?: () => boolean;
  /**
   * Enforce `maxTimeMinutes` while the round's request sleeps in a retry
   * backoff, ending the loop with TIMEOUT instead of waiting out the backoff.
   * Internal opt-in for workflow dispatches; other agents keep checking the
   * limit only between rounds.
   *
   * 日本語
   * ラウンドの要求が再試行の待機中でも maxTimeMinutes を適用します。
   * 待機の終了を待たず、TIMEOUT でループを終了します。
   * ワークフローのディスパッチ内部で明示的に有効にします。他のエージェントは従来どおりラウンドの間にだけ上限を確認します。
   */
  enforceTimeLimitDuringRetryWait?: boolean;
}

/** Largest delay `setTimeout` accepts without overflowing to ~immediate. （setTimeout に渡せる最大の待ち時間です。これを超えてオーバーフローすると、ほぼ即座に実行されます。） */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Observes the retry waits of one round's request. （あるラウンドの要求の、再試行前の待機を監視します。） */
interface RetryWaitScope {
  run<T>(fn: () => T): T;
  bind<T>(iterator: AsyncIterator<T>): AsyncIterableIterator<T>;
  /** True once the time limit aborted the round during a retry wait. （再試行の待機中に制限時間でラウンドを中断したときに true になります。） */
  timedOut(): boolean;
  close(): void;
}

/**
 * Options for chat creation.
 *
 * 日本語
 * チャットを作成するときのオプションです。
 */
export interface CreateChatOptions {
  /**
   * When true, omits the "non-interactive mode" system prompt suffix.
   * Used by AgentInteractive for persistent interactive agents.
   *
   * 日本語
   * true の場合、システムプロンプト末尾の非対話モード用の指示を省きます。
   * AgentInteractive の継続的な対話エージェントで使います。
   */
  interactive?: boolean;
  /**
   * Optional conversation history from a parent session. When provided,
   * this history is prepended to the chat so the agent has prior
   * conversational context (e.g., from AgentInteractive.start()).
   *
   * 日本語
   * 親セッションの任意の会話履歴です。
   * 指定するとチャットの先頭に追加し、エージェントがそれまでの文脈を参照できます。たとえば AgentInteractive.start() で渡します。
   */
  extraHistory?: Content[];
}

/**
 * Legacy execution stats maintained for backward compatibility.
 *
 * 日本語
 * 後方互換のため保持する従来の実行統計です。
 */
export interface ExecutionStats {
  startTimeMs: number;
  totalDurationMs: number;
  rounds: number;
  totalToolCalls: number;
  successfulToolCalls: number;
  failedToolCalls: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export function renderSubagentSystemPrompt(
  promptConfig: PromptConfig,
  context: ContextState,
  runtimeContext: Config,
  interactive?: boolean,
): string {
  if (!promptConfig.systemPrompt) {
    return '';
  }

  let finalPrompt = templateString(promptConfig.systemPrompt, context);

  // Only add non-interactive instructions when NOT in interactive mode
  //
  // 日本語
  // 非対話モードの場合にだけ、非対話用の指示を追加します。
  if (!interactive) {
    finalPrompt += `

Important Rules:
 - You operate in non-interactive mode: do not ask the user questions; proceed with available context.
 - Use tools only when necessary to obtain facts or make changes.
 - When the task is complete, return the final result as a normal model response (not a tool call) and stop.`;
  }

  // Context files and memory policy keep the subagent aligned. The policy
  // promises the changing legacy catalog at the request tail: LlmChat appends
  // it for in-process runs, and peer-process executors (codex/ACP) must
  // append `getAutoMemoryContext()` themselves.
  //
  // 日本語
  // コンテキストファイルとメモリーのポリシーを使い、サブエージェントに同じ文脈を引き継ぎます。
  // このポリシーでは、更新される従来のカタログを要求の末尾へ付けます。
  // プロセス内実行では LlmChat が追加し、Codex や ACP のような別プロセスの実行器は
  // getAutoMemoryContext() を自分で追加する必要があります。
  return assembleSystemPrompt({
    base: finalPrompt,
    contextFiles: runtimeContext.getUserMemory(),
    autoMemory:
      runtimeContext.getMemoryRecallMode() === 'structured'
        ? ''
        : runtimeContext.getAutoMemoryPrompt(),
  });
}

/**
 * AgentCore — shared execution engine for model reasoning and tool scheduling.
 *
 * This class encapsulates:
 * - Chat/model session creation (`createChat`)
 * - Tool list preparation (`prepareTools`)
 * - The inner reasoning loop (`runReasoningLoop`)
 * - Tool call scheduling and execution (`processFunctionCalls`)
 * - Statistics tracking and event emission
 *
 * It does NOT manage lifecycle (start/stop/terminate), abort signals,
 * or final result interpretation — those are the caller's responsibility.
 *
 * 日本語
 * AgentCore はモデルの推論とツールのスケジューリングを共通で扱う実行エンジンです。
 * このクラスは以下を担当します。
 * - チャットやモデルセッションの作成（createChat）
 * - ツール一覧の準備（prepareTools）
 * - 推論ループの実行（runReasoningLoop）
 * - ツール呼び出しの予約と実行（processFunctionCalls）
 * - 統計の記録とイベント通知
 * 起動・停止・終了のライフサイクル、中断シグナル、最終結果の解釈は呼び出し側が担当します。
 */
export class AgentCore {
  private executionChat?: LlmChat;
  private promptOrdinal = 0;
  readonly subagentId: string;
  private readonly hookExecutionOwner: HookExecutionOwner | undefined;
  readonly name: string;
  /** Business/task name used for local per-invocation usage labels. （起動ごとのローカル使用量ラベルに使う業務名またはタスク名です。） */
  readonly taskName?: string;
  readonly runtimeContext: Config;
  readonly promptConfig: PromptConfig;
  readonly modelConfig: ModelConfig;
  readonly runConfig: RunConfig;
  readonly toolConfig?: ToolConfig;
  private readonly executionAllowedTools?: readonly string[];
  private readonly executionAllowedExactTools?: ReadonlySet<string>;
  private readonly executionAllowedMcpPatterns?: readonly string[];
  private readonly executionAllowlistErrorSummary?: string;
  private codeModeAllowedToolNames?: readonly string[];
  /**
   * Event emitter for this agent. Always present — if the caller doesn't
   * pass one, AgentCore allocates its own so the observable state below
   * is populated regardless of who constructs the agent.
   *
   * 日本語
   * このエージェントのイベントエミッターです。
   * 呼び出し側が渡さない場合は AgentCore が作るため、誰がエージェントを構築しても以下の監視可能な状態が更新されます。
   */
  readonly eventEmitter: AgentEventEmitter;
  readonly hooks?: AgentHooks;
  readonly stats = new AgentStatistics();
  /**
   * When the agent runs with a model different from the parent session,
   * this view is published via AsyncLocalStorage during execution so any
   * `Config.getContentGenerator{,Config}()` call inside the run resolves
   * to the agent's values — even from tools that captured the parent
   * Config at construction.
   *
   * 日本語
   * 親セッションと異なるモデルで動く場合、実行中に AsyncLocalStorage を通してこのビューを公開します。
   * 実行内の Config.getContentGenerator() と Config.getContentGeneratorConfig() は、親の Config を構築時に保持したツールから呼ばれても、エージェント固有の値を返します。
   */
  readonly runtimeView?: RuntimeContentGeneratorView;

  // Observable state lives on Core (not a wrapper) so headless and
  // background agents can be observed with the same accessors as
  // interactive ones. Populated by listeners set up in the constructor.
  //
  // 日本語
  // 監視可能な状態はラッパーではなく Core に置きます。
  // ヘッドレスやバックグラウンドのエージェントでも、
  // 対話エージェントと同じ方法で参照できるようにします。コンストラクターで登録したリスナーが更新します。
  private readonly messages: AgentMessage[] = [];
  private readonly pendingApprovals = new Map<
    string,
    ToolCallConfirmationDetails
  >();
  private readonly liveOutputs = new Map<string, ToolResultDisplay>();
  private readonly shellPids = new Map<string, number>();

  /**
   * Legacy execution stats maintained for aggregate tracking.
   *
   * 日本語
   * 全体集計のために保持する従来の実行統計です。
   */
  executionStats: ExecutionStats = {
    startTimeMs: 0,
    totalDurationMs: 0,
    rounds: 0,
    totalToolCalls: 0,
    successfulToolCalls: 0,
    failedToolCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };
  /**
   * The prompt token count from the most recent model response.
   * Exposed so UI hooks can seed initial state without waiting for events.
   *
   * 日本語
   * 最新のモデル応答のプロンプトトークン数です。
   * UI のフックがイベントを待たずに初期値を設定できるよう公開します。
   */
  lastPromptTokenCount = 0;

  private toolUsage = new Map<
    string,
    {
      count: number;
      success: number;
      failure: number;
      lastError?: string;
      totalDurationMs?: number;
      averageDurationMs?: number;
    }
  >();

  constructor(
    name: string,
    runtimeContext: Config,
    promptConfig: PromptConfig,
    modelConfig: ModelConfig,
    runConfig: RunConfig,
    toolConfig?: ToolConfig,
    eventEmitter?: AgentEventEmitter,
    hooks?: AgentHooks,
    runtimeView?: RuntimeContentGeneratorView,
    taskName?: string,
    subagentId?: string,
  ) {
    this.subagentId =
      subagentId ?? `${name}-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    // Internal forks without an explicit identity retain the caller's hook scope.
    //
    // 日本語
    // 識別情報を明示していない内部の分岐は、呼び出し側のフックの範囲を引き継ぎます。
    this.hookExecutionOwner = captureHookExecutionOwner(
      runtimeContext,
      subagentId,
    );
    this.name = name;
    this.taskName = taskName;
    this.runtimeContext = runtimeContext;
    this.promptConfig = promptConfig;
    this.modelConfig = modelConfig;
    this.runConfig = runConfig;
    this.toolConfig = toolConfig;
    if (toolConfig?.executionAllowedTools !== undefined) {
      this.executionAllowedTools = Object.freeze([
        ...toolConfig.executionAllowedTools,
      ]);
      this.executionAllowedExactTools = new Set(
        this.executionAllowedTools.filter(
          (toolName) => !toolName.includes('*'),
        ),
      );
      this.executionAllowedMcpPatterns = Object.freeze(
        this.executionAllowedTools.filter((toolName) => toolName.includes('*')),
      );
      this.executionAllowlistErrorSummary = summarizeExecutionAllowlist(
        this.executionAllowedTools,
      );
    }
    this.eventEmitter = eventEmitter ?? new AgentEventEmitter();
    this.hooks = hooks;
    this.runtimeView = runtimeView;
    this.setupStateListeners();
  }

  // ─── Chat Creation ────────────────────────────────────────
  //
  // 日本語
  // チャットの作成です。

  /**
   * Creates a LlmChat instance configured for this agent.
   *
   *
   * 日本語
   * このエージェントの設定に合わせた LlmChat インスタンスを作成します。
   * @param context - Context state for template variable substitution.
   *
   * テンプレート変数の置き換えに使うコンテキスト状態です。
   * @param options - Chat creation options.
   *   - `interactive`: When true, omits the "non-interactive mode" system prompt suffix.
   *
   * チャット作成のオプションです。interactive が true なら、システムプロンプト末尾の非対話モード用の指示を省きます。
   * @returns A configured LlmChat, or undefined if initialization fails.
   *
   * 設定済みの LlmChat を返します。初期化に失敗した場合は undefined です。
   */
  async createChat(
    context: ContextState,
    options?: CreateChatOptions,
  ): Promise<LlmChat | undefined> {
    if (
      !this.promptConfig.systemPrompt &&
      !this.promptConfig.renderedSystemPrompt &&
      !this.promptConfig.initialMessages
    ) {
      throw new Error(
        'PromptConfig must have `systemPrompt`, `renderedSystemPrompt`, or `initialMessages` defined.',
      );
    }
    if (
      this.promptConfig.systemPrompt &&
      this.promptConfig.renderedSystemPrompt
    ) {
      throw new Error(
        'PromptConfig cannot have both `systemPrompt` and `renderedSystemPrompt` defined.',
      );
    }

    // When initialMessages is set, the caller owns the full prior history
    // (including any env bootstrap it wants). Fork relies on this to inherit
    // the parent conversation verbatim without duplicating env messages.
    //
    // 日本語
    // initialMessages が設定されている場合、呼び出し側はそれまでの履歴全体を管理します。
    // 必要な環境の初期化メッセージも、呼び出し側が履歴に含めます。
    // 分岐はこの仕組みを使い、初期化メッセージを重複させずに親の会話をそのまま継承します。
    const hasInitialMessages = this.promptConfig.initialMessages !== undefined;
    const hasSkillTool = this.willHaveSkillTool();
    const [envHistory] = hasInitialMessages
      ? [[]]
      : await getInitialChatHistory(this.runtimeContext, undefined, {
          includeDeferredToolsReminder: false,
          includeAvailableSkillsReminder: hasSkillTool,
        });

    const startHistory = [
      ...envHistory,
      ...(options?.extraHistory ?? []),
      ...(this.promptConfig.initialMessages ?? []),
    ];

    // Build generationConfig. For fork subagents, `renderedSystemPrompt`
    // carries the parent's exact rendered systemInstruction so the fork
    // shares a byte-identical cache prefix. Otherwise, template
    // `systemPrompt` via buildChatSystemPrompt (which may throw — kept
    // outside the try/catch so template errors surface to the caller).
    //
    // 日本語
    // generationConfig を組み立てます。分岐のサブエージェントでは、
    // renderedSystemPrompt が親の描画済みの systemInstruction をそのまま持ちます。
    // キャッシュに使う接頭辞は、親子でバイト単位まで同じになります。
    // それ以外は buildChatSystemPrompt で systemPrompt のテンプレートを展開します。
    // テンプレートのエラーを呼び出し側へ伝えるため、例外を投げる処理は try/catch の外に置きます。
    const generationConfig: GenerateContentConfig & {
      systemInstruction?: string | Content;
    } = {};
    if (this.promptConfig.renderedSystemPrompt !== undefined) {
      generationConfig.systemInstruction =
        this.promptConfig.renderedSystemPrompt;
    } else if (this.promptConfig.systemPrompt) {
      const systemInstruction = this.buildChatSystemPrompt(context, options);
      if (systemInstruction) {
        generationConfig.systemInstruction = systemInstruction;
      }
    }

    try {
      const chat = new LlmChat(
        this.runtimeContext,
        generationConfig,
        startHistory,
      );
      if (options?.interactive) {
        chat.enableManualPlanExitNotices();
      }
      // Seed the per-chat token count so the auto-compaction threshold
      // gate sees the inherited history's true size on the first send.
      // Without this, fork subagents start at 0 and the gate NOOPs even
      // when `startHistory` is already huge — first API call can 400.
      //
      // 日本語
      // チャットごとのトークン数に初期値を入れ、自動圧縮の判定が
      // 最初の送信から、継承した履歴の実際のサイズを把握できるようにします。
      // 初期値がないと分岐のサブエージェントは0から始まり、
      // startHistory がすでに大きくても自動圧縮を行わず、最初の API 呼び出しが400になることがあります。
      chat.setLastPromptTokenCount(this.lastPromptTokenCount);
      return chat;
    } catch (error) {
      await reportError(
        error,
        'Error initializing chat session.',
        startHistory,
        'startChat',
      );
      return undefined;
    }
  }

  // ─── Tool Preparation ─────────────────────────────────────
  //
  // 日本語
  // ツールの準備です。

  /**
   * Returns true if this agent's effective tool surface will include the Skill
   * tool. Used before `prepareTools()` to decide whether to inject the
   * `<available_skills>` snapshot.
   *
   * Delegates to the predicate `SubagentManager` uses to decide whether this
   * agent's Config holds a SkillManager, so the listing and a bundled
   * reference's pointer cannot disagree (#12424). That predicate also honours
   * `disallowedTools`, which this method used to ignore — a `'*'` agent that
   * disallowed `skill` was still shown every skill it could not load.
   *
   * 日本語
   * このエージェントが実際に利用できるツールに Skill を含む場合は true を返します。
   * prepareTools() に先立って使い、<available_skills> のスナップショットを挿入するか決めます。
   * SubagentManager がエージェントの Config に SkillManager を持たせるか確認するのと同じ判定を使います。スキル一覧と、同梱の参照情報の案内が食い違わないようにするためです（#12424）。この判定は disallowedTools も考慮します。以前は '*' のエージェントが skill を禁止していても、読み込めないスキルがすべて表示されていました。
   */
  private willHaveSkillTool(): boolean {
    return toolConfigAllowsSkill(
      this.toolConfig,
      this.runtimeContext.getToolMode?.() === ToolMode.CodeModeOnly,
    );
  }

  /**
   * Prepares the list of tools available to this agent.
   *
   * With no toolConfig, or one containing "*", inherits all tools
   * (excluding AgentTool to prevent recursion). An explicit empty tools
   * array denies all tools.
   *
   * 日本語
   * このエージェントが利用できるツールの一覧を用意します。
   * toolConfig を省くか "*" を指定すると、利用可能なツールを継承します。再帰的な起動を防ぐ制限が AgentTool に適用されます。tools に空の配列を明示するとすべて拒否します。
   */
  async prepareTools(): Promise<FunctionDeclaration[]> {
    const toolRegistry = this.runtimeContext.getToolRegistry();
    await toolRegistry.warmAll();
    const toolsList: FunctionDeclaration[] = [];

    // Effective exclusion test — the SHARED predicate
    // (isToolExcludedForCurrentContext, subagent-plan-tool-policy.ts) also
    // consumed by the tool_call bridge (resolveDeferredToolCall), so
    // declaration level and invocation level cannot drift. Nested
    // sub-agents: AgentTool is depth-gated rather than flatly excluded —
    // while maxSubagentDepth permits another level it is re-admitted.
    // prepareTools() runs inside this sub-agent's own AsyncLocalStorage
    // frame (see AgentHeadless.run / AgentInteractive), so the predicate's
    // spawnBlockReason() reads this agent's own depth and context — the same
    // shared predicate AgentTool.execute() backstops at runtime. A missing
    // agent frame fails closed (prepareTools() only ever serves agents,
    // never the top-level user session; codex review: frame-less
    // AgentInteractive.start(), since fixed to establish its frame).
    //
    // 日本語
    // 実際に除外するかどうかは、subagent-plan-tool-policy.ts の
    // isToolExcludedForCurrentContext で判定します。
    // tool_call の橋渡しである resolveDeferredToolCall もこの判定を使います。
    // 宣言と呼び出しの制約を揃えるためです。
    // 入れ子のサブエージェントでは AgentTool を一律に除外せず、深さを確認します。
    // maxSubagentDepth がさらに1階層を許可するときは利用できます。
    // prepareTools() はこのサブエージェント自身の AsyncLocalStorage フレーム内で実行します。
    // AgentHeadless.run または AgentInteractive を参照してください。
    // spawnBlockReason() はこのエージェントの深さとコンテキストを読み取ります。
    // AgentTool.execute() も実行時に同じ判定で制限を適用します。
    // エージェントフレームがない場合は安全側に倒し、拒否します。
    // prepareTools() はエージェント用で、最上位のユーザーセッションでは使いません。
    // Codex のレビューで判明した AgentInteractive.start() のフレームの欠落は修正済みです。
    const isExcluded = (name: string | undefined): boolean => {
      if (!name) return false;
      if (
        name === ToolNames.TASK_STOP &&
        this.runtimeContext.getExecutionEnvironment?.()
      ) {
        return false;
      }
      return isToolExcludedForCurrentContext(
        name,
        this.runtimeContext.getMaxSubagentDepth(),
      );
    };
    const isHiddenByEagerAllowList = (name: string | undefined): boolean =>
      !!name &&
      toolRegistry.isPermissionDeferred?.(name) === true &&
      toolRegistry.isDeferredAndHidden?.(name) === true;

    if (this.runtimeContext.getToolMode?.() === ToolMode.CodeModeOnly) {
      const stringTools =
        this.toolConfig?.tools.filter(
          (tool): tool is string => typeof tool === 'string',
        ) ?? [];
      const inlineTools =
        this.toolConfig?.tools.filter(
          (tool): tool is FunctionDeclaration => typeof tool !== 'string',
        ) ?? [];
      // An explicit empty tools array denies all tools (the documented
      // subagent contract); only an absent toolConfig or a wildcard
      // inherits the registry.
      //
      // 日本語
      // 明示的な空の tools 配列は、仕様どおりすべてのツールを拒否します。
      // toolConfig を省略するかワイルドカードを指定した場合だけ、
      // レジストリを継承します。
      const inheritsRegistry = !this.toolConfig || stringTools.includes('*');
      const configuredNames = inheritsRegistry
        ? undefined
        : new Set(stringTools);
      const inheritsCodeModeBindings =
        configuredNames?.has(ToolNames.EXEC) === true;
      const allowedNames = toolRegistry
        .getAllToolNames()
        .filter(
          (name) =>
            (!configuredNames ||
              configuredNames.has(name) ||
              (inheritsCodeModeBindings &&
                getToolExposure(name) === 'code-mode-callable')) &&
            !isExcluded(name) &&
            !this.isToolDisallowedByAgentConfig(name, toolRegistry) &&
            this.isToolExecutionAllowed(name),
        );
      if (
        allowedNames.some(
          (name) => getToolExposure(name) === 'code-mode-callable',
        ) &&
        toolRegistry.getTool(ToolNames.TOOL_SEARCH) &&
        !allowedNames.includes(ToolNames.TOOL_SEARCH) &&
        !isExcluded(ToolNames.TOOL_SEARCH) &&
        this.isToolExecutionAllowed(ToolNames.TOOL_SEARCH)
      ) {
        allowedNames.push(ToolNames.TOOL_SEARCH);
      }
      this.codeModeAllowedToolNames = Object.freeze(
        allowedNames.filter(
          (name) => getToolExposure(name) === 'code-mode-callable',
        ),
      );
      const declarations =
        toolRegistry.getFunctionDeclarationsFiltered(allowedNames);
      declarations.push(
        ...inlineTools.filter(
          (tool) =>
            !isExcluded(tool.name) &&
            !isHiddenByEagerAllowList(tool.name) &&
            (!tool.name ||
              !this.isToolDisallowedByAgentConfig(tool.name, toolRegistry)),
        ),
      );
      return declarations.filter(
        (declaration) =>
          !declaration.name ||
          !this.isToolDisallowedByAgentConfig(declaration.name, toolRegistry),
      );
    }

    this.codeModeAllowedToolNames = undefined;

    if (this.toolConfig) {
      const asStrings = this.toolConfig.tools.filter(
        (t): t is string => typeof t === 'string',
      );
      const hasWildcard = asStrings.includes('*');
      const onlyInlineDecls = this.toolConfig.tools.filter(
        (t): t is FunctionDeclaration => typeof t !== 'string',
      );

      // An explicit empty tools array denies all tools (the documented
      // subagent contract): it falls through to the explicit-list branch,
      // which resolves zero names. Only a wildcard or an absent toolConfig
      // inherits the registry.
      //
      // 日本語
      // 明示的な空の tools 配列は、仕様どおりすべてのツールを拒否します。
      // 空の配列は明示リストの経路に入り、解決する名前は0件です。
      // ワイルドカードか toolConfig の未指定の場合だけ、レジストリ全体を継承します。
      // レジストリを継承します。
      if (hasWildcard) {
        // Subagents inherit ordinary deferred tools (MCP, low-frequency
        // built-ins). Tools demoted by the `settings.tools.eager` allowlist
        // remain hidden and are reached through the stable ToolSearch +
        // ToolCall bridge, preserving the allowlist's schema shrink without
        // mutating the declarations.
        //
        // 日本語
        // サブエージェントは MCP や利用頻度の低い組み込みなど、通常の遅延ツールを継承します。
        // settings.tools.eager の許可リストによって遅延扱いになったツールは、
        // 宣言に含めず、既存の ToolSearch と ToolCall の橋渡しから使います。
        // これにより、宣言自体を書き換えずに、
        // 許可リストによるスキーマの削減を維持します。
        toolsList.push(
          ...toolRegistry
            .getFunctionDeclarations({ includeDeferred: true })
            .filter(
              (t) => !isExcluded(t.name) && !isHiddenByEagerAllowList(t.name),
            ),
        );
      } else {
        // Explicit tool list: apply the full subagent exclusion set (not just
        // the recursion guard). This prevents control-plane tools
        // (CRON_CREATE, TASK_STOP, SEND_MESSAGE, etc.) from leaking into
        // explicitly-configured subagents that happen to list them.
        //
        // 日本語
        // 明示したツールリストにも、サブエージェントの除外ルールをすべて適用します。
        // 再帰起動の制限だけでなく、制御用のツールも対象です。
        // CRON_CREATE、TASK_STOP、SEND_MESSAGE などを記載していても、
        // 設定済みのサブエージェントへ渡しません。
        const allowedNames = asStrings.filter((name) => {
          if (isExcluded(name) || isHiddenByEagerAllowList(name)) {
            this.runtimeContext
              .getDebugLogger()
              ?.debug(
                `[prepareTools] Filtered "${name}" from explicit subagent tool list`,
              );
            return false;
          }
          return true;
        });
        toolsList.push(
          ...toolRegistry.getFunctionDeclarationsFiltered(allowedNames),
        );
      }
      // Also filter inline FunctionDeclaration[] passed directly in toolConfig
      // through the same exclusion test as the registry branches, so the
      // depth-gated AgentTool and every other control-plane tool are handled
      // uniformly (the inline form must not become a leak path for
      // workflow/cron/team tools into a subagent).
      //
      // 日本語
      // toolConfig に直接渡したインラインの FunctionDeclaration[] も、
      // レジストリ経由と同じ判定で除外します。
      // 深さで制限する AgentTool と、その他すべての制御用ツールに同じ制約を適用し、
      // インライン形式によってワークフロー、cron、チーム用のツールが
      // サブエージェントに渡らないようにします。
      toolsList.push(
        ...onlyInlineDecls.filter((d) => {
          if (isExcluded(d.name) || isHiddenByEagerAllowList(d.name)) {
            this.runtimeContext
              .getDebugLogger()
              ?.debug(
                `[prepareTools] Filtered inline declaration "${d.name}" from subagent tool list`,
              );
            return false;
          }
          return true;
        }),
      );
    } else {
      // Inherit all available tools by default when not specified — see the
      // wildcard branch above for the two deferred-tool classes.
      //
      // 日本語
      // 指定がなければ、既定で利用可能なツールをすべて継承します。
      // 遅延ツールの2つの分類は、上のワイルドカードの経路を参照してください。
      toolsList.push(
        ...toolRegistry
          .getFunctionDeclarations({ includeDeferred: true })
          .filter(
            (t) => !isExcluded(t.name) && !isHiddenByEagerAllowList(t.name),
          ),
      );
    }

    // Apply disallowedTools blocklist (supports MCP server-level patterns).
    //
    // 日本語
    // disallowedTools の拒否リストを適用します。MCP のサーバー単位のパターンにも対応します。
    if (this.toolConfig?.disallowedTools?.length) {
      return toolsList.filter(
        (t) =>
          !t.name || !this.isToolDisallowedByAgentConfig(t.name, toolRegistry),
      );
    }

    return toolsList;
  }

  // ─── Reasoning Loop ───────────────────────────────────────
  //
  // 日本語
  // 推論ループです。

  /**
   * Runs the inner model reasoning loop.
   *
   * This is the core execution cycle:
   * send messages → stream response → collect tool calls → execute tools → repeat.
   *
   * The loop terminates when:
   * - The model produces a text response without tool calls (normal completion)
   * - maxTurns is reached
   * - maxTimeMinutes is exceeded
   * - The abortController signal fires
   *
   *
   * 日本語
   * モデルの内部の推論ループを実行します。
   * メッセージ送信、応答のストリーミング、ツール呼び出しの収集、ツールの実行を繰り返します。
   * モデルがツール呼び出しなしのテキストを返した場合、maxTurns に達した場合、maxTimeMinutes を超えた場合、abortController のシグナルが発火した場合に終了します。
   * @param chat - The LlmChat session to use.
   *
   * 使用する LlmChat セッションです。
   * @param initialMessages - The first messages to send (e.g., user task prompt).
   *
   * ユーザーのタスク指示など、最初に送るメッセージです。
   * @param toolsList - Available tool declarations.
   *
   * 利用可能なツールの宣言です。
   * @param abortController - Controls cancellation of the current loop.
   *
   * 現在のループの中断を制御します。
   * @param options - Optional limits (maxTurns, maxTimeMinutes).
   *
   * maxTurns や maxTimeMinutes などの任意の上限です。
   * @returns ReasoningLoopResult with the final text, terminate mode, and turns used.
   *
   * 最終テキストと終了モード、消費したターン数を持つ ReasoningLoopResult です。
   */
  async runReasoningLoop(
    chat: LlmChat,
    initialMessages: Content[],
    toolsList: FunctionDeclaration[],
    abortController: AbortController,
    options?: ReasoningLoopOptions,
  ): Promise<ReasoningLoopResult> {
    this.executionChat = chat;
    const inner = () =>
      this._runReasoningLoopInner(
        chat,
        initialMessages,
        toolsList,
        abortController,
        options,
      );
    return runWithInvocationContext(undefined, () =>
      this.runInAgentFrames(inner),
    );
  }

  runInHookFrame<T>(fn: () => T): T {
    return runWithHookExecutionOwner(this.hookExecutionOwner, fn);
  }

  /**
   * Run `fn` inside both ALS frames this agent owns:
   * 1. {@link subagentNameContext} so token-attribution code resolves to
   *    this agent's name.
   * 2. The per-agent runtime ContentGenerator view (when set) so
   *    `Config.getContentGenerator{,Config}()` calls inside resolve to
   *    the agent rather than to the parent Config tools captured at
   *    construction time.
   * 3. The logical owner agent id (when captured) so approved tools that
   *    consult agent context, such as Monitor, keep subagent ownership.
   *
   * Used both around the reasoning loop and around the deferred-approval
   * `onConfirm` continuation — the latter runs from the parent UI's input
   * handler, on a different async chain than the loop, so without this
   * re-entry the resumed tool body would fall back to the parent's view
   * and mis-attribute its tokens.
   *
   * `inheritedView` lets a caller pass an ambient view captured earlier
   * (e.g. at approval-emit time, when the parent's ALS frame is still
   * live) for inheriting agents that own no view themselves. Without it,
   * a nested `model: inherit` agent under a runtime-view-bearing parent
   * would lose that view across the deferred-approval boundary, since
   * the UI invokes `respond` from a fresh async chain where the parent's
   * ALS frame is gone.
   *
   * `inheritedAgentId` does the same for logical agent ownership. It is
   * needed by deferred approval because the user's approval response runs
   * from the parent UI chain, after the subagent's AsyncLocalStorage frame
   * has unwound. `inheritedAgentDepth` accompanies it: without the original
   * nesting depth the restored frame recomputes to depth 0, letting a
   * deferred-approved `agent` tool call from a leaf-depth sub-agent bypass
   * maxSubagentDepth.
   *
   * `inheritedTeammateIdentity` restores the in-process teammate identity
   * frame (`teammateIdentityStore`). Deferred approval needs it for the
   * same reason as the others: when a teammate's `send_message` /
   * `task_update` resumes from the UI chain, `getAgentName()` would
   * otherwise be undefined and the tool would mis-attribute the message
   * to the leader (forged `from="leader"` envelope) and slip past the
   * leader-only `isTeammate()` guard. No-op on the reasoning-loop path,
   * where TeamManager already establishes this frame.
   *
   * Exposed (rather than inlined twice) so the contract stays testable in
   * isolation; see `agent-core.test.ts`.
   *
   * 日本語
   * このエージェントが使う ALS フレーム内で fn を実行します。
   * 1. subagentNameContext により、トークン使用量をこのエージェント名に紐づけます。
   * 2. 実行時の ContentGenerator のビューが設定されていれば、Config.getContentGenerator() と Config.getContentGeneratorConfig() はこのエージェントの値を返します。ツールが構築時に保存した親の Config を使っていても同様です。
   * 3. 所有者のエージェント ID が渡されていれば、Monitor のようにエージェントの状態を調べるツールの所有者を保ちます。
   * 推論ループと承認後の onConfirm の両方で使います。承認の継続処理は親 UI の入力ハンドラーから別の非同期チェーンで実行されます。フレームを復元しないと、再開したツールは親のビューを参照してトークンの使用量を誤った先に計上します。
   * inheritedView を使うと、独自ビューのない継承型エージェントに、通知時点で読み取った親のビューを渡せます。これにより、model: inherit の入れ子が保留承認を経ても元のビューを参照できます。inheritedAgentId と inheritedAgentDepth は論理的な所有者と起動時の深さを復元し、入れ子の制限を保ちます。inheritedTeammateIdentity は同一プロセスのチームメイトの識別情報を復元します。TeamManager が識別情報を設定済みの推論ループでは何もしません。
   * 個別に契約をテストできるよう、重複したインライン処理にせず公開します。agent-core.test.ts を参照してください。
   */
  runInAgentFrames<T>(
    fn: () => Promise<T>,
    inheritedView?: RuntimeContentGeneratorView,
    inheritedAgentId?: string,
    inheritedTeammateIdentity?: TeammateIdentity,
    inheritedAgentDepth?: number,
  ): Promise<T> {
    const runInner = () =>
      subagentNameContext.run(this.name, () =>
        subagentIdentityContext.run(
          {
            type: this.name,
            id: this.subagentId,
            ...(this.taskName ? { taskName: this.taskName } : {}),
          },
          () => {
            const runWithView = () =>
              runWithAgentChat(this.executionChat, () =>
                this.withRuntimeView(fn, inheritedView),
              );
            // Publish this agent's effective positive allowlist and its
            // disallowedTools blocklist so a fork it launches cannot widen
            // either policy. Both helpers always re-set their field, so an
            // unrestricted nested agent shadows rather than inherits its
            // parent's policy frame.
            //
            // 日本語
            // このエージェントの有効な許可リストと disallowedTools の拒否リストを公開します。
            // 分岐を起動しても、どちらのポリシーも緩和しません。
            // 両方のヘルパーはフィールドを毎回設定し直します。
            // 制限のない入れ子のエージェントも親の値を引き継がず、
            // 自身のフレームの値を参照します。
            const runWithToolPolicy = () =>
              runWithAgentConfiguredToolAllowlist(
                this.getConfiguredToolExecutionAllowlist(),
                () =>
                  runWithAgentDisallowedTools(
                    this.toolConfig?.disallowedTools,
                    runWithView,
                  ),
              );
            // inheritedAgentDepth restores the agent's original nesting depth.
            // Without it the frame recomputes from the UI's frame-less async
            // chain to depth 0, and an approved `agent` tool call from a
            // leaf-depth sub-agent would bypass maxSubagentDepth.
            //
            // 日本語
            // inheritedAgentDepth でエージェントの元の入れ子の深さを復元します。
            // 承認後も、起動時に適用した maxSubagentDepth の制限を維持します。
            return inheritedAgentId
              ? runWithAgentContext(
                  inheritedAgentId,
                  runWithToolPolicy,
                  inheritedAgentDepth,
                )
              : runWithToolPolicy();
          },
        ),
      );
    return this.runInHookFrame(() =>
      inheritedTeammateIdentity
        ? runWithTeammateIdentity(inheritedTeammateIdentity, runInner)
        : runInner(),
    );
  }

  /**
   * Wraps `fn` in the effective runtime view: this agent's own view if
   * set, else `inheritedView` if the caller captured one. Internal —
   * public callers should use {@link runInAgentFrames}, which also
   * restores the subagent-name frame.
   *
   * 日本語
   * fn を有効なランタイムビューで包みます。エージェント自身のビューがあれば使用し、なければ呼び出し側が取得した inheritedView を使います。
   * 内部用です。外部の呼び出し側は、サブエージェント名のフレームも復元する runInAgentFrames を使用します。
   */
  private withRuntimeView<T>(
    fn: () => Promise<T>,
    inheritedView?: RuntimeContentGeneratorView,
  ): Promise<T> {
    const view = this.runtimeView ?? inheritedView;
    return view ? runWithRuntimeContentGenerator(view, fn) : fn();
  }

  private async _runReasoningLoopInner(
    chat: LlmChat,
    initialMessages: Content[],
    toolsList: FunctionDeclaration[],
    abortController: AbortController,
    options?: ReasoningLoopOptions,
  ): Promise<ReasoningLoopResult> {
    const startTime = options?.startTimeMs ?? Date.now();
    const runId = randomUUID();
    let currentMessages = initialMessages;
    let turnCounter = 0;
    let finalText = '';
    let terminateMode: AgentTerminateMode | null = null;
    // Fresh map per call today; copy so a future cached accessor cannot
    // turn this loop's cross-round recording into shared-state mutation.
    //
    // 日本語
    // 現在は毎回新しいマップを取得しますが、念のためコピーします。
    // 将来キャッシュを使うゲッターに変更しても、ラウンドをまたいだ記録処理が共有状態を書き換えません。
    const handledToolCallFingerprints = new Map(
      chat.getHistoryToolCallFingerprints(),
    );
    // Scoped to this reasoning loop. A second duplicate response for the same
    // provider id would keep deterministic providers in a tool-result loop.
    //
    // 日本語
    // この推論ループ内に限定した記録です。同じプロバイダー ID の応答を繰り返し返すと、
    // 決定的に動くプロバイダーがツール結果のループから抜けられなくなります。
    const duplicateProviderToolCallResponseIds = new Set<string>();
    const refusedDuplicates: AgentLoopDuplicateState = {
      handled: new Map(),
      responded: new Set(),
    };
    let stickyMaxOutputTokens: number | undefined;
    const toolCallCap = new TurnToolCallCap(this.runtimeContext);
    toolCallCap.reset(
      `${this.runtimeContext.getSessionId()}#${this.subagentId}`,
    );
    const checkSubagentLoop = (event: ServerLlmStreamEvent): boolean =>
      toolCallCap.check(event);

    // On the shared agent loop (`experimental.unifiedAgentLoop`), each model
    // round is the loop's round on a `Turn` over this agent's chat.
    //
    // 日本語
    // experimental.unifiedAgentLoop で共有ループを使う場合、各モデルラウンドは
    // このエージェントのチャットに対する Turn 上で実行します。
    const onSharedLoop =
      this.runtimeContext.isUnifiedAgentLoopEnabled?.('agent-core') === true;
    logAgentLoopEntry(this.runtimeContext, 'agent-core');

    while (true) {
      // Check abort before starting a new round — prevents unnecessary API
      // calls after processFunctionCalls was unblocked by an abort signal.
      //
      // 日本語
      // 新しいラウンドを始める前に中断を確認します。
      // 中断シグナルで processFunctionCalls の待ちが解除された後に、不要な API 呼び出しを行わないためです。
      if (abortController.signal.aborted) {
        terminateMode = AgentTerminateMode.CANCELLED;
        break;
      }

      // Check termination conditions.
      //
      // 日本語
      // 終了条件を確認します。
      if (options?.maxTurns && turnCounter >= options.maxTurns) {
        terminateMode = AgentTerminateMode.MAX_TURNS;
        break;
      }

      const durationMin = (Date.now() - startTime) / (1000 * 60);
      if (options?.maxTimeMinutes && durationMin >= options.maxTimeMinutes) {
        terminateMode = AgentTerminateMode.TIMEOUT;
        break;
      }

      // Per-round child controller so model-SDK retry layers don't accumulate
      // listeners on the long-lived parent. createChildAbortController handles
      // parent propagation; the try/finally below guarantees reverse-cleanup
      // fires for every exit (success, break, return, throw).
      //
      // 日本語
      // ラウンドごとに子コントローラーを用意し、モデル SDK の再試行用リスナーが
      // 長寿命の親に蓄積しないようにします。createChildAbortController が親からの中断を伝え、
      // 下の try/finally は子の終了時に親側のリスナーを必ず解除します。
      // 正常完了、break、return、例外のどの経路で終了しても、後片付けが実行されます。
      const roundAbortController = createChildAbortController(abortController);
      let retryWaitScope: RetryWaitScope | undefined;

      try {
        const promptId = `${this.runtimeContext.getSessionId()}#${this.subagentId}#${this.promptOrdinal++}`;
        turnCounter += 1;
        retryWaitScope = this.createRetryWaitScope(
          turnCounter,
          promptId,
          roundAbortController,
          startTime,
          options,
        );

        if (this.runtimeContext.getExecutionEnvironment?.()) {
          toolsList = await this.prepareTools();
        }
        const advisorReminder =
          turnCounter === 1 && this.runtimeContext.getAdvisorModel?.()
            ? buildAdvisorReminder(
                !!this.runtimeContext
                  .getToolRegistry()
                  .getTool(ToolNames.ADVISOR) &&
                  this.isToolExecutionAllowed(ToolNames.ADVISOR),
                toolsList.map((tool) => tool.name),
              )
            : undefined;
        const messageParams = {
          message: [
            ...(advisorReminder ? [{ text: advisorReminder }] : []),
            ...(currentMessages[0]?.parts || []),
          ],
          config: {
            abortSignal: roundAbortController.signal,
            tools: toolsList.length
              ? [{ functionDeclarations: toolsList }]
              : [],
            ...(stickyMaxOutputTokens !== undefined
              ? { maxOutputTokens: stickyMaxOutputTokens }
              : {}),
          },
        };

        const roundStreamStart = Date.now();
        // After the round's stream: its text, the round count, the time limit
        // (true once it has passed) and the token usage, in that order.
        //
        // 日本語
        // ラウンドのストリーム終了後は、テキスト、ラウンド数、制限時間を過ぎたかの真偽値、
        // トークン使用量の順です。
        const finishModelRound = (
          text: string,
          thoughtText: string,
          usage: GenerateContentResponseUsageMetadata | undefined,
        ): boolean => {
          if (text || thoughtText || usage) {
            this.eventEmitter?.emit(AgentEventType.ROUND_TEXT, {
              subagentId: this.subagentId,
              runId,
              round: turnCounter,
              text,
              thoughtText,
              usageMetadata: usage,
              timestamp: Date.now(),
            } as AgentRoundTextEvent);
          }
          const cumulativeRounds = (options?.roundOffset ?? 0) + turnCounter;
          this.executionStats.rounds = cumulativeRounds;
          this.stats.setRounds(cumulativeRounds);
          const minutes = (Date.now() - startTime) / (1000 * 60);
          if (options?.maxTimeMinutes && minutes >= options.maxTimeMinutes) {
            return true;
          }
          if (usage) {
            this.recordTokenUsage(usage, cumulativeRounds, roundStreamStart);
          }
          return false;
        };
        const sharedRound = onSharedLoop
          ? await this.runSharedRound({
              chat,
              messageParams,
              promptId,
              round: turnCounter,
              runId,
              retryWaitScope,
              abortController: roundAbortController,
              toolsList,
              duplicates: {
                handled: handledToolCallFingerprints,
                responded: duplicateProviderToolCallResponseIds,
              },
              refusedDuplicates,
              checkSubagentLoop,
              onMaxOutputTokensEscalated: (limit) => {
                stickyMaxOutputTokens = limit;
              },
              finishModelRound,
            })
          : undefined;
        const sendMessage = () =>
          chat.sendMessageStream(
            this.modelConfig.model ||
              this.runtimeContext.getModel() ||
              DEFAULT_QWEN_MODEL,
            messageParams,
            promptId,
          );
        // The request (and any send-time compaction) runs partly before the
        // stream is returned and partly while it is iterated; both belong to
        // this round's retry-wait observer.
        //
        // 日本語
        // 要求と送信時の圧縮の一部はストリームを返す前に、
        // 残りはストリームを反復処理する間に実行されます。
        // いずれもこのラウンドの再試行待機の監視対象です。
        const responseStream:
          | AsyncIterable<StreamEvent>
          | Iterable<StreamEvent> = sharedRound
          ? []
          : retryWaitScope
            ? retryWaitScope.bind(await retryWaitScope.run(sendMessage))
            : await sendMessage();
        if (!sharedRound)
          this.eventEmitter?.emit(AgentEventType.ROUND_START, {
            subagentId: this.subagentId,
            round: turnCounter,
            promptId,
            timestamp: Date.now(),
          } as AgentRoundEvent);

        const functionCalls: FunctionCall[] = [];
        // callIds already counted toward the tool-call cap this attempt.
        // Mirrors dedupeToolCallsById (which collapses execution to one call
        // per id): a provider can emit the same call id twice in one
        // response, and that call runs once, so it counts once.
        //
        // 日本語
        // 現在の試行で、ツール呼び出し上限にすでに数えた callId の集合です。
        // ID ごとに1回だけ実行する dedupeToolCallsById と挙動を揃えます。
        // プロバイダーが同じ呼び出し ID を1つの応答で2回送る場合でも、
        // 実行は1回なので、件数も1回として数えます。
        const loopGuardStreamedCallIds = new Set<string>();
        let roundText = '';
        let roundThoughtText = '';
        let lastUsage: GenerateContentResponseUsageMetadata | undefined =
          undefined;
        let currentResponseId: string | undefined = undefined;
        let wasOutputTruncated = false;
        let loopDetectedInStream = false;

        for await (const streamEvent of responseStream) {
          if (roundAbortController.signal.aborted) {
            return {
              text: finalText,
              terminateMode: retryWaitScope?.timedOut()
                ? AgentTerminateMode.TIMEOUT
                : AgentTerminateMode.CANCELLED,
              turnsUsed: turnCounter,
            };
          }

          // Handle retry events — reset all per-attempt state so a successful
          // retry does not inherit stale data (e.g. wasOutputTruncated) from a
          // previous attempt that may have hit MAX_TOKENS.
          //
          // 日本語
          // 再試行イベントを処理します。試行ごとの状態をすべてリセットし、
          // MAX_TOKENS に達した可能性がある以前の試行の wasOutputTruncated などを、
          // 成功した再試行に持ち越さないようにします。
          if (streamEvent.type === 'retry') {
            if (
              checkSubagentLoop({
                type: LlmEventType.Retry,
                ...('isContinuation' in streamEvent
                  ? { isContinuation: streamEvent.isContinuation }
                  : {}),
              })
            ) {
              terminateMode = AgentTerminateMode.LOOP_DETECTED;
              loopDetectedInStream = true;
              break;
            }
            if (streamEvent.maxOutputTokensEscalated !== undefined) {
              stickyMaxOutputTokens = streamEvent.maxOutputTokensEscalated;
            }
            functionCalls.length = 0;
            loopGuardStreamedCallIds.clear();
            roundText = '';
            roundThoughtText = '';
            lastUsage = undefined;
            currentResponseId = undefined;
            wasOutputTruncated = false;
            continue;
          }

          // LlmChat already mutated its own history; surface to the debug
          // log so subagent compactions show up alongside the main session's.
          //
          // 日本語
          // LlmChat は自身の履歴を更新済みです。
          // サブエージェントの圧縮もメインセッションの圧縮と並べて確認できるよう、デバッグログに記録します。
          if (streamEvent.type === 'compressed') {
            this.runtimeContext
              .getDebugLogger()
              .debug(
                `[AGENT-COMPACT] subagent=${this.subagentId} round=${turnCounter} ` +
                  `tokens ${streamEvent.info.originalTokenCount} -> ${streamEvent.info.newTokenCount}`,
              );
            continue;
          }

          // Handle chunk events
          //
          // 日本語
          // チャンクイベントを処理します。
          if (streamEvent.type === 'chunk') {
            const resp = streamEvent.value;
            // Track the response ID for tool call correlation
            //
            // 日本語
            // ツール呼び出しとの対応づけに使う応答 ID を記録します。
            if (resp.responseId) {
              currentResponseId = resp.responseId;
            }
            const chunkFunctionCalls = resp.functionCalls ?? [];
            functionCalls.push(...chunkFunctionCalls);
            if (
              resp.candidates?.[0]?.finishReason === FinishReason.MAX_TOKENS
            ) {
              wasOutputTruncated = true;
            }
            const content = resp.candidates?.[0]?.content;
            const parts = content?.parts || [];
            for (const p of parts) {
              const txt = p.text;
              const isThought = p.thought ?? false;
              if (txt && isThought) roundThoughtText += txt;
              if (txt && !isThought) roundText += txt;
              if (txt)
                this.eventEmitter?.emit(AgentEventType.STREAM_TEXT, {
                  subagentId: this.subagentId,
                  runId,
                  round: turnCounter,
                  text: txt,
                  thought: isThought,
                  timestamp: Date.now(),
                });
            }
            if (resp.usageMetadata) lastUsage = resp.usageMetadata;

            const thoughtSummary = getThoughtSummary(resp);
            if (
              thoughtSummary &&
              checkSubagentLoop({
                type: LlmEventType.Thought,
                value: thoughtSummary,
              })
            ) {
              terminateMode = AgentTerminateMode.LOOP_DETECTED;
              loopDetectedInStream = true;
              break;
            }

            const responseText = getResponseText(resp);
            if (
              responseText &&
              checkSubagentLoop({
                type: LlmEventType.Content,
                value: responseText,
              })
            ) {
              terminateMode = AgentTerminateMode.LOOP_DETECTED;
              loopDetectedInStream = true;
              break;
            }

            for (const fc of chunkFunctionCalls) {
              const toolName = String(fc.name);
              // Provider-duplicate emissions of an already-streamed call id
              // execute once (dedupeToolCallsById collapses them), so they
              // count once. Id-less calls are never deduped, mirroring
              // dedupeToolCallsById.
              //
              // 日本語
              // プロバイダーがストリーミング済みの呼び出し ID を繰り返しても、
              // dedupeToolCallsById でまとめるため、実行もカウントも1回です。
              // ID のない呼び出しは、dedupeToolCallsById と同様に、
              // 重複としてまとめません。
              if (fc.id) {
                if (loopGuardStreamedCallIds.has(fc.id)) {
                  continue;
                }
                loopGuardStreamedCallIds.add(fc.id);
              }
              if (
                checkSubagentLoop({
                  type: LlmEventType.ToolCallRequest,
                  value: {
                    callId: fc.id ?? `${toolName}-${Date.now()}`,
                    providerCallId: getProviderToolCallId(fc),
                    name: toolName,
                    args: (fc.args ?? {}) as Record<string, unknown>,
                    isClientInitiated: false,
                    prompt_id: promptId,
                    response_id: currentResponseId,
                    wasOutputTruncated,
                  },
                })
              ) {
                terminateMode = AgentTerminateMode.LOOP_DETECTED;
                loopDetectedInStream = true;
                break;
              }
            }
            if (loopDetectedInStream) {
              break;
            }

            const finishReason = resp.candidates?.[0]?.finishReason;
            if (
              finishReason &&
              checkSubagentLoop({
                type: LlmEventType.Finished,
                value: {
                  reason: finishReason,
                  usageMetadata: resp.usageMetadata,
                },
              })
            ) {
              terminateMode = AgentTerminateMode.LOOP_DETECTED;
              loopDetectedInStream = true;
              break;
            }
          }
        }

        if (sharedRound) {
          // A round cancelled before its batch ends the run at once; a
          // cancelled batch keeps its results, and the run ends at the next
          // round's check.
          //
          // 日本語
          // バッチの前にラウンドをキャンセルすると実行はすぐに終了します。
          // バッチのキャンセルでは結果を保持し、
          // 次のラウンドの確認で実行を終了します。
          if (sharedRound.stop === 'cancelled' && !sharedRound.toolStep) {
            return {
              text: finalText,
              terminateMode: retryWaitScope?.timedOut()
                ? AgentTerminateMode.TIMEOUT
                : AgentTerminateMode.CANCELLED,
              turnsUsed: turnCounter,
            };
          }
          roundText = sharedRound.text;
          if (sharedRound.stop === 'loop_detected') {
            terminateMode = AgentTerminateMode.LOOP_DETECTED;
            loopDetectedInStream = true;
          } else if (sharedRound.timedOut) {
            terminateMode = AgentTerminateMode.TIMEOUT;
            break;
          }
        }

        if (loopDetectedInStream) {
          break;
        }

        if (
          !sharedRound &&
          finishModelRound(roundText, roundThoughtText, lastUsage)
        ) {
          terminateMode = AgentTerminateMode.TIMEOUT;
          break;
        }

        const toolCallResult = sharedRound
          ? sharedRound.toolStep
          : functionCalls.length > 0
            ? await this.processFunctionCalls(
                functionCalls,
                roundAbortController,
                promptId,
                turnCounter,
                toolsList,
                currentResponseId,
                wasOutputTruncated,
                handledToolCallFingerprints,
                duplicateProviderToolCallResponseIds,
              )
            : undefined;
        if (toolCallResult) {
          if (toolCallResult.repeatedDuplicateProviderToolCall) {
            terminateMode = AgentTerminateMode.LOOP_DETECTED;
            break;
          }
          if (toolCallResult.hookStopReason !== undefined) {
            // The results answer the calls, should the agent be resumed.
            //
            // 日本語
            // エージェントを再開した場合、保存した結果をツール呼び出しへの応答として使います。
            for (const message of toolCallResult.messages) {
              chat.addHistory(message);
            }
            finalText = `A hook stopped the agent: ${toolCallResult.hookStopReason}`;
            terminateMode = AgentTerminateMode.HOOK_STOPPED;
            break;
          }
          currentMessages = toolCallResult.messages;

          const externalInputs = this.drainExternalInputs(options);
          if (externalInputs.length > 0) {
            // Append to the tool-response user message so external input rides
            // alongside the tool results the model is about to see.
            // processFunctionCalls always returns exactly one user-role entry.
            //
            // 日本語
            // ツール結果を持つユーザーメッセージに外部入力を追加します。
            // モデルは、これから受け取るツール結果と外部入力を一緒に参照できます。
            // processFunctionCalls は、ユーザーロールの項目を常に正確に1件返します。
            const last = currentMessages[currentMessages.length - 1];
            last.parts!.push(
              ...this.externalInputsToParts(externalInputs, true),
            );
            // Emit one event per injection so observers (e.g. the JSONL
            // transcript writer) can persist each external message as a
            // user-role record. The framing prefix is stripped — the prefix
            // is a model-facing detail, not part of the original message.
            //
            // 日本語
            // 外部メッセージを挿入するたびにイベントを1件発行します。
            // JSONL のトランスクリプト書き込みなどの監視側は、
            // 外部メッセージごとにユーザーロールの記録を保存できます。
            // モデルへ渡すためだけの接頭辞は、元のメッセージにはないので取り除きます。
            this.emitExternalInputEvents(externalInputs);
          }
          if ((currentMessages[0]?.parts?.length ?? 0) === 0) {
            terminateMode = AgentTerminateMode.ERROR;
            break;
          }
        } else {
          const immediateExternalInputs = this.drainExternalInputs(options);
          if (immediateExternalInputs.length > 0) {
            currentMessages = this.externalInputsToContent(
              immediateExternalInputs,
            );
            this.emitExternalInputEvents(immediateExternalInputs);
          } else if (options?.shouldWaitForExternalMessages?.()) {
            this.eventEmitter?.emit(AgentEventType.ROUND_END, {
              subagentId: this.subagentId,
              round: turnCounter,
              promptId,
              timestamp: Date.now(),
            } as AgentRoundEvent);

            const waitResult = await this.waitForExternalInputs(
              options,
              abortController,
              startTime,
              turnCounter,
            );
            if (waitResult.terminateMode) {
              finalText = roundText.trim();
              terminateMode = waitResult.terminateMode;
              break;
            }
            if (waitResult.inputs.length > 0) {
              currentMessages = this.externalInputsToContent(waitResult.inputs);
              this.emitExternalInputEvents(waitResult.inputs);
              continue;
            }

            if (roundText && roundText.trim().length > 0) {
              finalText = roundText.trim();
              break;
            }
            currentMessages = [
              {
                role: 'user',
                parts: [
                  {
                    text: 'Please provide the final result now and stop calling tools.',
                  },
                ],
              },
            ];
            continue;
          } else {
            // No tool calls — treat this as the model's final answer.
            //
            // 日本語
            // ツール呼び出しがなければ、モデルの最終回答として扱います。
            if (roundText && roundText.trim().length > 0) {
              finalText = roundText.trim();
              // Emit ROUND_END for the final round so all consumers see it.
              // Previously this was skipped, requiring AgentInteractive to
              // compensate with an explicit flushStreamBuffers() call.
              //
              // 日本語
              // 最後のラウンドもすべての利用側が認識できるよう、ROUND_END を発行します。
              // 以前は省略されていたため、AgentInteractive は
              // flushStreamBuffers() を明示的に呼んで補っていました。
              this.eventEmitter?.emit(AgentEventType.ROUND_END, {
                subagentId: this.subagentId,
                round: turnCounter,
                promptId,
                timestamp: Date.now(),
              } as AgentRoundEvent);
              // null terminateMode = normal text completion
              //
              // 日本語
              // terminateMode が null なら通常のテキスト完了です。
              break;
            }
            // Otherwise, nudge the model to finalize a result.
            //
            // 日本語
            // それ以外の場合は、モデルに結果をまとめるよう促します。
            currentMessages = [
              {
                role: 'user',
                parts: [
                  {
                    text: 'Please provide the final result now and stop calling tools.',
                  },
                ],
              },
            ];
          }
        }

        this.eventEmitter?.emit(AgentEventType.ROUND_END, {
          subagentId: this.subagentId,
          round: turnCounter,
          promptId,
          timestamp: Date.now(),
        } as AgentRoundEvent);
      } catch (error) {
        // The time limit aborted a retry wait: the request or its stream
        // rejects with the abort, which is this agent's TIMEOUT, not an error.
        //
        // 日本語
        // 制限時間で再試行の待機を中断した場合は、要求またはストリームが拒否されます。
        // この場合、エージェントの結果はエラーではなく TIMEOUT です。
        if (retryWaitScope?.timedOut()) {
          terminateMode = AgentTerminateMode.TIMEOUT;
          break;
        }
        throw error;
      } finally {
        retryWaitScope?.close();
        // Reverse-cleanup fires whether the iteration ended normally, broke,
        // returned, or threw — preventing parent-listener accumulation on
        // long-running parents like the per-message roundAbortController in
        // AgentInteractive or the session-lived externalSignal in headless.
        //
        // 日本語
        // 正常終了、break、return、例外のいずれでも親側の後片付けを実行します。
        // 親のリスナーが蓄積しないようにするためです。
        // 長寿命の親には、AgentInteractive のメッセージごとの roundAbortController や、
        // ヘッドレスのセッション中に使い続ける externalSignal があります。
        roundAbortController.abort();
      }
    }

    return {
      text: finalText,
      terminateMode,
      turnsUsed: turnCounter,
      ...(terminateMode === AgentTerminateMode.LOOP_DETECTED
        ? {
            loopType: toolCallCap.getStop()
              ? LoopType.TURN_TOOL_CALL_CAP
              : null,
          }
        : {}),
    };
  }

  /**
   * Observes the retry waits of one round's request: republishes them as
   * RETRY_WAIT events and, under `enforceTimeLimitDuringRetryWait`, aborts the
   * round once the agent's time limit passes while a wait is active. `close()`
   * ends every wait still registered and ignores later notifications, so a
   * late callback cannot reach the next round.
   *
   * 日本語
   * 1ラウンドの要求に対する再試行の待機を監視し、RETRY_WAIT イベントとして再発行します。
   * enforceTimeLimitDuringRetryWait が有効で、待機中にエージェントの制限時間を過ぎたらラウンドを中断します。
   * close() は登録中の待機をすべて終了し、以降の通知を無視します。遅れて届くコールバックが次のラウンドに影響しないようにします。
   */
  private createRetryWaitScope(
    round: number,
    promptId: string,
    roundAbortController: AbortController,
    startTime: number,
    options?: ReasoningLoopOptions,
  ): RetryWaitScope | undefined {
    const deadline =
      options?.enforceTimeLimitDuringRetryWait && options.maxTimeMinutes
        ? startTime + options.maxTimeMinutes * 60 * 1000
        : undefined;
    const emitter = this.eventEmitter;
    if (!emitter && deadline === undefined) return undefined;

    const active = new Set<string>();
    let closed = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clearTimer = (): void => {
      if (timer) clearTimeout(timer);
      timer = undefined;
    };
    const armDeadline = (): void => {
      if (deadline === undefined) return;
      // Deferred even when already past, so the abort never runs inside the
      // retry layer's own start notification.
      //
      // 日本語
      // 制限時間をすでに過ぎていても、中断は後で実行します。
      // 再試行処理自身の開始通知の途中で中断が実行されないようにします。
      timer = setTimeout(
        () => {
          timer = undefined;
          if (closed || active.size === 0) return;
          if (roundAbortController.signal.aborted) return;
          if (Date.now() < deadline) {
            armDeadline();
            return;
          }
          timedOut = true;
          roundAbortController.abort(
            new Error('Agent time limit reached during a retry wait.'),
          );
        },
        Math.min(Math.max(0, deadline - Date.now()), MAX_TIMER_DELAY_MS),
      );
    };
    const publish = (event: RetryWaitEvent): void => {
      emitter?.emit(AgentEventType.RETRY_WAIT, {
        ...event,
        subagentId: this.subagentId,
        round,
        promptId,
        timestamp: Date.now(),
      });
    };
    const observer = (event: RetryWaitEvent): void => {
      if (closed) return;
      if (event.phase === 'start') {
        if (active.has(event.waitId)) return;
        active.add(event.waitId);
        publish(event);
        if (active.size === 1) armDeadline();
        return;
      }
      if (!active.delete(event.waitId)) return;
      publish(event);
      if (active.size === 0) clearTimer();
    };
    return {
      run: (fn) => runWithRetryWaitObserver(observer, fn),
      bind: (iterator) => bindRetryWaitObserver(observer, iterator),
      timedOut: () => timedOut,
      close: () => {
        if (closed) return;
        closed = true;
        clearTimer();
        for (const waitId of active) publish({ phase: 'end', waitId });
        active.clear();
      },
    };
  }

  /**
   * One round on the shared agent loop (`experimental.unifiedAgentLoop`): the
   * model round and its tool batch run in one `runAgentLoop` call, on the
   * event-bus kernel under `experimental.eventBusAgentLoop`. The round is a
   * `Turn` over this agent's chat, whose events are mapped as the current
   * round maps its chunks; the batch runs on this agent's scheduler.
   *
   * 日本語
   * experimental.unifiedAgentLoop で使う共有エージェントループの1ラウンドです。
   * モデルラウンドとツールバッチを1回の runAgentLoop で処理します。experimental.eventBusAgentLoop が有効ならイベントバスの基盤で実行します。
   * このエージェントのチャットに対する Turn でラウンドを実行し、現在のラウンドのチャンクと同じ方法でイベントを変換します。ツールバッチはこのエージェントのスケジューラーで動きます。
   */
  private async runSharedRound(params: {
    chat: LlmChat;
    messageParams: {
      message: Part[];
      config: Pick<GenerateContentConfig, 'tools' | 'maxOutputTokens'>;
    };
    promptId: string;
    round: number;
    runId: string;
    retryWaitScope: RetryWaitScope | undefined;
    abortController: AbortController;
    toolsList: FunctionDeclaration[];
    duplicates: AgentLoopDuplicateState;
    refusedDuplicates: AgentLoopDuplicateState;
    checkSubagentLoop: (event: ServerLlmStreamEvent) => boolean;
    onMaxOutputTokensEscalated: (limit: number) => void;
    /** After the stream; true when the time limit has passed. （ストリームが終わってから確認し、制限時間を過ぎていれば true です。） */
    finishModelRound: (
      text: string,
      thoughtText: string,
      usage: GenerateContentResponseUsageMetadata | undefined,
    ) => boolean;
  }): Promise<SharedRoundResult> {
    const { promptId, round, runId, retryWaitScope, checkSubagentLoop } =
      params;
    const { signal } = params.abortController;
    const { tools, maxOutputTokens } = params.messageParams.config;
    const debugLogger = this.runtimeContext.getDebugLogger();
    if (this.codeModeToolsUnprepared()) await this.prepareTools();
    const step = this.sharedToolStep(params);
    const model = {
      text: '',
      thoughtText: '',
      usageMetadata: undefined as
        | GenerateContentResponseUsageMetadata
        | undefined,
      responseId: undefined as string | undefined,
      wasOutputTruncated: false,
      stopped: false,
      timedOut: false,
    };
    const emitText = (text: string, thought: boolean) =>
      this.eventEmitter?.emit(AgentEventType.STREAM_TEXT, {
        subagentId: this.subagentId,
        runId,
        round,
        text,
        thought,
        timestamp: Date.now(),
      });
    const turnRound = turnModelRound(
      params.chat,
      this.modelConfig.model ||
        this.runtimeContext.getModel() ||
        DEFAULT_QWEN_MODEL,
      {
        requestConfig: {
          tools,
          ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        },
        // A failed request ends the run as it does on the current round.
        //
        // 日本語
        // 要求に失敗したら、現行のラウンドと同様に実行を終了します。
        throwErrors: true,
        onStreamReady: () => {
          this.eventEmitter?.emit(AgentEventType.ROUND_START, {
            subagentId: this.subagentId,
            round,
            promptId,
            timestamp: Date.now(),
          });
        },
        onChunk: ({ text, thoughtText, responseId, usageMetadata }) => {
          if (responseId) model.responseId = responseId;
          if (usageMetadata) model.usageMetadata = usageMetadata;
          // A loop stop on Thought can close the stream before Content.
          //
          // 日本語
          // Thought でループ停止の条件に達すると、Content が届く前にストリームを閉じる場合があります。
          if (thoughtText) {
            model.thoughtText += thoughtText;
            emitText(thoughtText, true);
          }
          if (text) {
            model.text += text;
            emitText(text, false);
          }
        },
      },
    );
    // The request and its stream run under this round's retry-wait observer,
    // and the batch gets this agent's requests for the round's calls.
    //
    // 日本語
    // 要求とストリームは、このラウンドの再試行待機の監視下で動きます。
    // バッチには、このエージェントがラウンドの呼び出しに対して生成した要求を渡します。
    const source: ModelRoundSource = {
      sendRound: (request, roundSignal) => {
        const stream = turnRound.sendRound(request, roundSignal);
        return withAgentRequests(
          retryWaitScope ? retryWaitScope.bind(stream) : stream,
          step,
          () => model,
        );
      },
    };
    const useEventBus =
      this.runtimeContext.isEventBusAgentLoopEnabled?.('agent-core') === true;
    debugLogger.debug(
      `[AgentCore] subagent ${this.subagentId} round ${round} on the shared agent loop${useEventBus ? ' on the event bus' : ''} (prompt ${promptId})`,
    );

    const resetAttempt = () => {
      model.text = '';
      model.thoughtText = '';
      model.usageMetadata = undefined;
      model.responseId = undefined;
      model.wasOutputTruncated = false;
    };
    const stopRound = (): AgentLoopStopReason => {
      model.stopped = true;
      return 'loop_detected';
    };
    const loop = await runAgentLoop({
      client: source,
      config: this.runtimeContext,
      signal,
      first: {
        parts: params.messageParams.message,
        promptId,
        options: { type: SendMessageType.UserQuery },
      },
      maxRounds: 1,
      ...step.options,
      useEventBus,
      host: {
        ...step.host,
        onModelEvent: (event): AgentLoopStopReason | void => {
          switch (event.type) {
            case LlmEventType.Retry: {
              if (
                checkSubagentLoop({
                  type: LlmEventType.Retry,
                  ...(event.isContinuation !== undefined
                    ? { isContinuation: event.isContinuation }
                    : {}),
                })
              )
                return stopRound();
              if (event.maxOutputTokensEscalated !== undefined) {
                params.onMaxOutputTokensEscalated(
                  event.maxOutputTokensEscalated,
                );
              }
              resetAttempt();
              return;
            }
            case LlmEventType.ModelFallback:
              // The calls and output of the model that gave up are dropped.
              //
              // 日本語
              // 処理を断念したモデルの呼び出しと出力を破棄します。
              resetAttempt();
              return;
            case LlmEventType.UserCancelled:
              if (signal.aborted) model.stopped = true;
              return;
            case LlmEventType.ChatCompressed:
              debugLogger.debug(
                `[AGENT-COMPACT] subagent=${this.subagentId} round=${round} ` +
                  `tokens ${event.value?.originalTokenCount} -> ${event.value?.newTokenCount}`,
              );
              return;
            case LlmEventType.Thought:
              if (
                checkSubagentLoop({
                  type: LlmEventType.Thought,
                  value: event.value,
                })
              )
                return stopRound();
              return;
            case LlmEventType.Content:
              if (
                event.value &&
                checkSubagentLoop({
                  type: LlmEventType.Content,
                  value: event.value,
                })
              )
                return stopRound();
              return;
            case LlmEventType.ToolCallRequest:
              // One event per call id: the stream drops a repeated one.
              //
              // 日本語
              // 呼び出し ID ごとにイベントは1件です。ストリームは重複を除外します。
              if (
                checkSubagentLoop({
                  type: LlmEventType.ToolCallRequest,
                  value: {
                    ...event.value,
                    isClientInitiated: false,
                    response_id: model.responseId,
                    wasOutputTruncated: model.wasOutputTruncated,
                  },
                })
              )
                return stopRound();
              return;
            case LlmEventType.Finished: {
              const { reason, usageMetadata } = event.value;
              if (reason === FinishReason.MAX_TOKENS) {
                model.wasOutputTruncated = true;
              }
              if (
                checkSubagentLoop({
                  type: LlmEventType.Finished,
                  value: { reason, usageMetadata },
                })
              )
                return stopRound();
              return;
            }
            default:
              return;
          }
        },
        onRoundEnd: (): AgentLoopStopReason | void => {
          if (model.stopped) return;
          if (
            params.finishModelRound(
              model.text,
              model.thoughtText,
              model.usageMetadata,
            )
          ) {
            model.timedOut = true;
            return 'surface_ended';
          }
          const calls = step.requestCount();
          if (calls > 0) {
            debugLogger.debug(
              `[AgentCore] subagent ${this.subagentId} round ${round} tool batch on the shared loop (prompt ${promptId}, ${calls} call(s))`,
            );
          }
        },
      },
    });
    return {
      ...(loop.reason === 'completed' || loop.reason === 'next_round'
        ? {}
        : { stop: loop.reason }),
      timedOut: model.timedOut,
      text: model.text,
      // A batch ran: its results, kept even when it was cancelled.
      //
      // 日本語
      // バッチを実行した場合の結果です。キャンセルされても保持します。
      ...(loop.parts ? { toolStep: step.finish(loop) } : {}),
    };
  }

  /**
   * A round's tool batch on this agent's scheduler. The batch answers a
   * provider replay in place and orders and finalizes the results; the agent
   * keeps its events, approvals and hooks, and refuses a call it may not run.
   * The results go to the agent's chat only: the batch neither records them
   * in the session's transcript nor counts the calls toward the session's
   * tool calls.
   *
   * 日本語
   * このエージェントのスケジューラーで処理する、ラウンドのツールバッチです。
   * プロバイダーが再送した呼び出しにはその場で応答し、結果の順序を揃えて確定します。エージェント独自のイベント、承認、フックを維持し、許可されない呼び出しは拒否します。
   * 結果はエージェントのチャットだけへ渡します。セッションのトランスクリプトへの記録やセッションのツール呼び出し回数への計上は行いません。
   */
  private sharedToolStep(params: {
    abortController: AbortController;
    promptId: string;
    round: number;
    toolsList: FunctionDeclaration[];
    duplicates: AgentLoopDuplicateState;
    refusedDuplicates: AgentLoopDuplicateState;
  }): SharedToolStep {
    const { abortController, promptId, round } = params;
    const debugLogger = this.runtimeContext.getDebugLogger();
    const declaredToolNames = new Set(params.toolsList.map((t) => t.name));
    const generatedCallIdBase = randomUUID();
    const declaredNames = new Map<ToolCallRequestInfo, string | undefined>();
    const callIds = new Set<string>();
    const refusals = new Map<ToolCallRequestInfo, string | undefined>();
    const durations = new Map<string, number>();
    let replayIndex = 0;
    return {
      request: (fc) => {
        // A provider may stream one call id twice; the agent runs it once
        // and answers it once.
        //
        // 日本語
        // プロバイダーが同じ呼び出し ID を2回ストリームに流しても、
        // エージェントが実行して応答するのは1回です。
        if (fc.id) {
          if (callIds.has(fc.id)) return undefined;
          callIds.add(fc.id);
        }
        const request = this.buildToolCallRequest(
          fc,
          fc.id ??
            `${fc.name ?? 'tool'}-${generatedCallIdBase}-${declaredNames.size}`,
          promptId,
          undefined,
          false,
        );
        declaredNames.set(request, fc.name);
        return request;
      },
      reset: () => {
        declaredNames.clear();
        callIds.clear();
      },
      settle: ({ responseId, wasOutputTruncated }) => {
        for (const request of declaredNames.keys()) {
          request.response_id = responseId;
          request.wasOutputTruncated = wasOutputTruncated;
        }
      },
      requestCount: () => declaredNames.size,
      options: {
        duplicates: params.duplicates,
        duplicateStateForCall: (request) => {
          // MCP registrations can change while the model is still streaming.
          //
          // 日本語
          // モデルがストリーミング中でも、MCP の登録内容は変わることがあります。
          if (!refusals.has(request)) {
            refusals.set(
              request,
              this.toolCallRefusal(
                declaredNames.get(request),
                declaredToolNames,
              ),
            );
          }
          return refusals.get(request)
            ? params.refusedDuplicates
            : params.duplicates;
        },
        // The results of an aborted batch stay; the run ends at the next
        // round's abort check, as on the current tool step.
        //
        // 日本語
        // 中断したバッチも結果を保持します。現行ツールステップと同様に、
        // 次のラウンドで中断を確認したときに実行を終了します。
        keepCancelledResults: true,
        // Results are left unrecorded: they belong to the agent's chat.
        //
        // 日本語
        // 結果はエージェントのチャットに属するため、ここでは記録しません。
        deferRecording: true,
        executor: {
          run: async (calls, _signal, hooks) => {
            const settled = new Map<string, AgentLoopSettledCall>();
            const launched: ToolCallRequestInfo[] = [];
            for (const request of calls) {
              const { callId, name, args } = request;
              const refusal = refusals.get(request);
              if (!refusal) {
                if (hooks.beforeLaunch(request, [])) launched.push(request);
                continue;
              }
              const responseParts: Part[] = [
                {
                  functionResponse: {
                    id: callId,
                    name,
                    response: { error: refusal },
                  },
                },
              ];
              this.emitSyntheticToolError({
                callId,
                name,
                args,
                errorMessage: refusal,
                responseParts,
                resultDisplay: refusal,
                currentRound: round,
              });
              settled.set(callId, {
                status: 'error',
                request,
                response: {
                  callId,
                  responseParts,
                  resultDisplay: refusal,
                  error: new Error(refusal),
                  errorType: undefined,
                  executionStatus: 'not_started',
                },
              });
              durations.set(callId, 0);
            }
            if (launched.length > 0) {
              await this.scheduleToolCalls({
                requests: launched,
                abortController,
                currentRound: round,
                declaredToolNames,
                isFinished: hooks.isFinished,
                onSettled: (call) => {
                  settled.set(call.response.callId, call);
                  durations.set(call.response.callId, call.durationMs);
                },
              });
            }
            return calls.flatMap(({ callId }) => settled.get(callId) ?? []);
          },
        },
      },
      host: {
        // The agent's run does not end on a tool that ends the turn.
        //
        // 日本語
        // ターンを終えるツールでも、エージェントの実行自体は終了しません。
        endsOnTerminateTurn: () => false,
        onToolResult: ({ request, response, origin }) => {
          if (origin !== 'replayed') return;
          const errorMessage =
            response.error?.message ??
            'Duplicate provider tool call was ignored.';
          debugLogger.debug(
            `[processFunctionCalls] Suppressing duplicate provider tool-call id: ${request.providerCallId ?? request.callId} (tool: ${request.name}, round: ${round})`,
          );
          this.emitSyntheticToolError({
            callId: `${request.callId}:duplicate:${round}:${replayIndex++}`,
            name: request.name,
            args: request.args,
            errorMessage,
            responseParts: response.responseParts,
            resultDisplay: response.resultDisplay,
            currentRound: round,
          });
          durations.set(request.callId, 0);
        },
      },
      finish: (batch) => {
        if (batch.reason === 'duplicate_provider_call') {
          debugLogger.debug(
            `[processFunctionCalls] Dropping batch after a repeated duplicate provider tool-call id (round: ${round})`,
          );
          return {
            messages: [{ role: 'user', parts: [] }],
            repeatedDuplicateProviderToolCall: true,
          };
        }
        const responses = batch.responses ?? [];
        this.eventEmitter?.emit(AgentEventType.TOOL_RESPONSES_FINALIZED, {
          subagentId: this.subagentId,
          round,
          responses: responses.map(({ callId, parts }) => {
            const durationMs = durations.get(callId);
            return {
              callId,
              responseParts: parts,
              ...(durationMs !== undefined ? { durationMs } : {}),
            };
          }),
          timestamp: Date.now(),
        });
        return {
          messages: [{ role: 'user', parts: batch.parts ?? [] }],
          repeatedDuplicateProviderToolCall: false,
          ...(batch.hookStopReason !== undefined
            ? { hookStopReason: batch.hookStopReason }
            : {}),
        };
      },
    };
  }

  private drainExternalInputs(
    options?: ReasoningLoopOptions,
  ): AgentExternalInput[] {
    return options?.getExternalMessages?.() ?? [];
  }

  private externalInputText(
    input: AgentExternalInput,
    leadingNewline: boolean,
  ): string {
    const text =
      typeof input === 'string'
        ? `${EXTERNAL_MESSAGE_PREFIX} ${input}`
        : input.text;
    return leadingNewline ? `\n${text}` : text;
  }

  private externalInputsToParts(
    inputs: AgentExternalInput[],
    leadingNewline: boolean,
  ): Part[] {
    return inputs.map((input) => ({
      text: this.externalInputText(input, leadingNewline),
    }));
  }

  private externalInputsToContent(inputs: AgentExternalInput[]): Content[] {
    return [
      {
        role: 'user',
        parts: this.externalInputsToParts(inputs, false),
      },
    ];
  }

  private emitExternalInputEvents(inputs: AgentExternalInput[]): void {
    for (const input of inputs) {
      this.eventEmitter?.emit(AgentEventType.EXTERNAL_MESSAGE, {
        subagentId: this.subagentId,
        kind: typeof input === 'string' ? 'message' : input.kind,
        text: typeof input === 'string' ? input : input.text,
        timestamp: Date.now(),
      });
    }
  }

  private hasTurnBudgetForAnotherRound(
    options: ReasoningLoopOptions | undefined,
    turnCounter: number,
  ): boolean {
    return !options?.maxTurns || turnCounter < options.maxTurns;
  }

  private getRemainingTimeMs(
    options: ReasoningLoopOptions | undefined,
    startTime: number,
  ): number | undefined {
    if (!options?.maxTimeMinutes) return undefined;
    return options.maxTimeMinutes * 60 * 1000 - (Date.now() - startTime);
  }

  private async waitForExternalInputs(
    options: ReasoningLoopOptions,
    abortController: AbortController,
    startTime: number,
    turnCounter: number,
  ): Promise<{
    inputs: AgentExternalInput[];
    terminateMode?: AgentTerminateMode;
  }> {
    while (true) {
      const immediate = this.drainExternalInputs(options);
      if (immediate.length > 0) {
        return { inputs: immediate };
      }

      if (abortController.signal.aborted) {
        return { inputs: [], terminateMode: AgentTerminateMode.CANCELLED };
      }

      if (!this.hasTurnBudgetForAnotherRound(options, turnCounter)) {
        return { inputs: [], terminateMode: AgentTerminateMode.MAX_TURNS };
      }

      const remainingTimeMs = this.getRemainingTimeMs(options, startTime);
      if (remainingTimeMs !== undefined && remainingTimeMs <= 0) {
        return { inputs: [], terminateMode: AgentTerminateMode.TIMEOUT };
      }

      if (!options.waitForExternalMessages) {
        return { inputs: [] };
      }

      if (!options.shouldWaitForExternalMessages?.()) {
        return { inputs: [] };
      }

      const waitAbortController = createChildAbortController(abortController);
      let timedOut = false;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      if (remainingTimeMs !== undefined) {
        timeout = setTimeout(() => {
          timedOut = true;
          waitAbortController.abort();
        }, remainingTimeMs);
        timeout.unref?.();
      }

      try {
        const inputs = await options.waitForExternalMessages(
          waitAbortController.signal,
        );
        if (abortController.signal.aborted) {
          return { inputs: [], terminateMode: AgentTerminateMode.CANCELLED };
        }
        if (timedOut) {
          return { inputs: [], terminateMode: AgentTerminateMode.TIMEOUT };
        }
        if (inputs.length > 0) {
          return { inputs };
        }
        if (!options.shouldWaitForExternalMessages?.()) {
          return { inputs: [] };
        }
      } catch (error) {
        if (abortController.signal.aborted) {
          return { inputs: [], terminateMode: AgentTerminateMode.CANCELLED };
        }
        if (timedOut) {
          return { inputs: [], terminateMode: AgentTerminateMode.TIMEOUT };
        }
        throw error;
      } finally {
        if (timeout) clearTimeout(timeout);
        // Aborting the child fires reverse-cleanup of its listener on the
        // parent; no-op if it already aborted from the parent or the timeout.
        //
        // 日本語
        // 子を中断すると、親に登録したリスナーを解除します。
        // 親またはタイムアウトですでに中断した場合は何もしません。
        waitAbortController.abort();
      }
    }
  }

  // ─── Tool Execution ───────────────────────────────────────
  //
  // 日本語
  // ツールの実行です。

  private observeSyntheticToolResultProducer(params: {
    callId: string;
    name: string;
    responseParts: Part[];
  }): void {
    try {
      observeToolResultBoundary({
        stage: 'producer',
        sessionId: this.runtimeContext.getSessionId?.(),
        toolCallId: params.callId,
        toolName: params.name,
        artifacts: [toolResultBoundaryArtifact([], [])],
        values: () => toolResultPartDiagnosticValues(params.responseParts),
      });
    } catch {
      // Diagnostics must not affect agent execution.
      //
      // 日本語
      // 診断処理はエージェントの実行に影響してはいけません。
    }
  }

  private emitSyntheticToolError(params: {
    callId: string;
    name: string;
    args: Record<string, unknown>;
    errorMessage: string;
    responseParts: Part[];
    resultDisplay: ToolResultDisplay | undefined;
    currentRound: number;
    durationMs?: number;
  }): void {
    const lifecycle =
      canonicalToolName(params.name) === ToolNames.TODO_WRITE
        ? undefined
        : createToolLifecycle(this.runtimeContext, params.callId, params.name, {
            subagentId: this.subagentId,
            persist: false,
          }).finish('error', 'not_started');
    this.eventEmitter?.emit(AgentEventType.TOOL_CALL, {
      subagentId: this.subagentId,
      round: params.currentRound,
      callId: params.callId,
      name: params.name,
      args: params.args,
      description: params.errorMessage,
      isOutputMarkdown: false,
      timestamp: Date.now(),
    } as AgentToolCallEvent);

    this.observeSyntheticToolResultProducer(params);

    this.eventEmitter?.emit(AgentEventType.TOOL_RESULT, {
      subagentId: this.subagentId,
      round: params.currentRound,
      callId: params.callId,
      name: params.name,
      lifecycle,
      success: false,
      error: params.errorMessage,
      responseParts: params.responseParts,
      resultDisplay: params.resultDisplay,
      ...(isToolResultBoundaryDiagnosticsEnabled()
        ? { boundaryArtifact: toolResultBoundaryArtifact([], []) }
        : {}),
      durationMs: params.durationMs ?? 0,
      timestamp: Date.now(),
    } as AgentToolResultEvent);

    this.recordToolCallStats(
      params.name,
      false,
      params.durationMs ?? 0,
      params.errorMessage,
    );
  }

  /**
   * Whether the model can actually invoke a skill: declared AND executable.
   *
   * Takes the declaration set rather than reading one, so the caller passes
   * the list it just sent to the model and no second copy exists. A named
   * method rather than an inline closure so a test can read the ANSWER — a
   * test that only checks the two inputs separately stays green when the gate
   * stops combining them, which is how the first version of these tests
   * missed both mutations.
   *
   * 日本語
   * モデルが実際にスキルを呼び出せるかを判定します。宣言済みで、実行も可能である必要があります。
   * 呼び出し元がモデルへ送ったばかりの宣言集合を受け取ります。ここで別に読み取って、同じ内容を重複して持つ必要はありません。判定結果そのものをテストで取得できるよう、無名関数ではなく名前付きのメソッドにしています。2つの入力だけを別々に確認すると、判定でそれらを組み合わせなくなっても通ってしまいます。最初のテストはそのため、どちらの改変も検出できませんでした。
   */
  private canInvokeSkill(
    declaredToolNames: ReadonlySet<string | undefined>,
  ): boolean {
    return (
      (declaredToolNames.has(ToolNames.SKILL) ||
        (this.runtimeContext.getToolMode?.() === ToolMode.CodeModeOnly &&
          declaredToolNames.has(ToolNames.EXEC) &&
          !!this.runtimeContext.getToolRegistry().getTool(ToolNames.SKILL) &&
          this.codeModeAllowedToolNames?.includes(ToolNames.SKILL) === true)) &&
      this.isToolExecutionAllowed(ToolNames.SKILL)
    );
  }

  /**
   * The per-agent `toolConfig.disallowedTools` blocklist, mirroring
   * prepareTools()'s declaration-level filter with the exact same match
   * semantics. Re-checked at invocation level because the tool_call bridge
   * makes invocation independent of declaration — a direct call to an
   * undeclared (blocklisted) tool synthesizes "Tool not found", but a
   * bridged call resolves around the declaration list, so the blocklist
   * must be enforced here too, symmetrically to the execution allowlist
   * re-check (round-6 review, R6-8).
   *
   * 日本語
   * エージェントごとの toolConfig.disallowedTools です。prepareTools() が宣言に適用するフィルターと同じ照合規則を使います。
   * 宣言を見る経路と tool_call で実際の対象を解決する経路の両方で、拒否リストを適用する必要があります。実行用の許可リストと同じように呼び出し時にも再確認します（レビュー第6回、R6-8）。
   */
  private isToolDisallowedByAgentConfig(
    toolName: string,
    toolRegistry?: ToolRegistry,
  ): boolean {
    const disallowed = this.toolConfig?.disallowedTools;
    if (!disallowed?.length) {
      return false;
    }
    const registry = toolRegistry ?? this.runtimeContext.getToolRegistry();
    return matchesAgentToolBlocklist(
      disallowed,
      toolName,
      registry.getPermissionAliases?.(toolName),
      registry.getMcpToolIdentity?.(toolName),
    );
  }

  /**
   * The finite positive allowlist configured for this agent. Wildcard/empty
   * configurations inherit the registry and therefore return `undefined`.
   * A separate execution allowlist also returns `undefined`: fork agents use
   * `toolConfig.tools` as a declaration snapshot while deliberately allowing
   * additional bridged targets through `executionAllowedTools`.
   *
   * 日本語
   * このエージェントに明示的に設定された有限のツール許可リストです。
   * ワイルドカードや空の設定ではレジストリを継承するため、undefined を返します。別の実行用許可リストがある場合も undefined です。分岐は toolConfig.tools を宣言のスナップショットとして使い、橋渡しで追加の対象を許可するかは executionAllowedTools で決めます。
   */
  private getConfiguredToolExecutionAllowlist(): readonly string[] | undefined {
    if (!this.toolConfig || this.executionAllowedTools !== undefined) {
      return undefined;
    }

    const stringTools = this.toolConfig.tools.filter(
      (tool): tool is string => typeof tool === 'string',
    );
    const inlineToolNames = this.toolConfig.tools
      .filter((tool): tool is FunctionDeclaration => typeof tool !== 'string')
      .map((tool) => tool.name)
      .filter((name): name is string => typeof name === 'string');
    if (
      stringTools.includes('*') ||
      (stringTools.length === 0 && inlineToolNames.length === 0)
    ) {
      return undefined;
    }

    const allowed = new Set([...stringTools, ...inlineToolNames]);
    if (
      this.runtimeContext.getToolMode?.() === ToolMode.CodeModeOnly &&
      allowed.has(ToolNames.EXEC)
    ) {
      for (const toolName of this.runtimeContext
        .getToolRegistry()
        .getAllToolNames()) {
        if (getToolExposure(toolName) === 'code-mode-callable') {
          allowed.add(toolName);
        }
      }
    }
    return [...allowed];
  }

  private isToolExecutionAllowed(toolName: string): boolean {
    if (this.isToolDisallowedByAgentConfig(toolName)) {
      return false;
    }
    if (this.executionAllowedTools === undefined) {
      // Code mode declares exec unconditionally (getCodeModeFunctionDeclarations
      // keeps exposure 'exec' regardless of the allowed set), and prepareTools
      // adds tool_search beside it, so a finite configured list that omits
      // them must not refuse the tools the model was shown — the same
      // carve-out the executionAllowedTools branch applies below. Both
      // gateways apply the agent's scoped nested-tool allowlist themselves.
      //
      // 日本語
      // コードモードは常に exec を宣言します。
      // getCodeModeFunctionDeclarations は許可集合にかかわらず、公開区分が 'exec' の宣言を保持します。
      // prepareTools は tool_search も一緒に加えます。
      // 有限の設定リストにこれらがなくても、モデルに見せたツールを拒否しないようにします。
      // 下の executionAllowedTools の経路でも、同じ例外を適用します。
      // どちらの入口でも、エージェントの範囲に限った内部ツールの許可リストを自ら適用します。
      if (
        (toolName === ToolNames.EXEC || toolName === ToolNames.TOOL_SEARCH) &&
        this.runtimeContext.getToolMode?.() === ToolMode.CodeModeOnly
      ) {
        return true;
      }
      const configuredAllowlist = this.getConfiguredToolExecutionAllowlist();
      return (
        configuredAllowlist === undefined ||
        configuredAllowlist.includes(toolName)
      );
    }
    if (
      (toolName === ToolNames.EXEC || toolName === ToolNames.TOOL_SEARCH) &&
      this.runtimeContext.getToolMode?.() === ToolMode.CodeModeOnly
    ) {
      return true;
    }
    if (
      this.runtimeContext.getToolMode?.() === ToolMode.CodeModeOnly &&
      this.executionAllowedExactTools?.has(ToolNames.EXEC) &&
      getToolExposure(toolName) === 'code-mode-callable'
    ) {
      return true;
    }
    if (this.executionAllowedExactTools?.has(toolName)) {
      return true;
    }
    if (!toolName.startsWith('mcp__')) {
      return false;
    }

    // Match MCP patterns against the registry's raw server/tool identity.
    // Comparing provider-sanitized prefixes can merge distinct server names
    // such as "repo.bad" and "repo/bad", so it is unsafe for an allowlist.
    //
    // 日本語
    // MCP のパターンは、レジストリが持つ変換前のサーバー名とツール名に照合します。
    // プロバイダー向けに整形した接頭辞では、異なるサーバー名が同じ値になる場合があるため、
    // 許可リストの判定に使えません。
    const registeredTool = this.runtimeContext
      .getToolRegistry()
      .getTool(toolName) as
      | { serverName?: unknown; serverToolName?: unknown }
      | undefined;
    if (
      typeof registeredTool?.serverName !== 'string' ||
      typeof registeredTool.serverToolName !== 'string'
    ) {
      return false;
    }

    const serverName = registeredTool.serverName;
    const serverToolName = registeredTool.serverToolName;
    const serverPattern = `mcp__${serverName}`;
    const rawToolName = `${serverPattern}__${serverToolName}`;
    if (
      this.executionAllowedExactTools?.has(serverPattern) ||
      this.executionAllowedExactTools?.has(rawToolName)
    ) {
      return true;
    }

    return this.executionAllowedMcpPatterns!.some((pattern) => {
      if (pattern === 'mcp__*') {
        return true;
      }
      if (!pattern.startsWith('mcp__')) {
        return false;
      }
      if (!pattern.endsWith('*')) {
        return false;
      }

      const toolPatternPrefix = `${serverPattern}__`;
      return (
        pattern.startsWith(toolPatternPrefix) &&
        serverToolName.startsWith(pattern.slice(toolPatternPrefix.length, -1))
      );
    });
  }

  /**
   * Processes a list of function calls via CoreToolScheduler.
   *
   * Validates each call against the allowed tools list, schedules authorized
   * calls, collects results, and emits events for each call/result.
   *
   * Validates each call, schedules authorized calls, collects results, and emits events.
   *
   * 日本語
   * 関数呼び出しの一覧を CoreToolScheduler で処理します。
   * 各呼び出しをツールの許可リストと照合し、許可された呼び出しをスケジュールします。結果を収集し、呼び出しと結果のそれぞれについてイベントを発行します。
   */
  async processFunctionCalls(
    functionCalls: FunctionCall[],
    abortController: AbortController,
    promptId: string,
    currentRound: number,
    toolsList: FunctionDeclaration[],
    responseId?: string,
    wasOutputTruncated = false,
    handledToolCallFingerprints = new Map<string, string>(),
    duplicateProviderToolCallResponseIds = new Set<string>(),
  ): Promise<ToolStepResult> {
    if (this.codeModeToolsUnprepared()) await this.prepareTools();
    const responseByCallId = new Map<
      string,
      {
        toolName: string;
        responseParts: Part[];
        persistedOutputFiles?: string[];
        artifacts?: ToolArtifact[];
        durationMs?: number;
      }
    >();
    const uniqueFunctionCalls = dedupeToolCallsById(functionCalls);
    const generatedCallIdBase = randomUUID();
    const callIdByFunctionCall = new Map(
      uniqueFunctionCalls.map((functionCall, index) => [
        functionCall,
        functionCall.id ??
          `${functionCall.name ?? 'tool'}-${generatedCallIdBase}-${index}`,
      ]),
    );

    // The model-visible declarations and the execution allowlist are separate:
    // forks keep the parent's declaration prefix for cache sharing while
    // optionally narrowing which declared tools may actually run.
    //
    // 日本語
    // モデルに見せる宣言と、実行時の許可リストは別です。
    // 分岐はキャッシュを共有するため、親の宣言の接頭辞を維持します。
    // 実際に実行できるツールは、必要に応じて宣言済みの範囲からさらに絞れます。
    const declaredToolNames = new Set(toolsList.map((t) => t.name));
    const isReplayOfHandledCall = (fc: FunctionCall): boolean => {
      const providerCallId = getProviderToolCallId(fc) ?? fc.id;
      return providerCallId
        ? isReplayOfHandledToolCall(
            handledToolCallFingerprints,
            providerCallId,
            getFunctionCallFingerprint(fc),
          )
        : false;
    };
    const repeatedDuplicateCall = findRepeatedDuplicateProviderToolCall(
      uniqueFunctionCalls,
      (fc) => getProviderToolCallId(fc) ?? fc.id,
      isReplayOfHandledCall,
      duplicateProviderToolCallResponseIds,
    );
    if (repeatedDuplicateCall) {
      const providerCallId =
        getProviderToolCallId(repeatedDuplicateCall) ??
        repeatedDuplicateCall.id;
      this.runtimeContext
        .getDebugLogger()
        ?.debug(
          `[processFunctionCalls] Dropping batch after repeated duplicate provider tool-call id: ${providerCallId} (tool: ${String(repeatedDuplicateCall.name)}, round: ${currentRound})`,
        );
      return {
        messages: [{ role: 'user', parts: [] }],
        repeatedDuplicateProviderToolCall: true,
      };
    }

    // Filter unauthorized tool calls before scheduling
    //
    // 日本語
    // 許可されないツール呼び出しを、スケジュール前に除外します。
    const authorizedCalls: FunctionCall[] = [];
    let duplicateEventIndex = 0;
    for (const fc of uniqueFunctionCalls) {
      const callId = callIdByFunctionCall.get(fc)!;
      const providerCallId = getProviderToolCallId(fc) ?? fc.id;
      const toolName = String(fc.name);
      const args = (fc.args ?? {}) as Record<string, unknown>;

      const errorMessage = this.toolCallRefusal(fc.name, declaredToolNames);

      if (errorMessage) {
        const functionResponsePart = {
          functionResponse: {
            id: callId,
            name: toolName,
            response: { error: errorMessage },
          },
        };

        this.emitSyntheticToolError({
          callId,
          name: toolName,
          args,
          errorMessage,
          responseParts: [functionResponsePart],
          resultDisplay: errorMessage,
          currentRound,
        });

        responseByCallId.set(callId, {
          toolName,
          responseParts: [functionResponsePart],
          durationMs: 0,
        });
        continue;
      }

      if (providerCallId) {
        if (isReplayOfHandledCall(fc)) {
          markDuplicateProviderToolCallResponseSent(
            providerCallId,
            duplicateProviderToolCallResponseIds,
          );

          const request: ToolCallRequestInfo = {
            callId,
            providerCallId,
            name: toolName,
            args,
            isClientInitiated: true,
            prompt_id: promptId,
            response_id: responseId,
            wasOutputTruncated,
          };
          const response = createDuplicateProviderToolCallResponse(request);
          const errorMessage =
            response.error?.message ??
            'Duplicate provider tool call was ignored.';
          const eventCallId = `${callId}:duplicate:${currentRound}:${duplicateEventIndex++}`;

          this.runtimeContext
            .getDebugLogger()
            ?.debug(
              `[processFunctionCalls] Suppressing duplicate provider tool-call id: ${providerCallId} (tool: ${toolName}, round: ${currentRound})`,
            );

          this.emitSyntheticToolError({
            callId: eventCallId,
            name: toolName,
            args,
            errorMessage,
            responseParts: response.responseParts,
            resultDisplay: response.resultDisplay,
            currentRound,
          });

          responseByCallId.set(callId, {
            toolName,
            responseParts: response.responseParts,
            persistedOutputFiles: response.persistedOutputFiles,
            durationMs: 0,
          });
          continue;
        }
        recordHandledToolCall(
          handledToolCallFingerprints,
          providerCallId,
          getFunctionCallFingerprint(fc),
        );
      }
      authorizedCalls.push(fc);
    }

    const requests = authorizedCalls.map((fc) =>
      this.buildToolCallRequest(
        fc,
        callIdByFunctionCall.get(fc)!,
        promptId,
        responseId,
        wasOutputTruncated,
      ),
    );
    await this.scheduleToolCalls({
      requests,
      abortController,
      currentRound,
      declaredToolNames,
      onSettled: ({ request, response, durationMs }) =>
        responseByCallId.set(response.callId, {
          toolName: request.name,
          responseParts: response.responseParts,
          persistedOutputFiles: response.persistedOutputFiles,
          artifacts: response.artifacts,
          durationMs,
        }),
    });

    const orderedResponses: ToolResponseBudgetEntry[] =
      uniqueFunctionCalls.flatMap((fc) => {
        const callId = callIdByFunctionCall.get(fc) ?? fc.id ?? '';
        const response = responseByCallId.get(callId);
        if (!response) return [];
        return [
          {
            callId,
            toolName: response.toolName,
            responseParts: response.responseParts,
            persistedOutputFiles: response.persistedOutputFiles,
            artifacts: response.artifacts,
          },
        ];
      });
    if (functionCalls.length > 0 && orderedResponses.length === 0) {
      orderedResponses.push({
        callId: 'tool-call-batch',
        toolName: 'tool-call-batch',
        responseParts: [
          {
            text: 'All tool calls failed. Please analyze the errors and try an alternative approach.',
          },
        ],
        persistedOutputFiles: [],
      });
    }
    const finalizedResponses = await finalizeToolResponses(
      this.runtimeContext,
      orderedResponses,
      new Map(orderedResponses.map((response) => [response.callId, promptId])),
    );
    const toolResponseParts = finalizedResponses.flatMap(
      (response) => response.responseParts,
    );
    this.eventEmitter?.emit(AgentEventType.TOOL_RESPONSES_FINALIZED, {
      subagentId: this.subagentId,
      round: currentRound,
      responses: finalizedResponses.map((response) => {
        const collected = responseByCallId.get(response.callId);
        return {
          callId: response.callId,
          responseParts: response.responseParts,
          ...(collected?.durationMs !== undefined
            ? { durationMs: collected.durationMs }
            : {}),
        };
      }),
      timestamp: Date.now(),
    });

    return {
      messages: [{ role: 'user', parts: toolResponseParts }],
      repeatedDuplicateProviderToolCall: false,
    };
  }

  /** Code mode needs its allowlist before a call is built. （コードモードでは、呼び出しを組み立てる前に許可リストが必要です。） */
  private codeModeToolsUnprepared(): boolean {
    return (
      this.codeModeAllowedToolNames === undefined &&
      this.runtimeContext.getToolMode?.() === ToolMode.CodeModeOnly
    );
  }

  /**
   * Why the agent cannot run a call it was sent: a tool it did not declare,
   * or one outside its execution allowlist.
   *
   * 日本語
   * エージェントが渡された呼び出しを実行できない理由です。
   * ツールを宣言していないか、実行用許可リストの範囲外です。
   */
  private toolCallRefusal(
    declaredName: string | undefined,
    declaredToolNames: ReadonlySet<string | undefined>,
  ): string | undefined {
    const toolName = String(declaredName);
    if (!declaredName || !declaredToolNames.has(declaredName)) {
      return isPlanLifecycleToolUnavailableInSubagent(toolName)
        ? getSubagentPlanToolUnavailableMessage(toolName)
        : isLeaderOnlyToolUnavailableInSubagent(toolName)
          ? getLeaderOnlyToolUnavailableMessage(toolName)
          : `Tool "${toolName}" not found. Tools must use the exact names provided.`;
    }
    if (!this.isToolExecutionAllowed(toolName)) {
      return this.executionAllowlistErrorSummary !== undefined
        ? `Tool "${toolName}" is not allowed by this agent's execution allowlist. Allowed entries: ${this.executionAllowlistErrorSummary}.`
        : `Tool "${toolName}" is not allowed by this agent's execution allowlist. No tools are allowed.`;
    }
    return undefined;
  }

  /**
   * Runs one batch of calls on a new scheduler: their events, approvals and
   * hooks. It returns when every call settled or the round was aborted;
   * `onSettled` gets each call's result, including the synthetic one of a
   * call the abort cut off.
   *
   * 日本語
   * 新しいスケジューラーで1つの呼び出しバッチを実行し、イベント、承認、フックも処理します。
   * すべての呼び出しが確定するか、ラウンドが中断されると戻ります。onSettled は各呼び出しの結果を受け取り、中断によって打ち切られた場合の補完結果も含みます。
   */
  private async scheduleToolCalls(params: {
    requests: ToolCallRequestInfo[];
    abortController: AbortController;
    currentRound: number;
    declaredToolNames: ReadonlySet<string | undefined>;
    isFinished?: () => boolean;
    onSettled: (call: SettledToolCall) => void;
  }): Promise<void> {
    const {
      requests,
      abortController,
      currentRound,
      declaredToolNames,
      isFinished,
      onSettled,
    } = params;
    // Build scheduler
    //
    // 日本語
    // スケジューラーを作ります。
    let resolveBatch: (() => void) | null = null;
    const emittedCallIds = new Set<string>();
    const toolLifecycles = new Map<
      string,
      ReturnType<typeof createToolLifecycle>
    >();
    const executionResults = new Map<
      string,
      { status: ToolExecutionStatus; durationMs: number }
    >();
    const startedLifecycles = new Set<string>();
    const publishLifecycle = (
      callId: string,
      lifecycle: ToolLifecycleEvent | undefined,
    ) => {
      if (!lifecycle) return;
      this.eventEmitter?.emit(AgentEventType.TOOL_OUTPUT_UPDATE, {
        subagentId: this.subagentId,
        round: currentRound,
        callId,
        outputChunk: '',
        lifecycle,
        timestamp: Date.now(),
      });
    };
    // pidMap: callId → PTY PID, populated by onToolCallsUpdate when a shell
    // tool spawns a PTY. Shared with outputUpdateHandler via closure so the
    // PID is included in TOOL_OUTPUT_UPDATE events for interactive shell support.
    //
    // 日本語
    // pidMap は callId を PTY の PID に対応づけます。シェルツールが PTY を起動すると、
    // onToolCallsUpdate が更新します。クロージャーで outputUpdateHandler と共有し、
    // 対話シェルの TOOL_OUTPUT_UPDATE イベントに PID を含めます。
    const pidMap = new Map<string, number>();
    // Tracks calls that already had their executionStartTime broadcast, so
    // onToolCallsUpdate only fires the transition event once per callId even
    // though the callback runs repeatedly while the tool executes.
    //
    // 日本語
    // executionStartTime をすでに通知した呼び出しを記録します。
    // ツールの実行中に onToolCallsUpdate が何度呼ばれても、
    // 状態の遷移イベントは callId ごとに1回だけ発行します。
    const executionStartedEmitted = new Set<string>();
    // ToolCall bridge requests are resolved by CoreToolScheduler. Only those
    // starts are deferred to its first update; ordinary tools keep their
    // existing pre-schedule event timing.
    //
    // 日本語
    // ToolCall を橋渡しする要求の対象は CoreToolScheduler が解決します。
    // その場合の開始通知だけ最初の更新まで待ちます。
    // 通常のツールは、従来どおりスケジュール前に通知します。
    const pendingToolCallStarts = new Set<string>();
    const executionRequestByCallId = new Map<string, ToolCallRequestInfo>();
    const approvalDeliveryByDetails = new WeakMap<
      ToolCallConfirmationDetails,
      ApprovalDeliveryState
    >();
    const currentApprovalDeliveries = new Map<string, ApprovalDeliveryState>();
    const retireApprovalDelivery = (state: ApprovalDeliveryState) => {
      state.active = false;
      if (state.retryTimer !== undefined) {
        clearTimeout(state.retryTimer);
        state.retryTimer = undefined;
      }
      this.eventEmitter.emit(AgentEventType.TOOL_APPROVAL_RESOLVED, {
        subagentId: this.subagentId,
        round: currentRound,
        callId: state.callId,
        timestamp: Date.now(),
      });
    };
    const clearApprovalDeliveries = () => {
      for (const state of currentApprovalDeliveries.values()) {
        retireApprovalDelivery(state);
      }
      currentApprovalDeliveries.clear();
    };
    const emitToolCallStart = (
      request: ToolCallRequestInfo,
      invokePreToolUse = true,
    ) => {
      const { callId, name: toolName, args } = request;
      const modelFacingRequest = request as ToolCallRequestInfo & {
        modelFacingName?: string;
        modelFacingArgs?: Record<string, unknown>;
      };
      this.eventEmitter?.emit(AgentEventType.TOOL_CALL, {
        subagentId: this.subagentId,
        round: currentRound,
        callId,
        name: toolName,
        args,
        ...(modelFacingRequest.modelFacingName
          ? {
              modelFacingName: modelFacingRequest.modelFacingName,
              modelFacingArgs: modelFacingRequest.modelFacingArgs ?? args,
            }
          : {}),
        description: this.getToolDescription(toolName, args),
        isOutputMarkdown: this.getToolIsOutputMarkdown(toolName),
        timestamp: Date.now(),
      } as AgentToolCallEvent);

      if (invokePreToolUse) {
        void this.hooks?.preToolUse?.({
          subagentId: this.subagentId,
          name: this.name,
          toolName,
          args,
          timestamp: Date.now(),
        });
      }
    };
    const deliverApproval = (state: ApprovalDeliveryState) => {
      if (
        isFinished?.() ||
        !state.active ||
        state.delivered ||
        state.responded ||
        state.attempts >= APPROVAL_DELIVERY_MAX_ATTEMPTS ||
        currentApprovalDeliveries.get(state.callId) !== state
      ) {
        return;
      }
      state.attempts++;
      const listeners =
        state.failedListeners ??
        this.eventEmitter.rawListeners(AgentEventType.TOOL_WAITING_APPROVAL);
      const failedListeners: typeof listeners = [];
      for (const listener of listeners) {
        try {
          listener(state.event);
        } catch (error) {
          failedListeners.push(listener);
          this.runtimeContext
            .getDebugLogger()
            ?.error(
              `Approval event delivery failed for ${state.callId}; ${
                state.attempts < APPROVAL_DELIVERY_MAX_ATTEMPTS
                  ? 'retrying automatically'
                  : 'automatic retries exhausted'
              }`,
              error,
            );
        }
      }
      state.failedListeners = failedListeners;
      if (failedListeners.length === 0) {
        state.delivered = true;
        return;
      }
      if (state.attempts < APPROVAL_DELIVERY_MAX_ATTEMPTS) {
        state.retryTimer = setTimeout(() => {
          state.retryTimer = undefined;
          deliverApproval(state);
        }, 0);
      } else {
        // eslint-disable-next-line no-console -- retry exhaustion must be visible outside debug sessions
        console.error(
          `Approval event delivery for ${state.callId} exhausted ` +
            `${APPROVAL_DELIVERY_MAX_ATTEMPTS} attempts for ` +
            `${failedListeners.length} listener${failedListeners.length === 1 ? '' : 's'}`,
        );
      }
    };
    const scheduler = new CoreToolScheduler({
      config: this.runtimeContext,
      isFinished,
      onToolExecutionStarted: (callId, epoch) => {
        if (isFinished?.()) return;
        startedLifecycles.add(callId);
        publishLifecycle(
          callId,
          toolLifecycles
            .get(callId)
            ?.start(epoch, executionRequestByCallId.get(callId)?.name),
        );
      },
      onToolExecutionSettled: (callId, status, durationMs) => {
        executionResults.set(callId, { status, durationMs });
        if (emittedCallIds.has(callId)) {
          publishLifecycle(
            callId,
            toolLifecycles.get(callId)?.finish('cancelled', status, durationMs),
          );
        }
      },
      shouldObserveProducer: (callId) =>
        !isFinished?.() && !emittedCallIds.has(callId),
      // `declaredToolNames` is the batch's own list, computed above from the
      // `toolsList` sent to the model. See `CoreToolSchedulerOptions.hasSkillTool`
      // for why the registry cannot answer this and what the predicate owes.
      //
      // 日本語
      // declaredToolNames は、上でモデルに送った toolsList から求めたバッチ固有の集合です。
      // レジストリでは判定できない理由と、判定に必要な条件は、
      // CoreToolSchedulerOptions.hasSkillTool を参照してください。
      hasSkillTool: () => this.canInvokeSkill(declaredToolNames),
      // The gates above checked the model-emitted name; for tool_call bridge
      // requests that is the wrapper, so the scheduler re-checks the resolved
      // target against the same execution allowlist.
      //
      // 日本語
      // 上の判定はモデルが出力した名前を確認します。
      // tool_call の場合はラッパー名なので、スケジューラーが解決後の対象についても
      // 同じ実行用許可リストで再確認します。
      isToolExecutionAllowed: (name) => this.isToolExecutionAllowed(name),
      outputUpdateHandler: (callId, outputChunk) => {
        // Shell liveness heartbeats have no subagent consumer; broadcasting
        // one would overwrite the live output view kept in liveOutputs.
        //
        // 日本語
        // サブエージェントにはシェルの生存確認を受け取る処理はありません。
        // 通知すると liveOutputs の現在の出力表示を上書きしてしまいます。
        if (isFinished?.() || isShellProgressData(outputChunk)) {
          return;
        }
        this.eventEmitter?.emit(AgentEventType.TOOL_OUTPUT_UPDATE, {
          subagentId: this.subagentId,
          round: currentRound,
          callId,
          outputChunk,
          pid: pidMap.get(callId),
          timestamp: Date.now(),
        } as AgentToolOutputUpdateEvent);
      },
      onAllToolCallsComplete: async (completedCalls) => {
        clearApprovalDeliveries();
        for (const call of completedCalls) {
          if (isFinished?.()) break;
          if (emittedCallIds.has(call.request.callId)) continue;
          emittedCallIds.add(call.request.callId);

          const toolName = call.request.name;
          const duration = call.durationMs ?? 0;
          const success = call.status === 'success';
          const errorMessage =
            call.status === 'error' || call.status === 'cancelled'
              ? call.response.error?.message
              : undefined;

          // Record stats
          //
          // 日本語
          // 統計を記録します。
          this.recordToolCallStats(toolName, success, duration, errorMessage);

          const execution = executionResults.get(call.request.callId);
          const lifecycle =
            startedLifecycles.has(call.request.callId) && !execution
              ? undefined
              : toolLifecycles
                  .get(call.request.callId)
                  ?.finish(
                    call.status === 'cancelled'
                      ? 'cancelled'
                      : success
                        ? 'success'
                        : 'error',
                    execution?.status ?? 'not_started',
                    execution?.durationMs,
                  );
          // Emit tool result event
          //
          // 日本語
          // ツール結果のイベントを発行します。
          this.eventEmitter?.emit(AgentEventType.TOOL_RESULT, {
            subagentId: this.subagentId,
            round: currentRound,
            callId: call.request.callId,
            name: toolName,
            lifecycle,
            success,
            error: errorMessage,
            responseParts: call.response.responseParts,
            resultDisplay: call.response.resultDisplay,
            ...(isToolResultBoundaryDiagnosticsEnabled()
              ? {
                  boundaryArtifact: toolResultBoundaryArtifact(
                    call.response.persistedOutputFiles,
                    call.response.artifacts,
                  ),
                }
              : {}),
            durationMs: duration,
            timestamp: Date.now(),
          } as AgentToolResultEvent);

          // post-tool hook
          //
          // 日本語
          // ツール実行後のフックです。
          await this.hooks?.postToolUse?.({
            subagentId: this.subagentId,
            name: this.name,
            toolName,
            args: call.request.args,
            success,
            durationMs: duration,
            errorMessage,
            timestamp: Date.now(),
          });

          onSettled({
            status: call.status,
            request: call.request,
            response: call.response,
            durationMs: duration,
          });
        }
        // Signal that this batch is complete (all tools terminal)
        //
        // 日本語
        // 全ツールが終了状態になったので、このバッチの完了を通知します。
        resolveBatch?.();
      },
      onToolCallsUpdate: (calls: ToolCall[]) => {
        if (isFinished?.()) return;
        for (const call of calls) {
          const { callId } = call.request;
          if (!pendingToolCallStarts.delete(callId)) continue;
          executionRequestByCallId.set(callId, call.request);
          emitToolCallStart(call.request);
        }

        const awaitingByCallId = new Map(
          calls
            .filter(
              (call): call is WaitingToolCall =>
                call.status === 'awaiting_approval',
            )
            .map((call) => [call.request.callId, call.confirmationDetails]),
        );
        for (const [callId, state] of currentApprovalDeliveries) {
          if (awaitingByCallId.get(callId) !== state.confirmationDetails) {
            retireApprovalDelivery(state);
            currentApprovalDeliveries.delete(callId);
          }
        }

        for (const call of calls) {
          // Track PTY PIDs so TOOL_OUTPUT_UPDATE events can carry them.
          //
          // 日本語
          // TOOL_OUTPUT_UPDATE イベントにも PID を入れられるよう、PTY の PID を追跡します。
          if (call.status === 'executing') {
            const executing = call as ExecutingToolCall;
            const pid = executing.pid;
            const isNewPid =
              pid !== undefined && !pidMap.has(call.request.callId);
            if (pid !== undefined) {
              pidMap.set(call.request.callId, pid);
            }

            const needsExecutionStartEmit =
              executing.executionStartTime !== undefined &&
              !executionStartedEmitted.has(call.request.callId);
            if (needsExecutionStartEmit) {
              executionStartedEmitted.add(call.request.callId);
            }

            if (isNewPid || needsExecutionStartEmit) {
              // Emit so the agent-view UI can (a) offer interactive shell
              // focus (Ctrl+F) before the tool produces its first output,
              // and (b) start the elapsed-time indicator from the
              // executing-transition timestamp rather than the first output
              // event.
              //
              // 日本語
              // エージェントビューの UI に通知します。
              // ツールの初回出力前に、Ctrl+F で対話シェルにフォーカスできるようにします。
              // 経過時間の表示は、最初の出力の時点ではなく
              // 実行中へ遷移した時刻から始められます。
              this.eventEmitter?.emit(AgentEventType.TOOL_OUTPUT_UPDATE, {
                subagentId: this.subagentId,
                round: currentRound,
                callId: call.request.callId,
                outputChunk: executing.liveOutput ?? '',
                pid,
                executionStartTime: executing.executionStartTime,
                timestamp: Date.now(),
              } as AgentToolOutputUpdateEvent);
            }
          }

          if (call.status !== 'awaiting_approval') continue;
          const waiting = call as WaitingToolCall;

          // Emit approval request event for UI visibility
          //
          // 日本語
          // UI に表示するため、承認要求イベントを発行します。
          const callId = waiting.request.callId;
          const { confirmationDetails } = waiting;
          let deliveryState =
            approvalDeliveryByDetails.get(confirmationDetails);
          if (!deliveryState || !deliveryState.active) {
            const { onConfirm: _onConfirm, ...rest } = confirmationDetails;
            // Snapshot the ambient runtime view here, while the loop frame
            // is still live. For inheriting agents (no own runtimeView)
            // this captures the parent's view so the deferred-approval
            // continuation — invoked later from the UI's async chain — can
            // restore it. See `runInAgentFrames` for the wiring.
            //
            // 日本語
            // ループのフレームが有効な間に、現在のランタイムビューを保存します。
            // 独自の runtimeView を持たない継承型のエージェントでは、
            // 親のビューが保存されます。後で UI の非同期チェーンから呼び出される
            // 保留承認の継続処理で、元のビューを復元できます。
            // 受け渡しは runInAgentFrames を参照してください。
            const inheritedView = getRuntimeContentGenerator();
            const inheritedAgentId = getCurrentAgentId();
            // Depth pairs with the id: the continuation must re-enter the
            // frame at this agent's original depth, or the depth guard on a
            // deferred-approved `agent` tool call would see depth 0.
            //
            // 日本語
            // ID と深さは対で保持します。継続処理では、
            // このエージェントの元の深さでフレームに入り直す必要があります。
            // その深さに基づく起動制限を承認後も維持するためです。
            const inheritedAgentDepth = getCurrentAgentDepth();
            // Capture the teammate identity frame too, while the loop
            // frame is still live, so the deferred-approval continuation
            // can restore it. See `runInAgentFrames` for why this matters
            // (mis-attributed `from="leader"` + leader-guard bypass).
            //
            // 日本語
            // ループのフレームが有効な間に、チームメイトの識別情報も保存します。
            // 保留承認の継続処理で
            // 元の識別情報を復元するためです。runInAgentFrames を参照してください。
            const inheritedTeammateIdentity = getTeammateContext();
            const newDeliveryState: ApprovalDeliveryState = {
              callId,
              confirmationDetails,
              attempts: 0,
              delivered: false,
              responded: false,
              active: true,
              event: {
                subagentId: this.subagentId,
                round: currentRound,
                callId: waiting.request.callId,
                name: waiting.request.name,
                description: this.getToolDescription(
                  waiting.request.name,
                  waiting.request.args,
                ),
                args: waiting.request.args,
                confirmationDetails: rest,
                respond: async (
                  outcome: ToolConfirmationOutcome,
                  payload?: Parameters<
                    ToolCallConfirmationDetails['onConfirm']
                  >[1],
                ) => {
                  if (
                    newDeliveryState.responded ||
                    !newDeliveryState.active ||
                    currentApprovalDeliveries.get(callId) !== newDeliveryState
                  ) {
                    return;
                  }
                  newDeliveryState.responded = true;
                  if (newDeliveryState.retryTimer !== undefined) {
                    clearTimeout(newDeliveryState.retryTimer);
                    newDeliveryState.retryTimer = undefined;
                  }
                  // UI invokes this from its own async chain (outside the
                  // reasoning-loop ALS frames), so re-enter both the agent's
                  // runtime view AND its name context before the resumed
                  // tool body runs. See `runInAgentFrames` for rationale.
                  // Also restore the logical owner agent id when present so
                  // approved tools such as Monitor keep owner routing.
                  //
                  // 日本語
                  // UI は推論ループの ALS フレーム外にある、独自の非同期チェーンから呼び出します。
                  // 再開したツール本体の実行前に、エージェントのランタイムビューと
                  // 名前のコンテキストの両方を復元します。
                  // 詳しい理由は runInAgentFrames を参照してください。
                  // 論理的な所有者のエージェント ID があれば復元します。
                  // Monitor などの承認済みツールが、同じ所有者に紐づくようにするためです。
                  await this.runInAgentFrames(
                    () =>
                      waiting.confirmationDetails.onConfirm(outcome, payload),
                    inheritedView,
                    inheritedAgentId ?? undefined,
                    inheritedTeammateIdentity,
                    inheritedAgentDepth,
                  );
                },
                timestamp: Date.now(),
              },
            };
            deliveryState = newDeliveryState;
            approvalDeliveryByDetails.set(confirmationDetails, deliveryState);
          }
          currentApprovalDeliveries.set(callId, deliveryState);
          if (deliveryState.retryTimer === undefined) {
            deliverApproval(deliveryState);
          }
        }
      },
      getPreferredEditor: () => undefined,
      onEditorClose: () => {},
    });

    // Bridge events wait for scheduler resolution; ordinary tool events
    // retain their existing pre-schedule timing.
    //
    // 日本語
    // 橋渡しのイベントはスケジューラーが対象を解決するまで待ちます。
    // 通常のツールは従来どおりスケジュール前に発行します。
    for (const request of requests) {
      const { callId, name: toolName } = request;
      if (canonicalToolName(toolName) !== ToolNames.TODO_WRITE) {
        toolLifecycles.set(
          callId,
          createToolLifecycle(this.runtimeContext, callId, toolName, {
            subagentId: this.subagentId,
            persist: false,
          }),
        );
      }
      if (canonicalToolName(toolName) === ToolNames.TOOL_CALL) {
        pendingToolCallStarts.add(callId);
      } else {
        emitToolCallStart(request);
      }
    }

    if (requests.length > 0) {
      // Create a per-batch completion promise
      //
      // 日本語
      // バッチごとの完了 Promise を作成します。
      const batchDone = new Promise<void>((resolve) => {
        resolveBatch = () => {
          resolve();
          resolveBatch = null;
        };
      });

      // Auto-resolve on abort so processFunctionCalls doesn't block forever
      // when tools are awaiting approval or executing without abort support.
      //
      // 日本語
      // 中断時は自動で解決します。
      // 承認待ちや、中断に対応しないツールの実行中に、processFunctionCalls が待ち続けないためです。
      const onAbort = () => {
        clearApprovalDeliveries();
        resolveBatch?.();
        for (const req of requests) {
          if (emittedCallIds.has(req.callId)) continue;
          emittedCallIds.add(req.callId);
          // A deferred bridge start has not been emitted yet. Pair the
          // synthetic cancellation with its model-facing wrapper call before
          // the result, but do not run preToolUse for a call that never ran.
          // Deleting first also prevents a later scheduler update from
          // emitting a second, resolved-target start after cancellation.
          //
          // 日本語
          // 保留された橋渡しの開始はまだ通知されていません。
          // 合成したキャンセル結果の前に、対応するモデル向けラッパーの呼び出しを通知します。
          // 実行しなかった呼び出しについて preToolUse は実行しません。
          // 先に削除することで、後から届いたスケジューラーの更新が
          // キャンセル後に解決済みの対象の開始を重ねて発行するのを防ぎます。
          if (pendingToolCallStarts.delete(req.callId)) {
            emitToolCallStart(req, false);
          }

          const executionRequest = executionRequestByCallId.get(req.callId);
          const toolName = executionRequest?.name ?? req.name;
          const errorMessage = 'Tool call cancelled by user abort.';
          const responseParts: Part[] = [
            {
              functionResponse: {
                id: req.callId,
                name: req.name,
                response: { error: errorMessage },
              },
            },
          ];
          this.recordToolCallStats(toolName, false, 0, errorMessage);

          this.observeSyntheticToolResultProducer({
            callId: req.callId,
            name: toolName,
            responseParts,
          });

          const execution = executionResults.get(req.callId);
          this.eventEmitter?.emit(AgentEventType.TOOL_RESULT, {
            subagentId: this.subagentId,
            round: currentRound,
            callId: req.callId,
            name: toolName,
            lifecycle:
              startedLifecycles.has(req.callId) && !execution
                ? undefined
                : toolLifecycles
                    .get(req.callId)
                    ?.finish(
                      'cancelled',
                      execution?.status ?? 'not_started',
                      execution?.durationMs,
                    ),
            success: false,
            error: errorMessage,
            responseParts,
            resultDisplay: errorMessage,
            ...(isToolResultBoundaryDiagnosticsEnabled()
              ? { boundaryArtifact: toolResultBoundaryArtifact([], []) }
              : {}),
            durationMs: 0,
            timestamp: Date.now(),
          } as AgentToolResultEvent);
          onSettled({
            status: 'cancelled',
            request: executionRequest ?? req,
            response: {
              callId: req.callId,
              responseParts,
              resultDisplay: errorMessage,
              error: new Error(errorMessage),
              errorType: undefined,
              executionStatus: execution?.status ?? 'not_started',
            },
            durationMs: 0,
          });
        }
      };
      abortController.signal.addEventListener('abort', onAbort, { once: true });
      try {
        // If already aborted before the listener was registered, resolve
        // immediately to avoid blocking forever.
        //
        // 日本語
        // リスナーの登録前に中断済みであれば、
        // 無期限に待たないよう、その場で解決します。
        if (abortController.signal.aborted) {
          onAbort();
        }

        await scheduler.schedule(requests, abortController.signal);
        await batchDone;
      } finally {
        // Always remove `onAbort` — otherwise a throw from scheduler.schedule
        // or batchDone would leak it on the round controller, and the round's
        // outer try/finally `.abort()` would later fire spurious cancellation
        // TOOL_RESULT events for every un-emitted callId (corrupting the
        // transcript and misleading the model on the next round).
        //
        // 日本語
        // onAbort は必ず解除します。解除しなければ、scheduler.schedule や
        // batchDone で例外になったときに、ラウンドのコントローラーにリスナーが残ります。
        // 後から外側の try/finally が .abort() を呼ぶと、未発行のすべての callId に対し、
        // 誤ってキャンセルの TOOL_RESULT が発行されます。
        // これによりトランスクリプトが壊れ、次のラウンドのモデルに誤った情報が伝わります。
        abortController.signal.removeEventListener('abort', onAbort);
      }
    }
  }

  /** The request of a call the model made, as the scheduler runs it. （モデルのツール呼び出しをスケジューラーで実行するための要求です。） */
  private buildToolCallRequest(
    fc: FunctionCall,
    callId: string,
    promptId: string,
    responseId: string | undefined,
    wasOutputTruncated: boolean,
  ): ToolCallRequestInfo {
    const toolName = String(fc.name);
    const providerCallId = getProviderToolCallId(fc) ?? fc.id;
    const args = (fc.args ?? {}) as Record<string, unknown>;
    return {
      callId,
      ...(providerCallId ? { providerCallId } : {}),
      name: toolName,
      args,
      isClientInitiated: true,
      prompt_id: promptId,
      response_id: responseId,
      wasOutputTruncated,
      // Mirror `turn.ts`: the data-loss guard keys on the fact that the
      // arguments arrived unterminated, which is independent of whether the
      // output token limit was what cut them (QwenLM/qwen-code#12970).
      //
      // 日本語
      // turn.ts と同様に、データ損失防止の判定は引数が途中の状態で届いたことを見ます。
      // 出力トークン上限によって打ち切られたかどうかとは独立した条件です。
      // QwenLM/qwen-code#12970 を参照してください。
      ...(toolCallArgumentsWereIncomplete(fc)
        ? { hadIncompleteArguments: true }
        : {}),
      ...((toolName === ToolNames.EXEC || toolName === ToolNames.TOOL_SEARCH) &&
      this.runtimeContext.getToolMode?.() === ToolMode.CodeModeOnly
        ? {
            codeModeAllowedToolNames: this.codeModeAllowedToolNames ?? [],
          }
        : {}),
    };
  }

  // ─── Observable state accessors ────────────────────────────
  //
  // 日本語
  // 監視可能な状態を取得するメソッドです。

  getMessages(): readonly AgentMessage[] {
    return this.messages;
  }

  /**
   * Tool calls currently awaiting user approval. Mutated by
   * AgentInteractive's TOOL_WAITING_APPROVAL handler; headless agents
   * never populate this because they run with
   * `getShouldAvoidPermissionPrompts === true`.
   *
   * 日本語
   * ユーザーの承認を待っているツール呼び出しです。AgentInteractive の TOOL_WAITING_APPROVAL ハンドラーが更新します。
   * ヘッドレスエージェントでは getShouldAvoidPermissionPrompts === true で実行するため、この一覧には入りません。
   */
  getPendingApprovals(): ReadonlyMap<string, ToolCallConfirmationDetails> {
    return this.pendingApprovals;
  }

  getLiveOutputs(): ReadonlyMap<string, ToolResultDisplay> {
    return this.liveOutputs;
  }

  getShellPids(): ReadonlyMap<string, number> {
    return this.shellPids;
  }

  pushMessage(
    role: AgentMessage['role'],
    content: string,
    options?: { thought?: boolean; metadata?: Record<string, unknown> },
  ): void {
    const message: AgentMessage = {
      role,
      content,
      timestamp: Date.now(),
    };
    if (options?.thought) {
      message.thought = true;
    }
    if (options?.metadata) {
      message.metadata = options.metadata;
    }
    this.messages.push(message);
  }

  setPendingApproval(
    callId: string,
    details: ToolCallConfirmationDetails,
  ): void {
    this.pendingApprovals.set(callId, details);
  }

  deletePendingApproval(callId: string): void {
    this.pendingApprovals.delete(callId);
  }

  clearPendingApprovals(): void {
    this.pendingApprovals.clear();
  }

  // ─── Stats & Events ───────────────────────────────────────
  //
  // 日本語
  // 統計とイベントです。

  resetExecutionStats(): void {
    this.executionStats = {
      startTimeMs: 0,
      totalDurationMs: 0,
      rounds: 0,
      totalToolCalls: 0,
      successfulToolCalls: 0,
      failedToolCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    };
    this.toolUsage.clear();
    this.stats.reset();
  }

  getEventEmitter(): AgentEventEmitter {
    return this.eventEmitter;
  }

  getExecutionSummary(): AgentStatsSummary {
    return this.stats.getSummary();
  }

  /**
   * Returns legacy execution statistics and per-tool usage.
   * Returns legacy execution statistics and per-tool usage.
   *
   * 日本語
   * 従来の実行統計とツールごとの使用状況を返します。
   */
  getStatistics(): {
    successRate: number;
    toolUsage: Array<{
      name: string;
      count: number;
      success: number;
      failure: number;
      lastError?: string;
      totalDurationMs?: number;
      averageDurationMs?: number;
    }>;
  } & ExecutionStats {
    const total = this.executionStats.totalToolCalls;
    const successRate =
      total > 0 ? (this.executionStats.successfulToolCalls / total) * 100 : 0;
    return {
      ...this.executionStats,
      successRate,
      toolUsage: Array.from(this.toolUsage.entries()).map(([name, v]) => ({
        name,
        ...v,
      })),
    };
  }

  /**
   * Safely retrieves the description of a tool by attempting to build it.
   * Returns an empty string if any error occurs during the process.
   * Note: Assumes tools are warmed via warmAll() before the reasoning loop.
   *
   * 日本語
   * ツールの構築を試み、その説明を取得します。
   * 途中でエラーが起きれば空文字列を返します。推論ループの前に warmAll() でツールを準備することを前提とします。
   */
  getToolDescription(toolName: string, args: Record<string, unknown>): string {
    try {
      const toolRegistry = this.runtimeContext.getToolRegistry();
      const tool = toolRegistry.getTool(toolName);
      if (!tool) {
        return '';
      }

      const toolInstance = tool.build(args);
      return toolInstance.getDescription() || '';
    } catch {
      return '';
    }
  }

  private getToolIsOutputMarkdown(toolName: string): boolean {
    try {
      const toolRegistry = this.runtimeContext.getToolRegistry();
      return toolRegistry.getTool(toolName)?.isOutputMarkdown ?? false;
    } catch {
      return false;
    }
  }

  /**
   * Records tool call statistics for both successful and failed tool calls.
   *
   * 日本語
   * 成功・失敗にかかわらず、ツール呼び出しの統計を記録します。
   */
  recordToolCallStats(
    toolName: string,
    success: boolean,
    durationMs: number,
    errorMessage?: string,
  ): void {
    // Update aggregate stats
    //
    // 日本語
    // 集計した統計を更新します。
    this.executionStats.totalToolCalls += 1;
    if (success) {
      this.executionStats.successfulToolCalls += 1;
    } else {
      this.executionStats.failedToolCalls += 1;
    }

    // Per-tool usage
    //
    // 日本語
    // ツール単位の使用状況です。
    const tu = this.toolUsage.get(toolName) || {
      count: 0,
      success: 0,
      failure: 0,
      totalDurationMs: 0,
      averageDurationMs: 0,
    };
    tu.count += 1;
    if (success) {
      tu.success += 1;
    } else {
      tu.failure += 1;
      tu.lastError = errorMessage || 'Unknown error';
    }
    tu.totalDurationMs = (tu.totalDurationMs || 0) + durationMs;
    tu.averageDurationMs = tu.count > 0 ? tu.totalDurationMs / tu.count : 0;
    this.toolUsage.set(toolName, tu);

    // Update statistics service
    //
    // 日本語
    // 統計サービスを更新します。
    this.stats.recordToolCall(
      toolName,
      success,
      durationMs,
      this.toolUsage.get(toolName)?.lastError,
    );
  }

  // ─── Private Helpers ──────────────────────────────────────
  //
  // 日本語
  // 内部ヘルパーです。

  /**
   * TOOL_WAITING_APPROVAL is deliberately NOT listened to here because
   * the correct response depends on whether the consumer is interactive
   * (needs to wrap onConfirm with cancel-round behavior) or headless
   * (approvals never fire). AgentInteractive owns that listener and
   * writes into `pendingApprovals` via the public mutator API.
   *
   * 日本語
   * ここでは TOOL_WAITING_APPROVAL を意図的に購読しません。
   * 対話モードは onConfirm にラウンドのキャンセル処理を追加し、ヘッドレスでは承認が発生しません。AgentInteractive がリスナーを持ち、公開された更新用 API を通して pendingApprovals を変更します。
   */
  private setupStateListeners(): void {
    const emitter = this.eventEmitter;

    emitter.on(AgentEventType.ROUND_TEXT, (event: AgentRoundTextEvent) => {
      if (event.thoughtText) {
        this.pushMessage('assistant', event.thoughtText, { thought: true });
      }
      if (event.text) {
        this.pushMessage('assistant', event.text);
      }
    });

    emitter.on(AgentEventType.TOOL_CALL, (event: AgentToolCallEvent) => {
      this.pushMessage('tool_call', `Tool call: ${event.name}`, {
        metadata: {
          callId: event.callId,
          toolName: event.name,
          args: event.args,
          description: event.description,
          renderOutputAsMarkdown: event.isOutputMarkdown,
          round: event.round,
        },
      });
    });

    emitter.on(
      AgentEventType.TOOL_OUTPUT_UPDATE,
      (event: AgentToolOutputUpdateEvent) => {
        if (event.lifecycle) return;
        this.liveOutputs.set(event.callId, event.outputChunk);
        if (event.pid !== undefined) {
          this.shellPids.set(event.callId, event.pid);
        }
      },
    );

    emitter.on(AgentEventType.TOOL_RESULT, (event: AgentToolResultEvent) => {
      this.liveOutputs.delete(event.callId);
      this.shellPids.delete(event.callId);
      this.pendingApprovals.delete(event.callId);

      const statusText = event.success ? 'succeeded' : 'failed';
      const summary = event.error
        ? `Tool ${event.name} ${statusText}: ${event.error}`
        : `Tool ${event.name} ${statusText}`;
      this.pushMessage('tool_result', summary, {
        metadata: {
          callId: event.callId,
          toolName: event.name,
          success: event.success,
          resultDisplay: event.resultDisplay,
          outputFile: event.outputFile,
          round: event.round,
        },
      });
    });

    // Mirror send_message injections into the observable message stream so
    // the TUI detail dialog shows parent→child messages alongside what the
    // JSONL transcript records. The framing prefix is stripped — that's a
    // model-facing detail, not what the user wants to see in the dialog.
    //
    // 日本語
    // send_message で挿入した内容も、監視可能なメッセージのストリームへ送ります。
    // TUI の詳細ダイアログで、JSONL のトランスクリプトに記録した
    // 親から子へのメッセージを確認できます。
    // モデルに渡すためだけの接頭辞は、ダイアログに不要なので取り除きます。
    emitter.on(
      AgentEventType.EXTERNAL_MESSAGE,
      (event: AgentExternalMessageEvent) => {
        this.pushMessage('user', event.text);
      },
    );
  }

  /**
   * Builds the system prompt with template substitution and optional
   * non-interactive instructions suffix.
   *
   * 日本語
   * テンプレートを展開し、必要なら非対話用の指示を末尾に追加してシステムプロンプトを作ります。
   */
  private buildChatSystemPrompt(
    context: ContextState,
    options?: CreateChatOptions,
  ): string {
    return renderSubagentSystemPrompt(
      this.promptConfig,
      context,
      this.runtimeContext,
      options?.interactive,
    );
  }

  /**
   * Records token usage from model response metadata.
   *
   * 日本語
   * モデル応答のメタデータからトークン使用量を記録します。
   */
  private recordTokenUsage(
    usage: GenerateContentResponseUsageMetadata,
    turnCounter: number,
    roundStreamStart: number,
  ): void {
    const inTok = Number(usage.promptTokenCount || 0);
    const outTok = Number(usage.candidatesTokenCount || 0);
    const thoughtTok = Number(usage.thoughtsTokenCount || 0);
    const cachedTok = Number(usage.cachedContentTokenCount || 0);
    const totalTok = Number(usage.totalTokenCount || 0);
    // Context usage tracks prompt size; output isn't in history yet.
    // Guard against malformed provider values (`Infinity`/`NaN`) so the
    // downstream compaction math doesn't get poisoned — `Infinity` is
    // truthy and would otherwise overwrite a valid prior reading.
    //
    // 日本語
    // コンテキスト使用量はプロンプトのサイズです。出力はまだ履歴に追加されていません。
    // プロバイダーの Infinity や NaN などの不正な値を除外し、
    // 後続の圧縮処理が正しく計算できるようにします。
    // Infinity は真と評価されるため、除外しなければ前回の有効な値を上書きします。
    const contextTok = inTok || totalTok;
    if (isFinite(contextTok) && contextTok > 0) {
      this.lastPromptTokenCount = contextTok;
    }
    if (
      isFinite(inTok) ||
      isFinite(outTok) ||
      isFinite(thoughtTok) ||
      isFinite(cachedTok)
    ) {
      this.stats.recordTokens(
        isFinite(inTok) ? inTok : 0,
        isFinite(outTok) ? outTok : 0,
        isFinite(thoughtTok) ? thoughtTok : 0,
        isFinite(cachedTok) ? cachedTok : 0,
        isFinite(totalTok) ? totalTok : 0,
      );
      // Mirror legacy fields for compatibility
      //
      // 日本語
      // 互換性のため従来のフィールドにも反映します。
      this.executionStats.inputTokens =
        (this.executionStats.inputTokens || 0) + (isFinite(inTok) ? inTok : 0);
      this.executionStats.outputTokens =
        (this.executionStats.outputTokens || 0) +
        (isFinite(outTok) ? outTok : 0);
      this.executionStats.totalTokens =
        (this.executionStats.totalTokens || 0) +
        (isFinite(totalTok) ? totalTok : 0);
    }
    this.eventEmitter?.emit(AgentEventType.USAGE_METADATA, {
      subagentId: this.subagentId,
      round: turnCounter,
      usage,
      durationMs: Date.now() - roundStreamStart,
      timestamp: Date.now(),
    } as AgentUsageEvent);
  }
}
