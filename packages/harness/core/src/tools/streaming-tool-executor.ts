/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Online scheduler for streaming tool execution.
 *
 * State: queued → executing → completed → yielded.
 * Streaming adds start execution as concurrency allows: read-only tools may
 * overlap, mutating tools are exclusive barriers. Each tool has its own abort
 * controller linked to the parent signal; only unsafe tools may update shared
 * context, after their exclusive execution completes.
 *
 * 日本語
 * ストリーミング方式のツール実行のためのオンライン・スケジューラー。
 *
 * 状態遷移: queued（待機）→ executing（実行中）→ completed（完了）→ yielded（呼び出し側へ受け渡し済み）。
 * ストリーミング方式では、ツール呼び出しが届くたびに、並行実行の条件が許す範囲で実行を開始する:
 * 読み取り専用ツールは互いに重ねて（並列に）実行してよいが、変更系ツールは排他的な
 * 「バリア（barrier）」として単独で実行される。各ツールは親シグナルに連動した専用の
 * AbortController を持つ。共有コンテキストを更新できるのは並行安全でない（unsafe）ツールだけで、
 * しかもその排他実行が完了した後に限られる。
 */

// 【補足】このファイルの役割:
// - ツール呼び出しの「キューイング・並行実行制御・結果の順序付き受け渡し」を担う汎用の実行エンジン。
// - 主な利用元: ../codemode/scope.ts（CodeMode スクリプト内の子ツール呼び出しを、同時実行数
//   SCRIPT_LIMITS.concurrency・権限ゲート付きで実行する）。パッケージ公開 API（../index.ts）からも
//   export されている。
// - 【注意】同名のクラスが ../tool-executor/streaming/streaming-tool-executor.ts にもあるが、そちらは
//   メインのエージェントループ用（ToolExecutor 実装）で、別物。
// - 使い方の流れ: addTool() を呼び出しごとに実行 → seal() で「もう追加しない」と宣言 →
//   getRemainingResults() を for await で回して結果を受け取る。中断時は cancelAll()。
// - Java で例えると、ExecutorService + CompletionService を「読み取りは並列、書き込みは直列」の
//   ルール付きで自作したものに近い。

import {
  createChildAbortController,
  toError,
  isCancelledError,
} from './abort-utils.js';
import { Stream } from '../utils/stream.js';
import { SchemaValidator } from '../utils/schemaValidator.js';
import type {
  AnyDeclarativeTool,
  AnyToolInvocation,
  ToolResult,
} from './tools.js';
import type {
  ToolCallRequestInfo,
  ToolSettlement,
} from '../tool-executor/types.js';
import {
  runToolUseLifecycle,
  type PreExecutionGateFn,
} from './tool-execution-lifecycle.js';
import { ToolErrorType } from './tool-error.js';
import { isToolResultFailure } from './tool-result-utils.js';
import {
  createUnknownBuildDiagnosticData,
  getToolParameterDiagnosticData,
} from './tool-parameter-diagnostics.js';
import type { ToolResultMessage } from './tool-result-message.js';
import {
  ToolUseResultBuilder,
  partListUnionToContent,
} from './tool-use-result-builder.js';
import type { ToolUseContext } from './tool-types.js';
import { runLogger } from '../utils/runLogger.js';
import { PERMISSION_DENIED_HOOK_RETRY_MESSAGE } from '../protocol/schemas/common.js';

import type { ToolDenialKind } from '../protocol/schemas/common.js';
import type { ToolPermissionDecision } from '../protocol/schemas/common.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
// （型定義）

/**
 * The four states a tracked tool passes through.
 *
 * These are intentionally distinct from `CoreToolCallStatus` (Scheduler's
 * seven-state model). The STE collapses Validating/AwaitingApproval/Scheduled
 * into the `executing` phase via the `preExecutionGate` callback. The bridge
 * layer (`ste-bridge.ts`) maps between these states and CoreToolCallStatus
 * for UI rendering via ToolCallStateManager.
 *
 * 日本語
 * 追跡対象のツールが通過する 4 つの状態。
 *
 * これらは `CoreToolCallStatus`（Scheduler 側の 7 状態モデル）とは意図的に別物にしている。
 * STE は Validating/AwaitingApproval/Scheduled を `preExecutionGate` コールバックを通じて
 * `executing` フェーズの中にまとめてしまう。ブリッジ層（`ste-bridge.ts`）がこれらの状態と
 * CoreToolCallStatus を相互に対応付け、ToolCallStateManager 経由で UI 表示に使う。
 * 【注意: 実装との差異】現在のソースツリーに `ste-bridge.ts` は存在しない（過去の構成の名残と思われる）。
 */
export type TrackedToolStatus =
  | 'queued'
  | 'executing'
  | 'completed'
  | 'yielded';

/**
 * Result produced by the STE for each tool execution.
 * Intentionally minimal — the caller (Scheduler) converts this to its own
 * CompletedToolCall types.
 *
 * 日本語
 * STE がツール実行ごとに作る結果。
 * 意図的に最小限にしてある — 呼び出し側（Scheduler）がこれを自前の CompletedToolCall 型に変換する。
 */
export interface ToolExecutionResult {
  settlement?: ToolSettlement;
  /** The request that was executed. （実行したリクエスト） */
  readonly request: ToolCallRequestInfo;
  /** The tool definition used, or undefined if unknown tool. （使用したツール定義。未知のツールなら undefined） */
  readonly tool: AnyDeclarativeTool | undefined;
  /** The invocation used for execution, if successfully built. （実行に使った invocation（build に成功した場合のみ）） */
  readonly invocation: AnyToolInvocation | undefined;
  /** The raw ToolResult from invocation.execute(), or undefined on error/cancel. （invocation.execute() が返した生の ToolResult。エラー/キャンセル時は undefined） */
  readonly result: ToolResult | undefined;
  /** Error if execution failed. （実行に失敗した場合のエラー） */
  readonly error: Error | undefined;
  /** Whether the tool was cancelled (abort signal). （ツールが（中断シグナルで）キャンセルされたか） */
  readonly cancelled: boolean;
  /** Duration in ms from start to completion. （開始から完了までの所要時間（ミリ秒）） */
  readonly durationMs: number;

