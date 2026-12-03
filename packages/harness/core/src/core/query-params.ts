/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エージェントループの入口 query()（core/agent-loop.ts）に渡す
// 引数オブジェクト QueryParams の型定義だけを置くファイル。
// 1 回の query() 呼び出し＝「ユーザー入力 1 件を受けて、モデル要求 → ツール実行 → 再要求…を
// 終了条件まで繰り返す」処理単位で、その挙動（モデル選択、履歴、ツール、フック、圧縮、
// 中断、計測コールバックなど）をすべてこの 1 つの型で指定する。
// 主な利用箇所: core/agent-loop.ts の query()、core/forkedAgent.ts（fork/サブエージェント起動）、
// event-bus/query/query-stream.ts の createQueryStream()（実処理）、event-bus/state.ts。
// 【補足】ほぼ全フィールドが optional（`?:`）なのは、メインエージェント・サブエージェント・
// fork・ユーティリティ呼び出し（タイトル生成等）で必要な項目が大きく異なるため。
// Java でいえば巨大な Builder の設定値をそのままインターフェースにしたイメージ。
import type {
  ModelStreamMessage,
  ModelStreamUserContent,
  ModelToolChoice,
} from '../provider/modelStreamRequest.js';
import type { ModelSelection } from '../provider/model/modelSelection.js';
import type {
  ModelPurpose,
  RequestModelOverride,
} from '../provider/model/modelSelectContext.js';
import type { ModelPolicyLabels } from './model-policy.js';
import type { FileStateCache } from '../utils/fileStateCache.js';
import type { SessionStateStore } from '../services/session-state-store.js';
import type { SystemPrompt } from '../prompts/types.js';
import type { TurnPromptResolver } from '../prompts/turn-prompt-resolver.js';
import type { ModelPromptPatches } from '../qoder/infer/model-prompt-patches.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import type { CompressionPipeline } from '../compression-v2/pipeline.js';
import type { HookCoordinatorAdapter } from './hook-coordinator-types.js';
import type { AttachmentToolUseContext } from '../attachments/types.js';
import type { SessionContextInput } from '../attachments/models/session-context-attachment.js';
import type { ToolExecutor } from '../tool-executor/index.js';
import type { Message } from '../protocol/transcript/message.js';
import type { CacheSafeQuerySnapshot } from './cache-safe-query-snapshot.js';
import type { QueryBusinessContext } from './query-business-context.js';
import type { TaskTrigger } from './task-trigger.js';
import type { TurnHookModuleFactory } from './turn-hooks.js';

import type { BusinessInfo } from '../qoder/business-info.js';
import type {
  ModelRequestCompletedSnapshot,
  ModelRequestFinishedSnapshot,
  ModelRequestObserver,
} from '../model-request/types.js';
import type { QueryEventRuntime } from '../event-bus/runtime.js';

/** Default maximum number of tool-loop turns before forced termination. （ツールループのターン数上限の既定値。これを超えると強制終了する） */
export const DEFAULT_MAX_TURNS = 1000;

