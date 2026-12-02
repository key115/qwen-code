/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * task_list tool — list tasks with optional filters.
 *
 * 日本語
 * task_list ツール — 任意のフィルターでタスクを一覧表示する。
 */

// 【補足】このファイルの役割: エージェントチーム（実験機能）のタスクリストを状態・担当者・依存元タスクで
// 絞り込んで一覧表示するツール。packages/core/src/config/config.ts でチーム機能有効時に遅延登録される。
// データ取得は packages/core/src/agents/team/tasks.ts の listTasks()。リーダーが呼んだ場合は
// 未読のチームメイトからのメッセージも結果に添付し、「task_list で繰り返しポーリングしないこと」という
// ヒントも返す（リーダーのターンを無駄に消費させないため）。

import type {
  ToolInvocation,
  ToolResult,
  TaskListResultDisplay,
} from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import type { Config } from '../config/config.js';
import { getTeamName, resolveActiveTeamName } from '../agents/team/identity.js';
import { sanitizeName } from '../agents/team/teamHelpers.js';
import {
  assertValidTaskId,
  listTasks,
  normalizeTaskId,
} from '../agents/team/tasks.js';

// 【補足】status は文字列リテラルのユニオン型（Java の enum に近いが、実体はただの文字列）。
export interface TaskListParams {
  status?: 'pending' | 'in_progress' | 'completed';
  owner?: string;
  blockedBy?: string;
}

class TaskListInvocation extends BaseToolInvocation<
  TaskListParams,
  ToolResult
