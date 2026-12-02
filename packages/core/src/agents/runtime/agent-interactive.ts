/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * AgentInteractive は継続的な対話エージェントです。
 * AgentCore と、メッセージが届いたときに実行する処理を組み合わせます。メッセージ、保留中の承認、実行中の出力など、UI が参照する会話の状態を用意します。
 * @fileoverview AgentInteractive — persistent interactive agent.
 *
 * Composes AgentCore with on-demand message processing. Builds conversation
 * state (messages, pending approvals, live outputs) that the UI reads.
 */

import {
  createAbortController,
  createChildAbortController,
} from '../../utils/abortController.js';
import { childLaunchDepth, runWithAgentContext } from './agent-context.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { type AgentEventEmitter, AgentEventType } from './agent-events.js';
import type {
  AgentApprovalRequestEvent,
  AgentToolOutputUpdateEvent,
  AgentToolResultEvent,
} from './agent-events.js';
import type { AgentStatsSummary } from './agent-statistics.js';
import type { AgentCore } from './agent-core.js';
import type { ContextState } from './agent-headless.js';
import type { LlmChat } from '../../core/llm-chat.js';
import type { FunctionDeclaration } from '@google/genai';
import {
  ToolConfirmationOutcome,
  type ToolCallConfirmationDetails,
  type ToolResultDisplay,
} from '../../tools/tools.js';
import { AsyncMessageQueue } from '../../utils/asyncMessageQueue.js';
import { stripAnsiAndControl } from '../../utils/textUtils.js';
import {
  AgentTerminateMode,
  AgentStatus,
  isTerminalStatus,
  type AgentInteractiveConfig,
  type AgentMessage,
} from './agent-types.js';
import type { LoopType } from '../../telemetry/types.js';
import { describeAgentTerminateReason } from './terminate-reason.js';

const debugLogger = createDebugLogger('AGENT_INTERACTIVE');

/**
 * AgentInteractive — persistent interactive agent that processes
 * messages on demand.
 *
 * Three-level cancellation:
 * - `cancelCurrentRound()` — abort the current reasoning loop only
 * - `shutdown()` — graceful: stop accepting messages, wait for cycle
 * - `abort()` — immediate: master abort, set cancelled
 *
 * 日本語
 * AgentInteractive はメッセージを受け取るたびに処理する継続的な対話エージェントです。
 * キャンセルには3段階あります。
 * - cancelCurrentRound() は現在の推論ループだけを中断します。
 * - shutdown() は新しいメッセージを受け付けず、処理の完了を待ちます。
 * - abort() はすべてを直ちに中断し、状態をキャンセル済みにします。
 */
export class AgentInteractive {
  readonly config: AgentInteractiveConfig;
  private readonly core: AgentCore;
  private readonly queue = new AsyncMessageQueue<string>();

  /**
   * This agent's nesting depth, captured from the spawner's ambient frame at
   * construction (0 when spawned from the top-level session). start() and
   * runLoop() re-enter the agent identity frame pinned at this depth, so
   * prepareTools()' depth gating and the AgentTool's runtime guards see an
   * in-process interactive agent (Arena, in-process teammate) as an agent —
   * not as the top-level session. Pinning (rather than auto-increment)
   * matters because runLoop() restarts itself from its own finally block and
   * enqueueMessage() may be called from arbitrary chains.
   *
   * 日本語
   * エージェントの入れ子の深さです。構築時に起動元のフレームから取得し、最上位セッションからの起動なら0です。
   * start() と runLoop() は、この深さを固定した識別フレーム内で動きます。深さを確認する prepareTools() と AgentTool の実行時ガードは、Arena や同一プロセスのチームメイトを個別のエージェントとして扱えます。
   * 自動加算に任せず値を固定するのは、runLoop() が自身の finally から再起動する場合や、enqueueMessage() が任意の非同期チェーンから呼ばれる場合があるためです。
   */
  private readonly agentDepth: number;