// 【補足】`import('../config/config.js').Config` のような型位置の import() は「型だけを参照する」
// TypeScript 構文で、実行時には何も読み込まない（循環 import を避けるためによく使われる）。
export interface QueryParams {
  /** 本次 query 的模型与配置要求；最终选择由 selector 决定，不修改会话默认值。 （このクエリで要求するモデルと設定。最終的な選択は selector が決め、セッションの既定値は変更しない） */
  querySelection?: RequestModelOverride;
  /** 父请求的选择；由 selector 按业务场景决定继承或原样复用。 （親リクエストのモデル選択。業務シナリオに応じて selector が継承するか、そのまま再利用するかを決める） */
  parentSelection?: ModelSelection;
  /**
   * 仅压缩摘要复用提前完成的选择；必须配合 modelPurpose: compact。
   * 归因由 policyLabels 独立传入。
   *
   * 日本語
   * 会話圧縮（compact）の要約生成でのみ、事前に確定したモデル選択を再利用するためのもの。
   * 必ず modelPurpose: 'compact' と組み合わせる（agent-loop.ts の query() で違反時は例外）。
   * 帰属情報（attribution）は policyLabels で別途渡す。
   */
  compactSelection?: ModelSelection;
  /** 外部装配的会话级工厂，每次 query 执行时创建独立 hook 模块。 （外部で組み立てたセッション単位のファクトリー。query 実行ごとに独立したフックモジュールを生成する） */
  turnHookFactories?: readonly TurnHookModuleFactory[];
  /** User prompt text or content blocks (may include inline images) （ユーザープロンプトのテキスト、またはコンテンツブロック配列。インライン画像を含むこともある） */
  prompt: ModelStreamUserContent;
  /** Root session identity supplied by the host, including for subagents. （ホストが渡すルートセッション ID。サブエージェントでも親と同じルートの ID を使う） */
  sessionId: string;
  /** Runtime-only source session attached to this query's main model requests. （このクエリのメインモデル要求に付ける、実行時専用の発生元セッション ID） */
  sourceSessionId?: string;
  /** Opaque SDK context scoped to this query and all of its model rounds. （SDK 利用者が渡す不透明なコンテキスト。このクエリとその全モデル要求ラウンドに有効） */
  customContext?: Record<string, string>;
  /** Abort signal for cancellation （キャンセル用の中断シグナル（AbortSignal）。Java の Future.cancel / 割り込みフラグに近い） */
  signal?: AbortSignal;
  /** Fixed system prompt for subagents, forks, and utility callers. （サブエージェント・fork・ユーティリティ用の固定システムプロンプト） */
  systemPrompt?: SystemPrompt;
  /** Main-agent prompt resolver, invoked only after model routing completes. （メインエージェント用のプロンプト解決関数。モデルのルーティング確定後にだけ呼ばれる） */
  resolveSystemPrompt?: TurnPromptResolver;
  /** Server-routed prompt patches. Applied only to main Agent requests. （サーバー側でルーティングされたプロンプトのパッチ。メインエージェントの要求にだけ適用） */
  modelRequestPatches?: ModelPromptPatches;
  /** SDK-supplied headers for this input's first main-model request and its retries; never inherited by subagents. （SDK が指定する HTTP ヘッダー。この入力に対する最初のメインモデル要求とそのリトライにだけ付き、サブエージェントには引き継がない） */
  extraHeaders?: Record<string, string>;
  /**
   * Unified runtime message array.
   *
   * Prior conversation history for this invocation.
   *
   * query() reads this array as the starting runtime state but does not mutate
   * it. Durable user / assistant / tool_result messages are yielded directly so
   * the caller can decide how to store them.
   *
   * 日本語
   * 実行時のメッセージ配列（統一形式）。この呼び出しより前の会話履歴。
   * query() はこの配列を開始時の状態として読むだけで、書き換えない（イミュータブル扱い）。
   * 永続化すべき user / assistant / tool_result メッセージはジェネレーターから yield されるので、
   * 保存方法は呼び出し側が決める。
   */
  messages?: Message[];
  /** Attachments generated for this input and projected after its user message. （この入力のために生成された添付（attachment）。ユーザーメッセージの直後に配置される） */
  initialInputAttachments?: ReadonlyArray<
    Extract<Message, { type: 'attachment' }>
  >;
  /** Whether the host accepted this attachment into its runtime history.
   * Used when a consumer throws after accepting a message but before resuming
   * the generator (for example, a transcript write failure).
   *
   * 日本語
   * ホストがこの添付を実行時履歴に受け入れ済みかどうかを返す。
   * 利用側がメッセージを受け取った後、ジェネレーターを再開する前に例外を投げた場合
   * （例: トランスクリプト書き込み失敗）の整合性判断に使う。
   */
  isAttachmentCommitted?: (
    message: Extract<Message, { type: 'attachment' }>,
  ) => boolean;
  /**
   * Continue from existing history without injecting a fresh user message.
   *
   * Used when the caller has already reconstructed a durable user/assistant
   * turn locally and wants to continue the loop from that state.
   *
   * 日本語
   * 新しいユーザーメッセージを注入せずに、既存の履歴から処理を続ける。
   * 呼び出し側がローカルで user/assistant のターンを既に再構成済みで、その状態からループを
   * 続けたい場合（再開・継続）に使う。
   */
  skipInitialUserMessage?: boolean;
  /**
   * Skip the before-agent hook (HookCoordinator.fireBefore) for
   * continuation flows that are resuming an in-flight turn rather than
   * handling a brand-new prompt. This is the BeforeAgent hook, NOT the
   * PreToolUse tool-level hook.
   *
   * 日本語
   * 新規プロンプトではなく、進行中のターンを再開する継続フローで before-agent フック
   * （HookCoordinator.fireBefore）をスキップする。これはエージェント単位の BeforeAgent フックであり、
   * ツール単位の PreToolUse フックではない点に注意。
   */
  skipBeforeHook?: boolean;
  /** Prompt ID for tracing （トレース用のプロンプト ID） */
  promptId: string;
  /** Root request-set ID allocated by the query entry layer. （query の入口層が割り当てたルートのリクエストセット ID） */
  preallocatedRequestSetId?: string;
  /** Monotonic performance.now() at user-message submission; absent for continuations. （ユーザーメッセージ送信時点の performance.now() 単調増加時刻。継続時は無し。待ち時間計測用） */
  userMessageSubmittedAtMs?: number;
  requestPreparationTiming?: import('../model-request/preparation-timing.js').RequestPreparationTiming;
  /** SDK metadata, passed intact to the first request. （SDK のメタデータ。最初の要求にそのまま渡す） */
  extra?: Record<string, unknown>;
  /**
   * Receives minimal business attribution once the main Agent lifecycle exists.
   * Must stay synchronous and non-throwing; the loop catches consumer failures.
   *
   * 日本語
   * メインエージェントのライフサイクルが生成されたら、最小限の業務帰属情報を受け取るコールバック。
   * 同期的で例外を投げないこと。利用側の失敗はループ側で catch する。
   */
  onBusinessContextReady?: (context: QueryBusinessContext) => void;
  /** Source identifier for request routing and diagnostics. （要求ルーティングと診断用の発生元識別子） */
  querySource?: string;
  /** 业务用途；SDK 分类由选模适配层转换。 （業務用途。SDK 側の分類へは選モデル（モデル選択）アダプター層で変換する） */
  modelPurpose?: ModelPurpose;
  /** Explicit business source of this Task; never inferred from message plumbing. （この Task の明示的な業務上の発生源。メッセージの流れから推測はしない） */
  taskTrigger?: TaskTrigger;
  /** Receives successful model-request stats before query-level aggregation. （成功したモデル要求の統計を、クエリ単位の集計前に受け取る） */
  onModelRequestCompleted?: (completion: ModelRequestCompletedSnapshot) => void;
  /** Receives success/failure and retry metadata for every logical model request. （各論理モデル要求の成功/失敗とリトライ情報を受け取る） */
  onModelRequestFinished?: (result: ModelRequestFinishedSnapshot) => void;
  /** Passive observation of request attempts and recovery waits. （要求の試行やリカバリ待機を受動的に観測するためのオブザーバー） */
  onModelRequestObservation?: ModelRequestObserver;
  /** Current permission mode stamped onto runtime user messages. （実行時ユーザーメッセージに刻印する現在の権限モード） */
  permissionMode?: string;
  /** Optional metadata for the durable user message created for this prompt. （このプロンプトから作られる永続ユーザーメッセージ用の任意メタデータ） */
  userMessage?: {
    uuid?: string;
    timestamp?: string;
    requestSetId?: string;
    /** The prompt is a task a parent agent delegated, not the user's words. （このプロンプトはユーザー自身の発言ではなく、親エージェントが委任したタスクである） */
    isDelegatedTask?: boolean;
  };
  /** Marks a synthetic prompt injected by the system (e.g. a slash command), not real user input. （システムが注入した合成プロンプト（例: スラッシュコマンド）であり、実ユーザー入力ではないことを示す） */
  isMeta?: boolean;

