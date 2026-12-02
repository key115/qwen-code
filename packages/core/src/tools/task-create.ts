/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * task_create tool — create a new task in the team task list.
 *
 * 日本語
 * task_create ツール — チームのタスクリストに新しいタスクを作成する。
 */

// 【補足】このファイルの役割: エージェントチーム（実験機能）でリーダー等がタスクを登録するツール。
// packages/core/src/config/config.ts でエージェントチーム有効時（isAgentTeamEnabled()）に遅延登録される。
// 実際の永続化は packages/core/src/agents/team/tasks.ts の createTask() が担い、作られたタスクは
// アイドル中のチームメイトが自動的に引き受けて（auto-claim）実行する。そのため description は
// 「他エージェントへの新しい指示」になり得るので、権限判定は既定で 'ask'（確認が必要）にしている。
// truncateForConfirmation() は task-update.ts からも再利用される。

import type {
  ToolCallConfirmationDetails,
  ToolInfoConfirmationDetails,
  ToolInvocation,
  ToolResult,
} from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import type { Config } from '../config/config.js';
import type { PermissionDecision } from '../permissions/types.js';
import { resolveActiveTeamName } from '../agents/team/identity.js';
import {
  getPlanRequiredTeammatePreApprovalMessage,
  isPlanRequiredTeammateAwaitingApproval,
} from '../agents/runtime/subagent-plan-tool-policy.js';
import { createTask } from '../agents/team/tasks.js';

// 【補足】モデルがツール呼び出しで渡す引数の型。subject=短いタイトル、description=詳細な指示、
// activeForm=実行中に UI に表示する進行形ラベル、metadata=任意の付加情報。`?` は省略可能を表す。
export interface TaskCreateParams {
  subject: string;
  description: string;
  activeForm?: string;
  metadata?: Record<string, unknown>;
}

/** Cap on how much of a task description the confirmation dialog shows. （確認ダイアログに表示するタスク説明文の最大文字数） */
const CONFIRMATION_DESCRIPTION_LIMIT = 2000;

/**
 * Truncate a task description for the interactive confirmation dialog.
 * Descriptions can be up to 10KB; the dialog needs enough to judge the
 * instruction, not the whole payload.
 *
 * 日本語
 * 対話的な確認ダイアログ用にタスク説明文を切り詰める。
 * 説明文は最大 10KB になり得るが、ダイアログには指示内容を判断できるだけの量があれば十分で、
 * ペイロード全体は不要。
 * 【補足】上限を超えた場合は先頭 2000 文字の後に改行と `… (N more characters)`（N = 残りの文字数）を付けて返す。
 */
export function truncateForConfirmation(text: string): string {
  if (text.length <= CONFIRMATION_DESCRIPTION_LIMIT) return text;
  return (
    `${text.slice(0, CONFIRMATION_DESCRIPTION_LIMIT)}\n` +
    `… (${text.length - CONFIRMATION_DESCRIPTION_LIMIT} more characters)`
  );
}

class TaskCreateInvocation extends BaseToolInvocation<
  TaskCreateParams,
  ToolResult
