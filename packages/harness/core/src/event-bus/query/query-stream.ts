/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { getConversationMetering } from '../../usage/conversation-metering.js';
import { RequestPreparationTiming } from '../../model-request/preparation-timing.js';
import { randomUUID } from 'node:crypto';
import type { AgentLoopContext } from '../../config/agent-loop-context.js';
import type { Config } from '../../config/config.js';
import type { ModelPolicySelectContext } from '../../core/model-policy.js';
import { queryModelSelectContext } from '../../core/model-policy.js';
import type { QueryEvent, Terminal } from '../../core/query-event.js';
import type { QueryParams } from '../../core/query-params.js';
import { createHistoryOnlyRuntimeState } from '../../core/query-runtime-state.js';
import { QueryTurn } from '../../core/query-turn.js';
import { TaskRunStatsAccumulator } from '../../core/task-run-stats.js';
import { buildStartupMemoryPrefix } from '../../prompts/context-injection.js';
import { cloneUsage } from '../../protocol/provider/empty-usage.js';
import { isCancellationError } from '../../utils/errors.js';
import { extractUserVisiblePromptText } from '../../utils/promptTextUtils.js';
import { runLogger } from '../../utils/runLogger.js';
import { createBusEvent, type QueryEventBus } from '../bus.js';
import type { QueryCancelReason } from '../events.js';
import type { AnyHandleResult } from '../results.js';
import { createQueryEventBus, type QueryEventRuntime } from '../runtime.js';
import type {
  QueryControl,
  QueryEndNotificationState,
  QueryInput,
  QueryState,
} from '../state.js';

// 【補足】このファイルの役割:
// エージェントループの公開入口 query()（core/agent-loop.ts）が呼ぶ createQueryStream() の実装。
// イベントバス方式のループを「利用者から見た 1 本の AsyncGenerator<QueryEvent, Terminal>」に変換する。
// 構造（外側から順に）:
//   QueryStream   … AsyncGenerator を自前実装したアダプター。return()/throw() で即座にキャンセルを伝える
//   runQuery()    … ターンのライフサイクル（QueryTurn）と終了通知（QueryEnd フック）を管理
//   listen()      … QueryState を作って query.submitted を発行し、出力イベントを順に yield する
//   QueryListener … バスを購読し、出力のバッファリング・終了検知・キャンセル発行を行う
// 会話の進行そのもの（モデル要求・ツール実行）は 3 つのハンドラー（runtime.ts で登録）が担い、
// このファイルは「入口と出口」だけを扱う。

/** Bound on waiting for the handlers to settle after an early close. （早期に close された後、ハンドラーの後始末を待つ時間の上限: 10 秒） */
const CLOSE_SETTLEMENT_CAP_MS = 10_000;

const NO_RESULT: AnyHandleResult = { source: 'query', result: undefined };

// 【補足】QueryListener.next() が返す要素。event=出力イベント 1 件、finished=クエリ終了、closed=利用者が読むのをやめた。
type ListenerItem =
  | { kind: 'event'; event: QueryEvent }
  | { kind: 'finished' }
  | { kind: 'closed' };

/**
 * query()'s view of the bus: buffers outputs in order, observes the end of
 * the query and turns caller abort, consumer close and Conversation failure
 * into query.cancelled. Never references a handler or decides a next step.
 *
 * 日本語
 * query() から見たバスの窓口。出力を順番どおりにバッファし、クエリの終了を監視し、
 * 呼び出し側の中断・利用者の close・Conversation の失敗を query.cancelled に変換する。
 * ハンドラーを直接参照したり、次に何をするかを決めたりはしない。
 *
 * 【補足】仕組み: バスのリスナー（プッシュ型）と、利用者の next() 呼び出し（プル型）の橋渡し。
 * - バスから query.output が届くと buffer に積み、待機中の next() を wake() で起こす
 * - next() は buffer が空なら Promise で待つ（Java の BlockingQueue.take() に近いが、スレッドは止めない）
 * - Conversation が失敗したら cancel してから、最大 capWait() の時間だけ終了を待って強制的に finished にする
 */