  /** When true, the initial state starts with stopHookActive=true (asyncRewake rewake turn). （true なら初期状態を stopHookActive=true で開始する。asyncRewake による再起動ターン用） */
  stopHookActive?: boolean;

  // -- Tool execution --
  // （ツール実行関連）

  /**
   * Agent-level schema surface for this query. Callers that can execute tools
   * must pass it; there is no implicit fallback to the session registry.
   *
   * 日本語
   * このクエリでモデルに見せるツールスキーマ群（エージェント単位）。ツールを実行できる呼び出し側は
   * 必ず渡すこと。セッションのレジストリへ暗黙にフォールバックすることはない。
   */
  toolRegistry?: ToolRegistry;
  /** Session-level tool executor owned by the caller; no implicit fallback. （呼び出し側が所有するセッション単位のツール実行器。暗黙のフォールバックは無い） */
  toolExecutor?: ToolExecutor;
  /** Schema-only fork: advertise tools but reject execution. （スキーマのみの fork 用: ツールをモデルに提示はするが、実行要求は拒否する） */
  executionDisabled?: boolean;
  /** Agent whose registry, snapshots and callbacks tool execution uses. （ツール実行時にレジストリ・スナップショット・コールバックを使う対象のエージェント） */
  agentContext?: AgentLoopContext;

