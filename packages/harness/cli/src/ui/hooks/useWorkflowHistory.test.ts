/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useWorkflowHistory フックと mergeWorkflowHistoryTasks 関数（useWorkflowHistory.ts）のテスト。
// ワークフローパネルの一覧は「実行中のワークフロー（TaskRegistry 上のライブなタスク）」と
// 「ディスクに保存された過去の実行記録（WorkflowRunSnapshot）」を結合して作る。呼び出し元は ui/AppContainer.tsx。
// 検証内容:
//   1. 過去記録の探索ルート（プロジェクトルート一覧）をキャッシュし、worktree の状態変化時だけ取り直す。
//   2. 読み込み中に更新要求が連打されても同時実行は 1 本にまとめ、最後は最新の結果を表示する。
//   3. 同じ実行がライブと記録の両方にあればライブ側を優先する。
//   4. git worktree セッションでは、worktree ではなく元のディレクトリ（originalCwd）から記録を探す。
// 一時ディレクトリ（mkdtempSync）を実際に作り、テスト後に rmSync で削除している。
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Config,
  TaskRegistry,
  WorkflowRunSnapshot,
  WorkflowUnifiedTask,
} from '@qwen-code/core';
import {
  listWorkflowRunSnapshots,
  getSessionArtifactProjectRoots,
  makeFakeConfig,
} from '@qwen-code/core';
import { renderHook } from '../../test-utils/render.js';
import { waitFor } from '../../test-utils/async.js';
import {
  mergeWorkflowHistoryTasks,
  useWorkflowHistory,
} from './useWorkflowHistory.js';

// 【補足】ディスク上の実行記録の一覧取得（listWorkflowRunSnapshots）と、探索ルートの取得
// （getSessionArtifactProjectRoots）だけをモックにし、各テストで返す内容を制御する。
vi.mock('@qwen-code/core', async () => {
  const actual = await vi.importActual<
    typeof import('@qwen-code/core')
  >('@qwen-code/core');
  return {
    ...actual,
    listWorkflowRunSnapshots: vi.fn(),
    getSessionArtifactProjectRoots: vi.fn(async (root: string) => [root]),
  };
});

const mockListWorkflowRunSnapshots = vi.mocked(listWorkflowRunSnapshots);

beforeEach(() => {
  vi.mocked(getSessionArtifactProjectRoots).mockClear();
  mockListWorkflowRunSnapshots.mockReset();
  mockListWorkflowRunSnapshots.mockResolvedValue([]);
});

// 【補足】ディスクに保存された「完了済みの実行記録」のテスト用データを作るヘルパー。
function makeSnapshot(runId: string, startTime: number): WorkflowRunSnapshot {
  return {
    version: 1,
    sessionId: 'session-1',
    runId,
    taskId: `task-${runId}`,
    workflowName: `history-${runId}`,
    summary: `history ${runId}`,
    status: 'completed',
    startTime,
    endTime: startTime + 100,
    scriptPath: `/tmp/${runId}.js`,
    transcriptDir: `/tmp/${runId}/transcripts`,
    progress: [],
    agentCount: 1,
    totalTokens: 10,
    totalToolCalls: 2,
    logs: [],
  };
}

// 【補足】TaskRegistry 上の「実行中のワークフロータスク」のテスト用データを作るヘルパー。
function makeLiveTask(runId: string, startTime: number): WorkflowUnifiedTask {
  return {
    id: `live-${runId}`,
    type: 'local_workflow',
    status: 'running',
    description: `live ${runId}`,
    startTime,
    notified: false,
    executionId: 1,
    completionBehavior: 'notify',
    workflowRunId: runId,
    workflowName: `live-${runId}`,
    scriptPath: `/tmp/${runId}.js`,
    transcriptDir: `/tmp/${runId}/transcripts`,
    progress: [],
    logs: [],
    agentCount: 0,
    totalTokens: 0,
    totalToolCalls: 0,
  };
}

