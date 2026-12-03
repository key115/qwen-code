/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Defines the core configuration interfaces and types for the agent architecture.
 *
 * 日本語
 * エージェント（サブエージェント）アーキテクチャの中核となる設定インターフェースと型を定義する。
 *
 * 【補足】このファイルの役割: エージェント定義（AgentDefinition）、実行時の進捗表示（SubagentProgress）、
 * 終了理由（AgentTerminateMode）など、エージェント関連モジュールが共通で参照する型と定数の置き場。
 * 主な利用元:
 *   - agents/registry/agentLoader.ts（Markdown のエージェント定義ファイルを LocalAgentDefinition に変換）
 *   - agents/run-agent.ts（定義を読んでエージェントループを実行、既定ターン数・既定クエリを使用）
 *   - agents/agent-setup.ts（toolConfig / outputConfig からツール群や CompleteTask ツールを構築）
 *   - agents/progressTracker.ts（SubagentProgress を組み立てて UI へ送る）
 * ロジックはほぼ持たず、型と小さなヘルパー関数だけを提供する。
 */

/**
 * The 8 named agent colors supported by the color configuration.
 * These are mapped to theme-adapted colors at the UI layer.
 *
 * 日本語
 * 色設定でサポートされる 8 種類の名前付きエージェントカラー。
 * UI 層でテーマに合わせた実際の色へ対応付けられる。
 *
 * 【補足】`as const` により配列は readonly のタプル型になり、要素はリテラル型として保持される。
 * 次行の `(typeof AGENT_COLORS)[number]` は「配列要素の型」を取り出す書き方で、
 * 'red' | 'blue' | ... というユニオン型になる（Java の enum を値の配列から導出するイメージ）。
 * 値の一覧と型を 1 か所で定義できるので、色の追加時に型と検証用リストがずれない。
 */
export const AGENT_COLORS = [
  'red',
  'blue',
  'green',
  'yellow',
  'purple',
  'orange',
  'pink',
  'cyan',
] as const;

export type AgentColor = (typeof AGENT_COLORS)[number];

// 【補足】以下の import はほぼすべて `import type`（型のみの import）で、実行時の依存を作らない。
// AGENT_COLORS 定義より後ろに import がある点は ESM では問題ない（import は巻き上げられる）。
import type { Content, FunctionDeclaration } from '@google/genai';
import type { AnyDeclarativeTool } from '../tools/tools.js';
import { type z } from 'zod';
import type { AgentModelConfig } from './agentModelConfig.js';
import type { AnySchema } from 'ajv';
import type { MCPServerConfig, Config } from '../config/config.js';
import type {
  EffortValue,
  ResolvedAgentReasoning,
} from '../utils/frontmatterParsers.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import type { Message } from '../protocol/transcript/message.js';
import type { ToolResultDisplayContent } from '../tools/tool-use-display.js';
import type { AgentMemoryScope } from './agentMemory.js';

// 【補足】Symbol は一意なプロパティキー。文字列キーと衝突せず、JSON.stringify では出力されないため、
// 「実行時にだけ定義オブジェクトへ付け足す内部情報」に使われる。
// agents/registry/agentRegistry.ts で解決済みの推論（reasoning）設定がこのキーで付与され、
// agents/agentModelConfig.ts で読み出される。
/** Runtime-only key; object spread preserves it while JSON serialization does not. （実行時専用のキー。オブジェクトのスプレッド構文ではコピーされるが、JSON シリアライズでは保持されない。） */
export const RESOLVED_AGENT_REASONING = Symbol('resolvedAgentReasoning');

/**
 * A single MCP server specification in an agent definition.
 * Either a string (reference to an already-configured server by name)
 * or an inline { [name]: MCPServerConfig } definition.
 *
 * 日本語
 * エージェント定義内の MCP サーバー指定 1 件分。
 * 文字列（設定済みサーバーを名前で参照）か、
 * インラインの { [名前]: MCPServerConfig } 定義のいずれか。
 *
 * 【補足】`string | Record<...>` はユニオン型。利用側は typeof で分岐して扱う。
 */