  /**
   * Ordered messages for conversation history injection.
   * Produced by ToolUseResultBuilder, carrying tool_result + hook context +
   * newMessages + stop messages in deterministic order.
   *
   * When undefined, the consumer falls back to constructing a single
   * tool_result from `result.llmContent` (backward compatible).
   *
   * 日本語
   * 会話履歴へ注入するための、順序付きのメッセージ列。
   * ToolUseResultBuilder が生成し、tool_result・フックの追加コンテキスト・newMessages・停止メッセージを
   * 決定的な順序で保持する。
   *
   * undefined の場合、利用側は `result.llmContent` から tool_result を 1 つだけ組み立てる
   * フォールバックを行う（後方互換）。
   */
  readonly resultMessages?: ToolResultMessage[];
  /** Stable permission denial status, when execution stopped at the gate. （実行前ゲートで止まった場合の、安定した権限拒否ステータス） */
  readonly toolDenialKind?: ToolDenialKind;
  /** 原始用户拒绝反馈；仅由权限交互边界提供。 （ユーザーが拒否したときのフィードバック原文。権限確認の対話境界からのみ提供される） */
  readonly userFeedback?: string;
  /** Structured permission reason metadata, when execution stopped at the gate. （実行前ゲートで止まった場合の、構造化された権限判定理由のメタデータ） */
  readonly decisionReasonType?: ToolPermissionDecision['decisionReasonType'];
  readonly decisionReason?: string;
}

/** Internal tracking structure for each tool in the STE. （STE 内で各ツールを追跡するための内部構造） */
interface TrackedTool {
  invocationStarted?: boolean;
  invocationSettled?: boolean;
  readonly index: number;
  readonly request: ToolCallRequestInfo;
  readonly tool: AnyDeclarativeTool | undefined;
  /** Cached once from the original schema-valid input when the call arrives. （呼び出し到着時に、スキーマ検証済みの元入力から一度だけ判定してキャッシュした値（並行実行してよいか）） */
  readonly concurrencySafe: boolean;
  status: TrackedToolStatus;
  invocation: AnyToolInvocation | undefined;
  executionResult: ToolExecutionResult | undefined;
  /**
   * Anchors the async execution promise so it is not garbage-collected.
   * Results are consumed via `completionStream`, not by awaiting this.
   *
   * 日本語
   * 非同期実行の Promise を保持しておき、ガベージコレクションされないようにするためのアンカー。
   * 結果はこれを await するのではなく、`completionStream` 経由で受け取る。
   */
  completionPromise: Promise<void> | undefined;
  /** Child abort controller for this specific tool. （このツール専用の子 AbortController） */
  childAbortController: AbortController | undefined;
  childAbortCleanup: (() => void) | undefined;
  startedAtMonotonic: number | undefined;
}

// 【補足】引数の検証（build）に失敗したときのエラー結果を作る。元の例外に引数診断データが
// 付いていればそれを、無ければ「原因不明の build 失敗」診断データを data に載せる。
function createInvalidToolParamsResult(
  error: Error,
  sourceError: unknown,
): ToolResult {
  const diagnosticData =
    getToolParameterDiagnosticData(sourceError) ??
    createUnknownBuildDiagnosticData();
  return {
    llmContent: error.message,
    returnDisplay: error.message,
    error: {
      type: ToolErrorType.INVALID_TOOL_PARAMS,
      message: error.message,
    },
    data: diagnosticData,
  };
}

/** Classify the original input once. Invalid input fails closed. （元の入力を一度だけ分類する。不正な入力は安全側（並行不可）に倒す（fail closed）） */
function determineToolConcurrencySafety(
  tool: AnyDeclarativeTool | undefined,
  args: ToolCallRequestInfo['args'],
): boolean {
  // Unknown tools complete immediately and must not become a FIFO barrier.
  // 未知のツールは即座に（エラーで）完了するので、FIFO のバリアにしてはならない（後続を待たせない）。
  if (!tool) return true;
  try {
    // AJV may coerce values while validating. Classify the parsed snapshot,
    // but leave the request's original args untouched for the normal build.
    // AJV（JSON Schema 検証ライブラリ）は検証中に値を型変換（coerce）することがある。分類には
    // 解析済みのスナップショット（structuredClone で作ったディープコピー）を使い、通常の build のために
    // リクエストの元の引数には手を付けない。
    // 【補足】SchemaValidator.validate はエラー文字列を返す（問題なければ null）。エラーがあれば
    // 並行不可（false）。検証が通れば各ツールの isConcurrencySafe() に判定を任せる。
    const parsedArgs = structuredClone(args);
    if (
      SchemaValidator.validate(tool.schema.parametersJsonSchema, parsedArgs)
    ) {
      return false;
    }
    return Boolean(
      tool.isConcurrencySafe(
        parsedArgs as Parameters<typeof tool.isConcurrencySafe>[0],
      ),
    );
  } catch {
    return false;
  }
}

/** Callback invoked when a tracked tool's status changes. （追跡中ツールの状態が変わったときに呼ばれるコールバック） */
export type StatusChangeCallback = (
  request: ToolCallRequestInfo,
  status: TrackedToolStatus,
  tool: AnyDeclarativeTool | undefined,
) => void;

