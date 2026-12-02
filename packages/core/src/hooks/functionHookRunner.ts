/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from '../utils/debugLogger.js';
import { HookAbortError, HookTimeoutError } from './hook-errors.js';
import { DEFAULT_FUNCTION_HOOK_TIMEOUT_MS } from './hook-timeout.js';
import type {
  FunctionHookConfig,
  HookInput,
  HookOutput,
  HookExecutionResult,
  HookEventName,
  FunctionHookContext,
  HookExecutionOutcome,
} from './types.js';

const debugLogger = createDebugLogger('FUNCTION_HOOK_RUNNER');

// 【補足】このファイルの役割: 「関数フック（function hook）」——シェルコマンドではなく、プロセス内の JavaScript コールバック
// として登録されたフック——を実行し、結果を共通形式（HookExecutionResult）に変換する。
// 主に SDK 経由で登録されるセッションフックで使われる。
// 主な呼び出し元: packages/core/src/hooks/hookRunner.ts（HookRunner が new FunctionHookRunner() を保持し、
// フック種別が function のとき execute() を呼ぶ）。
// 結果の outcome（success / blocking / timeout / cancelled / non_blocking_error）は hookAggregator.ts 等で集約される。

/**
 * Function Hook Runner - executes function hooks (callbacks)
 * Used primarily for Session Hooks registered via SDK
 *
 * 日本語
 * 関数フックランナー: 関数フック（コールバック）を実行する。
 * 主に SDK から登録されるセッションフックに使われる。
 */