export type AgentMcpServerSpec = string | Record<string, MCPServerConfig>;

/**
 * Describes the possible termination modes for an agent.
 *
 * 日本語
 * エージェントの終了モード（終了理由）の一覧。
 *
 * 【補足】各値の意味:
 *   - ERROR: 実行中のエラー / TIMEOUT: runConfig.maxTimeMinutes 超過
 *   - GOAL: 正常完了 / MAX_TURNS: 最大ターン数に到達
 *   - ABORTED: 中断シグナル（AbortSignal）によるキャンセル
 *   - ERROR_NO_COMPLETE_TASK_CALL: 構造化出力が必要なのに CompleteTask ツールを呼ばずに終わった
 * 文字列値を持つ enum（string enum）なので、ログやシリアライズ結果でも名前がそのまま読める。
 */
export enum AgentTerminateMode {
  ERROR = 'ERROR',
  TIMEOUT = 'TIMEOUT',
  GOAL = 'GOAL',
  MAX_TURNS = 'MAX_TURNS',
  ABORTED = 'ABORTED',
  ERROR_NO_COMPLETE_TASK_CALL = 'ERROR_NO_COMPLETE_TASK_CALL',
}

/**
 * The default query string provided to an agent as input.
 *
 * 日本語
 * エージェントへの入力として与える既定のクエリ文字列。
 *
 * 【補足】promptConfig.query が未指定のとき、agents/run-agent.ts で最初のユーザーメッセージとして使われる。
 */
export const DEFAULT_QUERY_STRING = 'Get Started!';

/**
 * Default maximum number of conversational turns for an ordinary local
 * Subagent invocation when maxTurns is omitted.
 *
 * 日本語
 * maxTurns が省略された通常のローカル Subagent 呼び出しにおける、会話ターン数の既定上限。
 *
 * 【補足】agents/run-agent.ts で `runConfig?.maxTurns ?? DEFAULT_LOCAL_SUBAGENT_MAX_TURNS` として使われる。
 * 暴走したエージェントがトークンを無制限に消費しないための安全弁。
 */
export const DEFAULT_LOCAL_SUBAGENT_MAX_TURNS = 150;

/**
 * @deprecated Retained only for backward compatibility with external consumers.
 * Built-in agents no longer use these defaults — undefined means "no limit".
 * （外部の利用者との後方互換性のためだけに残している。組み込みエージェントはもうこの既定値を
 * 使わない。undefined は「上限なし」を意味する。）
 */
export const DEFAULT_MAX_TURNS = 1000;

/**
 * Represents the validated input parameters passed to an agent upon invocation.
 * Used primarily for templating the system prompt. (Replaces ContextState)
 *
 * 日本語
 * エージェント呼び出し時に渡される、検証済みの入力パラメータを表す。
 * 主にシステムプロンプトのテンプレート展開（`${input_name}` の置換）に使う。（ContextState の後継）
 *
 * 【補足】`Record<string, unknown>` は Java の `Map<String, Object>` に近い。unknown は any と違い、
 * 使う前に型の絞り込み（typeof など）を強制される安全な「何でも型」。
 */
export type AgentInputs = Record<string, unknown>;

