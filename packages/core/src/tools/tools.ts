/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ToolOutputSize } from './tool-output-size.js';
import type { ApprovalMode } from '../config/approval-mode.js';
import type { SubscriptionQuotaDisplay } from '../utils/subscription-quota.js';
import type { ShellResultDisplay } from '../utils/shell-result.js';
import type { FunctionDeclaration, Part, PartListUnion } from '@google/genai';
import { ToolErrorType } from './tool-error.js';
import type { ShellExecutionConfig } from '../services/shellExecutionService.js';
import { SchemaValidator } from '../utils/schemaValidator.js';
import { type AgentStatsSummary } from '../agents/runtime/agent-statistics.js';
import type { AnsiOutput } from '../utils/terminalSerializer.js';
import type { PermissionDecision } from '../permissions/types.js';
import type { VisionBridgeNoticeDisplay } from '../services/visionBridge/vision-bridge-service.js';

// 【補足】このファイルの役割: すべてのツール（read_file, shell, web_fetch, MCP ツール等）の共通の
// 土台となる型と基底クラスを定義する、ツール機構の中核ファイル。
// - ToolBuilder / DeclarativeTool / BaseDeclarativeTool: ツールの「定義」（名前・説明・パラメータの
//   JSON Schema）を持ち、モデルから来た引数を検証して ToolInvocation を作る。
// - ToolInvocation / BaseToolInvocation: 検証済み引数を持つ「1 回分の呼び出し」。権限判定
//   （getDefaultPermission）、確認ダイアログ情報（getConfirmationDetails）、実行（execute）を担う。
// - ToolResult / ToolResultDisplay: 実行結果（LLM に返す llmContent と UI 表示用の returnDisplay）。
// - ToolCallConfirmationDetails 系: 確認ダイアログの種類（edit / exec / mcp / info / plan ...）ごとの情報。
// - Kind: ツールの分類（読み取り / 編集 / 実行 ...）で、権限や並列実行の判断に使う。
// 主な利用者: packages/core/src/tools/tool-registry.ts（登録・宣言の生成）、
// packages/core/src/core/coreToolScheduler.ts（検証 → 権限確認 → 実行のライフサイクル管理）、
// packages/cli の UI（確認ダイアログや結果表示）。
// 【補足】Java で例えると「Tool（ファクトリ兼メタデータ）→ Invocation（Command パターンの
// コマンドオブジェクト）」の二段構成。

/**
 * Represents a validated and ready-to-execute tool call.
 * An instance of this is created by a `ToolBuilder`.
 *
 * 日本語
 * 検証済みで実行準備の整ったツール呼び出しを表す。インスタンスは `ToolBuilder` が生成する。
 * 【補足】ジェネリクス `TParams extends object` は「object のサブタイプに限る」型パラメータ制約で、
 * Java の `<T extends Object>` に相当する。
 */
export interface ToolInvocation<
  TParams extends object,
  TResult extends ToolResult,
