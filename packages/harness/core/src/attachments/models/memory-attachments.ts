/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BaseAttachment } from './base-attachment.js';
import type { ModelStreamUserMessage } from '../../provider/modelStreamRequest.js';
import type {
  AttachmentData,
  AttachmentToolUseContext,
} from '../types.js';
import { systemReminder } from '../message-helpers.js';

// 【補足】このファイルの役割:
// - メモリ（AGENTS.md などのプロジェクト指示ファイル）に関する添付クラスを定義する。
//   - RelevantMemoriesAttachment: 作業中に新たに見つかった入れ子の AGENTS.md の内容
//   - CurrentSessionMemoryAttachment: 旧形式。過去のセッションを読むためだけに残っている
// - 生成元: generators/memory-generators.ts の getRelevantMemoriesAttachments()
//   （get-attachments.ts の Layer 2）。

/**
 * Newly discovered memory files since last turn (JIT / delta).
 * Emitted when new AGENTS.md files are discovered during file access.
 * Startup memory (global/plugin/project/local) is no longer emitted as
 * attachments — it is injected ephemerally via prependUserContext().
 *
 * 日本語
 * 前回のターン以降に新たに見つかったメモリファイル（JIT／差分）。
 * ファイルアクセス中に新しい AGENTS.md が見つかったときに出力される。
 * 起動時のメモリ（global/plugin/project/local）は、もう添付としては出力しない —
 * prependUserContext() により一時的（保存されない形）に注入される。
 */
export class RelevantMemoriesAttachment extends BaseAttachment {
  readonly type = 'relevant_memories' as const;
  declare files: Array<{
    filePath: string;
    content: string;
    memoryType: string;
  }>;

  constructor(data: AttachmentData<RelevantMemoriesAttachment>) {
    super(data);
  }

  // 【補足】再開時に「読み込み済みの入れ子メモリのパス」を ctx に戻し、同じ AGENTS.md を
  // 二重に注入しないようにする。保存データが壊れている可能性に備え、型を 1 つずつ確認している。
  override restoreAttachmentContext(ctx: AttachmentToolUseContext): void {
    const files = Array.isArray(this.files) ? this.files : [];
    for (const file of files) {
      if (!file || typeof file !== 'object') continue;
      if (typeof file.filePath === 'string') {
        ctx.loadedNestedMemoryPaths.add(file.filePath);
      }
    }
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    if (this.files.length === 0) return [];
    const sections = this.files
      .map((f) => `Memory: ${f.filePath}:\n\n${f.content}`)
      .join('\n\n');
    return [systemReminder(sections)];
  }
}

/**
 * Session memory snapshot from the compression pipeline.
 * Contains the markdown summary produced by the session memory background fork.
 * Uses delta logic: only emitted when the snapshot changes.
 *
 * 日本語
 * 圧縮パイプライン由来のセッションメモリのスナップショット。
 * セッションメモリのバックグラウンドフォークが生成した Markdown の要約を含む。
 * 差分ロジックを使う: スナップショットが変わったときだけ出力する。
 */
/** Legacy transcript payload. Retained for reading older sessions; no runtime producer. （旧形式のトランスクリプトデータ。古いセッションを読むためだけに残しており、実行時に生成する処理は無い） */
// 【補足】上の 2 つの JSDoc のうち、現状を正しく表すのは 2 つ目（生成元は存在しない）。
export class CurrentSessionMemoryAttachment extends BaseAttachment {
  readonly type = 'current_session_memory' as const;
  /** Markdown summary produced by the session memory background fork. （セッションメモリのバックグラウンドフォークが生成した Markdown の要約） */
  declare snapshot: string;

  constructor(data: AttachmentData<CurrentSessionMemoryAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [systemReminder(this.snapshot)];
  }
}
