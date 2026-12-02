/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part, PartListUnion } from '@google/genai';
import type { Config } from '../config/config.js';
import type { RuntimeContentGeneratorView } from '../agents/runtime/agent-context.js';
import { goalToolResultProvenance } from '../goals/goal-tool-result-provenance.js';
import { findPlanModeEntryBatchBoundaryIndex } from './plan-mode-entry-policy.js';
import { finalizeToolResponses } from '../tools/tool-response-finalizer.js';
import type { ToolResultDisplay } from '../tools/tools.js';
import { SendMessageType } from './client.js';
import type { LlmClient, SendMessageOptions } from './client.js';
import {
  CoreToolScheduler,
  type CompletedToolCall,
  type OutputUpdateHandler,
  type ScheduledToolCall,
} from './coreToolScheduler.js';
import {
  getCachedToolCallFingerprint,
  isReplayOfHandledToolCall,
  recordHandledToolCall,
} from './toolCallIdUtils.js';
import {
  createDuplicateProviderToolCallResponse,
  findRepeatedDuplicateProviderToolCall,
  LlmEventType,
  markDuplicateProviderToolCallResponseSent,
  type ServerLlmStreamEvent,
  type ToolCallRequestInfo,
  type ToolCallResponseInfo,
  Turn,
  type TurnRunOptions,
} from './turn.js';
import type { LlmChat } from './llm-chat.js';
import { runAgentLoopOnBus } from '../event-bus/adapter.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('AGENT_LOOP');

type SchedulerOptions = ConstructorParameters<typeof CoreToolScheduler>[0];

export type AgentLoopStopReason =
  /** The model stopped calling tools. （モデルがツールを呼ばなくなりました。） */
  | 'completed'
  /** `maxRounds` was reached with tool results still to send (`parts`). （maxRounds に達し、未送信のツール結果を parts に保持しています。） */
  | 'next_round'
  /**
   * The loop's signal was aborted. A cancel that comes only from a signal the
   * client merged in, such as a Goal turn's, ends the round like a response
   * without tool calls.
   *
   * 日本語
   * ループのシグナルが中断されました。
   * ゴールのターンなど、クライアントが統合したシグナルだけによるキャンセルの場合は、ツール呼び出しのない応答と同じようにラウンドを終了します。
   */
  | 'cancelled'
  | 'loop_detected'
  | 'duplicate_provider_call'
  /** A tool result asked to end the turn (`parts` holds the results). （ツールの結果がターンの終了を要求しました。parts に結果が入ります。） */
  | 'tool_ended_turn'
  /**
   * A tool hook returned `continue: false` (`parts` holds the results,
   * `hookStopReason` the reason to show).
   *
   * 日本語
   * ツールフックが continue: false を返しました。
   * parts に結果が、hookStopReason に表示する理由が入ります。
   */
  | 'hook_stopped'
  /** A surface callback ended the loop. （呼び出し側のコールバックがループを終了しました。） */
  | 'surface_ended'
  | 'max_session_turns'
  | 'session_token_limit'
  | 'user_prompt_blocked';

export interface AgentLoopResult {
  reason: AgentLoopStopReason;
  rounds: number;
  /** The last model round. （モデルの最後のラウンドです。） */
  turn?: Turn;
  /** The function responses of the last tool batch. （最後のツールバッチの関数応答です。） */
  parts?: Part[];
  /** The same responses by call, as the batch returned them. （バッチが返した同じ応答を、呼び出しごとに保持します。） */
  responses?: ToolBatchResult['responses'];
  hookStopReason?: string;
}

export interface AgentLoopRound {
  parts: PartListUnion;
  promptId: string;
  options: SendMessageOptions;
}

export interface AgentLoopToolResult {
  /** The call as the model sent it. （モデルが送った時点の呼び出しです。） */
  request: ToolCallRequestInfo;
  /** The call as it ran, e.g. the target of a `tool_call` bridge. （実際に実行した呼び出しです。たとえば tool_call で橋渡しした場合は、解決後の対象です。） */
  executionRequest: ToolCallRequestInfo;
  response: ToolCallResponseInfo;
  status: CompletedToolCall['status'];
  /**
   * `executed` went through the scheduler. The others were answered without
   * running: a provider replay, a call the surface did not run, or a repeat
   * of a call id already in the batch.
   *
   * 日本語
   * executed はスケジューラーで実行した呼び出しです。
   * 他の状態は実行せずに応答した場合で、プロバイダーが再送した呼び出し、呼び出し側が実行しなかったもの、バッチ内の同じ呼び出し ID の繰り返しが該当します。
   */
  origin: 'executed' | 'replayed' | 'skipped' | 'duplicate';
}

/** What the loop needs of a finished call. （完了した呼び出しからループが必要とする情報です。） */
export type AgentLoopSettledCall = Pick<
  CompletedToolCall,
  'status' | 'request' | 'response'
> & {
  /**
   * The executor counts the call toward the client's tool-call stats
   * itself, as the Ink TUI's Mod tool middleware does for each attempt.
   *
   * 日本語
   * 実行器自身が、クライアントのツール呼び出し統計に計上します。
   * Ink TUI の Mod ツールのミドルウェアも、この方式で試行ごとに計上します。
   */
  recorded?: boolean;
};

