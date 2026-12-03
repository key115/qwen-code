/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: クエリ用イベントバス（QueryEventBus）上で「ツール実行」を担当するハンドラー。
// - LLM がストリーミング中にツール呼び出しブロックを出すたび（'llm.tool_use'）、ToolExecutor に実行を依頼する。
// - LLM の応答が確定したら（'llm.settled'）、そのラウンドで投げた全ツールの結果を待ち、
//   'tool.settled' イベントを発行して Conversation 側に「次のターンへ進んでよい」と知らせる。
// - キャンセル（'tool.cancel' / 'query.cancelled'）や LLM 側の失敗（'handler.failed'）が来たら、
//   実行中のツールを打ち切って結果を回収する（stopExecution）。
// 登録元: packages/harness/core/src/event-bus/runtime.ts で new ToolHandler(bus, store).register() される。
// 実行順序・権限確認・繰り返し検出などのロジックは ToolExecutor（tool-executor/tool-executor.ts）側にあり、
// このクラスは「イベントとツール実行の橋渡し」と「ラウンド状態（round.tools / round.toolSummary）の更新」だけを行う。

import {
  REFUSAL_REASON,
  type ToolExecutionBatch,
  type ToolExecutor,
} from '../../tool-executor/tool-executor.js';
import {
  completeToolExecutions,
  type ToolExecutionSummary,
} from '../../tool-executor/streaming/tool-execution-summary.js';
import { isCancellationError } from '../../utils/errors.js';
import { runLogger } from '../../utils/runLogger.js';
import type { QueryEventBus } from '../bus.js';
import type { AnyBusEvent, BusEvent, ToolCancelReason } from '../events.js';
import {
  emitOutput,
  publishFor,
  createEventLoopYieldBudget,
} from '../handler-support.js';
import type { EventHandler } from '../event-handler.js';
import type { AnyHandleResult } from '../results.js';
import {
  currentRound,
  type QueryRound,
  type QueryState,
  type QueryStateStore,
  type ToolRound,
} from '../state.js';

// 【補足】ツールキャンセル理由（ToolCancelReason）ごとに、AbortController.abort() に渡す理由文字列を対応付ける表。
// Record<K, V> は Java の Map<K, V> に近いが、K のユニオン型の全キーが必須になるため、
// 理由が増えたのに表を更新し忘れるとコンパイルエラーで気付ける。
const RESPONSE_ABORT_REASONS: Record<ToolCancelReason, string> = {
  refusal: REFUSAL_REASON,
  terminal_interruption: 'Model stream interrupted',
  request_failed: 'Turn cancelled during model streaming',
};

// 【補足】waitOrStop() 内の Promise.race で「キャンセルが先に来た」ことを判別するための目印。
// Symbol は他のどの値とも一致しない一意な値なので、ツールの結果と取り違えない。
const CANCELLED = Symbol('cancelled');

// 【補足】このハンドラーは処理結果を同期的に返さない（作業は非同期で開始するだけ）ため、常にこの空結果を返す。
const NO_RESULT: AnyHandleResult = { source: 'tool', result: undefined };

/**
 * Executes dispatched tool calls and settles each response's batch. Writes
 * only round.tools and round.toolSummary; ordering, permissions and
 * repetition stay in the executor.
 *
 * 日本語
 * ディスパッチ（振り分け）されたツール呼び出しを実行し、各応答（response）ごとのバッチを確定（settle）させる。
 * 書き込むのは round.tools と round.toolSummary だけで、実行順序・権限・繰り返し検出は executor の責務のまま。
 */
export class ToolHandler implements EventHandler {
  constructor(
    private readonly bus: QueryEventBus,
    private readonly store: QueryStateStore,
  ) {}

  // 【補足】購読するイベント種別を登録し、購読解除用の関数を返す（runtime.ts が終了時に呼ぶ）。
  register(): () => void {
    return this.bus.subscribe(
      'tool',
      [
        'llm.tool_use',
        'llm.settled',
        'tool.cancel',
        'query.cancelled',
        'handler.failed',
      ],
      (event) => this.handle(event),
    );
  }

  /** This round's tool state, created on first use. （このラウンドのツール状態。初回利用時に作成する） */
  private toolsFor(state: QueryState, round: QueryRound): ToolRound {
    if (round.tools) return round.tools;
    // 【補足】外から resolve できる Promise を作る定番パターン。
    // `!`（definite assignment assertion）は「Promise コンストラクタ内で必ず代入される」とコンパイラに伝える記法。
    // cancellation は waitOrStop() の Promise.race で「キャンセルされたら待機を打ち切る」ために使われる。
    let resolveCancellation!: () => void;
    const cancellation = new Promise<void>((resolve) => {
      resolveCancellation = resolve;
    });
    const tools: ToolRound = {
      responseController: new AbortController(),
      dispatched: [],
      cancelled: false,
      cancellation,
      resolveCancellation,
      settling: false,
    };
    round.tools = tools;
    // 【補足】作成時点ですでにクエリ全体が中断済みなら、このラウンドも即キャンセル扱いにする
    // （'query.cancelled' を受け取った後にツール状態が作られたケースの取りこぼし防止）。
    const querySignal = state.control.abort.signal;
    if (querySignal.aborted) this.cancelRound(tools, querySignal.reason);
    return tools;
  }

