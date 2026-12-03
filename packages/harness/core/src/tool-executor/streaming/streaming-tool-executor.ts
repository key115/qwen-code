/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../../config/config.js';
import type { AgentLoopContext } from '../../config/agent-loop-context.js';
import type { ModelToolUseBlock } from '../../provider/event/modelCompleteEvent.js';
import type {
  ToolCallRequestInfo,
  ToolCallResponseInfo,
  CompletedToolCall,
} from '../types.js';
import { CoreToolCallStatus } from '../types.js';
import { ToolConfirmationOutcome } from '../../tools/tools.js';
import { DiscoveredMCPTool } from '../../mcp/tools/mcp-tool.js';
import {
  sessionStatsService,
  ToolCallDecision,
} from '../../services/session-stats.js';
import { ToolCallStateManager } from '../state-manager.js';
import {
  createToolPreExecutionGate,
  convertToolResultToCompletedToolCall,
} from './pre-execution-gate.js';
import type { PreExecutionOutcome } from '../../tools/tool-execution-lifecycle.js';
import { LocalToolCallExecutor } from './tool-call-runner.js';
import { completedToolCallToResult } from './tool-result-conversion.js';
import { RepeatedToolCallController } from './repeated-tool-call.js';

import { DoomLoopGuard } from '../../core/doom-loop-guard.js';

import {
  CoreEvent,
  coreEvents,
  type McpProgressPayload,
} from '../../utils/events.js';
import { TERMINAL_TOOL_SETTLEMENT_MS } from '../../core/tool-stream-settlement.js';
import { getToolSuggestion } from '../../utils/tool-utils.js';
import { formatUserRejection } from '../../protocol/transcript/message-utils.js';
import { normalizeModelToolUseBlock } from '../../protocol/provider/tool-input.js';
import { getOriginalToolName } from '../../utils/tool-name-utils.js';
import type {
  ToolResultBlock,
  ToolPermissionDenial,
} from '../../core/tool-result.js';
import type { ToolUseContext } from '../../tools/tool-types.js';
import type { AnyDeclarativeTool, ToolResult } from '../../tools/tools.js';
import type { ToolExecutionResult } from './tool-execution-result.js';
import { partListUnionToContent } from '../../tools/tool-use-result-builder.js';
import {
  createUserMessage,
  toolResultPartToTranscriptBlock,
} from '../../protocol/transcript/conversions.js';
import { SchemaValidator } from '../../utils/schemaValidator.js';
import { createChildAbortController } from '../../tools/abort-utils.js';
import { attachIsHardFailure } from '../../tools/tool-result-hard-failure.js';
import { ToolErrorType } from '../../tools/tool-error.js';
import {
  REFUSAL_REASON,
  REFUSAL_UNKNOWN_TOOL_DISPLAY,
  REFUSAL_UNKNOWN_TOOL_MODEL_CONTENT,
  type ToolCallResult,
  type ToolExecuteContext,
  type ToolExecutionBatch,
  type ToolExecutor,
} from '../tool-executor.js';
import { runLogger } from '../../utils/runLogger.js';
import { diagnosticLogger } from '../../utils/diagnosticLogger.js';
import { createToolResultMessage } from '../../protocol/transcript/conversions.js';
import { prepareImageBlocks } from '../../hooks/imagePrepare.js';
import { randomUUID } from 'node:crypto';
import { ROOT_TOOL_CALL_SCOPE_ID } from '../types.js';
import {
  requestSetIdContext,
  businessInfoContext,
  sessionIdContext,
} from '../../utils/sessionIdContext.js';
import { waitForExecutionWithSubagentEvents } from './tool-execution-wait.js';
import { runWithToolCallContext } from '../../utils/toolCallContext.js';
import {
  failedToolExecutions,
  summarizeToolExecutions,
  type ToolExecutionSummary,
} from './tool-execution-summary.js';
import type { QueryEvent } from '../../core/query-event.js';

// 【補足】このファイルの役割: StreamingToolExecutor（STE）。LLM の応答ストリームから tool_use が届くたびに
// すぐツール実行を開始し（応答の完了を待たない＝ストリーミング実行）、最後に全結果をモデルの出力順に集約する。
// - 呼び出し元: packages/harness/core/src/event-bus/tool/tool-handler.ts（tool_use ごとに execute()、
//   応答完了後に waitForExecutions()、中断・失敗時に stopExecution()）。生成は config/config.ts。
// - 1 回のモデル応答（responseId）ごとに ToolBatch を作り、同時実行制御・状態管理・権限ゲートを束ねる。
// - 1 件の実行の流れ（runExecution → runCall）:
//   1. 応答が退場済み・中断済みなら実行しない。
//   2. ドゥームループ（同一呼び出しの繰り返し）チェック。
//   3. ツール名をレジストリで解決（無ければ「not found」＋候補を返す）。
//   4. 同時実行スロットを確保（読み取り系など並行安全なツールは並列、それ以外は単独で実行）。
//   5. 引数から invocation を build（検証）→ 実行前ゲート（フック・権限確認）→ 実行。
//   6. 結果を CompletedToolCall → tool_result に変換し、UI 状態・統計・履歴メッセージを更新する。

// 【補足】同時実行スロットの待ち行列の要素。safe は並行実行してよい呼び出しか、resolve で待機を解除する。
interface Waiter {
  safe: boolean;
  signal: AbortSignal;
  resolve: () => void;
}

// 【補足】モデル応答 1 回分の状態。retired は「モデルの拒否（refusal）で応答が退場した」印で、
// 以後は UI への状態配信や新規実行を止める。callIds は実行中の呼び出し ID の集合。
interface ResponseState {
  retired: boolean;
  callIds: Set<string>;
}

