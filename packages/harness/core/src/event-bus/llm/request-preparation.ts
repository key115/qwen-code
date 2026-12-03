/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { createAttachmentMessage } from '../../attachments/factory.js';
import { getAttachmentMessages } from '../../attachments/get-attachments.js';
import { isContextAttachmentMessage } from '../../attachments/context-messages.js';
import { getEnvironmentAttachments } from '../../attachments/generators/environment-generators.js';
import { drainHookOutputAttachments } from '../../attachments/generators/hook-generators.js';
import { getSessionContextAttachments } from '../../attachments/generators/session-context-generators.js';
import { getSkillListingConfig } from '../../attachments/generators/skill-generators.js';
import { getDateChangeAttachments } from '../../attachments/generators/system-generators.js';
import { extractTodosFromHistory } from '../../attachments/generators/todo-generators.js';
import type { SessionContextReason } from '../../attachments/models/session-context-attachment.js';
import {
  restoreToolFileReadState,
  snapshotAttachmentDeltaState,
} from '../../attachments/transcript-state.js';
import type {
  Attachment,
  AttachmentToolUseContext,
} from '../../attachments/types.js';
import { getCompactionReplayMessages } from '../../compression-v2/compaction-prefix.js';
import { tryReactiveCompact } from '../../compression-v2/reactive-compact.js';
import {
  calculateTokenWarningStateForContextWindow,
  getEffectiveContextWindowSize,
} from '../../compression-v2/thresholds.js';
import { generationFromModelConfig } from '../../config/generation-config.js';
import type { McpInfo } from '../../mcp/tools/mcp-tool.js';
import { createUserMessage } from '../../protocol/transcript/conversions.js';
import type {
  AttachmentMessage,
  Message,
} from '../../protocol/transcript/message.js';
import type { ModelStreamTool } from '../../provider/modelStreamRequest.js';
import type { QueuedCommand } from '../../services/messageQueueManager.js';
import { loadLatestSessionUsage } from '../../services/session-state-usage.js';
import { sessionStatsService } from '../../services/session-stats.js';
import {
  TASK_UPDATE_TOOL_NAME,
  WRITE_TODOS_TOOL_NAME,
} from '../../tools/tool-names.js';
import { cloneFileStateCache } from '../../utils/fileStateCache.js';
import { buildModelProjectionOptions } from '../../utils/modelProjectionOptions.js';
import { raceWithAbortSignal } from '../../utils/abort-race.js';
import {
  createRequestTokenAnchor,
  type RequestTokenInput,
} from '../../utils/request-token-count.js';
import { runLogger } from '../../utils/runLogger.js';
import {
  businessInfoContext,
  requestSetIdContext,
} from '../../utils/sessionIdContext.js';
import { getModelVisibleSkillsForTools } from '../../workflows/workflow-skills.js';
import {
  captureParentRequestIdentity,
  type CacheSafeQuerySnapshot,
} from '../../core/cache-safe-query-snapshot.js';
import {
  createCompactRequestResolver,
  type CompressionRequestModel,
} from '../../core/compact-request-resolver.js';
import { logLoopStarted, makeLoopId } from '../../core/query-diagnostics.js';
import { createQueryRequestMessages } from '../../core/query-request-messages.js';
import { resolveTurnBudgetReminders } from '../../core/turn-budget-reminders.js';
import type { QueryEvent } from '../../core/query-event.js';
import { buildReactiveCompactRecoveryState } from '../../core/query-recovery.js';
import {
  createContinuationState,
  getPendingTurnMessages,
  type QueryRuntimeState,
} from '../../core/query-runtime-state.js';
import { PostCompactContextLimitError } from '../../core/query-terminal.js';
import { CompressionStatus } from '../../core/turn-events.js';
import {
  buildStartupMemoryPrefix,
  createStartupMemoryContext,
} from '../../prompts/context-injection.js';
import { isRemoteWorkerMode } from '../../utils/headless.js';
import { yieldToEventLoop } from '../handler-support.js';
import { QODER_PROVIDER_ID } from '../../provider/modelProvider.js';
import type { LlmFailureKind } from '../events.js';
import type {
  PreparedRequest,
  QueryModelState,
  QueryRound,
  QueryState,
} from '../state.js';
import {
  buildInterTurnExternalContext,
  drainMidTurnQueue,
  getConsumedMidTurnCommands,
  prepareRequestConversation,
  removeConsumedMidTurnCommands,
  runInFlightDrainBatch,
} from './request-preparation-helpers.js';

// 【補足】このファイルの役割:
// LlmHandler（llm-handler.ts の runRound()）から最初に呼ばれる prepareRequest() を中心に、
// 「モデルへ送る直前までの準備」をすべて担当する。主な段階:
//   1. selectInitialModel(): クエリ最初の要求でモデルを選び、システムプロンプト等を決める
//   2. runReactiveCompact(): 'reactive_compact' 要求なら、履歴を圧縮（要約）してやり直す
//   3. injectInterTurnAttachments(): ツール結果を返す要求なら、ターン途中に届いたユーザー入力や
//      変更ファイル・メモリなどの添付（attachment）を会話に差し込む
//   4. assembleRequest(): メッセージ列・ツール定義・トークン数・キャッシュ用スナップショットを組み立てる
// 準備の結果は state に直接書かず、PreparedRequest（差分）として返す。state への反映は
// ConversationHandler が llm.settled の受信時に行う（書き込み担当を 1 か所に集めるため）。

/**
 * What a round needs from its handler; the handler owns cancellation and delivery.
 *
 * 日本語
 * 1 ラウンドの処理がハンドラーから受け取るもの。キャンセルと出力の配送はハンドラー側が担う。
 *
 * 【補足】signal は state.control.abort.signal、emit は query.output を発行する関数（llm-handler.ts で生成）。
 */
export interface LlmRoundContext {
  readonly state: QueryState;
  readonly round: QueryRound;
  readonly signal: AbortSignal;
  emit(event: QueryEvent): void;
}

/**
 * Everything inference needs; computed once per request.
 *
 * 日本語
 * 推論（inference-round.ts の runInference()）に必要なものすべて。リクエストごとに 1 回だけ計算する。
 *
 * 【補足】modelRequestId=このモデル要求の ID、responseGroupId=応答グループの ID、
 * toolSchemas=モデルに見せるツール定義、conversation=送信するメッセージ列とトークン数、
 * capturedMcpIdentities=MCP ツールの識別情報（ツール呼び出し ID → MCP サーバー情報）、
 * completeRequestTokenAnchor=応答確定後にトークン数のアンカーを作る関数。
 */
