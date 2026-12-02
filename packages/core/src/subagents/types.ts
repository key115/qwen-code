/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * サブエージェント設定の型です。
 * エージェント実行時の型 PromptConfig、ModelConfig、RunConfig、ToolConfig、AgentTerminateMode の正式な定義は agents/runtime/agent-types.ts にあります。
 * @fileoverview Subagent configuration types.
 *
 * Agent runtime types (PromptConfig, ModelConfig, RunConfig, ToolConfig,
 * AgentTerminateMode) are canonically defined in agents/runtime/agent-types.ts.
 */

import type {
  ModelConfig,
  RunConfig,
  PromptConfig,
  ToolConfig,
} from '../agents/runtime/agent-types.js';

/**
 * Subagent-only permission mode. NOT a member of the global `ApprovalMode`
 * enum (adding it there would surface it in the session model/approval
 * pickers, where it has no meaning). Valid only on a subagent definition's
 * {@link SubagentConfig.approvalMode}: it resolves to `'default'` run behavior
 * (tool calls require confirmation) and, for an interactive background run,
 * surfaces those confirmations to the parent session instead of auto-denying.
 *
 * 日本語
 * サブエージェント専用の権限モードです。セッションのモデルや承認モードの選択肢に含める意味がないため、グローバルな ApprovalMode 列挙型には追加しません。
 * SubagentConfig.approvalMode だけで有効です。実行時は 'default' と同様にツール呼び出しに確認が必要です。対話セッションでバックグラウンド実行する場合は自動で拒否せず、確認を親セッションへ渡します。
 */
export const BUBBLE_APPROVAL_MODE = 'bubble';

/**
 * Represents the storage level for a subagent configuration.
 * - 'session': Session-level agents provided at runtime, read-only (highest priority)
 * - 'project': Stored in `.qwen/agents/` within the project directory
 * - 'user': Stored in `~/.qwen/agents/` in the user's home directory
 * - 'extension': Provided by an installed extension
 * - 'builtin': Built-in agents embedded in the codebase, always available (lowest priority)
 *
 * 日本語
 * サブエージェント設定の保存階層を表します。
 * - 'session' は実行時に渡すセッション単位の読み取り専用エージェントで、優先度が最も高い階層です。
 * - 'project' はプロジェクト内の .qwen/agents/ に保存します。
 * - 'user' はユーザーのホームディレクトリの ~/.qwen/agents/ に保存します。
 * - 'extension' はインストールした拡張が提供します。
 * - 'builtin' はコードに組み込まれ、常に利用できます。優先度が最も低い階層です。
 */
export type SubagentLevel =
  | 'session'
  | 'project'
  | 'user'
  | 'extension'
  | 'builtin';

/**
 * Declares that a subagent's turn is executed by an external agent process
 * speaking ACP or Codex app-server, rather than the in-process reasoning loop.
 *
 * `parseAgentExecutor` validates this strictly: an unrecognized `kind`, a
 * missing/blank `command`, or a malformed `args` yields `undefined`. The
 * frontmatter loader then **rejects the whole definition** rather than dropping
 * the field — a dropped field would leave the definition running in-process,
 * silently substituting a different agent for the one it asked for. This is a
 * deliberate divergence from the lenient drop used for `mcpServers` and `hooks`.
 *
 * 日本語
 * サブエージェントのターンに ACP または Codex app-server を使う外部プロセスを指定します。指定がなければ、プロセス内の推論ループを使います。
 * parseAgentExecutor は、不明な kind、欠落または空の command、不正な args に対して undefined を返します。その場合、フロントマターのローダーは定義全体を拒否します。フィールドだけを除外すると、要求したエージェントとは別の処理が通知なくプロセス内で実行されるためです。mcpServers や hooks の寛容な読み込みとは扱いを変えています。
 */
