/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ExecutionLifecycleService,
  ExitCodes,
  SessionEndReason,
  sessionLogger,
  redactSecrets,
  stopDetachedProcessGuard,
  drainDetachedProcessGuard,
  runLogger,
} from '@qwen-code/core';
import type { Config, ExitReason } from '@qwen-code/core';
import { isMainThread } from 'node:worker_threads';
import { onExit } from 'signal-exit';
import { exitOrKill as exitRuntime } from './exitOrKill.js';

function exitOrKill(code: number): never {
  return exitRuntime(
    code,
    () => sessionLogger.getProcessLogPath(),
    (text) => redactSecrets(text),
  );
}

/**
 * Force-exit after cleanup did not finish in time. Records `cleanup_timeout`
 * as the exit context (first-call-wins, so a real root cause set earlier
 * still survives) and exits via {@link exitOrKill}.
 */
// 後片付けが時間内に終わらなかった場合の強制終了。`cleanup_timeout` を
// 終了理由として記録し、exitOrKill で終了する。
// 先に記録された理由が優先されるため、既に判明した根本原因は維持される。
export function forceExit(code: number): never {
  sessionLogger.setExitContext({
    reason: 'cleanup_timeout',
    exit_code: code,
    message: 'force exiting process',
    source: 'cleanup.forceExit',
  });
  exitOrKill(code);
}

const cleanupFunctions: Array<(() => void) | (() => Promise<void>)> = [];
type SessionEndCleanupFunction = (
  reason: SessionEndReason,
) => Promise<void>;

const sessionEndCleanupFunctions: SessionEndCleanupFunction[] = [];
const syncCleanupFunctions: Array<() => void> = [];
const exitCancellations = new Set<() => void | Promise<void>>();

/** Cancel in-flight session work before waiting for shutdown hooks/resources. */
// 終了時のフックやリソースを待つ前に、進行中のセッション処理を取り消す。
export function registerExitCancellation(cancel: () => void | Promise<void>): () => void {
  exitCancellations.add(cancel);
  return () => { exitCancellations.delete(cancel); };
}
let cancelAppInitialization: (() => void) | undefined;
let disposeApp: (() => Promise<void>) | undefined;

/** 应用准备的取消和共享资源的最终释放，不能混进并行的 SessionEnd 清理。 */
export function registerApplicationLifecycle(input: {
  cancelInitialization(): void;
  dispose(): Promise<void>;
}): void {
  cancelAppInitialization = input.cancelInitialization;
  disposeApp = input.dispose;
}
// Single-process multi-session keeps one Config per live session; every
// registered config gets its own disposal pass at process exit.
// Keyed by object identity because a session's Config instance is unique.
// 単一プロセスに複数のセッションがある場合は、稼働中のセッションごとに Config がある。
// プロセスの終了時に、登録済みの各 Config を個別に破棄する。
// Config インスタンスはセッションごとに異なるため、オブジェクトの同一性をキーにする。
const exitConfigs = new Set<Config>();
let isShuttingDown = false;
let exitCleanupPromise: Promise<void> | null = null;
let gracefulExitPromise: Promise<never> | null = null;
let sessionDrainTimedOut = false;
let sessionDrainCompletedAt: number | undefined;
const sessionDrainListeners = new Set<() => void>();

export function registerCleanup(fn: (() => void) | (() => Promise<void>)) {
  cleanupFunctions.push(fn);
  return () => {
    const index = cleanupFunctions.indexOf(fn);
    if (index !== -1) cleanupFunctions.splice(index, 1);
  };
}

/**
 * Register work that belongs to the SessionEnd shutdown phase.
 *
 * SessionEnd is kept separate from general cleanup so a slow watcher or
 * service cannot prevent the hook from receiving its own timeout
 * budget. Registrations are still single-shot because the entire exit cleanup
 * pipeline is shared by all shutdown callers.
 */
// SessionEnd の終了段階で実行する処理を登録する。
// 遅い監視処理やサービスのためにフックの制限時間を使えなくなること
// がないよう、SessionEnd は通常の後片付けから分ける。
// 終了を要求するすべての呼び出しが同じ処理を共有する
// ため、各登録を実行するのは一度だけ。
export function registerSessionEndCleanup(fn: SessionEndCleanupFunction) {
  sessionEndCleanupFunctions.push(fn);
}

