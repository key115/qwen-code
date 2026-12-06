/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FunctionDeclaration, PartListUnion } from '@google/genai';
import type {
  PluginMarketplaceMetadata,
  McpMarketplaceMetadata,
} from '@qwen-code/resource';
import { ToolErrorType } from './tool-error.js';
import type { GrepMatch } from './grep-utils.js';
import type { ShellExecutionConfig } from '../services/shellExecutionService.js';
import {
  SchemaValidator,
  type SchemaValidationMode,
} from '../utils/schemaValidator.js';
import {
  ToolParameterValidationError,
  captureParameterShapes,
  createSchemaDiagnosticData,
  createToolParameterDiagnosticData,
  createUnknownBuildDiagnosticData,
  getToolParameterDiagnosticData,
} from './tool-parameter-diagnostics.js';
import { coerceContainerArgsToSchema } from '../utils/coerceArgs.js';
import type { SubagentProgress } from '../agents/types.js';
import type { McpToolContext, SubagentHookContext } from '../hooks/types.js';
import type {
  AgentToolBackgroundLaunchResult,
  AgentToolTeammateSpawnedResult,
} from '../agents/agent-tool-result.js';
import type { QuestionAnnotation } from './ask-user-types.js';
import type {
  PermissionDecision,
  InterruptBehavior,
  ToolInvocationOrigin,
  ToolUseContext,
} from './tool-types.js';
import type { McpCallResult, McpResultMeta } from '../mcp/tools/mcp-result.js';
import { CoreToolCallStatus } from '../tool-executor/types.js';
import {
  SCRIPT_STATUSES,
  type CompactToolMatch,
  type ProgrammaticContract,
  type ScriptStatus,
  type ToolExposureHints,
} from '../codemode/types.js';
import { textContract } from '../codemode/contracts.js';

// 【補足】このファイルの役割: エージェントが呼び出す「ツール（Tool Calling の実体）」の共通基盤。
// - ToolInvocation / BaseToolInvocation: 検証済み引数で 1 回分の実行を表すオブジェクト
// - ToolBuilder / DeclarativeTool / BaseDeclarativeTool: ツール定義（名前・説明・JSON Schema）と
//   「モデルからの生の引数を検証して ToolInvocation を作る」build() を提供する抽象基底クラス
// - ToolResult: ツール実行結果（LLM に返す llmContent と UI 表示用 returnDisplay など）
// - 各ツール固有の表示用結果型（GrepResult, FileWriteResult など）と型ガード関数、Kind 列挙
// read-file.ts / shell.ts / write-file.ts / web-fetch.ts など全ツールがここを継承・参照し、
// tool-executor/ 配下の実行系（hooks・権限確認・結果の切り詰め）がこの型を前提に動く。
// Java で言えば「Tool インターフェース + テンプレートメソッドの抽象クラス + DTO 群」の集合。

// 【補足】既定の「露出ヒント」なし。Object.freeze で不変にし、全インスタンスで共有する。
const NO_EXPOSURE_HINTS: ToolExposureHints = Object.freeze({});

// Re-export enhanced types for convenient access
// 便利に参照できるよう、拡張された型をここから再エクスポートする
// （利用側は tool-types.ts ではなく tools.ts から import できる）。
export type {
  PermissionDecision,
  InterruptBehavior,
  ToolInvocationOrigin,
  ToolUseContext,
};

/**
/**
 * Supported decisions for forcing tool execution behavior.
 *
 * 日本語
 * ツール実行の振る舞いを強制するときに指定できる判定値。
 * 'allow'＝許可、'deny'＝拒否、'ask_user'＝ユーザーに確認する。
 * 【補足】TypeScript の文字列リテラルのユニオン型で、Java の enum に近い役割を持つ。
 * （1 行目の重複した `/**` は元ソースのまま。JSDoc 内の単なるテキストとして扱われる）
 */
export type ForcedToolDecision = 'allow' | 'deny' | 'ask_user';

/**
 * Options bag for tool execution, replacing positional parameters that are
 * only relevant to specific tool types.
 *
 * 日本語
 * ツール実行時のオプションをまとめたオブジェクト。特定のツール種別にしか関係しない
 * 引数を位置引数で並べる代わりに、ここに詰めて渡す。
 * 【補足】shellExecutionConfig はシェル系ツール用の実行設定、setExecutionIdCallback は
 * バックグラウンド実行の ID（pid 等）を呼び出し側へ通知するためのコールバック。
 */
export interface ExecuteOptions {
  shellExecutionConfig?: ShellExecutionConfig;
  setExecutionIdCallback?: (executionId: number) => void;
}

/**
 * Represents a validated and ready-to-execute tool call.
 * An instance of this is created by a `ToolBuilder`.
 *
 * 日本語
 * 検証済みで、すぐ実行できる状態のツール呼び出しを表す。
 * このインスタンスは `ToolBuilder`（の build()）によって生成される。
 * 【補足】「ツール定義（DeclarativeTool）」と「1 回分の呼び出し（ToolInvocation）」を分ける設計。
 * モデルが同じツールを何度呼んでも、呼び出しごとに別の Invocation が作られ、
 * 権限確認 → hooks → execute() の流れで tool-executor 側から使われる。
 * ジェネリクス TParams はツール引数の型、TResult は実行結果の型（Java の <P, R> と同様）。
 */
export interface ToolInvocation<
  TParams extends object,
  TResult extends ToolResult,
> {
  /**
   * The validated parameters for this specific invocation.
   *
   * 日本語
   * この呼び出しに対する検証済みの引数。
   */
  params: TParams;

  /** 注册或构建时固定的所属插件名，不从工具名称或执行中的插件列表推断。 */
  // （上の中国語コメントの訳）登録時またはビルド時に確定した所属プラグイン名。
  // ツール名や実行中のプラグイン一覧から推測した値ではない。
  readonly pluginName?: string;
  readonly pluginMarketplace?: Readonly<PluginMarketplaceMetadata>;

  /**
   * Reads attribution captured from the actual subagent target at build time.
   *
   * 日本語
   * build 時に実際のサブエージェント（subagent）呼び出し先から取得した帰属情報を読み出す。
   * 【補足】hooks（SubagentStart など）に「どのサブエージェント／どのプラグイン由来か」を
   * 渡すために使う。Agent ツール系だけが実装するオプショナルメソッド（`?()`）。
   *
   * @returns An independent copy of the canonical target and plugin attribution,
   * or undefined when no subagent attribution is available.
   * （正規化された呼び出し先とプラグイン帰属情報の独立したコピー。帰属情報が無ければ undefined）
   */
  getSubagentHookContext?(): SubagentHookContext | undefined;

  /**
   * Gets a pre-execution description of the tool operation.
   *
   * 日本語
   * 実行前に「このツールが何をするか」の説明を返す（権限確認ダイアログ等に表示）。
   *
   * @returns A markdown string describing what the tool will do.（ツールの動作を説明する Markdown 文字列）
   */
  getDescription(): string;

  /**
   * Gets a clean title for display in the UI (e.g. the raw command without metadata).
   * If not implemented, the UI may fall back to getDescription().
   *
   * 日本語
   * UI 表示用の簡潔なタイトルを返す（例: メタ情報を除いたコマンド文字列そのもの）。
   * 未実装なら UI は getDescription() にフォールバックすることがある。
   * @returns A string representing the tool call title.（ツール呼び出しのタイトル文字列）
   */
  getDisplayTitle?(): string;

  /**
   * Gets conversational explanation or secondary metadata.
   *
   * 日本語
   * 会話的な説明文、または補助的なメタ情報を返す。
   * @returns A string representing the explanation, or undefined.（説明文字列、または undefined）
   */
  getExplanation?(): string;

  /**
   * Determines what file system paths the tool will affect.
   *
   * 日本語
   * このツールが影響を与えるファイルシステム上のパスを返す。
   * 【補足】IDE 連携や UI でのファイル表示、権限判定の対象パスとして使われる。
   * @returns A list of such paths.（該当パスの一覧）
   */
  toolLocations(): ToolLocation[];

  /**
   * Executes the tool with the validated parameters.
   *
   * 日本語
   * 検証済み引数でツールを実行する。
   * 【補足】signal（AbortSignal）はユーザーの Esc 等によるキャンセル通知。長い処理は
   * signal.aborted を確認して早期終了する必要がある。updateOutput は実行中の途中経過
   * （シェル出力など）を UI にストリーミングするためのコールバック。
   * @param signal AbortSignal for tool cancellation.（ツールキャンセル用の中断シグナル）
   * @param updateOutput Optional callback to stream output.（出力をストリーミングする任意のコールバック）
   * @param setExecutionIdCallback Optional callback for tools that expose a background execution handle.
   * （バックグラウンド実行ハンドルを公開するツール向けの任意コールバック。
   * 【注意: 実装との差異】実際のシグネチャでは options.setExecutionIdCallback として渡される）
   * @returns Result of the tool execution.（ツール実行結果）
   */
  execute(
    signal: AbortSignal,
    updateOutput?: (output: ToolLiveOutput) => void,
    options?: ExecuteOptions,
  ): Promise<TResult>;

  /**
   * Executes the tool using a unified ToolUseContext.
   *
   * This is the preferred entry point called by executeToolWithHooks.
   * The default implementation in BaseToolInvocation delegates to
   * execute(signal, updateOutput, options) for backward compatibility.
   *
   * 日本語
   * 統一された実行コンテキスト（ToolUseContext）を使ってツールを実行する。
   * executeToolWithHooks から呼ばれる推奨エントリポイント。BaseToolInvocation の
   * 既定実装は後方互換のため execute(signal, updateOutput, options) に委譲する。
   * 【補足】ToolUseContext には signal / updateOutput / options に加え、セッション状態など
   * 追加情報が入っているため、新しいツールはこちらをオーバーライドすると便利。
   *
   * @param ctx Unified execution context.（統一実行コンテキスト）
   * @returns Result of the tool execution.（ツール実行結果）
   */
  executeWithContext?(ctx: ToolUseContext): Promise<TResult>;

  /**
   * Optionally validates runtime preconditions before hooks, policy checks,
   * and user confirmation run.
   *
   * Return an error ToolResult to stop the invocation, or undefined to
   * continue. Execution must still re-check mutable preconditions after
   * permission is granted.
   *
   * 日本語
   * hooks・ポリシー判定・ユーザー確認より前に、実行時の前提条件を任意で検証する。
   * エラーの ToolResult を返すと呼び出しを中止、undefined を返すと続行する。
   * ただし権限が付与された後も、変化しうる前提条件は実行時に再チェックしなければならない。
   * 【補足】例: 「ファイルが存在しない」なら確認ダイアログを出す前に失敗させ、無駄な確認を防ぐ。
   * 確認待ちの間にファイルが変わることもあるので、execute() 側での再確認も必要
   * （TOCTOU: 検査時と使用時の食い違い対策）。
   */
  validateBeforePermission?(ctx: ToolUseContext): Promise<TResult | undefined>;
}

