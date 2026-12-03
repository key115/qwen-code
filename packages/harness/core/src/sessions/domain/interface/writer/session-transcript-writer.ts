/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Message } from '../message/message.js';

/**
 * A caller-owned lease over one session's transcript file.
 *
 * Implementations may buffer writes internally; callers should `flush()`
 * before relying on durability and `close()` when the session is finished.
 *
 * 日本語
 * 1 セッションのトランスクリプトファイルに対する、呼び出し側が所有するリース（貸し出しハンドル）。
 *
 * 実装は内部で書き込みをバッファリングしてよい。呼び出し側は、書き込みの永続性に依存する前に
 * `flush()` を呼び、セッション終了時には `close()` を呼ぶこと。
 *
 * 【補足】このファイルの役割: トランスクリプト（<sessionId>.jsonl）への追記 API の契約。
 * 実装は domain/impl/writer/session-transcript-writer-impl.ts（実体）と
 * leased-session-transcript-writer.ts（共有ライターへのリース）。
 * record* 系はすべて「新しい行を追記する」だけで、既存行は書き換えない（append-only）。
 */
export interface SessionTranscriptWriter {
  /** The session id this writer is bound to. （このライターが紐付くセッション ID） */
  readonly sessionId: string;
  /** Absolute path of the transcript JSONL file. （トランスクリプト JSONL ファイルの絶対パス） */
  readonly filePath: string;

  /**
   * Appends one or more messages to the transcript main chain.
   * Implementations decide how messages are encoded into JSONL entries.
   *
   * 日本語
   * 1 つ以上のメッセージをトランスクリプトのメインチェーンへ追記する。
   * メッセージを JSONL エントリーへどうエンコードするかは実装が決める。
   */
  recordMessages(messages: readonly Message[]): Promise<void>;

  /** Records a user-set custom title in the transcript metadata. （ユーザーが設定したタイトルをメタデータとして記録する） */
  recordCustomTitle(title: string): Promise<void>;

  /** Records an AI-generated title in the transcript metadata. （AI が生成したタイトルをメタデータとして記録する） */
  recordAiTitle(title: string): Promise<void>;

  /** Records the most recent meaningful user prompt in the transcript metadata. （直近の意味のあるユーザープロンプトをメタデータとして記録する） */
  recordLastPrompt(text: string): Promise<void>;

  /** Records a compact summary in the transcript metadata. （コンパクション要約をメタデータとして記録する） */
  recordSummary(summary: string): Promise<void>;

  /** Records a user tag in the transcript metadata; null clears it. （ユーザータグを記録する。null でタグを解除） */
  recordTag(tag: string | null): Promise<void>;

  /** Records the workspace directories authorized for the session. （セッションで許可されたワークスペースディレクトリを記録する） */
  recordWorkspaceDirectories(directories: readonly string[]): Promise<void>;

  /** Records the active-leaf cursor for the main chain. （メインチェーンの active leaf カーソルを記録する。巻き戻しで使う） */
  recordActiveLeaf(leafUuid: string | null): Promise<void>;

  /** Flushes any buffered entries to disk. （バッファ中のエントリーをディスクへ書き出す） */
  flush(): Promise<void>;

  /** Closes the writer and releases underlying file resources. （ライターを閉じ、ファイルリソースを解放する） */
  close(): Promise<void>;
}
