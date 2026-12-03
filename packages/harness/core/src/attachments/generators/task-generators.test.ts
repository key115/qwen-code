/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: task-generators.ts の getTaskReminderAttachments() のユニットテスト。
// TaskCreate / TaskUpdate ツールで管理するタスク一覧が、アシスタントの 10 ターンの間更新されていなければ、
// 未完了タスクを task_reminder 添付としてモデルに思い出させる（タスク管理を忘れて作業を続けるのを防ぐ）。
// ターン数は ctx の状態ではなく会話履歴（messages）から数えるので、復元・圧縮後の挙動も検証する。
// 引数は (会話履歴, タスクストア, TaskUpdate ツールが使えるか) の 3 つ。
//
import { describe, expect, it, vi } from 'vitest';
import type {
  Message,
  ContentBlock,
} from '../../protocol/transcript/message.js';
import { cloneUsage } from '../../protocol/provider/empty-usage.js';
import type { TaskListStatus } from '../../tasks/task-list-types.js';
import {
  TASK_CREATE_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME,
} from '../../tools/tool-names.js';
import { getTaskReminderAttachments } from './task-generators.js';

// 【補足】アシスタントの応答メッセージを作るヘルパー。型を満たすための項目（usage など）も埋めている。
// crypto.randomUUID() は Node.js 組み込みの UUID 生成（Java の UUID.randomUUID() 相当）。
function assistantMessage(content: ContentBlock[]): Message {
  return {
    type: 'assistant',
    uuid: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    message: {
      type: 'message',
      role: 'assistant',
      stop_sequence: null,
      container: null,
      context_management: null,
      id: crypto.randomUUID(),

      content,

      model: 'test-model',
      stop_reason: null,

      usage: cloneUsage(),
    },
  };
}

// 【補足】指定したツール（TaskCreate / TaskUpdate）を呼び出したアシスタントメッセージ＝「タスクを更新した」印。
function taskMutation(name: string): Message {
  return assistantMessage([
    {
      type: 'tool_use',
      id: crypto.randomUUID(),
      name,
      input: {},
    },
  ]);
}

// 【補足】ツールを呼ばずにテキストだけ返したアシスタントのターンを count 個作る（タスクを放置したターンの再現）。
function idleAssistantTurns(count: number): Message[] {
  return Array.from({ length: count }, (_, index) =>
    assistantMessage([{ type: 'text', text: `turn ${index}` }]),
  );
}

describe('getTaskReminderAttachments', () => {
  // 【補足】タスクストアのモック。通常タスクと内部用タスク（metadata._internal）の 2 件、どちらも未完了（pending）。
  const taskStore = {
    listTasks: vi.fn().mockResolvedValue([
      {
        id: '1',
        subject: 'Visible task',
        description: 'details',
        status: 'pending',
        blocks: [],
        blockedBy: [],
      },
      {
        id: '2',
        subject: 'Internal task',
        description: '',
        status: 'pending',
        blocks: [],
        blockedBy: [],
        metadata: { _internal: true },
      },
    ]),
  };

  // 【補足】タスクを作成/更新してから 9 ターンでは通知せず、10 ターン経ったら全タスク（内部用も含む 2 件）を
  // そのまま content に入れたリマインダーを出すこと。
  it.each([TASK_CREATE_TOOL_NAME, TASK_UPDATE_TOOL_NAME])(
    'waits ten assistant turns after %s',
    async (toolName) => {
      expect(
        await getTaskReminderAttachments(
          [taskMutation(toolName), ...idleAssistantTurns(9)],
          taskStore,
          true,
        ),
      ).toEqual([]);

      expect(
        await getTaskReminderAttachments(
          [taskMutation(toolName), ...idleAssistantTurns(10)],
          taskStore,
          true,
        ),
      ).toEqual([
        {
          type: 'task_reminder',
          itemCount: 2,
          content: [
            {
              id: '1',
              subject: 'Visible task',
              description: 'details',
              status: 'pending',
              blocks: [],
              blockedBy: [],
            },
            {
              id: '2',
              subject: 'Internal task',
              description: '',
              status: 'pending',
              blocks: [],
              blockedBy: [],
              metadata: { _internal: true },
            },
          ],
        },
      ]);
    },
  );

  // 【補足】履歴が空（会話開始直後）なら通知しない。
  it('does not emit for empty history', async () => {
    expect(await getTaskReminderAttachments([], taskStore, true)).toEqual([]);
  });

  // 【補足】未完了（pending / in_progress）のタスクがあるときだけ通知し、0 件や全部完了済みなら通知しないこと。
  // `satisfies` は「値がこの型に適合するか検査しつつ、推論された具体的な型は保つ」TypeScript の演算子（Java には無い）。
  it.each([
    { statuses: [], expected: 0 },
    { statuses: ['completed', 'completed'], expected: 0 },
    { statuses: ['completed', 'pending'], expected: 1 },
    { statuses: ['completed', 'in_progress'], expected: 1 },
  ] satisfies Array<{ statuses: TaskListStatus[]; expected: number }>)(
    'emits $expected reminders for task statuses $statuses',
    async ({ statuses, expected }) => {
      const listTasks = vi.fn().mockResolvedValue(
        statuses.map((status, index) => ({
          id: String(index + 1),
          subject: `Task ${index + 1}`,
          description: '',
          status,
          blocks: [],
          blockedBy: [],
        })),
      );

      expect(
        await getTaskReminderAttachments(
          idleAssistantTurns(10),
          { listTasks },
          true,
        ),
      ).toHaveLength(expected);
    },
  );

  // 【補足】JSON から復元した履歴に前回のリマインダー添付があれば、そこから 10 ターン数え直すこと
  // （セッション再開直後に通知が連発しないように）。
  it('preserves reminder throttling after transcript restoration', async () => {
    const restoredReminder = {
      type: 'attachment',
      uuid: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      attachment: {
        type: 'task_reminder',
        content: [],
        itemCount: 0,
      },
    } as Message;

    expect(
      await getTaskReminderAttachments(
        [restoredReminder, ...idleAssistantTurns(9)],
        taskStore,
        true,
      ),
    ).toEqual([]);
    expect(
      await getTaskReminderAttachments(
        [restoredReminder, ...idleAssistantTurns(10)],
        taskStore,
        true,
      ),
    ).toHaveLength(1);
  });

  // 【補足】圧縮後は要約メッセージ（isCompactSummary）から 10 ターンの数え直しを始めること。
  it('restarts the ten-turn window from compacted history', async () => {
    const compactSummary = {
      type: 'user',
      uuid: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: 'compact summary' },
      isCompactSummary: true,
    } as Message;

    expect(
      await getTaskReminderAttachments(
        [compactSummary, ...idleAssistantTurns(9)],
        taskStore,
        true,
      ),
    ).toEqual([]);
    expect(
      await getTaskReminderAttachments(
        [compactSummary, ...idleAssistantTurns(10)],
        taskStore,
        true,
      ),
    ).toHaveLength(1);
  });

  // 【補足】タスクストアが無い環境では通知しない。
  it('does not emit when the task store is unavailable', async () => {
    expect(
      await getTaskReminderAttachments(idleAssistantTurns(10), undefined, true),
    ).toEqual([]);
  });

  // 【補足】TaskUpdate ツールが使えない（無効化されている）なら、モデルは更新できないので通知しない。
  it('does not emit when TaskUpdate is unavailable', async () => {
    expect(
      await getTaskReminderAttachments(
        idleAssistantTurns(10),
        taskStore,
        false,
      ),
    ).toEqual([]);
  });
});
