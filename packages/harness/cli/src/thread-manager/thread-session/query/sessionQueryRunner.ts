/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { backgroundContinuationRegistry } from '@qwen-code/core';

/**
 * 会话对话状态与 core `query()` 驱动器：持有消息历史、uuid 索引、turn 计数、
 * 用量与 attachment 上下文，把 `QueryEvent` 投影成 `SDKMessage`。
 * 手动压缩的帧序由 `turn/compactWireFrames.ts` 维护。
 *
 * 日本語
 * セッションの会話状態と core `query()` の駆動役（ドライバー）: メッセージ履歴、uuid インデックス、ターン数、
 * 使用量（usage）、attachment のコンテキストを保持し、`QueryEvent` を `SDKMessage` に写像する。
 * 手動圧縮（/compact）のフレーム順序は `turn/compactWireFrames.ts` が管理する。
 */

// 【補足】このファイルの役割:
// - 1 つのスレッドセッションにつき 1 つ作られ、ユーザー入力 1 回（submitMessage）ごとに core の query()
//   （エージェントループ: LLM 呼び出し → ツール実行 → 再度 LLM … の繰り返し）を起動し、その出力イベントを
//   query/queryProjection.ts で SDKMessage に変換して AsyncGenerator として返す。
// - 生成元: thread-session/threadSession.ts の assembleQueryRunner()（`new SessionQueryRunner(runnerConfig)`）。
// - 主な利用元: threadSession.ts の runTurn()（submitMessage）、pumpBackgroundSubagentEvents()（projectSubagentEvent）、
//   turn/sessionHooks.ts、turn/sessionBroadcast.ts、contract/handlerContract.ts（型として参照）。
// - 状態: 会話履歴 messages（query() と同じ配列を共有）、累積使用量、システムプロンプト上書き、圧縮、巻き戻し（rewind）、
//   プロンプト提案（prompt suggestion）、トランスクリプト（会話ログ）への永続化など。
// - 注意: 先頭の import が 2 つに分かれている（1 行目とコメントの後）が、ESM の import は巻き上げられるので動作は同じ。

import { randomUUID } from 'node:crypto';
import {
  applyPostCompact,
  bindCwdContext,
  bindSessionCreditsPersistence,
  buildModelProjectionOptions,
  buildStartupMemoryPrefix,
  clearSystemContext,
  cloneUsage,
  addAnthropicUsage,
  CompressionStatus,
  CONTENT_FILTERED_MESSAGE,
  ConversationRewindError,
  coreEvents,
  CoreEvent,
  createAttachmentContext,
  createCompactRequestResolver,
  modelConfigFromGeneration,
  createStartupMemoryContext,
  createTurnPromptResolver,
  enqueueHookOutput,
  ENV_EMIT_SESSION_STATE_EVENTS,
  executeConversationRewind,
  executeUserInput,
  extractUserVisiblePromptText,
  flushSessionUsage,
  isChainParticipant,
  isDurableQueryEvent,
  isReplayableUserMessage,
  isTaskTriggeringPrompt,
  planConversationRewind,
  planHistoricalConversationRewind,
  PROMPT_SECTION_ID,
  projectMessageOriginForSdk,
  query,
  QueryLifecycleRunner,
  RequestPreparationTiming,
  RESULT_ERROR_CODES,
  DEFAULT_LIFECYCLE_OBSERVER_TIMEOUT_MS,
  recordSessionUsage,
  restoreAttachmentTranscriptState,
  restoreInvokedSkillsFromTranscript,
  runWithCwdContext,
  seedStartupStaticMemoryFileReadState,
  sessionIdContext,
  SessionStateStore,
  stripThoughtSignaturesFromMessages,
  TranscriptRepository,
  capturePromptSuggestionForkSource,
  canGeneratePromptSuggestionFork,
  tryGeneratePromptSuggestion,
  getPromptSuggestionFeatureConfig,
  isPromptSuggestionPolicyCurrent,
  subscribePromptSuggestionFeatureGate,
  createQueryBusinessInfo,
  businessInfoContext,
  deriveOrigin,
  type BusinessInfo,
  parseReasoningEffortLevel,
  getCwd,
  runLogger,
  getClientMetadata,
  getVersion,
  HostActionStore,
  type AgentDefinitionLike,
  type AttachmentExternalContext,
  type AttachmentMessage,
  type AttachmentToolUseContext,
  type CacheSafeQuerySnapshot,
  type ChatCompressionInfo,
  type CommandMode,
  type CompressionPipeline,
  type Config,
  type ModelInputContentBlock,
  type ModelStreamUserContent,
  type ConversationRewindPlan,
  type CwdContext,
  type FileHistorySnapshot,
  type HookCoordinatorAdapter,
  type HookEventName,
  type Message,
  type MessageOrigin,
  type ModelPromptPatches,
  type ModelStreamTool,
  type PendingHookOutput,
  type ProcessInputResult,
  type PromptBuildResult,
  type PromptSurface,
  type QueryBusinessContext,
  type QueryEvent,
  type QueryEventRuntime,
  type QueryLifecycleContext,
  type QueryLifecycleObserver,
  type NonNullableUsage,
  type SDKMessage,
  type SDKResultMessage,
  type SdkMemoryPromptState,
  type SelectedSkillInput,
  type SessionRuntimeRefreshOptions,
  type SystemPromptAssembler,
  type TaskTrigger,
  type Terminal,
  type ToolRegistryFactory,
  type TranscriptMessage,
  type TranscriptWriterHandle,
} from '@qwen-code/core';
import {
  getPreferredGeneration,
  getPreferredReasoningEffort,
} from '../../../utils/modelPreference.js';
import {
  accumulateDurableEvent,
  buildMaxTurnsErrorInfo,
  buildResultError,
  buildResultSuccess,
  buildSessionStateChanged,
  createResultAccumulator,
  drainPendingTaskSystemEvents,
  isChildScopedMessage,
  isTransientSystemMessage,
  noteRequestStart,
  projectQueryEvent,
  projectQueuedTaskNotification,
  terminalResultErrorMessage,
  terminalResultReason,
  type QueryProjectionContext,
  type ResultAccumulator,
} from './queryProjection.js';

// ---------------------------------------------------------------------------
// 配置与提交选项
// （設定と送信オプション）
// ---------------------------------------------------------------------------

/** slash 命令派发口。形状与 core 的 `QueryEngineSlashCommandHandler` 结构相同。 （スラッシュコマンドの振り分け口。形は core の `QueryEngineSlashCommandHandler` と構造的に同じ） */
// 【補足】戻り値 Promise<ProcessInputResult | false>: false は「スラッシュコマンドとして処理しなかった」を表す【推測】。
export type SessionSlashCommandHandler = (
  input: string,
  precedingInputBlocks: readonly ModelInputContentBlock[],
  imageContentBlocks: readonly ModelInputContentBlock[],
  attachmentMessages: AttachmentMessage[],
  context: {
    promptId: string;
    signal: AbortSignal;
    userMessageUuid: string;
  },
) => Promise<ProcessInputResult | false>;

/** 远端来源输入的安全门禁。 （リモート由来（bridge）の入力に対するセキュリティゲート） */
// 【補足】戻り値は同期値でも Promise でもよいユニオン型。null は「判断しない（通常どおり処理）」の意味【推測】。
export type SessionBridgeSlashCommandHandler = (
  input: string,
) =>
  | Promise<{ allow: true } | { allow: false; message: string } | null>
  | { allow: true }
  | { allow: false; message: string }
  | null;

/** 回卷的就绪门禁：由调用方持有轮次修订号，回卷前断言会话空闲。 （巻き戻し（rewind）の準備完了ゲート: ターンのリビジョン番号は呼び出し側が持ち、巻き戻し前にセッションがアイドルであることを確認する） */
export interface SessionRewindGuard {
  getRevision(): number;
  assertReady(): void;
}

/** 一次提交的可选覆盖。 （1 回の送信に対する任意の上書き設定） */
export interface SessionSubmitOptions {
  /** 内部合成输入没有宿主用户消息，不发布其未落盘回执。 （内部で合成された入力にはホストのユーザーメッセージが無いので、その未永続化の受領通知は発行しない） */
  isSynthetic?: boolean;
  /** Internal attribution for a new query woken by a background result. */
  // バックグラウンドの結果によって起動された新しいクエリの、内部用の発生元情報。
  backgroundWakeBusinessId?: string;
  continuationId?: string;
  /** 本次提交覆盖默认模型。 （今回の送信でデフォルトモデルを上書きする） */
  model?: string;
  /** fork 会话的运行时来源 session；只是调用级元数据，不落盘。 （fork セッションの実行時の元セッション。呼び出し単位のメタデータで、永続化しない） */
  sourceSessionId?: string;
  /** 透传给本次每个推理请求的不透明上下文。 （今回の各推論リクエストにそのまま渡す不透明なコンテキスト） */
  customContext?: Record<string, string>;
  /** 本次 prompt 的持久 user 消息元数据。 （今回のプロンプトで永続化される user メッセージのメタデータ） */
  userMessage?: {
    uuid?: string;
    timestamp?: string;
    requestSetId?: string;
  };
  /** 开启这一轮的 user 消息的来源标记。 （このターンを開始した user メッセージの発生元の印） */
  origin?: MessageOrigin;
  /** 每轮请求标识，贯穿 hook、工具、统计与模型追踪。 （ターンごとのリクエスト識別子。hook、ツール、統計、モデルのトレースを通して使われる） */
  promptId?: string;
  /** 外部中止信号，与会话内部控制器合并。 （外部からの中断シグナル。セッション内部のコントローラーと合成される） */
  signal?: AbortSignal;
  maxOutputTokens?: number;
  thinkingBudget?: number;
  reasoningEffort?: ReturnType<typeof parseReasoningEffortLevel>;
  contextWindow?: number;
  /** result 之后尝试补发一条 prompt_suggestion。 （result の後に prompt_suggestion（次の入力候補）を 1 件追加送信してみる） */
  promptSuggestions?: boolean;
  /** false 表示只把处理后的 user 消息写进 transcript，不发起模型请求。 （false の場合、処理後の user メッセージをトランスクリプトに書くだけで、モデルへのリクエストは行わない） */
  shouldQuery?: boolean;
  /** 用户随本轮输入选中的 Skill，处理时作为直接用户意图激活。 （ユーザーが今回の入力と一緒に選んだ Skill。処理時にユーザーの直接の意図として有効化される） */
  selectedSkills?: readonly SelectedSkillInput[];
  /** 内部请求来源，用于模型路由与诊断。 （内部のリクエスト発生元。モデルのルーティングと診断に使う） */
  querySource?: string;
  /** 投影/过滤之前的裸 `QueryEvent` 抽头。artifact 快照靠它观察。 （写像/フィルタ前の生の `QueryEvent` を覗くタップ。artifact のスナップショットはこれで観測する） */
  onRawQueryEvent?: (event: QueryEvent) => void;
  /** 标记来自 bridge（远端）的输入，用于安全门禁。 （bridge（リモート）から来た入力であることを示す印。セキュリティゲートに使う） */
  bridgeOrigin?: boolean;
  /** 把开头的斜杠当字面模型输入。 （先頭のスラッシュをコマンドとして解釈せず、文字どおりモデルへの入力として扱う） */
  skipSlashCommands?: boolean;
  commandMode?: CommandMode;
  /** true 时产出的 UserMessage 对模型可见但对 TUI 隐藏。 （true のとき、生成される UserMessage はモデルには見えるが TUI には表示されない） */
  isMeta?: boolean;
  /** 本轮以 stopHookActive=true 开始（异步唤醒轮）。 （このターンを stopHookActive=true で開始する（非同期の起床ターン）） */
  stopHookActive?: boolean;
  /**
   * 宿主盖在 user 消息上的不透明元数据（含提交时间戳），原样透传给 query()。
   * 合成消息不携带；本层不做时钟域换算。
   *
   * 日本語
   * ホストが user メッセージに付けた不透明なメタデータ（送信時刻を含む）で、そのまま query() に渡す。
   * 合成メッセージには付かない。この層では時計の基準（clock domain）の変換はしない。
   */
  extra?: Record<string, unknown>;
  /**
   * 宿主附加的 请求头，只随本轮首个主模型请求（含重试）下发；
   * 合成消息不带，工具续跑与 subagent 也不继承。
   *
   * 日本語
   * ホストが追加するリクエストヘッダー。このターン最初のメインモデルへのリクエスト（リトライを含む）にだけ付けて送る。
   * 合成メッセージには付かず、ツール実行後の継続リクエストやサブエージェントにも引き継がれない。
   */
  extraHeaders?: Record<string, string>;
}