/** Provider replay bookkeeping; shared when several loops serve one run. （プロバイダーからの再送を管理する情報です。1つの実行を複数のループで処理する場合は共有します。） */
export interface AgentLoopDuplicateState {
  handled: Map<string, string>;
  responded: Set<string>;
}

/**
 * What a surface returns for a model event: a stop reason ends the round
 * there, as a stop event of the client does, and closes its stream.
 *
 * 日本語
 * モデルイベントに対して呼び出し側が返す結果です。
 * 停止理由を返すと、クライアント自身の停止イベントと同じように、その時点でラウンドを終了し、ストリームを閉じます。
 */
export type ModelEventResult = AgentLoopStopReason | void;

/**
 * Sends one model round. The main session's round is its `LlmClient`; an
 * agent with its own `LlmChat` sends its rounds with {@link turnModelRound}.
 * The iterator's return value is the round's `Turn`.
 *
 * 日本語
 * モデルのラウンドを1回送信します。メインセッションのラウンドには LlmClient を使います。
 * 独自の LlmChat を持つエージェントは turnModelRound を使います。イテレーターの戻り値はラウンドの Turn です。
 */
export interface ModelRoundSource {
  sendRound(
    round: AgentLoopRound,
    signal: AbortSignal,
  ): AsyncIterator<ServerLlmStreamEvent, Turn | undefined>;
}

/**
 * A round on a `Turn` over `chat`, for an agent that owns its chat: the
 * stream's chunks are parsed into events only in `turn.ts`. `round.options`
 * belong to the main session's client and are not used.
 *
 * 日本語
 * 自分のチャットを持つエージェント向けに、chat に対する Turn を使ったラウンドです。
 * ストリームのチャンクからイベントへの変換は turn.ts だけで行います。round.options はメインセッションのクライアント用なので、ここでは参照しません。
 */
export function turnModelRound(
  chat: LlmChat,
  model: string,
  options?: TurnRunOptions,
): ModelRoundSource {
  return {
    sendRound: (round, signal) =>
      runTurn(
        // Built without isSessionTurn: every production caller of
        // turnModelRound is a background round (subagent shared loop,
        // unified-loop speculation) sharing the session Config, so it must not
        // participate in the live turn's model-availability ledger.
        //
        // 日本語
        // isSessionTurn を設定せずに構築します。実装で turnModelRound を使うのは、
        // サブエージェントの共有ループや、共通ループの先行実行などの
        // セッションの Config を共有するバックグラウンドラウンドです。
        // 現在のセッションターンのモデル可用性台帳に記録しないようにします。
        new Turn(chat, round.promptId),
        model,
        round.parts,
        signal,
        options,
      ),
  };
}

async function* runTurn(
  turn: Turn,
  model: string,
  parts: PartListUnion,
  signal: AbortSignal,
  options: TurnRunOptions | undefined,
): AsyncGenerator<ServerLlmStreamEvent, Turn> {
  yield* turn.run(model, parts, signal, undefined, options);
  return turn;
}

const isModelRoundSource = (
  source: LlmClient | ModelRoundSource,
): source is ModelRoundSource => 'sendRound' in source;