export interface SubagentExecutorSpec {
  /** Protocol used by the external executable. （外部実行ファイルが使うプロトコルです。） */
  kind: 'acp' | 'codex';
  /** Executable to run, resolved on PATH. （実行するファイルです。PATH から解決します。） */
  command: string;
  /** Arguments passed to `command`. Omitted when the definition declares none. （command に渡す引数です。定義で指定されていなければ省略します。） */
  args?: string[];
}

/**
 * Core configuration for a subagent as stored in Markdown files.
 * This interface represents the file-based configuration that gets
 * converted to runtime configuration for AgentHeadless.
 *
 * 日本語
 * Markdown ファイルに保存するサブエージェントの基本設定です。
 * このインターフェースで表したファイルベースの設定を、AgentHeadless 用の実行時設定に変換します。
 */
export interface SubagentConfig {
  /** Unique name identifier for the subagent （サブエージェントの一意な名前です。） */
  name: string;

  /** Human-readable description of when and how to use this subagent （このサブエージェントをいつ、どのように使うかを、人が読める形式で説明します。） */
  description: string;

  /**
   * Optional list of tool names that this subagent is allowed to use.
   * If omitted, the subagent inherits all available tools.
   *
   * 日本語
   * このサブエージェントに使用を許可するツール名の一覧です。省略できます。
   * 省略すると、利用可能なすべてのツールを継承します。
   */
  tools?: string[];

  /**
   * Optional list of tool names that this subagent is NOT allowed to use.
   * Applied after the allowlist (`tools`) and MCP bypass. Supports
   * MCP server-level patterns (e.g., "mcp__server" blocks all tools
   * from that server).
   *
   * 日本語
   * サブエージェントに使用を禁止するツール名の一覧です。省略できます。
   * 許可リスト tools と MCP の例外処理を適用した後に判定します。
   * MCP サーバー単位のパターンにも対応します。たとえば "mcp__server" はそのサーバーの全ツールをブロックします。
   */
  disallowedTools?: string[];

  /**
   * Optional permission mode for this subagent.
   * Controls how tool calls are approved during execution.
   * Valid values: 'default', 'plan', 'auto-edit', 'yolo', 'bubble'.
   * If omitted, the resolved mode depends on the parent's mode
   * (permissive parent modes win; otherwise defaults to 'auto-edit').
   *
   * `'bubble'` is a subagent-only mode (not a session-level ApprovalMode):
   * it runs like 'default' (tool calls require confirmation), but when the
   * agent runs in the background in an interactive session, a confirmation
   * it needs is surfaced ("bubbled") to the parent session's UI as a queued
   * approval prompt instead of being auto-denied. Non-interactive sessions
   * (and foreground runs, which prompt inline) treat it as plain 'default'.
   *
   * 日本語
   * このサブエージェントの実行中にツール呼び出しをどう承認するかを制御する任意の権限モードです。
   * 有効な値は 'default'、'plan'、'auto-edit'、'yolo'、'bubble' です。省略した場合は親のモードに依存し、親のモードが寛容ならそれを優先し、それ以外では 'auto-edit' になります。
   * 'bubble' はサブエージェント専用です。'default' と同じようにツール呼び出しに確認が必要です。対話セッションのバックグラウンド実行中は自動で拒否せず、親セッションの UI の承認キューに確認を追加します。非対話セッションと、直接その場で確認するフォアグラウンド実行では、通常の 'default' として扱います。
   */
  approvalMode?: string;

  /**
   * System prompt content that defines the subagent's behavior.
   * Supports ${variable} templating via ContextState.
   *
   * 日本語
   * サブエージェントの挙動を定義するシステムプロンプトの内容です。
   * ContextState による ${variable} のテンプレート展開に対応します。
   */
  systemPrompt: string;

  /** Storage level - determines where the configuration file is stored （設定ファイルの保存先を決める保存階層です。） */
  level: SubagentLevel;

  /** Absolute path to the configuration file. Optional for session subagents. （設定ファイルの絶対パスです。セッションのサブエージェントでは省略できます。） */
  filePath?: string;

