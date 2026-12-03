/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { CommandKind, type SlashCommand } from './types.js';
import { UnifiedTaskPanel } from '../components/UnifiedTaskPanel.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { useTaskRegistry } from '../contexts/TaskRegistryContext.js';
import { dismissTask } from '../utils/taskActions.js';

// 【補足】このファイルの役割: `/tasks`（別名 `/bg`, `/background`）と `/workflows` コマンドの定義。
// `/tasks` はバックグラウンドタスク（サブエージェント、シェル、ワークフロー等）の一覧パネルを開く。
// `/workflows` はセッションレール（AgentSessionRail）でワークフロータスクを閲覧する画面に切り替える。

// 【補足】UnifiedTaskPanel に最新の状態を渡すためのラッパーコンポーネント。
// コマンドの action は 1 回しか呼ばれないので、そこで tasks を渡すと値が固定されてしまう。
// React コンポーネント内で useUIState()/useTaskRegistry() フックを使うことで、
// タスクの状態が変わるたびに再描画され、常に最新の一覧が表示される。
// 「閉じる/削除」操作は utils/taskActions.ts の dismissTask() に委譲する
// （終了済みならレジストリから削除、実行中なら停止など、状態に応じて処理が変わる）。
function UnifiedTaskPanelWithState({
  onClose,
}: {
  onClose: () => void;
}) {
  const uiState = useUIState();
  const registry = useTaskRegistry();
  return (
    <UnifiedTaskPanel
      tasks={uiState.unifiedTasks}
      onClose={onClose}
      onDismissTask={(task) =>
        dismissTask(registry, task, (text) =>
          uiState.historyManager.addItem({ type: 'info', text }, Date.now()),
        )
      }
    />
  );
}

export const tasksCommand: SlashCommand = {
  name: 'tasks',
  altNames: ['bg', 'background'],
  kind: CommandKind.BUILT_IN,
  description: 'Show background tasks panel',
  autoExecute: true,
  isSafeConcurrent: true,
  action: async (context) => ({
    type: 'custom_dialog',
    component: (
      <UnifiedTaskPanelWithState
        onClose={() => context.ui.removeComponent()}
      />
    ),
  }),
};

export const workflowsCommand: SlashCommand = {
  name: 'workflows',
  altNames: ['workflow-tasks'],
  kind: CommandKind.BUILT_IN,
  description: 'Browse workflow tasks in the session rail',
  autoExecute: true,
  isSafeConcurrent: true,
  action: async (context) => {
    context.ui.viewWorkflowSessions();
  },
};
