/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: cron スケジューラ（cron/cron-scheduler.ts）の単体テスト。
// 前半は純粋関数のテスト:
//   - isRecurringTaskAged: 繰り返しタスクが最大寿命（既定 7 日）を超えたか（超えたら自動削除の対象）
//   - buildMissedTaskNotification: CLI が止まっている間に実行時刻を過ぎた（取りこぼした）タスクをモデルへ知らせる文面
// 後半は createCronScheduler() のチェックループ（1 秒ごとに期限到来タスクを発火する）のテスト。
// ファイル読み書き（cron-tasks.js）とファイル監視（chokidar）をモックし、偽のタイマー（fake timers）で時間を進めて検証する。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
  isRecurringTaskAged,
  buildMissedTaskNotification,
} from './cron-scheduler.js';
import type { CronTask, SessionCronTaskStore } from './cron-tasks.js';

describe('cron-scheduler', () => {
  // -------------------------------------------------------------------------
  // isRecurringTaskAged
  // （isRecurringTaskAged: 繰り返しタスクが期限切れかどうか）
  // -------------------------------------------------------------------------
  describe('isRecurringTaskAged', () => {
    // 【補足】テスト用タスクを作るヘルパー。既定は 10 日前に作られた 5 分ごとの繰り返しタスク。
    // Partial<CronTask> で一部のフィールドだけ上書きできる（Java のビルダーの代わりにスプレッド構文 `...overrides` を使う）。
    const makeTask = (overrides: Partial<CronTask> = {}): CronTask => ({
      id: 'test-id',
      cron: '*/5 * * * *',
      prompt: 'test',
      createdAt: Date.now() - 10 * 24 * 60 * 60 * 1000, // 10 days ago （10 日前を表す）
      recurring: true,
      ...overrides,
    });

    it('returns true when recurring task exceeds maxAge', () => {
      const now = Date.now();
      const task = makeTask({
        createdAt: now - 8 * 24 * 60 * 60 * 1000, // 8 days ago （8 日前を表す）
      });
      const maxAge = 7 * 24 * 60 * 60 * 1000; // 7 days （7 日間を表す）
      expect(isRecurringTaskAged(task, now, maxAge)).toBe(true);
    });

    it('returns false when recurring task is within maxAge', () => {
      const now = Date.now();
      const task = makeTask({
        createdAt: now - 3 * 24 * 60 * 60 * 1000, // 3 days ago （3 日前を表す）
      });
      const maxAge = 7 * 24 * 60 * 60 * 1000;
      expect(isRecurringTaskAged(task, now, maxAge)).toBe(false);
    });

    // 【補足】permanent（永続）指定のタスクは、どれだけ古くても期限切れにならない。
    it('returns false for permanent tasks regardless of age', () => {
      const now = Date.now();
      const task = makeTask({
        createdAt: now - 100 * 24 * 60 * 60 * 1000, // 100 days ago （100 日前を表す）
        permanent: true,
      });
      const maxAge = 7 * 24 * 60 * 60 * 1000;
      expect(isRecurringTaskAged(task, now, maxAge)).toBe(false);
    });

    // 【補足】1 回限りのタスクは発火すれば削除されるので、寿命の概念が無く常に false。
    it('returns false for non-recurring tasks', () => {
      const now = Date.now();
      const task = makeTask({
        recurring: false,
        createdAt: now - 100 * 24 * 60 * 60 * 1000,
      });
      expect(isRecurringTaskAged(task, now, 7 * 24 * 60 * 60 * 1000)).toBe(
        false,
      );
    });

    // 【補足】maxAge 0 は「無制限」を意味し、期限切れにしない。
    it('returns false when maxAge is 0 (unlimited)', () => {
      const now = Date.now();
      const task = makeTask({
        createdAt: now - 365 * 24 * 60 * 60 * 1000,
      });
      expect(isRecurringTaskAged(task, now, 0)).toBe(false);
    });

    // 【補足】ちょうど境界（経過時間 === maxAge）は期限切れ扱い（>= 比較）であることを確認する。
    it('returns true at exact boundary (age === maxAge)', () => {
      const maxAge = 7 * 24 * 60 * 60 * 1000;
      const now = Date.now();
      const task = makeTask({ createdAt: now - maxAge });
      expect(isRecurringTaskAged(task, now, maxAge)).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // buildMissedTaskNotification
  // -------------------------------------------------------------------------
  // （buildMissedTaskNotification: 取りこぼしたタスクの通知文を作る）
  describe('buildMissedTaskNotification', () => {
    // 【補足】1 件なら単数形（'task was missed' / 'It has'）、複数なら複数形（'tasks were missed' / 'They have'）の文面になる。
    it('builds notification for a single missed task', () => {
      const tasks: CronTask[] = [
        {
          id: 'miss-1',
          cron: '0 9 * * *',
          prompt: 'Do the thing',
          createdAt: Date.now() - 60 * 60 * 1000,
        },
      ];
      const result = buildMissedTaskNotification(tasks);
      expect(result).toContain('task was missed');
      expect(result).toContain('Do the thing');
      expect(result).toContain('It has');
    });

    it('builds notification for multiple missed tasks', () => {
      const tasks: CronTask[] = [
        {
          id: 'miss-1',
          cron: '0 9 * * *',
          prompt: 'Task A',
          createdAt: Date.now() - 60 * 60 * 1000,
        },
        {
          id: 'miss-2',
          cron: '0 14 * * *',
          prompt: 'Task B',
          createdAt: Date.now() - 2 * 60 * 60 * 1000,
        },
      ];
      const result = buildMissedTaskNotification(tasks);
      expect(result).toContain('tasks were missed');
      expect(result).toContain('Task A');
      expect(result).toContain('Task B');
      expect(result).toContain('They have');
    });

    // 【補足】プロンプトにバッククォート 3 連（```）が含まれていても、それより長いフェンス（````）で囲んで
    // Markdown のコードブロックが途中で閉じないようにする（プロンプトの内容で通知文の構造が壊れるのを防ぐ）。
    it('escapes prompts containing backticks', () => {
      const tasks: CronTask[] = [
        {
          id: 'miss-bt',
          cron: '0 9 * * *',
          prompt: 'Run ```code``` block',
          createdAt: Date.now(),
        },
      ];
      const result = buildMissedTaskNotification(tasks);
      // Should use a fence longer than the longest backtick run in the prompt （プロンプト内で最も長いバッククォートの連続より長いフェンスを使うはず）
      expect(result).toContain('````');
    });

    // 【補足】通知文には cron 式の人間向け説明（'Every 5 minutes' など）が含まれる。
    it('includes human-readable cron description', () => {
      const tasks: CronTask[] = [
        {
          id: 'miss-hr',
          cron: '*/5 * * * *',
          prompt: 'check',
          createdAt: Date.now(),
        },
      ];
      const result = buildMissedTaskNotification(tasks);
      expect(result).toContain('Every 5 minutes');
    });
  });
});

// ---------------------------------------------------------------------------
// createCronScheduler - check loop
// ---------------------------------------------------------------------------
// （createCronScheduler のチェックループ）

// These tests need full control of the cron-tasks / chokidar deps. （これらのテストは cron-tasks / chokidar の依存を完全に制御する必要がある）
// 【補足】cron-tasks.js をまるごとモックする。ファイル I/O を行わず、各テストで戻り値を差し替えて状況を作る。
// jitteredNextCronRunMs / oneShotJitteredNextCronRunMs は「次回の発火予定時刻」を返す関数で、
// 既定は 1 分後（＝まだ発火しない）。テストでは過去の時刻を返させて「期限到来」を作る。
vi.mock('./cron-tasks.js', () => ({
  readCronTasks: vi.fn(async () => []),
  markCronTasksFired: vi.fn(async () => {}),
  // Default: nothing has a ceiling, so the budget gate is inert and these cases
  // exercise the firing paths they were written for. The gate has its own tests.
  //
  // 日本語
  // 既定ではどのタスクにも上限（予算）が無いので、予算ゲートは効かず、これらのケースは本来検証したい
  // 発火経路をそのまま通る。予算ゲートには専用のテストがある。
  checkCronBudget: vi.fn(() => null),
  removeCronTasks: vi.fn(async () => {}),
  findMissedTasks: vi.fn(() => []),
  getCronFilePath: vi.fn(() => '/fake/.qwen/scheduled_tasks.json'),
  hasCronTasksSync: vi.fn(() => false),
  jitteredNextCronRunMs: vi.fn(
    (_cron: string, fromMs: number, _id: string) => fromMs + 60_000,
  ),
  oneShotJitteredNextCronRunMs: vi.fn(
    (_cron: string, fromMs: number, _id: string) => fromMs + 60_000,
  ),
  DEFAULT_CRON_JITTER_CONFIG: {
    recurringFrac: 0.1,
    recurringCapMs: 15 * 60 * 1000,
    oneShotMaxMs: 90 * 1000,
    oneShotFloorMs: 0,
    oneShotMinuteMod: 30,
    recurringMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
  },
}));

// 【補足】ファイル監視ライブラリ chokidar のモック。watch() は on / close だけを持つダミーの監視オブジェクトを返す。
// mockReturnThis() で on(...).on(...) のメソッドチェーンが動くようにしている。
vi.mock('chokidar', () => {
  const mockWatcher = {
    on: vi.fn().mockReturnThis(),
    close: vi.fn(async () => {}),
  };
  return {
    default: { watch: vi.fn(() => mockWatcher) },
  };
});

describe('createCronScheduler - check loop', () => {
  // 【補足】`typeof import('./cron-scheduler.js').createCronScheduler` は「モジュールの関数の型」を取り出す型式。
  let createCronSchedulerFn: typeof import('./cron-scheduler.js').createCronScheduler;
  let cronTasksMock: {
    readCronTasks: ReturnType<typeof vi.fn>;
    markCronTasksFired: ReturnType<typeof vi.fn>;
    removeCronTasks: ReturnType<typeof vi.fn>;
    jitteredNextCronRunMs: ReturnType<typeof vi.fn>;
    oneShotJitteredNextCronRunMs: ReturnType<typeof vi.fn>;
  };

  // 【補足】各テストの前に偽のタイマーを有効にして時刻を固定し、モック済みモジュールを動的 import で取得する。
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-15T10:00:00.000Z'));

    const cronMod = await import('./cron-tasks.js');
    cronTasksMock = cronMod as unknown as typeof cronTasksMock;

    const schedulerMod = await import('./cron-scheduler.js');
    createCronSchedulerFn = schedulerMod.createCronScheduler;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // 【補足】テスト用タスク。既定は 2 分前に作られた 5 分ごとの繰り返しタスク。
  function makeTask(overrides: Partial<CronTask> = {}): CronTask {
    return {
      id: 'task-1',
      cron: '*/5 * * * *',
      prompt: 'do something',
      createdAt: Date.now() - 120_000,
      recurring: true,
      ...overrides,
    };
  }

  /**
   * A stand-in for the session's in-memory task store.
   *
   * The store moved off `cron-tasks` module state and onto the per-session
   * cron manager, so the scheduler now receives it as an option instead of
   * reading a global. This module is mocked wholesale above, which is why the
   * real class cannot be constructed here — the scheduler only ever calls these
   * two methods, so a shaped object is the whole contract.
   *
   * 日本語
   * セッションのメモリ上のタスクストア（セッション専用タスクの保存先）の代役。
   *
   * ストアは cron-tasks のモジュール状態から、セッションごとの cron マネージャーへ移された。そのため
   * スケジューラはグローバルを読むのではなく、オプションとして受け取るようになった。このモジュールは
   * 上でまるごとモックしているので本物のクラスはここで生成できない。スケジューラが呼ぶのは
   * この 2 つのメソッド（getAll / remove）だけなので、その形をしたオブジェクトで契約としては十分。
   */
  function fakeSessionStore(initial: CronTask[] = []): SessionCronTaskStore {
    let tasks = initial;
    return {
      getAll: () => tasks,
      remove: (ids: string[]) => {
        const idSet = new Set(ids);
        const before = tasks.length;
        tasks = tasks.filter((t) => !idSet.has(t.id));
        return before - tasks.length;
      },
    } as unknown as SessionCronTaskStore;
  }

  /** Flush microtasks including module-loader async ops. （モジュールローダーの非同期処理を含むマイクロタスクを流し切る） */
  const flushAsync = async () => {
    // vi.waitFor polls until the assertion passes, reliably flushing
    // enable()'s async chain (dynamic import + load).
    // vi.waitFor はアサーションが通るまで繰り返し確認するので、enable() の非同期チェーン
    // （動的 import + 読み込み）を確実に流し切れる。
    await vi.waitFor(() => {
      expect(cronTasksMock.readCronTasks).toHaveBeenCalled();
    });
  };

  /**
   * Helper: flush the async enable() chain and advance to the first check.
   *
   * 日本語
   * ヘルパー: 非同期の enable() チェーンを流し切り、最初のチェック（1 秒後の tick）まで時間を進める。
   */
  async function startAndAdvanceToFirstCheck(
    scheduler: ReturnType<typeof createCronSchedulerFn>,
  ) {
    scheduler.start();
    await flushAsync();
    await vi.advanceTimersByTimeAsync(1100);
  }

  // 【補足】読み込み中（isLoading=true。例: モデルが応答生成中）は、期限が来ていても発火しないことを確認する。
  // ユーザーの作業中に割り込まないため。
  it('does not fire when isLoading returns true', async () => {
    const task = makeTask();
    cronTasksMock.readCronTasks.mockResolvedValue([task]);
    cronTasksMock.jitteredNextCronRunMs.mockReturnValue(Date.now() - 1000);

    const onFire = vi.fn();
    const scheduler = createCronSchedulerFn({
      onFire,
      isLoading: () => true,
    });

    await startAndAdvanceToFirstCheck(scheduler);

    expect(onFire).not.toHaveBeenCalled();
    scheduler.stop();
  });

  // 【補足】読み込み中でなければ、期限到来のタスクを発火し onFire にプロンプトを渡す。
  it('fires due task when isLoading returns false', async () => {
    const task = makeTask();
    cronTasksMock.readCronTasks.mockResolvedValue([task]);
    cronTasksMock.jitteredNextCronRunMs.mockReturnValue(Date.now() - 1000);

    const onFire = vi.fn();
    const scheduler = createCronSchedulerFn({
      onFire,
      isLoading: () => false,
    });

    await startAndAdvanceToFirstCheck(scheduler);

    expect(onFire).toHaveBeenCalledWith('do something');
    scheduler.stop();
  });

  // 【補足】最初のチェック前に stop() すれば、時間が進んでも発火しない。
  it('stop() prevents further fires', async () => {
    const task = makeTask();
    cronTasksMock.readCronTasks.mockResolvedValue([task]);
    cronTasksMock.jitteredNextCronRunMs.mockReturnValue(Date.now() - 1000);

    const onFire = vi.fn();
    const scheduler = createCronSchedulerFn({
      onFire,
      isLoading: () => false,
    });
    scheduler.start();

    // Let enable() complete （enable() の完了を待つ）
    await flushAsync();

    // Stop before first check fires （最初のチェックが走る前に停止する）
    scheduler.stop();

    await vi.advanceTimersByTimeAsync(5000);
    expect(onFire).not.toHaveBeenCalled();
  });

  // 【補足】同じ tick で期限が来ている複数タスクはまとめて全部発火する。
  it('fires all due tasks in a single tick (batch)', async () => {
    const taskA = makeTask({ id: 'a', prompt: 'task-a' });
    const taskB = makeTask({ id: 'b', prompt: 'task-b' });
    const taskC = makeTask({ id: 'c', prompt: 'task-c' });

    cronTasksMock.readCronTasks.mockResolvedValue([taskA, taskB, taskC]);
    cronTasksMock.jitteredNextCronRunMs.mockReturnValue(Date.now() - 1000);

    const onFire = vi.fn();
    const scheduler = createCronSchedulerFn({
      onFire,
      isLoading: () => false,
    });

    await startAndAdvanceToFirstCheck(scheduler);

    expect(onFire).toHaveBeenCalledTimes(3);
    expect(onFire).toHaveBeenCalledWith('task-a');
    expect(onFire).toHaveBeenCalledWith('task-b');
    expect(onFire).toHaveBeenCalledWith('task-c');
    scheduler.stop();
  });

  // 【補足】繰り返しタスクは発火後に次回時刻が再計算され（未来になる）、次の tick では発火しない。
  it('recurring task gets nextFireAt recalculated after fire', async () => {
    const baseTime = Date.now();
    const task = makeTask({ id: 'rec-1', recurring: true });
    cronTasksMock.readCronTasks.mockResolvedValue([task]);

    // First call: task is due immediately （初回呼び出し: タスクはすぐに期限到来）
    let callCount = 0;
    cronTasksMock.jitteredNextCronRunMs.mockImplementation(
      (_cron: string, fromMs: number, _id: string) => {
        callCount++;
        if (callCount === 1) {
          // First sight: due in the past （初めて見たとき: 期限は過去）
          return baseTime - 1000;
        }
        // After fire: reschedule 5 minutes from now （発火後: 今から 5 分後に再スケジュール）
        return fromMs + 300_000;
      },
    );

    const onFire = vi.fn();
    const scheduler = createCronSchedulerFn({
      onFire,
      isLoading: () => false,
    });

    await startAndAdvanceToFirstCheck(scheduler);

    // Should fire once （1 回発火するはず）
    expect(onFire).toHaveBeenCalledTimes(1);

    // After fire, nextFireAt should be recalculated (future), so second tick doesn't fire （発火後は nextFireAt が未来に再計算されるので、2 回目の tick では発火しないはず）
    onFire.mockClear();
    await vi.advanceTimersByTimeAsync(1100);
    expect(onFire).not.toHaveBeenCalled();

    scheduler.stop();
  });

  // 【補足】1 回限りのタスクは発火後にファイルから削除される（removeCronTasks が呼ばれる）。
  it('one-shot task is removed after fire', async () => {
    const task = makeTask({ id: 'oneshot-1', recurring: false });
    cronTasksMock.readCronTasks.mockResolvedValue([task]);
    cronTasksMock.oneShotJitteredNextCronRunMs.mockReturnValue(
      Date.now() - 1000,
    );

    const onFire = vi.fn();
    const scheduler = createCronSchedulerFn({
      onFire,
      isLoading: () => false,
    });

    await startAndAdvanceToFirstCheck(scheduler);

    expect(onFire).toHaveBeenCalledTimes(1);
    expect(cronTasksMock.removeCronTasks).toHaveBeenCalledWith(
      ['oneshot-1'],
      undefined,
    );
    scheduler.stop();
  });

  // 【補足】発火処理中（inFlight。ファイル削除の完了待ち）のタスクは、次の tick で再度発火しない（二重発火防止）。
  it('tasks already inFlight are not fired again', async () => {
    const task = makeTask({ id: 'inflight-1', recurring: false });
    cronTasksMock.readCronTasks.mockResolvedValue([task]);
    cronTasksMock.oneShotJitteredNextCronRunMs.mockReturnValue(
      Date.now() - 1000,
    );
    // Make removeCronTasks hang so inFlight stays set （removeCronTasks を完了させず、inFlight が設定されたままにする）
    cronTasksMock.removeCronTasks.mockReturnValue(new Promise(() => {}));

    const onFire = vi.fn();
    const scheduler = createCronSchedulerFn({
      onFire,
      isLoading: () => false,
    });

    await startAndAdvanceToFirstCheck(scheduler);

    // First tick should have fired （最初の tick では発火しているはず）
    expect(onFire).toHaveBeenCalledTimes(1);

    // Second tick should NOT fire again because removeCronTasks hasn't resolved
    // (task is still inFlight)
    // （訳）removeCronTasks がまだ完了していない（タスクはまだ inFlight）ので、2 回目の tick では再発火しないはず。
    onFire.mockClear();
    cronTasksMock.oneShotJitteredNextCronRunMs.mockReturnValue(
      Date.now() - 1000,
    );
    await vi.advanceTimersByTimeAsync(1100);
    expect(onFire).not.toHaveBeenCalled();

    scheduler.stop();
  });

  // 【補足】所有権フィルター（filter オプション）のテスト。ファイル（.qwen/scheduled_tasks.json）に保存された
  // タスクは複数のセッションから見えるため、自分のセッションが作ったものだけを発火させる必要がある。
  // セッション専用タスク（isSession=true）はそもそも自セッションのメモリにしか無いので常に発火対象。
  describe('ownership filter (isSession-aware)', () => {
    /**
     * The production ownership gate from CronManager. Mirrored here so
     * the four branches are locked down independent of the manager wiring.
     *
     * 日本語
     * CronManager（cron/cronManager.ts）にある本番の所有権判定と同じもの。ここに写しておくことで、
     * マネージャーの配線とは独立に 4 つの分岐を固定（回帰防止）できる。
     */
    const ownershipFilter =
      (mySessionId: string) => (t: CronTask, isSession: boolean) =>
        isSession ? true : t.createdBySessionId === mySessionId;

    // 【補足】自セッションが作ったファイルタスクは発火する。
    it('fires a file-backed task owned by this session', async () => {
      cronTasksMock.readCronTasks.mockResolvedValue([
        makeTask({ createdBySessionId: 'ses-mine' }),
      ]);
      cronTasksMock.jitteredNextCronRunMs.mockReturnValue(Date.now() - 1000);

      const onFire = vi.fn();
      const scheduler = createCronSchedulerFn({
        onFire,
        isLoading: () => false,
        filter: ownershipFilter('ses-mine'),
      });
      await startAndAdvanceToFirstCheck(scheduler);

      expect(onFire).toHaveBeenCalledTimes(1);
      scheduler.stop();
    });

    // 【補足】他のセッションが作ったファイルタスクは発火しない。
    it('does NOT fire a file-backed task owned by another session', async () => {
      cronTasksMock.readCronTasks.mockResolvedValue([
        makeTask({ createdBySessionId: 'ses-other' }),
      ]);
      cronTasksMock.jitteredNextCronRunMs.mockReturnValue(Date.now() - 1000);

      const onFire = vi.fn();
      const scheduler = createCronSchedulerFn({
        onFire,
        isLoading: () => false,
        filter: ownershipFilter('ses-mine'),
      });
      await startAndAdvanceToFirstCheck(scheduler);

      expect(onFire).not.toHaveBeenCalled();
      scheduler.stop();
    });

    // 【補足】所有者情報の無い古い形式のファイルタスクも発火しない（回帰テスト）。
    it('does NOT fire a legacy file-backed task with no owner (regression: durable flag is absent on read)', async () => {
      // readCronTasks never restores `durable`, so a filter keyed on it would
      // wrongly let legacy tasks through. The gate must key on isSession.
      // （訳）readCronTasks は `durable` フラグを復元しないので、それを条件にしたフィルターでは
      // 古いタスクを誤って通してしまう。判定は isSession を条件にしなければならない。
      cronTasksMock.readCronTasks.mockResolvedValue([makeTask()]);
      cronTasksMock.jitteredNextCronRunMs.mockReturnValue(Date.now() - 1000);

      const onFire = vi.fn();
      const scheduler = createCronSchedulerFn({
        onFire,
        isLoading: () => false,
        filter: ownershipFilter('ses-mine'),
      });
      await startAndAdvanceToFirstCheck(scheduler);

      expect(onFire).not.toHaveBeenCalled();
      scheduler.stop();
    });

    // 【補足】セッション専用タスクは所有者情報が無くても発火する（自セッションのメモリにしか存在しないため）。
    it('fires a session-only task even though it carries no owner', async () => {
      cronTasksMock.readCronTasks.mockResolvedValue([]);
      cronTasksMock.jitteredNextCronRunMs.mockReturnValue(Date.now() - 1000);

      const onFire = vi.fn();
      const scheduler = createCronSchedulerFn({
        onFire,
        isLoading: () => false,
        filter: ownershipFilter('ses-mine'),
        sessionTasks: fakeSessionStore([makeTask({ id: 'sess-task' })]),
      });
      await startAndAdvanceToFirstCheck(scheduler);

      expect(onFire).toHaveBeenCalledTimes(1);
      scheduler.stop();
    });
  });
});
