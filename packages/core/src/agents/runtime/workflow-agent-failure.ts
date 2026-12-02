/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * エージェント単体の失敗と、ワークフロー実行全体の失敗を区別します。
 * スクリプトが関数を呼ぶのと同じようにエージェントを起動できますが、エージェントはターン上限、時間切れ、モデルエラー、進捗の停止、初期化の失敗などで戻らないことがあります。これらはエージェントだけの結果であり、スクリプトの残りを続けられるかどうかは決まりません。スクリプトに返すのは null です。parallel() と pipeline() も、戻らなかったエージェントの位置には従来から null を返します。
 * トークン予算、エージェント数の上限、キャンセルは実行全体に対する条件です。後続の agent() も成功できないため、例外を投げます。
 * 以前は同じ失敗でも、await agent() では例外が発生して逐次実行が終了する一方、parallel() では一つの結果が null になるだけでした。WorkflowAgentFailedError によって、どちらでもエージェント単体の失敗を null に変換でき、ジャーナルには failed と記録します。
 * @fileoverview The line between an agent that failed and a run that failed.
 *
 * A workflow dispatches agents the way a script calls functions, but an agent
 * is not a function: it can hit its turn cap, time out, have its model error
 * out, stall, or fail during setup, and none of that says anything about
 * whether the REST of the script can proceed. Those outcomes are the agent's
 * own, and the script sees them as `null` — the same value `parallel()` and
 * `pipeline()` have always put in a slot whose agent did not come back.
 *
 * The token budget, the agent cap, and cancellation belong to the run. Those
 * throw, because no later `agent()` call can succeed either.
 *
 * Before this split, a bare `await agent()` threw on all of it while the same
 * failure inside `parallel()` became `null`, so the same broken agent ended a
 * sequential script and merely dented a fan-out. `WorkflowAgentFailedError`
 * is the marker that lets the dispatch layer settle the first group to `null`
 * in both shapes, and it is what the journal records as `failed`.
 */

/** Which agent-level outcome produced the failure. （どのエージェント単位の結果で失敗したかを表します。） */
export type WorkflowAgentFailureKind =
  /** The subagent hit its per-attempt turn ceiling. （サブエージェントが試行ごとのターン数の上限に達しました。） */
  | 'max_turns'
  /** The subagent hit its per-attempt wall-clock ceiling. （サブエージェントが試行ごとの経過時間の上限に達しました。） */
  | 'timeout'
  /** The subagent's own execution errored out. （サブエージェント自身の実行でエラーが発生しました。） */
  | 'error'
  /** `agent({schema})`: the subagent never produced a valid structured result. （agent({schema}) で、サブエージェントが有効な構造化結果を返せませんでした。） */
  | 'no_structured_output'
  /** The subagent made no progress through every watchdog attempt. （監視機構によるすべての試行でサブエージェントに進展がありませんでした。） */
  | 'stalled';

/**
 * An agent-level failure. The dispatch layer catches this, records `failed`
 * in the journal, and hands the script `null`; the run continues.
 *
 * Carries the terminate mode when there was one, so the failures list can say
 * what actually happened rather than "it failed".
 *
 * 日本語
 * エージェント単体の失敗です。起動を扱う層が捕捉してジャーナルに failed を記録し、スクリプトには null を返します。ワークフロー実行は続きます。
 * 終了モードがあれば保持し、失敗一覧で実際に何が起きたかを伝えられるようにします。
 */
export class WorkflowAgentFailedError extends Error {
  override readonly name = 'WorkflowAgentFailedError';
  readonly kind: WorkflowAgentFailureKind;
  readonly terminateMode: string | undefined;

  constructor(
    message: string,
    kind: WorkflowAgentFailureKind,
    terminateMode?: string,
  ) {
    super(message);
    this.kind = kind;
    this.terminateMode = terminateMode;
  }
}

/**
 * Duck-typed on `name`: the error crosses the stall wrapper, the dispatch
 * scheduler and (for a fan-out slot) a vm realm boundary, any of which can
 * make `instanceof` unreliable. The registry does the same for
 * `WorkflowBudgetExceededError`.
 *
 * 日本語
 * name でエラーの型を判断します。エラーは進捗監視のラッパーや起動スケジューラー、並行起動では VM の実行領域の境界も越えるため、instanceof が正しく判定できない場合があります。レジストリでも WorkflowBudgetExceededError を同じ形で判定します。
 */
export function isWorkflowAgentFailedError(
  error: unknown,
): error is WorkflowAgentFailedError {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'WorkflowAgentFailedError'
  );
}

/** The run cannot dispatch another agent because its per-run cap is spent. （一回のワークフロー実行に許される起動数を使い切ったため、エージェントを追加起動できません。） */
export class WorkflowAgentCapExceededError extends Error {
  override readonly name = 'WorkflowAgentCapExceededError';

  constructor(maxAgents: number) {
    // The cap is rarely reached by a fan-out that meant to be that large; a
    // loop gated on `budget.remaining()` with no token target set is the
    // usual cause, because `remaining()` is then Infinity and nothing else
    // ends the loop.
    //
    // 日本語
    // 意図的に多数のエージェントを並行起動して上限に達することはまれです。
    // 多くの場合、トークン目標を設定せずに budget.remaining() を
    // 条件としたループに原因があります。その場合は remaining() が Infinity を返し、
    // ほかの停止条件がなければループが終わりません。
    super(
      `Workflow exceeded the maximum of ${maxAgents} agent() calls per run. ` +
        'This usually means a loop using budget.remaining() never terminates ' +
        'because no token budget was set — remaining() returns Infinity when ' +
        'budget.total is null. Add a hard iteration cap to the loop, or pass ' +
        'a token budget.',
    );
  }
}

/** Run-level limits and policy refusals must survive errors-as-data handling. （エラーをデータとして扱う経路でも、実行全体の上限やポリシーによる拒否は例外として伝えます。） */
export function isWorkflowRunLevelError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const name = (error as { name?: unknown }).name;
  return (
    (error as { __wfRunFailure?: unknown }).__wfRunFailure === true ||
    name === 'WorkflowBudgetExceededError' ||
    name === 'WorkflowAgentCapExceededError'
  );
}

/**
 * Abort reason on a dispatch's per-attempt controller. The stall watchdog
 * owns this value so the wrapper can distinguish its retry from cancellation.
 *
 * 日本語
 * エージェントの起動試行ごとに使うコントローラーの中止理由です。進捗の監視処理がこの値を設定し、ラッパーが監視による再試行とキャンセルを区別できるようにします。
 */
export const WORKFLOW_ABORT_REASON_STALLED = 'stalled';
