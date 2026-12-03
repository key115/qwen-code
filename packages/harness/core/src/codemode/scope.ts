/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CodeMode スクリプト内の子ツール呼び出しを実際に実行する
// 「ツール実行スコープ」ToolExecutionScope を提供する。
// - 親（CodeMode ツール呼び出し）の待ち行列に再帰的に積むのではなく、専用の子スケジューラ
//   （StreamingToolExecutor、同時実行数 SCRIPT_LIMITS.concurrency）で実行する。
// - 各呼び出しは通常のツールと同じ権限チェック・フック（createToolPreExecutionGate）を通る。
// - 完了結果はツールごとの programmatic 契約（contracts.ts）で JSON 値に射影し、スクリプトの
//   Promise を解決/拒否する。同時に UI 用の子表示（CodeModeChildDisplay）やスナップショットを更新する。
// - close() で受け付けを締め切り、未決着の呼び出しを取り消して要約（ScopeSummary）を返す。
// 主な呼び出し元: host.ts の CodeModeHost（call / close / discardResult 等）、
// 生成は tools/code-mode.ts の execute()。
import { randomUUID } from 'node:crypto';
import { describeProgrammaticInput } from './tool-catalog.js';
import { snapshotCallArgs } from './call-args.js';
import { ToolErrorType } from '../tools/tool-error.js';
import type { ToolUseContext } from '../tools/tool-types.js';
import {
  codeModeChildStatus,
  type AnyDeclarativeTool,
  type CodeModeChildDisplay,
  type NewToolMessage,
  type ToolResult,
} from '../tools/tools.js';
import { StreamingToolExecutor } from '../tools/streaming-tool-executor.js';
import { createChildAbortController } from '../tools/abort-utils.js';
import {
  markFileStateResultPartial,
  markFileStateResultScriptOnly,
} from '../utils/fileStateCache.js';
import { runLogger } from '../utils/runLogger.js';
import { isRecord } from '../utils/markdownUtils.js';
import {
  programmaticErrorMessage,
  projectProgrammaticResult,
  readImageContract,
} from './contracts.js';
import {
  SCRIPT_LIMITS,
  ScriptToolError,
  type JsonObject,
  type JsonValue,
  type ProgrammaticContract,
  type ScriptCallSummary,
  type ScriptStatus,
} from './types.js';
import { ToolCallStateManager } from '../tool-executor/state-manager.js';
import {
  completedToolCallToResult,
  createToolExecuteCallback,
  createToolPreExecutionGate,
  convertToolResultToCompletedToolCall,
  LocalToolCallExecutor,
} from '../tool-executor/index.js';
import type {
  ToolExecutionResult,
  ToolGateOptions,
} from '../tool-executor/index.js';
import { CoreToolCallStatus } from '../tool-executor/types.js';
import { projectToolResultForHost } from '../engine/headless-projection.js';
import { formatUserRejection } from '../protocol/transcript/message-utils.js';

// 【補足】スコープ終了時の要約。calls=呼び出し要約、children=UI 用子表示、stopReason=停止理由、
// endsTurn=ターンを終了すべきか（子ツールの停止要求や未決着の呼び出しがあった場合）、
// newMessages=子ツールが会話に追加するメッセージ。
export interface ScopeSummary {
  calls: ScriptCallSummary[];
  children?: CodeModeChildDisplay[];
  stopReason?: string;
  endsTurn: boolean;
  newMessages: NewToolMessage[];
}
// 【補足】実行中の呼び出し 1 件。スクリプトに返す Promise の resolve/reject を保持する。
// contract を指定すると、ツール既定の programmatic 契約の代わりにそれを使う（画像読み込み用）。
interface PendingCall {
  summary: ScriptCallSummary;
  contract?: ProgrammaticContract;
  resolve(value: JsonValue): void;
  reject(error: ScriptToolError): void;
}

// 【補足】フック等で引数が書き換わったときに、要約の引数プレビューを作り直す。
function refreshArgs(
  summary: ScriptCallSummary,
  args: Record<string, unknown> | undefined,
): void {
  const preview = snapshotCallArgs(args ?? {});
  summary.args = preview.args;
  // Assigned even when undefined: a later snapshot may no longer be truncated.
  // undefined でも代入する: 後のスナップショットでは切り詰められていない可能性があるため。
  summary.argsTruncated = preview.argsTruncated;
}

