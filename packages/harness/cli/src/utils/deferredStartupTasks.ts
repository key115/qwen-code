/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  runLogger,
  Storage,
  cleanupOldSessionEnvDirs,
  isNodeError,
  type Config,
} from '@qwen-code/core';
import type { Settings } from '../config/settings.js';

// 【補足】このファイルの役割: CLI 起動時に行う「古いファイルの後片付け」（診断ログ、バックグラウンド
// タスクのログ、Web 取得キャッシュ、期限切れセッション、ツール出力ファイルなど）を、起動直後ではなく
// 数秒遅らせて実行する。起動を遅くしないためと、短時間で終わるコマンドでは不要な処理を避けるため。
// 主な呼び出し元: startup/startupCoordinator.ts（start/cancel）。
// 仕組みの要点:
//  - 同じ Settings に対しては 1 プロセス内で 1 回だけ実行（WeakMap/WeakSet で状態管理）。
//  - ディレクトリごとに .last-cleanup（センチネル）ファイルの更新時刻を見て、24 時間に 1 回だけ実行。
//  - 複数の qwen プロセスが同時起動しても重複しないよう、.cleanup.lock ファイルで排他（プロセス間ロック）。

// 【補足】delayMs: 実行までの遅延、ref: false ならタイマーがプロセス終了を妨げない（unref）、
// includeProjectCleanup: プロジェクト単位の後片付けも行うか（既定は行う）。

export interface DeferredStartupCleanupOptions {
  delayMs?: number;
  ref?: boolean;
  includeProjectCleanup?: boolean;
}

export const DEFAULT_DEFERRED_CLEANUP_DELAY_MS = 5000;
export const STARTUP_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const STARTUP_CLEANUP_LOCK_STALE_MS = 60 * 60 * 1000;
const STARTUP_CLEANUP_SENTINEL = '.last-cleanup';
const STARTUP_CLEANUP_LOCK = '.cleanup.lock';

// 【補足】Settings オブジェクトをキーにした状態管理。WeakMap/WeakSet はキーが他から参照されなくなると
// 自動的にエントリも GC される（Java の WeakHashMap に近い）ので、メモリリークの心配が無い。
// - cleanupPromises: 実行中の後片付け（同時に 2 回走らせず、同じ Promise を返すため）
// - cleanupTimers: 遅延実行待ちのタイマー（キャンセル用）
// - completedCleanupSettings: 実行済み
const cleanupPromises = new WeakMap<Settings, Promise<void>>();
const cleanupTimers = new WeakMap<Settings, ReturnType<typeof setTimeout>>();
const completedCleanupSettings = new WeakSet<Settings>();

function isNotFound(error: unknown): boolean {
  return isNodeError(error) && error.code === 'ENOENT';
}

function isAlreadyExists(error: unknown): boolean {
  return isNodeError(error) && error.code === 'EEXIST';
}

// 【補足】遅延付きで後片付けを予約する。既に予約済み・実行中・完了済みなら何もしない。
// `void promise` は「戻り値の Promise を待たない（意図的に投げっぱなし）」ことを明示する書き方。
export function startDeferredStartupCleanup(
  settings: Settings,
  config: Config | undefined,
  options: DeferredStartupCleanupOptions = {},
): void {
  if (
    completedCleanupSettings.has(settings) ||
    cleanupPromises.has(settings) ||
    cleanupTimers.has(settings)
  ) {
    return;
  }

  const delayMs = options.delayMs ?? DEFAULT_DEFERRED_CLEANUP_DELAY_MS;
  if (delayMs <= 0) {
    void runStartupCleanupNow(settings, config, options);
    return;
  }

  const timer = setTimeout(() => {
    cleanupTimers.delete(settings);
    void runStartupCleanupNow(settings, config, options);
  }, delayMs);
  cleanupTimers.set(settings, timer);
  if (options.ref === false) {
    timer.unref?.();
  }
}

// 【補足】まだ発火していない予約をキャンセルする（すぐ終了するコマンドなどで使われる）。
export function cancelDeferredStartupCleanup(settings: Settings): void {
  const timer = cleanupTimers.get(settings);
  if (!timer) {
    return;
  }
  clearTimeout(timer);
  cleanupTimers.delete(settings);
}

// 【補足】後片付けを即時実行する。実行中なら同じ Promise を返して二重実行を防ぎ、
// 終了時（成功・失敗問わず finally）に「完了済み」として記録する。
export function runStartupCleanupNow(
  settings: Settings,
  config: Config | undefined,
  options: Pick<DeferredStartupCleanupOptions, 'includeProjectCleanup'> = {},
): Promise<void> {
  if (completedCleanupSettings.has(settings)) {
    return Promise.resolve();
  }

  const existing = cleanupPromises.get(settings);
  if (existing) {
    return existing;
  }

  const promise = runStartupCleanup(settings, config, options).finally(() => {
    cleanupPromises.delete(settings);
    completedCleanupSettings.add(settings);
  });
  cleanupPromises.set(settings, promise);
  return promise;
}