export interface AssembledRequest {
  modelRequestId: string;
  responseGroupId: string;
  canonicalModelKey: string;
  model: QueryModelState;
  toolSchemas: ModelStreamTool[];
  conversation: ReturnType<typeof prepareRequestConversation>;
  requestMessagesBuildDurationMs: number;
  projectionOptions: ReturnType<typeof buildModelProjectionOptions>;
  capturedMcpIdentities: Map<string, McpInfo>;
  requestSnapshot: CacheSafeQuerySnapshot;
  /** Shared with PreparedRequest; inference records the exact routing it sends. （PreparedRequest と同じオブジェクトを共有する。推論側が実際に送ったルーティング情報を書き込む） */
  parentTurn?: CacheSafeQuerySnapshot['completedTurn'];
  completeRequestTokenAnchor: ReturnType<typeof createRequestTokenAnchor>;
  loopId: string;
  extraHeaders?: Record<string, string>;
}

// 【補足】prepareRequest() の戻り値。ready=送信準備完了、stopped=送信せずに終える（キャンセルや圧縮失敗）。
export type PreparationResult =
  | { kind: 'ready'; prepared: PreparedRequest; request: AssembledRequest }
  | {
      kind: 'stopped';
      failure: LlmFailureKind;
      prepared: PreparedRequest;
      error?: unknown;
    };

// 【補足】モデル設定から思考（thinking / extended reasoning）に使えるトークン予算を求める。
// 思考を無効にしている場合は 0、有効で予算指定があればその値、指定なしなら undefined（プロバイダー既定）。
export function resolveThinkingBudget(
  model: Pick<QueryModelState, 'resolution'>,
): number | undefined {
  const reasoning = model.resolution.config.reasoning;
  if (
    reasoning?.effort === 'none' ||
    reasoning?.thinking?.type === 'disabled'
  ) {
    return 0;
  }
  return reasoning?.thinking?.type === 'enabled'
    ? reasoning.thinking.budgetTokens
    : undefined;
}

// 【補足】実際に使えるコンテキストウィンドウ（入力できる最大トークン数）を求める。
// モデル設定の明示値を優先し、無ければ Config 側の計算値を使う。
export function resolveEffectiveContextWindow(
  state: QueryState,
  model: Pick<QueryModelState, 'resolution'>,
): number | undefined {
  return (
    model.resolution.config.context?.contextWindow ??
    state.input.config.getEffectiveContextWindow?.(model.resolution.model)
  );
}

// 【補足】Qoder 標準のプロバイダー以外（ユーザーが登録したカスタムプロバイダー）で動いているかを判定する。
export function servesCustomProvider(
  model: Pick<QueryModelState, 'resolution'>,
): boolean {
  return model.resolution.model.source !== QODER_PROVIDER_ID;
}

// 【補足】ツール登録簿（ToolRegistry）から、このモデル向けのツール定義（JSON Schema）一覧を取得する。
export function getToolSchemas(
  state: QueryState,
  modelKey: string,
): ModelStreamTool[] {
  return state.input.params.toolRegistry?.getSchema(modelKey) ?? [];
}

// 【補足】サブエージェントのときだけエージェント ID を返す（無ければ promptId で代用）。メイン会話は undefined。
function subagentAgentId(state: QueryState): string | undefined {
  const options = state.input.params;
  return options.isSubagent ? (options.agentId ?? options.promptId) : undefined;
}

/**
 * Mutable working copy; reported back to Conversation, never written to state.
 *
 * 日本語
 * 書き換え可能な作業用コピー。Conversation へ報告されるだけで、state に直接書き込まれることはない。
 *
 * 【補足】準備の各段階がこの work を順に更新し、最後に preparedFrom() で PreparedRequest に変換する。
 */
interface PreparationWork {
  runtime: QueryRuntimeState;
  model?: QueryModelState;
  sessionContextReason: SessionContextReason;
  interTurnRequestId?: string;
}

// 【補足】作業用コピーから PreparedRequest を作る。extra で個別の項目を上書きできる（Partial は全項目任意の型）。
function preparedFrom(
  ctx: LlmRoundContext,
  work: PreparationWork,
  extra: Partial<PreparedRequest> = {},
): PreparedRequest {
  return {
    runtime: work.runtime,
    model: work.model,
    sessionContextReason: work.sessionContextReason,
    requestSent: false,
    nextTurnCount: work.runtime.turnCount + 1,
    iterationStartMs: Date.now(),
    toolSchemas: [],
    requestPrefixMessages: [],
    hasPendingUserMessage: false,
    ...extra,
  };
}

// 【補足】リクエスト準備の入口。llm-handler.ts の runRound() から呼ばれる。
// 1. モデル未選択（クエリ最初の要求）ならモデルを選ぶ
// 2. 理由が reactive_compact なら履歴を圧縮。失敗したら stopped（reactive_compact_failed）
// 3. 理由が tool_results なら、ターン途中の添付を差し込む
// 4. 既にキャンセルされていれば stopped（aborted_before_request）
// 5. assembleRequest() でリクエストを組み立てる
export async function prepareRequest(
  ctx: LlmRoundContext,
): Promise<PreparationResult> {
  const { state, round, signal } = ctx;
  const { input } = state;
  const options = input.params;
  const work: PreparationWork = {
    runtime: state.runtime,
    model: state.model,
    sessionContextReason: state.sessionContextReason,
  };

  if (!work.model) await selectInitialModel(ctx, work);
  if (round.reason === 'reactive_compact') {
    const recovered = await runReactiveCompact(ctx, work);
    if (!recovered) {
      return {
        kind: 'stopped',
        failure: 'reactive_compact_failed',
        prepared: preparedFrom(ctx, work),
        error: round.cause,
      };
    }
  }
  if (round.reason === 'tool_results' && options.attachmentCtx) {
    await injectInterTurnAttachments(ctx, work, options.attachmentCtx);
  }

  if (signal.aborted) {
    return {
      kind: 'stopped',
      failure: 'aborted_before_request',
      prepared: preparedFrom(ctx, work),
    };
  }
  return assembleRequest(ctx, work);
}