export class FunctionHookRunner {
  /**
   * Execute a function hook
   *
   * 日本語
   * 関数フックを実行する。
   * 【補足】例外は外へ投げず、失敗も含めて必ず HookExecutionResult を返す（呼び出し側は結果オブジェクトだけを見ればよい）。
   * @param hookConfig Function hook configuration （関数フックの設定）
   * @param eventName Event name （イベント名）
   * @param input Hook input （フックへの入力）
   * @param context Optional context (messages, toolUseID, signal) （任意のコンテキスト（メッセージ、toolUseID、中断シグナル））
   */
  async execute(
    hookConfig: FunctionHookConfig,
    eventName: HookEventName,
    input: HookInput,
    context?: FunctionHookContext,
  ): Promise<HookExecutionResult> {
    const startTime = Date.now();
    const hookId = hookConfig.id || hookConfig.name || 'anonymous-function';
    const signal = context?.signal;

    // Check if already aborted
    // すでに中断されていないか確認する（中断済みならコールバックを呼ばずに cancelled を返す）。
    if (signal?.aborted) {
      return {
        hookConfig,
        eventName,
        success: false,
        outcome: 'cancelled',
        error: new Error(
          `Function hook execution cancelled (aborted): ${hookId}`,
        ),
        duration: 0,
      };
    }

    try {
      const timeout = hookConfig.timeout ?? DEFAULT_FUNCTION_HOOK_TIMEOUT_MS;

      // Execute callback with timeout and context
      // タイムアウトとコンテキスト付きでコールバックを実行する。
      const result = await this.executeWithTimeout(
        hookConfig.callback,
        input,
        context,
        timeout,
        signal,
      );

      const duration = Date.now() - startTime;

      debugLogger.debug(
        `Function hook ${hookId} completed successfully in ${duration}ms`,
      );

      // Process the callback result
      // コールバックの結果を処理する。
      const executionResult = this.processHookResult(
        hookConfig,
        eventName,
        result,
        duration,
      );

      // Invoke success callback if provided
      // 成功時コールバックが設定されていれば呼び出す。
      // 【補足】onHookSuccess 内の例外は握りつぶして警告ログのみにする（通知用の副作用でフック結果を壊さないため）。
      if (executionResult.success && hookConfig.onHookSuccess) {
        try {
          hookConfig.onHookSuccess(executionResult);
        } catch (error) {
          debugLogger.warn(
            `onHookSuccess callback failed for ${hookId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      return executionResult;
    } catch (error) {
      const duration = Date.now() - startTime;
      const errorMessage =
        error instanceof Error ? error.message : String(error);

      debugLogger.warn(`Function hook ${hookId} failed: ${errorMessage}`);

      // Use configured error message if available
      // 設定されたエラーメッセージがあればそれを使う。
      const displayError = hookConfig.errorMessage
        ? new Error(`${hookConfig.errorMessage}: ${errorMessage}`)
        : error instanceof Error
          ? error
          : new Error(errorMessage);

      // Timeout first, then a caller abort (the abort rejection only happens
      // once the caller's signal has fired), then any other failure.
      //
      // 日本語
      // まずタイムアウト、次に呼び出し側による中断（中断による reject は呼び出し側のシグナルが発火した後にしか起きない）、
      // それ以外はすべてその他の失敗として分類する。
      // 【補足】non_blocking_error は「エラーだが処理（ツール実行など）は止めない」という意味の結果。
      const outcome: HookExecutionOutcome =
        error instanceof HookTimeoutError
          ? 'timeout'
          : signal?.aborted
            ? 'cancelled'
            : 'non_blocking_error';

      return {
        hookConfig,
        eventName,
        success: false,
        outcome,
        error: displayError,
        duration,
      };
    }
  }

  /**
   * Process hook result and convert to execution result
   *
   * 日本語
   * フックの戻り値を処理し、実行結果（HookExecutionResult）に変換する。
   * 【補足】コールバックの戻り値は 3 通りを受け付ける:
   *   - boolean: true なら成功、false ならブロック（errorMessage があれば理由として使う）。
   *   - HookOutput オブジェクト: decision / continue から結果を判定（高度な使い方）。
   *   - undefined: 何も返さなければ `{ continue: true }`（成功）とみなす。
   */
  private processHookResult(
    hookConfig: FunctionHookConfig,
    eventName: HookEventName,
    result: HookOutput | boolean | undefined,
    duration: number,
  ): HookExecutionResult {
    // Boolean semantics: true=success, false=blocking
    // boolean の意味: true = 成功、false = ブロック。
    if (typeof result === 'boolean') {
      if (result) {
        return {
          hookConfig,
          eventName,
          success: true,
          outcome: 'success',
          output: { continue: true },
          duration,
        };
      } else {
        return {
          hookConfig,
          eventName,
          success: false,
          outcome: 'blocking',
          output: {
            continue: false,
            stopReason: hookConfig.errorMessage || 'Blocked by function hook',
            decision: 'block',
            reason: hookConfig.errorMessage || 'Blocked by function hook',
          },
          duration,
        };
      }
    }

    // HookOutput semantics (advanced)
    // HookOutput の意味（高度な使い方）。
    const output = result || { continue: true };
    const outcome: HookExecutionOutcome = this.determineOutcome(output);

    return {
      hookConfig,
      eventName,
      success: outcome === 'success',
      outcome,
      output,
      duration,
    };
  }

  /**
   * Determine outcome from HookOutput
   *
   * 日本語
   * HookOutput から結果（outcome）を判定する。
   * decision が 'block' / 'deny'、または continue が false ならブロック、それ以外は成功。
   */
  private determineOutcome(output: HookOutput): HookExecutionOutcome {
    if (output.decision === 'block' || output.decision === 'deny') {
      return 'blocking';
    }
    if (output.continue === false) {
      return 'blocking';
    }
    return 'success';
  }

  /**
   * Execute callback with timeout support using Promise.race for proper race condition handling
   *
   * 日本語
   * 競合状態を正しく扱うため Promise.race を使い、タイムアウト対応付きでコールバックを実行する。
   * 【補足】Promise.race は渡した Promise のうち最初に決着（resolve / reject）したものの結果を採用する。
   * 「コールバック本体」「タイムアウト」「中断」の 3 つを競争させ、最初に終わったものが勝つ。
   * 注意: 負けたコールバック自体は止まらず裏で走り続ける（JavaScript の Promise は外から中止できないため）。
   * 協調的に止めたい場合は、コールバック側が context.signal を見る必要がある。
   */
  private async executeWithTimeout(
    callback: FunctionHookConfig['callback'],
    input: HookInput,
    context: FunctionHookContext | undefined,
    timeout: number,
    signal?: AbortSignal,
  ): Promise<HookOutput | boolean | undefined> {
    // Validate callback
    // コールバックを検証する。
    if (typeof callback !== 'function') {
      throw new Error('Invalid callback: expected a function');
    }

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let abortHandler: (() => void) | undefined;

    // Cleanup function to ensure all resources are released
    // すべてのリソース（タイマー・イベントリスナー）を確実に解放するための後片付け関数。
    const cleanup = () => {
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = undefined;
      }
      if (signal && abortHandler) {
        signal.removeEventListener('abort', abortHandler);
        abortHandler = undefined;
      }
    };

    try {
      // Create timeout promise
      // タイムアウト用の Promise を作る（決して resolve せず、時間切れで reject するだけなので型は Promise<never>）。
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(
            new HookTimeoutError(`Function hook timed out after ${timeout}ms`),
          );
        }, timeout);
      });

      // Create abort promise
      // 中断用の Promise を作る。
      const abortPromise = new Promise<never>((_, reject) => {
        if (signal) {
          if (signal.aborted) {
            reject(new HookAbortError('Function hook execution aborted'));
            return;
          }
          abortHandler = () => {
            reject(new HookAbortError('Function hook execution aborted'));
          };
          signal.addEventListener('abort', abortHandler, { once: true });
        }
      });

      // Race between callback execution, timeout, and abort
      // コールバックの実行・タイムアウト・中断を競争させる。
      const promises: Array<Promise<HookOutput | boolean | undefined | never>> =
        [callback(input, context), timeoutPromise];

      if (signal) {
        promises.push(abortPromise);
      }

      const result = await Promise.race(promises);
      cleanup();
      return result;
    } catch (error) {
      cleanup();
      throw error;
    }
  }
}