  /**
   * Optional model selector.
   * - Omitted or 'inherit': use the main conversation model
   * - 'fast': use the configured fast model when available; supports
   *   authType-qualified fastModel settings and silently inherits otherwise
   * - 'model-id': use the given model with the main conversation authType
   * - 'authType:model-id': use the given authType and model ID
   *
   * 日本語
   * 任意のモデル指定です。
   * - 省略または 'inherit' ならメイン会話のモデルを使います。
   * - 'fast' は利用可能な fastModel を使います。authType 付きの設定にも対応し、設定がなければ通知せず継承します。
   * - 'model-id' はメイン会話の authType で指定されたモデルを使います。
   * - 'authType:model-id' は指定の authType とモデル ID を使います。
   */
  model?: string;

  /**
   * Optional runtime configuration. If not provided, uses defaults.
   * Can specify max_time_minutes and max_turns.
   *
   * 日本語
   * 任意のランタイム設定です。指定しなければ既定値を使います。
   * max_time_minutes と max_turns を指定できます。
   */
  runConfig?: Partial<RunConfig>;

  /**
   * Optional color for runtime display.
   * If 'auto' or omitted, uses automatic color assignment.
   *
   * 日本語
   * 実行時の表示に使う任意の色です。
   * 'auto' または省略時は色を自動で割り当てます。
   */
  color?: string;

  /**
   * When true, this agent defaults to a background task when spawned.
   * An explicit `run_in_background` tool parameter takes precedence.
   *
   * 日本語
   * true にすると、このエージェントの起動は既定でバックグラウンドタスクになります。
   * ツールの明示的な run_in_background 引数を優先します。
   */
  background?: boolean;

  /**
   * Optional Claude-Code-compatible permission mode (`acceptEdits`, `auto`,
   * `bypassPermissions`, `default`, `dontAsk`, `plan`). Carried through from
   * frontmatter for parity with `.claude/agents/*.md` files. At parse time it
   * is normalised to {@link approvalMode} via
   * `claudePermissionModeToApprovalMode()`; if both `permissionMode` and
   * `approvalMode` are present in frontmatter, `approvalMode` wins.
   *
   * 日本語
   * Claude Code 互換の任意の権限モードです。有効な値は acceptEdits、auto、bypassPermissions、default、dontAsk、plan です。
   * .claude/agents/*.md と互換にするため、フロントマターの値を保持します。解析時に claudePermissionModeToApprovalMode() で approvalMode に変換します。両方の指定があれば approvalMode を優先します。
   */
  permissionMode?: string;

  /**
   * Optional maximum number of turns before the agent halts. Positive integer.
   * Top-level promotion of the legacy `runConfig.max_turns` field; when both
   * are set, top-level `maxTurns` wins.
   *
   * 日本語
   * エージェントが停止するまでの最大ターン数です。任意の正の整数です。
   * 従来の runConfig.max_turns を最上位に出したフィールドです。両方を指定した場合は、最上位の maxTurns を優先します。
   */
  maxTurns?: number;

  /**
   * Optional per-agent MCP server overrides. CC 2.1.168 declarative-agent
   * field `mcpServers` (`gS8`); carried verbatim so `.claude/agents/*.md`
   * round-trips. Validated shallowly at parse time (record-of-records shape,
   * see `parseAgentMcpServers`); the per-spec union (`stdio` / `sse` / `http`
   * / ...) is enforced by the runtime MCP loader when the subagent spawns.
   *
   * 日本語
   * エージェント固有の任意の MCP サーバー上書きです。Claude Code 2.1.168 の宣言型エージェント用フィールド mcpServers（gS8）に対応し、.claude/agents/*.md を読み書きしても値を保持します。
   * 解析時はレコードを値に持つレコードか確認します。parseAgentMcpServers を参照してください。stdio、sse、http など個々の仕様の型は、サブエージェント起動時に MCP ローダーが検証します。
   */
  mcpServers?: Record<string, unknown>;

