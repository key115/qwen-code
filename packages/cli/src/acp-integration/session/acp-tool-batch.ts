/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP セッションでモデルが要求した「ツール呼び出しの 1 バッチ」を実行する。
// コアの共有エージェントループ（agent-loop.ts の runBatch）と CoreToolScheduler を使い、
// スケジューラーの状態変化（validating → awaiting_approval → executing → success/error/cancelled）を
// ACP の `tool_call` / `tool_call_update` 更新に変換し、承認待ちを `session/request_permission` 要求に変換する。
// 主な呼び出し元: Session.ts の runSharedToolBatchUntracked()（`runAcpToolBatch(this.#toolBatchHost(), ...)`）。
// Session 側は AcpToolBatchHost インターフェースを実装したオブジェクト（#toolBatchHost()）を渡し、
// このファイルはセッション本体に直接依存しない（依存を最小限のインターフェースに絞る設計）。
// 【補足】重要な仕組み:
//   - ツールは専用の AbortController（tools）で動かすので、権限要求のキャンセルでバッチの残りだけを止められる。
//   - クライアントへの送信は emissions という Promise チェーンで直列化し、送信順序を保つ。
//   - キャンセルで期限切れになったバッチでも、完了済みの結果は回収・記録してモデルへ返す。
import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  AgentEventEmitter,
  ToolCallConfirmationDetails,
  ToolCallRequestInfo,
  ToolConfirmationPayload,
  ToolResultDisplay,
} from '@qwen-code/qwen-code-core';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { goalToolResultProvenance } from '@qwen-code/qwen-code-core/goals/goal-tool-result-provenance.js';
import type { ManagedRuntimeOutcomeUnknownError } from '@qwen-code/qwen-code-core/services/execution-environment.js';
import { createToolLifecycle } from '@qwen-code/qwen-code-core/telemetry/tool-lifecycle.js';
import {
  canonicalToolName,
  ToolNames,
} from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { enforceFunctionResponseBudget } from '@qwen-code/qwen-code-core/tools/tool-response-finalizer.js';
import {
  isShellProgressData,
  ToolConfirmationOutcome,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { USER_CANCEL_ABORT_REASON } from '@qwen-code/acp-bridge/bridgeTypes';
import {
  createSchedulerExecutor,
  type AgentLoopDuplicateState,
  type AgentLoopStopReason,
  type AgentLoopToolResult,
} from '@qwen-code/qwen-code-core/core/agent-loop.js';
import {
  createCancelledResponse,
  type ToolCall,
  type WaitingToolCall,
} from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import type { ToolExecutionStatus } from '@qwen-code/qwen-code-core/core/turn.js';
import type {
  AgentSideConnection,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionUpdate,
} from '@agentclientprotocol/sdk';
import type { Part } from '@google/genai';
import type { SharedLoopRound } from '../../ui/hooks/shared-loop-round.js';
import type { ToolCallEmitter } from './emitters/tool-call-emitter.js';
import type { MessageEmitter } from './emitters/MessageEmitter.js';
import {
  buildPermissionRequestContent,
  interactionMetaFields,
  resolvePermissionOutcome,
  toPermissionOptions,
  type PermissionPersistencePolicy,
} from './permissionUtils.js';
import { SubAgentTracker } from './SubAgentTracker.js';
import type { SessionContext } from './types.js';

const debugLogger = createDebugLogger('ACP_TOOL_BATCH');
// 【補足】AsyncLocalStorage は非同期処理の流れに沿って値を引き継ぐ仕組み（Java の ThreadLocal に近いが、
// await をまたいでも同じ「非同期コンテキスト」なら値が見える）。バッチ終了（closed）後に遅れて送る
// ツール更新をこのコンテキスト内で実行し、Session.ts の sendUpdate() が `getStore()` で
// 「遅延送信のツール更新」と判別できるようにする（セッション終了後なら送信を捨てる等）。
export const deferredToolUpdateContext = new AsyncLocalStorage<true>();

/** A Session Workflow plan an `exit_plan_mode` approval carries. （`exit_plan_mode` の承認が運ぶ Session Workflow のプラン情報） */
// 【補足】revision はプランの ID と元のツール呼び出し ID、generation は世代番号。承認時点から
// プランが更新されていないか（古くなっていないか）を host.isTodoPlanApprovalStale() で確認するのに使う。
export interface TodoPlanApproval {
  revision: { planId: string; sourceCallId: string };
  generation: number;
}

/** What a tool batch needs of the ACP session. （ツールバッチが ACP セッションに求める機能） */
// 【補足】Session.ts の #toolBatchHost() がこのインターフェースを実装して渡す。
// テストではモックを渡して、セッション全体を作らずにバッチ処理を検証できる。
export interface AcpToolBatchHost {
  readonly ctx: SessionContext;
  readonly client: AgentSideConnection;
  readonly toolCallEmitter: ToolCallEmitter;
  readonly messageEmitter: MessageEmitter;
  /**
   * The session's trusted live tool instances — `capture_screen_context` and
   * the five live-task tools (`list_threads`, `read_thread`, `wait_threads`,
   * `send_message_to_thread`, `create_thread`) — trusted by instance identity,
   * so a same-named tool inherits none of it. `speak_to_user` is not in the
   * set: it stays on the permission flow so a user's deny / ask rule applies.
   *
   * 日本語
   * セッションが信頼するライブツールのインスタンス — `capture_screen_context` と 5 つのライブタスク用ツール
   * （`list_threads`, `read_thread`, `wait_threads`, `send_message_to_thread`, `create_thread`）—
   * をインスタンスの同一性で判定するので、同じ名前の別ツールはこの信頼を一切引き継がない。
   * `speak_to_user` はこの集合に含まれない: ユーザーの deny / ask ルールが適用されるよう、権限フローに残す。
   * 【補足】名前ではなくオブジェクト参照で判定するのは、MCP サーバー等が同名ツールを登録して
   * 承認を回避するのを防ぐため【推測】。メソッド名の後の `?` は「実装しなくてもよい」任意メソッド。
   */
  isTrustedLiveTool?(tool: unknown): boolean;
  /**
   * The session's read-only response to a request that reached approval:
   * the call is refused with this message; no `session/request_permission`
   * leaves the session. Omit for ordinary sessions.
   *
   * 日本語
   * 承認が必要になった要求に対する、読み取り専用セッションの応答: 呼び出しはこのメッセージで拒否され、
   * `session/request_permission` はセッションの外へ送られない。通常のセッションでは省略する。
   */
  readonly readOnlyRefusalMessage?: string;
  sendUpdate(update: SessionUpdate): Promise<void>;
  /** `session/request_permission`, one at a time. （`session/request_permission` を 1 件ずつ送る） */
  requestPermission(
    params: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse>;
  readonly permissionPersistencePolicy?: PermissionPersistencePolicy;
  sendModeUpdate(): Promise<void>;
  /** A tool entered plan mode. （ツールがプランモードに入った） */
  onPlanModeEntered(): void;
  /** The plan an `exit_plan_mode` approval would carry now. （今 `exit_plan_mode` を承認した場合に運ばれるプラン） */
  todoPlanApproval(): TodoPlanApproval | undefined;
  // 【補足】承認時に記録したプランが、その後のプラン更新で古くなったかを判定する。
  isTodoPlanApprovalStale(approval: TodoPlanApproval): boolean;
  /** A `todo_write` call settled. （`todo_write` 呼び出しが確定（完了・失敗・キャンセル）した） */
  onTodoWriteSettled(
    status: 'success' | 'error' | 'cancelled',
    resultDisplay: unknown,
  ): void;
  /** A `send_message` call to an agent started; returns its settle. （エージェントへの `send_message` 呼び出しが始まった。完了時に呼ぶ関数を返す） */
  continueRelatedAgent(
    args: Record<string, unknown>,
  ): ((succeeded: boolean) => void) | undefined;
  // 【補足】権限プロンプト時にターミナルへ送る制御シーケンス（通知音やタイトル変更など【推測】）をクライアントへ中継する。
  sendTerminalSequence(terminalSequence: string): void;
  /** The session's own refusal of a call, e.g. a Goal tool it cannot own. （セッション独自の呼び出し拒否。例: セッションが所有できない Goal ツール。拒否理由の文字列を返す） */
  refuseToolCall(request: ToolCallRequestInfo): string | undefined;
}

// 【補足】runAcpToolBatch() の戻り値。parts はモデルへ返す関数応答（functionResponse）の Part 配列。
export interface AcpToolBatchResult {
  parts: Part[];
  stop?: AgentLoopStopReason;
  /** The hook reason to show, including when a tool also ended the turn. （表示するフックの停止理由。ツールがターンを終わらせた場合も含む） */
  hookStopReason?: string;
  /** A permission request was cancelled: the turn stops after the batch. （権限要求がキャンセルされた: バッチの後でターンを止める） */
  stopAfterPermissionCancel: boolean;
  /** Every result of the batch, in request order. （バッチの全結果。要求順） */
  results: AgentLoopToolResult[];
}

// 【補足】ツール呼び出し 1 件（callId 単位）の進行状態。主なフィールド:
// - lifecycle: テレメトリ用のライフサイクル記録器（todo_write では作らない）。
// - execution / runtimeSettled: 実行結果のステータス・所要時間と、マネージドランタイムでの実行完了フラグ。
// - approvalModeAtStart: 開始時の承認モード（プランモードの出入りを検出するため）。
// - settleRelatedAgent: send_message でエージェントを継続させた場合の完了通知関数。
// - invocation / cleanupTracker: Agent ツールのサブエージェント追跡（SubAgentTracker）とその解除関数。
// - readySent: サブエージェントのセッション準備完了通知を送信済みか。
// - settled: 結果を確定済みか（二重確定防止）。
interface CallState {
  name: string;
  lifecycle?: ReturnType<typeof createToolLifecycle>;
  execution?: { status: ToolExecutionStatus; durationMs: number };
  runtimeSettled?: boolean;
  approvalModeAtStart?: ApprovalMode;
  settleRelatedAgent?: (succeeded: boolean) => void;
  invocation?: unknown;
  cleanupTracker?: () => void;
  readySent?: boolean;
  settled?: boolean;
  todoPlanApproval?: TodoPlanApproval;
  /** The approval changed the approval mode; the client hears before the start. （承認で承認モードが変わった。クライアントには開始より前に知らせる） */
  modeUpdateBeforeStart?: boolean;
  /** Why the session cancelled the call, shown on its card. （セッションが呼び出しをキャンセルした理由。ツールカードに表示される） */
  cancelMessage?: string;
}

/**
 * Runs one tool batch of an ACP prompt turn on the shared loop's batch, in
 * the `runAgentLoop` call of the round that requested it: one
 * `CoreToolScheduler` for the whole batch, whose state changes become ACP
 * `tool_call` updates and whose approvals become `session/request_permission`
 * requests.
 *
 * 日本語
 * ACP のプロンプトターンにおけるツールバッチ 1 つを、共有ループのバッチ実行として、それを要求したラウンドの
 * `runAgentLoop` 呼び出しの中で実行する。バッチ全体で 1 つの `CoreToolScheduler` を使い、その状態変化は
 * ACP の `tool_call` 更新に、承認待ちは `session/request_permission` 要求になる。
 * 【補足】処理の流れ:
 * 1. ツール用 AbortController を作り、ターンの中断シグナルと連動させる。
 * 2. options.loop.runBatch() にスケジューラー実行器（createSchedulerExecutor）を渡して実行する。
 *    実行器からのコールバック（onToolCallsUpdate / outputUpdateHandler / started / settle 等）で
 *    クライアントへの更新と権限要求を行う。
 * 3. キャンセルで期限切れになった場合は、完了済みの結果だけを集め、出力予算を適用し、記録して返す。
 * 4. 通常終了なら承認処理と送信キューの完了を待ってから結果を返す。
 * 5. finally で、未完了の関連エージェント通知とサブエージェント追跡を片付ける。
 */
export async function runAcpToolBatch(
  host: AcpToolBatchHost,
  options: {
    requests: ToolCallRequestInfo[];
    /** The loop call of the round that requested `requests`. （`requests` を要求したラウンドのループ呼び出し） */
    loop: Pick<SharedLoopRound, 'runBatch'>;
    signal: AbortSignal;
    duplicates: AgentLoopDuplicateState;
    onFullTurnModel?: (model: string) => boolean;
    onShellMovable?: (
      callId: string,
      promote: AbortController | undefined,
    ) => void;
    onCallSettled?: (
      callId: string,
      status: AgentLoopToolResult['status'],
    ) => void;
  },
): Promise<AcpToolBatchResult> {
  const { config } = host.ctx;
  const batchCallIds = new Set(options.requests.map(({ callId }) => callId));
  const { signal } = options;
  // 【補足】managed = ツールを外部のマネージド実行環境（ランタイム）で動かすモードか。その場合は
  // ランタイム側の実行完了を待つ仕組み（getPendingToolSettlement）を追加で使う。
  const managed = config.getSessionExecutionEngine?.() === 'managed';
  // Tools run under their own signal, so a cancelled permission request can
  // stop the rest of the batch without cancelling the turn.
  // ツールは専用のシグナルで動くので、権限要求がキャンセルされたとき、ターン自体はキャンセルせずに
  // バッチの残りだけを止められる。
  const tools = new AbortController();
  const abortTools = () => tools.abort(signal.reason);
  if (signal.aborted) abortTools();
  else signal.addEventListener('abort', abortTools, { once: true });

  // 【補足】closed: バッチが終了（または打ち切り）済みで、通常の更新はもう送らない状態。
  // drainCompletedUpdates: 終了後でも「完了したツールカード」の更新だけは送り切るモード。
  // stopBatch(): 権限キャンセル等でバッチの残りのツールを止める（ターンはバッチ後に停止）。
  let stopAfterPermissionCancel = false;
  let closed = false;
  let drainCompletedUpdates = false;
  const stopBatch = () => {
    if (closed) return;
    stopAfterPermissionCancel = true;
    tools.abort(USER_CANCEL_ABORT_REASON);
  };

  // A completed card can drain after cancellation without delaying the turn.
  // 完了したカードは、ターンを遅らせることなくキャンセル後に送り切ることができる。
  // 【補足】emit() は送信タスクを emissions（Promise チェーン）の末尾に繋ぎ、送信順序を保証する。
  // 失敗してもログに残すだけでチェーンは途切れない。deliverAfterClose=true のタスクは、
  // バッチ終了後でも drainCompletedUpdates が立っていれば deferredToolUpdateContext 内で送られる。
  let emissions = Promise.resolve();
  const emit = (
    task: () => Promise<unknown> | unknown,
    what: string,
    deliverAfterClose = false,
  ) => {
    emissions = emissions.then(async () => {
      if (closed && !(drainCompletedUpdates && deliverAfterClose)) return;
      try {
        await (closed ? deferredToolUpdateContext.run(true, task) : task());
      } catch (error) {
        debugLogger.debug(`Failed to emit ${what}`, error);
      }
    });
  };

  // 【補足】states: callId → CallState。stateOf() は無ければ作成して返す（todo_write 以外は
  // テレメトリ用ライフサイクルも作る）。latest: callId → スケジューラーが通知した最新の ToolCall。
  // runningRuntimeCalls / runtimeSettlement: マネージドランタイムで実行中の呼び出しと、全件完了を待つ Promise。
  // answered: 承認処理を開始済みの confirmationDetails（WeakSet なので参照が消えれば自動で GC される）。
  const states = new Map<string, CallState>();
  const stateOf = (request: ToolCallRequestInfo): CallState => {
    let state = states.get(request.callId);
    if (!state) {
      state = {
        name: request.name,
        ...(canonicalToolName(request.name) === ToolNames.TODO_WRITE
          ? {}
          : {
              lifecycle: createToolLifecycle(
                config,
                request.callId,
                request.name,
              ),
            }),
      };
      states.set(request.callId, state);
    }
    state.name = request.name;
    return state;
  };
  const latest = new Map<string, ToolCall>();
  const runningRuntimeCalls = new Set<string>();
  let runtimeSettlement: Promise<void> | undefined;
  let resolveRuntimeSettlement: (() => void) | undefined;
  let runtimeBatchError: ManagedRuntimeOutcomeUnknownError | undefined;
  const answered = new WeakSet<ToolCallConfirmationDetails>();
  // The scheduler runs the batch from the last answer's `onConfirm`, so an
  // approval runs beside the updates, not in their queue.
  // スケジューラーは最後の回答の `onConfirm` からバッチを実行するので、承認処理は更新キューの中ではなく、
  // その横で（並行して）実行される。
  // 【補足】承認処理を emissions に直接繋ぐと、承認の中で起きるツール実行の更新がそのキューの後ろで待ち、
  // デッドロックし得るため、別の集合 approvals で管理する【推測】。
  const approvals = new Set<Promise<void>>();

  // 【補足】Agent ツール（サブエージェント起動）の呼び出しなら、その invocation の eventEmitter に
  // SubAgentTracker を取り付け、サブエージェント内部のツール呼び出し等を親クライアントへ転送する。
  // 同じ invocation に二重登録しないよう state.invocation で判定し、invocation が変わったら古い追跡を解除する。
  // サブエージェント内の権限要求がキャンセルされたら stopBatch() でバッチを止める。
  const trackAgent = (call: ToolCall, state: CallState) => {
    if (
      canonicalToolName(call.request.name) !== ToolNames.AGENT ||
      !('invocation' in call) ||
      !call.invocation ||
      state.invocation === call.invocation
    ) {
      return;
    }
    state.cleanupTracker?.();
    state.invocation = call.invocation;
    const eventEmitter = (
      call.invocation as { eventEmitter?: AgentEventEmitter }
    ).eventEmitter;
    if (!eventEmitter) return;
    const tracker = new SubAgentTracker(
      host.ctx,
      host.client,
      call.request.callId,
      (call.request.args['subagent_type'] as string) ?? '',
      stopBatch,
      (params, requestSignal) => host.requestPermission(params, requestSignal),
      host.permissionPersistencePolicy,
    );
    const cleanups = tracker.setup(eventEmitter, tools.signal);
    state.cleanupTracker = () => cleanups.forEach((cleanup) => cleanup());
  };

  // 【補足】キャンセル理由を記録したうえで、スケジューラーへ Cancel の確認結果を返す。
  const cancel = (
    state: CallState,
    details: ToolCallConfirmationDetails,
    cancelMessage: string,
  ) => {
    state.cancelMessage = cancelMessage;
    return details.onConfirm(ToolConfirmationOutcome.Cancel, { cancelMessage });
  };

  // 【補足】承認待ち（awaiting_approval）になったツール呼び出しの権限要求処理。手順:
  // 1. 既に中断済み、または対象の確認内容が最新でなければ何もしない。
  // 2. exit_plan_mode なら現在のプラン情報（todoPlanApproval）を `_meta.qwenTodoApproval` に載せる。
  // 3. host.requestPermission() でクライアントへ `session/request_permission` を送り、応答を待つ。
  //    失敗したらバッチを止めてキャンセル（plan 終了の承認なら専用メッセージ）。
  // 4. 承認中にプランが古くなっていた / ユーザーがキャンセルした場合もバッチを止めてキャンセル。
  // 5. 「今回だけ許可してデフォルトモードへ切替」なら承認モードを DEFAULT にしてモード更新を送る。
  // 6. 編集系ツールで「常に許可」なら、開始前にモード更新を送る印を付ける（承認モードが変わるため）。
  // 7. details.onConfirm() でスケジューラーへ結果（と回答 answers 等のペイロード）を返す。
  const approve = async (call: WaitingToolCall, state: CallState) => {
    const details = call.confirmationDetails;
    const { request, tool, invocation } = call;
    const current = latest.get(request.callId);
    if (
      tools.signal.aborted ||
      current?.status !== 'awaiting_approval' ||
      current.confirmationDetails !== details
    ) {
      return;
    }
    const isExitPlanMode = request.name === ToolNames.EXIT_PLAN_MODE;
    const todoPlanApproval = isExitPlanMode
      ? host.todoPlanApproval()
      : undefined;
    const permissionOptions = toPermissionOptions(
      details,
      false,
      host.permissionPersistencePolicy,
    );
    const offeredOptions = permissionOptions.map((option) => ({ ...option }));
    const params: RequestPermissionRequest = {
      sessionId: host.ctx.sessionId,
      options: permissionOptions,
      toolCall: {
        toolCallId: request.callId,
        status: 'pending',
        title: invocation.getDescription(),
        content: buildPermissionRequestContent(details),
        locations: invocation.toolLocations(),
        kind: host.toolCallEmitter.mapToolKind(tool.kind, request.name),
        rawInput: request.args,
        _meta: {
          toolName: request.name,
          ...interactionMetaFields(details),
          ...(todoPlanApproval
            ? { qwenTodoApproval: todoPlanApproval.revision }
            : {}),
        },
      },
    };

    let output: RequestPermissionResponse & {
      answers?: Record<string, string>;
      expectedPlanExecutionMode?: string;
    };
    let outcome: ToolConfirmationOutcome;
    try {
      output = await host.requestPermission(params, tools.signal);
      outcome = resolvePermissionOutcome(output, offeredOptions);
    } catch (error) {
      // An aborted batch cancels the call itself.
      // 中断されたバッチでは、呼び出しのキャンセルはバッチ側が自ら行う。
      if (tools.signal.aborted) return;
      debugLogger.error(
        `Permission request failed for tool ${request.name}:`,
        error,
      );
      // Stopped first, so the calls already approved do not run either.
      // 先にバッチを止めるので、既に承認済みの呼び出しも実行されない。
      stopBatch();
      await cancel(
        state,
        details,
        isExitPlanMode
          ? 'The host could not present plan-exit approval. Plan mode remains active; use the host mode selector or /plan exit to leave plan mode.'
          : `Permission request failed for "${request.name}": ${
              error instanceof Error ? error.message : String(error)
            }`,
      );
      return;
    }
    if (tools.signal.aborted) return;
    if (todoPlanApproval && host.isTodoPlanApprovalStale(todoPlanApproval)) {
      stopBatch();
      await cancel(
        state,
        details,
        'Plan approval is stale because its Session Workflow revision changed. No action was taken.',
      );
      return;
    }
    if (outcome === ToolConfirmationOutcome.Cancel) {
      stopBatch();
      await cancel(
        state,
        details,
        `Tool "${request.name}" was canceled by the user.`,
      );
      return;
    }
    state.todoPlanApproval = todoPlanApproval;
    const payload: ToolConfirmationPayload = {
      answers: output.answers,
      ...(output.expectedPlanExecutionMode !== undefined
        ? { expectedPlanExecutionMode: output.expectedPlanExecutionMode }
        : {}),
    };
    if (outcome === ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault) {
      outcome = ToolConfirmationOutcome.ProceedOnce;
      config.setApprovalMode(ApprovalMode.DEFAULT);
      await host.sendModeUpdate();
      if (tools.signal.aborted) return;
    }
    state.modeUpdateBeforeStart =
      details.type === 'edit' &&
      outcome === ToolConfirmationOutcome.ProceedAlways;
    await details.onConfirm(outcome, payload);
  };

  // 【補足】ツールの実行開始時（スケジューラーの onToolExecutionStarted）の処理: 開始時の承認モードを記録し、
  // send_message なら関連エージェントの継続を開始し、必要ならモード更新 → ツール開始（in_progress）→
  // ライフサイクル開始の順でクライアントへ送る。
  const started = (callId: string, startedAt: number) => {
    const call = latest.get(callId);
    if (!call) return;
    if (managed) runningRuntimeCalls.add(callId);
    const state = stateOf(call.request);
    state.approvalModeAtStart = config.getApprovalMode();
    if (canonicalToolName(call.request.name) === ToolNames.SEND_MESSAGE) {
      state.settleRelatedAgent = host.continueRelatedAgent(call.request.args);
    }
    if (state.modeUpdateBeforeStart) {
      state.modeUpdateBeforeStart = false;
      emit(() => host.sendModeUpdate(), 'mode update');
    }
    emit(
      () =>
        host.toolCallEmitter.emitStart({
          callId,
          toolName: call.request.name,
          args: call.request.args,
          status: 'in_progress',
          startedAt: call.startTime ?? startedAt,
        }),
      'tool start update',
    );
    const lifecycle = state.lifecycle?.start(startedAt, call.request.name);
    if (lifecycle) {
      emit(() => host.toolCallEmitter.emitLifecycle(lifecycle), 'lifecycle');
    }
  };

  // 【補足】マネージドランタイム用: 実行中の呼び出しがすべて完了するまで待つ Promise を返す。
  // 実行中が無ければ、記録済みのランタイムエラーがあれば reject、無ければ undefined（待つ必要なし）。
  // markRuntimeCallSettled() は 1 件完了ごとに呼ばれ、最後の 1 件で待機中の Promise を解決する。
  const getPendingToolSettlement = () => {
    if (runningRuntimeCalls.size === 0) {
      return runtimeBatchError && Promise.reject(runtimeBatchError);
    }
    runtimeSettlement ??= new Promise<void>((resolve) => {
      resolveRuntimeSettlement = resolve;
    });
    return runtimeSettlement.then(() => {
      if (runtimeBatchError) throw runtimeBatchError;
    });
  };

  const markRuntimeCallSettled = (callId: string) => {
    runningRuntimeCalls.delete(callId);
    if (runningRuntimeCalls.size !== 0) return;
    resolveRuntimeSettlement?.();
    runtimeSettlement = undefined;
    resolveRuntimeSettlement = undefined;
  };

  // 【補足】ツール呼び出しの結果確定処理（1 回だけ）。主な処理:
  // - 呼び出し元への完了通知（onCallSettled）、関連エージェントの完了通知、サブエージェント追跡の解除。
  // - todo_write なら host.onTodoWriteSettled()（Todo Stop Guard 等への通知）。
  // - enter/exit_plan_mode で承認モードが実際に変わったらモード更新を送る。
  // - ビジョンブリッジの通知があればエージェントメッセージとして送る。
  // - 実行されなかった呼び出し（拒否・キャンセル等）はエラー更新、実行されたものは結果更新を送る。
  const settle = ({
    request,
    response,
    status,
    startTime,
  }: Pick<ToolCall, 'request' | 'startTime'> & {
    response: ToolCallResponseLike;
    status: AgentLoopToolResult['status'];
  }) => {
    const state = stateOf(request);
    if (state.settled) return;
    state.settled = true;
    if (batchCallIds.has(request.callId)) {
      options.onCallSettled?.(request.callId, status);
    }
    state.settleRelatedAgent?.(status === 'success');
    state.cleanupTracker?.();
    const isTodoWrite =
      canonicalToolName(request.name) === ToolNames.TODO_WRITE;
    if (isTodoWrite) {
      host.onTodoWriteSettled(status, response.resultDisplay);
    }
    const planModeChanged =
      status === 'success' &&
      (request.name === ToolNames.ENTER_PLAN_MODE ||
        request.name === ToolNames.EXIT_PLAN_MODE) &&
      state.approvalModeAtStart !== undefined &&
      config.getApprovalMode() !== state.approvalModeAtStart;
    if (planModeChanged) {
      if (config.getApprovalMode() === ApprovalMode.PLAN) {
        host.onPlanModeEntered();
      }
      emit(() => host.sendModeUpdate(), 'mode update');
    }
    if (response.visionBridgeNotice) {
      const notice = response.visionBridgeNotice;
      emit(
        () => host.messageEmitter.emitAgentMessage(notice),
        'vision bridge notice',
      );
    }
    const lifecycle = state.lifecycle?.finish(
      status,
      state.execution?.status ?? 'not_started',
      state.execution?.durationMs,
    );
    if (lifecycle) {
      emit(
        () => host.toolCallEmitter.emitLifecycle(lifecycle),
        'lifecycle',
        true,
      );
    }
    const executed = response.executionStatus !== 'not_started';
    if (!executed && !isTodoWrite) {
      emit(
        () =>
          host.toolCallEmitter.emitError(
            request.callId,
            request.name,
            response.error ??
              new Error(
                state.cancelMessage ??
                  responseErrorText(response.responseParts),
              ),
          ),
        'tool error update',
        true,
      );
      return;
    }
    const durationMs =
      startTime === undefined ? undefined : Date.now() - startTime;
    emit(
      () =>
        host.toolCallEmitter.emitResult({
          callId: request.callId,
          toolName: request.name,
          args: request.args,
          startedAt: startTime,
          durationMs,
          message: response.responseParts,
          resultDisplay: response.resultDisplay,
          error: response.error,
          success: status === 'success',
          artifacts: response.artifacts,
          persistedOutputFiles: response.persistedOutputFiles,
        }),
      'tool result update',
      // A todo result can publish a new plan revision, so it stays turn-scoped.
      // todo の結果は新しいプランのリビジョンを公開し得るので、ターンの範囲内に留める（バッチ終了後には送らない）。
      !isTodoWrite,
    );
  };

  // 【補足】スケジューラーが呼び出し一覧の状態変化を通知するたびに呼ばれる。状態ごとに:
  // - validating / scheduled / executing: Agent ツールなら追跡を付ける。シェルの実行中は
  //   「移動可能なシェル」として onShellMovable で呼び出し元（Session.ts の #trackMovableShell）へ伝える
  //   （ターン外でもコマンドを動かし続けられるようにする仕組み）。
  // - awaiting_approval: 同じ確認内容につき 1 回だけ approve() を起動する（失敗したらバッチを止める）。
  // - success / error / cancelled: settle() で確定する。
  const onToolCallsUpdate = (calls: ToolCall[]) => {
    if (closed && !drainCompletedUpdates) return;
    for (const call of calls) {
      latest.set(call.request.callId, call);
      const state = stateOf(call.request);
      switch (call.status) {
        case 'validating':
        case 'scheduled':
          trackAgent(call, state);
          break;
        case 'executing':
          trackAgent(call, state);
          if (
            batchCallIds.has(call.request.callId) &&
            !state.settled &&
            canonicalToolName(call.request.name) === ToolNames.SHELL
          ) {
            options.onShellMovable?.(
              call.request.callId,
              call.promoteAbortController,
            );
          }
          break;
        case 'awaiting_approval':
          trackAgent(call, state);
          if (!answered.has(call.confirmationDetails)) {
            answered.add(call.confirmationDetails);
            const approval = emissions
              .then(() => approve(call, state))
              .catch((error) => {
                if (closed) return;
                debugLogger.error(
                  `Approval of ${call.request.name} failed:`,
                  error,
                );
                // A call left awaiting would hold the batch open.
                // 承認待ちのまま放置された呼び出しがあると、バッチが終わらなくなる。
                stopBatch();
              });
            approvals.add(approval);
          }
          break;
        case 'success':
        case 'error':
        case 'cancelled':
          settle(call);
          break;
        default:
          break;
      }
    }
  };

  // 【補足】実行中ツールの途中出力の処理。Agent ツールのサブエージェントセッションが準備完了したら
  // 1 回だけ通知し、シェルの進捗データ（ハートビート）なら in_progress の更新として送る。
  // それ以外の途中出力はここでは送らない。これらは順序保証の不要な通知なので emit() を使わず直接送る【推測】。
  const outputUpdateHandler = (callId: string, chunk: ToolResultDisplay) => {
    const state = states.get(callId);
    if (!state || state.settled) return;
    if (
      canonicalToolName(state.name) === ToolNames.AGENT &&
      !state.readySent &&
      typeof chunk === 'object' &&
      chunk !== null &&
      'subagentSessionReady' in chunk &&
      chunk.subagentSessionReady === true
    ) {
      state.readySent = true;
      void host
        .sendUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: callId,
          _meta: { toolName: state.name, subagentSessionReady: true },
        })
        .catch((error) =>
          debugLogger.debug(`Subagent readiness update failed: ${error}`),
        );
    }
    if (!isShellProgressData(chunk)) return;
    void host
      .sendUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: callId,
        status: 'in_progress',
        _meta: { toolName: state.name, shellProgress: chunk },
      })
      .catch((error) =>
        debugLogger.debug(`Shell heartbeat update failed: ${error}`),
      );
  };

  // 【補足】results: 要求オブジェクト → 結果。共有ループの onToolResult で埋まる。
  // runBatch() には重複判定の状態・ツール用シグナル・スケジューラー実行器・起動前チェック
  // （beforeToolLaunch: 承認したプランが古くなっていたら起動しない）を渡す。
  // `...(cond && {...})` は cond が真のときだけプロパティを足す書き方。
  const results = new Map<ToolCallRequestInfo, AgentLoopToolResult>();
  try {
    const batch = await options.loop.runBatch({
      ...options.duplicates,
      toolSignal: tools.signal,
      ...(managed && { getPendingToolSettlement }),
      executor: createSchedulerExecutor(config, {
        onManagedRuntimeOutcomeUnknown: (error, callId) => {
          runtimeBatchError ??= error;
          closed = true;
          tools.abort(error);
          markRuntimeCallSettled(callId);
        },
        onToolCallsUpdate,
        outputUpdateHandler,
        onToolExecutionStarted: started,
        onToolExecutionSettled: (callId, status, durationMs) => {
          const state = states.get(callId);
          if (state) state.execution = { status, durationMs };
        },
        ...(managed && {
          getPendingToolSettlement,
          onManagedToolExecutionSettled: (callId) => {
            const state = states.get(callId);
            if (state) state.runtimeSettled = true;
            markRuntimeCallSettled(callId);
          },
        }),
        onToolResultFullTurnModel: options.onFullTurnModel,
        refuseToolCall: (request) => host.refuseToolCall(request),
        ...(host.isTrustedLiveTool && {
          isTrustedTool: (tool) => host.isTrustedLiveTool!(tool),
        }),
        ...(host.readOnlyRefusalMessage !== undefined && {
          readOnlyRefusalMessage: host.readOnlyRefusalMessage,
        }),
        onPermissionPromptTerminalSequence: (sequence) => {
          if (!closed) host.sendTerminalSequence(sequence);
        },
      }),
      beforeToolLaunch: (request) => {
        const approval = states.get(request.callId)?.todoPlanApproval;
        if (approval && host.isTodoPlanApprovalStale(approval)) {
          stopBatch();
          return false;
        }
        return true;
      },
      onToolResult: (result) => {
        results.set(result.request, result);
        if (result.origin === 'replayed' || result.origin === 'duplicate') {
          options.onCallSettled?.(result.request.callId, result.status);
          emitDuplicate(host, result, (task, what) => emit(task, what, true));
        }
      },
    });
    // A batch that settles after an abort still returns its recorded
    // responses. At the deadline the kernel returns without them, and an
    // approval promise may still be running the tool.
    // 中断後に確定したバッチも、記録済みの応答は返す。期限（deadline）に達した場合、カーネル（共有ループ）は
    // 応答なしで戻り、承認処理の Promise がまだツールを実行している可能性がある。
    if (batch.stop === 'cancelled' && batch.responses === undefined) {
      // Keep the per-call responses already available at the deadline.
      // The scheduler's final batch hooks and budget can still be pending.
      // 期限時点で既に得られている呼び出しごとの応答は保持する。
      // スケジューラーの最終バッチフックや出力予算の適用は、まだ保留中の可能性がある。
      // 【補足】以降の流れ: (1) 完了状態の呼び出しから結果を組み立てる（同じ callId は 1 回だけ）。
      // (2) 実行済みの呼び出しは LLM クライアントの recordCompletedToolCall() に記録する（完了したツール名や、
      //     プロジェクトのスキルファイルが書き換えられたかの追跡に使われる）。
      // (3) 出力予算を適用し、(4) チャット記録に保存し、(5) 完了カードの送り切りを許可して返す。
      const seen = new Set<string>();
      const completed: AgentLoopToolResult[] = [];
      for (const request of options.requests) {
        let result = results.get(request);
        if (!result && !seen.has(request.callId)) {
          const call = latest.get(request.callId);
          const state = states.get(request.callId);
          if (
            call?.status === 'success' ||
            call?.status === 'error' ||
            call?.status === 'cancelled'
          ) {
            result = {
              request,
              executionRequest: call.request,
              response: call.response,
              status: call.status,
              origin: 'executed',
            };
          } else if (call && state?.runtimeSettled && state.execution) {
            // The Runtime settled, but PostToolUse may still withhold its output.
            // ランタイムでの実行は完了したが、PostToolUse フックがまだ出力を保留しているかもしれない。
            // 【補足】そのため出力は使わず、「出力が準備できる前にターンがキャンセルされた」旨のキャンセル応答にする。
            result = {
              request,
              executionRequest: call.request,
              response: createCancelledResponse(
                call.request,
                'The turn was cancelled before the tool output was ready. Stop and await further instructions; do not retry.',
                state.execution.status,
              ),
              status: 'cancelled',
              origin: 'executed',
            };
          }
          if (result && result.response.executionStatus !== 'not_started') {
            const { name, args } = result.executionRequest;
            config.getLlmClient().recordCompletedToolCall(name, args);
          }
        }
        seen.add(request.callId);
        if (result) completed.push(result);
      }
      // Budget the saved results without waiting for output persistence.
      // 出力の永続化を待たずに、保存した結果に出力予算（ツール出力のバッチ合計上限）を適用する。
      const budgeted = enforceFunctionResponseBudget(
        completed.map(({ request, response, executionRequest }) => ({
          callId: request.callId,
          toolName: executionRequest.name,
          responseParts: response.responseParts,
          persistedOutputFiles: response.persistedOutputFiles,
          artifacts: response.artifacts,
        })),
        config.getToolOutputBatchBudget(),
        false,
        false,
      );
      const kept = completed.map((result, index) => {
        const { request, response, status, executionRequest } = result;
        const { responseParts } = budgeted[index];
        const call = latest.get(request.callId);
        if (call && states.get(request.callId)?.runtimeSettled) {
          settle({ ...call, status, response: { ...response, responseParts } });
        }
        config.getChatRecordingService()?.recordToolResult(
          responseParts,
          {
            callId: result.request.callId,
            status,
            resultDisplay: response.resultDisplay,
            persistedOutputFiles: response.persistedOutputFiles,
            artifacts: response.artifacts,
            error: response.error,
            errorType: response.errorType,
            executionStatus: response.executionStatus,
          },
          goalToolResultProvenance(executionRequest, responseParts),
        );
        return { ...result, response: { ...response, responseParts } };
      });
      drainCompletedUpdates = true;
      return {
        parts: budgeted.flatMap(({ responseParts }) => responseParts),
        stop: batch.stop,
        ...(batch.hookStopReason !== undefined
          ? { hookStopReason: batch.hookStopReason }
          : {}),
        stopAfterPermissionCancel,
        results: kept,
      };
    }
    if (
      !signal.aborted ||
      config.isEventBusAgentLoopEnabled?.('acp') !== true
    ) {
      await Promise.all(approvals);
    }
    await emissions;
    return {
      parts: batch.parts,
      stop: batch.stop,
      ...(batch.hookStopReason !== undefined
        ? { hookStopReason: batch.hookStopReason }
        : {}),
      stopAfterPermissionCancel,
      results: options.requests.flatMap(
        (request) => results.get(request) ?? [],
      ),
    };
  } finally {
    closed = true;
    resolveRuntimeSettlement?.();
    signal.removeEventListener('abort', abortTools);
    for (const state of states.values()) {
      if (!state.settled) state.settleRelatedAgent?.(false);
      state.cleanupTracker?.();
    }
  }
}