/** Image blocks the script can pass to image(): MCP-style `content` entries or a projected image. （スクリプトが image() に渡せる画像ブロックの数: MCP 形式の `content` 内の項目、または射影済みの画像そのもの） */
function countImageBlocks(value: JsonValue): number {
  if (!isRecord(value)) return 0;
  if (value['type'] === 'image') return 1;
  const content = value['content'];
  return Array.isArray(content)
    ? content.filter((block) => isRecord(block) && block['type'] === 'image')
        .length
    : 0;
}

const RETIRED_TOOL_MESSAGE = 'Tool is no longer available';

// A tool that left the registry cannot come back within this script, so the
// denial is tagged as unavailable rather than a retryable execution failure.
// レジストリから外れたツールはこのスクリプト中に復活しないので、拒否は再試行可能な
// 実行失敗ではなく「利用不可（unavailable）」として印を付ける。
const UNAVAILABLE_DENIAL = {
  status: 'denied',
  error: new Error(RETIRED_TOOL_MESSAGE),
  errorType: ToolErrorType.TOOL_NOT_REGISTERED,
} as const;

/**
 * Runs a script's tool calls on a child scheduler, never a recursive
 * submission to the waiting parent queue, and projects each final result
 * through the tool's programmatic contract.
 *
 * 日本語
 * スクリプトのツール呼び出しを子スケジューラ上で実行する（待機中の親キューへ再帰的に投入する
 * ことは決してない）。各最終結果はツールの programmatic 契約を通して射影する。
 * 【補足】親キューに積むと、CodeMode 呼び出し自身が完了待ちでキューを塞いでいるためデッドロック
 * しうる。そのため独立した StreamingToolExecutor を持つ。
 */
export class ToolExecutionScope {
  // 【補足】主なフィールド:
  // tools=開始時に固定した呼び出し可能ツール, signal/controller=スコープ全体の中断,
  // executor=子スケジューラ, drain=executor の結果を読み切る Promise, pending=未決着の呼び出し,
  // calls=全呼び出しの要約, projectedResults=射影済みの値 → 元結果（discardResult 用、WeakMap）,
  // childDisplays=UI 用の子表示, state=open → closing → closed の状態遷移,
  // authorizing/executing=権限確認中・実行中の数（承認待ち判定に使う）。
  readonly tools: ReadonlyMap<string, AnyDeclarativeTool>;
  readonly signal: AbortSignal;
  private readonly controller: AbortController;
  private readonly cleanup: () => void;
  private readonly executor: StreamingToolExecutor;
  private readonly drain: Promise<void>;
  private readonly pending = new Map<string, PendingCall>();
  private readonly calls: ScriptCallSummary[] = [];
  private readonly projectedResults = new WeakMap<
    object,
    { result: ToolResult; summary: ScriptCallSummary }
  >();
  private readonly messages: NewToolMessage[] = [];
  private readonly childDisplays = new Map<string, CodeModeChildDisplay>();
  private readonly schedulerState: ToolCallStateManager;
  private state: 'open' | 'closing' | 'closed' = 'open';
  private closePromise?: Promise<ScopeSummary>;
  private stopReason?: string;
  private endsTurn = false;
  private readonly approvalListeners = new Set<(waiting: boolean) => void>();
  private authorizing = 0;
  private readonly executing = new Set<string>();
  private readonly resolveTool: (
    name: string,
  ) => AnyDeclarativeTool | undefined;
  private approvalWaiting = false;