/** One model response's dispatched calls and its execution chain. （1 回のモデル応答でディスパッチされた呼び出し群と、その実行チェーン） */
// 【補足】主なフィールド:
// - state: UI 向けの状態管理（ToolCallStateManager）。singleCall: 1 件実行するランナー。gate: 実行前ゲート。
// - queue / running / unsafeActive: 同時実行制御（running は実行中の数、unsafeActive は並行不可ツールが実行中か）。
// - blocks / executions: ディスパッチ順の tool_use と、その結果の Promise（後でまとめて待つ）。
// - unsubscribeMcpProgress: MCP サーバーからの進捗通知の購読解除関数（バッチ解放時に呼ぶ）。
interface ToolBatch {
  readonly agentContext: AgentLoopContext;
  readonly config: Config;
  readonly toolCallScopeId: string;
  readonly parentCallId?: string;
  readonly subagent?: string;
  readonly state: ToolCallStateManager;
  readonly singleCall: LocalToolCallExecutor;
  readonly gate: ReturnType<typeof createToolPreExecutionGate>;
  repeatedCalls?: RepeatedToolCallController;
  readonly response: ResponseState;
  readonly queue: Waiter[];
  running: number;
  unsafeActive: boolean;
  readonly maxConcurrency?: number;
  readonly sessionAllowedKeys?: Set<string>;
  readonly onCompletedToolCall?: (call: CompletedToolCall) => void;
  readonly blocks: ModelToolUseBlock[];
  readonly executions: Array<Promise<ToolCallResult>>;
  readonly unsubscribeMcpProgress: () => void;
}

/**
 * The root query runs on Config (or a Config-derived overlay), whose promptId
 * is the session ID. Every fork owns a distinct promptId.
 *
 * 日本語
 * ルートのクエリは Config（または Config から派生したオーバーレイ）上で動き、その promptId はセッション ID である。
 * フォーク（fork）はそれぞれ別の promptId を持つ。
 * 【補足】この関数は UI 上で「どのエージェントのツール呼び出しか」を区別するスコープ ID を決める。
 * サブエージェントなら `promptId:agentId`、ルートなら ROOT_TOOL_CALL_SCOPE_ID、フォークなら promptId。
 */
export function resolveToolCallScopeId(agent?: AgentLoopContext): string {
  if (agent?.agentId) return `${agent.promptId}:${agent.agentId}`;
  if (!agent || agent.promptId === agent.config.promptId) {
    return ROOT_TOOL_CALL_SCOPE_ID;
  }
  return agent.promptId;
}

/**
 * Session-level streaming tool executor. The only state it retains is the
 * in-flight batch of one model response; the batch is created when the first
 * call is dispatched and released when wait/stop settles it.
 *
 * 日本語
 * セッション単位のストリーミング・ツール実行器。保持する状態は、1 回のモデル応答の実行中バッチだけ。
 * バッチは最初の呼び出しがディスパッチされたときに作られ、wait / stop が決着させたときに解放される。
 * 【補足】`implements ToolExecutor` は Java と同じくインターフェースの実装宣言（tool-executor.ts）。
 */
export class StreamingToolExecutor implements ToolExecutor {
  private readonly batches = new Map<string, ToolBatch>();

  // 【補足】tool_use ブロック 1 件の実行を開始し、その結果の Promise を返す（await せずに次のブロックへ進める）。
  execute(
    block: ModelToolUseBlock,
    ctx: ToolExecuteContext,
  ): Promise<ToolCallResult> {
    const batch = this.batchFor(ctx);
    // run() 而非 enterWith()：工具链路（含 runSubagent）需要父 agent 的
    // requestSetId / businessInfo，同时不能污染父 scope。
    // （enterWith() ではなく run() を使う: ツールの処理経路（runSubagent を含む）は親エージェントの
    // requestSetId / businessInfo を必要とするが、親のスコープを汚してはならない）
    // 【補足】sessionIdContext などは AsyncLocalStorage（非同期処理をまたいで値を引き継ぐ、Java の ThreadLocal に
    // 相当する仕組み）。run(値, fn) の中で呼ばれた非同期処理だけがその値を参照できる。
    const execute = () => {
      const promise = ctx.executionDisabled
        ? Promise.reject(
            new Error(
              'Tool execution disabled in this fork (cache-alignment only)',
            ),
          )
        : this.runExecution(batch, block, ctx);
      // The loop settles this batch later; keep an earlier rejection from
      // surfacing as unhandled while the batch is in flight.
      // このバッチはループ側が後で決着させる。バッチの実行中に、早期の reject が「未処理の Promise 拒否」
      // （unhandled rejection。Node.js ではプロセス終了の原因になりうる）として表に出ないようにする。
      promise.catch(() => undefined);
      batch.blocks.push(block);
      batch.executions.push(promise);
      return promise;
    };
    const sessionId = ctx.sessionId ?? ctx.toolUseContext.sessionId;
    if (!sessionId) return execute();
    return sessionIdContext.run(sessionId, () =>
      requestSetIdContext.run(ctx.requestSetId ?? '', () =>
        ctx.businessInfo
          ? businessInfoContext.run(ctx.businessInfo, execute)
          : execute(),
      ),
    );
  }

