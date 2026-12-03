/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フック（hook）システム全体で共有する型・列挙型・小さなユーティリティの定義集。
// フックとは「ツール実行前（PreToolUse）」「セッション開始時（SessionStart）」などのイベントで、
// ユーザーや拡張機能が設定したコマンド / HTTP / LLM プロンプト / サブエージェント / 内部関数を
// 実行し、その結果（許可・拒否・追加コンテキスト等）でエージェントの動作を変える仕組み。
// 主な内容:
//   - HookEventName / HookType / ConfigSource などの列挙型
//   - 各フック種別の設定型（CommandHookConfig, HttpHookConfig, PromptHookConfig, AgentHookConfig ...）
//   - イベントごとの入力型（XxxInput）と出力クラス（DefaultHookOutput とそのサブクラス）
// 主な利用元: hooks/hookRunner.ts（実行）、hooks/hookSystem.ts（登録・発火）、hooks/sessionHooks.ts など。
import type { PermissionMode } from '../protocol/schemas/common.js';
import type { PermissionUpdate } from '../tools/tool-checkers/checker-reasons.js';
import type { BusinessInfo } from '../qoder/business-info.js';
import { spillHookOutputToFile } from './hookOutputSpill.js';

// 【補足】計測・課金・テレメトリ用の付随情報（リクエスト ID、モデル表示名、使用量、ターン時間など）。
// `import('...').Type` はインポート文を書かずにその場で型だけ参照する TS の書き方。
/** Internal attribution; never part of a serialized hook input. （内部用の帰属（attribution）情報。シリアライズされたフック入力には決して含めない） */
export type HookRequestAttribution = {
  readonly observedAtMs?: number;
  readonly conversationFeatures?: Readonly<Record<string, unknown>>;
  readonly selectedModelDisplayName?: string;
  readonly conversationUsage?: import('../usage/conversation-metering.js').ConversationUsage;
  readonly sessionMetrics?: {
    readonly startedAtMs: number;
    readonly product?: string;
    readonly organizationId?: string;
    readonly workspaceRoot: string;
  };
  readonly extensionFeatures?: Readonly<import('../extensions/extension-features.js').ExtensionFeatures>;
  readonly extensionExecution?: Readonly<import('../extensions/extension-features.js').ExtensionExecutionFields>;
  requestId?: string;
  requestSetId?: string;
  readonly businessId?: string;
  readonly turnTiming?: import('../utils/turnTiming.js').TurnTimingSnapshot;
};

// Re-export for convenience
// 利便性のための再エクスポート（このファイルから PermissionMode も import できるようにする）
export type { PermissionMode } from '../protocol/schemas/common.js';

/**
 * Configuration source levels in precedence order (highest to lowest)
 *
 * 日本語
 * 設定の出どころ（ソース）のレベル。優先度の高い順に並んでいる
 * 【補足】TS の enum に文字列値を割り当てたもの（Java の enum に近いが、実体は文字列定数）。
 */
export enum ConfigSource {
  Runtime = 'runtime',
  Project = 'project',
  User = 'user',
  Local = 'local',
  System = 'system',
  Plugins = 'plugins',
  Flag = 'flag',
}

/**
 * Returns true if a hook source implies it is a user-visible hook.
 * Only System hooks are hidden by default to reduce noise.
 *
 * 日本語
 * フックの出どころから、そのフックがユーザーに見えるべきものかを判定する。
 * ノイズを減らすため、既定では System のフックだけを隠す。
 * 【注意: 実装との差異】実装では System に加えて Runtime（内部の関数フック）も非表示扱いになる。
 */
export function isUserVisibleHook(source?: string | ConfigSource): boolean {
  if (!source) return true; // Treat unknown/legacy hooks as user-visible （不明・旧形式のフックはユーザーに見えるものとして扱う）
  return source !== ConfigSource.System && source !== ConfigSource.Runtime;
}

/**
 * Event names for the hook system
 *
 * 日本語
 * フックシステムのイベント名
 * 【補足】各イベントの発火タイミングの例:
 *   - PreToolUse / PostToolUse / PostToolUseFailure: ツール実行の前 / 成功後 / 失敗後
 *   - UserPromptSubmit: ユーザーがプロンプトを送信したとき
 *   - SessionStart / SessionEnd: セッションの開始・終了時
 *   - Stop / SubagentStop: メインエージェント / サブエージェントが応答を終えようとしたとき
 *   - PreCompact / PostCompact: 会話履歴の圧縮（コンテキスト節約）の前後
 *   - PermissionRequest / PermissionDenied: 権限確認ダイアログの表示時 / 拒否時
 */
export enum HookEventName {
  ImagePrepare = 'ImagePrepare',
  PreToolUse = 'PreToolUse',
  PostToolUse = 'PostToolUse',
  PostToolUseFailure = 'PostToolUseFailure',
  SubagentStart = 'SubagentStart',
  Notification = 'Notification',
  SubagentStop = 'SubagentStop',
  SessionStart = 'SessionStart',
  Setup = 'Setup',
  SessionEnd = 'SessionEnd',
  PreCompact = 'PreCompact',
  PostCompact = 'PostCompact',
  Stop = 'Stop',
  QueryEnd = 'QueryEnd',
  UserPromptSubmit = 'UserPromptSubmit',
  ConfigChange = 'ConfigChange',
  StopFailure = 'StopFailure',
  TeammateIdle = 'TeammateIdle',
  InstructionsLoaded = 'InstructionsLoaded',
  CwdChanged = 'CwdChanged',
  FileChanged = 'FileChanged',
  WorktreeCreate = 'WorktreeCreate',
  WorktreeRemove = 'WorktreeRemove',
  Elicitation = 'Elicitation',
  ElicitationResult = 'ElicitationResult',
  TaskCreated = 'TaskCreated',
  TaskCompleted = 'TaskCompleted',
  PermissionRequest = 'PermissionRequest',
  PermissionDenied = 'PermissionDenied',
}

/**
 * Queued hook output entry awaiting injection via the attachment pipeline.
 * Shared by ToolUseContext, AttachmentToolUseContext, and TUI orchestrator.
 *
 * 日本語
 * アタッチメント（attachment）パイプライン経由での注入を待っている、キューに積まれたフック出力。
 * ToolUseContext、AttachmentToolUseContext、TUI のオーケストレーターで共有される。
 * 【補足】フックの出力はすぐに LLM へ送らず一旦ここに溜め、次のモデル呼び出し時に
 * drainHookOutputAttachments() がアタッチメント（追加メッセージ）に変換して会話に差し込む。
 */
export interface PendingHookOutput {
  hookEventName: HookEventName;
  output: string;
  toolName?: string;
  /** Source type determines which attachment type drainHookOutputAttachments produces （どのアタッチメント種別を drainHookOutputAttachments が生成するかを決める出力元の種類） */
  sourceType?:
    | 'stdout'
    | 'additionalContext'
    | 'systemMessage'
    | 'blockingError'
    | 'stoppedContinuation';
  /** Hook attribution for error messages （エラーメッセージ用の、出力元フックの情報） */
  hookName?: string;
  hookCommand?: string;
}

/**
 * Fields in the hooks configuration that are not hook event names
 *
 * 日本語
 * フック設定のうち、フックのイベント名ではないフィールド
 * 【補足】settings.json の "hooks" オブジェクトを走査するとき、これらのキーはイベントとして扱わずに飛ばす。
 */
export const HOOKS_CONFIG_FIELDS = ['enabled', 'disabled', 'notifications'];

/**
 * All hook events currently supported by the system, in enum declaration
 * order. Mirrors the upstream `HOOK_EVENTS` const: the single source of
 * truth shared by every consumer that needs the runtime list (settings
 * loading, frontmatter registration, SDK surfaces), so no caller maintains
 * its own subset that can go stale when new events are added.
 *
 * 日本語
 * 現在システムがサポートしているすべてのフックイベント（enum の宣言順）。上流（upstream）の
 * `HOOK_EVENTS` 定数に対応する。実行時のイベント一覧を必要とするすべての利用者（設定の読み込み、
 * frontmatter フックの登録、SDK の公開面）で共有される唯一の正となる一覧（single source of truth）で、
 * 各呼び出し元が独自のサブセットを持ってイベント追加時に古くなる、という事態を防ぐ。
 * 【補足】Object.values(文字列 enum) は enum の値の配列を返す。
 */
export const HOOK_EVENTS: readonly HookEventName[] =
  Object.values(HookEventName);

// 【補足】HOOK_EVENTS を Set にしたもの。isHookEventName() で O(1) 判定するために使う。
const HOOK_EVENT_SET: ReadonlySet<string> = new Set(HOOK_EVENTS);

/**
 * Type guard for hook event names, mirroring upstream `isHookEvent`.
 *
 * 日本語
 * フックイベント名の型ガード。上流の `isHookEvent` に対応する。
 * 【補足】戻り値 `value is HookEventName` により、true のとき呼び出し側で value が HookEventName 型に絞り込まれる。
 */
export function isHookEventName(value: string): value is HookEventName {
  return HOOK_EVENT_SET.has(value);
}

/**
 * Hook implementation types
 *
 * 日本語
 * フックの実装種別
 * 【補足】command=シェルコマンド実行、runtime=プロセス内の関数、http=URL へ POST、
 * prompt=LLM に 1 回問い合わせ、agent=ツールを使えるサブエージェントで検証。
 */
export enum HookType {
  Command = 'command',
  Runtime = 'runtime',
  Http = 'http',
  Prompt = 'prompt',
  Agent = 'agent',
}

/**
 * Hook action function
 *
 * 日本語
 * フックのアクション関数（runtime フックが実行する関数の型）
 * 【補足】戻り値 Promise<HookOutput | void | null>: 何も返さなければ「特に指示なし」として扱われる。
 * signal（AbortSignal）でキャンセルを受け取れる。
 */
export type HookAction = (
  input: HookInput,
  options?: {
    signal: AbortSignal;
    execution?: import('../builtin-plugins/types.js').BuiltinRuntimeExecutionContext;
  },
) => Promise<HookOutput | void | null>;

/**
 * Runtime hook configuration
 *
 * 日本語
 * runtime フック（プロセス内の関数として実装されたフック）の設定
 */
export interface RuntimeHookConfig {
  type: HookType.Runtime;
  /** Unique name for the runtime hook （runtime フックの一意な名前） */
  name: string;
  /** Function to execute when the hook is triggered （フックが発火したときに実行する関数） */
  action: HookAction;
  command?: never;
  source?: ConfigSource;
  /** Trusted product capability; not disabled by the user hook master switch. （信頼された製品機能であり、ユーザーのフック全体スイッチでは無効化されない） */
  internal?: boolean;
  /** Allows an already-completed file write to be attributed after cancellation. （キャンセル後でも、すでに完了したファイル書き込みを（このフックで）記録できるようにする） */
  runAfterCancellation?: 'completed-file-write';
  /** Maximum time allowed for hook execution in seconds （フック実行に許される最大時間（秒）） */
  timeout?: number;
  /** Custom status message for spinner/status line display. （スピナー / ステータス行に表示するカスタムのステータスメッセージ） */
  statusMessage?: string;
}

/**
 * Static environment, or an execution-time environment for trusted builtin hooks.
 * A function is called before every spawn. Its undefined values remove inherited
 * variables; omitted keys are preserved. Explicit keys replace case variants.
 *
 * 日本語
 * 静的な環境変数、または信頼された組み込みフック向けの実行時に決まる環境変数。
 * 関数の場合は spawn（子プロセス起動）のたびに呼ばれる。値が undefined のキーは継承した変数を削除し、
 * 省略したキーは継承したまま残る。明示したキーは大文字小文字違いの同名変数を置き換える。
 */