// 【補足】サブエージェントの最近のアクティビティ 1 件（UI のプレビュー表示用）。
// type が 'thought'（思考）/ 'tool_call'（ツール呼び出し）/ 'compact'（コンテキスト圧縮）のどれかで、
// 種類に応じて使うフィールドが変わる。status はツール呼び出しなどの進行状態。
export interface SubagentActivityItem {
  id: string;
  type: 'thought' | 'tool_call' | 'compact';
  content: string;
  displayName?: string;
  description?: string;
  args?: string;
  toolInput?: Record<string, unknown>;
  toolResult?: {
    content: ToolResultDisplayContent;
    isError: boolean;
    toolUseResult?: unknown;
    outputFile?: string;
  };
  status: 'running' | 'completed' | 'error' | 'cancelled';
  /** For `type: 'compact'`: token count before compression. （`type: 'compact'` 用: 圧縮前のトークン数。） */
  preTokens?: number;
  /** For `type: 'compact'`: token count after compression. （`type: 'compact'` 用: 圧縮後のトークン数。） */
  postTokens?: number;
}

export interface AgentTerminationDetails {
  /** Effective turn limit when the agent terminated because it reached maxTurns. （maxTurns に到達して終了した場合の、実際に適用されたターン上限。） */
  maxTurns?: number;
}

/** Full notice for `AgentTerminateMode.MAX_TURNS`, used in agent results. （`AgentTerminateMode.MAX_TURNS` 用の完全な通知文。エージェントの結果テキストに使う。） */
export function formatMaxTurnsReachedNotice(maxTurns: number): string {
  return `Reached the maximum turn limit (${maxTurns}). The task may be incomplete. Increase maxTurns in this Subagent's configuration and retry.`;
}

/** Condensed variant for space-constrained UI rows. （表示幅の限られた UI 行向けの短縮版。） */
export function formatMaxTurnsReachedSummary(maxTurns: number): string {
  return `Reached max turns (${maxTurns}); increase maxTurns to continue.`;
}

// 【補足】SubagentProgress.recentActivity に保持する最近のアクティビティの最大件数。
// agents/progressTracker.ts で古いものから捨てて件数を抑える。
export const SUBAGENT_PROGRESS_ACTIVITY_LIMIT = 5;

// 【補足】サブエージェント実行中の進捗スナップショット。ツール結果の表示データとして UI に渡される。
// `isSubagentProgress: true` はリテラル型のフィールドで、下の型ガード isSubagentProgress() が
// 「他の表示データと区別する目印（discriminator）」として使う。
export interface SubagentProgress {
  isSubagentProgress: true;
  agentName: string;
  /** Stable identity used by task-scoped activity and transcript views. （タスク単位のアクティビティ表示やトランスクリプト表示で使う、安定した識別子。） */
  agentId?: string;
  /** Original prompt used to invoke this agent, shown only in expanded UI. （このエージェントを起動した元のプロンプト。UI を展開したときだけ表示する。） */
  prompt?: string;
  /** UI display color, forwarded from agent definition. Must be one of AGENT_COLORS. （UI の表示色。エージェント定義から引き継ぐ。AGENT_COLORS のいずれかでなければならない。） */
  color?: AgentColor;
  /** Total tool calls observed, independent of the bounded activity preview. （観測したツール呼び出しの総数。件数制限のあるアクティビティプレビューとは独立に数える。） */
  toolUseCount?: number;
  recentActivity: SubagentActivityItem[];
  state?: 'running' | 'completed' | 'error' | 'cancelled';
  result?: string;
  terminateReason?: AgentTerminateMode;
  terminationDetails?: AgentTerminationDetails;
  /**
   * Sticky flag set after ExecutionLifecycleService.background() fires for
   * this agent. Used by UI to render the "Backgrounded agent" badge
   * immediately, without waiting for STE-ordered tool_result yield.
   *
   * 日本語
   * このエージェントに対して ExecutionLifecycleService.background() が発火した後に立つ、
   * 一度立ったら戻らない（sticky な）フラグ。UI はこれを見て、STE の順序に従った
   * tool_result の送出を待たずに、すぐ「バックグラウンド化されたエージェント」バッジを表示する。
   *
   * 【補足】STE はストリーミングツール実行器（streaming tool executor、tool-executor/streaming/ 配下）の略称。
   */
  backgrounded?: boolean;
}

