/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// イベント駆動のエージェントループにおける「司令塔」ConversationHandler を定義する。
// 全体の流れ（1 回のクエリ = ユーザー入力 1 件の処理）:
// 1. query.submitted を受けて submit.ts の handleSubmitted() → 最初のモデル要求（llm.request）を発行
// 2. LlmHandler（event-bus/llm/）がモデルを呼び、結果を llm.settled で返す
// 3. ここで model-settled.ts の handleLlmSettled() が結果を判断（ツール実行待ち／リトライ／終了）
// 4. ToolHandler（event-bus/tool/）がツールを実行し tool.settled を返す
// 5. tools-settled.ts の handleToolResults() がツール結果を履歴に積み、再び llm.request へ（2 に戻る）
// 6. 終了条件に達したら finish() で後片付けし query.finished を発行
// 生成・登録は event-bus/runtime.ts の createQueryEventBus()。
// Llm / Tool ハンドラーは「作業者」で、状態の書き込みと判断はすべてこのクラスが行う。

import { randomUUID } from 'node:crypto';
import { logTurnFinished } from '../../core/query-diagnostics.js';
import type { Terminal } from '../../core/query-event.js';
import { endModelRequestScope } from '../../model-request/request-scope.js';
import { normalizeMessagesForAPI } from '../../protocol/index.js';
import type { Message } from '../../protocol/transcript/message.js';
import { reportBusinessFinish } from '../../qoder/business-finish.js';
import { isCancellationError } from '../../utils/errors.js';
import { runLogger } from '../../utils/runLogger.js';
import { businessInfoContext } from '../../utils/sessionIdContext.js';
import type { QueryEventBus } from '../bus.js';
import type { ConversationContext, FinishOptions } from './context.js';
import {
  finishAbortedAfterAssistant,
  finishAbortStreamingAfterTools,
  finishRefusal,
  finishRequestError,
  handleLlmSettled,
  needsToolSettlement,
  writePrepared,
} from './model-settled.js';
import { fireStopFailureSafely } from './presentation.js';
import { handleSubmitted } from './submit.js';
import { handleToolResults } from './tools-settled.js';
import { captureTaskStarted, type TaskStartedFacts } from '../task-start.js';
import type { AnyBusEvent, BusEvent } from '../events.js';
import { emitOutput, publishFor } from '../handler-support.js';
import {
  currentRound,
  type QueryState,
  type QueryStateStore,
  type ToolContinuation,
} from '../state.js';

import type { EventHandler } from '../event-handler.js';
import type {
  AnyHandleResult,
  ConversationResult,
  HandlerResult,
} from '../results.js';

// 【補足】「何もしなかった」ことを表す共通の戻り値（無関係なイベントや、終了済みクエリへの遅延イベントなど）。
const NO_RESULT: HandlerResult<'conversation'> = {
  source: 'conversation',
  result: undefined,
};

/**
 * The only writer of query context and the only decision maker: writes model
 * and tool results in event order, then retries, continues or finishes.
 *
 * 日本語
 * クエリのコンテキストを書き込む唯一の存在であり、唯一の意思決定者。
 * モデルとツールの結果をイベント順に書き込み、その後「リトライする／続行する／終了する」を決める。
 */
export class ConversationHandler implements EventHandler {
  constructor(
    private readonly bus: QueryEventBus,
    private readonly store: QueryStateStore,
  ) {}

  register(): () => void {
    return this.bus.subscribe(
      'conversation',
      [
        'query.submitted',
        'llm.settled',
        'tool.settled',
        'query.cancelled',
        'handler.failed',
      ],
      (event) => this.handle(event),
    );
  }

  // 【補足】バスから呼ばれる入口。
  // - 状態が無い／既に終了（terminal）したクエリのイベントは無視する。
  // - runInContext() で、セッション ID などを AsyncLocalStorage 的なコンテキストに束ねて実行する。
  // - 処理中に例外が出たら flow.failure に記録して再スロー → バスが handler.failed として報告する。
  //   既に失敗中・終了処理中なら二重報告を避けて警告ログだけにする。
  async handle(event: AnyBusEvent): Promise<AnyHandleResult> {
    const state = this.store.get(event.queryId);
    if (!state || state.terminal) return NO_RESULT;
    try {
      const result = await state.input.runInContext(() =>
        this.dispatch(state, event),
      );
      return { source: 'conversation', result };
    } catch (error) {
      if (state.flow.failure || state.flow.finishing) {
        runLogger.warn('[AgentLoop] Conversation failed again:', error);
        return NO_RESULT;
      }
      state.flow.failure = { error };
      throw error;
    }
  }