export type CommandHookEnv =
  | Record<string, string>
  | (() => Record<string, string | undefined>);

/**
 * Command hook configuration entry
 *
 * 日本語
 * command フック（シェルコマンドを実行するフック）の設定エントリー
 * 【補足】`action?: never` のように「その種別では使ってはいけないフィールド」を never 型で宣言しておくと、
 * HookConfig ユニオンの各型を TS が見分けやすくなり、誤って混在させたときにコンパイルエラーになる。
 */
export interface CommandHookConfig {
  type: HookType.Command;
  command: string;
  action?: never;
  timeout?: number;
  source?: ConfigSource;
  env?: CommandHookEnv;
  /**
   * Per-hook condition filter.
   * Format: "ToolName(arg_pattern)" or "ToolName".
   * When set, the hook only fires if the tool name and optional argument
   * glob pattern match the current event context.
   *
   * 日本語
   * フックごとの条件フィルター。
   * 形式: "ToolName(arg_pattern)" または "ToolName"。
   * 指定すると、ツール名と（任意の）引数の glob パターンが現在のイベントに一致したときだけフックが発火する。
   * 【補足】例: "Bash(git *)" なら Bash ツールで git コマンドを実行するときだけ発火する。
   */
  if?: string;
  /** Custom status message for spinner/status line display. （スピナー / ステータス行に表示するカスタムのステータスメッセージ） */
  statusMessage?: string;
  /**
   * Shell to use for running this command.
   * - `'bash'`: On Unix, prefer bash and fall back to `/bin/sh` when bash is
   *   unavailable; on Windows, use Git Bash.
   * - `'powershell'`: Use pwsh (Linux/Mac) or powershell.exe (Windows)
   * - `undefined`: Use system default shell via getShellConfiguration()
   *
   * 日本語
   * このコマンドの実行に使うシェル。
   * - `'bash'`: Unix では bash を優先し、無ければ `/bin/sh` にフォールバック。Windows では Git Bash を使う。
   * - `'powershell'`: pwsh（Linux/Mac）または powershell.exe（Windows）を使う
   * - `undefined`: getShellConfiguration() でシステム既定のシェルを使う
   */
  shell?: 'bash' | 'powershell';
  /**
   * When provided, runs the hook in exec form: `spawn(command, args, { shell: false })`.
   * No shell is involved — `command` is a single executable path/name and each
   * `args` element is one literal argv entry. No splitting, quoting, or glob
   * expansion is performed. The `shell` field is ignored when `args` is set.
   *
   * Use this when the command path or arguments contain shell metacharacters
   * that would require complex quoting in shell form. Not suitable when you
   * need shell features like pipes, redirection, or glob expansion.
   *
   * 日本語
   * 指定すると exec 形式でフックを実行する: `spawn(command, args, { shell: false })`。
   * シェルを介さない — `command` は単一の実行ファイルのパス/名前で、`args` の各要素がそのまま
   * 1 つの argv（引数）になる。分割・クォート処理・glob 展開は一切行わない。`args` があるとき `shell` は無視される。
   *
   * コマンドのパスや引数にシェルのメタ文字が含まれ、シェル形式だと複雑なクォートが必要になる場合に使う。
   * パイプ、リダイレクト、glob 展開などのシェル機能が必要な場合には向かない。
   * 【補足】シェルを介さないのでコマンドインジェクションの心配が減る（Java の ProcessBuilder に配列で渡すのと同じ）。
   */
  args?: string[];
  /**
   * When true, this command hook runs in the background without blocking.
   * Overrides the definition-level `async` flag for this specific hook.
   *
   * 日本語
   * true のとき、このコマンドフックはブロックせずバックグラウンドで実行される。
   * この特定のフックについて、定義（HookDefinition）レベルの `async` フラグを上書きする。
   */
  async?: boolean;
  /**
   * When true, the hook is removed from the registry after its first
   * successful execution. Only effective for session-scoped hooks.
   *
   * 日本語
   * true のとき、最初に成功した実行の後でフックをレジストリから削除する。
   * セッションスコープのフックでのみ有効。
   */
  once?: boolean;
  /**
   * When true, the hook runs in the background (like `async: true`) but
   * if it exits with code 2, its stderr/error message is injected as a
   * system-reminder to wake the model. This enables long-running
   * background checks that can interrupt the agent when they detect
   * a problem.
   *
   * 日本語
   * true のとき、フックはバックグラウンドで実行される（`async: true` と同様）が、終了コード 2 で
   * 終わった場合は stderr/エラーメッセージを system-reminder としてモデルに注入し、モデルを起こす（wake）。
   * これにより、問題を検出したらエージェントに割り込める長時間のバックグラウンドチェックを実現できる。
   */
  asyncRewake?: boolean;
  /**
   * Override the prefix of the system-reminder injected when an
   * asyncRewake hook exits with code 2. The hook's stderr (or stdout
   * fallback) is appended after this prefix.
   * Default: `Stop hook blocking error from command "<name>":`.
   * Only effective when `asyncRewake: true`.
   *
   * 日本語
   * asyncRewake フックが終了コード 2 で終わったときに注入される system-reminder の接頭辞を上書きする。
   * フックの stderr（無ければ stdout）はこの接頭辞の後ろに付けられる。
   * 既定値: `Stop hook blocking error from command "<name>":`。
   * `asyncRewake: true` のときだけ有効。
   */
  rewakeMessage?: string;
  /**
   * Override the one-line summary shown to the user (and embedded in the
   * `<summary>` block injected to the model) when an asyncRewake hook
   * exits with code 2. Whitespace is collapsed and the value is truncated
   * to 300 characters.
   * Default: `Stop hook feedback`.
   * Only effective when `asyncRewake: true`.
   *
   * 日本語
   * asyncRewake フックが終了コード 2 で終わったときにユーザーへ表示する（そしてモデルへ注入する
   * `<summary>` ブロックにも埋め込まれる）1 行の要約を上書きする。空白は詰められ、値は 300 文字で切り詰められる。
   * 既定値: `Stop hook feedback`。
   * `asyncRewake: true` のときだけ有効。
   */
  rewakeSummary?: string;
  /** Plugin install directory, set when this hook comes from a plugin （プラグインのインストール先ディレクトリ。このフックがプラグイン由来のときに設定される） */
  pluginRoot?: string;
  /** Plugin identifier (e.g. "name@source"), for resolving data dir （プラグイン識別子（例: "name@source"）。データディレクトリの解決に使う） */
  pluginId?: string;
  /** Set by the host registry; never accepted as proof without System source. （ホストのレジストリが設定する。System ソースでない限り、組み込みである証拠としては決して受け付けない） */
  builtinPlugin?: boolean;
}

/**
 * HTTP hook configuration entry.
 *
 * Sends the hook input as a JSON POST request to the specified URL and expects
 * a JSON HookOutput response. Headers support environment variable interpolation
 * via `${ENV_VAR}` syntax.
 *
 * 日本語
 * HTTP フックの設定エントリー。
 *
 * フックの入力を JSON の POST リクエストとして指定 URL に送り、JSON の HookOutput レスポンスを期待する。
 * ヘッダー値では `${ENV_VAR}` 構文で環境変数を埋め込める。
 */
export interface HttpHookConfig {
  type: HookType.Http;
  /** URL to POST the hook event JSON to （フックイベントの JSON を POST する URL） */
  url: string;
  /** Optional HTTP headers. Values support `${ENV_VAR}` interpolation. （任意の HTTP ヘッダー。値で `${ENV_VAR}` の埋め込みが使える。） */
  headers?: Record<string, string>;
  /**
   * Restrict which environment variables can be interpolated in header values.
   * When set, only variables in this list are substituted; all others resolve
   * to empty strings. When omitted, all `${ENV_VAR}` references are resolved.
   *
   * 日本語
   * ヘッダー値に埋め込める環境変数を制限する。
   * 指定した場合はこの一覧にある変数だけが置換され、それ以外は空文字になる。省略時はすべての
   * `${ENV_VAR}` 参照が解決される。
   * 【補足】秘密情報（API キー等）が意図せず外部 URL へ送られるのを防ぐための許可リスト。
   */
  allowedEnvVars?: string[];
  command?: never;
  action?: never;
  /** Maximum time allowed for the HTTP request in seconds (default 600s) （HTTP リクエストに許される最大時間（秒、既定 600 秒）） */
  timeout?: number;
  source?: ConfigSource;
  /**
   * Per-hook condition filter.
   * Format: "ToolName(arg_pattern)" or "ToolName".
   *
   * 日本語
   * フックごとの条件フィルター。
   * 形式: "ToolName(arg_pattern)" または "ToolName"。
   */
  if?: string;
  /** Custom status message for spinner/status line display. （スピナー / ステータス行に表示するカスタムのステータスメッセージ） */
  statusMessage?: string;
  /**
   * When true, the hook is removed from the registry after its first
   * successful execution. Only effective for session-scoped hooks.
   *
   * 日本語
   * true のとき、最初に成功した実行の後でフックをレジストリから削除する。
   * セッションスコープのフックでのみ有効。
   */
  once?: boolean;
}

// 【補足】すべてのフック設定型のユニオン型。`type` フィールドの値で実際の型が判別される
// （判別可能ユニオン / discriminated union。switch (hook.type) の各 case で型が絞り込まれる）。
export type HookConfig =
  | CommandHookConfig
  | RuntimeHookConfig
  | HttpHookConfig
  | PromptHookConfig
  | AgentHookConfig;

/**
 * Prompt hook configuration entry.
 *
 * Evaluates the hook event via a single-turn LLM call. The LLM receives the
 * user-defined prompt together with the serialized hook input and returns a
 * structured JSON decision (`{ decision, reason }`).
 *
 * 日本語
 * prompt フックの設定エントリー。
 *
 * 1 ターンだけの LLM 呼び出しでフックイベントを評価する。LLM はユーザー定義のプロンプトと
 * シリアライズされたフック入力を受け取り、構造化された JSON の判定（`{ decision, reason }`）を返す。
 */
export interface PromptHookConfig {
  type: HookType.Prompt;
  /** The prompt template to send to the LLM （LLM に送るプロンプトのテンプレート） */
  prompt: string;
  command?: never;
  action?: never;
  url?: never;
  /** Maximum time for the LLM call in seconds (default 30s) （LLM 呼び出しの最大時間（秒、既定 30 秒）） */
  timeout?: number;
  /**
   * Model override for this prompt hook (e.g., "haiku").
   * If not specified, uses the session's default model.
   *
   * 日本語
   * この prompt フックで使うモデルの上書き（例: "haiku"）。
   * 指定しなければセッションの既定モデルを使う。
   */
  model?: string;
  source?: ConfigSource;
  /**
   * Per-hook condition filter.
   * Format: "ToolName(arg_pattern)" or "ToolName".
   *
   * 日本語
   * フックごとの条件フィルター。
   * 形式: "ToolName(arg_pattern)" または "ToolName"。
   */
  if?: string;
  /** Custom status message for spinner/status line display. （スピナー / ステータス行に表示するカスタムのステータスメッセージ） */
  statusMessage?: string;
  /**
   * When true, the hook is removed from the registry after its first
   * successful execution. Only effective for session-scoped hooks.
   *
   * 日本語
   * true のとき、最初に成功した実行の後でフックをレジストリから削除する。
   * セッションスコープのフックでのみ有効。
   */
  once?: boolean;
}