/** The error a response gives the model, for a call that has no `error`. （`error` を持たない呼び出しについて、応答がモデルに伝えるエラー文。functionResponse の error か output を探す） */
function responseErrorText(parts: readonly Part[]): string {
  for (const { functionResponse } of parts) {
    const response = functionResponse?.response;
    const text = response?.['error'] ?? response?.['output'];
    if (typeof text === 'string') return text;
  }
  return 'The tool call did not run.';
}

type ToolCallResponseLike = AgentLoopToolResult['response'] & {
  visionBridgeNotice?: string;
};

/** A replayed or repeated call id is answered without running, as a failure. （再生された / 重複した callId の呼び出しは、実行せずに失敗として応答する） */
// 【補足】todo_write の場合は ToolCallEmitter を通さず（プラン更新を発生させないため【推測】）、
// failed ステータスの tool_call_update を直接組み立てて送る。
function emitDuplicate(
  host: AcpToolBatchHost,
  { request, response }: AgentLoopToolResult,
  emit: (task: () => Promise<unknown>, what: string) => void,
): void {
  if (request.name === ToolNames.TODO_WRITE) {
    emit(
      () =>
        host.sendUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: response.callId,
          status: 'failed',
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: response.error?.message ?? String(response.resultDisplay),
              },
            },
          ],
          rawOutput: response.resultDisplay,
          _meta: { toolName: request.name, provenance: 'builtin' },
        }),
      'duplicate tool update',
    );
    return;
  }
  emit(
    () =>
      host.toolCallEmitter.emitResult({
        callId: response.callId,
        toolName: request.name,
        args: request.args,
        message: response.responseParts,
        resultDisplay: response.resultDisplay,
        error: response.error,
        success: false,
        artifacts: response.artifacts,
        persistedOutputFiles: response.persistedOutputFiles,
      }),
    'duplicate tool update',
  );
}
