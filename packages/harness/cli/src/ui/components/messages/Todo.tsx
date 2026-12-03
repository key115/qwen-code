/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useMemo, useSyncExternalStore } from 'react';
import {
  type Config,
  type TodoList,
} from '@qwen-code/core';
import { useUIState } from '../../contexts/UIStateContext.js';
import type { HistoryItemToolGroup } from '../../types.js';
import { Checklist } from '../Checklist.js';
import type { ChecklistItemData } from '../ChecklistItem.js';
import { formatCommand } from '../../key/keybindingUtils.js';
import { Command } from '../../key/keyBindings.js';
import {
  emptyTaskTrayStore,
  getTaskTrayStore,
} from '../../state/taskTrayStore.js';

// 【補足】このファイルの役割: 入力欄付近に表示する「Todo / Tasks」のチェックリスト（TodoTray）。
// 呼び出し元: ComposerActivityTray.tsx。データ源は 2 通りある:
// 1. タスク機能が有効（config.isTasksEnabled()）: core のタスクストアの内容を、taskTrayStore 経由で購読して表示する
//    （#ID、作業中なら activeForm（進行形の説明）、担当者、未解決の依存タスク「blocked by #3」を併記）
// 2. 無効: 会話履歴を新しい順にさかのぼり、最後に todo 書き込みツールが返した結果（resultDisplay.todos）を表示する
// 表示の展開/折りたたみは UI 状態 showFullTodos で切り替える（ショートカットは SHOW_FULL_TODOS）。

export const TodoTray: React.FC<{
  config?: Config;
}> = ({ config }) => {
  const uiState = useUIState();
  const tasksEnabled = config?.isTasksEnabled() ?? false;
  const taskStore =
    tasksEnabled && config ? config.getTaskStore() : undefined;
  const taskTrayStore = taskStore
    ? getTaskTrayStore(taskStore)
    : emptyTaskTrayStore;
  // 【補足】useSyncExternalStore は React 外のストア（ここでは taskTrayStore）を購読し、変化したら再描画する React のフック。
  // 引数は (購読関数, 現在値の取得関数, サーバー描画用の現在値取得関数)。タスク機能が無効なら空のストアを購読する
  // （フックは条件分岐で呼んだり呼ばなかったりしてはいけない、という React の規則を守るため）。
  const tasks = useSyncExternalStore(
    taskTrayStore.subscribe,
    taskTrayStore.getSnapshot,
    taskTrayStore.getSnapshot,
  );

  const todos: TodoList | null = useMemo(() => {
    for (let index = uiState.history.length - 1; index >= 0; index -= 1) {
      const entry = uiState.history[index];
      if (entry.type !== 'tool_group') continue;
      const toolGroup = entry as HistoryItemToolGroup;
      for (const tool of toolGroup.tools) {
        if (
          typeof tool.resultDisplay === 'object' &&
          tool.resultDisplay !== null &&
          'todos' in tool.resultDisplay
        ) {
          return tool.resultDisplay;
        }
      }
    }
    return null;
  }, [uiState.history]);

  const todoItems: ChecklistItemData[] = useMemo(() => {
    if (!todos?.todos) return [];
    return todos.todos.map((todo) => ({
      status: todo.status,
      label: todo.description,
    }));
  }, [todos]);

  if (tasksEnabled) {
    const completedIds = new Set(
      tasks
        .filter((task) => task.status === 'completed')
        .map((task) => task.id),
    );
    const taskItems: ChecklistItemData[] = tasks.map((task) => {
      const label =
        task.status === 'in_progress' && task.activeForm
          ? task.activeForm
          : task.subject;
      const owner = task.owner ? ` · ${task.owner}` : '';
      const unresolvedBlockers = task.blockedBy.filter(
        (id) => !completedIds.has(id),
      );
      const blockers =
        unresolvedBlockers.length > 0
          ? ` · blocked by ${unresolvedBlockers.map((id) => `#${id}`).join(', ')}`
          : '';
      return {
        status: task.status,
        label: `#${task.id} ${label}${owner}${blockers}`,
      };
    });
    return (
      <Checklist
        title="Tasks"
        items={taskItems}
        isExpanded={uiState.showFullTodos}
        toggleHint={`${formatCommand(Command.SHOW_FULL_TODOS)} to toggle`}
      />
    );
  }

  if (!todos?.todos) return null;
  return (
    <Checklist
      title="Todo"
      items={todoItems}
      isExpanded={uiState.showFullTodos}
      toggleHint={`${formatCommand(Command.SHOW_FULL_TODOS)} to toggle`}
    />
  );
};
