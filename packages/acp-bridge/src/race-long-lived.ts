/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「短命な処理（work）」と「セッション/チャネルと同じ寿命を持つ長命な
// Promise（longLived。例: チャネル切断で reject される Promise）」を競争（race）させるユーティリティ。
// 素の Promise.race を毎回使うと、未決着の longLived に then リアクションが溜まり続けてメモリリークになる
// ため、longLived 1 つにつきリアクションを 1 回だけ登録し、待機者（waiter）を Set で管理する方式にしている。
// 主な呼び出し元: packages/acp-bridge/src/channel-transport.ts（channelUnavailable との競争）、
// channel-liveness.ts（応答/タイムアウト vs 停止）、session-control-plane.ts（チャネル切断との競争）。

// 【補足】1 回の raceLongLived 呼び出しが作る Promise の resolve/reject を保持する待機者。
interface Waiter {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

// 【補足】longLived Promise ごとの状態。settled は決着済みか、waiters はまだ結果を待っている呼び出し。
interface LongLivedState {
  settled: boolean;
  waiters: Set<Waiter>;
}

// 【補足】WeakMap（キーが弱参照の Map。Java の WeakHashMap に相当）なので、longLived Promise 自体が
// 参照されなくなれば状態も GC で回収される。
const states = new WeakMap<Promise<unknown>, LongLivedState>();

// Kept out of `raceLongLived` so the reaction it leaves on `longLived` closes
// over this frame only, not over the first caller's waiter and result.
// 日本語
// raceLongLived の外に切り出しているのは、`longLived` に残すリアクション（then コールバック）が
// この関数のスコープだけをクロージャで捕捉し、最初の呼び出し元の waiter や結果を捕捉しないようにするため。
// 【補足】同じ longLived に対しては 2 回目以降は既存の状態を返すだけで、then の登録は最初の 1 回のみ。
function stateFor(longLived: Promise<unknown>): LongLivedState {
  const existing = states.get(longLived);
  if (existing) return existing;
  const state: LongLivedState = { settled: false, waiters: new Set() };
  states.set(longLived, state);
  const settle = (notify: (waiter: Waiter) => void) => {
    state.settled = true;
    for (const waiter of state.waiters) notify(waiter);
    state.waiters.clear();
  };
  // 【補足】longLived が決着したら、その時点で待っている全 waiter に同じ結果（resolve/reject）を通知する。
  longLived.then(
    (value) => settle((waiter) => waiter.resolve(value)),
    (error: unknown) => settle((waiter) => waiter.reject(error)),
  );
  return state;
}

/**
 * Settles like `Promise.race([work, longLived])`, or
 * `Promise.race([...works, longLived])`, without leaving anything behind on
 * `longLived`.
 *
 * A reaction added to a pending promise stays queued on it until that
 * promise settles. Racing every call against a promise that lives as long
 * as a session or channel therefore keeps every finished race, and the value
 * it settled with, reachable for that whole lifetime. Here `longLived` gets
 * one reaction for its entire life, which settles every call still waiting
 * when it fires; each call drops its waiter as soon as it settles. Every
 * input reaches the result in the same microtask as with `Promise.race`, so
 * whichever settles first wins. The one difference: a call that starts with
 * its work already settled, in the job where `longLived` settles but before
 * its reaction has run, gets `longLived`'s outcome rather than the work's.
 *
 * 日本語
 * `Promise.race([work, longLived])` や `Promise.race([...works, longLived])` と同じように決着するが、
 * `longLived` に何も残さない。
 *
 * 未決着の Promise に追加したリアクションは、その Promise が決着するまでキューに残り続ける。
 * セッションやチャネルと同じだけ生きる Promise に対して毎回 race すると、終わった race と
 * その結果の値がすべて、その寿命の間ずっと到達可能（＝GC されない）なままになる。
 * ここでは `longLived` には生涯で 1 つだけリアクションを付け、それが発火した時点でまだ待っている
 * すべての呼び出しを決着させる。各呼び出しは自分が決着した時点ですぐに waiter を取り除く。
 * どの入力も `Promise.race` と同じマイクロタスクで結果に届くので、先に決着したものが勝つ。
 * 唯一の違い: `longLived` が決着したジョブ内で、そのリアクションが走る前に、work が既に決着した
 * 状態で開始された呼び出しは、work ではなく `longLived` の結果を受け取る。
 *
 * 【補足】下の 2 つの宣言は関数オーバーロード（Java のオーバーロードと違い、実装は最後の 1 つだけで、
 * 前の 2 つは型シグネチャのみ）。単一の work を渡す形と、配列で複数 work を渡す形を受け付ける。
 * `Awaited<W[number]>` は配列要素の型から Promise を剥がした型（await した結果の型）を表す。
 */
export function raceLongLived<T, L>(
  work: PromiseLike<T>,
  longLived: Promise<L>,
): Promise<T | L>;
export function raceLongLived<W extends readonly unknown[], L>(
  works: W,
  longLived: Promise<L>,
): Promise<Awaited<W[number]> | L>;
export function raceLongLived(
  work: PromiseLike<unknown> | readonly unknown[],
  longLived: Promise<unknown>,
): Promise<unknown> {
  // 【補足】単一 work でも配列でも、以降は配列として同じように扱う。
  const works: readonly unknown[] = Array.isArray(work) ? work : [work];
  const state = stateFor(longLived);
  // Reactions on a settled promise run once and are released, so the native
  // race is exact here and retains nothing.
  // 日本語
  // 既に決着した Promise へのリアクションは 1 回実行されて解放されるので、
  // この場合はネイティブの race で正確に動作し、何も保持しない。
  if (state.settled) return Promise.race([...works, longLived]);
  const { waiters } = state;
  // 【補足】`let waiter!:` の `!` は確定代入アサーション。Promise コンストラクタの executor が同期的に
  // 実行されて必ず代入されることをコンパイラに伝えている。
  let waiter!: Waiter;
  const raced = new Promise<unknown>((resolve, reject) => {
    waiter = { resolve, reject };
    for (const each of works) Promise.resolve(each).then(resolve, reject);
  });
  // 【補足】waiter を登録し、raced がどちら側で決着しても（成功/失敗どちらでも）Set から削除する。
  // これにより longLived が長く生きても、終わった呼び出しの参照は残らない。
  waiters.add(waiter);
  const release = () => waiters.delete(waiter);
  raced.then(release, release);
  return raced;
}