/**
 * Structured payload used by tools to surface background execution metadata to
 * the CLI UI.
 *
 * NOTE: `pid` is used as the canonical identifier for now to stay consistent
 * with existing types (ExecutingToolCall.pid, ExecutionHandle.pid, etc.).
 * A future rename to `executionId` is planned once the codebase is fully
 * migrated — not done in this PR to keep the diff focused on the abstraction.
 *
 * 日本語
 * ツールがバックグラウンド実行のメタ情報を CLI の UI に伝えるための構造化ペイロード。
 * 注意: 既存の型（ExecutingToolCall.pid, ExecutionHandle.pid など）との一貫性のため、
 * 当面は `pid` を正式な識別子として使う。コードベースの移行が完了したら `executionId` への
 * リネームを予定しているが、抽象化に差分を集中させるためこの PR では行っていない。
 * 【補足】`extends Record<string, unknown>` により、ToolResult.data（任意のキー/値）に
 * そのまま格納できる。
 */
export interface BackgroundExecutionData extends Record<string, unknown> {
  pid?: number;
  command?: string;
  initialOutput?: string;
  totalLines?: number;
  totalBytes?: number;
}

// 【補足】型ガード（type guard）関数。戻り値型 `data is X` は「true を返したら呼び出し側で
// data を X 型として扱ってよい」とコンパイラに伝える TypeScript 固有の構文
// （Java の instanceof + キャストを 1 つにまとめたもの）。各フィールドは「無いか、正しい型か」を確認する。
export function isBackgroundExecutionData(
  data: unknown,
): data is BackgroundExecutionData {
  if (typeof data !== 'object' || data === null) {
    return false;
  }

  const pid = 'pid' in data ? data.pid : undefined;
  const command = 'command' in data ? data.command : undefined;
  const initialOutput =
    'initialOutput' in data ? data.initialOutput : undefined;
  const totalLines = 'totalLines' in data ? data.totalLines : undefined;
  const totalBytes = 'totalBytes' in data ? data.totalBytes : undefined;

  return (
    (pid === undefined || typeof pid === 'number') &&
    (command === undefined || typeof command === 'string') &&
    (initialOutput === undefined || typeof initialOutput === 'string') &&
    (totalLines === undefined || typeof totalLines === 'number') &&
    (totalBytes === undefined || typeof totalBytes === 'number')
  );
}

/**
 * A convenience base class for ToolInvocation.
 *
 * 日本語
 * ToolInvocation を実装するための便利な基底クラス。
 * 【補足】getDisplayTitle / getExplanation / toolLocations / executeWithContext の既定実装を持ち、
 * サブクラスは getDescription() と execute() だけ実装すればよい。コンストラクタ引数の
 * `readonly params` のように引数に修飾子を付けると、同名のフィールド宣言と代入を
 * 同時に行う（TypeScript の parameter properties。Java ではフィールド宣言＋代入が別途必要）。
 */
export abstract class BaseToolInvocation<
  TParams extends object,
  TResult extends ToolResult,
> implements ToolInvocation<TParams, TResult>
{
  constructor(
    readonly params: TParams,
    readonly _toolName?: string,
    readonly _toolDisplayName?: string,
    readonly _serverName?: string,
    readonly _toolAnnotations?: Record<string, unknown>,
  ) {}

  abstract getDescription(): string;

  getDisplayTitle(): string {
    return this.getDescription();
  }

  getExplanation(): string {
    return '';
  }

  toolLocations(): ToolLocation[] {
    return [];
  }

  abstract execute(
    signal: AbortSignal,
    updateOutput?: (output: ToolLiveOutput) => void,
    options?: ExecuteOptions,
  ): Promise<TResult>;

  /** Execute with unified context; delegates to execute() by default. （統一コンテキストで実行する。既定では execute() に委譲） */
  executeWithContext(ctx: ToolUseContext): Promise<TResult> {
    return this.execute(ctx.signal, ctx.updateOutput, ctx.options);
  }

  // 【補足】JSON.stringify() 時に呼ばれる。ログ・テレメトリに引数だけを出し、
  // 内部参照（設定オブジェクト等）を直列化しないようにする。
  toJSON() {
    return {
      params: this.params,
    };
  }
}

/**
 * A type alias for a tool invocation where the specific parameter and result types are not known.
 *
 * 日本語
 * 引数型・結果型を特定しないツール呼び出しの型エイリアス（Java の `ToolInvocation<?, ?>` 相当）。
 */
export type AnyToolInvocation = ToolInvocation<object, ToolResult>;

/**
 * Interface for a tool builder that validates parameters and creates invocations.
 *
 * 日本語
 * 引数を検証し、ToolInvocation（呼び出しオブジェクト）を生成する「ツールビルダー」のインターフェース。
 * 【補足】ツールレジストリに登録されるのはこの形のオブジェクト。モデルに見せる schema と、
 * モデル応答の functionCall 引数から実行オブジェクトを作る build() を持つ。
 */
export interface ToolBuilder<
  TParams extends object,
  TResult extends ToolResult,
> {
  /**
   * The internal name of the tool (used for API calls).
   *
   * 日本語
   * ツールの内部名（API 呼び出し＝モデルの function calling で使う名前）。
   */
  name: string;

  /**
   * The user-friendly display name of the tool.
   *
   * 日本語
   * ユーザー向けの表示名。
   */
  displayName: string;

  /**
   * Description of what the tool does.
   *
   * 日本語
   * ツールが何をするかの説明（モデルに提示され、ツール選択の判断材料になる）。
   */
  description: string;

  /**
   * The kind of tool for categorization and permissions
   *
   * 日本語
   * 分類と権限判定に使うツール種別（Kind）。
   */
  kind: Kind;

  /**
   * Function declaration schema from @google/genai.
   *
   * 日本語
   * @google/genai の FunctionDeclaration 形式のスキーマ（名前・説明・引数の JSON Schema）。
   * @param modelId Optional model identifier to get a model-specific schema.（モデル固有のスキーマを得るための任意のモデル ID）
   */
  getSchema(modelId?: string): FunctionDeclaration;

  /**
   * Function declaration schema for the default model.
   *
   * 日本語
   * 既定モデル向けの FunctionDeclaration スキーマ。
   * @deprecated Use getSchema(modelId) for model-specific schemas.（非推奨。モデル固有スキーマには getSchema(modelId) を使う）
   */
  readonly schema: FunctionDeclaration;

  /**
   * Whether the tool's output should be rendered as markdown.
   *
   * 日本語
   * ツール出力を Markdown として描画するかどうか。
   */
  isOutputMarkdown: boolean;

  /**
   * Whether the tool supports live (streaming) output.
   *
   * 日本語
   * 実行中のライブ（ストリーミング）出力に対応しているかどうか。
   */
  canUpdateOutput: boolean;

  /**
   * Whether the tool is read-only (has no side effects).
   *
   * 日本語
   * 読み取り専用（副作用なし）かどうか。
   */
  isReadOnly: boolean;

  /**
   * Validates raw parameters and builds a ready-to-execute invocation.
   *
   * 日本語
   * 生の引数を検証し、すぐ実行できる呼び出しオブジェクトを組み立てる。
   * @param params The raw, untrusted parameters from the model.（モデルから来た、信頼できない生の引数）
   * @returns A valid `ToolInvocation` if successful. Throws an error if validation fails.
   * （成功時は有効な `ToolInvocation`。検証に失敗したら例外を投げる）
   */
  build(params: TParams): ToolInvocation<TParams, TResult>;
}

/**
 * New base class for tools that separates validation from execution.
 * New tools should extend this class.
 *
 * 日本語
 * 検証と実行を分離したツールの（新方式の）基底クラス。新しいツールはこのクラスを継承すること。
 * 【補足】実際にはさらに下の BaseDeclarativeTool（JSON Schema 検証付き build() を持つ）を
 * 継承するツールが大半。ここでは並行実行可否・破壊的操作か・中断時挙動・自動モード分類器への
 * 入力など、tool-executor や権限システムが参照する「ツールの性質」の既定値を定義する。
 */
export abstract class DeclarativeTool<
  TParams extends object,
  TResult extends ToolResult,
