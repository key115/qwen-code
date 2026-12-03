/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * End-to-end integration tests for the cron module. Real fs (via tmpDir) +
 * real cron-tasks/cron-scheduler glue; only chokidar is mocked because it is
 * an environmental concern, not a behavioral one.
 *
 * 日本語
 * cron モジュールのエンドツーエンド（E2E）統合テスト。実際のファイルシステム（一時ディレクトリ tmpDir）と
 * 本物の cron-tasks / cron-scheduler の連携を使う。モックするのは chokidar（ファイル監視）だけで、
 * それは動作のロジックではなく実行環境に依存する部分だから。
 *
 * 【補足】このファイルの役割: cron-scheduler.test.ts が依存をすべてモックした単体テストなのに対し、
 * こちらは「タスクファイル（scheduled_tasks.json）に書く → スケジューラが読み込む → 発火 → ファイルへ書き戻す」
 * という一連の流れを実ファイルで検証する。偽のタイマー（fake timers）で時間を進めつつ、
 * 実ファイル I/O のコールバックを流すために setImmediate だけは本物のまま残す工夫をしている。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

// ---------------------------------------------------------------------------
// Mocks (hoisted so static-/dynamic-import paths share one capture object).
// ---------------------------------------------------------------------------
// （モック。静的 import と動的 import の両方の経路で 1 つの捕捉オブジェクトを共有するため、巻き上げ（hoist）している）

// 【補足】vi.hoisted は vi.mock と同じくファイル先頭に巻き上げられるので、モック工場関数から参照できる。
// chokidar の監視オブジェクトに登録された change / add / unlink ハンドラーをここに保存し、
// テストから手動で呼んで「ファイルが変更された」イベントを再現する。
const { watcherCapture } = vi.hoisted(() => ({
  watcherCapture: {
    changeHandler: null as null | (() => void),
    addHandler: null as null | (() => void),
    unlinkHandler: null as null | (() => void),
  },
}));

// 【補足】chokidar.watch() のモック。on(event, handler) で渡されたハンドラーを watcherCapture に記録し、
// メソッドチェーンのため自分自身（watcher）を返す。
vi.mock('chokidar', () => ({
  default: {
    watch: vi.fn(() => {
      const watcher: {
        on: (event: string, handler: () => void) => typeof watcher;
        close: () => Promise<void>;
      } = {
        on: vi.fn((event: string, handler: () => void) => {
          if (event === 'change') watcherCapture.changeHandler = handler;
          else if (event === 'add') watcherCapture.addHandler = handler;
          else if (event === 'unlink') watcherCapture.unlinkHandler = handler;
          return watcher;
        }),
        close: vi.fn().mockResolvedValue(undefined),
      };
      return watcher;
    }),
  },
}));

import { createCronScheduler } from './cron-scheduler.js';
import {
  readCronTasks,
  writeCronTasks,
  type CronTask,
} from './cron-tasks.js';
import { CronManager } from './cronManager.js';

/**
 * Create/list/clear now go through a cron manager: the in-memory store
 * belongs to a session, so there is no module-level function to call. Nothing
 * here starts the manager's own scheduler — the cases below build schedulers
 * directly and point them at `tmpDir`.
 *
 * 日本語
 * タスクの作成・一覧・削除は cron マネージャー経由で行うようになった。メモリ上のストアはセッションに属するので、
 * モジュールレベルの関数は存在しない。ここではマネージャー自身のスケジューラは起動しない。
 * 下のケースはスケジューラを直接作り、`tmpDir` を対象にする。
 */
const manager = new CronManager({ getSessionId: () => 'test-session' });
const addTask: CronManager['addTask'] = (...args) =>
  manager.addTask(...args);
const getSessionTasks = (): CronTask[] => manager.getSessionTasks();
const clearSessionTasks = (): void => manager.clearSessionTasks();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
// （ヘルパー）

/**
 * Yield to libuv so real fs callbacks (readCronTasks/writeCronTasks) can
 * complete even while setInterval/setTimeout are mocked. We deliberately
 * leave setImmediate real (see toFake list) for this purpose.
 *
 * The leading `await import('chokidar')` is a workaround for vitest's
 * fake-timer interaction with the scheduler's dynamic chokidar import:
 * forcing a fresh resolution here unblocks the scheduler's pending
 * `await import()` inside enable().
 *
 * 日本語
 * libuv（Node.js のイベントループを実装するライブラリ）に制御を譲り、setInterval / setTimeout をモックしている間も
 * 実ファイル I/O のコールバック（readCronTasks / writeCronTasks）が完了できるようにする。
 * この目的のために、setImmediate は意図的に本物のまま残している（toFake の一覧を参照）。
 *
 * 先頭の `await import('chokidar')` は、vitest の偽タイマーとスケジューラ内の chokidar 動的 import との
 * 相互作用に対する回避策。ここで改めて解決させることで、enable() 内で保留中の `await import()` が進む。
 */