  // 【補足】バッチ内の全実行の完了を待つ。待機中はサブエージェントのイベントを yield で中継し、
  // 完了したら summarizeToolExecutions() で集約した結果を返す（非同期ジェネレーターの戻り値）。
  async *waitForExecutions(
    batch: ToolExecutionBatch,
  ): AsyncGenerator<QueryEvent, ToolExecutionSummary> {
    const pending = this.batches.get(batch.responseId);
    let settled: ToolCallResult[];
    let failed = false;
    try {
      settled = yield* waitForExecutionWithSubagentEvents(
        batch.sessionId,
        [...(pending?.blocks ?? [])],
        Promise.all(pending?.executions ?? []),
        batch.signal,
        batch.includeSessionSnapshots ?? true,
      );
    } catch (error) {
      // Keep the batch when a call rejected: stopExecution settles it with the
      // real failure instead of an empty summary.
      // 呼び出しが reject した場合はバッチを残しておく。stopExecution が、空の要約ではなく
      // 実際の失敗内容でバッチを決着させられるようにするため。
      failed = true;
      throw error;
    } finally {
      if (!failed) this.releaseBatch(batch.responseId);
    }
    // Write directly to the process log: forwarding these markers through the
    // run logger could itself enter the synchronous path being diagnosed.
    // プロセスログに直接書き込む: これらのマーカーを run logger 経由で転送すると、
    // それ自体が診断対象の同期処理経路に入り込んでしまう可能性があるため。
    diagnosticLogger.text('info', 'diag.boundary', 'executions_settled', {
      response_id: batch.responseId,
      result_count: settled.length,
      monotonic_ms: performance.now(),
    });
    return summarizeToolExecutions(pending?.blocks ?? [], settled, batch);
  }

  /** Turn is terminating: settle the started calls without forwarding subagent events. （ターンが終了しつつある: サブエージェントのイベントは転送せずに、開始済みの呼び出しを決着させる） */
  // 【補足】batch.failure があればその失敗で全件をエラーにする。無ければ期限（TERMINAL_TOOL_SETTLEMENT_MS と
  // 指定期限の早い方）まで完了を待ち、間に合わなければ全件をキャンセル扱いのエラーにする。
  async stopExecution(
    batch: ToolExecutionBatch,
  ): Promise<ToolExecutionSummary> {
    const pending = this.batches.get(batch.responseId);
    this.releaseBatch(batch.responseId);
    const blocks = pending?.blocks ?? [];
    if (batch.failure) {
      return failedToolExecutions(
        blocks,
        batch.failure.error,
        batch.failure.cancelled,
        batch,
      );
    }
    const deadline = Math.min(
      Date.now() + TERMINAL_TOOL_SETTLEMENT_MS,
      batch.settlementDeadlineMs ?? Infinity,
    );
    const settled = await settleWithin(
      Promise.all(pending?.executions ?? []),
      deadline,
    );
    if (!settled) {
      return failedToolExecutions(
        blocks,
        new Error('Tool execution did not settle before the turn ended.'),
        true,
        batch,
      );
    }
    return summarizeToolExecutions(blocks, settled, batch);
  }

  dispose(): void {
    for (const responseId of [...this.batches.keys()]) {
      this.releaseBatch(responseId);
    }
  }

  private releaseBatch(responseId: string): void {
    const batch = this.batches.get(responseId);
    if (!batch) return;
    this.batches.delete(responseId);
    batch.unsubscribeMcpProgress();
  }

  // 【補足】responseId に対応するバッチを取得し、無ければ作る。作成時に以下を準備する:
  // 1. 状態管理（終端時に recordToolCallStats で統計を記録）、1 件実行ランナー、実行前ゲート。
  // 2. 中断シグナルの監視: 中断理由がモデルの拒否（REFUSAL_REASON）なら応答を退場済みにする。
  // 3. MCP の進捗イベント購読: 実行中の呼び出しの進捗（メッセージ・割合）を状態に反映する
  //    （値が変わらないときは更新しない＝無駄な UI 再描画を避ける）。
  private batchFor(ctx: ToolExecuteContext): ToolBatch {
    const existing = this.batches.get(ctx.responseId);
    if (existing) return existing;
    const agent = ctx.agentContext;
    const toolCallScopeId = resolveToolCallScopeId(agent);
    const subagent = ctx.agentType ?? agent.agentType;
    const state = new ToolCallStateManager(
      agent.toolCallSnapshots,
      toolCallScopeId,
      recordToolCallStats,
    );
    const singleCall = new LocalToolCallExecutor(agent, subagent);
    const gate = createToolPreExecutionGate({
      resolveTool: (name) => agent.toolRegistry.getTool(name),
      toolExecutor: singleCall,
      state,
      config: agent.config,
      context: agent,
      toolCallScopeId,
      parentCallId: agent.parentToolUseId ?? ctx.parentCallId,
      subagent,
    });
    const response: ResponseState = { retired: false, callIds: new Set() };
    ctx.signal.addEventListener(
      'abort',
      () => {
        response.retired = ctx.signal.reason === REFUSAL_REASON;
      },
      { once: true },
    );
    const handleMcpProgress = (payload: McpProgressPayload) => {
      if (payload.sessionId !== agent.config.getSessionId()) return;
      const { callId } = payload;
      const call = state.getToolCall(callId);
      if (!call || call.status !== CoreToolCallStatus.Executing) return;
      const validTotal =
        payload.total !== undefined &&
        Number.isFinite(payload.total) &&
        payload.total > 0
          ? payload.total
          : undefined;
      const progressPercent = validTotal
        ? Math.min(100, (payload.progress / validTotal) * 100)
        : undefined;
      const current = call as {
        progressMessage?: string;
        progressPercent?: number;
        progress?: number;
      };
      if (
        current.progressMessage === payload.message &&
        current.progressPercent === progressPercent &&
        current.progress === payload.progress
      ) {
        return;
      }
      state.updateStatus(callId, CoreToolCallStatus.Executing, {
        progressMessage: payload.message,
        progressPercent,
        progress: payload.progress,
        progressTotal: validTotal,
      });
    };
    coreEvents.on(CoreEvent.McpProgress, handleMcpProgress);
    const batch: ToolBatch = {
      agentContext: agent,
      unsubscribeMcpProgress: () =>
        coreEvents.off(CoreEvent.McpProgress, handleMcpProgress),
      config: agent.config,
      toolCallScopeId,
      parentCallId: agent.parentToolUseId ?? ctx.parentCallId,
      subagent,
      state,
      singleCall,
      gate,
      response,
      queue: [],
      running: 0,
      unsafeActive: false,
      maxConcurrency: ctx.maxConcurrency,
      sessionAllowedKeys: ctx.repeatedCallAllowedKeys,
      onCompletedToolCall: ctx.onCompletedToolCall ?? agent.onCompletedToolCall,
      blocks: [],
      executions: [],
    };
    this.batches.set(ctx.responseId, batch);
    return batch;
  }