/** Configuration for StreamingToolExecutor. （StreamingToolExecutor の設定） */
export interface StreamingToolExecutorOptions {
  /** Parent abort signal — child controllers are linked to this. （親の中断シグナル。各ツールの子コントローラーはこれに連動する） */
  parentSignal: AbortSignal;
  /**
   * Resolves tool name to its DeclarativeTool definition.
   * Typically backed by `ToolRegistry.getTool()`.
   *
   * 日本語
   * ツール名を DeclarativeTool 定義に解決する関数。通常は `ToolRegistry.getTool()` を使う。
   */
  resolveTool: (name: string) => AnyDeclarativeTool | undefined;
  /**
   * Executes a single tool invocation. The STE delegates actual execution
   * to this callback so the caller can inject hooks, diagnostics, etc.
   *
   * The callback receives:
   * - `invocation`: the built ToolInvocation
   * - `request`: the original request info
   * - `tool`: the resolved DeclarativeTool
   * - `signal`: per-tool AbortSignal (child of parentSignal)
   *
   * Returns a ToolResult (success or error embedded in the result).
   * Throws on unhandled errors or abort.
   *
   * 日本語
   * ツール呼び出しを 1 件実行するコールバック。STE は実際の実行をこのコールバックに委ねるので、
   * 呼び出し側はフックや診断処理などを差し込める。
   *
   * 受け取る引数:
   * - `invocation`: build 済みの ToolInvocation
   * - `request`: 元のリクエスト情報
   * - `tool`: 解決済みの DeclarativeTool
   * - `signal`: ツールごとの AbortSignal（parentSignal の子）
   *
   * ToolResult を返す（成功もエラーも結果の中に埋め込む）。処理されない例外や中断の場合は throw する。
   */
  executeTool: (
    invocation: AnyToolInvocation,
    request: ToolCallRequestInfo,
    tool: AnyDeclarativeTool,
    signal: AbortSignal,
    toolUseContext?: ToolUseContext,
  ) => Promise<ToolResult>;
  /**
   * Optional pre-execution gate. Called after building the invocation but
   * before `executeTool`. Implements hook evaluation, policy checks, and
   * user confirmation. If omitted, execution proceeds unconditionally.
   *
   * 日本語
   * 任意の実行前ゲート。invocation を build した後、`executeTool` の前に呼ばれる。
   * フックの評価・ポリシー（権限ルール）チェック・ユーザー確認を実装する。省略した場合は無条件に実行する。
   */
  preExecutionGate?: PreExecutionGateFn;
  /** Optional callback fired on status transitions. （状態遷移のたびに呼ばれる任意のコールバック） */
  onStatusChange?: StatusChangeCallback;
  /**
   * Optional notification fired the moment a tool transitions to 'completed'.
   *
   * This callback runs inside markCompleted(), before completionStream.enqueue()
   * and before tryStartQueued(). Keep implementations synchronous and short:
   * slow work here delays queued tools and result consumers. Do not
   * perform I/O or await heavy work; defer expensive follow-up yourself.
   *
   * 日本語
   * ツールが 'completed' に遷移した瞬間に呼ばれる任意の通知。
   *
   * このコールバックは markCompleted() の中で、completionStream.enqueue() と tryStartQueued() より
   * 前に実行される。実装は同期的かつ短くすること: ここで時間がかかると、待機中のツールの開始や
   * 結果の受け取りが遅れる。I/O や重い処理の await はせず、高コストな後続処理は自分で後回しにすること。
   */
  onToolCompleted?: (result: ToolExecutionResult) => void;
  /**
   * Initial ToolUseContext. Context modifiers from completed unsafe tools may
   * update this state. When omitted, a minimal context is constructed from
   * `parentSignal`.
   *
   * 日本語
   * 初期の ToolUseContext。完了した unsafe ツールのコンテキスト変更関数（contextModifier）が
   * この状態を更新しうる。省略時は `parentSignal` だけを持つ最小限のコンテキストを作る。
   */
  initialContext?: ToolUseContext;
  /** Keep terminal results in request order for integration consumers. （連携先の利用者向けに、完了結果をリクエスト順のまま返す（true なら順序保証）） */
  preserveSubmissionOrder?: boolean;
  /** Maximum executing calls, including calls waiting for permission. （同時に実行中にできる呼び出しの最大数（権限確認待ちの呼び出しも含む）） */
  maxConcurrency?: number;
}

// ---------------------------------------------------------------------------
// StreamingToolExecutor
// ---------------------------------------------------------------------------
// （StreamingToolExecutor クラス本体）

// 【補足】フラグの意味:
// - sealed: seal() 済み（これ以上ツールは追加されない）。結果ストリームを終了させる条件になる。
// - stopped: cancelAll() 済み。以降は新規開始も追加もしない。
// 各ツールの状態は trackedTools 配列（到着順）で管理し、件数はカウンターで O(1) に参照する。
export class StreamingToolExecutor {
  private readonly trackedTools: TrackedTool[] = [];
  private sealed = false;
  private stopped = false;
  private readonly maxConcurrency: number;
  /** O(1) counter for tools in 'queued' state. （'queued' 状態のツール数（O(1) で参照するためのカウンター）） */
  private queuedCount = 0;
  /** O(1) counter for tools in 'executing' state. （'executing' 状態のツール数（O(1) カウンター）） */
  private executingCount = 0;
  /** O(1) counter for tools in terminal states ('completed' or 'yielded'). （終端状態（'completed' か 'yielded'）のツール数（O(1) カウンター）） */
  private terminalCount = 0;