// 【補足】SessionQueryRunner のコンストラクタ引数。threadSession.ts の assembleQueryRunner() が組み立てる。
export interface SessionQueryRunnerConfig {
  /** 会话标识。 （セッション識別子） */
  sessionId: string;
  /** 进程级 query 事件运行时；缺省时本 runner 自建。 （プロセス単位の query イベントランタイム。省略時はこの runner が自前で作る） */
  queryEventRuntime?: QueryEventRuntime;
  /** 拥有这个会话的产品面。 （このセッションを所有するプロダクトの面（surface）） */
  // 【補足】Exclude<PromptSurface, 'local_tui'> はユニオン型から 'local_tui' を除いた型（ローカル TUI 以外の面）。
  promptSurface: Exclude<PromptSurface, 'local_tui'>;
  promptAssembler?: SystemPromptAssembler;
  /** `--system-prompt`：设置时覆盖 assembler 的默认产出。 （`--system-prompt`: 指定時は assembler の既定の出力を上書きする） */
  customSystemPrompt?: string;
  /** `--append-system-prompt`：追加在有效系统提示词之后。 （`--append-system-prompt`: 有効なシステムプロンプトの後ろに追加する） */
  appendSystemPrompt?: string;
  /** 会话 agent 定义；设置时它的 getSystemPrompt() 取代 assembler 默认。 （セッションのエージェント定義。指定時はその getSystemPrompt() が assembler の既定に取って代わる） */
  mainThreadAgentDefinition?: AgentDefinitionLike;
  defaultModel: string;
  /**
   * 每次 `submitMessage` 的工具循环轮数上限。一次 turn = 一次模型请求 + 工具执行。
   * undefined 表示不设上限。
   *
   * 日本語
   * `submitMessage` 1 回あたりのツールループの回数上限。1 ターン = 1 回のモデルリクエスト + ツール実行。
   * undefined は上限なしを表す。
   */
  maxTurns?: number;
  transcriptWriter?: TranscriptWriterHandle;
  /**
   * 会话级 state store 工厂；缺省用本地加密 store，持久化策略由工厂落实。
   * 注入点让测试与参照实现使用同一个临时 store。
   *
   * 日本語
   * セッション単位の state store のファクトリ。省略時はローカルの暗号化 store を使い、永続化の方針はファクトリ側で実現する。
   * 注入口があることで、テストと参照実装が同じ一時 store を使える。
   */
  sessionStateStoreFactory?: (
    sessionId: string,
    options: { persist: boolean },
  ) => SessionStateStore;
  /** 盖在运行时 user 消息上的权限模式，用于 transcript 对齐。 （実行時の user メッセージに付ける権限モード。トランスクリプトの整合に使う） */
  permissionMode?: string;
  compressionPipeline?: CompressionPipeline;
  config: Config;
  onSlashCommand?: SessionSlashCommandHandler;
  onBridgeSlashCommand?: SessionBridgeSlashCommandHandler;
  hookCoordinator: HookCoordinatorAdapter;
  /**
   * 工具 schema registry 工厂：由会话提供，绑定根 agent 的工具表。
   *
   * 日本語
   * ツールスキーマのレジストリのファクトリ: セッションが提供し、ルートエージェントのツール表に結び付ける。
   */
  toolRegistryFactory: ToolRegistryFactory;
  /** 要不要把流式增量投成 SDKPartialAssistantMessage。默认关。 （ストリーミングの差分を SDKPartialAssistantMessage として送るかどうか。デフォルトは無効） */
  includePartialMessages?: boolean;
  /** 每轮构造 attachment 外部上下文的工厂。 （ターンごとに attachment の外部コンテキストを作るファクトリ） */
  buildAttachmentExternalContext?: () => AttachmentExternalContext;
  /** 会话执行目录，同时记进 transcript 条目。默认 `Config.getWorkingDir()`。 （セッションの実行ディレクトリ。トランスクリプトの各項目にも記録される。デフォルトは `Config.getWorkingDir()`） */
  cwd?: string;
  /** 写进 TranscriptMessage 的应用版本。 （TranscriptMessage に書き込むアプリのバージョン） */
  appVersion?: string;
  /** 在 query 边界（start / end / error）被通知的观察者。 （query の境界（start / end / error）で通知を受けるオブザーバー） */
  lifecycleObservers?: QueryLifecycleObserver[];
  /**
   * 内核捕获的原始错误（诊断用，不进 wire）。宿主可用于按输出格式补充诊断输出；
   * 缺省不上报。中止（Abort）不触发。
   *
   * 日本語
   * カーネル（core）が捕捉した生のエラー（診断用で、wire には載せない）。ホストは出力形式に応じた診断出力の補足に使える。
   * 省略時は報告しない。中断（Abort）では呼ばれない。
   */
  onQueryError?: (error: unknown) => void;
}

// ---------------------------------------------------------------------------
// 内部工具
// （内部ユーティリティ）
// ---------------------------------------------------------------------------

// 【補足】履歴から完了済みターン数を数える。content が文字列の user メッセージ＝人間の入力 1 回とみなしている
// （tool_result を運ぶ user メッセージは content が配列なので数えない）。resume 時のターン数復元に使う【推測】。
function countCompletedTurns(messages: readonly Message[]): number {
  return messages.filter(
    (message) =>
      message.type === 'user' && typeof message.message.content === 'string',
  ).length;
}

// 【補足】履歴を後ろから走査し、親子チェーン（parentUuid のつながり）に参加する最後のメッセージの uuid を返す。
// 次に追加するメッセージの親として使う。
function findLastChainParticipantUuid(
  messages: readonly Message[],
): string | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (isChainParticipant(message)) return message.uuid;
  }
  return null;
}

/**
 * `fireQueryEndEvent` 的兜底：保证每个轮次恰好触发一次 QueryEnd，
 * 异常路径也带上正确的终止原因。
 *
 * 日本語
 * `fireQueryEndEvent` の保険（フォールバック）: どのターンでも QueryEnd がちょうど 1 回だけ発火し、例外経路でも
 * 正しい終了理由が付くことを保証する。
 *
 * 【補足】claim() は「正常経路で QueryEnd を発火済み（または発火する責任を引き受けた）」ことを示し、以後 fire() は何もしない。
 * fire() は handled フラグで 2 回目以降を無視する。continuationId があれば、バックグラウンド継続の登録も破棄する。
 */
function createQueryEndFallback(
  config: Config,
  requestSetId: string,
  initialModel: string,
  timing: RequestPreparationTiming,
  continuationId?: string,
) {
  let handled = false;
  let model = initialModel;
  let businessId: string | undefined;
  return {
    setModel(value: string): void {
      model = value;
    },
    setBusinessId(value: string | undefined): void {
      businessId = value;
    },
    claim(): void {
      handled = true;
    },
    async fire(reason: Terminal['reason']): Promise<void> {
      if (handled) return;
      handled = true;
      if (continuationId)
        backgroundContinuationRegistry.discard([continuationId]);
      await config
        .getHookSystem?.()
        ?.fireQueryEndEvent(requestSetId, businessId, model, reason, {
          businessId,
          requestSetId,
          turnTiming: timing.turn.snapshot(),
        });
    },
  };
}

/**
 * 包一层 hook 协调器，只为把 `fireBefore` 的第三个参数按需省略。
 *
 * `fireBefore(promptId, prompt)` 与 `fireBefore(promptId, prompt, undefined)` 在下游
 * 不等价——协调器用 `arguments.length` 区分「没有图片」和「图片是 undefined」。
 *
 * 日本語
 * hook コーディネーターを 1 枚包む。目的は `fireBefore` の第 3 引数を必要に応じて省略することだけ。
 *
 * `fireBefore(promptId, prompt)` と `fireBefore(promptId, prompt, undefined)` は下流で等価ではない——
 * コーディネーターは `arguments.length` で「画像なし」と「画像が undefined」を区別している。
 * 【補足】JS では関数に渡した引数の個数を実行時に arguments.length で取れるため、undefined を明示的に渡すことと
 * 引数を省略することが区別されうる（Java のオーバーロードに近い挙動を 1 つの関数で実現している）。
 */
function createSubmitHookCoordinator(
  hookCoordinator: HookCoordinatorAdapter,
): HookCoordinatorAdapter {
  return {
    fireBefore(promptId, prompt, imageUrls) {
      return imageUrls
        ? hookCoordinator.fireBefore(promptId, prompt, imageUrls)
        : hookCoordinator.fireBefore(promptId, prompt);
    },
    fireAfter(promptId, prompt, response, options) {
      return hookCoordinator.fireAfter(promptId, prompt, response, options);
    },
    drainPendingAsyncContext() {
      return hookCoordinator.drainPendingAsyncContext();
    },
    fireStopFailure(error, options, signal) {
      return hookCoordinator.fireStopFailure(error, options, signal);
    },
    dispose() {
      hookCoordinator.dispose();
    },
  };
}

// ---------------------------------------------------------------------------
// SessionQueryRunner
// ---------------------------------------------------------------------------
// （ここから SessionQueryRunner クラス本体）

// 【補足】セッション 1 つ分の会話状態を持ち、core の query() を駆動するクラス（ファイル冒頭の説明参照）。
export class SessionQueryRunner {
  private readonly cwdContext: CwdContext;

  /**
   * 会话历史。**这个数组引用直接交给 `query()`**：agent loop 读它、本类往里追加，
   * 两边看的是同一份，所以 `query()` 能看到本轮刚追加的消息。
   *
   * 日本語
   * セッション履歴。**この配列の参照をそのまま `query()` に渡す**: エージェントループはこれを読み、このクラスは
   * ここに追加する。両者は同じものを見ているので、`query()` はこのターンで追加されたばかりのメッセージも見られる。
   * 【補足】Java でいえば同じ List インスタンスを共有している状態。配列を作り直すと共有が切れるので注意。
   */
  private messages: Message[];
  /** `messages` 的 uuid 索引，用来 O(1) 判断某条消息是否已经记过。 （`messages` の uuid インデックス。あるメッセージが記録済みかを O(1) で判定するため） */
  private readonly messageUuids = new Set<string>();
  private sessionId: string;
  private turnCount = 0;
  private cumulativeUsage: NonNullableUsage;

  /** 在途提交的控制器。 （実行中の送信のコントローラー） */
  private activeAbortController: AbortController | undefined;
  /** 本轮 prompt suggestion 的取消信号；新命令入队时取消，避免阻塞用户插话。 （このターンの prompt suggestion のキャンセル用。新しいコマンドがキューに入ったらキャンセルし、ユーザーの割り込み入力を妨げないようにする） */
  private promptSuggestionController: AbortController | undefined;
  private readonly compressionAbortControllers = new Set<AbortController>();

  /** 最近一次渲染出的系统提示词，fork 子 agent 要拿它当父上下文。 （直近に組み立てたシステムプロンプト。fork した子エージェントが親のコンテキストとして使う） */
  private lastPromptBuildResult: PromptBuildResult | undefined;
  private lastCacheSafeSnapshot: CacheSafeQuerySnapshot | null = null;

  /**
   * 运行时系统提示词覆盖。
   * undefined = 不覆盖（用 assembler / customSystemPrompt）；'' = 显式替换成空正文
   * （强制前缀仍然生效）。
   *
   * 日本語
   * 実行時のシステムプロンプト上書き。
   * undefined = 上書きしない（assembler / customSystemPrompt を使う）。'' = 本文を明示的に空に置き換える
   * （必須のプレフィックスは引き続き有効）。
   */
  private systemPromptOverride: string | undefined;
  private runtimeAppendSystemPrompt: string | undefined;
  private sdkMemoryPromptState: SdkMemoryPromptState = Object.freeze({
    owner: 'native',
  });
  private sdkMemoryShapeKey = 0;
  /** SDK 提供的服务端提示词路由配置，作用于主请求。 （SDK が提供するサーバー側プロンプトのルーティング設定。メインのリクエストに適用される） */
  private modelRequestPatches: ModelPromptPatches | undefined;
  private lastTranscriptParentUuid: string | null = null;
  /** Bumped when the active branch changes so CodeMode reloads persisted state. */
  // 使用中のブランチが変わると値を増やし、CodeMode に永続化済みの状態を読み直させる。
  private conversationRevision = 0;
  private sessionStateStore: SessionStateStore;
  private sessionCreditsReady: Promise<void>;
  private disposeSessionCreditsPersistence: (() => Promise<void>) | undefined;

  /**
   * attachment 管线上下文。**跨轮长存**——readFileState LRU、已发过的 skill 名、delta
   * 哈希这些去重状态必须在提交之间保留，每轮重建会导致重复注入。
   *
   * 日本語
   * attachment パイプラインのコンテキスト。**ターンをまたいで長く保持する**——readFileState の LRU、送信済みの skill 名、
   * delta のハッシュといった重複排除用の状態は送信間で保持しなければならず、毎ターン作り直すと同じ内容が重複して注入される。
   * 【補足】attachment とは、ユーザー入力に自動で添付される追加コンテキスト（使える skill 一覧、plan モード通知、
   * 変更されたファイルなど）のこと。
   */
  private attachmentCtx: AttachmentToolUseContext;

  private includePartialMessages: boolean;
  private readonly emitSessionStateEvents: boolean;

  private readonly runnerConfig: SessionQueryRunnerConfig;
  private readonly lifecycleRunner: QueryLifecycleRunner;
  private readonly repeatedToolCallAllowedKeys = new Set<string>();
  /** One event bus and query state store for every query of this session. */
  // このセッションの全クエリが同じイベントバスとクエリ状態ストアを使う。
  private readonly queryEventRuntime: QueryEventRuntime | undefined;
  private unsubSkillChange: (() => void) | null = null;
  private unsubPlanStateChange: (() => void) | null = null;
  /**
   * 进程级共享的 host_action 完成关联存储；首次 staging 时惰性创建。
   * daemon 内 stage 的关联供 SDK 拉起的一次性 CLI 进程读取。
   *
   * 日本語
   * プロセス単位で共有される host_action 完了の関連付けストア。最初に staging するときに遅延生成する。
   * デーモン内で stage した関連付けは、SDK が起動する使い捨ての CLI プロセスが読み取る。
   */
  private hostActionStore?: HostActionStore;