/** Behavior the surface owns. Every hook is optional. （呼び出し側が受け持つ挙動です。フックはすべて任意です。） */
export interface AgentLoopHost {
  onRoundStart?(round: number, promptId: string): void;
  /**
   * Every event of the model round, in order. On `Retry` and `ModelFallback`
   * `discardedCalls` holds the tool calls the abandoned attempt emitted.
   * Throwing ends the loop.
   *
   * 日本語
   * モデルのラウンドのイベントを順番に受け取ります。
   * Retry または ModelFallback のとき、discardedCalls に打ち切った試行が発行したツール呼び出しが入ります。このフックが例外を投げるとループを終了します。
   */
  onModelEvent?(
    event: ServerLlmStreamEvent,
    discardedCalls: readonly ToolCallRequestInfo[],
  ): ModelEventResult | Promise<ModelEventResult>;
  /**
   * After each model round, before its tool batch, with the round's calls
   * and its stop. The loop waits for this hook before starting the batch.
   * Returning a stop reason ends the loop there; a stop of the round itself
   * takes precedence.
   *
   * 日本語
   * モデルの各ラウンド終了後、ツールバッチを始める前に、呼び出しと停止理由を渡します。
   * ループはフックの完了を待ってからバッチを開始します。停止理由を返すとその時点で終了し、ラウンド自体が停止した場合はその理由を優先します。
   */
  onRoundEnd?(
    round: number,
    model: {
      calls: readonly ToolCallRequestInfo[];
      stop?: AgentLoopStopReason;
    },
  ): ModelEventResult | Promise<ModelEventResult>;
  /**
   * Builds the next request, which defaults to the previous batch's parts.
   * When recording was deferred, `responses` carries the recording callbacks.
   *
   * 日本語
   * 次のリクエストを組み立てます。既定では前のバッチの parts を使います。
   * 記録を後回しにした場合、responses に記録用のコールバックが入ります。
   */
  nextRound?(
    round: number,
    parts: Part[],
    responses?: ToolBatchResult['responses'],
  ): AgentLoopRound;
  /**
   * The calls of a batch that run; the rest get `skippedOutput`. `batch`
   * holds every call of the batch, including replays and repeated ids.
   *
   * 日本語
   * バッチのうち実行する呼び出しを返します。残りには skippedOutput を使います。
   * batch には再送や ID の重複も含め、バッチのすべての呼び出しが入ります。
   */
  selectCalls?(
    executable: ToolCallRequestInfo[],
    batch: readonly ToolCallRequestInfo[],
  ): ToolCallRequestInfo[];
  /**
   * Runs once for each call `selectCalls` kept, serially and in request
   * order: right before its launch or, for a call the scheduler settled
   * without launching it (invalid arguments, a denial), at its turn.
   * Returning false leaves the call unexecuted. `settled` holds the batch's
   * calls that have already finished.
   *
   * 日本語
   * selectCalls が選んだ各呼び出しで1回ずつ、要求の順に直列で実行します。
   * 通常は起動直前です。不正な引数や拒否などでスケジューラーが起動せずに結果を確定する場合は、その呼び出しの順番で実行します。
   * false を返すと呼び出しを実行しません。settled には同じバッチですでに結果が確定した呼び出しが入ります。
   */
  beforeToolLaunch?(
    request: ToolCallRequestInfo,
    settled: readonly AgentLoopSettledCall[],
  ): boolean;
  /** Live output of a running call. （実行中の呼び出しの現在の出力です。） */
  outputHandler?(request: ToolCallRequestInfo): OutputUpdateHandler | undefined;
  /**
   * One result of the batch. Results arrive when the batch is complete:
   * replays first, then executed calls, skipped calls and repeated ids, each
   * in request order. Returning true ends the loop after this batch.
   *
   * 日本語
   * バッチ内の結果を1件受け取ります。バッチ完了時に順番に届きます。
   * 再送、実行済み、スキップ、重複 ID の順で、それぞれの中では要求順です。true を返すと、このバッチの後でループを終了します。
   */
  onToolResult?(result: AgentLoopToolResult): boolean | void;
  /** Output for a call the surface did not run. （呼び出し側が実行しなかった呼び出しの出力です。） */
  skippedOutput?(request: ToolCallRequestInfo): string;
  /** Whether a result's `terminateTurn` ends the loop. （結果の terminateTurn がループを終了させるかを示します。） */
  endsOnTerminateTurn?(): boolean;
}

/**
 * Runs one batch of calls; the default is one `CoreToolScheduler`. Like the
 * scheduler, an executor calls `beforeLaunch` right before each launch and
 * skips the siblings of a plan-mode entry.
 *
 * 日本語
 * 呼び出しのバッチを1つ実行します。既定では CoreToolScheduler を1つ使います。
 * 実行器もスケジューラーと同様、各起動の直前に beforeLaunch を呼び、プランモードへの移行があれば同じバッチの他の呼び出しをスキップします。
 */
export interface AgentLoopToolExecutor {
  run(
    requests: ToolCallRequestInfo[],
    signal: AbortSignal,
    hooks: {
      beforeLaunch(
        request: ToolCallRequestInfo,
        settled: readonly AgentLoopSettledCall[],
      ): boolean;
      output(callId: string, chunk: ToolResultDisplay): void;
      /** Whether the owning loop has already settled. （所有するループの結果がすでに確定したかを示します。） */
      isFinished?(): boolean;
    },
  ): Promise<AgentLoopSettledCall[]>;
}

export interface AgentLoopOptions {
  /**
   * Sends the rounds. An agent with its own chat passes its round source;
   * its calls then do not count toward the session's tool calls.
   *
   * 日本語
   * ラウンドを送信します。独自のチャットを持つエージェントは、自分のラウンドの送信元を渡します。
   * その場合、呼び出しはセッションのツール呼び出し回数に含めません。
   */
  client: LlmClient | ModelRoundSource;
  config: Config;
  /** Cancels the loop; the model rounds use it. （ループをキャンセルするシグナルです。モデルラウンドで使います。） */
  signal: AbortSignal;
  /** The signal tools run under, when it differs from `signal`. （signal と異なる場合にツールの実行に使うシグナルです。） */
  toolSignal?: AbortSignal;
  first: AgentLoopRound;
  host?: AgentLoopHost;
  /** Return after this many rounds, with the pending tool results. （指定数のラウンドの後、保留中のツール結果とともに戻ります。） */
  maxRounds?: number;
  duplicates?: AgentLoopDuplicateState;
  /** Scheduler wiring the surface owns, such as approvals. （承認など、呼び出し側が管理するスケジューラーの設定です。） */
  scheduler?: Partial<SchedulerOptions>;
  executor?: AgentLoopToolExecutor;
  runtimeView?: RuntimeContentGeneratorView;
  /** Passed to each tool batch; see {@link ToolBatchOptions}. （各ツールバッチに渡します。ToolBatchOptions を参照してください。） */
  duplicateStateForCall?: ToolBatchOptions['duplicateStateForCall'];
  keepCancelledResults?: ToolBatchOptions['keepCancelledResults'];
  /** Leave recording to the host via `nextRound` or the loop result. （記録は nextRound またはループ結果を通じて、ホストに委ねます。） */
  deferRecording?: boolean;
  /** Waits for Runtime execution to settle and rejects if its outcome is unknown. （ランタイムの実行結果が確定するまで待ち、結果が不明なら拒否します。） */
  getPendingToolSettlement?: () => Promise<void> | undefined;
  /**
   * Run the loop on the event-bus implementation instead of the procedural
   * one. Opt-in; the two are behaviorally equivalent, except that a run
   * whose signal aborted ends as `cancelled` once it has not settled within
   * a cap, except when the host still has pending tool settlement.
   * After the cap the host hears nothing further. See
   * docs/design/2026-11-11-event-bus-agent-loop.md.
   *
   * 日本語
   * 有効にすると、ループをイベントバス実装で実行します。
   * 通常は手続き型の実装と同じ挙動です。ただし実行のシグナルが中断されたとき、ホストに未確定のツールがなければ、上限時間を過ぎても結果が確定しない場合は cancelled として終了します。上限を過ぎた後はホストへの通知を終了します。
   * docs/design/2026-11-11-event-bus-agent-loop.md を参照してください。
   */
  useEventBus?: boolean;
}