  private readonly parentSignal: AbortSignal;
  private readonly preserveSubmissionOrder: boolean;
  private readonly resolveTool: (
    name: string,
  ) => AnyDeclarativeTool | undefined;
  private readonly executeTool: StreamingToolExecutorOptions['executeTool'];
  private readonly preExecutionGate: PreExecutionGateFn | undefined;
  private readonly onStatusChange: StatusChangeCallback | undefined;
  private readonly onToolCompleted:
    | ((result: ToolExecutionResult) => void)
    | undefined;

  /** Mutable ToolUseContext updated by completed unsafe tools. （完了した unsafe ツールによって更新される、可変の ToolUseContext） */
  private toolUseContext: ToolUseContext;

  /**
   * Stream used by `getRemainingResults()` to bridge the push-based
   * completion events into a pull-based async iterable.
   *
   * 日本語
   * `getRemainingResults()` が使うストリーム。プッシュ型の完了イベント（ツール完了のたびに enqueue）を、
   * プル型の非同期イテラブル（for await で順に取り出す形）に橋渡しする。
   * 【補足】値そのものに意味はなく、「何か完了した」という合図だけを運ぶ（そのため型は void）。
   */
  private readonly completionStream = new Stream<void>();

  // 【補足】maxConcurrency は正の安全な整数のみ許可（不正値は RangeError）。未指定なら無制限（Infinity）。
  constructor(options: StreamingToolExecutorOptions) {
    if (
      options.maxConcurrency !== undefined &&
      (!Number.isSafeInteger(options.maxConcurrency) ||
        options.maxConcurrency < 1)
    ) {
      throw new RangeError('maxConcurrency must be a positive safe integer');
    }
    this.maxConcurrency = options.maxConcurrency ?? Infinity;
    this.parentSignal = options.parentSignal;
    this.preserveSubmissionOrder = options.preserveSubmissionOrder ?? false;
    this.resolveTool = options.resolveTool;
    this.executeTool = options.executeTool;
    this.preExecutionGate = options.preExecutionGate;
    this.onStatusChange = options.onStatusChange;
    this.onToolCompleted = options.onToolCompleted;
    this.toolUseContext = options.initialContext ?? {
      signal: options.parentSignal,
    };
  }

  // -----------------------------------------------------------------------
  // Public API
  // -----------------------------------------------------------------------
  // （公開 API: 外部から呼ぶメソッド群）

  /** Number of tracked tools. （追跡中のツール数） */
  get size(): number {
    return this.trackedTools.length;
  }

  /** Current queue depth, exposed for scheduler-level queue stats. （現在の待ち行列の長さ。スケジューラー側のキュー統計用に公開） */
  get queuedSize(): number {
    return this.queuedCount;
  }

  /** Current execution concurrency, exposed for queue stats. （現在の同時実行数。キュー統計用に公開） */
  get runningSize(): number {
    return this.executingCount;
  }

  /** Whether all tools have been yielded or the executor is empty. （全ツールが受け渡し済みか（または空か）。seal() 済みであることも条件） */
  get isDrained(): boolean {
    return (
      this.sealed &&
      this.trackedTools.every((tool) => tool.status === 'yielded')
    );
  }

  /**
   * Add a tool call request. The tool is resolved, validated, and queued.
   * If concurrency rules permit, execution starts immediately.
   *
   * Must not be called after {@link seal}.
   *
   * 日本語
   * ツール呼び出しリクエストを追加する。ツールを解決し、並行安全性を判定し、キューに積む。
   * 並行実行のルールが許せば、即座に実行を開始する。
   *
   * {@link seal} の後に呼んではならない（cancelAll() 後も同様に例外）。
   */
  addTool(request: ToolCallRequestInfo): void {
    if (this.sealed) {
      throw new Error('Cannot add tools after seal()');
    }
    if (this.stopped) {
      throw new Error('Cannot add tools after cancelAll()');
    }

    const tool = this.resolveTool(request.name);
    const concurrencySafe = determineToolConcurrencySafety(tool, request.args);

    const tracked: TrackedTool = {
      index: this.trackedTools.length,
      request,
      tool,
      concurrencySafe,
      status: 'queued',
      invocation: undefined,
      executionResult: undefined,
      completionPromise: undefined,
      childAbortController: undefined,
      childAbortCleanup: undefined,
      startedAtMonotonic: undefined,
    };

    this.trackedTools.push(tracked);
    this.queuedCount++;
    this.notifyStatusChange(tracked, 'queued');

    this.tryStartQueued();
  }

  /**
   * Signal that no more tools will be added.
   * This allows `getRemainingResults()` to know when to terminate.
   *
   * 日本語
   * これ以上ツールが追加されないことを通知する。
   * これにより `getRemainingResults()` がいつ終了すればよいかを判断できる。
   */
  seal(): void {
    this.sealed = true;
    // If all tools already finished (before seal was called), signal the stream.
    // We check allCompleted() rather than isDrained because tools may be
    // 'completed' but not yet 'yielded' at this point — the consumer hasn't
    // started pulling results yet.
    // seal が呼ばれる前に全ツールが既に終わっていた場合は、ここでストリームに終了を通知する。
    // isDrained ではなく allCompleted() で判定するのは、この時点ではツールが 'completed' でも
    // まだ 'yielded' になっていない可能性があるため（利用側がまだ結果の取り出しを始めていない）。
    if (this.allCompleted()) {
      this.completionStream.done();
    }
  }

