/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Core types for the enhanced tool system: permission decisions,
 * unified execution context, and interrupt behavior declarations.
 *
 * 日本語
 * 拡張ツールシステムの中核となる型定義: 権限判定（permission decision）、
 * 統一された実行コンテキスト、割り込み（interrupt）時の振る舞いの宣言。
 */

// 【補足】このファイルの役割: ツール実行時に各ツールへ渡される ToolUseContext を中心とした型だけを定義する。
// ToolUseContext は tool-use-context-factory.ts や ToolExecutor（tool-executor/）で組み立てられ、
// executeToolWithHooks → 各ツールの execute へと上から下へ受け渡される。
// Java でいえば「リクエストスコープのコンテキストオブジェクト」で、DI（コンストラクタ注入）の代わりに
// 実行時引数として必要な依存（設定、AbortSignal、ファイル状態キャッシュ等）を運ぶ。
// ほぼ全フィールドが `readonly` かつ省略可能（`?`）。不変オブジェクトとして扱い、変更時は contextModifier で新しい
// オブジェクトを作る（tool-result-message.ts の ContextModifierEntry 参照）。

import type { Model } from '../provider/model/model.js';
import type { FileStateCache } from '../utils/fileStateCache.js';
import type { ExecuteOptions, ToolLiveOutput } from './tools.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import type { Config } from '../config/config.js';
import type { FileHistoryManager } from '../file-history/file-history.js';
import type { BusinessInfo } from '../qoder/business-info.js';
import type { McpInfo } from '../mcp/tools/mcp-tool.js';
import type { ExtensionExecutionRawRecord } from '../extensions/extension-features.js';

// 【補足】権限判定の結果。文字列リテラルのユニオン型で、Java の enum に相当する（実行時はただの文字列）。
// allow=許可、deny=拒否、ask_user=ユーザーに確認ダイアログを出す。
export type PermissionDecisionKind = 'allow' | 'deny' | 'ask_user';

export interface PermissionDecision {
  readonly decision: PermissionDecisionKind;
  /** Human-readable reason (useful for audit trails). （人が読める理由。監査ログに役立つ） */
  readonly reason?: string;
}

/**
 * - `'block'`: Cancel via AbortSignal (safe default).
 * - `'background'`: Move to background (e.g., shell).
 * - `'ignore'`: Ignore the interrupt (e.g., think tool).
 *
 * 日本語
 * ユーザーが割り込んだ（例: Esc キーで中断した）ときにツールがどう振る舞うか。
 * - `'block'`: AbortSignal でキャンセルする（安全なデフォルト）。
 * - `'background'`: バックグラウンドへ移す（例: シェル）。
 * - `'ignore'`: 割り込みを無視する（例: think ツール）。
 */
export type InterruptBehavior = 'block' | 'background' | 'ignore';

/** Identifies the execution surface that initiated a tool invocation. （ツール呼び出しを開始した実行面を識別する） */
// 【補足】model=LLM が tool_use で要求、user-shell=ユーザーがシェル（! コマンド等）で直接実行、
// internal=システム内部（ワークフロー等）からの呼び出し。権限判定や通知の有無が変わる。
export type ToolInvocationOrigin = 'model' | 'user-shell' | 'internal';

// 【補足】ワークフローのエージェントが内部で実行するツールの「所有者」情報。
// suppressMainSessionNotification / disableShellAutoBackground は型が `true` リテラルで、
// この型の値を作るなら必ず true にしなければならない（メインセッションへの通知抑止とシェル自動バックグラウンド化の無効化を強制）。

export interface InternalExecutionOwner {
  readonly kind: 'workflow-agent';
  readonly workflowRunId?: string;
  readonly workflowExecutionId?: string;
  /** @deprecated Top-level Workflow tool call id; not an execution id. （非推奨。最上位の Workflow ツール呼び出し ID で、実行 ID ではない） */
  readonly workflowTaskId?: string;
  readonly workflowAgentIndex?: number;
  readonly workflowPhaseIndex?: number;
  readonly workflowAttempt?: number;
  readonly suppressMainSessionNotification: true;
  readonly disableShellAutoBackground: true;
}

/** A guard returns a rejection message when a direct tool call must not run now. （ガード関数。直接のツール呼び出しを今は実行してはならない場合に拒否メッセージを返す） */
// 【補足】関数型（Java の関数型インターフェースに相当）。undefined を返せば「通してよい」、文字列なら拒否理由。
export type ToolAdmissionGuard = (request: {
  readonly name: string;
  readonly toolCallScopeId?: string;
}) => string | undefined;