class QueryListener {
  // 【補足】resolveFinished! の `!` は「コンストラクター内で必ず代入される」とコンパイラーに伝える
  // 確定代入アサーション（Promise の executor が同期実行されるため実際に代入される）。
  private readonly buffer: QueryEvent[] = [];
  private wake?: () => void;
  private cancelled = false;
  private conversationFailure?: { error: unknown };
  closed = false;
  finished = false;
  private resolveFinished!: () => void;
  readonly finishedPromise = new Promise<void>((resolve) => {
    this.resolveFinished = resolve;
  });
  private readonly unsubscribe: () => void;

  constructor(
    private readonly bus: QueryEventBus,
    private readonly state: QueryState,
  ) {
    const { queryId } = state.input;
    this.unsubscribe = bus.subscribe(
      'query',
      ['query.output', 'query.finished', 'handler.failed'],
      (event) => {
        if (event.type === 'query.output') {
          if (!this.closed && !this.finished) {
            this.buffer.push(event.data.event);
            this.notify();
          }
          return NO_RESULT;
        }
        if (event.type === 'query.finished') {
          this.markFinished();
          return NO_RESULT;
        }
        if (event.type === 'handler.failed') {
          if (event.data.source !== 'conversation') return NO_RESULT;
          this.conversationFailure ??= { error: event.data.error };
          this.cancel('conversation_failed');
          void this.capWait().then(() => this.markFinished());
        }
        return NO_RESULT;
      },
      { name: `query:${queryId}`, queryId },
    );
  }

