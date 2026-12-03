/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tool-call lifecycle state and snapshot publishing.
 *
 * Tracks Validating → Scheduled → AwaitingApproval → Executing →
 * Success/Error/Cancelled and publishes snapshots for UI streaming.
 * Waiting calls carry `confirmationDetails` and a `correlationId` shared
 * with the CLI permission queue that resolves the user decision.
 *
 * 日本語
 * ツール呼び出しのライフサイクル状態の管理と、スナップショットの配信。
 *
 * Validating（検証中）→ Scheduled（予約済み）→ AwaitingApproval（承認待ち）→ Executing（実行中）→
 * Success / Error / Cancelled（成功・失敗・キャンセル）の遷移を追跡し、UI へのストリーミング用に
 * スナップショットを配信する。承認待ちの呼び出しは `confirmationDetails` と `correlationId` を持ち、
 * この ID は、ユーザーの判断を確定させる CLI 側の権限確認キューと共有される。
 *
 * 【補足】このファイルの役割: ToolCallStateManager は状態機械（state machine）として、各ツール呼び出しの
 * 現在状態を Map で保持し、状態が変わるたびに ToolCallSnapshotPublisher 経由で全呼び出しの一覧を配信する。
 * - 生成元: streaming/streaming-tool-executor.ts と packages/harness/core/src/codemode/scope.ts。
 * - 配信先: CLI の UI（ツール実行中の表示・承認ダイアログ）や SDK のイベントストリーム。
 * - 状態オブジェクトは不変（immutable）扱いで、遷移のたびにスプレッド構文で新しいオブジェクトを作って置き換える
 *   （React の UI が参照の変化で再描画を判断できるようにするため）。
 */

import {
  CoreToolCallStatus,
  ROOT_TOOL_CALL_SCOPE_ID,
  type ToolCall,
  type Status,
  type WaitingToolCall,
  type CompletedToolCall,
  type SuccessfulToolCall,
  type ErroredToolCall,
  type CancelledToolCall,
  type ScheduledToolCall,
  type ValidatingToolCall,
  type ExecutingToolCall,
  type ToolCallResponseInfo,
} from './types.js';
import type {
  ToolConfirmationOutcome,
  ToolResultDisplay,
  ToolStatusResult,
  AnyToolInvocation,
  AnyDeclarativeTool,
} from '../tools/tools.js';
import { buildToolStatusResult } from '../tools/tools.js';
import type { SerializableConfirmationDetails } from '../tools/confirmation-details.js';
import {
  isToolCallResponseInfo,
  toToolStatusSummary,
} from '../utils/tool-utils.js';
import { getDiffStatFromPatch } from '../tools/diffOptions.js';
import type { ToolCallSnapshotPublisher } from './tool-call-snapshot.js';
import { REJECT_MESSAGE } from '../protocol/transcript/message-utils.js';
import { runLogger } from '../utils/runLogger.js';

/**
 * Handler for terminal tool calls.
 * （終端状態（成功・失敗・キャンセル）に達したツール呼び出しを受け取るハンドラー）
 */
export type TerminalCallHandler = (call: CompletedToolCall) => void;

/**
 * Manages the state of tool calls.
 * Publishes state changes through ToolCallSnapshotPublisher.
 * （ツール呼び出しの状態を管理し、状態変化を ToolCallSnapshotPublisher 経由で配信する）
 */
export class ToolCallStateManager {
  // 【補足】内部状態:
  // - activeCalls: 進行中（および終端に達したが未確定）の呼び出し。キーは callId。
  // - _completedBatch: finalizeCall() で確定した終端状態の呼び出し。clearBatch() まで保持する。
  // - callOrder / nextCallOrder: 追加された順番。スナップショットをモデルの出力順に並べるために使う。
  // - monotonicStarts: 経過時間計測用の単調増加クロック（performance.now()）の開始値。
  private readonly activeCalls = new Map<string, ToolCall>();
  private _completedBatch: CompletedToolCall[] = [];
  private readonly callOrder = new Map<string, number>();
  private nextCallOrder = 0;
  private readonly monotonicStarts = new Map<string, number>();

  constructor(
    private readonly toolCallSnapshots: ToolCallSnapshotPublisher,
    private readonly toolCallScopeId: string = ROOT_TOOL_CALL_SCOPE_ID,
    private readonly onTerminalCall?: TerminalCallHandler,
  ) {}