  // 【補足】コンストラクタの主な処理:
  // 1. cwd（作業ディレクトリ）コンテキストを作り、cwd 変更時に hook システムへ通知するようにする。
  // 2. ライフサイクルオブザーバー、履歴配列、累積使用量、attachment コンテキスト、state store、クレジット永続化を初期化する。
  // 3. skill 変更・plan 状態変更を購読し、fork 子エージェント用のアクセサーとセッションランタイムの結合を Config に登録する。
  constructor(config: SessionQueryRunnerConfig) {
    this.runnerConfig = config;
    this.queryEventRuntime = config.queryEventRuntime;
    const cwd = config.cwd ?? config.config.getWorkingDir();
    this.cwdContext = {
      cwd,
      originalCwd: cwd,
      onCwdChanged: (oldCwd, newCwd) =>
        config.config.getHookSystem?.()?.onCwdChanged(oldCwd, newCwd),
    };
    config.config.getHookSystem?.()?.updateFileWatcherCwd(cwd);
    this.lifecycleRunner = new QueryLifecycleRunner(
      config.lifecycleObservers ?? [],
      { timeoutMs: DEFAULT_LIFECYCLE_OBSERVER_TIMEOUT_MS, logger: runLogger },
    );
    this.sessionId = config.sessionId;
    this.messages = [];
    this.cumulativeUsage = cloneUsage();
    this.includePartialMessages = config.includePartialMessages ?? false;
    this.emitSessionStateEvents =
      process.env[ENV_EMIT_SESSION_STATE_EVENTS] === 'true';
    this.attachmentCtx = this.rebuildAttachmentContext(
      this.sessionId,
      this.messages,
    );
    this.sessionStateStore = this.openSessionStateStore(this.sessionId);
    this.sessionCreditsReady = this.bindSessionCreditsStore();

    // skill 文件变化时清掉「已发过的 skill 名」，下一轮的 attachment delta 才会重发清单。
    // skill ファイルが変わったら「送信済みの skill 名」をクリアする。そうすることで次のターンの attachment delta が一覧を再送する。
    this.unsubSkillChange = config.config.onSkillChange(
      () => {
        this.attachmentCtx.sentSkillNames.clear();
      },
      { replay: false },
    );

    // fork 子 agent 通过这两个注册口够到父会话的历史、渲染好的系统提示词与工具 schema。
    // fork した子エージェントは、この 2 つの登録口を通じて親セッションの履歴、組み立て済みのシステムプロンプト、ツールスキーマにアクセスする。
    config.config.registerForkContextAccessors({
      getConversationMessages: () => this.messages,
      getPromptBuildResult: () => this.lastPromptBuildResult,
      getCacheSafeQuerySnapshot: () => this.lastCacheSafeSnapshot,
    });
    config.config.registerSessionRuntimeBinding({
      refreshRuntimeContext: (options) => this.refreshRuntimeContext(options),
      getTranscriptPath: () =>
        this.runnerConfig.transcriptWriter?.getSessionFilePath(),
      synchronizeWorktreeRuntimeState: (state) => {
        // resume 与工具切换也可能发生在会话的 ALS 上下文之外，这里同步一次 cwd。
        // resume やツールによる切り替えはセッションの ALS（AsyncLocalStorage）コンテキストの外で起きることもあるので、ここで cwd を 1 回同期する。
        this.cwdContext.cwd = this.runnerConfig.config.getWorkingDir();
        this.cwdContext.originalCwd = this.cwdContext.cwd;
        this.runnerConfig.transcriptWriter?.synchronizeWorktreeRuntimeState(
          state,
        );
      },
      recordWorktreeState: async (...args) => {
        if (!this.runnerConfig.transcriptWriter) {
          throw new Error(
            'Worktree state requires an active transcript writer.',
          );
        }
        await this.runnerConfig.transcriptWriter.recordWorktreeState(...args);
      },
      stripThoughtsFromConversationHistory: () => {
        this.invalidateCacheSafeSnapshot();
        this.messages = stripThoughtSignaturesFromMessages(this.messages);
        this.rebuildMessageUuids();
      },
      activeConversation: {
        revision: () => this.conversationRevision,
        readChain: () => this.readActiveChain(),
      },
      persistSessionTitle: async (title: string) => {
        this.runnerConfig.config.topicState?.setTopic?.(title, undefined);
        await this.runnerConfig.transcriptWriter?.recordCustomTitle(title);
      },
    });

    // plan 状态订阅（会话级事件，按本会话 sessionId 过滤）；实现与重订阅理由见
    // subscribePlanStateChange()。
    // plan 状態の購読（セッション単位のイベントで、このセッションの sessionId で絞り込む）。実装と再購読の理由は
    // subscribePlanStateChange() を参照。
    this.subscribePlanStateChange();

    runLogger.log('[session-runner] created', {
      sessionId: this.sessionId,
      model: config.defaultModel,
      includePartialMessages: this.includePartialMessages,
    });
  }

  /**
   * 订阅 PlanStateChanged，驱动轮间 plan attachment。
   * coreEvents 是进程级总线，归属过滤必须用 onSessionEvent；退订放在 dispose，
   * resume 换 sessionId 后要重订阅。
   *
   * 日本語
   * PlanStateChanged を購読し、ターン間の plan attachment を駆動する。
   * coreEvents はプロセス全体のイベントバスなので、所属による絞り込みには onSessionEvent を使う必要がある。
   * 購読解除は dispose で行い、resume で sessionId が変わったら購読し直す。
   */
  private subscribePlanStateChange(): void {
    this.unsubPlanStateChange?.();
    const onPlanStateChanged = ({ active }: { active: boolean }) => {
      if (active) {
        this.attachmentCtx.planModeJustEntered = true;
        this.syncPlanFilePath();
      } else {
        this.attachmentCtx.planModeJustExited = true;
      }
    };
    this.unsubPlanStateChange = coreEvents.onSessionEvent(
      CoreEvent.PlanStateChanged,
      this.sessionId,
      onPlanStateChanged,
    );
  }

  // ===========================================================================
  // 提交
  // （送信）
  // ===========================================================================

  /** 提交一条用户 prompt 并驱动整个 agent loop，产出 `SDKMessage` 流。 （ユーザーのプロンプトを 1 件送信してエージェントループ全体を駆動し、`SDKMessage` のストリームを生成する） */
  // 【補足】`async *` は非同期ジェネレーター。呼び出し側は `for await (const m of runner.submitMessage(...))` で
  // メッセージを 1 件ずつ受け取る（Java でいえば逐次 push される Stream/Flux に近い）。
  // ここでは ID 類（userMessageUuid / promptId / requestSetId）を確定させてから submitMessageImpl() に処理を任せ、
  // cwd コンテキストを結び付けたうえで result の直前に host_action の関連付けを行う。
  async *submitMessage(
    prompt: ModelStreamUserContent,
    options?: SessionSubmitOptions,
  ): AsyncGenerator<SDKMessage> {
    const userMessageSubmittedAtMs = performance.now();
    const userMessageUuid = options?.userMessage?.uuid ?? randomUUID();
    const promptId = options?.promptId ?? randomUUID();
    const requestSetId = options?.userMessage?.requestSetId ?? randomUUID();
    const tracedOptions: SessionSubmitOptions = {
      ...options,
      promptId,
      userMessage: {
        ...options?.userMessage,
        uuid: userMessageUuid,
        requestSetId,
      },
    };
    const requestPreparationTiming = new RequestPreparationTiming(userMessageSubmittedAtMs);
    const stream = this.submitMessageImpl(
      prompt,
      tracedOptions,
      requestSetId,
      userMessageSubmittedAtMs,
      requestPreparationTiming,
    );

    // 每个终态 result 出门前 stage host_action 完成关联；进程级共享 store 供
    // 一次性 CLI fallback 读取。best-effort，不影响 result 帧。
    // 終端の result を送り出す前に、毎回 host_action の完了関連付けを stage する。プロセス共有のストアを、
    // 使い捨て CLI のフォールバックが読み取る。ベストエフォートで、result フレームには影響しない。
    for await (const message of bindCwdContext(this.cwdContext, stream)) {
      if (message.type === 'result') {
        await this.stageHostActionCorrelation(message, requestSetId);
      }
      yield message;
    }
  }

  /**
   * 把一个终态 result 的完成关联写进进程级共享 HostActionStore。
   *
   * daemon 对每个会话无条件宣告 host_action，而 SDK 的 fallback 进程按
   * (session_id, parent_result_uuid) 从共享 store 读关联，所以每个 result 都要 stage。
   * 失败只记日志，不影响 result 帧。
   *
   * 日本語
   * 終端の result 1 件の完了関連付けを、プロセス共有の HostActionStore に書き込む。
   *
   * デーモンはどのセッションに対しても無条件に host_action を宣言し、SDK のフォールバックプロセスは
   * (session_id, parent_result_uuid) で共有ストアから関連付けを読むので、すべての result を stage する必要がある。
   * 失敗はログに残すだけで、result フレームには影響しない。
   */
  private async stageHostActionCorrelation(
    result: SDKResultMessage,
    requestSetId: string,
  ): Promise<void> {
    // 关联键是 (session_id, result_uuid)；任一缺失就无法被一次性 CLI 命中，直接跳过。
    // 関連付けのキーは (session_id, result_uuid)。どちらかが欠けていれば使い捨て CLI から見つけられないので、そのままスキップする。
    if (!result.uuid || !result.session_id) return;
    try {
      this.hostActionStore ??= new HostActionStore();
      const identity = getClientMetadata();
      const staged = await this.hostActionStore.stageCompletedResult({
        resultUuid: result.uuid,
        sessionId: result.session_id,
        requestSetId,
        originClientType: identity.client_type,
        originProduct: identity.business_product,
        originCliVersion: await getVersion(),
      });
      await this.hostActionStore.commitCompletedResult(staged);
    } catch (error) {
      runLogger.warn(
        '[session-runner] unable to stage host action correlation',
        error,
      );
    }
  }

