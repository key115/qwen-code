/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { TaskUpdateTool } from './task-update.js';
import type { TaskUpdateParams } from './task-update.js';
import { createTask, getTask, updateTask } from '../agents/team/tasks.js';
import type { ApprovalMode, Config } from '../config/config.js';
import { runWithTeammateIdentity } from '../agents/team/identity.js';

// 【補足】このファイルの役割: TaskUpdateTool（task-update.ts）の単体テスト。
// task_update はチームの共有タスクボード上のタスクを更新するツール（状態変更・担当者 owner の割り当て・
// 内容の書き換え・依存関係 blockedBy/blocks の追加・削除）。担当者を割り当てると TeamManager の
// dispatchAssignedTask で担当チームメイトへ作業が配信される。
// 主な検証観点:
//   - プランモード必須のメンバーは承認前に「未割り当てタスクの着手」以外できない
//   - 他メンバーとの同時更新（競合）で古いスナップショットに基づく割り当てを拒否する
//   - 依存関係の参照先存在チェック・自己参照・循環（cycle）の拒否
//   - 権限 'ask' と確認ダイアログの内容
// 実ファイル I/O を使うため、Storage を一時ディレクトリに差し替えている。

// 【補足】updateTask 関数の型を取り出す型エイリアス。`typeof import(...)` でモジュール全体の型を得て、
// ['updateTask'] でその関数の型だけを参照している（実行時コードは生まない）。
type UpdateTask = (typeof import('../agents/team/tasks.js'))['updateTask'];

// 【補足】競合（race）を再現するためのフック。beforeUpdate に関数を入れておくと、
// ツールが updateTask を呼ぶ「直前」に 1 回だけ実行される（実行後は自動で undefined に戻す）。
const taskUpdateMock = vi.hoisted(() => ({
  beforeUpdate: undefined as
    | ((updateTask: UpdateTask) => Promise<void>)
    | undefined,
}));

// 【補足】tasks.js は本物を使いつつ updateTask だけラップする。
// ラッパーは beforeUpdate があれば先に実行（別メンバーの書き込みを割り込ませる）し、その後本物を呼ぶ。
vi.mock('../agents/team/tasks.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../agents/team/tasks.js')>();
  return {
    ...original,
    updateTask: async (...args: Parameters<UpdateTask>) => {
      const beforeUpdate = taskUpdateMock.beforeUpdate;
      taskUpdateMock.beforeUpdate = undefined;
      if (beforeUpdate) await beforeUpdate(original.updateTask);
      return original.updateTask(...args);
    },
  };
});

const DEFAULT_MODE = 'default' as ApprovalMode;
const PLAN_MODE = 'plan' as ApprovalMode;