  private async dispatch(
    state: QueryState,
    event: AnyBusEvent,
  ): Promise<ConversationResult | void> {
    const ctx = this.context(state);
    // 【補足】イベント種別ごとの振り分け。`event.type` で分岐すると TypeScript が
    // 判別可能ユニオン（discriminated union）として event の型を自動で絞り込む。
    switch (event.type) {
      case 'query.submitted':
        await handleSubmitted(ctx);
        return;
      case 'llm.settled': {
        const result = await this.onLlmSettled(ctx, event);
        if (!result) return;
        // 【補足】`!` は非 null アサーション（onLlmSettled が成功したので round は必ずある、という宣言）。
        const round = currentRound(state, event.roundId)!;
        // 【補足】ツール呼び出しが投げられていれば、その完了（tool.settled）を待つ必要があるので印を付ける。
        // 自分（Conversation）が既に失敗していれば、Llm・Tool が静かになってから finalizeFailure で終わる。
        if (needsToolSettlement(state, round.modelResult!)) {
          state.flow.toolsInFlight = true;
        }
        if (state.flow.failure) await this.finalizeFailure(ctx);
        else await handleLlmSettled(ctx, round);
        return result;
      }
      case 'tool.settled':
        await this.onToolSettled(ctx, event);
        return;
      case 'query.cancelled':
        if (state.flow.failure) await this.finalizeFailure(ctx);
        return;
      case 'handler.failed': {
        const result = await this.onHandlerFailed(ctx, event);
        if (!result) return;
        await this.finishThrown(ctx, event.data.error);
        return result;
      }
      default:
        return;
    }
  }

  // 【補足】タスク開始の事実を取り出す。protected なのはサブクラス（製品側の拡張）で差し替えられるようにするため【推測】。
  protected captureTaskStarted(
    state: QueryState,
  ): TaskStartedFacts | undefined {
    return captureTaskStarted(state);
  }

  /** Prepare the boundary facts; dispatch continues only after product reporting. （境界の事実を準備する。dispatch は製品側の報告の後にのみ続行する） */
  // 【補足】現在のラウンドの結果か確認し（古いラウンドの遅延イベントは無視）、
  // llmInFlight を下ろして、モデル要求の準備で変わった状態を writePrepared() で QueryState に書き戻す。
  protected async onLlmSettled(
    ctx: ConversationContext,
    event: BusEvent<'llm.settled'>,
  ): Promise<ConversationResult | undefined> {
    const { state } = ctx;
    const round = currentRound(state, event.roundId);
    if (!round?.modelResult || !state.flow.llmInFlight) return;
    state.flow.llmInFlight = false;
    writePrepared(state, round);
    return { taskStarted: this.captureTaskStarted(state) };
  }

  // 【補足】ツール完了時: 現在のラウンドかを確認し、予約されていた続き（afterTools）を 1 回だけ取り出して実行する。
  private async onToolSettled(
    ctx: ConversationContext,
    event: BusEvent<'tool.settled'>,
  ): Promise<void> {
    const { state } = ctx;
    const round = currentRound(state, event.roundId);
    if (!round?.toolSummary || !state.flow.toolsInFlight) return;
    state.flow.toolsInFlight = false;
    if (state.flow.failure) {
      await this.finalizeFailure(ctx);
      return;
    }
    const continuation = state.flow.afterTools;
    state.flow.afterTools = undefined;
    if (!continuation) return;
    await this.continueAfterTools(ctx, continuation);
  }