  // 【補足】送信処理の本体（1 回のユーザー入力 → query() 実行 → result 送出まで）。大まかな流れ:
  // 1. クレジット計量の準備を待ち、モデル・ID・ビジネス情報（課金/統計用）・QueryEnd の保険を用意する。
  // 2. sessionIdContext にセッション ID を結び付け、キャンセル用スコープ（AbortSignal）を開始する。
  // 3. 溜まっていたタスクイベントを吐き出し、ファイル履歴のスナップショットを取る。
  // 4. executeUserInput() でユーザー入力を処理（スラッシュコマンド展開、attachment 付与、UserPromptSubmit hook など）。
  // 5. query() を回して QueryEvent を受け取り、履歴への追加・累積・写像（SDKMessage 化）を行いながら yield する。
  // 6. 最後に result（成功/エラー）を組み立てて送り、後始末（トランスクリプト書き込み、提案生成など）を行う。
  private async *submitMessageImpl(
    prompt: ModelStreamUserContent,
    options: SessionSubmitOptions,
    requestSetId: string,
    userMessageSubmittedAtMs: number,
    requestPreparationTiming: RequestPreparationTiming,
  ): AsyncGenerator<SDKMessage> {
    await this.sessionCreditsReady;
    const selectedModelKey =
      options.model ??
      this.runnerConfig.config.getModel?.() ??
      this.runnerConfig.defaultModel;
    const userMessageUuid = options.userMessage?.uuid ?? randomUUID();
    options = {
      ...options,
      userMessage: { ...options.userMessage, uuid: userMessageUuid },
    };
    const promptId = options.promptId ?? randomUUID();
    const firstModelRequestId = randomUUID();
    const promptText = extractUserVisiblePromptText(prompt);
    const agentQuerySource = options.querySource ?? 'sdk';
    const businessInfo = await createQueryBusinessInfo(
      this.sessionId,
      promptText,
      options.backgroundWakeBusinessId ?? requestSetId,
      agentQuerySource,
      this.runnerConfig.config.getBusinessModelKey() ?? selectedModelKey,
      this.runnerConfig.config.getBusinessType(),
    );
    const queryEnd = createQueryEndFallback(
      this.runnerConfig.config,
      requestSetId,
      options.model ??
        this.runnerConfig.config.getModel?.() ??
        this.runnerConfig.defaultModel,
      requestPreparationTiming,
      options.continuationId,
    );
    queryEnd.setBusinessId(businessInfo.id);

    // 把根会话 id 绑进异步上下文，子 agent 的模型调用不必逐层透传就能共享它。
    // 安全：每次 async generator 调用都有自己的 AsyncResource。
    // ルートセッションの ID を非同期コンテキストに結び付ける。子エージェントのモデル呼び出しは、階層ごとに受け渡さなくても
    // これを共有できる。安全性: 非同期ジェネレーターの呼び出しごとに独自の AsyncResource がある。
    // 【補足】AsyncLocalStorage.enterWith() は、以降の同期・非同期処理すべてで値が見えるようにする（スレッドローカルの
    // 非同期版のようなもの）。
    sessionIdContext.enterWith(this.sessionId);
    const cancellation = this.beginCancellationScope({
      externalSignal: options.signal,
    });
    const { signal, suggestionSignal } = cancellation;
    const resultOrigin = projectMessageOriginForSdk(deriveOrigin(options));
    let userInputWriteStarted = false;

    runLogger.log('[session-runner] submit start', {
      sessionId: this.sessionId,
      promptId,
      messages: this.messages.length,
    });

    try {
      yield* drainPendingTaskSystemEvents(this.sessionId);
      const queuedTaskNotification =
        resultOrigin?.kind === 'task-notification'
          ? projectQueuedTaskNotification(promptText, this.sessionId)
          : null;
      if (queuedTaskNotification) yield queuedTaskNotification;

      const fileHistory = this.runnerConfig.config.getFileHistoryManager();
      if (fileHistory) {
        fileHistory.setSessionId(this.sessionId);
        await fileHistory.makeSnapshot(userMessageUuid);
      }

      const toolRegistry = this.runnerConfig.toolRegistryFactory.create();

      const rawExternalContext =
        this.runnerConfig.buildAttachmentExternalContext?.();
      const externalContext: AttachmentExternalContext | undefined =
        rawExternalContext ? { ...rawExternalContext } : undefined;
      this.syncPlanFilePath();

      // Pass the caller's feature to the input hook as private metadata.
      // 呼び出し側の機能を非公開のメタデータとして入力フックに渡す。
      const feature = options.extra?.['conversationFeatures'];
      const conversationFeatures =
        feature && typeof feature === 'object' && !Array.isArray(feature)
          ? { ...feature }
          : undefined;
      const processed = await businessInfoContext.run(businessInfo, () =>
        executeUserInput(
          [
            {
              prompt,
              preExpansionPrompt: promptText,
              commandMode: options.commandMode ?? 'prompt',
              uuid: userMessageUuid,
              bridgeOrigin: options.bridgeOrigin,
              skipSlashCommands:
                options.skipSlashCommands === true ||
                options.bridgeOrigin === true
                  ? true
                  : undefined,
              isMeta: options.isMeta,
              origin: options.origin,
              // 选中 Skill 只能在批次首命令上（core executor 的位置校验）；
              // daemon 每次 submitMessage 只合成这一条命令，天然满足。
              // 選択された Skill は、バッチの先頭のコマンドにしか付けられない（core の executor による位置チェック）。
              // デーモンは submitMessage ごとにこの 1 コマンドだけを合成するので、自然に条件を満たす。
              selectedSkills: options.selectedSkills,
            },
          ],
          {
            attachmentCtx: this.attachmentCtx,
            config: this.runnerConfig.config,
            hookCoordinator: this.runnerConfig.hookCoordinator,
            requestPreparationTiming,
            businessId: businessInfo.id,
            // The model loop skips UserPromptSubmit after preprocessing.
            // 前処理を終えたモデルループでは UserPromptSubmit を省略する。
            conversationFeatures,
            sessionId: this.sessionId,
            cwd: getCwd(),
            isInitialTurn: this.turnCount === 0,
            messages: this.messages,
            externalContext,
            signal,
            promptId,
            taskId: requestSetId,
            querySource: agentQuerySource,
            onQuery: async () => {},
            onSlashCommand: this.runnerConfig.onSlashCommand
              ? (
                  input,
                  precedingInputBlocks,
                  imageContentBlocks,
                  attachmentMessages,
                ) =>
                  this.runnerConfig.onSlashCommand!(
                    input,
                    precedingInputBlocks,
                    imageContentBlocks,
                    attachmentMessages,
                    { promptId, signal, userMessageUuid },
                  )
              : undefined,
            onBridgeSlashCommand: this.runnerConfig.onBridgeSlashCommand,
          },
        ),
      );

      // 【補足】入力処理の結果、モデルに問い合わせる必要があるか（例: ローカルで完結するスラッシュコマンドなら不要）。
      // taskTrigger は「ユーザーの新しい依頼」か「継続（バックグラウンド結果での起床など）」かの区別。
      const shouldRunAgentQuery =
        processed.shouldQuery && options.shouldQuery !== false;
      const taskTrigger: TaskTrigger = isTaskTriggeringPrompt(
        processed.messages,
        userMessageUuid,
      )
        ? 'user_prompt'
        : 'continuation';
      const processedMessagesToProject = [...processed.messages];
      const processedEffort = parseReasoningEffortLevel(processed.effort);
      const processedResultText = processed.resultText;
      const processedResultIsError = processed.resultIsError;
      const processedTerminalReason = processed.terminalReason;
      const processedErrorCode = processed.errorCode;

      // 【補足】処理済みメッセージを履歴に追加する。今回の送信の（meta でない）user メッセージにはビジネス情報
      // （課金・統計用の識別子）を付ける。トランスクリプト書き込み失敗時に巻き戻せるよう、追加前の長さと
      // 新規追加した uuid を覚えておく。
      const appendStart = this.messages.length;
      const appendedUuids: string[] = [];
      for (const msg of processed.messages) {
        if (
          msg.type === 'user' &&
          !msg.isMeta &&
          (msg.requestSetId === requestSetId || msg.uuid === userMessageUuid)
        ) {
          msg.businessModelKey = businessInfo.model_key;
          msg.businessIdentity = {
            product: businessInfo.product,
            type: businessInfo.type,
            id: businessInfo.id,
            model_key: businessInfo.model_key,
          };
        }
        const existed = this.messageUuids.has(msg.uuid);
        this.appendMessage(msg);
        if (!existed) appendedUuids.push(msg.uuid);
      }
      const transcriptMessages = processed.messages.filter(isChainParticipant);
      if (transcriptMessages.length > 0) {
        // 用户消息写在驱动 query 之前：immediate 立即落盘，消掉首 token 前的
        // 100ms 批量定时器等待；助手/工具消息仍走批量写（避免写放大）。
        // ユーザーメッセージは query を駆動する前に書き込む: immediate で即座にディスクへ書き、最初のトークン前に発生する
        // 100ms のバッチタイマー待ちをなくす。アシスタント/ツールのメッセージは引き続きバッチ書き込み（書き込みの増幅を避ける）。
        try {
          // writer 可能已写入正文后才报错；进入写入后不能再断言消息未落盘。
          // writer は本文を書いた後でエラーを報告することもある。書き込みに入った以上、「メッセージは未永続化」とは断言できない。
          // 【補足】このフラグは後の中断時に error_code「ユーザー入力未永続化」を付けるかどうかの判断に使われる。
          userInputWriteStarted = true;
          await this.recordTranscriptMessages(transcriptMessages, {
            immediate: true,
          });
        } catch (error) {
          // 落盘失败时本轮消息不能留在上下文：否则 transcript 里没有这一轮，
          // 下一轮却会把它当历史重放（含已声明的工具调用），造成副作用重复。
          // 永続化に失敗したら、このターンのメッセージをコンテキストに残してはならない: 残すとトランスクリプトには
          // このターンが無いのに、次のターンでは履歴として再生され（宣言済みのツール呼び出しも含む）、副作用が重複する。
          // 【補足】配列の length に代入すると末尾が切り詰められる（JS 特有の書き方）。共有配列の参照は保ったまま戻せる。
          this.messages.length = appendStart;
          for (const uuid of appendedUuids) this.messageUuids.delete(uuid);
          throw error;
        }
      }

      if (this.emitSessionStateEvents) {
        yield buildSessionStateChanged('running', this.sessionId);
      }
      for (const msg of processedMessagesToProject) {
        // 后台续跑的输入是 meta 消息，但宿主需要它的 origin 来识别新一轮。
        // 只放行当前提交的通知，其他内部上下文仍按普通回放规则过滤。
        // バックグラウンド継続の入力は meta メッセージだが、ホストは新しいターンを識別するためにその origin を必要とする。
        // 今回送信された通知だけを通し、その他の内部コンテキストは通常の再生ルールでフィルタする。
        const isSubmittedTaskNotification =
          resultOrigin?.kind === 'task-notification' &&
          msg.type === 'user' &&
          msg.origin?.kind === 'task-notification' &&
          msg.uuid === userMessageUuid;
        if (
          msg.type === 'user' &&
          !isSubmittedTaskNotification &&
          !isReplayableUserMessage(msg)
        ) {
          continue;
        }
        options.onRawQueryEvent?.(msg as QueryEvent);
        yield* projectQueryEvent(
          msg as QueryEvent,
          this.projectionContext(),
          () => {},
        );
      }

      // 【補足】このターンでモデルが返したテキストの累積。ツール結果が来る/リセット指示が来るたびに空に戻すので、
      // 最終的には「最後のツール実行後の回答テキスト」が result の本文になる。
      let cumulativeResponseText = '';
      const resetCumulativeResponseText = () => {
        cumulativeResponseText = '';
      };
      const resultAcc = createResultAccumulator();

      let terminal: Terminal;
      if (shouldRunAgentQuery) {
        const effectiveModel =
          options.model ??
          processed.model ??
          this.runnerConfig.config.getModel?.() ??
          this.runnerConfig.defaultModel;
        const effectiveReasoningEffort =
          options.reasoningEffort ?? processedEffort;
        queryEnd.setModel(effectiveModel);

        // 【補足】バックグラウンド継続 ID があれば、中断済みなら破棄、そうでなければ「消費済み」として登録から外す。
        if (signal.aborted) {
          if (options.continuationId)
            backgroundContinuationRegistry.discard([options.continuationId]);
        } else if (options.continuationId) {
          backgroundContinuationRegistry.consume([options.continuationId]);
        }
        await this.lifecycleRunner.notifyQueryStart(
          this.buildLifecycleContext(promptId, requestSetId, effectiveModel),
        );

        // hook、压缩与路由都在 query() 内部由传入的协作方处理，这里只驱动与投影。
        // hook、圧縮、ルーティングはすべて query() 内部で、渡された協力オブジェクトが処理する。ここでは駆動と写像だけを行う。
        // 【補足】`yield*` で driveQuery() が yield するメッセージをそのまま外へ流し、戻り値（Terminal）を受け取る。
        terminal = yield* this.driveQuery({
          businessInfo,
          prompt: promptText,
          promptId,
          preallocatedRequestSetId: requestSetId,
          requestPreparationTiming,
          userMessageSubmittedAtMs:
            taskTrigger === 'user_prompt'
              ? userMessageSubmittedAtMs
              : undefined,
          model: options.model ?? processed.model,
          reasoningEffort: effectiveReasoningEffort,
          allowedTools: processed.allowedTools,
          commandInvocationId: processed.commandInvocationId,
          toolRegistry,
          signal,
          options,
          resultAcc,
          onResponseText: (text) => {
            cumulativeResponseText += text;
          },
          onResponseTextReset: resetCumulativeResponseText,
          onToolResult: resetCumulativeResponseText,
          userMessage: options.userMessage,
          onCompressionCompleted: async (priorHistory, newHistory) =>
            this.applyPostCompact(priorHistory, newHistory),
          skipInitialUserMessage: true,
          skipBeforeHook: true,
          querySource: agentQuerySource,
          taskTrigger,
          initialModelRequestId: firstModelRequestId,
          onBusinessContextReady: (context) => {
            queryEnd.setBusinessId(context.businessId);
          },
          onAgentLoopSettled: queryEnd.claim,
        });

        await this.lifecycleRunner.notifyQueryEnd(
          terminal,
          this.buildLifecycleContext(promptId, requestSetId, effectiveModel),
        );
      } else {
        // 【補足】モデルに問い合わせない場合（ローカルコマンドや hook によるブロック）の Terminal を手作りする。
        // 'blocked by hook' を含むエラーメッセージがあればエラー扱い、hook が停止させた場合は hook_stopped を付ける。
        const blockingMessage = processedMessagesToProject.find(
          (message): message is Extract<Message, { type: 'system' }> =>
            message.type === 'system' &&
            message.subtype === 'error' &&
            message.content.includes('blocked by hook'),
        );
        const hookStopReason = processed.hookStop?.stopReason;
        terminal = {
          reason: blockingMessage ? 'error' : 'end_turn',
          ...(blockingMessage && { error: new Error(blockingMessage.content) }),
          ...(processed.hookStop
            ? {
                terminalDetail: 'hook_stopped' as const,
                ...(hookStopReason ? { hookStopReason } : {}),
              }
            : {}),
          numTurns: 0,
          usage: cloneUsage(),
          durationMs: 0,
        };
        queryEnd.claim();
      }

      // 【補足】ターンの終了情報をセッション全体の累積（使用量・ターン数）に反映し、終了理由に応じた result を送る:
      // error → 実行エラー / max_turns → ターン上限エラー / hook 停止や中断 → エラー文言付き / ローカル処理のエラー /
      // それ以外 → 成功（必要なら続けて prompt suggestion を生成）。
      if (terminal) {
        resultAcc.lastStopReason =
          terminal.modelStopReason ?? resultAcc.lastStopReason;
        this.cumulativeUsage = addAnthropicUsage(
          this.cumulativeUsage,
          terminal.usage,
        );
        this.turnCount += terminal.numTurns;
      }

      yield* drainPendingTaskSystemEvents(this.sessionId);
      await this.flushSessionUsageState();
      const terminalErrorMessage = terminalResultErrorMessage(terminal);
      if (terminal.reason === 'error') {
        yield buildResultError(
          'error_during_execution',
          {
            errors: [
              terminal.error?.message ??
                (terminal.modelStopReason === 'refusal'
                  ? CONTENT_FILTERED_MESSAGE
                  : 'Unknown error'),
            ],
            error: terminal.error,
            durationMs: terminal.durationMs,
            numTurns: terminal.numTurns,
            usage: terminal.usage,
            resultAcc,
            origin: resultOrigin,
          },
          this.sessionId,
        );
      } else if (terminal.reason === 'max_turns') {
        yield buildResultError(
          'error_max_turns',
          {
            ...buildMaxTurnsErrorInfo(
              terminal.numTurns,
              this.runnerConfig.maxTurns,
            ),
            durationMs: terminal.durationMs,
            numTurns: terminal.numTurns,
            usage: terminal.usage,
            resultAcc,
            origin: resultOrigin,
          },
          this.sessionId,
        );
      } else if (terminalErrorMessage) {
        yield buildResultError(
          'error_during_execution',
          {
            errors: [terminalErrorMessage],
            durationMs: terminal.durationMs,
            numTurns: terminal.numTurns,
            usage: terminal.usage,
            resultAcc,
            origin: resultOrigin,
            terminalReason: terminalResultReason(terminal),
          },
          this.sessionId,
        );
      } else if (!shouldRunAgentQuery && processedResultIsError) {
        yield buildResultError(
          'error_during_execution',
          {
            errors: [processedResultText ?? 'Unknown error'],
            durationMs: terminal.durationMs,
            numTurns: terminal.numTurns,
            usage: terminal.usage,
            resultAcc,
            origin: resultOrigin,
            terminalReason: processedTerminalReason,
            errorCode: processedErrorCode,
          },
          this.sessionId,
        );
      } else {
        const responseText = shouldRunAgentQuery
          ? cumulativeResponseText
          : (processedResultText ?? cumulativeResponseText);
        // 【補足】提案生成の前に会話の状態（リビジョン、配列の参照、長さ、末尾要素）を控えておき、生成後に変わっていないか
        // 確かめる。待っている間に新しい入力や巻き戻しがあった場合、古い提案を送らないようにするため。
        const revision = this.conversationRevision;
        const history = this.messages;
        const length = history.length;
        const tail = history.at(-1);
        const forkSource =
          shouldRunAgentQuery &&
          options.promptSuggestions &&
          canGeneratePromptSuggestionFork(terminal)
            ? capturePromptSuggestionForkSource(
                this.runnerConfig.config,
                promptId,
                requestSetId,
                options.customContext,
              )
            : undefined;
        yield buildResultSuccess(
          responseText,
          terminal,
          resultAcc,
          this.sessionId,
          false,
          resultOrigin,
        );
        if (shouldRunAgentQuery && options.promptSuggestions) {
          const feature = getPromptSuggestionFeatureConfig();
          const controller = new AbortController();
          const unsubscribe = subscribePromptSuggestionFeatureGate((config) => {
            if (!isPromptSuggestionPolicyCurrent(feature, config))
              controller.abort();
          });
          // 【補足】提案はターンの中断、新しいコマンドの到着（suggestionSignal）、機能フラグの変更のいずれかで取り消される。
          const deliverySignal = AbortSignal.any([
            signal,
            suggestionSignal,
            controller.signal,
          ]);
          try {
            const suggestion = feature.enabled
              ? await tryGeneratePromptSuggestion({
                  businessInfo,
                  forkSource,
                  config: this.runnerConfig.config,
                  messages: this.messages,
                  sessionId: this.sessionId,
                  promptId,
                  signal: deliverySignal,
                })
              : null;
            const currentConfig = getPromptSuggestionFeatureConfig();
            if (
              suggestion &&
              !deliverySignal.aborted &&
              isPromptSuggestionPolicyCurrent(feature, currentConfig) &&
              (!feature.forkEnabled || forkSource) &&
              revision === this.conversationRevision &&
              this.messages === history &&
              history.length === length &&
              history.at(-1) === tail
            ) {
              yield suggestion;
            }
          } finally {
            unsubscribe?.();
            // result 帧刻意在可选建议之前就快照了用量；之后产生的计量要在本次运行
            // 结束前补一次 flush。
            // result フレームは任意の提案より前に使用量のスナップショットを取っている（意図的）。その後に発生した計量は、
            // この実行が終わる前にもう一度 flush して反映する。
            await this.flushSessionUsageState();
          }
        }
      }

      if (this.emitSessionStateEvents) {
        yield buildSessionStateChanged('idle', this.sessionId);
      }

      runLogger.log('[session-runner] submit done', {
        sessionId: this.sessionId,
        reason: terminal.reason,
        turns: terminal.numTurns,
        durationMs: terminal.durationMs,
        messages: this.messages.length,
      });
    } catch (err: unknown) {
      // 【補足】例外経路: 中断（abort）か通常のエラーかを判定し、QueryEnd hook・ライフサイクル通知・使用量 flush を行ってから
      // エラーの result を送る。中断で、かつユーザー入力の書き込みにまだ入っていなかった通常の送信なら、
      // error_code「userInputNotPersisted」を付けてホストに再送の余地を知らせる。
      const aborted =
        signal.aborted || (err instanceof Error && err.name === 'AbortError');
      await queryEnd.fire(aborted ? 'abort' : 'error');
      const message = err instanceof Error ? err.message : String(err);
      runLogger.error('[session-runner] query failed', err);
      if (!aborted) this.runnerConfig.onQueryError?.(err);

      await this.lifecycleRunner.notifyQueryError(
        err,
        this.buildLifecycleContext(promptId, requestSetId, options.model),
      );

      await this.flushSessionUsageState();
      yield buildResultError(
        'error_during_execution',
        aborted
          ? {
              errors: ['Operation aborted'],
              durationMs: 0,
              numTurns: 0,
              origin: resultOrigin,
              terminalReason: 'aborted_streaming',
              errorCode:
                !userInputWriteStarted &&
                !options.isSynthetic &&
                !options.continuationId &&
                resultOrigin?.kind !== 'task-notification'
                  ? RESULT_ERROR_CODES.userInputNotPersisted
                  : undefined,
            }
          : {
              errors: [message],
              error: err,
              durationMs: 0,
              numTurns: 0,
              origin: resultOrigin,
            },
        this.sessionId,
      );

      if (this.emitSessionStateEvents) {
        yield buildSessionStateChanged('idle', this.sessionId);
      }
    } finally {
      // 【補足】どの経路でも必ず実行される後始末。queryEnd.fire() は既に発火済みなら何もしないので、
      // 「呼び出し側が途中でジェネレーターを破棄した（return() された）」場合にだけ abort として QueryEnd が出る。
      if (options.continuationId)
        backgroundContinuationRegistry.discard([options.continuationId]);
      await queryEnd.fire('abort');
      cancellation.end();
    }
  }