> {
  /**
   * The validated parameters for this specific invocation.
   * （この呼び出しに固有の、検証済みパラメータ。）
   */
  params: TParams;

  /** Historical names accepted only when evaluating persisted permissions. （保存済みの権限ルールを評価するときだけ受け付ける、過去のツール名（別名）。） */
  readonly permissionAliases?: readonly string[];

  /**
   * Producer-carried MCP identity (server name + tool name on that server),
   * set by MCP tool invocations. Permission matchers read the server
   * boundary from here instead of re-deriving it from a flattened
   * `mcp__<server>__<tool>` spelling, which cannot tell `foo` from `foo_`.
   *
   * 日本語
   * 生成側が持ち運ぶ MCP の識別情報（サーバー名 + そのサーバー上のツール名）で、MCP ツールの呼び出しが
   * 設定する。権限の照合処理は、平坦化された `mcp__<server>__<tool>` という表記から再導出するのではなく、
   * ここからサーバーの境界を読む。平坦化した表記では `foo` と `foo_` を区別できないため。
   */
  readonly mcpIdentity?: { serverName: string; serverToolName: string };

  /**
   * Gets a pre-execution description of the tool operation.
   *
   * @returns A markdown string describing what the tool will do.
   *
   * 日本語
   * 実行前に、ツールの操作内容の説明を取得する。
   * 戻り値: ツールが何をするかを説明する markdown 文字列。
   */
  getDescription(): string;

  /**
   * Determines what file system paths the tool will affect.
   * @returns A list of such paths.
   *
   * 日本語
   * ツールが影響を与えるファイルシステム上のパスを決定する。戻り値はそのパスの一覧。
   * 【補足】UI での対象ファイル表示や、IDE 連携・権限判定（パスに基づくルール）で使われる。
   */
  toolLocations(): ToolLocation[];

  /**
   * Returns the tool's intrinsic permission for this invocation, based solely
   * on its own parameters (without consulting PermissionManager).
   *
   * - `'allow'` — inherently safe (e.g., read-only commands, `cat`, `ls`).
   * - `'ask'`   — may have side effects, needs user or PM confirmation.
   * - `'deny'`  — security violation (e.g., command substitution in shell).
   *
   * The coreToolScheduler uses this as the *default* permission which may be
   * overridden by PermissionManager rules at L4.
   *
   * 日本語
   * この呼び出しについて、ツール固有の権限を返す。判断材料は自身のパラメータだけ
   * （PermissionManager は参照しない）。
   *
   * - `'allow'` — 本質的に安全（例: 読み取り専用コマンド、`cat`、`ls`）。
   * - `'ask'`   — 副作用がありうるので、ユーザーまたは PM（PermissionManager）の確認が必要。
   * - `'deny'`  — セキュリティ違反（例: シェルでのコマンド置換）。
   *
   * coreToolScheduler はこれを「デフォルト」の権限として使い、L4（権限判定の第 4 層）で
   * PermissionManager のルールにより上書きされることがある。
   */
  getDefaultPermission(signal?: AbortSignal): Promise<PermissionDecision>;

  /**
   * Whether this invocation must be approved through an explicit host/user
   * interaction. Permission rules and automatic approval modes cannot satisfy
   * this requirement.
   *
   * 日本語
   * この呼び出しが、ホスト/ユーザーとの明示的なやり取りを通じて承認されなければならないか。
   * 権限ルールや自動承認モードではこの要件を満たせない。
   * 【補足】メソッド名の後ろの `?`（`requiresUserInteraction?()`）は「実装してもしなくてもよい」
   * オプショナルメソッドを表す。呼び出し側は `inv.requiresUserInteraction?.()` のように存在確認して使う。
   */
  requiresUserInteraction?(): boolean;

  /**
   * Parameters that permission rules match against, when they differ from
   * `params`. Called after {@link getDefaultPermission} resolves, so an
   * invocation can derive values from work done there, such as the digest of
   * the file a name resolves to. A derived key must overwrite any value the
   * model supplied under it: a rule scoped by that key must never match a
   * value the model chose.
   *
   * 日本語
   * 権限ルールの照合に使うパラメータ（`params` と異なる場合）。{@link getDefaultPermission} の解決後に
   * 呼ばれるので、呼び出しはそこで行った処理の結果（例: 名前が解決されたファイルのダイジェスト）から値を
   * 導出できる。導出したキーは、モデルが同じキーで渡した値を必ず上書きしなければならない: そのキーで
   * 範囲を限定したルールが、モデルの選んだ値に一致することがあってはならない。
   */
  getPermissionMatchParams?(): Record<string, unknown>;

  /**
   * Whether a host-level allow decision may be confirmed without forwarding
   * an interaction payload. Tools that collect data through their approval
   * surface should return false so the host-provided payload is preserved.
   *
   * 日本語
   * ホストレベルの allow 判定を、やり取りのペイロード（interaction payload）を転送せずに確定してよいか。
   * 承認画面を通じてデータを収集するツール（例: ユーザーに質問するツール）は false を返し、ホストが
   * 提供するペイロードが保持されるようにすべきである。
   */
  canAutoApproveOnAllow?(): boolean;

  /**
   * Whether an allow decision must still be reviewed by AUTO mode.
   * This is independent of host interaction-payload forwarding.
   *
   * 日本語
   * allow 判定になった場合でも、AUTO モードでの審査（分類器によるレビュー）が必要かどうか。
   * ホストのペイロード転送とは独立した設定である。
   */
  requiresAutoReviewOnAllow?(): boolean;

  /**
   * Constructs confirmation details and optional automatic-approval hooks.
   * A host may call this after a real automatic decision even when no human
   * interaction is required.
   *
   * @param abortSignal Signal to cancel the operation.
   * @returns The confirmation details for the UI to display.
   *
   * 日本語
   * 確認ダイアログの詳細と、任意の自動承認フックを組み立てる。人間のやり取りが不要な場合でも、
   * 実際に自動判定が行われた後にホストがこれを呼ぶことがある。
   * abortSignal: 操作をキャンセルするためのシグナル。戻り値: UI が表示する確認ダイアログの詳細。
   */
  getConfirmationDetails(
    abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails>;

  /**
   * Executes the tool with the validated parameters.
   * @param signal AbortSignal for tool cancellation.
   * @param updateOutput Optional callback to stream output.
   * @returns Result of the tool execution.
   *
   * 日本語
   * 検証済みパラメータでツールを実行する。
   * signal: ツールのキャンセル用 AbortSignal。updateOutput: 出力をストリーミングする任意のコールバック
   * （実行中の UI 表示更新に使う）。戻り値: ツールの実行結果。
   * 【補足】shellExecutionConfig はシェル系ツール向けの端末サイズ等の実行設定。
   */
  execute(
    signal: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
    shellExecutionConfig?: ShellExecutionConfig,
  ): Promise<TResult>;

  /** Release prepared resources when the scheduler finalizes the call. （スケジューラーが呼び出しを確定（終了処理）するときに、準備したリソースを解放する。） */
  release?(): Promise<void>;
}

/**
 * A convenience base class for ToolInvocation.
 * （ToolInvocation を実装するための便利な基底クラス。）
 * 【補足】権限は 'allow'、影響パスなし、汎用の 'info' 確認ダイアログ、というデフォルトを提供する。
 * 具体的なツール（例: packages/core/src/tools/web-fetch.ts の WebFetchToolInvocation）は
 * getDescription() と execute() を実装し、必要に応じて他のメソッドを override する。
 * `constructor(readonly params: TParams)` はパラメータプロパティで、params フィールドの宣言と代入を兼ねる。
 */
export abstract class BaseToolInvocation<
  TParams extends object,
  TResult extends ToolResult,
> implements ToolInvocation<TParams, TResult>
{
  constructor(readonly params: TParams) {}

  abstract getDescription(): string;

  toolLocations(): ToolLocation[] {
    return [];
  }

  /**
   * Default: read-only tools return 'allow'. Override in subclasses for
   * tools with side effects.
   *
   * 日本語
   * デフォルト: 読み取り専用ツールは 'allow' を返す。副作用のあるツールはサブクラスで override する。
   */
  getDefaultPermission(): Promise<PermissionDecision> {
    return Promise.resolve('allow');
  }

  requiresUserInteraction(): boolean {
    return false;
  }

  canAutoApproveOnAllow(): boolean {
    return true;
  }

  requiresAutoReviewOnAllow(): boolean {
    return false;
  }

  /**
   * Default fallback: returns a generic 'info' confirmation dialog using the
   * tool's getDescription(). This ensures that even tools whose
   * getDefaultPermission() returns 'allow' can still be prompted when PM
   * rules override the decision to 'ask' at L4.
   *
   * Tools with richer confirmation UIs (Shell, Edit, MCP, etc.) override this.
   *
   * 日本語
   * デフォルトのフォールバック: ツールの getDescription() を使った汎用の 'info' 確認ダイアログを返す。
   * これにより、getDefaultPermission() が 'allow' を返すツールでも、L4 で PM のルールが判定を 'ask' に
   * 上書きした場合に確認を求めることができる。
   *
   * より豊かな確認 UI を持つツール（Shell、Edit、MCP など）はこれを override する。
   * 【補足】タイトルはクラス名から末尾の "Invocation" を除いたもの（例: ReadFileToolInvocation →
   * "Confirm ReadFileTool"）。
   */
  getConfirmationDetails(
    _abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    const details: ToolInfoConfirmationDetails = {
      type: 'info',
      title: `Confirm ${this.constructor.name.replace(/Invocation$/, '')}`,
      prompt: this.getDescription(),
      onConfirm: async (
        _outcome: ToolConfirmationOutcome,
        _payload?: ToolConfirmationPayload,
      ) => {
        // No-op: persistence is handled by coreToolScheduler via PM rules
        // 何もしない: 承認の永続化は coreToolScheduler が PM のルール経由で行う
      },
    };
    return Promise.resolve(details);
  }

  abstract execute(
    signal: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
    shellExecutionConfig?: ShellExecutionConfig,
  ): Promise<TResult>;
}

/**
 * A type alias for a tool invocation where the specific parameter and result types are not known.
 * （パラメータと結果の具体的な型が分からないツール呼び出しを表す型エイリアス。）
 */
export type AnyToolInvocation = ToolInvocation<object, ToolResult>;

/** One declared output of a media-policy tool (see
 * {@link MediaPolicyToolDescriptor}). （メディアポリシーツールが宣言する出力 1 件分。） */
export interface MediaPolicyToolOutputSpec {
  /** What the output is: a derived media artifact, a disclosure text, or
   * a non-media file artifact (e.g. a `role: 'transcript'` UTF-8
   * text/plain file — policy design §6.2). （出力の種類: 派生したメディア成果物、開示（disclosure）テキスト、またはメディア以外のファイル成果物
   * （例: `role: 'transcript'` の UTF-8 text/plain ファイル — ポリシー設計書 §6.2）。） */
  kind: 'media' | 'text' | 'file';
  /** Role label for text/file outputs (e.g. 'disclosure', 'transcript'). （テキスト/ファイル出力の役割ラベル。） */
  role?: string;
  /** MIME types the output may carry (media and file outputs). （出力が取りうる MIME 型（メディア・ファイル出力）。） */
  mimeTypes?: string[];
  /** Whether a successful run MUST produce this output. （成功時にこの出力を必ず生成しなければならないか。） */
  required: boolean;
  /** Whether the output is a lossy transformation of its input. A lossy
   * media output obligates a disclosure text alongside it. （出力が入力の非可逆（lossy）変換かどうか。非可逆なメディア出力には、開示テキストを併せて出す義務がある。） */
  lossy?: boolean;
}

/**
 * Code-registration fact marking a tool as an omni media-policy tool —
 * declared by the tool class itself, immutable at runtime, and never
 * configurable. Its presence is what the scheduler's modelAccess gate,
 * the declaration surfaces, and the fixed-policy orchestrator key off:
 * config can never turn an ordinary tool into a policy tool (or the
 * reverse).
 *
 * 日本語
 * ツールを omni（マルチモーダル）のメディアポリシーツールとして示す、コード上の登録情報。ツールクラス
 * 自身が宣言し、実行時に不変で、設定で変更することはできない。スケジューラーの modelAccess ゲート、
 * 宣言の公開面、固定ポリシーのオーケストレーターはこの存在をキーにして動く: 設定によって通常のツールを
 * ポリシーツールに変える（またはその逆にする）ことは決してできない。
 * 【補足】画像・音声・動画を変換・要約するツールのための宣言。変換結果をモデルに渡す際の制約（必須出力、
 * 非可逆変換の開示、オペレーター専用パラメータ）を型で表現している。
 */
export interface MediaPolicyToolDescriptor {
  kind: 'media_policy';
  /** Media modalities the tool accepts as input. （ツールが入力として受け付けるメディアの種類。） */
  inputMediaTypes: Array<'image' | 'audio' | 'video'>;
  /** Outputs a successful run may/must produce. （成功時に生成しうる/しなければならない出力。） */
  outputs: MediaPolicyToolOutputSpec[];
  /** JSON schema for `omni.processing.policyTools.<name>.settings`. （設定 `omni.processing.policyTools.<name>.settings` の JSON Schema。） */
  settingsSchema?: object;
  /**
   * Parameter names only the OPERATOR may set — via
   * `policyTools.<name>.settings` or `modelAccess.defaultArguments` /
   * `lockedArguments` — never the caller of a gated model/client call.
   * For endpoint/credential selectors (e.g. a request base URL plus the
   * NAME of the env var read for its bearer token): a model-controlled
   * pair would let injected content exfiltrate arbitrary environment
   * secrets to an attacker host. The modelAccess gate rejects gated calls
   * that name these keys, and the declaration projection hides them from
   * the model. Fixed-policy arguments (operator-authored settings.json)
   * are unaffected.
   *
   * 日本語
   * オペレーター（運用者）だけが設定できるパラメータ名 — `policyTools.<name>.settings` または
   * `modelAccess.defaultArguments` / `lockedArguments` 経由で設定し、ゲートされたモデル/クライアント呼び出しの
   * 呼び出し元が設定することは決してない。エンドポイントや認証情報の選択子（例: リクエストのベース URL と、
   * その Bearer トークンを読み出す環境変数の「名前」）が対象: モデルが制御できる組だと、注入された内容に
   * よって任意の環境変数の秘密情報を攻撃者のホストへ流出させられてしまう。modelAccess ゲートはこれらの
   * キーを指定したゲート呼び出しを拒否し、宣言の射影（projection）はモデルからこれらを隠す。固定ポリシーの
   * 引数（オペレーターが書いた settings.json）には影響しない。
   */
  operatorOnlyParams?: readonly string[];
  /**
   * Transform-semantics version, part of the degradation-cache
   * fingerprint (decision D2). Bump it whenever the tool starts producing
   * different bytes for the same input and arguments (encoder change,
   * default pipeline change), so stale cached derivatives are not reused.
   *
   * 日本語
   * 変換の意味論のバージョンで、劣化キャッシュ（degradation cache）のフィンガープリントの一部
   * （決定事項 D2）。同じ入力と引数に対してツールが異なるバイト列を生成するようになったら（エンコーダーの
   * 変更、デフォルトのパイプラインの変更など）必ず上げること。古いキャッシュ済み派生物が再利用されないようにする。
   */
  version?: string;
}

/**
 * Interface for a tool builder that validates parameters and creates invocations.
 * （パラメータを検証して呼び出し（invocation）を生成する、ツールビルダーのインターフェース。）
 */
export interface ToolBuilder<
  TParams extends object,
  TResult extends ToolResult,
> {
  /**
   * The internal name of the tool (used for API calls).
   * （ツールの内部名。API 呼び出し（Tool Calling の関数名）に使われる。）
   */
  name: string;

  /**
   * The user-friendly display name of the tool.
   * （ユーザー向けの表示名。）
   */
  displayName: string;

  /**
   * Description of what the tool does.
   * （ツールが何をするかの説明。モデルに送られる。）
   */
  description: string;

  /**
   * The kind of tool for categorization and permissions
   * （分類と権限判定に使うツールの種類。）
   */
  kind: Kind;

  /**
   * Function declaration schema from @google/genai.
   * （@google/genai 形式の関数宣言スキーマ。）
   */
  schema: FunctionDeclaration;

  /**
   * Whether the tool's output should be rendered as markdown.
   * （ツールの出力を markdown として描画すべきか。）
   */
  isOutputMarkdown: boolean;

  /**
   * Whether the tool supports live (streaming) output.
   * （ツールがライブ（ストリーミング）出力に対応しているか。）
   */
  canUpdateOutput: boolean;

  /**
   * Validates raw parameters and builds a ready-to-execute invocation.
   * @param params The raw, untrusted parameters from the model.
   * @returns A valid `ToolInvocation` if successful. Throws an error if validation fails.
   *
   * 日本語
   * 生のパラメータを検証し、実行準備の整った呼び出しを構築する。
   * params: モデルから来た、生の信頼できないパラメータ。戻り値: 成功時は有効な `ToolInvocation`。
   * 検証に失敗した場合はエラーを throw する。
   */
  build(params: TParams): ToolInvocation<TParams, TResult>;
}

/**
 * New base class for tools that separates validation from execution.
 * New tools should extend this class.
 *
 * 日本語
 * 検証と実行を分離した、ツール用の新しい基底クラス。新しいツールはこのクラスを継承すべきである。
 * 【補足】実際には多くのツールがさらに下の BaseDeclarativeTool を継承する（JSON Schema 検証と
 * validateToolParamValues() → createInvocation() の流れを提供するため）。
 * コンストラクタ引数（順番に注意）: name, displayName, description, kind, parameterSchema,
 * isOutputMarkdown, canUpdateOutput, shouldDefer, alwaysLoad, searchHint。
 */
export abstract class DeclarativeTool<
  TParams extends object,
  TResult extends ToolResult,
> implements ToolBuilder<TParams, TResult>
{
  constructor(
    readonly name: string,
    readonly displayName: string,
    readonly description: string,
    readonly kind: Kind,
    readonly parameterSchema: unknown,
    readonly isOutputMarkdown: boolean = true,
    readonly canUpdateOutput: boolean = false,
    /**
     * When true, this tool is hidden from the initial function-declaration list
     * sent to the model to save tokens. The model discovers it on-demand via the
     * {@link ToolNames.TOOL_SEARCH} tool and invokes it through
     * {@link ToolNames.TOOL_CALL}, keeping the declaration list stable. Mirrors
     * the `shouldDefer` field described in Claude Code's tool framework.
     *
     * 日本語
     * true の場合、トークン節約のため、モデルに送る最初の関数宣言リストからこのツールを隠す。モデルは
     * {@link ToolNames.TOOL_SEARCH} ツールで必要に応じてこれを発見し、{@link ToolNames.TOOL_CALL} を通じて
     * 呼び出す。これにより宣言リストが安定する（プロンプトキャッシュに有利）。Claude Code のツール
     * フレームワークで説明されている `shouldDefer` フィールドに倣っている。
     */
    readonly shouldDefer: boolean = false,
    /**
     * When true, this tool is always included in the function-declaration list
     * even in contexts where deferral is the default. Used for meta tools like
     * ToolSearch itself.
     *
     * 日本語
     * true の場合、遅延（deferral）がデフォルトの状況でも、このツールを常に関数宣言リストに含める。
     * ToolSearch 自身のようなメタツールに使う。
     */
    readonly alwaysLoad: boolean = false,
    /**
     * Optional space-separated keywords used by ToolSearch's keyword-match
     * scoring. Complements the tool's name and description.
     *
     * 日本語
     * ToolSearch のキーワード一致スコアリングに使う、空白区切りの任意のキーワード。ツール名と説明を補う。
     */
    readonly searchHint?: string,
  ) {}

  // 【補足】モデルに送る関数宣言（名前・説明・パラメータの JSON Schema）を組み立てる getter。
  // `get` はプロパティのように `tool.schema` でアクセスできるアクセサ（Java の getter メソッドに相当）。
  get schema(): FunctionDeclaration {
    return {
      name: this.name,
      description: this.description,
      parametersJsonSchema: this.parameterSchema,
    };
  }

  /**
   * Present iff this tool is an omni media-policy tool. A code-level fact
   * of the tool class (not configuration): the scheduler's modelAccess
   * gate, the declaration surfaces, and the fixed-policy orchestrator all
   * key off it. Default: not a media-policy tool.
   *
   * 日本語
   * このツールが omni のメディアポリシーツールである場合に限り存在する。ツールクラスのコード上の事実
   * （設定ではない）: スケジューラーの modelAccess ゲート、宣言の公開面、固定ポリシーのオーケストレーターが
   * すべてこれをキーにする。デフォルト: メディアポリシーツールではない。
   */
  get mediaPolicyDescriptor(): MediaPolicyToolDescriptor | undefined {
    return undefined;
  }

  /**
   * Max model-facing characters for this tool's output before the scheduler
   * spills it to disk (mirrors Claude Code's per-tool `maxResultSizeChars`).
   *   - `undefined` → use the global truncation threshold.
   *   - `Infinity`  → self-managed (the tool does its own size control, e.g.
   *     ReadFile's line-based paging), exempt from scheduler char truncation.
   * Override in subclasses to opt into a per-tool budget.
   *
   * 日本語
   * スケジューラーがディスクへ退避する前に許す、このツールの出力のモデル向け最大文字数（Claude Code の
   * ツールごとの `maxResultSizeChars` に倣っている）。
   *   - `undefined` → グローバルの切り詰めしきい値を使う。
   *   - `Infinity`  → 自己管理（ツール自身がサイズを制御する。例: ReadFile の行単位のページング）で、
   *     スケジューラーの文字数による切り詰めの対象外。
   * ツールごとの予算を使う場合はサブクラスで override する。
   * 【補足】実際の切り詰めは packages/core/src/tools/truncation.ts の truncateLlmContent() が行う。
   */
  get maxOutputChars(): number | undefined {
    return undefined;
  }

  /**
   * Direction kept when this tool's oversized output is truncated: `'head'`
   * (beginning, e.g. shell), `'tail'` (end, e.g. background agents), or
   * `'both'` (first + last, the default).
   *
   * 日本語
   * このツールの過大な出力を切り詰めるときに残す向き: `'head'`（先頭。例: shell）、`'tail'`（末尾。
   * 例: バックグラウンドエージェント）、`'both'`（最初 + 最後。デフォルト）。
   */
  get truncateKeep(): 'head' | 'tail' | 'both' {
    return 'both';
  }

  /**
   * Projects tool params for the AUTO approval mode classifier.
   *
   * Tools with security-relevant parameters (file paths, shell commands,
   * URLs) should override this to redact voluminous or sensitive fields
   * (full content, secrets) while exposing enough for the classifier to
   * judge safety.
   *
   * Returns:
   *   - object: projected params to send to the classifier
   *   - empty string: signals "no security relevance" — the classifier
   *     transcript will record only the tool name
   *   - undefined: fall back to raw params (only safe when the tool is
   *     known to have no sensitive params)
   *
   * Default is the empty-string sentinel — fail-closed: a tool that has
   * not opted in does not leak its raw parameters (potentially containing
   * API keys, tokens, file contents) into the classifier LLM prompt.
   * Tools that want their args inspected by the classifier for safety
   * judgement should override this and return an object with only the
   * security-relevant fields. Note that `DiscoveredMCPTool` overrides
   * this and forwards a bounded projection of every MCP call's arguments
   * by default (see `mcp-classifier-input.ts`; opt out with
   * `permissions.autoMode.mcp.forwardArguments: false`).
   *
   * 日本語
   * AUTO 承認モードの分類器（classifier）向けにツールのパラメータを射影（projection）する。
   *
   * セキュリティ上重要なパラメータ（ファイルパス、シェルコマンド、URL）を持つツールは、これを override して、
   * 分類器が安全性を判断できるだけの情報を公開しつつ、量の多いフィールドや機微なフィールド（内容全体、
   * 秘密情報）を伏せるべきである。
   *
   * 戻り値:
   *   - object: 分類器に送る射影済みパラメータ
   *   - 空文字列: 「セキュリティ上の関連なし」を示す — 分類器のトランスクリプトにはツール名だけが記録される
   *   - undefined: 生のパラメータにフォールバックする（機微なパラメータが無いと分かっているツールでのみ安全）
   *
   * デフォルトは空文字列の目印 — フェイルクローズ（fail-closed、安全側に倒す）: 明示的に対応していない
   * ツールは、生のパラメータ（API キー、トークン、ファイル内容を含む可能性がある）を分類器 LLM の
   * プロンプトに漏らさない。分類器に引数を安全性判断のために検査させたいツールは、これを override して
   * セキュリティ上重要なフィールドだけを持つオブジェクトを返すべきである。なお `DiscoveredMCPTool` は
   * これを override し、デフォルトですべての MCP 呼び出しの引数の上限付き射影を転送する
   * （`mcp-classifier-input.ts` を参照。`permissions.autoMode.mcp.forwardArguments: false` で無効化できる）。
   * 【補足】例: web-fetch.ts の WebFetchTool は { url } だけを返し、prompt は渡さない。
   */
  toAutoClassifierInput(
    _params: TParams,
  ): Record<string, unknown> | string | undefined {
    return '';
  }

  /**
   * Validates the raw tool parameters.
   * Subclasses should override this to add custom validation logic
   * beyond the JSON schema check.
   * @param params The raw parameters from the model.
   * @returns An error message string if invalid, null otherwise.
   *
   * 日本語
   * 生のツールパラメータを検証する。サブクラスは JSON Schema のチェック以上の独自検証を加えるために
   * これを override すべきである。params: モデルから来た生のパラメータ。
   * 戻り値: 無効ならエラーメッセージ文字列、有効なら null。
   */
  validateToolParams(_params: TParams): string | null {
    // Base implementation can be extended by subclasses.
    // 基底の実装はサブクラスで拡張できる。
    return null;
  }

  /**
   * The core of the new pattern. It validates parameters and, if successful,
   * returns a `ToolInvocation` object that encapsulates the logic for the
   * specific, validated call.
   * @param params The raw, untrusted parameters from the model.
   * @returns A `ToolInvocation` instance.
   *
   * 日本語
   * 新しいパターンの中核。パラメータを検証し、成功すれば、検証済みの特定の呼び出しのロジックを
   * カプセル化した `ToolInvocation` オブジェクトを返す。
   * params: モデルから来た生の信頼できないパラメータ。戻り値: `ToolInvocation` のインスタンス。
   */
  abstract build(params: TParams): ToolInvocation<TParams, TResult>;

  /**
   * A convenience method that builds and executes the tool in one step.
   * Throws an error if validation fails.
   * @param params The raw, untrusted parameters from the model.
   * @param signal AbortSignal for tool cancellation.
   * @param updateOutput Optional callback to stream output.
   * @returns The result of the tool execution.
   *
   * 日本語
   * ツールの構築と実行を 1 ステップで行う便利メソッド。検証に失敗するとエラーを throw する。
   * params: 生の信頼できないパラメータ。signal: キャンセル用 AbortSignal。updateOutput: 出力を
   * ストリーミングする任意のコールバック。戻り値: ツールの実行結果。
   */
  async buildAndExecute(
    params: TParams,
    signal: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
    shellExecutionConfig?: ShellExecutionConfig,
  ): Promise<TResult> {
    const invocation = this.build(params);
    return invocation.execute(signal, updateOutput, shellExecutionConfig);
  }

  /**
   * Similar to `build` but never throws.
   * @param params The raw, untrusted parameters from the model.
   * @returns A `ToolInvocation` instance.
   *
   * 日本語
   * `build` と同様だが決して throw しない（例外を Error オブジェクトとして戻り値で返す）。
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
   * @param params The raw, untrusted parameters from the model.
   * @params abortSignal a signal to abort.
   * @returns The result of the tool execution.
   *
   * 日本語
   * ツールの構築と実行を 1 ステップで行う便利メソッド。決して throw しない（検証・実行エラーは
   * エラー付きの ToolResult として返す）。abortSignal: 中断用のシグナル。
   */
  async validateBuildAndExecute(
    params: TParams,
    abortSignal: AbortSignal,
  ): Promise<ToolResult> {
    // 【補足】検証エラーは INVALID_TOOL_PARAMS、実行時の例外は EXECUTION_FAILED として、throw せずに
    // エラー付きの ToolResult に変換する（モデルにエラー内容を返して自己修正させるため）。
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
 * 検証と実行を分離した、宣言的ツール用の新しい基底クラス。新しいツールはこのクラスを継承すべきである。
 * このクラスは `build` メソッドを提供し、パラメータを検証してから、最終的な `ToolInvocation` オブジェクトの
 * 生成を `createInvocation` メソッドに委ねる。
 * 【補足】build() の流れ: 1) SchemaValidator で JSON Schema 検証 → 2) サブクラスの
 * validateToolParamValues() で値の追加検証 → 3) エラーがあれば throw、無ければ createInvocation()。
 * これは Template Method パターン。具体例は packages/core/src/tools/web-fetch.ts の WebFetchTool。
 */
