/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TranscriptEntry } from '../entry/transcript-entry.js';

// 【補足】このファイルの役割: WriterCoordinator.acquire() が返す「書き込みチャネルの貸出券（リース）」の型。
// 利用者（domain/impl/writer/session-transcript-writer-impl.ts など）は AppendChannel を直接持たず、
// このリース経由で操作する。実装は managed-append-channel-lease.ts の ManagedAppendChannelLease。
// - filePath: 正規化済み（canonical）の transcript パス。
// - append(): エントリを追記キューに入れ、物理的に書き込まれたら解決する Promise を返す。
// - barrier()/flush(): それまでに受け付けた追記がすべてディスクに書かれるまで待つ（flush は barrier の別名）。
// - readTail()/readAll(): 書き込み順序を守ったうえでファイル末尾/全体を読む。
// - release(): 使い終わったことをコーディネーターに伝える。以後このリースは使えない。
export interface AppendChannelLease {
  readonly filePath: string;
  append(entries: readonly TranscriptEntry[]): Promise<void>;
  barrier(): Promise<void>;
  flush(): Promise<void>;
  readTail(maxBytes?: number): Promise<Buffer>;
  readAll(): Promise<Buffer>;
  release(): Promise<void>;
}
