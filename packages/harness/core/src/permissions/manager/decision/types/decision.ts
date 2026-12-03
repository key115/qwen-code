/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 跨模块边界的数据结构。两条原则：
// 1. 词汇表封闭（mode/kind/behavior/source 取值写死），“为什么”的载荷开放
//    （TReason 归宿主，本包只搬运）。
// 2. 不感知具体工具：规则只按工具名筛选，内容是否命中由宿主的自检判断。
//
// 日本語
// モジュール境界をまたぐデータ構造。2 つの原則:
// 1. 語彙は閉じる（mode/kind/behavior/source の取りうる値は固定）が、「なぜ」を表すペイロードは開く
//    （TReason はホストが決める型で、このパッケージは運ぶだけ）。
// 2. 具体的なツールを知らない: ルールはツール名だけで絞り込み、内容が一致するかはホストのチェッカーが判断する。
//
// 【補足】このファイルの役割: 権限判定モジュールの中心となる型定義（モード・ルール・判定結果）。
// decision/index.ts 経由で権限まわりのほぼ全ファイル（session-permission-manager.ts, tool-check.ts,
// ask-handler.ts など）から参照される。ジェネリクスの TReason/TExtra/TSuggestion はホスト側
// （tools/tool-checkers/checker-reasons.ts）で具体型が与えられる。

// 模式词表统一由本包持有，值为落盘/上报用的 camelCase 字符串。
// Default=写入/执行先询问；AcceptEdits=编辑预放行；Auto=宿主分类后拿不准才问；
// DontAsk=不弹窗、原本要问的直接拒绝；Yolo=全放行，deny 也不拦。
// モード名の語彙はこのパッケージが一元管理し、値は保存/報告に使う camelCase 文字列。
// Default=書き込み/実行の前に確認; AcceptEdits=編集は事前に許可; Auto=ホストの分類器で判定し、確信が持てないときだけ確認;
// DontAsk=確認ダイアログを出さず、本来確認するものは直接拒否; Yolo=すべて許可し、deny でも止めない。
// 【補足】【注意: 実装との差異】「Yolo は deny でも止めない」とあるが、他ファイル（rule-precedence.ts の
// isBypassImmune、managed ルール等）では yolo でも拒否されるケースがある【推測】。
// 【補足】`as const` を付けると各値がリテラル型（'default' など）として固定され、読み取り専用になる。
// Java の enum の代わりに、オブジェクト + as const + 下の型定義で「列挙型」を表す TypeScript の定番パターン。
export const PermissionModes = {
  Default: 'default',
  AcceptEdits: 'acceptEdits',
  Auto: 'auto',
  DontAsk: 'dontAsk',
  Yolo: 'yolo',
} as const;

// 【補足】PermissionModes の値の型を取り出したユニオン型: 'default' | 'acceptEdits' | 'auto' | 'dontAsk' | 'yolo'。
// typeof X[keyof typeof X] は「オブジェクト X のすべての値の型」を意味する。
export type PermissionMode =
  (typeof PermissionModes)[keyof typeof PermissionModes];

// 仅声明顺序，不是强弱排序。
// 宣言順にすぎず、強さの順序ではない。
export const PERMISSION_MODES: readonly PermissionMode[] = [
  PermissionModes.Default,
  PermissionModes.AcceptEdits,
  PermissionModes.Auto,
  PermissionModes.DontAsk,
  PermissionModes.Yolo,
] as const;

// 兼容存量配置的旧拼写。
// 既存の設定と互換を保つための旧表記（例: bypassPermissions → yolo）。
const PERMISSION_MODE_ALIASES: Readonly<Record<string, PermissionMode>> = {
  bypassPermissions: PermissionModes.Yolo,
  accepting_edits: PermissionModes.AcceptEdits,
};

// 认不出返回 undefined，降级还是拒绝由调用方决定。
// 認識できなければ undefined を返す。既定値に落とすか拒否するかは呼び出し側が決める。
export function normalizePermissionMode(
  value: string,
): PermissionMode | undefined {
  if ((PERMISSION_MODES as readonly string[]).includes(value)) {
    return value as PermissionMode;
  }
  return PERMISSION_MODE_ALIASES[value];
}

// 模式判断统一入口：宿主一律用这些谓词，不做字面量比较——
// 词表在这里，判断也在这里，词表演进时漏改会编译失败。
// モード判定の統一窓口: ホストは常にこれらの述語関数を使い、文字列リテラルで比較しない —
// 語彙もここ、判定もここにあるので、語彙が変わったときの修正漏れはコンパイルエラーになる。
export function isDefaultMode(mode: PermissionMode): boolean {
  return mode === PermissionModes.Default;
}