  // ===========================================================================
  // agent loop 驱动
  // （エージェントループの駆動）
  // ===========================================================================

  /** 驱动 core `query()` 并把 `QueryEvent` 投成 `SDKMessage`，返回本轮终态。 （core の `query()` を駆動して `QueryEvent` を `SDKMessage` に写像し、このターンの終端状態を返す） */
  // 【補足】AsyncGenerator<SDKMessage, Terminal> は「yield する値の型が SDKMessage、最後に return する値の型が Terminal」の意味。
  private async *driveQuery(params: {
    businessInfo: Readonly<BusinessInfo>;
    prompt: ModelStreamUserContent;
    promptId: string;
    preallocatedRequestSetId: string;
    requestPreparationTiming?: RequestPreparationTiming;
    userMessageSubmittedAtMs?: number;
    model?: string;
    reasoningEffort?: SessionSubmitOptions['reasoningEffort'];
    allowedTools?: string[];
    commandInvocationId?: string;
    toolRegistry: ReturnType<ToolRegistryFactory['create']>;
    signal: AbortSignal;
    options: SessionSubmitOptions | undefined;
    resultAcc: ResultAccumulator;
    onResponseText: (text: string) => void;
    onResponseTextReset: () => void;
    onToolResult: () => void;
    userMessage?: SessionSubmitOptions['userMessage'];
    onCompressionCompleted?: (
      priorHistory: readonly Message[],
      newHistory: readonly Message[],
    ) => Promise<readonly Message[]>;
    skipInitialUserMessage?: boolean;
    /** 跳过 BeforeAgent hook，**不**跳过 PreToolUse。见 agent-loop.ts。 （BeforeAgent hook はスキップするが、PreToolUse はスキップ**しない**。agent-loop.ts を参照） */
    skipBeforeHook?: boolean;
    querySource?: string;
    taskTrigger?: TaskTrigger;
    initialModelRequestId?: string;
    onBusinessContextReady?: (context: QueryBusinessContext) => void;
    onAgentLoopSettled?: () => void;
  }): AsyncGenerator<SDKMessage, Terminal> {
    const {
      prompt,
      promptId,
      preallocatedRequestSetId,
      requestPreparationTiming,
      userMessageSubmittedAtMs,
      model,
      reasoningEffort,
      allowedTools,
      commandInvocationId,
      toolRegistry,
      signal,
      options,
      resultAcc,
      onResponseText,
      onResponseTextReset,
      onToolResult,
      userMessage,
      onCompressionCompleted,
      skipInitialUserMessage,
      skipBeforeHook,
      querySource,
      taskTrigger,
      initialModelRequestId,
      onBusinessContextReady,
      onAgentLoopSettled,
    } = params;

    // 【補足】driveQuery() の役割: submitMessage() から `yield*` で呼ばれ、core の query()（エージェントループ）を
    // 1 回分実行する。手順:
    // 1. システムプロンプトの解決関数と起動時メモリ（QWEN.md 等）のコンテキストを用意する
    // 2. query() にセッション状態（共有の messages 配列、ツール、hook、圧縮パイプライン等）を渡してジェネレーターを作る
    // 3. 出力される QueryEvent を 1 つずつ取り出し、永続的なイベントは履歴・使用量・トランスクリプトに記録し、
    //    projectQueryEvent() で SDKMessage に変換して呼び出し元へ yield する
    // 4. ループが終わったら Terminal（終了理由など）を return する。途中で例外や中断があっても finally で
    //    ジェネレーターを必ず閉じ、エージェントループ側の後始末（ツールのクリーンアップ等）を走らせる
    const resolveSystemPrompt = await this.createSystemPromptResolver();
    const startupMemoryContext = createStartupMemoryContext(
      this.runnerConfig.config,
    );

    this.invalidateCacheSafeSnapshot();
    // Select reads session defaults; only per-request overrides are forwarded.
    // 選択時にはセッションの既定値を読み取り、要求ごとの上書きだけを渡す。
    // 【補足】querySelection: モデル・推論強度（reasoning effort）・思考トークン予算（thinkingBudget、0 以下なら思考無効）・
    // 最大出力トークン・コンテキストウィンドウのいずれかが要求で指定されたときだけ上書き設定を作る。
    // どれも未指定なら undefined にして、セッションの既定モデル設定をそのまま使わせる。
    // `...(cond ? {...} : {})` は条件付きでプロパティを足す JS の定番イディオム（スプレッド構文）。
    // 【補足】query() 自体は値を即座に計算せず AsyncGenerator を返すだけで、next() を呼ぶまで実行されない（遅延実行）。
    const generator = query({
      querySelection:
        model !== undefined ||
        reasoningEffort !== undefined ||
        options?.thinkingBudget !== undefined ||
        options?.maxOutputTokens !== undefined ||
        options?.contextWindow !== undefined
          ? {
              key: model,
              config: {
                reasoning: {
                  effort: reasoningEffort,
                  ...(options?.thinkingBudget !== undefined
                    ? {
                        thinking:
                          options.thinkingBudget > 0
                            ? {
                                type: 'enabled',
                                budgetTokens: options.thinkingBudget,
                              }
                            : { type: 'disabled' },
                      }
                    : {}),
                },
                context: {
                  maxOutputTokens: options?.maxOutputTokens,
                  contextWindow: options?.contextWindow,
                },
              },
            }
          : undefined,
      businessInfo: params.businessInfo,
      turnHookFactories: this.runnerConfig.config.turnHookFactories,
      prompt,
      sessionId: this.sessionId,
      signal,
      eventBus: this.queryEventRuntime,
      resolveSystemPrompt,
      modelRequestPatches: this.modelRequestPatches,
      sourceSessionId: options?.sourceSessionId,
      customContext: options?.customContext,
      extraHeaders: options?.extraHeaders,
      messages: this.messages,
      promptId,
      preallocatedRequestSetId,
      requestPreparationTiming,
      userMessageSubmittedAtMs,
      onBusinessContextReady: (context) => {
        onBusinessContextReady?.(context);
        this.lifecycleRunner.notifyBusinessContextReady(context);
      },
      userMessage,
      skipInitialUserMessage,
      skipBeforeHook,
      toolRegistry,
      toolExecutor: this.runnerConfig.config.getToolExecutor(),
      maxTurns: this.runnerConfig.maxTurns,
      allowedTools,
      commandInvocationId,
      repeatedToolCallAllowedKeys: this.repeatedToolCallAllowedKeys,
      attachmentCtx: this.attachmentCtx,
      isAttachmentCommitted: (message) => this.messageUuids.has(message.uuid),
      permissionMode: this.runnerConfig.permissionMode,
      hookCoordinator: createSubmitHookCoordinator(
        this.runnerConfig.hookCoordinator,
      ),
      compressionPipeline: this.runnerConfig.compressionPipeline,
      onCompressionCompleted,
      config: this.runnerConfig.config,
      sessionStateStore: this.sessionStateStore,
      querySource,
      taskTrigger,
      startupMemoryContext,
      initialModelRequestId,
      stopHookActive: options?.stopHookActive,
      extra: options?.extra,
      onCacheSafeSnapshot: (snapshot) => {
        this.lastCacheSafeSnapshot = snapshot;
      },
    });

    const projection = this.projectionContext();
    /**
     * 开了流式增量之后，每个 block 已经单独发过一条 SDKAssistantMessage；同一条消息的
     * 完整帧要压掉，否则宿主会看到重复内容。按 message.id → 已发出的 block index 记账。
     *
     * 日本語
     * ストリーミング差分（includePartialMessages）を有効にすると、各ブロックはすでに個別の SDKAssistantMessage として
     * 送られている。同じメッセージの完全版フレームは抑止しないとホストに内容が重複して見える。
     * そのため message.id → 送信済みブロック index の集合、という形で記録しておく。
     */
    const partialAssistantBlockIndexes = new Map<string, Set<number>>();

    // 【補足】generator.next() のラッパー。エージェントループ側が例外を投げた＝ループが終わったので、
    // onAgentLoopSettled（ループ終了通知）を呼んでから例外を再送出する。
    const nextAgentLoopEvent = async () => {
      try {
        return await generator.next();
      } catch (error) {
        onAgentLoopSettled?.();
        throw error;
      }
    };

    let result: IteratorResult<QueryEvent, Terminal> | undefined;
    let projectionError: unknown;
    let hasProjectionError = false;
    try {
      result = await nextAgentLoopEvent();
      while (!result.done) {
        const queryEvent: QueryEvent = result.value;
        options?.onRawQueryEvent?.(queryEvent);

        if (queryEvent.type === 'request_start') {
          noteRequestStart(resultAcc);
        } else if (queryEvent.type === 'result_text_reset') {
          onResponseTextReset();
        } else if (isDurableQueryEvent(queryEvent)) {
          // uuid 已经记过（resume 回放、attachment 重放）：只投影，不重复计入历史与用量。
          // 日本語
          // uuid が記録済み（resume 時の再生、attachment の再送）なら、変換して送るだけで履歴・使用量には二重計上しない。
          if (
            queryEvent.uuid !== undefined &&
            this.messageUuids.has(queryEvent.uuid)
          ) {
            yield* projectQueryEvent(queryEvent, projection, onResponseText);
            result = await nextAgentLoopEvent();
            continue;
          }

          accumulateDurableEvent(resultAcc, queryEvent, onToolResult);

          // 【補足】一時的なシステムメッセージや、子（サブエージェント）スコープの assistant/user メッセージは
          // このセッションの履歴に入れない。それ以外は履歴へ追加し、assistant なら使用量を記録し、
          // トランスクリプト（ディスク上の会話ログ）にも書き出す。
          if (
            !isTransientSystemMessage(queryEvent) &&
            !(
              (queryEvent.type === 'assistant' || queryEvent.type === 'user') &&
              isChildScopedMessage(queryEvent)
            )
          ) {
            this.appendMessage(queryEvent);
            if (queryEvent.type === 'assistant' && queryEvent.message.usage) {
              await this.recordAssistantUsage(queryEvent.message.usage);
            }
            await this.recordTranscriptMessages([queryEvent]);
          }
        }

        if (
          queryEvent.type === 'assistant_block' &&
          this.includePartialMessages &&
          queryEvent.message.messageId
        ) {
          const indexes =
            partialAssistantBlockIndexes.get(queryEvent.message.messageId) ??
            new Set<number>();
          indexes.add(queryEvent.index);
          partialAssistantBlockIndexes.set(
            queryEvent.message.messageId,
            indexes,
          );
        }
        // 中断的流只发出了部分块：带 partialStreamIndex 的 assistant 帧按块判重，
        // 否则同一消息里未完成的文本块会被已发出的块误判为重复。
        // 日本語
        // 中断されたストリームは一部のブロックしか送っていない。partialStreamIndex 付きの assistant フレームは
        // ブロック単位で重複判定する。そうしないと、同じメッセージ内の未完了テキストブロックが、送信済みブロックと
        // 重複だと誤判定されて捨てられてしまう。
        let supersededByPartialBlocks = false;
        if (
          queryEvent.type === 'assistant' &&
          this.includePartialMessages &&
          queryEvent.message.id
        ) {
          const streamedBlocks = partialAssistantBlockIndexes.get(
            queryEvent.message.id,
          );
          supersededByPartialBlocks =
            streamedBlocks !== undefined &&
            (queryEvent.partialStreamIndex === undefined ||
              streamedBlocks.has(queryEvent.partialStreamIndex));
        }
        if (!supersededByPartialBlocks) {
          yield* projectQueryEvent(queryEvent, projection, onResponseText);
        }

        result = await nextAgentLoopEvent();
      }

      const terminal = result.value;
      onAgentLoopSettled?.();
      return terminal;
    } catch (error) {
      hasProjectionError = true;
      projectionError = error;
      throw error;
    } finally {
      // 生成器必须显式收口：正常结束用 return()，投影抛错用 throw() 把错误送回
      // agent loop，让它有机会跑自己的 finally（工具清理、hook 结算）。
      // 日本語
      // ジェネレーターは明示的に閉じる必要がある。正常終了なら return()、変換中に例外が出たら throw() で
      // エラーをエージェントループへ送り返し、ループ側の finally（ツールのクリーンアップ、hook の後処理）を実行させる。
      // 【補足】Java の try-with-resources の close() に近い。閉じないとループ側が中途半端な状態で放置される。
      if (!result?.done) {
        try {
          if (hasProjectionError) {
            await generator.throw(projectionError);
          } else {
            await generator.return(undefined as never);
          }
          onAgentLoopSettled?.();
        } catch (closeError) {
          if (hasProjectionError) {
            onAgentLoopSettled?.();
          } else {
            runLogger.debug('[session-runner] failed to close agent loop', {
              error: closeError,
            });
          }
        }
      }
    }
  }

