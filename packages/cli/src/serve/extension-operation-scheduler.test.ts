/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createFifoTaskQueue } from './extension-operation-scheduler.js';

// 【補足】このファイルの役割: extension-operation-scheduler.ts の createFifoTaskQueue
// （同時実行数上限付きの FIFO タスクキュー）の単体テスト。本番では
// routes/workspace-extensions-controller.ts などが拡張機能のインストール/更新/削除を
// 並行させすぎず到着順に処理するために使う。ここでは「同時実行数の上限」「FIFO 順」
// 「abort 時の除去」「実行枠（スロット）を返すタイミング」「onStart フック」を検証する。

// 【補足】外から resolve できる Promise（deferred）を作るヘルパー。
// タスクを「好きなタイミングで完了させる」ことで、実行中・待機中の状態を意図的に作り出す。
// `let resolve!:` の `!` は「後で必ず代入される」とコンパイラに伝える確定代入アサーション
// （Promise のコンストラクタ内で同期的に代入されるため安全）。
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('createFifoTaskQueue', () => {
  // 【補足】上限 2 のキューに 3 件投入し、同時実行数（active）の最大値 peak が 2 を超えないことを検証する。
  // vi.waitFor は条件が満たされるまで短い間隔で再試行する（非同期処理の進行を待つため）。
  it('runs at most the configured number of tasks', async () => {
    const queue = createFifoTaskQueue(2);
    const releases = [deferred<void>(), deferred<void>(), deferred<void>()];
    let active = 0;
    let peak = 0;
    const tasks = releases.map((release) =>
      queue.run(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await release.promise;
        active -= 1;
      }),
    );

    await vi.waitFor(() => expect(active).toBe(2));
    releases[0]!.resolve();
    await vi.waitFor(() => expect(active).toBe(2));
    releases[1]!.resolve();
    releases[2]!.resolve();
    await Promise.all(tasks);
    expect(peak).toBe(2);
  });

  // 【補足】上限 1 のキューで、待機中のタスクが投入順（1→2→3）に開始されることを検証する。
  it('starts queued tasks in FIFO order', async () => {
    const queue = createFifoTaskQueue(1);
    const release = deferred<void>();
    const started: number[] = [];
    const first = queue.run(async () => {
      started.push(1);
      await release.promise;
    });
    const second = queue.run(async () => {
      started.push(2);
    });
    const third = queue.run(async () => {
      started.push(3);
    });

    await vi.waitFor(() => expect(started).toEqual([1]));
    release.resolve();
    await Promise.all([first, second, third]);
    expect(started).toEqual([1, 2, 3]);
  });

  // 【補足】待機中のタスクが AbortController で中断されたら、開始されずにキューから除かれ、
  // 中断理由（ここでは 'deadline' エラー）で reject されることを検証する。
  // 期限切れのリクエストのために後から無駄な処理が走るのを防ぐ。
  it('removes an aborted queued task without starting it', async () => {
    const queue = createFifoTaskQueue(1);
    const release = deferred<void>();
    const controller = new AbortController();
    let started = false;
    const first = queue.run(async () => await release.promise);
    const queued = queue.run(
      async () => {
        started = true;
      },
      { signal: controller.signal },
    );

    controller.abort(new Error('deadline'));
    await expect(queued).rejects.toThrow('deadline');
    release.resolve();
    await first;
    expect(started).toBe(false);
  });

  // 【補足】すでに実行中のタスクは、abort されても（シグナルを無視する「非協調的」なタスクの場合）
  // 実際に完了するまで実行枠を保持し続けることを検証する。abort だけで枠を返すと、
  // 裏で前のタスクがまだ動いているのに次のタスクが始まり、同時実行数の上限が破られてしまう。
  // 20ms 待っても 2 件目が始まらないことで確認している。
  it('holds an active slot until a non-cooperative task settles', async () => {
    const queue = createFifoTaskQueue(1);
    const controller = new AbortController();
    const release = deferred<void>();
    let secondStarted = false;
    const first = queue.run(async () => await release.promise, {
      signal: controller.signal,
    });
    const second = queue.run(async () => {
      secondStarted = true;
    });

    controller.abort(new Error('deadline'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(secondStarted).toBe(false);
    release.resolve();
    await Promise.all([first, second]);
    expect(secondStarted).toBe(true);
  });

  // 【補足】runUntilReleased では、タスクが release() を呼んだ時点で（後処理の完了前でも）
  // 枠が解放され、次のタスクが始まれることを検証する。release() を 2 回呼んでも
  // 二重解放にならない（冪等である）ことも併せて確認している。
  it('can release a slot before post-commit work settles', async () => {
    const queue = createFifoTaskQueue(1);
    const finishPostCommit = deferred<void>();
    let secondStarted = false;
    const first = queue.runUntilReleased(async (release) => {
      release();
      release();
      await finishPostCommit.promise;
    });
    const second = queue.run(async () => {
      secondStarted = true;
    });

    await vi.waitFor(() => expect(secondStarted).toBe(true));
    finishPostCommit.resolve();
    await Promise.all([first, second]);
  });

  // 【補足】runUntilReleased のタスクが release() を呼ぶ前に例外で失敗しても、
  // 枠が確実に解放され（リークせず）、後続タスクが実行されることを検証する。
  it('releases an early-release task when it rejects before release', async () => {
    const queue = createFifoTaskQueue(1);
    let secondStarted = false;
    const first = queue.runUntilReleased(async () => {
      throw new Error('commit failed');
    });
    const second = queue.run(async () => {
      secondStarted = true;
    });

    await expect(first).rejects.toThrow('commit failed');
    await second;
    expect(secondStarted).toBe(true);
  });

  // 【補足】onStart フックは投入時ではなく、実際に実行枠を得て開始する時にだけ呼ばれることを検証する。
  // vi.fn() は呼び出し回数などを記録するモック関数（Mockito の mock に相当）。
  it('calls onStart only when the task acquires a slot', async () => {
    const queue = createFifoTaskQueue(1);
    const release = deferred<void>();
    const onStart = vi.fn();
    const first = queue.run(async () => await release.promise);
    const second = queue.run(async () => undefined, { onStart });

    expect(onStart).not.toHaveBeenCalled();
    release.resolve();
    await Promise.all([first, second]);
    expect(onStart).toHaveBeenCalledOnce();
  });

  // 【補足】onStart が例外を投げた場合、そのタスクは reject されつつ枠は解放され、
  // 後続タスクがデッドロックせずに実行されることを検証する。
  it('releases the slot when onStart throws', async () => {
    const queue = createFifoTaskQueue(1);
    let secondStarted = false;
    const first = queue.run(async () => undefined, {
      onStart: () => {
        throw new Error('start failed');
      },
    });
    const second = queue.run(async () => {
      secondStarted = true;
    });

    await expect(first).rejects.toThrow('start failed');
    await second;
    expect(secondStarted).toBe(true);
  });
});