async function flushAsync(): Promise<void> {
  await import('chokidar');
  for (let i = 0; i < 60; i++) {
    await new Promise(resolve => setImmediate(resolve));
    await Promise.resolve();
  }
}

/**
 * Block until the scheduler's `enable()` has finished registering its
 * chokidar watcher. The scheduler captures handlers via our chokidar mock
 * only after `await import()` settles, so a non-null `changeHandler` is the
 * most reliable readiness signal under fake timers.
 *
 * 日本語
 * スケジューラの `enable()` が chokidar の監視の登録を終えるまで待つ。スケジューラは `await import()` が
 * 完了した後にしかモック経由でハンドラーを登録しないので、偽タイマー下では `changeHandler` が null でなくなることが
 * 最も確実な「準備完了」の合図になる。最大 200 回試して駄目なら例外。
 */
async function waitForSchedulerReady(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (watcherCapture.changeHandler) {
      // Give load() one more round of microtasks to populate `tasks`. （load() がタスク一覧を埋められるよう、マイクロタスクをもう 1 巡させる）
      await flushAsync();
      return;
    }
    await import('chokidar');
    await new Promise(resolve => setImmediate(resolve));
    await Promise.resolve();
  }
  throw new Error('scheduler enable() did not complete in time');
}

/**
 * Advance the fake clock in 1s chunks, flushing real fs I/O between each
 * chunk. Required when the advance spans multiple check ticks: the scheduler
 * batches fs writes via fire-and-forget `void markCronTasksFired(...)`, and a
 * monolithic advance starves those writes — the resulting unfinished writes
 * leave `inFlight` set, which blocks every subsequent tick from firing.
 *
 * 日本語
 * 偽の時計を 1 秒刻みで進め、各刻みの間に実ファイル I/O を流す。複数のチェック tick にまたがって進める場合に必要。
 * スケジューラはファイル書き込みを `void markCronTasksFired(...)` の投げっぱなし（fire-and-forget）で行うため、
 * 一気に時間を進めるとその書き込みが実行される機会がなくなる。書き込みが終わらないと `inFlight`（処理中）が
 * 立ったままになり、以降のすべての tick で発火がブロックされてしまう。
 */
async function advanceChunked(totalMs: number): Promise<void> {
  let remaining = totalMs;
  while (remaining > 0) {
    const step = Math.min(remaining, 1000);
    await vi.advanceTimersByTimeAsync(step);
    await flushAsync();
    remaining -= step;
  }
}

