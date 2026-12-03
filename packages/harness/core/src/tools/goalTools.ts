/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「ゴール（goal）」を操作する 3 つの LLM 向けツールの実装。
// ゴールとは、エージェントが複数ターンにわたって自律的に追いかける目標（objective）で、
// 使用ターン数・経過時間・状態（Active/Complete/Blocked 等）を GoalManager（goal/GoalManager.ts）が管理する。
// - get_goal: 現在のゴールを取得する
// - create_goal: 新しいゴールを作る（未完了のゴールがあると作れない）
// - update_goal: ゴールを complete（達成）または blocked（行き詰まり）にする
// config/config.ts のツールレジストリ構築処理で 3 つとも登録される。
// 実装パターン: BaseDeclarativeTool（ツール定義）が createInvocation() で
// BaseToolInvocation（1 回分の呼び出し）を作り、その execute() が実処理を行う。

import { MODEL_ONLY_HINTS } from '../codemode/types.js';
import {
  GET_GOAL_DECLARATION,
  CREATE_GOAL_DECLARATION,
  UPDATE_GOAL_DECLARATION,
} from './definitions/goalTools.js';
import {
  GET_GOAL_TOOL_NAME,
  CREATE_GOAL_TOOL_NAME,
  UPDATE_GOAL_TOOL_NAME,
} from './tool-names.js';
import type { ToolResult, ToolInvocation } from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolErrorType } from './tool-error.js';
import type { Config } from '../config/config.js';
import { GoalStatus, isUnlimitedGoalTurns } from '../goal/types.js';
import { getCustomContextFromContext } from '../utils/sessionIdContext.js';

// --- get_goal ---
// （ゴール取得ツール）

// 【補足】`Record<string, never>` は「プロパティを一切持たない空オブジェクト」を表す型（引数なし）。
type GetGoalParams = Record<string, never>;

class GetGoalInvocation extends BaseToolInvocation<GetGoalParams, ToolResult> {
  constructor(
    private readonly config: Config,
    params: GetGoalParams,
    toolName?: string,
    displayName?: string,
  ) {
    super(params, toolName, displayName);
  }

  getDescription(): string {
    return 'Retrieving current goal.';
  }

  // 【補足】refresh() でディスク上の最新状態を読み直してから（別プロセスでの変更を反映するため）
  // ゴールを取得し、LLM には JSON 文字列で返す。remaining_turns は上限ありの場合だけ
  // 「上限 - 使用済み（0 未満にはしない）」、無制限・未設定なら null。
  override async execute(_signal: AbortSignal): Promise<ToolResult> {
    const mgr = this.config.getGoalManager();
    mgr.refresh();
    const goal = mgr.getGoal();
    if (!goal) {
      return {
        llmContent: 'No active goal.',
        returnDisplay: 'No active goal.',
      };
    }
    return {
      llmContent: JSON.stringify({
        objective: goal.objective,
        status: goal.status,
        turns_used: goal.turnsUsed,
        max_turns: goal.maxTurns ?? null,
        remaining_turns:
          goal.maxTurns !== undefined &&
          !isUnlimitedGoalTurns(goal.maxTurns)
            ? Math.max(0, goal.maxTurns - goal.turnsUsed)
            : null,
        time_used_seconds: goal.timeUsedSeconds,
      }),
      returnDisplay: `Goal: ${goal.objective} [${goal.status}]`,
    };
  }
}

// 【補足】get_goal のツール定義。Kind.Read（読み取り専用）として登録する。
// static readonly Name はクラス定数（Java の public static final に相当）。
export class GetGoalTool extends BaseDeclarativeTool<
  GetGoalParams,
  ToolResult
> {
  static readonly Name = GET_GOAL_TOOL_NAME;
  constructor(private readonly config: Config) {
    super(
      GetGoalTool.Name,
      'Get Goal',
      GET_GOAL_DECLARATION.description!,
      Kind.Read,
      GET_GOAL_DECLARATION.parametersJsonSchema,
    );
  }
  protected createInvocation(
    params: GetGoalParams,
    toolName?: string,
    displayName?: string,
  ): ToolInvocation<GetGoalParams, ToolResult> {
    return new GetGoalInvocation(this.config, params, toolName, displayName);
  }
}

// --- create_goal ---
// （ゴール作成ツール）

interface CreateGoalParams {
  objective: string;
  max_turns?: number;
}