  // 【補足】コンストラクタの処理:
  // 1. 権限コンテキスト・親呼び出し ID・フック用チャネルが無ければ例外。
  // 2. 親シグナルに連動する子 AbortController を作る。
  // 3. その時点のスクリプト用ツール一覧をコピーして固定。available() は「固定時と同じツールが
  //    まだレジストリにあるか」を判定する（途中で MCP 切断などにより外れたツールを弾く）。
  // 4. ToolCallStateManager でスナップショットを UI へ公開し、子表示を更新する。
  // 5. 権限ゲート付きの StreamingToolExecutor を構築する。
  // 6. 結果を読み捨てる drain ループを開始し、中断リスナーを登録する。
  constructor(
    private readonly parent: ToolUseContext,
    readonly toolCallScopeId = `codemode:${randomUUID()}`,
  ) {
    const context = parent.agentLoopContext;
    if (
      !context?.permission ||
      !parent.callId ||
      !parent.pendingHookAttachments ||
      !parent.pendingHookOutputs
    ) {
      throw new Error(
        'CodeMode requires an agent permission context, parent call ID and host hook channels',
      );
    }
    const { controller, cleanup } = createChildAbortController(parent.signal);
    this.controller = controller;
    this.cleanup = cleanup;
    this.signal = controller.signal;
    const registry = context.toolRegistry;
    const scriptTools = () => registry.getToolView(parent.modelKey).scriptTools;
    this.tools = new Map(scriptTools());
    const available = (name: string) =>
      this.tools.has(name) &&
      scriptTools().get(name) === this.tools.get(name) &&
      registry.getTool(name) === this.tools.get(name);
    const state = new ToolCallStateManager(
      {
        publishToolCallSnapshot: (snapshot) => {
          if (this.state === 'closed') return;
          context.toolCallSnapshots.publishToolCallSnapshot({
            ...snapshot,
            codeMode: {
              rootToolUseId: parent.callId!,
              parentToolUseId: context.parentToolUseId,
            },
          });
          let changed = false;
          for (const call of snapshot.toolCalls) {
            const { callId, name, args } = call.request;
            const child = this.childDisplays.get(callId);
            if (child?.status === call.status && child.args === args) continue;
            const summary = this.pending.get(callId)?.summary;
            if (summary && child && child.args !== args)
              refreshArgs(summary, args);
            changed = true;
            this.childDisplays.set(callId, {
              ...child,
              callId,
              name,
              args: args ?? {},
              status: call.status,
            });
          }
          if (changed) {
            parent.updateOutput?.({
              isCodeModeDisplay: true,
              status: 'running',
              children: this.displayChildren,
            });
          }
        },
      },
      this.toolCallScopeId,
    );
    this.schedulerState = state;
    const options: ToolGateOptions = {
      resolveTool: (name) =>
        available(name) ? registry.getTool(name) : undefined,
      toolExecutor: new LocalToolCallExecutor(context, context.agentId),
      state,
      config: context.config,
      context,
      toolCallScopeId: this.toolCallScopeId,
      parentCallId: parent.callId,
      subagent: context.agentId,
      resultConsumption: 'programmatic',
      isRetired: () => this.state === 'closed',
    };
    // 【補足】resultConsumption: 'programmatic' により、子ツールの結果はモデル向けテキストの
    // 切り詰めではなく、スクリプト向けの構造化配信として扱われる。
    const gate = createToolPreExecutionGate(options);
    this.resolveTool = options.resolveTool;
    this.executor = new StreamingToolExecutor({
      parentSignal: this.signal,
      maxConcurrency: SCRIPT_LIMITS.concurrency,
      resolveTool: options.resolveTool,
      executeTool: createToolExecuteCallback(options),
      // 【補足】実行前ゲート: 権限確認中は authorizing を増やして承認待ち状態を更新し
      // （runtime.ts の予算一時停止につながる）、許可後にもう一度 available() を確認する。
      preExecutionGate: async (...args) => {
        const { name, callId } = args[1];
        if (!available(name)) return UNAVAILABLE_DENIAL;
        this.authorizing++;
        this.updateApprovalWait();
        try {
          const outcome = await gate(...args);
          if (outcome.status !== 'proceed') return outcome;
          if (!available(name)) return UNAVAILABLE_DENIAL;
          this.executing.add(callId);
          return outcome;
        } finally {
          this.authorizing--;
          this.updateApprovalWait();
        }
      },
      initialContext: {
        ...parent,
        signal: this.signal,
        toolCallScopeId: this.toolCallScopeId,
        resultConsumption: 'programmatic',
      },
      onStatusChange: (request, status, tool) => {
        if (this.state === 'closed' || status !== 'queued' || !tool) return;
        state.addActiveCall({
          status: CoreToolCallStatus.Validating,
          request,
          tool,
          toolCallScopeId: this.toolCallScopeId,
          startTime: Date.now(),
        });
      },
      onToolCompleted: (completed) => {
        if (this.executing.delete(completed.request.callId))
          this.updateApprovalWait();
        // Never throw through STE's observer guard: settle each promise even if
        // result projection fails, and close admission before STE starts more.
        // STE（StreamingToolExecutor）のオブザーバーガードを貫いて例外を投げてはならない。
        // 結果の射影が失敗しても各 Promise は決着させ、STE が次を開始する前に受け付けを閉じる。
        this.publishCompletion(completed);
      },
    });
    const executor = this.executor;
    this.drain = (async () => {
      for await (const _result of executor.getRemainingResults()) {
        /* consumed only by this scope */
        // このスコープだけが消費する（結果は読み捨てる）
      }
    })();
    this.signal.addEventListener('abort', this.onAbort, { once: true });
    if (this.signal.aborted) this.onAbort();
  }