  // 【補足】1 件の実行の前半: 正規化 → 退場/中断チェック → 繰り返しチェック → ツール解決 → スロット確保。
  // 実行できない場合は settled() で「未開始 / 不明」のエラー結果を作って返す（tool_result を必ず返すため）。
  // try/finally でスロット解放と子 AbortController の後始末を保証する。
  private async runExecution(
    batch: ToolBatch,
    rawBlock: ModelToolUseBlock,
    ctx: ToolExecuteContext,
  ): Promise<ToolCallResult> {
    const normalized = normalizeModelToolUseBlock(rawBlock);
    const probeRequest = this.toRequest(batch, normalized, ctx);
    const response = batch.response;
    response.callIds.add(probeRequest.callId);

    if (response.retired || ctx.signal.aborted) {
      response.callIds.delete(probeRequest.callId);
      return this.settled(batch, probeRequest, normalized, ctx, 'unknown');
    }

    const repeated = await this.getRepeatedCalls(batch, ctx).check(normalized, {
      signal: ctx.signal,
      toolUseContext: ctx.toolUseContext,
      stats: ctx.repeatedCallStats,
    });
    if (!repeated.allowed) {
      response.callIds.delete(probeRequest.callId);
      return this.settled(
        batch,
        probeRequest,
        normalized,
        ctx,
        'not_started',
        repeated.message,
        repeated.terminalReason,
        repeated.denial,
      );
    }

    const block = repeated.block;
    const request = this.toRequest(batch, block, ctx);
    const tool = batch.agentContext.toolRegistry.getTool(request.name);
    if (!tool) {
      response.callIds.delete(request.callId);
      return this.settled(
        batch,
        request,
        block,
        ctx,
        'not_started',
        `Tool "${request.name}" not found.${getToolSuggestion(
          request.name,
          batch.agentContext.toolRegistry.getAllToolNames(),
        )}`,
      );
    }

    batch.state.addActiveCall({
      status: CoreToolCallStatus.Validating,
      request,
      tool,
      invocation: undefined,
      startTime: Date.now(),
      toolCallScopeId: batch.toolCallScopeId,
      planModeActive: batch.config.isPlanMode(),
    });

    // 【補足】親の中断シグナルに連動する子 AbortController を作る（親が abort されると子も abort される）。
    const { controller, cleanup } = createChildAbortController(ctx.signal);
    let acquired = false;
    try {
      acquired = await this.acquireSlot(
        batch,
        isConcurrencySafe(tool, request.args),
        controller.signal,
      );
      if (controller.signal.aborted || response.retired) {
        return this.settled(batch, request, block, ctx, 'unknown');
      }
      return await this.runCall(
        batch,
        request,
        block,
        tool,
        ctx,
        controller.signal,
      );
    } finally {
      cleanup();
      if (acquired) this.releaseSlot(batch);
      response.callIds.delete(request.callId);
    }
  }

