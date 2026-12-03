/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Full team lifecycle E2E test, through real tool execute()
 * methods backed by a real TeamManager + FakeBackend:
 *
 *   create team → spawn teammates → create tasks → send messages
 *   → list tasks → update tasks → delete team
 *
 * Validates the wiring between tools, config, team manager, mailbox, and
 * task system — everything except the LLM and CLI rendering.
 *
 * 日本語
 * チームのライフサイクル全体を通す E2E テスト。本物のツールの execute() を、本物の TeamManager と
 * FakeBackend（チームメイトの代わりに台本どおり動く偽のエージェント実行基盤）の上で呼び出す:
 *
 *   チーム作成 → チームメイト起動 → タスク作成 → メッセージ送信
 *   → タスク一覧 → タスク更新 → チーム削除
 *
 * ツール・Config・TeamManager・メールボックス（mailbox: メンバー間メッセージの受信箱）・タスク機構の
 * 結合部分を検証する。LLM と CLI の画面描画以外のすべてが対象。
 *
 * 【補足】単体テスト（task-create.test.ts など）では各ツールを個別に検証するが、ここでは
 * 「team_create が Config に設定した TeamManager を他のツールが正しく拾えるか」のような
 * ツール間の受け渡しを確認するのが目的。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { TeamCreateTool } from './team-create.js';
import { SHARED_RECORD_SLOT } from '../services/session-registry.js';
import { TeamDeleteTool } from './team-delete.js';
import { SendMessageTool } from './send-message.js';
import { TaskCreateTool } from './task-create.js';
import { TaskUpdateTool } from './task-update.js';
import { TaskListTool } from './task-list.js';
import type { Config } from '../config/config.js';
import type { TeamManager } from '../agents/team/TeamManager.js';
import type { TeamContext } from '../agents/team/types.js';
import type { FakeBackend } from '../agents/team/test-utils/fake-backend.js';
import type { FakeAgent } from '../agents/team/test-utils/fake-agent.js';
import { formatAgentId } from '../agents/team/teamHelpers.js';
import { updateTask } from '../agents/team/tasks.js';

// ─── Mock Storage ──────────────────────────────────────────
// 日本語: ストレージのモック。グローバル設定ディレクトリを一時ディレクトリに差し替える。