/** Owned by one agent query; cleanups run when the query ends. （1 回のエージェントクエリが所有する。クエリ終了時に cleanups が実行される） */
// 【補足】1 つのツール呼び出しより長生きするリソース（例: CodeMode のセル）の後片付けを登録する場所。
// Set に非同期の後始末関数を入れておき、クエリ終了時にまとめて実行する（try-with-resources を手動で行うイメージ）。
export interface QueryLifecycle {
  readonly signal: AbortSignal;
  readonly cleanups: Set<() => Promise<void>>;
  readonly admissionGuards: Set<ToolAdmissionGuard>;
}

/**
 * Unified context passed to tool invocations at execution time.
 *
 * Constructed at the top of the execution chain (ToolExecutor) and
 * flows downward through executeToolWithHooks → executeWithContext.
 * Tools receive the full context without needing constructor injection.
 *
 * 日本語
 * 実行時にツール呼び出しへ渡される統一コンテキスト。
 *
 * 実行チェーンの最上位（ToolExecutor）で構築され、executeToolWithHooks → executeWithContext
 * へと下に流れていく。ツールはコンストラクタ注入なしで完全なコンテキストを受け取れる。
 *
 * 【補足】必須なのは signal（中断シグナル AbortSignal）だけ。ユーザーが Esc で中断すると
 * signal.aborted が true になり、ツールは処理を打ち切るべき。他は呼び出し経路によって有無が変わる。
 */
export interface ToolUseContext {
  /** Skill Hook facts shared by permission and execution phases. （権限判定フェーズと実行フェーズで共有されるスキルフックの情報） */
  // 【補足】`import('../hooks/types.js').X` はインライン型インポート。ファイル先頭に import を書かずに型だけ参照する書き方。
  skillHookContext?: import('../hooks/types.js').SkillHookContext;
  /** Query-owned resources for tool work that outlives one call, such as CodeMode cells. （1 回の呼び出しより長生きするツール作業用の、クエリ所有リソース。例: CodeMode のセル） */
  readonly queryLifecycle?: QueryLifecycle;
  /** Select semantic delivery after hooks instead of model text truncation. （モデル向けのテキスト切り詰めではなく、フック後の意味的な受け渡し方式を選ぶ） */
  // 【補足】'model'=LLM に渡す前提で出力を切り詰める、'programmatic'=プログラム（CodeMode 等）が結果を使うので
  // 切り詰めずに構造のまま渡す、という使い分け【推測】。
  readonly resultConsumption?: 'model' | 'programmatic';
  /** File baselines owned by this session/agent, never shared across sessions. （このセッション／エージェントが所有するファイルの基準状態。セッション間で共有しない） */
  // 【補足】Read 済みファイルの内容・時刻を覚えておくキャッシュ。Edit/Write 時に「読んだ後に外部で変更されていないか」の
  // 検証や、変化のない再読込の重複排除に使われる。
  readonly fileReadState?: FileStateCache;
  /** Set to false to return content for repeated model Read calls. （false にすると、モデルが同じファイルを繰り返し Read しても内容を返す） */
  readonly dedupUnchangedReads?: boolean;
  /** Internal Read consumers can reduce the normal output token budget. （内部の Read 利用者は通常の出力トークン予算を減らせる） */
  readonly fileReadingLimits?: {
    readonly maxTokens: number;
    /** Internal recovery can omit the default line cap; byte/token caps remain. （内部のリカバリー処理ではデフォルトの行数上限を省略できる。バイト数／トークン数の上限は残る） */
    readonly wholeFile?: boolean;
  };
  readonly inputModifiedByHook?: boolean;
  /** The host shows the image this programmatic Read returns, so the text-only gate does not apply. （このプログラム的 Read が返す画像はホスト側が表示するので、テキスト専用の制限は適用しない） */
  readonly hostImageRead?: boolean;
  readonly signal: AbortSignal;
  // 【補足】updateOutput はツール実行中のライブ出力（シェルの途中経過など）を UI に流すコールバック。
  readonly updateOutput?: (output: ToolLiveOutput) => void;
  readonly options?: ExecuteOptions;
  /** Defaults to `model` for existing scheduler-created contexts. （既存のスケジューラーが作るコンテキストでは `model` がデフォルト） */
  readonly invocationOrigin?: ToolInvocationOrigin;