class CreateGoalInvocation extends BaseToolInvocation<
  CreateGoalParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: CreateGoalParams,
    toolName?: string,
    displayName?: string,
  ) {
    super(params, toolName, displayName);
  }

  getDescription(): string {
    return `Creating goal: ${this.params.objective}`;
  }

  // 【補足】処理の流れ:
  // 1. 最新状態を読み直し、未完了（Complete 以外）のゴールがあればエラーを返す（1 スレッド 1 ゴール）。
  // 2. 完了済みのゴールが残っていれば先に消す。
  // 3. Active 状態で新しいゴールを保存する。customContext は呼び出し元セッション固有の付加情報。
  // 4. 作成結果と「max_turns に達すると自動で一時停止する」旨を JSON で LLM に返す。
  override async execute(_signal: AbortSignal): Promise<ToolResult> {
    const mgr = this.config.getGoalManager();

    mgr.refresh();
    const existingGoal = mgr.getGoal();
    if (existingGoal && existingGoal.status !== GoalStatus.Complete) {
      return {
        llmContent:
          'cannot create a new goal because this thread already has a goal; use UpdateGoal only when the existing goal is complete',
        returnDisplay: 'Goal already exists.',
        error: {
          message:
            'cannot create a new goal because this thread already has a goal',
          type: ToolErrorType.EXECUTION_FAILED,
        },
      };
    }

    // If there's a completed goal, clear it first
    // 完了済みのゴールがあれば、まずそれを消す
    if (existingGoal && existingGoal.status === GoalStatus.Complete) {
      mgr.clearGoal({
        reason: 'completed',
      });
    }

    const goal = mgr.setGoal(
      {
        objective: this.params.objective,
        status: GoalStatus.Active,
        maxTurns: this.params.max_turns,
        customContext: getCustomContextFromContext(),
      },
      { triggerSource: 'create_goal_tool', reason: 'agent' },
    ).value;
    return {
      llmContent: JSON.stringify({
        id: goal.id,
        objective: goal.objective,
        status: goal.status,
        turns_used: goal.turnsUsed,
        max_turns: goal.maxTurns ?? null,
        turn_limit_note:
          goal.maxTurns !== undefined &&
          isUnlimitedGoalTurns(goal.maxTurns)
            ? 'unlimited'
            : 'the goal is force-paused automatically once max_turns is reached',
        current_time: new Date().toISOString(),
      }),
      returnDisplay: `Created goal: ${goal.objective}`,
    };
  }
}

// 【補足】create_goal のツール定義。Kind.Edit（状態を変更する）。exposureHints に MODEL_ONLY_HINTS を
// 返すことで、このツールはモデル（LLM）からの直接呼び出し専用となり、コードモードのスクリプト等には公開されない。
// `override get exposureHints()` は親クラスのゲッター（プロパティ風に読めるメソッド）の上書き。
export class CreateGoalTool extends BaseDeclarativeTool<
  CreateGoalParams,
  ToolResult
> {
  override get exposureHints() {
    return MODEL_ONLY_HINTS;
  }
  static readonly Name = CREATE_GOAL_TOOL_NAME;
  constructor(private readonly config: Config) {
    super(
      CreateGoalTool.Name,
      'Create Goal',
      CREATE_GOAL_DECLARATION.description!,
      Kind.Edit,
      CREATE_GOAL_DECLARATION.parametersJsonSchema,
    );
  }
  protected createInvocation(
    params: CreateGoalParams,
    toolName?: string,
    displayName?: string,
  ): ToolInvocation<CreateGoalParams, ToolResult> {
    return new CreateGoalInvocation(this.config, params, toolName, displayName);
  }
}

// --- update_goal ---
// （ゴール更新ツール）

interface UpdateGoalParams {
  status: string;
}