export function registerSyncCleanup(fn: () => void) {
  syncCleanupFunctions.push(fn);
}

/**
 * Resets the internal cleanup state for testing purposes.
 * This allows tests to run in isolation without vi.resetModules().
 */
// テスト用に後片付けの内部状態をリセットする。
// これにより vi.resetModules() を使わず各テストを独立して実行できる。
export function resetCleanupForTesting() {
  cleanupFunctions.length = 0;
  sessionEndCleanupFunctions.length = 0;
  syncCleanupFunctions.length = 0;
  exitCancellations.clear();
  cancelAppInitialization = undefined;
  disposeApp = undefined;
  exitConfigs.clear();
  isShuttingDown = false;
  exitCleanupPromise = null;
  gracefulExitPromise = null;
  sessionDrainTimedOut = false;
  sessionDrainCompletedAt = undefined;
  sessionDrainListeners.clear();
}

export function runSyncCleanup() {
  for (const fn of syncCleanupFunctions) {
    try {
      fn();
    } catch {
      // Ignore errors during cleanup.
      // 後片付け中のエラーは無視する。
    }
  }
  syncCleanupFunctions.length = 0;
}

/**
 * Register a session's config instance for disposal at process exit.
 * Each session in a single-process multi-session runtime registers its own
 * config; registering the same instance again is a no-op.
 */
// プロセス終了時に破棄するセッションの Config インスタンスを登録する。
// 単一プロセス・複数セッションのランタイムではセッションがそれぞれの Config を
// 登録する。同じインスタンスを再登録しても何もしない。
export function registerExitConfig(config: Config) {
  exitConfigs.add(config);
}

/**
 * Drop a session's config from the exit pipeline when the session ends
 * before the process does. The caller owns the final dispose of the
 * config; this only stops process-exit cleanup from touching a dead session.
 */
// プロセスより先にセッションが終了したら、その Config を
// プロセス終了処理の対象から外す。最後の破棄は呼び出し側が行う。
// ここでは終了済みのセッションを終了処理が操作するのを防ぐ。
export function unregisterExitConfig(config: Config) {
  exitConfigs.delete(config);
}

export type CliExitReason =
  | 'user_quit'
  | 'signal_int'
  | 'signal_term'
  | 'error'
  | 'natural_end'
  | 'idle_timeout';

export interface RunExitCleanupOptions {
  exitCode?: number;
  exitReason?: CliExitReason;
  sessionEndReason?: SessionEndReason;
}

export interface RunExitCleanupWithTimeoutOptions
  extends RunExitCleanupOptions {
  timeoutMs?: number;
}

/**
 * Base allowance for non-hook exit cleanup such as watcher close and IDE
 * disconnect. A configured SessionEnd budget is added to this
 * allowance so the outer shutdown guard cannot preempt the hook's own timeout.
 */
// 監視処理の終了や IDE 切断など、フック以外の終了処理に
// 与える基本の待ち時間。外側のタイムアウトがフック自身を
// 打ち切らないよう、SessionEnd の設定時間を加える。
export const DEFAULT_EXIT_CLEANUP_TIMEOUT_MS = 5000;
const EXECUTION_TERMINATION_TIMEOUT_MS = 2000;
export const SESSION_DRAIN_TIMEOUT_MS = 10_000;

/**
 * Shared single-flight cleanup pipeline, with no outer deadline of its own.
 * Prefer {@link runExitCleanupWithTimeout} or {@link gracefulExit} — a
 * best-effort shutdown step must not hold an exit path open indefinitely.
 */