  /** Yield every currently completed result, stopping at an unsafe execution. （現時点で完了済みの結果をすべて yield する。実行中の unsafe ツールに当たったらそこで止まる） */
  // 【補足】`*` 付きのメソッドはジェネレーター（Java の Iterator を簡潔に書ける構文）。到着順に走査し、
  // completed なら yielded にして返す。まだ終わっていないツールに当たったときは:
  //   - preserveSubmissionOrder=true なら、順序を守るためそこで打ち切る。
  //   - 実行中の unsafe（変更系）ツールなら、その後ろの結果を先に返さないよう打ち切る
  //     （変更系ツールの結果より後の呼び出し結果を、変更より前に見せないため）。
  //   - それ以外（実行中の safe ツールや待機中）は飛ばして、後ろの完了済み結果を先に返す。
  *getCompletedResults(): Generator<ToolExecutionResult> {
    for (const tracked of this.trackedTools) {
      if (tracked.status === 'yielded') continue;
      if (tracked.status === 'completed') {
        tracked.status = 'yielded';
        this.notifyStatusChange(tracked, 'yielded');
        yield tracked.executionResult!;
      } else if (
        this.preserveSubmissionOrder ||
        (tracked.status === 'executing' && !tracked.concurrencySafe)
      ) {
        break;
      }
    }
  }

  /**
   * Async generator that yields results as concurrency barriers permit,
   * waiting for executing tools to complete as needed. It may start before
   * {@link seal}; sealing is still required for the generator to terminate.
   *
   * 日本語
   * 並行実行のバリアが許す順に結果を yield する非同期ジェネレーター。必要に応じて実行中ツールの
   * 完了を待つ。{@link seal} の前から回し始めてもよいが、ジェネレーターを終了させるには seal が必要。
   */
  async *getRemainingResults(): AsyncGenerator<ToolExecutionResult> {
    // First, yield anything already completed
    // まず、既に完了しているものを yield する
    yield* this.getCompletedResults();

    // Then wait for more completions
    // 次に、さらなる完了を待つ（完了の合図が来るたびに取り出せるものを取り出す）
    for await (const _ of this.completionStream) {
      yield* this.getCompletedResults();
    }

    // Final sweep — in case completions arrived between the last
    // stream event and the stream.done() call
    // 最後のひと掃き — 最後のストリームイベントと stream.done() 呼び出しの間に完了が届いた場合に備える
    yield* this.getCompletedResults();
  }

  /**
   * Cancel all non-terminal tools.
   *
   * 日本語
   * 終端状態でないツールをすべてキャンセルする。
   * 【補足】待機中（queued）のツールは即座にキャンセル済みとして完了させ、実行中（executing）の
   * ツールは子 AbortController を中断する（実際の完了処理は実行中の Promise 側の catch で行われる）。
   * skipCallIds に含まれる callId は対象外にできる。
   */
  cancelAll(
    reason = 'Operation cancelled',
    options?: { skipCallIds?: ReadonlySet<string> },
  ): void {
    // markCompleted re-enters scheduling. Close admission before completing any
    // queued call, including when cancellation originates in a completion hook.
    // markCompleted はスケジューリング処理に再入する（中で tryStartQueued を呼ぶ）。そのため、
    // 待機中の呼び出しを完了扱いにする前に受け付けを閉じておく。キャンセルが完了フック
    // （onToolCompleted）の中から発生した場合も同様。
    this.stopped = true;
    const skipCallIds = options?.skipCallIds;
    for (const tracked of this.trackedTools) {
      if (skipCallIds?.has(tracked.request.callId)) {
        continue;
      }

      if (tracked.status === 'queued') {
        this.markCompleted(tracked, {
          request: tracked.request,
          tool: tracked.tool,
          invocation: undefined,
          result: undefined,
          error: new Error(reason),
          cancelled: true,
          durationMs: 0,
          toolDenialKind: 'cancelled',
        });
      } else if (tracked.status === 'executing') {
        // Abort the child — the execution promise will handle the rest
        // 子コントローラーを中断する — 残りの処理は実行中の Promise が引き受ける
        tracked.childAbortController?.abort(reason);
      }
    }
  }

  /** Expose current ToolUseContext for consumers (e.g., Scheduler). （現在の ToolUseContext を利用側（例: Scheduler）へ公開する） */
  get currentContext(): ToolUseContext {
    return this.toolUseContext;
  }

  // -----------------------------------------------------------------------
  // Private — concurrency control
  // -----------------------------------------------------------------------
  // （非公開 — 並行実行の制御）

  /**
   * Determines whether a queued tool can start executing.
   *
   * Rules:
   * 1. If no tools are currently executing, always yes.
   * 2. If the candidate tool is NOT concurrency-safe, no.
   * 3. If ALL currently executing tools are concurrency-safe AND the
   *    candidate is concurrency-safe, yes.
   *
   * 日本語
   * 待機中のツールが実行を開始できるかを判定する。
   *
   * ルール:
   * 1. 実行中のツールが 1 つも無ければ、常に可。
   * 2. 候補ツールが並行安全でなければ、不可。
   * 3. 実行中のツールがすべて並行安全で、かつ候補も並行安全なら、可。
   * 【補足】その前提として、cancelAll 済みか、同時実行数が maxConcurrency に達していれば常に不可。
   */
  private canExecute(tracked: TrackedTool): boolean {
    if (this.stopped || this.executingCount >= this.maxConcurrency) {
      return false;
    }
    if (this.executingCount === 0) {
      return true;
    }

    if (!tracked.concurrencySafe) {
      return false;
    }

    // Must still scan executing tools to check their safety — but only when
    // we already know there are executing tools (executingCount > 0).
    // 実行中ツールの安全性を確認するために走査は必要 — ただし実行中ツールがあると
    // 分かっている場合（executingCount > 0）に限る。
    return this.trackedTools.every((e) => {
      if (e.status !== 'executing') return true;
      return e.concurrencySafe;
    });
  }

