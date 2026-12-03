/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Type definitions for the auto-memory system.
 *
 * The auto-memory system stores structured memory entries as individual
 * Markdown files with YAML frontmatter. Four memory types are supported:
 *   - user:      User profile, preferences, expertise
 *   - feedback:  User corrections and confirmed patterns
 *   - project:   Project context not derivable from code
 *   - reference: Pointers to external systems and resources
 *
 * 日本語
 * 自動メモリ（auto-memory）システムの型定義。
 *
 * 自動メモリシステムは、構造化されたメモリのエントリを YAML フロントマター付きの
 * 個別の Markdown ファイルとして保存する。サポートするメモリの種類は 4 つ:
 *   - user:      ユーザーのプロフィール、好み、専門知識
 *   - feedback:  ユーザーからの修正指示や、確認済みのやり方
 *   - project:   コードからは読み取れないプロジェクトの文脈
 *   - reference: 外部システムやリソースへのポインタ（どこを見ればよいか）
 *
 * 【補足】MemoryType はリテラル型のユニオン（union of literal types）で、Java の enum に近いが
 * 実体は単なる文字列。各種類の詳しい説明は memory-types.ts のプロンプト文字列を参照。
 */

export type MemoryType = 'user' | 'feedback' | 'project' | 'reference';

// 【補足】1 つのメモリファイルを読み込んだ結果。structured-memory-store.ts などで生成される。
export interface MemoryEntry {
  /** The display name of the memory (from frontmatter). （メモリの表示名。フロントマターの name） */
  name: string;
  /** A short description of the memory (from frontmatter). （メモリの短い説明。フロントマターの description。今後の会話で関連性の判断に使われる） */
  description: string;
  /** The category of this memory. （このメモリの種類） */
  type: MemoryType;
  /** Absolute path to the memory file on disk. （ディスク上のメモリファイルの絶対パス） */
  filePath?: string;
  /** The body content of the memory file (after frontmatter). （メモリファイルの本文。フロントマターより後ろの部分） */
  content: string;
}