  /**
   * Maximum number of tool-loop turns before forced termination.
   * Each turn = one model request + tool execution cycle.
   * undefined = no turn limit (used by subagents).
   * Top-level callers should explicitly pass {@link DEFAULT_MAX_TURNS}.
   *
   * 日本語
   * ツールループのターン数上限。これを超えると強制終了する。
   * 1 ターン = モデル要求 1 回 + ツール実行 1 サイクル。
   * undefined = 上限なし（サブエージェントで使用）。
   * トップレベルの呼び出し側は {@link DEFAULT_MAX_TURNS} を明示的に渡すべき。
   */
  maxTurns?: number;
  /** Optional host task deadline (epoch ms), bounding interruption cleanup. （ホストのタスク期限（エポックミリ秒）。中断時のツール後片付けにかける時間の上限になる） */
  toolSettlementDeadlineMs?: number;

  /**
   * Query-scoped tool allowlist (e.g. from slash/plugin command
   * `allowed-tools` frontmatter). Seeds
   * `ToolUseContext.skillPermissionOverlay.allowedToolPatterns` for the
   * current query only.
   *
   * 日本語
   * クエリ単位のツール許可リスト（例: スラッシュ/プラグインコマンドのフロントマター
   * `allowed-tools`）。現在のクエリに限り
   * `ToolUseContext.skillPermissionOverlay.allowedToolPatterns` の初期値になる。
   */
  allowedTools?: string[];

  /**
   * Tool choice constraint forwarded to the provider.
   *
   * Controls whether the model is allowed to emit tool_use blocks:
   * - `'none'`  — model MUST NOT emit tool_use blocks (used by /btw side questions)
   * - `'auto'`  — model decides (default when omitted)
   * - `{ type: 'function', function: { name: string } }` — force a specific tool
   *
   * When set to `'none'`, tool schemas are still sent in the request for prompt
   * cache alignment, but the model is structurally prevented from calling any tools.
   *
   * 日本語
   * プロバイダーに渡すツール選択の制約。モデルが tool_use ブロックを出してよいかを制御する:
   * - `'none'` — tool_use を出してはいけない（/btw のサイド質問で使用）
   * - `'auto'` — モデルに任せる（省略時の既定）
   * - `{ type: 'function', function: { name: string } }` — 特定ツールの呼び出しを強制
   *
   * `'none'` でもツールスキーマ自体は要求に含める。プロンプトキャッシュ（prompt cache）の
   * 先頭一致を保つためで、モデルは構造的にツールを呼べないだけになる。
   */
  toolChoice?: ModelToolChoice;

  /**
   * Session-scoped exact repeated-tool-call allowlist.
   * This set persists across prompts when the user chooses
   * "always continue this exact call"; repetition counts remain query-local.
   *
   * 日本語
   * セッション単位の「完全一致で繰り返しツール呼び出しを許可する」キー集合。
   * ユーザーが「この全く同じ呼び出しは常に続行」を選ぶと、プロンプトをまたいで保持される。
   * 繰り返し回数のカウント自体はクエリ内ローカル。
   */
  repeatedToolCallAllowedKeys?: Set<string>;

