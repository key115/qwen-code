/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: taskActions.ts の dismissTask() の単体テスト。
// dismissTask() はタスクパネル（AgentSessionRail.tsx・WorkflowPanel.tsx・AppContainer.tsx）で
// ユーザーがタスクを閉じる/停止する操作をしたときに呼ばれる。
// 実行中タスクの停止が失敗した場合と、ワークフロー（Workflow）タスクの停止手順を検証する。

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ExecutionLifecycleService,
  TaskRegistry,
  type WorkflowUnifiedTask,
  type BashUnifiedTask,
} from '@qwen-code/core';
import { dismissTask } from './taskActions.js';

describe('dismissTask', () => {
  // 【補足】vi.spyOn で差し替えた ExecutionLifecycleService.kill を各テスト後に本物へ戻す。
  afterEach(() => vi.restoreAllMocks());

  // 【補足】バックグラウンド bash タスクの停止（kill）が失敗（例: Windows の権限エラー）した場合、
  // タスクを「停止済み」にせず running のまま残し、'Could not stop task' の情報メッセージを出すこと。
  // 勝手に消すとプロセスが残ったままユーザーから見えなくなり、再試行もできなくなるため。
  // kill は Promise を返すので、await Promise.resolve() でマイクロタスクを 1 回進め、失敗処理を走らせてから検証する。
  it('keeps a bash task running when termination fails', async () => {
    const registry = new TaskRegistry();
    const task: BashUnifiedTask = {
      id: 'b-test',
      type: 'local_bash',
      status: 'running',
      description: 'test command',
      startTime: Date.now(),
      notified: false,
      executionId: 1234,
      completionBehavior: 'notify',
      command: 'sleep 5',
      isBackgrounded: true,
      output: '',
    };
    registry.register(task);
    vi.spyOn(ExecutionLifecycleService, 'kill').mockRejectedValue(
      new Error('Access is denied'),
    );
    const addInfo = vi.fn();
    dismissTask(registry, task, addInfo);
    await Promise.resolve();
    expect(registry.get(task.id)?.status).toBe('running');
    expect(addInfo).toHaveBeenCalledWith(
      expect.stringContaining('Could not stop task'),
    );
  });

  // 【補足】実行中のワークフロータスクを停止すると:
  // 1. AbortController に理由 'user_stop' を付けて中断し（後続処理が「ユーザー停止」と判別できるように）、
  // 2. レジストリ上で status を killed・notified を true にし、abortController / agentControllers を解放し、
  // 3. ExecutionLifecycleService.kill(executionId, 'user_stop') を呼ぶこと。
  it('records user_stop before cleaning up a running Workflow execution', () => {
    const registry = new TaskRegistry();
    const abortController = new AbortController();
    const task: WorkflowUnifiedTask = {
      id: 'wf-task',
      type: 'local_workflow',
      status: 'running',
      description: 'Audit repository',
      startTime: Date.now(),
      notified: false,
      executionId: 2_000_000_001,
      completionBehavior: 'notify',
      workflowRunId: 'wf_run',
      workflowName: 'audit',
      scriptPath: '/tmp/audit.js',
      transcriptDir: '/tmp/transcripts',
      progress: [],
      logs: [],
      agentCount: 0,
      totalTokens: 0,
      totalToolCalls: 0,
      abortController,
      agentControllers: {},
    };
    registry.register(task);
    const kill = vi
      .spyOn(ExecutionLifecycleService, 'kill')
      .mockResolvedValue(undefined);

    dismissTask(registry, task);

    expect(abortController.signal.reason).toBe('user_stop');
    expect(registry.get(task.id)).toMatchObject({
      status: 'killed',
      notified: true,
      abortController: undefined,
      agentControllers: undefined,
    });
    expect(kill).toHaveBeenCalledWith(task.executionId, 'user_stop');
  });
});
