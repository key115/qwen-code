/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Goal（ユーザーが設定する長期目標。goals/ 配下のランタイムが管理）の
// 状態遷移を、テレメトリの GoalStateEvent に変換する。
// 呼び出し元: config/config.ts で Goal ランタイムを購読（runtime.subscribe）しているコールバックが
// goalStateEventFromSnapshot() を呼び、結果があれば loggers.ts の logGoalState() で送信する。
// 目標の本文など自由記述テキストは送らず、数値・列挙値（と本文の文字数）だけを載せる。
import type { GoalSnapshotV2, GoalStateCause } from '../goals/goal-protocol.js';
import { elapsedActiveTime } from '../goals/goal-reducer.js';
import {
  GOAL_STATE_EVENT_CAUSES,
  makeGoalStateEvent,
  type GoalStateEvent,
  type GoalStateEventCause,
} from './types.js';

// 【補足】テレメトリとして報告する遷移原因の集合（types.ts の GOAL_STATE_EVENT_CAUSES）。
// ターンごとの turn_finished や checkpoint など頻度が高い・重要度の低い原因は含まれない。
const REPORTED_CAUSES: ReadonlySet<GoalStateCause> = new Set(
  GOAL_STATE_EVENT_CAUSES,
);

// 【補足】報告対象の原因かを判定する型ガード（戻り値型 `cause is GoalStateEventCause`）。
// true を返した分岐内では、TypeScript が cause の型を GoalStateEventCause に絞り込む
// （Java の instanceof パターンマッチに近い効果を、任意の判定関数で得られる）。
export function isGoalStateEventCause(
  cause: GoalStateCause | undefined,
): cause is GoalStateEventCause {
  return cause !== undefined && REPORTED_CAUSES.has(cause);
}

/**
 * The telemetry event for one Goal runtime broadcast, or undefined when the
 * broadcast is not a transition worth reporting.
 *
 * Reads the snapshot the broadcast carried. A `clear` leaves `goal` null and
 * names the Goal it removed in `clearedGoal`. An active Goal's committed
 * `activeTimeMs` lags the clock, so the figure is read as of `now`.
 *
 * 日本語
 * Goal ランタイムの 1 回の通知（broadcast）に対応するテレメトリイベントを返す。報告に値する遷移で
 * なければ undefined を返す。
 *
 * 通知に含まれるスナップショットを読む。`clear` では `goal` が null になり、削除された Goal は
 * `clearedGoal` に入る。アクティブな Goal の確定済み `activeTimeMs` は現在時刻より遅れているため、
 * 値は `now` 時点のものとして算出する。
 * 【補足】elapsedActiveTime() は status が active なら「最終更新以降の経過時間」を加算する。
 * objective_length は [...goal.objective].length で数えるため、UTF-16 のコード単位ではなく
 * コードポイント単位（絵文字やサロゲートペアを 1 文字として数える）の文字数になる。
 */
export function goalStateEventFromSnapshot(
  snapshot: GoalSnapshotV2,
  cause: GoalStateCause | undefined,
  now: number = Date.now(),
): GoalStateEvent | undefined {
  if (!isGoalStateEventCause(cause)) return undefined;
  const goal = snapshot.goal;
  if (!goal) {
    const cleared = snapshot.clearedGoal;
    return cause === 'clear' && cleared
      ? makeGoalStateEvent({
          cause,
          goal_id: cleared.goalId,
          revision: cleared.revision,
        })
      : undefined;
  }
  return makeGoalStateEvent({
    cause,
    goal_id: goal.goalId,
    revision: goal.revision,
    status: goal.status,
    limit_kind: goal.limitKind,
    turn_count: goal.turnCount,
    tokens_used: goal.tokensUsed,
    no_progress_turns: goal.noProgressTurns,
    token_budget: goal.tokenBudget,
    turn_budget: goal.turnBudget,
    active_time_ms: elapsedActiveTime(goal, now),
    active_time_budget_ms: goal.activeTimeBudgetMs,
    objective_length: [...goal.objective].length,
  });
}
