/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { createContext, useContext } from 'react';
import type { TaskRegistry } from '@qwen-code/core';

// 【補足】このファイルの役割: core パッケージの TaskRegistry（サブエージェントやワークフローなど、
// バックグラウンドで動くタスクの登録簿）を UI に配る Context。
// 利用箇所: components/UnifiedTaskPanel.tsx、components/WorkflowPanel.tsx、
// components/messages/SubagentGroupDisplay.tsx などが useTaskRegistry() で取得し、タスクの一覧や進捗を表示する。
// 他の Context と違い、Provider が無ければ例外ではなく null を返す（タスク機能が無い場面でも描画できるようにするため【推測】）。
const TaskRegistryContext = createContext<TaskRegistry | null>(null);

export interface TaskRegistryProviderProps {
  registry: TaskRegistry;
  children: React.ReactNode;
}

export const TaskRegistryProvider: React.FC<TaskRegistryProviderProps> = ({
  registry,
  children,
}) => (
    <TaskRegistryContext.Provider value={registry}>
      {children}
    </TaskRegistryContext.Provider>
  );

export function useTaskRegistry(): TaskRegistry | null {
  return useContext(TaskRegistryContext);
}