> implements ToolBuilder<TParams, TResult>
{
  declare readonly pluginMarketplace?: Readonly<PluginMarketplaceMetadata>;
  declare readonly mcpMarketplace?: Readonly<McpMarketplaceMetadata>;

  /** How a script receives this tool's result; scripts get the model's text unless a tool projects structure. */
  // スクリプトがこのツールの結果をどう受け取るか。ツールが構造化データを提供しない限り、
  // スクリプトはモデル向けのテキストを受け取る。
  // 【補足】CodeMode（モデルが書いたスクリプトからツールを呼ぶ仕組み、codemode/ 配下）向けの契約。
  get programmatic(): ProgrammaticContract {
    return textContract;
  }
  // 【補足】CodeMode でツールをどう見せるかのヒント。既定は空（特別扱いなし）。
  get exposureHints(): ToolExposureHints {
    return NO_EXPOSURE_HINTS;
  }
  constructor(
    readonly name: string, // 模型可见，调用时使用的 Tool 名称 （モデルに見える、呼び出し時に使うツール名）
    readonly displayName: string, // UI 展示名称、参数校验报错名称 （UI 表示名。引数検証エラーメッセージにも使う）
    readonly description: string, // 模型可见，主 Agent 可以看到的工具描述 （モデルに見える、メインエージェント向けのツール説明）
    readonly kind: Kind, // Tool 分类 （ツール分類）
    readonly parameterSchema: unknown, // 模型可见，工具入参 JSON Schema，模型调用 Tool 后会基于 Schema 进行本地参数校验 （モデルに見える引数の JSON Schema。モデルがツールを呼ぶと、このスキーマでローカルに引数検証する）
    readonly isOutputMarkdown: boolean = true, // Tool 结果是否作为 markdown 渲染 （結果を Markdown として描画するか）
    readonly canUpdateOutput: boolean = false, // Tool 是否支持执行期间持续更新输出。 （実行中に出力を逐次更新できるか）
    readonly pluginName?: string, // Tool 来源 Plugin 的可读名称。 （ツール提供元プラグインの表示名）
    readonly pluginId?: string, // Tool 来源 Plugin 的稳定唯一标识。 （ツール提供元プラグインの安定した一意 ID）
  ) {}

  /** Stable legacy class name for configuration matching across product subclasses. （製品ごとのサブクラスをまたいで設定と照合するための、安定した旧クラス名） */
  readonly configurationName?: string;

  // 【補足】プロトタイプ（クラス）を保ったまま、自身のフィールドを浅くコピーした複製を返す。
  // 戻り値型 `this` はサブクラスで呼んだらサブクラス型が返ることを表す（Java の共変戻り値に近い）。
  clone(): this {
    return Object.assign(
      // eslint-disable-next-line eslint-js/no-restricted-syntax
      Object.create(Object.getPrototypeOf(this)),
      this,
    ) as this;
  }

  toJSON() {
    return {
      name: this.name,
      displayName: this.displayName,
      description: this.description,
      kind: this.kind,
      parameterSchema: this.parameterSchema,
    };
  }

  // 【補足】Kind が Read/Search/Fetch のいずれかなら読み取り専用とみなす（READ_ONLY_KINDS はファイル末尾）。
  get isReadOnly(): boolean {
    return READ_ONLY_KINDS.includes(this.kind);
  }

  /** Override for input-dependent concurrency decisions. （入力に応じて並行実行可否を変えたい場合にオーバーライドする） */
  // 【補足】tool-executor はモデルが 1 ターンで複数のツールを呼んだとき、true のものを並列実行し、
  // false のものは排他的に順番に実行する。既定は「読み取り専用なら並列 OK」。
  isConcurrencySafe(_input?: TParams): boolean {
    return this.isReadOnly;
  }

  // 【補足】削除など取り消しにくい操作か。権限判定・表示で参照される（既定は false）。
  isDestructive(_input?: TParams): boolean {
    return false;
  }

  // 【補足】ワークスペース外の「開かれた世界」（ネットワーク等）に作用するか（既定は false）。
  isOpenWorld(_input?: TParams): boolean {
    return false;
  }

  // 【補足】ユーザーが割り込み（新しい入力）をしたときの挙動。'block' は実行完了を待つ既定値。
  interruptBehavior(): InterruptBehavior {
    return 'block';
  }

  /**
   * Whether this tool requires user interaction to function at all
   * (bypass-immune): its ask decision survives every permission mode,
   * including bypassPermissions, because what the dialog collects cannot be
   * supplied by anything other than the user.
   *
   * AskUserQuestion qualifies because it exists to collect an answer; the plan
   * lifecycle tools qualify because entering and leaving plan mode is a
   * workflow decision no mode can make on the user's behalf.
   *
   * 日本語
   * このツールが機能するためにそもそもユーザーとの対話を必要とするか（バイパス不可）。
   * true なら「確認する（ask）」判定は bypassPermissions を含むどの権限モードでも残る。
   * ダイアログで集める情報はユーザー以外には提供できないからである。
   * AskUserQuestion は回答を集めるためのツールなので該当する。プランモードの開始・終了ツールも、
   * プランモードへの出入りはどのモードもユーザーの代わりに決められないワークフロー上の判断なので該当する。
   */
  requiresUserInteraction(): boolean {
    return false;
  }

  /**
   * Produces a simplified input representation for the AI classifier.
   * Used by the auto-mode classifier to evaluate whether a tool action
   * should be allowed in auto permission mode.
   *
   * Override in subclasses to provide a focused representation.
   * Default: returns the raw input whole, so the reviewed action is the one
   * that runs; unserializable input becomes a placeholder.
   * Returning '' means the tool has no classifier-relevant input — but for
   * non-allowlisted tools this will cause the classifier to DENY (fail-closed).
   *
   * 日本語
   * AI 分類器（classifier）に渡す、簡略化した入力表現を生成する。
   * 自動権限モード（auto mode）の分類器が、そのツール操作を許可してよいか判定するのに使う。
   * サブクラスでオーバーライドして、判定に必要な部分だけを返すようにする。
   * 既定: 生の入力をそのまま返す（審査した操作＝実際に実行される操作、となるように）。
   * 直列化できない入力はプレースホルダーに置き換える。
   * '' を返すと「分類器が見るべき入力がない」意味になるが、許可リスト外のツールでは
   * 分類器が DENY する（fail-closed: 判断できないときは安全側で拒否）。
   * 【補足】呼び出し元は permissions/permission-modes/auto/classifier.ts。
   */
  toClassifierInput(input: TParams): unknown {
    try {
      JSON.stringify(input);
    } catch {
      return { _error: 'input not serializable' };
    }
    return input;
  }

  /**
   * Maximum result size in characters for per-tool truncation.
   * Override in subclasses to set tool-specific limits.
   * - Infinity = exempt from truncation (e.g., Read)
   * - 0 = use DEFAULT_MAX_RESULT_SIZE_CHARS (50,000)
   *
   * 日本語
   * ツールごとの結果切り詰め（truncation）に使う最大結果サイズ（文字数）。
   * サブクラスでオーバーライドしてツール固有の上限を設定する。
   * - Infinity = 切り詰め対象外（例: Read）
   * - 0 = DEFAULT_MAX_RESULT_SIZE_CHARS（50,000）を使う
   * 【補足】参照元は tool-executor/streaming/tool-call-runner.ts。巨大な結果で
   * コンテキストウィンドウを圧迫しないための制限。
   */
  get maxResultSizeChars(): number {
    return 0;
  }

  // 【補足】MCP のツールアノテーション（readOnlyHint 等）。組み込みツールは持たないので undefined。
  get toolAnnotations(): Record<string, unknown> | undefined {
    return undefined;
  }

  // 【補足】モデルへ送るツール定義。parametersJsonSchema に JSON Schema をそのまま載せる。
  getSchema(_modelId?: string): FunctionDeclaration {
    return {
      name: this.name,
      description: this.description,
      parametersJsonSchema: this.parameterSchema,
    };
  }

  get schema(): FunctionDeclaration {
    return this.getSchema();
  }

  /**
   * Validates the raw tool parameters.
   * Subclasses should override this to add custom validation logic
   * beyond the JSON schema check.
   *
   * 日本語
   * 生のツール引数を検証する。JSON Schema のチェック以外に独自検証を加えたい場合、
   * サブクラスでオーバーライドする。
   * @param params The raw parameters from the model.（モデルから来た生の引数）
   * @returns An error message string if invalid, null otherwise.（不正ならエラーメッセージ、正しければ null）
   */
  validateToolParams(
    _params: TParams,
    _context?: ToolUseContext,
  ): string | null {
    // Base implementation can be extended by subclasses.
    // 基底実装。サブクラスで拡張できる。
    return null;
  }

  /**
   * The core of the new pattern. It validates parameters and, if successful,
   * returns a `ToolInvocation` object that encapsulates the logic for the
   * specific, validated call.
   *
   * 日本語
   * 新方式の中核。引数を検証し、成功したら、その検証済み呼び出し固有のロジックを
   * カプセル化した `ToolInvocation` オブジェクトを返す。
   * @param params The raw, untrusted parameters from the model.（モデルから来た、信頼できない生の引数）
   * @returns A `ToolInvocation` instance.（`ToolInvocation` インスタンス）
   */
  abstract build(
    params: TParams,
    context?: ToolUseContext,
  ): ToolInvocation<TParams, TResult>;

  /**
   * A convenience method that builds and executes the tool in one step.
   * Throws an error if validation fails.
   *
   * 日本語
   * build と実行を 1 ステップで行う便利メソッド。検証に失敗すると例外を投げる。
   * 【補足】hooks や権限確認を通らない直接実行なので、主にテストや内部用途向け。
   * @param params The raw, untrusted parameters from the model.（モデルから来た、信頼できない生の引数）
   * @param signal AbortSignal for tool cancellation.（ツールキャンセル用の中断シグナル）
   * @param updateOutput Optional callback to stream output.（出力をストリーミングする任意のコールバック）
   * @returns The result of the tool execution.（ツール実行結果）
   */
  async buildAndExecute(
    params: TParams,
    signal: AbortSignal,
    updateOutput?: (output: ToolLiveOutput) => void,
    options?: ExecuteOptions,
  ): Promise<TResult> {
    const invocation = this.build(params);
    return invocation.execute(signal, updateOutput, options);
  }

  /**
   * Similar to `build` but never throws.
   *
   * 日本語
   * `build` と同様だが例外を投げない（失敗時は Error オブジェクトを戻り値で返す）。
   * @param params The raw, untrusted parameters from the model.（モデルから来た、信頼できない生の引数）
   * @returns A `ToolInvocation` instance.（`ToolInvocation` インスタンス、または Error）
   */
  private silentBuild(
    params: TParams,
  ): ToolInvocation<TParams, TResult> | Error {
    try {
      return this.build(params);
    } catch (e) {
      if (e instanceof Error) {
        return e;
      }
      return new Error(String(e));
    }
  }

  /**
   * A convenience method that builds and executes the tool in one step.
   * Never throws.
   *
   * 日本語
   * build と実行を 1 ステップで行う便利メソッド。例外は投げない。
   * 【補足】処理の流れ:
   * 1. silentBuild() で検証。失敗なら INVALID_TOOL_PARAMS のエラー結果（診断データ付き）を返す。
   * 2. execute() を実行。例外が出たら EXECUTION_FAILED のエラー結果に変換して返す。
   * どちらの場合も llmContent にエラー理由を入れるので、モデルは失敗を見て引数を直して再試行できる。
   * @param params The raw, untrusted parameters from the model.（モデルから来た、信頼できない生の引数）
   * @param abortSignal a signal to abort.（中断用シグナル）
   * @returns The result of the tool execution.（ツール実行結果）
   */
  async validateBuildAndExecute(
    params: TParams,
    abortSignal: AbortSignal,
  ): Promise<ToolResult> {
    const invocationOrError = this.silentBuild(params);
    if (invocationOrError instanceof Error) {
      const errorMessage = invocationOrError.message;
      return {
        llmContent: `Error: Invalid parameters provided. Reason: ${errorMessage}`,
        returnDisplay: errorMessage,
        error: {
          message: errorMessage,
          type: ToolErrorType.INVALID_TOOL_PARAMS,
        },
        data:
          getToolParameterDiagnosticData(invocationOrError) ??
          createUnknownBuildDiagnosticData(),
      };
    }

    try {
      return await invocationOrError.execute(abortSignal);
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return {
        llmContent: `Error: Tool call execution failed. Reason: ${errorMessage}`,
        returnDisplay: errorMessage,
        error: {
          message: errorMessage,
          type: ToolErrorType.EXECUTION_FAILED,
        },
      };
    }
  }
}

