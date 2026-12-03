/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 工具自检契约。工具不依赖本包；模块只调用装配时注入的校验表，依赖单向。
// ツール自己チェックの契約。ツールはこのパッケージに依存しない。モジュールは組み立て時に注入された
// チェック表を呼ぶだけで、依存は一方向。
// 【補足】このファイルの役割: 各ツールの権限チェッカー（ToolPermissionChecker）のインターフェースと、
// チェッカーに渡される文脈（ToolCheckContext）の型を定義する。チェッカーの実装は
// packages/harness/core/src/tools/tool-checkers/ 配下（read-checker.ts、mcp-checker.ts など）にある。

import type {
  PermissionMode,
  PermissionRules,
  PreToolUseHookVerdict,
  RulesForTool,
  ToolCheckResult,
} from './decision.js';
import type { SkillCheckerDeps } from '../../../../tools/tool-checkers/content-checkers.js';
import type { SkillRules } from '../../types.js';

/** Resolved locations only; omitted fields grant no exemption. （解決済みの場所だけを持つ。省略されたフィールドは免除を与えない） */
// 【補足】内部パス（プロジェクトの .qwen、~/.qwen、一時ディレクトリ、計画ファイル、メモリ等）の一覧。
// ここに含まれるパスへの読み書きは、作業ディレクトリ外でも特別扱いで許可されうる【推測】。
export interface InternalPathContext {
  readonly projectConfigDir?: string;
  readonly userConfigDir?: string;
  readonly projectStorageDir?: string;
  readonly projectTempDir?: string;
  /** Resolve only the config root, never symlinks inside the project tree. （設定ルートだけを解決し、プロジェクトツリー内のシンボリックリンクは決して解決しない） */
  readonly realProjectTempDir?: string;
  readonly taskOutputDir?: string;
  readonly pastedImageDir?: string;
  readonly inboundUploadDir?: string;
  readonly plansDir?: string;
  readonly autoMemoryDirs?: readonly string[];
  readonly agentMemoryDirs?: readonly string[];
  readonly mcpOutputDirName?: string;
}

/**
 * 工具对自身调用的意见，三选一，没有跳过——校验器必须表态。
 *
 * TExtra 是工具递给自己的草稿区，四条约定靠契约不靠类型：
 * 1. 只有生产者读；2. 不带权限语义（结果只看 kind）；3. 不带展示文案（那是 reason）；
 * 4. 生命周期只有一个 toolUseId。
 *
 * 抛异常的自检降级为 deny（fail-closed）。
 *
 * 日本語
 * ツールが自分への呼び出しについて出す意見。三択でスキップはない — チェッカーは必ず態度を示す。
 *
 * TExtra はツールが自分宛てに渡す下書き領域で、4 つの取り決めは型ではなく契約で守る:
 * 1. 生成した本人だけが読む。2. 権限の意味を持たない（結果は kind だけで決まる）。
 * 3. 表示用の文言を持たない（それは reason の役目）。4. 寿命は 1 つの toolUseId の間だけ。
 *
 * 例外を投げた自己チェックは deny に格下げされる（fail-closed）。
 * 【補足】check の戻り値は同期値でも Promise でもよい（`T | Promise<T>`）。呼び出し側は await で両方を扱える。
 */
export interface ToolPermissionChecker<
  TReason = unknown,
  TExtra = unknown,
  TSuggestion = unknown,
> {
  check(
    input: Record<string, unknown>,
    ctx: ToolCheckContext<TReason>,
  ):
    | ToolCheckResult<TReason, TExtra, TSuggestion>
    | Promise<ToolCheckResult<TReason, TExtra, TSuggestion>>;
}

// 只读视图，每次调用（含重跑）新建一份，携带判定所依据的配置快照。
// 読み取り専用のビュー。呼び出しごと（再実行を含む）に新しく作られ、判定の根拠となる設定のスナップショットを持つ。
// oxlint-disable-next-line no-unused-vars
export interface ToolCheckContext<TReason = unknown> {
  readonly internalPaths?: InternalPathContext;
  readonly mode: PermissionMode;
  readonly rules: PermissionRules;
  readonly cwd: string;
  readonly additionalDirectories: string[];
  // 宿主 PreToolUse hook 裁决，只读透传；组件不读取、不据此判定。
  // ホストの PreToolUse フックの裁定。読み取り専用で渡すだけで、コンポーネント自身は読まず、これで判定もしない。
  readonly preToolUseHookVerdict?: PreToolUseHookVerdict;
  readonly rulesForTool: RulesForTool;
  /** 当前被判定调用的工具名；跨工具复用的路径检查据此区分归属。 （判定中の呼び出しのツール名。複数ツールで共用するパスチェックが、どのツールの呼び出しかを区別するのに使う） */
  readonly toolName?: string;
  readonly toolUseId: string;
  readonly agentId?: string;
  readonly signal?: AbortSignal;
  /** 会话 Skill 视图；Skill checker 的会话依赖从这里读。 （セッションのスキルのビュー。Skill チェッカーはセッション依存の情報をここから読む） */
  readonly skill?: SkillCheckerDeps;
  /** 本次判定的技能规则覆盖；来自 PermissionContext。 （今回の判定に対するスキルのルール上書き。PermissionContext から来る） */
  readonly skillRules?: SkillRules;
  /** 会话模式层：原始 checker 给出 ask 后由会话解析成最终结论。 （セッションのモード層: 元のチェッカーが ask を出した後、セッションが最終結論に解決する） */
  // 【補足】例: yolo モードなら ask を allow に、dontAsk なら deny に変換する。Extract<Union, {kind:'ask'}> は
  // ユニオン型から kind が 'ask' のメンバーだけを取り出すユーティリティ型。
  readonly resolveAsk?: (
    ask: Extract<ToolCheckResult<TReason>, { kind: 'ask' }>,
  ) => ToolCheckResult<TReason> | Promise<ToolCheckResult<TReason>>;
  /** 本会话当前可用的 MCP 工具视图；lazy 模式下与分发器同一份索引。 （このセッションで現在使える MCP ツールのビュー。lazy モードではディスパッチャと同じインデックス） */
  readonly isMcpToolKnown?: (qualifiedName: string) => boolean;
  readonly getMcpServerPermissionAliases?: (
    serverName: string,
  ) => readonly string[];
  /** Auto 模式授权分类器的会话视图；按本次调用的 agentId 绑定。 （Auto モードの認可分類器のセッションビュー。今回の呼び出しの agentId に紐付けられる） */
  readonly autoClassifier?: AutoClassifierView<TReason>;
}

// 【補足】Auto モードで、LLM 分類器に「このツール呼び出しを許可してよいか」を判定させる窓口。
// ask になった呼び出しについて、会話履歴（messages）などを材料に allow/deny/ask のいずれかを返す。
export interface AutoClassifierView<TReason = unknown> {
  classify(
    facts: { toolName: string },
    input: Record<string, unknown>,
    toolCheckContext: ToolCheckContext<TReason>,
    ask: Extract<ToolCheckResult<TReason>, { kind: 'ask' }>,
    messages?: readonly unknown[],
    session?: import('../../../permission-modes/auto/auto-classifier.js').AutoClassifierSession,
  ): Promise<ToolCheckResult<TReason>>;
}
