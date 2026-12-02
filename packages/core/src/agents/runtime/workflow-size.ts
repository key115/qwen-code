/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview How big a dynamic workflow should be, and when a running one is
 * big enough to flag.
 *
 * Two surfaces read this, and both have to agree on every number:
 *
 * - the model, which gets a guideline paragraph in the Workflow tool
 *   description (and a reminder when the user changes it mid-session), so it
 *   sizes a fan-out before writing it rather than after the user objects;
 * - the user, who gets a one-per-run "Large workflow" flag when a run
 *   schedules more agents, or projects more output tokens, than expected.
 *
 * The guideline is advisory by design. Nothing here stops a run: the hard caps
 * (agent count, wall clock, token budget) live with the runtime, and a user
 * who asked for an exhaustive sweep should get one.
 *
 * 日本語
 * 動的ワークフローの規模の目安と、実行中に大規模と判定する条件を定義します。
 * モデルとユーザーの両方で使うため、すべての数値をそろえます。モデルには Workflow ツールの説明として目安を一段落で渡し、ユーザーがセッション中に変更すると通知も渡します。これにより、ユーザーから指摘される前に、並列処理を書く段階で規模を調整できます。ユーザーには、予定したエージェント数や出力トークン数の推定値が目安を超えた場合、一回の実行につき一度だけ「Large workflow」の警告を表示します。
 * この目安は設計上、助言にとどまり、実行を止める効果はありません。エージェント数、実時間、トークン予算の強制的な上限はランタイムが管理し、ユーザーが網羅的な調査を求めた場合は続けられます。
 */

import { parsePositiveIntegerEnv } from '../../utils/env.js';

// 【補足】このファイルの役割: 動的ワークフロー（Workflow ツールでモデルが書く並列エージェント実行）の
// 「規模の目安（size guideline）」と「大規模実行の警告判定」を一か所で定義する純粋関数群。I/O は環境変数の読み取りのみ。
// 主な利用元:
// - packages/core/src/tools/workflow/workflow.ts（buildWorkflowSizeGuidelineParagraph でツール説明に目安を追記）
// - packages/cli/src/ui/utils/workflow-size-notice.ts（設定変更時に buildWorkflowSizeGuidelineChangeNotice をモデルへ通知）
// - packages/core/src/agents/runtime/workflow-runner.ts（resolveWorkflowSizeCaps で閾値を決め、実行中に evaluateWorkflowSize）
// - packages/core/src/agents/workflow-run-registry.ts（formatWorkflowSizeWarningLog）、workflow-snapshot.ts（isWorkflowSizeWarning）

// 【補足】目安の選択肢を文字列リテラルのユニオン型で表す（Java の enum に近いが、実体はただの文字列）。
export type WorkflowSizeGuideline =
  | 'unrestricted'
  | 'small'
  | 'medium'
  | 'large';

export const WORKFLOW_SIZE_GUIDELINES: readonly WorkflowSizeGuideline[] = [
  'unrestricted',
  'small',
  'medium',
  'large',
];

export const DEFAULT_WORKFLOW_SIZE_GUIDELINE: WorkflowSizeGuideline = 'medium';

/** Agents each guideline aims to stay under. `unrestricted` sends none. （各目安がエージェント数をこの値以下に抑えることを想定します。unrestricted は目安を渡しません。） */
// 【補足】`Exclude<A, 'unrestricted'>` は A から 'unrestricted' を除いた型、`Record<K, number>` は
// キー K すべてを持つオブジェクト型。これにより small/medium/large の値を書き忘れるとコンパイルエラーになる。
export const WORKFLOW_SIZE_GUIDELINE_AGENTS: Readonly<
  Record<Exclude<WorkflowSizeGuideline, 'unrestricted'>, number>
> = { small: 5, medium: 15, large: 50 };

/** The settings label the guideline text points the user at. （目安のテキストがユーザーに案内する設定項目のラベルです。） */
export const WORKFLOW_SIZE_GUIDELINE_SETTING_LABEL = 'Dynamic Workflow Size';

/** Env override for the agent threshold of the large-run warning. （大規模な実行の警告を出すエージェント数の閾値を、環境変数で上書きします。） */
export const WORKFLOW_SIZE_WARNING_AGENTS_ENV =
  'QWEN_CODE_WORKFLOW_SIZE_WARNING_AGENTS';
