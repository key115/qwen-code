/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionTranscriptWriterImpl } from './session-transcript-writer-impl.js';
import type { SessionWriterMetadataSnapshot } from './session-transcript-writer-impl.js';

// 【補足】このファイルの役割: 共有ライター（SessionTranscriptWriterImpl）を参照カウントで管理する状態オブジェクトと、
// ライター初期化時に既存トランスクリプトから復元する状態（スナップショット）の型を定義する。
// 主な利用者は default-session-transcript-store.ts（ストアがセッションごとに 1 つの SessionWriterState を持つ）。

// 【補足】既存のトランスクリプトを読み直して得た「ライターの再開地点」。
// メタデータ（タイトル等）に加え、既に書かれたメッセージ uuid（重複書き込み防止用）と、
// 次に追記するメッセージの親（mainParentUuid）を持つ。
export interface SessionWriterStateSnapshot
  extends SessionWriterMetadataSnapshot {
  readonly messageUuids: readonly string[];
  /** UUID of the final message in the transcript, if any. （トランスクリプト内の最後のメッセージの UUID。無ければ未設定） */
  readonly mainParentUuid?: string | null;
  /** Explicit active leaf cursor, when one was recorded in the transcript. （トランスクリプトに明示的に記録された active leaf カーソル） */
  readonly activeLeafUuid?: string | null;
  /** True when the transcript file already existed on disk before the writer was acquired. （ライター取得前からトランスクリプトファイルがディスク上に存在していれば true） */
  readonly fileExisted?: boolean;
}

// 【補足】ストアから見た「管理対象ライター」の最小インターフェース。
// retain() で参照を 1 増やし（閉じかけなら false）、release() で 1 減らして 0 になれば閉じる（閉じたら true）。
export interface ManagedSessionWriterState {
  key: string;
  readonly writer: SessionTranscriptWriterImpl;
  filePath: string;
  retain(): boolean;
  release(): Promise<boolean>;
  forceClose(): Promise<void>;
}

/**
 * Reference-counted wrapper around one {@link SessionTranscriptWriterImpl}.
 *
 * Mirrors the legacy `SessionWriterState`: it tracks how many handles still
 * hold the writer, closes it when the count reaches zero, and guards against
 * double-close.
 *
 * 日本語
 * 1 つの SessionTranscriptWriterImpl を包む、参照カウント付きのラッパー。
 *
 * 旧実装の `SessionWriterState` と同じ動き: ライターを保持しているハンドル数を数え、0 になったら閉じ、
 * 二重 close を防ぐ。
 *
 * 【補足】lifecycle の状態遷移は 'open' → 'closing' → 'closed' の一方向。
 * - closing 中に forceClose() が再度呼ばれたら、同じ closePromise を返して完了を待たせる（close を 2 回走らせない）。
 * - closing/closed になった後の retain() は false を返し、呼び出し側（ストア）は新しいライターを作り直す。
 */
export class SessionWriterState implements ManagedSessionWriterState {
  references = 0;
  lifecycle: 'open' | 'closing' | 'closed' = 'open';
  closePromise: Promise<void> | undefined;

  constructor(
    public key: string,
    public filePath: string,
    readonly writer: SessionTranscriptWriterImpl,
  ) {}

  retain(): boolean {
    if (this.lifecycle !== 'open') {
      return false;
    }
    this.references++;
    return true;
  }

  async release(): Promise<boolean> {
    if (this.references > 0) {
      this.references--;
    }
    if (this.references > 0 || this.lifecycle !== 'open') {
      return false;
    }
    await this.forceClose();
    return true;
  }

  async forceClose(): Promise<void> {
    if (this.lifecycle === 'closed') {
      return;
    }
    if (this.lifecycle === 'closing') {
      return this.closePromise;
    }
    this.lifecycle = 'closing';
    this.closePromise = this.writer.close().finally(() => {
      this.lifecycle = 'closed';
    });
    return this.closePromise;
  }
}
