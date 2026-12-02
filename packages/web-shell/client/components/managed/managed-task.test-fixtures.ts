import type {
  ManagedTask,
  ManagedTaskCancelOperation,
  ManagedTaskEvent,
} from './managed-agent-provider';

// 【補足】このファイルの役割: Managed タスク（子エージェント等のバックグラウンド処理）関連テストで
// 共有するフィクスチャ。use-managed-tasks.test.tsx、use-managed-task-cancel.test.tsx、
// ManagedTaskPanel.test.tsx、ManagedSessionsPage.test.tsx から使われる。
// task: 実行中（running）でキャンセル可能な子エージェントタスクの例。
export const task: ManagedTask = {
  sessionId: 's1',
  taskId: 'task_0123456789abcdef',
  kind: 'child_agent',
  state: 'running',
  runtimeState: 'ready',
  createdAt: 1,
  startedAt: 2,
  artifactRefs: [],
  actionCapabilities: ['cancel'],
};
// 【補足】taskOperation: キャンセル操作がハーネス（実行環境）側で確認済み（completed / confirmed）になった応答の例。
export const taskOperation: ManagedTaskCancelOperation = {
  operationId: 'op1',
  sessionId: 's1',
  taskId: task.taskId,
  type: 'task_cancel',
  status: 'completed',
  admissionStage: 'harness_confirmed',
  deliveryState: 'confirmed',
  receiptId: 'receipt',
  replayed: false,
};
// 【補足】taskEvent: 指定カーソル位置のタスクイベントを生成するヘルパー。
// type が 'state_changed' のときだけ state を付ける（条件付きスプレッド `...(cond ? {...} : {})`）。
// `'running' as const` はリテラル型として扱わせるための指定（string に広がらないようにする）。
export function taskEvent(
  cursor: string,
  type = 'state_changed',
): ManagedTaskEvent {
  return {
    sessionId: task.sessionId,
    taskId: task.taskId,
    schemaVersion: 1,
    projectionVersion: 1,
    cursor,
    type,
    createdAt: 3,
    ...(type === 'state_changed' ? { state: 'running' as const } : {}),
  };
}