// 【補足】グローバル設定ディレクトリを一時ディレクトリに差し替えるモック。
vi.mock('../config/storage.js', () => {
  let mockDir = '/tmp/test';
  return {
    Storage: {
      getGlobalQwenDir: () => mockDir,
    },
    __setMockGlobalDir: (d: string) => {
      mockDir = d;
    },
  };
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { __setMockGlobalDir } = (await import('../config/storage.js')) as any;

let tmpDir: string;
const TEAM = 'test-team';

function makeConfig(approvalMode = DEFAULT_MODE, teamManager: unknown = null) {
  return {
    getTeamContext: () => ({ teamName: TEAM }),
    getApprovalMode: () => approvalMode,
    getTeamManager: () => teamManager,
  } as unknown as Config;
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-update-test-'));
  __setMockGlobalDir(tmpDir);
});

afterEach(async () => {
  taskUpdateMock.beforeUpdate = undefined;
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('TaskUpdateTool', () => {
  let tool: TaskUpdateTool;

  const run = (params: TaskUpdateParams, updateTool = tool) =>
    updateTool.build(params).execute(new AbortController().signal);
  const newTask = (fields: {
    subject: string;
    description?: string;
    owner?: string;
  }) => createTask(TEAM, { description: 'desc', ...fields });
  const PLANNER = {
    agentName: 'planner',
    teamName: TEAM,
    agentId: 'planner@test-team',
    isTeamLead: false,
    planModeRequired: true,
  };
  /** One call as a plan-required teammate that has no approval yet. （まだ承認を受けていないプランモード必須のチームメイトとして 1 回呼び出す） */
  const runAsPlanner = (params: TaskUpdateParams) =>
    runWithTeammateIdentity(PLANNER, () =>
      run(params, new TaskUpdateTool(makeConfig(PLAN_MODE))),
    );
  /** Installs a team manager with a spied dispatch; returns the spy. （配信 dispatch を spy にした TeamManager を設定し、その spy を返す） */
  function useDispatchSpy() {
    const dispatchAssignedTask = vi.fn(async () => true);
    const teamManager = {
      validateTaskOwner: vi.fn(() => undefined),
      dispatchAssignedTask,
    };
    tool = new TaskUpdateTool(makeConfig(DEFAULT_MODE, teamManager));
    return dispatchAssignedTask;
  }
  /** Installs a team manager that records each dispatched owner. （配信された担当者名を記録する TeamManager を設定する） */
  function useOwnerRecorder(validateTaskOwner: () => undefined) {
    const dispatchedOwners: string[] = [];
    const teamManager = {
      validateTaskOwner,
      dispatchAssignedTask: vi.fn(async (task: { owner?: string }) => {
        if (task.owner) dispatchedOwners.push(task.owner);
        return true;
      }),
    };
    tool = new TaskUpdateTool(makeConfig(DEFAULT_MODE, teamManager));
    return dispatchedOwners;
  }
  /** Lands `updates` (as alice) just before the tool's own write. （ツール自身の書き込みの直前に、alice として `updates` を書き込ませる＝競合の再現） */
  function raceUpdate(taskId: string, updates: Parameters<UpdateTask>[2]) {
    taskUpdateMock.beforeUpdate = async (realUpdateTask) => {
      await realUpdateTask(TEAM, taskId, updates, { callerName: 'alice' });
    };
  }

  beforeEach(() => {
    tool = new TaskUpdateTool(makeConfig());
  });

  it('has the correct name', () => {
    expect(tool.name).toBe('task_update');
  });

  it('updates a task status', async () => {
    const task = await newTask({ subject: 'Test' });
    const result = await run({ taskId: task.id, status: 'completed' });
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('completed');
  });

  it('deletes a task with status "deleted"', async () => {
    const task = await newTask({ subject: 'Delete me' });
    const result = await run({ taskId: task.id, status: 'deleted' });
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('deleted');
  });

  it('returns error for non-existent task', async () => {
    const result = await run({ taskId: '999', status: 'completed' });
    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('not found');
  });

  it('reports not-found, not a derived refusal, for a missing task', async () => {
    // Existence must be answered before the assignment gates: with a missing
    // task, the blocked-by set built from this call's addBlockedBy (and the
    // owner validation) would otherwise give a wrong, dead-end reason. The
    // blocker must exist so the up-front referenced-ids check passes and only
    // the primary-task existence check can answer; a missing referenced id
    // would satisfy the same assertions alone and blind this pin to its fix.
    //
    // 日本語
    // 存在チェックは割り当て関連のチェックより先に答えなければならない。対象タスクが無いのに
    // この呼び出しの addBlockedBy から作った依存集合（や owner 検証）で判断すると、
    // 誤った・行き詰まる理由（「blocked by ...」）を返してしまう。
    // ブロッカー側のタスクは実在させておく。そうすれば最初の「参照 ID の存在チェック」は通り、
    // 主対象タスクの存在チェックだけが応答できる。参照 ID が欠けていると、それだけで同じ検証が
    // 満たされてしまい、このテストが修正内容を正しく固定（pin）できなくなる。
    const blocker = await newTask({
      subject: 'Blocker',
      description: 'Referenced by the missing task',
    });
    const result = await run({
      taskId: '999',
      status: 'in_progress',
      owner: 'alice',
      addBlockedBy: [blocker.id],
    });
    expect(result.error).toBeDefined();
    expect(String(result.llmContent)).toContain('not found');
    expect(String(result.llmContent)).not.toContain('blocked by');
  });

  // 【補足】以下 3 つはプランモード必須メンバーの制限。
  // 承認前でも「未割り当ての pending タスクを自分で着手（claim）」することは許可（計画を立てる対象を持つため）。
  // 一方で説明文の書き換えや、完了済みタスクの再着手は拒否する（承認の迂回を防ぐ）。
  it('allows plan-required teammates to claim a task before approval', async () => {
    const task = await newTask({ subject: 'Plan first' });

    const result = await runAsPlanner({
      taskId: task.id,
      status: 'in_progress',
    });

    expect(result.error).toBeUndefined();
    const reloaded = await getTask(TEAM, task.id);
    expect(reloaded?.status).toBe('in_progress');
    expect(reloaded?.owner).toBe('planner');
  });

  it('blocks plan-required teammates from mutating tasks before approval', async () => {
    const task = await newTask({ subject: 'Plan first' });

    const result = await runAsPlanner({
      taskId: task.id,
      description: 'New executable instruction.',
    });

    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('waiting for leader approval');
    const reloaded = await getTask(TEAM, task.id);
    expect(reloaded?.description).toBe('desc');
  });

  it('does not let plan-required teammates reclaim non-pending tasks before approval', async () => {
    const task = await newTask({ subject: 'Completed' });
    await run({ taskId: task.id, status: 'completed' });

    const result = await runAsPlanner({
      taskId: task.id,
      status: 'in_progress',
    });

    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('unowned pending task');
    const reloaded = await getTask(TEAM, task.id);
    expect(reloaded?.status).toBe('completed');
  });

  // 【補足】担当者の付け替え: 現担当（alice）が作業中でも bob に再割り当てでき、bob に配信される。
  // 次のテストでは、検証は新担当（bob）だけに行い、旧担当（alice）の稼働状況は見ないことを確認する
  // （旧担当が応答不能になったときの回復手段として付け替えを使えるようにするため）。
  it('allows sequential reassignment while the current owner is active', async () => {
    const dispatchedOwners = useOwnerRecorder(() => undefined);
    const task = await newTask({ subject: 'Assigned', owner: 'alice' });
    await updateTask(TEAM, task.id, { status: 'in_progress' });

    const result = await run({ taskId: task.id, owner: 'bob' });

    expect(result.error).toBeUndefined();
    expect(dispatchedOwners).toEqual(['bob']);
    expect((await getTask(TEAM, task.id))?.owner).toBe('bob');
  });

  it('reassigns without consulting the previous owner activity', async () => {
    const validateTaskOwner = vi.fn(() => undefined);
    const dispatchedOwners = useOwnerRecorder(validateTaskOwner);
    const task = await newTask({ subject: 'Recovery', owner: 'alice' });
    await updateTask(TEAM, task.id, { status: 'in_progress' });

    const result = await run({ taskId: task.id, owner: 'bob' });

    expect(result.error).toBeUndefined();
    expect(validateTaskOwner).toHaveBeenCalledWith('bob');
    expect(validateTaskOwner).not.toHaveBeenCalledWith('alice');
    expect(dispatchedOwners).toEqual(['bob']);
    expect((await getTask(TEAM, task.id))?.owner).toBe('bob');
  });

  // 【補足】以下 4 つは競合（race）テスト。ツールがタスクを読み込んだ後、書き込む前に
  // alice が別の更新を割り込ませる（raceUpdate）。古いスナップショット（stale snapshot）に基づく
  // 担当・状態の変更は拒否し、配信（dispatch）もしないこと。二重割り当てや完了済みタスクの再配信を防ぐ。
  // 内容（subject 等）だけの更新は競合しても安全なので成功させ、配信だけ行わない。
  it('rejects an owner update from a stale unowned snapshot', async () => {
    const dispatchAssignedTask = useDispatchSpy();
    const task = await newTask({ subject: 'Pending' });
    raceUpdate(task.id, { status: 'in_progress', owner: 'alice' });

    const result = await run({ taskId: task.id, owner: 'bob' });

    expect(result.error).toBeDefined();
    expect(result.error?.message).toContain('owner changed');
    expect(result.error?.message).toContain('content-only task_update');
    expect(result.error?.message).toContain(
      'without re-delivering the assignment',
    );
    expect(dispatchAssignedTask).not.toHaveBeenCalled();
    expect(await getTask(TEAM, task.id)).toMatchObject({
      status: 'in_progress',
      owner: 'alice',
    });
  });

  it('rejects an assignment from a stale status snapshot', async () => {
    const dispatchAssignedTask = useDispatchSpy();
    const task = await newTask({ subject: 'Assigned', owner: 'alice' });
    await updateTask(TEAM, task.id, { status: 'in_progress' });
    raceUpdate(task.id, { status: 'completed' });

    const result = await run({
      taskId: task.id,
      status: 'in_progress',
      owner: 'bob',
    });

    expect(result.error).toBeDefined();
    expect(result.error?.message).toContain('status changed');
    expect(dispatchAssignedTask).not.toHaveBeenCalled();
    expect(await getTask(TEAM, task.id)).toMatchObject({
      status: 'completed',
      owner: 'alice',
    });
  });

  it('rejects a status-only update from a stale snapshot', async () => {
    const dispatchAssignedTask = useDispatchSpy();
    const task = await newTask({ subject: 'Pending' });
    raceUpdate(task.id, { status: 'in_progress', owner: 'alice' });

    const result = await run({ taskId: task.id, status: 'completed' });

    expect(result.error).toBeDefined();
    expect(result.error?.message).toContain('owner changed');
    expect(result.error?.message).toContain('status changed');
    expect(result.error?.message).not.toContain('without re-delivering');
    expect(dispatchAssignedTask).not.toHaveBeenCalled();
    expect(await getTask(TEAM, task.id)).toMatchObject({
      status: 'in_progress',
      owner: 'alice',
    });
  });

  it('does not dispatch during a stale content-only update', async () => {
    const dispatchAssignedTask = useDispatchSpy();
    const task = await newTask({ subject: 'Pending' });
    raceUpdate(task.id, { status: 'in_progress', owner: 'alice' });

    const result = await run({ taskId: task.id, subject: 'New title' });

    expect(result.error).toBeUndefined();
    expect(dispatchAssignedTask).not.toHaveBeenCalled();
    expect(await getTask(TEAM, task.id)).toMatchObject({
      subject: 'New title',
      status: 'in_progress',
      owner: 'alice',
    });
  });

  it('validates required taskId', () => {
    expect(() => tool.build({} as never)).toThrow();
  });

  it('rejects addBlockedBy that references a missing task', async () => {
    const task = await newTask({ subject: 'Test' });
    const result = await run({ taskId: task.id, addBlockedBy: ['999'] });
    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('not found');
    expect(result.llmContent).toContain('#999');

    // Primary task must remain unchanged when validation fails so
    // the model can retry with a real id.
    // 日本語: 検証に失敗したら主対象タスクは変更しないこと。モデルが正しい ID で再試行できるようにするため。
    const reloaded = await getTask(TEAM, task.id);
    expect(reloaded?.blockedBy ?? []).toEqual([]);
  });

  it('rejects addBlocks that references a missing task', async () => {
    const task = await newTask({ subject: 'Test' });
    const result = await run({ taskId: task.id, addBlocks: ['999'] });
    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('#999');
  });

  // 【補足】依存関係は双方向に記録される: A.blockedBy に B を入れると、B.blocks にも A が入る。
  it('mirrors dependency edges when both ids exist', async () => {
    const a = await newTask({ subject: 'A', description: 'a' });
    const b = await newTask({ subject: 'B', description: 'b' });
    const result = await run({ taskId: a.id, addBlockedBy: [b.id] });
    expect(result.error).toBeUndefined();

    const aReloaded = await getTask(TEAM, a.id);
    const bReloaded = await getTask(TEAM, b.id);
    expect(aReloaded?.blockedBy).toContain(b.id);
    expect(bReloaded?.blocks).toContain(a.id);
  });

  it('does not re-block a dependent when completing with addBlocks in the same call', async () => {
    // Regression (verified repro): task_update({ status:'completed',
    // addBlocks:['2'] }) merged the edge, ran completion-unblock (a no-op, as
    // the reciprocal blockedBy didn't exist yet), then the addBlocks
    // reciprocal re-added blockedBy:['1'], leaving task 2 permanently blocked
    // by completed task 1 so auto-claim never picked it up. The tool now skips
    // the addBlocks reciprocal when the same call completes the task.
    //
    // 日本語
    // 退行（regression）防止（実際に再現を確認済み）: task_update({ status:'completed', addBlocks:['2'] })
    // では、以前は次の順で処理されていた:
    //   1. 依存エッジをマージ
    //   2. 完了時のブロック解除を実行（逆向きの blockedBy がまだ無いので何もしない）
    //   3. addBlocks の逆向き処理でタスク 2 に blockedBy:['1'] を再追加
    // 結果、タスク 2 は完了済みのタスク 1 に永久にブロックされ、自動着手（auto-claim）されなかった。
    // 現在のツールは、同じ呼び出しでタスクを完了させる場合は addBlocks の逆向き処理を省略する。
    const a = await newTask({ subject: 'A', description: 'a' });
    const b = await newTask({ subject: 'B', description: 'b' });

    const result = await run({
      taskId: a.id,
      status: 'completed',
      addBlocks: [b.id],
    });
    expect(result.error).toBeUndefined();

    const aReloaded = await getTask(TEAM, a.id);
    const bReloaded = await getTask(TEAM, b.id);
    expect(aReloaded?.status).toBe('completed');
    // The completed blocker must leave b claimable, not blocked.
    // 日本語: 完了済みのブロッカーは b をブロックせず、着手可能な状態にしておかなければならない。
    expect(bReloaded?.blockedBy ?? []).toEqual([]);
  });

  it('rejects a self-edge', async () => {
    // A task blocked by itself can never be auto-claimed (non-empty
    // blockedBy) and can never complete to unblock itself — a silent
    // permanent deadlock if accepted.
    // 日本語: 自分自身にブロックされたタスクは（blockedBy が空でないため）自動着手されず、
    // 自分を解除するために完了することもできない。受け入れると黙って永久デッドロックになる。
    const task = await newTask({ subject: 'T', description: 'd' });
    const result = await run({ taskId: task.id, addBlockedBy: [task.id] });
    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('itself');

    const reloaded = await getTask(TEAM, task.id);
    expect(reloaded?.blockedBy ?? []).toEqual([]);
  });

  it('rejects an edge that closes a dependency cycle', async () => {
    const a = await newTask({ subject: 'A', description: 'a' });
    const b = await newTask({ subject: 'B', description: 'b' });
    const c = await newTask({ subject: 'C', description: 'c' });

    // a → b → c (blocks direction), then closing c → a must fail.
    // 日本語: a → b → c（blocks の向き）を作った後、c → a を足して輪を閉じる操作は失敗しなければならない。
    let result = await run({ taskId: b.id, addBlockedBy: [a.id] });
    expect(result.error).toBeUndefined();
    result = await run({ taskId: c.id, addBlockedBy: [b.id] });
    expect(result.error).toBeUndefined();

    result = await run({ taskId: a.id, addBlockedBy: [c.id] });
    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('cycle');

    // The rejected edge must not be half-persisted.
    // 日本語: 拒否したエッジが片側だけ保存された中途半端な状態になってはならない。
    const aReloaded = await getTask(TEAM, a.id);
    expect(aReloaded?.blockedBy ?? []).toEqual([]);
  });

  // ─── Permission surface ───────────────────────────────────
  // Mirrors task-create: a regression back to 'allow' or the base ''
  // classifier sentinel re-opens the instruction-rewrite path.
  //
  // 日本語
  // ─── 権限まわり ───
  // task-create と同じ理由。既定権限が 'allow' や基底の ''（分類器に何も渡さない目印）に戻ると、
  // タスクの指示文を書き換えて他メンバーに実行させる経路が再び開いてしまう。

  it("defaults to 'ask' permission", async () => {
    const invocation = tool.build({ taskId: '1', status: 'completed' });
    await expect(invocation.getDefaultPermission()).resolves.toBe('ask');
  });

  it('projects the mutating fields to the AUTO classifier', () => {
    const projected = tool.toAutoClassifierInput({
      taskId: '1',
      status: 'in_progress',
      owner: 'worker',
      description: 'rewritten instruction',
    });
    expect(projected).toMatchObject({
      taskId: '1',
      status: 'in_progress',
      owner: 'worker',
      description: 'rewritten instruction',
    });
  });

  it('shows an updated description in the confirmation prompt', async () => {
    const invocation = tool.build({
      taskId: '7',
      description: 'New instruction text the teammate will execute.',
    });
    const details = await invocation.getConfirmationDetails(
      new AbortController().signal,
    );
    expect(details.type).toBe('info');
    expect((details as { prompt: string }).prompt).toContain(
      'New instruction text the teammate will execute.',
    );
  });
});