  /**
   * Optional per-agent hook overrides. CC 2.1.168 declarative-agent field
   * `hooks` (`TKO`); carried verbatim so `.claude/agents/*.md` round-trips.
   * Validated shallowly at parse time (record-of-arrays shape, see
   * `parseAgentHooks`); the per-matcher discriminated union is enforced by
   * `SessionHooksManager` when the subagent spawns. Keys are
   * `HookEventName` literals (`PreToolUse`, `PostToolUse`, ...).
   *
   * 日本語
   * エージェント固有の任意のフック上書きです。Claude Code 2.1.168 の宣言型エージェント用フィールド hooks（TKO）に対応し、.claude/agents/*.md を読み書きしても値を保持します。
   * 解析時は配列を値に持つレコードか確認します。parseAgentHooks を参照してください。マッチャーごとの型はサブエージェント起動時に SessionHooksManager が検証します。キーは PreToolUse、PostToolUse などの HookEventName のリテラルです。
   */
  hooks?: Record<string, unknown>;

  /**
   * Optional external executor. When present, the subagent's turn is run by an
   * external agent process instead of the in-process `AgentCore` reasoning
   * loop; `SubagentManager.createAgentHeadless` dispatches to the executor
   * injected via `Config.setExternalAgentExecutor`.
   *
   * Absent (the default) keeps the in-process executor. A definition that
   * declares an executor while none is injected fails loudly rather than
   * silently falling back to in-process.
   *
   * `command` is resolved on PATH. Project-level executors require a trusted
   * workspace. Declared host tool restrictions, MCP servers, hooks and
   * model/provider overrides are unsupported and rejected before spawning.
   *
   * 日本語
   * 任意の外部 executor です。指定すると、サブエージェントのターンを外部エージェントのプロセスで実行します。SubagentManager.createAgentHeadless は Config.setExternalAgentExecutor で渡された executor にディスパッチします。
   * 省略時はプロセス内の AgentCore の推論ループを使います。外部 executor を宣言しても実行器が渡されていなければ、プロセス内実行に切り替えず、明示的に失敗します。
   * command は PATH から解決します。プロジェクト階層の executor には信頼済みのワークスペースが必要です。ホストツールの制限、MCP サーバー、フック、モデルやプロバイダーの上書きは未対応で、起動前に拒否します。
   */
  executor?: SubagentExecutorSpec;

  /** Requires container execution; cannot lower the operator's backend policy. （コンテナー内での実行が必要です。運用者が定めたバックエンドのポリシーを緩和することはできません。） */
  executionBackend?: 'container';

  /**
   * Indicates whether this is a built-in agent.
   * Built-in agents cannot be modified or deleted.
   *
   * 日本語
   * 組み込みエージェントかどうかを示します。
   * 組み込みエージェントは変更や削除ができません。
   */
  readonly isBuiltin?: boolean;

  /**
   * For extension-level subagents: the name of the providing extension
   *
   * 日本語
   * 拡張階層のサブエージェントの場合に、提供元の拡張の名前を示します。
   */
  extensionName?: string;
}

/**
 * Concrete model route a subagent definition's `model:` selector resolves
 * to: the model ID plus the auth type a dedicated ContentGenerator must be
 * created with. Returned by `SubagentManager.resolveSubagentModelRoute`
 * for spawn paths that need the definition's provider route (e.g. Agent
 * Team teammates, #10071).
 *
 * 日本語
 * サブエージェント定義の model: が解決された、具体的なモデルへの経路です。モデル ID と、専用の ContentGenerator の作成に必要な認証種別を含みます。
 * Agent Team のチームメイト（#10071）など、定義に基づくプロバイダーの経路を必要とする起動処理に対し、SubagentManager.resolveSubagentModelRoute が返します。
 */
export interface SubagentModelRoute {
  /** Concrete model ID the selector resolved to. （モデル指定から解決された具体的なモデル ID です。） */
  modelId: string;
  /** Auth type that hosts the model on this route. （この経路でモデルを提供する認証種別です。） */
  authType: string;
}