export abstract class BaseDeclarativeTool<
  TParams extends object,
  TResult extends ToolResult,
> extends DeclarativeTool<TParams, TResult> {
  build(params: TParams): ToolInvocation<TParams, TResult> {
    const validationError = this.validateToolParams(params);
    if (validationError) {
      throw new Error(validationError);
    }
    return this.createInvocation(params);
  }

  override validateToolParams(params: TParams): string | null {
    const errors = SchemaValidator.validate(
      this.schema.parametersJsonSchema,
      params,
    );

    if (errors) {
      return errors;
    }
    return this.validateToolParamValues(params);
  }

  protected validateToolParamValues(_params: TParams): string | null {
    // Base implementation can be extended by subclasses.
    // 基底の実装はサブクラスで拡張できる。
    return null;
  }

  // 【補足】検証済みパラメータから具体的な ToolInvocation を生成する。各ツールが必ず実装する。
  protected abstract createInvocation(
    params: TParams,
  ): ToolInvocation<TParams, TResult>;
}

/**
 * A type alias for a declarative tool where the specific parameter and result types are not known.
 * （パラメータと結果の具体的な型が分からない宣言的ツールを表す型エイリアス。ツールレジストリ等で使う。）
 */
export type AnyDeclarativeTool = DeclarativeTool<object, ToolResult>;