  // 【補足】承認待ち状態の購読。登録時点で待機中なら即座に true を通知する。戻り値は購読解除関数。
  subscribeApprovalWait(listener: (waiting: boolean) => void): () => void {
    this.approvalListeners.add(listener);
    if (this.approvalWaiting) listener(true);
    return () => this.approvalListeners.delete(listener);
  }

  /** Report the native tool outcome even if delivering the result to the script fails. （スクリプトへの結果配送が失敗しても、ネイティブなツール結果は報告する） */
  private publishCompletion(completed: ToolExecutionResult): void {
    // Settle the script promise before host projection so a display error cannot leave it pending.
    // 表示用の射影より先にスクリプトの Promise を決着させる。表示側のエラーで未決着のまま残らないようにするため。
    const summary = this.complete(completed);
    if (this.state === 'closed') return;
    let projected;
    try {
      projected = convertToolResultToCompletedToolCall(
        completed,
        this.toolCallScopeId,
        undefined,
      );
    } catch (error) {
      runLogger.warn('[CodeMode] Native result conversion failed', error);
      // Preserve the execution outcome when result details cannot be converted.
      // 結果の詳細を変換できないときも、実行結果（成功/失敗）は保持する。
      projected = convertToolResultToCompletedToolCall(
        {
          ...completed,
          result: completed.result
            ? {
                llmContent: 'Tool result details are unavailable.',
                returnDisplay: '',
                isError: completed.result.isError,
                error: completed.result.error,
              }
            : undefined,
        },
        this.toolCallScopeId,
        undefined,
      );
    }
    let hostResult: NonNullable<CodeModeChildDisplay['hostResult']>;
    try {
      hostResult = projectToolResultForHost(
        completedToolCallToResult(projected),
      );
    } catch (error) {
      runLogger.warn('[CodeMode] Host result projection failed', error);
      hostResult = {
        content: 'Tool result details are unavailable.',
        is_error:
          projected.status !== CoreToolCallStatus.Success ||
          projected.response.isError === true,
      };
    }
    if (summary) {
      this.recordChild(completed, summary);
      const child = this.childDisplays.get(completed.request.callId)!;
      this.childDisplays.set(completed.request.callId, {
        ...child,
        status: projected.status,
        hostResult,
      });
    }
    // 【補足】ネイティブ結果の本文は親会話に送らず（responseParts を空に）、要約だけを
    // toolUseResult として載せてスケジューラ状態を確定させる。
    projected.response = {
      ...projected.response,
      responseParts: [],
      toolUseResult: summary,
      resultDisplay: undefined,
      data: undefined,
      hostResult,
    };
    projected.resultMessages = [];
    this.schedulerState.addActiveCall(projected);
    this.schedulerState.finalizeCall(projected.request.callId);
  }