// 【補足】型ガード（type guard）関数。戻り値型 `obj is SubagentProgress` により、true を返した分岐では
// TypeScript が obj を SubagentProgress 型として扱う（Java の instanceof + キャストを 1 つにした仕組み）。
// interface は実行時に存在しないため、目印フィールドの有無で判定している。
export function isSubagentProgress(obj: unknown): obj is SubagentProgress {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    'isSubagentProgress' in obj &&
    obj.isSubagentProgress === true
  );
}

/**
 * Indicates where an agent was loaded from.
 *
 * 日本語
 * エージェントの読み込み元を表す。
 *
 * 【補足】'built-in'（組み込み）/ 'user'（ユーザー設定ディレクトリ）/ 'project'（プロジェクト内）/
 * 'plugin'（プラグイン提供）/ 'flag'（CLI フラグ等で直接指定）の文字列リテラルのユニオン型。
 */
export type AgentSource = 'built-in' | 'user' | 'project' | 'plugin' | 'flag';

/**
 * Read-only view of provider-native conversation history exposed to agent
 * collaborators that need to inspect prior turns.
 *
 * 日本語
 * 過去のターンを調べる必要があるエージェントの協調コンポーネントへ公開する、
 * プロバイダー固有形式の会話履歴の読み取り専用ビュー。
 *
 * 【補足】下の onBeforeTurn フックの引数として渡される。`readonly Message[]` は
 * 配列の変更操作（push など）を型レベルで禁止する（Java の Collections.unmodifiableList に近い）。
 */
export interface AgentConversationHistory {
  getConversationMessages(): readonly Message[];
}

// 【補足】すべてのエージェント定義に共通するフィールド。
// ジェネリクス `TOutput extends z.ZodTypeAny = z.ZodUnknown` は、構造化出力のスキーマ（zod）型を
// 型パラメータとして受け取り、省略時は ZodUnknown にするという意味（Java の <T extends X> に既定値が付いた形）。
export interface BaseAgentDefinition<
  TOutput extends z.ZodTypeAny = z.ZodUnknown,
> {
  /** Unique identifier for the agent. （エージェントの一意な識別子。） */
  name: string;
  description: string;
  /** Optional compact model-visible description used by the Lean bundle. （Lean バンドルで使う、モデルに見せる簡潔な説明（任意）。） */
  descriptionLean?: string;
  /** UI display color. Must be one of AGENT_COLORS. （UI の表示色。AGENT_COLORS のいずれかでなければならない。） */
  color?: AgentColor;
  experimental?: boolean;
  /**
   * @deprecated Not consumed by the execution pipeline. Retained for
   * backward compatibility with user-defined agents that may declare it.
   * （実行パイプラインでは使われない。これを宣言しているかもしれないユーザー定義エージェントとの
   * 後方互換性のために残している。）
   * 【補足】agents/registry/agentLoader.ts では依然として値を組み立てて設定している。
   */
  inputConfig?: InputConfig;
  outputConfig?: OutputConfig<TOutput>;
  metadata?: {
    filePath?: string;
    /** Where this agent was loaded from. （このエージェントの読み込み元。） */
    source?: AgentSource;
    /** Runtime ownership assigned when registering a plugin agent. （プラグインのエージェントを登録する際に割り当てられる、実行時の所有者情報。） */
    plugin?: import('@qwen-code/resource').PluginMarketplaceMetadata;
    pluginName?: string;
  };
}

export interface LocalAgentDefinition<
  TOutput extends z.ZodTypeAny = z.ZodUnknown,
