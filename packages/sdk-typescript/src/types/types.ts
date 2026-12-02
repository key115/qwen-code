import type {
  PermissionMode,
  PermissionSuggestion,
  SubagentConfig,
  SDKMcpServerConfig,
  AuthType,
} from './protocol.js';
import type { SpawnInfo } from '../utils/cliPath.js';

export type { PermissionMode, AuthType };

export type TransportOptions = {
  pathToQwenExecutable?: string;
  spawnInfo?: SpawnInfo;
  cwd?: string;
  model?: string;
  permissionMode?: PermissionMode;
  env?: Record<string, string>;
  systemPrompt?: string;
  appendSystemPrompt?: string;
  abortController?: AbortController;
  debug?: boolean;
  stderr?: (message: string) => void;
  logLevel?: 'debug' | 'info' | 'warn' | 'error';
  maxSessionTurns?: number;
  coreTools?: string[];
  excludeTools?: string[];
  allowedTools?: string[];
  authType?: AuthType;
  includePartialMessages?: boolean;
  /**
   * Resume the most recent session for the current project.
   * Equivalent to CLI's --continue flag.
   *
   * 日本語
   * 現在のプロジェクトで直近のセッションを再開する。CLI の --continue に相当する。
   * @default false
   */
  continue?: boolean;
  /**
   * Resume a specific session by its ID.
   * Equivalent to CLI's --resume flag.
   * When provided, takes precedence over `continue`.
   *
   * 日本語
   * ID を指定してセッションを再開する。CLI の --resume に相当する。指定すると `continue` より優先される。
   */
  resume?: string;
  /**
   * Session ID to use for this session.
   * Passed to CLI via --session-id to ensure consistent session ID.
   * When resume is provided, this should match the resume ID.
   *
   * 日本語
   * このセッションで使用する ID。SDK と CLI で同じ値を使うため、--session-id で CLI に渡す。
   * resume を指定するときは、再開するセッションの ID と一致させる。
   */
  sessionId?: string;
  forkSession?: boolean;
  maxToolCalls?: number;
  maxSubagentDepth?: number;
  includeDirectories?: string[];
  extraArgs?: string[];
  extensions?: string[];
  allowedMcpServerNames?: string[];
  fallbackModel?: string[];
  proxy?: string;
  sandbox?: boolean;
  safeMode?: boolean;
  insecure?: boolean;
  worktree?: boolean;
  disabledSlashCommands?: string[];
};

export interface QuerySystemPromptPreset {
  type: 'preset';
  preset: 'qwen_code';
  append?: string;
}

export type QuerySystemPrompt = string | QuerySystemPromptPreset;

type ToolInput = Record<string, unknown>;

export type CanUseTool = (
  toolName: string,
  input: ToolInput,
  options: {
    signal: AbortSignal;
    suggestions?: PermissionSuggestion[] | null;
  },
) => Promise<PermissionResult>;

export type PermissionResult =
  | {
      behavior: 'allow';
      updatedInput: ToolInput;
    }
  | {
      behavior: 'deny';
      message: string;
      interrupt?: boolean;
    };

/**
 * OAuth configuration for MCP servers
 *
 * 日本語
 * MCP サーバーの OAuth 設定。
 */
export interface McpOAuthConfig {
  enabled?: boolean;
  clientId?: string;
  clientSecret?: string;
  scopes?: string[];
  redirectUri?: string;
  authorizationUrl?: string;
  tokenUrl?: string;
  audiences?: string[];
  tokenParamName?: string;
  registrationUrl?: string;
}

/**
 * Auth provider type for MCP servers
 *
 * 日本語
 * MCP サーバーで使用する認証プロバイダーの種類。
 */
export type McpAuthProviderType =
  | 'dynamic_discovery'
  | 'google_credentials'
  | 'service_account_impersonation';

/**
 * CLI MCP Server configuration
 *
 * Supports multiple transport types:
 * - stdio: command, args, env, cwd
 * - SSE: url
 * - Streamable HTTP: httpUrl, headers
 * - WebSocket: tcp
 *
 * This interface aligns with MCPServerConfig in @qwen-code/qwen-code-core.
 *
 * 日本語
 * CLI の MCP サーバー設定。
 * 通信方式ごとに次の項目を使う。
 * - 標準入出力（stdio）では command、args、env、cwd。
 * - SSE では url。
 * - Streamable HTTP では httpUrl、headers。
 * - WebSocket では tcp。
 * @qwen-code/qwen-code-core の MCPServerConfig と対応する。
 */
export interface CLIMcpServerConfig {
  // For stdio transport
  //
  // 日本語
  // 標準入出力（stdio）の設定
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  // For SSE transport
  //
  // 日本語
  // SSE の設定
  url?: string;
  // For streamable HTTP transport
  //
  // 日本語
  // Streamable HTTP の設定
  httpUrl?: string;
  headers?: Record<string, string>;
  // For WebSocket transport
  //
  // 日本語
  // WebSocket の設定
  tcp?: string;
  // Common
  //
  // 日本語
  // 各方式に共通する設定
  timeout?: number;
  versionNegotiation?: 'auto' | 'legacy';
  appResourceMaxBytes?: number;
  appResourceTimeoutMs?: number;
  trust?: boolean;
  // Metadata
  //
  // 日本語
  // メタデータ
  description?: string;
  includeTools?: string[];
  excludeTools?: string[];
  extensionName?: string;
  // OAuth configuration
  //
  // 日本語
  // OAuth の設定
  oauth?: McpOAuthConfig;
  authProviderType?: McpAuthProviderType;
  // Service Account Configuration
  //
  // 日本語
  // サービスアカウントの設定
  /** targetAudience format: CLIENT_ID.apps.googleusercontent.com （targetAudience の形式は CLIENT_ID.apps.googleusercontent.com。） */
  targetAudience?: string;
  /** targetServiceAccount format: <service-account-name>@<project-num>.iam.gserviceaccount.com （targetServiceAccount の形式は <service-account-name>@<project-num>.iam.gserviceaccount.com。） */
  targetServiceAccount?: string;
}

