/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isInternalTask,
  runLogger,
  type TaskListItem,
  type TaskStore,
} from '@qwen-code/core';

// 【補足】このファイルの役割: エージェントのタスク一覧（TaskStore、ディスク上のタスクファイル群）を監視し、
// 画面下部の「タスクトレイ（task tray）」に表示するためのスナップショットを提供する外部ストア。
// 主な利用箇所: ui/components/messages/Todo.tsx の TodoTray が getTaskTrayStore(config.getTaskStore()) を
// useSyncExternalStore で購読する（タスク機能が無効なら emptyTaskTrayStore を使う）。
// 変更の検知には 3 つの経路を併用する:
//  1. taskStore.onDidChange: 同じプロセス内でのタスク変更イベント。
//  2. taskStore.watch: タスクディレクトリのファイル監視（fs.watch）。別プロセスによる変更も拾う。
//  3. ウォッチドッグ（watchdog）タイマー: 未完了タスクがある間や監視に失敗したときの 5 秒ごとの再読込。
// さらに、表示中のタスクがすべて完了したら 5 秒後に完了済みタスクを自動で消去する。
// 購読者が 0 人になると監視とタイマーをすべて止める（subscribe / stop）。

// 【補足】連続した変更通知をまとめるための待ち時間（デバウンス、debounce）。50ms 以内の通知は 1 回の再読込にまとめる。
const CHANGE_DEBOUNCE_MS = 50;
// 【補足】ファイル監視が取りこぼした場合に備えた定期再読込の間隔。
const WATCHDOG_INTERVAL_MS = 5_000;
// 【補足】すべて完了してから完了済みタスクを消去するまでの待ち時間（完了状態を少しの間見せるため）。
const COMPLETED_TASK_CLEANUP_DELAY_MS = 5_000;
// 【補足】空配列を共有の凍結（freeze）オブジェクトにしておき、「空」のときは常に同じ参照を返す。
// useSyncExternalStore は参照が変わると再描画するため、毎回 [] を作ると無駄な再描画が起きる。
const EMPTY_TASKS: readonly TaskListItem[] = Object.freeze([]);

// 【補足】Node.js のタイマーは unref() すると「このタイマーだけのためにプロセスを生かし続けない」状態になる。
// CLI 終了時にタスクトレイのタイマーが終了を妨げないようにする。ブラウザ等では setTimeout が数値を返すため型を確認している。
function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object' && 'unref' in timer) {
    timer.unref();
  }
}