/**
 * The agent loop: send a request, stream the reply, run the requested tools
 * as one batch, send their results back, and repeat until the model stops
 * calling tools. The Stop hook, steering and next-speaker continuations run
 * inside `LlmClient.sendMessageStream`.
 *
 * 日本語
 * エージェントループです。リクエストを送り、応答をストリーミングし、要求されたツールを1つのバッチで実行して結果を返します。モデルがツールを呼ばなくなるまで繰り返します。
 * Stop フック、追加指示、次の発話者を待つ継続処理は LlmClient.sendMessageStream の内部で実行します。
 */
export async function runAgentLoop(
  options: AgentLoopOptions,
): Promise<AgentLoopResult> {
  if (options.useEventBus) {
    return runAgentLoopOnBus(options);
  }
  const { client, config, signal, host = {} } = options;
  const duplicates = options.duplicates ?? defaultDuplicates(client);
  const executor =
    options.executor ??
    createSchedulerExecutor(config, options.scheduler, options.runtimeView);
  let round = options.first;
  for (let index = 0; ; index++) {
    const rounds = index + 1;
    host.onRoundStart?.(index, round.promptId);
    const {
      turn,
      calls,
      stop: modelStop,
    } = await runModelRound(client, round, signal, host);
    const hostStop = await host.onRoundEnd?.(index, {
      calls,
      ...(modelStop ? { stop: modelStop } : {}),
    });
    const stop = modelStop ?? hostStop;
    if (stop) return { reason: stop, rounds, turn };
    if (calls.length === 0) return { reason: 'completed', rounds, turn };

    const batch = await runToolBatch(
      calls,
      batchOptions(options, duplicates, executor),
    );
    const { parts, responses, hookStopReason } = batch;
    if (batch.stop) {
      return {
        reason: batch.stop,
        rounds,
        turn,
        parts,
        responses,
        ...(hookStopReason !== undefined ? { hookStopReason } : {}),
      };
    }
    if (options.maxRounds !== undefined && rounds >= options.maxRounds) {
      return { reason: 'next_round', rounds, turn, parts, responses };
    }
    round = host.nextRound?.(rounds, parts, responses) ?? {
      parts,
      promptId: round.promptId,
      options: { type: SendMessageType.ToolResult },
    };
  }
}

/** Provider replay bookkeeping seeded from the session's history. （セッションの履歴をもとに作成した、プロバイダー再送の管理情報です。） */
export function defaultDuplicates(
  client: LlmClient | ModelRoundSource,
): AgentLoopDuplicateState {
  return {
    handled: new Map(
      isModelRoundSource(client) ? [] : client.getHistoryToolCallFingerprints(),
    ),
    responded: new Set<string>(),
  };
}

/** The options of a loop's tool batch. （ループでツールバッチを実行するときのオプションです。） */
export function batchOptions(
  options: AgentLoopOptions,
  duplicates: AgentLoopDuplicateState,
  executor: AgentLoopToolExecutor,
): ToolBatchOptions {
  const { client } = options;
  return {
    config: options.config,
    ...(isModelRoundSource(client) ? {} : { client }),
    signal: options.signal,
    toolSignal: options.toolSignal,
    host: options.host,
    duplicates,
    duplicateStateForCall: options.duplicateStateForCall,
    executor,
    keepCancelledResults: options.keepCancelledResults,
    deferRecording: options.deferRecording,
  };
}

/**
 * The stop reason of a client's terminal event. Built on first use: agent
 * runtimes import this module while `turn.ts` may still be evaluating.
 *
 * 日本語
 * クライアントの終了イベントから得られる停止理由です。
 * エージェントランタイムは turn.ts の評価中にこのモジュールを読み込むことがあるため、初回の利用時に構築します。
 */
