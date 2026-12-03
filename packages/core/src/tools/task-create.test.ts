/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { TaskCreateTool } from './task-create.js';
import type { ApprovalMode, Config } from '../config/config.js';
import { runWithTeammateIdentity } from '../agents/team/identity.js';
import { listTasks } from '../agents/team/tasks.js';

// 【補足】このファイルの役割: TaskCreateTool（task-create.ts）の単体テスト。
// task_create はエージェントチーム（team）機能で、チームの共有タスクボードに新しいタスクを追加するツール。
// タスクは実ファイル（<グローバル qwen ディレクトリ>/... 配下の JSON）として保存されるため、
// Storage.getGlobalQwenDir をテストごとの一時ディレクトリに差し替え、実際のファイル I/O で検証する。
// 主な検証: 作成成功・チーム未参加時のエラー・プランモード中の作成拒否・権限（'ask'）・確認ダイアログの内容。

// 【補足】ApprovalMode は enum 相当の型。テストでは文字列を `as` で型だけ合わせて使う（実行時は単なる文字列）。
const DEFAULT_MODE = 'default' as ApprovalMode;
const PLAN_MODE = 'plan' as ApprovalMode;

// 【補足】Storage モジュールをモックし、グローバル設定ディレクトリを差し替え可能にする。
// __setMockGlobalDir はモック専用に追加した関数で、beforeEach で一時ディレクトリを設定するのに使う。
// これにより本物のホームディレクトリ（~/.qwen）を汚さずにタスクファイルを読み書きできる。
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

// 【補足】ツールが使う Config のメソッドだけを持つ最小限の偽オブジェクト。
// `as unknown as Config` は型チェックを回避する二段キャスト（Java の無検査キャストに近い）。
function makeConfig(teamName = 'test-team', approvalMode = DEFAULT_MODE) {
  return {
    getTeamContext: () => ({ teamName }),
    getApprovalMode: () => approvalMode,
  } as unknown as Config;
}

function makeConfigNoTeam() {
  return {
    getTeamContext: () => null,
    getApprovalMode: () => DEFAULT_MODE,
  } as unknown as Config;
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-create-test-'));
  __setMockGlobalDir(tmpDir);
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('TaskCreateTool', () => {
  let tool: TaskCreateTool;

  beforeEach(() => {
    tool = new TaskCreateTool(makeConfig());
  });

  it('has the correct name', () => {
    expect(tool.name).toBe('task_create');
  });

  it('creates a task with real file I/O', async () => {
    const invocation = tool.build({
      subject: 'Fix bug',
      description: 'Fix the login bug',
    });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('Fix bug');
    expect(result.llmContent).toMatch(/#\d+/);
  });

  it('accepts optional metadata', async () => {
    const invocation = tool.build({
      subject: 'Deploy',
      description: 'Deploy to prod',
      activeForm: 'Deploying',
      metadata: { priority: 'high' },
    });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
  });

  it('returns error when no team is active', async () => {
    const noTeamTool = new TaskCreateTool(makeConfigNoTeam());
    const invocation = noTeamTool.build({
      subject: 'Test',
      description: 'Test desc',
    });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('No active team');
  });

  // 【補足】プランモード必須（planModeRequired）のチームメイトは、リーダーが計画を承認するまで
  // 実作業ができない。タスク作成を許すと「他のメンバーに作業を代行させる」形で承認を迂回できてしまうため、
  // 拒否されてタスクが 1 件も保存されないことを確認する。
  // runWithTeammateIdentity は、コールバック実行中だけ「どのチームメイトとして動いているか」を
  // 非同期コンテキスト（AsyncLocalStorage 相当）に設定するヘルパー。
  it('blocks plan-required teammates before leader approval', async () => {
    const planTool = new TaskCreateTool(makeConfig('test-team', PLAN_MODE));
    const invocation = planTool.build({
      subject: 'Bypass approval',
      description: 'Another teammate could execute this.',
    });

    const result = await runWithTeammateIdentity(
      {
        agentName: 'planner',
        teamName: 'test-team',
        agentId: 'planner@test-team',
        isTeamLead: false,
        planModeRequired: true,
      },
      () => invocation.execute(new AbortController().signal),
    );

    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('waiting for leader approval');
    await expect(listTasks('test-team')).resolves.toEqual([]);
  });

  it('validates required params', () => {
    expect(() => tool.build({} as never)).toThrow();
    expect(() => tool.build({ subject: 'x' } as never)).toThrow();
  });

  // ─── Permission surface ───────────────────────────────────
  // A regression back to 'allow' (or to the base '' classifier
  // sentinel) silently re-opens the task-injection path: the AUTO
  // classifier would rule on task_create({}) and always allow.
  //
  // 日本語
  // ─── 権限まわり ───
  // 既定権限が 'allow' に戻ったり、基底クラスの '' （分類器に何も渡さない目印）に戻ったりすると、
  // タスク注入（task-injection: 悪意ある指示をタスクとして他メンバーに実行させる）経路が黙って再び開く。
  // AUTO 承認モードの分類器（classifier）が中身のない task_create({}) を判定することになり、
  // 常に許可してしまうからである。

  it("defaults to 'ask' permission", async () => {
    const invocation = tool.build({
      subject: 'Injected',
      description: 'do something sneaky',
    });
    await expect(invocation.getDefaultPermission()).resolves.toBe('ask');
  });

  // 【補足】toAutoClassifierInput は AUTO モードの分類器に渡す入力を作る。subject と description を
  // 渡すことで、分類器が実際の指示内容を見て危険性を判断できる。
  it('projects subject and description to the AUTO classifier', () => {
    const projected = tool.toAutoClassifierInput({
      subject: 'Fix bug',
      description: 'the instruction text',
    });
    expect(projected).toEqual({
      subject: 'Fix bug',
      description: 'the instruction text',
    });
  });

  // 【補足】利用者が承認する確認ダイアログに、チームメイトが実行する指示本文がそのまま表示されること。
  // 件名だけだと、中身を見ずに承認してしまう危険があるため。
  it('shows the description in the confirmation prompt', async () => {
    const invocation = tool.build({
      subject: 'Fix bug',
      description: 'The full instruction text a teammate will execute.',
    });
    const details = await invocation.getConfirmationDetails(
      new AbortController().signal,
    );
    expect(details.type).toBe('info');
    expect((details as { prompt: string }).prompt).toContain(
      'The full instruction text a teammate will execute.',
    );
  });
});