/**
 * New base class for declarative tools that separates validation from execution.
 * New tools should extend this class, which provides a `build` method that
 * validates parameters before deferring to a `createInvocation` method for
 * the final `ToolInvocation` object instantiation.
 *
 * 日本語
 * 検証と実行を分離した宣言的ツールの（新方式の）基底クラス。新しいツールはこのクラスを継承すること。
 * `build` メソッドが引数を検証し、その後で `createInvocation` に最終的な
 * `ToolInvocation` オブジェクトの生成を委ねる（テンプレートメソッドパターン）。
 * 【補足】サブクラスが実装するのは主に createInvocation() と、必要なら validateToolParamValues()
 * （スキーマでは表せない値の検証。例: 「パスは絶対パスであること」）。
 */
export abstract class BaseDeclarativeTool<
  TParams extends object,
  TResult extends ToolResult,
> extends DeclarativeTool<TParams, TResult> {
  // 【補足】検証に使う JSON Schema。既定はモデルに見せるスキーマと同じだが、サブクラスで差し替え可能。
  protected get parameterValidationSchema(): unknown {
    return this.schema.parametersJsonSchema;
  }

  // 【補足】'coerce' は「"5" → 5 のような軽微な型ずれを補正してから検証する」モード
  // （モデルは数値を文字列で返すことがあるため）。詳細は utils/schemaValidator.ts。
  protected get schemaValidationMode(): SchemaValidationMode {
    return 'coerce';
  }

  // 【補足】build() の流れ:
  // 1. 補正前の引数の「形」（各値の型）を記録する（診断用）。
  // 2. validateToolParams() でスキーマ検証＋独自検証。
  // 3. エラーなら、スキーマ違反の詳細（どのプロパティがどう違うか）か独自検証の診断データを付けて
  //    ToolParameterValidationError を投げる。この診断データはテレメトリ等で使われる。
  // 4. 問題なければ createInvocation() で呼び出しオブジェクトを作る。
  build(params: TParams, context?: ToolUseContext): ToolInvocation<TParams, TResult> {
    const originalShapes = captureParameterShapes(params);
    const validationError = this.validateToolParams(params, context);
    if (validationError) {
      const schema = this.parameterValidationSchema;
      const schemaFailure = SchemaValidator.validateWithDetails(
        schema,
        params,
        this.schemaValidationMode,
      );
      const data = schemaFailure?.errors[0]
        ? createSchemaDiagnosticData(
            schemaFailure.errors[0],
            schema,
            originalShapes,
          )
        : this.createCustomParameterValidationDiagnostic(
            params,
            validationError,
          );
      throw new ToolParameterValidationError(
        `${this.displayName} tool parameter validation failed: ${validationError}`,
        data,
      );
    }
    return this.createInvocation(params, this.name, this.displayName);
  }

  // 【補足】スキーマ違反ではなく独自検証（validateToolParamValues）で失敗したときの診断データ。
  // 既定は「原因不明の独自検証」として記録する。サブクラスで詳しい分類を返せる。
  protected createCustomParameterValidationDiagnostic(
    _params: TParams,
    _validationError: string,
  ) {
    return createToolParameterDiagnosticData('custom_semantic', {
      validation_source: 'custom',
      constraint_category: 'unknown_custom_validation',
      quality: 'fallback',
      validation_phase: 'build',
    });
  }

  // 【補足】引数検証の本体。
  // 1. オブジェクト/配列であるべき引数が JSON 文字列で来ていたらパースして補正する
  //    （coerceContainerArgsToSchema。モデルがネストした引数を文字列化して返す誤りへの対策）。
  //    補正結果は Object.assign で params 自体に書き戻す（呼び出し側も補正後の値を使う）。
  // 2. JSON Schema で検証し、エラーがあればその文字列を返す。
  // 3. 通過したら、サブクラス固有の値検証 validateToolParamValues() を行う。
  override validateToolParams(params: TParams, context?: ToolUseContext): string | null {
    const schema = this.parameterValidationSchema;
    const schemaProps = getSchemaProperties(schema);
    const coercedParams = coerceContainerArgsToSchema(
      params as Record<string, unknown>,
      schemaProps,
    );
    if (coercedParams && coercedParams !== params) {
      Object.assign(params, coercedParams);
    }

    const errors = SchemaValidator.validate(
      schema,
      params,
      this.schemaValidationMode,
    );

    if (errors) {
      return errors;
    }
    return this.validateToolParamValues(params, context);
  }

  protected validateToolParamValues(_params: TParams, _context?: ToolUseContext): string | null {
    // Base implementation can be extended by subclasses.
    // 基底実装。サブクラスで拡張できる。
    return null;
  }

  // 【補足】検証済み引数から、そのツール専用の Invocation クラスを生成する（サブクラス必須実装）。
  protected abstract createInvocation(
    params: TParams,
    _toolName?: string,
    _toolDisplayName?: string,
  ): ToolInvocation<TParams, TResult>;
}

// 【補足】JSON Schema から `properties`（引数ごとの定義）を安全に取り出す。
// 形が不正なら undefined を返す。
export function getSchemaProperties(
  schema: unknown,
): Record<string, unknown> | undefined {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return undefined;
  }
  const properties = (schema as Record<string, unknown>)['properties'];
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
    return undefined;
  }
  return properties as Record<string, unknown>;
}

/**
 * A type alias for a declarative tool where the specific parameter and result types are not known.
 *
 * 日本語
 * 引数型・結果型を特定しない宣言的ツールの型エイリアス（ツールレジストリ等で全ツールを扱うときに使う）。
 */
export type AnyDeclarativeTool = DeclarativeTool<object, ToolResult>;

/**
 * Type guard to check if an object is a Tool.
 *
 * 日本語
 * オブジェクトがツールかどうかを判定する型ガード。
 * 【補足】instanceof ではなく「name と build 関数を持つか」で判定する（ダックタイピング）。
 * 別バンドル由来のクラスでも判定できるようにするため。
 * @param obj The object to check.（判定対象）
 * @returns True if the object is a Tool, false otherwise.（ツールなら true）
 */
export function isTool(obj: unknown): obj is AnyDeclarativeTool {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    'name' in obj &&
    'build' in obj &&
    typeof (obj as AnyDeclarativeTool).build === 'function'
  );
}

/**
 * Supplementary message produced by a tool, appended to conversation
 * history independently of the tool_result.
 *
 * - Always user role (tool results live in the user turn).
 * - Content can be text or media that is intentionally outside tool_result.
 *
 * Tool-produced images belong in `llmContent` so they remain attached to the
 * matching tool_result. Use this field only for genuinely separate context.
 *
 * 日本語
 * ツールが生成する補助メッセージ。tool_result とは独立して会話履歴に追加される。
 * - 常に user ロール（ツール結果は user ターンに属するため）。
 * - 内容はテキストまたはメディアで、意図的に tool_result の外に置くもの。
 * ツールが生成した画像は、対応する tool_result に紐づくよう `llmContent` に入れること。
 * このフィールドは本当に別立てのコンテキストにだけ使う。
 */