  /**
   * Pre-projected API messages used as conversation history prefix.
   *
   * When provided, these replace the `normalizeMessagesForAPI(messages)` projection
   * — 消息已经是标准 ModelStreamMessage，无需旧格式中间投影。
   *
   * Used by `runForkedAgent()` where the fork history is already in API
   * 格式，无需重复进行运行时历史投影。
   *
   * 日本語
   * 会話履歴の先頭部分として使う、投影（projection）済みの API メッセージ。
   * 指定時は `normalizeMessagesForAPI(messages)` による投影の代わりに使われる。
   * メッセージは既に標準の ModelStreamMessage 形式なので、旧形式からの中間投影は不要。
   * `runForkedAgent()` で使われる。fork の履歴は既に API 形式なので、実行時履歴の投影を
   * 繰り返す必要がない。
   */
  preProjectedMessages?: readonly ModelStreamMessage[];

  /**
   * Attachment context for request preparation and inter-turn injection.
   *
   * When provided, query() calls getAttachmentMessages(null, attachmentCtx, ...)
   * after each tool-execution round to inject context that changed during the
   * turn (changed files, hook outputs, post-compact restore, etc.).
   * Environment announcements are also checked before every request and after
   * compaction so direct subagent/resume entries cannot miss their baseline.
   *
   * The context is also used by the orchestration layer (local TUI session
   * owner / QueryEngine) to append first-turn AttachmentMessage entries
   * directly to messages[] before calling query(). normalizeMessagesForAPI() expands
   * those entries into provider-ready user messages via the attachment case in
   * filterAndConvert().
   *
   * 日本語
   * 要求準備とターン間の差し込みに使う添付コンテキスト。
   * 指定時、query() は各ツール実行ラウンドの後に getAttachmentMessages(null, attachmentCtx, ...) を
   * 呼び、ターン中に変化したコンテキスト（変更されたファイル、フック出力、圧縮後の復元など）を注入する。
   * 環境に関する告知も各要求の前と圧縮後に確認されるので、サブエージェント直接起動や再開時でも
   * 基準情報が欠けない。
   * オーケストレーション層（ローカル TUI のセッション所有者 / QueryEngine）も、query() 呼び出し前に
   * 初回ターンの AttachmentMessage を messages[] へ直接追加するためにこれを使う。
   * normalizeMessagesForAPI() は filterAndConvert() の attachment 分岐でそれらを
   * プロバイダー向けのユーザーメッセージへ展開する。
   */
  attachmentCtx?: AttachmentToolUseContext;

  /** Skip new Git collection; an inherited session_context remains authoritative. （新たな Git 情報収集をスキップする。継承された session_context があればそれを正とする） */
  omitGitStatus?: boolean;
  /** Resolve current non-Git context after compaction, before each model request. （圧縮後、各モデル要求の前に、Git 以外の現在のセッションコンテキストを解決する関数） */
  resolveSessionContext?: () =>
    | SessionContextInput
    | Promise<SessionContextInput>;
  fileReadState?: FileStateCache;
  /**
   * Concrete registry whose Agent tool is visible in this query. Fresh
   * subagents pass their isolated registry so inter-turn listings do not fall
   * back to the root session's tool surface.
   *
   * 日本語
   * このクエリで Agent ツールが見える具体的なレジストリ。新規サブエージェントは自分専用の
   * レジストリを渡し、ターン間のツール一覧がルートセッションのツール群に戻ってしまわないようにする。
   */
  attachmentToolRegistry?: ToolRegistry;

  // -- Optional collaborators --
  // All three are optional. When omitted, the caller (e.g. QueryEngine)
  // is responsible for running these steps before calling query().
  // （任意の協調オブジェクト群。以下の hookCoordinator / compressionPipeline などは
  // すべて省略可能。省略時は呼び出し側（例: QueryEngine）が
  // query() を呼ぶ前にそれらの処理を自分で実行する責任を持つ）

  /**
   * Hook coordinator for before/after agent lifecycle hooks.
   * When provided, query() fires before-hook before the first turn
   * and after-hook after the loop completes.
   *
   * 日本語
   * エージェントのライフサイクル前後（before/after）フックのコーディネーター。
   * 指定時、query() は最初のターンの前に before フックを、ループ完了後に after フックを発火する。
   */
  hookCoordinator?: HookCoordinatorAdapter;

