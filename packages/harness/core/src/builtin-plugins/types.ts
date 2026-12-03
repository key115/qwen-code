/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 組み込みプラグイン（製品に同梱される信頼済みの npm プラグイン）とホスト（core/CLI）の
// 間の契約（インターフェース・型）を定義する。実行時のコードは無く型だけのファイル。
// - プラグイン本体: BuiltinPlugin（registry.ts の BuiltinPluginRegistry が管理）
// - ホストがプラグインへ渡す文脈: BuiltinPluginContext（プロセス単位）、BuiltinPluginSessionContext（セッション単位）
// - 提供物: スキル、フック（コマンド型 / インプロセスのランタイム型）、エージェント定義、出力スタイル、ツール
// ランタイムフックの実行時文脈 BuiltinRuntimeExecutionContext は hooks/hookRunner.ts で組み立てられる。
// 設計方針として、プラグインには core の Config インスタンスを直接見せない（結合度を下げ、セッション状態の誤用を防ぐ）。
import type { TaskRegistry } from '../tasks/task-registry.js';
import type { SkillDefinition } from '@qwen-code/resource';
import type { LocalAgentDefinition } from '../agents/types.js';
import type { OutputStyleConfig } from '../prompts/outputStyles/types.js';
import type { AnyDeclarativeTool } from '../tools/tools.js';
import type { HostToolChecker } from '../tools/tool-checkers/rule-precedence.js';
import type { CommandHookEnv } from '../hooks/types.js';
import type {
  McpToolContext,
  SkillHookContext,
  SubagentHookContext
} from '../hooks/types.js';
import type { TurnTimingSnapshot } from '../utils/turnTiming.js';

// ---------------------------------------------------------------------------
// Plugin lifecycle
// （プラグインのライフサイクル）
// ---------------------------------------------------------------------------

// 【補足】apiVersion はリテラル型 `1`（値 1 以外は型エラー）。将来の互換性判定用で、registry.ts でも実行時に検査する。
// `getXxx?()` はすべて任意実装のメソッド。
/** A plugin instance created by the product and initialized when context is ready. （製品が生成し、コンテキストの準備ができた時点で初期化されるプラグインのインスタンス） */
export interface BuiltinPlugin {
  readonly apiVersion: 1;
  readonly id: string;
  initialize(context: BuiltinPluginContext): Promise<void>;
  getSkillDefinitions?(
    context?: BuiltinPluginSessionContext,
  ): readonly BuiltinPluginSkillDefinition[];
  getHooks?(
    context?: BuiltinPluginSessionContext,
  ): readonly BuiltinHookDefinition[];
  /**
   * Agent definitions registered as trusted built-ins for this product.
   * Return fresh objects on every call: the host tags `metadata.source` on the
   * returned instances and applies settings overrides on top of them.
   *
   * 日本語
   * この製品の信頼済み組み込みとして登録されるエージェント定義。
   * 呼び出しのたびに新しいオブジェクトを返すこと。ホストは返されたインスタンスに `metadata.source` を書き込み、
   * その上に設定による上書きを適用する（同じオブジェクトを使い回すと書き換えが蓄積してしまう）。
   */
  getAgentDefinitions?(): readonly LocalAgentDefinition[];
  /** Output styles contributed by this product; visible ones act as built-ins. （この製品が提供する出力スタイル。表示対象のものは組み込みとして扱われる） */
  getOutputStyleDefinitions?(): readonly OutputStyleConfig[];
  getTools?(): readonly AnyDeclarativeTool[];
  /** Read before initialize(), while the host constructs PermissionManager. （initialize() より前、ホストが PermissionManager を構築している最中に読まれる） */
  getToolCheckers?(): ReadonlyMap<string, HostToolChecker>;
  dispose(): Promise<void>;
}