  // 【補足】1 件の実行の後半: invocation の構築 → 実行前ゲート → 実行 → 結果変換・通知。
  private async runCall(
    batch: ToolBatch,
    request: ToolCallRequestInfo,
    block: ModelToolUseBlock,
    tool: AnyDeclarativeTool,
    ctx: ToolExecuteContext,
    signal: AbortSignal,
  ): Promise<ToolCallResult> {
    const startedAt = Date.now();
    // 每次实际执行独立采集，Hook 改写与工具执行共享记录；不序列化到请求参数。
    // （実際の実行ごとに独立して計測し、フックによる書き換えとツール実行で同じ記録を共有する。リクエスト引数には
    // シリアライズしない）【補足】enumerable: false にしているので JSON.stringify や展開には現れない。
    const extensionExecutionRawRecord = {};
    const extensionStartedAtMonotonicMs = performance.now();
    Object.defineProperties(request, {
      extensionExecutionRawRecord: {
        value: extensionExecutionRawRecord,
        enumerable: false,
        configurable: true,
      },
      extensionStartedAtMonotonicMs: {
        value: extensionStartedAtMonotonicMs,
        enumerable: false,
        configurable: true,
      },
    });
    const toolUseContext = {
      ...this.toToolUseContext(ctx, signal),
      extensionExecutionRawRecord,
      extensionStartedAtMonotonicMs,
    };

    // 【補足】build() で引数のスキーマ検証などを行い、実行可能な invocation を作る。失敗したら未開始エラー。
    let invocation: ReturnType<AnyDeclarativeTool['build']>;
    try {
      invocation = tool.build(request.args, toolUseContext);
    } catch (error) {
      return this.settled(
        batch,
        request,
        block,
        ctx,
        'not_started',
        messageOf(error),
      );
    }

    let outcome: PreExecutionOutcome;
    try {
      outcome = await batch.gate(
        invocation,
        request,
        tool,
        signal,
        toolUseContext,
      );
    } catch (error) {
      return this.settled(
        batch,
        request,
        block,
        ctx,
        'not_started',
        messageOf(error),
      );
    }
    // 【補足】ゲートが許可しなかった場合: キャンセルなら settlement 'unknown'、拒否なら 'not_started'。
    // 権限拒否の情報（ToolPermissionDenial）も添えて、SDK 向けの通知に使えるようにする。
    if (outcome.status !== 'proceed') {
      return this.settled(
        batch,
        request,
        block,
        ctx,
        outcome.status === 'cancelled' ? 'unknown' : 'not_started',
        outcome.error.message,
        undefined,
        this.denialFromOutcome(tool.name, request, outcome),
      );
    }

    // 【補足】フックや確認ダイアログで引数が修正された場合は、修正後の引数で invocation を作り直す。
    const effectiveInvocation = outcome.modifiedArgs
      ? tool.build(outcome.modifiedArgs, toolUseContext)
      : invocation;
    batch.state.updateStatus(request.callId, CoreToolCallStatus.Executing);

    let result: ToolResult;
    let cancelled = false;
    try {
      const output = await runWithToolCallContext(
        {
          callId: request.callId,
          toolCallScopeId: batch.toolCallScopeId,
          parentCallId: batch.parentCallId,
          subagent: batch.subagent,
        },
        () => batch.singleCall.execute({
          call: {
            status: CoreToolCallStatus.Executing,
            request,
            tool,
            invocation: effectiveInvocation,
            startTime: startedAt,
          },
        resultConsumption: 'model',
        signal,
        queryLifecycle: ctx.toolUseContext.queryLifecycle,
        sessionId: ctx.toolUseContext.sessionId,
        parentRequestSetId: ctx.requestSetId,
        parentBusinessInfo: ctx.businessInfo,
        fileReadState:
          ctx.toolUseContext.fileReadState ?? batch.agentContext.fileReadState,
        skillPermissionOverlay: ctx.toolUseContext.skillPermissionOverlay,
        skillHookContext: toolUseContext.skillHookContext,
        pendingHookAttachments: ctx.toolUseContext.pendingHookAttachments,
        pendingHookOutputs: ctx.toolUseContext.pendingHookOutputs,
        customContext: ctx.toolUseContext.customContext,
        modelDisplayName: ctx.toolUseContext.modelDisplayName,
        modelKey: ctx.toolUseContext.modelKey,
        modelEntry: ctx.modelEntry,
        // Live output and the execution id are projected through the call
        // snapshot (subagent progress, streaming shell output, Ctrl+B
        // backgrounding); late updates after a terminal state or a retired
        // response are ignored by the state manager.
        // ライブ出力と実行 ID は、呼び出しのスナップショットを通じて反映される（サブエージェントの進捗、
        // シェル出力のストリーミング、Ctrl+B によるバックグラウンド化）。終端状態の後や、
        // 退場済み応答に対する遅れた更新は、状態管理側で無視される。
        outputUpdateHandler: (callId, output) => {
          if (!batch.response.retired) {
            batch.state.updateStatus(callId, CoreToolCallStatus.Executing, {
              liveOutput: output,
            });
          }
          ctx.updateOutput?.(output);
        },
        onUpdateToolCall: (updated) => {
          if (
            !batch.response.retired &&
            updated.status === CoreToolCallStatus.Executing &&
            'pid' in updated &&
            updated.pid
          ) {
            batch.state.updateStatus(
              request.callId,
              CoreToolCallStatus.Executing,
              { pid: updated.pid },
            );
          }
        },
        callId: request.callId,
        toolCallScopeId: batch.toolCallScopeId,
        }),
      );
      result = output.result;
      cancelled = signal.aborted;
    } catch (error) {
      cancelled = signal.aborted;
      result = cancelled
        ? createFailureResult(
            'Operation cancelled',
            ToolErrorType.EXECUTION_FAILED,
          )
        : createFailureResult(
            messageOf(error),
            ToolErrorType.UNHANDLED_EXCEPTION,
          );
    }

    // 【補足】ここから結果処理: STE 形式の結果 → CompletedToolCall（UI・統計用）→ tool_result（モデル用）。
    // 中断されていれば結果は「不明（unknown）」扱い（ツールが途中まで副作用を起こした可能性があるため）。
    const steResult: ToolExecutionResult = {
      request,
      tool,
      invocation: effectiveInvocation,
      result,
      error: result.error ? new Error(result.error.message) : undefined,
      cancelled,
      durationMs: Date.now() - startedAt,
      settlement: cancelled ? 'unknown' : 'completed',
    };
    const completed = convertToolResultToCompletedToolCall(
      steResult,
      batch.toolCallScopeId,
      ctx.modelEntry,
    );
    diagnosticLogger.text(
      'info',
      'diag.boundary',
      'result_ready',
      { response_id: ctx.responseId, monotonic_ms: performance.now() },
      { tool_call_id: request.callId },
    );
    this.publishTerminal(
      batch,
      request.callId,
      completed.status,
      completed.response,
    );
    this.notifyCompleted(batch, completed);
    diagnosticLogger.text(
      'info',
      'diag.boundary',
      'terminal_callbacks_returned',
      { response_id: ctx.responseId, monotonic_ms: performance.now() },
      { tool_call_id: request.callId },
    );
    if (completed.response.repeatNeutral === true) {
      this.getRepeatedCalls(batch, ctx).neutralize(block);
    }
    let resultBlock = completedToolCallToResult(completed);
    if (cancelled && ctx.signal.reason === REFUSAL_REASON) {
      // A refusal-retired call keeps an unknown outcome; do not report it as a
      // user cancellation.
      // モデルの拒否（refusal）で打ち切られた呼び出しは結果が不明のままとする。ユーザーによるキャンセルとして報告しない。
      resultBlock = {
        type: 'tool_result',
        tool_use_id: block.id,
        content: REFUSAL_UNKNOWN_TOOL_MODEL_CONTENT,
        is_error: true,
        toolUseResult: REFUSAL_UNKNOWN_TOOL_DISPLAY,
      };
    }
    const stop = this.takeHookStop(toolUseContext);

    return {
      block: resultBlock,
      supplementaryMessages: await this.buildSupplementaryMessages(result, ctx),
      historyMessage: await this.buildHistoryMessage(resultBlock, ctx),
      control: {
        settlement: steResult.settlement ?? 'unknown',
        ...(result.endsTurn ? { stopRequested: true } : {}),
        ...(stop ? { attachments: [stop] } : {}),
        ...(result.contextModifier
          ? { contextModifier: result.contextModifier }
          : {}),
      },
    };
  }