export { isTool } from '../utils/is-tool.js';

// 【補足】ツールが生成した成果物（artifact: ファイル・リンク・画像など）を表す型群。デーモン/セッション
// 側の UI がメタデータとして表示する。ToolResultArtifactState は結果境界での成果物の判定状態
// （未決定 / なし / 再利用可能）。
export type ToolArtifactKind =
  | 'file'
  | 'link'
  | 'html'
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'notebook'
  | 'document'
  | 'other';

export type ToolResultArtifactState = 'undecided' | 'none' | 'reusable';

export interface ToolResultBoundaryArtifact {
  state: ToolResultArtifactState;
  kinds: Array<ToolArtifactKind | 'unknown'>;
}

export type ToolArtifactStorage =
  | 'workspace'
  | 'external_url'
  | 'managed'
  | 'published';

export interface ToolArtifact {
  kind?: ToolArtifactKind;
  storage?: ToolArtifactStorage;
  title: string;
  description?: string;
  workspacePath?: string;
  managedId?: string;
  url?: string;
  mimeType?: string;
  sizeBytes?: number;
  metadata?: Record<string, string | number | boolean | null>;
  /** Only refresh an artifact the session already has; never create one. （セッションが既に持つ成果物の更新のみ行い、新規作成はしない。） */
  updateOnly?: boolean;
}

// 【補足】ツール実行結果。最重要フィールドは次の 2 つ:
// - llmContent: モデルへ返す内容（会話履歴の functionResponse になる）。string か @google/genai の Part[]。
// - returnDisplay: ユーザーの画面に表示する内容（markdown 文字列や各種構造化表示）。
// その他は切り詰め・保存・成果物・エラー・制御（ターン終了など）のためのメタデータで、主に
// packages/core/src/core/coreToolScheduler.ts が読み取る。
export interface ToolResult {
  /** Numeric size before a producer reduces its semantic result. （生成側が意味的な結果を縮小する前の数値サイズ。） */
  rawOutputSize?: ToolOutputSize | null;
  /**
   * Set when the producer bounded its own render: the returned body is
   * shortened. `rawOutputSize` may still be `null` (the pre-reduction size is
   * unrecoverable), but the truncation fact itself is known here.
   *
   * 日本語
   * 生成側が自分の出力を制限した場合に設定する: 返される本文は短縮されている。`rawOutputSize` は
   * `null` のままのこともある（縮小前のサイズは復元できない）が、切り詰めたという事実自体はここで分かる。
   */
  truncatedByProducer?: boolean;
  /**
   * Content meant to be included in LLM history.
   * This should represent the factual outcome of the tool execution.
   *
   * 日本語
   * LLM の履歴に含めるための内容。ツール実行の事実に基づく結果を表すべきである。
   */
  llmContent: PartListUnion;

  /**
   * Internal runtime metadata recording the producer persistence decision
   * before final aggregation.
   * `undefined` means no decision was made; `[]` means a decision was made but
   * no reusable artifact exists; a non-empty array lists reusable producer
   * artifact paths. Downstream finalization treats any defined value as a
   * completed decision for this producer output and does not persist it again.
   * Other artifact channels remain independent and may still be aggregated
   * later.
   *
   * 日本語
   * 最終集約の前に、生成側の保存（persistence）の判断を記録する内部実行時メタデータ。
   * `undefined` は判断が行われていないこと、`[]` は判断は行われたが再利用可能な成果物が無いこと、空でない
   * 配列は再利用可能な生成側の成果物パスの一覧を意味する。後段の最終処理は、定義された値があれば
   * その生成側出力については判断済みとみなし、再度保存しない。他の成果物チャネルは独立しており、
   * 後で集約されることがある。
   * 【補足】例: web-fetch.ts は全文テキストの退避ファイルをここに設定する。
   */
  persistedOutputFiles?: string[];

  /** Producer-owned reason and recovery handle, preserved as one unit. （生成側が持つ理由と復元用ハンドル。1 つの単位として保持される。） */
  recoveryText?: string;

