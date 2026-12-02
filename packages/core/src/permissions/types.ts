/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The result of a permission evaluation for a tool or command.
 * - 'allow': Auto-approved, no confirmation needed.
 * - 'ask': Requires user confirmation before proceeding.
 * - 'deny': Blocked; will not run.
 * - 'default': No explicit rule matched; falls back to the global approval mode.
 *
 * 日本語
 * ツールまたはコマンドの権限判定の結果です。
 * - 'allow' は自動承認。確認は不要です。
 * - 'ask' は実行前にユーザーの確認が必要です。
 * - 'deny' は拒否。実行しません。
 * - 'default' は明示的なルールに一致せず、全体の承認モードに従います。
 */
export type PermissionDecision = 'allow' | 'ask' | 'deny' | 'default';

/** The type of a permission rule. （権限ルールの種類です。） */
export type RuleType = 'allow' | 'ask' | 'deny';

/** The scope/source of a permission rule. （権限ルールの適用範囲または取得元です。） */
export type RuleScope = 'system' | 'user' | 'workspace' | 'session';

/**
 * The kind of specifier a rule uses, determines which matching algorithm
 * to apply.
 *
 * - 'command': Shell command glob matching (for Bash / run_shell_command)
 * - 'path': File path gitignore-style matching (for Read / Edit / Write tools)
 * - 'domain': Domain matching with `domain:` prefix (for WebFetch)
 * - 'literal': Simple literal equality (fallback for unknown tool types)
 *
 * 日本語
 * ルールが使う指定子の種類で、照合方式を決めます。
 * - 'command' はシェルコマンドのグロブ照合（Bash、run_shell_command）。
 * - 'path' は gitignore 形式のファイルパス照合（Read、Edit、Write）。
 * - 'domain' は `domain:` を先頭に付けるドメイン照合（WebFetch）。
 * - 'literal' は単純な完全一致（未知のツール種別でのフォールバック）。
 */
export type SpecifierKind = 'command' | 'path' | 'domain' | 'literal';

/**
 * A parsed permission rule.
 * Rules have the form "ToolName" or "ToolName(specifier)".
 *
 * Examples:
 *   "Bash"                     → all shell commands
 *   "Bash(git *)"              → shell commands matching glob
 *   "Read(./secrets/**)"       → file reads matching path pattern
 *   "Edit(/src/**\/*.ts)"       → file edits matching path pattern
 *   "WebFetch(domain:x.com)"   → web fetch matching domain
 *   "Agent(model:opus)"        → subagent with model param matching
 *   "mcp__server__tool"        → specific MCP tool
 *
 * 日本語
 * 解析済みの権限ルールです。形式は "ToolName" または "ToolName(specifier)" です。
 *   "Bash" はすべてのシェルコマンドが対象です。
 *   "Bash(git *)" はグロブに合うシェルコマンドが対象です。
 *   "Read(./secrets/**)" はパスのパターンに合うファイルの読み取りが対象です。
 *   "Edit" を使った例では、パスのパターンに合うファイルの編集が対象です。
 *   "WebFetch(domain:x.com)" は指定ドメインのウェブ取得が対象です。
 *   "Agent(model:opus)" は model パラメーターが一致するサブエージェントが対象です。
 *   "mcp__server__tool" は特定の MCP ツールが対象です。
 */
export interface PermissionRule {
  /** The original raw rule string as written in config. （設定に記載した元のルール文字列です。） */
  raw: string;
  /** The canonical tool name or category (e.g. "run_shell_command", "Read", "Edit"). （正規化されたツール名または分類です（例 "run_shell_command"、"Read"、"Edit"）。） */
  toolName: string;
  /**
   * Optional specifier for fine-grained matching.
   * For shell tools: a command pattern (e.g. "git *").
   * For file tools: a path pattern (e.g. "./secrets/**").
   * For WebFetch: a domain pattern (e.g. "domain:example.com").
   * For tool param matching: the plain (non-key:value) part of the specifier.
   *
   * 日本語
   * 細かい条件で照合するための、任意の指定子です。
   * シェルツールではコマンドパターン（例 "git *"）。
   * ファイルツールではパスのパターン（例 "./secrets/**"）。
   * WebFetch ではドメインのパターン（例 "domain:example.com"）。
   * ツールのパラメーターを照合するときは、指定子のうち key:value 形式に該当しない部分を使います。
   */
  specifier?: string;
  /**
   * The kind of specifier, determines matching algorithm.
   * Set automatically during parsing based on the tool name/category.
   *
   * 日本語
   * 照合方式を決める指定子の種類です。解析時にツール名または分類をもとに自動設定されます。
   */
  specifierKind?: SpecifierKind;
  /**
   * Parsed `key:value` parameter matchers extracted from the specifier.
   * When set, `matchesRule` also requires every listed key to be present
   * in the tool's actual input params with a value matching the pattern
   * (supports `*` glob wildcards).
   *
   * Example: rule `Agent(model:opus)` → `[{ key: 'model', valuePattern: 'opus' }]`
   *
   * 日本語
   * 指定子から抽出して解析した `key:value` 形式のパラメーター照合条件です。指定されていれば、`matchesRule` は実際のツール入力にすべてのキーがあり、それぞれの値がパターンに合うことも要求します（グロブの `*` を使用できます）。
   * たとえば `Agent(model:opus)` は `[{ key: 'model', valuePattern: 'opus' }]` になります。
   */
  toolParamMatchers?: Array<{ key: string; valuePattern: string }>;
  /** True if the raw rule was malformed (e.g. unbalanced parens) and should never match. （元のルールの形式が不正で（括弧の対応が取れていない場合など）、どの入力にも一致させるべきでない場合に true です。） */
  invalid?: boolean;
  /**
   * True for a session allow rule granted by repository-controlled
   * configuration — a project skill's `allowedTools` — which is honoured
   * only while the folder is trusted. The rule stays in the session set so
   * that a trust revoked mid-session suspends it (nothing repo-supplied
   * auto-approves in an untrusted folder) and a trust granted again
   * restores it, without any per-skill bookkeeping.
   *
   * 日本語
   * リポジトリ側の設定（プロジェクトのスキルの `allowedTools`）に基づくセッションの許可ルールであれば true です。このルールが有効になるのはフォルダーが信頼されている間に限ります。ルールはセッションの集合に保持され、セッション中に信頼を取り消すと停止し、信頼し直すと復活します。信頼されていないフォルダーでは、リポジトリからの設定による自動承認はありません。スキルごとの管理も不要です。
   */
  trustGated?: boolean;
}