> extends BaseAgentDefinition<TOutput> {
  // 【補足】kind はユニオン型の判別子。現状は 'local'（同一プロセス内で実行）のみ。
  kind: 'local';

  // Local agent required configs
  // ローカルエージェントの必須設定
  promptConfig: PromptConfig;
  modelConfig: AgentModelConfig;

  // Optional configs
  // 任意の設定
  runConfig?: RunConfig;
  toolConfig?: ToolConfig;
  /** Omit project/session instruction memory for this definition. （この定義ではプロジェクト/セッションの指示メモリ（AGENTS.md 等）を含めない。） */
  omitAgentsMd?: boolean;
  /** Skip collecting a Git snapshot for this definition's requests. （この定義のリクエストでは Git の状態スナップショットを収集しない。） */
  omitGitStatus?: boolean;
  /**
   * Built-in and plugin-contributed agents only: skip registration when the
   * CLI runs as an SDK host. User/project definitions are never gated by it.
   *
   * 日本語
   * 組み込みおよびプラグイン提供のエージェント専用: CLI が SDK ホストとして動作するときは登録を
   * スキップする。ユーザー/プロジェクトの定義はこのフラグで除外されることはない。
   */
  skipInSdkMode?: boolean;
  /**
   * Pin this agent to the parent session's active model, ignoring per-call,
   * definition, and env-level model overrides. Set by agents whose whole point
   * is context parity with the caller (fork).
   *
   * 日本語
   * このエージェントを親セッションで現在使用中のモデルに固定し、呼び出しごと・定義・
   * 環境変数レベルのモデル上書きをすべて無視する。呼び出し元とのコンテキスト同一性
   * （fork）が目的のエージェントで設定される。
   *
   * 【補足】モデルが異なるとプロンプトキャッシュを共有できず、fork の利点が失われるため。
   */
  pinToParentModel?: boolean;

  /**
   * Optional MCP servers for this agent.
   * Each entry is either a string (reference to an already-configured server by name)
   * or an inline { [name]: MCPServerConfig } definition.
   *
   * 日本語
   * このエージェント用の MCP サーバー（任意）。
   * 各要素は文字列（設定済みサーバーを名前で参照）か、インラインの { [名前]: MCPServerConfig } 定義。
   */
  mcpServers?: AgentMcpServerSpec[];

  /** Tool denylist — tools listed here are removed after registration. （ツールの拒否リスト。ここに挙げたツールは登録後に取り除かれる。） */
  disallowedTools?: string[];
  /** Restrict available skills to this list. （利用可能なスキルをこのリストに限定する。） */
  skills?: string[];
  /** Reasoning effort level, mapped to thinkingBudget. Supports named levels or numeric budget. （推論の努力レベル。thinkingBudget に対応付けられる。名前付きレベルか数値の予算を指定できる。） */
  effort?: EffortValue;
  /** Runtime reasoning settings resolved after modelConfig/settings overrides. （modelConfig や設定による上書きを反映した後の、実行時の推論設定。） */
  [RESOLVED_AGENT_REASONING]?: ResolvedAgentReasoning;
  /** Initial prompt sent as the first user message (maps to promptConfig.query). （最初のユーザーメッセージとして送る初期プロンプト。promptConfig.query に対応する。） */
  initialPrompt?: string;

  /**
   * Independent permission mode for this subagent.
   * When set, the subagent's tool calls are evaluated against this mode
   * instead of the parent's global permission mode.
   * Supports the five mode names, in any of their loose spellings — see
   * parsePermissionMode. 'bypassPermissions' is the old name for 'yolo'.
   * 'plan' is accepted but enters plan state with the default mode instead.
   *
   * 日本語
   * このサブエージェント独自の権限モード。
   * 設定されている場合、サブエージェントのツール呼び出しは親のグローバルな権限モードではなく、
   * このモードに基づいて評価される。
   * 5 つのモード名を、表記揺れも含めて受け付ける（parsePermissionMode を参照）。
   * 'bypassPermissions' は 'yolo' の旧名。
   * 'plan' も受け付けるが、その場合は既定モードのまま plan 状態に入る。
   */
  permissionMode?: string;
  // 【補足】キーはフックイベント名、値は matcher（対象ツール名等のパターン）とフック定義の配列。
  // フック定義は type で判別されるユニオン型:
  //   'command'（シェルコマンド実行）/ 'http'（HTTP 呼び出し）/ 'prompt'（LLM への問い合わせ）/
  //   'agent'（エージェント実行）。asyncRewake は非同期フック完了時にエージェントを再起動させる指定。
  /** Per-agent frontmatter hooks, scoped to this agent's session. （エージェントごとのフロントマター定義フック。このエージェントのセッション内でのみ有効。） */
  hooks?: Record<
    string,
    Array<{
      matcher?: string;
      hooks: Array<
        | {
            type: 'command';
            command: string;
            name?: string;
            timeout?: number;
            if?: string;
            shell?: string;
            statusMessage?: string;
            once?: boolean;
            async?: boolean;
            asyncRewake?: boolean;
            rewakeMessage?: string;
            rewakeSummary?: string;
          }
        | {
            type: 'http';
            url: string;
            name?: string;
            timeout?: number;
            headers?: Record<string, string>;
            if?: string;
            allowedEnvVars?: string[];
            statusMessage?: string;
            once?: boolean;
          }
        | {
            type: 'prompt';
            prompt: string;
            name?: string;
            timeout?: number;
            if?: string;
            model?: string;
            statusMessage?: string;
            once?: boolean;
          }
        | {
            type: 'agent';
            prompt: string;
            name?: string;
            timeout?: number;
            if?: string;
            model?: string;
            statusMessage?: string;
            once?: boolean;
          }
      >;
    }>
  >;
  /** Per-agent persistent memory scope ('user' or 'project'). （エージェントごとの永続メモリのスコープ（'user' または 'project'）。） */
  memory?: AgentMemoryScope;
  /** Whether this agent should always launch in the background. （このエージェントを常にバックグラウンドで起動するかどうか。） */
  background?: boolean;
  /** Raw isolation value. Loaders validate user input; plugin policy also filters this field. （分離（isolation）設定の生の値。ローダーがユーザー入力を検証し、プラグインのポリシーでもこのフィールドがフィルタされる。） */
  isolation?: string;

  /**
   * An optional function to process the raw output from the agent's final tool
   * call into a string format.
   *
   * 日本語
   * エージェントの最後のツール呼び出しの生の出力を、文字列形式に加工する任意の関数。
   *
   * 【補足】tools/complete-task.ts の CompleteTaskTool が、検証済みの出力値に対してこの関数を呼ぶ。
   * 【注意: 実装との差異】ツール名は現在 `complete_task` ではなく `CompleteTask`
   * （tools/definitions/base-declarations.ts の COMPLETE_TASK_TOOL_NAME）。
   *
   * @param output The raw output value from the `complete_task` tool, now strongly typed with TOutput.
   *   （`complete_task` ツールからの生の出力値。TOutput により強く型付けされている。）
   * @returns A string representation of the final output.（最終出力の文字列表現。）
   */
  processOutput?: (output: z.infer<TOutput>) => string;

  /**
   * Optional dynamic system prompt generator. When present, takes precedence
   * over `promptConfig.systemPrompt`. Receives runtime context (Config,
   * ToolRegistry) so the agent can inject dynamic content (skills, agents,
   * MCP servers, settings).
   *
   * 日本語
   * 動的なシステムプロンプト生成関数（任意）。存在する場合は `promptConfig.systemPrompt` より優先される。
   * 実行時コンテキスト（Config、ToolRegistry）を受け取るので、エージェントは動的な内容
   * （スキル、エージェント、MCP サーバー、設定）をプロンプトに埋め込める。
   */
  getSystemPrompt?: (context: {
    config: Config;
    toolRegistry: ToolRegistry;
  }) => string;

  /**
   * Optional preflight: returns why this agent cannot run against the given
   * child registry, or undefined when it can. The Agent tool uses it both for
   * availability listings and as the thrown message on dispatch, and
   * `agent-setup` re-checks it against the concrete child registry.
   *
   * Declared per definition so shared code never has to special-case an agent
   * by name. Only built-in definitions install one; a user-authored agent of
   * the same name has no hook and is therefore never preflight-refused.
   *
   * 日本語
   * 任意の事前チェック（preflight）: 与えられた子ツールレジストリではこのエージェントを実行できない
   * 理由を返し、実行可能なら undefined を返す。Agent ツールはこれを、利用可能なエージェント一覧の作成と、
   * 起動時に投げるエラーメッセージの両方に使う。さらに `agent-setup` が実際の子レジストリに対して
   * 再チェックする。
   *
   * 共通コードが特定のエージェントを名前で特別扱いしなくて済むよう、定義ごとに宣言する。
   * これを持つのは組み込み定義だけで、同名のユーザー作成エージェントにはフックが無いため、
   * 事前チェックで拒否されることはない。
   *
   * 【補足】`Pick<ToolRegistry, 'hasToolEnabled'>` は ToolRegistry から hasToolEnabled メソッドだけを
   * 抜き出した型。必要最小限の依存だけを要求するので、テストで簡単にモックできる。
   */
  checkAvailability?: (context: {
    toolRegistry: Pick<ToolRegistry, 'hasToolEnabled'>;
  }) => string | undefined;

  /**
   * Optional hook invoked before each model call. Receives the active
   * conversation history view.
   *
   * Runs immediately after chat compression in the agent loop.
   *
   * 日本語
   * 各モデル呼び出しの前に呼ばれる任意のフック。現在の会話履歴ビューを受け取る。
   *
   * エージェントループ内で、チャット圧縮の直後に実行される。
   *
   * 【補足】戻り値 `Promise<void> | void` は同期・非同期どちらの実装も許すという意味。
   * signal は中断シグナル（AbortSignal）で、キャンセル時に長い処理を打ち切るために使える。
   */
  onBeforeTurn?: (
    conversation: AgentConversationHistory,
    signal?: AbortSignal,
  ) => Promise<void> | void;
}

