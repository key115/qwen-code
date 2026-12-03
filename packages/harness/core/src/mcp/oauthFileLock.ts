/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { Storage } from '../config/storage.js';
import {
  acquireFileLock,
  OUTLAST_STALE_LOCK_MS,
  type FileLock,
} from '../utils/fileLock.js';
import { runLogger } from '../utils/runLogger.js';
import { isNodeError } from '../utils/errors.js';
import { raceWithAbortSignal } from '../utils/abort-race.js';

// 【補足】このファイルの役割: MCP の OAuth 認証情報（トークン）を複数プロセスで同時に更新しないための
// ファイルロック（プロセス間排他制御）。utils/fileLock.ts（proper-lockfile ベース）の上に構築されている。
// 呼び出し元は oauth-token-storage.ts（トークンの読み書き）と connector/oauth/provider.ts（トークン更新）。
// ロックが無いと、例えば CLI とデーモンが同時にリフレッシュトークンを使って更新し、片方のトークンが
// 無効化される（リフレッシュトークンのローテーション）といった競合が起きうる。

// Refresh locks are per identity; write locks coordinate same-name legacy entries.
// （refresh ロックは認証 ID 単位。write ロックは同名の旧形式エントリへの書き込みを調停する）
export type McpOAuthLockPurpose = 'refresh' | 'write';

// Wait for a peer's network refresh without blocking for the full stale window.
// （他プロセスのネットワーク越しのトークン更新を待つが、ロックが stale とみなされる期間いっぱいまでは待たない）
const REFRESH_LOCK_WAIT_MS = 8_000;

/** Takes the lock, or rejects when it cannot. （ロックを取得する。取得できなければ reject する） */
export function lockMcpOAuthCredential(
  purpose: McpOAuthLockPurpose,
  name: string,
  signal?: AbortSignal,
): Promise<FileLock> {
  // 【補足】処理の流れ:
  // 1. すでに中断済みなら即座に例外を投げる
  // 2. ロック取得を開始（write は死んだ保持者のロックが stale になるまで待てる長さ、refresh は 8 秒）
  // 3. 取得できた時点で中断されていたら、ロックをすぐ解放してから例外を投げる（ロックのリーク防止）
  // 4. raceWithAbortSignal で「ロック取得」と「中断」の早い方で決着させる
  signal?.throwIfAborted();
  const pending = acquireFileLock(
    lockPath(purpose, name),
    purpose === 'write' ? OUTLAST_STALE_LOCK_MS : REFRESH_LOCK_WAIT_MS,
  ).then(async (lock) => {
    if (signal?.aborted) {
      await lock.release();
      signal.throwIfAborted();
    }
    return lock;
  });
  return raceWithAbortSignal(pending, signal);
}

/** Upper-lock checks are best-effort; physical-file guards protect commit points. （この上位ロックの確認はベストエフォート。確定（commit）時点は物理ファイル側のロックで守る） */
export async function withMcpOAuthCredentialLock<T>(
  purpose: McpOAuthLockPurpose,
  name: string,
  action: (assertHeld: () => void) => Promise<T>,
): Promise<T> {
  // 【補足】ロックを取ってから action を実行し、成否にかかわらず finally で必ず解放する
  // （Java の try-finally と同じ）。他プロセスがロック中（ELOCKED）なら分かりやすいメッセージに変換する。
  // action には assertHeld が渡され、書き込み確定前に「ロックが他プロセスに奪われていないか」を確認できる。
  let lock: FileLock;
  try {
    lock = await lockMcpOAuthCredential(purpose, name);
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'ELOCKED') throw error;
    throw new Error(
      `MCP OAuth credentials of "${name}" are being changed by another process; try again`,
      { cause: error },
    );
  }
  try {
    return await action(lock.assertHeld);
  } finally {
    await lock.release().catch((error) => {
      runLogger.warn(
        `[mcp-oauth] ${purpose} lock for "${name}" could not be released`,
        error,
      );
    });
  }
}

function lockPath(purpose: McpOAuthLockPurpose, name: string): string {
  const digest = createHash('sha256').update(name).digest('hex').slice(0, 16);
  // A directory of their own: nothing else there can be mistaken for a lock.
  // （専用ディレクトリに置く。そこには他のファイルがないので、ロック以外のものと取り違えない）
  // 【補足】ファイル名には名前そのものではなく SHA-256 の先頭 16 桁を使う（記号やパス区切りを含む名前でも安全）。
  return path.join(
    Storage.getGlobalConfigDir(),
    'mcp-oauth-locks',
    `${purpose}-${digest}`,
  );
}