describe('Cron Integration Tests', () => {
  let tmpDir: string;

  // 【補足】各テストの前に、一時ディレクトリの作成・セッションタスクの消去・捕捉ハンドラーのリセットを行い、
  // 時刻を 2026-05-20 10:00:30（UTC）に固定する。
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cron-integration-'));
    clearSessionTasks();
    watcherCapture.changeHandler = null;
    watcherCapture.addHandler = null;
    watcherCapture.unlinkHandler = null;
    // Keep setImmediate real so real fs callbacks still fire. （実ファイル I/O のコールバックが動くよう setImmediate は本物のまま残す）
    vi.useFakeTimers({
      toFake: [
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
        'Date',
      ],
    });
    vi.setSystemTime(new Date('2026-05-20T10:00:30Z'));
  });

  // 【補足】後片付け: 本物のタイマーに戻し、一時ディレクトリを削除する。
  afterEach(async () => {
    vi.useRealTimers();
    clearSessionTasks();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  // -------------------------------------------------------------------------
  // 1. recurring task: create on disk → scheduler fires → callback receives
  //    the prompt → lastFiredAt is persisted back to disk.
  // -------------------------------------------------------------------------
  // （訳）1. 繰り返しタスク: ディスク上に作成 → スケジューラが発火 → コールバックがプロンプトを受け取る
  //    → lastFiredAt（最終発火時刻）がディスクに書き戻される。
  describe('E2E: task create → fire → callback', () => {
    it('fires recurring task and stamps lastFiredAt to disk', async () => {
      const past = new Date('2026-05-20T09:00:00Z').getTime();
      await writeCronTasks(
        [
          {
            id: '11111111',
            cron: '* * * * *',
            prompt: 'recurring fire',
            createdAt: past,
            recurring: true,
          },
        ],
        tmpDir,
      );

      const onFire = vi.fn();
      const scheduler = createCronScheduler({
        onFire,
        isLoading: () => false,
        dir: tmpDir,
      });

      scheduler.start();
      await waitForSchedulerReady();
      // First check tick at +1000ms — the task is anchored to `past`, so its
      // computed next-fire is well behind `now` and fires immediately.
      // （訳）最初のチェック tick は +1000ms。タスクは `past`（1 時間前）を起点にしているので、
      // 計算上の次回発火時刻は `now` よりずっと前になり、すぐに発火する。
      await vi.advanceTimersByTimeAsync(1500);
      await flushAsync();

      expect(onFire).toHaveBeenCalledTimes(1);
      expect(onFire).toHaveBeenCalledWith('recurring fire');

      // markCronTasksFired is fire-and-forget — let its disk write settle. （markCronTasksFired は投げっぱなしなので、ディスク書き込みが落ち着くのを待つ）
      await flushAsync();
      const persisted = await readCronTasks(tmpDir);
      expect(persisted).toHaveLength(1);
      expect(persisted[0]!.lastFiredAt).toBeDefined();
      expect(persisted[0]!.lastFiredAt!).toBeGreaterThanOrEqual(past);

      scheduler.stop();
    });
  });

  // -------------------------------------------------------------------------
  // 2. one-shot task: fires, is removed from the file, and the scheduler does
  //    not refire it after the (mocked) chokidar reload.
  // -------------------------------------------------------------------------
  // （訳）2. 1 回限りのタスク: 発火し、ファイルから削除され、（モックした）chokidar による再読み込み後も
  //    再発火しない。
  describe('E2E: one-shot task auto cleanup', () => {
    it('fires once, deletes from disk, and does not refire after reload', async () => {
      const created = new Date('2026-05-20T10:00:30Z').getTime();
      await writeCronTasks(
        [
          {
            id: '22222222',
            cron: '* * * * *',
            prompt: 'one-shot fire',
            createdAt: created,
          },
        ],
        tmpDir,
      );

      const onFire = vi.fn();
      const scheduler = createCronScheduler({
        onFire,
        isLoading: () => false,
        dir: tmpDir,
      });

      scheduler.start();
      await waitForSchedulerReady();

      // Walk past 10:01:00 — the next cron match for `* * * * *`. （`* * * * *` の次の一致時刻である 10:01:00 を過ぎるまで進める）
      await vi.advanceTimersByTimeAsync(35_000);
      await flushAsync();

      expect(onFire).toHaveBeenCalledTimes(1);
      expect(onFire).toHaveBeenCalledWith('one-shot fire');

      // Wait for removeCronTasks to flush its rewrite. （removeCronTasks がファイルの書き直しを終えるのを待つ）
      await flushAsync();
      const persisted = await readCronTasks(tmpDir);
      expect(persisted).toHaveLength(0);

      // Simulate chokidar's 'change' event so the scheduler reloads its
      // in-memory task list from the now-empty file.
      // （訳）chokidar の 'change' イベントを模擬し、スケジューラに空になったファイルからタスク一覧を読み直させる。
      watcherCapture.changeHandler?.();
      await flushAsync();

      // Advance another full minute — the deleted task must not refire. （さらに丸 1 分進める。削除済みのタスクは再発火してはならない）
      onFire.mockClear();
      await vi.advanceTimersByTimeAsync(60_000);
      await flushAsync();
      expect(onFire).not.toHaveBeenCalled();

      scheduler.stop();
    });
  });

  // -------------------------------------------------------------------------
  // 3. isLoading gate: while loading, check() bails before any fire; once
  //    isLoading flips false the next tick fires normally.
  // -------------------------------------------------------------------------
  // （訳）3. isLoading ゲート: 読み込み中は check() が発火前に抜ける。isLoading が false に変わると
  //    次の tick で通常どおり発火する。
  describe('E2E: isLoading delays fire', () => {
    it('suppresses fire while loading then fires after isLoading flips', async () => {
      const past = new Date('2026-05-20T09:00:00Z').getTime();
      await writeCronTasks(
        [
          {
            id: '33333333',
            cron: '* * * * *',
            prompt: 'loading test',
            createdAt: past,
            recurring: true,
          },
        ],
        tmpDir,
      );

      let loading = true;
      const onFire = vi.fn();
      const scheduler = createCronScheduler({
        onFire,
        isLoading: () => loading,
        dir: tmpDir,
      });

      scheduler.start();
      await waitForSchedulerReady();

      // Tick #1 with loading=true — check() exits early, nothing fires. （loading=true での tick #1。check() が早期終了し、何も発火しない）
      await vi.advanceTimersByTimeAsync(1500);
      await flushAsync();
      expect(onFire).not.toHaveBeenCalled();

      // Flip the gate and step one more tick. （ゲートを切り替えて、もう 1 tick 進める）
      loading = false;
      await vi.advanceTimersByTimeAsync(1000);
      await flushAsync();
      expect(onFire).toHaveBeenCalled();
      expect(onFire).toHaveBeenCalledWith('loading test');

      scheduler.stop();
    });
  });

  // -------------------------------------------------------------------------
  // 4. missed-task detection: a stale one-shot task triggers onMissed (not
  //    onFire) on initial load.
  // -------------------------------------------------------------------------
  // （訳）4. 取りこぼしタスクの検出: 古くなった 1 回限りのタスクは、初回読み込み時に（onFire ではなく）onMissed を呼ぶ。
  describe('E2E: missed task detection', () => {
    it('invokes onMissed for stale one-shot tasks on startup', async () => {
      const longAgo = new Date('2026-05-19T09:00:00Z').getTime();
      await writeCronTasks(
        [
          {
            id: '44444444',
            cron: '* * * * *',
            prompt: 'missed task',
            createdAt: longAgo,
          },
        ],
        tmpDir,
      );

      const onFire = vi.fn();
      const onMissed = vi.fn();
      const scheduler = createCronScheduler({
        onFire,
        onMissed,
        isLoading: () => false,
        dir: tmpDir,
      });

      scheduler.start();
      await waitForSchedulerReady();
      // load(true) is fire-and-forget inside enable(); give its real fs
      // readCronTasks call a chance to resolve before asserting onMissed.
      // （訳）load(true) は enable() 内で投げっぱなしで呼ばれるので、onMissed を検証する前に
      // 実ファイルの readCronTasks 呼び出しが完了する機会を与える。
      await flushAsync();
      await vi.advanceTimersByTimeAsync(0);
      await flushAsync();

      expect(onMissed).toHaveBeenCalledTimes(1);
      const surfaced = onMissed.mock.calls[0]![0] as CronTask[];
      expect(surfaced).toHaveLength(1);
      expect(surfaced[0]!.id).toBe('44444444');
      expect(surfaced[0]!.prompt).toBe('missed task');

      // onMissed taking the missed list short-circuits the buildMissed prompt
      // path on onFire.
      // （訳）onMissed が取りこぼし一覧を受け取った場合、onFire 経由で取りこぼし通知プロンプト（buildMissed...）を
      // 流す経路は省略される。
      expect(onFire).not.toHaveBeenCalled();

      scheduler.stop();
    });
  });

  // -------------------------------------------------------------------------
  // 5. session vs durable: durable=true → file; durable=false → memory.
  //    Re-reading the file proves only durable survives.
  // -------------------------------------------------------------------------
  // （訳）5. セッション専用と永続（durable）: durable=true → ファイル、durable=false → メモリ。
  //    ファイルを読み直して、永続タスクだけが残ることを確かめる。
  describe('E2E: session vs durable task isolation', () => {
    it('persists durable tasks and keeps session tasks in memory only', async () => {
      // 【補足】addTask(cron, prompt, recurring, durable, options) の 4 番目の引数が durable（永続化するか）。
      const durableId = await addTask(
        '*/5 * * * *',
        'durable prompt',
        true,
        true,
        { dir: tmpDir },
      );
      const sessionId = await addTask(
        '*/5 * * * *',
        'session prompt',
        true,
        false,
      );

      // Session-only store: holds the non-durable task. （セッション専用ストア: 永続化しないタスクを保持する）
      const session = getSessionTasks();
      expect(session).toHaveLength(1);
      expect(session[0]!.id).toBe(sessionId);
      expect(session[0]!.prompt).toBe('session prompt');

      // Disk: only carries the durable task. （ディスク: 永続タスクだけを保持する）
      const persisted = await readCronTasks(tmpDir);
      expect(persisted).toHaveLength(1);
      expect(persisted[0]!.id).toBe(durableId);
      expect(persisted[0]!.prompt).toBe('durable prompt');
      expect(persisted.find(t => t.id === sessionId)).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // 6. concurrent fire + jitter: 5 tasks share a cron string; all fire on the
  //    first tick (anchored from the past), then re-fire staggered across
  //    several seconds because per-task jitter differs.
  // -------------------------------------------------------------------------
  // （訳）6. 同時発火 + ジッター: 5 つのタスクが同じ cron 式を共有する。最初の tick では（過去起点なので）全部発火し、
  //    その後はタスクごとにジッター（jitter: 発火時刻をわざと少しずらす量）が異なるため、数秒にわたって
  //    ずれて再発火する。多数のタスクが同じ時刻に一斉に動いてサーバーへ負荷が集中するのを避ける仕組みの検証。
  describe('E2E: concurrent multi-task fire with jitter', () => {
    it('fires all due tasks at once and reschedules them with distinct jitter', async () => {
      const past = new Date('2026-05-20T09:00:00Z').getTime();
      // First 32 bits of each id span [0, 1) → forward delays 0, 1.5s, 3s,
      // 4.5s, ~6s for `* * * * *` under DEFAULT_CRON_JITTER_CONFIG.
      // （訳）各 ID の先頭 32 ビットが [0, 1) の範囲に散らばるので、DEFAULT_CRON_JITTER_CONFIG の下で
      // `* * * * *` に対する前方への遅延は 0、1.5 秒、3 秒、4.5 秒、約 6 秒になる。
      const ids = ['00000000', '40000000', '80000000', 'c0000000', 'ffffffff'];
      await writeCronTasks(
        ids.map(
          (id, i): CronTask => ({
            id,
            cron: '* * * * *',
            prompt: `task-${i}`,
            createdAt: past,
            recurring: true,
          }),
        ),
        tmpDir,
      );

      const onFire = vi.fn();
      const scheduler = createCronScheduler({
        onFire,
        isLoading: () => false,
        dir: tmpDir,
      });

      scheduler.start();
      await waitForSchedulerReady();
      // Tick #1 — every task is anchored to `past`, so all 5 are due. （tick #1。どのタスクも `past` 起点なので 5 つとも期限が来ている）
      await vi.advanceTimersByTimeAsync(1500);
      await flushAsync();

      expect(onFire).toHaveBeenCalledTimes(5);
      const prompts = onFire.mock.calls.map(c => c[0] as string).sort();
      expect(prompts).toEqual([
        'task-0',
        'task-1',
        'task-2',
        'task-3',
        'task-4',
      ]);

      // All tasks rescheduled to (10:01:00 + per-task jitter). Walking the
      // clock to 10:01:00 fires only the zero-jitter task; reaching
      // 10:01:10 fires all of them. If the spread were collapsed (jitter
      // off), both counts would equal 5.
      // （訳）全タスクは「10:01:00 + タスクごとのジッター」に再スケジュールされる。時計を 10:01:00 まで進めると
      // ジッター 0 のタスクだけが発火し、10:01:10 に達すると全部が発火する。もし分散が潰れていたら（ジッター無効）、
      // どちらの時点でも発火数は 5 になってしまう。
      onFire.mockClear();
      // Walk to t = 30_000 (10:01:00) one second at a time so the per-tick
      // markCronTasksFired writes can settle between ticks.
      // （訳）tick ごとの markCronTasksFired の書き込みが落ち着くよう、1 秒ずつ t = 30_000（10:01:00）まで進める。
      await advanceChunked(28_500);
      const firedAtMinuteBoundary = onFire.mock.calls.length;

      // Walk another 10s to t = 10:01:10. By then every task should have
      // refired regardless of jitter (jitter cap for `* * * * *` is ~6s).
      // （訳）さらに 10 秒進めて 10:01:10 にする。その時点ではジッターに関係なく全タスクが再発火しているはず
      // （`* * * * *` のジッター上限は約 6 秒）。
      await advanceChunked(10_000);
      const firedAfterFullSpread = onFire.mock.calls.length;

      expect(firedAfterFullSpread).toBe(5);
      // Strict inequality proves jitter actually staggered the fires. （厳密な不等式（< 5）によって、ジッターが実際に発火をずらしたことを証明する）
      expect(firedAtMinuteBoundary).toBeLessThan(5);
      expect(firedAtMinuteBoundary).toBeGreaterThanOrEqual(1);

      scheduler.stop();
    });
  });
});