// 【補足】クエリ最初のモデル選択。手順:
// 1. ModelProviderManager に選択を依頼（ポリシーや SDK の指定に従ってモデルが決まる）
// 2. 選択の前後でコンテキスト使用量の版（revision）が変わっていなければ、その時点のウィンドウサイズを記録
// 3. メイン会話なら、モデル固有の事前準備（prepareMainModelRequest）を中断可能な形で待つ
// 4. 必要ならモデルに合わせてシステムプロンプトを生成
// 5. 思考予算・出力上限・ターン残数のリマインダー等を含む QueryModelState を作り、round.selection に記録
// 6. turn.runStart() でターンフックに「実行開始」を通知し、タスクトリガーを受け取る
// raceWithAbortSignal() は「Promise と中断シグナルのどちらか早い方」で終わらせるヘルパー。
async function selectInitialModel(
  ctx: LlmRoundContext,
  work: PreparationWork,
): Promise<void> {
  const { state, signal } = ctx;
  const { input } = state;
  const options = input.params;
  const { config, selectInput } = input;
  if (!config.hasModelProviderManager()) {
    throw new Error('A session ModelProvider is required for inference.');
  }
  const manager = config.getModelProviderManager();
  const selectionRevision = options.onCacheSafeSnapshot
    ? manager.getContextUsageSelectionRevision()
    : undefined;
  const selected = await manager.select({
    ...selectInput,
    ...(selectInput.purpose === 'compact'
      ? { compactSelection: options.compactSelection }
      : {}),
    signal,
    request: {
      sessionId: input.sessionId,
      turnIndex: state.requestIndex,
      agentId: subagentAgentId(state),
      agentType: options.isSubagent ? options.agentType : undefined,
      cumulativeUsage: state.usage,
    },
  });
  const resolution = { model: selected.model, config: selected.config };
  signal.throwIfAborted();
  const contextWindowSelection =
    selectionRevision !== undefined &&
    selectionRevision === manager.getContextUsageSelectionRevision()
      ? {
          revision: selectionRevision,
          contextWindow: config.getEffectiveContextWindow(resolution.model),
        }
      : undefined;
  if (!options.isSubagent && selectInput.purpose === 'main') {
    await raceWithAbortSignal(
      config.prepareMainModelRequest?.(resolution, signal) ?? Promise.resolve(),
      signal,
    );
    signal.throwIfAborted();
  }
  let systemPrompt = options.systemPrompt;
  let promptResult;
  if (options.resolveSystemPrompt) {
    promptResult = await options.resolveSystemPrompt(
      resolution.model.key,
      resolution.model,
    );
    systemPrompt = promptResult.blocks;
  }
  const base = { resolution };
  const thinkingBudget = resolveThinkingBudget(base);
  const maxOutputTokens = resolution.config.context?.maxOutputTokens;
  work.model = {
    resolution,
    requestMessages: createQueryRequestMessages(
      await resolveTurnBudgetReminders({
        model: resolution.model,
        purpose: selectInput.purpose,
        isSubagent: options.isSubagent,
        maxTurns: options.maxTurns,
        signal,
      }),
    ),
    key: resolution.model.key,
    systemPrompt,
    promptResult,
    policyLabels: selected.policy
      ? selected.policy.labels
      : options.policyLabels,
    selectionSource: selected.reusedSelection
      ? 'current'
      : selected.policy?.overridden
        ? 'sdk-policy'
        : 'fixed',
    thinkingBudget,
    contextWindow: resolveEffectiveContextWindow(state, base),
    contextWindowSelection,
    initialThinkingBudget: thinkingBudget,
    initialMaxOutputTokens: maxOutputTokens,
  };
  ctx.round.selection = work.model;
  input.queryEndState.model = resolution.model.key;
  // The runtime starts from the selected output limit.
  // 実行時状態の出力上限は、選択されたモデルの出力上限から始める。
  work.runtime = { ...work.runtime, maxOutputTokensOverride: maxOutputTokens };
  // The run starts once a model is selected, before its first request.
  // 「実行開始」は、モデルが選ばれた時点（最初のリクエスト送信前）とする。
  const { trigger } = input.turn.runStart({
    taskId: state.lifecycle!.requestSetId,
    promptText: input.promptText,
    isSubagent: options.isSubagent === true,
    isWorkflow: Boolean(options.isWorkflowAgent),
    isRemoteWorker: isRemoteWorkerMode(),
    trigger: options.taskTrigger,
  });
  ctx.round.taskTrigger = trigger;
}

// 【補足】圧縮（compaction）用のモデル要求を作るとき、親となる現在のモデル情報をまとめる。
function compactParentFor(model: QueryModelState): CompressionRequestModel {
  return {
    modelResolution: model.resolution,
    model: model.key,
    source: model.selectionSource,
    policyLabels: model.policyLabels,
    reasoningEffort: model.resolution.config.reasoning?.effort,
    generation: generationFromModelConfig(model.resolution.config),
    contextWindow: model.contextWindow,
  };
}

// 【補足】事後圧縮（reactive compaction）。プロンプトが長すぎて失敗（PTL）した後に呼ばれ、
// 履歴を要約・圧縮してから同じ要求をやり直せるようにする。手順:
// 1. 圧縮用モデルを選ぶリゾルバーを作る
// 2. tryReactiveCompact() で履歴を圧縮。新しい履歴が得られなければ false（回復失敗）
// 3. 利用者のコールバック（onCompressionCompleted）で履歴を加工できるようにする
// 4. 実行時状態を圧縮後の履歴に置き換え、メイン会話なら起動時メモリも作り直す
// 5. 圧縮で失われた環境情報・日付情報を添付メッセージとして再付与する
// 戻り値 true なら回復成功。
async function runReactiveCompact(
  ctx: LlmRoundContext,
  work: PreparationWork,
): Promise<boolean> {
  const { state, signal } = ctx;
  const { input } = state;
  const options = input.params;
  const model = work.model!;
  const compressionPipeline = options.compressionPipeline!;
  const reactiveCompactParent = compactParentFor(model);
  const resolveReactiveCompactRequest = createCompactRequestResolver({
    config: input.config,
    parent: reactiveCompactParent,
    isSubagent: options.isSubagent,
    signal,
    sessionId: input.sessionId,
    turnIndex: state.requestIndex,
    agentId: subagentAgentId(state),
    agentType: options.isSubagent ? options.agentType : undefined,
    cumulativeUsage: state.usage,
    logLabel: '[AgentLoop] reactive compact resolve',
  });
  const reactiveResult = await tryReactiveCompact({
    history: work.runtime.messages,
    compressionPipeline,
    compressOptions: {
      promptId: options.promptId,
      rootSessionId: input.sessionId,
      modelResolution: reactiveCompactParent.modelResolution,
      resolveCompactSelection: async () => {
        const request = await resolveReactiveCompactRequest();
        return {
          selection: request.modelResolution,
          policyLabels: request.policyLabels,
          source: request.source,
        };
      },
      config: input.config,
      autoCompactTracking: work.runtime.autoCompactTracking,
      systemPrompt: model.systemPrompt,
      tools: options.toolRegistry
        ? getToolSchemas(state, model.key)
        : undefined,
      ...(options.customContext !== undefined
        ? { customContext: options.customContext }
        : {}),
      abortSignal: signal,
      parentRequestSetId: options.parentRequestSetId,
      parentBusinessInfo: options.parentBusinessInfo,
      projectionOptions: buildModelProjectionOptions(
        input.config,
        model.key,
        model.resolution,
      ),
      sessionStateStore: options.sessionStateStore,
      requestPrefixMessages: state.lastRequestPrefixMessages,
    },
  });
  if (!reactiveResult?.newHistory) return false;

  work.sessionContextReason = 'compaction';
  runLogger.debug(
    `[AgentLoop] PTL: reactive compact succeeded, retrying with compacted history`,
  );
  let newHistory: readonly Message[] = reactiveResult.newHistory;
  if (options.onCompressionCompleted) {
    newHistory = await options.onCompressionCompleted(
      work.runtime.messages,
      newHistory,
    );
  }
  work.runtime = {
    ...buildReactiveCompactRecoveryState({ state: work.runtime, newHistory }),
    ...(!options.isSubagent
      ? {
          startupMemoryContext:
            createStartupMemoryContext(input.config) ??
            work.runtime.startupMemoryContext,
        }
      : {}),
  };
  const postCompactContextMessages = await getPostCompactContextMessages(
    ctx,
    work,
    work.runtime.messages,
  );
  for (const message of postCompactContextMessages) ctx.emit(message);
  if (postCompactContextMessages.length > 0) {
    work.runtime = {
      ...work.runtime,
      messages: [...work.runtime.messages, ...postCompactContextMessages],
    };
  }
  return true;
}