> {
  constructor(
    private config: Config,
    params: TaskCreateParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return `Create task: ${this.params.subject}`;
  }

  /**
   * A task's `description` becomes the prompt an idle teammate auto-claims
   * and executes with full tool access — the same privileged-sink shape as
   * `send_message`, where free-form text turns into a new instruction for
   * another agent. The base default `'allow'` short-circuits the classifier
   * in AUTO mode, so override to `'ask'` to keep that injection path under
   * the classifier / human-in-the-loop.
   *
   * 日本語
   * タスクの `description` は、アイドル中のチームメイトが自動で引き受け、全ツール権限で実行する
   * プロンプトになる。これは自由記述テキストが別エージェントへの新しい指示になる `send_message` と
   * 同じ「特権的な出力先（privileged sink）」の形である。基底クラスの既定値 `'allow'` では AUTO モードで
   * 分類器（classifier）の判定が省略されてしまうため、`'ask'` に上書きして、このインジェクション経路を
   * 分類器 / 人間による確認（human-in-the-loop）の管理下に置く。
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    return 'ask';
  }

  /**
   * Unlike the one-line getDescription() used for transcript rendering,
   * the confirmation prompt must show the instruction text itself: the
   * `description` is what an idle teammate will auto-claim and execute
   * with full tool access, so it is exactly what the human is approving.
   *
   * 日本語
   * トランスクリプト表示に使う 1 行の getDescription() と違い、確認プロンプトには指示テキスト
   * そのものを表示しなければならない。`description` はアイドル中のチームメイトが自動で引き受け、
   * 全ツール権限で実行する内容であり、まさに人間が承認しようとしているものだから。
   */
  override getConfirmationDetails(
    _abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    const details: ToolInfoConfirmationDetails = {
      type: 'info',
      title: 'Confirm TaskCreate',
      prompt:
        `Create task: ${this.params.subject}\n\n` +
        truncateForConfirmation(this.params.description),
      onConfirm: async () => {
        // No-op: persistence is handled by coreToolScheduler via PM rules
        // 何もしない: （「常に許可」等の）永続化は coreToolScheduler が権限管理（PM）ルール経由で扱う
      },
    };
    return Promise.resolve(details);
  }

  // 【補足】実行手順:
  // 1. 「計画承認が必要なチームメイト」がまだ承認待ちなら、タスク作成を拒否してエラーを返す。
  // 2. 有効なチーム名を解決し、無ければ「先にチームを作成せよ」というエラーを返す。
  // 3. createTask() でタスクをディスク上のタスクリストに保存し、採番された ID を LLM に返す。
  // エラーはいずれも例外ではなく ToolResult の error フィールドで返し、モデルが内容を読んで対処できるようにしている。
  async execute(): Promise<ToolResult> {
    if (isPlanRequiredTeammateAwaitingApproval(this.config)) {
      const msg = getPlanRequiredTeammatePreApprovalMessage(
        ToolNames.TASK_CREATE,
      );
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    const teamName = resolveActiveTeamName(
      this.config.getTeamContext()?.teamName,
    );
    if (!teamName) {
      const msg = 'No active team. Create a team first.';
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    const task = await createTask(teamName, {
      subject: this.params.subject,
      description: this.params.description,
      activeForm: this.params.activeForm,
      metadata: this.params.metadata,
    });

    const llmContent = `Task #${task.id} created: "${task.subject}"`;
    return { llmContent, returnDisplay: llmContent };
  }
}

export class TaskCreateTool extends BaseDeclarativeTool<
  TaskCreateParams,
  ToolResult
> {
  static readonly Name = ToolNames.TASK_CREATE;

  // 【補足】基底クラスに「ツール名・表示名・モデル向け説明・種別・パラメータの JSON Schema」を渡す。
  // この JSON Schema がそのまま LLM の関数宣言（function declaration）になり、引数検証にも使われる。
  constructor(private config: Config) {
    super(
      TaskCreateTool.Name,
      ToolDisplayNames.TASK_CREATE,
      'Create a new task in the team task list. ' +
        'Tasks are automatically assigned to idle teammates.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          subject: {
            type: 'string',
            description: 'Short title for the task.',
            maxLength: 200,
          },
          description: {
            type: 'string',
            description: 'Detailed description of the task.',
            maxLength: 10000,
          },
          activeForm: {
            type: 'string',
            maxLength: 200,
            description:
              'Present tense label for UI ' + '(e.g., "Running tests").',
          },
          metadata: {
            type: 'object',
            description: 'Optional arbitrary metadata.',
          },
        },
        required: ['subject', 'description'],
        additionalProperties: false,
      },
    );
  }

  protected createInvocation(
    params: TaskCreateParams,
  ): ToolInvocation<TaskCreateParams, ToolResult> {
    return new TaskCreateInvocation(this.config, params);
  }

  /**
   * Forward the task content to the classifier. The base sentinel `''`
   * projects to an empty args object, so without this override the AUTO
   * classifier rules on `task_create({})` — the injected payload that
   * `getDefaultPermission() === 'ask'` exists to inspect would be
   * invisible to it. Mirrors `send_message`'s projection.
   *
   * 日本語
   * タスク内容を分類器へ転送する。基底クラスの番兵値 `''` は空の引数オブジェクトに射影されるため、
   * この上書きがないと AUTO 分類器は `task_create({})` に対して判定することになり、
   * `getDefaultPermission() === 'ask'` が検査するために存在するインジェクションされたペイロードが
   * 分類器から見えなくなる。`send_message` の射影と同じ方式。
   */
  override toAutoClassifierInput(
    params: TaskCreateParams,
  ): Record<string, unknown> {
    return {
      subject: params.subject,
      description: params.description,
    };
  }
}