describe('mergeWorkflowHistoryTasks', () => {
  // 【補足】探索ルートのキャッシュと無効化を検証する。
  // 1. 初回表示で 'original' の記録が読まれる。
  // 2. レジストリの task_removed イベントで一覧は再読込される（2 回目）が、ルート取得（loadRoots）は 1 回のまま＝キャッシュ再利用。
  // 3. トランスクリプトに worktree-state エントリが書き込まれる（worktree の切り替え）と、ルートを取り直し（2 回目）、
  //    新しく加わった legacy ルートの記録が表示される。
  // ルート取得はディスク走査を伴い重いので、無関係なタスク更新のたびに取り直さないための仕組み。
  it('reuses historical roots across task refreshes and invalidates them on a worktree commit', async () => {
    const projectRoot = mkdtempSync(path.join(tmpdir(), 'workflow-roots-'));
    const config = makeFakeConfig({
      targetDir: projectRoot,
      cwd: projectRoot,
      sessionId: 'session-1',
    });
    const registry = new EventEmitter() as TaskRegistry;
    let roots = [projectRoot];
    const loadRoots = vi.mocked(getSessionArtifactProjectRoots);
    loadRoots.mockImplementation(async () => roots);
    mockListWorkflowRunSnapshots.mockImplementation(
      async (_root, _session, _path, historicalRoots) => [
        makeSnapshot(
          historicalRoots?.includes(path.join(projectRoot, 'legacy'))
            ? 'legacy'
            : 'original',
          100,
        ),
      ],
    );
    const hook = await renderHook(() =>
      useWorkflowHistory(config, registry, [], true),
    );
    try {
      await waitFor(() =>
        expect(hook.result.current.map((task) => task.workflowRunId)).toEqual([
          'original',
        ]),
      );
      await act(async () => {
        registry.emit('task_removed', 'removed');
      });
      await waitFor(() =>
        expect(mockListWorkflowRunSnapshots).toHaveBeenCalledTimes(2),
      );
      expect(loadRoots).toHaveBeenCalledTimes(1);
      roots = [projectRoot, path.join(projectRoot, 'legacy')];
      await act(async () => {
        await config
          .getTranscriptStore()
          .publishCommittedEntries(config.getActiveSessionTranscriptPath(), [
            {
              type: 'worktree-state',
              sessionId: 'session-1',
              worktreeSession: null,
            },
          ]);
      });
      await waitFor(() =>
        expect(hook.result.current.map((task) => task.workflowRunId)).toEqual([
          'legacy',
        ]),
      );
      expect(loadRoots).toHaveBeenCalledTimes(2);
    } finally {
      hook.unmount();
      loadRoots.mockImplementation(async (root) => [root]);
      await config.getTranscriptStore().close();
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
  // 【補足】読み込み中に再読込要求が 10 回連続で来ても、同時に走る読み込みは常に 1 本（peakActive === 1）で、
  // 最終的には最新の記録（'latest'）が表示されることを確認する（合体: coalesce）。
  // firstRead は最初の読み込みを意図的に止めておくための Promise で、finishFirst() を呼ぶまで完了しない。
  // `let finishFirst!:` の `!` は「後で必ず代入される」と型チェッカーに伝える確定代入アサーション。
  it('coalesces in-flight refreshes and publishes the latest history', async () => {
    const registry = new EventEmitter() as TaskRegistry;
    const projectRoot = mkdtempSync(path.join(tmpdir(), 'workflow-refresh-'));
    const config = makeFakeConfig({
      targetDir: projectRoot,
      cwd: projectRoot,
      sessionId: 'session-1',
    });
    let finishFirst!: () => void;
    const firstRead = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    let started = false;
    let active = 0;
    let peakActive = 0;
    let latest = makeSnapshot('old', 100);
    mockListWorkflowRunSnapshots.mockImplementation(async () => {
      const captured = latest;
      active++;
      peakActive = Math.max(peakActive, active);
      if (!started) {
        started = true;
        await firstRead;
      }
      active--;
      return [captured];
    });
    const hook = await renderHook(() =>
      useWorkflowHistory(config, registry, [], true),
    );
    try {
      await waitFor(() => expect(started).toBe(true));
      latest = makeSnapshot('latest', 200);
      for (let i = 0; i < 10; i++) registry.emit('task_removed', 'removed');
      finishFirst();
      await waitFor(() =>
        expect(hook.result.current.map((task) => task.workflowRunId)).toEqual([
          'latest',
        ]),
      );
      expect(peakActive).toBe(1);
    } finally {
      finishFirst();
      hook.unmount();
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  // 【補足】同じ runId がライブと記録の両方にある場合はライブのタスクオブジェクトをそのまま使い（toBe で同一参照を確認）、
  // 記録にしかない実行は「完了済み・通知済み・executionId -1」のタスクに変換して残すことを確認する。
  it('uses the live task for duplicate runs and keeps completed history', () => {
    const duplicateSnapshot = makeSnapshot('same', 100);
    const historicalSnapshot = makeSnapshot('history', 200);
    const liveTask = makeLiveTask('same', 300);

    const result = mergeWorkflowHistoryTasks(
      [liveTask],
      [duplicateSnapshot, historicalSnapshot],
    );

    expect(result.map((task) => task.workflowRunId)).toEqual([
      'same',
      'history',
    ]);
    expect(result[0]).toBe(liveTask);
    expect(result[1]).toMatchObject({
      id: 'task-history',
      status: 'completed',
      executionId: -1,
      notified: true,
    });
  });

  // 【補足】git worktree（作業用の別ディレクトリ）でセッションを動かしている場合でも、実行記録は
  // 元のプロジェクトディレクトリ（originalCwd）に保存されているので、そこを探索ルートにすることを確認する。
  // worktree 側を探すと、worktree を抜けた後や別 worktree で記録が見えなくなってしまう。
  it('loads workflow history from the stable artifact root in a worktree session', async () => {
    const originalCwd = mkdtempSync(path.join(tmpdir(), 'workflow-history-'));
    const worktreeCwd = path.join(originalCwd, 'worktree');
    mkdirSync(worktreeCwd);
    const config = makeFakeConfig({
      targetDir: worktreeCwd,
      cwd: worktreeCwd,
      sessionId: 'session-1',
    });
    config.setWorktreeSettings({
      name: 'workflow-history',
      path: worktreeCwd,
      worktreeCwd,
      baseSha: 'base-sha',
      originalCwd,
      lifecycle: 'attached',
    });
    const registry = {
      on: vi.fn(),
      off: vi.fn(),
    } as unknown as TaskRegistry;

    try {
      const { unmount } = await renderHook(() =>
        useWorkflowHistory(config as Config, registry, [], true),
      );
      await waitFor(() => {
        expect(mockListWorkflowRunSnapshots).toHaveBeenCalledWith(
          originalCwd,
          'session-1',
          config.getActiveSessionTranscriptPath(),
          [originalCwd],
        );
      });
      unmount();
    } finally {
      rmSync(originalCwd, { recursive: true, force: true });
    }
  });
});
