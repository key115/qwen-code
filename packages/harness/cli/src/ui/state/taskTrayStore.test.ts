/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ui/state/taskTrayStore.ts の TaskTrayStore のテスト。
// TaskTrayStore は core の TaskStore（エージェントが作る TODO/タスク一覧の永続化層）を監視し、
// 画面下部のタスクトレイ（ui/components/messages/Todo.tsx）に表示するスナップショットを提供する。
// 更新のきっかけは 3 つ: (1) 同一プロセス内の変更通知 onDidChange、(2) ファイル監視 watch、
// (3) 未完了タスクがある間の 5 秒ごとのウォッチドッグ（watchdog）再読込。
// TaskStore は必要なメソッドだけ持つオブジェクトを `as unknown as TaskStore` で型を合わせたモックにしている。
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  TaskListItem,
  TaskStore,
} from '@qwen-code/core';
import { TaskTrayStore } from './taskTrayStore.js';

// 【補足】実行中（in_progress）のタスク 1 件を作るテスト用データ。
function runningTask(): TaskListItem {
  return {
    id: '1',
    subject: 'Run checks',
    description: '',
    status: 'in_progress',
    blocks: [],
    blockedBy: [],
  };
}

// 【補足】スプレッド構文 `{ ...obj, status }` で runningTask をコピーし status だけ completed に変えたもの。
function completedTask(): TaskListItem {
  return { ...runningTask(), status: 'completed' };
}