  /**
   * Authorization (PreToolUse hooks, permission checks, approval prompts)
   * pauses the script clock only while no child call is executing.
   *
   * 日本語
   * 認可処理（PreToolUse フック・権限チェック・承認プロンプト）は、実行中の子呼び出しが
   * 1 つも無い間だけスクリプトの時計を止める。
   */
  private updateApprovalWait(): void {
    const waiting = this.authorizing > 0 && this.executing.size === 0;
    if (waiting === this.approvalWaiting) return;
    this.approvalWaiting = waiting;
    for (const listener of this.approvalListeners) {
      try {
        listener(waiting);
      } catch (error) {
        runLogger.warn('[CodeMode] Approval wait listener failed', error);
      }
    }
  }

  // 【補足】外部からの中断時: 閉じかけ状態にして、全子呼び出しを取り消す。
  private readonly onAbort = () => {
    if (this.state === 'closed') return;
    this.state = 'closing';
    this.executor.cancelAll(this.stopReason ?? 'CodeMode cancelled');
  };

  // 【補足】スコープを停止する（最初の理由だけ残す）。endsTurn はいったん true になったら戻らない。
  private stop(reason: string, endsTurn: boolean): void {
    if (this.state === 'closed') return;
    this.state = 'closing';
    this.stopReason ??= reason;
    this.endsTurn ||= endsTurn;
    // Close STE first; signal listeners may synchronously complete other calls.
    // 先に STE を閉じる。シグナルのリスナーが同期的に他の呼び出しを完了させる可能性があるため。
    this.executor.cancelAll(reason);
    this.controller.abort(reason);
  }

  /**
   * Call count, argument and result byte budgets are enforced once, by the
   * ScriptRuntime transport that is the only caller of this scope.
   *
   * 日本語
   * 呼び出し回数・引数サイズ・結果サイズの予算は、このスコープの唯一の呼び出し元である
   * ScriptRuntime の通信層で 1 回だけ強制する（ここでは再チェックしない）。
   * 【補足】処理: 閉じていれば kind 'closed'、ツールが無い/退役済みなら 'unavailable' で拒否。
   * それ以外は要約を作って pending に登録し、executor にツールを追加する。結果は complete() で
   * 射影され、ここで返した Promise が解決/拒否される。
   */
  async call(
    name: string,
    args: JsonObject,
    options?: { hostImageRead?: boolean },
  ): Promise<JsonValue> {
    if (this.state !== 'open' || this.signal.aborted)
      throw new ScriptToolError({
        kind: 'closed',
        toolName: name,
        message: this.stopReason ?? 'CodeMode scope is closed',
      });
    const tool = this.tools.get(name);
    // STE would fail an unresolvable tool at resolve time, before the gate can
    // tag it, so a tool that already left the registry is rejected here to keep
    // the script's error shape the same whenever a tool retires.
    // STE は解決できないツールを、ゲートが印を付ける前の解決時点で失敗させてしまう。そこで、
    // 既にレジストリから外れたツールはここで拒否し、ツールがいつ退役してもスクリプトが見る
    // エラーの形を同じに保つ。
    if (!tool || !this.resolveTool(name))
      throw new ScriptToolError({
        kind: 'unavailable',
        toolName: name,
        message: tool
          ? RETIRED_TOOL_MESSAGE
          : 'Tool is not available to this script',
      });
    const callId = randomUUID();
    const summary: ScriptCallSummary = {
      callId,
      name,
      ...snapshotCallArgs(args),
      status: 'pending',
      settlement: 'not_started',
      readOnly: tool.isReadOnly,
    };
    this.calls.push(summary);
    return new Promise<JsonValue>((resolve, reject) => {
      this.pending.set(callId, {
        summary,
        contract: options?.hostImageRead ? readImageContract : undefined,
        resolve,
        reject,
      });
      try {
        this.executor.addTool({
          name,
          args,
          callId,
          parentCallId: this.parent.callId,
          toolCallScopeId: this.toolCallScopeId,
          prompt_id:
            this.parent.promptId ?? this.parent.agentLoopContext!.promptId,
          message_id: this.parent.messageId,
          requestId: this.parent.requestId,
          isWorkflowAgent: this.parent.isWorkflowAgent,
          hostImageRead: options?.hostImageRead,
        });
        // 【補足】addTool 自体が例外を投げた（キュー投入失敗）場合は、kind 'enqueue' で拒否し、
        // 完了として公開して UI・要約に残す。
      } catch (error) {
        this.pending.delete(callId);
        summary.status = 'error';
        summary.kind = 'enqueue';
        summary.error =
          error instanceof Error ? error.message : 'Unable to enqueue tool';
        reject(
          new ScriptToolError({
            kind: 'enqueue',
            toolName: name,
            callId,
            message: summary.error,
          }),
        );
        this.publishCompletion({
          request: {
            callId,
            name,
            args,
            parentCallId: this.parent.callId,
            prompt_id:
              this.parent.promptId ?? this.parent.agentLoopContext!.promptId,
          },
          tool,
          invocation: undefined,
          result: undefined,
          cancelled: false,
          durationMs: 0,
          error: error instanceof Error ? error : new Error(summary.error),
          settlement: 'not_started',
        });
      }
    });
  }