/**
 * Unified MCP Server configuration
 *
 * Supports both external MCP servers (stdio/SSE/HTTP/WebSocket) and SDK-embedded MCP servers.
 *
 *
 * 日本語
 * MCP サーバーの共通設定。
 * 外部 MCP サーバー（stdio、SSE、HTTP、WebSocket）と SDK に組み込んだ MCP サーバーのどちらにも使用できる。
 * @example External MCP server (stdio)
 * ```typescript
 * mcpServers: {
 *   'my-server': { command: 'node', args: ['server.js'] }
 * }
 * ```
 *
 * @example External MCP server (SSE)
 * ```typescript
 * mcpServers: {
 *   'remote-server': { url: 'http://localhost:3000/sse' }
 * }
 * ```
 *
 * @example External MCP server (Streamable HTTP)
 * ```typescript
 * mcpServers: {
 *   'http-server': { httpUrl: 'http://localhost:3000/mcp', headers: { 'Authorization': 'Bearer token' } }
 * }
 * ```
 *
 * @example SDK MCP server
 * ```typescript
 * const server = createSdkMcpServer('weather', '1.0.0', [weatherTool]);
 * mcpServers: {
 *   'weather': { type: 'sdk', name: 'weather', instance: server }
 * }
 * ```
 */
export type McpServerConfig = CLIMcpServerConfig | SDKMcpServerConfig;

export type EffortTier = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface EffortOverride {
  source: 'extra_body' | 'samplingParams';
  field: 'enable_thinking' | 'reasoning_effort' | 'thinking_budget';
}

export interface WorkflowModeState {
  requested: boolean;
  available: boolean;
  effective: boolean;
  reason?: string;
}

export interface EffortStatus {
  applied: boolean;
  override: EffortOverride | null;
  /**
   * Human-readable reason assembled by the CLI for why the effort was not
   * applied. Absent when the CLI predates this field or the effort applied;
   * derive a fallback from `applied`/`override` when missing.
   *
   * 日本語
   * 要求した推論レベルを適用しなかった理由を CLI が文章で返す。
   * レベルを適用した場合や、このフィールドがない旧版の CLI では省略される。その場合は `applied` と `override` を基に案内する。
   */
  reason?: string;
}

/**
 * Type guard to check if a config is an SDK MCP server
 *
 * 日本語
 * SDK に組み込んだ MCP サーバーの設定かどうかを判定する型ガード。
 */
export function isSdkMcpServerConfig(
  config: McpServerConfig,
): config is SDKMcpServerConfig {
  return 'type' in config && config.type === 'sdk';
}

/**
 * Configuration options for creating a query session with the Qwen CLI.
 *
 * 日本語
 * Qwen CLI で問い合わせ用のセッションを作成するときの設定。
 */
export interface QueryOptions {
  /**
   * The working directory for the query session.
   * This determines the context in which file operations and commands are executed.
   *
   * 日本語
   * セッションの作業ディレクトリ。ファイル操作やコマンドはここを基準に実行される。
   * @default process.cwd()
   */
  cwd?: string;

  /**
   * The AI model to use for the query session.
   * This takes precedence over the environment variables `OPENAI_MODEL` and `QWEN_MODEL`
   *
   * 日本語
   * セッションで使用する AI モデル。この値は環境変数 `OPENAI_MODEL` と `QWEN_MODEL` より優先される。
   * @example 'qwen-max', 'qwen-plus', 'qwen-turbo'
   */
  model?: string;

  /**
   * Path to the Qwen CLI executable.
   *
   * If not provided, the SDK automatically uses the bundled CLI included in the package.
   *
   * Supports multiple formats:
   * - Command name (no path separators): `'qwen'` -> executes from PATH
   * - JavaScript file: `'/path/to/cli.js'` -> uses Node.js (or Bun if running under Bun)
   * - TypeScript file: `'/path/to/index.ts'` -> uses tsx if available (silent support for dev/debug)
   * - Native binary: `'/path/to/qwen'` -> executes directly
   *
   * Runtime detection:
   * - `.js/.mjs/.cjs` files: Node.js (or Bun if running under Bun)
   * - `.ts/.tsx` files: tsx if available, otherwise treated as native
   * - Command names: executed directly from PATH
   * - Other files: executed as native binaries
   *
   *
   * 日本語
   * Qwen CLI の実行ファイルのパス。省略すると SDK パッケージに同梱された CLI を使う。
   * - パス区切りを含まないコマンド名（`'qwen'` など）は PATH から直接実行する。
   * - JavaScript ファイル（`'/path/to/cli.js'` など）は Node.js、Bun 環境では Bun で実行する。対象の拡張子は .js、.mjs、.cjs。
   * - TypeScript ファイル（`'/path/to/index.ts'` などの .ts、.tsx）は開発・デバッグ用に tsx があれば自動で使い、
   *   なければネイティブ実行ファイルとして扱う。
   * - ネイティブ実行ファイル（`'/path/to/qwen'` など）と、それ以外のファイルは直接実行する。
   * @example '/path/to/cli.js'
   * @example 'qwen'
   * @example './packages/cli/index.ts'
   */
  pathToQwenExecutable?: string;

