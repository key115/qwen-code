/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createTaskNotificationEvent,
  createTaskUpdatedEvent,
  enqueueBackgroundTasksChangedFromRegistry,
  enqueueSubagentSdkEvent,
} from '../agents/subagent-sdk-events.js';
import { ExecutionLifecycleService } from '../services/executionLifecycleService.js';
import type { TaskRegistry } from './task-registry.js';
import type {
  AgentUnifiedTask,
  InternalAgentUnifiedTask,
  UnifiedTask,
} from './unified-task.js';

// 【補足】このファイルの役割: 実行中のバックグラウンドタスクを 1 つだけ停止する操作（stopTask）を提供する。
// メインセッションのターン（LLM とのやり取り）全体は中断せず、指定タスクだけを止める点が重要。
// 呼び出し元: packages/harness/core/src/tools/task-stop.ts（LLM が使う TaskStop ツール）、
// packages/harness/cli/src/thread-manager/thread-session/handlers/taskHandlers.ts（daemon / SDK からの停止要求）。
// 停止後は TaskRegistry の状態更新に加え、SDK 利用者向けイベント（task_updated / task_notification /
// background_tasks_changed）をキューに積む。

// 【補足】停止に失敗した理由の種類: 見つからない / 実行中でない / 所有者でない / 停止できない種類。
export type TaskControlErrorCode =
  | 'not_found'
  | 'not_running'
  | 'not_owner'
  | 'unsupported_type';

// 【補足】停止失敗を表す例外。code で理由を機械的に判別できる（呼び出し側がエラー応答を組み立てるのに使う）。
// コンストラクタ引数の `readonly code` は「パラメータプロパティ」という TS 構文で、宣言と代入を同時に行う。
export class TaskControlError extends Error {
  constructor(
    message: string,
    readonly code: TaskControlErrorCode,
  ) {
    super(message);
    this.name = 'TaskControlError';
  }
}

// 【補足】停止成功時の結果。command は Bash タスクならコマンド文字列、それ以外はタスクの説明文。
export interface StopTaskResult {
  taskId: string;
  taskType: UnifiedTask['type'];
  command: string;
}

// 【補足】ID からタスクを探す。優先順位: 1) 公開 ID 2) 内部 ID 3) エージェント ID またはエージェント名
// （サブエージェントは名前でも指定できるようにするため）。`??` は左辺が undefined のときだけ次を試す。
function findTask(
  registry: TaskRegistry,
  taskId: string,
): UnifiedTask | undefined {
  return (
    registry.getByPublicId(taskId) ??
    registry.get(taskId) ??
    registry
      .all()
      .find(
        (task) =>
          (task.type === 'local_agent' ||
            task.type === 'in_process_teammate') &&
          (task.agentId === taskId || task.agentName === taskId),
      )
  );
}

// 【補足】サブエージェントから停止を要求された場合（callerAgentId あり）、そのエージェントが作ったタスク以外は
// 止められないようにする権限チェック。メインセッションからの要求（callerAgentId が undefined）は何でも止められる。
function assertTaskOwner(
  task: UnifiedTask,
  callerAgentId: string | undefined,
  publicTaskId: string,
): void {
  if (callerAgentId !== undefined && task.ownerAgentId !== callerAgentId) {
    throw new TaskControlError(
      `Task ${publicTaskId} is owned by ${task.ownerAgentId ?? 'main session'}; agent ${callerAgentId} cannot stop it.`,
      'not_owner',
    );
  }
}

// 【補足】エージェントタスクを killed にし、二重通知を防ぐため ExecutionLifecycleService 側も通知済みにしたうえで、
// SDK 向けイベント（状態更新 → 停止通知 → タスク一覧変更）を積む。
// 下の emitStoppedInternalAgentEvents とほぼ同じ内容で、引数の型だけが異なる。
function emitStoppedAgentEvents(
  registry: TaskRegistry,
  task: AgentUnifiedTask,
  sessionId: string,
  publicTaskId: string,
  endTime: number,
): void {
  registry.update(task.id, {
    status: 'killed',
    endTime,
    notified: true,
  });
  ExecutionLifecycleService.markNotified(task.executionId);
  enqueueSubagentSdkEvent(
    sessionId,
    createTaskUpdatedEvent({
      sessionId,
      taskId: publicTaskId,
      status: 'killed',
      endTime,
    }),
  );
  enqueueSubagentSdkEvent(
    sessionId,
    createTaskNotificationEvent({
      sessionId,
      taskId: publicTaskId,
      toolUseId: task.toolUseId,
      status: 'stopped',
      outputFile: task.outputPath ?? '',
      summary: task.description,
    }),
  );
  enqueueBackgroundTasksChangedFromRegistry(sessionId, registry);
}

