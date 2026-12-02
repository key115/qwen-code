/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 追記型（append-only）のローカル JSONL ジャーナルを「現在状態のスナップショット
// 1 行」に圧縮（compaction）するための共通ユーティリティ。スナップショットの符号化/検証（SHA-256 ダイジェスト）、
// ディレクトリの fsync、一時ファイル + rename による原子的な置き換えを提供する。
// 主な利用箇所: managed-session-inbox.ts、managed-activation-store.ts（ジャーナルが一定サイズを超えたら圧縮）。
import { createHash } from 'node:crypto';
import { open, rename, rm } from 'node:fs/promises';
import path from 'node:path';

// 【補足】圧縮判定の下限閾値（64 KiB）。managed-activation-store.ts / managed-session-inbox.ts の compactIfNeeded() で、
// スナップショット以降の追記量が Math.max(この値, 前回スナップショットのサイズ) 以上なら圧縮する。
export const MANAGED_JOURNAL_COMPACT_BYTES = 64 * 1024;

// 【補足】状態を `{ v: 2, type, state, digest }` の 1 行 JSON（末尾改行付き）にする。
// digest は state の JSON の SHA-256 で、読み込み時の破損検出に使う。
export function encodeManagedJournalSnapshot(
  type: string,
  state: Record<string, unknown>,
): Buffer {
  const digest = createHash('sha256')
    .update(JSON.stringify(state))
    .digest('hex');
  return Buffer.from(`${JSON.stringify({ v: 2, type, state, digest })}\n`);
}

// 【補足】スナップショット行を検証し state を返す。バージョン違い・state がオブジェクトでない・
// ダイジェスト不一致のいずれでも例外を投げる。
export function parseManagedJournalSnapshot(
  record: Record<string, unknown>,
): Record<string, unknown> {
  const state = record['state'];
  if (
    record['v'] !== 2 ||
    state === null ||
    typeof state !== 'object' ||
    Array.isArray(state) ||
    record['digest'] !==
      createHash('sha256').update(JSON.stringify(state)).digest('hex')
  ) {
    throw new Error('Journal snapshot version, state, or digest is invalid.');
  }
  return state as Record<string, unknown>;
}

// 【補足】ファイルのあるディレクトリを fsync し、作成・rename 自体をディスクに永続化する
// （POSIX ではファイルの fsync だけではディレクトリエントリの更新が保証されない）。
// Windows（win32）では何もしない【推測: Windows ではディレクトリを open して fsync できないため】。
export async function syncManagedJournalDirectory(
  filePath: string,
): Promise<void> {
  if (process.platform === 'win32') return;
  const directory = await open(path.dirname(filePath), 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

/** The caller must stop writing if any step fails, including after rename. （いずれかの手順が失敗したら、rename 後の失敗であっても、呼び出し側は書き込みを停止しなければならない。） */
// 【補足】原子的置き換えの手順:
// 1. 残っている `.snapshot.pending` を削除
// 2. 'wx'（排他作成、既存なら失敗）・権限 0600 で一時ファイルを作り、書き込んで fsync
// 3. rename で本ファイルに置き換え（同一ファイルシステム上なら原子的）、ディレクトリを fsync
// 4. finally で一時ファイルを必ず削除（rename 成功後は既に存在しないので force で無視）
export async function replaceManagedJournalWithSnapshot(
  filePath: string,
  bytes: Buffer,
): Promise<void> {
  const pending = `${filePath}.snapshot.pending`;
  await rm(pending, { force: true });
  try {
    const handle = await open(pending, 'wx', 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(pending, filePath);
    await syncManagedJournalDirectory(filePath);
  } finally {
    await rm(pending, { force: true });
  }
}