/** A complete set of permission rules organized by type. （種類ごとに整理した権限ルールの全体です。） */
export interface PermissionRuleSet {
  allow: PermissionRule[];
  ask: PermissionRule[];
  deny: PermissionRule[];
}

/**
 * Context for a permission evaluation.
 *
 * Different fields are relevant depending on the tool type:
 * - Shell tools: provide `command`
 * - File tools: provide `filePath`
 * - WebFetch: provide `domain`
 * - Other tools: only `toolName` is needed
 *
 * 日本語
 * 権限を判定する際のコンテキストです。
 * 使用するフィールドはツールの種類によって異なります。
 * - シェルツールでは `command` を指定します。
 * - ファイルツールでは `filePath` を指定します。
 * - WebFetch では `domain` を指定します。
 * - その他のツールでは `toolName` のみ必要です。
 */
export interface PermissionCheckContext {
  /** The canonical tool name being checked. （確認対象となる正規化されたツール名です。） */
  toolName: string;
  /** Historical names that may still appear in persisted rules. （保存されたルールに残っている可能性のある旧名です。） */
  toolAliases?: readonly string[];
  /**
   * The producer-carried MCP identity of the tool being checked, when the
   * registry can supply it. Lets the matcher read the server boundary from
   * the producer instead of re-deriving it from a flattened spelling.
   *
   * 日本語
   * レジストリが提供できる場合に、ツールの提供元が付与した判定対象ツールの MCP 識別情報です。マッチャーは平坦化したツール名から推定せず、提供元の情報からサーバーの境界を識別できます。
   */
  mcpIdentity?: { serverName: string; serverToolName: string };
  /**
   * The shell command being executed (only for Bash / run_shell_command).
   *
   * 日本語
   * 実行するシェルコマンドです（Bash と run_shell_command のみ）。
   */
  command?: string;
  /**
   * Effective working directory for shell-like tools when resolving
   * relative virtual file operations extracted from the command.
   *
   * 日本語
   * シェル系ツールの実効作業ディレクトリです。コマンドから抽出した仮想ファイル操作に相対パスが含まれる場合、これを基準に解決します。
   */
  cwd?: string;
  /**
   * The file path being accessed (only for Read / Edit / Write tools).
   * Should be an absolute path for matching against path patterns.
   *
   * 日本語
   * アクセス対象のファイルパスです（Read、Edit、Write のみ）。パスのパターンとの照合のため、絶対パスを指定します。
   */
  filePath?: string;
  /**
   * The domain being fetched (only for WebFetch).
   *
   * 日本語
   * 取得対象のドメインです（WebFetch のみ）。
   */
  domain?: string;
  /**
   * A generic specifier for literal matching (e.g. skill name for Skill,
   * subagent type for Task/Agent). Used when the rule has a literal
   * specifier that doesn't fall into command/path/domain categories.
   *
   * 日本語
   * 文字列の完全一致に使う汎用の指定子です（Skill のスキル名や Task/Agent のサブエージェントの種類など）。コマンド、パス、ドメインのどれにも該当しない指定子をツールが使う場合に利用します。
   */
  specifier?: string;
  /**
   * Raw tool input parameters, used for `Tool(param:value)` rule matching.
   * Populated by `buildPermissionCheckContext` from the tool invocation args.
   *
   * 日本語
   * ツールに渡す加工前の入力パラメーターです。`Tool(param:value)` 形式のルールの照合に使います。`buildPermissionCheckContext` がツール呼び出しの引数から設定します。
   */
  toolParams?: Record<string, unknown>;
}

/** A rule with its type and source scope, used for listing rules. （ルールの一覧表示に使う、種類と取得元の範囲を付けたルールです。） */
export interface RuleWithSource {
  rule: PermissionRule;
  type: RuleType;
  scope: RuleScope;
}
