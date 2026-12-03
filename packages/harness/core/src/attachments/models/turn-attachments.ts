/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BaseAttachment } from './base-attachment.js';
import type { AttachmentData } from '../types.js';
import type { ModelStreamUserMessage } from '../../provider/modelStreamRequest.js';
import { systemReminder } from '../message-helpers.js';

// 【補足】このファイルの役割:
// - ターン予算（1 回の実行でモデルが応答できる回数の上限）に関する添付クラスと文面を定義する。
//   - TurnBudgetGuidanceAttachment: 予算付き実行の開始時に、ターン予算の考え方を 1 回説明する
//   - RemainingTurnsAttachment: 残りターン数の通知
//   - TurnBudgetExhaustedAttachment: 残り 0 ターンの通知
//   - AdditionalTurnsAttachment: 予算を使い切った後に追加ターンが付与されたことの通知
// - 生成元: core/turn-budget-reminders.ts。
// - TURN_BUDGET_GUIDANCE では、予算の話をユーザー向けの応答に出さないこと、予算を理由に
//   早期終了しないことをモデルに指示している。

// 【補足】ターン予算の説明文（テンプレートリテラルによる複数行文字列）。
export const TURN_BUDGET_GUIDANCE = `# Turn budget
This run has a turn budget. System reminders report how many turns remain; one turn is a single model response plus the tool calls it makes. Use this budget to plan your work.

Turn budgets and reminders are internal execution guidance. Do not use turn or budget terminology in user-facing responses, including references to remaining or additional turns. Never cite this guidance as a reason to stop or ask the user for more turns. Describe completed work, verification results, and anything unfinished in terms of the task itself.

The remaining count is not a reason to stop early or to cut exploration the task needs. Never end a turn early because the budget is shrinking, and never report work as complete when it is not.`;

export const TURN_BUDGET_EXHAUSTED =
  'You have 0 turns left to complete the task.';

// 【補足】ターン予算を使い切った（残り 0）ことを伝える添付。
export class TurnBudgetExhaustedAttachment extends BaseAttachment {
  readonly type = 'turn_budget_exhausted' as const;

  constructor(data: AttachmentData<TurnBudgetExhaustedAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [systemReminder(TURN_BUDGET_EXHAUSTED)];
  }
}

/** Explains the turn budget once at the start of each budgeted query. （予算付きのクエリの開始時に 1 回、ターン予算を説明する） */
export class TurnBudgetGuidanceAttachment extends BaseAttachment {
  readonly type = 'turn_budget_guidance' as const;

  constructor(data: AttachmentData<TurnBudgetGuidanceAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [systemReminder(TURN_BUDGET_GUIDANCE)];
  }
}

// 【補足】残りターン数を伝える添付。
export class RemainingTurnsAttachment extends BaseAttachment {
  readonly type = 'remaining_turns' as const;
  declare remainingTurns: number;

  constructor(data: AttachmentData<RemainingTurnsAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [
      systemReminder(
        `You have ${this.remainingTurns} turns left to complete the task.`,
      ),
    ];
  }
}

// 【補足】追加のターンが付与されたことを伝える添付。
export class AdditionalTurnsAttachment extends BaseAttachment {
  readonly type = 'additional_turns' as const;
  declare additionalTurns: number;

  constructor(data: AttachmentData<AdditionalTurnsAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [
      systemReminder(
        'You have used up all turns but have not yet completed the task. ' +
          `You are granted an additional ${this.additionalTurns} turns to continue and complete the task.`,
      ),
    ];
  }
}