  /**
   * Environment variables to pass to the Qwen CLI process.
   * These variables will be merged with the current process environment.
   *
   * 日本語
   * Qwen CLI のプロセスに渡す環境変数。現在のプロセスの環境変数と合わせて渡す。
   */
  env?: Record<string, string>;

  /**
   * System prompt configuration for the Qwen CLI session.
   *
   * - `string`: fully overrides the main session system prompt
   * - `{ type: 'preset', preset: 'qwen_code', append?: string }`:
   *   uses Qwen Code's built-in prompt as the base and optionally appends extra
   *   instructions for the main session
   *
   * 日本語
   * Qwen CLI セッションのシステムプロンプトを指定する。
   * - `string` はメインセッションのシステムプロンプト全体を置き換える。
   * - `{ type: 'preset', preset: 'qwen_code', append?: string }` は Qwen Code の組み込みプロンプトを使い、
   *   必要に応じてメインセッションへの指示を末尾に追加する。
   */
  systemPrompt?: QuerySystemPrompt;

  /**
   * Permission mode controlling how the SDK handles tool execution approval.
   *
   * - 'default': Write tools are denied unless approved via `canUseTool` callback or in `allowedTools`.
   *   Read-only tools execute without confirmation.
   * - 'plan': Blocks all write tools, instructing AI to present a plan first.
   *   Read-only tools execute normally.
   * - 'auto-edit': Auto-approve edit tools (edit, write_file) while other tools require confirmation.
   * - 'auto': An LLM classifier evaluates each tool call and auto-approves
   *   safe ones / blocks risky ones. Fail-closed: classifier outages route
   *   the call to manual approval. Best for long autonomous sessions in
   *   trusted projects. See `docs/users/features/auto-mode.md`.
   * - 'yolo': All tools execute automatically without confirmation.
   *
   * **Priority Chain (highest to lowest):**
   * 1. `excludeTools` - Blocks tools completely (returns permission error)
   * 2. `permissionMode: 'plan'` - Blocks non-read-only tools (except exit_plan_mode)
   * 3. `permissionMode: 'yolo'` - Auto-approves all tools
   * 4. `allowedTools` - Auto-approves matching tools
   * 5. `permissionMode: 'auto'` - Classifier-mediated approval for the rest
   * 6. `canUseTool` callback - Custom approval logic
   * 7. Default behavior - Auto-deny in SDK mode
   *
   *
   * 日本語
   * SDK がツールの実行を承認する方法を決める権限モード。
   * - 'default' では、書き込みは `canUseTool` コールバックまたは `allowedTools` で許可した場合に実行できる。
   *   読み取り専用のツールは確認なしで実行する。
   * - 'plan' では書き込みを禁止し、AI にまず計画を提示するよう求める。読み取り専用のツールは使える。
   * - 'auto-edit' では編集ツール（edit、write_file）を自動承認し、ほかの確認が必要なツールは個別に判断する。
   * - 'auto' では LLM による分類器が呼び出しごとに診断し、安全なものは承認し、危険なものはブロックする。
   *   分類器を利用できないときは手動承認に切り替える。信頼できるプロジェクトでの長時間の自律作業向け。
   *   詳細は `docs/users/features/auto-mode.md` を参照。
   * - 'yolo' では確認なしでツールを自動実行する。
   * **判定の優先順位（上から順）**
   * 1. `excludeTools` に該当するツールは権限エラーになる。
   * 2. `permissionMode: 'plan'` は exit_plan_mode を除く、読み取り専用でないツールをブロックする。
   * 3. `permissionMode: 'yolo'` はツールを自動承認する。
   * 4. `allowedTools` は一致したツールを自動承認する。
   * 5. `permissionMode: 'auto'` は残りの呼び出しを分類器で判定する。
   * 6. `canUseTool` のコールバックで個別に判断する。
   * 7. 以上で承認されなかった場合、SDK モードでは拒否する。
   * @default 'default'
   * @see canUseTool For custom permission handling
   * @see allowedTools For auto-approving specific tools
   * @see excludeTools For blocking specific tools
   */
  permissionMode?: PermissionMode;

  /**
   * Custom permission handler for tool execution approval.
   *
   * This callback is invoked when a tool requires confirmation and allows you to
   * programmatically approve or deny execution. It acts as a fallback after
   * `allowedTools` check but before default denial.
   *
   * **When is this called?**
   * - Only for tools requiring confirmation (write operations, shell commands, etc.)
   * - After `excludeTools` and `allowedTools` checks
   * - Not called in 'yolo' mode or 'plan' mode
   * - Not called for tools already in `allowedTools`
   *
   * **Usage with permissionMode:**
   * - 'default': Invoked for all write tools not in `allowedTools`; if not provided, auto-denied.
   * - 'auto-edit': Invoked for non-edit tools (edit/write_file auto-approved); if not provided, auto-denied.
   * - 'plan': Not invoked; write tools are blocked by plan mode.
   * - 'yolo': Not invoked; all tools auto-approved.
   *
   *
   * 日本語
   * ツールの実行をプログラムから許可または拒否するためのコールバック。
   * 書き込みやシェルコマンドなど確認が必要な呼び出しで、`excludeTools` と `allowedTools` の判定後、
   * 既定の拒否を返す前に使う。
   * - 'default' では、`allowedTools` に含まれない書き込みツールに対して呼ばれる。コールバックを省略すると拒否する。
   * - 'auto-edit' では edit と write_file を自動承認し、それ以外で確認が必要な呼び出しをコールバックに渡す。
   *   コールバックを省略すると拒否する。
   * - 'plan' では書き込みツールがブロックされるため呼ばれない。
   * - 'yolo' では自動承認されるため呼ばれない。
   * - `allowedTools` で承認済みのツールについては呼ばれない。
   * @see allowedTools For auto-approving tools without callback
   */
  canUseTool?: CanUseTool;

