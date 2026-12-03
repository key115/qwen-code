/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agent-team-task-coordination.ts（チーム共有タスクリストからの
// タスク引き受け（claim）と、その取り消し（release））のテスト。
// アイドルのチームメイトは「担当者がおらず、ブロックもされていない pending タスク」を自動で引き受けて作業を始める。
// 複数のチームメイトが同時に引き受けようとしても、1 つのタスクが二重に割り当てられないことが重要。
// TaskStore は一時ディレクトリ上の本物を使い、ファイルロックを含めた実際の動作で検証する。
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../../config/config.js';
import { TaskStore } from '../../tasks/task-store.js';
import {
  buildClaimedTaskPrompt,
  claimNextAvailableTask,
  releaseClaimedTask,
} from './agent-team-task-coordination.js';

describe('agent team task coordination', () => {
  let rootDir: string;
  let taskStore: TaskStore;
  let config: Config;

  // 【補足】一時ディレクトリに TaskStore を作り、getTaskStore() だけを持つ Config のスタブを用意する。
  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(os.tmpdir(), 'test-team-tasks-'));
    taskStore = new TaskStore(rootDir, 'session-root');
    config = {
      getTaskStore: () => taskStore,
    } as unknown as Config;
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  // 【補足】引き受け対象の選び方を検証する。3 つのタスクを用意:
  //   - blocker: 既に team-lead が担当中（in_progress） → 対象外
  //   - blocked: blocker が終わるまでブロックされている → 対象外
  //   - available: 担当者なし・ブロックなしの pending → これが選ばれる
  // 引き受けたタスクは owner が 'architect'、status が in_progress になり、
  // buildClaimedTaskPrompt() で「Start with task #ID」を含むプロンプトに変換されることも確認する。
  // `claimed!` は「null ではない」と TypeScript に伝える非 null アサーション（実行時チェックは無い）。
  it('claims the first unowned and unblocked pending task', async () => {
    const blocker = await taskStore.createTask({
      subject: 'Prepare API',
      description: 'Define the API',
    });
    await taskStore.updateTask(blocker.id, {
      status: 'in_progress',
      owner: 'team-lead',
    });
    const blocked = await taskStore.createTask({
      subject: 'Implement client',
      description: 'Use the API',
    });
    await taskStore.updateTask(blocked.id, {
      addBlockedBy: [blocker.id],
    });
    const available = await taskStore.createTask({
      subject: 'Write migration notes',
      description: 'Document compatibility',
    });

    const claimed = await claimNextAvailableTask(config, 'architect');

    expect(claimed).toMatchObject({
      id: available.id,
      owner: 'architect',
      status: 'in_progress',
    });
    expect(buildClaimedTaskPrompt(claimed!)).toContain(
      `Start with task #${available.id}`,
    );
  });

  // 【補足】2 人のチームメイトが同時（Promise.all）にタスクを引き受けようとしても、
  // タスクが 1 つしか無ければ成功するのは片方だけ（もう片方は null）であることを検証する。
  // ロックによる排他が無いと、同じタスクを 2 人が並行して作業してしまう。
  it('does not assign one task to two teammates', async () => {
    const task = await taskStore.createTask({
      subject: 'Review implementation',
      description: 'Check behavior',
    });

    const [first, second] = await Promise.all([
      claimNextAvailableTask(config, 'architect'),
      claimNextAvailableTask(config, 'reviewer'),
    ]);

    const claims = [first, second].filter((entry) => entry !== null);
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({
      id: task.id,
      status: 'in_progress',
    });
  });

  // 【補足】チームメイトの起動に失敗したときの取り消し処理を検証する。
  // 担当者本人（reviewer）以外（architect）が取り消そうとしても false で何もしない。
  // 本人による取り消しは true となり、タスクは pending に戻って owner プロパティが削除される
  // （＝他のチームメイトが再び引き受けられる状態になる）。
  // 担当者を確認するのは、その間に別のチームメイトが引き受け直したタスクを誤って手放さないため。
  it('releases only a task still owned by the failed teammate launch', async () => {
    const task = await taskStore.createTask({
      subject: 'Review implementation',
      description: 'Check behavior',
    });
    await claimNextAvailableTask(config, 'reviewer');

    await expect(
      releaseClaimedTask(config, task.id, 'architect'),
    ).resolves.toBe(false);
    await expect(
      releaseClaimedTask(config, task.id, 'reviewer'),
    ).resolves.toBe(true);

    expect(await taskStore.getTask(task.id)).toMatchObject({
      id: task.id,
      status: 'pending',
    });
    expect(await taskStore.getTask(task.id)).not.toHaveProperty('owner');
  });
});