let stopEvents: Partial<Record<LlmEventType, AgentLoopStopReason>> | undefined;
const stopReasonOf = (type: LlmEventType) =>
  (stopEvents ??= {
    [LlmEventType.UserCancelled]: 'cancelled',
    [LlmEventType.LoopDetected]: 'loop_detected',
    [LlmEventType.MaxSessionTurns]: 'max_session_turns',
    [LlmEventType.SessionTokenLimitExceeded]: 'session_token_limit',
    [LlmEventType.UserPromptSubmitBlocked]: 'user_prompt_blocked',
  })[type];

/**
 * One model round of the loop: the events go to `host.onModelEvent`, the
 * calls of an attempt a retry or fallback replaced are dropped, and the
 * client's terminal events become a stop reason. A surface that still runs
 * its own tool step calls it directly.
 *
 * 日本語
 * ループのモデルラウンドを1回実行します。イベントは host.onModelEvent へ渡し、再試行やフォールバックで置き換えた試行の呼び出しは破棄し、クライアントの終了イベントを停止理由に変換します。
 * 独自のツールステップを使う呼び出し側は、この処理を直接呼び出します。
 */
export async function runModelRound(
  source: LlmClient | ModelRoundSource,
  round: AgentLoopRound,
  signal: AbortSignal,
  host: Pick<AgentLoopHost, 'onModelEvent'>,
  isFinished?: () => boolean,
): Promise<{
  turn?: Turn;
  calls: ToolCallRequestInfo[];
  stop?: AgentLoopStopReason;
}> {
  // Execution marker: with QWEN_DEBUG_LOG_FILE on, this line proves a round
  // ran on the shared agent loop rather than a surface's legacy loop. The
  // wording is deliberately distinct from the TUI surfaces' own "model round
  // on the shared agent loop" marker so the TUI parity's count of that marker
  // is not doubled by this one.
  //
  // 日本語
  // QWEN_DEBUG_LOG_FILE を有効にした場合に出る実行マーカーです。
  // 従来のループではなく、共有エージェントループでラウンドを実行したことを示します。
  // TUI 自身が出す "model round on the shared agent loop" とは
  // 意図的に異なる文言にしています。
  // TUI の挙動比較でそのマーカーの出現回数を二重に数えないためです。
  debugLogger.debug('runModelRound on the shared agent loop');
  const calls: ToolCallRequestInfo[] = [];
  let stop: AgentLoopStopReason | undefined;
  const stream: AsyncIterator<ServerLlmStreamEvent, Turn | undefined> =
    isModelRoundSource(source)
      ? source.sendRound(round, signal)
      : source.sendMessageStream(
          round.parts,
          signal,
          round.promptId,
          round.options,
        );
  let finished = false;
  try {
    for (;;) {
      const next = await stream.next();
      if (next.done) {
        finished = true;
        return { turn: next.value, calls, stop };
      }
      if (isFinished?.()) return { calls: [], stop: 'cancelled' };
      const event = next.value;
      let discardedCalls: ToolCallRequestInfo[] = [];
      if (
        event.type === LlmEventType.Retry ||
        event.type === LlmEventType.ModelFallback
      ) {
        discardedCalls = calls.splice(0);
      } else if (event.type === LlmEventType.ToolCallRequest) {
        calls.push(event.value);
      } else if (event.type !== LlmEventType.UserCancelled || signal.aborted) {
        stop ??= stopReasonOf(event.type);
      }
      const surfaceStop = await host.onModelEvent?.(event, discardedCalls);
      if (isFinished?.()) return { calls: [], stop: 'cancelled' };
      if (surfaceStop) return { calls, stop: stop ?? surfaceStop };
    }
  } finally {
    // The surface stopped the round or threw out of an event: close the
    // client's turn too.
    //
    // 日本語
    // 呼び出し側がラウンドを停止した場合や、イベントの処理が例外を投げた場合は、
    // クライアント側のターンも閉じます。
    if (!finished) await stream.return?.(undefined);
  }
}

export interface ToolBatchOptions {
  config: Config;
  /**
   * Counts the executed calls toward the session's tool calls. An agent with
   * its own chat leaves it out.
   *
   * 日本語
   * 実行した呼び出しの回数を、セッションのツール呼び出し統計に加えます。
   * 自身のチャットを持つエージェントは計上しません。
   */
  client?: Pick<LlmClient, 'recordCompletedToolCall'>;
  /** Cancels the batch, as the loop's signal does. （ループのシグナルと同じように、バッチをキャンセルします。） */
  signal: AbortSignal;
  /** The signal tools run under, when it differs from `signal`. （signal と異なる場合にツールの実行に使うシグナルです。） */
  toolSignal?: AbortSignal;
  host?: AgentLoopHost;
  duplicates: AgentLoopDuplicateState;
  /** Keeps distinct classes of calls from claiming each other's provider IDs. （種類の違う呼び出しが、同じプロバイダー ID を互いに使わないようにします。） */
  duplicateStateForCall?(request: ToolCallRequestInfo): AgentLoopDuplicateState;
  executor: AgentLoopToolExecutor;
  /** Whether the owning loop has already settled. （所有するループの結果がすでに確定したかを示します。） */
  isFinished?(): boolean;
  /**
   * Finish and record a batch `signal` cancelled and return its results,
   * with the stop reason `cancelled`, for a surface that keeps them.
   * `'launched'` keeps only the results of calls the batch started.
   * The host still sees any replays it was told about before cancellation.
   *
   * 日本語
   * キャンセルされた結果を保持する呼び出し側向けです。signal が中断したバッチを終了・記録し、結果を停止理由 cancelled とともに返します。
   * 'launched' では、バッチが開始した呼び出しの結果だけを保持します。ホストはキャンセル前に通知された再送を引き続き参照できます。
   */
  keepCancelledResults?: boolean | 'launched';
  /**
   * Leave each result unrecorded and return its recording as `record` on
   * `responses`, for a surface that records only the results it sends.
   *
   * 日本語
   * 呼び出し側が送信した結果だけを記録する場合、ここでは記録せず、responses の record に記録用の処理を入れて返します。
   */
  deferRecording?: boolean;
}