/**
 * Agent hook configuration entry.
 *
 * Spawns a sub-agent with tool access to verify a condition. The agent must
 * call the `StructuredOutput` tool with `{ ok: boolean, reason?: string }`.
 *
 * - `ok: true`  → outcome: 'success',  decision: 'allow'
 * - `ok: false` → outcome: 'blocking', decision: 'deny'
 * - no result   → outcome: 'cancelled', decision: 'defer'
 *
 * 日本語
 * agent フックの設定エントリー。
 *
 * ツールを使えるサブエージェントを起動して条件を検証する。エージェントは
 * `StructuredOutput` ツールを `{ ok: boolean, reason?: string }` で呼ばなければならない。
 *
 * - `ok: true`  → 結果: 'success'、判定: 'allow'（許可）
 * - `ok: false` → 結果: 'blocking'、判定: 'deny'（拒否）
 * - 結果なし    → 結果: 'cancelled'、判定: 'defer'（判断を保留して他に委ねる）
 * 【補足】StructuredOutput ツールの実装は hooks/structuredOutputTool.ts、実行は hooks/hookRunner.ts。
 */
export interface AgentHookConfig {
  type: HookType.Agent;
  /** Verification prompt. Supports `$ARGUMENTS` placeholder for hook input JSON. （検証用プロンプト。フック入力の JSON を埋め込む `$ARGUMENTS` プレースホルダーが使える。） */
  prompt: string;
  /**
   * Optional tool whitelist. If omitted, inherits all available tools
   * (with dangerous tools like Agent, EnterPlanMode, etc. filtered).
   *
   * 日本語
   * 任意のツール許可リスト。省略すると利用可能なすべてのツールを継承する
   * （ただし Agent、EnterPlanMode などの危険なツールは除外される）。
   */
  tools?: string[];
  /** Maximum number of agentic turns. Default 50. （エージェントのターン数の上限。既定 50。） */
  maxTurns?: number;
  command?: never;
  action?: never;
  url?: never;
  /** Timeout in SECONDS (not ms). Default 60. （タイムアウト（ミリ秒ではなく秒）。既定 60。） */
  timeout?: number;
  /**
   * Model override. Default: use config's default model.
   * TODO: Consider using getSmallFastModel() (Haiku) for cost/speed.
   *       Consider defaulting to a lightweight model instead of the main model.
   *
   * 日本語
   * モデルの上書き。既定: 設定の既定モデルを使う。
   * TODO: コストと速度のため getSmallFastModel()（Haiku）の利用を検討する。
   *       メインモデルではなく軽量モデルを既定にすることも検討する。
   */
  model?: string;
  /**
   * Custom status message for spinner display.
   * TODO: Emit statusMessage as a UI event during agent hook execution
   *       so the spinner/status line can display it.
   *
   * 日本語
   * スピナー表示用のカスタムのステータスメッセージ。
   * TODO: agent フック実行中に statusMessage を UI イベントとして送出し、
   *       スピナー / ステータス行に表示できるようにする。
   */
  statusMessage?: string;
  source?: ConfigSource;
  /**
   * Per-hook condition filter.
   * Format: "ToolName(arg_pattern)" or "ToolName".
   *
   * 日本語
   * フックごとの条件フィルター。
   * 形式: "ToolName(arg_pattern)" または "ToolName"。
   */
  if?: string;
  /**
   * When true, the hook is removed from the registry after its first
   * successful execution. Only effective for session-scoped hooks.
   *
   * 日本語
   * true のとき、最初に成功した実行の後でフックをレジストリから削除する。
   * セッションスコープのフックでのみ有効。
   */
  once?: boolean;
}

/**
 * Hook definition with matcher
 *
 * 日本語
 * matcher（対象を絞り込む条件）付きのフック定義
 * 【補足】settings.json の例: "PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "..." }] }]
 * matcher はイベントごとに意味が異なり、PreToolUse ならツール名に対するパターン。
 * sequential が true ならフックを並列ではなく順番に実行する。
 */
export interface HookDefinition {
  matcher?: string;
  sequential?: boolean;
  /**
   * When true, hooks in this definition run in the background without blocking
   * the current operation. Results are collected and injected as
   * `additionalContext` in the next model turn.
   *
   * 日本語
   * true のとき、この定義内のフックは現在の操作をブロックせずバックグラウンドで実行される。
   * 結果は集められ、次のモデルのターンで `additionalContext` として注入される。
   */
  async?: boolean;
  hooks: HookConfig[];
}

/**
 * Generate a dedup key for a hook configuration.
 *
 * Per-type identity fields:
 * - command (shell-form): shell (default 'bash') + command + if
 * - command (exec-form, when `args` is set): 'exec' + command + args (JSON) + if.
 *   `shell` is ignored in exec form and normalized to the constant 'exec' so
 *   that the same {command, args} pair dedupes regardless of an irrelevant
 *   shell hint.
 * - prompt/agent: prompt (first 64 chars) + if
 * - http: url + if
 * - runtime: name (each is unique by definition)
 *
 * 日本語
 * フック設定の重複排除（dedup）用キーを生成する。
 *
 * 種別ごとの同一性を決めるフィールド:
 * - command（シェル形式）: shell（既定 'bash'）+ command + if
 * - command（exec 形式、`args` があるとき）: 'exec' + command + args（JSON）+ if。
 *   exec 形式では `shell` は無視されるので定数 'exec' に正規化し、無関係な shell 指定に
 *   かかわらず同じ {command, args} の組が重複として扱われるようにする。
 * - prompt/agent: prompt（先頭 64 文字）+ if
 * - http: url + if
 * - runtime: name（定義上それぞれ一意）
 * 【補足】区切り文字に `\0`（NUL 文字）を使うのは、コマンド文字列などに普通は含まれないため衝突しにくいから。
 * 同じフックがユーザー設定とプロジェクト設定の両方に書かれていても 1 回だけ実行するために使う。
 */
export function getHookKey(hook: HookConfig): string {
  const ifCondition = 'if' in hook && hook.if ? hook.if : '';

  switch (hook.type) {
    case HookType.Command:
      if (hook.args !== undefined) {
        return `command\0exec\0${hook.command}\0${JSON.stringify(hook.args)}\0${ifCondition}`;
      }
      return `command\0${hook.shell ?? 'bash'}\0${hook.command}\0${ifCondition}`;
    case HookType.Prompt:
      return `prompt\0${hook.prompt.slice(0, 64)}\0${ifCondition}`;
    case HookType.Agent:
      return `agent\0${hook.prompt.slice(0, 64)}\0${ifCondition}`;
    case HookType.Http:
      return `http\0${hook.url}\0${ifCondition}`;
    case HookType.Runtime:
      return `runtime\0${hook.name}`;
    default:
      return `unknown\0${ifCondition}`;
  }
}

/**
 * Get human-readable display text for a hook config.
 * Priority: statusMessage → primary content field (command/url/prompt/name).
 * Never returns "unknown" — every hook type has a required primary content field.
 *
 * 日本語
 * フック設定の、人が読める表示用テキストを得る。
 * 優先順位: statusMessage → 主要な内容フィールド（command/url/prompt/name）。
 * "unknown" を返すことはない — どのフック種別にも必須の主要内容フィールドがあるため。
 */
export function getHookDisplayText(config: HookConfig): string {
  if (config.statusMessage) return config.statusMessage;
  switch (config.type) {
    case HookType.Command:
      return config.command;
    case HookType.Http:
      return config.url;
    case HookType.Prompt:
      return config.prompt;
    case HookType.Agent:
      return config.prompt;
    case HookType.Runtime:
      return config.name;
    default:
      return '';
  }
}

/**
 * Get the identity string for a hook execution context.
 * Format: `{eventName}:{matcher}` when matcher exists, otherwise just `{eventName}`.
 * Used for event keying, attachment routing, and UI state tracking.
 *
 * 日本語
 * フック実行コンテキストの識別文字列を得る。
 * 形式: matcher があれば `{eventName}:{matcher}`、無ければ `{eventName}` のみ。
 * イベントのキー付け、アタッチメントの振り分け、UI の状態追跡に使う。
 */
export function getHookIdentity(eventName: string, matcher?: string): string {
  return matcher ? `${eventName}:${matcher}` : eventName;
}

/**
 * Extract plugin attribution from a hook config. Only command hooks carry
 * plugin context today; other hook types return an empty object.
 *
 * 日本語
 * フック設定からプラグインの帰属情報を取り出す。現在プラグインの情報を持つのは command フックだけで、
 * 他の種別では空オブジェクトを返す。
 */
export function getHookPluginAttribution(config: HookConfig): {
  pluginId?: string;
  pluginRoot?: string;
} {
  if (config.type !== HookType.Command) return {};
  return { pluginId: config.pluginId, pluginRoot: config.pluginRoot };
}

/**
 * Decision types for hook outputs.
 *
 * 日本語
 * フック出力の判定（decision）の型。
 * 【補足】allow=許可、deny=拒否、ask=ユーザーに確認、defer=判断を保留（他のフックや通常の権限判定に委ねる）、
 * undefined=判定なし。
 */
export type HookDecision = 'allow' | 'deny' | 'ask' | 'defer' | undefined;

/**
 * Base hook input - common fields for all events.
 *
 * 日本語
 * フック入力の基底 — すべてのイベントに共通するフィールド。
 * 【補足】フィールド名が snake_case なのは、フックプロセスに JSON として渡す外部仕様（上流互換）に合わせているため。
 */
export interface HookInput {
  session_id: string;
  transcript_path: string;
  cwd: string;
  hook_event_name: string;
  /** Human-readable display name of the model responsible for this event. （このイベントに関係するモデルの、人が読める表示名。） */
  model?: string;
  // Optional so events that do not carry permission mode (e.g. PreCompact/
  // PostCompact, per upstream spec) can omit it rather than leaking a value.
  //
  // 日本語
  // 任意項目にしているのは、権限モードを持たないイベント（例: 上流仕様での PreCompact/PostCompact）が
  // 値を漏らさずに省略できるようにするため。
  permission_mode?: PermissionMode;
  agent_id?: string;
  agent_type?: string;
  /** Current session workspace directories (target dir + added dirs). （現在のセッションのワークスペースディレクトリ（対象ディレクトリ + 追加されたディレクトリ）。） */
  workspace_dirs?: readonly string[];
}

/**
 * Base hook output - common fields for all events
 *
 * 日本語
 * フック出力の基底 — すべてのイベントに共通するフィールド
 * 【補足】フックプロセスが stdout に出した JSON をこの形で受け取る。主なフィールド:
 *   - continue: false ならエージェントの処理を止める（stopReason が理由）
 *   - decision / reason: 許可・拒否などの判定とその理由
 *   - systemMessage: ユーザーに表示するメッセージ
 *   - hookSpecificOutput: イベント固有の追加出力（additionalContext, updatedInput など）
 */
