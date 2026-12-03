/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 后台子 Agent 事件的过滤与 drain。
 *
 * 后台 Agent 的工具调用立即返回，engine 只在前台工具等待期间消费 `subagent-sdk-events`
 * 队列，于是 progress 与正文增量会一直停在里面。这里按 TaskRegistry 的后台任务身份过滤，
 * 只取后台任务自己的事件；`task_started` 留给 engine，保持既有的「先 task_started、后
 * 工具结果」帧序。
 *
 * 日本語
 * バックグラウンドのサブエージェント（子 Agent）イベントのフィルタリングと吸い出し（drain）。
 *
 * バックグラウンド Agent のツール呼び出しはすぐに返るため、engine はフォアグラウンドのツールを待っている間しか
 * `subagent-sdk-events` キューを消費しない。その結果、progress や本文の差分（delta）がキューに溜まったままになる。
 * ここでは TaskRegistry 上のバックグラウンドタスクの識別子でフィルタし、バックグラウンドタスク自身のイベントだけを
 * 取り出す。`task_started` は engine に任せ、既存の「先に task_started、その後にツール結果」というフレーム順を保つ。
 */

// 【補足】このファイルの役割:
// - 呼び出し元: thread-session/threadSession.ts の pumpBackgroundSubagentEvents()（setInterval で定期実行される
//   「イベントポンプ」）。ターン終了後も動き続けるバックグラウンドエージェントの進捗をホストへ転送するために使う。
// - 取り出したイベントは SessionQueryRunner.projectSubagentEvent()（query/sessionQueryRunner.ts）で SDKMessage に変換される。
// - キュー本体は harness/core 側（drainSubagentSdkEvents）。フォアグラウンド時は core の
//   tool-executor/streaming/tool-execution-wait.ts が同じキューを消費する。

import {
  TASK_LIFECYCLE_SUBTYPES,
  drainSubagentSdkEvents,
  getSubagentSdkEventTaskIdentity,
  type QueryEvent,
} from '@qwen-code/core';

// 【補足】フィルタに使う識別子の集合。タスク ID 系（内部 ID / 公開 ID / taskId）と、起動したツール呼び出しの ID の
// どちらかに一致すればバックグラウンドタスクのイベントとみなす。ReadonlySet は読み取り専用ビューの型。
export interface BackgroundSubagentTaskIdentity {
  readonly taskIds: ReadonlySet<string>;
  readonly toolUseIds: ReadonlySet<string>;
}

// 【補足】TaskRegistry のタスクのうち、バックグラウンド化されたエージェントタスクの形。
export interface BackgroundAgentTask {
  readonly id: string;
  readonly publicId?: string;
  readonly taskId: string;
  readonly toolUseId?: string;
  readonly type: 'local_agent' | 'in_process_teammate';
  readonly isBackgrounded: boolean;
}

// 【補足】型ガード: ローカルエージェント / インプロセスのチームメイトで、かつバックグラウンド化済みのタスクだけ true。
export function isBackgroundAgentTask(task: {
  readonly type: string;
  readonly isBackgrounded?: boolean;
}): task is BackgroundAgentTask {
  return (
    (task.type === 'local_agent' || task.type === 'in_process_teammate') &&
    task.isBackgrounded === true
  );
}

// 【補足】1 件のイベントを取り出すべきかの判定:
// - task_started は engine に残す（フレーム順を守るため）→ false
// - background_tasks_changed は、追跡中のタスクが 1 つでもあれば取り出す
// - それ以外の system イベントはタスクのライフサイクル系 subtype だけを対象にする
// - 最後に、イベントのタスク識別子が追跡中の集合に含まれるかで決める
export function isBackgroundSubagentEvent(
  event: QueryEvent,
  identity: BackgroundSubagentTaskIdentity,
): boolean {
  if (event.type === 'system') {
    if (event.subtype === 'task_started') return false;
    if (event.subtype === 'background_tasks_changed') {
      return identity.taskIds.size > 0 || identity.toolUseIds.size > 0;
    }
    if (!TASK_LIFECYCLE_SUBTYPES.has(event.subtype)) return false;
  }
  const task = getSubagentSdkEventTaskIdentity(event);
  return (
    (task.taskId !== undefined && identity.taskIds.has(task.taskId)) ||
    (task.toolUseId !== undefined && identity.toolUseIds.has(task.toolUseId))
  );
}

// 【補足】セッションのキューから条件に合うイベントだけを取り出して（キューからは削除される）返す。
export function drainBackgroundSubagentEvents(
  sessionId: string,
  identity: BackgroundSubagentTaskIdentity,
): QueryEvent[] {
  return drainSubagentSdkEvents(sessionId, (event) =>
    isBackgroundSubagentEvent(event, identity),
  );
}