  getToolCall(callId: string): ToolCall | undefined {
    return (
      this.activeCalls.get(callId) ||
      this._completedBatch.find((c) => c.request.callId === callId)
    );
  }

  /**
   * Directly adds a tool call to activeCalls.
   * The STE manages its own concurrency, so there is no queue layer.
   *
   * 日本語
   * ツール呼び出しを activeCalls に直接追加する。
   * 同時実行数は STE（StreamingToolExecutor）自身が管理するため、ここにはキューの層がない。
   */
  addActiveCall(call: ToolCall): void {
    if (!this.callOrder.has(call.request.callId)) {
      this.callOrder.set(call.request.callId, this.nextCallOrder++);
    }
    if (!this.monotonicStarts.has(call.request.callId)) {
      this.monotonicStarts.set(call.request.callId, performance.now());
    }
    this.activeCalls.set(call.request.callId, call);
    this.emitUpdate();
  }

  get isActive(): boolean {
    return this.activeCalls.size > 0;
  }

  get allActiveCalls(): ToolCall[] {
    return Array.from(this.activeCalls.values());
  }

  get activeCallCount(): number {
    return this.activeCalls.size;
  }

  get firstActiveCall(): ToolCall | undefined {
    return this.activeCalls.values().next().value;
  }

  /**
   * Updates the status of a tool call with specific auxiliary data required for certain states.
   *
   * 日本語
   * ツール呼び出しの状態を更新する。状態によっては、必要な補助データを一緒に渡す。
   * 【補足】TypeScript のオーバーロード宣言（Java のメソッドオーバーロードに近いが、実装は最後の 1 つだけ）。
   * 状態ごとに必要な data の型をコンパイル時に強制する。例: Success / Error は ToolCallResponseInfo 必須、
   * AwaitingApproval は correlationId と確認ダイアログの内容が必須。
   */
  updateStatus(
    callId: string,
    status: CoreToolCallStatus.Success,
    data: ToolCallResponseInfo,
  ): void;
  updateStatus(
    callId: string,
    status: CoreToolCallStatus.Error,
    data: ToolCallResponseInfo,
  ): void;
  updateStatus(
    callId: string,
    status: CoreToolCallStatus.AwaitingApproval,
    data: {
      correlationId: string;
      confirmationDetails: SerializableConfirmationDetails;
    },
  ): void;
  updateStatus(
    callId: string,
    status: CoreToolCallStatus.Cancelled,
    data: string | ToolCallResponseInfo,
  ): void;
  updateStatus(
    callId: string,
    status: CoreToolCallStatus.Executing,
    data?: Partial<ExecutingToolCall>,
  ): void;
  updateStatus(
    callId: string,
    status: CoreToolCallStatus.Scheduled | CoreToolCallStatus.Validating,
  ): void;
  updateStatus(callId: string, status: Status, auxiliaryData?: unknown): void {
    const call = this.activeCalls.get(callId);
    if (!call) return;
    // Completed calls can remain here until ordered result finalization. Late
    // output/PID updates must not restart their progress or heartbeat.
    // 完了した呼び出しは、順序どおりの結果確定までここに残ることがある。遅れて届いた出力や PID の更新で、
    // 進捗表示やハートビートを再開させてはならない（終端状態 → Executing への逆戻りを防ぐ）。
    if (this.isTerminalCall(call) && status === CoreToolCallStatus.Executing) {
      return;
    }

    const updatedCall = this.transitionCall(call, status, auxiliaryData);
    this.activeCalls.set(callId, updatedCall);

    this.emitUpdate();
  }

  // 【補足】終端状態に達した呼び出しを activeCalls から _completedBatch へ移し、onTerminalCall を通知する。
  // 観察者（observer）の例外は握りつぶしてログだけ出す（1 つの購読者の不具合で実行全体を止めないため）。
  finalizeCall(callId: string): void {
    const call = this.activeCalls.get(callId);
    if (!call) return;

    if (this.isTerminalCall(call)) {
      this._completedBatch.push(call);
      this.activeCalls.delete(callId);
      this.monotonicStarts.delete(callId);

      try {
        this.onTerminalCall?.(call);
      } catch (error) {
        runLogger.warn(
          '[ToolCallStateManager] terminal observer failed:',
          error,
        );
      }
      this.emitUpdate();
    }
  }

