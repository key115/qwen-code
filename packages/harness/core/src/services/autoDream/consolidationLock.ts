/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Dream consolidation lock and transcript scan helpers.
 *
 * The lock file's mtime is the last successful consolidation timestamp. The
 * file body is the holder PID while a consolidation is in flight.
 *
 * 日本語
 * Dream（記憶整理）用のロックファイルと、セッション記録ディレクトリの走査ヘルパー。
 *
 * ロックファイルの mtime（最終更新時刻）が「最後に整理が成功した時刻」を表す。
 * 整理の実行中は、ファイル本文に実行中プロセスの PID が書かれている。
 */

// 【補足】このファイルの役割: 1 つのファイル（<記憶ディレクトリ>/.consolidate-lock）で
// 「排他ロック」と「前回実行時刻の記録」を兼ねる仕組みを提供する。
// ファイルの状態と意味:
// - 存在しない                    → 一度も整理していない（前回時刻 = 0 扱い）
// - 本文が空                      → 前回の整理が完了済み。mtime = 完了時刻
// - 本文が PID（生存中のプロセス） → 別プロセスが整理中（重複実行を避ける）
// - 本文が PID（終了済みプロセス） → 中断された整理の残骸。回収して再実行可能にする
// 複数の CLI プロセスが同じ記憶ディレクトリを共有しうるため、OS のファイルで排他する。
// 呼び出し元: ./autoDreamService.ts の tryRunDream() / runDreamForRoot() 周辺。

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { runLogger } from '../../utils/runLogger.js';

const LOCK_FILE = '.consolidate-lock';
// 【補足】PID が書かれたロックでも、取得から 1 時間を超えていれば「古い（stale）」とみなして奪い取れる。
// PID は OS により再利用されるため、無関係なプロセスが同じ PID で生きていて永久にロックされるのを防ぐ。
const HOLDER_STALE_MS = 60 * 60 * 1000;

function lockPath(memoryDir: string): string {
  return path.join(memoryDir, LOCK_FILE);
}

// 【補足】シグナル 0 を送る kill は「実際には何も送らず、プロセスの存在確認だけ行う」Unix の慣用句。
// プロセスが無い（ESRCH）または権限が無い（EPERM）と例外になり、ここでは false を返す。
// 【注意】EPERM（別ユーザーのプロセスとして存在）も false 扱いになる。
function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// 【補足】ロックファイル本文を PID として解釈する。空文字や数値でない内容は undefined
// （= 実行中の保持者はいない、つまり「完了済み」の印）として扱う。
function parseHolderPid(raw: string): number | undefined {
  const pid = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(pid) && pid > 0 ? pid : undefined;
}

/**
 * Returns the timestamp the scheduler should apply to its time gate.
 *
 * An empty body is the completed-consolidation watermark. A live PID body is
 * an in-flight lease whose mtime suppresses a duplicate worker. Once that PID
 * exits, its acquisition mtime must not pass as a successful consolidation.
 * Reclaim it before the time gate; otherwise one interrupted Dream suppresses
 * the next attempt for the full consolidation interval.
 *
 * 日本語
 * スケジューラーが時間ゲート（前回から minHours 経過したか）の判定に使う時刻を返す。
 *
 * 本文が空なら「整理完了」の目印（watermark）であり、その mtime を返す。本文が生存中の PID なら
 * 実行中のリース（lease）であり、その mtime によって重複ワーカーの起動を抑止する。
 * しかしその PID が終了済みなら、ロック取得時の mtime を「整理成功時刻」と誤認してはならない。
 * 時間ゲートの判定前に回収（削除）しておかないと、一度 Dream が中断されただけで、
 * 次の試行が丸々 1 回分の整理間隔（例: 24 時間）抑止されてしまう。
 *
 * 【補足】戻り値はエポックミリ秒。ファイルが無い・読めない場合は 0（= ずっと昔 = 時間ゲート通過）。
 * stat と readFile を Promise.all で並行実行している（Java の CompletableFuture.allOf に近い）。
 */
export async function readLastConsolidatedAt(
  memoryDir: string,
): Promise<number> {
  const filePath = lockPath(memoryDir);
  try {
    const [stat, raw] = await Promise.all([
      fs.stat(filePath),
      fs.readFile(filePath, 'utf8'),
    ]);
    const holderPid = parseHolderPid(raw);
    if (holderPid === undefined || isProcessRunning(holderPid)) {
      return stat.mtimeMs;
    }

    await fs.unlink(filePath);
    runLogger.debug(
      `[AutoDream] reclaimed lock from exited PID ${holderPid} before time gate`,
    );
    return 0;
  } catch (error) {
    // 【補足】ENOENT（ファイルが存在しない）は「未実行」という正常系なのでログを出さない。
    // それ以外の失敗（権限エラーなど）だけデバッグログに残し、どちらも 0 を返す。
    // TS の catch の error は unknown 型なので、`'code' in error` で型を絞り込んでから参照している。
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code !== 'ENOENT'
    ) {
      runLogger.debug(
        '[AutoDream] failed to read or reclaim consolidation lock:',
        error instanceof Error ? error.message : String(error),
      );
    }
    return 0;
  }
}

/**
 * Writes the current PID and returns the previous mtime for rollback. Returns
 * null when another live process appears to hold the lock.
 *
 * 日本語
 * 現在のプロセスの PID をロックファイルに書き込み、ロールバック用に取得前の mtime を返す。
 * 生存中の別プロセスがロックを保持しているように見える場合は null を返す。
 *
 * 【補足】手順:
 * 1. 既存ロックの mtime と本文（PID）を読む（無ければ取得可能とみなす）
 * 2. 「1 時間以内に取得」かつ「PID のプロセスが生存」なら他者が実行中 → null
 * 3. 自分の PID を書き込む
 * 4. 読み直して自分の PID になっているか確認する（ほぼ同時に別プロセスが書いた競合の検出。
 *    完全な排他ではなくベストエフォート）
 * 5. 取得前の mtime（無ければ 0）を返す。失敗時に rollbackConsolidationLock() でこの値に戻す。
 */