export interface NewToolMessage {
  /** Must be 'user' — tool supplementary messages are part of the user turn. （必ず 'user'。ツールの補助メッセージは user ターンの一部） */
  readonly role: 'user';
  /** Content for this message. String is shorthand for a single text part. （メッセージ内容。文字列は単一テキストパートの省略形） */
  readonly content: PartListUnion;
  /** When true, the message is visible to the model but hidden in the UI. （true ならモデルには見えるが UI には表示しない） */
  readonly isMeta?: boolean;
}

// 【補足】ファイル書き込み成功時の詳細事実（ホスト内部専用）。ToolResult.fileWrite に入り、
// 元の内容・提案された内容・実際に書いた内容を後続処理（チェックポイントや hooks 等）に渡す。
export interface FileWriteFacts {
  filePath: string;
  workspacePath: string;
  originalContent: string;
  proposedContent: string;
  writtenContent: string;
}

// 【補足】ツール実行結果。全ツールの execute() がこれ（またはその拡張）を返す。
// 最重要なのは 2 つ: llmContent（モデルへ tool_result として返す内容）と
// returnDisplay（ユーザーの画面に出す内容）。同じ結果でも「モデル向け」と「人間向け」を分けて持つ。
// 「Host-only」と書かれたフィールドは CLI 内部専用で、モデルや transcript には送られない。
export interface ToolResult {
  /**
   * Content meant to be included in LLM history.
   * This should represent the factual outcome of the tool execution.
   *
   * 日本語
   * LLM の会話履歴に入れる内容。ツール実行の事実としての結果を表すべきもの。
   */
  llmContent: PartListUnion;

  /**
   * Markdown string for user display.
   * This provides a user-friendly summary or visualization of the result.
   * NOTE: This might also be considered UI-specific and could potentially be
   * removed or modified in a further refactor if the server becomes purely API-driven.
   * For now, we keep it as the core logic in ReadFileTool currently produces it.
   *
   * 日本語
   * ユーザー表示用の Markdown 文字列（または構造化表示データ）。
   * 結果をユーザーに分かりやすく要約・可視化したもの。
   * 注意: これは UI 固有とも言え、サーバーが純粋に API 駆動になれば将来のリファクタリングで
   * 削除・変更される可能性がある。現状は ReadFileTool のコアロジックが生成しているため残している。
   */
  returnDisplay: ToolResultDisplay;

  /**
   * If this property is present, the tool call is considered a failure.
   *
   * 日本語
   * このプロパティがあれば、そのツール呼び出しは失敗とみなされる。
   */
  error?: {
    message: string; // raw error message （生のエラーメッセージ）
    type?: ToolErrorType; // An optional machine-readable error type (e.g., 'FILE_NOT_FOUND'). （任意の機械可読なエラー種別）
  };

  /**
   * Semantic-error flag: tool executed cleanly but the handler signaled
   * a failure outcome (e.g., MCP CallToolResult.isError = true, or a shell
   * command exiting non-zero). Unlike `error`, this does NOT discard the
   * result — the handler-provided `llmContent` is preserved verbatim and
   * reaches the model, only with `is_error: true` set on the resulting
   * tool_result block so the model can see the failure semantics. It does
   * however participate in the failure lifecycle: `PostToolUseFailure` fires
   * and execution records `failed` (see `coreToolHookTriggers.ts`).
   *
   * 日本語
   * 意味的なエラーフラグ: ツール自体は正常に動いたが、処理側が失敗という結果を示した場合
   * （例: MCP の CallToolResult.isError = true、シェルコマンドが非ゼロで終了）。
   * `error` と違い結果は破棄されない。処理側が返した `llmContent` はそのままモデルに届き、
   * 生成される tool_result ブロックに `is_error: true` が付くだけなので、モデルは失敗だと理解できる。
   * ただし失敗のライフサイクルには参加する: `PostToolUseFailure` hook が発火し、
   * 実行記録は `failed` になる（`coreToolHookTriggers.ts` 参照）。
   */
  isError?: boolean;

  /**
   * When true, the agent loop records this tool result and then ends the
   * current turn without requesting another model response.
   *
   * 日本語
   * true の場合、エージェントループはこのツール結果を記録したうえで、
   * 次のモデル応答を要求せずに現在のターンを終える。
   */
  endsTurn?: boolean;

  /**
   * Optional data payload for passing structured information back to the caller.
   *
   * 日本語
   * 呼び出し側へ構造化情報を返すための任意のデータ（例: BackgroundExecutionData や診断データ）。
   */
  data?: Record<string, unknown>;

  /**
   * Structured tool output used to render the user-visible result.
   *
   * This is persisted in transcripts and rendered again on resume. It must be
   * semantic tool output, not a pre-rendered display string.
   *
   * 日本語
   * ユーザーに見せる結果を描画するための構造化されたツール出力。
   * transcript（会話記録）に保存され、セッション再開（resume）時に再描画される。
   * そのため描画済みの表示文字列ではなく、意味を持つツール出力データでなければならない。
   */
  toolUseResult?: unknown;

  /** Host-only MCP result metadata persisted separately from semantic output. （ホスト専用。意味的な出力とは別に保存する MCP 結果のメタデータ） */
  mcpMeta?: McpResultMeta;
  /** Complete MCP result for CodeMode; never persisted and invalidated by output hooks. （CodeMode 用の完全な MCP 結果。保存されず、出力を書き換える hook があると無効になる） */
  mcpResult?: McpCallResult;
  /**
   * Host-only target snapshot from a delegated MCP call. The outer execution
   * layer consumes and removes it before Post hooks and downstream output;
   * it is not semantic tool output or transcript data.
   *
   * 日本語
   * ホスト専用。委譲された MCP 呼び出しの呼び出し先スナップショット。外側の実行レイヤーが
   * Post hooks や下流出力の前に取り出して削除する。意味的なツール出力でも transcript データでもない。
   */
  mcpHookContext?: McpToolContext;
  /** Host-only complete facts for a successful file write. （ホスト専用。成功したファイル書き込みの完全な事実情報） */
  fileWrite?: FileWriteFacts;
  /** Host-only actual Read path when a hook replaced its output. （ホスト専用。hook が Read の出力を置き換えたときの実際のパス） */
  readOutputReplacement?: string;
  /** Host-only: this successful poll should not count toward repeated-call detection. （ホスト専用。この成功したポーリングは「同じ呼び出しの繰り返し」検出の回数に数えない） */
  repeatNeutral?: boolean;
  /** Host-only hook effects already appended to llmContent, kept for programmatic consumers. （ホスト専用。llmContent に追記済みの hook の効果。プログラム的な利用者向けに保持） */
  hookNotices?: string[];

  /**
   * Optional modifier applied to the ToolUseContext after this tool completes.
   *
   * The streaming executor applies it immediately only for a
   * concurrency-unsafe tool, behind that tool's exclusive barrier. It is also
   * carried by the result message for loop-level propagation after the batch.
   *
   * Use this for tools that need to influence subsequent executions
   * (e.g., caching file state, recording permission decisions).
   *
   * 日本語
   * このツールの完了後に ToolUseContext に適用する任意の変換関数。
   * ストリーミング実行器は、並行実行不可（concurrency-unsafe）なツールに限り、そのツールの
   * 排他バリアの内側で即座に適用する。また結果メッセージにも載せられ、バッチ完了後に
   * ループレベルで伝播される。
   * 後続の実行に影響を与える必要のあるツールで使う（例: ファイル状態のキャッシュ、権限判定の記録）。
   * 【補足】並列実行中のツールが同時にコンテキストを書き換えると競合するため、即時適用は排他実行のツールに限定している。
   * 使用例: skills/inlineSkillActivation.ts（skill が指定するモデル等の上書き）。
   */
  contextModifier?: (ctx: ToolUseContext) => ToolUseContext;

  /**
   * Additional messages to append to conversation history AFTER the
   * main tool_result message.
   *
   * Unlike llmContent (which becomes the tool_result), these produce
   * independent messages. Tool-produced images must be returned through
   * llmContent rather than this field.
   *
   * 日本語
   * メインの tool_result メッセージの「後」に会話履歴へ追加するメッセージ。
   * llmContent（tool_result になる）と違い、独立したメッセージになる。
   * ツールが生成した画像はこのフィールドではなく llmContent で返すこと。
   */
  newMessages?: NewToolMessage[];
}

/**
 * Detects cycles in a JSON schemas due to `$ref`s.
 *
 * 日本語
 * JSON Schema 内の `$ref` による循環参照を検出する。
 * 【補足】MCP サーバー等から受け取ったスキーマに循環があると、スキーマを展開・変換する処理が
 * 無限再帰に陥るため、事前に検出する。アルゴリズムは深さ優先探索（DFS）:
 * - pathRefs: 現在たどっている経路上の $ref（ここに再登場したら循環）
 * - visitedRefs: 既に調べ終えた $ref（二度調べないための枝刈り）
 * 例: { "$ref": "#/definitions/A" } で A の中に再び "#/definitions/A" があれば循環。
 * @param schema The root of the JSON schema.（JSON Schema のルート）
 * @returns `true` if a cycle is detected, `false` otherwise.（循環があれば true）
 */