  // 【補足】承認ダイアログでユーザーが引数を編集した場合などに、引数と invocation を差し替える。
  updateArgs(
    callId: string,
    newArgs: Record<string, unknown>,
    newInvocation: AnyToolInvocation,
  ): void {
    const call = this.activeCalls.get(callId);
    if (!call || call.status === CoreToolCallStatus.Error) return;

    this.activeCalls.set(
      callId,
      this.patchCall(call, {
        request: { ...call.request, args: newArgs },
        invocation: newInvocation,
      }),
    );
    this.emitUpdate();
  }

  setOutcome(callId: string, outcome: ToolConfirmationOutcome): void {
    const call = this.activeCalls.get(callId);
    if (!call) return;

    this.activeCalls.set(callId, this.patchCall(call, { outcome }));
    this.emitUpdate();
  }

  // 【補足】確定済み＋進行中の全呼び出しを、追加順（callOrder）で並べた配列を返す。UI 表示の順序を安定させる。
  getSnapshot(): ToolCall[] {
    return [
      ...this._completedBatch,
      ...Array.from(this.activeCalls.values()),
    ].sort(
      (a, b) =>
        (this.callOrder.get(a.request.callId) ?? Number.MAX_SAFE_INTEGER) -
        (this.callOrder.get(b.request.callId) ?? Number.MAX_SAFE_INTEGER),
    );
  }

  clearBatch(): void {
    if (this._completedBatch.length === 0) return;
    for (const call of this._completedBatch) {
      this.callOrder.delete(call.request.callId);
    }
    this._completedBatch = [];
    this.resetCallOrderIfEmpty();
    this.emitUpdate();
  }

  /**
   * Clears all active calls. Used by the STE batch path to clean up
   * after the batch completes, since the STE manages its own lifecycle
   * and doesn't go through finalizeCall().
   *
   * 日本語
   * 進行中の呼び出しをすべて消去する。STE のバッチ経路が、バッチ完了後の後始末に使う。
   * STE は自分でライフサイクルを管理しており、finalizeCall() を通らないため。
   */
  clearActiveCalls(): void {
    if (this.activeCalls.size === 0) return;
    for (const callId of this.activeCalls.keys()) {
      this.callOrder.delete(callId);
      this.monotonicStarts.delete(callId);
    }
    this.activeCalls.clear();
    this.resetCallOrderIfEmpty();
    this.emitUpdate();
  }

  /**
   * 按调用 ID 移除退场批次的状态，不制造新的工具终态。
   * （退場するバッチの状態を呼び出し ID 単位で取り除く。新たな終端状態は作らない）
   */
  removeCalls(callIds: ReadonlySet<string>): void {
    let changed = false;
    for (const callId of callIds) {
      let removed = this.activeCalls.delete(callId);
      const completedLength = this._completedBatch.length;
      this._completedBatch = this._completedBatch.filter(
        (call) => call.request.callId !== callId,
      );
      if (this._completedBatch.length !== completedLength) removed = true;
      if (!removed) continue;
      changed = true;
      this.callOrder.delete(callId);
      this.monotonicStarts.delete(callId);
    }
    if (!changed) return;
    this.resetCallOrderIfEmpty();
    this.emitUpdate();
  }

  get completedBatch(): CompletedToolCall[] {
    return [...this._completedBatch];
  }

  // 【補足】現在のスナップショットを配信する。購読側の例外はログのみ（状態管理を壊さないため）。
  private emitUpdate() {
    const snapshot = this.getSnapshot();

    try {
      this.toolCallSnapshots.publishToolCallSnapshot({
        toolCalls: snapshot,
        toolCallScopeId: this.toolCallScopeId,
      });
    } catch (error) {
      runLogger.warn(
        '[ToolCallStateManager] snapshot observer failed:',
        error,
      );
    }
  }

  private resetCallOrderIfEmpty(): void {
    if (this.activeCalls.size === 0 && this._completedBatch.length === 0) {
      this.nextCallOrder = 0;
    }
  }

  private isTerminalCall(call: ToolCall): call is CompletedToolCall {
    const { status } = call;
    return (
      status === CoreToolCallStatus.Success ||
      status === CoreToolCallStatus.Error ||
      status === CoreToolCallStatus.Cancelled
    );
  }

