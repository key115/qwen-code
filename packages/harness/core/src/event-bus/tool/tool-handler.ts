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

  // 【補足】ツール呼び出し 1 件を ToolExecutor に渡して実行を開始する（完了は待たない＝fire-and-forget）。
  // 結果は後で startSettlement() → settle() → waitForExecutions() でまとめて回収する。
  private execute(state: QueryState, event: BusEvent<'llm.tool_use'>): void {
    const round = currentRound(state, event.roundId);
    const toolExecutor = this.executor(state);
    const dispatch = round?.dispatch;
    // 【補足】古いラウンドのイベント、ToolExecutor 未設定、LLM ディスパッチ情報なしの場合は何もしない。
    if (!round || !toolExecutor || !dispatch) return;
    const tools = this.toolsFor(state, round);
    const { block, responseId, assistantMessageUuid } = event.data;
    const { input } = state;
    const options = input.params;
    const lifecycle = state.lifecycle!;
    // 【補足】AbortSignal.any() は「どちらかが中断されたら中断される」合成シグナルを作る。
    // ターン全体の中断（toolUseContext.signal）と、この応答だけの中断（responseController）の両方をツールへ伝える。
    // `??=` は「未設定（null/undefined）のときだけ代入」なので、同じ応答の 2 件目以降は同じシグナルを共有する。
    tools.responseSignal ??= AbortSignal.any([
      dispatch.toolUseContext.signal,
      tools.responseController.signal,
    ]);
    tools.pendingToolResponseId = responseId;
    tools.dispatched.push(block);
    // 【補足】runInContext は呼び出し元の非同期コンテキスト（AsyncLocalStorage 等）を引き継いで実行するためのラッパー【推測】。
    // `void` は「返り値の Promise をあえて待たない」ことを明示し、lint の floating-promise 警告を抑える書き方。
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

  // 【補足】ToolExecutor に渡すバッチ情報のうち、signal 以外の共通部分を組み立てる。
  // Omit<T, 'signal'> は T から signal プロパティを除いた型（呼び出し側で用途に応じた signal を足す）。
  // includeSessionSnapshots はサブエージェントでは false（セッションのスナップショットはメインエージェントのみ記録）。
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

  // 【補足】LLM 応答確定後に、そのラウンドのツール結果をまとめる処理（settle）を非同期で開始する。
  // 完了したら round.toolSummary に結果を保存し、'tool.settled' イベントを発行する。
  // Conversation 側はこのイベントを受けてツール結果を次の LLM リクエストに載せる。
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
    // ツール呼び出しがないラウンドでは tool.settled を発行しない。Conversation 側も待たない。
    if (tools.dispatched.length === 0 && result.toolUseBlocks.length === 0) {
      return;
    }
    // 【補足】settling=true にすると releaseAfterLlmFailure() が二重に解放しなくなる。
    tools.settling = true;
    state.input.runInContext(() => {
      void this.settle(state, round, tools, toolExecutor, event)
        .then((summary) => {
          // 【補足】待っている間にクエリが差し替わった／ラウンドが進んだ／既に結果がある場合は、古い結果なので捨てる。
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
          // 【補足】失敗はバスに報告し、'handler.failed' として他のハンドラー（Conversation 等）が終了処理できるようにする。
          this.bus.reportFailure('tool', event, error);
        });
    });
  }

  // 【補足】ラウンドのツール結果を確定させる本体。分岐は次のとおり:
  //   1. 既にキャンセル済み、または LLM 応答が失敗 → stopExecution() で打ち切り、開始済みの結果だけ回収
  //   2. それ以外 → waitOrStop() で全ツールの完了を待つ（途中でキャンセルされたら 1 と同じく打ち切り）
  //   3. 待機中に例外 → failure 情報付きで stopExecution() を呼び、残りを後片付け
  // 最後に completeToolExecutions() で、結果が無いツール呼び出しにも補完結果を付けて要約を完成させる。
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
    // キャンセル後は時間を区切って確定させる（bounded settlement）。すでに開始済みの呼び出しは結果を保持する。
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

  /** Forwards subagent events while waiting; a cancellation switches to stop. （待機中はサブエージェントのイベントを転送し、キャンセルが来たら停止処理に切り替える） */
  // 【補足】waitForExecutions() は非同期ジェネレーター（AsyncGenerator）で、途中経過（サブエージェントの出力など）を
  // yield しながら最後に要約を return する。手順:
  //   1. next() とキャンセル Promise を Promise.race で競争させる
  //   2. キャンセルが勝てば stopExecution() で打ち切り、ジェネレーターを return() で閉じる
  //   3. done なら要約を返す。そうでなければ途中経過を emitOutput() でバスへ流す
  //   4. 長時間イベントループを占有しないよう、必要に応じて一旦 await して他の処理に譲る（yield budget）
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
      // 【補足】race で負けた next が後で reject しても「未処理の Promise 拒否（unhandled rejection）」にならないようにする。
      next.catch(() => undefined);
      const item = await Promise.race([
        next,
        tools.cancellation.then(() => CANCELLED),
      ]);
      if (typeof item === 'symbol') {
        // Stop first: both share the batch, and stop owns its release.
        // 先に stop する: wait と stop は同じバッチを共有しており、バッチの解放は stop 側の責任だから。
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

  // 【補足】LLM ハンドラーが失敗して 'llm.settled' が来ない場合の後始末。
  // 既にツールを投げていて、まだ settlement が始まっていなければ、ラウンドをキャンセルして stopExecution() で解放する。
  // これが無いと実行中ツールやバッチが解放されず、リソースが残り続ける。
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
