/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 自動メモリ（auto memory）機能で共通に使う定数と型の定義。
// メモリの種類（type）・スコープ（scope）・カテゴリ（category）と、メタデータ JSON の形を定める。
// packages/core/src/memory/ 配下のほぼ全ファイル（tree.ts, structured-scan.ts, extract.ts,
// user-dream.ts, project-commit.ts など）から import される。
//
// 【補足】`[...] as const` で配列を読み取り専用のリテラル型タプルにし、
// `(typeof X)[number]` でその要素のユニオン型（例: 'user' | 'feedback' | ...）を取り出している。
// 値（実行時に列挙できる配列）と型を 1 か所で定義する TypeScript の定番パターン。
// Java なら enum 1 つで済むところを、配列定数 + 型エイリアスの 2 つで表現している。
//
// 【補足】メモリの種類: user（ユーザー情報）/ feedback（ユーザーからの指摘）/
// project（プロジェクト情報）/ reference（参照情報）。
export const AUTO_MEMORY_TYPES = [
  'user',
  'feedback',
  'project',
  'reference',
] as const;

export type AutoMemoryType = (typeof AUTO_MEMORY_TYPES)[number];

// 【補足】メモリの保存スコープ。project = プロジェクト単位、user = プロジェクト横断のユーザー単位、
// team = チーム共有。この配列の順序は tree.ts の SCOPE_ORDER として表示順にも使われる。
export const AUTO_MEMORY_SCOPES = ['project', 'user', 'team'] as const;

export type AutoMemoryScope = (typeof AUTO_MEMORY_SCOPES)[number];

// 【補足】メモリ木（tree.ts）で使う固定カテゴリ一覧。メモリファイルの frontmatter の
// category に書かれ、この配列の順序がカテゴリの表示順になる。
export const AUTO_MEMORY_TREE_CATEGORIES = [
  'basic_information',
  'hobbies',
  'communication_preference',
  'behavior_habit',
  'project_introduction',
  'tech_stack',
  'build_configuration',
  'dependency_configuration',
  'ide_configuration',
  'scm_configuration',
  'environment_configuration',
  'code_standard',
  'practice_standard',
  'testing_standard',
  'comment_standard',
  'tool_experience',
  'mcp_experience',
  'common_pitfall',
  'important_decision',
  'task_summary',
] as const;

// 【補足】カテゴリ未設定／不明なメモリを入れるための予備カテゴリ。
export const AUTO_MEMORY_UNCATEGORIZED = 'uncategorized' as const;

export type AutoMemoryTreeCategory =
  (typeof AUTO_MEMORY_TREE_CATEGORIES)[number];

export type AutoMemoryTreeCategoryKey =
  | AutoMemoryTreeCategory
  | typeof AUTO_MEMORY_UNCATEGORIZED;

// 【補足】メタデータ JSON のスキーマバージョン。`version: typeof AUTO_MEMORY_SCHEMA_VERSION`
// とすると型はリテラル型 1 になり、1 以外の値を代入するとコンパイルエラーになる。
export const AUTO_MEMORY_SCHEMA_VERSION = 1;

// 【補足】メモリの出典（どのセッションのどのメッセージから記録したか）。
export interface AutoMemorySourceRef {
  sessionId?: string;
  recordedAt: string;
  messageIds?: string[];
}

// 【補足】プロジェクトメモリのメタデータ。直近の抽出（extraction: 会話からメモリを作る処理）と
// dream（既存メモリの整理・統合処理）の実行時刻・対象トピック・結果を記録する。
// `?:` はオプショナルプロパティ（存在しない場合は undefined）。
export interface AutoMemoryMetadata {
  version: typeof AUTO_MEMORY_SCHEMA_VERSION;
  createdAt: string;
  updatedAt: string;
  lastExtractionAt?: string;
  lastExtractionSessionId?: string;
  lastExtractionTouchedTopics?: AutoMemoryType[];
  lastExtractionStatus?: 'updated' | 'noop';
  lastDreamAt?: string;
  lastDreamSessionId?: string;
  lastDreamTouchedTopics?: AutoMemoryType[];
  lastDreamStatus?: 'updated' | 'noop';
  recentSessionIdsSinceDream?: string[];
}

// 【補足】ユーザーメモリ dream の状態。状態遷移は packages/core/src/memory/user-dream.ts で管理する
// （idle/pending → running → updated/noop/pending、または failed/cancelled）。
export type UserAutoMemoryDreamStatus =
  | 'idle'
  | 'pending'
  | 'running'
  | 'updated'
  | 'noop'
  | 'failed'
  | 'cancelled';

// 【補足】ユーザーメモリのメタデータ（user-dream.ts が読み書きする）。
// - dirtyMutations: 前回の dream 以降にユーザーメモリへ書き込まれた回数
// - lastAttemptAt: 失敗／キャンセルした最後の試行時刻（再試行の間隔制御に使う）
// - pendingReason: dream が必要と判断された理由（書き込み回数超過 or 文書数上限）
export interface UserAutoMemoryMetadata {
  version: typeof AUTO_MEMORY_SCHEMA_VERSION;
  createdAt: string;
  updatedAt: string;
  lastDreamAt?: string;
  lastAttemptAt?: string;
  dirtyMutations: number;
  status: UserAutoMemoryDreamStatus;
  pendingReason?: 'dirty_mutations' | 'document_limit';
}

// 【補足】抽出処理（packages/core/src/memory/extract.ts）の進捗カーソル。
// processedOffset はセッション記録のどこまで処理済みかを表し、sessions でセッションごとに保持する。
// projectIndexRebuildPending はプロジェクトのインデックス再構築が保留中であることを示すフラグ
// （型が `true` のみなので、立っているか存在しないかの 2 状態）。
export interface AutoMemoryExtractCursor {
  sessionId?: string;
  processedOffset?: number;
  projectIndexRebuildPending?: true;
  sessions?: Record<string, { processedOffset?: number; updatedAt: string }>;
  updatedAt: string;
}
