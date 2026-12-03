/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション単位の権限マネージャー（session-permission-manager.ts）と
// プロセス単位の PermissionManager（permission-manager.ts）が使う型をまとめて定義する。
// 主な型:
// - Scene: 判定の場面（main=通常、probe=内部読み取りの事前確認、fork:xxx=フォークした会話 など）
// - PermissionContext: check() 呼び出しごとの文脈（モード・ルールの上書き、確認ダイアログを出せるか等）
// - ManagedPolicy: 企業ポリシーのインターフェース（実装は managed-policy.ts）
// - SessionPermissionOptions: SessionPermissionManager の生成オプション
// - PermissionModeDefinition: 各モード（default/yolo 等）が ask をどう解決するかの定義
import type {
  AskHandleContext,
  AskHandleResult,
  PermissionMode,
  PermissionRequest,
  PermissionRules,
  PreToolUseHookVerdict,
} from './decision/index.js';
import type {
  HostToolChecker,
  ToolPermissionResult,
} from '../../tools/tool-checkers/rule-precedence.js';
import type { ToolPermissionReason } from '../../tools/tool-checkers/checker-reasons.js';
import type { SessionMcpManager } from '../../mcp/sessionMcpManager/sessionMcpManager.js';
import type { LazyMcpToolEntry } from '../../mcp/sessionMcpManager/types.js';
import type { SkillCheckerDeps } from '../../tools/tool-checkers/content-checkers.js';
import type { ToolCheckContext } from './decision/index.js';
import type { AutoModeUserConfig } from '../permission-modes/auto/classifier.js';
import type { AutoSessionJudges } from '../permission-modes/auto/auto-judge.js';
import type {
  EditableSettingSource,
  PermissionsSettingsJson,
} from '../settings/permissionsLoader.js';

// 【補足】`fork:${string}` はテンプレートリテラル型で「'fork:' で始まる任意の文字列」を表す。
// `(string & {})` は任意の文字列も許しつつ、エディタの補完候補に 'main' 等のリテラルを残すための定番テクニック。
export type Scene = 'main' | 'probe' | `fork:${string}` | (string & {});

export type Checker = HostToolChecker;

// 【補足】場面とツール名からチェッカーを返す関数。該当なしなら undefined。
export type CheckerFactory = (
  scene: Scene,
  toolName: string,
) => Checker | undefined;

// 【補足】スキル（Skill、手順書やツール許可を束ねた拡張）に関する判定ルール。
// grants: スキルが許可したツールパターン、disabled: 無効化されたスキル名、safeProperties: 安全な性質だけを持つスキル名。
export interface SkillRules {
  readonly grants?: readonly string[];
  readonly disabled?: ReadonlySet<string>;
  readonly safeProperties?: ReadonlySet<string>;
}

export interface CheckRequest extends PermissionRequest {
  readonly preToolUseHookVerdict?: PreToolUseHookVerdict;
}

// 【補足】check() 呼び出しごとの文脈。canPrompt=false ならユーザー確認を出さず、ask は deny に収束する
// （file-read.ts の内部読み取り判定などで使用）。messages は Auto 分類器に渡す会話履歴。
export interface PermissionContext {
  readonly agentId?: string;
  readonly scene?: Scene;
  readonly mode?: PermissionMode;
  readonly rules?: PermissionRules;
  readonly additionalRules?: PermissionRules;
  readonly additionalDirectories?: readonly string[];
  readonly skillRules?: SkillRules;
  readonly messages?: readonly unknown[];
  readonly canPrompt?: boolean;
}

// 【補足】モードが使えるかの判定結果（ok=false なら reason/message に理由）。
export interface ModeGate {
  readonly ok: boolean;
  readonly reason?: string;
  readonly message?: string;
}

export interface ModeListing {
  readonly mode: PermissionMode;
  readonly available: boolean;
  readonly reason?: string;
}

// 【補足】モード変更の結果。recheckPending/resolvePending は、確認待ちの ask を再チェック/解決する必要があるかを示す【推測】。
export interface ModeChangeResult {
  readonly previous: PermissionMode;
  readonly current: PermissionMode;
  readonly recheckPending: boolean;
  readonly resolvePending: boolean;
}

// 【補足】CLI フラグ（--approval-mode、--allowed-tools 等）由来の初期設定【推測】。
export interface FlagSettings {
  readonly initialMode: PermissionMode;
  readonly rules: PermissionRules;
  readonly additionalDirectories: readonly string[];
}