  get failure(): { error: unknown } | undefined {
    return this.conversationFailure;
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  private markFinished(): void {
    if (this.finished) return;
    this.finished = true;
    this.resolveFinished();
    this.notify();
  }

  // 【補足】クエリ開始を ConversationHandler に知らせる（conversation/submit.ts が処理する）。
  submit(): void {
    this.bus.publish(createBusEvent('query.submitted', this.state.input, {}));
  }

  // 【補足】一度だけ実行されるキャンセル処理: 共有の AbortController を abort し、query.cancelled を発行する。
  cancel(reason: QueryCancelReason, signalReason?: unknown): void {
    if (this.cancelled) return;
    this.cancelled = true;
    // Handlers read the shared signal; the event tells them it happened.
    // ハンドラーは共有のシグナルを読む。イベントは「キャンセルが起きた」ことを伝えるためのもの。
    this.state.control.abort.abort(signalReason);
    this.bus.publish(
      createBusEvent('query.cancelled', this.state.input, {
        reason,
        ...(signalReason !== undefined ? { signalReason } : {}),
      }),
    );
  }

  /** Consumer closed: cancel at once and drop what it will never read. （利用者が close した: 即座にキャンセルし、もう読まれない出力は捨てる） */
  close(reason: QueryCancelReason): void {
    if (this.closed) return;
    this.closed = true;
    this.buffer.length = 0;
    if (!this.finished) this.cancel(reason);
    this.notify();
  }

  // 【補足】次の要素を 1 件返す。優先順位: closed → バッファの出力 → finished → それも無ければ wake されるまで待つ。
  // finished より先にバッファを返すので、終了前に出た出力は取りこぼさない。
  async next(): Promise<ListenerItem> {
    for (;;) {
      if (this.closed) return { kind: 'closed' };
      const event = this.buffer.shift();
      if (event) return { kind: 'event', event };
      if (this.finished) return { kind: 'finished' };
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }

  // 【補足】終了（finishedPromise）を待つが、上限時間で打ち切る Promise を返す。
  // ツール決着の期限（toolSettlementDeadlineMs）があれば、それ + 1 秒（最低 1 秒、最大 10 秒）を上限にする。
  // timer.unref() は「このタイマーだけが残っていても Node.js プロセスの終了を妨げない」設定。
  private capWait(): Promise<void> {
    const deadline = this.state.input.params.toolSettlementDeadlineMs;
    const capMs =
      deadline === undefined
        ? CLOSE_SETTLEMENT_CAP_MS
        : Math.min(
            CLOSE_SETTLEMENT_CAP_MS,
            Math.max(1_000, deadline - Date.now() + 1_000),
          );
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, capMs);
      timer.unref?.();
      void this.finishedPromise.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Waits for query.finished, bounded so a stuck handler cannot hang close. （query.finished を待つ。ハンドラーが固まっても close が止まらないよう、待ち時間に上限がある） */
  waitFinished(): Promise<void> {
    return this.finished ? Promise.resolve() : this.capWait();
  }

  dispose(): void {
    this.unsubscribe();
  }
}

// 【補足】現在の AsyncLocalStorage の文脈（セッション ID 等）をまるごと保存し、後で同じ文脈で関数を実行できる
// 関数を返す。AsyncLocalStorage.snapshot() は新しい Node.js にしか無いため、無ければ素通しで実行する。
// state.input.runInContext として各ハンドラーが使う（例: llm-handler.ts の handle()）。
// 【補足】バスの配送は別のマイクロタスクで動くため、そのままだと query() 呼び出し時の文脈が失われる。
function captureAsyncContext(): <T>(fn: () => T) => T {
  const snapshot = (
    AsyncLocalStorage as unknown as {
      snapshot?: () => <R>(fn: () => R) => R;
    }
  ).snapshot?.();
  return snapshot ? (fn) => snapshot(fn) : (fn) => fn();
}

function toolAgentContextFor(
  config: Config,
  options: QueryParams,
): AgentLoopContext {
  const { toolRegistry, agentContext } = options;
  // The root query resolves tools from Config; a host-supplied registry (e.g.
  // one that mounts host-only tools) is overlaid so schema and execution agree.
  // ルートのクエリは Config からツールを解決する。ホストが渡したツール登録簿（例: ホスト専用ツールを
  // 組み込んだもの）がある場合はそれを上に重ね、モデルに見せるスキーマと実際の実行対象を一致させる。
  // 【補足】Object.create(config, {...}) は config をプロトタイプに持つ新オブジェクトを作り、
  // toolRegistry だけを上書きする（Config のメソッドはそのまま使える）。Java でいえば委譲ラッパーに近い。
  const rootToolRegistry =
    toolRegistry && toolRegistry !== config.getToolRegistry?.()
      ? toolRegistry
      : undefined;
  return (agentContext ??
    (rootToolRegistry
      ? // eslint-disable-next-line eslint-js/no-restricted-syntax -- Preserve Config methods while shadowing its getter.
        Object.create(config, {
          toolRegistry: {
            value: rootToolRegistry,
            writable: true,
            enumerable: true,
            configurable: true,
          },
        })
      : config)) as AgentLoopContext;
}

// 【補足】クエリ終了時に QueryEnd フックを発火する（HookSystem.fireQueryEndEvent）。
// サブエージェント・横道の質問（side_question）・フック用プロンプト、またはリクエストセット ID が無い場合は発火しない。
// 会話の使用量（課金メータリング）やターンのタイミング情報も添えて渡す。
async function fireQueryEndSafely(
  options: QueryParams,
  state: QueryEndNotificationState,
  reason: Terminal['reason'],
): Promise<void> {
  if (
    options.isSubagent ||
    options.modelPurpose === 'side_question' ||
    options.modelPurpose === 'hook_prompt' ||
    !state.requestSetId
  ) {
    return;
  }
  await options.config
    ?.getHookSystem?.()
    ?.fireQueryEndEvent(
      state.requestSetId,
      state.businessId,
      state.model,
      reason,
      {
        selectedModelDisplayName: state.selectedModelDisplayName,
        conversationUsage:
          options.config && state.businessId
            ? getConversationMetering(options.config.getBuiltinSessionContext())
                .snapshot(options.sessionId)
                .find(([id]) => id === state.businessId)?.[1]
            : undefined,
        businessId: state.businessId,
        requestSetId: state.requestSetId,
        turnTiming: options.requestPreparationTiming?.turn.snapshot(),
      },
    );
}

// 【補足】クエリ単位の中断制御を作る。AbortSignal.any() で「abort か turnAbort のどちらかが中断されたら中断」
// となる合成シグナルを作り、ツール実行に渡す（state.ts の QueryControl 参照）。
function createQueryControl(): QueryControl {
  const abort = new AbortController();
  const turnAbort = new AbortController();
  const toolSignal = AbortSignal.any([abort.signal, turnAbort.signal]);
  return {
    abort,
    turnAbort,
    toolSignal,
    queryLifecycle: {
      signal: toolSignal,
      cleanups: new Set(),
      admissionGuards: new Set(),
    },
  };
}

// 【補足】QueryStream と listen() の間で共有する可変の制御情報。
// listen() がまだ始まっていないうちに close された場合でも closeReason を記録しておき、後で反映できる。
interface StreamControl {
  listener?: QueryListener;
  state?: QueryState;
  runtime?: QueryEventRuntime;
  closeReason?: QueryCancelReason;
}

/**
 * Creates the query state, submits it and yields its outputs until finished.
 *
 * 日本語
 * クエリの状態を作成して投入（submit）し、終了するまで出力を yield し続ける。
 *
 * 【補足】処理の流れ:
 * 1. 引数の検証（Config 必須、systemPrompt と resolveSystemPrompt は排他）
 * 2. イベントバス一式を用意（外部から渡されなければ新規作成）
 * 3. モデル選択の入力を作り、store.create() で QueryState を初期値付きで生成
 * 4. QueryListener を作り、呼び出し側の AbortSignal を query.cancelled に結びつける
 * 5. query.submitted を発行し、listener.next() で出力を受け取っては yield する
 * 6. 終了したら state.terminal（終了理由）を返す。例外で終わっていれば再スロー
 * 7. finally: 途中で抜けた場合は close して後始末を（上限付きで）待ち、購読を解除する
 * base の型 Omit<QueryInput, ...> は「QueryInput から列挙したキーを除いた型」= runQuery() 側で決める項目だけ。
 */
async function* listen(
  options: QueryParams,
  control: StreamControl,
  base: Omit<
    QueryInput,
    | 'queryId'
    | 'config'
    | 'promptText'
    | 'startTime'
    | 'toolAgentContext'
    | 'selectInput'
    | 'startupMemoryPrefix'
    | 'runInContext'
    | 'params'
  >,
  signal: AbortSignal,
): AsyncGenerator<QueryEvent, Terminal> {
  const config = options.config;
  if (!config) {
    throw new Error(
      'A session Config is required for ModelProvider inference.',
    );
  }
  if (
    options.systemPrompt !== undefined &&
    options.resolveSystemPrompt !== undefined
  ) {
    throw new Error(
      'QueryParams.systemPrompt and resolveSystemPrompt are mutually exclusive.',
    );
  }
  const runtime = options.eventBus ?? createQueryEventBus();
  control.runtime = runtime;
  const workdirs =
    options.workdirs ?? config.getWorkspaceContext().getDirectories();
  const selectInput = {
    overrideSelection: options.querySelection,
    parentSelection: options.parentSelection,
    ...queryModelSelectContext({
      purpose: options.modelPurpose,
      isSubagent: options.isSubagent,
    }),
    ...(workdirs.length > 0 ? { workdirs } : {}),
  } satisfies ModelPolicySelectContext;
  // 【補足】satisfies は「型に合っているか検査するが、推論された具体的な型は保ったまま」にする演算子（TS 4.9+）。
  // params から signal を外すのは、ハンドラーが呼び出し側の signal を直接読まず control.abort を使うため。
  const params: QueryParams = { ...options, signal: undefined };
  const state = runtime.store.create(
    {
      ...base,
      queryId: randomUUID(),
      params,
      config,
      promptText: extractUserVisiblePromptText(options.prompt),
      startTime: Date.now(),
      toolAgentContext: toolAgentContextFor(config, options),
      selectInput,
      startupMemoryPrefix: buildStartupMemoryPrefix(
        options.startupMemoryContext,
      ),
      runInContext: captureAsyncContext(),
    },
    {
      control: createQueryControl(),
      flow: {
        llmInFlight: false,
        toolsInFlight: false,
        finishing: false,
        businessFinishStarted: false,
      },
      runtime: createHistoryOnlyRuntimeState({ history: [] }),
      toolUseContext: { signal },
      lastRequestPrefixMessages: [],
      usage: cloneUsage(),
      requestIndex: 0,
      cumulativeResponseText: '',
      toolStreamRecoveryCount: 0,
      sessionContextReason: options.messages?.some(
        (message) =>
          message.type === 'system' && message.subtype === 'compact_boundary',
      )
        ? 'compaction'
        : 'session_start',
      task: { started: false, terminalReported: false },
    },
  );
  control.state = state;
  const listener = new QueryListener(runtime.bus, state);
  control.listener = listener;
  if (control.closeReason) listener.close(control.closeReason);
  // The caller is never aborted back; outputs keep flowing until finished.
  // 呼び出し側のシグナルを逆に abort することはない。中断後も、終了するまで出力は流れ続ける。
  // 【補足】中断しても即座に終わるわけではなく、ハンドラーが後片付け（中断メッセージやツール結果の確定）を
  // 出力し終えて query.finished が来るまで yield が続く。
  const onAbort = () => listener.cancel('abort', signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    listener.submit();
    if (signal.aborted) onAbort();
    for (;;) {
      const item = await listener.next();
      if (item.kind === 'event') {
        yield item.event;
        continue;
      }
      if (item.kind === 'closed') return undefined as never;
      break;
    }
    const slot = state.terminal;
    if (!slot) {
      throw (
        listener.failure?.error ??
        new Error('Query finished without a terminal.')
      );
    }
    if (slot.thrown) throw slot.thrownError;
    return slot.terminal!;
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (!listener.finished) {
      listener.close(control.closeReason ?? 'consumer_return');
      await listener.waitFinished();
    }
    listener.dispose();
  }
}

/**
 * The outer query generator: turn lifecycle and QueryEnd around
 * the listener. Synchronous validation stays in query(); nothing is submitted
 * before the first next().
 *
 * 日本語
 * 外側のクエリジェネレーター。リスナーの周りで、ターンのライフサイクルと QueryEnd を管理する。
 * 同期的な検証は query() 側に残し、最初の next() が呼ばれるまでは何も投入しない。
 *
 * 【補足】ジェネレーター関数は呼んだだけでは本体が動かず、最初の next() で初めて実行が始まる（遅延実行）。
 * 処理の流れ:
 * 1. メイン会話なら準備時間の計測器（RequestPreparationTiming）を用意
 * 2. QueryTurn（ターンフックの管理）を作る。統計収集モジュールと利用者指定のフックを登録
 * 3. listen() の出力を turn.observe() に見せつつ yield。開始されたコマンドの uuid を記録
 * 4. 終了時、開始済みコマンドに completed / cancelled のライフサイクルイベントを出す
 * 5. finally（3 重のネスト）で必ず: 内側ストリームを閉じる → turn.complete() → QueryEnd フック →
 *    状態の削除とバスの破棄（自分で作ったバスのときだけ）。どこかで例外が出ても後続の片付けは実行される。
 */
async function* runQuery(
  options: QueryParams,
  initialModel: string,
  control: StreamControl,
): AsyncGenerator<QueryEvent, Terminal> {
  const ownsTiming =
    !options.isSubagent &&
    options.modelPurpose === undefined &&
    !options.requestPreparationTiming;
  if (ownsTiming) {
    options = {
      ...options,
      requestPreparationTiming: new RequestPreparationTiming(performance.now()),
    };
  }
  const { sessionId } = options;
  const signal = options.signal ?? new AbortController().signal;
  const taskRunStats = new TaskRunStatsAccumulator();
  const turn = new QueryTurn({
    turnId: options.promptId,
    sessionId,
    agentId: options.isSubagent
      ? (options.agentId ?? options.promptId)
      : undefined,
    isSubagent: options.isSubagent,
    signal,
    modules: [
      taskRunStats.turnHookModule,
      ...(options.turnHookFactories ?? []).map((createModule) =>
        createModule(),
      ),
    ],
  });
  const queryEndState: QueryEndNotificationState = {
    requestSetId:
      options.userMessage?.requestSetId ?? options.preallocatedRequestSetId,
    model: initialModel,
  };

  const stream = await listen(
    options,
    control,
    {
      sessionId,
      parentQueryId: options.parentQueryId,
      turn,
      taskRunStats,
      queryEndState,
    },
    signal,
  );

  const startedCommandUuids = new Set<string>();
  let fallbackReason: Terminal['reason'] = 'abort';
  let result: IteratorResult<QueryEvent, Terminal> | undefined;
  try {
    result = await stream.next();
    while (!result.done) {
      const event = result.value;
      turn.observe(event);
      if (event.type === 'command_lifecycle' && event.state === 'started') {
        startedCommandUuids.add(event.uuid);
      }
      yield event;
      result = await stream.next();
    }

    const terminal = result.value;
    // The consumer closed while a next() was pending.
    // next() の待機中に利用者が close した場合（終了値が無い）。
    if (!terminal) return undefined as never;
    fallbackReason = terminal.reason;
    const terminalState =
      terminal.reason === 'end_turn' || terminal.reason === 'max_turns'
        ? 'completed'
        : 'cancelled';
    for (const commandUuid of startedCommandUuids) {
      yield {
        type: 'command_lifecycle',
        uuid: commandUuid,
        state: terminalState,
      };
    }
    return terminal;
  } catch (error) {
    fallbackReason = isCancellationError(error, signal) ? 'abort' : 'error';
    queryEndState.reason ??= fallbackReason;
    throw error;
  } finally {
    if (!result?.done) {
      try {
        await stream.return(undefined as never);
      } catch (error) {
        runLogger.debug(
          '[AgentLoop] Failed to close query implementation:',
          error,
        );
      }
    }
    try {
      await turn.complete(queryEndState.reason ?? fallbackReason);
    } finally {
      try {
        await fireQueryEndSafely(
          options,
          queryEndState,
          queryEndState.reason ?? fallbackReason,
        );
      } finally {
        if (control.state) {
          control.runtime?.store.delete(control.state.input.queryId);
        }
        if (control.runtime && control.runtime !== options.eventBus) {
          control.runtime.dispose();
        }
      }
    }
  }
}

/**
 * Controlled adapter: return()/throw() publish the cancellation immediately,
 * even while a next() is pending, instead of waiting for the next yield.
 *
 * 日本語
 * 制御付きのアダプター。return()/throw() が呼ばれたら、next() が待機中であっても、
 * 次の yield を待たずに即座にキャンセルを発行する。
 *
 * 【補足】通常の async function* で作ったジェネレーターは、next() の処理中に return() を呼んでも
 * 次の yield 地点まで反映されない（例: モデルの応答待ちで数十秒止まる）。そこで AsyncGenerator
 * インターフェースを自前で実装し、return()/throw() の時点で listener.close() を呼んで即キャンセルする。
 * [Symbol.asyncIterator] は `for await` で使えるようにするため、[Symbol.asyncDispose] は
 * `await using` 構文（Java の try-with-resources 相当）で自動的に閉じられるようにするため。
 */
class QueryStream implements AsyncGenerator<QueryEvent, Terminal> {
  private readonly control: StreamControl = {};
  private readonly inner: AsyncGenerator<QueryEvent, Terminal>;

  constructor(options: QueryParams, initialModel: string) {
    this.inner = runQuery(options, initialModel, this.control);
  }

  next(): Promise<IteratorResult<QueryEvent, Terminal>> {
    return this.inner.next();
  }

  return(
    value?: Terminal | PromiseLike<Terminal>,
  ): Promise<IteratorResult<QueryEvent, Terminal>> {
    this.close('consumer_return');
    return this.inner.return(value as Terminal);
  }

  throw(error?: unknown): Promise<IteratorResult<QueryEvent, Terminal>> {
    this.close('consumer_throw');
    return this.inner.throw(error);
  }

  private close(reason: QueryCancelReason): void {
    this.control.closeReason ??= reason;
    this.control.listener?.close(reason);
  }

  [Symbol.asyncIterator](): this {
    return this;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.return();
  }
}

// 【補足】公開関数。core/agent-loop.ts の query() から呼ばれる。
export function createQueryStream(
  options: QueryParams,
  initialModel: string,
): AsyncGenerator<QueryEvent, Terminal> {
  return new QueryStream(options, initialModel);
}
