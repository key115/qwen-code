/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import { join } from 'node:path';

const cleanupFunctions: Array<{ fn: () => void | Promise<void> }> = [];
let exitCleanupPromise: Promise<void> | undefined;

export function registerCleanup(
  fn: (() => void) | (() => Promise<void>),
  options: { first?: boolean } = {},
): () => void {
  const entry = { fn };
  if (options.first) cleanupFunctions.unshift(entry);
  else cleanupFunctions.push(entry);
  return () => {
    const index = cleanupFunctions.indexOf(entry);
    if (index !== -1) cleanupFunctions.splice(index, 1);
  };
}

/**
 * Per-cleanup ceiling. Caps any single hung cleanup (slow disk on
 * `chatRecording.flush`, MCP disconnect on a dead socket, telemetry HTTP
 * stall) so it can't starve the rest of the cleanup chain.
 *
 * 日本語
 * 個々の後片付け処理の上限。遅いディスクでの `chatRecording.flush`、
 * 切れたソケットでの MCP 切断、テレメトリの HTTP 待ちなどで 1 件が止まった場合も、
 * その後の処理が実行されるようにする。
 */
const PER_CLEANUP_TIMEOUT_MS = 2_000;

/**
 * Wall-clock ceiling for the whole cleanup pass. Pre-async-jsonl, sync
 * fs writes were inherently bounded by their syscall return; with the
 * write queue moved off-thread, an unbounded `await flush()` could now
 * hang exit indefinitely. This ceiling guarantees the process always
 * exits within a bounded time, even if a cleanup never resolves.
 *
 * 日本語
 * 後片付け全体にかけられる実時間の上限。async-jsonl の導入前は同期書き込みで、
 * システムコールが戻るまでに処理が区切られていた。書き込みキューを別スレッドに移した結果、
 * 制限なしの `await flush()` は終了を無期限に止め得る。この上限により、後片付け処理が
 * 確定しない場合でも、プロセスが一定時間内に終了する。
 */
const OVERALL_CLEANUP_TIMEOUT_MS = 5_000;

/**
 * Awaits `promise`, but resolves to `undefined` if `ms` elapses first.
 * Rejection collapses to the same undefined resolution — caller treats
 * cleanup errors as best-effort. Timer is unrefed so it can't keep the
 * event loop alive on its own.
 *
 * 日本語
 * `promise` を待つが、先に `ms` が経過した場合は `undefined` で解決する。
 * 拒否された場合にも `undefined` で解決する。呼び出し元は後片付けの失敗を許容する。
 * タイマーだけでイベントループが稼働し続けないよう、unref しておく。
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}

export interface RunExitCleanupOptions {
  /** TEST ONLY — override per-cleanup-function timeout (default 2s). （テスト専用。個々の後片付け関数のタイムアウト（既定値は 2 秒）を上書きする。） */
  _testPerFnTimeoutMs?: number;
  /** TEST ONLY — override overall wall-clock timeout (default 5s). （テスト専用。処理全体の実時間のタイムアウト（既定値は 5 秒）を上書きする。） */
  _testOverallTimeoutMs?: number;
}

export function runExitCleanup(
  options: RunExitCleanupOptions = {},
): Promise<void> {
  if (exitCleanupPromise) return exitCleanupPromise;
  const cleanup = runExitCleanupPass(options).finally(() => {
    if (exitCleanupPromise === cleanup) exitCleanupPromise = undefined;
  });
  exitCleanupPromise = cleanup;
  return cleanup;
}

async function runExitCleanupPass(
  options: RunExitCleanupOptions,
): Promise<void> {
  const perFn = options._testPerFnTimeoutMs ?? PER_CLEANUP_TIMEOUT_MS;
  const overall = options._testOverallTimeoutMs ?? OVERALL_CLEANUP_TIMEOUT_MS;
  let draining = true;

  const drain = (async () => {
    while (draining && cleanupFunctions.length > 0) {
      // Remove the current entry before awaiting it so unregistering a
      // cleanup cannot shift the next pending entry past the drain.
      //
      // 日本語
      // 完了を待つ前に現在の項目を取り除く。後片付け関数の登録を解除したときに、
      // 次の保留項目の位置がずれて処理を飛ばさないようにする。
      const { fn } = cleanupFunctions.shift()!;
      try {
        await withTimeout(Promise.resolve().then(fn), perFn);
      } catch (_) {
        // Ignore errors during cleanup.
        //
        // 日本語
        // 後片付け中のエラーは無視する。
      }
    }
  })();

  // clearTimeout when drain wins; unref keeps the handle from blocking exit.
  //
  // 日本語
  // 後片付けが先に完了した場合は clearTimeout する。unref により、タイマーはプロセスの終了を妨げない。
  let wallClockTimer: NodeJS.Timeout | undefined;
  const wallClock = new Promise<void>((resolve) => {
    wallClockTimer = setTimeout(() => resolve(), overall);
    wallClockTimer.unref?.();
  });

  try {
    await Promise.race([drain, wallClock]);
  } finally {
    draining = false;
    if (wallClockTimer) clearTimeout(wallClockTimer);
    cleanupFunctions.length = 0; // Clear the array（配列を空にする。）
  }
}

/**
 * Test-only: clear the registered cleanup functions array. Module-private
 * state otherwise leaks across vitest cases — the previous test isolation
 * via `global['cleanupFunctions']` was a no-op (the array isn't on global)
 * and only happened to work because `runExitCleanup` itself clears at the
 * end. Naming follows the `_reset*ForTest` convention from
 * d6485964c (paths, jsonl-utils, ripGrep).
 *
 * 日本語
 * テスト専用。登録済みの後片付け関数の配列を空にする。モジュール内の状態は、
 * クリアしなければ Vitest の次のケースに持ち越される。以前の `global['cleanupFunctions']` による
 * 分離は効果がなかった（配列は global にない）。`runExitCleanup` 自体が最後に
 * 配列を空にするので、たまたま動作していた。名前は d6485964c（paths、jsonl-utils、ripGrep）の
 * `_reset*ForTest` に合わせる。
 */
export function _resetCleanupFunctionsForTest(): void {
  cleanupFunctions.length = 0;
  exitCleanupPromise = undefined;
}

export async function cleanupCheckpoints() {
  const { Storage } = await import('./deferred-core-runtime.js');
  const storage = new Storage(process.cwd());
  const tempDir = storage.getProjectTempDir();
  const checkpointsDir = join(tempDir, 'checkpoints');
  try {
    await fs.rm(checkpointsDir, { recursive: true, force: true });
  } catch {
    // Ignore errors if the directory doesn't exist or fails to delete.
    //
    // 日本語
    // ディレクトリが存在しないか、削除に失敗した場合のエラーは無視する。
  }
}