export interface ManagedPolicy {
  /** 判定前等待首次读取结束；静态策略无需实现。 （判定前に初回読み込みの完了を待つ。静的なポリシーは実装不要） */
  whenReady?(): Promise<void>;
  /** 当前托管规则；每次判定读取。 （現在の管理ルール。判定のたびに読む） */
  getRules(): PermissionRules;
  /** 模式被托管策略禁用时返回限制，未禁用返回 undefined。 （モードが管理ポリシーで禁止されていれば制限情報を、禁止されていなければ undefined を返す） */
  getModeRestriction(
    mode: PermissionMode,
  ): { readonly message?: string } | undefined;
  /** 释放策略自身的监听或轮询。 （ポリシー自身の監視やポーリングを解放する） */
  dispose(): void;
  /** 策略内容变化通知；没有变更通道的实现可以不提供。 （ポリシー内容の変更通知。変更を知る手段がない実装は提供しなくてよい） */
  subscribe?(listener: () => void): () => void;
}

// 【補足】SessionPermissionManager のコンストラクタ引数。PermissionManager.createSessionPermissionManager（permission-manager.ts）
// がプロセス共通の部品（分類器・チェッカー表・モード定義）とセッション固有の値（ID・作業ディレクトリ等）を詰めて渡す。
// 値ではなく関数（getXxx）で渡しているものは、判定のたびに最新値を読むため。
export interface SessionPermissionOptions {
  /** 进程级 Auto 分类器；会话只借视图，不持有判定资源。 （プロセス単位の Auto 分類器。セッションはビューを借りるだけで、判定資源は持たない） */
  readonly autoClassifier: import('../permission-modes/auto/auto-classifier.js').AutoClassifier;
  /** 策略内容的更新由策略对象自己维护；会话只读当前快照。 （ポリシー内容の更新はポリシーオブジェクト自身が管理する。セッションは現在のスナップショットを読むだけ） */
  readonly managedPolicy: ManagedPolicy;
  /** 会话身份实时读取；resume / 切换会话后自动跟随。 （セッション ID をその都度読む。resume やセッション切り替え後も自動で追従する） */
  readonly getSessionId: () => string;
  /** 会话当前工作目录；每次判定实时读取，Worktree 切换后自动跟随。 （セッションの現在の作業ディレクトリ。判定のたびに読み、Worktree 切り替え後も自動で追従する） */
  readonly getWorkingDir: () => string;
  readonly getInternalPaths?: (cwd: string) => ToolCheckContext['internalPaths'];
  readonly rules: PermissionRules;
  readonly modes: Record<PermissionMode, PermissionModeDefinition>;
  readonly askHandler?: AskHandler;
  readonly getChecker: CheckerFactory;
  /** 进程级 manager 维护的场景 checker 表；会话只读同一份，不自行组装。 （プロセス単位の manager が管理する場面ごとのチェッカー表。セッションは同じものを読むだけで、自分では組み立てない） */
  readonly sceneCheckers?: ReadonlyMap<
    Scene,
    ReadonlyMap<string, HostToolChecker>
  >;
  readonly sessionMcpManager?: SessionMcpManager;
  readonly getMcpServerPermissionAliases?: (
    serverName: string,
  ) => readonly string[];
  /** 为直接注册的 MCP 工具构造 checker；会话按 MCP 工具表变化实时同步。 （直接登録された MCP ツール用のチェッカーを作る。セッションは MCP ツール表の変化にリアルタイムで同期する） */
  readonly createMcpToolChecker?: (entry: LazyMcpToolEntry) => HostToolChecker;
  /** 宿主注入的旧工具名别名表；组件不内置任何宿主的表。 （ホストが注入する旧ツール名の別名表。コンポーネントはどのホストの表も内蔵しない） */
  readonly toolNameAliases?: Record<string, string>;
  /** 会话的 SkillManager 视图；Skill checker 的会话依赖从这里读。 （セッションの SkillManager のビュー。Skill チェッカーはセッション依存の情報をここから読む） */
  readonly skill?: SkillCheckerDeps;
  /** 创建绑定当前会话请求能力的审批 Judge。 （現在のセッションのリクエスト能力に紐付いた承認用 Judge（判定器）を作る） */
  readonly createSessionJudges?: () => AutoSessionJudges;
  /** 用户全局 autoMode 规则（每次判定读取）。 （ユーザー全体の autoMode ルール。判定のたびに読む） */
  readonly autoModeUserConfig?: () => AutoModeUserConfig | undefined;
  /** shadow judge 对比结果上报；由宿主注入。 （shadow judge の比較結果の報告。ホストが注入する） */
  // 【補足】【注意: 実装との差異】上の JSDoc に対応するフィールドが存在しない（削除後にコメントだけ残っている）。