  // 【補足】ツール完了後に何をするかは、model-settled.ts 側が ctx.afterTools() で予約した
  // ToolContinuation の kind で決まる:
  // - tool_results: ツール結果を履歴に積んで次のモデル要求へ（通常ケース）
  // - abort_streaming / aborted_after_assistant: ユーザー中断として終了
  // - refusal: モデルが応答を拒否したので終了
  // - request_error: モデル要求のエラーで終了（ツール結果の履歴は先に出力する）
  // - release_then_request: ツールを片付けてから指定理由でモデル要求をやり直す
  private async continueAfterTools(
    ctx: ConversationContext,
    continuation: ToolContinuation,
  ): Promise<void> {
    const { state } = ctx;
    switch (continuation.kind) {
      case 'tool_results':
        await handleToolResults(ctx);
        return;
      case 'abort_streaming':
        await finishAbortStreamingAfterTools(ctx);
        return;
      case 'aborted_after_assistant':
        await finishAbortedAfterAssistant(ctx);
        return;
      case 'refusal':
        await finishRefusal(ctx);
        return;
      case 'request_error':
        for (const message of ctx.toolSummary().historyMessages) {
          ctx.emit(message);
        }
        if (continuation.isModelRefusal) {
          state.control.turnAbort.abort('Model response refused');
        }
        await finishRequestError(
          ctx,
          continuation.error,
          continuation.isModelRefusal,
        );
        return;
      case 'release_then_request':
        await ctx.request(continuation.reason, continuation.cause);
        return;
      default:
        return;
    }
  }

  // 【補足】Llm / Tool ハンドラーが例外で落ちた（handler.failed）ときの処理。
  // 現在のラウンドの失敗なら in-flight フラグを下ろし、呼び出し元 dispatch() で finishThrown() により終了する。
  protected async onHandlerFailed(
    ctx: ConversationContext,
    event: BusEvent<'handler.failed'>,
  ): Promise<ConversationResult | undefined> {
    const { source, roundId } = event.data;
    if (source !== 'llm' && source !== 'tool') return;
    const { state } = ctx;
    if (roundId !== undefined && state.round?.roundId !== roundId) return;
    let taskStarted: TaskStartedFacts | undefined;
    if (source === 'llm') {
      state.flow.llmInFlight = false;
      // An exception before any settled result still owns the first selection.
      // 結果が確定する前に例外が出ても、最初のモデル選択（selection）はこのクエリのものとして記録する。
      if (!state.model && state.round?.selection) {
        state.model = state.round.selection;
        state.task.trigger ??= state.round.taskTrigger;
        taskStarted = this.captureTaskStarted(state);
      }
    } else {
      state.flow.toolsInFlight = false;
    }
    return { taskStarted };
  }

  /** Conversation itself failed; finish once Llm and Tool are quiet. （Conversation 自身が失敗した。Llm と Tool が静かになったら終了する） */
  private async finalizeFailure(ctx: ConversationContext): Promise<void> {
    const { state } = ctx;
    if (
      !state.flow.failure ||
      state.flow.llmInFlight ||
      state.flow.toolsInFlight
    )
      return;
    await this.finishThrown(ctx, state.flow.failure.error);
  }

  // 【補足】例外による終了。中断シグナル由来のキャンセル例外なら 'abort'、それ以外は 'error' として
  // Terminal を作り、thrownError を渡して query() 側で再スローさせる。
  private async finishThrown(
    ctx: ConversationContext,
    error: unknown,
  ): Promise<void> {
    const { state } = ctx;
    const terminalError =
      error instanceof Error ? error : new Error(String(error));
    const reason: Terminal['reason'] = isCancellationError(
      error,
      state.control.abort.signal,
    )
      ? 'abort'
      : 'error';
    await ctx.finish(
      {
        reason,
        error: terminalError,
        ...(reason === 'abort'
          ? { abortKind: 'aborted_streaming' as const }
          : {}),
        ...ctx.terminalBase(state.runtime.turnCount),
      },
      { thrownError: error },
    );
  }

