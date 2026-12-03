/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionContextReason } from '../attachments/models/session-context-attachment.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import type { Config } from '../config/config.js';
import type { TaskRunStatsAccumulator } from '../core/task-run-stats.js';
import type { AgentLifecycleState } from '../core/agent-lifecycle-state.js';
import type { CacheSafeQuerySnapshot } from '../core/cache-safe-query-snapshot.js';
import type { CompressionRequestModel } from '../core/compact-request-resolver.js';
import type {
  ModelPolicyLabels,
  ModelPolicySelectContext,
} from '../core/model-policy.js';
import type { Terminal } from '../core/query-event.js';
import type { QueryParams } from '../core/query-params.js';
import type { createQueryRequestMessages } from '../core/query-request-messages.js';
import type { QueryRuntimeState } from '../core/query-runtime-state.js';
import type { QueryTurn } from '../core/query-turn.js';
import type { ModelRequestOutcome } from '../model-request/types.js';
import type { PromptBuildResult, SystemPrompt } from '../prompts/types.js';
import type { NormalizeMessagesForAPIOptions as ModelProjectionOptions } from '../protocol/provider/request-converter.js';
import type { NonNullableUsage } from '../protocol/schemas/common.js';
import type {
  AssistantMessage,
  Message,
  UserMessage,
} from '../protocol/transcript/message.js';
import type {
  ModelMessage,
  ModelToolUseBlock,
} from '../provider/event/modelCompleteEvent.js';
import type { Model } from '../provider/model/model.js';
import type { ModelSelection } from '../provider/model/modelSelection.js';
import type { ModelStreamTool } from '../provider/modelStreamRequest.js';
import type { BusinessInfo } from '../qoder/business-info.js';
import type { TaskTrigger } from '../core/task-trigger.js';
import type { ToolExecutionSummary } from '../tool-executor/index.js';
import type { QueryLifecycle, ToolUseContext } from '../tools/tool-types.js';
import type { LlmFailureKind, LlmOutcome, RequestReason } from './events.js';

// 【補足】このファイルの役割:
// イベントバス方式のエージェントループで、1 クエリ分の全状態（QueryState）の型と、
// それを queryId ごとに保持するストア（createQueryStateStore）を定義する。
// - 生成: query/query-stream.ts が query() 開始時に store.create() で作る
// - 参照/更新: 各ハンドラー（conversation / llm / tool）が store.get(event.queryId) で取り出して使う
// 「誰がどのフィールドを書くか」が JSDoc に明記されている（例: flow は Conversation だけが書く）。
// 複数ハンドラーが同じオブジェクトを共有するため、書き込み担当を決めて競合を防ぐ設計になっている。
//
// 主な構造:
//   QueryState
//   ├─ input   … 生成時に固定される入力（読み取り専用）
//   ├─ control … 中断用の AbortController 群
//   ├─ flow    … Conversation の進行管理（LLM/ツールが実行中か等）
//   ├─ runtime/model/usage など … 会話コンテキスト
//   └─ round   … 現在の「1 回のモデル要求 + そのツール実行」（QueryRound）

// 【補足】クエリ終了通知（QueryEnd）に載せる情報。どのモデルで、どんな理由で終わったか。

export interface QueryEndNotificationState {
  selectedModelDisplayName?: string;
  requestSetId?: string;
  businessId?: string;
  model: string;
  reason?: Terminal['reason'];
}

/**
 * Written by query() at creation and read-only afterwards.
 *
 * 日本語
 * query() が生成時に書き込み、以後は読み取り専用となる入力情報。
 */
export interface QueryInput {
  readonly queryId: string;
  readonly parentQueryId?: string;
  readonly sessionId: string;
  /** The caller's parameters; `signal` is not read by handlers. （呼び出し側のパラメータ。`signal` はハンドラーからは読まない（中断は control.abort 経由で伝わる）） */
  readonly params: Readonly<QueryParams>;
  readonly config: Config;
  readonly promptText: string;
  readonly startTime: number;
  readonly turn: QueryTurn;
  readonly taskRunStats: TaskRunStatsAccumulator;
  readonly queryEndState: QueryEndNotificationState;
  readonly toolAgentContext: AgentLoopContext;
  readonly selectInput: ModelPolicySelectContext;
  readonly startupMemoryPrefix: readonly Message[];
  /**
   * Binds session, request set, business and request context for handler work.
   *
   * 日本語
   * ハンドラーの処理を、セッション・リクエストセット・業務・リクエストのコンテキストに紐づけて実行する。
   *
   * 【補足】【推測】AsyncLocalStorage のような「非同期処理をまたいで引き継がれる文脈」の中で fn を実行し、
   * ログやテレメトリが正しいセッションに帰属するようにする。
   */
  readonly runInContext: <T>(fn: () => T) => T;
}

