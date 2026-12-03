/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BusinessInfo } from '../qoder/business-info.js';
import { z } from 'zod';

// 【補足】このファイルの役割: エージェントが TaskCreate / TaskUpdate 等のツールで管理する
// 「タスクリスト」（作業項目の一覧。TODO リストに近いもの）のデータ型を定義する。
// zod（実行時バリデーションライブラリ）でスキーマを定義し、z.infer で TypeScript の型を自動導出している。
// こうするとスキーマ（実行時チェック）と型（コンパイル時チェック）を二重に書かずに済む
// （Java でいえば Bean Validation 付きクラスから型を作る感覚）。
// 主な利用者: task-store.ts（ディスクへの保存・読み込み時の検証）、tools/taskTools.ts（ツール実装）、
// agents/teams/agent-team-task-coordination.ts（チーム内のタスク共有）。
// 【注意】ここのタスクリストは、unified-task.ts の「実行中のバックグラウンドタスク」とは別物。

// 【補足】タスクリスト項目が取りうる状態。as const により要素がリテラル型の readonly タプルになり、z.enum に渡せる。
export const TASK_STATUSES = ['pending', 'in_progress', 'completed'] as const;

export const TaskListStatusSchema = z.enum(TASK_STATUSES);
export type TaskListStatus = z.infer<typeof TaskListStatusSchema>;

export const TaskMetadataSchema = z.record(z.string(), z.unknown());

// 【補足】任意のキー・値を持てるメタデータ（Record<string, unknown>）。
// '_internal' キーが truthy なら内部用タスクとして扱う（isInternalTask 参照）。

// 【補足】タスクリストの 1 項目。主なフィールド:
// - subject: 短い件名 / description: 詳細 / activeForm: 実行中に表示する進行形の文言（例: "Running tests"）【推測】
// - owner: 担当者（チームメイトのエージェント名など）
// - blocks / blockedBy: 依存関係。「このタスクが妨げているタスク ID」と「このタスクを妨げているタスク ID」
// - businessInfo: 業務属性情報。passthrough() で未知のキーも捨てずに保持する
export const TaskListItemSchema = z.object({
  businessInfo: z
    .object({
      version: z.string(),
      id: z.string().optional(),
      model_key: z.string().optional(),
    })
    .passthrough()
    .optional(),
  id: z.string(),
  subject: z.string(),
  description: z.string(),
  activeForm: z.string().optional(),
  owner: z.string().optional(),
  status: TaskListStatusSchema,
  blocks: z.array(z.string()),
  blockedBy: z.array(z.string()),
  metadata: TaskMetadataSchema.optional(),
});

export type TaskListItem = z.infer<typeof TaskListItemSchema>;

// 【補足】タスク作成時の入力。id・status・依存関係はストア側（task-store.ts）で採番・初期化される。
export interface CreateTaskInput {
  businessInfo?: Readonly<BusinessInfo>;
  subject: string;
  description: string;
  activeForm?: string;
  metadata?: Record<string, unknown>;
}

// 【補足】タスク更新時の入力。指定したフィールドだけを更新する（部分更新）。
// status に 'deleted' を指定すると削除扱い、owner に null を指定すると担当者を外す（undefined は「変更しない」）。
// addBlocks / addBlockedBy は既存の依存関係への追加。
export interface UpdateTaskInput {
  businessInfo?: Readonly<BusinessInfo>;
  subject?: string;
  description?: string;
  activeForm?: string;
  status?: TaskListStatus | 'deleted';
  owner?: string | null;
  addBlocks?: string[];
  addBlockedBy?: string[];
  metadata?: Record<string, unknown>;
}

// 【補足】タスクリストの変更通知の内容。UI 更新などのリスナーへ渡される（task-store.ts 参照）。
export interface TaskListChange {
  taskListId: string;
  operation: 'create' | 'update' | 'delete' | 'clear';
  taskId?: string;
}

// 【補足】metadata._internal が truthy なタスク（システムが内部的に作ったもの）かどうか。
// Boolean(...) で truthy/falsy を真偽値に変換している。
export function isInternalTask(task: TaskListItem): boolean {
  return Boolean(task.metadata?.['_internal']);
}