// 【補足】現状は LocalAgentDefinition の別名。将来リモートエージェント等の種類を
// ユニオン型で追加できるよう、独立した型名として用意されている【推測】。
export type AgentDefinition<TOutput extends z.ZodTypeAny = z.ZodUnknown> =
  LocalAgentDefinition<TOutput>;

/**
 * Configures the initial prompt for the agent.
 *
 * 日本語
 * エージェントの初期プロンプトを設定する。
 */
export interface PromptConfig {
  /**
   * A single system prompt string. Supports templating using `${input_name}` syntax.
   * （単一のシステムプロンプト文字列。`${input_name}` 構文によるテンプレート展開に対応する。）
   */
  systemPrompt?: string;
  /**
   * An array of user/model content pairs for few-shot prompting.
   * （few-shot プロンプティング用の、user/model の発話ペアの配列。）
   */
  initialMessages?: Content[];

  /**
   * The specific task or question to trigger the agent's execution loop.
   * This is sent as the first user message, distinct from the systemPrompt (identity/rules)
   * and initialMessages (history/few-shots). Supports templating.
   * If not provided, a generic "Get Started!" message is used.
   *
   * 日本語
   * エージェントの実行ループを開始させる具体的なタスクや質問。
   * 最初のユーザーメッセージとして送られ、systemPrompt（役割・ルール）や
   * initialMessages（履歴・few-shot 例）とは区別される。テンプレート展開に対応する。
   * 指定がなければ汎用の "Get Started!" メッセージ（DEFAULT_QUERY_STRING）が使われる。
   */
  query?: string;
}

