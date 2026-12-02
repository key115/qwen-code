/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from '../utils/debugLogger.js';
import type {
  HookOutput,
  PendingAsyncHook,
  AsyncHookOutputMessage,
  PendingAsyncOutput,
} from './types.js';

const debugLogger = createDebugLogger('ASYNC_HOOK_REGISTRY');

// 【補足】このファイルの役割: バックグラウンド（非同期, async）で実行中のフックを追跡する台帳（レジストリ）。
// - 同時実行数の上限管理（register / canAcceptMore）
// - 実行中の stdout/stderr の蓄積と、完了・失敗・タイムアウト時の出力の整理
// - 完了出力（メッセージ・追加コンテキスト）を次のターンへ渡すための保管（getPendingOutput で取得＆クリア）
// 主な呼び出し元: packages/core/src/hooks/hookRunner.ts（new AsyncHookRegistry() で生成し、非同期フック起動時に登録）、
// packages/core/src/hooks/hookSystem.ts（getPendingAsyncOutput / checkTimeouts / clearSession などの窓口）。
// 取り出した出力は async-hook-context.ts で整形され、次の LLM リクエストに追加される。

/**
 * Default maximum concurrent async hooks
 *
 * 日本語
 * 非同期フックの同時実行数の既定上限。
 */
const DEFAULT_MAX_CONCURRENT_HOOKS = 10;

/**
 * Default timeout check interval (5 seconds)
 *
 * 日本語
 * タイムアウト確認の既定間隔（5 秒）。
 */
const DEFAULT_TIMEOUT_CHECK_INTERVAL = 5000;

/**
 * Generate a unique hook ID
 *
 * 日本語
 * 一意なフック ID を生成する。
 * 【補足】`hook_<ミリ秒時刻>_<36 進の乱数 7 文字>` 形式。暗号学的な一意性は不要なので Math.random で十分としている。
 */