// 【補足】`new (): BuiltinPlugin` はコンストラクトシグネチャ（引数なしで new できるクラス型）を表す。
/** Plugin class instantiated by the product; the host supplies context during initialization. （製品がインスタンス化するプラグインクラス。コンテキストは初期化時にホストが渡す） */
export interface BuiltinPluginConstructor {
  new (): BuiltinPlugin;
}

// 【補足】ターミナルコマンドが使う汎用ランタイム機能。ワークスペース（作業ディレクトリ）単位で準備・設定取得する。
export interface BuiltinPluginRuntime {
  /** Prepare shared runtime/auth/network state for one command workspace. （1 つのコマンド用ワークスペースについて、共有のランタイム・認証・ネットワーク状態を準備する） */
  prepare(workspacePath: string): Promise<void>;
  /** Read one effective setting section for a workspace on demand. （ワークスペースの実効設定のうち 1 セクションを必要に応じて読む） */
  getSetting(workspacePath: string, section: string): Promise<unknown>;
}

/** 宿主向随产品打包的可信 npm 插件提供的能力，不暴露 Core 的 Config 实例。 （ホストが、製品に同梱される信頼済み npm プラグインへ提供する機能。Core の Config インスタンスは公開しない。※原文は中国語） */
export interface BuiltinPluginContext {
  /** 应用退出只取消尚未完成的准备；不等于某个会话取消。 （アプリ終了時は未完了の準備処理だけを取り消す。特定セッションの取り消しとは別物。※原文は中国語） */
  readonly signal?: AbortSignal;
  /** Generic runtime capabilities used by terminal commands. （ターミナルコマンドが使う汎用ランタイム機能） */
  readonly runtime?: BuiltinPluginRuntime;

  /** 当前启动模式：本地交互式 TUI 为 interactive，非交互入口为 headless。 （現在の起動モード。ローカルの対話型 TUI なら interactive、非対話の入口なら headless。※原文は中国語） */
  readonly mode: 'interactive' | 'headless';

  /** 本地交互式 TUI 会话为 true；远程恢复会话与非交互入口不设置。 （ローカルの対話型 TUI セッションなら true。リモートで復元したセッションや非対話の入口では設定しない。※原文は中国語） */
  readonly localSession?: boolean;

  /**
   * Read one launch-scoped setting supplied by the current invocation, such as
   * SDK `--settings` overrides. This does not include user, project, or local
   * settings and does not re-read files after startup.
   *
   * 日本語
   * 現在の起動（invocation）で与えられた、起動単位の設定を 1 つ読む（例: SDK の `--settings` による上書き）。
   * user / project / local の設定は含まず、起動後にファイルを読み直すこともない。
   */
  getLaunchSetting(section: string): unknown;

  /**
   * 判断配置来源是否被当前 --setting-sources 允许。
   * 插件自行读取配置文件时必须遵守该过滤结果。
   *
   * 日本語（※原文は中国語）
   * 設定の取得元（user / project / local）が、現在の --setting-sources で許可されているかを判定する。
   * プラグインが自分で設定ファイルを読む場合は、この絞り込み結果に従わなければならない。
   */
  isSettingSourceAllowed(source: 'user' | 'project' | 'local'): boolean;

  /**
   * 插件贡献发生变化后，通知宿主重新读取并加载 Hook/Skill，同时刷新现有展示。
   * 通常用于后台策略更新；宿主配置变更本身已有重载流程，无需重复通知。
   *
   * 日本語（※原文は中国語）
   * プラグインの提供物が変わった後に、ホストへ Hook/Skill の再読み込みを通知し、同時に既存の表示も更新させる。
   * 通常はバックグラウンドでのポリシー更新に使う。ホスト自身の設定変更には既に再読み込みの流れがあるので、重ねて通知する必要はない。
   * 【補足】実体は registry.ts の BuiltinPluginRegistry.notifyChanged()（subscribeChanged() の登録リスナーを全部呼ぶ）。
   */
  notifyChanged(): Promise<void>;