  // 【補足】ラウンドのキャンセル処理: 応答用 AbortController を中断して実行中ツールへ中断を伝え、
  // cancelled フラグを立て、cancellation Promise を解決して待機中の waitOrStop() を起こす。
  private cancelRound(round: ToolRound, reason: unknown): void {
    if (!round.responseController.signal.aborted) {
      round.responseController.abort(reason);
    }
    round.cancelled = true;
    round.resolveCancellation();
  }

  // Callbacks only start work, so cancellation never waits behind a tool.
  // コールバックは処理を「開始」するだけで完了を待たない。そのためキャンセルイベントがツール実行の後ろで待たされることはない。
  // 【補足】イベント種別ごとの振り分け:
  //   - query.cancelled: クエリ全体のキャンセル → 現在ラウンドのツールを中断
  //   - tool.cancel: 指定ラウンドのツールだけ中断（拒否・ストリーム中断・リクエスト失敗）
  //   - llm.tool_use: ツール呼び出しブロック 1 件を受け取ったので実行開始
  //   - llm.settled: LLM 応答が確定したので全ツールの完了待ち（settlement）を開始
  //   - handler.failed: LLM ハンドラーが失敗した場合、投げっぱなしのツールを解放
  handle(event: AnyBusEvent): AnyHandleResult {
    const state = this.store.get(event.queryId);
    if (!state) return NO_RESULT;
    switch (event.type) {
      case 'query.cancelled': {
        const tools = state.round?.tools;
        if (tools) this.cancelRound(tools, state.control.abort.signal.reason);
        return NO_RESULT;
      }
      case 'tool.cancel': {
        const tools = currentRound(state, event.roundId)?.tools;
        if (tools) this.cancelRound(tools, RESPONSE_ABORT_REASONS[event.data.reason]);
        return NO_RESULT;
      }
      case 'llm.tool_use':
        this.execute(state, event);
        return NO_RESULT;
      case 'llm.settled':
        this.startSettlement(state, event);
        return NO_RESULT;
      case 'handler.failed':
        if (event.data.source === 'llm') this.releaseAfterLlmFailure(state);
        return NO_RESULT;
      default:
        return NO_RESULT;
    }
  }

  private executor(state: QueryState): ToolExecutor | undefined {
    return state.input.params.toolExecutor;
  }

  private execute(state: QueryState, event: BusEvent<'llm.tool_use'>): void {
    const round = currentRound(state, event.roundId);
    const toolExecutor = this.executor(state);
    const dispatch = round?.dispatch;
    if (!round || !toolExecutor || !dispatch) return;
    const tools = this.toolsFor(state, round);
    const { block, responseId, assistantMessageUuid } = event.data;
    const { input } = state;
    const options = input.params;
    const lifecycle = state.lifecycle!;
    tools.responseSignal ??= AbortSignal.any([
      dispatch.toolUseContext.signal,
      tools.responseController.signal,
    ]);
    tools.pendingToolResponseId = responseId;
    tools.dispatched.push(block);
    input.runInContext(() => {
      void toolExecutor.execute(block, {
        agentContext: input.toolAgentContext,
        agentType: options.isSubagent ? options.agentType : undefined,
        onCompletedToolCall: input.toolAgentContext.onCompletedToolCall,
        toolUseContext: dispatch.toolUseContext,
        signal: tools.responseSignal!,
        responseId,
        promptId: options.promptId,
        sessionId: input.sessionId,
        requestSetId: lifecycle.requestSetId,
        businessInfo: lifecycle.businessInfo,
        assistantMessageUuid,
        modelEntry: dispatch.modelEntry,
        repeatedCallStats: input.taskRunStats,
        repeatedCallAllowedKeys: options.repeatedToolCallAllowedKeys,
        executionDisabled: options.executionDisabled,
        imagePreparation: { config: input.config, modelKey: dispatch.modelKey },
      });
    });
  }

  private baseBatch(
    state: QueryState,
    round: QueryRound,
    tools: ToolRound,
    terminalInterruption: boolean,
  ): Omit<ToolExecutionBatch, 'signal'> {
    const options = state.input.params;
    return {
      responseId:
        tools.pendingToolResponseId ?? round.dispatch?.modelRequestId ?? '',
      sessionId: state.input.sessionId,
      promptId: options.promptId,
      terminalInterruption,
      includeSessionSnapshots: !options.isSubagent,
      settlementDeadlineMs: options.toolSettlementDeadlineMs,
    };
  }