export function hasCycleInSchema(schema: object): boolean {
  // 【補足】"#/a/b" 形式のローカル参照だけを解決する（外部 URL の $ref は対象外で null）。
  function resolveRef(ref: string): object | null {
    if (!ref.startsWith('#/')) {
      return null;
    }
    const path = ref.substring(2).split('/');
    let current: unknown = schema;
    for (const segment of path) {
      if (
        typeof current !== 'object' ||
        current === null ||
        !Object.prototype.hasOwnProperty.call(current, segment)
      ) {
        return null;
      }

      current = (current as Record<string, unknown>)[segment];
    }

    return current as object;
  }

  function traverse(
    node: unknown,
    visitedRefs: Set<string>,
    pathRefs: Set<string>,
  ): boolean {
    if (typeof node !== 'object' || node === null) {
      return false;
    }

    if (Array.isArray(node)) {
      for (const item of node) {
        if (traverse(item, visitedRefs, pathRefs)) {
          return true;
        }
      }
      return false;
    }

    if ('$ref' in node && typeof node.$ref === 'string') {
      const ref = node.$ref;
      if (ref === '#' || ref === '#/' || pathRefs.has(ref)) {
        // A ref to just '#/' is always a cycle.
        // ルート（'#/'）そのものへの参照は常に循環になる。
        return true; // Cycle detected! （循環を検出）
      }
      if (visitedRefs.has(ref)) {
        return false; // Bail early, we have checked this ref before. （この ref は調査済みなので早期に抜ける）
      }

      const resolvedNode = resolveRef(ref);
      if (resolvedNode) {
        // Add it to both visited and the current path
        // 調査済み集合と現在の経路の両方に追加する
        visitedRefs.add(ref);
        pathRefs.add(ref);
        const hasCycle = traverse(resolvedNode, visitedRefs, pathRefs);
        pathRefs.delete(ref); // Backtrack, leaving it in visited （バックトラック。visited には残す）
        return hasCycle;
      }
    }

    // Crawl all the properties of node
    // ノードの全プロパティを再帰的にたどる
    for (const key in node) {
      if (Object.prototype.hasOwnProperty.call(node, key)) {
        if (
          traverse(
            (node as Record<string, unknown>)[key],
            visitedRefs,
            pathRefs,
          )
        ) {
          return true;
        }
      }
    }

    return false;
  }

  return traverse(schema, new Set<string>(), new Set<string>());
}

export interface TodoList {
  todos: Todo[];
}

// 【補足】シェル系ツールが実行中に UI へ流すライブ出力。isShellLiveOutput: true は
// ユニオン型（ToolLiveOutput）の中でこの型を見分けるための「判別用の印」。
export interface ShellLiveOutput {
  isShellLiveOutput: true;
  output: string;
  totalLines?: number;
  totalBytes: number;
}

export function isShellLiveOutput(obj: unknown): obj is ShellLiveOutput {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    'isShellLiveOutput' in obj &&
    obj.isShellLiveOutput === true
  );
}

/** One tool call a CodeMode script made, for in-session display only. （CodeMode スクリプトが行った 1 回のツール呼び出し。セッション中の表示専用） */
export interface CodeModeChildDisplay {
  /** Native host result shared by live notifications and incremental call records. （ライブ通知と逐次の呼び出し記録で共有する、ホスト側の生の結果） */
  // 【補足】`import('...').Type` は型の位置で使うインライン import（実行時の import は発生しない）。
  hostResult?: import('../protocol/schemas/sdk-message.js').SDKCodeModeHostResult;
  callId: string;
  /** Registered tool name, e.g. `Read`. （登録済みツール名。例: `Read`） */
  name: string;
  args: Record<string, unknown>;
  /** True when transcript arguments are only a bounded preview. （transcript 上の引数が上限付きのプレビューにすぎない場合 true） */
  argsTruncated?: boolean;
  status: CoreToolCallStatus;
  /** The child's own `returnDisplay` once it settles. （子呼び出しが確定した後の、その子自身の `returnDisplay`） */
  resultDisplay?: ToolResultDisplay;
  error?: string;
  notice?: string;
}

/**
 * CodeMode progress and result as the TUI renders it. Never persisted: a
 * resumed session falls back to the summaries in `toolUseResult.calls`.
 *
 * 日本語
 * TUI が描画する CodeMode の進捗と結果。保存はされない。再開（resume）したセッションでは
 * `toolUseResult.calls` 内の要約にフォールバックする。
 */
export interface CodeModeDisplay {
  isCodeModeDisplay: true;
  /** Script state, independent of whether the exec/wait tool response has returned. （スクリプトの状態。exec/wait ツールの応答が返ったかどうかとは独立） */
  status?: ScriptStatus | 'running';
  /** Calls not already shown in their current state by an earlier poll of the same cell. （同じセルの以前のポーリングで、現在の状態のまま既に表示済みのものを除いた呼び出し） */
  children: CodeModeChildDisplay[];
  /** Every call the script has made, when `children` omits some. （`children` が一部を省いている場合の、スクリプトが行った呼び出しの総数） */
  totalCalls?: number;
  /** Successful discovery without child calls. The preview fits the script output budget. （子呼び出しを伴わないツール検索の成功結果。プレビューはスクリプト出力の予算内に収まる） */
  toolSearch?: {
    count: number;
    matches: CompactToolMatch[];
    /** The script's whole output is a search result, so the candidates replace it in the view. （スクリプトの出力全体が検索結果なので、表示では候補一覧が出力を置き換える） */
    coversOutput?: boolean;
  };
  /** Script error and printed output, separate from the header's status and count. （スクリプトのエラーと出力。ヘッダーの状態・件数とは別に表示） */
  summary?: string;
}

export function isCodeModeDisplay(obj: unknown): obj is CodeModeDisplay {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    'isCodeModeDisplay' in obj &&
    obj.isCodeModeDisplay === true
  );
}

/** The text under a CodeMode header; search candidates that cover the output replace it. （CodeMode ヘッダー下に出すテキスト。出力全体を占める検索候補がある場合は出力を省く） */
// 【補足】エラー・ストア障害・出力・切り詰め表示を存在するものだけ改行で連結する
// （filter(Boolean) で undefined や空文字を除去）。
export function codeModeSummary(parts: {
  error?: string;
  storeError?: string;
  output?: string;
  truncated?: boolean;
  toolSearch?: CodeModeDisplay['toolSearch'];
}): string {
  return [
    parts.error,
    parts.storeError ? `Store unavailable: ${parts.storeError}` : undefined,
    parts.toolSearch?.coversOutput ? undefined : parts.output,
    parts.truncated ? '[Output truncated]' : undefined,
  ]
    .filter(Boolean)
    .join('\n');
}

/** Pending summaries occur in running cells; stopped, unsettled calls are cancelled. （pending の要約は実行中のセルで出現する。停止して未確定のままの呼び出しは cancelled 扱い） */
// 【補足】保存された要約の状態文字列（pending/completed/error）を UI の CoreToolCallStatus に変換する。
// 未知の値や undefined は Cancelled になる。
export function codeModeChildStatus(
  status: string | undefined,
): CoreToolCallStatus {
  return (
    (status && CODE_MODE_CHILD_STATUSES[status]) || CoreToolCallStatus.Cancelled
  );
}

const CODE_MODE_CHILD_STATUSES: Record<string, CoreToolCallStatus> = {
  pending: CoreToolCallStatus.Executing,
  completed: CoreToolCallStatus.Success,
  error: CoreToolCallStatus.Error,
};

export function isCodeModeDisplayStatus(
  status: string | undefined,
): status is NonNullable<CodeModeDisplay['status']> {
  return status === 'running' || SCRIPT_STATUSES.includes(status as ScriptStatus);
}

// 【補足】ツール実行中に updateOutput コールバックで UI に送れる途中経過の型（ユニオン型）。
// 受け手は isShellLiveOutput() などの型ガードで種類を判別して描画を切り替える。
export type ToolLiveOutput =
  | string
  | SubagentProgress
  | ShellLiveOutput
  | CodeModeDisplay;

export interface StructuredToolResult {
  summary: string;
}

export function isStructuredToolResult(
  obj: unknown,
): obj is StructuredToolResult {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    'summary' in obj &&
    typeof obj.summary === 'string'
  );
}

export const hasSummary = (res: unknown): res is { summary: string } =>
  isStructuredToolResult(res);

// 【補足】ツールがキャンセル／拒否されたときの表示用結果。kind: 'tool-status' で他の結果型と区別する。
export type ToolStatusResultStatus = 'cancelled' | 'denied';

export interface ToolStatusResult extends StructuredToolResult {
  kind: 'tool-status';
  status: ToolStatusResultStatus;
}

export function buildToolStatusResult(
  status: ToolStatusResultStatus,
  summary: string,
): ToolStatusResult {
  return {
    kind: 'tool-status',
    status,
    summary,
  };
}

export const isToolStatusResult = (res: unknown): res is ToolStatusResult => {
  if (!isStructuredToolResult(res) || !('kind' in res) || !('status' in res)) {
    return false;
  }
  const { kind, status } = res as { kind: unknown; status: unknown };
  return (
    kind === 'tool-status' && (status === 'cancelled' || status === 'denied')
  );
};

