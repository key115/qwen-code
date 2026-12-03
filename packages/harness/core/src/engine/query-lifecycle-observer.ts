/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Query lifecycle observer mechanism.
 *
 * Provides a generic extension point for product-level side-effects that
 * need to observe query boundaries (start/end/error) without polluting the
 * agent-loop core. Unlike HookSystem, lifecycle observers are product-internal,
 * always enabled, and not user-configurable.
 *
 * 日本語
 * クエリのライフサイクルオブザーバー（lifecycle observer）の仕組み。
 * クエリの境界（開始／終了／エラー）を観察したい製品レベルの副作用（統計送信など）のための
 * 汎用的な拡張ポイントを提供し、エージェントループ本体を汚さないようにする。
 * HookSystem（ユーザーが設定できるフック）とは異なり、オブザーバーは製品内部専用で、
 * 常に有効、ユーザーからは設定できない。
 */

// 【補足】このファイルの役割:
// オブザーバー（Observer パターン）の型定義と、それらを安全に呼び出す QueryLifecycleRunner を提供する。
// QueryLifecycleRunner は packages/harness/cli/src/thread-manager/thread-session/query/sessionQueryRunner.ts
// から使われ、クエリ開始時・終了時・エラー時に notifyXxx() が呼ばれる。
// 重要な設計: オブザーバーの失敗やハングが本体のクエリ処理に絶対に波及しないこと。

import type { Terminal } from '../core/query-event.js';
import type { QueryBusinessContext } from '../core/query-business-context.js';

// ---------------------------------------------------------------------------
// Types
// 型定義
// ---------------------------------------------------------------------------

// 【補足】オブザーバーに渡されるクエリの基本情報。
// requestSetId はこのクエリ内の一連のモデル要求をまとめる ID、isInteractive は TUI 対話モードかどうか。
export interface QueryLifecycleContext {
  sessionId: string;
  promptId: string;
  requestSetId: string;
  model: string;
  workspacePath: string;
  isInteractive: boolean;
}

// 【補足】すべてのメソッドが `?` 付き（オプショナル）なので、実装側は必要なものだけ定義すればよい
// （Java のインターフェースの default メソッドに近い感覚。呼ぶ側は `obs.onQueryStart?.(ctx)` で存在確認して呼ぶ）。
export interface QueryLifecycleObserver {
  onQueryStart?(ctx: QueryLifecycleContext): void | Promise<void>;

  /** Called synchronously when the main Agent creates its business context. （メインエージェントがビジネスコンテキストを作成した時点で同期的に呼ばれる） */
  onBusinessContextReady?(ctx: QueryBusinessContext): void;

  onQueryEnd?(
    terminal: Terminal,
    ctx: QueryLifecycleContext,
  ): void | Promise<void>;

  onQueryError?(
    error: unknown,
    ctx: QueryLifecycleContext,
  ): void | Promise<void>;
}

export interface QueryLifecycleRunnerOptions {
  /** Per-observer timeout in milliseconds. Undefined = no timeout. （オブザーバー 1 つあたりのタイムアウト（ミリ秒）。undefined ならタイムアウトなし） */
  timeoutMs?: number;
  logger?: {
    debug(message: string, ...args: unknown[]): void;
    warn(message: string, ...args: unknown[]): void;
  };
}

// ---------------------------------------------------------------------------
// Constants
// 定数の定義
// ---------------------------------------------------------------------------

/**
 * Default per-observer timeout at the runner level.
 * Acts as a hard cap even if the observer's internal timeout is misconfigured.
 *
 * 日本語
 * ランナー側で使うオブザーバー 1 つあたりの既定タイムアウト（15 秒）。
 * オブザーバー内部のタイムアウト設定が誤っていても、これが上限（hard cap）として働く。
 */
export const DEFAULT_LIFECYCLE_OBSERVER_TIMEOUT_MS = 15_000;

// ---------------------------------------------------------------------------
// Utility
// ユーティリティ関数
// ---------------------------------------------------------------------------

/**
 * Wraps a void | Promise<void> with an optional timeout.
 * - If result is void (synchronous return), resolves immediately.
 * - If timeoutMs is undefined or <= 0, awaits without timeout.
 * - Otherwise, rejects with a timeout error if the promise doesn't settle.
 *
 * 日本語
 * `void | Promise<void>` の戻り値に、任意でタイムアウトを付けて待つ。
 * - 戻り値が void（同期で終わった）なら即座に完了する。
 * - timeoutMs が undefined または 0 以下なら、タイムアウトなしで待つ。
 * - それ以外は、Promise が期限内に確定（settle）しなければタイムアウトエラーで reject する。
 *
 * 【補足】settled フラグで「タイマー発火」と「Promise 完了」のどちらか先に来た方だけを採用する。
 * 元の Promise はキャンセルできない（JS の Promise には中断機能がない）ため、
 * タイムアウト後もオブザーバーの処理自体は裏で動き続ける点に注意。
 */