export interface HookOutput {
  /**
   * SDK callback async marker. When true, normalizeHookOutput strips all
   * synchronous control fields (decision, continue, etc.) so the output is
   * treated as a no-op by the CLI hook aggregator.
   *
   * 日本語
   * SDK コールバックの非同期マーカー。true のとき、normalizeHookOutput は同期的な制御フィールド
   * （decision、continue など）をすべて取り除き、CLI のフック集約処理からは何もしない出力として扱われる。
   */
  async?: true;
  asyncTimeout?: number;
  continue?: boolean;
  stopReason?: string;
  suppressOutput?: boolean;
  systemMessage?: string;
  /** Shell hook raw stdout (mutually exclusive with systemMessage in practice) （シェルフックの生の stdout（実際には systemMessage と同時には使われない）） */
  stdoutContent?: string;
  decision?: HookDecision;
  reason?: string;
  /** Content to inject into the model context when blocking. Unlike systemMessage (UI-only for JSON hooks), this is explicitly intended for LLM consumption. （ブロック時にモデルのコンテキストへ注入する内容。systemMessage（JSON フックでは UI 表示専用）と違い、こちらは明示的に LLM に読ませるためのもの。） */
  modelInjection?: string;
  hookSpecificOutput?: Record<string, unknown>;
  /** Attribution: name of the hook that produced this output （帰属: この出力を生成したフックの名前） */
  hookName?: string;
  /** Attribution: command string of the hook （帰属: フックのコマンド文字列） */
  hookCommand?: string;
}

/**
 * Factory function to create the appropriate hook output class based on event name
 * Returns DefaultHookOutput for all events since it contains all necessary methods
 *
 * 日本語
 * イベント名に応じて適切なフック出力クラスを生成するファクトリー関数。
 * DefaultHookOutput に必要なメソッドがすべてあるので、どのイベントでも DefaultHookOutput（またはそのサブクラス）を返す。
 * 【補足】フックプロセスが返した生の JSON（data）を、判定用のヘルパーメソッドを持つクラスに包む。
 * 呼び出し元はイベント固有の処理（例: PreToolUse の updatedInput 取得）をサブクラスのメソッドで行う。
 */
export function createHookOutput(
  eventName: string,
  data: Partial<HookOutput>,
): DefaultHookOutput {
  switch (eventName) {
    case 'PreToolUse':
      return new PreToolUseHookOutput(data);
    case 'PostToolUse':
      return new PostToolUseHookOutput(data);
    case 'SubagentStop':
      return new SubagentStopHookOutput(data);
    case 'Stop':
      return new StopHookOutput(data);
    case 'UserPromptSubmit':
      return new UserPromptSubmitHookOutput(data);
    case 'Elicitation':
      return new ElicitationHookOutput(data);
    case 'ElicitationResult':
      return new ElicitationResultHookOutput(data);
    case 'PermissionRequest':
      return new PermissionRequestHookOutput(data);
    case 'PermissionDenied':
      return new PermissionDeniedHookOutput(data);
    default:
      return new DefaultHookOutput(data);
  }
}

// 【補足】フック出力（stdout 等）の最大文字数。これを超えると truncateHookOutput() で切り詰められる。
export const MAX_HOOK_OUTPUT_LENGTH = 10000;

/**
 * Marker that precedes the spill-file path in truncated hook output. The path
 * varies per run, so consumers that need a stable identity for the same output
 * (transcript dedup) normalise everything after this prefix.
 *
 * 日本語
 * 切り詰められたフック出力の中で、退避ファイル（spill file）のパスの直前に置かれる目印。パスは実行ごとに
 * 変わるので、同じ出力に安定した識別子が必要な利用者（トランスクリプトの重複排除）は、この接頭辞以降を正規化する。
 */
export const HOOK_OUTPUT_SPILL_PATH_PREFIX = 'Full output saved to: ';

// 【補足】長すぎるフック出力を MAX_HOOK_OUTPUT_LENGTH 文字に切り詰める。全文は一時ファイルに退避し、
// そのパスを末尾に付ける（退避に失敗したら注記だけ付ける）。LLM のコンテキストを巨大な出力で
// 埋め尽くさないための安全策。
export function truncateHookOutput(value: string): string {
  if (value.length > MAX_HOOK_OUTPUT_LENGTH) {
    let suffix: string;
    try {
      const filePath = spillHookOutputToFile(value);
      suffix = `\n… [output truncated - exceeded ${MAX_HOOK_OUTPUT_LENGTH} characters. ${HOOK_OUTPUT_SPILL_PATH_PREFIX}${filePath}]`;
    } catch {
      suffix = `\n… [output truncated - exceeded ${MAX_HOOK_OUTPUT_LENGTH} characters]`;
    }
    return value.substring(0, MAX_HOOK_OUTPUT_LENGTH) + suffix;
  }
  return value;
}

/**
 * Hook events whose stdout content should reach the model
 * (as opposed to being UI-only). Used by getStdoutForModel() to gate
 * stdout extraction for model injection.
 *
 * 日本語
 * stdout の内容がモデルに届くべき（UI 表示だけで終わらない）フックイベント。
 * getStdoutForModel() で、モデル注入用に stdout を取り出すかどうかの判定に使う。
 */
export const STDOUT_MODEL_EVENTS: ReadonlySet<HookEventName> = new Set([
  HookEventName.SessionStart,
  HookEventName.UserPromptSubmit,
]);

/**
 * Format a blocking error message with hook attribution.
 * Used by both PreToolUse (hook-utils.ts) and PostToolUse (coreToolHookTriggers.ts).
 *
 * 日本語
 * フックの帰属情報付きでブロック時のエラーメッセージを整形する。
 * PreToolUse（hook-utils.ts）と PostToolUse（coreToolHookTriggers.ts）の両方で使われる。
 */
export function formatBlockingAttribution(
  blockingError: { hookName?: string; hookCommand?: string },
  fallbackPrefix = 'Tool execution blocked',
): string {
  if (blockingError.hookName) {
    return (
      `${blockingError.hookName} hook blocking error` +
      (blockingError.hookCommand
        ? ` from command: "${blockingError.hookCommand}"`
        : '')
    );
  }
  return fallbackPrefix;
}

/**
 * Default implementation of HookOutput with utility methods
 *
 * 日本語
 * ユーティリティメソッド付きの HookOutput の既定実装
 * 【補足】interface（HookOutput）はデータの形だけを表すので、判定ロジックをメソッドとして持たせるために
 * 同じフィールドを持つクラスを用意している。イベント固有の振る舞いはサブクラスで上書きする。
 */
export class DefaultHookOutput implements HookOutput {
  async?: true;
  asyncTimeout?: number;
  continue?: boolean;
  stopReason?: string;
  suppressOutput?: boolean;
  systemMessage?: string;
  stdoutContent?: string;
  decision?: HookDecision;
  reason?: string;
  modelInjection?: string;
  hookSpecificOutput?: Record<string, unknown>;
  hookName?: string;
  hookCommand?: string;

  constructor(data: Partial<HookOutput> = {}) {
    this.async = data.async;
    this.asyncTimeout = data.asyncTimeout;
    this.continue = data.continue;
    this.stopReason = data.stopReason;
    this.suppressOutput = data.suppressOutput;
    this.systemMessage = data.systemMessage;
    this.stdoutContent = data.stdoutContent;
    this.decision = data.decision;
    this.reason = data.reason;
    this.modelInjection = data.modelInjection;
    this.hookSpecificOutput = data.hookSpecificOutput;
    this.hookName = data.hookName;
    this.hookCommand = data.hookCommand;
  }

  /**
   * Check if this output represents a blocking decision.
   *
   * 日本語
   * この出力がブロック（拒否）の判定かどうかを調べる。
   */
  isBlockingDecision(): boolean {
    return this.decision === 'deny';
  }

  /**
   * Check if this output requests to stop execution
   *
   * 日本語
   * この出力が実行の停止を要求しているか調べる（continue === false）
   */
  shouldStopExecution(): boolean {
    return this.continue === false;
  }

  /**
   * Get the effective reason for blocking or stopping
   *
   * 日本語
   * ブロックまたは停止の実際の理由を得る（stopReason → reason → 既定文言の順）
   */
  getEffectiveReason(): string {
    return this.stopReason || this.reason || 'No reason provided';
  }

  /**
   * Get the trimmed stdout content from a shell hook.
   *
   * 日本語
   * シェルフックの stdout を前後の空白を除いて得る（空なら undefined）。
   */
  getStdoutContent(): string | undefined {
    return this.stdoutContent?.trim() || undefined;
  }

  /**
   * Get additional context from hookSpecificOutput for adding to responses.
   *
   * 日本語
   * 応答に追加するための追加コンテキストを hookSpecificOutput から得る。
   * 【補足】hookSpecificOutput は Record<string, unknown> なので、文字列かどうかを実行時に確かめてから返す。
   */
  getAdditionalContext(): string | undefined {
    if (
      this.hookSpecificOutput &&
      'additionalContext' in this.hookSpecificOutput
    ) {
      const context = this.hookSpecificOutput['additionalContext'];
      if (typeof context !== 'string') {
        return undefined;
      }

      return context;
    }
    return undefined;
  }

  /**
   * Get stdout content for model injection (SessionStart/UserPromptSubmit only).
   * Returns truncated stdout if the event is in STDOUT_MODEL_EVENTS, undefined otherwise.
   * Callers should queue the result via sourceType 'stdout' → hook_success.
   *
   * 日本語
   * モデル注入用の stdout 内容を得る（SessionStart/UserPromptSubmit のみ）。
   * イベントが STDOUT_MODEL_EVENTS に含まれていれば切り詰めた stdout を、そうでなければ undefined を返す。
   * 呼び出し元は結果を sourceType 'stdout' → hook_success としてキューに積むこと。
   */
  getStdoutForModel(eventName: HookEventName): string | undefined {
    if (!STDOUT_MODEL_EVENTS.has(eventName)) return undefined;
    const stdout = this.getStdoutContent();
    if (!stdout) return undefined;
    return truncateHookOutput(stdout);
  }

  /**
   * Check if execution should be blocked and return error info
   *
   * 日本語
   * 実行をブロックすべきか調べ、ブロックするならエラー情報を返す
   */
  getBlockingError(): {
    blocked: boolean;
    reason: string;
    hookName?: string;
    hookCommand?: string;
  } {
    if (this.isBlockingDecision()) {
      return {
        blocked: true,
        reason: this.getEffectiveReason(),
        hookName: this.hookName,
        hookCommand: this.hookCommand,
      };
    }
    return { blocked: false, reason: '' };
  }

  /**
   * Check if context clearing was requested by hook.
   *
   * 日本語
   * フックがコンテキスト（会話履歴）のクリアを要求したか調べる。
   * 【補足】既定は常に false。Stop/SubagentStop 用のサブクラスで上書きされる。
   */
  shouldClearContext(): boolean {
    return false;
  }

  /**
   * Get replacement tool output if provided by a PostToolUse hook.
   * Works for all tools (not just MCP). Takes precedence over updatedMCPToolOutput.
   *
   * 日本語
   * PostToolUse フックが置き換え用のツール出力を返していれば、それを得る。
   * すべてのツールで有効（MCP に限らない）。updatedMCPToolOutput より優先される。
   */
  getUpdatedToolOutput(): unknown {
    if (
      this.hookSpecificOutput &&
      'updatedToolOutput' in this.hookSpecificOutput
    ) {
      return this.hookSpecificOutput['updatedToolOutput'];
    }
    return undefined;
  }

  /**
   * Get replacement MCP tool output if provided by a PostToolUse hook.
   * When present, the original tool response should be replaced with this value.
   *
   * 日本語
   * PostToolUse フックが置き換え用の MCP ツール出力を返していれば、それを得る。
   * 存在する場合、元のツール応答はこの値で置き換えるべき。
   */
  getUpdatedMCPToolOutput(): unknown {
    if (
      this.hookSpecificOutput &&
      'updatedMCPToolOutput' in this.hookSpecificOutput
    ) {
      return this.hookSpecificOutput['updatedMCPToolOutput'];
    }
    return undefined;
  }
}