  /** Child entries are replaced, never mutated, so they are shared without copying. （子の表示項目は置き換えるだけで変更（mutate）しないので、コピーせずに共有できる） */
  get displayChildren(): CodeModeChildDisplay[] {
    return [...this.childDisplays.values()];
  }

  // 【補足】完了した子呼び出しの UI 表示を、要約の状態・表示用結果・エラー・通知で更新する。
  private recordChild(
    completed: ToolExecutionResult,
    summary: ScriptCallSummary,
  ): void {
    const { callId, name, args } = completed.request;
    this.childDisplays.set(callId, {
      callId,
      name,
      args: args ?? {},
      status: codeModeChildStatus(summary.status),
      ...(completed.result?.returnDisplay !== undefined
        ? { resultDisplay: completed.result.returnDisplay }
        : {}),
      ...(summary.error ? { error: summary.error } : {}),
      ...(summary.notice ? { notice: summary.notice } : {}),
    });
  }

  // 【補足】子呼び出し完了時の中心処理。手順:
  // 1. pending に無ければ（スコープ終了後に遅れて完了した）ログを残して終了。
  // 2. 要約に引数・決着状態・所要時間・書き込みファイルを反映。
  // 3. 子ツールがターン終了を要求した（またはフックが継続を止めた）ならスコープを停止。
  // 4. 実行失敗、または isError を契約が受け入れない場合は例外 → catch で kind を分類して reject。
  // 5. 成功時は契約で JSON 値に射影し、通知（notice）を付けて resolve。
  private complete(
    completed: ToolExecutionResult,
  ): ScriptCallSummary | undefined {
    const callId = completed.request.callId;
    const pending = this.pending.get(callId);
    if (!pending) {
      if (completed.result) markFileStateResultPartial(completed.result);
      runLogger.log(
        `[CodeMode] Late child completion callId=${callId} settlement=${completed.settlement}`,
      );
      return this.calls.find((item) => item.callId === callId);
    }
    this.pending.delete(callId);
    const { summary } = pending;
    refreshArgs(summary, completed.request.args);
    summary.settlement = completed.settlement ?? 'unknown';
    summary.durationMs = completed.durationMs;
    summary.filePath = completed.result?.fileWrite?.filePath;
    const stoppedByHook = this.parent.pendingHookAttachments?.some(
      (item) =>
        item.type === 'hook_stopped_continuation' && item.toolUseID === callId,
    );
    if (completed.result?.endsTurn || stoppedByHook) {
      this.stop(
        completed.error?.message ?? 'Child tool requested a stop',
        true,
      );
    }
    if (completed.result?.newMessages)
      this.messages.push(...completed.result.newMessages);
    const contract = pending.contract ?? completed.tool?.programmatic;
    const hookNotices = completed.result?.hookNotices ?? [];
    // Only a tool's explicit domain-error contract may resolve an isError result.
    // Permission denials, thrown errors, cancellation and hook errors still reject.
    // isError の結果を（値として）解決できるのは、ツールが明示したドメインエラー契約だけ。
    // 権限拒否・例外・取り消し・フックのエラーは、引き続き拒否（reject）になる。
    const executionFailed =
      completed.cancelled ||
      completed.error ||
      completed.toolDenialKind ||
      completed.result?.error ||
      !completed.result;
    try {
      if (
        executionFailed ||
        !completed.result ||
        (completed.result.isError &&
          !contract?.acceptsErrorResult?.(completed.result))
      ) {
        summary.status = completed.cancelled ? 'cancelled' : 'error';
        throw new Error(
          // Same wording a direct call returns to the model.
          // 直接呼び出しでモデルに返すのと同じ文言にする。
          completed.toolDenialKind === 'user-rejected'
            ? formatUserRejection(completed.userFeedback)
            : (completed.error?.message ??
              programmaticErrorMessage(contract, completed.result)),
        );
      }
      if (!contract)
        throw new Error('Tool has no programmatic result contract');
      const value = projectProgrammaticResult(contract, completed.result);
      // 【補足】ファイル状態キャッシュに「この読み取り結果はスクリプトだけが見た（モデルは見ていない）」
      // と印を付ける。後続の Edit 等で「モデルが読んだことがある」と誤判定しないため【推測】。
      markFileStateResultScriptOnly(completed.result);
      summary.status = 'completed';
      const images = countImageBlocks(value);
      if (images) summary.images = images;
      const notices = [
        contract.notice?.(
          value,
          (completed.request.args ?? {}) as JsonObject,
        ) ??
          (completed.result.isError
            ? programmaticErrorMessage(contract, completed.result)
            : undefined),
        ...hookNotices,
      ].filter(Boolean);
      summary.notice = notices.length ? notices.join('; ') : undefined;
      if (value && typeof value === 'object')
        this.projectedResults.set(value, { result: completed.result, summary });
      pending.resolve(value);
    } catch (error) {
      // 【補足】失敗時: kind を toolDenialKind → invalid_args → unavailable → cancelled/execution →
      // result_unavailable の優先順で決める。
      if (completed.result) markFileStateResultPartial(completed.result);
      if (summary.status === 'pending') summary.status = 'error';
      const errorType = completed.result?.error?.type;
      const invalidArgs = errorType === ToolErrorType.INVALID_TOOL_PARAMS;
      summary.kind =
        completed.toolDenialKind ??
        (invalidArgs
          ? 'invalid_args'
          : errorType === ToolErrorType.TOOL_NOT_REGISTERED
            ? 'unavailable'
            : executionFailed || completed.result?.isError
              ? completed.cancelled
                ? 'cancelled'
                : 'execution'
              : 'result_unavailable');
      summary.error = (
        error instanceof Error
          ? error.message
          : 'Programmatic result unavailable'
      ).slice(0, 4000);
      if (invalidArgs && completed.tool) {
        // A missing input key is easy to confuse with a similarly named output
        // field. Return the same input declaration the model originally saw.
        // 入力キーの欠落は、似た名前の出力フィールドと混同しやすい。モデルが最初に見たのと
        // 同じ入力宣言を返す。
        try {
          const input = describeProgrammaticInput(
            completed.tool.getSchema(this.parent.modelKey),
          );
          summary.error =
            `${summary.error.slice(0, 1000)}\nExpected call and input:\n${input}`.slice(
              0,
              4000,
            );
        } catch {
          // Diagnostic rendering must never prevent the failed call settling.
          // 診断情報の描画が、失敗した呼び出しの決着を妨げてはならない。
        }
      }
      if (hookNotices.length)
        summary.error = `${summary.error}\n${hookNotices.join('\n')}`.slice(
          0,
          4000,
        );
      pending.reject(
        new ScriptToolError({
          kind: summary.kind,
          toolName: summary.name,
          callId,
          message: summary.error,
        }),
      );
    }
    return summary;
  }