export async function tryAcquireConsolidationLock(
  memoryDir: string,
): Promise<number | null> {
  const filePath = lockPath(memoryDir);

  let previousMtime: number | undefined;
  let holderPid: number | undefined;
  try {
    const [stat, raw] = await Promise.all([
      fs.stat(filePath),
      fs.readFile(filePath, 'utf8'),
    ]);
    previousMtime = stat.mtimeMs;
    holderPid = parseHolderPid(raw);
  } catch {
    // No prior lock, or unreadable body. Treat as reclaimable.
    // 既存ロックが無い、または本文が読めない。回収（取得）可能なものとして扱う。
  }

  if (
    previousMtime !== undefined &&
    Date.now() - previousMtime < HOLDER_STALE_MS &&
    holderPid !== undefined &&
    isProcessRunning(holderPid)
  ) {
    runLogger.debug(
      `[AutoDream] lock held by live PID ${holderPid} (${Math.round(
        (Date.now() - previousMtime) / 1000,
      )}s old)`,
    );
    return null;
  }

  await fs.mkdir(memoryDir, { recursive: true });
  await fs.writeFile(filePath, String(process.pid), 'utf8');

  try {
    const verify = await fs.readFile(filePath, 'utf8');
    if (parseHolderPid(verify) !== process.pid) {
      return null;
    }
  } catch {
    return null;
  }

  return previousMtime ?? 0;
}

/**
 * Restores the pre-acquire mtime if the dream fork fails.
 *
 * 日本語
 * Dream のフォーク実行が失敗したとき、ロック取得前の mtime に戻す。
 *
 * 【補足】失敗した試行を「成功した整理」として記録しないための処理。
 * - priorMtime が 0（取得前はファイルが無かった）→ ファイルを削除して元の状態に戻す
 * - それ以外 → 本文を空（完了済みの目印）にし、utimes で mtime を前回成功時刻に巻き戻す
 *   （utimes は秒単位で指定するため 1000 で割っている）
 * 巻き戻しに失敗してもデバッグログだけ残し、例外は投げない。
 */
export async function rollbackConsolidationLock(
  memoryDir: string,
  priorMtime: number,
): Promise<void> {
  const filePath = lockPath(memoryDir);
  try {
    if (priorMtime === 0) {
      await fs.unlink(filePath);
      return;
    }

    await fs.writeFile(filePath, '', 'utf8');
    const timeSeconds = priorMtime / 1000;
    await fs.utimes(filePath, timeSeconds, timeSeconds);
  } catch (error) {
    runLogger.debug(
      '[AutoDream] rollback failed:',
      error instanceof Error ? error.message : String(error),
    );
  }
}

/**
 * Marks a completed consolidation by clearing the in-flight holder PID. The
 * lock file mtime remains the scheduling timestamp for the next dream run.
 *
 * 日本語
 * 実行中を示す PID を消して、整理の完了を記録する。ロックファイルの mtime は
 * 次回 Dream 実行のスケジュール判定に使う時刻としてそのまま残る。
 * 【補足】空文字を書き込むことで mtime が「今」に更新され、それが次回の時間ゲートの起点になる。
 */
export async function markConsolidationComplete(
  memoryDir: string,
): Promise<void> {
  await fs.writeFile(lockPath(memoryDir), '', 'utf8');
}

// 【補足】セッション記録として数えてよいファイル名かを判定する。
// - 拡張子 .jsonl のみ
// - セッション ID 部分は英数字始まりで英数字・`.`・`_`・`-` のみ、かつ `..` を含まない
//   （パストラバーサル対策。ID はプロンプトにも埋め込まれるため不正な文字列を混ぜない）
// - `agent-` で始まるもの（サブエージェントの記録）は除外し、ユーザーのセッションだけを数える
function isSafeTranscriptFileName(fileName: string): boolean {
  if (!fileName.endsWith('.jsonl')) return false;
  const sessionId = path.basename(fileName, '.jsonl');
  return (
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sessionId) &&
    !sessionId.includes('..') &&
    !sessionId.startsWith('agent-')
  );
}

/**
 * Lists session IDs whose transcript file was touched after `sinceMs`.
 *
 * 日本語
 * `sinceMs` より後に記録ファイルが更新されたセッションの ID 一覧を返す。
 * 【補足】「前回の整理以降に何セッション溜まったか」（minSessions 判定）に使われる。
 * ディレクトリが無い（ENOENT）なら空配列。それ以外の読み取りエラーは呼び出し元へ投げる。
 * 最後の filter の `(id): id is string => ...` は型ガード（type predicate）で、
 * 戻り値の型を (string | undefined)[] から string[] に絞り込むための TS の書き方。
 */
export async function listSessionsTouchedSince(
  transcriptDir: string,
  sinceMs: number,
): Promise<string[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(transcriptDir);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return [];
    }
    throw error;
  }

  const touched = await Promise.all(
    entries.filter(isSafeTranscriptFileName).map(async (fileName) => {
      const filePath = path.join(transcriptDir, fileName);
      try {
        const stat = await fs.stat(filePath);
        if (!stat.isFile() || stat.mtimeMs <= sinceMs) return undefined;
        return path.basename(fileName, '.jsonl');
      } catch {
        return undefined;
      }
    }),
  );

  return touched.filter((id): id is string => id !== undefined);
}