  /**
   * 宿主基础初始化就绪、首轮资源加载已启动后完成，不代表所有后台加载都已结束。
   * 插件可据此启动后台轮询；不要在 initialize() 中等待它，否则会阻塞宿主就绪。
   *
   * 日本語（※原文は中国語）
   * ホストの基本初期化が整い、初回のリソース読み込みが開始された後に完了する。すべてのバックグラウンド読み込みが
   * 終わったことを意味するわけではない。プラグインはこれを合図にバックグラウンドのポーリングを始めてよい。
   * initialize() の中でこれを待ってはならない（ホストの準備完了がブロックされ、デッドロックになる）。
   */
  whenReady(): Promise<void>;
}

/**
 * Session-scoped view passed to contribution readers. The process-level
 * context above is created once; this view exposes the session that is
 * currently loading skills/hooks.
 *
 * 日本語
 * 提供物を読み取る側（getSkillDefinitions / getHooks）に渡される、セッション単位のビュー。
 * 上のプロセス単位のコンテキストは 1 回だけ作られるが、このビューはスキル/フックを読み込み中のセッションを表す。
 */
export interface BuiltinPluginSessionContext {
  /** 当前会话合并后的完整 settings 快照。 （現在のセッションの、マージ済みの完全な settings スナップショット。※原文は中国語） */
  getSettings(): unknown;
}

// ---------------------------------------------------------------------------
// Plugin contributions
// （プラグインの提供物）
// ---------------------------------------------------------------------------

export type BuiltinPluginSkillDefinition = SkillDefinition & {
  /**
   * 为 true 时遵守 --disable-builtin-skills / --enable-builtin-skills；
   * 省略 = 保持现状（产品能力类 skill 始终加载，例如 imagegen/security）。
   *
   * 日本語（※原文は中国語）
   * true のときは --disable-builtin-skills / --enable-builtin-skills に従う。
   * 省略時 = 現状維持（製品機能系のスキルは常に読み込む。例: imagegen/security）。
   * 【補足】`SkillDefinition & {...}` は交差型（intersection type）で、既存の型にフィールドを追加した型を作る。
   */
  respectBuiltinSkillSwitch?: boolean;
};

/** Shared fields for builtin hook contributions. （組み込みフック提供物に共通のフィールド。event はフックイベント名、matcher は対象の絞り込み） */
interface BuiltinHookBaseDefinition {
  event: string;
  matcher?: string;
  timeout?: number;
  sequential?: boolean;
  statusMessage?: string;
}

// 【補足】外部コマンド（シェルスクリプト等）を子プロセスで実行するフック。`action?: never` は
// 「action を持ってはならない」ことを型で表し、ランタイム型フック（BuiltinRuntimeHookDefinition）との取り違えを防ぐ。
/** Command-hook contribution. The host validates the event when applying it. （コマンド型フックの提供物。イベント名の妥当性は適用時にホストが検証する） */
export interface BuiltinCommandHookDefinition
  extends BuiltinHookBaseDefinition {
  type?: 'command';
  /** Narrow execution to a tool name and optional primary-argument glob. （実行対象を、ツール名と任意の主引数の glob で絞り込む） */
  if?: string;
  command: string;
  /** Execute without a shell when args is provided. （args が指定された場合はシェルを介さずに実行する） */
  args?: string[];
  shell?: 'bash' | 'powershell';
  action?: never;
  async?: boolean;
  once?: boolean;
  asyncRewake?: boolean;
  rewakeMessage?: string;
  rewakeSummary?: string;
  pluginRoot?: string;
  pluginId?: string;
  /** Static values or a function resolving the complete hook env on every execution. （静的な値、または実行のたびにフック用の環境変数一式を解決する関数） */
  env?: CommandHookEnv;
}