/** Env override for the output-token threshold of the large-run warning. （大規模な実行の警告を出す出力トークン数の閾値を、環境変数で上書きします。） */
export const WORKFLOW_SIZE_WARNING_TOKENS_ENV =
  'QWEN_CODE_WORKFLOW_SIZE_WARNING_TOKENS';

/** Agent threshold when the guideline is `unrestricted` and no env is set. （目安が unrestricted で、環境変数を指定していない場合のエージェント数の閾値です。） */
export const DEFAULT_WORKFLOW_SIZE_WARNING_AGENTS = 25;
/** Output-token threshold when no env is set. （環境変数を指定していない場合の出力トークン数の閾値です。） */
export const DEFAULT_WORKFLOW_SIZE_WARNING_TOKENS = 1_500_000;
/**
 * Output tokens assumed per agent before any agent has settled, so a fan-out
 * that queues everything up front can be flagged before it has spent much.
 * Replaced by the run's own average as soon as one agent settles.
 *
 * 日本語
 * エージェントが一件も完了していない間に、各エージェントの出力トークン数を見積もる値です。先に全件をキューに入れる並列処理でも、大きな消費が始まる前に警告できます。一件でもエージェントが完了したら、その実行自身の平均値に置き換えます。
 */
export const WORKFLOW_SIZE_TOKENS_PER_AGENT_ASSUMPTION = 70_000;

/** The guideline in effect, and whether the user chose it. （有効な目安と、それをユーザーが選んだかどうかです。） */
export interface WorkflowSizeGuidelineSetting {
  readonly size: WorkflowSizeGuideline;
  /** True when nothing was configured and the default applies. （設定されておらず、既定値を適用する場合は true です。） */
  readonly isDefault: boolean;
}

// 【補足】ユーザー定義の型ガード。戻り値型 `value is WorkflowSizeGuideline` により、true を返した分岐では
// value がその型として扱われる（Java の instanceof パターンマッチに近い）。設定値は unknown で届くため必要。
export function isWorkflowSizeGuideline(
  value: unknown,
): value is WorkflowSizeGuideline {
  return (
    typeof value === 'string' &&
    (WORKFLOW_SIZE_GUIDELINES as readonly string[]).includes(value)
  );
}

/**
 * The guideline for a raw settings value. An unset or unrecognised value is
 * the default — a typo in a settings file must not silently drop the guideline.
 *
 * 日本語
 * 設定の生の値に対応する目安です。未設定または認識できない値なら既定値を使い、設定ファイルの入力ミスでも目安を適用します。
 */
export function resolveWorkflowSizeGuidelineSetting(
  raw: unknown,
): WorkflowSizeGuidelineSetting {
  return isWorkflowSizeGuideline(raw)
    ? { size: raw, isDefault: false }
    : { size: DEFAULT_WORKFLOW_SIZE_GUIDELINE, isDefault: true };
}

// 【補足】モデル向けの英文プロンプト片「<size> — keep workflows under N agents. …」を作る。
// 「厳密な上限ではなく目安で、ユーザーが別の規模を求めればそれに従う」ことを明示している。
function guidelineSentence(
  size: Exclude<WorkflowSizeGuideline, 'unrestricted'>,
): string {
  return (
    `${size} — keep workflows under ${WORKFLOW_SIZE_GUIDELINE_AGENTS[size]} agents. ` +
    "This is a guideline, not a hard limit — follow it unless the user's prompt calls for a different scale."
  );
}

/**
 * The paragraph appended to the Workflow tool description, or `null` when the
 * guideline is `unrestricted`. The default version also tells the model where
 * the user can change it, so a model asked "why only 15 agents?" can answer.
 *
 * 日本語
 * Workflow ツールの説明に追記する一段落です。目安が unrestricted なら null です。既定値を使う場合は、ユーザーがどこで変更できるかもモデルに伝え、「なぜ 15 エージェントまでなのか」と聞かれたときに答えられるようにします。
 */
export function buildWorkflowSizeGuidelineParagraph(
  setting: WorkflowSizeGuidelineSetting,
): string | null {
  if (setting.size === 'unrestricted') return null;
  if (setting.isDefault) {
    return (
      `This session has the default workflow size guideline: ${guidelineSentence(setting.size)} ` +
      `The user can raise or remove it with "${WORKFLOW_SIZE_GUIDELINE_SETTING_LABEL}" in /settings.`
    );
  }
  return `A workflow size guideline is configured for this session: ${guidelineSentence(setting.size)}`;
}