  // 【補足】状態遷移の振り分け。補助データを実行時にも検証し、不正なら例外を投げる
  // （オーバーロードの型チェックはコンパイル時だけなので、unknown 経由の呼び出しに備える）。
  private transitionCall(
    call: ToolCall,
    newStatus: Status,
    auxiliaryData?: unknown,
  ): ToolCall {
    switch (newStatus) {
      case CoreToolCallStatus.Success: {
        if (!isToolCallResponseInfo(auxiliaryData)) {
          throw new Error(
            `Invalid data for 'success' transition (callId: ${call.request.callId})`,
          );
        }
        return this.toSuccess(call, auxiliaryData);
      }
      case CoreToolCallStatus.Error: {
        if (!isToolCallResponseInfo(auxiliaryData)) {
          throw new Error(
            `Invalid data for 'error' transition (callId: ${call.request.callId})`,
          );
        }
        return this.toError(call, auxiliaryData);
      }
      case CoreToolCallStatus.AwaitingApproval: {
        if (
          !auxiliaryData ||
          typeof auxiliaryData !== 'object' ||
          !('correlationId' in auxiliaryData) ||
          !('confirmationDetails' in auxiliaryData)
        ) {
          throw new Error(
            `Invalid data for 'awaiting_approval' transition (callId: ${call.request.callId})`,
          );
        }
        return this.toAwaitingApproval(
          call,
          auxiliaryData as {
            correlationId: string;
            confirmationDetails: SerializableConfirmationDetails;
          },
        );
      }
      case CoreToolCallStatus.Scheduled:
        return this.toScheduled(call);
      case CoreToolCallStatus.Cancelled: {
        if (
          typeof auxiliaryData !== 'string' &&
          !isToolCallResponseInfo(auxiliaryData)
        ) {
          throw new Error(
            `Invalid reason (string) or response for 'cancelled' transition (callId: ${call.request.callId})`,
          );
        }
        return this.toCancelled(call, auxiliaryData);
      }
      case CoreToolCallStatus.Validating:
        return this.toValidating(call);
      case CoreToolCallStatus.Executing: {
        if (
          auxiliaryData !== undefined &&
          !this.isExecutingToolCallPatch(auxiliaryData)
        ) {
          throw new Error(
            `Invalid patch for 'executing' transition (callId: ${call.request.callId})`,
          );
        }
        return this.toExecuting(call, auxiliaryData);
      }
      default: {
        // 【補足】網羅性チェック（exhaustiveness check）。Status に新しい値が増えて case が漏れると、
        // ここで never 型への代入がコンパイルエラーになり、追加忘れに気付ける。
        const exhaustiveCheck: never = newStatus;
        return exhaustiveCheck;
      }
    }
  }

  private isExecutingToolCallPatch(
    data: unknown,
  ): data is Partial<ExecutingToolCall> {
    // A partial can be an empty object, but it must be a non-null object.
    // 部分オブジェクト（Partial）は空でもよいが、null ではないオブジェクトである必要がある。
    return typeof data === 'object' && data !== null;
  }

  // --- Transition Helpers ---
  // --- 状態遷移のヘルパー ---

  /** Extracts `startTime` from a ToolCall if present, else undefined. （ToolCall に `startTime` があれば取り出し、無ければ undefined を返す） */
  private getStartTime(call: ToolCall): number | undefined {
    return 'startTime' in call ? call.startTime : undefined;
  }

  /**
   * Keep wall-clock timestamps for correlation, but measure elapsed time with
   * a monotonic clock. Clock corrections can make endTime - startTime differ.
   *
   * 日本語
   * 壁時計（wall-clock）のタイムスタンプは相関付けのために残しつつ、経過時間は単調増加クロック
   * （monotonic clock）で測る。システム時刻の補正（NTP 同期など）があると endTime - startTime が
   * 実際の経過時間とずれることがあるため。
   */
  private getTerminalTiming(call: ToolCall): {
    durationMs?: number;
    startTime?: number;
    endTime: number;
  } {
    const startTime = this.getStartTime(call);
    const endTime = Date.now();
    const monotonicStart = this.monotonicStarts.get(call.request.callId);
    return {
      durationMs:
        startTime !== undefined && monotonicStart !== undefined
          ? Math.max(0, Math.round(performance.now() - monotonicStart))
          : undefined,
      startTime,
      endTime,
    };
  }