export interface ToolBatchResult {
  /** The results in request order, finalized, as the next round sends them. （確定した結果を、次のラウンドが送信する要求順に並べます。） */
  parts: Part[];
  /**
   * The same parts by call, for a surface that drops some calls' results.
   * Absent when the batch stopped before it answered any call.
   *
   * 日本語
   * 一部の呼び出し結果を破棄する呼び出し側向けに、同じ parts を呼び出し別に保持します。
   * バッチが呼び出しに一切応答せず終了したときは値がありません。
   */
  responses?: Array<{
    callId: string;
    parts: Part[];
    /** Records the result, when the batch deferred recording. （バッチで記録を後回しにした場合に、結果を記録します。） */
    record?: () => void;
  }>;
  stop?: AgentLoopStopReason;
  /** The first hook stop in request order, even if a tool also ended the turn. （ツールもターン終了を要求した場合でも、要求順で最初のフックの停止理由を使います。） */
  hookStopReason?: string;
}

/**
 * One tool batch of the loop: duplicates, selection, one executor run, the
 * results in request order, finalized and recorded. A surface that still
 * runs its own model loop calls it directly.
 *
 * 日本語
 * ループのツールバッチを1つ処理します。重複の判定、呼び出しの選択、実行器の1回の実行を経て、結果を要求順に確定・記録します。
 * 独自のモデルループを使う呼び出し側は、この処理を直接呼び出します。
 */