  /**
   * Scan queued tools and start any that pass `canExecute()`.
   *
   * A blocked unsafe tool stops the scan and forms a FIFO barrier. Safe tools
   * are considered independently and may start together.
   *
   * 日本語
   * 待機中のツールを走査し、`canExecute()` を通過したものを開始する。
   *
   * 開始できなかった unsafe ツールがあれば走査をそこで止め、FIFO のバリアになる（後ろのツールは
   * それを追い越さない）。safe ツールは個別に判定され、まとめて同時に開始されることがある。
   * 例: [Read, Read, Edit, Read] なら、Read 2 つが並列実行 → 終了後 Edit が単独実行 → 最後の Read。
   */
  private tryStartQueued(): void {
    if (this.parentSignal.aborted || this.stopped) {
      // Do not recurse through cancelAll while it is already marking results.
      // cancelAll が既に結果を完了扱いにしている最中なら、cancelAll を再帰的に呼ばない。
      if (!this.stopped) this.cancelAll();
      return;
    }
    for (const tracked of this.trackedTools) {
      if (this.stopped || this.parentSignal.aborted) break;
      if (tracked.status !== 'queued') continue;
      if (this.canExecute(tracked)) this.startExecution(tracked);
      else if (!tracked.concurrencySafe) break;
    }
  }

  // -----------------------------------------------------------------------
  // Private — execution
  // -----------------------------------------------------------------------
  // （非公開 — ツールの実行処理）

  // 【補足】ツールを executing に移し、専用の子 AbortController を作り、非同期実行を開始する。
  // executeTracked() の Promise は await せずに保持するだけ（完了は markCompleted で通知される）。
  private startExecution(tracked: TrackedTool): void {
    this.queuedCount--;
    tracked.status = 'executing';
    tracked.startedAtMonotonic = performance.now();
    // 每次调用各建一份记录；非枚举字段避免随工具参数发送给模型或公开 Hook 输入。
    // 呼び出しごとに記録用オブジェクトを 1 つずつ作る。列挙不可（enumerable: false）のフィールドに
    // することで、ツール引数と一緒にモデルへ送られたり、公開フックの入力に含まれたりするのを防ぐ。
    // 【補足】Object.defineProperties で JSON.stringify や Object.keys に現れないプロパティを付けている。
    // 拡張機能（extension）の実行記録・開始時刻として後段で参照される。
    Object.defineProperties(tracked.request, {
      extensionExecutionRawRecord: {
        value: {},
        enumerable: false,
        configurable: true,
      },
      extensionStartedAtMonotonicMs: {
        value: tracked.startedAtMonotonic,
        enumerable: false,
        configurable: true,
      },
    });
    this.executingCount++;

    // Create per-tool abort controller
    // ツールごとの AbortController を作る（親が中断されると子も中断される）
    const { controller, cleanup } = createChildAbortController(
      this.parentSignal,
    );
    tracked.childAbortController = controller;
    tracked.childAbortCleanup = cleanup;

    this.notifyStatusChange(tracked, 'executing');

    tracked.completionPromise = this.executeTracked(tracked);
  }