  // ===========================================================================
  // 会话状态
  // ===========================================================================
  // （日本語: セッション状態の管理）

  /**
   * resume：把物化 transcript 的历史灌回会话。
   *
   * 光有 transcript writer 不够——`acquireSessionWriter({filePath})` 只恢复去重 uuid
   * 集合、parent-uuid 游标与元数据，一条 Message 都不回给调用方。不灌历史，模型看不到
   * 任何已发生的轮次：磁盘上接得上，对话接不上。
   *
   * 日本語
   * resume（再開）: 実体化したトランスクリプトの履歴をセッションへ流し戻す。
   * transcript writer だけでは足りない。`acquireSessionWriter({filePath})` が復元するのは重複排除用の uuid 集合、
   * parent-uuid のカーソル、メタデータだけで、Message は 1 件も呼び出し元に返さない。履歴を流し戻さないと、
   * モデルはそれまでのターンを何も見られない。つまり「ディスク上はつながっているのに会話はつながっていない」状態になる。
   *
   * 【補足】主な処理: 履歴配列の置き換えと uuid 索引の再構築 → セッション ID 切替に伴う購読・attachment・
   * skill・クレジット永続化の作り直し → ターン数とトランスクリプトの親 uuid の復元 → ファイル履歴（編集前バックアップ）の復元。
   */
  async resume(
    savedMessages: Message[],
    sessionId: string,
    options?: {
      fileHistorySnapshots?: FileHistorySnapshot[];
      persistFileHistoryToTranscript?: boolean;
      copyFileHistoryBackups?: boolean;
      sourceSessionId?: string;
      strictFileHistoryRestore?: boolean;
    },
  ): Promise<void> {
    this.invalidateCacheSafeSnapshot();
    this.conversationRevision++;
    this.messages = [...savedMessages];
    this.rebuildMessageUuids();
    this.sessionId = sessionId;
    // 归属 id 换了就重建 PlanStateChanged 订阅：onSessionEvent 的过滤 id 在订阅时
    // 固定，沿用旧订阅会把新会话的 plan 事件全部漏掉（理由详见该方法注释）。
    // 日本語
    // 所属するセッション ID が変わったので PlanStateChanged の購読を作り直す。onSessionEvent の絞り込み ID は
    // 購読時に固定されるため、古い購読のままだと新セッションの plan イベントをすべて取りこぼす（理由はそのメソッドのコメント参照）。
    this.subscribePlanStateChange();
    this.rebuildAttachmentContext(sessionId, savedMessages);
    // 与 QueryEngine.resume（query-engine.ts:1624）同形：把历史 invoked_skills 回填
    // SkillManager。缺了这一步，resume 后的会话在下次 compact 时不回填技能正文，
    // 技能演进复核与诊断也看不到已激活集合。只恢复数据，不执行 Skill / Hook。
    // 日本語
    // QueryEngine.resume（query-engine.ts:1624）と同じ形で、履歴中の invoked_skills（呼び出し済み skill）を
    // SkillManager に書き戻す。これがないと、resume 後のセッションは次の compact（圧縮）で skill 本文を補充できず、
    // skill の進化レビューや診断からも有効化済みの集合が見えなくなる。データを戻すだけで、Skill / Hook は実行しない。
    restoreInvokedSkillsFromTranscript(
      this.runnerConfig.config.getSkillManager(),
      savedMessages,
    );
    // 【補足】旧セッション ID に紐づくクレジット（使用量）永続化を破棄し、新しい ID で状態ストアを開き直して再バインドする。
    // `?.()` は「関数が存在すれば呼ぶ」オプショナル呼び出し。
    await this.disposeSessionCreditsPersistence?.();
    this.disposeSessionCreditsPersistence = undefined;
    this.sessionStateStore = this.openSessionStateStore(sessionId);
    this.sessionCreditsReady = this.bindSessionCreditsStore();
    await this.sessionCreditsReady;
    this.turnCount = countCompletedTurns(savedMessages);
    this.lastTranscriptParentUuid = findLastChainParticipantUuid(savedMessages);
    this.runnerConfig.config
      ?.getMemoryContextManager()
      ?.restoreJitPathsFromMessages(savedMessages);
    // 【補足】ファイル履歴（ツールが編集したファイルの変更前バックアップ。rewind で元に戻すのに使う）の復元。
    // スナップショットがあれば再構築し、なければリセットする。
    const fileHistory = this.runnerConfig.config.getFileHistoryManager();
    if (fileHistory) {
      fileHistory.setSessionId(sessionId);
      if (options?.fileHistorySnapshots) {
        await fileHistory.rehydrateFromResume({
          sourceSessionId: options.sourceSessionId ?? sessionId,
          snapshots: options.fileHistorySnapshots,
          persistToTranscript: options.persistFileHistoryToTranscript ?? false,
          copyBackupFiles: options.copyFileHistoryBackups ?? true,
          ...(options.strictFileHistoryRestore
            ? { strictBackupCopy: true }
            : {}),
        });
      } else {
        fileHistory.reset();
      }
    }
  }

  /**
   * 一次提交的中止武装：新的提交控制器、以及把外部触发的 abort 接进来的桥。
   * `end()` 负责把它们收掉，属于该次提交的 `finally`。
   *
   * 日本語
   * 1 回の送信ぶんの中断（abort）の準備: 新しい送信用コントローラーと、外部からの abort をつなぐ橋渡しを作る。
   * それらの片付けは `end()` が担当し、その送信処理の `finally` で呼ばれる。
   *
   * 【補足】AbortController は Java の Future.cancel() に近い仕組みで、controller.abort() すると
   * signal を受け取った処理（LLM 通信やツール実行）に中断が伝わる。suggestionSignal はプロンプト提案生成専用の別系統。
   * end() は「自分が登録したコントローラーがまだ現役のときだけ」フィールドを空にする（後続の送信の登録を消さないため）。
   */
  private beginCancellationScope(params: {
    externalSignal?: AbortSignal;
  }): {
    controller: AbortController;
    signal: AbortSignal;
    suggestionSignal: AbortSignal;
    end: () => void;
  } {
    const { externalSignal } = params;
    const controller = new AbortController();
    this.activeAbortController = controller;
    const suggestionController = new AbortController();
    this.promptSuggestionController = suggestionController;

    const signal = this.combineSignals(controller.signal, externalSignal);

    return {
      controller,
      signal,
      suggestionSignal: suggestionController.signal,
      end: () => {
        if (this.activeAbortController === controller) {
          this.activeAbortController = undefined;
        }
        if (this.promptSuggestionController === suggestionController) {
          this.promptSuggestionController = undefined;
        }
      },
    };
  }

  /** 用户已插话：立即中止本轮 prompt suggestion 的生成，别让新命令等它。 （ユーザーが割り込んだので、このターンのプロンプト提案生成を即中断し、新しいコマンドを待たせない） */
  cancelPromptSuggestion(): void {
    this.promptSuggestionController?.abort();
  }

  abort(): void {
    // 记录留在原处：`end()` 才负责收，而对已中止的控制器再 abort 是 no-op。
    // 日本語
    // 参照はここでは消さない。片付けは `end()` の担当で、中断済みのコントローラーに再度 abort しても何も起きない（no-op）。
    // 【補足】実行中の送信に加え、進行中の手動圧縮（compact）もすべて中断する。
    this.activeAbortController?.abort();
    for (const controller of this.compressionAbortControllers) {
      controller.abort();
    }
    this.compressionAbortControllers.clear();
  }

  // 【補足】内部と外部の 2 つの AbortSignal を「どちらかが中断されたら中断」になる 1 つにまとめる。
  // 既にどちらかが中断済みなら即座に中断済みの signal を返す。{ once: true } でリスナーは 1 回で自動解除される。
  private combineSignals(
    internal: AbortSignal,
    external?: AbortSignal,
  ): AbortSignal {
    if (!external) return internal;
    const combined = new AbortController();
    const onAbort = () => combined.abort();
    if (internal.aborted || external.aborted) {
      combined.abort();
      return combined.signal;
    }
    internal.addEventListener('abort', onAbort, { once: true });
    external.addEventListener('abort', onAbort, { once: true });
    return combined.signal;
  }

  getMessages(): readonly Message[] {
    return this.messages;
  }

  // 【補足】セッションタイトル自動生成の元になるメッセージ群を返す。対象のユーザーメッセージが現在の履歴にあれば
  // 現在の履歴をそのまま返し、なければトランスクリプトの履歴ビューから探す。
  async getTitleSourceMessages(
    sourceUserMessageId: string,
  ): Promise<readonly Message[]> {
    if (this.messages.some((message) => message.uuid === sourceUserMessageId)) {
      return this.messages;
    }
    // 压缩会移走当前上下文里的原消息；从当前会话的历史分支找回，不能按最新 Turn 猜。
    // 日本語
    // 圧縮（compact）で元のメッセージは現在のコンテキストから外れることがある。最新のターンから推測せず、
    // 現在のセッションの履歴ブランチ（トランスクリプト）から探し出す。
    const writer = this.runnerConfig.transcriptWriter;
    if (!writer) return this.messages;
    const historical = await this.resolveHistoricalSession(writer);
    return historical?.messages ?? this.messages;
  }

  // 【補足】指定 uuid のメッセージがトランスクリプト（ディスク）に既に書き込まれているかを返す。writer が無ければ false。
  hasPersistedMessageUuid(messageUuid: string): boolean {
    return (
      this.runnerConfig.transcriptWriter?.hasMessageUuid(messageUuid) ?? false
    );
  }

  getFileReadState() {
    return this.attachmentCtx.fileReadState;
  }

  /** 整体替换历史并重算派生状态。回卷提交与压缩后重建走这里。 （履歴を丸ごと置き換え、派生状態を再計算する。rewind の確定や圧縮後の再構築はここを通る） */
  // 【補足】派生状態 = uuid 索引、attachment コンテキスト、完了ターン数、トランスクリプトの親 uuid。
  // conversationRevision を進めるので、提案生成などの「会話が変わっていないか」チェックが変化を検知できる。
  replaceMessages(messages: readonly Message[]): void {
    this.invalidateCacheSafeSnapshot();
    this.conversationRevision++;
    this.messages = [...messages];
    this.rebuildMessageUuids();
    this.rebuildAttachmentContext(this.sessionId, this.messages);
    this.turnCount = countCompletedTurns(this.messages);
    this.lastTranscriptParentUuid = findLastChainParticipantUuid(this.messages);
  }

  // ===========================================================================
  // 回卷
  // ===========================================================================
  // （日本語: 会話の巻き戻し（rewind）。指定メッセージ以降の会話を取り消して、その時点まで戻す機能）

  // 【補足】巻き戻しを実行せずに計画（何が残り、何が消えるか）だけを返す。
  // handlers/contextHandlers.ts から呼ばれ、実行前の確認に使われる。
  // トランスクリプト writer が無い（永続化されていない）セッションでは 'not-ready' エラー。
  async previewConversationRewind(
    targetUuid: string,
  ): Promise<ConversationRewindPlan> {
    const writer = this.runnerConfig.transcriptWriter;
    if (!writer) {
      throw new ConversationRewindError(
        'not-ready',
        'Conversation Rewind requires an active transcript writer.',
      );
    }
    return this.resolveConversationRewindPlan(targetUuid, writer);
  }

  // 【補足】巻き戻しを実行する。実処理は core の executeConversationRewind() に任せ、このクラスは adapter として
  // 状態の読み取り（readState）、準備確認（assertReady）、確定（commit）、失敗時の復元（restore）を提供する。
  // 手順:
  // 1. 実行前の履歴・ターン数・末尾 uuid を控える（restore 用のスナップショット）
  // 2. writer があればトランスクリプトの履歴ビューで計画を立てる（resolvePlan）
  // 3. 成功したら commit で残すメッセージだけに置き換える。途中で失敗したら restore で 1 の状態に戻す
  // guard はセッション側の同時実行チェック（リビジョン比較）で、実行中のターンと競合しないようにする【推測】。
  async rewindConversation(
    targetUuid: string,
    guard?: SessionRewindGuard,
  ): Promise<ConversationRewindPlan> {
    const writer = this.runnerConfig.transcriptWriter;

    const beforeMessages = [...this.messages];
    const beforeTurnCount = this.turnCount;
    const beforeLeaf = this.lastTranscriptParentUuid;

    return executeConversationRewind({
      targetUuid,
      writer,
      ...(writer
        ? {
            resolvePlan: (_state, resolvedTargetUuid) =>
              this.resolveConversationRewindPlan(resolvedTargetUuid, writer),
          }
        : {}),
      adapter: {
        readState: () => ({
          sessionId: this.sessionId,
          messages: [...this.messages],
          leafUuid: this.lastTranscriptParentUuid,
          guardRevision: guard?.getRevision() ?? 0,
        }),
        assertReady: () => guard?.assertReady(),
        commit: (plan) => {
          this.replaceMessages(plan.retainedMessages);
          this.lastTranscriptParentUuid = plan.retainedLeafUuid;
        },
        restore: () => {
          this.conversationRevision++;
          this.messages = [...beforeMessages];
          this.rebuildMessageUuids();
          this.turnCount = beforeTurnCount;
          this.lastTranscriptParentUuid = beforeLeaf;
        },
      },
    });
  }

  // 【補足】トランスクリプトから、現在の末尾メッセージにつながる親子チェーン（アクティブなブランチ）を読み出す。
  // writer が無い・読めない場合は空配列。
  private async readActiveChain(): Promise<readonly TranscriptMessage[]> {
    const writer = this.runnerConfig.transcriptWriter;
    const session =
      writer &&
      (await this.resolveHistoricalSession(
        writer,
        this.lastTranscriptParentUuid ?? undefined,
      ));
    return session?.chain ?? [];
  }

