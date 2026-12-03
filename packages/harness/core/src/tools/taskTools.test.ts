/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ENV_AGENT_TEAMS, ENV_CONFIG_DIR } from '../config/brand.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { TaskStore } from '../tasks/task-store.js';
import {
  TaskCreateTool,
  TaskGetTool,
  TaskListTool,
  TaskUpdateTool,
} from './taskTools.js';
import { TASK_UPDATE_DECLARATION } from './definitions/taskTools.js';
import {
  registerTeammateController,
  resetTeammateControllersForTest,
} from '../agents/teams/agent-team-controller.js';
import {
  readAgentTeamConfig,
  upsertAgentTeamMember,
} from '../agents/teams/agent-team-runtime.js';
import { deriveSessionTeamName } from '../agents/teams/agent-teams-feature.js';
import { _resetConfigHomeDirCache } from '../utils/paths.js';
import { runWithAgentContext } from '../utils/agentContext.js';

// 【補足】このファイルの役割: taskTools.ts のタスク管理ツール群（TaskCreate / TaskGet / TaskList /
// TaskUpdate）のテスト。これらはモデルが作業を ToDo 形式で管理するためのツールで、
// 実データは tasks/task-store.ts の TaskStore（一時ディレクトリ上のファイル）に保存される。
// 検証内容: 基本の CRUD、モデルに返すテキスト形式、フック（hook）による作成/完了のブロック、
// 同時更新時のフック 1 回保証、一覧の表示フィルタ、エージェントチーム（Agent Teams）での
// 担当者（owner）自動設定・チームメイトへの通知、モデルが送りがちな別名パラメータの補正。
describe('task tools', () => {
  let rootDir: string;
  let store: TaskStore;
  let config: Config;

  // 【補足】テストごとに一時ディレクトリに TaskStore を作り、フックシステムなし（undefined）の
  // 最小 Config スタブを用意する。afterEach ではチームメイトコントローラー・環境変数スタブ
  // （vi.stubEnv）・設定ディレクトリのキャッシュも元に戻し、テスト間の干渉を防ぐ。
  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-tools-test-'));
    store = new TaskStore(rootDir, 'session');
    config = {
      getTaskStore: () => store,
      getHookSystem: () => undefined,
    } as unknown as Config;
  });

  afterEach(async () => {
    resetTeammateControllersForTest();
    vi.unstubAllEnvs();
    _resetConfigHomeDirCache();
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  // 【補足】TaskUpdate の入力スキーマ（JSON Schema）が taskId 必須のシンプルな object で、
  // anyOf を使っていないことを確認する。上流（互換対象の仕様）と同じ形に保ち、
  // anyOf を扱えない LLM プロバイダーでもツール定義が通るようにするため【推測】。
  it('uses an upstream-compatible TaskUpdate input schema', () => {
    expect(TASK_UPDATE_DECLARATION.parametersJsonSchema).toMatchObject({
      type: 'object',
      required: ['taskId'],
    });
    expect(TASK_UPDATE_DECLARATION.parametersJsonSchema).not.toHaveProperty(
      'anyOf',
    );
  });

  // 【補足】作成 → 取得 → 更新 → 一覧 の基本フローを通しで確認する。
  // llmContent はモデルに返す文字列、toolUseResult は構造化された結果（UI/SDK 向け）。
  // buildAndExecute() はパラメータ検証（build）と実行（execute）をまとめて行うヘルパー。
  it('creates, gets, updates, and lists tasks', async () => {
    const create = await new TaskCreateTool(config).buildAndExecute(
      { subject: 'Implement feature', description: 'Acceptance criteria' },
      new AbortController().signal,
    );
    expect(create.llmContent).toContain('Task #1 created successfully');
    expect(create.toolUseResult).toEqual({
      task: { id: '1', subject: 'Implement feature' },
    });

    const get = await new TaskGetTool(config).buildAndExecute(
      { taskId: '1' },
      new AbortController().signal,
    );
    expect(get.llmContent).toContain('Task #1: Implement feature');
    expect(get.toolUseResult).toEqual({
      task: {
        id: '1',
        subject: 'Implement feature',
        description: 'Acceptance criteria',
        status: 'pending',
        blocks: [],
        blockedBy: [],
      },
    });

    const update = await new TaskUpdateTool(config).buildAndExecute(
      { taskId: '1', status: 'in_progress', owner: 'worker-1' },
      new AbortController().signal,
    );
    expect(update.llmContent).toBe('Updated task #1 owner, status');
    expect(update.toolUseResult).toEqual({
      success: true,
      taskId: '1',
      updatedFields: ['owner', 'status'],
      statusChange: { from: 'pending', to: 'in_progress' },
    });

    const list = await new TaskListTool(config).buildAndExecute(
      {},
      new AbortController().signal,
    );
    expect(list.llmContent).toContain(
      '#1 [in_progress] Implement feature (worker-1)',
    );
    expect(list.toolUseResult).toEqual({
      tasks: [
        {
          id: '1',
          subject: 'Implement feature',
          status: 'in_progress',
          owner: 'worker-1',
          blockedBy: [],
        },
      ],
    });
  });

  // 【補足】空一覧・存在しないタスク・依存なしの詳細・削除（status='deleted'）それぞれで、
  // モデルに返す文言と構造化結果が決められた形式になっていることを確認する。
  // 存在しないタスクの取得はエラーではなく 'Task not found'（task: null）を返す点に注意。
  it('uses the task result text protocol', async () => {
    const emptyList = await new TaskListTool(config).buildAndExecute(
      {},
      new AbortController().signal,
    );
    expect(emptyList.llmContent).toBe('No tasks found');
    expect(emptyList.toolUseResult).toEqual({ tasks: [] });

    const missing = await new TaskGetTool(config).buildAndExecute(
      { taskId: 'missing' },
      new AbortController().signal,
    );
    expect(missing.llmContent).toBe('Task not found');
    expect(missing.error).toBeUndefined();
    expect(missing.toolUseResult).toEqual({ task: null });

    const missingUpdate = await new TaskUpdateTool(config).buildAndExecute(
      { taskId: 'missing', status: 'completed' },
      new AbortController().signal,
    );
    expect(missingUpdate.toolUseResult).toEqual({
      success: false,
      taskId: 'missing',
      updatedFields: [],
      error: 'Task not found',
    });

    await store.createTask({
      subject: 'First',
      description: 'No dependencies',
    });
    const details = await new TaskGetTool(config).buildAndExecute(
      { taskId: '1' },
      new AbortController().signal,
    );
    expect(details.llmContent).toBe(
      'Task #1: First\nStatus: pending\nDescription: No dependencies',
    );

    const deleted = await new TaskUpdateTool(config).buildAndExecute(
      { taskId: '1', status: 'deleted' },
      new AbortController().signal,
    );
    expect(deleted.llmContent).toBe('Updated task #1 deleted');
    expect(deleted.toolUseResult).toEqual({
      success: true,
      taskId: '1',
      updatedFields: ['deleted'],
    });
  });

  // 【補足】TaskCreated フックがブロック（blocked: true）を返したら、作成済みタスクを取り消し
  // （ロールバック）、フックの理由をエラーとして返すことを確認する。
  // フックはユーザーが設定する外部スクリプトで、ポリシー違反のタスク作成を拒否できる。
  it('rolls back a created task when the hook blocks', async () => {
    const finalOutput = {
      shouldStopExecution: vi.fn().mockReturnValue(false),
      getBlockingError: vi
        .fn()
        .mockReturnValue({ blocked: true, reason: 'policy rejected task' }),
    };
    config = {
      getTaskStore: () => store,
      getHookSystem: () =>
        ({
          fireTaskCreatedEvent: vi.fn().mockResolvedValue({ finalOutput }),
        }) as never,
    } as unknown as Config;

    const result = await new TaskCreateTool(config).buildAndExecute(
      { subject: 'Rejected', description: '' },
      new AbortController().signal,
    );

    expect(result.error?.message).toBe('policy rejected task');
    expect(await store.listTasks()).toEqual([]);
  });

  // 【補足】TaskCompleted フックがブロックした場合、完了状態は保存されず pending のまま残ることを確認する。
  // 例: 「テストが通っていないのに完了にしようとした」ことをフックで検出して差し戻す用途。
  it('does not persist completion when the hook blocks', async () => {
    const task = await store.createTask({ subject: 'Work', description: '' });
    const finalOutput = {
      shouldStopExecution: vi.fn().mockReturnValue(false),
      getBlockingError: vi
        .fn()
        .mockReturnValue({ blocked: true, reason: 'verification failed' }),
    };
    config = {
      getTaskStore: () => store,
      getHookSystem: () =>
        ({
          fireTaskCompletedEvent: vi.fn().mockResolvedValue({ finalOutput }),
        }) as never,
    } as unknown as Config;

    const result = await new TaskUpdateTool(config).buildAndExecute(
      { taskId: task.id, status: 'completed' },
      new AbortController().signal,
    );

    expect(result.error?.message).toBe('verification failed');
    expect(result.toolUseResult).toEqual({
      success: false,
      taskId: task.id,
      updatedFields: [],
      error: 'verification failed',
    });
    expect((await store.getTask(task.id))?.status).toBe('pending');
  });

  // 【補足】同じタスクを同時に 2 回 completed にしたとき、完了フックが 1 回しか走らないことを確認する。
  // 手順:
  // 1. 1 回目の更新を開始し、フック内で hookGate（手動で開ける Promise）により一時停止させる
  // 2. その間に 2 回目の更新を開始し、50ms 待っても終わらない（1 回目を待っている）ことを確認
  // 3. フックを解放すると、1 回目は status を更新、2 回目は変更なし（"Updated task #N" のみ）で終わる
  // 排他制御がないとフックが二重に発火し、通知や検証処理が重複してしまう。
  it('runs the completion hook once for concurrent updates of one task', async () => {
    const task = await store.createTask({ subject: 'Work', description: '' });
    let releaseHook: (() => void) | undefined;
    const hookGate = new Promise<void>((resolve) => {
      releaseHook = resolve;
    });
    let markHookStarted: (() => void) | undefined;
    const hookStarted = new Promise<void>((resolve) => {
      markHookStarted = resolve;
    });
    const fireTaskCompletedEvent = vi.fn(async () => {
      markHookStarted?.();
      await hookGate;
      return undefined;
    });
    config = {
      getTaskStore: () => store,
      getHookSystem: () =>
        ({
          fireTaskCompletedEvent,
        }) as never,
    } as unknown as Config;

    const signal = new AbortController().signal;
    const firstUpdate = new TaskUpdateTool(config).buildAndExecute(
      { taskId: task.id, status: 'completed' },
      signal,
    );
    await hookStarted;
    let secondUpdateSettled = false;
    const secondUpdate = new TaskUpdateTool(config)
      .buildAndExecute(
        { taskId: task.id, status: 'completed' },
        signal,
      )
      .finally(() => {
        secondUpdateSettled = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(secondUpdateSettled).toBe(false);
    expect(fireTaskCompletedEvent).toHaveBeenCalledTimes(1);

    releaseHook?.();
    await expect(firstUpdate).resolves.toMatchObject({
      llmContent: `Updated task #${task.id} status`,
    });
    await expect(secondUpdate).resolves.toMatchObject({
      llmContent: `Updated task #${task.id}`,
    });
    expect(fireTaskCompletedEvent).toHaveBeenCalledTimes(1);
    expect(await store.getTask(task.id)).toMatchObject({
      status: 'completed',
    });
  });

  // 【補足】TaskList の表示ルールを確認する:
  // - metadata._internal=true の内部タスクは表示しない
  // - ブロック元（blocker）が完了済みなら「blocked by」を表示しない（もう待つ必要がないため）
  it('hides internal tasks and completed blockers from TaskList', async () => {
    const blocker = await store.createTask({
      subject: 'Done',
      description: '',
    });
    const blocked = await store.createTask({
      subject: 'Visible',
      description: '',
    });
    await store.createTask({
      subject: 'Internal',
      description: '',
      metadata: { _internal: true },
    });
    await store.updateTask(blocked.id, { addBlockedBy: [blocker.id] });
    await store.updateTask(blocker.id, { status: 'completed' });

    const result = await new TaskListTool(config).buildAndExecute(
      {},
      new AbortController().signal,
    );

    expect(result.llmContent).toContain('#2 [pending] Visible');
    expect(result.llmContent).not.toContain('blocked by');
    expect(result.llmContent).not.toContain('Internal');
    expect(result.toolUseResult).toEqual({
      tasks: [
        {
          id: blocker.id,
          subject: 'Done',
          status: 'completed',
          blockedBy: [],
        },
        {
          id: blocked.id,
          subject: 'Visible',
          status: 'pending',
          blockedBy: [],
        },
      ],
    });
  });

  // 【補足】Agent Teams 機能が無効な通常時は、in_progress にしても owner を自動設定しないこと。
  it('does not apply Agent Teams ownership semantics to ordinary updates', async () => {
    const task = await store.createTask({
      subject: 'Start work',
      description: '',
    });

    const result = await new TaskUpdateTool(config).buildAndExecute(
      { taskId: task.id, status: 'in_progress' },
      new AbortController().signal,
    );

    expect(result.error).toBeUndefined();
    expect(await store.getTask(task.id)).toMatchObject({
      status: 'in_progress',
    });
    expect((await store.getTask(task.id))?.owner).toBeUndefined();
  });

  // 【補足】Agent Teams 有効時でも、メインセッション（リーダー）が着手した場合は owner を設定しないこと。
  // vi.stubEnv は環境変数をテスト中だけ差し替える。
  it('does not assign main as owner when main starts a task', async () => {
    vi.stubEnv(ENV_AGENT_TEAMS, '1');
    const task = await store.createTask({
      subject: 'Coordinate review',
      description: '',
    });

    const result = await new TaskUpdateTool(config).buildAndExecute(
      { taskId: task.id, status: 'in_progress' },
      new AbortController().signal,
    );

    expect(result.error).toBeUndefined();
    expect(await store.getTask(task.id)).toMatchObject({
      status: 'in_progress',
    });
    expect((await store.getTask(task.id))?.owner).toBeUndefined();
  });

  // 【補足】チームメイト（runWithAgentContext でエージェント文脈を設定）が担当者なしのタスクを
  // in_progress にすると、そのチームメイト名（architect）が owner に自動設定されること。
  it('assigns the current teammate when it starts an unowned task', async () => {
    vi.stubEnv(ENV_AGENT_TEAMS, '1');
    config = {
      getTaskStore: () => store,
      getHookSystem: () => undefined,
      getSessionId: () => 'session-root',
    } as unknown as Config;
    const task = await store.createTask({
      subject: 'Review implementation',
      description: '',
    });

    const result = await runWithAgentContext(
      {
        agentId: 'agent-architect',
        agentType: 'Reviewer',
        agentName: 'architect',
        teamName: 'session-root',
      },
      () =>
        new TaskUpdateTool(config).buildAndExecute(
          { taskId: task.id, status: 'in_progress' },
          new AbortController().signal,
        ),
    );

    expect(result.error).toBeUndefined();
    expect(await store.getTask(task.id)).toMatchObject({
      status: 'in_progress',
      owner: 'architect',
    });
  });

  // 【補足】アイドル中の同一プロセス内チームメイトにタスクを割り当てたケース。
  // チームメイトのコントローラーが登録されている（registerTeammateController）ため、taskTools.ts は
  // signalTeammateController() でコントローラー経由で知らせて処理を終える。
  // そのためチーム設定ファイル上のメンバー状態は idle のまま（別経路の wakeTeamMemberIfIdle で
  // 状態を書き換えない）であることを確認している。
  it('signals an idle in-process teammate when assigning a task', async () => {
    vi.stubEnv(ENV_AGENT_TEAMS, '1');
    vi.stubEnv(ENV_CONFIG_DIR, rootDir);
    _resetConfigHomeDirCache();
    const sessionId = 'session-root';
    const teamName = deriveSessionTeamName(sessionId);
    await upsertAgentTeamMember({
      teamName,
      leadSessionId: sessionId,
      member: {
        name: 'architect',
        agentId: 'agent-architect',
        agentType: 'Reviewer',
        sessionId,
        status: 'idle',
      },
    });
    registerTeammateController('agent-architect');
    config = {
      getTaskStore: () => store,
      getHookSystem: () => undefined,
      getSessionId: () => sessionId,
    } as unknown as Config;
    const task = await store.createTask({
      subject: 'Review architecture',
      description: 'Check module boundaries',
    });

    const result = await new TaskUpdateTool(config).buildAndExecute(
      {
        taskId: task.id,
        status: 'in_progress',
        owner: 'architect',
      },
      new AbortController().signal,
    );

    expect(result.error).toBeUndefined();
    expect(await store.getTask(task.id)).toMatchObject({
      status: 'in_progress',
      owner: 'architect',
    });
    expect(await readAgentTeamConfig(teamName)).toMatchObject({
      members: expect.arrayContaining([
        expect.objectContaining({
          name: 'architect',
          status: 'idle',
        }),
      ]),
    });
  });

  // 【補足】モデルが仕様と少し違う形で引数を送ってきた場合の補正（coerce）を確認する:
  // { task: {...} } で包む、subject の代わりに title、description の代わりに content、
  // activeForm の代わりに active_form（スネークケース）など。
  // `as never` は型チェックを通すためのキャスト（不正な形の入力をわざと渡すため）。
  it('coerces TaskCreate wrappers, aliases, and missing titles', async () => {
    const wrapped = {
      task: {
        title: 'Wrapped title',
        content: 'Wrapped description',
        active_form: 'Creating wrapped task',
        status: 'pending',
      },
    };
    const result = await new TaskCreateTool(config).buildAndExecute(
      wrapped as never,
      new AbortController().signal,
    );

    expect(result.llmContent).toBe(
      'Task #1 created successfully: Wrapped title',
    );
    expect(await store.getTask('1')).toMatchObject({
      subject: 'Wrapped title',
      description: 'Wrapped description',
      activeForm: 'Creating wrapped task',
    });
  });

  // 【補足】TaskUpdate でも task_id → taskId、active_form → activeForm の別名を受け付けること。
  it('coerces TaskUpdate parameter aliases', async () => {
    const task = await store.createTask({
      subject: 'Alias update',
      description: '',
    });
    const input = {
      task_id: task.id,
      active_form: 'Updating aliases',
    };

    const result = await new TaskUpdateTool(config).buildAndExecute(
      input as never,
      new AbortController().signal,
    );

    expect(result.llmContent).toBe(`Updated task #${task.id} activeForm`);
    expect(await store.getTask(task.id)).toMatchObject({
      activeForm: 'Updating aliases',
    });
  });
});