// 【補足】センチネルファイルの更新時刻から 24 時間以上経っていれば実行時期とみなす。
// ファイルが無い（初回）なら実行、読めない等の想定外エラーなら安全側に倒してスキップする。
async function isStartupCleanupDue(
  sentinelPath: string,
  now: number,
): Promise<boolean> {
  try {
    const stat = await fs.stat(sentinelPath);
    return now - stat.mtimeMs >= STARTUP_CLEANUP_INTERVAL_MS;
  } catch (error) {
    if (isNotFound(error)) {
      return true;
    }
    runLogger.debug(
      `Deferred cleanup skipped because the last-cleanup marker could not be inspected: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}

// 【補足】プロセス間ロックの取得を試みる。取得できればロックファイルのパス、できなければ undefined。
//  1. 'wx' フラグ（存在すれば失敗する排他的作成）でロックファイルを作り、PID を書き込む。
//     OS がファイル作成をアトミックに行うので、同時に作れるのは 1 プロセスだけになる。
//  2. 既に存在する場合、1 時間以上前のロックはクラッシュしたプロセスの残骸とみなして削除し、再取得を試みる。
//  3. 新しいロックなら他プロセスが実行中なので諦める（待たない）。
async function tryAcquireCleanupLock(
  cleanupDir: string,
  now: number,
): Promise<string | undefined> {
  const lockPath = path.join(cleanupDir, STARTUP_CLEANUP_LOCK);
  await fs.mkdir(cleanupDir, { recursive: true });

  const createLock = async (): Promise<boolean> => {
    try {
      const handle = await fs.open(lockPath, 'wx');
      try {
        await handle.writeFile(`${process.pid}\n`, 'utf8');
      } finally {
        await handle.close();
      }
      return true;
    } catch (error) {
      if (isAlreadyExists(error)) {
        return false;
      }
      throw error;
    }
  };

  if (await createLock()) {
    return lockPath;
  }

  try {
    const stat = await fs.stat(lockPath);
    if (now - stat.mtimeMs < STARTUP_CLEANUP_LOCK_STALE_MS) {
      return undefined;
    }
    await fs.unlink(lockPath);
  } catch (error) {
    if (!isNotFound(error)) {
      return undefined;
    }
  }

  return (await createLock()) ? lockPath : undefined;
}

// 【補足】1 つのディレクトリ単位（global か project）の後片付け手順:
//  1. 実行時期でなければ終了 → 2. ロック取得できなければ終了 → 3. ロック取得後に再確認（下の英語コメント）
//  4. operation() を実行し、全処理で失敗 0 件の場合だけセンチネルを更新（失敗時は次回起動で再試行させる）
//  5. 例外はログに出すだけで握りつぶす（後片付けの失敗で CLI 本体を止めないため）。最後に必ずロックを解放。
async function runCleanupGroup(
  label: 'global' | 'project',
  cleanupDir: string,
  operation: () => Promise<ReadonlyArray<{ failed: number }>>,
): Promise<void> {
  const sentinelPath = path.join(cleanupDir, STARTUP_CLEANUP_SENTINEL);
  const now = Date.now();
  let lockPath: string | undefined;

  try {
    if (!(await isStartupCleanupDue(sentinelPath, now))) {
      return;
    }

    lockPath = await tryAcquireCleanupLock(cleanupDir, now);
    if (!lockPath) {
      return;
    }

    // Another process may have completed cleanup while this process was
    // waiting to acquire the lock.
    // このプロセスがロックの取得を待つ間に、別のプロセスが後片付けを
    // 済ませている場合がある。
    if (!(await isStartupCleanupDue(sentinelPath, now))) {
      return;
    }

    const results = await operation();
    if (!results.every((result) => result.failed === 0)) {
      return;
    }
    await fs.writeFile(sentinelPath, `${new Date().toISOString()}\n`, 'utf8');
  } catch (e) {
    runLogger.error(`Deferred ${label} cleanup failed:`, e);
  } finally {
    if (lockPath) {
      await fs.unlink(lockPath).catch((error: unknown) => {
        if (!isNotFound(error)) {
          runLogger.debug(
            `Failed to release deferred cleanup lock: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      });
    }
  }
}

// 【補足】実際の後片付け処理の一覧。各モジュールは `await import()`（動的 import）で必要になった時点で
// 読み込む。起動時に読み込むモジュールを減らし、起動時間を短くするため。
// global（~/.qwen 配下）とプロジェクト単位（プロジェクトの一時ディレクトリ）のグループを並列に実行する。
async function runStartupCleanup(
  settings: Settings,
  config: Config | undefined,
  options: Pick<DeferredStartupCleanupOptions, 'includeProjectCleanup'>,
): Promise<void> {
  const cleanupGroups = [
    runCleanupGroup('global', Storage.getGlobalConfigDir(), async () => {
      const [
        { cleanupDiagnosticLogs },
        { cleanupBackgroundLogs },
        { cleanupWebFetchSources },
      ] = await Promise.all([
        import('./diagnosticLogCleanup.js'),
        import('./logCleanup.js'),
        import('./sessionCleanup.js'),
      ]);
      return Promise.all([
        cleanupWebFetchSources(),
        cleanupDiagnosticLogs(),
        cleanupBackgroundLogs(),
        { failed: cleanupOldSessionEnvDirs() ? 0 : 1 },
      ]);
    }),
  ];

  if (config && options.includeProjectCleanup !== false) {
    const projectTempDir = config.storage.getProjectTempDir();
    cleanupGroups.push(
      runCleanupGroup('project', projectTempDir, async () => {
        const { cleanupExpiredSessions, cleanupToolOutputFiles } = await import(
          './sessionCleanup.js'
        );
        return Promise.all([
          cleanupExpiredSessions(config, settings),
          cleanupToolOutputFiles(
            settings,
            config.getDebugMode(),
            projectTempDir,
          ),
        ]);
      }),
    );
  }

  await Promise.all(cleanupGroups);
}
