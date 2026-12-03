/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 后台任务能力：`stop_task` / `background_tasks`。
 *
 * 入参是宿主解析好的产品语义值，结果经 `ThreadTaskResult` 交回；`payload: undefined` 表示
 * 无 payload 的成功回包。task 生命周期事件的 flush 经 `afterResponseSent` 交回宿主，
 * 由宿主在写完响应帧之后调用，保证「先回包、后事件」。
 *
 * 日本語
 * バックグラウンドタスクの機能: `stop_task` / `background_tasks`。
 *
 * 引数はホストが解析済みのプロダクト上の値で、結果は `ThreadTaskResult` で返す。
 * `payload: undefined` はペイロード無しの成功応答を表す。タスクのライフサイクルイベントの flush は
 * `afterResponseSent` に載せてホストへ返し、ホストが応答フレームを書き終えた後に呼ぶことで
 * 「応答が先、イベントが後」を保証する。
 *
 * 【補足】このファイルの役割: ThreadSession（threadSession.ts）から委譲される。実際のタスク停止や
 * バックグラウンド化は core の stopTask / ExecutionLifecycleService が行う。
 * 「バックグラウンド化」は実行中のツール（シェルコマンド等）をターンから切り離して裏で走らせ続けること。
 */

import {
  ExecutionLifecycleService,
  TaskControlError,
  // 与导出的能力函数 stopTask 重名，按 core 侧语义取别名。
  // export する機能関数 stopTask と名前が衝突するので、core 側の意味に合わせて別名を付ける。
  stopTask as stopRegistryTask,
} from '@qwen-code/core';
import type { ThreadCallContext } from '../contract/hostContext.js';
import type { ThreadTaskResult } from '../contract/threadSessionTypes.js';
import {
  ThreadCapabilityError,
  type ThreadSessionInternals,
} from '../contract/handlerContract.js';

/**
 * `stop_task`：停止一个后台任务；任务不存在或已停止按成功回应（幂等）。
 *
 * 只按 taskId + sessionId 精确停止本会话的执行，不触碰 terminateAll。成功时 flush 经
 * `afterResponseSent`；not_found / not_running 按成功返回且不 flush。taskId 缺失抛
 * `missing task_id`，其余错误取 `err.message` 并立即 flush，均不带 code。
 *
 * 日本語
 * `stop_task`: バックグラウンドタスクを 1 つ停止する。タスクが存在しない、または既に停止済みでも
 * 成功として応答する（冪等）。
 *
 * taskId + sessionId で、このセッションの実行だけを正確に停止し、terminateAll には触れない。
 * 成功時の flush は `afterResponseSent` で行う。not_found / not_running は成功として返し flush しない。
 * taskId が無ければ `missing task_id` を投げ、それ以外のエラーは `err.message` を使い即座に flush する。
 * いずれも code は付けない。
 */
export async function stopTask(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
  taskId: string,
): Promise<ThreadTaskResult> {
  if (typeof taskId !== 'string') {
    throw new ThreadCapabilityError('missing task_id');
  }

  try {
    // 按 task.executionId + task.sessionId 精确停止单条执行，绝不调用 terminateAll()。
    // task.executionId + task.sessionId で 1 件の実行だけを正確に停止する。terminateAll() は決して呼ばない。
    await stopRegistryTask({
      registry: session.taskRegistry,
      sessionId: session.requireConfig().getSessionId(),
      taskId,
    });
    return {
      payload: undefined,
      afterResponseSent: () => session.flushTaskControlEvents(),
    };
  } catch (err) {
    if (
      err instanceof TaskControlError &&
      (err.code === 'not_found' || err.code === 'not_running')
    ) {
      // 幂等成功：不 flush，afterResponseSent 为空操作。
      // 冪等な成功: flush せず、afterResponseSent は何もしない関数にする。
      return { payload: undefined, afterResponseSent: () => {} };
    }
    session.flushTaskControlEvents();
    throw new ThreadCapabilityError(
      err instanceof Error ? err.message : 'stop_task failed',
    );
  }
}

/**
 * `background_tasks`：带 toolUseId 时把执行中的工具调用转入后台，不带时列出当前后台任务。
 *
 * 按 sessionId 过滤，只转本会话的执行。toolUseId 类型非法抛 `invalid tool_use_id`
 * （文本里的 wire 键名不改写）；回包在带 toolUseId 时为 `{backgrounded}`，否则无 payload。
 *
 * 日本語
 * `background_tasks`: toolUseId があれば実行中のツール呼び出しをバックグラウンドに移し、無ければ
 * 現在のバックグラウンドタスクを列挙する。
 *
 * sessionId でフィルタし、このセッションの実行だけを移す。toolUseId の型が不正なら
 * `invalid tool_use_id` を投げる（文言中の wire キー名は書き換えない）。応答は toolUseId があれば
 * `{backgrounded}`、無ければペイロード無し。
 * 【注意: 実装との差異】「無ければ列挙する」とあるが、toolUseId 無しの場合も
 * ExecutionLifecycleService.backgroundTasks() を呼び、このセッションでバックグラウンド化可能な
 * フォアグラウンド実行を「すべて」バックグラウンドへ移す（packages/harness/core/src/services/
 * executionLifecycleService.ts の実装）。応答ペイロードも返さず、列挙は行っていない。
 */
export async function backgroundTasks(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
  options?: { toolUseId?: string },
): Promise<ThreadTaskResult> {
  const toolUseId = options?.toolUseId;
  if (toolUseId !== undefined && typeof toolUseId !== 'string') {
    throw new ThreadCapabilityError('invalid tool_use_id');
  }

  try {
    // static Map 是进程级，但按 sessionId 过滤只转本会话执行；绝不调用 terminateAll()。
    // static Map はプロセス単位だが、sessionId でフィルタしてこのセッションの実行だけを移す。terminateAll() は決して呼ばない。
    const backgrounded = ExecutionLifecycleService.backgroundTasks({
      sessionId: session.requireConfig().getSessionId(),
      toolUseId,
      reason: 'user',
    });
    return {
      payload: toolUseId === undefined ? undefined : { backgrounded },
      afterResponseSent: () => session.flushTaskControlEvents(),
    };
  } catch (err) {
    throw new ThreadCapabilityError(
      err instanceof Error ? err.message : 'background_tasks failed',
    );
  }
}