  // 【補足】context.ts の ConversationContext をこのクエリ用に組み立てる。
  // 各処理ファイル（submit.ts など）はこのオブジェクト経由でバスやフックを操作する。
  private context(state: QueryState): ConversationContext {
    const { input } = state;
    const options = input.params;
    const ctx: ConversationContext = {
      state,
      hookCoordinator: options.hookCoordinator,
      emit: (event) => emitOutput(this.bus, state, event),
      request: (reason, cause) => this.request(ctx, reason, cause),
      finish: (terminal, finishOptions) =>
        this.finish(ctx, terminal, finishOptions),
      terminalBase: (numTurns) => ({
        numTurns,
        usage: state.usage,
        durationMs: Date.now() - input.startTime,
      }),
      cancelTools: (reason) => {
        const round = state.round;
        if (!round) return;
        publishFor(
          this.bus,
          state,
          'tool.cancel',
          {
            reason,
          },
          round.roundId,
        );
      },
      afterTools: (continuation) => {
        state.flow.afterTools = continuation;
      },
      // 【補足】プロンプトキャッシュを壊さない形のスナップショット（CacheSafeQuerySnapshot）を保存する。
      // 送信したリクエストの内容 + 今回のアシスタント応答 + trailing（ツール結果など）を
      // forkContextMessages に足して、サブエージェントの fork 等で再利用できるようにする【推測】。
      // completedTurn は「正常に end_turn で終わった」場合だけ付ける。
      checkpointTurn: (trailing: Message[] = []) => {
        const settled = state.flow.settled;
        const snapshot = settled?.result.prepared.requestSnapshot;
        if (!options.onCacheSafeSnapshot || !settled || !snapshot) return;
        options.onCacheSafeSnapshot({
          ...snapshot,
          forkContextMessages: [
            ...snapshot.forkContextMessages,
            ...normalizeMessagesForAPI(
              [...settled.assistantMessages, ...trailing],
              settled.result.prepared.projectionOptions ?? {},
            ),
          ],
          lastAssistantUsage: settled.usage,
          ...(settled.result.prepared.parentTurn &&
          !settled.interrupted &&
          !state.control.abort.signal.aborted &&
          settled.modelMessage?.stopReason === 'end_turn'
            ? {
                completedTurn: settled.result.prepared.parentTurn,
              }
            : {}),
        });
      },
      fireStopFailure: (error, stopOptions, model) =>
        fireStopFailureSafely(
          options.hookCoordinator,
          error,
          stopOptions,
          state.control.abort.signal,
          model,
        ),
      toolSummary: () => state.round!.toolSummary!,
    };
    return ctx;
  }