  private startSettlement(
    state: QueryState,
    event: BusEvent<'llm.settled'>,
  ): void {
    const round = currentRound(state, event.roundId);
    const toolExecutor = this.executor(state);
    const result = round?.modelResult;
    if (!round || !toolExecutor || !result) return;
    const tools = this.toolsFor(state, round);
    // Rounds without calls get no tool.settled; Conversation does not wait.
    if (tools.dispatched.length === 0 && result.toolUseBlocks.length === 0) {
      return;
    }
    tools.settling = true;
    state.input.runInContext(() => {
      void this.settle(state, round, tools, toolExecutor, event)
        .then((summary) => {
          if (this.store.get(state.input.queryId) !== state) return;
          if (state.round !== round || round.toolSummary) return;
          round.toolSummary = summary;
          publishFor(
            this.bus,
            state,
            'tool.settled',
            {
              toolUseIds: summary.toolResults.map((r) => r.tool_use_id),
              permissionDenialCount: summary.permissionDenials.length,
              ...(summary.terminalReason
                ? { terminalReason: summary.terminalReason }
                : {}),
              hasUnknownOutcomes: summary.hasUnknownOutcomes,
              stopRequested: summary.results.some(
                (r) => r.control.stopRequested === true,
              ),
              bounded: tools.cancelled,
            },
            round.roundId,
          );
        })
        .catch((error: unknown) => {
          this.bus.reportFailure('tool', event, error);
        });
    });
  }

  private async settle(
    state: QueryState,
    round: QueryRound,
    tools: ToolRound,
    toolExecutor: ToolExecutor,
    event: BusEvent<'llm.settled'>,
  ): Promise<ToolExecutionSummary> {
    const result = round.modelResult!;
    const { assistantMessageUuid, terminalInterruption } = event.data;
    const base = this.baseBatch(state, round, tools, terminalInterruption);
    // Bounded settlement after cancellation; started calls keep their results.
    const stopBatch = (): ToolExecutionBatch => ({
      ...base,
      signal: state.control.abort.signal,
      assistantMessageUuid,
      interrupted: true,
    });

    let summary: ToolExecutionSummary;
    let completionBatch: ToolExecutionBatch;
    if (tools.cancelled || result.outcome === 'failed') {
      completionBatch = stopBatch();
      summary = await toolExecutor.stopExecution(completionBatch);
    } else {
      const waitBatch: ToolExecutionBatch = {
        ...base,
        signal: round.dispatch!.toolUseContext.signal,
        assistantMessageUuid,
        interrupted: result.outcome === 'interrupted',
      };
      completionBatch = waitBatch;
      runLogger.log(
        `[AgentLoop] Awaiting execution results for ${result.toolUseBlocks.length} tool(s)`,
      );
      try {
        summary = await this.waitOrStop(
          state,
          tools,
          toolExecutor,
          waitBatch,
          stopBatch,
        );
      } catch (toolErr) {
        runLogger.error('[AgentLoop] Tool execution failed:', toolErr);
        summary = await toolExecutor.stopExecution({
          ...waitBatch,
          failure: {
            error: toolErr,
            cancelled: isCancellationError(toolErr, waitBatch.signal),
          },
        });
      }
    }
    return completeToolExecutions(
      result.toolUseBlocks,
      summary,
      completionBatch,
    );
  }

  /** Forwards subagent events while waiting; a cancellation switches to stop. */
  private async waitOrStop(
    state: QueryState,
    tools: ToolRound,
    toolExecutor: ToolExecutor,
    waitBatch: ToolExecutionBatch,
    stopBatch: () => ToolExecutionBatch,
  ): Promise<ToolExecutionSummary> {
    const wait = toolExecutor.waitForExecutions(waitBatch);
    const yieldIfNeeded = createEventLoopYieldBudget();
    for (;;) {
      const next = wait.next();
      next.catch(() => undefined);
      const item = await Promise.race([
        next,
        tools.cancellation.then(() => CANCELLED),
      ]);
      if (typeof item === 'symbol') {
        // Stop first: both share the batch, and stop owns its release.
        const stopped = await toolExecutor.stopExecution(stopBatch());
        void wait.return(undefined as never).catch(() => undefined);
        return stopped;
      }
      if (item.done) return item.value;
      emitOutput(this.bus, state, item.value);
      const pause = yieldIfNeeded();
      if (pause) await pause;
    }
  }

  private releaseAfterLlmFailure(state: QueryState) {
    const round = state.round;
    const tools = round?.tools;
    const toolExecutor = this.executor(state);
    if (
      !round ||
      !tools ||
      !toolExecutor ||
      tools.settling ||
      tools.dispatched.length === 0
    ) {
      return;
    }
    tools.settling = true;
    this.cancelRound(tools, RESPONSE_ABORT_REASONS.request_failed);
    void toolExecutor
      .stopExecution({
        ...this.baseBatch(state, round, tools, false),
        signal: state.control.abort.signal,
        interrupted: true,
      })
      .catch((error: unknown) => {
        runLogger.debug('[AgentLoop] Failed to release tool batch:', error);
      });
  }
}