/**
 * Configures the tools available to the agent during its execution.
 *
 * 日本語
 * 実行中にエージェントが利用できるツールを設定する。
 *
 * 【補足】tools の要素は、ツール名（文字列）・関数宣言（FunctionDeclaration）・ツール実装インスタンスの
 * いずれでもよい。agents/agent-setup.ts が子用のツールレジストリを組み立てる際に解釈する。
 */
export interface ToolConfig {
  tools: Array<string | FunctionDeclaration | AnyDeclarativeTool>;
  /**
   * Whether the child keeps the unified Agent tool it inherits from its caller.
   *
   * Off by default: subagents must not recurse. Only the fork definition opts
   * in, because its tool schemas have to stay byte-identical to the parent's
   * for prompt-cache sharing (recursion is rejected at call time instead).
   *
   * 日本語
   * 子エージェントが、呼び出し元から引き継いだ統合 Agent ツールを保持し続けるかどうか。
   *
   * 既定はオフ: サブエージェントは再帰してはならない。fork 定義だけがオプトインする。
   * プロンプトキャッシュを共有するために、ツールスキーマを親とバイト単位で同一に保つ必要があるため
   * （その代わり、再帰は呼び出し時に拒否される）。
   */
  inheritAgentTool?: boolean;
}

/**
 * Configures the expected inputs (parameters) for the agent.
 *
 * 日本語
 * エージェントが受け取る入力（パラメータ）を設定する。
 *
 * 【補足】AnySchema は ajv（JSON Schema バリデータ）のスキーマ型。
 */