/**
 * Specific hook output class for PreToolUse events.
 *
 * Hooks emit `permissionDecision` inside `hookSpecificOutput`
 * rather than a top-level `decision`. The constructor normalizes this so that
 * the aggregator and downstream callers can rely on the standard `decision`
 * field.
 *
 * 日本語
 * PreToolUse イベント専用のフック出力クラス。
 *
 * フックはトップレベルの `decision` ではなく `hookSpecificOutput` の中に `permissionDecision` を出力する。
 * コンストラクターでこれを正規化し、集約処理や下流の呼び出し元が標準の `decision` フィールドだけを
 * 見ればよいようにしている。
 */
export class PreToolUseHookOutput extends DefaultHookOutput {
  constructor(data: Partial<HookOutput> = {}) {
    super(data);

    // Normalize permissionDecision → top-level decision
    // permissionDecision always overrides top-level decision (aligns with reference)
    //
    // 日本語
    // permissionDecision をトップレベルの decision に正規化する。
    // permissionDecision は常にトップレベルの decision を上書きする（参照実装に合わせている）。
    if (
      this.hookSpecificOutput &&
      'permissionDecision' in this.hookSpecificOutput
    ) {
      const pd = this.hookSpecificOutput['permissionDecision'];
      if (pd === 'allow' || pd === 'deny' || pd === 'ask') {
        this.decision = pd;
      }
    }

    // Normalize permissionDecisionReason → top-level reason
    // permissionDecisionReason always overrides top-level reason (aligns with reference)
    //
    // 日本語
    // permissionDecisionReason をトップレベルの reason に正規化する。
    // permissionDecisionReason は常にトップレベルの reason を上書きする（参照実装に合わせている）。
    if (
      this.hookSpecificOutput &&
      'permissionDecisionReason' in this.hookSpecificOutput
    ) {
      const pdr = this.hookSpecificOutput['permissionDecisionReason'];
      if (typeof pdr === 'string') {
        this.reason = pdr;
      }
    }
  }

  /**
   * Check if this output represents an 'ask' decision.
   * Only meaningful for PreToolUse — the interactive permission prompt.
   *
   * 日本語
   * この出力が 'ask'（ユーザーに確認）の判定か調べる。
   * PreToolUse — つまり対話的な権限確認プロンプト — でのみ意味を持つ。
   */
  isAskDecision(): boolean {
    return this.decision === 'ask';
  }

  /**
   * Get modified tool input if provided by hook
   *
   * 日本語
   * フックがツール入力を書き換えていれば、その書き換え後の入力を得る
   * 【補足】プレーンなオブジェクトのときだけ返す（null・配列・プリミティブは無視）。
   * これにより、フックがツールの引数を（例: パスの正規化や危険オプションの除去のために）差し替えられる。
   */
  getModifiedToolInput(): Record<string, unknown> | undefined {
    if (this.hookSpecificOutput && 'updatedInput' in this.hookSpecificOutput) {
      const input = this.hookSpecificOutput['updatedInput'];
      if (
        typeof input === 'object' &&
        input !== null &&
        !Array.isArray(input)
      ) {
        return input as Record<string, unknown>;
      }
    }
    return undefined;
  }
}

/**
 * Specific hook output class for PostToolUse events.
 * Enables the createHookOutput factory to produce a distinct type for PostToolUse,
 * matching the pattern used by other event-specific output classes.
 *
 * 日本語
 * PostToolUse イベント専用のフック出力クラス。
 * createHookOutput ファクトリーが PostToolUse 用に別の型を返せるようにするためのもので、
 * 他のイベント固有の出力クラスと同じパターンに揃えている。
 */
export class PostToolUseHookOutput extends DefaultHookOutput {}

/**
 * Specific hook output class for SubagentStop events
 *
 * 日本語
 * SubagentStop イベント専用のフック出力クラス
 */
export class SubagentStopHookOutput extends DefaultHookOutput {
  /**
   * Check if context clearing was requested by hook
   *
   * 日本語
   * フックがコンテキストのクリアを要求したか調べる（hookSpecificOutput.clearContext === true）
   */
  override shouldClearContext(): boolean {
    if (this.hookSpecificOutput && 'clearContext' in this.hookSpecificOutput) {
      return this.hookSpecificOutput['clearContext'] === true;
    }
    return false;
  }
}

/**
 * Specific hook output class for Stop events (main agent completion).
 * Supports context clearing, matching SubagentStopHookOutput semantics.
 *
 * 日本語
 * Stop イベント（メインエージェントの完了）専用のフック出力クラス。
 * SubagentStopHookOutput と同じ意味でコンテキストのクリアをサポートする。
 */
export class StopHookOutput extends DefaultHookOutput {
  /**
   * Check if context clearing was requested by hook
   *
   * 日本語
   * フックがコンテキストのクリアを要求したか調べる（hookSpecificOutput.clearContext === true）
   */
  override shouldClearContext(): boolean {
    if (this.hookSpecificOutput && 'clearContext' in this.hookSpecificOutput) {
      return this.hookSpecificOutput['clearContext'] === true;
    }
    return false;
  }
}

/**
 * Context for MCP tool executions.
 * Contains non-sensitive connection information about the MCP server
 * identity. Since server_name is user controlled and arbitrary, we
 * also include connection information (e.g., command or url) to
 * help identify the MCP server.
 *
 * NOTE: In the future, consider defining a shared sanitized interface
 * from MCPServerConfig to avoid duplication and ensure consistency.
 *
 * 日本語
 * MCP ツール実行のコンテキスト情報。
 * MCP サーバーの身元に関する、機密でない接続情報を含む。server_name はユーザーが自由に決められる
 * 任意の値なので、MCP サーバーを識別しやすくするために接続情報（例: command や url）も含める。
 *
 * 注記: 将来的には、重複を避け一貫性を保つため、MCPServerConfig から機密情報を除いた共有インターフェースを定義することを検討する。
 * 【補足】MCP（Model Context Protocol）は外部ツールサーバーを LLM エージェントに接続する標準プロトコル。
 */
export interface McpToolContext {
  plugin?: import('@qwen-code/resource').HookMarketplaceMetadata;
  server_name: string;
  tool_name: string; // Original tool name from the MCP server （MCP サーバー上での元のツール名）

  // Connection info (mutually exclusive based on transport type)
  // 接続情報（トランスポート種別によってどれか 1 つだけ）
  command?: string; // For stdio transport （stdio トランスポート用）
  args?: string[]; // For stdio transport （stdio トランスポート用）
  cwd?: string; // For stdio transport （stdio トランスポート用）

  url?: string; // For SSE/HTTP transport （SSE/HTTP トランスポート用）

  tcp?: string; // For WebSocket transport （WebSocket トランスポート用）
}

/**
 * PreToolUse hook input
 *
 * 日本語
 * PreToolUse フックの入力
 * 【注意: 実装との差異】このコメントは直下の SkillActivationSource 型ではなく、少し下の PreToolUseInput に対するもの。
 * SkillActivationSource はスキルが有効化された経路（モデルのツール呼び出し / スラッシュコマンド / 選択済みスキル / エージェントの事前読み込み）。
 */
export type SkillActivationSource =
  | 'model_tool'
  | 'slash_command'
  | 'selected_skills'
  | 'agent_preload';

// 【補足】スキル関連のツール呼び出し時に、フック入力へ付加されるスキルの情報。
export interface SkillHookContext {
  activation_source: SkillActivationSource;
  requested_skill_name: string;
  skill_name?: string;
  skill_type?: 'normal' | 'workflow';
  skill_source?: 'built-in' | 'user' | 'project' | 'plugin';
  skill_location?: string;
  plugin?: import('@qwen-code/resource').HookMarketplaceMetadata;
  skill_activated?: boolean;
  failure_stage?: 'validation' | 'preparation' | 'injection' | 'execution';
}

export interface SubagentHookContext {
  /** Canonical target type, distinct from the calling agent's agent_type. （呼び出し先（起動されるサブエージェント）の正規の種別。呼び出し元エージェントの agent_type とは別物。） */
  agent_type: string;
  agent_source?: import('../agents/types.js').AgentSource;
  plugin?: import('@qwen-code/resource').HookMarketplaceMetadata;
}

export interface PreToolUseInput extends HookInput {
  skill_context?: SkillHookContext;
  tool_use_id: string;
  tool_name: string;
  tool_input: Record<string, unknown>;
  mcp_context?: McpToolContext; // Only present for MCP tools （MCP ツールの場合のみ存在する）
  original_request_name?: string;
}

/**
 * PreToolUse hook output
 *
 * 日本語
 * PreToolUse フックの出力
 */
export interface PreToolUseOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'PreToolUse';
    /** Permission decision for this tool use （このツール使用に対する権限の判定） */
    permissionDecision?: HookDecision;
    /** Reason for the permission decision （権限判定の理由） */
    permissionDecisionReason?: string;
    /** Modified tool input to replace the original （元の入力を置き換える、書き換え後のツール入力） */
    updatedInput?: Record<string, unknown>;
    /** Additional context injected into the conversation （会話に注入される追加コンテキスト） */
    additionalContext?: string;
  };
}

// 【補足】ファイル書き込み系ツールの「書き込み事実」。runtime フック（内部の帰属・計測処理）専用で、
// 元の内容・提案された内容・実際に書き込まれた内容などを持つ。
export interface PostToolUseFileWrite {
  file_path: string;
  workspace_path: string;
  original_content: string;
  proposed_content: string;
  written_content: string;
  business_id?: string;
  request_set_id?: string;
  orphan?: boolean;
  task_id?: string;
  config_snapshot_id?: string;
  product?: string;
  scenario?: string;
}

/**
 * PostToolUse hook input
 *
 * 日本語
 * PostToolUse フックの入力
 */
export interface PostToolUseInput extends HookInput {
  subagent_context?: SubagentHookContext;
  skill_context?: SkillHookContext;
  tool_use_id: string;
  tool_name: string;
  tool_input: Record<string, unknown>;
  tool_response: unknown;
  /** Internal write facts for Runtime Hooks; never projected into model output. （runtime フック向けの内部的な書き込み事実。モデルへの出力には決して含めない。） */
  file_write?: PostToolUseFileWrite;
  mcp_context?: McpToolContext; // Only present for MCP tools （MCP ツールの場合のみ存在する）
  original_request_name?: string;
}

/**
 * PostToolUse hook output
 *
 * 日本語
 * PostToolUse フックの出力
 */
export interface PostToolUseOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'PostToolUse';
    additionalContext?: string;
    /**
     * Replacement output for any tool call. When set, the original tool
     * response is discarded and this value is used instead.
     * Takes priority over updatedMCPToolOutput.
     *
     * 日本語
     * 任意のツール呼び出しの置き換え出力。設定すると、元のツール応答は破棄されこの値が代わりに使われる。
     * updatedMCPToolOutput より優先される。
     */
    updatedToolOutput?: unknown;
    /**
     * Replacement output for MCP tool calls only. When set, the original tool
     * response is discarded and this value is used instead.
     *
     * 日本語
     * MCP ツール呼び出し専用の置き換え出力。設定すると、元のツール応答は破棄されこの値が代わりに使われる。
     */
    updatedMCPToolOutput?: unknown;
  };
}

/**
 * SubagentStart hook input.
 * Carries agent identity, not the prompt.
 *
 * 日本語
 * SubagentStart フックの入力。
 * エージェントの身元を運ぶ（プロンプトは含まない）。
 */