export function isAcceptEditsMode(mode: PermissionMode): boolean {
  return mode === PermissionModes.AcceptEdits;
}

export function isAutoMode(mode: PermissionMode): boolean {
  return mode === PermissionModes.Auto;
}

export function isDontAskMode(mode: PermissionMode): boolean {
  return mode === PermissionModes.DontAsk;
}

export function isYoloMode(mode: PermissionMode): boolean {
  return mode === PermissionModes.Yolo;
}

// 【補足】ルールの挙動: 許可 / 拒否 / 確認。文字列リテラルのユニオン型で、これ以外の値は代入できない。
export type PermissionBehavior = 'allow' | 'deny' | 'ask';

// 来源只用于署名和决定“记住授权”写到哪个文件，不影响优先级。
// 出所は、帰属表示と「許可を記憶」をどのファイルに書くかを決めるためだけに使い、優先順位には影響しない。
// 【補足】userSettings=~/.qwen/settings.json、projectSettings=プロジェクトの .qwen/settings.json、
// localSettings=ローカル（共有しない）設定、flagSettings=フラグ指定の設定、policySettings=管理者ポリシー、
// cliArg=CLI 引数、command=スラッシュコマンド等、session=このセッション限り【推測を含む】。
export type PermissionRuleSource =
  | 'userSettings'
  | 'projectSettings'
  | 'localSettings'
  | 'flagSettings'
  | 'policySettings'
  | 'cliArg'
  | 'command'
  | 'session';

// ruleContent 是括号内原文，本包不解释。
// ruleContent は括弧内の原文で、このパッケージは解釈しない。
export type PermissionRuleValue = {
  toolName: string;
  ruleContent?: string;
};

export type PermissionRule = {
  source: PermissionRuleSource;
  ruleBehavior: PermissionBehavior;
  ruleValue: PermissionRuleValue;
};

// 【補足】出所ごとのルール文字列配列。`[S in PermissionRuleSource]?` は Mapped Type で、
// ユニオンの各値をキーに持つオブジェクト型を自動生成する（すべて省略可能）。
export type PermissionRulesBySource = {
  [S in PermissionRuleSource]?: string[];
};

export type PermissionRules = {
  allow: PermissionRulesBySource;
  deny: PermissionRulesBySource;
  ask: PermissionRulesBySource;
};

// 某工具名下的规则，按粒度×行为×来源索引：toolLevel=无内容规则，
// toolDetailLevel=带内容规则。只出现确有规则的来源。
// あるツール名に該当するルールを、粒度 × 挙動 × 出所 で索引付けしたもの: toolLevel=内容なしのルール、
// toolDetailLevel=内容付きのルール。実際にルールがある出所だけが現れる。
export interface RulesForTool {
  toolLevel: {
    allow: PermissionRulesBySourceForTool;
    deny: PermissionRulesBySourceForTool;
    ask: PermissionRulesBySourceForTool;
  };
  toolDetailLevel: {
    allow: PermissionRulesBySourceForTool;
    deny: PermissionRulesBySourceForTool;
    ask: PermissionRulesBySourceForTool;
  };
}

export type PermissionRulesBySourceForTool = Partial<
  Record<PermissionRuleSource, readonly PermissionRule[]>
>;

// 【補足】権限判定への入力 = 1 回のツール呼び出し。toolUseId はモデルが付けた呼び出し ID、
// agentId はサブエージェントからの呼び出しの場合に設定される。
export type PermissionRequest = {
  toolName: string;
  input: Record<string, unknown>;
  toolUseId: string;
  agentId?: string;
  signal?: AbortSignal;
};

// 宿主 PreToolUse hook 已给出的裁决。组件只透传不解释：优先级编排、
// deny 短路、ask 折叠全部是宿主的事。
// ホストの PreToolUse フックが既に出した裁定。コンポーネントは解釈せずに通すだけ: 優先順位の組み立て、
// deny による短絡、ask の畳み込みはすべてホストの責務。
export interface PreToolUseHookVerdict {
  behavior: PermissionBehavior;
  message?: string;
  reason?: string;
}

export type DecisionKind = 'allow' | 'ask' | 'deny';