// 【補足】ファイル書き込みが完了したときの事実（どのファイルに、元の内容・提案内容・実際に書いた内容）。
// ランタイムフックの入力（BuiltinRuntimeHookInput.file_write）として渡され、書き込みの帰属記録などに使われる【推測】。
export interface BuiltinRuntimeFileWrite {
  file_path: string;
  workspace_path: string;
  original_content: string;
  proposed_content: string;
  written_content: string;
  business_id?: string;
  request_set_id?: string;
  /** Optional application-provided context for the completed write. （完了した書き込みについて、アプリケーションが任意で提供する文脈） */
  orphan?: boolean;
  task_id?: string;
  config_snapshot_id?: string;
  product?: string;
  scenario?: string;
}

/** Tool facts present for PreToolUse and PostToolUse runtime events. （PreToolUse / PostToolUse のランタイムイベントで渡されるツール関連の情報） */
export interface BuiltinRuntimeToolUseFacts {
  tool_use_id?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
  mcp_context?: McpToolContext;
  skill_context?: SkillHookContext;
  subagent_context?: SubagentHookContext;
  original_request_name?: string;
}

export type BuiltinRuntimeQueryEndReason =
  | 'end_turn'
  | 'abort'
  | 'max_turns'
  | 'error'
  | 'repeated_tool_call_denied';

// 【補足】クエリ（ユーザー入力 1 回分の処理）の終了理由。通常終了・中断・最大ターン到達・エラー・ツール呼び出しの繰り返し拒否。
/** Facts present when a top-level query reaches QueryEnd. （トップレベルのクエリが QueryEnd に達したときの情報） */
export interface BuiltinRuntimeQueryEndFacts {
  request_set_id?: string;
  business_id?: string;
  reason?: BuiltinRuntimeQueryEndReason;
}

export type BuiltinRuntimeSessionEndReason =
  | 'clear'
  | 'resume'
  | 'logout'
  | 'prompt_input_exit'
  | 'bypass_permissions_disabled'
  | 'other';

/** Facts present when a session reaches SessionEnd. （セッションが SessionEnd に達したときの情報） */
export interface BuiltinRuntimeSessionEndFacts {
  reason?: BuiltinRuntimeSessionEndReason;
}

// 【補足】フィールド名がスネークケース（session_id 等）なのは、コマンド型フックへ JSON で渡す入力形式に合わせているため【推測】。
/** Base input passed to an in-process runtime hook. （インプロセスのランタイムフックに渡される基本入力） */
export interface BuiltinRuntimeHookInput extends BuiltinRuntimeToolUseFacts {
  /** Only present on the internal ImagePrepare event. （内部イベント ImagePrepare のときだけ存在する） */
  images?: import('../hooks/imagePrepare.js').ImagePrepareInput['images'];
  imageModel?: import('../hooks/imagePrepare.js').ImagePrepareInput['imageModel'];
  failureMode?: 'keep' | 'throw';
  session_id: string;
  transcript_path: string;
  cwd: string;
  hook_event_name: string;
  /** Present on SessionStart. （SessionStart のときに存在する。セッション開始の契機） */
  source?: 'startup' | 'resume' | 'clear' | 'new' | 'compact';
  model?: string;
  permission_mode?: string;
  agent_id?: string;
  agent_type?: string;
  request_set_id?: string;
  /** Current session workspace directories (target dir + added dirs). （現在のセッションのワークスペースディレクトリ（対象ディレクトリ + 追加ディレクトリ）） */
  workspace_dirs?: readonly string[];
  business_id?: string;
  reason?: BuiltinRuntimeQueryEndReason | BuiltinRuntimeSessionEndReason;
  /** Runtime-only completed-write facts; omitted from serialized hook types. （実行時のみの「書き込み完了」情報。シリアライズされるフック型には含まれない） */
  file_write?: BuiltinRuntimeFileWrite;
}

// 【補足】decision はツール実行の可否（許可・拒否・確認・保留）、continue=false で処理を止める、
// modelInjection はモデルへ注入する追加テキスト、など。
/** General runtime hook output fields understood by the host HookSystem. （ホストの HookSystem が解釈する、ランタイムフック出力の汎用フィールド） */
export interface BuiltinRuntimeHookOutput {
  async?: true;
  asyncTimeout?: number;
  continue?: boolean;
  stopReason?: string;
  suppressOutput?: boolean;
  systemMessage?: string;
  stdoutContent?: string;
  decision?: 'allow' | 'deny' | 'ask' | 'defer';
  reason?: string;
  modelInjection?: string;
  hookSpecificOutput?: Record<string, unknown>;
}