  /**
   * Internal runtime marker: the producer already sized `llmContent` against
   * its own declared character budget, whether or not anything was cut. Records
   * the size decision, where `persistedOutputFiles` records the persistence
   * one. Set it only on paths that ran that check, never by tool identity: the
   * scheduler's generic single-result gate stands down for a marked body. On
   * the success path the per-tool budget still applies, and a timed-out call's
   * detail is re-bounded at the producer's declared budget; the ordinary
   * failure path has no per-tool pass, so a producer that marks a body there
   * is bounding it alone. The aggregate batch budget applies on every path.
   *
   * 日本語
   * 内部実行時の目印: 何かを切ったかどうかに関係なく、生成側が自身で宣言した文字数予算に対して
   * `llmContent` のサイズを既に調整済みであることを示す。`persistedOutputFiles` が保存の判断を記録する
   * のに対し、これはサイズの判断を記録する。そのチェックを実際に実行した経路でだけ設定し、ツールの種類で
   * 決めてはならない: スケジューラーの汎用的な単一結果ゲートは、目印のある本文に対しては何もしない。
   * 成功経路ではツールごとの予算が引き続き適用され、タイムアウトした呼び出しの詳細は生成側の宣言した
   * 予算で再度制限される。通常の失敗経路にはツールごとのパスが無いので、そこで本文に目印を付けた生成側は
   * 単独でそれを制限していることになる。バッチ全体の集約予算はすべての経路で適用される。
   */
  outputBudgetApplied?: boolean;

  /**
   * Set by a producer that knows its own work was cut short but reports that
   * outcome as an ordinary result instead of throwing. The scheduler uses it to
   * tell the model the call was interrupted rather than completed.
   *
   * 日本語
   * 自身の処理が途中で打ち切られたと分かっていながら、throw せずに通常の結果として報告する生成側が
   * 設定する。スケジューラーはこれを使い、呼び出しが完了したのではなく中断されたことをモデルに伝える。
   */
  interruptedBeforeCompletion?: boolean;

  /**
   * Set when the result names work that keeps running after the call, such
   * as a shell moved to the background for a user message. A call cancelled
   * after this result keeps it, so the model still learns the task.
   *
   * 日本語
   * 呼び出しの後も動き続ける処理（例: ユーザーメッセージのためにバックグラウンドへ移されたシェル）を
   * 結果が示す場合に設定する。この結果の後にキャンセルされた呼び出しでも結果は保持されるので、
   * モデルはそのタスクの存在を知ることができる。
   */
  keptWhenCancelled?: boolean;

  /**
   * Markdown string for user display.
   * This provides a user-friendly summary or visualization of the result.
   * NOTE: This might also be considered UI-specific and could potentially be
   * removed or modified in a further refactor if the server becomes purely API-driven.
   * For now, we keep it as the core logic in ReadFileTool currently produces it.
   *
   * 日本語
   * ユーザー表示用の markdown 文字列。結果の分かりやすい要約や可視化を提供する。
   * 注: これは UI 固有のものとも考えられ、サーバーが純粋に API 駆動になれば、将来のリファクタリングで
   * 削除または変更される可能性がある。現時点では、ReadFileTool のコアロジックがこれを生成しているため残している。
   * 【補足】実際には ToolResultDisplay は文字列以外にも、差分表示・ANSI 出力・サブエージェント表示など
   * 多数の構造化表示を含むユニオン型（下の ToolResultDisplay を参照）。
   */
  returnDisplay: ToolResultDisplay;

  /**
   * Concrete filesystem paths discovered or touched during successful execution.
   * Scheduler-side path activation consumes these in addition to input fields.
   *
   * 日本語
   * 実行成功時に発見した、または触れた具体的なファイルシステム上のパス。スケジューラー側のパスの
   * アクティベーション（例: そのパスに関連するスキルやルールの有効化）が、入力フィールドに加えてこれを使う。
   */
  resultFilePaths?: string[];

  /**
   * The full collected set a result's count is computed over, before any
   * display slice: glob's header certifies the collected count, so a
   * containment check that reads only `resultFilePaths` would certify hits
   * it never inspected.
   *
   * 日本語
   * 表示用に一部を切り出す前の、結果の件数の計算対象となる収集済みの全集合: glob のヘッダーは収集した
   * 件数を保証するので、`resultFilePaths` だけを読む包含チェックでは、実際には調べていないヒットまで
   * 保証してしまうことになる。
   */
  collectedFilePaths?: string[];

  /**
   * Structured artifacts produced by this tool call. Daemon/session surfaces
   * consume this as metadata only; the producer remains responsible for the
   * underlying file, URL, or managed resource lifecycle.
   *
   * 日本語
   * このツール呼び出しが生成した構造化された成果物。デーモン/セッション側はこれをメタデータとしてのみ
   * 使う。元となるファイル、URL、管理リソースのライフサイクルには引き続き生成側が責任を持つ。
   */
  artifacts?: ToolArtifact[];

  /** The tool returned a failure result. Its body is in llmContent. （ツールが失敗の結果を返した。本文は llmContent にある。） */
  isError?: boolean;

  /**
   * If this property is present, the tool call is considered a failure.
   * （このプロパティがある場合、ツール呼び出しは失敗とみなされる。）
   */
  error?: {
    message: string; // raw error message （生のエラーメッセージ）
    type?: ToolErrorType; // An optional machine-readable error type (e.g., 'FILE_NOT_FOUND'). （任意の機械可読なエラー種別）
  };

  /**
   * Optional model override propagated from skill execution.
   * When present, the client should use this model for subsequent
   * turns within the same agentic loop.
   *
   * 日本語
   * スキル実行から伝播される、任意のモデル上書き指定。存在する場合、クライアントは同じエージェント
   * ループ内の以降のターンでこのモデルを使うべきである。
   */
  modelOverride?: string;

  /**
   * End the current Goal turn after recording this successful result. Only
   * honored when the tool batch carries a Goal context; ignored otherwise.
   *
   * 日本語
   * この成功結果を記録した後、現在の Goal ターンを終了する。ツールのバッチが Goal のコンテキストを
   * 持つ場合にだけ尊重され、それ以外では無視される。
   */
  terminateTurn?: boolean;

  /**
   * A tool hook of a call this tool ran (a Code Mode `exec` call) returned
   * `continue: false`: the turn ends after this batch, with this reason.
   *
   * 日本語
   * このツールが実行した呼び出し（Code Mode の `exec` 呼び出し）のツールフックが `continue: false` を
   * 返した: このバッチの後、この理由でターンが終了する。
   */
  hookStopReason?: string;
}

/**
 * Detects cycles in a JSON schemas due to `$ref`s.
 * @param schema The root of the JSON schema.
 * @returns `true` if a cycle is detected, `false` otherwise.
 *
 * 日本語
 * JSON Schema 内の `$ref` による循環を検出する。schema: JSON Schema のルート。
 * 戻り値: 循環が見つかれば `true`、そうでなければ `false`。
 * 【補足】深さ優先探索（DFS）。pathRefs は現在の探索経路上の $ref（ここに再登場したら循環）、
 * visitedRefs は探索済みの $ref（再探索を省く）。
 * 【補足】呼び出し元: packages/core/src/core/llm-chat.ts の maybeIncludeSchemaDepthContext()。
 * API がスキーマ深さ/不正引数エラーを返したとき、循環スキーマを持つツールを列挙し、
 * excludeTools での無効化を勧めるメッセージをエラーに付け加える（診断用途）。
 */
export function hasCycleInSchema(schema: object): boolean {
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
      if (ref === '#/' || pathRefs.has(ref)) {
        // A ref to just '#/' is always a cycle.
        // '#/'（ルート自身）への参照は常に循環である。
        return true; // Cycle detected! （循環を検出！）
      }
      if (visitedRefs.has(ref)) {
        return false; // Bail early, we have checked this ref before. （この ref は既に確認済みなので早期に抜ける。）
      }

      const resolvedNode = resolveRef(ref);
      if (resolvedNode) {
        // Add it to both visited and the current path
        // 探索済みと現在の経路の両方に追加する
        visitedRefs.add(ref);
        pathRefs.add(ref);
        const hasCycle = traverse(resolvedNode, visitedRefs, pathRefs);
        pathRefs.delete(ref); // Backtrack, leaving it in visited （バックトラック。探索済みには残す）
        return hasCycle;
      }
    }

    // Crawl all the properties of node
    // node のすべてのプロパティを辿る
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

// 【補足】サブエージェント（agent ツール）実行中/完了時の UI 表示データ。状態、実行中のツール呼び出し
// 一覧、承認待ちの確認情報などを持ち、CLI の UI がインラインで描画する。
export interface AgentResultDisplay {
  type: 'task_execution';
  subagentName: string;
  subagentColor?: string;
  taskDescription: string;
  taskPrompt: string;
  executionMode?: 'foreground' | 'background';
  /** Whether the registered subagent session is available for inspection. （登録済みのサブエージェントセッションを閲覧できるか。） */
  subagentSessionReady?: boolean;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'background';
  terminateReason?: string;
  result?: string;
  executionSummary?: AgentStatsSummary;
  skills?: string[];
  /** Real-time output-token count during execution, accumulated across subagent rounds. （実行中のリアルタイムな出力トークン数。サブエージェントの各ラウンドにわたって累積する。） */
  tokenCount?: number;

  // If the subagent is awaiting approval for a tool call,
  // this contains the confirmation details for inline UI rendering.
  // サブエージェントがツール呼び出しの承認を待っている場合、
  // インライン UI 描画用の確認ダイアログの詳細がここに入る。
  pendingConfirmation?: ToolCallConfirmationDetails;

