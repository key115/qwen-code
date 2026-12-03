/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * fork 会话的初始 transcript_mirror 快照：把 fork 继承的历史 entries 按 512 KiB 分片
 * 补发一次，宿主才能看到继承的前段历史；只订阅后续 commit 会漏掉这段。
 *
 * 日本語
 * fork（分岐）したセッションの初期 transcript_mirror スナップショット: fork が引き継いだ履歴の
 * エントリを 512 KiB ごとに分割して一度だけ送り直す。こうしないとホストは引き継いだ前半の履歴を
 * 見られない。以降の commit を購読するだけでは、この部分が漏れてしまう。
 */
// 【補足】このファイルの役割: エントリ配列を NDJSON にした時のバイト数で分割するユーティリティ。
// 呼び出し元は thread-session/threadSession.ts（fork 時の transcript_mirror 送信処理）。
// 1 フレームが大きくなりすぎてホストとの通信路を詰まらせないよう、上限バイト数で区切る。

import { ndjsonSafeStringify } from '@qwen-code/core';

export const FORK_TRANSCRIPT_MIRROR_CHUNK_BYTES = 512 * 1024;

// 【補足】ジェネリクス `<T>` で任意のエントリ型を扱う（Java のジェネリックメソッドと同様）。
// 1 件だけで maxBytes を超えるエントリも、空のチャンクを作らずに単独のチャンクとして送る。
// Buffer.byteLength で UTF-8 のバイト数を数えるのは、文字数ではなく実際の送信サイズで区切るため。
export function chunkForkTranscriptEntries<T>(
  entries: readonly T[],
  maxBytes = FORK_TRANSCRIPT_MIRROR_CHUNK_BYTES,
): T[][] {
  const chunks: T[][] = [];
  let batch: T[] = [];
  let batchBytes = 0;

  for (const entry of entries) {
    const bytes = Buffer.byteLength(ndjsonSafeStringify(entry), 'utf8');
    if (batch.length > 0 && batchBytes + bytes > maxBytes) {
      chunks.push(batch);
      batch = [];
      batchBytes = 0;
    }
    batch.push(entry);
    batchBytes += bytes;
  }
  if (batch.length > 0) chunks.push(batch);
  return chunks;
}