  /** Correlation for a real Workflow agent attempt. （実際の Workflow エージェント試行であることを示す相関フラグ） */
  isWorkflowAgent?: boolean;

  /** Prompt slash-command invocation that dispatched this task. （このタスクをディスパッチしたプロンプト型スラッシュコマンドの呼び出し ID） */
  commandInvocationId?: string;

  /**
   * Context compression pipeline.
   * When provided, query() runs the multi-stage compression pipeline
   * (tool-result-budget → auto-compact) before the
   * first model request.
   *
   * 日本語
   * コンテキスト圧縮パイプライン。指定時、query() は最初のモデル要求の前に多段階の圧縮
   * （ツール結果の予算制限 → 自動要約圧縮（auto-compact））を実行する。
   * 【補足】会話が長くなりコンテキストウィンドウ（モデルが一度に読めるトークン数）を超えそうな
   * ときに履歴を縮める仕組み。無いと要求がトークン上限エラーで失敗する。
   */
  compressionPipeline?: CompressionPipeline;

  /** Private response usage for resumed/redacted transcripts. （再開/秘匿化されたトランスクリプト向けの非公開の応答使用量（usage）情報） */
  sessionStateStore?: SessionStateStore;

  /**
   * Post-compact hook — fired after compressionPipeline produces a newHistory.
   *
   * Receives `(priorHistory, newHistory)` — the history before compression
   * (pre-boundary) and after (summary + optional pending tool_use tail).
   * Must return the final history to use for the current turn, which may
   * extend `newHistory` with post-compact recovery attachments (file
   * restoration, plan, invoked skills, delta re-announcements). Returning
   * the input unchanged disables post-compact recovery.
   *
   * Mirrors the `compactConversation()` post-summary attachment append.
   *
   * 日本語
   * 圧縮後フック。compressionPipeline が newHistory を生成した後に呼ばれる。
   * `(priorHistory, newHistory)` を受け取る。圧縮前（境界より前）の履歴と、圧縮後
   * （要約 + 任意で保留中の tool_use 末尾）の履歴。
   * 現在のターンで使う最終履歴を返す必要がある。newHistory に圧縮後の復元用添付
   * （ファイル復元、計画、呼び出し済みスキル、差分の再告知）を足してもよい。
   * 入力をそのまま返すと圧縮後リカバリは無効になる。
   * `compactConversation()` の要約後に添付を追加する処理と同じ役割。
   */
  onCompressionCompleted?: (
    priorHistory: readonly Message[],
    newHistory: readonly Message[],
  ) => Promise<readonly Message[]>;

  /**
   * Receives the request snapshot before streaming tools can run, then the
   * completed snapshot with assistant messages and usage after sampling.
   *
   * 日本語
   * ストリーミング中のツールが動き出す前に要求スナップショットを受け取り、サンプリング完了後に
   * アシスタントメッセージと使用量を含む完成版スナップショットを受け取る。
   * 【補足】fork 等がキャッシュに乗る同一プレフィックスを再利用するための情報源。
   */
  onCacheSafeSnapshot?: (snapshot: CacheSafeQuerySnapshot) => void;

  /** Session Config providing the ModelProviderManager and request services. （ModelProviderManager と要求関連サービスを提供するセッション設定） */
  config?: import('../config/config.js').Config;

  /** 已解析的请求归因，独立于父选择沿用到推理。 （解決済みの要求帰属情報。親の選択とは独立に推論まで引き継がれる） */
  policyLabels?: ModelPolicyLabels;

  /** Whether this query is being executed by a subagent. （このクエリをサブエージェントが実行しているかどうか） */
  isSubagent?: boolean;

  /** Main business allocated before title generation and input hooks. （タイトル生成と入力フックの前に割り当てられたメインの業務情報） */
  businessInfo?: Readonly<BusinessInfo>;