export interface SubagentStartInput extends HookInput {
  agent_id: string;
  agent_type: string;
}

/**
 * SubagentStart hook output
 *
 * 日本語
 * SubagentStart フックの出力
 */
export interface SubagentStartOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'SubagentStart';
    additionalContext?: string;
  };
}

/**
 * Notification types
 *
 * 日本語
 * 通知（Notification）の種類
 */
export enum NotificationType {
  PermissionPrompt = 'permission_prompt',
  IdlePrompt = 'idle_prompt',
  AuthSuccess = 'auth_success',
  ElicitationDialog = 'elicitation_dialog',
  ElicitationResponse = 'elicitation_response',
  ElicitationComplete = 'elicitation_complete',
}

/**
 * Notification hook input
 *
 * 日本語
 * Notification フックの入力
 */
export interface NotificationInput extends HookInput {
  notification_type: NotificationType;
  message: string;
  title?: string;
  details: Record<string, unknown>;
}

/**
 * Notification hook output
 *
 * 日本語
 * Notification フックの出力
 */
export interface NotificationOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'Notification';
    /** Additional context injected into the conversation （会話に注入される追加コンテキスト） */
    additionalContext?: string;
  };
}

/**
 * SubagentStop hook input.
 * Carries agent identity and stop metadata.
 *
 * 日本語
 * SubagentStop フックの入力。
 * エージェントの身元と停止に関するメタデータを運ぶ。
 */
export interface SubagentStopInput extends HookInput {
  agent_id: string;
  agent_type: string;
  stop_hook_active: boolean;
  agent_transcript_path?: string;
  last_assistant_message?: string;
}

/**
 * SubagentStop hook output
 *
 * 日本語
 * SubagentStop フックの出力
 */
export interface SubagentStopOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'SubagentStop';
    clearContext?: boolean;
  };
}

/**
 * SessionStart source types
 *
 * 日本語
 * SessionStart の発生元（なぜセッションが始まったか）の種類
 * 【補足】startup=起動、resume=再開、clear=/clear、new=新規、compact=履歴圧縮後。
 */
export enum SessionStartSource {
  Startup = 'startup',
  Resume = 'resume',
  Clear = 'clear',
  New = 'new',
  Compact = 'compact',
}

/**
 * SessionStart hook input
 *
 * 日本語
 * SessionStart フックの入力
 */
export interface SessionStartInput extends HookInput {
  source: SessionStartSource;
}

/**
 * SessionStart hook output
 *
 * 日本語
 * SessionStart フックの出力
 */
export interface SessionStartOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'SessionStart';
    additionalContext?: string;
  };
}

// 【補足】Setup フックの発火理由（init=初期セットアップ、maintenance=メンテナンス）。
export type SetupTrigger = 'init' | 'maintenance';

/**
 * Setup hook input
 *
 * 日本語
 * Setup フックの入力
 */
export interface SetupInput extends HookInput {
  trigger: SetupTrigger;
}

/**
 * Setup hook output
 *
 * 日本語
 * Setup フックの出力
 */
export interface SetupOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'Setup';
    additionalContext?: string;
  };
}

/**
 * SessionEnd reason types
 *
 * 日本語
 * SessionEnd の理由の種類
 */
export enum SessionEndReason {
  Clear = 'clear',
  Resume = 'resume',
  Logout = 'logout',
  PromptInputExit = 'prompt_input_exit',
  BypassPermissionsDisabled = 'bypass_permissions_disabled',
  Other = 'other',
}

/**
 * SessionEnd hook input
 *
 * 日本語
 * SessionEnd フックの入力
 */
export interface SessionEndInput extends HookInput {
  reason: SessionEndReason;
}

/**
 * PreCompact trigger types
 *
 * 日本語
 * PreCompact の契機の種類（manual=手動の /compact、auto=コンテキストが閾値を超えての自動圧縮）
 */
export enum PreCompactTrigger {
  Manual = 'manual',
  Auto = 'auto',
}

/**
 * PreCompact hook input
 *
 * 日本語
 * PreCompact フックの入力
 */
export interface PreCompactInput extends HookInput {
  trigger: PreCompactTrigger;
  custom_instructions: string;
}

/**
 * PreCompact hook output — can block compaction via `decision: 'deny'`.
 *
 * 日本語
 * PreCompact フックの出力 — `decision: 'deny'` で圧縮をブロックできる。
 */
export type PreCompactOutput = HookOutput;

/**
 * PostToolUseFailure hook input
 *
 * 日本語
 * PostToolUseFailure フックの入力
 */
export interface PostToolUseFailureInput extends HookInput {
  subagent_context?: SubagentHookContext;
  skill_context?: SkillHookContext;
  tool_use_id: string;
  tool_name: string;
  tool_input: Record<string, unknown>;
  error: string;
  error_type?: string;
  is_interrupt?: boolean;
  mcp_context?: McpToolContext;
  original_request_name?: string;
}

/**
 * PostToolUseFailure hook output
 *
 * 日本語
 * PostToolUseFailure フックの出力
 */
export interface PostToolUseFailureOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'PostToolUseFailure';
    additionalContext?: string;
  };
}

/**
 * PostCompact hook input.
 *
 * BREAKING (2026-04): previously carried product-specific
 * `original_token_count` / `compressed_token_count`; replaced by
 * `compact_summary` field for compact summaries.
 *
 * 日本語
 * PostCompact フックの入力。
 *
 * 互換性のない変更（2026-04）: 以前は製品固有の `original_token_count` / `compressed_token_count` を
 * 持っていたが、圧縮結果の要約を表す `compact_summary` フィールドに置き換えた。
 */
export interface PostCompactInput extends HookInput {
  trigger: PreCompactTrigger;
  compact_summary: string;
}

/**
 * PostCompact hook output
 *
 * 日本語
 * PostCompact フックの出力
 */
export interface PostCompactOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'PostCompact';
    additionalContext?: string;
  };
}

/**
 * Stop hook input
 *
 * 日本語
 * Stop フックの入力
 */
export interface StopInput extends HookInput {
  /** Whether the Stop hook itself is driving a continuation turn （Stop フック自身が継続ターンを引き起こしている最中かどうか（無限ループ防止の判定に使う）） */
  stop_hook_active: boolean;
  /** The last assistant message before stopping （停止直前のアシスタントの最後のメッセージ） */
  last_assistant_message?: string;
  /** Parent agent's requestSetId for lifecycle-scoped integrations. （ライフサイクル単位の連携用に、親エージェントの requestSetId を渡す。） */
  parent_request_set_id?: string;
  /** Parent agent's BusinessInfo for lifecycle-scoped integrations. （ライフサイクル単位の連携用に、親エージェントの BusinessInfo を渡す。） */
  parent_business_info?: Readonly<BusinessInfo>;
}

/**
 * Stop hook output — decision: 'deny' prevents the stop (agent continues),
 * 'allow' permits the stop (default behavior).
 *
 * 日本語
 * Stop フックの出力 — decision: 'deny' は停止を防ぐ（エージェントは続行する）、
 * 'allow' は停止を許可する（既定の動作）。
 */
export interface StopOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'Stop';
    clearContext?: boolean;
  };
}

// 【補足】QueryEnd の終了理由（正常終了 / 中断 / 最大ターン到達 / エラー / 同じツール呼び出しの繰り返し拒否）。
export type QueryEndReason =
  | 'end_turn'
  | 'abort'
  | 'max_turns'
  | 'error'
  | 'repeated_tool_call_denied';

/** QueryEnd is notification-only and fires when a top-level request finally ends. （QueryEnd は通知専用で、トップレベルのリクエストが最終的に終わったときに発火する。） */
export interface QueryEndInput extends HookInput {
  request_set_id: string;
  business_id?: string;
  model: string;
  reason: QueryEndReason;
}

export interface QueryEndOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'QueryEnd';
  };
}

/**
 * UserPromptSubmit hook input
 *
 * 日本語
 * UserPromptSubmit フックの入力
 */
export interface UserPromptSubmitInput extends HookInput {
  prompt: string;
  /** Entry-allocated request-set ID, shared with QueryEnd when available. （入口で割り当てられたリクエストセット ID。利用可能なら QueryEnd と共有される。） */
  request_set_id?: string;
  /** Resolved HTTP(S) image URLs; omitted when none are available. （解決済みの HTTP(S) 画像 URL。無い場合は省略される。） */
  image_urls?: string[];
}

/**
 * UserPromptSubmit hook output
 *
 * 日本語
 * UserPromptSubmit フックの出力
 */
export interface UserPromptSubmitOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'UserPromptSubmit';
    /** Session title suggestion （セッションタイトルの提案） */
    sessionTitle?: string;
    /** Additional context injected alongside the prompt （プロンプトと一緒に注入される追加コンテキスト） */
    additionalContext?: string;
  };
}

/**
 * Valid sources for ConfigChange hook events.
 *
 * 日本語
 * ConfigChange フックイベントの有効な発生元。
 */
export type ConfigChangeSource =
  | 'user_settings'
  | 'project_settings'
  | 'local_settings'
  | 'policy_settings'
  | 'skills'
  | 'agents';

/**
 * ConfigChange hook input
 *
 * 日本語
 * ConfigChange フックの入力
 */
export interface ConfigChangeInput extends HookInput {
  source: ConfigChangeSource;
  file_path?: string;
}

/**
 * ConfigChange hook output
 *
 * 日本語
 * ConfigChange フックの出力
 */
export interface ConfigChangeOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'ConfigChange';
  };
}

/**
 * Specific hook output class for UserPromptSubmit events.
 *
 * 日本語
 * UserPromptSubmit イベント専用のフック出力クラス。
 */
export class UserPromptSubmitHookOutput extends DefaultHookOutput {
  /**
   * Get session title suggestion if provided by hook
   *
   * 日本語
   * フックがセッションタイトルの提案を返していれば、それを得る
   */
  getSessionTitle(): string | undefined {
    if (this.hookSpecificOutput && 'sessionTitle' in this.hookSpecificOutput) {
      const title = this.hookSpecificOutput['sessionTitle'];
      if (typeof title === 'string') {
        return title;
      }
    }
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// StopFailure event
// ---------------------------------------------------------------------------
// StopFailure イベント

/**
 * StopFailure error types
 *
 * 日本語
 * StopFailure のエラー種別
 * 【補足】rate_limit=レート制限、overloaded=サーバー過負荷、authentication_failed=認証失敗、
 * max_output_tokens=出力トークン上限到達、empty_response=空の応答 など。フックの matcher でも使える値。
 */
export type StopFailureErrorType =
  | 'rate_limit'
  | 'overloaded'
  | 'authentication_failed'
  | 'oauth_org_not_allowed'
  | 'billing_error'
  | 'invalid_request'
  | 'model_not_found'
  | 'server_error'
  | 'max_output_tokens'
  | 'empty_response'
  | 'unknown';

/**
 * StopFailure hook input — fired when the agent unexpectedly stops due to an error.
 * Output / exit code is ignored; hooks are notification-only.
 *
 * 日本語
 * StopFailure フックの入力 — エージェントがエラーにより予期せず停止したときに発火する。
 * 出力や終了コードは無視される。フックは通知専用。
 */
export interface StopFailureInput extends HookInput {
  /** Machine-readable failure category and matcher value. （機械可読な失敗カテゴリ（matcher の照合値にもなる）。） */
  error: StopFailureErrorType;
  /** Detailed error text (e.g. stack trace or API error body) （詳細なエラーテキスト（例: スタックトレースや API エラーの本文）） */
  error_details?: string;
  /** The most recent assistant message before the failure, when available. （失敗直前のアシスタントの最新メッセージ（取得できた場合）。） */
  last_assistant_message?: string;
}

/**
 * Options for firing a StopFailure hook event, providing additional error context.
 *
 * 日本語
 * StopFailure フックイベントを発火するときのオプション。追加のエラー情報を渡す。
 */
export interface StopFailureOptions {
  errorDetails?: string;
  lastAssistantMessage?: string;
}

/**
 * StopFailure hook output (informational only, ignored by the system)
 *
 * 日本語
 * StopFailure フックの出力（情報提供のみで、システムからは無視される）
 */
export interface StopFailureOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'StopFailure';
  };
}