/**
 * Selection and prompt state; Llm produces it, Conversation writes it.
 *
 * 日本語
 * モデル選択とプロンプトの状態。Llm が生成し、Conversation が state に書き込む。
 *
 * 【補足】resolution=選択されたモデル、key=モデルのキー、systemPrompt=システムプロンプト、
 * thinkingBudget=思考（thinking）に使えるトークン数、contextWindow=コンテキストウィンドウの大きさ。
 * initial* は最初の値を保持し、escalation などで変わった後も元の値を参照できるようにする。
 */
export interface QueryModelState {
  resolution: ModelSelection;
  readonly requestMessages: ReturnType<typeof createQueryRequestMessages>;
  key: string;
  systemPrompt?: SystemPrompt;
  promptResult?: PromptBuildResult;
  policyLabels?: ModelPolicyLabels;
  selectionSource: CompressionRequestModel['source'];
  selectedSkillModel?: string;
  thinkingBudget?: number;
  contextWindow?: number;
  contextWindowSelection?: CacheSafeQuerySnapshot['contextWindowSelection'];
  readonly initialThinkingBudget?: number;
  readonly initialMaxOutputTokens?: number;
}

/**
 * Facts fixed when the request is assembled; tools of this round use them.
 *
 * 日本語
 * リクエストを組み立てた時点で確定する事実。このラウンドのツール実行がこれを使う。
 */
export interface RoundDispatch {
  modelRequestId: string;
  responseGroupId: string;
  modelKey: string;
  modelEntry: Model;
  toolUseContext: ToolUseContext;
}

/**
 * What request preparation changed; Conversation writes it on llm.settled.
 *
 * 日本語
 * リクエスト準備（llm/request-preparation.ts）で変更された内容。Conversation が llm.settled の受信時に state へ反映する。
 *
 * 【補足】Llm は state を直接書き換えず、変更結果をこの「差分」として返す。書き込みを Conversation に一本化するため。
 * requestPrefixMessages=送信したメッセージ列の先頭部分（事後圧縮で再利用）、
 * requestSnapshot=キャッシュ安全なクエリのスナップショット（サブエージェント/フォーク時の再利用向け）。
 */
export interface PreparedRequest {
  runtime: QueryRuntimeState;
  model?: QueryModelState;
  sessionContextReason: SessionContextReason;
  requestSent: boolean;
  nextTurnCount: number;
  iterationStartMs: number;
  modelRequestId?: string;
  responseGroupId?: string;
  canonicalModelKey?: string;
  toolSchemas: ModelStreamTool[];
  projectionOptions?: ModelProjectionOptions;
  requestPrefixMessages: readonly Message[];
  requestSnapshot?: CacheSafeQuerySnapshot;
  /** Captured with the request; a completed end-turn checkpoint carries it. （リクエストと同時に取得したもの。ターン完了のチェックポイントがこれを保持する） */
  parentTurn?: CacheSafeQuerySnapshot['completedTurn'];
  hasPendingUserMessage: boolean;
}

// 【補足】1 回のモデル要求の結果一式。LlmHandler が round.modelResult に書き、llm.settled を発行する。
// events.ts の LlmSettledData は「イベントで送る軽量な要約」、こちらは「state に置く完全な結果」。
export interface ModelResult {
  outcome: LlmOutcome;
  failure?: LlmFailureKind;
  prepared: PreparedRequest;
  /** Complete response, or the delivered part of an interrupted one. （完全な応答、または中断された応答のうち受信済みの部分） */
  modelMessage?: ModelMessage;
  interrupted?: Extract<ModelRequestOutcome, { kind: 'interrupted' }>;
  terminalInterruption: boolean;
  usage?: NonNullableUsage;
  toolUseBlocks: ModelToolUseBlock[];
  dispatchedToolUseBlocks: ModelToolUseBlock[];
  responseText: string;
  malformedToolUse: boolean;
  nextMaxOutputTokens?: number;
  /** complete / interrupted: the split response; failed: dispatched tool parts. （complete / interrupted のときは分割済みの応答、failed のときは実行開始済みツールの部分） */
  assistantMessages: AssistantMessage[];
  iterationHadThought: boolean;
  error?: unknown;
}

