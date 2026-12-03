/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チームで共有するタスクリスト（config.getTaskStore()）から、
// チームメイトが未着手のタスクを「早い者勝ち」で引き受ける（claim）／手放す（release）処理。
// 主な呼び出し元: agents/subagent-tool.ts
//   - チームメイト起動時に最初のタスクを claim し、起動失敗時のロールバックで release する
//   - アイドル中の waitForTeammateInput() で次のタスクを claim し、buildClaimedTaskPrompt() で入力にする

import type { Config } from '../../config/config.js';
import { isInternalTask, type TaskListItem } from '../../tasks/task-list-types.js';

// 【補足】引き受けたタスクを、チームメイトへの次のクエリ（プロンプト文字列）に変換する。
// 「未完了タスクをすべて片付けよ、まずは #id から」という指示に件名と説明を付ける。
export function buildClaimedTaskPrompt(task: TaskListItem): string {
  const description = task.description ? `\n\n${task.description}` : '';
  return `Complete all open tasks. Start with task #${task.id}:\n\n${task.subject}${description}`;
}

// 【補足】引き受け可能なタスクを 1 つ探して owner に割り当て、in_progress にする。無ければ null。
// 候補の条件: 内部タスク（metadata._internal）でない / pending / 担当者なし /
// blockedBy（先行タスク）がすべて完了済み。
// 複数のチームメイトが同時に claim しうるため、候補ごとに withTaskMutation()（タスク単位のロック）内で
// 最新状態を読み直し、条件を再確認してから更新する（楽観的な候補選定 + ロック内での再検証）。
// 先に他者に取られていれば null が返り、次の候補へ進む。
export async function claimNextAvailableTask(
  config: Config,
  owner: string,
): Promise<TaskListItem | null> {
  const taskStore = config.getTaskStore();
  const snapshot = await taskStore.listTasks();
  const openTaskIds = new Set(
    snapshot
      .filter((task) => task.status !== 'completed')
      .map((task) => task.id),
  );
  const candidates = snapshot.filter(
    (task) =>
      !isInternalTask(task) &&
      task.status === 'pending' &&
      !task.owner &&
      task.blockedBy.every((taskId) => !openTaskIds.has(taskId)),
  );

  for (const candidate of candidates) {
    const claimed = await taskStore.withTaskMutation(
      candidate.id,
      async (mutation) => {
        const current = await mutation.getTask();
        if (
          !current ||
          current.status !== 'pending' ||
          current.owner ||
          current.blockedBy.some((taskId) => openTaskIds.has(taskId))
        ) {
          return null;
        }
        return mutation.updateTask({
          owner,
          status: 'in_progress',
        });
      },
    );
    if (claimed) return claimed;
  }

  return null;
}

// 【補足】claim を取り消す。ロック内で「in_progress かつ担当者が owner 本人」の場合だけ
// 担当者を外して pending に戻す。他人のタスクや完了済みタスクは触らない。
// 戻り値は実際に解放できたかどうか。
export async function releaseClaimedTask(
  config: Config,
  taskId: string,
  owner: string,
): Promise<boolean> {
  const released = await config
    .getTaskStore()
    .withTaskMutation(taskId, async (mutation) => {
      const current = await mutation.getTask();
      if (
        !current ||
        current.status !== 'in_progress' ||
        current.owner !== owner
      ) {
        return null;
      }
      return mutation.updateTask({
        owner: null,
        status: 'pending',
      });
    });
  return released !== null;
}