export async function runToolBatch(
  calls: ToolCallRequestInfo[],
  options: ToolBatchOptions,
): Promise<ToolBatchResult> {
  const { config, client, signal, duplicates, executor, isFinished } = options;
  const host = options.host ?? {};
  const toolSignal = options.toolSignal ?? signal;
  const duplicateStateFor = (request: ToolCallRequestInfo) =>
    options.duplicateStateForCall?.(request) ?? duplicates;
  const providerKey = (request: ToolCallRequestInfo) =>
    request.providerCallId ?? (request.callId || undefined);
  const isReplay = (
    request: ToolCallRequestInfo,
    state: AgentLoopDuplicateState,
  ) => {
    const key = providerKey(request);
    return key
      ? isReplayOfHandledToolCall(
          state.handled,
          key,
          getCachedToolCallFingerprint(request, request.name, request.args),
        )
      : false;
  };

  const seenCallIds = new Set<string>();
  const unique: ToolCallRequestInfo[] = [];
  const repeated: ToolCallRequestInfo[] = [];
  for (const request of calls) {
    if (request.callId && seenCallIds.has(request.callId)) {
      repeated.push(request);
      continue;
    }
    if (request.callId) seenCallIds.add(request.callId);
    unique.push(request);
  }
  const callsByDuplicateState = new Map<
    AgentLoopDuplicateState,
    ToolCallRequestInfo[]
  >();
  for (const request of [...unique, ...repeated]) {
    const state = duplicateStateFor(request);
    const group = callsByDuplicateState.get(state);
    if (group) group.push(request);
    else callsByDuplicateState.set(state, [request]);
  }
  for (const [state, group] of callsByDuplicateState) {
    if (
      findRepeatedDuplicateProviderToolCall(
        group,
        providerKey,
        (request) => isReplay(request, state),
        state.responded,
      )
    ) {
      return { parts: [], stop: 'duplicate_provider_call' };
    }
  }

  const results = new Map<ToolCallRequestInfo, AgentLoopToolResult>();
  let ended = false;
  const deliver = (result: AgentLoopToolResult) => {
    results.set(result.request, result);
    if (host.onToolResult?.(result) === true) ended = true;
  };
  const answer = (
    request: ToolCallRequestInfo,
    response: ToolCallResponseInfo,
    origin: AgentLoopToolResult['origin'],
  ) =>
    deliver({
      request,
      executionRequest: request,
      response,
      status: response.error ? 'error' : 'success',
      origin,
    });

  const executable: ToolCallRequestInfo[] = [];
  for (const request of unique) {
    const key = providerKey(request);
    const state = duplicateStateFor(request);
    if (key && isReplay(request, state)) {
      markDuplicateProviderToolCallResponseSent(key, state.responded);
      answer(
        request,
        createDuplicateProviderToolCallResponse(request),
        'replayed',
      );
      continue;
    }
    if (key) {
      recordHandledToolCall(
        state.handled,
        key,
        getCachedToolCallFingerprint(request, request.name, request.args),
      );
    }
    executable.push(request);
  }

  const selected = new Set(host.selectCalls?.(executable, calls) ?? executable);
  const toRun = executable.filter((request) => selected.has(request));
  const outputHandlers = new Map<string, OutputUpdateHandler>();
  for (const request of toRun) {
    const handler = host.outputHandler?.(request);
    if (handler) outputHandlers.set(request.callId, handler);
  }
  const launches = new Map<string, boolean>();
  let offered = 0;
  const offerUntil = (
    end: number,
    settled: readonly AgentLoopSettledCall[],
  ) => {
    for (; offered < end; offered++) {
      const request = toRun[offered];
      launches.set(
        request.callId,
        host.beforeToolLaunch?.(request, settled) ?? true,
      );
    }
  };
  const completed =
    toRun.length === 0
      ? []
      : await executor.run(toRun, toolSignal, {
          beforeLaunch: (request, settled) => {
            if (isFinished?.()) return false;
            offerUntil(
              toRun.findIndex(({ callId }) => callId === request.callId) + 1,
              settled,
            );
            return launches.get(request.callId) === true;
          },
          output: (callId, chunk) => {
            if (!isFinished?.()) outputHandlers.get(callId)?.(callId, chunk);
          },
          ...(isFinished && { isFinished }),
        });
  if (isFinished?.()) return { parts: [], stop: 'cancelled' };
  offerUntil(toRun.length, completed);
  const completedByCallId = new Map(
    completed.map((call) => [call.request.callId, call]),
  );

  const aborted = signal.aborted;
  const planModeEntry = findPlanModeEntryBatchBoundaryIndex(
    toRun.map(({ name }) => name),
  );
  let terminateTurn = false;
  let hookStopReason: string | undefined;
  for (const [index, request] of toRun.entries()) {
    const call = completedByCallId.get(request.callId);
    if (!call || !launches.get(request.callId)) continue;
    terminateTurn ||= call.response.terminateTurn === true;
    hookStopReason ??= call.response.hookStopReason;
    // A plan-mode entry's siblings never ran.
    //
    // 日本語
    // プランモードに移行した呼び出しと同じバッチにある他の呼び出しは実行しませんでした。
    if (
      !call.recorded &&
      (planModeEntry === undefined || index === planModeEntry)
    ) {
      client?.recordCompletedToolCall(
        call.request.name,
        call.request.args as Record<string, unknown>,
      );
    }
    deliver(executedResult(request, call));
  }
  // Nothing is sent or recorded after an abort, which the surface routes,
  // unless a result already ended the loop.
  //
  // 日本語
  // 中断後は、呼び出し側が処理するため、送信も記録も行いません。
  // すでに結果がループを終了させている場合を除きます。
  if (aborted && !ended && !options.keepCancelledResults) {
    return { parts: [], stop: 'cancelled' };
  }
  const keepOnlyLaunched =
    aborted && options.keepCancelledResults === 'launched';
  if (!keepOnlyLaunched) {
    for (const request of executable) {
      if (results.has(request)) continue;
      answer(
        request,
        skippedResponse(request, host.skippedOutput?.(request) ?? ''),
        'skipped',
      );
    }
    for (const request of repeated) {
      const key = providerKey(request);
      if (!key) continue;
      markDuplicateProviderToolCallResponseSent(
        key,
        duplicateStateFor(request).responded,
      );
      answer(
        request,
        createDuplicateProviderToolCallResponse(request),
        'duplicate',
      );
    }
  }

  const ordered = (keepOnlyLaunched ? toRun : calls).flatMap((request) => {
    const result = results.get(request);
    return result ? [result] : [];
  });
  const finalized = await finalizeToolResponses(
    config,
    ordered.map(({ request, response, executionRequest }) => ({
      callId: request.callId,
      toolName: executionRequest.name,
      responseParts: response.responseParts,
      persistedOutputFiles: response.persistedOutputFiles,
      artifacts: response.artifacts,
    })),
    new Map(ordered.map(({ request }) => [request.callId, request.prompt_id])),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    isFinished,
  );
  if (isFinished?.()) return { parts: [], stop: 'cancelled' };
  const parts: Part[] = [];
  const responses: NonNullable<ToolBatchResult['responses']> = [];
  ordered.forEach(({ request, executionRequest, response, status }, index) => {
    const responseParts = finalized[index].responseParts;
    parts.push(...responseParts);
    // The recorder is resolved when the result is written, as the surface
    // may record it later.
    //
    // 日本語
    // 呼び出し側が後で記録する場合もあるので、
    // 結果を書き込む時点で記録先を解決します。
    const record = () => {
      const provenance = goalToolResultProvenance(
        executionRequest,
        responseParts,
      );
      config.getChatRecordingService?.()?.recordToolResult?.(
        responseParts,
        {
          callId: request.callId,
          status,
          resultDisplay: response.resultDisplay,
          persistedOutputFiles: finalized[index].persistedOutputFiles,
          artifacts: finalized[index].artifacts,
          error: response.error,
          errorType: response.errorType,
          executionStatus: response.executionStatus,
        },
        ...(provenance ? ([provenance] as const) : ([] as const)),
      );
    };
    if (options.deferRecording) {
      responses.push({ callId: request.callId, parts: responseParts, record });
    } else {
      responses.push({ callId: request.callId, parts: responseParts });
      record();
    }
  });

  if (aborted && !ended) return { parts, responses, stop: 'cancelled' };
  if (ended) return { parts, responses, stop: 'surface_ended' };
  if (terminateTurn && (host.endsOnTerminateTurn?.() ?? true)) {
    return {
      parts,
      responses,
      stop: 'tool_ended_turn',
      ...(hookStopReason !== undefined && { hookStopReason }),
    };
  }
  if (hookStopReason !== undefined) {
    return { parts, responses, stop: 'hook_stopped', hookStopReason };
  }
  return { parts, responses };
}