// Context announcements are best effort; only an abort stops the request.
// コンテキストの告知（環境・日付・セッション情報の添付）はベストエフォート。要求を止めるのは中断（abort）だけ。
// 【補足】collect が失敗しても警告ログを出して空配列を返し、モデル要求自体は続行する。
// ただし中断された場合は throwIfAborted() で例外を投げ直し、準備を打ち切る。
async function toContextMessages(
  ctx: LlmRoundContext,
  label: string,
  collect: (ctx: AttachmentToolUseContext) => Promise<readonly Attachment[]>,
): Promise<AttachmentMessage[]> {
  const attachmentCtx = ctx.state.input.params.attachmentCtx;
  if (!attachmentCtx) return [];
  try {
    return (await collect(attachmentCtx)).map(createAttachmentMessage);
  } catch (error) {
    ctx.signal.throwIfAborted();
    runLogger.warn(`[AgentLoop] Failed to ${label}:`, error);
    return [];
  }
}

// 【補足】以下 3 つは toContextMessages() の具体的な用途:
// 環境情報（OS・作業ディレクトリ等）、日付の変化、セッションのコンテキスト（git 状態など）を添付として集める。
function getEnvironmentMessages(
  ctx: LlmRoundContext,
  history: readonly Message[],
) {
  return toContextMessages(ctx, 'announce the environment', (attachmentCtx) =>
    getEnvironmentAttachments(attachmentCtx, history),
  );
}

function getDateChangeMessages(
  ctx: LlmRoundContext,
  history: readonly Message[],
) {
  return toContextMessages(
    ctx,
    'restore the current date after compaction',
    (attachmentCtx) => getDateChangeAttachments(attachmentCtx, history),
  );
}

function getSessionContextMessages(
  ctx: LlmRoundContext,
  work: PreparationWork,
  history: readonly Message[],
) {
  const options = ctx.state.input.params;
  return toContextMessages(
    ctx,
    'collect the session context',
    async (attachmentCtx) => {
      const promptResult = work.model?.promptResult;
      const hasCustomSystemPrompt = promptResult
        ? promptResult.source === 'custom' || promptResult.source === 'override'
        : options.config?.getCustomSystemPrompt?.() !== undefined;
      return getSessionContextAttachments(attachmentCtx, history, {
        sessionId: options.sessionId,
        isSubagent: options.isSubagent,
        sessionContext: await options.resolveSessionContext?.(),
        reason: work.sessionContextReason,
        isAuxiliary:
          options.preProjectedMessages !== undefined && !options.isSubagent,
        omitGitStatus:
          options.omitGitStatus ||
          (!options.isSubagent && hasCustomSystemPrompt),
        signal: ctx.signal,
      });
    },
  );
}

// 【補足】圧縮後に再付与する添付（環境情報と日付）を並列（Promise.all）に集め、1 つの配列にまとめる。
async function getPostCompactContextMessages(
  ctx: LlmRoundContext,
  _work: PreparationWork,
  history: readonly Message[],
): Promise<AttachmentMessage[]> {
  return (
    await Promise.all([
      getEnvironmentMessages(ctx, history),
      getDateChangeMessages(ctx, history),
    ])
  ).flat();
}

/**
 * Inter-turn attachment injection, before the next request:
 *   A — mid-turn drain of queued prompts and task-notifications
 *   B — changed files, date change, hook outputs, etc.
 *   C — memory prefetch results
 *   D — skill discovery prefetch
 * Slash commands are never drained mid-turn; the main thread drains commands
 * without `targetAgentId`, a subagent those addressed to its `agentId`.
 *
 * 日本語
 * 次のリクエストの前に、ターン間の添付（attachment）を差し込む:
 *   A — キューに溜まったプロンプトとタスク通知を、ターン途中で取り出す
 *   B — 変更されたファイル、日付の変化、フックの出力など
 *   C — メモリの先読み（prefetch）結果
 *   D — スキル探索の先読み結果
 * スラッシュコマンドはターン途中では取り出さない。メインスレッドは `targetAgentId` を持たないコマンドを、
 * サブエージェントは自分の `agentId` 宛てのコマンドを取り出す。
 *
 * 【補足】処理の流れ:
 * 1. キューから候補コマンドを取り出し、添付の差分状態（どこまで告知済みか）のスナップショットを取る
 * 2. getAttachmentMessages() で添付メッセージを生成（処理中バッチとして登録し、途中キャンセルを検知）
 * 3. キャンセルされたコマンド由来の添付は捨て、利用者に cancelled を通知
 * 4. 残りの添付を利用者へ出力し、次の会話メッセージ列に追加
 * 5. 途中で失敗した場合は、配送済みでない添付の差分状態を元に戻す（次回また告知されるように）
 * 6. 消費したコマンドをキューから外して started を通知。タスク通知が Stop フック起因なら stopHookActive を立てる
 */
