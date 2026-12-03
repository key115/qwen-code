/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Message } from '../../protocol/transcript/message.js';
import type { ModelToolUseBlock } from '../../provider/event/modelCompleteEvent.js';
import type { TaskStore } from '../../tasks/task-store.js';
import { TASK_MUTATION_TOOL_NAMES } from '../../tools/tool-names.js';
import { BRAND_FIXED_ENV_PREFIX } from '../../config/brand.js';
import { TaskReminderAttachment } from '../types.js';
import { isThinkingOnlyMessage } from './todo-generators.js';

// 【補足】このファイルの役割:
// - 永続化されたタスク（TaskCreate / TaskUpdate ツールで管理するタスク一覧）がしばらく更新されて
//   いないとき、未完了タスクの一覧を task_reminder 添付としてモデルに思い出させる。
// - 呼び出し元は attachments/get-attachments.ts の getAttachments()（Layer 2）。タスクはディスク上の
//   TaskStore から読むので、圧縮・resume・別プロセスによる更新の後もリマインダーが機能する。
// - todo-generators.ts（write_todos 用のリマインダー）と同じ考え方で、カウントは会話履歴から導出する。

// 【補足】TURNS_SINCE_UPDATE: タスク更新ツールが最後に呼ばれてから必要なアシスタントターン数。
// TURNS_BETWEEN_REMINDERS: 前回のリマインダーから必要なアシスタントターン数。両方を満たしたときだけ通知する。
export const TASK_REMINDER_CONFIG = {
  TURNS_SINCE_UPDATE: 10,
  TURNS_BETWEEN_REMINDERS: 10,
} as const;

// 【補足】次のいずれかなら何もしない: TaskStore が無い、タスク更新ツールが無効、履歴が空、
// 環境変数 `<ブランド接頭辞>TASK_REMINDER_MODE` が 'off'。
// 間隔の条件を満たしたらタスク一覧を非同期に読み、未完了（completed 以外）が 1 件でもあれば
// 全タスクを添付に含める。ディスク読み込みは間隔判定の後に行い、無駄な I/O を避けている。
export async function getTaskReminderAttachments(
  messages: readonly Message[] | undefined,
  taskStore: Pick<TaskStore, 'listTasks'> | undefined,
  isTaskUpdateToolEnabled: boolean,
): Promise<TaskReminderAttachment[]> {
  if (
    !taskStore ||
    !isTaskUpdateToolEnabled ||
    !messages ||
    messages.length === 0 ||
    process.env[`${BRAND_FIXED_ENV_PREFIX}TASK_REMINDER_MODE`] === 'off'
  ) {
    return [];
  }

  const { turnsSinceLastUpdate, turnsSinceLastReminder } =
    deriveTaskReminderCounts(messages);
  if (
    turnsSinceLastUpdate < TASK_REMINDER_CONFIG.TURNS_SINCE_UPDATE ||
    turnsSinceLastReminder < TASK_REMINDER_CONFIG.TURNS_BETWEEN_REMINDERS
  ) {
    return [];
  }

  const tasks = await taskStore.listTasks();
  if (!tasks.some((task) => task.status !== 'completed')) return [];

  return [
    new TaskReminderAttachment({
      type: 'task_reminder',
      content: tasks,
      itemCount: tasks.length,
    }),
  ];
}

// 【補足】履歴を末尾から走査し、2 つのカウントを同時に求める:
//   - turnsSinceLastUpdate: タスク変更ツール（TASK_MUTATION_TOOL_NAMES）の tool_use を含む
//     アシスタントメッセージに当たるまでの、アシスタントメッセージ数。
//   - turnsSinceLastReminder: task_reminder 添付に当たるまでの、アシスタントメッセージ数。
// 思考（thinking）ブロックだけのメッセージはターンとして数えない。両方見つかったら走査を打ち切る。
// `(block): block is ModelToolUseBlock => ...` は型ガードで、find の結果の型を tool_use ブロックに絞る。
function deriveTaskReminderCounts(messages: readonly Message[]): {
  turnsSinceLastUpdate: number;
  turnsSinceLastReminder: number;
} {
  let turnsSinceLastUpdate = 0;
  let turnsSinceLastReminder = 0;
  let foundUpdate = false;
  let foundReminder = false;

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.type === 'assistant') {
      if (isThinkingOnlyMessage(message.message.content)) continue;
      if (!foundUpdate) {
        const mutation = message.message.content.find(
          (block): block is ModelToolUseBlock =>
            block.type === 'tool_use' &&
            TASK_MUTATION_TOOL_NAMES.has(block.name),
        );
        if (mutation) foundUpdate = true;
        else turnsSinceLastUpdate += 1;
      }
      if (!foundReminder) turnsSinceLastReminder += 1;
    } else if (
      message.type === 'attachment' &&
      message.attachment.type === 'task_reminder'
    ) {
      foundReminder = true;
    }
    if (foundUpdate && foundReminder) break;
  }

  return { turnsSinceLastUpdate, turnsSinceLastReminder };
}