function emitStoppedInternalAgentEvents(
  registry: TaskRegistry,
  task: InternalAgentUnifiedTask,
  sessionId: string,
  publicTaskId: string,
  endTime: number,
): void {
  registry.update(task.id, {
    status: 'killed',
    endTime,
    notified: true,
  });
  ExecutionLifecycleService.markNotified(task.executionId);
  enqueueSubagentSdkEvent(
    sessionId,
    createTaskUpdatedEvent({
      sessionId,
      taskId: publicTaskId,
      status: 'killed',
      endTime,
    }),
  );
  enqueueSubagentSdkEvent(
    sessionId,
    createTaskNotificationEvent({
      sessionId,
      taskId: publicTaskId,
      toolUseId: task.toolUseId,
      status: 'stopped',
      outputFile: task.outputPath ?? '',
      summary: task.description,
    }),
  );
  enqueueBackgroundTasksChangedFromRegistry(sessionId, registry);
}

/** Stop exactly one task without aborting the main session turn. （メインセッションのターンを中断せずに、タスクをちょうど 1 つだけ停止する） */
// 【補足】処理の流れ:
//   1. タスクを探す。見つからない、または別セッションのタスクなら not_found
//   2. running 以外なら not_running、所有者チェックに失敗したら not_owner
//   3. 停止できない種類（killable でない internal_agent 等）なら unsupported_type
//   4. 種類ごとに停止する:
//      - local_workflow: レジストリ上で先に kill して killed を確認し、SDK イベントを送ってから実行を kill
//      - local_agent / in_process_teammate / internal_agent: 先に実行の kill を開始してから UI 向けイベントを送る
//      - local_bash / local_video_gen: 実行を kill するだけ（状態は execution-bridge.ts 等の終了処理が反映）
//   5. kill の完了を await してから結果を返す
export async function stopTask(options: {
  registry: TaskRegistry;
  sessionId: string;
  taskId: string;
  callerAgentId?: string;
}): Promise<StopTaskResult> {
  const task = findTask(options.registry, options.taskId);
  if (
    !task ||
    (task.sessionId !== undefined && task.sessionId !== options.sessionId)
  ) {
    throw new TaskControlError(
      `No task found with ID: ${options.taskId}`,
      'not_found',
    );
  }

  const publicTaskId = task.publicId ?? task.id;
  if (task.status !== 'running') {
    throw new TaskControlError(
      `Task ${publicTaskId} is not running (status: ${task.status})`,
      'not_running',
    );
  }
  assertTaskOwner(task, options.callerAgentId, publicTaskId);

  if (
    task.type !== 'local_bash' &&
    task.type !== 'local_video_gen' &&
    task.type !== 'local_agent' &&
    task.type !== 'in_process_teammate' &&
    task.type !== 'local_workflow' &&
    (task.type !== 'internal_agent' || !task.killable)
  ) {
    throw new TaskControlError(
      `Unsupported task type: ${task.type}`,
      'unsupported_type',
    );
  }

  let killPromise: Promise<void> | undefined;

  if (task.type === 'local_workflow') {
    options.registry.kill(task.id, 'task_stop');
    const killedTask = options.registry.get(task.id);
    if (!killedTask) {
      throw new TaskControlError(
        `No task found with ID: ${publicTaskId}`,
        'not_found',
      );
    }
    if (
      killedTask.type !== 'local_workflow' ||
      killedTask.status !== 'killed' ||
      killedTask.endTime === undefined
    ) {
      throw new TaskControlError(
        `Task ${publicTaskId} is not running (status: ${killedTask.status})`,
        'not_running',
      );
    }
    options.registry.update(killedTask.id, { notified: true });
    enqueueSubagentSdkEvent(
      options.sessionId,
      createTaskUpdatedEvent({
        sessionId: options.sessionId,
        taskId: publicTaskId,
        status: 'killed',
        endTime: killedTask.endTime,
      }),
    );
    enqueueSubagentSdkEvent(
      options.sessionId,
      createTaskNotificationEvent({
        sessionId: options.sessionId,
        taskId: publicTaskId,
        toolUseId: killedTask.toolUseId,
        status: 'stopped',
        outputFile: killedTask.outputPath ?? '',
        summary: killedTask.description,
      }),
    );
    enqueueBackgroundTasksChangedFromRegistry(
      options.sessionId,
      options.registry,
    );
  } else if (
    task.type === 'local_agent' ||
    task.type === 'in_process_teammate'
  ) {
    // Initiate the lifecycle abort before publishing the terminal UI events.
    // Keep the same promise so the stop request is never issued twice.
    // 終了状態の UI イベントを発行する前に、ライフサイクル側の中断を開始しておく。
    // 同じ Promise を保持しておき、停止要求が二重に発行されないようにする。
    killPromise = ExecutionLifecycleService.kill(task.executionId);
    emitStoppedAgentEvents(
      options.registry,
      task,
      options.sessionId,
      publicTaskId,
      Date.now(),
    );
  } else if (task.type === 'internal_agent') {
    killPromise = ExecutionLifecycleService.kill(task.executionId, 'task_stop');
    emitStoppedInternalAgentEvents(
      options.registry,
      task,
      options.sessionId,
      publicTaskId,
      Date.now(),
    );
  }

  if (killPromise) {
    await killPromise;
  } else if (task.type === 'local_workflow') {
    await ExecutionLifecycleService.kill(task.executionId, 'task_stop');
  } else {
    await ExecutionLifecycleService.kill(task.executionId);
  }

  return {
    taskId: publicTaskId,
    taskType: task.type,
    command: task.type === 'local_bash' ? task.command : task.description,
  };
}
