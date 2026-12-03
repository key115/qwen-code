/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 動的ターン予算（段階的に増えるターン数の上限）の計算ロジック。
// 呼び出し元: core/turn-budget-reminders.ts の resolveTurnBudgetReminders()。

// 【補足】ある時点の予算状態。remainingTurns: 現段階の上限までの残り、additionalTurns: 新しい段階に
// 入った直後だけ設定される追加ターン数、exhausted: 最終上限まで使い切ったとき true。
export interface TurnBudgetSnapshot {
  remainingTurns: number;
  additionalTurns?: number;
  exhausted?: true;
}

// 【補足】具体例: limits = [20, 40, 60]、hardLimit = 50 の場合
//   finalLimit = min(60, 50) = 50、stages = [20, 40, 50]
//   turnsUsed = 10 → { remainingTurns: 10 }（第 1 段階 20 まで残り 10）
//   turnsUsed = 20 → { remainingTurns: 20, additionalTurns: 20 }（第 2 段階 40 に入った直後）
//   turnsUsed = 50 → { remainingTurns: 0, exhausted: true }
/** Limits are validated, strictly increasing cumulative ceilings from QCS. （limits は QCS（サーバー側設定）から来た、検証済みで狭義単調増加の累積上限の列） */
export function createDynamicTurnBudget(
  limits: readonly number[],
  hardLimit?: number,
) {
  // A caller's hard limit still controls whether any model request may start.
  // 呼び出し側の固定上限（hardLimit）は、そもそもモデル要求を開始してよいかを引き続き決める
  // （0 以下なら予算自体を作らない）。
  if (hardLimit !== undefined && hardLimit <= 0) return undefined;
  const finalLimit = Math.min(limits[limits.length - 1], hardLimit ?? Infinity);
  const stages = [...limits.filter((limit) => limit < finalLimit), finalLimit];
  return {
    finalLimit,
    getSnapshot(turnsUsed: number): TurnBudgetSnapshot {
      const stage = stages.findIndex((limit) => limit > turnsUsed);
      if (stage < 0) return { remainingTurns: 0, exhausted: true };
      const previousLimit = stages[stage - 1];
      return {
        remainingTurns: stages[stage] - turnsUsed,
        ...(stage > 0 && turnsUsed === previousLimit
          ? { additionalTurns: stages[stage] - previousLimit }
          : {}),
      };
    },
  };
}