  /**
   * 有 transcript 就按**历史视图**规划回卷，没有就按内存里的历史规划。
   *
   * 两者的差别是分支：transcript 里可能有一条完整的旧链，而内存历史在 resume 之后只是
   * 其中一段。按历史视图规划才能选到正确的保留集。
   *
   * 日本語
   * トランスクリプトがあれば**履歴ビュー**で巻き戻しを計画し、なければメモリ上の履歴で計画する。
   * 両者の違いはブランチにある。トランスクリプトには完全な古いチェーンが残っている可能性があるが、
   * メモリ上の履歴は resume 後にはその一部分にすぎない。履歴ビューで計画しないと、正しい保持対象を選べない。
   */
  private async resolveConversationRewindPlan(
    targetUuid: string,
    writer: NonNullable<SessionQueryRunnerConfig['transcriptWriter']>,
  ): Promise<ConversationRewindPlan> {
    const historical = await this.resolveHistoricalSession(writer);
    return historical
      ? planHistoricalConversationRewind(historical.chain, targetUuid)
      : planConversationRewind(this.messages, targetUuid);
  }

  /** Read the active branch across compact boundaries through the writer snapshot. */
  // 書き込み側のスナップショットを使い、圧縮の境界をまたいで現在のブランチを読み取る。
  private async resolveHistoricalSession(
    writer: NonNullable<SessionQueryRunnerConfig['transcriptWriter']>,
    leafUuid?: string,
  ) {
    // 【補足】writer の型にはこの 2 メソッドが必須として宣言されていないため、`as` で型を絞って存在確認する
    // （ダックタイピング。Java なら instanceof でインターフェース実装を確かめるのに近い）。
    // どちらかが無い writer では履歴ビューを使えないので undefined を返し、呼び出し側はメモリ上の履歴にフォールバックする。
    // `.call(writer)` は this を writer に束縛して呼ぶため（メソッドを変数に取り出すと this が外れる JS の性質への対処）。
    const getSessionFilePath = (writer as { getSessionFilePath?: () => string })
      .getSessionFilePath;
    const readTranscriptSnapshot = (
      writer as { readTranscriptSnapshot?: () => Promise<Buffer> }
    ).readTranscriptSnapshot;
    if (
      typeof getSessionFilePath !== 'function' ||
      typeof readTranscriptSnapshot !== 'function'
    ) {
      return undefined;
    }

    const transcriptBytes = await readTranscriptSnapshot.call(writer);
    return new TranscriptRepository().resolveBuffer(
      getSessionFilePath.call(writer),
      transcriptBytes,
      {
        sessionId: this.sessionId,
        view: 'historical',
        ...(leafUuid ? { leafUuid } : {}),
      },
    );
  }

  // ===========================================================================
  // 运行时刷新
  // ===========================================================================
  // （日本語: 実行時のリフレッシュ。設定変更などに応じてキャッシュやシステムプロンプトを更新する）

  // 【補足】ツール一覧やシステムプロンプトが変わったらプロンプト組み立てキャッシュを捨て、
  // いずれかの変更があれば cache-safe スナップショット（プロンプトキャッシュを壊さないための前回リクエストの控え）を無効化する。
  refreshRuntimeContext({
    refreshTools,
    refreshSystemPrompt,
    resetModelRouting,
    invalidateRequestSnapshot,
  }: SessionRuntimeRefreshOptions): void {
    if (refreshTools || refreshSystemPrompt) {
      this.runnerConfig.promptAssembler?.clearCache();
    }
    if (
      refreshTools ||
      refreshSystemPrompt ||
      resetModelRouting ||
      invalidateRequestSnapshot
    ) {
      this.invalidateCacheSafeSnapshot();
    }
  }

  queueHookOutput(
    hookEventName: HookEventName,
    output: string,
    toolName?: string,
    options?: {
      sourceType?: PendingHookOutput['sourceType'];
      hookName?: string;
      hookCommand?: string;
    },
  ): void {
    if (!output.trim()) return;
    // sourceType 决定产出哪种 attachment：'stdout' → hook_success，
    // 'additionalContext' → hook_output。调用方应当显式给。
    // 日本語
    // sourceType でどの attachment を作るかが決まる: 'stdout' → hook_success、'additionalContext' → hook_output。
    // 呼び出し側が明示的に指定すべき。
    // 【補足】hook（ユーザー定義の外部コマンド）の出力を attachment キューに積み、次のモデル呼び出しで
    // 追加コンテキストとしてモデルに渡す。空白だけの出力は無視する。
    enqueueHookOutput(this.attachmentCtx, {
      hookEventName,
      output,
      ...(toolName && { toolName }),
      sourceType: options?.sourceType ?? 'additionalContext',
      ...(options?.hookName && { hookName: options.hookName }),
      ...(options?.hookCommand && { hookCommand: options.hookCommand }),
    });
  }

  // 【補足】システムプロンプトの「全置換（override）」と「末尾追加（append）」を更新する。
  // undefined と null を区別するのは TS/JS 特有（Java の null 1 種類と違う）。値が実際に変わったときだけスナップショットを無効化する。
  // `changed ||= x` は「changed が false のときだけ x を代入」する論理代入演算子。
  updateSystemPromptSources(update: {
    /** `undefined` 保持当前来源；`null` 清掉。 （undefined なら現状維持、null ならクリア） */
    readonly overrideSystemPrompt?: string | null;
    /** `undefined` 保持当前来源；`null` 清掉。 （undefined なら現状維持、null ならクリア） */
    readonly appendSystemPrompt?: string | null;
  }): void {
    let changed = false;
    if (update.overrideSystemPrompt !== undefined) {
      const nextOverride = update.overrideSystemPrompt ?? undefined;
      changed ||= this.systemPromptOverride !== nextOverride;
      this.systemPromptOverride = nextOverride;
    }
    if (update.appendSystemPrompt !== undefined) {
      const nextAppend = update.appendSystemPrompt ?? undefined;
      changed ||= this.runtimeAppendSystemPrompt !== nextAppend;
      this.runtimeAppendSystemPrompt = nextAppend;
    }
    if (changed) this.invalidateCacheSafeSnapshot();
  }

  // 【補足】メモリ（自動メモリ）プロンプトの持ち主を切り替える。'native' は Qwen Code 自身、'none' は無し、
  // 'sdk' は SDK 利用側が渡したプロンプトを使う（単一の prompt か、バンドル種別 full/lean ごとの promptsByBundle）。
  // shapeKey を毎回増やして「内容が変わった」ことを示し、memoryAuto セクションのキャッシュだけを捨てる。
  // Object.freeze で不変オブジェクトにしている（Java の不変クラスに近い）。
  updateSdkMemoryPrompt(
    state:
      | { readonly owner: 'native' | 'none' }
      | { readonly owner: 'sdk'; readonly prompt: string }
      | {
          readonly owner: 'sdk';
          readonly promptsByBundle: Readonly<Record<'full' | 'lean', string>>;
        },
  ): void {
    this.invalidateCacheSafeSnapshot();
    this.sdkMemoryPromptState =
      state.owner === 'sdk'
        ? 'prompt' in state
          ? Object.freeze({
              owner: 'sdk',
              prompt: state.prompt,
              shapeKey: ++this.sdkMemoryShapeKey,
            })
          : Object.freeze({
              owner: 'sdk',
              promptsByBundle: Object.freeze({
                full: state.promptsByBundle.full,
                lean: state.promptsByBundle.lean,
              }),
              shapeKey: ++this.sdkMemoryShapeKey,
            })
        : Object.freeze({ owner: state.owner });
    this.runnerConfig.promptAssembler?.clearCache(PROMPT_SECTION_ID.memoryAuto);
  }

  // 【補足】モデルへのリクエストに当てる差分（プロンプトの追加・置換など）を設定する。次の driveQuery() から反映される。
  setModelRequestPatches(patches: ModelPromptPatches | undefined): void {
    this.modelRequestPatches = patches;
  }

  /** SDK 在 initialize 里带这个开关时运行时改。 （SDK が initialize でこのスイッチを渡したときに実行時に変更される） */
  setIncludePartialMessages(value: boolean): void {
    this.includePartialMessages = value;
    runLogger.log('[session-runner] includePartialMessages updated', {
      sessionId: this.sessionId,
      value,
    });
  }

  /**
   * 把 turn 外补投的子 Agent 事件按同一套 wire 投影交给宿主。
   *
   * 只投影，不累计 result、不写 transcript：这些事件属于后台任务，不属于当前
   * turn 的预算与持久化范围。
   *
   * 日本語
   * ターン外で後から届いた子エージェント（サブエージェント）のイベントを、同じ wire 変換でホストへ渡す。
   * 変換するだけで、result の集計もトランスクリプトへの書き込みもしない。これらのイベントはバックグラウンドタスクのもので、
   * 現在のターンの予算や永続化の範囲には属さないため。
   * 【補足】threadSession.ts の pumpBackgroundSubagentEvents() から呼ばれる。`function*` は同期ジェネレーター。
   */
  *projectSubagentEvent(event: QueryEvent): Generator<SDKMessage> {
    yield* projectQueryEvent(event, this.projectionContext(), () => {});
  }

  // 【補足】セッション終了時の後始末。キャッシュ削除、実行中処理の中断、各種イベント購読の解除、
  // config に登録したアクセサーの解除、hook の破棄、クレジット永続化の破棄を行う。
  // 最後の `void promise` は「完了を待たずに投げっぱなしにする」ことを明示する書き方（dispose は同期メソッドのため）。
  dispose(): void {
    clearSystemContext(this.sessionId);
    this.runnerConfig.promptAssembler?.clearCache();
    this.abort();
    this.unsubSkillChange?.();
    this.unsubSkillChange = null;
    this.unsubPlanStateChange?.();
    this.unsubPlanStateChange = null;
    this.runnerConfig.config.registerForkContextAccessors(undefined);
    this.runnerConfig.config.registerSessionRuntimeBinding(undefined);
    this.runnerConfig.hookCoordinator.dispose();
    this.runnerConfig.config.getHookSystem?.()?.dispose();
    void this.disposeSessionCreditsPersistence?.();
    this.disposeSessionCreditsPersistence = undefined;
  }

  // ===========================================================================
  // 内部
  // ===========================================================================
  // （日本語: 内部ヘルパー）

  private projectionContext(): QueryProjectionContext {
    return {
      sessionId: this.sessionId,
      includePartialMessages: this.includePartialMessages,
    };
  }

  private buildLifecycleContext(
    promptId: string,
    requestSetId: string,
    model?: string,
  ): QueryLifecycleContext {
    return {
      sessionId: this.sessionId,
      promptId,
      requestSetId,
      model: model ?? this.runnerConfig.defaultModel,
      workspacePath: this.runnerConfig.config.getTargetDir(),
      isInteractive: false,
    };
  }

  /**
   * 解析当前会话的 plan 文件路径写进 attachmentCtx。
   *
   * 两处调用：人轮边界（submitMessage）覆盖常规情况；PlanStateChanged 监听覆盖
   * `enter_plan_mode` 造成的轮中途进入，让紧随其后的轮间注入就带上正确路径。
   *
   * 日本語
   * 現在のセッションの plan ファイルのパスを解決し、attachmentCtx に書き込む。
   * 呼び出し箇所は 2 つ: 人間のターンの境界（submitMessage）で通常のケースをカバーし、PlanStateChanged のリスナーで
   * `enter_plan_mode` ツールによるターン途中の plan モード突入をカバーする。これで直後のターン間注入に正しいパスが載る。
   */
  private syncPlanFilePath(): void {
    const externalCtx = this.runnerConfig.buildAttachmentExternalContext?.();
    if (
      externalCtx?.plansDir &&
      externalCtx.sessionId &&
      this.runnerConfig.config.planStateManager
    ) {
      this.attachmentCtx.currentPlanFilePath =
        this.runnerConfig.config.planStateManager.getPlanFilePath(
          externalCtx.plansDir,
          externalCtx.sessionId,
        );
    }
  }

  // 【補足】モデル名を受け取ってシステムプロンプトを組み立てる関数を作る（モデルごとにプロンプトが変わりうるため関数で渡す）。
  // 優先順位の判断材料（実行時の override/append、CLI 指定の append、カスタムプロンプト、メイン Agent 定義、
  // SDK メモリ状態）をまとめて createTurnPromptResolver に渡す。組み立て結果は lastPromptBuildResult に控える。
  private async createSystemPromptResolver(): Promise<
    (effectiveModel: string) => Promise<PromptBuildResult>
  > {
    return createTurnPromptResolver({
      agentLoopContext: this.runnerConfig.config,
      sessionId: this.sessionId,
      cwd: this.runnerConfig.config.getWorkingDir(),
      promptSurface: this.runnerConfig.promptSurface,
      assembler: this.runnerConfig.promptAssembler,
      overrideSystemPrompt: this.systemPromptOverride,
      customSystemPrompt: this.runnerConfig.customSystemPrompt,
      appendSystemPrompt: this.runtimeAppendSystemPrompt,
      cliAppendSystemPrompt: this.runnerConfig.appendSystemPrompt,
      mainThreadAgentDefinition: this.runnerConfig.mainThreadAgentDefinition,
      sdkMemoryState: this.sdkMemoryPromptState,
      onResult: (result) => {
        this.lastPromptBuildResult = result;
      },
    });
  }

  /**
   * 换掉 attachment 上下文并重新播种它的 delta 状态。
   *
   * 会话身份或历史被整体替换时（构造、resume、回卷）都要调，生成器才会对着模型真正
   * 会看到的那份历史做 diff。
   *
   * 日本語
   * attachment コンテキストを差し替え、その差分（delta）状態を初期化し直す。
   * セッションの識別子や履歴が丸ごと置き換わるとき（構築時、resume、rewind）は必ず呼ぶ。そうすることで
   * attachment 生成器は、モデルが実際に見る履歴を基準に差分を取れる。
   * 【補足】例: 「どのファイルを既に読ませたか」「どの skill 一覧を通知済みか」を履歴から復元しないと、
   * 同じ attachment を重複して送ったり、必要な通知を送り漏らしたりする。
   */
  private rebuildAttachmentContext(
    sessionId: string,
    messages: readonly Message[],
  ): AttachmentToolUseContext {
    const ctx = createAttachmentContext(
      // 用会话 cwd（cwdContext 在构造与 worktree 切换时维护），不能回落 daemon 进程
      // 目录：@ 文件解析与历史附件的相对路径基线都会落到错误根。
      // 日本語
      // セッションの cwd（cwdContext は構築時と worktree 切替時に更新される）を使う。デーモンプロセスの
      // ディレクトリにフォールバックしてはいけない。@ ファイル参照の解決や過去の添付の相対パスの基準が誤ったルートになる。
      this.cwdContext.cwd,
      sessionId,
      // 把 config 与权限模块穿进 attachment 上下文，生成器才能读会话状态与实时权限模式。
      // 日本語
      // config と権限モジュールを attachment コンテキストに渡し、生成器がセッション状態と現在の権限モードを読めるようにする。
      { config: this.runnerConfig.config },
    );
    restoreAttachmentTranscriptState(ctx, messages);
    seedStartupStaticMemoryFileReadState(
      ctx,
      this.runnerConfig.config.getMemoryContextManager?.(),
    );
    this.attachmentCtx = ctx;
    return ctx;
  }