  toolCalls?: Array<{
    callId: string;
    name: string;
    status: 'executing' | 'awaiting_approval' | 'success' | 'failed';
    error?: string;
    args?: Record<string, unknown>;
    result?: string;
    resultDisplay?: string;
    responseParts?: Part[];
    boundaryArtifact?: ToolResultBoundaryArtifact;
    description?: string;
  }>;
}

// 【補足】シェル出力を ANSI（色・カーソル制御付き）の端末表現として表示するためのデータ。
export interface AnsiOutputDisplay {
  ansiOutput: AnsiOutput;
  totalLines?: number;
  totalBytes?: number;
  timeoutMs?: number;
}

/**
 * Structured progress data following the MCP notifications/progress spec.
 * @see https://modelcontextprotocol.io/specification/2025-06-18/basic/utilities/progress
 *
 * 日本語
 * MCP の notifications/progress 仕様に従った構造化された進捗データ。
 */
export interface McpToolProgressData {
  type: 'mcp_tool_progress';
  /** Current progress value (must increase with each notification) （現在の進捗値（通知ごとに増加しなければならない）） */
  progress: number;
  /** Optional total value indicating the operation's target （操作の目標を示す任意の合計値） */
  total?: number;
  /** Optional human-readable progress message （任意の人間向け進捗メッセージ） */
  message?: string;
}

// 【補足】MCP Apps（MCP サーバーが提供する対話的な HTML UI）用の型群。CSP（Content Security Policy）で
// 許可する接続先ドメインや、カメラ等のブラウザ権限を表す。`Record<string, never>` は「空オブジェクトのみ」
// を表す型（権限の有無をキーの存在で示す）。
export interface McpAppResourceCsp {
  connectDomains?: string[];
  resourceDomains?: string[];
  frameDomains?: string[];
  baseUriDomains?: string[];
}

export interface McpAppResourcePermissions {
  camera?: Record<string, never>;
  microphone?: Record<string, never>;
  geolocation?: Record<string, never>;
  clipboardWrite?: Record<string, never>;
}

export interface McpAppToolResult {
  content?: Array<{
    type: string;
    text?: string;
    data?: string;
    mimeType?: string;
    [key: string]: unknown;
  }>;
  isError?: boolean;
  structuredContent?: unknown;
  [key: string]: unknown;
}

/** A completed MCP tool call with an interactive MCP Apps resource. （対話的な MCP Apps リソースを伴う、完了した MCP ツール呼び出し。） */
export interface McpAppResultDisplay {
  type: 'mcp_app';
  requiredFeature?: 'generated-ui';
  serverName: string;
  resourceUri: string;
  html: string;
  toolResult: McpAppToolResult;
  toolArguments: Record<string, unknown>;
  fallbackText: string;
  csp?: McpAppResourceCsp;
  permissions?: McpAppResourcePermissions;
}

/**
 * Structured heartbeat for silent foreground shell commands, emitted through
 * the updateOutput channel while no display update has fired for
 * `tools.shell.heartbeatIntervalMs` (default 10s). Carries liveness stats
 * only — never command output — and never enters model context. Consumers
 * that render live output (TUI, subagent views) ignore it; the ACP session
 * and stream-json adapters forward it so headless gateways can distinguish
 * "still running" from a dead execution chain.
 *
 * 日本語
 * 出力を出さないフォアグラウンドのシェルコマンド向けの、構造化されたハートビート（生存通知）。
 * `tools.shell.heartbeatIntervalMs`（デフォルト 10 秒）の間に表示更新が一度も起きなかった場合に、
 * updateOutput チャネルを通じて送られる。生存状況の統計だけを運び — コマンド出力は決して含まない —
 * モデルのコンテキストにも入らない。ライブ出力を描画する利用者（TUI、サブエージェントの表示）はこれを
 * 無視し、ACP セッションと stream-json のアダプターはこれを転送して、ヘッドレスなゲートウェイが
 * 「まだ実行中」と「実行の連鎖が死んでいる」を区別できるようにする。
 */
export interface ShellProgressData {
  type: 'shell_progress';
  /** Monotonic elapsed time since the process spawned (post-PTY-init), in ms. （プロセス起動（PTY 初期化後）からの単調増加の経過時間、ミリ秒。） */
  elapsedMs: number;
  /** Monotonic age of the last output chunk, in ms; absent = no output yet. （最後の出力チャンクからの単調増加の経過時間、ミリ秒。無い場合はまだ出力なし。） */
  lastOutputAgeMs?: number;
  /** Cumulative output stats; only present on the PTY/AnsiOutput path. （累積の出力統計。PTY/AnsiOutput の経路でのみ存在する。） */
  totalLines?: number;
  totalBytes?: number;
  /** Effective timeout governing this command (including the 120s default); absent when disabled. （このコマンドに適用される実効タイムアウト（デフォルトの 120 秒を含む）。無効時は無い。） */
  timeoutMs?: number;
}

// 【補足】型ガード関数。戻り値の型 `display is ShellProgressData` により、true を返した分岐で
// TypeScript が display を ShellProgressData 型として扱う（Java の instanceof + キャストを 1 つにした形）。
export function isShellProgressData(
  display: unknown,
): display is ShellProgressData {
  return (
    typeof display === 'object' &&
    display !== null &&
    'type' in display &&
    (display as ShellProgressData).type === 'shell_progress'
  );
}

// 【補足】端末に表示する画像（PNG）の上限サイズ（8MB）と、その表示データ・型ガード。
export const MAX_TERMINAL_IMAGE_BYTES = 8 * 1024 * 1024;

export interface TerminalImageDisplay {
  type: 'terminal_image';
  filePath: string;
  mimeType: 'image/png';
}

export function isTerminalImageDisplay(
  display: unknown,
): display is TerminalImageDisplay {
  return (
    typeof display === 'object' &&
    display !== null &&
    'type' in display &&
    display.type === 'terminal_image' &&
    'filePath' in display &&
    typeof display.filePath === 'string' &&
    'mimeType' in display &&
    display.mimeType === 'image/png'
  );
}

export interface AskUserQuestionResultDisplay {
  type: 'ask_user_question_answers';
  text: string;
  answers: Array<{ question: string; answer: string }>;
}

// 【補足】UI 表示用データのユニオン型。文字列（markdown）のほか、差分（FileDiff）、TODO リスト、
// サブエージェント、ANSI 出力、MCP 進捗などがある。多くは `type` フィールドを判別子に持ち、UI 側
// （packages/cli の ToolMessage 等）が型ガードで分岐して描画する。
export type ToolResultDisplay =
  | SubscriptionQuotaDisplay
  | ShellResultDisplay
  | string
  | AdvisorReviewDisplay
  | AdvisorAdviceDisplay
  | AskUserQuestionResultDisplay
  | FileDiff
  | TodoResultDisplay
  | PlanResultDisplay
  | AgentResultDisplay
  | TeamResultDisplay
  | TaskListResultDisplay
  | FindingsResultDisplay
  | AnsiOutputDisplay
  | McpToolProgressData
  | McpAppResultDisplay
  | VisionBridgeNoticeDisplay
  | ShellProgressData
  | TerminalImageDisplay;

// 【補足】アドバイザー（別モデルによる助言/レビュー）の表示データと、その判定・整形関数。
export interface AdvisorAdviceDisplay {
  type: 'advisor_advice';
  model?: string;
  text: string;
}

export type AdvisorDisplay = AdvisorReviewDisplay | AdvisorAdviceDisplay;

export function isAdvisorDisplay(display: unknown): display is AdvisorDisplay {
  return (
    isAdvisorReviewDisplay(display) ||
    (typeof display === 'object' &&
      display !== null &&
      'type' in display &&
      display.type === 'advisor_advice' &&
      'text' in display &&
      typeof display.text === 'string')
  );
}

export function formatAdvisorDisplay(display: AdvisorDisplay): string {
  return display.type === 'advisor_advice'
    ? display.text
    : formatAdvisorReview(display);
}

export interface AdvisorReviewDisplay {
  type: 'advisor_review';
  model?: string;
  verdict: string;
  risks: string;
  missingEvidence: string;
  recommendation: string;
}

// 【補足】レビュー結果を「## Verdict / ## Risks / ...」の markdown 見出し付きテキストに整形する。
export function formatAdvisorReview(review: AdvisorReviewDisplay): string {
  return [
    '## Verdict',
    review.verdict.trim(),
    '## Risks',
    review.risks.trim(),
    '## Missing evidence',
    review.missingEvidence.trim(),
    '## Recommendation',
    review.recommendation.trim(),
  ].join('\n\n');
}

export function isAdvisorReviewDisplay(
  display: unknown,
): display is AdvisorReviewDisplay {
  return (
    typeof display === 'object' &&
    display !== null &&
    'type' in display &&
    display.type === 'advisor_review' &&
    'verdict' in display &&
    typeof display.verdict === 'string' &&
    'risks' in display &&
    typeof display.risks === 'string' &&
    'missingEvidence' in display &&
    typeof display.missingEvidence === 'string' &&
    'recommendation' in display &&
    typeof display.recommendation === 'string'
  );
}

// 【補足】チーム（複数エージェント）の作成/削除結果と、タスク一覧の表示データ。
export interface TeamResultDisplay {
  type: 'team_result';
  teamName: string;
  action: 'created' | 'deleted';
  memberCount?: number;
}