// 【補足】「ラウンド」= 1 回のモデル要求と、それに続くツール実行のひとまとまり。
// roundId はイベントの roundId と照合し、古いラウンドの遅れて届いたイベントを無視するのに使う（currentRound() 参照）。
// 各フィールドは「誰が・何回書くか」が決まっている（Llm が 1 回だけ書く、Tool が書く、など）。
export interface QueryRound {
  readonly roundId: string;
  readonly reason: RequestReason;
  readonly requestIndex: number;
  /** The failure that triggered this request, when it is a recovery. （回復目的の要求のとき、その引き金になった失敗） */
  readonly cause?: unknown;
  /** Written once by Llm after the query's first selection. （クエリ最初のモデル選択後に Llm が 1 回だけ書く） */
  selection?: QueryModelState;
  /** Task trigger returned by turn.runStart after the first selection. （最初の選択後に turn.runStart が返したタスクトリガー） */
  taskTrigger?: TaskTrigger;
  /** Written once by Llm before the response streams. （応答ストリーム開始前に Llm が 1 回だけ書く） */
  dispatch?: RoundDispatch;
  /** Written once by Llm, then llm.settled. （Llm が 1 回だけ書き、その後 llm.settled を発行する） */
  modelResult?: ModelResult;
  /** Written by Tool: its working state for this round. （Tool が書く。このラウンドのツール実行の作業状態） */
  tools?: ToolRound;
  /** Written once by Tool, then tool.settled. （Tool が 1 回だけ書き、その後 tool.settled を発行する） */
  toolSummary?: ToolExecutionSummary;
}

/**
 * Owned by Tool: one round's dispatched calls and how they settle.
 *
 * 日本語
 * Tool が所有する、1 ラウンド分の実行開始済みツール呼び出しと、それらの確定方法。
 *
 * 【補足】cancellation は「キャンセルされたら解決する Promise」、resolveCancellation はその解決関数。
 * Java の CompletableFuture を外から complete() するのと同じパターン。
 */
export interface ToolRound {
  /** Aborting it settles this response's in-flight calls. （これを abort すると、この応答で実行中のツール呼び出しが確定（打ち切り）される） */
  readonly responseController: AbortController;
  responseSignal?: AbortSignal;
  readonly dispatched: ModelToolUseBlock[];
  pendingToolResponseId?: string;
  cancelled: boolean;
  /** Resolves on tool.cancel or query cancellation. （tool.cancel 受信時、またはクエリのキャンセル時に解決する） */
  readonly cancellation: Promise<void>;
  resolveCancellation(): void;
  settling: boolean;
}

// 【補足】クエリの終了結果を置く場所。terminal=正常/異常終了の理由、thrown=例外で終わったか。
export interface QueryTerminalSlot {
  terminal?: Terminal;
  /** Rethrown by query() after QueryEnd. （QueryEnd の後に query() が再スローする例外） */
  thrownError?: unknown;
  thrown: boolean;
}

/**
 * Created by query() with the state; the controllers are shared by the handlers.
 *
 * 日本語
 * state と同時に query() が生成する。中の AbortController は各ハンドラーで共有される。
 *
 * 【補足】AbortController は Java のキャンセルトークンに相当し、abort() すると signal を持つ全処理に中断が伝わる。
 */
export interface QueryControl {
  /** Aborted by query() when the query is cancelled. （クエリがキャンセルされたときに query() が abort する） */
  readonly abort: AbortController;
  /** Aborted by Conversation when the turn ends on a refusal or interruption. （拒否や中断でターンが終わるときに Conversation が abort する） */
  readonly turnAbort: AbortController;
  /** Either of the two; tools receive it through ToolUseContext. （上の 2 つのどちらかが abort されると abort になる signal。ツールは ToolUseContext 経由で受け取る） */
  readonly toolSignal: AbortSignal;
  /** Cleanups run by Conversation when the query finishes. （クエリ終了時に Conversation が実行する後片付け処理） */
  readonly queryLifecycle: QueryLifecycle;
}

/**
 * The settled response the tool continuation still needs.
 *
 * 日本語
 * ツール実行の後続処理（continuation）がまだ必要とする、確定済みの応答情報。
 *
 * 【補足】モデル応答確定（llm.settled）からツール確定（tool.settled）までの間、
 * conversation/model-settled.ts が flow.settled に保存し、conversation/tools-settled.ts が読む。
 */
export interface SettledRound {
  readonly round: QueryRound;
  readonly result: ModelResult;
  readonly modelMessage?: ModelMessage;
  readonly usage?: NonNullableUsage;
  readonly toolUseBlocks: ModelToolUseBlock[];
  readonly assistantMessages: AssistantMessage[];
  readonly responseText: string;
  readonly interrupted?: Extract<ModelRequestOutcome, { kind: 'interrupted' }>;
  terminalInterruption: boolean;
  readonly canonicalModelKey: string;
  readonly modelRequestId?: string;
  readonly nextTurnCount: number;
  readonly loopId: string;
  stateAfterAssistant?: QueryRuntimeState;
  streamRecoveryMessages: Message[];
}