  // 【補足】履歴へ追加するときは必ず uuid 索引（messageUuids、Set）も同時に更新する。
  // この索引は driveQuery() での重複計上防止や isAttachmentCommitted の判定に使われる。
  private appendMessage(message: Message): void {
    this.messages.push(message);
    this.messageUuids.add(message.uuid);
  }

  private trackMessageUuids(messages: Iterable<Message>): void {
    for (const message of messages) this.messageUuids.add(message.uuid);
  }

  private rebuildMessageUuids(): void {
    this.messageUuids.clear();
    this.trackMessageUuids(this.messages);
  }

  // 【補足】メッセージをトランスクリプト（.jsonl の会話ログファイル）に書き込み、writer が返す
  // 最後の uuid を次回の親 uuid として控える。これで親子チェーン（parentUuid のつながり）が途切れずに続く。
  private async recordTranscriptMessages(
    messages: readonly Message[],
    options: { immediate?: boolean } = {},
  ): Promise<void> {
    if (!this.runnerConfig.transcriptWriter || messages.length === 0) return;
    this.lastTranscriptParentUuid =
      await this.runnerConfig.transcriptWriter.recordMessages(
        messages,
        this.lastTranscriptParentUuid,
        options,
      );
  }

  // 【補足】assistant 応答のトークン使用量をセッション状態ストアに記録して即座に書き出す。
  // 失敗しても会話自体は止めず、警告ログだけ残す（使用量の永続化は付随機能のため）。
  private async recordAssistantUsage(usage: NonNullableUsage): Promise<void> {
    try {
      await recordSessionUsage(this.sessionStateStore, usage);
      await this.flushSessionUsageState();
    } catch (error) {
      runLogger.warn('[session-runner] failed to persist session usage', {
        error,
      });
    }
  }

  private async flushSessionUsageState(): Promise<void> {
    try {
      await flushSessionUsage(this.sessionStateStore);
    } catch (error) {
      runLogger.warn('[session-runner] failed to flush session usage', {
        error,
      });
    }
  }

  // 【補足】セッション単位の状態ストア（使用量などを保存）を開く。テスト等でファクトリーが注入されていればそれを使う。
  private openSessionStateStore(sessionId: string): SessionStateStore {
    const persist = this.runnerConfig.config.getSessionPersistence();
    if (this.runnerConfig.sessionStateStoreFactory) {
      return this.runnerConfig.sessionStateStoreFactory(sessionId, { persist });
    }
    return new SessionStateStore({
      projectRoot: this.runnerConfig.config.getSessionArtifactProjectRoot(),
      sessionId,
      persist,
    });
  }

  // 【補足】クレジット（課金・使用量の残高）を状態ストアに永続化する仕組みを結び付ける。
  // 戻り値の破棄関数を保持しておき、resume や dispose で旧セッションの結び付けを解除する。
  private async bindSessionCreditsStore(): Promise<void> {
    try {
      this.disposeSessionCreditsPersistence =
        await bindSessionCreditsPersistence(
          this.sessionId,
          this.sessionStateStore,
        );
    } catch (error) {
      runLogger.warn('[session-runner] failed to restore session credits', {
        error,
      });
    }
  }

  // 【補足】cache-safe スナップショット = 直近のモデル呼び出しで使ったシステムプロンプト・ツール定義・モデル等の控え。
  // 手動圧縮はこれを再利用して同じリクエスト接頭辞を送り、プロバイダーのプロンプトキャッシュ（prompt caching）を効かせる。
  // 履歴やプロンプトが変わったら古い控えは使えないので null に戻す。
  private invalidateCacheSafeSnapshot(): void {
    this.lastCacheSafeSnapshot = null;
  }

  /**
   * 手动压缩：跑压缩管线、恢复 attachment 并更新运行时状态，返回带 `newHistory`
   * 的结果供 wire 投影。缓存关键字段整组复用最近一次安全快照，压缩可随会话中止。
   *
   * 日本語
   * 手動圧縮（/compact）: 圧縮パイプラインを実行し、attachment を復元して実行時状態を更新し、wire 変換用に
   * `newHistory` を含む結果を返す。キャッシュに関わるフィールドは直近の cache-safe スナップショットを丸ごと再利用し、
   * 圧縮はセッションの中断（abort）に連動して中止できる。
   * 【補足】turn/sessionCompactCommand.ts から呼ばれる。runWithCwdContext でセッションの cwd を束縛してから本体を実行する。
   */
  async compressNow(options?: {
    force?: boolean;
    model?: string;
    customInstructions?: string;
    /** 本次手动压缩请求要透传的不透明 SDK 上下文。 （今回の手動圧縮リクエストにそのまま渡す、中身を解釈しない SDK コンテキスト） */
    customContext?: Readonly<Record<string, string>>;
  }): Promise<{
    newHistory: readonly Message[] | null;
    info: ChatCompressionInfo;
  }> {
    return runWithCwdContext(this.cwdContext, () =>
      this.compressNowImpl(options),
    );
  }

  // 【補足】手動圧縮の本体。手順:
  // 1. 圧縮パイプラインが無ければ何もしない（NOOP）
  // 2. 圧縮前の履歴を複製し、再利用できる cache-safe スナップショットがあるか判定する
  //    （別モデルが明示指定された場合はモデルが違うので再利用しない）
  // 3. 再利用できなければ、起動時メモリ接頭辞・システムプロンプト・ツール定義を作り直す。
  //    モデル指定があれば推論強度・世代設定・コンテキストウィンドウもそのモデル用に取り直す
  // 4. 専用の AbortController を作って compressionAbortControllers に登録する（abort() で一括中断できるように）
  // 5. pipeline.compress() で要約された新しい履歴を得て、applyPostCompact() で attachment 復元・履歴置換・永続化を行う
  // `Parameters<...>[0]` / `ReturnType<...>` は既存メソッドの引数型・戻り値型を再利用するユーティリティ型。
  private async compressNowImpl(
    options: Parameters<SessionQueryRunner['compressNow']>[0],
  ): ReturnType<SessionQueryRunner['compressNow']> {
    const pipeline = this.runnerConfig.compressionPipeline;
    if (!pipeline) {
      return {
        newHistory: null,
        info: {
          originalTokenCount: 0,
          newTokenCount: 0,
          compressionStatus: CompressionStatus.NOOP,
        },
      };
    }

    const promptId = `compress-${randomUUID()}`;
    const priorHistory: readonly Message[] = [...this.messages];
    const snapshot = this.lastCacheSafeSnapshot;
    const currentConfiguredModel =
      this.runnerConfig.config.getModel?.() ??
      this.runnerConfig.defaultModel ??
      'unknown';
    // 缓存关键请求字段以一个整体复用；显式换模型时在下面整组重建，绝不新旧混用。
    // 日本語
    // キャッシュに関わるリクエストのフィールドは 1 つのまとまりとして再利用する。明示的にモデルを変えた場合は
    // 下でまとめて作り直し、新旧の値を決して混ぜない（混ぜるとキャッシュが効かないうえ不整合なリクエストになる）。
    const reusableSnapshot =
      snapshot !== null &&
      (options?.model === undefined || options.model === snapshot.model)
        ? snapshot
        : null;
    const compactModel =
      options?.model ?? reusableSnapshot?.model ?? currentConfiguredModel;
    let requestPrefixMessages = reusableSnapshot?.requestPrefixMessages ?? [];
    let compactSystemPrompt = reusableSnapshot?.systemPrompt;
    let compactTools: readonly ModelStreamTool[] | undefined =
      reusableSnapshot?.toolSchemas;
    let compactReasoningEffort = reusableSnapshot?.reasoningEffort;
    let compactGeneration = reusableSnapshot?.generation;
    let compactContextWindow = reusableSnapshot?.contextWindow;

    if (!reusableSnapshot) {
      requestPrefixMessages = buildStartupMemoryPrefix(
        createStartupMemoryContext(this.runnerConfig.config),
      );
      const resolveSystemPrompt = await this.createSystemPromptResolver();
      compactSystemPrompt = (await resolveSystemPrompt(compactModel)).blocks;
      const compactSchemaRegistry =
        this.runnerConfig.toolRegistryFactory.create();
      compactTools = compactSchemaRegistry.getSchema(compactModel);
      if (options?.model !== undefined) {
        const listed = await this.runnerConfig.config
          .getModelProviderManager()
          .getModel(compactModel);
        compactReasoningEffort = getPreferredReasoningEffort(
          this.runnerConfig.config,
          listed,
        );
        compactGeneration = getPreferredGeneration(
          this.runnerConfig.config,
          listed,
        );
        compactContextWindow =
          this.runnerConfig.config.getEffectiveContextWindow?.(
            listed,
            compactModel,
          );
      }
    }

    // 【補足】compactParent: 圧縮リクエストの「親」となるモデル設定。スナップショット再利用時はその解決結果を引き継ぎ、
    // 明示的なモデル指定時はそのモデルの設定から作る。どちらでもなければ undefined（現在の設定を使う）。
    const compactParent: Parameters<
      typeof createCompactRequestResolver
    >[0]['parent'] = reusableSnapshot
      ? {
          modelResolution: reusableSnapshot.modelResolution,
          model: compactModel,
          source: options?.model !== undefined ? 'explicit' : 'current',
          reasoningEffort: compactReasoningEffort,
          generation: compactGeneration,
          contextWindow: compactContextWindow,
        }
      : options?.model !== undefined
        ? {
            model: compactModel,
            source: 'explicit',
            config: modelConfigFromGeneration(
              compactGeneration,
              compactReasoningEffort,
              compactContextWindow,
            ),
          }
        : undefined;
    const compactController = new AbortController();
    this.compressionAbortControllers.add(compactController);
    const compactSignal = compactController.signal;
    try {
      const resolveCompactRequest = createCompactRequestResolver({
        config: this.runnerConfig.config,
        parent: compactParent,
        signal: compactSignal,
        sessionId: this.sessionId,
        turnIndex: this.turnCount,
        cumulativeUsage: this.cumulativeUsage,
        logLabel: '[session-runner] manual compact resolve',
      });
      const preparedRequest = reusableSnapshot
        ? undefined
        : await resolveCompactRequest.prepareParent();
      // fork 出的压缩 agent 经 AsyncLocalStorage 继承会话 UUID，与 submitMessage 一致。
      // 日本語
      // fork された圧縮用エージェントが AsyncLocalStorage 経由でセッション UUID を引き継げるようにする（submitMessage と同じ）。
      sessionIdContext.enterWith(this.sessionId);
      const result = await pipeline.compress(priorHistory as Message[], {
        promptId,
        force: options?.force ?? true,
        rootSessionId: this.sessionId,
        trigger: 'manual',
        modelResolution:
          preparedRequest?.modelResolution ?? reusableSnapshot!.modelResolution,
        resolveCompactSelection: async () => {
          const request = await resolveCompactRequest();
          return {
            selection: request.modelResolution,
            policyLabels: request.policyLabels,
            source: request.source,
          };
        },
        config: this.runnerConfig.config,
        requestPrefixMessages,
        customInstructions: options?.customInstructions,
        projectionOptions: buildModelProjectionOptions(
          this.runnerConfig.config,
          reusableSnapshot?.model ?? currentConfiguredModel,
          reusableSnapshot?.modelResolution,
        ),
        sessionStateStore: this.sessionStateStore,
        systemPrompt: compactSystemPrompt,
        tools: compactTools,
        ...(options?.customContext !== undefined
          ? { customContext: options.customContext }
          : {}),
        abortSignal: compactSignal,
      });

      let finalHistory: readonly Message[] | null = result.newHistory ?? null;
      if (finalHistory) {
        finalHistory = await this.applyPostCompact(priorHistory, finalHistory);
      }

      return {
        newHistory: finalHistory,
        info: result.info ?? {
          originalTokenCount: 0,
          newTokenCount: 0,
          compressionStatus: CompressionStatus.NOOP,
        },
      };
    } finally {
      this.compressionAbortControllers.delete(compactController);
    }
  }

  /**
   * 构造压缩后的恢复 attachment、追加进历史并经 transcript writer 落盘，返回 agent loop
   * 应当作为下一轮基线的扩展历史。
   *
   * 日本語
   * 圧縮後の復元用 attachment を作って履歴に追加し、transcript writer でディスクに書き込み、
   * エージェントループが次のターンの基準にすべき拡張済み履歴を返す。
   * 【補足】圧縮で要約に置き換わると、読んだファイルや plan などの文脈が失われる。それを attachment として
   * 補い直すのが目的。手動圧縮（compressNowImpl）のほか、ターン中の自動圧縮時に submitMessage() が driveQuery() に渡す onCompressionCompleted 経由でも呼ばれる。
   * 履歴の置換・追加・親 uuid の更新はコールバックで core の applyPostCompact() に委ねている。
   */
  async applyPostCompact(
    priorHistory: readonly Message[],
    newHistory: readonly Message[],
  ): Promise<readonly Message[]> {
    return runWithCwdContext(this.cwdContext, async () => {
      this.invalidateCacheSafeSnapshot();
      return applyPostCompact(priorHistory, newHistory, {
        replaceMessages: (msgs) => {
          this.messages = msgs;
          this.rebuildMessageUuids();
        },
        pushAttachments: (msgs) => {
          for (const m of msgs) this.appendMessage(m);
        },
        transcriptParentUuid: () => this.lastTranscriptParentUuid,
        setTranscriptParentUuid: (uuid) => {
          this.lastTranscriptParentUuid = uuid;
        },
        transcriptWriter: this.runnerConfig.transcriptWriter,
        attachmentCtx: this.attachmentCtx,
        externalContext: this.runnerConfig.buildAttachmentExternalContext?.(),
        config: this.runnerConfig.config,
      });
    });
  }
}
