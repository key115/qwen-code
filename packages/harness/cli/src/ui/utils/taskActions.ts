/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ExecutionLifecycleService,
  isAgentTask,
  isActiveStatus,
  isInternalAgentTask,
  isTerminalStatus,
  isWorkflowTask,
  type TaskRegistry,
  type UnifiedTask,
} from '@qwen-code/core';

// 【補足】このファイルの役割: バックグラウンドタスク（シェルコマンド、サブエージェント、
// ワークフロー等）を一覧するタスクパネルで「閉じる／停止する」操作の共通ロジックを置く。
// 呼び出し元は ui/AppContainer.tsx、ui/components/WorkflowPanel.tsx、
// ui/components/AgentSessionRail.tsx、ui/commands/tasksCommand.tsx など。
// 実際のプロセス停止は core の ExecutionLifecycleService、状態の保持は TaskRegistry が担う。

/**
 * Shared dismiss/kill logic for the unified task panel.
 *
 * - Terminal tasks (killed/completed/failed): removed from registry.
 * - Active tasks: killed via ExecutionLifecycleService, registry updated
 *   to 'killed', and an info message emitted for agent tasks.
 * - Paused workflows: transitioned to 'killed' without restarting execution.
 */
// 共通タスクパネルで、タスクを閉じる操作と停止する操作を扱う。
// 終了済み（停止・完了・失敗）のタスクはレジストリから削除する。
// 実行中のタスクは ExecutionLifecycleService を介して停止し、レジストリを killed に更新する。
// エージェントのタスクでは情報メッセージも通知する。
// 一時停止中のワークフローは再開させずに killed に移す。
// 【補足】引数: registry はタスク状態の保管場所（未初期化時は null）、task は対象タスク、
// addInfoMessage は画面に情報メッセージを出すコールバック（省略可。`?.()` は Java でいう
// null チェック付き呼び出し）。分岐は上から順に次のとおり:
// 1. 既に終了状態 → 一覧から削除するだけ。
// 2. 内部エージェントで killable === false → 停止できない旨を通知して何もしない。
// 3. 一時停止中のワークフロー → 実行を再開せず、状態だけ killed にする。
// 4. 実行中 → local_bash はライフサイクルに停止を任せて終了。それ以外は停止要求を出し、
//    レジストリも即座に killed に更新する（notified: true で完了通知の重複を防ぐ【推測】）。
export function dismissTask(
  registry: TaskRegistry | null,
  task: UnifiedTask,
  addInfoMessage?: (text: string) => void,
): void {
  if (isTerminalStatus(task.status)) {
    registry?.remove(task.id);
  } else if (isInternalAgentTask(task) && task.killable === false) {
    addInfoMessage?.(
      `${task.agentName} is managed by the background service.`,
    );
  } else if (task.status === 'paused' && isWorkflowTask(task)) {
    registry?.update(task.id, {
      status: 'killed',
      endTime: Date.now(),
      notified: true,
    });
  } else if (isActiveStatus(task.status)) {
    if (task.type === 'local_bash') {
      // The lifecycle owns the terminal transition. A failed stop must remain
      // visible and retryable instead of being dismissed as already killed.
      // 最終状態への遷移はライフサイクル側が担当する。
      // 停止が失敗したタスクは、停止済みとして非表示にせず、表示を維持して再試行できるようにする。
      void ExecutionLifecycleService.kill(task.executionId).catch(
        (error: unknown) => {
          addInfoMessage?.(`Could not stop task: ${String(error)}`);
        },
      );
      return;
    }
    if (isWorkflowTask(task)) {
      registry?.kill(task.id, 'user_stop');
    }
    void ExecutionLifecycleService.kill(
      task.executionId,
      isWorkflowTask(task) ? 'user_stop' : undefined,
    );
    registry?.update(task.id, {
      status: 'killed',
      endTime: Date.now(),
      notified: true,
    });
    if (isAgentTask(task)) {
      addInfoMessage?.(`Agent "${task.description}" was stopped`);
    }
  }
}