function executedResult(
  request: ToolCallRequestInfo,
  call: AgentLoopSettledCall,
): AgentLoopToolResult {
  return {
    request,
    executionRequest: call.request,
    response: call.response,
    status: call.status,
    origin: 'executed',
  };
}

function skippedResponse(
  request: ToolCallRequestInfo,
  output: string,
): ToolCallResponseInfo {
  return {
    callId: request.callId,
    responseParts: [
      {
        functionResponse: {
          id: request.callId,
          name: request.name,
          response: { output },
        },
      },
    ],
    resultDisplay: output,
    error: undefined,
    errorType: undefined,
    executionStatus: 'not_started',
  };
}

/** One `CoreToolScheduler` for the whole batch. （バッチ全体で1つの CoreToolScheduler を使います。） */
export function createSchedulerExecutor(
  config: Config,
  options: Partial<SchedulerOptions> &
    Pick<AgentLoopOptions, 'getPendingToolSettlement'> = {},
  runtimeView?: RuntimeContentGeneratorView,
): AgentLoopToolExecutor {
  const {
    getPendingToolSettlement,
    onToolResultFullTurnModel,
    onManagedRuntimeOutcomeUnknown,
    ...schedulerOptions
  } = options;
  return {
    run: (requests, signal, hooks) =>
      new Promise<CompletedToolCall[]>((resolve, reject) => {
        const batch = new Set(requests.map(({ callId }) => callId));
        const settled = new Map<string, CompletedToolCall>();
        // Calls an `exec` script makes report through the same callbacks;
        // their output belongs to the `exec` call.
        //
        // 日本語
        // exec スクリプト内の呼び出しも同じコールバックで報告します。
        // その出力は exec 呼び出しに属します。
        const parents = new Map<string, string>();
        let managedBatchFailed = false;
        const isFinished = () =>
          managedBatchFailed || hooks.isFinished?.() === true;
        const scheduler = new CoreToolScheduler({
          getPreferredEditor: () => undefined,
          onEditorClose: () => {},
          ...schedulerOptions,
          config,
          ...(onManagedRuntimeOutcomeUnknown && {
            onManagedRuntimeOutcomeUnknown: (error, callId) => {
              managedBatchFailed = true;
              onManagedRuntimeOutcomeUnknown(error, callId);
              // The remaining Runtime calls may still be in flight even though
              // host post-processing no longer needs to finish before failing.
              //
              // 日本語
              // 失敗を返す前にホストの後処理を待つ必要がなくなっても、
              // 残りのランタイム呼び出しはまだ実行中の場合があります。
              const pending = getPendingToolSettlement?.();
              if (pending) {
                void pending.then(() => reject(error), reject);
              }
            },
            onManagedRuntimeBatchFailed: reject,
          }),
          isFinished,
          ...(onToolResultFullTurnModel && {
            onToolResultFullTurnModel: (model) =>
              !isFinished() && onToolResultFullTurnModel.call(options, model),
          }),
          outputUpdateHandler: (callId, chunk) => {
            if (isFinished()) return;
            options.outputUpdateHandler?.(callId, chunk);
            hooks.output(parents.get(callId) ?? callId, chunk);
          },
          onToolCallsUpdate: (toolCalls) => {
            if (isFinished()) return;
            for (const call of toolCalls) {
              const { callId, parentCallId } = call.request;
              if (!batch.has(callId)) {
                if (parentCallId) parents.set(callId, parentCallId);
              } else if (
                call.status === 'success' ||
                call.status === 'error' ||
                call.status === 'cancelled'
              ) {
                settled.set(callId, call);
              }
            }
            options.onToolCallsUpdate?.(toolCalls);
          },
          beforeToolLaunch: (call: ScheduledToolCall) =>
            !isFinished() &&
            hooks.beforeLaunch(call.request, [...settled.values()]),
          onAllToolCallsComplete: async (completedCalls) => {
            if (!isFinished()) {
              await options.onAllToolCallsComplete?.(completedCalls);
            }
            resolve(completedCalls);
          },
        });
        scheduler.schedule(requests, signal, runtimeView).catch(reject);
      }),
  };
}