// 模块先跑自检，自检给 ask 才交给 handler；handler 必须给终局，
// 所以模块对外永远不返回 ask 决定。
// モジュールはまずツールのチェック（toolCheck）を実行し、それが ask を返したときだけハンドラーに渡す。
// ハンドラーは最終結論を出さなければならないので、モジュールが外に ask の判定を返すことは決してない。
// 【補足】【注意: 実装との差異】DecisionKind には 'ask' が含まれており、型の上では ask が返りうる形になっている。
export type StageKind = 'toolCheck' | 'ask';

// ask 阶段怎么落定的——就是 handler 交回来那一态，不另立词表。check-task 把
// handleResult.kind 直接传进来，所以 AskHandleResult 增态会在这里编译失败。
// 没有 handler 可问时不存在这一项（见 PermissionDecision.settlement）。
// ask 段階がどう決着したか — ハンドラーが返した状態そのもので、別の語彙は作らない。check-task は
// handleResult.kind を直接渡すので、AskHandleResult に状態が増えるとここでコンパイルエラーになる。
// 尋ねるハンドラーがない場合、この項目は存在しない（PermissionDecision.settlement を参照）。
export type AskSettlementKind = 'approved' | 'rejected' | 'aborted';

// 三选一，没有不表态。TReason 仅在 ask 分支必填（宿主要渲染的文案）；
// TExtra 契约见 tool-check.ts；TSuggestion 是工具与宿主间的不透明约定。
// 三択で、「態度保留」はない。TReason は ask 分岐でだけ必須（ホストが表示する文言）。
// TExtra の契約は tool-check.ts を参照。TSuggestion はツールとホストの間の不透明な取り決め。
// 【補足】kind で分岐する判別可能ユニオン（discriminated union）。`if (r.kind === 'ask')` の中では
// TypeScript が自動的に reason/suggestions を持つ型に絞り込む（Java の sealed interface + パターンマッチに近い）。
export type ToolCheckResult<
  TReason = unknown,
  TExtra = unknown,
  TSuggestion = unknown,
> =
  | { kind: 'allow'; extra?: TExtra }
  | { kind: 'ask'; reason: TReason; extra?: TExtra; suggestions?: TSuggestion[] }
  | { kind: 'deny'; extra?: TExtra };

// 模块唯一输出，各消费方（展示/埋点/协议）自行投影。
// モジュールの唯一の出力。各消費者（表示・計測・プロトコル）がそれぞれ必要な形に投影する。
export interface PermissionDecision<TReason = unknown> {
  kind: DecisionKind;
  decidedBy: StageKind;
  // 首次自检的询问文案，仅 ask 阶段跑过时存在。
  // 最初のチェックが出した確認文言。ask 段階が実行された場合だけ存在する。
  reason?: TReason;
  // 拒绝方措辞，与 reason 独立并存，宿主可并进给模型看的内容。
  // 拒否した側の文言。reason とは独立に並存し、ホストはモデルに見せる内容に含めることができる。
  denialMessage?: string;
  // ask 阶段怎么落定的。字段存在 ⟺ 真的问过 handler（handler 抛异常算 aborted）；
  // 于是 decidedBy==='ask' 却没有这一项，就是没有 handler 可问的 fail-closed。
  // 与 kind 独立：批准时改过参数、改后又过不了自检，是 settlement='approved' 配 kind='deny'。
  // ask 段階がどう決着したか。このフィールドがある ⟺ 実際にハンドラーに尋ねた（ハンドラーの例外は aborted 扱い）。
  // したがって decidedBy==='ask' なのにこの項目がないのは、尋ねるハンドラーがなく安全側に拒否した（fail-closed）ケース。
  // kind とは独立: 承認時に引数を変更し、変更後の入力がチェックを通らなければ settlement='approved' かつ kind='deny' になる。
  settlement?: AskSettlementKind;

  toolName: string;
  input: Record<string, unknown>;
  suggestions?: unknown[];

  toolCheck: ToolCheckResult<TReason>;
  // 配置变更重跑的结果，按时间排列。
  // 設定変更による再実行の結果を時系列に並べたもの。
  history: Array<ToolCheckResult<TReason>>;
  // 阶段轨迹；组件只记录自己的阶段，宿主侧分层（如 hook）自行叠加。
  // 段階の軌跡。コンポーネントは自分の段階だけを記録し、ホスト側の層（フック等）は自分で追加する。
  stages: DecisionStage[];

  toolUseId: string;
}

// 【補足】判定の 1 段階分の記録: toolCheck（最初のチェック）/ recheck（設定変更による再チェック）/ ask（確認）。
export interface DecisionStage {
  stage: 'toolCheck' | 'recheck' | 'ask';
  verdict: DecisionKind;
}
