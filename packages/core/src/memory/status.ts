/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { type MemoryManager, type MemoryTaskRecord } from './manager.js';
import {
  getAutoMemoryIndexPath,
  getAutoMemoryRoot,
  type ProjectMemoryOwner,
} from './paths.js';
import {
  readProjectMemoryCursor,
  readProjectMemoryMetadata,
} from './project-commit.js';
import { scanAutoMemoryTopicDocuments } from './scan.js';
import { readAutoMemoryIndex } from './store.js';
import type {
  AutoMemoryExtractCursor,
  AutoMemoryMetadata,
  AutoMemoryType,
} from './types.js';
import { AUTO_MEMORY_TYPES } from './types.js';

// 【補足】このファイルの役割: プロジェクトの管理自動メモリ（managed auto-memory）の状態を
// 1 つのスナップショットにまとめる。メモリのルートと索引（MEMORY.md）の内容、抽出カーソル、
// メタデータ、トピック（メモリ種別）ごとのエントリ数、抽出/dream/移行タスクの実行状況を返す。
// 呼び出し元: packages/core/src/memory/manager.ts の MemoryManager.getStatus()。
// 【推測】CLI の /memory 系の状態表示や管理 UI がその結果を表示に使う。

// 【補足】トピック（メモリ種別: user / feedback / project / reference 等）ごとの集計。
export interface ManagedAutoMemoryTopicStatus {
  topic: AutoMemoryType;
  entryCount: number;
  filePaths: string[];
}

// 【補足】状態スナップショット全体。cursor は「会話のどこまでメモリ抽出済みか」を示す位置情報、
// *Tasks は MemoryManager が保持するバックグラウンドタスク記録（新しい順の先頭数件）。
export interface ManagedAutoMemoryStatus {
  root: string;
  indexPath: string;
  indexContent: string;
  cursor?: AutoMemoryExtractCursor;
  metadata?: AutoMemoryMetadata;
  extractionRunning: boolean;
  migrationRunning: boolean;
  topics: ManagedAutoMemoryTopicStatus[];
  extractionTasks: MemoryTaskRecord[];
  dreamTasks: MemoryTaskRecord[];
  migrationTasks: MemoryTaskRecord[];
}

// 【補足】状態を収集する。読み取り失敗は空文字や undefined にフォールバックし、状態表示自体は
// 失敗させない（ただしトピック文書の走査 scanAutoMemoryTopicDocuments の失敗は伝播する）。
export async function getManagedAutoMemoryStatus(
  projectRoot: string,
  manager: MemoryManager,
  owner?: ProjectMemoryOwner,
): Promise<ManagedAutoMemoryStatus> {
  const root = getAutoMemoryRoot(projectRoot, owner);
  const indexPath = getAutoMemoryIndexPath(projectRoot, owner);

  const indexContent = await readAutoMemoryIndex(projectRoot, owner).catch(
    () => '',
  );
  const [cursor, metadata, docs] = await Promise.all([
    readProjectMemoryCursor(root, owner).catch(() => undefined),
    readProjectMemoryMetadata(projectRoot, owner).catch(() => undefined),
    scanAutoMemoryTopicDocuments(projectRoot, owner),
  ]);

  // Aggregate per-entry files by topic
  // （エントリごとのファイルをトピック別に集計する）
  const byTopic = new Map<AutoMemoryType, string[]>();
  for (const doc of docs) {
    const list = byTopic.get(doc.type) ?? [];
    list.push(doc.filePath);
    byTopic.set(doc.type, list);
  }

  // 【補足】エントリが 0 件の種別も含め、定義済みの全種別を固定順で並べる。
  const topics = AUTO_MEMORY_TYPES.map((topic) => ({
    topic,
    entryCount: byTopic.get(topic)?.length ?? 0,
    filePaths: byTopic.get(topic) ?? [],
  }));

  // 【補足】`as const` で型を string ではなくリテラル型 'extract' 等に絞り、
  // listTasksByType の引数型（タスク種別のユニオン型）に合わせる。
  const extractTaskType = 'extract' as const;
  const dreamTaskType = 'dream' as const;
  const migrationTaskType = 'migration' as const;
  const allMigrationTasks = manager.listTasksByType(
    migrationTaskType,
    projectRoot,
  );
  const migrationTasks = allMigrationTasks.slice(0, 8);

  return {
    root,
    indexPath,
    indexContent: indexContent ?? '',
    cursor,
    metadata,
    extractionRunning: manager
      .listTasksByType(extractTaskType, projectRoot)
      .some((t) => t.status === 'running'),
    migrationRunning: allMigrationTasks.some(
      (task) => task.status === 'running',
    ),
    topics,
    extractionTasks: manager
      .listTasksByType(extractTaskType, projectRoot)
      .slice(0, 8),
    dreamTasks: manager.listTasksByType(dreamTaskType, projectRoot).slice(0, 5),
    migrationTasks,
  };
}