/**
 * The reminder sent when the user changes the guideline mid-session. The tool
 * description was built at startup and still states the old value, so the
 * reminder has to say that it replaces it.
 *
 * 日本語
 * ユーザーがセッション中に目安を変えたときに送る通知です。起動時に組み立てたツールの説明には古い値が残っているため、通知でその値が置き換わったことを明示します。
 */
export function buildWorkflowSizeGuidelineChangeNotice(
  next: WorkflowSizeGuidelineSetting,
): string {
  if (next.size === 'unrestricted') {
    return 'Workflow size is now unrestricted — no size guideline applies, whatever the Workflow tool description says.';
  }
  return (
    `The workflow size guideline for this session changed: ${guidelineSentence(next.size)} ` +
    'It replaces the guideline stated in the Workflow tool description.'
  );
}

// 【補足】agentCap = エージェント数の警告閾値、tokenCap = 出力トークン数の警告閾値。
/** The thresholds a run is checked against. Resolved once per run. （実行の規模を検査するときの閾値です。実行ごとに一度だけ求めます。） */
export interface WorkflowSizeCaps {
  readonly agentCap: number;
  readonly tokenCap: number;
  /** True when `agentCap` came from the guideline rather than env or default. （agentCap が環境変数や既定値ではなく、目安から決まった場合は true です。） */
  readonly capFromGuideline: boolean;
}

// 【補足】警告閾値を決める。エージェント数の優先順は
// 1. 環境変数 QWEN_CODE_WORKFLOW_SIZE_WARNING_AGENTS（正の整数）
// 2. 目安（small=5 / medium=15 / large=50）
// 3. unrestricted のときの既定 25。
// トークン数は環境変数 QWEN_CODE_WORKFLOW_SIZE_WARNING_TOKENS か既定 150 万。
// 不正な環境変数は parsePositiveIntegerEnv が 0 を返し「未設定」扱いになる。
export function resolveWorkflowSizeCaps(
  setting: WorkflowSizeGuidelineSetting,
  env: Record<string, string | undefined> = process.env,
): WorkflowSizeCaps {
  const envAgents = parsePositiveIntegerEnv(
    env[WORKFLOW_SIZE_WARNING_AGENTS_ENV],
    0,
  );
  const envTokens = parsePositiveIntegerEnv(
    env[WORKFLOW_SIZE_WARNING_TOKENS_ENV],
    0,
  );
  const guidelineAgents =
    setting.size === 'unrestricted'
      ? undefined
      : WORKFLOW_SIZE_GUIDELINE_AGENTS[setting.size];
  const agentCap =
    envAgents > 0
      ? envAgents
      : (guidelineAgents ?? DEFAULT_WORKFLOW_SIZE_WARNING_AGENTS);
  return {
    agentCap,
    tokenCap: envTokens > 0 ? envTokens : DEFAULT_WORKFLOW_SIZE_WARNING_TOKENS,
    capFromGuideline: envAgents <= 0 && guidelineAgents !== undefined,
  };
}

/** Recorded on the run the first time it crosses a threshold. （実行が初めて閾値を超えた時点で記録します。） */
export interface WorkflowSizeWarning {
  readonly axis: 'agents' | 'tokens';
  /** Dispatches issued by the run that were not replayed from the journal. （ジャーナルから再生せず、このワークフローが実際に起動したエージェントの件数です。） */
  readonly scheduledAgents: number;
  /** Output tokens this run's agents had spent when the warning fired. （警告を出した時点までに、このワークフローのエージェントが消費した出力トークン数です。） */
  readonly totalTokens: number;
  /** `max(totalTokens, per-agent average × scheduledAgents)`. （予測出力トークン数。実消費量と「1 エージェントあたり平均 × 予定エージェント数」の大きい方です。） */
  readonly projectedTokens: number;
  readonly agentCap: number;
  readonly tokenCap: number;
  readonly capFromGuideline: boolean;
  readonly at: number;
}

