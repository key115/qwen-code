/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「動的ターン予算」（エージェントが使えるターン数の段階的な上限）に応じて、
// 各ターンでモデルに見せるリマインダー添付（attachment）を返す関数を作る。
// 呼び出し元: event-bus/llm/request-preparation.ts（返した関数は query-request-messages.ts の
// createQueryRequestMessages() に渡され、ターンごとに呼ばれる）。
// 予算の段階（上限の列）は resolveDynamicTurnLimits()（サーバー側設定 QCS 由来）で得る。
import type { Model } from '../provider/model/model.js';
import type { ModelPurpose } from '../provider/model/modelSelectContext.js';
import type { Attachment } from '../attachments/types.js';
import {
  AdditionalTurnsAttachment,
  RemainingTurnsAttachment,
  TurnBudgetExhaustedAttachment,
  TurnBudgetGuidanceAttachment,
} from '../attachments/models/turn-attachments.js';
import { resolveDynamicTurnLimits } from '../config-service/features/dynamicTurnBudget.js';
import { createDynamicTurnBudget } from './turn-budget.js';

// 【補足】メインエージェントの main 用途でのみ有効。サブエージェントや他用途、予算設定が無い場合は undefined。
// 返す関数 (turnsUsed) => 添付[] の挙動:
//   - 0 ターン目: 予算の使い方の案内（turn_budget_guidance）
//   - 予算を使い切った: 使い切りの通知（turn_budget_exhausted）
//   - それ以外: 残りターン数（remaining_turns）。段階の境目に達したときは追加ターン数（additional_turns）も付ける
/** Resolves one query's policy; subsequent reminders depend only on turns used. （1 回のクエリのポリシーを解決する。以降のリマインダーは使用済みターン数だけで決まる） */
export async function resolveTurnBudgetReminders(options: {
  model: Model;
  purpose: ModelPurpose;
  isSubagent?: boolean;
  maxTurns?: number;
  signal?: AbortSignal;
}): Promise<((turnsUsed: number) => readonly Attachment[]) | undefined> {
  if (options.isSubagent || options.purpose !== 'main') return undefined;
  const limits = await resolveDynamicTurnLimits(options.model, options.signal);
  const budget = limits && createDynamicTurnBudget(limits, options.maxTurns);
  if (!budget) return undefined;

  return (turnsUsed) => {
    if (turnsUsed === 0) {
      return [
        new TurnBudgetGuidanceAttachment({ type: 'turn_budget_guidance' }),
      ];
    }
    const snapshot = budget.getSnapshot(turnsUsed);
    if (snapshot.exhausted) {
      return [
        new TurnBudgetExhaustedAttachment({ type: 'turn_budget_exhausted' }),
      ];
    }
    return [
      ...(snapshot.additionalTurns === undefined
        ? []
        : [
            new AdditionalTurnsAttachment({
              type: 'additional_turns',
              additionalTurns: snapshot.additionalTurns,
            }),
          ]),
      new RemainingTurnsAttachment({
        type: 'remaining_turns',
        remainingTurns: snapshot.remainingTurns,
      }),
    ];
  };
}