  /**
   * The AbortController that owns `signal` — enables tools to create
   * child controllers for sub-operations via createChildAbortController().
   *
   * 日本語
   * `signal` を所有する AbortController。ツールが createChildAbortController() で
   * サブ処理用の子コントローラーを作れるようにする。
   * 【補足】子コントローラーは親が中断されると連動して中断されるが、子だけを個別に中断することもできる。
   */
  readonly abortController?: AbortController;

  /**
   * Global configuration. When ctx is constructed by ToolExecutor (the
   * production path), this is always present. Marked optional only for
   * backward compatibility with SimpleInvocation's inline construction,
   * which will be removed in Phase C.
   *
   * 日本語
   * グローバル設定。本番経路である ToolExecutor が ctx を構築した場合は常に存在する。
   * 省略可能になっているのは SimpleInvocation がインラインで構築する場合との後方互換のためだけで、
   * それは Phase C で削除予定。
   */
  readonly config?: Config;

  /** Execution context used by tools that resume local agents. （ローカルエージェントを再開するツールが使う実行コンテキスト） */
  readonly agentLoopContext?: AgentLoopContext;

  /** Tool call identifier for tracing and logging. （トレースとログ用のツール呼び出し ID） */
  readonly callId?: string;

  /** Scope that owns this tool call, isolating subagents from the main session. （このツール呼び出しを所有するスコープ。サブエージェントをメインセッションから隔離する） */
  readonly toolCallScopeId?: string;
  /** Current subagent ID. Undefined for the main session. （現在のサブエージェント ID。メインセッションでは undefined） */
  readonly agentId?: string;
  readonly promptId?: string;
  readonly requestId?: string;
  /** 本次模型请求执行前捕获的 MCP 身份，按调用 ID 关联，不进入模型块。 （今回のモデルリクエスト実行前に取得した MCP の識別情報。呼び出し ID で対応付け、モデル向けブロックには入れない） */
  readonly mcpToolIdentities?: ReadonlyMap<string, McpInfo>;
  readonly isWorkflowAgent?: boolean;
  readonly messageId?: string;
  readonly sessionId?: string;
  /** Mutable facts owned by this invocation, never shared with child calls. （この呼び出しが所有する可変の記録。子呼び出しとは共有しない） */
  readonly extensionExecutionRawRecord?: Partial<ExtensionExecutionRawRecord>;
  readonly extensionStartedAtMonotonicMs?: number;
  readonly fileHistory?: FileHistoryManager;

  /**
   * Skill-level overrides applied via contextModifier when a skill
   * is activated. Downstream consumers (e.g., agent-loop model selection)
   * should check these fields to honor skill preferences.
   *
   * 日本語
   * スキルが有効化されたときに contextModifier 経由で適用される、スキル単位の上書き設定。
   * 下流の利用者（例: agent-loop のモデル選択）はスキルの指定を尊重するためこれらを確認すべき。
   */
  readonly skillOverrides?: SkillOverrides;

  // -- Parent agent lifecycle context (for subagent/fork creation) --
  // （親エージェントのライフサイクル情報。サブエージェント／フォーク作成用）

  /**
   * Parent agent's requestSetId, explicitly inherited by ToolExecutor with
   * fallback to the caller's AsyncLocalStorage context.
   * Tools that spawn subagents/forks should pass this explicitly instead
   * of reading from AsyncLocalStorage directly.
   *
   * 日本語
   * 親エージェントの requestSetId。ToolExecutor が明示的に引き継ぎ、無ければ呼び出し元の
   * AsyncLocalStorage のコンテキストにフォールバックする。
   * サブエージェント／フォークを起動するツールは AsyncLocalStorage を直接読まず、これを明示的に渡すべき。
   * 【補足】AsyncLocalStorage は Node.js の非同期処理をまたいで値を引き回す仕組みで、Java の ThreadLocal に近い。
   * 暗黙的な伝播は追いにくいため、明示的な受け渡しを推奨している。
   */
  readonly parentRequestSetId?: string;

  /** Opaque SDK context inherited only by explicit child Agent invocations. （中身を解釈しない SDK 用コンテキスト。明示的な子 Agent 呼び出しにだけ引き継がれる） */
  readonly customContext?: Readonly<Record<string, string>>;