  private status: AgentStatus = AgentStatus.INITIALIZING;
  private error: string | undefined;
  private lastRoundError: string | undefined;
  private executionPromise: Promise<void> | undefined;
  private masterAbortController = createAbortController();
  private roundAbortController: AbortController | undefined;
  private chat: LlmChat | undefined;
  private toolsList: FunctionDeclaration[] = [];
  private processing = false;
  private roundCancelledByUser = false;

  // Wall-clock timestamp when each currently-executing tool transitioned into
  // the scheduler's `executing` state. Keyed by callId. First TOOL_OUTPUT_UPDATE
  // carrying executionStartTime wins; later events that re-carry it are ignored
  // so the timer is stable. Lives on InteractiveAgent (not AgentCore) because
  // it's only consumed by the interactive UI's elapsed-time indicator.
  //
  // 日本語
  // 各ツールがスケジューラーで実行中に遷移した実時刻です。
  // executing に移った時刻を callId ごとに管理します。
  // executionStartTime を持つ最初の TOOL_OUTPUT_UPDATE の値を採用し、
  // 後続のイベントで同じ値を受け取ってもタイマーを変更しません。
  // 対話 UI の経過時間表示だけが使うため、AgentCore ではなく対話エージェント側に置きます。
  private readonly executionStartTimes = new Map<string, number>();

  constructor(config: AgentInteractiveConfig, core: AgentCore) {
    this.config = config;
    this.core = core;
    // Ambient capture: reads the SPAWNER's AsyncLocalStorage frame, so this
    // is correct only while construction stays on the spawner's await chain
    // (today: InProcessBackend.spawnAgent, whose entry paths are top-level
    // gated). A future factory/queue/deferred construction would silently
    // record depth 0 — the same deferral-loses-frame failure the resume
    // path solves explicitly by persisting AgentMeta.depth. If construction
    // ever moves off the spawn chain, thread the depth through
    // AgentInteractiveConfig instead.
    //
    // 日本語
    // 起動元の AsyncLocalStorage フレームを読み取ります。
    // 構築が起動元の await チェーン上で行われる間だけ正しい値になります。
    // 現在は InProcessBackend.spawnAgent が、最上位に制限された経路から構築します。
    // 今後ファクトリーやキューを経由して構築が遅延すると、元の深さを取得できなくなります。
    // 再開経路でも、遅延によってフレームが失われる同じ問題があり、
    // AgentMeta.depth を永続化して解決しています。
    // 今後構築を起動元のチェーンの外へ移す場合は、
    // AgentInteractiveConfig から明示的に深さを渡してください。
    this.agentDepth = childLaunchDepth();
    this.setupEventListeners();
  }

  // ─── Lifecycle ──────────────────────────────────────────────
  //
  // 日本語
  // ライフサイクルです。

  /**
   * Start the agent. Initializes the chat session, then kicks off
   * processing if an initialTask is configured. Runs inside this agent's
   * identity frame so prepareTools() depth-gates the AgentTool correctly
   * (see agentDepth).
   *
   * 日本語
   * エージェントを起動します。チャットセッションを初期化し、initialTask があれば処理を始めます。
   * このエージェントの識別フレーム内で動くため、prepareTools() は AgentTool に正しく深さの制限を適用します。agentDepth を参照してください。
   */
  start(context: ContextState): Promise<void> {
    return runWithAgentContext(
      this.config.agentId,
      () => this.core.runInHookFrame(() => this.startInner(context)),
      this.agentDepth,
    );
  }

  private async startInner(context: ContextState): Promise<void> {
    this.setStatus(AgentStatus.INITIALIZING);

    this.chat = await this.core.createChat(context, {
      interactive: true,
      extraHistory: this.config.chatHistory,
    });
    if (!this.chat) {
      this.error = 'Failed to create chat session';
      this.setStatus(AgentStatus.FAILED);
      return;
    }

    this.toolsList = await this.core.prepareTools();
    this.core.stats.start(Date.now());

    if (this.config.chatHistory?.length) {
      this.addMessage(
        'info',
        `History context from parent session included (${this.config.chatHistory.length} messages)`,
      );
    }

    if (this.config.initialTask) {
      this.queue.enqueue(this.config.initialTask);
      this.executionPromise = this.startRunLoop();
    }
  }