// 【補足】ここから下は各ツールの toolUseResult / returnDisplay に入る「表示用の構造化結果」の型と、
// それを判別する型ガード群。UI（packages/cli 側）は unknown な結果をこれらの型ガードで判別して
// ツールごとの表示コンポーネントを選ぶ。transcript から復元された古い形式も受け付ける必要がある。
export interface GrepResult {
  /** True when pagination or persisted-result bounding omitted data. （ページングや保存時のサイズ制限でデータが省略された場合 true） */
  truncated?: boolean;
  mode?: 'content' | 'files_with_matches' | 'count';
  numFiles: number;
  filenames: string[];
  content?: string;
  numLines?: number;
  numMatches?: number;
  totalFiles?: number;
  totalLines?: number;
  appliedLimit?: number;
  appliedOffset?: number;
  /** @deprecated Present only in transcripts written before Grep matched the cc output protocol. （非推奨。Grep が cc の出力プロトコルに合わせる前に書かれた transcript にだけ存在する） */
  matches?: GrepMatch[];
  /** @deprecated Present only in transcripts written before Grep matched the cc output protocol. （非推奨。同上、旧形式の transcript にだけ存在する） */
  summary?: string;
}

function isGrepMode(value: unknown): value is NonNullable<GrepResult['mode']> {
  return (
    value === 'content' || value === 'files_with_matches' || value === 'count'
  );
}

interface CurrentGrepResultShape {
  mode?: unknown;
  filenames?: unknown;
  numFiles?: unknown;
}

function hasCurrentGrepResultShape(res: unknown): boolean {
  if (typeof res !== 'object' || res === null) {
    return false;
  }

  const { mode, filenames, numFiles } = res as CurrentGrepResultShape;
  return (
    isGrepMode(mode) && Array.isArray(filenames) && typeof numFiles === 'number'
  );
}

// 【補足】現行形式（mode/filenames/numFiles を持つ）か、旧形式（summary と matches 配列を持つ）の
// どちらかなら GrepResult とみなす。古い transcript を再開しても表示できるようにするため。
export const isGrepResult = (res: unknown): res is GrepResult => {
  if (typeof res !== 'object' || res === null) {
    return false;
  }

  const record = res as Record<string, unknown>;
  const isLegacyShape =
    isStructuredToolResult(res) && Array.isArray(record['matches']);

  return hasCurrentGrepResultShape(res) || isLegacyShape;
};

export interface GlobResult {
  durationMs: number;
  numFiles: number;
  filenames: string[];
  truncated: boolean;
  /** Total matching files before truncation. Absent on results persisted by older CLI versions. （切り詰め前の一致ファイル総数。古い CLI が保存した結果には無い） */
  totalMatches?: number;
  /** False when the search returned only a partial result set. （検索が結果の一部しか返さなかった場合 false） */
  countIsComplete?: boolean;
}

export const isGlobResult = (res: unknown): res is GlobResult =>
  typeof res === 'object' &&
  res !== null &&
  'durationMs' in res &&
  typeof res.durationMs === 'number' &&
  'numFiles' in res &&
  typeof res.numFiles === 'number' &&
  'filenames' in res &&
  Array.isArray(res.filenames) &&
  'truncated' in res &&
  typeof res.truncated === 'boolean';

// ---------------------------------------------------------------------------
// Cron tool result types
// Cron ツール（定期実行タスクの作成・削除・一覧）の結果型。
// cronResultType で 3 種類を判別する（判別可能なユニオン型 / discriminated union）。
// ---------------------------------------------------------------------------

export interface CronCreateResultDisplay {
  cronResultType: 'create';
  id: string;
  cron: string;
  humanSchedule: string;
  prompt: string;
  recurring: boolean;
  durable: boolean;
}

export interface CronDeleteResultDisplay {
  cronResultType: 'delete';
  id: string;
}

export interface CronListResultDisplay {
  cronResultType: 'list';
  jobs: Array<{
    id: string;
    cron: string;
    humanSchedule: string;
    prompt: string;
    recurring: boolean;
    durable: boolean;
  }>;
}

export type CronResult =
  | CronCreateResultDisplay
  | CronDeleteResultDisplay
  | CronListResultDisplay;

export const isCronResult = (res: unknown): res is CronResult =>
  typeof res === 'object' &&
  res !== null &&
  'cronResultType' in res &&
  ((res as Record<string, unknown>)['cronResultType'] === 'create' ||
    (res as Record<string, unknown>)['cronResultType'] === 'delete' ||
    (res as Record<string, unknown>)['cronResultType'] === 'list');

export interface TodoWriteResult {
  oldTodos: Todo[];
  newTodos: Todo[];
  verificationNudgeNeeded?: boolean;
}

export const isTodoWriteResult = (res: unknown): res is TodoWriteResult =>
  typeof res === 'object' &&
  res !== null &&
  'oldTodos' in res &&
  Array.isArray(res.oldTodos) &&
  'newTodos' in res &&
  Array.isArray(res.newTodos);

// 【補足】Read ツールの結果。type（text / image / notebook / pdf / parts / file_unchanged）で
// 中身の形が変わる判別可能なユニオン型。file_unchanged は「前回読んでから変更なし」を表す。
export type FileReadResult =
  | {
      type: 'text';
      file: {
        filePath: string;
        content: string;
        numLines: number;
        startLine: number;
        totalLines: number;
      };
    }
  | {
      type: 'image';
      file: {
        base64?: string;
        url?: string;
        type: string;
        originalSize: number;
        dimensions?: {
          originalWidth?: number;
          originalHeight?: number;
          displayWidth?: number;
          displayHeight?: number;
        };
      };
    }
  | {
      type: 'notebook';
      file: {
        filePath: string;
        cells: unknown[];
      };
    }
  | {
      type: 'pdf';
      file: {
        filePath: string;
        base64: string;
        originalSize: number;
      };
    }
  | {
      type: 'parts';
      file: {
        filePath: string;
        originalSize: number;
        count: number;
        outputDir: string;
      };
    }
  | {
      type: 'file_unchanged';
      file: {
        filePath: string;
      };
    };

export const isFileReadResult = (res: unknown): res is FileReadResult =>
  typeof res === 'object' &&
  res !== null &&
  'type' in res &&
  typeof res.type === 'string' &&
  'file' in res &&
  typeof res.file === 'object' &&
  res.file !== null;

export interface ImageGenResult {
  filePath: string;
  requestId: string;
}

export const isImageGenResult = (res: unknown): res is ImageGenResult =>
  typeof res === 'object' &&
  res !== null &&
  'filePath' in res &&
  typeof res.filePath === 'string' &&
  'requestId' in res &&
  typeof res.requestId === 'string';

export type VideoGenTaskStatus =
  | 'queued'
  | 'in_progress'
  | 'completed'
  | 'failed';

export interface VideoGenError {
  code: string;
  message: string;
}

export interface VideoGenResult {
  taskId: string;
  status: VideoGenTaskStatus;
  requestId: string;
  model?: string;
  prompt?: string;
  filePath?: string;
  videoUrl?: string;
  seconds?: number;
  /** Wire size value, when set on submit. （送信時に指定された場合の、API 送信形式のサイズ値） */
  size?: string;
  error?: VideoGenError;
}

export const isVideoGenResult = (res: unknown): res is VideoGenResult =>
  typeof res === 'object' &&
  res !== null &&
  'taskId' in res &&
  typeof (res as VideoGenResult).taskId === 'string' &&
  'status' in res &&
  typeof (res as VideoGenResult).status === 'string' &&
  'requestId' in res &&
  typeof (res as VideoGenResult).requestId === 'string';

export interface WebFetchResult {
  bytes: number;
  code: number;
  codeText: string;
  result: string;
  durationMs: number;
  url: string;
}

export const isWebFetchResult = (res: unknown): res is WebFetchResult =>
  typeof res === 'object' &&
  res !== null &&
  'bytes' in res &&
  typeof res.bytes === 'number' &&
  'code' in res &&
  typeof res.code === 'number' &&
  'codeText' in res &&
  typeof res.codeText === 'string' &&
  'result' in res &&
  typeof res.result === 'string' &&
  'durationMs' in res &&
  typeof res.durationMs === 'number' &&
  'url' in res &&
  typeof res.url === 'string';

export interface WebSearchResult {
  query: string;
  results: unknown[];
  durationSeconds: number;
}

export const isWebSearchResult = (res: unknown): res is WebSearchResult =>
  typeof res === 'object' &&
  res !== null &&
  'query' in res &&
  typeof res.query === 'string' &&
  'results' in res &&
  Array.isArray(res.results) &&
  'durationSeconds' in res &&
  typeof res.durationSeconds === 'number';

export interface ImageSearchResult {
  query: string;
  results: unknown[];
  durationSeconds: number;
  requestId: string;
}

export const isImageSearchResult = (
  res: unknown,
): res is ImageSearchResult =>
  typeof res === 'object' &&
  res !== null &&
  'query' in res &&
  typeof res.query === 'string' &&
  'results' in res &&
  Array.isArray(res.results) &&
  'durationSeconds' in res &&
  typeof res.durationSeconds === 'number' &&
  'requestId' in res &&
  typeof res.requestId === 'string';

export type SkillResult =
  | {
      success: boolean;
      commandName: string;
      allowedTools?: string[];
      model?: string;
      status?: 'inline';
    }
  | {
      success: boolean;
      commandName: string;
      status: 'forked';
      agentId?: string;
      result: string;
    };

export const isSkillResult = (res: unknown): res is SkillResult =>
  typeof res === 'object' &&
  res !== null &&
  'success' in res &&
  typeof res.success === 'boolean' &&
  'commandName' in res &&
  typeof res.commandName === 'string';

export interface EnterPlanModeResult {
  message: string;
}

export const isEnterPlanModeResult = (
  res: unknown,
): res is EnterPlanModeResult =>
  typeof res === 'object' &&
  res !== null &&
  'message' in res &&
  typeof res.message === 'string';