/** Stable owner identity, with live session values. Never exposes Config to hooks. （安定した所有者の識別情報と、現在のセッションの値。フックには決して Config を公開しない） */
export interface BuiltinSessionContext {
  readonly sessionId: string;
  readonly projectRoot: string;
  readonly workingDir: string;
  readonly transcriptPath: string;
  readonly taskRegistry: TaskRegistry | undefined;
  readonly disposed: boolean;
  /**
   * Called synchronously when this session runtime's Config is disposed, not
   * when its conversation ID changes (/clear or /resume). Plugins release
   * their own resources. Returns an unsubscribe function; late subscribers
   * are called immediately. Callbacks must perform synchronous teardown.
   *
   * 日本語
   * このセッションランタイムの Config が破棄されたときに同期的に呼ばれる。会話 ID が変わったとき
   * （/clear や /resume）には呼ばれない。プラグインは自分のリソースを解放する。登録解除用の関数を返す。
   * 既に破棄された後に登録したリスナーは即座に呼ばれる。コールバックは同期的に後始末を行わなければならない。
   */
  onDispose(callback: () => void): () => void;
  getArtifactProjectRoots(): Promise<string[]>;
}

/**
 * Runtime execution context passed to a Runtime hook action alongside the
 * abort signal. Represents the actual runtime of the invocation (not the
 * plugin's initialize-time context) so a plugin can read the currently active
 * session's settings and entry-point flags. Hosts must supply this from the
 * live runtime; they must not construct it from a snapshot taken at plugin
 * initialize. Plugins that receive `undefined` (older dispatchers, tests
 * without a mock) must not fall back to enabling policy-sensitive behavior.
 *
 * 日本語
 * ランタイムフックのアクションに、中断シグナル（AbortSignal）と並んで渡される実行時コンテキスト。
 * プラグインの initialize 時点のコンテキストではなく、その呼び出しの実際のランタイムを表すので、
 * プラグインは現在アクティブなセッションの設定や入口のフラグを読める。ホストはこれを実行中のランタイムから
 * 渡さなければならず、プラグイン初期化時に取ったスナップショットから組み立ててはならない。
 * `undefined` を受け取ったプラグイン（古いディスパッチャーや、モックの無いテスト）は、
 * ポリシーに関わる動作を有効にする方向へフォールバックしてはならない（安全側に倒す）。
 * 【補足】組み立てているのは hooks/hookRunner.ts。
 */
export interface BuiltinRuntimeExecutionContext {
  readonly observedAtMs?: number;
  readonly conversationFeatures?: Readonly<Record<string, unknown>>;
  /** Selected business model's display name collected from the session catalog. （セッションのカタログから取得した、選択中の業務モデルの表示名） */
  readonly selectedModelDisplayName?: string;
  readonly conversationUsage?: import('../usage/conversation-metering.js').ConversationUsage;
  readonly sessionMetrics?: import('../hooks/types.js').HookRequestAttribution['sessionMetrics'];
  readonly extensionFeatures?: Readonly<
    import('../extensions/extension-features.js').ExtensionFeatures
  >;
  readonly extensionExecution?: Readonly<
    import('../extensions/extension-features.js').ExtensionExecutionFields
  >;
  readonly businessId?: string;
  readonly requestSetId?: string;
  readonly turnTiming?: TurnTimingSnapshot;
  getSessionContext?(): BuiltinSessionContext;
  /** True for non-interactive SDK entry points and other headless embedders. （非対話の SDK 入口やその他のヘッドレスな組み込み利用なら true） */
  isSdkMode: boolean;
  /**
   * Read a named setting section from the configuration snapshot loaded at
   * process start. Returns `undefined` when the section is absent or when
   * the host has no settings source wired. The host never returns its Config
   * instance, does not re-read files, and does not know which plugin owns
   * which section. Hot reloads are not observed by this channel; plugins
   * whose behavior depends on settings changes should require a restart.
   *
   * 日本語
   * プロセス起動時に読み込んだ設定スナップショットから、名前付きの設定セクションを読む。
   * セクションが無い場合や、ホストに設定の取得元が接続されていない場合は `undefined` を返す。
   * ホストは自分の Config インスタンスを返さず、ファイルを読み直さず、どのプラグインがどのセクションを
   * 所有するかも知らない。この経路ではホットリロードは反映されないので、設定変更に動作が依存するプラグインは
   * 再起動を求めるべきである。
   */
  getSetting(section: string): unknown;
}

