/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tasks モジュールの公開 API をまとめるバレル（barrel）ファイル。
// unified-task.ts（タスクの型と判定関数）、task-registry.ts（実行中タスクの登録簿）、
// task-control.ts（停止操作）、execution-bridge.ts（実行ライフサイクルの橋渡し）、
// タスクリスト関連（task-list-*.ts / task-store.ts）をここから再エクスポートする。
// `type X` 付きの項目は型だけのエクスポートで、コンパイル後の JS には残らない。

export {
  type TaskType,
  type TaskStatus,
  type UnifiedTaskBase,
  type BashUnifiedTask,
  type AgentUnifiedTask,
  type WorkflowUnifiedTask,
  type InternalAgentUnifiedTask,
  type VideoGenUnifiedTask,
  type UnifiedTask,
  isActiveStatus,
  isTerminalStatus,
  isBashTask,
  isAgentTask,
  isWorkflowTask,
  isInternalAgentTask,
  isVideoGenTask,
} from './unified-task.js';

export { TaskRegistry } from './task-registry.js';
export {
  stopTask,
  TaskControlError,
  type TaskControlErrorCode,
  type StopTaskResult,
} from './task-control.js';

export { bridgeExecutionLifecycleToRegistry } from './execution-bridge.js';

export {
  type BackgroundWindDownPolicy,
  DEFAULT_BACKGROUND_WIND_DOWN_POLICY,
} from './background-wind-down-policy.js';

export * from './task-list-id.js';
export * from './task-list-types.js';
export * from './task-store.js';