  // 【補足】VM に届かなかった射影値を「結果未配送」として要約・表示に反映する。射影値の
  // オブジェクト同一性で元の結果を引く（そのため WeakMap のキーにしている）。
  discardResult(value: JsonValue): void {
    if (!value || typeof value !== 'object') return;
    const projected = this.projectedResults.get(value);
    if (projected) {
      markFileStateResultPartial(projected.result);
      projected.summary.status = 'error';
      projected.summary.kind = 'result_unavailable';
      projected.summary.error =
        'Tool executed, but its result was not delivered to the script';
      const child = this.childDisplays.get(projected.summary.callId);
      if (child)
        this.childDisplays.set(child.callId, {
          ...child,
          error: projected.summary.error,
        });
    }
    this.projectedResults.delete(value);
  }

  get callSummaries(): ScriptCallSummary[] {
    // Args are detached previews, replaced rather than mutated; readers share them.
    // 引数は切り離されたプレビューで、変更ではなく置き換えられるので、読み手同士で共有してよい。
    return this.calls.map((call) => ({ ...call }));
  }

  // 【補足】スコープを閉じる（何度呼んでも同じ Promise を返す）。手順:
  // 1. 失敗終了や未決着の呼び出しがあれば stop() で残りを取り消す。
  // 2. executor を seal（新規受付停止）し、drain の完了を最大 cleanupMs（5 秒）待つ。
  // 3. それでも未決着の呼び出しは「効果不明（unknown）」として reject し、ターン終了を要求する。
  // 4. closed にして空のスナップショットを公開し、リスナー等を片付けて要約を返す。
  close(status: ScriptStatus): Promise<ScopeSummary> {
    if (this.closePromise) return this.closePromise;
    this.state = 'closing';
    if (status !== 'completed' || this.pending.size > 0)
      this.stop(
        this.stopReason ??
          `CodeMode ${status === 'completed' ? 'incomplete' : status}`,
        // Cancelling a cell only closes this scope. AgentLoop handles query
        // aborts; explicit child stops and unsettled calls still end the turn.
        // セルの取り消しはこのスコープを閉じるだけ。クエリの中断は AgentLoop が扱う。
        // 子の明示的な停止要求や未決着の呼び出しは、引き続きターンを終了させる。
        false,
      );
    this.executor.seal();
    this.closePromise = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.drain,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, SCRIPT_LIMITS.cleanupMs);
        }),
      ]);
      clearTimeout(timer);
      if (this.pending.size > 0) {
        this.endsTurn = true;
        this.stopReason =
          'Some tool executions have not settled; their effects are unknown';
        for (const [callId, pending] of this.pending) {
          pending.summary.settlement = 'unknown';
          pending.summary.status = 'cancelled';
          pending.summary.kind = 'unknown';
          const child = this.childDisplays.get(callId);
          if (child)
            this.childDisplays.set(callId, {
              ...child,
              status: CoreToolCallStatus.Cancelled,
            });
          pending.reject(
            new ScriptToolError({
              kind: 'unknown',
              toolName: pending.summary.name,
              callId,
              message: this.stopReason,
            }),
          );
          this.publishCompletion({
            request: {
              callId,
              name: pending.summary.name,
              args: child?.args ?? {},
              parentCallId: this.parent.callId,
              prompt_id:
                this.parent.promptId ?? this.parent.agentLoopContext!.promptId,
            },
            tool: this.tools.get(pending.summary.name),
            invocation: undefined,
            result: undefined,
            durationMs: pending.summary.durationMs ?? 0,
            cancelled: true,
            error: new Error(this.stopReason),
            settlement: 'unknown',
          });
          pending.summary.kind = 'unknown';
        }
        this.pending.clear();
      }
      this.state = 'closed';
      this.parent.agentLoopContext!.toolCallSnapshots.publishToolCallSnapshot({
        toolCallScopeId: this.toolCallScopeId,
        toolCalls: [],
        codeMode: {
          rootToolUseId: this.parent.callId!,
          parentToolUseId: this.parent.agentLoopContext!.parentToolUseId,
        },
      });
      this.approvalListeners.clear();
      this.signal.removeEventListener('abort', this.onAbort);
      this.cleanup();
      return {
        calls: this.callSummaries,
        children: this.displayChildren,
        stopReason: this.stopReason,
        endsTurn: this.endsTurn,
        newMessages: this.messages,
      };
    })();
    return this.closePromise;
  }
}