export interface TaskListResultDisplay {
  type: 'task_list';
  tasks: Array<{
    id: string;
    subject: string;
    status: string;
    owner?: string;
  }>;
}

// 【補足】ファイル編集系ツール（edit / write_file 等）の差分表示データ。*Truncated / *Length は、
// セッション記録のサイズ節約のために内容を切り詰めた場合の情報。
export interface FileDiff {
  fileDiff: string;
  fileName: string;
  /**
   * Full (project-relative or absolute) path to the edited file, as passed
   * to the tool. UI consumers must prefer this over `fileName` when
   * resolving a clickable/openable location — `fileName` is a basename and
   * cannot be used to locate files outside the workspace root.
   *
   * 日本語
   * 編集したファイルへの完全な（プロジェクト相対または絶対）パスで、ツールに渡されたもの。UI 側は
   * クリック/オープン可能な場所を解決するとき、`fileName` よりこちらを優先しなければならない —
   * `fileName` はベース名（basename）なので、ワークスペースのルート外のファイルの位置特定には使えない。
   */
  filePath?: string;
  originalContent: string | null;
  newContent: string;
  diffStat?: DiffStat;
  truncatedForSession?: boolean;
  fileDiffLength?: number;
  originalContentLength?: number;
  newContentLength?: number;
  fileDiffTruncated?: boolean;
  originalContentTruncated?: boolean;
  newContentTruncated?: boolean;
}

// 【補足】差分の統計。model_* はモデルが提案した変更量、user_* はユーザーが確認時に手で修正した変更量。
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

/**
 * One review finding as the `report_findings` tool hands it to clients.
 *
 * Field names and enum spellings deliberately match the `qwen review
 * findings` artifact (`packages/cli/src/commands/review/findings.ts`) so the model
 * copies values straight out of the artifact instead of translating them —
 * a translation layer between two spellings of the same list is where
 * severities have historically drifted.
 *
 * 日本語
 * `report_findings` ツールがクライアントに渡す、レビュー指摘 1 件。
 *
 * フィールド名と列挙値の綴りは、意図的に `qwen review findings` の成果物
 * （`packages/cli/src/commands/review/findings.ts`）に合わせてある。これによりモデルは値を翻訳せずに
 * 成果物からそのままコピーできる — 同じ一覧の 2 つの綴りの間にある変換層こそが、これまで重大度
 * （severity）のずれが生じてきた場所である。
 */
export interface ReportedFinding {
  /** The findings artifact's id (`R<round>-<n>` / `D<round>-<n>`), when one exists. （指摘成果物の ID（存在する場合）。） */
  id?: string;
  severity: 'Critical' | 'Suggestion' | 'Nice to have';
  /** Verification confidence. Absent on an unverified (low-effort) pass. （検証の確信度。未検証（低労力）のパスでは無い。） */
  confidence?: 'high' | 'low';
  /** Where the finding came from. （指摘の出どころ。） */
  source?: 'review' | 'build' | 'test' | 'probe' | 'lint';
  file: string;
  line?: number;
  /** One sentence stating the defect. （欠陥を述べる 1 文。） */
  summary: string;
  /** `summary` compressed to <= 60 characters, for a compact list UI. （コンパクトな一覧 UI 用に 60 文字以下へ圧縮した `summary`。） */
  shortSummary: string;
  /** The concrete trigger and wrong outcome. （具体的な発生条件と誤った結果。） */
  failureScenario: string;
  /** Free-form kebab-case tag (`correctness`, `security`, …). （自由形式の kebab-case のタグ。） */
  category?: string;
  /** Which way a Critical fails — see `FINDING_DIRECTIONS`. （Critical がどちら向きに失敗するか。） */
  direction?: 'certifies-falsely' | 'fails-closed';
  /** What a Critical is measured against — see `FINDING_BASELINES`. （Critical を何と比較して測るか。） */
  baseline?: 'regression' | 'new-surface';
  /** Set only on a re-report after fixes were applied. （修正適用後の再報告でのみ設定される。） */
  outcome?: 'fixed' | 'skipped' | 'no_change_needed';
  /** The fixer's reason — mainly for `skipped`. （修正者の理由 — 主に `skipped` 用。） */
  outcomeNote?: string;
}

export interface FindingsResultDisplay {
  type: 'findings_list';
  /** The review effort the findings came from. （指摘の元になったレビューの労力レベル。） */
  level?: 'low' | 'medium' | 'high';
  findings: ReportedFinding[];
  /**
   * Set by history/recording compaction when the retained-display budget
   * evicted the least severe tail of a larger list: how many findings were
   * removed. The retained prefix keeps the most severe entries.
   *
   * 日本語
   * 履歴/記録の圧縮で、保持する表示の予算により大きな一覧の重大度の低い末尾が追い出された場合に設定する:
   * 削除された指摘の件数。保持される先頭部分には最も重大なものが残る。
   */
  omittedFindings?: number;
}

export interface TodoResultDisplay {
  type: 'todo_list';
  planId?: string;
  todos: Array<{
    id: string;
    content: string;
    status: 'pending' | 'in_progress' | 'completed';
    blockedBy?: string[];
  }>;
  unchanged?: boolean;
}

export interface PlanResultDisplay {
  type: 'plan_summary';
  message: string;
  plan: string;
  rejected?: boolean;
}

// 【補足】ここから確認ダイアログ（ToolCallConfirmationDetails）の種類ごとの型。`type` が判別子で、
// 'edit'（差分の確認）、'exec'（シェルコマンド）、'mcp'（MCP ツール）、'info'（汎用）、'plan'（プラン承認）、
// 'ask_user_question'（ユーザーへの質問）がある。onConfirm はユーザーの選択結果（ToolConfirmationOutcome）を
// 受け取るコールバックで、UI からスケジューラー経由で呼ばれる。
export interface ToolEditConfirmationDetails {
  type: 'edit';
  title: string;
  onConfirm: (
    outcome: ToolConfirmationOutcome,
    payload?: ToolConfirmationPayload,
  ) => Promise<void>;
  /**
   * When true, the UI should not show "Always allow" options (ProceedAlwaysProject/User).
   * Set when an explicit interaction or PM 'ask' rule cannot be replaced by
   * a persisted allow rule.
   *
   * 日本語
   * true の場合、UI は「常に許可」の選択肢（ProceedAlwaysProject/User）を表示すべきでない。明示的な
   * やり取りや PM の 'ask' ルールを、永続化した allow ルールで置き換えられない場合に設定される。
   */
  hideAlwaysAllow?: boolean;
  fileName: string;
  filePath: string;
  fileDiff: string;
  originalContent: string | null;
  newContent: string;
  isModifying?: boolean;
  /** Hide UI affordances that let the user edit the proposed content. （提案内容をユーザーが編集できる UI 要素を隠す。） */
  hideModify?: boolean;
  /** Skip opening or resolving an IDE diff for this confirmation. （この確認では IDE の差分表示を開いたり解決したりしない。） */
  skipIdeDiff?: boolean;
  /** Informational warnings to render alongside the proposed diff. （提案された差分と並べて表示する情報としての警告。） */
  warnings?: string[];
}

// 【補足】ユーザーが確認ダイアログで選択したときに onConfirm に渡される追加データ。
export interface ToolConfirmationPayload {
  /** Execution permission displayed when approving a DAC plan. （DAC プランの承認時に表示する実行権限。） */
  expectedPlanExecutionMode?: string;
  // used to override `modifiedProposedContent` for modifiable tools in the
  // inline modify flow
  // 変更可能なツールのインライン修正フローで、`modifiedProposedContent` を上書きするために使う
  newContent?: string;
  // used to provide custom cancellation message when outcome is Cancel
  // 結果が Cancel のときに独自のキャンセルメッセージを渡すために使う
  cancelMessage?: string;
  // Permission rules to persist when user selects ProceedAlwaysProject/User.
  // Populated by the tool's getConfirmationDetails() and read by
  // coreToolScheduler.handleConfirmationResponse() for persistence.
  // ユーザーが ProceedAlwaysProject/User を選んだときに永続化する権限ルール。
  // ツールの getConfirmationDetails() が設定し、永続化のために
  // coreToolScheduler.handleConfirmationResponse() が読む。
  permissionRules?: string[];
  // used to pass user answers from ask_user_question tool
  // ask_user_question ツールからユーザーの回答を渡すために使う
  answers?: Record<string, string>;
  // Replacement tool args from the host's permission policy
  // (Anthropic stream-json `can_use_tool` returns this as
  // `updatedInput` when sanitising a tool call before allowing
  // it). When present and the outcome is allow, the scheduler
  // overrides the tool's args with this object before scheduling.
  // Cross-process callers (teammates) rely on this because they
  // can't reach into the leader's local WaitingToolCall to mutate
  // args directly the way the leader's same-process path does.
  // ホストの権限ポリシーから来る、置き換え用のツール引数（Anthropic の stream-json の `can_use_tool` は、
  // ツール呼び出しを許可前に無害化するとき、これを `updatedInput` として返す）。存在し、かつ結果が allow の
  // 場合、スケジューラーはスケジュール前にツールの引数をこのオブジェクトで上書きする。プロセスをまたぐ
  // 呼び出し元（チームメイト）はこれに依存する。リーダーの同一プロセス内の経路のように、リーダーのローカルな
  // WaitingToolCall に直接手を入れて引数を書き換えることができないためである。
  updatedInput?: Record<string, unknown>;
}