/**
 * What Conversation does once this round's tools are settled.
 *
 * 日本語
 * このラウンドのツールが確定した後に Conversation が行うこと。
 *
 * 【補足】kind をタグにした判別可能ユニオン（Java の sealed interface + record に近い）。
 * ツール実行中に結論が出ても、ツールの片付けを待ってから実行するため flow.afterTools に予約しておく。
 * 例: release_then_request = ツールを解放してから reason の要求を出す。
 */
export type ToolContinuation =
  | { kind: 'abort_streaming' }
  | { kind: 'request_error'; error: unknown; isModelRefusal: boolean }
  | { kind: 'refusal' }
  | { kind: 'aborted_after_assistant' }
  | { kind: 'tool_results' }
  | { kind: 'release_then_request'; reason: RequestReason; cause?: unknown };

/**
 * Conversation's bookkeeping between events.
 *
 * 日本語
 * イベントとイベントの間で Conversation が管理する進行状況。
 *
 * 【補足】llmInFlight / toolsInFlight は「LLM 要求中か」「ツール実行中か」のフラグ。
 * 両方が終わるまでクエリを終了処理に進めないために使う。
 */
export interface ConversationFlow {
  llmInFlight: boolean;
  toolsInFlight: boolean;
  /** Set once Conversation itself failed; it then only waits to finalize. （Conversation 自身が失敗したら設定される。以後は終了処理を待つだけになる） */
  failure?: { error: unknown };
  finishing: boolean;
  businessFinishStarted: boolean;
  settled?: SettledRound;
  afterTools?: ToolContinuation;
}

// 【補足】1 クエリ分の状態の本体。ストアに queryId で保存され、全ハンドラーから参照される。
export interface QueryState {
  readonly input: QueryInput;
  readonly control: QueryControl;
  /** Written only by Conversation. （Conversation だけが書き込む） */
  flow: ConversationFlow;
  // Context: written only by Conversation.
  // 以下は会話コンテキスト。Conversation だけが書き込む。
  runtime: QueryRuntimeState;
  toolUseContext: ToolUseContext;
  model?: QueryModelState;
  usage: NonNullableUsage;
  requestIndex: number;
  userMessage?: UserMessage;
  businessInfo?: Readonly<BusinessInfo>;
  lifecycle?: AgentLifecycleState;
  cumulativeResponseText: string;
  toolStreamRecoveryCount: number;
  sessionContextReason: SessionContextReason;
  /** Prefix of the last sent request, reused by reactive compaction. （最後に送ったリクエストの先頭部分。事後的なコンテキスト圧縮（reactive compaction）で再利用する） */
  lastRequestPrefixMessages: readonly Message[];
  task: {
    trigger?: TaskTrigger;
    started: boolean;
    /** Initial input, retained across first-request compaction. （最初の入力。初回リクエスト時に圧縮されても保持される） */
    initialMessages?: readonly Message[];
    terminalReported: boolean;
  };
  round?: QueryRound;
  terminal?: QueryTerminalSlot;
}

// 【補足】queryId → QueryState のストア。中身はただの Map で、同じ queryId の二重生成はエラーにする。
// create() の initial は Omit<QueryState, 'input'>（input 以外の全フィールド）。
export interface QueryStateStore {
  create(input: QueryInput, initial: Omit<QueryState, 'input'>): QueryState;
  get(queryId: string): QueryState | undefined;
  delete(queryId: string): void;
}

export function createQueryStateStore(): QueryStateStore {
  const states = new Map<string, QueryState>();
  return {
    create(input, initial) {
      if (states.has(input.queryId)) {
        throw new Error(`Query ${input.queryId} already exists.`);
      }
      const state: QueryState = { input, ...initial };
      states.set(input.queryId, state);
      return state;
    },
    get: (queryId) => states.get(queryId),
    delete: (queryId) => {
      states.delete(queryId);
    },
  };
}

/**
 * The round an event belongs to, or undefined for a late event.
 *
 * 日本語
 * イベントが属するラウンドを返す。遅れて届いた（既に終わったラウンドの）イベントなら undefined。
 *
 * 【補足】キャンセルや再要求でラウンドが切り替わった後に、古いラウンドの llm.settled などが届くことがある。
 * 各ハンドラーはこれで undefined なら無視し、新しいラウンドの状態を壊さないようにする。
 */
export function currentRound(
  state: QueryState | undefined,
  roundId: string | undefined,
): QueryRound | undefined {
  const round = state?.round;
  if (!round || roundId === undefined || round.roundId !== roundId) {
    return undefined;
  }
  return round;
}