  // 【補足】1 つのツールを実際に実行する本体。どの経路でも必ず markCompleted() で終わる。
  //   1. ツールが見つからない → "not found" エラーで完了。
  //   2. build（引数検証）失敗 → INVALID_TOOL_PARAMS エラーで完了。
  //   3. 開始前に中断済み → キャンセルで完了。
  //   4. runToolUseLifecycle() で「実行前ゲート（フック・権限確認）→ executeTool」を実行。
  //      - 結果が無い（ゲートで拒否・フックエラー・検証失敗など）→ 拒否内容を結果メッセージにして完了。
  //      - 結果がある → ToolUseResultBuilder で履歴用メッセージを組み立てて完了。
  //   5. 例外 → 中断由来ならキャンセル（interrupted）、それ以外はエラーとして完了。
  private async executeTracked(tracked: TrackedTool): Promise<void> {
    const signal = tracked.childAbortController!.signal;
    const startedAtMonotonic = tracked.startedAtMonotonic!;
    // Pre-tool hooks update attribution for rewritten inputs before execution.
    // Keep this stage mutable while isolating each call from the loop context.
    // 実行前フック（pre-tool hook）が入力を書き換えた場合、実行前に帰属情報（attribution）を更新する。
    // この段階では可変にしておきつつ、各呼び出しをループ全体のコンテキストから切り離す
    // （スプレッド構文 `{ ...this.toolUseContext }` で浅いコピーを作っている）。
    const toolUseContext: ToolUseContext = {
      ...this.toolUseContext,
      extensionExecutionRawRecord: tracked.request.extensionExecutionRawRecord,
      extensionStartedAtMonotonicMs:
        tracked.request.extensionStartedAtMonotonicMs,
    };

    try {
      // If tool is undefined (unresolved), produce an error result
      // ツールが undefined（解決できなかった）なら、エラー結果を作る
      if (!tracked.tool) {
        const error = new Error(`Tool "${tracked.request.name}" not found.`);
        this.markCompleted(tracked, {
          request: tracked.request,
          tool: undefined,
          invocation: undefined,
          result: undefined,
          error,
          cancelled: false,
          durationMs: Math.round(performance.now() - startedAtMonotonic),
        });
        return;
      }

      // Build invocation (validate params)
      // invocation を build する（引数を検証する）
      let invocation: AnyToolInvocation;
      try {
        invocation = tracked.tool.build(tracked.request.args, toolUseContext);
        tracked.invocation = invocation;
      } catch (buildError) {
        const error = toError(buildError);
        const result = createInvalidToolParamsResult(error, buildError);
        this.markCompleted(tracked, {
          request: tracked.request,
          tool: tracked.tool,
          invocation: undefined,
          result,
          error,
          cancelled: false,
          durationMs: Math.round(performance.now() - startedAtMonotonic),
        });
        return;
      }

      // Check abort before starting
      // 開始前に中断されていないか確認する
      if (signal.aborted) {
        const error = new Error('Operation cancelled');
        this.markCompleted(tracked, {
          request: tracked.request,
          tool: tracked.tool,
          invocation,
          result: undefined,
          error,
          cancelled: true,
          durationMs: Math.round(performance.now() - startedAtMonotonic),
          toolDenialKind: 'cancelled',
        });
        return;
      }

      // 【補足】ツール実行のライフサイクル（./tool-execution-lifecycle.ts）に委ねる。
      // execute コールバック内で invocationStarted / invocationSettled を立て、
      // 「実際にツール本体が呼ばれたか・最後まで終わったか」を記録する（後で settlement の判定に使う）。
      // ゲートで入力が書き換えられた場合は、lifecycleResult.invocation が新しい invocation になる。
      const lifecycleResult = await runToolUseLifecycle({
        invocation,
        request: tracked.request,
        tool: tracked.tool!,
        signal,
        execute: async (effectiveInvocation, execSignal) => {
          tracked.invocationStarted = true;
          try {
            return await this.executeTool(
              effectiveInvocation,
              tracked.request,
              tracked.tool!,
              execSignal,
              toolUseContext,
            );
          } finally {
            tracked.invocationSettled = true;
          }
        },
        preExecutionGate: this.preExecutionGate,
        toolUseContext,
      });

      if (lifecycleResult.invocation) {
        invocation = lifecycleResult.invocation;
        tracked.invocation = invocation;
      }

      // 【補足】結果が無い = ツール本体の結果が得られなかったケース。モデルに返す内容を決める:
      //   - ゲートで拒否（denied）/ フックエラー → エラーメッセージを結果にする。権限拒否フックが
      //     再試行を求めていれば、その旨のメタメッセージ（isMeta: ユーザーに見せない内部メッセージ）を追加。
      //   - build 段階の失敗 → 引数エラーの結果。
      //   - validation 段階 → lifecycle が返した結果をそのまま使う。
      //   - それ以外（キャンセル等）→ 結果なし（undefined）。
      if (!lifecycleResult.result) {
        const error =
          lifecycleResult.error ?? new Error('Tool execution failed');
        const isGateBlocked =
          lifecycleResult.preExecutionStatus === 'denied' ||
          lifecycleResult.preExecutionStatus === 'hook-error';

        const blockedResult: ToolResult | undefined = isGateBlocked
          ? {
              llmContent: error.message,
              returnDisplay: error.message,
              error: {
                type:
                  lifecycleResult.errorType ?? ToolErrorType.EXECUTION_FAILED,
                message: error.message,
              },
              ...(lifecycleResult.permissionDeniedHookRetry
                ? {
                    newMessages: [
                      {
                        role: 'user' as const,
                        content: PERMISSION_DENIED_HOOK_RETRY_MESSAGE,
                        isMeta: true,
                      },
                    ],
                  }
                : {}),
            }
          : lifecycleResult.stage === 'build'
            ? createInvalidToolParamsResult(error, lifecycleResult.error)
            : lifecycleResult.stage === 'validation'
              ? lifecycleResult.result
              : undefined;
        const blockedResultMessages = blockedResult
          ? new ToolUseResultBuilder(
              tracked.request.callId,
              tracked.request.name,
            )
              .addToolResult(
                partListUnionToContent(blockedResult.llmContent),
                !!blockedResult.error,
              )
              .addNewMessages(blockedResult.newMessages)
              .build()
          : undefined;

        this.markCompleted(tracked, {
          request: tracked.request,
          tool: tracked.tool,
          invocation:
            lifecycleResult.stage === 'build' ? undefined : invocation,
          result: blockedResult,
          error,
          cancelled: lifecycleResult.cancelled,
          durationMs: Math.round(performance.now() - startedAtMonotonic),
          resultMessages: blockedResultMessages,
          toolDenialKind: lifecycleResult.toolDenialKind,
          userFeedback: lifecycleResult.userFeedback,
          decisionReasonType: lifecycleResult.decisionReasonType,
          decisionReason: lifecycleResult.decisionReason,
        });
        return;
      }

      const result = lifecycleResult.result;
      const cancelled = lifecycleResult.cancelled;
      const failed = isToolResultFailure(result);

      // Build resultMessages via ToolUseResultBuilder
      // ToolUseResultBuilder で resultMessages（履歴に積むメッセージ列）を組み立てる。
      // 【補足】tool_result 本体 → newMessages（ツールが追加したいメッセージ）→ ターン終了要求（endsTurn）の
      // 停止メッセージ、の順に積む。contextModifier はコンテキストを変更する関数で、tool_result に添付される。
      const builder = new ToolUseResultBuilder(
        tracked.request.callId,
        tracked.request.name,
      );
      builder.addToolResult(
        partListUnionToContent(result.llmContent),
        failed,
        result.contextModifier,
      );
      builder.addNewMessages(result.newMessages);
      if (result.endsTurn) {
        builder.addStop(`Tool ${tracked.request.name} requested end of turn`);
      }

      const builtMessages = builder.build();
      runLogger.log(
        `[STE] Tool "${tracked.request.name}" (callId=${tracked.request.callId}): ` +
          `newMessages=${result.newMessages?.length ?? 0}, ` +
          `contextModifier=${!!result.contextModifier}, ` +
          `endsTurn=${!!result.endsTurn}, ` +
          `resultMessages=${builtMessages.length} ` +
          `(types: ${builtMessages.map((m) => m.message.type).join(', ')})`,
      );

      this.markCompleted(tracked, {
        request: tracked.request,
        tool: tracked.tool,
        invocation,
        result,
        error: lifecycleResult.error,
        cancelled,
        durationMs: Math.round(performance.now() - startedAtMonotonic),
        resultMessages: builtMessages,
        toolDenialKind: lifecycleResult.toolDenialKind,
        userFeedback: lifecycleResult.userFeedback,
        decisionReasonType: lifecycleResult.decisionReasonType,
        decisionReason: lifecycleResult.decisionReason,
      });
    // 【補足】ここに来るのは executeTool などが例外を投げた場合。中断が原因かどうかを判定し、
    // 中断ならログを出さずに interrupted として、それ以外は警告ログを出してエラーとして完了させる。
    } catch (execError) {
      const cancelled = isCancelledError(execError, signal);
      const err = toError(execError);
      if (!cancelled) {
        runLogger.warn(
          `[STE] Tool "${tracked.request.name}" (callId=${tracked.request.callId}) execution threw: ${err.message}`,
        );
      }

      this.markCompleted(tracked, {
        request: tracked.request,
        tool: tracked.tool,
        invocation: tracked.invocation,
        result: undefined,
        error: err,
        cancelled,
        durationMs: Math.round(performance.now() - startedAtMonotonic),
        ...(cancelled ? { toolDenialKind: 'interrupted' as const } : {}),
      });
    }
  }

