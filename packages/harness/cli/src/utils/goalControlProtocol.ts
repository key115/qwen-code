/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Helpers shared by the SDK goal control requests
 * (`set_goal` / `get_goal` / `clear_goal`) in headless sessions.
 */
// 概要：ヘッドレスセッションで SDK の目標制御要求を扱う共通処理
// （`set_goal` / `get_goal` / `clear_goal`）。
// 【補足】「ゴール（goal）」は、エージェントに長めの目標を与えて、達成するまで複数ターン自律的に
// 作業を続けさせる機能。core の GoalManager が状態を持ち、ここではその状態を SDK とやり取りする
// 通信形式（wire 形式: snake_case のキー、文字列の状態値）に変換する。
// 主な呼び出し元: thread-manager/thread-session/handlers/goalHandlers.ts（toGoalStatus など）。

import { randomUUID } from 'node:crypto';
import {
  SDK_GOAL_STATUSES,
  GoalStatus,
  coreEvents,
  CoreEvent,
  type Goal,
  type GoalClearedPayload,
  type GoalUpdatedPayload,
  type SDKGoalSnapshot,
  type SDKGoalStatus,
  type Config,
} from '@qwen-code/core';

/** Type guard for the wire goal status enum. */
// 通信上の目標状態を表す列挙値の型ガード。
export function isSdkGoalStatus(value: unknown): value is SDKGoalStatus {
  return (
    typeof value === 'string' &&
    (SDK_GOAL_STATUSES as readonly string[]).includes(value)
  );
}

/**
 * Compile-time-checked mapping from the internal enum to the wire union —
 * keeps the two in lockstep without casts (Record exhaustiveness).
 */
// 内部の列挙値と通信上の共用体の対応をコンパイル時に検査する。
// Record の網羅性によりキャストなしで両者を同期させる。
const GOAL_STATUS_TO_WIRE: Record<GoalStatus, SDKGoalStatus> = {
  [GoalStatus.Active]: 'active',
  [GoalStatus.Paused]: 'paused',
  [GoalStatus.Blocked]: 'blocked',
  [GoalStatus.UsageLimited]: 'usage_limited',
  [GoalStatus.BudgetLimited]: 'budget_limited',
  [GoalStatus.Complete]: 'complete',
};

/**
 * Compile-time-checked reverse of GOAL_STATUS_TO_WIRE: wire status → internal
 * enum. Used by the set_goal handler after `isSdkGoalStatus` validates the
 * value, so the cast is gone from the call site.
 */
// GOAL_STATUS_TO_WIRE の逆対応（通信上の状態 → 内部の列挙値）をコンパイル時に
// 検査する。set_goal ハンドラーでは `isSdkGoalStatus` で
// 検証後にこれを使い、呼び出し箇所でのキャストを不要にする。
export function toGoalStatus(status: SDKGoalStatus): GoalStatus {
  // 【補足】default 節の `const exhaustive: never = status` は網羅性チェックの定番テクニック。
  // SDKGoalStatus に新しい値が追加されて case を書き忘れると、ここで型エラーになる。
  switch (status) {
    case 'active':
      return GoalStatus.Active;
    case 'paused':
      return GoalStatus.Paused;
    case 'blocked':
      return GoalStatus.Blocked;
    case 'usage_limited':
      return GoalStatus.UsageLimited;
    case 'budget_limited':
      return GoalStatus.BudgetLimited;
    case 'complete':
      return GoalStatus.Complete;
    default: {
      const exhaustive: never = status;
      return exhaustive;
    }
  }
}

/** Serialize the internal Goal record into the wire snapshot shape. */
// 内部の Goal レコードを通信上のスナップショット形式にシリアライズする。
export function buildGoalSnapshot(goal: Goal): SDKGoalSnapshot {
  const snapshot: SDKGoalSnapshot = {
    id: goal.id,
    objective: goal.objective,
    status: GOAL_STATUS_TO_WIRE[goal.status],
    turns_used: goal.turnsUsed,
    time_used_seconds: goal.timeUsedSeconds,
    created_at: goal.createdAt,
    updated_at: goal.updatedAt,
  };
  // 【補足】任意項目は値があるときだけキーを付ける（JSON に "max_turns": undefined を出さないため）。
  if (goal.maxTurns !== undefined) snapshot.max_turns = goal.maxTurns;
  if (goal.creditsBudget !== undefined)
    snapshot.credits_budget = goal.creditsBudget;
  if (goal.creditsUsed !== undefined) snapshot.credits_used = goal.creditsUsed;
  return snapshot;
}

/**
 * Install the goal lifecycle event bridge for SDK stream-json sessions.
 * Writes goal_updated / goal_cleared system messages to the NDJSON stream
 * and returns an unsubscribe function for cleanup.
 */
// SDK の stream-json セッションに目標のライフサイクルイベントを渡すブリッジを設定する。
// NDJSON ストリームに goal_updated / goal_cleared
// システムメッセージを書き、後片付け用の購読解除関数を返す。
// 【補足】core のイベントバス coreEvents の GoalUpdated/GoalCleared を購読し、そのたびに SDK へ
// system メッセージを 1 行 JSON（NDJSON）で書き出す。戻り値の関数を呼ぶとリスナーを外せる
// （セッション終了時に呼ばないとリスナーが残り続けメモリリークになる）。
// 【推測】現時点ではこのファイル以外からの呼び出しが見当たらない（grep で確認）。
export function installGoalEventBridge(deps: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  writeNdjson: (msg: any) => void;
  config: Config;
}): () => void {
  const onUpdated = (payload: GoalUpdatedPayload): void => {
    const goal = deps.config.getGoalManager().getGoal();
    if (!goal) return;
    deps.writeNdjson({
      type: 'system',
      subtype: 'goal_updated',
      goal: buildGoalSnapshot(goal),
      ...(payload.reason ? { reason: payload.reason } : {}),
      uuid: randomUUID(),
      session_id: deps.config.getSessionId(),
    });
  };
  const onCleared = (payload: GoalClearedPayload): void => {
    deps.writeNdjson({
      type: 'system',
      subtype: 'goal_cleared',
      goal_id: payload.goalId,
      ...(payload.reason ? { reason: payload.reason } : {}),
      uuid: randomUUID(),
      session_id: deps.config.getSessionId(),
    });
  };
  coreEvents.on(CoreEvent.GoalUpdated, onUpdated);
  coreEvents.on(CoreEvent.GoalCleared, onCleared);
  return () => {
    coreEvents.off(CoreEvent.GoalUpdated, onUpdated);
    coreEvents.off(CoreEvent.GoalCleared, onCleared);
  };
}