export function generateHookId(): string {
  return `hook_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
}

/**
 * Configuration options for AsyncHookRegistry
 *
 * 日本語
 * AsyncHookRegistry の設定オプション。
 * 【補足】maxConcurrentHooks: 同時実行上限 / enableAutoTimeoutCheck: setInterval による自動タイムアウト確認を有効にするか /
 * timeoutCheckInterval: その確認間隔（ミリ秒）。
 */
export interface AsyncHookRegistryOptions {
  maxConcurrentHooks?: number;
  enableAutoTimeoutCheck?: boolean;
  timeoutCheckInterval?: number;
}

/**
 * Async Hook Registry - tracks and manages asynchronously executing hooks
 * with concurrency limits and automatic timeout checking
 *
 * 日本語
 * 非同期フックレジストリ: 非同期で実行中のフックを、同時実行数の制限と自動タイムアウト確認付きで追跡・管理する。
 * 【補足】hookRunner.ts ではオプション無しで生成されるため自動タイムアウト確認は無効。
 * 明示的に確認する窓口として hookSystem.ts の checkAsyncHookTimeouts()（→ checkTimeouts()）があるが、
 * このコミット時点ではテスト以外からの呼び出し箇所は見当たらない。
 */
export class AsyncHookRegistry {
  // 【補足】pendingHooks: 実行中のフック（hookId → 状態）。completedOutputs / completedContexts:
  // 完了したが、まだ次のターンへ渡していない出力。readonly は「参照の再代入禁止」で、中身の変更は可能（Java の final と同じ）。
  private readonly pendingHooks: Map<string, PendingAsyncHook> = new Map();
  private readonly completedOutputs: AsyncHookOutputMessage[] = [];
  private readonly completedContexts: string[] = [];
  private readonly maxConcurrentHooks: number;
  private timeoutCheckTimer: ReturnType<typeof setInterval> | undefined;

  constructor(options: AsyncHookRegistryOptions = {}) {
    this.maxConcurrentHooks =
      options.maxConcurrentHooks ?? DEFAULT_MAX_CONCURRENT_HOOKS;

    // Start automatic timeout checking if enabled
    // 有効な場合は自動タイムアウト確認を開始する。
    if (options.enableAutoTimeoutCheck) {
      const interval =
        options.timeoutCheckInterval ?? DEFAULT_TIMEOUT_CHECK_INTERVAL;
      this.startTimeoutChecker(interval);
    }
  }

  /**
   * Start automatic timeout checking
   *
   * 日本語
   * 自動タイムアウト確認を開始する（既存のタイマーがあれば止めてから張り直す）。
   */
  private startTimeoutChecker(interval: number): void {
    if (this.timeoutCheckTimer) {
      clearInterval(this.timeoutCheckTimer);
    }
    this.timeoutCheckTimer = setInterval(() => {
      this.checkTimeouts();
    }, interval);
  }

  /**
   * Stop automatic timeout checking
   *
   * 日本語
   * 自動タイムアウト確認を停止する。
   * 【補足】setInterval のタイマーが残るとプロセスが終了できなくなるので、使い終わったら呼ぶ必要がある。
   */
  stopTimeoutChecker(): void {
    if (this.timeoutCheckTimer) {
      clearInterval(this.timeoutCheckTimer);
      this.timeoutCheckTimer = undefined;
    }
  }

  /**
   * Get current number of running hooks
   *
   * 日本語
   * 現在実行中のフック数を取得する。
   */
  getRunningCount(): number {
    return Array.from(this.pendingHooks.values()).filter(
      (hook) => hook.status === 'running',
    ).length;
  }

  /**
   * Check if we can accept more async hooks
   *
   * 日本語
   * さらに非同期フックを受け付けられるかを確認する。
   * 【補足】hookRunner.ts は非同期フックを起動する前にこれを確認し、上限に達していれば起動しない。
   */
  canAcceptMore(): boolean {
    return this.getRunningCount() < this.maxConcurrentHooks;
  }

  /**
   * Register a new async hook execution
   *
   * 日本語
   * 新しい非同期フックの実行を登録する。
   * 【補足】`Omit<PendingAsyncHook, 'status'>` は「PendingAsyncHook から status プロパティを除いた型」。
   * status は登録時にここで 'running' を設定するため、呼び出し側には渡させない。
   * @returns hookId if registered, null if rejected due to concurrency limit （登録できれば hookId、同時実行上限で拒否されたら null）
   */
  register(hook: Omit<PendingAsyncHook, 'status'>): string | null {
    // Check concurrency limit
    // 同時実行上限を確認する。
    if (!this.canAcceptMore()) {
      debugLogger.warn(
        `Async hook registration rejected: concurrency limit reached (${this.maxConcurrentHooks})`,
      );
      return null;
    }

    const hookId = hook.hookId;
    const pendingHook: PendingAsyncHook = {
      ...hook,
      status: 'running',
    };

    this.pendingHooks.set(hookId, pendingHook);
    debugLogger.debug(
      `Registered async hook: ${hookId} (${hook.hookName}) for event ${hook.hookEvent} [${this.getRunningCount()}/${this.maxConcurrentHooks}]`,
    );

    return hookId;
  }

  /**
   * Update hook output (stdout/stderr)
   *
   * 日本語
   * フックの出力（stdout/stderr）を更新する（受け取ったチャンクを末尾に追記していく）。
   */
  updateOutput(hookId: string, stdout?: string, stderr?: string): void {
    const hook = this.pendingHooks.get(hookId);
    if (hook) {
      if (stdout !== undefined) {
        hook.stdout += stdout;
      }
      if (stderr !== undefined) {
        hook.stderr += stderr;
      }
    }
  }

  /**
   * Mark a hook as completed with output
   *
   * 日本語
   * フックを出力付きで完了状態にする。
   * 【補足】配信用の出力は引数 output ではなく、蓄積済みの hook.stdout / hook.stderr から processCompletedOutput で作る。
   */
  complete(hookId: string, output?: HookOutput): void {
    const hook = this.pendingHooks.get(hookId);
    if (!hook) {
      debugLogger.warn(`Attempted to complete unknown hook: ${hookId}`);
      return;
    }

    hook.status = 'completed';
    hook.output = output;

    // Process output for delivery
    // 配信用に出力を処理する。
    this.processCompletedOutput(hook);

    // Remove from pending
    // 実行中一覧から取り除く。
    this.pendingHooks.delete(hookId);

    debugLogger.debug(`Async hook completed: ${hookId} (${hook.hookName})`);
  }

  /**
   * Mark a hook as failed
   *
   * 日本語
   * フックを失敗状態にする（エラーメッセージを次ターンへの配信用出力に積む）。
   */
  fail(hookId: string, error: Error): void {
    const hook = this.pendingHooks.get(hookId);
    if (!hook) {
      debugLogger.warn(`Attempted to fail unknown hook: ${hookId}`);
      return;
    }

    hook.status = 'failed';
    hook.error = error;

    // Add error message to outputs
    // エラーメッセージを出力に追加する。
    this.completedOutputs.push({
      type: 'error',
      message: `Async hook ${hook.hookName} failed: ${error.message}`,
      hookName: hook.hookName,
      hookId,
      timestamp: Date.now(),
    });

    // Remove from pending
    // 実行中一覧から取り除く。
    this.pendingHooks.delete(hookId);

    debugLogger.debug(`Async hook failed: ${hookId} (${hook.hookName})`);
  }

  /**
   * Mark a hook as timed out and terminate the process if running
   *
   * 日本語
   * フックをタイムアウト状態にし、プロセスが実行中なら終了させる。
   */
  timeout(hookId: string): void {
    const hook = this.pendingHooks.get(hookId);
    if (!hook) {
      debugLogger.warn(`Attempted to timeout unknown hook: ${hookId}`);
      return;
    }

    // Terminate the process if it's still running
    // プロセスがまだ実行中なら終了させる。
    if (hook.process && !hook.process.killed) {
      debugLogger.debug(`Terminating process for timed out hook: ${hookId}`);
      // First try graceful termination with SIGTERM
      // まず SIGTERM で穏当な終了を試みる。
      hook.process.kill('SIGTERM');
      // Force kill with SIGKILL after 2 seconds if still running
      // 2 秒後もまだ動いていれば SIGKILL で強制終了する。
      // 【注意: 実装との差異】ChildProcess.killed は「kill() でシグナル送信に成功したか」を表すため、
      // SIGTERM の送信に成功した時点で true になる。そのためプロセスがまだ動いていても、下の SIGKILL は送られない。
      const forceKillTimeout = setTimeout(() => {
        if (hook.process && !hook.process.killed) {
          debugLogger.debug(`Force killing process for hook: ${hookId}`);
          hook.process.kill('SIGKILL');
        }
      }, 2000);
      // Clean up the timeout if process exits
      // プロセスが終了したらタイマーを片付ける。
      hook.process.once('exit', () => {
        clearTimeout(forceKillTimeout);
      });
    }

    hook.status = 'timeout';
    hook.error = new Error(`Hook timed out after ${hook.timeout / 1000}s`);

    // Add timeout message to outputs
    // タイムアウトのメッセージを出力に追加する。
    this.completedOutputs.push({
      type: 'warning',
      message: `Async hook ${hook.hookName} timed out after ${hook.timeout / 1000}s`,
      hookName: hook.hookName,
      hookId,
      timestamp: Date.now(),
    });

    // Remove from pending
    // 実行中一覧から取り除く。
    this.pendingHooks.delete(hookId);

    debugLogger.debug(`Async hook timed out: ${hookId} (${hook.hookName})`);
  }

  /**
   * Get all pending hooks
   *
   * 日本語
   * 実行中（保留中）のフックをすべて取得する（Map の値をコピーした配列を返す）。
   */
  getPendingHooks(): PendingAsyncHook[] {
    return Array.from(this.pendingHooks.values());
  }

  /**
   * Get pending hooks for a specific session
   *
   * 日本語
   * 特定セッションの実行中フックを取得する。
   */
  getPendingHooksForSession(sessionId: string): PendingAsyncHook[] {
    return Array.from(this.pendingHooks.values()).filter(
      (hook) => hook.sessionId === sessionId,
    );
  }

  /**
   * Get and clear pending output for delivery to the next turn
   *
   * 日本語
   * 次のターンへ配信するための保留出力を取得し、同時にクリアする（get-and-clear）。
   * 【補足】async-hook-context.ts の drainAsyncHookContextPart() が hookSystem 経由でこれを呼ぶ。
   * 一度取り出すと消えるので、各出力が配信対象になるのは 1 回だけ。
   */
  getPendingOutput(): PendingAsyncOutput {
    const output: PendingAsyncOutput = {
      messages: [...this.completedOutputs],
      contexts: [...this.completedContexts],
    };

    // Clear after retrieval
    // 取得後にクリアする。
    // 【補足】`length = 0` は readonly 配列参照を保ったまま中身を空にする JavaScript の定石。
    this.completedOutputs.length = 0;
    this.completedContexts.length = 0;

    return output;
  }

  /**
   * Check if there are any pending outputs
   *
   * 日本語
   * 未配信の出力があるかどうかを確認する。
   */
  hasPendingOutput(): boolean {
    return (
      this.completedOutputs.length > 0 || this.completedContexts.length > 0
    );
  }

  /**
   * Check if there are any running hooks
   *
   * 日本語
   * 実行中のフックがあるかどうかを確認する。
   */
  hasRunningHooks(): boolean {
    return this.pendingHooks.size > 0;
  }

  /**
   * Check for timed out hooks and mark them
   *
   * 日本語
   * タイムアウトしたフックを探して、タイムアウト状態にする。
   * 【補足】開始時刻（startTime）からの経過がフックごとの timeout（ミリ秒）を超えたものが対象。
   * ループ中に timeout() 内で Map から delete するが、JavaScript の Map は反復中の削除を安全に扱える。
   */
  checkTimeouts(): void {
    const now = Date.now();
    for (const [hookId, hook] of this.pendingHooks.entries()) {
      if (hook.status === 'running' && now - hook.startTime > hook.timeout) {
        this.timeout(hookId);
      }
    }
  }

  /**
   * Clear all pending hooks for a session (e.g., on session end)
   *
   * 日本語
   * あるセッションの実行中フックをすべて一覧から消す（例: セッション終了時）。
   * 【補足】一覧から外すだけで、子プロセスの kill は行わない。呼び出し元は hookSystem.ts（セッション終了処理）。
   */
  clearSession(sessionId: string): void {
    for (const [hookId, hook] of this.pendingHooks.entries()) {
      if (hook.sessionId === sessionId) {
        this.pendingHooks.delete(hookId);
        debugLogger.debug(
          `Cleared async hook on session end: ${hookId} (${hook.hookName})`,
        );
      }
    }
  }

  /**
   * Process completed hook output for delivery
   *
   * 日本語
   * 完了したフックの出力を、配信用に処理する。
   * 【補足】フックの stdout は次のどちらかとして解釈する:
   *   - JSON の場合: `systemMessage` → system メッセージ、`hookSpecificOutput.additionalContext` → モデルへの追加コンテキスト。
   *   - JSON でない場合: 空でなければ info メッセージとしてそのまま扱う。
   * stderr に内容があれば warning メッセージとして追加する。
   */
  private processCompletedOutput(hook: PendingAsyncHook): void {
    // Parse stdout for JSON output
    // stdout を JSON 出力として解析する。
    if (hook.stdout) {
      try {
        const parsed = JSON.parse(hook.stdout.trim());

        // Extract system message
        // system メッセージを取り出す。
        if (parsed.systemMessage && typeof parsed.systemMessage === 'string') {
          this.completedOutputs.push({
            type: 'system',
            message: parsed.systemMessage,
            hookName: hook.hookName,
            hookId: hook.hookId,
            timestamp: Date.now(),
          });
        }

        // Extract additional context
        // 追加コンテキストを取り出す。
        if (
          parsed.hookSpecificOutput?.additionalContext &&
          typeof parsed.hookSpecificOutput.additionalContext === 'string'
        ) {
          this.completedContexts.push(
            parsed.hookSpecificOutput.additionalContext,
          );
        }
      } catch {
        // Not JSON, treat as plain text message if non-empty
        // JSON でなければ、空でない限りプレーンテキストのメッセージとして扱う。
        const trimmed = hook.stdout.trim();
        if (trimmed) {
          this.completedOutputs.push({
            type: 'info',
            message: trimmed,
            hookName: hook.hookName,
            hookId: hook.hookId,
            timestamp: Date.now(),
          });
        }
      }
    }

    // Add stderr as warning if present
    // stderr があれば warning として追加する。
    if (hook.stderr && hook.stderr.trim()) {
      this.completedOutputs.push({
        type: 'warning',
        message: hook.stderr.trim(),
        hookName: hook.hookName,
        hookId: hook.hookId,
        timestamp: Date.now(),
      });
    }
  }
}