  /**
   * Subagent identifier for queue scoping. When `isSubagent` is true,
   * the agent-loop's mid-turn drain only consumes task-notifications
   * whose `targetAgentId === agentId`, enforcing main-thread vs subagent
   * queue isolation.
   *
   * 日本語
   * キュー分離用のサブエージェント ID。`isSubagent` が true のとき、エージェントループの
   * ターン途中のキュー取り出しは `targetAgentId === agentId` の task-notification だけを消費する。
   * これでメインスレッドとサブエージェントのキューを分離する。
   */
  agentId?: string;

  /** Stable subagent type forwarded to request-scoped model policy callbacks. （要求単位のモデルポリシーコールバックへ渡す、安定したサブエージェント種別） */
  agentType?: string;

  /**
   * Mark the penultimate message for prompt caching instead of the final
   * message. Forked/fire-and-forget requests use this to reuse the parent's
   * cached prefix without writing their one-off prompt into the cache.
   *
   * 日本語
   * プロンプトキャッシュの書き込み位置を最後のメッセージではなく最後から 2 番目にする。
   * fork や投げっぱなし（fire-and-forget）の要求が、親のキャッシュ済みプレフィックスを再利用しつつ、
   * 使い捨てのプロンプトをキャッシュに書き込まないようにするため。
   */
  skipCacheWrite?: boolean;

  /**
   * Parent agent's requestSetId for subagent request grouping.
   * Passed explicitly because AsyncLocalStorage may break across tool bridges.
   *
   * 日本語
   * サブエージェントの要求をグループ化するための親エージェントの requestSetId。
   * AsyncLocalStorage（Java の ThreadLocal に相当する非同期コンテキスト）はツールのブリッジを
   * またぐと途切れることがあるため、明示的に渡す。
   */
  parentRequestSetId?: string;

  /**
   * Parent agent's BusinessInfo for subagent inheritance (read-only).
   * Only used when isSubagent is true.
   *
   * 日本語
   * サブエージェントが継承するための親エージェントの BusinessInfo（読み取り専用）。
   * isSubagent が true のときだけ使う。
   */
  parentBusinessInfo?: Readonly<BusinessInfo>;

  /**
   * Workspace directories for Codebase C4 header injection.
   *
   * When provided, `Cosy-Codebase-*` headers are merged across all directories
   * so that a C4-tagged repo added via `/add-dir` is enforced server-side.
   *
   * Falls back to `config?.getWorkspaceContext().getDirectories()` when omitted.
   * Forked agents should pass this explicitly since they typically lack `config`.
   *
   * 日本語
   * Codebase C4 ヘッダー注入用のワークスペースディレクトリ一覧。
   * 指定時は全ディレクトリ分の `Cosy-Codebase-*` ヘッダーをマージし、`/add-dir` で追加した
   * C4 タグ付きリポジトリにもサーバー側で制約がかかるようにする。
   * 省略時は `config?.getWorkspaceContext().getDirectories()` にフォールバックする。
   * fork エージェントは通常 `config` を持たないので明示的に渡すべき。
   */
  workdirs?: readonly string[];

  /**
   * Memoized startup memory context (AGENTS.md tiers + date).
   * Injected as an ephemeral first user message per API request via
   * prependUserContext pattern — not stored in conversation history.
   *
   * 日本語
   * メモ化された起動時メモリコンテキスト（AGENTS.md の各階層 + 日付）。
   * prependUserContext 方式で、API 要求ごとに一時的な先頭ユーザーメッセージとして注入される。
   * 会話履歴には保存されない。
   */
  startupMemoryContext?: Record<string, string>;

  /** Client-side request id preallocated for the first model request. （最初のモデル要求用に事前に割り当てたクライアント側リクエスト ID） */
  initialModelRequestId?: string;

  /**
   * Session event bus and query state store. Session hosts create one and pass
   * it to every query; omitted callers get a private one per invocation.
   *
   * 日本語
   * セッションのイベントバスとクエリ状態ストア。セッションホストが 1 つ作って全クエリに渡す。
   * 省略した呼び出し側には呼び出しごとに専用のものが作られる。
   */
  eventBus?: QueryEventRuntime;
  /** Query that spawned this one, for attribution only. （このクエリを生成した親クエリ。帰属のためだけに使う） */
  parentQueryId?: string;
}