async function injectInterTurnAttachments(
  ctx: LlmRoundContext,
  work: PreparationWork,
  attachmentCtx: AttachmentToolUseContext,
): Promise<void> {
  const { state, signal } = ctx;
  const { input } = state;
  const options = input.params;
  const model = work.model!;
  const isSubagent = options.isSubagent;
  const loopId = makeLoopId(options.promptId, state.requestIndex);
  const nextMessages: Message[] = [...work.runtime.messages];

  let midTurnCommands: QueuedCommand[] = drainMidTurnQueue({
    isSubagent: isSubagent === true,
    subagentAgentId: options.agentId,
    sessionId: input.sessionId,
  });
  const consumedMidTurnCommands = getConsumedMidTurnCommands(midTurnCommands);
  const nextRequestId = randomUUID();
  work.interTurnRequestId = nextRequestId;

  const restoreInterTurnDeltaState =
    snapshotAttachmentDeltaState(attachmentCtx);
  let interTurnAttachments: Awaited<ReturnType<typeof getAttachmentMessages>> =
    [];
  const deliveredInterTurnAttachments = new Set<
    (typeof interTurnAttachments)[number]
  >();
  let attachmentsDelivered = false;
  try {
    const loadInterTurnAttachments = async () => {
      const modelVisibleToolNames = new Set(
        getToolSchemas(state, model.key).map((tool) => tool.name),
      );
      const isTaskUpdateToolEnabled = modelVisibleToolNames.has(
        TASK_UPDATE_TOOL_NAME,
      );
      // 【補足】引数中の /* skills */ /* externalContext */ は位置引数の意味を示すラベル（訳: スキル一覧 / 外部コンテキスト）。
      // 引数の順: 入力テキスト、添付コンテキスト、取り出したコマンド、モデルに見せるスキル、オプション、
      // 外部コンテキスト、計画（plan）状態、次に送るメッセージ列。
      return getAttachmentMessages(
        null, // input=null → inter-turn mode; @mention processing skipped （input=null はターン間モードを意味し、@メンションの処理は行わない）
        attachmentCtx,
        midTurnCommands,
        /* skills */ getModelVisibleSkillsForTools(
          input.config,
          [...modelVisibleToolNames],
          { isMainSession: isSubagent !== true },
        ),
        {
          isInitialTurn: false,
          isMainThread: isSubagent !== true,
          isTodoToolEnabled: modelVisibleToolNames.has(WRITE_TODOS_TOOL_NAME),
          isTaskUpdateToolEnabled,
          taskStore:
            isTaskUpdateToolEnabled && input.config.isTasksEnabled()
              ? input.config.getTaskStore()
              : undefined,
          skillListingConfig: await getSkillListingConfig(input.config, {
            model: model.key,
            modelEntry: model.resolution.model,
            contextWindowTokens: model.contextWindow,
          }),
          // Queued pasted images must be resized/uploaded exactly like the
          // idle submit path; otherwise they leave as huge inline base64.
          // キューに入った貼り付け画像も、通常（待機中）の送信経路と全く同じようにリサイズ／アップロードする必要がある。
          // そうしないと巨大なインライン base64 のまま送られてしまう。
          imagePreparation: { config: input.config, modelKey: model.key },
          signal,
          diagnostics: {
            sessionId: input.sessionId,
            turnId: options.promptId,
            loopId,
            phase: 'inter_turn',
          },
        },
        /* externalContext */ buildInterTurnExternalContext(
          input.config,
          options.attachmentToolRegistry,
        ),
        // Subagents keep plan state in their isolated scheduler context.
        // Never leak the parent session's PlanStateManager into their prompts.
        // サブエージェントは計画（plan）の状態を自分専用のスケジューラーコンテキストに持つ。
        // 親セッションの PlanStateManager をサブエージェントのプロンプトに漏らしてはならない。
        isSubagent === true ? undefined : input.config.planStateManager,
        nextMessages,
      );
    };
    const inFlightBatchResult = await runInFlightDrainBatch(
      consumedMidTurnCommands,
      loadInterTurnAttachments,
    );
    interTurnAttachments = inFlightBatchResult.value;
    if (inFlightBatchResult.dropConsumedBatch) {
      const droppedUuids = new Set(
        consumedMidTurnCommands.flatMap((command) =>
          command.uuid ? [command.uuid] : [],
        ),
      );
      midTurnCommands = midTurnCommands.filter(
        (command) => !consumedMidTurnCommands.includes(command),
      );
      interTurnAttachments = interTurnAttachments.filter((message) => {
        if (message.type !== 'attachment') return true;
        const sourceUuid = (
          message.attachment as unknown as Record<string, unknown>
        )['source_uuid'];
        return typeof sourceUuid !== 'string' || !droppedUuids.has(sourceUuid);
      });
      for (const commandUuid of droppedUuids) {
        ctx.emit({
          type: 'command_lifecycle',
          uuid: commandUuid,
          state: 'cancelled',
        });
      }
    }
    // Delivery is final once published; there is no consumer acknowledgement.
    // 一度 publish したら配送は確定扱い。利用者からの受領確認（ack）は無い。
    for (const attachmentMsg of interTurnAttachments) {
      ctx.emit(attachmentMsg);
      deliveredInterTurnAttachments.add(attachmentMsg);
      nextMessages.push(attachmentMsg);
    }
    attachmentsDelivered = true;
  } finally {
    // 【補足】添付の配送まで到達しなかった（例外や中断）場合、告知済み扱いの差分状態を巻き戻す。
    // ただし既に利用者へ出した添付や、利用者側で確定済み（committed）の添付は巻き戻さない。
    if (!attachmentsDelivered) {
      restoreInterTurnDeltaState(
        interTurnAttachments.filter(
          (message) =>
            deliveredInterTurnAttachments.has(message) ||
            options.isAttachmentCommitted?.(message) === true,
        ),
      );
    }
  }
  const startedMidTurnCommands = removeConsumedMidTurnCommands(midTurnCommands);
  for (const command of startedMidTurnCommands) {
    if (command.uuid) {
      ctx.emit({
        type: 'command_lifecycle',
        uuid: command.uuid,
        state: 'started',
      });
    }
  }
  work.runtime = {
    ...work.runtime,
    messages: nextMessages,
    stopHookActive:
      work.runtime.stopHookActive ||
      midTurnCommands.some(
        (cmd) => cmd.commandMode === 'task-notification' && cmd.stopHookActive,
      ),
  };
}