  // 【補足】次のモデル要求を始める。maxTurns 超過なら終了、そうでなければ新しいラウンド
  // （roundId を新規採番）を state.round にセットし、llm.request を発行する。
  private async request(
    ctx: ConversationContext,
    reason: Parameters<ConversationContext['request']>[0],
    cause?: unknown,
  ): Promise<void> {
    const { state } = ctx;
    const { input } = state;
    const options = input.params;
    const { maxTurns, hookCoordinator, promptId } = options;
    // max_turns ends the turn like a normal stop: the Stop hook and its
    // TurnComplete still fire, but a continuation request is not accepted and a
    // hook failure does not change the max_turns terminal.
    // max_turns（最大ターン数到達）は通常の停止と同じようにターンを終える: Stop フックとその
    // TurnComplete は発火するが、フックからの続行要求は受け付けず、フックの失敗も
    // max_turns という終了理由を変えない。
    if (maxTurns != null && state.runtime.turnCount >= maxTurns) {
      const lifecycle = state.lifecycle!;
      if (hookCoordinator) {
        await businessInfoContext
          .run(lifecycle.businessInfo, () =>
            hookCoordinator.fireAfter(
              promptId,
              input.promptText,
              state.cumulativeResponseText,
              {
                stopHookActive: state.runtime.stopHookActive,
                parentRequestSetId: lifecycle.requestSetId,
                parentBusinessInfo: lifecycle.businessInfo,
                customContext: options.customContext,
              },
            ),
          )
          .catch((error) => {
            runLogger.debug('[AgentLoop] max_turns stop hook failed', {
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }
      await ctx.finish({
        reason: 'max_turns',
        ...ctx.terminalBase(state.runtime.turnCount),
      });
      return;
    }
    const round = {
      roundId: randomUUID(),
      reason,
      requestIndex: state.requestIndex + 1,
      ...(cause !== undefined ? { cause } : {}),
    };
    state.round = round;
    state.flow.settled = undefined;
    state.flow.afterTools = undefined;
    state.flow.llmInFlight = true;
    publishFor(
      this.bus,
      state,
      'llm.request',
      { reason, requestIndex: round.requestIndex },
      round.roundId,
    );
  }

  /** Business settlement and cleanup, then query.finished. （業務上の確定処理と後片付けを行い、最後に query.finished を発行する） */
  // 【補足】finishing フラグで二重終了を防ぐ。settleTerminal() が失敗しても、
  // クリーンアップと query.finished の発行は必ず行う（発行しないと query() の利用側が永遠に待つ）。
  private async finish(
    ctx: ConversationContext,
    terminal: Terminal,
    options: FinishOptions = {},
  ): Promise<void> {
    const { state } = ctx;
    if (state.flow.finishing) return;
    state.flow.finishing = true;
    let thrownError = options.thrownError;
    let thrown = 'thrownError' in options;
    let finalTerminal = terminal;
    try {
      finalTerminal = await this.settleTerminal(state, terminal);
    } catch (error) {
      if (!thrown) {
        thrown = true;
        thrownError = error;
      }
    }
    // Cells outlive one tool response, but never their owning query.
    // セル（ツール実行で使う状態の入れ物）は 1 回のツール応答より長生きするが、所有するクエリより長くは生きない。
    // → クエリ終了時にここで全クリーンアップを実行する。
    try {
      await Promise.all(
        [...state.control.queryLifecycle.cleanups].map((cleanup) => cleanup()),
      );
    } catch (error) {
      runLogger.warn('[AgentLoop] Query cleanup failed:', error);
    }
    state.terminal = {
      terminal: finalTerminal,
      thrown,
      ...(thrown ? { thrownError } : {}),
    };
    publishFor(this.bus, state, 'query.finished', {
      reason: thrown ? 'thrown' : finalTerminal.reason,
    });
  }

  // 【補足】終了理由（Terminal）を確定させる: requestSetId の補完、業務終了の報告、
  // ターンへの記録、タスク終了の報告、ログ出力（logTurnFinished）を順に行う。
  private async settleTerminal(
    state: QueryState,
    terminal: Terminal,
  ): Promise<Terminal> {
    const { input } = state;
    const options = input.params;
    const lifecycle = state.lifecycle;
    terminal.requestSetId ??= lifecycle?.requestSetId;
    await this.finalizeAndReportBusiness(state, terminal);
    input.queryEndState.reason ??= terminal.reason;
    input.turn.recordTerminal(terminal);
    this.reportTaskTerminal(state, terminal);
    return logTurnFinished({
      sessionId: input.sessionId,
      promptId: options.promptId,
      terminal,
    });
  }

  private async finalizeAndReportBusiness(
    state: QueryState,
    terminal: Terminal,
  ): Promise<void> {
    const lifecycle = state.lifecycle;
    if (!lifecycle || state.flow.businessFinishStarted) return;
    state.flow.businessFinishStarted = true;
    const { input } = state;
    lifecycle.finalize(terminal.reason);
    const reporting = Promise.all([
      // Provider-owned queue leases are released by the request scope.
      // プロバイダー側が持つキューのリース（同時実行枠）は、リクエストスコープの終了で解放される。
      endModelRequestScope(input.sessionId, lifecycle.requestSetId),
      ...(input.params.isSubagent
        ? []
        : [
            reportBusinessFinish({
              sessionId: input.sessionId,
              businessInfo: lifecycle.businessInfo,
            }).catch((error) => {
              runLogger.warn(
                '[AgentLoop] Failed to report business finish',
                error,
              );
            }),
          ]),
    ]);
    // 【補足】対話モード（TUI）では報告の完了を待たずに先へ進み、UI の応答性を優先する。
    // 非対話（headless）では、プロセス終了前に送信が終わるよう await する。
    if (input.config.isInteractive?.() === true) {
      void reporting;
      return;
    }
    await reporting;
  }

  // 【補足】タスクが開始済みで、まだ終了を報告していない場合に 1 回だけ turn.runEnd() で終了を記録する。
  private reportTaskTerminal(state: QueryState, terminal: Terminal): void {
    const { input, lifecycle, task } = state;
    if (!task.started || task.terminalReported || !lifecycle) return;
    task.terminalReported = true;
    const options = input.params;

    input.turn.runEnd({
      taskId: lifecycle.requestSetId,
      promptId: options.promptId,
      terminal,
      requestIndex: state.requestIndex,
      model: state.model?.key ?? input.queryEndState.model,
      statistics: input.taskRunStats.statisticsSnapshot(),
    });
  }
}