class UpdateGoalInvocation extends BaseToolInvocation<
  UpdateGoalParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: UpdateGoalParams,
    toolName?: string,
    displayName?: string,
  ) {
    super(params, toolName, displayName);
  }

  getDescription(): string {
    return 'Updating goal status.';
  }

  // 【補足】status に応じて分岐する:
  // - 'blocked': markBlocked() でゴールループを止め、ユーザーに阻害要因を報告して止まるよう LLM に伝える
  //   （ユーザーは /goal resume で再開できる）。Active でなければエラー。
  // - 'complete': 状態を Complete にし、使用ターン数・時間の報告文を付けて返す。
  // - それ以外: 不正なパラメータとしてエラー。
  override async execute(_signal: AbortSignal): Promise<ToolResult> {
    const mgr = this.config.getGoalManager();
    mgr.refresh();
    const goal = mgr.getGoal();
    if (!goal) {
      return {
        llmContent: 'Error: No active goal to update.',
        returnDisplay: 'No active goal.',
        error: {
          message: 'No active goal to update.',
          type: ToolErrorType.EXECUTION_FAILED,
        },
      };
    }
    if (this.params.status === 'blocked') {
      const marked = (
        await mgr.markBlocked({
          triggerSource: 'update_goal_tool',
          reason: 'blocked',
        })
      ).value;
      if (!marked) {
        return {
          llmContent:
            'Error: Goal is not in active state and cannot be marked blocked.',
          returnDisplay: 'Goal is not active.',
          error: {
            message:
              'Goal is not in active state and cannot be marked blocked.',
            type: ToolErrorType.EXECUTION_FAILED,
          },
        };
      }

      return {
        llmContent: JSON.stringify({
          id: goal.id,
          status: 'blocked',
          note: 'The goal loop is halted. Report the blocker to the user and stop; the user can revive the goal with /goal resume.',
        }),
        returnDisplay: `Goal blocked: ${goal.objective}`,
      };
    }
    if (this.params.status !== 'complete') {
      return {
        llmContent: 'Error: Only "complete" or "blocked" status is allowed.',
        returnDisplay: 'Invalid status.',
        error: {
          message: 'Only "complete" or "blocked" status is allowed.',
          type: ToolErrorType.INVALID_TOOL_PARAMS,
        },
      };
    }
    mgr.setGoal({ status: GoalStatus.Complete });
    const report = completionReport(goal);
    return {
      llmContent: JSON.stringify({
        id: goal.id,
        status: 'complete',
        completion_report: report,
      }),
      returnDisplay: `Goal completed: ${goal.objective}`,
    };
  }
}

// 【補足】ゴール達成時に LLM へ渡す「ユーザーに最終使用量を報告せよ」という文を作る。
// 例: "Goal achieved. Report final usage to the user: turns used: 3 of 10; time used: 42 seconds."
// 引数はゴール全体ではなく必要なプロパティだけを持つ構造的な型（TypeScript は構造的型付けなので、
// これらのプロパティを持つオブジェクトなら何でも渡せる）。
// 【補足】parts には必ずターン数が入るため、`parts.length === 0` で null を返す分岐は実際には通らない。
function completionReport(goal: {
  maxTurns?: number;
  turnsUsed: number;
  timeUsedSeconds: number;
}): string | null {
  const parts: string[] = [];
  if (goal.maxTurns != null) {
    const maxTurns = isUnlimitedGoalTurns(goal.maxTurns)
      ? 'unlimited'
      : goal.maxTurns;
    parts.push(`turns used: ${goal.turnsUsed} of ${maxTurns}`);
  } else {
    parts.push(`turns used: ${goal.turnsUsed}`);
  }
  if (goal.timeUsedSeconds > 0) {
    parts.push(`time used: ${goal.timeUsedSeconds} seconds`);
  }
  if (parts.length === 0) return null;
  return `Goal achieved. Report final usage to the user: ${parts.join('; ')}.`;
}

// 【補足】update_goal のツール定義。create_goal と同じくモデル専用（MODEL_ONLY_HINTS）。
export class UpdateGoalTool extends BaseDeclarativeTool<
  UpdateGoalParams,
  ToolResult
> {
  override get exposureHints() {
    return MODEL_ONLY_HINTS;
  }
  static readonly Name = UPDATE_GOAL_TOOL_NAME;
  constructor(private readonly config: Config) {
    super(
      UpdateGoalTool.Name,
      'Update Goal',
      UPDATE_GOAL_DECLARATION.description!,
      Kind.Edit,
      UPDATE_GOAL_DECLARATION.parametersJsonSchema,
    );
  }
  protected createInvocation(
    params: UpdateGoalParams,
    toolName?: string,
    displayName?: string,
  ): ToolInvocation<UpdateGoalParams, ToolResult> {
    return new UpdateGoalInvocation(this.config, params, toolName, displayName);
  }
}