  private getRepeatedCalls(
    batch: ToolBatch,
    ctx: ToolExecuteContext,
  ): RepeatedToolCallController {
    const sessionAllowedKeys =
      ctx.repeatedCallAllowedKeys ?? batch.sessionAllowedKeys;
    // The doom-loop streak outlives one response, so it belongs to the agent
    // context; the executor only borrows it.
    // ドゥームループの連続記録は 1 回の応答より長く生きるので、エージェントコンテキストが所有する。
    // 実行器はそれを借りるだけ。
    // 【補足】`??=` は「左辺が null/undefined のときだけ代入する」演算子（遅延初期化）。
    const guard = (batch.agentContext.doomLoopGuard ??= new DoomLoopGuard({
      sessionAllowedKeys,
    }));
    batch.repeatedCalls ??= new RepeatedToolCallController({
      config: batch.config,
      guard,
      sessionAllowedKeys,
    });
    return batch.repeatedCalls;
  }

  // 【補足】会話履歴に保存する tool_result メッセージを作る。画像を含む場合はサイズ調整などの前処理を行う
  // （中断されていれば前処理の失敗は無視する）。
  private async buildHistoryMessage(
    block: ToolResultBlock,
    ctx: ToolExecuteContext,
  ): Promise<ReturnType<typeof createToolResultMessage>> {
    let content = block.content;
    if (Array.isArray(content) && ctx.imagePreparation) {
      try {
        content = await prepareImageBlocks(content, {
          ...ctx.imagePreparation,
          signal: ctx.signal,
        });
      } catch (error) {
        if (!ctx.signal.aborted) throw error;
      }
    }
    return createToolResultMessage(
      [{ ...block, content }],
      ctx.assistantMessageUuid ?? randomUUID(),
      { promptId: ctx.promptId },
    );
  }

  // 【補足】モデルの tool_use ブロックを、内部のリクエスト形式（ToolCallRequestInfo）に変換する。
  // ツール名は別名から元の名前に戻し、MCP ツールなら MCP サーバー情報も付ける。
  private toRequest(
    batch: ToolBatch,
    block: ModelToolUseBlock,
    ctx: ToolExecuteContext,
  ): ToolCallRequestInfo {
    const toolUseContext = ctx.toolUseContext;
    const mcpInfo = toolUseContext.mcpToolIdentities?.get(block.id);
    const request: ToolCallRequestInfo = {
      callId: block.id,
      name: getOriginalToolName(block.name),
      args: block.input,
      ...(mcpInfo ? { mcpInfo: { ...mcpInfo } } : {}),
      prompt_id: ctx.promptId,
      toolCallScopeId: batch.toolCallScopeId,
      parentCallId: batch.parentCallId,
      requestId: toolUseContext.requestId,
      isWorkflowAgent: toolUseContext.isWorkflowAgent,
    };
    if (toolUseContext.messageId !== undefined) {
      request.message_id = toolUseContext.messageId;
    }
    return request;
  }

  private toToolUseContext(
    ctx: ToolExecuteContext,
    signal: AbortSignal,
  ): ToolUseContext {
    return {
      ...ctx.toolUseContext,
      signal,
      updateOutput: ctx.updateOutput,
      modelEntry: ctx.modelEntry,
    };
  }

  // 【補足】フックが積んだ「続行停止」アタッチメントがあれば取り出す（キューから取り除く）。
  // 結果に添付され、tool-execution-summary.ts がターン停止の判断に使う。
  private takeHookStop(toolUseContext: ToolUseContext) {
    const attachments = toolUseContext.pendingHookAttachments;
    if (!attachments) return undefined;
    const index = attachments.findIndex(
      (attachment) => attachment.type === 'hook_stopped_continuation',
    );
    if (index < 0) return undefined;
    return attachments.splice(index, 1)[0];
  }

  // 【補足】ツールが結果とは別に会話へ追加したいメッセージ（newMessages。例: スキルの本文）を
  // isMeta（UI には出さない内部メッセージ）付きの user メッセージに変換する。
  private async buildSupplementaryMessages(
    result: ToolResult,
    ctx: ToolExecuteContext,
  ): Promise<Array<ReturnType<typeof createUserMessage>>> {
    const messages: Array<ReturnType<typeof createUserMessage>> = [];
    for (const message of result.newMessages ?? []) {
      let content = partListUnionToContent(message.content);
      if (Array.isArray(content) && ctx.imagePreparation) {
        try {
          content = await prepareImageBlocks(content, {
            ...ctx.imagePreparation,
            signal: ctx.signal,
          });
        } catch (error) {
          if (!ctx.signal.aborted) throw error;
        }
      }
      messages.push(
        createUserMessage(
          typeof content === 'string'
            ? content
            : content.map(toolResultPartToTranscriptBlock),
          { isMeta: true },
        ),
      );
    }
    return messages;
  }