function arraysEqual(left: readonly string[], right: readonly string[]) {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

// 【補足】表示に関係する項目を 1 件ずつ比較し、前回と同じなら再描画（通知）を省くための等価判定。
function taskTraySnapshotsEqual(
  left: readonly TaskListItem[],
  right: readonly TaskListItem[],
): boolean {
  return (
    left.length === right.length &&
    left.every((task, index) => {
      const candidate = right[index];
      return (
        candidate !== undefined &&
        task.id === candidate.id &&
        task.subject === candidate.subject &&
        task.description === candidate.description &&
        task.activeForm === candidate.activeForm &&
        task.owner === candidate.owner &&
        task.status === candidate.status &&
        arraysEqual(task.blocks, candidate.blocks) &&
        arraysEqual(task.blockedBy, candidate.blockedBy)
      );
    })
  );
}

export class TaskTrayStore {
  private readonly listeners = new Set<() => void>();
  // 【補足】操作名（watch / refresh / cleanup）→ 直近のエラーメッセージ。同じエラーを繰り返しログに出さないために使う。
  private readonly backgroundErrors = new Map<string, string>();
  private snapshot: readonly TaskListItem[] = EMPTY_TASKS;
  // 【補足】購読者がいて監視中かどうか。
  private active = false;
  // 【補足】start/stop のたびに増える世代番号。非同期処理（watch や listTasks）の完了時に、
  // 開始時の世代と比べて古ければ結果を捨てる。stop 後や再 start 後に古い処理が状態を壊さないための仕組み。
  private generation = 0;
  // 【補足】refresh() が実行中か、および実行中に再読込の要求が来たか。
  // 同時に複数の listTasks を走らせず、要求があれば実行後にもう一度読み直す（単一実行 + 再実行フラグ）。
  private refreshRunning = false;
  private refreshRequested = false;
  // 【補足】ファイル監視の開始に失敗したか。失敗中はウォッチドッグで定期的に再読込する。
  private watchFailed = false;
  private stopLocalChanges: (() => void) | undefined;
  private stopWatching: (() => void) | undefined;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private watchdogTimer: ReturnType<typeof setTimeout> | undefined;
  private cleanupTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly taskStore: TaskStore) {}

  readonly getSnapshot = (): readonly TaskListItem[] => this.snapshot;

  // 【補足】最初の購読者が来たら監視を開始し、最後の購読者が抜けたら停止する（参照カウント的な遅延開始）。
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (!this.active) {
      this.start();
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.stop();
      }
    };
  };

  // 【補足】監視を開始する。onDidChange は同期的に登録できるが、watch は非同期（ディレクトリ作成を待つ）なので、
  // 完了時点で stop 済みや世代違いならすぐに監視を閉じる。失敗したら watchFailed を立ててウォッチドッグに頼る。
  // 最後に初回の読み込みを要求する。
  private start(): void {
    this.active = true;
    const generation = ++this.generation;
    this.stopLocalChanges = this.taskStore.onDidChange(() => {
      this.scheduleRefresh();
    });
    void this.taskStore
      .watch(() => {
        this.scheduleRefresh();
      })
      .then((stop) => {
        this.clearBackgroundError('watch');
        if (!this.active || generation !== this.generation) {
          stop();
          return;
        }
        this.watchFailed = false;
        this.stopWatching = stop;
      })
      .catch((error: unknown) => {
        if (!this.active || generation !== this.generation) {
          return;
        }
        this.watchFailed = true;
        this.recordBackgroundError('watch', error);
        this.scheduleWatchdog(true);
      });
    this.requestRefresh();
  }

  private stop(): void {
    this.active = false;
    this.generation += 1;
    this.refreshRequested = false;
    this.clearTimer('debounce');
    this.clearTimer('watchdog');
    this.clearTimer('cleanup');
    this.stopLocalChanges?.();
    this.stopLocalChanges = undefined;
    this.stopWatching?.();
    this.stopWatching = undefined;
  }

  // 【補足】`${timer}Timer` as const はテンプレートリテラル型で 'debounceTimer' | 'watchdogTimer' | 'cleanupTimer'
  // のいずれかになり、this[key] で対応するフィールドを型安全に読み書きできる。
  private clearTimer(
    timer: 'debounce' | 'watchdog' | 'cleanup',
  ): void {
    const key = `${timer}Timer` as const;
    const handle = this[key];
    if (handle) {
      clearTimeout(handle);
      this[key] = undefined;
    }
  }

  private scheduleRefresh(): void {
    if (!this.active) {
      return;
    }
    this.clearTimer('debounce');
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      this.requestRefresh();
    }, CHANGE_DEBOUNCE_MS);
    unrefTimer(this.debounceTimer);
  }

  // 【補足】再読込を要求する。すでに refresh() 実行中ならフラグを立てるだけで、実行中のループが拾う。
  private requestRefresh(): void {
    this.refreshRequested = true;
    if (this.refreshRunning) {
      return;
    }
    void this.refresh(this.generation);
  }

  // 【補足】タスク一覧を読み直してスナップショットを更新する。処理の流れ:
  //  1. 要求フラグを下ろしてから listTasks() で全タスクを読む。
  //  2. 読んでいる間に停止・世代変更・新たな要求があれば、この結果は使わずループを続ける（または抜ける）。
  //  3. 内部用タスク（metadata._internal）を除いたものを表示対象にする。
  //  4. 完了済みの自動消去と、ウォッチドッグの要否を更新する（未完了タスクがある間は定期再読込を続ける）。
  //  5. 前回と内容が違うときだけスナップショットを差し替えて通知する。
  // 例外時はログを残し、ウォッチドッグで 5 秒後に再試行する。
  private async refresh(generation: number): Promise<void> {
    this.refreshRunning = true;
    try {
      while (
        this.refreshRequested &&
        this.active &&
        generation === this.generation
      ) {
        this.refreshRequested = false;
        const allTasks = await this.taskStore.listTasks();
        if (
          !this.active ||
          generation !== this.generation ||
          this.refreshRequested
        ) {
          continue;
        }

        this.clearBackgroundError('refresh');
        const visibleTasks = allTasks.filter((task) => !isInternalTask(task));
        this.updateCleanupSchedule(allTasks, visibleTasks);
        this.scheduleWatchdog(
          this.watchFailed ||
            allTasks.some((task) => task.status !== 'completed'),
        );
        if (!taskTraySnapshotsEqual(this.snapshot, visibleTasks)) {
          this.snapshot =
            visibleTasks.length === 0 ? EMPTY_TASKS : visibleTasks;
          this.emitChange();
        }
      }
    } catch (error) {
      this.refreshRequested = false;
      if (this.active && generation === this.generation) {
        this.recordBackgroundError('refresh', error);
        this.scheduleWatchdog(true);
      }
    } finally {
      this.refreshRunning = false;
      if (this.refreshRequested && this.active) {
        this.requestRefresh();
      }
    }
  }

  // 【補足】needed が true なら 5 秒後の再読込を 1 回予約する（refresh のたびに予約し直すので実質的に定期実行になる）。
  private scheduleWatchdog(needed: boolean): void {
    this.clearTimer('watchdog');
    if (!this.active || !needed) {
      return;
    }
    this.watchdogTimer = setTimeout(() => {
      this.watchdogTimer = undefined;
      this.requestRefresh();
    }, WATCHDOG_INTERVAL_MS);
    unrefTimer(this.watchdogTimer);
  }

  // 【補足】表示中のタスクがあり、かつ（内部タスクも含め）全タスクが完了済みなら、5 秒後に
  // clearCompletedTasks() で完了済みタスクを消去するタイマーを設定する。条件を外れたら予約を取り消す。
  // すでに予約済みなら設定し直さない（タイマーが延長され続けるのを防ぐ）。
  private updateCleanupSchedule(
    allTasks: readonly TaskListItem[],
    visibleTasks: readonly TaskListItem[],
  ): void {
    const shouldSchedule =
      visibleTasks.length > 0 &&
      allTasks.every((task) => task.status === 'completed');
    if (!shouldSchedule) {
      this.clearTimer('cleanup');
      return;
    }
    if (this.cleanupTimer) {
      return;
    }
    this.cleanupTimer = setTimeout(() => {
      this.cleanupTimer = undefined;
      void this.taskStore
        .clearCompletedTasks()
        .then(() => {
          this.clearBackgroundError('cleanup');
          this.requestRefresh();
        })
        .catch((error: unknown) => {
          this.recordBackgroundError('cleanup', error);
          // Re-read the task set before retrying. If every visible task is
          // still completed, updateCleanupSchedule() installs a fresh
          // five-second timer; if the task set changed, cleanup stays off.
          // 再試行前にタスク集合を読み直す。
          // 表示中のタスクが依然としてすべて完了済みなら、updateCleanupSchedule() が新しい 5 秒のタイマーを設定する。
          // タスク集合が変わったら消去は行わない。
          this.requestRefresh();
        });
    }, COMPLETED_TASK_CLEANUP_DELAY_MS);
    unrefTimer(this.cleanupTimer);
  }

  private emitChange(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private recordBackgroundError(operation: string, error: unknown): void {
    const message =
      error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    if (this.backgroundErrors.get(operation) === message) {
      return;
    }
    this.backgroundErrors.set(operation, message);
    runLogger.warn(`[TaskTray] ${operation} failed: ${message}`);
  }

  private clearBackgroundError(operation: string): void {
    this.backgroundErrors.delete(operation);
  }
}

// 【補足】TaskStore ごとに TaskTrayStore を 1 個だけ作って使い回すキャッシュ。
// WeakMap なので、TaskStore が不要になればエントリーもガベージコレクション（GC）の対象になる。
const taskTrayStores = new WeakMap<TaskStore, TaskTrayStore>();

export function getTaskTrayStore(taskStore: TaskStore): TaskTrayStore {
  const existing = taskTrayStores.get(taskStore);
  if (existing) {
    return existing;
  }
  const created = new TaskTrayStore(taskStore);
  taskTrayStores.set(taskStore, created);
  return created;
}

// 【補足】タスク機能が無効なときに使う、常に空を返す何もしないストア（Null Object パターン）。
// React のフックは条件付きで呼べないため、無効時もこれを useSyncExternalStore に渡す。
export const emptyTaskTrayStore = {
  getSnapshot: () => EMPTY_TASKS,
  subscribe: () => () => {},
};