  /**
   * Ensures the tool call has an associated tool and invocation before
   * transitioning to states that require them.
   *
   * 日本語
   * ツール定義と invocation が必要な状態へ遷移する前に、それらが存在することを保証する。
   * 【補足】戻り値型 `asserts call is ...` はアサーション関数（assertion function）の宣言で、
   * この呼び出しの後では call が tool と invocation を必ず持つ型として扱われる（例外を投げなければ）。
   */
  private validateHasToolAndInvocation(
    call: ToolCall,
    targetStatus: Status,
  ): asserts call is ToolCall & {
    tool: AnyDeclarativeTool;
    invocation: AnyToolInvocation;
  } {
    if (
      !('tool' in call && call.tool && 'invocation' in call && call.invocation)
    ) {
      throw new Error(
        `Invalid state transition: cannot transition to ${targetStatus} without tool/invocation (callId: ${call.request.callId})`,
      );
    }
  }

  private toSuccess(
    call: ToolCall,
    response: ToolCallResponseInfo,
  ): SuccessfulToolCall {
    this.validateHasToolAndInvocation(call, CoreToolCallStatus.Success);
    return {
      request: call.request,
      tool: call.tool,
      invocation: call.invocation,
      status: CoreToolCallStatus.Success,
      response,
      ...this.getTerminalTiming(call),
      outcome: call.outcome,
      toolCallScopeId: call.toolCallScopeId,
      planModeActive: call.planModeActive,
    };
  }

  private toError(
    call: ToolCall,
    response: ToolCallResponseInfo,
  ): ErroredToolCall {
    return {
      request: call.request,
      status: CoreToolCallStatus.Error,
      tool: 'tool' in call ? call.tool : undefined,
      response,
      ...this.getTerminalTiming(call),
      outcome: call.outcome,
      toolCallScopeId: call.toolCallScopeId,
      planModeActive: call.planModeActive,
    };
  }

  private toAwaitingApproval(
    call: ToolCall,
    data: {
      correlationId: string;
      confirmationDetails: SerializableConfirmationDetails;
    },
  ): WaitingToolCall {
    this.validateHasToolAndInvocation(
      call,
      CoreToolCallStatus.AwaitingApproval,
    );

    return {
      request: call.request,
      tool: call.tool,
      status: CoreToolCallStatus.AwaitingApproval,
      correlationId: data.correlationId,
      confirmationDetails: data.confirmationDetails,
      startTime: this.getStartTime(call),
      outcome: call.outcome,
      invocation: call.invocation,
      toolCallScopeId: call.toolCallScopeId,
      planModeActive: call.planModeActive,
    };
  }

  private toScheduled(call: ToolCall): ScheduledToolCall {
    this.validateHasToolAndInvocation(call, CoreToolCallStatus.Scheduled);
    return {
      request: call.request,
      tool: call.tool,
      status: CoreToolCallStatus.Scheduled,
      startTime: this.getStartTime(call),
      outcome: call.outcome,
      invocation: call.invocation,
      toolCallScopeId: call.toolCallScopeId,
      planModeActive: call.planModeActive,
    };
  }