describe('TaskTrayStore', () => {
  // 【補足】一部のテストで vi.useFakeTimers()（偽の時計）を使うので、毎回本物のタイマーに戻して他テストへの影響を防ぐ。
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】デバウンスとウォッチドッグの時間を偽タイマーで厳密に検証する:
  // 1. 購読開始直後に 1 回読込。
  // 2. 変更通知が 3 回続いても 50ms 経つまで読まず、50ms で 1 回だけ読む（デバウンス）。
  // 3. 実行中タスクがあるので、さらに 5 秒後にウォッチドッグで再読込。
  // 4. 購読解除（dispose）後はタイマーが止まり、もう読まない。
  // advanceTimersByTimeAsync は偽の時計を進めつつ、その間の Promise も処理する。
  it('debounces change signals and uses a five-second active-task watchdog', async () => {
    vi.useFakeTimers();
    let notifyLocalChange: (() => void) | undefined;
    let notifyFileChange: (() => void) | undefined;
    const store = {
      listTasks: vi.fn().mockResolvedValue([runningTask()]),
      onDidChange: vi.fn((listener: () => void) => {
        notifyLocalChange = listener;
        return vi.fn();
      }),
      watch: vi.fn(async (listener: () => void) => {
        notifyFileChange = listener;
        return vi.fn();
      }),
      clearCompletedTasks: vi.fn(),
    } as unknown as TaskStore;
    const taskTrayStore = new TaskTrayStore(store);
    const dispose = taskTrayStore.subscribe(vi.fn());

    await vi.advanceTimersByTimeAsync(0);
    expect(store.listTasks).toHaveBeenCalledTimes(1);

    notifyLocalChange?.();
    notifyFileChange?.();
    notifyLocalChange?.();
    await vi.advanceTimersByTimeAsync(49);
    expect(store.listTasks).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(store.listTasks).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(store.listTasks).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(store.listTasks).toHaveBeenCalledTimes(3);

    dispose();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(store.listTasks).toHaveBeenCalledTimes(3);
  });

  // 【補足】metadata だけが変わってもトレイ表示には影響しないので、新しいスナップショットを作らず通知もしない（無駄な再描画を防ぐ）。
  it('does not publish a new snapshot for metadata-only changes', async () => {
    let notifyLocalChange: (() => void) | undefined;
    const first = runningTask();
    const second = { ...first, metadata: { source: 'agent' } };
    const store = {
      listTasks: vi
        .fn()
        .mockResolvedValueOnce([first])
        .mockResolvedValueOnce([second]),
      onDidChange: vi.fn((listener: () => void) => {
        notifyLocalChange = listener;
        return vi.fn();
      }),
      watch: vi.fn().mockResolvedValue(vi.fn()),
      clearCompletedTasks: vi.fn(),
    } as unknown as TaskStore;
    const listener = vi.fn();
    const taskTrayStore = new TaskTrayStore(store);
    const dispose = taskTrayStore.subscribe(listener);

    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
    const initialSnapshot = taskTrayStore.getSnapshot();
    notifyLocalChange?.();
    await vi.waitFor(() => expect(store.listTasks).toHaveBeenCalledTimes(2));

    expect(listener).toHaveBeenCalledTimes(1);
    expect(taskTrayStore.getSnapshot()).toBe(initialSnapshot);
    dispose();
  });

  // 【補足】タスクが空でファイル監視も動いている場合は、ポーリング（定期読込）をしない。60 秒進めても初回の 1 回だけ。
  it('does not poll an empty task list while file watching is available', async () => {
    vi.useFakeTimers();
    const store = {
      listTasks: vi.fn().mockResolvedValue([]),
      onDidChange: vi.fn().mockReturnValue(vi.fn()),
      watch: vi.fn().mockResolvedValue(vi.fn()),
      clearCompletedTasks: vi.fn(),
    } as unknown as TaskStore;
    const taskTrayStore = new TaskTrayStore(store);
    const dispose = taskTrayStore.subscribe(vi.fn());

    await vi.advanceTimersByTimeAsync(60_000);

    expect(store.listTasks).toHaveBeenCalledTimes(1);
    dispose();
  });

  // 【補足】全タスクが完了したら、5 秒後に永続化されたタスク一覧を clearCompletedTasks で消し、トレイも空になる。
  // 完了直後にすぐ消すとユーザーが完了状態を確認できないので猶予を置いている。
  it('clears the persisted task list five seconds after all tasks complete', async () => {
    vi.useFakeTimers();
    let persistedTasks: TaskListItem[] = [completedTask()];
    const clearCompletedTasks = vi.fn(async () => {
      persistedTasks = [];
      return 1;
    });
    const store = {
      listTasks: vi.fn(async () => persistedTasks),
      onDidChange: vi.fn().mockReturnValue(vi.fn()),
      watch: vi.fn().mockResolvedValue(vi.fn()),
      clearCompletedTasks,
    } as unknown as TaskStore;
    const taskTrayStore = new TaskTrayStore(store);
    const dispose = taskTrayStore.subscribe(vi.fn());

    await vi.advanceTimersByTimeAsync(4_999);
    expect(clearCompletedTasks).not.toHaveBeenCalled();
    expect(taskTrayStore.getSnapshot()).toEqual([completedTask()]);

    await vi.advanceTimersByTimeAsync(1);
    expect(clearCompletedTasks).toHaveBeenCalledTimes(1);
    expect(taskTrayStore.getSnapshot()).toEqual([]);
    dispose();
  });

  // 【補足】完了タスクの削除が失敗（例: 一時的なファイル I/O エラー）しても、5 秒後にもう一度試してトレイを片付けること。
  it('retries completed task cleanup after a failure', async () => {
    vi.useFakeTimers();
    let persistedTasks: TaskListItem[] = [completedTask()];
    const clearCompletedTasks = vi
      .fn<() => Promise<number>>()
      .mockRejectedValueOnce(new Error('temporary cleanup failure'))
      .mockImplementationOnce(async () => {
        persistedTasks = [];
        return 1;
      });
    const store = {
      listTasks: vi.fn(async () => persistedTasks),
      onDidChange: vi.fn().mockReturnValue(vi.fn()),
      watch: vi.fn().mockResolvedValue(vi.fn()),
      clearCompletedTasks,
    } as unknown as TaskStore;
    const taskTrayStore = new TaskTrayStore(store);
    const dispose = taskTrayStore.subscribe(vi.fn());

    await vi.advanceTimersByTimeAsync(5_000);
    expect(clearCompletedTasks).toHaveBeenCalledTimes(1);
    expect(taskTrayStore.getSnapshot()).toEqual([completedTask()]);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(clearCompletedTasks).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(clearCompletedTasks).toHaveBeenCalledTimes(2);
    expect(taskTrayStore.getSnapshot()).toEqual([]);
    dispose();
  });

  // 【補足】購読を解除して再開（ストア再起動）した後に、古い読込の結果が遅れて届いても捨てること。
  // 古い結果で上書きすると、最新の一覧（'Current snapshot'）が古い内容（'Stale snapshot'）に戻ってしまう。
  it('discards a refresh that completes after the store restarts', async () => {
    let resolveStaleRefresh:
      | ((tasks: TaskListItem[]) => void)
      | undefined;
    const staleRefresh = new Promise<TaskListItem[]>((resolve) => {
      resolveStaleRefresh = resolve;
    });
    const store = {
      listTasks: vi
        .fn()
        .mockReturnValueOnce(staleRefresh)
        .mockResolvedValueOnce([
          {
            ...runningTask(),
            subject: 'Current snapshot',
          },
        ]),
      onDidChange: vi.fn().mockReturnValue(vi.fn()),
      watch: vi.fn().mockResolvedValue(vi.fn()),
      clearCompletedTasks: vi.fn(),
    } as unknown as TaskStore;
    const taskTrayStore = new TaskTrayStore(store);
    const disposeFirstSubscription = taskTrayStore.subscribe(vi.fn());
    disposeFirstSubscription();
    const currentListener = vi.fn();
    const disposeCurrentSubscription =
      taskTrayStore.subscribe(currentListener);

    resolveStaleRefresh?.([
      {
        ...runningTask(),
        subject: 'Stale snapshot',
      },
    ]);

    await vi.waitFor(() =>
      expect(store.listTasks).toHaveBeenCalledTimes(2),
    );
    await vi.waitFor(() => expect(currentListener).toHaveBeenCalledTimes(1));

    expect(taskTrayStore.getSnapshot()[0]?.subject).toBe('Current snapshot');
    disposeCurrentSubscription();
  });
});