  // -----------------------------------------------------------------------
  // Private — completion bookkeeping
  // -----------------------------------------------------------------------
  // （非公開 — 完了時の記録・後処理）

  // 【補足】ツールを completed に遷移させる唯一の場所。処理順が重要:
  //   1. queued/executing 以外からの遷移は無視（二重完了の防止）。カウンターを更新する。
  //   2. settlement（実行の証拠）を決める: 本体未呼び出し → not_started、本体が最後まで終わり
  //      キャンセルでもない → completed、それ以外 → unknown（途中で中断され、副作用の有無が不明）。
  //   3. 子 AbortController のリスナーを解除する。
  //   4. unsafe ツールなら contextModifier で共有コンテキストを更新する。
  //   5. onToolCompleted コールバック → 完了ストリームへ合図 → 待機中ツールの開始 → 全完了ならストリーム終了。
  // コールバックの例外はログに出すだけで、スケジューリングは止めない。
  private markCompleted(
    tracked: TrackedTool,
    result: ToolExecutionResult,
  ): void {
    // Guard: only transition from queued or executing
    // ガード: queued か executing からの遷移のみ許可する
    if (tracked.status !== 'queued' && tracked.status !== 'executing') {
      return;
    }

    if (tracked.status === 'queued') {
      this.queuedCount--;
    } else if (tracked.status === 'executing') {
      this.executingCount--;
    }
    result.settlement = !tracked.invocationStarted
      ? 'not_started'
      : tracked.invocationSettled && !result.cancelled
        ? 'completed'
        : 'unknown';
    tracked.status = 'completed';
    tracked.executionResult = result;
    this.terminalCount++;
    this.notifyStatusChange(tracked, 'completed');

    // Clean up child abort controller
    // 子 AbortController（親シグナルへのリスナー）を後始末する
    tracked.childAbortCleanup?.();
    tracked.childAbortCleanup = undefined;

    // Shared context is mutable only behind an exclusive unsafe barrier.
    // 共有コンテキストを変更できるのは、排他的な unsafe バリアの後ろ（単独実行が終わった時点）だけ。
    // 【補足】並列実行中の safe ツールが同時にコンテキストを書き換えると競合するため、safe ツールの
    // contextModifier は無視される。
    if (result.result?.contextModifier && !tracked.concurrencySafe) {
      try {
        this.toolUseContext = result.result.contextModifier(
          this.toolUseContext,
        );
      } catch (error) {
        runLogger.warn(
          `[STE] contextModifier failed for "${tracked.request.name}" (callId=${tracked.request.callId}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    try {
      this.onToolCompleted?.(result);
    } catch (error) {
      runLogger.warn(
        `[STE] onToolCompleted callback failed for "${tracked.request.name}" (callId=${tracked.request.callId}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    // Notify the completion stream so getRemainingResults() can make progress
    // Using void 0 to satisfy Stream<void> type - the value is not used, just the signal
    // 完了ストリームに通知して、getRemainingResults() が先へ進めるようにする。
    // Stream<void> 型を満たすために void 0（= undefined）を使っている。値は使われず、合図としてだけ機能する。

    this.completionStream.enqueue(void 0 as unknown as void);

    // Now that a slot freed up, try starting queued tools
    // 実行枠が 1 つ空いたので、待機中のツールの開始を試みる
    this.tryStartQueued();

    // Check if we're fully drained
    // すべて終わったかを確認する（seal 済みかつ全完了ならストリームを終了）
    if (this.sealed && this.allCompleted()) {
      this.completionStream.done();
    }
  }

  /** Check if all tracked tools are in a terminal state (completed or yielded). （追跡中の全ツールが終端状態（completed か yielded）にあるかを確認する） */
  private allCompleted(): boolean {
    return this.terminalCount >= this.trackedTools.length;
  }

  /** Status observers are notifications and must never control scheduling. （状態の監視者（observer）は通知を受けるだけで、スケジューリングを左右してはならない（例外も握りつぶしてログだけ出す）） */
  private notifyStatusChange(
    tracked: TrackedTool,
    status: TrackedToolStatus,
  ): void {
    try {
      this.onStatusChange?.(tracked.request, status, tracked.tool);
    } catch (error) {
      runLogger.warn(
        `[STE] onStatusChange callback failed for "${tracked.request.name}" (callId=${tracked.request.callId}, status=${status}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
