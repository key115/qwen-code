/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TranscriptMessageEntry } from './transcript-message-entry.js';
import type {
  ActiveLeafEntry,
  AiTitleEntry,
  ContentReplacementEntry,
  CustomTitleEntry,
  FileHistorySnapshotEntry,
  LastPromptEntry,
  ModeEntry,
  RelocatedEntry,
  RuntimeConfigEntry,
  SummaryEntry,
  TagEntry,
  TokenStatsEntry,
  WorktreeStateEntry,
  WorkspaceDirectoriesEntry,
} from './transcript-metadata-entries.js';

// 【補足】このファイルの役割: トランスクリプト JSONL に現れる全エントリー型のユニオンと、
// 「メッセージ系エントリーか」を判定する型ガードを定義する。
// ライター（domain/impl/writer）、コーデック（infra/codec）、リーダー（infra/reader）で共通に使う。

/** Discriminated union of all JSONL entry types known to the writer. （ライターが知っている全 JSONL エントリー型の判別共用体。type フィールドで種類を区別する） */
export type TranscriptEntry =
  | TranscriptMessageEntry
  | SummaryEntry
  | CustomTitleEntry
  | AiTitleEntry
  | LastPromptEntry
  | TagEntry
  | ModeEntry
  | WorkspaceDirectoriesEntry
  | RuntimeConfigEntry
  | ContentReplacementEntry
  | FileHistorySnapshotEntry
  | TokenStatsEntry
  | ActiveLeafEntry
  | RelocatedEntry
  | WorktreeStateEntry;

/**
 * Returns true when the entry is a persisted message that participates in the
 * main or sidechain DAG.
 *
 * 日本語
 * エントリーが、メインまたはサイドチェーンの DAG に参加する永続化メッセージなら true を返す。
 * 【補足】attachment は type だけでなく実際に attachment フィールドを持つ場合のみメッセージとみなす。
 * `'attachment' in entry` は「オブジェクトにそのプロパティがあるか」を調べる JS の演算子。
 */
export function isTranscriptMessageEntry(
  entry: TranscriptEntry,
): entry is TranscriptMessageEntry {
  if (entry.type === 'attachment') {
    return 'attachment' in entry;
  }
  return (
    entry.type === 'user' ||
    entry.type === 'assistant' ||
    entry.type === 'system'
  );
}