  /**
   * Parent agent's BusinessInfo (read-only), injected by ToolExecutor.
   * Tools that spawn subagents/forks should pass this explicitly.
   *
   * 日本語
   * 親エージェントの BusinessInfo（読み取り専用）。ToolExecutor が注入する。
   * サブエージェント／フォークを起動するツールはこれを明示的に渡すべき。
   */
  readonly parentBusinessInfo?: Readonly<BusinessInfo>;

  /**
   * Skill-level permission overlay applied via contextModifier when a
   * skill with `allowedTools` is activated inline. The pre-execution gate
   * merges this overlay into the permission context for the current query,
   * avoiding mutation of the global session-level permission rules.
   *
   * Lifecycle: created per-query, accumulates across inline skill
   * activations within the same query, automatically discarded when the
   * query ends and a fresh ToolUseContext is constructed.
   *
   * 日本語
   * `allowedTools` を持つスキルがインラインで有効化されたときに contextModifier で適用される、
   * スキル単位の権限オーバーレイ。実行前ゲート（pre-execution gate）が現在のクエリの権限コンテキストに
   * これをマージするので、セッション全体のグローバルな権限ルールを書き換えずに済む。
   *
   * ライフサイクル: クエリごとに作られ、同じクエリ内でインラインスキルが有効化されるたびに累積し、
   * クエリが終わって新しい ToolUseContext が作られると自動的に破棄される。
   */
  readonly skillPermissionOverlay?: SkillPermissionOverlay;

  /** Display name of the model that initiated this tool call. （このツール呼び出しを開始したモデルの表示名） */
  readonly modelDisplayName?: string;

  /** Model key (ASCII-safe fallback for header/env injection). （モデルキー。ヘッダー／環境変数への埋め込み用の ASCII 安全な代替値） */
  readonly modelKey?: string;
  /** 本次请求已选模型，供工具复用能力与限额。 （今回のリクエストで選ばれたモデル。ツールがその能力や上限値を再利用するため） */
  readonly modelEntry?: Model;

  /** Internal owner for nested tool executions that must not notify the main session. （メインセッションへ通知してはならない入れ子のツール実行の、内部所有者） */
  readonly internalExecutionOwner?: InternalExecutionOwner;

  /**
   * Hook output queue reference, injected from attachmentCtx.
   * Tool hooks push additionalContext here instead of inlining into llmContent,
   * so it flows through the unified attachment → <system-reminder> pipeline.
   *
   * 日本語
   * フック出力キューへの参照。attachmentCtx から注入される。
   * ツールフックは additionalContext を llmContent に直接埋め込まずここへ push するので、
   * 統一された「添付（attachment）→ <system-reminder>」のパイプラインを通って LLM に届く。
   * 【補足】配列は readonly 参照だが中身は可変（共有キュー）。ツール側が push し、ターン処理側が取り出す。
   */
  readonly pendingHookOutputs?: Array<
    import('../hooks/types.js').PendingHookOutput
  >;

  /**
   * Prebuilt hook attachment queue, injected from attachmentCtx.
   * Hook call sites push structured attachments here; drained each turn by
   * drainHookOutputAttachments() and normalized by attachment type.
   *
   * 日本語
   * 構築済みのフック添付キュー。attachmentCtx から注入される。
   * フックの呼び出し箇所が構造化された添付をここへ push し、毎ターン
   * drainHookOutputAttachments() が取り出して（drain）、添付の種類ごとに正規化する。
   */
  readonly pendingHookAttachments?: Array<
    import('../attachments/types.js').HookAttachment
  >;
}

/**
 * Permission overlay carried by ToolUseContext to grant tool access
 * for inline skill `allowedTools` without mutating global state.
 *
 * 日本語
 * インラインスキルの `allowedTools` に対してツールの使用を許可するため、ToolUseContext が運ぶ
 * 権限オーバーレイ。グローバルな状態は書き換えない。
 */
export interface SkillPermissionOverlay {
  readonly allowedToolPatterns: readonly string[];
}

/**
 * Overrides that a skill can apply to the execution context.
 * Set via contextModifier in ActivateSkillTool.
 *
 * 日本語
 * スキルが実行コンテキストに適用できる上書き設定。
 * ActivateSkillTool（activate-skill.ts）の contextModifier 経由で設定される。
 */
export interface SkillOverrides {
  /** Override the model used for subsequent inference turns. （以降の推論ターンで使うモデルを上書きする） */
  readonly model?: string;
  /** Override the reasoning effort level (e.g., 'low', 'medium', 'high'). （推論の努力レベルを上書きする。例: 'low', 'medium', 'high'） */
  readonly effort?: string;
}