  /**
   * MCP (Model Context Protocol) servers to connect to.
   *
   * Supports both external MCP servers and SDK-embedded MCP servers:
   *
   * **External MCP servers** - Run in separate processes, connected via stdio/SSE/HTTP:
   * ```typescript
   * mcpServers: {
   *   'stdio-server': { command: 'node', args: ['server.js'], env: { PORT: '3000' } },
   *   'sse-server': { url: 'http://localhost:3000/sse' },
   *   'http-server': { httpUrl: 'http://localhost:3000/mcp' }
   * }
   * ```
   *
   * **SDK MCP servers** - Run in the SDK process, connected via in-memory transport:
   * ```typescript
   * const myTool = tool({
   *   name: 'my_tool',
   *   description: 'My custom tool',
   *   inputSchema: { type: 'object', properties: { input: { type: 'string' } } },
   *   handler: async (input) => ({ result: input.input.toUpperCase() }),
   * });
   *
   * const server = createSdkMcpServer('my-server', '1.0.0', [myTool]);
   *
   * mcpServers: {
   *   'my-server': { type: 'sdk', name: 'my-server', instance: server }
   * }
   * ```
   *
   * 日本語
   * 接続する MCP（Model Context Protocol）サーバーの設定。
   * **外部 MCP サーバー**は別のプロセスで実行し、stdio、SSE、HTTP で接続する。
   * **SDK に組み込んだ MCP サーバー**は SDK プロセス内で実行し、メモリ内のトランスポートで接続する。
   */
  mcpServers?: Record<string, McpServerConfig>;

  /**
   * AbortController to cancel the query session.
   * Call abortController.abort() to terminate the session and cleanup resources.
   * Remember to handle the AbortError when the session is aborted.
   *
   * 日本語
   * セッションをキャンセルする AbortController。abortController.abort() を呼ぶとセッションを終了してリソースを解放する。
   * 呼び出し側では中断時の AbortError を処理する。
   */
  abortController?: AbortController;

  /**
   * Enable debug mode for verbose logging.
   * When true, additional diagnostic information will be output.
   * Use this with `logLevel` to control the verbosity of the logs.
   *
   * 日本語
   * 詳細な診断情報を記録するデバッグモード。`logLevel` と併用してログの詳しさを調整できる。
   * @default false
   */
  debug?: boolean;

  /**
   * Custom handler for stderr output from the Qwen CLI process.
   * Use this to capture and process error messages or diagnostic output.
   *
   * 日本語
   * Qwen CLI プロセスの標準エラー出力を受け取るハンドラー。エラーや診断情報の収集・処理に使う。
   */
  stderr?: (message: string) => void;

  /**
   * Logging level for the SDK.
   * Controls the verbosity of log messages output by the SDK.
   *
   * 日本語
   * SDK が出力するログのレベル。記録するメッセージの詳しさを指定する。
   * @default 'error'
   */
  logLevel?: 'debug' | 'info' | 'warn' | 'error';

  /**
   * Maximum number of conversation turns before the session automatically terminates.
   * A turn consists of a user message and an assistant response.
   *
   * 日本語
   * セッションを自動終了するまでの会話の最大ターン数。ユーザーのメッセージ 1 件とそれに対するアシスタントの応答で 1 ターンと数える。
   * @default -1 (unlimited)
   */
  maxSessionTurns?: number;