> {
  constructor(
    private config: Config,
    params: TaskListParams,
  ) {
    super(params);
  }

  getDescription(): string {
    const filters: string[] = [];
    if (this.params.status) {
      filters.push(`status=${this.params.status}`);
    }
    if (this.params.owner?.trim()) {
      filters.push(`owner=${this.params.owner}`);
    }
    if (this.params.blockedBy?.trim()) {
      filters.push(`blockedBy=${this.params.blockedBy}`);
    }
    return filters.length > 0
      ? `List tasks (${filters.join(', ')})`
      : 'List all tasks';
  }

  async execute(): Promise<ToolResult> {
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

    // Blank (empty/whitespace-only) optional filters behave as absent:
    // the schema marks them optional and `getDescription()` only shows
    // truthy filter values, so a blank value must not activate a
    // filter (#9281).
    //
    // 日本語
    // 空（空文字 / 空白のみ）の任意フィルターは未指定と同じに扱う。スキーマではこれらは任意項目で、
    // `getDescription()` も truthy なフィルター値しか表示しないため、空の値でフィルターを有効化しては
    // ならない（#9281）。
    // 【補足】owner は sanitizeName() で正規化し、正規化結果が空になる（英数字を 1 文字も含まない）なら
    // 黙って全件を返すのではなくエラーにする（fail closed）。
    let ownerFilter: string | undefined;
    if (this.params.owner !== undefined && this.params.owner.trim() !== '') {
      ownerFilter = sanitizeName(this.params.owner);
      if (!ownerFilter) {
        const msg =
          'Cannot filter by owner: owner must include at least one ' +
          'letter, number, or hyphen.';
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }
    }

    let blockedByFilter: string | undefined;
    if (this.params.blockedBy?.trim()) {
      blockedByFilter = normalizeTaskId(this.params.blockedBy);
      if (blockedByFilter === undefined) {
        // Non-blank input that normalizes to nothing (e.g. a bare
        // '#'): fail closed like the owner path instead of
        // activating a filter that can never match.
        //
        // 日本語
        // 空白ではないのに正規化すると何も残らない入力（例: '#' だけ）の場合は、owner の場合と同様に
        // 安全側に倒して失敗させる（fail closed）。決して一致しないフィルターを有効化することはしない。
        const msg =
          'Cannot filter by blockedBy: blockedBy must be a task ID, ' +
          'optionally prefixed with #.';
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }
      // 【補足】ID の形式が不正なら assertValidTaskId() が例外を投げるので、それを ToolResult のエラーに変換する。
      // タスク ID は正の整数のみ許可され（packages/core/src/agents/team/tasks.ts）、`../` などでタスク用
      // ディレクトリの外を参照されることも防いでいる。
      try {
        assertValidTaskId(blockedByFilter);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }
    }

    const tasks = await listTasks(teamName, {
      status: this.params.status,
      owner: ownerFilter,
      blockedBy: blockedByFilter,
    });

    if (tasks.length === 0) {
      const llmContent = 'No tasks found.';
      return { llmContent, returnDisplay: llmContent };
    }

    const lines = tasks.map(
      (t) =>
        `#${t.id} [${t.status}]` +
        (t.owner ? ` @${t.owner}` : '') +
        ` — ${t.subject}`,
    );

    // Include unread leader messages if called by the
    // leader (no teammate identity = leader context).
    //
    // 日本語
    // リーダーから呼ばれた場合は、リーダー宛ての未読メッセージも含める
    // （チームメイトとしての識別情報がない = リーダーのコンテキスト）。
    // 【補足】getTeamName() はチームメイトとして動いている場合にだけ値を返すため、`!getTeamName()` でリーダー判定している。
    const manager = this.config.getTeamManager();
    if (manager && !getTeamName()) {
      try {
        const msgs = await manager.getLeaderMessages();
        if (msgs.length > 0) {
          lines.push('');
          lines.push('--- Teammate messages ---');
          // Run the same `<teammate_message>` envelope `pollLeaderInbox`
          // uses (stable tag + structural escaping) so a teammate can't
          // slip a forged `[leader]: ...` header into the leader's
          // conversation through the `task_list` path.
          //
          // 日本語
          // `pollLeaderInbox` が使うのと同じ `<teammate_message>` エンベロープ（固定タグ + 構造的エスケープ）を
          // 通すことで、チームメイトが `task_list` 経由で偽の `[leader]: ...` ヘッダーをリーダーの会話へ
          // 紛れ込ませる（なりすます）ことを防ぐ。
          for (const wrapped of manager.formatLeaderEnvelope(msgs)) {
            lines.push(wrapped);
          }
        }
      } catch {
        // Ignore — leader inbox may not exist.
        // 無視する — リーダーの受信箱がまだ存在しない場合がある。
      }

      // Hint to the leader: don't poll task_list repeatedly.
      // リーダーへのヒント: task_list を繰り返しポーリングしないこと。
      if (manager.hasActiveTeammates()) {
        lines.push('');
        lines.push(
          'NOTE: Teammates are still working. Their results' +
            ' will be delivered as messages — do NOT call' +
            ' task_list again to check. End your turn and' +
            ' wait for teammate messages.',
        );
      }
    }

    const llmContent = lines.join('\n');

    // 【補足】LLM には整形済みテキスト（llmContent）、UI には構造化データ（returnDisplay）を別々に返す。
    // UI 側は type: 'task_list' を見てタスク一覧表示用のコンポーネントで描画する。
    const display: TaskListResultDisplay = {
      type: 'task_list',
      tasks: tasks.map((t) => ({
        id: t.id,
        subject: t.subject,
        status: t.status,
        owner: t.owner,
      })),
    };

    return { llmContent, returnDisplay: display };
  }
}

export class TaskListTool extends BaseDeclarativeTool<
  TaskListParams,
  ToolResult
> {
  static readonly Name = ToolNames.TASK_LIST;

  constructor(private config: Config) {
    super(
      TaskListTool.Name,
      ToolDisplayNames.TASK_LIST,
      'List tasks in the team task list. ' +
        'All filter parameters are optional.',
      Kind.Read,
      {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: ['pending', 'in_progress', 'completed'],
            description: 'Filter by task status.',
          },
          owner: {
            type: 'string',
            description: 'Filter by owner agent name.',
          },
          blockedBy: {
            type: 'string',
            description: 'Filter for tasks blocked by this task ID.',
          },
        },
        additionalProperties: false,
      },
    );
  }

  protected createInvocation(
    params: TaskListParams,
  ): ToolInvocation<TaskListParams, ToolResult> {
    return new TaskListInvocation(this.config, params);
  }
}