  /**
   * Run loop: process all pending messages, then settle status.
   * Exits when the queue is empty or the agent is aborted. Runs inside this
   * agent's identity frame (pinned at agentDepth) so tool bodies — including
   * a nested `agent` spawn and its depth guard — attribute to this agent
   * rather than the top-level session.
   *
   * 日本語
   * 実行ループは保留中のメッセージをすべて処理し、状態を確定します。キューが空になるか、エージェントが中断されると終了します。
   * agentDepth に固定したエージェントの識別フレーム内で実行します。子を起動する agent と深さの判定を含め、ツール本体の処理をこのエージェントに紐づけます。
   */
  private runLoop(): Promise<void> {
    return runWithAgentContext(
      this.config.agentId,
      () => this.core.runInHookFrame(() => this.runLoopInner()),
      this.agentDepth,
    );
  }

  private async runLoopInner(): Promise<void> {
    this.processing = true;
    try {
      let message = this.queue.dequeue();
      while (message !== null && !this.masterAbortController.signal.aborted) {
        this.addMessage('user', message);
        await this.runOneRound(message);
        message = this.queue.dequeue();
      }

      if (this.masterAbortController.signal.aborted) {
        this.setStatus(AgentStatus.CANCELLED);
      } else {
        this.settleRoundStatus();
      }
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      this.setStatus(AgentStatus.FAILED);
      debugLogger.error('AgentInteractive processing failed:', err);
    } finally {
      this.processing = false;
      // A message enqueued during the synchronous IDLE STATUS_CHANGE
      // emit (e.g. TeamManager flushing a held message the moment the
      // agent settles) arrives after the dequeue loop's final empty
      // check but while `processing` is still true — enqueueMessage
      // sees the loop as live and won't restart it, stranding the
      // message in the queue. Re-check here, after the flag flips.
      // The sync prefix of the restarted loop re-arms `processing`
      // before any interleaved enqueueMessage can observe it false,
      // so the two restart paths can't double-run.
      //
      // 日本語
      // IDLE の STATUS_CHANGE を同期的に発行している間に、メッセージがキューに入ることがあります。
      // たとえば TeamManager が、エージェントが待機状態になった瞬間に
      // 保留メッセージを送る場合です。取り出しループがキューの空を最後に確認した後でも、
      // processing はまだ true のため、enqueueMessage は
      // ループが継続中と判断して再起動せず、メッセージがキューに残ります。
      // フラグを切り替えた後、この場所でキューをもう一度確認します。
      // 再起動したループは最初の同期処理で processing を true に戻します。
      // 別の enqueueMessage が false を見る前に戻すので、
      // 2つの経路が同時に再起動することはありません。
      if (
        this.queue.size > 0 &&
        !this.masterAbortController.signal.aborted &&
        !isTerminalStatus(this.status)
      ) {
        this.executionPromise = this.startRunLoop();
      }
    }
  }