  // 【補足】キャンセル状態を作る。reason が文字列（理由のみ）か、ToolCallResponseInfo（応答付き）かで分岐する。
  // 承認待ちで編集系ツールがキャンセルされた場合は、確認ダイアログに出していた差分（diff）情報を
  // toolUseResult として残し、UI が「何をしようとしていたか」を表示できるようにする。
  private toCancelled(
    call: ToolCall,
    reason: string | ToolCallResponseInfo,
  ): CancelledToolCall {
    const timing = this.getTerminalTiming(call);
    const tool = 'tool' in call ? call.tool : undefined;
    const invocation = 'invocation' in call ? call.invocation : undefined;

    let toolUseResult: ToolResultDisplay | ToolStatusResult | undefined =
      undefined;
    if (this.isWaitingToolCall(call)) {
      const details = call.confirmationDetails;
      if (
        details.type === 'edit' &&
        'fileDiff' in details &&
        'fileName' in details &&
        'filePath' in details &&
        'originalContent' in details &&
        'newContent' in details
      ) {
        toolUseResult = {
          fileDiff: details.fileDiff,
          fileName: details.fileName,
          filePath: details.filePath,
          originalContent: details.originalContent,
          newContent: details.newContent,
          // Derive stats from the patch if they aren't already present
          // 差分統計（追加・削除行数）が無ければパッチから算出する
          diffStat: details.diffStat ?? getDiffStatFromPatch(details.fileDiff),
        };
      }
    }

    if (isToolCallResponseInfo(reason)) {
      const finalResponse = { ...reason };
      finalResponse.toolUseResult ??=
        toolUseResult ??
        buildToolStatusResult(
          'cancelled',
          toToolStatusSummary(finalResponse.error?.message),
        );

      return {
        request: call.request,
        tool,
        invocation,
        status: CoreToolCallStatus.Cancelled,
        response: finalResponse,
        ...timing,
        outcome: call.outcome,
        toolCallScopeId: call.toolCallScopeId,
        planModeActive: call.planModeActive,
      };
    }

    return {
      request: call.request,
      tool,
      invocation,
      status: CoreToolCallStatus.Cancelled,
      response: {
        callId: call.request.callId,
        responseParts: [
          {
            functionResponse: {
              id: call.request.callId,
              name: call.request.originalRequestName ?? call.request.name,
              response: { output: REJECT_MESSAGE },
            },
          },
        ],
        resultDisplay: undefined,
        error: new Error(reason),
        errorType: undefined,
        contentLength: REJECT_MESSAGE.length,
        toolUseResult:
          toolUseResult ??
          buildToolStatusResult('cancelled', toToolStatusSummary(reason)),
      },
      ...timing,
      outcome: call.outcome,
      toolCallScopeId: call.toolCallScopeId,
      planModeActive: call.planModeActive,
    };
  }

  private isWaitingToolCall(call: ToolCall): call is WaitingToolCall {
    return call.status === CoreToolCallStatus.AwaitingApproval;
  }

  private patchCall<T extends ToolCall>(call: T, patch: Partial<T>): T {
    return { ...call, ...patch };
  }

  private toValidating(call: ToolCall): ValidatingToolCall {
    // Validating does not require invocation — it may not exist yet
    // when the STE path creates a pending placeholder before build().
    // Validating では invocation は不要。STE の経路では build() の前に保留中のプレースホルダーを作るため、
    // この時点ではまだ invocation が存在しないことがある。
    if (!('tool' in call && call.tool)) {
      throw new Error(
        `Invalid state transition: cannot transition to ${CoreToolCallStatus.Validating} without tool (callId: ${call.request.callId})`,
      );
    }
    return {
      request: call.request,
      tool: call.tool,
      status: CoreToolCallStatus.Validating,
      startTime: this.getStartTime(call),
      outcome: call.outcome,
      invocation: 'invocation' in call ? call.invocation : undefined,
      toolCallScopeId: call.toolCallScopeId,
      planModeActive: call.planModeActive,
    };
  }

  // 【補足】実行中状態への遷移。ライブ出力・PID・進捗などは、新しい値があればそれを、無ければ直前の値を引き継ぐ
  // （出力の更新だけ届いたときに PID などが消えないようにするため）。
  private toExecuting(call: ToolCall, data?: unknown): ExecutingToolCall {
    this.validateHasToolAndInvocation(call, CoreToolCallStatus.Executing);
    const execData = data as Partial<ExecutingToolCall> | undefined;
    const liveOutput =
      execData?.liveOutput ??
      ('liveOutput' in call ? call.liveOutput : undefined);
    const pid = execData?.pid ?? ('pid' in call ? call.pid : undefined);
    const progressMessage =
      execData?.progressMessage ??
      ('progressMessage' in call ? call.progressMessage : undefined);
    const progressPercent =
      execData?.progressPercent ??
      ('progressPercent' in call ? call.progressPercent : undefined);
    const progress =
      execData?.progress ?? ('progress' in call ? call.progress : undefined);
    const progressTotal =
      execData?.progressTotal ??
      ('progressTotal' in call ? call.progressTotal : undefined);
    const executionStartedAt =
      execData?.executionStartedAt ??
      ('executionStartedAt' in call ? call.executionStartedAt : Date.now());

    return {
      request: call.request,
      tool: call.tool,
      status: CoreToolCallStatus.Executing,
      startTime: this.getStartTime(call),
      outcome: call.outcome,
      invocation: call.invocation,
      liveOutput,
      pid,
      progressMessage,
      progressPercent,
      progress,
      progressTotal,
      executionStartedAt,
      toolCallScopeId: call.toolCallScopeId,
      planModeActive: call.planModeActive,
    };
  }
}
