/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Lifecycle notifications for retry-owned backoff sleeps.
 *
 * A request owner (e.g. a workflow subagent round) installs an observer with
 * {@link runWithRetryWaitObserver} around the code that issues its request;
 * the retry layers announce each finite backoff sleep they perform through
 * {@link beginRetryWait}. The observer lives in its own AsyncLocalStorage —
 * `retryContext` only wraps a single attempt, while backoff runs outside it.
 *
 * 日本語
 * （ファイル概要）リトライ処理が行うバックオフ待機（sleep）のライフサイクル通知。
 *
 * リクエストの所有者（例: ワークフローのサブエージェントの 1 ラウンド）は、リクエストを発行する
 * コードを {@link runWithRetryWaitObserver} で囲んでオブザーバー（observer）を登録する。
 * リトライ層は自分が行う有限のバックオフ待機それぞれを {@link beginRetryWait} で通知する。
 * オブザーバーは専用の AsyncLocalStorage に保持する。`retryContext` は 1 回の試行だけを
 * 包むのに対し、バックオフ待機はその外側で実行されるため、別のストレージが必要になる。
 *
 * 【補足】AsyncLocalStorage は Node.js の非同期コンテキスト伝播機構で、Java の ThreadLocal に近い。
 * run(value, fn) の中で起動された非同期処理（await の続きなど）からは getStore() で value を取得できる。
 * 主な利用元: packages/core/src/agents/runtime/agent-core.ts（待機イベントを RETRY_WAIT として
 * 発行し、待機中にエージェントの制限時間を過ぎたらラウンドを中断するためにオブザーバーを登録）、packages/core/src/utils/retry.ts と packages/core/src/core/llm-chat.ts
 * （待機開始時に beginRetryWait を呼ぶ）。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createDebugLogger } from './debugLogger.js';

// 【補足】待機イベント。phase をキーにした判別可能ユニオン（discriminated union）で、
// 'start' のときだけ delayMs（待機ミリ秒）を持つ。waitId で start と end を対応付ける。
export type RetryWaitEvent =
  | { phase: 'start'; waitId: string; delayMs: number }
  | { phase: 'end'; waitId: string };

export type RetryWaitObserver = (event: RetryWaitEvent) => void;

// 【補足】observerStorage: 現在の非同期コンテキストに紐づくオブザーバー。
// waitSequence: waitId を一意にするためのモジュール全体の連番。
const debugLogger = createDebugLogger('RETRY_WAIT');
const observerStorage = new AsyncLocalStorage<RetryWaitObserver>();
let waitSequence = 0;

// 【補足】fn の実行中（およびその中で始まった非同期処理）に observer を有効にする。
// 戻り値は fn の戻り値そのまま（Promise ならその Promise）。
export function runWithRetryWaitObserver<T>(
  observer: RetryWaitObserver,
  fn: () => T,
): T {
  return observerStorage.run(observer, fn);
}

/**
 * Wraps an async iterator so each `next`/`return`/`throw` runs under
 * `observer`. Needed for lazily iterated request generators, whose body (and
 * so its backoff sleeps) executes on iteration rather than on creation.
 *
 * 日本語
 * 非同期イテレーターを包み、`next`/`return`/`throw` の各呼び出しが `observer` の下で実行されるようにする。
 * 遅延評価されるリクエストのジェネレーターに必要: ジェネレーター本体（とその中のバックオフ待機）は
 * 生成時ではなく反復時に実行されるため、生成時に run() で囲むだけではオブザーバーが届かない。
 * 【補足】return/throw が元のイテレーターに無い場合は、完了または拒否（reject）の Promise を返して代替する。
 */
export function bindRetryWaitObserver<T>(
  observer: RetryWaitObserver,
  iterator: AsyncIterator<T>,
): AsyncIterableIterator<T> {
  const bound: AsyncIterableIterator<T> = {
    next: (...args) =>
      observerStorage.run(observer, () => iterator.next(...args)),
    return: (value) =>
      observerStorage.run(observer, () =>
        iterator.return
          ? iterator.return(value)
          : Promise.resolve({ done: true as const, value }),
      ),
    throw: (error) =>
      observerStorage.run(observer, () =>
        iterator.throw ? iterator.throw(error) : Promise.reject(error),
      ),
    [Symbol.asyncIterator]: () => bound,
  };
  return bound;
}

/**
 * Announces a retry-owned sleep of `delayMs` to the current request's
 * observer and returns an idempotent function that ends it. Call it when the
 * sleep actually settles (resolve, reject, abort or skip). No observer, or a
 * delay that is not a finite positive number, makes this a no-op.
 *
 * 日本語
 * 現在のリクエストのオブザーバーへ `delayMs` ミリ秒のリトライ待機の開始を通知し、それを終了させる
 * 冪等な（何度呼んでも 1 回分しか効かない）関数を返す。待機が実際に決着したとき
 * （完了・失敗・中断・スキップ）にその関数を呼ぶこと。オブザーバーが無い場合や、delay が
 * 有限の正の数でない場合は何もしない（no-op）。
 */
export function beginRetryWait(delayMs: number): () => void {
  const observer = observerStorage.getStore();
  if (!observer || !Number.isFinite(delayMs) || delayMs <= 0) {
    return () => {};
  }
  const waitId = `retry-wait-${++waitSequence}`;
  notify(observer, { phase: 'start', waitId, delayMs });
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    notify(observer, { phase: 'end', waitId });
  };
}

// 【補足】オブザーバーが例外を投げてもリトライ処理本体を壊さないよう、例外は握りつぶしてログだけ残す。
function notify(observer: RetryWaitObserver, event: RetryWaitEvent): void {
  try {
    observer(event);
  } catch (error) {
    debugLogger.warn('retry wait observer threw (swallowed):', error);
  }
}