  /**
   * Run a single reasoning round for one message.
   * Creates a per-round AbortController so cancellation is scoped.
   *
   * 日本語
   * 1つのメッセージについて、推論ラウンドを1回実行します。
   * ラウンド専用の AbortController を使い、キャンセルの範囲を限定します。
   */
  private async runOneRound(message: string): Promise<void> {
    if (!this.chat) return;

    this.setStatus(AgentStatus.RUNNING);
    this.lastRoundError = undefined;
    this.roundCancelledByUser = false;
    this.roundAbortController = createChildAbortController(
      this.masterAbortController,
    );

    try {
      const initialMessages = [
        { role: 'user' as const, parts: [{ text: message }] },
      ];

      const result = await this.core.runReasoningLoop(
        this.chat,
        initialMessages,
        this.toolsList,
        this.roundAbortController,
        {
          maxTurns: this.config.maxTurnsPerMessage,
          maxTimeMinutes: this.config.maxTimeMinutesPerMessage,
        },
      );

      // Surface non-normal termination as a visible info message and as
      // lastRoundError so Arena can distinguish limit stops from successes.
      //
      // 日本語
      // 異常終了は、見える情報メッセージと lastRoundError の両方に残します。
      // Arena が上限による停止を成功と区別するためです。
      if (
        result.terminateMode &&
        result.terminateMode !== AgentTerminateMode.GOAL
      ) {
        const msg = terminateModeMessage(result.terminateMode, result.loopType);
        const hookNotice =
          result.terminateMode === AgentTerminateMode.HOOK_STOPPED
            ? stripAnsiAndControl(result.text.replace(/\s+/g, ' ')).trim()
            : undefined;
        if (msg) {
          this.addMessage('info', hookNotice || msg.text, {
            metadata: { level: msg.level },
          });
        }
        const detail = hookNotice || result.loopType;
        this.lastRoundError = detail
          ? `Terminated: ${result.terminateMode} (${detail})`
          : `Terminated: ${result.terminateMode}`;
      }
    } catch (err) {
      // User-initiated cancellation already logged by cancelCurrentRound().
      //
      // 日本語
      // ユーザーによるキャンセルは cancelCurrentRound() が記録済みです。
      if (this.roundCancelledByUser) return;
      // Agent survives round errors — log and settle status in runLoop.
      //
      // 日本語
      // ラウンドでエラーが起きてもエージェントは動き続けます。runLoop でエラーを記録し、状態を確定します。
      const errorMessage = err instanceof Error ? err.message : String(err);
      this.lastRoundError = errorMessage;
      debugLogger.error('AgentInteractive round error:', err);
      this.addMessage('info', errorMessage, { metadata: { level: 'error' } });
    } finally {
      // Helper's reverse-cleanup detaches the parent listener automatically
      // when the round controller aborts; abort here so cleanup fires whether
      // or not the round was already cancelled.
      //
      // 日本語
      // ラウンドのコントローラーを中断すると、ヘルパーが親のリスナーを自動解除します。
      // ラウンドがキャンセル済みかどうかにかかわらず、
      // 後片付けを実行するためここで中断します。
      this.roundAbortController?.abort();
      this.roundAbortController = undefined;
    }
  }

  // ─── Cancellation ──────────────────────────────────────────
  //
  // 日本語
  // キャンセルです。

  /**
   * Cancel only the current reasoning round.
   * Adds a visible "cancelled" info message and clears pending approvals.
   *
   * 日本語
   * 現在の推論ラウンドだけをキャンセルします。
   * キャンセルの情報メッセージを表示し、保留中の承認を消去します。
   */
  cancelCurrentRound(): void {
    this.roundCancelledByUser = true;
    this.roundAbortController?.abort();
    this.core.clearPendingApprovals();
    this.addMessage('info', 'Agent round cancelled.', {
      metadata: { level: 'warning' },
    });
  }

  /**
   * Graceful shutdown: stop accepting messages and wait for current
   * processing to finish.
   *
   * 日本語
   * 新しいメッセージの受付を停止し、現在の処理が完了するまで待って終了します。
   */
  async shutdown(): Promise<void> {
    this.queue.drain();
    if (this.executionPromise) {
      await this.executionPromise;
    }
    // If no processing cycle ever ran (no initialTask, no messages),
    // ensure the agent reaches a terminal status.
    //
    // 日本語
    // initialTask もメッセージもなく、処理を一度も実行していない場合も、
    // エージェントを終了状態にします。
    if (!isTerminalStatus(this.status)) {
      this.setStatus(AgentStatus.COMPLETED);
    }
  }