// 【補足】リクエストの組み立て本体。おおまかな手順:
//  1. 出力上限が引き上げられていれば（escalation）、その上限でモデル設定を選び直す
//  2. 環境情報の告知が必要なら添付を追加
//  3. 今回のリクエスト専用メッセージ（未送信のユーザーターン、非同期フックの出力、遅れて届いたフック添付）を集める
//  4. 送信予定の内容でトークン数を数え、閾値を超えていれば自動圧縮（auto compaction）を実行
//  5. 圧縮後の状態でセッションコンテキスト（git 状態など）を添付
//  6. 圧縮機能が無い TUI のメイン会話では、コンテキスト上限に達していれば送信せずに止める
//  7. イベントループに譲って利用者が準備メッセージを読めるようにし、キャンセルされていないか確認
//  8. round.dispatch（ツール実行が使う情報）とキャッシュ用スナップショットを作り、request_start を出力
//  9. ready として PreparedRequest と AssembledRequest を返す
async function assembleRequest(
  ctx: LlmRoundContext,
  work: PreparationWork,
): Promise<PreparationResult> {
  const { state, round, signal } = ctx;
  const { input } = state;
  const options = input.params;
  const { config } = input;
  const manager = config.getModelProviderManager();
  const selectInput = input.selectInput;
  const lifecycle = state.lifecycle!;
  const isSubagent = options.isSubagent;
  const sid = input.sessionId;
  const promptId = options.promptId;
  const model = { ...work.model! };
  work.model = model;

  // 输出升级重试也通过 select；推理与缓存快照只消费最终配置。
  // （訳）出力上限の引き上げによる再試行も select を通す。推論とキャッシュ用スナップショットは最終的な設定だけを使う。
  const requestedOutputTokens = work.runtime.maxOutputTokensOverride;
  if (
    requestedOutputTokens !== undefined &&
    requestedOutputTokens !== model.resolution.config.context?.maxOutputTokens
  ) {
    model.resolution = await raceWithAbortSignal(
      manager.select({
        purpose: selectInput.purpose,
        overrideSelection: selectInput.overrideSelection,
        ...(selectInput.workdirs ? { workdirs: selectInput.workdirs } : {}),
        modelResolution: model.resolution,
        adjustment: {
          kind: 'output-limit',
          maxOutputTokens: requestedOutputTokens,
        },
        request: {
          sessionId: sid,
          turnIndex: state.requestIndex,
          agentId: subagentAgentId(state),
        },
        signal,
      }),
      signal,
    );
  }
  const iterationReasoningEffort = model.resolution.config.reasoning?.effort;
  const iterationGeneration = generationFromModelConfig(
    model.resolution.config,
  );
  const modelProjectionOptions = buildModelProjectionOptions(
    config,
    model.key,
    model.resolution,
  );

  // Direct subagent starts and history-only resumes bypass input processing.
  // Check the retained announcements before accounting for the next request;
  // a candidate advances the baseline only once it enters durable history.
  //
  // 日本語
  // サブエージェントの直接起動や、履歴だけからの再開（resume）は入力処理を通らない。
  // そのため次のリクエストのトークン計算をする前に、保持されている告知（環境情報など）を確認する。
  // 告知の候補は、永続的な履歴に入った時点で初めて基準（baseline）を進める。
  const environmentMessages = await getEnvironmentMessages(
    ctx,
    work.runtime.messages,
  );
  if (environmentMessages.length > 0) {
    for (const message of environmentMessages) ctx.emit(message);
    work.runtime = {
      ...work.runtime,
      messages: [...work.runtime.messages, ...environmentMessages],
    };
  }

  // Materialize every request-only message before compression accounting.
  // The durable pending user turn, startup context and hook output must count
  // toward the threshold, but none of them may enter the compressible history
  // or be folded into the compact summary.
  //
  // 日本語
  // 圧縮の判定（トークン数の計算）より前に、このリクエスト専用のメッセージをすべて実体化しておく。
  // 永続化される未送信のユーザーターン、起動時コンテキスト、フック出力は閾値の計算には含めるが、
  // どれも圧縮対象の履歴に入れたり、圧縮の要約に畳み込んだりしてはならない。
  // 【補足】まだモデルに送っていないユーザーの発言を要約されると、元の指示が失われてしまうため。
  const durablePendingTurnMessages = getPendingTurnMessages(work.runtime);
  const { newMessages, pendingTurnMessages } = model.requestMessages.prepare(
    work.runtime,
  );
  for (const message of newMessages) ctx.emit(message);

  // Background (async) hooks may have produced context since the last model
  // turn. Drain before compression so the threshold sees the same tail that
  // the provider request will see.
  //
  // 日本語
  // 前回のモデルターン以降に、バックグラウンド（非同期）フックがコンテキストを生成している可能性がある。
  // 圧縮の前に取り出しておき、閾値判定がプロバイダーへ送る内容と同じ末尾を見るようにする。
  if (options.hookCoordinator) {
    const asyncContext = options.hookCoordinator.drainPendingAsyncContext();
    if (asyncContext) {
      runLogger.log(
        `[AgentLoop] Injecting async hook context (${asyncContext.length} chars)`,
      );
      const asyncContextMessage = createUserMessage(asyncContext, {
        isMeta: true,
      });
      ctx.emit(asyncContextMessage);
      pendingTurnMessages.push(asyncContextMessage);
    }
  }

  // Hooks may finish after the initial state has been materialized. Include
  // those late request-only attachments in this iteration's threshold input.
  // フックは初期状態の実体化より後に終わることがある。そうした遅れて届いたリクエスト専用の添付も、
  // 今回の閾値判定の入力に含める。
  const attachmentCtx = options.attachmentCtx;
  if (
    attachmentCtx &&
    (attachmentCtx.pendingHookOutputs.length > 0 ||
      attachmentCtx.pendingHookAttachments.length > 0)
  ) {
    for (const att of drainHookOutputAttachments(attachmentCtx)) {
      const msg = createAttachmentMessage(att);
      ctx.emit(msg);
      pendingTurnMessages.push(msg);
    }
  }

  const toolSchemas = getToolSchemas(state, model.key);
  // 普通历史与 fork 前缀共用准备入口；压缩后只替换 state，再调用同一入口。
  // （訳）通常の履歴もフォークのプレフィックスも同じ準備関数を使う。圧縮後は state だけを差し替えて同じ関数を再度呼ぶ。
  const prepareConversation = (
    latestUsage?: RequestTokenInput['latestUsage'],
  ) =>
    prepareRequestConversation({
      state: work.runtime,
      pendingTurnMessages,
      startupMemoryPrefix:
        work.runtime.startupMemoryContext === undefined
          ? input.startupMemoryPrefix
          : buildStartupMemoryPrefix(work.runtime.startupMemoryContext),
      model: model.key,
      systemPrompt: model.systemPrompt,
      tools: toolSchemas,
      projectionOptions: modelProjectionOptions,
      latestUsage,
    });
  // 【補足】前回のセッション使用量（実測のトークン数）があれば読み込み、トークン数の見積もり精度を上げる。
  // 読み込み失敗は null 扱いにして処理を続ける。
  let latestUsage: RequestTokenInput['latestUsage'] =
    await loadLatestSessionUsage(options.sessionStateStore).catch(() => null);
  let conversation = prepareConversation(latestUsage);
  let requestMessagesBuildDurationMs = conversation.messagesBuildDurationMs;
  const compressionPipeline = options.compressionPipeline;
  // Check the exact next request before dispatch. Compaction receives the
  // same count as the capacity guard unless it changes the request history.
  // 送信前に、次に送るリクエストそのものを確認する。圧縮処理には、履歴を変えない限り
  // 容量チェックと同じトークン数を渡す。
  if (compressionPipeline) {
    // The pending user turn is excluded so the fork-compact summarizer never
    // folds an unsent prompt or its input attachments into the summary. The
    // complete turn still counts toward the threshold.
    // 未送信のユーザーターンは圧縮対象から除外し、フォーク型の要約処理が未送信のプロンプトや
    // その入力添付を要約に畳み込まないようにする。ただしターン全体は閾値の計算には含める。
    const compressionInput = conversation.history;
    const compactParent = compactParentFor(model);
    const resolveCompactRequest = createCompactRequestResolver({
      config,
      parent: compactParent,
      isSubagent,
      signal,
      sessionId: sid,
      turnIndex: state.requestIndex,
      agentId: subagentAgentId(state),
      agentType: isSubagent ? options.agentType : undefined,
      cumulativeUsage: state.usage,
      logLabel: '[AgentLoop] compact resolve',
    });
    // forkedAgent calls inside the pipeline (e.g. memory-fork) inherit the
    // parent requestSetId / businessInfo through AsyncLocalStorage.
    // パイプライン内でのフォークエージェント呼び出し（例: memory-fork）は、AsyncLocalStorage を通じて
    // 親の requestSetId / businessInfo を引き継ぐ。
    // 【補足】AsyncLocalStorage は Java の ThreadLocal に相当し、await をまたいでも値が引き継がれる。
    // context.run(値, 関数) の中で実行された非同期処理すべてからその値を参照できる。
    const result = await requestSetIdContext.run(lifecycle.requestSetId, () =>
      businessInfoContext.run(lifecycle.businessInfo, () =>
        compressionPipeline.compress(compressionInput, {
          promptId,
          force: false,
          rootSessionId: sid,
          trigger: 'auto',
          autoCompactTracking: work.runtime.autoCompactTracking,
          modelResolution: compactParent.modelResolution,
          resolveCompactSelection: async () => {
            const request = await resolveCompactRequest();
            return {
              selection: request.modelResolution,
              policyLabels: request.policyLabels,
              source: request.source,
            };
          },
          config,
          systemPrompt: model.systemPrompt,
          tools: toolSchemas,
          ...(options.customContext !== undefined
            ? { customContext: options.customContext }
            : {}),
          abortSignal: signal,
          parentRequestSetId: lifecycle.requestSetId,
          parentBusinessInfo: lifecycle.businessInfo,
          projectionOptions: modelProjectionOptions,
          requestTokenCount: conversation.tokenCount,
          sessionStateStore: options.sessionStateStore,
          pendingTurnForThreshold:
            pendingTurnMessages.length > 0 ? pendingTurnMessages : undefined,
          requestPrefixMessages: conversation.prefixMessages,
        }),
      ),
    );

    // 【補足】圧縮が実際に行われた（新しい履歴が返った）場合の後処理:
    // ファイル読み取り状態の復元、TODO の退避、利用者コールバック、圧縮後履歴の再出力、
    // 告知の再付与、実行時状態の差し替え、トークン数の再計算。
    if (result.newHistory) {
      work.sessionContextReason = 'compaction';
      if (state.toolUseContext.fileReadState)
        restoreToolFileReadState(
          state.toolUseContext.fileReadState,
          result.newHistory,
          attachmentCtx?.cwd ??
            options.workdirs?.[0] ??
            config.getTargetDir() ??
            process.cwd(),
        );
      // Save lastKnownTodos before the pre-compaction history is discarded,
      // in case finalizePostCompact (inside onCompressionCompleted) throws.
      // 圧縮前の履歴が捨てられる前に lastKnownTodos を保存しておく。
      // onCompressionCompleted 内の finalizePostCompact が例外を投げた場合に備えるため。
      if (attachmentCtx) {
        attachmentCtx.lastKnownTodos =
          extractTodosFromHistory(compressionInput);
      }

      let compressed: Message[] = result.newHistory;
      if (options.onCompressionCompleted) {
        const onCompressionCompleted = options.onCompressionCompleted;
        try {
          const extended = await requestSetIdContext.run(
            lifecycle.requestSetId,
            () =>
              businessInfoContext.run(lifecycle.businessInfo, () =>
                onCompressionCompleted(compressionInput, compressed),
              ),
          );
          compressed = [...extended] as Message[];
        } catch (err) {
          runLogger.warn('[query] onCompressionCompleted error:', err);
        }
      }

      // Replay the entire post-compact history (boundary + summary +
      // preserved tail) so consumers can rebuild visible session state.
      // 圧縮後の履歴全体（境界マーカー + 要約 + 保持された末尾）を再出力し、
      // 利用者側が表示用のセッション状態を作り直せるようにする。
      for (const message of getCompactionReplayMessages(compressed)) {
        ctx.emit(message);
      }

      const messagesAfterCompression = durablePendingTurnMessages
        ? [...compressed, ...durablePendingTurnMessages]
        : compressed;
      const postCompactContextMessages = await getPostCompactContextMessages(
        ctx,
        work,
        messagesAfterCompression,
      );
      for (const message of postCompactContextMessages) ctx.emit(message);
      const nextMessages = [
        ...messagesAfterCompression,
        ...postCompactContextMessages,
      ];
      if (durablePendingTurnMessages) {
        pendingTurnMessages.push(...postCompactContextMessages);
      }

      work.runtime = createContinuationState(
        work.runtime,
        {
          messages: nextMessages,
          ...(!isSubagent &&
          result.info?.compressionStatus === CompressionStatus.COMPRESSED
            ? {
                startupMemoryContext:
                  createStartupMemoryContext(config) ??
                  work.runtime.startupMemoryContext,
                preProjectedMessages: undefined,
                preProjectedMessageCount: undefined,
              }
            : {}),
        },
        { reason: 'next_turn' },
      );
      // 历史已经替换，不复用压缩前的 usage 或投影结果。
      // （訳）履歴は既に差し替えたので、圧縮前の使用量（usage）や投影結果は再利用しない。
      latestUsage = undefined;
      conversation = prepareConversation();
      requestMessagesBuildDurationMs += conversation.messagesBuildDurationMs;
      if (!isSubagent && conversation.tokenCount.tokens > 0) {
        sessionStatsService.setLastPromptTokenCount(
          conversation.tokenCount.tokens,
        );
      }
    }
  }

  // Git is a snapshot of the retained conversation. Choose it after
  // compaction: collecting before it would preserve an unsent old snapshot
  // with the pending user turn instead of reading the post-compact state.
  // Git の状態は「保持されている会話」に対するスナップショット。圧縮の後に決める。
  // 圧縮前に集めると、圧縮後の状態を読む代わりに、未送信のユーザーターンと一緒に古いスナップショットを残してしまう。
  const sessionContextMessages = await getSessionContextMessages(
    ctx,
    work,
    work.runtime.messages,
  );
  if (sessionContextMessages.length > 0) {
    for (const message of sessionContextMessages) ctx.emit(message);
    work.runtime = {
      ...work.runtime,
      messages: [...work.runtime.messages, ...sessionContextMessages],
    };
    if (durablePendingTurnMessages) {
      pendingTurnMessages.push(...sessionContextMessages);
    }
    conversation = prepareConversation(latestUsage);
    requestMessagesBuildDurationMs += conversation.messagesBuildDurationMs;
  }

  // 【補足】モデル要求 ID の決め方（?? は左が null/undefined のときだけ右を使う演算子）:
  // ターン間添付で採番済みならそれ → 最初の要求なら呼び出し側指定の ID → それ以外は新規 UUID。
  const modelRequestId =
    work.interTurnRequestId ??
    (round.requestIndex === 1 ? options.initialModelRequestId : undefined) ??
    randomUUID();
  const responseGroupId = randomUUID();
  const baseExtra = {
    modelRequestId,
    responseGroupId,
    toolSchemas,
    projectionOptions: modelProjectionOptions,
    requestPrefixMessages: conversation.prefixMessages,
    hasPendingUserMessage: durablePendingTurnMessages !== undefined,
  };

  // Count once for compression and the fallback capacity check. Keep the
  // provider's prompt-too-long recovery reachable when compaction is installed.
  // トークン数は圧縮と、予備の容量チェックのために 1 回だけ数える。圧縮機能が組み込まれている場合は、
  // プロバイダーの「プロンプト長超過（prompt too long）」からの回復経路が使えるよう、ここでは止めない。
  // 【補足】圧縮機能が無い TUI のメイン会話だけ、上限到達時に context_limit で送信前に止める。
  const automaticContextRecoveryAvailable = compressionPipeline !== undefined;
  if (
    options.querySource === 'tui' &&
    !isSubagent &&
    model.contextWindow !== undefined &&
    !automaticContextRecoveryAvailable
  ) {
    const warningWindow = getEffectiveContextWindowSize(
      model.resolution.model,
      model.contextWindow,
    );
    if (
      calculateTokenWarningStateForContextWindow(
        conversation.tokenCount.tokens,
        warningWindow,
      ).isAtBlockingLimit
    ) {
      return {
        kind: 'stopped',
        failure: 'context_limit',
        prepared: preparedFrom(ctx, work, baseExtra),
        error: new PostCompactContextLimitError(),
      };
    }
  }

  // Let consumers read the preparation messages; one that closed on them
  // stops the query before the request is sent.
  // 利用者に準備段階のメッセージを読ませる。それを見て利用者が読み取りをやめた（close した）場合は、
  // リクエスト送信前にクエリを止める。
  await yieldToEventLoop();
  if (signal.aborted) {
    return {
      kind: 'stopped',
      failure: 'aborted_before_request',
      prepared: preparedFrom(ctx, work, baseExtra),
    };
  }

  // 【補足】ここから先は「送信確定」。リクエスト専用メッセージの状態を確定（commit）させる。
  work.runtime = model.requestMessages.commit(work.runtime);
  const requestIndex = round.requestIndex;
  const loopId = makeLoopId(promptId, requestIndex);
  const selectedModel = model.resolution.model;
  // 本轮归因固定使用请求模型，后续 Skill 切模只影响下一轮。
  // （訳）このラウンドの帰属は要求に使ったモデルに固定する。後でスキルがモデルを切り替えても、影響するのは次のラウンドから。
  const canonicalModelKey = selectedModel.key;

  // 本次请求捕获的身份同时供执行和历史使用，后续请求重新创建。
  // （訳）今回のリクエストで取得した（MCP ツールの）識別情報は、ツール実行と履歴の両方で使う。次のリクエストでは作り直す。
  const capturedMcpIdentities = new Map<string, McpInfo>();
  const iterationStartMs = Date.now();
  const nextTurnCount = work.runtime.turnCount + 1;
  logLoopStarted({
    sessionId: sid,
    promptId,
    loopId,
    requestIndex,
    model: canonicalModelKey,
    requestMessageCount: conversation.messages.length,
    requestBaseHistoryLength: conversation.history.length,
    hasPendingUserMessage: durablePendingTurnMessages !== undefined,
    toolSchemaCount: toolSchemas.length,
  });

  // 【補足】ツール実行（ToolHandler）がこのラウンドで使う情報を確定させる。
  // toolUseContext はスプレッドで複製し、このリクエスト固有の ID やモデル情報で上書きする。
  round.dispatch = {
    modelRequestId,
    responseGroupId,
    modelKey: model.key,
    modelEntry: selectedModel,
    toolUseContext: {
      ...state.toolUseContext,
      requestId: modelRequestId,
      mcpToolIdentities: capturedMcpIdentities,
      modelDisplayName: selectedModel.displayName,
      modelKey: canonicalModelKey,
      modelEntry: selectedModel,
    },
  };

  // 【補足】キャッシュ安全なスナップショット（CacheSafeQuerySnapshot）の作成。
  // 利用者が onCacheSafeSnapshot を渡している場合、送信内容と全く同じ前提（システムプロンプト、
  // メッセージ、ツール定義、モデル設定）を保存しておき、【推測】フォークしたサブエージェント等が
  // 同じプレフィックスでリクエストしてプロンプトキャッシュを共有できるようにする。
  // parentTurn はメイン会話のときだけ作る「このターンの識別情報」で、inference-round.ts がルーティング情報を追記する。
  const requestFileReadState =
    options.onCacheSafeSnapshot && state.toolUseContext.fileReadState
      ? cloneFileStateCache(state.toolUseContext.fileReadState)
      : undefined;
  let parentTurn: CacheSafeQuerySnapshot['completedTurn'];
  if (options.onCacheSafeSnapshot && !isSubagent) {
    const requestIdentity = captureParentRequestIdentity(config);
    if (requestIdentity) {
      parentTurn = {
        sessionId: sid,
        ...(options.sourceSessionId
          ? { sourceSessionId: options.sourceSessionId }
          : {}),
        promptId,
        requestSetId: lifecycle.requestSetId,
        requestIdentity,
        predictionIdentity: requestIdentity,
        ...(lifecycle.businessInfo
          ? { businessInfo: lifecycle.businessInfo }
          : {}),
        ...(selectInput.workdirs
          ? { workdirs: [...selectInput.workdirs] }
          : {}),
        ...(options.customContext
          ? { customContext: { ...options.customContext } }
          : {}),
      };
    }
  }
  const requestSnapshot: CacheSafeQuerySnapshot = {
    modelResolution: model.resolution,
    fileReadState: requestFileReadState,
    systemPrompt: model.systemPrompt,
    requestPrefixMessages: [...conversation.prefixMessages],
    contextAttachmentMessages: options.onCacheSafeSnapshot
      ? work.runtime.messages.filter(isContextAttachmentMessage)
      : undefined,
    forkContextMessages: [...conversation.messages],
    model: canonicalModelKey,
    toolSchemas,
    maxOutputTokens: model.resolution.config.context?.maxOutputTokens,
    thinkingBudget: model.thinkingBudget,
    reasoningEffort: iterationReasoningEffort,
    generation: iterationGeneration,
    contextWindow: model.contextWindow,
    contextWindowSelection: model.contextWindowSelection,
  };

  ctx.emit({ type: 'request_start' as const });

  const completeRequestTokenAnchor = createRequestTokenAnchor({
    model: canonicalModelKey,
    messages: [],
    normalizedMessages: conversation.messages,
    systemPrompt: model.systemPrompt,
    tools: toolSchemas,
    projectionOptions: modelProjectionOptions,
  });
  // Streaming tools can fork before the assistant response is complete.
  // Publish the exact request prefix first; append the response after sampling.
  // ストリーミング中のツールは、アシスタントの応答が完了する前にフォークすることがある。
  // そのため正確なリクエストのプレフィックスを先に公開し、応答はサンプリング（生成）後に追記する。
  options.onCacheSafeSnapshot?.(requestSnapshot);

  const prepared = preparedFrom(ctx, work, {
    ...baseExtra,
    requestSent: true,
    nextTurnCount,
    iterationStartMs,
    canonicalModelKey,
    requestSnapshot,
    parentTurn,
  });
  return {
    kind: 'ready',
    prepared,
    request: {
      modelRequestId,
      responseGroupId,
      canonicalModelKey,
      model,
      toolSchemas,
      conversation,
      requestMessagesBuildDurationMs,
      projectionOptions: modelProjectionOptions,
      capturedMcpIdentities,
      requestSnapshot,
      parentTurn,
      completeRequestTokenAnchor,
      loopId,
      // 【補足】追加 HTTP ヘッダーはメイン会話の最初の要求にだけ付ける。
      extraHeaders:
        requestIndex === 1 && options.isSubagent !== true
          ? options.extraHeaders
          : undefined,
    },
  };
}
