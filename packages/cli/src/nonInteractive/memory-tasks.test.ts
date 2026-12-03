/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: memory-tasks.ts の waitForPendingMemoryTasks() のユニットテスト。
// 非対話モード終了時に「バックグラウンドのメモリタスク（会話から記憶を抽出・保存する処理）」を待つ関数が、
// 1. 停止専用シグナル（memoryWaitStopSignal = セッション EOF 期限）では例外なしで正常に戻ること
// 2. 本物の中断シグナル（AbortSignal）では中断理由（reason）をそのまま投げること
// 3. 完了したタスクだけを追跡リストから外し、未完了タスクは残すこと
// 4. addEventListener したリスナーを必ず外す（リーク防止）こと
// を検証する。LlmClient 本体は使わず、trackedMemory() で必要な 2 メソッドだけを持つ偽クライアントを作る。
// 【補足】getEventListeners（node:events）は EventTarget/AbortSignal に登録済みのリスナー一覧を返す Node.js API。
// 「リスナーが残っていない」ことを確認するために使う。
import { getEventListeners } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { waitForPendingMemoryTasks } from './memory-tasks.js';

// 【補足】外から resolve/reject できる Promise（いわゆる Deferred）を作るヘルパー。
// メモリタスクの「完了タイミング」をテスト側で自由に操作するために使う。
// `let resolve!:` の `!` は確定代入アサーション（Promise の executor 内で同期的に代入されることをコンパイラに伝える）。
function deferredMemory() {
  let resolve!: (value: number) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<number>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

// 【補足】LlmClient の getPendingMemoryTaskPromises / removePendingMemoryTaskPromises だけを実装した偽クライアント。
// 内部配列 tasks を本物と同様に管理し、vi.fn() で呼び出し引数も検証できるようにしている。
// append() は「待機開始後に新しいタスクが追加される」状況を再現するためのテスト専用メソッド。
function trackedMemory(initial: Array<Promise<number>>) {
  let tasks = initial;
  return {
    getPendingMemoryTaskPromises: vi.fn(() => [...tasks]),
    removePendingMemoryTaskPromises: vi.fn(
      (completed: ReadonlyArray<Promise<number>>) => {
        tasks = tasks.filter((task) => !completed.includes(task));
      },
    ),
    append: (task: Promise<number>) => tasks.push(task),
  };
}

// 【補足】setImmediate はイベントループの次のフェーズで実行されるため、それまでに溜まっている
// Promise のコールバック（マイクロタスク）がすべて処理される。「非同期処理を一通り進める」ための待機。
const flushPromises = () =>
  new Promise<void>((resolve) => setImmediate(resolve));

describe('waitForPendingMemoryTasks', () => {
  // 【補足】停止専用シグナルが「待機中に発火」「呼び出し前から発火済み」の 2 パターンで、
  // 1. 関数が例外なしで正常終了する（outcome = 'finished'）
  // 2. 全体中断シグナル abort は発火しない
  // 3. 未完了のメモリタスクは追跡リストに残る（後で別の待機が拾えるように）
  // 4. 両シグナルのリスナーが外れている
  // 5. 打ち切り後にタスクが reject しても unhandledRejection にならない
  // を確認する。5 が無いと、EOF 期限後に失敗したタスクがプロセスをクラッシュさせかねない。
  // `as const` は配列要素をリテラル型 'during wait' | 'before entry' として扱わせ、when の型を絞る。
  it.each(['during wait', 'before entry'] as const)(
    'stops normally on the memory-only signal %s and retains unfinished tasks',
    async (when) => {
      const memory = deferredMemory();
      const client = trackedMemory([memory.promise]);
      const abort = new AbortController();
      const stop = new AbortController();
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      if (when === 'before entry') stop.abort();
      let outcome: unknown = 'pending';
      const run = waitForPendingMemoryTasks(
        client,
        abort.signal,
        stop.signal,
      ).then(
        () => {
          outcome = 'finished';
        },
        (error: unknown) => {
          outcome = error;
        },
      );
      try {
        await flushPromises();
        if (when === 'during wait') {
          expect(outcome).toBe('pending');
          stop.abort();
          await flushPromises();
        }
        expect(outcome).toBe('finished');
        expect(abort.signal.aborted).toBe(false);
        expect(client.getPendingMemoryTaskPromises()).toEqual([memory.promise]);
        expect(getEventListeners(abort.signal, 'abort')).toEqual([]);
        expect(getEventListeners(stop.signal, 'abort')).toEqual([]);
        memory.reject(new Error('late memory rejection after EOF deadline'));
        await flushPromises();
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        // 【補足】finally は後始末。待機中の Promise を確実に終わらせ、グローバルに登録したハンドラーを外す。
        abort.abort();
        memory.resolve(0);
        await run;
        process.off('unhandledRejection', unhandled);
      }
    },
  );

  // 【補足】待機開始時点のスナップショット [completed, failed, pending] のうち、完了したもの
  // （成功 completed と失敗 failed の両方）だけが removePendingMemoryTaskPromises に渡されることを検証する。
  // 待機開始後に追加された appended はスナップショット外なので削除されず、未完了の pending も残る。
  // 「失敗したタスクも完了扱いで取り除く」「後から追加されたタスクを誤って消さない」がポイント。
  it('removes only settled snapshot identities on the memory-only stop', async () => {
    const completed = deferredMemory();
    const failed = deferredMemory();
    const pending = deferredMemory();
    const appended = deferredMemory();
    const client = trackedMemory([
      completed.promise,
      failed.promise,
      pending.promise,
    ]);
    const abort = new AbortController();
    const stop = new AbortController();
    let finished = false;
    const run = waitForPendingMemoryTasks(
      client,
      abort.signal,
      stop.signal,
    ).then(
      () => {
        finished = true;
      },
      () => undefined,
    );
    try {
      client.append(appended.promise);
      completed.resolve(1);
      failed.reject(new Error('observed memory failure'));
      await flushPromises();
      stop.abort();
      await flushPromises();
      expect(finished).toBe(true);
      expect(client.removePendingMemoryTaskPromises).toHaveBeenCalledWith([
        completed.promise,
        failed.promise,
      ]);
      expect(client.getPendingMemoryTaskPromises()).toEqual([
        pending.promise,
        appended.promise,
      ]);
    } finally {
      abort.abort();
      pending.resolve(0);
      appended.resolve(0);
      await run;
    }
  });

  // 【補足】停止専用シグナルと本物の中断シグナルが両方発火した場合、本物の中断が優先され、
  // abort(reason) に渡した中断理由（reason）がそのまま reject されることを検証する。
  // 'already aborted' は呼び出し前に両方発火済み、'same turn' は呼び出し直後の同じ同期処理内で両方発火するケース。
  // 中断理由が失われると、呼び出し元（nonInteractiveCli.ts / session.ts）がキャンセルを正しく判別できない。
  it.each(['already aborted', 'same turn'] as const)(
    'preserves the real abort reason when both signals are observed: %s',
    async (when) => {
      const memory = deferredMemory();
      const client = trackedMemory([memory.promise]);
      const abort = new AbortController();
      const stop = new AbortController();
      const reason = new Error('real turn cancellation');
      if (when === 'already aborted') {
        stop.abort();
        abort.abort(reason);
      }
      const run = waitForPendingMemoryTasks(client, abort.signal, stop.signal);
      const outcome = run.catch((error: unknown) => error);
      if (when === 'same turn') {
        stop.abort();
        abort.abort(reason);
      }
      expect(await outcome).toBe(reason);
      expect(client.getPendingMemoryTaskPromises()).toEqual([memory.promise]);
      expect(getEventListeners(abort.signal, 'abort')).toEqual([]);
      expect(getEventListeners(stop.signal, 'abort')).toEqual([]);
      memory.reject(new Error('late rejection after real abort'));
      await flushPromises();
    },
  );

  // 【補足】停止シグナルを渡さない既定の呼び出しでは、メモリタスクが完了するまで待ち続け、
  // 完了後は追跡リストが空になり、リスナーも外れていることを確認する。
  it('keeps the default wait pending until memory settles', async () => {
    const memory = deferredMemory();
    const client = trackedMemory([memory.promise]);
    const abort = new AbortController();
    let finished = false;
    const run = waitForPendingMemoryTasks(client, abort.signal).then(() => {
      finished = true;
    });
    try {
      await flushPromises();
      expect(finished).toBe(false);
      memory.resolve(1);
      await run;
      expect(client.getPendingMemoryTaskPromises()).toEqual([]);
      expect(getEventListeners(abort.signal, 'abort')).toEqual([]);
    } finally {
      memory.resolve(0);
      await run;
    }
  });

  // 【補足】タスクがシグナルより先に完了した場合もリスナーが外れること、
  // および追跡リストが空のときは早期 return してリスナーを 1 つも登録しないことを確認する。
  it('removes both listeners after early settlement and adds none for an empty queue', async () => {
    const memory = deferredMemory();
    const client = trackedMemory([memory.promise]);
    const abort = new AbortController();
    const stop = new AbortController();
    const run = waitForPendingMemoryTasks(client, abort.signal, stop.signal);
    memory.resolve(1);
    await run;
    expect(getEventListeners(abort.signal, 'abort')).toEqual([]);
    expect(getEventListeners(stop.signal, 'abort')).toEqual([]);
    await waitForPendingMemoryTasks(client, abort.signal, stop.signal);
    expect(getEventListeners(abort.signal, 'abort')).toEqual([]);
    expect(getEventListeners(stop.signal, 'abort')).toEqual([]);
  });
});