export interface ToolExecuteConfirmationDetails {
  type: 'exec';
  title: string;
  onConfirm: (
    outcome: ToolConfirmationOutcome,
    payload?: ToolConfirmationPayload,
  ) => Promise<void>;
  /** @see ToolEditConfirmationDetails.hideAlwaysAllow （意味は左記を参照） */
  hideAlwaysAllow?: boolean;
  command: string;
  rootCommand: string;
  /** Plain-text approval details for clients that render tool call content. （ツール呼び出しの内容を描画するクライアント向けの、プレーンテキストの承認詳細。） */
  approvalText?: string;
  /** Permission rules extracted by extractCommandRules(), used for display and persistence. （extractCommandRules() が抽出した権限ルール。表示と永続化に使う。） */
  permissionRules?: string[];
  /**
   * Optional informational warnings to surface in the confirmation dialog,
   * one short string per warning. Currently used to flag commands that
   * contain shell command substitution (`$(...)`, backticks, `<(...)`,
   * `>(...)`) so the user can review them before approving. Renderers
   * should display these alongside the command, not as errors.
   *
   * 日本語
   * 確認ダイアログに表示する任意の情報としての警告（警告 1 件につき短い文字列 1 つ）。現在は、シェルの
   * コマンド置換（`$(...)`、バッククォート、`<(...)`、`>(...)`）を含むコマンドに印を付け、ユーザーが承認前に
   * 確認できるようにするために使われている。描画側はこれをエラーとしてではなく、コマンドと並べて表示すべきである。
   */
  warnings?: string[];
}

export interface ToolMcpConfirmationDetails {
  type: 'mcp';
  title: string;
  /** @see ToolEditConfirmationDetails.hideAlwaysAllow （意味は左記を参照） */
  hideAlwaysAllow?: boolean;
  serverName: string;
  toolName: string;
  toolDisplayName: string;
  onConfirm: (
    outcome: ToolConfirmationOutcome,
    payload?: ToolConfirmationPayload,
  ) => Promise<void>;
  /** Permission rule for this MCP tool, e.g. 'mcp__server__tool'. （この MCP ツールの権限ルール。） */
  permissionRules?: string[];
}

export interface ToolInfoConfirmationDetails {
  type: 'info';
  title: string;
  onConfirm: (
    outcome: ToolConfirmationOutcome,
    payload?: ToolConfirmationPayload,
  ) => Promise<void>;
  /** @see ToolEditConfirmationDetails.hideAlwaysAllow （意味は左記を参照） */
  hideAlwaysAllow?: boolean;
  prompt: string;
  /** Display the prompt literally instead of interpreting inline Markdown. （インラインの Markdown として解釈せず、プロンプトを文字どおり表示する。） */
  renderPromptAsPlainText?: boolean;
  urls?: string[];
  /** Permission rules for persistence, e.g. 'WebFetch(example.com)'. （永続化用の権限ルール。） */
  permissionRules?: string[];
}

// 【補足】AUTO モード（分類器による自動承認）が判断できず、人間の確認に回した理由。
export interface AutoModeFallbackConfirmation {
  reason:
    | 'classifier_blocked_retry'
    | 'classifier_unavailable'
    | 'consecutive_block'
    | 'consecutive_unavailable'
    | 'total_denial'
    | 'external_write'
    | 'external_directory'
    // A human-only safety floor, currently the `git commit --amend` guard.
    // 人間だけが判断できる安全上の下限。現在は `git commit --amend` のガード。
    | 'safety_check';
  message: string;
}

// 【補足】`(A | B | ...) & { ... }` はユニオン型と交差型（intersection）の組み合わせ。どの種類の
// 確認詳細にも共通で autoModeFallback / onAutoConfirm を追加できることを表す。
export type ToolCallConfirmationDetails = (
  | ToolEditConfirmationDetails
  | ToolExecuteConfirmationDetails
  | ToolMcpConfirmationDetails
  | ToolInfoConfirmationDetails
  | ToolPlanConfirmationDetails
  | ToolAskUserQuestionConfirmationDetails
) & {
  /** Explains why an AUTO-mode call was routed to manual confirmation. （AUTO モードの呼び出しが手動確認に回された理由を説明する。） */
  autoModeFallback?: AutoModeFallbackConfirmation;
  /**
   * Called instead of onConfirm for an automatic permission grant. This lets
   * tools distinguish it from an explicit human approval at execution time.
   *
   * 日本語
   * 自動の権限付与の場合に onConfirm の代わりに呼ばれる。これによりツールは、実行時に人間による明示的な
   * 承認と区別できる。
   */
  onAutoConfirm?: (approvalMode: ApprovalMode) => Promise<void>;
};

export interface ToolPlanConfirmationDetails {
  type: 'plan';
  title: string;
  /** @see ToolEditConfirmationDetails.hideAlwaysAllow （意味は左記を参照） */
  hideAlwaysAllow?: boolean;
  plan: string;
  /** The approval mode that was active before entering plan mode (for display in the UI). （プランモードに入る前に有効だった承認モード（UI 表示用）。） */
  prePlanMode?: string;
  onConfirm: (
    outcome: ToolConfirmationOutcome,
    payload?: ToolConfirmationPayload,
  ) => Promise<void>;
}

export interface ToolAskUserQuestionConfirmationDetails {
  type: 'ask_user_question';
  title: string;
  questions: Array<{
    question: string;
    header: string;
    options: Array<{
      label: string;
      description: string;
    }>;
    multiSelect?: boolean;
  }>;
  metadata?: {
    source?: string;
  };
  onConfirm: (
    outcome: ToolConfirmationOutcome,
    payload?: ToolConfirmationPayload,
  ) => Promise<void>;
}

/**
 * TODO:
 * 1. support explicit denied outcome
 * 2. support proceed with modified input
 *
 * 日本語
 * TODO:
 * 1. 明示的な拒否（denied）の結果をサポートする
 * 2. 修正した入力での続行をサポートする
 * 【補足】確認ダイアログでユーザーが選べる結果の列挙型。TypeScript の文字列 enum は、各メンバーが
 * 実行時に文字列値を持つ（Java の enum と違いメソッドは持てない）。
 */
export enum ToolConfirmationOutcome {
  ProceedOnce = 'proceed_once',
  /** Approve this call once and change the runtime session to Default mode. （この呼び出しを 1 回だけ承認し、実行中のセッションを Default モードに切り替える。） */
  ProceedOnceAndSwitchToDefault = 'proceed_once_and_switch_to_default',
  ProceedAlways = 'proceed_always',
  /** @deprecated Use ProceedAlwaysProject or ProceedAlwaysUser instead. （非推奨。代わりに ProceedAlwaysProject か ProceedAlwaysUser を使う。） */
  ProceedAlwaysServer = 'proceed_always_server',
  /** @deprecated Use ProceedAlwaysProject or ProceedAlwaysUser instead. （非推奨。代わりに ProceedAlwaysProject か ProceedAlwaysUser を使う。） */
  ProceedAlwaysTool = 'proceed_always_tool',
  /** Persist the permission rule to the project settings (workspace scope). （権限ルールをプロジェクト設定（ワークスペーススコープ）に永続化する。） */
  ProceedAlwaysProject = 'proceed_always_project',
  /** Persist the permission rule to the user settings (user scope). （権限ルールをユーザー設定（ユーザースコープ）に永続化する。） */
  ProceedAlwaysUser = 'proceed_always_user',
  ModifyWithEditor = 'modify_with_editor',
  /** Restore the approval mode that was active before entering plan mode. （プランモードに入る前に有効だった承認モードに戻す。） */
  RestorePrevious = 'restore_previous',
  Cancel = 'cancel',
}

// 【補足】ツールの種類。権限判定、副作用の有無（下の MUTATOR_KINDS）、並列実行可否
// （下の CONCURRENCY_SAFE_KINDS）などの判断に使う。
export enum Kind {
  Read = 'read',
  Edit = 'edit',
  Delete = 'delete',
  Move = 'move',
  Search = 'search',
  Execute = 'execute',
  Think = 'think',
  Fetch = 'fetch',
  Agent = 'agent',
  Other = 'other',
}

// Function kinds that have side effects
// 副作用を持つ関数（ツール）の種類
export const MUTATOR_KINDS: Kind[] = [
  Kind.Edit,
  Kind.Delete,
  Kind.Move,
  Kind.Execute,
] as const;

/**
 * Tool kinds that are safe to execute concurrently (pure reads, no writes).
 * Kind.Think is excluded because some Think tools write to disk
 * (e.g., save_memory, todo_write).
 *
 * 日本語
 * 並行実行しても安全なツールの種類（純粋な読み取りで、書き込みなし）。Kind.Think は、一部の Think ツールが
 * ディスクに書き込む（例: save_memory、todo_write）ため除外している。
 * 【補足】packages/core/src/core/coreToolScheduler.ts が、同一バッチ内の複数ツール呼び出しを
 * 並列実行してよいかの判断に使う（`CONCURRENCY_SAFE_KINDS.has(kind)`）。
 */
export const CONCURRENCY_SAFE_KINDS: ReadonlySet<Kind> = new Set([
  Kind.Read,
  Kind.Search,
  Kind.Fetch,
]);

// 【補足】ツールが影響するファイル位置（toolLocations() の戻り値）。
export interface ToolLocation {
  // Absolute path to the file
  // ファイルへの絶対パス
  path: string;
  // Which line (if known)
  // 何行目か（分かる場合）
  line?: number;
}