  /**
   * Uses the legacy `coreTools` / CLI `--core-tools` allowlist semantics.
   * If specified, only matching core tools are registered for the session
   * (non-core built-ins such as `send_message` are unaffected). It is the
   * only allowlist-style knob that restricts built-in tool registration;
   * a whole-tool `permissions.deny` rule (and `tools.disabled`) also
   * removes a tool from the registry, while a deny rule carrying a
   * specifier (such as `Bash(rm *)`) only denies matching invocations at
   * runtime. MCP tools are exempt from deny-based removal — hide them with
   * the per-server `excludeTools` / `tools.disabled` filters instead.
   * Separately, `tools.eager` in settings.json (requires restart) selects
   * which eager-by-default tool schemas remain eligible for the initial
   * model request. Unlisted non-exempt tools are demoted to deferred and stay
   * reachable through `tool_search` + `tool_call` while both bridge tools are
   * registered; when either is unregistered (`tools.toolSearch.enabled: false`
   * denies both; a `tool_search` or `tool_call` deny rule, or a
   * `tools.disabled` entry removes one) the
   * demoted tools that remain hidden are not offered to the model and cannot
   * be reached through the bridge for that session, and a warning is
   * written to the CLI process's stderr. The SDK forwards it only when
   * stderr is piped (`debug: true` or a `stderr` handler) and the effective
   * log level is `debug`: either leave `logLevel` unset with `debug: true`,
   * or set `logLevel: 'debug'` together with `debug: true` or a `stderr`
   * handler. An explicit higher `logLevel` overrides `debug: true`;
   * they stay registered, so a direct call by their own name is still
   * evaluated and approved normally — except tools also listed in
   * `tools.visible`, which
   * are declared upfront, and sessions whose live history contains a
   * direct call to a still-hidden demoted tool, which any tool-set
   * refresh (resume, MCP discovery, the first plan-mode entry in a
   * session, a subagent definition change) re-declares.
   * These bridge and warning rules describe direct tool mode. CodeModeOnly
   * discovers deferred schemas through top-level tool_search and invokes them
   * through exec. It skips deferred preload and startup catalogs; tools.eager
   * also reduces the initial exec description. When search is unavailable in
   * the current scope, exec includes all allowed tool signatures.
   * Tools already deferred by default remain
   * on demand even when listed; `tools.visible` surfaces one at startup. The
   * allowlist does not affect MCP tools, the `--json-schema`
   * `structured_output` contract, plan-mode lifecycle tools, `task_stop`,
   * `tool_search`, `tool_call`, or the `computer_use__*` family
   * (#9827, #10075). `permissions.allow` plays no part in this — it is pure
   * auto-approval and never removes or hides a tool. Aliases like
   * 'Read', 'Edit', and 'Bash' also work but resolve to single tools.
   * Specifiers like 'Bash(git *)' are stripped; `coreTools` restricts
   * tool registration, not invocation.
   *
   * 日本語
   * 従来の `coreTools`（CLI の `--core-tools`）と同じく、登録するコアツールを制限する。
   * 一致したコアツールだけをセッションに登録し、`send_message` などコア以外の組み込みツールには影響しない。
   * 組み込みツールの登録を制限できる許可リスト形式の設定はこれだけである。
   * ツール全体を対象にした `permissions.deny` や `tools.disabled` も登録から除外する。
   * 一方、`Bash(rm *)` のように条件を付けた拒否ルールは、実行時に一致した呼び出しだけを拒否する。
   * MCP ツールの登録はこの拒否ルールの対象外で、非表示にするにはサーバーごとの `excludeTools` または `tools.disabled`
   * を使う。
   *
   * settings.json の `tools.eager` は、通常は起動時から公開する組み込みツールのうち、
   * 最初のモデル要求に定義を含める候補を選ぶ。変更には再起動が必要。
   * リスト外で例外に当たらないものは遅延読み込みになり、`tool_search` と `tool_call` の両方が登録されていれば、
   * その経路で検索・実行できる。`tools.toolSearch.enabled: false` は両方を無効にする。
   * どちらかを対象とする拒否ルールや `tools.disabled` の指定でも該当するツールの登録が外れる。
   * 一方でも使えない場合、引き続き非表示のツールはそのセッションでモデルに提示されず、この経路からは呼び出せない。
   * CLI は警告を標準エラー出力に書き込む。SDK は、標準エラー出力をパイプで受け取り（`debug: true` または `stderr`
   * ハンドラー）、実効ログレベルが `debug` の場合に転送する。
   * `debug: true` で `logLevel` を省略するか、`debug: true` または `stderr` ハンドラーとともに `logLevel: 'debug'`
   * を指定する。明示した上位の `logLevel` は `debug: true` に優先する。
   *
   * 遅延読み込みになっても登録は残るため、名前で直接呼び出せば通常の権限判定を受ける。
   * `tools.visible` に含まれるツールは最初から公開される。
   * 非表示のツールを直接呼び出した履歴が現行セッションにあれば、ツール一覧の更新時（再開、MCP の検出、
   * セッションでの初回のプランモード移行、サブエージェント定義の変更）に、該当するツールを再び公開する。
   *
   * ここまでの検索経路と警告は直接ツールモードの動作である。
   * CodeModeOnly ではトップレベルの tool_search で遅延読み込みの定義を探し、exec で呼び出す。
   * 遅延ツールの事前読み込みと起動時の一覧生成は行わない。tools.eager は最初の exec の説明も短くする。
   * 現在のスコープで検索できない場合は、許可されたすべてのツールのシグネチャを exec に含める。
   *
   * もともと遅延読み込みのツールは、リストに加えても必要時に読み込む。`tools.visible` に指定すれば起動時から提示できる。
   * この許可リストは MCP ツール、`--json-schema` の `structured_output`、プランモードの開始・終了に必要なツール、
   * `task_stop`、`tool_search`、`tool_call`、`computer_use__*` には影響しない（#9827、#10075）。
   * `permissions.allow` は自動承認のための設定で、登録の解除や非表示には使われない。
   * 'Read'、'Edit'、'Bash' の別名はそれぞれ一つのツールに対応する。'Bash(git *)' のような指定の条件部分は取り除く。
   * `coreTools` が制限する単位はツールの登録である。
   * @example ['read_file', 'edit', 'run_shell_command']
   */
  coreTools?: string[];

  /**
   * Equivalent to `permissions.deny` in settings.json.
   * List of tools to exclude from the session.
   *
   * **Behavior:**
   * - Excluded tools return a permission error immediately when invoked
   * - Takes highest priority - overrides all other permission settings
   * - Tools will not be available to the AI, even if in `coreTools` or `allowedTools`
   *
   * **Pattern matching:**
   * - Tool name: `'write_file'`
   * - Shell command prefix: `'Bash(rm *)'`
   * - Path patterns: `'Read(.env)'`, `'Edit(/src/**)'`
   *
   *
   * 日本語
   * セッションで除外するツール。settings.json の `permissions.deny` に相当する。
   * 除外したツールへの呼び出しは即座に権限エラーになる。
   * ほかの権限設定より優先され、`coreTools` や `allowedTools` に含まれていても AI は利用できない。
   * ツール名（`'write_file'`）、シェルコマンドの接頭辞（`'Bash(rm *)'`）、パスのパターン（`'Read(.env)'`、`'Edit(/src/**)'`）を指定できる。
   * @example ['Bash(rm *)', 'Read(.env)', 'Edit(/secrets/**)']
   * @see allowedTools For allowing specific tools
   */
  excludeTools?: string[];