  /**
   * Immediate abort: cancel everything and set status to cancelled.
   *
   * 日本語
   * すべてを直ちに中断し、状態をキャンセル済みにします。
   */
  abort(): void {
    this.masterAbortController.abort();
    this.queue.drain();
    this.core.clearPendingApprovals();
    // When no run loop is in flight (idle/initializing agent), nothing
    // will ever observe the aborted signal and settle status — the
    // agent would sit non-terminal forever and lifecycle gates like
    // TeamManager's allTeammatesTerminated() would never fire. Settle
    // it here; a live loop exits via its own aborted check instead.
    //
    // 日本語
    // 待機中や初期化中で、実行ループが動いていない場合、
    // 中断シグナルを監視して状態を確定する処理がありません。
    // エージェントが終了状態に至らず、TeamManager の
    // allTeammatesTerminated() などのライフサイクルの判定も成立しません。
    // この場所で状態を確定します。動作中のループは自身の中断確認で終了します。
    if (!this.processing && !isTerminalStatus(this.status)) {
      this.setStatus(AgentStatus.CANCELLED);
    }
  }

  // ─── Message Queue ─────────────────────────────────────────
  //
  // 日本語
  // メッセージのキューです。

  /**
   * Enqueue a message for the agent to process.
   *
   * 日本語
   * エージェントが処理するメッセージをキューへ追加します。
   */
  enqueueMessage(message: string): void {
    this.queue.enqueue(message);
    if (!this.processing) {
      this.executionPromise = this.startRunLoop();
    }
  }

  // ─── State Accessors (delegates to AgentCore) ──────────────
  //
  // 日本語
  // 状態を取得するアクセサーです。AgentCore に委ねます。

  getMessages(): readonly AgentMessage[] {
    return this.core.getMessages();
  }

  getStatus(): AgentStatus {
    return this.status;
  }

  getError(): string | undefined {
    return this.error;
  }

  getLastRoundError(): string | undefined {
    return this.lastRoundError;
  }

  getStats(): AgentStatsSummary {
    return this.core.getExecutionSummary();
  }

  /** The prompt token count from the most recent model call. （最新のモデル呼び出しのプロンプトトークン数です。） */
  getLastPromptTokenCount(): number {
    return this.core.lastPromptTokenCount;
  }

  getCore(): AgentCore {
    return this.core;
  }

  getEventEmitter(): AgentEventEmitter {
    return this.core.getEventEmitter();
  }

  /**
   * Returns tool calls currently awaiting user approval.
   * Keyed by callId → full ToolCallConfirmationDetails (with onConfirm).
   * The UI reads this to render confirmation dialogs inside ToolGroupMessage.
   *
   * 日本語
   * 現在ユーザーの承認を待っているツール呼び出しを返します。
   * callId を、onConfirm を含む完全な ToolCallConfirmationDetails へ対応づけます。UI は ToolGroupMessage 内で確認ダイアログを描画するために読み取ります。
   */
  getPendingApprovals(): ReadonlyMap<string, ToolCallConfirmationDetails> {
    return this.core.getPendingApprovals();
  }

  /**
   * Returns live output for currently-executing tools.
   * Keyed by callId → latest ToolResultDisplay (replaces on each update).
   * Entries are cleared when TOOL_RESULT arrives for the call.
   *
   * 日本語
   * 実行中のツールの現在の出力を返します。callId を最新の ToolResultDisplay に対応づけ、更新ごとに置き換えます。
   * 該当するツール呼び出しの TOOL_RESULT を受信すると、項目を消去します。
   */
  getLiveOutputs(): ReadonlyMap<string, ToolResultDisplay> {
    return this.core.getLiveOutputs();
  }

  /**
   * Returns PTY PIDs for currently-executing interactive shell tools.
   * Keyed by callId → PID. Populated from TOOL_OUTPUT_UPDATE when pid is
   * present; cleared when TOOL_RESULT arrives. The UI uses this to enable
   * interactive shell input via HistoryItemDisplay's activeShellPtyId prop.
   *
   * 日本語
   * 実行中の対話シェルツールの PTY の PID を返します。
   * callId を PID に対応づけます。pid を含む TOOL_OUTPUT_UPDATE で設定し、TOOL_RESULT で消去します。UI は HistoryItemDisplay の activeShellPtyId プロパティーで対話シェルの入力を有効にします。
   */
  getShellPids(): ReadonlyMap<string, number> {
    return this.core.getShellPids();
  }