/**
 * Runtime configuration that converts file-based config to AgentHeadless.
 * This interface maps SubagentConfig to the existing runtime interfaces.
 *
 * 日本語
 * ファイルの設定を AgentHeadless で使うための実行時設定です。
 * SubagentConfig を既存の実行時インターフェースへ対応づけます。
 */
export interface SubagentRuntimeConfig {
  /** Prompt configuration for AgentHeadless （AgentHeadless のプロンプト設定です。） */
  promptConfig: PromptConfig;

  /** Model configuration for AgentHeadless （AgentHeadless のモデル設定です。） */
  modelConfig: ModelConfig;

  /** Runtime execution configuration for AgentHeadless （AgentHeadless の実行時の設定です。） */
  runConfig: RunConfig;

  /** Optional tool configuration for AgentHeadless （AgentHeadless の任意のツール設定です。） */
  toolConfig?: ToolConfig;
}

/**
 * Result of a validation operation on a subagent configuration.
 *
 * 日本語
 * サブエージェント設定の検証結果です。
 */
export interface ValidationResult {
  /** Whether the configuration is valid （設定が有効かどうかを示します。） */
  isValid: boolean;

  /** Array of error messages if validation failed （検証に失敗した場合のエラーメッセージの配列です。） */
  errors: string[];

  /** Array of warning messages (non-blocking issues) （処理を止めない問題についての警告メッセージの配列です。） */
  warnings: string[];
}

/**
 * Options for listing subagents.
 *
 * 日本語
 * サブエージェントを一覧表示する際のオプションです。
 */
export interface ListSubagentsOptions {
  /** Filter by storage level （保存階層で絞り込みます。） */
  level?: SubagentLevel;

  /** Filter by tool availability （ツールの利用可否で絞り込みます。） */
  hasTool?: string;

  /** Sort order for results （結果の並べ替えに使う項目です。） */
  sortBy?: 'name' | 'lastModified' | 'level';

  /** Sort direction （並べ替えの方向です。） */
  sortOrder?: 'asc' | 'desc';

  /** Force refresh from disk, bypassing cache. Defaults to false. （キャッシュを使わずディスクから強制的に再読み込みします。既定は false です。） */
  force?: boolean;
}

/**
 * Options for creating a new subagent.
 *
 * 日本語
 * 新しいサブエージェントを作成する際のオプションです。
 */
export interface CreateSubagentOptions {
  /** Storage level for the new subagent （新しいサブエージェントの保存階層です。） */
  level: SubagentLevel;

  /** Whether to overwrite existing subagent with same name （同じ名前の既存のサブエージェントを上書きするかどうかを指定します。） */
  overwrite?: boolean;

  /** Custom directory path (overrides default level-based path) （独自のディレクトリパスです。保存階層で決まる既定のパスより優先します。） */
  customPath?: string;

  /** Reject the mutation immediately before writing the agent file. （エージェントのファイルを書き込む直前に、変更を拒否できます。） */
  assertCanCommit?: () => void;
}

/**
 * Error thrown when a subagent operation fails.
 *
 * 日本語
 * サブエージェントの操作に失敗したときに投げるエラーです。
 */
export class SubagentError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly subagentName?: string,
  ) {
    super(message);
    this.name = 'SubagentError';
  }
}

/**
 * Error codes for subagent operations.
 *
 * 日本語
 * サブエージェントの操作で使うエラーコードです。
 */
export const SubagentErrorCode = {
  NOT_FOUND: 'NOT_FOUND',
  ALREADY_EXISTS: 'ALREADY_EXISTS',
  INVALID_CONFIG: 'INVALID_CONFIG',
  INVALID_NAME: 'INVALID_NAME',
  FILE_ERROR: 'FILE_ERROR',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  TOOL_NOT_FOUND: 'TOOL_NOT_FOUND',
} as const;

export type SubagentErrorCode =
  (typeof SubagentErrorCode)[keyof typeof SubagentErrorCode];