  /**
   * Equivalent to `permissions.allow` in settings.json for auto-approval.
   * List of tools that are allowed to run without confirmation.
   *
   * **Behavior:**
   * - Matching tools bypass `canUseTool` callback and execute automatically
   * - Only applies when tool requires confirmation (write operations, shell commands)
   * - Checked after `excludeTools` but before `canUseTool` callback
   * - Does not override `permissionMode: 'plan'` (plan mode blocks all write tools)
   * - Has no effect in `permissionMode: 'yolo'` (already auto-approved)
   * - Does NOT restrict tool registration: this parameter maps to the CLI
   *   `--allowed-tools` flag and is pure auto-approval, as is
   *   `permissions.allow` in settings.json (#10075). To keep unlisted
   *   eager-by-default built-in schemas out of the initial model request, set
   *   `tools.eager` in settings.json (requires restart); tools omitted there
   *   are demoted to deferred — still registered and reachable through
   *   `tool_search` + `tool_call` while both bridge tools are registered;
   *   when either is unregistered (`tools.toolSearch.enabled: false` denies
   *   both; a `tool_search` or `tool_call` deny rule, or a
   *   `tools.disabled` entry removes one) the
   *   demoted tools that remain hidden are not offered to the model and cannot
   *   be reached through the bridge for that session, and a warning is
   *   written to the CLI process's stderr. The SDK forwards it only when
   *   stderr is piped (`debug: true` or a `stderr` handler) and the effective
   *   log level is `debug`: either leave `logLevel` unset with `debug: true`,
   *   or set `logLevel: 'debug'` together with `debug: true` or a `stderr`
   *   handler. An explicit higher `logLevel` overrides `debug: true`;
   *   they stay registered, so a direct call by their own name is still
   *   evaluated and approved normally — except tools also listed in
   *   `tools.visible`,
   *   which are declared upfront, and sessions whose live history
   *   contains a direct call to a still-hidden demoted tool, which any
   *   tool-set refresh (resume, MCP discovery, the first plan-mode
   *   entry in a session, a subagent definition change) re-declares (#9827).
   *   These bridge and warning rules describe direct tool mode. CodeModeOnly
   *   discovers deferred schemas through top-level tool_search and invokes
   *   them through exec. It skips deferred preload and startup catalogs;
   *   tools.eager also reduces the initial exec description. When search is
   *   unavailable in the current scope, exec includes all allowed tool
   *   signatures.
   *
   * **Pattern matching:**
   * - Tool name: `'write_file'`
   * - Shell command prefix: `'Bash(git status)'`
   * - Path patterns: `'Read(.env)'`, `'Edit(/src/**)'`
   *
   * **Use cases:**
   * - Auto-approve safe shell commands: `['Bash(git status)', 'Bash(ls)']`
   * - Auto-approve specific tools: `['write_file', 'edit']`
   * - Combine with `permissionMode: 'default'` to selectively auto-approve tools
   *
   *
   * 日本語
   * 確認なしで実行を許可するツール。settings.json の `permissions.allow` に相当する。
   * 書き込みやシェルコマンドなど確認が必要な呼び出しでは、`excludeTools` の判定後、`canUseTool` の呼び出し前に照合する。
   * 一致すればコールバックを呼ばずに自動承認する。`permissionMode: 'plan'` の書き込み禁止は解除できない。
   * `permissionMode: 'yolo'` ではすでに自動承認される。
   * この項目は CLI の `--allowed-tools` に渡され、`permissions.allow` と同じく承認だけを制御する（#10075）。
   * settings.json の `tools.eager` は、通常は起動時から公開する組み込みツールのうち、
   * 最初のモデル要求に定義を含める候補を選ぶ。変更には再起動が必要。
   * リスト外で例外に当たらないものは遅延読み込みになり、`tool_search` と `tool_call` の両方が登録されていれば、
   * その経路で検索・実行できる。`tools.toolSearch.enabled: false` は両方を無効にする。
   * どちらかを対象とする拒否ルールや `tools.disabled` の指定でも該当するツールの登録が外れる。
   * 一方でも使えない場合、引き続き非表示のツールはそのセッションでモデルに提示されず、この経路からは呼び出せない。
   * CLI は警告を標準エラー出力に書き込む。SDK は、標準エラー出力をパイプで受け取り（`debug: true` または `stderr`
   * ハンドラー）、実効ログレベルが `debug` の場合に転送する。
   * `debug: true` で `logLevel` を省略するか、`debug: true` または `stderr` ハンドラーとともに `logLevel: 'debug'`
   * を指定する。明示した上位の `logLevel` は `debug: true` に優先する。
   * 遅延読み込みになっても登録は残るため、名前で直接呼び出せば通常の権限判定を受ける。
   * `tools.visible` に含まれるツールは最初から公開される。
   * 非表示のツールを直接呼び出した履歴が現行セッションにあれば、ツール一覧の更新時（再開、MCP の検出、
   * セッションでの初回のプランモード移行、サブエージェント定義の変更）に、該当するツールを再び公開する。
   * ここまでの検索経路と警告は直接ツールモードの動作である。
   * CodeModeOnly ではトップレベルの tool_search で遅延読み込みの定義を探し、exec で呼び出す。
   * 遅延ツールの事前読み込みと起動時の一覧生成は行わない。tools.eager は最初の exec の説明も短くする。
   * 現在のスコープで検索できない場合は、許可されたすべてのツールのシグネチャを exec に含める。（#9827）
   * ツール名（`'write_file'`）、シェルコマンドの接頭辞（`'Bash(git status)'`）、パスのパターン（`'Read(.env)'`、
   * `'Edit(/src/**)'`）で照合する。たとえば `['Bash(git status)', 'Bash(ls)']` で特定のシェルコマンド、
   * `['write_file', 'edit']` で特定のツールを自動承認できる。
   * `permissionMode: 'default'` と組み合わせれば、該当する操作だけを自動承認できる。
   * @example ['Read', 'Bash(git status)', 'Bash(npm test)']
   * @see canUseTool For custom approval logic
   * @see excludeTools For blocking specific tools
   */
  allowedTools?: string[];