// 同時に複数の呼び出しから共有する後片付け処理。この処理自体には外側の期限がない。
// 終了時の補助的な処理がいつまでも終了を妨げないよう、
// runExitCleanupWithTimeout または gracefulExit を優先して使う。
export function runExitCleanup(
  options: RunExitCleanupOptions = {},
): Promise<void> {
  if (exitCleanupPromise) {
    return exitCleanupPromise;
  }

  // The first caller owns the cleanup pass. Final
  // process termination is a separate single-flight owned by gracefulExit(),
  // so a signal can still request a bounded exit while this work is in flight.
  // 最初の呼び出しが後片付けを担当する。
  // 最後にプロセスを止める処理は gracefulExit() が別に１回だけ
  // 受け持つため、後片付け中でもシグナルから期限付きの終了を要求できる。
  isShuttingDown = true;
  cancelAppInitialization?.();
  const drains: Array<void | Promise<void>> = [];
  for (const cancel of exitCancellations) {
    try { drains.push(cancel()); } catch { /* Other sessions must still be cancelled.（他のセッションについてもキャンセルを続ける。） */ }
  }
  exitCancellations.clear();
  exitCleanupPromise = runExitCleanupOnce(options, drains);
  return exitCleanupPromise;
}

async function runExitCleanupOnce(
  options: RunExitCleanupOptions,
  sessionDrains: Array<void | Promise<void>>,
) {
  // Reserve the hook budget independently of session finalization.
  // A timed-out producer may still borrow Config/plugins: notify,
  // then fail closed at the process boundary instead of disposing underneath it.
  // セッションを終了させる待ち時間と別に、フックの実行時間を確保する。
  // タイムアウトした処理がまだ Config やプラグインを利用して
  // いる場合がある。通知後にプロセス単位で安全に停止し、利用中のリソースを先に破棄しない。
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  const drained = sessionDrains.length === 0 || await Promise.race([
    Promise.allSettled(sessionDrains).then(() => true),
    new Promise<false>((resolve) => {
      drainTimer = setTimeout(() => resolve(false), SESSION_DRAIN_TIMEOUT_MS);
    }),
  ]);
  if (drainTimer) clearTimeout(drainTimer);
  sessionDrainTimedOut = !drained;
  sessionDrainCompletedAt = Date.now();
  for (const listener of sessionDrainListeners) listener();
  sessionDrainListeners.clear();
  if (!drained) {
    try {
      sessionLogger.event({
        level: 'error', kind: 'cli', type: 'cli.exit.drain_timeout',
        data: { timeout_ms: SESSION_DRAIN_TIMEOUT_MS, session_count: sessionDrains.length },
      });
    } catch { /* Diagnostics must not prevent emergency shutdown.（診断処理のために緊急終了を妨げない。） */ }
  }
  const sessionEndReason =
    options.sessionEndReason ?? SessionEndReason.Other;

  // Snapshot: a session registered after shutdown started does not join this
  // pass; process exit disposes exactly the configs alive at cleanup start.
  // 後片付けの開始時に存続していた Config だけをプロセス終了時に
  // 破棄する。開始後に登録されたセッションは今回の対象に加えない。
  const configs = [...exitConfigs];

  // drain stdin to prevent printing garbage on exit
  // https://github.com/google-gemini/gemini-cli/issues/16801
  // 終了時に不要な文字を表示しないよう、標準入力を読み捨てる。
  await drainStdin();

  // ExecutionLifecycleService owns both foreground and background executions.
  // Give registered process trees a bounded head start before SessionEnd. A
  // broken child termination must not prevent the final notification phase.
  // フォアグラウンドとバックグラウンドのどちらの実行も ExecutionLifecycleService が管理する。
  // SessionEnd より前に、登録したプロセスツリーの終了を上限付きで待つ。
  // 子プロセスを終了できなくても最後の通知段階まで進める。
  await waitForExecutionTermination();

  if (drained) runSyncCleanup();

  // General cleanup and SessionEnd are independent shutdown phases. Start
  // them together so a slow general cleanup cannot consume the hook's budget
  // before SessionEnd even starts. Individual callbacks retain registration
  // order within their phase.
  // 通常の後片付けと SessionEnd は独立した
  // 終了段階。通常側の遅延でフックの時間を使い切らない
  // よう同時に開始する。各段階の中ではコールバックを
  // 登録順に実行する。
  await Promise.all([
    runSessionEndCleanupFunctions(sessionEndReason),
    drained ? runGeneralCleanupFunctions() : Promise.resolve(),
  ]);

  for (const config of configs) {
    await runConfigExitCleanup(config, {
      disposeResources: drained,
    });
  }

  if (!drained) {
    // Keep borrowed services alive until the process terminates, but do not
    // abandon detached execution groups or hide an incomplete exit as success.
    // 借用中のサービスはプロセス終了まで維持するが、
    // 切り離された実行グループを放置したり、不完全な終了を成功扱いにしたりしない。
    stopDetachedProcessGuard();
    throw new Error('Session finalization exceeded the shutdown drain budget');
  }

  // Hook、Config 和上报都结束后，才释放应用共享组件。
  try {
    await disposeApp?.();
  } catch (error) {
    try {
      sessionLogger.event({
        level: 'warn',
        kind: 'cli',
        type: 'cli.framework.dispose_failed',
        data: { error: error instanceof Error ? error.message : String(error) },
      });
    } catch {
      /* 退出日志失败不能阻断其余资源的释放。 */
    }
  }
  stopDetachedProcessGuard();
  // Main-process CLI/ACP/Daemon exits retain their non-blocking shutdown.
  // A Worker shares its OS parent with the surviving host and must reap first.
  // メインプロセスの CLI/ACP/Daemon は従来どおり、終了時に処理をブロックしない。
  // Worker は存続するホストと OS の親プロセスを共有するため、先に子プロセスを回収する必要がある。
  if (!isMainThread) {
    try {
      await drainDetachedProcessGuard();
    } catch (error) {
      runLogger.warn('[cleanup] child reaping failed', {
        child: 'guard',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  exitConfigs.clear();
}

/**
 * Dispose a session's config during exit. Sequential across configs so shared
 * resources are released one session at a time.
 */
// 終了時にセッションの Config を破棄する。共有リソースを１セッションずつ解放する
// ため、複数の Config は順番に処理する。
async function runConfigExitCleanup(
  config: Config,
  context: {
    disposeResources: boolean;
  },
): Promise<void> {
  if (context.disposeResources) await config.permission?.dispose();

  try {
    if (context.disposeResources) await config.dispose();
  } catch {
    // Ignore errors during disposal.
    // 破棄中のエラーは無視する。
  }
}

async function runGeneralCleanupFunctions(): Promise<void> {
  const functions = cleanupFunctions.splice(0);
  for (const fn of functions) {
    try {
      await fn();
    } catch {
      // Ignore errors during cleanup.
      // 後片付け中のエラーは無視する。
    }
  }
}

async function waitForExecutionTermination(): Promise<void> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timeoutId = setTimeout(resolve, EXECUTION_TERMINATION_TIMEOUT_MS);
  });
  await Promise.race([
    ExecutionLifecycleService.terminateAll().catch(() => {}),
    timeout,
  ]);
  if (timeoutId) clearTimeout(timeoutId);
}

async function runSessionEndCleanupFunctions(
  reason: SessionEndReason,
): Promise<void> {
  const functions = sessionEndCleanupFunctions.splice(0);
  for (const fn of functions) {
    try {
      await fn(reason);
    } catch {
      // SessionEnd is notification-only and cannot cancel shutdown.
      // SessionEnd は通知専用で、終了を取り消すことはできない。
    }
  }
}

/**
 * Keep the original total deadline as a backstop, but discard unused drain
 * time as soon as that phase ends. Late callers share the phase timestamp so
 * joining an existing cleanup cannot grant a fresh drain allowance.
 * An explicit timeout remains a caller-owned limit for the entire wait.
 */
// 当初の全体期限は最終的な上限として残すが、排出段階の未使用時間は
// その終了時点で破棄する。後から来た呼び出しも同じ段階の時刻を使い、
// 進行中の後片付けに合流して待ち時間が増えるのを防ぐ。
// 明示的なタイムアウトは、呼び出し側が待機全体に設ける上限として維持する。
function createExitCleanupDeadline(
  options: RunExitCleanupWithTimeoutOptions,
  unref: boolean,
): { promise: Promise<'timeout'>; cancel: () => void } {
  const totalBudgetMs =
    options.timeoutMs ?? getExitCleanupTimeoutMs(options.sessionEndReason);
  const totalDeadline = Date.now() + totalBudgetMs;
  let timer: ReturnType<typeof setTimeout>;
  let onDrainCompleted: () => void;
  const promise = new Promise<'timeout'>((resolve) => {
    const arm = (deadline: number) => {
      clearTimeout(timer);
      timer = setTimeout(
        () => {
          sessionDrainListeners.delete(onDrainCompleted);
          resolve('timeout');
        },
        Math.max(0, deadline - Date.now()),
      );
      if (unref) timer.unref?.();
    };
    onDrainCompleted = () => {
      if (sessionDrainCompletedAt === undefined) return;
      arm(
        Math.min(
          totalDeadline,
          sessionDrainCompletedAt + totalBudgetMs - SESSION_DRAIN_TIMEOUT_MS,
        ),
      );
    };
    arm(totalDeadline);
    if (options.timeoutMs === undefined) {
      if (sessionDrainCompletedAt === undefined) {
        sessionDrainListeners.add(onDrainCompleted);
      } else {
        onDrainCompleted();
      }
    }
  });
  return {
    promise,
    cancel: () => {
      clearTimeout(timer);
      sessionDrainListeners.delete(onDrainCompleted);
    },
  };
}

/**
 * Runs {@link runExitCleanup} under a deadline, for callers that must stay
 * responsive even when a cleanup stage stalls.
 *
 * The default deadline reserves a separate drain allowance; unused drain time
 * is discarded before execution termination, cleanup and SessionEnd. Explicit
 * `timeoutMs` overrides the entire wait. The timer is unref'd: losing the race
 * abandons the wait, not the pipeline, which keeps running on the shared promise.
 *
 * @returns `true` if cleanup completed, `false` if the deadline was reached
 * first. Callers that then leave the process should prefer {@link gracefulExit},
 * which turns that `false` into {@link forceExit} and a `cleanup_timeout` exit
 * context instead of discarding it.
 */
// runExitCleanup を期限付きで実行する。後片付けの途中で
// 停止しても応答性を保つ必要がある呼び出し側向け。
// 既定の期限は処理を排出する時間を別枠で確保する。使わなかった時間は、実行の停止、
// 後片付け、SessionEnd より前に破棄する。`timeoutMs` を
// 指定すれば待機全体の上限になる。タイマーはプロセスを生かし続けず、
// 先にタイムアウトしても待機だけを打ち切り、共有の Promise 上の処理は続く。
// 戻り値：後片付けが終われば `true`、期限が先なら `false`。
// その後プロセスを終了する呼び出し側には gracefulExit を推奨する。
// この関数は `false` を無視せず、forceExit と終了理由
// `cleanup_timeout` に変換する。
export async function runExitCleanupWithTimeout(
  options: RunExitCleanupWithTimeoutOptions = {},
): Promise<boolean> {
  const { timeoutMs: _timeoutMs, ...cleanupOptions } = options;
  const deadline = createExitCleanupDeadline(options, true);

  let result: 'completed' | 'timeout';
  try {
    result = await Promise.race([
      runExitCleanup(cleanupOptions).then(() => 'completed' as const),
      deadline.promise,
    ]);
  } catch (error) {
    if (sessionDrainTimedOut) forceExit(cleanupOptions.exitCode || 1);
    throw error;
  } finally {
    deadline.cancel();
  }

  return result === 'completed';
}

export function getExitCleanupTimeoutMs(
  reason: SessionEndReason = SessionEndReason.Other,
): number {
  try {
    // Every live session's SessionEnd hook gets its budget, so the guard
    // covers the slowest configured hook across all registered configs.
    // 稼働中のどのセッションでも SessionEnd フックの実行時間を確保できるよう、
    // 登録済み Config のうち最長の設定時間を終了処理の上限に使う。
    let sessionEndTimeoutMs = 0;
    for (const config of exitConfigs) {
      sessionEndTimeoutMs = Math.max(
        sessionEndTimeoutMs,
        config.getHookSystem?.()?.getSessionEndTimeoutMs(reason) ?? 0,
      );
    }
    return (
      EXECUTION_TERMINATION_TIMEOUT_MS +
      SESSION_DRAIN_TIMEOUT_MS +
      DEFAULT_EXIT_CLEANUP_TIMEOUT_MS +
      sessionEndTimeoutMs
    );
  } catch {
    // A malformed hook plan must not prevent the rest of shutdown cleanup.
    // フックの実行計画が不正でも、残る終了処理を進める。
    return SESSION_DRAIN_TIMEOUT_MS + EXECUTION_TERMINATION_TIMEOUT_MS + DEFAULT_EXIT_CLEANUP_TIMEOUT_MS;
  }
}

/**
 * Run the bounded exit cleanup, then exit the process. Picks a clean
 * `process.exit` on success and {@link forceExit} on timeout, so successful
 * shutdowns don't get tagged with `cleanup_timeout`.
 *
 * Callers should call `sessionLogger.setExitContext` before invoking this
 * so the root cause (signal, user cancellation, fatal error) wins over the
 * fallback context that {@link forceExit} sets on timeout.
 */
// 期限付きで後片付けした後にプロセスを終了する。成功時は通常の `process.exit`、
// 期限に達した場合は forceExit を使い、
// 正常終了に `cleanup_timeout` を付けない。
// この関数の前に `sessionLogger.setExitContext` を呼ぶ。
// タイムアウト時に forceExit が設定する代替理由より、
// 本来の原因（シグナル、ユーザーによるキャンセル、致命的エラー）を優先するため。
export function gracefulExit(
  exitCode: number,
  options: Omit<RunExitCleanupWithTimeoutOptions, 'exitCode'> = {},
): Promise<never> {
  if (gracefulExitPromise) {
    return gracefulExitPromise;
  }

  // Preserve the requested status even if the runtime exits naturally while
  // shutdown is in progress. The bounded-exit timer below intentionally stays
  // referenced so a dangling Promise cannot let Node leave before cleanup or
  // the timeout selects the final exit path.
  // 終了処理中にランタイムが自然終了しても、要求された終了状態を維持する。
  // 以下の期限付き終了タイマーへの参照を残すことで、後片付けまたは
  // タイムアウトで最終経路が決まる前に未完の Promise を残し
  // て Node が終了するのを防ぐ。
  process.exitCode = exitCode;

  // Cleanup and final process termination have separate single-flight state.
  // A non-terminal cleanup may already be running when a signal arrives; the
  // signal must still own a bounded final exit instead of merely joining a
  // Promise<void> that never terminates the process.
  // 後片付けとプロセスの最終終了は別々に状態を管理し、それぞれ一度だけ実行する。
  // プロセスを終了しない後片付けの最中にシグナルが届く場合もある。この場合も、
  // プロセスを終了しない Promise<void> に合流するだけでなく、
  // シグナル側で期限付きの最終終了処理を開始する。
  isShuttingDown = true;
  const { timeoutMs: _timeoutMs, ...cleanupOptions } = options;
  const exitPromise = (async (): Promise<never> => {
    const deadline = createExitCleanupDeadline(options, false);
    let result: 'completed' | 'timeout';
    try {
      result = await Promise.race([
        runExitCleanup({ exitCode, ...cleanupOptions }).then(
          () => 'completed' as const,
        ),
        deadline.promise,
      ]);
    } catch {
      forceExit(sessionDrainTimedOut ? exitCode || 1 : exitCode);
    } finally {
      deadline.cancel();
    }

    if (result === 'completed') {
      // A finalizer can discover a failure after a successful close request.
      // Preserve signal/error statuses chosen by the first shutdown caller.
      // 正常終了を要求した後で、最終処理が失敗を検出することがある。
      // 最初に終了を要求した呼び出し側が決めたシグナルやエラーの状態を維持する。
      return exitOrKill(exitCode === 0 && typeof process.exitCode === 'number'
        ? process.exitCode : exitCode);
    }
    return forceExit(sessionDrainTimedOut ? exitCode || 1 : exitCode);
  })();
  gracefulExitPromise = exitPromise;

  return exitPromise;
}

async function drainStdin() {
  if (!process.stdin?.isTTY) return;
  if (process.stdin.destroyed) return;
  // removeAllListeners('data') prevents stale handlers from firing during
  // drain; the no-op error handler guards against EIO (errno -5) when the
  // TTY closes mid-drain — without it the error crashes the process on exit.
  // removeAllListeners('data') により読み捨て中に古いハンドラーが
  // 動くのを防ぐ。TTY が途中で閉じて EIO（errno -5）になった場合に
  // 備え、何もしないエラーハンドラーを置く。これがないと終了中のプロセスがクラッシュする。
  process.stdin
    .resume()
    .removeAllListeners('data')
    .once('data', () => {});
  if (process.stdin.listenerCount('error') === 0) {
    process.stdin.once('error', () => {});
  }
  // Give it a moment to flush the OS buffer.
  // OS のバッファが排出されるのを少し待つ。
  await new Promise((resolve) => setTimeout(resolve, 50));
}

/**
 * Default window for {@link flushStaleStdinOnStartup}. Long enough to cover
 * libuv's async deliver of buffered console events, short enough to be
 * imperceptible before the first dialog renders.
 */
// flushStaleStdinOnStartup の既定の待ち時間。
// libuv にたまったコンソールイベントの非同期配信を受け取れる長さで、
// 最初のダイアログの表示までに気付かない程度の短さにする。
export const STARTUP_STDIN_FLUSH_WINDOW_MS = 100;

/**
 * Discard any stdin bytes already pending at startup (Windows only).
 *
 * Windows' OS-level console input buffer is shared between cmd/PowerShell
 * and the child process. When a previous CLI invocation exits with
 * unconsumed key events still in libuv's pipeline, those bytes survive
 * into the next attached process and are read as if the user just typed
 * them — e.g. "↓ Enter" from a previous "Don't trust and exit" selection
 * auto-dismisses the next FolderTrust dialog. POSIX TTYs flush on child
 * exit, so this is a no-op there.
 *
 * Must be called AFTER `setRawMode(true)` so events arrive as bytes
 * rather than line-buffered input. Caller is expected to invoke this
 * before any stdin reader (ink, KeypressContext) attaches.
 */
// 起動時点で標準入力に残っているバイトを破棄する（Windows のみ）。
// Windows では cmd/PowerShell と子プロセスが
// OS のコンソール入力バッファを共有する。直前の CLI が
// libuv に未消費のキーイベントを残して終了すると、
// 次のプロセスが新しい入力として読み取ってしまう。たとえば以前の「信頼せずに
// 終了」操作の "↓ Enter" が次の FolderTrust を
// 閉じる場合がある。POSIX の TTY は子プロセス終了時に排出する
// ため、そこでは何もしない。
// イベントを行単位の入力ではなくバイトとして受け取るため、
// 必ず `setRawMode(true)` の後に呼ぶ。標準入力の読み取り側（ink、
// KeypressContext）が接続する前に呼び出すこと。
export async function flushStaleStdinOnStartup(
  windowMs: number = STARTUP_STDIN_FLUSH_WINDOW_MS,
): Promise<void> {
  if (process.platform !== 'win32') return;
  if (!process.stdin?.isTTY) return;
  if (process.stdin.destroyed) return;

  const stdin = process.stdin;
  const wasFlowing = stdin.readableFlowing;

  await new Promise<void>((resolve) => {
    const onData = () => {
      // Drop the bytes; we only care about the side effect of consuming them.
      // バイトは読み捨てる。ここで必要なのは消費したという効果だけ。
    };
    stdin.on('data', onData);
    stdin.resume();

    const timer = setTimeout(() => {
      stdin.removeListener('data', onData);
      // Restore the prior flow state so downstream stdin readers (ink,
      // KeypressContext) see stdin in the same state they would have
      // without this flush.
      // 以前のフロー状態を復元し、後から読む ink や
      // KeypressContext からは、読み捨てをしなかったときと同じ状態に
      // 見えるようにする。
      if (wasFlowing !== true) {
        stdin.pause();
      }
      resolve();
    }, windowMs);
    timer.unref?.();
  });
}

/**
 * Gracefully shuts down the process, ensuring cleanup runs exactly once.
 * Guards against concurrent shutdown from signals (SIGHUP, SIGTERM, SIGINT)
 * and TTY loss detection racing each other.
 *
 * @see https://github.com/google-gemini/gemini-cli/issues/15874
 */
// 後片付けが一度だけ実行されるようにして、プロセスを正常に終了する。
// シグナル（SIGHUP、SIGTERM、SIGINT）と TTY の喪失検出が競合し
// ても、同時に終了処理を実行しないようにする。
async function handleShutdownSignal(reason: string) {
  const entry = lookupShutdownEntry(reason);

  // Record the root cause first (first-call-wins) so a cleanup timeout
  // doesn't overwrite the signal in the exit context. The timeout still surfaces
  // via the forceExit log line.
  // 先に記録された値が優先されるため、最初に根本原因を記録し、後片付けの
  // タイムアウトが終了理由のシグナルを上書きしないようにする。タイムアウト自体は
  // forceExit のログで分かる。
  sessionLogger.setExitContext({
    reason: entry.contextReason,
    exit_code: entry.exitCode,
    message: `${reason} received`,
    source: 'cleanup.handleShutdownSignal',
  });

  await gracefulExit(entry.exitCode, {
    exitReason: entry.exitReason,
  });
}

type ShutdownReason = 'SIGINT' | 'SIGHUP' | 'SIGTERM' | 'TTY loss';

interface ShutdownEntry {
  exitCode: number;
  exitReason: CliExitReason;
  contextReason: ExitReason;
}

// POSIX 128+N convention: shells and process supervisors recover the
// originating signal from the exit code. SIGINT reuses
// FATAL_CANCELLATION_ERROR (130) since they share semantics.
// POSIX の 128+N 規則により、シェルや監視プロセスは終了コードから元の
// シグナルを特定できる。SIGINT はキャンセルと同じ意味なので
// FATAL_CANCELLATION_ERROR（130）を再利用する。
const SHUTDOWN_TABLE: Record<ShutdownReason, ShutdownEntry> = {
  SIGINT: {
    exitCode: ExitCodes.FATAL_CANCELLATION_ERROR,
    exitReason: 'signal_int',
    contextReason: 'signal_int',
  },
  SIGHUP: {
    exitCode: 129,
    exitReason: 'signal_term',
    contextReason: 'signal_term',
  },
  SIGTERM: {
    exitCode: 143,
    exitReason: 'signal_term',
    contextReason: 'signal_term',
  },
  'TTY loss': {
    exitCode: 129,
    exitReason: 'idle_timeout',
    contextReason: 'tty_loss',
  },
};

const DEFAULT_SHUTDOWN_ENTRY: ShutdownEntry = {
  exitCode: ExitCodes.SUCCESS,
  exitReason: 'natural_end',
  contextReason: 'unknown',
};

function lookupShutdownEntry(reason: string): ShutdownEntry {
  return SHUTDOWN_TABLE[reason as ShutdownReason] ?? DEFAULT_SHUTDOWN_ENTRY;
}

export function setupSignalHandlers() {
  // Permanent no-op exit callback: works around a Bun bug where
  // removeListener() resets kernel signal disposition when listener count drops
  // to zero. Keeping at least one listener registered prevents this.
  // 常設の何もしない終了コールバック。Bun ではリスナー数が
  // ゼロになると removeListener() がカーネルのシグナル処理を
  // リセットしてしまうため、少なくとも１個を登録したままにする。
  onExit(() => {});

  process.on('SIGHUP', () => handleShutdownSignal('SIGHUP'));
  process.on('SIGTERM', () => handleShutdownSignal('SIGTERM'));
  process.on('SIGINT', () => {
    void handleShutdownSignal('SIGINT');
  });
}

export function setupTtyCheck(): () => void {
  let intervalId: ReturnType<typeof setInterval> | null = null;
  let isCheckingTty = false;

  intervalId = setInterval(async () => {
    if (isCheckingTty || isShuttingDown) {
      return;
    }

    // `writable`/`readable` flip to false the moment macOS revokes the TTY
    // file descriptor, while `isTTY` can stay true on the orphaned process.
    // Checking the streams catches both signal-less terminal closes and
    // ordinary pipe-detached startup.
    // macOS が TTY のファイル記述子を無効にすると `writable`/`readable` は
    // 直ちに false になるが、切り離されたプロセスの `isTTY` は true のままになることがある。
    // ストリームを調べれば、シグナルの届かない端末終了と、通常のパイプ切断
    // 状態での起動の両方を検出できる。
    if (!process.stdout.writable || !process.stdin.readable) {
      isCheckingTty = true;

      if (intervalId) {
        clearInterval(intervalId);
        intervalId = null;
      }

      await handleShutdownSignal('TTY loss');
    }
  }, 30_000);

  // Don't keep the process alive just for this interval
  // この定期処理だけを理由にプロセスを生かし続けない。
  intervalId.unref();

  return () => {
    if (intervalId) {
      clearInterval(intervalId);
      intervalId = null;
    }
  };
}