// 【補足】ある時点での実行状況の標本。workflow-runner.ts の maybeWarnSize() が、エージェントの
// 起動要求がキューに入ったとき（dispatchQueued）とトークン消費が更新されたとき（budgetUpdated）に
// レジストリの dispatches から集計して作り、evaluateWorkflowSize() に渡す（cached＝ジャーナル再生分は数えない）。
export interface WorkflowSizeSample {
  /** Dispatches issued so far, excluding journal replays. （これまでに発行した実行要求の件数です。ジャーナルの再生は含みません。） */
  readonly scheduledAgents: number;
  /** Live dispatches that have settled (completed, failed or cancelled). （実際に起動し、完了、失敗、キャンセルのいずれかで終了した件数です。） */
  readonly settledAgents: number;
  /** Output tokens this run's agents have spent. （このワークフローのエージェントが消費した出力トークン数です。） */
  readonly tokensSpent: number;
}

/**
 * The warning for a run in this state, or `null` while it is within bounds.
 * The agent axis wins when both are crossed: "N agents" is the number the user
 * can act on from the prompt.
 *
 * 日本語
 * この状態の実行に対する警告です。どちらの閾値も超えていなければ null を返します。両方を超えた場合はエージェント数の警告を優先します。ユーザーがプロンプトで指定し直せる値は「N agents」だからです。
 */
export function evaluateWorkflowSize(
  sample: WorkflowSizeSample,
  caps: WorkflowSizeCaps,
  at: number = Date.now(),
): WorkflowSizeWarning | null {
  // 【補足】判定手順:
  // 1. 1 エージェントあたりの出力トークン: 終了済みがあればその平均、無ければ仮定値 7 万。
  // 2. 予測値 = max(実消費, 平均 × 予定エージェント数)。
  // 3. エージェント数が閾値超え → 'agents'、そうでなく実消費か予測値が閾値超え → 'tokens'、どちらでもなければ null。
  // 例: 30 エージェント予定・未完了・閾値 15 → 'agents'。10 エージェント・各 20 万トークン消費済み → 予測 200 万で 'tokens'。
  const perAgent =
    sample.settledAgents > 0
      ? sample.tokensSpent / sample.settledAgents
      : WORKFLOW_SIZE_TOKENS_PER_AGENT_ASSUMPTION;
  const projectedTokens = Math.max(
    sample.tokensSpent,
    Math.round(perAgent * sample.scheduledAgents),
  );
  let axis: WorkflowSizeWarning['axis'];
  if (sample.scheduledAgents > caps.agentCap) {
    axis = 'agents';
  } else if (
    sample.tokensSpent > caps.tokenCap ||
    projectedTokens > caps.tokenCap
  ) {
    axis = 'tokens';
  } else {
    return null;
  }
  return {
    axis,
    scheduledAgents: sample.scheduledAgents,
    totalTokens: sample.tokensSpent,
    projectedTokens,
    agentCap: caps.agentCap,
    tokenCap: caps.tokenCap,
    capFromGuideline: caps.capFromGuideline,
    at,
  };
}

/** The run-log line recorded with the warning. （警告とともに実行ログに残す行です。） */
export function formatWorkflowSizeWarningLog(
  warning: WorkflowSizeWarning,
): string {
  const number = (value: number) => value.toLocaleString('en-US');
  if (warning.axis === 'agents') {
    const source = warning.capFromGuideline ? ', from the size guideline' : '';
    return (
      `[size] Large workflow: ${number(warning.scheduledAgents)} agents scheduled ` +
      `(warning threshold ${number(warning.agentCap)}${source}) — /workflows to stop.`
    );
  }
  return (
    `[size] Large workflow: ~${number(warning.projectedTokens)} output tokens projected ` +
    `(warning threshold ${number(warning.tokenCap)}) — /workflows to stop.`
  );
}

/** Shape check for a warning read back from a persisted snapshot. （永続化したスナップショットから読み戻した警告の形式を検証します。） */
export function isWorkflowSizeWarning(
  value: unknown,
): value is WorkflowSizeWarning {
  // 【補足】ディスクから読んだ JSON は型の保証が無いため、全フィールドの型と有限数値（NaN/Infinity でない）を確認する。
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  const finite = (key: string) =>
    typeof v[key] === 'number' && Number.isFinite(v[key]);
  return (
    (v['axis'] === 'agents' || v['axis'] === 'tokens') &&
    finite('scheduledAgents') &&
    finite('totalTokens') &&
    finite('projectedTokens') &&
    finite('agentCap') &&
    finite('tokenCap') &&
    typeof v['capFromGuideline'] === 'boolean' &&
    finite('at')
  );
}