export interface ExitPlanModeResult {
  plan: string | null;
  isAgent: boolean;
  status?: 'approved' | 'rejected';
  filePath?: string;
  feedback?: string;
  hasTaskTool?: boolean;
  planWasEdited?: boolean;
  awaitingLeaderApproval?: boolean;
  requestId?: string;
}

export const isExitPlanModeResult = (res: unknown): res is ExitPlanModeResult =>
  typeof res === 'object' &&
  res !== null &&
  'plan' in res &&
  (typeof res.plan === 'string' || res.plan === null) &&
  'isAgent' in res &&
  typeof res.isAgent === 'boolean' &&
  (!('status' in res) ||
    res.status === 'approved' ||
    res.status === 'rejected') &&
  (!('feedback' in res) || typeof res.feedback === 'string');

/** Generic structured result with an expandable payload section. （展開可能なペイロード部分を持つ汎用の構造化結果） */
export interface PayloadResult extends StructuredToolResult {
  payload: string;
}

export const isPayloadResult = (res: unknown): res is PayloadResult => {
  if (!isStructuredToolResult(res) || !('payload' in res)) return false;
  const { payload } = res as { payload: unknown };
  return typeof payload === 'string';
};

// 【補足】ToolResult.returnDisplay に入りうる全ての型のユニオン。文字列（Markdown）か、
// 上で定義した各ツールの構造化結果のいずれか。
export type ToolResultDisplay =
  | string
  | CodeModeDisplay
  | AgentToolBackgroundLaunchResult
  | AgentToolTeammateSpawnedResult
  | FileDiff
  | TodoList
  | SubagentProgress
  | GrepResult
  | GlobResult
  | CronResult
  | TodoWriteResult
  | FileReadResult
  | FileWriteResult
  | FileEditResult
  | ImageGenResult
  | VideoGenResult
  | WebFetchResult
  | WebSearchResult
  | ImageSearchResult
  | SkillResult
  | EnterPlanModeResult
  | ExitPlanModeResult
  | PayloadResult;

export type TodoStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'cancelled'
  | 'blocked';

export interface Todo {
  description: string;
  status: TodoStatus;
}

export interface FileDiff {
  fileDiff: string;
  fileName: string;
  filePath: string;
  /**
   * True when the display was reconstructed from a compact persisted result.
   * In that form `fileDiff` is authoritative and the complete before/after
   * file bodies are intentionally unavailable.
   *
   * 日本語
   * 保存されたコンパクトな結果から表示を復元した場合 true。その形式では `fileDiff` が
   * 正であり、変更前後のファイル全文は意図的に保持していない。
   * 【補足】`?: true` は「存在するなら必ず true」というリテラル型。
   */
  contentOmitted?: true;
  originalContent: string | null;
  newContent: string;
  diffStat?: DiffStat;
  isNewFile?: boolean;
}

export const isFileDiff = (res: unknown): res is FileDiff =>
  typeof res === 'object' &&
  res !== null &&
  'fileDiff' in res &&
  'fileName' in res &&
  'filePath' in res;

// 【補足】unified diff の 1 ハンク（変更のかたまり）。oldStart/oldLines は変更前の開始行と行数、
// newStart/newLines は変更後、lines は '+', '-', ' ' で始まる各行。
export interface StructuredPatchHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

export interface FileWriteResult {
  type: 'create' | 'update';
  filePath: string;
  content: string;
  structuredPatch: StructuredPatchHunk[];
  originalFile: string | null;
}

export interface FileEditResult {
  filePath: string;
  oldString: string;
  newString: string;
  originalFile: string;
  structuredPatch: StructuredPatchHunk[];
  userModified: boolean;
  replaceAll: boolean;
}

export const isFileWriteResult = (res: unknown): res is FileWriteResult =>
  typeof res === 'object' &&
  res !== null &&
  'type' in res &&
  (res.type === 'create' || res.type === 'update') &&
  'filePath' in res &&
  typeof res.filePath === 'string' &&
  'content' in res &&
  typeof res.content === 'string' &&
  'structuredPatch' in res &&
  Array.isArray(res.structuredPatch) &&
  'originalFile' in res &&
  (typeof res.originalFile === 'string' || res.originalFile === null);

export const isFileEditResult = (res: unknown): res is FileEditResult =>
  typeof res === 'object' &&
  res !== null &&
  'filePath' in res &&
  typeof res.filePath === 'string' &&
  'oldString' in res &&
  typeof res.oldString === 'string' &&
  'newString' in res &&
  typeof res.newString === 'string' &&
  'originalFile' in res &&
  typeof res.originalFile === 'string' &&
  'structuredPatch' in res &&
  Array.isArray(res.structuredPatch);

// 【補足】差分の統計。model_* はモデルが提案した変更量、user_* はユーザーが確認時に
// エディタで手直しした変更量（テレメトリ用）。
export interface DiffStat {
  model_added_lines: number;
  model_removed_lines: number;
  model_added_chars: number;
  model_removed_chars: number;
  user_added_lines: number;
  user_removed_lines: number;
  user_added_chars: number;
  user_removed_chars: number;
}

// 【補足】ここから下は「確認ダイアログでユーザーが返す追加データ（ペイロード）」の型。
// 例: 編集確認で内容を手直しした結果、AskUserQuestion の回答、プラン承認の可否など。
export interface ToolEditConfirmationPayload {
  newContent: string;
}

export interface ToolAskUserConfirmationPayload {
  answers: { [questionText: string]: string };
  annotations?: { [questionText: string]: QuestionAnnotation };
}

export interface ToolExitPlanModeConfirmationPayload {
  /** Whether the user approved the plan （ユーザーがプランを承認したか） */
  approved: boolean;
  /** If rejected, the user's feedback （却下した場合のユーザーのフィードバック） */
  feedback?: string;
  /** True when the user edited the plan file in an external editor before approving （承認前にユーザーが外部エディタでプランファイルを編集した場合 true） */
  planWasEdited?: boolean;
  /**
   * When true, immediately activate the goal loop after exiting plan mode
   * (ExitPlanModeDialog "Yes, start goal execution" option).
   *
   * 日本語
   * true なら、プランモード終了直後にゴールループを起動する
   * （ExitPlanModeDialog の「Yes, start goal execution」選択肢）。
   */
  startGoal?: boolean;
}

export interface ToolCancelFeedbackPayload {
  /** User's feedback/suggestions for why the tool execution was rejected （ツール実行を拒否した理由についてのユーザーのフィードバック／提案） */
  cancelFeedback: string;
}

export interface ToolWorkflowConfirmationPayload {
  /** Edited workflow script content to run instead of the original source. （元のソースの代わりに実行する、編集済みのワークフロースクリプト） */
  script: string;
  /** Clear source selectors when an edited script should run inline. （編集済みスクリプトをインラインで実行する場合、ソース指定を消す） */
  // 【補足】型が `undefined` のプロパティは「値を持たせない」ことを型で強制する書き方。
  // 元の呼び出し引数とマージしたときに scriptPath/name を確実に消すため。
  scriptPath?: undefined;
  name?: undefined;
}

export type ToolConfirmationPayload =
  | ToolEditConfirmationPayload
  | ToolAskUserConfirmationPayload
  | ToolExitPlanModeConfirmationPayload
  | ToolCancelFeedbackPayload
  | ToolWorkflowConfirmationPayload;

/**
 * Extract the user's cancel feedback from a confirmation payload, if present.
 * Returns the feedback string or a default message.
 *
 * 日本語
 * 確認ペイロードにユーザーのキャンセル理由があれば取り出す。
 * あればその文字列を、無ければ既定メッセージ（'User cancelled.'）を返す。
 * 【補足】この文字列はモデルへの tool_result に入り、モデルが方針を変える手がかりになる。
 */
export function extractCancelFeedback(
  payload: ToolConfirmationPayload | undefined,
): string {
  if (payload && 'cancelFeedback' in payload) {
    return payload.cancelFeedback;
  }
  return 'User cancelled.';
}

// 【補足】確認ダイアログでのユーザーの選択結果。
// ProceedOnce＝今回だけ許可、ProceedSession＝このセッション中は常に許可、
// ProceedPersist＝常に許可して設定に保存、ModifyWithEditor＝エディタで修正、Cancel＝拒否。
export enum ToolConfirmationOutcome {
  ProceedOnce = 'proceed_once',
  ProceedSession = 'proceed_always',
  ProceedPersist = 'proceed_always_and_save',
  ModifyWithEditor = 'modify_with_editor',
  Cancel = 'cancel',
}

// 【補足】ツールの種別。権限判定（例: Edit 系は確認が必要）、読み取り専用判定、
// 並行実行可否、UI のアイコン表示などに使われる。
export enum Kind {
  Read = 'read',
  Edit = 'edit',
  Delete = 'delete',
  Move = 'move',
  Search = 'search',
  Execute = 'execute',
  Think = 'think',
  Agent = 'agent',
  Fetch = 'fetch',
  Communicate = 'communicate',
  Plan = 'plan',
  SwitchMode = 'switch_mode',
  Workflow = 'workflow',
  Other = 'other',
}

// Function kinds that have side effects
// 副作用を持つツール種別
export const MUTATOR_KINDS: Kind[] = [
  Kind.Edit,
  Kind.Delete,
  Kind.Move,
  Kind.Execute,
] as const;

// Function kinds that are safe to run in parallel
// 並列実行しても安全なツール種別（DeclarativeTool.isReadOnly の判定に使われる）
export const READ_ONLY_KINDS: Kind[] = [
  Kind.Read,
  Kind.Search,
  Kind.Fetch,
] as const;

export interface ToolLocation {
  // Absolute path to the file
  // ファイルの絶対パス
  path: string;
  // Which line (if known)
  // 対象の行番号（分かる場合）
  line?: number;
}