async function withOptionalTimeout(
  result: void | Promise<void>,
  timeoutMs?: number,
): Promise<void> {
  if (result === undefined) return;
  if (timeoutMs === undefined || timeoutMs <= 0) {
    await result;
    return;
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`Observer timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);
    (result as Promise<void>).then(
      () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      },
      (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      },
    );
  });
}

// ---------------------------------------------------------------------------
// Runner
// ランナー
// ---------------------------------------------------------------------------

/**
 * Safe dispatcher for query lifecycle observers.
 *
 * Guarantees:
 * 1. All registered observers are called (Promise.allSettled).
 * 2. Individual observer sync/async errors are caught and logged.
 * 3. Optional per-observer timeout prevents a single observer from hanging.
 * 4. Observer failures never propagate to the calling entry layer.
 *
 * 日本語
 * クエリライフサイクルオブザーバーを安全に呼び出すディスパッチャー。
 *
 * 保証すること:
 * 1. 登録された全オブザーバーが呼ばれる（Promise.allSettled を使うので 1 つが失敗しても他は続行）。
 * 2. 各オブザーバーの同期・非同期エラーは捕捉され、ログに記録される。
 * 3. 任意のオブザーバー単位タイムアウトで、1 つのオブザーバーが処理全体を止めるのを防ぐ。
 * 4. オブザーバーの失敗は、呼び出し元（エントリ層）に決して伝播しない。
 */
export class QueryLifecycleRunner {
  // 【補足】コンストラクター引数に `private readonly` を付けると、同名のフィールド宣言と代入を
  // 自動で行う（TypeScript の parameter property。Java で書くフィールド＋代入の省略形）。
  constructor(
    private readonly observers: readonly QueryLifecycleObserver[],
    private readonly options: QueryLifecycleRunnerOptions = {},
  ) {}

  async notifyQueryStart(ctx: QueryLifecycleContext): Promise<void> {
    // 【補足】該当メソッドを持つオブザーバーが 1 つもなければ、Promise を作らずに即 return する（無駄な非同期化を避ける）。
    if (!this.observers.some((obs) => obs.onQueryStart)) return;
    await Promise.allSettled(
      this.observers.map((obs) =>
        this.callObserver(obs, 'onQueryStart', () => obs.onQueryStart?.(ctx)),
      ),
    );
  }

  /**
   * Synchronous, failure-isolated handoff from the Agent loop. This method never
   * creates an await boundary in the query path.
   *
   * 日本語
   * エージェントループから同期的に、失敗を隔離して引き渡す。
   * このメソッドはクエリの処理経路に await の境界を作らない
   * （= 呼び出し元の処理順序を非同期化で崩さない。そのため onBusinessContextReady は同期関数限定）。
   */
  notifyBusinessContextReady(ctx: QueryBusinessContext): void {
    for (const observer of this.observers) {
      if (!observer.onBusinessContextReady) continue;
      try {
        observer.onBusinessContextReady(ctx);
      } catch (error) {
        // 【補足】ログ用のオブザーバー名。クラスのインスタンスならクラス名、
        // オブジェクトリテラル `{ onQueryEnd() {...} }` なら constructor が Object なので 'AnonymousObserver'。
        const name =
          observer.constructor?.name !== 'Object'
            ? observer.constructor.name
            : 'AnonymousObserver';
        this.options.logger?.warn(
          `[QueryLifecycle] Observer ${name}.onBusinessContextReady failed:`,
          error,
        );
      }
    }
  }

  async notifyQueryEnd(
    terminal: Terminal,
    ctx: QueryLifecycleContext,
  ): Promise<void> {
    if (!this.observers.some((obs) => obs.onQueryEnd)) return;
    await Promise.allSettled(
      this.observers.map((obs) =>
        this.callObserver(obs, 'onQueryEnd', () =>
          obs.onQueryEnd?.(terminal, ctx),
        ),
      ),
    );
  }

  async notifyQueryError(
    error: unknown,
    ctx: QueryLifecycleContext,
  ): Promise<void> {
    if (!this.observers.some((obs) => obs.onQueryError)) return;
    await Promise.allSettled(
      this.observers.map((obs) =>
        this.callObserver(obs, 'onQueryError', () =>
          obs.onQueryError?.(error, ctx),
        ),
      ),
    );
  }

  // 【補足】オブザーバー 1 つの 1 メソッドを呼ぶ共通処理。call() が同期的に throw しても、
  // 返した Promise が reject/タイムアウトしても、すべて catch して warn ログにするだけで外へは投げない。
  private async callObserver(
    observer: QueryLifecycleObserver,
    eventName: string,
    call: () => void | Promise<void>,
  ): Promise<void> {
    try {
      const result = call();
      await withOptionalTimeout(result, this.options.timeoutMs);
    } catch (error) {
      const name =
        observer.constructor?.name !== 'Object'
          ? observer.constructor.name
          : 'AnonymousObserver';
      this.options.logger?.warn(
        `[QueryLifecycle] Observer ${name}.${eventName} failed:`,
        error,
      );
    }
  }
}