  /** 用户全局 memory 作为 classifier 的常驻指令。 （ユーザー全体のメモリを分類器の常駐指示として使う） */
  readonly autoModeUserInstructions?: () => string | undefined;
  /** 权限设置读写；由宿主按会话注入，读写都经 SettingsService 的会话投影。 （権限設定の読み書き。ホストがセッションごとに注入し、読み書きとも SettingsService のセッション投影を経由する） */
  readonly permissionSettings?: {
    getSettingsForSource(
      source: EditableSettingSource,
    ): PermissionsSettingsJson | null;
    mutateSettingsForSource(
      source: EditableSettingSource,
      mutation: (data: PermissionsSettingsJson) => boolean,
    ): { error?: Error };
  };

  /** 会话设置来源的模式限制；全局托管限制已在 modes.isAvailable 里。 （セッション設定由来のモード制限。グローバルな管理制限は既に modes.isAvailable に含まれている） */
  readonly getSessionModeRestriction?: (
    mode: PermissionMode,
  ) => string | undefined;
  readonly initialMode: PermissionMode;
  readonly directories: {
    readonly additional: readonly string[];
  };
  /** 会话的 transcript 与工具表；每次判定随会话配置传给分类器。 （セッションの会話履歴とツール表。判定のたびにセッション設定と共に分類器へ渡す） */
  readonly classifierInputs?: import('../permission-modes/auto/auto-classifier.js').SessionClassifierInputs;
}

// 【補足】セッション単位の確認ハンドラー。decision/types/options.ts の関数型 AskHandler とは別物で、
// こちらは sessionId を受け取るオブジェクト形式（SessionPermissionManager が呼ぶ）。
export interface AskHandler {
  handleAsk(
    sessionId: string,
    ask: AskHandleContext<ToolPermissionReason, unknown, unknown>,
  ): Promise<AskHandleResult>;
}

// 【補足】モード定義（PermissionModeDefinition.resolve）が ask を解決するときに受け取る文脈。
export interface ModeResolveContext {
  readonly mode: PermissionMode;
  readonly toolName: string;
  readonly input: Record<string, unknown>;
  readonly agentId?: string;
  readonly rules: PermissionRules;
  readonly skillRules?: SkillRules;
  readonly messages?: readonly unknown[];
  readonly signal?: AbortSignal;
  /** 本次判定的原始工具上下文；Auto 分类器需要其中的事实。 （今回の判定の元のツール文脈。Auto 分類器はその中の事実を必要とする） */
  readonly toolCheckContext?: ToolCheckContext<ToolPermissionReason>;
  /** AcceptEdits 覆盖的文件编辑工具；checker 注册期声明的性质。 （AcceptEdits モードの対象となるファイル編集ツールか。チェッカー登録時に宣言される性質） */
  readonly coveredByAcceptEdits?: boolean;
  /** Auto 授权分类器的会话视图；由 ToolCheck 按 agentId 注入。 （Auto 認可分類器のセッションビュー。ToolCheck が agentId ごとに注入する） */
  readonly autoClassifier?: import('./decision/index.js').AutoClassifierView<ToolPermissionReason>;
  /** 本次判定的会话级 auto 配置；分类器不持有会话对象。 （今回の判定のセッション単位の auto 設定。分類器はセッションオブジェクトを保持しない） */
  readonly autoSession?: import('../permission-modes/auto/auto-classifier.js').AutoClassifierSession;
}

// 【補足】1 つのモードの振る舞い。resolve: チェッカーが ask を返したとき、このモードでは最終的に
// allow/deny/ask のどれにするか（例: yolo → allow、dontAsk → deny、default → ask のまま）。
// isAvailable: このモードが現在使えるか（管理ポリシーで禁止されていないか等）。
export interface PermissionModeDefinition {
  resolve(
    ask: Extract<ToolPermissionResult, { kind: 'ask' }>,
    ctx: ModeResolveContext,
  ): ToolPermissionResult | Promise<ToolPermissionResult>;

  isAvailable(): ModeGate;
}