vi.mock('../config/storage.js', () => {
  let mockDir = '/tmp/test';
  return {
    QWEN_DIR: '.qwen',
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

// ─── Mock InProcessBackend → FakeBackend ───────────────────
// 日本語: InProcessBackend（同一プロセス内でチームメイトを動かす実行基盤）を FakeBackend に置き換える。
// 【補足】本物だと LLM を呼んでしまうため、台本（script）どおりに応答する FakeAgent を使う。

// Capture the backend created by TeamCreateTool to script FakeAgents on it.
// 日本語: TeamCreateTool が内部で作ったバックエンドを捕まえておき、そこに FakeAgent の台本を設定できるようにする。
let capturedBackend: FakeBackend | null = null;

vi.mock('../agents/backends/InProcessBackend.js', async () => {
  const { FakeBackend: FB } = await import(
    '../agents/team/test-utils/fake-backend.js'
  );
  return {
    InProcessBackend: class MockInProcessBackend extends FB {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      constructor(_config: any) {
        super();
        capturedBackend = this as unknown as FakeBackend;
      }
    },
  };
});

// ─── Helpers ───────────────────────────────────────────────
// 日本語: ヘルパー

let tmpDir: string;

/** Mutable config mock that tracks state set by tools. （ツールが設定した状態を保持する、書き換え可能な Config モック） */
// 【補足】setTeamManager / setTeamContext で設定した値をクロージャ内の変数に保存し、getter で返す。
// これにより team_create が設定した TeamManager を、後続の task_create などが本物同様に参照できる。
function makeConfig(): Config {
  let teamManager: TeamManager | null = null;
  let teamContext: TeamContext | null = null;

  return {
    getArenaManager: () => null,
    getTeamManager: () => teamManager,
    getSubagentManager: () => null,
    getAgentsSettings: () => ({}),
    getSessionId: () => 'test-session-id',
    getSessionRegistrySlot: () => SHARED_RECORD_SLOT,
    setTeamManager: vi.fn((m: TeamManager | null) => {
      teamManager = m;
    }),
    getTeamContext: () => teamContext,
    setTeamContext: vi.fn((c: TeamContext | null) => {
      teamContext = c;
    }),
  } as unknown as Config;
}

const signal = new AbortController().signal;

// 【補足】任意のツールについて build（引数検証込み）→ execute をまとめて行い、結果を共通の形で返すヘルパー。
async function exec(
  tool: {
    build: (p: never) => { execute: (s: AbortSignal) => Promise<unknown> };
  },
  params: Record<string, unknown>,
) {
  const invocation = tool.build(params as never);
  return invocation.execute(signal) as Promise<{
    llmContent: string;
    error?: { message: string };
    returnDisplay?: unknown;
  }>;
}

/** Creates team `teamName` through TeamCreateTool on a fresh config. （新しい Config 上で TeamCreateTool を使いチーム `teamName` を作る。戻り値の spawn でチームメイトを起動できる） */
async function createTeam(teamName: string) {
  const config = makeConfig();
  await exec(new TeamCreateTool(config), { team_name: teamName });
  const manager = config.getTeamManager()!;
  const spawn = (fields: { name: string; prompt?: string }) =>
    manager.spawnTeammate({ ...fields, cwd: tmpDir });
  return { manager, spawn };
}

// 【補足】FakeBackend に記録された起動設定から、指定チームメイトのシステムプロンプトを取り出す。
// `?.` と `?? ''` で途中が無い場合は空文字にする。
const systemPromptOf = (agentId: string) =>
  capturedBackend!.getSpawnConfig(agentId)?.inProcess?.runtimeConfig
    ?.promptConfig?.systemPrompt ?? '';

// ─── Setup / Teardown ──────────────────────────────────────
// 日本語: 各テストの前準備と後片付け

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'team-lifecycle-'));
  __setMockGlobalDir(tmpDir);
  capturedBackend = null;
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

// ─── Tests ─────────────────────────────────────────────────
// 日本語: テスト本体

describe('Team lifecycle E2E', () => {
  it('full lifecycle: create → tasks → messages → list → update → delete', async () => {
    const config = makeConfig();

    // ── Step 1: Create team ──────────────────────────────
    // 日本語: 手順 1 — チームを作成する
    const createTool = new TeamCreateTool(config);
    const createResult = await exec(createTool, {
      team_name: 'lifecycle',
      description: 'E2E test team',
    });

    expect(createResult.error).toBeUndefined();
    expect(createResult.llmContent).toContain('lifecycle');
    expect(createResult.llmContent).toContain('created');
    expect(createResult.llmContent).toContain('E2E test team');
    expect(config.getTeamManager()).not.toBeNull();
    expect(config.getTeamContext()).not.toBeNull();
    expect(config.getTeamContext()!.teamName).toBe('lifecycle');

    // Verify file was written to disk.
    // 日本語: ファイルがディスクに書かれたことを確認する。
    const teamConfigPath = path.join(
      tmpDir,
      'teams',
      'lifecycle',
      'config.json',
    );
    const raw = await fs.readFile(teamConfigPath, 'utf-8');
    const teamFile = JSON.parse(raw);
    expect(teamFile.name).toBe('lifecycle');

    // ── Step 2: Create tasks BEFORE teammates ──────────────
    // Tasks created without idle teammates stay pending (no auto-claiming).
    // 日本語: 手順 2 — チームメイトより先にタスクを作る。待機中のチームメイトがいなければ、
    // タスクは pending のまま（自動着手 auto-claim されない）。
    // 【補足】タスク ID は応答文 "Task #<番号> created" から正規表現で取り出す。
    const taskCreateTool = new TaskCreateTool(config);

    const task1Result = await exec(taskCreateTool, {
      subject: 'Fix login bug',
      description: 'SSO login fails for new users',
    });
    expect(task1Result.error).toBeUndefined();
    expect(task1Result.llmContent).toContain('Fix login bug');
    expect(task1Result.llmContent).toMatch(/Task #\d+ created/);

    const task1Id = task1Result.llmContent.match(/Task #(\d+)/)![1];

    const task2Result = await exec(taskCreateTool, {
      subject: 'Add unit tests',
      description: 'Cover the auth module',
    });
    expect(task2Result.error).toBeUndefined();

    const task3Result = await exec(taskCreateTool, {
      subject: 'Write docs',
      description: 'Document the auth API',
    });
    expect(task3Result.error).toBeUndefined();
    const task3Id = task3Result.llmContent.match(/Task #(\d+)/)![1];

    // ── Step 3: List tasks — all pending ─────────────────
    // 日本語: 手順 3 — タスク一覧を取得する（すべて pending）
    const taskListTool = new TaskListTool(config);

    const listResult = await exec(taskListTool, {});
    expect(listResult.error).toBeUndefined();
    expect(listResult.llmContent).toContain('Fix login bug');
    expect(listResult.llmContent).toContain('Add unit tests');
    expect(listResult.llmContent).toContain('Write docs');
    expect(listResult.llmContent).toContain('[pending]');

    const display = listResult.returnDisplay as {
      type: string;
      tasks: Array<{
        id: string;
        subject: string;
        status: string;
      }>;
    };
    expect(display.type).toBe('task_list');
    expect(display.tasks).toHaveLength(3);

    // ── Step 4: Block task2/task3 on task1, then spawn ───
    // The status/ownership updates in the next step each notify the
    // task-list listeners; if task2/3 were claimable, idle teammates would
    // auto-claim them before the status-filter assertions run. Edges are
    // added while no members exist, so nothing can race the blocking.
    // Completing task1 below clears the edges (completion-unblock) and hands
    // task2/3 to auto-claim, which the settle after it observes.
    //
    // 日本語
    // 手順 4 — task2/task3 を task1 待ち（blocked）にしてから、チームメイトを起動する。
    // 次の手順の状態・担当者の更新は、それぞれタスク一覧のリスナーに通知される。もし task2/3 が
    // 着手可能だと、状態フィルターの検証より前に待機中のチームメイトが自動着手してしまう。
    // 依存エッジはメンバーがいない間に追加するので、ブロック設定と競合するものは無い。
    // 後で task1 を完了すると依存が解除され（completion-unblock）、task2/3 が自動着手に回される。
    // その様子は完了後の待機（settle）で反映される。
    const taskUpdateTool = new TaskUpdateTool(config);
    const task2Id = task2Result.llmContent.match(/Task #(\d+)/)![1];
    for (const blockedId of [task2Id, task3Id]) {
      const blockResult = await exec(taskUpdateTool, {
        taskId: blockedId,
        addBlockedBy: [task1Id],
      });
      expect(blockResult.error).toBeUndefined();
    }
    await updateTask('lifecycle', task1Id, {
      status: 'in_progress',
      owner: 'leader',
    });

    // Teammates are spawned BEFORE the ownership update below: since #9282,
    // task_update refuses to assign to a nonexistent teammate — an owned
    // in_progress task has no delivery path other than the direct dispatch,
    // so persisting an assignment to a nonexistent owner is a dead end.
    // 日本語: チームメイトは下の担当者更新より「前に」起動する。#9282 以降、task_update は存在しない
    // チームメイトへの割り当てを拒否する。担当者付きの in_progress タスクは直接の配信（dispatch）以外に
    // 届ける経路がないので、存在しない担当者への割り当てを保存しても行き止まりになるため。
    // 【補足】setScript(id, {}) は「特に何もしない」台本で FakeAgent を用意する設定。
    const backend = capturedBackend!;
    expect(backend).not.toBeNull();

    const manager = config.getTeamManager()!;
    const aliceId = formatAgentId('alice', 'lifecycle');
    const bobId = formatAgentId('bob', 'lifecycle');

    backend.setScript(aliceId, {});
    backend.setScript(bobId, {});

    await manager.spawnTeammate({ name: 'alice', cwd: tmpDir });
    await manager.spawnTeammate({ name: 'bob', cwd: tmpDir });

    const alice = backend.getAgent(aliceId) as FakeAgent;
    const bob = backend.getAgent(bobId) as FakeAgent;
    expect(alice).toBeDefined();
    expect(bob).toBeDefined();

    // ── Step 5: Update task status and ownership ─────────
    // 日本語: 手順 5 — タスクの状態と担当者を更新する
    const updateResult = await exec(taskUpdateTool, {
      taskId: task1Id,
      status: 'in_progress',
      owner: 'alice',
    });
    expect(updateResult.error).toBeUndefined();
    expect(updateResult.llmContent).toContain('in_progress');
    expect(updateResult.llmContent).toContain('alice');

    // The assignment dispatched one task prompt to alice (#9282).
    // 日本語: 割り当てにより、alice にタスクのプロンプトが 1 件配信された（#9282）。
    await alice.waitForMessageCount(1);
    expect(alice.getReceivedMessages()[0]).toContain('Fix login bug');

    // Verify status filter works.
    // 日本語: 状態フィルターが機能することを確認する。
    const inProgressList = await exec(taskListTool, {
      status: 'in_progress',
    });
    expect(inProgressList.llmContent).toContain('Fix login bug');
    expect(inProgressList.llmContent).not.toContain('Add unit tests');
    expect(inProgressList.llmContent).not.toContain('Write docs');

    // Complete task 1.
    // 日本語: タスク 1 を完了する。
    const completeResult = await exec(taskUpdateTool, {
      taskId: task1Id,
      status: 'completed',
    });
    expect(completeResult.error).toBeUndefined();
    expect(completeResult.llmContent).toContain('completed');

    // Let auto-claiming settle — idle agents claim pending tasks in the
    // background.
    // 日本語: 自動着手が落ち着くのを待つ（待機中のエージェントはバックグラウンドで pending タスクを取りに行く）。
    // 【補足】150ms の固定待ち。非同期のイベント通知が一巡するのを待つための簡易的な方法。
    await new Promise((r) => setTimeout(r, 150));

    // ── Step 6: Send messages via SendMessageTool ────────
    // 日本語: 手順 6 — SendMessageTool でメッセージを送る
    const sendTool = new SendMessageTool(config);

    // Note how many messages each agent has from auto-claiming.
    // 日本語: 自動着手によって各エージェントが既に受け取ったメッセージ数を控えておく（これを基準に増分を見る）。
    const aliceBaseCount = alice.getReceivedMessages().length;

    const sendResult = await exec(sendTool, {
      to: 'alice',
      message: 'Please review the auth changes.',
    });
    expect(sendResult.error).toBeUndefined();
    expect(sendResult.llmContent).toContain('alice');

    // Wait for message delivery.
    // 日本語: メッセージの配達を待つ。
    await alice.waitForMessageCount(aliceBaseCount + 1);
    expect(
      alice
        .getReceivedMessages()
        .some((m: string) => m.includes('review the auth')),
    ).toBe(true);

    // Broadcast to all teammates.
    // 日本語: 全チームメイトへ一斉送信（to: '*'）する。
    const broadcastResult = await exec(sendTool, {
      to: '*',
      message: 'Standup in 5 minutes.',
    });
    expect(broadcastResult.error).toBeUndefined();
    expect(broadcastResult.llmContent).toContain('broadcast');

    // ── Step 7: Delete a task ────────────────────────────
    // 日本語: 手順 7 — タスクを削除する（status: 'deleted'）
    const deleteTaskResult = await exec(taskUpdateTool, {
      taskId: task3Id,
      status: 'deleted',
    });
    expect(deleteTaskResult.error).toBeUndefined();
    expect(deleteTaskResult.llmContent).toContain('deleted');

    // Verify it's gone from the list.
    // 日本語: 一覧から消えたことを確認する。
    const afterDeleteList = await exec(taskListTool, {});
    expect(afterDeleteList.llmContent).not.toContain('Write docs');

    // ── Step 8: Delete team ──────────────────────────────
    // 日本語: 手順 8 — チームを削除する
    const deleteTool = new TeamDeleteTool(config);
    const deleteResult = await exec(deleteTool, {});

    expect(deleteResult.error).toBeUndefined();
    expect(deleteResult.llmContent).toContain('deleted');
    expect(deleteResult.llmContent).toContain('lifecycle');

    const deleteDisplay = deleteResult.returnDisplay as {
      type: string;
      action: string;
    };
    expect(deleteDisplay.type).toBe('team_result');
    expect(deleteDisplay.action).toBe('deleted');

    // Config is cleared.
    // 日本語: Config 上のチーム状態がクリアされている。
    expect(config.getTeamManager()).toBeNull();
    expect(config.getTeamContext()).toBeNull();

    // Let pending async operations settle before afterEach removes tmpDir.
    // 日本語: afterEach が一時ディレクトリを消す前に、保留中の非同期処理を落ち着かせる。
    // 【補足】削除後に遅れて届いたファイル書き込みが失敗してテストが不安定になるのを避けるため。
    await new Promise((r) => setTimeout(r, 100));

    // ── Step 9: Verify tools fail without a team ─────────
    // 日本語: 手順 9 — チームが無い状態では各ツールが失敗することを確認する
    const noTeamTask = await exec(taskCreateTool, {
      subject: 'Should fail',
      description: 'No team active',
    });
    expect(noTeamTask.error).toBeDefined();
    expect(noTeamTask.llmContent).toContain('No active team');

    const noTeamSend = await exec(sendTool, {
      to: 'alice',
      message: 'Should fail',
    });
    expect(noTeamSend.error).toBeDefined();
    expect(noTeamSend.llmContent).toContain('No active team');

    const noTeamDelete = await exec(deleteTool, {});
    expect(noTeamDelete.error).toBeDefined();
    expect(noTeamDelete.llmContent).toContain('No active team');
  });

  it('prevents creating a second team', async () => {
    const config = makeConfig();
    const createTool = new TeamCreateTool(config);

    // Create first team.
    // 日本語: 1 つ目のチームを作る。
    const first = await exec(createTool, {
      team_name: 'first',
    });
    expect(first.error).toBeUndefined();

    // Attempt to create second.
    // 日本語: 2 つ目の作成を試みる（1 セッションにつきアクティブなチームは 1 つだけなので失敗するはず）。
    const second = await exec(createTool, {
      team_name: 'second',
    });
    expect(second.error).toBeDefined();
    expect(second.llmContent).toContain('already active');
  });

  it('team file tracks spawned members', async () => {
    const { manager, spawn } = await createTeam('tracked');
    await spawn({ name: 'worker-1' });
    await spawn({ name: 'worker-2' });

    const teamFile = manager.getTeamFile();
    expect(teamFile.members).toHaveLength(2);
    const names = teamFile.members.map((m: { name: string }) => m.name);
    expect(names).toContain('worker-1');
    expect(names).toContain('worker-2');
  });

  it('injects prompt addendum into spawned teammates', async () => {
    const { spawn } = await createTeam('prompt-test');
    await spawn({ name: 'worker' });

    const prompt = systemPromptOf(formatAgentId('worker', 'prompt-test'));

    // Should contain team addendum content.
    // 日本語: チーム用の追記（addendum: 自分の役割・チーム名・send_message の使い方・
    // サブエージェントを起動しないこと等）がシステムプロンプトに含まれているはず。
    expect(prompt).toContain('You are agent');
    expect(prompt).toContain('prompt-test');
    expect(prompt).toContain('send_message');
    expect(prompt).toContain('Do not spawn sub-agents');
  });

  it('appends addendum to custom prompt', async () => {
    const { spawn } = await createTeam('custom');
    await spawn({ name: 'dev', prompt: 'You are a code reviewer.' });

    const prompt = systemPromptOf(formatAgentId('dev', 'custom'));

    // Custom prompt + addendum both present.
    // 日本語: 起動時に渡した独自プロンプトと追記の両方が存在する（独自プロンプトで追記が上書きされない）。
    expect(prompt).toContain('You are a code reviewer.');
    expect(prompt).toContain('You are agent');
    expect(prompt).toContain('custom');
  });
});