// ---------------------------------------------------------------------------
// TeammateIdle event
// ---------------------------------------------------------------------------
// TeammateIdle イベント

/**
 * TeammateIdle hook input — fired when a teammate agent attempts to become idle.
 * exit 2 or continue:false blocks the idle state (keeps teammate active).
 *
 * 日本語
 * TeammateIdle フックの入力 — チームメイトのエージェントがアイドル状態になろうとしたときに発火する。
 * 終了コード 2 または continue:false でアイドル化をブロックする（チームメイトを稼働させ続ける）。
 */
export interface TeammateIdleInput extends HookInput {
  teammate_name: string;
  team_name?: string;
}

/**
 * TeammateIdle hook output
 *
 * 日本語
 * TeammateIdle フックの出力
 */
export interface TeammateIdleOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'TeammateIdle';
  };
}

// ---------------------------------------------------------------------------
// InstructionsLoaded event
// ---------------------------------------------------------------------------
// InstructionsLoaded イベント

/**
 * Load reason for InstructionsLoaded.
 *
 * 日本語
 * InstructionsLoaded の読み込み理由。
 */
export type InstructionsLoadReason =
  | 'session_start'
  | 'nested_traversal'
  | 'path_glob_match'
  | 'include'
  | 'compact';

/**
 * InstructionsLoaded hook input — fired when instruction/memory files are loaded.
 * Output/exit code is ignored; hooks are notification-only.
 *
 * 日本語
 * InstructionsLoaded フックの入力 — 指示ファイル / メモリファイル（例: AGENTS.md 系）が読み込まれたときに発火する。
 * 出力や終了コードは無視される。フックは通知専用。
 */
export interface InstructionsLoadedInput extends HookInput {
  file_path: string;
  memory_type: string;
  load_reason: InstructionsLoadReason;
  globs?: string[];
  trigger_file_path?: string;
  parent_file_path?: string;
}

/**
 * InstructionsLoaded hook output (informational only)
 *
 * 日本語
 * InstructionsLoaded フックの出力（情報提供のみ）
 */
export interface InstructionsLoadedOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'InstructionsLoaded';
  };
}

// ---------------------------------------------------------------------------
// CwdChanged event
// ---------------------------------------------------------------------------
// CwdChanged イベント

/**
 * CwdChanged hook input — fired when the working directory changes.
 *
 * 日本語
 * CwdChanged フックの入力 — 作業ディレクトリが変わったときに発火する。
 */
export interface CwdChangedInput extends HookInput {
  old_cwd: string;
  new_cwd: string;
}

/**
 * CwdChanged hook output
 *
 * 日本語
 * CwdChanged フックの出力
 */
export interface CwdChangedOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'CwdChanged';
    /** Optional list of file/directory paths to watch （監視対象にするファイル / ディレクトリのパス一覧（任意）） */
    watchPaths?: string[];
    additionalContext?: string;
  };
}

// ---------------------------------------------------------------------------
// FileChanged event
// ---------------------------------------------------------------------------
// FileChanged イベント

/**
 * File change event types
 *
 * 日本語
 * ファイル変更イベントの種類
 */
export type FileChangeEventType = 'change' | 'add' | 'unlink';

/**
 * FileChanged hook input — fired when a watched file changes.
 *
 * 日本語
 * FileChanged フックの入力 — 監視中のファイルが変更されたときに発火する。
 */
export interface FileChangedInput extends HookInput {
  file_path: string;
  event: FileChangeEventType;
}

/**
 * FileChanged hook output
 *
 * 日本語
 * FileChanged フックの出力
 */
export interface FileChangedOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'FileChanged';
    /** Optional list of additional file/directory paths to watch （追加で監視するファイル / ディレクトリのパス一覧（任意）） */
    watchPaths?: string[];
    additionalContext?: string;
  };
}

// ---------------------------------------------------------------------------
// WorktreeCreate event
// ---------------------------------------------------------------------------
// WorktreeCreate イベント

/**
 * WorktreeCreate hook input — fired when a git worktree needs to be created.
 * The hook must return the worktree path (stdout or hookSpecificOutput.worktreePath).
 * Any non-zero exit code fails the creation.
 *
 * 日本語
 * WorktreeCreate フックの入力 — git worktree を作成する必要があるときに発火する。
 * フックは worktree のパスを返さなければならない（stdout または hookSpecificOutput.worktreePath）。
 * 0 以外の終了コードは作成の失敗とみなされる。
 * 【補足】git worktree は 1 つのリポジトリから複数の作業ディレクトリを作る git の機能。
 * このフックを設定すると、worktree の作成方法を独自に差し替えられる。
 */
export interface WorktreeCreateInput extends HookInput {
  name: string;
}

/**
 * WorktreeCreate hook output
 *
 * 日本語
 * WorktreeCreate フックの出力
 */
export interface WorktreeCreateOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'WorktreeCreate';
    /** Path to the created worktree （作成された worktree のパス） */
    worktreePath?: string;
  };
}

// ---------------------------------------------------------------------------
// WorktreeRemove event
// ---------------------------------------------------------------------------
// WorktreeRemove イベント

/**
 * WorktreeRemove hook input — fired when a git worktree is being removed.
 * When this hook is configured it owns removal. The caller preserves the
 * worktree if every configured hook fails.
 *
 * 日本語
 * WorktreeRemove フックの入力 — git worktree を削除するときに発火する。
 * このフックが設定されている場合は削除処理をフックが担う。設定されたフックがすべて失敗した場合、
 * 呼び出し元は worktree を削除せずに残す。
 */
export interface WorktreeRemoveInput extends HookInput {
  worktree_path: string;
}

/**
 * WorktreeRemove hook output
 *
 * 日本語
 * WorktreeRemove フックの出力
 */
export interface WorktreeRemoveOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'WorktreeRemove';
    status?: 'removed' | 'retained' | 'unknown';
  };
}

// ---------------------------------------------------------------------------
// Elicitation event
// ---------------------------------------------------------------------------
//
// 日本語
// Elicitation イベント
// 【補足】Elicitation（聞き出し）は、MCP サーバーがユーザーに追加入力を求める MCP の機能。

/**
 * Elicitation action types
 *
 * 日本語
 * Elicitation のアクション種別（accept=受け入れ、decline=断る、cancel=取り消し）
 */
export type ElicitationAction = 'accept' | 'decline' | 'cancel';

/**
 * Elicitation hook input — fired when an MCP server requests user input.
 * Hooks can auto-accept, decline, or cancel the elicitation.
 *
 * 日本語
 * Elicitation フックの入力 — MCP サーバーがユーザー入力を要求したときに発火する。
 * フックは elicitation を自動で受け入れ・拒否・キャンセルできる。
 */
export interface ElicitationInput extends HookInput {
  mcp_server_name: string;
  message: string;
  mode?: string;
  url?: string;
  elicitation_id?: string;
  requested_schema?: Record<string, unknown>;
}

/**
 * Elicitation hook output
 *
 * 日本語
 * Elicitation フックの出力
 */
export interface ElicitationOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'Elicitation';
    /** Action to take: accept, decline, or cancel （取るべきアクション: accept、decline、cancel のいずれか） */
    action?: ElicitationAction;
    /** Content to provide when accepting （受け入れるときに提供する内容） */
    content?: Record<string, unknown>;
  };
}

/**
 * Base class for Elicitation-style hook outputs that share action/content accessors.
 *
 * 日本語
 * action/content の取得メソッドを共有する、Elicitation 系フック出力の基底クラス。
 * 【補足】hookSpecificOutput の値は unknown なので、許可された値・オブジェクトかを実行時に確かめてから返す。
 */
class ElicitationBaseHookOutput extends DefaultHookOutput {
  getAction(): ElicitationAction | undefined {
    if (this.hookSpecificOutput && 'action' in this.hookSpecificOutput) {
      const action = this.hookSpecificOutput['action'];
      if (action === 'accept' || action === 'decline' || action === 'cancel') {
        return action;
      }
    }
    return undefined;
  }

  getContent(): Record<string, unknown> | undefined {
    if (this.hookSpecificOutput && 'content' in this.hookSpecificOutput) {
      const content = this.hookSpecificOutput['content'];
      if (
        typeof content === 'object' &&
        content !== null &&
        !Array.isArray(content)
      ) {
        return content as Record<string, unknown>;
      }
    }
    return undefined;
  }
}

/**
 * Specific hook output class for Elicitation events.
 *
 * 日本語
 * Elicitation イベント専用のフック出力クラス。
 */
export class ElicitationHookOutput extends ElicitationBaseHookOutput {}

// ---------------------------------------------------------------------------
// ElicitationResult event
// ---------------------------------------------------------------------------
// ElicitationResult イベント

/**
 * ElicitationResult hook input — fired after an elicitation completes.
 * Hooks can override the action/content.
 *
 * 日本語
 * ElicitationResult フックの入力 — elicitation が完了した後に発火する。
 * フックは action/content を上書きできる。
 */
export interface ElicitationResultInput extends HookInput {
  mcp_server_name: string;
  action: ElicitationAction;
  content?: Record<string, unknown>;
  mode?: string;
  elicitation_id?: string;
}

/**
 * ElicitationResult hook output
 *
 * 日本語
 * ElicitationResult フックの出力
 */
export interface ElicitationResultOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'ElicitationResult';
    /** Override action （上書きするアクション） */
    action?: ElicitationAction;
    /** Override content （上書きする内容） */
    content?: Record<string, unknown>;
  };
}

/**
 * Specific hook output class for ElicitationResult events.
 *
 * 日本語
 * ElicitationResult イベント専用のフック出力クラス。
 */
export class ElicitationResultHookOutput extends ElicitationBaseHookOutput {}

// ---------------------------------------------------------------------------
// TaskCreated event
// ---------------------------------------------------------------------------
// TaskCreated イベント

/**
 * TaskCreated hook input — fired when a task is created.
 * exit 2 or continue:false blocks the task creation.
 *
 * 日本語
 * TaskCreated フックの入力 — タスクが作成されたときに発火する。
 * 終了コード 2 または continue:false でタスクの作成をブロックする。
 */
export interface TaskCreatedInput extends HookInput {
  task_id: string;
  task_subject: string;
  task_description?: string;
  teammate_name?: string;
  team_name?: string;
}

/**
 * TaskCreated hook output
 *
 * 日本語
 * TaskCreated フックの出力
 */
export interface TaskCreatedOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'TaskCreated';
  };
}

// ---------------------------------------------------------------------------
// TaskCompleted event
// ---------------------------------------------------------------------------
// TaskCompleted イベント

/**
 * TaskCompleted hook input — fired when a task completes.
 * exit 2 or continue:false blocks the completion (keeps task active).
 *
 * 日本語
 * TaskCompleted フックの入力 — タスクが完了したときに発火する。
 * 終了コード 2 または continue:false で完了をブロックする（タスクを継続させる）。
 */