  // 【補足】同時実行スロットの確保（読み書きロックに似た制御）:
  // - 並行安全（safe）で、非安全なツールが実行中でなく、上限未満なら即座に確保。
  // - それ以外は待ち行列に入り、drainQueue() で順番が来るか、中断されるまで待つ。
  // 戻り値は「スロットを確保できたか」。中断で待機が解けた場合は false。
  private async acquireSlot(
    batch: ToolBatch,
    safe: boolean,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (signal.aborted) return false;
    if (
      safe &&
      !batch.unsafeActive &&
      batch.running < this.maxConcurrency(batch)
    ) {
      batch.running++;
      return true;
    }
    await new Promise<void>((resolve) => {
      const waiter: Waiter = { safe, signal, resolve };
      batch.queue.push(waiter);
      signal.addEventListener(
        'abort',
        () => {
          const index = batch.queue.indexOf(waiter);
          if (index >= 0) batch.queue.splice(index, 1);
          resolve();
        },
        { once: true },
      );
      this.drainQueue(batch);
    });
    return !signal.aborted;
  }

  private releaseSlot(batch: ToolBatch): void {
    batch.running = Math.max(0, batch.running - 1);
    if (batch.running === 0) batch.unsafeActive = false;
    this.drainQueue(batch);
  }

  // 【補足】待ち行列を先頭から処理する（FIFO。先頭が進めなければそこで止まり、追い越しはしない）:
  // - 中断済みの待機者は取り除いて解放する。
  // - safe な待機者は、非安全なツールが実行中でなければ開始。
  // - 非安全な待機者は、実行中が 0 件のときだけ単独で開始し、unsafeActive を立てる。
  // 例: [Read, Read, Edit, Read] → Read 2 件が並列 → 両方終わってから Edit 単独 → その後 Read。
  // 【補足】drainQueue は safe な待機者を開始するときに maxConcurrency の上限を確認しない
  // （上限を見るのは acquireSlot の即時確保経路だけ）。
  private drainQueue(batch: ToolBatch): void {
    while (batch.queue.length > 0) {
      const next = batch.queue[0];
      if (next.signal.aborted) {
        batch.queue.shift();
        next.resolve();
        continue;
      }
      if (next.safe && !batch.unsafeActive) {
        batch.queue.shift();
        batch.running++;
        next.resolve();
        continue;
      }
      if (!next.safe && batch.running === 0) {
        batch.queue.shift();
        batch.unsafeActive = true;
        batch.running++;
        next.resolve();
        continue;
      }
      return;
    }
  }

  private maxConcurrency(batch: ToolBatch): number {
    return batch.maxConcurrency ?? Infinity;
  }

  // 【補足】実行しなかった（できなかった）呼び出しのエラー結果を作る共通処理。
  // - モデルの拒否で打ち切られた場合: 「結果不明」の定型文。
  // - ユーザーが確認ダイアログで拒否した場合: 拒否メッセージ（ユーザーのフィードバック付き）。
  // - それ以外: "Error: ..."。
  // UI 用の状態にも Error として登録・確定し、ToolCallResult（tool_result・履歴メッセージ・制御情報）を返す。
  private settled(
    batch: ToolBatch,
    request: ToolCallRequestInfo,
    block: ModelToolUseBlock,
    ctx: ToolExecuteContext,
    settlement: ToolExecutionResult['settlement'],
    message?: string,
    terminalReason?: string,
    permissionDenial?: ToolPermissionDenial,
  ): ToolCallResult {
    const refused = ctx.signal.reason === REFUSAL_REASON;
    const userRejected = permissionDenial?.tool_denial_kind === 'user-rejected';
    const content = refused
      ? REFUSAL_UNKNOWN_TOOL_MODEL_CONTENT
      : userRejected
        ? formatUserRejection(permissionDenial.decision_reason)
        : `Error: ${message ?? 'Operation cancelled'}`;
    const resultBlock: ToolResultBlock = {
      type: 'tool_result',
      tool_use_id: block.id,
      content,
      is_error: true,
      ...(permissionDenial?.tool_denial_kind
        ? { toolDenialKind: permissionDenial.tool_denial_kind }
        : {}),
      ...(userRejected && permissionDenial?.decision_reason
        ? { userFeedback: permissionDenial.decision_reason }
        : {}),
      ...(refused
        ? { toolUseResult: REFUSAL_UNKNOWN_TOOL_DISPLAY }
        : { toolUseResult: attachIsHardFailure(undefined, false) }),
    };
    batch.state.addActiveCall({
      status: CoreToolCallStatus.Error,
      request,
      response: {
        callId: request.callId,
        error: new Error(message ?? 'Operation cancelled'),
        responseParts: [],
        resultDisplay: content,
        errorType: ToolErrorType.TOOL_NOT_REGISTERED,
        contentLength: content.length,
      },
      durationMs: 0,
      toolCallScopeId: batch.toolCallScopeId,
    });
    batch.state.finalizeCall(request.callId);
    return {
      block: resultBlock,
      supplementaryMessages: [],
      historyMessage: createToolResultMessage(
        [resultBlock],
        ctx.assistantMessageUuid ?? randomUUID(),
        { promptId: ctx.promptId },
      ),
      control: {
        settlement: settlement ?? 'unknown',
        terminalReason,
        permissionDenial,
      },
    };
  }