  /**
   * Returns wall-clock start timestamps (ms since epoch) for currently-
   * executing tools, from the scheduler's `→ executing` transition.
   * Keyed by callId; entries are cleared when TOOL_RESULT arrives. The UI
   * uses this to render an elapsed-time indicator that excludes approval
   * and scheduling wait.
   *
   * 日本語
   * 実行中のツールの開始時刻を、エポックからのミリ秒で返します。
   * スケジューラーが executing に遷移したときの実時刻です。callId ごとに管理し、TOOL_RESULT の到着時に消去します。UI は承認待ちやスケジューリングの待ち時間を含まない経過時間の表示に使います。
   */
  getExecutionStartTimes(): ReadonlyMap<string, number> {
    return this.executionStartTimes;
  }

  /**
   * Wait for the run loop to finish (used by InProcessBackend).
   *
   * 日本語
   * 実行ループの終了を待ちます。InProcessBackend で使います。
   */
  async waitForCompletion(): Promise<void> {
    if (this.executionPromise) {
      await this.executionPromise;
    }
  }

  // ─── Private Helpers ───────────────────────────────────────
  //
  // 日本語
  // 内部ヘルパーです。

  private startRunLoop(): Promise<void> {
    if (this.config.runInContext) {
      return this.config.runInContext(() => this.runLoop());
    }
    return this.runLoop();
  }

  /**
   * Settle status after the run loop empties.
   * On success → IDLE (agent stays alive for follow-up messages).
   * On error → FAILED (terminal).
   *
   * 日本語
   * 実行ループがキューを処理し終えた後に、状態を確定します。
   * 成功なら IDLE となり、後続のメッセージを受け取れる状態を維持します。エラーなら FAILED の終了状態になります。
   */
  private settleRoundStatus(): void {
    if (this.lastRoundError && !this.roundCancelledByUser) {
      this.setStatus(AgentStatus.FAILED);
    } else if (this.config.completeOnIdle) {
      this.setStatus(AgentStatus.COMPLETED);
    } else {
      this.setStatus(AgentStatus.IDLE);
    }
  }

  private setStatus(newStatus: AgentStatus): void {
    const previousStatus = this.status;
    if (previousStatus === newStatus) return;

    this.status = newStatus;

    this.core.eventEmitter?.emit(AgentEventType.STATUS_CHANGE, {
      agentId: this.config.agentId,
      previousStatus,
      newStatus,
      roundCancelledByUser: this.roundCancelledByUser || undefined,
      timestamp: Date.now(),
    });
  }

  private addMessage(
    role: AgentMessage['role'],
    content: string,
    options?: { thought?: boolean; metadata?: Record<string, unknown> },
  ): void {
    this.core.pushMessage(role, content, options);
  }

  /**
   * Wraps TOOL_WAITING_APPROVAL's onConfirm so a Cancel outcome aborts
   * the current round (headless agents bypass this path entirely).
   * Core already owns the message / live-output / shell-PID listeners.
   *
   * 日本語
   * TOOL_WAITING_APPROVAL の onConfirm を包み、キャンセルの結果で現在のラウンドを中断します。
   * ヘッドレスエージェントはこの経路を通りません。メッセージ、現在の出力、シェルの PID を監視するリスナーは Core が管理します。
   */
  private setupEventListeners(): void {
    const emitter = this.core.eventEmitter;

    emitter.on(
      AgentEventType.TOOL_OUTPUT_UPDATE,
      (event: AgentToolOutputUpdateEvent) => {
        if (
          event.executionStartTime !== undefined &&
          !this.executionStartTimes.has(event.callId)
        ) {
          this.executionStartTimes.set(event.callId, event.executionStartTime);
        }
      },
    );

    emitter.on(AgentEventType.TOOL_RESULT, (event: AgentToolResultEvent) => {
      this.executionStartTimes.delete(event.callId);
    });

    emitter.on(
      AgentEventType.TOOL_WAITING_APPROVAL,
      (event: AgentApprovalRequestEvent) => {
        const fullDetails = {
          ...event.confirmationDetails,
          onConfirm: async (
            outcome: Parameters<ToolCallConfirmationDetails['onConfirm']>[0],
            payload?: Parameters<ToolCallConfirmationDetails['onConfirm']>[1],
          ) => {
            this.core.deletePendingApproval(event.callId);
            // Nudge the UI to re-render so the tool transitions visually
            // from Confirming → Executing without waiting for the first
            // real TOOL_OUTPUT_UPDATE from the tool's execution.
            //
            // 日本語
            // UI の再描画を促し、
            // ツールが最初の TOOL_OUTPUT_UPDATE を発行するのを待たず、
            // 表示を確認中から実行中へ切り替えます。
            this.core.eventEmitter.emit(AgentEventType.TOOL_OUTPUT_UPDATE, {
              subagentId: this.core.subagentId,
              round: event.round,
              callId: event.callId,
              outputChunk: '',
              timestamp: Date.now(),
            });
            await event.respond(outcome, payload);
            // When the user denies a tool, cancel the round immediately
            // so the agent doesn't waste a turn "acknowledging" the denial.
            //
            // 日本語
            // ユーザーがツールを拒否した場合は直ちにラウンドを中断します。
            // 拒否を了解した旨を応答するだけのターンをエージェントに使わせないためです。
            if (outcome === ToolConfirmationOutcome.Cancel) {
              this.cancelCurrentRound();
            }
          },
        } as ToolCallConfirmationDetails;

        this.core.setPendingApproval(event.callId, fullDetails);
      },
    );
  }
}