export interface InputConfig {
  inputSchema: AnySchema;
}

/**
 * Configures the expected outputs for the agent.
 *
 * 日本語
 * エージェントの期待する出力を設定する。
 *
 * 【補足】これが定義されていると agents/agent-setup.ts が CompleteTask ツールを登録し、
 * エージェントはそのツールを呼んで構造化出力を返さなければ完了できなくなる。
 */
export interface OutputConfig<T extends z.ZodTypeAny> {
  /**
   * The name of the final result parameter. This will be the name of the
   * argument in the `submit_final_output` tool (e.g., "report", "answer").
   *
   * 日本語
   * 最終結果パラメータの名前。`submit_final_output` ツールの引数名になる（例: "report"、"answer"）。
   *
   * 【注意: 実装との差異】現在の完了ツールは `submit_final_output` ではなく `CompleteTask`
   * （tools/complete-task.ts）で、outputName はその引数名として使われる。
   */
  outputName: string;
  /**
   * A description of the expected output. This will be used as the description
   * for the tool argument.
   * （期待される出力の説明。ツール引数の説明文として使われる。）
   */
  description: string;
  /**
   * Optional JSON schema for the output. If provided, it will be used as the
   * schema for the tool's argument, allowing for structured output enforcement.
   * Defaults to { type: 'string' }.
   *
   * 日本語
   * 出力の JSON スキーマ（任意）。指定された場合はツール引数のスキーマとして使われ、
   * 構造化出力を強制できる。既定は { type: 'string' }。
   *
   * 【注意: 実装との差異】型上は `schema: T` で必須フィールドであり、値は JSON スキーマではなく
   * zod スキーマ（tools/complete-task.ts で safeParse() により検証される）。
   */
  schema: T;
}

/**
 * Configures the execution environment and constraints for the agent.
 *
 * 日本語
 * エージェントの実行環境と制約を設定する。
 */
export interface RunConfig {
  /**
   * The maximum execution time for the agent in minutes.
   * If not specified, there is no time limit.
   * （エージェントの最大実行時間（分）。未指定なら時間制限なし。）
   * 【補足】agents/run-agent.ts で AbortSignal.timeout() に変換され、超過すると中断される。
   */
  maxTimeMinutes?: number;
  /**
   * The maximum number of conversational turns.
   * Ordinary local Subagent execution defaults to 150 turns when omitted.
   * （会話ターン数の上限。省略時、通常のローカル Subagent 実行では 150 ターンが既定。）
   */
  maxTurns?: number;
}