export interface TaskCompletedInput extends HookInput {
  task_id: string;
  task_subject: string;
  task_description?: string;
  teammate_name?: string;
  team_name?: string;
}

/**
 * TaskCompleted hook output
 *
 * 日本語
 * TaskCompleted フックの出力
 */
export interface TaskCompletedOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'TaskCompleted';
  };
}

// ---------------------------------------------------------------------------
// PermissionRequest event
// ---------------------------------------------------------------------------
// PermissionRequest イベント

/**
 * Permission behavior types
 *
 * 日本語
 * 権限の振る舞いの種別（allow=許可、deny=拒否、ask=ユーザーに確認）
 */
export type PermissionBehavior = 'allow' | 'deny' | 'ask';

/**
 * Permission suggestion entry.
 * Represents an "always allow" option the user would see in the permission dialog.
 *
 * 日本語
 * 権限の提案エントリー。
 * 権限ダイアログでユーザーに表示される「常に許可」の選択肢を表す。
 * 【補足】type で操作（ルール追加/置換/削除、モード変更、ディレクトリ追加/削除）を、
 * destination で保存先（セッション限り / ローカル設定 / プロジェクト設定 / ユーザー設定）を表す。
 */
export interface PermissionSuggestion {
  type:
    | 'addRules'
    | 'replaceRules'
    | 'removeRules'
    | 'setMode'
    | 'addDirectories'
    | 'removeDirectories';
  rules?: Array<{ toolName: string; ruleContent: string }>;
  behavior?: PermissionBehavior;
  destination?:
    | 'session'
    | 'localSettings'
    | 'projectSettings'
    | 'userSettings';
  mode?: string;
  directories?: string[];
}

/**
 * PermissionRequest hook input — fired when a tool requests permission.
 * Hooks can auto-allow, deny, or modify the tool input.
 *
 * 日本語
 * PermissionRequest フックの入力 — ツールが権限を要求したときに発火する。
 * フックは自動で許可・拒否したり、ツール入力を書き換えたりできる。
 * 【補足】PreToolUse がすべてのツール呼び出しで発火するのに対し、こちらは「ユーザーに許可を求める
 * ダイアログが出る場面」でだけ発火する。
 */
export interface PermissionRequestInput extends HookInput {
  tool_name: string;
  tool_input: Record<string, unknown>;
  permission_suggestions?: PermissionSuggestion[];
}

/**
 * Permission decision details returned by PermissionRequest hooks.
 * behavior is limited to 'allow'/'deny' — 'ask' is not valid for
 * PermissionRequest hooks (only for PreToolUse permissionDecision).
 *
 * 日本語
 * PermissionRequest フックが返す権限判定の詳細。
 * behavior は 'allow'/'deny' に限られる — 'ask' は PermissionRequest フックでは無効
 * （PreToolUse の permissionDecision でのみ有効）。
 */
export interface HookPermissionDecision {
  /** Permission behavior: allow or deny （権限の振る舞い: allow（許可）または deny（拒否）） */
  behavior: 'allow' | 'deny';
  /** Modified tool input (when allowing with modifications) （書き換え後のツール入力（書き換えたうえで許可する場合）） */
  updatedInput?: Record<string, unknown>;
  /** Updated permission rules （更新後の権限ルール） */
  updatedPermissions?: PermissionUpdate[];
  /** Message to display to the user （ユーザーに表示するメッセージ） */
  message?: string;
  /** Whether to interrupt and show to user （処理を中断してユーザーに見せるかどうか） */
  interrupt?: boolean;
}

/**
 * PermissionRequest hook output
 *
 * 日本語
 * PermissionRequest フックの出力
 */
export interface PermissionRequestOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'PermissionRequest';
    decision?: HookPermissionDecision;
  };
}

/**
 * Specific hook output class for PermissionRequest events.
 *
 * 日本語
 * PermissionRequest イベント専用のフック出力クラス。
 */
export class PermissionRequestHookOutput extends DefaultHookOutput {
  /**
   * Get the permission decision if provided by hook
   *
   * 日本語
   * フックが権限判定を返していれば、それを得る
   */
  getDecision(): HookPermissionDecision | undefined {
    if (this.hookSpecificOutput && 'decision' in this.hookSpecificOutput) {
      const decision = this.hookSpecificOutput['decision'];
      if (typeof decision === 'object' && decision !== null) {
        return decision as HookPermissionDecision;
      }
    }
    return undefined;
  }

  /**
   * Get modified tool input from permission decision
   *
   * 日本語
   * 権限判定から書き換え後のツール入力を得る
   * 【補足】`decision?.updatedInput` はオプショナルチェーン。decision が undefined なら例外にならず undefined になる。
   */
  getUpdatedInput(): Record<string, unknown> | undefined {
    const decision = this.getDecision();
    if (decision?.updatedInput) {
      return decision.updatedInput;
    }
    return undefined;
  }

  /**
   * Get updated permissions from permission decision
   *
   * 日本語
   * 権限判定から更新後の権限ルールを得る（空配列なら undefined）
   */
  getUpdatedPermissions(): PermissionUpdate[] | undefined {
    const decision = this.getDecision();
    if (
      decision?.updatedPermissions &&
      decision.updatedPermissions.length > 0
    ) {
      return decision.updatedPermissions;
    }
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// PermissionDenied event
// ---------------------------------------------------------------------------
// PermissionDenied イベント

/**
 * PermissionDenied hook input — fired when auto mode's classifier denies a tool call.
 * Hooks can request a retry.
 *
 * 日本語
 * PermissionDenied フックの入力 — auto モードの分類器（classifier）がツール呼び出しを拒否したときに発火する。
 * フックは再試行を要求できる。
 */
export interface PermissionDeniedInput extends HookInput {
  tool_name: string;
  tool_input: Record<string, unknown>;
  tool_use_id: string;
  reason: string;
}

/**
 * PermissionDenied hook output
 *
 * 日本語
 * PermissionDenied フックの出力
 */
export interface PermissionDeniedOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'PermissionDenied';
    /** Whether to retry the tool call （ツール呼び出しを再試行するかどうか） */
    retry?: boolean;
  };
}

/**
 * Specific hook output class for PermissionDenied events.
 *
 * 日本語
 * PermissionDenied イベント専用のフック出力クラス。
 */
export class PermissionDeniedHookOutput extends DefaultHookOutput {
  /**
   * Check if a retry was requested by hook
   *
   * 日本語
   * フックが再試行を要求したか調べる
   */
  shouldRetry(): boolean {
    if (this.hookSpecificOutput && 'retry' in this.hookSpecificOutput) {
      return this.hookSpecificOutput['retry'] === true;
    }
    return false;
  }
}

/**
 * Hook execution outcome.
 *
 * - `success`:            Hook ran and condition was met (ok=true for agent hooks).
 * - `blocking`:           Hook ran and condition was NOT met (ok=false for agent hooks).
 * - `non_blocking_error`: Hook execution itself failed (runtime error, crash).
 * - `cancelled`:          Hook did not produce a result (timeout, max turns, abort).
 *
 * 日本語
 * フック実行の結果（outcome）。
 *
 * - `success`:            フックが実行され、条件を満たした（agent フックでは ok=true）。
 * - `blocking`:           フックが実行され、条件を満たさなかった（agent フックでは ok=false）。
 * - `non_blocking_error`: フックの実行そのものが失敗した（実行時エラー、クラッシュ）。処理は止めない。
 * - `cancelled`:          フックが結果を出さなかった（タイムアウト、最大ターン到達、中断）。
 */
export type HookOutcome =
  | 'success'
  | 'blocking'
  | 'non_blocking_error'
  | 'cancelled';

/**
 * Hook execution result
 *
 * 日本語
 * フックの実行結果
 * 【補足】hookRunner.ts が 1 フックの実行ごとに作り、hookAggregator 等が複数の結果をまとめて最終判定にする。
 */
export interface HookExecutionResult {
  hookConfig: HookConfig;
  eventName: HookEventName;
  success: boolean;
  /** Structured outcome. When present, takes precedence over `success`. （構造化された結果。存在する場合は `success` より優先される。） */
  outcome?: HookOutcome;
  output?: HookOutput;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  duration: number;
  error?: Error;
  /** The format of the output provided by the hook （フックが出力した内容の形式（json か text か）） */
  outputFormat?: 'json' | 'text';
  /**
   * Optional failure-cause discriminator used by attachment construction to
   * compose CC-compatible display text. `spawn` covers child.on('error')
   * (ENOENT, EACCES, etc.); `timeout`/`cancelled` cover the forced-settle
   * branches in `settleForced`; `schema` covers stdout JSON that parses but
   * fails the strict hook output schema (sync command hooks only).
   *
   * 日本語
   * 失敗原因を区別する任意の値。アタッチメント構築時に CC（Claude Code）互換の表示テキストを組み立てるのに使う。
   * `spawn` は child.on('error')（ENOENT、EACCES など＝起動自体の失敗）、`timeout`/`cancelled` は
   * `settleForced` 内の強制決着の分岐、`schema` は stdout の JSON はパースできたが厳格なフック出力スキーマに
   * 合わなかった場合（同期 command フックのみ）を表す。
   */
  failureKind?: 'spawn' | 'timeout' | 'cancelled' | 'schema';
}

/**
 * Controls how hookRunner reacts when stdout JSON parses but fails the strict
 * hook output schema:
 * - `'strict'` — sync command hook path (CC parity: `qXn` drops plain text on
 *    schema failure and surfaces a non-blocking error attachment).
 * - `'plain-text-fallback'` — async / asyncRewake path (CC parity: `Yal` does
 *    no schema validation; the CLI still validates but falls back to plain
 *    text so the existing pendingAsyncContexts injection in
 *    `hookEventHandler.ts` keeps working unchanged).
 *
 * 日本語
 * stdout の JSON がパースはできたが厳格なフック出力スキーマに合わなかったとき、hookRunner がどう反応するかを制御する:
 * - `'strict'` — 同期 command フックの経路（CC と同等: `qXn` はスキーマ不一致時にプレーンテキストを捨て、
 *    非ブロッキングのエラーアタッチメントを出す）。
 * - `'plain-text-fallback'` — async / asyncRewake の経路（CC と同等: `Yal` はスキーマ検証をしない。CLI は検証は
 *    するがプレーンテキストにフォールバックするので、`hookEventHandler.ts` にある既存の pendingAsyncContexts
 *    注入処理がそのまま動き続ける）。
 * 【補足】`qXn` / `Yal` は参照実装（Claude Code）の難読化された関数名と思われる【推測】。
 */
export type SchemaFailureMode = 'strict' | 'plain-text-fallback';

/**
 * Hook execution plan for an event
 *
 * 日本語
 * あるイベントに対するフックの実行計画
 * 【補足】hooks/hookPlanner.ts がイベントと matcher から実行すべきフックを選び、
 * 同期で実行するもの（hookConfigs）と、バックグラウンドで実行するもの（asyncHookConfigs）に分けて作る。
 */
export interface HookExecutionPlan {
  eventName: HookEventName;
  hookConfigs: HookConfig[];
  sequential: boolean;
  /** Hooks marked as async that should run in the background （async 指定され、バックグラウンドで実行するフック） */
  asyncHookConfigs: HookConfig[];
  /** The match query from the event context (toolName or trigger), used to construct hookIdentity （イベントコンテキストから得た照合クエリ（toolName やトリガー）。hookIdentity の組み立てに使う） */
  matchQuery?: string;
}