// Total on purpose: a new AgentTerminateMode has to pick a severity here,
// or `tsc` fails. `null` means "worded nowhere, or reported elsewhere" —
// GOAL never reaches this function, and a level on CANCELLED would
// double-report what cancelCurrentRound() already warned about.
//
// 日本語
// すべての値を対応表に入れます。新しい AgentTerminateMode が増えたら、ここで重大度を選びます。
// 追加しなければ tsc が失敗します。null は、文言がないか別の場所で報告することを表します。
// GOAL はこの関数に届きません。CANCELLED に重大度を設定すると、
// cancelCurrentRound() がすでに出した警告を重複して表示します。
const TERMINATE_MODE_LEVEL: Record<
  AgentTerminateMode,
  'warning' | 'error' | null
> = {
  [AgentTerminateMode.MAX_TURNS]: 'warning',
  [AgentTerminateMode.TIMEOUT]: 'warning',
  [AgentTerminateMode.ERROR]: 'error',
  [AgentTerminateMode.LOOP_DETECTED]: 'error',
  [AgentTerminateMode.GOAL]: null,
  [AgentTerminateMode.CANCELLED]: null,
  [AgentTerminateMode.SHUTDOWN]: null,
  [AgentTerminateMode.HOOK_STOPPED]: 'warning',
};

/**
 * Map a non-GOAL terminate mode to a visible status message for the UI,
 * or return null to suppress the message entirely. The wording is shared
 * with the non-interactive callers; only the severity is decided here.
 *
 * CANCELLED and SHUTDOWN have no wording, so they stay suppressed:
 * cancelCurrentRound() already emits its own warning, and SHUTDOWN is a
 * normal lifecycle end.
 *
 * 日本語
 * GOAL 以外の終了モードを UI のステータスメッセージに変換します。表示を省く場合は null を返します。
 * 文言は非対話の呼び出し側と共有し、ここで決めるのは重大度だけです。
 * CANCELLED と SHUTDOWN には文言がないため、ここでは表示しません。cancelCurrentRound() は独自に警告を出し、SHUTDOWN は通常のライフサイクル終了です。
 */
function terminateModeMessage(
  mode: AgentTerminateMode,
  loopType?: LoopType | null,
): { text: string; level: 'info' | 'warning' | 'error' } | null {
  const text = describeAgentTerminateReason(mode, loopType);
  const level = TERMINATE_MODE_LEVEL[mode];
  // Wording and severity live in different files; a mode missing either
  // stays silent rather than being guessed at.
  //
  // 日本語
  // 文言と重大度は別のファイルで決まります。
  // どちらかがないモードは、推測で表示せず省略します。
  if (!text || !level) return null;
  return { text, level };
}