export interface BuiltinRuntimeHookOptions {
  signal: AbortSignal;
  /** Live runtime context for this invocation; see docs on the type. （この呼び出しの実行時コンテキスト。詳細は型のドキュメントを参照） */
  execution?: BuiltinRuntimeExecutionContext;
}

// 【補足】戻り値の `void | null` は「出力なし」を表す。非同期関数として実装する。
/** In-process equivalent of the host HookAction contract. （ホストの HookAction 契約の、インプロセス版） */
export type BuiltinRuntimeHookAction = (
  input: BuiltinRuntimeHookInput,
  options?: BuiltinRuntimeHookOptions,
) => Promise<BuiltinRuntimeHookOutput | void | null>;

// 【補足】子プロセスを起動せず、同じ Node プロセス内で action 関数を直接呼ぶフック。
// `command?: never` などで、コマンド型フック専用のフィールドを持てないようにしている。
/** In-process runtime-hook contribution. （インプロセスで実行されるランタイムフックの提供物） */
export interface BuiltinRuntimeHookDefinition
  extends BuiltinHookBaseDefinition {
  type: 'runtime';
  name: string;
  action: BuiltinRuntimeHookAction;
  /** Product-internal capability that remains active when user hooks are disabled. （ユーザーフックが無効化されていても有効なまま残る、製品内部の機能） */
  internal?: boolean;
  /** Allows an already-completed file write to be attributed after cancellation. （取り消し後でも、既に完了したファイル書き込みの帰属記録を行えるようにする） */
  runAfterCancellation?: 'completed-file-write';
  command?: never;
  async?: never;
  pluginRoot?: never;
  pluginId?: never;
  env?: never;
}

// 【補足】フック提供物はコマンド型かランタイム型のどちらか。`type` フィールドで判別する
// （コマンド型は type 省略可なので、'runtime' でなければコマンド型とみなす）。
export type BuiltinHookDefinition =
  | BuiltinCommandHookDefinition
  | BuiltinRuntimeHookDefinition;

/**
 * Tools a plugin contributes to the host registry.
 *
 * A tool is an ordinary host tool instance (`DeclarativeTool`), exactly like
 * the CLI's own tools and its slash/terminal command contributions: the plugin
 * constructs it and the host registers it as-is. Contributing a name the host
 * already uses replaces that tool outright; plugins may also add new names.
 *
 * 日本語
 * プラグインがホストのレジストリへ提供するツール。
 *
 * ツールは通常のホストツールのインスタンス（`DeclarativeTool`）で、CLI 自身のツールや
 * スラッシュ/ターミナルコマンドの提供物とまったく同じ扱いである。プラグインがインスタンスを作り、
 * ホストはそれをそのまま登録する。ホストが既に使っている名前を提供すると、そのツールは丸ごと置き換えられる。
 * プラグインは新しい名前のツールを追加してもよい。
 *
 * 【注意: 実装との差異】このコメントの後に対応する宣言が無く、ファイル末尾で宙に浮いている。
 * 実際の提供口は BuiltinPlugin.getTools()、登録処理は tool.ts の syncBuiltinPluginTools()。
 */