  /**
   * Authentication type for the AI service.
   * - 'openai': Use OpenAI-compatible authentication
   * - 'anthropic': Use Anthropic-compatible authentication
   * - 'qwen-oauth': Legacy Qwen OAuth authentication
   * - 'gemini': Use Gemini authentication
   * - 'vertex-ai': Use Vertex AI authentication
   *
   * 日本語
   * AI サービスで使用する認証方式。
   * - 'openai' は OpenAI 互換の認証。
   * - 'anthropic' は Anthropic 互換の認証。
   * - 'qwen-oauth' は従来の Qwen OAuth 認証。
   * - 'gemini' は Gemini 認証。
   * - 'vertex-ai' は Vertex AI 認証。
   */
  authType?: AuthType;

  /**
   * Configuration for subagents that can be invoked during the session.
   * Subagents are specialized AI agents that can handle specific tasks or domains.
   * The invocation is marked as a `task` tool use with the name of agent and a tool_use_id.
   * The tool use of these agent is marked with the parent_tool_use_id of the `task` tool use.
   *
   * 日本語
   * セッションから呼び出すサブエージェントの設定。各サブエージェントは、特定の作業や分野を担当する。
   * 起動はエージェント名と tool_use_id を持つ `task` ツール呼び出しとして記録する。
   * サブエージェント自身が呼ぶツールには、その `task` のツール呼び出し ID が parent_tool_use_id として付く。
   */
  agents?: SubagentConfig[];

  /**
   * Initial reasoning effort tier requested at session start.
   *
   * Controls the depth of model reasoning/thinking. Higher tiers produce more
   * thorough reasoning at the cost of latency and tokens. Provider adapters
   * clamp the tier to what the active model supports.
   *
   * - `'low'`: Minimal reasoning, fastest responses
   * - `'medium'`: Balanced reasoning and speed
   * - `'high'`: More thorough reasoning
   * - `'xhigh'`: Extended reasoning for complex tasks
   * - `'max'`: Maximum reasoning depth
   *
   * Use {@link Query.setEffort} to change the tier at runtime.
   *
   * 日本語
   * セッション開始時に要求する推論レベル。高いレベルほど時間とトークンを使って詳しく検討する。
   * プロバイダーのアダプターが、使用中のモデルが対応する範囲に収める。
   * - `'low'` は最小限の推論で、最も速い。
   * - `'medium'` は推論の深さと応答の速さのバランスをとる。
   * - `'high'` はより詳しく推論する。
   * - `'xhigh'` は複雑な問題の分析に適している。
   * - `'max'` は最も深く推論する。
   * 実行中に変更するには {@link Query.setEffort} を使う。
   */
  effort?: EffortTier;

  /** Initial durable session choice. Omit to keep the restored value. （セッションに保存する設定の初期値。省略すると復元済みの値を使う。） */
  workflowMode?: boolean;

  /**
   * Include partial messages in the response stream.
   * When true, the SDK will emit incomplete messages as they are being generated,
   * allowing for real-time streaming of the AI's response.
   *
   * 日本語
   * 応答ストリームに生成途中のメッセージを含める。有効にすると、AI の応答を生成中から受け取れる。
   * @default false
   */
  includePartialMessages?: boolean;

  /**
   * Resume a previous session by providing its session ID.
   * This is equivalent to using the `--resume` flag in the Qwen CLI.
   *
   * 日本語
   * 指定した ID のセッションを再開する。Qwen CLI の `--resume` に相当する。
   * @example '123e4567-e89b-12d3-a456-426614174000'
   */
  resume?: string;

  /**
   * Specify a session ID for the new session.
   * This ensures the SDK and CLI use the same session ID without resuming a previous session.
   * Equivalent to CLI's `--session-id` flag.
   *
   * 日本語
   * 新規セッションの ID を指定する。既存セッションを再開せず、SDK と CLI で同じ ID を使う。CLI の `--session-id` に相当する。
   * @example '123e4567-e89b-12d3-a456-426614174000'
   */
  sessionId?: string;

  /**
   * Fork from an existing session instead of starting fresh.
   * Equivalent to CLI's `--fork-session` flag.
   *
   * 日本語
   * 既存のセッションから分岐して開始する。CLI の `--fork-session` に相当する。
   * @default false
   */
  forkSession?: boolean;

  /**
   * Maximum cumulative tool calls. -1 means no limit.
   * Equivalent to CLI's `--max-tool-calls` flag.
   *
   * 日本語
   * ツール呼び出しの累計上限。-1 は無制限。CLI の `--max-tool-calls` に相当する。
   */
  maxToolCalls?: number;

  /**
   * Maximum nesting depth for sub-agents (1-100).
   * Equivalent to CLI's `--max-subagent-depth` flag.
   *
   * 日本語
   * サブエージェントのネストの深さの上限（1～100）。CLI の `--max-subagent-depth` に相当する。
   */
  maxSubagentDepth?: number;

