/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionTranscriptWriter } from '../../interface/writer/session-transcript-writer.js';
import type { SessionTranscriptWriterImpl } from './session-transcript-writer-impl.js';

/**
 * A caller-owned lease over one shared session writer.
 *
 * Closing the lease releases the store's reference count; when the count
 * reaches zero the underlying writer is flushed and closed.
 *
 * 日本語
 * 共有されたセッションライター 1 つに対する、呼び出し側所有のリース（貸し出しハンドル）。
 *
 * リースを閉じるとストアの参照カウントが 1 減る。カウントが 0 になると、実体のライターが
 * フラッシュされて閉じられる。
 *
 * 【補足】このファイルの役割: 同じセッションを複数箇所が同時に書く場合でも、ファイルへの書き込みは
 * 1 つの SessionTranscriptWriterImpl に集約し、各呼び出し側には独立した「閉じられるハンドル」を渡すための薄いラッパー。
 * default-session-transcript-store.ts の acquireWriter() が生成する。
 * - 自分が close 済みなら、以後の record* は例外（assertActive）。他のリースには影響しない。
 * - close() は何度呼んでも 1 回しか release しない（参照カウントを二重に減らさない）。
 */
export class LeasedSessionTranscriptWriter implements SessionTranscriptWriter {
  readonly sessionId: string;
  readonly filePath: string;
  private active = true;

  constructor(
    private readonly writer: SessionTranscriptWriterImpl,
    private readonly release: () => Promise<void>,
  ) {
    this.sessionId = writer.getSessionId();
    this.filePath = writer.getSessionFilePath();
  }

  async recordMessages(
    messages: ReadonlyArray<import('../../interface/message/message.js').Message>,
  ): Promise<void> {
    this.assertActive();
    await this.writer.recordMessages(messages);
  }

  recordCustomTitle(title: string): Promise<void> {
    this.assertActive();
    return this.writer.recordCustomTitle(title);
  }

  recordAiTitle(title: string): Promise<void> {
    this.assertActive();
    return this.writer.recordAiTitle(title);
  }

  recordLastPrompt(text: string): Promise<void> {
    this.assertActive();
    return this.writer.recordLastPrompt(text);
  }

  recordSummary(summary: string): Promise<void> {
    this.assertActive();
    return this.writer.recordSummary(summary);
  }

  recordTag(tag: string | null): Promise<void> {
    this.assertActive();
    return this.writer.recordTag(tag);
  }

  recordWorkspaceDirectories(directories: readonly string[]): Promise<void> {
    this.assertActive();
    return this.writer.recordWorkspaceDirectories(directories);
  }

  // 【補足】外部 API から呼ばれる active leaf 記録は「明示的（explicit）」として扱う。
  // 内部の自動記録と区別する理由は session-transcript-writer-impl.ts の recordActiveLeaf() を参照。
  recordActiveLeaf(leafUuid: string | null): Promise<void> {
    this.assertActive();
    return this.writer.recordActiveLeaf(leafUuid, { explicit: true });
  }

  flush(): Promise<void> {
    this.assertActive();
    return this.writer.flush();
  }

  async close(): Promise<void> {
    if (!this.active) {
      return;
    }
    this.active = false;
    await this.release();
  }

  private assertActive(): void {
    if (!this.active) {
      throw new Error('SessionTranscriptWriter is closed');
    }
  }
}