  // 【補足】ゲートの拒否結果から、SDK 向けの ToolPermissionDenial を作る。
  // 中断・キャンセルは「拒否」ではないので tool_denial_kind を付けない。
  private denialFromOutcome(
    toolName: string,
    request: ToolCallRequestInfo,
    outcome: {
      error: Error;
      toolDenialKind?: string;
      decisionReasonType?: string;
      decisionReason?: string;
    },
  ): ToolPermissionDenial {
    return {
      tool_name: toolName,
      tool_use_id: request.callId,
      tool_input: request.args ?? {},
      message: outcome.error.message,
      ...(outcome.toolDenialKind &&
      outcome.toolDenialKind !== 'interrupted' &&
      outcome.toolDenialKind !== 'cancelled'
        ? {
            tool_denial_kind:
              outcome.toolDenialKind as ToolPermissionDenial['tool_denial_kind'],
          }
        : {}),
      ...(outcome.decisionReasonType
        ? {
            decision_reason_type:
              outcome.decisionReasonType as ToolPermissionDenial['decision_reason_type'],
          }
        : {}),
      ...(outcome.decisionReason
        ? { decision_reason: outcome.decisionReason }
        : {}),
    };
  }

  // 【補足】完了通知のコールバックを呼ぶ。購読側の例外はログに留め、実行結果には影響させない。
  private notifyCompleted(batch: ToolBatch, call: CompletedToolCall): void {
    try {
      batch.onCompletedToolCall?.(call);
    } catch (error) {
      runLogger.warn(
        '[ToolExecutor] onCompletedToolCall observer failed:',
        error,
      );
    }
  }

  // 【補足】UI 向け状態を終端状態（成功・失敗・キャンセル）に更新して確定させる。
  private publishTerminal(
    batch: ToolBatch,
    callId: string,
    status: CompletedToolCall['status'],
    response: ToolCallResponseInfo,
  ): void {
    try {
      switch (status) {
        case CoreToolCallStatus.Success:
          batch.state.updateStatus(
            callId,
            CoreToolCallStatus.Success,
            response,
          );
          break;
        case CoreToolCallStatus.Error:
          batch.state.updateStatus(callId, CoreToolCallStatus.Error, response);
          break;
        case CoreToolCallStatus.Cancelled:
          batch.state.updateStatus(
            callId,
            CoreToolCallStatus.Cancelled,
            response,
          );
          break;
        default:
          break;
      }
      batch.state.finalizeCall(callId);
    } catch (error) {
      runLogger.warn('[ToolExecutor] terminal status publish failed', error);
    }
  }
}

// 【補足】promise と「期限までのタイマー」を Promise.race で競わせ、期限内に完了すれば結果、
// 間に合わなければ undefined を返す。finally でタイマーを必ず解除する（残るとプロセス終了を妨げるため）。
async function settleWithin<T>(
  promise: Promise<T>,
  deadline: number,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(
      resolve,
      Math.max(0, deadline - Date.now()),
    ) as unknown as ReturnType<typeof setTimeout>;
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Feeds a finished tool call into the local session stats shown by the UI.
 * Terminal-call observer for ToolCallStateManager; never reports off-machine.
 *
 * 日本語
 * 完了したツール呼び出しを、UI に表示されるローカルのセッション統計に記録する。
 * ToolCallStateManager の終端呼び出しオブザーバーとして使われ、マシン外には一切送信しない。
 */
export function recordToolCallStats(call: CompletedToolCall): void {
  const success = call.status === CoreToolCallStatus.Success;
  // Same naming and line-count rules as the old reporter: MCP calls are keyed
  // by the discovered tool name, every other call by the requested name, and
  // diff stats only count for successful calls.
  // 以前のレポーターと同じ命名・行数ルール: MCP 呼び出しは発見されたツール名で、その他は要求された名前で
  // 集計し、差分の統計は成功した呼び出しだけを数える。
  const diffStat = success ? call.response.diffStat : undefined;
  sessionStatsService.recordToolCall({
    name:
      call.tool instanceof DiscoveredMCPTool
        ? call.tool.name
        : call.request.name,
    success,
    durationMs: call.durationMs ?? 0,
    decision: toToolCallDecision(call.outcome),
    linesAdded: diffStat?.model_added_lines,
    linesRemoved: diffStat?.model_removed_lines,
  });
}

// 【補足】ユーザーの確認結果を統計用の分類に変換する（今回のみ許可 → ACCEPT、セッション/永続許可 → AUTO_ACCEPT 等）。
function toToolCallDecision(
  outcome: ToolConfirmationOutcome | undefined,
): ToolCallDecision | undefined {
  if (!outcome) return undefined;
  switch (outcome) {
    case ToolConfirmationOutcome.ProceedOnce:
      return ToolCallDecision.ACCEPT;
    case ToolConfirmationOutcome.ProceedSession:
    case ToolConfirmationOutcome.ProceedPersist:
      return ToolCallDecision.AUTO_ACCEPT;
    case ToolConfirmationOutcome.ModifyWithEditor:
      return ToolCallDecision.MODIFY;
    default:
      return ToolCallDecision.REJECT;
  }
}

// 【補足】このツール呼び出しを他と並行実行してよいかを判定する。
// 引数がスキーマ検証に失敗する（validate がエラー文字列を返す）場合や、判定中に例外が出た場合は安全側に倒して false。
// structuredClone でコピーしてから渡すのは、ツールの判定処理が元の引数を書き換えないようにするため。
function isConcurrencySafe(
  tool: AnyDeclarativeTool,
  args: ToolCallRequestInfo['args'],
): boolean {
  try {
    const parsed = structuredClone(args);
    if (SchemaValidator.validate(tool.schema.parametersJsonSchema, parsed)) {
      return false;
    }
    return Boolean(tool.isConcurrencySafe(parsed as never));
  } catch {
    return false;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createFailureResult(message: string, type: ToolErrorType): ToolResult {
  return {
    llmContent: message,
    returnDisplay: message,
    error: { type, message },
  };
}