  /**
   * Additional directories to include in the workspace.
   * Equivalent to CLI's `--include-directories` flag.
   *
   * 日本語
   * ワークスペースに追加するディレクトリ。CLI の `--include-directories` に相当する。
   */
  includeDirectories?: string[];

  /**
   * Additional CLI arguments to pass through directly.
   * Cannot contain SDK-managed or security-sensitive flags (e.g. `--model`,
   * `--auth-type`, `--approval-mode`, `--insecure`, `--dangerously-skip-permissions`).
   *
   * 日本語
   * CLI に直接渡す追加の引数。`--model`、`--auth-type`、`--approval-mode`、`--insecure`、`--dangerously-skip-permissions`
   * など、SDK が管理するフラグやセキュリティに関わるフラグは指定できない。
   */
  extraArgs?: string[];

  /**
   * Extensions to enable for this session.
   * Equivalent to CLI's `--extensions` flag.
   *
   * 日本語
   * セッションで有効にする拡張機能。CLI の `--extensions` に相当する。
   */
  extensions?: string[];

  /**
   * Whitelist of MCP server names to allow.
   * Equivalent to CLI's `--allowed-mcp-server-names` flag.
   *
   * 日本語
   * 接続を許可する MCP サーバー名の一覧。CLI の `--allowed-mcp-server-names` に相当する。
   */
  allowedMcpServerNames?: string[];

  /**
   * Fallback model(s) for capacity errors (429/503/529).
   * Up to 3 models, tried in order when the primary model is unavailable.
   *
   * 日本語
   * 容量不足などのエラー（429、503、529）が発生したときに使う代替モデル。主モデルを利用できない場合、指定順に最大 3 モデルを試す。
   */
  fallbackModel?: string[];

  /**
   * Proxy URL for the Qwen CLI process.
   *
   * 日本語
   * Qwen CLI プロセスのプロキシ URL。
   * @deprecated Use the "proxy" setting in settings.json instead.
   *
   * settings.json の "proxy" 設定を使用する。
   */
  proxy?: string;

  /**
   * Run in sandbox mode.
   * Equivalent to CLI's `--sandbox` flag.
   *
   * 日本語
   * サンドボックスで実行する。CLI の `--sandbox` に相当する。
   * @default false
   */
  sandbox?: boolean;

  /**
   * Disable all customizations for troubleshooting.
   * Equivalent to CLI's `--safe-mode` flag.
   *
   * 日本語
   * 問題の調査にあたり、すべてのカスタマイズを無効にする。CLI の `--safe-mode` に相当する。
   * @default false
   */
  safeMode?: boolean;

  /**
   * Skip TLS certificate verification for API connections.
   * Equivalent to CLI's `--insecure` flag.
   *
   * 日本語
   * API 接続時の TLS 証明書の検証を省略する。CLI の `--insecure` に相当する。
   * @default false
   */
  insecure?: boolean;

  /**
   * Enable Git worktree mode.
   * Equivalent to CLI's `--worktree` flag.
   *
   * 日本語
   * Git のワークツリーモードを有効にする。CLI の `--worktree` に相当する。
   * @default false
   */
  worktree?: boolean;

  /**
   * Slash command names to hide/disable.
   * Equivalent to CLI's `--disabled-slash-commands` flag.
   *
   * 日本語
   * 非表示または無効にするスラッシュコマンド名。CLI の `--disabled-slash-commands` に相当する。
   */
  disabledSlashCommands?: string[];

  /**
   * Timeout configuration for various SDK operations.
   * All values are in milliseconds.
   *
   * 日本語
   * SDK の各操作のタイムアウト。値の単位はすべてミリ秒。
   */
  timeout?: {
    /**
     * Timeout for the `canUseTool` callback.
     * If the callback doesn't resolve within this time, the permission request
     * will be denied with a timeout error (fail-safe behavior).
     *
     * 日本語
     * `canUseTool` コールバックのタイムアウト。時間内に完了しない場合は、タイムアウトエラーを返して権限要求を拒否する。
     * @default 60000 (1 minute)
     */
    canUseTool?: number;

    /**
     * Timeout for SDK MCP tool calls.
     * This applies to tool calls made to SDK-embedded MCP servers.
     *
     * 日本語
     * SDK に組み込んだ MCP サーバーのツール呼び出しに適用するタイムアウト。
     * @default 60000 (1 minute)
     */
    mcpRequest?: number;

    /**
     * Timeout for SDK→CLI control requests.
     * This applies to internal control operations like initialize, interrupt,
     * setPermissionMode, setModel, etc.
     *
     * 日本語
     * SDK から CLI に送る制御要求のタイムアウト。initialize、interrupt、setPermissionMode、setModel などの内部操作に適用する。
     * @default 60000 (1 minute)
     */
    controlRequest?: number;

    /**
     * Timeout for waiting before closing CLI's stdin after user messages are sent.
     * In multi-turn mode with SDK MCP servers, after all user messages are processed,
     * the SDK waits for the first result message to ensure all initialization
     * (control responses, MCP server setup, etc.) is complete before closing stdin.
     * This timeout is a fallback to avoid hanging indefinitely.
     *
     * 日本語
     * ユーザーメッセージの送信後、CLI の標準入力を閉じるまでの待機時間。
     * SDK 内の MCP サーバーを使う複数ターンのセッションでは、すべてのユーザーメッセージを処理した後、
     * 最初の結果メッセージを待ってから標準入力を閉じる。制御応答や MCP サーバーの準備などの初期化完了を待つためである。
     * 応答が届かない場合はこの時間で待機を打ち切る。
     * @default 60000 (1 minute)
     */
    streamClose?: number;
  };
}
